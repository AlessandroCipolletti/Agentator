ALTER TABLE commands DROP INDEX commands_dispatch_id;

UPDATE schema_meta SET schema_version = 16, updated_at = UTC_TIMESTAMP() WHERE id = 1;
