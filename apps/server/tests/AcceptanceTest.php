<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\InboxService;
use Agentator\Server\Interaction\InteractionService;
use Agentator\Server\Interaction\NotificationService;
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
    expect(false, 'acceptance tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
expect($migrator->currentVersion() === '20261227_0024_reliability_indexes', 'acceptance suite uses the attachments transcription schema');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Acceptance test worker', '0.0.0');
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
$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 SECOND) WHERE id = :id')->execute(['id' => $workerId]);

$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$inventory->publish($workerId, [[
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'AcceptRepo'), 0, 32),
    'relativePath' => 'AcceptRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$workflows = new WorkflowService($pdo, $changes);
$runs = new WorkflowRunService($pdo, $changes, $turns);
$interactions = new InteractionService($pdo, $changes);
$notifications = new NotificationService($pdo, $changes);
$inbox = new InboxService($pdo, $workers);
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

$claimFor = static function (string $sessionId) use (&$queue, $workerId, &$worker): ?array {
    for ($i = 0; $i < 20; $i++) {
        $claimed = $queue->claim($workerId, (int) $worker['epoch'], 1);
        if ($claimed === []) {
            continue;
        }
        $command = $claimed[0];
        if (($command['payload']['sessionId'] ?? '') === $sessionId) {
            return $command;
        }
    }
    return null;
};

$finish = static function (array $command, string $status, string $eventId, ?string $text = 'ok') use (&$queue, &$turns, &$runs, $workerId, &$worker): array {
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
    $accepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $event);
    if (($accepted['accepted'] ?? false) === true && ($accepted['duplicate'] ?? false) === false) {
        $turns->applyAcceptedEvent((string) $command['id'], $event);
        $runs->applyTurnResult((string) $command['id']);
    }
    return $accepted;
};

$serialBlocks = [];
for ($i = 1; $i <= 51; $i++) {
    $label = str_pad((string) $i, 2, '0', STR_PAD_LEFT);
    $serialBlocks[] = [
        'id' => 'p' . $label,
        'type' => 'prompt',
        'label' => 'Turn ' . $label,
        'template' => 'STEP26-' . $label . ' {{userPrompt}}',
        'nativeMode' => 'agent',
    ];
}
$longDef = $publish('ACC26 long ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Fifty one serial',
    'inputs' => [],
    'blocks' => $serialBlocks,
]);
$longSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance long ' . $suffix]);
$longStart = $runs->start($longSession, $startInput($longSession, $longDef, 'long run', 'acc-long-' . $suffix));
$longRunId = (string) ($longStart['run']['id'] ?? '');
$firstJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($longSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($firstJobs === 1, '51-turn run materializes only the first prompt');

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

$completed = 0;
$pendingInteraction = null;
for ($turn = 1; $turn <= 51; $turn++) {
    $workers->heartbeat($worker, [
        'start' => false,
        'version' => '0.0.0',
        'capabilities' => ['heartbeat', 'inventory', 'fixture'],
    ]);
    $claimed = $claimFor($longSession['id']);
    $expected = 'STEP26-' . str_pad((string) $turn, 2, '0', STR_PAD_LEFT);
    expect(is_array($claimed) && str_contains((string) ($claimed['payload']['text'] ?? ''), $expected), 'turn ' . $turn . ' is the next serial prompt');
    $jobsNow = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($longSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
    expect($jobsNow === $turn, 'turn ' . $turn . ' has no hidden extra workflow command');
    $second = $claimFor($longSession['id']);
    expect($second === null, 'turn ' . $turn . ' does not dispatch a second prompt in the same session');
    if ($turn === 3) {
        $requested = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
            'eventId' => 'acc-ask-' . $suffix,
            'commandId' => $claimed['id'],
            'fencingGeneration' => $claimed['fencingGeneration'],
            'attempt' => $claimed['attempt'],
            'status' => 'interaction_requested',
            'kind' => 'question',
            'nativeRequestId' => 'acc-ask-1',
            'nativeSessionId' => 'native-acc-' . $suffix,
            'method' => '_x.ai/ask_user_question',
            'schema' => $questionSchema,
        ]);
        expect(($requested['accepted'] ?? false) === true, 'third turn persists the required user response before answering');
        $queue->renew($workerId, (string) $claimed['id'], (int) $claimed['fencingGeneration']);
        $pending = $interactions->list(['sessionId' => $longSession['id'], 'state' => 'pending']);
        $pendingInteraction = $pending['items'][0] ?? null;
        expect(is_array($pendingInteraction), 'third-turn interaction stays pending');
        $waitingSession = $sessions->get($longSession['id']) ?? [];
        expect(($waitingSession['state'] ?? '') === 'awaiting_answer', 'session projection is awaiting_answer during the third-turn wait');
        $waitingRun = $runs->get($longRunId) ?? [];
        expect(($waitingRun['status'] ?? '') === 'waiting_interaction', 'run projection is waiting_interaction during the third-turn wait');
        $waitingQueue = $turns->queue($longSession['id']);
        expect(($waitingQueue['active']['status'] ?? '') === 'waiting_interaction', 'turn projection is waiting_interaction during the third-turn wait');
        $inboxItems = $inbox->list(['limit' => 100]);
        $inboxHit = false;
        foreach ($inboxItems['items'] as $item) {
            if (($item['sessionId'] ?? '') === $longSession['id'] && ($item['kind'] ?? '') === 'question') {
                $inboxHit = true;
            }
        }
        expect($inboxHit, 'inbox lists the pending third-turn question');
        $noteCount = (int) $pdo->query("SELECT COUNT(*) FROM notifications WHERE session_id = " . $pdo->quote($longSession['id']) . " AND interaction_id IS NOT NULL")->fetchColumn();
        expect($noteCount >= 1, 'notification record exists for the blocked interaction');
        $restarted = Database::connect($config);
        $restartInteractions = new InteractionService($restarted, new ChangeLog($restarted));
        $afterRestart = $restartInteractions->list(['sessionId' => $longSession['id'], 'state' => 'pending']);
        expect(count($afterRestart['items']) === 1, 'PHP reconnect retains the pending third-turn interaction');
        $app = new App($config, $root . '/migrations');
        $authSessions = new AuthSessionService($pdo, $config);
        $browser = $authSessions->create('Acceptance HTTP', 'test', '127.0.0.1');
        $origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
        $authSessions->revokeId((string) ($browser['session']['id'] ?? ''));
        $expired = $app->handle('GET', '/api/v1/interactions', [
            'Cookie' => Cookies::NAME . '=' . $browser['token'],
            'Origin' => $origin,
        ], null, ['REQUEST_URI' => '/api/v1/interactions?sessionId=' . $longSession['id']]);
        expect($expired->status === 401, 'expired owner auth cannot read the waiting interaction');
        $stillPending = $interactions->get((string) $pendingInteraction['id']);
        expect(($stillPending['state'] ?? '') === 'pending', 'auth expiry does not cancel the third-turn wait');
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
        $pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
        $queue->renew($workerId, (string) $claimed['id'], (int) $claimed['fencingGeneration']);
        $browser = $authSessions->create('Acceptance HTTP 2', 'test', '127.0.0.1');
        $answerHttp = $app->handle('POST', '/api/v1/interactions/' . $pendingInteraction['id'] . '/answer', [
            'Cookie' => Cookies::NAME . '=' . $browser['token'],
            'Origin' => $origin,
            'Content-Type' => 'application/json',
            Csrf::HEADER => $browser['csrf'],
            'Idempotency-Key' => 'acc-answer-' . $suffix,
        ], json_encode([
            'expectedRevision' => $pendingInteraction['revision'],
            'nativeRequestId' => 'acc-ask-1',
            'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
        ], JSON_UNESCAPED_SLASHES));
        expect($answerHttp->status === 200 && ($answerHttp->payload['data']['state'] ?? '') === 'answered', 'later API answer accepts the same third-turn request');
        $duplicate = $interactions->answer((string) $pendingInteraction['id'], [
            'expectedRevision' => (int) ($answerHttp->payload['data']['revision'] ?? 0),
            'nativeRequestId' => 'acc-ask-1',
            'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['yes']]],
        ]);
        expect(($duplicate['state'] ?? '') === 'answered', 'duplicate identical answer returns the existing receipt');
        $conflict = false;
        try {
            $interactions->answer((string) $pendingInteraction['id'], [
                'expectedRevision' => (int) ($duplicate['revision'] ?? 0),
                'nativeRequestId' => 'acc-ask-1',
                'answers' => [['questionId' => 'wait_note', 'selectedOptionIds' => ['no']]],
            ]);
        } catch (RuntimeException $error) {
            $conflict = $error->getMessage() === 'conflict';
        }
        expect($conflict, 'conflicting later answer is rejected');
        $sessionCatchup = $app->handle('GET', '/api/v1/sessions/' . $longSession['id'], [
            'Cookie' => Cookies::NAME . '=' . $browser['token'],
            'Origin' => $origin,
        ], null, ['REQUEST_URI' => '/api/v1/sessions/' . $longSession['id']]);
        expect($sessionCatchup->status === 200, 'session GET catches up after re-login');
        $changesCatchup = $app->handle('GET', '/api/v1/changes', [
            'Cookie' => Cookies::NAME . '=' . $browser['token'],
            'Origin' => $origin,
        ], null, ['REQUEST_URI' => '/api/v1/changes?after=0']);
        expect($changesCatchup->status === 200, 'change cursor catches up after re-login');
        $ack = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
            'eventId' => 'acc-ack-' . $suffix,
            'commandId' => $claimed['id'],
            'fencingGeneration' => $claimed['fencingGeneration'],
            'attempt' => $claimed['attempt'],
            'status' => 'interaction_acknowledged',
            'nativeRequestId' => 'acc-ask-1',
            'nativeSessionId' => 'native-acc-' . $suffix,
        ]);
        expect(($ack['accepted'] ?? false) === true, 'accepted third-turn answer can be acknowledged');
    }
    $stale = $queue->acceptEvent($workerId, (int) $worker['epoch'], [
        'eventId' => 'acc-stale-' . $turn . '-' . $suffix,
        'commandId' => $claimed['id'],
        'fencingGeneration' => ((int) $claimed['fencingGeneration']) - 1,
        'attempt' => $claimed['attempt'],
        'status' => 'succeeded',
        'result' => ['text' => 'stale', 'terminal' => 'succeeded'],
        'receipt' => ['executed' => true],
    ]);
    expect(($stale['accepted'] ?? false) === false, 'stale fence cannot finish turn ' . $turn);
    $finish($claimed, 'succeeded', 'acc-ok-' . $turn . '-' . $suffix, 'done-' . $turn);
    $completed++;
    if ($turn === 10) {
        $pdo = Database::connect($config);
        $changes = new ChangeLog($pdo);
        $queue = new CommandQueue($pdo, $changes);
        $turns = new TurnService($pdo, $changes);
        $runs = new WorkflowRunService($pdo, $changes, $turns);
        $interactions = new InteractionService($pdo, $changes);
        $inbox = new InboxService($pdo, $workers);
        $worker = $workers->authenticate([
            'X-Worker-Id' => $enrolled['installationId'],
            'Authorization' => 'Bearer ' . $enrolled['secret'],
            'X-Worker-Version' => '0.0.0',
        ]) ?? $worker;
        $stillRunning = $runs->get($longRunId) ?? [];
        expect(in_array((string) ($stillRunning['status'] ?? ''), ['running', 'queued'], true), 'PHP reconnect during the long run retains the active workflow');
    }
}
$done = $runs->get($longRunId) ?? [];
expect(($done['status'] ?? '') === 'completed', '51 serial fixture turns complete the run');
expect($completed === 51, 'exactly 51 serial turns were executed');
$promptCount = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($longSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($promptCount === 51, 'completed long run has exactly 51 workflow commands');
$nativeTurns = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($longSession['id']) . " AND type = 'session.turn'")->fetchColumn();
expect($nativeTurns === 0, 'long run does not enqueue a hidden native turn');
$workflowMessages = $pdo->prepare("SELECT content FROM messages WHERE session_id = :session_id AND origin = 'workflow' ORDER BY sequence ASC");
$workflowMessages->execute(['session_id' => $longSession['id']]);
$ordered = [];
foreach ($workflowMessages->fetchAll() as $row) {
    if (is_array($row) && preg_match('/STEP26-(\d+)/', (string) $row['content'], $match) === 1) {
        $ordered[] = (int) $match[1];
    }
}
expect($ordered === range(1, 51), 'workflow messages stay in exact serial order');
$assistantCount = (int) $pdo->query("SELECT COUNT(*) FROM messages WHERE session_id = " . $pdo->quote($longSession['id']) . " AND role = 'assistant'")->fetchColumn();
expect($assistantCount === 51, 'each serial turn produced one assistant message');
$answerCount = (int) $pdo->query("SELECT COUNT(*) FROM interactions WHERE session_id = " . $pdo->quote($longSession['id']))->fetchColumn();
expect($answerCount === 1, 'the long run stored exactly one interaction');
$completionNotes = (int) $pdo->query("SELECT COUNT(*) FROM notifications WHERE session_id = " . $pdo->quote($longSession['id']))->fetchColumn();
expect($completionNotes >= 1, 'terminal outcome writes a notification record');
$completionInbox = false;
foreach ($inbox->list(['limit' => 100])['items'] as $item) {
    if (($item['sessionId'] ?? '') === $longSession['id'] && ($item['kind'] ?? '') === 'completion') {
        $completionInbox = true;
    }
}
expect($completionInbox, 'inbox lists the completed long-run session');
$openInteractions = (int) $pdo->query("SELECT COUNT(*) FROM interactions WHERE session_id = " . $pdo->quote($longSession['id']) . " AND state IN ('pending', 'answered', 'delivering')")->fetchColumn();
expect($openInteractions === 0, 'completed long run has no pending interaction');
$openCommands = (int) $pdo->query("SELECT COUNT(*) FROM commands c INNER JOIN turns t ON t.id = c.turn_id WHERE t.session_id = " . $pdo->quote($longSession['id']) . " AND c.status IN ('queued', 'claimed', 'running', 'recovering')")->fetchColumn();
expect($openCommands === 0, 'completed long run has no pending command');
$listed = $turns->messages($longSession['id'], ['limit' => 100]);
expect(count($listed['items']) >= 51, 'message pagination can read the long transcript');

$followSession = $sessions->get($longSession['id']) ?? $longSession;
$turns->send($followSession, [
    'text' => 'manual after long run',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'acc-follow-' . $suffix,
    'expectedSessionRevision' => $followSession['revision'],
]);
$followClaim = $claimFor($longSession['id']);
expect(is_array($followClaim) && ($followClaim['type'] ?? '') === 'session.turn', 'manual follow-up is claimable after the workflow completes');
$finish($followClaim, 'succeeded', 'acc-follow-ok-' . $suffix, 'manual after long run');

$holdDef = $publish('ACC26 hold ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Hold then next',
    'inputs' => [],
    'blocks' => [
        ['id' => 'h1', 'type' => 'prompt', 'label' => 'Hold', 'template' => 'Hold {{userPrompt}}', 'nativeMode' => 'agent'],
        ['id' => 'h2', 'type' => 'prompt', 'label' => 'Next', 'template' => 'Next {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$holdSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance hold ' . $suffix]);
$runs->start($holdSession, $startInput($holdSession, $holdDef, 'hold', 'acc-hold-' . $suffix));
$holdFresh = $sessions->get($holdSession['id']) ?? $holdSession;
$turns->send($holdFresh, [
    'text' => 'queued behind workflow',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'acc-behind-' . $suffix,
    'expectedSessionRevision' => $holdFresh['revision'],
]);
$holdQueue = $turns->queue($holdSession['id']);
expect(count($holdQueue['pending'] ?? []) >= 1, 'manual follow-up stays queued behind the workflow');
$holdClaim = $claimFor($holdSession['id']);
expect(is_array($holdClaim) && ($holdClaim['type'] ?? '') === 'workflow.prompt', 'workflow prompt is claimed before the queued manual follow-up');
$manualEarly = $claimFor($holdSession['id']);
expect($manualEarly === null, 'queued manual follow-up is not claimed while the workflow turn is active');
$finish($holdClaim, 'succeeded', 'acc-hold-1-' . $suffix, 'held');
$holdSecond = $claimFor($holdSession['id']);
expect(is_array($holdSecond) && ($holdSecond['type'] ?? '') === 'workflow.prompt', 'second workflow prompt stays ahead of the manual follow-up');
$finish($holdSecond, 'succeeded', 'acc-hold-2-' . $suffix, 'next');
$manualAfter = $claimFor($holdSession['id']);
expect(is_array($manualAfter) && ($manualAfter['type'] ?? '') === 'session.turn', 'manual follow-up runs after the workflow segment');
$finish($manualAfter, 'succeeded', 'acc-behind-ok-' . $suffix, 'queued behind workflow');

$raceDef = $publish('ACC26 race ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Loop race',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'items', 'value' => ['literal' => ['a', 'b']]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'items'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'pLoop', 'type' => 'prompt', 'label' => 'Loop', 'template' => 'Loop {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$raceSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance race ' . $suffix]);
$raceStart = $runs->start($raceSession, $startInput($raceSession, $raceDef, 'race', 'acc-race-' . $suffix));
$raceRunId = (string) ($raceStart['run']['id'] ?? '');
for ($i = 0; $i < 20; $i++) {
    $runs->tick($raceRunId);
    $runs->tickDue();
}
$raceJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($raceSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($raceJobs === 1, 'repeated scheduler ticks commit one loop advancement');
$raceClaim = $claimFor($raceSession['id']);
$finish($raceClaim, 'succeeded', 'acc-race-1-' . $suffix, 'a');
for ($i = 0; $i < 20; $i++) {
    $runs->tick($raceRunId);
    $runs->tickDue();
}
$raceJobsAfter = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($raceSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($raceJobsAfter === 2, 'later repeated ticks materialize only the next loop prompt');
$raceSecond = $claimFor($raceSession['id']);
$finish($raceSecond, 'succeeded', 'acc-race-2-' . $suffix, 'b');
expect((($runs->get($raceRunId) ?? [])['status'] ?? '') === 'completed', 'loop race run completes without extra turns');

$capSessions = [];
for ($i = 1; $i <= 3; $i++) {
    $capSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance cap ' . $i . ' ' . $suffix]);
    $fresh = $sessions->get($capSession['id']) ?? $capSession;
    $turns->send($fresh, [
        'text' => 'cap session ' . $i,
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => 'acc-cap-' . $i . '-' . $suffix,
        'expectedSessionRevision' => $fresh['revision'],
    ]);
    $capSessions[] = $capSession['id'];
}
$claimedCap = [];
foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
    $sessionId = (string) ($command['payload']['sessionId'] ?? '');
    if (in_array($sessionId, $capSessions, true)) {
        $claimedCap[] = $command;
    }
}
expect(count($claimedCap) === 2, 'concurrency cap of 2 claims only two ready sessions');
$queuedCap = 0;
foreach ($capSessions as $sessionId) {
    $status = (string) $pdo->query("SELECT status FROM commands WHERE session_id = " . $pdo->quote($sessionId) . " AND type = 'session.turn' LIMIT 1")->fetchColumn();
    if ($status === 'queued') {
        $queuedCap++;
    }
}
expect($queuedCap === 1, 'the third ready session stays queued under the cap');
foreach ($claimedCap as $index => $command) {
    $finish($command, 'succeeded', 'acc-cap-ok-' . $index . '-' . $suffix, 'cap');
}
$workers->heartbeat($worker, [
    'start' => false,
    'version' => '0.0.0',
    'capabilities' => ['heartbeat', 'inventory', 'fixture'],
]);
$thirdClaimed = $queue->claim($workerId, (int) $worker['epoch'], 1);
$thirdCap = $thirdClaimed[0] ?? null;
expect(is_array($thirdCap) && in_array((string) ($thirdCap['payload']['sessionId'] ?? ''), $capSessions, true), 'the freed slot claims the remaining capped session');
expect(is_array($thirdCap), 'the queued third session becomes claimable after a slot frees');
if (is_array($thirdCap)) {
    $finish($thirdCap, 'succeeded', 'acc-cap-third-' . $suffix, 'cap third');
}

$itemsLiteral = static function (int $count): array {
    $items = [];
    for ($i = 1; $i <= $count; $i++) {
        $items[] = 'item-' . $i;
    }
    return $items;
};
$loopProgram = [
    'schemaVersion' => 1,
    'name' => 'A14 reverify',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'subplans', 'value' => ['literal' => $itemsLiteral(10)]],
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
    ],
];
$a14Def = $publish('ACC26 a14 ' . $suffix, $loopProgram);
$a14Session = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance A14 ' . $suffix]);
$a14Start = $runs->start($a14Session, $startInput($a14Session, $a14Def, 'a14', 'acc-a14-' . $suffix));
$a14RunId = (string) ($a14Start['run']['id'] ?? '');
$a14Seen = [];
for ($i = 0; $i < 80; $i++) {
    $run = $runs->get($a14RunId) ?? [];
    if (in_array((string) ($run['status'] ?? ''), ['completed', 'failed', 'cancelled', 'paused_user'], true)) {
        break;
    }
    if (($run['cursor']['waiting']['kind'] ?? '') !== 'prompt') {
        $runs->tick($a14RunId);
        continue;
    }
    $text = '';
    foreach (($run['blockRuns'] ?? []) as $blockRun) {
        if (is_array($blockRun) && ($blockRun['status'] ?? '') === 'waiting') {
            $output = is_array($blockRun['output'] ?? null) ? $blockRun['output'] : [];
            $text = is_string($output['text'] ?? null) ? $output['text'] : '';
        }
    }
    $a14Seen[] = $text;
    $runs->completeFixturePrompt($a14RunId, 'ok');
}
$a14Done = $runs->get($a14RunId) ?? [];
$loopTurns = 0;
$batchTurns = 0;
foreach (($a14Done['blockRuns'] ?? []) as $blockRun) {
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
expect(($a14Done['status'] ?? '') === 'completed', 'A14 N=10 re-verify completes');
expect($loopTurns === 30, 'A14 N=10 re-verify executes 30 loop turns');
expect($batchTurns === 2, 'A14 every-4 checks fire at 4 and 8');
expect(count($a14Seen) === 32, 'A14 re-verify has no hidden extra turns');
$a14Messages = $pdo->prepare("SELECT content FROM messages WHERE session_id = :session_id AND origin = 'workflow' ORDER BY sequence ASC");
$a14Messages->execute(['session_id' => $a14Session['id']]);
$a14Ordered = [];
$a14Batches = [];
foreach ($a14Messages->fetchAll() as $row) {
    $text = is_array($row) ? (string) ($row['content'] ?? '') : '';
    $a14Ordered[] = $text;
    if (preg_match('/Batch (\d+)/', $text, $match) === 1) {
        $a14Batches[] = (int) $match[1];
    }
}
expect(count($a14Ordered) === 32, 'A14 re-verify stores 32 ordered workflow messages');
expect($a14Batches === [4, 8], 'A14 every-4 checks appear as separate messages at 4 and 8');
expect(str_contains($a14Ordered[0] ?? '', 'Implement item-1 1'), 'A14 first loop message is the first implement prompt');
$a14Skipped = 0;
foreach (($a14Done['blockRuns'] ?? []) as $blockRun) {
    if (is_array($blockRun) && ($blockRun['status'] ?? '') === 'skipped') {
        $a14Skipped++;
    }
}
expect($a14Skipped >= 1, 'A14 skipped branches stay visible on the completed run');

$emptyDef = $publish('ACC26 empty ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Empty loop',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'items', 'value' => ['literal' => []]],
        [
            'id' => 'loop1',
            'type' => 'for_each',
            'items' => ['var' => 'items'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'pEmpty', 'type' => 'prompt', 'label' => 'Empty', 'template' => 'Empty {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$emptySession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance empty ' . $suffix]);
$emptyStart = $runs->start($emptySession, $startInput($emptySession, $emptyDef, 'empty', 'acc-empty-' . $suffix));
expect(($emptyStart['run']['status'] ?? '') === 'completed', 'A15 N=0 empty list skips the loop body');

$nestedDef = $publish('ACC26 nested ' . $suffix, [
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
                    'blocks' => [
                        ['id' => 'pNest', 'type' => 'prompt', 'label' => 'Nested', 'template' => 'Nested {{outerItem}} {{innerItem}}', 'nativeMode' => 'agent'],
                    ],
                ],
            ],
        ],
    ],
]);
$nestedSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance nested ' . $suffix]);
$nestedStart = $runs->start($nestedSession, $startInput($nestedSession, $nestedDef, 'nested', 'acc-nested-' . $suffix));
$nestedRunId = (string) ($nestedStart['run']['id'] ?? '');
$nestedSeen = [];
for ($i = 0; $i < 20; $i++) {
    $run = $runs->get($nestedRunId) ?? [];
    if (in_array((string) ($run['status'] ?? ''), ['completed', 'failed', 'cancelled'], true)) {
        break;
    }
    if (($run['cursor']['waiting']['kind'] ?? '') !== 'prompt') {
        $runs->tick($nestedRunId);
        continue;
    }
    $nestedSeen[] = (string) (($run['cursor']['waiting']['executionKey'] ?? ''));
    $runs->completeFixturePrompt($nestedRunId, 'ok');
}
expect((($runs->get($nestedRunId) ?? [])['status'] ?? '') === 'completed', 'A15 nested loops complete');
expect(count($nestedSeen) === 4, 'A15 nested loops execute four ordered prompts');

$missingDef = $publish('ACC26 missing ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Missing items',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setItems', 'type' => 'set_variable', 'name' => 'items', 'value' => ['literal' => ['a']]],
        [
            'id' => 'loopMissing',
            'type' => 'for_each',
            'items' => ['var' => 'items'],
            'itemVar' => 'step',
            'blocks' => [
                ['id' => 'pMissing', 'type' => 'prompt', 'label' => 'Missing', 'template' => 'Missing {{step}}', 'nativeMode' => 'agent'],
            ],
        ],
    ],
]);
$pdo->prepare('UPDATE workflow_versions SET program_json = :program_json WHERE definition_id = :id AND version = :version')->execute([
    'program_json' => json_encode([
        'schemaVersion' => 1,
        'name' => 'Missing items',
        'inputs' => [],
        'blocks' => [
            [
                'id' => 'loopMissing',
                'type' => 'for_each',
                'items' => ['var' => 'absentItems'],
                'itemVar' => 'step',
                'blocks' => [
                    ['id' => 'pMissing', 'type' => 'prompt', 'label' => 'Missing', 'template' => 'Missing {{step}}', 'nativeMode' => 'agent'],
                ],
            ],
        ],
    ], JSON_UNESCAPED_SLASHES),
    'id' => $missingDef['id'],
    'version' => $missingDef['currentVersion'],
]);
$missingSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance missing ' . $suffix]);
$missingStart = $runs->start($missingSession, $startInput($missingSession, $missingDef, 'missing', 'acc-missing-' . $suffix));
expect(($missingStart['run']['status'] ?? '') === 'paused_user', 'A15 missing items pause the visible queue');
$missingJobs = (int) $pdo->query("SELECT COUNT(*) FROM commands WHERE session_id = " . $pdo->quote($missingSession['id']) . " AND type = 'workflow.prompt'")->fetchColumn();
expect($missingJobs === 0, 'A15 missing items dispatch no prompt');
$missingFresh = $sessions->get($missingSession['id']) ?? $missingSession;
expect(($missingFresh['state'] ?? '') === 'paused', 'A15 missing items leave the session paused');
$missingInbox = false;
foreach ($inbox->list(['limit' => 100])['items'] as $item) {
    if (($item['sessionId'] ?? '') === $missingSession['id'] && ($item['kind'] ?? '') === 'blocked') {
        $missingInbox = true;
    }
}
expect($missingInbox, 'inbox lists the paused missing-items session as blocked');

$branchDef = $publish('ACC26 branch ' . $suffix, [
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
$branchSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance branch ' . $suffix]);
$branchStart = $runs->start($branchSession, $startInput($branchSession, $branchDef, 'branch', 'acc-branch-' . $suffix));
$branchClaim = $claimFor($branchSession['id']);
expect(is_array($branchClaim) && str_contains((string) ($branchClaim['payload']['text'] ?? ''), 'Else branch'), 'A15 condition dispatches only the taken branch');
$finish($branchClaim, 'succeeded', 'acc-branch-ok-' . $suffix, 'else');
$branchDone = $runs->get((string) ($branchStart['run']['id'] ?? '')) ?? [];
$thenStatus = '';
$elseStatus = '';
foreach (($branchDone['blockRuns'] ?? []) as $blockRun) {
    if (!is_array($blockRun)) {
        continue;
    }
    if (($blockRun['blockId'] ?? '') === 'pThen') {
        $thenStatus = (string) ($blockRun['status'] ?? '');
    }
    if (($blockRun['blockId'] ?? '') === 'pElse') {
        $elseStatus = (string) ($blockRun['status'] ?? '');
    }
}
expect(($branchDone['status'] ?? '') === 'completed' && $thenStatus === 'skipped' && $elseStatus === 'succeeded', 'A15 skipped then-branch stays visible and is not sent');

$invalidDef = $publish('ACC26 invalid ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Invalid materialization',
    'inputs' => [],
    'blocks' => [
        ['id' => 'setN', 'type' => 'set_variable', 'name' => 'n', 'value' => ['literal' => 1]],
        ['id' => 'setFlag', 'type' => 'set_variable', 'name' => 'flag', 'value' => ['op' => 'and', 'args' => [['var' => 'n'], ['literal' => true]]]],
    ],
]);
$invalidSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance invalid ' . $suffix]);
$invalidStart = $runs->start($invalidSession, $startInput($invalidSession, $invalidDef, 'invalid', 'acc-invalid-' . $suffix));
expect(($invalidStart['run']['status'] ?? '') === 'paused_user' && ($invalidStart['run']['cursor']['reason'] ?? '') === 'invalid_expression', 'A15 invalid materialization pauses the visible queue');

$pinDef = $publish('ACC26 pin ' . $suffix, [
    'schemaVersion' => 1,
    'name' => 'Pinned version',
    'inputs' => [],
    'blocks' => [
        ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Version one {{userPrompt}}', 'nativeMode' => 'agent'],
        ['id' => 'p2', 'type' => 'prompt', 'label' => 'Second', 'template' => 'Still one {{userPrompt}}', 'nativeMode' => 'agent'],
    ],
]);
$pinSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance pin ' . $suffix]);
$pinStart = $runs->start($pinSession, $startInput($pinSession, $pinDef, 'pin', 'acc-pin-' . $suffix));
$pinRunId = (string) ($pinStart['run']['id'] ?? '');
$updated = $workflows->patch($pinDef['id'], [
    'expectedRevision' => $pinDef['revision'],
    'publish' => true,
    'draft' => [
        'schemaVersion' => 1,
        'name' => 'Pinned version',
        'inputs' => [],
        'blocks' => [
            ['id' => 'p1', 'type' => 'prompt', 'label' => 'First', 'template' => 'Version two {{userPrompt}}', 'nativeMode' => 'agent'],
        ],
    ],
]);
$pinRun = $runs->get($pinRunId) ?? [];
expect((int) ($pinRun['version'] ?? 0) === 1, 'A16 existing run stays on the pinned version');
$pinClaim = $claimFor($pinSession['id']);
expect(is_array($pinClaim) && str_contains((string) ($pinClaim['payload']['text'] ?? ''), 'Version one'), 'A16 in-progress run still uses version one text');
$finish($pinClaim, 'succeeded', 'acc-pin-1-' . $suffix, 'one');
$pinSecond = $claimFor($pinSession['id']);
$finish($pinSecond, 'succeeded', 'acc-pin-2-' . $suffix, 'two');
$newSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance pin new ' . $suffix]);
$newStart = $runs->start($newSession, $startInput($newSession, $updated, 'pin new', 'acc-pin-new-' . $suffix));
expect((int) (($newStart['run']['version'] ?? 0)) === 2, 'A16 new invocation selects the published version');
$newClaim = $claimFor($newSession['id']);
expect(is_array($newClaim) && str_contains((string) ($newClaim['payload']['text'] ?? ''), 'Version two'), 'A16 new run uses version two text');
$finish($newClaim, 'succeeded', 'acc-pin-new-ok-' . $suffix, 'new');

$staleSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance stale ' . $suffix]);
$staleFresh = $sessions->get($staleSession['id']) ?? $staleSession;
$turns->send($staleFresh, [
    'text' => 'stale permission',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'acc-stale-' . $suffix,
    'expectedSessionRevision' => $staleFresh['revision'],
]);
$staleClaim = $claimFor($staleSession['id']);
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'acc-perm-' . $suffix,
    'commandId' => $staleClaim['id'],
    'fencingGeneration' => $staleClaim['fencingGeneration'],
    'attempt' => $staleClaim['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'permission',
    'nativeRequestId' => 'acc-perm-1',
    'nativeSessionId' => 'native-perm-' . $suffix,
    'method' => 'session/request_permission',
    'schema' => [
        'options' => [
            ['optionId' => 'allow-once', 'kind' => 'allow_once', 'name' => 'Allow once'],
            ['optionId' => 'reject-once', 'kind' => 'reject_once', 'name' => 'Reject'],
        ],
    ],
]);
$permPending = $interactions->list(['sessionId' => $staleSession['id'], 'state' => 'pending']);
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'acc-perm-stale-' . $suffix,
    'commandId' => $staleClaim['id'],
    'fencingGeneration' => $staleClaim['fencingGeneration'],
    'attempt' => $staleClaim['attempt'],
    'status' => 'interaction_stale',
    'nativeRequestId' => 'acc-perm-1',
    'nativeSessionId' => 'native-perm-' . $suffix,
]);
$stalePerm = $interactions->get((string) ($permPending['items'][0]['id'] ?? ''));
expect(($stalePerm['state'] ?? '') === 'stale', 'stale permission request is marked stale');
$staleAnswer = false;
try {
    $interactions->answer((string) ($permPending['items'][0]['id'] ?? ''), [
        'expectedRevision' => (int) ($permPending['items'][0]['revision'] ?? 0),
        'nativeRequestId' => 'acc-perm-1',
        'optionId' => 'allow-once',
    ]);
} catch (RuntimeException $error) {
    $staleAnswer = in_array($error->getMessage(), ['conflict', 'stale'], true);
} catch (InvalidArgumentException $error) {
    $staleAnswer = true;
}
expect($staleAnswer, 'a stale permission cannot receive a new approval');

$gitSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance git ' . $suffix]);
$gitFresh = $sessions->get($gitSession['id']) ?? $gitSession;
$turns->send($gitFresh, [
    'text' => 'git receipt',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'acc-git-' . $suffix,
    'expectedSessionRevision' => $gitFresh['revision'],
]);
$gitClaim = $claimFor($gitSession['id']);
$gitSummary = [
    'repos' => [[
        'identity' => 'accept-git',
        'baselineHead' => 'aaa',
        'resultingHead' => 'bbb',
        'outcome' => 'changed',
        'success' => true,
        'pushed' => false,
    ]],
];
$gitEvent = [
    'eventId' => 'acc-git-ok-' . $suffix,
    'commandId' => $gitClaim['id'],
    'fencingGeneration' => $gitClaim['fencingGeneration'],
    'attempt' => $gitClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'committed', 'terminal' => 'succeeded', 'gitSummary' => $gitSummary],
    'receipt' => ['executed' => true, 'gitSummary' => $gitSummary],
];
$gitAccepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $gitEvent);
if (($gitAccepted['accepted'] ?? false) === true && ($gitAccepted['duplicate'] ?? false) === false) {
    $turns->applyAcceptedEvent((string) $gitClaim['id'], $gitEvent);
}
$gitReplay = $queue->acceptEvent($workerId, (int) $worker['epoch'], $gitEvent);
expect(($gitReplay['duplicate'] ?? false) === true, 'replayed Git receipt is accepted as a duplicate');
$receiptRows = (int) $pdo->query("SELECT COUNT(*) FROM execution_receipts WHERE command_id = " . $pdo->quote((string) $gitClaim['id']))->fetchColumn();
expect($receiptRows === 1, 'Git receipt replay stores one execution receipt');

$fenceSession = $sessions->create($workspaceId, $workerId, ['title' => 'Acceptance fence ' . $suffix]);
$fenceFresh = $sessions->get($fenceSession['id']) ?? $fenceSession;
$turns->send($fenceFresh, [
    'text' => 'fence',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'acc-fence-' . $suffix,
    'expectedSessionRevision' => $fenceFresh['revision'],
]);
$fenceClaim = $claimFor($fenceSession['id']);
$oldEpoch = (int) $worker['epoch'];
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
expect((int) $worker['epoch'] === $oldEpoch + 1, 'a second worker start bumps the epoch');
$staleEpoch = $queue->acceptEvent($workerId, $oldEpoch, [
    'eventId' => 'acc-fence-stale-' . $suffix,
    'commandId' => $fenceClaim['id'],
    'fencingGeneration' => $fenceClaim['fencingGeneration'],
    'attempt' => $fenceClaim['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'stale-epoch', 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
expect(($staleEpoch['accepted'] ?? false) === false, 'a stale worker epoch cannot finish the claimed turn');
$finish($fenceClaim, 'succeeded', 'acc-fence-ok-' . $suffix, 'fence');

$app = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Acceptance A13', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$pdo->prepare('UPDATE workers SET updated_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 2 SECOND) WHERE id = :id')->execute(['id' => $workerId]);
$createHttp = $app->handle('POST', '/api/v1/workflows', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'acc-a13-' . $suffix,
], json_encode([
    'name' => 'ACC26 custom ' . $suffix,
    'draft' => [
        'schemaVersion' => 1,
        'name' => 'Custom acceptance',
        'inputs' => [],
        'blocks' => [
            ['id' => 'p1', 'type' => 'prompt', 'label' => 'Custom', 'template' => 'Custom {{userPrompt}}', 'nativeMode' => 'agent'],
        ],
    ],
], JSON_UNESCAPED_SLASHES));
expect($createHttp->status === 200, 'A13 custom workflow can be created through the API');
$createdId = (string) ($createHttp->payload['data']['id'] ?? '');
$publishHttp = $app->handle('PATCH', '/api/v1/workflows/' . $createdId, [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'acc-a13-pub-' . $suffix,
], json_encode([
    'expectedRevision' => 1,
    'publish' => true,
], JSON_UNESCAPED_SLASHES));
expect($createHttp->status === 200 && (int) ($createHttp->payload['data']['currentVersion'] ?? 0) === 1, 'A13 custom workflow is active after create');
expect($publishHttp->status === 200 && (int) ($publishHttp->payload['data']['currentVersion'] ?? 0) === 2, 'A13 custom workflow publishes independently');
$publishV2 = $app->handle('PATCH', '/api/v1/workflows/' . $createdId, [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'acc-a13-pub2-' . $suffix,
], json_encode([
    'expectedRevision' => (int) ($publishHttp->payload['data']['revision'] ?? 0),
    'publish' => true,
    'draft' => [
        'schemaVersion' => 1,
        'name' => 'Custom acceptance',
        'inputs' => [],
        'blocks' => [
            ['id' => 'p1', 'type' => 'prompt', 'label' => 'Custom', 'template' => 'Custom v2 {{userPrompt}}', 'nativeMode' => 'agent'],
        ],
    ],
], JSON_UNESCAPED_SLASHES));
expect($publishV2->status === 200 && (int) ($publishV2->payload['data']['currentVersion'] ?? 0) === 3, 'A13 custom workflow is independently versioned');
$listHttp = $app->handle('GET', '/api/v1/workflows', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
], null, ['REQUEST_URI' => '/api/v1/workflows?q=' . rawurlencode('ACC26 custom ' . $suffix)]);
$listedCustom = false;
foreach (($listHttp->payload['data']['items'] ?? []) as $item) {
    if (($item['id'] ?? '') === $createdId) {
        $listedCustom = true;
    }
}
expect($listedCustom, 'A13 published custom workflow appears in the composer list');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'A13 does not seed Auto Plan');

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'ACC26 %'")->fetchAll();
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
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'ACC26 %'")->fetchColumn() === 0, 'acceptance tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after acceptance tests');
