<?php

declare(strict_types=1);

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\InteractionService;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
use Agentator\Server\Workflow\WorkflowRunService;
use Agentator\Server\Workflow\WorkflowService;
use Agentator\Server\Workflow\WorkflowTemplate;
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

$scope = [
    'userPrompt' => 'keep {{notAVar}}',
    'userAttachments' => [],
    'runId' => 'run-1',
    'sessionId' => 'session-1',
    'projectId' => 'project-1',
    'primaryRoot' => 'root-1',
    'startedAt' => '2026-12-26 00:00:00',
    'defaultModel' => 'fixture',
    'prior' => 'STEP19-A',
];
expect(WorkflowTemplate::resolve('Prompt {{userPrompt}}', $scope) === 'Prompt keep {{notAVar}}', 'user text containing braces is preserved literally');
expect(WorkflowTemplate::resolve('{{runId}} {{sessionId}} {{projectId}} {{primaryRoot}} {{startedAt}} {{defaultModel}}', $scope) === 'run-1 session-1 project-1 root-1 2026-12-26 00:00:00 fixture', 'each built-in interpolates');
expect(WorkflowTemplate::resolve('Earlier {{prior}}', $scope) === 'Earlier STEP19-A', 'assigned result variables interpolate');
$unknown = false;
try {
    WorkflowTemplate::resolve('See {{missing}}', $scope);
} catch (InvalidArgumentException $error) {
    $unknown = $error->getMessage() === 'unresolved_template';
}
expect($unknown, 'unknown template path is rejected');
$tooLong = false;
try {
    WorkflowTemplate::resolve(str_repeat('a', 8001), $scope);
} catch (InvalidArgumentException $error) {
    $tooLong = $error->getMessage() === 'prompt_too_long';
}
expect($tooLong, 'oversized resolved prompt is rejected without truncation');
$malformed = false;
try {
    WorkflowTemplate::resolve('See {{userPrompt', $scope);
} catch (InvalidArgumentException $error) {
    $malformed = $error->getMessage() === 'unresolved_template';
}
expect($malformed, 'malformed template braces are rejected');
$templateCap = false;
try {
    WorkflowTemplate::resolve(str_repeat('a', 16001), $scope);
} catch (InvalidArgumentException $error) {
    $templateCap = $error->getMessage() === 'prompt_too_long';
}
expect($templateCap, 'template longer than 16000 bytes is rejected');

$config = Config::fromEnvFile(dirname($root, 2) . '/.env');
if (!$config->isValid()) {
    expect(false, 'workflow dispatch tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261227_0024_reliability_indexes', 'dispatch migration applied');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Workflow dispatch test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'DispatchRepo'), 0, 32),
    'relativePath' => 'DispatchRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$interactions = new InteractionService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$publish = static function (string $name, array $program) use ($workflows): array {
    $created = $workflows->create(['name' => $name, 'draft' => $program]);
    if ((int) ($created['currentVersion'] ?? 0) > 0) {
        return $created;
    }
    return $workflows->patch($created['id'], ['expectedRevision' => (int) $created['revision'], 'publish' => true, 'draft' => $program]);
};

$startInput = static function (array $session, array $definition, string $text, string $clientId) use ($sessions): array {
    $fresh = $sessions->get($session['id']) ?? $session;
    return [
        'text' => $text,
        'selection' => [
            'kind' => 'workflow',
            'definitionId' => $definition['id'],
            'version' => $definition['currentVersion'],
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

$finish = static function (array $command, string $status, string $eventId, ?string $text = 'ok', ?array $gitSummary = null) use ($queue, $turns, $runs, $workerId, $worker): array {
    $event = [
        'eventId' => $eventId,
        'commandId' => $command['id'],
        'fencingGeneration' => $command['fencingGeneration'],
        'attempt' => $command['attempt'],
        'status' => $status,
        'result' => [
            'text' => $text,
            'terminal' => $status === 'succeeded' ? 'succeeded' : $status,
            'usage' => ['inputTokens' => 3, 'outputTokens' => 2, 'cost' => null],
        ],
        'receipt' => ['executed' => true, 'adapter' => 'fixture'],
    ];
    if ($gitSummary !== null) {
        $event['receipt']['gitSummary'] = $gitSummary;
        $event['result']['gitSummary'] = $gitSummary;
    }
    $accepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $event);
    if (($accepted['accepted'] ?? false) === true && ($accepted['duplicate'] ?? false) === false) {
        $turns->applyAcceptedEvent((string) $command['id'], $event);
        $runs->applyTurnResult((string) $command['id']);
    }
    return $accepted;
};

$three = $publish('WFDISP three ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Dispatch three',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Say {{userPrompt}}', 'nativeMode' => 'agent', 'saveResultAs' => 'firstOut'],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'Second', 'template' => 'Again {{firstOut}} {{runId}}', 'nativeMode' => 'inherit'],
        ['id' => 'p3', 'type' => 'prompt', 'label' => 'Third', 'template' => 'Last {{sessionId}}', 'nativeMode' => 'agent'],
    ],
]);

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch A ' . $suffix]);
$started = $runs->start($session, $startInput($session, $three, 'keep {{notAVar}}', 'disp-' . $suffix));
$runId = (string) ($started['run']['id'] ?? '');
$generated = $pdo->prepare("SELECT content, attachment_refs FROM messages WHERE session_id = :session_id AND origin = 'workflow' ORDER BY sequence ASC");
$generated->execute(['session_id' => $session['id']]);
$firstMessage = $generated->fetch();
expect(is_array($firstMessage) && str_contains((string) $firstMessage['content'], 'Say keep {{notAVar}}'), 'generated message stores the resolved prompt and preserves user braces');
$jobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($jobs === 1, 'only the first prompt is materialized');
$knownBlocks = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($runId))->fetchColumn();
expect($knownBlocks === 3, 'known serial prompts are persisted before later dispatch');
$turnsCount = (int) $pdo->query("SELECT COUNT(*) FROM turns WHERE run_id = " . $pdo->quote($runId))->fetchColumn();
expect($turnsCount === 1, 'only one turn exists for the first execution key');
$runs->tick($runId);
$runs->tick($runId);
$jobsAgain = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($jobsAgain === 1, 'repeated ticks do not create a second command for the same execution key');

$first = $claimFor($session['id']);
expect(is_array($first) && ($first['type'] ?? '') === 'workflow.prompt' && ($first['payload']['text'] ?? '') === 'Say keep {{notAVar}}', 'worker can claim the resolved first prompt');
expect(($first['payload']['mode'] ?? '') === 'agent' && ($first['payload']['model'] ?? '') === 'fixture', 'effective mode and model are recorded on the claimed payload');
expect(($first['payload']['blockId'] ?? '') === 'p1', 'claimed payload records the block identity');
expect(($first['payload']['retryPolicy']['maxAttempts'] ?? -1) === 0, 'unset retry policy stays at zero attempts');
$listed = $turns->messages($session['id'], ['limit' => 20]);
$workflowMessage = null;
foreach ($listed['items'] as $item) {
    if (($item['origin'] ?? '') === 'workflow') {
        $workflowMessage = $item;
        break;
    }
}
expect(is_array($workflowMessage) && ($workflowMessage['blockId'] ?? '') === 'p1', 'generated transcript message exposes the block identity');
$secondEarly = $claimFor($session['id']);
expect($secondEarly === null, 'second prompt is not sent until the first succeeds');

$dup = $finish($first, 'succeeded', 'disp-ok-1-' . $suffix, 'STEP19-A');
expect(($dup['accepted'] ?? false) === true, 'first prompt success is accepted');
$afterFirst = $runs->get($runId) ?? [];
expect((int) ($afterFirst['cursor']['index'] ?? -1) === 1, 'accepted success advances to the second prompt');
$replay = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'disp-ok-1-' . $suffix,
    'commandId' => $first['id'],
    'fencingGeneration' => $first['fencingGeneration'],
    'attempt' => $first['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'STEP19-A', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
expect(($replay['duplicate'] ?? false) === true, 'duplicate worker event is accepted as a duplicate');
$runs->applyTurnResult((string) $first['id']);
$afterReplay = $runs->get($runId) ?? [];
expect((int) ($afterReplay['cursor']['index'] ?? -1) === 1, 'duplicate event does not advance twice');
$jobsAfterFirst = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($jobsAfterFirst === 2, 'second prompt materializes only after the first succeeds');

$second = $claimFor($session['id']);
expect(is_array($second) && str_contains((string) ($second['payload']['text'] ?? ''), 'Again STEP19-A'), 'second prompt resolves the earlier result variable');
expect(($second['payload']['mode'] ?? '') === 'agent', 'inherit mode on the second prompt uses the run default');
$finish($second, 'succeeded', 'disp-ok-2-' . $suffix, 'STEP19-B');
$third = $claimFor($session['id']);
expect(is_array($third), 'third prompt becomes claimable after the second succeeds');
$finish($third, 'succeeded', 'disp-ok-3-' . $suffix, 'STEP19-C');
$done = $runs->get($runId) ?? [];
expect(($done['status'] ?? '') === 'completed', 'three serial fake prompts complete the run');
$nativeTurns = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($session['id']) . " AND type = 'session.turn'")->fetchColumn();
expect($nativeTurns === 0, 'serial workflow dispatch does not enqueue an extra native turn');

$failSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch fail ' . $suffix]);
$failStart = $runs->start($failSession, $startInput($failSession, $three, 'fail later', 'fail-' . $suffix));
$failRun = (string) ($failStart['run']['id'] ?? '');
$failClaim = $claimFor($failSession['id']);
expect(is_array($failClaim), 'failure fixture claims the first prompt');
$finish($failClaim, 'failed', 'disp-fail-' . $suffix, null);
$failed = $runs->get($failRun) ?? [];
expect(($failed['status'] ?? '') === 'paused_user', 'failed prompt pauses the remaining workflow');
expect(($failed['cursor']['reason'] ?? '') === 'severe_error', 'failed prompt records a severe error');
$failedSession = $sessions->get($failSession['id']) ?? [];
expect(($failedSession['state'] ?? '') === 'failed', 'failed workflow leaves the session failed');
$laterFail = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($failSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterFail === 1, 'failed prompt leaves later prompts unsent');
$resumeBlocked = false;
try {
    $runs->resume($failRun, ['expectedRevision' => (int) ($failed['revision'] ?? 0)]);
} catch (RuntimeException $error) {
    $resumeBlocked = $error->getMessage() === 'conflict';
}
expect($resumeBlocked, 'resume after a started severe failure is refused');
$skipped = $runs->resume($failRun, [
    'expectedRevision' => (int) (($runs->get($failRun) ?? [])['revision'] ?? 0),
    'skipFailed' => true,
]);
expect(($skipped['status'] ?? '') !== 'failed', 'skip with audit does not mark the run failed');
$skippedBlock = $pdo->prepare("SELECT status FROM workflow_block_runs WHERE run_id = :run_id AND block_id = 'p1'");
$skippedBlock->execute(['run_id' => $failRun]);
expect($skippedBlock->fetchColumn() === 'skipped', 'skip with audit stores the failed block as skipped');
$laterAfterSkip = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($failSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterAfterSkip === 1, 'skip does not invent a result for a later prompt that still needs the failed output');
expect(($skipped['status'] ?? '') === 'paused_user', 'skip leaves the run paused when the next prompt cannot resolve');

$skipSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch skip ' . $suffix]);
$independent = $publish('WFDISP skip ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Dispatch skip',
    'inputs' => [],
    'blocks' => [
        ['id' => 's1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Say {{userPrompt}}', 'nativeMode' => 'agent'],
        ['id' => 's2', 'type' => 'prompt', 'label' => 'Second', 'template' => 'Continue {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$skipStart = $runs->start($skipSession, $startInput($skipSession, $independent, 'skip later', 'skip-' . $suffix));
$skipRun = (string) ($skipStart['run']['id'] ?? '');
$skipClaim = $claimFor($skipSession['id']);
expect(is_array($skipClaim), 'skip fixture claims the first prompt');
$finish($skipClaim, 'failed', 'disp-skip-' . $suffix, null);
$skipPaused = $runs->get($skipRun) ?? [];
$skipContinued = $runs->resume($skipRun, [
    'expectedRevision' => (int) ($skipPaused['revision'] ?? 0),
    'skipFailed' => true,
]);
$laterSkip = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($skipSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterSkip === 2 && ($skipContinued['status'] ?? '') !== 'failed', 'skip with audit continues the remaining workflow');
$skipBlock = $pdo->prepare("SELECT status FROM workflow_block_runs WHERE run_id = :run_id AND block_id = 's1'");
$skipBlock->execute(['run_id' => $skipRun]);
expect($skipBlock->fetchColumn() === 'skipped', 'independent skip stores the failed block as skipped');

$uncertainSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch uncertain ' . $suffix]);
$uncertainStart = $runs->start($uncertainSession, $startInput($uncertainSession, $three, 'uncertain later', 'unc-' . $suffix));
$uncertainClaim = $claimFor($uncertainSession['id']);
$uncertainEvent = [
    'eventId' => 'disp-unc-' . $suffix,
    'commandId' => $uncertainClaim['id'],
    'fencingGeneration' => $uncertainClaim['fencingGeneration'],
    'attempt' => $uncertainClaim['attempt'],
    'status' => 'failed',
    'result' => ['text' => null, 'terminal' => 'uncertain', 'error' => 'ambiguous_dispatch'],
    'receipt' => ['executed' => true, 'reason' => 'ambiguous_dispatch'],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $uncertainEvent);
$turns->applyAcceptedEvent((string) $uncertainClaim['id'], $uncertainEvent);
$runs->applyTurnResult((string) $uncertainClaim['id']);
$uncertainRun = $runs->get((string) ($uncertainStart['run']['id'] ?? '')) ?? [];
expect(($uncertainRun['status'] ?? '') === 'recovering', 'uncertain prompt marks the run recovering');
$laterUnc = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($uncertainSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterUnc === 1, 'uncertain outcome leaves later prompts unsent');

$cancelSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch cancel ' . $suffix]);
$cancelStart = $runs->start($cancelSession, $startInput($cancelSession, $three, 'cancel later', 'can-' . $suffix));
$cancelClaim = $claimFor($cancelSession['id']);
$finish($cancelClaim, 'cancelled', 'disp-can-' . $suffix, null);
$cancelled = $runs->get((string) ($cancelStart['run']['id'] ?? '')) ?? [];
expect(($cancelled['status'] ?? '') === 'cancelled', 'cancelled prompt marks the run cancelled');
$laterCancel = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($cancelSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterCancel === 1, 'cancelled prompt leaves later prompts unsent');

$gitDef = $publish('WFDISP git ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Git assertion',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'Commit', 'template' => 'Commit {{userPrompt}}', 'nativeMode' => 'agent', 'expectedArtifacts' => ['git']],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'After', 'template' => 'After {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$gitSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch git ' . $suffix]);
$gitStart = $runs->start($gitSession, $startInput($gitSession, $gitDef, 'receipt', 'git-' . $suffix));
$gitClaim = $claimFor($gitSession['id']);
$finish($gitClaim, 'succeeded', 'disp-git-miss-' . $suffix, 'committed in prose');
$gitRun = $runs->get((string) ($gitStart['run']['id'] ?? '')) ?? [];
expect(($gitRun['status'] ?? '') === 'failed' && (($gitRun['cursor']['reason'] ?? '') === 'unmet_assertion'), 'provider success without a Git receipt stays blocked');
$laterGit = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($gitSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterGit === 1, 'unmet Git assertion leaves later prompts unsent');

$gitOkSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch git ok ' . $suffix]);
$gitOkStart = $runs->start($gitOkSession, $startInput($gitOkSession, $gitDef, 'receipt ok', 'gitok-' . $suffix));
$gitOkClaim = $claimFor($gitOkSession['id']);
$finish($gitOkClaim, 'succeeded', 'disp-git-ok-' . $suffix, 'done', [
    'pause' => false,
    'error' => null,
    'repos' => [[
        'identity' => 'repo',
        'baselineHead' => 'aaa',
        'resultingHead' => 'aaa',
        'branch' => 'step19',
        'remote' => null,
        'outcome' => 'no-op',
        'success' => true,
        'pushed' => false,
        'pushSha' => null,
        'error' => null,
        'sessionId' => $gitOkSession['id'],
        'turnId' => $gitOkClaim['payload']['turnId'] ?? '',
        'commandId' => $gitOkClaim['id'],
    ]],
]);
$gitOkRun = $runs->get((string) ($gitOkStart['run']['id'] ?? '')) ?? [];
expect(($gitOkRun['status'] ?? '') === 'running' && (int) ($gitOkRun['cursor']['index'] ?? -1) === 1, 'recognized Git no-op satisfies the assertion');

$holdSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch hold ' . $suffix]);
$holdStart = $runs->start($holdSession, $startInput($holdSession, $three, 'hold', 'hold-' . $suffix));
$holdClaim = $claimFor($holdSession['id']);
$holdEvent = [
    'eventId' => 'disp-hold-' . $suffix,
    'commandId' => $holdClaim['id'],
    'fencingGeneration' => $holdClaim['fencingGeneration'],
    'attempt' => $holdClaim['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => '0',
    'nativeSessionId' => 'native-hold-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => [
        'questions' => [[
            'id' => 'continue',
            'question' => 'Continue?',
            'options' => [
                ['id' => 'yes', 'label' => 'Yes'],
                ['id' => 'no', 'label' => 'No'],
            ],
            'multiSelect' => false,
        ]],
    ],
];
$held = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], $holdEvent);
expect(($held['accepted'] ?? false) === true, 'interaction mid-turn is persisted');
$holdTurn = $pdo->prepare('SELECT status FROM turns WHERE id = :id');
$holdTurn->execute(['id' => $holdClaim['payload']['turnId'] ?? '']);
expect($holdTurn->fetchColumn() === 'waiting_interaction', 'interaction puts the workflow turn into waiting_interaction');
$holdNext = $claimFor($holdSession['id']);
expect($holdNext === null, 'interaction mid-turn holds the queue');
$pendingHold = $interactions->list(['sessionId' => $holdSession['id'], 'state' => 'pending']);
$holdItem = $pendingHold['items'][0] ?? null;
expect(is_array($holdItem), 'pending interaction is listed for the waiting workflow turn');
$answeredHold = $interactions->answer((string) ($holdItem['id'] ?? ''), [
    'expectedRevision' => $holdItem['revision'] ?? 0,
    'nativeRequestId' => '0',
    'answers' => [['questionId' => 'continue', 'selectedOptionIds' => ['yes']]],
]);
expect(($answeredHold['state'] ?? '') === 'answered', 'workflow interaction answer is durable');
$stillHeld = $claimFor($holdSession['id']);
expect($stillHeld === null, 'answered interaction still holds the queue until the turn succeeds');
$finish($holdClaim, 'succeeded', 'disp-hold-ok-' . $suffix, 'held-ok');
$holdSecond = $claimFor($holdSession['id']);
expect(is_array($holdSecond) && ($holdSecond['payload']['blockId'] ?? '') === 'p2', 'second prompt becomes claimable after the interaction is answered and the first turn succeeds');
$runs->cancel((string) ($holdStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($holdStart['run']['id'] ?? ''))['revision'] ?? 0)]);

$badModel = $publish('WFDISP model ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Bad model',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Hi {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$pdo->prepare('UPDATE workflow_versions SET program_json = :program WHERE definition_id = :id AND version = :version')->execute([
    'program' => json_encode([
        'schemaVersion' => 1,
        'name' => 'Bad model',
        'inputs' => [],
        'blocks' => [
            ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Hi {{userPrompt}}', 'nativeMode' => 'agent', 'model' => 'gpt-unknown'],
        ],
    ], JSON_UNESCAPED_SLASHES),
    'id' => $badModel['id'],
    'version' => $badModel['currentVersion'],
]);
$modelSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch model ' . $suffix]);
$modelStart = $runs->start($modelSession, $startInput($modelSession, $badModel, 'no fallback', 'model-' . $suffix));
$modelJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($modelSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect(($modelStart['run']['status'] ?? '') === 'paused_user' && ($modelStart['run']['cursor']['reason'] ?? '') === 'unsupported_capability' && $modelJobs === 0, 'unapproved model override pauses with no silent fallback');

$unknownDef = $publish('WFDISP unknown ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Unknown path',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Hi {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$pdo->prepare('UPDATE workflow_versions SET program_json = :program WHERE definition_id = :id AND version = :version')->execute([
    'program' => json_encode([
        'schemaVersion' => 1,
        'name' => 'Unknown path',
        'inputs' => [],
        'blocks' => [
            ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Hi {{missingVar}}', 'nativeMode' => 'agent'],
        ],
    ], JSON_UNESCAPED_SLASHES),
    'id' => $unknownDef['id'],
    'version' => $unknownDef['currentVersion'],
]);
$unknownSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch unknown ' . $suffix]);
$unknownStart = $runs->start($unknownSession, $startInput($unknownSession, $unknownDef, 'reject', 'unk-' . $suffix));
$unknownJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($unknownSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect(($unknownStart['run']['status'] ?? '') === 'paused_user' && ($unknownStart['run']['cursor']['reason'] ?? '') === 'unresolved_template' && $unknownJobs === 0, 'unresolved path pauses before a dispatchable command exists');

$manualSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch manual ' . $suffix]);
$manualStart = $runs->start($manualSession, $startInput($manualSession, $three, 'manual hold', 'man-' . $suffix));
$manualSession = $sessions->get($manualSession['id']) ?? $manualSession;
$heldManual = $turns->send($manualSession, [
    'text' => 'manual during dispatch',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'held-disp-' . $suffix,
    'expectedSessionRevision' => $manualSession['revision'],
]);
$heldCommand = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$heldCommand->execute(['turn_id' => $heldManual['turn']['id'] ?? '']);
expect($heldCommand->fetchColumn() === false, 'manual message during an active run stays behind the reserved workflow segment');
$heldSequence = $pdo->prepare('SELECT sequence FROM messages WHERE turn_id = :turn_id');
$heldSequence->execute(['turn_id' => $heldManual['turn']['id'] ?? '']);
$reservedUntil = (int) (($runs->get((string) ($manualStart['run']['id'] ?? ''))['cursor']['reservedUntil'] ?? 0));
expect((int) $heldSequence->fetchColumn() > $reservedUntil, 'manual message sequence stays after the reserved workflow segment');
$manualClaim = $claimFor($manualSession['id']);
expect(is_array($manualClaim) && ($manualClaim['type'] ?? '') === 'workflow.prompt', 'reserved workflow prompt remains the next claimable job');
$runs->cancel((string) ($manualStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($manualStart['run']['id'] ?? ''))['revision'] ?? 0)]);
$heldDuringCancel = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$heldDuringCancel->execute(['turn_id' => $heldManual['turn']['id'] ?? '']);
expect($heldDuringCancel->fetchColumn() === false, 'held manual message stays queued while the cancelled in-flight turn is still running');
$finish($manualClaim, 'cancelled', 'man-cancel-' . $suffix, null);
$released = $pdo->prepare('SELECT id FROM commands WHERE turn_id = :turn_id');
$released->execute(['turn_id' => $heldManual['turn']['id'] ?? '']);
expect(is_string($released->fetchColumn()), 'held manual message is released after the run ends');

$replaySession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch replay ' . $suffix]);
$replayInput = $startInput($replaySession, $three, 'replay', 'replay-' . $suffix);
$replayStart = $runs->start($replaySession, $replayInput);
$replayAgain = $runs->start($sessions->get($replaySession['id']) ?? $replaySession, $replayInput);
expect(($replayAgain['run']['id'] ?? '') === ($replayStart['run']['id'] ?? '') && ($replayAgain['message']['id'] ?? '') === ($replayStart['message']['id'] ?? ''), 'Idempotent start replay returns the original ids');
$conflict = false;
try {
    $changed = $replayInput;
    $changed['text'] = 'different';
    $runs->start($sessions->get($replaySession['id']) ?? $replaySession, $changed);
} catch (RuntimeException $error) {
    $conflict = $error->getMessage() === 'conflict';
}
expect($conflict, 'conflicting payload hash is rejected');
$runs->cancel((string) ($replayStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($replayStart['run']['id'] ?? ''))['revision'] ?? 0)]);

$acceptDef = $publish('WFDISP accept ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Acceptance',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'Need text', 'template' => 'Say {{userPrompt}}', 'nativeMode' => 'agent', 'acceptanceRequired' => true],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'After', 'template' => 'After {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$acceptSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch accept ' . $suffix]);
$acceptStart = $runs->start($acceptSession, $startInput($acceptSession, $acceptDef, 'need text', 'acc-' . $suffix));
$acceptClaim = $claimFor($acceptSession['id']);
$finish($acceptClaim, 'succeeded', 'disp-acc-' . $suffix, '');
$acceptRun = $runs->get((string) ($acceptStart['run']['id'] ?? '')) ?? [];
expect(($acceptRun['status'] ?? '') === 'failed' && (($acceptRun['cursor']['reason'] ?? '') === 'unmet_assertion'), 'empty acceptance result stays blocked');
$laterAccept = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($acceptSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterAccept === 1, 'unmet acceptance leaves later prompts unsent');

$jsonDef = $publish('WFDISP json ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'JSON result',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'JSON', 'template' => 'Return JSON {{userPrompt}}', 'nativeMode' => 'agent', 'resultType' => 'json'],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'After', 'template' => 'After {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$jsonSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch json ' . $suffix]);
$jsonStart = $runs->start($jsonSession, $startInput($jsonSession, $jsonDef, 'json', 'json-' . $suffix));
$jsonClaim = $claimFor($jsonSession['id']);
$finish($jsonClaim, 'succeeded', 'disp-json-' . $suffix, 'not-json');
$jsonRun = $runs->get((string) ($jsonStart['run']['id'] ?? '')) ?? [];
expect(($jsonRun['status'] ?? '') === 'failed' && (($jsonRun['cursor']['reason'] ?? '') === 'unmet_assertion'), 'invalid JSON result stays blocked');
$laterJson = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($jsonSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($laterJson === 1, 'invalid JSON leaves later prompts unsent');

$attachDef = $publish('WFDISP attach ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Attachment prompt',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'set1',
            'type' => 'set_variable',
            'name' => 'fileRef',
            'value' => ['literal' => [
                'rootId' => 'root-1',
                'relativePath' => 'DispatchRepo/note.txt',
                'basename' => 'note.txt',
            ]],
        ],
        [
            'id' => 'p1',
            'type' => 'prompt',
            'label' => 'Read file',
            'template' => 'Read {{userPrompt}}',
            'nativeMode' => 'agent',
            'attachments' => ['var' => 'fileRef'],
        ],
    ],
]);
$attachSession = $sessions->create($workspaceId, $workerId, ['title' => 'Dispatch attach ' . $suffix]);
$attachStart = $runs->start($attachSession, $startInput($attachSession, $attachDef, 'attach', 'att-' . $suffix));
$attachMessage = $pdo->prepare("SELECT attachment_refs FROM messages WHERE session_id = :session_id AND origin = 'workflow' LIMIT 1");
$attachMessage->execute(['session_id' => $attachSession['id']]);
$attachRefs = json_decode((string) $attachMessage->fetchColumn(), true);
expect(is_array($attachRefs) && ($attachRefs[0]['relativePath'] ?? '') === 'DispatchRepo/note.txt', 'generated message stores the resolved attachment ref');
$attachClaim = $claimFor($attachSession['id']);
expect(is_array($attachClaim) && (($attachClaim['payload']['attachments'][0]['relativePath'] ?? '') === 'DispatchRepo/note.txt'), 'claimed prompt payload keeps the resolved attachment ref');
$runs->cancel((string) ($attachStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($attachStart['run']['id'] ?? ''))['revision'] ?? 0)]);

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'WFDISP %'")->fetchAll();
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
    $pdo->prepare('DELETE FROM workflow_versions WHERE definition_id = :id')->execute(['id' => $id]);
    $pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id')->execute(['id' => $id]);
}
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'WFDISP %'")->fetchColumn() === 0, 'workflow dispatch tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after dispatch tests');
