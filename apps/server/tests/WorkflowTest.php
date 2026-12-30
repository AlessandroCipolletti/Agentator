<?php

declare(strict_types=1);

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\Csrf;
use Agentator\Server\Auth\SessionService as AuthSessionService;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Http\App;
use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Workflow\WorkflowInvalidException;
use Agentator\Server\Workflow\WorkflowService;
use Agentator\Server\Workflow\WorkflowValidator;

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
    expect(false, 'workflow tests require a valid local .env');
    return;
}

$pdo = Database::connect($config);
$migrator = new Migrator($pdo, $root . '/migrations');
$migrator->migrate();
$changes = new ChangeLog($pdo);
$workflows = new WorkflowService($pdo, $changes);
$fixtureRoot = dirname($root, 2) . '/packages/contracts/fixtures/workflows';
$index = json_decode((string) file_get_contents($fixtureRoot . '/index.json'), true);
expect(is_array($index), 'shared workflow fixture index loads');

$migrationSql = (string) file_get_contents($root . '/migrations/20261226_0012_workflow_definitions.sql');
expect(!str_contains(strtolower($migrationSql), 'insert into workflow_'), 'workflow migration inserts zero definitions');
$seedCount = (int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name IN ('Auto Plan', 'Example only')")->fetchColumn();
expect($seedCount === 0, 'migrate does not seed Auto Plan or the illustrative example');

foreach (($index['valid'] ?? []) as $file) {
    $program = json_decode((string) file_get_contents($fixtureRoot . '/' . $file), true);
    $php = WorkflowValidator::validate($program);
    expect($php['ok'] === true, 'PHP accepts valid fixture ' . $file);
}
foreach (($index['invalid'] ?? []) as $entry) {
    $program = json_decode((string) file_get_contents($fixtureRoot . '/' . $entry['file']), true);
    $php = WorkflowValidator::validate($program);
    $codes = array_column($php['errors'], 'code');
    expect($php['ok'] === false && in_array($entry['code'], $codes, true), 'PHP rejects invalid fixture ' . $entry['file']);
}

$emptyPublish = WorkflowValidator::validate(WorkflowValidator::emptyDraft('Draft'), true);
expect($emptyPublish['ok'] === false, 'publish rejects an empty draft');

$three = json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true);
$threeValid = WorkflowValidator::validate($three, true);
expect($threeValid['ok'] === true, 'valid three-prompt workflow validates for publish');
$loopPreview = WorkflowValidator::preview(json_decode((string) file_get_contents($fixtureRoot . '/valid-foreach-sample.json'), true));
expect(($loopPreview['estimate'] ?? false) === true && array_key_exists('promptCount', $loopPreview) && $loopPreview['promptCount'] === null && ($loopPreview['createdRun'] ?? true) === false, 'dry-run of a for_each without sample length labels the total as estimate');
$knownPreview = WorkflowValidator::preview(json_decode((string) file_get_contents($fixtureRoot . '/valid-foreach-sample.json'), true), ['subplans' => ['a', 'b']]);
expect(($knownPreview['estimate'] ?? true) === false && ($knownPreview['promptCount'] ?? 0) === 2, 'sample loop length produces a known prompt total');
$unknownSample = WorkflowValidator::validateSampleInputs($three, ['missing' => 'x']);
expect(in_array('unknown_input', array_column($unknownSample, 'code'), true), 'unknown sample input names are rejected');
$emptyLoop = [
    'schemaVersion' => 1,
    'name' => 'Empty loop',
    'inputs' => [['name' => 'subplans', 'type' => 'array', 'required' => false, 'default' => []]],
    'blocks' => [['id' => 'l1', 'type' => 'for_each', 'items' => ['var' => 'subplans'], 'itemVar' => 'step', 'blocks' => []]],
];
expect(WorkflowValidator::validate($emptyLoop, false)['ok'] === true, 'empty for_each children remain valid on a draft');
expect(in_array('empty_branch', array_column(WorkflowValidator::validate($emptyLoop, true)['errors'], 'code'), true), 'publish rejects an empty for_each');
$approvalDraft = [
    'schemaVersion' => 1,
    'name' => 'Approval draft',
    'inputs' => [],
    'blocks' => [['id' => 'a1', 'type' => 'approval', 'label' => 'Gate', 'template' => 'Approve?']],
];
expect(WorkflowValidator::validate($approvalDraft, false)['ok'] === true, 'approval without decisions remains valid on a draft');
expect(in_array('invalid', array_column(WorkflowValidator::validate($approvalDraft, true)['errors'], 'code'), true), 'publish requires approval decisions');
$nestedPublish = WorkflowValidator::validate(json_decode((string) file_get_contents($fixtureRoot . '/valid-nested.json'), true), true);
expect($nestedPublish['ok'] === true, 'nested file-ref workflow validates for publish');

$suffix = bin2hex(random_bytes(4));
$created = $workflows->create([
    'name' => 'WFTEST minimal ' . $suffix,
    'draft' => json_decode((string) file_get_contents($fixtureRoot . '/valid-minimal-prompt.json'), true),
]);
expect(($created['currentVersion'] ?? null) === 1 && ($created['revision'] ?? null) === 1, 'create stores an active workflow at version 1');
$changeRow = $pdo->prepare("SELECT event_kind FROM changes WHERE entity_type = 'workflow' AND entity_id = :id ORDER BY cursor_id DESC LIMIT 1");
$changeRow->execute(['id' => $created['id']]);
expect($changeRow->fetchColumn() === 'published', 'create commits a workflow change cursor');
$listed = $workflows->list(['q' => 'WFTEST minimal ' . $suffix]);
expect(count($listed['items']) === 1, 'list finds the created workflow');
$wildcard = $workflows->list(['q' => '_']);
$wildcardHit = false;
foreach ($wildcard['items'] as $item) {
    if (($item['name'] ?? '') === 'WFTEST minimal ' . $suffix) {
        $wildcardHit = true;
    }
}
expect($wildcardHit === false, 'list search treats underscore as a literal character');

$renamed = $workflows->patch($created['id'], [
    'expectedRevision' => 1,
    'name' => 'WFTEST renamed ' . $suffix,
]);
expect(($renamed['name'] ?? '') === 'WFTEST renamed ' . $suffix && ($renamed['revision'] ?? 0) === 2, 'rename increments revision');

$published = $workflows->patch($created['id'], [
    'expectedRevision' => 2,
    'publish' => true,
]);
expect(($published['currentVersion'] ?? 0) === 2, 'publish creates the next version');
$v1 = $workflows->version($created['id'], 2);
$v1Template = $v1['program']['blocks'][0]['template'] ?? '';

$editedDraft = $v1['program'];
$editedDraft['blocks'][0]['template'] = 'Edited {{userPrompt}}';
$edited = $workflows->patch($created['id'], [
    'expectedRevision' => 3,
    'draft' => $editedDraft,
]);
$v1Again = $workflows->version($created['id'], 2);
expect(($v1Again['program']['blocks'][0]['template'] ?? '') === $v1Template, 'published JSON stays unchanged after draft edit');
expect(($edited['draft']['blocks'][0]['template'] ?? '') === 'Edited {{userPrompt}}', 'draft edit does not rewrite the published version');

$publishedV2 = $workflows->patch($created['id'], [
    'expectedRevision' => 4,
    'publish' => true,
]);
expect(($publishedV2['currentVersion'] ?? 0) === 3, 'second publish creates version 3');
$v2 = $workflows->version($created['id'], 3);
expect(($v2['program']['blocks'][0]['template'] ?? '') === 'Edited {{userPrompt}}', 'version 2 stores the edited draft');

$copy = $workflows->duplicate($created['id']);
expect(($copy['id'] ?? '') !== $created['id'] && ($copy['currentVersion'] ?? -1) === 1, 'duplicate gets a new id and its own published version');
expect(($copy['name'] ?? '') === 'WFTEST renamed ' . $suffix . ' copy' && ($copy['draft']['name'] ?? '') === ($copy['name'] ?? ''), 'duplicate rewrites the draft name to match the copied definition');

$disabled = $workflows->patch($created['id'], [
    'expectedRevision' => 5,
    'enabled' => false,
]);
expect(($disabled['enabled'] ?? true) === false, 'workflow can be disabled');
$enabledOnly = $workflows->list(['q' => 'WFTEST renamed ' . $suffix, 'enabled' => '1', 'archive' => 'all']);
$enabledIds = array_column($enabledOnly['items'], 'id');
expect(!in_array($created['id'], $enabledIds, true), 'enabled filter hides a disabled workflow');
$disabledOnly = $workflows->list(['q' => 'WFTEST renamed ' . $suffix, 'enabled' => '0', 'archive' => 'all']);
$disabledIds = array_column($disabledOnly['items'], 'id');
expect(in_array($created['id'], $disabledIds, true), 'disabled filter returns the disabled workflow');

$archived = $workflows->patch($created['id'], [
    'expectedRevision' => 6,
    'archived' => true,
]);
expect(($archived['archived'] ?? false) === true, 'workflow can be archived');
$archivedVersion = $workflows->version($created['id'], 1);
expect(($archivedVersion['version'] ?? 0) === 1, 'archive preserves historical versions');

$stale = false;
try {
    $workflows->patch($created['id'], ['expectedRevision' => 1, 'name' => 'stale']);
} catch (RuntimeException $error) {
    $stale = $error->getMessage() === 'conflict';
}
expect($stale, 'stale expectedRevision is a conflict');

$invalid = false;
try {
    $workflows->create([
        'name' => 'WFTEST invalid ' . $suffix,
        'draft' => json_decode((string) file_get_contents($fixtureRoot . '/invalid-duplicate-ids.json'), true),
    ]);
} catch (WorkflowInvalidException) {
    $invalid = true;
}
expect($invalid, 'duplicate ids are rejected on create');

$imported = $workflows->import([
    'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-example.json'), true),
    'name' => 'WFTEST imported ' . $suffix,
]);
expect(($imported['currentVersion'] ?? -1) === 1 && ($imported['draft']['name'] ?? '') === 'Example only', 'import stores an active workflow');
$updatedImport = $imported['draft'];
$updatedImport['blocks'][0]['template'] = 'Imported edit {{userPrompt}}';
$reimported = $workflows->import([
    'definitionId' => $imported['id'],
    'expectedRevision' => $imported['revision'],
    'program' => $updatedImport,
]);
expect(($reimported['currentVersion'] ?? -1) === 2 && ($reimported['draft']['blocks'][0]['template'] ?? '') === 'Imported edit {{userPrompt}}', 'import can update and save a new active version');

$malformed = false;
try {
    $workflows->import(['program' => ['schemaVersion' => 1, 'blocks' => 'nope']]);
} catch (WorkflowInvalidException) {
    $malformed = true;
}
expect($malformed, 'malformed import is rejected');

$exported = $workflows->export($created['id'], ['source' => 'version', 'version' => 2]);
expect(($exported['program']['blocks'][0]['template'] ?? '') === $v1Template, 'export returns the selected published version');

$deleteBlocked = false;
try {
    $workflows->delete($created['id']);
} catch (WorkflowInvalidException $error) {
    $deleteBlocked = $error->getMessage() === 'archive_required';
}
expect($deleteBlocked, 'published workflows cannot be hard-deleted');

$unpublished = $workflows->create(['name' => 'WFTEST unpublished ' . $suffix]);
$workflows->delete($unpublished['id']);
expect($workflows->get($unpublished['id']) === null, 'unpublished unused definitions can be deleted');

$app = new App($config, $root . '/migrations');
$unauth = $app->handle('GET', '/api/v1/workflows');
expect($unauth->status === 401, 'workflow routes require owner login');

$workers = new WorkerAuth($pdo);
$enrolled = $workers->enroll('Workflow test worker', '0.0.0');
$workerOnWorkflow = $app->handle('GET', '/api/v1/workflows', [
    'X-Worker-Id' => $enrolled['installationId'],
    'Authorization' => 'Bearer ' . $enrolled['secret'],
    'X-Worker-Version' => '0.0.0',
]);
expect($workerOnWorkflow->status === 401, 'worker secrets cannot author workflow definitions');

$authSessions = new AuthSessionService($pdo, $config);
$browser = $authSessions->create('Workflow HTTP', 'test', '127.0.0.1');
$origin = (string) ($config->get('APP_URL') ?: 'http://127.0.0.1:8200');
$httpHeaders = [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
    'Origin' => $origin,
    'Content-Type' => 'application/json',
    'Idempotency-Key' => 'workflow-http-' . $suffix,
    Csrf::HEADER => $browser['csrf'],
];
$createBody = json_encode([
    'name' => 'WFTEST http ' . $suffix,
    'draft' => json_decode((string) file_get_contents($fixtureRoot . '/valid-minimal-prompt.json'), true),
], JSON_UNESCAPED_SLASHES);
$createdHttp = $app->handle('POST', '/api/v1/workflows', $httpHeaders, $createBody ?: '{}');
$replayHttp = $app->handle('POST', '/api/v1/workflows', $httpHeaders, $createBody ?: '{}');
expect($createdHttp->status === 200 && ($createdHttp->payload['ok'] ?? false) === true, 'HTTP workflow create succeeds');
expect(($createdHttp->payload['data']['id'] ?? '') === ($replayHttp->payload['data']['id'] ?? ''), 'idempotent workflow POST replay does not create two definitions');
$getHttp = $app->handle('GET', '/api/v1/workflows/' . (string) ($createdHttp->payload['data']['id'] ?? ''), [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
]);
expect($getHttp->status === 200 && ($getHttp->payload['data']['id'] ?? '') === ($createdHttp->payload['data']['id'] ?? ''), 'HTTP GET workflow returns the draft');

$httpId = (string) ($createdHttp->payload['data']['id'] ?? '');
$publishHeaders = $httpHeaders;
$publishHeaders['Idempotency-Key'] = 'workflow-publish-' . $suffix;
$publishHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $httpId,
    $publishHeaders,
    json_encode(['expectedRevision' => 1, 'publish' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($publishHttp->status === 200 && ($publishHttp->payload['data']['currentVersion'] ?? 0) === 2, 'HTTP publish creates the next version');

$listHeaders = $httpHeaders;
unset($listHeaders['Idempotency-Key'], $listHeaders[Csrf::HEADER], $listHeaders['Content-Type'], $listHeaders['Origin']);
$versionHttp = $app->handle('GET', '/api/v1/workflows/' . $httpId . '/versions/1', $listHeaders);
expect($versionHttp->status === 200 && ($versionHttp->payload['data']['version'] ?? 0) === 1, 'HTTP GET published version succeeds');

$staleHeaders = $httpHeaders;
$staleHeaders['Idempotency-Key'] = 'workflow-stale-' . $suffix;
$staleHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $httpId,
    $staleHeaders,
    json_encode(['expectedRevision' => 99, 'name' => 'stale-http'], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($staleHttp->status === 409, 'HTTP PATCH with stale revision returns 409');

$badHeaders = $httpHeaders;
$badHeaders['Idempotency-Key'] = 'workflow-bad-' . $suffix;
$badHttp = $app->handle(
    'POST',
    '/api/v1/workflows',
    $badHeaders,
    json_encode([
        'name' => 'WFTEST bad ' . $suffix,
        'draft' => json_decode((string) file_get_contents($fixtureRoot . '/invalid-variable-ref.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($badHttp->status === 422 && ($badHttp->payload['error']['code'] ?? '') === 'invalid_workflow', 'invalid workflow structures return 422');
expect(is_array($badHttp->payload['error']['details']['errors'] ?? null), 'validation errors are returned in envelope details');

$importHeaders = $httpHeaders;
$importHeaders['Idempotency-Key'] = 'workflow-import-' . $suffix;
$importHttp = $app->handle(
    'POST',
    '/api/v1/workflows/import',
    $importHeaders,
    json_encode([
        'name' => 'WFTEST http import ' . $suffix,
        'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-example.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($importHttp->status === 200 && ($importHttp->payload['data']['currentVersion'] ?? -1) === 1, 'HTTP import creates an active workflow');

$pageHttp = $app->handle('GET', '/api/v1/workflows', $listHeaders, null, ['REQUEST_URI' => '/api/v1/workflows?limit=1&archive=all&q=WFTEST']);
expect($pageHttp->status === 200 && count($pageHttp->payload['data']['items'] ?? []) === 1, 'HTTP workflow list is paginated');

$dupHeaders = $httpHeaders;
$dupHeaders['Idempotency-Key'] = 'workflow-dup-' . $suffix;
$dupHttp = $app->handle('POST', '/api/v1/workflows/' . $httpId . '/duplicate', $dupHeaders, '{}');
expect($dupHttp->status === 200 && ($dupHttp->payload['data']['id'] ?? '') !== $httpId, 'HTTP duplicate creates a new definition');

$missingRevisionHeaders = $httpHeaders;
$missingRevisionHeaders['Idempotency-Key'] = 'workflow-missing-rev-' . $suffix;
$missingRevisionHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $httpId,
    $missingRevisionHeaders,
    json_encode(['name' => 'missing revision'], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($missingRevisionHttp->status === 400 && ($missingRevisionHttp->payload['error']['details']['reason'] ?? '') === 'expected_revision', 'HTTP PATCH without expectedRevision is rejected');

$conflictHeaders = $httpHeaders;
$conflictHeaders['Idempotency-Key'] = 'workflow-http-' . $suffix;
$conflictHttp = $app->handle(
    'POST',
    '/api/v1/workflows',
    $conflictHeaders,
    json_encode(['name' => 'WFTEST conflict ' . $suffix], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($conflictHttp->status === 409, 'HTTP workflow create with a reused Idempotency-Key and a different body returns 409');

$unpublishedHttp = $workflows->create(['name' => 'WFTEST http unpublished ' . $suffix]);
$deleteHeaders = $httpHeaders;
$deleteHeaders['Idempotency-Key'] = 'workflow-delete-' . $suffix;
$deleteHttp = $app->handle('DELETE', '/api/v1/workflows/' . $unpublishedHttp['id'], $deleteHeaders, '{}');
expect($deleteHttp->status === 200 && ($deleteHttp->payload['data']['deleted'] ?? false) === true, 'HTTP DELETE removes an unpublished workflow');
$deletedGet = $app->handle('GET', '/api/v1/workflows/' . $unpublishedHttp['id'], $listHeaders);
expect($deletedGet->status === 404, 'deleted unpublished workflow is no longer readable');

$exportHttp = $app->handle('GET', '/api/v1/workflows/' . $httpId . '/export', $listHeaders, null, ['REQUEST_URI' => '/api/v1/workflows/' . $httpId . '/export?source=version&version=1']);
expect($exportHttp->status === 200 && ($exportHttp->payload['data']['program']['blocks'][0]['id'] ?? '') === 'p1', 'HTTP export returns the selected published version');

$archiveHeaders = $httpHeaders;
$archiveHeaders['Idempotency-Key'] = 'workflow-archive-' . $suffix;
$archiveHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $httpId,
    $archiveHeaders,
    json_encode(['expectedRevision' => 2, 'archived' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($archiveHttp->status === 200 && ($archiveHttp->payload['data']['archived'] ?? false) === true, 'HTTP archive succeeds');
$archivedVersionHttp = $app->handle('GET', '/api/v1/workflows/' . $httpId . '/versions/1', $listHeaders);
expect($archivedVersionHttp->status === 200 && ($archivedVersionHttp->payload['data']['version'] ?? 0) === 1, 'archived workflow still returns historical versions');

$enabledHttp = $app->handle('GET', '/api/v1/workflows', $listHeaders, null, ['REQUEST_URI' => '/api/v1/workflows?enabled=1&archive=all&q=WFTEST']);
expect($enabledHttp->status === 200, 'HTTP workflow list accepts the enabled filter');

$malformedHeaders = $httpHeaders;
$malformedHeaders['Idempotency-Key'] = 'workflow-malformed-' . $suffix;
$malformedHttp = $app->handle(
    'POST',
    '/api/v1/workflows/import',
    $malformedHeaders,
    json_encode(['program' => ['schemaVersion' => 1, 'inputs' => [], 'blocks' => 'nope']], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($malformedHttp->status === 422 && ($malformedHttp->payload['error']['code'] ?? '') === 'invalid_workflow', 'HTTP malformed import returns 422');

$nestHeaders = $httpHeaders;
$nestHeaders['Idempotency-Key'] = 'workflow-nest-' . $suffix;
$nestHttp = $app->handle(
    'POST',
    '/api/v1/workflows',
    $nestHeaders,
    json_encode([
        'name' => 'WFTEST nest ' . $suffix,
        'draft' => json_decode((string) file_get_contents($fixtureRoot . '/invalid-nesting.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($nestHttp->status === 422, 'HTTP nesting beyond the cap is rejected');

$unauthValidate = $app->handle('POST', '/api/v1/workflows/validate', ['Content-Type' => 'application/json', 'Idempotency-Key' => 'workflow-validate-unauth-' . $suffix], '{}');
expect($unauthValidate->status === 401, 'validate requires owner login');

$validateHeaders = $httpHeaders;
$validateHeaders['Idempotency-Key'] = 'workflow-validate-' . $suffix;
$turnsBefore = (int) $pdo->query('SELECT COUNT(*) FROM turns')->fetchColumn();
$commandsBefore = (int) $pdo->query('SELECT COUNT(*) FROM commands')->fetchColumn();
$runsBefore = (int) $pdo->query('SELECT COUNT(*) FROM workflow_runs')->fetchColumn();
$validateHttp = $app->handle(
    'POST',
    '/api/v1/workflows/validate',
    $validateHeaders,
    json_encode([
        'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true),
        'publish' => true,
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($validateHttp->status === 200 && ($validateHttp->payload['data']['valid'] ?? false) === true, 'POST /workflows/validate accepts a valid three-prompt program');
expect(($validateHttp->payload['data']['preview']['createdRun'] ?? true) === false, 'validate preview does not claim a run');

$loopValidateHeaders = $httpHeaders;
$loopValidateHeaders['Idempotency-Key'] = 'workflow-validate-loop-' . $suffix;
$loopValidateHttp = $app->handle(
    'POST',
    '/api/v1/workflows/validate',
    $loopValidateHeaders,
    json_encode([
        'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-foreach-sample.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($loopValidateHttp->status === 200 && ($loopValidateHttp->payload['data']['preview']['estimate'] ?? false) === true, 'HTTP dry-run labels unknown loop totals as estimates');
expect((int) $pdo->query('SELECT COUNT(*) FROM turns')->fetchColumn() === $turnsBefore, 'dry-run does not create turns');
expect((int) $pdo->query('SELECT COUNT(*) FROM commands')->fetchColumn() === $commandsBefore, 'dry-run does not create commands');
expect((int) $pdo->query('SELECT COUNT(*) FROM workflow_runs')->fetchColumn() === $runsBefore, 'dry-run does not create workflow runs');

$modeHeaders = $httpHeaders;
$modeHeaders['Idempotency-Key'] = 'workflow-mode-' . $suffix;
$modeCreate = $app->handle(
    'POST',
    '/api/v1/workflows',
    $modeHeaders,
    json_encode([
        'name' => 'WFTEST mode ' . $suffix,
        'draft' => json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
$modeId = (string) ($modeCreate->payload['data']['id'] ?? '');
$modePublishHeaders = $httpHeaders;
$modePublishHeaders['Idempotency-Key'] = 'workflow-mode-publish-' . $suffix;
$modePublish = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $modeId,
    $modePublishHeaders,
    json_encode(['expectedRevision' => 1, 'publish' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($modePublish->status === 200 && ($modePublish->payload['data']['currentVersion'] ?? 0) === 2, 'valid three-prompt workflow publishes');
$unsupportedDraft = json_decode((string) file_get_contents($fixtureRoot . '/invalid-unsupported-mode.json'), true);
$pdo->prepare('UPDATE workflow_definitions SET draft_json = :draft WHERE id = :id')->execute([
    'draft' => json_encode($unsupportedDraft, JSON_UNESCAPED_SLASHES),
    'id' => $modeId,
]);
$badPublishHeaders = $httpHeaders;
$badPublishHeaders['Idempotency-Key'] = 'workflow-mode-bad-' . $suffix;
$badPublish = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $modeId,
    $badPublishHeaders,
    json_encode(['expectedRevision' => 2, 'publish' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($badPublish->status === 422 && ($badPublish->payload['error']['code'] ?? '') === 'invalid_workflow', 'unsupported native mode does not publish');
$modeAfter = $workflows->get($modeId);
expect(($modeAfter['currentVersion'] ?? 0) === 2, 'failed publish leaves the current published version unchanged');
$storedMode = $workflows->version($modeId, 2);
expect(($storedMode['program']['blocks'][0]['nativeMode'] ?? '') === 'plan', 'published version is not rewritten with an unsupported fallback mode');

$restored = json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true);
$restored['blocks'][0]['template'] = 'Updated {{userPrompt}}';
$pdo->prepare('UPDATE workflow_definitions SET draft_json = :draft WHERE id = :id')->execute([
    'draft' => json_encode($restored, JSON_UNESCAPED_SLASHES),
    'id' => $modeId,
]);
$v2Headers = $httpHeaders;
$v2Headers['Idempotency-Key'] = 'workflow-mode-v2-' . $suffix;
$v2Publish = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $modeId,
    $v2Headers,
    json_encode(['expectedRevision' => 2, 'publish' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($v2Publish->status === 200 && ($v2Publish->payload['data']['currentVersion'] ?? 0) === 3, 'second publish creates version 3');
$v1AfterV2 = $workflows->version($modeId, 2);
expect(($v1AfterV2['program']['blocks'][0]['template'] ?? '') === 'Draft a plan for {{userPrompt}}', 'version 1 stays immutable after version 2 publish');

$dupReimportHeaders = $httpHeaders;
$dupReimportHeaders['Idempotency-Key'] = 'workflow-reimport-dup-' . $suffix;
$dupReimport = $app->handle('POST', '/api/v1/workflows/' . $modeId . '/duplicate', $dupReimportHeaders, '{}');
$dupId = (string) ($dupReimport->payload['data']['id'] ?? '');
$exportVersionHttp = $app->handle('GET', '/api/v1/workflows/' . $modeId . '/export', $listHeaders, null, ['REQUEST_URI' => '/api/v1/workflows/' . $modeId . '/export?source=version&version=3']);
$reimportHeaders = $httpHeaders;
$reimportHeaders['Idempotency-Key'] = 'workflow-reimport-' . $suffix;
$reimportedHttp = $app->handle(
    'POST',
    '/api/v1/workflows/import',
    $reimportHeaders,
    json_encode([
        'name' => 'WFTEST reimport ' . $suffix,
        'program' => $exportVersionHttp->payload['data']['program'] ?? [],
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($reimportedHttp->status === 200 && ($reimportedHttp->payload['data']['currentVersion'] ?? -1) === 1, 'reimport writes an active workflow');
$reimportId = (string) ($reimportedHttp->payload['data']['id'] ?? '');
$reimportPublishHeaders = $httpHeaders;
$reimportPublishHeaders['Idempotency-Key'] = 'workflow-reimport-publish-' . $suffix;
$reimportPublish = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $reimportId,
    $reimportPublishHeaders,
    json_encode(['expectedRevision' => 1, 'publish' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($reimportPublish->status === 200 && ($reimportPublish->payload['data']['currentVersion'] ?? 0) === 2, 'reimported workflow can be saved again');
expect($dupId !== '' && $dupId !== $modeId, 'duplicate still creates a new definition id');

$scriptHeaders = $httpHeaders;
$scriptHeaders['Idempotency-Key'] = 'workflow-script-' . $suffix;
$scriptHttp = $app->handle(
    'POST',
    '/api/v1/workflows/validate',
    $scriptHeaders,
    json_encode(['program' => json_decode((string) file_get_contents($fixtureRoot . '/invalid-script-expression.json'), true)], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($scriptHttp->status === 200 && ($scriptHttp->payload['data']['valid'] ?? true) === false, 'script-like expression payload is rejected by validate');

$storedValidateHeaders = $httpHeaders;
$storedValidateHeaders['Idempotency-Key'] = 'workflow-validate-stored-' . $suffix;
$storedValidate = $app->handle(
    'POST',
    '/api/v1/workflows/validate',
    $storedValidateHeaders,
    json_encode([
        'definitionId' => $httpId,
        'source' => 'draft',
        'publish' => true,
        'sampleResults' => new stdClass(),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($storedValidate->status === 200 && ($storedValidate->payload['data']['valid'] ?? false) === true, 'validate can check a stored draft by definition id');
expect(($storedValidate->payload['data']['preview']['createdRun'] ?? true) === false, 'stored-draft preview does not claim a run');

$versionValidateHeaders = $httpHeaders;
$versionValidateHeaders['Idempotency-Key'] = 'workflow-validate-version-' . $suffix;
$versionValidate = $app->handle(
    'POST',
    '/api/v1/workflows/validate',
    $versionValidateHeaders,
    json_encode([
        'definitionId' => $httpId,
        'source' => 'version',
        'version' => 1,
        'publish' => true,
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($versionValidate->status === 200 && ($versionValidate->payload['data']['valid'] ?? false) === true, 'validate can check a stored published version');

$ids = $pdo->query("SELECT id, current_version FROM workflow_definitions WHERE name LIKE 'WFTEST %'")->fetchAll();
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
        $pdo->prepare('DELETE FROM workflow_runs WHERE id = :id')->execute(['id' => $run['id']]);
    }
    $pdo->prepare('DELETE FROM workflow_versions WHERE definition_id = :id')->execute(['id' => $id]);
    $pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id')->execute(['id' => $id]);
}
$leftover = (int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'WFTEST %'")->fetchColumn();
expect($leftover === 0, 'workflow tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after tests');
