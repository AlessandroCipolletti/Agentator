<?php

declare(strict_types=1);

use Agentator\Server\Auth\AuditLog;
use Agentator\Server\Auth\WorkerAuth;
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

$installationId = '';
foreach ($argv as $arg) {
    if (str_starts_with($arg, '--id=')) {
        $installationId = substr($arg, 5);
    }
}
if ($installationId === '') {
    fwrite(STDERR, "Usage: php apps/server/bin/revoke-worker.php --id=<installation-id>\n");
    exit(1);
}

$pdo = Database::connect($config);
$ok = (new WorkerAuth($pdo))->revoke($installationId);
(new AuditLog($pdo))->record('worker_revoke', 'owner', $ok ? 'ok' : 'missing', 'worker', null, [
    'installationId' => $installationId,
]);
echo $ok ? "Worker revoked\n" : "Worker not found\n";
exit($ok ? 0 : 1);
