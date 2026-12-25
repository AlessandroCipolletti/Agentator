<?php

declare(strict_types=1);

namespace Agentator\Server\Http;

final class Envelope
{
    public const SCHEMA_VERSION = 1;

    /** @param array<string, mixed>|null $details */
    public static function success(mixed $data, string $requestId): array
    {
        return [
            'ok' => true,
            'data' => $data,
            'error' => null,
            'requestId' => $requestId,
            'schemaVersion' => self::SCHEMA_VERSION,
        ];
    }

    /** @param array<string, mixed>|null $details */
    public static function error(
        string $code,
        string $message,
        bool $retryable,
        string $requestId,
        ?array $details = null,
    ): array {
        $error = [
            'code' => $code,
            'message' => $message,
            'retryable' => $retryable,
            'requestId' => $requestId,
        ];
        if ($details !== null) {
            $error['details'] = $details;
        }

        return [
            'ok' => false,
            'data' => null,
            'error' => $error,
            'requestId' => $requestId,
            'schemaVersion' => self::SCHEMA_VERSION,
        ];
    }

    public static function failure(string $code, string $message, bool $retryable, string $requestId, ?array $details = null): ApiResult
    {
        return new ApiResult(
            self::error($code, $message, $retryable, $requestId, $details),
            HttpStatus::forError($code),
            $requestId,
        );
    }
}
