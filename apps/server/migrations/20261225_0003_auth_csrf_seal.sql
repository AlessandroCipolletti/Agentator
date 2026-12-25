ALTER TABLE auth_sessions
    ADD COLUMN csrf_sealed TEXT NULL AFTER csrf_hash;

UPDATE schema_meta SET schema_version = 3, updated_at = UTC_TIMESTAMP() WHERE id = 1;
