<?php

declare(strict_types=1);

namespace Agentator\Server\Interaction;

use Agentator\Server\Queue\ChangeLog;
use PDO;

final class PlanPreviewService
{
    public const MAX_PREVIEW = 24000;
    public const MAX_PLAN_BYTES = 262144;

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function accept(string $workerId, int $epoch, array $input): array
    {
        $nativeRequestId = isset($input['nativeRequestId']) && is_string($input['nativeRequestId']) ? $input['nativeRequestId'] : '';
        $nativeSessionId = isset($input['nativeSessionId']) && is_string($input['nativeSessionId']) ? $input['nativeSessionId'] : '';
        $commandId = isset($input['commandId']) && is_string($input['commandId']) ? $input['commandId'] : '';
        $relativePath = isset($input['relativePath']) && is_string($input['relativePath']) ? $input['relativePath'] : '';
        $contentHash = isset($input['contentHash']) && is_string($input['contentHash']) ? strtolower($input['contentHash']) : '';
        $preview = isset($input['preview']) && is_string($input['preview']) ? $input['preview'] : '';
        $rootId = isset($input['rootId']) && is_string($input['rootId']) ? substr($input['rootId'], 0, 64) : '';
        $size = isset($input['size']) ? (int) $input['size'] : 0;
        $fence = isset($input['fencingGeneration']) ? (int) $input['fencingGeneration'] : 0;
        $attempt = isset($input['attempt']) ? (int) $input['attempt'] : 0;
        $truncated = ($input['previewTruncated'] ?? false) === true;

        if ($nativeRequestId === '' || $nativeSessionId === '' || $commandId === '' || $rootId === '') {
            throw new \InvalidArgumentException('invalid_artifact');
        }
        if (!InteractionValidator::isWorkspaceQualifiedPath($relativePath)) {
            throw new \InvalidArgumentException('path_escape');
        }
        if (preg_match('/^[a-f0-9]{64}$/', $contentHash) !== 1) {
            throw new \InvalidArgumentException('invalid_hash');
        }
        if ($size <= 0 || $size > self::MAX_PLAN_BYTES) {
            throw new \InvalidArgumentException('oversize_artifact');
        }
        if (strlen($preview) > self::MAX_PREVIEW) {
            throw new \InvalidArgumentException('oversize_preview');
        }
        if ($preview === '') {
            throw new \InvalidArgumentException('preview_required');
        }
        if (!$truncated) {
            if (strlen($preview) !== $size || hash('sha256', $preview) !== $contentHash) {
                throw new \InvalidArgumentException('hash_mismatch');
            }
        } else {
            $previewLen = strlen($preview);
            if ($size <= $previewLen || $previewLen > self::MAX_PREVIEW || $previewLen < self::MAX_PREVIEW - 3) {
                throw new \InvalidArgumentException('preview_truncated_mismatch');
            }
        }

        $command = $this->pdo->prepare('SELECT * FROM commands WHERE id = :id');
        $command->execute(['id' => $commandId]);
        $commandRow = $command->fetch();
        if (!is_array($commandRow) || (string) $commandRow['worker_id'] !== $workerId) {
            throw new \RuntimeException('missing');
        }
        if ((int) $commandRow['fencing_generation'] !== $fence || (int) $commandRow['attempts'] !== $attempt) {
            throw new \RuntimeException('stale');
        }
        $worker = $this->pdo->prepare('SELECT epoch FROM workers WHERE id = :id');
        $worker->execute(['id' => $workerId]);
        if ((int) $worker->fetchColumn() !== $epoch) {
            throw new \RuntimeException('stale');
        }

        $this->pdo->beginTransaction();
        try {
            $lock = $this->pdo->prepare(
                'SELECT * FROM interactions
                 WHERE worker_id = :worker_id AND native_session_id = :native_session_id
                   AND native_request_id = :native_request_id AND kind = :kind
                   AND command_id = :command_id
                 ORDER BY issued_at DESC LIMIT 1 FOR UPDATE'
            );
            $lock->execute([
                'worker_id' => $workerId,
                'native_session_id' => $nativeSessionId,
                'native_request_id' => $nativeRequestId,
                'kind' => 'plan_review',
                'command_id' => $commandId,
            ]);
            $row = $lock->fetch();
            if (!is_array($row)) {
                $this->pdo->rollBack();
                throw new \RuntimeException('missing');
            }
            if ((string) $row['command_id'] !== $commandId) {
                $this->pdo->rollBack();
                throw new \InvalidArgumentException('command_mismatch');
            }
            if ((string) $row['state'] !== 'pending') {
                $this->pdo->rollBack();
                throw new \RuntimeException('stale');
            }
            if (!$this->rootInSessionScope((string) $row['session_id'], $rootId)) {
                $this->pdo->rollBack();
                throw new \InvalidArgumentException('path_escape');
            }
            $schema = json_decode((string) $row['schema_json'], true);
            $schema = is_array($schema) ? $schema : [];
            $boundedPreview = InteractionValidator::boundSchema('plan_review', [
                ...$schema,
                'planContent' => $preview,
                'preview' => $preview,
                'previewTruncated' => $truncated || $size > strlen($preview),
                'artifact' => [
                    'rootId' => $rootId,
                    'relativePath' => $relativePath,
                    'contentHash' => $contentHash,
                    'size' => $size,
                ],
            ]);
            $encoded = json_encode($boundedPreview, JSON_UNESCAPED_SLASHES);
            if (!is_string($encoded) || strlen($encoded) > InteractionValidator::MAX_SCHEMA_BYTES) {
                $this->pdo->rollBack();
                throw new \InvalidArgumentException('schema_too_large');
            }
            $update = $this->pdo->prepare(
                "UPDATE interactions SET schema_json = :schema_json, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state = 'pending'"
            );
            $update->execute(['schema_json' => $encoded, 'id' => $row['id']]);
            $fresh = $this->pdo->prepare('SELECT state, revision FROM interactions WHERE id = :id');
            $fresh->execute(['id' => $row['id']]);
            $freshRow = $fresh->fetch();
            if (!is_array($freshRow) || (string) $freshRow['state'] !== 'pending') {
                $this->pdo->rollBack();
                throw new \RuntimeException('stale');
            }
            $this->changes->append('interaction', (string) $row['id'], (int) $freshRow['revision'], 'preview');
            $this->pdo->commit();
            return [
                'interactionId' => $row['id'],
                'relativePath' => $relativePath,
                'contentHash' => $contentHash,
                'size' => $size,
                'previewTruncated' => $boundedPreview['previewTruncated'] ?? false,
                'schemaVersion' => 1,
            ];
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    private function rootInSessionScope(string $sessionId, string $rootId): bool
    {
        if ($sessionId === '' || $rootId === '') {
            return false;
        }
        $statement = $this->pdo->prepare('SELECT workspace_id, scope_snapshot FROM sessions WHERE id = :id');
        $statement->execute(['id' => $sessionId]);
        $session = $statement->fetch();
        if (!is_array($session)) {
            return false;
        }
        $snapshot = json_decode((string) $session['scope_snapshot'], true);
        if (!is_array($snapshot)) {
            return false;
        }
        if (($snapshot['kind'] ?? '') === 'global' && $rootId === 'workspace') {
            return true;
        }
        $allowed = [
            (string) ($snapshot['primaryRootId'] ?? ''),
            (string) ($snapshot['workspaceId'] ?? $session['workspace_id'] ?? ''),
        ];
        foreach (is_array($snapshot['roots'] ?? null) ? $snapshot['roots'] : [] as $root) {
            if (is_array($root) && isset($root['folderId']) && is_string($root['folderId'])) {
                $allowed[] = $root['folderId'];
            }
        }
        return in_array($rootId, $allowed, true);
    }
}
