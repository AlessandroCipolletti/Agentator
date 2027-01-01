<?php

declare(strict_types=1);

namespace Agentator\Server\Attachment;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class AttachmentService
{
    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private string $storageRoot,
    ) {
    }

    /**
     * @return array<string, mixed>
     */
    public function storeUpload(string $authSessionId, string $sessionId, string $bytes, string $originalName, string $mime): array
    {
        if ($sessionId !== '') {
            $this->assertSession($sessionId);
        }
        if ($bytes === '' || AttachmentPolicy::looksLikeHtml($bytes) || AttachmentPolicy::looksLikeExecutable($bytes)) {
            throw new \InvalidArgumentException('invalid_upload');
        }
        if (!AttachmentPolicy::isAllowedName($originalName) || AttachmentPolicy::isExecutableName($originalName)) {
            throw new \InvalidArgumentException('invalid_upload');
        }
        if (!AttachmentPolicy::isAllowedMime($originalName, $mime)) {
            throw new \InvalidArgumentException('invalid_mime');
        }
        $this->purgeExpiredUnused();
        $limits = (new StorageLimits($this->pdo, $this->changes))->current();
        $audio = AttachmentPolicy::isAudioName($originalName);
        $cap = min(
            $audio ? (int) $limits['maxAudioBytes'] : (int) $limits['maxFileBytes'],
            AttachmentPolicy::hostUploadMaxBytes(),
        );
        if (strlen($bytes) > $cap) {
            throw new \InvalidArgumentException('oversize');
        }
        if ($sessionId !== '') {
            $this->assertCount($sessionId, (int) $limits['maxAttachmentsPerSession']);
        } else {
            $this->assertDraftCount($authSessionId, (int) $limits['maxAttachmentsPerSession']);
        }
        $display = AttachmentPolicy::sanitizeDisplayName($originalName);
        $id = Ids::uuid();
        $key = str_replace('-', '', $id);
        $dir = rtrim($this->storageRoot, '/') . '/attachments';
        if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
            throw new \RuntimeException('storage_unavailable');
        }
        $path = $dir . '/' . $key;
        if (file_put_contents($path, $bytes) === false) {
            throw new \RuntimeException('storage_unavailable');
        }
        chmod($path, 0600);
        $hash = hash('sha256', $bytes);
        $kind = $audio ? 'audio' : (str_ends_with(strtolower($display), '.plan.md') || str_ends_with(strtolower($display), '.md') ? 'plan_artifact' : 'upload');
        $this->insert($id, [
            'kind' => $kind,
            'display_name' => $display,
            'storage_key' => $key,
            'local_root_id' => null,
            'local_relative_path' => null,
            'mime_type' => substr($mime !== '' ? $mime : 'application/octet-stream', 0, 127),
            'byte_size' => strlen($bytes),
            'content_hash' => $hash,
            'session_id' => $sessionId !== '' ? $sessionId : null,
            'auth_session_id' => $authSessionId,
            'retention_status' => $audio ? 'staging' : 'active',
        ]);
        return $this->publicRow($this->row($id));
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function attachLocal(string $authSessionId, string $sessionId, array $input): array
    {
        $this->assertSession($sessionId);
        $rootId = isset($input['rootId']) && is_string($input['rootId']) ? substr($input['rootId'], 0, 64) : '';
        $relative = isset($input['relativePath']) && is_string($input['relativePath']) ? $input['relativePath'] : '';
        $hash = isset($input['contentHash']) && is_string($input['contentHash']) ? strtolower($input['contentHash']) : '';
        $hash = str_starts_with($hash, 'sha256:') ? substr($hash, 7) : $hash;
        $size = isset($input['byteSize']) ? (int) $input['byteSize'] : 0;
        $name = isset($input['displayName']) && is_string($input['displayName']) ? $input['displayName'] : basename($relative);
        if ($rootId === '' || !$this->safeRelative($relative) || preg_match('/^[a-f0-9]{64}$/', $hash) !== 1 || $size <= 0) {
            throw new \InvalidArgumentException('invalid_local_ref');
        }
        if (AttachmentPolicy::isExecutableName($name) || $this->isSecretName($name)) {
            throw new \InvalidArgumentException('invalid_local_ref');
        }
        $listing = $this->listing($sessionId);
        if ((int) $listing['revision'] > 0) {
            $matched = false;
            foreach ($listing['files'] as $file) {
                if (!is_array($file)) {
                    continue;
                }
                $listedHash = isset($file['contentHash']) && is_string($file['contentHash']) ? strtolower($file['contentHash']) : '';
                $listedHash = str_starts_with($listedHash, 'sha256:') ? substr($listedHash, 7) : $listedHash;
                if (($file['rootId'] ?? '') === $rootId && ($file['relativePath'] ?? '') === $relative) {
                    if ($listedHash !== $hash || (int) ($file['byteSize'] ?? 0) !== $size) {
                        throw new \RuntimeException('hash_mismatch');
                    }
                    $matched = true;
                    break;
                }
            }
            if (!$matched) {
                throw new \InvalidArgumentException('stale_file');
            }
        }
        $limits = (new StorageLimits($this->pdo, $this->changes))->current();
        if ($size > (int) $limits['maxFileBytes']) {
            throw new \InvalidArgumentException('oversize');
        }
        $this->assertCount($sessionId, (int) $limits['maxAttachmentsPerSession']);
        $folder = $this->pdo->prepare('SELECT id FROM folder_inventory WHERE id = :id');
        $folder->execute(['id' => $rootId]);
        if (!is_string($folder->fetchColumn())) {
            throw new \InvalidArgumentException('unknown_root');
        }
        $id = Ids::uuid();
        $kind = str_ends_with(strtolower($relative), '.plan.md') ? 'plan_artifact' : 'local_ref';
        $this->insert($id, [
            'kind' => $kind,
            'display_name' => AttachmentPolicy::sanitizeDisplayName($name),
            'storage_key' => null,
            'local_root_id' => $rootId,
            'local_relative_path' => substr($relative, 0, 512),
            'mime_type' => 'application/octet-stream',
            'byte_size' => $size,
            'content_hash' => $hash,
            'session_id' => $sessionId,
            'auth_session_id' => $authSessionId,
            'retention_status' => 'active',
        ]);
        return $this->publicRow($this->row($id));
    }

    /** @return array<string, mixed> */
    public function metadata(string $id): array
    {
        $row = $this->row($id);
        if ($row === null || (string) $row['retention_status'] === 'deleted') {
            throw new \InvalidArgumentException('missing');
        }
        return $this->publicRow($row);
    }

    /** @return array{bytes: string, name: string, mime: string} */
    public function download(string $id): array
    {
        $row = $this->row($id);
        if ($row === null || (string) $row['retention_status'] === 'deleted' || !is_string($row['storage_key'] ?? null)) {
            throw new \InvalidArgumentException('missing');
        }
        $path = $this->pathFor((string) $row['storage_key']);
        $bytes = is_file($path) ? file_get_contents($path) : false;
        if (!is_string($bytes) || hash('sha256', $bytes) !== (string) $row['content_hash']) {
            throw new \RuntimeException('hash_mismatch');
        }
        return [
            'bytes' => $bytes,
            'name' => (string) $row['display_name'],
            'mime' => (string) $row['mime_type'],
        ];
    }

    public function workerMayDownload(string $workerId, string $id): bool
    {
        $row = $this->row($id);
        if ($row === null || (string) $row['retention_status'] === 'deleted' || !is_string($row['storage_key'] ?? null)) {
            return false;
        }
        $sessionId = (string) ($row['session_id'] ?? '');
        if ($sessionId !== '') {
            $session = $this->pdo->prepare('SELECT worker_id FROM sessions WHERE id = :id');
            $session->execute(['id' => $sessionId]);
            if ((string) $session->fetchColumn() !== $workerId) {
                return false;
            }
        }
        $job = $this->pdo->prepare(
            "SELECT id FROM transcription_jobs
             WHERE audio_attachment_id = :attachment_id AND worker_id = :worker_id AND status IN ('claimed', 'running')
             LIMIT 1"
        );
        $job->execute(['attachment_id' => $id, 'worker_id' => $workerId]);
        if (is_string($job->fetchColumn())) {
            return true;
        }
        $commands = $this->pdo->prepare(
            "SELECT payload FROM commands
             WHERE worker_id = :worker_id AND status IN ('queued', 'claimed', 'running')"
        );
        $commands->execute(['worker_id' => $workerId]);
        foreach ($commands->fetchAll() ?: [] as $command) {
            if (is_array($command) && str_contains((string) ($command['payload'] ?? ''), $id)) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function storePreview(string $workerId, array $input): array
    {
        $id = isset($input['attachmentId']) && is_string($input['attachmentId']) ? $input['attachmentId'] : '';
        $hash = isset($input['contentHash']) && is_string($input['contentHash']) ? strtolower($input['contentHash']) : '';
        $hash = str_starts_with($hash, 'sha256:') ? substr($hash, 7) : $hash;
        $size = isset($input['size']) ? (int) $input['size'] : 0;
        $preview = isset($input['preview']) && is_string($input['preview']) ? $input['preview'] : '';
        $truncated = ($input['previewTruncated'] ?? false) === true;
        $row = $this->row($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        $session = $this->pdo->prepare('SELECT worker_id FROM sessions WHERE id = :id');
        $session->execute(['id' => (string) $row['session_id']]);
        if ((string) $session->fetchColumn() !== $workerId) {
            throw new \RuntimeException('forbidden');
        }
        if ($hash !== (string) $row['content_hash'] || $size !== (int) $row['byte_size']) {
            throw new \InvalidArgumentException('stale_file');
        }
        if ($preview === '' || strlen($preview) > 24000 || AttachmentPolicy::looksLikeHtml($preview)) {
            throw new \InvalidArgumentException('invalid_preview');
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                'UPDATE attachments
                 SET preview_text = :preview_text, preview_truncated = :preview_truncated, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected'
            );
            $update->execute([
                'preview_text' => $preview,
                'preview_truncated' => $truncated ? 1 : 0,
                'revision' => $revision,
                'id' => $id,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('attachment', $id, $revision, 'preview');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->publicRow($this->row($id) ?? []);
    }

    /**
     * @return list<array<string, mixed>>
     */
    public function listUnused(int $limit = 40): array
    {
        $bounded = max(1, min(40, $limit));
        $statement = $this->pdo->query(
            "SELECT * FROM attachments WHERE retention_status <> 'deleted' ORDER BY updated_at DESC LIMIT 80"
        );
        $unused = [];
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row) || !is_string($row['id'] ?? null) || $this->isReferenced((string) $row['id'])) {
                continue;
            }
            $public = $this->publicRow($row);
            $public['preview'] = null;
            $public['previewTruncated'] = false;
            $unused[] = $public;
            if (count($unused) >= $bounded) {
                break;
            }
        }
        return $unused;
    }

    public function deleteUnused(string $id): array
    {
        $row = $this->row($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        if ($this->isReferenced($id)) {
            throw new \RuntimeException('active_reference');
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE attachments
                 SET retention_status = 'deleted', deleted_at = UTC_TIMESTAMP(), revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id"
            );
            $update->execute(['revision' => $revision, 'id' => $id]);
            $this->changes->append('attachment', $id, $revision, 'deleted');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        if (is_string($row['storage_key'] ?? null)) {
            $path = $this->pathFor((string) $row['storage_key']);
            if (is_file($path)) {
                unlink($path);
            }
        }
        return $this->publicRow($this->row($id) ?? []);
    }

    public function deleteAudioFile(string $id): void
    {
        $limits = (new StorageLimits($this->pdo, $this->changes))->current();
        if ($limits['retainAudio']) {
            return;
        }
        $row = $this->row($id);
        if ($row === null || (string) $row['kind'] !== 'audio' || !is_string($row['storage_key'] ?? null)) {
            return;
        }
        $path = $this->pathFor((string) $row['storage_key']);
        if (is_file($path)) {
            unlink($path);
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $this->pdo->prepare(
                "UPDATE attachments SET retention_status = 'retained', storage_key = NULL, revision = :revision, updated_at = UTC_TIMESTAMP() WHERE id = :id"
            )->execute(['revision' => $revision, 'id' => $id]);
            $this->changes->append('attachment', $id, $revision, 'audio_deleted');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function purgeExpiredUnused(): int
    {
        $limits = (new StorageLimits($this->pdo, $this->changes))->current();
        $hours = max(1, (int) $limits['retentionHours']);
        $statement = $this->pdo->prepare(
            "SELECT id FROM attachments
             WHERE retention_status IN ('staging', 'retained')
               AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL :hours HOUR)"
        );
        $statement->execute(['hours' => $hours]);
        $removed = 0;
        foreach ($statement->fetchAll(PDO::FETCH_COLUMN) ?: [] as $id) {
            if (!is_string($id) || $this->isReferenced($id)) {
                continue;
            }
            $this->deleteUnused($id);
            $removed++;
        }
        return $removed;
    }

    /**
     * @param list<array<string, mixed>> $files
     * @return array<string, mixed>
     */
    public function storeListing(string $workerId, string $sessionId, array $files): array
    {
        $session = $this->pdo->prepare('SELECT worker_id FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        if ((string) $session->fetchColumn() !== $workerId) {
            throw new \RuntimeException('forbidden');
        }
        $bounded = [];
        foreach (array_slice($files, 0, 80) as $file) {
            if (!is_array($file)) {
                continue;
            }
            $relative = isset($file['relativePath']) && is_string($file['relativePath']) ? $file['relativePath'] : '';
            $hash = isset($file['contentHash']) && is_string($file['contentHash']) ? strtolower($file['contentHash']) : '';
            $hash = str_starts_with($hash, 'sha256:') ? substr($hash, 7) : $hash;
            $name = isset($file['displayName']) && is_string($file['displayName']) ? $file['displayName'] : basename($relative);
            if (!$this->safeRelative($relative) || preg_match('/^[a-f0-9]{64}$/', $hash) !== 1) {
                continue;
            }
            if (AttachmentPolicy::isExecutableName($name) || $this->isSecretName($name)) {
                continue;
            }
            $bounded[] = [
                'rootId' => isset($file['rootId']) && is_string($file['rootId']) ? substr($file['rootId'], 0, 64) : '',
                'relativePath' => substr($relative, 0, 512),
                'displayName' => AttachmentPolicy::sanitizeDisplayName($name),
                'byteSize' => isset($file['byteSize']) ? (int) $file['byteSize'] : 0,
                'contentHash' => 'sha256:' . $hash,
            ];
        }
        $json = json_encode($bounded, JSON_UNESCAPED_SLASHES) ?: '[]';
        $existing = $this->pdo->prepare('SELECT revision FROM attachment_listings WHERE session_id = :session_id');
        $existing->execute(['session_id' => $sessionId]);
        $revision = ((int) $existing->fetchColumn()) + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $upsert = $this->pdo->prepare(
                'INSERT INTO attachment_listings (session_id, files_json, revision, updated_at)
                 VALUES (:session_id, :files_json, :revision, UTC_TIMESTAMP())
                 ON DUPLICATE KEY UPDATE files_json = :files_json_update, revision = :revision_update, updated_at = UTC_TIMESTAMP()'
            );
            $upsert->execute([
                'session_id' => $sessionId,
                'files_json' => $json,
                'revision' => $revision,
                'files_json_update' => $json,
                'revision_update' => $revision,
            ]);
            $this->changes->append('attachment_listing', $sessionId, $revision, 'updated');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->listing($sessionId);
    }

    /** @return array<string, mixed> */
    public function listing(string $sessionId): array
    {
        $statement = $this->pdo->prepare('SELECT files_json, revision FROM attachment_listings WHERE session_id = :session_id');
        $statement->execute(['session_id' => $sessionId]);
        $row = $statement->fetch();
        $files = [];
        if (is_array($row) && is_string($row['files_json'] ?? null)) {
            $decoded = json_decode((string) $row['files_json'], true);
            $files = is_array($decoded) ? $decoded : [];
        }
        return [
            'sessionId' => $sessionId,
            'files' => $files,
            'revision' => is_array($row) ? (int) ($row['revision'] ?? 0) : 0,
            'schemaVersion' => 1,
        ];
    }

    /** @return array<string, mixed>|null */
    public function bindToSession(string $attachmentId, string $sessionId, string $authSessionId): ?array
    {
        $this->assertSession($sessionId);
        $row = $this->row($attachmentId);
        if ($row === null || (string) $row['retention_status'] === 'deleted') {
            return null;
        }
        $currentSession = (string) ($row['session_id'] ?? '');
        if ($currentSession === $sessionId) {
            return $this->publicRow($row);
        }
        if ($currentSession !== '' || (string) ($row['auth_session_id'] ?? '') !== $authSessionId) {
            return null;
        }
        $update = $this->pdo->prepare(
            'UPDATE attachments SET session_id = :session_id, revision = revision + 1, updated_at = UTC_TIMESTAMP() WHERE id = :id AND session_id IS NULL'
        );
        $update->execute(['session_id' => $sessionId, 'id' => $attachmentId]);
        $fresh = $this->row($attachmentId);
        return $fresh === null ? null : $this->publicRow($fresh);
    }

    public function ownedByAuth(string $attachmentId, string $authSessionId): bool
    {
        $row = $this->row($attachmentId);
        return $row !== null
            && (string) ($row['auth_session_id'] ?? '') === $authSessionId
            && (string) $row['retention_status'] !== 'deleted';
    }

    /** @return array<string, mixed>|null */
    public function ownedForSend(string $sessionId, string $attachmentId): ?array
    {
        $row = $this->row($attachmentId);
        if ($row === null || (string) $row['session_id'] !== $sessionId || (string) $row['retention_status'] === 'deleted') {
            return null;
        }
        if ((string) $row['kind'] === 'audio') {
            return null;
        }
        return $this->publicRow($row);
    }

    /** @param array<string, mixed> $fields */
    private function insert(string $id, array $fields): void
    {
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO attachments
                 (id, kind, display_name, storage_key, local_root_id, local_relative_path, mime_type, byte_size, content_hash,
                  session_id, run_id, auth_session_id, retention_status, preview_text, preview_truncated, revision, created_at, updated_at)
                 VALUES
                 (:id, :kind, :display_name, :storage_key, :local_root_id, :local_relative_path, :mime_type, :byte_size, :content_hash,
                  :session_id, NULL, :auth_session_id, :retention_status, NULL, 0, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'kind' => $fields['kind'],
                'display_name' => $fields['display_name'],
                'storage_key' => $fields['storage_key'],
                'local_root_id' => $fields['local_root_id'],
                'local_relative_path' => $fields['local_relative_path'],
                'mime_type' => $fields['mime_type'],
                'byte_size' => $fields['byte_size'],
                'content_hash' => $fields['content_hash'],
                'session_id' => $fields['session_id'],
                'auth_session_id' => $fields['auth_session_id'],
                'retention_status' => $fields['retention_status'],
            ]);
            $this->changes->append('attachment', $id, 1, 'created');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    private function assertSession(string $sessionId): void
    {
        $statement = $this->pdo->prepare('SELECT id FROM sessions WHERE id = :id');
        $statement->execute(['id' => $sessionId]);
        if (!is_string($statement->fetchColumn())) {
            throw new \InvalidArgumentException('missing_session');
        }
    }

    private function assertCount(string $sessionId, int $max): void
    {
        $statement = $this->pdo->prepare(
            "SELECT COUNT(*) FROM attachments WHERE session_id = :session_id AND retention_status <> 'deleted'"
        );
        $statement->execute(['session_id' => $sessionId]);
        if ((int) $statement->fetchColumn() >= $max) {
            throw new \InvalidArgumentException('count_overflow');
        }
    }

    private function assertDraftCount(string $authSessionId, int $max): void
    {
        $statement = $this->pdo->prepare(
            "SELECT COUNT(*) FROM attachments WHERE session_id IS NULL AND auth_session_id = :auth_session_id AND retention_status <> 'deleted'"
        );
        $statement->execute(['auth_session_id' => $authSessionId]);
        if ((int) $statement->fetchColumn() >= $max) {
            throw new \InvalidArgumentException('count_overflow');
        }
    }

    private function isReferenced(string $id): bool
    {
        $job = $this->pdo->prepare(
            "SELECT id FROM transcription_jobs WHERE audio_attachment_id = :id AND status IN ('queued', 'claimed', 'running') LIMIT 1"
        );
        $job->execute(['id' => $id]);
        if (is_string($job->fetchColumn())) {
            return true;
        }
        $commands = $this->pdo->query("SELECT payload FROM commands WHERE status IN ('queued', 'claimed', 'running')");
        foreach ($commands !== false ? $commands->fetchAll() : [] as $command) {
            if (is_array($command) && str_contains((string) ($command['payload'] ?? ''), $id)) {
                return true;
            }
        }
        $messages = $this->pdo->query('SELECT attachment_refs FROM messages WHERE attachment_refs IS NOT NULL');
        foreach ($messages !== false ? $messages->fetchAll() : [] as $message) {
            if (is_array($message) && str_contains((string) ($message['attachment_refs'] ?? ''), $id)) {
                return true;
            }
        }
        $runs = $this->pdo->query('SELECT attachment_refs FROM workflow_runs WHERE attachment_refs IS NOT NULL');
        foreach ($runs !== false ? $runs->fetchAll() : [] as $run) {
            if (is_array($run) && str_contains((string) ($run['attachment_refs'] ?? ''), $id)) {
                return true;
            }
        }
        return false;
    }

    private function safeRelative(string $path): bool
    {
        if ($path === '' || str_contains($path, "\0") || str_contains($path, '..') || str_contains($path, '\\') || str_starts_with($path, '/')) {
            return false;
        }
        return strlen($path) <= 512;
    }

    private function isSecretName(string $name): bool
    {
        $lower = strtolower(basename($name));
        return $lower === '.env' || str_starts_with($lower, '.env.') || str_contains($lower, 'secret') || str_ends_with($lower, '.pem');
    }

    private function pathFor(string $key): string
    {
        if (!preg_match('/^[a-f0-9]{32}$/', $key)) {
            throw new \InvalidArgumentException('invalid_storage_key');
        }
        return rtrim($this->storageRoot, '/') . '/attachments/' . $key;
    }

    /** @return array<string, mixed>|null */
    private function row(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM attachments WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @param array<string, mixed> $row @return array<string, mixed> */
    private function publicRow(array $row): array
    {
        $preview = isset($row['preview_text']) && is_string($row['preview_text']) ? $row['preview_text'] : null;
        return [
            'id' => $row['id'] ?? null,
            'kind' => $row['kind'] ?? null,
            'displayName' => $row['display_name'] ?? null,
            'byteSize' => isset($row['byte_size']) ? (int) $row['byte_size'] : 0,
            'contentHash' => isset($row['content_hash']) ? 'sha256:' . $row['content_hash'] : null,
            'mimeType' => $row['mime_type'] ?? null,
            'sessionId' => $row['session_id'] ?? null,
            'rootId' => $row['local_root_id'] ?? null,
            'relativePath' => $row['local_relative_path'] ?? null,
            'retentionStatus' => $row['retention_status'] ?? null,
            'preview' => $preview,
            'previewTruncated' => (int) ($row['preview_truncated'] ?? 0) === 1,
            'revision' => isset($row['revision']) ? (int) $row['revision'] : 1,
            'schemaVersion' => 1,
        ];
    }
}
