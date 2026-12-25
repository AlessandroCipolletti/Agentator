<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

use Agentator\Server\Auth\Cookies;

final class SecurityHeaders
{
    /** @return array<string, string> */
    public static function forRequest(array $server): array
    {
        $headers = [
            'Content-Type' => 'application/json; charset=utf-8',
            'X-Content-Type-Options' => 'nosniff',
            'X-Frame-Options' => 'DENY',
            'Referrer-Policy' => 'no-referrer',
            'Cache-Control' => 'no-store',
            'Content-Security-Policy' => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
            'Permissions-Policy' => 'camera=(), microphone=(), geolocation=()',
        ];
        if (Cookies::requestIsHttps($server)) {
            $headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
        }
        return $headers;
    }
}
