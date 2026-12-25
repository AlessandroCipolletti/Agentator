<?php

declare(strict_types=1);

namespace Agentator\Server\Storage;

final class PrivateStorage
{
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
