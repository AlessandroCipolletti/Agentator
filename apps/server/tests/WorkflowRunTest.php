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
    expect(false, 'workflow run tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261227_0024_reliability_indexes', 'workflow dispatch migration applied');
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
    if ((int) ($created['currentVersion'] ?? 0) > 0) {
        return $created;
    }
    return $workflows->patch($created['id'], ['expectedRevision' => (int) $created['revision'], 'publish' => true, 'draft' => $program]);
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

$nestedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run nested start ' . $suffix]);
$nestedStart = $runs->start($nestedSession, $startInput($nestedSession, $deferredDef, 'nested', 'nested-start-' . $suffix, ['reviewEvery' => 4]));
expect(($nestedStart['run']['id'] ?? '') !== '' && ($nestedStart['run']['status'] ?? '') !== 'failed', 'nested for_each and if programs start instead of failing closed');
$runs->cancel((string) $nestedStart['run']['id'], ['expectedRevision' => $nestedStart['run']['revision'] ?? 0]);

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

$insertDef = $publish('WFRUN insert ' . $suffix, json_decode((string) file_get_contents(dirname($root, 2) . '/packages/contracts/fixtures/workflows/valid-three-prompt.json'), true));
$insertSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run insert ' . $suffix]);
$insertStart = $runs->start($insertSession, $startInput($insertSession, $insertDef, 'insert fixture', 'insert-start-' . $suffix));
$insertRunId = (string) ($insertStart['run']['id'] ?? '');
$runs->completeFixturePrompt($insertRunId, 'first insert prompt');
$insertPaused = $runs->pause($insertRunId, ['expectedRevision' => ($runs->get($insertRunId)['revision'] ?? 0)]);
expect(($insertPaused['status'] ?? '') === 'paused_user', 'pause before insert persists paused_user');
$inserted = $runs->insertPaused($insertRunId, [
    'expectedRevision' => (int) ($insertPaused['revision'] ?? 0),
    'text' => 'Inserted while paused',
    'clientMessageId' => 'insert-' . $suffix,
]);
expect(($inserted['status'] ?? '') === 'paused_user', 'pause-and-insert keeps the run paused');
$insertClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 4) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $insertSession['id'] && ($command['type'] ?? '') === 'session.turn') {
        $insertClaim = $command;
        break;
    }
}
expect(is_array($insertClaim) && (($insertClaim['payload']['pauseAndInsert'] ?? false) === true), 'paused insert materializes one immediate manual turn');
$insertEvent = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'insert-ok-' . $suffix,
    'commandId' => $insertClaim['id'],
    'fencingGeneration' => $insertClaim['fencingGeneration'],
    'attempt' => $insertClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'inserted reply', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
expect(($insertEvent['accepted'] ?? false) === true, 'inserted turn result is accepted');
$turns->applyAcceptedEvent((string) $insertClaim['id'], [
    'eventId' => 'insert-ok-' . $suffix,
    'commandId' => $insertClaim['id'],
    'status' => 'succeeded',
    'result' => ['text' => 'inserted reply', 'terminal' => 'succeeded'],
]);
$afterInsert = $runs->get($insertRunId) ?? [];
expect(($afterInsert['status'] ?? '') === 'paused_user', 'run stays paused after the inserted turn finishes');
$insertSessionState = $pdo->prepare('SELECT state FROM sessions WHERE id = :id');
$insertSessionState->execute(['id' => $insertSession['id']]);
expect($insertSessionState->fetchColumn() === 'paused', 'session returns to paused after pause-and-insert');
$laterPrompts = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($insertSession['id']) . " AND type = 'workflow.prompt' AND status = 'queued'")->fetchColumn();
expect($laterPrompts === 1, 'pause-and-insert does not dispatch the next reserved workflow prompt');
$insertHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $insertRunId . '/insert',
    array_merge($httpHeaders, ['Idempotency-Key' => 'insert-http-' . $suffix]),
    json_encode([
        'expectedRevision' => (int) ($afterInsert['revision'] ?? 0),
        'text' => 'Second insert',
        'clientMessageId' => 'insert-http-' . $suffix,
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($insertHttp->status === 200 && ($insertHttp->payload['data']['status'] ?? '') === 'paused_user', 'HTTP pause-and-insert stays on the paused run');
$runs->cancel($insertRunId, ['expectedRevision' => ($runs->get($insertRunId)['revision'] ?? 0)]);

$staleSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run stale ' . $suffix]);
$staleStart = $runs->start($staleSession, $startInput($staleSession, $insertDef, 'stale fixture', 'stale-' . $suffix));
$staleRunId = (string) ($staleStart['run']['id'] ?? '');
$runs->completeFixturePrompt($staleRunId, 'one');
$runs->completeFixturePrompt($staleRunId, 'two');
$runs->completeFixturePrompt($staleRunId, 'three');
$pdo->prepare("UPDATE sessions SET state = 'failed' WHERE id = :id")->execute(['id' => $staleSession['id']]);
$turns->reconcileStoredState($staleSession['id']);
$staleState = $pdo->prepare('SELECT state FROM sessions WHERE id = :id');
$staleState->execute(['id' => $staleSession['id']]);
expect($staleState->fetchColumn() === 'idle', 'completed workflow session returns idle when stored state is stale failed');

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

$unpublished = $workflows->create(['name' => 'WFRUN unpublished ' . $suffix]);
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
$pauseReplay = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/pause',
    $pauseHeaders,
    json_encode(['expectedRevision' => $httpControl['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($pauseReplay->status === 200 && ($pauseReplay->payload['data']['revision'] ?? null) === ($pauseHttp->payload['data']['revision'] ?? null), 'HTTP pause Idempotency-Key replay returns the same revision');
$pauseConflict = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/pause',
    $pauseHeaders,
    json_encode(['expectedRevision' => 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($pauseConflict->status === 409, 'HTTP pause Idempotency-Key reuse with a different body returns 409');
$resumeHeaders = $httpHeaders;
$resumeHeaders['Idempotency-Key'] = 'run-resume-' . $suffix;
$resumeHttp = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/resume',
    $resumeHeaders,
    json_encode(['expectedRevision' => $pauseHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($resumeHttp->status === 200 && ($resumeHttp->payload['data']['status'] ?? '') === 'waiting_interaction', 'HTTP resume returns to waiting_interaction');
$resumeReplay = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/resume',
    $resumeHeaders,
    json_encode(['expectedRevision' => $pauseHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($resumeReplay->status === 200 && ($resumeReplay->payload['data']['revision'] ?? null) === ($resumeHttp->payload['data']['revision'] ?? null), 'HTTP resume Idempotency-Key replay returns the same revision');
$staleResume = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/resume',
    array_merge($httpHeaders, ['Idempotency-Key' => 'run-resume-stale-' . $suffix]),
    json_encode(['expectedRevision' => 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($staleResume->status === 409, 'HTTP stale expectedRevision on resume returns 409');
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
$cancelReplay = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $httpRunId . '/cancel',
    $cancelHeaders,
    json_encode(['expectedRevision' => $answerHttp->payload['data']['revision'] ?? 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($cancelReplay->status === 200 && ($cancelReplay->payload['data']['revision'] ?? null) === ($cancelHttp->payload['data']['revision'] ?? null), 'HTTP cancel Idempotency-Key replay returns the same revision');
$staleCancelSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run stale cancel ' . $suffix]);
$staleCancelStart = $runs->start($staleCancelSession, $startInput($staleCancelSession, $sequenceDef, 'stale cancel', 'stale-cancel-' . $suffix));
$staleCancel = $restart->handle(
    'POST',
    '/api/v1/workflow-runs/' . $staleCancelStart['run']['id'] . '/cancel',
    array_merge($httpHeaders, ['Idempotency-Key' => 'run-cancel-stale-' . $suffix]),
    json_encode(['expectedRevision' => 0], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($staleCancel->status === 409, 'HTTP stale expectedRevision on cancel returns 409');
$runs->cancel((string) $staleCancelStart['run']['id'], ['expectedRevision' => $staleCancelStart['run']['revision'] ?? 0]);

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
expect(($failedStart['run']['status'] ?? '') === 'paused_user', 'runtime set_variable failure pauses the run');
expect(($failedStart['run']['cursor']['reason'] ?? '') === 'division_by_zero', 'paused run stores the expression error');

$deferredSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run N ' . $suffix]);
$deferredHeaders = $httpHeaders;
$deferredHeaders['Idempotency-Key'] = 'run-nested-' . $suffix;
$deferredBody = json_encode($startInput($deferredSession, $deferredDef, 'nested http', 'nested-http-' . $suffix, ['reviewEvery' => 4]), JSON_UNESCAPED_SLASHES);
$deferredHttp = $restart->handle('POST', '/api/v1/sessions/' . $deferredSession['id'] . '/messages', $deferredHeaders, $deferredBody ?: '{}');
expect($deferredHttp->status === 200 && ($deferredHttp->payload['data']['run']['id'] ?? '') !== '', 'HTTP nested start creates a run');
$deferredRuns = (int) $pdo->query('SELECT COUNT(*) FROM workflow_runs WHERE session_id = ' . $pdo->quote($deferredSession['id']))->fetchColumn();
expect($deferredRuns === 1, 'HTTP nested start creates one run');
$nestedHttpId = (string) ($deferredHttp->payload['data']['run']['id'] ?? '');
if ($nestedHttpId !== '') {
    $runs->cancel($nestedHttpId, ['expectedRevision' => ($runs->get($nestedHttpId)['revision'] ?? 0)]);
}

$workerRun = $restart->handle('GET', '/api/v1/workflow-runs/' . $pinId, [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
]);
expect($workerRun->status === 401, 'worker credentials cannot read a workflow run');

$progressGet = $restart->handle('GET', '/api/v1/workflow-runs/' . $pinId, $listHeaders);
$progress = $progressGet->payload['data']['progress'] ?? [];
expect($progressGet->status === 200 && is_array($progress), 'GET run includes a progress projection');
expect(($progress['promptCountKnown'] ?? false) === true && (int) ($progress['knownPromptCount'] ?? 0) === 3, 'serial prompt total is known');
expect(!isset($progress['progressPercent']) || $progress['progressPercent'] === null, 'progress does not invent a percentage');
expect(isset($progress['currentBlockLabel']) && is_string($progress['currentBlockLabel']), 'progress names the current block');
expect(is_array($progress['futureKnownPrompts'] ?? null), 'progress lists future known prompts');
expect(is_array($progress['queuedManualFollowUp'] ?? null), 'progress lists queued manual follow-up');

$history = $restart->handle('GET', '/api/v1/workflows/' . $promptDef['id'] . '/runs', $listHeaders);
$historyIds = [];
foreach (($history->payload['data']['items'] ?? []) as $item) {
    if (is_array($item) && isset($item['id'])) {
        $historyIds[] = $item['id'];
    }
}
expect($history->status === 200 && in_array($pinId, $historyIds, true), 'workflow run history lists the pinned run');

$runs->cancel($pinId, ['expectedRevision' => ($runs->get($pinId)['revision'] ?? 0)]);
$controlDef = $publish('WFRUN control ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Control three',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'First {{userPrompt}}', 'nativeMode' => 'agent'],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'Second', 'template' => 'Second {{userPrompt}}', 'nativeMode' => 'agent'],
        ['id' => 'p3', 'type' => 'prompt', 'label' => 'Third', 'template' => 'Third {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$freshPrompt = $workflows->get($promptDef['id']) ?? $promptDef;
$newSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run new version ' . $suffix]);
$newStart = $runs->start($newSession, $startInput($newSession, $freshPrompt, 'new version', 'new-version-' . $suffix));
expect((int) ($newStart['run']['version'] ?? 0) === (int) $freshPrompt['currentVersion'], 'a new invocation uses the current published version');
$runs->cancel((string) $newStart['run']['id'], ['expectedRevision' => $newStart['run']['revision'] ?? 0]);

$pauseSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run pause claim ' . $suffix]);
$pauseStart = $runs->start($pauseSession, $startInput($pauseSession, $controlDef, 'pause before claim', 'pause-claim-' . $suffix));
$pauseRunId = (string) ($pauseStart['run']['id'] ?? '');
$pausedClaim = $runs->pause($pauseRunId, ['expectedRevision' => $pauseStart['run']['revision'] ?? 0]);
expect(($pausedClaim['status'] ?? '') === 'paused_user', 'pause before claim persists paused_user');
$claimedWhilePaused = $queue->claim($workerId, (int) $worker['epoch'], 4);
$pausedClaimed = false;
foreach ($claimedWhilePaused as $command) {
    if (($command['payload']['sessionId'] ?? '') === $pauseSession['id']) {
        $pausedClaimed = true;
    }
}
expect($pausedClaimed === false, 'paused workflow prompt is not claimable');
$resumedClaim = $runs->resume($pauseRunId, ['expectedRevision' => $pausedClaim['revision'] ?? 0]);
expect(in_array($resumedClaim['status'] ?? '', ['running', 'queued'], true), 'resume makes the paused run active again');
$afterResumeClaim = $queue->claim($workerId, (int) $worker['epoch'], 4);
$resumedClaimed = false;
foreach ($afterResumeClaim as $command) {
    if (($command['payload']['sessionId'] ?? '') === $pauseSession['id']) {
        $resumedClaimed = true;
        $queue->acceptEvent($workerId, (int) $worker['epoch'], [
            'eventId' => 'pause-claim-finish-' . $suffix,
            'commandId' => $command['id'],
            'fencingGeneration' => $command['fencingGeneration'],
            'attempt' => $command['attempt'],
            'status' => 'cancelled',
            'result' => ['text' => null, 'terminal' => 'cancelled'],
            'receipt' => ['executed' => false],
        ]);
    }
}
expect($resumedClaimed === true, 'resume allows the waiting prompt to be claimed');
$runs->cancel($pauseRunId, ['expectedRevision' => ($runs->get($pauseRunId)['revision'] ?? 0)]);

$inbox = new \Agentator\Server\Interaction\InboxService($pdo, $workers);
$approvalSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run approval inbox ' . $suffix]);
$approvalStart = $runs->start($approvalSession, $startInput($approvalSession, $sequenceDef, 'inbox approval', 'inbox-approval-' . $suffix));
$approvalItems = $inbox->list([]);
$foundApproval = false;
foreach ($approvalItems['items'] as $item) {
    if (($item['kind'] ?? '') === 'workflow_approval' && ($item['sessionId'] ?? '') === $approvalSession['id']) {
        $foundApproval = true;
        expect(str_contains((string) ($item['href'] ?? ''), '/conversation/' . $approvalSession['id']), 'approval inbox row links to the parent session');
    }
}
expect($foundApproval, 'inbox lists outstanding application approvals');
$approvalTurns = (int) $pdo->query('SELECT COUNT(*) FROM turns WHERE session_id = ' . $pdo->quote($approvalSession['id']))->fetchColumn();
expect($approvalTurns === 0, 'approval wait does not increment the agent turn count');
expect((int) (($approvalStart['run']['progress']['succeededTurns'] ?? -1)) === 0, 'approval answers are excluded from succeeded turn counts');
$runs->cancel((string) $approvalStart['run']['id'], ['expectedRevision' => $approvalStart['run']['revision'] ?? 0]);

$boundarySession = $sessions->create($workspaceId, $workerId, ['title' => 'Run pause boundary ' . $suffix]);
$boundaryStart = $runs->start($boundarySession, $startInput($boundarySession, $controlDef, 'pause after first', 'pause-boundary-' . $suffix));
$boundaryRunId = (string) ($boundaryStart['run']['id'] ?? '');
$boundaryClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 4) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $boundarySession['id']) {
        $boundaryClaim = $command;
    }
}
expect(is_array($boundaryClaim), 'boundary fixture claims the first prompt');
$pausedBoundary = $runs->pause($boundaryRunId, ['expectedRevision' => ($runs->get($boundaryRunId)['revision'] ?? 0)]);
expect(($pausedBoundary['status'] ?? '') === 'paused_user', 'pause during an in-flight turn persists paused_user');
$stillRunning = $pdo->prepare('SELECT status FROM turns WHERE id = :id');
$stillRunning->execute(['id' => $boundaryClaim['payload']['turnId'] ?? '']);
expect(in_array((string) $stillRunning->fetchColumn(), ['claimed', 'running', 'dispatching', 'waiting_interaction'], true), 'pause does not inject a stop into the in-flight native turn');
$queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'pause-boundary-' . $suffix,
    'commandId' => $boundaryClaim['id'],
    'fencingGeneration' => $boundaryClaim['fencingGeneration'],
    'attempt' => $boundaryClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'first done', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
$turns->applyAcceptedEvent((string) $boundaryClaim['id'], [
    'eventId' => 'pause-boundary-' . $suffix,
    'commandId' => $boundaryClaim['id'],
    'fencingGeneration' => $boundaryClaim['fencingGeneration'],
    'attempt' => $boundaryClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'first done', 'terminal' => 'succeeded'],
]);
$runs->applyTurnResult((string) $boundaryClaim['id']);
$afterBoundary = $runs->get($boundaryRunId) ?? [];
expect(($afterBoundary['status'] ?? '') === 'paused_user', 'completed in-flight turn leaves the run paused');
$laterBoundary = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($boundarySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterBoundary === 1, 'pause at the boundary does not send the next prompt');
$resumedBoundary = $runs->resume($boundaryRunId, ['expectedRevision' => $afterBoundary['revision'] ?? 0]);
$laterAfterResume = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($boundarySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterAfterResume === 2, 'resume continues from the durable cursor and materializes the next prompt');
$runs->cancel($boundaryRunId, ['expectedRevision' => $resumedBoundary['revision'] ?? 0, 'cancelActive' => true, 'cancelUnsent' => true]);
$afterCancelJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($boundarySession['id']) . " AND type = 'workflow.prompt' AND status = 'queued'")->fetchColumn();
expect($afterCancelJobs === 0, 'cancel leaves no queued workflow prompt');

$unsentSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run cancel unsent ' . $suffix]);
$unsentStart = $runs->start($unsentSession, $startInput($unsentSession, $controlDef, 'cancel unsent', 'cancel-unsent-' . $suffix));
$unsentRunId = (string) ($unsentStart['run']['id'] ?? '');
$unsentClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 4) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $unsentSession['id']) {
        $unsentClaim = $command;
    }
}
expect(is_array($unsentClaim), 'cancel-unsent fixture claims the first prompt');
$unsentCancelled = $runs->cancel($unsentRunId, [
    'expectedRevision' => ($runs->get($unsentRunId)['revision'] ?? 0),
    'cancelUnsent' => true,
    'cancelActive' => false,
]);
expect(($unsentCancelled['status'] ?? '') === 'cancelled', 'cancel unsent marks the run cancelled');
$unsentTurn = $pdo->prepare('SELECT status FROM turns WHERE id = :id');
$unsentTurn->execute(['id' => $unsentClaim['payload']['turnId'] ?? '']);
expect(in_array((string) $unsentTurn->fetchColumn(), ['claimed', 'running', 'dispatching', 'waiting_interaction'], true), 'cancel unsent leaves the in-flight turn running');
$laterUnsent = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($unsentSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterUnsent === 1, 'cancel unsent does not materialize the next prompt');
$queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'cancel-unsent-' . $suffix,
    'commandId' => $unsentClaim['id'],
    'fencingGeneration' => $unsentClaim['fencingGeneration'],
    'attempt' => $unsentClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'first done', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
$turns->applyAcceptedEvent((string) $unsentClaim['id'], [
    'eventId' => 'cancel-unsent-' . $suffix,
    'commandId' => $unsentClaim['id'],
    'fencingGeneration' => $unsentClaim['fencingGeneration'],
    'attempt' => $unsentClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'first done', 'terminal' => 'succeeded'],
]);
$runs->applyTurnResult((string) $unsentClaim['id']);
$afterUnsent = $runs->get($unsentRunId) ?? [];
expect(($afterUnsent['status'] ?? '') === 'cancelled', 'completed in-flight turn leaves the run cancelled');
$unsentBlocks = [];
foreach (($afterUnsent['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun)) {
        $unsentBlocks[(string) ($blockRun['blockId'] ?? '')] = (string) ($blockRun['status'] ?? '');
    }
}
expect(($unsentBlocks['p1'] ?? '') === 'succeeded', 'cancel unsent records the completed in-flight prompt');
expect((int) ($afterUnsent['progress']['succeededTurns'] ?? 0) === 1, 'cancel unsent counts the completed in-flight prompt');
$laterAfterUnsent = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($unsentSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterAfterUnsent === 1, 'no next turn is sent after cancel unsent');

$activeSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run cancel active ' . $suffix]);
$activeStart = $runs->start($activeSession, $startInput($activeSession, $controlDef, 'cancel active', 'cancel-active-' . $suffix));
$activeRunId = (string) ($activeStart['run']['id'] ?? '');
$activeClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 4) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $activeSession['id']) {
        $activeClaim = $command;
    }
}
expect(is_array($activeClaim), 'cancel-active fixture claims the first prompt');
$activeCancelled = $runs->cancel($activeRunId, [
    'expectedRevision' => ($runs->get($activeRunId)['revision'] ?? 0),
    'cancelUnsent' => false,
    'cancelActive' => true,
]);
expect(($activeCancelled['status'] ?? '') === 'cancelled', 'cancel active marks the run cancelled');
$activeTurn = $pdo->prepare('SELECT status FROM turns WHERE id = :id');
$activeTurn->execute(['id' => $activeClaim['payload']['turnId'] ?? '']);
expect(in_array((string) $activeTurn->fetchColumn(), ['claimed', 'running', 'dispatching', 'waiting_interaction'], true), 'cancel active waits for the native outcome');
$controlCancel = $pdo->prepare("SELECT COUNT(*) FROM control_messages WHERE session_id = :session_id AND kind = 'cancel'");
$controlCancel->execute(['session_id' => $activeSession['id']]);
expect((int) $controlCancel->fetchColumn() >= 1, 'cancel active requests a native cancel');
$queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'cancel-active-' . $suffix,
    'commandId' => $activeClaim['id'],
    'fencingGeneration' => $activeClaim['fencingGeneration'],
    'attempt' => $activeClaim['attempt'],
    'status' => 'cancelled',
    'result' => ['text' => null, 'terminal' => 'cancelled'],
    'receipt' => ['executed' => false],
]);
$turns->applyAcceptedEvent((string) $activeClaim['id'], [
    'eventId' => 'cancel-active-' . $suffix,
    'commandId' => $activeClaim['id'],
    'fencingGeneration' => $activeClaim['fencingGeneration'],
    'attempt' => $activeClaim['attempt'],
    'status' => 'cancelled',
    'result' => ['text' => null, 'terminal' => 'cancelled'],
]);
$runs->applyTurnResult((string) $activeClaim['id']);
$afterActive = $runs->get($activeRunId) ?? [];
$activeBlocks = [];
foreach (($afterActive['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun)) {
        $activeBlocks[(string) ($blockRun['blockId'] ?? '')] = (string) ($blockRun['status'] ?? '');
    }
}
expect(($activeBlocks['p1'] ?? '') === 'cancelled', 'cancel active records the native cancelled outcome');
$laterAfterActive = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($activeSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterAfterActive === 1, 'no next turn is sent after cancel active');

$archiveSession = $sessions->create($workspaceId, $workerId, ['title' => 'Run archive pin ' . $suffix]);
$archiveStart = $runs->start($archiveSession, $startInput($archiveSession, $controlDef, 'archive pin', 'archive-pin-' . $suffix));
$archiveRunId = (string) ($archiveStart['run']['id'] ?? '');
$archiveDef = $workflows->get($controlDef['id']) ?? $controlDef;
$workflows->patch($controlDef['id'], [
    'expectedRevision' => $archiveDef['revision'],
    'archived' => true,
]);
$archivedGet = $runs->get($archiveRunId) ?? [];
expect(($archivedGet['id'] ?? '') === $archiveRunId && (int) ($archivedGet['version'] ?? 0) === 1, 'archiving a definition does not orphan the historical run');
expect(is_array($archivedGet['program']['blocks'] ?? null) && count($archivedGet['program']['blocks']) === 3, 'archived definition still returns the pinned block list');
$runs->cancel($archiveRunId, ['expectedRevision' => $archivedGet['revision'] ?? 0]);
$workflows->patch($controlDef['id'], [
    'expectedRevision' => ($workflows->get($controlDef['id'])['revision'] ?? 0),
    'archived' => false,
]);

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
