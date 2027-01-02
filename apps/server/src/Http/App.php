<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

use Agentator\Server\Auth\AuditLog;
use Agentator\Server\Auth\AuthMiddleware;
use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\IdempotencyStore;
use Agentator\Server\Auth\Origin;
use Agentator\Server\Auth\Password;
use Agentator\Server\Auth\SessionService;
use Agentator\Server\Auth\Throttle;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Attachment\AttachmentPolicy;
use Agentator\Server\Attachment\AttachmentService;
use Agentator\Server\Attachment\StorageLimits;
use Agentator\Server\Attachment\TranscriptionService;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Interaction\InboxService;
use Agentator\Server\Interaction\InteractionService;
use Agentator\Server\Interaction\NotificationService;
use Agentator\Server\Interaction\PlanPreviewService;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Queue\RecoveryService;
use Agentator\Server\Session\CapabilityCatalogue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use Agentator\Server\Push\PushService;
use Agentator\Server\Storage\PrivateStorage;
use Agentator\Server\Workflow\WorkflowInvalidException;
use Agentator\Server\Workflow\WorkflowRunService;
use Agentator\Server\Workflow\WorkflowService;
use Agentator\Server\Workspace\InventoryService;
use Agentator\Server\Workspace\ProjectService;
use Agentator\Server\Workspace\WorkspaceCommand;
use Agentator\Server\Http\DiagnosticsService;

final class App
{
    private string $storagePath;

    public function __construct(private Config $config, private string $migrationsDir)
    {
        $this->storagePath = $this->config->storagePath(dirname($this->migrationsDir)) ?? '';
    }

    /**
     * @param array<string, string> $headers
     * @param array<string, mixed> $server
     */
    public function handle(string $method, string $path, array $headers = [], ?string $rawBody = null, array $server = []): ApiResult
    {
        $requestId = RequestId::create();
        $method = strtoupper($method);

        $contentType = Headers::get($headers, 'Content-Type');
        $isMultipart = is_string($contentType) && str_starts_with(strtolower($contentType), 'multipart/form-data');
        $upload = null;
        if ($isMultipart) {
            $body = '';
            $parsed = [];
            $upload = $this->readMultipart($server);
            if ($upload === null) {
                return Envelope::failure('invalid', 'Multipart upload is invalid', false, $requestId);
            }
            $body = $upload['bytes'] . "\n" . $upload['sessionId'] . "\n" . $upload['name'];
        } else {
            try {
                $body = $rawBody ?? BodyReader::read($this->config->jsonBodyMaxBytes());
            } catch (\LengthException) {
                return Envelope::failure('invalid', 'JSON body exceeds the configured cap', false, $requestId);
            }

            if (strlen($body) > $this->config->jsonBodyMaxBytes()) {
                return Envelope::failure('invalid', 'JSON body exceeds the configured cap', false, $requestId);
            }

            $parsed = [];
            if ($body !== '') {
                if (!JsonBody::isJsonContentType($contentType)) {
                    return Envelope::failure('invalid', 'JSON requests require Content-Type application/json', false, $requestId);
                }
                $parsed = JsonBody::parse($body);
                if ($parsed === null) {
                    return Envelope::failure('invalid', 'JSON body is invalid', false, $requestId);
                }
            }
        }

        if ($this->isMutation($method) && Idempotency::keyFromHeaders($headers) === null) {
            return Envelope::failure('invalid', 'Mutations require an Idempotency-Key header', false, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/health') {
            return $this->health($requestId);
        }

        if (!$this->config->isValid()) {
            return Envelope::failure('temporary', 'Server configuration is invalid', true, $requestId);
        }

        $publicRoot = dirname($this->migrationsDir) . '/public';
        if (!PrivateStorage::ensure($this->storagePath, $publicRoot)) {
            return Envelope::failure('temporary', 'Private storage is unavailable', true, $requestId);
        }

        try {
            $pdo = Database::connect($this->config);
        } catch (\Throwable) {
            return Envelope::failure('temporary', 'Database is unavailable', true, $requestId);
        }

        try {
            $migrator = $this->ensureSchema($pdo);
        } catch (\Throwable) {
            return Envelope::failure('temporary', 'Database schema is unavailable', true, $requestId);
        }

        $sessions = new SessionService($pdo, $this->config);
        $sessions->rotateIfPasswordChanged();
        $workers = new WorkerAuth($pdo);
        $auth = new AuthMiddleware($sessions, $workers);
        $audit = new AuditLog($pdo);
        $idempotency = new IdempotencyStore($pdo);
        $throttle = new Throttle($pdo);

        $idempotencyKey = Idempotency::keyFromHeaders($headers);
        $bodyHash = hash('sha256', $body);
        $query = $this->queryFromServer($server);
        $changes = new ChangeLog($pdo);
        $queue = new CommandQueue($pdo, $changes);
        $inventory = new InventoryService($pdo, $changes);
        $projects = new ProjectService($pdo, $changes, $inventory);
        $conversations = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
        $turns = new TurnService($pdo, $changes);
        $recovery = new RecoveryService($pdo, $changes, $queue, $turns);
        $capabilities = new CapabilityCatalogue($pdo, $changes);
        $credentials = new CredentialService($pdo, $changes);
        $interactions = new InteractionService($pdo, $changes);
        $previews = new PlanPreviewService($pdo, $changes);
        $notifications = new NotificationService($pdo, $changes);
        $push = new PushService($pdo, $changes, $this->config);
        $inbox = new InboxService($pdo, $workers);
        $workflows = new WorkflowService($pdo, $changes);
        $runs = new WorkflowRunService($pdo, $changes, $turns, $notifications);
        $limits = new StorageLimits($pdo, $changes);
        $attachments = new AttachmentService($pdo, $changes, $this->storagePath);
        $transcriptions = new TranscriptionService($pdo, $changes, $attachments);
        $primary = $workers->primaryWorker();
        $workerId = is_array($primary) && isset($primary['id']) ? (string) $primary['id'] : null;
        $workflows->setCatalogue($capabilities->current($workerId));

        if ($path === '/api/v1/auth/login' && $method === 'POST') {
            if ($body === '' || !JsonBody::isJsonContentType(Headers::get($headers, 'Content-Type'))) {
                return Envelope::failure('invalid', 'Login requires a JSON body', false, $requestId);
            }
            return $this->login($requestId, $headers, $parsed, $server, $sessions, $throttle, $audit);
        }

        if (str_starts_with($path, '/api/v1/worker/')) {
            $worker = $auth->worker($headers);
            if ($worker === null) {
                $audit->record('worker_auth', 'worker', 'denied', null, null, ['path' => $path]);
                return Envelope::failure('auth', 'Worker authentication failed', false, $requestId);
            }
            if ($this->isMutation($method) && $idempotencyKey !== null) {
                $scope = 'worker ' . $method . ' ' . $path . ' ' . $worker['id'];
                $replay = $idempotency->replay($scope, $idempotencyKey, $bodyHash, $requestId);
                if ($replay !== null) {
                    return $replay;
                }
            }
            $result = $this->workerRoute($method, $path, $requestId, $parsed, $query, $worker, $workers, $queue, $inventory, $changes, $audit, $turns, $capabilities, $credentials, $interactions, $previews, $runs, $recovery, $push, $attachments, $transcriptions);
            if ($this->isMutation($method) && $idempotencyKey !== null && $result->status < 500) {
                $idempotency->remember('worker ' . $method . ' ' . $path . ' ' . $worker['id'], $idempotencyKey, $bodyHash, $result);
            }
            return $result;
        }

        if (str_starts_with($path, '/api/v1/')) {
            if ($auth->hasWorkerCredentials($headers)) {
                return Envelope::failure('auth', 'Browser authentication failed', false, $requestId);
            }
            $session = $auth->browserSession($headers);
            if ($session === null) {
                if ($method === 'POST' && $path === '/api/v1/auth/logout') {
                    $secure = Cookies::useSecureFlag($this->config, $server);
                    return new ApiResult(
                        Envelope::success(['authenticated' => false], $requestId),
                        200,
                        $requestId,
                        [Cookies::clear($secure)],
                    );
                }
                return Envelope::failure('auth', 'Browser authentication failed', false, $requestId);
            }
            if ($this->isMutation($method)) {
                if (!Origin::allowed($this->config, $headers)) {
                    return Envelope::failure('forbidden', 'Origin is not allowed', false, $requestId);
                }
                if (!$sessions->csrfMatches($session, Headers::get($headers, Csrf::HEADER))) {
                    return Envelope::failure('forbidden', 'CSRF token is invalid', false, $requestId);
                }
                $scope = $method . ' ' . $path . ' ' . $session['id'];
                if ($idempotencyKey !== null) {
                    $replay = $idempotency->replay($scope, $idempotencyKey, $bodyHash, $requestId);
                    if ($replay !== null) {
                        return $replay;
                    }
                }
            }

            $result = $this->browserRoute($method, $path, $requestId, $parsed, $query, $session, $sessions, $workers, $queue, $inventory, $projects, $conversations, $changes, $audit, $turns, $capabilities, $credentials, $interactions, $notifications, $inbox, $workflows, $runs, $recovery, $push, $server, $attachments, $transcriptions, $limits, $upload, $pdo, $migrator);
            if ($this->isMutation($method) && $idempotencyKey !== null && $result->status < 500) {
                $idempotency->remember($method . ' ' . $path . ' ' . $session['id'], $idempotencyKey, $bodyHash, $result);
            }
            return $result;
        }

        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /**
     * @param array<string, string> $headers
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $server
     */
    private function login(
        string $requestId,
        array $headers,
        array $parsed,
        array $server,
        SessionService $sessions,
        Throttle $throttle,
        AuditLog $audit,
    ): ApiResult {
        if (!Origin::allowed($this->config, $headers)) {
            return Envelope::failure('forbidden', 'Origin is not allowed', false, $requestId);
        }

        $source = $this->sourceKey($server);
        if ($throttle->blocked($source)) {
            $audit->record('login', 'anonymous', 'throttled', null, null, ['source' => $source]);
            return new ApiResult(
                Envelope::error('throttle', 'Login failed', true, $requestId),
                429,
                $requestId,
                [],
                ['Retry-After' => (string) Throttle::WINDOW_SECONDS],
            );
        }

        $password = isset($parsed['password']) && is_string($parsed['password']) ? $parsed['password'] : '';
        $hash = $this->config->get('APP_PASSWORD_HASH');
        if (!Password::isSupportedHash($hash) || !Password::verify($password, $hash)) {
            $throttle->hit($source);
            $audit->record('login', 'anonymous', 'denied');
            return Envelope::failure('auth', 'Login failed', false, $requestId);
        }

        if (Password::isSupportedHash($hash) && password_needs_rehash((string) $hash, PASSWORD_DEFAULT)) {
            $audit->record('password_rehash_needed', 'owner', 'notice');
        }

        $alias = isset($parsed['deviceAlias']) && is_string($parsed['deviceAlias']) && trim($parsed['deviceAlias']) !== ''
            ? substr(preg_replace('/[\x00-\x1F\x7F]/', '', trim($parsed['deviceAlias'])) ?? 'Browser', 0, 191)
            : $this->defaultAlias($headers);
        $created = $sessions->create($alias, $this->userAgent($headers), $this->sourceIp($server));
        $throttle->clear($source);
        $audit->record('login', 'owner', 'ok', 'auth_session', (string) $created['session']['id'], [
            'deviceAlias' => $alias,
        ]);

        $secure = Cookies::useSecureFlag($this->config, $server);
        return new ApiResult(
            Envelope::success([
                'authenticated' => true,
                'csrfToken' => $created['csrf'],
                'session' => $created['session'],
                'expiresAt' => $created['session']['expiresAt'],
            ], $requestId),
            200,
            $requestId,
            [Cookies::session($created['token'], $created['expiresAt'], $secure)],
        );
    }

    /**
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $query
     * @param array<string, mixed> $worker
     */
    private function workerRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        array $query,
        array $worker,
        WorkerAuth $workers,
        CommandQueue $queue,
        InventoryService $inventory,
        ChangeLog $changes,
        AuditLog $audit,
        TurnService $turns,
        CapabilityCatalogue $capabilities,
        CredentialService $credentials,
        InteractionService $interactions,
        PlanPreviewService $previews,
        WorkflowRunService $runs,
        RecoveryService $recovery,
        PushService $push,
        AttachmentService $attachments,
        TranscriptionService $transcriptions,
    ): ApiResult {
        $workerId = (string) $worker['id'];
        $queue->ensureWorkspace($workerId);
        $runs->tickDue();
        $pushProcessed = $push->tick(8);

        if ($method === 'GET' && $path === '/api/v1/worker/session') {
            return new ApiResult(
                Envelope::success($workers->publicWorker($worker), $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/worker/heartbeat') {
            $fresh = $workers->heartbeat($worker, $parsed, $changes);
            $public = $workers->publicWorker($fresh);
            $public['nextPollIntervalMs'] = 2500;
            $public['budget'] = $credentials->publicBudget();
            $public['credentialPolicy'] = $credentials->policySnapshot($workerId);
            $public['pendingCredentialRequests'] = $credentials->pendingManageRequests($workerId);
            $public['credentialHealth'] = $credentials->healthSummary($workerId);
            $public['pushProcessed'] = $pushProcessed;
            return new ApiResult(Envelope::success($public, $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/push-tick') {
            $processed = $pushProcessed;
            return new ApiResult(
                Envelope::success([
                    'processed' => $processed,
                    'phoneDeliveryClaimed' => false,
                    'schemaVersion' => 1,
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/worker/credential-status') {
            try {
                $published = $credentials->publishStatus($workerId, $parsed);
            } catch (\InvalidArgumentException $error) {
                $audit->record('credential_status', 'worker', 'denied', 'worker', $workerId, ['reason' => $error->getMessage()]);
                $message = $error->getMessage() === 'secret_payload'
                    ? 'Credential status cannot include a secret'
                    : 'Credential status is invalid';
                return Envelope::failure('invalid', $message, false, $requestId, ['reason' => $error->getMessage()]);
            }
            $runs->tickDue();
            return new ApiResult(Envelope::success($published, $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/credential-manage-ack') {
            $ids = isset($parsed['ids']) && is_array($parsed['ids']) ? $parsed['ids'] : [];
            $acked = $credentials->ackManageRequests($workerId, $ids);
            return new ApiResult(Envelope::success(['acked' => $acked], $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/capabilities') {
            try {
                $published = $capabilities->publish($workerId, $parsed);
            } catch (\InvalidArgumentException $error) {
                $audit->record('capabilities', 'worker', 'denied', 'worker', $workerId, ['reason' => $error->getMessage()]);
                return Envelope::failure('invalid', 'Capability snapshot is invalid', false, $requestId);
            }
            return new ApiResult(Envelope::success($published, $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/inventory') {
            $folders = isset($parsed['folders']) && is_array($parsed['folders']) ? $parsed['folders'] : null;
            if ($folders === null) {
                return Envelope::failure('invalid', 'Inventory folders are required', false, $requestId);
            }
            try {
                $published = $inventory->publish($workerId, $folders);
            } catch (\InvalidArgumentException $error) {
                $code = $error->getMessage() === 'oversized_inventory' ? 'invalid' : 'invalid';
                $message = $error->getMessage() === 'oversized_inventory'
                    ? 'Inventory payload is too large'
                    : 'Inventory payload is invalid';
                $audit->record('inventory', 'worker', 'denied', 'worker', $workerId, ['reason' => $error->getMessage()]);
                return Envelope::failure($code, $message, false, $requestId);
            }
            return new ApiResult(Envelope::success($published, $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/claim') {
            $limit = isset($parsed['limit']) ? (int) $parsed['limit'] : 1;
            if (isset($parsed['epoch']) && (int) $parsed['epoch'] !== (int) $worker['epoch']) {
                return Envelope::failure('conflict', 'Worker epoch is stale', false, $requestId);
            }
            if ($workers->reachability($worker) !== 'online') {
                return Envelope::failure('conflict', 'Worker is not online', true, $requestId);
            }
            $limit = $credentials->remainingParallelSlots($workerId, $limit);
            $claimed = $limit < 1 ? [] : $queue->claim($workerId, (int) $worker['epoch'], $limit);
            return new ApiResult(
                Envelope::success([
                    'commands' => $claimed,
                    'nextPollIntervalMs' => $claimed === [] ? 5000 : 2500,
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/worker/leases/renew') {
            $commandId = isset($parsed['commandId']) && is_string($parsed['commandId']) ? $parsed['commandId'] : '';
            $fence = isset($parsed['fencingGeneration']) ? (int) $parsed['fencingGeneration'] : 0;
            if ($commandId === '' || $fence < 1) {
                return Envelope::failure('invalid', 'Lease renewal requires commandId and fencingGeneration', false, $requestId);
            }
            $ok = $queue->renew($workerId, $commandId, $fence);
            if (!$ok) {
                return Envelope::failure('conflict', 'Lease fence is stale', false, $requestId);
            }
            return new ApiResult(Envelope::success(['renewed' => true], $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/worker/control') {
            $cursor = isset($query['cursor']) ? (int) $query['cursor'] : 0;
            $messages = $turns->controlSince($workerId, $cursor);
            $seen = [];
            foreach ($messages as $message) {
                $interactionId = is_array($message['payload'] ?? null) ? (string) ($message['payload']['interactionId'] ?? '') : '';
                if ($interactionId !== '') {
                    $seen[$interactionId] = true;
                }
            }
            foreach ($interactions->unackedAnswerControls($workerId) as $replay) {
                $interactionId = (string) ($replay['payload']['interactionId'] ?? '');
                if ($interactionId === '' || isset($seen[$interactionId])) {
                    continue;
                }
                $messages[] = $replay;
            }
            $interactions->markDeliveringForControl($workerId, $messages);
            $nextCursor = $cursor;
            foreach ($messages as $message) {
                $nextCursor = max($nextCursor, (int) ($message['cursor'] ?? $nextCursor));
            }
            return new ApiResult(
                Envelope::success([
                    'messages' => $messages,
                    'nextCursor' => $nextCursor,
                    'nextPollIntervalMs' => 2500,
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/worker/events') {
            $events = isset($parsed['events']) && is_array($parsed['events']) ? $parsed['events'] : [];
            $epoch = isset($parsed['epoch']) ? (int) $parsed['epoch'] : (int) $worker['epoch'];
            $results = [];
            foreach ($events as $event) {
                if (!is_array($event)) {
                    $results[] = ['accepted' => false, 'duplicate' => false, 'reason' => 'invalid_event'];
                    continue;
                }
                $accepted = $interactions->isInteractionEvent($event)
                    ? $interactions->acceptWorkerEvent($workerId, $epoch, $event)
                    : ($interactions->isLockEvent($event)
                        ? $interactions->acceptLockEvent($workerId, $epoch, $event)
                        : $queue->acceptEvent($workerId, $epoch, $event));
                if (($accepted['accepted'] ?? false) === true && ($accepted['duplicate'] ?? false) === false && !$interactions->isInteractionEvent($event) && !$interactions->isLockEvent($event)) {
                    $turns->applyAcceptedEvent((string) ($event['commandId'] ?? ''), $event);
                    $runs->applyTurnResult((string) ($event['commandId'] ?? ''));
                    $runs->applyDiscoverResult((string) ($event['commandId'] ?? ''));
                    $runs->applyPreviewResult((string) ($event['commandId'] ?? ''));
                    if (in_array((string) ($event['status'] ?? ''), ['cancelled', 'failed', 'rejected'], true)) {
                        $commandId = (string) ($event['commandId'] ?? '');
                        $command = $queue->find($commandId);
                        if (is_array($command) && is_string($command['turn_id'] ?? null)) {
                            if ((string) ($event['status'] ?? '') === 'cancelled') {
                                $interactions->cancelOpenForTurn((string) $command['turn_id']);
                            } else {
                                $interactions->staleOpenForTurn((string) $command['turn_id']);
                            }
                        }
                    }
                }
                if (($accepted['reason'] ?? '') === 'stale_epoch' || ($accepted['reason'] ?? '') === 'stale_fence') {
                    $audit->record('worker_event', 'worker', 'rejected', 'command', (string) ($event['commandId'] ?? ''), [
                        'reason' => $accepted['reason'],
                    ]);
                }
                $results[] = $accepted;
            }
            $runs->tickDue();
            return new ApiResult(Envelope::success(['results' => $results], $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/artifacts') {
            try {
                if (isset($parsed['attachmentId']) && is_string($parsed['attachmentId']) && $parsed['attachmentId'] !== '') {
                    return new ApiResult(Envelope::success($attachments->storePreview($workerId, $parsed), $requestId), 200, $requestId);
                }
                $epoch = isset($parsed['epoch']) ? (int) $parsed['epoch'] : (int) $worker['epoch'];
                $accepted = $previews->accept($workerId, $epoch, $parsed);
                return new ApiResult(Envelope::success($accepted, $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                return Envelope::failure('invalid', 'Plan preview is invalid', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Plan review request not found', false, $requestId);
                }
                return Envelope::failure('conflict', 'Plan preview is stale', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            }
        }

        if ($method === 'POST' && $path === '/api/v1/worker/reconcile') {
            $receipts = isset($parsed['receipts']) && is_array($parsed['receipts']) ? $parsed['receipts'] : [];
            $epoch = isset($parsed['epoch']) ? (int) $parsed['epoch'] : (int) $worker['epoch'];
            $resolved = $recovery->applyWorkerReconcile($workerId, $epoch, $receipts);
            foreach ($receipts as $receipt) {
                if (!is_array($receipt) || !isset($receipt['event']) || !is_array($receipt['event'])) {
                    continue;
                }
                $commandId = isset($receipt['commandId']) && is_string($receipt['commandId']) ? $receipt['commandId'] : '';
                if ($commandId !== '') {
                    $turns->applyAcceptedEvent($commandId, $receipt['event']);
                    $runs->applyTurnResult($commandId);
                    $runs->applyDiscoverResult($commandId);
                    $runs->applyPreviewResult($commandId);
                }
            }
            $runs->tickDue();
            return new ApiResult(
                Envelope::success(['resolved' => $resolved], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'GET' && preg_match('#^/api/v1/worker/attachments/([0-9a-f-]{36})$#', $path, $matches) === 1) {
            if (!$attachments->workerMayDownload($workerId, $matches[1])) {
                return Envelope::failure('missing', 'Attachment not found', false, $requestId);
            }
            try {
                $file = $attachments->download($matches[1]);
            } catch (\InvalidArgumentException) {
                return Envelope::failure('missing', 'Attachment not found', false, $requestId);
            } catch (\RuntimeException) {
                return Envelope::failure('conflict', 'Attachment hash mismatch', false, $requestId);
            }
            return new ApiResult(
                Envelope::success(['id' => $matches[1], 'byteSize' => strlen($file['bytes'])], $requestId),
                200,
                $requestId,
                [],
                [
                    'Content-Type' => 'application/octet-stream',
                    'Content-Disposition' => AttachmentPolicy::contentDisposition($file['name']),
                    'X-Content-SHA256' => hash('sha256', $file['bytes']),
                    'X-Content-Size' => (string) strlen($file['bytes']),
                ],
                $file['bytes'],
            );
        }

        if ($method === 'POST' && $path === '/api/v1/worker/attachment-list') {
            try {
                $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
                $files = isset($parsed['files']) && is_array($parsed['files']) ? $parsed['files'] : [];
                return new ApiResult(Envelope::success($attachments->storeListing($workerId, $sessionId, $files), $requestId), 200, $requestId);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'forbidden') {
                    return Envelope::failure('forbidden', 'Session is outside this worker', false, $requestId);
                }
                throw $error;
            }
        }

        if ($method === 'POST' && $path === '/api/v1/worker/transcriptions/claim') {
            $claimed = $transcriptions->claim($workerId);
            return new ApiResult(Envelope::success(['job' => $claimed], $requestId), 200, $requestId);
        }

        if ($method === 'POST' && preg_match('#^/api/v1/worker/transcriptions/([0-9a-f-]{36})/(complete|fail|running)$#', $path, $matches) === 1) {
            try {
                $updated = $matches[2] === 'complete'
                    ? $transcriptions->complete($workerId, $matches[1], $parsed)
                    : ($matches[2] === 'running'
                        ? $transcriptions->markRunning($workerId, $matches[1])
                        : $transcriptions->fail($workerId, $matches[1], isset($parsed['reason']) && is_string($parsed['reason']) ? $parsed['reason'] : 'transcription_failed'));
                return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Transcription job not found', false, $requestId);
                }
                return Envelope::failure('invalid', 'Transcription result is invalid', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            }
        }

        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /**
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $query
     * @param array<string, mixed> $session
     * @param array<string, mixed> $server
     */
    private function browserRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        array $query,
        array $session,
        SessionService $sessions,
        WorkerAuth $workers,
        CommandQueue $queue,
        InventoryService $inventory,
        ProjectService $projects,
        ConversationService $conversations,
        ChangeLog $changes,
        AuditLog $audit,
        TurnService $turns,
        CapabilityCatalogue $capabilities,
        CredentialService $credentials,
        InteractionService $interactions,
        NotificationService $notifications,
        InboxService $inbox,
        WorkflowService $workflows,
        WorkflowRunService $runs,
        RecoveryService $recovery,
        PushService $push,
        array $server,
        AttachmentService $attachments,
        TranscriptionService $transcriptions,
        StorageLimits $limits,
        ?array $upload,
        \PDO $pdo,
        Migrator $migrator,
    ): ApiResult {
        if ($method === 'GET' && $path === '/api/v1/auth/session') {
            $csrf = $sessions->csrfToken($session);
            return new ApiResult(
                Envelope::success([
                    'authenticated' => true,
                    'csrfToken' => $csrf,
                    'session' => $sessions->publicSession($session),
                    'expiresAt' => $sessions->publicSession($session)['expiresAt'],
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'GET' && $path === '/api/v1/auth/devices') {
            return new ApiResult(
                Envelope::success([
                    'devices' => $sessions->listActive((string) $session['id']),
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'GET' && $path === '/api/v1/diagnostics') {
            $diagnostics = new DiagnosticsService(
                $this->config,
                $pdo,
                $migrator,
                $workers,
                $inventory,
                $capabilities,
                $credentials,
                $push,
            );
            return new ApiResult(
                Envelope::success($diagnostics->snapshot($server), $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/auth/logout') {
            $sessions->revokeCurrent($session);
            $push->revokeForAuthSession((string) $session['id']);
            $audit->record('logout', 'owner', 'ok', 'auth_session', (string) $session['id']);
            $secure = Cookies::useSecureFlag($this->config, $server);
            return new ApiResult(
                Envelope::success(['authenticated' => false], $requestId),
                200,
                $requestId,
                [Cookies::clear($secure)],
            );
        }

        if ($method === 'POST' && $path === '/api/v1/auth/revoke') {
            $all = ($parsed['all'] ?? false) === true;
            if ($all) {
                $count = $sessions->revokeAll();
                $push->revokeAll();
                $audit->record('revoke_all', 'owner', 'ok', 'auth_session', (string) $session['id'], ['count' => $count]);
                $secure = Cookies::useSecureFlag($this->config, $server);
                return new ApiResult(
                    Envelope::success(['revoked' => 'all', 'count' => $count], $requestId),
                    200,
                    $requestId,
                    [Cookies::clear($secure)],
                );
            }
            $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
            if ($sessionId === '') {
                return Envelope::failure('invalid', 'sessionId or all is required', false, $requestId);
            }
            $ok = $sessions->revokeId($sessionId);
            if ($ok) {
                $push->revokeForAuthSession($sessionId);
            }
            $audit->record('revoke_device', 'owner', $ok ? 'ok' : 'missing', 'auth_session', $sessionId);
            $cookies = [];
            if ($sessionId === $session['id']) {
                $cookies[] = Cookies::clear(Cookies::useSecureFlag($this->config, $server));
            }
            return new ApiResult(
                Envelope::success(['revoked' => $sessionId, 'ok' => $ok], $requestId),
                200,
                $requestId,
                $cookies,
            );
        }

        if ($method === 'GET' && $path === '/api/v1/capabilities') {
            $worker = $workers->primaryWorker();
            $catalogue = $capabilities->current($worker === null ? null : (string) $worker['id']);
            return new ApiResult(Envelope::success($catalogue, $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/credentials') {
            $worker = $workers->primaryWorker();
            return new ApiResult(
                Envelope::success($credentials->publicList($worker === null ? null : (string) $worker['id'], $query), $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/credentials/manage-request') {
            try {
                $worker = $workers->primaryWorker();
                $queued = $credentials->queueManageRequest($worker === null ? null : (string) $worker['id'], $parsed);
                $audit->record('credential_manage', 'owner', 'ok', 'credential_manage', (string) $queued['id'], [
                    'alias' => $queued['alias'],
                    'action' => $queued['action'],
                ]);
                return new ApiResult(Envelope::success($queued, $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Worker is unavailable', false, $requestId);
                }
                return Envelope::failure('invalid', 'Credential manage request is invalid', false, $requestId, ['reason' => $error->getMessage()]);
            }
        }

        if ($method === 'PATCH' && $path === '/api/v1/credentials/budget') {
            try {
                $updated = $credentials->patchBudget($parsed);
                $audit->record('budget_patch', 'owner', 'ok', 'budget', 'owner');
                return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'conflict') {
                    return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                }
                throw $error;
            } catch (\InvalidArgumentException $error) {
                return Envelope::failure('invalid', 'Budget update is invalid', false, $requestId, ['reason' => $error->getMessage()]);
            }
        }

        if ($method === 'PATCH' && preg_match('#^/api/v1/credentials/([0-9a-f-]{36})/policy$#', $path, $matches) === 1) {
            try {
                $updated = $credentials->patchPolicy($matches[1], $parsed);
                $audit->record('credential_policy', 'owner', 'ok', 'credential', $matches[1]);
                return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'conflict') {
                    return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                }
                throw $error;
            } catch (\InvalidArgumentException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Credential profile not found', false, $requestId);
                }
                return Envelope::failure('invalid', 'Credential policy is invalid', false, $requestId, ['reason' => $error->getMessage()]);
            }
        }

        if ($method === 'GET' && $path === '/api/v1/workspace') {
            $worker = $workers->primaryWorker();
            if ($worker === null) {
                return new ApiResult(
                    Envelope::success([
                        'worker' => null,
                        'workspace' => null,
                        'commands' => [],
                    ], $requestId),
                    200,
                    $requestId,
                );
            }
            $workerId = (string) $worker['id'];
            $queue->ensureWorkspace($workerId);
            $queue->expireLeases();
            return new ApiResult(
                Envelope::success([
                    'worker' => $workers->publicWorker($worker),
                    'workspace' => $inventory->workspaceSummary($workerId),
                    'commands' => $queue->recent($workerId),
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'GET' && $path === '/api/v1/workspace/folders') {
            $worker = $workers->primaryWorker();
            $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : null;
            $limit = isset($query['limit']) ? (int) $query['limit'] : 50;
            $folders = $worker === null ? [] : $inventory->folders((string) $worker['id'], $after, $limit);
            $next = count($folders) === max(1, min(100, $limit))
                ? (string) ($folders[count($folders) - 1]['relativePath'] ?? '')
                : null;
            return new ApiResult(
                Envelope::success([
                    'items' => $folders,
                    'nextCursor' => $next !== '' ? $next : null,
                    'schemaVersion' => Envelope::SCHEMA_VERSION,
                ], $requestId),
                200,
                $requestId,
            );
        }

        if ($method === 'POST' && $path === '/api/v1/workspace/refresh') {
            $worker = $workers->primaryWorker();
            if ($worker === null) {
                return Envelope::failure('missing', 'No enrolled worker is available', false, $requestId);
            }
            $workerId = (string) $worker['id'];
            $queue->ensureWorkspace($workerId);
            $expected = isset($parsed['expectedRevision']) ? (int) $parsed['expectedRevision'] : null;
            $summary = $inventory->workspaceSummary($workerId);
            if ($expected !== null && $expected !== (int) ($summary['inventoryRevision'] ?? 0)) {
                return Envelope::failure('conflict', 'Inventory revision changed', false, $requestId);
            }
            $command = $queue->enqueue(
                $workerId,
                'inventory.refresh',
                ['reason' => 'manual'],
                'inventory.refresh:' . $workerId . ':' . gmdate('YmdHis') . ':' . bin2hex(random_bytes(4)),
            );
            $audit->record('workspace_refresh', 'owner', 'queued', 'command', (string) $command['id']);
            return new ApiResult(Envelope::success(['command' => $command], $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/changes') {
            $after = isset($query['after']) ? (int) $query['after'] : 0;
            return new ApiResult(Envelope::success($changes->since($after), $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/interactions') {
            try {
                return new ApiResult(Envelope::success($interactions->list($query), $requestId), 200, $requestId);
            } catch (\InvalidArgumentException) {
                return Envelope::failure('invalid', 'Interaction list filter is invalid', false, $requestId);
            }
        }

        if ($method === 'GET' && preg_match('#^/api/v1/interactions/([0-9a-fA-F-]{36})$#', $path, $matches) === 1) {
            $item = $interactions->get($matches[1]);
            if ($item === null) {
                return Envelope::failure('missing', 'Interaction not found', false, $requestId);
            }
            return new ApiResult(Envelope::success($item, $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/inbox') {
            return new ApiResult(Envelope::success($inbox->list($query), $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/notifications') {
            return new ApiResult(Envelope::success($notifications->list($query), $requestId), 200, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/push') {
            return new ApiResult(Envelope::success($push->publicStatus(), $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/push/subscriptions') {
            try {
                return new ApiResult(Envelope::success($push->register((string) $session['id'], $parsed), $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                return Envelope::failure('invalid', 'Push subscription is invalid', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            }
        }

        if ($method === 'DELETE' && preg_match('#^/api/v1/push/subscriptions/([0-9a-fA-F-]{36})$#', $path, $matches) === 1) {
            try {
                return new ApiResult(Envelope::success($push->deactivate($matches[1]), $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Push subscription not found', false, $requestId);
                }
                return Envelope::failure('invalid', 'Push subscription is invalid', false, $requestId);
            }
        }

        if ($method === 'POST' && $path === '/api/v1/push/test') {
            try {
                return new ApiResult(Envelope::success($push->test((string) $session['id']), $requestId), 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                return Envelope::failure('invalid', 'Push test could not run', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            }
        }

        if ($method === 'PATCH' && $path === '/api/v1/push/preferences') {
            try {
                return new ApiResult(Envelope::success($push->patchPreferences($parsed), $requestId), 200, $requestId);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'conflict') {
                    return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                }
                throw $error;
            }
        }

        if ($method === 'POST' && preg_match('#^/api/v1/notifications/([0-9a-fA-F-]{36})/read$#', $path, $matches) === 1) {
            try {
                return new ApiResult(Envelope::success($notifications->markRead($matches[1]), $requestId), 200, $requestId);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Notification not found', false, $requestId);
                }
                throw $error;
            }
        }

        if ($method === 'POST' && preg_match('#^/api/v1/interactions/([0-9a-fA-F-]{36})/answer$#', $path, $matches) === 1) {
            try {
                $accepted = $interactions->answer($matches[1], $parsed);
                $audit->record('interaction_answer', 'owner', 'accepted', 'interaction', $matches[1], [
                    'kind' => $accepted['kind'] ?? null,
                    'state' => $accepted['state'] ?? null,
                ]);
                $answerWorker = isset($accepted['sessionId']) ? $conversations->get((string) $accepted['sessionId']) : null;
                $workerRow = is_array($answerWorker) ? $workers->find((string) ($answerWorker['workerId'] ?? '')) : $workers->primaryWorker();
                $offline = $workerRow === null || $workers->reachability($workerRow) !== 'online';
                return new ApiResult(Envelope::success($accepted, $requestId), $offline ? 503 : 200, $requestId);
            } catch (\InvalidArgumentException $error) {
                return Envelope::failure('invalid', 'Interaction answer is invalid', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            } catch (\RuntimeException $error) {
                if ($error->getMessage() === 'missing') {
                    return Envelope::failure('missing', 'Interaction not found', false, $requestId);
                }
                if ($error->getMessage() === 'stale') {
                    return Envelope::failure('conflict', 'Interaction is stale', false, $requestId, ['reason' => 'stale']);
                }
                return Envelope::failure('conflict', 'Interaction answer conflicted', false, $requestId, [
                    'reason' => $error->getMessage(),
                ]);
            }
        }

        $workflowResult = $this->workflowRoute($method, $path, $requestId, $parsed, $query, $workflows, $runs, $audit);
        if ($workflowResult !== null) {
            return $workflowResult;
        }

        $runResult = $this->workflowRunRoute($method, $path, $requestId, $parsed, $runs, $audit, $workers, $queue, $inventory, $conversations);
        if ($runResult !== null) {
            return $runResult;
        }

        $workspace = $this->requireWorkspace($workers, $queue, $inventory, $requestId);
        if ($workspace instanceof ApiResult) {
            if (
                str_starts_with($path, '/api/v1/projects')
                || str_starts_with($path, '/api/v1/sessions')
                || str_starts_with($path, '/api/v1/workspace/create-folder')
                || str_starts_with($path, '/api/v1/workspace/clone')
            ) {
                return $workspace;
            }
        } else {
            $handled = $this->projectSessionRoute(
                $method,
                $path,
                $requestId,
                $parsed,
                $query,
                $workspace,
                $projects,
                $conversations,
                $queue,
                $audit,
                $turns,
                $runs,
                $recovery,
                $credentials,
            );
            if ($handled !== null) {
                return $handled;
            }
        }

        if (
            str_starts_with($path, '/api/v1/attachments')
            || str_starts_with($path, '/api/v1/transcriptions')
            || $path === '/api/v1/storage-limits'
        ) {
            if ($workspace instanceof ApiResult) {
                return $workspace;
            }
            return $this->attachmentRoute(
                $method,
                $path,
                $requestId,
                $parsed,
                $query,
                $session,
                $workspace,
                $conversations,
                $queue,
                $attachments,
                $transcriptions,
                $limits,
                $upload,
            );
        }

        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /**
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $query
     * @param array<string, mixed> $session
     * @param array<string, mixed> $workspace
     * @param array<string, mixed>|null $upload
     */
    private function attachmentRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        array $query,
        array $session,
        array $workspace,
        ConversationService $conversations,
        CommandQueue $queue,
        AttachmentService $attachments,
        TranscriptionService $transcriptions,
        StorageLimits $limits,
        ?array $upload,
    ): ApiResult {
        try {
            if ($method === 'GET' && $path === '/api/v1/storage-limits') {
                $attachments->purgeExpiredUnused();
                return new ApiResult(Envelope::success($this->storageLimitsPayload($limits, $attachments), $requestId), 200, $requestId);
            }
            if ($method === 'PATCH' && $path === '/api/v1/storage-limits') {
                $limits->patch($parsed);
                return new ApiResult(Envelope::success($this->storageLimitsPayload($limits, $attachments), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/attachments') {
                if ($upload === null) {
                    return Envelope::failure('invalid', 'Multipart upload is required', false, $requestId);
                }
                if ($upload['sessionId'] !== '') {
                    $owned = $this->ownedSession($conversations, $upload['sessionId'], (string) $workspace['workspaceId']);
                    if ($owned === null) {
                        return Envelope::failure('missing', 'Session not found', false, $requestId);
                    }
                }
                $stored = $attachments->storeUpload((string) $session['id'], $upload['sessionId'], $upload['bytes'], $upload['name'], $upload['type']);
                return new ApiResult(Envelope::success($stored, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/attachments/local') {
                $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
                $owned = $this->ownedSession($conversations, $sessionId, (string) $workspace['workspaceId']);
                if ($owned === null) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                $relative = isset($parsed['relativePath']) && is_string($parsed['relativePath']) ? $parsed['relativePath'] : '';
                $rootId = isset($parsed['rootId']) && is_string($parsed['rootId']) ? $parsed['rootId'] : '';
                if (!$this->pathInScope($owned, $rootId, $relative)) {
                    return Envelope::failure('invalid', 'Request is invalid', false, $requestId, ['reason' => 'out_of_scope']);
                }
                return new ApiResult(Envelope::success($attachments->attachLocal((string) $session['id'], $sessionId, $parsed), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/attachments/local-list') {
                $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
                $owned = $this->ownedSession($conversations, $sessionId, (string) $workspace['workspaceId']);
                if ($owned === null) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                $scope = is_array($owned['scopeSnapshot'] ?? null) ? $owned['scopeSnapshot'] : [];
                $command = $queue->enqueue((string) $owned['workerId'], 'attachment.list', [
                    'sessionId' => $sessionId,
                    'scopeSnapshot' => $scope,
                ], 'attachment.list:' . $sessionId . ':' . (string) ($owned['revision'] ?? '1') . ':' . gmdate('YmdHis'));
                return new ApiResult(Envelope::success(['command' => $command, 'listing' => $attachments->listing($sessionId)], $requestId), 200, $requestId);
            }
            if ($method === 'GET' && $path === '/api/v1/attachments/local-list') {
                $sessionId = isset($query['sessionId']) && is_string($query['sessionId']) ? $query['sessionId'] : '';
                if ($this->ownedSession($conversations, $sessionId, (string) $workspace['workspaceId']) === null) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($attachments->listing($sessionId), $requestId), 200, $requestId);
            }
            if ($method === 'GET' && preg_match('#^/api/v1/attachments/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $meta = $attachments->metadata($matches[1]);
                if (!$this->ownedAttachment($conversations, $attachments, $meta, (string) $session['id'], (string) $workspace['workspaceId'])) {
                    return Envelope::failure('missing', 'Attachment not found', false, $requestId);
                }
                if (($query['download'] ?? '') === '1') {
                    $file = $attachments->download($matches[1]);
                    return new ApiResult(
                        Envelope::success($meta, $requestId),
                        200,
                        $requestId,
                        [],
                        [
                            'Content-Type' => 'application/octet-stream',
                            'Content-Disposition' => AttachmentPolicy::contentDisposition($file['name']),
                        ],
                        $file['bytes'],
                    );
                }
                return new ApiResult(Envelope::success($meta, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && preg_match('#^/api/v1/attachments/([0-9a-f-]{36})/bind$#', $path, $matches) === 1) {
                $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
                if ($this->ownedSession($conversations, $sessionId, (string) $workspace['workspaceId']) === null) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                $bound = $attachments->bindToSession($matches[1], $sessionId, (string) $session['id']);
                if ($bound === null) {
                    return Envelope::failure('missing', 'Attachment not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($bound, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && preg_match('#^/api/v1/attachments/([0-9a-f-]{36})/preview$#', $path, $matches) === 1) {
                $meta = $attachments->metadata($matches[1]);
                $owned = $this->ownedSession($conversations, (string) ($meta['sessionId'] ?? ''), (string) $workspace['workspaceId']);
                if ($owned === null) {
                    return Envelope::failure('missing', 'Attachment not found', false, $requestId);
                }
                $command = $queue->enqueue((string) $owned['workerId'], 'attachment.preview', [
                    'sessionId' => $owned['id'],
                    'attachmentId' => $matches[1],
                    'relativePath' => $meta['relativePath'] ?? null,
                    'rootId' => $meta['rootId'] ?? null,
                    'contentHash' => $meta['contentHash'] ?? null,
                    'byteSize' => $meta['byteSize'] ?? 0,
                    'kind' => $meta['kind'] ?? null,
                    'scopeSnapshot' => $owned['scopeSnapshot'] ?? [],
                ], 'attachment.preview:' . $matches[1] . ':' . (string) ($meta['revision'] ?? 1));
                return new ApiResult(Envelope::success(['command' => $command, 'attachment' => $meta], $requestId), 200, $requestId);
            }
            if ($method === 'DELETE' && preg_match('#^/api/v1/attachments/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $meta = $attachments->metadata($matches[1]);
                if (!$this->ownedAttachment($conversations, $attachments, $meta, (string) $session['id'], (string) $workspace['workspaceId'])) {
                    return Envelope::failure('missing', 'Attachment not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($attachments->deleteUnused($matches[1]), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/transcriptions') {
                $sessionId = isset($parsed['sessionId']) && is_string($parsed['sessionId']) ? $parsed['sessionId'] : '';
                $audioId = isset($parsed['audioAttachmentId']) && is_string($parsed['audioAttachmentId']) ? $parsed['audioAttachmentId'] : '';
                if ($sessionId !== '') {
                    if ($this->ownedSession($conversations, $sessionId, (string) $workspace['workspaceId']) === null) {
                        return Envelope::failure('missing', 'Session not found', false, $requestId);
                    }
                } elseif (!$attachments->ownedByAuth($audioId, (string) $session['id'])) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($transcriptions->create($parsed), $requestId), 200, $requestId);
            }
            if ($method === 'GET' && preg_match('#^/api/v1/transcriptions/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $job = $transcriptions->get($matches[1]);
                if (!$this->ownedTranscription($conversations, $attachments, $job, (string) $session['id'], (string) $workspace['workspaceId'])) {
                    return Envelope::failure('missing', 'Transcription job not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($job, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && preg_match('#^/api/v1/transcriptions/([0-9a-f-]{36})/cancel$#', $path, $matches) === 1) {
                $job = $transcriptions->get($matches[1]);
                if (!$this->ownedTranscription($conversations, $attachments, $job, (string) $session['id'], (string) $workspace['workspaceId'])) {
                    return Envelope::failure('missing', 'Transcription job not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($transcriptions->cancel($matches[1]), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && preg_match('#^/api/v1/transcriptions/([0-9a-f-]{36})/retry$#', $path, $matches) === 1) {
                $job = $transcriptions->get($matches[1]);
                if (!$this->ownedTranscription($conversations, $attachments, $job, (string) $session['id'], (string) $workspace['workspaceId'])) {
                    return Envelope::failure('missing', 'Transcription job not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($transcriptions->retry($matches[1]), $requestId), 200, $requestId);
            }
        } catch (\RuntimeException $error) {
            if ($error->getMessage() === 'conflict') {
                return Envelope::failure('conflict', 'Revision changed', false, $requestId);
            }
            if ($error->getMessage() === 'active_reference') {
                return Envelope::failure('conflict', 'Attachment is still referenced by active work', false, $requestId);
            }
            if ($error->getMessage() === 'hash_mismatch') {
                return Envelope::failure('conflict', 'Attachment hash mismatch', false, $requestId);
            }
            if ($error->getMessage() === 'stale_file') {
                return Envelope::failure('conflict', 'Attachment hash mismatch', false, $requestId);
            }
            throw $error;
        } catch (\InvalidArgumentException $error) {
            $reason = $error->getMessage();
            if (in_array($reason, ['missing', 'missing_session'], true)) {
                return Envelope::failure('missing', 'Resource not found', false, $requestId);
            }
            return Envelope::failure('invalid', 'Request is invalid', false, $requestId, ['reason' => $reason]);
        }
        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /** @param array<string, mixed> $session */
    private function pathInScope(array $session, string $rootId, string $relativePath): bool
    {
        $snapshot = is_array($session['scopeSnapshot'] ?? null) ? $session['scopeSnapshot'] : [];
        $roots = isset($snapshot['roots']) && is_array($snapshot['roots']) ? $snapshot['roots'] : [];
        if ($roots === []) {
            return false;
        }
        foreach ($roots as $root) {
            if (!is_array($root)) {
                continue;
            }
            $folderId = isset($root['folderId']) && is_string($root['folderId']) ? $root['folderId'] : '';
            $prefix = isset($root['relativePath']) && is_string($root['relativePath']) ? rtrim($root['relativePath'], '/') : '';
            if ($folderId !== $rootId) {
                continue;
            }
            if ($relativePath === $prefix || str_starts_with($relativePath, $prefix . '/')) {
                return true;
            }
        }
        return false;
    }

    /** @return array<string, mixed>|null */
    private function ownedSession(ConversationService $conversations, string $sessionId, string $workspaceId): ?array
    {
        if ($sessionId === '') {
            return null;
        }
        $session = $conversations->get($sessionId);
        if ($session === null || (string) $session['workspaceId'] !== $workspaceId) {
            return null;
        }
        return $session;
    }

    /** @param array<string, mixed> $meta */
    private function ownedAttachment(
        ConversationService $conversations,
        AttachmentService $attachments,
        array $meta,
        string $authSessionId,
        string $workspaceId,
    ): bool {
        $sessionId = (string) ($meta['sessionId'] ?? '');
        if ($sessionId !== '') {
            return $this->ownedSession($conversations, $sessionId, $workspaceId) !== null;
        }
        return $attachments->ownedByAuth((string) ($meta['id'] ?? ''), $authSessionId);
    }

    /** @param array<string, mixed> $job */
    private function ownedTranscription(
        ConversationService $conversations,
        AttachmentService $attachments,
        array $job,
        string $authSessionId,
        string $workspaceId,
    ): bool {
        $sessionId = (string) ($job['sessionId'] ?? '');
        if ($sessionId !== '') {
            return $this->ownedSession($conversations, $sessionId, $workspaceId) !== null;
        }
        return $attachments->ownedByAuth((string) ($job['audioAttachmentId'] ?? ''), $authSessionId);
    }

    /**
     * @param array<string, mixed> $server
     * @return array{sessionId: string, name: string, type: string, bytes: string}|null
     */
    private function readMultipart(array $server): ?array
    {
        if (isset($server['agentator_upload']) && is_array($server['agentator_upload'])) {
            $upload = $server['agentator_upload'];
            $sessionId = isset($upload['sessionId']) && is_string($upload['sessionId']) ? $upload['sessionId'] : '';
            $name = isset($upload['name']) && is_string($upload['name']) ? $upload['name'] : '';
            $type = isset($upload['type']) && is_string($upload['type']) ? $upload['type'] : 'application/octet-stream';
            $bytes = isset($upload['bytes']) && is_string($upload['bytes']) ? $upload['bytes'] : '';
            if ($name === '') {
                return null;
            }
            return ['sessionId' => $sessionId, 'name' => $name, 'type' => $type, 'bytes' => $bytes];
        }
        $files = isset($server['agentator_files']) && is_array($server['agentator_files']) ? $server['agentator_files'] : [];
        $post = isset($server['agentator_post']) && is_array($server['agentator_post']) ? $server['agentator_post'] : [];
        $file = isset($files['file']) && is_array($files['file']) ? $files['file'] : null;
        if ($file === null) {
            return null;
        }
        $tmp = isset($file['tmp_name']) && is_string($file['tmp_name']) ? $file['tmp_name'] : '';
        $error = isset($file['error']) ? (int) $file['error'] : UPLOAD_ERR_NO_FILE;
        if ($error !== UPLOAD_ERR_OK || $tmp === '' || !is_uploaded_file($tmp) && !is_file($tmp)) {
            return null;
        }
        $bytes = file_get_contents($tmp);
        if (!is_string($bytes)) {
            return null;
        }
        $sessionId = isset($post['sessionId']) && is_string($post['sessionId']) ? $post['sessionId'] : '';
        $name = isset($file['name']) && is_string($file['name']) ? $file['name'] : '';
        $type = isset($file['type']) && is_string($file['type']) ? $file['type'] : 'application/octet-stream';
        if ($name === '') {
            return null;
        }
        return ['sessionId' => $sessionId, 'name' => $name, 'type' => $type, 'bytes' => $bytes];
    }

    /**
     * @return array{workerId: string, workspaceId: string}|ApiResult
     */
    private function requireWorkspace(WorkerAuth $workers, CommandQueue $queue, InventoryService $inventory, string $requestId): array|ApiResult
    {
        $worker = $workers->primaryWorker();
        if ($worker === null) {
            return Envelope::failure('missing', 'No enrolled worker is available', false, $requestId);
        }
        $workerId = (string) $worker['id'];
        $queue->ensureWorkspace($workerId);
        return [
            'workerId' => $workerId,
            'workspaceId' => $inventory->workspaceId($workerId),
        ];
    }

    /**
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $query
     * @param array{workerId: string, workspaceId: string} $workspace
     */
    private function projectSessionRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        array $query,
        array $workspace,
        ProjectService $projects,
        ConversationService $conversations,
        CommandQueue $queue,
        AuditLog $audit,
        TurnService $turns,
        WorkflowRunService $runs,
        RecoveryService $recovery,
        CredentialService $credentials,
    ): ?ApiResult {
        try {
            if ($method === 'GET' && $path === '/api/v1/projects') {
                if (isset($query['workspaceId']) && is_string($query['workspaceId']) && $query['workspaceId'] !== '' && $query['workspaceId'] !== $workspace['workspaceId']) {
                    return Envelope::failure('forbidden', 'Workspace is outside this owner installation', false, $requestId);
                }
                return new ApiResult(Envelope::success($projects->list($workspace['workspaceId'], $query), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/projects') {
                $created = $projects->create($workspace['workspaceId'], $parsed);
                $audit->record('project_create', 'owner', 'ok', 'project', (string) $created['id']);
                return new ApiResult(Envelope::success($created, $requestId), 200, $requestId);
            }
            if (preg_match('#^/api/v1/projects/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $project = $projects->get($matches[1]);
                if ($project === null || (string) $project['workspaceId'] !== $workspace['workspaceId']) {
                    return Envelope::failure('missing', 'Project not found', false, $requestId);
                }
                if ($method === 'GET') {
                    return new ApiResult(Envelope::success($project, $requestId), 200, $requestId);
                }
                if ($method === 'PATCH') {
                    $updated = $projects->patch($matches[1], $parsed);
                    $audit->record('project_patch', 'owner', 'ok', 'project', $matches[1]);
                    return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
                }
            }
            if ($method === 'GET' && $path === '/api/v1/sessions') {
                if (isset($query['workspaceId']) && is_string($query['workspaceId']) && $query['workspaceId'] !== '' && $query['workspaceId'] !== $workspace['workspaceId']) {
                    return Envelope::failure('forbidden', 'Workspace is outside this owner installation', false, $requestId);
                }
                return new ApiResult(Envelope::success($conversations->list($workspace['workspaceId'], $query), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/sessions') {
                $created = $conversations->create($workspace['workspaceId'], $workspace['workerId'], $parsed);
                $audit->record('session_create', 'owner', 'ok', 'session', (string) $created['id']);
                return new ApiResult(Envelope::success($created, $requestId), 200, $requestId);
            }
            if (preg_match('#^/api/v1/sessions/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $session = $conversations->get($matches[1]);
                if ($session === null || (string) $session['workspaceId'] !== $workspace['workspaceId']) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                if ($method === 'GET') {
                    $runs->tickDue();
                    $turns->reconcileStoredState($matches[1]);
                    $session = $conversations->get($matches[1]) ?? $session;
                    return new ApiResult(Envelope::success($turns->projection($session), $requestId), 200, $requestId);
                }
                if ($method === 'PATCH') {
                    $updated = $conversations->patch($matches[1], $parsed);
                    $audit->record('session_patch', 'owner', 'ok', 'session', $matches[1]);
                    return new ApiResult(Envelope::success($turns->projection($updated), $requestId), 200, $requestId);
                }
            }
            if (preg_match('#^/api/v1/sessions/([0-9a-f-]{36})/(messages|queue|pause|resume|cancel|approve-dirty-baseline|recover|rehydrate)$#', $path, $matches) === 1) {
                $session = $conversations->get($matches[1]);
                if ($session === null || (string) $session['workspaceId'] !== $workspace['workspaceId']) {
                    return Envelope::failure('missing', 'Session not found', false, $requestId);
                }
                $action = $matches[2];
                if ($method === 'GET' && $action === 'messages') {
                    return new ApiResult(Envelope::success($turns->messages($matches[1], $query), $requestId), 200, $requestId);
                }
                if ($method === 'POST' && $action === 'messages') {
                    try {
                        $selection = isset($parsed['selection']) && is_array($parsed['selection']) ? $parsed['selection'] : [];
                        $accepted = (($selection['kind'] ?? '') === 'workflow')
                            ? $runs->start($session, $parsed)
                            : $turns->send($session, $parsed);
                    } catch (\InvalidArgumentException $error) {
                        if (in_array($error->getMessage(), ['invalid_workflow', 'workflow_unavailable', 'deferred_block', 'invalid_input', 'unknown_input', 'workflow_unsupported', 'unresolved_template', 'prompt_too_long', 'attachment_unresolved', 'attachment_unsupported', 'attachments_unsupported', 'unknown_root', 'wrong_root'], true)) {
                            return Envelope::failure('invalid_workflow', 'Workflow invocation is invalid', false, $requestId, [
                                'reason' => $error->getMessage(),
                            ]);
                        }
                        if ($error->getMessage() === 'plan_review_pending') {
                            return Envelope::failure('invalid_workflow', 'Plan Mode stays until the native plan review is answered', false, $requestId, [
                                'reason' => 'plan_review_pending',
                            ]);
                        }
                        if (in_array($error->getMessage(), ['unsupported_capability', 'stale_catalogue', 'invalid_mode'], true)) {
                            return Envelope::failure('invalid', 'The selected model or mode is not available', false, $requestId, [
                                'reason' => $error->getMessage() === 'invalid_mode' ? 'unsupported_capability' : $error->getMessage(),
                            ]);
                        }
                        if (in_array($error->getMessage(), ['invalid_profile', 'profile_disabled', 'profile_auth_failed', 'profile_unavailable', 'profile_scope', 'project_scope', 'secret_prompt', 'budget_max_turns', 'budget_time_cap', 'budget_data_unavailable', 'budget_dollar_cap', 'rehydration_required'], true)) {
                            return Envelope::failure('invalid', 'Dispatch is blocked by credential or budget policy', false, $requestId, [
                                'reason' => $error->getMessage(),
                            ]);
                        }
                        throw $error;
                    }
                    $fresh = $conversations->get($matches[1]);
                    if (is_array($fresh)) {
                        $accepted['session'] = $turns->projection($fresh);
                    }
                    $audit->record('message_send', 'owner', 'ok', 'session', $matches[1]);
                    return new ApiResult(Envelope::success($accepted, $requestId), 200, $requestId);
                }
                if ($method === 'GET' && $action === 'queue') {
                    return new ApiResult(Envelope::success($turns->queue($matches[1]), $requestId), 200, $requestId);
                }
                if ($method === 'POST' && $action === 'rehydrate') {
                    try {
                        $credentials->acceptRehydration($matches[1], $parsed);
                    } catch (\InvalidArgumentException $error) {
                        $reason = $error->getMessage();
                        if ($reason === 'missing') {
                            return Envelope::failure('missing', 'Session not found', false, $requestId);
                        }
                        return Envelope::failure('invalid', 'Rehydration is not available', false, $requestId, [
                            'reason' => $reason,
                        ]);
                    } catch (\RuntimeException $error) {
                        return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                    }
                    $fresh = $conversations->get($matches[1]) ?? $session;
                    $updated = $turns->projection($fresh);
                    $audit->record('session_rehydrate', 'owner', 'ok', 'session', $matches[1]);
                    return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
                }
                if ($method === 'POST' && $action === 'recover') {
                    try {
                        $recovery->applyOwnerAction($session, $parsed);
                    } catch (\InvalidArgumentException $error) {
                        $reason = $error->getMessage();
                        if ($reason === 'expected_revision') {
                            return Envelope::failure('invalid', 'expectedSessionRevision is required', false, $requestId);
                        }
                        return Envelope::failure('invalid', 'Recovery action is not available', false, $requestId, [
                            'reason' => $reason,
                        ]);
                    } catch (\RuntimeException $error) {
                        return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                    }
                    $fresh = $conversations->get($matches[1]) ?? $session;
                    $updated = $turns->projection($fresh);
                    $audit->record('session_recover', 'owner', 'ok', 'session', $matches[1], [
                        'action' => is_string($parsed['action'] ?? null) ? $parsed['action'] : '',
                    ]);
                    return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
                }
                if ($method === 'POST' && in_array($action, ['pause', 'resume', 'cancel', 'approve-dirty-baseline'], true)) {
                    if (!isset($parsed['expectedSessionRevision']) && !isset($parsed['expectedRevision'])) {
                        return Envelope::failure('invalid', 'expectedSessionRevision is required', false, $requestId);
                    }
                    $expected = (int) ($parsed['expectedSessionRevision'] ?? $parsed['expectedRevision']);
                    if ($expected !== (int) $session['revision']) {
                        return Envelope::failure('conflict', 'Revision changed', false, $requestId);
                    }
                    try {
                        match ($action) {
                            'pause' => $turns->pause($session),
                            'resume' => $turns->resume($session),
                            'approve-dirty-baseline' => $turns->approveDirtyBaseline($session),
                            default => $turns->cancel($session, $parsed),
                        };
                    } catch (\InvalidArgumentException $error) {
                        return Envelope::failure('invalid', 'Session action is not available', false, $requestId, [
                            'reason' => $error->getMessage(),
                        ]);
                    }
                    $fresh = $conversations->get($matches[1]) ?? $session;
                    $updated = $turns->projection($fresh);
                    $audit->record('session_' . $action, 'owner', 'ok', 'session', $matches[1]);
                    return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
                }
            }
            if ($method === 'POST' && ($path === '/api/v1/workspace/create-folder' || $path === '/api/v1/workspace/clone')) {
                $type = $path === '/api/v1/workspace/clone' ? WorkspaceCommand::CLONE : WorkspaceCommand::CREATE;
                $payload = WorkspaceCommand::validate($type, $parsed);
                $payload['authorized'] = true;
                $payload['scopeKind'] = 'global';
                $command = $queue->enqueue(
                    $workspace['workerId'],
                    $type,
                    $payload,
                    $type . ':' . $workspace['workerId'] . ':' . hash('sha256', json_encode($payload) ?: ''),
                );
                $audit->record('workspace_mutation', 'owner', 'queued', 'command', (string) $command['id'], ['type' => $type]);
                return new ApiResult(Envelope::success(['command' => $command, 'executed' => false], $requestId), 200, $requestId);
            }
        } catch (\RuntimeException $error) {
            if ($error->getMessage() === 'conflict') {
                return Envelope::failure('conflict', 'Revision changed', false, $requestId);
            }
            throw $error;
        } catch (\InvalidArgumentException $error) {
            $reason = $error->getMessage();
            if ($reason === 'missing' || $reason === 'missing_project') {
                return Envelope::failure('missing', 'Resource not found', false, $requestId);
            }
            if (in_array($reason, ['invalid_workflow', 'workflow_unavailable', 'deferred_block', 'invalid_input', 'unknown_input', 'workflow_unsupported', 'secret_prompt', 'secret_variable', 'invalid_profile', 'profile_disabled', 'profile_auth_failed', 'profile_unavailable', 'profile_scope', 'project_scope', 'budget_max_turns', 'budget_time_cap', 'budget_data_unavailable', 'budget_dollar_cap', 'rehydration_required'], true)) {
                return Envelope::failure('invalid_workflow', 'Workflow invocation is invalid', false, $requestId, [
                    'reason' => $reason,
                ]);
            }
            if (in_array($reason, ['unsupported_capability', 'stale_catalogue', 'invalid_mode'], true)) {
                return Envelope::failure('invalid', 'The selected model or mode is not available', false, $requestId, [
                    'reason' => $reason === 'invalid_mode' ? 'unsupported_capability' : $reason,
                ]);
            }
            return Envelope::failure('invalid', 'Request is invalid', false, $requestId, ['reason' => $reason]);
        }
        return null;
    }

    /**
     * @param array<string, mixed> $parsed
     * @param array<string, mixed> $query
     */
    private function workflowRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        array $query,
        WorkflowService $workflows,
        WorkflowRunService $runs,
        AuditLog $audit,
    ): ?ApiResult {
        if (!str_starts_with($path, '/api/v1/workflows')) {
            return null;
        }
        try {
            if ($method === 'GET' && $path === '/api/v1/workflows') {
                return new ApiResult(Envelope::success($workflows->list($query), $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/workflows') {
                $created = $workflows->create($parsed);
                $audit->record('workflow_create', 'owner', 'ok', 'workflow', (string) $created['id']);
                return new ApiResult(Envelope::success($created, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/workflows/import') {
                $imported = $workflows->import($parsed);
                $audit->record('workflow_import', 'owner', 'ok', 'workflow', (string) $imported['id']);
                return new ApiResult(Envelope::success($imported, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && $path === '/api/v1/workflows/validate') {
                $report = $workflows->validateRequest($parsed);
                return new ApiResult(Envelope::success($report, $requestId), 200, $requestId);
            }
            if (preg_match('#^/api/v1/workflows/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $workflow = $workflows->get($matches[1]);
                if ($workflow === null) {
                    return Envelope::failure('missing', 'Workflow not found', false, $requestId);
                }
                if ($method === 'GET') {
                    return new ApiResult(Envelope::success($workflow, $requestId), 200, $requestId);
                }
                if ($method === 'PATCH') {
                    $updated = $workflows->patch($matches[1], $parsed);
                    $audit->record('workflow_patch', 'owner', 'ok', 'workflow', $matches[1]);
                    return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
                }
                if ($method === 'DELETE') {
                    $workflows->delete($matches[1]);
                    $audit->record('workflow_delete', 'owner', 'ok', 'workflow', $matches[1]);
                    return new ApiResult(Envelope::success(['deleted' => true, 'id' => $matches[1]], $requestId), 200, $requestId);
                }
            }
            if ($method === 'POST' && preg_match('#^/api/v1/workflows/([0-9a-f-]{36})/duplicate$#', $path, $matches) === 1) {
                if ($workflows->get($matches[1]) === null) {
                    return Envelope::failure('missing', 'Workflow not found', false, $requestId);
                }
                $copy = $workflows->duplicate($matches[1]);
                $audit->record('workflow_duplicate', 'owner', 'ok', 'workflow', (string) $copy['id']);
                return new ApiResult(Envelope::success($copy, $requestId), 200, $requestId);
            }
            if ($method === 'GET' && preg_match('#^/api/v1/workflows/([0-9a-f-]{36})/export$#', $path, $matches) === 1) {
                return new ApiResult(Envelope::success($workflows->export($matches[1], $query), $requestId), 200, $requestId);
            }
            if ($method === 'GET' && preg_match('#^/api/v1/workflows/([0-9a-f-]{36})/runs$#', $path, $matches) === 1) {
                if ($workflows->get($matches[1]) === null) {
                    return Envelope::failure('missing', 'Workflow not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($runs->listForDefinition($matches[1], $query), $requestId), 200, $requestId);
            }
        } catch (WorkflowInvalidException $error) {
            $code = $error->getMessage() === 'archive_required' ? 'invalid_workflow' : 'invalid_workflow';
            return Envelope::failure($code, 'Workflow structure is invalid', false, $requestId, [
                'errors' => $error->errors(),
            ]);
        } catch (\RuntimeException $error) {
            if ($error->getMessage() === 'conflict') {
                return Envelope::failure('conflict', 'Revision changed', false, $requestId);
            }
            throw $error;
        } catch (\InvalidArgumentException $error) {
            if ($error->getMessage() === 'missing') {
                return Envelope::failure('missing', 'Workflow not found', false, $requestId);
            }
            return Envelope::failure('invalid', 'Request is invalid', false, $requestId, ['reason' => $error->getMessage()]);
        }
        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /**
     * @param array<string, mixed> $parsed
     */
    private function workflowRunRoute(
        string $method,
        string $path,
        string $requestId,
        array $parsed,
        WorkflowRunService $runs,
        AuditLog $audit,
        WorkerAuth $workers,
        CommandQueue $queue,
        InventoryService $inventory,
        ConversationService $conversations,
    ): ?ApiResult {
        if (!str_starts_with($path, '/api/v1/workflow-runs')) {
            return null;
        }
        $workspace = $this->requireWorkspace($workers, $queue, $inventory, $requestId);
        if ($workspace instanceof ApiResult) {
            return $workspace;
        }
        try {
            if ($method === 'GET' && preg_match('#^/api/v1/workflow-runs/([0-9a-f-]{36})$#', $path, $matches) === 1) {
                $run = $this->ownedWorkflowRun($runs, $conversations, $matches[1], $workspace['workspaceId']);
                if ($run === null) {
                    return Envelope::failure('missing', 'Workflow run not found', false, $requestId);
                }
                return new ApiResult(Envelope::success($run, $requestId), 200, $requestId);
            }
            if ($method === 'POST' && preg_match('#^/api/v1/workflow-runs/([0-9a-f-]{36})/(pause|resume|cancel|answer|preview|insert)$#', $path, $matches) === 1) {
                $run = $this->ownedWorkflowRun($runs, $conversations, $matches[1], $workspace['workspaceId']);
                if ($run === null) {
                    return Envelope::failure('missing', 'Workflow run not found', false, $requestId);
                }
                $updated = match ($matches[2]) {
                    'pause' => $runs->pause($matches[1], $parsed),
                    'resume' => $runs->resume($matches[1], $parsed),
                    'cancel' => $runs->cancel($matches[1], $parsed),
                    'preview' => $runs->requestPreview($matches[1], $parsed),
                    'insert' => $runs->insertPaused($matches[1], $parsed),
                    default => $runs->answer($matches[1], $parsed),
                };
                $audit->record('workflow_run_' . $matches[2], 'owner', 'ok', 'workflow_run', $matches[1], [
                    'skipFailed' => ($parsed['skipFailed'] ?? false) === true,
                ]);
                return new ApiResult(Envelope::success($updated, $requestId), 200, $requestId);
            }
        } catch (\RuntimeException $error) {
            if ($error->getMessage() === 'conflict') {
                return Envelope::failure('conflict', 'Revision changed', false, $requestId);
            }
            throw $error;
        } catch (\InvalidArgumentException $error) {
            if ($error->getMessage() === 'missing') {
                return Envelope::failure('missing', 'Workflow run not found', false, $requestId);
            }
            return Envelope::failure('invalid', 'Request is invalid', false, $requestId, ['reason' => $error->getMessage()]);
        }
        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    /**
     * @return array<string, mixed>|null
     */
    private function ownedWorkflowRun(
        WorkflowRunService $runs,
        ConversationService $conversations,
        string $runId,
        string $workspaceId,
    ): ?array {
        $run = $runs->get($runId);
        if ($run === null) {
            return null;
        }
        $sessionId = isset($run['sessionId']) && is_string($run['sessionId']) ? $run['sessionId'] : '';
        $session = $sessionId !== '' ? $conversations->get($sessionId) : null;
        if ($session === null || (string) $session['workspaceId'] !== $workspaceId) {
            return null;
        }
        return $run;
    }

    /** @param array<string, mixed> $server */
    private function queryFromServer(array $server): array
    {
        $uri = $server['REQUEST_URI'] ?? '';
        if (!is_string($uri) || $uri === '') {
            return [];
        }
        $query = [];
        parse_str((string) (parse_url($uri, PHP_URL_QUERY) ?? ''), $query);
        return $query;
    }

    private function ensureSchema(\PDO $pdo): Migrator
    {
        $migrator = new Migrator($pdo, $this->migrationsDir);
        if ($migrator->pending() !== []) {
            $migrator->migrateLocked();
        }
        if ($migrator->currentVersion() === null || $migrator->pending() !== []) {
            throw new \RuntimeException('Database schema is unavailable');
        }
        return $migrator;
    }

    private function health(string $requestId): ApiResult
    {
        $configOk = $this->config->isValid();
        $publicRoot = dirname($this->migrationsDir) . '/public';
        $storageOk = $configOk && PrivateStorage::ensure($this->storagePath, $publicRoot);
        $databaseOk = $configOk && Database::ping($this->config);

        if ($databaseOk) {
            try {
                $this->ensureSchema(Database::connect($this->config));
            } catch (\Throwable) {
                $databaseOk = false;
            }
        }

        $ok = $configOk && $databaseOk && $storageOk;
        $payload = Envelope::success([
            'status' => $ok ? 'ok' : 'degraded',
            'schemaVersion' => Envelope::SCHEMA_VERSION,
            'database' => $databaseOk ? 'reachable' : 'unreachable',
            'config' => $configOk && $storageOk ? 'ok' : 'invalid',
        ], $requestId);

        return new ApiResult($payload, $ok ? 200 : 503, $requestId);
    }

    /**
     * @return array<string, mixed>
     */
    private function storageLimitsPayload(StorageLimits $limits, AttachmentService $attachments): array
    {
        $payload = $limits->current();
        $payload['unusedAttachments'] = $attachments->listUnused();
        return $payload;
    }

    private function isMutation(string $method): bool
    {
        return in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true);
    }

    /** @param array<string, mixed> $server */
    private function sourceKey(array $server): string
    {
        return 'ip:' . $this->sourceIp($server);
    }

    /** @param array<string, mixed> $server */
    private function sourceIp(array $server): string
    {
        $ip = $server['REMOTE_ADDR'] ?? 'unknown';
        return is_string($ip) && $ip !== '' ? substr($ip, 0, 64) : 'unknown';
    }

    /** @param array<string, string> $headers */
    private function userAgent(array $headers): ?string
    {
        $agent = Headers::get($headers, 'User-Agent');
        return $agent === null ? null : substr($agent, 0, 255);
    }

    /** @param array<string, string> $headers */
    private function defaultAlias(array $headers): string
    {
        $agent = $this->userAgent($headers);
        if ($agent === null || $agent === '') {
            return 'Browser';
        }
        return substr($agent, 0, 80);
    }
}
