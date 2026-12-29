<?php

declare(strict_types=1);

use Agentator\Server\Auth\AuditLog;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Storage\PrivateStorage;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$publicRoot = $root . '/public';
$storage = $config->storagePath($root);
if ($storage === null || !PrivateStorage::ensure($storage, $publicRoot)) {
    fwrite(STDERR, "Private storage path is missing or public\n");
    exit(1);
}

$name = 'Mac worker';
$version = '0.0.0';
$secretFile = $storage . '/worker.secret';
foreach ($argv as $arg) {
    if (str_starts_with($arg, '--name=')) {
        $name = substr($arg, 7);
    }
    if (str_starts_with($arg, '--version=')) {
        $version = substr($arg, 10);
    }
    if (str_starts_with($arg, '--secret-file=')) {
        $secretFile = substr($arg, 14);
    }
}

$pdo = Database::connect($config);
$enrolled = (new WorkerAuth($pdo))->enroll($name !== '' ? $name : 'Mac worker', $version !== '' ? $version : null);
(new AuditLog($pdo))->record('worker_enroll', 'owner', 'ok', 'worker', $enrolled['id'], [
    'installationId' => $enrolled['installationId'],
    'approvedName' => $name,
    'version' => $version,
]);

if (!PrivateStorage::isSafe(dirname($secretFile), $publicRoot)) {
    fwrite(STDERR, "Secret file must stay outside the public document root\n");
    exit(1);
}
if (file_put_contents($secretFile, $enrolled['secret'] . PHP_EOL, LOCK_EX) === false) {
    fwrite(STDERR, "Unable to write worker secret file\n");
    exit(1);
}
chmod($secretFile, 0600);

echo "WORKER_ID={$enrolled['installationId']}\n";
echo "WORKER_SECRET_REF=file:{$secretFile}\n";
echo "Worker secret written to a private file. Do not commit it.\n";
