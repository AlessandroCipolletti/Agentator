<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

/**
 * Step 04 stub. Browser and worker credentials are not accepted yet.
 * Later steps must not treat this stub as a successful login.
 */
final class AuthMiddleware
{
    public static function browserAuthenticated(): bool
    {
        return false;
    }

    public static function workerAuthenticated(): bool
    {
        return false;
    }
}
