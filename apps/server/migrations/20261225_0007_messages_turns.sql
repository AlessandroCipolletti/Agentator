CREATE TABLE IF NOT EXISTS messages (
    id CHAR(36) NOT NULL PRIMARY KEY,
    session_id CHAR(36) NOT NULL,
    sequence INT UNSIGNED NOT NULL,
    role VARCHAR(16) NOT NULL,
    origin VARCHAR(32) NOT NULL,
    content TEXT NOT NULL,
    attachment_refs JSON NULL,
    client_message_id VARCHAR(64) NULL,
    payload_hash CHAR(64) NULL,
    turn_id CHAR(36) NULL,
    final_status VARCHAR(32) NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY messages_session_sequence (session_id, sequence),
    UNIQUE KEY messages_session_client (session_id, client_message_id),
    KEY messages_turn (turn_id),
    CONSTRAINT messages_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS turns (
    id CHAR(36) NOT NULL PRIMARY KEY,
    session_id CHAR(36) NOT NULL,
    message_id CHAR(36) NOT NULL,
    run_id CHAR(36) NULL,
    block_execution_key VARCHAR(64) NULL,
    mode VARCHAR(64) NOT NULL,
    model_id VARCHAR(64) NOT NULL,
    model_speed VARCHAR(32) NULL,
    status VARCHAR(32) NOT NULL,
    profile_alias VARCHAR(64) NULL,
    dispatch_id VARCHAR(64) NULL,
    native_id VARCHAR(191) NULL,
    result_text TEXT NULL,
    error_summary VARCHAR(500) NULL,
    usage_json JSON NULL,
    started_at DATETIME NULL,
    finished_at DATETIME NULL,
    duration_ms INT UNSIGNED NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY turns_session_status (session_id, status),
    KEY turns_status (status),
    CONSTRAINT turns_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT turns_message_fk FOREIGN KEY (message_id) REFERENCES messages (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS control_messages (
    cursor_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    worker_id CHAR(36) NOT NULL,
    session_id CHAR(36) NOT NULL,
    turn_id CHAR(36) NULL,
    kind VARCHAR(32) NOT NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    KEY control_messages_worker_cursor (worker_id, cursor_id),
    CONSTRAINT control_messages_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id),
    CONSTRAINT control_messages_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE commands ADD KEY commands_session_status (session_id, status, type);

UPDATE schema_meta SET schema_version = 7, updated_at = UTC_TIMESTAMP() WHERE id = 1;
