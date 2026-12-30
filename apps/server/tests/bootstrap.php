<?php

declare(strict_types=1);

use Agentator\Server\Http\Config;
use Agentator\Server\Persistence\Database;
use Agentator\Server\Persistence\Migrator;

$agentatorTestRoot = dirname(__DIR__);
require_once $agentatorTestRoot . '/vendor/autoload.php';

if (!function_exists('agentator_test_reset_requested')) {
    function agentator_test_reset_requested(): bool
    {
        if (getenv('AGENTATOR_TEST_RESET') === '1') {
            return true;
        }
        $argv = $_SERVER['argv'] ?? [];
        return is_array($argv) && in_array('--reset', $argv, true);
    }
}

if (!function_exists('agentator_read_env_file')) {
    function agentator_read_env_file(string $path): array
    {
        $values = [];
        if (!is_readable($path)) {
            return $values;
        }
        foreach (file($path, FILE_IGNORE_NEW_LINES) ?: [] as $line) {
            $trimmed = trim($line);
            if ($trimmed === '' || str_starts_with($trimmed, '#') || !str_contains($trimmed, '=')) {
                continue;
            }
            [$key, $value] = explode('=', $trimmed, 2);
            $values[trim($key)] = trim($value);
        }
        return $values;
    }
}

if (!function_exists('agentator_bootstrap_test_database')) {
    function agentator_bootstrap_test_database(string $envPath, string $serverRoot, bool $reset): void
    {
        $fileValues = agentator_read_env_file($envPath);
        $liveName = $fileValues['DB_NAME'] ?? '';
        $testName = getenv('AGENTATOR_TEST_DB_NAME');
        $testName = is_string($testName) && $testName !== '' ? $testName : 'agentator_test';
        $testStorage = getenv('AGENTATOR_TEST_STORAGE_PATH');
        $testStorage = is_string($testStorage) && $testStorage !== '' ? $testStorage : '/tmp/agentator-test-private';

        if ($liveName === '' || preg_match('/^[A-Za-z0-9_]+$/', $liveName) !== 1) {
            fwrite(STDERR, "Tests refused to start: local DB_NAME is missing or invalid.\n");
            exit(1);
        }
        if (preg_match('/^[A-Za-z0-9_]+$/', $testName) !== 1) {
            fwrite(STDERR, "Tests refused to start: test database name is invalid.\n");
            exit(1);
        }
        if ($testName === $liveName) {
            fwrite(STDERR, "Tests refused to use the local product database '{$liveName}'.\n");
            exit(1);
        }

        agentator_ensure_test_database($fileValues, $testName, $reset);

        putenv('DB_NAME=' . $testName);
        $_ENV['DB_NAME'] = $testName;
        $_SERVER['DB_NAME'] = $testName;
        putenv('PRIVATE_STORAGE_PATH=' . $testStorage);
        $_ENV['PRIVATE_STORAGE_PATH'] = $testStorage;
        $_SERVER['PRIVATE_STORAGE_PATH'] = $testStorage;

        if (!is_dir($testStorage) && !mkdir($testStorage, 0700, true) && !is_dir($testStorage)) {
            fwrite(STDERR, "Tests refused to start: unable to create isolated test storage.\n");
            exit(1);
        }

        $config = Config::fromEnvFile($envPath);
        if (!$config->isValid()) {
            fwrite(STDERR, "Tests refused to start: isolated test config is invalid.\n");
            exit(1);
        }
        if ((string) $config->get('DB_NAME') !== $testName) {
            fwrite(STDERR, "Tests refused to start: config did not switch to the test database.\n");
            exit(1);
        }

        $pdo = Database::connect($config);
        $current = (string) $pdo->query('SELECT DATABASE()')->fetchColumn();
        if ($current !== $testName) {
            fwrite(STDERR, "Tests refused to start: connected to '{$current}' instead of '{$testName}'.\n");
            exit(1);
        }

        $migrator = new Migrator($pdo, $serverRoot . '/migrations');
        $migrator->migrateLocked();
    }
}

if (!function_exists('agentator_ensure_test_database')) {
    /**
     * @param array<string, string> $fileValues
     */
    function agentator_ensure_test_database(array $fileValues, string $testName, bool $reset): void
    {
        $host = $fileValues['DB_HOST'] ?? '127.0.0.1';
        $port = $fileValues['DB_PORT'] ?? '3306';
        $user = $fileValues['DB_USER'] ?? '';
        $compose = (string) @file_get_contents(dirname(__DIR__, 3) . '/compose.yaml');
        $rootPassword = '';
        if (preg_match('/MARIADB_ROOT_PASSWORD:\s*(\S+)/', $compose, $match) === 1) {
            $rootPassword = $match[1];
        }

        $admin = null;
        if ($rootPassword !== '') {
            try {
                $admin = new PDO(
                    sprintf('mysql:host=%s;port=%s;charset=utf8mb4', $host, $port),
                    'root',
                    $rootPassword,
                    [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION],
                );
            } catch (Throwable) {
                $admin = null;
            }
        }

        if ($admin instanceof PDO) {
            if ($reset) {
                $admin->exec('DROP DATABASE IF EXISTS `' . $testName . '`');
            }
            $admin->exec('CREATE DATABASE IF NOT EXISTS `' . $testName . '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
            if ($user !== '' && preg_match('/^[A-Za-z0-9_]+$/', $user) === 1) {
                $admin->exec('GRANT ALL PRIVILEGES ON `' . $testName . '`.* TO `' . $user . '`@`%`');
                $admin->exec('FLUSH PRIVILEGES');
            }
            return;
        }

        $password = $fileValues['DB_PASSWORD'] ?? '';
        $pdo = new PDO(
            sprintf('mysql:host=%s;port=%s;charset=utf8mb4', $host, $port),
            $user,
            $password,
            [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION],
        );
        if ($reset) {
            $pdo->exec('DROP DATABASE IF EXISTS `' . $testName . '`');
        }
        $pdo->exec('CREATE DATABASE IF NOT EXISTS `' . $testName . '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    }
}

if (!defined('AGENTATOR_TEST_BOOTSTRAPPED')) {
    define('AGENTATOR_TEST_BOOTSTRAPPED', true);
    agentator_bootstrap_test_database(
        dirname($agentatorTestRoot, 2) . '/.env',
        $agentatorTestRoot,
        agentator_test_reset_requested(),
    );
}

if (PHP_SAPI === 'cli' && isset($_SERVER['SCRIPT_FILENAME']) && realpath((string) $_SERVER['SCRIPT_FILENAME']) === realpath(__FILE__)) {
    echo "Test database ready\n";
}
