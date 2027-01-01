<?php

declare(strict_types=1);

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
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
    expect(false, 'workflow discover tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261231_0026_workflow_program_json', 'discover tests use the current schema');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Workflow discover test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'DiscoverRepo'), 0, 32),
    'relativePath' => 'DiscoverRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$suffix = substr($enrolled['id'], 0, 8);

$publish = static function (string $name, array $program) use ($workflows): array {
    return $workflows->create(['name' => $name, 'program' => $program]);
};

$startInput = static function (array $session, array $definition, string $text, string $clientId) use ($sessions): array {
    $fresh = $sessions->get($session['id']) ?? $session;
    return [
        'text' => $text,
        'selection' => [
            'kind' => 'workflow',
            'definitionId' => $definition['id'],
            'inputs' => [],
        ],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => $clientId,
        'expectedSessionRevision' => $fresh['revision'],
    ];
};

$claimFor = static function (string $sessionId) use ($queue, $workerId, $worker): ?array {
    $claimed = $queue->claim($workerId, (int) $worker['epoch'], 4);
    foreach ($claimed as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionId) {
            return $command;
        }
    }
    return null;
};

$finishDiscover = static function (array $command, string $status, string $eventId, array $result) use ($queue, $runs, $workerId, $worker): array {
    $event = [
        'eventId' => $eventId,
        'commandId' => $command['id'],
        'fencingGeneration' => $command['fencingGeneration'],
        'attempt' => $command['attempt'],
        'status' => $status,
        'result' => $result,
        'receipt' => ['executed' => $status === 'succeeded'],
    ];
    $accepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $event);
    if (($accepted['accepted'] ?? false) === true && ($accepted['duplicate'] ?? false) === false) {
        $runs->applyDiscoverResult((string) $command['id']);
    }
    return $accepted;
};

$program = [
    'schemaVersion' => 1,
    'name' => 'Discover then attach',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'DiscoverRepo/plans/run-abc/steps/*.plan.md',
            'sort' => 'natural',
            'saveAs' => 'subplans',
            'minItems' => 1,
            'maxItems' => 1,
            'runDirectory' => 'DiscoverRepo/plans/run-abc',
            'masterBasename' => 'master.plan.md',
        ],
        [
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Read discovered plan',
            'template' => 'Read the attached plan for {{userPrompt}}',
            'nativeMode' => 'agent',
            'attachments' => ['var' => 'subplans'],
        ],
    ],
];
$definition = $publish('WFDISC attach ' . $suffix, $program);
$session = $sessions->create($workspaceId, $workerId, ['title' => 'Discover A ' . $suffix]);
$started = $runs->start($session, $startInput($session, $definition, 'discover', 'disc-' . $suffix));
$runId = (string) ($started['run']['id'] ?? '');
expect($runId !== '', 'discover workflow starts without a deferred failure');
$discoverJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.discover'")->fetchColumn();
expect($discoverJobs === 1, 'PHP materializes one durable discover command');
$promptJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($promptJobs === 0, 'later prompt stays unsent until discovery finishes');
$runs->tick($runId);
$runs->tick($runId);
$discoverJobsAgain = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.discover'")->fetchColumn();
expect($discoverJobsAgain === 1, 'repeated ticks do not create a second discover command');

$claimed = $claimFor($session['id']);
expect(is_array($claimed) && ($claimed['type'] ?? '') === 'workflow.discover', 'worker can claim the discover command');
expect(($claimed['payload']['rootRelative'] ?? null) === '', 'global discovery uses the workspace root');
expect(($claimed['payload']['glob'] ?? '') === 'DiscoverRepo/plans/run-abc/steps/*.plan.md', 'claimed payload keeps the definition glob');

$files = [[
    'rootId' => (string) ($claimed['payload']['rootId'] ?? 'workspace'),
    'relativePath' => 'DiscoverRepo/plans/run-abc/steps/02-api.plan.md',
    'basename' => '02-api.plan.md',
    'contentHash' => 'sha256:' . str_repeat('a', 64),
    'size' => 12,
    'numericIndex' => 2,
]];
$accepted = $finishDiscover($claimed, 'succeeded', 'disc-ok-' . $suffix, ['files' => $files, 'count' => 1, 'frozen' => true]);
expect(($accepted['accepted'] ?? false) === true, 'discover result is accepted');
$after = $runs->get($runId) ?? [];
$saved = null;
foreach (($after['variables'] ?? []) as $variable) {
    if (is_array($variable) && ($variable['name'] ?? '') === 'subplans') {
        $saved = $variable['value'] ?? null;
    }
}
expect(is_array($saved) && ($saved[0]['relativePath'] ?? '') === 'DiscoverRepo/plans/run-abc/steps/02-api.plan.md', 'frozen refs are stored on the saveAs variable');
expect(($saved[0]['contentHash'] ?? '') === 'sha256:' . str_repeat('a', 64) && ($saved[0]['size'] ?? 0) === 12, 'frozen refs keep hash and size');
expect((int) (($after['counts']['succeededTurns'] ?? -1)) === 0, 'discovery does not increment the agent turn count');
$blockRefs = null;
foreach (($after['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['blockId'] ?? '') === 'd1') {
        $blockRefs = $blockRun['refs'] ?? null;
    }
}
expect(is_array($blockRefs) && ($blockRefs[0]['basename'] ?? '') === '02-api.plan.md', 'block run persists the frozen structured refs');

$replay = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'disc-ok-' . $suffix,
    'commandId' => $claimed['id'],
    'fencingGeneration' => $claimed['fencingGeneration'],
    'attempt' => $claimed['attempt'],
    'status' => 'succeeded',
    'result' => ['files' => $files, 'count' => 1, 'frozen' => true],
    'receipt' => ['executed' => true],
]);
expect(($replay['duplicate'] ?? false) === true, 'replayed discovery event is idempotent');
$runs->applyDiscoverResult((string) $claimed['id']);
$afterReplay = $runs->get($runId) ?? [];
$savedReplay = null;
foreach (($afterReplay['variables'] ?? []) as $variable) {
    if (is_array($variable) && ($variable['name'] ?? '') === 'subplans') {
        $savedReplay = $variable['value'] ?? null;
    }
}
expect($savedReplay === $saved, 'replayed discovery keeps the same frozen membership');

$previewRun = $runs->get($runId) ?? [];
$previewRequested = $runs->requestPreview($runId, [
    'expectedRevision' => (int) ($previewRun['revision'] ?? 0),
    'relativePath' => 'DiscoverRepo/plans/run-abc/steps/02-api.plan.md',
    'contentHash' => 'sha256:' . str_repeat('a', 64),
]);
expect(is_array($previewRequested['previewPending'] ?? null), 'preview request queues a worker command');
$previewClaim = null;
$claimedPrompt = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 4) as $command) {
    if (($command['payload']['sessionId'] ?? '') !== $session['id']) {
        continue;
    }
    if (($command['type'] ?? '') === 'workflow.preview') {
        $previewClaim = $command;
    }
    if (($command['type'] ?? '') === 'workflow.prompt') {
        $claimedPrompt = $command;
    }
}
expect(is_array($previewClaim), 'worker can claim the bounded preview command');
$previewAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'disc-preview-' . $suffix,
    'commandId' => $previewClaim['id'],
    'fencingGeneration' => $previewClaim['fencingGeneration'],
    'attempt' => $previewClaim['attempt'],
    'status' => 'succeeded',
    'result' => [
        'relativePath' => 'DiscoverRepo/plans/run-abc/steps/02-api.plan.md',
        'contentHash' => 'sha256:' . str_repeat('a', 64),
        'size' => 12,
        'preview' => '# two',
        'previewTruncated' => false,
    ],
    'receipt' => ['executed' => true],
]);
expect(($previewAccepted['accepted'] ?? false) === true, 'preview result is accepted');
$runs->applyPreviewResult((string) $previewClaim['id']);
$previewed = $runs->get($runId) ?? [];
expect(($previewed['lastPreview']['preview'] ?? '') === '# two', 'run projection stores the bounded plan preview');
$unknownPreview = false;
try {
    $runs->requestPreview($runId, [
        'expectedRevision' => (int) ($previewed['revision'] ?? 0),
        'relativePath' => 'DiscoverRepo/plans/run-abc/steps/missing.plan.md',
    ]);
} catch (InvalidArgumentException $error) {
    $unknownPreview = $error->getMessage() === 'unknown_artifact';
}
expect($unknownPreview, 'preview refuses a path that is not a frozen run artifact');

$prompt = is_array($claimedPrompt) ? $claimedPrompt : $claimFor($session['id']);
expect(is_array($prompt) && ($prompt['type'] ?? '') === 'workflow.prompt', 'later prompt is materialized after discovery');
expect(($prompt['payload']['attachments'][0]['relativePath'] ?? '') === 'DiscoverRepo/plans/run-abc/steps/02-api.plan.md', 'prompt dispatch attaches the frozen discovered ref');
expect(($prompt['payload']['attachments'][0]['contentHash'] ?? '') === 'sha256:' . str_repeat('a', 64), 'prompt dispatch keeps the frozen content hash');
$runs->cancel($runId, ['expectedRevision' => (int) (($runs->get($runId)['revision'] ?? 0))]);

$failDef = $publish('WFDISC fail ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Discover fail',
    'inputs' => [],
    'blocks' => [[
        'id' => 'd1',
        'type' => 'discover_files',
        'root' => 'primary',
        'glob' => 'DiscoverRepo/plans/missing/*.plan.md',
        'sort' => 'natural',
        'saveAs' => 'missingPlans',
        'minItems' => 1,
    ]],
]);
$failSession = $sessions->create($workspaceId, $workerId, ['title' => 'Discover fail ' . $suffix]);
$failStart = $runs->start($failSession, $startInput($failSession, $failDef, 'fail', 'disc-fail-' . $suffix));
$failClaim = $claimFor($failSession['id']);
expect(is_array($failClaim) && ($failClaim['type'] ?? '') === 'workflow.discover', 'failed discovery still claims the worker command');
$finishDiscover($failClaim, 'failed', 'disc-fail-ev-' . $suffix, ['files' => [], 'count' => 0, 'error' => 'empty_discovery']);
$failedRun = $runs->get((string) ($failStart['run']['id'] ?? '')) ?? [];
expect(($failedRun['status'] ?? '') === 'failed' && ($failedRun['cursor']['reason'] ?? '') === 'empty_discovery', 'empty discovery fails the run visibly');

$unknownDef = $publish('WFDISC unknown ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Discover unknown root',
    'inputs' => [],
    'blocks' => [[
        'id' => 'd1',
        'type' => 'discover_files',
        'root' => 'missingRoot',
        'glob' => 'DiscoverRepo/plans/run-abc/steps/*.plan.md',
        'sort' => 'natural',
        'saveAs' => 'unknownPlans',
        'minItems' => 1,
    ]],
]);
$unknownSession = $sessions->create($workspaceId, $workerId, ['title' => 'Discover unknown ' . $suffix]);
$unknownStart = $runs->start($unknownSession, $startInput($unknownSession, $unknownDef, 'unknown', 'disc-unknown-' . $suffix));
expect(($unknownStart['run']['status'] ?? '') === 'paused_user' && ($unknownStart['run']['cursor']['reason'] ?? '') === 'unknown_root', 'unknown discovery root pauses visibly');

$askDef = $publish('WFDISC ask ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Discover ask',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'DiscoverRepo/plans/run-abc/steps/*.plan.md',
            'sort' => 'natural',
            'saveAs' => 'askPlans',
            'minItems' => 1,
            'maxItems' => 1,
        ],
        [
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Read changed plan',
            'template' => 'Read the attached plan',
            'nativeMode' => 'agent',
            'attachments' => ['var' => 'askPlans'],
            'attachmentChangePolicy' => 'ask',
        ],
    ],
]);
$askSession = $sessions->create($workspaceId, $workerId, ['title' => 'Discover ask ' . $suffix]);
$askStart = $runs->start($askSession, $startInput($askSession, $askDef, 'ask', 'disc-ask-' . $suffix));
$askRunId = (string) ($askStart['run']['id'] ?? '');
$askDiscover = $claimFor($askSession['id']);
$finishDiscover($askDiscover, 'succeeded', 'disc-ask-ok-' . $suffix, ['files' => $files, 'count' => 1, 'frozen' => true]);
$askPrompt = $claimFor($askSession['id']);
expect(is_array($askPrompt) && ($askPrompt['type'] ?? '') === 'workflow.prompt', 'ask policy still materializes the later prompt');
$askEvent = [
    'eventId' => 'disc-ask-fail-' . $suffix,
    'commandId' => $askPrompt['id'],
    'fencingGeneration' => $askPrompt['fencingGeneration'],
    'attempt' => $askPrompt['attempt'],
    'status' => 'failed',
    'result' => ['text' => null, 'error' => 'attachment_mismatch', 'terminal' => 'failed', 'retryable' => false],
    'receipt' => ['executed' => false, 'reason' => 'attachment_mismatch'],
];
$askAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $askEvent);
if (($askAccepted['accepted'] ?? false) === true && ($askAccepted['duplicate'] ?? false) === false) {
    $turns->applyAcceptedEvent((string) $askPrompt['id'], $askEvent);
    $runs->applyTurnResult((string) $askPrompt['id']);
}
$asked = $runs->get($askRunId) ?? [];
expect(($asked['status'] ?? '') === 'waiting_interaction', 'ask policy waits instead of substituting another file');
expect(($asked['pendingAttachmentAsk']['reason'] ?? '') === 'attachment_mismatch', 'ask policy exposes the attachment mismatch');
$runs->answer($askRunId, ['decision' => 'fail', 'expectedRevision' => (int) ($asked['revision'] ?? 0)]);
$askedFailed = $runs->get($askRunId) ?? [];
expect(($askedFailed['status'] ?? '') === 'failed', 'owner fail decision ends the asked run without substitution');

$interpDef = $publish('WFDISC interp ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Discover interpolated run path',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Write unique plan',
            'template' => 'Write a unique plan for {{userPrompt}}',
            'nativeMode' => 'plan',
            'planDirectory' => 'DiscoverRepo/plans/{{runId}}',
        ],
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'DiscoverRepo/plans/{{runId}}/*.plan.md',
            'sort' => 'name',
            'saveAs' => 'interpPlans',
            'minItems' => 1,
            'maxItems' => 1,
            'runDirectory' => 'DiscoverRepo/plans/{{runId}}',
        ],
    ],
]);
$interpSession = $sessions->create($workspaceId, $workerId, ['title' => 'Discover interp ' . $suffix]);
$interpStart = $runs->start($interpSession, $startInput($interpSession, $interpDef, 'interp', 'disc-interp-' . $suffix));
$interpRunId = (string) ($interpStart['run']['id'] ?? '');
$interpPrompt = $claimFor($interpSession['id']);
expect(is_array($interpPrompt) && ($interpPrompt['type'] ?? '') === 'workflow.prompt', 'interpolated plan prompt is materialized');
expect(($interpPrompt['payload']['planDirectory'] ?? '') === 'DiscoverRepo/plans/' . $interpRunId, 'prompt planDirectory interpolates the current run id');
$interpEvent = [
    'eventId' => 'disc-interp-prompt-' . $suffix,
    'commandId' => $interpPrompt['id'],
    'fencingGeneration' => $interpPrompt['fencingGeneration'],
    'attempt' => $interpPrompt['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'wrote unique plan', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
];
$interpAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $interpEvent);
if (($interpAccepted['accepted'] ?? false) === true && ($interpAccepted['duplicate'] ?? false) === false) {
    $turns->applyAcceptedEvent((string) $interpPrompt['id'], $interpEvent);
    $runs->applyTurnResult((string) $interpPrompt['id']);
}
$interpDiscover = $claimFor($interpSession['id']);
expect(is_array($interpDiscover) && ($interpDiscover['type'] ?? '') === 'workflow.discover', 'interpolated discovery is materialized after the prompt');
expect(($interpDiscover['payload']['glob'] ?? '') === 'DiscoverRepo/plans/' . $interpRunId . '/*.plan.md', 'discovery glob interpolates the current run id');
expect(($interpDiscover['payload']['runDirectory'] ?? '') === 'DiscoverRepo/plans/' . $interpRunId, 'discovery runDirectory interpolates the current run id');
$runs->cancel($interpRunId, ['expectedRevision' => (int) (($runs->get($interpRunId)['revision'] ?? 0))]);

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'WFDISC %'")->fetchAll();
foreach ($ids as $row) {
    if (!is_array($row)) {
        continue;
    }
    $id = (string) $row['id'];
    $runIds = $pdo->prepare('SELECT id FROM workflow_runs WHERE definition_id = :id');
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
    $pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id')->execute(['id' => $id]);
}
