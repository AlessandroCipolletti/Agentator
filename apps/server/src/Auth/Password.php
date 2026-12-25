<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class Password
{
    private const DUMMY_HASH = '$2y$12$iseFBVgSzXQSFXzWTLwDXeC9fEwaI/A0lgmaIlqBWPFyLb57PGXuq';

    public static function isSupportedHash(?string $hash): bool
    {
        if ($hash === null || $hash === '' || str_starts_with($hash, '<')) {
            return false;
        }
        $info = password_get_info($hash);
        return ($info['algo'] ?? null) !== null && ($info['algo'] ?? 0) !== 0;
    }

    public static function verify(string $password, ?string $hash): bool
    {
        $usable = self::isSupportedHash($hash) ? (string) $hash : self::DUMMY_HASH;
        $ok = password_verify($password, $usable);
        return self::isSupportedHash($hash) && $ok;
    }

    public static function fingerprint(string $hash): string
    {
        return hash('sha256', $hash);
    }
}
