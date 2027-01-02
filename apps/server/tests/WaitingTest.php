<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\InteractionService;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Queue\FailureClassifier;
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
    expect(false, 'waiting tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20270101_0027_draft_attachments', 'waiting recovery migration applied');

$quota = FailureClassifier::classify(['error' => 'quota_exhausted', 'quotaResetAt' => '2026-12-27T00:00:00Z']);
expect($quota['class'] === 'quota_exhausted' && $quota['quotaResetAt'] !== null, 'confirmed quota reset is recorded');
$unknownQuota = FailureClassifier::classify(['error' => 'something failed']);
expect($unknownQuota['class'] === 'unknown' && $unknownQuota['quotaResetAt'] === null, 'unknown errors are not presumed quota exhaustion');
$throttle = FailureClassifier::classify(['error' => '429 rate_throttle', 'retryable' => true]);
expect($throttle['class'] === 'rate_throttle' && $throttle['retryable'] === true, '429 is classified as transient throttle');
expect(FailureClassifier::classify(['error' => 'account_restriction'])['class'] === 'account_restriction', 'account restriction stays distinct from auth failure');
expect(FailureClassifier::classify(['error' => 'billing_disabled'])['class'] === 'billing_disabled', 'billing disabled stays distinct from quota exhaustion');
expect(FailureClassifier::classify(['error' => 'user_budget_stop'])['class'] === 'user_budget_stop', 'user budget stop stays distinct from provider quota');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Waiting test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'WaitingRepo'), 0, 32),
    'relativePath' => 'WaitingRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$interactions = new InteractionService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$questionSchema = [
    'questions' => [[
        'id' => 'wait_note',
        'question' => 'Continue?',
        'options' => [
            ['id' => 'yes', 'label' => 'Yes'],
            ['id' => 'no', 'label' => 'No'],
        ],
        'multiSelect' => false,
    ]],
];

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Waiting A ' . $suffix]);
$turns->send($session, [
    'text' => 'wait overnight',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-a-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$session = $sessions->get($session['id']) ?? $session;
$claimed = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $session['id']) {
            $claimed = $command;
        }
    }
    if (is_array($claimed)) {
        break;
    }
}
expect(is_array($claimed), 'waiting session is claimable');
$requested = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-req-' . $suffix,
    'commandId' => $claimed['id'],
    'fencingGeneration' => $claimed['fencingGeneration'],
    'attempt' => $claimed['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => 'wait-1',
    'nativeSessionId' => 'native-wait-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
]);
expect(($requested['accepted'] ?? false) === true, 'waiting question is persisted before the owner answers');
$pending = $interactions->list(['sessionId' => $session['id'], 'state' => 'pending']);
expect(($pending['items'][0]['epoch'] ?? 0) === (int) $worker['epoch'], 'pending interaction stores the request epoch');
expect(($pending['items'][0]['commandId'] ?? '') === $claimed['id'], 'pending interaction stores the command id');
expect(($pending['items'][0]['fencingGeneration'] ?? 0) === (int) $claimed['fencingGeneration'], 'pending interaction stores the fencing generation');
$pdo->prepare("UPDATE interactions SET issued_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) WHERE id = :id")->execute(['id' => $pending['items'][0]['id']]);
$afterMidnight = $interactions->list(['sessionId' => $session['id'], 'state' => 'pending']);
expect(count($afterMidnight['items']) === 1 && ($afterMidnight['items'][0]['state'] ?? '') === 'pending', 'a pending interaction survives midnight without expiring');

$session = $sessions->get($session['id']) ?? $session;
$turns->send($session, [
    'text' => 'queued follow-up',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-follow-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$queueView = $turns->queue($session['id']);
expect(count($queueView['pending'] ?? []) >= 1, 'manual follow-up stays queued behind the waiting turn');

$restarted = Database::connect($config);
$restartInteractions = new InteractionService($restarted, new ChangeLog($restarted));
$restartTurns = new TurnService($restarted, new ChangeLog($restarted));
$afterRestart = $restartInteractions->list(['sessionId' => $session['id'], 'state' => 'pending']);
expect(count($afterRestart['items']) === 1, 'PHP reconnect retains the pending interaction');
$afterRestartQueue = $restartTurns->queue($session['id']);
expect(count($afterRestartQueue['pending'] ?? []) >= 1, 'PHP reconnect retains the queued manual message');

$app = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Waiting HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$pdo->prepare('UPDATE workers SET updated_at = UTC_TIMESTAMP() WHERE id = :id')->execute(['id' => $workerId]);
$authSessions->revokeId((string) ($browser['session']['id'] ?? ''));
$expired = $app->handle('GET', '/api/v1/interactions', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
], null, ['REQUEST_URI' => '/api/v1/interactions?sessionId=' . $session['id']]);
expect($expired->status === 401, 'expired owner auth cannot read interactions');
$stillPending = $interactions->get((string) $pending['items'][0]['id']);
expect(($stillPending['state'] ?? '') === 'pending', 'auth expiry does not cancel the waiting interaction');

$pdo->prepare("UPDATE workers SET heartbeat_at = '2000-01-01 00:00:00', updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 SECOND) WHERE id = :id")->execute(['id' => $workerId]);
$browser = $authSessions->create('Waiting HTTP 2', 'test', '127.0.0.1');
$answerHttp = $app->handle('POST', '/api/v1/interactions/' . $pending['items'][0]['id'] . '/answer', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'wait-answer-' . $suffix,
], json_encode([
    'expectedRevision' => $pending['items'][0]['revision'],
    'nativeRequestId' => 'wait-1',
    'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
], JSON_UNESCAPED_SLASHES));
expect($answerHttp->status === 503 && ($answerHttp->payload['ok'] ?? false) === true && ($answerHttp->payload['data']['state'] ?? '') === 'answered', 'later answer after re-login is accepted while the worker is unavailable');
$sessionAfterLogin = $app->handle('GET', '/api/v1/sessions/' . $session['id'], [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
], null, ['REQUEST_URI' => '/api/v1/sessions/' . $session['id']]);
expect($sessionAfterLogin->status === 200, 'session GET catches up after re-login');
$changesAfterLogin = $app->handle('GET', '/api/v1/changes', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
], null, ['REQUEST_URI' => '/api/v1/changes?after=0']);
expect($changesAfterLogin->status === 200 && is_array($changesAfterLogin->payload['data']['items'] ?? null), 'change cursor catches up after re-login');
$workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]) ?? $worker;

$duplicate = $interactions->answer((string) $pending['items'][0]['id'], [
    'expectedRevision' => (int) ($answerHttp->payload['data']['revision'] ?? 0),
    'nativeRequestId' => 'wait-1',
    'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
]);
expect(($duplicate['state'] ?? '') === 'answered', 'duplicate identical answer returns the existing receipt');
$conflict = false;
try {
    $interactions->answer((string) $pending['items'][0]['id'], [
        'expectedRevision' => (int) ($duplicate['revision'] ?? 0),
        'nativeRequestId' => 'wait-1',
        'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['no']]],
    ]);
} catch (RuntimeException $error) {
    $conflict = $error->getMessage() === 'conflict';
}
expect($conflict, 'conflicting later answer returns 409-class conflict');

$pendingReplay = $interactions->unackedAnswerControls($workerId);
expect(count($pendingReplay) >= 1, 'accepted answer is available for worker delivery');
$interactions->markDeliveringForControl($workerId, $pendingReplay);
$delivering = $interactions->get((string) $pending['items'][0]['id']);
expect(($delivering['state'] ?? '') === 'delivering', 'control poll marks the answer delivering');
$lostAckReplay = $interactions->unackedAnswerControls($workerId);
expect(count($lostAckReplay) >= 1, 'lost acknowledgement still replays the delivering answer');

$ack = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-ack-' . $suffix,
    'commandId' => $claimed['id'],
    'fencingGeneration' => $claimed['fencingGeneration'],
    'attempt' => $claimed['attempt'],
    'status' => 'interaction_acknowledged',
    'nativeRequestId' => 'wait-1',
    'nativeSessionId' => 'native-wait-' . $suffix,
]);
expect(($ack['accepted'] ?? false) === true, 'lost-ack replay can acknowledge the delivered answer');
$replay = $interactions->unackedAnswerControls($workerId);
expect($replay === [], 'acknowledged answers are not replayed');
$ackAgain = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-ack-' . $suffix,
    'commandId' => $claimed['id'],
    'fencingGeneration' => $claimed['fencingGeneration'],
    'attempt' => $claimed['attempt'],
    'status' => 'interaction_acknowledged',
    'nativeRequestId' => 'wait-1',
    'nativeSessionId' => 'native-wait-' . $suffix,
]);
expect(($ackAgain['duplicate'] ?? false) === true, 'duplicate acknowledgement does not advance twice');

$sessionB = $sessions->create($workspaceId, $workerId, ['title' => 'Waiting B ' . $suffix]);
$turns->send($sessionB, [
    'text' => 'stale wait',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-b-' . $suffix,
    'expectedSessionRevision' => $sessionB['revision'],
]);
$claimedB = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionB['id']) {
            $claimedB = $command;
        }
    }
    if (is_array($claimedB)) {
        break;
    }
}
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-req-b-' . $suffix,
    'commandId' => $claimedB['id'],
    'fencingGeneration' => $claimedB['fencingGeneration'],
    'attempt' => $claimedB['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => 'wait-2',
    'nativeSessionId' => 'native-wait-b-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
]);
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $claimedB['id']]);
$queue->expireLeases();
$staleB = $interactions->list(['sessionId' => $sessionB['id']]);
$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$projectedB = $turns->projection($sessionB);
expect(($staleB['items'][0]['state'] ?? '') === 'stale', 'worker interruption marks the waiting request stale');
expect(($staleB['items'][0]['staleReason'] ?? '') === 'interaction_runtime_lost', 'stale runtime case records the recovery reason');
expect(($projectedB['state'] ?? '') === 'recovering', 'interrupted wait is projected as recovering');
$staleApprove = false;
try {
    $interactions->answer((string) $staleB['items'][0]['id'], [
        'expectedRevision' => (int) ($staleB['items'][0]['revision'] ?? 1),
        'nativeRequestId' => 'wait-2',
        'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
    ]);
} catch (RuntimeException $error) {
    $staleApprove = in_array($error->getMessage(), ['stale', 'conflict'], true);
}
expect($staleApprove, 'a stale native request cannot receive a new approval');

$workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]) ?? $worker;

$sessionC = $sessions->create($workspaceId, $workerId, ['title' => 'Waiting C ' . $suffix]);
$turns->send($sessionC, [
    'text' => 'FIXTURE_QUOTA',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-c-' . $suffix,
    'expectedSessionRevision' => $sessionC['revision'],
]);
$sessionC = $sessions->get($sessionC['id']) ?? $sessionC;
$turns->send($sessionC, [
    'text' => 'queued after quota',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-c-follow-' . $suffix,
    'expectedSessionRevision' => $sessionC['revision'],
]);
$claimedC = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionC['id']) {
            $claimedC = $command;
        }
    }
    if (is_array($claimedC)) {
        break;
    }
}
$quotaEvent = [
    'eventId' => 'wait-quota-' . $suffix,
    'commandId' => $claimedC['id'],
    'fencingGeneration' => $claimedC['fencingGeneration'],
    'attempt' => $claimedC['attempt'],
    'status' => 'failed',
    'result' => [
        'text' => null,
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
        'quotaResetAt' => 'not-a-date',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $quotaEvent);
$turns->applyAcceptedEvent((string) $claimedC['id'], $quotaEvent);
$sessionC = $sessions->get($sessionC['id']) ?? $sessionC;
$projectedC = $turns->projection($sessionC);
expect(($projectedC['state'] ?? '') === 'quota_blocked', 'confirmed quota failure projects quota_blocked');
expect(($projectedC['quotaResetAt'] ?? null) === null, 'unconfirmed quota reset is not recorded');
$quotaQueue = $turns->queue($sessionC['id']);
expect(count($quotaQueue['pending'] ?? []) >= 1, 'quota pause retains the queued follow-up');
$unknownEvent = FailureClassifier::classify(['error' => 'provider exploded']);
expect($unknownEvent['class'] === 'unknown', 'unknown quota-like failures stay unknown');
$pdo->prepare("UPDATE credentials_metadata SET health = 'ready', blocked_reason = NULL, reset_at = NULL WHERE worker_id = :worker_id AND alias = 'cached-login'")
    ->execute(['worker_id' => $workerId]);

$pdo->prepare("UPDATE workers SET heartbeat_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $workerId]);
$sessionD = $sessions->create($workspaceId, $workerId, ['title' => 'Waiting D ' . $suffix]);
$turns->send($sessionD, [
    'text' => 'queued while worker offline',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-d-' . $suffix,
    'expectedSessionRevision' => $sessionD['revision'],
]);
$sessionD = $sessions->get($sessionD['id']) ?? $sessionD;
$projectedD = $turns->projection($sessionD);
expect(($projectedD['state'] ?? '') === 'offline', 'worker offline is projected separately from pause and quota');
expect(($projectedD['blockedReason'] ?? '') === 'worker_offline', 'offline projection records the worker offline reason');
expect(($projectedC['state'] ?? '') !== 'offline', 'quota pause stays distinct from worker offline');

$workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$sessionE = $sessions->create($workspaceId, $workerId, ['title' => 'Waiting E ' . $suffix]);
$turns->send($sessionE, [
    'text' => 'provider timeout wait',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'wait-e-' . $suffix,
    'expectedSessionRevision' => $sessionE['revision'],
]);
$sessionE = $sessions->get($sessionE['id']) ?? $sessionE;
$claimedE = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionE['id']) {
            $claimedE = $command;
        }
    }
    if (is_array($claimedE)) {
        break;
    }
}
expect(is_array($claimedE), 'timeout wait session is claimable');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-req-e-' . $suffix,
    'commandId' => $claimedE['id'],
    'fencingGeneration' => $claimedE['fencingGeneration'],
    'attempt' => $claimedE['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => 'wait-timeout',
    'nativeSessionId' => 'native-wait-e-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
]);
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'wait-stale-e-' . $suffix,
    'commandId' => $claimedE['id'],
    'fencingGeneration' => $claimedE['fencingGeneration'],
    'attempt' => $claimedE['attempt'],
    'status' => 'interaction_stale',
    'staleReason' => 'provider_timeout',
    'nativeRequestId' => 'wait-timeout',
    'nativeSessionId' => 'native-wait-e-' . $suffix,
]);
$timeoutList = $interactions->list(['sessionId' => $sessionE['id']]);
expect(($timeoutList['items'][0]['state'] ?? '') === 'stale', 'provider timeout marks the native request stale');
expect(($timeoutList['items'][0]['staleReason'] ?? '') === 'provider_timeout', 'provider timeout is distinct from worker runtime loss');
$timeoutApprove = false;
try {
    $interactions->answer((string) $timeoutList['items'][0]['id'], [
        'expectedRevision' => (int) ($timeoutList['items'][0]['revision'] ?? 1),
        'nativeRequestId' => 'wait-timeout',
        'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
    ]);
} catch (RuntimeException $error) {
    $timeoutApprove = in_array($error->getMessage(), ['stale', 'conflict'], true);
}
expect($timeoutApprove, 'a timed-out native request cannot receive a new approval');

$autoPlan = (int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn();
expect($autoPlan === 0, 'waiting tests leave Auto Plan unseeded');
