<?php

declare(strict_types=1);

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Push\PushService;
use Agentator\Server\Queue\ChangeLog;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    fwrite(STDERR, "Config invalid\n");
    exit(1);
}

$pdo = Database::connect($config);
$push = new PushService($pdo, new ChangeLog($pdo), $config);
$processed = $push->tick(20);
echo "processed {$processed}\n";
echo "phoneDeliveryClaimed false\n";
