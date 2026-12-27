<?php

declare(strict_types=1);

namespace Agentator\Server\Interaction;

use Agentator\Server\Auth\WorkerAuth;
use PDO;

final class InboxService
{
    public function __construct(private PDO $pdo, private WorkerAuth $workers)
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
        $blocked = $this->blockedSessions();
        $failedSessions = [];
        foreach ($blocked as $item) {
            if (($item['kind'] ?? '') === 'failed') {
                $failedSessions[(string) $item['sessionId']] = true;
            }
        }
        $items = array_merge(
            $this->pendingInteractions(),
            $this->pendingApprovals(),
            $blocked,
            $this->unreadCompletions($failedSessions),
        );
        usort($items, static function (array $left, array $right): int {
            $time = strcmp((string) $right['issuedAt'], (string) $left['issuedAt']);
            return $time !== 0 ? $time : strcmp((string) $right['id'], (string) $left['id']);
        });
        if ($after !== '') {
            $seen = false;
            $filtered = [];
            foreach ($items as $item) {
                if (!$seen) {
                    if ((string) $item['id'] === $after) {
                        $seen = true;
                    }
                    continue;
                }
                $filtered[] = $item;
            }
            $items = $seen ? $filtered : $items;
        }
        $next = null;
        if (count($items) > $limit) {
            $items = array_slice($items, 0, $limit);
            $next = (string) ($items[count($items) - 1]['id'] ?? '');
        }
        return ['items' => $items, 'nextCursor' => $next !== '' ? $next : null, 'schemaVersion' => 1];
    }

    /** @return list<array<string, mixed>> */
    private function pendingInteractions(): array
    {
        $statement = $this->pdo->query(
            "SELECT i.id, i.session_id, i.kind, i.state, i.issued_at, i.revision,
                    s.title AS session_title, s.project_id, s.state AS session_state, s.archived_at,
                    p.name AS project_name, n.id AS notification_id, n.read_status
             FROM interactions i
             JOIN sessions s ON s.id = i.session_id
             LEFT JOIN projects p ON p.id = s.project_id
             LEFT JOIN notifications n ON n.interaction_id = i.id
             WHERE i.state IN ('pending', 'answered', 'delivering')
             ORDER BY i.issued_at DESC, i.id DESC
             LIMIT 200"
        );
        $items = [];
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $kind = (string) $row['kind'];
            $items[] = [
                'id' => 'interaction:' . $row['id'],
                'kind' => $kind,
                'title' => $this->interactionTitle($kind, (string) $row['state']),
                'sessionId' => $row['session_id'],
                'sessionTitle' => $row['session_title'],
                'projectId' => $row['project_id'],
                'projectName' => $row['project_name'],
                'scope' => $row['project_id'] ? 'project' : 'global',
                'blockedReason' => InteractionValidator::waitingSessionState($kind),
                'issuedAt' => gmdate('c', strtotime((string) $row['issued_at'] . ' UTC') ?: time()),
                'unread' => ($row['read_status'] ?? 'unread') !== 'read',
                'interactionId' => $row['id'],
                'notificationId' => $row['notification_id'] ?? null,
                'state' => $row['state'],
                'href' => '/conversation/' . $row['session_id'] . '?interaction=' . $row['id'],
            ];
        }
        return $items;
    }

    /** @return list<array<string, mixed>> */
    private function pendingApprovals(): array
    {
        $statement = $this->pdo->query(
            "SELECT r.id, r.session_id, r.updated_at, r.cursor_json,
                    s.title AS session_title, s.project_id, p.name AS project_name,
                    n.id AS notification_id, n.read_status
             FROM workflow_runs r
             JOIN sessions s ON s.id = r.session_id
             LEFT JOIN projects p ON p.id = s.project_id
             LEFT JOIN notifications n ON n.session_id = r.session_id AND n.kind = 'workflow_approval' AND n.read_status = 'unread'
             WHERE r.status = 'waiting_interaction'
             ORDER BY r.updated_at DESC, r.id DESC
             LIMIT 200"
        );
        $items = [];
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $cursor = json_decode((string) ($row['cursor_json'] ?? '{}'), true);
            $waiting = is_array($cursor) && is_array($cursor['waiting'] ?? null) ? $cursor['waiting'] : [];
            if (($waiting['kind'] ?? '') !== 'approval') {
                continue;
            }
            $items[] = [
                'id' => 'approval:' . $row['id'],
                'kind' => 'workflow_approval',
                'title' => 'Application approval waiting',
                'sessionId' => $row['session_id'],
                'sessionTitle' => $row['session_title'],
                'projectId' => $row['project_id'],
                'projectName' => $row['project_name'],
                'scope' => $row['project_id'] ? 'project' : 'global',
                'blockedReason' => 'workflow_approval',
                'issuedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
                'unread' => ($row['read_status'] ?? 'unread') !== 'read',
                'interactionId' => null,
                'notificationId' => $row['notification_id'] ?? null,
                'state' => 'waiting_interaction',
                'href' => '/conversation/' . $row['session_id'],
            ];
        }
        return $items;
    }

    /** @return list<array<string, mixed>> */
    private function blockedSessions(): array
    {
        $worker = $this->workers->primaryWorker();
        $reachability = $worker === null ? 'offline' : $this->workers->reachability($worker);
        $statement = $this->pdo->query(
            "SELECT s.id, s.title, s.project_id, s.state, s.last_activity_at, s.archived_at,
                    p.name AS project_name, p.id AS project_row_id
             FROM sessions s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.archived_at IS NULL
               AND s.state IN ('failed', 'paused', 'queued', 'running', 'awaiting_answer', 'awaiting_permission', 'awaiting_plan_review', 'quota_blocked', 'recovering', 'offline')
             ORDER BY s.last_activity_at DESC, s.id DESC
             LIMIT 200"
        );
        $items = [];
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $reason = $this->blockedReason($row, $reachability);
            if ($reason === null) {
                continue;
            }
            if (in_array((string) $row['state'], ['awaiting_answer', 'awaiting_permission', 'awaiting_plan_review'], true)
                && $reason === (string) $row['state']) {
                continue;
            }
            $kind = (string) $row['state'] === 'failed' ? 'failed' : 'blocked';
            $items[] = [
                'id' => 'session:' . $row['id'] . ':' . $reason,
                'kind' => $kind,
                'title' => $kind === 'failed' ? 'Run failed' : 'Run blocked',
                'sessionId' => $row['id'],
                'sessionTitle' => $row['title'],
                'projectId' => $row['project_id'],
                'projectName' => $row['project_name'],
                'scope' => $row['project_id'] ? 'project' : 'global',
                'blockedReason' => $reason,
                'issuedAt' => gmdate('c', strtotime((string) $row['last_activity_at'] . ' UTC') ?: time()),
                'unread' => true,
                'interactionId' => null,
                'notificationId' => null,
                'state' => $row['state'],
                'href' => '/conversation/' . $row['id'],
            ];
        }
        return $items;
    }

    /**
     * @param array<string, true> $failedSessions
     * @return list<array<string, mixed>>
     */
    private function unreadCompletions(array $failedSessions = []): array
    {
        $statement = $this->pdo->query(
            "SELECT n.id, n.session_id, n.kind, n.safe_text, n.created_at, n.read_status,
                    s.title AS session_title, s.project_id, p.name AS project_name
             FROM notifications n
             JOIN sessions s ON s.id = n.session_id
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE n.read_status = 'unread' AND n.kind IN ('completion', 'workflow_complete', 'failed', 'quota_blocked')
             ORDER BY n.created_at DESC, n.id DESC
             LIMIT 200"
        );
        $items = [];
        $seenSessions = [];
        foreach ($statement !== false ? $statement->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $inboxKind = in_array((string) $row['kind'], ['failed', 'quota_blocked'], true) ? (string) $row['kind'] : 'completion';
            $sessionKey = $inboxKind . ':' . (string) $row['session_id'];
            if (isset($seenSessions[$sessionKey])) {
                continue;
            }
            if ((string) $row['kind'] === 'failed' && isset($failedSessions[(string) $row['session_id']])) {
                continue;
            }
            $seenSessions[$sessionKey] = true;
            $items[] = [
                'id' => 'notification:' . $row['id'],
                'kind' => $inboxKind === 'quota_blocked' ? 'blocked' : $inboxKind,
                'title' => $row['safe_text'],
                'sessionId' => $row['session_id'],
                'sessionTitle' => $row['session_title'],
                'projectId' => $row['project_id'],
                'projectName' => $row['project_name'],
                'scope' => $row['project_id'] ? 'project' : 'global',
                'blockedReason' => $inboxKind === 'failed'
                    ? (str_contains((string) $row['safe_text'], 'cancelled') ? 'cancelled' : 'failed')
                    : ($inboxKind === 'quota_blocked' ? 'quota_blocked' : null),
                'issuedAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
                'unread' => true,
                'interactionId' => null,
                'notificationId' => $row['id'],
                'state' => 'unread',
                'href' => '/conversation/' . $row['session_id'],
            ];
        }
        return $items;
    }

    /**
     * @param array<string, mixed> $row
     */
    private function blockedReason(array $row, string $reachability): ?string
    {
        $state = (string) $row['state'];
        if ($state === 'failed') {
            $error = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $error->execute(['session_id' => $row['id']]);
            $summary = $error->fetchColumn();
            if (is_string($summary) && $summary !== '') {
                return $summary === 'unsupported_capability' ? 'capability error' : $summary;
            }
            return 'failed';
        }
        if ($state === 'quota_blocked') {
            $rehydrate = $this->pdo->prepare('SELECT rehydration_required FROM sessions WHERE id = :id');
            $rehydrate->execute(['id' => $row['id']]);
            return (int) $rehydrate->fetchColumn() === 1 ? 'rehydration_required' : 'quota_blocked';
        }
        if ($state === 'recovering') {
            return 'needs_recovery';
        }
        if ($state === 'offline') {
            return 'worker offline';
        }
        if ($state === 'paused') {
            $error = $this->pdo->prepare(
                'SELECT error_summary FROM turns WHERE session_id = :session_id ORDER BY created_at DESC, id DESC LIMIT 1'
            );
            $error->execute(['session_id' => $row['id']]);
            $summary = $error->fetchColumn();
            return is_string($summary) && $summary !== '' ? $summary : 'paused';
        }
        if ($this->missingRoot((string) $row['id'], $row['project_id'] ?? null)) {
            return 'missing root';
        }
        if (in_array($state, ['queued', 'running', 'awaiting_answer', 'awaiting_permission', 'awaiting_plan_review'], true)
            && $reachability !== 'online') {
            return 'worker offline';
        }
        if (in_array($state, ['awaiting_answer', 'awaiting_permission', 'awaiting_plan_review'], true)) {
            return $state;
        }
        return null;
    }

    private function missingRoot(string $sessionId, mixed $projectId): bool
    {
        if (!is_string($projectId) || $projectId === '') {
            return false;
        }
        $statement = $this->pdo->prepare(
            "SELECT 1
             FROM project_roots pr
             LEFT JOIN folder_inventory fi ON fi.id = pr.folder_id
             WHERE pr.project_id = :project_id
               AND (fi.id IS NULL OR fi.status <> 'available')
             LIMIT 1"
        );
        $statement->execute(['project_id' => $projectId]);
        return (bool) $statement->fetchColumn();
    }

    private function interactionTitle(string $kind, string $state): string
    {
        $label = match ($kind) {
            'question' => 'Question waiting',
            'permission' => 'Permission waiting',
            'plan_review' => 'Plan review waiting',
            default => 'Interaction waiting',
        };
        if ($state === 'answered' || $state === 'delivering') {
            return $label . ' · accepted, not yet acknowledged';
        }
        return $label;
    }
}
