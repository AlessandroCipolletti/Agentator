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
    expect(false, 'turn tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Turn test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'TurnRepo'), 0, 32),
    'relativePath' => 'TurnRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$sessionA = $sessions->create($workspaceId, $workerId, ['title' => 'Turn A ' . $suffix]);
$sessionB = $sessions->create($workspaceId, $workerId, ['title' => 'Turn B ' . $suffix]);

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

$first = $send($sessionA, 'one', 'client-one-' . $suffix);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$replay = $turns->send($sessionA, [
    'text' => 'one',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'client-one-' . $suffix,
    'expectedSessionRevision' => 1,
]);
expect(($first['turn']['id'] ?? '') === ($replay['turn']['id'] ?? ''), 'duplicate clientMessageId returns the original turn');
$turnPayloadStmt = $pdo->prepare('SELECT payload FROM commands WHERE turn_id = :id');
$turnPayloadStmt->execute(['id' => $first['turn']['id'] ?? '']);
$turnPayload = json_decode((string) $turnPayloadStmt->fetchColumn(), true);
expect(($turnPayload['profileAlias'] ?? '') === 'cached-login', 'turn dispatch falls back to cached login when no API key exists');
$conflict = false;
try {
    $turns->send($sessionA, [
        'text' => 'changed',
        'selection' => ['kind' => 'native', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => 'client-one-' . $suffix,
        'expectedSessionRevision' => $sessionA['revision'],
    ]);
} catch (RuntimeException $error) {
    $conflict = $error->getMessage() === 'conflict';
}
expect($conflict, 'conflicting clientMessageId payload is rejected');

$second = $send($sessionA, 'two', 'client-two-' . $suffix);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$third = $send($sessionA, 'three', 'client-three-' . $suffix);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$page = $turns->messages($sessionA['id'], ['limit' => 2]);
expect(count($page['items']) === 2 && ($page['items'][0]['sequence'] ?? 0) === 1, 'transcript pagination starts at sequence 1');
expect(($page['nextCursor'] ?? null) === '2', 'transcript pagination returns the last sequence cursor');
$queueA = $turns->queue($sessionA['id']);
expect(count($queueA['pending']) === 3 && $queueA['active'] === null, 'three prompts stay queued before claim');

$claimed = $queue->claim($workerId, (int) $worker['epoch'], 1);
$claimedTurn = null;
foreach ($claimed as $command) {
    if (($command['type'] ?? '') === 'session.turn') {
        $claimedTurn = $command;
    }
}
expect(is_array($claimedTurn), 'first session turn is claimable');
$queueA = $turns->queue($sessionA['id']);
expect(($queueA['active']['status'] ?? '') === 'running', 'claimed turn becomes the active running turn');
expect(count($queueA['pending']) === 2, 'follow-ups stay queued behind the active turn');
$secondClaim = $queue->claim($workerId, (int) $worker['epoch'], 2);
$secondTurnIds = [];
foreach ($secondClaim as $command) {
    if (($command['type'] ?? '') === 'session.turn' && ($command['payload']['sessionId'] ?? '') === $sessionA['id']) {
        $secondTurnIds[] = $command['id'];
    }
}
expect($secondTurnIds === [], 'a session never runs two turns at once');

$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$turns->pause($sessionA);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
expect(($sessionA['state'] ?? '') === 'paused', 'pause stores the paused session state');
$pausedClaim = $queue->claim($workerId, (int) $worker['epoch'], 2);
$pausedTurn = false;
foreach ($pausedClaim as $command) {
    if (($command['payload']['sessionId'] ?? '') === $sessionA['id']) {
        $pausedTurn = true;
    }
}
expect($pausedTurn === false, 'pause blocks claiming the next turn');

$event = [
    'eventId' => 'evt-one-' . $suffix,
    'commandId' => $claimedTurn['id'],
    'fencingGeneration' => $claimedTurn['fencingGeneration'],
    'attempt' => $claimedTurn['attempt'],
    'status' => 'succeeded',
    'result' => [
        'text' => 'Fixture reply: one',
        'usage' => ['inputTokens' => 8, 'outputTokens' => 12, 'cost' => null],
        'durationMs' => 40,
        'terminal' => 'succeeded',
        'diff' => 'should-not-store',
        'thinking' => 'secret-thought',
        'toolLog' => 'ls',
    ],
    'receipt' => ['executed' => true, 'adapter' => 'fixture'],
];
$accepted = $queue->acceptEvent($workerId, (int) $worker['epoch'], $event);
expect(($accepted['accepted'] ?? false) === true, 'fixture turn event is accepted');
$turns->applyAcceptedEvent((string) $claimedTurn['id'], $event);
$transcript = $turns->messages($sessionA['id'], ['limit' => 20]);
$encoded = json_encode($transcript) ?: '';
expect(!str_contains($encoded, 'should-not-store') && !str_contains($encoded, 'secret-thought') && !str_contains($encoded, '"ls"'), 'transcript redacts diffs, thinking, and tool logs');
expect(count($transcript['items']) === 4, 'completed turn appends a final assistant message');
$ownerUsage = null;
$assistantUsage = null;
foreach ($transcript['items'] as $item) {
    if (($item['role'] ?? '') === 'owner' && ($item['content'] ?? '') === 'one') {
        $ownerUsage = array_key_exists('usage', $item) ? $item['usage'] : 'missing';
    }
    if (($item['role'] ?? '') === 'assistant' && str_contains((string) ($item['content'] ?? ''), 'one')) {
        $assistantUsage = $item['usage'] ?? null;
    }
}
expect($ownerUsage === null, 'owner prompts do not display turn usage');
expect(is_array($assistantUsage) && ($assistantUsage['inputTokens'] ?? null) === 8, 'assistant messages keep nullable usage');
$redacted = $turns->redactResult($event['result']);
expect(!isset($redacted['diff']) && !isset($redacted['thinking']) && isset($redacted['text']), 'result redaction keeps only compact fields');
$storedResult = $pdo->prepare('SELECT result_json FROM commands WHERE id = :id');
$storedResult->execute(['id' => $claimedTurn['id']]);
$storedEncoded = (string) $storedResult->fetchColumn();
expect(!str_contains($storedEncoded, 'should-not-store') && !str_contains($storedEncoded, 'secret-thought') && !str_contains($storedEncoded, '"ls"'), 'command results store only compact redacted fields');

$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$turns->resume($sessionA);
$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$claimedTwo = null;
for ($i = 0; $i < 5 && $claimedTwo === null; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionA['id']) {
            $claimedTwo = $command;
        }
    }
}
expect(is_array($claimedTwo), 'resume allows the next queued turn');
$queue->acceptEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'evt-two-' . $suffix,
    'commandId' => $claimedTwo['id'],
    'fencingGeneration' => $claimedTwo['fencingGeneration'],
    'attempt' => $claimedTwo['attempt'],
    'status' => 'succeeded',
    'result' => ['text' => 'Fixture reply: two', 'durationMs' => 20, 'terminal' => 'succeeded'],
    'receipt' => ['executed' => true],
]);
$turns->applyAcceptedEvent((string) $claimedTwo['id'], [
    'status' => 'succeeded',
    'result' => ['text' => 'Fixture reply: two', 'durationMs' => 20, 'terminal' => 'succeeded'],
    'eventId' => 'evt-two-' . $suffix,
]);

$sessionA = $sessions->get($sessionA['id']) ?? $sessionA;
$turns->cancel($sessionA, ['cancelUnsent' => true, 'cancelActive' => false]);
$queueA = $turns->queue($sessionA['id']);
expect($queueA['pending'] === [] && count($queueA['cancelledUnsent']) === 1, 'cancel unsent leaves the remaining queued prompt cancelled');

$other = $send($sessionB, 'parallel', 'client-b-' . $suffix);
$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$sessionC = $sessions->create($workspaceId, $workerId, ['title' => 'Turn C ' . $suffix]);
$send($sessionC, 'parallel-c', 'client-c-' . $suffix);
$queue->enqueue($workerId, 'inventory.refresh', ['reason' => 'turn-test'], 'inventory-turn-' . $suffix);
$parallel = $queue->claim($workerId, (int) $worker['epoch'], 2);
$parallelSessions = [];
$claimedInventory = false;
$parallelCommands = [];
foreach ($parallel as $command) {
    if (($command['type'] ?? '') === 'session.turn') {
        $parallelSessions[] = $command['payload']['sessionId'] ?? '';
        $parallelCommands[(string) ($command['payload']['sessionId'] ?? '')] = $command;
    }
    if (($command['type'] ?? '') === 'inventory.refresh') {
        $claimedInventory = true;
        $queue->acceptEvent($workerId, (int) $worker['epoch'], [
            'eventId' => 'evt-inventory-' . $suffix,
            'commandId' => $command['id'],
            'fencingGeneration' => $command['fencingGeneration'],
            'attempt' => $command['attempt'],
            'status' => 'succeeded',
            'result' => ['ok' => true],
            'receipt' => ['executed' => true],
        ]);
    }
}
expect(count(array_unique($parallelSessions)) === 2, 'two independent sessions can be claimed together');
expect($claimedInventory, 'inventory refresh does not consume the session concurrency budget');

$sessionB = $sessions->get($sessionB['id']) ?? $sessionB;
$activeB = $turns->queue($sessionB['id']);
expect(($activeB['active']['status'] ?? '') === 'running', 'claimed parallel turn is active before cancel');
$turns->cancel($sessionB, ['cancelUnsent' => false, 'cancelActive' => true]);
$control = $turns->controlSince($workerId, 0);
$cancelControl = false;
foreach ($control as $message) {
    if (($message['kind'] ?? '') === 'cancel' && ($message['sessionId'] ?? '') === $sessionB['id']) {
        $cancelControl = true;
    }
}
expect($cancelControl, 'cancel-active posts a worker control message');
$cancelCommand = $parallelCommands[$sessionB['id']] ?? null;
if (is_array($cancelCommand)) {
    $queue->acceptEvent($workerId, (int) $worker['epoch'], [
        'eventId' => 'evt-cancel-b-' . $suffix,
        'commandId' => $cancelCommand['id'],
        'fencingGeneration' => $cancelCommand['fencingGeneration'],
        'attempt' => $cancelCommand['attempt'],
        'status' => 'cancelled',
        'result' => ['text' => null, 'error' => 'cancelled', 'terminal' => 'cancelled', 'durationMs' => 12],
        'receipt' => ['executed' => true],
    ]);
}
$turns->applyAcceptedEvent((string) ($activeB['active']['commandId'] ?? ''), [
    'status' => 'cancelled',
    'result' => ['text' => null, 'error' => 'cancelled', 'terminal' => 'cancelled', 'durationMs' => 12],
    'eventId' => 'evt-cancel-b-' . $suffix,
]);
$parallelC = $parallelCommands[$sessionC['id']] ?? null;
if (is_array($parallelC)) {
    $queue->acceptEvent($workerId, (int) $worker['epoch'], [
        'eventId' => 'evt-c-' . $suffix,
        'commandId' => $parallelC['id'],
        'fencingGeneration' => $parallelC['fencingGeneration'],
        'attempt' => $parallelC['attempt'],
        'status' => 'succeeded',
        'result' => ['text' => 'Fixture reply: parallel-c', 'terminal' => 'succeeded', 'durationMs' => 8],
        'receipt' => ['executed' => true, 'adapter' => 'fixture'],
    ]);
    $turns->applyAcceptedEvent((string) $parallelC['id'], [
        'status' => 'succeeded',
        'result' => ['text' => 'Fixture reply: parallel-c', 'terminal' => 'succeeded', 'durationMs' => 8],
        'eventId' => 'evt-c-' . $suffix,
    ]);
}
$cancelledTranscript = $turns->messages($sessionB['id'], ['limit' => 20]);
$cancelledAssistant = false;
foreach ($cancelledTranscript['items'] as $item) {
    if (($item['role'] ?? '') === 'assistant' && str_contains((string) ($item['content'] ?? ''), 'cancelled')) {
        $cancelledAssistant = true;
    }
}
expect($cancelledAssistant, 'cancel-active records a truthful cancelled terminal outcome');

$workflow = false;
try {
    $turns->send($sessionB, [
        'text' => 'workflow',
        'selection' => ['kind' => 'workflow', 'mode' => 'agent'],
        'model' => ['id' => 'fixture', 'speed' => 'standard'],
        'attachmentIds' => [],
        'clientMessageId' => 'client-wf-' . $suffix,
        'expectedSessionRevision' => $sessionB['revision'],
    ]);
} catch (InvalidArgumentException $error) {
    $workflow = $error->getMessage() === 'invalid_workflow';
}
expect($workflow, 'workflow selection is rejected');

$unique = false;
try {
    $pdo->prepare('INSERT INTO messages (id, session_id, sequence, role, origin, content, created_at) VALUES (:id, :session_id, 1, :role, :origin, :content, UTC_TIMESTAMP())')
        ->execute([
            'id' => Agentator\Server\Persistence\Ids::uuid(),
            'session_id' => $sessionA['id'],
            'role' => 'owner',
            'origin' => 'manual',
            'content' => 'dup',
        ]);
} catch (Throwable) {
    $unique = true;
}
expect($unique, 'database rejects a duplicate session sequence');

$app = new App($config, $root . '/migrations');
$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Turn HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$httpHeaders = [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'turn-http-' . $suffix,
    Csrf::HEADER => $browser['csrf'],
];
$sessionD = $sessions->create($workspaceId, $workerId, ['title' => 'Turn D ' . $suffix]);
$body = json_encode([
    'text' => 'http prompt',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'http-client-' . $suffix,
    'expectedSessionRevision' => $sessionD['revision'],
], JSON_UNESCAPED_SLASHES);
$createdHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/messages', $httpHeaders, $body ?: '{}');
$replayHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/messages', $httpHeaders, $body ?: '{}');
expect($createdHttp->status === 200 && ($createdHttp->payload['ok'] ?? false) === true, 'HTTP message send succeeds');
expect(($createdHttp->payload['data']['turn']['id'] ?? '') === ($replayHttp->payload['data']['turn']['id'] ?? ''), 'idempotent HTTP send returns the same turn');
expect(isset($createdHttp->payload['data']['session']['scopeSnapshot']), 'HTTP send returns a full session projection');
$sessionRetry = $sessions->create($workspaceId, $workerId, ['title' => 'Turn retry ' . $suffix]);
$retryHeaders = $httpHeaders;
$retryHeaders['Idempotency-Key'] = 'turn-http-retry-' . $suffix;
$failedBody = json_encode([
    'text' => 'retry after blocked send',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'http-retry-client-' . $suffix,
], JSON_UNESCAPED_SLASHES);
$failedHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionRetry['id'] . '/messages', $retryHeaders, $failedBody ?: '{}');
$retryBody = json_encode([
    'text' => 'retry after blocked send',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'http-retry-client-' . $suffix,
    'expectedSessionRevision' => $sessionRetry['revision'],
], JSON_UNESCAPED_SLASHES);
$retriedHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionRetry['id'] . '/messages', $retryHeaders, $retryBody ?: '{}');
expect($failedHttp->status === 400, 'blocked HTTP send returns 400');
expect($retriedHttp->status === 200 && ($retriedHttp->payload['ok'] ?? false) === true, 'retry after a stored 400 is not replayed as the original failure');
$listHeaders = $httpHeaders;
unset($listHeaders['Idempotency-Key'], $listHeaders[Csrf::HEADER], $listHeaders['Content-Type'], $listHeaders['Origin']);
$messagesHttp = $app->handle('GET', '/api/v1/sessions/' . $sessionD['id'] . '/messages', $listHeaders, null, ['REQUEST_URI' => '/api/v1/sessions/' . $sessionD['id'] . '/messages?limit=1']);
expect($messagesHttp->status === 200 && count($messagesHttp->payload['data']['items'] ?? []) === 1, 'HTTP transcript is paginated');
$queueHttp = $app->handle('GET', '/api/v1/sessions/' . $sessionD['id'] . '/queue', $listHeaders);
expect($queueHttp->status === 200 && is_array($queueHttp->payload['data']['pending'] ?? null), 'HTTP queue inspection succeeds');
$editHeaders = $httpHeaders;
$editHeaders['Idempotency-Key'] = 'turn-edit-' . $suffix;
$editHttp = $app->handle('PATCH', '/api/v1/sessions/' . $sessionD['id'] . '/messages', $editHeaders, '{"text":"edited"}');
expect($editHttp->status === 404, 'stored prompts cannot be edited');
$freshD = $sessions->get($sessionD['id']) ?? $sessionD;
$pauseHeaders = $httpHeaders;
$pauseHeaders['Idempotency-Key'] = 'turn-pause-' . $suffix;
$pausedHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/pause', $pauseHeaders, json_encode(['expectedSessionRevision' => $freshD['revision']], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($pausedHttp->status === 200 && ($pausedHttp->payload['data']['state'] ?? '') === 'paused', 'HTTP pause succeeds');
expect(isset($pausedHttp->payload['data']['scopeSnapshot']), 'HTTP pause returns the frozen scope');
$wfHeaders = $httpHeaders;
$wfHeaders['Idempotency-Key'] = 'turn-wf-' . $suffix;
$freshD = $sessions->get($sessionD['id']) ?? $sessionD;
$wfHttp = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/messages', $wfHeaders, json_encode([
    'text' => 'nope',
    'selection' => ['kind' => 'workflow'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'http-wf-' . $suffix,
    'expectedSessionRevision' => $freshD['revision'],
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($wfHttp->status === 422 && ($wfHttp->payload['error']['code'] ?? '') === 'invalid_workflow', 'HTTP workflow selection returns 422');
$workerOnMessages = $app->handle('POST', '/api/v1/sessions/' . $sessionD['id'] . '/messages', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Idempotency-Key' => 'worker-send-' . $suffix,
    'Content-Type' => 'application/json',
], $body ?: '{}');
expect($workerOnMessages->status === 401, 'worker secrets cannot send browser messages');
$cookieOnWorker = $app->handle('POST', '/api/v1/worker/events', [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Idempotency-Key' => 'cookie-event-' . $suffix,
    'Content-Type' => 'application/json',
], '{"events":[]}');
expect($cookieOnWorker->status === 401, 'browser cookies cannot post worker events');

$cursorBefore = (int) $pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
$sessionE = $sessions->create($workspaceId, $workerId, ['title' => 'Turn E ' . $suffix]);
$send($sessionE, 'cursor', 'client-e-' . $suffix);
$cursorAfter = $changes->since($cursorBefore);
expect(count($cursorAfter['items']) >= 1, 'message send commits a change cursor');

$archived = $sessions->patch($sessionA['id'], [
    'expectedRevision' => ($sessions->get($sessionA['id'])['revision'] ?? $sessionA['revision']),
    'archived' => true,
    'confirmArchive' => true,
]);
expect(($archived['archivedAt'] ?? null) !== null, 'session archive remains independent visibility metadata');
$stillThere = $turns->messages($sessionA['id'], ['limit' => 20]);
expect(count($stillThere['items']) >= 1, 'archive does not delete the transcript');

$sessionF = $sessions->create($workspaceId, $workerId, []);
expect(($sessionF['title'] ?? '') === 'Global session', 'untitled global sessions start with the default title');
$send($sessionF, 'Auto title from the first prompt', 'client-f-' . $suffix);
$sessionF = $sessions->get($sessionF['id']) ?? $sessionF;
expect(($sessionF['title'] ?? '') === 'Auto title from the', 'first manual prompt auto-titles a default session');

$sessionG = $sessions->create($workspaceId, $workerId, ['title' => 'Fail path ' . $suffix]);
$failedSend = $send($sessionG, 'FIXTURE_FAIL', 'client-g-' . $suffix);
$sessionG = $sessions->get($sessionG['id']) ?? $sessionG;
$claimedFail = null;
for ($i = 0; $i < 5 && $claimedFail === null; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionG['id']) {
            $claimedFail = $command;
        }
    }
}
expect(is_array($claimedFail), 'failed fixture turn is claimable');
$failEvent = [
    'eventId' => 'evt-fail-' . $suffix,
    'commandId' => $claimedFail['id'],
    'fencingGeneration' => $claimedFail['fencingGeneration'],
    'attempt' => $claimedFail['attempt'],
    'status' => 'failed',
    'result' => ['text' => null, 'error' => 'fixture_failed', 'terminal' => 'failed', 'retryable' => false, 'durationMs' => 15],
    'receipt' => ['executed' => true, 'adapter' => 'fixture'],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $failEvent);
$turns->applyAcceptedEvent((string) $claimedFail['id'], $failEvent);
$failedMessages = $turns->messages($sessionG['id'], ['limit' => 10]);
$failedAssistant = null;
foreach ($failedMessages['items'] as $item) {
    if (($item['role'] ?? '') === 'assistant') {
        $failedAssistant = $item;
    }
}
expect(is_array($failedAssistant) && str_contains((string) ($failedAssistant['content'] ?? ''), 'fixture_failed'), 'failed turn shows the truthful terminal outcome');
expect(($failedAssistant['errorSummary'] ?? '') === 'fixture_failed', 'failed turn keeps a compact error summary');
$sessionG = $sessions->get($sessionG['id']) ?? $sessionG;
expect(($sessionG['state'] ?? '') === 'failed', 'failed turn projects the failed session state');

$sessionH = $sessions->create($workspaceId, $workerId, ['title' => 'Uncertain path ' . $suffix]);
$send($sessionH, 'FIXTURE_UNCERTAIN', 'client-h-' . $suffix);
$claimedUncertain = null;
for ($i = 0; $i < 5 && $claimedUncertain === null; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $sessionH['id']) {
            $claimedUncertain = $command;
        }
    }
}
expect(is_array($claimedUncertain), 'uncertain fixture turn is claimable');
$uncertainEvent = [
    'eventId' => 'evt-uncertain-' . $suffix,
    'commandId' => $claimedUncertain['id'],
    'fencingGeneration' => $claimedUncertain['fencingGeneration'],
    'attempt' => $claimedUncertain['attempt'],
    'status' => 'failed',
    'result' => ['text' => null, 'error' => 'fixture_uncertain', 'terminal' => 'uncertain', 'retryable' => true, 'durationMs' => 18],
    'receipt' => ['executed' => true, 'adapter' => 'fixture'],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $uncertainEvent);
$turns->applyAcceptedEvent((string) $claimedUncertain['id'], $uncertainEvent);
$uncertainQueue = $turns->queue($sessionH['id']);
$uncertainMessages = $turns->messages($sessionH['id'], ['limit' => 10]);
$uncertainAssistant = null;
foreach ($uncertainMessages['items'] as $item) {
    if (($item['role'] ?? '') === 'assistant') {
        $uncertainAssistant = $item;
    }
}
expect(($uncertainAssistant['finalStatus'] ?? '') === 'uncertain', 'uncertain terminal status is preserved');
expect(str_contains((string) ($uncertainAssistant['content'] ?? ''), 'uncertain'), 'uncertain turn shows the truthful terminal outcome');

$nativeSession = $sessions->create($workspaceId, $workerId, ['title' => 'Native ref session']);
$nativeSend = $turns->send($nativeSession, [
    'text' => 'store native ref',
    'clientMessageId' => 'native-' . $suffix,
    'expectedSessionRevision' => $nativeSession['revision'],
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'grok-4.7', 'speed' => 'standard'],
    'attachmentIds' => [],
]);
$nativeClaim = null;
for ($i = 0; $i < 5 && $nativeClaim === null; $i++) {
    foreach ($queue->claim($workerId, (int) $worker['epoch'], 2) as $command) {
        if (($command['payload']['sessionId'] ?? '') === $nativeSession['id']) {
            $nativeClaim = $command;
        }
    }
}
expect(is_array($nativeClaim), 'native ref turn is claimable');
$nativeEvent = [
    'eventId' => 'evt-native-' . $suffix,
    'commandId' => $nativeClaim['id'],
    'fencingGeneration' => $nativeClaim['fencingGeneration'],
    'attempt' => $nativeClaim['attempt'],
    'status' => 'succeeded',
    'result' => [
        'text' => 'STEP09_NATIVE',
        'usage' => ['inputTokens' => 4, 'outputTokens' => 2, 'billedAmount' => null],
        'durationMs' => 12,
        'terminal' => 'succeeded',
        'adapter' => 'acp-stdio',
        'nativeSessionRef' => 'native-session-1',
        'nativeId' => 'native-session-1',
        'stopReason' => 'end_turn',
        'thinking' => 'hidden',
    ],
    'receipt' => ['executed' => true, 'adapter' => 'acp-stdio'],
];
$queue->acceptEvent($workerId, (int) $worker['epoch'], $nativeEvent);
$turns->applyAcceptedEvent((string) $nativeClaim['id'], $nativeEvent);
$nativeFresh = $sessions->get($nativeSession['id']);
$nativeMessages = $turns->messages($nativeSession['id'], ['limit' => 10]);
$nativeAssistant = null;
foreach ($nativeMessages['items'] as $item) {
    if (($item['role'] ?? '') === 'assistant') {
        $nativeAssistant = $item;
    }
}
expect(($nativeFresh['nativeSessionRef'] ?? null) === 'native-session-1', 'native session ref is stored without secrets');
expect(($nativeAssistant['origin'] ?? '') === 'grok', 'production assistant origin is grok');
expect(!str_contains(json_encode($nativeMessages) ?: '', 'hidden'), 'native result still redacts thinking');
unset($failedSend, $uncertainQueue, $nativeSend);
