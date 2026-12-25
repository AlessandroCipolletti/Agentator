<?php

declare(strict_types=1);

namespace Agentator\Server\Queue;

use PDO;

final class ChangeLog
{
    public const RETAIN = 1000;

    public function __construct(private PDO $pdo)
    {
    }

    public function append(string $entityType, string $entityId, int $revision, string $eventKind): int
    {
        $statement = $this->pdo->prepare(
            'INSERT INTO changes (entity_type, entity_id, revision, event_kind, created_at)
             VALUES (:entity_type, :entity_id, :revision, :event_kind, UTC_TIMESTAMP())'
        );
        $statement->execute([
            'entity_type' => $entityType,
            'entity_id' => $entityId,
            'revision' => $revision,
            'event_kind' => $eventKind,
        ]);
        $cursor = (int) $this->pdo->lastInsertId();
        $this->trim();
        return $cursor;
    }

    /** @return array{items: list<array<string, mixed>>, nextCursor: int, resyncRequired: bool} */
    public function since(int $after): array
    {
        $min = (int) $this->pdo->query('SELECT COALESCE(MIN(cursor_id), 0) FROM changes')->fetchColumn();
        $max = (int) $this->pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
        if ($after > 0 && $min > 0 && $after < ($min - 1)) {
            return ['items' => [], 'nextCursor' => $max, 'resyncRequired' => true];
        }
        $statement = $this->pdo->prepare(
            'SELECT cursor_id, entity_type, entity_id, revision, event_kind, created_at
             FROM changes WHERE cursor_id > :after ORDER BY cursor_id ASC LIMIT 200'
        );
        $statement->execute(['after' => $after]);
        $items = [];
        $next = $after;
        foreach ($statement->fetchAll() as $row) {
            if (!is_array($row)) {
                continue;
            }
            $next = (int) $row['cursor_id'];
            $items[] = [
                'cursor' => $next,
                'entityType' => $row['entity_type'],
                'entityId' => $row['entity_id'],
                'revision' => (int) $row['revision'],
                'eventKind' => $row['event_kind'],
                'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            ];
        }
        return ['items' => $items, 'nextCursor' => $next, 'resyncRequired' => false];
    }

    private function trim(): void
    {
        $max = (int) $this->pdo->query('SELECT COALESCE(MAX(cursor_id), 0) FROM changes')->fetchColumn();
        if ($max <= self::RETAIN) {
            return;
        }
        $cutoff = $max - self::RETAIN;
        $statement = $this->pdo->prepare('DELETE FROM changes WHERE cursor_id <= :cutoff');
        $statement->execute(['cutoff' => $cutoff]);
    }
}
