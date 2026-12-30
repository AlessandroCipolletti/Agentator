<?php

declare(strict_types=1);

namespace Agentator\Server\Session;

use Agentator\Server\Queue\ChangeLog;
use PDO;

final class CapabilityCatalogue
{
    public const REVISION = 1;
    public const DEFAULT_MODEL = 'grok-4.7';
    public const DEFAULT_MODE = 'agent';
    public const DEFAULT_SPEED = 'standard';
    public const PINNED_PROVIDER_VERSION = '2.0.21';
    public const MODELS = ['grok-4.7', 'grok-4.6', 'composer-2.5'];
    public const TEST_MODELS = ['fixture'];
    public const MODES = ['agent', 'plan'];
    public const SPEEDS = ['standard', 'fast'];
    public const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
    private const LEGACY_FULL_MODELS = ['grok-4.7', 'grok-4.6'];

    public function __construct(private PDO $pdo, private ?ChangeLog $changes = null)
    {
    }

    /** @return array{id: string, included: bool, speeds: list<string>, efforts: list<string>} */
    public static function modelCapabilities(string $id): array
    {
        if ($id === 'composer-2.5') {
            return ['id' => $id, 'included' => true, 'speeds' => ['standard', 'fast'], 'efforts' => []];
        }
        return ['id' => $id, 'included' => true, 'speeds' => ['standard', 'fast'], 'efforts' => self::EFFORTS];
    }

    /** @param list<string> $permitted */
    public static function profileAllowsModel(array $permitted, string $model): bool
    {
        if (in_array($model, $permitted, true)) {
            return true;
        }
        return in_array($model, self::MODELS, true)
            && count(array_intersect(self::LEGACY_FULL_MODELS, $permitted)) === 2
            && !in_array('composer-2.5', $permitted, true);
    }

    /** @return array<string, mixed> */
    public static function pinned(): array
    {
        return [
            'revision' => self::REVISION,
            'source' => 'pinned-allowlist-steps-01-03',
            'providerVersion' => self::PINNED_PROVIDER_VERSION,
            'defaultModel' => self::DEFAULT_MODEL,
            'defaultMode' => self::DEFAULT_MODE,
            'defaultSpeed' => self::DEFAULT_SPEED,
            'models' => [
                self::modelCapabilities('grok-4.7'),
                self::modelCapabilities('grok-4.6'),
                self::modelCapabilities('composer-2.5'),
            ],
            'modes' => [
                ['id' => 'agent', 'nativeId' => 'default', 'kind' => 'native'],
                ['id' => 'plan', 'nativeId' => 'plan', 'kind' => 'native'],
            ],
            'speedExposed' => true,
            'effortExposed' => true,
            'limitations' => [
                'context window is not a launch option on the installed runtime',
                'composer-2.5 has no effort levels',
                'third-party models are not offered',
                'fixture is test-only and is not a production model',
            ],
            'schemaVersion' => 1,
        ];
    }

    /** @return array<string, mixed> */
    public function current(?string $workerId): array
    {
        if ($workerId === null || $workerId === '') {
            return self::pinned();
        }
        $statement = $this->pdo->prepare(
            'SELECT revision, snapshot_json FROM capability_snapshots WHERE worker_id = :worker_id LIMIT 1'
        );
        $statement->execute(['worker_id' => $workerId]);
        $row = $statement->fetch();
        if (!is_array($row)) {
            return self::pinned();
        }
        $snapshot = json_decode((string) $row['snapshot_json'], true);
        if (!is_array($snapshot)) {
            return self::pinned();
        }
        return self::sanitize($snapshot, (int) $row['revision']);
    }

    /**
     * @param array<string, mixed> $snapshot
     * @return array<string, mixed>
     */
    public function publish(string $workerId, array $snapshot): array
    {
        $clean = self::sanitize($snapshot, isset($snapshot['revision']) ? (int) $snapshot['revision'] : self::REVISION);
        $encoded = json_encode($clean, JSON_UNESCAPED_SLASHES);
        if ($encoded === false || strlen($encoded) > 8000) {
            throw new \InvalidArgumentException('oversized_capability');
        }
        $this->pdo->beginTransaction();
        try {
            $statement = $this->pdo->prepare(
                'INSERT INTO capability_snapshots (worker_id, revision, snapshot_json, updated_at)
                 VALUES (:worker_id, :revision, :snapshot_json, UTC_TIMESTAMP())
                 ON DUPLICATE KEY UPDATE revision = :revision_update, snapshot_json = :snapshot_update, updated_at = UTC_TIMESTAMP()'
            );
            $statement->execute([
                'worker_id' => $workerId,
                'revision' => $clean['revision'],
                'snapshot_json' => $encoded,
                'revision_update' => $clean['revision'],
                'snapshot_update' => $encoded,
            ]);
            $this->changes?->append('capability', $workerId, (int) $clean['revision'], 'published');
            $this->pdo->commit();
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $clean;
    }

    /**
     * @param array<string, mixed> $input
     * @param array<string, mixed> $catalogue
     * @return array{mode: string, modelId: string, speed: string, effort: ?string, catalogueRevision: int}
     */
    public static function validateSelection(array $input, array $catalogue, bool $allowFixture = true): array
    {
        $selection = isset($input['selection']) && is_array($input['selection']) ? $input['selection'] : [];
        $kind = isset($selection['kind']) && is_string($selection['kind']) ? $selection['kind'] : 'native';
        if ($kind === 'workflow') {
            throw new \InvalidArgumentException('invalid_workflow');
        }
        if ($kind !== 'native') {
            throw new \InvalidArgumentException('invalid_selection');
        }
        $mode = isset($selection['mode']) && is_string($selection['mode']) ? $selection['mode'] : self::DEFAULT_MODE;
        $allowedModes = [];
        foreach (($catalogue['modes'] ?? []) as $item) {
            if (is_array($item) && isset($item['id']) && is_string($item['id'])) {
                $allowedModes[] = $item['id'];
            }
        }
        if ($allowedModes === []) {
            $allowedModes = self::MODES;
        }
        if (!in_array($mode, $allowedModes, true) || !in_array($mode, self::MODES, true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }

        $model = isset($input['model']) && is_array($input['model']) ? $input['model'] : [];
        $modelId = isset($model['id']) && is_string($model['id']) && trim($model['id']) !== ''
            ? substr(trim($model['id']), 0, 64)
            : (string) ($catalogue['defaultModel'] ?? self::DEFAULT_MODEL);
        $allowedModels = [];
        foreach (($catalogue['models'] ?? []) as $item) {
            if (is_array($item) && isset($item['id']) && is_string($item['id'])) {
                $allowedModels[] = $item['id'];
            }
        }
        if ($allowedModels === []) {
            $allowedModels = self::MODELS;
        }
        $accepted = $allowedModels;
        if ($allowFixture) {
            $accepted = array_values(array_unique([...$accepted, ...self::TEST_MODELS]));
        }
        if (!in_array($modelId, $accepted, true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if ($modelId !== 'fixture' && !in_array($modelId, self::MODELS, true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }

        $speed = isset($model['speed']) && is_string($model['speed']) && trim($model['speed']) !== ''
            ? substr(trim($model['speed']), 0, 32)
            : self::DEFAULT_SPEED;
        if (!in_array($speed, self::SPEEDS, true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        $effort = isset($model['effort']) && is_string($model['effort']) ? trim($model['effort']) : '';
        $capabilities = $modelId === 'fixture' ? ['efforts' => []] : self::modelCapabilities($modelId);
        if ($effort !== '' && !in_array($effort, $capabilities['efforts'], true)) {
            throw new \InvalidArgumentException('unsupported_capability');
        }
        if (isset($input['catalogueRevision']) && (int) $input['catalogueRevision'] !== (int) ($catalogue['revision'] ?? self::REVISION)) {
            throw new \InvalidArgumentException('stale_catalogue');
        }

        return [
            'mode' => $mode,
            'modelId' => $modelId,
            'speed' => $speed,
            'effort' => $effort === '' ? null : $effort,
            'catalogueRevision' => (int) ($catalogue['revision'] ?? self::REVISION),
        ];
    }

    /**
     * @param array<string, mixed> $snapshot
     * @return array<string, mixed>
     */
    public static function sanitize(array $snapshot, int $revision): array
    {
        $pinned = self::pinned();
        $models = [];
        foreach (($snapshot['models'] ?? []) as $item) {
            $id = is_array($item) && isset($item['id']) && is_string($item['id']) ? $item['id'] : (is_string($item) ? $item : '');
            if (in_array($id, self::MODELS, true)) {
                $models[] = self::modelCapabilities($id);
            }
        }
        if ($models === []) {
            $models = $pinned['models'];
        } else {
            $present = array_column($models, 'id');
            foreach (self::MODELS as $id) {
                if (!in_array($id, $present, true) && count(array_intersect(self::LEGACY_FULL_MODELS, $present)) === 2) {
                    $models[] = self::modelCapabilities($id);
                }
            }
        }
        $modes = [];
        foreach (($snapshot['modes'] ?? []) as $item) {
            $id = is_array($item) && isset($item['id']) && is_string($item['id']) ? $item['id'] : (is_string($item) ? $item : '');
            if (in_array($id, self::MODES, true)) {
                $modes[] = ['id' => $id, 'nativeId' => $id === 'plan' ? 'plan' : 'default', 'kind' => 'native'];
            }
        }
        if ($modes === []) {
            $modes = $pinned['modes'];
        }
        $providerVersion = isset($snapshot['providerVersion']) && is_string($snapshot['providerVersion'])
            ? substr(trim($snapshot['providerVersion']), 0, 32)
            : '';
        $clean = [
            'revision' => max(1, $revision),
            'source' => isset($snapshot['source']) && is_string($snapshot['source'])
                ? substr($snapshot['source'], 0, 80)
                : 'worker-probe',
            'defaultModel' => self::DEFAULT_MODEL,
            'defaultMode' => self::DEFAULT_MODE,
            'defaultSpeed' => self::DEFAULT_SPEED,
            'models' => $models,
            'modes' => $modes,
            'speedExposed' => true,
            'effortExposed' => true,
            'limitations' => $pinned['limitations'],
            'schemaVersion' => 1,
        ];
        if ($providerVersion === self::PINNED_PROVIDER_VERSION) {
            $clean['providerVersion'] = $providerVersion;
        }
        return $clean;
    }
}
