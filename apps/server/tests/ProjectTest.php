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
use Agentator\Server\Workspace\InventoryService;
use Agentator\Server\Workspace\ProjectService;
use Agentator\Server\Workspace\WorkspaceCommand;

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
    expect(false, 'project tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Project test worker', '0.0.0');
$worker = $workers->authenticate([
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
$workerId = (string) $worker['id'];
$changes = new ChangeLog($pdo);
$queue = new CommandQueue($pdo, $changes);
$inventory = new InventoryService($pdo, $changes);
$queue->ensureWorkspace($workerId);
$workspaceId = $inventory->workspaceId($workerId);
$names = ['Payvora', 'Filevora', 'SharedUI', 'NewApp', 'Fourth'];
$folders = [];
foreach ($names as $name) {
    $folders[] = [
        'stableRootId' => substr(hash('sha256', $enrolled['id'] . $name), 0, 32),
        'relativePath' => $name,
        'status' => 'available',
    ];
}
$inventory->publish($workerId, $folders);
$stored = $inventory->folders($workerId, null, 20);
$byPath = [];
foreach ($stored as $folder) {
    $byPath[$folder['relativePath']] = $folder;
}

function root(array $byPath, string $path, string $access, bool $primary): array
{
    return [
        'folderId' => $byPath[$path]['id'],
        'access' => $access,
        'primary' => $primary,
    ];
}

$projects = new ProjectService($pdo, $changes, $inventory);
$sessions = new ConversationService($pdo, $changes, $projects, $inventory, $workers);
$suffix = substr($enrolled['id'], 0, 8);

$projectA = $projects->create($workspaceId, [
    'name' => 'New application ' . $suffix,
    'instruction' => 'keep the scope',
    'defaults' => ['model' => 'grok-4.7', 'mode' => 'agent', 'concurrency' => 1],
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [
        root($byPath, 'NewApp', 'read_write', true),
        root($byPath, 'Payvora', 'read_only', false),
        root($byPath, 'Filevora', 'read_only', false),
    ],
]);
$projectB = $projects->create($workspaceId, [
    'name' => 'Cross-library refactor ' . $suffix,
    'primaryFolderId' => $byPath['Payvora']['id'],
    'roots' => [
        root($byPath, 'Payvora', 'read_write', true),
        root($byPath, 'Filevora', 'read_write', false),
        root($byPath, 'SharedUI', 'read_write', false),
    ],
]);
$projectC = $projects->create($workspaceId, [
    'name' => 'Four root ' . $suffix,
    'primaryFolderId' => $byPath['Fourth']['id'],
    'roots' => [
        root($byPath, 'Fourth', 'read_write', true),
        root($byPath, 'Payvora', 'read_only', false),
        root($byPath, 'Filevora', 'read_only', false),
        root($byPath, 'SharedUI', 'read_only', false),
    ],
]);
$cursorBefore = (int) $pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
$cursorProject = $projects->create($workspaceId, [
    'name' => 'Cursor project ' . $suffix,
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [root($byPath, 'NewApp', 'read_write', true)],
]);
$cursorAfter = $changes->since($cursorBefore);
expect(
    count(array_filter($cursorAfter['items'], static fn (array $item): bool => ($item['entityId'] ?? '') === $cursorProject['id'])) === 1,
    'project create commits a change cursor in the same write',
);
expect(count($projectC['roots']) === 4, 'four-root project is stored');
expect(count($projectA['roots']) === 3 && count($projectB['roots']) === 3, 'overlapping projects keep independent roots');

$sessionCursorBefore = (int) $pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
$sessionB = $sessions->create($workspaceId, $workerId, ['projectId' => $projectB['id'], 'title' => 'B one']);
$sessionCursorAfter = $changes->since($sessionCursorBefore);
expect(
    count(array_filter($sessionCursorAfter['items'], static fn (array $item): bool => ($item['entityId'] ?? '') === $sessionB['id'])) === 1,
    'session create commits a change cursor in the same write',
);
$sessionB2 = $sessions->create($workspaceId, $workerId, ['projectId' => $projectB['id'], 'title' => 'B two']);
$pathsB = array_column($sessionB['scopeSnapshot']['roots'], 'relativePath');
$pathsB2 = array_column($sessionB2['scopeSnapshot']['roots'], 'relativePath');
sort($pathsB);
sort($pathsB2);
expect($pathsB === ['Filevora', 'Payvora', 'SharedUI'] && $pathsB === $pathsB2, 'new Project B sessions receive the same exact roots');
expect($sessionB['scopeSnapshot']['primaryRootId'] === $byPath['Payvora']['id'], 'primary root is the project primary, not the workspace');
expect($sessionB['nativeSessionRef'] === null && $sessionB['state'] === 'idle', 'new sessions retain no previous chat or native handle');
expect(($sessionB['scopeSnapshot']['schemaVersion'] ?? null) === 1 && is_array($sessionB['scopeSnapshot']['roots'] ?? null), 'session snapshots are schema-validated');
expect(($sessionB['scopeSnapshot']['projectName'] ?? null) === $projectB['name'], 'project session snapshot stores the project name for plan folders');

$autoTitle = $sessions->create($workspaceId, $workerId, ['firstPrompt' => str_repeat('prompt ', 20)]);
expect(strlen((string) $autoTitle['title']) <= 80 && $autoTitle['title'] !== 'New session', 'auto-title truncates the first prompt without an LLM');
$global = $sessions->create($workspaceId, $workerId, ['title' => 'Global ' . $suffix]);
expect($global['projectId'] === null && $global['scopeSnapshot']['kind'] === 'global', 'global session exists');
expect($global['scopeSnapshot']['primaryRootId'] === $workspaceId, 'global snapshot uses the workspace id');
$projectPaths = array_column($sessionB['scopeSnapshot']['roots'], 'relativePath');
expect(!in_array('.', $projectPaths, true) && $sessionB['scopeSnapshot']['kind'] === 'project', 'project sessions do not receive the global workspace root');

$renamed = $projects->patch($projectA['id'], [
    'expectedRevision' => $projectA['revision'],
    'name' => 'Renamed application ' . $suffix,
    'sortOrder' => 40,
]);
$unchanged = $sessions->get($sessionB['id']);
expect($renamed['name'] !== $projectA['name'] && (int) $renamed['sortOrder'] === 40, 'rename and reorder are stored');
expect(json_encode($unchanged['scopeSnapshot']) === json_encode($sessionB['scopeSnapshot']), 'project edits do not widen an existing session');
$renamedRoots = array_column($renamed['roots'], 'folderId');
$originalRoots = array_column($projectA['roots'], 'folderId');
sort($renamedRoots);
sort($originalRoots);
expect($renamedRoots === $originalRoots, 'rename and reorder leave folder ids unchanged');

$widened = $projects->patch($projectB['id'], [
    'expectedRevision' => $projectB['revision'],
    'primaryFolderId' => $byPath['Payvora']['id'],
    'roots' => [
        root($byPath, 'Payvora', 'read_write', true),
        root($byPath, 'Filevora', 'read_write', false),
        root($byPath, 'SharedUI', 'read_write', false),
        root($byPath, 'NewApp', 'read_only', false),
    ],
]);
$stillFrozen = $sessions->get($sessionB['id']);
expect(count($widened['roots']) === 4 && count($stillFrozen['scopeSnapshot']['roots']) === 3, 'live session snapshot stays frozen after root edits');
expect((int) $widened['scopeRevision'] > (int) $projectB['scopeRevision'], 'root edits increment scope revision');

$archived = $projects->patch($projectA['id'], ['expectedRevision' => $renamed['revision'], 'archived' => true]);
$projectSessions = $pdo->prepare('SELECT COUNT(*) FROM sessions WHERE project_id = :id');
$projectSessions->execute(['id' => $projectA['id']]);
$beforeArchiveSessions = (int) $projectSessions->fetchColumn();
$restored = $projects->patch($projectA['id'], ['expectedRevision' => $archived['revision'], 'archived' => false]);
$projectSessions->execute(['id' => $projectA['id']]);
expect($archived['archivedAt'] !== null && $restored['archivedAt'] === null, 'project archive is reversible');
expect((int) $projectSessions->fetchColumn() === $beforeArchiveSessions, 'project archive does not delete session history');

$sessionArchived = $sessions->patch($sessionB['id'], ['expectedRevision' => $sessionB['revision'], 'archived' => true]);
$sessionRestored = $sessions->patch($sessionB['id'], ['expectedRevision' => $sessionArchived['revision'], 'archived' => false]);
expect($sessionArchived['archivedAt'] !== null && $sessionRestored['archivedAt'] === null, 'session archive is reversible');

$offlineRebind = false;
try {
    $sessions->patch($sessionB2['id'], ['expectedRevision' => $sessionB2['revision'], 'rebind' => true]);
} catch (InvalidArgumentException $error) {
    $offlineRebind = $error->getMessage() === 'rebind_requires_worker';
}
expect($offlineRebind, 'idle rebind fails closed while the worker is offline');
$workers->heartbeat($worker, ['start' => false, 'version' => '0.0.0'], $changes);
$freshSessionB = $sessions->get($sessionB['id']);
$rebound = $sessions->patch($sessionB['id'], ['expectedRevision' => $freshSessionB['revision'], 'rebind' => true]);
expect((int) $rebound['revision'] > (int) $freshSessionB['revision'], 'idle rebind succeeds while the worker is online');
expect(count($rebound['scopeSnapshot']['roots']) === 4, 'successful rebind captures the current project roots');

$inventory->publish($workerId, array_values(array_filter($folders, static fn (array $folder): bool => $folder['relativePath'] !== 'SharedUI')));
$broken = false;
try {
    $sessions->create($workspaceId, $workerId, ['projectId' => $widened['id']]);
} catch (InvalidArgumentException) {
    $broken = true;
}
expect($broken, 'missing roots fail closed for a new session');
$rebindFailed = false;
try {
    $sessions->patch($sessionB2['id'], ['expectedRevision' => $sessionB2['revision'], 'rebind' => true]);
} catch (InvalidArgumentException) {
    $rebindFailed = true;
}
expect($rebindFailed, 'idle rebind fails closed when a root moved');

$running = $pdo->prepare("UPDATE sessions SET state = 'running' WHERE id = :id");
$running->execute(['id' => $sessionB2['id']]);
$confirmRequired = false;
try {
    $fresh = $sessions->get($sessionB2['id']);
    $sessions->patch($sessionB2['id'], ['expectedRevision' => $fresh['revision'], 'archived' => true]);
} catch (InvalidArgumentException) {
    $confirmRequired = true;
}
expect($confirmRequired, 'archiving a running session requires confirmation');

$page = $sessions->list($workspaceId, ['limit' => 1, 'archive' => 'all']);
expect(count($page['items']) === 1 && is_string($page['nextCursor']), 'session history is paginated');

$stale = false;
try {
    $projects->patch($projectC['id'], ['expectedRevision' => ((int) $projectC['revision']) + 7, 'name' => 'stale']);
} catch (RuntimeException $error) {
    $stale = $error->getMessage() === 'conflict';
}
expect($stale, 'stale expectedRevision is rejected');

$primaryRejected = false;
try {
    $projects->create($workspaceId, [
        'name' => 'Bad primary ' . $suffix,
        'roots' => [root($byPath, 'Payvora', 'read_only', true)],
    ]);
} catch (InvalidArgumentException) {
    $primaryRejected = true;
}
expect($primaryRejected, 'exactly one writable primary root is required');

$duplicatePrimary = false;
try {
    $insertPrimary = $pdo->prepare(
        'INSERT INTO project_roots (project_id, folder_id, permissions, is_primary) VALUES (:project_id, :folder_id, :permissions, 1)'
    );
    $insertPrimary->execute([
        'project_id' => $projectC['id'],
        'folder_id' => $byPath['NewApp']['id'],
        'permissions' => 'read_write',
    ]);
} catch (Throwable) {
    $duplicatePrimary = true;
}
expect($duplicatePrimary, 'database rejects a second primary root');

$manyFolders = $folders;
for ($i = 0; $i < 17; $i++) {
    $manyFolders[] = [
        'stableRootId' => substr(hash('sha256', $enrolled['id'] . 'Extra' . $i), 0, 32),
        'relativePath' => 'Extra' . $i,
        'status' => 'available',
    ];
}
$inventory->publish($workerId, $manyFolders);
$wideStored = $inventory->folders($workerId, null, 50);
$tooManyRoots = [];
foreach (array_slice($wideStored, 0, 17) as $index => $folder) {
    $tooManyRoots[] = [
        'folderId' => $folder['id'],
        'access' => $index === 0 ? 'read_write' : 'read_only',
        'primary' => $index === 0,
    ];
}
$tooMany = false;
try {
    $projects->create($workspaceId, [
        'name' => 'Too many roots ' . $suffix,
        'primaryFolderId' => $tooManyRoots[0]['folderId'],
        'roots' => $tooManyRoots,
    ]);
} catch (InvalidArgumentException $error) {
    $tooMany = $error->getMessage() === 'too_many_roots';
}
expect($tooMany, 'projects reject more than sixteen roots');
$wideGlobal = $sessions->create($workspaceId, $workerId, ['title' => 'Wide global ' . $suffix]);
expect(count($wideGlobal['scopeSnapshot']['roots']) >= 17, 'global snapshot can include more than sixteen folders');
$inventory->publish($workerId, $folders);

$queued = $queue->enqueue($workerId, WorkspaceCommand::CREATE, WorkspaceCommand::validate(WorkspaceCommand::CREATE, ['destination' => 'NewFolder']), 'create-' . $suffix);
$clone = $queue->enqueue($workerId, WorkspaceCommand::CLONE, WorkspaceCommand::validate(WorkspaceCommand::CLONE, [
    'destination' => 'Cloned',
    'url' => 'https://github.com/example/repo.git',
]), 'clone-' . $suffix);
$claimed = $queue->claim($workerId, (int) $worker['epoch'], 5);
$claimedIds = array_column($claimed, 'id');
expect(in_array($queued['id'], $claimedIds, true) && in_array($clone['id'], $claimedIds, true), 'create and clone are claimable for worker execution');
$projectScoped = false;
try {
    WorkspaceCommand::validate(WorkspaceCommand::CREATE, ['destination' => 'ProjectFolder', 'scopeKind' => 'project']);
} catch (InvalidArgumentException $error) {
    $projectScoped = $error->getMessage() === 'project_scope_forbidden';
}
expect($projectScoped, 'project-scoped create is rejected');

$badUrl = false;
try {
    WorkspaceCommand::validate(WorkspaceCommand::CLONE, ['destination' => '../escape', 'url' => 'https://evil.example/repo.git']);
} catch (InvalidArgumentException) {
    $badUrl = true;
}
expect($badUrl, 'clone destinations and hosts fail closed');

$app = new App($config, $root . '/migrations');
$cookieOnProject = $app->handle('GET', '/api/v1/projects', [
    'Cookie' => 'agentator_session=fake',
]);
expect($cookieOnProject->status === 401, 'browser routes still require owner login');
$workerOnProject = $app->handle('GET', '/api/v1/projects', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
expect($workerOnProject->status === 401, 'worker secrets cannot read project routes');

$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Project HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$httpHeaders = [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'project-http-' . $suffix,
    Csrf::HEADER => $browser['csrf'],
];
$createBody = json_encode([
    'name' => 'HTTP project ' . $suffix,
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [root($byPath, 'NewApp', 'read_write', true)],
], JSON_UNESCAPED_SLASHES);
$createdHttp = $app->handle('POST', '/api/v1/projects', $httpHeaders, $createBody ?: '{}');
$replayHttp = $app->handle('POST', '/api/v1/projects', $httpHeaders, $createBody ?: '{}');
expect($createdHttp->status === 200 && ($createdHttp->payload['ok'] ?? false) === true, 'HTTP project create succeeds');
expect(($createdHttp->payload['data']['id'] ?? '') === ($replayHttp->payload['data']['id'] ?? ''), 'idempotent project create returns the same id');
$conflictHeaders = $httpHeaders;
$conflictHeaders['Idempotency-Key'] = 'project-http-' . $suffix;
$conflictBody = json_encode([
    'name' => 'HTTP project conflict ' . $suffix,
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [root($byPath, 'NewApp', 'read_write', true)],
], JSON_UNESCAPED_SLASHES);
$conflictHttp = $app->handle('POST', '/api/v1/projects', $conflictHeaders, $conflictBody ?: '{}');
expect($conflictHttp->status === 409, 'idempotency key reuse with a different body is rejected');
$listHeaders = $httpHeaders;
unset($listHeaders['Idempotency-Key'], $listHeaders[Csrf::HEADER], $listHeaders['Content-Type'], $listHeaders['Origin']);
$pageHttp = $app->handle('GET', '/api/v1/projects', $listHeaders, null, ['REQUEST_URI' => '/api/v1/projects?limit=1&archive=all']);
expect($pageHttp->status === 200 && count($pageHttp->payload['data']['items'] ?? []) === 1, 'HTTP project list is paginated');
expect(is_array($pageHttp->payload['data']['items'][0]['roots'] ?? null), 'project list includes roots');
$foreignWorkspace = $app->handle('GET', '/api/v1/projects', $listHeaders, null, ['REQUEST_URI' => '/api/v1/projects?workspaceId=00000000-0000-4000-8000-000000000099']);
expect($foreignWorkspace->status === 403, 'project list rejects a foreign workspace filter');
$staleHeaders = $httpHeaders;
$staleHeaders['Idempotency-Key'] = 'project-stale-' . $suffix;
$staleHttp = $app->handle(
    'PATCH',
    '/api/v1/projects/' . $projectC['id'],
    $staleHeaders,
    json_encode(['expectedRevision' => 99, 'name' => 'stale-http'], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($staleHttp->status === 409, 'stale expectedRevision returns 409');
$unknownHeaders = $httpHeaders;
$unknownHeaders['Idempotency-Key'] = 'project-unknown-' . $suffix;
$unknownHttp = $app->handle('POST', '/api/v1/projects', $unknownHeaders, json_encode([
    'name' => 'Unknown folder ' . $suffix,
    'roots' => [['folderId' => '00000000-0000-4000-8000-000000000000', 'access' => 'read_write', 'primary' => true]],
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($unknownHttp->status === 400, 'unknown folder ids are rejected');
$longHeaders = $httpHeaders;
$longHeaders['Idempotency-Key'] = 'project-long-' . $suffix;
$longHttp = $app->handle('POST', '/api/v1/projects', $longHeaders, json_encode([
    'name' => str_repeat('n', 192),
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [root($byPath, 'NewApp', 'read_write', true)],
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($longHttp->status === 400, 'oversized project names are rejected');
$instructionHeaders = $httpHeaders;
$instructionHeaders['Idempotency-Key'] = 'project-instruction-' . $suffix;
$instructionHttp = $app->handle('POST', '/api/v1/projects', $instructionHeaders, json_encode([
    'name' => 'Long instruction ' . $suffix,
    'instruction' => str_repeat('i', 2001),
    'primaryFolderId' => $byPath['NewApp']['id'],
    'roots' => [root($byPath, 'NewApp', 'read_write', true)],
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($instructionHttp->status === 400, 'oversized project instructions are rejected');
$folderHeaders = $httpHeaders;
$folderHeaders['Idempotency-Key'] = 'create-folder-' . $suffix;
$queuedHttp = $app->handle('POST', '/api/v1/workspace/create-folder', $folderHeaders, json_encode(['destination' => 'QueuedFolder' . $suffix], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($queuedHttp->status === 200 && ($queuedHttp->payload['data']['executed'] ?? true) === false, 'create-folder is queued for worker execution');
expect(($queuedHttp->payload['data']['command']['status'] ?? '') === 'queued', 'create-folder command remains queued until claimed');
expect(($queuedHttp->payload['data']['command']['payload']['authorized'] ?? false) === true, 'create-folder records owner authorization');
$cloneHeaders = $httpHeaders;
$cloneHeaders['Idempotency-Key'] = 'clone-repo-' . $suffix;
$cloneHttp = $app->handle('POST', '/api/v1/workspace/clone', $cloneHeaders, json_encode([
    'destination' => 'QueuedClone' . $suffix,
    'url' => 'https://github.com/example/repo.git',
], JSON_UNESCAPED_SLASHES) ?: '{}');
expect($cloneHttp->status === 200 && ($cloneHttp->payload['data']['executed'] ?? true) === false, 'clone is queued for worker execution');
expect(($cloneHttp->payload['data']['command']['status'] ?? '') === 'queued', 'clone command remains queued until claimed');
$sessionHeaders = $httpHeaders;
$sessionHeaders['Idempotency-Key'] = 'session-http-' . $suffix;
$sessionBody = json_encode(['projectId' => $projectA['id'], 'title' => 'HTTP session ' . $suffix], JSON_UNESCAPED_SLASHES);
$createdSession = $app->handle('POST', '/api/v1/sessions', $sessionHeaders, $sessionBody ?: '{}');
$replaySession = $app->handle('POST', '/api/v1/sessions', $sessionHeaders, $sessionBody ?: '{}');
expect($createdSession->status === 200 && ($createdSession->payload['ok'] ?? false) === true, 'HTTP session create succeeds');
expect(($createdSession->payload['data']['id'] ?? '') === ($replaySession->payload['data']['id'] ?? ''), 'idempotent session create returns the same id');
$sessionConflictHeaders = $sessionHeaders;
$sessionConflictBody = json_encode(['projectId' => $projectA['id'], 'title' => 'HTTP session conflict ' . $suffix], JSON_UNESCAPED_SLASHES);
$sessionConflict = $app->handle('POST', '/api/v1/sessions', $sessionConflictHeaders, $sessionConflictBody ?: '{}');
expect($sessionConflict->status === 409, 'session idempotency key reuse with a different body is rejected');

$workers->revoke($enrolled['installationId']);
