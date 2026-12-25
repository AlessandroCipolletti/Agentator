ALTER TABLE project_roots
    ADD COLUMN primary_slot TINYINT GENERATED ALWAYS AS (CASE WHEN is_primary = 1 THEN 1 ELSE NULL END) STORED,
    ADD UNIQUE KEY project_roots_one_primary (project_id, primary_slot);

ALTER TABLE sessions
    ADD CONSTRAINT sessions_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id);

UPDATE schema_meta SET schema_version = 6, updated_at = UTC_TIMESTAMP() WHERE id = 1;
