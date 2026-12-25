ALTER TABLE commands DROP INDEX commands_session_status;
DROP TABLE IF EXISTS control_messages;
DROP TABLE IF EXISTS turns;
DROP TABLE IF EXISTS messages;
UPDATE schema_meta SET schema_version = 6, updated_at = UTC_TIMESTAMP() WHERE id = 1;
