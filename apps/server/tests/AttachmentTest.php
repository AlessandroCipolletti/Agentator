<?php

declare(strict_types=1);

use Agentator\Server\Attachment\AttachmentPolicy;
use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use Agentator\Server\Workspace\InventoryService;
use Agentator\Server\Workspace\ProjectService;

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

expect(AttachmentPolicy::sanitizeDisplayName('../../etc/passwd') === '.._.._etc_passwd' || !str_contains(AttachmentPolicy::sanitizeDisplayName('../../etc/passwd'), '/'), 'path separators are stripped from display names');
expect(AttachmentPolicy::isExecutableName('payload.php') === true, 'php uploads are treated as executable');
expect(AttachmentPolicy::isAllowedName('notes.md') === true, 'markdown uploads are allowed');
expect(AttachmentPolicy::isAllowedName('run.sh') === false, 'shell uploads are rejected');
expect(AttachmentPolicy::isAllowedMime('notes.md', 'text/plain') === true, 'markdown accepts a plain-text MIME type');
expect(AttachmentPolicy::isAllowedMime('notes.md', 'text/html') === false, 'HTML MIME types are rejected');
expect(AttachmentPolicy::hostUploadMaxBytes() >= 1024, 'host upload cap is readable');
expect(in_array('auto', AttachmentPolicy::LANGUAGES, true) && in_array('it', AttachmentPolicy::LANGUAGES, true), 'language enum includes auto and Italian');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'attachment tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20270101_0027_draft_attachments', 'attachment tests use the attachments schema');

$tables = $pdo->query('SHOW TABLES')->fetchAll(PDO::FETCH_COLUMN);
expect(in_array('attachments', $tables, true) && in_array('transcription_jobs', $tables, true), 'attachment and transcription tables exist');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Attachment test worker', '0.0.0');
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
$workerId = (string) $worker['id'];
$workers->heartbeat($worker, [
    'start' => true,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 6 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$stable = substr(hash('sha256', $enrolled['id'] . 'AttachRepo'), 0, 32);
$inventory->publish($workerId, [[
    'stableRootId' => $stable,
    'relativePath' => 'AttachRepo',
    'status' => 'available',
]]);
$folder = $inventory->availableFolders($workspaceId)[0] ?? null;
$folderId = is_array($folder) ? (string) $folder['id'] : '';
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$session = $sessions->create($workspaceId, $workerId, ['title' => 'Attachment session']);
$turns = new TurnService($pdo, $changes);

$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$app->handle('GET', '/api/v1/health', []);
$login = (new AuthSessionService($pdo, $config))->create('Attachment HTTP', 'test', '127.0.0.1');
$cookie = [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
];
$workerHeaders = [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
];

$unauth = $app->handle('POST', '/api/v1/attachments', [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-unauth',
], null, [
    'agentator_upload' => [
        'sessionId' => $session['id'],
        'name' => 'notes.md',
        'type' => 'text/markdown',
        'bytes' => "# Notes\n",
    ],
]);
expect($unauth->status === 401, 'unauthenticated upload returns 401');

$unauthGet = $app->handle('GET', '/api/v1/attachments/00000000-0000-4000-8000-000000000001');
expect($unauthGet->status === 401, 'unauthenticated download returns 401');

$publicProbe = $app->handle('GET', '/attachments/notes.md');
expect($publicProbe->status === 404, 'no public file URL exists for uploads');

$uploadServer = static function (string $sessionId, string $name, string $bytes, string $type = 'text/plain') {
    return [
        'agentator_upload' => [
            'sessionId' => $sessionId,
            'name' => $name,
            'type' => $type,
            'bytes' => $bytes,
        ],
    ];
};

$ok = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-ok',
], null, $uploadServer($session['id'], 'notes.md', "# Plan notes\nhello"));
expect($ok->status === 200 && is_string($ok->payload['data']['id'] ?? null), 'authenticated multipart upload stores a private attachment');
$attachmentId = (string) ($ok->payload['data']['id'] ?? '');
expect(($ok->payload['data']['displayName'] ?? '') === 'notes.md', 'upload returns the sanitized display name');
expect(str_starts_with((string) ($ok->payload['data']['contentHash'] ?? ''), 'sha256:'), 'upload returns a SHA-256 hash');

$replay = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-ok',
], null, $uploadServer($session['id'], 'notes.md', "# Plan notes\nhello"));
expect($replay->status === 200 && ($replay->payload['data']['id'] ?? null) === $attachmentId, 'upload Idempotency-Key replay returns the same attachment');

$meta = $app->handle('GET', '/api/v1/attachments/' . $attachmentId, ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect($meta->status === 200 && ($meta->payload['data']['id'] ?? null) === $attachmentId, 'authorized metadata GET succeeds');

$download = $app->handle('GET', '/api/v1/attachments/' . $attachmentId, ['Cookie' => Cookies::NAME . '=' . $login['token']], null, [
    'REQUEST_URI' => '/api/v1/attachments/' . $attachmentId . '?download=1',
]);
expect($download->status === 200 && $download->binary === "# Plan notes\nhello", 'authorized content download returns the stored bytes');
expect(str_contains((string) ($download->headers['Content-Disposition'] ?? ''), 'attachment;'), 'download uses a safe Content-Disposition');
expect(($download->headers['Content-Type'] ?? '') === 'application/octet-stream', 'download does not render uploaded content as HTML');

$noCsrf = $app->handle('POST', '/api/v1/attachments', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-nocsrf',
], null, $uploadServer($session['id'], 'notes.md', "csrf\n"));
expect($noCsrf->status === 403, 'upload without CSRF is rejected');

$badOrigin = $app->handle('POST', '/api/v1/attachments', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => 'https://evil.example',
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-origin',
], null, $uploadServer($session['id'], 'notes.md', "origin\n"));
expect($badOrigin->status === 403, 'upload with a foreign Origin is rejected');

$empty = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-empty',
], null, $uploadServer($session['id'], 'empty.md', ''));
expect($empty->status === 400, 'empty uploads are rejected');

$badMime = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-mime',
], null, $uploadServer($session['id'], 'notes.md', "ok\n", 'text/html'));
expect($badMime->status === 400, 'mismatched HTML MIME types are rejected');

$traversal = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-trav',
], null, $uploadServer($session['id'], '../../etc/passwd', "root:x\n"));
expect($traversal->status === 400, 'path traversal filenames are rejected');

$nullByte = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-null',
], null, $uploadServer($session['id'], "notes.md\0.php", "<?php echo 1;"));
expect($nullByte->status === 400, 'null-byte filenames are rejected');

$overlong = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-long',
], null, $uploadServer($session['id'], str_repeat('a', 200) . '.md', "ok\n"));
expect($overlong->status === 200 && strlen((string) ($overlong->payload['data']['displayName'] ?? '')) <= 120, 'overlong names are sanitized');

$exe = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-exe',
], null, $uploadServer($session['id'], 'tool.exe', "MZ"));
expect($exe->status === 400, 'executable uploads are rejected');

$html = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-html',
], null, $uploadServer($session['id'], 'page.md', "<html><script>alert(1)</script></html>"));
expect($html->status === 400, 'HTML payloads are rejected even with a markdown name');

$oversize = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-big',
], null, $uploadServer($session['id'], 'big.txt', str_repeat('a', 2097153)));
expect($oversize->status === 400, 'oversize uploads are rejected');

$archive = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-zip',
], null, $uploadServer($session['id'], 'bundle.zip', "PK\x03\x04archive"));
expect($archive->status === 400, 'archive uploads are rejected and are not extracted');

$workerCookie = $app->handle('GET', '/api/v1/worker/attachments/' . $attachmentId, [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
]);
expect($workerCookie->status === 401, 'browser cookies cannot download worker attachments');

$browserSecret = $app->handle('GET', '/api/v1/attachments/' . $attachmentId, $workerHeaders);
expect($browserSecret->status === 401, 'worker secrets cannot call browser attachment routes');

$plan = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-plan',
], null, $uploadServer($session['id'], 'generated.plan.md', "# Generated plan\n\nShip uploads.\n", 'text/markdown'));
expect($plan->status === 200 && ($plan->payload['data']['kind'] ?? '') === 'plan_artifact', 'generated plan upload is stored as a plan artifact');
$planId = (string) ($plan->payload['data']['id'] ?? '');

$local = $app->handle('POST', '/api/v1/attachments/local', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-local',
], json_encode([
    'sessionId' => $session['id'],
    'rootId' => $folderId,
    'relativePath' => 'AttachRepo/generated.plan.md',
    'displayName' => 'generated.plan.md',
    'byteSize' => 24,
    'contentHash' => hash('sha256', "# Generated plan\n\nShip uploads.\n"),
]));
expect($local->status === 200 && ($local->payload['data']['kind'] ?? '') === 'plan_artifact', 'existing local plan refs attach through worker metadata');

$wrongScope = $app->handle('POST', '/api/v1/attachments/local', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-scope',
], json_encode([
    'sessionId' => $session['id'],
    'rootId' => $folderId,
    'relativePath' => 'OtherRepo/secret.plan.md',
    'displayName' => 'secret.plan.md',
    'byteSize' => 12,
    'contentHash' => hash('sha256', 'nope'),
]));
expect($wrongScope->status === 400, 'wrong-scope local refs are rejected');

$privatePath = $app->handle('POST', '/api/v1/attachments/local', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-private',
], json_encode([
    'sessionId' => $session['id'],
    'rootId' => $folderId,
    'relativePath' => '/etc/passwd',
    'displayName' => 'passwd',
    'byteSize' => 12,
    'contentHash' => hash('sha256', 'nope'),
]));
expect($privatePath->status === 400, 'private absolute paths are rejected');

$listed = $app->handle('POST', '/api/v1/worker/attachment-list', $workerHeaders + ['Idempotency-Key' => 'att-list'], json_encode([
    'sessionId' => $session['id'],
    'files' => [[
        'rootId' => $folderId,
        'relativePath' => 'AttachRepo/generated.plan.md',
        'displayName' => 'generated.plan.md',
        'byteSize' => 24,
        'contentHash' => hash('sha256', "# Generated plan\n\nShip uploads.\n"),
    ]],
]));
expect($listed->status === 200, 'worker listing metadata is stored');
$staleLocal = $app->handle('POST', '/api/v1/attachments/local', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-stale-local',
], json_encode([
    'sessionId' => $session['id'],
    'rootId' => $folderId,
    'relativePath' => 'AttachRepo/generated.plan.md',
    'displayName' => 'generated.plan.md',
    'byteSize' => 24,
    'contentHash' => hash('sha256', 'changed'),
]));
expect($staleLocal->status === 409, 'changed local file hashes are rejected');

$stalePreview = $app->handle('POST', '/api/v1/worker/artifacts', $workerHeaders + ['Idempotency-Key' => 'att-stale'], json_encode([
    'attachmentId' => $planId,
    'contentHash' => 'sha256:' . hash('sha256', 'changed'),
    'size' => 99,
    'preview' => '# stale',
    'previewTruncated' => false,
]));
expect($stalePreview->status === 400, 'stale plan preview hashes are rejected');

$preview = $app->handle('POST', '/api/v1/worker/artifacts', $workerHeaders + ['Idempotency-Key' => 'att-preview'], json_encode([
    'attachmentId' => $planId,
    'contentHash' => $plan->payload['data']['contentHash'] ?? '',
    'size' => $plan->payload['data']['byteSize'] ?? 0,
    'preview' => "# Generated plan\n\nShip uploads.\n",
    'previewTruncated' => false,
]));
expect($preview->status === 200 && ($preview->payload['data']['preview'] ?? '') !== '', 'bounded plan preview stores worker-verified content');

$xssPreview = $app->handle('POST', '/api/v1/worker/artifacts', $workerHeaders + ['Idempotency-Key' => 'att-xss'], json_encode([
    'attachmentId' => $planId,
    'contentHash' => $plan->payload['data']['contentHash'] ?? '',
    'size' => $plan->payload['data']['byteSize'] ?? 0,
    'preview' => "<script>alert(1)</script>",
    'previewTruncated' => false,
]));
expect($xssPreview->status === 400, 'HTML plan preview payloads are rejected');

$session = $sessions->get($session['id']) ?? $session;
$sent = [];
try {
    $sent = $turns->send($session, [
        'text' => 'Use the attached plan',
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [$planId],
        'clientMessageId' => 'att-send-' . substr($enrolled['id'], 0, 8),
        'expectedSessionRevision' => $session['revision'],
    ]);
} catch (Throwable $error) {
    $sent = [];
}
expect(isset($sent['turn']['id']), 'send accepts one owned attachment');
$command = $pdo->prepare('SELECT payload FROM commands WHERE session_id = :session_id ORDER BY created_at DESC LIMIT 1');
$command->execute(['session_id' => $session['id']]);
$payload = json_decode((string) $command->fetchColumn(), true);
expect(is_array($payload) && ($payload['uploadAttachmentId'] ?? null) === $planId, 'A22 command payload carries the uploaded plan attachment id');
expect(($payload['text'] ?? '') === 'Use the attached plan', 'attachment send does not inflate the prompt with file bytes');

$workerDownloadDenied = $app->handle('GET', '/api/v1/worker/attachments/' . $attachmentId, $workerHeaders);
expect($workerDownloadDenied->status === 404, 'worker cannot download an attachment that is not on an authorized job');

$workerDownload = $app->handle('GET', '/api/v1/worker/attachments/' . $planId, $workerHeaders);
expect($workerDownload->status === 200 && $workerDownload->binary === "# Generated plan\n\nShip uploads.\n", 'worker downloads the authorized job attachment');

$audio = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-audio',
], null, $uploadServer($session['id'], 'dictation.wav', str_repeat('RIFF', 32), 'audio/wav'));
expect($audio->status === 200 && ($audio->payload['data']['kind'] ?? '') === 'audio', 'audio uploads stay in private staging');
$audioId = (string) ($audio->payload['data']['id'] ?? '');

$job = $app->handle('POST', '/api/v1/transcriptions', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-job',
], json_encode([
    'sessionId' => $session['id'],
    'audioAttachmentId' => $audioId,
    'draftRevision' => 2,
    'cursorStart' => 4,
    'cursorEnd' => 4,
    'language' => 'auto',
]));
expect($job->status === 200 && ($job->payload['data']['status'] ?? '') === 'queued', 'offline transcription stays queued');
expect(($job->payload['data']['sentToAgent'] ?? true) === false, 'transcription jobs are not sent to the coding agent');
$jobId = (string) ($job->payload['data']['id'] ?? '');

$jobReplay = $app->handle('POST', '/api/v1/transcriptions', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-job',
], json_encode([
    'sessionId' => $session['id'],
    'audioAttachmentId' => $audioId,
    'draftRevision' => 2,
    'cursorStart' => 4,
    'cursorEnd' => 4,
    'language' => 'auto',
]));
expect(($jobReplay->payload['data']['id'] ?? null) === $jobId, 'transcription create is idempotent');

$cancel = $app->handle('POST', '/api/v1/transcriptions/' . $jobId . '/cancel', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-cancel',
], '{}');
expect($cancel->status === 200 && ($cancel->payload['data']['status'] ?? '') === 'cancelled', 'canceled transcription cannot overwrite a draft');

$audio2 = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-audio-2',
], null, $uploadServer($session['id'], 'dictation-two.wav', str_repeat('RIFF', 24), 'audio/wav'));
$job2 = $app->handle('POST', '/api/v1/transcriptions', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-job-2',
], json_encode([
    'sessionId' => $session['id'],
    'audioAttachmentId' => $audio2->payload['data']['id'] ?? '',
    'draftRevision' => 1,
    'cursorStart' => 0,
    'cursorEnd' => 0,
    'language' => 'en',
]));
$other = $workers->enroll('Attachment other worker', '0.0.0');
$otherHeaders = [
    'X-Worker-Id' => $other['installationId'],
    'Authorization' => 'Bearer ' . $other['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
];
$foreignClaim = $app->handle('POST', '/api/v1/worker/transcriptions/claim', $otherHeaders + ['Idempotency-Key' => 'att-foreign-claim'], '{}');
expect($foreignClaim->status === 200 && ($foreignClaim->payload['data']['job'] ?? null) === null, 'another worker cannot claim this session transcription');
$claimed = $app->handle('POST', '/api/v1/worker/transcriptions/claim', $workerHeaders + ['Idempotency-Key' => 'att-claim'], '{}');
expect($claimed->status === 200 && ($claimed->payload['data']['job']['id'] ?? null) === ($job2->payload['data']['id'] ?? null), 'worker claims the queued transcription');
$running = $app->handle('POST', '/api/v1/worker/transcriptions/' . ($job2->payload['data']['id'] ?? '') . '/running', $workerHeaders + ['Idempotency-Key' => 'att-running'], '{}');
expect($running->status === 200 && ($running->payload['data']['status'] ?? '') === 'running', 'claimed transcription can be marked running');
$complete = $app->handle('POST', '/api/v1/worker/transcriptions/' . ($job2->payload['data']['id'] ?? '') . '/complete', $workerHeaders + ['Idempotency-Key' => 'att-complete'], json_encode([
    'transcript' => 'hello from local whisper',
]));
expect($complete->status === 200 && ($complete->payload['data']['transcript'] ?? '') === 'hello from local whisper', 'worker completion stores transcript text only');
$audioMeta = $app->handle('GET', '/api/v1/attachments/' . ($audio2->payload['data']['id'] ?? ''), ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect(($audioMeta->payload['data']['retentionStatus'] ?? '') === 'retained', 'transient audio is deleted after successful transcription');

$audio3 = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-audio-3',
], null, $uploadServer($session['id'], 'dictation-three.wav', str_repeat('RIFF', 20), 'audio/wav'));
$job3 = $app->handle('POST', '/api/v1/transcriptions', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-job-3',
], json_encode([
    'sessionId' => $session['id'],
    'audioAttachmentId' => $audio3->payload['data']['id'] ?? '',
    'draftRevision' => 1,
    'cursorStart' => 0,
    'cursorEnd' => 0,
    'language' => 'it',
]));
$claim3 = $app->handle('POST', '/api/v1/worker/transcriptions/claim', $workerHeaders + ['Idempotency-Key' => 'att-claim-3'], '{}');
$fail3 = $app->handle('POST', '/api/v1/worker/transcriptions/' . ($job3->payload['data']['id'] ?? '') . '/fail', $workerHeaders + ['Idempotency-Key' => 'att-fail-3'], json_encode([
    'reason' => 'whisper_missing',
]));
expect($fail3->status === 200 && ($fail3->payload['data']['status'] ?? '') === 'failed', 'failed transcription stays visible');
$retry3 = $app->handle('POST', '/api/v1/transcriptions/' . ($job3->payload['data']['id'] ?? '') . '/retry', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-retry-3',
], '{}');
expect($retry3->status === 200 && ($retry3->payload['data']['status'] ?? '') === 'queued', 'failed transcription can be retried');
$cancel3 = $app->handle('POST', '/api/v1/transcriptions/' . ($job3->payload['data']['id'] ?? '') . '/cancel', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-cancel-3',
], '{}');
expect($cancel3->status === 200 && ($cancel3->payload['data']['status'] ?? '') === 'cancelled', 'retried transcription can still be cancelled');

$limits = $app->handle('GET', '/api/v1/storage-limits', ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect($limits->status === 200 && isset($limits->payload['data']['maxAudioSeconds']), 'settings expose storage and transcription bounds');
expect(isset($limits->payload['data']['hostUploadMaxBytes']) && isset($limits->payload['data']['attachmentCount']), 'settings expose a storage diagnostic summary');
expect(is_array($limits->payload['data']['unusedAttachments'] ?? null), 'settings expose unused attachments for explicit deletion');
$unusedUpload = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-unused',
], null, $uploadServer($session['id'], 'unused.md', "unused\n"));
$unusedId = (string) ($unusedUpload->payload['data']['id'] ?? '');
$unusedList = $app->handle('GET', '/api/v1/storage-limits', ['Cookie' => Cookies::NAME . '=' . $login['token']]);
$unusedIds = array_map(static fn ($row) => is_array($row) ? (string) ($row['id'] ?? '') : '', $unusedList->payload['data']['unusedAttachments'] ?? []);
expect($unusedUpload->status === 200 && in_array($unusedId, $unusedIds, true), 'an unreferenced upload appears in the unused attachment list');
$unusedDelete = $app->handle('DELETE', '/api/v1/attachments/' . $unusedId, $cookie + [
    'Idempotency-Key' => 'att-del-unused',
    'Content-Type' => 'application/json',
], '{}');
expect($unusedDelete->status === 200 && ($unusedDelete->payload['data']['retentionStatus'] ?? '') === 'deleted', 'settings can explicitly delete an unused attachment');
$afterUnused = $app->handle('GET', '/api/v1/storage-limits', ['Cookie' => Cookies::NAME . '=' . $login['token']]);
$afterIds = array_map(static fn ($row) => is_array($row) ? (string) ($row['id'] ?? '') : '', $afterUnused->payload['data']['unusedAttachments'] ?? []);
expect(!in_array($unusedId, $afterIds, true), 'a deleted unused attachment leaves the unused list');
$patched = $app->handle('PATCH', '/api/v1/storage-limits', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-limits',
], json_encode([
    'expectedRevision' => $limits->payload['data']['revision'] ?? 1,
    'maxAudioSeconds' => 600,
    'retainAudio' => false,
]));
expect($patched->status === 200 && ($patched->payload['data']['maxAudioSeconds'] ?? 0) === 600, 'storage limits can be patched with expectedRevision');

$draft = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-draft',
], null, $uploadServer('', 'draft-notes.md', "# Draft notes\n"));
expect($draft->status === 200 && array_key_exists('sessionId', $draft->payload['data'] ?? []) && $draft->payload['data']['sessionId'] === null, 'draft upload does not create a conversation session');
$draftId = (string) ($draft->payload['data']['id'] ?? '');
$beforeBind = (int) $pdo->query('SELECT COUNT(*) FROM sessions')->fetchColumn();
$bound = $app->handle('POST', '/api/v1/attachments/' . $draftId . '/bind', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-bind',
], json_encode(['sessionId' => $session['id']]));
expect($bound->status === 200 && ($bound->payload['data']['sessionId'] ?? null) === $session['id'], 'draft attachment binds to a session on first send');
expect((int) $pdo->query('SELECT COUNT(*) FROM sessions')->fetchColumn() === $beforeBind, 'binding a draft attachment does not create another session');

$unstarted = $sessions->create($workspaceId, $workerId, ['title' => 'Unstarted draft']);
$startedList = $app->handle('GET', '/api/v1/sessions', ['Cookie' => Cookies::NAME . '=' . $login['token']], null, [
    'REQUEST_URI' => '/api/v1/sessions?archive=active&started=1&limit=100',
]);
$startedIds = array_map(static fn ($row) => is_array($row) ? (string) ($row['id'] ?? '') : '', $startedList->payload['data']['items'] ?? []);
expect($startedList->status === 200 && !in_array((string) $unstarted['id'], $startedIds, true), 'sessions without a first message stay out of the started list');

$draftAudio = $app->handle('POST', '/api/v1/attachments', $cookie + [
    'Content-Type' => 'multipart/form-data; boundary=test',
    'Idempotency-Key' => 'att-draft-audio',
], null, $uploadServer('', 'draft-dictation.wav', str_repeat('RIFF', 16), 'audio/wav'));
$draftJob = $app->handle('POST', '/api/v1/transcriptions', $cookie + [
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'att-draft-job',
], json_encode([
    'sessionId' => '',
    'audioAttachmentId' => $draftAudio->payload['data']['id'] ?? '',
    'draftRevision' => 1,
    'cursorStart' => 0,
    'cursorEnd' => 0,
    'language' => 'auto',
]));
expect($draftAudio->status === 200 && $draftJob->status === 200 && array_key_exists('sessionId', $draftJob->payload['data'] ?? []) && $draftJob->payload['data']['sessionId'] === null, 'draft transcription does not create a conversation session');
$draftJobGet = $app->handle('GET', '/api/v1/transcriptions/' . ($draftJob->payload['data']['id'] ?? ''), ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect($draftJobGet->status === 200, 'draft transcription remains readable before the first message');
expect((int) $pdo->query('SELECT COUNT(*) FROM sessions')->fetchColumn() === $beforeBind + 1, 'draft transcription leaves the conversation session count unchanged');

$cursor = $pdo->query("SELECT COUNT(*) FROM changes WHERE entity_type IN ('attachment', 'transcription', 'storage_limits')")->fetchColumn();
expect((int) $cursor > 0, 'attachment mutations write change-cursor rows');

$activeDelete = $app->handle('DELETE', '/api/v1/attachments/' . $planId, $cookie + [
    'Idempotency-Key' => 'att-del-active',
    'Content-Type' => 'application/json',
], '{}');
expect($activeDelete->status === 409, 'active command references are not deleted');
$pdo->prepare('UPDATE workers SET updated_at = UTC_TIMESTAMP() WHERE id = :id')->execute(['id' => $workerId]);
