CREATE TABLE IF NOT EXISTS workspaces (
    id CHAR(36) NOT NULL PRIMARY KEY,
    worker_id CHAR(36) NOT NULL,
    display_label VARCHAR(191) NOT NULL,
    root_ref VARCHAR(191) NOT NULL,
    inventory_revision INT UNSIGNED NOT NULL DEFAULT 0,
    last_inventory_at DATETIME NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY workspaces_worker_id (worker_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS folder_inventory (
    id CHAR(36) NOT NULL PRIMARY KEY,
    workspace_id CHAR(36) NOT NULL,
    stable_root_id VARCHAR(64) NOT NULL,
    relative_path VARCHAR(512) NOT NULL,
    git_branch VARCHAR(191) NULL,
    git_remote_alias VARCHAR(191) NULL,
    status VARCHAR(32) NOT NULL,
    inventory_revision INT UNSIGNED NOT NULL,
    UNIQUE KEY folder_inventory_mapping (workspace_id, stable_root_id),
    KEY folder_inventory_workspace (workspace_id, inventory_revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS commands (
    id CHAR(36) NOT NULL PRIMARY KEY,
    type VARCHAR(64) NOT NULL,
    worker_id CHAR(36) NOT NULL,
    session_id CHAR(36) NULL,
    payload JSON NOT NULL,
    turn_id CHAR(36) NULL,
    sequence INT UNSIGNED NOT NULL,
    status VARCHAR(32) NOT NULL,
    dedup_key VARCHAR(191) NOT NULL,
    lease_owner CHAR(36) NULL,
    lease_expires_at DATETIME NULL,
    fencing_generation INT UNSIGNED NOT NULL DEFAULT 0,
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    expires_at DATETIME NULL,
    result_json JSON NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY commands_dedup_key (dedup_key),
    KEY commands_queue (status, next_attempt_at),
    KEY commands_worker_status (worker_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS changes (
    cursor_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(64) NOT NULL,
    entity_id CHAR(36) NOT NULL,
    revision INT UNSIGNED NOT NULL,
    event_kind VARCHAR(64) NOT NULL,
    created_at DATETIME NOT NULL,
    KEY changes_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS execution_receipts (
    id CHAR(36) NOT NULL PRIMARY KEY,
    command_id CHAR(36) NOT NULL,
    attempt INT UNSIGNED NOT NULL,
    fencing_generation INT UNSIGNED NOT NULL,
    worker_receipt JSON NOT NULL,
    terminal_status VARCHAR(32) NOT NULL,
    dedup_evidence VARCHAR(191) NOT NULL,
    git_summary JSON NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY execution_receipts_attempt (command_id, attempt, fencing_generation)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS worker_events (
    worker_id CHAR(36) NOT NULL,
    event_id VARCHAR(64) NOT NULL,
    command_id CHAR(36) NULL,
    payload JSON NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (worker_id, event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE workers ADD KEY workers_heartbeat_at (heartbeat_at);

UPDATE schema_meta SET schema_version = 4, updated_at = UTC_TIMESTAMP() WHERE id = 1;
