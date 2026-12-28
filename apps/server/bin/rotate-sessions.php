<?php

declare(strict_types=1);

use Agentator\Server\Auth\AuditLog;
use Agentator\Server\Auth\SessionService;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$pdo = Database::connect($config);
$sessions = new SessionService($pdo, $config);
$count = $sessions->revokeAll();
(new AuditLog($pdo))->record('rotate_sessions', 'owner', 'ok', 'auth_session', null, ['count' => $count]);
echo "Revoked {$count} browser sessions\n";
