<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Http\Headers;
use Agentator\Server\Persistence\Ids;
use PDO;

final class WorkerAuth
{
    public function __construct(private PDO $pdo)
    {
    }

    /**
     * @return array{id: string, installationId: string, secret: string}
     */
    public function enroll(string $approvedName, ?string $version = null): array
    {
        $id = Ids::uuid();
        $installationId = Ids::uuid();
        $secret = Tokens::issue();
        $statement = $this->pdo->prepare(
            'INSERT INTO workers
             (id, installation_id, token_hash, approved_name, epoch, capabilities, version, heartbeat_at, status, created_at, updated_at)
             VALUES
             (:id, :installation_id, :token_hash, :approved_name, 1, :capabilities, :version, NULL, :status, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
        );
        $statement->execute([
            'id' => $id,
            'installation_id' => $installationId,
            'token_hash' => Tokens::hash($secret),
            'approved_name' => $approvedName,
            'capabilities' => json_encode(['enrolled'], JSON_UNESCAPED_SLASHES),
            'version' => $version,
            'status' => 'enrolled',
        ]);
        return [
            'id' => $id,
            'installationId' => $installationId,
            'secret' => $secret,
        ];
    }

    public function revoke(string $installationId): bool
    {
        $statement = $this->pdo->prepare(
            'UPDATE workers SET status = :status, epoch = epoch + 1, updated_at = UTC_TIMESTAMP()
             WHERE installation_id = :installation_id AND status <> :revoked'
        );
        $statement->execute([
            'status' => 'revoked',
            'installation_id' => $installationId,
            'revoked' => 'revoked',
        ]);
        return $statement->rowCount() > 0;
    }

    /**
     * @param array<string, string> $headers
     * @return array<string, mixed>|null
     */
    public function authenticate(array $headers): ?array
    {
        $installationId = Headers::get($headers, 'X-Worker-Id');
        $authorization = Headers::get($headers, 'Authorization');
        if ($installationId === null || $authorization === null) {
            return null;
        }
        if (!preg_match('/^Bearer\s+(\S+)$/', $authorization, $matches)) {
            return null;
        }
        $secret = $matches[1];
        $statement = $this->pdo->prepare(
            'SELECT * FROM workers WHERE installation_id = :installation_id LIMIT 1'
        );
        $statement->execute(['installation_id' => $installationId]);
        $row = $statement->fetch();
        if (!is_array($row) || ($row['status'] ?? '') !== 'enrolled') {
            return null;
        }
        if (!Tokens::equals(Tokens::hash($secret), (string) $row['token_hash'])) {
            return null;
        }
        $pinned = isset($row['version']) && is_string($row['version']) ? trim($row['version']) : '';
        if ($pinned !== '') {
            $presented = Headers::get($headers, 'X-Worker-Version');
            if ($presented === null || !hash_equals($pinned, $presented)) {
                return null;
            }
        }
        return $row;
    }

    /** @param array<string, mixed> $worker */
    public function publicWorker(array $worker): array
    {
        $capabilities = json_decode((string) ($worker['capabilities'] ?? '[]'), true);
        return [
            'id' => $worker['id'] ?? null,
            'installationId' => $worker['installation_id'] ?? null,
            'approvedName' => $worker['approved_name'] ?? null,
            'epoch' => isset($worker['epoch']) ? (int) $worker['epoch'] : null,
            'capabilities' => is_array($capabilities) ? $capabilities : [],
            'status' => $worker['status'] ?? null,
        ];
    }
}
