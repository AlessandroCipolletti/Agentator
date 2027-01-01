<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

final class WorkflowTemplate
{
    public const MAX_PROMPT = 8000;
    public const PLACEHOLDER = '/\{\{\s*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)\s*\}\}/';

    /**
     * @param array<string, mixed> $scope
     */
    public static function resolve(string $template, array $scope): string
    {
        if (strlen($template) > 16000) {
            throw new \InvalidArgumentException('prompt_too_long');
        }
        $opens = preg_match_all('/\{\{/', $template);
        $closed = preg_match_all(self::PLACEHOLDER, $template);
        if ($opens !== $closed) {
            throw new \InvalidArgumentException('unresolved_template');
        }
        $resolved = preg_replace_callback(
            self::PLACEHOLDER,
            static function (array $match) use ($scope): string {
                return self::stringify(self::lookup($match[1], $scope));
            },
            $template
        );
        if (!is_string($resolved)) {
            throw new \InvalidArgumentException('unresolved_template');
        }
        if (strlen($resolved) > self::MAX_PROMPT) {
            throw new \InvalidArgumentException('prompt_too_long');
        }
        return $resolved;
    }

    /**
     * @param array<string, mixed> $scope
     */
    public static function resolvePath(string $template, array $scope, int $maxLength = 256): string
    {
        if ($template === '' || strlen($template) > $maxLength) {
            throw new \InvalidArgumentException('invalid_path');
        }
        $opens = preg_match_all('/\{\{/', $template);
        $closed = preg_match_all(self::PLACEHOLDER, $template);
        if ($opens !== $closed) {
            throw new \InvalidArgumentException('unresolved_template');
        }
        $resolved = preg_replace_callback(
            self::PLACEHOLDER,
            static function (array $match) use ($scope): string {
                return self::stringify(self::lookup($match[1], $scope));
            },
            $template
        );
        if (!is_string($resolved) || $resolved === '' || strlen($resolved) > $maxLength) {
            throw new \InvalidArgumentException('invalid_path');
        }
        if (
            str_contains($resolved, '..')
            || str_starts_with($resolved, '/')
            || str_contains($resolved, '\\')
            || str_contains($resolved, "\0")
        ) {
            throw new \InvalidArgumentException('invalid_path');
        }
        return $resolved;
    }

    /**
     * @param array<string, mixed> $scope
     */
    public static function lookup(string $path, array $scope): mixed
    {
        $parts = explode('.', $path);
        $root = $parts[0] ?? '';
        if ($root === '' || !array_key_exists($root, $scope)) {
            throw new \InvalidArgumentException('unresolved_template');
        }
        $value = $scope[$root];
        for ($i = 1, $count = count($parts); $i < $count; $i++) {
            $key = $parts[$i];
            if (!is_array($value) || !array_key_exists($key, $value)) {
                throw new \InvalidArgumentException('unresolved_template');
            }
            $value = $value[$key];
        }
        return $value;
    }

    public static function stringify(mixed $value): string
    {
        if ($value === null) {
            return 'null';
        }
        if (is_string($value)) {
            return $value;
        }
        if (is_bool($value)) {
            return $value ? 'true' : 'false';
        }
        if (is_int($value) || is_float($value)) {
            return (string) $value;
        }
        $encoded = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (!is_string($encoded) || strlen($encoded) > WorkflowExpression::MAX_VALUE_BYTES) {
            throw new \InvalidArgumentException('prompt_too_long');
        }
        return $encoded;
    }
}
