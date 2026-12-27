DROP TABLE IF EXISTS transcription_jobs;
DROP TABLE IF EXISTS attachment_listings;
DROP TABLE IF EXISTS attachments;
DROP TABLE IF EXISTS storage_limits;
UPDATE schema_meta SET schema_version = 22, updated_at = UTC_TIMESTAMP() WHERE id = 1;
