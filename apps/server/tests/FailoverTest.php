<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Queue\FailureClassifier;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use Agentator\Server\Workflow\WorkflowRunService;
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

expect(FailureClassifier::classify(['code' => 'RATE_LIMIT_EXCEEDED', 'status' => 429])['class'] === 'rate_throttle', 'documented rate limit is throttle');
expect(FailureClassifier::classify(['code' => 'USAGE_LIMIT_EXCEEDED'])['class'] === 'quota_exhausted', 'documented usage limit is quota exhaustion');
expect(FailureClassifier::classify(['code' => 'UNAUTHORIZED', 'status' => 401])['class'] === 'auth_failure', 'documented unauthorized is auth failure');
expect(FailureClassifier::classify(['code' => 'PLAN_REQUIRED', 'status' => 403])['class'] === 'account_restriction', 'plan required is account restriction');
expect(FailureClassifier::classify(['code' => 'FEATURE_UNAVAILABLE', 'status' => 403])['class'] === 'unknown', 'feature unavailable stays unknown');
expect(FailureClassifier::classify(['error' => 'mystery'])['class'] === 'unknown', 'unknown errors are not presumed quota exhaustion');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'failover tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Agentator\Server\Persistence\Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261231_0025_workflow_single_program', 'failover tests use the attachments transcription schema');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Failover test worker', '0.0.0');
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
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$credentials = new CredentialService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'pool-a',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****aaaa',
            'accountAllowanceRef' => 'allowance:poolaaa',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'policyGroup' => 'permitted',
            'remainingQuotaStatus' => 'unknown',
        ],
        [
            'alias' => 'pool-a-sibling',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****aaab',
            'accountAllowanceRef' => 'allowance:poolaaa',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'policyGroup' => 'permitted',
            'remainingQuotaStatus' => 'unknown',
        ],
        [
            'alias' => 'pool-b',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'accountAllowanceRef' => 'allowance:poolbbb',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'policyGroup' => 'permitted',
            'remainingQuotaStatus' => 'unknown',
        ],
        [
            'alias' => 'unknown-b',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****cccc',
            'allowanceKnown' => false,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'policyGroup' => 'permitted',
            'remainingQuotaStatus' => 'unknown',
        ],
    ],
]);

$poolA = $credentials->findByAlias($workerId, 'pool-a');
$poolB = $credentials->findByAlias($workerId, 'pool-b');
expect(is_array($poolA) && is_array($poolB), 'failover profiles are registered');
$credentials->patchPolicy((string) $poolA['id'], [
    'expectedRevision' => (int) $poolA['revision'],
    'permitFailover' => true,
    'policyGroup' => 'permitted',
]);
$poolB = $credentials->findByAlias($workerId, 'pool-b');
$credentials->patchPolicy((string) $poolB['id'], [
    'expectedRevision' => (int) $poolB['revision'],
    'permitFailover' => true,
    'policyGroup' => 'permitted',
]);
$aggregationBlocked = false;
try {
    $freshA = $credentials->findByAlias($workerId, 'pool-a');
    $credentials->patchPolicy((string) $freshA['id'], [
        'expectedRevision' => (int) $freshA['revision'],
        'crossAccountAggregation' => true,
    ]);
} catch (InvalidArgumentException $error) {
    $aggregationBlocked = $error->getMessage() === 'cross_account_aggregation_blocked';
}
expect($aggregationBlocked, 'policy PATCH cannot authorize unsupported cross-account aggregation');

$credentials->markHealth($workerId, 'pool-a', 'exhausted', 'quota_exhausted');
$sibling = $credentials->findByAlias($workerId, 'pool-a-sibling');
expect(is_array($sibling) && (string) $sibling['health'] === 'exhausted', 'exhausting one shared-pool alias exhausts the pool');
$siblingBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'pool-a-sibling', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $siblingBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($siblingBlocked, 'a sibling alias is not treated as fresh quota');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Failover ' . $suffix, 'profileAlias' => 'pool-a']);
$turns->send($session, [
    'text' => 'FIXTURE_QUOTA',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-quota-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$session = $sessions->get($session['id']) ?? $session;
$turns->send($session, [
    'text' => 'queued after quota',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-follow-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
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
expect(is_array($claimed), 'quota fixture command is claimed');
$quotaEvent = [
    'eventId' => 'fail-quota-' . $suffix,
    'commandId' => $claimed['id'],
    'fencingGeneration' => $claimed['fencingGeneration'],
    'attempt' => $claimed['attempt'],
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
$turns->applyAcceptedEvent((string) $claimed['id'], $quotaEvent);
$session = $sessions->get($session['id']) ?? $session;
$projected = $turns->projection($session);
expect(($projected['state'] ?? '') === 'quota_blocked', 'quota exhaustion without a completed rehydration stays quota_blocked');
expect(($projected['quotaResetAt'] ?? null) === null, 'unconfirmed quota reset is not recorded');
expect(($projected['rehydrationRequired'] ?? false) === true, 'eligible permitted failover requires explicit rehydration');
expect(($projected['failoverAlias'] ?? '') === 'pool-b', 'failover selects the distinct permitted allowance');
expect(($projected['contextLoss'] ?? false) === true, 'cross-identity failover discloses context loss');
expect(($projected['profileAlias'] ?? '') === 'pool-a', 'profile is not switched until explicit rehydration');
$queueState = $turns->queue($session['id']);
expect(count($queueState['pending'] ?? []) >= 1, 'failover pause retains the queued follow-up');
$claimedAfterQuota = false;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $session['id']) {
        $claimedAfterQuota = true;
    }
}
expect(!$claimedAfterQuota, 'quota_blocked sessions do not claim the retained follow-up');
$turnCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE session_id = " . $pdo->quote($session['id']))->fetchColumn();
expect($turnCount === 2, 'quota failover does not duplicate the ambiguous turn');

$interactionId = Ids::uuid();
$pdo->prepare(
    'INSERT INTO interactions
     (id, session_id, turn_id, command_id, worker_id, native_session_id, native_request_id, method, epoch, attempt, fencing_generation, kind, schema_json, state, issued_at, revision, created_at, updated_at)
     VALUES
     (:id, :session_id, :turn_id, :command_id, :worker_id, :native_session_id, :native_request_id, :method, 1, 1, 1, :kind, :schema_json, :state, UTC_TIMESTAMP(), 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
)->execute([
    'id' => $interactionId,
    'session_id' => $session['id'],
    'turn_id' => $claimed['payload']['turnId'] ?? $pdo->query('SELECT turn_id FROM commands WHERE id = ' . $pdo->quote($claimed['id']))->fetchColumn(),
    'command_id' => $claimed['id'],
    'worker_id' => $workerId,
    'native_session_id' => 'native-old',
    'native_request_id' => 'req-old-' . $suffix,
    'method' => 'session/request_permission',
    'kind' => 'permission',
    'schema_json' => '{}',
    'state' => 'pending',
]);

$rehydrated = $credentials->acceptRehydration($session['id'], [
    'expectedRevision' => (int) $session['revision'],
    'profileAlias' => 'pool-b',
]);
expect(($rehydrated['replacement'] ?? false) === true && ($rehydrated['contextLoss'] ?? false) === true, 'explicit rehydration records replacement and context loss');
expect(is_array($rehydrated['reseed'] ?? null) && ($rehydrated['reseed']['queuedCount'] ?? 0) >= 1, 'rehydration reseeds the retained queue');
$session = $sessions->get($session['id']) ?? $session;
expect(($session['profileAlias'] ?? '') === 'pool-b', 'explicit rehydration switches the session profile');
expect(($session['nativeSessionRef'] ?? null) === null, 'rehydration does not claim the previous native session');
expect(($session['rehydrationRequired'] ?? true) === false, 'rehydration clears the required flag');
$stale = $pdo->prepare('SELECT state FROM interactions WHERE id = :id');
$stale->execute(['id' => $interactionId]);
expect($stale->fetchColumn() === 'stale', 'rehydration marks open approvals stale');
$marker = $pdo->prepare("SELECT content FROM messages WHERE session_id = :session_id AND origin = 'system' ORDER BY sequence DESC LIMIT 1");
$marker->execute(['session_id' => $session['id']]);
$markerText = (string) $marker->fetchColumn();
expect(str_contains($markerText, 'Replacement native session') && str_contains($markerText, 'Stale approvals were not replayed'), 'rehydration writes a bounded replacement marker');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$noAlt = $sessions->create($workspaceId, $workerId, ['title' => 'No alternative ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($noAlt, [
    'text' => 'FIXTURE_QUOTA',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-noalt-' . $suffix,
    'expectedSessionRevision' => $noAlt['revision'],
]);
$claimedNoAlt = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $noAlt['id']) {
            $claimedNoAlt = $command;
        }
    }
    if (is_array($claimedNoAlt)) {
        break;
    }
}
$noAltEvent = [
    'eventId' => 'fail-noalt-' . $suffix,
    'commandId' => $claimedNoAlt['id'],
    'fencingGeneration' => $claimedNoAlt['fencingGeneration'],
    'attempt' => $claimedNoAlt['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $noAltEvent);
$turns->applyAcceptedEvent((string) $claimedNoAlt['id'], $noAltEvent);
$noAlt = $sessions->get($noAlt['id']) ?? $noAlt;
$noAltProjected = $turns->projection($noAlt);
expect(($noAltProjected['state'] ?? '') === 'quota_blocked', 'no alternative leaves the session quota_blocked');
expect(($noAltProjected['rehydrationRequired'] ?? false) === false, 'unknown or shared alternatives are not used as failover');
expect(($noAltProjected['profileAlias'] ?? '') === 'pool-b', 'no alternative does not switch profiles');

$credentials->handleThrottle($workerId, 'pool-b', 2);
$throttled = $credentials->findByAlias($workerId, 'pool-b');
expect(is_array($throttled) && (string) $throttled['health'] === 'throttled', 'throttle marks the profile throttled');
$throttleBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'pool-b', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $throttleBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($throttleBlocked, 'throttle refuses dispatch without rotating profiles');
$poolAAfterThrottle = $credentials->findByAlias($workerId, 'pool-a');
expect(is_array($poolAAfterThrottle) && (string) $poolAAfterThrottle['alias'] === 'pool-a', 'throttle does not select another profile');
$pdo->prepare("UPDATE credentials_metadata SET throttle_until = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND) WHERE worker_id = :worker_id AND alias = 'pool-b'")
    ->execute(['worker_id' => $workerId]);
$credentials->releaseExpiredThrottles($workerId);
$poolBReady = $credentials->findByAlias($workerId, 'pool-b');
expect(is_array($poolBReady) && (string) $poolBReady['health'] === 'ready', 'expired throttle returns the same profile to ready');
$credentials->assertDispatchAllowed($workerId, 'pool-b', 'grok-4.7', 'standard', null);
expect(true, 'expired throttle allows dispatch without rotating profiles');

$credentials->handleAuthFailure($workerId, 'unknown-b');
$auth = $credentials->findByAlias($workerId, 'unknown-b');
expect(is_array($auth) && (string) $auth['health'] === 'auth_failed', 'invalid credentials become auth_failed');
$authBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'unknown-b', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $authBlocked = $error->getMessage() === 'profile_auth_failed';
}
expect($authBlocked, 'auth_failed credentials are not retried indefinitely');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$uncertain = $sessions->create($workspaceId, $workerId, ['title' => 'Uncertain ' . $suffix, 'profileAlias' => 'pool-a']);
$turns->send($uncertain, [
    'text' => 'uncertain quota',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-unc-' . $suffix,
    'expectedSessionRevision' => $uncertain['revision'],
]);
$claimedUnc = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $uncertain['id']) {
            $claimedUnc = $command;
        }
    }
    if (is_array($claimedUnc)) {
        break;
    }
}
$turnLookup = $pdo->prepare('SELECT turn_id FROM commands WHERE id = :id');
$turnLookup->execute(['id' => $claimedUnc['id']]);
$uncertainTurnId = (string) $turnLookup->fetchColumn();
$pdo->prepare("UPDATE commands SET status = 'recovering', recovery_class = 'uncertain' WHERE id = :id")->execute(['id' => $claimedUnc['id']]);
$pdo->prepare("UPDATE turns SET status = 'uncertain', error_summary = 'needs_recovery' WHERE id = :id")->execute(['id' => $uncertainTurnId]);
$boundary = $credentials->handleQuotaBoundary($uncertain['id'], [
    'id' => $uncertainTurnId,
    'status' => 'uncertain',
], ['failureClass' => 'quota_exhausted', 'error' => 'quota_exhausted']);
expect(($boundary['action'] ?? '') === 'uncertain', 'mid-turn quota uncertainty does not fail over');
$uncertain = $sessions->get($uncertain['id']) ?? $uncertain;
expect(($uncertain['state'] ?? '') === 'recovering', 'mid-turn uncertainty stays recovering');
expect(($uncertain['rehydrationRequired'] ?? false) === false, 'uncertain turns do not start another profile');
expect(($uncertain['profileAlias'] ?? '') === 'pool-a', 'uncertain quota does not switch profiles');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$budget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => (int) $budget['revision'],
    'requirePreciseDollarCap' => true,
    'hardDollarCap' => 1,
]);
$preciseBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'pool-b', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $preciseBlocked = $error->getMessage() === 'budget_data_unavailable';
}
expect($preciseBlocked, 'strict budget with unknown cost fails closed');
$budget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => (int) $budget['revision'],
    'requirePreciseDollarCap' => false,
    'hardDollarCap' => null,
]);

$fastBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'pool-b', 'grok-4.7', 'fast', null);
} catch (InvalidArgumentException $error) {
    $fastBlocked = $error->getMessage() === 'unsupported_capability' || $error->getMessage() === 'profile_unavailable';
}
expect($fastBlocked === false, 'fast routing is allowed for included models');

$health = $credentials->healthSummary($workerId);
expect(isset($health['unknown'], $health['ready'], $health['exhausted'], $health['throttled'], $health['auth_failed'], $health['disabled'], $health['unavailable']), 'health summary uses the seven required states');
expect(($credentials->publicBudget()['crossAccountAggregation'] ?? true) === false, 'cross-account aggregation stays blocked');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-c',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****dddd',
        'accountAllowanceRef' => 'allowance:poolccc',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.6'],
        'policyGroup' => 'permitted',
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$poolC = $credentials->findByAlias($workerId, 'pool-c');
$credentials->patchPolicy((string) $poolC['id'], [
    'expectedRevision' => (int) $poolC['revision'],
    'permitFailover' => true,
    'policyGroup' => 'permitted',
]);
$poolB = $credentials->findByAlias($workerId, 'pool-b');
$credentials->patchPolicy((string) $poolB['id'], [
    'expectedRevision' => (int) $poolB['revision'],
    'permitFailover' => false,
]);
$mismatch = $sessions->create($workspaceId, $workerId, ['title' => 'Mismatch ' . $suffix, 'profileAlias' => 'pool-a']);
$turns->send($mismatch, [
    'text' => 'FIXTURE_QUOTA',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-mismatch-' . $suffix,
    'expectedSessionRevision' => $mismatch['revision'],
]);
$claimedMismatch = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $mismatch['id']) {
            $claimedMismatch = $command;
        }
    }
    if (is_array($claimedMismatch)) {
        break;
    }
}
$mismatchEvent = [
    'eventId' => 'fail-mismatch-' . $suffix,
    'commandId' => $claimedMismatch['id'],
    'fencingGeneration' => $claimedMismatch['fencingGeneration'],
    'attempt' => $claimedMismatch['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $mismatchEvent);
$turns->applyAcceptedEvent((string) $claimedMismatch['id'], $mismatchEvent);
$mismatch = $sessions->get($mismatch['id']) ?? $mismatch;
expect(($mismatch['rehydrationRequired'] ?? false) === false, 'a model-mismatched candidate is not selected for failover');
expect(($mismatch['profileAlias'] ?? '') === 'pool-a', 'model mismatch does not switch profiles');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$samePool = $sessions->create($workspaceId, $workerId, ['title' => 'Same pool ' . $suffix, 'profileAlias' => 'pool-a']);
$turns->send($samePool, [
    'text' => 'FIXTURE_QUOTA same pool',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-same-' . $suffix,
    'expectedSessionRevision' => $samePool['revision'],
]);
$claimedSame = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $samePool['id']) {
            $claimedSame = $command;
        }
    }
    if (is_array($claimedSame)) {
        break;
    }
}
$sameEvent = [
    'eventId' => 'fail-same-' . $suffix,
    'commandId' => $claimedSame['id'],
    'fencingGeneration' => $claimedSame['fencingGeneration'],
    'attempt' => $claimedSame['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $sameEvent);
$turns->applyAcceptedEvent((string) $claimedSame['id'], $sameEvent);
$samePool = $sessions->get($samePool['id']) ?? $samePool;
expect(($samePool['failoverAlias'] ?? null) !== 'pool-a-sibling', 'a second alias on the same allowance is not a failover candidate');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$poolB = $credentials->findByAlias($workerId, 'pool-b');
$credentials->patchPolicy((string) $poolB['id'], [
    'expectedRevision' => (int) $poolB['revision'],
    'retryOnConfirmedReset' => false,
    'permitFailover' => true,
]);
$resetOff = $sessions->create($workspaceId, $workerId, ['title' => 'Reset off ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($resetOff, [
    'text' => 'FIXTURE_QUOTA reset off',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-reset-off-' . $suffix,
    'expectedSessionRevision' => $resetOff['revision'],
]);
$resetOff = $sessions->get($resetOff['id']) ?? $resetOff;
$turns->send($resetOff, [
    'text' => 'queued after confirmed reset',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-reset-off-follow-' . $suffix,
    'expectedSessionRevision' => $resetOff['revision'],
]);
$claimedResetOff = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $resetOff['id']) {
            $claimedResetOff = $command;
        }
    }
    if (is_array($claimedResetOff)) {
        break;
    }
}
$pastReset = gmdate('c', time() - 30);
$resetOffEvent = [
    'eventId' => 'fail-reset-off-' . $suffix,
    'commandId' => $claimedResetOff['id'],
    'fencingGeneration' => $claimedResetOff['fencingGeneration'],
    'attempt' => $claimedResetOff['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
        'quotaResetAt' => $pastReset,
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $resetOffEvent);
$turns->applyAcceptedEvent((string) $claimedResetOff['id'], $resetOffEvent);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$runs->tickDue();
$resetOff = $sessions->get($resetOff['id']) ?? $resetOff;
expect(($resetOff['state'] ?? '') === 'quota_blocked', 'confirmed reset does not retry when the owner flag is off');

$poolB = $credentials->findByAlias($workerId, 'pool-b');
$credentials->patchPolicy((string) $poolB['id'], [
    'expectedRevision' => (int) $poolB['revision'],
    'retryOnConfirmedReset' => true,
]);
$runs->tickDue();
$resetOff = $sessions->get($resetOff['id']) ?? $resetOff;
$poolB = $credentials->findByAlias($workerId, 'pool-b');
expect(($resetOff['state'] ?? '') === 'queued', 'confirmed reset retries only when the owner flag is on');
expect(is_array($poolB) && (string) $poolB['health'] === 'ready', 'confirmed reset restores the exhausted allowance');
$resetTurnCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE session_id = " . $pdo->quote($resetOff['id']))->fetchColumn();
expect($resetTurnCount === 2, 'confirmed reset retry does not duplicate the failed turn');

$resumeBlocked = false;
$poolB = $credentials->findByAlias($workerId, 'pool-b');
$credentials->patchPolicy((string) $poolB['id'], [
    'expectedRevision' => (int) $poolB['revision'],
    'retryOnConfirmedReset' => false,
]);
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND alias = 'pool-b'")
    ->execute(['worker_id' => $workerId]);
$noResume = $sessions->create($workspaceId, $workerId, ['title' => 'Resume blocked ' . $suffix, 'profileAlias' => 'pool-b']);
$credentials->markHealth($workerId, 'pool-b', 'exhausted', 'quota_exhausted');
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked' WHERE id = :id")->execute(['id' => $noResume['id']]);
$noResume = $sessions->get($noResume['id']) ?? $noResume;
try {
    $turns->resume($noResume);
} catch (InvalidArgumentException $error) {
    $resumeBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($resumeBlocked, 'owner resume stays fail-closed while the allowance is still exhausted');

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE worker_id = :worker_id AND status IN ('claimed', 'running', 'dispatching')")
    ->execute(['worker_id' => $workerId]);
$budget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => (int) $budget['revision'],
    'maxParallelSessions' => 1,
]);
$slotA = $sessions->create($workspaceId, $workerId, ['title' => 'Slot A ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($slotA, [
    'text' => 'occupy slot',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-slot-a-' . $suffix,
    'expectedSessionRevision' => $slotA['revision'],
]);
$claimedSlot = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $slotA['id']) {
            $claimedSlot = $command;
        }
    }
    if (is_array($claimedSlot)) {
        break;
    }
}
expect(is_array($claimedSlot), 'per-account admission occupies one known slot');
$slotB = $sessions->create($workspaceId, $workerId, ['title' => 'Slot B ' . $suffix, 'profileAlias' => 'pool-b']);
$slotBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'pool-b', 'grok-4.7', 'standard', null, $slotB['id']);
} catch (InvalidArgumentException $error) {
    $slotBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($slotBlocked, 'concurrent sessions cannot claim the last known slot of one allowance twice');
$budget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => (int) $budget['revision'],
    'maxParallelSessions' => 3,
]);

$beforeDebounce = $credentials->findByAlias($workerId, 'pool-b');
$credentials->markHealth($workerId, 'pool-b', 'ready', null);
$credentials->markHealth($workerId, 'pool-b', 'ready', null);
$afterDebounce = $credentials->findByAlias($workerId, 'pool-b');
expect(is_array($beforeDebounce) && is_array($afterDebounce) && (int) $afterDebounce['revision'] <= (int) $beforeDebounce['revision'] + 1, 'identical health updates are debounced');

$manual = $sessions->create($workspaceId, $workerId, ['title' => 'Manual ' . $suffix, 'profileAlias' => 'pool-b']);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked' WHERE id = :id")->execute(['id' => $manual['id']]);
$manual = $sessions->get($manual['id']) ?? $manual;
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$switched = $sessions->patch($manual['id'], [
    'expectedRevision' => (int) $manual['revision'],
    'profileAlias' => 'pool-a',
]);
expect(($switched['profileAlias'] ?? '') === 'pool-a', 'manual profile selection remains available at a quota-blocked safe boundary');
expect(($switched['contextLoss'] ?? false) === true, 'manual quota-boundary switch discloses context loss');

$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 5 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$app->handle('GET', '/api/v1/health', []);
$login = (new AuthSessionService($pdo, $config))->create('Failover HTTP', 'test', '127.0.0.1');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$httpSession = $sessions->create($workspaceId, $workerId, ['title' => 'HTTP rehydrate ' . $suffix, 'profileAlias' => 'pool-a']);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked', rehydration_required = 1, failover_alias = 'pool-b', context_loss = 1 WHERE id = :id")
    ->execute(['id' => $httpSession['id']]);
$httpSession = $sessions->get($httpSession['id']) ?? $httpSession;
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'accountAllowanceRef' => 'allowance:poolbbb',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$http = $app->handle('POST', '/api/v1/sessions/' . $httpSession['id'] . '/rehydrate', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'fail-rehydrate-' . $suffix,
], json_encode(['expectedRevision' => (int) $httpSession['revision'], 'profileAlias' => 'pool-b'], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($http->status === 200 && (($http->payload['data']['profileAlias'] ?? '') === 'pool-b'), 'HTTP rehydrate switches the session after explicit owner action');
$staleRevision = $app->handle('POST', '/api/v1/sessions/' . $httpSession['id'] . '/rehydrate', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'fail-rehydrate-stale-' . $suffix,
], json_encode(['expectedRevision' => (int) $httpSession['revision'], 'profileAlias' => 'pool-b'], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($staleRevision->status === 400 || $staleRevision->status === 409, 'stale rehydrate is rejected');
$pdo->prepare('UPDATE workers SET updated_at = UTC_TIMESTAMP() WHERE id = :id')->execute(['id' => $workerId]);
