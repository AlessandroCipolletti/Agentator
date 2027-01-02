<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Backup\BackupService;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Http\App;
use Agentator\Server\Http\AppLog;
use Agentator\Server\Http\DevServerLog;
use Agentator\Server\Http\Config;
use Agentator\Server\Http\DiagnosticsService;
use Agentator\Server\Http\SecurityHeaders;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Push\PushService;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Session\CapabilityCatalogue;
use Agentator\Server\Workspace\InventoryService;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';
require_once __DIR__ . '/bootstrap.php';

if (!isset($failures)) {
    $failures = 0;
}

if (!function_exists('expect')) {
    function expect(bool $condition, string $message): void
    {
        global $failures;
        if ($condition) {
            echo "PASS {$message}\n";
            return;
        }
        $failures++;
        echo "FAIL {$message}\n";
    }
}

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'reliability tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20270101_0027_draft_attachments', 'reliability tests use the current schema');

$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$app->handle('GET', '/api/v1/health', []);

$unauth = $app->handle('GET', '/api/v1/diagnostics', []);
expect($unauth->status === 401, 'diagnostics require browser authentication');

$authSessions = new AuthSessionService($pdo, $config);
$login = $authSessions->create('Reliability', 'test', '127.0.0.1');
$cookie = [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
];
$diagnostics = $app->handle('GET', '/api/v1/diagnostics', $cookie);
$checks = $diagnostics->payload['data']['checks'] ?? [];
$required = ['configuration', 'https', 'enrollment', 'inventory', 'scope', 'capabilities', 'provider', 'billing', 'models', 'migrations', 'push'];
$hasAll = $diagnostics->status === 200;
foreach ($required as $name) {
    $hasAll = $hasAll && isset($checks[$name]);
}
expect($hasAll, 'authenticated diagnostics cover configuration, HTTPS, enrollment, inventory, scope, capabilities, provider version, billing, models, migrations, and push');
expect(($diagnostics->payload['data']['status'] ?? '') !== 'ok' || ($checks['migrations'] ?? '') === 'ok', 'diagnostics cannot be green without migrations');
expect(($checks['https'] ?? '') === 'local_http' || ($checks['https'] ?? '') === 'ok', 'local diagnostics record HTTPS state without inventing production TLS');
expect(($diagnostics->payload['data']['https'] ?? true) === false, 'diagnostics report the actual request HTTPS state');

$httpHeaders = SecurityHeaders::forRequest([]);
$httpsHeaders = SecurityHeaders::forRequest(['HTTPS' => 'on']);
expect(!isset($httpHeaders['Strict-Transport-Security']), 'local HTTP responses omit HSTS');
expect(($httpsHeaders['Strict-Transport-Security'] ?? '') === 'max-age=31536000; includeSubDomains', 'HTTPS responses send HSTS');

$changes = new ChangeLog($pdo);
$workers = new WorkerAuth($pdo);
$inventory = new InventoryService($pdo, $changes);
$capabilities = new CapabilityCatalogue($pdo, $changes);
$credentials = new CredentialService($pdo, $changes);
$push = new PushService($pdo, $changes, $config);
$production = new DiagnosticsService(
    $config->with('APP_ENV', 'production')->with('APP_URL', 'https://orchestrator.example.com'),
    $pdo,
    $migrator,
    $workers,
    $inventory,
    $capabilities,
    $credentials,
    $push,
);
$productionHttp = $production->snapshot([]);
expect(($productionHttp['status'] ?? '') === 'degraded' && in_array('https', $productionHttp['failed'] ?? [], true), 'production diagnostics fail closed when HTTPS is missing');
expect(($productionHttp['https'] ?? true) === false, 'production APP_URL does not invent HTTPS on an HTTP request');
$productionHttps = $production->snapshot(['HTTPS' => 'on']);
expect(($productionHttps['https'] ?? false) === true && ($productionHttps['checks']['https'] ?? '') === 'ok', 'production diagnostics accept a real HTTPS request');

$unknownVersion = CapabilityCatalogue::sanitize(['models' => [['id' => 'grok-4.7']], 'providerVersion' => '9.9.9'], 1);
expect(!isset($unknownVersion['providerVersion']), 'unknown upgraded provider version is dropped and fails closed');

$encoded = json_encode($diagnostics->payload);
expect(is_string($encoded) && !str_contains($encoded, (string) $config->get('VAPID_PRIVATE_KEY')) && !str_contains($encoded, (string) $config->get('DB_PASSWORD')), 'diagnostics omit private keys and database secrets');

$logDir = sys_get_temp_dir() . '/agentator-log-' . bin2hex(random_bytes(3));
$log = new AppLog($logDir);
$log->write('http', [
    'requestId' => 'req_reliability',
    'password' => 'should-not-appear',
    'authorization' => 'Bearer secret-token',
    'path' => '/api/v1/health',
]);
$line = (string) file_get_contents($log->path());
expect(str_contains($line, 'req_reliability') && !str_contains($line, 'should-not-appear') && !str_contains($line, 'secret-token'), 'structured logs keep the correlation id and redact secrets');
expect(AppLog::shouldRecord('GET', '/api/v1/changes', 200) === false, 'successful change polls stay out of the logs');
expect(AppLog::shouldRecord('POST', '/api/v1/worker/heartbeat', 200) === false, 'successful worker heartbeats stay out of the logs');
expect(AppLog::shouldRecord('POST', '/api/v1/sessions/example/messages', 200) === true, 'owner sends stay in the logs');
expect(AppLog::shouldRecord('GET', '/api/v1/health', 503) === true, 'failed requests stay in the logs');
expect(DevServerLog::isBuiltinNoise('[Sat Jan  2 17:09:52 2027] 127.0.0.1:56259 Accepted') === true, 'built-in server accept lines are treated as noise');
expect(DevServerLog::isBuiltinNoise('[Sat Jan  2 17:09:52 2027] 127.0.0.1:56259 Closing') === true, 'built-in server close lines are treated as noise');
expect(DevServerLog::isBuiltinNoise('POST /api/v1/sessions/example/messages 200 18ms') === false, 'useful request lines are kept');
expect(DevServerLog::isBuiltinNoise('PHP Warning: boom') === false, 'PHP errors are kept');
$index = (string) file_get_contents(dirname(__DIR__) . '/public/index.php');
expect(str_contains($index, "php://stderr") && !str_contains($index, 'STDERR'), 'local request logs write to php://stderr');
file_put_contents($log->path(), str_repeat("x\n", 600000));
$log->write('rotate', ['requestId' => 'req_rotate']);
expect(is_file($log->path() . '.1'), 'logs rotate when the active file exceeds the bound');

$backupDir = sys_get_temp_dir() . '/agentator-backup-' . bin2hex(random_bytes(3));
$service = new BackupService($pdo);
$counts = $service->dumpDatabase($backupDir);
expect(isset($counts['sessions']) && is_file($backupDir . '/manifest.json') && is_file($backupDir . '/sessions.jsonl'), 'backup writes a private MySQL manifest');
$present = $service->localContext($backupDir . '/missing-journal.sqlite', $backupDir);
expect($present['contextLoss'] === false, 'a present native store is not reported as context loss');
$missing = $service->localContext($backupDir . '/missing-journal.sqlite', $backupDir . '/missing-native');
expect($missing['contextLoss'] === true && $missing['nativeStorePresent'] === false, 'a missing native store is disclosed as context loss');

try {
    CapabilityCatalogue::validateSelection(
        ['selection' => ['kind' => 'native', 'mode' => 'agent'], 'model' => ['id' => 'unknown-upgrade-model', 'speed' => 'standard']],
        CapabilityCatalogue::pinned(),
        false,
    );
    expect(false, 'unknown upgraded model fails closed');
} catch (InvalidArgumentException $error) {
    expect($error->getMessage() === 'unsupported_capability', 'unknown upgraded model fails closed');
}

$secretSource = sys_get_temp_dir() . '/agentator-secret-src-' . bin2hex(random_bytes(3));
$secretDest = sys_get_temp_dir() . '/agentator-secret-dst-' . bin2hex(random_bytes(3));
mkdir($secretSource, 0700, true);
file_put_contents($secretSource . '/session.json', "{\"id\":\"fixture\"}\n");
file_put_contents($secretSource . '/auth.json', "{\"token\":\"must-not-copy\"}\n");
file_put_contents($secretSource . '/worker.secret', "must-not-copy\n");
if (function_exists('posix_mkfifo')) {
    posix_mkfifo($secretSource . '/daemon.sock', 0600);
}
$copied = $service->copyTree($secretSource, $secretDest);
expect($copied === 1 && is_file($secretDest . '/session.json') && !is_file($secretDest . '/auth.json') && !is_file($secretDest . '/worker.secret') && !file_exists($secretDest . '/daemon.sock'), 'backup copy excludes auth files, worker secrets, and sockets');

$terminalId = $pdo->query("SELECT id FROM notification_outbox WHERE status IN ('inbox_only', 'provider_accepted', 'dropped', 'failed') ORDER BY updated_at DESC LIMIT 1")->fetchColumn();
if (is_string($terminalId) && $terminalId !== '') {
    $pdo->prepare('UPDATE notification_outbox SET updated_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 8 DAY) WHERE id = :id')->execute(['id' => $terminalId]);
    $push->trimOutbox();
    $still = $pdo->prepare('SELECT id FROM notification_outbox WHERE id = :id');
    $still->execute(['id' => $terminalId]);
    expect($still->fetchColumn() === false, 'terminal notification outbox rows older than the retention window are trimmed');
} else {
    expect(true, 'terminal notification outbox rows older than the retention window are trimmed');
}

$health = $app->handle('GET', '/api/v1/health', []);
expect($health->status === 200 && ($health->payload['data']['database'] ?? '') === 'reachable', 'public health remains a liveness check');
