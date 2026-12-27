CREATE TABLE IF NOT EXISTS push_subscriptions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    auth_session_id CHAR(36) NOT NULL,
    endpoint VARCHAR(512) NOT NULL,
    p256dh VARCHAR(255) NOT NULL,
    auth_secret VARCHAR(255) NOT NULL,
    user_agent VARCHAR(191) NULL,
    active TINYINT(1) NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    UNIQUE KEY push_subscriptions_endpoint (endpoint),
    KEY push_subscriptions_session (auth_session_id, active),
    CONSTRAINT push_subscriptions_session_fk FOREIGN KEY (auth_session_id) REFERENCES auth_sessions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notification_preferences (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    native_request TINYINT(1) NOT NULL DEFAULT 1,
    serious_failure TINYINT(1) NOT NULL DEFAULT 1,
    quota_blocked TINYINT(1) NOT NULL DEFAULT 1,
    workflow_complete TINYINT(1) NOT NULL DEFAULT 1,
    session_complete TINYINT(1) NOT NULL DEFAULT 1,
    worker_offline TINYINT(1) NOT NULL DEFAULT 0,
    include_session_title TINYINT(1) NOT NULL DEFAULT 0,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO notification_preferences
    (id, native_request, serious_failure, quota_blocked, workflow_complete, session_complete, worker_offline, include_session_title, revision, updated_at)
VALUES
    (1, 1, 1, 1, 1, 1, 0, 0, 1, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE updated_at = UTC_TIMESTAMP();

ALTER TABLE notification_outbox
    MODIFY subscription_id VARCHAR(64) NOT NULL;

UPDATE schema_meta SET schema_version = 22, updated_at = UTC_TIMESTAMP() WHERE id = 1;
