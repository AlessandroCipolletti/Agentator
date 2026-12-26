DROP TABLE IF EXISTS workflow_versions;

DROP TABLE IF EXISTS workflow_definitions;

UPDATE schema_meta SET schema_version = 11, updated_at = UTC_TIMESTAMP() WHERE id = 1;
