<?php

declare(strict_types=1);

namespace Agentator\Server\Credential;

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
        $sql .= ' ORDER BY alias ASC LIMIT ' . ($limit + 1);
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
        $allowFast = array_key_exists('allowFast', $input) ? (($input['allowFast'] ?? false) === true) : ((int) $row['allow_fast'] === 1);
        $allowPaid = array_key_exists('allowPaidThirdParty', $input) ? (($input['allowPaidThirdParty'] ?? false) === true) : ((int) $row['allow_paid_third_party'] === 1);
        if ($allowFast || $allowPaid) {
            if (($input['costWarningAccepted'] ?? false) !== true) {
                throw new \InvalidArgumentException('cost_warning_required');
            }
        }
        $priority = isset($input['priority']) ? max(1, min(1000, (int) $input['priority'])) : (int) $row['priority'];
        $group = array_key_exists('policyGroup', $input)
            ? (is_string($input['policyGroup']) && $input['policyGroup'] !== '' ? substr($input['policyGroup'], 0, 64) : null)
            : $row['policy_group'];
        $health = $enabled ? ((string) $row['health'] === 'disabled' ? 'unknown' : (string) $row['health']) : 'disabled';
        $this->pdo->beginTransaction();
        try {
            $revision = (int) $row['revision'] + 1;
            $update = $this->pdo->prepare(
                'UPDATE credentials_metadata
                 SET enabled = :enabled, permitted_models_json = :permitted_models_json, allow_fast = :allow_fast,
                     allow_paid_third_party = :allow_paid_third_party, priority = :priority, policy_group = :policy_group,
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
        if (in_array((string) $row['health'], ['unavailable', 'exhausted', 'throttled'], true)) {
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
        if (in_array((string) $row['health'], ['unavailable', 'exhausted', 'throttled'], true)) {
            throw new \InvalidArgumentException('profile_unavailable');
        }
        $permitted = json_decode((string) $row['permitted_models_json'], true);
        $allowed = is_array($permitted) ? $permitted : CapabilityCatalogue::MODELS;
        if ($model !== 'fixture' && !in_array($model, $allowed, true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if ($speed !== 'standard' && (int) $row['allow_fast'] !== 1) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if (is_string($effort) && trim($effort) !== '') {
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
            'speed' => ['standard'],
            'effort' => [],
        ];
        $existing = $this->findByAlias($workerId, $alias);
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
                'priority' => isset($profile['priority']) ? (int) $profile['priority'] : 100,
                'policy_group' => isset($profile['policyGroup']) && is_string($profile['policyGroup']) ? substr($profile['policyGroup'], 0, 64) : null,
                'usage_json' => $usage === null ? null : json_encode($usage, JSON_UNESCAPED_SLASHES),
                'reset_at' => $resetAt,
                'remaining_quota_status' => $remaining,
                'blocked_reason' => $blocked,
            ]);
            $this->changes->append('credential', $id, 1, 'published');
            return;
        }
        $revision = (int) $existing['revision'] + 1;
        $update = $this->pdo->prepare(
            'UPDATE credentials_metadata
             SET credential_method = :credential_method, masked_identifier = :masked_identifier, account_allowance_ref = :account_allowance_ref,
                 allowance_known = :allowance_known, capabilities_json = :capabilities_json, health = :health, enabled = :enabled,
                 last_check_at = UTC_TIMESTAMP(), usage_json = :usage_json, reset_at = :reset_at, remaining_quota_status = :remaining_quota_status,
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
            'usage_json' => $usage === null ? null : json_encode($usage, JSON_UNESCAPED_SLASHES),
            'reset_at' => $resetAt,
            'remaining_quota_status' => $remaining,
            'blocked_reason' => $blocked,
            'revision' => $revision,
            'id' => $existing['id'],
        ]);
        $this->changes->append('credential', (string) $existing['id'], $revision, 'published');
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
            'SELECT alias, enabled, permitted_models_json, allow_fast, allow_paid_third_party, priority, policy_group, revision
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
}
