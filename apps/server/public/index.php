<?php

declare(strict_types=1);

use Agentator\Server\Http\App;
use Agentator\Server\Http\AppLog;
use Agentator\Server\Http\Config;
use Agentator\Server\Http\Envelope;
use Agentator\Server\Http\Headers;
use Agentator\Server\Http\JsonResponse;
use Agentator\Server\Http\RequestId;

$public = __DIR__;
$localRoot = dirname($public);
$root = null;
$envPath = null;

if (is_readable($localRoot . '/vendor/autoload.php') && is_dir($localRoot . '/src')) {
    $root = $localRoot;
    $envPath = dirname($root, 2) . '/.env';
} else {
    $private = getenv('AGENTATOR_PRIVATE_ROOT');
    $private = is_string($private) ? trim($private) : '';
    if ($private === '') {
        $dir = $public;
        for ($i = 0; $i < 8; $i++) {
            $parent = dirname($dir);
            if ($parent === $dir) {
                break;
            }
            $dir = $parent;
            $candidate = $dir . '/agentator-private';
            if (is_readable($candidate . '/vendor/autoload.php')) {
                $private = $candidate;
                break;
            }
        }
    }
    if ($private === '' || !is_readable($private . '/vendor/autoload.php')) {
        http_response_code(503);
        header('Content-Type: application/json; charset=utf-8');
        echo json_encode(['ok' => false, 'error' => ['code' => 'temporary', 'message' => 'Private application files are unavailable']]);
        exit;
    }
    $root = $private;
    $envPath = $private . '/.env';
}

require $root . '/vendor/autoload.php';

$config = Config::fromEnvFile($envPath);
$app = new App($config, $root . '/migrations');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$scriptDir = str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? ''));
$scriptDir = rtrim($scriptDir, '/');
if ($scriptDir !== '' && $scriptDir !== '/' && str_starts_with($uri, $scriptDir)) {
    $uri = substr($uri, strlen($scriptDir)) ?: '/';
}

$_SERVER['agentator_files'] = $_FILES;
$_SERVER['agentator_post'] = $_POST;

$started = microtime(true);
try {
    $result = $app->handle($method, $uri, Headers::fromServer($_SERVER), null, $_SERVER);
} catch (Throwable) {
    $requestId = RequestId::create();
    $result = Envelope::failure('temporary', 'Temporary server error', true, $requestId);
}

$durationMs = (int) round((microtime(true) - $started) * 1000);
if (AppLog::shouldRecord($method, $uri, $result->status)) {
    AppLog::fromConfig($config, $root)->write('http', [
        'requestId' => $result->requestId,
        'method' => $method,
        'path' => $uri,
        'status' => $result->status,
        'durationMs' => $durationMs,
    ]);
    if (PHP_SAPI === 'cli-server') {
        file_put_contents('php://stderr', sprintf("%s %s %d %dms\n", $method, $uri, $result->status, $durationMs));
    }
}

JsonResponse::send($result, $_SERVER);
