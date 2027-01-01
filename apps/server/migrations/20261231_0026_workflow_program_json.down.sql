ALTER TABLE workflow_definitions
    CHANGE program_json draft_json JSON NULL;

UPDATE schema_meta SET schema_version = 25, updated_at = UTC_TIMESTAMP() WHERE id = 1;
