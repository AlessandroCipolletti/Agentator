<?php

declare(strict_types=1);

use Agentator\Server\Backup\BackupService;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Storage\PrivateStorage;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$live = Database::connect($config);
$liveMigrator = new Migrator($live, $root . '/migrations');
$liveMigrator->migrate();

$drillRoot = sys_get_temp_dir() . '/agentator-restore-drill-' . bin2hex(random_bytes(4));
mkdir($drillRoot, 0700, true);
$backup = new BackupService($live);
$counts = $backup->dumpDatabase($drillRoot . '/mysql');
$storage = $config->storagePath($root);
if ($storage === null || !PrivateStorage::isSafe($storage, $root . '/public')) {
    fwrite(STDERR, "Private storage path is missing or public\n");
    exit(1);
}
$copiedAttachments = $backup->copyTree($storage, $drillRoot . '/attachments');

$journalDir = $drillRoot . '/journal';
mkdir($journalDir, 0700, true);
$journalPath = $journalDir . '/journal.sqlite';
$sqlite = new PDO('sqlite:' . $journalPath);
$sqlite->exec(
    'CREATE TABLE native_sessions (
        app_session_id TEXT PRIMARY KEY,
        native_session_id TEXT NOT NULL,
        adapter_version TEXT NOT NULL,
        auth_identity_ref TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )'
);
$sqlite->prepare(
    'INSERT INTO native_sessions (app_session_id, native_session_id, adapter_version, auth_identity_ref, updated_at)
     VALUES (:app, :native, :adapter, :auth, :updated)'
)->execute([
    'app' => 'app-fixture',
    'native' => 'native-fixture',
    'adapter' => '2.0.21',
    'auth' => 'cached-grok-login',
    'updated' => gmdate('c'),
]);
$sqlite = null;
file_put_contents($journalDir . '/worker.secret', "fixture-secret-must-not-copy\n");
file_put_contents($journalDir . '/auth.json', "{\"token\":\"fixture-must-not-copy\"}\n");

$nativeDir = $drillRoot . '/native-store';
mkdir($nativeDir, 0700, true);
file_put_contents($nativeDir . '/session.json', "{\"id\":\"fixture-native\"}\n");
file_put_contents($nativeDir . '/auth.json', "{\"token\":\"fixture-must-not-copy\"}\n");

$copiedJournal = $backup->copyTree($journalDir, $drillRoot . '/restored-journal');
$copiedNative = $backup->copyTree($nativeDir, $drillRoot . '/restored-native');
$secretCopied = is_file($drillRoot . '/restored-journal/worker.secret')
    || is_file($drillRoot . '/restored-journal/auth.json')
    || is_file($drillRoot . '/restored-native/auth.json');
$restoredJournal = new PDO('sqlite:' . $drillRoot . '/restored-journal/journal.sqlite');
$mapped = $restoredJournal->query("SELECT native_session_id FROM native_sessions WHERE app_session_id = 'app-fixture'")->fetchColumn();
$present = $backup->localContext($drillRoot . '/restored-journal/journal.sqlite', $drillRoot . '/restored-native');
unlink($drillRoot . '/restored-native/session.json');
rmdir($drillRoot . '/restored-native');
$missing = $backup->localContext($drillRoot . '/restored-journal/journal.sqlite', $drillRoot . '/restored-native');

$drillName = 'agentator_restore_drill';
$create = sprintf(
    'docker exec agentator-mariadb mariadb -uroot -p%s -e %s',
    escapeshellarg('local-dev-root-only'),
    escapeshellarg(
        "DROP DATABASE IF EXISTS `{$drillName}`; CREATE DATABASE `{$drillName}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; GRANT ALL ON `{$drillName}`.* TO 'agentator'@'%'; FLUSH PRIVILEGES;"
    ),
);
exec($create, $createOut, $createCode);
if ($createCode !== 0) {
    fwrite(STDERR, "Could not create a separate restore database. Drill stopped before touching the live schema.\n");
    exit(1);
}

$host = (string) $config->get('DB_HOST');
$port = (string) $config->get('DB_PORT', '3306');
$user = (string) $config->get('DB_USER');
$pass = (string) $config->get('DB_PASSWORD');
$drill = new PDO(
    sprintf('mysql:host=%s;port=%s;dbname=%s;charset=utf8mb4', $host, $port, $drillName),
    $user,
    $pass,
    [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC, PDO::ATTR_EMULATE_PREPARES => false],
);
$drill->exec("SET time_zone = '+00:00'");
$drillMigrator = new Migrator($drill, $root . '/migrations');
$drillMigrator->migrate();
$mismatch = [];
$restored = [];
$restoredAttachments = 0;
$dropCode = 1;
$drillSchema = $drillMigrator->currentVersion();
$restoreError = null;
try {
    $restored = (new BackupService($drill))->restoreDatabase($drillRoot . '/mysql');
    $restoredAttachments = (new BackupService($drill))->copyTree($drillRoot . '/attachments', $drillRoot . '/restored-attachments');
    foreach ($counts as $table => $count) {
        $actual = (int) $drill->query('SELECT COUNT(*) FROM `' . $table . '`')->fetchColumn();
        if ($actual !== $count) {
            $mismatch[] = $table . ':' . $count . '!=' . $actual;
        }
    }
} catch (Throwable $error) {
    $restoreError = $error->getMessage();
} finally {
    $drop = sprintf(
        'docker exec agentator-mariadb mariadb -uroot -p%s -e %s',
        escapeshellarg('local-dev-root-only'),
        escapeshellarg("DROP DATABASE IF EXISTS `{$drillName}`;"),
    );
    exec($drop, $dropOut, $dropCode);
}

$ok = $restoreError === null
    && $mismatch === []
    && $present['contextLoss'] === false
    && $missing['contextLoss'] === true
    && $missing['journalPresent'] === true
    && $mapped === 'native-fixture'
    && $secretCopied === false
    && $copiedJournal >= 1
    && $copiedNative >= 1
    && $restoredAttachments === $copiedAttachments
    && $dropCode === 0;

echo json_encode([
    'ok' => $ok,
    'tables' => count($counts),
    'attachments' => $copiedAttachments,
    'mismatch' => $mismatch,
    'journalMapping' => $mapped === 'native-fixture',
    'secretsExcluded' => $secretCopied === false,
    'nativePresent' => $present,
    'nativeMissing' => $missing,
    'replayedCommits' => 0,
    'replayedPrompts' => 0,
    'liveSchema' => $liveMigrator->currentVersion(),
    'drillSchema' => $drillSchema,
    'restoredTables' => count($restored),
    'restoreError' => $restoreError,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n";

exit($ok ? 0 : 1);
