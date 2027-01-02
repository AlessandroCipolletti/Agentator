# Step 5 — Closeout and full-path confirmation

## Goal

Confirm the five-step series produced the requested product: a Mac-local API key list, automatic priority and period-aware rotation, no profile picker, CLI-only secret entry, cached-login fallback only when no API keys exist, and notification only when every key is exhausted.

This step does not add new product behavior unless a gap from steps 1–4 is found.

## Depends on

- [Step 1](01-local-key-metadata.plan.md)
- [Step 2](02-automatic-dispatch-selection.plan.md)
- [Step 3](03-exhaustion-handoff-restore.plan.md)
- [Step 4](04-remove-profile-ui.plan.md)

## Full-path checklist

Confirm all of the following in source and tests:

- Secrets are added only with `pnpm credentials:add` and stored in Keychain or a private file.
- Remote APIs and Settings never accept or return a raw key.
- Each key has a name and priority.
- Dispatch uses the highest-priority available key.
- Empty key list uses cached Grok login.
- If any API key exists, cached login is not used for dispatch.
- Confirmed exhaustion of key 1 continues on key 2 at a safe boundary.
- When key 1’s confirmed reset time arrives, the next request uses key 1 again.
- Throttle, auth failure, and unknown errors do not rotate keys.
- Shared-pool keys are not treated as extra capacity.
- Unknown reset times are not invented.
- Mid-turn quota stays recovering and does not switch.
- Identity change starts a replacement native session and records context/cache loss.
- All keys exhausted pauses the session, keeps the queue, and notifies.
- Session pages have no credential profile picker.
- Settings shows name, priority, status, reset time, and CLI instructions.
- Budget/concurrency settings remain reachable.
- Client prompts cannot choose a key.

## Tests to run

```bash
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
pnpm test:server
```

If a server test fails, inspect whether it is caused by this series or is a known unrelated failure. The workflow restart checks `restart GET returns the same status` and `restart GET returns the same cursor` have previously failed independently of this work. Do not treat those as closeout blockers unless this series caused them.

Also run source inspection for leftover profile-picker copy:

- `Credential profile`
- `Change profile at this safe boundary`
- `Rehydrate explicitly`
- `Permit failover`
- session create `profileAlias`

Leftover internal alias fields used only for audit are acceptable. Leftover user-facing profile choice is not.

## Security checks

- `GET /api/v1/credentials` still omits raw keys.
- Worker publish still rejects secret payloads.
- `profiles.json` still contains no secret.
- Logs and transcripts still redact key-like strings.
- Host `CURSOR_API_KEY` / `XAI_API_KEY` / `GROK_BUILD_API_KEY` are still stripped from the agent environment except for the selected key injected into that adapter process.

Relevant existing tests:

- [`apps/server/tests/SecurityAuditTest.php`](../../apps/server/tests/SecurityAuditTest.php)
- [`apps/server/tests/CredentialTest.php`](../../apps/server/tests/CredentialTest.php)
- [`apps/worker/tests/credentials.test.mjs`](../../apps/worker/tests/credentials.test.mjs)
- [`apps/worker/tests/adapter.test.mjs`](../../apps/worker/tests/adapter.test.mjs)

## What not to do

- Do not run browser, viewport, screenshot, or click-through checks.
- Do not exhaust a real paid Grok account.
- Do not add remote raw-key entry.
- Do not commit unless the owner asks.

## Exit criteria

- Worker, web, and server suites for this series pass, except previously known unrelated failures that are identified as such.
- The full-path checklist is true.
- Any remaining owner-only UI check is recorded as not run by the agent.
- The product matches the rules in [00-index.plan.md](00-index.plan.md).
