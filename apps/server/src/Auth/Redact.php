<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class Redact
{
    /** @param array<string, mixed> $metadata */
    public static function metadata(array $metadata): array
    {
        $clean = [];
        foreach ($metadata as $key => $value) {
            $name = strtolower((string) $key);
            if (preg_match('/password|secret|token|authorization|cookie|hash/', $name) === 1) {
                $clean[$key] = '[redacted]';
                continue;
            }
            if (is_string($value) && strlen($value) > 191) {
                $clean[$key] = substr($value, 0, 191);
                continue;
            }
            $clean[$key] = $value;
        }
        return $clean;
    }

    public static function containsSecret(string $text, array $secrets): bool
    {
        foreach ($secrets as $secret) {
            if (is_string($secret) && $secret !== '' && str_contains($text, $secret)) {
                return true;
            }
        }
        return false;
    }
}
