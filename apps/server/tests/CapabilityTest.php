<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Session\CapabilityCatalogue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use Agentator\Server\Workspace\InventoryService;
use Agentator\Server\Workspace\ProjectService;
use Agentator\Server\Workspace\WorkspaceCommand;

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
    expect(false, 'capability tests require a valid local .env');
    return;
}

$pinned = CapabilityCatalogue::pinned();
expect($pinned['defaultModel'] === 'grok-4.7' && $pinned['defaultMode'] === 'agent', 'catalogue defaults stay on grok-4.7 and agent');
expect($pinned['speedExposed'] === true && $pinned['effortExposed'] === true, 'speed and effort are exposed');
$modelIds = array_column($pinned['models'], 'id');
expect($modelIds === ['grok-4.7', 'grok-4.6', 'composer-2.5'], 'catalogue offers verified first-party models');
expect(!in_array('claude-opus-5', $modelIds, true) && !in_array('fixture', $modelIds, true), 'catalogue hides third-party and fixture models');

$ok = CapabilityCatalogue::validateSelection([
    'selection' => ['kind' => 'native', 'mode' => 'plan'],
    'model' => ['id' => 'grok-4.6', 'speed' => 'standard'],
], $pinned);
expect($ok['modelId'] === 'grok-4.6' && $ok['mode'] === 'plan', 'verified model and native plan mode are accepted');

$rejected = [];
foreach ([
    ['model' => ['id' => 'claude-opus-5', 'speed' => 'standard'], 'selection' => ['kind' => 'native', 'mode' => 'agent']],
    ['model' => ['id' => 'grok-4.7', 'speed' => 'turbo'], 'selection' => ['kind' => 'native', 'mode' => 'agent']],
    ['model' => ['id' => 'composer-2.5', 'speed' => 'standard', 'effort' => 'high'], 'selection' => ['kind' => 'native', 'mode' => 'agent']],
    ['model' => ['id' => 'grok-4.7', 'speed' => 'standard'], 'selection' => ['kind' => 'native', 'mode' => 'ask']],
    ['model' => ['id' => 'grok-4.7', 'speed' => 'standard'], 'selection' => ['kind' => 'native', 'mode' => 'agent'], 'catalogueRevision' => 99],
] as $input) {
    try {
        CapabilityCatalogue::validateSelection($input, $pinned);
        $rejected[] = false;
    } catch (InvalidArgumentException $error) {
        $rejected[] = in_array($error->getMessage(), ['unsupported_capability', 'stale_catalogue'], true);
    }
}
expect(!in_array(false, $rejected, true), 'unknown model, unknown speed, composer effort, ask mode, and stale catalogue fail closed');
$fast = CapabilityCatalogue::validateSelection([
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'fast', 'effort' => 'high'],
], $pinned);
expect($fast['speed'] === 'fast' && $fast['effort'] === 'high', 'fast speed and grok effort are accepted');
$composer = CapabilityCatalogue::validateSelection([
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'composer-2.5', 'speed' => 'fast'],
], $pinned);
expect($composer['modelId'] === 'composer-2.5' && $composer['speed'] === 'fast', 'composer-2.5 is accepted');

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Capability test worker', '0.0.0');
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
$inventory->publish($workerId, [[
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'CapRepo'), 0, 32),
    'relativePath' => 'CapRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$catalogue = new CapabilityCatalogue($pdo, $changes);
$published = $catalogue->publish($workerId, [
    'revision' => 1,
    'source' => 'worker-probe',
    'models' => [['id' => 'grok-4.7'], ['id' => 'claude-opus-5'], ['id' => 'grok-4.6']],
    'modes' => ['agent', 'plan', 'ask'],
]);
expect(array_column($published['models'], 'id') === ['grok-4.7', 'grok-4.6', 'composer-2.5'], 'published snapshot drops unverified models');
expect(array_column($published['modes'], 'id') === ['agent', 'plan'], 'published snapshot drops unsupported modes');

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Capability session']);
$unknown = false;
try {
    $turns->send($session, [
        'text' => 'reject unknown model',
        'clientMessageId' => 'cap-unknown',
        'expectedSessionRevision' => $session['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'claude-opus-5', 'speed' => 'standard'],
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $unknown = $error->getMessage() === 'unsupported_capability';
}
expect($unknown, 'unknown model is not dispatched');
$fixtureRejected = false;
try {
    $turns->send($session, [
        'text' => 'reject fixture model',
        'clientMessageId' => 'cap-fixture',
        'expectedSessionRevision' => $session['revision'],
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
    ]);
} catch (InvalidArgumentException $error) {
    $fixtureRejected = $error->getMessage() === 'unsupported_capability';
}
expect($fixtureRejected, 'fixture model is not dispatched unless the worker advertises fixture');
expect(($session['model'] ?? '') === 'grok-4.7' && ($session['mode'] ?? '') === 'agent', 'new sessions default to grok-4.7 and agent');
$legacy = $pdo->prepare('UPDATE sessions SET model_default = :model_default, mode_default = :mode_default WHERE id = :id');
$legacy->execute(['model_default' => 'default', 'mode_default' => 'default', 'id' => $session['id']]);
$projected = $sessions->get($session['id']);
expect(($projected['model'] ?? '') === 'grok-4.7' && ($projected['mode'] ?? '') === 'agent', 'legacy default model and mode project as grok-4.7 and agent');
$restore = $pdo->prepare('UPDATE sessions SET model_default = :model_default, mode_default = :mode_default WHERE id = :id');
$restore->execute(['model_default' => 'grok-4.7', 'mode_default' => 'agent', 'id' => $session['id']]);
$session = $sessions->get($session['id']) ?? $session;

$accepted = $turns->send($session, [
    'text' => 'persist model and mode',
    'clientMessageId' => 'cap-ok',
    'expectedSessionRevision' => $session['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'plan'],
    'model' => ['id' => 'grok-4.6', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
expect(($accepted['turn']['modelId'] ?? '') === 'grok-4.6' && ($accepted['turn']['mode'] ?? '') === 'plan', 'turn stores chosen model and native mode');
$messages = $turns->messages($session['id'], ['limit' => 10]);
$owner = $messages['items'][0] ?? [];
expect(($owner['modelId'] ?? '') === 'grok-4.6' && ($owner['mode'] ?? '') === 'plan', 'visible message metadata stores model and mode');

$planClaim = null;
for ($i = 0; $i < 5 && $planClaim === null; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $session['id']) {
            $planClaim = $command;
        }
    }
}
expect(is_array($planClaim), 'plan turn is claimable');
$artifactEvent = [
    'eventId' => 'evt-plan-' . substr($enrolled['id'], 0, 8),
    'commandId' => $planClaim['id'],
    'fencingGeneration' => $planClaim['fencingGeneration'],
    'attempt' => $planClaim['attempt'],
    'status' => 'succeeded',
    'result' => [
        'text' => 'plan ready',
        'durationMs' => 9,
        'terminal' => 'succeeded',
        'adapter' => 'acp-stdio',
        'artifact' => [
            'rootId' => 'workspace',
            'relativePath' => 'plans/native.plan.md',
            'contentHash' => str_repeat('ab', 32),
            'size' => 42,
        ],
    ],
    'receipt' => ['executed' => true, 'adapter' => 'acp-stdio'],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $artifactEvent);
$turns->applyAcceptedEvent((string) $planClaim['id'], $artifactEvent);
$after = $turns->messages($session['id'], ['limit' => 10]);
$assistant = null;
foreach ($after['items'] as $item) {
    if (($item['role'] ?? '') === 'assistant') {
        $assistant = $item;
    }
}
expect(($assistant['artifact']['relativePath'] ?? '') === 'plans/native.plan.md', 'plan artifact reference is stored without the plan body');
expect(!str_contains(json_encode($after) ?: '', '# Plan body'), 'change and transcript payloads do not store plan bodies');

$revisionStmt = $pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
$revisionStmt->execute(['id' => $session['id']]);
$followRevision = (int) $revisionStmt->fetchColumn();
$session['revision'] = $followRevision;
$follow = $turns->send($session, [
    'text' => 'switch to agent with plan ref',
    'clientMessageId' => 'cap-agent',
    'expectedSessionRevision' => $followRevision,
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$payloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$payloadStmt->execute(['id' => $follow['turn']['id'] ?? '']);
$followPayload = json_decode((string) $payloadStmt->fetchColumn(), true);
expect(($followPayload['nativeFileRef'] ?? '') === 'plans/native.plan.md', 'later turns attach the native plan file reference');

$normalized = WorkspaceCommand::safeCloneUrl('https://GitHub.com/Example/Repo.git');
expect($normalized === 'https://github.com/Example/Repo.git', 'clone URLs normalize the host');

$worker = $workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'acp'],
]);
$primary = $workers->primaryWorker();
if (!is_array($primary) || (string) ($primary['id'] ?? '') !== $workerId) {
    sleep(1);
    $worker = $workers->heartbeat($worker, [
        'start' => false,
        'version' => '0.0.0',
        'capabilities' => ['heartbeat', 'inventory', 'acp'],
    ]);
}
$login = (new AuthSessionService($pdo, $config))->create('Capability HTTP', 'test', '127.0.0.1');
$app = new App($config, $root . '/migrations');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$headers = [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
    Csrf::HEADER => $login['csrf'],
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'cap-http-' . substr($enrolled['id'], 0, 8),
];
$httpSession = $sessions->create($workspaceId, $workerId, ['title' => 'Capability HTTP']);
$rejectedHttp = $app->handle('POST', '/api/v1/sessions/' . $httpSession['id'] . '/messages', $headers, json_encode([
    'text' => 'nope',
    'clientMessageId' => 'cap-http-bad',
    'expectedSessionRevision' => $httpSession['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'gpt-5.5', 'speed' => 'standard'],
    'attachmentIds' => [],
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($rejectedHttp->status === 400 && ($rejectedHttp->payload['error']['details']['reason'] ?? '') === 'unsupported_capability', 'HTTP rejects unknown models with a capability error');
$caps = $app->handle('GET', '/api/v1/capabilities', [
    'Cookie' => Cookies::NAME . '=' . $login['token'],
    'Origin' => $origin,
]);
expect($caps->status === 200 && ($caps->payload['data']['defaultModel'] ?? '') === 'grok-4.7', 'capabilities endpoint returns the verified catalogue');
$workerCaps = $app->handle('GET', '/api/v1/capabilities', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
]);
expect($workerCaps->status === 401, 'worker secrets cannot read browser capability routes');
