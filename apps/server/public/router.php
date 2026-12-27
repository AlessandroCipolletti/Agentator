<?php

declare(strict_types=1);

require dirname(__DIR__) . '/vendor/autoload.php';

use Agentator\Server\Http\SecurityHeaders;

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$base = basename($path);
if (
    str_contains($path, '..')
    || preg_match('#/(?:\.env|vendor|src|migrations|storage|logs|backup|backups)(?:/|$)#', $path) === 1
    || preg_match('/\.(?:php|phtml|phar)$/i', $path) === 1
    || str_starts_with($base, '.')
    || strcasecmp($base, '.htaccess') === 0
) {
    http_response_code(404);
    foreach (SecurityHeaders::forRequest($_SERVER) as $name => $value) {
        header($name . ': ' . $value);
    }
    echo json_encode(['ok' => false, 'error' => ['code' => 'missing', 'message' => 'Not found']]);
    return true;
}

$file = __DIR__ . $path;
if ($path !== '/' && is_file($file)) {
    $realFile = realpath($file);
    $realRoot = realpath(__DIR__);
    if ($realFile === false || $realRoot === false || !str_starts_with($realFile, $realRoot . DIRECTORY_SEPARATOR)) {
        http_response_code(404);
        return true;
    }
    $extension = strtolower(pathinfo($realFile, PATHINFO_EXTENSION));
    $types = [
        'css' => 'text/css; charset=utf-8',
        'js' => 'text/javascript; charset=utf-8',
        'html' => 'text/html; charset=utf-8',
        'svg' => 'image/svg+xml',
        'json' => 'application/json; charset=utf-8',
        'webmanifest' => 'application/manifest+json; charset=utf-8',
        'ico' => 'image/x-icon',
        'png' => 'image/png',
        'woff2' => 'font/woff2',
    ];
    foreach (SecurityHeaders::forStatic($_SERVER, $types[$extension] ?? 'application/octet-stream') as $name => $value) {
        header($name . ': ' . $value);
    }
    readfile($realFile);
    return true;
}

require __DIR__ . '/index.php';
