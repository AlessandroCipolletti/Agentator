# Step 1 — Local API key metadata and per-key reset probes

## Goal

Make the Mac worker the source of truth for the API key list: name, priority, masked identifier, health, allowance, and **that key’s own** reset time. Secret entry stays on the CLI. Do not change dispatch selection, quota switching, or the session/Settings UI in this step.

After this step, existing session profile selection must still work.

## Depends on

Nothing. This is the first step.

## Product rules for this step

- `pnpm credentials:add <name>` remains the only way to save a raw key.
- The alias is the key name.
- Priority can be set at add time. Default for a new API key stays `100` unless a priority argument is given.
- `cached-login` stays in local metadata for the later fallback, but this step does not change how sessions choose it.
- Probe `grok usage --json` once per API key by injecting that key. Do not copy the cached-login reset time onto every key.
- Remaining quota stays `unknown`. Do not invent percentages.
- Raw secrets stay in Keychain or `AGENT_DATA_DIR/credentials/{id}.secret`. `profiles.json` stays secret-free and mode `0600`.
- Generic xAI inference keys stay rejected.

## Current code

- Local store: [`apps/worker/src/credentials/store.ts`](../../apps/worker/src/credentials/store.ts)
  - `addUserApiKey()` creates a `user_api_key` profile with priority `100`.
  - `loadProfiles()` always keeps `cached-login`.
  - `expireLocalHealth()` restores an exhausted profile only when `retryOnConfirmedReset` is true.
- Secrets: [`apps/worker/src/credentials/secret-store.ts`](../../apps/worker/src/credentials/secret-store.ts)
- CLI: [`apps/worker/src/cli.ts`](../../apps/worker/src/cli.ts)
  - `credentials-add` / `credentials-replace` take only the alias.
  - `credentials-list` prints alias, method, mask, health, enabled. It does not print priority or reset time.
- Health publish: [`apps/worker/src/credentials/status.ts`](../../apps/worker/src/credentials/status.ts)
  - `inspectPlanUsage()` runs `grok usage --json` with the sanitized host env, which is the cached login.
  - `refreshLocalHealth()` assigns that same `plan.resetAt` to every profile.
  - `inspectUserApiKey()` already probes `whoami` with that key’s `CURSOR_API_KEY`.
- Remote publish path: worker heartbeat / `POST /api/v1/worker/credential-status` → [`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php) `publishStatus()`.
- Server table already has `priority`, `reset_at`, `health`, `account_allowance_ref`: [`apps/server/migrations/20261227_0019_credentials_usage.sql`](../../apps/server/migrations/20261227_0019_credentials_usage.sql)
- Current schema version is `20270101_0027_draft_attachments` / `schema_meta` 27. This step should not need a migration unless a new metadata column is truly required. Prefer reusing existing columns.

## Required changes

### CLI and store

Update [`apps/worker/src/cli.ts`](../../apps/worker/src/cli.ts) and [`apps/worker/src/credentials/store.ts`](../../apps/worker/src/credentials/store.ts):

- Accept an optional priority on add, for example `pnpm credentials:add work-key 1`.
- Keep hidden secret input. Never echo the secret.
- `credentials-list` should print name, method, mask, health, enabled, priority, and reset time when known.
- `addUserApiKey()` must persist the chosen priority.
- Keep rejecting alias `cached-login` for API keys.
- Keep `replace` and `remove` working. `cached-login` still cannot be removed.

### Per-key usage probe

Update [`apps/worker/src/credentials/status.ts`](../../apps/worker/src/credentials/status.ts):

- Change `inspectPlanUsage()` so it can run under a specific key environment.
- For each `user_api_key` profile, inject that key as `CURSOR_API_KEY` after `sanitizeAgentEnv()`, then run `grok usage --json`.
- Store that key’s own `resetsAt` on `profile.resetAt`.
- For `cached-login`, keep probing the cached login environment.
- If a per-key usage probe fails, leave that key’s `resetAt` unchanged or `null`. Do not copy another key’s reset time.
- Keep `remainingQuotaStatus: "unknown"`.
- Keep `publishPayload()` free of raw secrets.

### Local reset bookkeeping

Update `expireLocalHealth()` in [`apps/worker/src/credentials/store.ts`](../../apps/worker/src/credentials/store.ts) only as needed so a key with a confirmed `resetAt` in the past can become `ready` again locally. Do not implement server-side rotation in this step.

Do not require the owner-facing `retryOnConfirmedReset` flag for this local restore. The later rotation design always returns to a higher-priority key when its period ends.

### Server publish

[`apps/server/src/Credential/CredentialService.php`](../../apps/server/src/Credential/CredentialService.php) `publishStatus()` / `upsertPublished()` must keep accepting per-profile `resetAt`, `priority`, `health`, and allowance metadata. Confirm a published API key no longer inherits the cached-login reset time.

Do not change `resolveAlias()`, `sessionAlias()`, `handleQuotaBoundary()`, or session create in this step.

## Files to change

- [`apps/worker/src/cli.ts`](../../apps/worker/src/cli.ts)
- [`apps/worker/src/credentials/store.ts`](../../apps/worker/src/credentials/store.ts)
- [`apps/worker/src/credentials/status.ts`](../../apps/worker/src/credentials/status.ts)
- [`apps/worker/tests/credentials.test.mjs`](../../apps/worker/tests/credentials.test.mjs)
- [`apps/worker/tests/cli.test.mjs`](../../apps/worker/tests/cli.test.mjs)
- [`package.json`](../../package.json) only if the CLI usage text or scripts need the optional priority argument documented

## Files not to change in this step

- Session pages and Settings UI
- [`apps/server/src/Session/TurnService.php`](../../apps/server/src/Session/TurnService.php) dispatch alias selection
- Failover / rehydration behavior
- Budget policy

## Tests

Update worker tests. Add coverage for:

- add with a name and priority persists both
- list shows priority
- two API keys can publish two different `resetAt` values
- a failed per-key usage probe does not copy another key’s reset time
- published payload still contains no raw secret
- inference keys still rejected
- `profiles.json` still contains no secret

Keep existing masking, Keychain/file store, and CLI hidden-input tests passing.

## Verification

```bash
pnpm --filter @agentator/worker test
```

If server publish assertions are added:

```bash
pnpm test:server
```

Do not run browser tests.

## Exit criteria

- CLI can add a named key with priority and list it without printing the secret.
- Each API key publishes its own health and reset time.
- Cached-login usage is no longer copied onto every API key.
- Existing session profile selection still works.
- Worker tests pass.

## Do not start step 2 until

All exit criteria above are true.
