ALTER TABLE turns ADD UNIQUE KEY turns_block_execution_key (block_execution_key);

UPDATE schema_meta SET schema_version = 14, updated_at = UTC_TIMESTAMP() WHERE id = 1;
