<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

use Agentator\Server\Auth\AuthMiddleware;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;

final class App
{
    public function __construct(private Config $config, private string $migrationsDir)
    {
    }

    /** @param array<string, string> $headers */
    public function handle(string $method, string $path, array $headers = [], ?string $rawBody = null): ApiResult
    {
        $requestId = RequestId::create();
        $method = strtoupper($method);

        try {
            $body = $rawBody ?? BodyReader::read($this->config->jsonBodyMaxBytes());
        } catch (\LengthException) {
            return Envelope::failure('invalid', 'JSON body exceeds the configured cap', false, $requestId);
        }

        if (strlen($body) > $this->config->jsonBodyMaxBytes()) {
            return Envelope::failure('invalid', 'JSON body exceeds the configured cap', false, $requestId);
        }

        if ($body !== '') {
            if (!JsonBody::isJsonContentType(Headers::get($headers, 'Content-Type'))) {
                return Envelope::failure('invalid', 'JSON requests require Content-Type application/json', false, $requestId);
            }
            if (JsonBody::parse($body) === null) {
                return Envelope::failure('invalid', 'JSON body is invalid', false, $requestId);
            }
        }

        if ($this->isMutation($method) && Idempotency::keyFromHeaders($headers) === null) {
            return Envelope::failure('invalid', 'Mutations require an Idempotency-Key header', false, $requestId);
        }

        if ($method === 'GET' && $path === '/api/v1/health') {
            return $this->health($requestId);
        }

        if (str_starts_with($path, '/api/v1/worker/')) {
            if (!AuthMiddleware::workerAuthenticated()) {
                return Envelope::failure('auth', 'Worker authentication is not available yet', false, $requestId);
            }
        } elseif (str_starts_with($path, '/api/v1/') && $path !== '/api/v1/health') {
            if (!AuthMiddleware::browserAuthenticated()) {
                return Envelope::failure('auth', 'Browser authentication is not available yet', false, $requestId);
            }
        }

        return Envelope::failure('missing', 'Route not found', false, $requestId);
    }

    private function health(string $requestId): ApiResult
    {
        $configOk = $this->config->isValid();
        $databaseOk = $configOk && Database::ping($this->config);

        if ($databaseOk) {
            try {
                $migrator = new Migrator(Database::connect($this->config), $this->migrationsDir);
                if ($migrator->currentVersion() === null) {
                    $databaseOk = false;
                }
            } catch (\Throwable) {
                $databaseOk = false;
            }
        }

        $ok = $configOk && $databaseOk;
        $payload = Envelope::success([
            'status' => $ok ? 'ok' : 'degraded',
            'schemaVersion' => Envelope::SCHEMA_VERSION,
            'database' => $databaseOk ? 'reachable' : 'unreachable',
            'config' => $configOk ? 'ok' : 'invalid',
        ], $requestId);

        return new ApiResult($payload, $ok ? 200 : 503, $requestId);
    }

    private function isMutation(string $method): bool
    {
        return in_array($method, ['POST', 'PUT', 'PATCH', 'DELETE'], true);
    }
}
