ALTER TABLE turns ADD COLUMN model_effort VARCHAR(32) NULL AFTER model_speed;
ALTER TABLE turns ADD COLUMN catalogue_revision INT UNSIGNED NULL AFTER model_effort;
ALTER TABLE turns ADD COLUMN artifact_json JSON NULL AFTER usage_json;

CREATE TABLE IF NOT EXISTS capability_snapshots (
    worker_id CHAR(36) NOT NULL PRIMARY KEY,
    revision INT UNSIGNED NOT NULL,
    snapshot_json JSON NOT NULL,
    updated_at DATETIME NOT NULL,
    CONSTRAINT capability_snapshots_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 8, updated_at = UTC_TIMESTAMP() WHERE id = 1;
