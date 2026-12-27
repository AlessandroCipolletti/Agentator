<?php

declare(strict_types=1);

use Agentator\Server\Http\App;
use Agentator\Server\Http\AppLog;
use Agentator\Server\Http\Config;
use Agentator\Server\Http\Envelope;
use Agentator\Server\Http\Headers;
use Agentator\Server\Http\JsonResponse;
use Agentator\Server\Http\RequestId;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
$app = new App($config, $root . '/migrations');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';

$_SERVER['agentator_files'] = $_FILES;
$_SERVER['agentator_post'] = $_POST;

$started = microtime(true);
try {
    $result = $app->handle($method, $uri, Headers::fromServer($_SERVER), null, $_SERVER);
} catch (Throwable) {
    $requestId = RequestId::create();
    $result = Envelope::failure('temporary', 'Temporary server error', true, $requestId);
}

AppLog::fromConfig($config)->write('http', [
    'requestId' => $result->requestId,
    'method' => $method,
    'path' => $uri,
    'status' => $result->status,
    'durationMs' => (int) round((microtime(true) - $started) * 1000),
]);

JsonResponse::send($result, $_SERVER);
