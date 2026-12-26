ALTER TABLE interactions DROP COLUMN stale_reason;

UPDATE schema_meta SET schema_version = 17, updated_at = UTC_TIMESTAMP() WHERE id = 1;
