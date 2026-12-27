<?php

declare(strict_types=1);

namespace Agentator\Server\Push;

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use PDO;

final class PushService
{
    public function __construct(
        private PDO $pdo,
        private ChangeLog $changes,
        private Config $config,
        private ?PushTransport $transport = null,
    ) {
    }

    public function vapidConfigured(): bool
    {
        return $this->isVapidKey((string) $this->config->get('VAPID_PUBLIC_KEY'))
            && $this->isVapidKey((string) $this->config->get('VAPID_PRIVATE_KEY'));
    }

    /** @return array<string, mixed> */
    public function publicStatus(): array
    {
        return [
            'vapidConfigured' => $this->vapidConfigured(),
            'vapidPublicKey' => $this->vapidConfigured() ? (string) $this->config->get('VAPID_PUBLIC_KEY') : null,
            'preferences' => $this->preferences(),
            'subscriptions' => $this->listSubscriptions(),
            'inboxAuthoritative' => true,
            'phoneDeliveryClaimed' => false,
            'schemaVersion' => 1,
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function register(string $authSessionId, array $input): array
    {
        $endpoint = isset($input['endpoint']) && is_string($input['endpoint']) ? trim($input['endpoint']) : '';
        $keys = isset($input['keys']) && is_array($input['keys']) ? $input['keys'] : [];
        $p256dh = isset($keys['p256dh']) && is_string($keys['p256dh']) ? trim($keys['p256dh']) : '';
        $auth = isset($keys['auth']) && is_string($keys['auth']) ? trim($keys['auth']) : '';
        if ($endpoint === '' || !str_starts_with($endpoint, 'https://') || strlen($endpoint) > 512) {
            throw new \InvalidArgumentException('invalid_subscription');
        }
        if ($p256dh === '' || $auth === '' || strlen($p256dh) > 255 || strlen($auth) > 255) {
            throw new \InvalidArgumentException('invalid_subscription');
        }
        $existing = $this->pdo->prepare('SELECT id FROM push_subscriptions WHERE endpoint = :endpoint');
        $existing->execute(['endpoint' => $endpoint]);
        $id = $existing->fetchColumn();
        $this->pdo->beginTransaction();
        try {
            if (is_string($id) && $id !== '') {
                $update = $this->pdo->prepare(
                    'UPDATE push_subscriptions
                     SET auth_session_id = :auth_session_id, p256dh = :p256dh, auth_secret = :auth_secret,
                         user_agent = :user_agent, active = 1, revoked_at = NULL, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id'
                );
                $update->execute([
                    'auth_session_id' => $authSessionId,
                    'p256dh' => $p256dh,
                    'auth_secret' => $auth,
                    'user_agent' => isset($input['userAgent']) && is_string($input['userAgent']) ? substr($input['userAgent'], 0, 191) : null,
                    'id' => $id,
                ]);
            } else {
                $id = Ids::uuid();
                $insert = $this->pdo->prepare(
                    'INSERT INTO push_subscriptions
                     (id, auth_session_id, endpoint, p256dh, auth_secret, user_agent, active, created_at, updated_at, revoked_at)
                     VALUES
                     (:id, :auth_session_id, :endpoint, :p256dh, :auth_secret, :user_agent, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP(), NULL)'
                );
                $insert->execute([
                    'id' => $id,
                    'auth_session_id' => $authSessionId,
                    'endpoint' => $endpoint,
                    'p256dh' => $p256dh,
                    'auth_secret' => $auth,
                    'user_agent' => isset($input['userAgent']) && is_string($input['userAgent']) ? substr($input['userAgent'], 0, 191) : null,
                ]);
            }
            $this->changes->append('push_subscription', (string) $id, 1, 'registered');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->publicSubscription((string) $id);
    }

    public function deactivate(string $id): array
    {
        $row = $this->subscriptionRow($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        $this->pdo->beginTransaction();
        try {
            $update = $this->pdo->prepare(
                'UPDATE push_subscriptions SET active = 0, revoked_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE id = :id'
            );
            $update->execute(['id' => $id]);
            $this->changes->append('push_subscription', $id, 1, 'revoked');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->publicSubscription($id);
    }

    public function revokeForAuthSession(string $authSessionId): void
    {
        $ids = $this->pdo->prepare('SELECT id FROM push_subscriptions WHERE auth_session_id = :auth_session_id AND active = 1');
        $ids->execute(['auth_session_id' => $authSessionId]);
        $ownsTransaction = !$this->pdo->inTransaction();
        if ($ownsTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $statement = $this->pdo->prepare(
                'UPDATE push_subscriptions SET active = 0, revoked_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE auth_session_id = :auth_session_id AND active = 1'
            );
            $statement->execute(['auth_session_id' => $authSessionId]);
            foreach ($ids->fetchAll() ?: [] as $row) {
                if (is_array($row) && isset($row['id'])) {
                    $this->changes->append('push_subscription', (string) $row['id'], 1, 'revoked');
                }
            }
            if ($ownsTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    public function revokeAll(): void
    {
        $ids = $this->pdo->query('SELECT id FROM push_subscriptions WHERE active = 1');
        $ownsTransaction = !$this->pdo->inTransaction();
        if ($ownsTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $this->pdo->exec(
                'UPDATE push_subscriptions SET active = 0, revoked_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP() WHERE active = 1'
            );
            foreach ($ids !== false ? $ids->fetchAll() : [] as $row) {
                if (is_array($row) && isset($row['id'])) {
                    $this->changes->append('push_subscription', (string) $row['id'], 1, 'revoked');
                }
            }
            if ($ownsTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /** @return array<string, mixed> */
    public function preferences(): array
    {
        $row = $this->preferenceRow();
        return [
            'nativeRequest' => (int) $row['native_request'] === 1,
            'seriousFailure' => (int) $row['serious_failure'] === 1,
            'quotaBlocked' => (int) $row['quota_blocked'] === 1,
            'workflowComplete' => (int) $row['workflow_complete'] === 1,
            'sessionComplete' => (int) $row['session_complete'] === 1,
            'workerOffline' => (int) $row['worker_offline'] === 1,
            'includeSessionTitle' => (int) $row['include_session_title'] === 1,
            'revision' => (int) $row['revision'],
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patchPreferences(array $input): array
    {
        $row = $this->preferenceRow();
        if (!isset($input['expectedRevision']) || (int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }
        $next = [
            'native_request' => array_key_exists('nativeRequest', $input) ? (($input['nativeRequest'] ?? false) === true ? 1 : 0) : (int) $row['native_request'],
            'serious_failure' => array_key_exists('seriousFailure', $input) ? (($input['seriousFailure'] ?? false) === true ? 1 : 0) : (int) $row['serious_failure'],
            'quota_blocked' => array_key_exists('quotaBlocked', $input) ? (($input['quotaBlocked'] ?? false) === true ? 1 : 0) : (int) $row['quota_blocked'],
            'workflow_complete' => array_key_exists('workflowComplete', $input) ? (($input['workflowComplete'] ?? false) === true ? 1 : 0) : (int) $row['workflow_complete'],
            'session_complete' => array_key_exists('sessionComplete', $input) ? (($input['sessionComplete'] ?? false) === true ? 1 : 0) : (int) $row['session_complete'],
            'worker_offline' => array_key_exists('workerOffline', $input) ? (($input['workerOffline'] ?? false) === true ? 1 : 0) : (int) $row['worker_offline'],
            'include_session_title' => array_key_exists('includeSessionTitle', $input) ? (($input['includeSessionTitle'] ?? false) === true ? 1 : 0) : (int) $row['include_session_title'],
        ];
        $revision = (int) $row['revision'] + 1;
        $ownsTransaction = !$this->pdo->inTransaction();
        if ($ownsTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $update = $this->pdo->prepare(
                'UPDATE notification_preferences
                 SET native_request = :native_request, serious_failure = :serious_failure, quota_blocked = :quota_blocked,
                     workflow_complete = :workflow_complete, session_complete = :session_complete, worker_offline = :worker_offline,
                     include_session_title = :include_session_title, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = 1 AND revision = :expected'
            );
            $update->execute($next + ['revision' => $revision, 'expected' => (int) $row['revision']]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('notification_preferences', '1', $revision, 'updated');
            if ($ownsTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->preferences();
    }

    public function enqueue(string $notificationId): void
    {
        PushOutbox::enqueue($this->pdo, $notificationId);
    }

    public const OUTBOX_RETAIN_DAYS = 7;
    public const OUTBOX_RETAIN_TERMINAL = 1000;

    public function tick(int $limit = 8): int
    {
        $this->maybeWorkerOffline();
        $this->trimOutbox();
        $this->pdo->exec(
            "UPDATE notification_outbox
             SET status = 'inbox_only', result = 'no_subscription', updated_at = UTC_TIMESTAMP()
             WHERE subscription_id = 'none' AND status IN ('pending', 'retry') AND next_attempt_at <= UTC_TIMESTAMP()
             LIMIT 200"
        );
        $statement = $this->pdo->prepare(
            "SELECT * FROM notification_outbox
             WHERE status IN ('pending', 'retry') AND subscription_id <> 'none' AND next_attempt_at <= UTC_TIMESTAMP()
             ORDER BY next_attempt_at ASC, id ASC
             LIMIT :limit"
        );
        $statement->execute(['limit' => max(1, min(20, $limit))]);
        $processed = 0;
        foreach ($statement->fetchAll() ?: [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $this->deliver($row);
            $processed++;
        }
        return $processed;
    }

    /** @return array<string, mixed> */
    public function test(string $authSessionId): array
    {
        $subscription = $this->pdo->prepare(
            'SELECT id FROM push_subscriptions WHERE auth_session_id = :auth_session_id AND active = 1 ORDER BY updated_at DESC LIMIT 1'
        );
        $subscription->execute(['auth_session_id' => $authSessionId]);
        $id = $subscription->fetchColumn();
        if (!is_string($id) || $id === '') {
            throw new \InvalidArgumentException('push_disabled');
        }
        $notificationId = Ids::uuid();
        $sessionId = $this->pdo->query('SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1')->fetchColumn();
        if (!is_string($sessionId) || $sessionId === '') {
            throw new \InvalidArgumentException('push_disabled');
        }
        $insert = $this->pdo->prepare(
            'INSERT INTO notifications
             (id, event_dedup_key, session_id, interaction_id, kind, read_status, safe_text, created_at, updated_at)
             VALUES
             (:id, :event_dedup_key, :session_id, NULL, :kind, :read_status, :safe_text, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $ownsTransaction = !$this->pdo->inTransaction();
        if ($ownsTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $insert->execute([
                'id' => $notificationId,
                'event_dedup_key' => 'push-test:' . $notificationId,
                'session_id' => $sessionId,
                'kind' => 'push_test',
                'read_status' => 'unread',
                'safe_text' => 'A test notification was requested',
            ]);
            $this->changes->append('notification', $notificationId, 1, 'unread');
            $this->insertOutbox($notificationId, $id, 'pending');
            if ($ownsTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownsTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $this->tick(4);
        $outbox = $this->pdo->prepare(
            'SELECT status, result FROM notification_outbox WHERE notification_id = :notification_id AND subscription_id = :subscription_id'
        );
        $outbox->execute(['notification_id' => $notificationId, 'subscription_id' => $id]);
        $row = $outbox->fetch();
        return [
            'notificationId' => $notificationId,
            'subscriptionId' => $id,
            'status' => is_array($row) ? (string) $row['status'] : 'pending',
            'result' => is_array($row) ? ($row['result'] ?? null) : null,
            'phoneDeliveryClaimed' => false,
            'schemaVersion' => 1,
        ];
    }

    public function payloadFor(array $notification): array
    {
        $prefs = $this->preferences();
        $sessionId = (string) $notification['session_id'];
        $interactionId = is_string($notification['interaction_id'] ?? null) ? (string) $notification['interaction_id'] : null;
        $href = $interactionId
            ? '/conversation/' . $sessionId . '?interaction=' . $interactionId
            : '/conversation/' . $sessionId;
        $body = (string) $notification['safe_text'];
        if ($prefs['includeSessionTitle']) {
            $title = $this->pdo->prepare('SELECT title FROM sessions WHERE id = :id');
            $title->execute(['id' => $sessionId]);
            $sessionTitle = $title->fetchColumn();
            if (is_string($sessionTitle) && $sessionTitle !== '') {
                $body = substr($sessionTitle, 0, 80);
            }
        }
        return [
            'type' => (string) $notification['kind'],
            'sessionId' => $sessionId,
            'interactionId' => $interactionId,
            'href' => $href,
            'title' => 'Agentator',
            'body' => $body,
        ];
    }

    /** @param array<string, mixed> $row */
    private function deliver(array $row): void
    {
        $subscriptionId = (string) $row['subscription_id'];
        if ($subscriptionId === 'none' || $subscriptionId === '') {
            $this->markOutbox((string) $row['id'], 'inbox_only', 'no_subscription', (int) $row['attempt']);
            return;
        }
        $subscription = $this->subscriptionRow($subscriptionId);
        if ($subscription === null || (int) $subscription['active'] !== 1) {
            $this->markOutbox((string) $row['id'], 'dropped', 'subscription_inactive', (int) $row['attempt']);
            return;
        }
        if (!$this->vapidConfigured() && $this->transport === null) {
            $this->markOutbox((string) $row['id'], 'retry', 'vapid_unconfigured', (int) $row['attempt'] + 1, 60);
            return;
        }
        $note = $this->pdo->prepare('SELECT * FROM notifications WHERE id = :id');
        $note->execute(['id' => $row['notification_id']]);
        $notification = $note->fetch();
        if (!is_array($notification)) {
            $this->markOutbox((string) $row['id'], 'dropped', 'notification_missing', (int) $row['attempt']);
            return;
        }
        $payloadData = $this->payloadFor($notification);
        $href = (string) ($payloadData['href'] ?? '');
        if ($href === '' || !str_starts_with($href, '/') || str_starts_with($href, '//') || str_contains($href, '://')) {
            $this->markOutbox((string) $row['id'], 'dropped', 'unsafe_payload', (int) $row['attempt']);
            return;
        }
        $payload = json_encode($payloadData, JSON_UNESCAPED_SLASHES) ?: '{}';
        try {
            $result = $this->transport()->send(
                (string) $subscription['endpoint'],
                (string) $subscription['p256dh'],
                (string) $subscription['auth_secret'],
                $payload,
            );
        } catch (\Throwable) {
            $this->markOutbox((string) $row['id'], 'retry', 'transport_error', (int) $row['attempt'] + 1, 30);
            return;
        }
        if ($result['expired']) {
            $this->deactivate($subscriptionId);
            $this->markOutbox((string) $row['id'], 'dropped', 'subscription_expired', (int) $row['attempt'] + 1);
            return;
        }
        if ($result['ok']) {
            $this->markOutbox((string) $row['id'], 'provider_accepted', 'provider_accepted', (int) $row['attempt'] + 1);
            return;
        }
        if ($result['retryable'] && (int) $row['attempt'] < 5) {
            $this->markOutbox((string) $row['id'], 'retry', $result['result'], (int) $row['attempt'] + 1, 30);
            return;
        }
        $this->markOutbox((string) $row['id'], 'failed', $result['result'], (int) $row['attempt'] + 1);
    }

    public function trimOutbox(): int
    {
        $deleted = $this->pdo->exec(
            "DELETE FROM notification_outbox
             WHERE status IN ('inbox_only', 'provider_accepted', 'dropped', 'failed')
               AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL " . self::OUTBOX_RETAIN_DAYS . " DAY)
             LIMIT 500"
        );
        $removed = is_int($deleted) ? $deleted : 0;
        $terminal = (int) $this->pdo->query(
            "SELECT COUNT(*) FROM notification_outbox
             WHERE status IN ('inbox_only', 'provider_accepted', 'dropped', 'failed')"
        )->fetchColumn();
        if ($terminal > self::OUTBOX_RETAIN_TERMINAL) {
            $overflow = $terminal - self::OUTBOX_RETAIN_TERMINAL;
            $trim = $this->pdo->exec(
                "DELETE FROM notification_outbox
                 WHERE status IN ('inbox_only', 'provider_accepted', 'dropped', 'failed')
                 ORDER BY updated_at ASC, id ASC
                 LIMIT " . max(1, min(500, $overflow))
            );
            $removed += is_int($trim) ? $trim : 0;
        }
        return $removed;
    }

    private function transport(): PushTransport
    {
        if ($this->transport !== null) {
            return $this->transport;
        }
        return new WebPushTransport(
            (string) $this->config->get('VAPID_PUBLIC_KEY'),
            (string) $this->config->get('VAPID_PRIVATE_KEY'),
        );
    }

    private function insertOutbox(string $notificationId, string $subscriptionId, string $status): void
    {
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO notification_outbox
                 (id, notification_id, subscription_id, attempt, next_attempt_at, status, result, created_at, updated_at)
                 VALUES
                 (:id, :notification_id, :subscription_id, 0, UTC_TIMESTAMP(), :status, NULL, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => Ids::uuid(),
                'notification_id' => $notificationId,
                'subscription_id' => $subscriptionId,
                'status' => $status,
            ]);
        } catch (\PDOException $error) {
            if ((string) $error->getCode() !== '23000') {
                throw $error;
            }
        }
    }

    private function markOutbox(string $id, string $status, string $result, int $attempt, int $delaySeconds = 0): void
    {
        $update = $this->pdo->prepare(
            'UPDATE notification_outbox
             SET status = :status, result = :result, attempt = :attempt,
                 next_attempt_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL :delay_seconds SECOND),
                 updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        );
        $update->execute([
            'status' => $status,
            'result' => substr($result, 0, 191),
            'attempt' => $attempt,
            'delay_seconds' => max(0, $delaySeconds),
            'id' => $id,
        ]);
    }

    private function maybeWorkerOffline(): void
    {
        $prefs = $this->preferences();
        if (!$prefs['workerOffline']) {
            return;
        }
        $worker = $this->pdo->query("SELECT heartbeat_at FROM workers WHERE status = 'enrolled' ORDER BY updated_at DESC, id DESC LIMIT 1")->fetch();
        $heartbeat = is_array($worker) ? ($worker['heartbeat_at'] ?? null) : null;
        $offline = !is_string($heartbeat) || $heartbeat === '' || (time() - (strtotime($heartbeat . ' UTC') ?: 0)) > 20;
        if (!$offline) {
            return;
        }
        $sessionId = $this->pdo->query(
            "SELECT id FROM sessions WHERE state IN ('running', 'queued', 'awaiting_answer', 'awaiting_permission', 'awaiting_plan_review', 'quota_blocked') ORDER BY updated_at DESC LIMIT 1"
        )->fetchColumn();
        if (!is_string($sessionId) || $sessionId === '') {
            return;
        }
        $dedup = 'worker-offline:' . gmdate('YmdH');
        $existing = $this->pdo->prepare('SELECT id FROM notifications WHERE event_dedup_key = :event_dedup_key');
        $existing->execute(['event_dedup_key' => $dedup]);
        if (is_string($existing->fetchColumn())) {
            return;
        }
        $id = \Agentator\Server\Persistence\Ids::uuid();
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
                'kind' => 'worker_offline',
                'read_status' => 'unread',
                'safe_text' => 'The Mac worker is offline during active work',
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

    /** @return list<array<string, mixed>> */
    private function listSubscriptions(): array
    {
        $rows = [];
        foreach ($this->pdo->query('SELECT * FROM push_subscriptions ORDER BY updated_at DESC, id DESC') ?: [] as $row) {
            if (is_array($row)) {
                $rows[] = $this->publicSubscription((string) $row['id'], $row);
            }
        }
        return $rows;
    }

    /** @param array<string, mixed>|null $row @return array<string, mixed> */
    private function publicSubscription(string $id, ?array $row = null): array
    {
        $row ??= $this->subscriptionRow($id) ?? [];
        return [
            'id' => $id,
            'authSessionId' => $row['auth_session_id'] ?? null,
            'endpointHost' => isset($row['endpoint']) ? (parse_url((string) $row['endpoint'], PHP_URL_HOST) ?: 'unknown') : null,
            'active' => (int) ($row['active'] ?? 0) === 1,
            'createdAt' => isset($row['created_at']) ? gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()) : null,
            'updatedAt' => isset($row['updated_at']) ? gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()) : null,
        ];
    }

    /** @return array<string, mixed>|null */
    private function subscriptionRow(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM push_subscriptions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed> */
    private function preferenceRow(): array
    {
        $row = $this->pdo->query('SELECT * FROM notification_preferences WHERE id = 1')->fetch();
        if (!is_array($row)) {
            $this->pdo->exec(
                "INSERT INTO notification_preferences
                 (id, native_request, serious_failure, quota_blocked, workflow_complete, session_complete, worker_offline, include_session_title, revision, updated_at)
                 VALUES (1, 1, 1, 1, 1, 1, 0, 0, 1, UTC_TIMESTAMP())"
            );
            $row = $this->pdo->query('SELECT * FROM notification_preferences WHERE id = 1')->fetch();
        }
        return is_array($row) ? $row : [];
    }

    private function isVapidKey(string $value): bool
    {
        return $value !== '' && !str_starts_with($value, '<') && !str_starts_with($value, 'local-dev-')
            && preg_match('/^[A-Za-z0-9_-]{20,}$/', $value) === 1;
    }
}
