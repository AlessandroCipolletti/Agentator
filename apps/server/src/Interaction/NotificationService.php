<?php

declare(strict_types=1);

namespace Agentator\Server\Interaction;

use Agentator\Server\Persistence\Ids;
use Agentator\Server\Push\PushOutbox;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class NotificationService
{
    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    /**
     * @param array<string, mixed> $query
     * @return array{items: list<array<string, mixed>>, nextCursor: string|null, schemaVersion: int}
     */
    public function list(array $query): array
    {
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $after = isset($query['after']) && is_string($query['after']) ? $query['after'] : '';
        $unread = ($query['unread'] ?? null) === '1' || ($query['unread'] ?? null) === 'true' || ($query['unread'] ?? null) === true;
        $sql = 'SELECT * FROM notifications WHERE 1=1';
        $params = [];
        if ($unread) {
            $sql .= " AND read_status = 'unread'";
        }
        if ($after !== '') {
            $cursor = $this->row($after);
            if ($cursor !== null) {
                $sql .= ' AND (created_at < :created_at OR (created_at = :created_at_eq AND id < :cursor_id))';
                $params['created_at'] = $cursor['created_at'];
                $params['created_at_eq'] = $cursor['created_at'];
                $params['cursor_id'] = $cursor['id'];
            }
        }
        $sql .= ' ORDER BY created_at DESC, id DESC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = [];
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicNotification($row);
            }
        }
        $next = null;
        if (count($rows) > $limit) {
            $rows = array_slice($rows, 0, $limit);
            $next = (string) ($rows[count($rows) - 1]['id'] ?? '');
        }
        return ['items' => $rows, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return array<string, mixed> */
    public function markRead(string $id): array
    {
        $row = $this->row($id);
        if ($row === null) {
            throw new \RuntimeException('missing');
        }
        if ((string) $row['read_status'] === 'read') {
            return $this->publicNotification($row);
        }
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                "UPDATE notifications SET read_status = 'read', updated_at = UTC_TIMESTAMP() WHERE id = :id AND read_status = 'unread'"
            );
            $update->execute(['id' => $id]);
            $this->changes->append('notification', $id, 1, 'read');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $fresh = $this->row($id);
        return $this->publicNotification($fresh ?? $row);
    }

    public function markSessionRead(string $sessionId): void
    {
        $statement = $this->pdo->prepare(
            "SELECT id FROM notifications WHERE session_id = :session_id AND read_status = 'unread'"
        );
        $statement->execute(['session_id' => $sessionId]);
        foreach ($statement->fetchAll() as $row) {
            if (is_array($row) && isset($row['id'])) {
                $this->markRead((string) $row['id']);
            }
        }
    }

    public function writeCompletion(string $sessionId, string $turnId): void
    {
        if ($this->activeWorkflow($sessionId)) {
            return;
        }
        $unread = $this->pdo->prepare(
            "SELECT id FROM notifications
             WHERE session_id = :session_id AND kind = 'completion' AND read_status = 'unread'
             ORDER BY created_at DESC, id DESC LIMIT 1"
        );
        $unread->execute(['session_id' => $sessionId]);
        $existingId = $unread->fetchColumn();
        if (is_string($existingId) && $existingId !== '') {
            $update = $this->pdo->prepare(
                'UPDATE notifications SET updated_at = UTC_TIMESTAMP() WHERE id = :id'
            );
            $update->execute(['id' => $existingId]);
            $this->changes->append('notification', $existingId, 1, 'unread');
            return;
        }
        $this->insertSessionNotification(
            $sessionId,
            'completion:' . $sessionId . ':' . $turnId,
            'completion',
            'A session turn completed',
        );
    }

    public function writeFailure(string $sessionId, string $turnId, string $reason): void
    {
        $safe = $reason === 'unsupported_capability' ? 'A capability error blocked a run' : 'A session run failed';
        $this->insertSessionNotification(
            $sessionId,
            'failed:' . $sessionId . ':' . $turnId,
            'failed',
            $safe,
        );
    }

    public function writeApproval(string $sessionId, string $runId, string $blockId): void
    {
        $this->insertSessionNotification(
            $sessionId,
            'approval:' . $runId . ':' . $blockId,
            'workflow_approval',
            'An application approval is waiting',
        );
    }

    public function writeWorkflowFailure(string $sessionId, string $runId, string $reason): void
    {
        $safe = $reason === 'cancelled' ? 'A workflow run was cancelled' : 'A workflow run failed';
        $this->insertSessionNotification(
            $sessionId,
            'workflow-failed:' . $runId,
            'failed',
            $safe,
        );
    }

    public function writeWorkflowCompletion(string $sessionId, string $runId): void
    {
        $this->insertSessionNotification(
            $sessionId,
            'workflow-complete:' . $runId,
            'workflow_complete',
            'A workflow run completed',
        );
    }

    public function writeQuotaBlocked(string $sessionId, string $turnId): void
    {
        $this->insertSessionNotification(
            $sessionId,
            'quota-blocked:' . $sessionId . ':' . $turnId,
            'quota_blocked',
            'All available keys are exhausted',
        );
    }

    private function insertSessionNotification(string $sessionId, string $dedup, string $kind, string $safeText): void
    {
        $existing = $this->pdo->prepare('SELECT id FROM notifications WHERE event_dedup_key = :event_dedup_key');
        $existing->execute(['event_dedup_key' => $dedup]);
        if (is_string($existing->fetchColumn())) {
            return;
        }
        $id = Ids::uuid();
        $ownsTransaction = !$this->pdo->inTransaction();
        if ($ownsTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO notifications
                 (id, event_dedup_key, session_id, interaction_id, kind, read_status, safe_text, created_at, updated_at)
                 VALUES
                 (:id, :event_dedup_key, :session_id, NULL, :kind, :read_status, :safe_text, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'event_dedup_key' => $dedup,
                'session_id' => $sessionId,
                'kind' => $kind,
                'read_status' => 'unread',
                'safe_text' => $safeText,
            ]);
            $this->changes->append('notification', $id, 1, 'unread');
            PushOutbox::enqueue($this->pdo, $id);
            if ($ownsTransaction) {
                $this->pdo->commit();
            }
        } catch (\PDOException $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            if ((string) $error->getCode() !== '23000') {
                throw $error;
            }
        } catch (\Throwable $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    private function activeWorkflow(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            "SELECT 1 FROM workflow_runs
             WHERE session_id = :session_id
               AND status IN ('queued', 'running', 'waiting_interaction', 'paused_user', 'paused_quota', 'paused_worker', 'recovering')
             LIMIT 1"
        );
        $statement->execute(['session_id' => $sessionId]);
        return $statement->fetchColumn() !== false;
    }

    /** @return array<string, mixed>|null */
    private function row(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM notifications WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private function publicNotification(array $row): array
    {
        return [
            'id' => $row['id'],
            'sessionId' => $row['session_id'],
            'interactionId' => $row['interaction_id'],
            'kind' => $row['kind'],
            'readStatus' => $row['read_status'],
            'safeText' => $row['safe_text'],
            'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            'updatedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
        ];
    }
}
