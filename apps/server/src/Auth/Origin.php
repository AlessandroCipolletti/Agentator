<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Http\Config;
use Agentator\Server\Http\Headers;

final class Origin
{
    /** @param array<string, string> $headers */
    public static function allowed(Config $config, array $headers): bool
    {
        $origin = Headers::get($headers, 'Origin');
        if ($origin === null) {
            return false;
        }
        return in_array($origin, self::allowList($config), true);
    }

    /** @return list<string> */
    public static function allowList(Config $config): array
    {
        $origins = [];
        $appUrl = $config->get('APP_URL');
        if (is_string($appUrl) && $appUrl !== '') {
            $parsed = parse_url($appUrl);
            if (is_array($parsed) && isset($parsed['scheme'], $parsed['host'])) {
                $origin = $parsed['scheme'] . '://' . $parsed['host'];
                if (isset($parsed['port'])) {
                    $origin .= ':' . $parsed['port'];
                }
                $origins[] = $origin;
            }
        }

        if (($config->get('APP_ENV') ?? '') === 'local') {
            foreach ([
                'http://localhost:5190',
                'http://127.0.0.1:5190',
                'http://localhost:4190',
                'http://127.0.0.1:4190',
                'http://localhost:8200',
                'http://127.0.0.1:8200',
                'http://localhost:18200',
                'http://127.0.0.1:18200',
            ] as $local) {
                $origins[] = $local;
            }
        }

        return array_values(array_unique($origins));
    }
}
