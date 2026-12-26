ALTER TABLE turns DROP INDEX turns_block_execution_key;

UPDATE schema_meta SET schema_version = 13, updated_at = UTC_TIMESTAMP() WHERE id = 1;
