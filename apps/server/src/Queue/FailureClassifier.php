<?php

declare(strict_types=1);

namespace Agentator\Server\Queue;

final class FailureClassifier
{
    /**
     * @param array<string, mixed> $result
     * @return array{class: string, retryable: bool, quotaResetAt: string|null}
     */
    public static function classify(array $result): array
    {
        $error = strtolower((string) ($result['error'] ?? $result['failureClass'] ?? ''));
        $confirmedReset = self::confirmedReset($result['quotaResetAt'] ?? null);
        if (($result['failureClass'] ?? '') === 'quota_exhausted' || str_contains($error, 'quota_exhausted') || str_contains($error, 'quota exhausted')) {
            return ['class' => 'quota_exhausted', 'retryable' => false, 'quotaResetAt' => $confirmedReset];
        }
        if (($result['failureClass'] ?? '') === 'auth_failure' || str_contains($error, 'auth_failure') || str_contains($error, 'unauthorized')) {
            return ['class' => 'auth_failure', 'retryable' => false, 'quotaResetAt' => null];
        }
        if (($result['failureClass'] ?? '') === 'rate_throttle' || str_contains($error, 'rate_throttle') || str_contains($error, '429')) {
            return ['class' => 'rate_throttle', 'retryable' => true, 'quotaResetAt' => null];
        }
        if (($result['failureClass'] ?? '') === 'account_restriction' || str_contains($error, 'account_restriction') || str_contains($error, 'account restricted')) {
            return ['class' => 'account_restriction', 'retryable' => false, 'quotaResetAt' => null];
        }
        if (($result['failureClass'] ?? '') === 'billing_disabled' || str_contains($error, 'billing_disabled') || str_contains($error, 'billing disabled')) {
            return ['class' => 'billing_disabled', 'retryable' => false, 'quotaResetAt' => null];
        }
        if (($result['failureClass'] ?? '') === 'user_budget_stop' || str_contains($error, 'user_budget_stop') || str_contains($error, 'budget_dollar_cap') || str_contains($error, 'budget_data_unavailable')) {
            return ['class' => 'user_budget_stop', 'retryable' => false, 'quotaResetAt' => null];
        }
        if (($result['retryable'] ?? false) === true && (($result['failureClass'] ?? '') === 'transient_transport' || str_contains($error, 'fetch failed'))) {
            return ['class' => 'transient_transport', 'retryable' => true, 'quotaResetAt' => null];
        }
        return ['class' => 'unknown', 'retryable' => false, 'quotaResetAt' => null];
    }

    private static function confirmedReset(mixed $value): ?string
    {
        if (!is_string($value) || $value === '') {
            return null;
        }
        $when = strtotime($value);
        return $when === false ? null : gmdate('c', $when);
    }
}
