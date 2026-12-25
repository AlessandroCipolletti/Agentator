<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class ApiResult
{
    /** @param array<string, mixed> $payload */
    public function __construct(
        public array $payload,
        public int $status,
        public string $requestId,
    ) {
    }
}
