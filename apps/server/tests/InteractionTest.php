<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\InteractionService;
use Agentator\Server\Interaction\InteractionValidator;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Session\ConversationService;
use Agentator\Server\Session\TurnService;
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
    expect(false, 'interaction tests require a valid local .env');
    return;
}

$questionSchema = [
    'questions' => [[
        'id' => 'readme_note',
        'question' => 'Which note?',
        'options' => [
            ['id' => 'step11_a', 'label' => 'A'],
            ['id' => 'step11_b', 'label' => 'B'],
        ],
        'multiSelect' => false,
    ]],
];
$permissionSchema = [
    'options' => [
        ['optionId' => 'allow-once', 'kind' => 'allow_once', 'name' => 'Allow once'],
        ['optionId' => 'reject-once', 'kind' => 'reject_once', 'name' => 'Reject'],
        ['optionId' => 'allow-always', 'kind' => 'allow_always', 'name' => 'Always'],
    ],
];

$validQuestion = InteractionValidator::validateAnswer('question', InteractionValidator::boundSchema('question', $questionSchema), [
    'nativeRequestId' => '0',
    'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a']]],
]);
expect(($validQuestion['answers'][0]['selectedOptionIds'][0] ?? '') === 'step11_a', 'question answer keeps the advertised option id');

$unknown = false;
try {
    InteractionValidator::validateAnswer('question', InteractionValidator::boundSchema('question', $questionSchema), [
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['missing']]],
    ]);
} catch (InvalidArgumentException $error) {
    $unknown = $error->getMessage() === 'unknown_option_id';
}
expect($unknown, 'unknown question option ids are rejected');

$cardinality = false;
try {
    InteractionValidator::validateAnswer('question', InteractionValidator::boundSchema('question', $questionSchema), [
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a', 'step11_b']]],
    ]);
} catch (InvalidArgumentException $error) {
    $cardinality = $error->getMessage() === 'invalid_cardinality';
}
expect($cardinality, 'single-select rejects extra option ids');

$deny = InteractionValidator::validateAnswer('permission', InteractionValidator::boundSchema('permission', $permissionSchema), [
    'decision' => 'deny',
]);
expect(($deny['decision'] ?? '') === 'deny' && ($deny['optionId'] ?? '') === 'reject-once', 'permission denial maps to the advertised reject option');

$always = false;
try {
    InteractionValidator::validateAnswer('permission', InteractionValidator::boundSchema('permission', $permissionSchema), [
        'optionId' => 'allow-always',
    ]);
} catch (InvalidArgumentException $error) {
    $always = $error->getMessage() === 'always_allow_forbidden';
}
expect($always, 'always-allow is rejected unless locally permitted');

$multiSchema = InteractionValidator::boundSchema('question', [
    'questions' => [[
        'id' => 'notes',
        'question' => 'Which notes?',
        'multiSelect' => true,
        'minSelect' => 1,
        'maxSelect' => 2,
        'options' => [
            ['id' => 'a', 'label' => 'A'],
            ['id' => 'b', 'label' => 'B'],
            ['id' => 'c', 'label' => 'C'],
        ],
    ]],
]);
$multi = InteractionValidator::validateAnswer('question', $multiSchema, [
    'answers' => [['questionId' => 'notes', 'selectedOptionIds' => ['a', 'b']]],
]);
expect(($multi['answers'][0]['selectedOptionIds'] ?? []) === ['a', 'b'], 'multi-select keeps advertised option ids within cardinality');
$multiOverflow = false;
try {
    InteractionValidator::validateAnswer('question', $multiSchema, [
        'answers' => [['questionId' => 'notes', 'selectedOptionIds' => ['a', 'b', 'c']]],
    ]);
} catch (InvalidArgumentException $error) {
    $multiOverflow = $error->getMessage() === 'invalid_cardinality';
}
expect($multiOverflow, 'multi-select rejects sets above the advertised maximum');

$sensitive = false;
try {
    InteractionValidator::validateAnswer('permission', InteractionValidator::boundSchema('permission', [
        'command' => 'git push --force origin main',
        'options' => $permissionSchema['options'],
    ]), [
        'optionId' => 'allow-once',
    ]);
} catch (InvalidArgumentException $error) {
    $sensitive = $error->getMessage() === 'sensitive_command_denied';
}
expect($sensitive, 'sensitive force-push allow is denied by local policy');
$sensitiveDeny = InteractionValidator::validateAnswer('permission', InteractionValidator::boundSchema('permission', [
    'command' => 'git push --force origin main',
    'options' => $permissionSchema['options'],
]), [
    'decision' => 'deny',
]);
expect(($sensitiveDeny['decision'] ?? '') === 'deny', 'sensitive commands can still be denied');

$hashA = InteractionValidator::answerHash(['optionId' => 'allow-once', 'decision' => 'allow']);
$hashB = InteractionValidator::answerHash(['decision' => 'allow', 'optionId' => 'allow-once']);
expect($hashA === $hashB, 'answer hash is stable across key order');
expect(InteractionValidator::safeNotificationText('permission') === 'A permission request is waiting', 'notification text stays free of commands and secrets');

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Interaction test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'InteractionRepo'), 0, 32),
    'relativePath' => 'InteractionRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$interactions = new InteractionService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$sessionA = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction A ' . $suffix]);
$sessionB = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction B ' . $suffix]);
$send = static function (array $session, string $text, string $clientId) use ($turns): array {
    return $turns->send($session, [
        'text' => $text,
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => $clientId,
        'expectedSessionRevision' => $session['revision'],
    ]);
};
$send($sessionA, 'ask a question', 'ix-a-' . $suffix);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$send($sessionB, 'need permission', 'ix-b-' . $suffix);
$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;

$claimed = $queue->claim($workerId, (int) $worker['epoch'], 2);
$commandA = null;
$commandB = null;
foreach ($claimed as $command) {
    $sessionId = (string) ($command['payload']['sessionId'] ?? '');
    if ($sessionId === $sessionA['id']) {
        $commandA = $command;
    }
    if ($sessionId === $sessionB['id']) {
        $commandB = $command;
    }
}
expect(is_array($commandA) && is_array($commandB), 'two sessions can be claimed together');

$cursorBefore = (int) $pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
$requestA = [
    'eventId' => 'ix-req-a-' . $suffix,
    'commandId' => $commandA['id'],
    'fencingGeneration' => $commandA['fencingGeneration'],
    'attempt' => $commandA['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => '0',
    'nativeSessionId' => 'native-a-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
];
$acceptedA = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], $requestA);
expect(($acceptedA['accepted'] ?? false) === true, 'pending question is persisted from a fenced worker event');
$pendingA = $interactions->list(['sessionId' => $sessionA['id'], 'state' => 'pending']);
expect(count($pendingA['items']) === 1 && ($pendingA['items'][0]['state'] ?? '') === 'pending', 'GET interactions can list the pending question');
$turnA = $pdo->prepare('SELECT status FROM turns WHERE id = :id');
$turnA->execute(['id' => $pendingA['items'][0]['turnId']]);
expect($turnA->fetchColumn() === 'waiting_interaction', 'turn becomes waiting_interaction before UI publish');
$ownerWait = $pdo->prepare("SELECT final_status FROM messages WHERE turn_id = :turn_id AND role = 'owner'");
$ownerWait->execute(['turn_id' => $pendingA['items'][0]['turnId']]);
expect($ownerWait->fetchColumn() === 'waiting_interaction', 'owner transcript status follows the waiting turn');
$sessionState = $pdo->prepare('SELECT state FROM sessions WHERE id = :id');
$sessionState->execute(['id' => $sessionA['id']]);
expect($sessionState->fetchColumn() === 'awaiting_answer', 'session projection becomes awaiting_answer');
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$projectedA = $turns->projection($sessionA);
expect(($projectedA['blockedReason'] ?? '') === 'awaiting_answer', 'awaiting answer sets the blocked reason');
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$followUp = $send($sessionA, 'This follow-up is not an answer', 'ix-follow-' . $suffix);
expect(isset($followUp['turn']['id']) && ($followUp['turn']['status'] ?? '') === 'queued', 'composer follow-up can queue while a question is waiting');
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$projectedFollow = $turns->projection($sessionA);
expect(($projectedFollow['state'] ?? '') === 'awaiting_answer', 'queued follow-up does not leave awaiting_answer');
expect(($projectedFollow['blockedReason'] ?? '') === 'awaiting_answer', 'queued follow-up keeps the awaiting blocked reason');
$stillPending = $interactions->list(['sessionId' => $sessionA['id'], 'state' => 'pending']);
expect(count($stillPending['items']) === 1 && ($stillPending['items'][0]['state'] ?? '') === 'pending', 'queued follow-up is not treated as a native answer');
$cursorAfter = $changes->since($cursorBefore);
$kinds = array_column($cursorAfter['items'], 'eventKind');
expect(in_array('pending', $kinds, true), 'pending interaction write shares the change cursor transaction');
$note = $pdo->prepare('SELECT safe_text FROM notifications WHERE interaction_id = :id');
$note->execute(['id' => $pendingA['items'][0]['id']]);
expect($note->fetchColumn() === 'A question is waiting', 'notification stores safe text only');
$outbox = $pdo->prepare('SELECT status FROM notification_outbox o JOIN notifications n ON n.id = o.notification_id WHERE n.interaction_id = :id');
$outbox->execute(['id' => $pendingA['items'][0]['id']]);
expect($outbox->fetchColumn() === 'pending', 'notification outbox row is written without phone delivery');

$dup = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], $requestA);
expect(($dup['duplicate'] ?? false) === true, 'duplicate interaction_requested event is idempotent');

$requestB = [
    'eventId' => 'ix-req-b-' . $suffix,
    'commandId' => $commandB['id'],
    'fencingGeneration' => $commandB['fencingGeneration'],
    'attempt' => $commandB['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'permission',
    'nativeRequestId' => '1',
    'nativeSessionId' => 'native-b-' . $suffix,
    'method' => 'session/request_permission',
    'schema' => $permissionSchema,
];
$acceptedB = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], $requestB);
expect(($acceptedB['accepted'] ?? false) === true, 'second session can wait concurrently');
$inbox = new \Agentator\Server\Interaction\InboxService($pdo, $workers);
$pendingInbox = $inbox->list([]);
$pendingKinds = array_column($pendingInbox['items'], 'kind');
expect(in_array('question', $pendingKinds, true) && in_array('permission', $pendingKinds, true), 'inbox lists pending questions and permissions across sessions');
$questionRow = null;
foreach ($pendingInbox['items'] as $item) {
    if (($item['kind'] ?? '') === 'question' && ($item['sessionId'] ?? '') === $sessionA['id']) {
        $questionRow = $item;
        break;
    }
}
expect(is_array($questionRow) && str_contains((string) ($questionRow['href'] ?? ''), 'interaction='), 'inbox rows deep-link to the parent session request');
expect(($questionRow['blockedReason'] ?? '') === 'awaiting_answer', 'inbox shows the waiting blocked reason');
expect(($questionRow['unread'] ?? false) === true, 'pending inbox questions start unread');
$notificationsForInbox = new \Agentator\Server\Interaction\NotificationService($pdo, $changes);
$notificationsForInbox->writeCompletion((string) $sessionA['id'], 'turn-one-' . $suffix);
$notificationsForInbox->writeCompletion((string) $sessionA['id'], 'turn-two-' . $suffix);
$completionInbox = $inbox->list([]);
$completionRows = array_values(array_filter(
    $completionInbox['items'],
    static fn (array $item): bool => ($item['kind'] ?? '') === 'completion' && ($item['sessionId'] ?? '') === $sessionA['id'],
));
expect(count($completionRows) === 1, 'inbox shows one session-level unread completion');
$sessionFailed = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction failed ' . $suffix]);
$pdo->prepare("UPDATE sessions SET state = 'failed', last_activity_at = UTC_TIMESTAMP() WHERE id = :id")->execute(['id' => $sessionFailed['id']]);
$notificationsForInbox->writeFailure((string) $sessionFailed['id'], 'turn-fail-' . $suffix, 'fixture_failed');
$failedInbox = $inbox->list([]);
$failedRows = array_values(array_filter(
    $failedInbox['items'],
    static fn (array $item): bool => ($item['kind'] ?? '') === 'failed' && ($item['sessionId'] ?? '') === $sessionFailed['id'],
));
expect(count($failedRows) === 1, 'inbox shows one failed row per session');

$claimedWhileWaiting = $queue->claim($workerId, (int) $worker['epoch'], 1);
$sessionC = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction C ' . $suffix]);
$send($sessionC, 'unrelated', 'ix-c-' . $suffix);
$claimedC = $queue->claim($workerId, (int) $worker['epoch'], 1);
$gotC = false;
foreach ($claimedC as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionC['id']) {
        $gotC = true;
    }
}
expect($gotC, 'waiting sessions do not occupy a concurrency slot');
unset($claimedWhileWaiting);

$invalid = false;
try {
    $interactions->answer((string) $pendingA['items'][0]['id'], [
        'expectedRevision' => $pendingA['items'][0]['revision'],
        'nativeRequestId' => '0',
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['nope']]],
    ]);
} catch (InvalidArgumentException $error) {
    $invalid = $error->getMessage() === 'unknown_option_id';
}
expect($invalid, 'invalid option ids cannot answer a pending question');

$answered = $interactions->answer((string) $pendingA['items'][0]['id'], [
    'expectedRevision' => $pendingA['items'][0]['revision'],
    'nativeRequestId' => '0',
    'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a']]],
]);
expect(($answered['state'] ?? '') === 'answered', 'validated question answer is durable');
$duplicateAnswer = $interactions->answer((string) $pendingA['items'][0]['id'], [
    'expectedRevision' => $pendingA['items'][0]['revision'],
    'nativeRequestId' => '0',
    'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a']]],
]);
expect(($duplicateAnswer['state'] ?? '') === 'answered' && ($duplicateAnswer['answer']['answers'][0]['selectedOptionIds'][0] ?? '') === 'step11_a', 'duplicate same answer returns the existing acceptance');
$conflict = false;
try {
    $interactions->answer((string) $pendingA['items'][0]['id'], [
        'expectedRevision' => $answered['revision'],
        'nativeRequestId' => '0',
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_b']]],
    ]);
} catch (RuntimeException $error) {
    $conflict = $error->getMessage() === 'conflict';
}
expect($conflict, 'conflicting answer is rejected');

$control = $turns->controlSince($workerId, 0);
$answerMessages = array_values(array_filter($control, static fn (array $message): bool => ($message['kind'] ?? '') === 'interaction_answer'));
expect($answerMessages !== [], 'accepted answers are enqueued for worker control polling');
$interactions->markDeliveringForControl($workerId, $answerMessages);
$delivering = $interactions->get((string) $pendingA['items'][0]['id']);
expect(($delivering['state'] ?? '') === 'delivering', 'control poll marks the answer delivering');

$ack = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-ack-a-' . $suffix,
    'commandId' => $commandA['id'],
    'fencingGeneration' => $commandA['fencingGeneration'],
    'attempt' => $commandA['attempt'],
    'status' => 'interaction_acknowledged',
    'nativeRequestId' => '0',
    'nativeSessionId' => 'native-a-' . $suffix,
]);
expect(($ack['accepted'] ?? false) === true, 'acknowledgement is accepted after runtime delivery');
$acked = $interactions->get((string) $pendingA['items'][0]['id']);
expect(($acked['state'] ?? '') === 'acknowledged', 'interaction becomes acknowledged only after runtime acceptance');

$pendingB = $interactions->list(['sessionId' => $sessionB['id'], 'state' => 'pending']);
$denied = $interactions->answer((string) $pendingB['items'][0]['id'], [
    'expectedRevision' => $pendingB['items'][0]['revision'],
    'nativeRequestId' => '1',
    'decision' => 'deny',
]);
expect(($denied['answer']['decision'] ?? '') === 'deny', 'permission denial is stored faithfully');

$stale = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-stale-b-' . $suffix,
    'commandId' => $commandB['id'],
    'fencingGeneration' => $commandB['fencingGeneration'],
    'attempt' => $commandB['attempt'],
    'status' => 'interaction_stale',
    'nativeRequestId' => '1',
    'nativeSessionId' => 'native-b-' . $suffix,
]);
expect(($stale['accepted'] ?? false) === true, 'stale worker update is accepted');
$staleAnswer = false;
try {
    $freshB = $interactions->get((string) $pendingB['items'][0]['id']);
    $interactions->answer((string) $pendingB['items'][0]['id'], [
        'expectedRevision' => $freshB['revision'] ?? 1,
        'nativeRequestId' => '1',
        'decision' => 'allow',
        'optionId' => 'allow-once',
    ]);
} catch (RuntimeException $error) {
    $staleAnswer = in_array($error->getMessage(), ['stale', 'conflict'], true);
}
expect($staleAnswer, 'stale interactions cannot be approved');

$app = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Interaction HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$list = $app->handle('GET', '/api/v1/interactions', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
], null, ['REQUEST_URI' => '/api/v1/interactions?sessionId=' . $sessionA['id']]);
expect($list->status === 200 && is_array($list->payload['data']['items'] ?? null), 'authenticated GET /interactions succeeds');
$workerAnswer = $app->handle('POST', '/api/v1/interactions/' . $pendingA['items'][0]['id'] . '/answer', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'worker-answer-' . $suffix,
    'Content-Type' => 'application/json',
], '{"nativeRequestId":"0"}');
expect($workerAnswer->status === 401, 'worker secrets cannot submit owner answers');
$cookieEvent = $app->handle('POST', '/api/v1/worker/events', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Idempotency-Key' => 'cookie-ix-' . $suffix,
    'Content-Type' => 'application/json',
], '{"events":[]}');
expect($cookieEvent->status === 401, 'browser cookies cannot post worker interaction events');

$staleEpoch = $interactions->acceptWorkerEvent($workerId, ((int) $worker['epoch']) + 1, [
    'eventId' => 'ix-stale-epoch-' . $suffix,
    'commandId' => $commandA['id'],
    'fencingGeneration' => $commandA['fencingGeneration'],
    'attempt' => $commandA['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => '9',
    'nativeSessionId' => 'native-a-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
]);
expect(($staleEpoch['accepted'] ?? true) === false && ($staleEpoch['reason'] ?? '') === 'stale_epoch', 'stale epoch cannot persist a new interaction');

$page = $interactions->list(['limit' => 1]);
expect(count($page['items']) === 1 && is_string($page['nextCursor'] ?? null), 'interaction list uses cursor pagination');

$offline = $interactions->list(['sessionId' => $sessionB['id']]);
expect(($offline['items'][0]['answer']['decision'] ?? '') === 'deny', 'accepted denial remains durable after the native request became stale');

$sessionD = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction D ' . $suffix]);
$send($sessionD, 'plan review', 'ix-d-' . $suffix);
$sessionD = $sessions->get($sessionD['id']) ?? $sessionD;
$claimedD = $queue->claim($workerId, (int) $worker['epoch'], 1);
$commandD = $claimedD[0] ?? null;
expect(is_array($commandD), 'plan-review session is claimable');
$planAccepted = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-d-' . $suffix,
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'plan_review',
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'method' => '_x.ai/exit_plan_mode',
    'schema' => ['title' => 'Plan review', 'planContent' => 'Do not implement yet.'],
]);
expect(($planAccepted['accepted'] ?? false) === true, 'plan-review request is persisted');
$pendingD = $interactions->list(['sessionId' => $sessionD['id'], 'state' => 'pending']);
$sessionDState = $pdo->prepare('SELECT state FROM sessions WHERE id = :id');
$sessionDState->execute(['id' => $sessionD['id']]);
expect($sessionDState->fetchColumn() === 'awaiting_plan_review', 'session projection becomes awaiting_plan_review');
$sessionD = $sessions->get($sessionD['id']) ?? $sessionD;
$projectedD = $turns->projection($sessionD);
expect(($projectedD['blockedReason'] ?? '') === 'awaiting_plan_review', 'awaiting plan review sets the blocked reason');
$kindMix = false;
try {
    $interactions->answer((string) $pendingD['items'][0]['id'], [
        'expectedRevision' => $pendingD['items'][0]['revision'],
        'nativeRequestId' => '2',
        'decision' => 'deny',
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a']]],
    ]);
} catch (InvalidArgumentException $error) {
    $kindMix = $error->getMessage() === 'invalid_plan_outcome';
}
expect($kindMix, 'permission or question answers cannot satisfy a plan-review request');
$abandoned = $interactions->answer((string) $pendingD['items'][0]['id'], [
    'expectedRevision' => $pendingD['items'][0]['revision'],
    'nativeRequestId' => '2',
    'outcome' => 'abandoned',
]);
expect(($abandoned['answer']['outcome'] ?? '') === 'abandoned', 'plan-review abandon is stored without auto-approval');
$offlineControl = $turns->controlSince($workerId, 0);
$offlineAnswers = array_values(array_filter(
    $offlineControl,
    static fn (array $message): bool => ($message['kind'] ?? '') === 'interaction_answer'
        && (($message['payload']['interactionId'] ?? '') === ($pendingD['items'][0]['id'] ?? '')),
));
expect($offlineAnswers !== [] && (($offlineAnswers[0]['payload']['nativeSessionId'] ?? '') === 'native-d-' . $suffix), 'accepted answers stay queued for later worker control polling');

$sessionE = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction E ' . $suffix]);
$send($sessionE, 'cancel wait', 'ix-e-' . $suffix);
$sessionE = $sessions->get($sessionE['id']) ?? $sessionE;
$claimedE = $queue->claim($workerId, (int) $worker['epoch'], 1);
$commandE = $claimedE[0] ?? null;
expect(is_array($commandE), 'cancel-wait session is claimable');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-e-' . $suffix,
    'commandId' => $commandE['id'],
    'fencingGeneration' => $commandE['fencingGeneration'],
    'attempt' => $commandE['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'question',
    'nativeRequestId' => '3',
    'nativeSessionId' => 'native-e-' . $suffix,
    'method' => '_x.ai/ask_user_question',
    'schema' => $questionSchema,
]);
$pendingE = $interactions->list(['sessionId' => $sessionE['id'], 'state' => 'pending']);
$interactions->cancelOpenForTurn((string) $pendingE['items'][0]['turnId']);
$cancelledAnswer = false;
try {
    $freshE = $interactions->get((string) $pendingE['items'][0]['id']);
    $interactions->answer((string) $pendingE['items'][0]['id'], [
        'expectedRevision' => $freshE['revision'] ?? 1,
        'nativeRequestId' => '3',
        'answers' => [['questionId' => 'readme_note', 'selectedOptionIds' => ['step11_a']]],
    ]);
} catch (RuntimeException $error) {
    $cancelledAnswer = $error->getMessage() === 'stale';
}
expect($cancelledAnswer, 'cancelled waiting interactions cannot be answered');

$confirmedSensitive = InteractionValidator::validateAnswer('permission', InteractionValidator::boundSchema('permission', [
    'command' => 'git push --force origin main',
    'options' => $permissionSchema['options'],
]), [
    'optionId' => 'allow-once',
    'confirmSensitive' => true,
]);
expect(($confirmedSensitive['decision'] ?? '') === 'allow', 'sensitive allow requires an explicit confirmation');

$notifications = new \Agentator\Server\Interaction\NotificationService($pdo, $changes);
$unread = $notifications->list(['unread' => '1']);
expect(count($unread['items']) >= 1, 'interaction notifications are listed for the inbox');
$firstNote = $unread['items'][0];
$marked = $notifications->markRead((string) $firstNote['id']);
expect(($marked['readStatus'] ?? '') === 'read', 'mark-read updates a notification without sending push');

$inboxHttp = $app->handle('GET', '/api/v1/inbox', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
]);
expect($inboxHttp->status === 200 && is_array($inboxHttp->payload['data']['items'] ?? null), 'authenticated GET /inbox succeeds');
$noteHttp = $app->handle('GET', '/api/v1/notifications', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
]);
expect($noteHttp->status === 200 && is_array($noteHttp->payload['data']['items'] ?? null), 'authenticated GET /notifications succeeds');
$anonInbox = $app->handle('GET', '/api/v1/inbox', [], null, ['REMOTE_ADDR' => '127.0.0.1']);
expect($anonInbox->status === 401, 'inbox rejects unauthenticated browsers');
$anonNote = $app->handle('GET', '/api/v1/notifications', [], null, ['REMOTE_ADDR' => '127.0.0.1']);
expect($anonNote->status === 401, 'notifications reject unauthenticated browsers');
$getOne = $app->handle('GET', '/api/v1/interactions/' . $pendingA['items'][0]['id'], [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
]);
expect($getOne->status === 200 && ($getOne->payload['data']['id'] ?? '') === $pendingA['items'][0]['id'], 'authenticated GET /interactions/:id succeeds');
