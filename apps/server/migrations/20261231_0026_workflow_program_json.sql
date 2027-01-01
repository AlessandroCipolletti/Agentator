ALTER TABLE workflow_definitions
    CHANGE draft_json program_json JSON NULL;

UPDATE schema_meta SET schema_version = 26, updated_at = UTC_TIMESTAMP() WHERE id = 1;
