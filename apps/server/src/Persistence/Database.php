<?php

declare(strict_types=1);

namespace Agentator\Server\Persistence;

use Agentator\Server\Http\Config;
use PDO;

final class Database
{
    public static function connect(Config $config): PDO
    {
        $dsn = sprintf(
            'mysql:host=%s;port=%s;dbname=%s;charset=utf8mb4',
            $config->get('DB_HOST'),
            $config->get('DB_PORT', '3306'),
            $config->get('DB_NAME'),
        );

        $pdo = new PDO($dsn, (string) $config->get('DB_USER'), (string) $config->get('DB_PASSWORD'), [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $pdo->exec("SET time_zone = '+00:00'");
        return $pdo;
    }

    public static function ping(Config $config): bool
    {
        try {
            $pdo = self::connect($config);
            $pdo->query('SELECT 1');
            return true;
        } catch (\Throwable) {
            return false;
        }
    }
}
