DROP TABLE IF EXISTS capability_snapshots;
ALTER TABLE turns DROP COLUMN artifact_json;
ALTER TABLE turns DROP COLUMN catalogue_revision;
ALTER TABLE turns DROP COLUMN model_effort;
UPDATE schema_meta SET schema_version = 7, updated_at = UTC_TIMESTAMP() WHERE id = 1;
