<?php

declare(strict_types=1);

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$type = 'fixture.echo';
$message = 'fixture';
$dedup = 'fixture.echo:' . bin2hex(random_bytes(8));
$installationId = null;
foreach ($argv as $arg) {
    if (str_starts_with($arg, '--type=')) {
        $type = substr($arg, 7);
    }
    if (str_starts_with($arg, '--message=')) {
        $message = substr($arg, 10);
    }
    if (str_starts_with($arg, '--dedup=')) {
        $dedup = substr($arg, 8);
    }
    if (str_starts_with($arg, '--installation-id=')) {
        $installationId = substr($arg, 18);
    }
}

$pdo = Database::connect($config);
$auth = new WorkerAuth($pdo);
$worker = $auth->primaryWorker();
if (is_string($installationId) && $installationId !== '') {
    $statement = $pdo->prepare("SELECT * FROM workers WHERE installation_id = :installation_id AND status = 'enrolled' LIMIT 1");
    $statement->execute(['installation_id' => $installationId]);
    $row = $statement->fetch();
    $worker = is_array($row) ? $row : null;
}
if ($worker === null) {
    fwrite(STDERR, "No enrolled worker\n");
    exit(1);
}

$queue = new CommandQueue($pdo, new ChangeLog($pdo));
$queue->ensureWorkspace((string) $worker['id']);
try {
    $command = $queue->enqueue((string) $worker['id'], $type, ['message' => $message], $dedup);
} catch (InvalidArgumentException) {
    fwrite(STDERR, "Unauthorized command type\n");
    exit(1);
}

echo json_encode($command, JSON_UNESCAPED_SLASHES) . PHP_EOL;
