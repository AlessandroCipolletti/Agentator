DROP TABLE IF EXISTS usage_records;
DROP TABLE IF EXISTS credentials_metadata;
DROP TABLE IF EXISTS owner_budget_settings;

UPDATE schema_meta SET schema_version = 18, updated_at = UTC_TIMESTAMP() WHERE id = 1;
