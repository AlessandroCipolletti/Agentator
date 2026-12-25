ALTER TABLE sessions DROP FOREIGN KEY sessions_worker_fk;
ALTER TABLE project_roots DROP INDEX project_roots_one_primary, DROP COLUMN primary_slot;
UPDATE schema_meta SET schema_version = 5, updated_at = UTC_TIMESTAMP() WHERE id = 1;
