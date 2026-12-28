<?php

declare(strict_types=1);

namespace Agentator\Server\Persistence;

use PDO;

final class Migrator
{
    public function __construct(private PDO $pdo, private string $directory)
    {
    }

    public function migrateLocked(int $timeoutSeconds = 30): array
    {
        return $this->withLock($timeoutSeconds, fn (): array => $this->migrate());
    }

    public function migrate(): array
    {
        $this->ensureTable();
        $applied = [];
        foreach ($this->migrationFiles() as $file) {
            $version = basename($file, '.sql');
            if ($this->isApplied($version)) {
                continue;
            }
            $sql = file_get_contents($file);
            if ($sql === false) {
                throw new \RuntimeException('Unable to read migration ' . $version);
            }
            $this->pdo->beginTransaction();
            try {
                $this->execStatements($sql);
                $statement = $this->pdo->prepare(
                    'INSERT INTO schema_migrations (version, applied_at) VALUES (:version, UTC_TIMESTAMP())'
                );
                $statement->execute(['version' => $version]);
                if ($this->pdo->inTransaction()) {
                    $this->pdo->commit();
                }
                $applied[] = $version;
            } catch (\Throwable $error) {
                if ($this->pdo->inTransaction()) {
                    $this->pdo->rollBack();
                }
                throw $error;
            }
        }
        return $applied;
    }

    public function rollbackLastLocked(int $timeoutSeconds = 30): ?string
    {
        return $this->withLock($timeoutSeconds, fn (): ?string => $this->rollbackLast());
    }

    public function rollbackLast(): ?string
    {
        $this->ensureTable();
        $version = $this->pdo->query('SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1')
            ->fetchColumn();
        if (!is_string($version) || $version === '') {
            return null;
        }
        $down = $this->directory . '/' . $version . '.down.sql';
        if (!is_readable($down)) {
            throw new \RuntimeException('Missing down migration for ' . $version);
        }
        $sql = file_get_contents($down);
        if ($sql === false) {
            throw new \RuntimeException('Unable to read down migration ' . $version);
        }
        $this->pdo->beginTransaction();
        try {
            $this->execStatements($sql);
            $statement = $this->pdo->prepare('DELETE FROM schema_migrations WHERE version = :version');
            $statement->execute(['version' => $version]);
            if ($this->pdo->inTransaction()) {
                $this->pdo->commit();
            }
        } catch (\Throwable $error) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $error;
        }
        return $version;
    }

    public function currentVersion(): ?string
    {
        $this->ensureTable();
        $version = $this->pdo->query('SELECT version FROM schema_migrations ORDER BY applied_at DESC, version DESC LIMIT 1')
            ->fetchColumn();
        return is_string($version) && $version !== '' ? $version : null;
    }

    /** @return list<string> */
    public function pending(): array
    {
        $this->ensureTable();
        $applied = [];
        foreach ($this->pdo->query('SELECT version FROM schema_migrations') ?: [] as $row) {
            if (is_array($row) && isset($row['version']) && is_string($row['version'])) {
                $applied[$row['version']] = true;
            }
        }
        $pending = [];
        foreach ($this->migrationFiles() as $file) {
            $version = basename($file, '.sql');
            if (!isset($applied[$version])) {
                $pending[] = $version;
            }
        }
        return $pending;
    }

    /**
     * @template T
     * @param callable(): T $callback
     * @return T
     */
    private function withLock(int $timeoutSeconds, callable $callback): mixed
    {
        $timeout = max(1, $timeoutSeconds);
        $locked = $this->pdo->query("SELECT GET_LOCK('agentator_schema_migrate', {$timeout})")->fetchColumn();
        if ((int) $locked !== 1) {
            throw new \RuntimeException('Unable to lock schema migrations');
        }
        try {
            return $callback();
        } finally {
            $this->pdo->query("SELECT RELEASE_LOCK('agentator_schema_migrate')");
        }
    }

    private function ensureTable(): void
    {
        $this->pdo->exec(
            'CREATE TABLE IF NOT EXISTS schema_migrations (
                version VARCHAR(191) NOT NULL PRIMARY KEY,
                applied_at DATETIME NOT NULL
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
        );
    }

    /** @return list<string> */
    private function migrationFiles(): array
    {
        $files = glob($this->directory . '/*.sql') ?: [];
        $files = array_values(array_filter(
            $files,
            static fn (string $file): bool => !str_ends_with($file, '.down.sql'),
        ));
        sort($files);
        return $files;
    }

    private function execStatements(string $sql): void
    {
        foreach (preg_split('/;\s*\n/', $sql) ?: [] as $statement) {
            $trimmed = trim($statement);
            if ($trimmed === '') {
                continue;
            }
            $this->pdo->exec($trimmed);
        }
    }

    private function isApplied(string $version): bool
    {
        $statement = $this->pdo->prepare('SELECT 1 FROM schema_migrations WHERE version = :version');
        $statement->execute(['version' => $version]);
        return (bool) $statement->fetchColumn();
    }
}
