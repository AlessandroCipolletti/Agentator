<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Interaction\NotificationService;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\FailureClassifier;
use Agentator\Server\Session\CapabilityCatalogue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use PDO;

final class WorkflowRunService
{
    public const MAX_TRANSITIONS = 16;
    public const MAX_RUN_TRANSITIONS = 2000;
    public const MAX_GENERATED_TURNS = 200;
    public const MAX_LOOP_ITEMS = 200;
    public const MAX_LOOP_DEPTH = 8;
    public const FRAME = 'root';
    public const EXECUTABLE_BLOCKS = ['prompt', 'set_variable', 'approval', 'discover_files', 'for_each', 'if'];
    public const DEFERRED_BLOCKS = [];
    public const TERMINAL = ['failed', 'completed', 'cancelled'];
    public const MATERIALIZE_ERRORS = [
        'unresolved_template',
        'prompt_too_long',
        'attachment_unresolved',
        'attachment_unsupported',
        'unsupported_capability',
        'stale_catalogue',
        'unknown_root',
        'wrong_root',
    ];
    public const PAUSE_ERRORS = [
        'unknown_variable',
        'invalid_expression',
        'invalid_path',
        'division_by_zero',
        'slice_bounds',
        'expression_depth',
        'oversize_variable',
        'unresolved_template',
        'prompt_too_long',
        'attachment_unresolved',
        'attachment_unsupported',
        'unsupported_capability',
        'stale_catalogue',
        'unknown_root',
        'wrong_root',
        'readonly_builtin',
        'secret_variable',
        'discovery_invalid',
    ];
    public const ADJUSTABLE_CAPS = [
        'maxGeneratedTurns' => self::MAX_GENERATED_TURNS,
        'maxLoopItems' => self::MAX_LOOP_ITEMS,
        'maxLoopDepth' => self::MAX_LOOP_DEPTH,
        'maxRunTransitions' => self::MAX_RUN_TRANSITIONS,
    ];
    public const TERMINAL_TURN_STATES = ['succeeded', 'failed_retryable', 'failed_permanent', 'uncertain', 'cancelled'];
    public const ACTIVE = ['queued', 'running', 'waiting_interaction', 'paused_user', 'paused_quota', 'paused_worker', 'recovering'];
    public const STATUSES = [
        'queued',
        'running',
        'waiting_interaction',
        'paused_user',
        'paused_quota',
        'paused_worker',
        'recovering',
        'failed',
        'completed',
        'cancelled',
    ];

    private NotificationService $notifications;

    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private TurnService $turns,
        ?NotificationService $notifications = null,
    ) {
        $this->notifications = $notifications ?? new NotificationService($pdo, $changes);
    }

    /**
     * @param array<string, mixed> $session
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function start(array $session, array $input): array
    {
        if (($session['archivedAt'] ?? null) !== null) {
            throw new \InvalidArgumentException('session_archived');
        }
        [$session, $input] = $this->adoptAvailableQuotaResume($session, $input);
        $text = isset($input['text']) && is_string($input['text']) ? trim($input['text']) : '';
        if ($text === '' || strlen($text) > TurnService::MAX_PROMPT) {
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
        $attachments = isset($input['attachmentIds']) && is_array($input['attachmentIds']) ? $input['attachmentIds'] : [];
        if ($attachments !== []) {
            throw new \InvalidArgumentException('attachments_unsupported');
        }

        $selection = isset($input['selection']) && is_array($input['selection']) ? $input['selection'] : [];
        $definitionId = isset($selection['definitionId']) && is_string($selection['definitionId']) ? $selection['definitionId'] : '';
        if (preg_match('/^[0-9a-f-]{36}$/i', $definitionId) !== 1) {
            throw new \InvalidArgumentException('invalid_workflow');
        }

        $workerLookup = $this->pdo->prepare('SELECT worker_id, project_id, scope_snapshot, model_default, mode_default FROM sessions WHERE id = :id');
        $workerLookup->execute(['id' => $session['id']]);
        $sessionRow = $workerLookup->fetch();
        if (!is_array($sessionRow)) {
            throw new \InvalidArgumentException('missing');
        }
        $workerId = is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null;
        $catalogue = (new CapabilityCatalogue($this->pdo))->current($workerId);
        $modelInput = $input;
        $modelInput['selection'] = ['kind' => 'native', 'mode' => 'agent'];
        $choice = CapabilityCatalogue::validateSelection($modelInput, $catalogue, $this->workerAllowsFixture($workerId));
        $credentials = new CredentialService($this->pdo, $this->changes);
        $profileAlias = $credentials->selectDispatchAlias($workerId, $choice['modelId']);
        $credentials->assertDispatchAllowed($workerId, $profileAlias, $choice['modelId'], $choice['speed'], $choice['effort'], (string) $session['id']);

        $definition = $this->definitionRow($definitionId);
        if ($definition === null) {
            throw new \InvalidArgumentException('missing');
        }
        if ((int) $definition['enabled'] !== 1 || $definition['archived_at'] !== null) {
            throw new \InvalidArgumentException('workflow_unavailable');
        }
        $program = $this->definitionProgram($definition);
        $this->assertExecutable($program);
        $inputs = $this->normalizeInputs($selection['inputs'] ?? []);
        $resolvedInputs = $this->resolveInputs($program, $inputs);
        $version = 1;

        $payloadHash = hash('sha256', json_encode([
            'text' => $text,
            'definitionId' => $definitionId,
            'version' => $version,
            'inputs' => $resolvedInputs,
            'model' => $choice['modelId'],
            'speed' => $choice['speed'],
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
            $run = $this->runByMessage((string) $session['id'], (string) $prior['id']);
            return $this->acceptance((string) $session['id'], (string) $prior['id'], $run);
        }

        if ((int) $input['expectedSessionRevision'] !== (int) $session['revision']) {
            throw new \RuntimeException('conflict');
        }
        if ($this->activeRunId((string) $session['id']) !== null) {
            throw new \RuntimeException('conflict');
        }

        $messageId = Ids::uuid();
        $runId = Ids::uuid();
        $startedAt = gmdate('Y-m-d H:i:s');
        $scope = $this->decode((string) ($sessionRow['scope_snapshot'] ?? '{}'));
        $modelDefaults = [
            'modelId' => $choice['modelId'],
            'speed' => $choice['speed'],
            'effort' => $choice['effort'],
            'catalogueRevision' => $choice['catalogueRevision'],
            'mode' => is_string($sessionRow['mode_default'] ?? null) ? (string) $sessionRow['mode_default'] : 'agent',
        ];

        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare('SELECT revision, state, worker_id, title, project_id, scope_snapshot FROM sessions WHERE id = :id FOR UPDATE');
            $lock->execute(['id' => $session['id']]);
            $locked = $lock->fetch();
            if (!is_array($locked) || (int) $locked['revision'] !== (int) $session['revision']) {
                throw new \RuntimeException('conflict');
            }
            if ((string) ($locked['state'] ?? '') === 'quota_blocked') {
                throw new \InvalidArgumentException('profile_unavailable');
            }
            if ($this->activeRunId((string) $session['id']) !== null) {
                throw new \RuntimeException('conflict');
            }
            $profileAlias = $credentials->selectDispatchAlias(is_string($locked['worker_id'] ?? null) ? (string) $locked['worker_id'] : $workerId, $choice['modelId']);
            $credentials->assertDispatchAllowed(is_string($locked['worker_id'] ?? null) ? (string) $locked['worker_id'] : $workerId, $profileAlias, $choice['modelId'], $choice['speed'], $choice['effort'], (string) $session['id']);
            $credentials->rememberDispatchAlias((string) $session['id'], $profileAlias);
            $sequenceStatement = $this->pdo->prepare(
                'SELECT COALESCE(MAX(sequence), 0) + 1 FROM messages WHERE session_id = :session_id'
            );
            $sequenceStatement->execute(['session_id' => $session['id']]);
            $sequence = (int) $sequenceStatement->fetchColumn();
            $promptCount = $this->serialPromptCount($program);
            $insertMessage = $this->pdo->prepare(
                'INSERT INTO messages
                 (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
                 VALUES
                 (:id, :session_id, :sequence, :role, :origin, :content, NULL, :client_message_id, :payload_hash, NULL, :final_status, UTC_TIMESTAMP())'
            );
            $insertMessage->execute([
                'id' => $messageId,
                'session_id' => $session['id'],
                'sequence' => $sequence,
                'role' => 'owner',
                'origin' => 'manual',
                'content' => $text,
                'client_message_id' => $clientMessageId,
                'payload_hash' => $payloadHash,
                'final_status' => 'accepted',
            ]);
            $insertRun = $this->pdo->prepare(
                'INSERT INTO workflow_runs
                 (id, session_id, definition_id, version, program_json, original_text, attachment_refs, model_defaults, scope_snapshot,
                  status, cursor_json, policy_json, counts_json, active_turn_id, revision, created_at, finished_at, updated_at)
                 VALUES
                 (:id, :session_id, :definition_id, :version, :program_json, :original_text, NULL, :model_defaults, :scope_snapshot,
                  :status, :cursor_json, :policy_json, :counts_json, NULL, 1, :created_at, NULL, UTC_TIMESTAMP())'
            );
            $insertRun->execute([
                'id' => $runId,
                'session_id' => $session['id'],
                'definition_id' => $definitionId,
                'version' => $version,
                'program_json' => $this->encode($program),
                'original_text' => $text,
                'model_defaults' => $this->encode($modelDefaults),
                'scope_snapshot' => $this->encode($scope),
                'status' => 'queued',
                'cursor_json' => $this->encode([
                    'index' => 0,
                    'frame' => self::FRAME,
                    'stack' => [['kind' => 'root', 'index' => 0, 'frame' => self::FRAME]],
                    'messageId' => $messageId,
                    'waiting' => null,
                    'reservedUntil' => $sequence + (max($promptCount, self::MAX_GENERATED_TURNS) * 2),
                    'nextReserved' => $sequence + 1,
                ]),
                'policy_json' => $this->encode([
                    'maxTransitions' => self::MAX_TRANSITIONS,
                    'maxRunTransitions' => self::MAX_RUN_TRANSITIONS,
                    'maxGeneratedTurns' => self::MAX_GENERATED_TURNS,
                    'maxLoopItems' => self::MAX_LOOP_ITEMS,
                    'maxLoopDepth' => self::MAX_LOOP_DEPTH,
                ]),
                'counts_json' => $this->encode(['succeededTurns' => 0, 'generatedJobs' => 0, 'transitions' => 0]),
                'created_at' => $startedAt,
            ]);
            $this->snapshotBuiltins($runId, [
                'userPrompt' => $text,
                'userAttachments' => [],
                'runId' => $runId,
                'sessionId' => (string) $session['id'],
                'projectId' => $locked['project_id'] !== null ? (string) $locked['project_id'] : '',
                'primaryRoot' => is_string($scope['primaryRootId'] ?? null) ? (string) $scope['primaryRootId'] : '',
                'startedAt' => $startedAt,
                'defaultModel' => $choice['modelId'],
            ]);
            foreach ($resolvedInputs as $name => $value) {
                $this->writeVariable($runId, self::FRAME, (string) $name, $value, false);
            }
            $nextTitle = (string) $locked['title'];
            if ($sequence === 1 && in_array($nextTitle, ['Global session', 'New session'], true)) {
                $nextTitle = ConversationService::titleFromPrompt($text, $nextTitle);
            }
            $updateSession = $this->pdo->prepare(
                'UPDATE sessions
                 SET state = :state, title = :title, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP(),
                     model_default = :model_default
                 WHERE id = :id'
            );
            $updateSession->execute([
                'state' => (string) $locked['state'] === 'paused' ? 'paused' : 'queued',
                'title' => $nextTitle,
                'model_default' => $choice['modelId'],
                'id' => $session['id'],
            ]);
            $this->changes->append('session', (string) $session['id'], (int) $locked['revision'] + 1, 'workflow_started');
            $this->changes->append('workflow_run', $runId, 1, 'queued');
            $this->tickLocked($runId);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }

        return $this->acceptance((string) $session['id'], $messageId, $this->get($runId));
    }

    /** @return array<string, mixed>|null */
    public function get(string $id): ?array
    {
        $row = $this->runRow($id);
        return $row === null ? null : $this->publicRun($row, true);
    }

    /**
     * @param array<string, mixed> $query
     * @return array{items: list<array<string, mixed>>, nextCursor: string|null, schemaVersion: int}
     */
    public function listForDefinition(string $definitionId, array $query): array
    {
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : '';
        $sql = 'SELECT * FROM workflow_runs WHERE definition_id = :definition_id';
        $params = ['definition_id' => $definitionId];
        if ($after !== '') {
            $cursor = $this->runRow($after);
            if ($cursor !== null) {
                $sql .= ' AND (created_at < :created_at OR (created_at = :created_at_eq AND id < :cursor_id))';
                $params['created_at'] = $cursor['created_at'];
                $params['created_at_eq'] = $cursor['created_at'];
                $params['cursor_id'] = $cursor['id'];
            }
        }
        $sql .= ' ORDER BY created_at DESC, id DESC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $items[] = $this->publicRun($row, false);
            }
        }
        $next = null;
        if (count($items) > $limit) {
            $items = array_slice($items, 0, $limit);
            $next = (string) ($items[count($items) - 1]['id'] ?? '');
        }
        return ['items' => $items, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return array<string, mixed>|null */
    public function summaryForSession(string $sessionId): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM workflow_runs WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        $row = $statement->fetch();
        return is_array($row) ? $this->publicRun($row, true) : null;
    }

    public function activeRunId(string $sessionId): ?string
    {
        $statement = $this->pdo->prepare(
            "SELECT id FROM workflow_runs
             WHERE session_id = :session_id AND status NOT IN ('failed', 'completed', 'cancelled')
             ORDER BY created_at DESC LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $id = $statement->fetchColumn();
        return is_string($id) && $id !== '' ? $id : null;
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function pause(string $id, array $input): array
    {
        return $this->control($id, $input, 'pause');
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function resume(string $id, array $input): array
    {
        return $this->control($id, $input, 'resume');
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function cancel(string $id, array $input): array
    {
        return $this->control($id, $input, 'cancel');
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function requestPreview(string $id, array $input): array
    {
        $relativePath = isset($input['relativePath']) && is_string($input['relativePath']) ? trim($input['relativePath']) : '';
        $contentHash = isset($input['contentHash']) && is_string($input['contentHash']) ? trim($input['contentHash']) : '';
        $rootId = isset($input['rootId']) && is_string($input['rootId']) ? trim($input['rootId']) : '';
        if ($relativePath === '' || str_contains($relativePath, '..') || str_contains($relativePath, '\\') || str_contains($relativePath, "\0") || str_starts_with($relativePath, '/')) {
            throw new \InvalidArgumentException('invalid_path');
        }
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($id);
            $this->requireRevision($run, $input);
            $ref = $this->frozenPreviewRef($run, $relativePath, $contentHash, $rootId);
            if ($ref === null) {
                throw new \InvalidArgumentException('unknown_artifact');
            }
            $cursor = $this->decode((string) $run['cursor_json']);
            $existing = is_array($cursor['lastPreview'] ?? null) ? $cursor['lastPreview'] : null;
            if (
                is_array($existing)
                && ($existing['relativePath'] ?? '') === $ref['relativePath']
                && ($existing['contentHash'] ?? '') === $ref['contentHash']
                && isset($existing['preview'])
                && is_string($existing['preview'])
            ) {
                $this->pdo->commit();
                return $this->get($id) ?? [];
            }
            $commandId = Ids::uuid();
            $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
            try {
                $commandSequence = (int) $this->pdo->query('SELECT COALESCE(MAX(sequence), 0) + 1 FROM commands')->fetchColumn();
                $session = $this->pdo->prepare('SELECT worker_id FROM sessions WHERE id = :id');
                $session->execute(['id' => $run['session_id']]);
                $workerId = $session->fetchColumn();
                $insertCommand = $this->pdo->prepare(
                    'INSERT INTO commands
                     (id, type, worker_id, session_id, payload, turn_id, sequence, status, dedup_key, lease_owner, lease_expires_at,
                      fencing_generation, attempts, next_attempt_at, revision, expires_at, result_json, created_at, updated_at)
                     VALUES
                     (:id, :type, :worker_id, :session_id, :payload, NULL, :sequence, :status, :dedup_key, NULL, NULL,
                      0, 0, UTC_TIMESTAMP(), 1, NULL, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
                );
                $insertCommand->execute([
                    'id' => $commandId,
                    'type' => 'workflow.preview',
                    'worker_id' => $workerId,
                    'session_id' => $run['session_id'],
                    'payload' => $this->encode([
                        'runId' => $run['id'],
                        'sessionId' => $run['session_id'],
                        'rootId' => $ref['rootId'],
                        'relativePath' => $ref['relativePath'],
                        'contentHash' => $ref['contentHash'],
                    ]),
                    'sequence' => $commandSequence,
                    'status' => 'queued',
                    'dedup_key' => 'workflow.preview:' . hash('sha256', $run['id'] . ':' . $ref['relativePath'] . ':' . $ref['contentHash'] . ':' . $commandId),
                ]);
            } finally {
                $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            }
            $cursor['previewPending'] = [
                'commandId' => $commandId,
                'relativePath' => $ref['relativePath'],
                'contentHash' => $ref['contentHash'],
            ];
            $this->storeRun($run, (string) $run['status'], $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
            $this->changes->append('command', $commandId, 1, 'queued');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    public function applyPreviewResult(string $commandId): void
    {
        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || (string) $row['type'] !== 'workflow.preview') {
            return;
        }
        if (!in_array((string) $row['status'], ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
            return;
        }
        $payload = $this->decode((string) ($row['payload'] ?? '{}'));
        $runId = isset($payload['runId']) && is_string($payload['runId']) ? $payload['runId'] : '';
        if ($runId === '') {
            return;
        }
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($runId);
            $cursor = $this->decode((string) $run['cursor_json']);
            $result = $this->decodeNullable($row['result_json'] ?? null);
            $result = is_array($result) ? $result : [];
            if ((string) $row['status'] === 'succeeded' && isset($result['preview']) && is_string($result['preview'])) {
                $cursor['lastPreview'] = [
                    'relativePath' => isset($result['relativePath']) && is_string($result['relativePath']) ? $result['relativePath'] : ($payload['relativePath'] ?? ''),
                    'contentHash' => isset($result['contentHash']) && is_string($result['contentHash']) ? $result['contentHash'] : ($payload['contentHash'] ?? ''),
                    'size' => isset($result['size']) ? (int) $result['size'] : 0,
                    'preview' => substr($result['preview'], 0, 24000),
                    'previewTruncated' => ($result['previewTruncated'] ?? false) === true,
                    'rootId' => $payload['rootId'] ?? null,
                ];
                unset($cursor['previewError']);
            } else {
                $cursor['previewError'] = isset($result['error']) && is_string($result['error']) ? $result['error'] : 'preview_failed';
            }
            unset($cursor['previewPending']);
            $this->storeRun($run, (string) $run['status'], $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function insertPaused(string $id, array $input): array
    {
        $text = isset($input['text']) && is_string($input['text']) ? trim($input['text']) : '';
        $clientMessageId = isset($input['clientMessageId']) && is_string($input['clientMessageId']) ? trim($input['clientMessageId']) : '';
        if ($text === '' || strlen($text) > TurnService::MAX_PROMPT) {
            throw new \InvalidArgumentException('invalid_prompt');
        }
        if (CredentialService::textContainsSecret($text)) {
            throw new \InvalidArgumentException('secret_prompt');
        }
        if ($clientMessageId === '' || strlen($clientMessageId) > 64 || preg_match('/^[A-Za-z0-9._:-]+$/', $clientMessageId) !== 1) {
            throw new \InvalidArgumentException('invalid_client_message_id');
        }
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($id);
            $this->requireRevision($run, $input);
            if ((string) $run['status'] !== 'paused_user') {
                throw new \RuntimeException('conflict');
            }
            if ($this->runHasInFlightTurn((string) $run['id'])) {
                throw new \RuntimeException('conflict');
            }
            $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id FOR UPDATE');
            $session->execute(['id' => $run['session_id']]);
            $sessionRow = $session->fetch();
            if (!is_array($sessionRow)) {
                throw new \InvalidArgumentException('missing');
            }
            $existing = $this->pdo->prepare(
                'SELECT id, turn_id, payload_hash FROM messages WHERE session_id = :session_id AND client_message_id = :client_message_id LIMIT 1'
            );
            $payloadHash = hash('sha256', json_encode(['text' => $text, 'insert' => true], JSON_UNESCAPED_SLASHES) ?: '');
            $existing->execute(['session_id' => $run['session_id'], 'client_message_id' => $clientMessageId]);
            $prior = $existing->fetch();
            if (is_array($prior)) {
                if ((string) $prior['payload_hash'] !== $payloadHash) {
                    throw new \RuntimeException('conflict');
                }
                $this->pdo->commit();
                return $this->get($id) ?? [];
            }
            $defaults = $this->decode((string) $run['model_defaults']);
            $mode = isset($defaults['mode']) && $defaults['mode'] === 'plan' ? 'plan' : 'agent';
            $modelId = isset($defaults['modelId']) && is_string($defaults['modelId']) && $defaults['modelId'] !== '' ? $defaults['modelId'] : 'grok-4.7';
            $speed = isset($defaults['speed']) && is_string($defaults['speed']) ? $defaults['speed'] : 'standard';
            $effort = isset($defaults['effort']) && is_string($defaults['effort']) ? $defaults['effort'] : null;
            $profileAlias = $this->selectedDispatchAlias(
                is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null,
                (string) $run['session_id'],
                $modelId,
                $speed,
                $effort
            );
            $messageId = Ids::uuid();
            $turnId = Ids::uuid();
            $commandId = Ids::uuid();
            $sequence = $this->turns->allocateMessageSequence((string) $run['session_id'], false, true);
            $run = $this->lockRun($id);
            $insertMessage = $this->pdo->prepare(
                'INSERT INTO messages
                 (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
                 VALUES
                 (:id, :session_id, :sequence, :role, :origin, :content, NULL, :client_message_id, :payload_hash, :turn_id, :final_status, UTC_TIMESTAMP())'
            );
            $insertMessage->execute([
                'id' => $messageId,
                'session_id' => $run['session_id'],
                'sequence' => $sequence,
                'role' => 'owner',
                'origin' => 'manual',
                'content' => $text,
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
                'session_id' => $run['session_id'],
                'message_id' => $messageId,
                'mode' => $mode,
                'model_id' => $modelId,
                'model_speed' => $speed,
                'model_effort' => $effort,
                'catalogue_revision' => $defaults['catalogueRevision'] ?? null,
                'profile_alias' => $profileAlias,
                'status' => 'queued',
            ]);
            $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
            try {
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
                    'worker_id' => $sessionRow['worker_id'],
                    'session_id' => $run['session_id'],
                    'payload' => $this->encode([
                        'sessionId' => $run['session_id'],
                        'turnId' => $turnId,
                        'messageId' => $messageId,
                        'text' => $text,
                        'mode' => $mode,
                        'model' => $modelId,
                        'speed' => $speed,
                        'effort' => $effort,
                        'pauseAndInsert' => true,
                        'runId' => $run['id'],
                        'profileAlias' => $profileAlias,
                        'scope' => $this->decode((string) ($sessionRow['scope_snapshot'] ?? '{}')),
                        'projectName' => $this->projectNameForSessionRow($sessionRow),
                    ]),
                    'turn_id' => $turnId,
                    'sequence' => $commandSequence,
                    'status' => 'queued',
                    'dedup_key' => 'session.turn:' . $run['session_id'] . ':' . $clientMessageId,
                ]);
            } finally {
                $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            }
            $cursor = $this->decode((string) $run['cursor_json']);
            $cursor['pauseAndInsert'] = [
                'turnId' => $turnId,
                'messageId' => $messageId,
                'sequence' => $sequence,
            ];
            $reservedUntil = (int) ($cursor['reservedUntil'] ?? 0);
            $nextReserved = (int) ($cursor['nextReserved'] ?? 0);
            if ($nextReserved > $reservedUntil) {
                $cursor['reservedUntil'] = $nextReserved;
            }
            $this->storeRun($run, 'paused_user', $cursor, null);
            $this->pdo->prepare(
                "UPDATE sessions SET state = 'queued', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id"
            )->execute(['id' => $run['session_id']]);
            $this->changes->append('session', (string) $run['session_id'], (int) $sessionRow['revision'] + 1, 'pause_and_insert');
            $this->changes->append('turn', $turnId, 1, 'queued');
            $this->changes->append('command', $commandId, 1, 'queued');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function answer(string $id, array $input): array
    {
        $decision = isset($input['decision']) && is_string($input['decision']) ? trim($input['decision']) : '';
        if ($decision === '') {
            throw new \InvalidArgumentException('invalid_decision');
        }
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($id);
            $this->requireRevision($run, $input);
            if ((string) $run['status'] !== 'waiting_interaction') {
                throw new \RuntimeException('conflict');
            }
            $cursor = $this->decode((string) $run['cursor_json']);
            $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
            if ($waiting === null) {
                throw new \RuntimeException('conflict');
            }
            if (($waiting['kind'] ?? '') === 'attachment_ask') {
                if ($decision !== 'fail') {
                    throw new \InvalidArgumentException('invalid_decision');
                }
                $executionKey = (string) ($waiting['executionKey'] ?? '');
                $reason = isset($waiting['reason']) && is_string($waiting['reason']) ? $waiting['reason'] : 'attachment_mismatch';
                $this->updateBlockRun($executionKey, 'failed', ['error' => $reason, 'asked' => true]);
                $this->finishRun($run, 'failed', $cursor, $reason);
                $this->releaseHeldTurns((string) $run['session_id']);
                $this->pdo->commit();
                return $this->get($id) ?? [];
            }
            if (($waiting['kind'] ?? '') !== 'approval') {
                throw new \RuntimeException('conflict');
            }
            $block = $this->currentBlock($run, $cursor);
            $decisions = isset($block['decisions']) && is_array($block['decisions']) ? $block['decisions'] : [];
            if (!in_array($decision, $decisions, true)) {
                throw new \InvalidArgumentException('invalid_decision');
            }
            $executionKey = (string) ($waiting['executionKey'] ?? '');
            $blockRun = $this->blockRunByKey($executionKey);
            if ($blockRun === null || (string) $blockRun['status'] !== 'waiting') {
                throw new \RuntimeException('conflict');
            }
            $existingOutput = $this->decodeNullable($blockRun['output_json'] ?? null);
            if (is_array($existingOutput) && isset($existingOutput['decision'])) {
                throw new \RuntimeException('conflict');
            }
            $approved = !$this->isNegativeDecision($decision);
            $this->updateBlockRun($executionKey, $approved ? 'succeeded' : 'cancelled', [
                'decision' => $decision,
                'approved' => $approved,
            ]);
            if (isset($block['saveAs']) && is_string($block['saveAs']) && $block['saveAs'] !== '') {
                $this->writeVariable((string) $run['id'], $this->framePath($cursor), $block['saveAs'], $decision, false);
            }
            if (!$approved) {
                $this->finishRun($run, 'cancelled', $cursor, 'approval_denied');
                $this->releaseHeldTurns((string) $run['session_id']);
                $this->pdo->commit();
                return $this->get($id) ?? [];
            }
            $cursor = $this->advanceCursor($run, $cursor);
            $cursor['waiting'] = null;
            $this->storeRun($run, 'running', $cursor, null);
            $this->tickLocked($id);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    public function tickDue(): int
    {
        $this->reconcileCancelledMessages();
        (new CredentialService($this->pdo, $this->changes))->releaseConfirmedQuotaPauses();
        $this->reconcileInterruptionPauses();
        $statement = $this->pdo->query(
            "SELECT id, status, cursor_json FROM workflow_runs
             WHERE status IN ('queued', 'running', 'waiting_interaction', 'recovering', 'paused_user', 'paused_quota', 'paused_worker', 'cancelled', 'failed')
             ORDER BY updated_at ASC, id ASC
             LIMIT 40"
        );
        $count = 0;
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row) || $count >= 8) {
                continue;
            }
            $cursor = $this->decode((string) ($row['cursor_json'] ?? '{}'));
            $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
            if (in_array((string) ($row['status'] ?? ''), ['paused_user', 'paused_quota', 'paused_worker', 'cancelled', 'failed'], true)) {
                if (in_array((string) ($row['status'] ?? ''), ['paused_quota', 'paused_worker'], true)) {
                    continue;
                }
                if ($waiting === null || !in_array(($waiting['kind'] ?? ''), ['prompt', 'discover'], true)) {
                    continue;
                }
            }
            if ((string) ($row['status'] ?? '') === 'recovering') {
                continue;
            }
            if ((string) ($row['status'] ?? '') === 'waiting_interaction' && ($waiting === null || !in_array(($waiting['kind'] ?? ''), ['prompt', 'discover'], true))) {
                continue;
            }
            if ($waiting !== null && ($waiting['kind'] ?? '') === 'prompt') {
                $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) ? $waiting['turnId'] : '';
                $turnStatus = '';
                $turnError = '';
                if ($turnId !== '') {
                    $turn = $this->pdo->prepare('SELECT status, error_summary FROM turns WHERE id = :id');
                    $turn->execute(['id' => $turnId]);
                    $turnRow = $turn->fetch();
                    $turnStatus = is_array($turnRow) ? (string) ($turnRow['status'] ?? '') : '';
                    $turnError = is_array($turnRow) ? (string) ($turnRow['error_summary'] ?? '') : '';
                }
                if ($turnStatus === 'uncertain' && $turnError === 'needs_recovery') {
                    continue;
                }
                if (!in_array($turnStatus, self::TERMINAL_TURN_STATES, true)) {
                    continue;
                }
            } elseif ($waiting !== null && ($waiting['kind'] ?? '') === 'discover') {
                $commandId = isset($waiting['commandId']) && is_string($waiting['commandId']) ? $waiting['commandId'] : '';
                $commandStatus = '';
                if ($commandId !== '') {
                    $command = $this->pdo->prepare('SELECT status FROM commands WHERE id = :id');
                    $command->execute(['id' => $commandId]);
                    $commandStatus = (string) $command->fetchColumn();
                }
                if (!in_array($commandStatus, ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
                    continue;
                }
            } elseif ($waiting !== null) {
                continue;
            }
            $this->tick((string) $row['id']);
            $count++;
        }
        return $count;
    }

    public function tick(string $runId): void
    {
        $this->pdo->beginTransaction();
        try {
            $this->tickLocked($runId);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function completeFixturePrompt(string $runId, ?string $resultText = 'fixture prompt complete'): array
    {
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($runId);
            if (!in_array((string) $run['status'], ['running', 'queued'], true)) {
                throw new \RuntimeException('conflict');
            }
            $cursor = $this->decode((string) $run['cursor_json']);
            $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
            if ($waiting === null || ($waiting['kind'] ?? '') !== 'prompt') {
                throw new \RuntimeException('conflict');
            }
            $executionKey = (string) ($waiting['executionKey'] ?? '');
            $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) ? $waiting['turnId'] : null;
            $commandId = isset($waiting['commandId']) && is_string($waiting['commandId']) ? $waiting['commandId'] : null;
            $output = ['result' => $resultText, 'fixture' => true];
            $block = $this->currentBlock($run, $cursor);
            if ($this->attachmentChangePolicy($block) === 'reread') {
                $output = array_merge($output, $this->rereadRecord($run, ['artifact_json' => null, 'id' => $turnId], (string) ($commandId ?? '')));
            }
            $this->updateBlockRun($executionKey, 'succeeded', $output);
            if ($turnId !== null) {
                $updateTurn = $this->pdo->prepare(
                    "UPDATE turns SET status = 'succeeded', result_text = :result_text, finished_at = UTC_TIMESTAMP(),
                            revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND status = 'queued'"
                );
                $updateTurn->execute(['result_text' => $resultText, 'id' => $turnId]);
                $updateMessage = $this->pdo->prepare(
                    "UPDATE messages SET final_status = 'succeeded' WHERE turn_id = :turn_id AND final_status = 'queued'"
                );
                $updateMessage->execute(['turn_id' => $turnId]);
            }
            if ($commandId !== null) {
                $updateCommand = $this->pdo->prepare(
                    "UPDATE commands SET status = 'succeeded', revision = revision + 1, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND type = 'workflow.prompt' AND status = 'queued'"
                );
                $updateCommand->execute(['id' => $commandId]);
            }
            $block = $this->currentBlock($run, $cursor);
            if (isset($block['saveResultAs']) && is_string($block['saveResultAs']) && $block['saveResultAs'] !== '') {
                $this->writeVariable($runId, $this->framePath($cursor), $block['saveResultAs'], $resultText, false);
            }
            $counts = $this->decode((string) $run['counts_json']);
            $counts['succeededTurns'] = (int) ($counts['succeededTurns'] ?? 0) + 1;
            $cursor = $this->advanceCursor($run, $cursor);
            $cursor['waiting'] = null;
            $this->storeRun($run, 'running', $cursor, null, $counts);
            $this->tickLocked($runId);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($runId) ?? [];
    }

    public function writeBuiltin(string $runId, string $name, mixed $value): void
    {
        if (in_array($name, WorkflowValidator::BUILTINS, true)) {
            throw new \InvalidArgumentException('readonly_builtin');
        }
        $this->writeVariable($runId, self::FRAME, $name, $value, false);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    private function control(string $id, array $input, string $action): array
    {
        $this->pdo->beginTransaction();
        try {
            $run = $this->lockRun($id);
            $this->requireRevision($run, $input);
            $status = (string) $run['status'];
            $cursor = $this->decode((string) $run['cursor_json']);
            if ($action === 'pause') {
                if (!in_array($status, ['queued', 'running', 'waiting_interaction'], true)) {
                    throw new \RuntimeException('conflict');
                }
                $cursor['pausedFrom'] = $status;
                $cursor['pauseRequested'] = true;
                $activeTurnId = $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null;
                $this->storeRun($run, 'paused_user', $cursor, $activeTurnId);
                if (!$this->runHasInFlightTurn((string) $run['id'])) {
                    $this->setSessionState((string) $run['session_id'], 'paused');
                }
            } elseif ($action === 'resume') {
                if (!in_array($status, ['paused_user', 'paused_quota', 'paused_worker'], true)) {
                    throw new \RuntimeException('conflict');
                }
                if ($status === 'paused_worker' && $this->workerReachabilityForSession((string) $run['session_id']) !== 'online') {
                    throw new \RuntimeException('conflict');
                }
                $this->applyCapAdjustment($run, $input);
                $run = $this->lockRun($id);
                $cursor = $this->decode((string) $run['cursor_json']);
                if ($status === 'paused_quota') {
                    (new CredentialService($this->pdo, $this->changes))->assertQuotaResumeAllowed((string) $run['session_id']);
                    $cursor = $this->advancePastQuotaFailure($run, $cursor);
                }
                $severe = ($cursor['reason'] ?? '') === 'severe_error';
                $skipFailed = ($input['skipFailed'] ?? false) === true;
                if ($severe && $skipFailed) {
                    $cursor = $this->skipSevereFailure($run, $cursor);
                } elseif ($severe && !$this->requeueNeverStartedSevere($run, $cursor)) {
                    throw new \RuntimeException('conflict');
                }
                $resume = is_string($cursor['pausedFrom'] ?? null) ? (string) $cursor['pausedFrom'] : 'running';
                unset($cursor['pausedFrom'], $cursor['pauseRequested'], $cursor['reason'], $cursor['quotaResetAt']);
                $session = $this->pdo->prepare('SELECT state FROM sessions WHERE id = :id');
                $session->execute(['id' => $run['session_id']]);
                if (in_array((string) $session->fetchColumn(), ['paused', 'offline', 'quota_blocked', 'failed'], true)) {
                    $this->pdo->prepare(
                        "UPDATE sessions SET state = 'queued', revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id"
                    )->execute(['id' => $run['session_id']]);
                }
                if ($resume === 'waiting_interaction') {
                    $this->storeRun($run, 'waiting_interaction', $cursor, null);
                } else {
                    $this->storeRun($run, 'running', $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
                    $this->tickLocked($id);
                }
            } else {
                if (in_array($status, self::TERMINAL, true)) {
                    throw new \RuntimeException('conflict');
                }
                $cancelUnsent = ($input['cancelUnsent'] ?? true) === true;
                $cancelActive = ($input['cancelActive'] ?? true) === true;
                if (!$cancelUnsent && !$cancelActive) {
                    throw new \InvalidArgumentException('cancel_target');
                }
                $turnIds = isset($input['turnIds']) && is_array($input['turnIds']) ? $input['turnIds'] : [];
                $blockIds = isset($input['blockIds']) && is_array($input['blockIds']) ? $input['blockIds'] : [];
                if ($cancelActive) {
                    $this->requestActiveCancel($run);
                }
                $this->cancelPendingJobs($run, false, $cancelUnsent ? $turnIds : [], $cancelUnsent ? $blockIds : []);
                $remaining = $this->remainingModifications((string) $run['session_id']);
                $cursor['remainingModifications'] = $remaining;
                $cursor['cancelActive'] = $cancelActive;
                $cursor['cancelUnsent'] = $cancelUnsent;
                $cursor['reason'] = 'cancelled';
                if ($this->runHasInFlightTurn((string) $run['id'])) {
                    $activeTurnId = $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null;
                    $this->storeRun($run, 'cancelled', $cursor, $activeTurnId);
                    $this->notifications?->writeWorkflowFailure((string) $run['session_id'], (string) $run['id'], 'cancelled');
                } else {
                    $this->finishRun($run, 'cancelled', $cursor, 'cancelled');
                    $this->releaseHeldTurns((string) $run['session_id']);
                }
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    private function tickLocked(string $runId): void
    {
        $run = $this->lockRun($runId);
        $status = (string) $run['status'];
        if (in_array($status, self::TERMINAL, true) || in_array($status, ['paused_quota', 'paused_worker', 'recovering'], true)) {
            if (in_array($status, self::TERMINAL, true)) {
                $this->recordTerminalWaitingPrompt($run);
                $this->settleTerminalRun($runId);
            }
            return;
        }
        if ($status === 'waiting_interaction') {
            $cursor = $this->decode((string) $run['cursor_json']);
            $waitingKind = is_array($cursor['waiting'] ?? null) ? (string) ($cursor['waiting']['kind'] ?? '') : '';
            if (!in_array($waitingKind, ['prompt', 'discover'], true)) {
                return;
            }
        }
        if ($status === 'paused_user') {
            $cursor = $this->decode((string) $run['cursor_json']);
            if (is_array($cursor['waiting'] ?? null) && ($cursor['waiting']['kind'] ?? '') === 'prompt') {
                $this->recoverWaitingPrompt($run, $cursor);
            } elseif (is_array($cursor['waiting'] ?? null) && ($cursor['waiting']['kind'] ?? '') === 'discover') {
                $this->recoverWaitingDiscover($run, $cursor);
                $fresh = $this->lockRun($runId);
                if ((string) $fresh['status'] === 'paused_user' && !$this->runHasInFlightTurn($runId)) {
                    $this->setSessionState((string) $fresh['session_id'], 'paused');
                }
            }
            return;
        }
        if ($this->sessionHasActiveNativeTurn((string) $run['session_id'])) {
            if ($status !== 'queued') {
                $this->storeRun($run, 'queued', $this->decode((string) $run['cursor_json']), $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
            }
            return;
        }
        $cursor = $this->decode((string) $run['cursor_json']);
        if (is_array($cursor['waiting'] ?? null)) {
            if (($cursor['waiting']['kind'] ?? '') === 'discover') {
                $recovered = $this->recoverWaitingDiscover($run, $cursor);
                if ($recovered !== 'advanced') {
                    return;
                }
                $run = $this->lockRun($runId);
                if (in_array((string) $run['status'], self::TERMINAL, true) || in_array((string) $run['status'], ['paused_user', 'paused_quota', 'paused_worker', 'waiting_interaction'], true)) {
                    return;
                }
                $cursor = $this->decode((string) $run['cursor_json']);
                if (is_array($cursor['waiting'] ?? null)) {
                    return;
                }
            } elseif (($cursor['waiting']['kind'] ?? '') !== 'prompt') {
                return;
            } else {
                $recovered = $this->recoverWaitingPrompt($run, $cursor);
                if ($recovered !== 'advanced') {
                    return;
                }
                $run = $this->lockRun($runId);
                if (in_array((string) $run['status'], self::TERMINAL, true) || in_array((string) $run['status'], ['paused_user', 'paused_quota', 'paused_worker', 'waiting_interaction'], true)) {
                    return;
                }
                $cursor = $this->decode((string) $run['cursor_json']);
                if (is_array($cursor['waiting'] ?? null)) {
                    return;
                }
            }
        }
        $program = $this->decode((string) $run['program_json']);
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        $cursor = $this->ensureStack($cursor);
        $this->persistKnownSerialPrompts($run, $blocks, (int) ($cursor['index'] ?? 0));
        $counts = $this->decode((string) $run['counts_json']);
        $transitions = 0;
        $policy = $this->decode((string) $run['policy_json']);
        $max = (int) ($policy['maxTransitions'] ?? self::MAX_TRANSITIONS);
        $max = max(1, min(self::MAX_TRANSITIONS, $max));
        $maxRunTransitions = max(1, (int) ($policy['maxRunTransitions'] ?? self::MAX_RUN_TRANSITIONS));
        $maxGeneratedTurns = max(1, (int) ($policy['maxGeneratedTurns'] ?? self::MAX_GENERATED_TURNS));

        while ($transitions < $max) {
            if ((int) ($counts['transitions'] ?? 0) >= $maxRunTransitions) {
                $this->pauseForCap($run, $cursor, $counts, 'cap_transitions');
                return;
            }
            $cursor = $this->ensureStack($cursor);
            $block = $this->currentBlock($run, $cursor);
            if ($block === []) {
                if ($this->stackFinished($run, $cursor)) {
                    if ($this->hasPendingJobs($runId)) {
                        $this->storeRun($run, 'running', $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null, $counts);
                        return;
                    }
                    $this->finishRun($run, 'completed', $cursor, null, $counts);
                    $this->releaseHeldTurns((string) $run['session_id']);
                    return;
                }
                $cursor = $this->advanceCursor($run, $cursor);
                $transitions++;
                continue;
            }
            $type = isset($block['type']) && is_string($block['type']) ? $block['type'] : '';
            $blockId = isset($block['id']) && is_string($block['id']) ? $block['id'] : '';
            if ($blockId === '' || !in_array($type, self::EXECUTABLE_BLOCKS, true)) {
                $this->finishRun($run, 'failed', $cursor, 'deferred_block', $counts);
                $this->releaseHeldTurns((string) $run['session_id']);
                return;
            }
            $frame = $this->framePath($cursor);
            $executionKey = $this->executionKey($runId, $blockId, $frame);
            $existing = $this->blockRunByKey($executionKey);
            if ($existing !== null && in_array((string) $existing['status'], ['succeeded', 'skipped'], true)) {
                $cursor = $this->advanceCursor($run, $cursor);
                $transitions++;
                continue;
            }
            if ($existing !== null && (string) $existing['status'] === 'cancelled') {
                $this->finishRun($run, 'cancelled', $cursor, 'cancelled', $counts);
                $this->releaseHeldTurns((string) $run['session_id']);
                return;
            }
            if ($existing !== null && (string) $existing['status'] === 'waiting') {
                $cursor['waiting'] = [
                    'kind' => $type === 'approval' ? 'approval' : ($type === 'discover_files' ? 'discover' : 'prompt'),
                    'executionKey' => $executionKey,
                    'blockId' => $blockId,
                    'turnId' => $existing['turn_id'],
                    'commandId' => $type === 'discover_files' ? $this->discoverCommandId($executionKey) : null,
                ];
                $this->storeRun($run, $type === 'approval' ? 'waiting_interaction' : 'running', $cursor, $existing['turn_id'] !== null ? (string) $existing['turn_id'] : null, $counts);
                return;
            }

            if ($type === 'set_variable') {
                try {
                    $this->applySetVariable($run, $block, $executionKey, $cursor);
                } catch (\InvalidArgumentException $error) {
                    $this->pauseVisible($run, $cursor, $counts, $error->getMessage());
                    return;
                }
                $cursor = $this->advanceCursor($run, $cursor);
                $transitions++;
                $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
                $run = $this->lockRun($runId);
                continue;
            }

            if ($type === 'for_each') {
                try {
                    $entered = $this->enterForEach($run, $block, $executionKey, $cursor, $policy);
                } catch (\InvalidArgumentException $error) {
                    $this->pauseVisible($run, $cursor, $counts, $error->getMessage());
                    return;
                }
                if (($entered['paused'] ?? false) === true) {
                    $this->pauseForCap($run, $cursor, $counts, (string) $entered['reason']);
                    return;
                }
                $cursor = $entered['cursor'];
                $transitions++;
                $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
                $run = $this->lockRun($runId);
                continue;
            }

            if ($type === 'if') {
                try {
                    $cursor = $this->enterIf($run, $block, $executionKey, $cursor);
                } catch (\InvalidArgumentException $error) {
                    $this->pauseVisible($run, $cursor, $counts, $error->getMessage());
                    return;
                }
                $transitions++;
                $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
                $run = $this->lockRun($runId);
                continue;
            }

            if ($type === 'discover_files') {
                try {
                    $job = $this->materializeDiscover($run, $block, $executionKey, $cursor);
                } catch (\InvalidArgumentException $error) {
                    $this->pauseVisible($run, $cursor, $counts, $error->getMessage());
                    return;
                }
                $cursor['waiting'] = [
                    'kind' => 'discover',
                    'executionKey' => $executionKey,
                    'blockId' => $blockId,
                    'commandId' => $job['commandId'],
                ];
                $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
                $this->storeRun($run, 'running', $cursor, null, $counts);
                $this->setSessionState((string) $run['session_id'], 'running');
                return;
            }

            if ($type === 'approval') {
                $this->insertBlockRun($runId, $executionKey, $blockId, 'waiting', [
                    'template' => $block['template'] ?? null,
                    'decisions' => $block['decisions'] ?? [],
                ], null, $frame);
                $cursor['waiting'] = [
                    'kind' => 'approval',
                    'executionKey' => $executionKey,
                    'blockId' => $blockId,
                    'decisions' => $block['decisions'] ?? [],
                    'template' => $block['template'] ?? null,
                ];
                $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
                $this->storeRun($run, 'waiting_interaction', $cursor, null, $counts);
                $this->setSessionState((string) $run['session_id'], 'running');
                $this->notifications?->writeApproval((string) $run['session_id'], $runId, $blockId);
                return;
            }

            if ((int) ($counts['generatedJobs'] ?? 0) >= $maxGeneratedTurns) {
                $this->pauseForCap($run, $cursor, $counts, 'cap_turns');
                return;
            }

            try {
                $job = $this->materializePrompt($run, $block, $executionKey, $cursor);
            } catch (\InvalidArgumentException $error) {
                $this->pauseVisible($run, $cursor, $counts, $error->getMessage());
                return;
            }
            $cursor = $this->mergeReservedCursor((string) $run['id'], $cursor);
            $cursor['waiting'] = [
                'kind' => 'prompt',
                'executionKey' => $executionKey,
                'blockId' => $blockId,
                'turnId' => $job['turnId'],
                'commandId' => $job['commandId'],
            ];
            $counts['generatedJobs'] = (int) ($counts['generatedJobs'] ?? 0) + 1;
            $counts['transitions'] = (int) ($counts['transitions'] ?? 0) + 1;
            $this->storeRun($run, 'running', $cursor, $job['turnId'], $counts);
            $this->setSessionState((string) $run['session_id'], 'running');
            return;
        }

        $this->storeRun($run, 'running', $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null, $counts);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     */
    private function applySetVariable(array $run, array $block, string $executionKey, array $cursor): void
    {
        $name = isset($block['name']) && is_string($block['name']) ? $block['name'] : '';
        if ($name === '' || in_array($name, WorkflowValidator::BUILTINS, true)) {
            throw new \InvalidArgumentException('readonly_builtin');
        }
        $scope = $this->variableScope((string) $run['id'], $cursor);
        $value = WorkflowExpression::evaluate($block['value'] ?? null, $scope);
        WorkflowExpression::encode($value);
        $frame = $this->framePath($cursor);
        $this->writeVariable((string) $run['id'], $frame, $name, $value, false);
        $this->insertBlockRun((string) $run['id'], $executionKey, (string) $block['id'], 'succeeded', ['value' => $value], null, $frame);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @return array{turnId: string, commandId: string, messageId: string}
     */
    private function materializePrompt(array $run, array $block, string $executionKey, array $cursor = []): array
    {
        $existing = $this->blockRunByKey($executionKey);
        if ($existing !== null && is_string($existing['turn_id'] ?? null) && $existing['turn_id'] !== '') {
            $command = $this->pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id LIMIT 1');
            $command->execute(['turn_id' => $existing['turn_id']]);
            $commandId = $command->fetchColumn();
            return [
                'turnId' => (string) $existing['turn_id'],
                'commandId' => is_string($commandId) ? $commandId : '',
                'messageId' => '',
            ];
        }
        $sessionId = (string) $run['session_id'];
        $session = $this->pdo->prepare('SELECT worker_id, scope_snapshot FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $sessionRow = $session->fetch();
        if (!is_array($sessionRow)) {
            throw new \RuntimeException('missing');
        }
        $scopeVars = $this->variableScope((string) $run['id'], $cursor);
        $label = isset($block['label']) && is_string($block['label']) ? $block['label'] : (string) ($block['id'] ?? 'prompt');
        $template = isset($block['template']) && is_string($block['template']) ? $block['template'] : '';
        $resolved = WorkflowTemplate::resolve($template, $scopeVars);
        $choice = $this->resolveTurnConfig($run, $block, is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null);
        $profileAlias = $this->selectedDispatchAlias(
            is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null,
            $sessionId,
            $choice['modelId'],
            $choice['speed'],
            $choice['effort']
        );
        $attachments = $this->resolveAttachments($block, $scopeVars);
        $nativeFileRef = $attachments === [] ? null : (string) $attachments[0]['relativePath'];
        if ($nativeFileRef === null || $nativeFileRef === '') {
            $nativeFileRef = $this->turns->latestPlanArtifactPath($sessionId);
        }
        $messageId = Ids::uuid();
        $turnId = Ids::uuid();
        $commandId = Ids::uuid();
        $sequence = $this->turns->allocateMessageSequence($sessionId, false, true);
        $content = $label . "\n" . $resolved;
        $insertMessage = $this->pdo->prepare(
            'INSERT INTO messages
             (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
             VALUES
             (:id, :session_id, :sequence, :role, :origin, :content, :attachment_refs, NULL, NULL, :turn_id, :final_status, UTC_TIMESTAMP())'
        );
        $insertMessage->execute([
            'id' => $messageId,
            'session_id' => $sessionId,
            'sequence' => $sequence,
            'role' => 'owner',
            'origin' => 'workflow',
            'content' => $content,
            'attachment_refs' => $attachments === [] ? null : $this->encode($attachments),
            'turn_id' => $turnId,
            'final_status' => 'queued',
        ]);
        $insertTurn = $this->pdo->prepare(
            'INSERT INTO turns
             (id, session_id, message_id, run_id, block_execution_key, mode, model_id, model_speed, model_effort, catalogue_revision, status, profile_alias,
              dispatch_id, native_id, result_text, error_summary, usage_json, artifact_json, started_at, finished_at, duration_ms, revision, created_at, updated_at)
             VALUES
             (:id, :session_id, :message_id, :run_id, :block_execution_key, :mode, :model_id, :model_speed, :model_effort, :catalogue_revision, :status, :profile_alias,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        try {
            $insertTurn->execute([
                'id' => $turnId,
                'session_id' => $sessionId,
                'message_id' => $messageId,
                'run_id' => $run['id'],
                'block_execution_key' => $executionKey,
                'mode' => $choice['mode'],
                'model_id' => $choice['modelId'],
                'model_speed' => $choice['speed'],
                'model_effort' => $choice['effort'],
                'catalogue_revision' => $choice['catalogueRevision'],
                'profile_alias' => $profileAlias,
                'status' => 'queued',
            ]);
        } catch (\PDOException $error) {
            if (str_contains($error->getMessage(), 'Duplicate') || (string) $error->getCode() === '23000') {
                $existingTurn = $this->pdo->prepare('SELECT id, message_id FROM turns WHERE block_execution_key = :key LIMIT 1');
                $existingTurn->execute(['key' => $executionKey]);
                $row = $existingTurn->fetch();
                if (is_array($row)) {
                    $command = $this->pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id LIMIT 1');
                    $command->execute(['turn_id' => $row['id']]);
                    $existingCommand = $command->fetchColumn();
                    return [
                        'turnId' => (string) $row['id'],
                        'commandId' => is_string($existingCommand) ? $existingCommand : '',
                        'messageId' => (string) $row['message_id'],
                    ];
                }
            }
            throw $error;
        }
        $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
        try {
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
                'type' => 'workflow.prompt',
                'worker_id' => $sessionRow['worker_id'],
                'session_id' => $sessionId,
                'payload' => $this->encode([
                    'runId' => $run['id'],
                    'sessionId' => $sessionId,
                    'turnId' => $turnId,
                    'messageId' => $messageId,
                    'executionKey' => $executionKey,
                    'blockId' => $block['id'] ?? null,
                    'text' => $resolved,
                    'template' => $template,
                    'resolved' => true,
                    'mode' => $choice['mode'],
                    'model' => $choice['modelId'],
                    'speed' => $choice['speed'],
                    'effort' => $choice['effort'],
                    'catalogueRevision' => $choice['catalogueRevision'],
                    'profileAlias' => $profileAlias,
                    'nativeMode' => $choice['mode'],
                    'attachments' => $attachments,
                    'nativeFileRef' => $nativeFileRef,
                    'scope' => $this->decode((string) ($sessionRow['scope_snapshot'] ?? '{}')),
                    'projectName' => $this->projectNameForSessionRow($sessionRow),
                    'expectedArtifacts' => $block['expectedArtifacts'] ?? [],
                    'planDirectory' => $this->resolveOptionalPath($block['planDirectory'] ?? null, $scopeVars, 191),
                    'attachmentChangePolicy' => $this->attachmentChangePolicy($block),
                    'acceptanceRequired' => ($block['acceptanceRequired'] ?? false) === true,
                    'resultType' => $block['resultType'] ?? 'text',
                    'timeoutMs' => isset($block['timeoutMs']) && is_int($block['timeoutMs']) ? $block['timeoutMs'] : null,
                    'retryPolicy' => isset($block['retryPolicy']) && is_array($block['retryPolicy']) ? $block['retryPolicy'] : ['maxAttempts' => 0],
                ]),
                'turn_id' => $turnId,
                'sequence' => $commandSequence,
                'status' => 'queued',
                'dedup_key' => 'workflow.prompt:' . $executionKey,
            ]);
        } finally {
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
        }
        $output = [
            'label' => $label,
            'text' => $resolved,
            'resolved' => true,
            'mode' => $choice['mode'],
            'modelId' => $choice['modelId'],
            'attachments' => $attachments,
            'attachmentChangePolicy' => $this->attachmentChangePolicy($block),
        ];
        if ($existing !== null) {
            $this->promoteQueuedBlockRun($executionKey, $output, $turnId);
        } else {
            $this->insertBlockRun((string) $run['id'], $executionKey, (string) $block['id'], 'waiting', $output, $turnId, $this->framePath($cursor));
        }
        $this->changes->append('turn', $turnId, 1, 'queued');
        $this->changes->append('command', $commandId, 1, 'queued');
        return ['turnId' => $turnId, 'commandId' => $commandId, 'messageId' => $messageId];
    }

    public function applyTurnResult(string $commandId): void
    {
        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || (string) $row['type'] !== 'workflow.prompt' || !is_string($row['turn_id'] ?? null)) {
            return;
        }
        $turn = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
        $turn->execute(['id' => $row['turn_id']]);
        $turnRow = $turn->fetch();
        if (!is_array($turnRow) || !is_string($turnRow['run_id'] ?? null) || $turnRow['run_id'] === '') {
            return;
        }
        if (!in_array((string) $turnRow['status'], self::TERMINAL_TURN_STATES, true)) {
            return;
        }
        $this->pdo->beginTransaction();
        try {
            $this->tickLocked((string) $turnRow['run_id']);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function applyDiscoverResult(string $commandId): void
    {
        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || (string) $row['type'] !== 'workflow.discover') {
            return;
        }
        if (!in_array((string) $row['status'], ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
            return;
        }
        $payload = $this->decode((string) ($row['payload'] ?? '{}'));
        $runId = isset($payload['runId']) && is_string($payload['runId']) ? $payload['runId'] : '';
        if ($runId === '') {
            return;
        }
        $this->pdo->beginTransaction();
        try {
            $this->tickLocked($runId);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @return array{commandId: string}
     */
    private function materializeDiscover(array $run, array $block, string $executionKey, array $cursor = []): array
    {
        $existingCommand = $this->discoverCommandId($executionKey);
        if ($existingCommand !== '') {
            $this->insertBlockRun((string) $run['id'], $executionKey, (string) $block['id'], 'waiting', ['resolved' => false], null);
            return ['commandId' => $existingCommand];
        }
        $sessionId = (string) $run['session_id'];
        $session = $this->pdo->prepare('SELECT worker_id, scope_snapshot FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $sessionRow = $session->fetch();
        if (!is_array($sessionRow)) {
            throw new \RuntimeException('missing');
        }
        $scope = $this->decode((string) ($sessionRow['scope_snapshot'] ?? '{}'));
        $scopeVars = $this->variableScope((string) $run['id'], $cursor);
        $resolved = $this->resolveDiscoverRoot($block, $scope);
        $glob = $this->resolveOptionalPath($block['glob'] ?? '', $scopeVars, 256) ?? '';
        $runDirectory = $this->resolveOptionalPath($block['runDirectory'] ?? null, $scopeVars, 191);
        $masterBasename = $this->resolveOptionalPath($block['masterBasename'] ?? null, $scopeVars, 191);
        $commandId = Ids::uuid();
        $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
        try {
            $commandSequence = (int) $this->pdo->query('SELECT COALESCE(MAX(sequence), 0) + 1 FROM commands')->fetchColumn();
            $insertCommand = $this->pdo->prepare(
                'INSERT INTO commands
                 (id, type, worker_id, session_id, payload, turn_id, sequence, status, dedup_key, lease_owner, lease_expires_at,
                  fencing_generation, attempts, next_attempt_at, revision, expires_at, result_json, created_at, updated_at)
                 VALUES
                 (:id, :type, :worker_id, :session_id, :payload, NULL, :sequence, :status, :dedup_key, NULL, NULL,
                  0, 0, UTC_TIMESTAMP(), 1, NULL, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insertCommand->execute([
                'id' => $commandId,
                'type' => 'workflow.discover',
                'worker_id' => $sessionRow['worker_id'],
                'session_id' => $sessionId,
                'payload' => $this->encode([
                    'runId' => $run['id'],
                    'sessionId' => $sessionId,
                    'executionKey' => $executionKey,
                    'blockId' => $block['id'] ?? null,
                    'root' => $block['root'] ?? 'primary',
                    'rootId' => $resolved['rootId'],
                    'rootRelative' => $resolved['rootRelative'],
                    'glob' => $glob,
                    'sort' => $block['sort'] ?? 'natural',
                    'minItems' => isset($block['minItems']) && is_int($block['minItems']) ? $block['minItems'] : 0,
                    'maxItems' => isset($block['maxItems']) && is_int($block['maxItems']) ? $block['maxItems'] : null,
                    'requireContiguousIndex' => ($block['requireContiguousIndex'] ?? false) === true,
                    'exclude' => isset($block['exclude']) && is_array($block['exclude']) ? $block['exclude'] : [],
                    'runDirectory' => $runDirectory,
                    'masterBasename' => $masterBasename,
                    'scope' => $scope,
                ]),
                'sequence' => $commandSequence,
                'status' => 'queued',
                'dedup_key' => 'workflow.discover:' . $executionKey,
            ]);
        } finally {
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
        }
        $this->insertBlockRun((string) $run['id'], $executionKey, (string) $block['id'], 'waiting', [
            'rootId' => $resolved['rootId'],
            'glob' => $glob,
            'resolved' => false,
        ], null);
        $this->changes->append('command', $commandId, 1, 'queued');
        return ['commandId' => $commandId];
    }

    /**
     * @param array<string, mixed> $block
     * @param array<string, mixed> $scope
     * @return array{rootId: string, rootRelative: string}
     */
    private function resolveDiscoverRoot(array $block, array $scope): array
    {
        $requested = isset($block['root']) && is_string($block['root']) ? $block['root'] : 'primary';
        $roots = isset($scope['roots']) && is_array($scope['roots']) ? $scope['roots'] : [];
        $primaryId = isset($scope['primaryRootId']) && is_string($scope['primaryRootId']) ? $scope['primaryRootId'] : '';
        if ($requested === 'primary' && ($scope['kind'] ?? '') === 'global') {
            return ['rootId' => $primaryId !== '' ? $primaryId : 'workspace', 'rootRelative' => ''];
        }
        $wanted = $requested === 'primary' ? $primaryId : $requested;
        foreach ($roots as $root) {
            if (!is_array($root)) {
                continue;
            }
            $folderId = isset($root['folderId']) && is_string($root['folderId']) ? $root['folderId'] : '';
            $relative = isset($root['relativePath']) && is_string($root['relativePath']) ? $root['relativePath'] : '';
            if ($folderId === $wanted || $relative === $wanted) {
                if ($relative === '' || str_contains($relative, '..') || str_starts_with($relative, '/') || str_contains($relative, '\\')) {
                    throw new \InvalidArgumentException('wrong_root');
                }
                return ['rootId' => $folderId !== '' ? $folderId : $wanted, 'rootRelative' => $relative];
            }
        }
        throw new \InvalidArgumentException('unknown_root');
    }

    /**
     * @param array<string, mixed> $scope
     */
    private function resolveOptionalPath(mixed $value, array $scope, int $maxLength): ?string
    {
        if ($value === null) {
            return null;
        }
        if (!is_string($value) || $value === '') {
            throw new \InvalidArgumentException('invalid_path');
        }
        return WorkflowTemplate::resolvePath($value, $scope, $maxLength);
    }

    private function discoverCommandId(string $executionKey): string
    {
        $statement = $this->pdo->prepare("SELECT id FROM commands WHERE dedup_key = :dedup_key LIMIT 1");
        $statement->execute(['dedup_key' => 'workflow.discover:' . $executionKey]);
        $id = $statement->fetchColumn();
        return is_string($id) ? $id : '';
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     */
    private function recoverWaitingDiscover(array $run, array $cursor): string
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
        $commandId = isset($waiting['commandId']) && is_string($waiting['commandId']) ? $waiting['commandId'] : '';
        if ($commandId === '') {
            return 'waiting';
        }
        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        if (!is_array($row) || !in_array((string) $row['status'], ['succeeded', 'failed', 'rejected', 'cancelled'], true)) {
            return 'waiting';
        }
        $this->applyDiscoverOutcome($run, $cursor, $row);
        return 'advanced';
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $command
     */
    private function applyDiscoverOutcome(array $run, array $cursor, array $command): void
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
        $executionKey = (string) ($waiting['executionKey'] ?? '');
        $existing = $executionKey !== '' ? $this->blockRunByKey($executionKey) : null;
        $counts = $this->decode((string) $run['counts_json']);
        $block = $this->currentBlock($run, $cursor);
        $result = $this->decodeNullable($command['result_json'] ?? null);
        $status = (string) $command['status'];
        if ($existing !== null && (string) $existing['status'] === 'succeeded') {
            $frozen = $this->decodeNullable($existing['refs_json'] ?? null);
            if (!is_array($frozen) || !array_is_list($frozen)) {
                $output = $this->decodeNullable($existing['output_json'] ?? null);
                $frozen = is_array($output) && isset($output['files']) ? $output['files'] : [];
            }
            $incoming = is_array($result) && isset($result['files']) && is_array($result['files']) ? $result['files'] : [];
            if ($this->encode($this->normalizeDiscoverRefs($frozen)) !== $this->encode($this->normalizeDiscoverRefs($incoming))) {
                $this->finishRun($run, 'failed', $cursor, 'discovery_conflict', $counts);
                $this->releaseHeldTurns((string) $run['session_id']);
            }
            return;
        }
        if ($status !== 'succeeded') {
            $reason = is_array($result) && isset($result['error']) && is_string($result['error']) ? $result['error'] : $status;
            $this->updateBlockRun($executionKey, $status === 'cancelled' ? 'cancelled' : 'failed', ['error' => $reason]);
            $this->cancelPendingJobs($run);
            $this->finishRun($run, $status === 'cancelled' ? 'cancelled' : 'failed', $cursor, $reason, $counts);
            $this->releaseHeldTurns((string) $run['session_id']);
            return;
        }
        try {
            $files = $this->normalizeDiscoverRefs(is_array($result) ? ($result['files'] ?? null) : null);
        } catch (\InvalidArgumentException $error) {
            $this->updateBlockRun($executionKey, 'failed', ['error' => $error->getMessage()]);
            $this->finishRun($run, 'failed', $cursor, $error->getMessage(), $counts);
            $this->releaseHeldTurns((string) $run['session_id']);
            return;
        }
        $saveAs = isset($block['saveAs']) && is_string($block['saveAs']) ? $block['saveAs'] : '';
        if ($saveAs === '') {
            $this->updateBlockRun($executionKey, 'failed', ['error' => 'invalid_workflow']);
            $this->finishRun($run, 'failed', $cursor, 'invalid_workflow', $counts);
            $this->releaseHeldTurns((string) $run['session_id']);
            return;
        }
        $this->writeVariable((string) $run['id'], $this->framePath($cursor), $saveAs, $files, false);
        $this->updateBlockRun($executionKey, 'succeeded', ['files' => $files, 'count' => count($files), 'frozen' => true]);
        $this->storeBlockRefs($executionKey, $files);
        $cursor = $this->advanceCursor($run, $cursor);
        $cursor['waiting'] = null;
        $paused = ($cursor['pauseRequested'] ?? false) === true || (string) $run['status'] === 'paused_user';
        $this->storeRun($run, $paused ? 'paused_user' : 'running', $cursor, null, $counts);
        if ($paused) {
            $this->setSessionState((string) $run['session_id'], 'paused');
        }
    }

    /** @return list<array<string, mixed>> */
    private function normalizeDiscoverRefs(mixed $value): array
    {
        if (!is_array($value) || !array_is_list($value)) {
            throw new \InvalidArgumentException('discovery_invalid');
        }
        $files = [];
        foreach ($value as $item) {
            if (!is_array($item)) {
                throw new \InvalidArgumentException('discovery_invalid');
            }
            $path = isset($item['relativePath']) && is_string($item['relativePath']) ? $item['relativePath'] : '';
            $hash = isset($item['contentHash']) && is_string($item['contentHash']) ? $item['contentHash'] : '';
            $rootId = isset($item['rootId']) && is_string($item['rootId']) ? $item['rootId'] : '';
            $basename = isset($item['basename']) && is_string($item['basename']) ? $item['basename'] : basename($path);
            if ($path === '' || $hash === '' || $rootId === '' || str_contains($path, '..') || str_starts_with($path, '/') || str_contains($path, '\\') || str_contains($path, "\0")) {
                throw new \InvalidArgumentException('discovery_invalid');
            }
            if (!isset($item['size']) || (!is_int($item['size']) && !is_float($item['size']))) {
                throw new \InvalidArgumentException('discovery_invalid');
            }
            $files[] = [
                'rootId' => $rootId,
                'relativePath' => substr($path, 0, 191),
                'basename' => $basename,
                'contentHash' => $hash,
                'size' => (int) $item['size'],
                'numericIndex' => isset($item['numericIndex']) && (is_int($item['numericIndex']) || is_float($item['numericIndex']))
                    ? (int) $item['numericIndex']
                    : null,
            ];
        }
        return $files;
    }

    /** @param list<array<string, mixed>> $files */
    private function storeBlockRefs(string $executionKey, array $files): void
    {
        $update = $this->pdo->prepare(
            'UPDATE workflow_block_runs SET refs_json = :refs_json, updated_at = UTC_TIMESTAMP() WHERE execution_key = :execution_key'
        );
        $update->execute([
            'refs_json' => $this->encode($files),
            'execution_key' => $executionKey,
        ]);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     */
    private function recoverWaitingPrompt(array $run, array $cursor): string
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
        $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) ? $waiting['turnId'] : '';
        if ($turnId === '') {
            return 'waiting';
        }
        $turn = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
        $turn->execute(['id' => $turnId]);
        $turnRow = $turn->fetch();
        if (!is_array($turnRow) || !in_array((string) $turnRow['status'], self::TERMINAL_TURN_STATES, true)) {
            return 'waiting';
        }
        if ((string) $turnRow['status'] === 'uncertain' && (string) ($turnRow['error_summary'] ?? '') === 'needs_recovery') {
            return 'waiting';
        }
        $this->applyTurnOutcome($run, $cursor, $turnRow);
        return 'advanced';
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $turn
     */
    private function applyTurnOutcome(array $run, array $cursor, array $turn): void
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
        $executionKey = (string) ($waiting['executionKey'] ?? ($turn['block_execution_key'] ?? ''));
        $existing = $executionKey !== '' ? $this->blockRunByKey($executionKey) : null;
        if ($existing !== null && in_array((string) $existing['status'], ['succeeded', 'failed', 'cancelled', 'skipped'], true)) {
            return;
        }
        $counts = $this->decode((string) $run['counts_json']);
        $status = (string) $turn['status'];
        $block = $this->currentBlock($run, $cursor);
        if ($status === 'uncertain' && (string) ($turn['error_summary'] ?? '') === 'needs_recovery') {
            $this->storeRun($run, 'recovering', $cursor, 'needs_recovery', $counts);
            $this->setSessionState((string) $run['session_id'], 'recovering');
            return;
        }
        if ($status === 'succeeded') {
            $assertion = $this->assertPromptOutcome($run, $block, $turn, (string) ($waiting['commandId'] ?? ''));
            if ($assertion !== null) {
                $this->updateBlockRun($executionKey, 'failed', ['error' => $assertion, 'result' => $turn['result_text']]);
                $this->finishRun($run, 'failed', $cursor, $assertion, $counts);
                $this->releaseHeldTurns((string) $run['session_id']);
                return;
            }
            $resultText = is_string($turn['result_text'] ?? null) ? (string) $turn['result_text'] : '';
            $output = [
                'result' => $resultText,
                'usage' => $this->decodeNullable($turn['usage_json'] ?? null),
            ];
            if ($this->attachmentChangePolicy($block) === 'reread') {
                $output = array_merge($output, $this->rereadRecord($run, $turn, (string) ($waiting['commandId'] ?? '')));
            }
            $this->updateBlockRun($executionKey, 'succeeded', $output);
            if (isset($block['saveResultAs']) && is_string($block['saveResultAs']) && $block['saveResultAs'] !== '') {
                $stored = $resultText;
                if (($block['resultType'] ?? 'text') === 'json') {
                    $decoded = json_decode($resultText, true);
                    $stored = $decoded;
                }
                $this->writeVariable((string) $run['id'], $this->framePath($cursor), $block['saveResultAs'], $stored, false);
            }
            $counts['succeededTurns'] = (int) ($counts['succeededTurns'] ?? 0) + 1;
            $cursor = $this->advanceCursor($run, $cursor);
            $cursor['waiting'] = null;
            $paused = ($cursor['pauseRequested'] ?? false) === true || (string) $run['status'] === 'paused_user';
            $this->storeRun($run, $paused ? 'paused_user' : 'running', $cursor, null, $counts);
            if ($paused) {
                $this->setSessionState((string) $run['session_id'], 'paused');
            }
            return;
        }
        $errorSummary = isset($turn['error_summary']) && is_string($turn['error_summary']) ? $turn['error_summary'] : '';
        $askCodes = ['attachment_mismatch', 'attachment_missing', 'attachment_unresolved', 'file_unowned', 'unsupported_format'];
        if (($block['attachmentChangePolicy'] ?? 'fail') === 'ask' && in_array($errorSummary, $askCodes, true) && $status !== 'cancelled') {
            $this->updateBlockRun($executionKey, 'waiting', ['error' => $errorSummary, 'asked' => true]);
            $cursor['waiting'] = [
                'kind' => 'attachment_ask',
                'executionKey' => $executionKey,
                'blockId' => $waiting['blockId'] ?? ($block['id'] ?? null),
                'turnId' => $turn['id'] ?? null,
                'commandId' => $waiting['commandId'] ?? null,
                'reason' => $errorSummary,
                'path' => $this->attachmentPathFromTurn($turn),
            ];
            $this->storeRun($run, 'waiting_interaction', $cursor, null, $counts);
            $this->setSessionState((string) $run['session_id'], 'running');
            return;
        }
        $commandId = isset($waiting['commandId']) && is_string($waiting['commandId']) ? $waiting['commandId'] : '';
        $commandResult = [];
        if ($commandId !== '') {
            $command = $this->pdo->prepare('SELECT result_json FROM commands WHERE id = :id');
            $command->execute(['id' => $commandId]);
            $encoded = $command->fetchColumn();
            $decoded = is_string($encoded) ? json_decode($encoded, true) : null;
            $commandResult = is_array($decoded) ? $decoded : [];
        }
        $classified = FailureClassifier::classify([
            'error' => $commandResult['error'] ?? $errorSummary,
            'failureClass' => $commandResult['failureClass'] ?? $errorSummary,
            'quotaResetAt' => $commandResult['quotaResetAt'] ?? null,
            'retryable' => $commandResult['retryable'] ?? false,
        ]);
        if ($classified['class'] === 'quota_exhausted') {
            $sessionState = $this->pdo->prepare('SELECT state FROM sessions WHERE id = :id');
            $sessionState->execute(['id' => $run['session_id']]);
            $state = (string) $sessionState->fetchColumn();
            if ($state === 'recovering' || $status === 'uncertain') {
                $this->updateBlockRun($executionKey, 'waiting', [
                    'error' => $turn['error_summary'] ?? 'quota_exhausted',
                    'uncertain' => true,
                ]);
                $this->storeRun($run, 'recovering', $cursor, null, $counts);
                $this->setSessionState((string) $run['session_id'], 'recovering');
                return;
            }
            if ($state !== 'quota_blocked') {
                $this->retryQuotaHandoff($run, $cursor, $turn, $counts);
                return;
            }
            $this->updateBlockRun($executionKey, 'failed', ['error' => 'quota_exhausted']);
            $cursor['quotaResetAt'] = $classified['quotaResetAt'];
            $this->storeRun($run, 'paused_quota', $cursor, null, $counts);
            $this->setSessionState((string) $run['session_id'], 'quota_blocked');
            return;
        }
        if ($status === 'cancelled') {
            $this->updateBlockRun($executionKey, 'cancelled', [
                'error' => $turn['error_summary'] ?? 'cancelled',
            ]);
            $this->cancelPendingJobs($run);
            $this->finishRun($run, 'cancelled', $cursor, 'cancelled', $counts);
            $this->releaseHeldTurns((string) $run['session_id']);
            return;
        }
        if ($status === 'uncertain') {
            $this->updateBlockRun($executionKey, 'waiting', [
                'error' => $turn['error_summary'] ?? 'uncertain',
                'uncertain' => true,
            ]);
            $this->storeRun($run, 'recovering', $cursor, null, $counts);
            $this->setSessionState((string) $run['session_id'], 'recovering');
            return;
        }
        $this->updateBlockRun($executionKey, 'waiting', [
            'error' => $turn['error_summary'] ?? 'failed',
            'severe' => true,
        ]);
        $cursor['reason'] = 'severe_error';
        $cursor['pausedFrom'] = 'running';
        $this->storeRun($run, 'paused_user', $cursor, null, $counts);
        $this->setSessionState((string) $run['session_id'], 'failed');
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @param array<string, mixed> $turn
     */
    private function assertPromptOutcome(array $run, array $block, array $turn, string $commandId): ?string
    {
        $resultText = is_string($turn['result_text'] ?? null) ? trim((string) $turn['result_text']) : '';
        if (($block['acceptanceRequired'] ?? false) === true && $resultText === '') {
            return 'unmet_assertion';
        }
        if (($block['resultType'] ?? 'text') === 'json') {
            json_decode($resultText, true);
            if (json_last_error() !== JSON_ERROR_NONE) {
                return 'unmet_assertion';
            }
        }
        $expected = isset($block['expectedArtifacts']) && is_array($block['expectedArtifacts']) ? $block['expectedArtifacts'] : [];
        if ($expected === []) {
            return null;
        }
        $needsGit = false;
        $artifact = $this->decodeNullable($turn['artifact_json'] ?? null);
        $artifactPath = is_array($artifact) && isset($artifact['relativePath']) && is_string($artifact['relativePath'])
            ? $artifact['relativePath']
            : '';
        $verified = [];
        $commandIdForResult = $commandId !== '' ? $commandId : $this->commandIdForTurn((string) $turn['id']);
        if ($commandIdForResult !== '') {
            $command = $this->pdo->prepare('SELECT result_json FROM commands WHERE id = :id');
            $command->execute(['id' => $commandIdForResult]);
            $result = $this->decodeNullable($command->fetchColumn());
            if (is_array($result) && isset($result['verifiedArtifacts']) && is_array($result['verifiedArtifacts'])) {
                foreach ($result['verifiedArtifacts'] as $item) {
                    if (is_array($item) && isset($item['relativePath']) && is_string($item['relativePath'])) {
                        $verified[] = $item['relativePath'];
                    }
                }
            }
            if (is_array($result) && isset($result['artifact']['relativePath']) && is_string($result['artifact']['relativePath'])) {
                $artifactPath = $result['artifact']['relativePath'];
            }
        }
        foreach ($expected as $item) {
            if (!is_string($item) || $item === '') {
                return 'unmet_assertion';
            }
            $token = strtolower($item);
            if (in_array($token, ['git', 'git_receipt', 'commit'], true)) {
                $needsGit = true;
                continue;
            }
            $matched = $artifactPath !== '' && ($artifactPath === $item || str_ends_with($artifactPath, '/' . $item) || basename($artifactPath) === $item);
            foreach ($verified as $path) {
                if ($path === $item || str_ends_with($path, '/' . $item) || basename($path) === $item) {
                    $matched = true;
                }
            }
            if (!$matched) {
                return 'expected_artifact_missing';
            }
        }
        if ($needsGit && !$this->gitAssertionSatisfied($commandId !== '' ? $commandId : $this->commandIdForTurn((string) $turn['id']))) {
            return 'unmet_assertion';
        }
        return null;
    }

    /**
     * @param array<string, mixed> $turn
     */
    private function attachmentPathFromTurn(array $turn): ?string
    {
        $artifact = $this->decodeNullable($turn['artifact_json'] ?? null);
        if (is_array($artifact) && isset($artifact['relativePath']) && is_string($artifact['relativePath'])) {
            return $artifact['relativePath'];
        }
        return null;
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

    /**
     * @param array<string, mixed> $row
     * @param array<string, mixed> $cursor
     */
    private function blockedReason(array $row, array $cursor, ?string $reason): ?string
    {
        if ((string) $row['status'] === 'waiting_interaction') {
            $kind = is_array($cursor['waiting'] ?? null) ? (string) ($cursor['waiting']['kind'] ?? '') : '';
            return $kind === 'attachment_ask' ? 'attachment_ask' : 'workflow_approval';
        }
        if ((string) $row['status'] === 'paused_user') {
            return is_string($reason) && $reason !== '' ? $reason : 'paused_user';
        }
        if ((string) $row['status'] === 'paused_quota') {
            return (($cursor['rehydrationRequired'] ?? false) === true) ? 'rehydration_required' : 'quota_blocked';
        }
        if ((string) $row['status'] === 'paused_worker') {
            return 'worker_offline';
        }
        if ((string) $row['status'] === 'recovering') {
            return 'needs_recovery';
        }
        return $reason;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $turn
     * @return array<string, mixed>
     */
    private function rereadRecord(array $run, array $turn, string $commandId): array
    {
        $record = [
            'reread' => true,
            'rereadRevision' => (int) ($run['revision'] ?? 0) + 1,
            'attachmentPath' => $this->attachmentPathFromTurn($turn),
        ];
        if ($commandId !== '') {
            $command = $this->pdo->prepare('SELECT result_json, payload FROM commands WHERE id = :id');
            $command->execute(['id' => $commandId]);
            $row = $command->fetch();
            if (is_array($row)) {
                $result = $this->decodeNullable($row['result_json'] ?? null);
                $attachment = is_array($result) && isset($result['attachment']) && is_array($result['attachment'])
                    ? $result['attachment']
                    : null;
                if (is_array($attachment)) {
                    if (isset($attachment['relativePath']) && is_string($attachment['relativePath'])) {
                        $record['attachmentPath'] = $attachment['relativePath'];
                    }
                    if (isset($attachment['contentHash']) && is_string($attachment['contentHash'])) {
                        $record['attachmentHash'] = $attachment['contentHash'];
                    }
                    if (isset($attachment['size']) && (is_int($attachment['size']) || is_float($attachment['size']))) {
                        $record['attachmentSize'] = (int) $attachment['size'];
                    }
                }
                if (($record['attachmentPath'] ?? null) === null) {
                    $payload = $this->decode((string) ($row['payload'] ?? '{}'));
                    $refs = isset($payload['attachments']) && is_array($payload['attachments']) ? $payload['attachments'] : [];
                    $first = is_array($refs[0] ?? null) ? $refs[0] : [];
                    if (isset($first['relativePath']) && is_string($first['relativePath'])) {
                        $record['attachmentPath'] = $first['relativePath'];
                    }
                }
            }
        }
        return $record;
    }

    private function gitAssertionSatisfied(string $commandId): bool
    {
        if ($commandId === '') {
            return false;
        }
        $statement = $this->pdo->prepare(
            'SELECT git_summary, terminal_status FROM execution_receipts WHERE command_id = :command_id ORDER BY created_at DESC LIMIT 1'
        );
        $statement->execute(['command_id' => $commandId]);
        $row = $statement->fetch();
        if (!is_array($row) || (string) $row['terminal_status'] !== 'succeeded') {
            return false;
        }
        $summary = is_string($row['git_summary'] ?? null) ? json_decode((string) $row['git_summary'], true) : null;
        if (!is_array($summary) || ($summary['pause'] ?? false) === true) {
            return false;
        }
        $repos = isset($summary['repos']) && is_array($summary['repos']) ? $summary['repos'] : [];
        if ($repos === []) {
            return false;
        }
        foreach ($repos as $repo) {
            if (!is_array($repo) || ($repo['success'] ?? false) !== true) {
                return false;
            }
            $outcome = (string) ($repo['outcome'] ?? '');
            if ($outcome !== 'changed' && $outcome !== 'no-op') {
                return false;
            }
        }
        return true;
    }

    /**
     * @param array<string, mixed> $program
     */
    private function serialPromptCount(array $program): int
    {
        $count = 0;
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        foreach ($blocks as $block) {
            if (is_array($block) && ($block['type'] ?? '') === 'prompt') {
                $count++;
            }
        }
        return $count;
    }

    /**
     * @param array<string, mixed> $run
     * @param list<mixed> $blocks
     */
    private function persistKnownSerialPrompts(array $run, array $blocks, int $fromIndex): void
    {
        foreach ($blocks as $index => $block) {
            if (!is_array($block)) {
                continue;
            }
            $type = (string) ($block['type'] ?? '');
            if (in_array($type, ['for_each', 'if'], true)) {
                break;
            }
            if ($index < $fromIndex || $type !== 'prompt') {
                continue;
            }
            $blockId = isset($block['id']) && is_string($block['id']) ? $block['id'] : '';
            if ($blockId === '') {
                continue;
            }
            $this->insertBlockRun(
                (string) $run['id'],
                $this->executionKey((string) $run['id'], $blockId, self::FRAME),
                $blockId,
                'queued',
                ['known' => true, 'resolved' => false],
                null
            );
        }
    }

    /**
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function mergeReservedCursor(string $runId, array $cursor): array
    {
        $fresh = $this->lockRun($runId);
        $stored = $this->decode((string) $fresh['cursor_json']);
        if (isset($stored['reservedUntil'])) {
            $cursor['reservedUntil'] = $stored['reservedUntil'];
        }
        if (isset($stored['nextReserved'])) {
            $cursor['nextReserved'] = $stored['nextReserved'];
        }
        return $cursor;
    }

    /** @param array<string, mixed> $output */
    private function promoteQueuedBlockRun(string $executionKey, array $output, string $turnId): void
    {
        $update = $this->pdo->prepare(
            'UPDATE workflow_block_runs
             SET status = :status, output_json = :output_json, turn_id = :turn_id, updated_at = UTC_TIMESTAMP()
             WHERE execution_key = :execution_key'
        );
        $update->execute([
            'status' => 'waiting',
            'output_json' => $this->encode($output),
            'turn_id' => $turnId,
            'execution_key' => $executionKey,
        ]);
    }

    private function commandIdForTurn(string $turnId): string
    {
        $statement = $this->pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id LIMIT 1');
        $statement->execute(['turn_id' => $turnId]);
        $id = $statement->fetchColumn();
        return is_string($id) ? $id : '';
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @return array{mode: string, modelId: string, speed: string, effort: ?string, catalogueRevision: int}
     */
    private function resolveTurnConfig(array $run, array $block, ?string $workerId): array
    {
        $defaults = $this->decode((string) $run['model_defaults']);
        $mode = isset($block['nativeMode']) && is_string($block['nativeMode']) && $block['nativeMode'] !== '' && $block['nativeMode'] !== 'inherit'
            ? $block['nativeMode']
            : (string) ($defaults['mode'] ?? 'agent');
        $modelId = isset($block['model']) && is_string($block['model']) && $block['model'] !== '' && $block['model'] !== 'inherit'
            ? $block['model']
            : (string) ($defaults['modelId'] ?? CapabilityCatalogue::DEFAULT_MODEL);
        $speed = isset($block['speed']) && is_string($block['speed']) && $block['speed'] !== '' && $block['speed'] !== 'inherit'
            ? $block['speed']
            : (string) ($defaults['speed'] ?? CapabilityCatalogue::DEFAULT_SPEED);
        $effort = isset($block['effort']) && is_string($block['effort']) && $block['effort'] !== '' && $block['effort'] !== 'inherit'
            ? $block['effort']
            : (isset($defaults['effort']) && is_string($defaults['effort']) ? $defaults['effort'] : null);
        $catalogue = (new CapabilityCatalogue($this->pdo))->current($workerId);
        $input = [
            'selection' => ['kind' => 'native', 'mode' => $mode],
            'model' => ['id' => $modelId, 'speed' => $speed],
            'catalogueRevision' => (int) ($defaults['catalogueRevision'] ?? CapabilityCatalogue::REVISION),
        ];
        if (is_string($effort) && $effort !== '') {
            $input['model']['effort'] = $effort;
        }
        return CapabilityCatalogue::validateSelection($input, $catalogue, $this->workerAllowsFixture($workerId));
    }

    /**
     * @param array<string, mixed> $block
     * @param array<string, mixed> $scope
     * @return list<array<string, mixed>>
     */
    private function resolveAttachments(array $block, array $scope): array
    {
        $refs = [];
        $user = $scope['userAttachments'] ?? [];
        if (!is_array($user)) {
            throw new \InvalidArgumentException('attachment_unresolved');
        }
        foreach ($user as $item) {
            $refs[] = $this->normalizeAttachmentRef($item);
        }
        if (array_key_exists('attachments', $block)) {
            $items = is_array($block['attachments']) && array_is_list($block['attachments'])
                ? $block['attachments']
                : [$block['attachments']];
            foreach ($items as $item) {
                try {
                    $value = WorkflowExpression::evaluate($item, $scope);
                } catch (\InvalidArgumentException) {
                    throw new \InvalidArgumentException('attachment_unresolved');
                }
                if (is_array($value) && array_is_list($value)) {
                    foreach ($value as $entry) {
                        $refs[] = $this->normalizeAttachmentRef($entry);
                    }
                } else {
                    $refs[] = $this->normalizeAttachmentRef($value);
                }
            }
        }
        if (count($refs) > 1) {
            throw new \InvalidArgumentException('attachment_unsupported');
        }
        return $refs;
    }

    /** @return array<string, mixed> */
    private function normalizeAttachmentRef(mixed $value): array
    {
        if (!is_array($value)) {
            throw new \InvalidArgumentException('attachment_unresolved');
        }
        $path = isset($value['relativePath']) && is_string($value['relativePath']) ? $value['relativePath'] : '';
        if ($path === '' || str_contains($path, '..') || str_starts_with($path, '/') || str_contains($path, '\\') || str_contains($path, "\0")) {
            throw new \InvalidArgumentException('attachment_unresolved');
        }
        $ref = [
            'rootId' => isset($value['rootId']) && is_string($value['rootId']) ? $value['rootId'] : '',
            'relativePath' => substr($path, 0, 191),
            'basename' => isset($value['basename']) && is_string($value['basename']) ? $value['basename'] : basename($path),
        ];
        if (isset($value['contentHash']) && is_string($value['contentHash'])) {
            $ref['contentHash'] = $value['contentHash'];
        }
        if (isset($value['size']) && (is_int($value['size']) || is_float($value['size']))) {
            $ref['size'] = (int) $value['size'];
        }
        if (isset($value['numericIndex']) && (is_int($value['numericIndex']) || is_float($value['numericIndex']))) {
            $ref['numericIndex'] = (int) $value['numericIndex'];
        }
        return $ref;
    }

    /**
     * @param array<string, mixed> $run
     * @param list<mixed> $turnIds
     * @param list<mixed> $blockIds
     */
    private function cancelPendingJobs(array $run, bool $includeActive = true, array $turnIds = [], array $blockIds = []): void
    {
        $turnFilter = $includeActive
            ? "status IN ('queued', 'claimed', 'dispatching', 'running', 'waiting_interaction')"
            : "status = 'queued'";
        $turns = $this->pdo->prepare(
            "SELECT id, message_id, block_execution_key FROM turns WHERE run_id = :run_id AND {$turnFilter}"
        );
        $turns->execute(['run_id' => $run['id']]);
        foreach ($turns->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $blockId = $this->blockIdFromKey($row['block_execution_key'] ?? null);
            if ($turnIds !== [] && !in_array($row['id'], $turnIds, true)) {
                continue;
            }
            if ($blockIds !== [] && ($blockId === null || !in_array($blockId, $blockIds, true))) {
                continue;
            }
            $turnStatuses = $includeActive
                ? "status IN ('queued', 'claimed', 'dispatching', 'running', 'waiting_interaction')"
                : "status = 'queued'";
            $updateTurn = $this->pdo->prepare(
                "UPDATE turns SET status = 'cancelled', finished_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND {$turnStatuses}"
            );
            $updateTurn->execute(['id' => $row['id']]);
            $messageStatuses = $includeActive
                ? "final_status IN ('queued', 'running', 'waiting_interaction')"
                : "final_status = 'queued'";
            $message = $this->pdo->prepare(
                "UPDATE messages SET final_status = 'cancelled' WHERE id = :id AND {$messageStatuses}"
            );
            $message->execute(['id' => $row['message_id']]);
            $commandStatuses = $includeActive
                ? "status IN ('queued', 'claimed', 'running')"
                : "status = 'queued'";
            $command = $this->pdo->prepare(
                "UPDATE commands SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE turn_id = :turn_id AND type = 'workflow.prompt' AND {$commandStatuses}"
            );
            $command->execute(['turn_id' => $row['id']]);
        }
        $discoverStatuses = $includeActive
            ? "status IN ('queued', 'claimed', 'running')"
            : "status = 'queued'";
        $discover = $this->pdo->prepare(
            "UPDATE commands SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL, revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE session_id = :session_id AND type = 'workflow.discover' AND {$discoverStatuses}"
        );
        $discover->execute(['session_id' => $run['session_id']]);
        $blocks = $this->pdo->prepare(
            "SELECT execution_key, block_id, turn_id, status FROM workflow_block_runs
             WHERE run_id = :run_id AND status IN ('waiting', 'queued')"
        );
        $blocks->execute(['run_id' => $run['id']]);
        foreach ($blocks->fetchAll() as $block) {
            if (!is_array($block)) {
                continue;
            }
            if ($blockIds !== [] && !in_array($block['block_id'], $blockIds, true)) {
                continue;
            }
            if ($turnIds !== [] && is_string($block['turn_id'] ?? null) && !in_array($block['turn_id'], $turnIds, true)) {
                continue;
            }
            if (!$includeActive && (string) $block['status'] === 'waiting' && is_string($block['turn_id'] ?? null)) {
                $turnStatus = $this->pdo->prepare('SELECT status FROM turns WHERE id = :id');
                $turnStatus->execute(['id' => $block['turn_id']]);
                if (in_array((string) $turnStatus->fetchColumn(), ['claimed', 'dispatching', 'running', 'waiting_interaction'], true)) {
                    continue;
                }
            }
            $cancelBlock = $this->pdo->prepare(
                "UPDATE workflow_block_runs SET status = 'cancelled', updated_at = UTC_TIMESTAMP() WHERE execution_key = :execution_key"
            );
            $cancelBlock->execute(['execution_key' => $block['execution_key']]);
        }
        $this->reconcileCancelledMessages();
    }

    /** @param array<string, mixed> $run */
    private function requestActiveCancel(array $run): void
    {
        $active = $this->pdo->prepare(
            "SELECT id FROM turns
             WHERE run_id = :run_id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')
             ORDER BY created_at DESC LIMIT 1"
        );
        $active->execute(['run_id' => $run['id']]);
        $turnId = $active->fetchColumn();
        if (is_string($turnId) && $turnId !== '') {
            $this->turns->requestNativeCancel((string) $run['session_id'], $turnId);
        }
    }

    private function runHasInFlightTurn(string $runId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM turns
             WHERE run_id = :run_id AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')
             LIMIT 1"
        );
        $statement->execute(['run_id' => $runId]);
        return (bool) $statement->fetchColumn();
    }

    /** @param array<string, mixed> $run */
    private function recordTerminalWaitingPrompt(array $run): void
    {
        $cursor = $this->decode((string) $run['cursor_json']);
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        if ($waiting === null || ($waiting['kind'] ?? '') !== 'prompt') {
            return;
        }
        $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) ? $waiting['turnId'] : '';
        if ($turnId === '') {
            return;
        }
        $turn = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
        $turn->execute(['id' => $turnId]);
        $turnRow = $turn->fetch();
        if (!is_array($turnRow) || !in_array((string) $turnRow['status'], self::TERMINAL_TURN_STATES, true)) {
            return;
        }
        $executionKey = (string) ($waiting['executionKey'] ?? '');
        $existing = $executionKey !== '' ? $this->blockRunByKey($executionKey) : null;
        if ($existing !== null && in_array((string) $existing['status'], ['succeeded', 'failed', 'cancelled', 'skipped'], true)) {
            return;
        }
        $status = (string) $turnRow['status'] === 'succeeded' ? 'succeeded' : ((string) $turnRow['status'] === 'cancelled' ? 'cancelled' : 'failed');
        $this->updateBlockRun($executionKey, $status, [
            'result' => $turnRow['result_text'] ?? null,
            'error' => $turnRow['error_summary'] ?? $status,
        ]);
        $counts = $this->decode((string) $run['counts_json']);
        if ($status === 'succeeded') {
            $counts['succeededTurns'] = (int) ($counts['succeededTurns'] ?? 0) + 1;
        }
        $cursor['waiting'] = null;
        $this->storeRun($run, (string) $run['status'], $cursor, null, $counts);
    }

    private function settleTerminalRun(string $runId): void
    {
        $run = $this->lockRun($runId);
        $status = (string) $run['status'];
        if (!in_array($status, ['failed', 'cancelled'], true) || $this->runHasInFlightTurn($runId)) {
            return;
        }
        if ($run['finished_at'] === null || $run['active_turn_id'] !== null) {
            $cursor = $this->decode((string) $run['cursor_json']);
            $this->finishRun($run, $status, $cursor, is_string($cursor['reason'] ?? null) ? (string) $cursor['reason'] : $status);
        }
        $this->releaseHeldTurns((string) $run['session_id']);
        $sessionState = $status === 'cancelled' ? 'idle' : 'failed';
        $this->setSessionState((string) $run['session_id'], $sessionState);
    }

    /** @return list<array<string, mixed>> */
    private function remainingModifications(string $sessionId): array
    {
        $statement = $this->pdo->prepare(
            'SELECT r.git_summary
             FROM execution_receipts r
             JOIN commands c ON c.id = r.command_id
             WHERE c.session_id = :session_id
             ORDER BY r.created_at DESC
             LIMIT 8'
        );
        $statement->execute(['session_id' => $sessionId]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row) || !is_string($row['git_summary'] ?? null)) {
                continue;
            }
            $summary = json_decode((string) $row['git_summary'], true);
            $repos = is_array($summary) && isset($summary['repos']) && is_array($summary['repos']) ? $summary['repos'] : [];
            foreach ($repos as $repo) {
                if (is_array($repo) && (($repo['outcome'] ?? '') === 'changed' || ($repo['success'] ?? false) === true)) {
                    $items[] = [
                        'identity' => $repo['identity'] ?? null,
                        'branch' => $repo['branch'] ?? null,
                        'outcome' => $repo['outcome'] ?? null,
                        'resultingHead' => $repo['resultingHead'] ?? null,
                    ];
                }
            }
        }
        return $items;
    }

    private function blockIdFromKey(mixed $key): ?string
    {
        if (!is_string($key) || $key === '') {
            return null;
        }
        $parts = explode(':', $key);
        return count($parts) >= 3 && $parts[1] !== '' ? $parts[1] : null;
    }

    private function reconcileCancelledMessages(): void
    {
        $this->pdo->exec(
            "UPDATE messages m
             JOIN turns t ON t.message_id = m.id
             JOIN workflow_runs r ON r.id = t.run_id
             SET m.final_status = 'cancelled'
             WHERE r.status = 'cancelled' AND t.status = 'cancelled' AND m.final_status = 'queued'"
        );
    }

    private function releaseHeldTurns(string $sessionId): void
    {
        if ($this->activeRunId($sessionId) !== null) {
            return;
        }
        $session = $this->pdo->prepare('SELECT worker_id, scope_snapshot, profile_alias, state FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $sessionRow = $session->fetch();
        if (!is_array($sessionRow)) {
            return;
        }
        if ((string) ($sessionRow['state'] ?? '') === 'quota_blocked') {
            return;
        }
        $held = $this->pdo->prepare(
            "SELECT t.*, m.content, m.client_message_id
             FROM turns t
             JOIN messages m ON m.id = t.message_id
             LEFT JOIN commands c ON c.turn_id = t.id
             WHERE t.session_id = :session_id AND t.status = 'queued' AND t.run_id IS NULL AND c.id IS NULL
             ORDER BY m.sequence ASC"
        );
        $held->execute(['session_id' => $sessionId]);
        foreach ($held->fetchAll() as $turn) {
            if (!is_array($turn)) {
                continue;
            }
            $profileAlias = $this->selectedDispatchAlias(
                is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null,
                $sessionId,
                is_string($turn['model_id'] ?? null) ? (string) $turn['model_id'] : 'grok-4.7',
                is_string($turn['model_speed'] ?? null) ? (string) $turn['model_speed'] : 'standard',
                $turn['model_effort'] ?? null
            );
            $this->pdo->prepare('UPDATE turns SET profile_alias = :alias, updated_at = UTC_TIMESTAMP() WHERE id = :id')
                ->execute(['alias' => $profileAlias, 'id' => $turn['id']]);
            $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
            try {
                $commandId = Ids::uuid();
                $commandSequence = (int) $this->pdo->query('SELECT COALESCE(MAX(sequence), 0) + 1 FROM commands')->fetchColumn();
                $insert = $this->pdo->prepare(
                    'INSERT INTO commands
                     (id, type, worker_id, session_id, payload, turn_id, sequence, status, dedup_key, lease_owner, lease_expires_at,
                      fencing_generation, attempts, next_attempt_at, revision, expires_at, result_json, created_at, updated_at)
                     VALUES
                     (:id, :type, :worker_id, :session_id, :payload, :turn_id, :sequence, :status, :dedup_key, NULL, NULL,
                      0, 0, UTC_TIMESTAMP(), 1, NULL, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
                );
                $clientId = is_string($turn['client_message_id'] ?? null) ? (string) $turn['client_message_id'] : (string) $turn['id'];
                $insert->execute([
                    'id' => $commandId,
                    'type' => 'session.turn',
                    'worker_id' => $sessionRow['worker_id'],
                    'session_id' => $sessionId,
                    'payload' => $this->encode([
                        'sessionId' => $sessionId,
                        'turnId' => $turn['id'],
                        'messageId' => $turn['message_id'],
                        'text' => $turn['content'],
                        'mode' => $turn['mode'],
                        'model' => $turn['model_id'],
                        'speed' => $turn['model_speed'],
                        'effort' => $turn['model_effort'],
                        'catalogueRevision' => $turn['catalogue_revision'],
                        'profileAlias' => $profileAlias,
                        'scope' => $this->decode((string) ($sessionRow['scope_snapshot'] ?? '{}')),
                        'projectName' => $this->projectNameForSessionRow($sessionRow),
                    ]),
                    'turn_id' => $turn['id'],
                    'sequence' => $commandSequence,
                    'status' => 'queued',
                    'dedup_key' => 'session.turn:' . $sessionId . ':' . $clientId,
                ]);
                $this->changes->append('command', $commandId, 1, 'queued');
            } finally {
                $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
            }
        }
        $this->turns->refreshAfterWorkflow($sessionId);
    }

    private function hasPendingJobs(string $runId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM workflow_block_runs WHERE run_id = :run_id AND status IN ('waiting', 'queued', 'running') LIMIT 1"
        );
        $statement->execute(['run_id' => $runId]);
        if ($statement->fetchColumn()) {
            return true;
        }
        $interactions = $this->pdo->prepare(
            "SELECT 1 FROM interactions WHERE run_id = :run_id AND state IN ('pending', 'answered', 'delivering') LIMIT 1"
        );
        $interactions->execute(['run_id' => $runId]);
        if ($interactions->fetchColumn()) {
            return true;
        }
        $commands = $this->pdo->prepare(
            "SELECT 1 FROM commands c
             INNER JOIN turns t ON t.id = c.turn_id
             WHERE t.run_id = :run_id AND c.status IN ('queued', 'claimed', 'running', 'recovering')
             LIMIT 1"
        );
        $commands->execute(['run_id' => $runId]);
        return (bool) $commands->fetchColumn();
    }

    private function sessionHasActiveNativeTurn(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM turns
             WHERE session_id = :session_id AND run_id IS NULL
               AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')
             LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return (bool) $statement->fetchColumn();
    }

    /**
     * @param array<string, mixed> $program
     */
    private function assertExecutable(array $program): void
    {
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        $this->walkExecutable($blocks);
    }

    /** @param list<mixed>|array<int|string, mixed> $blocks */
    private function walkExecutable(array $blocks): void
    {
        foreach ($blocks as $block) {
            if (!is_array($block)) {
                throw new \InvalidArgumentException('invalid_workflow');
            }
            $type = isset($block['type']) && is_string($block['type']) ? $block['type'] : '';
            if (in_array($type, self::DEFERRED_BLOCKS, true)) {
                throw new \InvalidArgumentException('deferred_block');
            }
            if (!in_array($type, self::EXECUTABLE_BLOCKS, true)) {
                throw new \InvalidArgumentException('deferred_block');
            }
            foreach (['blocks', 'then', 'else'] as $child) {
                if (isset($block[$child]) && is_array($block[$child])) {
                    $this->walkExecutable($block[$child]);
                }
            }
        }
    }

    /**
     * @param array<string, mixed> $program
     * @param array<string, mixed> $inputs
     * @return array<string, mixed>
     */
    private function resolveInputs(array $program, array $inputs): array
    {
        $declared = isset($program['inputs']) && is_array($program['inputs']) ? $program['inputs'] : [];
        $resolved = [];
        $known = [];
        foreach ($declared as $input) {
            if (!is_array($input) || !isset($input['name'], $input['type']) || !is_string($input['name']) || !is_string($input['type'])) {
                continue;
            }
            $known[$input['name']] = $input;
        }
        foreach ($inputs as $name => $value) {
            if (!is_string($name) || !isset($known[$name])) {
                throw new \InvalidArgumentException('unknown_input');
            }
        }
        foreach ($known as $name => $input) {
            if (array_key_exists($name, $inputs)) {
                $value = $inputs[$name];
            } elseif (array_key_exists('default', $input)) {
                $value = $input['default'];
            } elseif (($input['required'] ?? false) === true) {
                throw new \InvalidArgumentException('invalid_input');
            } else {
                continue;
            }
            if (!$this->valueMatchesType((string) $input['type'], $value)) {
                throw new \InvalidArgumentException('invalid_input');
            }
            $resolved[$name] = $value;
        }
        return $resolved;
    }

    private function valueMatchesType(string $type, mixed $value): bool
    {
        return match ($type) {
            'string' => is_string($value),
            'bool' => is_bool($value),
            'number' => is_int($value) || is_float($value),
            'array' => is_array($value) && array_is_list($value),
            'object' => is_array($value) && !array_is_list($value),
            default => false,
        };
    }

    /** @return array<string, mixed> */
    private function normalizeInputs(mixed $inputs): array
    {
        if ($inputs === null || $inputs === []) {
            return [];
        }
        if (!is_array($inputs) || array_is_list($inputs)) {
            throw new \InvalidArgumentException('invalid_input');
        }
        return $inputs;
    }

    /** @param array<string, mixed> $values */
    private function snapshotBuiltins(string $runId, array $values): void
    {
        foreach ($values as $name => $value) {
            $this->writeVariable($runId, self::FRAME, (string) $name, $value, true);
        }
    }

    private function writeVariable(string $runId, string $frame, string $name, mixed $value, bool $builtin): void
    {
        if (!$builtin && in_array($name, WorkflowValidator::BUILTINS, true)) {
            throw new \InvalidArgumentException('readonly_builtin');
        }
        if (!$builtin && preg_match('/secret|token|password|credential|api[_-]?key/i', $name) === 1) {
            throw new \InvalidArgumentException('secret_variable');
        }
        if (!$builtin && \Agentator\Server\Credential\CredentialService::valueContainsSecret($value)) {
            throw new \InvalidArgumentException('secret_variable');
        }
        $encoded = WorkflowExpression::encode($value);
        $existing = $this->pdo->prepare(
            'SELECT id, revision FROM workflow_variables WHERE run_id = :run_id AND frame_scope = :frame_scope AND name = :name'
        );
        $existing->execute(['run_id' => $runId, 'frame_scope' => $frame, 'name' => $name]);
        $row = $existing->fetch();
        if (is_array($row)) {
            if (in_array($name, WorkflowValidator::BUILTINS, true)) {
                throw new \InvalidArgumentException('readonly_builtin');
            }
            $update = $this->pdo->prepare(
                'UPDATE workflow_variables SET value_json = :value_json, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $update->execute(['value_json' => $encoded, 'id' => $row['id']]);
            return;
        }
        $insert = $this->pdo->prepare(
            'INSERT INTO workflow_variables (id, run_id, frame_scope, name, value_json, revision, updated_at)
             VALUES (:id, :run_id, :frame_scope, :name, :value_json, 1, UTC_TIMESTAMP())'
        );
        $insert->execute([
            'id' => Ids::uuid(),
            'run_id' => $runId,
            'frame_scope' => $frame,
            'name' => $name,
            'value_json' => $encoded,
        ]);
    }

    /** @return array<string, mixed> */
    private function variableScope(string $runId, array $cursor = []): array
    {
        $cursor = $this->ensureStack($cursor);
        $statement = $this->pdo->prepare(
            'SELECT frame_scope, name, value_json FROM workflow_variables WHERE run_id = :run_id'
        );
        $statement->execute(['run_id' => $runId]);
        $byFrame = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $frame = (string) $row['frame_scope'];
            $byFrame[$frame][(string) $row['name']] = json_decode((string) $row['value_json'], true);
        }
        $scope = $byFrame[self::FRAME] ?? [];
        foreach ($cursor['stack'] as $entry) {
            if (!is_array($entry) || ($entry['kind'] ?? '') !== 'for_each') {
                continue;
            }
            $frame = isset($entry['frame']) && is_string($entry['frame']) ? $entry['frame'] : '';
            if ($frame !== '' && isset($byFrame[$frame]) && is_array($byFrame[$frame])) {
                foreach ($byFrame[$frame] as $name => $value) {
                    $scope[$name] = $value;
                }
            }
            $itemVar = isset($entry['itemVar']) && is_string($entry['itemVar']) ? $entry['itemVar'] : '';
            $items = isset($entry['items']) && is_array($entry['items']) ? $entry['items'] : [];
            $iteration = (int) ($entry['iteration'] ?? 1);
            $item = $items[$iteration - 1] ?? null;
            if ($itemVar !== '') {
                $scope[$itemVar] = $item;
            }
            $scope['currentItem'] = $item;
            $scope['iterationIndex'] = $iteration;
            $scope['totalIterations'] = (int) ($entry['total'] ?? count($items));
            $scope['completedIterations'] = $this->exposedCompletedIterations($runId, $entry, $cursor);
        }
        return $scope;
    }

    private function insertBlockRun(string $runId, string $executionKey, string $blockId, string $status, mixed $output, ?string $turnId, string $frame = self::FRAME): void
    {
        $existing = $this->blockRunByKey($executionKey);
        if ($existing !== null) {
            return;
        }
        $insert = $this->pdo->prepare(
            'INSERT INTO workflow_block_runs
             (id, run_id, execution_key, block_id, frame_json, input_json, output_json, refs_json, status, turn_id, created_at, updated_at)
             VALUES
             (:id, :run_id, :execution_key, :block_id, :frame_json, NULL, :output_json, NULL, :status, :turn_id, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        try {
            $insert->execute([
                'id' => Ids::uuid(),
                'run_id' => $runId,
                'execution_key' => $executionKey,
                'block_id' => $blockId,
                'frame_json' => $this->encode(['id' => $frame, 'indices' => []]),
                'output_json' => $output === null ? null : $this->encode($output),
                'status' => $status,
                'turn_id' => $turnId,
            ]);
        } catch (\PDOException $error) {
            if (!str_contains($error->getMessage(), 'Duplicate') && (string) $error->getCode() !== '23000') {
                throw $error;
            }
        }
    }

    private function updateBlockRun(string $executionKey, string $status, mixed $output): void
    {
        $update = $this->pdo->prepare(
            'UPDATE workflow_block_runs SET status = :status, output_json = :output_json, updated_at = UTC_TIMESTAMP()
             WHERE execution_key = :execution_key'
        );
        $update->execute([
            'status' => $status,
            'output_json' => $this->encode($output),
            'execution_key' => $executionKey,
        ]);
    }

    /** @return array<string, mixed>|null */
    private function blockRunByKey(string $executionKey): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM workflow_block_runs WHERE execution_key = :execution_key');
        $statement->execute(['execution_key' => $executionKey]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed>|null $counts
     */
    private function storeRun(array $run, string $status, array $cursor, ?string $activeTurnId, ?array $counts = null): void
    {
        $revision = (int) $run['revision'] + 1;
        $update = $this->pdo->prepare(
            'UPDATE workflow_runs
             SET status = :status, cursor_json = :cursor_json, counts_json = :counts_json, active_turn_id = :active_turn_id,
                 revision = :revision, updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        );
        $update->execute([
            'status' => $status,
            'cursor_json' => $this->encode($cursor),
            'counts_json' => $this->encode($counts ?? $this->decode((string) $run['counts_json'])),
            'active_turn_id' => $activeTurnId,
            'revision' => $revision,
            'id' => $run['id'],
        ]);
        $this->changes->append('workflow_run', (string) $run['id'], $revision, $status);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed>|null $counts
     */
    private function finishRun(array $run, string $status, array $cursor, ?string $reason, ?array $counts = null): void
    {
        if (in_array($status, ['failed', 'cancelled'], true)) {
            $includeActive = ($cursor['cancelActive'] ?? true) === true;
            $this->cancelPendingJobs($run, $includeActive);
        }
        $cursor['waiting'] = null;
        if ($reason !== null) {
            $cursor['reason'] = $reason;
        }
        $revision = (int) $run['revision'] + 1;
        $update = $this->pdo->prepare(
            'UPDATE workflow_runs
             SET status = :status, cursor_json = :cursor_json, counts_json = :counts_json, active_turn_id = NULL,
                 revision = :revision, finished_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        );
        $update->execute([
            'status' => $status,
            'cursor_json' => $this->encode($cursor),
            'counts_json' => $this->encode($counts ?? $this->decode((string) $run['counts_json'])),
            'revision' => $revision,
            'id' => $run['id'],
        ]);
        $this->changes->append('workflow_run', (string) $run['id'], $revision, $status);
        $sessionState = $status === 'completed' ? 'idle' : ($status === 'cancelled' ? 'idle' : 'failed');
        $this->setSessionState((string) $run['session_id'], $sessionState);
        if ($status === 'completed') {
            $this->notifications?->writeWorkflowCompletion((string) $run['session_id'], (string) $run['id']);
        } elseif (in_array($status, ['failed', 'cancelled'], true)) {
            $this->notifications?->writeWorkflowFailure((string) $run['session_id'], (string) $run['id'], $reason ?? $status);
        }
    }

    private function reconcileInterruptionPauses(): void
    {
        $runs = $this->pdo->query(
            "SELECT id, session_id, status, cursor_json, revision FROM workflow_runs
             WHERE status IN ('queued', 'running', 'paused_quota', 'paused_worker')
             ORDER BY updated_at ASC, id ASC
             LIMIT 40"
        );
        foreach ($runs !== false ? $runs->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $status = (string) $row['status'];
            $reachability = $this->workerReachabilityForSession((string) $row['session_id']);
            $cursor = $this->decode((string) ($row['cursor_json'] ?? '{}'));
            if (in_array($status, ['queued', 'running'], true) && $reachability === 'offline') {
                $this->pdo->beginTransaction();
                try {
                    $run = $this->lockRun((string) $row['id']);
                    if (in_array((string) $run['status'], ['queued', 'running'], true)) {
                        $cursor['pausedFrom'] = (string) $run['status'];
                        $this->storeRun($run, 'paused_worker', $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
                        $this->setSessionState((string) $run['session_id'], 'offline');
                    }
                    $this->pdo->commit();
                } catch (\Throwable $error) {
                    if ($this->pdo->inTransaction()) {
                        $this->pdo->rollBack();
                    }
                    throw $error;
                }
                continue;
            }
            if ($status === 'paused_worker' && $reachability === 'online') {
                $this->pdo->beginTransaction();
                try {
                    $run = $this->lockRun((string) $row['id']);
                    if ((string) $run['status'] === 'paused_worker') {
                        $resume = is_string($cursor['pausedFrom'] ?? null) ? (string) $cursor['pausedFrom'] : 'running';
                        unset($cursor['pausedFrom']);
                        $this->storeRun($run, $resume === 'queued' ? 'queued' : 'running', $cursor, $run['active_turn_id'] !== null ? (string) $run['active_turn_id'] : null);
                        $this->tickLocked((string) $run['id']);
                    }
                    $this->pdo->commit();
                } catch (\Throwable $error) {
                    if ($this->pdo->inTransaction()) {
                        $this->pdo->rollBack();
                    }
                    throw $error;
                }
                continue;
            }
            if ($status === 'paused_quota') {
                $sessionAlias = $this->pdo->prepare('SELECT worker_id, rehydration_required FROM sessions WHERE id = :id');
                $sessionAlias->execute(['id' => $row['session_id']]);
                $aliasRow = $sessionAlias->fetch();
                if (!is_array($aliasRow) || (int) ($aliasRow['rehydration_required'] ?? 0) === 1) {
                    continue;
                }
                $credentials = new CredentialService($this->pdo, $this->changes);
                $credentials->restoreDueAllowances((string) $aliasRow['worker_id']);
                if (!$credentials->dispatchAvailable((string) $aliasRow['worker_id'])) {
                    continue;
                }
                $this->pdo->beginTransaction();
                try {
                    $run = $this->lockRun((string) $row['id']);
                    if ((string) $run['status'] === 'paused_quota') {
                        $cursor = $this->decode((string) ($run['cursor_json'] ?? '{}'));
                        unset($cursor['quotaResetAt'], $cursor['rehydrationRequired'], $cursor['failoverAlias']);
                        $this->retryQuotaHandoff($run, $cursor, ['id' => $cursor['waiting']['turnId'] ?? null], $this->decode((string) $run['counts_json']));
                        $this->tickLocked((string) $run['id']);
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
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $turn
     * @param array<string, mixed> $counts
     */
    private function retryQuotaHandoff(array $run, array $cursor, array $turn, array $counts): void
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
        $executionKey = (string) ($waiting['executionKey'] ?? '');
        $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) && $waiting['turnId'] !== ''
            ? $waiting['turnId']
            : (isset($turn['id']) && is_string($turn['id']) ? $turn['id'] : '');
        if ($executionKey === '' || $turnId === '') {
            $this->storeRun($run, 'running', $cursor, null, $counts);
            $this->setSessionState((string) $run['session_id'], 'queued');
            return;
        }
        $session = $this->pdo->prepare('SELECT worker_id, scope_snapshot FROM sessions WHERE id = :id');
        $session->execute(['id' => $run['session_id']]);
        $sessionRow = $session->fetch();
        if (!is_array($sessionRow)) {
            return;
        }
        $turnRow = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
        $turnRow->execute(['id' => $turnId]);
        $storedTurn = $turnRow->fetch();
        if (!is_array($storedTurn)) {
            return;
        }
        $modelId = is_string($storedTurn['model_id'] ?? null) && $storedTurn['model_id'] !== '' ? (string) $storedTurn['model_id'] : 'grok-4.7';
        $speed = is_string($storedTurn['model_speed'] ?? null) && $storedTurn['model_speed'] !== '' ? (string) $storedTurn['model_speed'] : 'standard';
        $effort = is_string($storedTurn['model_effort'] ?? null) ? (string) $storedTurn['model_effort'] : null;
        $profileAlias = $this->selectedDispatchAlias(
            is_string($sessionRow['worker_id'] ?? null) ? (string) $sessionRow['worker_id'] : null,
            (string) $run['session_id'],
            $modelId,
            $speed,
            $effort
        );
        $this->updateBlockRun($executionKey, 'running', ['retry' => 'quota_handoff']);
        $resetTurn = $this->pdo->prepare(
            "UPDATE turns
             SET status = 'queued', profile_alias = :alias, error_summary = NULL, result_text = NULL,
                 finished_at = NULL, started_at = NULL, revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id"
        );
        $resetTurn->execute(['alias' => $profileAlias, 'id' => $turnId]);
        $resetMessage = $this->pdo->prepare("UPDATE messages SET final_status = 'queued' WHERE turn_id = :turn_id");
        $resetMessage->execute(['turn_id' => $turnId]);
        $previous = $this->pdo->prepare('SELECT payload FROM commands WHERE turn_id = :turn_id ORDER BY created_at DESC, id DESC LIMIT 1');
        $previous->execute(['turn_id' => $turnId]);
        $payload = json_decode((string) ($previous->fetchColumn() ?: '{}'), true);
        if (!is_array($payload)) {
            $payload = [];
        }
        $payload['profileAlias'] = $profileAlias;
        $payload['turnId'] = $turnId;
        $payload['sessionId'] = $run['session_id'];
        $commandId = Ids::uuid();
        $this->pdo->query("SELECT GET_LOCK('agentator_command_seq', 5)");
        try {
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
                'type' => 'workflow.prompt',
                'worker_id' => $sessionRow['worker_id'],
                'session_id' => $run['session_id'],
                'payload' => $this->encode($payload),
                'turn_id' => $turnId,
                'sequence' => $commandSequence,
                'status' => 'queued',
                'dedup_key' => 'workflow.prompt:' . $turnId . ':handoff:' . $commandId,
            ]);
        } finally {
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_command_seq')");
        }
        $cursor['waiting'] = [
            'kind' => 'prompt',
            'executionKey' => $executionKey,
            'blockId' => $waiting['blockId'] ?? null,
            'turnId' => $turnId,
            'commandId' => $commandId,
        ];
        unset($cursor['quotaResetAt'], $cursor['rehydrationRequired'], $cursor['failoverAlias']);
        $cursor['contextLoss'] = true;
        $this->storeRun($run, 'running', $cursor, $turnId, $counts);
        $this->setSessionState((string) $run['session_id'], 'queued');
    }

    private function advancePastQuotaFailure(array $run, array $cursor): array
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        if ($waiting === null || ($waiting['kind'] ?? '') !== 'prompt') {
            return $cursor;
        }
        $turnId = isset($waiting['turnId']) && is_string($waiting['turnId']) ? $waiting['turnId'] : '';
        if ($turnId === '') {
            return $cursor;
        }
        $turn = $this->pdo->prepare('SELECT status, error_summary FROM turns WHERE id = :id');
        $turn->execute(['id' => $turnId]);
        $row = $turn->fetch();
        if (!is_array($row) || !in_array((string) $row['status'], self::TERMINAL_TURN_STATES, true)) {
            return $cursor;
        }
        $cursor['waiting'] = null;
        $cursor['lastQuotaFailure'] = [
            'turnId' => $turnId,
            'error' => (string) ($row['error_summary'] ?? 'quota_exhausted'),
        ];
        return $this->advanceCursor($run, $cursor);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function skipSevereFailure(array $run, array $cursor): array
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        $executionKey = is_array($waiting) && isset($waiting['executionKey']) && is_string($waiting['executionKey'])
            ? $waiting['executionKey']
            : '';
        if ($executionKey !== '') {
            $this->updateBlockRun($executionKey, 'skipped', [
                'reason' => 'severe_error_skip',
                'audit' => true,
            ]);
        }
        $cursor['waiting'] = null;
        $cursor['skippedSevere'] = [
            'executionKey' => $executionKey,
            'reason' => 'severe_error_skip',
        ];
        return $this->advanceCursor($run, $cursor);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     */
    private function requeueNeverStartedSevere(array $run, array $cursor): bool
    {
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        $commandId = is_array($waiting) && isset($waiting['commandId']) && is_string($waiting['commandId'])
            ? $waiting['commandId']
            : '';
        $turnId = is_array($waiting) && isset($waiting['turnId']) && is_string($waiting['turnId'])
            ? $waiting['turnId']
            : '';
        if ($commandId === '' || $turnId === '') {
            return false;
        }
        $command = $this->pdo->prepare('SELECT status, dispatch_id, recovery_class FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $row = $command->fetch();
        $neverStarted = is_array($row)
            && (!is_string($row['dispatch_id'] ?? null) || $row['dispatch_id'] === '')
            && (in_array((string) ($row['status'] ?? ''), ['queued'], true) || (string) ($row['recovery_class'] ?? '') === 'never_started');
        if (!$neverStarted) {
            return false;
        }
        $this->pdo->prepare(
            "UPDATE commands
             SET status = 'queued', recovery_class = 'never_started', lease_owner = NULL, lease_expires_at = NULL,
                 next_attempt_at = UTC_TIMESTAMP(), revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id AND (dispatch_id IS NULL OR dispatch_id = '')"
        )->execute(['id' => $commandId]);
        $this->pdo->prepare(
            "UPDATE turns SET status = 'queued', error_summary = NULL, finished_at = NULL,
                 revision = revision + 1, updated_at = UTC_TIMESTAMP()
             WHERE id = :id"
        )->execute(['id' => $turnId]);
        return true;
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

    private function setSessionState(string $sessionId, string $state): void
    {
        $current = $this->pdo->prepare('SELECT state, revision FROM sessions WHERE id = :id');
        $current->execute(['id' => $sessionId]);
        $row = $current->fetch();
        if (!is_array($row) || (string) $row['state'] === 'paused') {
            return;
        }
        $update = $this->pdo->prepare(
            'UPDATE sessions SET state = :state, revision = revision + 1, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        );
        $update->execute(['state' => $state, 'id' => $sessionId]);
        $this->changes->append('session', $sessionId, (int) $row['revision'] + 1, 'workflow');
    }

    /** @return array<string, mixed> */
    private function lockRun(string $id): array
    {
        $statement = $this->pdo->prepare('SELECT * FROM workflow_runs WHERE id = :id FOR UPDATE');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            throw new \InvalidArgumentException('missing');
        }
        return $row;
    }

    /** @return array<string, mixed>|null */
    private function runRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM workflow_runs WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    private function definitionRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM workflow_definitions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /**
     * @param array<string, mixed> $definition
     * @return array<string, mixed>
     */
    private function definitionProgram(array $definition): array
    {
        $json = $definition['program_json'] ?? null;
        if (!is_string($json) || $json === '') {
            throw new \InvalidArgumentException('workflow_unavailable');
        }
        return $this->decode($json);
    }

    /**
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function ensureStack(array $cursor): array
    {
        if (!isset($cursor['stack']) || !is_array($cursor['stack']) || $cursor['stack'] === [] || !array_is_list($cursor['stack'])) {
            $cursor['stack'] = [[
                'kind' => 'root',
                'index' => (int) ($cursor['index'] ?? 0),
                'frame' => self::FRAME,
            ]];
        }
        $root = is_array($cursor['stack'][0] ?? null) ? $cursor['stack'][0] : ['kind' => 'root', 'index' => 0, 'frame' => self::FRAME];
        $cursor['index'] = (int) ($root['index'] ?? 0);
        $cursor['frame'] = $this->framePath($cursor);
        return $cursor;
    }

    /**
     * @param array<string, mixed> $cursor
     */
    private function framePath(array $cursor): string
    {
        $stack = isset($cursor['stack']) && is_array($cursor['stack']) ? $cursor['stack'] : [];
        $top = $stack === [] ? null : $stack[count($stack) - 1];
        if (is_array($top) && isset($top['frame']) && is_string($top['frame']) && $top['frame'] !== '') {
            return $top['frame'];
        }
        return self::FRAME;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function currentBlock(array $run, array $cursor): array
    {
        $cursor = $this->ensureStack($cursor);
        $blocks = $this->currentBlocks($run, $cursor);
        $stack = $cursor['stack'];
        $top = is_array($stack[count($stack) - 1] ?? null) ? $stack[count($stack) - 1] : [];
        $index = (int) ($top['index'] ?? 0);
        $block = $blocks[$index] ?? null;
        return is_array($block) ? $block : [];
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @return list<mixed>
     */
    private function currentBlocks(array $run, array $cursor): array
    {
        $program = $this->decode((string) $run['program_json']);
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        $stack = isset($cursor['stack']) && is_array($cursor['stack']) ? $cursor['stack'] : [];
        for ($i = 1, $count = count($stack); $i < $count; $i++) {
            $entry = is_array($stack[$i] ?? null) ? $stack[$i] : [];
            $parentIndex = (int) (($stack[$i - 1]['index'] ?? 0));
            $parent = is_array($blocks[$parentIndex] ?? null) ? $blocks[$parentIndex] : [];
            if (($entry['kind'] ?? '') === 'for_each') {
                $blocks = isset($parent['blocks']) && is_array($parent['blocks']) ? $parent['blocks'] : [];
            } elseif (($entry['kind'] ?? '') === 'if') {
                $branch = ($entry['branch'] ?? '') === 'else' ? 'else' : 'then';
                $blocks = isset($parent[$branch]) && is_array($parent[$branch]) ? $parent[$branch] : [];
            } else {
                $blocks = [];
            }
        }
        return $blocks;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     */
    private function stackFinished(array $run, array $cursor): bool
    {
        $cursor = $this->ensureStack($cursor);
        $program = $this->decode((string) $run['program_json']);
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        return count($cursor['stack']) === 1 && (int) ($cursor['index'] ?? 0) >= count($blocks);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function advanceCursor(array $run, array $cursor): array
    {
        $cursor = $this->ensureStack($cursor);
        $topIndex = count($cursor['stack']) - 1;
        $cursor['stack'][$topIndex]['index'] = (int) ($cursor['stack'][$topIndex]['index'] ?? 0) + 1;
        while ($cursor['stack'] !== []) {
            $topIndex = count($cursor['stack']) - 1;
            $top = $cursor['stack'][$topIndex];
            $blocks = $this->currentBlocks($run, $cursor);
            if ((int) ($top['index'] ?? 0) < count($blocks)) {
                return $this->ensureStack($cursor);
            }
            $kind = (string) ($top['kind'] ?? 'root');
            if ($kind === 'if') {
                array_pop($cursor['stack']);
                if ($cursor['stack'] === []) {
                    break;
                }
                $parent = count($cursor['stack']) - 1;
                $cursor['stack'][$parent]['index'] = (int) ($cursor['stack'][$parent]['index'] ?? 0) + 1;
                continue;
            }
            if ($kind === 'for_each') {
                $iteration = (int) ($top['iteration'] ?? 1);
                $total = (int) ($top['total'] ?? 0);
                $cursor['stack'][$topIndex]['completed'] = $iteration;
                $this->writeLoopVars((string) $run['id'], $cursor['stack'][$topIndex]);
                if ($iteration < $total) {
                    $next = $iteration + 1;
                    $parentFrame = (string) ($top['parentFrame'] ?? self::FRAME);
                    $blockId = (string) ($top['blockId'] ?? '');
                    $cursor['stack'][$topIndex]['iteration'] = $next;
                    $cursor['stack'][$topIndex]['index'] = 0;
                    $cursor['stack'][$topIndex]['completed'] = $iteration;
                    $cursor['stack'][$topIndex]['frame'] = $parentFrame . '.' . $blockId . '.' . $next;
                    $this->writeLoopVars((string) $run['id'], $cursor['stack'][$topIndex]);
                    return $this->ensureStack($cursor);
                }
                $this->exportLoopVars((string) $run['id'], $top);
                $loopKey = $this->executionKey((string) $run['id'], (string) ($top['blockId'] ?? ''), (string) ($top['parentFrame'] ?? self::FRAME));
                $this->updateBlockRun($loopKey, 'succeeded', [
                    'total' => $total,
                    'completed' => $total,
                    'snapshot' => $top['items'] ?? [],
                ]);
                array_pop($cursor['stack']);
                if ($cursor['stack'] === []) {
                    break;
                }
                $parent = count($cursor['stack']) - 1;
                $cursor['stack'][$parent]['index'] = (int) ($cursor['stack'][$parent]['index'] ?? 0) + 1;
                continue;
            }
            break;
        }
        return $this->ensureStack($cursor);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $policy
     * @return array{cursor: array<string, mixed>, paused?: bool, reason?: string}
     */
    private function enterForEach(array $run, array $block, string $executionKey, array $cursor, array $policy): array
    {
        $cursor = $this->ensureStack($cursor);
        $existing = $this->blockRunByKey($executionKey);
        if ($existing !== null && (string) $existing['status'] === 'succeeded') {
            return ['cursor' => $this->advanceCursor($run, $cursor)];
        }
        if ($existing !== null && (string) $existing['status'] === 'running') {
            foreach ($cursor['stack'] as $entry) {
                if (is_array($entry) && ($entry['kind'] ?? '') === 'for_each' && ($entry['blockId'] ?? '') === ($block['id'] ?? '')) {
                    return ['cursor' => $cursor];
                }
            }
        }
        $items = null;
        if ($existing !== null && (string) $existing['status'] === 'running') {
            $stored = $this->decodeNullable($existing['output_json'] ?? null);
            if (is_array($stored) && isset($stored['snapshot']) && is_array($stored['snapshot']) && array_is_list($stored['snapshot'])) {
                $items = $stored['snapshot'];
            }
        }
        if ($items === null) {
            $scope = $this->variableScope((string) $run['id'], $cursor);
            $items = WorkflowExpression::evaluate($block['items'] ?? null, $scope);
        }
        if (!is_array($items) || !array_is_list($items)) {
            throw new \InvalidArgumentException('invalid_expression');
        }
        $policyMax = max(1, min(self::MAX_LOOP_ITEMS, (int) ($policy['maxLoopItems'] ?? self::MAX_LOOP_ITEMS)));
        $blockMax = isset($block['maxItems']) && is_int($block['maxItems'])
            ? max(1, min(self::MAX_LOOP_ITEMS, $block['maxItems']))
            : $policyMax;
        $maxItems = (($policy['capsAdjusted'] ?? false) === true) ? $policyMax : min($blockMax, $policyMax);
        if (count($items) > $maxItems) {
            return ['cursor' => $cursor, 'paused' => true, 'reason' => 'cap_items'];
        }
        $depth = 0;
        foreach ($cursor['stack'] as $entry) {
            if (is_array($entry) && ($entry['kind'] ?? '') === 'for_each') {
                $depth++;
            }
        }
        $maxDepth = max(1, (int) ($policy['maxLoopDepth'] ?? self::MAX_LOOP_DEPTH));
        if ($depth >= $maxDepth) {
            return ['cursor' => $cursor, 'paused' => true, 'reason' => 'cap_depth'];
        }
        $parentFrame = $this->framePath($cursor);
        $blockId = (string) ($block['id'] ?? '');
        $itemVar = isset($block['itemVar']) && is_string($block['itemVar']) ? $block['itemVar'] : 'item';
        $exportVars = isset($block['exportVars']) && is_array($block['exportVars']) ? $block['exportVars'] : [];
        $this->insertBlockRun((string) $run['id'], $executionKey, $blockId, 'running', [
            'snapshot' => $items,
            'total' => count($items),
            'frozen' => true,
        ], null, $parentFrame);
        if ($items === []) {
            $this->updateBlockRun($executionKey, 'succeeded', ['snapshot' => [], 'total' => 0, 'completed' => 0, 'frozen' => true]);
            return ['cursor' => $this->advanceCursor($run, $cursor)];
        }
        $frame = $parentFrame . '.' . $blockId . '.1';
        $loop = [
            'kind' => 'for_each',
            'blockId' => $blockId,
            'parentFrame' => $parentFrame,
            'frame' => $frame,
            'index' => 0,
            'iteration' => 1,
            'total' => count($items),
            'completed' => 0,
            'itemVar' => $itemVar,
            'items' => $items,
            'exportVars' => $exportVars,
        ];
        $cursor['stack'][] = $loop;
        $this->writeLoopVars((string) $run['id'], $loop);
        return ['cursor' => $this->ensureStack($cursor)];
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $block
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function enterIf(array $run, array $block, string $executionKey, array $cursor): array
    {
        $cursor = $this->ensureStack($cursor);
        $scope = $this->variableScope((string) $run['id'], $cursor);
        $decision = WorkflowExpression::evaluate($block['condition'] ?? null, $scope);
        if (!is_bool($decision)) {
            throw new \InvalidArgumentException('invalid_expression');
        }
        $branch = $decision ? 'then' : 'else';
        $selected = isset($block[$branch]) && is_array($block[$branch]) ? $block[$branch] : [];
        $skippedName = $decision ? 'else' : 'then';
        $skipped = isset($block[$skippedName]) && is_array($block[$skippedName]) ? $block[$skippedName] : [];
        $parentFrame = $this->framePath($cursor);
        $this->insertBlockRun((string) $run['id'], $executionKey, (string) ($block['id'] ?? ''), 'succeeded', [
            'decision' => $decision,
            'branch' => $branch,
            'reason' => $decision ? 'condition_true' : 'condition_false',
        ], null, $parentFrame);
        foreach ($skipped as $child) {
            if (!is_array($child) || !isset($child['id']) || !is_string($child['id'])) {
                continue;
            }
            $skipFrame = $parentFrame . '.' . (string) ($block['id'] ?? 'if') . '.' . $skippedName;
            $this->insertBlockRun(
                (string) $run['id'],
                $this->executionKey((string) $run['id'], $child['id'], $skipFrame),
                $child['id'],
                'skipped',
                ['reason' => 'branch_not_taken', 'branch' => $skippedName],
                null,
                $skipFrame
            );
        }
        if ($selected === []) {
            return $this->advanceCursor($run, $cursor);
        }
        $cursor['stack'][] = [
            'kind' => 'if',
            'blockId' => (string) ($block['id'] ?? ''),
            'parentFrame' => $parentFrame,
            'frame' => $parentFrame . '.' . (string) ($block['id'] ?? 'if') . '.' . $branch,
            'index' => 0,
            'branch' => $branch,
            'decision' => $decision,
        ];
        return $this->ensureStack($cursor);
    }

    /**
     * @param array<string, mixed> $loop
     */
    private function writeLoopVars(string $runId, array $loop): void
    {
        $frame = isset($loop['frame']) && is_string($loop['frame']) ? $loop['frame'] : self::FRAME;
        $items = isset($loop['items']) && is_array($loop['items']) ? $loop['items'] : [];
        $iteration = (int) ($loop['iteration'] ?? 1);
        $item = $items[$iteration - 1] ?? null;
        $itemVar = isset($loop['itemVar']) && is_string($loop['itemVar']) ? $loop['itemVar'] : '';
        if ($itemVar !== '') {
            $this->writeVariable($runId, $frame, $itemVar, $item, false);
        }
        $this->writeVariable($runId, $frame, 'currentItem', $item, false);
        $this->writeVariable($runId, $frame, 'iterationIndex', $iteration, false);
        $this->writeVariable($runId, $frame, 'totalIterations', (int) ($loop['total'] ?? count($items)), false);
        $this->writeVariable($runId, $frame, 'completedIterations', (int) ($loop['completed'] ?? 0), false);
    }

    /**
     * @param array<string, mixed> $loop
     */
    private function exportLoopVars(string $runId, array $loop): void
    {
        $exports = isset($loop['exportVars']) && is_array($loop['exportVars']) ? $loop['exportVars'] : [];
        if ($exports === []) {
            return;
        }
        $frame = isset($loop['frame']) && is_string($loop['frame']) ? $loop['frame'] : '';
        $parent = isset($loop['parentFrame']) && is_string($loop['parentFrame']) ? $loop['parentFrame'] : self::FRAME;
        $scope = [];
        $statement = $this->pdo->prepare(
            'SELECT name, value_json FROM workflow_variables WHERE run_id = :run_id AND frame_scope = :frame_scope'
        );
        $statement->execute(['run_id' => $runId, 'frame_scope' => $frame]);
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $scope[(string) $row['name']] = json_decode((string) $row['value_json'], true);
            }
        }
        foreach ($exports as $name) {
            if (!is_string($name) || $name === '' || !array_key_exists($name, $scope)) {
                continue;
            }
            $this->writeVariable($runId, $parent, $name, $scope[$name], false);
        }
    }

    /**
     * @param array<string, mixed> $entry
     * @param array<string, mixed> $cursor
     */
    private function exposedCompletedIterations(string $runId, array $entry, array $cursor): int
    {
        $stored = (int) ($entry['completed'] ?? 0);
        $iteration = (int) ($entry['iteration'] ?? 1);
        $stack = isset($cursor['stack']) && is_array($cursor['stack']) ? $cursor['stack'] : [];
        $top = is_array($stack[count($stack) - 1] ?? null) ? $stack[count($stack) - 1] : [];
        $isTop = ($top['kind'] ?? '') === 'for_each' && ($top['frame'] ?? '') === ($entry['frame'] ?? '');
        if (!$isTop) {
            return $iteration;
        }
        $index = (int) ($entry['index'] ?? 0);
        if ($index < 1) {
            return $stored;
        }
        $run = $this->runRow($runId);
        if ($run === null) {
            return $stored;
        }
        $probe = $cursor;
        $probe['stack'][count($probe['stack']) - 1] = $entry;
        $blocks = $this->currentBlocks($run, $this->ensureStack($probe));
        $frame = isset($entry['frame']) && is_string($entry['frame']) ? $entry['frame'] : self::FRAME;
        for ($i = 0; $i < $index; $i++) {
            $child = $blocks[$i] ?? null;
            if (!is_array($child) || ($child['type'] ?? '') !== 'prompt') {
                continue;
            }
            $childId = isset($child['id']) && is_string($child['id']) ? $child['id'] : '';
            $existing = $childId !== '' ? $this->blockRunByKey($this->executionKey($runId, $childId, $frame)) : null;
            if ($existing === null || (string) $existing['status'] !== 'succeeded') {
                return $stored;
            }
        }
        return $iteration;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $counts
     */
    private function pauseForCap(array $run, array $cursor, array $counts, string $reason): void
    {
        $this->pauseVisible($run, $cursor, $counts, $reason);
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $cursor
     * @param array<string, mixed> $counts
     */
    private function pauseVisible(array $run, array $cursor, array $counts, string $reason): void
    {
        if (!in_array($reason, self::PAUSE_ERRORS, true) && !str_starts_with($reason, 'cap_')) {
            $this->finishRun($run, 'failed', $cursor, $reason, $counts);
            $this->releaseHeldTurns((string) $run['session_id']);
            return;
        }
        $cursor['reason'] = $reason;
        $cursor['pausedFrom'] = 'running';
        $cursor['pauseRequested'] = true;
        $this->storeRun($run, 'paused_user', $cursor, null, $counts);
        $this->setSessionState((string) $run['session_id'], 'paused');
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $input
     */
    private function applyCapAdjustment(array $run, array $input): void
    {
        $requested = [];
        if (isset($input['policy']) && is_array($input['policy'])) {
            $requested = $input['policy'];
        }
        foreach (self::ADJUSTABLE_CAPS as $key => $ceiling) {
            if (array_key_exists($key, $input)) {
                $requested[$key] = $input[$key];
            }
        }
        if ($requested === []) {
            return;
        }
        $policy = $this->decode((string) $run['policy_json']);
        $changed = false;
        foreach (self::ADJUSTABLE_CAPS as $key => $ceiling) {
            if (!array_key_exists($key, $requested)) {
                continue;
            }
            if (!is_int($requested[$key]) && !(is_string($requested[$key]) && preg_match('/^[0-9]+$/', $requested[$key]) === 1)) {
                throw new \InvalidArgumentException('invalid_cap');
            }
            $value = (int) $requested[$key];
            $current = (int) ($policy[$key] ?? $ceiling);
            if ($value < 1 || $value > $ceiling) {
                throw new \InvalidArgumentException('invalid_cap');
            }
            if ($value !== $current || (($policy['capsAdjusted'] ?? false) !== true)) {
                $policy[$key] = $value;
                $changed = true;
            }
        }
        if (!$changed) {
            return;
        }
        $policy['capsAdjusted'] = true;
        $update = $this->pdo->prepare('UPDATE workflow_runs SET policy_json = :policy_json WHERE id = :id');
        $update->execute([
            'policy_json' => $this->encode($policy),
            'id' => $run['id'],
        ]);
    }

    /** @param array<string, mixed> $block */
    private function attachmentChangePolicy(array $block): string
    {
        $policy = isset($block['attachmentChangePolicy']) && is_string($block['attachmentChangePolicy'])
            ? $block['attachmentChangePolicy']
            : 'fail';
        return in_array($policy, ['fail', 'ask', 'reread'], true) ? $policy : 'fail';
    }

    /**
     * @param array<string, mixed> $run
     * @return array<string, mixed>
     */
    private function blockAt(array $run, int $index): array
    {
        $program = $this->decode((string) $run['program_json']);
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        $block = $blocks[$index] ?? null;
        return is_array($block) ? $block : [];
    }

    private function executionKey(string $runId, string $blockId, string $frame): string
    {
        return $runId . ':' . $blockId . ':' . $frame;
    }

    private function isNegativeDecision(string $decision): bool
    {
        return preg_match('/^(reject|rejected|deny|denied|cancel|cancelled|abandoned|no)$/i', $decision) === 1;
    }

    /**
     * @param array<string, mixed> $run
     * @param array<string, mixed> $input
     */
    private function requireRevision(array $run, array $input): void
    {
        if (!isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        if ((int) $input['expectedRevision'] !== (int) $run['revision']) {
            throw new \RuntimeException('conflict');
        }
    }

    /** @return array<string, mixed>|null */
    private function runByMessage(string $sessionId, string $messageId): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM workflow_runs WHERE session_id = :session_id ORDER BY created_at DESC, id DESC'
        );
        $statement->execute(['session_id' => $sessionId]);
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $cursor = $this->decode((string) $row['cursor_json']);
            if (($cursor['messageId'] ?? '') === $messageId) {
                return $this->publicRun($row, true);
            }
        }
        return null;
    }

    /**
     * @param array<string, mixed>|null $run
     * @return array<string, mixed>
     */
    private function acceptance(string $sessionId, string $messageId, ?array $run): array
    {
        $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $sessionRow = $session->fetch();
        $message = $this->pdo->prepare('SELECT * FROM messages WHERE id = :id');
        $message->execute(['id' => $messageId]);
        $messageRow = $message->fetch();
        $turn = null;
        if (is_array($run) && is_string($run['activeTurnId'] ?? null)) {
            $turnStatement = $this->pdo->prepare('SELECT * FROM turns WHERE id = :id');
            $turnStatement->execute(['id' => $run['activeTurnId']]);
            $turnRow = $turnStatement->fetch();
            $turn = is_array($turnRow) ? $this->publicTurn($turnRow) : null;
        }
        $projected = null;
        if (is_array($sessionRow)) {
            $projected = $this->turns->projection([
                'id' => $sessionRow['id'],
                'projectId' => $sessionRow['project_id'],
                'workspaceId' => $sessionRow['workspace_id'],
                'workerId' => $sessionRow['worker_id'],
                'title' => $sessionRow['title'],
                'mode' => $sessionRow['mode_default'],
                'model' => $sessionRow['model_default'],
                'state' => $sessionRow['state'],
                'revision' => (int) $sessionRow['revision'],
                'archivedAt' => $sessionRow['archived_at'],
                'scopeSnapshot' => $this->decode((string) $sessionRow['scope_snapshot']),
                'scopeRevision' => (int) $sessionRow['scope_revision'],
                'nativeSessionRef' => $sessionRow['native_session_ref'],
                'lastActivityAt' => $sessionRow['last_activity_at'],
                'createdAt' => $sessionRow['created_at'],
                'updatedAt' => $sessionRow['updated_at'],
            ]);
        }
        return [
            'session' => $projected,
            'message' => is_array($messageRow) ? [
                'id' => $messageRow['id'],
                'sessionId' => $messageRow['session_id'],
                'sequence' => (int) $messageRow['sequence'],
                'role' => $messageRow['role'],
                'origin' => $messageRow['origin'],
                'content' => $messageRow['content'],
                'turnId' => $messageRow['turn_id'],
                'finalStatus' => $messageRow['final_status'],
                'createdAt' => $messageRow['created_at'],
            ] : null,
            'turn' => $turn,
            'run' => $run,
        ];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    /** @return array<string, mixed>|null */
    private function runRecovery(string $status, string $sessionId): ?array
    {
        if ($status !== 'recovering') {
            return null;
        }
        $statement = $this->pdo->prepare(
            "SELECT recovery_class FROM commands WHERE session_id = :session_id AND status = 'recovering' ORDER BY sequence ASC LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        $classification = $statement->fetchColumn();
        $class = is_string($classification) && $classification !== '' ? $classification : 'uncertain';
        return [
            'classification' => $class,
            'exactlyOnce' => false,
            'reason' => 'needs_recovery',
        ];
    }

    private function publicRun(array $row, bool $detail): array
    {
        $cursor = $this->decode((string) $row['cursor_json']);
        $progress = $this->progressProjection($row, $cursor);
        $payload = [
            'id' => (string) $row['id'],
            'sessionId' => (string) $row['session_id'],
            'definitionId' => (string) $row['definition_id'],
            'version' => (int) $row['version'],
            'status' => (string) $row['status'],
            'cursor' => $cursor,
            'revision' => (int) $row['revision'],
            'activeTurnId' => $row['active_turn_id'] !== null ? (string) $row['active_turn_id'] : null,
            'createdAt' => (string) $row['created_at'],
            'updatedAt' => (string) $row['updated_at'],
            'finishedAt' => $row['finished_at'] !== null ? (string) $row['finished_at'] : null,
            'pendingApproval' => ($row['status'] ?? '') === 'waiting_interaction' && (($cursor['waiting']['kind'] ?? '') === 'approval')
                ? [
                    'kind' => 'workflow_approval',
                    'blockId' => $cursor['waiting']['blockId'] ?? null,
                    'decisions' => $cursor['waiting']['decisions'] ?? [],
                    'template' => $cursor['waiting']['template'] ?? null,
                ]
                : null,
            'pendingAttachmentAsk' => ($row['status'] ?? '') === 'waiting_interaction' && (($cursor['waiting']['kind'] ?? '') === 'attachment_ask')
                ? [
                    'kind' => 'attachment_ask',
                    'blockId' => $cursor['waiting']['blockId'] ?? null,
                    'reason' => $cursor['waiting']['reason'] ?? 'attachment_mismatch',
                    'path' => $cursor['waiting']['path'] ?? null,
                ]
                : null,
            'progress' => $progress,
            'completedBadge' => (string) $row['status'] === 'completed',
            'lastPreview' => is_array($cursor['lastPreview'] ?? null) ? $cursor['lastPreview'] : null,
            'previewPending' => is_array($cursor['previewPending'] ?? null) ? $cursor['previewPending'] : null,
            'previewError' => isset($cursor['previewError']) && is_string($cursor['previewError']) ? $cursor['previewError'] : null,
            'pauseAndInsert' => is_array($cursor['pauseAndInsert'] ?? null) ? $cursor['pauseAndInsert'] : null,
            'recovery' => $this->runRecovery((string) $row['status'], (string) $row['session_id']),
            'schemaVersion' => 1,
        ];
        if ($detail) {
            $payload['program'] = $this->decode((string) $row['program_json']);
            $payload['originalText'] = (string) $row['original_text'];
            $payload['modelDefaults'] = $this->decode((string) $row['model_defaults']);
            $payload['scopeSnapshot'] = $this->decode((string) $row['scope_snapshot']);
            $payload['counts'] = $this->decode((string) $row['counts_json']);
            $payload['policy'] = $this->decode((string) $row['policy_json']);
            $payload['variables'] = $this->publicVariables((string) $row['id']);
            $payload['blockRuns'] = $this->publicBlockRuns((string) $row['id']);
            $payload['remainingModifications'] = is_array($cursor['remainingModifications'] ?? null)
                ? $cursor['remainingModifications']
                : $this->remainingModifications((string) $row['session_id']);
        }
        return $payload;
    }

    private function iterationFromFrame(string $frame): ?int
    {
        if (preg_match_all('/\.(\d+)/', $frame, $matches) < 1) {
            return null;
        }
        $last = $matches[1][count($matches[1]) - 1] ?? null;
        return is_string($last) ? (int) $last : null;
    }

    /**
     * @param list<array<string, mixed>> $blocks
     * @param array<string, array<string, mixed>> $blockRuns
     * @param list<array<string, mixed>> $sequence
     * @param array<string, mixed> $cursor
     * @param array<string, mixed>|null $current
     */
    private function appendProgressBlocks(
        string $runId,
        array $blocks,
        string $frame,
        array $blockRuns,
        array &$sequence,
        bool &$unknownFuture,
        int &$knownPrompts,
        array $cursor,
        ?array $current,
    ): void {
        foreach ($blocks as $block) {
            if (!is_array($block)) {
                continue;
            }
            $type = (string) ($block['type'] ?? '');
            $blockId = (string) ($block['id'] ?? '');
            $label = (string) ($block['label'] ?? $blockId);
            $key = $this->executionKey($runId, $blockId, $frame);
            $run = $blockRuns[$key] ?? null;
            $iteration = $this->iterationFromFrame($frame);
            $isCurrent = is_array($current) && ($current['id'] ?? '') === $blockId && $this->framePath($cursor) === $frame;
            if ($type === 'for_each') {
                $output = is_array($run) && is_array($run['output'] ?? null) ? $run['output'] : [];
                $snapshot = isset($output['snapshot']) && is_array($output['snapshot']) && array_is_list($output['snapshot'])
                    ? $output['snapshot']
                    : null;
                $status = is_array($run) ? (string) $run['status'] : ($isCurrent ? 'current' : 'pending');
                $sequence[] = [
                    'blockId' => $blockId,
                    'type' => $type,
                    'label' => $label,
                    'status' => $snapshot === null && $status === 'pending' ? 'waiting_dynamic' : $status,
                    'iteration' => $iteration,
                    'known' => $snapshot !== null,
                    'frame' => $frame,
                ];
                if ($snapshot === null) {
                    $unknownFuture = true;
                    $sequence[] = [
                        'blockId' => $blockId . ':dynamic',
                        'type' => 'for_each',
                        'label' => 'Waiting for dynamic expansion',
                        'status' => 'waiting_dynamic',
                        'iteration' => $iteration,
                        'known' => false,
                        'frame' => $frame,
                    ];
                    continue;
                }
                $children = isset($block['blocks']) && is_array($block['blocks']) ? $block['blocks'] : [];
                $total = count($snapshot);
                for ($itemIndex = 1; $itemIndex <= $total; $itemIndex++) {
                    $this->appendProgressBlocks(
                        $runId,
                        $children,
                        $frame . '.' . $blockId . '.' . $itemIndex,
                        $blockRuns,
                        $sequence,
                        $unknownFuture,
                        $knownPrompts,
                        $cursor,
                        $current
                    );
                }
                continue;
            }
            if ($type === 'if') {
                $output = is_array($run) && is_array($run['output'] ?? null) ? $run['output'] : [];
                $decision = array_key_exists('decision', $output) ? $output['decision'] : null;
                $status = is_array($run) ? (string) $run['status'] : ($isCurrent ? 'current' : 'pending');
                $sequence[] = [
                    'blockId' => $blockId,
                    'type' => $type,
                    'label' => $label,
                    'status' => $status,
                    'iteration' => $iteration,
                    'known' => is_bool($decision),
                    'frame' => $frame,
                    'decision' => $decision,
                ];
                $then = isset($block['then']) && is_array($block['then']) ? $block['then'] : [];
                $else = isset($block['else']) && is_array($block['else']) ? $block['else'] : [];
                if ($decision === true) {
                    $this->appendProgressBlocks($runId, $then, $frame . '.' . $blockId . '.then', $blockRuns, $sequence, $unknownFuture, $knownPrompts, $cursor, $current);
                    $this->appendSkippedBlocks($else, $frame . '.' . $blockId . '.else', $sequence, $iteration);
                } elseif ($decision === false) {
                    $this->appendSkippedBlocks($then, $frame . '.' . $blockId . '.then', $sequence, $iteration);
                    $this->appendProgressBlocks($runId, $else, $frame . '.' . $blockId . '.else', $blockRuns, $sequence, $unknownFuture, $knownPrompts, $cursor, $current);
                } else {
                    $unknownFuture = true;
                    $this->appendProgressBlocks($runId, $then, $frame . '.' . $blockId . '.then', $blockRuns, $sequence, $unknownFuture, $knownPrompts, $cursor, $current);
                    $this->appendProgressBlocks($runId, $else, $frame . '.' . $blockId . '.else', $blockRuns, $sequence, $unknownFuture, $knownPrompts, $cursor, $current);
                }
                continue;
            }
            if ($type === 'prompt') {
                $knownPrompts++;
            }
            $status = is_array($run) ? (string) $run['status'] : ($isCurrent ? 'current' : 'pending');
            if ($status === 'waiting') {
                $status = 'waiting';
            } elseif ($isCurrent && !in_array($status, ['succeeded', 'skipped', 'failed', 'cancelled'], true)) {
                $status = $status === 'pending' ? 'current' : $status;
            }
            $item = [
                'blockId' => $blockId,
                'type' => $type,
                'label' => $label,
                'status' => $status,
                'iteration' => $iteration,
                'known' => true,
                'frame' => $frame,
            ];
            $output = is_array($run) && is_array($run['output'] ?? null) ? $run['output'] : [];
            if ($status === 'skipped' && isset($output['reason']) && is_string($output['reason'])) {
                $item['reason'] = $output['reason'];
            }
            $sequence[] = $item;
        }
    }

    /**
     * @param list<mixed> $blocks
     * @param list<array<string, mixed>> $sequence
     */
    private function appendSkippedBlocks(array $blocks, string $frame, array &$sequence, ?int $iteration): void
    {
        foreach ($blocks as $block) {
            if (!is_array($block)) {
                continue;
            }
            $sequence[] = [
                'blockId' => (string) ($block['id'] ?? ''),
                'type' => (string) ($block['type'] ?? ''),
                'label' => (string) ($block['label'] ?? ($block['id'] ?? '')),
                'status' => 'skipped',
                'reason' => 'branch_not_taken',
                'iteration' => $iteration ?? $this->iterationFromFrame($frame),
                'known' => true,
                'frame' => $frame,
            ];
            if (($block['type'] ?? '') === 'for_each') {
                $this->appendSkippedBlocks(isset($block['blocks']) && is_array($block['blocks']) ? $block['blocks'] : [], $frame, $sequence, $iteration);
            }
            if (($block['type'] ?? '') === 'if') {
                $this->appendSkippedBlocks(isset($block['then']) && is_array($block['then']) ? $block['then'] : [], $frame, $sequence, $iteration);
                $this->appendSkippedBlocks(isset($block['else']) && is_array($block['else']) ? $block['else'] : [], $frame, $sequence, $iteration);
            }
        }
    }

    /**
     * @param array<string, mixed> $row
     * @param array<string, mixed> $cursor
     * @return array<string, mixed>
     */
    private function progressProjection(array $row, array $cursor): array
    {
        $program = $this->decode((string) $row['program_json']);
        $blocks = isset($program['blocks']) && is_array($program['blocks']) ? $program['blocks'] : [];
        $index = (int) ($cursor['index'] ?? 0);
        $current = $this->currentBlock(['id' => $row['id'], 'program_json' => $row['program_json']], $cursor);
        if ($current === []) {
            $current = is_array($blocks[$index] ?? null) ? $blocks[$index] : null;
        }
        $waiting = is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : null;
        $knownPrompts = 0;
        $unknownFuture = false;
        $sequence = [];
        $blockRuns = [];
        foreach ($this->publicBlockRuns((string) $row['id']) as $blockRun) {
            $blockRuns[(string) $blockRun['executionKey']] = $blockRun;
        }
        $this->appendProgressBlocks(
            (string) $row['id'],
            $blocks,
            self::FRAME,
            $blockRuns,
            $sequence,
            $unknownFuture,
            $knownPrompts,
            $cursor,
            $current
        );
        $completedPrompts = 0;
        $waitingPrompts = 0;
        foreach ($sequence as $item) {
            if (($item['type'] ?? '') !== 'prompt') {
                continue;
            }
            if (in_array($item['status'], ['succeeded'], true)) {
                $completedPrompts++;
            } elseif (in_array($item['status'], ['waiting', 'queued', 'running', 'current'], true)) {
                $waitingPrompts++;
            }
        }
        $future = [];
        $seenCurrent = false;
        foreach ($sequence as $item) {
            if (($item['status'] ?? '') === 'current' || ($item['status'] ?? '') === 'waiting' || ($item['status'] ?? '') === 'running') {
                $seenCurrent = true;
                continue;
            }
            if ($seenCurrent && ($item['type'] ?? '') === 'prompt' && in_array($item['status'] ?? '', ['pending', 'queued', 'waiting_dynamic'], true)) {
                $future[] = $item;
            }
        }
        $defaults = $this->decode((string) $row['model_defaults']);
        $currentMode = (string) ($defaults['mode'] ?? 'agent');
        $currentModel = (string) ($defaults['modelId'] ?? '');
        if (is_array($current) && ($current['type'] ?? '') === 'prompt') {
            if (isset($current['nativeMode']) && is_string($current['nativeMode']) && $current['nativeMode'] !== '' && $current['nativeMode'] !== 'inherit') {
                $currentMode = $current['nativeMode'];
            }
            if (isset($current['model']) && is_string($current['model']) && $current['model'] !== '' && $current['model'] !== 'inherit') {
                $currentModel = $current['model'];
            }
        }
        $activeTurn = null;
        if (is_string($row['active_turn_id'] ?? null) && $row['active_turn_id'] !== '') {
            $turn = $this->pdo->prepare('SELECT mode, model_id, status, started_at FROM turns WHERE id = :id');
            $turn->execute(['id' => $row['active_turn_id']]);
            $turnRow = $turn->fetch();
            if (is_array($turnRow)) {
                $activeTurn = $turnRow;
                $currentMode = (string) $turnRow['mode'];
                $currentModel = (string) $turnRow['model_id'];
            }
        }
        $held = $this->pdo->prepare(
            "SELECT m.content, m.sequence, t.id, t.status
             FROM turns t
             JOIN messages m ON m.id = t.message_id
             LEFT JOIN commands c ON c.turn_id = t.id
             WHERE t.session_id = :session_id AND t.run_id IS NULL AND t.status = 'queued' AND c.id IS NULL
             ORDER BY m.sequence ASC"
        );
        $held->execute(['session_id' => $row['session_id']]);
        $followUps = [];
        foreach ($held->fetchAll() as $heldRow) {
            if (is_array($heldRow)) {
                $followUps[] = [
                    'turnId' => $heldRow['id'],
                    'sequence' => (int) $heldRow['sequence'],
                    'prompt' => $heldRow['content'],
                    'status' => $heldRow['status'],
                ];
            }
        }
        $started = strtotime((string) $row['created_at'] . ' UTC');
        $ended = is_string($row['finished_at'] ?? null) && $row['finished_at'] !== ''
            ? strtotime((string) $row['finished_at'] . ' UTC')
            : time();
        $elapsed = $started === false ? null : max(0, (($ended === false ? time() : $ended) - $started) * 1000);
        $reason = isset($cursor['reason']) && is_string($cursor['reason']) ? $cursor['reason'] : null;
        $iteration = null;
        $iterationKnown = false;
        $stack = isset($cursor['stack']) && is_array($cursor['stack']) ? $cursor['stack'] : [];
        for ($stackIndex = count($stack) - 1; $stackIndex >= 0; $stackIndex--) {
            $entry = $stack[$stackIndex] ?? null;
            if (is_array($entry) && ($entry['kind'] ?? '') === 'for_each') {
                $iteration = (int) ($entry['iteration'] ?? 0);
                $iterationKnown = $iteration > 0;
                break;
            }
        }
        return [
            'currentBlockId' => is_array($current) ? ($current['id'] ?? null) : ($waiting['blockId'] ?? null),
            'currentBlockLabel' => is_array($current) ? (string) ($current['label'] ?? $current['id'] ?? '') : null,
            'currentBlockType' => is_array($current) ? (string) ($current['type'] ?? '') : null,
            'completedPromptCount' => $completedPrompts,
            'waitingPromptCount' => $waitingPrompts,
            'knownPromptCount' => $unknownFuture ? null : $knownPrompts,
            'promptCountKnown' => !$unknownFuture,
            'futureKnownPrompts' => $future,
            'dynamicPlaceholders' => $unknownFuture ? [['label' => 'Later work is unknown until dynamic blocks run', 'known' => false]] : [],
            'iteration' => $iterationKnown ? $iteration : null,
            'iterationKnown' => $iterationKnown,
            'progressPercent' => null,
            'currentMode' => $currentMode,
            'currentModel' => $currentModel,
            'error' => $reason,
            'blockedReason' => $this->blockedReason($row, $cursor, $reason),
            'queuedManualFollowUp' => $followUps,
            'lastActivityAt' => (string) $row['updated_at'],
            'elapsedMs' => $elapsed,
            'sequence' => $sequence,
            'succeededTurns' => (int) (($this->decode((string) $row['counts_json'])['succeededTurns'] ?? 0)),
        ];
    }

    /** @return list<array<string, mixed>> */
    private function publicVariables(string $runId): array
    {
        $statement = $this->pdo->prepare(
            'SELECT frame_scope, name, value_json, revision FROM workflow_variables WHERE run_id = :run_id ORDER BY name ASC'
        );
        $statement->execute(['run_id' => $runId]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $items[] = [
                    'frame' => (string) $row['frame_scope'],
                    'name' => (string) $row['name'],
                    'value' => json_decode((string) $row['value_json'], true),
                    'revision' => (int) $row['revision'],
                ];
            }
        }
        return $items;
    }

    /** @return list<array<string, mixed>> */
    private function publicBlockRuns(string $runId): array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM workflow_block_runs WHERE run_id = :run_id ORDER BY created_at ASC, id ASC'
        );
        $statement->execute(['run_id' => $runId]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $items[] = [
                    'id' => (string) $row['id'],
                    'executionKey' => (string) $row['execution_key'],
                    'blockId' => (string) $row['block_id'],
                    'status' => (string) $row['status'],
                    'turnId' => $row['turn_id'] !== null ? (string) $row['turn_id'] : null,
                    'output' => $this->decodeNullable($row['output_json'] ?? null),
                    'refs' => $this->decodeNullable($row['refs_json'] ?? null),
                    'frame' => $this->decode((string) $row['frame_json']),
                ];
            }
        }
        return $items;
    }

    /** @param array<string, mixed> $row */
    private function publicTurn(array $row): array
    {
        return [
            'id' => $row['id'],
            'sessionId' => $row['session_id'],
            'messageId' => $row['message_id'],
            'status' => $row['status'],
            'mode' => $row['mode'],
            'modelId' => $row['model_id'],
            'modelSpeed' => $row['model_speed'],
            'modelEffort' => $row['model_effort'] ?? null,
            'prompt' => null,
            'resultText' => $row['result_text'],
            'errorSummary' => $row['error_summary'],
            'usage' => null,
            'durationMs' => $row['duration_ms'] !== null ? (int) $row['duration_ms'] : null,
            'startedAt' => $row['started_at'],
            'finishedAt' => $row['finished_at'],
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

    /**
     * @param array<string, mixed> $run
     * @return array{rootId: string, relativePath: string, contentHash: string}|null
     */
    private function frozenPreviewRef(array $run, string $relativePath, string $contentHash, string $rootId): ?array
    {
        foreach ($this->publicBlockRuns((string) $run['id']) as $blockRun) {
            $candidates = [];
            if (is_array($blockRun['refs'] ?? null)) {
                $candidates = $blockRun['refs'];
            } elseif (is_array($blockRun['output']['files'] ?? null)) {
                $candidates = $blockRun['output']['files'];
            }
            foreach ($candidates as $candidate) {
                if (!is_array($candidate)) {
                    continue;
                }
                $path = isset($candidate['relativePath']) && is_string($candidate['relativePath']) ? $candidate['relativePath'] : '';
                $hash = isset($candidate['contentHash']) && is_string($candidate['contentHash']) ? $candidate['contentHash'] : '';
                $candidateRoot = isset($candidate['rootId']) && is_string($candidate['rootId']) ? $candidate['rootId'] : '';
                if ($path !== $relativePath) {
                    continue;
                }
                if ($contentHash !== '' && $hash !== '' && $contentHash !== $hash && str_replace('sha256:', '', $contentHash) !== str_replace('sha256:', '', $hash)) {
                    continue;
                }
                if ($rootId !== '' && $candidateRoot !== '' && $rootId !== $candidateRoot) {
                    continue;
                }
                return [
                    'rootId' => $candidateRoot !== '' ? $candidateRoot : $rootId,
                    'relativePath' => $path,
                    'contentHash' => $hash !== '' ? $hash : $contentHash,
                ];
            }
        }
        $messages = $this->pdo->prepare(
            'SELECT artifact_json FROM turns WHERE session_id = :session_id AND artifact_json IS NOT NULL'
        );
        $messages->execute(['session_id' => $run['session_id']]);
        foreach ($messages->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $artifact = $this->decodeNullable($row['artifact_json'] ?? null);
            if (!is_array($artifact)) {
                continue;
            }
            $path = isset($artifact['relativePath']) && is_string($artifact['relativePath']) ? $artifact['relativePath'] : '';
            if ($path !== $relativePath) {
                continue;
            }
            $hash = isset($artifact['contentHash']) && is_string($artifact['contentHash']) ? $artifact['contentHash'] : $contentHash;
            return [
                'rootId' => isset($artifact['rootId']) && is_string($artifact['rootId']) ? $artifact['rootId'] : $rootId,
                'relativePath' => $path,
                'contentHash' => $hash,
            ];
        }
        return null;
    }

    /** @param array<string, mixed> $sessionRow */
    private function projectNameForSessionRow(array $sessionRow): ?string
    {
        $projectId = $sessionRow['project_id'] ?? null;
        if (!is_string($projectId) || $projectId === '') {
            return null;
        }
        $statement = $this->pdo->prepare('SELECT name FROM projects WHERE id = :id');
        $statement->execute(['id' => $projectId]);
        $name = $statement->fetchColumn();
        return is_string($name) && $name !== '' ? $name : null;
    }

    private function selectedDispatchAlias(?string $workerId, string $sessionId, string $model, string $speed = 'standard', mixed $effort = null): string
    {
        $credentials = new CredentialService($this->pdo, $this->changes);
        $alias = $credentials->selectDispatchAlias($workerId, $model);
        $credentials->assertDispatchAllowed($workerId, $alias, $model, $speed, $effort, $sessionId);
        $credentials->rememberDispatchAlias($sessionId, $alias);
        return $alias;
    }

    private function encode(mixed $value): string
    {
        $encoded = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (!is_string($encoded)) {
            throw new \InvalidArgumentException('invalid_workflow');
        }
        return $encoded;
    }

    /** @return array<string, mixed> */
    private function decode(string $json): array
    {
        $decoded = json_decode($json, true);
        return is_array($decoded) ? $decoded : [];
    }

    private function decodeNullable(mixed $json): mixed
    {
        if (!is_string($json) || $json === '') {
            return null;
        }
        return json_decode($json, true);
    }
}
