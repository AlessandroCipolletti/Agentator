<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class ApiResult
{
    /**
     * @param array<string, mixed> $payload
     * @param list<string> $cookies
     * @param array<string, string> $headers
     */
    public function __construct(
        public array $payload,
        public int $status,
        public string $requestId,
        public array $cookies = [],
        public array $headers = [],
        public ?string $binary = null,
    ) {
    }
}
