DROP TABLE IF EXISTS auth_meta;
DROP TABLE IF EXISTS login_throttle;
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS idempotency_records;
DROP TABLE IF EXISTS workers;
DROP TABLE IF EXISTS auth_sessions;
UPDATE schema_meta SET schema_version = 1, updated_at = UTC_TIMESTAMP() WHERE id = 1;
