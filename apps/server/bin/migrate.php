<?php

declare(strict_types=1);

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;

$root = dirname(__DIR__);
require $root . '/vendor/autoload.php';

$envPath = is_readable($root . '/.env') ? $root . '/.env' : dirname($root, 2) . '/.env';
$config = Config::fromEnvFile($envPath);
if (!$config->isValid()) {
    $missing = $config->missingRequired();
    fwrite(STDERR, "Config invalid" . ($missing === [] ? '' : ': ' . implode(', ', $missing)) . PHP_EOL);
    exit(1);
}

$migrator = new Migrator(Database::connect($config), $root . '/migrations');
$rollback = in_array('--rollback', $argv, true);

if ($rollback) {
    $version = $migrator->rollbackLastLocked();
    echo $version === null ? "No migrations to roll back\n" : "Rolled back {$version}\n";
    exit(0);
}

$applied = $migrator->migrateLocked();
echo $applied === [] ? "No pending migrations\n" : 'Applied: ' . implode(', ', $applied) . PHP_EOL;
