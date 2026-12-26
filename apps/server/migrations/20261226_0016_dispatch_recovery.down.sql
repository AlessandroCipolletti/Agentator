ALTER TABLE commands DROP COLUMN dispatch_id;
ALTER TABLE commands DROP COLUMN recovery_class;

UPDATE schema_meta SET schema_version = 15, updated_at = UTC_TIMESTAMP() WHERE id = 1;
