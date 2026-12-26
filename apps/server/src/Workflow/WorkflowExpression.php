<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

final class WorkflowExpression
{
    public const MAX_VALUE_BYTES = 8000;
    public const MAX_DEPTH = 8;

    /**
     * @param array<string, mixed> $scope
     */
    public static function evaluate(mixed $expr, array $scope, int $depth = 1): mixed
    {
        if ($depth > self::MAX_DEPTH) {
            throw new \InvalidArgumentException('expression_depth');
        }
        if (!is_array($expr) || array_is_list($expr)) {
            throw new \InvalidArgumentException('invalid_expression');
        }
        $keys = array_keys($expr);
        if (array_key_exists('literal', $expr) && $keys === ['literal']) {
            return $expr['literal'];
        }
        if (array_key_exists('var', $expr) && $keys === ['var'] && is_string($expr['var'])) {
            return self::resolvePath($expr['var'], $scope);
        }
        $op = isset($expr['op']) && is_string($expr['op']) ? $expr['op'] : '';
        if (in_array($op, ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'], true)) {
            $left = self::evaluate($expr['left'] ?? null, $scope, $depth + 1);
            $right = self::evaluate($expr['right'] ?? null, $scope, $depth + 1);
            if ($op === 'eq' || $op === 'ne') {
                $equal = self::sameValue($left, $right);
                return $op === 'eq' ? $equal : !$equal;
            }
            $leftNumber = self::number($left);
            $rightNumber = self::number($right);
            return match ($op) {
                'gt' => $leftNumber > $rightNumber,
                'gte' => $leftNumber >= $rightNumber,
                'lt' => $leftNumber < $rightNumber,
                default => $leftNumber <= $rightNumber,
            };
        }
        if (in_array($op, ['add', 'sub', 'mul', 'div', 'mod'], true)) {
            $left = self::number(self::evaluate($expr['left'] ?? null, $scope, $depth + 1));
            $right = self::number(self::evaluate($expr['right'] ?? null, $scope, $depth + 1));
            if (($op === 'div' || $op === 'mod') && $right == 0.0) {
                throw new \InvalidArgumentException('division_by_zero');
            }
            $result = match ($op) {
                'add' => $left + $right,
                'sub' => $left - $right,
                'mul' => $left * $right,
                'div' => $left / $right,
                default => fmod($left, $right),
            };
            if ($op !== 'div' && floor($result) == $result) {
                return (int) $result;
            }
            return $result;
        }
        if ($op === 'and' || $op === 'or') {
            $args = isset($expr['args']) && is_array($expr['args']) ? $expr['args'] : [];
            if ($args === []) {
                throw new \InvalidArgumentException('invalid_expression');
            }
            $result = $op === 'and';
            foreach ($args as $item) {
                $value = self::boolean(self::evaluate($item, $scope, $depth + 1));
                $result = $op === 'and' ? ($result && $value) : ($result || $value);
            }
            return $result;
        }
        if ($op === 'not') {
            return !self::boolean(self::evaluate($expr['arg'] ?? null, $scope, $depth + 1));
        }
        if ($op === 'present') {
            $value = self::evaluate($expr['value'] ?? null, $scope, $depth + 1);
            return $value !== null && $value !== '' && $value !== [];
        }
        if ($op === 'length') {
            $value = self::evaluate($expr['value'] ?? null, $scope, $depth + 1);
            if (is_string($value)) {
                return strlen($value);
            }
            if (is_array($value)) {
                return count($value);
            }
            throw new \InvalidArgumentException('invalid_expression');
        }
        if ($op === 'slice') {
            $array = self::evaluate($expr['array'] ?? null, $scope, $depth + 1);
            $start = self::integer(self::evaluate($expr['start'] ?? null, $scope, $depth + 1));
            if (!is_array($array) || !array_is_list($array)) {
                throw new \InvalidArgumentException('invalid_expression');
            }
            $length = count($array);
            if ($start < 0 || $start > $length) {
                throw new \InvalidArgumentException('slice_bounds');
            }
            if (array_key_exists('end', $expr)) {
                $end = self::integer(self::evaluate($expr['end'], $scope, $depth + 1));
                if ($end < $start || $end > $length) {
                    throw new \InvalidArgumentException('slice_bounds');
                }
                return array_slice($array, $start, $end - $start);
            }
            return array_slice($array, $start);
        }
        if ($op === 'lastN') {
            $array = self::evaluate($expr['array'] ?? null, $scope, $depth + 1);
            $n = self::integer(self::evaluate($expr['n'] ?? null, $scope, $depth + 1));
            if (!is_array($array) || !array_is_list($array)) {
                throw new \InvalidArgumentException('invalid_expression');
            }
            if ($n < 1 || $n > count($array)) {
                throw new \InvalidArgumentException('slice_bounds');
            }
            return array_slice($array, -$n);
        }
        throw new \InvalidArgumentException('invalid_expression');
    }

    public static function encode(mixed $value): string
    {
        $encoded = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (!is_string($encoded) || strlen($encoded) > self::MAX_VALUE_BYTES) {
            throw new \InvalidArgumentException('oversize_variable');
        }
        return $encoded;
    }

    /**
     * @param array<string, mixed> $scope
     */
    private static function resolvePath(string $path, array $scope): mixed
    {
        $parts = explode('.', $path);
        $root = $parts[0] ?? '';
        if ($root === '' || !array_key_exists($root, $scope)) {
            throw new \InvalidArgumentException('unknown_variable');
        }
        $value = $scope[$root];
        for ($i = 1, $count = count($parts); $i < $count; $i++) {
            $key = $parts[$i];
            if (!is_array($value) || !array_key_exists($key, $value)) {
                throw new \InvalidArgumentException('invalid_path');
            }
            $value = $value[$key];
        }
        return $value;
    }

    private static function sameValue(mixed $left, mixed $right): bool
    {
        if ((is_int($left) || is_float($left)) && (is_int($right) || is_float($right))) {
            return (float) $left === (float) $right;
        }
        return $left === $right;
    }

    private static function boolean(mixed $value): bool
    {
        if (!is_bool($value)) {
            throw new \InvalidArgumentException('invalid_expression');
        }
        return $value;
    }

    private static function number(mixed $value): float
    {
        if (is_int($value) || is_float($value)) {
            return (float) $value;
        }
        throw new \InvalidArgumentException('invalid_expression');
    }

    private static function integer(mixed $value): int
    {
        if (is_int($value)) {
            return $value;
        }
        if (is_float($value) && floor($value) == $value) {
            return (int) $value;
        }
        throw new \InvalidArgumentException('invalid_expression');
    }
}
