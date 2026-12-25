<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class Idempotency
{
    public static function keyFromHeaders(array $headers): ?string
    {
        $value = Headers::get($headers, 'Idempotency-Key');
        if ($value === null) {
            return null;
        }
        $trimmed = trim($value);
        if ($trimmed === '' || strlen($trimmed) > 128) {
            return null;
        }
        return $trimmed;
    }
}
