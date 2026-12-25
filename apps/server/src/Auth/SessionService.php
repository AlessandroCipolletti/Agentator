<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Ids;
use PDO;

final class SessionService
{
    public function __construct(private PDO $pdo, private Config $config)
    {
    }

    public function ttlDays(): int
    {
        return max(1, (int) ($this->config->get('AUTH_TTL_DAYS', '14') ?? '14'));
    }

    public function ttlSeconds(): int
    {
        return $this->ttlDays() * 86400;
    }

    public function rotateIfPasswordChanged(): void
    {
        $hash = (string) $this->config->get('APP_PASSWORD_HASH', '');
        if (!Password::isSupportedHash($hash)) {
            return;
        }
        $fingerprint = Password::fingerprint($hash);
        $statement = $this->pdo->query('SELECT password_fingerprint FROM auth_meta WHERE id = 1');
        $current = $statement !== false ? $statement->fetchColumn() : false;
        if (!is_string($current) || $current === '') {
            $insert = $this->pdo->prepare(
                'INSERT INTO auth_meta (id, password_fingerprint, updated_at) VALUES (1, :fingerprint, UTC_TIMESTAMP())
                 ON DUPLICATE KEY UPDATE password_fingerprint = VALUES(password_fingerprint), updated_at = VALUES(updated_at)'
            );
            $insert->execute(['fingerprint' => $fingerprint]);
            return;
        }
        if (hash_equals($current, $fingerprint)) {
            return;
        }
        $this->pdo->exec('UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE revoked_at IS NULL');
        $update = $this->pdo->prepare(
            'UPDATE auth_meta SET password_fingerprint = :fingerprint, updated_at = UTC_TIMESTAMP() WHERE id = 1'
        );
        $update->execute(['fingerprint' => $fingerprint]);
    }

    /**
     * @return array{session: array<string, mixed>, token: string, csrf: string, expiresAt: int}
     */
    public function create(string $deviceAlias, ?string $userAgent, ?string $sourceIp): array
    {
        $token = Tokens::issue();
        $csrf = Csrf::issue();
        $id = Ids::uuid();
        $issued = time();
        $expires = $issued + $this->ttlSeconds();
        $statement = $this->pdo->prepare(
            'INSERT INTO auth_sessions
             (id, token_hash, device_alias, csrf_hash, csrf_sealed, issued_at, expires_at, revoked_at, last_used_at, user_agent, source_ip)
             VALUES
             (:id, :token_hash, :device_alias, :csrf_hash, :csrf_sealed, :issued_at, :expires_at, NULL, :last_used_at, :user_agent, :source_ip)'
        );
        $statement->execute([
            'id' => $id,
            'token_hash' => Tokens::hash($token),
            'device_alias' => $deviceAlias,
            'csrf_hash' => Csrf::hash($csrf),
            'csrf_sealed' => CsrfSeal::seal($csrf, (string) $this->config->get('APP_PASSWORD_HASH', '')),
            'issued_at' => gmdate('Y-m-d H:i:s', $issued),
            'expires_at' => gmdate('Y-m-d H:i:s', $expires),
            'last_used_at' => gmdate('Y-m-d H:i:s', $issued),
            'user_agent' => $userAgent,
            'source_ip' => $sourceIp,
        ]);

        return [
            'session' => $this->publicSession($this->findById($id) ?? []),
            'token' => $token,
            'csrf' => $csrf,
            'expiresAt' => $expires,
        ];
    }

    /** @return array<string, mixed>|null */
    public function authenticate(?string $token): ?array
    {
        if ($token === null || $token === '') {
            return null;
        }
        $statement = $this->pdo->prepare(
            'SELECT * FROM auth_sessions WHERE token_hash = :token_hash LIMIT 1'
        );
        $statement->execute(['token_hash' => Tokens::hash($token)]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return null;
        }
        if ($row['revoked_at'] !== null) {
            return null;
        }
        $expires = strtotime((string) $row['expires_at'] . ' UTC');
        if ($expires === false || $expires <= time()) {
            return null;
        }
        $touch = $this->pdo->prepare('UPDATE auth_sessions SET last_used_at = UTC_TIMESTAMP() WHERE id = :id');
        $touch->execute(['id' => $row['id']]);
        return $row;
    }

    public function csrfMatches(array $session, ?string $token): bool
    {
        if ($token === null || $token === '') {
            return false;
        }
        return Csrf::matches($token, (string) $session['csrf_hash']);
    }

    public function csrfToken(array $session): string
    {
        $hash = (string) $this->config->get('APP_PASSWORD_HASH', '');
        $existing = CsrfSeal::unseal(isset($session['csrf_sealed']) ? (string) $session['csrf_sealed'] : null, $hash);
        if (is_string($existing) && Csrf::matches($existing, (string) $session['csrf_hash'])) {
            return $existing;
        }
        return $this->rotateCsrf((string) $session['id']);
    }

    public function rotateCsrf(string $sessionId): string
    {
        $csrf = Csrf::issue();
        $statement = $this->pdo->prepare(
            'UPDATE auth_sessions SET csrf_hash = :csrf_hash, csrf_sealed = :csrf_sealed WHERE id = :id'
        );
        $statement->execute([
            'csrf_hash' => Csrf::hash($csrf),
            'csrf_sealed' => CsrfSeal::seal($csrf, (string) $this->config->get('APP_PASSWORD_HASH', '')),
            'id' => $sessionId,
        ]);
        return $csrf;
    }

    public function revokeCurrent(array $session): void
    {
        $this->revokeId((string) $session['id']);
    }

    public function revokeId(string $sessionId): bool
    {
        $statement = $this->pdo->prepare(
            'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE id = :id AND revoked_at IS NULL'
        );
        $statement->execute(['id' => $sessionId]);
        return $statement->rowCount() > 0;
    }

    public function revokeAll(): int
    {
        $statement = $this->pdo->prepare(
            'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE revoked_at IS NULL'
        );
        $statement->execute();
        return $statement->rowCount();
    }

    /** @return list<array<string, mixed>> */
    public function listActive(?string $currentId): array
    {
        $statement = $this->pdo->query(
            'SELECT * FROM auth_sessions
             WHERE revoked_at IS NULL AND expires_at > UTC_TIMESTAMP()
             ORDER BY issued_at DESC'
        );
        $rows = $statement !== false ? $statement->fetchAll() : [];
        $devices = [];
        foreach ($rows as $row) {
            if (!is_array($row)) {
                continue;
            }
            $item = $this->publicSession($row);
            $item['current'] = $currentId !== null && $row['id'] === $currentId;
            $devices[] = $item;
        }
        return $devices;
    }

    /** @param array<string, mixed> $row */
    public function publicSession(array $row): array
    {
        return [
            'id' => $row['id'] ?? null,
            'deviceAlias' => $row['device_alias'] ?? null,
            'issuedAt' => isset($row['issued_at']) ? gmdate('c', strtotime((string) $row['issued_at'] . ' UTC') ?: time()) : null,
            'expiresAt' => isset($row['expires_at']) ? gmdate('c', strtotime((string) $row['expires_at'] . ' UTC') ?: time()) : null,
            'lastUsedAt' => isset($row['last_used_at']) ? gmdate('c', strtotime((string) $row['last_used_at'] . ' UTC') ?: time()) : null,
        ];
    }

    /** @return array<string, mixed>|null */
    private function findById(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM auth_sessions WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }
}
