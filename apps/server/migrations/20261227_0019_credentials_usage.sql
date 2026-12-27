CREATE TABLE IF NOT EXISTS credentials_metadata (
    id CHAR(36) NOT NULL PRIMARY KEY,
    worker_id CHAR(36) NOT NULL,
    alias VARCHAR(64) NOT NULL,
    provider_product VARCHAR(64) NOT NULL,
    credential_method VARCHAR(32) NOT NULL,
    masked_identifier VARCHAR(64) NOT NULL,
    account_allowance_ref VARCHAR(64) NULL,
    allowance_known TINYINT(1) NOT NULL DEFAULT 0,
    capabilities_json JSON NOT NULL,
    health VARCHAR(32) NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    permitted_models_json JSON NOT NULL,
    allow_fast TINYINT(1) NOT NULL DEFAULT 0,
    allow_paid_third_party TINYINT(1) NOT NULL DEFAULT 0,
    priority INT NOT NULL DEFAULT 100,
    policy_group VARCHAR(64) NULL,
    last_check_at DATETIME NULL,
    usage_json JSON NULL,
    reset_at DATETIME NULL,
    remaining_quota_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
    blocked_reason VARCHAR(191) NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    created_at DATETIME NOT NULL,
    updated_at DATETIME NOT NULL,
    UNIQUE KEY credentials_worker_alias (worker_id, alias),
    KEY credentials_worker_health (worker_id, health),
    CONSTRAINT credentials_worker_fk FOREIGN KEY (worker_id) REFERENCES workers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS usage_records (
    id CHAR(36) NOT NULL PRIMARY KEY,
    turn_id CHAR(36) NULL,
    profile_id CHAR(36) NULL,
    profile_alias VARCHAR(64) NULL,
    account_allowance_ref VARCHAR(64) NULL,
    input_tokens INT NULL,
    output_tokens INT NULL,
    cache_read_tokens INT NULL,
    cache_creation_tokens INT NULL,
    reasoning_tokens INT NULL,
    total_tokens INT NULL,
    billed_amount DECIMAL(12, 6) NULL,
    billed_class VARCHAR(16) NOT NULL,
    remaining_quota_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
    source VARCHAR(64) NOT NULL,
    recorded_at DATETIME NOT NULL,
    provider_report_key VARCHAR(191) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE KEY usage_provider_report (provider_report_key),
    KEY usage_profile_recorded (profile_alias, recorded_at),
    KEY usage_turn (turn_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS owner_budget_settings (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    max_turns INT UNSIGNED NULL,
    time_cap_seconds INT UNSIGNED NULL,
    max_parallel_sessions INT UNSIGNED NOT NULL DEFAULT 3,
    hard_dollar_cap DECIMAL(12, 6) NULL,
    require_precise_dollar_cap TINYINT(1) NOT NULL DEFAULT 0,
    provider_spending_policy VARCHAR(64) NOT NULL DEFAULT 'unverified',
    provider_spending_notes VARCHAR(500) NULL,
    official_dashboard_url VARCHAR(191) NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO owner_budget_settings (
    id, max_turns, time_cap_seconds, max_parallel_sessions, hard_dollar_cap, require_precise_dollar_cap,
    provider_spending_policy, provider_spending_notes, official_dashboard_url, revision, updated_at
) VALUES (
    1, NULL, NULL, 3, NULL, 0,
    'unverified',
    'Step 01 recorded payAsYouGo.mode unlimited and usedCents 0. Auto Top-up dashboard confirmation was not run. Application limits supplement provider-side controls.',
    'https://grok.com/dashboard/billing',
    1, UTC_TIMESTAMP()
)
ON DUPLICATE KEY UPDATE updated_at = updated_at;

UPDATE schema_meta SET schema_version = 19, updated_at = UTC_TIMESTAMP() WHERE id = 1;
