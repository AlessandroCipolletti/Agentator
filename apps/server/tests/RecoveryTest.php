<?php

declare(strict_types=1);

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
use Agentator\Server\Queue\RecoveryService;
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

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'recovery tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261231_0025_workflow_single_program', 'dispatch recovery migration applied');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Recovery test worker', '0.0.0');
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
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]) ?? $worker;

$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$inventory->publish($workerId, [[
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'RecoveryRepo'), 0, 32),
    'relativePath' => 'RecoveryRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$recovery = new RecoveryService($pdo, $changes, $queue, $turns);
$suffix = substr($enrolled['id'], 0, 8);

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Recovery ' . $suffix]);
$first = $turns->send($session, [
    'text' => 'recover me',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'recover-one-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$session = $sessions->get($session['id']) ?? $session;
$second = $turns->send($session, [
    'text' => 'stay queued',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'recover-two-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$turnId = (string) ($first['turn']['id'] ?? '');
$commandLookup = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$commandLookup->execute(['turn_id' => $turnId]);
$commandId = (string) $commandLookup->fetchColumn();
$claimed = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['id'] ?? '') === $commandId) {
            $claimed = $command;
        }
    }
    if (is_array($claimed)) {
        break;
    }
}
expect(is_array($claimed), 'recovery turn is claimable');
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $commandId]);
$queue->expireLeases();
$afterExpire = $queue->find($commandId);
expect(($afterExpire['status'] ?? '') === 'recovering', 'expired native lease becomes recovering instead of a blind requeue');
$reclaim = [];
foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $session['id']) {
        $reclaim[] = $command;
    }
}
expect($reclaim === [], 'recovering session does not accept a new claim');
$queueView = $turns->queue($session['id']);
expect(count($queueView['pending'] ?? []) >= 1, 'pending jobs remain listed while recovering');
expect(count($queueView['recovering'] ?? []) === 1, 'the recovering turn stays listed in the queue projection');

$stale = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'stale-fence-' . $suffix,
    'commandId' => $commandId,
    'fencingGeneration' => 0,
    'attempt' => 1,
    'status' => 'succeeded',
    'result' => ['text' => 'stale'],
    'receipt' => ['executed' => true],
]);
expect(($stale['accepted'] ?? true) === false, 'stale fence cannot post an ordinary event');

$never = $recovery->applyWorkerReconcile($workerId, (int) $worker['epoch'], [[
    'commandId' => $commandId,
    'dispatchId' => 'disp-never-' . $suffix,
    'classification' => 'never_started',
]]);
expect(($never[0]['serverStatus'] ?? '') === 'queued', 'never started reconcile requeues the same command');
$same = $pdo->prepare('SELECT COUNT(*) FROM commands WHERE id = :id');
$same->execute(['id' => $commandId]);
expect((int) $same->fetchColumn() === 1, 'recovery does not create a second command');

$claimedAgain = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['id'] ?? '') === $commandId) {
            $claimedAgain = $command;
        }
    }
    if (is_array($claimedAgain)) {
        break;
    }
}
expect(is_array($claimedAgain), 'never started command can be claimed once after recovery');
$uncertain = $recovery->applyWorkerReconcile($workerId, (int) $worker['epoch'], [[
    'commandId' => $commandId,
    'classification' => 'uncertain',
]]);
expect(($uncertain[0]['serverStatus'] ?? '') === 'recovering', 'uncertain reconcile keeps the command recovering');
$projection = $turns->projection($sessions->get($session['id']) ?? $session);
expect(($projection['state'] ?? '') === 'recovering', 'session projection shows recovering');
expect(($projection['recovery']['classification'] ?? '') === 'uncertain', 'session projection shows the uncertain classification');
expect(($projection['recovery']['exactlyOnce'] ?? true) === false, 'projection does not claim exactly-once side effects');
expect(in_array('handoff', $projection['recovery']['actions'] ?? [], true), 'uncertain recovery offers an explicit fresh-session handoff');
expect(!in_array('retry', $projection['recovery']['actions'] ?? [], true), 'uncertain recovery does not offer a blind retry');

$completeEvent = [
    'eventId' => 'recover-complete-' . $suffix,
    'commandId' => $commandId,
    'fencingGeneration' => $claimedAgain['fencingGeneration'] ?? 1,
    'attempt' => $claimedAgain['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['text' => 'recovered once', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
];
$known = $recovery->applyWorkerReconcile($workerId, (int) $worker['epoch'], [[
    'commandId' => $commandId,
    'classification' => 'known_complete',
    'event' => $completeEvent,
]]);
$turns->applyAcceptedEvent($commandId, $completeEvent);
expect(($known[0]['hasReceipt'] ?? false) === true && ($known[0]['serverStatus'] ?? '') === 'succeeded', 'known complete receipt is accepted once');
$again = $recovery->applyWorkerReconcile($workerId, (int) $worker['epoch'], [[
    'commandId' => $commandId,
    'classification' => 'known_complete',
    'event' => $completeEvent,
]]);
$turns->applyAcceptedEvent($commandId, $completeEvent);
$assistant = $pdo->prepare("SELECT COUNT(*) FROM messages WHERE session_id = :session_id AND role = 'assistant'");
$assistant->execute(['session_id' => $session['id']]);
expect((int) $assistant->fetchColumn() === 1, 'duplicate recovered result does not create a second visible message');
expect(($again[0]['hasReceipt'] ?? false) === true, 'reconcile with a valid receipt is idempotent');

$sessionB = $sessions->create($workspaceId, $workerId, ['title' => 'Recovery B ' . $suffix]);
$sentB = $turns->send($sessionB, [
    'text' => 'handoff me',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'recover-b-' . $suffix,
    'expectedSessionRevision' => $sessionB['revision'],
]);
$turnB = (string) ($sentB['turn']['id'] ?? '');
$commandLookup->execute(['turn_id' => $turnB]);
$commandB = (string) $commandLookup->fetchColumn();
for ($i = 0; $i < 8; $i++) {
    $found = false;
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['id'] ?? '') === $commandB) {
            $found = true;
        }
    }
    if ($found) {
        break;
    }
}
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $commandB]);
$queue->expireLeases();
$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$retryBlocked = false;
try {
    $recovery->applyOwnerAction($sessionB, [
        'action' => 'retry',
        'expectedSessionRevision' => $sessionB['revision'],
    ]);
} catch (InvalidArgumentException $error) {
    $retryBlocked = $error->getMessage() === 'retry_not_safe';
}
expect($retryBlocked, 'retry is refused unless the dispatch never started');
$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$recovery->applyOwnerAction($sessionB, [
    'action' => 'skip',
    'expectedSessionRevision' => $sessionB['revision'],
]);
$skipped = $queue->find($commandB);
expect(($skipped['status'] ?? '') === 'cancelled' && ($skipped['recovery_class'] ?? '') === 'deliberate_skip', 'skip cannot masquerade as success');
$afterSkip = $turns->projection($sessions->get($sessionB['id']) ?? $sessionB);
expect(($afterSkip['recovery'] ?? null) === null, 'skip clears the recovering projection');
expect(($skipped['status'] ?? '') !== 'succeeded', 'skip is not stored as success');

$sessionC = $sessions->create($workspaceId, $workerId, ['title' => 'Recovery C ' . $suffix]);
$sentC = $turns->send($sessionC, [
    'text' => 'handoff me',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'recover-c-' . $suffix,
    'expectedSessionRevision' => $sessionC['revision'],
]);
$turnC = (string) ($sentC['turn']['id'] ?? '');
$commandLookup->execute(['turn_id' => $turnC]);
$commandC = (string) $commandLookup->fetchColumn();
for ($i = 0; $i < 8; $i++) {
    $found = false;
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['id'] ?? '') === $commandC) {
            $found = true;
        }
    }
    if ($found) {
        break;
    }
}
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $commandC]);
$queue->expireLeases();
$pdo->prepare("UPDATE sessions SET native_session_ref = 'native-before-handoff' WHERE id = :id")->execute(['id' => $sessionC['id']]);
$sessionC = $sessions->get($sessionC['id']) ?? $sessionC;
$recovery->applyOwnerAction($sessionC, [
    'action' => 'handoff',
    'expectedSessionRevision' => $sessionC['revision'],
]);
$afterHandoff = $sessions->get($sessionC['id']) ?? $sessionC;
expect(array_key_exists('nativeSessionRef', $afterHandoff) && ($afterHandoff['nativeSessionRef'] === null || $afterHandoff['nativeSessionRef'] === ''), 'fresh-session handoff clears the native session ref');
$handoffProjection = $turns->projection($afterHandoff);
expect(($handoffProjection['recovery']['handoff'] ?? false) === true, 'handoff stays visible and does not claim identical context');
expect(($handoffProjection['recovery']['contextLoss'] ?? false) === true, 'handoff discloses lost hidden context');
$handoffControl = $pdo->prepare("SELECT COUNT(*) FROM control_messages WHERE session_id = :session_id AND kind = 'handoff'");
$handoffControl->execute(['session_id' => $sessionC['id']]);
expect((int) $handoffControl->fetchColumn() === 1, 'handoff enqueues a worker control message that does not call the provider');

$sessionE = $sessions->create($workspaceId, $workerId, ['title' => 'Recovery E ' . $suffix]);
$sentE = $turns->send($sessionE, [
    'text' => 'current fence',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'recover-e-' . $suffix,
    'expectedSessionRevision' => $sessionE['revision'],
]);
$turnE = (string) ($sentE['turn']['id'] ?? '');
$commandLookup->execute(['turn_id' => $turnE]);
$commandE = (string) $commandLookup->fetchColumn();
$claimedE = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['id'] ?? '') === $commandE) {
            $claimedE = $command;
        }
    }
    if (is_array($claimedE)) {
        break;
    }
}
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $commandE]);
$queue->expireLeases();
$currentFence = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'current-fence-' . $suffix,
    'commandId' => $commandE,
    'fencingGeneration' => $claimedE['fencingGeneration'] ?? 1,
    'attempt' => $claimedE['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['text' => 'late current fence', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
expect(($currentFence['accepted'] ?? false) === true, 'the current fence can still post the original result while recovering');

$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$beforeReconcile = (int) $pdo->query("SELECT COUNT(*) FROM control_messages WHERE kind = 'reconcile'")->fetchColumn();
$sessionC = $sessions->get($sessionC['id']) ?? $sessionC;
$recovery->applyOwnerAction($sessionC, [
    'action' => 'reconcile',
    'expectedSessionRevision' => $sessionC['revision'],
]);
$afterReconcile = (int) $pdo->query("SELECT COUNT(*) FROM control_messages WHERE kind = 'reconcile'")->fetchColumn();
expect($afterReconcile === $beforeReconcile + 1, 'owner reconcile enqueues a worker reconcile control message');

$app = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Recovery HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');

$workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$pdo->prepare('UPDATE workers SET updated_at = UTC_TIMESTAMP() WHERE id = :id')->execute(['id' => $workerId]);
$sessionC = $sessions->get($sessionC['id']) ?? $sessionC;
$httpRecover = $app->handle('POST', '/api/v1/sessions/' . $sessionC['id'] . '/recover', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'recover-http-' . $suffix,
], json_encode([
    'action' => 'cancel',
    'expectedSessionRevision' => $sessionC['revision'],
], JSON_UNESCAPED_SLASHES));
expect($httpRecover->status === 200, 'authenticated recovery mutation succeeds for the owning workspace');
expect(($httpRecover->payload['data']['recovery'] ?? null) === null, 'cancel recovery clears the recovering projection');

$cookieReconcile = $app->handle('POST', '/api/v1/worker/reconcile', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'recover-cookie-' . $suffix,
], '{"receipts":[]}');
expect($cookieReconcile->status === 401, 'browser cookies cannot post reconcile events');
$duplicateRejected = false;
try {
    $pdo->prepare("UPDATE commands SET dispatch_id = :dispatch_id WHERE id = :id")->execute([
        'dispatch_id' => 'disp-never-' . $suffix,
        'id' => $commandE,
    ]);
} catch (PDOException) {
    $duplicateRejected = true;
}
expect($duplicateRejected, 'dispatch ids stay unique when the first command already stored that id');

unset($second);
