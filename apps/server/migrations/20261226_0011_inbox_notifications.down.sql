DELETE o FROM notification_outbox o
INNER JOIN notifications n ON n.id = o.notification_id
WHERE n.interaction_id IS NULL;

DELETE FROM notifications WHERE interaction_id IS NULL;

ALTER TABLE notifications DROP FOREIGN KEY notifications_interaction_fk;

ALTER TABLE notifications DROP INDEX notifications_read_created;

ALTER TABLE notifications
    MODIFY interaction_id CHAR(36) NOT NULL;

ALTER TABLE notifications
    ADD CONSTRAINT notifications_interaction_fk FOREIGN KEY (interaction_id) REFERENCES interactions (id);

UPDATE schema_meta SET schema_version = 10, updated_at = UTC_TIMESTAMP() WHERE id = 1;
