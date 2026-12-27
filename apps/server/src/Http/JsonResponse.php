<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class JsonResponse
{
    public static function send(ApiResult $result, array $server = []): void
    {
        http_response_code($result->status);
        foreach (SecurityHeaders::forRequest($server) as $name => $value) {
            header($name . ': ' . $value);
        }
        header('X-Request-Id: ' . $result->requestId);
        foreach ($result->headers as $name => $value) {
            header($name . ': ' . $value);
        }
        foreach ($result->cookies as $cookie) {
            header('Set-Cookie: ' . $cookie, false);
        }
        if ($result->binary !== null) {
            echo $result->binary;
            return;
        }
        echo json_encode($result->payload, JSON_UNESCAPED_SLASHES);
    }
}
