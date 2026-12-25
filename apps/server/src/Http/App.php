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
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Storage\PrivateStorage;
use Agentator\Server\Workspace\InventoryService;

final class App
{
    public function __construct(private Config $config, private string $migrationsDir)
    {
    }

    /**
     * @param array<string, string> $headers
     * @param array<string, mixed> $server
     */
    public function handle(string $method, string $path, array $headers = [], ?string $rawBody = null, array $server = []): ApiResult
    {
        $requestId = RequestId::create();
        $method = strtoupper($method);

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
            if (!JsonBody::isJsonContentType(Headers::get($headers, 'Content-Type'))) {
                return Envelope::failure('invalid', 'JSON requests require Content-Type application/json', false, $requestId);
            }
            $parsed = JsonBody::parse($body);
            if ($parsed === null) {
                return Envelope::failure('invalid', 'JSON body is invalid', false, $requestId);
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
        if (!PrivateStorage::ensure((string) $this->config->get('PRIVATE_STORAGE_PATH'), $publicRoot)) {
            return Envelope::failure('temporary', 'Private storage is unavailable', true, $requestId);
        }

        try {
            $pdo = Database::connect($this->config);
            $migrator = new Migrator($pdo, $this->migrationsDir);
            if ($migrator->currentVersion() === null) {
                return Envelope::failure('temporary', 'Database schema is unavailable', true, $requestId);
            }
        } catch (\Throwable) {
            return Envelope::failure('temporary', 'Database is unavailable', true, $requestId);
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
            $result = $this->workerRoute($method, $path, $requestId, $parsed, $query, $worker, $workers, $queue, $inventory, $changes, $audit);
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

            $result = $this->browserRoute($method, $path, $requestId, $parsed, $query, $session, $sessions, $workers, $queue, $inventory, $changes, $audit, $server);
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
    ): ApiResult {
        $workerId = (string) $worker['id'];
        $queue->ensureWorkspace($workerId);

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
            return new ApiResult(Envelope::success($public, $requestId), 200, $requestId);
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
            if ($workers->reachability($worker) === 'offline') {
                return Envelope::failure('conflict', 'Worker is offline', true, $requestId);
            }
            $claimed = $queue->claim($workerId, (int) $worker['epoch'], $limit);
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
            return new ApiResult(
                Envelope::success([
                    'messages' => [],
                    'nextCursor' => $cursor,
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
                $accepted = $queue->acceptEvent($workerId, $epoch, $event);
                if (($accepted['reason'] ?? '') === 'stale_epoch' || ($accepted['reason'] ?? '') === 'stale_fence') {
                    $audit->record('worker_event', 'worker', 'rejected', 'command', (string) ($event['commandId'] ?? ''), [
                        'reason' => $accepted['reason'],
                    ]);
                }
                $results[] = $accepted;
            }
            return new ApiResult(Envelope::success(['results' => $results], $requestId), 200, $requestId);
        }

        if ($method === 'POST' && $path === '/api/v1/worker/reconcile') {
            $receipts = isset($parsed['receipts']) && is_array($parsed['receipts']) ? $parsed['receipts'] : [];
            $epoch = isset($parsed['epoch']) ? (int) $parsed['epoch'] : (int) $worker['epoch'];
            return new ApiResult(
                Envelope::success(['resolved' => $queue->reconcile($workerId, $epoch, $receipts)], $requestId),
                200,
                $requestId,
            );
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
        ChangeLog $changes,
        AuditLog $audit,
        array $server,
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

        if ($method === 'POST' && $path === '/api/v1/auth/logout') {
            $sessions->revokeCurrent($session);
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

        return Envelope::failure('missing', 'Route not found', false, $requestId);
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

    private function health(string $requestId): ApiResult
    {
        $configOk = $this->config->isValid();
        $publicRoot = dirname($this->migrationsDir) . '/public';
        $storageOk = $configOk && PrivateStorage::ensure((string) $this->config->get('PRIVATE_STORAGE_PATH'), $publicRoot);
        $databaseOk = $configOk && Database::ping($this->config);

        if ($databaseOk) {
            try {
                $migrator = new Migrator(Database::connect($this->config), $this->migrationsDir);
                if ($migrator->currentVersion() === null) {
                    $databaseOk = false;
                }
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
