<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class Headers
{
    /** @return array<string, string> */
    public static function fromServer(array $server): array
    {
        $headers = [];
        if (function_exists('getallheaders')) {
            foreach (getallheaders() ?: [] as $name => $value) {
                if (is_string($value)) {
                    $headers[(string) $name] = $value;
                }
            }
        }

        foreach ($server as $key => $value) {
            if (!is_string($value) || !str_starts_with((string) $key, 'HTTP_')) {
                continue;
            }
            $name = str_replace(' ', '-', ucwords(strtolower(str_replace('_', ' ', substr((string) $key, 5)))));
            $headers[$name] = $value;
        }

        if (isset($server['CONTENT_TYPE']) && is_string($server['CONTENT_TYPE'])) {
            $headers['Content-Type'] = $server['CONTENT_TYPE'];
        }

        if (isset($server['HTTP_COOKIE']) && is_string($server['HTTP_COOKIE']) && $server['HTTP_COOKIE'] !== '') {
            $headers['Cookie'] = $server['HTTP_COOKIE'];
        }

        return $headers;
    }

    /** @param array<string, string> $headers */
    public static function get(array $headers, string $name): ?string
    {
        foreach ($headers as $header => $value) {
            if (strtolower($header) === strtolower($name) && $value !== '') {
                return $value;
            }
        }
        return null;
    }
}
