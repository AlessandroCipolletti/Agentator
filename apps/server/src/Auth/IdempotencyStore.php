<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Http\ApiResult;
use Agentator\Server\Http\Envelope;
use Agentator\Server\Persistence\Ids;
use PDO;

final class IdempotencyStore
{
    public const TTL_SECONDS = 86400;

    public function __construct(private PDO $pdo)
    {
    }

    public function replay(string $scope, string $key, string $bodyHash, string $requestId): ?ApiResult
    {
        $this->purge();
        $statement = $this->pdo->prepare(
            'SELECT body_hash, response_json, status_code FROM idempotency_records
             WHERE scope = :scope AND client_key = :client_key AND expires_at > UTC_TIMESTAMP()'
        );
        $statement->execute(['scope' => $scope, 'client_key' => $key]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return null;
        }
        if ((int) $row['status_code'] < 200 || (int) $row['status_code'] >= 300) {
            return null;
        }
        if (!hash_equals((string) $row['body_hash'], $bodyHash)) {
            return Envelope::failure('conflict', 'Idempotency-Key was reused with a different body', false, $requestId);
        }
        $payload = json_decode((string) $row['response_json'], true);
        if (!is_array($payload)) {
            return Envelope::failure('temporary', 'Stored idempotent response is unreadable', true, $requestId);
        }
        $payload['requestId'] = $requestId;
        if (isset($payload['error']) && is_array($payload['error'])) {
            $payload['error']['requestId'] = $requestId;
        }
        return new ApiResult($payload, (int) $row['status_code'], $requestId);
    }

    public function remember(string $scope, string $key, string $bodyHash, ApiResult $result): void
    {
        $statement = $this->pdo->prepare(
            'INSERT INTO idempotency_records (id, scope, client_key, body_hash, response_json, status_code, expires_at)
             VALUES (:id, :scope, :client_key, :body_hash, :response_json, :status_code, :expires_at)
             ON DUPLICATE KEY UPDATE body_hash = VALUES(body_hash), response_json = VALUES(response_json),
               status_code = VALUES(status_code), expires_at = VALUES(expires_at)'
        );
        $statement->execute([
            'id' => Ids::uuid(),
            'scope' => $scope,
            'client_key' => $key,
            'body_hash' => $bodyHash,
            'response_json' => json_encode($result->payload, JSON_UNESCAPED_SLASHES),
            'status_code' => $result->status,
            'expires_at' => gmdate('Y-m-d H:i:s', time() + self::TTL_SECONDS),
        ]);
    }

    private function purge(): void
    {
        $this->pdo->exec('DELETE FROM idempotency_records WHERE expires_at <= UTC_TIMESTAMP()');
    }
}
