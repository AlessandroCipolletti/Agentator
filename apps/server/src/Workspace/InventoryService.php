<?php

declare(strict_types=1);

namespace Agentator\Server\Workspace;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class InventoryService
{
    public const MAX_FOLDERS = 5000;

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /**
     * @param list<array<string, mixed>> $folders
     * @return array{workspaceId: string, inventoryRevision: int, folderCount: int}
     */
    public function publish(string $workerRowId, array $folders): array
    {
        if (count($folders) > self::MAX_FOLDERS) {
            throw new \InvalidArgumentException('oversized_inventory');
        }
        $workspaceId = $this->workspaceId($workerRowId);
        $normalized = [];
        foreach ($folders as $folder) {
            $stable = isset($folder['stableRootId']) && is_string($folder['stableRootId']) ? $folder['stableRootId'] : '';
            $relative = isset($folder['relativePath']) && is_string($folder['relativePath']) ? $folder['relativePath'] : '';
            $status = isset($folder['status']) && is_string($folder['status']) ? $folder['status'] : 'available';
            if ($stable === '' || strlen($stable) > 64 || !$this->safeRelative($relative) || !in_array($status, ['available', 'unavailable'], true)) {
                throw new \InvalidArgumentException('invalid_inventory');
            }
            $normalized[$stable] = [
                'stableRootId' => $stable,
                'relativePath' => $relative,
                'gitBranch' => isset($folder['gitBranch']) && is_string($folder['gitBranch']) ? substr($folder['gitBranch'], 0, 191) : null,
                'gitRemoteAlias' => isset($folder['gitRemoteAlias']) && is_string($folder['gitRemoteAlias']) ? substr($folder['gitRemoteAlias'], 0, 191) : null,
                'status' => $status,
            ];
        }

        $this->pdo->beginTransaction();
        try {
            $current = $this->pdo->prepare('SELECT inventory_revision FROM workspaces WHERE id = :id FOR UPDATE');
            $current->execute(['id' => $workspaceId]);
            $revision = (int) $current->fetchColumn() + 1;

            $existing = $this->pdo->prepare('SELECT stable_root_id FROM folder_inventory WHERE workspace_id = :workspace_id');
            $existing->execute(['workspace_id' => $workspaceId]);
            $seen = [];
            foreach ($existing->fetchAll() as $row) {
                if (is_array($row)) {
                    $seen[(string) $row['stable_root_id']] = true;
                }
            }

            foreach (array_chunk(array_values($normalized), 100) as $chunk) {
                $placeholders = [];
                $params = [];
                foreach ($chunk as $index => $folder) {
                    $placeholders[] = '(:id_' . $index . ', :workspace_id_' . $index . ', :stable_root_id_' . $index . ', :relative_path_' . $index . ', :git_branch_' . $index . ', :git_remote_alias_' . $index . ', :status_' . $index . ', :inventory_revision_' . $index . ')';
                    $params['id_' . $index] = Ids::uuid();
                    $params['workspace_id_' . $index] = $workspaceId;
                    $params['stable_root_id_' . $index] = $folder['stableRootId'];
                    $params['relative_path_' . $index] = $folder['relativePath'];
                    $params['git_branch_' . $index] = $folder['gitBranch'];
                    $params['git_remote_alias_' . $index] = $folder['gitRemoteAlias'];
                    $params['status_' . $index] = $folder['status'];
                    $params['inventory_revision_' . $index] = $revision;
                    unset($seen[$folder['stableRootId']]);
                }
                $upsert = $this->pdo->prepare(
                    'INSERT INTO folder_inventory
                     (id, workspace_id, stable_root_id, relative_path, git_branch, git_remote_alias, status, inventory_revision)
                     VALUES ' . implode(', ', $placeholders) . '
                     ON DUPLICATE KEY UPDATE
                        relative_path = VALUES(relative_path),
                        git_branch = VALUES(git_branch),
                        git_remote_alias = VALUES(git_remote_alias),
                        status = VALUES(status),
                        inventory_revision = VALUES(inventory_revision)'
                );
                $upsert->execute($params);
            }

            foreach (array_chunk(array_keys($seen), 100) as $missingChunk) {
                $placeholders = [];
                $params = [
                    'inventory_revision' => $revision,
                    'workspace_id' => $workspaceId,
                ];
                foreach ($missingChunk as $index => $missingId) {
                    $placeholders[] = ':missing_' . $index;
                    $params['missing_' . $index] = $missingId;
                }
                $inList = implode(', ', $placeholders);
                $mark = $this->pdo->prepare(
                    "UPDATE folder_inventory
                     SET status = 'unavailable', inventory_revision = :inventory_revision
                     WHERE workspace_id = :workspace_id AND stable_root_id IN (" . $inList . ")
                       AND (
                         id IN (SELECT folder_id FROM project_roots)
                         OR id IN (SELECT local_root_id FROM attachments WHERE local_root_id IS NOT NULL)
                       )"
                );
                $mark->execute($params);
                $dropParams = ['workspace_id' => $workspaceId];
                foreach ($missingChunk as $index => $missingId) {
                    $dropParams['missing_' . $index] = $missingId;
                }
                $drop = $this->pdo->prepare(
                    "DELETE FROM folder_inventory
                     WHERE workspace_id = :workspace_id AND stable_root_id IN (" . $inList . ")
                       AND id NOT IN (SELECT folder_id FROM project_roots)
                       AND id NOT IN (SELECT local_root_id FROM attachments WHERE local_root_id IS NOT NULL)"
                );
                $drop->execute($dropParams);
            }

            $purge = $this->pdo->prepare(
                "DELETE FROM folder_inventory
                 WHERE workspace_id = :workspace_id
                   AND status = 'unavailable'
                   AND id NOT IN (SELECT folder_id FROM project_roots)
                   AND id NOT IN (SELECT local_root_id FROM attachments WHERE local_root_id IS NOT NULL)"
            );
            $purge->execute(['workspace_id' => $workspaceId]);

            $touch = $this->pdo->prepare(
                'UPDATE workspaces
                 SET inventory_revision = :inventory_revision, last_inventory_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $touch->execute(['inventory_revision' => $revision, 'id' => $workspaceId]);
            $this->changes->append('workspace', $workspaceId, $revision, 'inventory');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }

        return [
            'workspaceId' => $workspaceId,
            'inventoryRevision' => $revision,
            'folderCount' => count($normalized),
        ];
    }

    /** @return array<string, mixed> */
    public function workspaceSummary(string $workerRowId): array
    {
        $workspaceId = $this->workspaceId($workerRowId);
        $statement = $this->pdo->prepare('SELECT * FROM workspaces WHERE id = :id');
        $statement->execute(['id' => $workspaceId]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return [];
        }
        return [
            'id' => $row['id'],
            'displayLabel' => $row['display_label'],
            'rootRef' => $row['root_ref'],
            'inventoryRevision' => (int) $row['inventory_revision'],
            'lastInventoryAt' => $row['last_inventory_at']
                ? gmdate('c', strtotime((string) $row['last_inventory_at'] . ' UTC') ?: time())
                : null,
        ];
    }

    /** @return list<array<string, mixed>> */
    public function folders(string $workerRowId, ?string $after = null, int $limit = 50): array
    {
        $workspaceId = $this->workspaceId($workerRowId);
        $limit = max(1, min(100, $limit));
        $visibility = "(status = 'available'
            OR id IN (SELECT folder_id FROM project_roots)
            OR id IN (SELECT local_root_id FROM attachments WHERE local_root_id IS NOT NULL))";
        if ($after !== null && $after !== '') {
            $statement = $this->pdo->prepare(
                "SELECT * FROM folder_inventory
                 WHERE workspace_id = :workspace_id AND relative_path > :after AND {$visibility}
                 ORDER BY relative_path ASC LIMIT :limit"
            );
            $statement->execute(['workspace_id' => $workspaceId, 'after' => $after, 'limit' => $limit]);
        } else {
            $statement = $this->pdo->prepare(
                "SELECT * FROM folder_inventory
                 WHERE workspace_id = :workspace_id AND {$visibility}
                 ORDER BY relative_path ASC LIMIT :limit"
            );
            $statement->execute(['workspace_id' => $workspaceId, 'limit' => $limit]);
        }
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $items[] = [
                'id' => $row['id'],
                'stableRootId' => $row['stable_root_id'],
                'relativePath' => $row['relative_path'],
                'gitBranch' => $row['git_branch'],
                'gitRemoteAlias' => $row['git_remote_alias'],
                'status' => $row['status'],
                'inventoryRevision' => (int) $row['inventory_revision'],
            ];
        }
        return $items;
    }

    /** @return array<string, mixed>|null */
    public function folderById(string $workspaceId, string $folderId): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT * FROM folder_inventory WHERE workspace_id = :workspace_id AND id = :id LIMIT 1'
        );
        $statement->execute(['workspace_id' => $workspaceId, 'id' => $folderId]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return null;
        }
        return [
            'id' => $row['id'],
            'stableRootId' => $row['stable_root_id'],
            'relativePath' => $row['relative_path'],
            'gitBranch' => $row['git_branch'],
            'gitRemoteAlias' => $row['git_remote_alias'],
            'status' => $row['status'],
            'inventoryRevision' => (int) $row['inventory_revision'],
        ];
    }

    /** @return list<array<string, mixed>> */
    public function availableFolders(string $workspaceId): array
    {
        $statement = $this->pdo->prepare(
            "SELECT * FROM folder_inventory WHERE workspace_id = :workspace_id AND status = 'available' ORDER BY relative_path ASC"
        );
        $statement->execute(['workspace_id' => $workspaceId]);
        $items = [];
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $items[] = [
                'id' => $row['id'],
                'stableRootId' => $row['stable_root_id'],
                'relativePath' => $row['relative_path'],
                'status' => $row['status'],
            ];
        }
        return $items;
    }

    public function lastInventoryUnix(string $workspaceId): ?int
    {
        $statement = $this->pdo->prepare('SELECT last_inventory_at FROM workspaces WHERE id = :id');
        $statement->execute(['id' => $workspaceId]);
        $value = $statement->fetchColumn();
        if (!is_string($value) || $value === '') {
            return null;
        }
        $unix = strtotime($value . ' UTC');
        return $unix === false ? null : $unix;
    }

    public function workspaceId(string $workerRowId): string
    {
        $statement = $this->pdo->prepare('SELECT id FROM workspaces WHERE worker_id = :worker_id');
        $statement->execute(['worker_id' => $workerRowId]);
        $existing = $statement->fetchColumn();
        if (is_string($existing) && $existing !== '') {
            return $existing;
        }
        $id = Ids::uuid();
        $insert = $this->pdo->prepare(
            'INSERT INTO workspaces (id, worker_id, display_label, root_ref, inventory_revision, last_inventory_at, created_at, updated_at)
             VALUES (:id, :worker_id, :display_label, :root_ref, 0, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $insert->execute([
            'id' => $id,
            'worker_id' => $workerRowId,
            'display_label' => 'Local workspace',
            'root_ref' => 'local-workspace',
        ]);
        return $id;
    }

    private function safeRelative(string $relative): bool
    {
        if ($relative === '' || strlen($relative) > 512) {
            return false;
        }
        if (str_starts_with($relative, '/') || str_contains($relative, "\0") || str_contains($relative, '\\')) {
            return false;
        }
        foreach (explode('/', $relative) as $part) {
            if ($part === '' || $part === '.' || $part === '..') {
                return false;
            }
        }
        return true;
    }
}
