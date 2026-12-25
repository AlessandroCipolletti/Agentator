ALTER TABLE auth_sessions DROP COLUMN csrf_sealed;
UPDATE schema_meta SET schema_version = 2, updated_at = UTC_TIMESTAMP() WHERE id = 1;
