<?php

declare(strict_types=1);

namespace Agentator\Server\Push;

use Agentator\Server\Persistence\Ids;
use PDO;

final class PushOutbox
{
    public static function enqueue(PDO $pdo, string $notificationId): void
    {
        $note = $pdo->prepare('SELECT kind FROM notifications WHERE id = :id');
        $note->execute(['id' => $notificationId]);
        $kind = $note->fetchColumn();
        if (!is_string($kind) || !self::kindEnabled($pdo, $kind)) {
            return;
        }
        $ids = [];
        $subscriptions = $pdo->query('SELECT id FROM push_subscriptions WHERE active = 1');
        foreach ($subscriptions !== false ? $subscriptions->fetchAll() : [] as $subscription) {
            if (is_array($subscription) && isset($subscription['id'])) {
                $ids[] = (string) $subscription['id'];
            }
        }
        if ($ids === []) {
            self::insert($pdo, $notificationId, 'none');
            return;
        }
        foreach ($ids as $subscriptionId) {
            self::insert($pdo, $notificationId, $subscriptionId);
        }
    }

    public static function kindEnabled(PDO $pdo, string $kind): bool
    {
        $row = $pdo->query('SELECT * FROM notification_preferences WHERE id = 1')->fetch();
        if (!is_array($row)) {
            return $kind !== 'worker_offline';
        }
        return match ($kind) {
            'question', 'permission', 'plan_review', 'workflow_approval' => (int) $row['native_request'] === 1,
            'failed' => (int) $row['serious_failure'] === 1,
            'quota_blocked' => (int) $row['quota_blocked'] === 1,
            'completion' => (int) $row['session_complete'] === 1,
            'workflow_complete' => (int) $row['workflow_complete'] === 1,
            'worker_offline' => (int) $row['worker_offline'] === 1,
            'push_test' => true,
            default => false,
        };
    }

    private static function insert(PDO $pdo, string $notificationId, string $subscriptionId): void
    {
        try {
            $insert = $pdo->prepare(
                'INSERT INTO notification_outbox
                 (id, notification_id, subscription_id, attempt, next_attempt_at, status, result, created_at, updated_at)
                 VALUES
                 (:id, :notification_id, :subscription_id, 0, UTC_TIMESTAMP(), :status, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => Ids::uuid(),
                'notification_id' => $notificationId,
                'subscription_id' => $subscriptionId,
                'status' => 'pending',
            ]);
        } catch (\PDOException $error) {
            if ((string) $error->getCode() !== '23000') {
                throw $error;
            }
        }
    }
}
