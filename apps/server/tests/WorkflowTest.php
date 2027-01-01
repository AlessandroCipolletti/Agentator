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
$minimal = json_decode((string) file_get_contents($fixtureRoot . '/valid-minimal-prompt.json'), true);
$created = $workflows->create([
    'name' => 'WFTEST minimal ' . $suffix,
    'program' => $minimal,
]);
expect(($created['saved'] ?? false) === true && ($created['revision'] ?? null) === 1, 'create stores a saved workflow program');
$changeRow = $pdo->prepare("SELECT event_kind FROM changes WHERE entity_type = 'workflow' AND entity_id = :id ORDER BY cursor_id DESC LIMIT 1");
$changeRow->execute(['id' => $created['id']]);
expect($changeRow->fetchColumn() === 'updated', 'create with program commits an update cursor');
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

$editedProgram = $created['program'] ?? $minimal;
$editedProgram['blocks'][0]['template'] = 'Edited {{userPrompt}}';
$edited = $workflows->patch($created['id'], [
    'expectedRevision' => 2,
    'program' => $editedProgram,
]);
expect(($edited['program']['blocks'][0]['template'] ?? '') === 'Edited {{userPrompt}}', 'patch replaces the stored program');

$emptyOnly = $workflows->create(['name' => 'WFTEST empty ' . $suffix]);
expect(($emptyOnly['saved'] ?? true) === false, 'create without a program leaves the workflow unsaved');
$emptySaveRejected = false;
try {
    $workflows->patch($emptyOnly['id'], [
        'expectedRevision' => (int) $emptyOnly['revision'],
        'program' => WorkflowValidator::emptyDraft('empty'),
    ]);
} catch (WorkflowInvalidException) {
    $emptySaveRejected = true;
}
expect($emptySaveRejected, 'incomplete programs are not saved');

$copy = $workflows->duplicate($created['id']);
expect(($copy['id'] ?? '') !== $created['id'] && ($copy['saved'] ?? false) === true, 'duplicate gets a new id and copies the program');
expect(($copy['name'] ?? '') === 'WFTEST renamed ' . $suffix . ' copy' && ($copy['program']['name'] ?? '') === ($copy['name'] ?? ''), 'duplicate rewrites the program name to match the copied definition');

$disabled = $workflows->patch($created['id'], [
    'expectedRevision' => 3,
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
    'expectedRevision' => 4,
    'archived' => true,
]);
expect(($archived['archived'] ?? false) === true, 'workflow can be archived');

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
expect(($imported['saved'] ?? false) === true && ($imported['program']['name'] ?? '') === 'Example only', 'import stores a saved workflow');
$updatedImport = $imported['program'];
$updatedImport['blocks'][0]['template'] = 'Imported edit {{userPrompt}}';
$reimported = $workflows->import([
    'definitionId' => $imported['id'],
    'expectedRevision' => $imported['revision'],
    'program' => $updatedImport,
]);
expect(($reimported['saved'] ?? false) === true && ($reimported['program']['blocks'][0]['template'] ?? '') === 'Imported edit {{userPrompt}}', 'import can update the stored program');

$malformed = false;
try {
    $workflows->import(['program' => ['schemaVersion' => 1, 'blocks' => 'nope']]);
} catch (WorkflowInvalidException) {
    $malformed = true;
}
expect($malformed, 'malformed import is rejected');

$exported = $workflows->export($created['id'], []);
expect(($exported['program']['blocks'][0]['template'] ?? '') === 'Edited {{userPrompt}}', 'export returns the stored program');

$workflows->delete($emptyOnly['id']);
expect($workflows->get($emptyOnly['id']) === null, 'unused workflows without runs can be deleted');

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
    'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-minimal-prompt.json'), true),
], JSON_UNESCAPED_SLASHES);
$createdHttp = $app->handle('POST', '/api/v1/workflows', $httpHeaders, $createBody ?: '{}');
$replayHttp = $app->handle('POST', '/api/v1/workflows', $httpHeaders, $createBody ?: '{}');
expect($createdHttp->status === 200 && ($createdHttp->payload['ok'] ?? false) === true, 'HTTP workflow create succeeds');
expect(($createdHttp->payload['data']['id'] ?? '') === ($replayHttp->payload['data']['id'] ?? ''), 'idempotent workflow POST replay does not create two definitions');
$getHttp = $app->handle('GET', '/api/v1/workflows/' . (string) ($createdHttp->payload['data']['id'] ?? ''), [
    'Cookie' => Cookies::NAME . '=' . $browser['token'],
]);
expect($getHttp->status === 200 && ($getHttp->payload['data']['id'] ?? '') === ($createdHttp->payload['data']['id'] ?? ''), 'HTTP GET workflow returns the saved program');
expect(isset($getHttp->payload['data']['program']), 'HTTP GET workflow includes the single program JSON');
expect(!array_key_exists('draft', $getHttp->payload['data'] ?? []), 'HTTP GET workflow no longer returns a draft alias');

$httpId = (string) ($createdHttp->payload['data']['id'] ?? '');
expect(($createdHttp->payload['data']['saved'] ?? false) === true, 'HTTP workflow create stores a runnable program');

$listHeaders = $httpHeaders;
unset($listHeaders['Idempotency-Key'], $listHeaders[Csrf::HEADER], $listHeaders['Content-Type'], $listHeaders['Origin']);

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
expect($importHttp->status === 200 && ($importHttp->payload['data']['saved'] ?? false) === true, 'HTTP import creates a saved workflow');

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

$exportHttp = $app->handle('GET', '/api/v1/workflows/' . $httpId . '/export', $listHeaders);
expect($exportHttp->status === 200 && ($exportHttp->payload['data']['program']['blocks'][0]['id'] ?? '') === 'p1', 'HTTP export returns the stored program');

$archiveHeaders = $httpHeaders;
$archiveHeaders['Idempotency-Key'] = 'workflow-archive-' . $suffix;
$archiveHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $httpId,
    $archiveHeaders,
    json_encode(['expectedRevision' => 1, 'archived' => true], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($archiveHttp->status === 200 && ($archiveHttp->payload['data']['archived'] ?? false) === true, 'HTTP archive succeeds');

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
        'program' => json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
$modeId = (string) ($modeCreate->payload['data']['id'] ?? '');
expect(($modeCreate->payload['data']['saved'] ?? false) === true, 'valid three-prompt workflow is saved on create');
$unsupportedDraft = json_decode((string) file_get_contents($fixtureRoot . '/invalid-unsupported-mode.json'), true);
$badSaveHeaders = $httpHeaders;
$badSaveHeaders['Idempotency-Key'] = 'workflow-mode-bad-' . $suffix;
$badSave = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $modeId,
    $badSaveHeaders,
    json_encode(['expectedRevision' => 1, 'program' => $unsupportedDraft], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($badSave->status === 422 && ($badSave->payload['error']['code'] ?? '') === 'invalid_workflow', 'unsupported native mode cannot be saved');
$modeAfter = $workflows->get($modeId);
expect(($modeAfter['program']['blocks'][0]['nativeMode'] ?? '') === 'plan', 'failed save leaves the stored program unchanged');

$restored = json_decode((string) file_get_contents($fixtureRoot . '/valid-three-prompt.json'), true);
$restored['blocks'][0]['template'] = 'Updated {{userPrompt}}';
$saveHeaders = $httpHeaders;
$saveHeaders['Idempotency-Key'] = 'workflow-mode-save-' . $suffix;
$saveHttp = $app->handle(
    'PATCH',
    '/api/v1/workflows/' . $modeId,
    $saveHeaders,
    json_encode(['expectedRevision' => 1, 'program' => $restored], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($saveHttp->status === 200 && ($saveHttp->payload['data']['program']['blocks'][0]['template'] ?? '') === 'Updated {{userPrompt}}', 'HTTP PATCH replaces the stored program');

$dupReimportHeaders = $httpHeaders;
$dupReimportHeaders['Idempotency-Key'] = 'workflow-reimport-dup-' . $suffix;
$dupReimport = $app->handle('POST', '/api/v1/workflows/' . $modeId . '/duplicate', $dupReimportHeaders, '{}');
$dupId = (string) ($dupReimport->payload['data']['id'] ?? '');
$exportVersionHttp = $app->handle('GET', '/api/v1/workflows/' . $modeId . '/export', $listHeaders);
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
expect($reimportedHttp->status === 200 && ($reimportedHttp->payload['data']['saved'] ?? false) === true, 'reimport writes a saved workflow');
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
        'publish' => true,
        'sampleResults' => new stdClass(),
    ], JSON_UNESCAPED_SLASHES) ?: '{}',
);
expect($storedValidate->status === 200 && ($storedValidate->payload['data']['valid'] ?? false) === true, 'validate can check a stored program by definition id');
expect(($storedValidate->payload['data']['preview']['createdRun'] ?? true) === false, 'stored-draft preview does not claim a run');

$ids = $pdo->query("SELECT id FROM workflow_definitions WHERE name LIKE 'WFTEST %'")->fetchAll();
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
    $pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id')->execute(['id' => $id]);
}
$leftover = (int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name LIKE 'WFTEST %'")->fetchColumn();
expect($leftover === 0, 'workflow tests clean up temporary definitions');
expect((int) $pdo->query("SELECT COUNT(*) FROM workflow_definitions WHERE name = 'Auto Plan'")->fetchColumn() === 0, 'no Auto Plan workflow remains after tests');
