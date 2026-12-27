DROP TABLE IF EXISTS push_subscriptions;
DROP TABLE IF EXISTS notification_preferences;
UPDATE schema_meta SET schema_version = 21, updated_at = UTC_TIMESTAMP() WHERE id = 1;
