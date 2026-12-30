<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class WorkflowService
{
    public const MAX_NAME = 191;
    public const MAX_DESCRIPTION = 1000;

    /** @var array<string, mixed>|null */
    private ?array $catalogue = null;

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /** @param array<string, mixed> $catalogue */
    public function setCatalogue(array $catalogue): void
    {
        $this->catalogue = $catalogue;
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function create(array $input): array
    {
        $name = $this->requireName($input['name'] ?? null);
        $description = $this->optionalText($input['description'] ?? null, self::MAX_DESCRIPTION);
        $draft = array_key_exists('draft', $input) ? $input['draft'] : WorkflowValidator::emptyDraft($name);
        $this->assertValid($draft, false);
        $publishNow = WorkflowValidator::validate($draft, true, $this->catalogue)['ok'];
        $id = Ids::uuid();
        $this->pdo->beginTransaction();
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO workflow_definitions
                 (id, name, description, current_version, enabled, archived_at, draft_json, revision, created_at, updated_at)
                 VALUES
                 (:id, :name, :description, :current_version, 1, NULL, :draft_json, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'name' => $name,
                'description' => $description,
                'current_version' => $publishNow ? 1 : 0,
                'draft_json' => $this->encode($draft),
            ]);
            if ($publishNow) {
                $version = $this->pdo->prepare(
                    'INSERT INTO workflow_versions (definition_id, version, schema_version, program_json, created_at)
                     VALUES (:definition_id, 1, :schema_version, :program_json, UTC_TIMESTAMP())'
                );
                $version->execute([
                    'definition_id' => $id,
                    'schema_version' => (int) ($draft['schemaVersion'] ?? WorkflowValidator::SCHEMA_VERSION),
                    'program_json' => $this->encode($draft),
                ]);
            }
            $this->changes->append('workflow', $id, 1, $publishNow ? 'published' : 'created');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    /**
     * @param array<string, mixed> $query
     * @return array{items: list<array<string, mixed>>, nextCursor: string|null, schemaVersion: int}
     */
    public function list(array $query): array
    {
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $archive = isset($query['archive']) && is_string($query['archive']) ? $query['archive'] : 'active';
        $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : null;
        $search = isset($query['q']) && is_string($query['q']) ? trim($query['q']) : '';
        $sql = 'SELECT * FROM workflow_definitions WHERE 1=1';
        $params = [];
        if ($archive === 'archived') {
            $sql .= ' AND archived_at IS NOT NULL';
        } elseif ($archive !== 'all') {
            $sql .= ' AND archived_at IS NULL';
        }
        if (isset($query['enabled'])) {
            $enabled = $query['enabled'];
            if ($enabled === '1' || $enabled === 'true' || $enabled === true || $enabled === 1) {
                $sql .= ' AND enabled = 1';
            } elseif ($enabled === '0' || $enabled === 'false' || $enabled === false || $enabled === 0) {
                $sql .= ' AND enabled = 0';
            }
        }
        if ($search !== '') {
            $sql .= ' AND name LIKE :search ESCAPE \'\\\\\'';
            $params['search'] = '%' . str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $search) . '%';
        }
        if ($after !== null && $after !== '') {
            $cursor = $this->find($after);
            if ($cursor !== null) {
                $sql .= ' AND (name > :name OR (name = :name_eq AND id > :id))';
                $params['name'] = (string) $cursor['name'];
                $params['name_eq'] = (string) $cursor['name'];
                $params['id'] = (string) $cursor['id'];
            }
        }
        $sql .= ' ORDER BY name ASC, id ASC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicDefinition($row, false);
            }
        }
        $next = null;
        if (count($rows) > $limit) {
            $rows = array_slice($rows, 0, $limit);
            $next = (string) ($rows[count($rows) - 1]['id'] ?? '');
        }
        return [
            'items' => $rows,
            'nextCursor' => $next !== '' ? $next : null,
            'schemaVersion' => 1,
        ];
    }

    /** @return array<string, mixed>|null */
    public function get(string $id): ?array
    {
        $row = $this->find($id);
        return $row === null ? null : $this->publicDefinition($row, true);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patch(string $id, array $input): array
    {
        $row = $this->requireRow($id);
        $this->requireRevision($row, $input);
        $name = array_key_exists('name', $input) ? $this->requireName($input['name']) : (string) $row['name'];
        $description = array_key_exists('description', $input)
            ? $this->optionalText($input['description'], self::MAX_DESCRIPTION)
            : ($row['description'] !== null ? (string) $row['description'] : null);
        $draft = $this->decode((string) $row['draft_json']);
        if (array_key_exists('draft', $input)) {
            $this->assertValid($input['draft'], false);
            $draft = $input['draft'];
        }
        $enabled = array_key_exists('enabled', $input) ? (($input['enabled'] ?? false) === true ? 1 : 0) : (int) $row['enabled'];
        $archivedAt = $row['archived_at'];
        if (array_key_exists('archived', $input)) {
            $archivedAt = ($input['archived'] ?? false) === true ? gmdate('Y-m-d H:i:s') : null;
        }
        $publish = ($input['publish'] ?? false) === true;
        if ($publish) {
            $this->assertValid($draft, true);
        }
        $this->pdo->beginTransaction();
        try {
            $revision = (int) $row['revision'] + 1;
            $currentVersion = (int) $row['current_version'];
            if ($publish) {
                $currentVersion++;
                $insert = $this->pdo->prepare(
                    'INSERT INTO workflow_versions (definition_id, version, schema_version, program_json, created_at)
                     VALUES (:definition_id, :version, :schema_version, :program_json, UTC_TIMESTAMP())'
                );
                $insert->execute([
                    'definition_id' => $id,
                    'version' => $currentVersion,
                    'schema_version' => (int) ($draft['schemaVersion'] ?? WorkflowValidator::SCHEMA_VERSION),
                    'program_json' => $this->encode($draft),
                ]);
            }
            $update = $this->pdo->prepare(
                'UPDATE workflow_definitions
                 SET name = :name, description = :description, current_version = :current_version, enabled = :enabled,
                     archived_at = :archived_at, draft_json = :draft_json, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected'
            );
            $update->execute([
                'name' => $name,
                'description' => $description,
                'current_version' => $currentVersion,
                'enabled' => $enabled,
                'archived_at' => $archivedAt,
                'draft_json' => $this->encode($draft),
                'revision' => $revision,
                'id' => $id,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $kind = $publish ? 'published' : ((($input['archived'] ?? null) === true) ? 'archived' : 'updated');
            $this->changes->append('workflow', $id, $revision, $kind);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    /** @return array<string, mixed> */
    public function duplicate(string $id): array
    {
        $row = $this->requireRow($id);
        $name = mb_substr((string) $row['name'] . ' copy', 0, self::MAX_NAME);
        $draft = $this->decode((string) $row['draft_json']);
        $draft['name'] = $name;
        return $this->create([
            'name' => $name,
            'description' => $row['description'],
            'draft' => $draft,
        ]);
    }

    public function delete(string $id): void
    {
        $row = $this->requireRow($id);
        if ((int) $row['current_version'] > 0) {
            throw new WorkflowInvalidException([
                ['path' => '', 'code' => 'archive_required', 'message' => 'Published workflows must be archived so historical versions stay available'],
            ], 'archive_required');
        }
        $this->pdo->beginTransaction();
        try {
            $delete = $this->pdo->prepare('DELETE FROM workflow_definitions WHERE id = :id AND current_version = 0');
            $delete->execute(['id' => $id]);
            $this->changes->append('workflow', $id, (int) $row['revision'] + 1, 'deleted');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @return array<string, mixed> */
    public function version(string $id, int $version): array
    {
        $this->requireRow($id);
        $statement = $this->pdo->prepare(
            'SELECT definition_id, version, schema_version, program_json, created_at
             FROM workflow_versions WHERE definition_id = :id AND version = :version'
        );
        $statement->execute(['id' => $id, 'version' => $version]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            throw new \InvalidArgumentException('missing');
        }
        $program = $this->decode((string) $row['program_json']);
        return [
            'definitionId' => (string) $row['definition_id'],
            'version' => (int) $row['version'],
            'schemaVersion' => (int) $row['schema_version'],
            'program' => $program,
            'createdAt' => (string) $row['created_at'],
        ];
    }

    /**
     * @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function export(string $id, array $query): array
    {
        $row = $this->requireRow($id);
        $source = isset($query['source']) && is_string($query['source']) ? $query['source'] : 'draft';
        if ($source === 'draft') {
            return [
                'schemaVersion' => 1,
                'definitionId' => $id,
                'source' => 'draft',
                'version' => (int) $row['current_version'],
                'program' => $this->decode((string) $row['draft_json']),
            ];
        }
        $version = isset($query['version']) ? (int) $query['version'] : (int) $row['current_version'];
        if ($version < 1) {
            throw new \InvalidArgumentException('missing');
        }
        $published = $this->version($id, $version);
        return [
            'schemaVersion' => 1,
            'definitionId' => $id,
            'source' => 'version',
            'version' => $published['version'],
            'program' => $published['program'],
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function import(array $input): array
    {
        $program = $input['program'] ?? $input['draft'] ?? null;
        $this->assertValid($program, false);
        if (isset($input['definitionId']) && is_string($input['definitionId']) && $input['definitionId'] !== '') {
            $publishCheck = WorkflowValidator::validate($program, true, $this->catalogue);
            return $this->patch($input['definitionId'], [
                'expectedRevision' => $input['expectedRevision'] ?? null,
                'draft' => $program,
                'publish' => $publishCheck['ok'],
            ]);
        }
        $name = $this->requireName($input['name'] ?? ($program['name'] ?? null));
        return $this->create([
            'name' => $name,
            'description' => $input['description'] ?? ($program['description'] ?? null),
            'draft' => $program,
        ]);
    }

    public function definitionCount(): int
    {
        return (int) $this->pdo->query('SELECT COUNT(*) FROM workflow_definitions')->fetchColumn();
    }

    /** @return array<string, mixed> */
    private function requireRow(string $id): array
    {
        $row = $this->find($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        return $row;
    }

    /** @return array<string, mixed>|null */
    private function find(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM workflow_definitions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @param array<string, mixed> $row */
    private function requireRevision(array $row, array $input): void
    {
        if (!isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        if ((int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }
    }

    private function requireName(mixed $value): string
    {
        if (!is_string($value) || trim($value) === '' || mb_strlen(trim($value)) > self::MAX_NAME) {
            throw new \InvalidArgumentException('invalid_name');
        }
        return trim($value);
    }

    private function optionalText(mixed $value, int $max): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        if (!is_string($value) || mb_strlen($value) > $max) {
            throw new \InvalidArgumentException('invalid_text');
        }
        return $value;
    }

    private function assertValid(mixed $program, bool $publish): void
    {
        $result = WorkflowValidator::validate($program, $publish, $this->catalogue);
        if ($result['ok'] !== true) {
            throw new WorkflowInvalidException($result['errors']);
        }
    }

    /**
     * @param array<string, mixed> $input
     * @return array{valid: bool, errors: list<array{path: string, code: string, message: string}>, preview: array<string, mixed>}
     */
    public function validateRequest(array $input): array
    {
        $program = $input['program'] ?? null;
        if ($program === null && isset($input['definitionId']) && is_string($input['definitionId']) && $input['definitionId'] !== '') {
            $source = isset($input['source']) && is_string($input['source']) ? $input['source'] : 'draft';
            if ($source === 'version') {
                $version = isset($input['version']) ? (int) $input['version'] : 0;
                $program = $this->version($input['definitionId'], $version)['program'];
            } else {
                $row = $this->requireRow($input['definitionId']);
                $program = $this->decode((string) $row['draft_json']);
            }
        }
        if ($program === null) {
            throw new \InvalidArgumentException('invalid_workflow');
        }
        $publish = ($input['publish'] ?? false) === true;
        $result = WorkflowValidator::validate($program, $publish, $this->catalogue);
        $errors = $result['errors'];
        if (array_key_exists('sampleInputs', $input)) {
            $errors = array_merge($errors, WorkflowValidator::validateSampleInputs($program, $input['sampleInputs']));
        }
        return [
            'valid' => $errors === [],
            'errors' => $errors,
            'preview' => WorkflowValidator::preview($program, $input['sampleInputs'] ?? null, $input['sampleResults'] ?? null),
        ];
    }

    private function encode(mixed $value): string
    {
        $encoded = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (!is_string($encoded)) {
            throw new \InvalidArgumentException('invalid_workflow');
        }
        return $encoded;
    }

    /** @return array<string, mixed> */
    private function decode(string $json): array
    {
        $decoded = json_decode($json, true);
        return is_array($decoded) ? $decoded : [];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function publicDefinition(array $row, bool $includeDraft): array
    {
        $payload = [
            'id' => (string) $row['id'],
            'name' => (string) $row['name'],
            'description' => $row['description'] !== null ? (string) $row['description'] : null,
            'currentVersion' => (int) $row['current_version'],
            'enabled' => ((int) $row['enabled']) === 1,
            'archived' => $row['archived_at'] !== null,
            'revision' => (int) $row['revision'],
            'createdAt' => (string) $row['created_at'],
            'updatedAt' => (string) $row['updated_at'],
        ];
        if ($includeDraft) {
            $payload['draft'] = $this->decode((string) $row['draft_json']);
        }
        return $payload;
    }
}
