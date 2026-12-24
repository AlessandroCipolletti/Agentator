# Progress

## Step 01 — Provider contract and subscription/billing validation

**Result: PASS**

Date: 2026-12-24  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: version pin, capability matrix, redacted smoke harness, billing-path evidence, usage/error classification, no-overage findings, host checklist where access exists.  
Out of scope and not started: Step 02+, product UI, monorepo, login, worker transport, product tables.

PASS here means the Step 01 exit gate was met with recorded limitations. It does not mean Steps 02–03 capabilities are proven.

### Pinned versions

- Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`). Update `2.0.25` was available and not installed.
- `@cursor/sdk@1.7.0` pinned in `scripts/provider-smoke/package.json` and `pnpm-lock.yaml`.
- Node `v26.13.1`, pnpm `10.32.1`.

### Commands and results

```bash
grok version
grok about
grok whoami
grok models
grok usage --json
cd scripts/provider-smoke && pnpm install && pnpm test && pnpm probe && pnpm smoke
php -v
php -m
composer --version
```

- Unit tests: 6 passed (`redact`, error-class mapping, billed-amount classes).
- Probe: CLI Ultra login, SDK package metadata, ACP `initialize` succeeded.
- Smoke: cached Grok Build login, temp cwd, model `grok-4.7`, reply `STEP01_OK`.
- Session usage after the recorded smoke: session `85b85187-409a-4ca7-9706-6b1ef639bc92`, `primaryModelId` `grok-4.7`, 1 model call, 18749 total tokens.

A first smoke on session `d4dfed30-a4c9-47f4-a52a-9f232826e8ea` also returned `STEP01_OK`. The harness was then corrected so token counts were not redacted, and one additional tiny call was recorded.

### Redacted billing evidence

| Field | Value | Source / time |
|---|---|---|
| Auth | Cached `grok login` via cursor.com | `grok whoami` / `grok models`, 2026-12-24 |
| `XAI_API_KEY` | Unset | Process environment |
| Plan | Ultra | `grok usage --json` |
| Period | Weekly, reset `2026-12-28T16:45:00Z` | `grok usage --json` |
| Model | `grok-4.7` first-party | Requested flag and session usage |
| Weekly usedPercent before/after smoke | `9.455727051177904` / unchanged at displayed precision | `grok usage --json` around `2026-12-24T01:34Z` |
| Weekly usedPercent later | `9.675963534615038` | `grok usage --json` at `2026-12-24T01:39:12Z` |
| payAsYouGo | `mode: unlimited`, `usedCents: 0` before, after, and later | `grok usage --json` |
| Session billed dollars | Unknown. Session usage omitted cost even after delay. | `grok usage 85b85187-409a-4ca7-9706-6b1ef639bc92` |
| Dashboard | Official usage/billing pages required interactive sign-in | Browser check, not scraped |

The call used the logged-in Ultra Grok Build account and a first-party included model. It did not use a generic xAI inference key. The later weekly-pool increase cannot be attributed solely to the smoke, because this Cursor session also uses the same Ultra pool. Remaining quota was not computed from list price.

SDK live billing was not run: `Cursor.auth.status()` was `logged-out`, and no SDK user key was present. A live invalid SDK key returned HTTP 401 `AuthenticationError`.

### Matrix summary

See `docs/provider-capabilities.md`.

- CLI headless: session create, model override, Ultra entitlement, and session token usage proven.
- ACP: initialize, cached-token auth advertisement, image prompt capability, and session list/resume/close advertisements proven. Prompt, permission, Plan, and elicitation not proven.
- SDK: types and docs inspected. Live local agent behavior unproven. Invalid SDK key rejected with 401.
- Headless SDK permission flow: documented absent by default.
- SDK sandbox reads: documented unrestricted. Insufficient for later confinement.

### Classification examples

Fixture mapping:

- 429 / rate limited → transient throttle / `throttled`
- `resource_exhausted` / allowance exhausted → hard quota / `exhausted`
- 401 invalid key → auth failure / `auth_failed`
- billing disabled → auth failure / `disabled`
- account restriction → `unavailable`
- socket hang up → unknown

Smoke billed amount class: `unknown`. Prepaid `usedCents: 0` is recorded separately.

### Host checklist status

Local Mac PHP 8.5.9 has PDO, pdo_mysql, openssl, JSON, mbstring, curl, and Composer. A throwaway local MariaDB 11.8.10 container proved InnoDB rollback/commit through PHP PDO, then was stopped. Production host, HTTPS, private storage, rewrite routing, and production cron were not accessible and were not invented. Details: `docs/deployment.md`.

### No-overage findings

`payAsYouGo.mode` is `unlimited` with `usedCents: 0`. Docs say Auto Top-up is the extra-charge control and is off until enabled. Already-purchased prepaid credit may still be consumed. A monthly additional-usage limit can stop paid extra usage even if credit remains. Dashboard confirmation of Auto Top-up, prepaid balance, and spend limits needs owner login. Zero overage is not promised.

### Remaining Step 02 / 03 unknowns

- Native Plan questions and permission round-trip
- Strict multi-root confinement, including SDK sandbox read caveat
- Session resume across CLI, ACP, and SDK
- Quota measurements and authorized failover
- Production PHP/MySQL/HTTPS/push
- iPhone push
- Transport ADR

Personal-account quota aggregation is not claimed as permitted.

### Tests not run

- Live SDK `Agent.create` / `Agent.prompt` / `getUsage`
- CLI resume, Plan mode, `--add-dir`, sandbox confinement
- ACP `authenticate`, `session/new`, `session/prompt`, permission, elicitation
- Induced provider 429 or quota exhaustion against the paid account
- Dashboard inspection of Auto Top-up, prepaid balance, invoices, and spend limits (interactive login required)
- Production host checks
- Browser / UI tests (no product UI)
- iPhone push

### Migrations

None.

### Next

Wait for the owner. Step 02 is native sessions, isolation, and recovery feasibility. Do not start product UI.
