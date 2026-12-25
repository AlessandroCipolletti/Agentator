DROP TABLE IF EXISTS worker_events;
DROP TABLE IF EXISTS execution_receipts;
DROP TABLE IF EXISTS changes;
DROP TABLE IF EXISTS commands;
DROP TABLE IF EXISTS folder_inventory;
DROP TABLE IF EXISTS workspaces;
ALTER TABLE workers DROP INDEX workers_heartbeat_at;
UPDATE schema_meta SET schema_version = 3, updated_at = UTC_TIMESTAMP() WHERE id = 1;
