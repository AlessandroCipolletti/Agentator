ALTER TABLE interactions DROP INDEX interactions_native;
ALTER TABLE interactions ADD UNIQUE KEY interactions_native (worker_id, native_session_id, native_request_id, epoch, attempt);
ALTER TABLE interactions DROP INDEX interactions_worker;

UPDATE schema_meta SET schema_version = 14, updated_at = UTC_TIMESTAMP() WHERE id = 1;
