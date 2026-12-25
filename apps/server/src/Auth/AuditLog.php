<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Persistence\Ids;
use PDO;

final class AuditLog
{
    public function __construct(private PDO $pdo)
    {
    }

    /** @param array<string, mixed> $metadata */
    public function record(
        string $eventType,
        string $actorKind,
        string $result,
        ?string $entityType = null,
        ?string $entityId = null,
        array $metadata = [],
    ): void {
        $statement = $this->pdo->prepare(
            'INSERT INTO audit_events (id, event_type, actor_kind, entity_type, entity_id, result, created_at, metadata)
             VALUES (:id, :event_type, :actor_kind, :entity_type, :entity_id, :result, UTC_TIMESTAMP(), :metadata)'
        );
        $statement->execute([
            'id' => Ids::uuid(),
            'event_type' => $eventType,
            'actor_kind' => $actorKind,
            'entity_type' => $entityType,
            'entity_id' => $entityId,
            'result' => $result,
            'metadata' => json_encode(Redact::metadata($metadata), JSON_UNESCAPED_SLASHES),
        ]);
    }
}
