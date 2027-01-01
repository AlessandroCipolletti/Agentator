ALTER TABLE transcription_jobs
    MODIFY session_id CHAR(36) NOT NULL;

UPDATE schema_meta SET schema_version = 26, updated_at = UTC_TIMESTAMP() WHERE id = 1;
