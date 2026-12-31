<?php

declare(strict_types=1);

use Agentator\Server\Auth\Ownership;
use Agentator\Server\Auth\Password;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Http\Envelope;
use Agentator\Server\Http\HttpStatus;
use Agentator\Server\Http\SecurityHeaders;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Persistence\Migrator;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';
require_once __DIR__ . '/bootstrap.php';

$failures = 0;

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

$success = Envelope::success(['status' => 'ok'], 'req_test');
expect($success['ok'] === true && $success['error'] === null && $success['schemaVersion'] === 1, 'success envelope');

$error = Envelope::error('missing', 'Route not found', false, 'req_test');
expect($error['ok'] === false && $error['data'] === null && $error['error']['code'] === 'missing', 'error envelope');
expect(HttpStatus::forError('auth') === 401 && HttpStatus::forError('conflict') === 409, 'typed HTTP error map');
$apiHeaders = SecurityHeaders::forRequest([]);
$staticHeaders = SecurityHeaders::forStatic([], 'text/html; charset=utf-8');
expect(str_contains($apiHeaders['Content-Security-Policy'], "default-src 'none'"), 'API responses keep a strict CSP');
expect(str_contains($staticHeaders['Content-Security-Policy'], "default-src 'self'"), 'static assets use a SPA-safe CSP');
expect(($staticHeaders['X-Frame-Options'] ?? '') === 'DENY', 'static assets send frame denial');

$invalid = new Config(['APP_ENV' => 'local']);
expect($invalid->isValid() === false, 'config fails closed when required keys are missing');

$placeholder = new Config([
    'APP_ENV' => 'local',
    'APP_URL' => 'http://127.0.0.1:8200',
    'APP_PASSWORD_HASH' => '<provision-securely>',
    'DB_HOST' => '127.0.0.1',
    'DB_PORT' => '13370',
    'DB_NAME' => 'agentator',
    'DB_USER' => 'agentator',
    'DB_PASSWORD' => '<secret>',
    'PRIVATE_STORAGE_PATH' => '<non-public-path>',
    'AUTH_TTL_DAYS' => '14',
    'VAPID_PUBLIC_KEY' => '<public>',
    'VAPID_PRIVATE_KEY' => '<secret>',
    'JSON_BODY_MAX_BYTES' => '65536',
]);
expect($placeholder->isValid() === false, 'config fails closed on example placeholders');

expect(Password::isSupportedHash('<provision-securely>') === false, 'placeholder password hash is rejected');
expect(Ownership::isOwner('owner') === true && Ownership::isOwner('other') === false, 'single-owner check');
expect((bool) preg_match('/^[0-9a-f-]{36}$/', Ids::uuid()), 'opaque uuid helper');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
expect($config->isValid() === true, 'local .env is valid');
expect($config->get('DB_NAME') === 'agentator_test', 'server tests use the isolated test database');
$relativeStorage = $config->with('PRIVATE_STORAGE_PATH', 'storage');
expect($relativeStorage->isValid() === true, 'relative private storage path is valid');
expect($relativeStorage->storagePath($root) === $root . '/storage', 'relative private storage resolves inside the private app root');
expect($config->with('PRIVATE_STORAGE_PATH', '../public')->isValid() === false, 'escaping private storage path is rejected');

if ($config->isValid()) {
    expect(Database::ping($config) === true, 'database is reachable');
    $migrator = new Migrator(Database::connect($config), $root . '/migrations');
    $migrator->migrate();
    expect($migrator->currentVersion() === '20261231_0025_workflow_single_program', 'reliability indexes migration applied');

    $app = new App($config, $root . '/migrations');
    $health = $app->handle('GET', '/api/v1/health');
    expect($health->status === 200 && ($health->payload['ok'] ?? false) === true, 'health handler succeeds');
    $relativeApp = new App($config->with('PRIVATE_STORAGE_PATH', 'storage'), $root . '/migrations');
    $relativeHealth = $relativeApp->handle('GET', '/api/v1/health');
    expect($relativeHealth->status === 200 && ($relativeHealth->payload['data']['status'] ?? '') === 'ok', 'health accepts relative private storage');
    $publicStorageApp = new App($config->with('PRIVATE_STORAGE_PATH', 'public'), $root . '/migrations');
    $publicStorageHealth = $publicStorageApp->handle('GET', '/api/v1/health');
    expect(($publicStorageHealth->payload['data']['status'] ?? '') !== 'ok', 'health rejects storage inside the public root');
    expect(!str_contains(json_encode($health->payload) ?: '', (string) $config->get('DB_PASSWORD')), 'health handler hides secrets');

    $missing = $app->handle('GET', '/api/v1/sessions');
    expect($missing->status === 401 && ($missing->payload['error']['code'] ?? '') === 'auth', 'browser routes fail closed without login');
    $missingRun = $app->handle('GET', '/api/v1/workflow-runs/00000000-0000-4000-8000-000000000018');
    expect($missingRun->status === 401 && ($missingRun->payload['error']['code'] ?? '') === 'auth', 'workflow run routes fail closed without login');

    $worker = $app->handle('POST', '/api/v1/worker/heartbeat', ['Idempotency-Key' => 'idemp_test']);
    expect($worker->status === 401 && ($worker->payload['error']['code'] ?? '') === 'auth', 'worker routes fail closed without enrollment');

    $noKey = $app->handle('POST', '/api/v1/sessions');
    expect($noKey->status === 400 && ($noKey->payload['error']['code'] ?? '') === 'invalid', 'mutations require Idempotency-Key');

    $badJson = $app->handle('POST', '/api/v1/sessions', [
        'Content-Type' => 'application/json',
        'Idempotency-Key' => 'idemp_test',
    ], '{');
    expect($badJson->status === 400, 'invalid JSON is rejected');

    $oversized = $app->handle('POST', '/api/v1/health', [
        'Content-Type' => 'application/json',
        'Idempotency-Key' => 'idemp_test',
    ], str_repeat('a', $config->jsonBodyMaxBytes() + 1));
    expect($oversized->status === 400, 'oversized JSON is rejected');
    expect($migrator->pending() === [], 'current schema has no pending migrations');

    $emptyName = 'agentator_automigrate_test';
    $compose = (string) file_get_contents(dirname($root, 2) . '/compose.yaml');
    $rootPassword = '';
    if (preg_match('/MARIADB_ROOT_PASSWORD:\s*(\S+)/', $compose, $match) === 1) {
        $rootPassword = $match[1];
    }
    $admin = null;
    $created = false;
    try {
        $admin = new \PDO(
            'mysql:host=127.0.0.1;port=13370;charset=utf8mb4',
            'root',
            $rootPassword,
            [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION],
        );
        $admin->exec('DROP DATABASE IF EXISTS `' . $emptyName . '`');
        $admin->exec('CREATE DATABASE `' . $emptyName . '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
        $admin->exec('GRANT ALL PRIVILEGES ON `' . $emptyName . '`.* TO `agentator`@`%`');
        $admin->exec('FLUSH PRIVILEGES');
        $created = true;
    } catch (Throwable) {
        $created = false;
    }
    expect($created, 'throwaway empty database can be created for automatic migration');
    if ($created && $admin instanceof \PDO) {
        try {
            $emptyConfig = $config->with('DB_NAME', $emptyName);
            $emptyApp = new App($emptyConfig, $root . '/migrations');
            $emptyHealth = $emptyApp->handle('GET', '/api/v1/health');
            $emptyMigrator = new Migrator(Database::connect($emptyConfig), $root . '/migrations');
            expect($emptyHealth->status === 200 && ($emptyHealth->payload['data']['status'] ?? '') === 'ok', 'health applies pending migrations on an empty database');
            expect($emptyMigrator->currentVersion() === '20261231_0025_workflow_single_program', 'automatic migration reaches the current schema');
            expect($emptyMigrator->pending() === [], 'automatic migration leaves no pending files');
            $again = $emptyApp->handle('GET', '/api/v1/sessions');
            expect($again->status === 401, 'automatic migration does not open browser routes without login');
        } finally {
            $admin->exec('DROP DATABASE IF EXISTS `' . $emptyName . '`');
        }
    }

    $autoCreateName = 'agentator_autocreate_test';
    $autoCreated = false;
    if ($admin instanceof \PDO) {
        try {
            $admin->exec('DROP DATABASE IF EXISTS `' . $autoCreateName . '`');
            $rootConfig = $config
                ->with('DB_USER', 'root')
                ->with('DB_PASSWORD', $rootPassword)
                ->with('DB_NAME', $autoCreateName);
            $createdPdo = Database::connect($rootConfig);
            $createdPdo->query('SELECT 1');
            $exists = $admin->query("SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = " . $admin->quote($autoCreateName))->fetchColumn();
            $autoCreated = $exists === $autoCreateName;
            $autoApp = new App($rootConfig, $root . '/migrations');
            $autoHealth = $autoApp->handle('GET', '/api/v1/health');
            $autoMigrator = new Migrator(Database::connect($rootConfig), $root . '/migrations');
            expect($autoCreated, 'first connection creates the missing database from the configured name');
            expect($autoHealth->status === 200 && ($autoHealth->payload['data']['status'] ?? '') === 'ok', 'health migrates the automatically created database');
            expect($autoMigrator->currentVersion() === '20261231_0025_workflow_single_program', 'automatically created database reaches the current schema');
        } catch (Throwable) {
            expect(false, 'first connection creates the missing database from the configured name');
        } finally {
            $admin->exec('DROP DATABASE IF EXISTS `' . $autoCreateName . '`');
        }
    }
}

if (!defined('AGENTATOR_TEST_CONTINUE')) {
    exit($failures === 0 ? 0 : 1);
}
