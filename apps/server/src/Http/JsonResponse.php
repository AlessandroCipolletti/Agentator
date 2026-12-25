<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class JsonResponse
{
    public static function send(ApiResult $result): void
    {
        http_response_code($result->status);
        header('Content-Type: application/json; charset=utf-8');
        header('X-Content-Type-Options: nosniff');
        header('Cache-Control: no-store');
        header('X-Request-Id: ' . $result->requestId);
        echo json_encode($result->payload, JSON_UNESCAPED_SLASHES);
    }
}
