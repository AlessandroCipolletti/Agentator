<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

use Agentator\Server\Auth\Cookies;
use Agentator\Server\Auth\WorkerAuth;
use Agentator\Server\Credential\CredentialService;
use Agentator\Server\Persistence\Migrator;
use Agentator\Server\Push\PushService;
use Agentator\Server\Session\CapabilityCatalogue;
use Agentator\Server\Workspace\InventoryService;
use PDO;

final class DiagnosticsService
{
    public function __construct(
        private Config $config,
        private PDO $pdo,
        private Migrator $migrator,
        private WorkerAuth $workers,
        private InventoryService $inventory,
        private CapabilityCatalogue $capabilities,
        private CredentialService $credentials,
        private PushService $push,
    ) {
    }

    /**
     * @param array<string, mixed> $server
     * @return array<string, mixed>
     */
    public function snapshot(array $server): array
    {
        $configOk = $this->config->isValid();
        $https = Cookies::requestIsHttps($server);
        $migration = $this->migrator->currentVersion();
        $worker = $this->workers->primaryWorker();
        $enrolled = is_array($worker) && (($worker['status'] ?? '') === 'enrolled');
        $workerId = $enrolled ? (string) $worker['id'] : null;
        $inventory = $workerId !== null ? $this->inventory->workspaceSummary($workerId) : [];
        $inventoryOk = $inventory !== [] && isset($inventory['inventoryRevision']) && is_string($inventory['lastInventoryAt'] ?? null);
        $scopeOk = $inventoryOk && is_string($inventory['rootRef'] ?? null) && $inventory['rootRef'] !== '';
        $catalogue = $this->capabilities->current($workerId);
        $models = [];
        foreach (($catalogue['models'] ?? []) as $item) {
            if (is_array($item) && isset($item['id']) && is_string($item['id'])) {
                $models[] = $item['id'];
            }
        }
        $snapshotOk = $this->workerSnapshotHasVerifiedModel($workerId);
        $providerVersion = $this->workerSnapshotProviderVersion($workerId);
        $providerOk = $snapshotOk && $providerVersion === CapabilityCatalogue::PINNED_PROVIDER_VERSION;
        $capabilitiesOk = $providerOk && $models !== [] && in_array('grok-4.7', $models, true);
        $profiles = $workerId !== null ? $this->credentials->publicList($workerId, []) : ['items' => []];
        $billingItems = [];
        foreach (($profiles['items'] ?? []) as $item) {
            if (!is_array($item)) {
                continue;
            }
            $billingItems[] = [
                'alias' => $item['alias'] ?? null,
                'method' => $item['method'] ?? null,
                'health' => $item['health'] ?? 'unknown',
                'remainingQuotaStatus' => $item['remainingQuotaStatus'] ?? 'unknown',
            ];
        }
        $billingOk = $billingItems !== [];
        $pushOk = $this->push->vapidConfigured();
        $production = (string) $this->config->get('APP_ENV') === 'production';
        $httpsOk = $https || !$production;
        $checks = [
            'configuration' => $configOk ? 'ok' : 'missing',
            'https' => $https ? 'ok' : ($production ? 'missing' : 'local_http'),
            'enrollment' => $enrolled ? 'ok' : 'missing',
            'inventory' => $inventoryOk ? 'ok' : 'missing',
            'scope' => $scopeOk ? 'ok' : 'missing',
            'capabilities' => $capabilitiesOk ? 'ok' : 'missing',
            'provider' => $providerOk ? 'ok' : 'missing',
            'billing' => $billingOk ? 'ok' : 'missing',
            'models' => $capabilitiesOk ? 'ok' : 'missing',
            'migrations' => is_string($migration) && $migration !== '' ? 'ok' : 'missing',
            'push' => $pushOk ? 'ok' : 'missing',
        ];
        $required = ['configuration', 'enrollment', 'inventory', 'scope', 'capabilities', 'provider', 'billing', 'models', 'migrations', 'push'];
        if ($production) {
            $required[] = 'https';
        }
        $failed = [];
        foreach ($required as $name) {
            if (($checks[$name] ?? 'missing') !== 'ok' && !($name === 'https' && ($checks['https'] ?? '') === 'local_http')) {
                $failed[] = $name;
            }
        }
        if (!$httpsOk) {
            $failed[] = 'https';
        }
        $status = $failed === [] ? 'ok' : 'degraded';
        return [
            'status' => $status,
            'checks' => $checks,
            'failed' => array_values(array_unique($failed)),
            'https' => $https,
            'migration' => $migration,
            'worker' => $enrolled ? $this->workers->publicWorker($worker) : null,
            'inventory' => $inventoryOk ? [
                'revision' => $inventory['inventoryRevision'] ?? 0,
                'lastInventoryAt' => $inventory['lastInventoryAt'] ?? null,
                'rootRef' => $inventory['rootRef'] ?? null,
            ] : null,
            'models' => $models,
            'billing' => $billingItems,
            'push' => [
                'vapidConfigured' => $pushOk,
                'phoneDeliveryClaimed' => false,
            ],
            'providerVersion' => $providerOk ? $providerVersion : null,
            'schemaVersion' => 1,
        ];
    }

    private function workerSnapshotHasVerifiedModel(?string $workerId): bool
    {
        if ($workerId === null || $workerId === '') {
            return false;
        }
        $statement = $this->pdo->prepare(
            'SELECT snapshot_json FROM capability_snapshots WHERE worker_id = :worker_id LIMIT 1'
        );
        $statement->execute(['worker_id' => $workerId]);
        $raw = $statement->fetchColumn();
        if (!is_string($raw) || $raw === '') {
            return false;
        }
        $snapshot = json_decode($raw, true);
        if (!is_array($snapshot)) {
            return false;
        }
        foreach (($snapshot['models'] ?? []) as $item) {
            $id = is_array($item) && isset($item['id']) && is_string($item['id']) ? $item['id'] : (is_string($item) ? $item : '');
            if (in_array($id, CapabilityCatalogue::MODELS, true)) {
                return true;
            }
        }
        return false;
    }

    private function workerSnapshotProviderVersion(?string $workerId): ?string
    {
        if ($workerId === null || $workerId === '') {
            return null;
        }
        $statement = $this->pdo->prepare(
            'SELECT snapshot_json FROM capability_snapshots WHERE worker_id = :worker_id LIMIT 1'
        );
        $statement->execute(['worker_id' => $workerId]);
        $raw = $statement->fetchColumn();
        if (!is_string($raw) || $raw === '') {
            return null;
        }
        $snapshot = json_decode($raw, true);
        if (!is_array($snapshot) || !isset($snapshot['providerVersion']) || !is_string($snapshot['providerVersion'])) {
            return null;
        }
        $version = trim($snapshot['providerVersion']);
        return $version !== '' ? $version : null;
    }
}
