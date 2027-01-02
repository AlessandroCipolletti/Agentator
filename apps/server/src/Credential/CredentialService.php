<?php

declare(strict_types=1);

namespace Agentator\Server\Credential;

use Agentator\Server\Interaction\NotificationService;
use Agentator\Server\Persistence\Ids;
use Agentator\Server\Queue\ChangeLog;
use Agentator\Server\Session\CapabilityCatalogue;
use PDO;

final class CredentialService
{
    public const HEALTH = ['unknown', 'ready', 'exhausted', 'throttled', 'auth_failed', 'disabled', 'unavailable'];
    public const METHODS = ['cached_login', 'user_api_key'];
    public const DEFAULT_ALIAS = 'cached-login';
    public const DASHBOARD_URL = 'https://grok.com/dashboard/billing';
    public const SECRET_KEYS = [
        'secret', 'apiKey', 'api_key', 'token', 'password', 'rawKey', 'raw_key', 'keychain',
        'authorization', 'cursorApiKey', 'cursor_api_key', 'xaiApiKey', 'xai_api_key',
        'grokBuildApiKey', 'credential', 'credentials',
    ];

    public function __construct(private PDO $pdo, private ChangeLog $changes)
    {
    }

    public static function billedClass(mixed $amount): string
    {
        if ($amount === null || $amount === '') {
            return 'unknown';
        }
        if (!is_numeric($amount)) {
            return 'unknown';
        }
        return ((float) $amount) === 0.0 ? 'zero' : 'reported';
    }

    public static function remainingQuotaStatus(mixed $value): string
    {
        return $value === 'known' ? 'known' : 'unknown';
    }

    /** @param array<string, mixed>|list<mixed> $payload */
    public static function containsSecret(array $payload): bool
    {
        foreach ($payload as $key => $value) {
            $name = strtolower((string) $key);
            if (in_array((string) $key, self::SECRET_KEYS, true) || preg_match('/secret|token|password|apikey|api_key|authorization|keychain/', $name) === 1) {
                return true;
            }
            if (is_array($value) && self::containsSecret($value)) {
                return true;
            }
            if (is_string($value) && self::looksLikeSecret($value)) {
                return true;
            }
        }
        return false;
    }

    public static function looksLikeSecret(string $value): bool
    {
        $trimmed = trim($value);
        if ($trimmed === '') {
            return false;
        }
        if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $trimmed) === 1) {
            return false;
        }
        if (preg_match('/^\d{4}-\d{2}-\d{2}T/', $trimmed) === 1) {
            return false;
        }
        if (preg_match('/^(xai-|sk-|Bearer\s+)/i', $trimmed) === 1) {
            return true;
        }
        return strlen($trimmed) >= 32 && preg_match('/^[A-Za-z0-9_\-]{32,}$/', $trimmed) === 1 && preg_match('/[A-Za-z]/', $trimmed) === 1 && preg_match('/[0-9]/', $trimmed) === 1;
    }

    public static function textContainsSecret(string $text): bool
    {
        if (preg_match('/(?:xai-|sk-|Bearer\s+[A-Za-z0-9._\-]+)/i', $text) === 1) {
            return true;
        }
        if (preg_match('/(?:api[_-]?key|CURSOR_API_KEY|XAI_API_KEY|GROK_BUILD_API_KEY)\s*[:=]/i', $text) === 1) {
            return true;
        }
        foreach (preg_split('/\s+/', $text) ?: [] as $token) {
            $clean = trim($token, " \t\n\r\0\x0B\"'`.,;:()[]{}");
            if ($clean !== '' && self::looksLikeSecret($clean)) {
                return true;
            }
        }
        return false;
    }

    public static function valueContainsSecret(mixed $value): bool
    {
        if (is_string($value)) {
            return self::textContainsSecret($value);
        }
        if (is_array($value)) {
            if (self::containsSecret($value)) {
                return true;
            }
            foreach ($value as $item) {
                if (self::valueContainsSecret($item)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * @param array<string, mixed> $payload
     * @return array<string, mixed>
     */
    public function publishStatus(string $workerId, array $payload): array
    {
        if (self::containsSecret($payload)) {
            throw new \InvalidArgumentException('secret_payload');
        }
        $profiles = isset($payload['profiles']) && is_array($payload['profiles']) ? $payload['profiles'] : null;
        if ($profiles === null) {
            throw new \InvalidArgumentException('invalid_profiles');
        }
        $this->pdo->beginTransaction();
        try {
            foreach ($profiles as $profile) {
                if (!is_array($profile)) {
                    throw new \InvalidArgumentException('invalid_profiles');
                }
                $this->upsertPublished($workerId, $profile);
            }
            if (isset($payload['providerSpendingPolicy']) && is_array($payload['providerSpendingPolicy'])) {
                $this->recordObservedSpending($payload['providerSpendingPolicy']);
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->publicList($workerId, []);
    }

    /**
     * @param array<string, mixed> $query
     * @return array<string, mixed>
     */
    public function publicList(?string $workerId, array $query): array
    {
        $this->releaseExpiredThrottles($workerId);
        $this->restoreDueAllowances($workerId);
        $limit = max(1, min(100, isset($query['limit']) ? (int) $query['limit'] : 50));
        $sql = 'SELECT * FROM credentials_metadata';
        $params = [];
        if ($workerId !== null && $workerId !== '') {
            $sql .= ' WHERE worker_id = :worker_id';
            $params['worker_id'] = $workerId;
        }
        if (isset($query['after']) && is_string($query['after']) && $query['after'] !== '') {
            $sql .= ($params === [] ? ' WHERE' : ' AND') . ' alias > :after';
            $params['after'] = $query['after'];
        }
        $sql .= ' ORDER BY alias ASC LIMIT :limit';
        $params['limit'] = $limit + 1;
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $rows = $statement->fetchAll() ?: [];
        $next = null;
        if (count($rows) > $limit) {
            $rows = array_slice($rows, 0, $limit);
            $next = (string) ($rows[count($rows) - 1]['alias'] ?? '');
        }
        $items = [];
        foreach ($rows as $row) {
            $items[] = $this->publicProfile($row);
        }
        return [
            'items' => $items,
            'nextCursor' => $next !== '' ? $next : null,
            'allowances' => $this->allowanceSummary($items),
            'budget' => $this->publicBudget(),
            'usage' => $this->usageSummary($workerId),
            'blockedReason' => $this->blockedReason($items),
            'officialDashboardUrl' => self::DASHBOARD_URL,
            'localManage' => 'Add, replace, or remove secrets on the Mac with pnpm credentials:add, pnpm credentials:list, and pnpm credentials:remove. The remote Settings page never accepts a raw key.',
            'setupMode' => 'cli',
            'manageRequests' => $this->pendingManageRequests($workerId),
            'schemaVersion' => 1,
        ];
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patchPolicy(string $id, array $input): array
    {
        if (self::containsSecret($input)) {
            throw new \InvalidArgumentException('secret_field');
        }
        $row = $this->find($id);
        if ($row === null) {
            throw new \InvalidArgumentException('missing');
        }
        if (!isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        if ((int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }
        $enabled = array_key_exists('enabled', $input) ? (($input['enabled'] ?? false) === true) : ((int) $row['enabled'] === 1);
        $models = $row['permitted_models_json'];
        if (isset($input['permittedModels']) && is_array($input['permittedModels'])) {
            $clean = [];
            foreach ($input['permittedModels'] as $model) {
                if (is_string($model) && in_array($model, CapabilityCatalogue::MODELS, true)) {
                    $clean[] = $model;
                }
            }
            if ($clean === []) {
                throw new \InvalidArgumentException('invalid_models');
            }
            $models = json_encode(array_values(array_unique($clean)), JSON_UNESCAPED_SLASHES);
        }
        $wasFast = (int) $row['allow_fast'] === 1;
        $wasPaid = (int) $row['allow_paid_third_party'] === 1;
        $allowFast = array_key_exists('allowFast', $input) ? (($input['allowFast'] ?? false) === true) : $wasFast;
        $allowPaid = array_key_exists('allowPaidThirdParty', $input) ? (($input['allowPaidThirdParty'] ?? false) === true) : $wasPaid;
        if (($allowFast && !$wasFast) || ($allowPaid && !$wasPaid)) {
            if (($input['costWarningAccepted'] ?? false) !== true) {
                throw new \InvalidArgumentException('cost_warning_required');
            }
        }
        $priority = isset($input['priority']) ? max(1, min(1000, (int) $input['priority'])) : (int) $row['priority'];
        $group = array_key_exists('policyGroup', $input)
            ? (is_string($input['policyGroup']) && $input['policyGroup'] !== '' ? substr($input['policyGroup'], 0, 64) : null)
            : $row['policy_group'];
        if (array_key_exists('crossAccountAggregation', $input) && ($input['crossAccountAggregation'] ?? false) === true) {
            throw new \InvalidArgumentException('cross_account_aggregation_blocked');
        }
        $permitFailover = array_key_exists('permitFailover', $input)
            ? (($input['permitFailover'] ?? false) === true)
            : ((int) ($row['permit_failover'] ?? 0) === 1);
        $retryOnReset = array_key_exists('retryOnConfirmedReset', $input)
            ? (($input['retryOnConfirmedReset'] ?? false) === true)
            : ((int) ($row['retry_on_confirmed_reset'] ?? 0) === 1);
        $health = $enabled ? ((string) $row['health'] === 'disabled' ? 'unknown' : (string) $row['health']) : 'disabled';
        $this->pdo->beginTransaction();
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE credentials_metadata
                 SET enabled = :enabled, permitted_models_json = :permitted_models_json, allow_fast = :allow_fast,
                     allow_paid_third_party = :allow_paid_third_party, priority = :priority, policy_group = :policy_group,
                     permit_failover = :permit_failover, retry_on_confirmed_reset = :retry_on_confirmed_reset,
                     health = :health, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected'
            );
            $update->execute([
                'enabled' => $enabled ? 1 : 0,
                'permitted_models_json' => $models,
                'allow_fast' => $allowFast ? 1 : 0,
                'allow_paid_third_party' => $allowPaid ? 1 : 0,
                'priority' => $priority,
                'policy_group' => $group,
                'permit_failover' => $permitFailover ? 1 : 0,
                'retry_on_confirmed_reset' => $retryOnReset ? 1 : 0,
                'health' => $health,
                'revision' => $revision,
                'id' => $id,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('credential', $id, $revision, 'policy');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        $fresh = $this->find($id);
        return $fresh === null ? [] : $this->publicProfile($fresh);
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function patchBudget(array $input): array
    {
        if (self::containsSecret($input)) {
            throw new \InvalidArgumentException('secret_field');
        }
        $row = $this->budgetRow();
        if (!isset($input['expectedRevision'])) {
            throw new \InvalidArgumentException('expected_revision');
        }
        if ((int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }
        $maxTurns = array_key_exists('maxTurns', $input) ? $this->nullablePositive($input['maxTurns']) : $row['max_turns'];
        $timeCap = array_key_exists('timeCapSeconds', $input) ? $this->nullablePositive($input['timeCapSeconds']) : $row['time_cap_seconds'];
        $parallel = array_key_exists('maxParallelSessions', $input)
            ? max(1, min(16, (int) $input['maxParallelSessions']))
            : (int) $row['max_parallel_sessions'];
        $hardCap = array_key_exists('hardDollarCap', $input) ? $this->nullableAmount($input['hardDollarCap']) : $row['hard_dollar_cap'];
        $requirePrecise = array_key_exists('requirePreciseDollarCap', $input)
            ? (($input['requirePreciseDollarCap'] ?? false) === true)
            : ((int) $row['require_precise_dollar_cap'] === 1);
        $spending = (string) $row['provider_spending_policy'];
        if (array_key_exists('crossAccountAggregation', $input) && ($input['crossAccountAggregation'] ?? false) === true) {
            throw new \InvalidArgumentException('cross_account_aggregation_blocked');
        }
        if (array_key_exists('providerSpendingPolicy', $input)) {
            $requested = is_string($input['providerSpendingPolicy']) ? $input['providerSpendingPolicy'] : '';
            if (!in_array($requested, ['unverified', 'observed_usage_json', 'dashboard_confirmed'], true)) {
                throw new \InvalidArgumentException('invalid_budget');
            }
            $spending = $requested;
        }
        $this->pdo->beginTransaction();
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE owner_budget_settings
                 SET max_turns = :max_turns, time_cap_seconds = :time_cap_seconds, max_parallel_sessions = :max_parallel_sessions,
                     hard_dollar_cap = :hard_dollar_cap, require_precise_dollar_cap = :require_precise_dollar_cap,
                     provider_spending_policy = :provider_spending_policy,
                     revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = 1 AND revision = :expected'
            );
            $update->execute([
                'max_turns' => $maxTurns,
                'time_cap_seconds' => $timeCap,
                'max_parallel_sessions' => $parallel,
                'hard_dollar_cap' => $hardCap,
                'require_precise_dollar_cap' => $requirePrecise ? 1 : 0,
                'provider_spending_policy' => $spending,
                'revision' => $revision,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('budget', 'owner', $revision, 'updated');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $this->publicBudget();
    }

    public function resolveAlias(?string $workerId, mixed $requested): string
    {
        $alias = is_string($requested) && trim($requested) !== '' ? trim($requested) : self::DEFAULT_ALIAS;
        if (preg_match('/^[a-z0-9][a-z0-9._-]{0,62}$/', $alias) !== 1) {
            throw new \InvalidArgumentException('invalid_profile');
        }
        if ($workerId === null || $workerId === '') {
            return $alias;
        }
        $this->releaseExpiredThrottles($workerId);
        $row = $this->findByAlias($workerId, $alias);
        if ($row === null) {
            $count = $this->pdo->prepare('SELECT COUNT(*) FROM credentials_metadata WHERE worker_id = :worker_id');
            $count->execute(['worker_id' => $workerId]);
            if ((int) $count->fetchColumn() === 0 && $alias === self::DEFAULT_ALIAS) {
                return $alias;
            }
            throw new \InvalidArgumentException('invalid_profile');
        }
        if ((int) $row['enabled'] !== 1 || (string) $row['health'] === 'disabled') {
            throw new \InvalidArgumentException('profile_disabled');
        }
        if (in_array((string) $row['health'], ['auth_failed'], true)) {
            throw new \InvalidArgumentException('profile_auth_failed');
        }
        if ($this->poolHealth($row) === 'exhausted' || in_array((string) $row['health'], ['unavailable', 'exhausted', 'throttled'], true) || $this->throttleActive($row)) {
            throw new \InvalidArgumentException('profile_unavailable');
        }
        return $alias;
    }

    public function remainingParallelSlots(string $workerId, int $requested): int
    {
        $cap = max(1, (int) $this->budgetRow()['max_parallel_sessions']);
        $occupying = $this->pdo->prepare(
            "SELECT COUNT(DISTINCT session_id) FROM commands
             WHERE worker_id = :worker_id
               AND type IN ('session.turn', 'workflow.prompt')
               AND status IN ('claimed', 'running', 'dispatching')
               AND session_id IS NOT NULL"
        );
        $occupying->execute(['worker_id' => $workerId]);
        $remaining = max(0, $cap - (int) $occupying->fetchColumn());
        return min(max(0, $requested), $remaining);
    }

    public function safePauseForTimeCap(?string $sessionId): bool
    {
        if ($sessionId === null || $sessionId === '') {
            return false;
        }
        $budget = $this->budgetRow();
        if ($budget['time_cap_seconds'] === null) {
            return false;
        }
        $created = $this->pdo->prepare('SELECT created_at, state, revision FROM sessions WHERE id = :id');
        $created->execute(['id' => $sessionId]);
        $row = $created->fetch();
        if (!is_array($row)) {
            return false;
        }
        $started = strtotime((string) $row['created_at'] . ' UTC');
        if ($started === false || (time() - $started) < (int) $budget['time_cap_seconds']) {
            return false;
        }
        if ((string) $row['state'] !== 'paused') {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE sessions SET state = 'paused', revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id"
            );
            $update->execute(['revision' => $revision, 'id' => $sessionId]);
            $this->changes->append('session', $sessionId, $revision, 'paused');
        }
        return true;
    }

    public function assertDispatchAllowed(?string $workerId, string $alias, string $model, string $speed, mixed $effort, ?string $sessionId = null): void
    {
        if ($this->safePauseForTimeCap($sessionId)) {
            throw new \InvalidArgumentException('budget_time_cap');
        }
        $this->assertBudget($sessionId);
        $this->releaseExpiredThrottles($workerId);
        if ($workerId === null || $workerId === '') {
            if (!in_array($model, CapabilityCatalogue::MODELS, true) && $model !== 'fixture') {
                throw new \InvalidArgumentException('unsupported_capability');
            }
            return;
        }
        $row = $this->findByAlias($workerId, $alias);
        if ($row === null) {
            if ($alias === self::DEFAULT_ALIAS) {
                return;
            }
            throw new \InvalidArgumentException('invalid_profile');
        }
        if ((int) $row['enabled'] !== 1 || (string) $row['health'] === 'disabled') {
            throw new \InvalidArgumentException('profile_disabled');
        }
        if ((string) $row['health'] === 'auth_failed') {
            throw new \InvalidArgumentException('profile_auth_failed');
        }
        if ($this->poolHealth($row) === 'exhausted' || in_array((string) $row['health'], ['unavailable', 'exhausted'], true)) {
            throw new \InvalidArgumentException('profile_unavailable');
        }
        if ((string) $row['health'] === 'throttled' || $this->throttleActive($row)) {
            throw new \InvalidArgumentException('profile_unavailable');
        }
        $this->assertAccountAdmission($workerId, $row, $sessionId);
        $permitted = json_decode((string) $row['permitted_models_json'], true);
        $allowed = is_array($permitted) ? $permitted : CapabilityCatalogue::MODELS;
        if ($model !== 'fixture' && !CapabilityCatalogue::profileAllowsModel($allowed, $model)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if ($speed !== 'standard' && $speed !== 'fast') {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if (is_string($effort) && trim($effort) !== '' && !in_array(trim($effort), CapabilityCatalogue::modelCapabilities($model)['efforts'], true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if (!in_array($model, CapabilityCatalogue::MODELS, true) && $model !== 'fixture' && (int) $row['allow_paid_third_party'] !== 1) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
    }

    public function assertBudget(?string $sessionId): void
    {
        $budget = $this->budgetRow();
        if ($sessionId !== null && $sessionId !== '') {
            if ($budget['max_turns'] !== null) {
                $count = $this->pdo->prepare('SELECT COUNT(*) FROM turns WHERE session_id = :session_id');
                $count->execute(['session_id' => $sessionId]);
                if ((int) $count->fetchColumn() >= (int) $budget['max_turns']) {
                    throw new \InvalidArgumentException('budget_max_turns');
                }
            }
            if ($budget['time_cap_seconds'] !== null) {
                $created = $this->pdo->prepare('SELECT created_at FROM sessions WHERE id = :id');
                $created->execute(['id' => $sessionId]);
                $started = strtotime((string) $created->fetchColumn() . ' UTC');
                if ($started !== false && (time() - $started) >= (int) $budget['time_cap_seconds']) {
                    throw new \InvalidArgumentException('budget_time_cap');
                }
            }
        }
        $requirePrecise = (int) $budget['require_precise_dollar_cap'] === 1 || $budget['hard_dollar_cap'] !== null;
        if (!$requirePrecise) {
            return;
        }
        $unknown = (int) $this->pdo->query("SELECT COUNT(*) FROM usage_records WHERE billed_class IN ('unknown', 'pending')")->fetchColumn();
        $known = (int) $this->pdo->query("SELECT COUNT(*) FROM usage_records WHERE billed_class IN ('zero', 'reported')")->fetchColumn();
        if ($unknown > 0 || $known === 0) {
            throw new \InvalidArgumentException('budget_data_unavailable');
        }
        if ($budget['hard_dollar_cap'] !== null) {
            $spent = (float) $this->pdo->query("SELECT COALESCE(SUM(billed_amount), 0) FROM usage_records WHERE billed_class IN ('zero', 'reported')")->fetchColumn();
            if ($spent >= (float) $budget['hard_dollar_cap']) {
                throw new \InvalidArgumentException('budget_dollar_cap');
            }
        }
    }

    /**
     * @param array<string, mixed> $turn
     * @param array<string, mixed>|null $usage
     */
    public function recordTurnUsage(array $turn, ?array $usage, string $source): void
    {
        $turnId = (string) ($turn['id'] ?? '');
        if ($turnId === '') {
            return;
        }
        $alias = isset($turn['profile_alias']) && is_string($turn['profile_alias']) && $turn['profile_alias'] !== ''
            ? $turn['profile_alias']
            : self::DEFAULT_ALIAS;
        $profile = null;
        if (isset($turn['session_id'])) {
            $lookup = $this->pdo->prepare(
                'SELECT c.* FROM sessions s
                 LEFT JOIN credentials_metadata c ON c.worker_id = s.worker_id AND c.alias = :alias
                 WHERE s.id = :id LIMIT 1'
            );
            $lookup->execute(['alias' => $alias, 'id' => $turn['session_id']]);
            $found = $lookup->fetch();
            $profile = is_array($found) ? $found : null;
        }
        $billed = is_array($usage) && array_key_exists('billedAmount', $usage) ? $usage['billedAmount'] : null;
        $class = is_array($usage) && ($usage['billedClass'] ?? '') === 'pending' && ($billed === null || $billed === '')
            ? 'pending'
            : self::billedClass($billed);
        $reportKey = 'turn:' . $turnId . ':' . $source;
        $insert = $this->pdo->prepare(
            'INSERT INTO usage_records
             (id, turn_id, profile_id, profile_alias, account_allowance_ref, input_tokens, output_tokens, cache_read_tokens,
              cache_creation_tokens, reasoning_tokens, total_tokens, billed_amount, billed_class, remaining_quota_status,
              source, recorded_at, provider_report_key, created_at)
             VALUES
             (:id, :turn_id, :profile_id, :profile_alias, :account_allowance_ref, :input_tokens, :output_tokens, :cache_read_tokens,
              :cache_creation_tokens, :reasoning_tokens, :total_tokens, :billed_amount, :billed_class, :remaining_quota_status,
              :source, UTC_TIMESTAMP(), :provider_report_key, UTC_TIMESTAMP())'
        );
        try {
            $insert->execute([
                'id' => Ids::uuid(),
                'turn_id' => $turnId,
                'profile_id' => is_array($profile) ? ($profile['id'] ?? null) : null,
                'profile_alias' => $alias,
                'account_allowance_ref' => is_array($profile) ? ($profile['account_allowance_ref'] ?? null) : null,
                'input_tokens' => $this->nullableInt($usage['inputTokens'] ?? null),
                'output_tokens' => $this->nullableInt($usage['outputTokens'] ?? null),
                'cache_read_tokens' => $this->nullableInt($usage['cacheReadTokens'] ?? null),
                'cache_creation_tokens' => $this->nullableInt($usage['cacheCreationTokens'] ?? null),
                'reasoning_tokens' => $this->nullableInt($usage['reasoningTokens'] ?? null),
                'total_tokens' => $this->nullableInt($usage['totalTokens'] ?? null),
                'billed_amount' => $class === 'unknown' ? null : $billed,
                'billed_class' => $class,
                'remaining_quota_status' => 'unknown',
                'source' => substr($source, 0, 64),
                'provider_report_key' => $reportKey,
            ]);
        } catch (\PDOException $error) {
            if (!str_contains($error->getMessage(), 'Duplicate') && (string) $error->getCode() !== '23000') {
                throw $error;
            }
        }
    }

    /** @return array<string, mixed>|null */
    public function find(string $id): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM credentials_metadata WHERE id = :id');
        $statement->execute(['id' => $id]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    /** @return array<string, mixed>|null */
    public function findByAlias(string $workerId, string $alias): ?array
    {
        $statement = $this->pdo->prepare('SELECT * FROM credentials_metadata WHERE worker_id = :worker_id AND alias = :alias LIMIT 1');
        $statement->execute(['worker_id' => $workerId, 'alias' => $alias]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }

    public function sessionAlias(string $sessionId): string
    {
        $statement = $this->pdo->prepare('SELECT profile_alias FROM sessions WHERE id = :id');
        $statement->execute(['id' => $sessionId]);
        $alias = $statement->fetchColumn();
        return is_string($alias) && $alias !== '' ? $alias : self::DEFAULT_ALIAS;
    }

    public function selectDispatchAlias(?string $workerId, string $model = CapabilityCatalogue::DEFAULT_MODEL): string
    {
        unset($model);
        if ($workerId === null || $workerId === '') {
            return self::DEFAULT_ALIAS;
        }
        $this->releaseExpiredThrottles($workerId);
        $this->restoreDueAllowances($workerId);
        $statement = $this->pdo->prepare(
            "SELECT * FROM credentials_metadata
             WHERE worker_id = :worker_id AND credential_method = 'user_api_key'
             ORDER BY priority ASC, alias ASC"
        );
        $statement->execute(['worker_id' => $workerId]);
        $rows = $statement->fetchAll() ?: [];
        if ($rows === []) {
            $cached = $this->findByAlias($workerId, self::DEFAULT_ALIAS);
            if (is_array($cached) && !$this->keyAvailable($cached)) {
                throw new \InvalidArgumentException('profile_unavailable');
            }
            return self::DEFAULT_ALIAS;
        }
        foreach ($rows as $row) {
            if (is_array($row) && $this->keyAvailable($row)) {
                return (string) $row['alias'];
            }
        }
        throw new \InvalidArgumentException('profile_unavailable');
    }

    public function metadataDispatchAlias(?string $workerId): string
    {
        try {
            return $this->selectDispatchAlias($workerId);
        } catch (\InvalidArgumentException) {
            if ($workerId === null || $workerId === '') {
                return self::DEFAULT_ALIAS;
            }
            $statement = $this->pdo->prepare(
                "SELECT alias FROM credentials_metadata
                 WHERE worker_id = :worker_id AND credential_method = 'user_api_key'
                 ORDER BY priority ASC, alias ASC
                 LIMIT 1"
            );
            $statement->execute(['worker_id' => $workerId]);
            $alias = $statement->fetchColumn();
            return is_string($alias) && $alias !== '' ? $alias : self::DEFAULT_ALIAS;
        }
    }

    public function rememberDispatchAlias(string $sessionId, string $alias): void
    {
        $this->prepareDispatchIdentity($sessionId, $alias);
    }

    public function prepareDispatchIdentity(string $sessionId, string $alias): void
    {
        $session = $this->pdo->prepare('SELECT profile_alias, native_session_ref FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row)) {
            return;
        }
        $previous = is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
            ? (string) $row['profile_alias']
            : self::DEFAULT_ALIAS;
        $hadTurn = $this->pdo->prepare('SELECT 1 FROM turns WHERE session_id = :session_id LIMIT 1');
        $hadTurn->execute(['session_id' => $sessionId]);
        $identityChanged = $previous !== $alias && ($hadTurn->fetchColumn() !== false || (is_string($row['native_session_ref'] ?? null) && $row['native_session_ref'] !== ''));
        if ($identityChanged) {
            $clear = $this->pdo->prepare(
                'UPDATE sessions
                 SET native_session_ref = NULL, context_loss = 1, rehydration_required = 0, rehydration_reason = NULL,
                     failover_alias = NULL, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $clear->execute(['id' => $sessionId]);
            $this->recordReplacement($sessionId, $alias);
        }
        $update = $this->pdo->prepare(
            'UPDATE sessions SET profile_alias = :alias, updated_at = UTC_TIMESTAMP() WHERE id = :id'
        );
        $update->execute(['alias' => $alias, 'id' => $sessionId]);
    }

    public function rewriteQueuedDispatchAlias(string $sessionId, string $alias): void
    {
        $turns = $this->pdo->prepare(
            "UPDATE turns SET profile_alias = :alias, updated_at = UTC_TIMESTAMP()
             WHERE session_id = :session_id AND status = 'queued'"
        );
        $turns->execute(['alias' => $alias, 'session_id' => $sessionId]);
        $commands = $this->pdo->prepare(
            "SELECT id, payload FROM commands
             WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
        );
        $commands->execute(['session_id' => $sessionId]);
        foreach ($commands->fetchAll() ?: [] as $command) {
            if (!is_array($command)) {
                continue;
            }
            $payload = json_decode((string) ($command['payload'] ?? '{}'), true);
            if (!is_array($payload)) {
                $payload = [];
            }
            if (($payload['profileAlias'] ?? '') === $alias) {
                continue;
            }
            $payload['profileAlias'] = $alias;
            $update = $this->pdo->prepare('UPDATE commands SET payload = :payload, updated_at = UTC_TIMESTAMP() WHERE id = :id AND status = \'queued\'');
            $update->execute([
                'payload' => json_encode($payload, JSON_UNESCAPED_SLASHES),
                'id' => $command['id'],
            ]);
        }
    }

    public function dispatchAvailable(?string $workerId, string $model = CapabilityCatalogue::DEFAULT_MODEL, string $speed = 'standard', mixed $effort = null, ?string $sessionId = null): bool
    {
        try {
            $alias = $this->selectDispatchAlias($workerId, $model);
            $this->assertDispatchAllowed($workerId, $alias, $model, $speed, $effort, $sessionId);
            return true;
        } catch (\InvalidArgumentException) {
            return false;
        }
    }

    /** @param array<string, mixed> $row */
    private function keyAvailable(array $row): bool
    {
        if ((int) ($row['enabled'] ?? 0) !== 1 || (string) ($row['health'] ?? '') === 'disabled') {
            return false;
        }
        if (in_array((string) ($row['health'] ?? ''), ['auth_failed', 'unavailable', 'exhausted', 'throttled'], true)) {
            return false;
        }
        if ($this->poolHealth($row) === 'exhausted' || $this->throttleActive($row)) {
            return false;
        }
        return true;
    }

    /** @return array<string, mixed> */
    public function publicBudget(): array
    {
        $row = $this->budgetRow();
        return [
            'maxTurns' => $row['max_turns'] !== null ? (int) $row['max_turns'] : null,
            'timeCapSeconds' => $row['time_cap_seconds'] !== null ? (int) $row['time_cap_seconds'] : null,
            'maxParallelSessions' => (int) $row['max_parallel_sessions'],
            'hardDollarCap' => $row['hard_dollar_cap'] !== null ? (float) $row['hard_dollar_cap'] : null,
            'requirePreciseDollarCap' => (int) $row['require_precise_dollar_cap'] === 1,
            'providerSpendingPolicy' => (string) $row['provider_spending_policy'],
            'providerSpendingNotes' => $row['provider_spending_notes'],
            'officialDashboardUrl' => (string) $row['official_dashboard_url'],
            'crossAccountAggregation' => false,
            'billedClass' => $this->aggregateBilledClass(),
            'revision' => (int) $row['revision'],
            'updatedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
        ];
    }

    /**
     * @param list<array<string, mixed>> $items
     * @return array<string, mixed>
     */
    public function allowanceSummary(array $items): array
    {
        $pools = [];
        $unknown = [];
        foreach ($items as $item) {
            $known = ($item['allowanceKnown'] ?? false) === true && is_string($item['accountAllowanceRef'] ?? null) && $item['accountAllowanceRef'] !== '';
            if (!$known) {
                $unknown[] = (string) ($item['alias'] ?? '');
                continue;
            }
            $ref = (string) $item['accountAllowanceRef'];
            $pools[$ref][] = (string) ($item['alias'] ?? '');
        }
        $knownPools = [];
        foreach ($pools as $ref => $aliases) {
            $knownPools[] = [
                'accountAllowanceRef' => $ref,
                'aliases' => $aliases,
                'shared' => count($aliases) > 1,
            ];
        }
        return [
            'knownPools' => $knownPools,
            'unknownIdentityAliases' => $unknown,
            'unknownIdentityIsNotAFreshPool' => true,
        ];
    }

    /**
     * @param array<string, mixed> $profile
     */
    private function upsertPublished(string $workerId, array $profile): void
    {
        $alias = isset($profile['alias']) && is_string($profile['alias']) ? trim($profile['alias']) : '';
        if (preg_match('/^[a-z0-9][a-z0-9._-]{0,62}$/', $alias) !== 1) {
            throw new \InvalidArgumentException('invalid_alias');
        }
        $method = isset($profile['method']) && is_string($profile['method']) ? $profile['method'] : '';
        if (!in_array($method, self::METHODS, true)) {
            throw new \InvalidArgumentException('unsupported_credential_method');
        }
        $health = isset($profile['health']) && is_string($profile['health']) ? $profile['health'] : 'unknown';
        if (!in_array($health, self::HEALTH, true)) {
            throw new \InvalidArgumentException('invalid_health');
        }
        $existingForReset = $this->findByAlias($workerId, isset($profile['alias']) && is_string($profile['alias']) ? trim($profile['alias']) : '');
        if (
            $health === 'exhausted'
            && is_array($existingForReset)
            && is_string($existingForReset['reset_at'] ?? null)
            && $existingForReset['reset_at'] !== ''
        ) {
            $due = strtotime((string) $existingForReset['reset_at'] . ' UTC');
            if ($due !== false && $due <= time()) {
                $health = 'ready';
            }
        }
        $masked = isset($profile['maskedIdentifier']) && is_string($profile['maskedIdentifier'])
            ? substr($profile['maskedIdentifier'], 0, 64)
            : 'masked';
        if (self::looksLikeSecret($masked)) {
            throw new \InvalidArgumentException('secret_payload');
        }
        $allowanceKnown = ($profile['allowanceKnown'] ?? false) === true;
        $allowanceRef = $allowanceKnown && isset($profile['accountAllowanceRef']) && is_string($profile['accountAllowanceRef'])
            ? substr($profile['accountAllowanceRef'], 0, 64)
            : null;
        if ($allowanceRef !== null && self::looksLikeSecret($allowanceRef)) {
            throw new \InvalidArgumentException('secret_payload');
        }
        $models = [];
        foreach (($profile['permittedModels'] ?? CapabilityCatalogue::MODELS) as $model) {
            if (is_string($model) && in_array($model, CapabilityCatalogue::MODELS, true)) {
                $models[] = $model;
            }
        }
        if ($models === []) {
            $models = CapabilityCatalogue::MODELS;
        }
        $capabilities = isset($profile['capabilities']) && is_array($profile['capabilities']) ? $profile['capabilities'] : [
            'models' => $models,
            'speed' => ['standard', 'fast'],
            'effort' => CapabilityCatalogue::EFFORTS,
        ];
        $existing = $this->findByAlias($workerId, $alias);
        $priority = isset($profile['priority']) ? max(1, min(1000, (int) $profile['priority'])) : null;
        $enabled = $existing === null
            ? (!array_key_exists('enabled', $profile) || ($profile['enabled'] ?? false) === true)
            : ((int) $existing['enabled'] === 1);
        if (!$enabled) {
            $health = 'disabled';
        }
        $remaining = self::remainingQuotaStatus($profile['remainingQuotaStatus'] ?? 'unknown');
        if ($remaining === 'known' && !isset($profile['remainingQuota'])) {
            $remaining = 'unknown';
        }
        $usage = isset($profile['usage']) && is_array($profile['usage']) ? $profile['usage'] : null;
        if (is_array($usage) && self::containsSecret($usage)) {
            throw new \InvalidArgumentException('secret_payload');
        }
        $resetAt = isset($profile['resetAt']) && is_string($profile['resetAt']) && $profile['resetAt'] !== ''
            ? gmdate('Y-m-d H:i:s', strtotime($profile['resetAt']) ?: time())
            : null;
        $blocked = isset($profile['blockedReason']) && is_string($profile['blockedReason']) ? substr($profile['blockedReason'], 0, 191) : null;
        if ($existing === null) {
            $id = Ids::uuid();
            $insert = $this->pdo->prepare(
                'INSERT INTO credentials_metadata
                 (id, worker_id, alias, provider_product, credential_method, masked_identifier, account_allowance_ref, allowance_known,
                  capabilities_json, health, enabled, permitted_models_json, allow_fast, allow_paid_third_party, priority, policy_group,
                  last_check_at, usage_json, reset_at, remaining_quota_status, blocked_reason, revision, created_at, updated_at)
                 VALUES
                 (:id, :worker_id, :alias, :provider_product, :credential_method, :masked_identifier, :account_allowance_ref, :allowance_known,
                  :capabilities_json, :health, :enabled, :permitted_models_json, :allow_fast, :allow_paid_third_party, :priority, :policy_group,
                  UTC_TIMESTAMP(), :usage_json, :reset_at, :remaining_quota_status, :blocked_reason, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'worker_id' => $workerId,
                'alias' => $alias,
                'provider_product' => 'grok-build',
                'credential_method' => $method,
                'masked_identifier' => $masked,
                'account_allowance_ref' => $allowanceRef,
                'allowance_known' => $allowanceKnown ? 1 : 0,
                'capabilities_json' => json_encode($capabilities, JSON_UNESCAPED_SLASHES),
                'health' => $health,
                'enabled' => $enabled ? 1 : 0,
                'permitted_models_json' => json_encode(array_values(array_unique($models)), JSON_UNESCAPED_SLASHES),
                'allow_fast' => (($profile['allowFast'] ?? false) === true) ? 1 : 0,
                'allow_paid_third_party' => (($profile['allowPaidThirdParty'] ?? false) === true) ? 1 : 0,
                'priority' => $priority ?? 100,
                'policy_group' => isset($profile['policyGroup']) && is_string($profile['policyGroup']) ? substr($profile['policyGroup'], 0, 64) : null,
                'usage_json' => $usage === null ? null : json_encode($usage, JSON_UNESCAPED_SLASHES),
                'reset_at' => $resetAt,
                'remaining_quota_status' => $remaining,
                'blocked_reason' => $blocked,
            ]);
            $this->changes->append('credential', $id, 1, 'published');
            if ($health === 'exhausted') {
                $this->exhaustSharedPool($workerId, $allowanceKnown ? $allowanceRef : null, $alias);
            }
            return;
        }
        $priorityChanged = $priority !== null && (int) $existing['priority'] !== $priority;
        $resetChanged = $resetAt !== null && (string) ($existing['reset_at'] ?? '') !== $resetAt;
        if ($this->shouldDebounceHealth($existing, $health) && !$priorityChanged && !$resetChanged) {
            return;
        }
        $revision = (int) $existing['revision'] + 1;
        $update = $this->pdo->prepare(
            'UPDATE credentials_metadata
             SET credential_method = :credential_method, masked_identifier = :masked_identifier, account_allowance_ref = :account_allowance_ref,
                 allowance_known = :allowance_known, capabilities_json = :capabilities_json, health = :health, enabled = :enabled,
                 priority = :priority, last_check_at = UTC_TIMESTAMP(), usage_json = :usage_json, reset_at = :reset_at, remaining_quota_status = :remaining_quota_status,
                 blocked_reason = :blocked_reason, revision = :revision, updated_at = UTC_TIMESTAMP()
             WHERE id = :id'
        );
        $update->execute([
            'credential_method' => $method,
            'masked_identifier' => $masked,
            'account_allowance_ref' => $allowanceRef,
            'allowance_known' => $allowanceKnown ? 1 : 0,
            'capabilities_json' => json_encode($capabilities, JSON_UNESCAPED_SLASHES),
            'health' => $health,
            'enabled' => $enabled ? 1 : 0,
            'priority' => $priority ?? (int) $existing['priority'],
            'usage_json' => $usage === null ? null : json_encode($usage, JSON_UNESCAPED_SLASHES),
            'reset_at' => $resetAt ?? (is_string($existing['reset_at'] ?? null) ? $existing['reset_at'] : null),
            'remaining_quota_status' => $remaining,
            'blocked_reason' => $blocked,
            'revision' => $revision,
            'id' => $existing['id'],
        ]);
        $this->changes->append('credential', (string) $existing['id'], $revision, 'published');
        if ($health === 'exhausted') {
            $this->exhaustSharedPool($workerId, $allowanceKnown ? $allowanceRef : null, $alias);
        }
    }

    /** @param array<string, mixed> $observed */
    private function recordObservedSpending(array $observed): void
    {
        $status = isset($observed['status']) && is_string($observed['status']) ? substr($observed['status'], 0, 64) : 'unverified';
        if (!in_array($status, ['unverified', 'observed_usage_json', 'dashboard_confirmed'], true)) {
            $status = 'unverified';
        }
        if ($status === 'dashboard_confirmed') {
            $status = 'unverified';
        }
        $notes = isset($observed['notes']) && is_string($observed['notes']) ? substr($observed['notes'], 0, 500) : null;
        $update = $this->pdo->prepare(
            'UPDATE owner_budget_settings
             SET provider_spending_policy = :status, provider_spending_notes = COALESCE(:notes, provider_spending_notes), updated_at = UTC_TIMESTAMP()
             WHERE id = 1'
        );
        $update->execute(['status' => $status, 'notes' => $notes]);
    }

    /** @param array<string, mixed> $row */
    private function publicProfile(array $row): array
    {
        $models = json_decode((string) $row['permitted_models_json'], true);
        $capabilities = json_decode((string) $row['capabilities_json'], true);
        $usage = isset($row['usage_json']) ? json_decode((string) $row['usage_json'], true) : null;
        return [
            'id' => $row['id'],
            'alias' => $row['alias'],
            'providerProduct' => $row['provider_product'],
            'method' => $row['credential_method'],
            'maskedIdentifier' => $row['masked_identifier'],
            'accountAllowanceRef' => $row['account_allowance_ref'],
            'allowanceKnown' => (int) $row['allowance_known'] === 1,
            'capabilities' => is_array($capabilities) ? $capabilities : [],
            'health' => $row['health'],
            'enabled' => (int) $row['enabled'] === 1,
            'permittedModels' => is_array($models) ? $models : CapabilityCatalogue::MODELS,
            'allowFast' => (int) $row['allow_fast'] === 1,
            'allowPaidThirdParty' => (int) $row['allow_paid_third_party'] === 1,
            'priority' => (int) $row['priority'],
            'policyGroup' => $row['policy_group'],
            'permitFailover' => (int) ($row['permit_failover'] ?? 0) === 1,
            'retryOnConfirmedReset' => (int) ($row['retry_on_confirmed_reset'] ?? 0) === 1,
            'lastCheckAt' => $row['last_check_at'] ? gmdate('c', strtotime((string) $row['last_check_at'] . ' UTC') ?: time()) : null,
            'usage' => is_array($usage) ? $usage : null,
            'resetAt' => $row['reset_at'] ? gmdate('c', strtotime((string) $row['reset_at'] . ' UTC') ?: time()) : null,
            'remainingQuotaStatus' => $row['remaining_quota_status'] === 'known' ? 'known' : 'unknown',
            'blockedReason' => $row['blocked_reason'],
            'revision' => (int) $row['revision'],
            'updatedAt' => gmdate('c', strtotime((string) $row['updated_at'] . ' UTC') ?: time()),
        ];
    }

    /** @return array<string, mixed> */
    private function usageSummary(?string $workerId): array
    {
        $sql = 'SELECT billed_class, COUNT(*) AS n, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                       SUM(cache_read_tokens) AS cache_read_tokens, SUM(reasoning_tokens) AS reasoning_tokens, SUM(total_tokens) AS total_tokens
                FROM usage_records';
        $params = [];
        if ($workerId !== null && $workerId !== '') {
            $sql .= ' WHERE profile_alias IN (SELECT alias FROM credentials_metadata WHERE worker_id = :worker_id)';
            $params['worker_id'] = $workerId;
        }
        $sql .= ' GROUP BY billed_class';
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        $classes = ['unknown' => 0, 'zero' => 0, 'pending' => 0, 'reported' => 0];
        $tokens = ['inputTokens' => 0, 'outputTokens' => 0, 'cacheReadTokens' => 0, 'reasoningTokens' => 0, 'totalTokens' => 0];
        foreach ($statement->fetchAll() ?: [] as $row) {
            $class = (string) $row['billed_class'];
            if (isset($classes[$class])) {
                $classes[$class] = (int) $row['n'];
            }
            $tokens['inputTokens'] += (int) ($row['input_tokens'] ?? 0);
            $tokens['outputTokens'] += (int) ($row['output_tokens'] ?? 0);
            $tokens['cacheReadTokens'] += (int) ($row['cache_read_tokens'] ?? 0);
            $tokens['reasoningTokens'] += (int) ($row['reasoning_tokens'] ?? 0);
            $tokens['totalTokens'] += (int) ($row['total_tokens'] ?? 0);
        }
        $latestSql = 'SELECT billed_class, billed_amount, remaining_quota_status, source, recorded_at FROM usage_records';
        $latestParams = [];
        if ($workerId !== null && $workerId !== '') {
            $latestSql .= ' WHERE profile_alias IN (SELECT alias FROM credentials_metadata WHERE worker_id = :worker_id)';
            $latestParams['worker_id'] = $workerId;
        }
        $latestSql .= ' ORDER BY recorded_at DESC LIMIT 1';
        $latestStmt = $this->pdo->prepare($latestSql);
        $latestStmt->execute($latestParams);
        $latest = $latestStmt->fetch();
        return [
            'tokens' => $tokens,
            'billedClasses' => $classes,
            'latestBilledClass' => is_array($latest) ? $latest['billed_class'] : 'unknown',
            'latestBilledAmount' => is_array($latest) && $latest['billed_amount'] !== null ? (float) $latest['billed_amount'] : null,
            'remainingQuotaStatus' => 'unknown',
            'source' => is_array($latest) ? $latest['source'] : null,
            'recordedAt' => is_array($latest) ? gmdate('c', strtotime((string) $latest['recorded_at'] . ' UTC') ?: time()) : null,
        ];
    }

    /** @return list<array<string, mixed>> */
    public function policySnapshot(?string $workerId): array
    {
        if ($workerId === null || $workerId === '') {
            return [];
        }
        $statement = $this->pdo->prepare(
            'SELECT alias, enabled, permitted_models_json, allow_fast, allow_paid_third_party, priority, policy_group,
                    permit_failover, retry_on_confirmed_reset, health, revision
             FROM credentials_metadata WHERE worker_id = :worker_id ORDER BY alias ASC'
        );
        $statement->execute(['worker_id' => $workerId]);
        $items = [];
        foreach ($statement->fetchAll() ?: [] as $row) {
            $models = json_decode((string) $row['permitted_models_json'], true);
            $items[] = [
                'alias' => $row['alias'],
                'enabled' => (int) $row['enabled'] === 1,
                'permittedModels' => is_array($models) ? $models : CapabilityCatalogue::MODELS,
                'allowFast' => (int) $row['allow_fast'] === 1,
                'allowPaidThirdParty' => (int) $row['allow_paid_third_party'] === 1,
                'priority' => (int) $row['priority'],
                'policyGroup' => $row['policy_group'],
                'permitFailover' => (int) ($row['permit_failover'] ?? 0) === 1,
                'retryOnConfirmedReset' => (int) ($row['retry_on_confirmed_reset'] ?? 0) === 1,
                'health' => $row['health'],
                'revision' => (int) $row['revision'],
            ];
        }
        return $items;
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function queueManageRequest(?string $workerId, array $input): array
    {
        if (self::containsSecret($input)) {
            throw new \InvalidArgumentException('secret_field');
        }
        if ($workerId === null || $workerId === '') {
            throw new \InvalidArgumentException('missing');
        }
        $alias = isset($input['alias']) && is_string($input['alias']) ? trim($input['alias']) : '';
        $action = isset($input['action']) && is_string($input['action']) ? $input['action'] : '';
        if (preg_match('/^[a-z0-9][a-z0-9._-]{0,62}$/', $alias) !== 1 || !in_array($action, ['add', 'replace', 'remove'], true)) {
            throw new \InvalidArgumentException('invalid_manage_request');
        }
        $id = Ids::uuid();
        $this->pdo->beginTransaction();
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO credential_manage_requests (id, worker_id, alias, action, status, created_at, updated_at)
                 VALUES (:id, :worker_id, :alias, :action, :status, UTC_TIMESTAMP(), UTC_TIMESTAMP())'
            );
            $insert->execute([
                'id' => $id,
                'worker_id' => $workerId,
                'alias' => $alias,
                'action' => $action,
                'status' => 'pending',
            ]);
            $this->changes->append('credential_manage', $id, 1, 'queued');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return [
            'id' => $id,
            'alias' => $alias,
            'action' => $action,
            'status' => 'pending',
        ];
    }

    /** @return list<array<string, mixed>> */
    public function pendingManageRequests(?string $workerId): array
    {
        if ($workerId === null || $workerId === '') {
            return [];
        }
        $statement = $this->pdo->prepare(
            'SELECT id, alias, action, status, created_at FROM credential_manage_requests
             WHERE worker_id = :worker_id AND status = :status ORDER BY created_at ASC LIMIT 20'
        );
        $statement->execute(['worker_id' => $workerId, 'status' => 'pending']);
        $items = [];
        foreach ($statement->fetchAll() ?: [] as $row) {
            $items[] = [
                'id' => $row['id'],
                'alias' => $row['alias'],
                'action' => $row['action'],
                'status' => $row['status'],
                'createdAt' => gmdate('c', strtotime((string) $row['created_at'] . ' UTC') ?: time()),
            ];
        }
        return $items;
    }

    /** @param list<mixed> $ids */
    public function ackManageRequests(string $workerId, array $ids): int
    {
        $acked = 0;
        $this->pdo->beginTransaction();
        try {
            foreach ($ids as $id) {
                if (!is_string($id) || preg_match('/^[0-9a-f-]{36}$/', $id) !== 1) {
                    continue;
                }
                $update = $this->pdo->prepare(
                    "UPDATE credential_manage_requests SET status = 'acked', updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND worker_id = :worker_id AND status = 'pending'"
                );
                $update->execute(['id' => $id, 'worker_id' => $workerId]);
                if ($update->rowCount() === 1) {
                    $acked++;
                    $this->changes->append('credential_manage', $id, 2, 'acked');
                }
            }
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $acked;
    }

    public function aggregateBilledClass(): string
    {
        $unknown = (int) $this->pdo->query("SELECT COUNT(*) FROM usage_records WHERE billed_class IN ('unknown', 'pending')")->fetchColumn();
        if ($unknown > 0) {
            return 'unknown';
        }
        $reported = (int) $this->pdo->query("SELECT COUNT(*) FROM usage_records WHERE billed_class = 'reported'")->fetchColumn();
        if ($reported > 0) {
            return 'reported';
        }
        $zero = (int) $this->pdo->query("SELECT COUNT(*) FROM usage_records WHERE billed_class = 'zero'")->fetchColumn();
        return $zero > 0 ? 'zero' : 'unknown';
    }

    /** @param list<array<string, mixed>> $items */
    private function blockedReason(array $items): ?string
    {
        foreach ($items as $item) {
            if (($item['enabled'] ?? true) !== true || in_array($item['health'] ?? '', ['disabled', 'auth_failed', 'exhausted', 'unavailable', 'throttled'], true)) {
                return is_string($item['blockedReason'] ?? null) && $item['blockedReason'] !== ''
                    ? (string) $item['blockedReason']
                    : (string) ($item['health'] ?? 'unavailable');
            }
        }
        return null;
    }

    /** @return array<string, mixed> */
    private function budgetRow(): array
    {
        $row = $this->pdo->query('SELECT * FROM owner_budget_settings WHERE id = 1')->fetch();
        if (!is_array($row)) {
            throw new \RuntimeException('budget_missing');
        }
        return $row;
    }

    private function nullablePositive(mixed $value): ?int
    {
        if ($value === null || $value === '') {
            return null;
        }
        $number = (int) $value;
        return $number > 0 ? $number : null;
    }

    private function nullableAmount(mixed $value): ?string
    {
        if ($value === null || $value === '') {
            return null;
        }
        if (!is_numeric($value) || (float) $value < 0) {
            throw new \InvalidArgumentException('invalid_budget');
        }
        return number_format((float) $value, 6, '.', '');
    }

    private function nullableInt(mixed $value): ?int
    {
        return is_numeric($value) ? (int) $value : null;
    }

    /** @param array<string, mixed> $row */
    private function poolHealth(array $row): string
    {
        if ((int) ($row['allowance_known'] ?? 0) !== 1 || !is_string($row['account_allowance_ref'] ?? null) || $row['account_allowance_ref'] === '') {
            return (string) ($row['health'] ?? 'unknown');
        }
        $statement = $this->pdo->prepare(
            "SELECT COUNT(*) FROM credentials_metadata
             WHERE worker_id = :worker_id AND allowance_known = 1 AND account_allowance_ref = :ref AND health = 'exhausted'"
        );
        $statement->execute(['worker_id' => $row['worker_id'], 'ref' => $row['account_allowance_ref']]);
        return (int) $statement->fetchColumn() > 0 ? 'exhausted' : (string) ($row['health'] ?? 'unknown');
    }

    /** @param array<string, mixed> $row */
    private function throttleActive(array $row): bool
    {
        if (!is_string($row['throttle_until'] ?? null) || $row['throttle_until'] === '') {
            return false;
        }
        $when = strtotime((string) $row['throttle_until'] . ' UTC');
        return $when !== false && $when > time();
    }

    /** @param array<string, mixed> $row */
    private function assertAccountAdmission(string $workerId, array $row, ?string $sessionId): void
    {
        if ((int) ($row['allowance_known'] ?? 0) !== 1 || !is_string($row['account_allowance_ref'] ?? null) || $row['account_allowance_ref'] === '') {
            return;
        }
        $cap = max(1, (int) $this->budgetRow()['max_parallel_sessions']);
        $occupying = $this->pdo->prepare(
            "SELECT COUNT(DISTINCT c.session_id)
             FROM commands c
             JOIN sessions s ON s.id = c.session_id
             LEFT JOIN turns t ON t.id = c.turn_id
             JOIN credentials_metadata m ON m.worker_id = c.worker_id
               AND m.alias = COALESCE(NULLIF(t.profile_alias, ''), NULLIF(s.profile_alias, ''), 'cached-login')
             WHERE c.worker_id = :worker_id
               AND c.type IN ('session.turn', 'workflow.prompt')
               AND c.status IN ('claimed', 'running', 'dispatching')
               AND m.allowance_known = 1
               AND m.account_allowance_ref = :ref
               AND c.session_id IS NOT NULL
               AND (:session_id = '' OR c.session_id <> :other_session)"
        );
        $occupying->execute([
            'worker_id' => $workerId,
            'ref' => $row['account_allowance_ref'],
            'session_id' => $sessionId ?? '',
            'other_session' => $sessionId ?? '',
        ]);
        if ((int) $occupying->fetchColumn() >= $cap) {
            throw new \InvalidArgumentException('profile_unavailable');
        }
    }

    private function shouldDebounceHealth(array $existing, string $health): bool
    {
        if ((string) $existing['health'] !== $health) {
            return false;
        }
        if (!is_string($existing['last_check_at'] ?? null) || $existing['last_check_at'] === '') {
            return false;
        }
        $when = strtotime((string) $existing['last_check_at'] . ' UTC');
        return $when !== false && (time() - $when) < 2;
    }

    private function exhaustSharedPool(string $workerId, ?string $allowanceRef, string $alias): void
    {
        if ($allowanceRef === null || $allowanceRef === '') {
            return;
        }
        $siblings = $this->pdo->prepare(
            "SELECT id, revision FROM credentials_metadata
             WHERE worker_id = :worker_id AND allowance_known = 1 AND account_allowance_ref = :ref
               AND alias <> :alias AND health <> 'exhausted'"
        );
        $siblings->execute(['worker_id' => $workerId, 'ref' => $allowanceRef, 'alias' => $alias]);
        foreach ($siblings->fetchAll() ?: [] as $sibling) {
            $revision = (int) $sibling['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE credentials_metadata
                 SET health = 'exhausted', blocked_reason = 'shared_pool_exhausted', revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id"
            );
            $update->execute(['revision' => $revision, 'id' => $sibling['id']]);
            $this->changes->append('credential', (string) $sibling['id'], $revision, 'exhausted');
        }
    }

    public function markHealth(string $workerId, string $alias, string $health, ?string $reason = null, ?string $resetAt = null, ?string $throttleUntil = null): void
    {
        if (!in_array($health, self::HEALTH, true)) {
            throw new \InvalidArgumentException('invalid_health');
        }
        $row = $this->findByAlias($workerId, $alias);
        if ($row === null && $alias === self::DEFAULT_ALIAS) {
            $this->ensureCachedLogin($workerId);
            $row = $this->findByAlias($workerId, $alias);
        }
        if ($row === null) {
            return;
        }
        $resetChanged = $resetAt !== null && (string) ($row['reset_at'] ?? '') !== $resetAt;
        if ($this->shouldDebounceHealth($row, $health) && $throttleUntil === null && !$resetChanged) {
            return;
        }
        $ownTransaction = !$this->pdo->inTransaction();
        if ($ownTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE credentials_metadata
                 SET health = :health, blocked_reason = :blocked_reason, reset_at = COALESCE(:reset_at, reset_at),
                     throttle_until = :throttle_until, last_check_at = UTC_TIMESTAMP(), revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id'
            );
            $update->execute([
                'health' => $health,
                'blocked_reason' => $reason,
                'reset_at' => $this->normalizedResetAt($resetAt),
                'throttle_until' => $throttleUntil,
                'revision' => $revision,
                'id' => $row['id'],
            ]);
            $this->changes->append('credential', (string) $row['id'], $revision, $health);
            if ($health === 'exhausted') {
                $this->exhaustSharedPool(
                    $workerId,
                    (int) $row['allowance_known'] === 1 && is_string($row['account_allowance_ref']) ? $row['account_allowance_ref'] : null,
                    $alias
                );
            }
            if ($ownTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
    }

    /**
     * @param array<string, mixed> $turn
     * @param array<string, mixed> $result
     * @return array<string, mixed>
     */
    public function handleQuotaBoundary(string $sessionId, array $turn, array $result): array
    {
        $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row)) {
            return ['action' => 'none'];
        }
        $workerId = (string) $row['worker_id'];
        $alias = isset($turn['profile_alias']) && is_string($turn['profile_alias']) && $turn['profile_alias'] !== ''
            ? (string) $turn['profile_alias']
            : (is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
                ? (string) $row['profile_alias']
                : self::DEFAULT_ALIAS);
        $classified = \Agentator\Server\Queue\FailureClassifier::classify($result);
        $resetAt = $classified['quotaResetAt'];
        $this->markHealth($workerId, $alias, 'exhausted', 'quota_exhausted', $resetAt);
        if ((string) ($turn['status'] ?? '') === 'uncertain' || !$this->isSafeBoundary($sessionId, (string) $turn['id'])) {
            $this->markUncertain($sessionId, 'mid_turn_quota');
            return ['action' => 'uncertain', 'rehydrationRequired' => false];
        }
        $sessionModel = is_string($row['model_default'] ?? null) ? (string) $row['model_default'] : CapabilityCatalogue::DEFAULT_MODEL;
        if ($sessionModel === 'fixture' || !in_array($sessionModel, CapabilityCatalogue::MODELS, true)) {
            $sessionModel = CapabilityCatalogue::DEFAULT_MODEL;
        }
        $speed = isset($turn['model_speed']) && is_string($turn['model_speed']) && $turn['model_speed'] !== ''
            ? (string) $turn['model_speed']
            : 'standard';
        $effort = $turn['model_effort'] ?? null;
        $candidate = null;
        try {
            $selected = $this->selectDispatchAlias($workerId, $sessionModel);
            $this->assertDispatchAllowed($workerId, $selected, $sessionModel, $speed, $effort, $sessionId);
            $candidate = $selected;
        } catch (\InvalidArgumentException) {
            $candidate = null;
        }
        if ($candidate !== null) {
            $this->prepareDispatchIdentity($sessionId, $candidate);
            $this->rewriteQueuedDispatchAlias($sessionId, $candidate);
            $queued = $this->pdo->prepare(
                "SELECT COUNT(*) FROM commands WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
            );
            $queued->execute(['session_id' => $sessionId]);
            $nextState = (int) $queued->fetchColumn() > 0 ? 'queued' : 'idle';
            $fresh = $this->pdo->prepare('SELECT revision, state FROM sessions WHERE id = :id');
            $fresh->execute(['id' => $sessionId]);
            $current = $fresh->fetch();
            if (is_array($current) && (string) ($current['state'] ?? '') !== 'paused') {
                $revision = (int) $current['revision'] + 1;
                $update = $this->pdo->prepare(
                    "UPDATE sessions
                     SET rehydration_required = 0, rehydration_reason = NULL, failover_alias = NULL,
                         state = :state, revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                     WHERE id = :id AND state <> 'paused'"
                );
                $update->execute([
                    'state' => $nextState,
                    'revision' => $revision,
                    'id' => $sessionId,
                ]);
                $this->changes->append('session', $sessionId, $revision, 'quota_handoff');
            }
            return [
                'action' => 'continued',
                'rehydrationRequired' => false,
                'profileAlias' => $candidate,
                'contextLoss' => $candidate !== $alias,
                'quotaResetAt' => $resetAt,
            ];
        }
        $fresh = $this->pdo->prepare('SELECT revision, state FROM sessions WHERE id = :id');
        $fresh->execute(['id' => $sessionId]);
        $current = $fresh->fetch();
        if (is_array($current) && (string) ($current['state'] ?? '') !== 'paused') {
            $revision = (int) $current['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE sessions
                 SET rehydration_required = 0, rehydration_reason = NULL, failover_alias = NULL,
                     state = 'quota_blocked', revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state <> 'paused'"
            );
            $update->execute([
                'revision' => $revision,
                'id' => $sessionId,
            ]);
            $this->changes->append('session', $sessionId, $revision, 'quota_blocked');
        }
        $turnId = isset($turn['id']) && is_string($turn['id']) ? $turn['id'] : $sessionId;
        (new NotificationService($this->pdo, $this->changes))->writeQuotaBlocked($sessionId, $turnId);
        return ['action' => 'paused', 'rehydrationRequired' => false, 'quotaResetAt' => $resetAt];
    }

    public function handleThrottle(string $workerId, string $alias, mixed $retryAfter, ?string $sessionId = null): void
    {
        $seconds = 1;
        if (is_numeric($retryAfter)) {
            $seconds = max(1, min(60, (int) $retryAfter));
        } elseif (is_string($retryAfter) && $retryAfter !== '') {
            $parsed = strtotime($retryAfter);
            $seconds = $parsed === false ? 1 : max(1, min(60, $parsed - time()));
        }
        $until = gmdate('Y-m-d H:i:s', time() + $seconds);
        $this->markHealth($workerId, $alias, 'throttled', 'rate_throttle', null, $until);
        if ($sessionId !== null && $sessionId !== '') {
            $delay = $this->pdo->prepare(
                "UPDATE commands SET next_attempt_at = :until, updated_at = UTC_TIMESTAMP()
                 WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
            );
            $delay->execute(['until' => $until, 'session_id' => $sessionId]);
        }
    }

    public function handleAuthFailure(string $workerId, string $alias): void
    {
        $this->markHealth($workerId, $alias, 'auth_failed', 'auth_failure');
    }

    public function handleBillingDisabled(string $workerId, string $alias): void
    {
        $this->markHealth($workerId, $alias, 'unavailable', 'billing_disabled');
    }

    /**
     * @param array<string, mixed> $input
     * @return array<string, mixed>
     */
    public function acceptRehydration(string $sessionId, array $input): array
    {
        $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row)) {
            throw new \InvalidArgumentException('missing');
        }
        if ((int) ($row['rehydration_required'] ?? 0) !== 1) {
            throw new \InvalidArgumentException('rehydration_not_required');
        }
        if (!isset($input['expectedRevision']) || (int) $input['expectedRevision'] !== (int) $row['revision']) {
            throw new \RuntimeException('conflict');
        }
        if (!$this->isSafeBoundary($sessionId, null)) {
            throw new \InvalidArgumentException('rehydration_requires_safe_boundary');
        }
        $alias = is_string($input['profileAlias'] ?? null) && $input['profileAlias'] !== ''
            ? $input['profileAlias']
            : (string) ($row['failover_alias'] ?? '');
        $proposed = is_string($row['failover_alias'] ?? null) ? (string) $row['failover_alias'] : '';
        if ($alias === '' || ($proposed !== '' && $alias !== $proposed)) {
            throw new \InvalidArgumentException('invalid_profile');
        }
        $workerId = (string) $row['worker_id'];
        $candidate = $this->findByAlias($workerId, $alias);
        if ($candidate === null || (int) $candidate['enabled'] !== 1 || (string) $candidate['health'] !== 'ready') {
            throw new \InvalidArgumentException('invalid_profile');
        }
        $current = is_string($row['profile_alias'] ?? null) && $row['profile_alias'] !== ''
            ? (string) $row['profile_alias']
            : self::DEFAULT_ALIAS;
        $currentRow = $this->findByAlias($workerId, $current);
        if ($currentRow !== null && !$this->distinctPermittedAllowance($currentRow, $candidate)) {
            throw new \InvalidArgumentException('cross_account_aggregation_blocked');
        }
        $revision = (int) $row['revision'] + 1;
        $reseed = [];
        $ownTransaction = !$this->pdo->inTransaction();
        if ($ownTransaction) {
            $this->pdo->beginTransaction();
        }
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE sessions
                 SET profile_alias = :alias, native_session_ref = NULL, rehydration_required = 0, rehydration_reason = NULL,
                     context_loss = 1, failover_alias = NULL, state = 'queued', revision = :revision,
                     last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND revision = :expected"
            );
            $update->execute([
                'alias' => $alias,
                'revision' => $revision,
                'id' => $sessionId,
                'expected' => (int) $row['revision'],
            ]);
            if ($update->rowCount() !== 1) {
                throw new \RuntimeException('conflict');
            }
            $this->changes->append('session', $sessionId, $revision, 'rehydrated');
            $reseed = $this->recordReplacement($sessionId, $alias);
            $run = $this->pdo->prepare(
                "SELECT id, revision, cursor_json FROM workflow_runs WHERE session_id = :session_id AND status = 'paused_quota' ORDER BY updated_at DESC LIMIT 1"
            );
            $run->execute(['session_id' => $sessionId]);
            $paused = $run->fetch();
            if (is_array($paused)) {
                $cursor = json_decode((string) ($paused['cursor_json'] ?? '{}'), true);
                if (!is_array($cursor)) {
                    $cursor = [];
                }
                $cursor['rehydrated'] = true;
                $cursor['contextLoss'] = true;
                $cursor['reseed'] = $reseed;
                unset($cursor['quotaResetAt']);
                $runRevision = (int) $paused['revision'] + 1;
                $resume = $this->pdo->prepare(
                    "UPDATE workflow_runs SET status = 'running', cursor_json = :cursor_json, revision = :revision, updated_at = UTC_TIMESTAMP()
                     WHERE id = :id"
                );
                $resume->execute([
                    'cursor_json' => json_encode($cursor, JSON_UNESCAPED_SLASHES),
                    'revision' => $runRevision,
                    'id' => $paused['id'],
                ]);
                $this->changes->append('workflow_run', (string) $paused['id'], $runRevision, 'rehydrated');
            }
            if ($ownTransaction) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($ownTransaction && $this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return [
            'sessionId' => $sessionId,
            'profileAlias' => $alias,
            'nativeSessionRef' => null,
            'contextLoss' => true,
            'replacement' => true,
            'revision' => $revision,
            'reseed' => $reseed,
        ];
    }

    public function assertQuotaResumeAllowed(string $sessionId): void
    {
        $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row)) {
            throw new \InvalidArgumentException('missing');
        }
        if ((int) ($row['rehydration_required'] ?? 0) === 1) {
            throw new \InvalidArgumentException('rehydration_required');
        }
        $workerId = (string) $row['worker_id'];
        $this->restoreDueAllowances($workerId);
        $alias = $this->selectDispatchAlias($workerId);
        $this->assertDispatchAllowed($workerId, $alias, CapabilityCatalogue::DEFAULT_MODEL, 'standard', null, $sessionId);
    }

    public function assertManualQuotaSwitch(string $workerId, string $currentAlias, string $nextAlias, string $sessionId): void
    {
        if (!$this->isSafeBoundary($sessionId, null)) {
            throw new \InvalidArgumentException('profile_requires_idle');
        }
        $currentRow = $this->findByAlias($workerId, $currentAlias);
        $candidate = $this->findByAlias($workerId, $nextAlias);
        if ($currentRow !== null && $candidate !== null && !$this->distinctPermittedAllowance($currentRow, $candidate)) {
            throw new \InvalidArgumentException('cross_account_aggregation_blocked');
        }
    }

    public function completeManualQuotaSwitch(string $sessionId, string $nextAlias, string $previousAlias): void
    {
        $session = $this->pdo->prepare('SELECT * FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $row = $session->fetch();
        if (!is_array($row) || (string) $row['state'] !== 'quota_blocked') {
            return;
        }
        if ((int) ($row['rehydration_required'] ?? 0) === 1) {
            throw new \InvalidArgumentException('rehydration_required');
        }
        $this->assertManualQuotaSwitch((string) $row['worker_id'], $previousAlias, $nextAlias, $sessionId);
        $this->recordReplacement($sessionId, $nextAlias);
        $queued = $this->pdo->prepare(
            "SELECT COUNT(*) FROM commands WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
        );
        $queued->execute(['session_id' => $sessionId]);
        $nextState = (int) $queued->fetchColumn() > 0 ? 'queued' : 'idle';
        $revision = (int) $row['revision'] + 1;
        $update = $this->pdo->prepare(
            "UPDATE sessions
             SET native_session_ref = NULL, context_loss = 1, rehydration_required = 0, rehydration_reason = NULL,
                 failover_alias = NULL, state = :state, revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
             WHERE id = :id"
        );
        $update->execute(['state' => $nextState, 'revision' => $revision, 'id' => $sessionId]);
        $this->changes->append('session', $sessionId, $revision, 'manual_profile_switch');
    }

    public function releaseExpiredThrottles(?string $workerId): void
    {
        $sql = "SELECT id, revision FROM credentials_metadata
                WHERE health = 'throttled' AND throttle_until IS NOT NULL AND throttle_until <= UTC_TIMESTAMP()";
        $params = [];
        if ($workerId !== null && $workerId !== '') {
            $sql .= ' AND worker_id = :worker_id';
            $params['worker_id'] = $workerId;
        }
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        foreach ($statement->fetchAll() ?: [] as $row) {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE credentials_metadata
                 SET health = 'ready', blocked_reason = NULL, throttle_until = NULL, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND health = 'throttled'"
            );
            $update->execute(['revision' => $revision, 'id' => $row['id']]);
            if ($update->rowCount() === 1) {
                $this->changes->append('credential', (string) $row['id'], $revision, 'ready');
            }
        }
    }

    public function releaseConfirmedQuotaPauses(): void
    {
        $this->releaseExpiredThrottles(null);
        $this->restoreDueAllowances(null);
        $sessions = $this->pdo->query(
            "SELECT id, worker_id, profile_alias, revision FROM sessions
             WHERE state = 'quota_blocked' AND rehydration_required = 0
             ORDER BY updated_at DESC, id DESC
             LIMIT 200"
        );
        foreach ($sessions !== false ? $sessions->fetchAll() : [] as $row) {
            if (!is_array($row)) {
                continue;
            }
            $pausedRun = $this->pdo->prepare(
                "SELECT COUNT(*) FROM workflow_runs WHERE session_id = :session_id AND status = 'paused_quota'"
            );
            $pausedRun->execute(['session_id' => $row['id']]);
            if ((int) $pausedRun->fetchColumn() > 0) {
                continue;
            }
            if (!$this->dispatchAvailable((string) $row['worker_id'], CapabilityCatalogue::DEFAULT_MODEL, 'standard', null, (string) $row['id'])) {
                continue;
            }
            try {
                $alias = $this->selectDispatchAlias((string) $row['worker_id']);
            } catch (\InvalidArgumentException) {
                continue;
            }
            $this->prepareDispatchIdentity((string) $row['id'], $alias);
            $this->rewriteQueuedDispatchAlias((string) $row['id'], $alias);
            $queued = $this->pdo->prepare(
                "SELECT COUNT(*) FROM commands WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
            );
            $queued->execute(['session_id' => $row['id']]);
            $nextState = (int) $queued->fetchColumn() > 0 ? 'queued' : 'idle';
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE sessions SET state = :state, revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state = 'quota_blocked' AND rehydration_required = 0"
            );
            $update->execute(['state' => $nextState, 'revision' => $revision, 'id' => $row['id']]);
            if ($update->rowCount() === 1) {
                $this->changes->append('session', (string) $row['id'], $revision, 'quota_reset_retry');
            }
        }
    }

    public function restoreDueAllowances(?string $workerId): void
    {
        $sql = "SELECT * FROM credentials_metadata
                WHERE health = 'exhausted' AND reset_at IS NOT NULL AND reset_at <> '' AND reset_at <= UTC_TIMESTAMP()";
        $params = [];
        if ($workerId !== null && $workerId !== '') {
            $sql .= ' AND worker_id = :worker_id';
            $params['worker_id'] = $workerId;
        }
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        foreach ($statement->fetchAll() ?: [] as $row) {
            if (is_array($row)) {
                $this->restoreAllowanceReady($row);
            }
        }
    }

    public function restoreAllowanceIfResetDue(string $workerId, string $alias, ?string $sessionId = null): bool
    {
        $resetAt = $this->confirmedResetAt($workerId, $alias, $sessionId);
        if ($resetAt === null) {
            return false;
        }
        $when = strtotime(str_contains($resetAt, 'T') || str_ends_with($resetAt, 'Z') ? $resetAt : $resetAt . ' UTC');
        if ($when === false || $when > time()) {
            return false;
        }
        $row = $this->findByAlias($workerId, $alias);
        if ($row === null) {
            return false;
        }
        $this->restoreAllowanceReady($row);
        $restored = $this->findByAlias($workerId, $alias);
        return is_array($restored) && (string) ($restored['health'] ?? '') === 'ready';
    }

    public function retryOnConfirmedResetAllowed(string $workerId, string $alias): bool
    {
        $row = $this->findByAlias($workerId, $alias);
        return is_array($row) && (int) ($row['retry_on_confirmed_reset'] ?? 0) === 1;
    }

    /** @return array<string, int> */
    public function healthSummary(?string $workerId): array
    {
        $summary = [];
        foreach (self::HEALTH as $state) {
            $summary[$state] = 0;
        }
        if ($workerId === null || $workerId === '') {
            return $summary;
        }
        $statement = $this->pdo->prepare('SELECT health, COUNT(*) AS total FROM credentials_metadata WHERE worker_id = :worker_id GROUP BY health');
        $statement->execute(['worker_id' => $workerId]);
        foreach ($statement->fetchAll() ?: [] as $row) {
            $health = (string) $row['health'];
            if (isset($summary[$health])) {
                $summary[$health] = (int) $row['total'];
            }
        }
        return $summary;
    }

    private function isSafeBoundary(string $sessionId, ?string $exceptTurnId): bool
    {
        $sql = "SELECT COUNT(*) FROM turns
                WHERE session_id = :session_id
                  AND status IN ('claimed', 'dispatching', 'running', 'waiting_interaction')";
        $params = ['session_id' => $sessionId];
        if ($exceptTurnId !== null && $exceptTurnId !== '') {
            $sql .= ' AND id <> :turn_id';
            $params['turn_id'] = $exceptTurnId;
        }
        $statement = $this->pdo->prepare($sql);
        $statement->execute($params);
        if ((int) $statement->fetchColumn() > 0) {
            return false;
        }
        $uncertain = $this->pdo->prepare(
            "SELECT COUNT(*) FROM commands
             WHERE session_id = :session_id AND status IN ('recovering', 'uncertain')"
        );
        $uncertain->execute(['session_id' => $sessionId]);
        return (int) $uncertain->fetchColumn() === 0;
    }

    private function markUncertain(string $sessionId, string $reason): void
    {
        $session = $this->pdo->prepare('SELECT revision FROM sessions WHERE id = :id');
        $session->execute(['id' => $sessionId]);
        $revision = (int) $session->fetchColumn() + 1;
        $update = $this->pdo->prepare(
            "UPDATE sessions SET state = 'recovering', revision = :revision, last_activity_at = UTC_TIMESTAMP(), updated_at = UTC_TIMESTAMP()
             WHERE id = :id"
        );
        $update->execute(['revision' => $revision, 'id' => $sessionId]);
        $this->changes->append('session', $sessionId, $revision, $reason);
    }

    private function eligibleFailover(string $workerId, string $currentAlias, string $model): ?string
    {
        $current = $this->findByAlias($workerId, $currentAlias);
        if ($current === null || (int) ($current['permit_failover'] ?? 0) !== 1) {
            return null;
        }
        if ((int) ($current['allowance_known'] ?? 0) !== 1 || !is_string($current['account_allowance_ref'] ?? null) || $current['account_allowance_ref'] === '') {
            return null;
        }
        $group = is_string($current['policy_group'] ?? null) ? (string) $current['policy_group'] : '';
        if ($group === '') {
            return null;
        }
        $statement = $this->pdo->prepare(
            "SELECT * FROM credentials_metadata
             WHERE worker_id = :worker_id AND alias <> :alias AND enabled = 1 AND health = 'ready'
               AND permit_failover = 1 AND policy_group = :policy_group
             ORDER BY priority ASC, alias ASC"
        );
        $statement->execute(['worker_id' => $workerId, 'alias' => $currentAlias, 'policy_group' => $group]);
        foreach ($statement->fetchAll() ?: [] as $candidate) {
            if (!$this->distinctPermittedAllowance($current, $candidate)) {
                continue;
            }
            $models = json_decode((string) $candidate['permitted_models_json'], true);
            $allowed = is_array($models) ? $models : CapabilityCatalogue::MODELS;
            if (!in_array($model, $allowed, true)) {
                continue;
            }
            if ((int) $candidate['allow_fast'] === 1 && (int) $current['allow_fast'] !== 1) {
                continue;
            }
            if ((int) $candidate['allow_paid_third_party'] === 1 && (int) $current['allow_paid_third_party'] !== 1) {
                continue;
            }
            return (string) $candidate['alias'];
        }
        return null;
    }

    /** @param array<string, mixed> $current @param array<string, mixed> $candidate */
    private function distinctPermittedAllowance(array $current, array $candidate): bool
    {
        if ((int) ($candidate['allowance_known'] ?? 0) !== 1 || !is_string($candidate['account_allowance_ref'] ?? null) || $candidate['account_allowance_ref'] === '') {
            return false;
        }
        if ((int) ($current['allowance_known'] ?? 0) !== 1 || !is_string($current['account_allowance_ref'] ?? null)) {
            return false;
        }
        return (string) $current['account_allowance_ref'] !== (string) $candidate['account_allowance_ref'];
    }

    private function ensureCachedLogin(string $workerId): void
    {
        if ($this->findByAlias($workerId, self::DEFAULT_ALIAS) !== null) {
            return;
        }
        $this->upsertPublished($workerId, [
            'alias' => self::DEFAULT_ALIAS,
            'method' => 'cached_login',
            'maskedIdentifier' => 'cached Grok login',
            'health' => 'ready',
            'enabled' => true,
            'permittedModels' => CapabilityCatalogue::MODELS,
            'remainingQuotaStatus' => 'unknown',
        ]);
    }

    private function normalizedResetAt(?string $resetAt): ?string
    {
        if ($resetAt === null || $resetAt === '') {
            return null;
        }
        $when = strtotime($resetAt);
        return $when === false ? null : gmdate('Y-m-d H:i:s', $when);
    }

    private function confirmedResetAt(string $workerId, string $alias, ?string $sessionId): ?string
    {
        $row = $this->findByAlias($workerId, $alias);
        if (is_array($row) && is_string($row['reset_at'] ?? null) && $row['reset_at'] !== '') {
            return (string) $row['reset_at'];
        }
        if ($sessionId === null || $sessionId === '') {
            return null;
        }
        $statement = $this->pdo->prepare(
            'SELECT result_json FROM commands WHERE session_id = :session_id ORDER BY updated_at DESC, id DESC LIMIT 1'
        );
        $statement->execute(['session_id' => $sessionId]);
        $encoded = $statement->fetchColumn();
        $result = is_string($encoded) ? json_decode($encoded, true) : null;
        if (!is_array($result)) {
            return null;
        }
        $classified = \Agentator\Server\Queue\FailureClassifier::classify($result);
        return $classified['class'] === 'quota_exhausted' ? $classified['quotaResetAt'] : null;
    }

    /** @param array<string, mixed> $row */
    private function restoreAllowanceReady(array $row): void
    {
        $targets = [$row];
        if ((int) ($row['allowance_known'] ?? 0) === 1 && is_string($row['account_allowance_ref'] ?? null) && $row['account_allowance_ref'] !== '') {
            $siblings = $this->pdo->prepare(
                "SELECT * FROM credentials_metadata
                 WHERE worker_id = :worker_id AND allowance_known = 1 AND account_allowance_ref = :ref AND health = 'exhausted'"
            );
            $siblings->execute(['worker_id' => $row['worker_id'], 'ref' => $row['account_allowance_ref']]);
            $targets = $siblings->fetchAll() ?: [$row];
        }
        foreach ($targets as $target) {
            if (!is_array($target) || (string) ($target['health'] ?? '') !== 'exhausted') {
                continue;
            }
            $revision = (int) $target['revision'] + 1;
            $update = $this->pdo->prepare(
                "UPDATE credentials_metadata
                 SET health = 'ready', blocked_reason = NULL, reset_at = NULL, revision = :revision, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND health = 'exhausted'"
            );
            $update->execute(['revision' => $revision, 'id' => $target['id']]);
            if ($update->rowCount() === 1) {
                $this->changes->append('credential', (string) $target['id'], $revision, 'ready');
            }
        }
    }

    /** @return array<string, mixed> */
    private function boundedReseed(string $sessionId): array
    {
        $last = $this->pdo->prepare(
            "SELECT id FROM turns WHERE session_id = :session_id AND status = 'succeeded' ORDER BY created_at DESC, id DESC LIMIT 1"
        );
        $last->execute(['session_id' => $sessionId]);
        $lastTurn = $last->fetchColumn();
        $queued = $this->pdo->prepare(
            "SELECT COUNT(*) FROM commands WHERE session_id = :session_id AND status = 'queued' AND type IN ('session.turn', 'workflow.prompt')"
        );
        $queued->execute(['session_id' => $sessionId]);
        $plan = $this->pdo->prepare(
            'SELECT cursor_json FROM workflow_runs WHERE session_id = :session_id ORDER BY updated_at DESC LIMIT 1'
        );
        $plan->execute(['session_id' => $sessionId]);
        $cursor = json_decode((string) ($plan->fetchColumn() ?: '{}'), true);
        $planRefs = [];
        if (is_array($cursor)) {
            foreach (['planPath', 'planRef', 'artifact'] as $key) {
                if (isset($cursor[$key]) && is_string($cursor[$key]) && $cursor[$key] !== '') {
                    $planRefs[] = substr($cursor[$key], 0, 191);
                }
            }
        }
        return [
            'lastCompletedTurnId' => is_string($lastTurn) && $lastTurn !== '' ? $lastTurn : null,
            'planRefs' => $planRefs,
            'queuedCount' => (int) $queued->fetchColumn(),
            'contextLoss' => true,
            'replacement' => true,
        ];
    }

    /** @return array<string, mixed> */
    private function recordReplacement(string $sessionId, string $alias): array
    {
        $open = $this->pdo->prepare(
            "SELECT id, revision FROM interactions WHERE session_id = :session_id AND state IN ('pending', 'answered', 'delivering')"
        );
        $open->execute(['session_id' => $sessionId]);
        foreach ($open->fetchAll() ?: [] as $interaction) {
            $update = $this->pdo->prepare(
                "UPDATE interactions SET state = 'stale', stale_reason = 'interaction_runtime_lost',
                     revision = revision + 1, updated_at = UTC_TIMESTAMP()
                 WHERE id = :id AND state IN ('pending', 'answered', 'delivering')"
            );
            $update->execute(['id' => $interaction['id']]);
            if ($update->rowCount() === 1) {
                $this->changes->append('interaction', (string) $interaction['id'], (int) $interaction['revision'] + 1, 'stale');
            }
        }
        $reseed = $this->boundedReseed($sessionId);
        $sequence = $this->pdo->prepare('SELECT COALESCE(MAX(sequence), 0) + 1 FROM messages WHERE session_id = :session_id');
        $sequence->execute(['session_id' => $sessionId]);
        $content = 'Replacement native session onto ' . $alias . '. Context and cache were lost. Last completed turn: '
            . ($reseed['lastCompletedTurnId'] ?? 'none') . '. Plan refs: '
            . ($reseed['planRefs'] === [] ? 'none' : implode(', ', $reseed['planRefs']))
            . '. Queued jobs retained: ' . (string) $reseed['queuedCount'] . '. Stale approvals were not replayed.';
        $insert = $this->pdo->prepare(
            'INSERT INTO messages
             (id, session_id, sequence, role, origin, content, attachment_refs, client_message_id, payload_hash, turn_id, final_status, created_at)
             VALUES
             (:id, :session_id, :sequence, :role, :origin, :content, NULL, NULL, NULL, NULL, :final_status, UTC_TIMESTAMP())'
        );
        $messageId = Ids::uuid();
        $insert->execute([
            'id' => $messageId,
            'session_id' => $sessionId,
            'sequence' => (int) $sequence->fetchColumn(),
            'role' => 'assistant',
            'origin' => 'system',
            'content' => substr($content, 0, 800),
            'final_status' => 'succeeded',
        ]);
        $this->changes->append('message', $messageId, 1, 'rehydrated');
        return $reseed;
    }
}
