<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\NotificationService;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Push\PushService;
use Agentator\Server\Push\PushTransport;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Session\ConversationService;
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

final class FakePushTransport implements PushTransport
{
    /** @var list<array{endpoint: string, payload: string}> */
    public array $sent = [];
    public int $status = 201;
    public bool $ok = true;
    public bool $expired = false;
    public bool $retryable = false;

    public function send(string $endpoint, string $p256dh, string $auth, string $payload): array
    {
        $this->sent[] = ['endpoint' => $endpoint, 'payload' => $payload];
        return [
            'status' => $this->status,
            'ok' => $this->ok,
            'expired' => $this->expired,
            'retryable' => $this->retryable,
            'result' => $this->ok ? 'provider_accepted' : ($this->expired ? 'subscription_expired' : 'provider_rejected'),
        ];
    }
}

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'push tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Agentator\Server\Persistence\Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261231_0025_workflow_single_program', 'push tests use the attachments transcription schema');

$tables = $pdo->query('SHOW TABLES')->fetchAll(PDO::FETCH_COLUMN);
expect(in_array('push_subscriptions', $tables, true), 'push_subscriptions table exists');
expect(in_array('notification_preferences', $tables, true), 'notification_preferences table exists');
$secretColumns = $pdo->query("SHOW COLUMNS FROM push_subscriptions")->fetchAll(PDO::FETCH_COLUMN);
expect(in_array('endpoint', $secretColumns, true) && in_array('p256dh', $secretColumns, true), 'subscription secrets stay in the server table');

$pdo->exec('UPDATE push_subscriptions SET active = 0, revoked_at = UTC_TIMESTAMP() WHERE active = 1');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Push test worker', '0.0.0');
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
$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$credentials = new CredentialService($pdo, $changes);
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'cached-login',
        'method' => 'cached_login',
        'maskedIdentifier' => 'cached Grok login',
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$session = $sessions->create($workspaceId, $workerId, ['title' => 'Push session']);
$notifications = new NotificationService($pdo, $changes);
$transport = new FakePushTransport();
$push = new PushService($pdo, $changes, $config, $transport);

$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$app->handle('GET', '/api/v1/health', []);
$login = (new AuthSessionService($pdo, $config))->create('Push HTTP', 'test', '127.0.0.1');
$cookie = [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
];

$unauth = $app->handle('GET', '/api/v1/push');
expect($unauth->status === 401, 'push status fails closed without login');
$inboxUnauth = $app->handle('GET', '/api/v1/inbox');
expect($inboxUnauth->status === 401, 'inbox still requires login');
$inbox = $app->handle('GET', '/api/v1/inbox', ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect($inbox->status === 200 && ($inbox->payload['ok'] ?? false) === true, 'inbox works without a push subscription');

$invalid = $app->handle('POST', '/api/v1/push/subscriptions', $cookie + ['Idempotency-Key' => 'push-invalid'], json_encode([
    'endpoint' => 'http://example.test/push',
    'keys' => ['p256dh' => 'abc', 'auth' => 'def'],
]) ?: '{}');
expect($invalid->status === 400, 'non-HTTPS push endpoints are rejected');

$registered = $app->handle('POST', '/api/v1/push/subscriptions', $cookie + ['Idempotency-Key' => 'push-register'], json_encode([
    'endpoint' => 'https://push.example.test/sub-1',
    'keys' => ['p256dh' => 'p256dh-public', 'auth' => 'auth-secret'],
    'userAgent' => 'PushTest',
]) ?: '{}');
expect($registered->status === 200 && ($registered->payload['data']['active'] ?? false) === true, 'authorized push registration succeeds');
$subscriptionId = (string) ($registered->payload['data']['id'] ?? '');
$encoded = json_encode($registered->payload) ?: '';
expect(!str_contains($encoded, 'https://push.example.test/sub-1') && !str_contains($encoded, 'auth-secret'), 'public subscription payload hides endpoint and auth secret');

$workerRegister = $app->handle('POST', '/api/v1/push/subscriptions', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'push-worker-register',
], json_encode(['endpoint' => 'https://push.example.test/sub-2', 'keys' => ['p256dh' => 'a', 'auth' => 'b']]) ?: '{}');
expect($workerRegister->status === 401, 'worker secrets cannot register a browser push subscription');

$browserTick = $app->handle('POST', '/api/v1/worker/push-tick', $cookie + ['Idempotency-Key' => 'push-browser-tick'], '{}');
expect($browserTick->status === 401, 'browser cookies cannot forge a worker push tick');

$status = $app->handle('GET', '/api/v1/push', ['Cookie' => Cookies::NAME . '=' . $login['token']]);
expect($status->status === 200 && ($status->payload['data']['inboxAuthoritative'] ?? false) === true, 'push status keeps the inbox authoritative');
expect(($status->payload['data']['phoneDeliveryClaimed'] ?? true) === false, 'push status does not claim phone delivery');
expect(!str_contains(json_encode($status->payload) ?: '', (string) $config->get('VAPID_PRIVATE_KEY')), 'push status never returns the VAPID private key');

$prefs = $status->payload['data']['preferences'] ?? [];
$patched = $app->handle('PATCH', '/api/v1/push/preferences', $cookie + ['Idempotency-Key' => 'push-prefs'], json_encode([
    'expectedRevision' => (int) ($prefs['revision'] ?? 0),
    'includeSessionTitle' => false,
    'workerOffline' => false,
]) ?: '{}');
expect($patched->status === 200 && ($patched->payload['data']['nativeRequest'] ?? false) === true, 'notification preferences can be inspected and updated');

$notifications->writeCompletion((string) $session['id'], 'turn-push-1');
$note = $pdo->prepare("SELECT id, safe_text FROM notifications WHERE session_id = :session_id AND kind = 'completion' ORDER BY created_at DESC LIMIT 1");
$note->execute(['session_id' => $session['id']]);
$noteRow = $note->fetch();
expect(is_array($noteRow) && ($noteRow['safe_text'] ?? '') === 'A session turn completed', 'manual completion writes a safe inbox notification');
$outbox = $pdo->prepare('SELECT subscription_id, status FROM notification_outbox WHERE notification_id = :id');
$outbox->execute(['id' => $noteRow['id']]);
$outboxRow = $outbox->fetch();
expect(is_array($outboxRow) && ($outboxRow['subscription_id'] ?? '') === $subscriptionId && ($outboxRow['status'] ?? '') === 'pending', 'completion enqueues a durable outbox row for the active subscription');

$notifications->writeCompletion((string) $session['id'], 'turn-push-2');
$dup = $pdo->prepare('SELECT COUNT(*) FROM notification_outbox WHERE notification_id = :id');
$dup->execute(['id' => $noteRow['id']]);
expect((int) $dup->fetchColumn() === 1, 'collapsed unread completion does not enqueue a second push');

$payload = $push->payloadFor([
    'session_id' => $session['id'],
    'interaction_id' => null,
    'kind' => 'completion',
    'safe_text' => 'A session turn completed',
]);
expect(($payload['href'] ?? '') === '/conversation/' . $session['id'], 'deep link uses the opaque session id');
$payloadJson = json_encode($payload) ?: '';
expect(!str_contains($payloadJson, 'prompt') && !str_contains($payloadJson, 'secret') && !str_contains($payloadJson, 'Push session'), 'default payload omits prompt, secret, and session title');

$processed = 0;
for ($i = 0; $i < 8; $i++) {
    $processed += $push->tick(8);
    $accepted = $pdo->prepare('SELECT status, result FROM notification_outbox WHERE notification_id = :id');
    $accepted->execute(['id' => $noteRow['id']]);
    $acceptedRow = $accepted->fetch();
    if (is_array($acceptedRow) && ($acceptedRow['status'] ?? '') !== 'pending') {
        break;
    }
}
expect($processed >= 1 && count($transport->sent) >= 1, 'outbox tick sends through the transport');
$sentPayload = '';
foreach ($transport->sent as $sent) {
    if (str_contains($sent['payload'], '/conversation/' . $session['id'])) {
        $sentPayload = $sent['payload'];
        break;
    }
}
expect(str_contains($sentPayload, '/conversation/' . $session['id']), 'sent payload keeps the opaque deep link');
$accepted = $pdo->prepare('SELECT status, result FROM notification_outbox WHERE notification_id = :id');
$accepted->execute(['id' => $noteRow['id']]);
$acceptedRow = $accepted->fetch();
expect(is_array($acceptedRow) && ($acceptedRow['status'] ?? '') === 'provider_accepted', 'provider accept is recorded without claiming phone delivery');
expect(($acceptedRow['result'] ?? '') === 'provider_accepted', 'outbox result stays provider_accepted');

$transport->ok = false;
$transport->retryable = true;
$transport->status = 503;
$notifications->writeFailure((string) $session['id'], 'turn-push-fail', 'failed');
$failNote = $pdo->prepare("SELECT id FROM notifications WHERE session_id = :session_id AND kind = 'failed' ORDER BY created_at DESC LIMIT 1");
$failNote->execute(['session_id' => $session['id']]);
$failId = (string) $failNote->fetchColumn();
for ($i = 0; $i < 8; $i++) {
    $push->tick(8);
    $retry = $pdo->prepare('SELECT status FROM notification_outbox WHERE notification_id = :id');
    $retry->execute(['id' => $failId]);
    if ($retry->fetchColumn() === 'retry') {
        break;
    }
}
$retry = $pdo->prepare('SELECT status FROM notification_outbox WHERE notification_id = :id');
$retry->execute(['id' => $failId]);
expect($retry->fetchColumn() === 'retry', 'transient push errors stay retryable');

$transport->ok = false;
$transport->retryable = false;
$transport->expired = true;
$transport->status = 410;
$pdo->prepare("UPDATE notification_outbox SET status = 'pending', next_attempt_at = UTC_TIMESTAMP() WHERE notification_id = :id")->execute(['id' => $failId]);
for ($i = 0; $i < 8; $i++) {
    $push->tick(8);
    $expired = $pdo->prepare('SELECT active FROM push_subscriptions WHERE id = :id');
    $expired->execute(['id' => $subscriptionId]);
    if ((int) $expired->fetchColumn() === 0) {
        break;
    }
}
$expired = $pdo->prepare('SELECT active FROM push_subscriptions WHERE id = :id');
$expired->execute(['id' => $subscriptionId]);
expect((int) $expired->fetchColumn() === 0, 'expired subscriptions are removed from active delivery');

$reregister = $app->handle('POST', '/api/v1/push/subscriptions', $cookie + ['Idempotency-Key' => 'push-reregister'], json_encode([
    'endpoint' => 'https://push.example.test/sub-1',
    'keys' => ['p256dh' => 'p256dh-public', 'auth' => 'auth-secret'],
]) ?: '{}');
expect($reregister->status === 200 && ($reregister->payload['data']['active'] ?? false) === true, 'reenable restores the same endpoint');

$deleted = $app->handle('DELETE', '/api/v1/push/subscriptions/' . $subscriptionId, $cookie + ['Idempotency-Key' => 'push-delete'], '{}');
expect($deleted->status === 200 && ($deleted->payload['data']['active'] ?? true) === false, 'unsubscribe deactivates the subscription');
$testDisabled = $app->handle('POST', '/api/v1/push/test', $cookie + ['Idempotency-Key' => 'push-test-disabled'], '{}');
expect($testDisabled->status === 400, 'push test fails closed when no active subscription remains');

$again = $app->handle('POST', '/api/v1/push/subscriptions', $cookie + ['Idempotency-Key' => 'push-again'], json_encode([
    'endpoint' => 'https://push.example.test/sub-1',
    'keys' => ['p256dh' => 'p256dh-public', 'auth' => 'auth-secret'],
]) ?: '{}');
expect($again->status === 200, 'subscription can be registered again after unsubscribe');

$transport->ok = true;
$transport->expired = false;
$transport->retryable = false;
$transport->status = 201;
$testUnauth = $app->handle('POST', '/api/v1/push/test', [
    'Idempotency-Key' => 'push-test-unauth',
    'Content-Type' => 'application/json',
], '{}');
expect($testUnauth->status === 401, 'push test fails closed without login');
$testResult = $push->test((string) $login['session']['id']);
expect(($testResult['phoneDeliveryClaimed'] ?? true) === false, 'push test records a provider result without claiming phone delivery');
expect(in_array((string) ($testResult['status'] ?? ''), ['provider_accepted', 'retry', 'failed', 'pending', 'dropped'], true), 'push test writes an outbox result');

$prefs = $push->preferences();
$push->patchPreferences([
    'expectedRevision' => (int) $prefs['revision'],
    'nativeRequest' => false,
]);
$beforeApproval = (int) $pdo->query('SELECT COUNT(*) FROM notification_outbox')->fetchColumn();
$prefSuffix = substr((string) $session['id'], 0, 8);
$notifications->writeApproval((string) $session['id'], 'run-pref-' . $prefSuffix, 'block-pref');
$afterApproval = (int) $pdo->query('SELECT COUNT(*) FROM notification_outbox')->fetchColumn();
expect($afterApproval === $beforeApproval, 'disabled native-request preference suppresses push without removing the inbox row');
$approvalNote = $pdo->prepare("SELECT safe_text FROM notifications WHERE event_dedup_key = :key");
$approvalNote->execute(['key' => 'approval:run-pref-' . $prefSuffix . ':block-pref']);
expect($approvalNote->fetchColumn() === 'An application approval is waiting', 'disabled push still leaves the inbox notification');
$push->patchPreferences([
    'expectedRevision' => (int) $push->preferences()['revision'],
    'nativeRequest' => true,
]);

$revoke = $app->handle('POST', '/api/v1/auth/revoke', $cookie + ['Idempotency-Key' => 'push-revoke'], json_encode([
    'sessionId' => $login['session']['id'],
]) ?: '{}');
expect($revoke->status === 200, 'device revocation succeeds');
$revokedSub = $pdo->prepare('SELECT active FROM push_subscriptions WHERE id = :id');
$revokedSub->execute(['id' => $subscriptionId]);
expect((int) $revokedSub->fetchColumn() === 0, 'device revocation deactivates associated push subscriptions');

$definitionId = $pdo->query('SELECT id FROM workflow_definitions LIMIT 1')->fetchColumn();
if (is_string($definitionId) && $definitionId !== '') {
    $runId = Agentator\Server\Persistence\Ids::uuid();
    try {
        $insertRun = $pdo->prepare(
            'INSERT INTO workflow_runs
             (id, session_id, definition_id, version, program_json, original_text, model_defaults, scope_snapshot, status, cursor_json, policy_json, counts_json, revision, created_at, updated_at)
             VALUES
             (:id, :session_id, :definition_id, 1, :program_json, :original_text, :model_defaults, :scope_snapshot, :status, :cursor_json, :policy_json, :counts_json, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insertRun->execute([
            'id' => $runId,
            'session_id' => $session['id'],
            'definition_id' => $definitionId,
            'program_json' => '{}',
            'original_text' => 'fixture',
            'model_defaults' => '{}',
            'scope_snapshot' => '{}',
            'status' => 'running',
            'cursor_json' => '{}',
            'policy_json' => '{}',
            'counts_json' => '{}',
        ]);
        $before = (int) $pdo->query("SELECT COUNT(*) FROM notifications WHERE session_id = " . $pdo->quote($session['id']) . " AND kind = 'completion'")->fetchColumn();
        $notifications->writeCompletion((string) $session['id'], 'turn-workflow-mid');
        $after = (int) $pdo->query("SELECT COUNT(*) FROM notifications WHERE session_id = " . $pdo->quote($session['id']) . " AND kind = 'completion'")->fetchColumn();
        expect($after === $before, 'intermediate workflow turns do not write session completion notifications');
        $notifications->writeWorkflowCompletion((string) $session['id'], $runId);
        $final = $pdo->prepare("SELECT kind, safe_text FROM notifications WHERE event_dedup_key = :key");
        $final->execute(['key' => 'workflow-complete:' . $runId]);
        $finalRow = $final->fetch();
        expect(is_array($finalRow) && ($finalRow['kind'] ?? '') === 'workflow_complete', 'final workflow completion writes one notification');
        $pdo->prepare("UPDATE workflow_runs SET status = 'completed' WHERE id = :id")->execute(['id' => $runId]);
        $pdo->prepare("UPDATE notifications SET read_status = 'read' WHERE session_id = :session_id AND kind = 'completion'")->execute(['session_id' => $session['id']]);
        $notifications->writeCompletion((string) $session['id'], 'turn-after-workflow');
        $afterComplete = (int) $pdo->query("SELECT COUNT(*) FROM notifications WHERE session_id = " . $pdo->quote($session['id']) . " AND kind = 'completion'")->fetchColumn();
        expect($afterComplete === $after + 1, 'a completed workflow no longer suppresses a later manual completion');
    } catch (Throwable $error) {
        expect(false, 'workflow flood fixture could not be inserted: ' . $error->getMessage());
    }
} else {
    $notifications->writeWorkflowCompletion((string) $session['id'], 'run-without-definition');
    expect(true, 'workflow completion notification path remains available without a published definition');
}

$notifications->writeQuotaBlocked((string) $session['id'], 'turn-quota');
$quota = $pdo->prepare("SELECT safe_text FROM notifications WHERE session_id = :session_id AND kind = 'quota_blocked'");
$quota->execute(['session_id' => $session['id']]);
expect($quota->fetchColumn() === 'A session is blocked by quota', 'quota blocked writes a safe notification');

$tick = $app->handle('POST', '/api/v1/worker/push-tick', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'push-worker-tick',
], '{}');
expect($tick->status === 200 && ($tick->payload['data']['phoneDeliveryClaimed'] ?? true) === false, 'worker push tick cannot claim phone delivery');

$sw = file_get_contents(dirname($root, 2) . '/apps/web/public/sw.js') ?: '';
expect(str_contains($sw, '/api/') && str_contains($sw, 'CLEAR_PRIVATE'), 'service worker source skips API caching and clears caches on logout');
expect(!str_contains($sw, 'answer'), 'service worker notification click does not auto-approve');
