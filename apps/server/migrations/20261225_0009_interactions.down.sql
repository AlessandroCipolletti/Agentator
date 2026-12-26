DROP TABLE IF EXISTS notification_outbox;
DROP TABLE IF EXISTS notifications;
DROP TABLE IF EXISTS interactions;
UPDATE schema_meta SET schema_version = 8, updated_at = UTC_TIMESTAMP() WHERE id = 1;
