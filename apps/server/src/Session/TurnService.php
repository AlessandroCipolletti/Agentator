<?php

declare(strict_types=1);

namespace Agentator\Server\Session;

use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Interaction\NotificationService;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\FailureClassifier;
use PDO;

final class TurnService
{
    public const MAX_PROMPT = 8000;
    public const TURN_STATES = [
        'queued',
        'claimed',
        'dispatching',
        'running',
        'waiting_interaction',
        'succeeded',
        'failed_retryable',
        'failed_permanent',
        'uncertain',
        'cancelled',
    ];
    public const ACTIVE_TURN_STATES = ['claimed', 'dispatching', 'running', 'waiting_interaction'];
    public const TERMINAL_TURN_STATES = ['succeeded', 'failed_retryable', 'failed_permanent', 'uncertain', 'cancelled'];
    public const NATIVE_MODES = ['agent', 'plan'];

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function send(array $session, array $input): array
    {
        if (($session['archivedAt'] ?? null) !== null) {
            throw new \InvalidArgumentException('session_archived');
        }
        [$session, $input] = $this->adoptAvailableQuotaResume($session, $input);
        $text = isset($input['text']) && is_string($input['text']) ? trim($input['text']) : '';
        if ($text === '' || strlen($text) > self::MAX_PROMPT) {
            throw new \InvalidArgumentException('invalid_prompt');
        }
        if (CredentialService::textContainsSecret($text)) {
            throw new \InvalidArgumentException('secret_prompt');
        }
        foreach (['projectId', 'rebind', 'folderId', 'scopeSnapshot'] as $scopeKey) {
            if (array_key_exists($scopeKey, $input)) {
                throw new \InvalidArgumentException('project_scope');
            }
        }
        $clientMessageId = isset($input['clientMessageId']) && is_string($input['clientMessageId'])
            ? trim($input['clientMessageId'])
            : '';
        if ($clientMessageId === '' || strlen($clientMessageId) > 64 || preg_match('/^[A-Za-z0-9._:-]+$/', $clientMessageId) !== 1) {
            throw new \InvalidArgumentException('invalid_client_message_id');
        }
        if (!isset($input['expectedSessionRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        $selection = isset($input['selection']) && is_array($input['selection']) ? $input['selection'] : [];
        if (($selection['kind'] ?? '') === 'workflow') {
            throw new \InvalidArgumentException('invalid_workflow');
        }
        $workerLookup = $this->pdo->prepare('SELECT worker_id FROM sessions WHERE id = :id');
        $workerLookup->execute(['id' => $session['id']]);
        $workerId = $workerLookup->fetchColumn();
        $catalogue = (new CapabilityCatalogue($this->pdo))->current(is_string($workerId) ? $workerId : null);
        $choice = CapabilityCatalogue::validateSelection($input, $catalogue, $this->workerAllowsFixture(is_string($workerId) ? $workerId : null));
        $mode = $choice['mode'];
        $modelId = $choice['modelId'];
        if ($mode === 'agent' && $this->waitingInteractionKind((string) $session['id']) === 'awaiting_plan_review') {
            throw new \InvalidArgumentException('plan_review_pending');
        }
        $speed = $choice['speed'];
        $effort = $choice['effort'];
        $catalogueRevision = $choice['catalogueRevision'];
        $credentials = new CredentialService($this->pdo, $this->changes);
        $profileAlias = $credentials->selectDispatchAlias(is_string($workerId) ? $workerId : null, $modelId);
        $credentials->assertDispatchAllowed(is_string($workerId) ? $workerId : null, $profileAlias, $modelId, $speed, $effort, (string) $session['id']);
        $attachments = isset($input['attachmentIds']) && is_array($input['attachmentIds']) ? $input['attachmentIds'] : [];
        $resolvedAttachment = null;
        if (count($attachments) > 1) {
            throw new \InvalidArgumentException('attachment_unsupported');
        }
        if (count($attachments) === 1) {
            $attachmentId = is_string($attachments[0] ?? null) ? $attachments[0] : '';
            $resolvedAttachment = (new \Agentator\Server\Attachment\AttachmentService($this->pdo, $this->changes, ''))->ownedForSend((string) $session['id'], $attachmentId);
            if ($resolvedAttachment === null) {
                throw new \InvalidArgumentException('attachment_unresolved');
            }
        }

        $payloadHash = hash('sha256', json_encode([
            'text' => $text,
            'mode' => $mode,
            'model' => $modelId,
            'speed' => $speed,
            'effort' => $effort,
            'attachmentIds' => is_array($resolvedAttachment) ? [$resolvedAttachment['id']] : [],
        ], JSON_UNESCAPED_SLASHES) ?: '');

        $existing = $this->pdo->prepare(
            'SELECT * FROM messages WHERE session_id = :session_id AND client_message_id = :client_message_id LIMIT 1'
        );
        $existing->execute(['session_id' => $session['id'], 'client_message_id' => $clientMessageId]);
        $prior = $existing->fetch();
        if (is_array($prior)) {
            if ((string) $prior['payload_hash'] !== $payloadHash) {
                throw new \RuntimeException('conflict');
            }
            return $this->acceptance((string) $session['id'], (string) $prior['id'], (string) $prior['turn_id']);
        }

        if ((int) $input['expectedSessionRevision'] !== (int) $session['revision']) {
            throw new \RuntimeException('conflict');
        }

        $messageId = Ids::uuid();
        $turnId = Ids::uuid();
        $commandId = Ids::uuid();
        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare('SELECT revision, state, worker_id, title, profile_alias FROM sessions WHERE id = :id FOR UPDATE');
            $lock->execute(['id' => $session['id']]);
            $locked = $lock->fetch();
            if (!is_array($locked) || (int) $locked['revision'] !== (int) $session['revision']) {
                throw new \RuntimeException('conflict');
            }
            if ((string) ($locked['state'] ?? '') === 'quota_blocked') {
                throw new \InvalidArgumentException('profile_unavailable');
            }
            $profileAlias = $credentials->selectDispatchAlias(is_string($locked['worker_id'] ?? null) ? (string) $locked['worker_id'] : null, $modelId);
            $credentials->assertDispatchAllowed(is_string($locked['worker_id'] ?? null) ? (string) $locked['worker_id'] : null, $profileAlias, $modelId, $speed, $effort, (string) $session['id']);
            $credentials->rememberDispatchAlias((string) $session['id'], $profileAlias);
            $held = $this->activeWorkflowRunId((string) $session['id']) !== null;
            $sequence = $this->allocateMessageSequence((string) $session['id'], $held);
            $insertMessage = $this->pdo->prepare(
                'INSERT INTO messages
                 (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
                 VALUES
                 (:id, :session_id, :sequence, :role, :origin, :content, :attachment_refs, :client_message_id, :payload_hash, :turn_id, :final_status, UTC_TIMESTAMP())'
            );
            $insertMessage->execute([
                'id' => $messageId,
                'session_id' => $session['id'],
                'sequence' => $sequence,
                'role' => 'owner',
                'origin' => 'manual',
                'content' => $text,
                'attachment_refs' => $resolvedAttachment === null ? null : json_encode([$resolvedAttachment], JSON_UNESCAPED_SLASHES),
                'client_message_id' => $clientMessageId,
                'payload_hash' => $payloadHash,
                'turn_id' => $turnId,
                'final_status' => 'queued',
            ]);
            $insertTurn = $this->pdo->prepare(
                'INSERT INTO turns
                 (id, session_id, message_id, run_id, block_execution_key, mode, model_id, model_speed, model_effort, catalogue_revision, status, profile_alias,
                  dispatch_id, native_id, result_text, error_summary, usage_json, artifact_json, started_at, finished_at, duration_ms, revision, created_at, updated_at)
                 VALUES
                 (:id, :session_id, :message_id, NULL, NULL, :mode, :model_id, :model_speed, :model_effort, :catalogue_revision, :status, :profile_alias,
                  NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insertTurn->execute([
                'id' => $turnId,
                'session_id' => $session['id'],
                'message_id' => $messageId,
                'mode' => $mode,
                'model_id' => $modelId,
                'model_speed' => $speed,
                'model_effort' => $effort,
                'catalogue_revision' => $catalogueRevision,
                'profile_alias' => $profileAlias,
                'status' => 'queued',
            ]);
            if (!$held) {
                $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
                $commandSequence = (int) $this->pdo->query('SELECT COALESCE(MAX(sequence), 0) + 1 FROM commands')->fetchColumn();
                $insertCommand = $this->pdo->prepare(
                    'INSERT INTO commands
                     (id, type, worker_id, session_id, payload, turn_id, sequence, status, dedup_key, lease_owner, lease_expires_at,
                      fencing_generation, attempts, next_attempt_at, revision, expires_at, result_json, created_at, updated_at)
                     VALUES
                     (:id, :type, :worker_id, :session_id, :payload, :turn_id, :sequence, :status, :dedup_key, NULL, NULL,
                      0, 0, UTC_TIMESTAMP(), 1, NULL, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
                );
                $insertCommand->execute([
                    'id' => $commandId,
                    'type' => 'session.turn',
                    'worker_id' => $session['workerId'] ?? $locked['worker_id'],
                    'session_id' => $session['id'],
                    'payload' => json_encode([
                        'sessionId' => $session['id'],
                        'turnId' => $turnId,
                        'messageId' => $messageId,
                        'text' => $text,
                        'mode' => $mode,
                        'model' => $modelId,
                        'speed' => $speed,
                        'effort' => $effort,
                        'catalogueRevision' => $catalogueRevision,
                        'profileAlias' => $profileAlias,
                        'nativeFileRef' => is_array($resolvedAttachment) && is_string($resolvedAttachment['relativePath'] ?? null) && $resolvedAttachment['relativePath'] !== ''
                            ? $resolvedAttachment['relativePath']
                            : $this->latestPlanArtifactPath((string) $session['id']),
                        'attachmentIds' => is_array($resolvedAttachment) ? [$resolvedAttachment['id']] : [],
                        'attachments' => is_array($resolvedAttachment) ? [[
                            'attachmentId' => $resolvedAttachment['id'],
                            'kind' => $resolvedAttachment['kind'],
                            'relativePath' => $resolvedAttachment['relativePath'],
                            'rootId' => $resolvedAttachment['rootId'],
                            'contentHash' => $resolvedAttachment['contentHash'],
                            'size' => $resolvedAttachment['byteSize'],
                            'displayName' => $resolvedAttachment['displayName'],
                        ]] : [],
                        'uploadAttachmentId' => is_array($resolvedAttachment) && ($resolvedAttachment['kind'] === 'upload' || $resolvedAttachment['kind'] === 'plan_artifact') && ($resolvedAttachment['relativePath'] ?? null) === null
                            ? $resolvedAttachment['id']
                            : null,
                        'scope' => $session['scopeSnapshot'] ?? null,
                        'projectName' => $this->projectNameForSession($session),
                    ], JSON_UNESCAPED_SLASHES),
                    'turn_id' => $turnId,
                    'sequence' => $commandSequence,
                    'status' => 'queued',
                    'dedup_key' => 'session.turn:' . $session['id'] . ':' . $clientMessageId,
                ]);
                $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            }

            $lockedState = (string) $locked['state'];
            $waiting = $this->waitingInteractionKind((string) $session['id']);
            if ($lockedState === 'paused') {
                $nextState = 'paused';
            } elseif ($waiting !== null) {
                $nextState = $waiting;
            } elseif ($lockedState === 'running') {
                $nextState = 'running';
            } else {
                $nextState = 'queued';
            }
            $nextTitle = (string) $locked['title'];
            if ($sequence === 1 && in_array($nextTitle, ['Global session', 'New session'], true)) {
                $nextTitle = ConversationService::titleFromPrompt($text, $nextTitle);
            }
            $updateSession = $this->pdo->prepare(
                'UPDATE sessions
                 SET state = :state, title = :title, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(),
                     mode_default = :mode_default, model_default = :model_default
                 WHERE id = :id'
            );
            $updateSession->execute([
                'state' => $nextState,
                'title' => $nextTitle,
                'mode_default' => $mode,
                'model_default' => $modelId,
                'id' => $session['id'],
            ]);
            $freshRevision = (int) $locked['revision'] + 1;
            $this->changes->append('session', (string) $session['id'], $freshRevision, 'message_accepted');
            $this->changes->append('turn', $turnId, 1, 'queued');
            if (!$held) {
                $this->changes->append('command', $commandId, 1, 'queued');
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            throw $error;
        }

        return $this->acceptance((string) $session['id'], $messageId, $turnId);
    }

    /** @return array<string, mixed> */
    public function messages(string $sessionId, array $query): array
    {
        $limit = isset($query['limit']) ? max(1, min(100, (int) $query['limit'])) : 50;
        $after = isset($query['after']) ? (int) $query['after'] : 0;
        $statement = $this->pdo->prepare(
            'SELECT m.*, t.duration_ms, t.error_summary, t.usage_json, t.status AS turn_status, t.result_text,
                    t.mode AS turn_mode, t.model_id, t.model_speed, t.model_effort, t.artifact_json, t.block_execution_key
             FROM messages m
             LEFT JOIN turns t ON t.id = m.turn_id
             WHERE m.session_id = :session_id AND m.sequence > :after
             ORDER BY m.sequence ASC LIMIT :limit'
        );
        $statement->execute(['session_id' => $sessionId, 'after' => $after, 'limit' => $limit + 1]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $items[] = $this->publicMessage($row);
            }
        }
        $next = null;
        if (count($items) > $limit) {
            $items = array_slice($items, 0, $limit);
            $next = (string) ($items[count($items) - 1]['sequence'] ?? '');
        }
        return ['items' => $items, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return array<string, mixed> */
    public function queue(string $sessionId): array
    {
        $statement = $this->pdo->prepare(
            "SELECT t.*, m.content, m.sequence AS message_sequence, m.origin, c.id AS command_id, c.status AS command_status
             FROM turns t
             JOIN messages m ON m.id = t.message_id
             LEFT JOIN commands c ON c.turn_id = t.id
             WHERE t.session_id = :session_id
             ORDER BY m.sequence ASC"
        );
        $statement->execute(['session_id' => $sessionId]);
        $active = null;
        $pending = [];
        $recovering = [];
        $cancelled = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $item = $this->publicTurn($row);
            $status = (string) $row['status'];
            if (in_array($status, self::ACTIVE_TURN_STATES, true)) {
                $active = $item;
            } elseif ($status === 'uncertain' && (string) ($row['error_summary'] ?? '') === 'needs_recovery') {
                $recovering[] = $item;
            } elseif ($status === 'queued') {
                $pending[] = $item;
            } elseif ($status === 'cancelled' && ($row['started_at'] ?? null) === null) {
                $cancelled[] = $item;
            }
        }
        return [
            'active' => $active,
            'pending' => $pending,
            'recovering' => $recovering,
            'cancelledUnsent' => $cancelled,
            'schemaVersion' => 1,
        ];
    }

    /** @param array<string, mixed> $session */
    public function pause(array $session): array
    {
        if ((string) $session['state'] === 'paused') {
            return $this->projection($session);
        }
        return $this->setSessionState($session, 'paused', 'paused', 'pause');
    }

    /** @param array<string, mixed> $session */
    public function resume(array $session): array
    {
        if (!in_array((string) $session['state'], ['paused', 'quota_blocked'], true)) {
            throw new \InvalidArgumentException('not_paused');
        }
        if (($session['rehydrationRequired'] ?? false) === true) {
            throw new \InvalidArgumentException('rehydration_required');
        }
        if ((string) $session['state'] === 'quota_blocked') {
            (new CredentialService($this->pdo, $this->changes))->assertQuotaResumeAllowed((string) $session['id']);
        }
        $waiting = $this->waitingInteractionKind((string) $session['id']);
        $next = $waiting ?? ($this->hasOpenWork((string) $session['id']) ? ($this->hasActiveTurn((string) $session['id']) ? 'running' : 'queued') : 'idle');
        return $this->setSessionState($session, $next, 'resumed', 'resume');
    }

    /** @param array<string, mixed> $session */
    public function approveDirtyBaseline(array $session): array
    {
        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare('SELECT revision, worker_id FROM sessions WHERE id = :id FOR UPDATE');
            $lock->execute(['id' => $session['id']]);
            $locked = $lock->fetch();
            if (!is_array($locked) || (int) $locked['revision'] !== (int) $session['revision']) {
                throw new \RuntimeException('conflict');
            }
            $update = $this->pdo->prepare(
                'UPDATE sessions SET revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
            );
            $update->execute(['id' => $session['id']]);
            $this->insertControl((string) ($locked['worker_id'] ?? ''), (string) $session['id'], null, 'approve_dirty_baseline', [
                'sessionId' => $session['id'],
            ]);
            $this->changes->append('session', (string) $session['id'], (int) $session['revision'] + 1, 'dirty_baseline_approved');
            $state = $this->pdo->prepare('SELECT state FROM sessions WHERE id = :id');
            $state->execute(['id' => $session['id']]);
            $lastError = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $lastError->execute(['session_id' => $session['id']]);
            if ((string) $state->fetchColumn() === 'paused' && (string) $lastError->fetchColumn() === 'dirty_baseline') {
                $resume = $this->pdo->prepare(
                    'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
                );
                $resume->execute(['state' => 'idle', 'id' => $session['id']]);
                $this->changes->append('session', (string) $session['id'], (int) $session['revision'] + 2, 'resumed');
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $fresh = $this->sessionRow((string) $session['id']);
        return $this->projection($fresh ?? $session);
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $input
     */
    public function cancel(array $session, array $input): array
    {
        $cancelUnsent = ($input['cancelUnsent'] ?? true) === true;
        $cancelActive = ($input['cancelActive'] ?? false) === true;
        $turnIds = isset($input['turnIds']) && is_array($input['turnIds']) ? $input['turnIds'] : [];
        $this->pdo->beginTransaction();
        try {
            if ($cancelUnsent) {
                $queued = $this->pdo->prepare("SELECT id, message_id FROM turns WHERE session_id = :session_id AND status = 'queued'");
                $queued->execute(['session_id' => $session['id']]);
                foreach ($queued->fetchAll() as $row) {
                    if (!is_array($row)) {
                        continue;
                    }
                    if ($turnIds !== [] && !in_array($row['id'], $turnIds, true)) {
                        continue;
                    }
                    $this->markTurnCancelled((string) $row['id'], (string) $row['message_id'], false);
                }
            }
            if ($cancelActive) {
                $active = $this->pdo->prepare(
                    "SELECT id FROM turns WHERE session_id = :session_id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction') LIMIT 1"
                );
                $active->execute(['session_id' => $session['id']]);
                $turnId = $active->fetchColumn();
                if (is_string($turnId) && $turnId !== '') {
                    $row = $this->sessionRow((string) $session['id']);
                    $this->insertControl((string) ($row['workerId'] ?? ''), (string) $session['id'], $turnId, 'cancel', [
                        'turnId' => $turnId,
                    ]);
                }
            }
            $this->refreshSessionState((string) $session['id']);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $fresh = $this->sessionRow((string) $session['id']);
        return $this->projection($fresh ?? $session);
    }

    public function applyAcceptedEvent(string $commandId, array $event): void
    {
        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || !in_array((string) $row['type'], ['session.turn', 'workflow.prompt'], true) || !is_string($row['turn_id'])) {
            return;
        }
        $turn = $this->turnRow((string) $row['turn_id']);
        $needsRecovery = is_array($turn)
            && (string) $turn['status'] === 'uncertain'
            && (string) ($turn['error_summary'] ?? '') === 'needs_recovery';
        if ($turn === null || (in_array((string) $turn['status'], self::TERMINAL_TURN_STATES, true) && !$needsRecovery)) {
            return;
        }
        $result = isset($event['result']) && is_array($event['result']) ? $this->redactResult($event['result']) : [];
        $status = isset($event['status']) && is_string($event['status']) ? $event['status'] : 'failed_permanent';
        $turnStatus = match ($status) {
            'succeeded' => 'succeeded',
            'cancelled', 'rejected' => $status === 'cancelled' ? 'cancelled' : 'failed_permanent',
            'failed' => (($result['retryable'] ?? false) === true && ($result['failureClass'] ?? '') !== 'quota_exhausted')
                ? 'failed_retryable'
                : 'failed_permanent',
            'uncertain' => 'uncertain',
            default => 'failed_permanent',
        };
        if (($result['terminal'] ?? '') === 'uncertain') {
            $turnStatus = 'uncertain';
        }
        if (($result['terminal'] ?? '') === 'cancelled') {
            $turnStatus = 'cancelled';
        }
        $text = isset($result['text']) && is_string($result['text']) ? $result['text'] : null;
        $error = isset($result['error']) && is_string($result['error']) ? substr($result['error'], 0, 500) : null;
        $usage = isset($result['usage']) && is_array($result['usage']) ? $result['usage'] : null;
        $artifact = $this->boundedArtifact($result['artifact'] ?? null);
        $duration = isset($result['durationMs']) ? max(0, (int) $result['durationMs']) : null;
        $this->pdo->beginTransaction();
        try {
            $nativeId = isset($result['nativeId']) && is_string($result['nativeId'])
                ? substr($result['nativeId'], 0, 191)
                : (isset($result['nativeSessionRef']) && is_string($result['nativeSessionRef']) ? substr($result['nativeSessionRef'], 0, 191) : null);
            $update = $this->pdo->prepare(
                'UPDATE turns
                 SET status = :status, result_text = :result_text, error_summary = :error_summary, usage_json = :usage_json,
                     finished_at = UTC_TIMESTAMP(), duration_ms = :duration_ms, dispatch_id = COALESCE(dispatch_id, :dispatch_id),
                     native_id = COALESCE(:native_id, native_id),
                     artifact_json = COALESCE(:artifact_json, artifact_json),
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $update->execute([
                'status' => $turnStatus,
                'result_text' => $text,
                'error_summary' => $error,
                'usage_json' => $usage === null ? null : json_encode($usage, JSON_UNESCAPED_SLASHES),
                'duration_ms' => $duration,
                'dispatch_id' => isset($event['eventId']) && is_string($event['eventId']) ? $event['eventId'] : null,
                'native_id' => $nativeId,
                'artifact_json' => $artifact === null ? null : json_encode($artifact, JSON_UNESCAPED_SLASHES),
                'id' => $turn['id'],
            ]);
            if (is_string($nativeId) && $nativeId !== '') {
                $nativeSession = $this->pdo->prepare(
                    'UPDATE sessions SET native_session_ref = :native_session_ref, updated_at = UTC_TIMESTAMP() WHERE id = :id'
                );
                $nativeSession->execute([
                    'native_session_ref' => $nativeId,
                    'id' => $turn['session_id'],
                ]);
            }
            $owner = $this->pdo->prepare('UPDATE messages SET final_status = :final_status WHERE id = :id');
            $owner->execute(['final_status' => $turnStatus, 'id' => $turn['message_id']]);
            $sequence = $this->allocateMessageSequence(
                (string) $turn['session_id'],
                false,
                is_string($turn['run_id'] ?? null) && $turn['run_id'] !== ''
            );
            $assistant = $this->pdo->prepare(
                'INSERT INTO messages
                 (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
                 VALUES
                 (:id, :session_id, :sequence, :role, :origin, :content, NULL, NULL, NULL, :turn_id, :final_status, UTC_TIMESTAMP())'
            );
            $assistantText = $text !== null && $text !== ''
                ? $text
                : ('Turn ended with status ' . $turnStatus . ($error ? ': ' . $error : ''));
            $assistant->execute([
                'id' => Ids::uuid(),
                'session_id' => $turn['session_id'],
                'sequence' => $sequence,
                'role' => 'assistant',
                'origin' => (($result['adapter'] ?? '') === 'acp-stdio') ? 'grok' : 'fixture',
                'content' => $assistantText,
                'turn_id' => $turn['id'],
                'final_status' => $turnStatus,
            ]);
            $this->changes->append('turn', (string) $turn['id'], (int) $turn['revision'] + 1, $turnStatus);
            (new CredentialService($this->pdo, $this->changes))->recordTurnUsage($turn, is_array($usage) ? $usage : null, is_string($result['adapter'] ?? null) ? (string) $result['adapter'] : 'worker');
            $openInteractions = $this->pdo->prepare(
                "UPDATE interactions SET state = :state, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE turn_id = :turn_id AND state IN ('pending', 'answered', 'delivering')"
            );
            $openInteractions->execute([
                'state' => $turnStatus === 'cancelled' ? 'cancelled' : 'stale',
                'turn_id' => $turn['id'],
            ]);
            $this->refreshSessionState((string) $turn['session_id']);
            $classified = FailureClassifier::classify($result);
            $workerId = $this->pdo->prepare('SELECT worker_id, profile_alias FROM sessions WHERE id = :id');
            $workerId->execute(['id' => $turn['session_id']]);
            $sessionRow = $workerId->fetch();
            $alias = isset($turn['profile_alias']) && is_string($turn['profile_alias']) && $turn['profile_alias'] !== ''
                ? (string) $turn['profile_alias']
                : (is_array($sessionRow) && is_string($sessionRow['profile_alias'] ?? null) && $sessionRow['profile_alias'] !== ''
                    ? (string) $sessionRow['profile_alias']
                    : 'cached-login');
            $credentials = new CredentialService($this->pdo, $this->changes);
            if ($classified['class'] === 'quota_exhausted') {
                $turn['status'] = $turnStatus;
                $credentials->handleQuotaBoundary((string) $turn['session_id'], $turn, $result);
            } elseif ($classified['class'] === 'rate_throttle' && is_array($sessionRow)) {
                $credentials->handleThrottle((string) $sessionRow['worker_id'], $alias, $result['retryAfter'] ?? null, (string) $turn['session_id']);
            } elseif ($classified['class'] === 'auth_failure' && is_array($sessionRow)) {
                $credentials->handleAuthFailure((string) $sessionRow['worker_id'], $alias);
            } elseif ($classified['class'] === 'billing_disabled' && is_array($sessionRow)) {
                $credentials->handleBillingDisabled((string) $sessionRow['worker_id'], $alias);
            }
            if ($this->shouldPauseForGit($error, $result['gitSummary'] ?? null)) {
                $pause = $this->pdo->prepare(
                    'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
                );
                $pause->execute(['state' => 'paused', 'id' => $turn['session_id']]);
                $this->changes->append('session', (string) $turn['session_id'], 1, 'paused');
            }
            $this->recordInboxOutcome((string) $turn['session_id'], (string) $turn['id'], $turnStatus, $error);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function markClaimed(string $commandId): void
    {
        $command = $this->pdo->prepare('SELECT turn_id, type FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || !in_array((string) $row['type'], ['session.turn', 'workflow.prompt'], true) || !is_string($row['turn_id'])) {
            return;
        }
        $update = $this->pdo->prepare(
            "UPDATE turns SET status = 'claimed', started_at = COALESCE(started_at, UTC_TIMESTAMP()), revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id AND status = 'queued'"
        );
        $update->execute(['id' => $row['turn_id']]);
        $turn = $this->turnRow((string) $row['turn_id']);
        if ($turn !== null) {
            $this->refreshSessionState((string) $turn['session_id']);
        }
    }

    public function requeueExpired(string $commandId): void
    {
        $command = $this->pdo->prepare('SELECT turn_id, type FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || !in_array((string) $row['type'], ['session.turn', 'workflow.prompt'], true) || !is_string($row['turn_id'])) {
            return;
        }
        $update = $this->pdo->prepare(
            "UPDATE turns SET status = 'queued', revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id AND status IN ('claimed', 'dispatching', 'running')"
        );
        $update->execute(['id' => $row['turn_id']]);
    }

    /** @return list<array<string, mixed>> */
    public function controlSince(string $workerId, int $cursor): array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM control_messages WHERE worker_id = :worker_id AND cursor_id > :cursor ORDER BY cursor_id ASC LIMIT 50'
        );
        $statement->execute(['worker_id' => $workerId, 'cursor' => $cursor]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $payload = json_decode((string) $row['payload'], true);
            $items[] = [
                'cursor' => (int) $row['cursor_id'],
                'kind' => $row['kind'],
                'sessionId' => $row['session_id'],
                'turnId' => $row['turn_id'],
                'payload' => is_array($payload) ? $payload : [],
            ];
        }
        return $items;
    }

    /** @param array<string, mixed> $session */
    public function projection(array $session): array
    {
        $sessionId = (string) $session['id'];
        $counts = $this->pdo->prepare(
            "SELECT
                SUM(status = 'succeeded') AS completed_count,
                SUM(status = 'queued') AS queued_count,
                SUM(status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')) AS active_count,
                COUNT(*) AS prompt_count
             FROM turns WHERE session_id = :session_id"
        );
        $counts->execute(['session_id' => $sessionId]);
        $row = $counts->fetch() ?: [];
        $active = $this->pdo->prepare(
            "SELECT t.*, m.content FROM turns t JOIN messages m ON m.id = t.message_id
             WHERE t.session_id = :session_id AND t.status IN ('claimed', 'dispatching', 'running', 'waiting_interaction', 'queued')
             ORDER BY m.sequence ASC LIMIT 1"
        );
        $active->execute(['session_id' => $sessionId]);
        $current = $active->fetch();
        $elapsed = null;
        if (is_array($current) && is_string($current['started_at'] ?? null) && $current['started_at'] !== '') {
            $started = strtotime($current['started_at'] . ' UTC');
            $elapsed = $started === false ? null : max(0, (time() - $started) * 1000);
        }
        $blocked = null;
        $state = (string) ($session['state'] ?? '');
        $waiting = $this->waitingInteractionKind($sessionId);
        if ($state === 'paused') {
            $blocked = 'paused';
        } elseif ($waiting !== null) {
            $blocked = $waiting;
            $state = $waiting;
            $session['state'] = $waiting;
        } elseif (is_array($current) && (string) ($current['error_summary'] ?? '') === 'repository_lock') {
            $blocked = 'repository_lock';
        } elseif (in_array($state, ['awaiting_answer', 'awaiting_permission', 'awaiting_plan_review'], true)) {
            $blocked = $this->lastTurnFailed($sessionId) ? 'interaction_runtime_lost' : $state;
            if ($blocked === 'interaction_runtime_lost') {
                $state = 'recovering';
                $session['state'] = 'recovering';
                $blocked = 'needs_recovery';
            }
        } elseif ($state === 'quota_blocked' || $this->pausedQuotaRun($sessionId)) {
            $state = 'quota_blocked';
            $session['state'] = 'quota_blocked';
            $blocked = 'quota_blocked';
        } elseif ($this->pausedWorkerRun($sessionId) || ($this->workerReachabilityForSession($sessionId) === 'offline' && in_array($state, ['queued', 'running', 'idle', 'offline'], true) && $this->hasOpenWork($sessionId))) {
            $state = 'offline';
            $session['state'] = 'offline';
            $blocked = 'worker_offline';
        } elseif ($state === 'failed') {
            $blocked = 'failed';
            $lastError = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $lastError->execute(['session_id' => $sessionId]);
            $summary = $lastError->fetchColumn();
            if (is_string($summary) && $summary !== '') {
                $blocked = $summary;
            }
        }
        $session['completedCount'] = (int) ($row['completed_count'] ?? 0);
        $session['queuedCount'] = (int) ($row['queued_count'] ?? 0);
        $session['promptCount'] = (int) ($row['prompt_count'] ?? 0);
        $session['promptCountKnown'] = true;
        $session['currentPromptTitle'] = is_array($current) ? substr((string) $current['content'], 0, 80) : null;
        $session['currentPhase'] = is_array($current) ? (string) $current['status'] : (string) ($session['state'] ?? 'idle');
        $session['elapsedMs'] = $elapsed;
        $session['blockedReason'] = $blocked;
        $session['gitSummary'] = $this->latestGitSummary($sessionId);
        if ($state === 'paused') {
            $gitError = is_array($session['gitSummary']) && is_string($session['gitSummary']['error'] ?? null)
                ? $session['gitSummary']['error']
                : null;
            $lastError = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $lastError->execute(['session_id' => $sessionId]);
            $summary = $lastError->fetchColumn();
            if (is_string($gitError) && $gitError !== '') {
                $session['blockedReason'] = $gitError;
            } elseif (is_string($summary) && $this->isGitPauseReason($summary)) {
                $session['blockedReason'] = $summary;
            }
        }
        $session['model'] = is_string($session['model'] ?? null) && in_array($session['model'], CapabilityCatalogue::MODELS, true)
            ? $session['model']
            : CapabilityCatalogue::DEFAULT_MODEL;
        $session['mode'] = ($session['mode'] ?? null) === 'plan' ? 'plan' : CapabilityCatalogue::DEFAULT_MODE;
        $session['currentModel'] = $session['model'];
        $session['workflowRun'] = $this->workflowRunSummary($sessionId);
        if (is_array($session['workflowRun']) && (($session['workflowRun']['cursor']['reason'] ?? '') === 'severe_error')) {
            $session['blockedReason'] = 'severe_error';
        }
        if (is_array($session['workflowRun']) && ($session['workflowRun']['status'] ?? '') === 'waiting_interaction') {
            $ask = $session['workflowRun']['pendingAttachmentAsk'] ?? null;
            $session['blockedReason'] = is_array($ask) ? 'attachment_ask' : 'workflow_approval';
        }
        $session['workflowCompleted'] = is_array($session['workflowRun']) && (($session['workflowRun']['status'] ?? '') === 'completed');
        $session['recovery'] = $this->recoveryProjection($sessionId);
        if (is_array($session['recovery'])) {
            $session['blockedReason'] = 'needs_recovery';
            $session['state'] = 'recovering';
        }
        $session['quotaResetAt'] = $this->confirmedQuotaReset($sessionId);
        if (($session['state'] ?? '') === 'quota_blocked' && $session['quotaResetAt'] === null) {
            $session['blockedReason'] = 'quota_blocked';
        }
        if (is_array($session['workflowRun']['progress'] ?? null)) {
            $progress = $session['workflowRun']['progress'];
            $session['promptCountKnown'] = ($progress['promptCountKnown'] ?? true) === true;
            if (($progress['promptCountKnown'] ?? true) !== true) {
                $session['promptCount'] = null;
            }
            if (isset($progress['currentMode']) && is_string($progress['currentMode'])) {
                $session['mode'] = $progress['currentMode'] === 'plan' ? 'plan' : $session['mode'];
            }
            if (isset($progress['currentModel']) && is_string($progress['currentModel']) && $progress['currentModel'] !== '') {
                $session['currentModel'] = $progress['currentModel'];
            }
        }
        return $session;
    }

    public function refreshAfterWorkflow(string $sessionId): void
    {
        $this->refreshSessionState($sessionId);
    }

    public function reconcileStoredState(string $sessionId): void
    {
        $session = $this->sessionRow($sessionId);
        if ($session === null || (string) $session['state'] === 'paused') {
            return;
        }
        if ($this->recoveryProjection($sessionId) !== null) {
            if ((string) $session['state'] !== 'recovering') {
                $update = $this->pdo->prepare(
                    'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
                );
                $update->execute(['state' => 'recovering', 'id' => $sessionId]);
                $this->changes->append('session', $sessionId, (int) $session['revision'] + 1, 'recovering');
            }
            return;
        }
        $next = $this->computedSessionState($sessionId);
        if ($next === (string) $session['state']) {
            return;
        }
        $update = $this->pdo->prepare(
            'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
        );
        $update->execute(['state' => $next, 'id' => $sessionId]);
        $this->changes->append('session', $sessionId, (int) $session['revision'] + 1, $next);
    }

    /** @param array<string, mixed> $result */
    public function redactResult(array $result): array
    {
        $clean = [];
        foreach (['text', 'error', 'usage', 'durationMs', 'terminal', 'retryable', 'adapter', 'nativeSessionRef', 'nativeId', 'stopReason', 'artifact', 'gitSummary', 'failureClass', 'quotaResetAt', 'retryAfter', 'code', 'status'] as $key) {
            if (array_key_exists($key, $result)) {
                $clean[$key] = $result[$key];
            }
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
            $clean['text'] = substr($clean['text'], 0, self::MAX_PROMPT);
        }
        return $clean;
    }

    public function canClaimTurn(string $sessionId): bool
    {
        $session = $this->sessionRow($sessionId);
        if ($session === null || (string) $session['state'] === 'paused' || ($session['archivedAt'] ?? null) !== null) {
            return false;
        }
        return !$this->hasActiveTurn($sessionId);
    }

    /** @return array<string, mixed> */
    private function acceptance(string $sessionId, string $messageId, string $turnId): array
    {
        $session = $this->sessionRow($sessionId);
        $message = $this->messageRow($messageId);
        $turn = $this->turnRow($turnId);
        return [
            'session' => $session === null ? null : $this->projection($session),
            'message' => $message === null ? null : $this->publicMessage($message),
            'turn' => $turn === null ? null : $this->publicTurn($turn),
        ];
    }

    /** @param array<string, mixed> $session */
    private function setSessionState(array $session, string $state, string $event, string $controlKind): array
    {
        if (!isset($session['expectedRevision']) && isset($session['revision'])) {
            // callers pass the loaded session; revision check happens in App
        }
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :revision'
            );
            $update->execute(['state' => $state, 'id' => $session['id'], 'revision' => $session['revision']]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $row = $this->sessionRow((string) $session['id']);
            $this->insertControl((string) ($row['workerId'] ?? ''), (string) $session['id'], null, $controlKind, ['state' => $state]);
            $this->changes->append('session', (string) $session['id'], (int) $session['revision'] + 1, $event);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $fresh = $this->sessionRow((string) $session['id']);
        return $this->projection($fresh ?? $session);
    }

    private function refreshSessionState(string $sessionId): void
    {
        $session = $this->sessionRow($sessionId);
        if ($session === null) {
            return;
        }
        if ((string) $session['state'] === 'paused') {
            $this->changes->append('session', $sessionId, (int) $session['revision'], 'queue');
            return;
        }
        if ($this->recoveryProjection($sessionId) !== null) {
            return;
        }
        $next = $this->computedSessionState($sessionId);
        $update = $this->pdo->prepare(
            'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
        );
        $update->execute(['state' => $next, 'id' => $sessionId]);
        $this->changes->append('session', $sessionId, (int) $session['revision'] + 1, $next);
    }

    private function recordInboxOutcome(string $sessionId, string $turnId, string $turnStatus, ?string $error): void
    {
        $session = $this->sessionRow($sessionId);
        if ($session === null) {
            return;
        }
        $notifications = new NotificationService($this->pdo, $this->changes);
        $state = (string) $session['state'];
        if ($turnStatus === 'succeeded' && $state === 'idle') {
            $notifications->writeCompletion($sessionId, $turnId);
            return;
        }
        if (in_array($turnStatus, ['failed_retryable', 'failed_permanent', 'uncertain'], true) && $state === 'failed') {
            $notifications->writeFailure($sessionId, $turnId, $error ?? 'failed');
        }
    }

    private function markTurnCancelled(string $turnId, string $messageId, bool $started): void
    {
        $turn = $this->pdo->prepare(
            "UPDATE turns SET status = 'cancelled', finished_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id AND status = 'queued'"
        );
        $turn->execute(['id' => $turnId]);
        $message = $this->pdo->prepare("UPDATE messages SET final_status = 'cancelled' WHERE id = :id");
        $message->execute(['id' => $messageId]);
        $command = $this->pdo->prepare(
            "UPDATE commands SET status = 'cancelled', revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE turn_id = :turn_id AND status = 'queued'"
        );
        $command->execute(['turn_id' => $turnId]);
        unset($started);
    }

    /** @param array<string, mixed> $payload */
    private function insertControl(string $workerId, string $sessionId, ?string $turnId, string $kind, array $payload): void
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

    private function waitingInteractionKind(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            "SELECT kind FROM interactions WHERE session_id = :session_id AND state IN ('pending', 'answered', 'delivering')
             ORDER BY issued_at DESC LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $kind = $statement->fetchColumn();
        if (!is_string($kind) || $kind === '') {
            return null;
        }
        return match ($kind) {
            'question' => 'awaiting_answer',
            'permission' => 'awaiting_permission',
            'plan_review' => 'awaiting_plan_review',
            default => 'running',
        };
    }

    private function hasActiveTurn(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM turns WHERE session_id = :session_id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction') LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function hasQueuedTurn(string $sessionId): bool
    {
        $statement = $this->pdo->prepare("SELECT 1 FROM turns WHERE session_id = :session_id AND status = 'queued' LIMIT 1");
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function hasOpenWork(string $sessionId): bool
    {
        return $this->hasActiveTurn($sessionId) || $this->hasQueuedTurn($sessionId);
    }

    private function computedSessionState(string $sessionId): string
    {
        if ($this->recoveryProjection($sessionId) !== null) {
            return 'recovering';
        }
        $waiting = $this->waitingInteractionKind($sessionId);
        if ($waiting !== null) {
            return $waiting;
        }
        if ($this->hasActiveTurn($sessionId)) {
            return 'running';
        }
        $stored = $this->sessionRow($sessionId);
        if ($this->pausedQuotaRun($sessionId) || (is_array($stored) && (string) ($stored['state'] ?? '') === 'quota_blocked')) {
            return 'quota_blocked';
        }
        if ($this->pausedWorkerRun($sessionId) || ($this->workerReachabilityForSession($sessionId) === 'offline' && $this->hasOpenWork($sessionId))) {
            return 'offline';
        }
        if ($this->pausedUserRun($sessionId)) {
            if ($this->hasQueuedManualTurn($sessionId)) {
                return 'queued';
            }
            if ($this->lastTurnFailed($sessionId)) {
                return 'failed';
            }
            return 'paused';
        }
        if ($this->hasQueuedTurn($sessionId)) {
            return 'queued';
        }
        if ($this->lastTurnFailed($sessionId) || $this->latestWorkflowRunFailed($sessionId)) {
            return 'failed';
        }
        return 'idle';
    }

    private function hasQueuedManualTurn(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM turns WHERE session_id = :session_id AND status = 'queued' AND run_id IS NULL LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function pausedUserRun(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM workflow_runs WHERE session_id = :session_id AND status = 'paused_user' LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function pausedQuotaRun(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM workflow_runs WHERE session_id = :session_id AND status = 'paused_quota' LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function pausedWorkerRun(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM workflow_runs WHERE session_id = :session_id AND status = 'paused_worker' LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    private function workerReachabilityForSession(string $sessionId): string
    {
        $statement = $this->pdo->prepare(
            'SELECT w.heartbeat_at FROM sessions s JOIN workers w ON w.id = s.worker_id WHERE s.id = :id'
        );
        $statement->execute(['id' => $sessionId]);
        $heartbeat = $statement->fetchColumn();
        if (!is_string($heartbeat) || $heartbeat === '') {
            return 'offline';
        }
        $age = time() - (strtotime($heartbeat . ' UTC') ?: 0);
        if ($age <= 10) {
            return 'online';
        }
        if ($age <= 45) {
            return 'stale';
        }
        return 'offline';
    }

    private function latestFailureClass(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            'SELECT result_json FROM commands WHERE session_id = :session_id ORDER BY updated_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        $encoded = $statement->fetchColumn();
        $result = is_string($encoded) ? json_decode($encoded, true) : null;
        if (!is_array($result)) {
            return null;
        }
        return FailureClassifier::classify($result)['class'];
    }

    private function confirmedQuotaReset(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            'SELECT result_json FROM commands WHERE session_id = :session_id ORDER BY updated_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        $encoded = $statement->fetchColumn();
        $result = is_string($encoded) ? json_decode($encoded, true) : null;
        if (!is_array($result)) {
            return null;
        }
        $classified = FailureClassifier::classify($result);
        return $classified['class'] === 'quota_exhausted' ? $classified['quotaResetAt'] : null;
    }

    private function lastTurnFailed(string $sessionId): bool
    {
        $statement = $this->pdo->prepare('SELECT status FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1');
        $statement->execute(['session_id' => $sessionId]);
        $status = $statement->fetchColumn();
        if ($status === 'uncertain') {
            $summary = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $summary->execute(['session_id' => $sessionId]);
            if ($summary->fetchColumn() === 'needs_recovery') {
                return false;
            }
        }
        return is_string($status) && in_array($status, ['failed_retryable', 'failed_permanent', 'uncertain'], true);
    }

    /** @return array<string, mixed>|null */
    private function recoveryProjection(string $sessionId): ?array
    {
        $statement = $this->pdo->prepare(
            "SELECT id, turn_id, recovery_class, dispatch_id FROM commands
             WHERE session_id = :session_id AND status = 'recovering'
             ORDER BY sequence ASC LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $command = $statement->fetch();
        if (!is_array($command)) {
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
            'handoff' => $classification === 'handoff',
        ];
    }

    private function latestWorkflowRunFailed(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            'SELECT status FROM workflow_runs WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        return $statement->fetchColumn() === 'failed';
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $input
     * @return array{0: array<string, mixed>, 1: array<string, mixed>}
     */
    private function adoptAvailableQuotaResume(array $session, array $input): array
    {
        if ((string) ($session['state'] ?? '') !== 'quota_blocked') {
            return [$session, $input];
        }
        if (($session['rehydrationRequired'] ?? false) === true) {
            throw new \InvalidArgumentException('rehydration_required');
        }
        $beforeRevision = (int) ($session['revision'] ?? 0);
        (new CredentialService($this->pdo, $this->changes))->releaseConfirmedQuotaPauses();
        $fresh = $this->pdo->prepare('SELECT state, revision, rehydration_required FROM sessions WHERE id = :id');
        $fresh->execute(['id' => $session['id']]);
        $row = $fresh->fetch();
        if (!is_array($row)) {
            throw new \InvalidArgumentException('missing');
        }
        $session['state'] = (string) $row['state'];
        $session['revision'] = (int) $row['revision'];
        $session['rehydrationRequired'] = (int) ($row['rehydration_required'] ?? 0) === 1;
        if ((string) $session['state'] === 'quota_blocked') {
            throw new \InvalidArgumentException(
                ($session['rehydrationRequired'] ?? false) === true ? 'rehydration_required' : 'profile_unavailable'
            );
        }
        if (isset($input['expectedSessionRevision']) && (int) $input['expectedSessionRevision'] === $beforeRevision) {
            $input['expectedSessionRevision'] = (int) $session['revision'];
        }
        return [$session, $input];
    }

    /** @return array<string, mixed>|null */
    private function sessionRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return null;
        }
        return [
            'id' => $row['id'],
            'projectId' => $row['project_id'],
            'workspaceId' => $row['workspace_id'],
            'workerId' => $row['worker_id'],
            'title' => $row['title'],
            'mode' => $row['mode_default'],
            'model' => $row['model_default'],
            'state' => $row['state'],
            'revision' => (int) $row['revision'],
            'archivedAt' => $row['archived_at'],
        ];
    }

    /** @return array<string, mixed>|null */
    private function messageRow(string $id): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT m.*, t.duration_ms, t.error_summary, t.usage_json, t.status AS turn_status, t.result_text,
                    t.mode AS turn_mode, t.model_id, t.model_speed, t.model_effort, t.artifact_json, t.block_execution_key
             FROM messages m
             LEFT JOIN turns t ON t.id = m.turn_id
             WHERE m.id = :id'
        );
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    private function turnRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @param array<string, mixed> $row */
    private function publicMessage(array $row): array
    {
        $assistant = (string) $row['role'] === 'assistant';
        return [
            'id' => $row['id'],
            'sessionId' => $row['session_id'],
            'sequence' => (int) $row['sequence'],
            'role' => $row['role'],
            'origin' => $row['origin'],
            'content' => $row['content'],
            'turnId' => $row['turn_id'],
            'finalStatus' => $row['final_status'],
            'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            'durationMs' => $assistant && isset($row['duration_ms']) && $row['duration_ms'] !== null ? (int) $row['duration_ms'] : null,
            'errorSummary' => $assistant ? ($row['error_summary'] ?? null) : null,
            'usage' => $assistant && isset($row['usage_json']) ? (json_decode((string) $row['usage_json'], true) ?: null) : null,
            'turnStatus' => $row['turn_status'] ?? $row['final_status'],
            'mode' => $row['turn_mode'] ?? null,
            'modelId' => $row['model_id'] ?? null,
            'modelSpeed' => $row['model_speed'] ?? null,
            'modelEffort' => $row['model_effort'] ?? null,
            'artifact' => isset($row['artifact_json']) ? (json_decode((string) $row['artifact_json'], true) ?: null) : null,
            'attachmentRefs' => $this->decodeAttachmentRefs($row['attachment_refs'] ?? null),
            'blockId' => $this->blockIdFromExecutionKey($row['block_execution_key'] ?? null),
        ];
    }

    private function blockIdFromExecutionKey(mixed $key): ?string
    {
        if (!is_string($key) || $key === '') {
            return null;
        }
        $parts = explode(':', $key);
        return count($parts) >= 3 && $parts[1] !== '' ? $parts[1] : null;
    }

    /** @return list<array<string, mixed>> */
    private function decodeAttachmentRefs(mixed $raw): array
    {
        if (!is_string($raw) || $raw === '') {
            return [];
        }
        $decoded = json_decode($raw, true);
        if (!is_array($decoded)) {
            return [];
        }
        $refs = [];
        foreach ($decoded as $item) {
            if (is_array($item)) {
                $refs[] = $item;
            }
        }
        return $refs;
    }

    /** @param array<string, mixed> $row */
    private function publicTurn(array $row): array
    {
        $usage = isset($row['usage_json']) ? json_decode((string) $row['usage_json'], true) : null;
        return [
            'id' => $row['id'],
            'sessionId' => $row['session_id'],
            'messageId' => $row['message_id'],
            'status' => $row['status'],
            'mode' => $row['mode'],
            'modelId' => $row['model_id'],
            'modelSpeed' => $row['model_speed'] ?? null,
            'modelEffort' => $row['model_effort'] ?? null,
            'artifact' => isset($row['artifact_json']) ? (json_decode((string) $row['artifact_json'], true) ?: null) : null,
            'prompt' => $row['content'] ?? null,
            'resultText' => $row['result_text'] ?? null,
            'errorSummary' => $row['error_summary'] ?? null,
            'usage' => is_array($usage) ? $usage : null,
            'profileAlias' => $row['profile_alias'] ?? null,
            'durationMs' => isset($row['duration_ms']) && $row['duration_ms'] !== null ? (int) $row['duration_ms'] : null,
            'startedAt' => !empty($row['started_at']) ? gmdate('c', strtotime((string) $row['started_at'] . ' UTC') ?: time()) : null,
            'finishedAt' => !empty($row['finished_at']) ? gmdate('c', strtotime((string) $row['finished_at'] . ' UTC') ?: time()) : null,
            'commandId' => $row['command_id'] ?? null,
            'commandStatus' => $row['command_status'] ?? null,
            'origin' => $row['origin'] ?? null,
            'runId' => $row['run_id'] ?? null,
            'blockId' => $this->blockIdFromExecutionKey($row['block_execution_key'] ?? null),
        ];
    }

    public function requestNativeCancel(string $sessionId, string $turnId): void
    {
        $row = $this->sessionRow($sessionId);
        if ($row === null) {
            return;
        }
        $this->insertControl((string) ($row['workerId'] ?? ''), $sessionId, $turnId, 'cancel', [
            'turnId' => $turnId,
        ]);
    }

    public function allocateMessageSequence(string $sessionId, bool $heldManual = false, bool $workflowOwned = false): int
    {
        $maxStatement = $this->pdo->prepare(
            'SELECT COALESCE(MAX(sequence), 0) FROM messages WHERE session_id = :session_id'
        );
        $maxStatement->execute(['session_id' => $sessionId]);
        $max = (int) $maxStatement->fetchColumn();
        $runStatement = $this->pdo->prepare(
            "SELECT id, cursor_json FROM workflow_runs
             WHERE session_id = :session_id AND status NOT IN ('failed', 'completed', 'cancelled')
             LIMIT 1 FOR UPDATE"
        );
        $runStatement->execute(['session_id' => $sessionId]);
        $run = $runStatement->fetch();
        if (!is_array($run)) {
            return $max + 1;
        }
        $cursor = json_decode((string) ($run['cursor_json'] ?? '{}'), true);
        if (!is_array($cursor)) {
            $cursor = [];
        }
        $reservedUntil = (int) ($cursor['reservedUntil'] ?? 0);
        $nextReserved = (int) ($cursor['nextReserved'] ?? 0);
        if ($heldManual) {
            return max($max, $reservedUntil) + 1;
        }
        if ($workflowOwned && $nextReserved >= 1) {
            $cursor['nextReserved'] = $nextReserved + 1;
            if ((int) $cursor['nextReserved'] > $reservedUntil) {
                $cursor['reservedUntil'] = (int) $cursor['nextReserved'];
            }
            $update = $this->pdo->prepare(
                'UPDATE workflow_runs SET cursor_json = :cursor_json, updated_at = UTC_TIMESTAMP() WHERE id = :id'
            );
            $update->execute([
                'cursor_json' => json_encode($cursor, JSON_UNESCAPED_SLASHES),
                'id' => $run['id'],
            ]);
            return $nextReserved;
        }
        $sequence = max($max + 1, $nextReserved);
        if ($sequence >= $nextReserved) {
            $cursor['nextReserved'] = $sequence + 1;
            if ((int) $cursor['nextReserved'] > $reservedUntil) {
                $cursor['reservedUntil'] = (int) $cursor['nextReserved'];
            }
            $update = $this->pdo->prepare(
                'UPDATE workflow_runs SET cursor_json = :cursor_json, updated_at = UTC_TIMESTAMP() WHERE id = :id'
            );
            $update->execute([
                'cursor_json' => json_encode($cursor, JSON_UNESCAPED_SLASHES),
                'id' => $run['id'],
            ]);
        }
        return $sequence;
    }

    private function activeWorkflowRunId(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            "SELECT id FROM workflow_runs
             WHERE session_id = :session_id AND status NOT IN ('failed', 'completed', 'cancelled')
             LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $id = $statement->fetchColumn();
        return is_string($id) && $id !== '' ? $id : null;
    }

    /** @return array<string, mixed>|null */
    private function workflowRunSummary(string $sessionId): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT id, definition_id, version, status, cursor_json, revision, active_turn_id, created_at, finished_at, program_json, counts_json, model_defaults, updated_at, session_id
             FROM workflow_runs WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return null;
        }
        $cursor = json_decode((string) $row['cursor_json'], true);
        $cursor = is_array($cursor) ? $cursor : [];
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        return [
            'id' => (string) $row['id'],
            'definitionId' => (string) $row['definition_id'],
            'version' => (int) $row['version'],
            'status' => (string) $row['status'],
            'cursor' => $cursor,
            'revision' => (int) $row['revision'],
            'activeTurnId' => $row['active_turn_id'] !== null ? (string) $row['active_turn_id'] : null,
            'pendingApproval' => ($row['status'] ?? '') === 'waiting_interaction' && (($waiting['kind'] ?? '') === 'approval')
                ? [
                    'kind' => 'workflow_approval',
                    'blockId' => $waiting['blockId'] ?? null,
                    'decisions' => $waiting['decisions'] ?? [],
                    'template' => $waiting['template'] ?? null,
                ]
                : null,
            'pendingAttachmentAsk' => ($row['status'] ?? '') === 'waiting_interaction' && (($waiting['kind'] ?? '') === 'attachment_ask')
                ? [
                    'kind' => 'attachment_ask',
                    'blockId' => $waiting['blockId'] ?? null,
                    'reason' => $waiting['reason'] ?? 'attachment_mismatch',
                    'path' => $waiting['path'] ?? null,
                ]
                : null,
            'completedBadge' => (string) $row['status'] === 'completed',
            'createdAt' => (string) $row['created_at'],
            'finishedAt' => $row['finished_at'] !== null ? (string) $row['finished_at'] : null,
        ];
    }

    private function workerAllowsFixture(?string $workerId): bool
    {
        if ($workerId === null || $workerId === '') {
            return false;
        }
        $statement = $this->pdo->prepare('SELECT capabilities FROM workers WHERE id = :id LIMIT 1');
        $statement->execute(['id' => $workerId]);
        $raw = $statement->fetchColumn();
        $capabilities = is_string($raw) ? json_decode($raw, true) : null;
        return is_array($capabilities) && in_array('fixture', $capabilities, true);
    }

    public function latestPlanArtifactPath(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            'SELECT artifact_json FROM turns WHERE session_id = :session_id AND artifact_json IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 24'
        );
        $statement->execute(['session_id' => $sessionId]);
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $artifact = $this->decodeArtifactJson($row['artifact_json'] ?? null);
            if ($artifact === null) {
                continue;
            }
            $path = $artifact['relativePath'];
            if ($this->isProjectPlanRelativePath($path)) {
                return substr($path, 0, 191);
            }
        }
        return null;
    }

    private function isProjectPlanRelativePath(string $path): bool
    {
        if ($path === '' || str_contains($path, '..') || str_starts_with($path, '/') || str_contains($path, '\\')) {
            return false;
        }
        $normalized = str_replace('\\', '/', $path);
        if (!str_ends_with(strtolower($normalized), '.plan.md')) {
            return false;
        }
        return str_contains($normalized, '/plans/') || str_starts_with($normalized, 'plans/');
    }

    /** @return array{relativePath: string}|null */
    private function decodeArtifactJson(mixed $raw): ?array
    {
        $artifact = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($artifact) || !isset($artifact['relativePath']) || !is_string($artifact['relativePath'])) {
            return null;
        }
        return ['relativePath' => $artifact['relativePath']];
    }

    /** @return array<string, mixed>|null */
    private function boundedArtifact(mixed $value): ?array
    {
        if (!is_array($value)) {
            return null;
        }
        $relativePath = isset($value['relativePath']) && is_string($value['relativePath']) ? $value['relativePath'] : '';
        $contentHash = isset($value['contentHash']) && is_string($value['contentHash']) ? $value['contentHash'] : '';
        $rootId = isset($value['rootId']) && is_string($value['rootId']) ? substr($value['rootId'], 0, 64) : 'workspace';
        $size = isset($value['size']) ? (int) $value['size'] : 0;
        if ($relativePath === '' || strlen($relativePath) > 191 || str_contains($relativePath, '..') || str_starts_with($relativePath, '/')) {
            return null;
        }
        if (preg_match('/^[a-f0-9]{64}$/', $contentHash) !== 1 || $size < 1 || $size > 262144) {
            return null;
        }
        return [
            'rootId' => $rootId,
            'relativePath' => $relativePath,
            'contentHash' => $contentHash,
            'size' => $size,
        ];
    }

    private function shouldPauseForGit(?string $error, mixed $gitSummary): bool
    {
        if (is_string($error) && $this->isGitPauseReason($error)) {
            return true;
        }
        return is_array($gitSummary) && (($gitSummary['pause'] ?? false) === true);
    }

    private function isGitPauseReason(string $reason): bool
    {
        return in_array($reason, [
            'dirty_baseline',
            'partial_git_failure',
            'missing_receipt',
            'wrong_remote',
            'wrong_branch',
            'read_only_git_mutation',
            'unrelated_dirty_staged',
            'private_file_staged',
            'default_branch_protected',
            'push_unreconciled',
            'push_failed',
            'destructive_git_denied',
        ], true);
    }

    /** @return array<string, mixed>|null */
    private function latestGitSummary(string $sessionId): ?array
    {
        $statement = $this->pdo->prepare(
            "SELECT result_json FROM commands
             WHERE session_id = :session_id AND type IN ('session.turn', 'workflow.prompt') AND result_json IS NOT NULL
             ORDER BY sequence DESC LIMIT 20"
        );
        $statement->execute(['session_id' => $sessionId]);
        $latest = null;
        foreach ($statement->fetchAll() as $row) {
            $raw = $row['result_json'] ?? null;
            $result = is_string($raw) ? json_decode($raw, true) : null;
            if (!is_array($result) || !isset($result['gitSummary']) || !is_array($result['gitSummary'])) {
                continue;
            }
            if ($latest === null) {
                $latest = $result['gitSummary'];
            }
            $latestRepos = isset($latest['repos']) && is_array($latest['repos']) ? $latest['repos'] : [];
            if ($latestRepos !== []) {
                return $latest;
            }
            $olderRepos = isset($result['gitSummary']['repos']) && is_array($result['gitSummary']['repos'])
                ? $result['gitSummary']['repos']
                : [];
            if ($olderRepos !== []) {
                $latest['repos'] = $olderRepos;
                return $latest;
            }
        }
        return $latest;
    }

    /** @param array<string, mixed> $session */
    private function projectNameForSession(array $session): ?string
    {
        $projectId = $session['projectId'] ?? null;
        if (!is_string($projectId) || $projectId === '') {
            return null;
        }
        $statement = $this->pdo->prepare('SELECT name FROM projects WHERE id = :id');
        $statement->execute(['id' => $projectId]);
        $name = $statement->fetchColumn();
        return is_string($name) && $name !== '' ? $name : null;
    }
}
