<?php

declare(strict_types=1);

namespace Agentator\Server\Backup;

use PDO;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;
use RuntimeException;

final class BackupService
{
    public function __construct(private PDO $pdo)
    {
    }

    /** @return list<string> */
    public function tables(): array
    {
        $tables = [];
        foreach ($this->pdo->query('SHOW TABLES') ?: [] as $row) {
            $name = is_array($row) ? (string) array_values($row)[0] : '';
            if ($name !== '' && preg_match('/^[A-Za-z0-9_]+$/', $name) === 1) {
                $tables[] = $name;
            }
        }
        sort($tables);
        return $tables;
    }

    /** @return array<string, int> */
    public function dumpDatabase(string $directory): array
    {
        $this->ensurePrivateDirectory($directory);
        $counts = [];
        $bufferedAttr = class_exists(\Pdo\Mysql::class) ? \Pdo\Mysql::ATTR_USE_BUFFERED_QUERY : PDO::MYSQL_ATTR_USE_BUFFERED_QUERY;
        $buffered = $this->pdo->getAttribute($bufferedAttr);
        $this->pdo->setAttribute($bufferedAttr, false);
        try {
            foreach ($this->tables() as $table) {
                $path = $directory . '/' . $table . '.jsonl';
                $handle = fopen($path, 'wb');
                if ($handle === false) {
                    throw new RuntimeException('Unable to write backup for ' . $table);
                }
                $count = 0;
                $statement = $this->pdo->query('SELECT * FROM `' . $table . '`');
                if ($statement === false) {
                    fclose($handle);
                    throw new RuntimeException('Unable to read table ' . $table);
                }
                while ($row = $statement->fetch(PDO::FETCH_ASSOC)) {
                    $encoded = json_encode($row, JSON_UNESCAPED_SLASHES);
                    if (!is_string($encoded) || fwrite($handle, $encoded . "\n") === false) {
                        fclose($handle);
                        throw new RuntimeException('Unable to write backup for ' . $table);
                    }
                    $count++;
                }
                fclose($handle);
                @chmod($path, 0600);
                $counts[$table] = $count;
            }
        } finally {
            $this->pdo->setAttribute($bufferedAttr, $buffered);
        }
        $manifest = [
            'createdAt' => gmdate('c'),
            'tables' => $counts,
            'schemaVersion' => 1,
        ];
        file_put_contents($directory . '/manifest.json', json_encode($manifest, JSON_UNESCAPED_SLASHES) ?: '{}');
        @chmod($directory . '/manifest.json', 0600);
        return $counts;
    }

    /** @return array<string, int> */
    public function restoreDatabase(string $directory): array
    {
        if (!is_dir($directory) || !is_file($directory . '/manifest.json')) {
            throw new RuntimeException('Backup manifest is missing');
        }
        $this->pdo->exec('SET FOREIGN_KEY_CHECKS = 0');
        $counts = [];
        try {
            foreach ($this->tables() as $table) {
                $path = $directory . '/' . $table . '.jsonl';
                if (!is_file($path)) {
                    continue;
                }
                $handle = fopen($path, 'rb');
                if ($handle === false) {
                    throw new RuntimeException('Backup table is invalid: ' . $table);
                }
                $this->pdo->exec('DELETE FROM `' . $table . '`');
                $generated = $this->generatedColumns($table);
                $count = 0;
                while (($line = fgets($handle)) !== false) {
                    $line = trim($line);
                    if ($line === '') {
                        continue;
                    }
                    $row = json_decode($line, true);
                    if (!is_array($row) || $row === []) {
                        fclose($handle);
                        throw new RuntimeException('Backup table is invalid: ' . $table);
                    }
                    foreach ($generated as $column) {
                        unset($row[$column]);
                    }
                    $columns = array_keys($row);
                    $safe = [];
                    foreach ($columns as $column) {
                        if (!is_string($column) || preg_match('/^[A-Za-z0-9_]+$/', $column) !== 1) {
                            fclose($handle);
                            throw new RuntimeException('Backup column is invalid');
                        }
                        $safe[] = $column;
                    }
                    $placeholders = implode(', ', array_map(static fn (string $column): string => ':' . $column, $safe));
                    $sql = 'INSERT INTO `' . $table . '` (`' . implode('`, `', $safe) . '`) VALUES (' . $placeholders . ')';
                    $statement = $this->pdo->prepare($sql);
                    $statement->execute($row);
                    $count++;
                }
                fclose($handle);
                $counts[$table] = $count;
            }
        } finally {
            $this->pdo->exec('SET FOREIGN_KEY_CHECKS = 1');
        }
        return $counts;
    }

    public function copyTree(string $source, string $destination): int
    {
        if (!is_dir($source)) {
            return 0;
        }
        $this->ensurePrivateDirectory($destination);
        $copied = 0;
        $iterator = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($source, RecursiveDirectoryIterator::SKIP_DOTS),
            RecursiveIteratorIterator::SELF_FIRST,
        );
        foreach ($iterator as $item) {
            if ($this->isExcludedBackupName($item->getFilename())) {
                continue;
            }
            $target = $destination . '/' . $iterator->getSubPathName();
            if ($item->isDir()) {
                $this->ensurePrivateDirectory($target);
                continue;
            }
            if (!$item->isFile() || $item->isLink()) {
                continue;
            }
            $parent = dirname($target);
            $this->ensurePrivateDirectory($parent);
            if (!copy($item->getPathname(), $target)) {
                throw new RuntimeException('Unable to copy backup file');
            }
            @chmod($target, 0600);
            $copied++;
        }
        return $copied;
    }

    public function isExcludedBackupName(string $name): bool
    {
        $lower = strtolower($name);
        if (in_array($lower, ['auth.json', '.env', 'worker.secret', 'credentials.json', 'id_rsa', 'id_ed25519'], true)) {
            return true;
        }
        return str_ends_with($lower, '.secret')
            || str_ends_with($lower, '.pem')
            || str_ends_with($lower, '.key')
            || (str_contains($lower, 'private') && str_contains($lower, 'key'));
    }

    /** @return array{contextLoss: bool, nativeStorePresent: bool, journalPresent: bool} */
    public function localContext(string $journalPath, string $nativeStorePath): array
    {
        $journalPresent = is_file($journalPath);
        $nativeStorePresent = is_dir($nativeStorePath) || is_file($nativeStorePath);
        return [
            'contextLoss' => !$nativeStorePresent,
            'nativeStorePresent' => $nativeStorePresent,
            'journalPresent' => $journalPresent,
        ];
    }

    /** @return list<string> */
    private function generatedColumns(string $table): array
    {
        $statement = $this->pdo->prepare(
            'SELECT COLUMN_NAME FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table_name AND EXTRA LIKE :generated'
        );
        $statement->execute(['table_name' => $table, 'generated' => '%GENERATED%']);
        $columns = [];
        foreach ($statement->fetchAll(PDO::FETCH_COLUMN) ?: [] as $column) {
            if (is_string($column) && preg_match('/^[A-Za-z0-9_]+$/', $column) === 1) {
                $columns[] = $column;
            }
        }
        return $columns;
    }

    private function ensurePrivateDirectory(string $directory): void
    {
        if (!is_dir($directory) && !mkdir($directory, 0700, true) && !is_dir($directory)) {
            throw new RuntimeException('Unable to create backup directory');
        }
        @chmod($directory, 0700);
    }
}
