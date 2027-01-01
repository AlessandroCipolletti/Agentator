<?php

declare(strict_types=1);

namespace Agentator\Server\Session;

use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Workspace\InventoryService;
use Agentator\Server\Workspace\ProjectService;
use PDO;

final class ConversationService
{
    public const IDLE_STATES = ['idle', 'ready'];

    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private ProjectService $projects,
        private InventoryService $inventory,
        private WorkerAuth $workers,
    ) {
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function create(string $workspaceId, string $workerId, array $input): array
    {
        $projectId = isset($input['projectId']) && is_string($input['projectId']) && $input['projectId'] !== ''
            ? $input['projectId']
            : null;
        $kind = $projectId === null ? 'global' : 'project';
        $snapshot = $kind === 'global'
            ? $this->globalSnapshot($workspaceId)
            : $this->projectSnapshot($workspaceId, $projectId);
        $defaults = $kind === 'project'
            ? (($this->projects->get((string) $projectId)['defaults'] ?? []) ?: [])
            : [];
        $title = isset($input['title']) && is_string($input['title']) && trim($input['title']) !== ''
            ? substr(trim($input['title']), 0, 191)
            : (isset($input['firstPrompt']) && is_string($input['firstPrompt']) && trim($input['firstPrompt']) !== ''
                ? self::titleFromPrompt($input['firstPrompt'], $kind === 'global' ? 'Global session' : 'New session')
                : ($kind === 'global' ? 'Global session' : 'New session'));
        $id = Ids::uuid();
        $profileAlias = (new CredentialService($this->pdo, $this->changes))->resolveAlias($workerId, $input['profileAlias'] ?? null);
        $this->pdo->beginTransaction();
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO sessions
                 (id, project_id, workspace_id, worker_id, scope_snapshot, scope_revision, title, mode_default, model_default,
                  profile_alias, native_session_ref, state, revision, last_activity_at, archived_at, created_at, updated_at)
                 VALUES
                 (:id, :project_id, :workspace_id, :worker_id, :scope_snapshot, :scope_revision, :title, :mode_default, :model_default,
                  :profile_alias, NULL, :state, 1, UTC_TIMESTAMP(), NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $this->assertSnapshot($snapshot);
            $insert->execute([
                'id' => $id,
                'project_id' => $projectId,
                'workspace_id' => $workspaceId,
                'worker_id' => $workerId,
                'scope_snapshot' => json_encode($snapshot, JSON_UNESCAPED_SLASHES),
                'scope_revision' => (int) $snapshot['scopeRevision'],
                'title' => $title,
                'mode_default' => isset($defaults['mode']) && $defaults['mode'] === 'plan' ? 'plan' : 'agent',
                'model_default' => isset($defaults['model']) && in_array($defaults['model'], CapabilityCatalogue::MODELS, true)
                    ? $defaults['model']
                    : 'grok-4.7',
                'profile_alias' => $profileAlias,
                'state' => 'idle',
            ]);
            $this->changes->append('session', $id, 1, 'created');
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
        $sql = 'SELECT * FROM sessions WHERE workspace_id = :workspace_id';
        $params = ['workspace_id' => $workspaceId];
        if (isset($query['projectId']) && is_string($query['projectId']) && $query['projectId'] !== '') {
            $sql .= ' AND project_id = :project_id';
            $params['project_id'] = $query['projectId'];
        }
        if (($query['global'] ?? null) === '1' || ($query['global'] ?? null) === 'true' || ($query['global'] ?? null) === true) {
            $sql .= ' AND project_id IS NULL';
        }
        if ($archive === 'archived') {
            $sql .= ' AND archived_at IS NOT NULL';
        } elseif ($archive !== 'all') {
            $sql .= ' AND archived_at IS NULL';
        }
        if (($query['started'] ?? null) === '1' || ($query['started'] ?? null) === 'true' || ($query['started'] ?? null) === true) {
            $sql .= ' AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id)';
        }
        if (isset($query['after']) && is_string($query['after']) && $query['after'] !== '') {
            $cursor = $this->find($query['after']);
            if ($cursor !== null) {
                $sql .= ' AND (last_activity_at < :activity OR (last_activity_at = :activity_eq AND id < :id))';
                $params['activity'] = $cursor['last_activity_at'];
                $params['activity_eq'] = $cursor['last_activity_at'];
                $params['id'] = $cursor['id'];
            }
        }
        $sql .= ' ORDER BY last_activity_at DESC, id DESC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicSession($row);
            }
        }
        $next = null;
        if (count($rows) > $limit) {
            $rows = array_slice($rows, 0, $limit);
            $next = (string) ($rows[count($rows) - 1]['id'] ?? '');
        }
        return ['items' => $rows, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return array<string, mixed>|null */
    public function get(string $id): ?array
    {
        $row = $this->find($id);
        return $row === null ? null : $this->publicSession($row);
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

        $title = array_key_exists('title', $input) && is_string($input['title']) && trim($input['title']) !== ''
            ? substr(trim($input['title']), 0, 191)
            : (string) $row['title'];
        $archivedAt = $row['archived_at'];
        $state = (string) $row['state'];
        if (array_key_exists('archived', $input)) {
            if (($input['archived'] ?? false) === true) {
                if (!in_array($state, self::IDLE_STATES, true) && ($input['confirmArchive'] ?? false) !== true) {
                    throw new \InvalidArgumentException('archive_requires_confirmation');
                }
                $archivedAt = gmdate('Y-m-d H:i:s');
            } else {
                $archivedAt = null;
            }
        }

        $profileAlias = is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
            ? (string) $row['profile_alias']
            : CredentialService::DEFAULT_ALIAS;
        $manualQuotaSwitch = false;
        $previousAlias = $profileAlias;
        if (array_key_exists('profileAlias', $input)) {
            $safeProfileStates = array_merge(self::IDLE_STATES, ['quota_blocked']);
            if (!in_array($state, $safeProfileStates, true)) {
                throw new \InvalidArgumentException('profile_requires_idle');
            }
            if ((int) ($row['rehydration_required'] ?? 0) === 1) {
                throw new \InvalidArgumentException('rehydration_required');
            }
            $credentials = new CredentialService($this->pdo, $this->changes);
            $previousAlias = is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
                ? (string) $row['profile_alias']
                : CredentialService::DEFAULT_ALIAS;
            $profileAlias = $credentials->resolveAlias((string) $row['worker_id'], $input['profileAlias']);
            $manualQuotaSwitch = $state === 'quota_blocked' && $profileAlias !== $previousAlias;
            if ($manualQuotaSwitch) {
                $credentials->assertManualQuotaSwitch((string) $row['worker_id'], $previousAlias, $profileAlias, (string) $row['id']);
            }
        }

        $snapshot = $this->decodeSnapshot($row['scope_snapshot']);
        $scopeRevision = (int) $row['scope_revision'];
        if (($input['rebind'] ?? false) === true) {
            if (!in_array($state, self::IDLE_STATES, true)) {
                throw new \InvalidArgumentException('rebind_requires_idle');
            }
            $worker = $this->workers->find((string) $row['worker_id']);
            if ($worker === null || $this->workers->reachability($worker) !== 'online') {
                throw new \InvalidArgumentException('rebind_requires_worker');
            }
            $lastInventory = $this->inventory->lastInventoryUnix((string) $row['workspace_id']);
            if ($lastInventory === null || (time() - $lastInventory) > 45) {
                throw new \InvalidArgumentException('rebind_requires_inventory');
            }
            $projectId = $row['project_id'] !== null ? (string) $row['project_id'] : null;
            $snapshot = $projectId === null
                ? $this->globalSnapshot((string) $row['workspace_id'])
                : $this->projectSnapshot((string) $row['workspace_id'], $projectId);
            $this->assertSnapshot($snapshot);
            $scopeRevision = (int) $snapshot['scopeRevision'];
        }

        $this->pdo->beginTransaction();
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE sessions
                 SET title = :title, archived_at = :archived_at, scope_snapshot = :scope_snapshot, scope_revision = :scope_revision,
                     profile_alias = :profile_alias, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected'
            );
            $update->execute([
                'title' => $title,
                'archived_at' => $archivedAt,
                'scope_snapshot' => json_encode($snapshot, JSON_UNESCAPED_SLASHES),
                'scope_revision' => $scopeRevision,
                'profile_alias' => $profileAlias,
                'revision' => $revision,
                'id' => $id,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $kind = ($input['rebind'] ?? false) === true ? 'rebound' : 'updated';
            if (($input['archived'] ?? null) === true) {
                $kind = 'archived';
            }
            if (($input['archived'] ?? null) === false) {
                $kind = 'restored';
            }
            $this->changes->append('session', $id, $revision, $kind);
            if ($manualQuotaSwitch) {
                (new CredentialService($this->pdo, $this->changes))->completeManualQuotaSwitch($id, $profileAlias, $previousAlias ?? $profileAlias);
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->get($id) ?? [];
    }

    /** @return array<string, mixed>|null */
    public function find(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed> */
    public function projectSnapshot(string $workspaceId, string $projectId): array
    {
        $project = $this->projects->get($projectId);
        if ($project === null || (string) $project['workspaceId'] !== $workspaceId) {
            throw new \InvalidArgumentException('missing_project');
        }
        if (($project['archivedAt'] ?? null) !== null) {
            throw new \InvalidArgumentException('project_archived');
        }
        $roots = [];
        $primary = null;
        foreach ($project['roots'] as $root) {
            if (($root['status'] ?? '') !== 'available') {
                throw new \InvalidArgumentException('broken_scope');
            }
            $roots[] = [
                'folderId' => $root['folderId'],
                'relativePath' => $root['relativePath'],
                'access' => $root['access'],
            ];
            if (!empty($root['primary'])) {
                $primary = $root['folderId'];
            }
        }
        if ($primary === null || $roots === []) {
            throw new \InvalidArgumentException('broken_scope');
        }
        $defaults = is_array($project['defaults'] ?? null) ? $project['defaults'] : [];
        return [
            'schemaVersion' => 1,
            'kind' => 'project',
            'workspaceId' => $workspaceId,
            'projectId' => $projectId,
            'scopeRevision' => (int) $project['scopeRevision'],
            'primaryRootId' => $primary,
            'roots' => $roots,
            'projectName' => (string) $project['name'],
            'instruction' => $defaults['instruction'] ?? null,
            'capturedAt' => gmdate('c'),
        ];
    }

    /** @return array<string, mixed> */
    public function globalSnapshot(string $workspaceId): array
    {
        $folders = $this->inventory->availableFolders($workspaceId);
        $roots = [];
        foreach ($folders as $folder) {
            $roots[] = [
                'folderId' => $folder['id'],
                'relativePath' => $folder['relativePath'],
                'access' => 'read_write',
            ];
        }
        return [
            'schemaVersion' => 1,
            'kind' => 'global',
            'workspaceId' => $workspaceId,
            'projectId' => null,
            'scopeRevision' => 1,
            'primaryRootId' => $workspaceId,
            'roots' => $roots,
            'projectName' => null,
            'instruction' => null,
            'capturedAt' => gmdate('c'),
        ];
    }

    /** @return array<string, mixed> */
    private function decodeSnapshot(mixed $json): array
    {
        $decoded = is_string($json) ? json_decode($json, true) : $json;
        if (!is_array($decoded)) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        $this->assertSnapshot($decoded);
        return $decoded;
    }

    /** @param array<string, mixed> $snapshot */
    private function assertSnapshot(array $snapshot): void
    {
        $kind = $snapshot['kind'] ?? null;
        $roots = $snapshot['roots'] ?? null;
        if (($snapshot['schemaVersion'] ?? null) !== 1 || !in_array($kind, ['project', 'global'], true)) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        if (!is_string($snapshot['workspaceId'] ?? null) || !is_string($snapshot['primaryRootId'] ?? null) || !is_array($roots)) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        $maxRoots = $kind === 'global' ? InventoryService::MAX_FOLDERS : 16;
        if (count($roots) > $maxRoots) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        if ($kind === 'project' && (!is_string($snapshot['projectId'] ?? null) || $snapshot['projectId'] === '')) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        if ($kind === 'global' && ($snapshot['projectId'] ?? null) !== null) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        $instruction = $snapshot['instruction'] ?? null;
        if ($instruction !== null && (!is_string($instruction) || strlen($instruction) > 2000)) {
            throw new \InvalidArgumentException('invalid_snapshot');
        }
        if (array_key_exists('projectName', $snapshot)) {
            $projectName = $snapshot['projectName'];
            if ($projectName !== null && (!is_string($projectName) || strlen($projectName) > 191)) {
                throw new \InvalidArgumentException('invalid_snapshot');
            }
        }
        foreach ($roots as $root) {
            if (!is_array($root) || !is_string($root['folderId'] ?? null) || !is_string($root['relativePath'] ?? null)) {
                throw new \InvalidArgumentException('invalid_snapshot');
            }
            if (!in_array($root['access'] ?? null, ['read_write', 'read_only'], true)) {
                throw new \InvalidArgumentException('invalid_snapshot');
            }
        }
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function publicSession(array $row): array
    {
        return [
            'id' => $row['id'],
            'projectId' => $row['project_id'],
            'workspaceId' => $row['workspace_id'],
            'workerId' => $row['worker_id'],
            'title' => $row['title'],
            'mode' => ($row['mode_default'] ?? null) === 'plan' ? 'plan' : 'agent',
            'model' => is_string($row['model_default'] ?? null) && in_array($row['model_default'], CapabilityCatalogue::MODELS, true)
                ? $row['model_default']
                : 'grok-4.7',
            'profileAlias' => is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
                ? $row['profile_alias']
                : CredentialService::DEFAULT_ALIAS,
            'rehydrationRequired' => (int) ($row['rehydration_required'] ?? 0) === 1,
            'rehydrationReason' => $row['rehydration_reason'] ?? null,
            'contextLoss' => (int) ($row['context_loss'] ?? 0) === 1,
            'failoverAlias' => $row['failover_alias'] ?? null,
            'state' => $row['state'],
            'revision' => (int) $row['revision'],
            'scopeRevision' => (int) $row['scope_revision'],
            'scopeSnapshot' => $this->decodeSnapshot($row['scope_snapshot']),
            'nativeSessionRef' => $row['native_session_ref'],
            'archivedAt' => $row['archived_at'] ? gmdate('c', strtotime((string) $row['archived_at'] . ' UTC') ?: time()) : null,
            'lastActivityAt' => gmdate('c', strtotime((string) $row['last_activity_at'] . ' UTC') ?: time()),
            'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            'updatedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
        ];
    }

    public static function titleFromPrompt(string $prompt, string $fallback): string
    {
        $words = preg_split('/\s+/', trim($prompt), -1, PREG_SPLIT_NO_EMPTY) ?: [];
        $title = implode(' ', array_slice($words, 0, 4));
        return $title !== '' ? substr($title, 0, 191) : $fallback;
    }
}
