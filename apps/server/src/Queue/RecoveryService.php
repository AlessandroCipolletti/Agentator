<?php

declare(strict_types=1);

namespace Agentator\Server\Queue;

use Agentator\Server\Session\TurnService;
use PDO;

final class RecoveryService
{
    public const CLASSES = ['never_started', 'known_complete', 'active', 'interrupted', 'uncertain'];
    public const ACTIONS = ['retry', 'reconcile', 'cancel', 'skip', 'handoff'];

    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private CommandQueue $queue,
        private TurnService $turns,
    ) {
    }

    /**
     * @param list<array<string, mixed>> $receipts
     * @return list<array<string, mixed>>
     */
    public function applyWorkerReconcile(string $workerRowId, int $epoch, array $receipts): array
    {
        $resolved = [];
        foreach ($receipts as $receipt) {
            if (!is_array($receipt)) {
                continue;
            }
            $commandId = isset($receipt['commandId']) && is_string($receipt['commandId']) ? $receipt['commandId'] : '';
            if ($commandId === '') {
                continue;
            }
            $classification = isset($receipt['classification']) && is_string($receipt['classification'])
                ? $receipt['classification']
                : '';
            if ($classification !== '' && !in_array($classification, self::CLASSES, true)) {
                $resolved[] = [
                    'commandId' => $commandId,
                    'serverStatus' => 'invalid',
                    'hasReceipt' => false,
                    'recovered' => false,
                    'classification' => $classification,
                ];
                continue;
            }
            $command = $this->queue->find($commandId);
            if ($command === null || (string) $command['worker_id'] !== $workerRowId) {
                $resolved[] = [
                    'commandId' => $commandId,
                    'serverStatus' => 'missing',
                    'hasReceipt' => false,
                    'recovered' => false,
                ];
                continue;
            }
            $dispatchId = isset($receipt['dispatchId']) && is_string($receipt['dispatchId']) ? $receipt['dispatchId'] : null;
            if ($dispatchId !== null || $classification !== '') {
                $this->storeDispatch($commandId, $dispatchId, $classification !== '' ? $classification : null);
            }
            $event = isset($receipt['event']) && is_array($receipt['event']) ? $receipt['event'] : null;
            $recovered = false;
            if ($this->hasReceipt($commandId) && is_array($event)) {
                $recovered = true;
            } elseif ($classification === 'known_complete' && is_array($event)) {
                $accepted = $this->queue->acceptEvent($workerRowId, $epoch, $event, true);
                $recovered = ($accepted['accepted'] ?? false) === true;
            } elseif ($classification === 'never_started') {
                $recovered = $this->requeueNeverStarted($command);
            } elseif ($classification === 'active' && in_array((string) $command['status'], ['claimed', 'running'], true)) {
                $this->storeDispatch($commandId, $dispatchId, 'active');
                $recovered = true;
            } elseif (in_array($classification, ['active', 'interrupted', 'uncertain'], true)) {
                $this->markNeedsRecovery($command, $classification);
                $recovered = true;
            } elseif (is_array($event) && !$this->hasReceipt($commandId)) {
                $accepted = $this->queue->acceptEvent($workerRowId, $epoch, $event, true);
                $recovered = ($accepted['accepted'] ?? false) === true;
            }
            $fresh = $this->queue->find($commandId) ?? $command;
            $resolved[] = [
                'commandId' => $commandId,
                'serverStatus' => $fresh['status'] ?? 'missing',
                'hasReceipt' => $this->hasReceipt($commandId),
                'recovered' => $recovered,
                'classification' => $classification !== '' ? $classification : ($fresh['recovery_class'] ?? null),
            ];
        }
        return $resolved;
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $input
     */
    public function applyOwnerAction(array $session, array $input): void
    {
        $action = isset($input['action']) && is_string($input['action']) ? $input['action'] : '';
        if (!in_array($action, self::ACTIONS, true)) {
            throw new \InvalidArgumentException('invalid_recovery_action');
        }
        if (!isset($input['expectedSessionRevision']) && !isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        $expected = (int) ($input['expectedSessionRevision'] ?? $input['expectedRevision']);
        if ($expected !== (int) $session['revision']) {
            throw new \RuntimeException('conflict');
        }
        $command = $this->recoveringCommand((string) $session['id']);
        if ($command === null) {
            throw new \InvalidArgumentException('nothing_to_recover');
        }
        $classification = is_string($command['recovery_class'] ?? null) && $command['recovery_class'] !== ''
            ? (string) $command['recovery_class']
            : 'uncertain';
        if ($action === 'retry') {
            if ($classification !== 'never_started') {
                throw new \InvalidArgumentException('retry_not_safe');
            }
            $this->requeueNeverStarted($command);
            return;
        }
        if ($action === 'reconcile') {
            $this->markNeedsRecovery($command, $classification);
            $this->enqueueReconcile($command);
            return;
        }
        if ($action === 'cancel') {
            $this->finishRecovery($command, 'cancelled', 'recovery_cancelled', false);
            return;
        }
        if ($action === 'skip') {
            $this->finishRecovery($command, 'cancelled', 'deliberate_skip', true);
            return;
        }
        if (!in_array($classification, ['interrupted', 'uncertain'], true)) {
            throw new \InvalidArgumentException('handoff_not_needed');
        }
        $this->handoff($session, $command);
        $this->enqueueControl($command, 'handoff', [
            'commandId' => (string) $command['id'],
            'sessionId' => (string) $session['id'],
        ]);
    }

    /** @param array<string, mixed> $command */
    public function markNeedsRecovery(array $command, string $classification): void
    {
        $commandId = (string) $command['id'];
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE commands
                 SET status = 'recovering', recovery_class = :recovery_class, lease_owner = NULL, lease_expires_at = NULL,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'running', 'queued', 'recovering')"
            );
            $update->execute(['recovery_class' => $classification, 'id' => $commandId]);
            $fresh = $this->queue->find($commandId);
            if (is_array($fresh) && (string) $fresh['status'] === 'recovering') {
                $this->changes->append('command', $commandId, (int) $fresh['revision'], 'recovering');
            }
            $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : '';
            $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
            if ($turnId !== '') {
                $this->pdo->prepare(
                    "UPDATE turns SET status = 'uncertain', error_summary = 'needs_recovery', finished_at = NULL,
                         revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction', 'queued', 'uncertain')"
                )->execute(['id' => $turnId]);
            }
            if ($sessionId !== '') {
                $this->pdo->prepare(
                    "UPDATE sessions SET state = 'recovering', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND state <> 'paused'"
                )->execute(['id' => $sessionId]);
                $revision = $this->pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
                $revision->execute(['id' => $sessionId]);
                $this->changes->append('session', $sessionId, (int) $revision->fetchColumn(), 'recovering');
                $this->pdo->prepare(
                    "UPDATE workflow_runs SET status = 'recovering', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE session_id = :session_id AND status IN ('queued', 'running', 'waiting_interaction', 'paused_user', 'recovering')"
                )->execute(['session_id' => $sessionId]);
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function syncExpiredNativeTurns(): void
    {
        $statement = $this->pdo->query(
            "SELECT * FROM commands WHERE status = 'recovering' AND recovery_class = 'uncertain'"
        );
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $sessionId = is_string($row['session_id'] ?? null) ? (string) $row['session_id'] : '';
            if ($sessionId === '') {
                continue;
            }
            $session = $this->pdo->prepare('SELECT state FROM sessions WHERE id = :id');
            $session->execute(['id' => $sessionId]);
            if ($session->fetchColumn() !== 'recovering') {
                $this->markNeedsRecovery($row, 'uncertain');
            }
        }
    }

    /** @return array<string, mixed>|null */
    public function recoveringCommand(string $sessionId): ?array
    {
        $statement = $this->pdo->prepare(
            "SELECT * FROM commands
             WHERE session_id = :session_id AND status = 'recovering'
             ORDER BY sequence ASC LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    public function projection(string $sessionId): ?array
    {
        $command = $this->recoveringCommand($sessionId);
        if ($command === null) {
            return null;
        }
        $classification = is_string($command['recovery_class'] ?? null) && $command['recovery_class'] !== ''
            ? (string) $command['recovery_class']
            : 'uncertain';
        $actions = ['reconcile', 'cancel', 'skip'];
        if ($classification === 'never_started') {
            array_unshift($actions, 'retry');
        }
        if (in_array($classification, ['interrupted', 'uncertain'], true)) {
            $actions[] = 'handoff';
        }
        return [
            'commandId' => (string) $command['id'],
            'turnId' => is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : null,
            'classification' => $classification,
            'dispatchId' => is_string($command['dispatch_id'] ?? null) ? (string) $command['dispatch_id'] : null,
            'reason' => 'needs_recovery',
            'actions' => $actions,
            'contextLoss' => in_array($classification, ['interrupted', 'uncertain', 'handoff'], true),
            'exactlyOnce' => false,
            'handoff' => (string) ($command['recovery_class'] ?? '') === 'handoff',
        ];
    }

    /** @param array<string, mixed> $command */
    private function requeueNeverStarted(array $command): bool
    {
        $commandId = (string) $command['id'];
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE commands
                 SET status = 'queued', recovery_class = 'never_started', lease_owner = NULL, lease_expires_at = NULL,
                     next_attempt_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'running', 'recovering', 'queued')"
            );
            $update->execute(['id' => $commandId]);
            $fresh = $this->queue->find($commandId);
            if (is_array($fresh)) {
                $this->changes->append('command', $commandId, (int) $fresh['revision'], 'never_started');
            }
            $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : '';
            if ($turnId !== '') {
                $this->pdo->prepare(
                    "UPDATE turns SET status = 'queued', error_summary = NULL, finished_at = NULL,
                         revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status IN ('claimed', 'dispatching', 'running', 'uncertain', 'queued')"
                )->execute(['id' => $turnId]);
            }
            $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
            if ($sessionId !== '') {
                $this->pdo->prepare(
                    "UPDATE sessions SET state = 'queued', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                     WHERE id = :id"
                )->execute(['id' => $sessionId]);
                $this->pdo->prepare(
                    "UPDATE workflow_runs SET status = 'running', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE session_id = :session_id AND status = 'recovering'"
                )->execute(['session_id' => $sessionId]);
            }
            $this->pdo->commit();
            return true;
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @param array<string, mixed> $command */
    private function finishRecovery(array $command, string $status, string $reason, bool $retainPending): void
    {
        $commandId = (string) $command['id'];
        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare(
                "UPDATE commands
                 SET status = :status, recovery_class = :recovery_class, lease_owner = NULL, lease_expires_at = NULL,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id"
            )->execute([
                'status' => $status,
                'recovery_class' => $reason,
                'id' => $commandId,
            ]);
            $fresh = $this->queue->find($commandId);
            if (is_array($fresh)) {
                $this->changes->append('command', $commandId, (int) $fresh['revision'], $reason);
            }
            $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : '';
            if ($turnId !== '') {
                $this->pdo->prepare(
                    "UPDATE turns SET status = 'cancelled', error_summary = :error_summary, finished_at = UTC_TIMESTAMP(),
                         revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id"
                )->execute(['error_summary' => $reason, 'id' => $turnId]);
                $turn = $this->pdo->prepare('SELECT message_id FROM turns WHERE id = :id');
                $turn->execute(['id' => $turnId]);
                $messageId = $turn->fetchColumn();
                if (is_string($messageId) && $messageId !== '') {
                    $this->pdo->prepare(
                        "UPDATE messages SET final_status = 'cancelled' WHERE id = :id"
                    )->execute(['id' => $messageId]);
                }
            }
            $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
            if ($sessionId !== '') {
                if ($retainPending) {
                    $this->pdo->prepare(
                        "UPDATE workflow_runs SET status = 'paused_user', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE session_id = :session_id AND status = 'recovering'"
                    )->execute(['session_id' => $sessionId]);
                    $this->pdo->prepare(
                        "UPDATE sessions SET state = 'paused', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                         WHERE id = :id"
                    )->execute(['id' => $sessionId]);
                } else {
                    $this->pdo->prepare(
                        "UPDATE commands SET status = 'cancelled', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE session_id = :session_id AND status = 'queued'"
                    )->execute(['session_id' => $sessionId]);
                    $this->pdo->prepare(
                        "UPDATE turns SET status = 'cancelled', finished_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE session_id = :session_id AND status = 'queued'"
                    )->execute(['session_id' => $sessionId]);
                    $this->pdo->prepare(
                        "UPDATE workflow_runs SET status = 'cancelled', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE session_id = :session_id AND status = 'recovering'"
                    )->execute(['session_id' => $sessionId]);
                    $this->turns->refreshAfterWorkflow($sessionId);
                }
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $command
     */
    private function handoff(array $session, array $command): void
    {
        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare(
                "UPDATE sessions SET native_session_ref = NULL, state = 'paused', revision = revision + 1,
                     last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id"
            )->execute(['id' => $session['id']]);
            $this->changes->append('session', (string) $session['id'], (int) $session['revision'] + 1, 'handoff');
            $this->pdo->prepare(
                "UPDATE commands SET recovery_class = 'handoff', revision = revision + 1, updated_at = UTC_TIMESTAMP() WHERE id = :id"
            )->execute(['id' => $command['id']]);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @param array<string, mixed> $command */
    private function enqueueReconcile(array $command): void
    {
        $workerId = is_string($command['worker_id'] ?? null) ? (string) $command['worker_id'] : '';
        $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
        if ($workerId === '' || $sessionId === '') {
            return;
        }
        $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : null;
        $this->enqueueControl($command, 'reconcile', [
            'commandId' => (string) $command['id'],
            'classification' => $command['recovery_class'] ?? 'uncertain',
        ]);
    }

    /**
     * @param array<string, mixed> $command
     * @param array<string, mixed> $payload
     */
    private function enqueueControl(array $command, string $kind, array $payload): void
    {
        $workerId = is_string($command['worker_id'] ?? null) ? (string) $command['worker_id'] : '';
        $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
        if ($workerId === '' || $sessionId === '') {
            return;
        }
        $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : null;
        $this->pdo->prepare(
            'INSERT INTO control_messages (worker_id, session_id, turn_id, kind, payload, created_at)
             VALUES (:worker_id, :session_id, :turn_id, :kind, :payload, UTC_TIMESTAMP())'
        )->execute([
            'worker_id' => $workerId,
            'session_id' => $sessionId,
            'turn_id' => $turnId,
            'kind' => $kind,
            'payload' => json_encode($payload, JSON_UNESCAPED_SLASHES),
        ]);
    }

    private function storeDispatch(string $commandId, ?string $dispatchId, ?string $classification): void
    {
        $this->pdo->prepare(
            'UPDATE commands
             SET dispatch_id = COALESCE(:dispatch_id, dispatch_id),
                 recovery_class = COALESCE(:recovery_class, recovery_class),
                 updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        )->execute([
            'dispatch_id' => $dispatchId,
            'recovery_class' => $classification,
            'id' => $commandId,
        ]);
    }

    private function hasReceipt(string $commandId): bool
    {
        $statement = $this->pdo->prepare('SELECT 1 FROM execution_receipts WHERE command_id = :command_id LIMIT 1');
        $statement->execute(['command_id' => $commandId]);
        return (bool) $statement->fetchColumn();
    }
}
