DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS project_roots;
DROP TABLE IF EXISTS projects;
UPDATE schema_meta SET schema_version = 4, updated_at = UTC_TIMESTAMP() WHERE id = 1;
