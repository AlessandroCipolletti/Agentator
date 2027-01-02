<?php

declare(strict_types=1);

namespace Agentator\Server\Queue;

use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Persistence\Ids;
use PDO;

final class CommandQueue
{
    public const ALLOWED_TYPES = ['inventory.refresh', 'fixture.echo', 'workspace.create_folder', 'workspace.clone_repo', 'session.turn', 'workflow.prompt', 'workflow.discover', 'workflow.preview', 'attachment.list', 'attachment.preview'];
    public const EXECUTABLE_TYPES = ['inventory.refresh', 'fixture.echo', 'session.turn', 'workflow.prompt', 'workflow.discover', 'workflow.preview', 'workspace.create_folder', 'workspace.clone_repo', 'attachment.list', 'attachment.preview'];
    public const NATIVE_TURN_TYPES = ['session.turn', 'workflow.prompt'];
    public const LEASE_SECONDS = 30;

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    public function ensureWorkspace(string $workerRowId, string $label = 'Local workspace'): string
    {
        $statement = $this->pdo->prepare('SELECT id FROM workspaces WHERE worker_id = :worker_id');
        $statement->execute(['worker_id' => $workerRowId]);
        $existing = $statement->fetchColumn();
        if (is_string($existing) && $existing !== '') {
            return $existing;
        }
        $id = Ids::uuid();
        $insert = $this->pdo->prepare(
            'INSERT INTO workspaces (id, worker_id, display_label, root_ref, inventory_revision, last_inventory_at, created_at, updated_at)
             VALUES (:id, :worker_id, :display_label, :root_ref, 0, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insert->execute([
            'id' => $id,
            'worker_id' => $workerRowId,
            'display_label' => $label,
            'root_ref' => 'local-workspace',
        ]);
        return $id;
    }

    /** @param array<string, mixed> $payload */
    public function enqueue(string $workerRowId, string $type, array $payload, string $dedupKey): array
    {
        if (!in_array($type, self::ALLOWED_TYPES, true)) {
            throw new \InvalidArgumentException('unauthorized_command');
        }
        $existing = $this->pdo->prepare('SELECT * FROM commands WHERE dedup_key = :dedup_key');
        $existing->execute(['dedup_key' => $dedupKey]);
        $row = $existing->fetch();
        if (is_array($row)) {
            return $this->publicCommand($row);
        }
        $id = Ids::uuid();
        $this->pdo->beginTransaction();
        try {
            $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
            $sequence = (int) $this->pdo->query('SELECT COALESCE(MAX(sequence), 0) + 1 FROM commands')->fetchColumn();
            $insert = $this->pdo->prepare(
                'INSERT INTO commands
                 (id, type, worker_id, session_id, payload, turn_id, sequence, status, dedup_key, lease_owner, lease_expires_at,
                  fencing_generation, attempts, next_attempt_at, revision, expires_at, result_json, created_at, updated_at)
                 VALUES
                 (:id, :type, :worker_id, :session_id, :payload, NULL, :sequence, :status, :dedup_key, NULL, NULL,
                  0, 0, UTC_TIMESTAMP(), 1, NULL, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'type' => $type,
                'worker_id' => $workerRowId,
                'session_id' => isset($payload['sessionId']) && is_string($payload['sessionId']) ? $payload['sessionId'] : null,
                'payload' => json_encode($payload, JSON_UNESCAPED_SLASHES),
                'sequence' => $sequence,
                'status' => 'queued',
                'dedup_key' => $dedupKey,
            ]);
            $this->changes->append('command', $id, 1, 'queued');
            $this->pdo->commit();
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            throw $error;
        }
        return $this->publicCommand($this->find($id) ?? []);
    }

    /** @return list<array<string, mixed>> */
    public function claim(string $workerRowId, int $epoch, int $limit): array
    {
        $this->expireLeases();
        $limit = max(1, min(8, $limit));
        $this->pdo->beginTransaction();
        try {
            $select = $this->pdo->prepare(
                "SELECT * FROM commands
                 WHERE worker_id = :worker_id
                   AND status = 'queued'
                   AND type IN ('inventory.refresh', 'fixture.echo', 'session.turn', 'workflow.prompt', 'workflow.discover', 'workflow.preview', 'workspace.create_folder', 'workspace.clone_repo', 'attachment.list', 'attachment.preview')
                   AND (next_attempt_at IS NULL OR next_attempt_at <= UTC_TIMESTAMP())
                 ORDER BY sequence ASC
                 LIMIT 40
                 FOR UPDATE SKIP LOCKED"
            );
            $select->execute(['worker_id' => $workerRowId]);
            $claimed = [];
            $claimedSessions = [];
            $sessionClaims = 0;
            $otherClaims = 0;
            foreach ($select->fetchAll() as $row) {
                if (!is_array($row)) {
                    continue;
                }
                if ($this->isNativeTurnType((string) $row['type'])) {
                    if ($sessionClaims >= $limit) {
                        continue;
                    }
                    $sessionId = (string) ($row['session_id'] ?? '');
                    if ($sessionId === '' || isset($claimedSessions[$sessionId]) || !$this->sessionTurnClaimable($sessionId)) {
                        continue;
                    }
                    if ((string) $row['type'] === 'workflow.prompt' && !$this->workflowPromptClaimable($row)) {
                        continue;
                    }
                    if (!$this->rebindDispatchAlias($row)) {
                        continue;
                    }
                    $claimedSessions[$sessionId] = true;
                } elseif ($otherClaims >= 2) {
                    continue;
                } elseif ((string) $row['type'] === 'workflow.discover' && !$this->workflowDiscoverClaimable($row)) {
                    continue;
                } elseif ((string) $row['type'] === 'workflow.preview' && !$this->workflowPreviewClaimable($row)) {
                    continue;
                }
                $fence = (int) $row['fencing_generation'] + 1;
                $update = $this->pdo->prepare(
                    "UPDATE commands
                     SET status = 'claimed', lease_owner = :lease_owner,
                         lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL " . self::LEASE_SECONDS . " SECOND),
                         fencing_generation = :fencing_generation, attempts = attempts + 1,
                         revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status = 'queued'"
                );
                $update->execute([
                    'lease_owner' => $workerRowId,
                    'fencing_generation' => $fence,
                    'id' => $row['id'],
                ]);
                if ($update->rowCount() !== 1) {
                    continue;
                }
                $fresh = $this->find((string) $row['id']);
                if ($fresh === null) {
                    continue;
                }
                $this->changes->append('command', (string) $fresh['id'], (int) $fresh['revision'], 'claimed');
                if ($this->isNativeTurnType((string) $fresh['type']) && is_string($fresh['turn_id'] ?? null)) {
                    $turnUpdate = $this->pdo->prepare(
                        "UPDATE turns SET status = 'running', started_at = COALESCE(started_at, UTC_TIMESTAMP()),
                             revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE id = :id AND status = 'queued'"
                    );
                    $turnUpdate->execute(['id' => $fresh['turn_id']]);
                    $sessionUpdate = $this->pdo->prepare(
                        "UPDATE sessions SET state = 'running', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                         WHERE id = :id AND state <> 'paused'"
                    );
                    $sessionUpdate->execute(['id' => $fresh['session_id']]);
                }
                $public = $this->publicCommand($fresh);
                $public['epoch'] = $epoch;
                $claimed[] = $public;
                if ($this->isNativeTurnType((string) $fresh['type'])) {
                    $sessionClaims++;
                } else {
                    $otherClaims++;
                }
            }
            $this->pdo->commit();
            return $claimed;
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function renew(string $workerRowId, string $commandId, int $fence): bool
    {
        $check = $this->pdo->prepare(
            "SELECT id FROM commands
             WHERE id = :id AND lease_owner = :lease_owner AND fencing_generation = :fence
               AND status IN ('claimed', 'running')"
        );
        $check->execute([
            'id' => $commandId,
            'lease_owner' => $workerRowId,
            'fence' => $fence,
        ]);
        if (!$check->fetchColumn()) {
            return false;
        }
        $statement = $this->pdo->prepare(
            "UPDATE commands
             SET lease_expires_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL " . self::LEASE_SECONDS . " SECOND),
                 updated_at = UTC_TIMESTAMP()
             WHERE id = :id AND lease_owner = :lease_owner AND fencing_generation = :fence
               AND status IN ('claimed', 'running')"
        );
        $statement->execute([
            'id' => $commandId,
            'lease_owner' => $workerRowId,
            'fence' => $fence,
        ]);
        return true;
    }

    /**
     * @param array<string, mixed> $event
     * @return array{eventId: string, accepted: bool, duplicate: bool, reason?: string}
     */
    public function acceptEvent(string $workerRowId, int $epoch, array $event, bool $recovery = false): array
    {
        $eventId = isset($event['eventId']) && is_string($event['eventId']) ? $event['eventId'] : '';
        $commandId = isset($event['commandId']) && is_string($event['commandId']) ? $event['commandId'] : '';
        $fence = isset($event['fencingGeneration']) ? (int) $event['fencingGeneration'] : 0;
        $attempt = isset($event['attempt']) ? (int) $event['attempt'] : 0;
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : '';
        if ($eventId === '' || $commandId === '' || !in_array($status, ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'invalid_event'];
        }

        $dup = $this->pdo->prepare('SELECT 1 FROM worker_events WHERE worker_id = :worker_id AND event_id = :event_id');
        $dup->execute(['worker_id' => $workerRowId, 'event_id' => $eventId]);
        if ($dup->fetchColumn()) {
            return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => true];
        }

        $command = $this->find($commandId);
        if ($command === null || (string) $command['worker_id'] !== $workerRowId) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'missing'];
        }
        if (!$recovery && ((int) $command['fencing_generation'] !== $fence || (int) $command['attempts'] !== $attempt)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_fence'];
        }
        if ($recovery && ((int) $command['fencing_generation'] < $fence || (int) $command['attempts'] < $attempt)) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_fence'];
        }
        if (!in_array((string) $command['status'], ['claimed', 'running', 'queued', 'recovering'], true)) {
            if (in_array((string) $command['status'], ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
                return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => true];
            }
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_status'];
        }
        if (!$recovery && (string) $command['status'] === 'queued') {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_status'];
        }

        $worker = $this->pdo->prepare('SELECT epoch FROM workers WHERE id = :id');
        $worker->execute(['id' => $workerRowId]);
        if (!$recovery && (int) $worker->fetchColumn() !== $epoch) {
            return ['eventId' => $eventId, 'accepted' => false, 'duplicate' => false, 'reason' => 'stale_epoch'];
        }

        $storedEvent = $event;
        if (isset($storedEvent['result']) && is_array($storedEvent['result'])) {
            $storedEvent['result'] = $this->redactResult($storedEvent['result']);
        }

        $this->pdo->beginTransaction();
        try {
            $insertEvent = $this->pdo->prepare(
                'INSERT INTO worker_events (worker_id, event_id, command_id, payload, created_at)
                 VALUES (:worker_id, :event_id, :command_id, :payload, UTC_TIMESTAMP())'
            );
            $insertEvent->execute([
                'worker_id' => $workerRowId,
                'event_id' => $eventId,
                'command_id' => $commandId,
                'payload' => json_encode($storedEvent, JSON_UNESCAPED_SLASHES),
            ]);
            $receipt = $this->pdo->prepare(
                'INSERT INTO execution_receipts
                 (id, command_id, attempt, fencing_generation, worker_receipt, terminal_status, dedup_evidence, git_summary, created_at)
                 VALUES
                 (:id, :command_id, :attempt, :fencing_generation, :worker_receipt, :terminal_status, :dedup_evidence, NULL, UTC_TIMESTAMP())'
            );
            $receipt->execute([
                'id' => Ids::uuid(),
                'command_id' => $commandId,
                'attempt' => $attempt,
                'fencing_generation' => $fence,
                'worker_receipt' => json_encode($event['receipt'] ?? ['eventId' => $eventId], JSON_UNESCAPED_SLASHES),
                'terminal_status' => $status,
                'dedup_evidence' => $eventId,
            ]);
            $gitSummary = $this->compactGitSummary($event);
            if ($gitSummary !== null) {
                $storeGit = $this->pdo->prepare(
                    'UPDATE execution_receipts SET git_summary = :git_summary
                     WHERE command_id = :command_id AND attempt = :attempt AND fencing_generation = :fencing_generation'
                );
                $storeGit->execute([
                    'git_summary' => json_encode($gitSummary, JSON_UNESCAPED_SLASHES),
                    'command_id' => $commandId,
                    'attempt' => $attempt,
                    'fencing_generation' => $fence,
                ]);
            }
            $update = $this->pdo->prepare(
                'UPDATE commands
                 SET status = :status, result_json = :result_json, lease_owner = NULL, lease_expires_at = NULL,
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $update->execute([
                'status' => $status,
                'result_json' => json_encode(
                    isset($event['result']) && is_array($event['result']) ? $this->redactResult($event['result']) : [],
                    JSON_UNESCAPED_SLASHES
                ),
                'id' => $commandId,
            ]);
            $fresh = $this->find($commandId);
            $this->changes->append('command', $commandId, (int) ($fresh['revision'] ?? 1), $status);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return ['eventId' => $eventId, 'accepted' => true, 'duplicate' => false];
    }

    /** @param list<array<string, mixed>> $receipts */
    public function reconcile(string $workerRowId, int $epoch, array $receipts): array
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
            $command = $this->find($commandId);
            if ($command === null || (string) $command['worker_id'] !== $workerRowId) {
                $resolved[] = [
                    'commandId' => $commandId,
                    'serverStatus' => 'missing',
                    'hasReceipt' => false,
                    'recovered' => false,
                ];
                continue;
            }
            $statement = $this->pdo->prepare(
                'SELECT * FROM execution_receipts WHERE command_id = :command_id ORDER BY created_at DESC LIMIT 1'
            );
            $statement->execute(['command_id' => $commandId]);
            $row = $statement->fetch();
            $recovered = false;
            if (!is_array($row) && isset($receipt['event']) && is_array($receipt['event'])) {
                $accepted = $this->acceptEvent($workerRowId, $epoch, $receipt['event'], true);
                $recovered = ($accepted['accepted'] ?? false) === true;
                $command = $this->find($commandId) ?? $command;
                $statement->execute(['command_id' => $commandId]);
                $row = $statement->fetch();
            }
            $resolved[] = [
                'commandId' => $commandId,
                'serverStatus' => $command['status'] ?? 'missing',
                'hasReceipt' => is_array($row),
                'recovered' => $recovered,
            ];
        }
        return $resolved;
    }

    /** @return list<array<string, mixed>> */
    public function recent(string $workerRowId, int $limit = 20): array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM commands WHERE worker_id = :worker_id ORDER BY sequence DESC LIMIT :limit'
        );
        $statement->execute(['worker_id' => $workerRowId, 'limit' => max(1, min(50, $limit))]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $items[] = $this->publicCommand($row);
            }
        }
        return $items;
    }

    public function expireLeases(): void
    {
        $this->pdo->beginTransaction();
        try {
            $statement = $this->pdo->query(
                "SELECT id, revision FROM commands
                 WHERE status IN ('claimed', 'running') AND lease_expires_at IS NOT NULL AND lease_expires_at < UTC_TIMESTAMP()
                 FOR UPDATE"
            );
            foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
                if (!is_array($row)) {
                    continue;
                }
                $turnLookup = $this->pdo->prepare('SELECT turn_id, session_id, type FROM commands WHERE id = :id');
                $turnLookup->execute(['id' => $row['id']]);
                $commandMeta = $turnLookup->fetch();
                $turnId = is_array($commandMeta) ? ($commandMeta['turn_id'] ?? null) : null;
                $sessionId = is_array($commandMeta) ? ($commandMeta['session_id'] ?? null) : null;
                $commandType = is_array($commandMeta) ? (string) ($commandMeta['type'] ?? '') : '';
                $turnStatus = '';
                if (is_string($turnId) && $turnId !== '') {
                    $waiting = $this->pdo->prepare('SELECT status FROM turns WHERE id = :id');
                    $waiting->execute(['id' => $turnId]);
                    $turnStatus = (string) $waiting->fetchColumn();
                }
                if ($turnStatus === 'waiting_interaction') {
                    $recoverWait = $this->pdo->prepare(
                        "UPDATE commands
                         SET status = 'recovering', recovery_class = 'uncertain', lease_owner = NULL, lease_expires_at = NULL,
                             revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE id = :id AND status IN ('claimed', 'running')"
                    );
                    $recoverWait->execute(['id' => $row['id']]);
                    $recovered = $this->pdo->prepare('SELECT status FROM commands WHERE id = :id');
                    $recovered->execute(['id' => $row['id']]);
                    if ($recovered->fetchColumn() === 'recovering') {
                        $this->changes->append('command', (string) $row['id'], (int) $row['revision'] + 1, 'recovering');
                        $staleTurn = $this->pdo->prepare(
                            "UPDATE turns SET status = 'uncertain', error_summary = 'needs_recovery',
                                 finished_at = NULL, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                             WHERE id = :id AND status = 'waiting_interaction'"
                        );
                        $staleTurn->execute(['id' => $turnId]);
                        $staleInteractions = $this->pdo->prepare(
                            "UPDATE interactions SET state = 'stale', stale_reason = 'interaction_runtime_lost',
                                 revision = revision + 1, updated_at = UTC_TIMESTAMP()
                             WHERE turn_id = :turn_id AND state IN ('pending', 'answered', 'delivering')"
                        );
                        $staleInteractions->execute(['turn_id' => $turnId]);
                        $ownerWait = $this->pdo->prepare(
                            "UPDATE messages SET final_status = 'uncertain' WHERE turn_id = :turn_id AND role = 'owner'"
                        );
                        $ownerWait->execute(['turn_id' => $turnId]);
                        if (is_string($sessionId) && $sessionId !== '') {
                            $sessionUpdate = $this->pdo->prepare(
                                "UPDATE sessions
                                 SET state = 'recovering', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                                 WHERE id = :id AND state IN ('awaiting_answer', 'awaiting_permission', 'awaiting_plan_review', 'running')"
                            );
                            $sessionUpdate->execute(['id' => $sessionId]);
                            $sessionRevision = $this->pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
                            $sessionRevision->execute(['id' => $sessionId]);
                            $this->changes->append('session', $sessionId, (int) $sessionRevision->fetchColumn(), 'recovering');
                            $this->pdo->prepare(
                                "UPDATE workflow_runs SET status = 'recovering', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                                 WHERE session_id = :session_id AND status IN ('queued', 'running', 'waiting_interaction', 'paused_user', 'recovering')"
                            )->execute(['session_id' => $sessionId]);
                        }
                    }
                    continue;
                }
                if ($this->isNativeTurnType($commandType)) {
                    $recover = $this->pdo->prepare(
                        "UPDATE commands
                         SET status = 'recovering', recovery_class = 'uncertain', lease_owner = NULL, lease_expires_at = NULL,
                             revision = revision + 1, updated_at = UTC_TIMESTAMP()
                         WHERE id = :id AND status IN ('claimed', 'running')"
                    );
                    $recover->execute(['id' => $row['id']]);
                    if ($recover->rowCount() === 1) {
                        $this->changes->append('command', (string) $row['id'], (int) $row['revision'] + 1, 'recovering');
                        if (is_string($turnId) && $turnId !== '') {
                            $this->pdo->prepare(
                                "UPDATE turns SET status = 'uncertain', error_summary = 'needs_recovery',
                                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                                 WHERE id = :id AND status IN ('claimed', 'dispatching', 'running')"
                            )->execute(['id' => $turnId]);
                        }
                        if (is_string($sessionId) && $sessionId !== '') {
                            $this->pdo->prepare(
                                "UPDATE sessions SET state = 'recovering', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                                 WHERE id = :id AND state <> 'paused'"
                            )->execute(['id' => $sessionId]);
                            $this->pdo->prepare(
                                "UPDATE workflow_runs SET status = 'recovering', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                                 WHERE session_id = :session_id AND status IN ('queued', 'running', 'waiting_interaction', 'paused_user', 'recovering')"
                            )->execute(['session_id' => $sessionId]);
                        }
                    }
                    continue;
                }
                $update = $this->pdo->prepare(
                    "UPDATE commands
                     SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
                         next_attempt_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status IN ('claimed', 'running')"
                );
                $update->execute(['id' => $row['id']]);
                if ($update->rowCount() === 1) {
                    $this->changes->append('command', (string) $row['id'], (int) $row['revision'] + 1, 'lease_expired');
                    if (is_string($turnId) && $turnId !== '') {
                        $turnReset = $this->pdo->prepare(
                            "UPDATE turns SET status = 'queued', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                             WHERE id = :id AND status IN ('claimed', 'dispatching', 'running')"
                        );
                        $turnReset->execute(['id' => $turnId]);
                    }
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

    public function isNativeTurnType(string $type): bool
    {
        return in_array($type, self::NATIVE_TURN_TYPES, true);
    }

    /** @param array<string, mixed> $command */
    private function rebindDispatchAlias(array $command): bool
    {
        $sessionId = (string) ($command['session_id'] ?? '');
        $workerId = (string) ($command['worker_id'] ?? '');
        if ($sessionId === '' || $workerId === '') {
            return false;
        }
        $payload = json_decode((string) ($command['payload'] ?? '{}'), true);
        if (!is_array($payload)) {
            $payload = [];
        }
        $model = isset($payload['model']) && is_string($payload['model']) && $payload['model'] !== '' ? $payload['model'] : 'grok-4.7';
        $speed = isset($payload['speed']) && is_string($payload['speed']) && $payload['speed'] !== '' ? $payload['speed'] : 'standard';
        $effort = $payload['effort'] ?? null;
        $credentials = new CredentialService($this->pdo, $this->changes);
        try {
            $alias = $credentials->selectDispatchAlias($workerId, $model);
            $credentials->assertDispatchAllowed($workerId, $alias, $model, $speed, $effort, $sessionId);
        } catch (\InvalidArgumentException) {
            return false;
        }
        $credentials->prepareDispatchIdentity($sessionId, $alias);
        if (($payload['profileAlias'] ?? '') !== $alias) {
            $payload['profileAlias'] = $alias;
            $update = $this->pdo->prepare('UPDATE commands SET payload = :payload, updated_at = UTC_TIMESTAMP() WHERE id = :id');
            $update->execute([
                'payload' => json_encode($payload, JSON_UNESCAPED_SLASHES),
                'id' => $command['id'],
            ]);
            if (is_string($command['turn_id'] ?? null) && $command['turn_id'] !== '') {
                $turn = $this->pdo->prepare('UPDATE turns SET profile_alias = :alias, updated_at = UTC_TIMESTAMP() WHERE id = :id');
                $turn->execute(['alias' => $alias, 'id' => $command['turn_id']]);
            }
        }
        return true;
    }

    private function sessionTurnClaimable(string $sessionId): bool
    {
        $session = $this->pdo->prepare('SELECT state, archived_at FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row) || in_array((string) $row['state'], ['paused', 'quota_blocked'], true) || $row['archived_at'] !== null) {
            return false;
        }
        $active = $this->pdo->prepare(
            "SELECT 1 FROM commands
             WHERE session_id = :session_id AND type IN ('session.turn', 'workflow.prompt') AND status IN ('claimed', 'running', 'recovering')
             LIMIT 1"
        );
        $active->execute(['session_id' => $sessionId]);
        return !$active->fetchColumn();
    }

    /** @param array<string, mixed> $command */
    private function workflowPromptClaimable(array $command): bool
    {
        $turnId = isset($command['turn_id']) && is_string($command['turn_id']) ? $command['turn_id'] : '';
        if ($turnId === '') {
            return false;
        }
        $statement = $this->pdo->prepare(
            'SELECT r.status
             FROM turns t
             JOIN workflow_runs r ON r.id = t.run_id
             WHERE t.id = :id
             LIMIT 1'
        );
        $statement->execute(['id' => $turnId]);
        $status = $statement->fetchColumn();
        return is_string($status) && in_array($status, ['queued', 'running'], true);
    }

    /** @param array<string, mixed> $command */
    private function workflowDiscoverClaimable(array $command): bool
    {
        $payload = json_decode((string) ($command['payload'] ?? '{}'), true);
        $runId = is_array($payload) && isset($payload['runId']) && is_string($payload['runId']) ? $payload['runId'] : '';
        if ($runId === '') {
            return false;
        }
        $statement = $this->pdo->prepare('SELECT status FROM workflow_runs WHERE id = :id LIMIT 1');
        $statement->execute(['id' => $runId]);
        $status = $statement->fetchColumn();
        return is_string($status) && in_array($status, ['queued', 'running', 'recovering'], true);
    }

    /** @param array<string, mixed> $command */
    private function workflowPreviewClaimable(array $command): bool
    {
        $payload = json_decode((string) ($command['payload'] ?? '{}'), true);
        $runId = is_array($payload) && isset($payload['runId']) && is_string($payload['runId']) ? $payload['runId'] : '';
        if ($runId === '') {
            return false;
        }
        $statement = $this->pdo->prepare('SELECT id FROM workflow_runs WHERE id = :id LIMIT 1');
        $statement->execute(['id' => $runId]);
        return is_string($statement->fetchColumn());
    }

    /** @return array<string, mixed>|null */
    public function find(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @param array<string, mixed> $row */
    public function publicCommand(array $row): array
    {
        $payload = json_decode((string) ($row['payload'] ?? '{}'), true);
        $result = json_decode((string) ($row['result_json'] ?? 'null'), true);
        return [
            'id' => $row['id'] ?? null,
            'type' => $row['type'] ?? null,
            'status' => $row['status'] ?? null,
            'payload' => is_array($payload) ? $payload : [],
            'sequence' => isset($row['sequence']) ? (int) $row['sequence'] : null,
            'revision' => isset($row['revision']) ? (int) $row['revision'] : null,
            'fencingGeneration' => isset($row['fencing_generation']) ? (int) $row['fencing_generation'] : 0,
            'attempt' => isset($row['attempts']) ? (int) $row['attempts'] : 0,
            'leaseExpiresAt' => isset($row['lease_expires_at']) && $row['lease_expires_at']
                ? gmdate('c', strtotime((string) $row['lease_expires_at'] . ' UTC') ?: time())
                : null,
            'result' => is_array($result) ? $result : null,
        ];
    }

    /**
     * @param array<string, mixed> $result
     * @return array<string, mixed>
     */
    private function redactResult(array $result): array
    {
        $clean = [];
        foreach (['text', 'error', 'usage', 'durationMs', 'terminal', 'retryable', 'adapter', 'nativeSessionRef', 'nativeId', 'stopReason', 'artifact', 'gitSummary', 'files', 'count', 'frozen', 'verifiedArtifacts', 'planCopy', 'preview', 'previewTruncated', 'contentHash', 'size', 'relativePath', 'rootId', 'failureClass', 'quotaResetAt', 'retryAfter', 'code', 'status'] as $key) {
            if (array_key_exists($key, $result)) {
                $clean[$key] = $result[$key];
            }
        }
        if (isset($clean['files']) && is_array($clean['files'])) {
            $clean['files'] = array_slice($clean['files'], 0, 200);
        }
        if (isset($clean['verifiedArtifacts']) && is_array($clean['verifiedArtifacts'])) {
            $clean['verifiedArtifacts'] = array_slice($clean['verifiedArtifacts'], 0, 16);
        }
        if (isset($clean['nativeSessionRef']) && is_string($clean['nativeSessionRef'])) {
            $clean['nativeSessionRef'] = substr($clean['nativeSessionRef'], 0, 191);
        }
        if (isset($clean['nativeId']) && is_string($clean['nativeId'])) {
            $clean['nativeId'] = substr($clean['nativeId'], 0, 191);
        }
        if (isset($clean['stopReason']) && is_string($clean['stopReason'])) {
            $clean['stopReason'] = substr($clean['stopReason'], 0, 64);
        }
        if (isset($clean['text']) && is_string($clean['text'])) {
            $clean['text'] = substr($clean['text'], 0, 8000);
        }
        if (isset($clean['preview']) && is_string($clean['preview'])) {
            $clean['preview'] = substr($clean['preview'], 0, 24000);
        }
        if (isset($clean['gitSummary'])) {
            $clean['gitSummary'] = $this->boundGitSummary($clean['gitSummary']);
        }
        return $clean;
    }

    /** @param array<string, mixed> $event */
    private function compactGitSummary(array $event): ?array
    {
        $receipt = isset($event['receipt']) && is_array($event['receipt']) ? $event['receipt'] : [];
        $result = isset($event['result']) && is_array($event['result']) ? $event['result'] : [];
        $summary = $receipt['gitSummary'] ?? $result['gitSummary'] ?? null;
        return $this->boundGitSummary($summary);
    }

    private function boundGitSummary(mixed $summary): ?array
    {
        if (!is_array($summary)) {
            return null;
        }
        $repos = [];
        foreach (isset($summary['repos']) && is_array($summary['repos']) ? $summary['repos'] : [] as $repo) {
            if (!is_array($repo) || count($repos) >= 16) {
                continue;
            }
            $repos[] = [
                'identity' => isset($repo['identity']) && is_string($repo['identity']) ? substr($repo['identity'], 0, 512) : '',
                'baselineHead' => isset($repo['baselineHead']) && is_string($repo['baselineHead']) ? substr($repo['baselineHead'], 0, 64) : '',
                'resultingHead' => isset($repo['resultingHead']) && is_string($repo['resultingHead']) ? substr($repo['resultingHead'], 0, 64) : '',
                'branch' => isset($repo['branch']) && is_string($repo['branch']) ? substr($repo['branch'], 0, 191) : '',
                'remote' => isset($repo['remote']) && is_string($repo['remote']) ? substr($repo['remote'], 0, 64) : null,
                'outcome' => ($repo['outcome'] ?? '') === 'changed' ? 'changed' : 'no-op',
                'success' => ($repo['success'] ?? false) === true,
                'pushed' => ($repo['pushed'] ?? false) === true,
                'pushSha' => isset($repo['pushSha']) && is_string($repo['pushSha']) ? substr($repo['pushSha'], 0, 64) : null,
                'error' => isset($repo['error']) && is_string($repo['error']) ? substr($repo['error'], 0, 64) : null,
                'sessionId' => isset($repo['sessionId']) && is_string($repo['sessionId']) ? substr($repo['sessionId'], 0, 36) : '',
                'turnId' => isset($repo['turnId']) && is_string($repo['turnId']) ? substr($repo['turnId'], 0, 36) : '',
                'commandId' => isset($repo['commandId']) && is_string($repo['commandId']) ? substr($repo['commandId'], 0, 36) : '',
            ];
        }
        return [
            'pause' => ($summary['pause'] ?? false) === true,
            'error' => isset($summary['error']) && is_string($summary['error']) ? substr($summary['error'], 0, 64) : null,
            'repos' => $repos,
        ];
    }
}
