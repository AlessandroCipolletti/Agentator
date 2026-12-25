<?php

declare(strict_types=1);

$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
if (str_contains($path, '..') || preg_match('#/(?:\.env|vendor|src|migrations|storage|logs|backup|backups)(?:/|$)#', $path) === 1) {
    http_response_code(404);
    header('Content-Type: application/json; charset=utf-8');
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
    return false;
}

require __DIR__ . '/index.php';
