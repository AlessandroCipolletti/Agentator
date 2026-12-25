<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class BodyReader
{
    public static function read(int $maxBytes): string
    {
        $raw = file_get_contents('php://input', false, null, 0, $maxBytes + 1);
        if ($raw === false) {
            return '';
        }
        if (strlen($raw) > $maxBytes) {
            throw new \LengthException('JSON body exceeds the configured cap');
        }
        return $raw;
    }
}
