<?php

declare(strict_types=1);

namespace Agentator\Server\Interaction;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class InteractionService
{
    public const INTERACTION_EVENT_STATUSES = [
        'interaction_requested',
        'interaction_acknowledged',
        'interaction_stale',
        'interaction_cancelled',
    ];

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    public function isInteractionEvent(array $event): bool
    {
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : '';
        return in_array($status, self::INTERACTION_EVENT_STATUSES, true);
    }

    public function isLockEvent(array $event): bool
    {
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : '';
        return in_array($status, ['repository_lock_wait', 'repository_lock_ready'], true);
    }

    /**
     * @param array<string, mixed> $event
     * @return array{eventId: string, accepted: bool, duplicate: bool, reason?: string}
     */
    public function acceptLockEvent(string $workerId, int $epoch, array $event): array
    {
        $eventId = isset($event['eventId']) && is_string($event['eventId']) ? $event['eventId'] : '';
        $commandId = isset($event['commandId']) && is_string($event['commandId']) ? $event['commandId'] : '';
        $fence = isset($event['fencingGeneration']) ? (int) $event['fencingGeneration'] : 0;
        $attempt = isset($event['attempt']) ? (int) $event['attempt'] : 0;
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : '';
        if ($eventId === '' || $commandId === '' || !$this->isLockEvent($event)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'invalid_event'];
        }
        $dup = $this->pdo->prepare('SELECT 1 FROM worker_events WHERE worker_id = :worker_id AND event_id = :event_id');
        $dup->execute(['worker_id' => $workerId, 'event_id' => $eventId]);
        if ($dup->fetchColumn()) {
            return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => true];
        }
        $command = $this->commandRow($commandId);
        if ($command === null || (string) $command['worker_id'] !== $workerId) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'missing'];
        }
        if ((int) $command['fencing_generation'] !== $fence || (int) $command['attempts'] !== $attempt) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_fence'];
        }
        if (!in_array((string) $command['status'], ['claimed', 'running'], true)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_status'];
        }
        $worker = $this->pdo->prepare('SELECT epoch FROM workers WHERE id = :id');
        $worker->execute(['id' => $workerId]);
        if ((int) $worker->fetchColumn() !== $epoch) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_epoch'];
        }
        $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : '';
        if ($turnId !== '') {
            if ($status === 'repository_lock_wait') {
                $update = $this->pdo->prepare(
                    'UPDATE turns SET error_summary = :error_summary, updated_at = UTC_TIMESTAMP() WHERE id = :id'
                );
                $update->execute(['error_summary' => 'repository_lock', 'id' => $turnId]);
            } else {
                $clear = $this->pdo->prepare(
                    "UPDATE turns SET error_summary = NULL, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND error_summary = 'repository_lock'"
                );
                $clear->execute(['id' => $turnId]);
            }
            $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
            if ($sessionId !== '') {
                $this->changes->append('session', $sessionId, 1, $status);
            }
        }
        $insertEvent = $this->pdo->prepare(
            'INSERT INTO worker_events (worker_id, event_id, command_id, payload, created_at)
             VALUES (:worker_id, :event_id, :command_id, :payload, UTC_TIMESTAMP())'
        );
        $insertEvent->execute([
            'worker_id' => $workerId,
            'event_id' => $eventId,
            'command_id' => $commandId,
            'payload' => json_encode($event, JSON_UNESCAPED_SLASHES),
        ]);
        return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => false];
    }

    /**
     * @param array<string, mixed> $event
     * @return array{eventId: string, accepted: bool, duplicate: bool, reason?: string}
     */
    public function acceptWorkerEvent(string $workerId, int $epoch, array $event): array
    {
        $eventId = isset($event['eventId']) && is_string($event['eventId']) ? $event['eventId'] : '';
        $commandId = isset($event['commandId']) && is_string($event['commandId']) ? $event['commandId'] : '';
        $fence = isset($event['fencingGeneration']) ? (int) $event['fencingGeneration'] : 0;
        $attempt = isset($event['attempt']) ? (int) $event['attempt'] : 0;
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : '';
        if ($eventId === '' || $commandId === '' || !$this->isInteractionEvent($event)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'invalid_event'];
        }

        $dup = $this->pdo->prepare('SELECT 1 FROM worker_events WHERE worker_id = :worker_id AND event_id = :event_id');
        $dup->execute(['worker_id' => $workerId, 'event_id' => $eventId]);
        if ($dup->fetchColumn()) {
            return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => true];
        }

        $command = $this->commandRow($commandId);
        if ($command === null || (string) $command['worker_id'] !== $workerId) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'missing'];
        }
        if ((int) $command['fencing_generation'] !== $fence || (int) $command['attempts'] !== $attempt) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_fence'];
        }
        $allowedStatus = ['claimed', 'running'];
        if (in_array($status, ['interaction_stale', 'interaction_cancelled', 'interaction_acknowledged'], true)) {
            $allowedStatus[] = 'recovering';
        }
        if (!in_array((string) $command['status'], $allowedStatus, true)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_status'];
        }
        $worker = $this->pdo->prepare('SELECT epoch FROM workers WHERE id = :id');
        $worker->execute(['id' => $workerId]);
        if ((int) $worker->fetchColumn() !== $epoch) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_epoch'];
        }

        try {
            if ($status === 'interaction_requested') {
                $this->persistRequested($workerId, $epoch, $command, $event);
            } elseif ($status === 'interaction_acknowledged') {
                $this->acknowledge($workerId, $epoch, $event);
            } elseif ($status === 'interaction_stale') {
                $this->markNativeStale($workerId, $epoch, $event);
            } else {
                $this->markNativeCancelled($workerId, $epoch, $event);
            }
            $insertEvent = $this->pdo->prepare(
                'INSERT INTO worker_events (worker_id, event_id, command_id, payload, created_at)
                 VALUES (:worker_id, :event_id, :command_id, :payload, UTC_TIMESTAMP())'
            );
            $insertEvent->execute([
                'worker_id' => $workerId,
                'event_id' => $eventId,
                'command_id' => $commandId,
                'payload' => json_encode($event, JSON_UNESCAPED_SLASHES),
            ]);
        } catch (\InvalidArgumentException $error) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => $error->getMessage()];
        }

        return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => false];
    }

    /**
     * @param array<string, mixed> $query
     * @return array{items: list<array<string, mixed>>, nextCursor: string|null, schemaVersion: int}
     */
    public function list(array $query): array
    {
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : '';
        $sessionId = isset($query['sessionId']) && is_string($query['sessionId']) ? $query['sessionId'] : '';
        $state = isset($query['state']) && is_string($query['state']) ? $query['state'] : '';
        $sql = 'SELECT * FROM interactions WHERE 1=1';
        $params = [];
        if ($sessionId !== '') {
            $sql .= ' AND session_id = :session_id';
            $params['session_id'] = $sessionId;
        }
        if ($state !== '') {
            if (!in_array($state, InteractionValidator::STATES, true)) {
                throw new \InvalidArgumentException('invalid_state');
            }
            $sql .= ' AND state = :state';
            $params['state'] = $state;
        } else {
            $sql .= " AND (state IN ('pending', 'answered', 'delivering') OR issued_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY))";
        }
        if ($after !== '') {
            $cursor = $this->row($after);
            if ($cursor !== null) {
                $sql .= ' AND (issued_at < :issued_at OR (issued_at = :issued_at_eq AND id < :cursor_id))';
                $params['issued_at'] = $cursor['issued_at'];
                $params['issued_at_eq'] = $cursor['issued_at'];
                $params['cursor_id'] = $cursor['id'];
            }
        }
        $sql .= ' ORDER BY issued_at DESC, id DESC LIMIT ' . ($limit + 1);
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicInteraction($row);
            }
        }
        $next = null;
        if (count($rows) > $limit) {
            $rows = array_slice($rows, 0, $limit);
            $next = (string) ($rows[count($rows) - 1]['id'] ?? '');
        }
        return ['items' => $rows, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return array<string, mixed>|null */
    public function get(string $id): ?array
    {
        $row = $this->row($id);
        return $row === null ? null : $this->publicInteraction($row);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function answer(string $id, array $input): array
    {
        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare('SELECT * FROM interactions WHERE id = :id FOR UPDATE');
            $lock->execute(['id' => $id]);
            $row = $lock->fetch();
            if (!is_array($row)) {
                $this->pdo->rollBack();
                throw new \RuntimeException('missing');
            }
            $nativeRequestId = isset($input['nativeRequestId']) && is_string($input['nativeRequestId']) ? $input['nativeRequestId'] : '';
            if ($nativeRequestId === '' || $nativeRequestId !== (string) $row['native_request_id']) {
                $this->pdo->rollBack();
                throw new \InvalidArgumentException('native_request_mismatch');
            }
            if (!isset($input['expectedRevision'])) {
                $this->pdo->rollBack();
                throw new \InvalidArgumentException('expected_revision');
            }
            $schema = json_decode((string) $row['schema_json'], true);
            $schema = is_array($schema) ? $schema : [];
            $normalized = InteractionValidator::validateAnswer((string) $row['kind'], $schema, $input);
            $normalized['nativeRequestId'] = (string) $row['native_request_id'];
            $hash = InteractionValidator::answerHash($normalized);
            $state = (string) $row['state'];
            if (in_array($state, ['answered', 'delivering', 'acknowledged'], true)) {
                if ((string) ($row['answer_hash'] ?? '') === $hash) {
                    $this->pdo->commit();
                    return $this->publicInteraction($row);
                }
                $this->pdo->rollBack();
                throw new \RuntimeException('conflict');
            }
            if (in_array($state, ['stale', 'cancelled'], true)) {
                $this->pdo->rollBack();
                throw new \RuntimeException('stale');
            }
            if ($state !== 'pending') {
                $this->pdo->rollBack();
                throw new \RuntimeException('conflict');
            }
            if ((int) $input['expectedRevision'] !== (int) $row['revision']) {
                $this->pdo->rollBack();
                throw new \RuntimeException('conflict');
            }
            $update = $this->pdo->prepare(
                "UPDATE interactions
                 SET state = 'answered', answer_json = :answer_json, answer_hash = :answer_hash,
                     answered_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state = 'pending'"
            );
            $update->execute([
                'answer_json' => json_encode($normalized, JSON_UNESCAPED_SLASHES),
                'answer_hash' => $hash,
                'id' => $id,
            ]);
            if ($update->rowCount() !== 1) {
                $this->pdo->rollBack();
                throw new \RuntimeException('conflict');
            }
            $this->insertControl((string) $row['worker_id'], (string) $row['session_id'], (string) $row['turn_id'], 'interaction_answer', [
                'interactionId' => $id,
                'commandId' => $row['command_id'],
                'nativeRequestId' => $row['native_request_id'],
                'nativeSessionId' => $row['native_session_id'],
                'kind' => $row['kind'],
                'method' => $row['method'],
                'epoch' => (int) $row['epoch'],
                'attempt' => (int) $row['attempt'],
                'fencingGeneration' => (int) $row['fencing_generation'],
                'answer' => $normalized,
            ]);
            $fresh = $this->row($id);
            $this->changes->append('interaction', $id, (int) ($fresh['revision'] ?? ((int) $row['revision'] + 1)), 'answered');
            $this->pdo->commit();
            return $this->publicInteraction($fresh ?? $row);
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function unackedAnswerControls(string $workerId): array
    {
        $statement = $this->pdo->prepare(
            "SELECT * FROM interactions
             WHERE worker_id = :worker_id AND state IN ('answered', 'delivering')
             ORDER BY answered_at ASC, id ASC
             LIMIT 50"
        );
        $statement->execute(['worker_id' => $workerId]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $answer = isset($row['answer_json']) && is_string($row['answer_json']) ? json_decode($row['answer_json'], true) : null;
            $items[] = [
                'cursor' => 0,
                'kind' => 'interaction_answer',
                'sessionId' => $row['session_id'],
                'turnId' => $row['turn_id'],
                'payload' => [
                    'interactionId' => $row['id'],
                    'commandId' => $row['command_id'],
                    'nativeRequestId' => $row['native_request_id'],
                    'nativeSessionId' => $row['native_session_id'],
                    'kind' => $row['kind'],
                    'method' => $row['method'],
                    'epoch' => (int) $row['epoch'],
                    'attempt' => (int) $row['attempt'],
                    'fencingGeneration' => (int) $row['fencing_generation'],
                    'answer' => is_array($answer) ? $answer : [],
                    'replay' => true,
                ],
            ];
        }
        return $items;
    }

    public function markDeliveringForControl(string $workerId, array $messages): void
    {
        foreach ($messages as $message) {
            if (!is_array($message) || ($message['kind'] ?? '') !== 'interaction_answer') {
                continue;
            }
            $payload = is_array($message['payload'] ?? null) ? $message['payload'] : [];
            $interactionId = isset($payload['interactionId']) && is_string($payload['interactionId']) ? $payload['interactionId'] : '';
            if ($interactionId === '') {
                continue;
            }
            $this->pdo->beginTransaction();
            try {
                $lock = $this->pdo->prepare('SELECT * FROM interactions WHERE id = :id AND worker_id = :worker_id FOR UPDATE');
                $lock->execute(['id' => $interactionId, 'worker_id' => $workerId]);
                $row = $lock->fetch();
                if (!is_array($row) || (string) $row['state'] !== 'answered') {
                    $this->pdo->commit();
                    continue;
                }
                $update = $this->pdo->prepare(
                    "UPDATE interactions
                     SET state = 'delivering', delivered_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND state = 'answered'"
                );
                $update->execute(['id' => $interactionId]);
                if ($update->rowCount() === 1) {
                    $this->changes->append('interaction', $interactionId, (int) $row['revision'] + 1, 'delivering');
                }
                $this->pdo->commit();
            } catch (\Throwable $error) {
                if ($this->pdo->inTransaction()) {
                    $this->pdo->rollBack();
                }
                throw $error;
            }
        }
    }

    public function cancelOpenForTurn(string $turnId): void
    {
        $statement = $this->pdo->prepare(
            "SELECT id, revision FROM interactions WHERE turn_id = :turn_id AND state IN ('pending', 'answered', 'delivering')"
        );
        $statement->execute(['turn_id' => $turnId]);
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $update = $this->pdo->prepare(
                "UPDATE interactions SET state = 'cancelled', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state IN ('pending', 'answered', 'delivering')"
            );
            $update->execute(['id' => $row['id']]);
            if ($update->rowCount() === 1) {
                $this->changes->append('interaction', (string) $row['id'], (int) $row['revision'] + 1, 'cancelled');
            }
        }
    }

    public function staleOpenForTurn(string $turnId, string $reason = 'interaction_runtime_lost'): void
    {
        $staleReason = in_array($reason, ['interaction_runtime_lost', 'provider_timeout'], true) ? $reason : 'interaction_runtime_lost';
        $statement = $this->pdo->prepare(
            "SELECT id, revision FROM interactions WHERE turn_id = :turn_id AND state IN ('pending', 'answered', 'delivering')"
        );
        $statement->execute(['turn_id' => $turnId]);
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $update = $this->pdo->prepare(
                "UPDATE interactions SET state = 'stale', stale_reason = :stale_reason,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state IN ('pending', 'answered', 'delivering')"
            );
            $update->execute(['id' => $row['id'], 'stale_reason' => $staleReason]);
            if ($update->rowCount() === 1) {
                $this->changes->append('interaction', (string) $row['id'], (int) $row['revision'] + 1, 'stale');
            }
        }
    }

    /**
     * @param array<string, mixed> $command
     * @param array<string, mixed> $event
     */
    private function persistRequested(string $workerId, int $epoch, array $command, array $event): void
    {
        $kind = isset($event['kind']) && is_string($event['kind']) ? $event['kind'] : '';
        $nativeRequestId = isset($event['nativeRequestId']) && is_string($event['nativeRequestId']) ? substr($event['nativeRequestId'], 0, 191) : '';
        $nativeSessionId = isset($event['nativeSessionId']) && is_string($event['nativeSessionId']) ? substr($event['nativeSessionId'], 0, 191) : '';
        $method = isset($event['method']) && is_string($event['method']) ? substr($event['method'], 0, 64) : '';
        if (!in_array($kind, InteractionValidator::KINDS, true) || $nativeRequestId === '' || $nativeSessionId === '' || $method === '') {
            throw new \InvalidArgumentException('invalid_interaction');
        }
        $schema = isset($event['schema']) && is_array($event['schema']) ? $event['schema'] : [];
        $bounded = InteractionValidator::boundSchema($kind, $schema);
        $encoded = json_encode($bounded, JSON_UNESCAPED_SLASHES);
        if (!is_string($encoded) || strlen($encoded) > InteractionValidator::MAX_SCHEMA_BYTES) {
            throw new \InvalidArgumentException('schema_too_large');
        }
        $turnId = is_string($command['turn_id'] ?? null) ? (string) $command['turn_id'] : '';
        $sessionId = is_string($command['session_id'] ?? null) ? (string) $command['session_id'] : '';
        if ($turnId === '' || $sessionId === '') {
            throw new \InvalidArgumentException('missing_turn');
        }

        $runLookup = $this->pdo->prepare('SELECT run_id FROM turns WHERE id = :id');
        $runLookup->execute(['id' => $turnId]);
        $runId = $runLookup->fetchColumn();
        $runId = is_string($runId) && $runId !== '' ? $runId : null;

        $this->pdo->beginTransaction();
        try {
            $existing = $this->pdo->prepare(
                'SELECT id FROM interactions
                 WHERE worker_id = :worker_id AND native_session_id = :native_session_id
                   AND native_request_id = :native_request_id AND epoch = :epoch AND attempt = :attempt
                   AND command_id = :command_id
                 FOR UPDATE'
            );
            $existing->execute([
                'worker_id' => $workerId,
                'native_session_id' => $nativeSessionId,
                'native_request_id' => $nativeRequestId,
                'epoch' => $epoch,
                'attempt' => (int) $command['attempts'],
                'command_id' => $command['id'],
            ]);
            if (is_string($existing->fetchColumn())) {
                $this->pdo->commit();
                return;
            }
            $id = Ids::uuid();
            $insert = $this->pdo->prepare(
                'INSERT INTO interactions
                 (id, session_id, turn_id, run_id, command_id, worker_id, native_session_id, native_request_id, method,
                  epoch, attempt, fencing_generation, kind, schema_json, state, answer_json, answer_hash,
                  issued_at, answered_at, delivered_at, acknowledged_at, revision, created_at, updated_at)
                 VALUES
                 (:id, :session_id, :turn_id, :run_id, :command_id, :worker_id, :native_session_id, :native_request_id, :method,
                  :epoch, :attempt, :fencing_generation, :kind, :schema_json, :state, NULL, NULL,
                  UTC_TIMESTAMP(), NULL, NULL, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'session_id' => $sessionId,
                'turn_id' => $turnId,
                'run_id' => $runId,
                'command_id' => $command['id'],
                'worker_id' => $workerId,
                'native_session_id' => $nativeSessionId,
                'native_request_id' => $nativeRequestId,
                'method' => $method,
                'epoch' => $epoch,
                'attempt' => (int) $command['attempts'],
                'fencing_generation' => (int) $command['fencing_generation'],
                'kind' => $kind,
                'schema_json' => $encoded,
                'state' => 'pending',
            ]);
            $turn = $this->pdo->prepare(
                "UPDATE turns SET status = 'waiting_interaction', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')"
            );
            $turn->execute(['id' => $turnId]);
            $owner = $this->pdo->prepare(
                "UPDATE messages SET final_status = 'waiting_interaction' WHERE turn_id = :turn_id AND role = 'owner'"
            );
            $owner->execute(['turn_id' => $turnId]);
            $sessionState = InteractionValidator::waitingSessionState($kind);
            $session = $this->pdo->prepare(
                "UPDATE sessions
                 SET state = :state,
                     native_session_ref = COALESCE(NULLIF(native_session_ref, ''), :native_session_ref),
                     revision = revision + 1,
                     last_activity_at = UTC_TIMESTAMP(),
                     updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state <> 'paused'"
            );
            $session->execute([
                'state' => $sessionState,
                'native_session_ref' => $nativeSessionId,
                'id' => $sessionId,
            ]);
            $this->writeNotification($id, $sessionId, $kind);
            $this->changes->append('interaction', $id, 1, 'pending');
            $turnRevision = $this->pdo->prepare('SELECT revision FROM turns WHERE id = :id');
            $turnRevision->execute(['id' => $turnId]);
            $this->changes->append('turn', $turnId, (int) $turnRevision->fetchColumn(), 'waiting_interaction');
            $sessionRevision = $this->pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
            $sessionRevision->execute(['id' => $sessionId]);
            $this->changes->append('session', $sessionId, (int) $sessionRevision->fetchColumn(), $sessionState);
            if ($runId !== null) {
                $runUpdate = $this->pdo->prepare(
                    "UPDATE workflow_runs
                     SET status = 'waiting_interaction', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status IN ('queued', 'running', 'waiting_interaction')"
                );
                $runUpdate->execute(['id' => $runId]);
                $runRevision = $this->pdo->prepare('SELECT revision FROM workflow_runs WHERE id = :id');
                $runRevision->execute(['id' => $runId]);
                $this->changes->append('workflow_run', $runId, (int) $runRevision->fetchColumn(), 'waiting_interaction');
            }
            $this->pdo->commit();
        } catch (\PDOException $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            if ((string) $error->getCode() === '23000') {
                return;
            }
            throw $error;
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @param array<string, mixed> $event */
    private function acknowledge(string $workerId, int $epoch, array $event): void
    {
        $nativeRequestId = isset($event['nativeRequestId']) && is_string($event['nativeRequestId']) ? $event['nativeRequestId'] : '';
        $nativeSessionId = isset($event['nativeSessionId']) && is_string($event['nativeSessionId']) ? $event['nativeSessionId'] : '';
        $commandId = isset($event['commandId']) && is_string($event['commandId']) ? $event['commandId'] : '';
        $row = $this->findNative($workerId, $nativeSessionId, $nativeRequestId, $epoch, $commandId)
            ?? $this->findNative($workerId, $nativeSessionId, $nativeRequestId, 0, $commandId);
        if ($row === null) {
            throw new \InvalidArgumentException('missing_interaction');
        }
        if ((string) $row['state'] === 'acknowledged') {
            return;
        }
        if (!in_array((string) $row['state'], ['answered', 'delivering'], true)) {
            throw new \InvalidArgumentException('not_deliverable');
        }
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE interactions
                 SET state = 'acknowledged', acknowledged_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state IN ('answered', 'delivering')"
            );
            $update->execute(['id' => $row['id']]);
            $open = $this->pdo->prepare(
                "SELECT 1 FROM interactions WHERE turn_id = :turn_id AND state IN ('pending', 'answered', 'delivering') LIMIT 1"
            );
            $open->execute(['turn_id' => $row['turn_id']]);
            if (!$open->fetchColumn()) {
                $turn = $this->pdo->prepare(
                    "UPDATE turns SET status = 'running', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status = 'waiting_interaction'"
                );
                $turn->execute(['id' => $row['turn_id']]);
                $owner = $this->pdo->prepare(
                    "UPDATE messages SET final_status = 'running' WHERE turn_id = :turn_id AND role = 'owner'"
                );
                $owner->execute(['turn_id' => $row['turn_id']]);
                $session = $this->pdo->prepare(
                    "UPDATE sessions SET state = 'running', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND state <> 'paused'"
                );
                $session->execute(['id' => $row['session_id']]);
                if (is_string($row['run_id'] ?? null) && $row['run_id'] !== '') {
                    $this->pdo->prepare(
                        "UPDATE workflow_runs
                         SET status = 'running', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE id = :id AND status = 'waiting_interaction'"
                    )->execute(['id' => $row['run_id']]);
                }
            }
            $this->changes->append('interaction', (string) $row['id'], (int) $row['revision'] + 1, 'acknowledged');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @param array<string, mixed> $event */
    private function markNativeStale(string $workerId, int $epoch, array $event): void
    {
        $row = $this->eventInteraction($workerId, $epoch, $event);
        if ($row === null) {
            return;
        }
        $reason = isset($event['staleReason']) && is_string($event['staleReason']) ? $event['staleReason'] : 'interaction_runtime_lost';
        $this->staleOpenForTurn((string) $row['turn_id'], $reason);
        $this->markTurnNeedsRecovery((string) $row['turn_id'], (string) $row['session_id'], (string) $row['command_id']);
    }

    /** @param array<string, mixed> $event */
    private function markNativeCancelled(string $workerId, int $epoch, array $event): void
    {
        $row = $this->eventInteraction($workerId, $epoch, $event);
        if ($row === null) {
            return;
        }
        $this->cancelOpenForTurn((string) $row['turn_id']);
    }

    private function writeNotification(string $interactionId, string $sessionId, string $kind): void
    {
        $notificationId = Ids::uuid();
        $insert = $this->pdo->prepare(
            'INSERT INTO notifications
             (id, event_dedup_key, session_id, interaction_id, kind, read_status, safe_text, created_at, updated_at)
             VALUES
             (:id, :event_dedup_key, :session_id, :interaction_id, :kind, :read_status, :safe_text, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insert->execute([
            'id' => $notificationId,
            'event_dedup_key' => 'interaction:' . $interactionId,
            'session_id' => $sessionId,
            'interaction_id' => $interactionId,
            'kind' => $kind,
            'read_status' => 'unread',
            'safe_text' => InteractionValidator::safeNotificationText($kind),
        ]);
        $outbox = $this->pdo->prepare(
            'INSERT INTO notification_outbox
             (id, notification_id, subscription_id, attempt, next_attempt_at, status, result, created_at, updated_at)
             VALUES
             (:id, :notification_id, :subscription_id, 0, UTC_TIMESTAMP(), :status, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $outbox->execute([
            'id' => Ids::uuid(),
            'notification_id' => $notificationId,
            'subscription_id' => 'none',
            'status' => 'pending',
        ]);
    }

    /** @param array<string, mixed> $payload */
    private function insertControl(string $workerId, string $sessionId, string $turnId, string $kind, array $payload): void
    {
        $insert = $this->pdo->prepare(
            'INSERT INTO control_messages (worker_id, session_id, turn_id, kind, payload, created_at)
             VALUES (:worker_id, :session_id, :turn_id, :kind, :payload, UTC_TIMESTAMP())'
        );
        $insert->execute([
            'worker_id' => $workerId,
            'session_id' => $sessionId,
            'turn_id' => $turnId,
            'kind' => $kind,
            'payload' => json_encode($payload, JSON_UNESCAPED_SLASHES),
        ]);
    }

    private function markTurnNeedsRecovery(string $turnId, string $sessionId, string $commandId): void
    {
        if ($turnId === '' || $sessionId === '' || $commandId === '') {
            return;
        }
        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare(
                "UPDATE commands
                 SET status = 'recovering', recovery_class = 'uncertain', lease_owner = NULL, lease_expires_at = NULL,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'running', 'recovering')"
            )->execute(['id' => $commandId]);
            $this->pdo->prepare(
                "UPDATE turns SET status = 'uncertain', error_summary = 'needs_recovery', finished_at = NULL,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('waiting_interaction', 'running', 'claimed', 'dispatching', 'uncertain')"
            )->execute(['id' => $turnId]);
            $this->pdo->prepare(
                "UPDATE sessions SET state = 'recovering', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state <> 'paused'"
            )->execute(['id' => $sessionId]);
            $this->pdo->prepare(
                "UPDATE workflow_runs SET status = 'recovering', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE session_id = :session_id AND status IN ('queued', 'running', 'waiting_interaction', 'paused_user', 'recovering')"
            )->execute(['session_id' => $sessionId]);
            $revision = $this->pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
            $revision->execute(['id' => $sessionId]);
            $this->changes->append('session', $sessionId, (int) $revision->fetchColumn(), 'recovering');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @return array<string, mixed>|null */
    private function row(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM interactions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    private function commandRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    private function findNative(string $workerId, string $nativeSessionId, string $nativeRequestId, int $epoch, string $commandId = ''): ?array
    {
        $sql = 'SELECT * FROM interactions
             WHERE worker_id = :worker_id AND native_session_id = :native_session_id
               AND native_request_id = :native_request_id';
        $params = [
            'worker_id' => $workerId,
            'native_session_id' => $nativeSessionId,
            'native_request_id' => $nativeRequestId,
        ];
        if ($epoch > 0) {
            $sql .= ' AND epoch = :epoch';
            $params['epoch'] = $epoch;
        }
        if ($commandId !== '') {
            $sql .= ' AND command_id = :command_id';
            $params['command_id'] = $commandId;
        }
        $sql .= ' ORDER BY issued_at DESC LIMIT 1';
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /**
     * @param array<string, mixed> $event
     * @return array<string, mixed>|null
     */
    private function eventInteraction(string $workerId, int $epoch, array $event): ?array
    {
        if (isset($event['interactionId']) && is_string($event['interactionId'])) {
            $row = $this->row($event['interactionId']);
            return $row !== null && (string) $row['worker_id'] === $workerId ? $row : null;
        }
        $nativeRequestId = isset($event['nativeRequestId']) && is_string($event['nativeRequestId']) ? $event['nativeRequestId'] : '';
        $nativeSessionId = isset($event['nativeSessionId']) && is_string($event['nativeSessionId']) ? $event['nativeSessionId'] : '';
        $commandId = isset($event['commandId']) && is_string($event['commandId']) ? $event['commandId'] : '';
        return $this->findNative($workerId, $nativeSessionId, $nativeRequestId, $epoch, $commandId)
            ?? $this->findNative($workerId, $nativeSessionId, $nativeRequestId, 0, $commandId);
    }

    /**
     * @param array<string, mixed> $schema
     * @return array<string, mixed>
     */
    private static function publicSchema(string $kind, array $schema): array
    {
        if ($kind === 'plan_review') {
            $schema['preview'] = (string) ($schema['planContent'] ?? $schema['preview'] ?? '');
        }
        return $schema;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function publicInteraction(array $row): array
    {
        $schema = json_decode((string) $row['schema_json'], true);
        $answer = isset($row['answer_json']) && is_string($row['answer_json']) ? json_decode($row['answer_json'], true) : null;
        return [
            'id' => $row['id'],
            'sessionId' => $row['session_id'],
            'turnId' => $row['turn_id'],
            'runId' => $row['run_id'] ?? null,
            'kind' => $row['kind'],
            'method' => $row['method'],
            'nativeRequestId' => $row['native_request_id'],
            'nativeSessionId' => $row['native_session_id'],
            'epoch' => (int) $row['epoch'],
            'attempt' => (int) $row['attempt'],
            'commandId' => $row['command_id'] ?? null,
            'fencingGeneration' => isset($row['fencing_generation']) ? (int) $row['fencing_generation'] : null,
            'state' => $row['state'],
            'staleReason' => is_string($row['stale_reason'] ?? null) && $row['stale_reason'] !== '' ? $row['stale_reason'] : null,
            'schema' => self::publicSchema((string) $row['kind'], is_array($schema) ? $schema : []),
            'answer' => is_array($answer) ? $answer : null,
            'revision' => (int) $row['revision'],
            'issuedAt' => gmdate('c', strtotime((string) $row['issued_at'] . ' UTC') ?: time()),
            'answeredAt' => $row['answered_at'] ? gmdate('c', strtotime((string) $row['answered_at'] . ' UTC') ?: time()) : null,
            'deliveredAt' => $row['delivered_at'] ? gmdate('c', strtotime((string) $row['delivered_at'] . ' UTC') ?: time()) : null,
            'acknowledgedAt' => $row['acknowledged_at'] ? gmdate('c', strtotime((string) $row['acknowledged_at'] . ' UTC') ?: time()) : null,
        ];
    }
}
