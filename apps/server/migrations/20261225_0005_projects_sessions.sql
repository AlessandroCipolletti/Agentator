CREATE TABLE IF NOT EXISTS projects (
    id CHAR(36) NOT NULL PRIMARY KEY,
    workspace_id CHAR(36) NOT NULL,
    name VARCHAR(191) NOT NULL,
    description VARCHAR(1000) NULL,
    defaults_json JSON NOT NULL,
    sort_order INT NOT NULL DEFAULT 0,
    scope_revision INT UNSIGNED NOT NULL DEFAULT 1,
    archived_at DATETIME NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY projects_workspace_archive (workspace_id, archived_at, sort_order, name),
    CONSTRAINT projects_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS project_roots (
    project_id CHAR(36) NOT NULL,
    folder_id CHAR(36) NOT NULL,
    permissions VARCHAR(16) NOT NULL,
    is_primary TINYINT(1) NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, folder_id),
    KEY project_roots_primary (project_id, is_primary),
    CONSTRAINT project_roots_project_fk FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT project_roots_folder_fk FOREIGN KEY (folder_id) REFERENCES folder_inventory (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    project_id CHAR(36) NULL,
    workspace_id CHAR(36) NOT NULL,
    worker_id CHAR(36) NOT NULL,
    scope_snapshot JSON NOT NULL,
    scope_revision INT UNSIGNED NOT NULL,
    title VARCHAR(191) NOT NULL,
    mode_default VARCHAR(64) NULL,
    model_default VARCHAR(64) NULL,
    profile_alias VARCHAR(64) NULL,
    native_session_ref VARCHAR(191) NULL,
    state VARCHAR(32) NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    last_activity_at DATETIME NOT NULL,
    archived_at DATETIME NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY sessions_project_archive_activity (project_id, archived_at, last_activity_at),
    KEY sessions_workspace_archive (workspace_id, archived_at),
    KEY sessions_state (state),
    CONSTRAINT sessions_project_fk FOREIGN KEY (project_id) REFERENCES projects (id),
    CONSTRAINT sessions_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 5, updated_at = UTC_TIMESTAMP() WHERE id = 1;
