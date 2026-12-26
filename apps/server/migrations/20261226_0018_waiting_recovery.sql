ALTER TABLE interactions ADD COLUMN stale_reason VARCHAR(64) NULL AFTER state;

UPDATE schema_meta SET schema_version = 18, updated_at = UTC_TIMESTAMP() WHERE id = 1;
