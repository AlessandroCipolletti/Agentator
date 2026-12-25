<?php

declare(strict_types=1);

namespace Agentator\Server\Auth;

use PDO;

final class Throttle
{
    public const WINDOW_SECONDS = 900;
    public const SOURCE_LIMIT = 5;
    public const GLOBAL_LIMIT = 30;
    public const GLOBAL_KEY = 'global';

    public function __construct(private PDO $pdo)
    {
    }

    public function blocked(string $source): bool
    {
        return $this->count($source) >= self::SOURCE_LIMIT || $this->count(self::GLOBAL_KEY) >= self::GLOBAL_LIMIT;
    }

    public function hit(string $source): void
    {
        $this->increment($source);
        $this->increment(self::GLOBAL_KEY);
    }

    public function clear(string $source): void
    {
        $statement = $this->pdo->prepare('DELETE FROM login_throttle WHERE source_key = :source_key');
        $statement->execute(['source_key' => $source]);
    }

    public function count(string $source): int
    {
        $row = $this->row($source);
        if ($row === null) {
            return 0;
        }
        $started = strtotime($row['window_started_at'] . ' UTC');
        if ($started === false || (time() - $started) >= self::WINDOW_SECONDS) {
            return 0;
        }
        return (int) $row['failures'];
    }

    private function increment(string $source): void
    {
        $row = $this->row($source);
        $now = gmdate('Y-m-d H:i:s');
        if ($row === null) {
            $statement = $this->pdo->prepare(
                'INSERT INTO login_throttle (source_key, failures, window_started_at) VALUES (:source_key, 1, :window_started_at)'
            );
            $statement->execute(['source_key' => $source, 'window_started_at' => $now]);
            return;
        }
        $started = strtotime($row['window_started_at'] . ' UTC');
        if ($started === false || (time() - $started) >= self::WINDOW_SECONDS) {
            $statement = $this->pdo->prepare(
                'UPDATE login_throttle SET failures = 1, window_started_at = :window_started_at WHERE source_key = :source_key'
            );
            $statement->execute(['source_key' => $source, 'window_started_at' => $now]);
            return;
        }
        $statement = $this->pdo->prepare(
            'UPDATE login_throttle SET failures = failures + 1 WHERE source_key = :source_key'
        );
        $statement->execute(['source_key' => $source]);
    }

    /** @return array{failures: int|string, window_started_at: string}|null */
    private function row(string $source): ?array
    {
        $statement = $this->pdo->prepare(
            'SELECT failures, window_started_at FROM login_throttle WHERE source_key = :source_key'
        );
        $statement->execute(['source_key' => $source]);
        $row = $statement->fetch();
        return is_array($row) ? $row : null;
    }
}
