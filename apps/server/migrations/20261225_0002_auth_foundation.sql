CREATE TABLE IF NOT EXISTS auth_sessions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    token_hash CHAR(64) NOT NULL,
    device_alias VARCHAR(191) NOT NULL,
    csrf_hash CHAR(64) NOT NULL,
    issued_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    last_used_at DATETIME NOT NULL,
    user_agent VARCHAR(255) NULL,
    source_ip VARCHAR(64) NULL,
    UNIQUE KEY auth_sessions_token_hash (token_hash),
    KEY auth_sessions_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workers (
    id CHAR(36) NOT NULL PRIMARY KEY,
    installation_id CHAR(36) NOT NULL,
    token_hash CHAR(64) NOT NULL,
    approved_name VARCHAR(191) NOT NULL,
    epoch INT UNSIGNED NOT NULL DEFAULT 1,
    capabilities JSON NOT NULL,
    version VARCHAR(64) NULL,
    heartbeat_at DATETIME NULL,
    status VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY workers_installation_id (installation_id),
    UNIQUE KEY workers_token_hash (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS idempotency_records (
    id CHAR(36) NOT NULL PRIMARY KEY,
    scope VARCHAR(191) NOT NULL,
    client_key VARCHAR(128) NOT NULL,
    body_hash CHAR(64) NOT NULL,
    response_json JSON NOT NULL,
    status_code INT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    UNIQUE KEY idempotency_scope_key (scope, client_key),
    KEY idempotency_expires_at (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_events (
    id CHAR(36) NOT NULL PRIMARY KEY,
    event_type VARCHAR(64) NOT NULL,
    actor_kind VARCHAR(32) NOT NULL,
    entity_type VARCHAR(64) NULL,
    entity_id CHAR(36) NULL,
    result VARCHAR(32) NOT NULL,
    created_at DATETIME NOT NULL,
    metadata JSON NULL,
    KEY audit_events_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_throttle (
    source_key VARCHAR(191) NOT NULL PRIMARY KEY,
    failures INT UNSIGNED NOT NULL,
    window_started_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_meta (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    password_fingerprint CHAR(64) NOT NULL,
    updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 2, updated_at = UTC_TIMESTAMP() WHERE id = 1;
