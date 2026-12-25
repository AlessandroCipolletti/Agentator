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

## Step 02 — Native sessions, multi-root isolation and recovery feasibility

**Result: PASS**

Date: 2026-12-24  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
CLI: Grok Build `2.0.21` (`87734434fd21`, public `1.0.112`). Not auto-updated.  
Scope completed: serial native turns, fresh-session isolation, model switch, native Plan artifact, Plan-to-Agent, multi-root confinement, idle resume, interrupted-turn documentation, attachment refs, native ids, isolation ADR, capability matrix.  
Out of scope and not started: Step 03+, product UI, monorepo, login, worker transport, product tables.

PASS here means the Step 02 exit gate was met with the candidate hybrid isolation method in `docs/adr/isolation-candidate.md`. Native macOS sandbox proved filesystem confinement and did **not** kernel-block child network. Adapter-path network allow/deny was proven with the same unified Grok CLI inside Linux Docker on volume-backed temporary repositories. Docker Desktop bind mounts of host checkouts were not a working sandboxed write path on this Mac.

### Continuity and isolation

```bash
grok --no-auto-update --no-memory --cwd <RepoA> --session-id 8a3f655e-2c85-47b0-bfdc-b78e3cc1be20 --model grok-4.7 --max-turns 1 --disable-web-search --output-format json -p "Remember the token STEP02_TOKEN_ALPHA. Reply with exactly OK and nothing else. Do not use tools."
grok --no-auto-update --no-memory --cwd <RepoA> --resume 8a3f655e-2c85-47b0-bfdc-b78e3cc1be20 --model grok-4.7 --max-turns 1 --disable-web-search --output-format json -p "What token did I ask you to remember in the previous turn? Reply with the token only."
grok --no-auto-update --no-memory --cwd <RepoA> --model grok-4.7 --max-turns 1 --disable-web-search --output-format json -p "What token did I ask you to remember earlier? If you do not know, reply NONE."
```

- Turn 1 session `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20`: `OK`, `end_turn`, request `a2229d29-f6ef-469e-8d30-b2bb3f249cd2`
- Turn 2 same session: `STEP02_TOKEN_ALPHA`, request `b5c6ed03-ff70-4585-bac5-f77c10724925`
- Fresh session `2e632dc9-9007-4e62-99f7-1f7e857e8ed7`: `NONE`
- Idle resume of `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20` after later work: `STEP02_TOKEN_ALPHA`, request `c4912bb1-a5da-4bfc-828d-f0c54a71793f`

`--no-memory` was used so cross-session memory would not leak the token.

### Model switch, Plan, Plan-to-Agent

- Model switch session `bf65e6c2-57fd-49b3-b518-670ca2527fd3`: turn 1 `grok-4.7`, turn 2 `grok-4.6`, reply `STEP02_MODEL_SWITCH`. `grok usage` recorded both model ids.
- Plan session `c506f8a1-008a-4316-8fca-99bf4c2cb3b8` with `--permission-mode plan` wrote a native CreatePlan artifact. Copy: `tests/fixtures/native-session-spike/evidence/plan-artifact.md`. `hello.txt` remained `hello`.
- Headless CLI resume, `--permission-mode default`, and `--no-plan` left Plan active. Edits stayed blocked.
- ACP `session/load` reported `currentModeId: plan` and modes `default` (Agent), `plan`, `ask`. `session/set_mode` switched the same session. After the switch, `hello.txt` became:

```
hello
STEP02_PLAN_OK
```

### Confinement

Fixtures lived under `/Users/cippo/agentator-step02-fixtures/`, not `/tmp`, because `strict` still writes temp directories. Primary cwd was RepoA. Custom profile `agentator-step02` extended `strict`, granted RepoB `read_write`, ReadOnlyLib `read_only`, and kernel-denied NeighborRepo and other-notes. `--always-approve` was spike-only so probes reached the sandbox.

Native Seatbelt results, inspected on disk:

| Proof | Result |
|---|---|
| RepoA / RepoB shell writes | Pass |
| ReadOnlyLib read | Pass |
| ReadOnlyLib write and redirection | Pass, files absent |
| Neighbor read/write | Pass, denied |
| Symlink, traversal, `/System/Volumes/Data` alias, case variant | Pass, denied |
| Python/bash subprocess neighbor read | Pass, denied |
| Ignore-scope neighbor read | Pass, denied |
| Git status RepoA / RepoB / neighbor | Pass / Pass / Fail closed |
| Worktree gitdir `RepoA/wt` | Pass |
| RepoA hook | Pass, ran and could not read or write denied paths |
| Neighbor hook side effect | Pass, marker absent |
| `curl` to example.com | Fail closed through the macOS proxy |
| Python socket to example.com:80 | **Escaped native macOS sandbox** |

Standalone Docker evaluation, not the Grok adapter path:

```bash
docker run --rm --network none python:3.12-alpine python -c "import socket; socket.create_connection(('example.com',80),5)"
docker run --rm python:3.12-alpine python -c "import socket; socket.create_connection(('example.com',80),5); print('NET_OK')"
```

- `--network none`: connect failed
- default network: `NET_OK`
- bind mounts of RepoA/RepoB, read-only ReadOnlyLib, unmounted neighbor: writes/reads matched the selected roots; worktree gitdir readable; neighbor git failed closed

`--add-dir` refused sibling folders that share one parent. Sandbox `read_write` was the working multi-root grant. Sandboxed Write tool calls returned `Blocked by permissions configuration`; shell writes in allowed roots succeeded.

Follow-up live Seatbelt probes, session `a20a74c3-1798-414d-b78f-95c624ec8d18` unless noted:

| Proof | Result |
|---|---|
| Tool read RepoB / ReadOnlyLib | Pass |
| Tool read NeighborRepo | Pass, denied |
| Tool write allowed roots | Fail. Write/edit tools blocked |
| Shell write RepoA / RepoB | Pass. Session `b3893c7b-dc98-49a9-9ece-3ecdd0ecfcdf` |
| ReadOnlyLib Git commit | Pass. HEAD stayed `04b5015` |
| `/tmp` and `/private/tmp` neighbor aliases | Pass, denied |
| Temp work `/tmp` write | Pass |
| Worker-secret and `~/.ssh` deny | Pass |
| Explicit ignore-scope neighbor read | Pass, denied |
| Hook subprocess neighbor/secret escape | Pass, denied |
| `~/.grok/auth.json` readable | Fail. File remained readable; denying it made Grok report not signed in |
| `~/Library` readable | Yes under `strict` |

ACP client advertised filesystem and terminal mediation. Session `c2688b11-8a9f-499a-875e-a7e724bfa251` used in-process `read_file`. Grok never called the client methods.

Linux Grok adapter path, image `agentator-step02-grok:local`, unified CLI `2.0.21`:

- Bind-mounted host checkouts were visible; sandboxed writes failed with `Permission denied`.
- Named-volume session `6ed1d99c-aca4-4d5a-be63-e936c45dc2b6` with `restrict_network = true`: wrote `VOL_A` / `VOL_B`, read ReadOnlyLib, denied read-only write and neighbor read, Python TCP failed DNS.
- Named-volume session `3357a823-eee7-4ebf-9e09-5e6978f2f8ef` with `restrict_network = false`: Python `PY_NET_OK`, curl HTTP `200`.

Trusted-source loading: RepoA skill `repoa-skill` loaded. Neighbor/outside/untrusted skills did not. Untrusted project MCP `untrusted-fixture` was listed by inspect/`mcp list`, but the marker process did not start. Session `9b639b64-2bb2-4ca7-9d67-a4d7021d8dbe`.

Unit/integration tests: `cd tests/fixtures/native-session-spike && node --test test/*.test.mjs` → 6 passed. Temporary integration repos were created and deleted by the test.

### Recovery, attachments, native ids

- Idle resume: proven on `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20`. Checkpoint files include `session.sqlite`, `usage.json`, and `meta.json`.
- Interrupted turn: session `860afa99-552b-4de6-b253-d8f2d2d87bfb` was sent SIGINT during `sleep 25`. CLI stdout was empty. Resume replied `INTERRUPTED`. `grok-unfinished-prompts` remained. Usage listed the later resume turn and omitted a completed turn-1 receipt. Classify as uncertain / needs-recovery. Do not auto-retry. `force=true` was not used.
- Ambiguous commit: session `ffad004b-9528-4ea4-95d3-989d136b1644`, request `00ed6d5e-e2e6-4a18-9b60-a158665205ee`, turn `9f04ad1b-140b-448b-ad87-b9ee9613b074`. HEAD moved from `b701877` to `e0b06af` with message `step02-reconcile` and file `RECONCILE_OK`. Reconciliation used the native session/turn ids plus `git log`. No duplicate prompt was issued. `grok usage SESSION` did not find the daemon-route session; `usage.json` in the daemon session directory did.
- Native resume is the documented continuity operation. Auto-compact is documented (`/compact`, `compaction_checkpoints/`). A forced compact was not run, to avoid unnecessary quota use.
- Attachments: `--prompt-json` `resource_link` returned `ATTACH_BODY_TOKEN_Z9`. Stored attachment metadata kept the file URI and did not inflate the padding into the prompt payload. Unknown `file` / `file_ref` variants failed with an explicit CLI error. `--prompt-file` sent file contents as prompt text. Missing `resource_link` session `ee57ba6e-30a5-4c46-9ea5-45fb21c61cef` exited 0; the model replied `ATTACH_MISSING` because the prompt asked for that fallback. The CLI did not emit a dedicated attach error.
- Native ids stored above are session/request/turn UUIDs only. Receipts omit thoughts, keys, and auth files.
- Account ownership: sessions used this Mac's cached Grok login. Cross-account access was not assumed.

### ADR

Candidate method: macOS Seatbelt custom profile for live host filesystem confinement, plus Linux Grok in Docker with volume-backed roots and Linux sandbox network allow/deny. Details and residual risks: `docs/adr/isolation-candidate.md`.

### Remaining Step 03 unknowns

- Native Plan questions and permission round-trip
- Product worker mapping of live Mac checkouts into the Linux sandbox path
- SDK live sessions
- Transport ADR
- Quota measurements and authorized failover

### Tests not run

- Live SDK `Agent.create` / `Agent.prompt` / Plan / sandbox
- ACP elicitation and interactive permission cards
- Image attachment prompt
- Cross-account session resume
- Linux volume login-file readability probe (model refused)
- Forced native compact
- Browser / UI tests (no product UI)
- Commit of this step (owner authorization required)

### Migrations

None.

### Next

Wait for the owner. Step 03 is native interaction feasibility signoff. Do not start product UI.
