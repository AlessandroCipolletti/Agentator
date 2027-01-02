<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

use Agentator\Server\Auth\Redact;
use Agentator\Server\Storage\PrivateStorage;

final class AppLog
{
    public const MAX_BYTES = 1_000_000;
    public const KEEP = 3;

    public function __construct(private string $directory)
    {
    }

    public static function fromConfig(Config $config, string $privateRoot): self
    {
        $storage = PrivateStorage::resolve((string) $config->get('PRIVATE_STORAGE_PATH'), $privateRoot) ?? '';
        $directory = $storage !== ''
            ? rtrim($storage, '/') . '/logs'
            : rtrim($privateRoot, '/') . '/storage/logs';
        return new self($directory);
    }

    public static function shouldRecord(string $method, string $path, int $status): bool
    {
        if ($status >= 400) {
            return true;
        }
        if ($method === 'GET' || $method === 'HEAD' || $method === 'OPTIONS') {
            return false;
        }
        return !in_array($path, [
            '/api/v1/worker/heartbeat',
            '/api/v1/worker/claim',
            '/api/v1/worker/leases/renew',
            '/api/v1/worker/push-tick',
            '/api/v1/worker/credential-status',
            '/api/v1/worker/transcriptions/claim',
        ], true);
    }

    /** @param array<string, mixed> $fields */
    public function write(string $event, array $fields): void
    {
        if (!$this->ensureDirectory()) {
            return;
        }
        $this->rotateIfNeeded();
        $payload = Redact::metadata(array_merge([
            'ts' => gmdate('c'),
            'event' => $event,
        ], $fields));
        $line = json_encode($payload, JSON_UNESCAPED_SLASHES);
        if (!is_string($line)) {
            return;
        }
        $line = $this->redactText($line);
        file_put_contents($this->path(), $line . "\n", FILE_APPEND | LOCK_EX);
        @chmod($this->path(), 0600);
    }

    public function path(): string
    {
        return rtrim($this->directory, '/') . '/app.log';
    }

    public function redactText(string $text): string
    {
        $text = preg_replace('/(?i)(password|secret|token|authorization|cookie|bearer)\s*[:=]\s*\S+/', '$1=[redacted]', $text) ?? $text;
        return preg_replace('/(?i)bearer\s+[A-Za-z0-9._\-]+/', 'Bearer [redacted]', $text) ?? $text;
    }

    private function ensureDirectory(): bool
    {
        if (!is_dir($this->directory) && !mkdir($this->directory, 0700, true) && !is_dir($this->directory)) {
            return false;
        }
        return is_dir($this->directory) && is_writable($this->directory);
    }

    private function rotateIfNeeded(): void
    {
        $path = $this->path();
        if (!is_file($path) || filesize($path) < self::MAX_BYTES) {
            return;
        }
        for ($index = self::KEEP; $index >= 1; $index--) {
            $from = $index === 1 ? $path : $path . '.' . ($index - 1);
            $to = $path . '.' . $index;
            if (is_file($from)) {
                rename($from, $to);
            }
        }
    }
}
