DROP TABLE IF EXISTS credential_manage_requests;

UPDATE schema_meta SET schema_version = 19, updated_at = UTC_TIMESTAMP() WHERE id = 1;
