<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use Agentator\Server\Http\Config;

final class Cookies
{
    public const NAME = 'agentator_session';

    public static function requestIsHttps(array $server): bool
    {
        $https = $server['HTTPS'] ?? '';
        if (is_string($https) && $https !== '' && strtolower($https) !== 'off') {
            return true;
        }
        $forwarded = $server['HTTP_X_FORWARDED_PROTO'] ?? '';
        return is_string($forwarded) && strtolower($forwarded) === 'https';
    }

    public static function useSecureFlag(Config $config, array $server): bool
    {
        if (self::requestIsHttps($server)) {
            return true;
        }
        return ($config->get('APP_ENV') ?? '') === 'production';
    }

    public static function session(string $token, int $expiresAt, bool $secure): string
    {
        return self::build($token, $expiresAt, $secure);
    }

    public static function clear(bool $secure): string
    {
        return self::build('', time() - 3600, $secure);
    }

    /** @param array<string, string> $headers */
    public static function read(array $headers): ?string
    {
        $cookie = null;
        foreach ($headers as $name => $value) {
            if (strtolower($name) === 'cookie') {
                $cookie = $value;
                break;
            }
        }
        if ($cookie === null || $cookie === '') {
            return null;
        }
        foreach (explode(';', $cookie) as $part) {
            [$key, $value] = array_pad(explode('=', trim($part), 2), 2, '');
            if ($key === self::NAME && $value !== '') {
                return $value;
            }
        }
        return null;
    }

    public static function flagsPresent(string $header, bool $expectSecure): bool
    {
        $lower = strtolower($header);
        $ok = str_contains($lower, 'httponly')
            && str_contains($lower, 'samesite=lax')
            && str_contains($lower, 'path=/');
        if ($expectSecure) {
            $ok = $ok && str_contains($lower, 'secure');
        }
        return $ok;
    }

    private static function build(string $value, int $expiresAt, bool $secure): string
    {
        $parts = [
            self::NAME . '=' . $value,
            'Path=/',
            'HttpOnly',
            'SameSite=Lax',
            'Expires=' . gmdate('D, d M Y H:i:s', $expiresAt) . ' GMT',
            'Max-Age=' . max(0, $expiresAt - time()),
        ];
        if ($secure) {
            $parts[] = 'Secure';
        }
        return implode('; ', $parts);
    }
}
