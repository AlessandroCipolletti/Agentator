<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class CsrfSeal
{
    public static function seal(string $token, string $passwordHash): string
    {
        $key = hash('sha256', $passwordHash . '|agentator-csrf', true);
        $iv = random_bytes(12);
        $tag = '';
        $cipher = openssl_encrypt($token, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag);
        if (!is_string($cipher) || $tag === '') {
            throw new \RuntimeException('Unable to seal CSRF token');
        }
        return base64_encode($iv . $tag . $cipher);
    }

    public static function unseal(?string $sealed, string $passwordHash): ?string
    {
        if ($sealed === null || $sealed === '') {
            return null;
        }
        $raw = base64_decode($sealed, true);
        if (!is_string($raw) || strlen($raw) < 29) {
            return null;
        }
        $iv = substr($raw, 0, 12);
        $tag = substr($raw, 12, 16);
        $cipher = substr($raw, 28);
        $key = hash('sha256', $passwordHash . '|agentator-csrf', true);
        $token = openssl_decrypt($cipher, 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $iv, $tag);
        return is_string($token) && $token !== '' ? $token : null;
    }
}
