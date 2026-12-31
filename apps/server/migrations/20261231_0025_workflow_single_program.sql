UPDATE workflow_definitions d
INNER JOIN workflow_versions v ON v.definition_id = d.id AND v.version = d.current_version
SET d.draft_json = v.program_json
WHERE d.current_version > 0;

DROP TABLE IF EXISTS workflow_versions;

ALTER TABLE workflow_definitions
    DROP COLUMN current_version,
    MODIFY draft_json JSON NULL;

UPDATE schema_meta SET schema_version = 25, updated_at = UTC_TIMESTAMP() WHERE id = 1;