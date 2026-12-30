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
    expect(false, 'workflow loop tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261227_0024_reliability_indexes', 'loop tests use the current schema');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Workflow loop test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'LoopRepo'), 0, 32),
    'relativePath' => 'LoopRepo',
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

$itemsLiteral = static function (int $count): array {
    $items = [];
    for ($i = 1; $i <= $count; $i++) {
        $items[] = 'item-' . $i;
    }
    return $items;
};

$loopProgram = static function (int $count, array $extra = []) use ($itemsLiteral): array {
    $blocks = [
        [
            'id' => 'setItems',
            'type' => 'set_variable',
            'name' => 'subplans',
            'value' => ['literal' => $itemsLiteral($count)],
        ],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'maxItems' => 200,
            'blocks' => [
                ['id' => 'pImpl', 'type' => 'prompt', 'label' => 'Implement', 'template' => 'Implement {{step}} {{iterationIndex}}', 'nativeMode' => 'agent'],
                ['id' => 'pRev', 'type' => 'prompt', 'label' => 'Review', 'template' => 'Review {{step}}', 'nativeMode' => 'agent'],
                ['id' => 'pCommit', 'type' => 'prompt', 'label' => 'Commit', 'template' => 'Commit {{step}}', 'nativeMode' => 'agent'],
                [
                    'id' => 'every4',
                    'type' => 'if',
                    'condition' => [
                        'op' => 'eq',
                        'left' => ['op' => 'mod', 'left' => ['var' => 'completedIterations'], 'right' => ['literal' => 4]],
                        'right' => ['literal' => 0],
                    ],
                    'then' => [
                        ['id' => 'pBatch', 'type' => 'prompt', 'label' => 'Batch review', 'template' => 'Batch {{iterationIndex}} {{completedIterations}}', 'nativeMode' => 'agent'],
                    ],
                    'else' => [
                        ['id' => 'skipNote', 'type' => 'set_variable', 'name' => 'skippedBatch', 'value' => ['literal' => true]],
                    ],
                ],
            ],
        ],
    ];
    return [
        'schemaVersion' => 1,
        'name' => 'Loop fixture ' . $count,
        'inputs' => [],
        'blocks' => array_merge($blocks, $extra),
    ];
};

$drainPrompts = static function (string $runId) use ($runs): array {
    $seen = [];
    for ($i = 0; $i < 120; $i++) {
        $run = $runs->get($runId) ?? [];
        $status = (string) ($run['status'] ?? '');
        if (in_array($status, ['completed', 'failed', 'cancelled', 'paused_user'], true)) {
            return $run;
        }
        if (($run['cursor']['waiting']['kind'] ?? '') !== 'prompt') {
            $runs->tick($runId);
            continue;
        }
        $text = '';
        foreach (($run['blockRuns'] ?? []) as $blockRun) {
            if (is_array($blockRun) && ($blockRun['status'] ?? '') === 'waiting') {
                $output = is_array($blockRun['output'] ?? null) ? $blockRun['output'] : [];
                $text = is_string($output['text'] ?? null) ? $output['text'] : '';
            }
        }
        $seen[] = $text;
        $runs->completeFixturePrompt($runId, 'ok');
    }
    return $runs->get($runId) ?? [];
};

$batchIndexes = static function (string $sessionId) use ($pdo): array {
    $indexes = [];
    $statement = $pdo->prepare(
        "SELECT content FROM messages WHERE session_id = :session_id AND origin = 'workflow' AND content LIKE 'Batch review%' ORDER BY sequence ASC"
    );
    $statement->execute(['session_id' => $sessionId]);
    foreach ($statement->fetchAll() as $row) {
        $text = is_array($row) ? (string) ($row['content'] ?? '') : (string) $row;
        if (preg_match('/Batch (\d+)/', $text, $match) === 1) {
            $indexes[] = (int) $match[1];
        }
    }
    return $indexes;
};

$emptyDef = $publish('WFLOOP empty ' . $suffix, $loopProgram(0));
$emptySession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop empty ' . $suffix]);
$emptyStart = $runs->start($emptySession, $startInput($emptySession, $emptyDef, 'empty loop', 'empty-' . $suffix));
expect(($emptyStart['run']['status'] ?? '') === 'completed', 'N=0 empty list skips the loop body');
expect((int) (($emptyStart['run']['counts']['succeededTurns'] ?? -1)) === 0, 'empty loop creates no agent turns');

$requiredDef = $publish('WFLOOP required ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Required discovery',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'LoopRepo/plans/*.plan.md',
            'sort' => 'natural',
            'saveAs' => 'subplans',
            'minItems' => 1,
        ],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'p1', 'type' => 'prompt', 'label' => 'Use', 'template' => 'Use {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$requiredSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop required ' . $suffix]);
$requiredStart = $runs->start($requiredSession, $startInput($requiredSession, $requiredDef, 'required discovery', 'required-' . $suffix));
$requiredRunId = (string) ($requiredStart['run']['id'] ?? '');
$claimed = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $requiredSession['id']) {
        $claimed = $command;
        break;
    }
}
expect(is_array($claimed) && ($claimed['type'] ?? '') === 'workflow.discover', 'required discovery materializes before the loop');
$failedDiscover = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'loop-min-' . $suffix,
    'commandId' => $claimed['id'] ?? '',
    'fencingGeneration' => $claimed['fencingGeneration'] ?? 0,
    'attempt' => $claimed['attempt'] ?? 1,
    'status' => 'failed',
    'result' => ['error' => 'min_items', 'files' => []],
    'receipt' => ['executed' => false],
]);
if (($failedDiscover['accepted'] ?? false) === true) {
    $runs->applyDiscoverResult((string) ($claimed['id'] ?? ''));
}
$requiredAfter = $runs->get($requiredRunId) ?? [];
expect(($requiredAfter['status'] ?? '') === 'failed', 'N=0 required non-empty discovery fails before the loop');
$requiredPrompts = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($requiredSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($requiredPrompts === 0, 'failed required discovery sends no loop prompt');

foreach ([1, 4, 5, 10] as $count) {
    $definition = $publish('WFLOOP n' . $count . ' ' . $suffix, $loopProgram($count));
    $session = $sessions->create($workspaceId, $workerId, ['title' => 'Loop N' . $count . ' ' . $suffix]);
    $started = $runs->start($session, $startInput($session, $definition, 'loop ' . $count, 'loop-' . $count . '-' . $suffix));
    $runId = (string) ($started['run']['id'] ?? '');
    expect((int) (($started['run']['counts']['succeededTurns'] ?? -1)) === 0, 'N=' . $count . ' non-prompt blocks do not increment turns before the first prompt');
    $finished = $drainPrompts($runId);
    $loopTurns = 0;
    $batchTurns = 0;
    foreach (($finished['blockRuns'] ?? []) as $blockRun) {
        if (!is_array($blockRun) || ($blockRun['status'] ?? '') !== 'succeeded') {
            continue;
        }
        if (in_array($blockRun['blockId'] ?? '', ['pImpl', 'pRev', 'pCommit'], true)) {
            $loopTurns++;
        }
        if (($blockRun['blockId'] ?? '') === 'pBatch') {
            $batchTurns++;
        }
    }
    expect(($finished['status'] ?? '') === 'completed', 'N=' . $count . ' loop run completes');
    expect($loopTurns === $count * 3, 'N=' . $count . ' executes exactly three prompts per item');
    $expectedBatches = $count >= 4 ? intdiv($count, 4) : 0;
    expect($batchTurns === $expectedBatches, 'N=' . $count . ' every-4 fires after the correct completed items');
    $indexes = $batchIndexes((string) $session['id']);
    $expectedIndexes = [];
    for ($index = 4; $index <= $count; $index += 4) {
        $expectedIndexes[] = $index;
    }
    expect($indexes === $expectedIndexes, 'N=' . $count . ' every-4 indexes are ' . implode(',', $expectedIndexes === [] ? ['none'] : $expectedIndexes));
    expect((int) (($finished['counts']['succeededTurns'] ?? -1)) === ($count * 3) + $expectedBatches, 'N=' . $count . ' turn count matches dispatched prompts');
}

$nestedDef = $publish('WFLOOP nested ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Nested loops',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setOuter', 'type' => 'set_variable', 'name' => 'outers', 'value' => ['literal' => ['A', 'B']]],
        [
            'id' => 'outer',
            'type' => 'for_each',
            'items' => ['var' => 'outers'],
            'itemVar' => 'outerItem',
            'blocks' => [
                ['id' => 'setInner', 'type' => 'set_variable', 'name' => 'inners', 'value' => ['literal' => ['x', 'y']]],
                [
                    'id' => 'inner',
                    'type' => 'for_each',
                    'items' => ['var' => 'inners'],
                    'itemVar' => 'innerItem',
                    'exportVars' => ['innerNote'],
                    'blocks' => [
                        ['id' => 'pNest', 'type' => 'prompt', 'label' => 'Nested', 'template' => 'Nested {{outerItem}} {{innerItem}} {{iterationIndex}}', 'nativeMode' => 'agent'],
                        ['id' => 'setNote', 'type' => 'set_variable', 'name' => 'innerNote', 'value' => ['var' => 'innerItem']],
                    ],
                ],
            ],
        ],
    ],
]);
$nestedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop nested ' . $suffix]);
$nestedStart = $runs->start($nestedSession, $startInput($nestedSession, $nestedDef, 'nested', 'nested-' . $suffix));
$nestedFinished = $drainPrompts((string) ($nestedStart['run']['id'] ?? ''));
$nestedPrompts = 0;
foreach (($nestedFinished['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['blockId'] ?? '') === 'pNest' && ($blockRun['status'] ?? '') === 'succeeded') {
        $nestedPrompts++;
    }
}
expect(($nestedFinished['status'] ?? '') === 'completed' && $nestedPrompts === 4, 'nested loops persist frames and run each inner item');
$exported = null;
foreach (($nestedFinished['variables'] ?? []) as $variable) {
    if (is_array($variable) && ($variable['name'] ?? '') === 'innerNote' && in_array($variable['frame'] ?? '', ['root.outer.1', 'root.outer.2'], true)) {
        $exported = $variable['value'] ?? $exported;
    }
}
expect($exported === 'y', 'loop exportVars survive loop exit');

$branchDef = $publish('WFLOOP branch ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Skipped branch',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setFlag', 'type' => 'set_variable', 'name' => 'takeThen', 'value' => ['literal' => false]],
        [
            'id' => 'gate',
            'type' => 'if',
            'condition' => ['var' => 'takeThen'],
            'then' => [
                ['id' => 'pThen', 'type' => 'prompt', 'label' => 'Then', 'template' => 'Then branch', 'nativeMode' => 'agent'],
            ],
            'else' => [
                ['id' => 'pElse', 'type' => 'prompt', 'label' => 'Else', 'template' => 'Else branch', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$branchSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop branch ' . $suffix]);
$branchStart = $runs->start($branchSession, $startInput($branchSession, $branchDef, 'branch', 'branch-' . $suffix));
$branchFinished = $drainPrompts((string) ($branchStart['run']['id'] ?? ''));
$thenStatus = '';
$elseStatus = '';
$decision = null;
foreach (($branchFinished['blockRuns'] ?? []) as $blockRun) {
    if (!is_array($blockRun)) {
        continue;
    }
    if (($blockRun['blockId'] ?? '') === 'pThen') {
        $thenStatus = (string) ($blockRun['status'] ?? '');
    }
    if (($blockRun['blockId'] ?? '') === 'pElse') {
        $elseStatus = (string) ($blockRun['status'] ?? '');
    }
    if (($blockRun['blockId'] ?? '') === 'gate') {
        $output = is_array($blockRun['output'] ?? null) ? $blockRun['output'] : [];
        $decision = $output['decision'] ?? null;
    }
}
expect($decision === false && $thenStatus === 'skipped' && $elseStatus === 'succeeded', 'skipped branches are recorded and their prompts are not sent');
$thenCommands = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($branchSession['id']) . " AND content LIKE '%Then branch%'")->fetchColumn();
expect($thenCommands === 0, 'skipped then-branch prompt is not dispatched');
$skippedReason = null;
$branchSequence = $runs->get((string) ($branchFinished['id'] ?? ''))['progress']['sequence'] ?? [];
foreach ($branchSequence as $item) {
    if (is_array($item) && ($item['status'] ?? '') === 'skipped' && ($item['blockId'] ?? '') === 'pThen') {
        $skippedReason = $item['reason'] ?? null;
    }
}
expect($skippedReason === 'branch_not_taken', 'sequence projection includes the skipped branch reason');

$unknownDef = $publish('WFLOOP unknown ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Unknown var',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setBad', 'type' => 'set_variable', 'name' => 'copy', 'value' => ['literal' => 'ok']],
    ],
]);
$pdo->prepare('UPDATE workflow_versions SET program_json = :program_json WHERE definition_id = :id AND version = :version')->execute([
    'program_json' => json_encode([
        'schemaVersion' => 1,
        'name' => 'Unknown var',
        'inputs' => [],
        'blocks' => [
            ['id' => 'setBad', 'type' => 'set_variable', 'name' => 'copy', 'value' => ['var' => 'missingName']],
        ],
    ], JSON_UNESCAPED_SLASHES),
    'id' => $unknownDef['id'],
    'version' => $unknownDef['currentVersion'],
]);
$unknownSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop unknown ' . $suffix]);
$unknownStart = $runs->start($unknownSession, $startInput($unknownSession, $unknownDef, 'unknown', 'unknown-' . $suffix));
expect(($unknownStart['run']['status'] ?? '') === 'paused_user' && ($unknownStart['run']['cursor']['reason'] ?? '') === 'unknown_variable', 'unknown variables pause visibly');
$unknownJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($unknownSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($unknownJobs === 0, 'unknown variables dispatch no prompt');

$invalidDef = $publish('WFLOOP invalid ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Invalid type',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setN', 'type' => 'set_variable', 'name' => 'n', 'value' => ['literal' => 1]],
        ['id' => 'setFlag', 'type' => 'set_variable', 'name' => 'flag', 'value' => ['op' => 'and', 'args' => [['var' => 'n'], ['literal' => true]]]],
    ],
]);
$invalidSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop invalid ' . $suffix]);
$invalidStart = $runs->start($invalidSession, $startInput($invalidSession, $invalidDef, 'invalid', 'invalid-' . $suffix));
expect(($invalidStart['run']['status'] ?? '') === 'paused_user' && ($invalidStart['run']['cursor']['reason'] ?? '') === 'invalid_expression', 'invalid types pause visibly');

$modDef = $publish('WFLOOP mod0 ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Modulo zero',
    'inputs' => [['name' => 'n', 'type' => 'number', 'required' => true]],
    'blocks' => [
        ['id' => 'setMod', 'type' => 'set_variable', 'name' => 'remainder', 'value' => ['op' => 'mod', 'left' => ['literal' => 4], 'right' => ['var' => 'n']]],
    ],
]);
$modSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop mod0 ' . $suffix]);
$modStart = $runs->start($modSession, $startInput($modSession, $modDef, 'mod0', 'mod0-' . $suffix, ['n' => 0]));
expect(($modStart['run']['status'] ?? '') === 'paused_user' && ($modStart['run']['cursor']['reason'] ?? '') === 'division_by_zero', 'runtime modulo zero pauses visibly');

$capDef = $publish('WFLOOP cap ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Item cap',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => ['a', 'b']]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'maxItems' => 1,
            'blocks' => [
                ['id' => 'p1', 'type' => 'prompt', 'label' => 'One', 'template' => 'One {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$capSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop cap ' . $suffix]);
$capStart = $runs->start($capSession, $startInput($capSession, $capDef, 'cap', 'cap-' . $suffix));
expect(($capStart['run']['status'] ?? '') === 'paused_user' && ($capStart['run']['cursor']['reason'] ?? '') === 'cap_items', 'max item cap pauses rather than skipping');
$capPrompts = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($capSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($capPrompts === 0, 'item cap does not silently skip into a prompt');

$replayDef = $publish('WFLOOP replay ' . $suffix, $loopProgram(1));
$replaySession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop replay ' . $suffix]);
$replayStart = $runs->start($replaySession, $startInput($replaySession, $replayDef, 'replay', 'replay-' . $suffix));
$replayId = (string) ($replayStart['run']['id'] ?? '');
$firstJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($replaySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
$runs->tick($replayId);
$runs->tick($replayId);
$runs->tickDue();
$secondJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($replaySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($firstJobs === 1 && $secondJobs === 1, 'repeated scheduler ticks do not duplicate the current child prompt');
$runs->completeFixturePrompt($replayId, 'first');
$afterFirst = $runs->get($replayId) ?? [];
$afterFirstJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($replaySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
$runs->tick($replayId);
$replayedJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($replaySession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($afterFirstJobs === 2 && $replayedJobs === 2, 'cursor replay does not duplicate the next child prompt');
$replayKeys = (int) $pdo->query('SELECT COUNT(DISTINCT execution_key) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($replayId))->fetchColumn();
$replayRows = (int) $pdo->query('SELECT COUNT(*) FROM workflow_block_runs WHERE run_id = ' . $pdo->quote($replayId))->fetchColumn();
expect($replayKeys === $replayRows, 'replay keeps one block run per traversal key');
$runs->cancel($replayId, ['expectedRevision' => ($runs->get($replayId)['revision'] ?? 0)]);

$builtinDef = $publish('WFLOOP builtin ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Builtin write',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'Show', 'template' => 'Hello {{userPrompt}} {{runId}}', 'nativeMode' => 'agent'],
    ],
]);
$builtinSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop builtin ' . $suffix]);
$builtinStart = $runs->start($builtinSession, $startInput($builtinSession, $builtinDef, 'builtin prompt', 'builtin-' . $suffix));
$builtinText = '';
foreach (($builtinStart['run']['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['blockId'] ?? '') === 'p1') {
        $output = is_array($blockRun['output'] ?? null) ? $blockRun['output'] : [];
        $builtinText = is_string($output['text'] ?? null) ? $output['text'] : '';
    }
}
expect(str_contains($builtinText, 'Hello builtin prompt'), 'built-ins resolve in generated prompts');
$overwrite = false;
try {
    $runs->writeBuiltin((string) ($builtinStart['run']['id'] ?? ''), 'userPrompt', 'nope');
} catch (InvalidArgumentException $error) {
    $overwrite = $error->getMessage() === 'readonly_builtin';
}
expect($overwrite, 'attempts to overwrite built-ins fail');
$runs->cancel((string) ($builtinStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($builtinStart['run']['id'] ?? ''))['revision'] ?? 0)]);

$pureDef = $publish('WFLOOP pure ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Pure blocks',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => ['a']]],
        [
            'id' => 'gate',
            'type' => 'if',
            'condition' => ['literal' => true],
            'then' => [
                ['id' => 'setDone', 'type' => 'set_variable', 'name' => 'done', 'value' => ['literal' => true]],
            ],
        ],
    ],
]);
$pureSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop pure ' . $suffix]);
$pureStart = $runs->start($pureSession, $startInput($pureSession, $pureDef, 'pure', 'pure-' . $suffix));
expect(($pureStart['run']['status'] ?? '') === 'completed', 'pure assignment and condition complete without a prompt');
$purePrompts = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($pureSession['id']) . " AND type IN ('workflow.prompt', 'session.turn')")->fetchColumn();
expect($purePrompts === 0, 'no provider call occurs for assignment, condition, or loop bookkeeping');
expect((int) (($pureStart['run']['counts']['succeededTurns'] ?? -1)) === 0, 'pure blocks do not increment the agent turn count');

$attachDef = $publish('WFLOOP attach ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Current item attach',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'LoopRepo/plans/*.plan.md',
            'sort' => 'numeric',
            'saveAs' => 'subplans',
            'minItems' => 1,
        ],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                [
                    'id' => 'p1',
                    'type' => 'prompt',
                    'label' => 'Attach current',
                    'template' => 'Read {{step.relativePath}}',
                    'nativeMode' => 'agent',
                    'attachments' => [
                        ['var' => 'step'],
                    ],
                ],
            ],
        ],
    ],
]);
$attachSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop attach ' . $suffix]);
$attachStart = $runs->start($attachSession, $startInput($attachSession, $attachDef, 'attach', 'attach-' . $suffix));
$attachClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $attachSession['id'] && ($command['type'] ?? '') === 'workflow.discover') {
        $attachClaim = $command;
        break;
    }
}
$attachFile = [[
    'rootId' => (string) ($attachClaim['payload']['rootId'] ?? 'workspace'),
    'relativePath' => 'LoopRepo/plans/01-one.plan.md',
    'basename' => '01-one.plan.md',
    'contentHash' => 'sha256:' . str_repeat('b', 64),
    'size' => 8,
    'numericIndex' => 1,
]];
$attachAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'loop-attach-' . $suffix,
    'commandId' => $attachClaim['id'] ?? '',
    'fencingGeneration' => $attachClaim['fencingGeneration'] ?? 0,
    'attempt' => $attachClaim['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['files' => $attachFile, 'count' => 1, 'frozen' => true],
    'receipt' => ['executed' => true],
]);
if (($attachAccepted['accepted'] ?? false) === true) {
    $runs->applyDiscoverResult((string) ($attachClaim['id'] ?? ''));
}
$attachAfter = $runs->get((string) ($attachStart['run']['id'] ?? '')) ?? [];
$attachPayload = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $attachSession['id'] && ($command['type'] ?? '') === 'workflow.prompt') {
        $attachPayload = $command['payload'] ?? null;
        break;
    }
}
expect(($attachAfter['cursor']['waiting']['kind'] ?? '') === 'prompt', 'loop prompt materializes after discovery');
expect(is_array($attachPayload) && (($attachPayload['attachments'][0]['relativePath'] ?? '') === 'LoopRepo/plans/01-one.plan.md'), 'current-item attachment resolves the loop ref');
$runs->cancel((string) ($attachStart['run']['id'] ?? ''), ['expectedRevision' => ($attachAfter['revision'] ?? 0)]);

$lastNDef = $publish('WFLOOP lastn ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Last N attach',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'LoopRepo/plans/*.plan.md',
            'sort' => 'numeric',
            'saveAs' => 'subplans',
            'minItems' => 1,
        ],
        [
            'id' => 'pLast',
            'type' => 'prompt',
            'label' => 'Last item',
            'template' => 'Read the last discovered plan',
            'nativeMode' => 'agent',
            'attachments' => [
                ['op' => 'lastN', 'array' => ['var' => 'subplans'], 'n' => ['literal' => 1]],
            ],
        ],
    ],
]);
$lastNSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop lastn ' . $suffix]);
$lastNStart = $runs->start($lastNSession, $startInput($lastNSession, $lastNDef, 'lastn', 'lastn-' . $suffix));
$lastNClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $lastNSession['id'] && ($command['type'] ?? '') === 'workflow.discover') {
        $lastNClaim = $command;
        break;
    }
}
$lastNAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'loop-lastn-' . $suffix,
    'commandId' => $lastNClaim['id'] ?? '',
    'fencingGeneration' => $lastNClaim['fencingGeneration'] ?? 0,
    'attempt' => $lastNClaim['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['files' => $attachFile, 'count' => 1, 'frozen' => true],
    'receipt' => ['executed' => true],
]);
if (($lastNAccepted['accepted'] ?? false) === true) {
    $runs->applyDiscoverResult((string) ($lastNClaim['id'] ?? ''));
}
$lastNPayload = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $lastNSession['id'] && ($command['type'] ?? '') === 'workflow.prompt') {
        $lastNPayload = $command['payload'] ?? null;
        break;
    }
}
expect(is_array($lastNPayload) && (($lastNPayload['attachments'][0]['relativePath'] ?? '') === 'LoopRepo/plans/01-one.plan.md'), 'last-N attachment resolves the frozen discovered ref');
$runs->cancel((string) ($lastNStart['run']['id'] ?? ''), ['expectedRevision' => ($runs->get((string) ($lastNStart['run']['id'] ?? ''))['revision'] ?? 0)]);

$snapshotDef = $publish('WFLOOP snapshot ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Snapshot loop',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => ['a', 'b']]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'p1', 'type' => 'prompt', 'label' => 'Item', 'template' => 'Item {{step}} {{iterationIndex}}', 'nativeMode' => 'agent'],
                ['id' => 'clear', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => []]],
            ],
        ],
    ],
]);
$snapshotSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop snapshot ' . $suffix]);
$snapshotStart = $runs->start($snapshotSession, $startInput($snapshotSession, $snapshotDef, 'snapshot', 'snapshot-' . $suffix));
$snapshotFinished = $drainPrompts((string) ($snapshotStart['run']['id'] ?? ''));
$snapshotPrompts = 0;
foreach (($snapshotFinished['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['blockId'] ?? '') === 'p1' && ($blockRun['status'] ?? '') === 'succeeded') {
        $snapshotPrompts++;
    }
}
expect(($snapshotFinished['status'] ?? '') === 'completed' && $snapshotPrompts === 2, 'loop snapshot ignores later mutations of the source array');

$turnCapDef = $publish('WFLOOP turncap ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Turn cap',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'First', 'nativeMode' => 'agent'],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'Second', 'template' => 'Second', 'nativeMode' => 'agent'],
    ],
]);
$turnCapSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop turncap ' . $suffix]);
$turnCapStart = $runs->start($turnCapSession, $startInput($turnCapSession, $turnCapDef, 'turncap', 'turncap-' . $suffix));
$turnCapId = (string) ($turnCapStart['run']['id'] ?? '');
$pdo->prepare('UPDATE workflow_runs SET policy_json = :policy_json WHERE id = :id')->execute([
    'policy_json' => json_encode([
        'maxTransitions' => 16,
        'maxRunTransitions' => 2000,
        'maxGeneratedTurns' => 1,
        'maxLoopItems' => 200,
        'maxLoopDepth' => 8,
    ], JSON_UNESCAPED_SLASHES),
    'id' => $turnCapId,
]);
$turnCapAfter = $runs->completeFixturePrompt($turnCapId, 'first');
expect(($turnCapAfter['status'] ?? '') === 'paused_user' && ($turnCapAfter['cursor']['reason'] ?? '') === 'cap_turns', 'max turn cap pauses rather than skipping');
$turnCapJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($turnCapSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($turnCapJobs === 1, 'turn cap does not dispatch the next prompt');

$depthDef = $publish('WFLOOP depth ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Depth cap',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p0', 'type' => 'prompt', 'label' => 'Hold', 'template' => 'Hold before nested loops', 'nativeMode' => 'agent'],
        ['id' => 'setOuter', 'type' => 'set_variable', 'name' => 'outers', 'value' => ['literal' => ['A']]],
        [
            'id' => 'outer',
            'type' => 'for_each',
            'items' => ['var' => 'outers'],
            'itemVar' => 'outerItem',
            'blocks' => [
                ['id' => 'setInner', 'type' => 'set_variable', 'name' => 'inners', 'value' => ['literal' => ['x']]],
                [
                    'id' => 'inner',
                    'type' => 'for_each',
                    'items' => ['var' => 'inners'],
                    'itemVar' => 'innerItem',
                    'blocks' => [
                        ['id' => 'pInner', 'type' => 'prompt', 'label' => 'Inner', 'template' => 'Inner {{innerItem}}', 'nativeMode' => 'agent'],
                    ],
                ],
            ],
        ],
    ],
]);
$depthSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop depth ' . $suffix]);
$depthStart = $runs->start($depthSession, $startInput($depthSession, $depthDef, 'depth', 'depth-' . $suffix));
$depthId = (string) ($depthStart['run']['id'] ?? '');
$pdo->prepare('UPDATE workflow_runs SET policy_json = :policy_json WHERE id = :id')->execute([
    'policy_json' => json_encode([
        'maxTransitions' => 16,
        'maxRunTransitions' => 2000,
        'maxGeneratedTurns' => 200,
        'maxLoopItems' => 200,
        'maxLoopDepth' => 1,
    ], JSON_UNESCAPED_SLASHES),
    'id' => $depthId,
]);
$depthAfter = $runs->completeFixturePrompt($depthId, 'hold');
expect(($depthAfter['status'] ?? '') === 'paused_user' && ($depthAfter['cursor']['reason'] ?? '') === 'cap_depth', 'max depth cap pauses rather than skipping');
$depthJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($depthSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($depthJobs === 1, 'depth cap does not dispatch the nested prompt');

$countSucceededPrompts = static function (array $run): int {
    $count = 0;
    foreach (($run['blockRuns'] ?? []) as $blockRun) {
        if (is_array($blockRun) && ($blockRun['status'] ?? '') === 'succeeded' && in_array($blockRun['blockId'] ?? '', [
            'pPlan1', 'pPlan2', 'pPlan3', 'pImpl', 'pRev', 'pCommit', 'pBatch', 'pBatchCommit', 'pFinalReview', 'pFinalCommit', 'pPush',
        ], true)) {
            $count++;
        }
    }
    return $count;
};

$fixtureProgram = static function (bool $batchCommit) use ($itemsLiteral): array {
    $then = [
        ['id' => 'pBatch', 'type' => 'prompt', 'label' => 'Batch review', 'template' => 'Batch {{iterationIndex}}', 'nativeMode' => 'agent'],
    ];
    if ($batchCommit) {
        $then[] = ['id' => 'pBatchCommit', 'type' => 'prompt', 'label' => 'Batch commit', 'template' => 'Batch commit {{iterationIndex}}', 'nativeMode' => 'agent'];
    }
    return [
        'schemaVersion' => 1,
        'name' => $batchCommit ? 'Fixture 40' : 'Fixture 38',
        'inputs' => [],
        'blocks' => [
            ['id' => 'pPlan1', 'type' => 'prompt', 'label' => 'Plan', 'template' => 'Plan {{userPrompt}}', 'nativeMode' => 'agent'],
            ['id' => 'pPlan2', 'type' => 'prompt', 'label' => 'Expand', 'template' => 'Expand', 'nativeMode' => 'agent'],
            ['id' => 'pPlan3', 'type' => 'prompt', 'label' => 'Split', 'template' => 'Split', 'nativeMode' => 'agent'],
            ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => $itemsLiteral(10)]],
            [
                'id' => 'loop1',
                'type' => 'for_each',
                'items' => ['var' => 'subplans'],
                'itemVar' => 'step',
                'blocks' => [
                    ['id' => 'pImpl', 'type' => 'prompt', 'label' => 'Implement', 'template' => 'Implement {{step}}', 'nativeMode' => 'agent'],
                    ['id' => 'pRev', 'type' => 'prompt', 'label' => 'Review', 'template' => 'Review {{step}}', 'nativeMode' => 'agent'],
                    ['id' => 'pCommit', 'type' => 'prompt', 'label' => 'Commit', 'template' => 'Commit {{step}}', 'nativeMode' => 'agent'],
                    [
                        'id' => 'every4',
                        'type' => 'if',
                        'condition' => [
                            'op' => 'eq',
                            'left' => ['op' => 'mod', 'left' => ['var' => 'completedIterations'], 'right' => ['literal' => 4]],
                            'right' => ['literal' => 0],
                        ],
                        'then' => $then,
                    ],
                ],
            ],
            ['id' => 'pFinalReview', 'type' => 'prompt', 'label' => 'Final review', 'template' => 'Final review', 'nativeMode' => 'agent'],
            ['id' => 'pFinalCommit', 'type' => 'prompt', 'label' => 'Final commit', 'template' => 'Final commit', 'nativeMode' => 'agent'],
            ['id' => 'pPush', 'type' => 'prompt', 'label' => 'Push', 'template' => 'Push', 'nativeMode' => 'agent'],
        ],
    ];
};

$fixture38Def = $publish('WFLOOP fixture38 ' . $suffix, $fixtureProgram(false));
$fixture38Session = $sessions->create($workspaceId, $workerId, ['title' => 'Loop fixture38 ' . $suffix]);
$fixture38Start = $runs->start($fixture38Session, $startInput($fixture38Session, $fixture38Def, 'fixture 38', 'fix38-' . $suffix));
$fixture38Finished = $drainPrompts((string) ($fixture38Start['run']['id'] ?? ''));
$expected38 = 3 + (10 * 3) + 2 + 3;
expect(($fixture38Finished['status'] ?? '') === 'completed' && $countSucceededPrompts($fixture38Finished) === $expected38, 'documentation fixture without batch commits counts the planning, loop, every-4, and final prompts');

$fixture40Def = $publish('WFLOOP fixture40 ' . $suffix, $fixtureProgram(true));
$fixture40Session = $sessions->create($workspaceId, $workerId, ['title' => 'Loop fixture40 ' . $suffix]);
$fixture40Start = $runs->start($fixture40Session, $startInput($fixture40Session, $fixture40Def, 'fixture 40', 'fix40-' . $suffix));
$fixture40Finished = $drainPrompts((string) ($fixture40Start['run']['id'] ?? ''));
$expected40 = $expected38 + 2;
expect(($fixture40Finished['status'] ?? '') === 'completed' && $countSucceededPrompts($fixture40Finished) === $expected40, 'documentation fixture with a commit after each batch review counts the extra prompts');

$every4Decision = null;
foreach (($fixture38Finished['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['blockId'] ?? '') === 'every4' && ($blockRun['frame']['path'] ?? $blockRun['frame'] ?? '') !== '') {
        $frame = is_array($blockRun['frame'] ?? null) ? (string) ($blockRun['frame']['id'] ?? '') : (string) ($blockRun['frame'] ?? '');
        $output = is_array($blockRun['output'] ?? null) ? $blockRun['output'] : [];
        if (str_contains($frame, 'loop1.4') && ($output['decision'] ?? null) === true) {
            $every4Decision = true;
        }
    }
}
expect($every4Decision === true, 'every-4 if decision persists on the matching loop frames');

$iterDef = $publish('WFLOOP iter ' . $suffix, $loopProgram(2));
$iterSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop iter ' . $suffix]);
$iterStart = $runs->start($iterSession, $startInput($iterSession, $iterDef, 'iter', 'iter-' . $suffix));
expect(($iterStart['run']['progress']['iterationKnown'] ?? false) === true && (int) ($iterStart['run']['progress']['iteration'] ?? 0) === 1, 'run progress reports the current 1-based loop iteration');
$iterSequence = $iterStart['run']['progress']['sequence'] ?? [];
$iterPrompt = false;
foreach ($iterSequence as $item) {
    if (is_array($item) && ($item['type'] ?? '') === 'prompt' && (int) ($item['iteration'] ?? 0) === 1) {
        $iterPrompt = true;
    }
}
expect($iterPrompt, 'nested sequence lists the current loop prompt with its 1-based iteration');
$runs->cancel((string) ($iterStart['run']['id'] ?? ''), ['expectedRevision' => ($iterStart['run']['revision'] ?? 0)]);

$beforeDef = $publish('WFLOOP before ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Every-N before blocks',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => $itemsLiteral(4)]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                [
                    'id' => 'every4',
                    'type' => 'if',
                    'condition' => [
                        'op' => 'eq',
                        'left' => ['op' => 'mod', 'left' => ['var' => 'completedIterations'], 'right' => ['literal' => 4]],
                        'right' => ['literal' => 0],
                    ],
                    'then' => [
                        ['id' => 'pBatch', 'type' => 'prompt', 'label' => 'Batch review', 'template' => 'Batch {{iterationIndex}}', 'nativeMode' => 'agent'],
                    ],
                ],
                ['id' => 'pImpl', 'type' => 'prompt', 'label' => 'Implement', 'template' => 'Implement {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$beforeSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop before ' . $suffix]);
$beforeStart = $runs->start($beforeSession, $startInput($beforeSession, $beforeDef, 'before', 'before-' . $suffix));
$beforeFinished = $drainPrompts((string) ($beforeStart['run']['id'] ?? ''));
$beforeIndexes = $batchIndexes((string) $beforeSession['id']);
expect(!in_array(4, $beforeIndexes, true), 'every-4 placed before the successful blocks of an item does not fire at 4');

$approveDef = $publish('WFLOOP approve ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Approval in loop',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => ['a']]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'gate', 'type' => 'approval', 'label' => 'Gate', 'decisions' => ['approved', 'rejected']],
                ['id' => 'p1', 'type' => 'prompt', 'label' => 'After', 'template' => 'After {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$approveSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop approve ' . $suffix]);
$approveStart = $runs->start($approveSession, $startInput($approveSession, $approveDef, 'approve', 'approve-' . $suffix));
expect(($approveStart['run']['status'] ?? '') === 'waiting_interaction', 'approval inside a loop waits for the owner');
$approveJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($approveSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($approveJobs === 0, 'approval inside a loop does not dispatch the later prompt');
$approveAnswered = $runs->answer((string) ($approveStart['run']['id'] ?? ''), [
    'decision' => 'approved',
    'expectedRevision' => $approveStart['run']['revision'] ?? 0,
]);
$approveFinished = $drainPrompts((string) ($approveStart['run']['id'] ?? ''));
expect(($approveAnswered['status'] ?? '') !== 'failed' && ($approveFinished['status'] ?? '') === 'completed', 'approved loop gate continues to the child prompt');
expect((int) (($approveFinished['counts']['succeededTurns'] ?? -1)) === 1, 'approval inside a loop does not increment the agent turn count');

$discoverLoopDef = $publish('WFLOOP discoverloop ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Discover in loop',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => ['a']]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                [
                    'id' => 'dLoop',
                    'type' => 'discover_files',
                    'root' => 'primary',
                    'glob' => 'LoopRepo/plans/*.plan.md',
                    'sort' => 'numeric',
                    'saveAs' => 'found',
                    'minItems' => 1,
                ],
                ['id' => 'p1', 'type' => 'prompt', 'label' => 'Use found', 'template' => 'Use {{found}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$discoverLoopSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop discoverloop ' . $suffix]);
$discoverLoopStart = $runs->start($discoverLoopSession, $startInput($discoverLoopSession, $discoverLoopDef, 'discoverloop', 'dloop-' . $suffix));
$discoverLoopClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $discoverLoopSession['id'] && ($command['type'] ?? '') === 'workflow.discover') {
        $discoverLoopClaim = $command;
        break;
    }
}
expect(is_array($discoverLoopClaim), 'discovery inside a loop materializes when reached');
$discoverLoopAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'loop-dloop-' . $suffix,
    'commandId' => $discoverLoopClaim['id'] ?? '',
    'fencingGeneration' => $discoverLoopClaim['fencingGeneration'] ?? 0,
    'attempt' => $discoverLoopClaim['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['files' => $attachFile, 'count' => 1, 'frozen' => true],
    'receipt' => ['executed' => true],
]);
if (($discoverLoopAccepted['accepted'] ?? false) === true) {
    $runs->applyDiscoverResult((string) ($discoverLoopClaim['id'] ?? ''));
}
$discoverLoopFinished = $drainPrompts((string) ($discoverLoopStart['run']['id'] ?? ''));
expect(($discoverLoopFinished['status'] ?? '') === 'completed', 'discovery inside a loop can feed a later prompt');
expect((int) (($discoverLoopFinished['counts']['succeededTurns'] ?? -1)) === 1, 'discovery inside a loop does not increment the agent turn count');

$sliceDef = $publish('WFLOOP slice4 ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Slice four attach',
    'inputs' => [],
    'blocks' => [
        [
            'id' => 'd1',
            'type' => 'discover_files',
            'root' => 'primary',
            'glob' => 'LoopRepo/plans/*.plan.md',
            'sort' => 'numeric',
            'saveAs' => 'subplans',
            'minItems' => 4,
        ],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'subplans'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'pImpl', 'type' => 'prompt', 'label' => 'Implement', 'template' => 'Implement {{step.relativePath}}', 'nativeMode' => 'agent'],
                [
                    'id' => 'every4',
                    'type' => 'if',
                    'condition' => [
                        'op' => 'eq',
                        'left' => ['op' => 'mod', 'left' => ['var' => 'completedIterations'], 'right' => ['literal' => 4]],
                        'right' => ['literal' => 0],
                    ],
                    'then' => [
                        [
                            'id' => 'pBatch',
                            'type' => 'prompt',
                            'label' => 'Batch review',
                            'template' => 'Review last four',
                            'nativeMode' => 'agent',
                            'attachments' => [
                                ['op' => 'slice', 'array' => ['var' => 'subplans'], 'start' => ['op' => 'sub', 'left' => ['var' => 'iterationIndex'], 'right' => ['literal' => 4]], 'end' => ['var' => 'iterationIndex']],
                            ],
                        ],
                    ],
                ],
            ],
        ],
    ],
]);
$sliceSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop slice4 ' . $suffix]);
$sliceStart = $runs->start($sliceSession, $startInput($sliceSession, $sliceDef, 'slice4', 'slice4-' . $suffix));
$sliceClaim = null;
foreach ($queue->claim($workerId, (int) $worker['epoch'], 8) as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sliceSession['id'] && ($command['type'] ?? '') === 'workflow.discover') {
        $sliceClaim = $command;
        break;
    }
}
$sliceFiles = [];
for ($i = 1; $i <= 4; $i++) {
    $sliceFiles[] = [
        'rootId' => (string) ($sliceClaim['payload']['rootId'] ?? 'workspace'),
        'relativePath' => 'LoopRepo/plans/0' . $i . '-item.plan.md',
        'basename' => '0' . $i . '-item.plan.md',
        'contentHash' => 'sha256:' . str_repeat((string) $i, 64),
        'size' => 8,
        'numericIndex' => $i,
    ];
}
$sliceAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'loop-slice4-' . $suffix,
    'commandId' => $sliceClaim['id'] ?? '',
    'fencingGeneration' => $sliceClaim['fencingGeneration'] ?? 0,
    'attempt' => $sliceClaim['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => ['files' => $sliceFiles, 'count' => 4, 'frozen' => true],
    'receipt' => ['executed' => true],
]);
if (($sliceAccepted['accepted'] ?? false) === true) {
    $runs->applyDiscoverResult((string) ($sliceClaim['id'] ?? ''));
}
$sliceAfter = $drainPrompts((string) ($sliceStart['run']['id'] ?? ''));
expect(($sliceAfter['status'] ?? '') === 'paused_user' && ($sliceAfter['cursor']['reason'] ?? '') === 'attachment_unsupported', 'last-four slice resolves four refs and pauses because native transport attaches one file');
$sliceBatchJobs = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($sliceSession['id']) . " AND content LIKE 'Review last four%'")->fetchColumn();
expect($sliceBatchJobs === 0, 'unsupported multi-file last-N attachment does not dispatch a partial prompt');

$transDef = $publish('WFLOOP trans ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Transition cap',
    'inputs' => [],
    'blocks' => [
        ['id' => 'pHold', 'type' => 'prompt', 'label' => 'Hold', 'template' => 'Hold before assignments', 'nativeMode' => 'agent'],
        ['id' => 's1', 'type' => 'set_variable', 'name' => 'a', 'value' => ['literal' => 1]],
        ['id' => 's2', 'type' => 'set_variable', 'name' => 'b', 'value' => ['literal' => 2]],
        ['id' => 's3', 'type' => 'set_variable', 'name' => 'c', 'value' => ['literal' => 3]],
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'After', 'template' => 'After cap', 'nativeMode' => 'agent'],
    ],
]);
$transSession = $sessions->create($workspaceId, $workerId, ['title' => 'Loop trans ' . $suffix]);
$transStart = $runs->start($transSession, $startInput($transSession, $transDef, 'trans', 'trans-' . $suffix));
$transId = (string) ($transStart['run']['id'] ?? '');
$transTransitions = (int) (($transStart['run']['counts']['transitions'] ?? 0));
$pdo->prepare('UPDATE workflow_runs SET policy_json = :policy_json WHERE id = :id')->execute([
    'policy_json' => json_encode([
        'maxTransitions' => 16,
        'maxRunTransitions' => $transTransitions + 2,
        'maxGeneratedTurns' => 200,
        'maxLoopItems' => 200,
        'maxLoopDepth' => 8,
    ], JSON_UNESCAPED_SLASHES),
    'id' => $transId,
]);
$transAfter = $runs->completeFixturePrompt($transId, 'hold');
expect(($transAfter['status'] ?? '') === 'paused_user' && ($transAfter['cursor']['reason'] ?? '') === 'cap_transitions', 'max transition cap pauses rather than skipping');
$transJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($transSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($transJobs === 1, 'transition cap does not dispatch the later prompt');

$capResume = $runs->get((string) ($capStart['run']['id'] ?? '')) ?? [];
$capStill = $runs->resume((string) ($capResume['id'] ?? ''), ['expectedRevision' => $capResume['revision'] ?? 0]);
expect(($capStill['status'] ?? '') === 'paused_user' && ($capStill['cursor']['reason'] ?? '') === 'cap_items', 'resume without a cap adjustment hits the same item cap');
$capRaised = $runs->resume((string) ($capStill['id'] ?? ''), [
    'expectedRevision' => $capStill['revision'] ?? 0,
    'maxLoopItems' => 2,
]);
$capContinued = $drainPrompts((string) ($capRaised['id'] ?? ''));
expect(($capContinued['status'] ?? '') === 'completed', 'authorized item-cap adjustment lets the paused loop continue');
$capLower = false;
try {
    $runs->resume((string) ($turnCapId), ['expectedRevision' => ($runs->get($turnCapId)['revision'] ?? 0), 'maxGeneratedTurns' => 0]);
} catch (InvalidArgumentException $error) {
    $capLower = $error->getMessage() === 'invalid_cap';
} catch (RuntimeException $error) {
    $capLower = $error->getMessage() === 'conflict' || $error->getMessage() === 'invalid_cap';
}
expect($capLower, 'invalid cap adjustment is rejected');

$source = (string) file_get_contents($root . '/src/Workflow/WorkflowRunService.php');
expect(!str_contains($source, 'eval(') && !str_contains($source, 'proc_open') && !str_contains($source, 'session/prompt'), 'loop interpreter has no eval or native provider call');
expect(!str_contains($source, '=== 38') && !str_contains($source, '=== 40') && !str_contains($source, '== 38') && !str_contains($source, '== 40'), 'runtime does not hardcode the documentation fixture turn counts');

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'WFLOOP %'")->fetchAll();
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
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'WFLOOP %'")->fetchColumn() === 0, 'loop tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after loop tests');
