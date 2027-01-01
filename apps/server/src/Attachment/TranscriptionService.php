<?php

declare(strict_types=1);

namespace Agentator\Server\Attachment;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class TranscriptionService
{
    public function __construct(private PDO $pdo, private ChangeLog $changes, private AttachmentService $attachments)
    {
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function create(array $input): array
    {
        $sessionId = isset($input['sessionId']) && is_string($input['sessionId']) ? $input['sessionId'] : '';
        $audioId = isset($input['audioAttachmentId']) && is_string($input['audioAttachmentId']) ? $input['audioAttachmentId'] : '';
        $language = isset($input['language']) && is_string($input['language']) ? $input['language'] : 'auto';
        $draftRevision = isset($input['draftRevision']) ? (int) $input['draftRevision'] : -1;
        $cursorStart = isset($input['cursorStart']) ? (int) $input['cursorStart'] : -1;
        $cursorEnd = isset($input['cursorEnd']) ? (int) $input['cursorEnd'] : -1;
        if ($audioId === '' || $draftRevision < 0 || $cursorStart < 0 || $cursorEnd < $cursorStart) {
            throw new \InvalidArgumentException('invalid_transcription');
        }
        if (!in_array($language, AttachmentPolicy::LANGUAGES, true)) {
            throw new \InvalidArgumentException('invalid_language');
        }
        $audio = $this->pdo->prepare('SELECT * FROM attachments WHERE id = :id');
        $audio->execute(['id' => $audioId]);
        $row = $audio->fetch();
        $audioSession = is_array($row) ? (string) ($row['session_id'] ?? '') : '';
        if (!is_array($row) || $audioSession !== $sessionId || (string) $row['kind'] !== 'audio' || (string) $row['retention_status'] === 'deleted') {
            throw new \InvalidArgumentException('invalid_audio');
        }
        $id = Ids::uuid();
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO transcription_jobs
                 (id, session_id, audio_attachment_id, draft_revision, cursor_start, cursor_end, language, status, transcript_text, error_summary, worker_id, revision, created_at, updated_at, finished_at)
                 VALUES
                 (:id, :session_id, :audio_attachment_id, :draft_revision, :cursor_start, :cursor_end, :language, :status, NULL, NULL, NULL, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), NULL)'
            );
            $insert->execute([
                'id' => $id,
                'session_id' => $sessionId !== '' ? $sessionId : null,
                'audio_attachment_id' => $audioId,
                'draft_revision' => $draftRevision,
                'cursor_start' => $cursorStart,
                'cursor_end' => $cursorEnd,
                'language' => $language,
                'status' => 'queued',
            ]);
            $this->changes->append('transcription', $id, 1, 'queued');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /** @return array<string, mixed> */
    public function get(string $id): array
    {
        $row = $this->job($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        return $this->public($row);
    }

    /** @return array<string, mixed> */
    public function cancel(string $id): array
    {
        $row = $this->job($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        if (in_array((string) $row['status'], ['succeeded', 'failed', 'cancelled'], true)) {
            return $this->public($row);
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'cancelled', revision = :revision, updated_at = UTC_TIMESTAMP(), finished_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('queued', 'claimed', 'running')"
            );
            $update->execute(['revision' => $revision, 'id' => $id]);
            $this->changes->append('transcription', $id, $revision, 'cancelled');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /** @return array<string, mixed>|null */
    public function claim(string $workerId): ?array
    {
        $statement = $this->pdo->prepare(
            "SELECT j.id FROM transcription_jobs j
             LEFT JOIN sessions s ON s.id = j.session_id
             WHERE j.status = 'queued' AND (j.session_id IS NULL OR s.worker_id = :worker_id)
             ORDER BY j.created_at ASC, j.id ASC LIMIT 1"
        );
        $statement->execute(['worker_id' => $workerId]);
        $id = $statement->fetchColumn();
        if (!is_string($id) || $id === '') {
            return null;
        }
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'claimed', worker_id = :worker_id, revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status = 'queued'"
            );
            $update->execute(['worker_id' => $workerId, 'id' => $id]);
            if ($update->rowCount() !== 1) {
                if ($owns) {
                    $this->pdo->commit();
                }
                return null;
            }
            $fresh = $this->job($id) ?? [];
            $this->changes->append('transcription', $id, (int) ($fresh['revision'] ?? 1), 'claimed');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /** @return array<string, mixed> */
    public function markRunning(string $workerId, string $id): array
    {
        $row = $this->job($id);
        if ($row === null || (string) ($row['worker_id'] ?? '') !== $workerId) {
            throw new \InvalidArgumentException('missing');
        }
        if ((string) $row['status'] === 'cancelled') {
            return $this->public($row);
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'running', revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND worker_id = :worker_id AND status IN ('claimed', 'running')"
            );
            $update->execute(['revision' => $revision, 'id' => $id, 'worker_id' => $workerId]);
            if ($update->rowCount() === 1) {
                $this->changes->append('transcription', $id, $revision, 'running');
            }
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /** @return array<string, mixed> */
    public function retry(string $id): array
    {
        $row = $this->job($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        if ((string) $row['status'] !== 'failed') {
            throw new \InvalidArgumentException('invalid_retry');
        }
        $audio = $this->pdo->prepare('SELECT retention_status, storage_key FROM attachments WHERE id = :id');
        $audio->execute(['id' => (string) $row['audio_attachment_id']]);
        $file = $audio->fetch();
        if (!is_array($file) || (string) $file['retention_status'] === 'deleted' || !is_string($file['storage_key'] ?? null)) {
            throw new \InvalidArgumentException('invalid_audio');
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'queued', worker_id = NULL, error_summary = NULL, transcript_text = NULL,
                     finished_at = NULL, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status = 'failed'"
            );
            $update->execute(['revision' => $revision, 'id' => $id]);
            $this->changes->append('transcription', $id, $revision, 'queued');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function complete(string $workerId, string $id, array $input): array
    {
        $row = $this->job($id);
        if ($row === null || (string) ($row['worker_id'] ?? '') !== $workerId) {
            throw new \InvalidArgumentException('missing');
        }
        if ((string) $row['status'] === 'cancelled') {
            return $this->public($row);
        }
        $transcript = isset($input['transcript']) && is_string($input['transcript']) ? trim($input['transcript']) : '';
        if ($transcript === '' || strlen($transcript) > 20000) {
            throw new \InvalidArgumentException('invalid_transcript');
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'succeeded', transcript_text = :transcript_text, revision = :revision, updated_at = UTC_TIMESTAMP(), finished_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'running')"
            );
            $update->execute([
                'transcript_text' => $transcript,
                'revision' => $revision,
                'id' => $id,
            ]);
            $this->changes->append('transcription', $id, $revision, 'succeeded');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $this->attachments->deleteAudioFile((string) $row['audio_attachment_id']);
        return $this->public($this->job($id) ?? []);
    }

    public function fail(string $workerId, string $id, string $reason): array
    {
        $row = $this->job($id);
        if ($row === null || (string) ($row['worker_id'] ?? '') !== $workerId) {
            throw new \InvalidArgumentException('missing');
        }
        $revision = (int) $row['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                "UPDATE transcription_jobs
                 SET status = 'failed', error_summary = :error_summary, revision = :revision, updated_at = UTC_TIMESTAMP(), finished_at = UTC_TIMESTAMP()
                 WHERE id = :id AND status IN ('claimed', 'running')"
            );
            $update->execute([
                'error_summary' => substr($reason, 0, 191),
                'revision' => $revision,
                'id' => $id,
            ]);
            $this->changes->append('transcription', $id, $revision, 'failed');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->public($this->job($id) ?? []);
    }

    /** @return array<string, mixed>|null */
    private function job(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM transcription_jobs WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @param array<string, mixed> $row @return array<string, mixed> */
    private function public(array $row): array
    {
        return [
            'id' => $row['id'] ?? null,
            'sessionId' => $row['session_id'] ?? null,
            'audioAttachmentId' => $row['audio_attachment_id'] ?? null,
            'draftRevision' => isset($row['draft_revision']) ? (int) $row['draft_revision'] : 0,
            'cursorStart' => isset($row['cursor_start']) ? (int) $row['cursor_start'] : 0,
            'cursorEnd' => isset($row['cursor_end']) ? (int) $row['cursor_end'] : 0,
            'language' => $row['language'] ?? null,
            'status' => $row['status'] ?? null,
            'transcript' => $row['transcript_text'] ?? null,
            'error' => $row['error_summary'] ?? null,
            'revision' => isset($row['revision']) ? (int) $row['revision'] : 1,
            'sentToAgent' => false,
            'schemaVersion' => 1,
        ];
    }
}
