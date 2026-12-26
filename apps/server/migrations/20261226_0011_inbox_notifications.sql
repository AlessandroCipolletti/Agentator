ALTER TABLE notifications DROP FOREIGN KEY notifications_interaction_fk;

ALTER TABLE notifications
    MODIFY interaction_id CHAR(36) NULL;

ALTER TABLE notifications
    ADD CONSTRAINT notifications_interaction_fk FOREIGN KEY (interaction_id) REFERENCES interactions (id);

ALTER TABLE notifications
    ADD KEY notifications_read_created (read_status, created_at);

UPDATE schema_meta SET schema_version = 11, updated_at = UTC_TIMESTAMP() WHERE id = 1;
