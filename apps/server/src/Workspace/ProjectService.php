<?php

declare(strict_types=1);

namespace Agentator\Server\Workspace;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class ProjectService
{
    public const MAX_ROOTS = 16;
    public const MAX_NAME = 191;
    public const MAX_DESCRIPTION = 1000;
    public const MAX_INSTRUCTION = 2000;
    public const ACCESS = ['read_write', 'read_only'];

    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private InventoryService $inventory,
    ) {
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function create(string $workspaceId, array $input): array
    {
        $parsed = $this->parseWrite($workspaceId, $input, true);
        $id = Ids::uuid();
        $this->pdo->beginTransaction();
        try {
            $sort = isset($input['sortOrder']) ? (int) $input['sortOrder'] : $this->nextSortOrder($workspaceId);
            $insert = $this->pdo->prepare(
                'INSERT INTO projects
                 (id, workspace_id, name, description, defaults_json, sort_order, scope_revision, archived_at, revision, created_at, updated_at)
                 VALUES
                 (:id, :workspace_id, :name, :description, :defaults_json, :sort_order, 1, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'workspace_id' => $workspaceId,
                'name' => $parsed['name'],
                'description' => $parsed['description'],
                'defaults_json' => json_encode($parsed['defaults'], JSON_UNESCAPED_SLASHES),
                'sort_order' => $sort,
            ]);
            $this->replaceRoots($id, $parsed['roots']);
            $this->changes->append('project', $id, 1, 'created');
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
    public function list(string $workspaceId, array $query): array
    {
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $archive = isset($query['archive']) && is_string($query['archive']) ? $query['archive'] : 'active';
        $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : null;
        $sql = 'SELECT * FROM projects WHERE workspace_id = :workspace_id';
        $params = ['workspace_id' => $workspaceId];
        if ($archive === 'archived') {
            $sql .= ' AND archived_at IS NOT NULL';
        } elseif ($archive !== 'all') {
            $sql .= ' AND archived_at IS NULL';
        }
        if ($after !== null && $after !== '') {
            $cursor = $this->find($after);
            if ($cursor !== null) {
                $sql .= ' AND (sort_order > :sort_order OR (sort_order = :sort_order_eq AND name > :name) OR (sort_order = :sort_order_eq2 AND name = :name_eq AND id > :id))';
                $params['sort_order'] = (int) $cursor['sort_order'];
                $params['sort_order_eq'] = (int) $cursor['sort_order'];
                $params['sort_order_eq2'] = (int) $cursor['sort_order'];
                $params['name'] = (string) $cursor['name'];
                $params['name_eq'] = (string) $cursor['name'];
                $params['id'] = (string) $cursor['id'];
            }
        }
        $sql .= ' ORDER BY sort_order ASC, name ASC, id ASC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicProject($row, true);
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
        return $row === null ? null : $this->publicProject($row, true);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patch(string $id, array $input): array
    {
        $row = $this->find($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        if (!isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        if ((int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }

        $name = array_key_exists('name', $input) ? $this->requireName($input['name']) : (string) $row['name'];
        $description = array_key_exists('description', $input)
            ? $this->optionalText($input['description'], self::MAX_DESCRIPTION)
            : ($row['description'] !== null ? (string) $row['description'] : null);
        $defaults = $this->decodeDefaults($row['defaults_json']);
        if (isset($input['defaults']) && is_array($input['defaults'])) {
            $defaults = $this->parseDefaults($input['defaults'], $defaults);
        }
        if (array_key_exists('instruction', $input)) {
            $defaults['instruction'] = $this->optionalText($input['instruction'], self::MAX_INSTRUCTION);
        }
        $sort = array_key_exists('sortOrder', $input) ? (int) $input['sortOrder'] : (int) $row['sort_order'];
        $archivedAt = $row['archived_at'];
        if (array_key_exists('archived', $input)) {
            $archivedAt = ($input['archived'] ?? false) === true ? gmdate('Y-m-d H:i:s') : null;
        }
        $rootsChanged = isset($input['roots']) || isset($input['primaryFolderId']);
        $roots = $rootsChanged
            ? $this->parseRoots((string) $row['workspace_id'], $input, false)
            : $this->roots($id);

        $this->pdo->beginTransaction();
        try {
            $scopeRevision = (int) $row['scope_revision'] + ($rootsChanged ? 1 : 0);
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE projects
                 SET name = :name, description = :description, defaults_json = :defaults_json, sort_order = :sort_order,
                     scope_revision = :scope_revision, archived_at = :archived_at, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected'
            );
            $update->execute([
                'name' => $name,
                'description' => $description,
                'defaults_json' => json_encode($defaults, JSON_UNESCAPED_SLASHES),
                'sort_order' => $sort,
                'scope_revision' => $scopeRevision,
                'archived_at' => $archivedAt,
                'revision' => $revision,
                'id' => $id,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            if ($rootsChanged) {
                $this->replaceRoots($id, $roots);
            }
            $kind = $rootsChanged ? 'scope' : ((($input['archived'] ?? null) === true) ? 'archived' : 'updated');
            if (($input['archived'] ?? null) === false) {
                $kind = 'restored';
            }
            $this->changes->append('project', $id, $revision, $kind);
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    /** @return list<array<string, mixed>> */
    public function roots(string $projectId): array
    {
        $statement = $this->pdo->prepare(
            'SELECT pr.folder_id, pr.permissions, pr.is_primary, fi.relative_path, fi.stable_root_id, fi.status
             FROM project_roots pr
             INNER JOIN folder_inventory fi ON fi.id = pr.folder_id
             WHERE pr.project_id = :project_id
             ORDER BY pr.is_primary DESC, fi.relative_path ASC'
        );
        $statement->execute(['project_id' => $projectId]);
        $roots = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $roots[] = [
                'folderId' => $row['folder_id'],
                'stableRootId' => $row['stable_root_id'],
                'relativePath' => $row['relative_path'],
                'access' => $row['permissions'],
                'primary' => ((int) $row['is_primary']) === 1,
                'status' => $row['status'],
                'broken' => ($row['status'] ?? '') !== 'available',
            ];
        }
        return $roots;
    }

    /** @return array<string, mixed>|null */
    public function find(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM projects WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /**
     * @param array<string, mixed> $input
     * @return array{name: string, description: string|null, defaults: array<string, mixed>, roots: list<array<string, mixed>>}
     */
    private function parseWrite(string $workspaceId, array $input, bool $creating): array
    {
        return [
            'name' => $this->requireName($input['name'] ?? null),
            'description' => $this->optionalText($input['description'] ?? null, self::MAX_DESCRIPTION),
            'defaults' => $this->parseDefaults(is_array($input['defaults'] ?? null) ? $input['defaults'] : [], [
                'instruction' => $this->optionalText($input['instruction'] ?? null, self::MAX_INSTRUCTION),
                'model' => null,
                'mode' => null,
                'concurrency' => null,
            ]),
            'roots' => $this->parseRoots($workspaceId, $input, $creating),
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return list<array<string, mixed>>
     */
    private function parseRoots(string $workspaceId, array $input, bool $creating): array
    {
        $raw = $input['roots'] ?? null;
        if (!is_array($raw) || $raw === []) {
            throw new \InvalidArgumentException('roots_required');
        }
        if (count($raw) > self::MAX_ROOTS) {
            throw new \InvalidArgumentException('too_many_roots');
        }
        $primaryId = isset($input['primaryFolderId']) && is_string($input['primaryFolderId']) ? $input['primaryFolderId'] : '';
        $roots = [];
        $seen = [];
        $primaryCount = 0;
        foreach ($raw as $item) {
            if (!is_array($item)) {
                throw new \InvalidArgumentException('invalid_root');
            }
            $folderId = isset($item['folderId']) && is_string($item['folderId']) ? $item['folderId'] : '';
            $access = isset($item['access']) && is_string($item['access']) ? $item['access'] : 'read_write';
            if ($folderId === '' || isset($seen[$folderId]) || !in_array($access, self::ACCESS, true)) {
                throw new \InvalidArgumentException('invalid_root');
            }
            $folder = $this->inventory->folderById($workspaceId, $folderId);
            if ($folder === null) {
                throw new \InvalidArgumentException('unknown_folder');
            }
            $isPrimary = ($item['primary'] ?? false) === true || $folderId === $primaryId;
            if ($isPrimary) {
                $primaryCount++;
                if ($access !== 'read_write') {
                    throw new \InvalidArgumentException('primary_must_be_writable');
                }
            }
            $seen[$folderId] = true;
            $roots[] = [
                'folderId' => $folderId,
                'relativePath' => $folder['relativePath'],
                'access' => $access,
                'primary' => $isPrimary,
                'status' => $folder['status'],
            ];
        }
        if ($primaryCount !== 1) {
            throw new \InvalidArgumentException('primary_required');
        }
        return $roots;
    }

    /** @param list<array<string, mixed>> $roots */
    private function replaceRoots(string $projectId, array $roots): void
    {
        $delete = $this->pdo->prepare('DELETE FROM project_roots WHERE project_id = :project_id');
        $delete->execute(['project_id' => $projectId]);
        $insert = $this->pdo->prepare(
            'INSERT INTO project_roots (project_id, folder_id, permissions, is_primary)
             VALUES (:project_id, :folder_id, :permissions, :is_primary)'
        );
        foreach ($roots as $root) {
            $insert->execute([
                'project_id' => $projectId,
                'folder_id' => $root['folderId'],
                'permissions' => $root['access'],
                'is_primary' => !empty($root['primary']) ? 1 : 0,
            ]);
        }
    }

    private function nextSortOrder(string $workspaceId): int
    {
        $statement = $this->pdo->prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 FROM projects WHERE workspace_id = :workspace_id');
        $statement->execute(['workspace_id' => $workspaceId]);
        return (int) $statement->fetchColumn();
    }

    private function requireName(mixed $value): string
    {
        if (!is_string($value)) {
            throw new \InvalidArgumentException('invalid_name');
        }
        $name = trim($value);
        if ($name === '' || strlen($name) > self::MAX_NAME) {
            throw new \InvalidArgumentException('invalid_name');
        }
        return $name;
    }

    private function optionalText(mixed $value, int $max): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        if (!is_string($value) || strlen($value) > $max) {
            throw new \InvalidArgumentException('invalid_text');
        }
        return $value;
    }

    /**
     * @param array<string, mixed> $input
     * @param array<string, mixed> $base
     * @return array<string, mixed>
     */
    private function parseDefaults(array $input, array $base): array
    {
        $defaults = $base;
        foreach (['model', 'mode', 'instruction'] as $key) {
            if (array_key_exists($key, $input)) {
                $defaults[$key] = $this->optionalText($input[$key], $key === 'instruction' ? self::MAX_INSTRUCTION : 64);
            }
        }
        if (array_key_exists('concurrency', $input)) {
            $value = $input['concurrency'];
            if ($value !== null && ((!is_int($value) && !is_numeric($value)) || (int) $value < 1 || (int) $value > 8)) {
                throw new \InvalidArgumentException('invalid_concurrency');
            }
            $defaults['concurrency'] = $value === null ? null : (int) $value;
        }
        return $defaults;
    }

    /** @return array<string, mixed> */
    private function decodeDefaults(mixed $json): array
    {
        $decoded = is_string($json) ? json_decode($json, true) : $json;
        return is_array($decoded) ? $decoded : ['instruction' => null, 'model' => null, 'mode' => null, 'concurrency' => null];
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function publicProject(array $row, bool $withRoots): array
    {
        $roots = $this->roots((string) $row['id']);
        $broken = false;
        foreach ($roots as $root) {
            if (!empty($root['broken'])) {
                $broken = true;
            }
        }
        $public = [
            'id' => $row['id'],
            'workspaceId' => $row['workspace_id'],
            'name' => $row['name'],
            'description' => $row['description'],
            'defaults' => $this->decodeDefaults($row['defaults_json']),
            'sortOrder' => (int) $row['sort_order'],
            'scopeRevision' => (int) $row['scope_revision'],
            'revision' => (int) $row['revision'],
            'archivedAt' => $row['archived_at'] ? gmdate('c', strtotime((string) $row['archived_at'] . ' UTC') ?: time()) : null,
            'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            'updatedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
            'brokenRoots' => $broken,
        ];
        if ($withRoots) {
            $public['roots'] = $roots;
        }
        return $public;
    }
}
