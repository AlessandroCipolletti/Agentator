<?php

declare(strict_types=1);

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Persistence\Migrator;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();

$template = $pdo->query('SELECT * FROM sessions ORDER BY created_at DESC LIMIT 1')->fetch();
$sessionCount = (int) $pdo->query('SELECT COUNT(*) FROM sessions')->fetchColumn();
if (is_array($template) && $sessionCount < 40) {
    $insert = $pdo->prepare(
        'INSERT INTO sessions
         (id, project_id, workspace_id, worker_id, scope_snapshot, scope_revision, title, mode_default, model_default,
          profile_alias, native_session_ref, state, revision, last_activity_at, archived_at, created_at, updated_at)
         VALUES
         (:id, :project_id, :workspace_id, :worker_id, :scope_snapshot, :scope_revision, :title, :mode_default, :model_default,
          :profile_alias, NULL, :state, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())'
    );
    for ($i = $sessionCount; $i < 40; $i++) {
        $insert->execute([
            'id' => Ids::uuid(),
            'project_id' => $template['project_id'],
            'workspace_id' => $template['workspace_id'],
            'worker_id' => $template['worker_id'],
            'scope_snapshot' => $template['scope_snapshot'],
            'scope_revision' => $template['scope_revision'],
            'title' => 'Profile session ' . $i,
            'mode_default' => $template['mode_default'] ?? 'agent',
            'model_default' => $template['model_default'] ?? 'grok-4.7',
            'profile_alias' => $template['profile_alias'],
            'state' => 'idle',
        ]);
    }
}

$profileSession = (string) $pdo->query(
    'SELECT session_id FROM messages GROUP BY session_id ORDER BY COUNT(*) DESC LIMIT 1'
)->fetchColumn();
if ($profileSession === '') {
    $profileSession = (string) $pdo->query('SELECT id FROM sessions ORDER BY last_activity_at DESC LIMIT 1')->fetchColumn();
}

$existingTurns = $profileSession !== ''
    ? (int) $pdo->query('SELECT COUNT(*) FROM messages WHERE session_id = ' . $pdo->quote($profileSession))->fetchColumn()
    : 0;
if ($profileSession !== '' && $existingTurns < 80) {
    $message = $pdo->prepare(
        'INSERT INTO messages
         (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
         VALUES
         (:id, :session_id, :sequence, :role, :origin, :content, NULL, :client_message_id, NULL, NULL, :final_status, UTC_TIMESTAMP())'
    );
    for ($sequence = $existingTurns + 1; $sequence <= 80; $sequence++) {
        $message->execute([
            'id' => Ids::uuid(),
            'session_id' => $profileSession,
            'sequence' => $sequence,
            'role' => $sequence % 2 === 0 ? 'assistant' : 'owner',
            'origin' => 'manual',
            'content' => 'Profile metadata turn ' . $sequence,
            'client_message_id' => 'profile-' . $sequence . '-' . substr(Ids::uuid(), 0, 8),
            'final_status' => 'completed',
        ]);
    }
}

function timed(PDO $pdo, string $sql, array $params = []): array
{
    $start = hrtime(true);
    $statement = $pdo->prepare($sql);
    $statement->execute($params);
    $rows = $statement->fetchAll() ?: [];
    return ['rows' => count($rows), 'ms' => round((hrtime(true) - $start) / 1_000_000, 3)];
}

function explain(PDO $pdo, string $sql): array
{
    $rows = $pdo->query('EXPLAIN ' . $sql)->fetchAll() ?: [];
    $keys = [];
    foreach ($rows as $row) {
        $keys[] = [
            'table' => $row['table'] ?? null,
            'type' => $row['type'] ?? null,
            'key' => $row['key'] ?? null,
            'rows' => $row['rows'] ?? null,
        ];
    }
    return $keys;
}

$report = [
    'schema' => $migrator->currentVersion(),
    'sessions' => (int) $pdo->query('SELECT COUNT(*) FROM sessions')->fetchColumn(),
    'messages' => (int) $pdo->query('SELECT COUNT(*) FROM messages')->fetchColumn(),
    'profileSessionMessages' => $profileSession !== ''
        ? (int) $pdo->query('SELECT COUNT(*) FROM messages WHERE session_id = ' . $pdo->quote($profileSession))->fetchColumn()
        : 0,
    'memoryBytes' => memory_get_usage(true),
    'peakMemoryBytes' => memory_get_peak_usage(true),
    'queries' => [
        'queue' => timed($pdo, "SELECT id FROM commands WHERE status = 'queued' AND next_attempt_at <= UTC_TIMESTAMP() ORDER BY created_at ASC LIMIT 20"),
        'sessionMessages' => timed($pdo, 'SELECT id, sequence FROM messages WHERE session_id = :session_id ORDER BY sequence ASC LIMIT 50', ['session_id' => $profileSession]),
        'pendingInteractions' => timed($pdo, "SELECT id FROM interactions WHERE state = 'pending' ORDER BY issued_at ASC LIMIT 50"),
        'workerHeartbeat' => timed($pdo, 'SELECT id, heartbeat_at FROM workers ORDER BY heartbeat_at DESC LIMIT 5'),
        'workflowRuns' => timed($pdo, "SELECT id FROM workflow_runs WHERE status IN ('running', 'waiting') ORDER BY updated_at DESC LIMIT 20"),
        'changes' => timed($pdo, 'SELECT cursor_id FROM changes WHERE cursor_id > 0 ORDER BY cursor_id ASC LIMIT 200'),
        'sessionList' => timed($pdo, 'SELECT id FROM sessions WHERE archived_at IS NULL ORDER BY last_activity_at DESC LIMIT 50'),
        'longTranscript' => timed($pdo, 'SELECT id, sequence, CHAR_LENGTH(content) AS content_chars FROM messages WHERE session_id = :session_id ORDER BY sequence ASC LIMIT 200', ['session_id' => $profileSession]),
        'audioAttachments' => timed($pdo, "SELECT id, byte_size, mime_type FROM attachments WHERE kind = 'audio' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 50"),
        'transcriptionJobs' => timed($pdo, 'SELECT id, status, created_at, finished_at FROM transcription_jobs ORDER BY updated_at DESC LIMIT 50'),
        'outboxPending' => timed($pdo, "SELECT id FROM notification_outbox WHERE status IN ('pending', 'retry') ORDER BY next_attempt_at ASC LIMIT 20"),
    ],
    'plans' => [
        'queue' => explain($pdo, "SELECT id FROM commands WHERE status = 'queued' AND next_attempt_at <= UTC_TIMESTAMP() ORDER BY created_at ASC LIMIT 20"),
        'sessionMessages' => explain($pdo, 'SELECT id, sequence FROM messages WHERE session_id = ' . $pdo->quote($profileSession) . ' ORDER BY sequence ASC LIMIT 50'),
        'pendingInteractions' => explain($pdo, "SELECT id FROM interactions WHERE state = 'pending' ORDER BY issued_at ASC LIMIT 50"),
        'workerHeartbeat' => explain($pdo, 'SELECT id, heartbeat_at FROM workers ORDER BY heartbeat_at DESC LIMIT 5'),
        'workflowRuns' => explain($pdo, "SELECT id FROM workflow_runs WHERE status IN ('running', 'waiting') ORDER BY updated_at DESC LIMIT 20"),
        'audioAttachments' => explain($pdo, "SELECT id, byte_size, mime_type FROM attachments WHERE kind = 'audio' AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 50"),
        'transcriptionJobs' => explain($pdo, 'SELECT id, status, created_at, finished_at FROM transcription_jobs ORDER BY updated_at DESC LIMIT 50'),
    ],
    'longTranscriptChars' => $profileSession !== ''
        ? (int) $pdo->query('SELECT COALESCE(SUM(CHAR_LENGTH(content)), 0) FROM messages WHERE session_id = ' . $pdo->quote($profileSession))->fetchColumn()
        : 0,
    'audio' => [
        'attachments' => (int) $pdo->query("SELECT COUNT(*) FROM attachments WHERE kind = 'audio' AND deleted_at IS NULL")->fetchColumn(),
        'transcriptionJobs' => (int) $pdo->query('SELECT COUNT(*) FROM transcription_jobs')->fetchColumn(),
        'fiveMinuteMetadata' => false,
        'fiveMinuteSeconds' => 300,
    ],
    'resources' => [
        'php' => sampleProcess('php -S 127.0.0.1:8200'),
        'worker' => sampleProcess('cli.js start'),
    ],
];

$fiveMinute = ensureFiveMinuteAudioMetadata($pdo, $profileSession);
$report['audio']['fiveMinuteMetadata'] = $fiveMinute['present'];
$report['audio']['fiveMinuteQuery'] = $fiveMinute['query'];
$report['queries']['fiveMinuteAudio'] = $fiveMinute['query'];

echo json_encode($report, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n";

/** @return array{pid: int, rssKb: int, cpu: float}|null */
function sampleProcess(string $needle): ?array
{
    $lines = [];
    exec('ps -axo pid=,rss=,pcpu=,command=', $lines);
    foreach ($lines as $line) {
        if (!str_contains($line, $needle)) {
            continue;
        }
        if (!preg_match('/^\s*(\d+)\s+(\d+)\s+([0-9.]+)\s+/', $line, $matches)) {
            continue;
        }
        return [
            'pid' => (int) $matches[1],
            'rssKb' => (int) $matches[2],
            'cpu' => (float) $matches[3],
        ];
    }
    return null;
}

/** @return array{present: bool, query: array{rows: int, ms: float}} */
function ensureFiveMinuteAudioMetadata(PDO $pdo, string $sessionId): array
{
    $existing = $pdo->query(
        "SELECT id FROM attachments WHERE display_name = 'profile-5min-audio' LIMIT 1"
    )->fetchColumn();
    if (!is_string($existing) || $existing === '') {
        if ($sessionId === '') {
            return ['present' => false, 'query' => ['rows' => 0, 'ms' => 0.0]];
        }
        $attachmentId = Ids::uuid();
        $jobId = Ids::uuid();
        $insertAttachment = $pdo->prepare(
            'INSERT INTO attachments
             (id, kind, display_name, storage_key, local_root_id, local_relative_path, mime_type, byte_size, content_hash,
              session_id, run_id, auth_session_id, retention_status, preview_text, preview_truncated, revision, created_at, updated_at, deleted_at)
             VALUES
             (:id, :kind, :display_name, NULL, NULL, NULL, :mime_type, :byte_size, :content_hash,
              :session_id, NULL, NULL, :retention_status, :preview_text, 0, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insertAttachment->execute([
            'id' => $attachmentId,
            'kind' => 'audio',
            'display_name' => 'profile-5min-audio',
            'mime_type' => 'audio/mp4',
            'byte_size' => 480000,
            'content_hash' => hash('sha256', 'profile-5min-audio'),
            'session_id' => $sessionId,
            'retention_status' => 'deleted',
            'preview_text' => 'profile metadata for a 300-second recording',
        ]);
        $insertJob = $pdo->prepare(
            'INSERT INTO transcription_jobs
             (id, session_id, audio_attachment_id, draft_revision, cursor_start, cursor_end, language, status,
              transcript_text, error_summary, worker_id, revision, created_at, updated_at, finished_at)
             VALUES
             (:id, :session_id, :audio_attachment_id, 1, 0, 0, :language, :status,
              :transcript_text, NULL, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insertJob->execute([
            'id' => $jobId,
            'session_id' => $sessionId,
            'audio_attachment_id' => $attachmentId,
            'language' => 'en',
            'status' => 'completed',
            'transcript_text' => 'profile five-minute metadata',
        ]);
        $existing = $attachmentId;
    }
    $query = timed(
        $pdo,
        'SELECT a.id, a.byte_size, a.mime_type, t.status, t.created_at, t.finished_at
         FROM attachments a
         JOIN transcription_jobs t ON t.audio_attachment_id = a.id
         WHERE a.id = :id
         LIMIT 1',
        ['id' => $existing],
    );
    return ['present' => $query['rows'] === 1, 'query' => $query];
}
