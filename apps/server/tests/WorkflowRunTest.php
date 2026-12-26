<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Persistence\Migrator;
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
    expect(false, 'workflow run tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261226_0014_workflow_dispatch', 'workflow dispatch migration applied');
$runMigration = (string) file_get_contents($root . '/migrations/20261226_0013_workflow_runs.sql');
expect(!str_contains(strtolower($runMigration), 'insert into workflow_'), 'run migration inserts zero workflow rows');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name IN ('Auto Plan', 'Example only')")->fetchColumn() === 0, 'fresh migrate still has no seeded workflow definitions');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Workflow run test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'RunRepo'), 0, 32),
    'relativePath' => 'RunRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$suffix = substr($enrolled['id'], 0, 8);

$publish = static function (string $name, array $program) use ($workflows): array {
    $created = $workflows->create(['name' => $name, 'draft' => $program]);
    return $workflows->patch($created['id'], ['expectedRevision' => 1, 'publish' => true, 'draft' => $program]);
};

$sequenceProgram = [
    'schemaVersion' => 1,
    'name' => 'Sequence fixture',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'set1',
            'type' => 'set_variable',
            'name' => 'stepNote',
            'value' => ['literal' => 'ready'],
        ],
        [
            'id' => 'gate1',
            'type' => 'approval',
            'template' => 'Approve the fixture sequence',
            'saveAs' => 'gateDecision',
            'decisions' => ['approved', 'rejected'],
        ],
        [
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Placeholder prompt',
            'template' => 'Continue {{userPrompt}}',
            'nativeMode' => 'agent',
        ],
    ],
];
$requiredProgram = [
    'schemaVersion' => 1,
    'name' => 'Required input',
    'inputs' => [['name' => 'topic', 'type' => 'string', 'required' => true]],
    'blocks' => [[
        'id' => 'set1',
        'type' => 'set_variable',
        'name' => 'topicCopy',
        'value' => ['var' => 'topic'],
    ]],
];
$longProgram = [
    'schemaVersion' => 1,
    'name' => 'Bounded ticks',
    'inputs' => [],
    'blocks' => [],
];
for ($i = 1; $i <= 20; $i++) {
    $longProgram['blocks'][] = [
        'id' => 'set' . $i,
        'type' => 'set_variable',
        'name' => 'n' . $i,
        'value' => ['literal' => $i],
    ];
}
$deferredProgram = json_decode((string) file_get_contents(dirname($root, 2) . '/packages/contracts/fixtures/workflows/valid-nested.json'), true);

$sequenceDef = $publish('WFRUN sequence ' . $suffix, $sequenceProgram);
$requiredDef = $publish('WFRUN required ' . $suffix, $requiredProgram);
$longDef = $publish('WFRUN long ' . $suffix, $longProgram);
$deferredDef = $publish('WFRUN nested ' . $suffix, is_array($deferredProgram) ? $deferredProgram : $sequenceProgram);
$promptDef = $publish('WFRUN prompt ' . $suffix, json_decode((string) file_get_contents(dirname($root, 2) . '/packages/contracts/fixtures/workflows/valid-three-prompt.json'), true));

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Run A ' . $suffix]);
$startInput = static function (array $session, array $definition, string $text, string $clientId, array $inputs = []) use ($sessions): array {
    $fresh = $sessions->get($session['id']) ?? $session;
    return [
        'text' => $text,
        'selection' => [
            'kind' => 'workflow',
            'definitionId' => $definition['id'],
            'version' => $definition['currentVersion'],
            'inputs' => $inputs,
        ],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => $clientId,
        'expectedSessionRevision' => $fresh['revision'],
    ];
};

$beforeMessages = (int) $pdo->query('SELECT COUNT(*) FROM messages WHERE session_id = ' . $pdo->quote($session['id']))->fetchColumn();
$invalid = false;
try {
    $runs->start($session, $startInput($session, $requiredDef, 'need topic', 'invalid-' . $suffix, []));
} catch (InvalidArgumentException $error) {
    $invalid = $error->getMessage() === 'invalid_input';
}
$afterInvalidMessages = (int) $pdo->query('SELECT COUNT(*) FROM messages WHERE session_id = ' . $pdo->quote($session['id']))->fetchColumn();
$afterInvalidRuns = (int) $pdo->query('SELECT COUNT(*) FROM workflow_runs WHERE session_id = ' . $pdo->quote($session['id']))->fetchColumn();
expect($invalid && $afterInvalidMessages === $beforeMessages && $afterInvalidRuns === 0, 'invalid inputs create neither message nor run');

$deferred = false;
try {
    $runs->start($session, $startInput($session, $deferredDef, 'nested', 'deferred-' . $suffix));
} catch (InvalidArgumentException $error) {
    $deferred = $error->getMessage() === 'deferred_block';
}
expect($deferred, 'deferred nested blocks fail closed at start');

$started = $runs->start($session, $startInput($session, $sequenceDef, 'Implement the requested feature', 'start-' . $suffix));
$runId = (string) ($started['run']['id'] ?? '');
$messageId = (string) ($started['message']['id'] ?? '');
expect($runId !== '' && $messageId !== '', 'custom-mode send creates a run and the original message');
expect(($started['message']['content'] ?? '') === 'Implement the requested feature', 'original user prompt is stored once');
$ownerCount = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($session['id']) . " AND origin = 'manual'")->fetchColumn();
expect($ownerCount === 1, 'custom-mode send inserts one original user message');
$startedVars = [];
foreach (($started['run']['variables'] ?? []) as $variable) {
    if (is_array($variable) && isset($variable['name'])) {
        $startedVars[(string) $variable['name']] = $variable['value'] ?? null;
    }
}
expect(($startedVars['userPrompt'] ?? null) === 'Implement the requested feature', 'GET run snapshots the original userPrompt builtin');
expect(is_array($started['run']['blockRuns'] ?? null) && count($started['run']['blockRuns']) === 3, 'GET run includes the persisted block runs');
expect(($started['run']['status'] ?? '') === 'waiting_interaction', 'sequential fixture stops at approval');
expect((int) ($started['run']['cursor']['index'] ?? -1) === 1, 'cursor stops on the approval block');
$blockCount = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($runId))->fetchColumn();
expect($blockCount === 3, 'set_variable, approval, and the known later prompt each have one block run');
$note = $pdo->prepare("SELECT value_json FROM workflow_variables WHERE run_id = :run_id AND name = 'stepNote'");
$note->execute(['run_id' => $runId]);
expect(json_decode((string) $note->fetchColumn(), true) === 'ready', 'set_variable persists the evaluated value');

$session = $sessions->get($session['id']) ?? $session;
$replay = $runs->start($session, $startInput($session, $sequenceDef, 'Implement the requested feature', 'start-' . $suffix));
expect(($replay['run']['id'] ?? '') === $runId && ($replay['message']['id'] ?? '') === $messageId, 'replayed start returns the same run and message');
$replayBlocks = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($runId))->fetchColumn();
expect($replayBlocks === 3, 'replayed start does not duplicate block runs');

$runs->tick($runId);
$runs->tick($runId);
$tickBlocks = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($runId))->fetchColumn();
expect($tickBlocks === 3, 'repeated ticks do not duplicate block runs');

$freshRun = $runs->get($runId) ?? [];
$denied = $runs->answer($runId, ['decision' => 'rejected', 'expectedRevision' => $freshRun['revision'] ?? 0]);
expect(($denied['status'] ?? '') === 'cancelled', 'approval deny does not continue as success');
$promptJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($promptJobs === 0, 'denied approval does not materialize the later prompt job');

$sessionB = $sessions->create($workspaceId, $workerId, ['title' => 'Run B ' . $suffix]);
$approvedStart = $runs->start($sessionB, $startInput($sessionB, $sequenceDef, 'Approve then prompt', 'approve-' . $suffix));
$approvedId = (string) ($approvedStart['run']['id'] ?? '');
$approvedRun = $runs->get($approvedId) ?? [];
$continued = $runs->answer($approvedId, ['decision' => 'approved', 'expectedRevision' => $approvedRun['revision'] ?? 0]);
$gateDecision = null;
foreach (($continued['variables'] ?? []) as $variable) {
    if (is_array($variable) && ($variable['name'] ?? '') === 'gateDecision') {
        $gateDecision = $variable['value'] ?? null;
    }
}
expect($gateDecision === 'approved', 'approval saveAs stores the accepted decision');
expect(($continued['status'] ?? '') === 'running', 'approved gate continues to the prompt placeholder');
expect(($continued['cursor']['waiting']['kind'] ?? '') === 'prompt', 'cursor waits on the materialized prompt job');
$placeholder = $pdo->prepare("SELECT payload FROM commands WHERE session_id = :session_id AND type = 'workflow.prompt' LIMIT 1");
$placeholder->execute(['session_id' => $sessionB['id']]);
$payload = json_decode((string) $placeholder->fetchColumn(), true);
expect(is_array($payload) && ($payload['resolved'] ?? false) === true && is_string($payload['text'] ?? null) && $payload['text'] !== '', 'prompt job is materialized with a resolved template');
expect(in_array('workflow.prompt', CommandQueue::EXECUTABLE_TYPES, true), 'materialized prompt jobs are claimable native turns');

$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$held = $turns->send($sessionB, [
    'text' => 'manual during run',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'held-' . $suffix,
    'expectedSessionRevision' => $sessionB['revision'],
]);
$heldCommand = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$heldCommand->execute(['turn_id' => $held['turn']['id'] ?? '']);
expect($heldCommand->fetchColumn() === false, 'manual message during a reserved workflow segment stays behind the run');

$paused = $runs->pause($approvedId, ['expectedRevision' => ($runs->get($approvedId)['revision'] ?? 0)]);
expect(($paused['status'] ?? '') === 'paused_user', 'pause at a boundary persists paused_user');
$runs->tick($approvedId);
expect(($runs->get($approvedId)['status'] ?? '') === 'paused_user', 'paused run does not advance on tick');
$resumed = $runs->resume($approvedId, ['expectedRevision' => $paused['revision'] ?? 0]);
expect(($resumed['status'] ?? '') === 'running', 'resume continues the paused run');
$cancelled = $runs->cancel($approvedId, ['expectedRevision' => $resumed['revision'] ?? 0]);
expect(($cancelled['status'] ?? '') === 'cancelled', 'cancel marks the run cancelled');
$laterJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($sessionB['id']) . " AND type = 'workflow.prompt' AND status = 'queued'")->fetchColumn();
expect($laterJobs === 0, 'cancel does not leave later prompt jobs queued');
$cancelledMessages = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($sessionB['id']) . " AND origin = 'workflow' AND final_status = 'queued'")->fetchColumn();
expect($cancelledMessages === 0, 'cancel marks generated prompt messages cancelled');
$released = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$released->execute(['turn_id' => $held['turn']['id'] ?? '']);
expect(is_string($released->fetchColumn()), 'held manual message is released after the run ends');

$sessionC = $sessions->create($workspaceId, $workerId, ['title' => 'Run C ' . $suffix]);
$pinStart = $runs->start($sessionC, $startInput($sessionC, $promptDef, 'three prompts', 'pin-' . $suffix));
$pinId = (string) ($pinStart['run']['id'] ?? '');
$pinned = $runs->get($pinId) ?? [];
$v1Json = json_encode($pinned['program'] ?? [], JSON_UNESCAPED_SLASHES);
$workflows->patch($promptDef['id'], [
    'expectedRevision' => $promptDef['revision'],
    'publish' => true,
    'draft' => [
        'schemaVersion' => 1,
        'name' => 'Three prompts edited',
        'inputs' => [],
        'blocks' => [[
            'id' => 'p9',
            'type' => 'prompt',
            'label' => 'Edited',
            'template' => 'Edited {{userPrompt}}',
            'nativeMode' => 'agent',
        ]],
    ],
]);
$afterPublish = $runs->get($pinId) ?? [];
expect((int) ($afterPublish['version'] ?? 0) === 1, 'publishing v+1 does not change the pinned version');
expect(json_encode($afterPublish['program'] ?? [], JSON_UNESCAPED_SLASHES) === $v1Json, 'pinned program JSON stays the published version at start');
$promptDef = $workflows->get($promptDef['id']) ?? $promptDef;

$restart = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Run HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$listHeaders = [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
];
$workers->heartbeat($worker, [
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$primary = $workers->primaryWorker();
if (!is_array($primary) || (string) ($primary['id'] ?? '') !== $workerId) {
    sleep(1);
    $workers->heartbeat($worker, [
        'version' => '0.0.0',
        'capabilities' => ['heartbeat', 'inventory', 'fixture'],
    ]);
}
$getRun = $restart->handle('GET', '/api/v1/workflow-runs/' . $pinId, $listHeaders);
expect($getRun->status === 200 && ($getRun->payload['data']['id'] ?? '') === $pinId, 'GET run after a new App handle returns the same run');
expect(($getRun->payload['data']['status'] ?? '') === ($afterPublish['status'] ?? ''), 'restart GET returns the same status');
expect(($getRun->payload['data']['cursor']['index'] ?? null) === ($afterPublish['cursor']['index'] ?? null), 'restart GET returns the same cursor');

$sessionD = $sessions->create($workspaceId, $workerId, ['title' => 'Run D ' . $suffix]);
$longStart = $runs->start($sessionD, $startInput($sessionD, $longDef, 'bounded', 'long-' . $suffix));
$longId = (string) ($longStart['run']['id'] ?? '');
expect(($longStart['run']['status'] ?? '') === 'running', 'bounded tick leaves remaining pure steps unfinished');
expect((int) ($longStart['run']['cursor']['index'] ?? 0) === WorkflowRunService::MAX_TRANSITIONS, 'first tick stops at the transition cap');
$workers->heartbeat($worker, [
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$primary = $workers->primaryWorker();
if (!is_array($primary) || (string) ($primary['id'] ?? '') !== $workerId) {
    sleep(1);
    $workers->heartbeat($worker, [
        'version' => '0.0.0',
        'capabilities' => ['heartbeat', 'inventory', 'fixture'],
    ]);
}
$httpHeaders = [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'run-http-' . $suffix,
    Csrf::HEADER => $browser['csrf'],
];
$sessionE = $sessions->create($workspaceId, $workerId, ['title' => 'Run E ' . $suffix]);
$httpBody = json_encode($startInput($sessionE, $sequenceDef, 'HTTP workflow start', 'http-start-' . $suffix), JSON_UNESCAPED_SLASHES);
$httpStart = $restart->handle('POST', '/api/v1/sessions/' . $sessionE['id'] . '/messages', $httpHeaders, $httpBody ?: '{}');
$httpReplay = $restart->handle('POST', '/api/v1/sessions/' . $sessionE['id'] . '/messages', $httpHeaders, $httpBody ?: '{}');
expect($httpStart->status === 200 && ($httpStart->payload['data']['run']['id'] ?? '') !== '', 'HTTP custom-mode send creates a run');
expect(($httpStart->payload['data']['run']['id'] ?? '') === ($httpReplay->payload['data']['run']['id'] ?? ''), 'duplicated HTTP start returns the same run');
$httpRunId = (string) ($httpStart->payload['data']['run']['id'] ?? '');
$conflictHeaders = $httpHeaders;
$conflictBody = json_encode($startInput($sessionE, $sequenceDef, 'HTTP workflow start changed', 'http-start-' . $suffix), JSON_UNESCAPED_SLASHES);
$conflictHttp = $restart->handle('POST', '/api/v1/sessions/' . $sessionE['id'] . '/messages', $conflictHeaders, $conflictBody ?: '{}');
expect($conflictHttp->status === 409, 'HTTP conflicting Idempotency-Key on workflow start returns 409');
$startedIndex = (int) ($longStart['run']['cursor']['index'] ?? 0);
$workerHeaders = [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'run-heartbeat-' . $suffix,
];
$heartbeat = $restart->handle('POST', '/api/v1/worker/heartbeat', $workerHeaders, '{"version":"0.0.0"}');
$afterPoll = $runs->get($longId) ?? [];
expect($heartbeat->status === 200, 'authorized worker poll succeeds');
expect(
    (int) ($afterPoll['cursor']['index'] ?? 0) > $startedIndex || ($afterPoll['status'] ?? '') === 'completed',
    'worker poll ticks the scheduler without a browser timer'
);
expect(($afterPoll['status'] ?? '') === 'completed', 'continued ticks finish the bounded pure sequence');

$beforeChangeTick = $runs->get($httpRunId) ?? [];
$changesOnly = $restart->handle('GET', '/api/v1/changes', $listHeaders, null, ['REQUEST_URI' => '/api/v1/changes?after=0']);
$afterChangeTick = $runs->get($httpRunId) ?? [];
expect($changesOnly->status === 200, 'browser change poll only reads');
expect(($afterChangeTick['revision'] ?? 0) === ($beforeChangeTick['revision'] ?? -1), 'browser change poll does not advance a waiting run');

$builtin = false;
try {
    $runs->writeBuiltin($longId, 'userPrompt', 'overwrite');
} catch (InvalidArgumentException $error) {
    $builtin = $error->getMessage() === 'readonly_builtin';
}
expect($builtin, 'built-in variable overwrite is rejected');

$dupKey = false;
try {
    $pdo->prepare(
        'INSERT INTO workflow_block_runs
         (id, run_id, execution_key, block_id, frame_json, status, created_at, updated_at)
         VALUES (:id, :run_id, :execution_key, :block_id, :frame_json, :status, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
    )->execute([
        'id' => Ids::uuid(),
        'run_id' => $longId,
        'execution_key' => $longId . ':set1:root',
        'block_id' => 'set1',
        'frame_json' => '{"id":"root","indices":[]}',
        'status' => 'succeeded',
    ]);
} catch (Throwable) {
    $dupKey = true;
}
expect($dupKey, 'unique constraint prevents a duplicate execution key');

$source = (string) file_get_contents($root . '/src/Workflow/WorkflowRunService.php');
expect(!str_contains($source, 'proc_open') && !str_contains($source, 'curl_') && !str_contains($source, 'session/prompt'), 'interpreter source has no native provider call');
expect($pdo->inTransaction() === false, 'no database transaction remains open after interpreter work');

$completeSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run F ' . $suffix]);
$completeStart = $runs->start($completeSession, $startInput($completeSession, $sequenceDef, 'complete fixture', 'complete-' . $suffix));
$completeId = (string) ($completeStart['run']['id'] ?? '');
$completeRun = $runs->get($completeId) ?? [];
$runs->answer($completeId, ['decision' => 'approved', 'expectedRevision' => $completeRun['revision'] ?? 0]);
$finished = $runs->completeFixturePrompt($completeId, 'fixture only');
expect(($finished['status'] ?? '') === 'completed', 'fixture prompt completion can finish the sequential run');
$finishedMessages = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($completeSession['id']) . " AND origin = 'workflow' AND final_status = 'succeeded'")->fetchColumn();
expect($finishedMessages === 1, 'fixture prompt completion marks the generated message succeeded');

$threeDef = $publish('WFRUN three ' . $suffix, json_decode((string) file_get_contents(dirname($root, 2) . '/packages/contracts/fixtures/workflows/valid-three-prompt.json'), true));
$promptSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run G ' . $suffix]);
$promptStart = $runs->start($promptSession, $startInput($promptSession, $threeDef, 'three prompt fixture', 'three-' . $suffix));
$promptRunId = (string) ($promptStart['run']['id'] ?? '');
$nativeTurns = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($promptSession['id']) . " AND type = 'session.turn'")->fetchColumn();
expect($nativeTurns === 0, 'custom-mode start does not enqueue an extra native turn');
expect(($promptStart['run']['cursor']['waiting']['kind'] ?? '') === 'prompt', 'three-prompt fixture materializes only the first prompt');
$runs->completeFixturePrompt($promptRunId, 'first');
$afterFirst = $runs->get($promptRunId) ?? [];
expect((int) ($afterFirst['cursor']['index'] ?? -1) === 1, 'fixture completion advances to the second prompt');
$runs->completeFixturePrompt($promptRunId, 'second');
$afterSecond = $runs->get($promptRunId) ?? [];
expect((int) ($afterSecond['cursor']['index'] ?? -1) === 2, 'fixture completion advances to the third prompt');
$afterThird = $runs->completeFixturePrompt($promptRunId, 'third');
expect(($afterThird['status'] ?? '') === 'completed', 'three fixture prompt completions finish the run');
$promptBlocks = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($promptRunId))->fetchColumn();
expect($promptBlocks === 3, 'three-prompt fixture keeps one block run per prompt');

$pauseSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run H ' . $suffix]);
$pauseStart = $runs->start($pauseSession, $startInput($pauseSession, $sequenceDef, 'pause approval', 'pause-gate-' . $suffix));
$pauseId = (string) ($pauseStart['run']['id'] ?? '');
$pausedGate = $runs->pause($pauseId, ['expectedRevision' => ($runs->get($pauseId)['revision'] ?? 0)]);
expect(($pausedGate['status'] ?? '') === 'paused_user', 'pause during approval persists paused_user');
$pausedAnswer = false;
try {
    $runs->answer($pauseId, ['decision' => 'approved', 'expectedRevision' => $pausedGate['revision'] ?? 0]);
} catch (RuntimeException $error) {
    $pausedAnswer = $error->getMessage() === 'conflict';
}
expect($pausedAnswer, 'approval cannot be answered while the run is paused');
$resumedGate = $runs->resume($pauseId, ['expectedRevision' => $pausedGate['revision'] ?? 0]);
expect(($resumedGate['status'] ?? '') === 'waiting_interaction', 'resume after approval pause returns to waiting_interaction');
$secondAnswer = false;
$answered = $runs->answer($pauseId, ['decision' => 'approved', 'expectedRevision' => $resumedGate['revision'] ?? 0]);
try {
    $runs->answer($pauseId, ['decision' => 'approved', 'expectedRevision' => $answered['revision'] ?? 0]);
} catch (RuntimeException $error) {
    $secondAnswer = $error->getMessage() === 'conflict';
}
expect($secondAnswer, 'a second approval answer is rejected');
$runs->cancel($pauseId, ['expectedRevision' => ($runs->get($pauseId)['revision'] ?? 0)]);

$busySession = $sessions->create($workspaceId, $workerId, ['title' => 'Run I ' . $suffix]);
$busyStart = $runs->start($busySession, $startInput($busySession, $sequenceDef, 'busy run', 'busy-' . $suffix));
$busyConflict = false;
try {
    $runs->start($sessions->get($busySession['id']) ?? $busySession, $startInput($busySession, $sequenceDef, 'second start', 'busy-2-' . $suffix));
} catch (RuntimeException $error) {
    $busyConflict = $error->getMessage() === 'conflict';
}
expect($busyConflict && ($busyStart['run']['id'] ?? '') !== '', 'a second start while a run is active is rejected');
$runs->cancel((string) $busyStart['run']['id'], ['expectedRevision' => ($runs->get((string) $busyStart['run']['id'])['revision'] ?? 0)]);

$stalePause = false;
try {
    $runs->pause($httpRunId, ['expectedRevision' => 0]);
} catch (RuntimeException $error) {
    $stalePause = $error->getMessage() === 'conflict';
}
expect($stalePause, 'stale expectedRevision on pause is a conflict');

$unpublished = $workflows->create(['name' => 'WFRUN unpublished ' . $suffix, 'draft' => $sequenceProgram]);
$unpublishedStart = false;
$unpublishedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run unpublished ' . $suffix]);
$unpublishedInput = $startInput($unpublishedSession, $unpublished, 'unpublished', 'unpublished-' . $suffix);
$unpublishedInput['selection']['version'] = 1;
try {
    $runs->start($unpublishedSession, $unpublishedInput);
} catch (InvalidArgumentException $error) {
    $unpublishedStart = $error->getMessage() === 'workflow_unavailable';
}
expect($unpublishedStart, 'unpublished definitions cannot start');
$unpublishedHeaders = $httpHeaders;
$unpublishedHeaders['Idempotency-Key'] = 'run-unpublished-' . $suffix;
$unpublishedBody = json_encode($unpublishedInput, JSON_UNESCAPED_SLASHES);
$unpublishedHttp = $restart->handle('POST', '/api/v1/sessions/' . $unpublishedSession['id'] . '/messages', $unpublishedHeaders, $unpublishedBody ?: '{}');
expect($unpublishedHttp->status === 422 && ($unpublishedHttp->payload['error']['details']['reason'] ?? '') === 'workflow_unavailable', 'HTTP unpublished start fails closed with 422');

$httpControl = $runs->get($httpRunId) ?? [];
$pauseHeaders = $httpHeaders;
$pauseHeaders['Idempotency-Key'] = 'run-pause-' . $suffix;
$pauseHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/pause',
    $pauseHeaders,
    json_encode(['expectedRevision' => $httpControl['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($pauseHttp->status === 200 && ($pauseHttp->payload['data']['status'] ?? '') === 'paused_user', 'HTTP pause persists paused_user');
$resumeHeaders = $httpHeaders;
$resumeHeaders['Idempotency-Key'] = 'run-resume-' . $suffix;
$resumeHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/resume',
    $resumeHeaders,
    json_encode(['expectedRevision' => $pauseHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($resumeHttp->status === 200 && ($resumeHttp->payload['data']['status'] ?? '') === 'waiting_interaction', 'HTTP resume returns to waiting_interaction');
$answerHeaders = $httpHeaders;
$answerHeaders['Idempotency-Key'] = 'run-answer-' . $suffix;
$answerHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/answer',
    $answerHeaders,
    json_encode(['decision' => 'approved', 'expectedRevision' => $resumeHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($answerHttp->status === 200 && ($answerHttp->payload['data']['status'] ?? '') === 'running', 'HTTP approval answer continues the run');
$cancelHeaders = $httpHeaders;
$cancelHeaders['Idempotency-Key'] = 'run-cancel-' . $suffix;
$cancelHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/cancel',
    $cancelHeaders,
    json_encode(['expectedRevision' => $answerHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($cancelHttp->status === 200 && ($cancelHttp->payload['data']['status'] ?? '') === 'cancelled', 'HTTP cancel marks the run cancelled');

$foreignEnrolled = $workers->enroll('Workflow run foreign worker', '0.0.0');
$foreignWorker = $workers->authenticate([
    'X-Worker-Id' => $foreignEnrolled['installationId'],
    'Authorization' => 'Bearer ' . $foreignEnrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
$foreignWorkerId = (string) $foreignWorker['id'];
$workers->heartbeat($foreignWorker, [
    'start' => true,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$queue->ensureWorkspace($foreignWorkerId);
$foreignWorkspaceId = $inventory->workspaceId($foreignWorkerId);
$foreignSession = $sessions->create($foreignWorkspaceId, $foreignWorkerId, ['title' => 'Run foreign ' . $suffix]);
$foreignStart = $runs->start($foreignSession, $startInput($foreignSession, $sequenceDef, 'foreign run', 'foreign-' . $suffix));
$foreignRunId = (string) ($foreignStart['run']['id'] ?? '');
sleep(1);
$workers->heartbeat($worker, [
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$primary = $workers->primaryWorker();
if (!is_array($primary) || (string) ($primary['id'] ?? '') !== $workerId) {
    sleep(1);
    $workers->heartbeat($worker, [
        'version' => '0.0.0',
        'capabilities' => ['heartbeat', 'inventory', 'fixture'],
    ]);
}
$foreignGet = $restart->handle('GET', '/api/v1/workflow-runs/' . $foreignRunId, $listHeaders);
expect($foreignGet->status === 404, 'GET run from another workspace returns 404');
$foreignPause = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $foreignRunId . '/pause',
    $pauseHeaders,
    json_encode(['expectedRevision' => $foreignStart['run']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($foreignPause->status === 404, 'pause of a run from another workspace returns 404');
$runs->cancel($foreignRunId, ['expectedRevision' => ($runs->get($foreignRunId)['revision'] ?? 0)]);

$disabled = $workflows->patch($sequenceDef['id'], ['expectedRevision' => $sequenceDef['revision'], 'enabled' => false]);
$disabledStart = false;
$disabledSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run J ' . $suffix]);
try {
    $runs->start($disabledSession, $startInput($disabledSession, $disabled, 'disabled', 'disabled-' . $suffix));
} catch (InvalidArgumentException $error) {
    $disabledStart = $error->getMessage() === 'workflow_unavailable';
}
expect($disabledStart, 'disabled definitions cannot start');
$workflows->patch($sequenceDef['id'], ['expectedRevision' => $disabled['revision'], 'enabled' => true]);

$archived = $workflows->patch($requiredDef['id'], ['expectedRevision' => $requiredDef['revision'], 'archived' => true]);
$archivedStart = false;
$archivedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run K ' . $suffix]);
try {
    $runs->start($archivedSession, $startInput($archivedSession, $archived, 'archived', 'archived-' . $suffix));
} catch (InvalidArgumentException $error) {
    $archivedStart = $error->getMessage() === 'workflow_unavailable';
}
expect($archivedStart, 'archived definitions cannot start');

$staleVersion = false;
$staleSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run L ' . $suffix]);
$staleInput = $startInput($staleSession, $promptDef, 'stale version', 'stale-ver-' . $suffix);
$staleInput['selection']['version'] = 1;
try {
    $runs->start($staleSession, $staleInput);
} catch (InvalidArgumentException $error) {
    $staleVersion = $error->getMessage() === 'stale_workflow_version';
}
expect($staleVersion, 'start requires the exact current published version');

$secretWrite = false;
try {
    $runs->writeBuiltin($longId, 'apiToken', 'nope');
} catch (InvalidArgumentException $error) {
    $secretWrite = $error->getMessage() === 'secret_variable';
}
expect($secretWrite, 'secret-like variable names are rejected');

$pdo->prepare("UPDATE messages SET final_status = 'queued' WHERE session_id = :session_id AND origin = 'workflow'")
    ->execute(['session_id' => $sessionB['id']]);
$runs->tickDue();
$repaired = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($sessionB['id']) . " AND origin = 'workflow' AND final_status = 'queued'")->fetchColumn();
expect($repaired === 0, 'cancelled workflow messages left queued are repaired');

$failDef = $publish('WFRUN fail ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Runtime divide',
    'inputs' => [['name' => 'n', 'type' => 'number', 'required' => true]],
    'blocks' => [[
        'id' => 'set1',
        'type' => 'set_variable',
        'name' => 'ratio',
        'value' => ['op' => 'div', 'left' => ['literal' => 1], 'right' => ['var' => 'n']],
    ]],
]);
$failSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run M ' . $suffix]);
$failedStart = $runs->start($failSession, $startInput($failSession, $failDef, 'divide by zero', 'fail-' . $suffix, ['n' => 0]));
expect(($failedStart['run']['status'] ?? '') === 'failed', 'runtime set_variable failure marks the run failed');
expect(($failedStart['run']['cursor']['reason'] ?? '') === 'division_by_zero', 'failed run stores the expression error');

$deferredSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run N ' . $suffix]);
$deferredHeaders = $httpHeaders;
$deferredHeaders['Idempotency-Key'] = 'run-deferred-' . $suffix;
$deferredBody = json_encode($startInput($deferredSession, $deferredDef, 'deferred http', 'deferred-http-' . $suffix), JSON_UNESCAPED_SLASHES);
$deferredHttp = $restart->handle('POST', '/api/v1/sessions/' . $deferredSession['id'] . '/messages', $deferredHeaders, $deferredBody ?: '{}');
expect($deferredHttp->status === 422 && ($deferredHttp->payload['error']['details']['reason'] ?? '') === 'deferred_block', 'HTTP deferred start fails closed with 422');
$deferredRuns = (int) $pdo->query('SELECT COUNT(*) FROM workflow_runs WHERE session_id = ' . $pdo->quote($deferredSession['id']))->fetchColumn();
expect($deferredRuns === 0, 'HTTP deferred start creates no run');

$workerRun = $restart->handle('GET', '/api/v1/workflow-runs/' . $pinId, [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
]);
expect($workerRun->status === 401, 'worker credentials cannot read a workflow run');

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'WFRUN %'")->fetchAll();
foreach ($ids as $row) {
    if (!is_array($row)) {
        continue;
    }
    $id = (string) $row['id'];
    $runIds = $pdo->prepare('SELECT id, session_id FROM workflow_runs WHERE definition_id = :id');
    $runIds->execute(['id' => $id]);
    foreach ($runIds->fetchAll() as $run) {
        if (!is_array($run)) {
            continue;
        }
        $pdo->prepare('DELETE FROM workflow_variables WHERE run_id = :id')->execute(['id' => $run['id']]);
        $pdo->prepare('DELETE FROM workflow_block_runs WHERE run_id = :id')->execute(['id' => $run['id']]);
        $pdo->prepare('UPDATE turns SET run_id = NULL, block_execution_key = NULL WHERE run_id = :id')->execute(['id' => $run['id']]);
        $pdo->prepare('DELETE FROM workflow_runs WHERE id = :id')->execute(['id' => $run['id']]);
    }
    $pdo->prepare('DELETE FROM workflow_versions WHERE definition_id = :id')->execute(['id' => $id]);
    $pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id')->execute(['id' => $id]);
}
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'WFRUN %'")->fetchColumn() === 0, 'workflow run tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after run tests');
