CREATE TABLE IF NOT EXISTS workflow_definitions (
    id CHAR(36) NOT NULL PRIMARY KEY,
    name VARCHAR(191) NOT NULL,
    description VARCHAR(1000) NULL,
    current_version INT UNSIGNED NOT NULL DEFAULT 0,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    archived_at DATETIME NULL,
    draft_json JSON NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    KEY workflow_definitions_list (archived_at, enabled, name, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workflow_versions (
    definition_id CHAR(36) NOT NULL,
    version INT UNSIGNED NOT NULL,
    schema_version INT UNSIGNED NOT NULL,
    program_json JSON NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (definition_id, version),
    CONSTRAINT workflow_versions_definition_fk FOREIGN KEY (definition_id) REFERENCES workflow_definitions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

UPDATE schema_meta SET schema_version = 12, updated_at = UTC_TIMESTAMP() WHERE id = 1;
