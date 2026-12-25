<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class Tokens
{
    public const BYTES = 32;

    public static function issue(): string
    {
        return rtrim(strtr(base64_encode(random_bytes(self::BYTES)), '+/', '-_'), '=');
    }

    public static function hash(string $token): string
    {
        return hash('sha256', $token);
    }

    public static function equals(string $leftHash, string $rightHash): bool
    {
        return hash_equals($leftHash, $rightHash);
    }

    public static function bitLength(string $token): int
    {
        $padded = strtr($token, '-_', '+/');
        $remainder = strlen($padded) % 4;
        if ($remainder > 0) {
            $padded .= str_repeat('=', 4 - $remainder);
        }
        $raw = base64_decode($padded, true);
        return is_string($raw) ? strlen($raw) * 8 : 0;
    }
}
