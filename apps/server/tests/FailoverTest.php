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
use Agentator\Server\Workflow\WorkflowService;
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
expect($migrator->currentVersion() === '20270101_0027_draft_attachments', 'failover tests use the attachments transcription schema');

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
            'priority' => 1,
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
            'priority' => 50,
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
            'priority' => 2,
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
            'priority' => 90,
        ],
    ],
]);

$poolA = $credentials->findByAlias($workerId, 'pool-a');
$poolB = $credentials->findByAlias($workerId, 'pool-b');
expect(is_array($poolA) && is_array($poolB), 'failover profiles are registered');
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

$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$quotaProgram = $workflows->create([
    'name' => 'Quota handoff ' . $suffix,
    'program' => [
        'schemaVersion' => 1,
        'name' => 'Quota handoff',
        'inputs' => [],
        'blocks' => [[
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Quota prompt',
            'template' => 'FIXTURE_QUOTA workflow',
            'nativeMode' => 'agent',
        ]],
    ],
]);
$workflowSession = $sessions->create($workspaceId, $workerId, ['title' => 'Workflow quota ' . $suffix, 'profileAlias' => 'pool-a']);
$workflowStarted = $runs->start($workflowSession, [
    'text' => 'workflow quota handoff',
    'clientMessageId' => 'fail-wf-quota-' . $suffix,
    'expectedSessionRevision' => $workflowSession['revision'],
    'selection' => ['kind' => 'workflow', 'definitionId' => $quotaProgram['id']],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$runs->tick((string) ($workflowStarted['run']['id'] ?? ''));
$claimedWorkflow = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $workflowSession['id']) {
            $claimedWorkflow = $command;
        }
    }
    if (is_array($claimedWorkflow)) {
        break;
    }
}
expect(is_array($claimedWorkflow) && (($claimedWorkflow['payload']['profileAlias'] ?? '') === 'pool-a'), 'workflow quota fixture starts on the highest-priority key');
$workflowQuotaEvent = [
    'eventId' => 'fail-wf-quota-' . $suffix,
    'commandId' => $claimedWorkflow['id'],
    'fencingGeneration' => $claimedWorkflow['fencingGeneration'],
    'attempt' => $claimedWorkflow['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $workflowQuotaEvent);
$turns->applyAcceptedEvent((string) $claimedWorkflow['id'], $workflowQuotaEvent);
$runs->applyTurnResult((string) $claimedWorkflow['id']);
$workflowRun = $runs->get((string) ($workflowStarted['run']['id'] ?? '')) ?? [];
$workflowSession = $sessions->get($workflowSession['id']) ?? $workflowSession;
expect(($workflowRun['status'] ?? '') !== 'paused_quota', 'workflow quota exhaustion continues when another key is available');
expect(($workflowSession['state'] ?? '') !== 'quota_blocked', 'workflow quota handoff does not pause the session');
expect(($workflowSession['rehydrationRequired'] ?? false) === false, 'workflow quota handoff does not require owner rehydration');
$claimedWorkflowNext = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $workflowSession['id']) {
            $claimedWorkflowNext = $command;
        }
    }
    if (is_array($claimedWorkflowNext)) {
        break;
    }
}
expect(is_array($claimedWorkflowNext) && (($claimedWorkflowNext['payload']['profileAlias'] ?? '') === 'pool-b'), 'workflow quota handoff retries the prompt on the next available key');
$workflowTurnCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE session_id = " . $pdo->quote($workflowSession['id']))->fetchColumn();
expect($workflowTurnCount === 1, 'workflow quota handoff retries the same prompt turn');
$runs->cancel((string) ($workflowStarted['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($workflowStarted['run']['id'] ?? '')) ?? [])['revision'] ?? 0]);
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE session_id = :session_id AND status IN ('queued', 'claimed', 'running', 'dispatching')")
    ->execute(['session_id' => $workflowSession['id']]);
$pdo->prepare("UPDATE turns SET status = 'succeeded' WHERE session_id = :session_id AND status IN ('queued', 'claimed', 'dispatching', 'running')")
    ->execute(['session_id' => $workflowSession['id']]);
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
        'priority' => 1,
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
        'priority' => 50,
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
        'priority' => 2,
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
expect(($claimed['payload']['profileAlias'] ?? '') === 'pool-a', 'failover dispatch uses the automatically selected highest-priority key');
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
        'nativeId' => 'native-old',
    ],
];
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
$queue->acceptEvent($workerId, (int) $worker['epoch'], $quotaEvent);
$turns->applyAcceptedEvent((string) $claimed['id'], $quotaEvent);
$session = $sessions->get($session['id']) ?? $session;
$projected = $turns->projection($session);
expect(($projected['state'] ?? '') !== 'quota_blocked', 'quota exhaustion continues automatically when another key is available');
expect(($projected['quotaResetAt'] ?? null) === null, 'unconfirmed quota reset is not recorded');
expect(($projected['rehydrationRequired'] ?? false) === false, 'automatic handoff does not require owner rehydration');
expect(($projected['profileAlias'] ?? '') === 'pool-b', 'exhaustion selects the next available API key');
expect(($projected['contextLoss'] ?? false) === true, 'cross-identity handoff discloses context loss');
expect(($session['nativeSessionRef'] ?? null) === null, 'identity change forgets the previous native session');
$queueState = $turns->queue($session['id']);
expect(count($queueState['pending'] ?? []) >= 1, 'automatic handoff retains the queued follow-up');
$claimedAfterQuota = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $session['id']) {
        $claimedAfterQuota = $command;
    }
}
expect(is_array($claimedAfterQuota) && (($claimedAfterQuota['payload']['profileAlias'] ?? '') === 'pool-b'), 'the retained follow-up uses the next available key');
$turnCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE session_id = " . $pdo->quote($session['id']))->fetchColumn();
expect($turnCount === 2, 'quota handoff does not duplicate the failed turn');
$stale = $pdo->prepare('SELECT state FROM interactions WHERE id = :id');
$stale->execute(['id' => $interactionId]);
expect($stale->fetchColumn() === 'stale', 'automatic handoff marks open approvals stale');
$marker = $pdo->prepare("SELECT content FROM messages WHERE session_id = :session_id AND origin = 'system' ORDER BY sequence DESC LIMIT 1");
$marker->execute(['session_id' => $session['id']]);
$markerText = (string) $marker->fetchColumn();
expect(str_contains($markerText, 'Replacement native session') && str_contains($markerText, 'Stale approvals were not replayed'), 'automatic handoff writes a bounded replacement marker');
$quotaNotice = $pdo->prepare("SELECT COUNT(*) FROM notifications WHERE session_id = :session_id AND kind = 'quota_blocked'");
$quotaNotice->execute(['session_id' => $session['id']]);
expect((int) $quotaNotice->fetchColumn() === 0, 'rotation from one key to the next does not notify');
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE id = :id")
    ->execute(['id' => $claimedAfterQuota['id']]);
$pdo->prepare("UPDATE turns SET status = 'succeeded' WHERE id = :id")
    ->execute(['id' => $claimedAfterQuota['payload']['turnId'] ?? '']);
$pdo->prepare("UPDATE sessions SET state = 'idle' WHERE id = :id")->execute(['id' => $session['id']]);
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE worker_id = :worker_id AND alias = 'pool-a'")
    ->execute(['worker_id' => $workerId]);
$credentials->releaseConfirmedQuotaPauses();
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'pool-a', 'a due higher-priority reset returns selection to key 1');
$session = $sessions->get($session['id']) ?? $session;
$session = $sessions->get($session['id']) ?? $session;
$turns->send($session, [
    'text' => 'after key 1 reset',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-reset-back-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$claimedResetBack = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $session['id']) {
            $claimedResetBack = $command;
        }
    }
    if (is_array($claimedResetBack)) {
        break;
    }
}
expect(is_array($claimedResetBack) && (($claimedResetBack['payload']['profileAlias'] ?? '') === 'pool-a'), 'key 1 reset returns traffic to key 1 while key 2 is still ready');
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND alias = 'pool-a'")
    ->execute(['worker_id' => $workerId]);
$successEvent = [
    'eventId' => 'fail-success-restore-' . $suffix,
    'commandId' => $claimedResetBack['id'],
    'fencingGeneration' => $claimedResetBack['fencingGeneration'],
    'attempt' => $claimedResetBack['attempt'],
    'status' => 'succeeded',
    'result' => [
        'text' => 'key succeeded again',
        'terminal' => 'succeeded',
        'retryable' => false,
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $successEvent);
$turns->applyAcceptedEvent((string) $claimedResetBack['id'], $successEvent);
$restoredBySuccess = $credentials->findByAlias($workerId, 'pool-a');
expect(is_array($restoredBySuccess) && (string) $restoredBySuccess['health'] === 'ready', 'a successful turn restores an exhausted key whose reset time is unknown');
$pdo->prepare("UPDATE sessions SET state = 'idle' WHERE id = :id")->execute(['id' => $session['id']]);

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'exhausted',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ], [
        'alias' => 'pool-a-sibling',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaab',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'exhausted',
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
        'alias' => 'unknown-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****cccc',
        'allowanceKnown' => false,
        'health' => 'exhausted',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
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
expect(($noAltProjected['state'] ?? '') === 'quota_blocked', 'all keys exhausted leaves the session quota_blocked');
expect(($noAltProjected['rehydrationRequired'] ?? false) === false, 'all-keys exhaustion does not require rehydration');
expect(($noAltProjected['profileAlias'] ?? '') === 'pool-b', 'all-keys exhaustion keeps the last used key as metadata');
$noAltNotice = $pdo->prepare("SELECT safe_text FROM notifications WHERE session_id = :session_id AND kind = 'quota_blocked'");
$noAltNotice->execute(['session_id' => $noAlt['id']]);
expect($noAltNotice->fetchColumn() === 'All available keys are exhausted', 'all-keys exhaustion writes a quota notification');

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
$unknownSession = $sessions->create($workspaceId, $workerId, ['title' => 'Unknown ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($unknownSession, [
    'text' => 'unknown failure',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-unknown-' . $suffix,
    'expectedSessionRevision' => $unknownSession['revision'],
]);
$claimedUnknown = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $unknownSession['id']) {
            $claimedUnknown = $command;
        }
    }
    if (is_array($claimedUnknown)) {
        break;
    }
}
$unknownEvent = [
    'eventId' => 'fail-unknown-' . $suffix,
    'commandId' => $claimedUnknown['id'],
    'fencingGeneration' => $claimedUnknown['fencingGeneration'],
    'attempt' => $claimedUnknown['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'mystery',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'unknown',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $unknownEvent);
$turns->applyAcceptedEvent((string) $claimedUnknown['id'], $unknownEvent);
$unknownSession = $sessions->get($unknownSession['id']) ?? $unknownSession;
expect(($unknownSession['profileAlias'] ?? '') === 'pool-b', 'unknown errors do not rotate keys');
expect(($unknownSession['state'] ?? '') !== 'quota_blocked', 'unknown errors do not quota-block the session');
$authSession = $sessions->create($workspaceId, $workerId, ['title' => 'Auth ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($authSession, [
    'text' => 'auth failure',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-auth-' . $suffix,
    'expectedSessionRevision' => $authSession['revision'],
]);
$claimedAuth = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $authSession['id']) {
            $claimedAuth = $command;
        }
    }
    if (is_array($claimedAuth)) {
        break;
    }
}
$authEvent = [
    'eventId' => 'fail-auth-' . $suffix,
    'commandId' => $claimedAuth['id'],
    'fencingGeneration' => $claimedAuth['fencingGeneration'],
    'attempt' => $claimedAuth['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'unauthorized',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'auth_failure',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $authEvent);
$turns->applyAcceptedEvent((string) $claimedAuth['id'], $authEvent);
$authSession = $sessions->get($authSession['id']) ?? $authSession;
$poolBAfterAuth = $credentials->findByAlias($workerId, 'pool-b');
expect(($authSession['profileAlias'] ?? '') === 'pool-b', 'auth failure does not rotate keys');
expect(is_array($poolBAfterAuth) && (string) $poolBAfterAuth['health'] === 'auth_failed', 'auth failure marks the current key auth_failed');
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
$billingSession = $sessions->create($workspaceId, $workerId, ['title' => 'Billing ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($billingSession, [
    'text' => 'billing disabled',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-billing-' . $suffix,
    'expectedSessionRevision' => $billingSession['revision'],
]);
$claimedBilling = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $billingSession['id']) {
            $claimedBilling = $command;
        }
    }
    if (is_array($claimedBilling)) {
        break;
    }
}
$billingAlias = is_array($claimedBilling) ? (string) ($claimedBilling['payload']['profileAlias'] ?? '') : '';
$billingEvent = [
    'eventId' => 'fail-billing-' . $suffix,
    'commandId' => $claimedBilling['id'] ?? '',
    'fencingGeneration' => $claimedBilling['fencingGeneration'] ?? 0,
    'attempt' => $claimedBilling['attempt'] ?? 0,
    'status' => 'failed',
    'result' => [
        'error' => 'billing_disabled',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'billing_disabled',
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $billingEvent);
$turns->applyAcceptedEvent((string) ($claimedBilling['id'] ?? ''), $billingEvent);
$billingSession = $sessions->get($billingSession['id']) ?? $billingSession;
$billingKey = $billingAlias !== '' ? $credentials->findByAlias($workerId, $billingAlias) : null;
expect(($billingSession['profileAlias'] ?? '') === $billingAlias, 'billing disabled does not rotate keys');
expect(($billingSession['state'] ?? '') !== 'quota_blocked', 'billing disabled does not quota-block the session');
expect(is_array($billingKey) && (string) $billingKey['health'] === 'unavailable', 'billing disabled marks the current key unavailable');
$billingNotice = $pdo->prepare("SELECT COUNT(*) FROM notifications WHERE session_id = :session_id AND kind = 'quota_blocked'");
$billingNotice->execute(['session_id' => $billingSession['id']]);
expect((int) $billingNotice->fetchColumn() === 0, 'billing disabled does not write a quota notification');
if ($billingAlias !== '') {
    $credentials->publishStatus($workerId, [
        'profiles' => [[
            'alias' => $billingAlias,
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'accountAllowanceRef' => $billingAlias === 'pool-b' ? 'allowance:poolbbb' : 'allowance:poolaaa',
            'allowanceKnown' => $billingAlias === 'pool-b' || $billingAlias === 'pool-a',
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
        ]],
    ]);
}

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
expect(($mismatch['rehydrationRequired'] ?? false) === false, 'automatic handoff does not require rehydration when a later key is ready');
expect(($mismatch['profileAlias'] ?? '') === 'pool-b', 'permitFailover is not required for automatic handoff');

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
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND alias IN ('pool-b', 'unknown-b', 'pool-c')")
    ->execute(['worker_id' => $workerId]);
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
expect(($samePool['profileAlias'] ?? '') !== 'pool-a-sibling', 'a second alias on the same allowance is not spare capacity');
expect(($samePool['state'] ?? '') === 'quota_blocked', 'shared-pool exhaustion pauses when no other pool is available');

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
$pdo->prepare("UPDATE credentials_metadata SET retry_on_confirmed_reset = 0 WHERE worker_id = :worker_id AND alias = 'pool-b'")
    ->execute(['worker_id' => $workerId]);
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND alias <> 'pool-b' AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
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
$poolB = $credentials->findByAlias($workerId, 'pool-b');
expect(($resetOff['state'] ?? '') === 'queued', 'confirmed reset retries automatically without an owner flag');
expect(is_array($poolB) && (string) $poolB['health'] === 'ready', 'confirmed reset restores the exhausted allowance');
$resetTurnCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE session_id = " . $pdo->quote($resetOff['id']))->fetchColumn();
expect($resetTurnCount === 2, 'confirmed reset retry does not duplicate the failed turn');
$futureReset = gmdate('c', time() + 3600);
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND alias <> 'pool-b' AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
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
$resetStore = $sessions->create($workspaceId, $workerId, ['title' => 'Reset store ' . $suffix, 'profileAlias' => 'pool-b']);
$turns->send($resetStore, [
    'text' => 'FIXTURE_QUOTA future reset',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'fail-reset-store-' . $suffix,
    'expectedSessionRevision' => $resetStore['revision'],
]);
$claimedResetStore = null;
for ($i = 0; $i < 8; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $resetStore['id']) {
            $claimedResetStore = $command;
        }
    }
    if (is_array($claimedResetStore)) {
        break;
    }
}
$resetStoreEvent = [
    'eventId' => 'fail-reset-store-' . $suffix,
    'commandId' => $claimedResetStore['id'],
    'fencingGeneration' => $claimedResetStore['fencingGeneration'],
    'attempt' => $claimedResetStore['attempt'],
    'status' => 'failed',
    'result' => [
        'error' => 'quota_exhausted',
        'terminal' => 'failed',
        'retryable' => false,
        'failureClass' => 'quota_exhausted',
        'quotaResetAt' => $futureReset,
    ],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $resetStoreEvent);
$turns->applyAcceptedEvent((string) $claimedResetStore['id'], $resetStoreEvent);
$storedReset = $credentials->findByAlias($workerId, 'pool-b');
$resetStore = $sessions->get($resetStore['id']) ?? $resetStore;
expect(is_array($storedReset) && (string) $storedReset['health'] === 'exhausted' && is_string($storedReset['reset_at'] ?? null) && $storedReset['reset_at'] !== '', 'confirmed quota reset is stored on the exhausted key');
expect(($resetStore['state'] ?? '') === 'quota_blocked', 'a future confirmed reset keeps the session paused until that time');

$resumeBlocked = false;
$pdo->prepare("UPDATE credentials_metadata SET retry_on_confirmed_reset = 0, health = 'exhausted', reset_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 HOUR) WHERE worker_id = :worker_id AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
$noResume = $sessions->create($workspaceId, $workerId, ['title' => 'Resume blocked ' . $suffix, 'profileAlias' => 'pool-b']);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked' WHERE id = :id")->execute(['id' => $noResume['id']]);
$noResume = $sessions->get($noResume['id']) ?? $noResume;
try {
    $turns->resume($noResume);
} catch (InvalidArgumentException $error) {
    $resumeBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($resumeBlocked, 'owner resume stays fail-closed while a confirmed reset is still in the future');
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
$unknownRetry = $sessions->create($workspaceId, $workerId, ['title' => 'Unknown reset retry ' . $suffix, 'profileAlias' => 'pool-b']);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked' WHERE id = :id")->execute(['id' => $unknownRetry['id']]);
$unknownRetry = $sessions->get($unknownRetry['id']) ?? $unknownRetry;
$retried = $turns->resume($unknownRetry);
$retriedKey = $credentials->findByAlias($workerId, 'pool-a');
expect(($retried['state'] ?? '') !== 'quota_blocked', 'owner retry can resume when exhaustion has no confirmed reset');
expect(is_array($retriedKey) && (string) $retriedKey['health'] === 'ready', 'owner retry restores an exhausted key whose reset time is unknown');
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND alias <> 'pool-b' AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);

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
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE worker_id = :worker_id AND status IN ('queued', 'claimed', 'running', 'dispatching')")
    ->execute(['worker_id' => $workerId]);
$pdo->prepare("UPDATE turns SET status = 'succeeded' WHERE session_id IN (SELECT id FROM sessions WHERE worker_id = :worker_id) AND status IN ('queued', 'claimed', 'dispatching', 'running')")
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
expect(($switched['profileAlias'] ?? '') !== 'pool-a' && ($switched['state'] ?? '') === 'quota_blocked', 'session PATCH cannot choose a key at a quota-blocked boundary');
$runs->tickDue();
$switched = $sessions->get($manual['id']) ?? $switched;
expect(($switched['state'] ?? '') !== 'quota_blocked', 'a quota-blocked session resumes automatically when a key is available');
expect(($switched['profileAlias'] ?? '') === 'pool-a', 'automatic resume selects the highest-priority available key');

$pdo->prepare("UPDATE sessions SET state = 'quota_blocked', rehydration_required = 0 WHERE id = :id")->execute(['id' => $noAlt['id']]);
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
$runs->tickDue();
$noAlt = $sessions->get($noAlt['id']) ?? $noAlt;
expect(($noAlt['state'] ?? '') !== 'quota_blocked', 'a quota-blocked session resumes automatically when any key becomes available');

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
        'alias' => 'pool-a',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****aaaa',
        'accountAllowanceRef' => 'allowance:poolaaa',
        'allowanceKnown' => true,
        'health' => 'exhausted',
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
$http = $app->handle('POST', '/api/v1/sessions/' . $httpSession['id'] . '/rehydrate', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'fail-rehydrate-' . $suffix,
], json_encode(['expectedRevision' => (int) $httpSession['revision'], 'profileAlias' => 'pool-a'], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($http->status === 200 && (($http->payload['data']['profileAlias'] ?? '') === 'pool-b'), 'legacy rehydrate ignores a client profileAlias and uses the available key');
expect(($http->payload['data']['rehydrationRequired'] ?? true) === false, 'legacy rehydrate clears the leftover rehydration flag');
$staleRevision = $app->handle('POST', '/api/v1/sessions/' . $httpSession['id'] . '/rehydrate', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'fail-rehydrate-stale-' . $suffix,
], json_encode(['expectedRevision' => (int) $httpSession['revision'], 'profileAlias' => 'pool-b'], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($staleRevision->status === 400 || $staleRevision->status === 409, 'stale rehydrate is rejected');
$legacyAuto = $sessions->create($workspaceId, $workerId, ['title' => 'Legacy auto ' . $suffix, 'profileAlias' => 'pool-a']);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked', rehydration_required = 1, failover_alias = 'pool-b', context_loss = 1 WHERE id = :id")
    ->execute(['id' => $legacyAuto['id']]);
$runs->tickDue();
$legacyAuto = $sessions->get($legacyAuto['id']) ?? $legacyAuto;
expect(($legacyAuto['rehydrationRequired'] ?? true) === false && ($legacyAuto['state'] ?? '') !== 'quota_blocked', 'a leftover rehydration flag resumes automatically when a key is available');
expect(($legacyAuto['profileAlias'] ?? '') === 'pool-b', 'legacy rehydration recovery uses the automatically selected key');
$pdo->prepare('UPDATE workers SET updated_at = UTC_TIMESTAMP() WHERE id = :id')->execute(['id' => $workerId]);
