<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class JsonBody
{
    /** @return array<string, mixed>|null */
    public static function parse(string $raw): ?array
    {
        if ($raw === '') {
            return [];
        }

        $decoded = json_decode($raw, true, 16);
        return is_array($decoded) ? $decoded : null;
    }

    public static function isJsonContentType(?string $contentType): bool
    {
        if ($contentType === null || $contentType === '') {
            return false;
        }
        return str_starts_with(strtolower($contentType), 'application/json');
    }
}
