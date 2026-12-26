ALTER TABLE interactions DROP INDEX interactions_run;
ALTER TABLE interactions DROP COLUMN run_id;
UPDATE schema_meta SET schema_version = 9, updated_at = UTC_TIMESTAMP() WHERE id = 1;
