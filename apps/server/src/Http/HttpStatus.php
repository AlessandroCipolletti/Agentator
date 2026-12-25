<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class HttpStatus
{
    /** @var array<string, int> */
    public const ERRORS = [
        'invalid' => 400,
        'auth' => 401,
        'forbidden' => 403,
        'missing' => 404,
        'conflict' => 409,
        'invalid_workflow' => 422,
        'throttle' => 429,
        'temporary' => 503,
    ];

    public static function forError(string $code): int
    {
        return self::ERRORS[$code] ?? 400;
    }
}
