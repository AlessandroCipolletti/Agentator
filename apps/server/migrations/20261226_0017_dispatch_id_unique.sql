ALTER TABLE commands ADD UNIQUE KEY commands_dispatch_id (dispatch_id);

UPDATE schema_meta SET schema_version = 17, updated_at = UTC_TIMESTAMP() WHERE id = 1;
