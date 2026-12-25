<?php

declare(strict_types=1);

namespace Agentator\Server\Workspace;

final class WorkspaceCommand
{
    public const CREATE = 'workspace.create_folder';
    public const CLONE = 'workspace.clone_repo';
    public const APPROVED_HOSTS = ['github.com', 'gitlab.com', 'example.invalid'];

    /** @param array<string, mixed> $payload */
    public static function validate(string $type, array $payload): array
    {
        if (($payload['scopeKind'] ?? 'global') === 'project' || isset($payload['projectId'])) {
            throw new \InvalidArgumentException('project_scope_forbidden');
        }
        if ($type === self::CREATE) {
            $destination = self::safeDestination($payload['destination'] ?? null);
            return ['destination' => $destination];
        }
        if ($type === self::CLONE) {
            $destination = self::safeDestination($payload['destination'] ?? null);
            $url = self::safeCloneUrl($payload['url'] ?? null);
            return ['destination' => $destination, 'url' => $url];
        }
        throw new \InvalidArgumentException('unauthorized_command');
    }

    public static function safeDestination(mixed $value): string
    {
        if (!is_string($value)) {
            throw new \InvalidArgumentException('invalid_destination');
        }
        $destination = trim($value);
        if ($destination === '' || strlen($destination) > 191) {
            throw new \InvalidArgumentException('invalid_destination');
        }
        if (str_starts_with($destination, '/') || str_contains($destination, "\0") || str_contains($destination, '\\')) {
            throw new \InvalidArgumentException('invalid_destination');
        }
        if (preg_match('/[;&|`$<>]/', $destination) === 1) {
            throw new \InvalidArgumentException('invalid_destination');
        }
        foreach (explode('/', $destination) as $part) {
            if ($part === '' || $part === '.' || $part === '..' || str_starts_with($part, '.')) {
                throw new \InvalidArgumentException('invalid_destination');
            }
        }
        return $destination;
    }

    public static function safeCloneUrl(mixed $value): string
    {
        if (!is_string($value)) {
            throw new \InvalidArgumentException('invalid_url');
        }
        $url = trim($value);
        if ($url === '' || strlen($url) > 300 || preg_match('/[\s;&|`$<>]/', $url) === 1) {
            throw new \InvalidArgumentException('invalid_url');
        }
        $parts = parse_url($url);
        if (!is_array($parts) || ($parts['scheme'] ?? '') !== 'https' || !isset($parts['host'])) {
            throw new \InvalidArgumentException('invalid_url');
        }
        $host = strtolower((string) $parts['host']);
        if (!in_array($host, self::APPROVED_HOSTS, true)) {
            throw new \InvalidArgumentException('unapproved_host');
        }
        if (isset($parts['user']) || isset($parts['pass'])) {
            throw new \InvalidArgumentException('invalid_url');
        }
        return 'https://' . $host . ($parts['path'] ?? '');
    }
}
