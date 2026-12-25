<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

final class AuthMiddleware
{
    public function __construct(
        private SessionService $sessions,
        private WorkerAuth $workers,
    ) {
    }

    /**
     * @param array<string, string> $headers
     * @return array<string, mixed>|null
     */
    public function browserSession(array $headers): ?array
    {
        if ($this->hasWorkerCredentials($headers)) {
            return null;
        }
        return $this->sessions->authenticate(Cookies::read($headers));
    }

    /**
     * @param array<string, string> $headers
     * @return array<string, mixed>|null
     */
    public function worker(array $headers): ?array
    {
        if (Cookies::read($headers) !== null) {
            return null;
        }
        return $this->workers->authenticate($headers);
    }

    /** @param array<string, string> $headers */
    public function hasWorkerCredentials(array $headers): bool
    {
        foreach ($headers as $name => $value) {
            $lower = strtolower($name);
            if ($lower === 'x-worker-id' && $value !== '') {
                return true;
            }
            if ($lower === 'authorization' && str_starts_with(strtolower($value), 'bearer ')) {
                return true;
            }
        }
        return false;
    }
}
