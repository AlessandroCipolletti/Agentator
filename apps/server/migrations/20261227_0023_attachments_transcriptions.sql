CREATE TABLE IF NOT EXISTS storage_limits (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    max_file_bytes INT UNSIGNED NOT NULL DEFAULT 2097152,
    max_audio_bytes INT UNSIGNED NOT NULL DEFAULT 2097152,
    max_audio_seconds INT UNSIGNED NOT NULL DEFAULT 600,
    max_attachments_per_session INT UNSIGNED NOT NULL DEFAULT 8,
    retention_hours INT UNSIGNED NOT NULL DEFAULT 72,
    retain_audio TINYINT(1) NOT NULL DEFAULT 0,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO storage_limits
    (id, max_file_bytes, max_audio_bytes, max_audio_seconds, max_attachments_per_session, retention_hours, retain_audio, revision, updated_at)
VALUES
    (1, 2097152, 2097152, 600, 8, 72, 0, 1, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE updated_at = UTC_TIMESTAMP();

CREATE TABLE IF NOT EXISTS attachments (
    id CHAR(36) NOT NULL PRIMARY KEY,
    kind VARCHAR(32) NOT NULL,
    display_name VARCHAR(191) NOT NULL,
    storage_key VARCHAR(64) NULL,
    local_root_id VARCHAR(64) NULL,
    local_relative_path VARCHAR(512) NULL,
    mime_type VARCHAR(127) NOT NULL,
    byte_size INT UNSIGNED NOT NULL,
    content_hash CHAR(64) NOT NULL,
    session_id CHAR(36) NULL,
    run_id CHAR(36) NULL,
    auth_session_id CHAR(36) NULL,
    retention_status VARCHAR(16) NOT NULL,
    preview_text MEDIUMTEXT NULL,
    preview_truncated TINYINT(1) NOT NULL DEFAULT 0,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    deleted_at DATETIME NULL,
    KEY attachments_session (session_id, retention_status),
    KEY attachments_run (run_id),
    KEY attachments_retention (retention_status, updated_at),
    CONSTRAINT attachments_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT attachments_run_fk FOREIGN KEY (run_id) REFERENCES workflow_runs (id),
    CONSTRAINT attachments_auth_fk FOREIGN KEY (auth_session_id) REFERENCES auth_sessions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attachment_listings (
    session_id CHAR(36) NOT NULL PRIMARY KEY,
    files_json MEDIUMTEXT NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL,
    CONSTRAINT attachment_listings_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS transcription_jobs (
    id CHAR(36) NOT NULL PRIMARY KEY,
    session_id CHAR(36) NOT NULL,
    audio_attachment_id CHAR(36) NOT NULL,
    draft_revision INT UNSIGNED NOT NULL,
    cursor_start INT UNSIGNED NOT NULL,
    cursor_end INT UNSIGNED NOT NULL,
    language VARCHAR(8) NOT NULL,
    status VARCHAR(16) NOT NULL,
    transcript_text MEDIUMTEXT NULL,
    error_summary VARCHAR(191) NULL,
    worker_id CHAR(36) NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    finished_at DATETIME NULL,
    KEY transcription_jobs_session (session_id, status),
    KEY transcription_jobs_status (status, updated_at),
    CONSTRAINT transcription_jobs_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT transcription_jobs_audio_fk FOREIGN KEY (audio_attachment_id) REFERENCES attachments (id),
    CONSTRAINT transcription_jobs_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 23, updated_at = UTC_TIMESTAMP() WHERE id = 1;
