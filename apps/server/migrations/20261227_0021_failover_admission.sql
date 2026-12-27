ALTER TABLE credentials_metadata
    ADD COLUMN permit_failover TINYINT(1) NOT NULL DEFAULT 0 AFTER policy_group,
    ADD COLUMN retry_on_confirmed_reset TINYINT(1) NOT NULL DEFAULT 0 AFTER permit_failover,
    ADD COLUMN throttle_until DATETIME NULL AFTER reset_at;

ALTER TABLE sessions
    ADD COLUMN rehydration_required TINYINT(1) NOT NULL DEFAULT 0 AFTER profile_alias,
    ADD COLUMN rehydration_reason VARCHAR(191) NULL AFTER rehydration_required,
    ADD COLUMN context_loss TINYINT(1) NOT NULL DEFAULT 0 AFTER rehydration_reason,
    ADD COLUMN failover_alias VARCHAR(64) NULL AFTER context_loss;

ALTER TABLE owner_budget_settings
    ADD COLUMN cross_account_aggregation TINYINT(1) NOT NULL DEFAULT 0 AFTER require_precise_dollar_cap;

UPDATE schema_meta SET schema_version = 21, updated_at = UTC_TIMESTAMP() WHERE id = 1;
