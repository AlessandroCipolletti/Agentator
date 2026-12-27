ALTER TABLE sessions
    ADD KEY sessions_workspace_activity (workspace_id, archived_at, last_activity_at, id);

UPDATE schema_meta SET schema_version = 24, updated_at = UTC_TIMESTAMP() WHERE id = 1;
