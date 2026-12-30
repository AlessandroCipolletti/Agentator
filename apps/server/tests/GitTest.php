<?php

declare(strict_types=1);

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\Config;
use Agentator\Server\Interaction\InboxService;
use Agentator\Server\Interaction\InteractionService;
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
    expect(false, 'git tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Git test worker', '0.0.0');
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
    'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'GitRepo'), 0, 32),
    'relativePath' => 'GitRepo',
    'status' => 'available',
]]);
$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$turns = new TurnService($pdo, $changes);
$suffix = substr($enrolled['id'], 0, 8);

$session = $sessions->create($workspaceId, $workerId, ['title' => 'Git partial ' . $suffix]);
$accepted = $turns->send($session, [
    'text' => 'commit both repos',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'git-partial-' . $suffix,
    'expectedSessionRevision' => $session['revision'],
]);
$claimed = $queue->claim($workerId, (int) $worker['epoch'], 1);
$command = null;
foreach ($claimed as $item) {
    if (($item['type'] ?? '') === 'session.turn') {
        $command = $item;
    }
}
expect(is_array($command), 'git receipt turn is claimable');
$gitSummary = [
    'pause' => true,
    'error' => 'partial_git_failure',
    'repos' => [
        [
            'identity' => '/tmp/repo-a.git',
            'baselineHead' => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            'resultingHead' => 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            'branch' => 'step14',
            'remote' => 'origin',
            'outcome' => 'changed',
            'success' => true,
            'pushed' => false,
            'pushSha' => null,
            'error' => null,
            'sessionId' => $session['id'],
            'turnId' => 'turn-a',
            'commandId' => 'command-a',
        ],
        [
            'identity' => '/tmp/repo-b.git',
            'baselineHead' => 'cccccccccccccccccccccccccccccccccccccccc',
            'resultingHead' => 'cccccccccccccccccccccccccccccccccccccccc',
            'branch' => 'step14',
            'remote' => 'origin',
            'outcome' => 'no-op',
            'success' => false,
            'pushed' => false,
            'pushSha' => null,
            'error' => 'missing_receipt',
            'sessionId' => $session['id'],
            'turnId' => 'turn-b',
            'commandId' => 'command-b',
        ],
    ],
];
$event = [
    'eventId' => 'evt-git-' . $suffix,
    'commandId' => $command['id'],
    'fencingGeneration' => $command['fencingGeneration'],
    'attempt' => $command['attempt'],
    'status' => 'failed',
    'result' => [
        'text' => 'Repo A committed. Repo B did not.',
        'error' => 'partial_git_failure',
        'terminal' => 'failed',
        'retryable' => false,
        'gitSummary' => $gitSummary,
        'diff' => 'should-not-store',
    ],
    'receipt' => [
        'executed' => true,
        'gitSummary' => $gitSummary,
    ],
];
$stored = $queue->acceptEvent($workerId, (int) $worker['epoch'], $event);
expect(($stored['accepted'] ?? false) === true, 'partial git failure event is accepted');
$turns->applyAcceptedEvent((string) $command['id'], $event);
$projected = $turns->projection($sessions->get($session['id']) ?? $session);
expect(($projected['state'] ?? '') === 'paused', 'partial multi-repo failure pauses the session');
expect(($projected['blockedReason'] ?? '') === 'partial_git_failure', 'paused session explains the partial git failure');
expect(($projected['gitSummary']['repos'][0]['success'] ?? false) === true, 'successful repo receipt stays visible');
expect(($projected['gitSummary']['repos'][0]['sessionId'] ?? '') === $session['id'] && ($projected['gitSummary']['repos'][0]['commandId'] ?? '') === 'command-a', 'compact git receipts keep session and command linkage');
expect(($projected['gitSummary']['repos'][1]['success'] ?? true) === false, 'failed repo receipt stays visible');
$receipt = $pdo->prepare('SELECT git_summary FROM execution_receipts WHERE command_id = :command_id');
$receipt->execute(['command_id' => $command['id']]);
$storedSummary = json_decode((string) $receipt->fetchColumn(), true);
expect(is_array($storedSummary) && ($storedSummary['error'] ?? '') === 'partial_git_failure', 'execution receipt stores the compact git summary');
$encoded = json_encode($turns->messages($session['id'], ['limit' => 20])) ?: '';
expect(!str_contains($encoded, 'should-not-store'), 'git receipt projection does not store raw diffs');

$sessionDirty = $sessions->create($workspaceId, $workerId, ['title' => 'Git dirty ' . $suffix]);
$turns->send($sessionDirty, [
    'text' => 'edit files',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'git-dirty-' . $suffix,
    'expectedSessionRevision' => $sessionDirty['revision'],
]);
$claimedDirty = $queue->claim($workerId, (int) $worker['epoch'], 1);
$dirtyCommand = null;
foreach ($claimedDirty as $item) {
    if (($item['type'] ?? '') === 'session.turn') {
        $dirtyCommand = $item;
    }
}
expect(is_array($dirtyCommand), 'dirty baseline turn is claimable');
$dirtyEvent = [
    'eventId' => 'evt-dirty-' . $suffix,
    'commandId' => $dirtyCommand['id'],
    'fencingGeneration' => $dirtyCommand['fencingGeneration'],
    'attempt' => $dirtyCommand['attempt'],
    'status' => 'failed',
    'result' => [
        'text' => null,
        'error' => 'dirty_baseline',
        'terminal' => 'failed',
        'retryable' => false,
    ],
    'receipt' => ['executed' => false, 'reason' => 'dirty_baseline'],
];
expect(($queue->acceptEvent($workerId, (int) $worker['epoch'], $dirtyEvent)['accepted'] ?? false) === true, 'dirty baseline event is accepted');
$turns->applyAcceptedEvent((string) $dirtyCommand['id'], $dirtyEvent);
$sessionDirty = $turns->projection($sessions->get($sessionDirty['id']) ?? $sessionDirty);
expect(($sessionDirty['state'] ?? '') === 'paused', 'dirty baseline pauses the session');
expect(($sessionDirty['blockedReason'] ?? '') === 'dirty_baseline', 'dirty baseline is the blocked reason');
$inbox = new InboxService($pdo, $workers);
$dirtyInbox = null;
foreach ($inbox->list(['limit' => 100])['items'] as $item) {
    if (($item['sessionId'] ?? '') === $sessionDirty['id']) {
        $dirtyInbox = $item;
        break;
    }
}
expect(is_array($dirtyInbox) && ($dirtyInbox['blockedReason'] ?? '') === 'dirty_baseline', 'inbox paused row explains the dirty baseline');
$approved = $turns->approveDirtyBaseline($sessionDirty);
expect(($approved['revision'] ?? 0) > (int) $sessionDirty['revision'], 'dirty baseline approval bumps the session revision');
expect(($approved['state'] ?? '') === 'idle', 'dirty baseline approval resumes the paused session');
$control = $turns->controlSince($workerId, 0);
$kinds = array_map(static fn (array $item): string => (string) ($item['kind'] ?? ''), $control);
expect(in_array('approve_dirty_baseline', $kinds, true), 'dirty baseline approval is delivered as a worker control message');

$sessionLock = $sessions->create($workspaceId, $workerId, ['title' => 'Git lock ' . $suffix]);
$turns->send($sessionLock, [
    'text' => 'wait for lock',
    'selection' => ['kind' => 'native', 'mode' => 'agent'],
    'model' => ['id' => 'fixture', 'speed' => 'standard'],
    'attachmentIds' => [],
    'clientMessageId' => 'git-lock-' . $suffix,
    'expectedSessionRevision' => $sessionLock['revision'],
]);
$claimedLock = $queue->claim($workerId, (int) $worker['epoch'], 1);
$lockCommand = null;
foreach ($claimedLock as $item) {
    if (($item['type'] ?? '') === 'session.turn') {
        $lockCommand = $item;
    }
}
expect(is_array($lockCommand), 'lock wait turn is claimable');
$interactions = new InteractionService($pdo, $changes);
$lockWait = $interactions->acceptLockEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'evt-lock-wait-' . $suffix,
    'commandId' => $lockCommand['id'],
    'fencingGeneration' => $lockCommand['fencingGeneration'],
    'attempt' => $lockCommand['attempt'],
    'status' => 'repository_lock_wait',
]);
expect(($lockWait['accepted'] ?? false) === true, 'repository lock wait event is accepted');
$projectedLock = $turns->projection($sessions->get($sessionLock['id']) ?? $sessionLock);
expect(($projectedLock['blockedReason'] ?? '') === 'repository_lock', 'lock wait is visible on the session');
$lockReady = $interactions->acceptLockEvent($workerId, (int) $worker['epoch'], [
    'eventId' => 'evt-lock-ready-' . $suffix,
    'commandId' => $lockCommand['id'],
    'fencingGeneration' => $lockCommand['fencingGeneration'],
    'attempt' => $lockCommand['attempt'],
    'status' => 'repository_lock_ready',
]);
expect(($lockReady['accepted'] ?? false) === true, 'repository lock ready event is accepted');
$projectedReady = $turns->projection($sessions->get($sessionLock['id']) ?? $sessionLock);
expect(($projectedReady['blockedReason'] ?? '') !== 'repository_lock', 'lock ready clears the wait explanation');
$cancelLock = [
    'eventId' => 'evt-lock-cancel-' . $suffix,
    'commandId' => $lockCommand['id'],
    'fencingGeneration' => $lockCommand['fencingGeneration'],
    'attempt' => $lockCommand['attempt'],
    'status' => 'cancelled',
    'result' => ['text' => null, 'error' => 'cancelled', 'terminal' => 'cancelled', 'retryable' => false],
    'receipt' => ['executed' => false, 'reason' => 'cancelled'],
];
expect(($queue->acceptEvent($workerId, (int) $worker['epoch'], $cancelLock)['accepted'] ?? false) === true, 'lock wait fixture turn can be cancelled');
$turns->applyAcceptedEvent((string) $lockCommand['id'], $cancelLock);
expect(($accepted['turn']['id'] ?? '') !== '', 'git test created a turn');
