ALTER TABLE transcription_jobs
    MODIFY session_id CHAR(36) NULL;

UPDATE schema_meta SET schema_version = 27, updated_at = UTC_TIMESTAMP() WHERE id = 1;
