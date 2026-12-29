<?php

declare(strict_types=1);

use Agentator\Server\Backup\BackupService;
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

$target = $argv[1] ?? '';
if ($target === '' || !str_starts_with($target, '/')) {
    fwrite(STDERR, "Usage: php apps/server/bin/backup.php /absolute/private/backup-dir\n");
    exit(1);
}

$storage = $config->storagePath($root);
if ($storage === null || !PrivateStorage::isSafe($storage, $root . '/public')) {
    fwrite(STDERR, "Private storage path is missing or public\n");
    exit(1);
}
$service = new BackupService(Database::connect($config));
$counts = $service->dumpDatabase($target . '/mysql');
$attachments = $service->copyTree($storage, $target . '/attachments');
$agentData = getenv('AGENT_DATA_DIR') ?: '';
$journal = 0;
$native = 0;
if (is_string($agentData) && str_starts_with($agentData, '/') && is_dir($agentData)) {
    $journal = $service->copyTree($agentData, $target . '/agent-data');
}
$nativeStore = getenv('GROK_HOME') ?: ((getenv('HOME') ?: '') . '/.grok');
if (is_string($nativeStore) && str_starts_with($nativeStore, '/') && is_dir($nativeStore)) {
    $native = $service->copyTree($nativeStore, $target . '/native-store');
}
echo 'Backed up ' . count($counts) . " tables, {$attachments} attachment files, {$journal} journal files, and {$native} native-store files\n";
echo "Secret files such as auth.json, worker secrets, and private keys were excluded.\n";
