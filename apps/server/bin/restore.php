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

$source = $argv[1] ?? '';
if ($source === '' || !str_starts_with($source, '/') || !is_dir($source . '/mysql')) {
    fwrite(STDERR, "Usage: php apps/server/bin/restore.php /absolute/private/backup-dir\n");
    exit(1);
}

$storage = $config->storagePath($root);
if ($storage === null || !PrivateStorage::ensure($storage, $root . '/public')) {
    fwrite(STDERR, "Private storage path is missing or public\n");
    exit(1);
}
$service = new BackupService(Database::connect($config));
$counts = $service->restoreDatabase($source . '/mysql');
$attachments = is_dir($source . '/attachments') ? $service->copyTree($source . '/attachments', $storage) : 0;
$agentData = getenv('AGENT_DATA_DIR') ?: '';
if (is_string($agentData) && str_starts_with($agentData, '/') && is_dir($source . '/agent-data')) {
    $service->copyTree($source . '/agent-data', $agentData);
}
$nativeStore = getenv('GROK_HOME') ?: ((getenv('HOME') ?: '') . '/.grok');
if (is_string($nativeStore) && str_starts_with($nativeStore, '/') && is_dir($source . '/native-store')) {
    $service->copyTree($source . '/native-store', $nativeStore);
}
$journal = is_string($agentData) && is_file($agentData . '/journal.sqlite')
    ? $agentData . '/journal.sqlite'
    : (is_file($source . '/agent-data/journal.sqlite')
        ? $source . '/agent-data/journal.sqlite'
        : (is_file($source . '/journal.sqlite') ? $source . '/journal.sqlite' : $source . '/journal/journal.sqlite'));
$native = is_string($nativeStore) && (is_dir($nativeStore) || is_file($nativeStore))
    ? $nativeStore
    : $source . '/native-store';
$context = $service->localContext($journal, $native);
echo 'Restored ' . count($counts) . " tables and {$attachments} attachment files\n";
echo $context['contextLoss']
    ? "Native store is missing. Remote history is restored. Start a fresh session handoff; do not replay commits or prompts.\n"
    : "Native store is present.\n";
