<?php

declare(strict_types=1);

namespace Agentator\Server\Attachment;

use Agentator\Server\Queue\ChangeLog;
use PDO;

final class StorageLimits
{
    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /** @return array<string, mixed> */
    public function current(): array
    {
        $row = $this->pdo->query('SELECT * FROM storage_limits WHERE id = 1')->fetch();
        if (!is_array($row)) {
            $this->pdo->exec(
                "INSERT INTO storage_limits
                 (id, max_file_bytes, max_audio_bytes, max_audio_seconds, max_attachments_per_session, retention_hours, retain_audio, revision, updated_at)
                 VALUES (1, 2097152, 2097152, 600, 8, 72, 0, 1, UTC_TIMESTAMP())"
            );
            $row = $this->pdo->query('SELECT * FROM storage_limits WHERE id = 1')->fetch();
        }
        $row = is_array($row) ? $row : [];
        return [
            'maxFileBytes' => (int) ($row['max_file_bytes'] ?? 2097152),
            'maxAudioBytes' => (int) ($row['max_audio_bytes'] ?? 2097152),
            'maxAudioSeconds' => (int) ($row['max_audio_seconds'] ?? 600),
            'maxAttachmentsPerSession' => (int) ($row['max_attachments_per_session'] ?? 8),
            'retentionHours' => (int) ($row['retention_hours'] ?? 72),
            'retainAudio' => (int) ($row['retain_audio'] ?? 0) === 1,
            'revision' => (int) ($row['revision'] ?? 1),
            'hostUploadMaxBytes' => AttachmentPolicy::hostUploadMaxBytes(),
            'hostPostMaxBytes' => AttachmentPolicy::iniBytes((string) ini_get('post_max_size')),
            'attachmentCount' => (int) $this->pdo->query("SELECT COUNT(*) FROM attachments WHERE retention_status <> 'deleted'")->fetchColumn(),
            'queuedTranscriptions' => (int) $this->pdo->query("SELECT COUNT(*) FROM transcription_jobs WHERE status IN ('queued', 'claimed', 'running')")->fetchColumn(),
            'schemaVersion' => 1,
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patch(array $input): array
    {
        $current = $this->current();
        if (!isset($input['expectedRevision']) || (int) $input['expectedRevision'] !== (int) $current['revision']) {
            throw new \RuntimeException('conflict');
        }
        $next = [
            'max_file_bytes' => $this->boundInt($input['maxFileBytes'] ?? $current['maxFileBytes'], 1024, 2097152),
            'max_audio_bytes' => $this->boundInt($input['maxAudioBytes'] ?? $current['maxAudioBytes'], 1024, 2097152),
            'max_audio_seconds' => $this->boundInt($input['maxAudioSeconds'] ?? $current['maxAudioSeconds'], 30, 600),
            'max_attachments_per_session' => $this->boundInt($input['maxAttachmentsPerSession'] ?? $current['maxAttachmentsPerSession'], 1, 8),
            'retention_hours' => $this->boundInt($input['retentionHours'] ?? $current['retentionHours'], 1, 720),
            'retain_audio' => array_key_exists('retainAudio', $input) ? (($input['retainAudio'] ?? false) === true ? 1 : 0) : ($current['retainAudio'] ? 1 : 0),
        ];
        $revision = (int) $current['revision'] + 1;
        $owns = !$this->pdo->inTransaction();
        if ($owns) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                'UPDATE storage_limits
                 SET max_file_bytes = :max_file_bytes, max_audio_bytes = :max_audio_bytes, max_audio_seconds = :max_audio_seconds,
                     max_attachments_per_session = :max_attachments_per_session, retention_hours = :retention_hours,
                     retain_audio = :retain_audio, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = 1 AND revision = :expected'
            );
            $update->execute($next + ['revision' => $revision, 'expected' => (int) $current['revision']]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('storage_limits', '1', $revision, 'updated');
            if ($owns) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($owns && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->current();
    }

    private function boundInt(mixed $value, int $min, int $max): int
    {
        $number = (int) $value;
        return max($min, min($max, $number));
    }
}
