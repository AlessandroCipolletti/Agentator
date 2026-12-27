<?php

declare(strict_types=1);

namespace Agentator\Server\Attachment;

final class AttachmentPolicy
{
    public const KINDS = ['upload', 'local_ref', 'plan_artifact', 'audio'];
    public const RETENTION = ['staging', 'active', 'retained', 'deleted'];
    public const LANGUAGES = ['it', 'en', 'auto'];
    public const JOB_STATUSES = ['queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled'];

    /** @var list<string> */
    public const ALLOWED_EXTENSIONS = [
        'txt', 'md', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'csv', 'json',
        'wav', 'mp3', 'm4a', 'webm', 'ogg', 'oga', 'aac',
    ];

    /** @var list<string> */
    public const AUDIO_EXTENSIONS = ['wav', 'mp3', 'm4a', 'webm', 'ogg', 'oga', 'aac'];

    /** @var list<string> */
    public const EXECUTABLE_EXTENSIONS = [
        'exe', 'bat', 'cmd', 'com', 'sh', 'bash', 'zsh', 'php', 'phtml', 'phar',
        'js', 'mjs', 'cjs', 'html', 'htm', 'shtml', 'svg', 'wasm', 'dll', 'so',
        'dylib', 'app', 'jar', 'py', 'rb', 'pl', 'cgi', 'htaccess',
    ];

    public static function sanitizeDisplayName(string $name): string
    {
        $name = str_replace(["\0", "\r", "\n"], '', $name);
        $name = str_replace(['\\', '/'], '', $name);
        $name = trim($name);
        if ($name === '' || $name === '.' || $name === '..') {
            return 'upload.bin';
        }
        if (strlen($name) > 120) {
            $ext = pathinfo($name, PATHINFO_EXTENSION);
            $base = pathinfo($name, PATHINFO_FILENAME);
            $keep = is_string($ext) && $ext !== '' ? '.' . $ext : '';
            $name = substr($base, 0, max(1, 120 - strlen($keep))) . $keep;
        }
        $clean = preg_replace('/[^A-Za-z0-9._ -]/', '_', $name);
        return is_string($clean) && $clean !== '' ? $clean : 'upload.bin';
    }

    public static function extensionOf(string $name): string
    {
        $base = strtolower(self::sanitizeDisplayName($name));
        if (str_ends_with($base, '.plan.md')) {
            return 'md';
        }
        $ext = pathinfo($base, PATHINFO_EXTENSION);
        return is_string($ext) ? strtolower($ext) : '';
    }

    public static function isExecutableName(string $name): bool
    {
        $lower = strtolower($name);
        if (str_contains($lower, "\0") || str_contains($lower, '..') || str_contains($lower, '/') || str_contains($lower, '\\')) {
            return true;
        }
        return in_array(self::extensionOf($name), self::EXECUTABLE_EXTENSIONS, true);
    }

    public static function isAllowedName(string $name): bool
    {
        if (self::isExecutableName($name)) {
            return false;
        }
        return in_array(self::extensionOf($name), self::ALLOWED_EXTENSIONS, true);
    }

    public static function isAudioName(string $name): bool
    {
        return in_array(self::extensionOf($name), self::AUDIO_EXTENSIONS, true);
    }

    public static function isAllowedMime(string $name, string $mime): bool
    {
        $mime = strtolower(trim(explode(';', $mime)[0] ?? $mime));
        if ($mime === '' || $mime === 'application/octet-stream') {
            return self::isAllowedName($name);
        }
        if (str_contains($mime, 'html') || str_contains($mime, 'javascript') || str_contains($mime, 'php') || str_contains($mime, 'executable')) {
            return false;
        }
        if (self::isAudioName($name)) {
            return str_starts_with($mime, 'audio/') || $mime === 'video/webm' || $mime === 'video/mp4';
        }
        return match (self::extensionOf($name)) {
            'txt', 'md' => in_array($mime, ['text/plain', 'text/markdown', 'text/x-markdown'], true),
            'pdf' => $mime === 'application/pdf',
            'png' => $mime === 'image/png',
            'jpg', 'jpeg' => in_array($mime, ['image/jpeg', 'image/jpg'], true),
            'gif' => $mime === 'image/gif',
            'webp' => $mime === 'image/webp',
            'csv' => in_array($mime, ['text/csv', 'text/plain', 'application/csv'], true),
            'json' => in_array($mime, ['application/json', 'text/plain'], true),
            default => false,
        };
    }

    public static function iniBytes(string $value): int
    {
        $value = trim($value);
        if ($value === '') {
            return 2097152;
        }
        $unit = strtolower(substr($value, -1));
        $number = (float) $value;
        return match ($unit) {
            'g' => (int) ($number * 1024 * 1024 * 1024),
            'm' => (int) ($number * 1024 * 1024),
            'k' => (int) ($number * 1024),
            default => (int) $number,
        };
    }

    public static function hostUploadMaxBytes(): int
    {
        $upload = self::iniBytes((string) ini_get('upload_max_filesize'));
        $post = self::iniBytes((string) ini_get('post_max_size'));
        return max(1024, min($upload > 0 ? $upload : 2097152, $post > 0 ? $post : 2097152));
    }

    public static function looksLikeHtml(string $bytes): bool
    {
        $head = strtolower(substr($bytes, 0, 256));
        return str_contains($head, '<html') || str_contains($head, '<script') || str_contains($head, '<!doctype html');
    }

    public static function looksLikeExecutable(string $bytes): bool
    {
        if (str_starts_with($bytes, "\x7fELF") || str_starts_with($bytes, 'MZ') || str_starts_with($bytes, "\xcf\xfa\xed\xfe") || str_starts_with($bytes, "\xfe\xed\xfa\xce")) {
            return true;
        }
        return str_starts_with($bytes, '#!');
    }

    public static function contentDisposition(string $displayName): string
    {
        $safe = self::sanitizeDisplayName($displayName);
        $ascii = preg_replace('/[^A-Za-z0-9._-]/', '_', $safe) ?: 'download.bin';
        return 'attachment; filename="' . $ascii . '"; filename*=UTF-8\'\'' . rawurlencode($safe);
    }
}
