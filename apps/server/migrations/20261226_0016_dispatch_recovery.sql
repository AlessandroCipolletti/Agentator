ALTER TABLE commands ADD COLUMN recovery_class VARCHAR(32) NULL AFTER result_json;
ALTER TABLE commands ADD COLUMN dispatch_id VARCHAR(64) NULL AFTER recovery_class;

UPDATE schema_meta SET schema_version = 16, updated_at = UTC_TIMESTAMP() WHERE id = 1;
