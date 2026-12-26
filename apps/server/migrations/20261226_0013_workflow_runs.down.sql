ALTER TABLE turns MODIFY block_execution_key VARCHAR(64) NULL;

DROP TABLE IF EXISTS workflow_variables;

DROP TABLE IF EXISTS workflow_block_runs;

DROP TABLE IF EXISTS workflow_runs;

UPDATE schema_meta SET schema_version = 12, updated_at = UTC_TIMESTAMP() WHERE id = 1;
