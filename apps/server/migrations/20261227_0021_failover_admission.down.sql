ALTER TABLE owner_budget_settings DROP COLUMN cross_account_aggregation;

ALTER TABLE sessions
    DROP COLUMN failover_alias,
    DROP COLUMN context_loss,
    DROP COLUMN rehydration_reason,
    DROP COLUMN rehydration_required;

ALTER TABLE credentials_metadata
    DROP COLUMN throttle_until,
    DROP COLUMN retry_on_confirmed_reset,
    DROP COLUMN permit_failover;

UPDATE schema_meta SET schema_version = 20, updated_at = UTC_TIMESTAMP() WHERE id = 1;
