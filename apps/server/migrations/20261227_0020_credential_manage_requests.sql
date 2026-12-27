CREATE TABLE IF NOT EXISTS credential_manage_requests (
    id CHAR(36) NOT NULL PRIMARY KEY,
    worker_id CHAR(36) NOT NULL,
    alias VARCHAR(64) NOT NULL,
    action VARCHAR(16) NOT NULL,
    status VARCHAR(16) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY credential_manage_worker_status (worker_id, status),
    CONSTRAINT credential_manage_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 20, updated_at = UTC_TIMESTAMP() WHERE id = 1;
