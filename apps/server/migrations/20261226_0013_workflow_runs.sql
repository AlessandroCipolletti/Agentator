CREATE TABLE IF NOT EXISTS workflow_runs (
    id CHAR(36) NOT NULL PRIMARY KEY,
    session_id CHAR(36) NOT NULL,
    definition_id CHAR(36) NOT NULL,
    version INT UNSIGNED NOT NULL,
    program_json JSON NOT NULL,
    original_text TEXT NOT NULL,
    attachment_refs JSON NULL,
    model_defaults JSON NOT NULL,
    scope_snapshot JSON NOT NULL,
    status VARCHAR(32) NOT NULL,
    cursor_json JSON NOT NULL,
    policy_json JSON NOT NULL,
    counts_json JSON NOT NULL,
    active_turn_id CHAR(36) NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    finished_at DATETIME NULL,
    updated_at DATETIME NOT NULL,
    KEY workflow_runs_session_status (session_id, status),
    KEY workflow_runs_status (status, updated_at),
    CONSTRAINT workflow_runs_session_fk FOREIGN KEY (session_id) REFERENCES sessions (id),
    CONSTRAINT workflow_runs_definition_fk FOREIGN KEY (definition_id) REFERENCES workflow_definitions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_block_runs (
    id CHAR(36) NOT NULL PRIMARY KEY,
    run_id CHAR(36) NOT NULL,
    execution_key VARCHAR(191) NOT NULL,
    block_id VARCHAR(64) NOT NULL,
    frame_json JSON NOT NULL,
    input_json JSON NULL,
    output_json JSON NULL,
    refs_json JSON NULL,
    status VARCHAR(32) NOT NULL,
    turn_id CHAR(36) NULL,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY workflow_block_runs_execution_key (execution_key),
    KEY workflow_block_runs_run (run_id, created_at),
    CONSTRAINT workflow_block_runs_run_fk FOREIGN KEY (run_id) REFERENCES workflow_runs (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_variables (
    id CHAR(36) NOT NULL PRIMARY KEY,
    run_id CHAR(36) NOT NULL,
    frame_scope VARCHAR(191) NOT NULL,
    name VARCHAR(64) NOT NULL,
    value_json JSON NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY workflow_variables_scope_name (run_id, frame_scope, name),
    KEY workflow_variables_run (run_id),
    CONSTRAINT workflow_variables_run_fk FOREIGN KEY (run_id) REFERENCES workflow_runs (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE turns MODIFY block_execution_key VARCHAR(191) NULL;

UPDATE schema_meta SET schema_version = 13, updated_at = UTC_TIMESTAMP() WHERE id = 1;
