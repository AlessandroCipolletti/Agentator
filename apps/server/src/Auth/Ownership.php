<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

/**
 * Single-owner product. Later authenticated requests still check ownership.
 * Step 04 does not create owner rows or fake a login.
 */
final class Ownership
{
    public const OWNER_ID = 'owner';

    public static function isOwner(?string $ownerId): bool
    {
        return $ownerId === self::OWNER_ID;
    }
}
