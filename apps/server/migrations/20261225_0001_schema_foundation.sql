CREATE TABLE IF NOT EXISTS schema_meta (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    schema_version INT UNSIGNED NOT NULL,
    updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_meta (id, schema_version, updated_at)
VALUES (1, 1, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE schema_version = VALUES(schema_version), updated_at = VALUES(updated_at);
