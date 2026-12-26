ALTER TABLE interactions
    ADD COLUMN run_id CHAR(36) NULL AFTER turn_id;

ALTER TABLE interactions
    ADD KEY interactions_run (run_id);

UPDATE schema_meta SET schema_version = 10, updated_at = UTC_TIMESTAMP() WHERE id = 1;
