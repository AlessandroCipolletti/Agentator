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
     * @return array{ok: bool, errors: list<array{path: string, code: string, message: string}>}
     */
    public static function validate(mixed $program, bool $publish = false): array
    {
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
        $scope = array_fill_keys(self::BUILTINS, true);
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

    /** @param array<string, true> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function checkPath(string $path, array $scope, string $at, array &$errors): void
    {
        if (!self::isPath($path)) {
            $errors[] = self::issue($at, 'invalid_path', 'Variable path is invalid');
            return;
        }
        $root = explode('.', $path)[0];
        if (!isset($scope[$root])) {
            $errors[] = self::issue($at, 'unknown_variable', 'Unknown variable ' . $root);
        }
    }

    /** @param array<string, true> $scope @param list<array{path: string, code: string, message: string}> $errors */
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

    /** @param array<string, true> $scope @param list<array{path: string, code: string, message: string}> $errors */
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
                'requireApprovalBeforeNext', 'autoProgress',
            ],
            'discover_files' => [
                'id', 'type', 'label', 'description', 'root', 'glob', 'sort', 'saveAs', 'minItems', 'maxItems',
                'requireContiguousIndex',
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
        }
    }

    /** @param array<string, true> $scope @param list<array{path: string, code: string, message: string}> $errors */
    private static function assignName(?string $name, array &$scope, string $at, array &$errors): void
    {
        if ($name === null) {
            return;
        }
        if (in_array($name, self::BUILTINS, true)) {
            $errors[] = self::issue($at, 'readonly_builtin', 'Built-in ' . $name . ' is read-only');
            return;
        }
        $scope[$name] = true;
    }

    /**
     * @param array<string, true> $scope
     * @param list<array{path: string, code: string, message: string}> $errors
     * @param array<string, true> $ids
     */
    private static function walkBlocks(mixed $blocks, array $scope, string $at, array &$errors, array &$ids, int $depth, int &$count): void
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
                foreach (['nativeMode', 'model', 'speed', 'effort'] as $modeKey) {
                    if (array_key_exists($modeKey, $block)) {
                        self::checkModeOrInherit($block[$modeKey], $path . '.' . $modeKey, $errors);
                    }
                }
                if (array_key_exists('attachments', $block)) {
                    $attachments = is_array($block['attachments']) && array_is_list($block['attachments'])
                        ? $block['attachments']
                        : [$block['attachments']];
                    if (count($attachments) > self::MAX_ATTACHMENTS) {
                        $errors[] = self::issue($path . '.attachments', 'invalid', 'Attachments must be a bounded array');
                    } else {
                        foreach ($attachments as $attachIndex => $item) {
                            self::checkExpr($item, $scope, $path . '.attachments[' . $attachIndex . ']', $errors, 1);
                        }
                    }
                }
                foreach (['includeUserAttachments', 'acceptanceRequired', 'waitForUser', 'requirePlanReview', 'requireApprovalBeforeNext', 'autoProgress'] as $flag) {
                    if (array_key_exists($flag, $block)) {
                        self::optionalBool($block[$flag], $path . '.' . $flag, $errors);
                    }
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
                    self::assignName(self::requireIdent($block['saveResultAs'], $path . '.saveResultAs', $errors, 'Result variable'), $scope, $path . '.saveResultAs', $errors);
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
                }
                if (isset($block['sort']) && !in_array($block['sort'], ['natural', 'name', 'numeric'], true)) {
                    $errors[] = self::issue($path . '.sort', 'invalid', 'Discovery sort is invalid');
                }
                self::assignName(self::requireIdent($block['saveAs'] ?? null, $path . '.saveAs', $errors, 'Discovery variable'), $scope, $path . '.saveAs', $errors);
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
                    self::assignName($name, $scope, $path . '.name', $errors);
                }
                self::checkExpr($block['value'] ?? null, $scope, $path . '.value', $errors, 1);
                continue;
            }
            if ($type === 'for_each') {
                self::checkExpr($block['items'] ?? null, $scope, $path . '.items', $errors, 1);
                $itemVar = self::requireIdent($block['itemVar'] ?? null, $path . '.itemVar', $errors, 'Loop item variable');
                $child = $scope;
                if ($itemVar !== null) {
                    if (in_array($itemVar, self::BUILTINS, true)) {
                        $errors[] = self::issue($path . '.itemVar', 'readonly_builtin', 'Built-in ' . $itemVar . ' is read-only');
                    } else {
                        $child[$itemVar] = true;
                    }
                }
                foreach (self::LOOP_FIELDS as $field) {
                    $child[$field] = true;
                }
                if (array_key_exists('maxItems', $block) && (!is_int($block['maxItems']) || $block['maxItems'] < 1 || $block['maxItems'] > 200)) {
                    $errors[] = self::issue($path . '.maxItems', 'invalid', 'Loop maxItems is invalid');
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
                                $scope[$ident] = true;
                            }
                        }
                    }
                }
                continue;
            }
            if ($type === 'if') {
                self::checkExpr($block['condition'] ?? null, $scope, $path . '.condition', $errors, 1);
                self::walkBlocks($block['then'] ?? null, $scope, $path . '.then', $errors, $ids, $depth + 1, $count);
                if (array_key_exists('else', $block)) {
                    self::walkBlocks($block['else'], $scope, $path . '.else', $errors, $ids, $depth + 1, $count);
                }
                continue;
            }
            if (array_key_exists('template', $block)) {
                self::checkTemplate($block['template'], $scope, $path . '.template', $errors);
            }
            if (array_key_exists('saveAs', $block)) {
                self::assignName(self::requireIdent($block['saveAs'], $path . '.saveAs', $errors, 'Approval variable'), $scope, $path . '.saveAs', $errors);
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
     * @param array<string, true> $scope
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
                $scope[$name] = true;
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
