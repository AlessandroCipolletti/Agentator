<?php

declare(strict_types=1);

namespace Agentator\Server\Storage;

final class PrivateStorage
{
    public static function isConfigured(string $path): bool
    {
        if ($path === '' || str_starts_with($path, '<') || str_contains($path, "\0") || str_contains($path, '\\')) {
            return false;
        }
        if (str_starts_with($path, '/')) {
            return $path !== '/';
        }
        if (str_contains($path, '..')) {
            return false;
        }
        return preg_match('#^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*$#', $path) === 1;
    }

    public static function resolve(string $configured, string $privateRoot): ?string
    {
        $configured = trim($configured);
        $privateRoot = rtrim(trim($privateRoot), '/');
        if (!self::isConfigured($configured) || $privateRoot === '' || !str_starts_with($privateRoot, '/')) {
            return null;
        }
        if (str_starts_with($configured, '/')) {
            $normalized = rtrim($configured, '/');
            return $normalized === '' ? null : $normalized;
        }
        return $privateRoot . '/' . $configured;
    }

    public static function ensure(string $path, string $publicRoot): bool
    {
        if (!self::isSafe($path, $publicRoot)) {
            return false;
        }
        if (!is_dir($path) && !mkdir($path, 0700, true) && !is_dir($path)) {
            return false;
        }
        return is_dir($path) && is_writable($path);
    }

    public static function isSafe(string $path, string $publicRoot): bool
    {
        if ($path === '' || str_starts_with($path, '<') || !str_starts_with($path, '/')) {
            return false;
        }
        $normalized = rtrim($path, '/');
        $public = rtrim($publicRoot, '/');
        if ($normalized === $public || str_starts_with($normalized . '/', $public . '/')) {
            return false;
        }
        $realPublic = realpath($publicRoot);
        if ($realPublic !== false && (is_dir($path) || is_file($path))) {
            $realPath = realpath($path);
            if ($realPath !== false && ($realPath === $realPublic || str_starts_with($realPath . '/', $realPublic . '/'))) {
                return false;
            }
        }
        return true;
    }
}
