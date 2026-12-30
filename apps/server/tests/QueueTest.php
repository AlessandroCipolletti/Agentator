<?php

declare(strict_types=1);

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Queue\CommandQueue;
use Agentator\Server\Workspace\InventoryService;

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
    expect(false, 'queue tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Queue test worker', '0.0.0');
$workerRow = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
expect(is_array($workerRow), 'enrolled worker authenticates for queue tests');
$workerId = (string) $workerRow['id'];

$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);

$first = $queue->enqueue($workerId, 'fixture.echo', ['message' => 'one'], 'queue-test-' . $enrolled['id']);
$replay = $queue->enqueue($workerId, 'fixture.echo', ['message' => 'one'], 'queue-test-' . $enrolled['id']);
expect(($first['id'] ?? '') === ($replay['id'] ?? ''), 'enqueue dedup returns the same command');

$claimedA = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
$claimedB = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
expect(count($claimedA) === 1, 'first claim takes the queued command');
expect($claimedB === [], 'second claim cannot take the same command');

$command = $claimedA[0];
expect($queue->renew($workerId, (string) $command['id'], (int) $command['fencingGeneration']) === true, 'lease renew accepts the current fence');
expect($queue->renew($workerId, (string) $command['id'], 999) === false, 'lease renew rejects a stale fence');

$event = [
    'eventId' => 'evt-' . $enrolled['id'],
    'commandId' => $command['id'],
    'fencingGeneration' => $command['fencingGeneration'],
    'attempt' => $command['attempt'],
    'status' => 'succeeded',
    'result' => ['message' => 'one'],
    'receipt' => ['executed' => true],
];
$accepted = $queue->acceptEvent($workerId, (int) $workerRow['epoch'], $event);
$duplicate = $queue->acceptEvent($workerId, (int) $workerRow['epoch'], $event);
expect(($accepted['accepted'] ?? false) === true && ($accepted['duplicate'] ?? true) === false, 'first event is accepted');
expect(($duplicate['accepted'] ?? false) === true && ($duplicate['duplicate'] ?? false) === true, 'replayed event is idempotent');
expect(($accepted['eventId'] ?? '') === $event['eventId'] && ($duplicate['eventId'] ?? '') === $event['eventId'], 'event results echo the event id for lost-ack replay');

$stale = $queue->enqueue($workerId, 'fixture.echo', ['message' => 'stale'], 'queue-stale-' . $enrolled['id']);
$claimedStale = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
$workers->heartbeat($workerRow, ['start' => true, 'version' => '0.0.0']);
$freshWorker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
$staleEvent = $queue->acceptEvent($workerId, (int) $workerRow['epoch'], [
    'eventId' => 'evt-stale-' . $enrolled['id'],
    'commandId' => $claimedStale[0]['id'] ?? $stale['id'],
    'fencingGeneration' => $claimedStale[0]['fencingGeneration'] ?? 1,
    'attempt' => $claimedStale[0]['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => [],
    'receipt' => [],
]);
expect(($staleEvent['accepted'] ?? true) === false && ($staleEvent['reason'] ?? '') === 'stale_epoch', 'stale epoch cannot post an authoritative result');

$published = $inventory->publish($workerId, [[
    'stableRootId' => 'abc123',
    'relativePath' => 'RepoA',
    'status' => 'available',
]]);
expect(($published['folderCount'] ?? 0) === 1, 'inventory publish stores folder metadata');
$inventory->publish($workerId, [[
    'stableRootId' => 'def456',
    'relativePath' => 'RepoB',
    'status' => 'available',
]]);
$afterMissing = $inventory->folders($workerId, null, 50);
$repoAGone = true;
foreach ($afterMissing as $folder) {
    if (($folder['relativePath'] ?? '') === 'RepoA') {
        $repoAGone = false;
    }
}
expect($repoAGone, 'unreferenced inventory rows leave the list when they are no longer published');
$inventory->publish($workerId, [
    ['stableRootId' => 'deep1', 'relativePath' => 'Me', 'status' => 'available'],
    ['stableRootId' => 'deep2', 'relativePath' => 'Me/Agentator', 'status' => 'available'],
    ['stableRootId' => 'deep3', 'relativePath' => 'Me/Agentator/apps', 'status' => 'available'],
]);
$inventory->publish($workerId, [
    ['stableRootId' => 'deep1', 'relativePath' => 'Me', 'status' => 'available'],
    ['stableRootId' => 'deep2', 'relativePath' => 'Me/Agentator', 'status' => 'available'],
]);
$afterDeep = $inventory->folders($workerId, null, 50);
$deepGone = true;
foreach ($afterDeep as $folder) {
    if (($folder['relativePath'] ?? '') === 'Me/Agentator/apps') {
        $deepGone = false;
    }
}
expect($deepGone, 'unreferenced folders deeper than two levels leave the inventory');

$inventory->publish($workerId, [[
    'stableRootId' => 'ghost999',
    'relativePath' => 'GhostRepo',
    'status' => 'unavailable',
]]);
$ghostListed = false;
foreach ($inventory->folders($workerId, null, 50) as $folder) {
    if (($folder['relativePath'] ?? '') === 'GhostRepo') {
        $ghostListed = true;
    }
}
expect($ghostListed === false, 'unreferenced unavailable folders are purged and omitted from the folder list');

$app = new App($config, $root . '/migrations');
$workerHeaders = [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'queue-heartbeat-start',
];
$startBeat = $app->handle('POST', '/api/v1/worker/heartbeat', $workerHeaders, '{"start":true,"version":"0.0.0"}');
$changesBefore = (int) $pdo->query("SELECT COUNT(*) FROM changes WHERE entity_type = 'worker'")->fetchColumn();
$workerHeaders['Idempotency-Key'] = 'queue-heartbeat-again';
$againBeat = $app->handle('POST', '/api/v1/worker/heartbeat', $workerHeaders, '{"start":false,"version":"0.0.0"}');
$changesAfter = (int) $pdo->query("SELECT COUNT(*) FROM changes WHERE entity_type = 'worker'")->fetchColumn();
expect($startBeat->status === 200 && $againBeat->status === 200, 'worker heartbeats succeed');
expect($changesAfter === $changesBefore, 'routine heartbeats do not flood the change log');
$pdo->prepare("UPDATE workers SET heartbeat_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 20 SECOND) WHERE id = :id")->execute(['id' => $workerId]);
$staleClaimHeaders = $workerHeaders;
$staleClaimHeaders['Idempotency-Key'] = 'queue-claim-stale';
$staleClaim = $app->handle('POST', '/api/v1/worker/claim', $staleClaimHeaders, '{"limit":1}');
expect($staleClaim->status === 409, 'claim is refused while the worker is stale');
$workerHeaders['Idempotency-Key'] = 'queue-heartbeat-online';
$onlineBeat = $app->handle('POST', '/api/v1/worker/heartbeat', $workerHeaders, '{"start":false,"version":"0.0.0"}');
expect($onlineBeat->status === 200, 'heartbeat restores online reachability');

$cursor = $changes->since(0);
expect(($cursor['resyncRequired'] ?? true) === false && count($cursor['items']) > 0, 'change cursor returns compact updates');

$leaseCmd = $queue->enqueue($workerId, 'fixture.echo', ['message' => 'lease'], 'queue-lease-' . $enrolled['id']);
$claimedLease = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
$pdo->prepare("UPDATE commands SET lease_expires_at = '2000-01-01 00:00:00' WHERE id = :id")->execute(['id' => $claimedLease[0]['id'] ?? $leaseCmd['id']]);
$queue->expireLeases();
$reclaimed = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
expect(($reclaimed[0]['id'] ?? '') === ($claimedLease[0]['id'] ?? ''), 'expired lease returns the command to the queue');
expect((int) ($reclaimed[0]['fencingGeneration'] ?? 0) > (int) ($claimedLease[0]['fencingGeneration'] ?? 0), 'reclaim increments the fencing generation');

$recovered = $queue->reconcile($workerId, (int) $workerRow['epoch'], [[
    'commandId' => $reclaimed[0]['id'] ?? '',
    'event' => [
        'eventId' => 'evt-recover-' . $enrolled['id'],
        'commandId' => $reclaimed[0]['id'] ?? '',
        'fencingGeneration' => $claimedLease[0]['fencingGeneration'] ?? 1,
        'attempt' => $claimedLease[0]['attempt'] ?? 1,
        'status' => 'succeeded',
        'result' => ['message' => 'lease'],
        'receipt' => ['executed' => true],
    ],
]]);
expect(($recovered[0]['recovered'] ?? false) === true && ($recovered[0]['serverStatus'] ?? '') === 'succeeded', 'reconcile accepts an earlier receipt after lease expiry');

$pdoB = Database::connect($config);
$queueB = new CommandQueue($pdoB, new ChangeLog($pdoB));
$concurrent = $queue->enqueue($workerId, 'fixture.echo', ['message' => 'concurrent'], 'queue-concurrent-' . $enrolled['id']);
$claimOne = $queue->claim($workerId, (int) $workerRow['epoch'], 1);
$claimTwo = $queueB->claim($workerId, (int) $workerRow['epoch'], 1);
expect(count($claimOne) === 1 && $claimTwo === [], 'concurrent claim lets only one connection win');
$queue->acceptEvent($workerId, (int) $workerRow['epoch'], [
    'eventId' => 'evt-concurrent-' . $enrolled['id'],
    'commandId' => $claimOne[0]['id'] ?? $concurrent['id'],
    'fencingGeneration' => $claimOne[0]['fencingGeneration'] ?? 1,
    'attempt' => $claimOne[0]['attempt'] ?? 1,
    'status' => 'succeeded',
    'result' => [],
    'receipt' => [],
]);

for ($i = 0; $i < 1005; $i++) {
    $changes->append('command', $workerId, $i + 1, 'trim');
}
$staleCursor = $changes->since(1);
expect(($staleCursor['resyncRequired'] ?? false) === true, 'stale change cursor requires a full resync');

$wide = [];
for ($i = 0; $i < 501; $i++) {
    $wide[] = ['stableRootId' => 'wide' . $i, 'relativePath' => 'Wide' . $i, 'status' => 'available'];
}
$widePublished = $inventory->publish($workerId, $wide);
expect(($widePublished['folderCount'] ?? 0) === 501, 'inventory publish accepts more than 500 folders');

$tooMany = [];
for ($i = 0; $i < 5001; $i++) {
    $tooMany[] = ['stableRootId' => 'id' . $i, 'relativePath' => 'Folder' . $i, 'status' => 'available'];
}
$oversized = false;
try {
    $inventory->publish($workerId, $tooMany);
} catch (InvalidArgumentException) {
    $oversized = true;
}
expect($oversized, 'oversized inventory payload is rejected');

$cookieOnWorker = $app->handle('POST', '/api/v1/worker/heartbeat', [
    'Cookie' => 'agentator_session=fake',
    'Idempotency-Key' => 'queue-cookie',
    'Content-Type' => 'application/json',
], '{"start":false}');
expect($cookieOnWorker->status === 401, 'browser cookie is rejected on worker heartbeat');

$unauthorized = false;
try {
    $queue->enqueue($workerId, 'shell.exec', ['cmd' => 'id'], 'queue-shell-' . $enrolled['id']);
} catch (InvalidArgumentException) {
    $unauthorized = true;
}
expect($unauthorized, 'unauthorized command types are rejected');

$workers->revoke($enrolled['installationId']);
