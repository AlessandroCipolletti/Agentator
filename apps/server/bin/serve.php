<?php

declare(strict_types=1);

use Agentator\Server\Http\DevServerLog;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$host = '127.0.0.1';
$port = '8200';
$public = $root . '/public';
$router = $public . '/router.php';
$command = [PHP_BINARY, '-S', $host . ':' . $port, '-t', $public, $router];

$process = proc_open($command, [
    0 => STDIN,
    1 => STDOUT,
    2 => ['pipe', 'w'],
], $pipes, dirname($root, 2));

if (!is_resource($process)) {
    fwrite(STDERR, "Unable to start the local PHP API\n");
    exit(1);
}

stream_set_blocking($pipes[2], false);
fwrite(STDERR, "PHP API listening on http://{$host}:{$port}\n");

$stop = static function () use ($process): void {
    if (is_resource($process)) {
        proc_terminate($process);
    }
};

if (function_exists('pcntl_async_signals') && function_exists('pcntl_signal')) {
    pcntl_async_signals(true);
    pcntl_signal(SIGINT, $stop);
    pcntl_signal(SIGTERM, $stop);
}

$buffer = '';
$flush = static function (string $chunk) use (&$buffer): void {
    $buffer .= $chunk;
    while (($break = strpos($buffer, "\n")) !== false) {
        $line = substr($buffer, 0, $break);
        $buffer = substr($buffer, $break + 1);
        if (!DevServerLog::isBuiltinNoise($line)) {
            fwrite(STDERR, $line . "\n");
        }
    }
};

while (true) {
    $status = proc_get_status($process);
    $chunk = stream_get_contents($pipes[2]);
    if (is_string($chunk) && $chunk !== '') {
        $flush($chunk);
    }
    if (!$status['running']) {
        $rest = stream_get_contents($pipes[2]);
        if (is_string($rest) && $rest !== '') {
            $flush($rest);
        }
        if ($buffer !== '' && !DevServerLog::isBuiltinNoise($buffer)) {
            fwrite(STDERR, $buffer . "\n");
        }
        fclose($pipes[2]);
        $code = proc_close($process);
        exit($code >= 0 ? $code : 1);
    }
    usleep(50000);
}
