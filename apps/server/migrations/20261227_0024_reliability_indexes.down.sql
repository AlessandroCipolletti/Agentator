ALTER TABLE sessions DROP INDEX sessions_workspace_activity;

UPDATE schema_meta SET schema_version = 23, updated_at = UTC_TIMESTAMP() WHERE id = 1;
