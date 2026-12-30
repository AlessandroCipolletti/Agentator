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

$planSchema = InteractionValidator::boundSchema('plan_review', [
    'title' => 'Plan review',
    'planContent' => "# Native plan\n\nKeep hello.txt unchanged.",
    'artifact' => [
        'rootId' => 'workspace',
        'relativePath' => 'RepoA/plans/native-plan.plan.md',
        'contentHash' => hash('sha256', "# Native plan\n\nKeep hello.txt unchanged."),
        'size' => 38,
    ],
]);
expect(($planSchema['planContent'] ?? '') === "# Native plan\n\nKeep hello.txt unchanged.", 'plan-review schema keeps the native plan content');
$spacedPlan = InteractionValidator::boundSchema('plan_review', ['planContent' => "  Native plan body\n"]);
expect(($spacedPlan['planContent'] ?? '') === "  Native plan body\n", 'plan-review schema keeps native plan whitespace');
expect(($planSchema['artifact']['relativePath'] ?? '') === 'RepoA/plans/native-plan.plan.md', 'plan-review schema keeps a workspace-qualified artifact path');
$escapedArtifact = InteractionValidator::boundSchema('plan_review', [
    'planContent' => 'Plan',
    'artifact' => ['relativePath' => '../secret.plan.md', 'contentHash' => str_repeat('a', 64), 'size' => 4],
]);
expect(($escapedArtifact['artifact'] ?? null) === null, 'plan-review schema drops path-escape artifact refs');
$approvedPlan = InteractionValidator::validateAnswer('plan_review', $planSchema, ['outcome' => 'approved']);
expect(($approvedPlan['outcome'] ?? '') === 'approved', 'plan approve is accepted');
$missingNotes = false;
try {
    InteractionValidator::validateAnswer('plan_review', $planSchema, ['outcome' => 'request_changes']);
} catch (InvalidArgumentException $error) {
    $missingNotes = $error->getMessage() === 'feedback_required';
}
expect($missingNotes, 'request-changes requires notes');
$revisePlan = InteractionValidator::validateAnswer('plan_review', $planSchema, [
    'outcome' => 'request_changes',
    'feedback' => 'Add a rollback step.',
]);
expect(($revisePlan['outcome'] ?? '') === 'request_changes' && ($revisePlan['feedback'] ?? '') === 'Add a rollback step.', 'request-changes stores bounded notes');
$unknownPlan = false;
try {
    InteractionValidator::validateAnswer('plan_review', $planSchema, ['outcome' => 'implement_now']);
} catch (InvalidArgumentException $error) {
    $unknownPlan = $error->getMessage() === 'invalid_plan_outcome';
}
expect($unknownPlan, 'unknown plan decisions are rejected');
$oversizeNotes = false;
try {
    InteractionValidator::validateAnswer('plan_review', $planSchema, [
        'outcome' => 'request_changes',
        'feedback' => str_repeat('n', 2001),
    ]);
} catch (InvalidArgumentException $error) {
    $oversizeNotes = $error->getMessage() === 'feedback_too_large';
}
expect($oversizeNotes, 'oversize plan notes are rejected');
$cancelPlan = InteractionValidator::validateAnswer('plan_review', $planSchema, ['outcome' => 'abandoned']);
expect(($cancelPlan['outcome'] ?? '') === 'abandoned' && ($cancelPlan['outcome'] ?? '') !== 'approved', 'cancel is stored as abandoned and never rewritten as approve');
$cancelledPlan = InteractionValidator::validateAnswer('plan_review', $planSchema, ['outcome' => 'cancelled']);
expect(($cancelledPlan['outcome'] ?? '') === 'abandoned', 'cancelled plan outcomes are normalized to abandoned');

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
$sessionDNative = $pdo->prepare('SELECT native_session_ref FROM sessions WHERE id = :id');
$sessionDNative->execute(['id' => $sessionD['id']]);
expect($sessionDNative->fetchColumn() === 'native-d-' . $suffix, 'waiting plan review persists the native session ref');
$sessionD = $sessions->get($sessionD['id']) ?? $sessionD;
$projectedD = $turns->projection($sessionD);
expect(($projectedD['blockedReason'] ?? '') === 'awaiting_plan_review', 'awaiting plan review sets the blocked reason');
expect(($pendingD['items'][0]['schema']['planContent'] ?? '') === 'Do not implement yet.', 'pending plan review exposes the native plan content');
$agentWhilePlan = false;
try {
    $turns->send($sessionD, [
        'text' => 'implement now',
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => 'ix-d-agent-' . $suffix,
        'expectedSessionRevision' => $sessionD['revision'],
    ]);
} catch (InvalidArgumentException $error) {
    $agentWhilePlan = $error->getMessage() === 'plan_review_pending';
}
expect($agentWhilePlan, 'an Agent-mode follow-up is refused while plan review is pending');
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
$sessionDFresh = $sessions->get($sessionD['id']) ?? $sessionD;
$planAgentHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/messages', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'ix-d-agent-http-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'text' => 'implement now http',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'ix-d-agent-http-' . $suffix,
    'expectedSessionRevision' => $sessionDFresh['revision'],
], JSON_UNESCAPED_SLASHES));
expect($planAgentHttp->status === 422 && ($planAgentHttp->payload['error']['code'] ?? '') === 'invalid_workflow' && ($planAgentHttp->payload['error']['details']['reason'] ?? '') === 'plan_review_pending', 'HTTP Agent send while plan review is pending returns 422 plan_review_pending');
$previewBody = "Do not implement yet.\n";
$previewHash = hash('sha256', $previewBody);
$artifactHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-plan.plan.md',
    'contentHash' => $previewHash,
    'size' => strlen($previewBody),
    'preview' => $previewBody,
    'previewTruncated' => false,
], JSON_UNESCAPED_SLASHES));
expect($artifactHttp->status === 200 && ($artifactHttp->payload['data']['contentHash'] ?? '') === $previewHash, 'worker can upload a hashed bounded plan preview');
$previewed = $interactions->get((string) $pendingD['items'][0]['id']);
expect(($previewed['schema']['artifact']['relativePath'] ?? '') === 'InteractionRepo/plans/native-plan.plan.md', 'plan preview stores the workspace-qualified artifact path');
expect((int) ($previewed['revision'] ?? 0) === (int) ($pendingD['items'][0]['revision'] ?? -1), 'plan preview keeps the pending revision so an in-flight owner answer stays valid');
expect(($previewed['schema']['preview'] ?? '') === $previewBody, 'plan preview keeps the stored artifact body, including the trailing newline');
$escapeHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-escape-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => '../secret.plan.md',
    'contentHash' => $previewHash,
    'size' => strlen($previewBody),
    'preview' => $previewBody,
], JSON_UNESCAPED_SLASHES));
expect($escapeHttp->status === 400 && ($escapeHttp->payload['error']['details']['reason'] ?? '') === 'path_escape', 'plan preview rejects path escape');
$foreignRootHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-root-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'not-in-session',
    'relativePath' => 'InteractionRepo/plans/native-plan.plan.md',
    'contentHash' => $previewHash,
    'size' => strlen($previewBody),
    'preview' => $previewBody,
], JSON_UNESCAPED_SLASHES));
expect($foreignRootHttp->status === 400 && ($foreignRootHttp->payload['error']['details']['reason'] ?? '') === 'path_escape', 'plan preview rejects a root outside the session scope');
$hashHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-hash-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-plan.plan.md',
    'contentHash' => str_repeat('b', 64),
    'size' => strlen($previewBody),
    'preview' => $previewBody,
], JSON_UNESCAPED_SLASHES));
expect($hashHttp->status === 400 && ($hashHttp->payload['error']['details']['reason'] ?? '') === 'hash_mismatch', 'plan preview rejects a hash mismatch');
$oversizeHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-oversize-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-plan.plan.md',
    'contentHash' => $previewHash,
    'size' => 300000,
    'preview' => $previewBody,
], JSON_UNESCAPED_SLASHES));
expect($oversizeHttp->status === 400 && ($oversizeHttp->payload['error']['details']['reason'] ?? '') === 'oversize_artifact', 'plan preview rejects oversize artifacts');
$cookieArtifact = $app->handle('POST', '/api/v1/worker/artifacts', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Idempotency-Key' => 'cookie-artifact-' . $suffix,
    'Content-Type' => 'application/json',
], '{}');
expect($cookieArtifact->status === 401, 'browser cookies cannot upload worker plan previews');
$pendingD = $interactions->list(['sessionId' => $sessionD['id'], 'state' => 'pending']);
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
$duplicatePlan = $interactions->answer((string) $pendingD['items'][0]['id'], [
    'expectedRevision' => $pendingD['items'][0]['revision'],
    'nativeRequestId' => '2',
    'outcome' => 'abandoned',
]);
expect(($duplicatePlan['answer']['outcome'] ?? '') === 'abandoned', 'duplicate same plan answer returns the existing acceptance');
$planConflict = false;
try {
    $interactions->answer((string) $pendingD['items'][0]['id'], [
        'expectedRevision' => $abandoned['revision'],
        'nativeRequestId' => '2',
        'outcome' => 'approved',
    ]);
} catch (RuntimeException $error) {
    $planConflict = $error->getMessage() === 'conflict';
}
expect($planConflict, 'a conflicting second plan answer is rejected');
$latePreview = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-late-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandD['id'],
    'fencingGeneration' => $commandD['fencingGeneration'],
    'attempt' => $commandD['attempt'],
    'nativeRequestId' => '2',
    'nativeSessionId' => 'native-d-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-plan.plan.md',
    'contentHash' => $previewHash,
    'size' => strlen($previewBody),
    'preview' => $previewBody,
], JSON_UNESCAPED_SLASHES));
expect($latePreview->status === 409, 'a late plan preview cannot change an answered review');

$sessionF = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction F ' . $suffix]);
$send($sessionF, 'stale plan review', 'ix-f-' . $suffix);
$sessionF = $sessions->get($sessionF['id']) ?? $sessionF;
$claimedF = $queue->claim($workerId, (int) $worker['epoch'], 4);
$commandF = null;
foreach ($claimedF as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionF['id']) {
        $commandF = $command;
    }
}
expect(is_array($commandF), 'stale plan-review session is claimable');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-f-' . $suffix,
    'commandId' => $commandF['id'],
    'fencingGeneration' => $commandF['fencingGeneration'],
    'attempt' => $commandF['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'plan_review',
    'nativeRequestId' => '4',
    'nativeSessionId' => 'native-f-' . $suffix,
    'method' => '_x.ai/exit_plan_mode',
    'schema' => ['title' => 'Plan review', 'planContent' => 'Stale plan body.'],
]);
$pendingF = $interactions->list(['sessionId' => $sessionF['id'], 'state' => 'pending']);
$truncatedPreview = str_repeat('P', 24000);
$truncatedBody = $truncatedPreview . "\nfull-plan-tail";
$truncatedHttp = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-truncated-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandF['id'],
    'fencingGeneration' => $commandF['fencingGeneration'],
    'attempt' => $commandF['attempt'],
    'nativeRequestId' => '4',
    'nativeSessionId' => 'native-f-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-truncated.plan.md',
    'contentHash' => hash('sha256', $truncatedBody),
    'size' => strlen($truncatedBody),
    'preview' => $truncatedPreview,
    'previewTruncated' => true,
], JSON_UNESCAPED_SLASHES));
expect($truncatedHttp->status === 200 && ($truncatedHttp->payload['data']['previewTruncated'] ?? false) === true, 'truncated plan preview is accepted when the artifact is larger than the bound');
$shortTruncated = $app->handle('POST', '/api/v1/worker/artifacts', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'plan-preview-short-truncated-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'epoch' => (int) $worker['epoch'],
    'commandId' => $commandF['id'],
    'fencingGeneration' => $commandF['fencingGeneration'],
    'attempt' => $commandF['attempt'],
    'nativeRequestId' => '4',
    'nativeSessionId' => 'native-f-' . $suffix,
    'rootId' => 'workspace',
    'relativePath' => 'InteractionRepo/plans/native-truncated.plan.md',
    'contentHash' => hash('sha256', $truncatedBody),
    'size' => strlen($truncatedBody),
    'preview' => 'too short',
    'previewTruncated' => true,
], JSON_UNESCAPED_SLASHES));
expect($shortTruncated->status === 400 && ($shortTruncated->payload['error']['details']['reason'] ?? '') === 'preview_truncated_mismatch', 'a short truncated preview is rejected');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-stale-f-' . $suffix,
    'commandId' => $commandF['id'],
    'fencingGeneration' => $commandF['fencingGeneration'],
    'attempt' => $commandF['attempt'],
    'status' => 'interaction_stale',
    'nativeRequestId' => '4',
    'nativeSessionId' => 'native-f-' . $suffix,
]);
$stalePlan = false;
try {
    $freshF = $interactions->get((string) $pendingF['items'][0]['id']);
    $interactions->answer((string) $pendingF['items'][0]['id'], [
        'expectedRevision' => $freshF['revision'] ?? 1,
        'nativeRequestId' => '4',
        'outcome' => 'approved',
    ]);
} catch (RuntimeException $error) {
    $stalePlan = in_array($error->getMessage(), ['stale', 'conflict'], true);
}
expect($stalePlan, 'a stale plan review cannot be approved');
$sessionLease = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction lease ' . $suffix]);
$send($sessionLease, 'waiting lease plan', 'ix-lease-' . $suffix);
$sessionLease = $sessions->get($sessionLease['id']) ?? $sessionLease;
$claimedLeaseWait = $queue->claim($workerId, (int) $worker['epoch'], 4);
$commandLease = null;
foreach ($claimedLeaseWait as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionLease['id']) {
        $commandLease = $command;
    }
}
expect(is_array($commandLease), 'waiting-lease plan session is claimable');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-lease-' . $suffix,
    'commandId' => $commandLease['id'],
    'fencingGeneration' => $commandLease['fencingGeneration'],
    'attempt' => $commandLease['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'plan_review',
    'nativeRequestId' => '5',
    'nativeSessionId' => 'native-lease-' . $suffix,
    'method' => '_x.ai/exit_plan_mode',
    'schema' => ['title' => 'Plan review', 'planContent' => 'Lease plan body.'],
]);
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $commandLease['id']]);
$queue->expireLeases();
$leaseInteraction = $interactions->list(['sessionId' => $sessionLease['id']]);
$leaseSession = $sessions->get($sessionLease['id']);
$leaseTurn = $pdo->prepare('SELECT status, error_summary FROM turns WHERE session_id = :id ORDER BY created_at DESC LIMIT 1');
$leaseTurn->execute(['id' => $sessionLease['id']]);
$leaseTurnRow = $leaseTurn->fetch();
expect(($leaseInteraction['items'][0]['state'] ?? '') === 'stale', 'waiting lease expiry marks the plan review stale');
expect(($leaseTurnRow['status'] ?? '') === 'uncertain' && ($leaseTurnRow['error_summary'] ?? '') === 'needs_recovery', 'waiting lease expiry marks the turn needs recovery');
expect(($leaseSession['state'] ?? '') === 'recovering', 'waiting lease expiry leaves the session recovering rather than awaiting review');
$leaseApprove = false;
try {
    $interactions->answer((string) ($leaseInteraction['items'][0]['id'] ?? ''), [
        'expectedRevision' => (int) ($leaseInteraction['items'][0]['revision'] ?? 1),
        'nativeRequestId' => '5',
        'outcome' => 'approved',
    ]);
} catch (RuntimeException $error) {
    $leaseApprove = in_array($error->getMessage(), ['stale', 'conflict'], true);
}
expect($leaseApprove, 'a plan review lost with the waiting lease cannot be approved');

$sessionG = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction G ' . $suffix]);
$sessionH = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction H ' . $suffix]);
$send($sessionG, 'plan g', 'ix-g-' . $suffix);
$send($sessionH, 'plan h', 'ix-h-' . $suffix);
$sessionG = $sessions->get($sessionG['id']) ?? $sessionG;
$sessionH = $sessions->get($sessionH['id']) ?? $sessionH;
$claimedGH = array_merge(
    $queue->claim($workerId, (int) $worker['epoch'], 4),
    $queue->claim($workerId, (int) $worker['epoch'], 4),
);
$commandG = null;
$commandH = null;
foreach ($claimedGH as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionG['id']) {
        $commandG = $command;
    }
    if (($command['payload']['sessionId'] ?? '') === $sessionH['id']) {
        $commandH = $command;
    }
}
expect(is_array($commandG) && is_array($commandH), 'two plan-review sessions are claimable');
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-g-' . $suffix,
    'commandId' => $commandG['id'],
    'fencingGeneration' => $commandG['fencingGeneration'],
    'attempt' => $commandG['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'plan_review',
    'nativeRequestId' => '5',
    'nativeSessionId' => 'native-g-' . $suffix,
    'method' => '_x.ai/exit_plan_mode',
    'schema' => ['title' => 'Plan review', 'planContent' => 'Plan G'],
]);
$interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-req-h-' . $suffix,
    'commandId' => $commandH['id'],
    'fencingGeneration' => $commandH['fencingGeneration'],
    'attempt' => $commandH['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'plan_review',
    'nativeRequestId' => '6',
    'nativeSessionId' => 'native-h-' . $suffix,
    'method' => '_x.ai/exit_plan_mode',
    'schema' => ['title' => 'Plan review', 'planContent' => 'Plan H'],
]);
$pendingG = $interactions->list(['sessionId' => $sessionG['id'], 'state' => 'pending']);
$pendingH = $interactions->list(['sessionId' => $sessionH['id'], 'state' => 'pending']);
$answerBody = json_encode([
    'expectedRevision' => $pendingG['items'][0]['revision'],
    'nativeRequestId' => '5',
    'outcome' => 'approved',
], JSON_UNESCAPED_SLASHES);
$firstHttp = $app->handle('POST', '/api/v1/interactions/' . $pendingG['items'][0]['id'] . '/answer', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'plan-answer-g-' . $suffix,
    'Content-Type' => 'application/json',
], $answerBody);
$replayHttp = $app->handle('POST', '/api/v1/interactions/' . $pendingG['items'][0]['id'] . '/answer', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'plan-answer-g-' . $suffix,
    'Content-Type' => 'application/json',
], $answerBody);
expect($firstHttp->status === 200 && $replayHttp->status === 200 && ($replayHttp->payload['data']['answer']['outcome'] ?? '') === 'approved', 'duplicate plan Idempotency-Key returns the accepted answer');
$conflictHttp = $app->handle('POST', '/api/v1/interactions/' . $pendingG['items'][0]['id'] . '/answer', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'plan-answer-g-conflict-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'expectedRevision' => $pendingG['items'][0]['revision'],
    'nativeRequestId' => '5',
    'outcome' => 'abandoned',
], JSON_UNESCAPED_SLASHES));
expect($conflictHttp->status === 409, 'a conflicting second plan answer returns 409');
$stillH = $interactions->list(['sessionId' => $sessionH['id'], 'state' => 'pending']);
expect(($stillH['items'][0]['id'] ?? '') === ($pendingH['items'][0]['id'] ?? '') && ($stillH['items'][0]['state'] ?? '') === 'pending', 'answering one waiting plan review does not advance the other session');
$cancelHttp = $app->handle('POST', '/api/v1/interactions/' . $pendingH['items'][0]['id'] . '/answer', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    Csrf::HEADER => $browser['csrf'],
    'Idempotency-Key' => 'plan-answer-h-cancel-' . $suffix,
    'Content-Type' => 'application/json',
], json_encode([
    'expectedRevision' => $pendingH['items'][0]['revision'],
    'nativeRequestId' => '6',
    'outcome' => 'cancelled',
], JSON_UNESCAPED_SLASHES));
expect($cancelHttp->status === 200 && ($cancelHttp->payload['data']['answer']['outcome'] ?? '') === 'abandoned', 'HTTP plan cancel is stored as abandoned');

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
expect(($confirmedSensitive['decision'] ?? '') === 'allow' && ($confirmedSensitive['confirmSensitive'] ?? false) === true, 'sensitive allow requires an explicit confirmation and keeps that confirmation');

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

$sessionReuse = $sessions->create($workspaceId, $workerId, ['title' => 'Interaction reuse ' . $suffix]);
$send($sessionReuse, 'reuse native request id', 'ix-reuse-' . $suffix);
$claimedReuse = $queue->claim($workerId, (int) $worker['epoch'], 4);
$commandReuse = null;
foreach ($claimedReuse as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionReuse['id']) {
        $commandReuse = $command;
    }
}
expect(is_array($commandReuse), 'later turn command can be claimed for native request reuse');
$reuse = $interactions->acceptWorkerEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'ix-reuse-' . $suffix,
    'commandId' => $commandReuse['id'],
    'fencingGeneration' => $commandReuse['fencingGeneration'],
    'attempt' => $commandReuse['attempt'],
    'status' => 'interaction_requested',
    'kind' => 'permission',
    'nativeRequestId' => '0',
    'nativeSessionId' => 'native-a-' . $suffix,
    'method' => 'session/request_permission',
    'schema' => $permissionSchema,
]);
expect(($reuse['accepted'] ?? false) === true, 'later command can reuse a native request id from an earlier turn');
$pendingReuse = $interactions->list(['sessionId' => $sessionReuse['id'], 'state' => 'pending']);
expect(count($pendingReuse['items']) === 1 && ($pendingReuse['items'][0]['nativeRequestId'] ?? '') === '0', 'reused native request id creates a new pending interaction');
expect(($pendingReuse['items'][0]['id'] ?? '') !== ($pendingA['items'][0]['id'] ?? ''), 'reused native request id does not revive the earlier interaction');
