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
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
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

expect(CredentialService::billedClass(null) === 'unknown', 'nullable billed amount stays unknown');
expect(CredentialService::billedClass(0) === 'zero' && CredentialService::billedClass(0.0) === 'zero', 'billed zero is distinct from unknown');
expect(CredentialService::billedClass(1.25) === 'reported', 'reported billed amount is classified');
expect(CredentialService::remainingQuotaStatus('unknown') === 'unknown', 'unknown remaining quota stays unknown');
expect(CredentialService::containsSecret(['alias' => 'cached-login', 'apiKey' => 'abcd']) === true, 'secret field names are detected');
expect(CredentialService::containsSecret(['alias' => 'cached-login', 'maskedIdentifier' => '****1234']) === false, 'masked aliases are not treated as secrets');
expect(CredentialService::textContainsSecret('please use xai-secret-value-here') === true, 'prompt text with an inference key is treated as a secret');
expect(CredentialService::textContainsSecret('record usage without inventing quota') === false, 'ordinary prompt text is not treated as a secret');
expect(CredentialService::valueContainsSecret(['note' => 'CURSOR_API_KEY=gb_live_example']) === true, 'workflow variable values reject secret injection');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'credential tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Agentator\Server\Persistence\Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20270101_0027_draft_attachments', 'credential tests use the attachments transcription schema');

$columns = $pdo->query('SHOW COLUMNS FROM credentials_metadata')->fetchAll(PDO::FETCH_COLUMN);
$secretColumns = array_values(array_filter($columns, static fn ($name) => preg_match('/secret|token|password|api_key|raw_key/', (string) $name) === 1));
expect($secretColumns === [], 'credentials_metadata has no secret columns');
$manageColumns = $pdo->query('SHOW COLUMNS FROM credential_manage_requests')->fetchAll(PDO::FETCH_COLUMN);
$manageSecretColumns = array_values(array_filter($manageColumns, static fn ($name) => preg_match('/secret|token|password|api_key|raw_key/', (string) $name) === 1));
expect($manageSecretColumns === [], 'credential_manage_requests has no secret columns');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Credential test worker', '0.0.0');
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
$workerId = (string) $worker['id'];
$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$credentials = new CredentialService($pdo, $changes);

$published = $credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'cached-login',
            'method' => 'cached_login',
            'maskedIdentifier' => 'cached Grok login',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 10,
            'resetAt' => '2027-01-03T10:00:00+00:00',
        ],
        [
            'alias' => 'build-user',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****9f2a',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 1,
            'resetAt' => '2027-01-08T10:00:00+00:00',
        ],
        [
            'alias' => 'unknown-pool',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'allowanceKnown' => false,
            'health' => 'unknown',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
        ],
    ],
    'providerSpendingPolicy' => [
        'status' => 'observed_usage_json',
        'notes' => 'payAsYouGo.mode unlimited; usedCents 0. Remaining quota stays unknown.',
    ],
]);
expect(count($published['items']) >= 3, 'worker status publishes non-secret profile metadata');
$shared = null;
foreach ($published['allowances']['knownPools'] as $pool) {
    if (($pool['accountAllowanceRef'] ?? '') === 'allowance:aaa111') {
        $shared = $pool;
    }
}
expect(is_array($shared) && ($shared['shared'] ?? false) === true && count($shared['aliases']) === 2, 'shared-pool keys count as one allowance');
expect(in_array('unknown-pool', $published['allowances']['unknownIdentityAliases'], true), 'unknown identity is not invented as a fresh pool');
expect(($published['usage']['remainingQuotaStatus'] ?? '') === 'unknown', 'GET metadata keeps remaining quota unknown');
expect(($published['budget']['providerSpendingPolicy'] ?? '') === 'observed_usage_json', 'provider-side spending policy status is recorded');
$publishedByAlias = [];
foreach ($published['items'] as $item) {
    $publishedByAlias[(string) ($item['alias'] ?? '')] = $item;
}
expect(($publishedByAlias['cached-login']['resetAt'] ?? '') === '2027-01-03T10:00:00+00:00', 'cached login keeps its own published reset time');
expect(($publishedByAlias['build-user']['resetAt'] ?? '') === '2027-01-08T10:00:00+00:00', 'published API key keeps its own reset time');
expect(($publishedByAlias['build-user']['priority'] ?? 0) === 1, 'published API key keeps its own priority');
expect(($publishedByAlias['build-user']['resetAt'] ?? '') !== ($publishedByAlias['cached-login']['resetAt'] ?? ''), 'published API key does not inherit the cached-login reset time');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'build-user', 'dispatch selects the highest-priority available API key');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') !== 'cached-login', 'cached login is not selected while an API key exists');
$credentials->markHealth($workerId, 'build-user', 'exhausted', 'quota_exhausted');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'unknown-pool', 'an exhausted higher-priority key yields the next available API key');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 1,
        'resetAt' => '2027-01-08T10:00:00+00:00',
    ]],
]);
$stillExhausted = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($stillExhausted) && (string) $stillExhausted['health'] === 'exhausted', 'worker republish cannot undo exhaustion before a confirmed reset');
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND health = 'exhausted'")
    ->execute(['worker_id' => $workerId]);
$credentials->markHealth($workerId, 'unknown-pool', 'exhausted', 'quota_exhausted');
$sharedBlocked = false;
try {
    $credentials->selectDispatchAlias($workerId, 'grok-4.7');
} catch (InvalidArgumentException $error) {
    $sharedBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($sharedBlocked, 'when every API key is unavailable dispatch fails closed without using cached login');
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND health = 'exhausted'")
    ->execute(['worker_id' => $workerId]);
$credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'cached-login',
            'method' => 'cached_login',
            'maskedIdentifier' => 'cached Grok login',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 10,
        ],
        [
            'alias' => 'build-user',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****9f2a',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 1,
        ],
        [
            'alias' => 'unknown-pool',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'allowanceKnown' => false,
            'health' => 'unknown',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
        ],
    ],
]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'build-user', 'a restored higher-priority key is selected again');

$secretRejected = false;
try {
    $credentials->publishStatus($workerId, [
        'profiles' => [[
            'alias' => 'leaky',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****leak',
            'apiKey' => 'super-secret-value-should-not-store',
            'health' => 'ready',
        ]],
    ]);
} catch (InvalidArgumentException $error) {
    $secretRejected = $error->getMessage() === 'secret_payload';
}
expect($secretRejected, 'worker status containing a key-like payload is rejected');
$stored = json_encode($pdo->query('SELECT alias, masked_identifier, account_allowance_ref, capabilities_json, usage_json FROM credentials_metadata')->fetchAll()) ?: '';
expect(!str_contains($stored, 'super-secret-value-should-not-store'), 'credentials_metadata never stores a raw key');

$worker = $workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'acp'],
]);
$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 3 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$primary = $workers->primaryWorker();
expect(is_array($primary) && (string) ($primary['id'] ?? '') === $workerId, 'credential tests use the primary worker');

$login = (new AuthSessionService($pdo, $config))->create('Credential HTTP', 'test', '127.0.0.1');
$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$headers = [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
];
$list = $app->handle('GET', '/api/v1/credentials', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
]);
$listJson = json_encode($list->payload) ?: '';
expect($list->status === 200 && str_contains($listJson, 'cached-login') && str_contains($listJson, '****9f2a'), 'GET /credentials returns aliases and masked identifiers');
expect(!str_contains($listJson, 'super-secret') && !preg_match('/"apiKey"/', $listJson), 'GET /credentials payloads contain aliases only');
expect(($list->payload['data']['usage']['remainingQuotaStatus'] ?? '') === 'unknown', 'GET /credentials does not invent remaining quota');
expect(($list->payload['data']['setupMode'] ?? '') === 'cli', 'remote setup stays CLI-only');
expect(str_contains((string) ($list->payload['data']['localManage'] ?? ''), 'pnpm credentials:replace'), 'GET /credentials tells the owner to replace secrets on the Mac CLI');
expect(is_array($list->payload['data']['allowances'] ?? null), 'GET /credentials returns allowance summary');
expect(array_key_exists('unknownIdentityIsNotAFreshPool', $list->payload['data']['allowances'] ?? []), 'unknown identity is not invented as a fresh pool');
$listedBuild = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($listedBuild), 'listed API key exists before restore-on-read');
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', blocked_reason = 'quota_exhausted', reset_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 MINUTE) WHERE id = :id")
    ->execute(['id' => $listedBuild['id']]);
$restoredList = $app->handle('GET', '/api/v1/credentials', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
]);
$restoredItems = is_array($restoredList->payload['data']['items'] ?? null) ? $restoredList->payload['data']['items'] : [];
$restoredBuild = null;
foreach ($restoredItems as $item) {
    if (is_array($item) && ($item['alias'] ?? '') === 'build-user') {
        $restoredBuild = $item;
        break;
    }
}
expect(is_array($restoredBuild) && ($restoredBuild['health'] ?? '') === 'ready', 'GET /credentials restores a key whose confirmed reset is due');

$workerBrowser = $app->handle('GET', '/api/v1/credentials', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
]);
expect($workerBrowser->status === 401, 'worker secrets cannot read browser credential routes');
$cookieWorker = $app->handle('POST', '/api/v1/worker/credential-status', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cred-cookie-' . substr($enrolled['id'], 0, 8),
], json_encode(['profiles' => []], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($cookieWorker->status === 401, 'browser cookies cannot post worker credential status');

$profile = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($profile), 'published user profile is stored');
$policyHeaders = $headers;
$policyHeaders['Idempotency-Key'] = 'cred-policy-' . substr($enrolled['id'], 0, 8);
$patched = $app->handle('PATCH', '/api/v1/credentials/' . $profile['id'] . '/policy', $policyHeaders, json_encode([
    'expectedRevision' => (int) $profile['revision'],
    'priority' => 20,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($patched->status === 200 && ($patched->payload['data']['priority'] ?? 0) === 20, 'policy PATCH updates non-secret profile metadata');
$replay = $app->handle('PATCH', '/api/v1/credentials/' . $profile['id'] . '/policy', $policyHeaders, json_encode([
    'expectedRevision' => (int) $profile['revision'],
    'priority' => 20,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($replay->status === 200 && ($replay->payload['data']['revision'] ?? null) === ($patched->payload['data']['revision'] ?? null), 'policy PATCH Idempotency-Key replay returns the same revision');
$conflictHeaders = $policyHeaders;
$conflictHeaders['Idempotency-Key'] = 'cred-policy-conflict-' . substr($enrolled['id'], 0, 8);
$conflict = $app->handle('PATCH', '/api/v1/credentials/' . $profile['id'] . '/policy', $conflictHeaders, json_encode([
    'expectedRevision' => (int) $profile['revision'],
    'priority' => 21,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($conflict->status === 409, 'policy PATCH revision conflict returns 409');
$secretPatchHeaders = $policyHeaders;
$secretPatchHeaders['Idempotency-Key'] = 'cred-policy-secret-' . substr($enrolled['id'], 0, 8);
$secretPatch = $app->handle('PATCH', '/api/v1/credentials/' . $profile['id'] . '/policy', $secretPatchHeaders, json_encode([
    'expectedRevision' => (int) ($patched->payload['data']['revision'] ?? 0),
    'apiKey' => 'should-not-be-accepted',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($secretPatch->status === 400 && ($secretPatch->payload['error']['details']['reason'] ?? '') === 'secret_field', 'policy PATCH with a secret field is rejected');
$policyOnlyHeaders = $policyHeaders;
$policyOnlyHeaders['Idempotency-Key'] = 'cred-policy-only-' . substr($enrolled['id'], 0, 8);
$policyOnly = $app->handle('PATCH', '/api/v1/credentials/' . $profile['id'] . '/policy', $policyOnlyHeaders, json_encode([
    'expectedRevision' => (int) ($patched->payload['data']['revision'] ?? 0),
    'enabled' => false,
    'priority' => 20,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($policyOnly->status === 400 && ($policyOnly->payload['error']['details']['reason'] ?? '') === 'priority_only', 'policy PATCH accepts only a priority change');
$priorityRow = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($priorityRow), 'API key exists before a Settings priority edit');
$pdo->prepare('UPDATE credentials_metadata SET allow_fast = 1 WHERE id = :id')->execute(['id' => $priorityRow['id']]);
$priorityOnlyHeaders = $policyHeaders;
$priorityOnlyHeaders['Idempotency-Key'] = 'cred-policy-priority-' . substr($enrolled['id'], 0, 8);
$priorityOnly = $app->handle('PATCH', '/api/v1/credentials/' . $priorityRow['id'] . '/policy', $priorityOnlyHeaders, json_encode([
    'expectedRevision' => (int) $priorityRow['revision'],
    'priority' => 15,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($priorityOnly->status === 200 && ($priorityOnly->payload['data']['priority'] ?? 0) === 15, 'Settings priority PATCH succeeds without resending Fast or paid flags');
$pdo->prepare('UPDATE credentials_metadata SET allow_fast = 0 WHERE id = :id')->execute(['id' => $priorityRow['id']]);

$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$session = $sessions->create($workspaceId, $workerId, ['title' => 'Credential session', 'profileAlias' => 'cached-login']);
expect(($session['profileAlias'] ?? '') === 'build-user', 'session creation stores the automatically selected API key');
$accepted = $turns->send($session, [
    'text' => 'record usage without inventing quota',
    'clientMessageId' => 'cred-usage',
    'expectedSessionRevision' => $session['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$payloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$payloadStmt->execute(['id' => $accepted['turn']['id'] ?? '']);
$payload = json_decode((string) $payloadStmt->fetchColumn(), true);
expect(($payload['profileAlias'] ?? '') === 'build-user', 'dispatch payload carries the automatically selected API key');
$turnAlias = $pdo->prepare('SELECT profile_alias FROM turns WHERE id = :id');
$turnAlias->execute(['id' => $accepted['turn']['id'] ?? '']);
expect($turnAlias->fetchColumn() === 'build-user', 'the selected API key is stored on the turn');
$fresh = $sessions->get($session['id']) ?? $session;
$override = $turns->send($fresh, [
    'text' => 'client cannot choose a key',
    'clientMessageId' => 'cred-scope',
    'expectedSessionRevision' => $fresh['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'profileAlias' => 'cached-login',
    'attachmentIds' => [],
]);
$overrideStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$overrideStmt->execute(['id' => $override['turn']['id'] ?? '']);
$overridePayload = json_decode((string) $overrideStmt->fetchColumn(), true);
expect(($overridePayload['profileAlias'] ?? '') === 'build-user', 'a client profileAlias cannot override automatic selection');
$modelBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'build-user', 'grok-4.6', 'standard', null);
} catch (InvalidArgumentException $error) {
    $modelBlocked = $error->getMessage() === 'unsupported_capability';
}
expect($modelBlocked, 'a model not permitted on the selected key fails closed');
$sendModelBlocked = false;
try {
    $freshModel = $sessions->get($session['id']) ?? $session;
    $turns->send($freshModel, [
        'text' => 'model not permitted on selected key',
        'clientMessageId' => 'cred-model-block',
        'expectedSessionRevision' => $freshModel['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'grok-4.6', 'speed' => 'standard'],
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $sendModelBlocked = $error->getMessage() === 'unsupported_capability';
}
expect($sendModelBlocked, 'send fails closed when the selected key does not permit the model');
$buildUser = $credentials->findByAlias($workerId, 'build-user');
$pdo->prepare("UPDATE credentials_metadata SET enabled = 0, health = 'disabled' WHERE id = :id")->execute(['id' => $buildUser['id']]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'unknown-pool', 'a disabled higher-priority key yields the next available API key');
$pdo->prepare("UPDATE credentials_metadata SET enabled = 1, health = 'ready', priority = 1 WHERE id = :id")->execute(['id' => $buildUser['id']]);
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'share-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****cccc',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 2,
    ]],
]);
$credentials->markHealth($workerId, 'build-user', 'exhausted', 'quota_exhausted');
$shareB = $credentials->findByAlias($workerId, 'share-b');
expect(is_array($shareB) && (string) $shareB['health'] === 'exhausted', 'shared-pool exhaustion marks the sibling API key exhausted');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'unknown-pool', 'shared-pool exhausted keys are both unavailable');
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND health = 'exhausted'")
    ->execute(['worker_id' => $workerId]);
$credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'cached-login',
            'method' => 'cached_login',
            'maskedIdentifier' => 'cached Grok login',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 10,
        ],
        [
            'alias' => 'build-user',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****9f2a',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 1,
        ],
        [
            'alias' => 'share-b',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****cccc',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 2,
        ],
        [
            'alias' => 'unknown-pool',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'allowanceKnown' => false,
            'health' => 'unknown',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
        ],
    ],
]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'build-user', 'restored shared-pool keys select the highest-priority API key again');
$blockedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Quota blocked send', 'profileAlias' => 'cached-login']);
$pdo->prepare("UPDATE credentials_metadata SET health = 'exhausted', reset_at = NULL WHERE worker_id = :worker_id AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
$pdo->prepare("UPDATE sessions SET state = 'quota_blocked' WHERE id = :id")->execute(['id' => $blockedSession['id']]);
$blockedSession = $sessions->get($blockedSession['id']) ?? $blockedSession;
$quotaSendBlocked = false;
try {
    $turns->send($blockedSession, [
        'text' => 'do not continue while every key is exhausted',
        'clientMessageId' => 'cred-quota-blocked',
        'expectedSessionRevision' => $blockedSession['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
        'profileAlias' => 'unknown-pool',
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $quotaSendBlocked = $error->getMessage() === 'profile_unavailable';
}
$blockedAfter = $sessions->get($blockedSession['id']) ?? $blockedSession;
expect($quotaSendBlocked && ($blockedAfter['state'] ?? '') === 'quota_blocked', 'a quota-blocked session still refuses a new send while every key is exhausted');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 1,
    ], [
        'alias' => 'share-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****cccc',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 2,
    ], [
        'alias' => 'unknown-pool',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'allowanceKnown' => false,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$blockedSession = $sessions->get($blockedSession['id']) ?? $blockedSession;
$turns->send($blockedSession, [
    'text' => 'continue after a key becomes available',
    'clientMessageId' => 'cred-quota-resume-send',
    'expectedSessionRevision' => $blockedSession['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'profileAlias' => 'unknown-pool',
    'attachmentIds' => [],
]);
$blockedAfter = $sessions->get($blockedSession['id']) ?? $blockedSession;
expect(($blockedAfter['state'] ?? '') !== 'quota_blocked' && ($blockedAfter['profileAlias'] ?? '') === 'build-user', 'a quota-blocked session resumes automatically when a key is available');
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE session_id = :session_id AND status IN ('queued', 'claimed', 'running', 'dispatching')")
    ->execute(['session_id' => $blockedSession['id']]);
$pdo->prepare("UPDATE turns SET status = 'succeeded' WHERE session_id = :session_id AND status IN ('queued', 'claimed', 'dispatching', 'running')")
    ->execute(['session_id' => $blockedSession['id']]);
$pdo->prepare("UPDATE sessions SET state = 'idle' WHERE id = :id")->execute(['id' => $blockedSession['id']]);
$workers->heartbeat($worker, [
    'start' => true,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'acp'],
]);
$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$promptDef = $workflows->create([
    'name' => 'Credential dispatch',
    'program' => [
        'schemaVersion' => 1,
        'name' => 'Credential dispatch',
        'inputs' => [],
        'blocks' => [[
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Dispatch prompt',
            'template' => 'Use the selected key',
            'nativeMode' => 'agent',
        ]],
    ],
]);
$workflowSession = $sessions->create($workspaceId, $workerId, ['title' => 'Workflow dispatch', 'profileAlias' => 'cached-login']);
$started = $runs->start($workflowSession, [
    'text' => 'workflow automatic key',
    'clientMessageId' => 'cred-workflow',
    'expectedSessionRevision' => $workflowSession['revision'],
    'selection' => ['kind' => 'workflow', 'definitionId' => $promptDef['id']],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
    'profileAlias' => 'cached-login',
]);
$runs->tick((string) ($started['run']['id'] ?? ''));
$workflowPayloadStmt = $pdo->prepare("SELECT payload FROM commands WHERE session_id = :session_id AND type = 'workflow.prompt' LIMIT 1");
$workflowPayloadStmt->execute(['session_id' => $workflowSession['id']]);
$workflowPayload = json_decode((string) $workflowPayloadStmt->fetchColumn(), true);
expect(is_array($workflowPayload) && ($workflowPayload['profileAlias'] ?? '') === 'build-user', 'workflow dispatch uses the automatically selected API key');
$workflowTurnAlias = $pdo->prepare("SELECT profile_alias FROM turns WHERE session_id = :session_id AND run_id IS NOT NULL LIMIT 1");
$workflowTurnAlias->execute(['session_id' => $workflowSession['id']]);
expect($workflowTurnAlias->fetchColumn() === 'build-user', 'workflow turn stores the automatically selected API key');
$freshRun = $runs->get((string) ($started['run']['id'] ?? '')) ?? [];
$runs->cancel((string) ($started['run']['id'] ?? ''), ['expectedRevision' => $freshRun['revision'] ?? 0]);
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE session_id = :session_id AND status IN ('queued', 'claimed', 'running', 'dispatching')")
    ->execute(['session_id' => $workflowSession['id']]);

$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 9,
    ], [
        'alias' => 'share-b',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****cccc',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 2,
    ]],
]);
$settingsPriority = $credentials->findByAlias($workerId, 'build-user');
$credentials->patchPolicy((string) $settingsPriority['id'], [
    'expectedRevision' => (int) $settingsPriority['revision'],
    'priority' => 9,
]);
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 1,
    ]],
]);
$republishedPriority = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($republishedPriority) && (int) $republishedPriority['priority'] === 9, 'worker republish keeps the Settings priority');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'share-b', 'dispatch follows the Settings priority order');
$settingsPriority = $credentials->findByAlias($workerId, 'build-user');
$credentials->patchPolicy((string) $settingsPriority['id'], [
    'expectedRevision' => (int) $settingsPriority['revision'],
    'priority' => 1,
]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'build-user', 'a restored higher priority number is selected again');

$credentials->handleThrottle($workerId, 'build-user', 30);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'share-b', 'a throttled higher-priority key yields the next available API key');
$pdo->prepare("UPDATE credentials_metadata SET health = 'ready', throttle_until = NULL WHERE worker_id = :worker_id AND alias = 'build-user'")
    ->execute(['worker_id' => $workerId]);
$credentials->handleAuthFailure($workerId, 'build-user');
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'share-b', 'an auth_failed higher-priority key yields the next available API key');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'remainingQuotaStatus' => 'unknown',
        'priority' => 1,
    ]],
]);

$credentials->markHealth($workerId, 'build-user', 'exhausted', 'quota_exhausted');
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND alias = 'build-user'")
    ->execute(['worker_id' => $workerId]);
$credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'tie-b',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****tie1',
            'allowanceKnown' => false,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 3,
        ],
        [
            'alias' => 'tie-a',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****tie2',
            'allowanceKnown' => false,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 3,
        ],
    ],
]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'tie-a', 'equal priorities break the tie by alias order');
$pdo->prepare("DELETE FROM credentials_metadata WHERE worker_id = :worker_id AND alias IN ('tie-a', 'tie-b')")
    ->execute(['worker_id' => $workerId]);
$pdo->prepare("UPDATE credentials_metadata SET reset_at = NULL WHERE worker_id = :worker_id AND alias = 'build-user'")
    ->execute(['worker_id' => $workerId]);
$credentials->publishStatus($workerId, [
    'profiles' => [
        [
            'alias' => 'cached-login',
            'method' => 'cached_login',
            'maskedIdentifier' => 'cached Grok login',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 10,
        ],
        [
            'alias' => 'build-user',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****9f2a',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 1,
        ],
        [
            'alias' => 'share-b',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****cccc',
            'accountAllowanceRef' => 'allowance:aaa111',
            'allowanceKnown' => true,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
            'priority' => 2,
        ],
    ],
]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'build-user', 'dispatch returns to the highest-priority key after throttle and auth recovery');

$pickerSession = $sessions->create($workspaceId, $workerId, ['title' => 'Picker ignored']);
$patchedPicker = $sessions->patch($pickerSession['id'], [
    'expectedRevision' => (int) $pickerSession['revision'],
    'profileAlias' => 'unknown-pool',
]);
expect(($patchedPicker['profileAlias'] ?? '') !== 'unknown-pool', 'session profile PATCH cannot choose a key');
$pickerAccepted = $turns->send($patchedPicker, [
    'text' => 'picker cannot choose the dispatch key',
    'clientMessageId' => 'cred-picker',
    'expectedSessionRevision' => $patchedPicker['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$pickerPayloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$pickerPayloadStmt->execute(['id' => $pickerAccepted['turn']['id'] ?? '']);
$pickerPayload = json_decode((string) $pickerPayloadStmt->fetchColumn(), true);
expect(($pickerPayload['profileAlias'] ?? '') === 'build-user', 'session profile controls do not decide the dispatch key');

$legacySession = $sessions->create($workspaceId, $workerId, ['title' => 'Legacy alias']);
$pdo->prepare("UPDATE sessions SET profile_alias = 'cached-login' WHERE id = :id")->execute(['id' => $legacySession['id']]);
$legacySession = $sessions->get($legacySession['id']) ?? $legacySession;
$legacyAccepted = $turns->send($legacySession, [
    'text' => 'legacy cached-login session still dispatch',
    'clientMessageId' => 'cred-legacy',
    'expectedSessionRevision' => $legacySession['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'fast'],
    'attachmentIds' => [],
]);
$legacyPayloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$legacyPayloadStmt->execute(['id' => $legacyAccepted['turn']['id'] ?? '']);
$legacyPayload = json_decode((string) $legacyPayloadStmt->fetchColumn(), true);
expect(($legacyPayload['profileAlias'] ?? '') === 'build-user' && ($legacyPayload['speed'] ?? '') === 'fast', 'an old session alias still dispatches with the selected key and Fast setting');

$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 5 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$httpCreateHeaders = $headers;
$httpCreateHeaders['Idempotency-Key'] = 'cred-http-create-' . substr($enrolled['id'], 0, 8);
$httpCreated = $app->handle('POST', '/api/v1/sessions', $httpCreateHeaders, json_encode([
    'title' => 'HTTP automatic key',
    'profileAlias' => 'cached-login',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($httpCreated->status === 200 && (($httpCreated->payload['data']['profileAlias'] ?? '') === 'build-user'), 'HTTP session create ignores a client profileAlias');
$httpSessionId = (string) ($httpCreated->payload['data']['id'] ?? '');
$httpSendHeaders = $headers;
$httpSendHeaders['Idempotency-Key'] = 'cred-http-send-' . substr($enrolled['id'], 0, 8);
$httpSent = $app->handle('POST', '/api/v1/sessions/' . $httpSessionId . '/messages', $httpSendHeaders, json_encode([
    'text' => 'http automatic key',
    'clientMessageId' => 'cred-http-send',
    'expectedSessionRevision' => (int) ($httpCreated->payload['data']['revision'] ?? 0),
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'profileAlias' => 'cached-login',
    'attachmentIds' => [],
], JSON_UNESCAPED_SLASHES) ?: '{}');
$httpTurnId = (string) ($httpSent->payload['data']['turn']['id'] ?? '');
$httpPayloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$httpPayloadStmt->execute(['id' => $httpTurnId]);
$httpPayload = json_decode((string) $httpPayloadStmt->fetchColumn(), true);
expect($httpSent->status === 200 && ($httpPayload['profileAlias'] ?? '') === 'build-user', 'HTTP send ignores a client profileAlias and stores the selected key');
$httpSession = $sessions->get($httpSessionId) ?? [];
$httpPatchHeaders = $headers;
$httpPatchHeaders['Idempotency-Key'] = 'cred-http-patch-' . substr($enrolled['id'], 0, 8);
$httpPatched = $app->handle('PATCH', '/api/v1/sessions/' . $httpSessionId, $httpPatchHeaders, json_encode([
    'expectedRevision' => (int) ($httpSession['revision'] ?? 0),
    'profileAlias' => 'cached-login',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($httpPatched->status === 200 && (($httpPatched->payload['data']['profileAlias'] ?? '') === 'build-user'), 'HTTP session PATCH ignores a client profileAlias');
$pdo->prepare("UPDATE commands SET status = 'succeeded', lease_owner = NULL, lease_expires_at = NULL WHERE session_id IN (:picker, :legacy, :http) AND status IN ('queued', 'claimed', 'running', 'dispatching')")
    ->execute(['picker' => $pickerSession['id'], 'legacy' => $legacySession['id'], 'http' => $httpSessionId]);

$secretPromptRejected = false;
try {
    $freshSecret = $sessions->get($session['id']) ?? $session;
    $turns->send($freshSecret, [
        'text' => 'use this key xai-not-a-real-secret-value',
        'clientMessageId' => 'cred-secret-prompt',
        'expectedSessionRevision' => $freshSecret['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $secretPromptRejected = $error->getMessage() === 'secret_prompt';
}
expect($secretPromptRejected, 'a prompt cannot carry a secret-like credential');
$projectScopeRejected = false;
try {
    $freshScope = $sessions->get($session['id']) ?? $session;
    $turns->send($freshScope, [
        'text' => 'child cannot change project',
        'clientMessageId' => 'cred-project-scope',
        'expectedSessionRevision' => $freshScope['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
        'projectId' => '00000000-0000-4000-8000-000000000001',
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $projectScopeRejected = $error->getMessage() === 'project_scope';
}
expect($projectScopeRejected, 'a prompt cannot implicitly change the project scope');

$turnRow = $pdo->prepare('SELECT * FROM turns WHERE id = :id');
$turnRow->execute(['id' => $accepted['turn']['id'] ?? '']);
$turn = $turnRow->fetch();
$credentials->recordTurnUsage(is_array($turn) ? $turn : [], [
    'inputTokens' => 11,
    'outputTokens' => 7,
    'totalTokens' => 18,
    'billedAmount' => null,
], 'acp');
$usage = $pdo->query("SELECT billed_class, billed_amount, remaining_quota_status, provider_report_key FROM usage_records WHERE turn_id = " . $pdo->quote((string) ($accepted['turn']['id'] ?? '')))->fetch();
expect(is_array($usage) && $usage['billed_class'] === 'unknown' && $usage['billed_amount'] === null && $usage['remaining_quota_status'] === 'unknown', 'usage records keep nullable cost and unknown remaining quota');
$credentials->recordTurnUsage(is_array($turn) ? $turn : [], ['billedAmount' => null], 'acp');
$dup = (int) $pdo->query("SELECT COUNT(*) FROM usage_records WHERE provider_report_key = " . $pdo->quote('turn:' . ($accepted['turn']['id'] ?? '') . ':acp'))->fetchColumn();
expect($dup === 1, 'usage unique provider report key prevents duplicate rows');

$budget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $budget['revision'],
    'requirePreciseDollarCap' => true,
    'hardDollarCap' => 1,
]);
$budgetBlocked = false;
try {
    $credentials->assertBudget($session['id']);
} catch (InvalidArgumentException $error) {
    $budgetBlocked = $error->getMessage() === 'budget_data_unavailable';
}
expect($budgetBlocked, 'precise budget cap fails closed when billed usage is unknown');
$reset = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $reset['revision'],
    'requirePreciseDollarCap' => false,
    'hardDollarCap' => null,
    'maxTurns' => null,
    'timeCapSeconds' => null,
]);

$disabled = $credentials->findByAlias($workerId, 'unknown-pool');
$ownerDisabled = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($ownerDisabled), 'build-user remains registered before disable');
$pdo->prepare("UPDATE credentials_metadata SET enabled = 0, health = 'disabled' WHERE id = :id")->execute(['id' => $ownerDisabled['id']]);
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'build-user',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****9f2a',
        'accountAllowanceRef' => 'allowance:aaa111',
        'allowanceKnown' => true,
        'health' => 'ready',
        'enabled' => true,
        'permittedModels' => ['grok-4.7', 'grok-4.6'],
        'remainingQuotaStatus' => 'unknown',
    ]],
]);
$afterRepublish = $credentials->findByAlias($workerId, 'build-user');
expect(is_array($afterRepublish) && (int) $afterRepublish['enabled'] === 0, 'worker republish cannot undo a remote disable');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'unknown-pool',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'allowanceKnown' => false,
        'health' => 'auth_failed',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'blockedReason' => 'auth_failed',
    ]],
]);
$authBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'unknown-pool', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $authBlocked = $error->getMessage() === 'profile_auth_failed';
}
expect($authBlocked, 'auth_failed profiles are refused before dispatch');
expect(is_array($disabled), 'unknown-pool profile remains registered');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'unknown-pool',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'allowanceKnown' => false,
        'health' => 'exhausted',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'blockedReason' => 'quota_exhausted',
    ]],
]);
$exhaustedBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'unknown-pool', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $exhaustedBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($exhaustedBlocked, 'exhausted profiles are refused without switching');
$credentials->publishStatus($workerId, [
    'profiles' => [[
        'alias' => 'unknown-pool',
        'method' => 'user_api_key',
        'maskedIdentifier' => '****bbbb',
        'allowanceKnown' => false,
        'health' => 'throttled',
        'enabled' => true,
        'permittedModels' => ['grok-4.7'],
        'blockedReason' => 'rate_throttle',
    ]],
]);
$throttledBlocked = false;
try {
    $credentials->assertDispatchAllowed($workerId, 'unknown-pool', 'grok-4.7', 'standard', null);
} catch (InvalidArgumentException $error) {
    $throttledBlocked = $error->getMessage() === 'profile_unavailable';
}
expect($throttledBlocked, 'throttled profiles are refused before dispatch');

$beat = $app->handle('POST', '/api/v1/worker/heartbeat', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cred-beat-' . substr($enrolled['id'], 0, 8),
], '{"start":true,"version":"0.0.0"}');
expect($beat->status === 200 && isset($beat->payload['data']['budget']['maxParallelSessions']), 'worker heartbeat publishes non-secret budget settings');
expect(isset($beat->payload['data']['credentialPolicy']) && is_array($beat->payload['data']['credentialPolicy']), 'worker heartbeat publishes non-secret credential policy');
expect(isset($beat->payload['data']['budget']['billedClass']), 'worker heartbeat publishes aggregate billed class');
$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 4 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$manageHeaders = $headers;
$manageHeaders['Idempotency-Key'] = 'cred-manage-' . substr($enrolled['id'], 0, 8);
$queuedManage = $app->handle('POST', '/api/v1/credentials/manage-request', $manageHeaders, json_encode([
    'alias' => 'build-user',
    'action' => 'replace',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($queuedManage->status === 400 && ($queuedManage->payload['error']['details']['reason'] ?? '') === 'cli_only', 'remote credential manage requests stay CLI-only');
$secretManage = $app->handle('POST', '/api/v1/credentials/manage-request', array_merge($manageHeaders, ['Idempotency-Key' => 'cred-manage-secret-' . substr($enrolled['id'], 0, 8)]), json_encode([
    'alias' => 'build-user',
    'action' => 'add',
    'apiKey' => 'super-secret',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($secretManage->status === 400 && ($secretManage->payload['error']['details']['reason'] ?? '') === 'secret_field', 'credential manage request rejects a secret field');
$listedManage = $app->handle('GET', '/api/v1/credentials', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
]);
$manageJson = json_encode($listedManage->payload) ?: '';
$listedRequests = $listedManage->payload['data']['manageRequests'] ?? [];
expect(is_array($listedRequests) && $listedRequests === [] && !str_contains($manageJson, 'super-secret'), 'GET /credentials lists no remote manage requests and no secrets');
$legacyManageId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
$pdo->prepare('INSERT INTO credential_manage_requests (id, worker_id, alias, action, status, created_at, updated_at) VALUES (:id, :worker_id, :alias, :action, :status, UTC_TIMESTAMP(), UTC_TIMESTAMP())')
    ->execute(['id' => $legacyManageId, 'worker_id' => $workerId, 'alias' => 'build-user', 'action' => 'replace', 'status' => 'pending']);
$beatManage = $app->handle('POST', '/api/v1/worker/heartbeat', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cred-beat-manage-' . substr($enrolled['id'], 0, 8),
], '{"start":false,"version":"0.0.0"}');
$pendingManage = $beatManage->payload['data']['pendingCredentialRequests'] ?? [];
expect(is_array($pendingManage) && ($pendingManage[0]['alias'] ?? '') === 'build-user', 'heartbeat returns leftover pending credential manage requests');
$ackManage = $app->handle('POST', '/api/v1/worker/credential-manage-ack', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cred-ack-manage-' . substr($enrolled['id'], 0, 8),
], json_encode(['ids' => [$legacyManageId]], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($ackManage->status === 200 && (int) ($ackManage->payload['data']['acked'] ?? 0) === 1, 'worker can acknowledge a leftover local credential-management request');
$budgetHeaders = $headers;
$budgetHeaders['Idempotency-Key'] = 'cred-budget-' . substr($enrolled['id'], 0, 8);
$budgetNow = $credentials->publicBudget();
$budgetPatch = $app->handle('PATCH', '/api/v1/credentials/budget', $budgetHeaders, json_encode([
    'expectedRevision' => $budgetNow['revision'],
    'maxParallelSessions' => 3,
], JSON_UNESCAPED_SLASHES) ?: '{}');
$budgetReplay = $app->handle('PATCH', '/api/v1/credentials/budget', $budgetHeaders, json_encode([
    'expectedRevision' => $budgetNow['revision'],
    'maxParallelSessions' => 3,
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($budgetPatch->status === 200 && $budgetReplay->status === 200 && ($budgetReplay->payload['data']['revision'] ?? null) === ($budgetPatch->payload['data']['revision'] ?? null), 'budget PATCH Idempotency-Key replay returns the same revision');

$parallelBudget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $parallelBudget['revision'],
    'maxParallelSessions' => 1,
]);
$readyUnknown = $credentials->findByAlias($workerId, 'unknown-pool');
if (is_array($readyUnknown)) {
    $credentials->publishStatus($workerId, [
        'profiles' => [[
            'alias' => 'unknown-pool',
            'method' => 'user_api_key',
            'maskedIdentifier' => '****bbbb',
            'allowanceKnown' => false,
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => ['grok-4.7', 'grok-4.6'],
            'remainingQuotaStatus' => 'unknown',
        ]],
    ]);
}
$capA = $sessions->create($workspaceId, $workerId, ['title' => 'Cap A', 'profileAlias' => 'cached-login']);
$capB = $sessions->create($workspaceId, $workerId, ['title' => 'Cap B', 'profileAlias' => 'cached-login']);
$turns->send($capA, [
    'text' => 'cap a',
    'clientMessageId' => 'cred-cap-a',
    'expectedSessionRevision' => $capA['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$turns->send($capB, [
    'text' => 'cap b',
    'clientMessageId' => 'cred-cap-b',
    'expectedSessionRevision' => $capB['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$claim = $app->handle('POST', '/api/v1/worker/claim', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cred-claim-' . substr($enrolled['id'], 0, 8),
], json_encode(['epoch' => (int) ($beat->payload['data']['epoch'] ?? 1), 'limit' => 2], JSON_UNESCAPED_SLASHES) ?: '{}');
$claimedTurns = 0;
foreach (($claim->payload['data']['commands'] ?? []) as $command) {
    if (in_array(($command['type'] ?? ''), ['session.turn', 'workflow.prompt'], true)) {
        $claimedTurns++;
    }
}
expect($claim->status === 200 && $claimedTurns === 1, 'owner max parallel sessions caps worker claim');
$restoreParallel = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $restoreParallel['revision'],
    'maxParallelSessions' => 3,
]);

$timeSession = $sessions->create($workspaceId, $workerId, ['title' => 'Time cap', 'profileAlias' => 'cached-login']);
$pdo->prepare('UPDATE sessions SET created_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 30 SECOND) WHERE id = :id')->execute(['id' => $timeSession['id']]);
$timeBudget = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $timeBudget['revision'],
    'timeCapSeconds' => 5,
]);
$timeFresh = $sessions->get($timeSession['id']) ?? $timeSession;
$timeBlocked = false;
try {
    $turns->send($timeFresh, [
        'text' => 'after time cap',
        'clientMessageId' => 'cred-time',
        'expectedSessionRevision' => $timeFresh['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $timeBlocked = $error->getMessage() === 'budget_time_cap';
}
$paused = $sessions->get($timeSession['id']);
expect($timeBlocked && is_array($paused) && ($paused['state'] ?? '') === 'paused', 'time cap pauses the session at a safe boundary');
$resetTime = $credentials->publicBudget();
$credentials->patchBudget([
    'expectedRevision' => $resetTime['revision'],
    'timeCapSeconds' => null,
    'maxParallelSessions' => 3,
    'requirePreciseDollarCap' => false,
    'hardDollarCap' => null,
]);
$pdo->prepare("DELETE FROM credentials_metadata WHERE worker_id = :worker_id AND credential_method = 'user_api_key'")
    ->execute(['worker_id' => $workerId]);
expect($credentials->selectDispatchAlias($workerId, 'grok-4.7') === 'cached-login', 'dispatch uses cached login when no API key exists');
$cachedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Cached fallback']);
expect(($cachedSession['profileAlias'] ?? '') === 'cached-login', 'session creation stores cached login when no API key exists');
$cachedAccepted = $turns->send($cachedSession, [
    'text' => 'cached login fallback',
    'clientMessageId' => 'cred-cached-fallback',
    'expectedSessionRevision' => $cachedSession['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'profileAlias' => 'build-user',
    'attachmentIds' => [],
]);
$cachedPayloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$cachedPayloadStmt->execute(['id' => $cachedAccepted['turn']['id'] ?? '']);
$cachedPayload = json_decode((string) $cachedPayloadStmt->fetchColumn(), true);
expect(($cachedPayload['profileAlias'] ?? '') === 'cached-login', 'empty key list dispatch payload uses cached login');
