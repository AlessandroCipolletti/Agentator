<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class Csrf
{
    public const HEADER = 'X-CSRF-Token';

    public static function issue(): string
    {
        return Tokens::issue();
    }

    public static function hash(string $token): string
    {
        return Tokens::hash($token);
    }

    public static function matches(string $token, string $storedHash): bool
    {
        return Tokens::equals(self::hash($token), $storedHash);
    }
}
