<?php

declare(strict_types=1);

namespace Agentator\Server\Interaction;

final class InteractionValidator
{
    public const KINDS = ['question', 'permission', 'plan_review'];
    public const STATES = ['pending', 'answered', 'delivering', 'acknowledged', 'stale', 'cancelled'];
    public const MAX_QUESTIONS = 20;
    public const MAX_OPTIONS = 20;
    public const MAX_TEXT = 2000;
    public const MAX_SCHEMA_BYTES = 48000;
    public const MAX_ANSWER_BYTES = 8000;
    public const MAX_PLAN_CONTENT = 24000;

    /**
     * @param array<string, mixed> $schema
     * @return array<string, mixed>
     */
    public static function boundSchema(string $kind, array $schema): array
    {
        if ($kind === 'question') {
            return ['questions' => self::boundQuestions($schema['questions'] ?? [])];
        }
        if ($kind === 'permission') {
            return [
                'action' => self::clip($schema['action'] ?? $schema['title'] ?? 'permission', 191),
                'tool' => self::clip($schema['tool'] ?? '', 191),
                'path' => self::clip($schema['path'] ?? '', 500),
                'command' => self::clip($schema['command'] ?? '', 500),
                'reason' => self::clip($schema['reason'] ?? '', 500),
                'options' => self::boundPermissionOptions($schema['options'] ?? []),
            ];
        }
        $rawPlan = $schema['planContent'] ?? $schema['preview'] ?? '';
        $planContent = self::clipPlan($rawPlan, self::MAX_PLAN_CONTENT);
        $artifact = self::boundPlanArtifact($schema['artifact'] ?? null);
        return [
            'title' => self::clip($schema['title'] ?? 'Plan review', 191),
            'planName' => self::clip($schema['planName'] ?? $schema['name'] ?? '', 191),
            'planContent' => $planContent,
            'previewTruncated' => ($schema['previewTruncated'] ?? false) === true
                || strlen(is_string($rawPlan) || is_numeric($rawPlan) ? (string) $rawPlan : '') > self::MAX_PLAN_CONTENT,
            'artifact' => $artifact,
            'outcomes' => ['approved', 'request_changes', 'abandoned', 'cancelled'],
        ];
    }

    /**
     * @param array<string, mixed> $schema
     * @param array<string, mixed> $answer
     * @return array<string, mixed>
     */
    public static function validateAnswer(string $kind, array $schema, array $answer): array
    {
        $encoded = json_encode($answer, JSON_UNESCAPED_SLASHES);
        if (!is_string($encoded) || strlen($encoded) > self::MAX_ANSWER_BYTES) {
            throw new \InvalidArgumentException('answer_too_large');
        }
        if ($kind === 'question') {
            return self::validateQuestionAnswer($schema, $answer);
        }
        if ($kind === 'permission') {
            return self::validatePermissionAnswer($schema, $answer);
        }
        if ($kind === 'plan_review') {
            return self::validatePlanAnswer($answer);
        }
        throw new \InvalidArgumentException('unknown_kind');
    }

    public static function answerHash(array $answer): string
    {
        return hash('sha256', json_encode(self::canonicalize($answer), JSON_UNESCAPED_SLASHES) ?: '');
    }

    public static function safeNotificationText(string $kind): string
    {
        return match ($kind) {
            'question' => 'A question is waiting',
            'permission' => 'A permission request is waiting',
            'plan_review' => 'A plan review is waiting',
            default => 'An interaction is waiting',
        };
    }

    public static function waitingSessionState(string $kind): string
    {
        return match ($kind) {
            'question' => 'awaiting_answer',
            'permission' => 'awaiting_permission',
            'plan_review' => 'awaiting_plan_review',
            default => 'running',
        };
    }

    /**
     * @param array<string, mixed> $schema
     */
    public static function isSensitivePermission(array $schema): bool
    {
        $haystack = strtolower(trim(
            (string) ($schema['command'] ?? '') . ' ' .
            (string) ($schema['path'] ?? '') . ' ' .
            (string) ($schema['action'] ?? '') . ' ' .
            (string) ($schema['tool'] ?? '') . ' ' .
            (string) ($schema['reason'] ?? '')
        ));
        foreach ([
            'git push --force',
            'git push -f',
            'git push --force-with-lease',
            'push --force',
            'rm -rf',
            'chmod ',
            'chown ',
            'chgrp ',
            'setfacl',
            'sudo ',
            'mkfs',
            'dd if=',
        ] as $needle) {
            if (str_contains($haystack, $needle)) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param mixed $questions
     * @return list<array<string, mixed>>
     */
    private static function boundQuestions(mixed $questions): array
    {
        if (!is_array($questions)) {
            return [];
        }
        $bounded = [];
        foreach (array_slice($questions, 0, self::MAX_QUESTIONS) as $question) {
            if (!is_array($question)) {
                continue;
            }
            $options = [];
            foreach (array_slice(is_array($question['options'] ?? null) ? $question['options'] : [], 0, self::MAX_OPTIONS) as $option) {
                if (!is_array($option)) {
                    continue;
                }
                $id = self::clip($option['id'] ?? $option['optionId'] ?? '', 64);
                $label = self::clip($option['label'] ?? $option['name'] ?? $id, 191);
                if ($id === '' && $label === '') {
                    continue;
                }
                $options[] = [
                    'id' => $id !== '' ? $id : $label,
                    'label' => $label !== '' ? $label : $id,
                    'description' => self::clip($option['description'] ?? '', 500),
                ];
            }
            $id = self::clip($question['id'] ?? $question['question'] ?? '', 191);
            $text = self::clip($question['question'] ?? $question['text'] ?? $id, self::MAX_TEXT);
            if ($id === '' && $text === '') {
                continue;
            }
            $bounded[] = [
                'id' => $id !== '' ? $id : $text,
                'question' => $text !== '' ? $text : $id,
                'explanation' => self::clip($question['explanation'] ?? $question['description'] ?? '', 500),
                'multiSelect' => ($question['multiSelect'] ?? $question['allowMultiple'] ?? false) === true,
                'required' => ($question['required'] ?? true) !== false,
                'allowCustom' => ($question['allowCustom'] ?? false) === true || $options === [],
                'minSelect' => max(0, (int) ($question['minSelect'] ?? (($question['multiSelect'] ?? false) === true ? 1 : 1))),
                'maxSelect' => max(1, (int) ($question['maxSelect'] ?? (($question['multiSelect'] ?? false) === true ? max(1, count($options)) : 1))),
                'defaultOptionId' => self::clip($question['defaultOptionId'] ?? $question['default'] ?? '', 64),
                'options' => $options,
            ];
        }
        return $bounded;
    }

    /**
     * @param mixed $options
     * @return list<array<string, mixed>>
     */
    private static function boundPermissionOptions(mixed $options): array
    {
        if (!is_array($options)) {
            return [];
        }
        $bounded = [];
        foreach (array_slice($options, 0, self::MAX_OPTIONS) as $option) {
            if (!is_array($option)) {
                continue;
            }
            $id = self::clip($option['optionId'] ?? $option['id'] ?? '', 64);
            if ($id === '') {
                continue;
            }
            $kind = self::clip($option['kind'] ?? '', 64);
            $bounded[] = [
                'optionId' => $id,
                'kind' => $kind,
                'name' => self::clip($option['name'] ?? $option['label'] ?? $id, 191),
            ];
        }
        return $bounded;
    }

    /**
     * @param array<string, mixed> $schema
     * @param array<string, mixed> $answer
     * @return array<string, mixed>
     */
    private static function validateQuestionAnswer(array $schema, array $answer): array
    {
        $questions = is_array($schema['questions'] ?? null) ? $schema['questions'] : [];
        $submitted = is_array($answer['answers'] ?? null) ? $answer['answers'] : null;
        if ($submitted === null) {
            throw new \InvalidArgumentException('answers_required');
        }
        $byId = [];
        foreach ($submitted as $item) {
            if (!is_array($item)) {
                throw new \InvalidArgumentException('invalid_answer_shape');
            }
            $questionId = isset($item['questionId']) && is_string($item['questionId']) ? $item['questionId'] : '';
            if ($questionId === '' || isset($byId[$questionId])) {
                throw new \InvalidArgumentException('invalid_question_id');
            }
            $byId[$questionId] = $item;
        }
        $normalized = [];
        foreach ($questions as $question) {
            if (!is_array($question)) {
                continue;
            }
            $questionId = (string) ($question['id'] ?? '');
            $required = ($question['required'] ?? true) !== false;
            if (!isset($byId[$questionId])) {
                if ($required) {
                    throw new \InvalidArgumentException('missing_question_answer');
                }
                continue;
            }
            $item = $byId[$questionId];
            unset($byId[$questionId]);
            $selected = [];
            foreach (is_array($item['selectedOptionIds'] ?? null) ? $item['selectedOptionIds'] : [] as $optionId) {
                if (!is_string($optionId) || $optionId === '') {
                    throw new \InvalidArgumentException('invalid_option_id');
                }
                $selected[] = $optionId;
            }
            $selected = array_values(array_unique($selected));
            $custom = isset($item['customText']) && is_string($item['customText']) ? trim($item['customText']) : '';
            if (strlen($custom) > self::MAX_TEXT) {
                throw new \InvalidArgumentException('custom_text_too_large');
            }
            $advertised = [];
            foreach (is_array($question['options'] ?? null) ? $question['options'] : [] as $option) {
                if (is_array($option) && isset($option['id']) && is_string($option['id'])) {
                    $advertised[$option['id']] = $option;
                }
            }
            foreach ($selected as $optionId) {
                if (!isset($advertised[$optionId])) {
                    throw new \InvalidArgumentException('unknown_option_id');
                }
            }
            $multi = ($question['multiSelect'] ?? false) === true;
            $allowCustom = ($question['allowCustom'] ?? false) === true;
            if ($custom !== '' && !$allowCustom) {
                throw new \InvalidArgumentException('custom_text_not_allowed');
            }
            if ($multi) {
                $count = count($selected) + ($custom !== '' ? 1 : 0);
                $min = max(0, (int) ($question['minSelect'] ?? 1));
                $max = max(1, (int) ($question['maxSelect'] ?? max(1, count($advertised))));
                if ($count < $min || $count > $max) {
                    throw new \InvalidArgumentException('invalid_cardinality');
                }
            } else {
                $hasOption = count($selected) === 1;
                $hasCustom = $custom !== '';
                if (($hasOption && $hasCustom) || (!$hasOption && !$hasCustom) || count($selected) > 1) {
                    throw new \InvalidArgumentException('invalid_cardinality');
                }
            }
            $normalized[] = [
                'questionId' => $questionId,
                'selectedOptionIds' => $selected,
                'customText' => $custom !== '' ? $custom : null,
            ];
        }
        if ($byId !== []) {
            throw new \InvalidArgumentException('unknown_question_id');
        }
        return [
            'nativeRequestId' => isset($answer['nativeRequestId']) && is_string($answer['nativeRequestId']) ? $answer['nativeRequestId'] : '',
            'answers' => $normalized,
        ];
    }

    /**
     * @param array<string, mixed> $schema
     * @param array<string, mixed> $answer
     * @return array<string, mixed>
     */
    private static function validatePermissionAnswer(array $schema, array $answer): array
    {
        $options = is_array($schema['options'] ?? null) ? $schema['options'] : [];
        $byId = [];
        foreach ($options as $option) {
            if (is_array($option) && isset($option['optionId']) && is_string($option['optionId'])) {
                $byId[$option['optionId']] = $option;
            }
        }
        $optionId = isset($answer['optionId']) && is_string($answer['optionId']) ? $answer['optionId'] : '';
        $decision = isset($answer['decision']) && is_string($answer['decision']) ? $answer['decision'] : '';
        if ($optionId === '' && $decision !== '') {
            foreach ($byId as $id => $option) {
                $kind = (string) ($option['kind'] ?? '');
                if ($decision === 'allow' && in_array($kind, ['allow_once', 'allow'], true)) {
                    $optionId = $id;
                    break;
                }
                if ($decision === 'deny' && in_array($kind, ['reject_once', 'reject', 'deny'], true)) {
                    $optionId = $id;
                    break;
                }
            }
            if ($optionId === '' && $decision === 'deny') {
                $optionId = 'reject-once';
            }
        }
        if ($optionId === '') {
            throw new \InvalidArgumentException('option_required');
        }
        if ($byId !== [] && !isset($byId[$optionId]) && !($decision === 'deny' && $optionId === 'reject-once')) {
            throw new \InvalidArgumentException('unknown_option_id');
        }
        $kind = (string) (($byId[$optionId]['kind'] ?? '') ?: '');
        if (str_contains($kind, 'always') || str_contains($optionId, 'always')) {
            throw new \InvalidArgumentException('always_allow_forbidden');
        }
        $resolvedDecision = in_array($kind, ['reject_once', 'reject', 'deny'], true) || $decision === 'deny' || str_contains($optionId, 'reject')
            ? 'deny'
            : 'allow';
        if ($resolvedDecision === 'allow' && self::isSensitivePermission($schema) && ($answer['confirmSensitive'] ?? false) !== true) {
            throw new \InvalidArgumentException('sensitive_command_denied');
        }
        $normalized = [
            'nativeRequestId' => isset($answer['nativeRequestId']) && is_string($answer['nativeRequestId']) ? $answer['nativeRequestId'] : '',
            'optionId' => $optionId,
            'decision' => $resolvedDecision,
        ];
        if ($resolvedDecision === 'allow' && self::isSensitivePermission($schema)) {
            $normalized['confirmSensitive'] = true;
        }
        return $normalized;
    }

    /**
     * @param array<string, mixed> $answer
     * @return array<string, mixed>
     */
    private static function validatePlanAnswer(array $answer): array
    {
        $outcome = isset($answer['outcome']) && is_string($answer['outcome']) ? $answer['outcome'] : '';
        if (!in_array($outcome, ['approved', 'request_changes', 'abandoned', 'cancelled'], true)) {
            throw new \InvalidArgumentException('invalid_plan_outcome');
        }
        if ($outcome === 'cancelled') {
            $outcome = 'abandoned';
        }
        $feedback = isset($answer['feedback']) && is_string($answer['feedback']) ? trim($answer['feedback']) : '';
        if (strlen($feedback) > self::MAX_TEXT) {
            throw new \InvalidArgumentException('feedback_too_large');
        }
        if ($outcome === 'request_changes' && $feedback === '') {
            throw new \InvalidArgumentException('feedback_required');
        }
        if ($outcome !== 'request_changes' && $feedback !== '') {
            throw new \InvalidArgumentException('feedback_not_allowed');
        }
        return [
            'nativeRequestId' => isset($answer['nativeRequestId']) && is_string($answer['nativeRequestId']) ? $answer['nativeRequestId'] : '',
            'outcome' => $outcome,
            'feedback' => $feedback !== '' ? $feedback : null,
        ];
    }

    /**
     * @return array{rootId: string, relativePath: string, contentHash: string, size: int}|null
     */
    public static function boundPlanArtifact(mixed $artifact): ?array
    {
        if (!is_array($artifact)) {
            return null;
        }
        $relativePath = self::clip($artifact['relativePath'] ?? '', 500);
        $contentHash = strtolower(self::clip($artifact['contentHash'] ?? '', 64));
        $rootId = self::clip($artifact['rootId'] ?? '', 64);
        $size = isset($artifact['size']) ? (int) $artifact['size'] : 0;
        if ($relativePath === '' || !self::isWorkspaceQualifiedPath($relativePath)) {
            return null;
        }
        if ($contentHash !== '' && preg_match('/^[a-f0-9]{64}$/', $contentHash) !== 1) {
            return null;
        }
        if ($size < 0) {
            return null;
        }
        return [
            'rootId' => $rootId,
            'relativePath' => $relativePath,
            'contentHash' => $contentHash,
            'size' => $size,
        ];
    }

    public static function isWorkspaceQualifiedPath(string $relativePath): bool
    {
        if ($relativePath === '' || str_contains($relativePath, "\0") || str_contains($relativePath, '\\') || str_starts_with($relativePath, '/')) {
            return false;
        }
        foreach (explode('/', $relativePath) as $part) {
            if ($part === '' || $part === '.' || $part === '..') {
                return false;
            }
        }
        return true;
    }

    private static function clip(mixed $value, int $max): string
    {
        if (!is_string($value) && !is_numeric($value)) {
            return '';
        }
        $text = trim((string) $value);
        if (strlen($text) <= $max) {
            return $text;
        }
        return substr($text, 0, $max);
    }

    private static function clipPlan(mixed $value, int $max): string
    {
        if (!is_string($value) && !is_numeric($value)) {
            return '';
        }
        $text = (string) $value;
        if (strlen($text) <= $max) {
            return $text;
        }
        $clipped = substr($text, 0, $max);
        while ($clipped !== '' && !mb_check_encoding($clipped, 'UTF-8')) {
            $clipped = substr($clipped, 0, -1);
        }
        return $clipped;
    }

    /** @param mixed $value */
    private static function canonicalize(mixed $value): mixed
    {
        if (!is_array($value)) {
            return $value;
        }
        $isList = array_is_list($value);
        if ($isList) {
            return array_map([self::class, 'canonicalize'], $value);
        }
        ksort($value);
        $out = [];
        foreach ($value as $key => $item) {
            $out[$key] = self::canonicalize($item);
        }
        return $out;
    }
}
