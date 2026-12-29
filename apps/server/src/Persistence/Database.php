<?php

declare(strict_types=1);

namespace Agentator\Server\Persistence;

use Agentator\Server\Http\Config;
use PDO;
use PDOException;

final class Database
{
    public static function connect(Config $config): PDO
    {
        try {
            return self::open($config, (string) $config->get('DB_NAME'));
        } catch (PDOException $error) {
            if (!self::isUnknownDatabase($error)) {
                throw $error;
            }
            self::createDatabase($config);
            return self::open($config, (string) $config->get('DB_NAME'));
        }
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

    private static function open(Config $config, ?string $database): PDO
    {
        $dsn = sprintf(
            'mysql:host=%s;port=%s;charset=utf8mb4',
            $config->get('DB_HOST'),
            $config->get('DB_PORT', '3306'),
        );
        if (is_string($database) && $database !== '') {
            $dsn .= ';dbname=' . $database;
        }

        $pdo = new PDO($dsn, (string) $config->get('DB_USER'), (string) $config->get('DB_PASSWORD'), [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
        $pdo->exec("SET time_zone = '+00:00'");
        return $pdo;
    }

    private static function createDatabase(Config $config): void
    {
        $name = (string) $config->get('DB_NAME');
        if (preg_match('/^[A-Za-z0-9_]+$/', $name) !== 1) {
            throw new \RuntimeException('Database name is invalid');
        }
        $pdo = self::open($config, null);
        $pdo->exec('CREATE DATABASE IF NOT EXISTS `' . $name . '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    }

    private static function isUnknownDatabase(PDOException $error): bool
    {
        $code = $error->errorInfo[1] ?? null;
        return $code === 1049 || str_contains($error->getMessage(), 'Unknown database');
    }
}
