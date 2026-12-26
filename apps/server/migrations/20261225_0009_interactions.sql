CREATE TABLE IF NOT EXISTS interactions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    session_id CHAR(36) NOT NULL,
    turn_id CHAR(36) NOT NULL,
    command_id CHAR(36) NOT NULL,
    worker_id CHAR(36) NOT NULL,
    native_session_id VARCHAR(191) NOT NULL,
    native_request_id VARCHAR(191) NOT NULL,
    method VARCHAR(64) NOT NULL,
    epoch INT UNSIGNED NOT NULL,
    attempt INT UNSIGNED NOT NULL,
    fencing_generation INT UNSIGNED NOT NULL,
    kind VARCHAR(32) NOT NULL,
    schema_json JSON NOT NULL,
    state VARCHAR(32) NOT NULL,
    answer_json JSON NULL,
    answer_hash CHAR(64) NULL,
    issued_at DATETIME NOT NULL,
    answered_at DATETIME NULL,
    delivered_at DATETIME NULL,
    acknowledged_at DATETIME NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY interactions_native (worker_id, native_session_id, native_request_id, epoch, attempt),
    KEY interactions_session_state (session_id, state),
    KEY interactions_turn_state (turn_id, state),
    KEY interactions_state_issued (state, issued_at),
    CONSTRAINT interactions_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT interactions_turn_fk FOREIGN KEY (turn_id) REFERENCES turns (id),
    CONSTRAINT interactions_command_fk FOREIGN KEY (command_id) REFERENCES commands (id),
    CONSTRAINT interactions_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
    id CHAR(36) NOT NULL PRIMARY KEY,
    event_dedup_key VARCHAR(191) NOT NULL,
    session_id CHAR(36) NOT NULL,
    interaction_id CHAR(36) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    read_status VARCHAR(16) NOT NULL,
    safe_text VARCHAR(191) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY notifications_dedup (event_dedup_key),
    KEY notifications_session (session_id, created_at),
    CONSTRAINT notifications_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT notifications_interaction_fk FOREIGN KEY (interaction_id) REFERENCES interactions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_outbox (
    id CHAR(36) NOT NULL PRIMARY KEY,
    notification_id CHAR(36) NOT NULL,
    subscription_id VARCHAR(64) NOT NULL,
    attempt INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NOT NULL,
    status VARCHAR(32) NOT NULL,
    result VARCHAR(191) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY notification_outbox_dedup (notification_id, subscription_id),
    KEY notification_outbox_status (status, next_attempt_at),
    CONSTRAINT notification_outbox_notification_fk FOREIGN KEY (notification_id) REFERENCES notifications (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 9, updated_at = UTC_TIMESTAMP() WHERE id = 1;
