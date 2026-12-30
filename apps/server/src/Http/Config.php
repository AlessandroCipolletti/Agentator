<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class Config
{
    /** @var list<string> */
    public const REQUIRED = [
        'APP_ENV',
        'APP_URL',
        'APP_PASSWORD_HASH',
        'DB_HOST',
        'DB_PORT',
        'DB_NAME',
        'DB_USER',
        'DB_PASSWORD',
        'PRIVATE_STORAGE_PATH',
        'AUTH_TTL_DAYS',
        'VAPID_PUBLIC_KEY',
        'VAPID_PRIVATE_KEY',
        'JSON_BODY_MAX_BYTES',
    ];

    /** @param array<string, string> $values */
    public function __construct(private array $values)
    {
    }

    public static function fromEnvFile(string $path): self
    {
        $values = [];
        if (is_readable($path)) {
            foreach (file($path, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
                $trimmed = trim($line);
                if ($trimmed === '' || str_starts_with($trimmed, '#') || !str_contains($trimmed, '=')) {
                    continue;
                }
                [$key, $value] = explode('=', $trimmed, 2);
                $values[trim($key)] = trim($value);
            }
        }

        foreach (self::REQUIRED as $key) {
            $fromEnv = getenv($key);
            if (is_string($fromEnv) && $fromEnv !== '') {
                $values[$key] = $fromEnv;
            }
        }

        return new self($values);
    }

    public function get(string $key, ?string $default = null): ?string
    {
        return $this->values[$key] ?? $default;
    }

    /** @return list<string> */
    public function missingRequired(): array
    {
        $missing = [];
        foreach (self::REQUIRED as $key) {
            $value = $this->values[$key] ?? '';
            if ($value === '' || str_starts_with($value, '<')) {
                $missing[] = $key;
            }
        }
        return $missing;
    }

    public function isValid(): bool
    {
        if ($this->missingRequired() !== []) {
            return false;
        }
        $hash = $this->get('APP_PASSWORD_HASH');
        if (!\Agentator\Server\Auth\Password::isSupportedHash($hash)) {
            return false;
        }
        $ttl = $this->get('AUTH_TTL_DAYS');
        if ($ttl !== '14') {
            return false;
        }
        $storage = $this->get('PRIVATE_STORAGE_PATH');
        return is_string($storage) && \Agentator\Server\Storage\PrivateStorage::isConfigured($storage);
    }

    public function storagePath(string $privateRoot): ?string
    {
        return \Agentator\Server\Storage\PrivateStorage::resolve((string) $this->get('PRIVATE_STORAGE_PATH', ''), $privateRoot);
    }

    public function jsonBodyMaxBytes(): int
    {
        return max(1024, (int) ($this->get('JSON_BODY_MAX_BYTES', '2097152') ?? '2097152'));
    }

    public function with(string $key, string $value): self
    {
        $values = $this->values;
        $values[$key] = $value;
        return new self($values);
    }
}
