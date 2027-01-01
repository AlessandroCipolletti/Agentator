<?php

declare(strict_types=1);

namespace Agentator\Server\Workflow;

final class WorkflowValidator
{
    public const SCHEMA_VERSION = 1;
    public const MAX_JSON_BYTES = 48000;
    public const MAX_BLOCKS = 200;
    public const MAX_NESTING = 8;
    public const MAX_EXPR_DEPTH = 8;
    public const MAX_TEMPLATE = 16000;
    public const MAX_INPUTS = 32;
    public const MAX_NAME = 191;
    public const MAX_DESCRIPTION = 1000;
    public const MAX_LABEL = 191;
    public const MAX_ATTACHMENTS = 16;

    /** @var list<string> */
    public const BUILTINS = [
        'userPrompt',
        'userAttachments',
        'runId',
        'sessionId',
        'projectId',
        'primaryRoot',
        'startedAt',
        'defaultModel',
    ];

    /** @var list<string> */
    public const BLOCK_TYPES = ['prompt', 'discover_files', 'set_variable', 'for_each', 'if', 'approval'];

    /** @var list<string> */
    private const LOOP_FIELDS = ['iterationIndex', 'totalIterations', 'completedIterations', 'currentItem'];

    /** @var list<string> */
    private const REF_FIELDS = ['rootId', 'relativePath', 'basename', 'contentHash', 'size', 'numericIndex'];

    private static bool $publish = false;

    /** @var list<string> */
    private static array $modes = ['agent', 'plan'];

    /** @var list<string> */
    private static array $models = ['grok-4.7', 'grok-4.6', 'composer-2.5'];

    private static bool $speedExposed = true;

    private static bool $effortExposed = true;

    /** @var list<string> */
    private const FORBIDDEN_PROMPT_KEYS = [
        'credential',
        'credentialProfile',
        'projectId',
        'projectScope',
        'scope',
        'subagents',
        'fanOut',
        'combinePrompts',
        'newSession',
    ];

    /** @return array{schemaVersion: int, name: string, inputs: list<mixed>, blocks: list<mixed>} */
    public static function emptyDraft(string $name = 'Untitled workflow'): array
    {
        return [
            'schemaVersion' => self::SCHEMA_VERSION,
            'name' => $name,
            'inputs' => [],
            'blocks' => [],
        ];
    }

    /**
     * @param array<string, mixed>|null $catalogue
     * @return array{ok: bool, errors: list<array{path: string, code: string, message: string}>}
     */
    public static function validate(mixed $program, bool $publish = false, ?array $catalogue = null): array
    {
        self::applyCatalogue($publish, $catalogue);
        $errors = [];
        if (!is_array($program) || array_is_list($program)) {
            return ['ok' => false, 'errors' => [self::issue('', 'invalid', 'Workflow program must be an object')]];
        }
        $encoded = json_encode($program, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if (!is_string($encoded) || strlen($encoded) > self::MAX_JSON_BYTES) {
            $errors[] = self::issue('', 'oversize', 'Workflow JSON exceeds the size cap');
        }
        self::rejectUnknownKeys($program, ['schemaVersion', 'name', 'description', 'inputs', 'blocks'], '', $errors);
        if (($program['schemaVersion'] ?? null) !== self::SCHEMA_VERSION) {
            $errors[] = self::issue('schemaVersion', 'unknown_schema', 'Unknown workflow schemaVersion');
        }
        self::optionalText($program['name'] ?? null, self::MAX_NAME, 'name', $errors);
        self::optionalText($program['description'] ?? null, self::MAX_DESCRIPTION, 'description', $errors);
        $scope = self::builtinScope();
        if (!isset($program['inputs']) || !is_array($program['inputs']) || !array_is_list($program['inputs'])) {
            $errors[] = self::issue('inputs', 'invalid_input', 'Inputs must be an array');
        } else {
            self::checkInputs($program['inputs'], $scope, $errors);
        }
        $ids = [];
        $count = 0;
        self::walkBlocks($program['blocks'] ?? null, $scope, 'blocks', $errors, $ids, 1, $count);
        if ($publish && (!isset($program['blocks']) || !is_array($program['blocks']) || $program['blocks'] === [])) {
            $errors[] = self::issue('blocks', 'empty_publish', 'A published workflow needs at least one block');
        }
        return ['ok' => $errors === [], 'errors' => $errors];
    }

    /**
     * @param array<string, mixed>|null $catalogue
     */
    private static function applyCatalogue(bool $publish, ?array $catalogue): void
    {
        self::$publish = $publish;
        self::$modes = ['agent', 'plan'];
        self::$models = ['grok-4.7', 'grok-4.6', 'composer-2.5'];
        self::$speedExposed = true;
        self::$effortExposed = true;
        if ($catalogue === null) {
            return;
        }
        $modes = [];
        foreach (($catalogue['modes'] ?? []) as $item) {
            if (is_array($item) && isset($item['id']) && is_string($item['id'])) {
                $modes[] = $item['id'];
            } elseif (is_string($item)) {
                $modes[] = $item;
            }
        }
        $models = [];
        foreach (($catalogue['models'] ?? []) as $item) {
            if (is_array($item) && isset($item['id']) && is_string($item['id'])) {
                $models[] = $item['id'];
            } elseif (is_string($item)) {
                $models[] = $item;
            }
        }
        if ($modes !== []) {
            self::$modes = $modes;
        }
        if ($models !== []) {
            self::$models = $models;
        }
        self::$speedExposed = ($catalogue['speedExposed'] ?? false) === true;
        self::$effortExposed = ($catalogue['effortExposed'] ?? false) === true;
    }

    /**
     * @return list<array{path: string, code: string, message: string}>
     */
    public static function validateSampleInputs(mixed $program, mixed $sampleInputs): array
    {
        $errors = [];
        if ($sampleInputs === null) {
            return $errors;
        }
        // json_decode(..., true) turns {} into []. Empty list is accepted as an empty object.
        if (!is_array($sampleInputs) || (array_is_list($sampleInputs) && $sampleInputs !== [])) {
            return [self::issue('sampleInputs', 'invalid_input', 'Sample inputs must be an object')];
        }
        $declared = [];
        if (is_array($program) && isset($program['inputs']) && is_array($program['inputs'])) {
            foreach ($program['inputs'] as $input) {
                if (is_array($input) && isset($input['name'], $input['type']) && is_string($input['name']) && is_string($input['type'])) {
                    $declared[$input['name']] = $input['type'];
                }
            }
        }
        foreach ($sampleInputs as $name => $value) {
            if (!is_string($name) || !isset($declared[$name])) {
                $errors[] = self::issue('sampleInputs.' . (string) $name, 'unknown_input', 'Unknown input ' . (string) $name);
                continue;
            }
            if (!self::defaultMatchesType($declared[$name], $value)) {
                $errors[] = self::issue('sampleInputs.' . $name, 'invalid_input', 'Sample input ' . $name . ' does not match the declared type');
            }
        }
        return $errors;
    }

    public static function countBlocks(mixed $blocks): int
    {
        if (!is_array($blocks) || !array_is_list($blocks)) {
            return 0;
        }
        $count = 0;
        foreach ($blocks as $block) {
            $count++;
            if (!is_array($block) || array_is_list($block)) {
                continue;
            }
            if (($block['type'] ?? null) === 'for_each') {
                $count += self::countBlocks($block['blocks'] ?? null);
            }
            if (($block['type'] ?? null) === 'if') {
                $count += self::countBlocks($block['then'] ?? null);
                $count += self::countBlocks($block['else'] ?? null);
            }
        }
        return $count;
    }

    /**
     * @param array<string, mixed> $samples
     * @param array{prompts: int, estimate: bool} $totals
     * @return list<array<string, mixed>>
     */
    private static function previewBlocks(mixed $blocks, string $at, array $samples, array &$totals): array
    {
        if (!is_array($blocks) || !array_is_list($blocks)) {
            return [];
        }
        $steps = [];
        foreach ($blocks as $index => $block) {
            if (!is_array($block) || array_is_list($block)) {
                continue;
            }
            $path = $at . '[' . $index . ']';
            $id = isset($block['id']) && is_string($block['id']) ? $block['id'] : '';
            $type = isset($block['type']) && is_string($block['type']) ? $block['type'] : '';
            $label = isset($block['label']) && is_string($block['label']) && $block['label'] !== '' ? $block['label'] : ($id !== '' ? $id : $path);
            $step = [
                'path' => $path,
                'id' => $id,
                'type' => $type,
                'label' => $label,
            ];
            if ($type === 'prompt') {
                $totals['prompts']++;
            }
            if ($type === 'for_each') {
                $length = self::sampleLength($block['items'] ?? null, $samples);
                $step['iterations'] = $length;
                $step['estimate'] = $length === null;
                if ($length === null) {
                    $totals['estimate'] = true;
                    $step['note'] = 'Loop length is unknown. Totals that include this loop are estimates.';
                } else {
                    $step['note'] = 'Loop length from sample input: ' . $length . '.';
                    $totals['prompts'] += max(0, $length - 1) * self::countPrompts($block['blocks'] ?? null);
                }
                $step['children'] = self::previewBlocks($block['blocks'] ?? null, $path . '.blocks', $samples, $totals);
            }
            if ($type === 'if') {
                $children = [];
                foreach (self::previewBlocks($block['then'] ?? null, $path . '.then', $samples, $totals) as $child) {
                    if (!isset($child['note'])) {
                        $child['note'] = 'then';
                    }
                    $children[] = $child;
                }
                foreach (self::previewBlocks($block['else'] ?? null, $path . '.else', $samples, $totals) as $child) {
                    if (!isset($child['note'])) {
                        $child['note'] = 'else';
                    }
                    $children[] = $child;
                }
                $step['children'] = $children;
            }
            $steps[] = $step;
        }
        return $steps;
    }

    /** @param array<string, mixed> $samples */
    private static function sampleLength(mixed $items, array $samples): ?int
    {
        if (!self::isVarPath($items) || !is_string($items['var'])) {
            return null;
        }
        $root = explode('.', $items['var'])[0] ?? $items['var'];
        if ($items['var'] !== $root || !array_key_exists($root, $samples) || !is_array($samples[$root]) || !array_is_list($samples[$root])) {
            return null;
        }
        return count($samples[$root]);
    }

    private static function countPrompts(mixed $blocks): int
    {
        if (!is_array($blocks) || !array_is_list($blocks)) {
            return 0;
        }
        $count = 0;
        foreach ($blocks as $block) {
            if (!is_array($block) || array_is_list($block)) {
                continue;
            }
            if (($block['type'] ?? null) === 'prompt') {
                $count++;
            }
            if (($block['type'] ?? null) === 'for_each') {
                $count += self::countPrompts($block['blocks'] ?? null);
            }
            if (($block['type'] ?? null) === 'if') {
                $count += self::countPrompts($block['then'] ?? null);
                $count += self::countPrompts($block['else'] ?? null);
            }
        }
        return $count;
    }

    /**
     * @return array<string, mixed>
     */
    public static function preview(mixed $program, mixed $sampleInputs = null, mixed $sampleResults = null): array
    {
        $samples = [];
        if (is_array($sampleInputs) && (!array_is_list($sampleInputs) || $sampleInputs === [])) {
            $samples = $sampleInputs;
        }
        if (is_array($sampleResults) && (!array_is_list($sampleResults) || $sampleResults === [])) {
            $samples = array_merge($samples, $sampleResults);
        }
        $totals = ['prompts' => 0, 'estimate' => false];
        $steps = is_array($program) && !array_is_list($program) ? self::previewBlocks($program['blocks'] ?? null, 'blocks', $samples, $totals) : [];
        return [
            'name' => is_array($program) && isset($program['name']) && is_string($program['name']) ? $program['name'] : '',
            'schemaVersion' => is_array($program) && isset($program['schemaVersion']) && is_int($program['schemaVersion']) ? $program['schemaVersion'] : 0,
            'blockCount' => is_array($program) ? self::countBlocks($program['blocks'] ?? null) : 0,
            'steps' => $steps,
            'promptCount' => $totals['estimate'] ? null : $totals['prompts'],
            'estimate' => $totals['estimate'],
            'estimateLabel' => $totals['estimate'] ? 'Dynamic totals are estimates until loop lengths are known.' : null,
            'createdRun' => false,
        ];
    }

    /** @return array{path: string, code: string, message: string} */
    private static function issue(string $path, string $code, string $message): array
    {
        return ['path' => $path, 'code' => $code, 'message' => $message];
    }

    private static function isIdent(mixed $value): bool
    {
        return is_string($value) && preg_match('/^[A-Za-z][A-Za-z0-9_]{0,63}$/', $value) === 1;
    }

    private static function isPath(string $path): bool
    {
        return preg_match('/^[A-Za-z][A-Za-z0-9_]{0,63}(?:\.[A-Za-z][A-Za-z0-9_]{0,63}){0,7}$/', $path) === 1;
    }

    /** @return array<string, string> */
    private static function builtinScope(): array
    {
        return [
            'userPrompt' => 'string',
            'userAttachments' => 'refArray',
            'runId' => 'string',
            'sessionId' => 'string',
            'projectId' => 'string',
            'primaryRoot' => 'string',
            'startedAt' => 'string',
            'defaultModel' => 'string',
        ];
    }

    private static function inputKind(mixed $type): string
    {
        return in_array($type, ['string', 'bool', 'number', 'array', 'object'], true) ? (string) $type : 'unknown';
    }

    /** @param array<string, string> $scope */
    private static function inferLiteralKind(mixed $value): string
    {
        if (is_string($value)) {
            return 'string';
        }
        if (is_bool($value)) {
            return 'bool';
        }
        if (is_int($value) || is_float($value)) {
            return 'number';
        }
        if (is_array($value) && array_is_list($value)) {
            return 'array';
        }
        if (is_array($value)) {
            return 'object';
        }
        return 'unknown';
    }

    /** @param array<string, string> $scope */
    private static function inferExprKind(mixed $value, array $scope): string
    {
        if (!is_array($value) || array_is_list($value)) {
            return 'unknown';
        }
        if (array_key_exists('literal', $value) && array_keys($value) === ['literal']) {
            return self::inferLiteralKind($value['literal']);
        }
        if (array_key_exists('var', $value) && array_keys($value) === ['var'] && is_string($value['var'])) {
            $parts = explode('.', $value['var']);
            $kind = $scope[$parts[0]] ?? 'unknown';
            if (count($parts) === 1) {
                return $kind;
            }
            if ($kind === 'ref' && (($parts[1] ?? '') === 'size' || ($parts[1] ?? '') === 'numericIndex')) {
                return 'number';
            }
            return $kind === 'ref' ? 'string' : 'unknown';
        }
        $op = isset($value['op']) && is_string($value['op']) ? $value['op'] : '';
        if (in_array($op, ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'present'], true)) {
            return 'bool';
        }
        if (in_array($op, ['add', 'sub', 'mul', 'div', 'mod', 'length'], true)) {
            return 'number';
        }
        if ($op === 'slice' || $op === 'lastN') {
            return self::inferExprKind($value['array'] ?? null, $scope) === 'refArray' ? 'refArray' : 'array';
        }
        return 'unknown';
    }

    /** @param array<string, string> $scope */
    private static function isBooleanExpr(mixed $value, array $scope): bool
    {
        if (!is_array($value) || array_is_list($value)) {
            return false;
        }
        if (array_key_exists('literal', $value) && array_keys($value) === ['literal']) {
            return is_bool($value['literal']);
        }
        if (array_key_exists('var', $value) && array_keys($value) === ['var'] && is_string($value['var'])) {
            $kind = self::inferExprKind($value, $scope);
            return $kind === 'bool' || $kind === 'unknown';
        }
        $op = isset($value['op']) && is_string($value['op']) ? $value['op'] : '';
        return in_array($op, ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'present'], true);
    }

    private static function isArrayKind(string $kind): bool
    {
        return $kind === 'array' || $kind === 'refArray' || $kind === 'unknown';
    }

    /** @param array<string, string> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkPath(string $path, array $scope, string $at, array &$errors): void
    {
        if (!self::isPath($path)) {
            $errors[] = self::issue($at, 'invalid_path', 'Variable path is invalid');
            return;
        }
        $parts = explode('.', $path);
        $root = $parts[0];
        if (!isset($scope[$root])) {
            $errors[] = self::issue($at, 'unknown_variable', 'Unknown variable ' . $root);
            return;
        }
        if (count($parts) === 1) {
            return;
        }
        $kind = $scope[$root];
        if ($kind === 'ref') {
            if (count($parts) !== 2 || !in_array($parts[1], self::REF_FIELDS, true)) {
                $errors[] = self::issue($at, 'invalid_path', 'Unknown path ' . $path);
            }
            return;
        }
        if ($kind === 'object' || $kind === 'unknown') {
            return;
        }
        $errors[] = self::issue($at, 'invalid_path', 'Path ' . $path . ' does not resolve on ' . $kind);
    }

    /** @param array<string, string> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkTemplate(mixed $template, array $scope, string $at, array &$errors): void
    {
        if (!is_string($template) || trim($template) === '') {
            $errors[] = self::issue($at, 'invalid_template', 'Template is required');
            return;
        }
        if (mb_strlen($template) > self::MAX_TEMPLATE) {
            $errors[] = self::issue($at, 'oversize', 'Template exceeds the length cap');
            return;
        }
        $leftover = preg_replace('/\{\{\s*[A-Za-z][A-Za-z0-9_.]*\s*\}\}/', '', $template) ?? $template;
        if (str_contains($leftover, '{{') || str_contains($leftover, '}}')) {
            $errors[] = self::issue($at, 'invalid_template', 'Template interpolation is malformed');
        }
        if (preg_match_all('/\{\{\s*([A-Za-z][A-Za-z0-9_.]*)\s*\}\}/', $template, $matches) > 0) {
            foreach ($matches[1] as $path) {
                self::checkPath((string) $path, $scope, $at, $errors);
            }
        }
    }

    /** @param array<string, string> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkOptionalPathTemplate(mixed $value, array $scope, string $at, array &$errors): void
    {
        if (!is_string($value) || !str_contains($value, '{{')) {
            return;
        }
        self::checkTemplate($value, $scope, $at, $errors);
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkLiteral(mixed $value, string $at, array &$errors, int $depth): void
    {
        if ($depth > 4) {
            $errors[] = self::issue($at, 'oversize', 'Literal nesting exceeds the cap');
            return;
        }
        if ($value === null || is_bool($value)) {
            return;
        }
        if (is_int($value) || is_float($value)) {
            if (!is_finite((float) $value) || abs((float) $value) > 1000000000000) {
                $errors[] = self::issue($at, 'invalid_literal', 'Number is out of bounds');
            }
            return;
        }
        if (is_string($value)) {
            if (strlen($value) > 4000) {
                $errors[] = self::issue($at, 'oversize', 'String literal exceeds the cap');
            }
            return;
        }
        if (is_array($value) && array_is_list($value)) {
            if (count($value) > 100) {
                $errors[] = self::issue($at, 'oversize', 'Array literal exceeds the cap');
            }
            foreach ($value as $index => $item) {
                self::checkLiteral($item, $at . '[' . $index . ']', $errors, $depth + 1);
            }
            return;
        }
        if (is_array($value)) {
            if (count($value) > 32) {
                $errors[] = self::issue($at, 'oversize', 'Object literal exceeds the cap');
            }
            foreach ($value as $key => $item) {
                if (!self::isIdent((string) $key)) {
                    $errors[] = self::issue($at . '.' . $key, 'invalid_literal', 'Object key is invalid');
                }
                self::checkLiteral($item, $at . '.' . $key, $errors, $depth + 1);
            }
            return;
        }
        $errors[] = self::issue($at, 'invalid_literal', 'Literal type is not allowed');
    }

    /** @param array<string, string> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkExpr(mixed $value, array $scope, string $at, array &$errors, int $depth): void
    {
        if ($depth > self::MAX_EXPR_DEPTH) {
            $errors[] = self::issue($at, 'oversize', 'Expression nesting exceeds the cap');
            return;
        }
        if (!is_array($value) || array_is_list($value)) {
            $errors[] = self::issue($at, 'invalid_expression', 'Expression must be an object');
            return;
        }
        $keys = array_keys($value);
        if (array_key_exists('literal', $value) && $keys === ['literal']) {
            self::checkLiteral($value['literal'], $at, $errors, 1);
            return;
        }
        if (array_key_exists('var', $value) && $keys === ['var']) {
            if (!is_string($value['var'])) {
                $errors[] = self::issue($at, 'invalid_path', 'Variable path is invalid');
                return;
            }
            self::checkPath($value['var'], $scope, $at, $errors);
            return;
        }
        if (!isset($value['op']) || !is_string($value['op'])) {
            $errors[] = self::issue($at, 'invalid_expression', 'Expression operator is required');
            return;
        }
        $op = $value['op'];
        if (in_array($op, ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'add', 'sub', 'mul', 'div', 'mod'], true)) {
            self::rejectUnknownKeys($value, ['op', 'left', 'right'], $at, $errors);
            self::checkExpr($value['left'] ?? null, $scope, $at . '.left', $errors, $depth + 1);
            self::checkExpr($value['right'] ?? null, $scope, $at . '.right', $errors, $depth + 1);
            $right = $value['right'] ?? null;
            if (($op === 'div' || $op === 'mod') && is_array($right) && array_key_exists('literal', $right) && $right['literal'] === 0) {
                $errors[] = self::issue($at . '.right', 'division_by_zero', 'Division or modulo by zero is not allowed');
            }
            return;
        }
        if ($op === 'and' || $op === 'or') {
            self::rejectUnknownKeys($value, ['op', 'args'], $at, $errors);
            if (!isset($value['args']) || !is_array($value['args']) || !array_is_list($value['args']) || count($value['args']) < 1 || count($value['args']) > 16) {
                $errors[] = self::issue($at, 'invalid_expression', 'Boolean args must contain 1 to 16 expressions');
                return;
            }
            foreach ($value['args'] as $index => $item) {
                self::checkExpr($item, $scope, $at . '.args[' . $index . ']', $errors, $depth + 1);
            }
            return;
        }
        if ($op === 'not') {
            self::rejectUnknownKeys($value, ['op', 'arg'], $at, $errors);
            self::checkExpr($value['arg'] ?? null, $scope, $at . '.arg', $errors, $depth + 1);
            return;
        }
        if ($op === 'length' || $op === 'present') {
            self::rejectUnknownKeys($value, ['op', 'value'], $at, $errors);
            self::checkExpr($value['value'] ?? null, $scope, $at . '.value', $errors, $depth + 1);
            return;
        }
        if ($op === 'slice') {
            self::rejectUnknownKeys($value, ['op', 'array', 'start', 'end'], $at, $errors);
            self::checkExpr($value['array'] ?? null, $scope, $at . '.array', $errors, $depth + 1);
            self::checkExpr($value['start'] ?? null, $scope, $at . '.start', $errors, $depth + 1);
            if (array_key_exists('end', $value)) {
                self::checkExpr($value['end'], $scope, $at . '.end', $errors, $depth + 1);
            }
            return;
        }
        if ($op === 'lastN') {
            self::rejectUnknownKeys($value, ['op', 'array', 'n'], $at, $errors);
            self::checkExpr($value['array'] ?? null, $scope, $at . '.array', $errors, $depth + 1);
            self::checkExpr($value['n'] ?? null, $scope, $at . '.n', $errors, $depth + 1);
            return;
        }
        $errors[] = self::issue($at, 'invalid_expression', 'Unknown operator ' . $op);
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function requireIdent(mixed $value, string $at, array &$errors, string $label): ?string
    {
        if (!self::isIdent($value)) {
            $errors[] = self::issue($at, 'invalid_id', $label . ' is invalid');
            return null;
        }
        return (string) $value;
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function optionalText(mixed $value, int $max, string $at, array &$errors): void
    {
        if ($value === null) {
            return;
        }
        if (!is_string($value) || mb_strlen($value) > $max) {
            $errors[] = self::issue($at, 'invalid', 'Text field is invalid');
        }
    }

    /**
     * @param array<string, mixed> $value
     * @param list<string> $allowed
     * @param list<array{path: string, code: string, message: string}> $errors
     */
    private static function rejectUnknownKeys(array $value, array $allowed, string $at, array &$errors): void
    {
        foreach (array_keys($value) as $key) {
            if (!in_array((string) $key, $allowed, true)) {
                $path = $at === '' ? (string) $key : $at . '.' . $key;
                $errors[] = self::issue($path, 'unknown_field', 'Unknown field ' . $key);
            }
        }
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function optionalBool(mixed $value, string $at, array &$errors): void
    {
        if (!is_bool($value)) {
            $errors[] = self::issue($at, 'invalid', 'Flag must be boolean');
        }
    }

    private static function defaultMatchesType(mixed $type, mixed $value): bool
    {
        return match ($type) {
            'string' => is_string($value),
            'bool' => is_bool($value),
            'number' => is_int($value) || is_float($value),
            'array' => is_array($value) && array_is_list($value),
            // json_decode(..., true) turns {} into []. Empty list is accepted as an empty object default.
            'object' => is_array($value) && (!array_is_list($value) || $value === []),
            default => false,
        };
    }

    /** @return list<string> */
    private static function allowedBlockKeys(string $type): array
    {
        return match ($type) {
            'prompt' => [
                'id', 'type', 'label', 'description', 'template', 'nativeMode', 'model', 'speed', 'effort',
                'attachments', 'includeUserAttachments', 'saveResultAs', 'resultType', 'expectedArtifacts',
                'acceptanceRequired', 'timeoutMs', 'retryPolicy', 'waitForUser', 'requirePlanReview',
                'requireApprovalBeforeNext', 'autoProgress', 'planDirectory', 'attachmentChangePolicy',
            ],
            'discover_files' => [
                'id', 'type', 'label', 'description', 'root', 'glob', 'sort', 'saveAs', 'minItems', 'maxItems',
                'requireContiguousIndex', 'exclude', 'runDirectory', 'masterBasename',
            ],
            'set_variable' => ['id', 'type', 'label', 'description', 'name', 'value'],
            'for_each' => ['id', 'type', 'label', 'description', 'items', 'itemVar', 'blocks', 'maxItems', 'exportVars'],
            'if' => ['id', 'type', 'label', 'description', 'condition', 'then', 'else'],
            'approval' => ['id', 'type', 'label', 'description', 'template', 'saveAs', 'decisions'],
            default => ['id', 'type', 'label', 'description'],
        };
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkModeOrInherit(mixed $value, string $at, array &$errors): void
    {
        if ($value === 'inherit') {
            return;
        }
        if (!is_string($value) || preg_match('/^[a-z][a-z0-9_-]{0,63}$/', $value) !== 1 || preg_match('/^[0-9a-f-]{36}$/i', $value) === 1) {
            $errors[] = self::issue($at, 'invalid_mode', 'Native mode id is invalid');
            return;
        }
        if (!in_array($value, self::$modes, true)) {
            $errors[] = self::issue($at, 'unsupported_mode', 'Native mode is not currently advertised');
        }
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkModelOrInherit(mixed $value, string $at, array &$errors): void
    {
        if ($value === 'inherit') {
            return;
        }
        if (!is_string($value) || $value === '' || strlen($value) > 64 || preg_match('/^[0-9a-f-]{36}$/i', $value) === 1) {
            $errors[] = self::issue($at, 'invalid_mode', 'Model id is invalid');
            return;
        }
        if (!in_array($value, self::$models, true)) {
            $errors[] = self::issue($at, 'unsupported_model', 'Model override is not in the verified catalogue');
        }
    }

    /** @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkSpeedOrEffort(mixed $value, string $at, array &$errors, bool $exposed, string $label): void
    {
        if ($value === 'inherit') {
            return;
        }
        if (!$exposed) {
            $errors[] = self::issue($at, 'unsupported_capability', $label . ' override is not exposed by the installed runtime');
            return;
        }
        if (!is_string($value) || preg_match('/^[a-z][a-z0-9_-]{0,63}$/', $value) !== 1) {
            $errors[] = self::issue($at, 'invalid', $label . ' is invalid');
        }
    }

    private static function isVarPath(mixed $value): bool
    {
        return is_array($value) && !array_is_list($value) && array_keys($value) === ['var'] && is_string($value['var']);
    }

    /**
     * @param array<string, string> $scope
     * @param list<array{path: string, code: string, message: string}> $errors
     */
    private static function checkAttachment(mixed $value, array $scope, string $at, array &$errors): void
    {
        self::checkExpr($value, $scope, $at, $errors, 1);
        if (!is_array($value) || array_is_list($value) || !array_key_exists('literal', $value)) {
            return;
        }
        $errors[] = self::issue($at, 'invalid_attachment', 'Attachment must be a variable path or expression, not a raw path');
        $literal = $value['literal'];
        if (is_string($literal) && (str_contains($literal, '..') || str_starts_with($literal, '/') || str_contains($literal, '\\') || preg_match('/^[A-Za-z]:[\\\\\\/]/', $literal) === 1)) {
            $errors[] = self::issue($at, 'invalid_attachment', 'Attachment path escapes the workspace');
        }
    }

    /** @param array<string, string> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function assignName(?string $name, array &$scope, string $at, array &$errors, string $kind = 'unknown'): void
    {
        if ($name === null) {
            return;
        }
        if (in_array($name, self::BUILTINS, true)) {
            $errors[] = self::issue($at, 'readonly_builtin', 'Built-in ' . $name . ' is read-only');
            return;
        }
        $scope[$name] = $kind;
    }

    /**
     * @param array<string, string> $scope
     * @param list<array{path: string, code: string, message: string}> $errors
     * @param array<string, true> $ids
     */
    private static function walkBlocks(mixed $blocks, array &$scope, string $at, array &$errors, array &$ids, int $depth, int &$count): void
    {
        if (!is_array($blocks) || !array_is_list($blocks)) {
            $errors[] = self::issue($at, 'invalid', 'Blocks must be an array');
            return;
        }
        if ($depth > self::MAX_NESTING) {
            $errors[] = self::issue($at, 'oversize', 'Block nesting exceeds the cap');
            return;
        }
        foreach ($blocks as $index => $block) {
            $path = $at . '[' . $index . ']';
            $count++;
            if ($count > self::MAX_BLOCKS) {
                $errors[] = self::issue($path, 'oversize', 'Block count exceeds the cap');
                return;
            }
            if (!is_array($block) || array_is_list($block)) {
                $errors[] = self::issue($path, 'invalid', 'Block must be an object');
                continue;
            }
            $id = self::requireIdent($block['id'] ?? null, $path . '.id', $errors, 'Block id');
            if ($id !== null) {
                if (isset($ids[$id])) {
                    $errors[] = self::issue($path . '.id', 'duplicate_id', 'Duplicate block id ' . $id);
                }
                $ids[$id] = true;
            }
            self::optionalText($block['label'] ?? null, self::MAX_LABEL, $path . '.label', $errors);
            self::optionalText($block['description'] ?? null, self::MAX_DESCRIPTION, $path . '.description', $errors);
            $type = $block['type'] ?? null;
            if (!is_string($type) || !in_array($type, self::BLOCK_TYPES, true)) {
                $errors[] = self::issue($path . '.type', 'unknown_block', 'Unknown block type');
                continue;
            }
            self::rejectUnknownKeys($block, self::allowedBlockKeys($type), $path, $errors);
            if ($type === 'prompt') {
                foreach (self::FORBIDDEN_PROMPT_KEYS as $key) {
                    if (array_key_exists($key, $block)) {
                        $errors[] = self::issue($path . '.' . $key, 'forbidden_field', 'Prompt blocks cannot change credential or project scope');
                    }
                }
                if (!isset($block['label']) || !is_string($block['label']) || trim($block['label']) === '') {
                    $errors[] = self::issue($path . '.label', 'invalid', 'Prompt label is required');
                }
                self::checkTemplate($block['template'] ?? null, $scope, $path . '.template', $errors);
                if (array_key_exists('nativeMode', $block)) {
                    self::checkModeOrInherit($block['nativeMode'], $path . '.nativeMode', $errors);
                }
                if (array_key_exists('model', $block)) {
                    self::checkModelOrInherit($block['model'], $path . '.model', $errors);
                }
                if (array_key_exists('speed', $block)) {
                    self::checkSpeedOrEffort($block['speed'], $path . '.speed', $errors, self::$speedExposed, 'Speed');
                }
                if (array_key_exists('effort', $block)) {
                    self::checkSpeedOrEffort($block['effort'], $path . '.effort', $errors, self::$effortExposed, 'Effort');
                }
                if (array_key_exists('attachments', $block)) {
                    $attachments = is_array($block['attachments']) && array_is_list($block['attachments'])
                        ? $block['attachments']
                        : [$block['attachments']];
                    if (count($attachments) > self::MAX_ATTACHMENTS) {
                        $errors[] = self::issue($path . '.attachments', 'invalid', 'Attachments must be a bounded array');
                    } else {
                        foreach ($attachments as $attachIndex => $item) {
                            self::checkAttachment($item, $scope, $path . '.attachments[' . $attachIndex . ']', $errors);
                        }
                    }
                }
                foreach (['includeUserAttachments', 'acceptanceRequired', 'waitForUser', 'requirePlanReview', 'requireApprovalBeforeNext', 'autoProgress'] as $flag) {
                    if (array_key_exists($flag, $block)) {
                        self::optionalBool($block[$flag], $path . '.' . $flag, $errors);
                    }
                }
                if (array_key_exists('planDirectory', $block) && (!is_string($block['planDirectory']) || $block['planDirectory'] === '' || strlen($block['planDirectory']) > 191 || str_contains($block['planDirectory'], '..') || str_starts_with($block['planDirectory'], '/') || str_contains($block['planDirectory'], '\\'))) {
                    $errors[] = self::issue($path . '.planDirectory', 'invalid', 'Plan directory is invalid');
                } elseif (array_key_exists('planDirectory', $block)) {
                    self::checkOptionalPathTemplate($block['planDirectory'], $scope, $path . '.planDirectory', $errors);
                }
                if (array_key_exists('attachmentChangePolicy', $block) && !in_array($block['attachmentChangePolicy'], ['fail', 'ask', 'reread'], true)) {
                    $errors[] = self::issue($path . '.attachmentChangePolicy', 'invalid', 'Attachment change policy must be fail, ask, or reread');
                }
                if (array_key_exists('expectedArtifacts', $block)) {
                    if (!is_array($block['expectedArtifacts']) || !array_is_list($block['expectedArtifacts']) || count($block['expectedArtifacts']) > 16) {
                        $errors[] = self::issue($path . '.expectedArtifacts', 'invalid', 'Expected artifacts must be a bounded array');
                    } else {
                        foreach ($block['expectedArtifacts'] as $artifactIndex => $item) {
                            if (!is_string($item) || $item === '' || mb_strlen($item) > 256) {
                                $errors[] = self::issue($path . '.expectedArtifacts[' . $artifactIndex . ']', 'invalid', 'Expected artifact is invalid');
                            }
                        }
                    }
                }
                if (array_key_exists('timeoutMs', $block) && (!is_int($block['timeoutMs']) || $block['timeoutMs'] < 0 || $block['timeoutMs'] > 86400000)) {
                    $errors[] = self::issue($path . '.timeoutMs', 'invalid', 'Timeout is invalid');
                }
                if (array_key_exists('retryPolicy', $block)) {
                    if (!is_array($block['retryPolicy']) || array_is_list($block['retryPolicy'])) {
                        $errors[] = self::issue($path . '.retryPolicy', 'invalid', 'Retry policy must be an object');
                    } else {
                        self::rejectUnknownKeys($block['retryPolicy'], ['maxAttempts', 'retryOn'], $path . '.retryPolicy', $errors);
                        if (array_key_exists('maxAttempts', $block['retryPolicy']) && (!is_int($block['retryPolicy']['maxAttempts']) || $block['retryPolicy']['maxAttempts'] < 0 || $block['retryPolicy']['maxAttempts'] > 5)) {
                            $errors[] = self::issue($path . '.retryPolicy.maxAttempts', 'invalid', 'Retry attempts are invalid');
                        }
                        if (array_key_exists('retryOn', $block['retryPolicy'])) {
                            $retryOn = $block['retryPolicy']['retryOn'];
                            if (!is_array($retryOn) || !array_is_list($retryOn) || count($retryOn) < 1 || count($retryOn) > 8) {
                                $errors[] = self::issue($path . '.retryPolicy.retryOn', 'invalid', 'Retry reasons are invalid');
                            } else {
                                foreach ($retryOn as $reasonIndex => $reason) {
                                    if (!is_string($reason) || preg_match('/^[a-z][a-z0-9_]{0,63}$/', $reason) !== 1) {
                                        $errors[] = self::issue($path . '.retryPolicy.retryOn[' . $reasonIndex . ']', 'invalid', 'Retry reason is invalid');
                                    }
                                }
                            }
                        }
                    }
                }
                if (array_key_exists('saveResultAs', $block)) {
                    self::assignName(
                        self::requireIdent($block['saveResultAs'], $path . '.saveResultAs', $errors, 'Result variable'),
                        $scope,
                        $path . '.saveResultAs',
                        $errors,
                        (($block['resultType'] ?? 'text') === 'json') ? 'unknown' : 'string',
                    );
                }
                if (isset($block['resultType']) && $block['resultType'] !== 'text' && $block['resultType'] !== 'json') {
                    $errors[] = self::issue($path . '.resultType', 'invalid', 'Result type must be text or json');
                }
                continue;
            }
            if ($type === 'discover_files') {
                $root = $block['root'] ?? null;
                if ($root !== 'primary' && !self::isIdent($root)) {
                    $errors[] = self::issue($path . '.root', 'invalid', 'Discovery root is invalid');
                }
                $glob = $block['glob'] ?? null;
                if (!is_string($glob) || $glob === '' || strlen($glob) > 256 || str_contains($glob, '..') || str_starts_with($glob, '/')) {
                    $errors[] = self::issue($path . '.glob', 'invalid', 'Discovery glob is invalid');
                } else {
                    self::checkOptionalPathTemplate($glob, $scope, $path . '.glob', $errors);
                }
                if (isset($block['sort']) && !in_array($block['sort'], ['natural', 'name', 'numeric'], true)) {
                    $errors[] = self::issue($path . '.sort', 'invalid', 'Discovery sort is invalid');
                }
                if (is_string($glob) && in_array(trim($glob), ['*', '**', '**/*', '*.*'], true)) {
                    $errors[] = self::issue($path . '.glob', 'unbounded_glob', 'Discovery glob is unbounded');
                }
                if (array_key_exists('exclude', $block)) {
                    if (!is_array($block['exclude']) || !array_is_list($block['exclude']) || count($block['exclude']) > 32) {
                        $errors[] = self::issue($path . '.exclude', 'invalid', 'Exclude patterns must be a bounded array');
                    } else {
                        foreach ($block['exclude'] as $excludeIndex => $item) {
                            if (!is_string($item) || $item === '' || strlen($item) > 128 || str_contains($item, '..') || str_starts_with($item, '/')) {
                                $errors[] = self::issue($path . '.exclude[' . $excludeIndex . ']', 'invalid', 'Exclude pattern is invalid');
                            }
                        }
                    }
                }
                if (array_key_exists('runDirectory', $block) && (!is_string($block['runDirectory']) || $block['runDirectory'] === '' || strlen($block['runDirectory']) > 191 || str_contains($block['runDirectory'], '..') || str_starts_with($block['runDirectory'], '/') || str_contains($block['runDirectory'], '\\'))) {
                    $errors[] = self::issue($path . '.runDirectory', 'invalid', 'Run directory is invalid');
                } elseif (array_key_exists('runDirectory', $block)) {
                    self::checkOptionalPathTemplate($block['runDirectory'], $scope, $path . '.runDirectory', $errors);
                }
                if (array_key_exists('masterBasename', $block) && (!is_string($block['masterBasename']) || $block['masterBasename'] === '' || strlen($block['masterBasename']) > 191 || str_contains($block['masterBasename'], '/') || str_contains($block['masterBasename'], '..'))) {
                    $errors[] = self::issue($path . '.masterBasename', 'invalid', 'Master plan basename is invalid');
                } elseif (array_key_exists('masterBasename', $block)) {
                    self::checkOptionalPathTemplate($block['masterBasename'], $scope, $path . '.masterBasename', $errors);
                }
                self::assignName(self::requireIdent($block['saveAs'] ?? null, $path . '.saveAs', $errors, 'Discovery variable'), $scope, $path . '.saveAs', $errors, 'refArray');
                foreach (['minItems', 'maxItems'] as $bound) {
                    if (array_key_exists($bound, $block) && (!is_int($block[$bound]) || $block[$bound] < 0)) {
                        $errors[] = self::issue($path . '.' . $bound, 'invalid', 'Item bound is invalid');
                    }
                }
                if (isset($block['minItems'], $block['maxItems']) && is_int($block['minItems']) && is_int($block['maxItems']) && $block['minItems'] > $block['maxItems']) {
                    $errors[] = self::issue($path . '.maxItems', 'invalid', 'maxItems cannot be smaller than minItems');
                }
                if (array_key_exists('requireContiguousIndex', $block)) {
                    self::optionalBool($block['requireContiguousIndex'], $path . '.requireContiguousIndex', $errors);
                }
                continue;
            }
            if ($type === 'set_variable') {
                $name = self::requireIdent($block['name'] ?? null, $path . '.name', $errors, 'Variable name');
                if ($name !== null && in_array($name, self::BUILTINS, true)) {
                    $errors[] = self::issue($path . '.name', 'readonly_builtin', 'Built-in ' . $name . ' is read-only');
                } else {
                    self::assignName($name, $scope, $path . '.name', $errors, self::inferExprKind($block['value'] ?? null, $scope));
                }
                self::checkExpr($block['value'] ?? null, $scope, $path . '.value', $errors, 1);
                continue;
            }
            if ($type === 'for_each') {
                if (!self::isVarPath($block['items'] ?? null)) {
                    $errors[] = self::issue($path . '.items', 'invalid_path', 'for_each items must be a variable path');
                }
                self::checkExpr($block['items'] ?? null, $scope, $path . '.items', $errors, 1);
                $itemsKind = self::inferExprKind($block['items'] ?? null, $scope);
                if (self::isVarPath($block['items'] ?? null) && !self::isArrayKind($itemsKind)) {
                    $errors[] = self::issue($path . '.items', 'invalid_path', 'for_each items must resolve to an array');
                }
                $itemKind = $itemsKind === 'refArray' ? 'ref' : 'unknown';
                $itemVar = self::requireIdent($block['itemVar'] ?? null, $path . '.itemVar', $errors, 'Loop item variable');
                $child = $scope;
                if ($itemVar !== null) {
                    if (in_array($itemVar, self::BUILTINS, true)) {
                        $errors[] = self::issue($path . '.itemVar', 'readonly_builtin', 'Built-in ' . $itemVar . ' is read-only');
                    } else {
                        $child[$itemVar] = $itemKind;
                    }
                }
                $child['iterationIndex'] = 'number';
                $child['totalIterations'] = 'number';
                $child['completedIterations'] = 'number';
                $child['currentItem'] = $itemKind;
                if (array_key_exists('maxItems', $block) && (!is_int($block['maxItems']) || $block['maxItems'] < 1 || $block['maxItems'] > 200)) {
                    $errors[] = self::issue($path . '.maxItems', 'invalid', 'Loop maxItems is invalid');
                }
                if (self::$publish && (!isset($block['blocks']) || !is_array($block['blocks']) || $block['blocks'] === [])) {
                    $errors[] = self::issue($path . '.blocks', 'empty_branch', 'for_each must contain child blocks');
                }
                self::walkBlocks($block['blocks'] ?? null, $child, $path . '.blocks', $errors, $ids, $depth + 1, $count);
                if (array_key_exists('exportVars', $block)) {
                    if (!is_array($block['exportVars']) || !array_is_list($block['exportVars']) || count($block['exportVars']) > 32) {
                        $errors[] = self::issue($path . '.exportVars', 'invalid', 'Loop export variables are invalid');
                    } else {
                        foreach ($block['exportVars'] as $exportIndex => $name) {
                            $ident = self::requireIdent($name, $path . '.exportVars[' . $exportIndex . ']', $errors, 'Export variable');
                            if ($ident !== null && !isset($child[$ident])) {
                                $errors[] = self::issue($path . '.exportVars[' . $exportIndex . ']', 'unknown_variable', 'Unknown variable ' . $ident);
                            }
                            if ($ident !== null) {
                                $scope[$ident] = $child[$ident] ?? 'unknown';
                            }
                        }
                    }
                }
                continue;
            }
            if ($type === 'if') {
                self::checkExpr($block['condition'] ?? null, $scope, $path . '.condition', $errors, 1);
                if (array_key_exists('condition', $block) && !self::isBooleanExpr($block['condition'], $scope)) {
                    $errors[] = self::issue($path . '.condition', 'invalid_expression', 'if condition must be a boolean expression');
                }
                $thenBlocks = isset($block['then']) && is_array($block['then']) && array_is_list($block['then']) ? $block['then'] : [];
                $elseBlocks = isset($block['else']) && is_array($block['else']) && array_is_list($block['else']) ? $block['else'] : [];
                if (self::$publish && $thenBlocks === [] && $elseBlocks === []) {
                    $errors[] = self::issue($path, 'impossible_branch', 'if must contain a then or else block');
                }
                $condition = $block['condition'] ?? null;
                if (is_array($condition) && array_key_exists('literal', $condition) && $condition['literal'] === false && $thenBlocks !== []) {
                    $errors[] = self::issue($path . '.condition', 'impossible_branch', 'A false condition cannot reach the then branch');
                }
                if (is_array($condition) && array_key_exists('literal', $condition) && $condition['literal'] === true && $elseBlocks !== []) {
                    $errors[] = self::issue($path . '.condition', 'impossible_branch', 'A true condition cannot reach the else branch');
                }
                $thenScope = $scope;
                self::walkBlocks($block['then'] ?? null, $thenScope, $path . '.then', $errors, $ids, $depth + 1, $count);
                if (array_key_exists('else', $block)) {
                    $elseScope = $scope;
                    self::walkBlocks($block['else'], $elseScope, $path . '.else', $errors, $ids, $depth + 1, $count);
                }
                continue;
            }
            if (array_key_exists('template', $block)) {
                self::checkTemplate($block['template'], $scope, $path . '.template', $errors);
            }
            if (array_key_exists('saveAs', $block)) {
                self::assignName(self::requireIdent($block['saveAs'], $path . '.saveAs', $errors, 'Approval variable'), $scope, $path . '.saveAs', $errors, 'string');
            }
            if (self::$publish && (!array_key_exists('decisions', $block) || (is_array($block['decisions']) && $block['decisions'] === []))) {
                $errors[] = self::issue($path . '.decisions', 'invalid', 'Approval decisions are required');
            }
            if (array_key_exists('decisions', $block)) {
                if (!is_array($block['decisions']) || !array_is_list($block['decisions']) || count($block['decisions']) < 1 || count($block['decisions']) > 8) {
                    $errors[] = self::issue($path . '.decisions', 'invalid', 'Approval decisions are invalid');
                } else {
                    foreach ($block['decisions'] as $decisionIndex => $decision) {
                        self::requireIdent($decision, $path . '.decisions[' . $decisionIndex . ']', $errors, 'Decision');
                    }
                }
            }
        }
    }

    /**
     * @param array<string, string> $scope
     * @param list<array{path: string, code: string, message: string}> $errors
     */
    private static function checkInputs(mixed $inputs, array &$scope, array &$errors): void
    {
        if (!is_array($inputs) || !array_is_list($inputs)) {
            $errors[] = self::issue('inputs', 'invalid_input', 'Inputs must be an array');
            return;
        }
        if (count($inputs) > self::MAX_INPUTS) {
            $errors[] = self::issue('inputs', 'oversize', 'Input count exceeds the cap');
        }
        $names = [];
        foreach ($inputs as $index => $input) {
            $path = 'inputs[' . $index . ']';
            if (!is_array($input) || array_is_list($input)) {
                $errors[] = self::issue($path, 'invalid_input', 'Input declaration must be an object');
                continue;
            }
            self::rejectUnknownKeys($input, ['name', 'type', 'required', 'default'], $path, $errors);
            $name = self::requireIdent($input['name'] ?? null, $path . '.name', $errors, 'Input name');
            if ($name !== null) {
                if (in_array($name, self::BUILTINS, true)) {
                    $errors[] = self::issue($path . '.name', 'invalid_input', 'Input name cannot reuse a built-in');
                }
                if (isset($names[$name])) {
                    $errors[] = self::issue($path . '.name', 'invalid_input', 'Duplicate input name');
                }
                $names[$name] = true;
                $scope[$name] = self::inputKind($input['type'] ?? null);
            }
            if (!isset($input['type']) || !in_array($input['type'], ['string', 'bool', 'number', 'array', 'object'], true)) {
                $errors[] = self::issue($path . '.type', 'invalid_input', 'Input type is invalid');
            }
            if (!isset($input['required']) || !is_bool($input['required'])) {
                $errors[] = self::issue($path . '.required', 'invalid_input', 'Input required flag must be boolean');
            }
            if (array_key_exists('default', $input)) {
                self::checkLiteral($input['default'], $path . '.default', $errors, 1);
                if (!self::defaultMatchesType($input['type'] ?? null, $input['default'])) {
                    $errors[] = self::issue($path . '.default', 'invalid_input', 'Input default does not match the declared type');
                }
            }
        }
    }
}
