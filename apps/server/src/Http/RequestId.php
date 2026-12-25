<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class RequestId
{
    public static function create(): string
    {
        return 'req_' . bin2hex(random_bytes(8));
    }
}
