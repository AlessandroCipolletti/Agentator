ALTER TABLE workflow_definitions
    ADD COLUMN current_version INT UNSIGNED NOT NULL DEFAULT 0 AFTER description,
    MODIFY draft_json JSON NOT NULL;

UPDATE workflow_definitions
SET current_version = CASE WHEN draft_json IS NULL THEN 0 ELSE 1 END,
    draft_json = COALESCE(draft_json, JSON_OBJECT('schemaVersion', 1, 'inputs', JSON_ARRAY(), 'blocks', JSON_ARRAY()))
WHERE 1 = 1;

CREATE TABLE IF NOT EXISTS workflow_versions (
    definition_id CHAR(36) NOT NULL,
    version INT UNSIGNED NOT NULL,
    schema_version INT UNSIGNED NOT NULL,
    program_json JSON NOT NULL,
    created_at DATETIME NOT NULL,
    PRIMARY KEY (definition_id, version),
    CONSTRAINT workflow_versions_definition_fk FOREIGN KEY (definition_id) REFERENCES workflow_definitions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO workflow_versions (definition_id, version, schema_version, program_json, created_at)
SELECT id, 1, JSON_EXTRACT(draft_json, '$.schemaVersion'), draft_json, updated_at
FROM workflow_definitions
WHERE current_version = 1;

UPDATE schema_meta SET schema_version = 24, updated_at = UTC_TIMESTAMP() WHERE id = 1;