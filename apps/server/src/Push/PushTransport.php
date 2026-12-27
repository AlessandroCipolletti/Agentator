<?php

declare(strict_types=1);

namespace Agentator\Server\Push;

interface PushTransport
{
    /**
     * @return array{status: int, ok: bool, expired: bool, retryable: bool, result: string}
     */
    public function send(string $endpoint, string $p256dh, string $auth, string $payload): array;
}
