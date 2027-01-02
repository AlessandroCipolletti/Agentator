<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class DevServerLog
{
    public static function isBuiltinNoise(string $line): bool
    {
        return preg_match('/\] (?:\d{1,3}\.){3}\d{1,3}:\d+ (?:Accepted|Closing)\s*$/', $line) === 1;
    }
}
