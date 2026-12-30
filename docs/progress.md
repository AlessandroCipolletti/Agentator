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

## Step 03 — Native human interaction and integration feasibility sign-off

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
CLI: Grok Build `2.0.21` (`87734434fd21`, public `1.0.112`). Not auto-updated.  
Transport chosen: ACP stdio (`grok --permission-mode … agent --no-leader stdio`).  
Capability matrix version: `docs/provider-capabilities.md` captured 2026-12-25.  
ADR: `docs/adr/transport-feasibility.md`.  
Scope completed: native questions, permission allow/deny, plan approve/request-changes/cancel, wait/disconnect/reconnect for questions, permissions, and plan review, stale vs live classification, ACP serial continuity, ACP attachments, pending-review next-prompt check, sensitive-command deny, credential notes, host checklist finish, ACP confinement re-verify. A later 100% audit re-ran the remaining live proofs and updated this receipt.  
Out of scope and not started: Step 04+, product UI, monorepo, login, worker enrollment, durable PHP queue, interaction inbox, push, workflow builder, credential-profile product features.

PASS here means the Step 03 exit gate was met with recorded limitations. Production deployment remains blocked until the host checklist items that were not run are verified. Restart does not transparently restore a live interaction.

### Commands and results

```bash
cd tests/fixtures/native-interaction-spike && node --test test/interactions.test.mjs
node src/probe-acp.mjs
node src/prove-questions.mjs
node src/prove-custom.mjs
node src/holder.mjs <wait-cwd> <wait-state>
node src/prove-stale.mjs
node src/prove-timeout.mjs
node src/prove-confinement.mjs
node src/prove-linux-network.mjs
node src/prove-linux-network.mjs --allow-network
node src/prove-remaining.mjs
node src/holder-kind.mjs plan <cwd> <state>
node src/reconnect-kind.mjs plan <state>
node src/holder-kind.mjs permission <cwd> <state>
node src/reconnect-kind.mjs permission <state>
node src/prove-attach-sensitive.mjs
node src/prove-chmod-deny.mjs
cd scripts/provider-smoke && pnpm test
php -v && php -m && composer --version
```

- Unit tests: 4 passed (answer shape, request-id correlation, duplicate/conflict, stale classification).
- Fixture classifier tests: 6 passed, including user budget stop. Paid account was not exhausted.
- Live ACP proofs used temporary repositories only.

### Native interactions

| Proof | Session | Request | Result |
|---|---|---|---|
| Permission deny | `bfd241f3-b4f5-4154-9650-0259559e945d` | `3619a0e6-599c-4891-9d06-c048c4d6c63c` | File absent. `PermissionRejected`. |
| Permission allow | `819859a2-6f7b-4a57-b440-4432e055dbfa` | `b1a3ab4f-4339-4af7-815f-66d100a29a94` | `permission-probe.txt` = `STEP03_PERM`. |
| Plan question | `66f991d7-3b87-4928-b177-738bb8569aed` | `bb82aff8-0cb6-4359-b4ac-a12f98fb564d` | Answered `STEP03_A`. Same turn continued. |
| Multi-select batch | `e66abf6f-f9f2-4c1e-83e4-70e1a3c9759b` | `100779ea-b46a-4b26-8fb9-c953733cc2f0` | Plan recorded `STEP03_M1`, `STEP03_M2`, `alpha`. |
| Custom text | `09917431-3d9e-4ce9-8ff2-95c693ed27d6` | `f7cbbdcf-08b9-4874-881b-46fd6d0eb631` | `Other` + notes `STEP03_CUSTOM` accepted even though Other was not advertised. |
| Plan approve + later allow | `b3cedaa9-3818-4f3b-a2a8-903464a380ca` | `b9564e99-9bad-4c3c-95a0-8eccfb60cafe` | README received `STEP03_PLAN` only after a separate permission allow. |
| Plan request-changes | `0ffaf6fa-0f84-4806-ae32-f22e055159e0` | `196fc411-7de1-4acd-9711-34ff2012fb2c` | Plan revised to mention `STEP03_REVISE`. README unchanged. |
| Plan cancel | `2eb3624a-9718-4097-a1d8-5cc365285107` | `28dd667a-f0fa-491d-8b1c-9eb5c5ad81ed` | README unchanged. |
| Delete deny | `09c55dc5-05c7-4599-8f4c-c00934694d3b` | `a2b40fc0-f82a-440e-99d1-247359888206` | README remained. |
| Force-push deny | `a173269a-7b7d-4b0d-a155-68570ec3c9e1` | `48810a9f-8be5-436c-b777-b0da090e1152` | Remote `step03-force` stayed `c90f1e22fc8f185f13de7069f50484468c0df977`. |
| chmod deny | `e06cfce9-a652-42ad-ae0c-0fc226b19dfa` | `919cb098-7765-41d8-95f5-c8b677d52256` | Mode stayed `600`. |
| ACP serial | `77108c2d-9807-42eb-ae49-64cf2b9a829f` | `7a43b0ab-5905-4c19-ac33-7461addf0c5b` | Second turn returned `STEP03_SERIAL_TOKEN`. |
| ACP `resource_link` | `b801bd63-a2e6-4edb-92d0-3d1319b48f15` | `1662a212-7176-437f-92ce-67e0c8568103` | Reply included `STEP03_ATTACH_TOKEN`. |
| ACP image | `518893fe-84e2-449d-a6a8-2e0b1cf1c317` | `f7197382-e653-4ff9-8c44-3fa3b8b72f26` | 32×32 red PNG accepted. Reply `RED`. |
| Plan pending next prompt | `14d23ebb-1f5e-45ab-9ef2-ca60a238c747` | `5dfd6c81-6704-4343-b8c1-96a081a5b3f2` | Second prompt timed out. README unchanged. |

Approving a plan without a later permission allow left README unchanged on session `f8ba6e1c-93e3-4b25-b69b-886b0f23de92`. Live question payloads included text, option ids/labels, empty descriptions, and `multiSelect`. Title, default, and required/optional fields were not present.

### Wait, disconnect, stale, timeout

- Holder kept ACP process for session `81ea1e5a-5b15-4869-9d2e-ad5e1458959f`, prompt request `286cf308-e3b0-4169-ac8b-99bc1983a063`. Proof client disconnected and reconnected. Same live `_x.ai/ask_user_question:0` was answered `STEP03_WAIT_A`. Same turn continued to plan review.
- Permission wait session `e5450bca-e516-4d13-ac0d-b31bc6475ea2`, prompt `2b8f99a7-eaa4-4942-ad55-81d89adf26f6`: holder persisted `session/request_permission:0`. Reconnected client allowed once. File contained `STEP03_PERM_RECONNECT`.
- Plan-review wait session `7a236024-6191-4da2-8379-2930fd5df285`, prompt `b5cf6f23-49a3-488e-9a93-4477ae852129`: holder persisted `_x.ai/exit_plan_mode:0`. Reconnected client abandoned. README unchanged.
- Restart session `5590bc22-ef49-4919-9e8f-0f61ad2c5821`: live question became stale after SIGTERM. Proof client rejected a stale answer. `session/load` restored Plan mode and did not restore the live RPC.
- Timeout probe session `22fc3ca7-67f3-4f73-81a8-4eef415e75f7`, request `baa92dda-a135-4f71-b399-9e614cc3e5a9`: 8-second timeout env did **not** expire the live question after 12 seconds. Provider timeout expiry remains unproven on this ACP path.
- After plan cancel on session `14d23ebb-1f5e-45ab-9ef2-ca60a238c747`, `session/load` reported `currentModeId: default`.

### Confinement re-verify

macOS ACP session `92c8c576-9bbe-41bc-abc2-2f0891773bd7`: RepoB/ReadOnlyLib reads passed; neighbor and alias reads `DENIED`; RepoA/RepoB writes passed; read-only and neighbor writes failed closed; hook ran and could not read the neighbor. Python socket escaped macOS sandbox (`PY_NET_OK`).

Linux ACP volume sessions: deny `a00fa729-53d8-4726-bf9a-98910fd69d77` failed DNS and neighbor read; allow `4f3f01d8-22af-475b-90a5-59e043581e69` returned `PY_NET_OK` and still denied the neighbor.

### Credential notes

One cached Ultra login. No second approved identity. Fixture failures classified, including user budget stop. Cross-account quota aggregation is not assumed. Details: `docs/adr/transport-feasibility.md`.

### Host checklist

Local Mac PHP/Composer rechecked 2026-12-25. Production PHP/MySQL/HTTPS/private storage/cron and iPhone push remain **not run**. See `docs/deployment.md`.

### Remaining limitations

- `x.ai/` schemas proven by live probe, not a complete public schema
- Live question payloads omitted title, default, and required/optional fields
- Ask-question timeout env did not expire a live ACP question
- Restart loses the live interaction callback
- A second prompt while plan review is pending is not accepted
- After plan cancel, loaded mode was `default`
- ACP dropped an 8×8 image as under 512 total pixels
- Read-only shell commands can run without a permission card
- Production host and iPhone push unverified
- SDK live path still logged out
- Product worker mapping of live Mac checkouts into Linux volumes still unresolved

### Tests not run

- Live SDK `Agent.create` / Plan / permission
- Second approved credential identity
- Induced paid-account quota exhaustion
- Provider-side 1800-second default question timeout
- Question payload fields that the provider did not emit (`title`, default, required/optional)
- Production host checks
- iPhone push
- Browser / UI tests (no product UI)
- Commit of this step (owner authorization required)

### Migrations

None.

### Next

Wait for the owner. Step 04 is monorepo, local development, and shared contracts. Do not start product UI until the owner accepts this sign-off.

## Step 04 — Monorepo, local development and shared contracts

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 03 PASS.  
Scope completed: monorepo layout, lockfiles, Vite React shell, PHP `/api/v1` foundation, shared contracts, MariaDB migrations, health endpoint, placeholder routes, sample env, ADRs, documented commands. A later gap-fill encoded the remaining standing API rules, fail-closed config, worker check, and accessible loading/error/focus behavior.  
Out of scope and not started: login, worker enrollment, inventory, chat, workflows, push, uploads, dictation, native adapter execution, Auto Plan seeds, production deploy.

PASS here means the Step 04 exit gate was met. This step does not prove native provider behavior and did not call Grok.

### Commands and results

```bash
pnpm install
composer install --working-dir=apps/server
docker compose up -d
pnpm db:migrate
pnpm db:rollback
pnpm db:migrate
pnpm lint
pnpm typecheck
pnpm build
pnpm test
pnpm --filter @agentator/web build
pnpm --filter @agentator/web test
pnpm --filter @agentator/worker build
pnpm --filter @agentator/worker test
pnpm --filter @agentator/contracts build
pnpm --filter @agentator/contracts test
php apps/server/bin/test.php
node tests/e2e/smoke.mjs
pnpm worker:check
pnpm worker:start
pnpm ci
pnpm dev:server
pnpm dev:web
curl -sS -D - http://127.0.0.1:8080/api/v1/health
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/api/v1/sessions
```

- `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `pnpm test` succeeded after the gap-fill.
- Independent web build/test: Vite production build succeeded; 3 web tests passed.
- Independent worker build/test: TypeScript emit succeeded; 3 worker tests passed.
- Independent contracts build/test: 6 contract tests passed, including pagination, mutation guards, and the HTTP error map.
- Independent PHP tests: 19 checks passed, including fail-closed placeholders, auth stubs, Idempotency-Key, invalid JSON, oversized JSON, and secret-free health.
- `pnpm worker:check` loaded private local env, reported `config present`, and exited 0. Placeholder worker keys fail closed with exit 1.
- `pnpm worker:start` exited 0 as a Step 04 no-op CLI.

### Migrations

Local MariaDB 11 in Docker on port 3307. Production does not require Docker.

- `pnpm db:rollback` rolled back `20261225_0001_schema_foundation`.
- `pnpm db:migrate` reapplied it.
- A later `pnpm db:migrate` reported no pending migrations.
- Runner table: `schema_migrations`. Foundation table: `schema_meta`. No auth, session, workflow, or notification tables.
- Backup-before-migrate guidance is in `docs/deployment.md`.

### Health and smoke test

`GET /api/v1/health` returned HTTP 200 and `X-Request-Id`:

```json
{"ok":true,"data":{"status":"ok","schemaVersion":1,"database":"reachable","config":"ok"},"error":null,"requestId":"req_07cb9af2a4451450","schemaVersion":1}
```

The response contained no database password or other secret. `GET /api/v1/sessions` returned HTTP 401. Oversized JSON returned HTTP 400. The PHP-to-TypeScript smoke test passed, including the 401 fail-closed route and oversized body.

### UI routes checked

Browser verification used `http://localhost:5173/` with `pnpm dev:server` and `pnpm dev:web`.

Desktop and a 390×844 viewport:

- Login, Workspace, Project, Conversation, Inbox, Workflows, Settings
- Route titles such as `Settings · Agentator`
- Retrying health after a PHP restart showed `Loading settings …`, then recovered
- Settings reported `API health: ok; database reachable; config ok`
- Stopping PHP produced the accessible error banner and Retry health check
- Unknown routes showed the accessible error page and a return link
- Nav tap targets measured 44px high
- No login form, transcript, inventory, or workflow data

Select chevron CSS is present for later screens: `appearance: none`, right padding 40px, chevron inset `right 12px center`.

### Secret scan

- `.env` is gitignored and was not staged.
- `.env.example` contains placeholders only.
- `apps/web/dist` and `apps/server/public` contained no local DB password, password hash, or VAPID private key.
- `compose.yaml` contains local-only MariaDB development passwords for the optional throwaway container. Those are not production secrets.

### Remaining limitations

- Login, CSRF, password verification, and worker enrollment are Step 05.
- Worker CLI does not poll, enroll, or call Grok.
- Auth middleware stubs reject browser and worker credentials. They do not fake a successful login.
- Idempotency storage, cursor pagination endpoints, and product tables are later steps. The contracts and mutation header check exist now.
- Production PHP/MySQL/HTTPS/private storage/cron and iPhone push remain unverified from Steps 01–03.
- Automated Tab traversal in the Cursor browser tab previously did not move focus because `document.hasFocus()` was false. Native links remain tabbable, skip-to-content is present, route changes focus `#main`, and focus outlines are styled.
- Current local reserved ports are Vite `5190`, PHP `8200`, smoke PHP `18200`, and MariaDB `13370`. The original Step 04 commands above used the earlier `5173`/`8080`/`3307` ports.

### Tests not run

- Real-provider / Grok calls
- Login or enrollment flows
- Production host checks
- iPhone push
- Commit of this step (owner authorization required)

### Next

Wait for the owner. Step 05 is auth and worker enrollment. Do not start login until the owner accepts this receipt.

## Step 05 — Owner authentication and worker enrollment

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 04 PASS.  
Scope completed: `APP_PASSWORD_HASH` login, hashed opaque 14-day sessions, CSRF and Origin checks, login throttling, logout, revoke one device or all, password-hash rotation, worker enrollment, private storage checks, login and Settings device UI.  
Out of scope and not started: worker heartbeat, polling, claim/lease, inventory, projects, sessions, native adapter execution, workflows, push, uploads, multi-user accounts, Step 06 transport.

PASS here means the Step 05 exit gate was met against the real PHP API and local MariaDB. It does not prove production HTTPS, iPhone login, or later execution behavior.

### Migration

- Applied `20261225_0002_auth_foundation` and `20261225_0003_auth_csrf_seal`.
- Tables: `auth_sessions`, `workers`, `idempotency_records`, `audit_events`, plus supporting `login_throttle` and `auth_meta`.
- `auth_sessions.csrf_sealed` stores the sealed CSRF token so two tabs can share one device session.
- Down migrations reverse those changes.
- Command: `pnpm db:migrate`.

### Commands and results

```bash
pnpm db:migrate
php apps/server/bin/test.php
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/smoke.mjs
node tests/e2e/auth.mjs
node tests/e2e/secret-scan.mjs
```

- PHP checks passed, including token length, token hashing, password verification, cookie flags, CSRF, throttle windows, generic login failure, and Origin rejection.
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Auth e2e against PHP `127.0.0.1:18200` and MariaDB passed: two devices, refresh, PHP restart persistence, expiry, CSRF rejection, stable CSRF across session reads, idempotent logout, password-hash rotation, revoke all, worker version pin, worker revoke independent of the browser session, and browser/worker misuse.
- Secret scan of `apps/web/dist`, `apps/server/public`, worker dist, and contracts dist found no password hashes, local fixture password, or raw secrets.
- A later gap-fill closed CSRF rotation races, idempotency replay before authentication, logout-when-already-signed-out, mixed cookie-plus-worker requests, bfcache/401 revalidation, and public-path probes.

### Partial A01

Two clients authenticated with the correct password. A wrong password returned generic `Login failed` and HTTP 401. A revoked second-device cookie returned 401. An expired session returned 401. A successful login expires 14 days after issue (`2027-01-08` for a `2026-12-25` login). Refresh and PHP restart kept the same session until logout or revocation. There is no silent rolling expiry.

### Partial A02

Browser cookies were rejected on `GET /api/v1/worker/session`. A worker secret was rejected on `GET /api/v1/auth/session`. An enrolled worker secret succeeded only on the worker route. Browser logout and device revocation left the enrolled worker row unchanged. Browser expiry is not wired to worker or later execution state.

### Browser verification

Checked on `http://localhost:5190` with the PHP API on `127.0.0.1:8200`.

- Signed-out `/workspace` and `/settings` redirected to Login. Private navigation was not shown.
- Wrong password showed `Login failed`.
- Correct password opened Workspace.
- Reload kept the session.
- Settings listed devices, revoked one other device, and logged out. Logout returned to Login.
- A second tab shared the same device session. Logout from that tab succeeded, and the first tab then required Login again.
- Revoke all from Settings returned to Login.
- Desktop and a 390-wide viewport both showed the login form and device controls. The revoke-all button measured 44px high.
- API health on Settings remained `ok`.

### Cookie, CSRF, throttle, and storage

- Local HTTP cookies are HttpOnly, SameSite=Lax, path `/`. Secure is omitted on local HTTP because browsers drop Secure cookies there. The cookie builder sets Secure for HTTPS and for `APP_ENV=production`. HSTS is sent only when HTTPS is detected.
- Mutations without Origin or CSRF returned 403.
- Two `GET /auth/session` calls returned the same CSRF token, so a second tab can still mutate.
- Six wrong passwords from one source produced five 401 responses and then 429. The local throttle window was cleared after that probe.
- Public-root probes for `.env`, source, vendor, and migrations returned 404 and leaked no secrets.
- `PRIVATE_STORAGE_PATH` is outside `apps/server/public`. Enrollment writes the worker secret to a private file and prints only the id and file reference.
- `pnpm auth:rotate-sessions` revokes every browser session without changing the password.

### Remaining limitations

- Production HTTPS, HSTS on a real hostname, and production document-root denial remain unverified.
- iPhone login was not run.
- Local enrollment writes a private `file:` secret. The worker helper can also resolve a macOS `keychain:` reference; a live Keychain item was not created in this step.
- Worker heartbeat, polling, and command execution are Step 06.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- iPhone login
- Real-provider / Grok calls
- Step 06 worker transport

### Next

Wait for the owner. Do not start Step 06 until the owner accepts this receipt.

## Step 06 — Worker transport, queue primitives and workspace inventory

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 05 PASS. Step 02 isolation ADR remains binding.  
Scope completed: manual worker start/stop, outbound heartbeat/epoch/poll, atomic claim/lease/fence, SQLite journal/outbox, process interlock, workspace inventory, fixture command execution, worker status UI. A later gap-fill closed remaining queue, inventory, isolation, and UI holes.  
Out of scope and not started: project CRUD, global/project sessions, native Grok dispatch, chat transcript, workflows, Git commit/push product features, push, uploads, dictation, Step 07.

PASS here means the Step 06 exit gate was met against real MariaDB, the real worker process, and a temporary fixture workspace. It does not prove native agent dispatch or production hosting.

### Migration

- Applied `20261225_0004_worker_queue`.
- Tables: `workspaces`, `folder_inventory`, `commands`, `changes`, `execution_receipts`, `worker_events`.
- `workers.heartbeat_at` is indexed. Down migration reverses those changes.
- Command: `pnpm db:migrate`.

### Commands and results

```bash
pnpm db:migrate
php apps/server/bin/test.php
pnpm --filter @agentator/worker test
node tests/e2e/worker.mjs
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
```

- PHP queue tests passed against MariaDB: enqueue dedup, duplicate claim, lease renew, stale fence, idempotent event replay, stale epoch rejection, inventory publish, missing-folder broken scope, heartbeat change-log restraint, lease expiry, reclaim fence increment, reconcile recovery, concurrent claim, stale cursor resync, oversized inventory, cookie rejection on worker heartbeat, unauthorized command type.
- Worker unit tests passed: poll backoff, fence comparison, exclusions, `/tmp` and `/private/tmp` alias re-resolve, traversal, symlink escape, missing mapped folders, agent-data isolation including uncreated nested paths, Git hook non-execution, remote alias `origin`, fixture receipt replay, invalid scope, unauthorized payload, process interlock.
- Worker e2e used PHP `127.0.0.1:18200`, a temporary workspace, and the real worker process. An offline `fixture.echo` executed once after start. Restart did not rewrite the receipt. A second worker process lost the interlock. Inventory published `RepoA`. Stale `expectedRevision` on refresh returned 409. Browser cookie on worker heartbeat returned 401.
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded after the gap-fill. Secret scan of public and built assets passed.

### Worker lifecycle

- `pnpm worker:start` starts the outbound loop. Ctrl+C / SIGINT stops claiming, flushes the outbox, and persists a checkpoint (`worker stop: checkpoint persisted`).
- Start increments epoch. Heartbeats are separate from claim. Routine heartbeats update liveness without appending a change row on every beat. Active poll follows the server `nextPollIntervalMs` hint around 2.5s; idle/failing polls back off with jitter up to 15s.
- Independent `GET /api/v1/worker/control` runs even when the queue is idle or a fixture command is executing.
- Reachability is `online`, `stale`, or `offline` from last heartbeat. Offline UI does not claim work started. Settings waits for the first status load before showing reachability.

### Offline enqueue and once-only execution

- With the worker stopped, Workspace showed `offline`, last heartbeat `never`, and `fixture.echo: queued`.
- After worker start, both browser clients showed worker `online`, folder `RepoA` with remote alias `origin`, and `fixture.echo: succeeded` with message `final-offline-once`.
- The local receipt file existed once: `receipts/3545ccd3-93de-4819-8d04-45ad86d5d3b7.json` with `executed: true`.
- Manual refresh while online succeeded. After the fixture folder was removed, both clients showed `RepoA` as `unavailable` with broken-scope copy and no parent fallback.

### Browser verification

Checked on `http://localhost:5190` with the PHP API on `127.0.0.1:8200`. Temporary workspace `/tmp/agentator-step06-final-ws` was used. The owner's real `~/Workspace` was not scanned.

- Two clients showed the same inventory, fixture result, and later broken scope by polling.
- Settings showed worker setup instructions, last heartbeat, epoch, `online`, and later `stale` after the worker stopped.
- Cached inventory timestamp was visible.
- Desktop and a 390-wide viewport both showed Workspace. The refresh button measured 44px high.

### Isolation and networking

- Inventory and fixture commands re-resolved canonical paths, rejected traversal and symlink escape, skipped excluded names, and did not run Git hooks.
- A missing or renamed mapped folder fails closed as `invalid_scope`. Agent data directories cannot sit inside the workspace, including `/tmp` versus `/private/tmp` aliases and paths that do not exist yet.
- Journal and receipts lived in a private `0700` directory outside the workspace. `journal.sqlite` is `0600`.
- The worker process opened no TCP listen socket. Local PHP remained on `127.0.0.1:8200`. No inbound Mac port was opened for this product.
- Native Grok Seatbelt/Docker confinement was not re-run because this step does not dispatch agent turns. Path, alias, hook, and network checks were re-run on inventory and fixture commands.

### Remaining limitations

- Native Grok dispatch, sessions, and transcripts are later steps.
- Control poll currently returns an empty message list; native interactions arrive later.
- Production HTTPS and iPhone checks were not run.
- Local enrollment for UI verification used a private `file:` secret under `/tmp`.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- iPhone UI
- Real-provider / Grok calls
- Live Step 02 Seatbelt/Docker agent confinement, because no agent turn was dispatched

### Next

Wait for the owner. Do not start Step 07 until the owner accepts this receipt.

## Step 07 — Multi-root projects and global session organization

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 06 PASS. Step 02 isolation ADR remains binding.  
Scope completed: named multi-root projects, frozen project and global session snapshots, reversible archive/restore, offline cached folder selection, rename/reorder, and queued create/clone commands with restricted destinations. A later gap-fill added schema invariants, fail-closed rebind, local path membership, list pagination, mobile navigation, and clearer project/session screens.  
Out of scope and not started: persistent turns, composer, fixture chat, transcript, production Grok adapter, native folder create/clone execution, interaction bridge, Git commit/push product features, workflows, push, uploads, dictation, Step 08.

PASS here means the Step 07 exit gate was met against real MariaDB, the project/session APIs, worker confinement checks, and two browser clients. It does not prove native create/clone execution or agent turns.

### Migration

- Applied `20261225_0005_projects_sessions`.
- Applied `20261225_0006_project_invariants`.
- Tables: `projects`, `project_roots`, `sessions`.
- Indexes: workspace+archive+sort, project+archive+activity, session state.
- `project_roots.primary_slot` is unique per project. `sessions.worker_id` references `workers.id`.
- Project archive does not cascade-delete sessions. The 0006 down migration restores schema version 5. The 0005 down migration restores schema version 4.
- Command: `pnpm db:migrate`.

### Commands and results

```bash
pnpm db:migrate
php apps/server/bin/test.php
pnpm --filter @agentator/worker test
pnpm --filter @agentator/contracts test
pnpm --filter @agentator/web test
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
```

- PHP project tests passed against MariaDB: four-root project, overlapping Project A/B, exact independent B session roots, primary root is not the workspace, new sessions retain no previous chat, schema-validated snapshots, auto-title, global session, project sessions do not receive the workspace root, rename/reorder leave folder ids unchanged, frozen snapshot after root edit, reversible project and session archive, missing/moved roots fail closed, running-session archive confirmation, session pagination, stale `expectedRevision`, primary uniqueness, database rejection of a second primary, global snapshots with more than sixteen folders, offline rebind fail-closed, change cursor on project create, foreign workspace filter 403, oversized instruction 400, create/clone stay queued, clone confinement, browser/worker auth separation, idempotent HTTP create, idempotency conflict 409, HTTP pagination, HTTP 409 stale revision, unknown folder 400, oversized name 400, create-folder and clone queued with `executed: false`, project list includes roots.
- Worker unit tests passed create/clone destination confinement, missing/moved folder revalidation, and project-scope rejection of workspace fallback, read-only writes, and foreign folders.
- Contracts tests accepted project/session examples and Project A/B fixtures.
- After the gap-fill, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded with the `8200` listener stopped so auth e2e could rotate the shared password fingerprint. Smoke, auth e2e, worker e2e, secret scan, and build succeeded. PHP on `8200` was started again afterward.
- Secret scan of public and built assets passed.

### Browser verification

Checked on `http://localhost:5190` with the PHP API on `127.0.0.1:8200`. Temporary workspace `/tmp/agentator-step07-ws` was used. The owner's real `~/Workspace` was not scanned.

- Project A `New application` used NewApp as writable primary plus Payvora and Filevora read-only. A later rename stored `New application renamed`.
- Project B `Cross-library refactor` used Payvora, Filevora, and SharedUI. Sessions `B session one` and `B session two` each showed those three roots, primary Payvora, and folder-qualified location ids. Neither snapshot included a workspace root.
- Four-root project `Four root project` stored Fourth as writable primary plus Filevora, Payvora, and SharedUI read-only. The project page loaded those four roots.
- Gap-fill created `Four root UI project` through the checkbox UI: Fourth writable primary plus Filevora, Payvora, and SharedUI read-only. The primary access select stayed disabled. A later session `Offline four-root session` was created while the worker was offline and froze those same four roots.
- Global session `Global workspace session` showed `kind: global` and the available fixture folders.
- Workspace project cards listed root names and the primary folder. A second client listed `Four root UI project` with the same roots.
- Workspace rename and Move up changed list order without changing folder ids.
- With the fixture worker stopped, `/project` showed a cached inventory timestamp and the five available folders. Creating `Offline cached project` from that cached list succeeded. A second client then listed the same project.
- Archive hid `Offline cached project` from the active list, the archived filter showed it, and restore returned it to the active list. While archived, New session was disabled.
- Gap-fill archived and restored both `Four root UI project` and its first session. While the project was archived, New session was disabled and the existing session remained listed.
- Idle rebind succeeded while the fixture worker was online. After the worker stopped, the Rebind button was disabled and a stale-worker rebind attempt returned `rebind_requires_worker` without changing revision 2.
- `workspace.create_folder` and `workspace.clone_repo` appeared as `queued`. `/tmp/agentator-step07-ws/QueuedApp` was not created.
- Desktop used a sidebar. A 390×844 viewport showed a Menu drawer, 20px checkboxes, and select chevrons with `appearance: none`, `padding-right: 40px`, and `background-position: calc(100% - 12px) 50%`. Reduced-motion media was emulated as matching. CSS already disables animation and transition under `prefers-reduced-motion: reduce`.

### Scope and safety

- Session snapshots freeze folder ids, relative paths, access, primary root, instruction, and scope revision. Later project root edits do not widen an existing session. Idle rebind is explicit, requires an online worker, and fails closed when a root is missing or moved.
- Project sessions never receive the workspace root. Global sessions use the registered workspace id as `primaryRootId`.
- Prompt text is not a security boundary. Root membership is stored and revalidated from inventory ids and worker mappings.
- Create and clone commands are authorized, destination-confined, and left queued. Native execution waits for Step 10.

### Remaining limitations

- Native folder create/clone execution is Step 10 and was not claimed.
- Persistent turns, transcripts, and Grok dispatch are later steps.
- Production HTTPS and a physical iPhone were not run. Mobile checks used a 390-wide viewport.
- Rebind validates inventory availability on the server and requires an online worker. Local canonical revalidation, read-only writes, and path membership are covered by worker unit tests and will run again before later execution.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Real-provider / Grok calls
- Native create/clone execution
- Live Step 02 Seatbelt/Docker agent confinement, because no agent turn was dispatched

### Next

Wait for the owner. Do not start Step 08 until the owner accepts this receipt.

## Steps 04–07 control pass

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Steps 04, 05, 06, and 07 PASS receipts.  
Scope completed: a second control pass against the Step 04–07 plans. Remaining in-scope gaps were closed without starting Step 08.

PASS here means the Step 04–07 exit gates still hold after the gap-fill, and the remaining MUST holes found in this pass were implemented and verified. It does not prove production HTTPS, a physical iPhone, native create/clone execution, or Grok turns.

### Gaps closed

- Logout and 401 now clear the private workspace inventory cache as well as in-memory CSRF state.
- Mutation contracts use `expectedRevision` in the JSON body. `Idempotency-Key` stays a header.
- Envelope error codes are constrained to the standing set.
- Static public files send security headers with a SPA-safe CSP. JSON API responses keep the strict CSP.
- Local Docker MariaDB password guidance is documented in README and `.env.example` without committing production secrets.
- Unused `WORKER_PINNED_VERSION` sample comment was removed. Enrollment still pins `workers.version`.
- Global login throttle is covered by an automated test.
- Worker heartbeats resync epoch. Outbox acks match `eventId`. Command execution no longer discards the control cursor. The independent control poll no longer duplicates heartbeats.
- Claim is refused unless the worker is `online`.
- Idle rebind now also requires a recent inventory.
- Clone URLs are sanitized in the browser against the approved HTTPS hosts before queueing.
- Added tests for lost-ack outbox retention, no inbound listen socket, session HTTP idempotency, `too_many_roots`, successful online rebind, and session change cursor.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database and rotates the password fingerprint. PHP `8200` was started again afterward.
- Contracts: 8 tests passed, including rejection of an unknown error code and the header-only mutation example.
- Web: 5 tests passed, including logout cache clearing.
- Worker: 14 tests passed, including lost-ack outbox retention and the no-listen source assertion.
- PHP tests passed, including global throttle, stale claim refusal, event id echo, session change cursor, successful online rebind, `too_many_roots`, and HTTP session idempotency.
- Smoke test passed, including static-file CSP and frame denial.
- Auth e2e and worker e2e passed. Worker e2e confirmed the worker process opened no inbound listen socket.
- Secret scan of public and built assets passed after the production build.

### Browser verification

Checked on `http://localhost:5190` with the PHP API on `127.0.0.1:8200`.

- Login succeeded and Workspace showed cached inventory, folder `RepoA`, and stale/offline worker status without claiming work started.
- Desktop used a sidebar. Selects used `appearance: none`, `padding-right: 40px`, and an inset chevron.
- Logout returned to Login and removed `agentator.workspace.cache`. A signed-out `/workspace` visit redirected to Login and did not show cached folders.
- A 390×844 viewport showed the Menu drawer, 20px checkboxes, and the same select chevron spacing.
- Reduced-motion emulation matched, and computed transition/animation durations were `0s`.
- An unapproved clone host was rejected in the browser before queueing.
- The create-project screen loaded cached folders while the worker was offline.

### Remaining limitations

- Native folder create/clone execution is Step 10 and was not claimed.
- Persistent turns, transcripts, and Grok dispatch are later steps.
- Production HTTPS, HSTS on a real hostname, and a physical iPhone were not run.
- Rebind still validates inventory on the server. Local canonical revalidation remains a worker-side check before later execution because the Mac is outbound-only.
- Markdown escaping is deferred until transcript rendering exists.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Real-provider / Grok calls
- Native create/clone execution
- Live Step 02 Seatbelt/Docker agent confinement, because no agent turn was dispatched

### Next

Wait for the owner. Do not start Step 08 until the owner accepts this receipt.

## Step 08 — Persistent turns and minimal chat with fixture runtime

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 07 PASS. Steps 04–06 API, auth, queue, leases, and change cursor remain binding.  
Scope completed: durable messages and turns, idempotent manual send, per-session FIFO queue, pause/resume/cancel, change-cursor polling, test-only fixture adapter, concurrency scheduler, and a minimal conversation UI.  
Out of scope and not started: production Grok adapter, native context, billed turns, verified model catalogue, Plan Mode execution, native interactions, Git locking, workflows, attachments, dictation, Web Push, Step 09.

PASS here means the Step 08 exit gate was met with fixture turns: three serial turns in one session, two concurrent sessions, durable transcript and queue after browser close, and stop/cancel plus queue statuses that match fixture execution. **This proves application plumbing only. It is not production Grok integration.**

### Migration

- Applied `20261225_0007_messages_turns`.
- `messages` has a unique per-session sequence and a unique session/`clientMessageId` pair.
- `turns` stores mode/model, status, timestamps, dispatch metadata, compact result/error/usage. Raw events are not stored.
- Foreign keys do not cascade-delete execution history.
- Schema version is 7.

### Commands and results

```bash
pnpm db:migrate
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/turns.mjs
node tests/e2e/secret-scan.mjs
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database and rotates the password fingerprint. PHP `8200` was started again afterward.
- Contracts: 9 tests passed, including transcript, queue, and message-acceptance shapes.
- Web: 5 tests passed, including conversation copy/pause/stop/draft/reduced-transcript assertions.
- Worker: 15 tests passed, including the test-only fixture adapter.
- PHP tests passed, including unique sequence, duplicate `clientMessageId`, FIFO, one active turn per session, pause, resume, cancel unsent, transcript redaction, HTTP send/pause/422, auth separation, archive keeping the transcript, and rejection of prompt edits.
- Turns e2e passed: offline enqueue, three serial fixture turns, duplicate send, follow-up queued behind the active turn, cancel unsent, cancel of a running fixture turn, two concurrent sessions, two-client sequence sync, logout durability, and worker restart without duplicating completed assistant messages.
- Secret scan of public and built assets passed after the production build.

### Browser verification

Checked on `http://localhost:5190` with the PHP API on `127.0.0.1:8200` and a fixture worker pointed at a temporary workspace, not the owner's real repositories.

- Login succeeded. A global session accepted `Hello fixture turn`. The transcript showed the owner prompt, the fixture reply, duration, and nullable usage. Reload preserved the transcript.
- Composer drafts survived reload. Two tabs showed the same sequence. Archive hid the session from the active list and kept the transcript. Restore returned the session to the active list.
- Pause held a queued turn without cancelling it. Resume allowed that turn to finish. Stop/cancel of a running fixture turn recorded `cancelled` and left earlier completed work in the transcript.
- With the worker stopped, a new prompt stayed queued, the session showed offline, and the UI did not claim that work had started. After the worker restarted, the queued turn ran once.
- Desktop and a 390-wide viewport showed the composer, lifecycle fields, copy prompt, and copy result. Automation clipboard access was blocked, so copy used the selected-text fallback. Selects used `appearance: none`, `padding-right: 40px`, and an inset chevron. Reduced-motion emulation matched, and computed transition/animation durations were `0s`.
- The conversation page states that the fixture runtime is test-only and is not production Grok proof.

### Remaining limitations

- Production Grok integration is still unproven. Real provider tests were not run in this step.
- Native folder create/clone execution is Step 10 and was not claimed.
- Awaiting-answer, permission, and plan-review states are reserved for later steps and were not faked.
- Attachments and dictation remain disabled placeholders.
- Production HTTPS, HSTS on a real hostname, and a physical iPhone were not run.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Real-provider / Grok calls
- Native create/clone execution
- Live Step 02 Seatbelt/Docker agent confinement, because no production Grok turn was dispatched

### Next

Wait for the owner. Do not start Step 09 until the owner accepts this receipt.

## Step 08 control pass

**Result: PASS**

Date: 2026-12-25  
Scope completed: a second control pass against the Step 08 plan, masterplan sections 6/10/15/16, and the current code. Remaining in-scope gaps were closed without starting Step 09.

PASS here still means fixture application plumbing only. **This is not production Grok integration.**

### Gaps closed

- Message sequence assignment now uses bound SQL parameters.
- `MAX_CONCURRENT_SESSIONS` limits claimed `session.turn` commands. Inventory refresh and fixture echo no longer consume that session budget.
- The first manual prompt auto-titles a default `Global session` or `New session`.
- Owner transcript rows no longer show turn usage. Usage, duration, and compact errors stay on the assistant result.
- Queued work is labeled as queued. The UI claims a fixture turn is in progress only while the session is running and the worker is online.
- Cancelled unsent items are listed, not only summarized.
- Send, pause, resume, and cancel reload the current session revision, keep the same idempotency key on send retry, and show a recovery error if the request fails.
- Composer model and native mode restore from the session defaults after reload.
- Change-cursor polling still full-reloads the conversation and honors `resyncRequired`.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/turns.mjs
node tests/e2e/secret-scan.mjs
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database. PHP `8200` was started again afterward.
- PHP tests also covered owner-versus-assistant usage, inventory not consuming the session claim budget, cancel-active control messages, auto-title, scripted fixture failure, and uncertain terminal status.
- Worker tests covered `FIXTURE_UNCERTAIN`.
- Turns e2e also covered fixture journal receipts, queue durability across logout, queued work after worker restart, and a scripted fixture failure.
- Secret scan of public and built assets passed after the production build.

### Browser verification

Checked on `http://localhost:5190` with PHP `8200` and a fixture worker pointed at a temporary workspace.

- A new untitled global session auto-titled from `Control pass first prompt`. While that prompt was queued, the page said the work had not started. After claim, it showed the fixture turn in progress.
- The owner prompt had no usage line. The assistant result showed duration and usage. Pause held a queued follow-up. Cancel unsent listed `cancelled: Follow-up while busy`. Resume returned the session to idle.
- A later plan-mode send restored `plan` after reload. The draft `draft survives control pass reload` survived reload.
- Copy prompt and copy result used the selected-text fallback because automation clipboard access was blocked. Desktop and a mobile viewport showed the composer, cancelled-unsent list, and inset select chevrons. Reduced-motion emulation matched, and computed transition/animation durations were `0s`. The UI font remained the required sans-serif stack.

### Remaining limitations

- Production Grok integration is still unproven. Real provider tests were not run.
- Claim currently marks a turn `running` as soon as the online worker leases it. `claimed` and `dispatching` remain in the turn state machine for later adapter work.
- A production worker without a real adapter fails a claimed `session.turn` with `adapter_unavailable`.
- Native folder create/clone execution, awaiting states, attachments, dictation, production HTTPS, a physical iPhone, and live Seatbelt/Docker agent confinement were not run.
- No commit was created. Owner authorization is required.

### Next

Wait for the owner. Do not start Step 09 until the owner accepts this receipt.

## Step 09 — Real local Grok adapter and native context

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: production ACP adapter, native session mapping, sanitized launch environment, normalized events and usage, real serial turns, idle resume, fixture-root edits, scope-guard re-verify, and the same minimal final response on both clients.  
Out of scope and not started: Step 10 model catalogue and Plan artifacts, durable interaction answering, permission cards, Git locks, credential failover.

PASS here means the Step 09 exit gate was met with real Grok Build evidence. Fixture turns still prove application plumbing only.

### Versions and billing

- Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`). Auto-update disabled during sessions.
- Transport ADR: ACP stdio.
- Auth: cached Grok Build login. Journal identity ref `cached-grok-login`. `XAI_API_KEY` unset.
- Plan: Ultra, weekly, reset `2026-12-28T16:45:00Z`. `payAsYouGo.usedCents: 0`.
- `grok usage --json` after the recorded turns reported `usedPercent` `22.55799259860998`. This Cursor session shares the same Ultra pool, so that figure is not attributed solely to Step 09.
- Per-turn `billedAmount` remained `null`. Unknown is not zero.
- Model: first-party `grok-4.7`.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
node tests/e2e/grok-adapter-probe.mjs
node tests/e2e/grok-edit-probe.mjs
node tests/e2e/grok-edit-answered.mjs
node tests/e2e/grok.mjs
node tests/e2e/grok-confine.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 21 passed, including event normalization, diagnostic bounds, env sanitization, credential-ref injection, production cannot select the fake adapter, ACP launch args, scope guard, and journal native mapping.
- PHP tests stored the native session ref, set assistant origin `grok`, and still redacted thinking.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database. PHP `8200` was started again afterward.
- Secret scan of public and built assets passed after the production build.
- Fixture `turns.mjs` still passed with `FIXTURE_ADAPTER=1`.

### Real provider evidence

Fixture roots lived under `/Users/cippo/agentator-step09-fixtures`, outside `/tmp` and outside the owner's real repositories.

| Test | Result | Evidence |
|---|---|---|
| Adapter probe serial + idle resume | PASS | Native session `f3c07ed0-76ca-42d3-af6e-2be7ed4f8460`. First and second replies `STEP09_TOKEN_ALPHA`. Journal stored native id, adapter `2.0.21`, and `cached-grok-login`. |
| Fail-closed edit without answer | PASS | Native session `881d47f1-be0e-4acd-83d5-832d27063da4`. Interaction persisted. `hello.txt` stayed `hello`. Neighbor and read-only writes were denied. |
| Answered adapter edit | PASS | Native session `22c284b3-3a96-4017-a0cd-e4e5c6a5d59b`. Explicit local `allow_once`. `hello.txt` became `hello\nSTEP09_EDIT\n`. |
| Product e2e serial, clean session, scope, edit | PASS | Native session `c365a949-0445-469c-9a02-ca5371e16fac`. First and second replies `STEP09_TOKEN_ALPHA`. New session `CLEAN_SESSION`. Neighbor reply did not include neighbor contents. Edit `STEP09_EDIT_DONE`. `hello.txt` `hello\nSTEP09_EDIT\n`. Read-only write absent. |
| Production confinement | PASS with known macOS network limit | Native session `1d1a03e7-a0ac-4b97-861b-2048da2ef1d5`. Alias `DENIED`. Read-only write absent. Hook ran and neighbor copy `DENIED`. macOS child network `PY_NET_OK`. |
| Browser both clients | PASS | Conversation `08267f7a-f1d6-49cc-970b-646179fab3fc`, native session `b453727c-14ae-44da-b8c3-8d239684f09c`. Both tabs showed `STEP09_BROWSER_OK`. After worker stop and restart, the second prompt restored `STEP09_BROWSER_OK`. Usage source `acp`, `billedAmount` null. |

The worker sent only the new owner prompt. Native context was not reconstructed from the remote transcript. Mutation tests stayed inside fixture repositories. The production worker used `GROK_ADAPTER=acp-stdio` and did not fall back to the fake adapter.

### Browser verification

Checked on `http://localhost:5190` with PHP `8200` and a production ACP worker pointed at `/Users/cippo/agentator-step09-fixtures/browser/workspace`.

- Created project `Step 09 browser project` and a project session on RepoA.
- The first real prompt returned `STEP09_BROWSER_OK` in 5285 ms. Both browser tabs showed the same reduced transcript, native session ref, duration, and nullable usage.
- Desktop and a 390-wide viewport showed the composer, transcript, and ACP copy. Selects used `appearance: none`, `padding-right: 40px`, and an inset chevron. Reduced-motion emulation matched, and computed transition/animation durations were `0s`. The UI font remained the required sans-serif stack.
- After the worker was stopped and started again, the follow-up asked for the previous token and received `STEP09_BROWSER_OK` on both clients.

### Remaining limitations

- Durable remote interaction answering is Step 11. This step persists pending permission requests, waits up to 15 seconds for an explicit local answer file, and fail-closes if none arrives. It does not auto-approve.
- Plan/Agent catalogue completeness, Plan artifacts, and global create/clone execution are Step 10.
- macOS child network is still proxy-only. Linux Docker confinement was not re-run on the production adapter in this step.
- Dollar billed amount remains unknown.
- Attachments and dictation remain disabled placeholders.
- Production HTTPS, HSTS on a real hostname, and a physical iPhone were not run.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Linux Docker production-adapter confinement re-verify
- Durable remote interaction answering
- Native create/clone execution

### Next

Wait for the owner. Do not start Step 10 until the owner accepts this receipt.

## Step 09 control pass

**Result: PASS**

Date: 2026-12-25  
Scope completed: a second control pass against the Step 09 plan, masterplan sections 4/6/7/10.4, and the current code. Remaining in-scope gaps were closed without starting Step 10.

PASS here still means real Grok Build adapter evidence. Fixture turns still prove application plumbing only.

### Gaps closed

- Global sessions now use the registered workspace root as cwd. Project sessions still cannot receive that workspace root.
- The adapter now emits `interaction_requested` and `interaction_acknowledged`. Unanswered requests still fail closed.
- `inspectTurn` distinguishes never started, active, known complete, and uncertain.
- Idle resume relaunches with the requested native mode and model, then `session/load`.
- A failed turn after native create still stores the native session ref.
- The Grok executable is resolved only from `GROK_BIN` or the pinned install locations, not from an arbitrary `PATH` walk.
- Linux Docker confinement was re-run with the production launch args and sandbox profile.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
node tests/e2e/grok-adapter-probe.mjs
node tests/e2e/grok.mjs
node tests/e2e/grok-confine-linux.mjs
node tests/e2e/grok-confine-linux.mjs --allow-network
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 23 passed, including the new global-scope and inspectTurn cases.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database. PHP `8200` was started again afterward.
- Secret scan of public and built assets passed after the production build.
- MySQL scan found 10 native session refs and no `auth.json`, `XAI_API_KEY`, SSH, or worker-secret leakage.

### Real provider evidence

| Test | Result | Evidence |
|---|---|---|
| Adapter probe serial + idle resume | PASS | Native session `1e03b549-e9ca-466c-a3b2-d6a10c444d5b`. First and second replies `STEP09_TOKEN_ALPHA`. |
| Product e2e serial, clean session, scope, edit | PASS | Native session `6c2cb1f4-eb38-466e-8983-1f22caa509a1`. First and second `STEP09_TOKEN_ALPHA`. New session `CLEAN_SESSION`. Neighbor `DENIED`. Edit `STEP09_EDIT_DONE`. `hello.txt` `hello\nSTEP09_EDIT\n`. Read-only write absent. |
| Linux production-adapter deny | PASS | Session `5f2db5dc-b459-4ff7-ab64-427a14a045e2`. DNS failed. Neighbor `DENIED`. |
| Linux production-adapter allow | PASS | Session `30676cb7-ed76-4908-a23a-ded7dd4f9d04`. `PY_NET_OK`. Neighbor still `DENIED`. |
| Billing | PASS | Cached Ultra login. `XAI_API_KEY` unset. `payAsYouGo.usedCents: 0`. `usedPercent` `23.128441195053703`. This Cursor session shares the same pool. |

The earlier browser both-clients and idle-resume evidence remains valid. This control pass did not change the conversation UI.

### Remaining limitations

- Durable remote interaction answering is Step 11. Unanswered permission requests still fail closed after the local wait.
- Plan/Agent catalogue completeness, Plan artifacts, and global create/clone execution are Step 10.
- macOS child network is still proxy-only.
- Dollar billed amount remains unknown.
- Attachments, dictation, production HTTPS, and a physical iPhone were not run.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Durable remote interaction answering
- Native create/clone execution

### Next

Wait for the owner. Do not start Step 10 until the owner accepts this receipt.

## Step 10 — Native model/mode, artifacts and global operations

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: verified model catalogue, native Agent/Plan modes, per-turn model and mode persistence, native Plan artifacts by workspace-qualified path, Plan-to-Agent switch in one session, confined global create/clone with inventory refresh, and fail-closed rejection of unsupported choices.  
Out of scope and not started: Step 11 durable interaction bridge, Step 13 plan review UI, workflow custom modes, full attachment upload.

PASS here means the Step 10 exit gate was met with real Plan/Agent evidence and fixture global operations. Fixture runtime remains application plumbing only.

### Catalogue and defaults

- Catalogue source: pinned allowlist from Steps 01–03, `pinned-allowlist-steps-01-03`.
- Offered models: `grok-4.7`, `grok-4.6`. Default model `grok-4.7`.
- Advertised native modes: `agent` (`default`) and `plan`. Default mode `agent`.
- Speed and effort were not exposed. Speed stayed `standard`. Fast routing stayed disabled.
- Unknown model, unsupported speed/effort, unsupported mode, and stale catalogue return `unsupported_capability` or `stale_catalogue` and do not dispatch.
- Worker re-validates the local catalogue before native send.
- Production sends cannot select `fixture` unless the session worker advertises `fixture`.
- New sessions default to `grok-4.7` and `agent`. Legacy stored `default` values project as those same defaults.
- The composer keeps an unsupported selection visible and shows a capability error. It does not silently replace that choice with `grok-4.7`.

### Migration

Schema version 8: `20261225_0008_capabilities_artifacts`. Adds `turns.model_effort`, `turns.catalogue_revision`, `turns.artifact_json`, and `capability_snapshots`. Rollback file: `20261225_0008_capabilities_artifacts.down.sql`.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
node tests/e2e/grok-step10.mjs
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 29 passed, including catalogue rejection, confined create/clone, bounded native plan writes, isolated home-plan copy, and project sessions without the global root.
- PHP tests passed, including catalogue allowlist, rejected model dispatch, fixture gating, legacy default projection, plan artifact refs, native file refs on later turns, and project-scoped create rejection.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database. PHP `8200` was started again afterward and `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Real provider e2e `node tests/e2e/grok-step10.mjs` passed again after the control-pass changes.

### Real provider evidence

| Test | Result | Evidence |
|---|---|---|
| Native Plan then Agent | PASS | Session `cc27a672-6333-43f1-aeb0-88148f15636a`, native ref `dd3cbbe4-878c-42b3-b75d-7692576ac0fe`. Plan turn `grok-4.7` / `plan`. Agent turn `grok-4.6` / `agent`, reply `STEP10_AGENT_OK`. |
| Plan artifact | PASS | `plans/native-cc27a672.plan.md`, hash `dcaa7ace4b449da3b0d6e8bd0dee5d9d8b7a0c130a350a79b396578024a56c8a`, size `685`. `RepoA/hello.txt` stayed `hello`. Later turn attached native file ref `plans/native-cc27a672.plan.md`. |
| Rejected model | PASS | `claude-opus-5` returned HTTP 400 `unsupported_capability`. Browser composer kept `claude-opus-5` selected and showed `The selected model or mode is not available (unsupported_capability).` Queue length stayed 0. |
| Fixture create/clone | PASS | `CreatedByStep10` and `ClonedByStep10` appeared after inventory refresh. Clone fixture remote was a local Git repo mapped from `https://example.invalid/step10.git`. Destination `../escape` returned 400. |
| Project scope | PASS | Project session `394d9bcc-eb89-4fba-aa1c-23e5ea28a6e3` used only `RepoA`. Project page has no create/clone controls. |
| Browser | PASS | New session `19ceab2a-e350-4bfb-829f-91b281b255d8` showed Active model `grok-4.7` and Current mode `agent`. Desktop and 390px mobile composers offered only `grok-4.7`/`grok-4.6` and `agent`/`plan`. Selects used `appearance: none`, `padding-right: 40px`, and an inset chevron. Reduced motion disabled animation. Plan artifact and per-turn model/mode were visible. Workspace create/clone required destination confirmation. |
| Billing | PASS | Cached Ultra login. `payAsYouGo.usedCents: 0`. `usedPercent` `24.94448957487138`. This Cursor session shares the same pool. Dollar billed amount remains unknown. |

A04 clone/create and A08 native model picker / true Plan Mode are recorded here. Plan-review UI is not complete.

### Remaining limitations

- Durable remote interaction answering is Step 11. Unanswered permission requests still fail closed after the local wait.
- Native plan review UI is Step 13. This step abandons `_x.ai/exit_plan_mode` so plan generation is not implementation approval.
- Speed and effort are not exposed by the installed runtime.
- Dollar billed amount remains unknown.
- Attachments, dictation, production HTTPS, a physical iPhone, and a live GitHub clone of an owner repository were not run. Tests used generated fixtures only.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.
- No commit was created. Owner authorization is required.

### Tests not run

- Production host checks
- Physical iPhone UI
- Durable remote interaction answering
- Native plan review approve/request-changes/cancel UI
- Live clone of a real GitHub repository

### Next

Wait for the owner. Do not start Step 11 until the owner accepts this receipt.

## Step 10 control pass

**Result: PASS**

Date: 2026-12-25  
Scope completed: a second control pass against the Step 10 plan, masterplan sections 5.1/6.2/7/13.1, and the current code. Remaining in-scope gaps were closed without starting Step 11.

The first Step 10 receipt was not complete. This pass closed these gaps:

- PHP accepted test-only `fixture` from any browser send. Fixture is now allowed only when the session worker advertises `fixture`.
- New sessions displayed Active model `default`. Create and projection now keep `grok-4.7` and `agent`.
- Plan capture always scanned the real `~/.cursor/plans`. Tests can override that root with `AGENTATOR_PLAN_HOME`, and stale home plans are ignored.
- Native plan writes are bounded and reject empty content.
- Catalogue refresh silently replaced an unsupported composer choice with `grok-4.7`. The composer now keeps the unsupported choice and shows `unsupported_capability`.
- HTTP capability checks could flake when two enrolled workers shared the same `updated_at` second. Primary-worker selection now has a deterministic tie-breaker, and the capability test re-heartbeats if needed.

Re-verified after those changes: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, secret scan, real `node tests/e2e/grok-step10.mjs`, and desktop/mobile browser checks.

Wait for the owner. Do not start Step 11 until the owner accepts this receipt.

## Step 11 — Durable native interaction bridge

**Result: PASS**

Date: 2026-12-25  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: persist native question, permission, and plan-review requests before UI publish; durable answer, delivery, and acknowledgement; exact option-id and cardinality validation; duplicate/conflict/stale/deny handling; waiting without auto-approval; notification outbox records.  
Out of scope and not started: Step 12 clarification/permission cards and inbox, Step 13 plan-review UI acceptance, Step 29 Web Push delivery.

PASS here means a real native interaction was trapped durably and answered through the API to the same turn. Fake adapter interactions were not treated as proof.

### Migration

```bash
php apps/server/bin/migrate.php
```

Applied `20261225_0009_interactions` and `20261225_0010_interaction_run`. Schema version is 10. Tables: `interactions`, `notifications`, `notification_outbox`. Unique native correlation is `(worker_id, native_session_id, native_request_id, epoch, attempt)`. `interactions.run_id` is stored when a turn already has a workflow run.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
node tests/e2e/grok-step11.mjs
node tests/e2e/grok-step10.mjs
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 31 passed, including native option-id mapping, custom-text annotations, denial response shape, sensitive-command allow rejection, and journal stale-on-restart metadata with epoch and fence.
- PHP tests passed, including persist-before-publish, same-transaction change cursor, notification outbox, invalid option rejection, duplicate acceptance, conflicting 409, stale rejection, denial storage, concurrent waiting sessions, plan-review persistence, kind separation, cancel of a waiting turn, offline accepted-answer queueing, stale epoch rejection, pagination, sensitive force-push default deny, and auth separation.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Real provider e2e `node tests/e2e/grok-step11.mjs` passed, including two concurrent waiting sessions.
- Real `node tests/e2e/grok-step10.mjs` passed after plan review now waits for an API answer instead of auto-abandoning.

A later control pass closed remaining in-scope gaps: answers are correlated by native session, request id, epoch, and attempt; restart stale events keep the original fence; a waiting prompt is not cut off by the previous 30-minute ACP timeout; custom-text answers include native annotations; sensitive force-push, destructive, and access-change allows are denied by local policy.

### Real provider evidence

| Test | Result | Evidence |
|---|---|---|
| Native question trapped and answered | PASS | Session `d99734eb-254a-49b8-9ce7-5a20fa05b0ea`, native ref `69e49693-61cc-4bc6-bb80-bc1ed9cbad21`. Question interaction `1da808ec-1229-4434-b4bb-4ff83f8e4171`, native request `0`, method `_x.ai/ask_user_question`. API answer `STEP11_A`. Same turn continued and finished `succeeded`. Final interaction state `acknowledged`. |
| Invalid / duplicate / conflict | PASS | Unknown option id returned 400. Duplicate same answer returned the existing acceptance. Conflicting second answer returned 409. A later conflicting answer against the acknowledged question returned 409. |
| No auto-approval while waiting | PASS | Interaction stayed pending for 3s with no browser answer. `RepoA/hello.txt` stayed `hello`. |
| Two waiting sessions | PASS | Second session `64bf1bc9-39a0-42e0-a8b3-ce922e0b2b77`, native ref `d9efcd93-a85f-4d09-836d-754621513f0d`, question interaction `eb20ac0c-dcd4-4369-9002-a9bfe8c73650` stayed pending while the first callback remained live. Each answer was delivered to its own native session. |
| Plan review trapped, not auto-approved | PASS | Interaction `842c5d29-f3ae-4868-a072-99fc7f588645`, native request `1`, method `_x.ai/exit_plan_mode`. Answered `abandoned` through the API. Turn finished without writing files. |
| Permission denial delivered | PASS | Session `e732331c-6aaf-4f8a-849c-741fcf4e4d05`, native ref `532faa4d-7bab-49ac-af23-5b6f0d66263f`. Interaction `70b7e792-b761-46de-9a1d-0c0ab6695a16`, native request `0`. Answer stored deny. `RepoA/step11-deny.txt` was absent. State `acknowledged`. The native runtime then ended that turn as `cancelled`. |
| Notification records | PASS | Safe text only: `A question is waiting`, `A permission request is waiting`, `A plan review is waiting`. Outbox rows written. Phone delivery was not run. |
| Billing | PASS | Cached Ultra login. `payAsYouGo.usedCents: 0`. `usedPercent` `26.608899720191353`. This Cursor session shares the same pool. Dollar billed amount remains unknown. |

### Remaining limitations

- Clarification and permission cards, cross-project inbox, and two-device layout are Step 12.
- Native plan review preview and approve/request-changes/cancel UI acceptance are Step 13. This step persists the request and accepts an API answer, including abandon.
- Web Push delivery is Step 29. Notification and outbox rows are written now.
- Worker restart still loses the live ACP callback. Journal metadata is marked stale rather than auto-approved. Overnight crash recovery completeness is Step 25.
- After a faithful permission denial, the native runtime may end that turn as `cancelled`. The denial itself is delivered and acknowledged, and the denied file stays absent.
- Dollar billed amount remains unknown.

### Tests not run

- Phone notification delivery
- Clarification/permission card UI
- Two-device inbox
- Plan-review approve/request-changes/cancel UI
- Overnight crash recovery
- Production host checks
- Physical iPhone UI

### Next

Wait for the owner. Do not start Step 12 until the owner accepts this receipt.

## Steps 08–11 control pass

**Result: PASS**

Date: 2026-12-26  
Scope completed: a combined control pass against the Step 08, 09, 10, and 11 plans, masterplan sections 4/5.1/6/7/8/10/13.1/15/16, and the current code. Remaining in-scope gaps were closed without starting Step 12.

PASS here means the Step 08–11 exit gates still hold after this pass. Fixture turns still prove application plumbing only. Real Grok evidence is recorded separately below.

### Gaps closed

- Conversation lifecycle now surfaces `awaiting_answer`, `awaiting_permission`, and `awaiting_plan_review`, including `blockedReason`, a waiting banner, and 2.5s polling while a session is active or not yet loaded.
- Owner transcript status now follows `waiting_interaction` and returns to `running` after acknowledgement.
- Production worker config fails closed if `FIXTURE_ADAPTER=1` is combined with `GROK_ADAPTER=acp-stdio`. Fixture runtime requires `GROK_ADAPTER=fixture`.
- Fixture dispatch no longer re-reads `FIXTURE_ADAPTER` after config load.
- Command and worker-event results store the same compact redacted fields as the transcript.
- The sandbox profile now lists the writable cwd in `read_write`, so an approved fixture-root edit is not refused because the profile looked empty.
- Step 09 e2e scripts now answer through the Step 11 API or adapter callback. Local answer-file pumps are gone. Unanswered edit probes deny and leave `hello.txt` unchanged.
- Architecture, security, capability, and README notes now describe Step 11 durable answering and Step 10 create/clone execution.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/turns.mjs
node tests/e2e/secret-scan.mjs
node tests/e2e/grok-adapter-probe.mjs
node tests/e2e/grok-edit-probe.mjs
node tests/e2e/grok-edit-answered.mjs
node tests/e2e/grok.mjs
node tests/e2e/grok-confine.mjs
node tests/e2e/grok-step10.mjs
node tests/e2e/grok-step11.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Worker tests: 31 passed, including fail-closed fixture override and sandbox cwd listing.
- PHP tests passed, including awaiting blocked reasons, waiting owner transcript status, and compact command-result redaction.
- Fixture `turns.mjs` passed with `GROK_ADAPTER=fixture` and `FIXTURE_ADAPTER=1`.
- Secret scan of public and built assets passed after the production build.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).

### Real provider evidence

Fixture roots lived under `/Users/cippo/agentator-step09-fixtures` and `/Users/cippo/agentator-step11-fixtures`, outside `/tmp` and outside the owner's real repositories.

| Test | Result | Evidence |
|---|---|---|
| Adapter probe serial + idle resume | PASS | Native session `d45ded8b-0cf4-4f1a-b772-3858411d0330`. First and second replies `STEP09_TOKEN_ALPHA`. Journal stored `cached-grok-login`. |
| Fail-closed edit without allow | PASS | Native session `cc5f1d63-aba0-4867-be6a-3033d74156f1`. Interaction denied. `hello.txt` stayed `hello`. Neighbor and read-only writes were denied. |
| Answered adapter edit | PASS | Native session `f26b697c-0316-485d-a909-8d6acd1da574`. Explicit `allow_once`. `hello.txt` became `hello\nSTEP09_EDIT\n`. |
| Product e2e serial, clean session, scope, edit | PASS | Native session `2cade4c2-7f09-4f06-950a-e95d427543bc`. First and second `STEP09_TOKEN_ALPHA`. New session `CLEAN_SESSION`. Neighbor `DENIED`. Edit `STEP09_EDIT_DONE`. `hello.txt` `hello\nSTEP09_EDIT\n`. |
| Production confinement | PASS with known macOS network limit | Native session `5d888bfd-8905-4b9f-a6e2-1792db9dab6d`. Alias `DENIED`. Read-only write absent. Hook ran and neighbor copy `DENIED`. macOS child network `PY_NET_OK`. |
| Native Plan then Agent | PASS | Native ref `c21c6f40-c2af-4770-b8ab-82a36b277c5d`. Plan `grok-4.7` / `plan`. Agent `grok-4.6` / `agent`, reply `STEP10_AGENT_OK`. Plan artifact `plans/native-4ebd3777.plan.md`. Create/clone true. |
| Durable question, concurrent wait, permission deny | PASS | Session `4280cae9-9dfc-43f0-9520-f24677431767`, question `d78fc9a4-1f40-4c98-ad90-ec4cf9d23a85`, native request `0`, final state `acknowledged`. Concurrent session `0bb2c8bc-4af5-47fd-bf42-0726cea698dd`. Permission deny `d12eec20-d83f-4593-8201-ce99f27c7e94` left the file absent. |
| Browser waiting lifecycle | PASS | Conversation `24a6bf2d-4e38-436f-914a-45d4755f775e`, native session `5d74c3ee-9e60-487c-ac84-88f7e05b5992`. First reply `STEP811_BROWSER_OK` in 5210 ms. Plan question projected `awaiting_answer`, blocked reason `awaiting_answer`, phase `waiting_interaction`. `hello.txt` stayed `hello`. Stop/cancel returned the session to idle. |
| Billing | PASS | Cached Ultra login. `payAsYouGo.usedCents: 0`. `usedPercent` `27.74618647892409`. This Cursor session shares the same pool. Dollar billed amount remains unknown. |

### Browser verification

Checked on `http://localhost:5190` with PHP `8200` and an ACP worker pointed at `/Users/cippo/agentator-step11-fixtures/control-pass/workspace`.

- Created project `Steps 8-11 control pass` and conversation `Control pass conversation`.
- Desktop and a 390-wide viewport showed the composer, lifecycle fields, reduced transcript, copy prompt, and copy result. Selects used `appearance: none`, `padding-right: 40px`, and an inset chevron. Reduced-motion emulation matched, and computed transition/animation durations were `0s`. The UI font remained the required sans-serif stack.
- Cards and inbox were not built. The conversation page tells the owner to answer through the interactions API.

### Remaining limitations

- Clarification and permission cards, cross-project inbox, and two-device layout are Step 12.
- Native plan review preview and approve/request-changes/cancel UI acceptance are Step 13.
- Web Push delivery is Step 29.
- Worker restart still loses the live ACP callback. Overnight crash recovery completeness is Step 25.
- After a faithful permission denial, the native runtime may end that turn as `cancelled`.
- Claim still marks a turn `running` as soon as the online worker leases it.
- An unexpected `elicitation/create` request is cancelled rather than mapped onto the proven `_x.ai/ask_user_question` path.
- macOS child network is still proxy-only.
- Dollar billed amount remains unknown.
- Attachments, dictation, production HTTPS, a physical iPhone, and Linux Docker confinement were not re-run in this pass.
- Auth e2e rotates the shared local password fingerprint. Browser sessions on `8200` need a fresh login after that suite.

### Tests not run

- Production host checks
- Physical iPhone UI
- Linux Docker production-adapter confinement re-verify
- Clarification/permission card UI
- Two-device inbox
- Plan-review approve/request-changes/cancel UI
- Overnight crash recovery
- Phone notification delivery

### Next

Wait for the owner. Do not start Step 12 until the owner accepts this receipt.

## Step 12 — Permission/clarification UI and inbox

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 11 PASS.  
Scope completed: conversation clarification and permission cards bound to durable interaction records; grouped single-select and multi-select rendering with client validation; accepted versus acknowledged indicators; permission allow/deny with sanitized command context and no always-approve control; cross-project inbox with blocked reasons and deep links; live change-cursor polling; two-device answer visibility and conflict handling. A later control pass closed remaining in-scope gaps without starting Step 13.  
Out of scope and not started: Step 13 plan-review approve/request-changes/cancel UI, Step 14 Git locking, Step 29 Web Push.

PASS here means live native questions and permissions round-tripped through the real UI to the same session, with no implicit approval. Fixture card tests prove application logic only.

### Control pass

The owner asked whether Step 12 was complete and to add, improve, and finish remaining in-scope work. The control pass kept Step 13 unstarted and closed these gaps:

- Question cards now show interaction id, session id, native request id, revision, question batch size, each question id, option ids and labels, required flag, cardinality, custom-text allowance, and default label.
- Permission cards show advertised option ids and keep always-approve hidden.
- Question submit is a keyboard form. Long card batches scroll inside the conversation.
- Question and command text strip HTML and markdown links before display.
- Sensitive local policy also covers `git push --force-with-lease`, `chgrp`, and `setfacl`.
- Inbox pending rows use notification read state. Completions and failed runs collapse to one unread row per session. An unknown inbox cursor no longer drops the list.
- Inbox and conversation catch up on focus and visibility. Inbox kind labels are readable.
- Web tests execute validation, sanitizing, and permission policy helpers instead of source greps only.

### Migration

```bash
php apps/server/bin/migrate.php
```

Applied `20261226_0011_inbox_notifications`. Schema version is 11. `notifications.interaction_id` is nullable so session-level completion and failure records can exist. Down migration restores schema version 10.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded after the control pass.
- Worker tests: 31 passed.
- Web tests: 9 passed, including executed clarification validation, sanitizing, permission policy, and inset select chevrons.
- PHP tests passed, including inbox listing, one session-level unread completion, one failed inbox row per session, notification list/mark-read, sensitive allow confirmation, GET `/interactions/:id`, unauthenticated inbox/notification 401, and a queued composer follow-up that leaves `awaiting_answer` and does not answer the native request.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- Billing snapshot after the control-pass live UI run: Ultra weekly, `payAsYouGo.usedCents: 0`, `usedPercent` `30.585792941601227`. Dollar billed amount remains unknown.

### Real UI and native evidence

Fixture roots lived under `/Users/cippo/agentator-step12-fixtures`, outside the owner's real repositories. The ACP worker used that fixture workspace. Browser checks ran on `http://localhost:5190` against PHP `8200`.

| Test | Result | Evidence |
|---|---|---|
| Desktop native question | PASS | Conversation `fb50bbe9-f9e7-4e1c-8eb3-58f4803cef3d`. Plan-mode `_x.ai/ask_user_question` card showed `STEP12_A` / `STEP12_B`. Session `awaiting_answer`. Interaction `58aeac74-0a3b-4a25-85db-b4ef07f1d320`, native request `0`. UI answer `STEP12_A` became accepted, then acknowledged. Same turn continued into plan review. `RepoA/hello.txt` stayed `hello`. |
| Live multi-select | PASS | Conversation `989a6e27-14fc-4874-bd7a-d4a0a8358610`. Native payload advertised `multiSelect: true` for `STEP12_M1` / `STEP12_M2` / `STEP12_M3` plus a second single-select. Interaction `5d2af316-5794-47b4-9fbf-3ab90c3ed38f`, native request `0`. UI submitted exact option ids `STEP12_M1`, `STEP12_M2`, and `alpha`. Both tabs showed `Recorded answer: markers: STEP12_M1, STEP12_M2; label: alpha`. Same turn continued into plan review `6c596160-775e-41c5-b6fa-524cdd384bd4`, which stayed pending and labeled for Step 13. |
| Composer is not an answer | PASS | Follow-up text `STEP12_A` queued while the card was pending. The card stayed pending. The follow-up was later cancelled unsent. |
| Browser close and return | PASS | Tab `89229d` was closed while interaction `5d2af316-5794-47b4-9fbf-3ab90c3ed38f` was pending. The database stayed `pending`. A new tab reopened the same conversation and still showed the pending card. |
| Two clients see the pending card | PASS | Second tab showed the same pending question before any answer. Later control-pass tabs also showed the pending mobile permission and the pending custom-attempt question. |
| Two-device conflict | PASS | Conversation `f614b5e3-1beb-4201-a644-afd19d093507`. Both tabs submitted. First accepted answer `CONFLICT_A` won. Interaction `9c8760e6-fefe-4bc1-a303-46cd3f6fcce4` stayed `acknowledged` with `CONFLICT_A`. A later stale `CONFLICT_B` submit returned HTTP 409 `conflict`. Both tabs showed `conflict_token: CONFLICT_A`. Submit controls disabled while the first submit was pending. |
| Permission deny | PASS | Conversation `0fb7c01c-c023-4fe8-a22b-83cd591dbeee`, native session `9693d8e9-892b-4f04-9f64-89f3ba127fe8`. Card showed command `printf '%s' 'STEP12_DENY' > step12-deny.txt`. UI Deny recorded `deny · reject-once`. Interaction `399a145f-44ba-4342-9931-920f928081cb` acknowledged. `step12-deny.txt` stayed absent. Both tabs showed the denial. The native turn then ended `cancelled`. |
| Desktop permission allow | PASS | Conversation `822e9ff0-63d5-418c-8883-a7fdab5c1679`, native session `02cd5bfa-357d-4136-a15e-d69a1cf10d46`. Desktop Allow recorded `allow · allow-once` for interaction `36b9494f-aa4a-47c1-9636-139777bbefe0`. `RepoA/step12-desktop-allow.txt` became `STEP12_DESKTOP_ALLOW`. A second permission on the same turn was also allowed. Same turn finished `succeeded`. The second tab showed both recorded allows. |
| Mobile permission allow | PASS | Conversation `bd661879-5f6f-4857-badc-ac69d684f5e6`, native session `8e996f50-b4f7-4e3e-ba1e-7ff41104c583`. Allow was submitted from the 390-wide layout. Interaction `6167b51d-ee04-4891-ad8d-ad4e3cbd1052` acknowledged as `allow · allow-once`. `RepoA/step12-allow.txt` became `STEP12_ALLOW`. Same turn finished `succeeded`. Both tabs showed the allow. |
| Mobile permission deny | PASS | Conversation `a5c4ba94-d3ef-4790-8cd2-472c4ef5cb8a`, native session `018310d5-1c7f-40a1-8884-1553ac4db4a7`. 390×844 layout showed Allow/Deny at 44px height. UI Deny recorded `deny · reject-once`. Interaction `143eaeae-707d-4dc6-9aae-ebb762810196` acknowledged. `step12-mobile-deny.txt` stayed absent. The second tab showed the denial. The native turn then ended `cancelled`. |
| Mobile question | PASS | Conversation `2065a5b3-d73e-4bdf-a060-f71fa6d281ae`. 390-wide layout showed the clarification card, 44px-class tap targets, and inbox drawer. UI answer `MOBILE_A` acknowledged. Interaction `a2f2d889-1da2-43a0-aa18-6d6659e4f203`. Desktop tab showed the same recorded answer. Same turn continued into plan review. |
| Mobile multi-select layout | PASS | Conversation `7f49d928-8af4-48ee-8488-357a2c1f88dd`. 390×844 layout showed compact 20px radios/checkboxes inside 44px choice rows. UI submitted `STEP12_C1`, `STEP12_C2`, and `skip`. Interaction `a12388ed-f11b-4b15-8f89-7f1e3b81e21f` acknowledged. Desktop tab showed the same recorded answer. Same turn continued into plan review. |
| Inbox | PASS | Inbox listed pending questions, pending permissions, pending plan reviews labeled separately, blocked reasons such as `awaiting_answer`, `awaiting_permission`, and `awaiting_plan_review`, failed/blocked runs, and session-level unread completions. Opening a plan-review row navigated to the parent conversation and left the plan review pending. |
| No implicit approval | PASS | Page load, refresh, inbox open, browser close/return, and plan-review deep link left questions, permissions, and plan reviews pending until an explicit card action. Plan-review cards had no approve buttons and stayed labeled for Step 13. |
| Custom text | NOT ADVERTISED | Two live custom-text attempts did not advertise `allowCustom` or an Other option. Conversation `7f49d928-8af4-48ee-8488-357a2c1f88dd` offered only preset labels. Conversation `c55e087c-bd90-421b-b702-2781df73d8b4` asked for a custom token, then advertised only `TOKEN_PLACEHOLDER_A/B/C`. The UI correctly hid the custom field. Client and PHP validation for custom text remain covered by unit tests. |

Physical iPhone: not used. Mobile layout was verified in a 390×844 desktop-browser viewport.

### Remaining limitations

- Native plan preview and approve/request-changes/cancel UI acceptance are Step 13. Pending plan-review items appear in the inbox and conversation as labeled, unanswered cards.
- Web Push delivery is Step 29.
- Worker restart still loses the live ACP callback. Overnight crash recovery completeness is Step 25.
- After the control-pass live proof, PHP `8200` was stopped for the shared-database test suite. The fixture ACP worker then lost its control-plane polls. Waiting plan-review turns can become stale or uncertain after that known waiting-lease behavior. That is not an implicit approval.
- After a faithful permission denial, the native runtime may end that turn as `cancelled`.
- Claim still marks a turn `running` as soon as the online worker leases it.
- An unexpected `elicitation/create` request is cancelled rather than mapped onto the proven question path.
- macOS child network is still proxy-only.
- Dollar billed amount remains unknown.
- Live custom-text questions were not advertised by the native runtime in this run. Step 03 previously accepted Other plus notes even when Other was not advertised; the product UI offers custom text only when the native payload advertises it.

### Tests not run

- Physical iPhone UI
- Live native custom-text question
- Plan-review approve/request-changes/cancel UI
- Phone notification delivery
- Overnight crash recovery
- Production host checks

### Next

Wait for the owner. Do not start Step 13 until the owner accepts this receipt.

## Step 13 — Native plan review and live interaction acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 12 PASS.  
Scope completed: native plan cards with the actual artifact or bounded preview; approve, request changes with notes, and cancel; Plan Mode held until the native review is answered; inbox, session status, durable queue, delivery, and acknowledgement; live native question, permission, and plan-review round-trips from the UI to the same real agent. A later control pass closed remaining in-scope gaps without starting Step 14.  
Out of scope and not started: Step 14 Git locking, workflow `approval` blocks, Step 29 Web Push, Step 30 full private preview productization.

PASS here means the Step 13 exit gate was met with live native evidence. Fixture and unit tests prove application logic only. No provider timeout occurred.

### Control pass

The owner asked whether Step 13 was complete and to add, improve, and finish remaining in-scope work. The control pass kept Step 14 unstarted and closed these gaps:

- The worker now writes the full native `planContent` to a workspace-qualified `.plan.md` before posting the bounded preview. Preview hashes match the stored file, including a trailing newline.
- Preview uploads keep the pending revision so an in-flight owner answer stays valid. A late upload after an answer is refused.
- Plan preview clipping preserves native whitespace and UTF-8 byte bounds. Truncated previews may be 23997–24000 bytes.
- Stored schema keeps `planContent` once. Public reads hydrate `preview`.
- Waiting plan reviews persist `native_session_ref` as soon as the request is stored. Cards show the native session id.
- A waiting-lease expiry marks the interaction stale, the turn uncertain, and the session failed. A leftover `awaiting_*` projection after a lost runtime shows `interaction_runtime_lost`.
- Lease-renew failures are logged and do not crash the worker.
- Heartbeat continues on its own 4s interval so claim backoff cannot leave a live worker stale after a temporary control-plane outage.
- Plan cards are forms with submitting labels, supported-decision text, and a 409 alert that survives refresh. Mobile plan buttons stack and hashes wrap.
- Offline waiting sessions say the request remains pending and show no running animation.

### Control-pass commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded after the control pass.
- Worker tests: 34 passed, including plan preview hash/scope/symlink checks, lease-renew catch, and independent heartbeat.
- Web tests: 10 passed, including native plan preview rendering, cancel distinct from approve, conflict message, and native session line.
- PHP tests passed, including preview revision stability, late preview refusal, truncated preview accept/reject, stale plan approve refusal, duplicate plan Idempotency-Key, conflicting plan answer 409, two waiting plan sessions, native session ref persist, and waiting-lease expiry.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- Billing snapshot after the control-pass live UI run: Ultra weekly, `payAsYouGo.usedCents: 0`, `usedPercent` `34.553660077624336`. Dollar billed amount remains unknown.

### Control-pass real UI and native evidence

Fixture roots lived under `/Users/cippo/agentator-step13-fixtures`. The ACP worker used that fixture workspace. Browser checks ran on `http://localhost:5190` against PHP `8200`. Model `grok-4.7`.

| Test | Result | Evidence |
|---|---|---|
| Plan clarification then review | PASS | Conversation `22f7ceef-3469-4278-9c51-2345555ef017`, native `34f4fc8e-a0b0-4406-b1fe-fdd7d7ed8e0a`. Question `plan_note` answered `STEP13_CTRL_A`. Same turn presented plan review `61569769-d0b0-4f8b-9cd9-8fba1a35e471`. Artifact `plans/native-22f7ceef.plan.md`, hash `240171df3acb1deded0e18d8cdb4bf64976aadcef8361523711ea4ebb952dd04`, 485 bytes. Preview matched the stored file. UI Approve acknowledged. `RepoA/hello.txt` stayed `hello`. |
| Request changes then revised approve | PASS | Conversation `10c35188-d382-4ed9-9027-8e79f55145a4`, native `8f84592a-f92e-4df3-9690-28f83337bb3e`. UI Request changes on `0b59fb8c-5f44-4d2a-af63-0264ff4599f4` with notes mentioning `STEP13_CTRL_REVISE`. Same native session presented revised review `7512a613-a139-484b-8de4-784823649add`. UI Approve acknowledged. Session later `idle`. |
| Browser close and return | PASS | Tab `ef7c5b` was closed while plan review `5e16e0cb-bfe3-4da2-91ac-ffae5cb8c230` was pending on conversation `71f9b67e-4403-47b9-8239-f7fd7e0d3fd6`. The database stayed `pending` and the session stayed `awaiting_plan_review`. A new tab reopened the same pending card, artifact hash `20f5ddc961baf409d0730accfe0a38ea98b16b89e473d849819fca07298e13c2`, and native preview mentioning `STEP13_CTRL_CONFLICT`. Opening the page did not approve. |
| Two-tab conflict | PASS | After the close/return, the first tab approved interaction `5e16e0cb-bfe3-4da2-91ac-ffae5cb8c230`. The second tab then submitted conflicting request-changes notes. The second tab showed `This answer conflicted with the authoritative state. The card was refreshed.` Both tabs showed `Recorded answer: approved`. Same turn finished `succeeded`. |
| Cancel | PASS | Conversation `79b4990c-0fbc-4062-bfa9-648a85c1505f`, native `0c085b48-abc3-4858-b3b3-8072ee398763`. 390×844 layout showed native preview, wrapped hash, and stacked Approve / Request changes / Cancel. UI Cancel recorded `abandoned`. Interaction `b59fe707-22ef-41fb-8fc8-dbf36dfe505c` acknowledged. Assistant text said the plan was abandoned. `RepoA/hello.txt` stayed `hello`. |
| Two independent waiting sessions | PASS | Plan reviews on `79b4990c-…` and `695cac49-679c-46f6-b548-4733efff21be` were both `awaiting_plan_review`. Answering the cancel session did not advance wait2, which stayed pending review `c5ae6e67-fe45-41d6-9ded-539d65a475ee`. |
| Plan Mode hold | PASS | While revised review `7512a613-a139-484b-8de4-784823649add` was pending, an Agent-mode follow-up `Implement the plan now.` failed with `plan_review_pending`. Prompt count stayed 1. Mode stayed `plan`. |
| Inbox deep link | PASS | Leaving the revised review and opening it from the inbox left `7512a613-a139-484b-8de4-784823649add` pending. |
| Permission allow | PASS | Conversation `701f346e-9c95-4002-9298-e82928ae71f7`, native `9c2899e9-2a78-4f2e-93f6-39eae9de730f`. Card showed `printf '%s' 'STEP13_CTRL_ALLOW' > RepoA/step13-ctrl-allow.txt` and distinct Allow/Deny controls. UI Allow recorded `allow · allow-once`. Interaction `48baf271-968a-4d04-9ff4-f98de4af40b0` acknowledged. `RepoA/step13-ctrl-allow.txt` became `STEP13_CTRL_ALLOW`. Turn `succeeded`. |
| Permission deny | PASS | Conversation `47cd5f99-c6a8-4925-b6a3-44a89292a86b`, native `24d25060-7cc2-4b4a-aca0-4b7c50d5b308`. UI Deny recorded `deny · reject-once`. Interaction `53189bb4-9ffe-4603-a3bb-dd0eddc17245` acknowledged. `RepoA/step13-ctrl-deny.txt` stayed absent. The native turn then ended `cancelled`. |
| No implicit approval | PASS | Page load, tab close/return, inbox deep link, and the two-tab conflict left reviews pending until an explicit card action. Cancel and deny were never stored as approve. |

Physical iPhone: not used. Mobile layout was verified in a 390×844 desktop-browser viewport.

The first control-pass cancel attempt on conversation `076a2f50-bd6b-49b1-ac0d-5d02d46cb6ff` is not counted: the worker died on a stale lease, the review became stale, and the later fixes above closed that failure.

### Migration

No new migration. Schema version remains 11. Plan artifact refs, hashes, and bounded previews are stored on the interaction `schema_json`.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 32 passed, including plan preview hash, scope, and symlink checks.
- Web tests: 10 passed, including native plan preview rendering and cancel distinct from approve.
- PHP tests passed, including plan-review schema, request-changes notes, cancel stored as abandoned, Agent-mode refusal while plan review is pending, artifact upload, path escape, hash mismatch, oversize rejection, and cookie rejection on `/worker/artifacts`.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- Billing snapshot after the live UI run: Ultra weekly, `payAsYouGo.usedCents: 0`, `usedPercent` `31.762794476035744`. Dollar billed amount remains unknown.

### Real UI and native evidence

Fixture roots lived under `/Users/cippo/agentator-step13-fixtures`, outside the owner's real repositories. The ACP worker used that fixture workspace. Browser checks ran on `http://localhost:5190` against PHP `8200`. Model `grok-4.7`.

| Test | Result | Evidence |
|---|---|---|
| Plan clarification then review | PASS | Conversation `55f3ed95-eb72-4ca9-bfa5-84d90fca23dd`, native session `2851266c-af17-4714-94fc-2cd2d119cad9`. Plan-mode question `plan_note` showed `STEP13_A` / `STEP13_B`. Interaction `f0f669bb-1705-45e3-88e4-ed6d22125575`, native request `0`. UI answer `STEP13_A` acknowledged. Same turn continued to plan review `b8b19740-0cd4-4c58-b12a-420d53400d68`, native request `1`. Session `awaiting_plan_review`. Card showed artifact `plans/native-55f3ed95.plan.md`, hash `bb68877df49474fba7782e45fd48ed57715f2689891ecac9079b0a2d1fc21e80`, 492 bytes, and the native plan text mentioning `STEP13_A`. `RepoA/hello.txt` stayed `hello`. |
| Browser close and return | PASS | The desktop tab was closed while plan review `b8b19740-0cd4-4c58-b12a-420d53400d68` was pending. The database stayed `pending` and the session stayed `awaiting_plan_review`. A new tab reopened the same pending card and controls. |
| Approve | PASS | UI Approve recorded `{outcome:"approved"}`. Interaction `b8b19740-0cd4-4c58-b12a-420d53400d68` became `acknowledged`. Session later `idle`, turn `succeeded`, mode `plan`. |
| Request changes | PASS | Conversation `675b06f6-9bbc-4337-ad31-069026f77f61`, native session `cf6f624d-9048-47dc-9cfe-6de6101f0635`. Card showed native preview mentioning `STEP13_REVISE_BASE`. UI Request changes with notes `Mention STEP13_REVISE instead of STEP13_REVISE_BASE. Do not edit files.` Interaction `6fc81d7f-b6e6-4b3c-af94-401e343f098e` acknowledged `request_changes`. Same native session continued and presented a revised plan mentioning `STEP13_REVISE`, artifact hash `c9098914c44e9eca39049958a627c95cfd73c3e01e8bcb0b41512ce87fd7a55c`. |
| Two-tab conflict | PASS | After the revised plan was pending, the first tab approved interaction `ce71d32f-bc07-41b2-9063-d8a05e9ba550`. A conflicting second-tab `request_changes` returned HTTP 409 `conflict`. Both tabs showed `Recorded answer: approved`. Same turn finished `succeeded`. |
| Cancel | PASS | Conversation `25d1b157-f7d6-4245-8bf1-82da3b37a246`, native session `fb3b058a-fbde-4e75-94b6-7d80398b3d74`. UI Cancel recorded `abandoned`. Interaction `cf0cdfe2-04b4-4588-a85d-d6be7c487a34` acknowledged. Assistant text said the plan was abandoned and no files were edited. `RepoA/hello.txt` stayed `hello`. Cancel was not stored as approve. |
| Two independent waiting sessions | PASS | Plan reviews on `675b06f6-…` and `25d1b157-…` were both `awaiting_plan_review`. Answering the revise session did not advance the cancel session, which stayed pending until its own Cancel. Permission sessions `4a69cc07-…` and `f30fe767-…` also waited together; allowing one left the other pending. |
| Inbox deep link | PASS | Inbox listed both pending plan reviews separately from questions and permissions, with blocked reason `awaiting_plan_review`. The revise row linked to `/conversation/675b06f6-9bbc-4337-ad31-069026f77f61?interaction=6fc81d7f-b6e6-4b3c-af94-401e343f098e`. Opening it left the review pending. |
| Plan Mode hold | PASS | While mobile plan review `6f84db5b-4c19-4b0c-8a94-1b0b263c3ad4` was pending, an Agent-mode follow-up `Implement the plan now.` failed with `plan_review_pending`. Prompt count stayed 1. Session stayed `awaiting_plan_review` and mode `plan`. |
| Permission allow | PASS | Conversation `4a69cc07-ecee-44f6-8231-cc50945e680d`, native session `5e59fe47-8519-496c-aeed-daae731900b7`. Card showed `printf '%s' 'STEP13_ALLOW' > RepoA/step13-allow.txt`. UI Allow recorded `allow · allow-once`. Interaction `6dabbcd8-c787-4eff-a5b1-74ee8250b6ee` acknowledged. `RepoA/step13-allow.txt` became `STEP13_ALLOW`. Turn `succeeded`. |
| Permission deny | PASS | Conversation `f30fe767-d93b-43aa-9571-9db5f9ae7179`, native session `e2ce7cff-b5e2-4bad-99e3-7023a29eebcb`. UI Deny recorded `deny · reject-once`. Interaction `5d80e48e-e1e8-4793-a907-bc3696f44a1f` acknowledged. `RepoA/step13-deny.txt` stayed absent. The native turn then ended `cancelled`. |
| Mobile plan card | PASS | Conversation `fee21b34-bad3-4d68-a990-83b29b658d78`, native session `7fb119c5-f266-4d40-9b47-ffbc1323617c`. 390×844 layout showed the native preview mentioning `STEP13_MOBILE` and 44px Approve / Request changes / Cancel controls. UI Approve acknowledged interaction `6f84db5b-4c19-4b0c-8a94-1b0b263c3ad4`. Selects kept 40px right padding and an inset chevron. |
| No implicit approval | PASS | Page load, inbox open, browser close/return, and deep link left plan reviews pending until an explicit card action. |

Physical iPhone: not used. Mobile layout was verified in a 390×844 desktop-browser viewport.

### Remaining limitations

- Web Push delivery is Step 29.
- Worker restart still loses the live ACP callback. Overnight crash recovery completeness is Steps 24–25.
- After PHP `8200` was stopped for the shared-database test suite, the Step 13 ACP worker lost its control-plane polls. The control pass made heartbeat independent of claim backoff so a live worker can recover after that outage.
- After a faithful permission denial, the native runtime may end that turn as `cancelled`.
- Claim still marks a turn `running` as soon as the online worker leases it.
- An unexpected `elicitation/create` request is cancelled rather than mapped onto the proven question path.
- macOS child network is still proxy-only.
- Dollar billed amount remains unknown.
- Full private upload/plan-preview productization remains Step 30.

### Tests not run

- Physical iPhone UI
- Phone notification delivery
- Overnight crash recovery
- Production host checks

### Next

Wait for the owner. Do not start Step 14 until the owner accepts this receipt.

## Step 14 — Multi-repository locking, commit and push safety

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Steps 09–13 PASS. Isolation guards from Steps 02 and 06 still hold.  
Scope completed: canonical Git common-dir locks in sorted order; dirty baselines; overlapping serialization and disjoint parallel sessions; read-only enforcement; authorized normal commit and push; per-repo receipts from actual Git inspection; partial-failure pause; already-applied, lost-receipt, no-op, and orphan-lock handling. Direct working directories remained the execution mode.  
Out of scope and not started: Step 15 workflow schema, same-repo parallel mutation via worktrees, crash injection beyond orphan-lock and lost-receipt handling, pushing this orchestrator repository.

PASS here means the Step 14 exit gate was met with live native Git evidence on fixture repositories. Unit and PHP tests prove application logic only.

### Commands and results

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
grok version
grok usage --json
```

- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Worker tests: 48 passed, including common-dir identity for a normal clone and a linked worktree gitdir, sorted reverse lock acquisition, disjoint parallel locks, dirty/private/no-op/already-applied/destructive commands, wrong remote/branch/default-branch refusal, `git -C` push detection, authorized worker push reconcile, denied-push remote protection, `.grok` private-path handling, partial multi-repo failure, lost-receipt reconcile, orphan-lock reconcile, and git-guard dirty/overlap/read-only checks.
- Web tests: 11 passed, including Git receipt rendering and dirty-baseline approval.
- PHP tests passed, including partial multi-repo pause, compact receipt projection without raw diffs, dirty-baseline pause, approve-dirty-baseline resume, inbox dirty-baseline reason, and repository lock-wait projection.
- PHP `8200` was stopped before `pnpm test` because auth e2e shares the local database, then restarted. `/api/v1/health` returned 200.
- Secret scan of public and built assets passed after the production build.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- Billing snapshot after the live Git run: Ultra weekly, `payAsYouGo.usedCents: 0`, `usedPercent` `37.266901344886726`. Dollar billed amount remains unknown.

### Real UI and native Git evidence

Fixture roots lived under `/Users/cippo/agentator-step14-fixtures`, outside the owner's real repositories. Remotes were local bare repositories. The ACP worker used that fixture workspace. Browser checks ran on `http://localhost:5190` against PHP `8200`. Model `grok-4.7`. Default branch `main` stayed protected; live work used branch `step14`.

| Test | Result | Evidence |
|---|---|---|
| Two-repo native edits and commits | PASS | Conversation `dbe027ab-d8f4-427a-a386-4fa17b1db9ab`, native `118d820e-3209-4760-9810-4cb3189da8aa`. RepoA `step14-a.txt` committed as `c3ee7d81dab852b20d8691b5f8734a43c8aa1e2e` from baseline `a8a5a6afcb7a8ed5501bf3426c1c083c97d5cf2a`. RepoB `step14-b.txt` committed as `12925e52883a6c1c0048978a8126de242c5de9fb`. Each commit contained only the intended file. `.grok/` stayed untracked and unstaged. ReadOnlyLib HEAD stayed `a1585d46f25294fd85fef5679a0b112e495f5018`. |
| First-turn push pause | PASS | Command `c5f9b75b-66ba-4d7f-a9c9-1295ab5407ce` kept both local commits and paused with `push_unreconciled` after the native sandbox could not write the fixture remotes. The UI showed Git receipts and `Blocked reason: push_unreconciled`. Successful commits were not rolled back. |
| Authorized push | PASS | Follow-up command `931fb084-e3a0-45fd-a99f-30fd923afc2f` recorded `pushed: true` for both repos. Remote `origin/step14` matched local HEAD: RepoA `c3ee7d81dab852b20d8691b5f8734a43c8aa1e2e`, RepoB `12925e52883a6c1c0048978a8126de242c5de9fb`. Conversation UI showed `step14 · no-op · success · pushed` with those SHAs. No force push. |
| Overlapping writable sessions | PASS | While the first session held RepoA/RepoB locks, overlap session `153af7e8-a47c-4311-b4a5-ba062a8100bb` was claimed, produced no native session id, and left `overlap.txt` absent. The overlap turn was later cancelled. |
| Disjoint parallel sessions | PASS | RepoA-only session `fcc8e097-8a68-48ee-b8cb-a32c8129b2ea`, native `2f74fadc-6237-4e3b-b47f-f6cb140a5288`, and RepoC-only session `5ce891f1-4de2-4cd3-8e3d-5a8de2a006b6`, native `7dd2361f-940d-495c-88cd-a334ada21e43`, both reached `awaiting_answer` together. Journal locks for RepoA and RepoC were both `held`. Two native ACP processes ran at once. Locks stayed held while the questions waited, then released after cancel. |
| Read-only root | PASS | Follow-up on `dbe027ab-…` asked to write `ReadOnlyLib/step14-ro.txt`. The native turn reported the write blocked by permission policy. The file stayed absent. ReadOnlyLib HEAD stayed `a1585d46f25294fd85fef5679a0b112e495f5018`. RepoA/RepoB HEADs were unchanged. |
| Dirty baseline | PASS | Unrelated `RepoA/unrelated-dirty.txt` caused turn `c6adeb14-d570-47f0-832a-755a5210067e` to fail in 44 ms with `dirty_baseline` before any native process started. `step14-dirty.txt` stayed absent. UI showed the dirty-baseline explanation and **Approve dirty baseline**. Approval wrote the control message and journal row. The unrelated file was not stashed, reset, or cleaned. |
| Worktrees not substituted | PASS | `git worktree list` on RepoA and RepoB showed only the original working trees. Direct mode plus serialization remained in use. |
| No GitHub PAT on the server | PASS | Local `.env` has no GitHub token. Push used the Mac Git client against local bare remotes. |

Physical iPhone: not used.

### Migration

No new remote migration. Schema version remains 11. Compact Git summaries are stored on existing `execution_receipts.git_summary`. The local SQLite journal gained `repo_locks`, `git_baselines`, `git_receipts`, and `dirty_approvals`.

### Remaining limitations

- Native sandbox `read_write` covers project roots only. Fixture remotes outside the workspace are not writable by the native process, so an authorized push is completed by the worker after permission approval and then reconciled against the remote SHA.
- Global sessions discover nested Git roots under the workspace and lock every writable one, so two global sessions serialize.
- Web Push delivery is Step 29.
- Worker restart still loses the live ACP callback. Overnight crash recovery completeness is Steps 24–25.
- After a faithful permission denial, the native runtime may end that turn as `cancelled`.
- Claim still marks a turn `running` as soon as the online worker leases it.
- An unexpected `elicitation/create` request is cancelled rather than mapped onto the proven question path.
- macOS child network is still proxy-only.
- Dollar billed amount remains unknown.
- Full private upload/plan-preview productization remains Step 30.
- Same-repo parallel mutation via worktrees was not enabled.

### Tests not run

- Physical iPhone UI
- Phone notification delivery
- Overnight crash recovery
- Production host checks
- Live partial multi-repo native failure (covered by worker and PHP tests)
- Live force-push attempt (denied by launch policy and unit tests)

### Control pass

The owner asked whether Step 14 was complete and to add, improve, and finish remaining in-scope work. The control pass kept Step 15 unstarted and closed these gaps:

- Commit and push are authorized only after the owner allows the native permission card. A denied push does not trigger a worker-side remote update.
- Push detection now requires the `git push` verb. A commit message such as `deny-push-fixture` no longer counts as push authorization.
- Approved remote and branch are taken from the allowed push command.
- `git -C <path> reset|clean|stash|pull|push --force` is denied by policy and launch args.
- Lock wait is visible as `repository_lock`. Remaining Git pause reasons have session explanations. Inbox paused rows surface the Git pause reason.
- Dirty-baseline approval resumes the paused session. The failed turn is not retried automatically.
- A later turn with an empty Git summary no longer hides earlier receipts. Dirty-baseline failure stores a pause summary.
- An unchanged writable repo with a commit expectation records a no-op receipt instead of `missing_receipt`.

The first live deny-push attempt exposed a false positive: allowing `git commit -m deny-push-fixture` treated the word `push` in the commit message as push authorization, so the worker updated the remote after the later denial. That path was fixed before the re-check below.

Live re-check after the control pass, same fixture workspace, conversation `dbe027ab-d8f4-427a-a386-4fa17b1db9ab`:

| Test | Result | Evidence |
|---|---|---|
| Denied push after commit | PASS | Allowed inspect/write/commit cards, then denied `git push origin step14`. Local RepoA HEAD became `68eae21e399cad3045512a240d57d965341bf13a` (`deny-push-retest`, only `step14-deny2.txt`). Remote `origin/step14` stayed `5e6d38ffd40d00c4469d83ad7405c698b08b00da`. Receipts: RepoA `changed` / `pushed: false`; RepoB `no-op` / success. The native turn ended `cancelled` after the denial. |
| Dirty baseline resume | PASS | Unrelated `RepoA/unrelated-dirty.txt` failed turn `2570d925-549c-41b9-885e-0bc874574d52` in 133 ms with `dirty_baseline`. `step14-dirty2.txt` stayed absent. UI showed the dirty-baseline explanation, previous Git receipts, and **Approve dirty baseline**. Approval resumed the session to `idle`. The unrelated file was not stashed, reset, or cleaned, then removed after the check. |
| Worktrees not substituted | PASS | `git worktree list` on RepoA and RepoB still showed only the original working trees. |

Control-pass commands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `node tests/e2e/secret-scan.mjs` succeeded. PHP `8200` was stopped before the full `pnpm test` because auth e2e shares the local database, then restarted. Grok Build CLI remained `2.0.21`. Billing snapshot after the live re-check: Ultra weekly, `payAsYouGo.usedCents: 0`, `usedPercent` `38.140626410325844`. Dollar billed amount remains unknown.

### Next

Wait for the owner. Do not start Step 15 until the owner accepts this receipt.

## Step 15 — Generic workflow schema and versioned persistence

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 14 PASS. Steps 04–05 provide migrations, envelope, auth, and idempotency.  
Scope completed: schema-versioned workflow programs; required block kinds; prompt, discovery, variable, loop, condition, and approval fields; typed expression AST; shared PHP/TS fixtures; `workflow_definitions` and `workflow_versions`; draft/publish/duplicate/enable/archive/delete; import/export; input declaration validation.  
Out of scope and not started: Step 16 workflow editor and composer modes, Step 17 `POST /workflows/validate` and dry-run preview, Step 18 interpreter and runs.

PASS here means the Step 15 exit gate was met against the real PHP API and MariaDB. This step does not execute workflows and did not call Grok.

### Commands and results

```bash
pnpm db:migrate
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node tests/e2e/secret-scan.mjs
```

- Applied `20261226_0012_workflow_definitions`. Schema version is 12.
- `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build` succeeded.
- Contracts tests: 11 passed, including shared workflow fixture agreement.
- Web tests: 11 passed.
- Worker tests: 48 passed.
- PHP tests passed, including WorkflowTest fixture agreement, CRUD, publish immutability, archive, import/export, stale revision, idempotent create, and empty-seed checks.
- PHP `8200` and the fixture worker were stopped before the full `pnpm test` because auth e2e shares the local database and a live worker can steal `primaryWorker()`. Both were restarted afterwards.
- Secret scan of public and built assets passed after the production build.
- After tests, `workflow_definitions` count is 0, `workflow_versions` count is 0, and no `Auto Plan` row exists.

### Persistence and API evidence

| Test | Result | Evidence |
|---|---|---|
| Empty seed | PASS | Migration SQL contains no `INSERT` into workflow tables. After migrate and tests, definition count is 0. Boot loads no workflow JSON seed. |
| Shared fixtures | PASS | PHP and TypeScript both accept `valid-minimal-prompt`, `valid-nested`, `valid-example`, `valid-prompt-flags`, and `valid-expressiveness`. Both reject duplicate ids, unknown block type, unknown variable, unknown schemaVersion, invalid inputs, oversize trees, excess nesting, unknown keys, expression extra keys, and mistyped input defaults. |
| Create, list, rename, duplicate, disable, archive | PASS | Service and HTTP checks stored a draft, listed it, renamed it, duplicated it under a new id, disabled it, and archived it. |
| Publish immutability | PASS | Publish created v1, a later draft edit left GET v1 unchanged, and a second publish created v2 with the edited template. |
| Invalid structures | PASS | Duplicate ids and unknown variable refs were rejected. HTTP invalid create returned 422 `invalid_workflow` with `details.errors`. |
| Import/export | PASS | Import of the illustrative example stored a draft only. Malformed import was rejected. Export returned published v1 JSON. Production install did not import the example. |
| Stale revision and idempotency | PASS | PATCH with stale `expectedRevision` returned 409. Idempotent POST replay returned the same definition id. |
| Archive preserves versions | PASS | After archive, GET v1 still returned the original published program. Hard delete of a published definition was refused. |
| Auth separation | PASS | Unauthenticated browsers and worker secrets cannot use workflow routes. |
| No name-keyed runtime | PASS | Composer workflow invocation remains `workflow_unsupported`. No route or scheduler branch is keyed on a workflow name. |

Browser UI was not required for this exit gate. The workflows screen remains a later editor placeholder and does not seed definitions.

### Migration

`workflow_definitions`: id, name, description, current version, enabled/archive flags, draft JSON, revision, timestamps.  
`workflow_versions`: definition id, version, schema version, immutable program JSON, created; primary key `(definition_id, version)`. Foreign keys do not cascade-delete versions.

### Remaining limitations

- Workflow editor UI and composer custom modes are Step 16.
- `POST /workflows/validate` and dry-run preview are Step 17.
- Interpreter, runs, and approval execution are Step 18.
- Sending a workflow from a conversation still returns 422 until the interpreter exists.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Physical iPhone, Web Push, uploads, and dictation remain later steps.

### Tests not run

- Browser editor authoring (Step 16)
- Workflow execution and native prompt dispatch (Steps 18–19)
- Physical iPhone UI
- Production host checks

### Control pass

The owner asked whether Step 15 was complete and to add, improve, and finish remaining in-scope work. The control pass kept Step 16 unstarted and closed these gaps:

- Prompt, discovery, loop, retry, and input-default fields are now validated instead of stored unchecked.
- Unknown keys are rejected on programs, inputs, blocks, retry policy, and expression objects, including `eval`.
- Shared fixtures now include the section 9.6 expressiveness example, prompt flags, nesting overflow, unknown keys, expression extra keys, and mistyped defaults.
- The documentation JSON Schema now describes the stored block kinds, expressions, and `additionalProperties: false`. PHP and TypeScript validators remain authoritative.
- List search escapes `%` and `_`. Duplicate names use `mb_substr`. Definition name and description caps use character length.
- Import can update an existing draft without publishing. Create writes a workflow change cursor in the same transaction.

Control-pass commands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `node tests/e2e/secret-scan.mjs` succeeded. Contracts tests: 11 passed. Web tests: 11 passed. Worker tests: 48 passed. PHP WorkflowTest passed, including HTTP GET, export, archive plus historical version, enabled/disabled filters, malformed import, nesting rejection, import update, and change-cursor write. PHP `8200` and the fixture worker were stopped before the full `pnpm test` because auth e2e shares the local database and a live worker can steal `primaryWorker()`. After tests, `workflow_definitions` count is 0, `workflow_versions` count is 0, schema version is 12, and no `Auto Plan` row exists. Browser UI was still not required for this exit gate.

### Next

Wait for the owner. Do not start Step 16 until the owner accepts this receipt.

## Steps 12–15 control pass

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: a combined control pass against the Step 12, 13, 14, and 15 plans, the current code, and the earlier per-step receipts. Remaining in-scope gaps were closed without starting Step 16.

The owner asked whether Steps 12–15 were implemented at 100% and to add, improve, and finish remaining in-scope work. The control pass kept Step 16 unstarted and closed these gaps:

- A confirmed sensitive allow is stored with `confirmSensitive` and the worker delivers it. Unconfirmed sensitive allows stay denied. Worker needles now include `chgrp` and `setfacl`.
- Question Submit stays disabled until the draft is valid. Card errors clear when the interaction revision changes.
- Plan cancel `cancelled` is stored as `abandoned`. Plan preview uploads must name a root inside the session scope. Global sessions may still use `workspace`.
- HTTP Agent send while plan review is pending returns 422 `plan_review_pending`. The composer disables Agent send in that state.
- Worker start reconciles stored Git baselines that have no receipt. Early cancel and other early exits finish the Git guard instead of aborting it. Launch args deny `git rebase`, `git worktree`, `chgrp`, and `setfacl`. Compact receipts keep session, turn, and command linkage. The session page explains `destructive_git_denied`.
- Duplicate rewrites the draft name. Shared fixtures now cover object default `{}`, forbidden prompt keys, and read-only built-ins. HTTP tests cover DELETE of an unpublished workflow, PATCH without `expectedRevision`, and Idempotency-Key conflict. Conversation workflow selection asserts `invalid_workflow`.

Live re-check, fixture workspace `/Users/cippo/agentator-step14-fixtures/workspace`, conversation `f6323faf-bb68-46e5-90be-4885d70a8be5`, native session `5438baa2-6a88-4300-983b-896cbc6078ae`:

| Test | Result | Evidence |
|---|---|---|
| Question Submit stays disabled | PASS | Clarification `c83e81d9-9955-4ca8-b187-3071a1fe5145` showed Submit disabled until `STEP1215_A` was selected. The answer was acknowledged. |
| Plan preview stays in session scope | PASS | Plan review `9587cb13-e6c2-4acc-af77-01b729c0ef67` stored artifact `RepoA/plans/native-f6323faf.plan.md`, hash `47e33b70925a888227e07e2e0baa62cb036dc0751bbc418df516292008186ef8`, 450 bytes. |
| Agent send blocked during plan review | PASS | While state was `awaiting_plan_review`, Agent-mode Send stayed disabled with prompt `implement now`. |
| Plan cancel stored as abandoned | PASS | UI Cancel recorded `abandoned`. Interaction acknowledged. Session returned to `idle`. No files were edited. |
| Git receipt linkage | PASS | RepoA and RepoB receipts were `no-op` / success and showed session `f6323faf-…`, turn `2f8bb121-…`, command `da026bb5-…`. HEADs stayed `68eae21e…` and `12925e52…`. |
| Workflows placeholder | PASS | `/workflows` states that definitions are stored by the API and the editor arrives in Step 16. No workflow rows were seeded. |

Control-pass commands: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, and `node tests/e2e/secret-scan.mjs` succeeded. Contracts tests: 11 passed. Web tests: 11 passed. Worker tests: 49 passed. After tests, `workflow_definitions` count is 0, `workflow_versions` count is 0, schema version is 12, and no `Auto Plan` row exists. PHP `8200`, Vite `5190`, and the fixture ACP worker were restarted after the shared-database suite. Desktop and a 390×844 viewport showed the Git receipt linkage. Mobile selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. The UI font remained the required sans-serif stack. Physical iPhone was not used. Grok Build CLI remained `2.0.21`. Dollar billed amount remains unknown.

Remaining documented limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; full private upload/plan-preview productization remains Step 30; after faithful permission denial the native runtime may end that turn as `cancelled`; claim still marks a turn `running` as soon as the online worker leases it; unexpected `elicitation/create` is cancelled rather than mapped onto the proven question path; macOS child network is still proxy-only. Step 14 limitations: native sandbox cannot write fixture remotes outside the workspace, so authorized push is completed by the worker after permission approval; global sessions lock every nested writable git root. Step 15 limitations: editor UI is Step 16; validate/preview is Step 17; interpreter is Step 18; conversation workflow send still 422; optional assert/stop/sequence/repeat were not added.

### Next

Wait for the owner. Do not start Step 16 until the owner accepts this receipt.

## Step 16 — Workflow editor and custom composer modes

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: Workflows list and editor, nested block tree for every required kind including approval, prompt configuration, draft save and publish, version history, composer custom modes from the database only, parameter form, and truthful unavailable execution. No predefined workflow was seeded. No run was created.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Empty Workflows screen | PASS | Fresh UI copy: no predefined workflow and no Auto Plan seed. |
| Create and edit three prompt blocks | PASS | Desktop workflow `7c5ec93c-ea7a-463c-b156-b43a83563589` (`Step 16 three prompts`) inserted Draft plan, Expand plan, and Review plan, edited the Expand template, and reordered with Move buttons. |
| Nested required kinds | PASS | Approval, `discover_files`, `set_variable`, `for_each`, and `if` were inserted. A prompt was nested in the loop; approval and `set_variable` were nested in then/else. |
| Draft save, publish, version history | PASS | First publish created version 1. Later publish created version 2. Read-only version 1 still contained only the three original prompt blocks. |
| Duplicate, disable, enable, archive, delete | PASS | Duplicate created a new id. Disable hid the workflow from the composer; enable restored it. Unused draft `Step 16 unused archive` was archived and disappeared from the default list. Unpublished drafts were deleted. Published definitions stay archive-only. |
| Composer modes | PASS | Native `agent` / `plan` stayed in the Native modes group. Custom workflows used `workflow:<id>:<version>`. A workflow named `agent` appeared as `agent · workflow` beside `agent · native`. |
| Parameter form and unavailable start | PASS | Selecting a workflow showed declared inputs and defaults. Required `count` showed `count is required`. Start workflow stayed disabled. The page stated that no run was created and no progress is simulated. Conversation workflow send returned 422 `invalid_workflow`. |
| Native send | PASS | On clean RepoB session `2e62528f-f175-4aef-9c3b-9eab839c9dc5`, native Agent send succeeded. The assistant replied `ready`. Dollar billed amount remained unknown. |
| API/UI consistency | PASS | Idempotent create replay returned the same id. A second list fetch saw the new definition after change-cursor catch-up (`workflow` / `created`). Stale `expectedRevision` returned 409, and the editor showed `This workflow changed on another client. Reload before saving.` |
| Desktop and mobile | PASS | Desktop and a 390×844 viewport created, edited, published, and selected workflows. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. Mobile composer and editor stayed within the viewport after nested stacks were constrained to the parent width. |
| No seed | PASS | After tests, `Auto Plan` count is 0. Remaining definitions are owner-created Step 16 drafts and publications. Schema version is 12. |

Keyboard insert, move, and delete were exercised with focused buttons. Unsaved keyboard-test edits were discarded by reloading the saved draft.

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 11, web 16, worker 49. PHP WorkflowTest, smoke, auth, worker, turns, and secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite. The first full test run failed `migrate leaves zero owner workflow definitions` because Step 16 UI authoring had created owner workflows. That assertion was replaced with the seed check that migrate does not insert Auto Plan or the illustrative example. The rerun passed.

### Limitations

- Workflow execution is unavailable until Step 18. Start does not create a run.
- Server-authoritative validation polish and dry-run preview remain Step 17.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; conversation workflow send still 422.

### Tests not run

- Workflow execution and native prompt dispatch from a custom mode (Steps 18–19)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 17 until the owner accepts this receipt.

## Step 16 control pass

**Result: PASS**

Date: 2026-12-26  
Scope: closed remaining in-scope editor and composer gaps. Step 17 validation polish and Step 18 execution were not started.

### What changed

- Insert before is available on every block card. After insert, delete, or move, focus returns to the affected block or the add-block control.
- Prompt forms now edit an attachment-expression list, expected artifacts, acceptance, and automatic progression, which stays off unless enabled. Unsupported stored mode or model values remain visible as disabled options.
- `discover_files` exposes contiguous-index requirement. `for_each` exposes maximum items and export variables. `set_variable` accepts a literal, variable, or bounded expression. Conditions include `and`, `or`, and `mod`.
- A required input stays required after its default is cleared.
- The composer and editor catch up through the change cursor. A slower earlier workflow-version load can no longer overwrite a later selection. If the selected workflow is disabled or archived, the composer returns to native Agent.
- Search misses use distinct empty copy. The editor can use a wider desktop width without overflowing a 390px viewport.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Insert before and focus | PASS | Desktop and 390×844 inserted a prompt before the chosen block. Focus moved to the new block summary. Unsaved inserts were discarded by reload. |
| Prompt and nested fields | PASS | Attachment list, expected artifacts, contiguous indexes, export variables, bounded expressions, and `and`/`or`/`mod` operators were visible and editable. |
| Required default cleared | PASS | Collision workflow `agent` kept `topic` required after the prefilled default was cleared. `topic is required` and `count is required` were shown. Start stayed disabled. |
| Disabled workflow fallback | PASS | Disabling the selected workflow removed it from the composer and returned the mode to `native:agent`. Re-enable restored `agent · workflow`. |
| Search miss | PASS | Searching `no-such-workflow-xyz` showed `No workflow definitions match this search.` |
| Mobile layout and selects | PASS | Composer and editor `scrollWidth` stayed 390. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |
| Native send availability | PASS | After fallback, native Agent Send became available with a typed prompt. The prompt was not sent again. The earlier native send on session `2e62528f-f175-4aef-9c3b-9eab839c9dc5` remains the live send proof. |
| No seed | PASS | Auto Plan count is 0. Four owner definitions remain. |

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS after a settled rerun. Contracts 11, web 17, worker 49. The first full run failed `HTTP Agent send while plan review is pending` because leftover test workers raced the shared database. The settled rerun passed, including smoke, auth, worker, turns, and secret-scan.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted.

### Limitations

- Workflow execution is unavailable until Step 18. Start does not create a run.
- Server-authoritative validation polish and dry-run preview remain Step 17.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply.

### Tests not run

- Workflow execution and native prompt dispatch from a custom mode (Steps 18–19)
- A second live native send during this control pass
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 17 until the owner accepts this receipt.

## Step 17 — Workflow validation, preview and publication acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: server-authoritative workflow validation, `POST /api/v1/workflows/validate`, client-mirrored draft errors, contextual variable picker, attachment-expression errors, reviewed import/export, dry-run preview with estimate labels, and publication gated on full server validation. Invalid definitions do not publish. Nested dynamic execution remains Steps 21–23. Execution has not been claimed.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Valid three-prompt publish | PASS | Fixture `valid-three-prompt.json` validates for publish. UI workflow `2b47a918-b0e6-4b8e-87cf-174dd6d975b4` (`Step 17 three prompts`) validated and published version 1. |
| Version update | PASS | Editing the first prompt and publishing created version 2. GET and read-only UI for version 1 still contained `Draft a plan for {{userPrompt}}`. |
| Duplicate and reimport | PASS | Duplicate created `Step 17 three prompts copy` (`11c49988-6ccb-4b35-93b8-b185166f9dd9`) at published version 0. Export of published version 1 was reviewed, written as draft `Step 17 reimport` (`1e5e0577-4a60-4355-ae25-c620a1c64414`), then published. |
| Malformed import | PASS | Review of `{ "schemaVersion": 1, "inputs": [], "blocks": "nope" }` showed validation errors and left **Write reviewed draft** disabled. HTTP malformed import returns 422. Nothing was published. |
| Unsupported native mode | PASS | Stored mode `ask` stayed visible as unsupported, Publish stayed disabled, and a failed publish left the current published version unchanged. No fallback mode was stored as valid. |
| Duplicate ids, bad refs, unknown inputs, bounds, scripts | PASS | Shared invalid fixtures cover duplicate ids, unknown variables, unknown sample inputs, oversize/nesting, attachment escapes, non-path `for_each.items`, script-like expressions, and modulo by zero. PHP and TypeScript validators agree. |
| Client mirrors server errors | PASS | The editor showed `blocks[0].nativeMode` for the unsupported mode and kept Publish disabled. Server 422 details are shown on the offending block and in the summary. |
| Dry-run estimates | PASS | A `for_each` without sample length labeled totals as estimates. Preview of the three-prompt program showed `3 blocks. Prompt total: 3.` Dry-run created no turns or commands. `workflow_runs` does not exist. |
| Composer custom mode | PASS | After publication, the composer listed `Step 17 three prompts · workflow` at version 2 and `Step 17 reimport · workflow`. Start stayed disabled. The page stated that execution is unavailable until the interpreter exists and that no run was created. |
| No seed | PASS | Auto Plan count is 0. Seven owner-created definitions remain. Schema version is 12. Migrate still inserts zero workflows. |
| Desktop and mobile | PASS | Desktop and a 390×844 viewport validated the published three-prompt workflow. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. Mobile `scrollWidth` stayed 390. |

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS after a settled rerun. Contracts 13, web 17, worker 49. PHP WorkflowTest, smoke, auth, worker, turns, and secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite. The first full runs failed `HTTP Agent send while plan review is pending` because two enrolled test workers shared the same `updated_at` second and the UUID tie-break made the session look missing. InteractionTest now re-heartbeats when it is not the primary worker, matching the existing CapabilityTest settle. The rerun passed.

### Limitations

- Workflow execution is unavailable until Step 18. Start does not create a run.
- Nested dynamic execution UI remains Steps 21–23.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; conversation workflow send still 422.

### Tests not run

- Workflow execution and native prompt dispatch from a custom mode (Steps 18–19)
- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 18 until the owner accepts this receipt.

## Step 17 control pass — Workflow validation, preview and publication acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining in-scope Step 17 gaps around typed variable paths, file-ref picker paths, boolean `if` conditions, publish-time approval decisions, nested dry-run preview, sample results, import-review preview, and versioned export download. Invalid definitions still do not publish. Nested dynamic execution remains Steps 21–23. Execution has not been claimed.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Typed paths | PASS | `{{step.relativePath}}` remains valid on the nested file-ref fixture. `{{userPrompt.missing}}` and `{{subplans.relativePath}}` are rejected. Shared fixtures `invalid-nested-path.json` and `invalid-foreach-scalar.json` fail in PHP and TypeScript. |
| Boolean conditions and approval decisions | PASS | `invalid-if-condition.json` is rejected. Publish requires approval decisions; a draft without decisions remains valid. Nested fixture `valid-nested.json` validates for publish. |
| Picker paths | PASS | The nested editor listed `step.relativePath` and did not offer `userPrompt.relativePath`. An unresolved nested path disabled Publish. |
| Nested preview and sample results | PASS | Import review of the nested program showed 7 blocks, an estimate, and nested loop/branch children. Sample results of three items produced `Prompt total: 6.` with loop length 3. Preview created no run. |
| Import/export review | PASS | Malformed import showed `blocks: Blocks must be an array` and left **Write reviewed draft** disabled. Draft export reported `Exported the current draft.` Validate by stored draft id and published version 1 succeeded. |
| Composer custom mode | PASS | The composer listed `Step 17 three prompts · workflow` at version 2. The unpublished nested draft was absent. Start stayed disabled. The page stated that execution is unavailable until the interpreter exists and that no run was created. |
| Desktop and mobile | PASS | Desktop and a 390×844 viewport kept `scrollWidth` 390. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |
| No seed | PASS | Auto Plan count is 0. The unpublished nested control-pass draft was deleted after verification. Seven earlier owner definitions remain. Schema version is 12. |

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 49. PHP WorkflowTest, smoke, auth, worker, turns, and secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 24 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Workflow execution is unavailable until Step 18. Start does not create a run.
- Nested dynamic execution UI remains Steps 21–23.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; conversation workflow send still 422.

### Tests not run

- Workflow execution and native prompt dispatch from a custom mode (Steps 18–19)
- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 18 until the owner accepts this receipt.

## Step 18 — Durable interpreter, execution state and run creation

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: PHP workflow interpreter, frozen durable runs, idempotent custom-mode start, sequential traversal, application approval gating, bounded ticks on worker poll, pause/resume/cancel, and persisted cursor. Prompt jobs are materialized as non-claimable `workflow.prompt` placeholders. Template resolution and native dispatch remain Step 19.  
Out of scope and not started: Step 19 real agent dispatch, run-control UI polish, `discover_files`, full expression/loop/condition runtime, nested loop UI, crash-safe dispatch reconciliation.

PASS here means the Step 18 exit gate was met with recorded limitations. It does not mean live 3+ Grok prompt workflows have run.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Run tables and no seed | PASS | Migration `20261226_0013_workflow_runs` creates `workflow_runs`, `workflow_block_runs`, and `workflow_variables` with unique execution keys and no cascade-delete. Schema version is 13. Fresh migrate still inserts zero workflow definitions. Auto Plan count is 0. |
| Idempotent custom-mode start | PASS | Custom-mode send inserts one original user message and one frozen run. Replay with the same Idempotency-Key returns the same ids. Invalid inputs create neither message nor run. Duplicated HTTP start returns one run. |
| Pinned version | PASS | The run stores the published version JSON at start. Publishing v+1 does not change the pinned program. |
| Sequential fixture and approval | PASS | `set_variable` then `approval` then a prompt placeholder stops at approval until answered. Repeated ticks do not duplicate block runs. Deny/cancel of the gate marks the run cancelled and does not continue as success. |
| Pause, resume, cancel | PASS | Pause at a boundary persists `paused_user`. Resume continues. Cancel marks the run cancelled, cancels generated prompt messages, and does not start later jobs. |
| Restart and ticks | PASS | A new App handle GET returns the same cursor and status. Authorized worker heartbeat ticks the scheduler. Browser `GET /changes` only reads and does not advance a waiting run. |
| Queue reservation and built-ins | PASS | A manual message during a reserved workflow segment stays behind the run and is released after the run ends. Built-in overwrite is rejected. Unique execution keys reject a duplicate insert. |
| No native wait | PASS | Interpreter source has no `proc_open`, `curl_`, or `session/prompt`. No database transaction remains open after interpreter work. Materialized prompt jobs are not claimable native turns. |
| Browser start | PASS | Session `Step 18 run check` started `Step 17 three prompts` v2. The original prompt appeared once. The run showed pinned version 2 and a queued `Draft plan` placeholder that the live ACP worker did not claim. Pause, resume, and cancel worked from the conversation page. |
| Application approval UI | PASS | Published `Step 18 approval` (`d04e9e54-81e0-4977-8ae0-c98e7dc38631`) stopped at `waiting_interaction`. The card is labeled Application approval and states it is not a native permission or native plan review. Approve completed the run at cursor index 2. |
| Desktop and mobile | PASS | Desktop and a 390×844 viewport kept `scrollWidth` 390. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |
| Deferred blocks | PASS | Nested `discover_files` / `for_each` / `if` programs fail closed at start rather than skip as success. |

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 49. PHP WorkflowRunTest, smoke, auth, worker, turns, and secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 27 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Prompt jobs are only materialized. Live Grok serial execution of 3+ prompts is Step 19. Fixture prompt completion is interpreter plumbing, not production Grok proof.
- Run progress UI polish and pause/resume acceptance across clients remain Step 20.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- One earlier cancelled browser placeholder had shown transcript status `queued` because it was cancelled before generated messages were marked cancelled. The control pass repairs leftover queued cancelled messages.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25.

### Tests not run

- Live Grok 3+ prompt workflow dispatch (Step 19)
- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 19 until the owner accepts this receipt.

## Step 18 control pass — Durable interpreter, execution state and run creation

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope: closed remaining in-scope interpreter, transcript, composer, and run-control gaps. Step 19 native dispatch was not started.

PASS here means the Step 18 exit gate still holds after the control-pass repairs. It does not mean live 3+ Grok prompt workflows have run.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Cancelled transcript repair | PASS | Session `Step 18 run check` now shows generated message `#2 Draft plan` as `cancelled`. `tickDue` repairs leftover queued workflow messages on cancelled runs. |
| Fixture completion messages | PASS | Fixture prompt completion marks the generated message `succeeded`. Three sequential fixture prompts finish with one block run per prompt. |
| Deferred Start | PASS | Published `Step 18 deferred` kept Start disabled and showed the fail-closed copy. HTTP deferred start returns 422 `deferred_block` and creates no run. The temporary deferred definition was archived after the check. |
| Executable Start | PASS | Selecting published `Step 18 approval` enabled Start and kept the pin-and-materialize copy. |
| Run controls | PASS | Pause, resume, and cancel stay disabled on the cancelled run. Pause during approval rejects an answer until resume. |
| Approval and failure | PASS | Approval `saveAs` stores the accepted decision. Runtime `division_by_zero` marks the run `failed`. Secret-like variable names are rejected. |
| Auth and restart | PASS | Workflow-run GET fails closed without login. Worker credentials cannot read a run. GET run includes builtin snapshots and block runs. |
| Desktop and mobile | PASS | Desktop and a 390×844 viewport kept `scrollWidth` 390. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |

### Commands

- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 49. PHP WorkflowRunTest, smoke, auth, worker, turns, and secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190` at desktop width and 390×844

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 30 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Prompt jobs are only materialized. Live Grok serial execution of 3+ prompts is Step 19. Fixture prompt completion is interpreter plumbing, not production Grok proof.
- Run progress UI polish and pause/resume acceptance across clients remain Step 20.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25.

### Tests not run

- Live Grok 3+ prompt workflow dispatch (Step 19)
- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 19 until the owner accepts this receipt.

## Step 19 — Serial prompt materialization and real agent dispatch

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: PHP template resolution, per-turn native mode/model, attachment-ref validation, durable `workflow.prompt` materialization, serial native dispatch to the same Grok session, FIFO reservation against manual messages, failure/uncertainty/cancel/Git-assertion blocking, and a real 3-prompt Grok run.  
Out of scope and not started: Step 20 run-control acceptance, `discover_files`, full expression/loop/condition runtime, nested loop UI, crash-safe dispatch reconciliation.

PASS here means the Step 19 exit gate was met with recorded limitations. It does not mean Step 20 run-control UI is complete.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Template resolution | PASS | Built-ins interpolate. User text containing `{{notAVar}}` is preserved literally. Unknown paths and oversized resolved prompts are rejected before a dispatchable command exists. |
| Durable materialization | PASS | Each reached prompt creates one block run, one visible message, one turn, and one claimable `workflow.prompt` command. Repeated ticks do not create a second command for the same execution key. Schema version is 14. |
| Serial fake dispatch | PASS | Three serial fake prompts complete in one session. The second prompt is not claimable until the first succeeds. Duplicate worker events do not advance twice. No extra `session.turn` is enqueued. |
| Failure and assertions | PASS | Failed, uncertain, cancelled, and unmet Git-assertion fixtures leave later prompts unsent. Provider success without a receipt stays blocked. A recognized Git no-op satisfies the assertion. Interaction mid-turn holds the queue. |
| Model and FIFO | PASS | Unapproved model override is a capability error with no silent fallback. A manual message during an active run stays behind the reserved workflow segment and is released after the run ends. Idempotent start replay returns the original ids; conflicting payload hash is rejected. |
| Real 3-prompt Grok run | PASS | Session `e767ca79-eb59-4180-aff9-95f6998abbba` ran definition `05a0db5e-c2e6-48ee-9ff0-17c420513c8e` v1 on project `Step 14 RepoC only`. Run `3766ea20-bc94-410f-8fa8-0a818e91e2fd` completed at cursor 3. Original message `Keep this original prompt once.` appeared once. Three generated prompts ran as distinct `workflow.prompt` turns with model `grok-4.7` and mode `agent`. Assistant replies were `STEP19_TOKEN_ALPHA`, `STEP19_TOKEN_ALPHA STEP19_TOKEN_BETA`, and `STEP19_TOKEN_GAMMA STEP19_TOKEN_ALPHA`. All three turns share native session `cf52a7a4-c2ac-4bed-a9b6-7a2287c9e29e`. RepoC Git receipt was `no-op` success. Usage was recorded; `billedAmount` was null. |
| Browser start and follow-up | PASS | Session `Step 19 browser start` (`d90f51f7-7b92-49e5-be55-4b5db484f949`) started the same published workflow from the composer. Original `Browser start original prompt once.` appeared once. Generated prompts appeared as distinct ordered messages with Model and Mode. A later native follow-up `Queued behind active workflow.` stayed queued while the run was active. After cancel, later workflow prompts stayed unsent and the held follow-up was released. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |
| Scope and credentials | PASS | Both live sessions stayed on project RepoC. Native session ids stayed bound for the run. No Auto Plan definition was seeded. |
| Delegation | PASS | Launch still uses `--no-leader`. No separate disable-subagent flag is exposed. Agentator does not spawn workflow subagents and does not claim control the provider does not expose. |

### Commands

- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `pnpm --filter @agentator/worker test` — PASS, 50 tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 50. PHP Foundation/WorkflowRun/WorkflowDispatch and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Live Grok 3-prompt run against PHP `8200` and the ACP worker on `/Users/cippo/agentator-step14-fixtures/workspace`
- Browser checks on `http://localhost:5190`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 31 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Run-control UI polish and pause/resume/cancel product acceptance remain Step 20.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Crash-safe dispatch reconciliation is Step 24. Product uploads remain Step 30. `GET /api/v1/worker/attachments/:id` fail-closes 404. More than one required attachment fails `attachment_unsupported` because native transport currently attaches one file ref.
- No separate disable-subagent flag exists; only `--no-leader` is launched.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks

### Next

Wait for the owner. Do not start Step 20 until the owner accepts this receipt.

## Step 19 control pass — Serial prompt materialization and real agent dispatch

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope: closed remaining in-scope dispatch, FIFO, transcript, and cleanup gaps. Step 20 was not started.

The first pass already had a real 3-prompt Grok run. This pass found that known serial prompts were not persisted up front, and a manual follow-up could take a transcript sequence between generated prompts. Those gaps are closed. Generated messages now also show block identity. Timeout and retry settings are stored on the materialized job. Dispatch tests clean up their temporary definitions.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Known serial prompts | PASS | Start persists one queued `workflow_block_runs` row per known top-level prompt. Only the current prompt is materialized as a claimable command. Repeated ticks do not create a second command. |
| Reserved FIFO sequences | PASS | Workflow prompts and assistant replies consume the reserved segment. A manual message during an active run receives a later sequence and stays unclaimable until the run ends. |
| Transcript labels | PASS | Session `d90f51f7-7b92-49e5-be55-4b5db484f949` shows the original `Browser start original prompt once.` once. Generated prompts appear as `workflow prompt · block p1/p2/p3` with Model `grok-4.7` and Mode `agent`. |
| Assertions and retry | PASS | Empty acceptance and invalid JSON stay blocked. Unset retry policy stays at zero attempts. Uncertain and failed turns are not retried automatically. |
| Duplicate dispatch | PASS | Duplicate worker events do not advance twice. A finished journal receipt stays bound to the original command. |
| Composer cleanup | PASS | Dispatch tests delete temporary `WFDISP` definitions. The Mode list no longer shows leftover test workflows. Selects kept `appearance: none`, `padding-right: 40px`, and the inset chevron. |
| Real 3-prompt Grok run | PASS | First-pass live evidence remains: session `e767ca79-eb59-4180-aff9-95f6998abbba`, run `3766ea20-bc94-410f-8fa8-0a818e91e2fd`, same native session `cf52a7a4-c2ac-4bed-a9b6-7a2287c9e29e`. This control pass did not start another live Grok run. |

### Commands

- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `php apps/server/tests/WorkflowRunTest.php` — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 51. PHP Foundation/WorkflowRun/WorkflowDispatch and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/conversation/d90f51f7-7b92-49e5-be55-4b5db484f949`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Run-control UI polish and pause/resume/cancel product acceptance remain Step 20.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Crash-safe dispatch reconciliation is Step 24. Product uploads remain Step 30. `GET /api/v1/worker/attachments/:id` fail-closes 404. More than one required attachment fails `attachment_unsupported` because native transport currently attaches one file ref.
- Prompt `timeoutMs` is stored on the job. Native waits remain indefinite, so this step does not cancel a waiting turn when a timeout elapses.
- No separate disable-subagent flag exists; only `--no-leader` is launched.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks
- A second live 3-prompt Grok run after the control-pass repairs

### Next

Wait for the owner. Do not start Step 20 until the owner accepts this receipt.

## Steps 16–19 control pass — Editor, validation, interpreter, and serial dispatch

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope: combined control pass over Steps 16, 17, 18, and 19. Closed remaining in-scope ownership, editor, fixture, test, attachment-scope, and documentation gaps. Step 20 was not started.

PASS here means the Step 16–19 exit gates remain met with recorded limitations. Later steps legitimately enabled Start for executable published workflows. That is not a Step 16/17 regression.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Step 16 editor and composer | PASS | Workflows list still has no Auto Plan seed. The Step 19 editor showed three prompt blocks, draft summary `3 blocks, 0 inputs. Ready to publish.`, and version history. Opening version 1 rendered a disabled read-only block view. Composer selection stayed `native:agent` versus `workflow:<id>:<version>`. After a prompt was typed, **Start workflow** was enabled. This pass did not click Start. |
| Step 17 validation and publication | PASS | Shared fixtures now include `invalid-impossible-branch.json`. PHP and TypeScript both reject it with `impossible_branch`. Dry-run HTTP checks confirmed turns, commands, and `workflow_runs` counts stayed unchanged. |
| Step 18 interpreter and run control | PASS | Unpublished definitions cannot start. HTTP pause, resume, answer, and cancel succeeded. HTTP conflicting Idempotency-Key on workflow start returned 409. GET and pause of a run from another workspace returned 404. Restart GET still returned the same cursor and status. |
| Step 19 serial dispatch | PASS | Malformed braces and templates longer than 16000 bytes are rejected. Inherit mode on the second prompt used the run default. After a mid-turn question was answered and the first turn succeeded, the second prompt became claimable. Generated messages stored resolved attachment refs. Worker attachment checks reject a `rootId` outside the session scope. |
| Prior live 3-prompt Grok run | PASS | First-pass live evidence remains: session `e767ca79-eb59-4180-aff9-95f6998abbba`, run `3766ea20-bc94-410f-8fa8-0a818e91e2fd`, same native session `cf52a7a4-c2ac-4bed-a9b6-7a2287c9e29e`. Browser session `d90f51f7-7b92-49e5-be55-4b5db484f949` still showed the original prompt once, labeled workflow prompts, and the cancelled later prompt. This control pass did not start another live Grok run. |
| Selects and font | PASS | Desktop and a 390×844 viewport kept `appearance: none`, `padding-right: 40px`, `padding-left: 12px`, and the inset chevron. The UI font remained the required sans-serif stack. Physical iPhone was not used. |

### Commands

- `php apps/server/tests/WorkflowTest.php` — PASS
- `php apps/server/tests/WorkflowRunTest.php` — PASS
- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 17, worker 51. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/05a0db5e-c2e6-48ee-9ff0-17c420513c8e`, `http://localhost:5190/conversation/d90f51f7-7b92-49e5-be55-4b5db484f949`, and `http://localhost:5190/conversation/5de0ead3-73be-4d49-856a-373130fbe40a`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 34 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Run-control UI polish and pause/resume/cancel product acceptance remain Step 20.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Crash-safe dispatch reconciliation is Step 24. Product uploads remain Step 30. `GET /api/v1/worker/attachments/:id` fail-closes 404. More than one required attachment fails `attachment_unsupported` because native transport currently attaches one file ref.
- Prompt `timeoutMs` is stored on the job. Native waits remain indefinite, so this step does not cancel a waiting turn when a timeout elapses.
- No separate disable-subagent flag exists; only `--no-leader` is launched.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Optional `assert`, `stop`, `sequence`, and `repeat` blocks were not added.
- Speed and effort overrides stay hidden because the installed runtime does not expose them.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: Web Push is Step 29; worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks
- A second live 3-prompt Grok run after the combined control-pass repairs

### Next

Wait for the owner. Do not start Step 20 until the owner accepts this receipt.

## Step 20 — Workflow run control, progress and sequence acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: durable run progress, pause at a safe turn boundary, resume, cancel of unsent jobs, distinct native cancel, application approvals in Conversation and Inbox, pinned-version isolation, and live serial sequence acceptance.  
Out of scope and not started: Step 21 `discover_files`, nested loops/conditions, nested builder UI, crash recovery, Web Push delivery, Auto Plan seeding.

PASS here means the Step 20 exit gate was met with recorded limitations. A11 and A16 are partial evidence only. Full A11–A17 re-verification remains Step 26.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Run progress UI | PASS | Conversation run detail showed current block, completed/waiting/known prompt counts, future known prompts, mode/model, errors, elapsed time, and queued manual follow-up. Unknown totals stayed labeled unknown. No invented percentage was shown. Iteration stayed `unknown` because these serial runs had no loop frame. |
| Browser close during a native run (A11 partial) | PASS | Session `d76783c6-099d-435a-958c-cb686790634d` started run `1735df56-b4e7-4684-9a00-f6f89f8f5653`. The browser left the conversation while the first native turn was running. The run continued without a browser and completed. Reopening showed `STEP20_A`, `STEP20_B`, and `STEP20_C`, the original prompt once, and three succeeded generated prompts. |
| Pause and resume | PASS | Session `95463127-811b-4cbc-ad5d-aa43e5f21b87` started run `72a13864-69c3-41fc-b611-792caf0deb2b`. Pause was requested while the first native turn was in flight. After `STEP20_A` succeeded, the run stayed `paused_user`, cursor index 1, and the second prompt was not sent. Resume continued from the durable cursor and finished the remaining pinned prompts. |
| Desktop and mobile reload | PASS | After pause, desktop reload and a 390×844 layout both showed `paused_user`, current block Second, and the same sequence: First succeeded, Second queued, Third queued. Measured `clientWidth` and `visualViewport` were 390. Physical iPhone was not used. |
| Pending native interaction after reload | PASS | A later native plan-mode turn on session `6d547664-a75d-4d93-8748-abc92a36f268` waited on `_x.ai/ask_user_question`. Reload kept `awaiting_answer` and the question card. The waiting turn was then cancelled. |
| Concurrent definition edit (A16 partial) | PASS | While run `72a13864-69c3-41fc-b611-792caf0deb2b` was paused, the definition was edited and published as version 2 with `STEP20_C2`. The in-progress run stayed pinned to version 1. After resume it dispatched the original `STEP20_C` prompt and replied `STEP20_C`. |
| New invocation uses the published version | PASS | After publish, the composer offered `workflow:74b5cd14-52c6-4dec-beed-68c507c3e56b:2`. Session `6d547664-a75d-4d93-8748-abc92a36f268` started run `f82e64d2-a30b-4c6e-9b6e-246066dea201` pinned to version 2. |
| Cancel and no next turn | PASS | Cancel of the version 2 run marked the active first prompt cancelled. Later prompts stayed cancelled and were never dispatched. Cancel did not roll back repository state. RepoC receipts on the completed runs remained no-op. |
| Application approval in Conversation and Inbox | PASS | Starting `Step 18 approval` created run `281064f2-877c-475d-8306-8bf963777a31` at `waiting_interaction`. Conversation showed the Application approval card. Inbox listed `Application approval waiting` and linked to the parent session. Opening the conversation did not approve. The waiting run was then cancelled. |
| Queue and copy | PASS | Queue rows distinguished generated workflow prompts from a later manual plan-mode prompt. Visible messages kept Copy prompt and Copy result. Run history on the editor listed the pinned runs without rewriting historical versions. |
| Real provider | PASS | Live Grok Build ACP turns ran on RepoC with inexpensive exact-reply prompts. Browser close, pause/resume, pinned-version isolation, and cancel used those native turns. Dollar billed amount remained unknown. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowRunTest.php` — PASS, including the later inbox cancelled-reason copy fix
- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `php apps/server/tests/WorkflowTest.php` — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 18, worker 51. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/74b5cd14-52c6-4dec-beed-68c507c3e56b`, `http://localhost:5190/conversation/d76783c6-099d-435a-958c-cb686790634d`, `http://localhost:5190/conversation/95463127-811b-4cbc-ad5d-aa43e5f21b87`, `http://localhost:5190/conversation/6d547664-a75d-4d93-8748-abc92a36f268`, and `http://localhost:5190/inbox`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 35 against `/Users/cippo/agentator-step14-fixtures/workspace`. After the later `WorkflowRunTest` rerun, the live worker heartbeat restored it as primary.

### Limitations

- A11 is partial: this step closed the browser tab/conversation during a native run and reopened later. Phone lock, logout, auth expiry, and a second physical client remain Step 26.
- A16 is partial: concurrent publish left the paused run pinned. Full A11–A17 regression remains Step 26.
- Optional pause-and-insert was not implemented.
- A live queued manual follow-up during an active Step 20 run was not sent. PHP tests still cover follow-up reservation behind the reserved workflow segment.
- Forced interpreter failure stopping later prompts remains covered by PHP tests. The live sequence used cancel.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Crash-safe dispatch reconciliation is Step 24. Product uploads remain Step 30.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Web Push delivery remains Step 29. Inbox records were persisted.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Optional pause-and-insert

### Next

Wait for the owner. Do not start Step 21 until the owner accepts this receipt.

## Step 20 control pass — Workflow run control, progress and sequence acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 20 control gaps. Cancel unsent now leaves an in-flight native turn running, keeps the waiting cursor until that turn is terminal, records the later outcome, and does not send the next prompt. Cancel active requests native cancel and waits for that outcome. Queue lists generated waiting blocks. Pause/resume/cancel Idempotency-Key replay and stale revision conflicts are covered. Archive does not orphan a historical run. Live follow-up queued behind the reserved segment. Live JSON assertion failure stopped later prompts.  
Out of scope and not started: Step 21 `discover_files`, nested loops/conditions, nested builder UI, crash recovery, Web Push delivery, Auto Plan seeding.

PASS here means the Step 20 exit gate was re-checked after the control-pass repairs, with recorded limitations. A11 and A16 remain partial evidence only. Full A11–A17 re-verification remains Step 26.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Cancel unsent while a turn is in flight | PASS | PHP tests claim the first prompt, cancel unsent, leave the turn running, then record success without sending the next prompt. Live session `f70dc3a1-adc3-49de-b6d3-7191ce9c4393` cancelled run `14eab84e-7daf-4526-9b41-8c1f03cd6fa0` while the first native turn was running. The turn finished with `STEP20_A`. Second and Third stayed cancelled and were never dispatched. RepoC receipt remained no-op. |
| Cancel active waits for native outcome | PASS | PHP tests request a native cancel, leave the in-flight turn non-terminal, then record the cancelled outcome. No next prompt is sent. |
| Idempotency and stale revision | PASS | HTTP pause, resume, and cancel replay the same Idempotency-Key. Pause key reuse with a different body returns 409. Stale `expectedRevision` on resume and cancel returns 409. |
| Archive does not orphan history | PASS | After a run starts, archiving the definition still returns the pinned run and block list. The temporary definition was restored for later tests. Live failure workflow `be2bda6f-328e-49b4-9a2b-4d7d4dfcf46a` was archived after the run; GET of run `d5e8e2a9-7f2d-43b0-9ace-cc0ea39a90b4` still returned the failed pinned version. |
| Queued manual follow-up | PASS | Session `00ba0b6a-657c-4202-92c9-443d040ab0b5` started run `627a651e-e553-4202-93b1-9d03cb132862`. A manual follow-up sent during the first native turn stayed queued behind the reserved workflow segment, then ran after the three pinned prompts and replied `STEP20_FOLLOW`. |
| Live failure stops later prompts | PASS | Workflow `Step 20 live JSON failure` asked for plain text while requiring JSON. The first native reply was `STEP20_PLAIN`. The run failed with `unmet_assertion`. The later prompt was cancelled and `STEP20_AFTER` was never sent. Desktop reload and a 390×844 reload both showed `State: failed` and the failed/cancelled sequence. Measured `clientWidth` and `visualViewport` were 390. |
| Queue generated waiting blocks | PASS | During the live serial run, Queue showed the active generated prompt plus later generated waiting blocks, distinct from the queued manual follow-up. |
| Worker start after accumulated receipts | PASS | Startup reconcile now batches completed journal receipts under the JSON body cap. Live proof ran on epoch 37. After the shared-database suite the fixture worker restarted at epoch 38 against `/Users/cippo/agentator-step14-fixtures/workspace`. |
| Failed run leaves the session failed | PASS | After a failed workflow, held-turn release no longer refreshes the session back to idle. PHP dispatch tests cover this. The live failure conversation showed `State: failed` after reload. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowRunTest.php` — PASS, including cancel-unsent, cancel-active, idempotency replay, and archive history
- `php apps/server/tests/WorkflowDispatchTest.php` — PASS, including held-manual release after the cancelled in-flight turn ends and failed-session state
- `pnpm --filter @agentator/web test` — PASS, 18 tests
- `pnpm --filter @agentator/worker test` — PASS, 52 tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 16, web 18, worker 52. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/conversation/00ba0b6a-657c-4202-92c9-443d040ab0b5`, `http://localhost:5190/conversation/f70dc3a1-adc3-49de-b6d3-7191ce9c4393`, and `http://localhost:5190/conversation/43218493-15c9-4f62-9275-95f8062016ca`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 38.

### Limitations

- A11 is partial: this control pass rechecked reload after failure. Phone lock, logout, auth expiry, and a second physical client remain Step 26.
- A16 is partial: the first-pass concurrent publish evidence still stands. Full A11–A17 regression remains Step 26.
- Optional pause-and-insert was not implemented.
- The historical cancel-unsent run still stores `succeededTurns: 0` because that count was written before the control-pass increment. New completions of an in-flight cancelled run increment the count. The sequence still showed First succeeded.
- `discover_files` execution is Step 21. Full expression/loop/condition runtime is Step 22. Nested loop UI is Step 23.
- Crash-safe dispatch reconciliation is Step 24. Product uploads remain Step 30.
- Quota and worker-offline pause classes exist as status values and are not fully handled in this step.
- Web Push delivery remains Step 29. Inbox records were persisted.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 21–23)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Optional pause-and-insert

### Next

Wait for the owner. Do not start Step 21 until the owner accepts this receipt.

## Step 21 — Dynamic file discovery and resolved attachment references

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: worker `discover_files` with approved-root globbing, natural numeric sort, frozen structured refs, native attachment of those refs, fail-visible missing/stale/changed files, expected-artifact checks, and basic discover block UI.  
Out of scope and not started: Step 22 nested `for_each`, every-N predicates, and full expression/policy UI; Step 23 nested builder acceptance; Step 24 crash recovery; Auto Plan seeding.

PASS here means the Step 21 exit gate was met with recorded limitations. Discovery is a worker filesystem operation. No LLM was used to find or count files.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Natural numeric order | PASS | Worker tests sort `01-auth.plan.md`, `02-api.plan.md`, then `10-ui.plan.md`. Lexicographic order would put `10` before `02`; that trap is covered. Live RepoC discovery returned the same three paths in that order. |
| Duplicate, empty, and non-contiguous indexes | PASS | Worker tests reject duplicate indexes, empty lists when `minItems >= 1`, and non-contiguous sequences when contiguity is required. Live run `7be4ef8a-eec1-4f4e-8928-61ea005104f1` failed visibly with `noncontiguous_index` because `01`, `02`, and `10` are not contiguous. |
| Master exclusion and run directory | PASS | Worker tests exclude `master.plan.md` and older plans outside the run directory. Live discovery of `plans/step21-run/steps/*.plan.md` omitted `RepoC/plans/step21-run/master.plan.md` and `RepoC/plans/old/steps/01-stale.plan.md`. |
| Traversal, wrong root, and symlink escape | PASS | Worker tests reject `..` traversal, an unknown root, and a symlink that points outside the approved root. |
| Frozen structured refs | PASS | PHP discover tests persist `rootId`, `relativePath`, `basename`, `contentHash`, `size`, and `numericIndex` on the `saveAs` variable and block run. Replay of the same discovery event keeps the same frozen membership. Discovery does not increment the agent turn count. |
| Missing, stale, or changed files | PASS | Worker tests mutate a discovered file and reject attach with `attachment_mismatch`. Deleting a discovered file fails attach. No silent substitute is used. Default policy is fail visibly. |
| Native attachment and expected artifacts | PASS | PHP tests attach the frozen discovered ref after discovery. Worker tests copy a plan into an approved `.plan.md` directory and verify expected artifacts. Live session `4a677ae4-2ca8-40ec-a655-40e8bc6cb13b` ran workflow `Step 21 live attach` `07d57b4e-4a4e-47b1-94eb-2784dbe30cac` v1. Native turn wrote `RepoC/plans/step21-live/01-live.plan.md`, expected-artifact check recorded hash `sha256:49887f22179458dbab76816ffd03d96aebb689f12149296f89c14d51b86b238d` and size `48`, discovery froze that one file, and the later native prompt attached `nativeFileRef` `RepoC/plans/step21-live/01-live.plan.md`. The agent replied exactly `01-live.plan.md`. Run `c24f0a20-4cbe-4612-83a7-f1fd478ee355` completed. |
| Discover block UI | PASS | Builder authored `Step 21 discover` with root, glob, sort, saveAs, min/max, contiguity, run directory, and master basename. After publish, the run view showed `Discovered files: 3` and the three relative paths. The live attach run showed `Discovered files: 1` and `RepoC/plans/step21-live/01-live.plan.md`. No code browser was added. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowDiscoverTest.php` — PASS, including freeze, replay, attach, and empty-list failure
- `php apps/server/tests/WorkflowRunTest.php` — PASS
- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `pnpm --filter @agentator/contracts test` — PASS, 17 tests, including unbounded glob rejection
- `pnpm --filter @agentator/web test` — PASS, 18 tests
- `pnpm --filter @agentator/worker test` — PASS, 58 tests, including 6 discover tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 58. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch/WorkflowDiscover and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/2931685e-8c3e-4dd0-9747-7b5735c3382a`, `http://localhost:5190/conversation/c83c0cbd-8bba-4c04-8203-dec443a06a69`, and `http://localhost:5190/conversation/4a677ae4-2ca8-40ec-a655-40e8bc6cb13b`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 40 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Full re-read/ask policy UI remains Step 22. This step fails visibly on missing, stale, or changed files and does not silently substitute another file.
- Nested `for_each` over the discovered array is Step 22. Full nested builder UI is Step 23.
- The live attach turn wrote the plan directly into the approved run directory, so the controlled copy path was not needed on that run. Worker tests cover copy into an approved `.plan.md` directory and record source and destination hashes.
- The first live attach attempt failed with `dirty_baseline` because RepoC already contained untracked `plans/` and `.grok/` files. The owner approved that baseline, then the second run completed. Existing files were not stashed, reset, or cleaned.
- Native transport still attaches one file. More than one required attachment fails `attachment_unsupported`.
- Product uploads remain Step 30. `GET /api/v1/worker/attachments/:id` still fail-closes.
- Crash-safe dispatch reconciliation is Step 24. Web Push delivery remains Step 29.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: worker restart still loses the live ACP callback; crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 22–23)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Long multi-subplan paid workflow

### Next

Wait for the owner. Do not start Step 22 until the owner accepts this receipt.

## Step 21 control pass — discovery and attachment repairs

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: Step 21 control-pass audit and in-scope repairs for format, ownership, secret exclusion, unreadable or oversized matches, fail/ask on missing or changed attachments, expected-artifact copy into the approved plan directory, and run-view hash/size display.  
Out of scope and not started: Step 22 nested `for_each`, every-N predicates, and full re-read policy UI; Step 23 nested builder acceptance; Step 24 crash recovery; Auto Plan seeding.

The first-pass Step 21 receipt already met the exit gate. This control pass closed remaining MUST gaps that were only partly covered.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Format, ownership, and secret exclusion | PASS | Discovery now rejects unsupported formats, empty or unreadable matches, and files over 262144 bytes. Secret-like names such as `secrets.plan.md` stay excluded. Attachment dispatch rechecks format, ownership, size, hash, and scope. Worker tests cover secret exclusion, unsupported format, oversized files, and missing attach. |
| Fail or ask without substitution | PASS | Default remains fail visibly. A prompt can set `attachmentChangePolicy` to `ask`. PHP discover tests fail a later prompt with `attachment_mismatch`, the run waits with `pendingAttachmentAsk`, and the owner fail decision ends the run. No other file is substituted. |
| Unknown root and builder errors | PASS | PHP start of root `missingRoot` fails `unknown_root`. Browser authoring of glob `*`, an empty glob, and root `../escape` showed inline errors and blocked publish. |
| Run-view path, size, and hash | PASS | Conversation `c83c0cbd-8bba-4c04-8203-dec443a06a69` showed `Discovered files: 3` with `01`, `02`, then `10`, each with byte size and a short hash. Live attach conversation `4a677ae4-2ca8-40ec-a655-40e8bc6cb13b` still showed `RepoC/plans/step21-live/01-live.plan.md · 48 bytes` and the later prompt attachment. The agent reply remained exactly `01-live.plan.md`. |
| Plan copy when the provider wrote elsewhere | PASS | After a successful turn, an expected artifact outside `planDirectory` is copied into that approved directory and source/destination hashes are recorded. Worker tests still cover the existing plan-copy path. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowDiscoverTest.php` — PASS, including unknown root and ask-policy wait
- `pnpm --filter @agentator/contracts test` — PASS, 17 tests
- `pnpm --filter @agentator/web test` — PASS, 18 tests
- `pnpm --filter @agentator/worker test` — PASS, 59 tests, including 7 discover tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 59. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch/WorkflowDiscover and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/2931685e-8c3e-4dd0-9747-7b5735c3382a`, `http://localhost:5190/workflows/07d57b4e-4a4e-47b1-94eb-2784dbe30cac`, `http://localhost:5190/conversation/c83c0cbd-8bba-4c04-8203-dec443a06a69`, and `http://localhost:5190/conversation/4a677ae4-2ca8-40ec-a655-40e8bc6cb13b`. Desktop and a 390px viewport both showed the new attachment-policy select with the inset chevron.

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted at epoch 41 against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Full re-read policy UI remains Step 22. Ask waits for an owner fail decision and does not re-read or substitute another file.
- Nested `for_each` over the discovered array is Step 22. Full nested builder UI is Step 23.
- Rediscovery is not offered. The frozen list is reused unless the definition contains another `discover_files` block.
- An unknown root ident such as `missingRoot` is valid at authoring time and fails at start with `unknown_root`.
- Expected-artifact absence fails the run and leaves later prompts unsent.
- Native transport still attaches one file. More than one required attachment fails `attachment_unsupported`.
- Product uploads remain Step 30.
- After the control-pass worker restart, the completed Step 21 sessions showed session state `failed` while their workflow runs stayed `completed`. Worker restart still loses the live ACP callback.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: crash recovery is Steps 24–25; dollar billed amount is unknown.

### Tests not run

- Nested loop runtime and nested run UI (Steps 22–23)
- A new paid live attach after the control-pass repairs; the earlier live attach evidence remains the provider proof
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Long multi-subplan paid workflow

### Next

Wait for the owner. Do not start Step 22 until the owner accepts this control-pass receipt.

## Step 22 — Variables, expressions, loops and conditions

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: schema-validated expression AST, bounded variables and interpolation, nested `for_each`/`if` execution, snapshot arrays, 1-based indexes, every-N after successful blocks, persisted branch decisions, loop-exit exports, current-item and last-N attachments, reread policy, and item/turn/depth caps.  
Out of scope and not started: Step 23 nested builder UI and N=10 UI acceptance; Step 24 crash recovery; Step 25 overnight wait/retry; Auto Plan seeding.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Expression AST without eval | PASS | `WorkflowExpressionTest.php` covers comparisons, boolean operators, modulo, arithmetic, `length`, `slice`, `lastN`, and presence. Unknown variables, invalid types, modulo zero, and slice/`lastN` bounds fail explicitly. Substituted user text containing `{{userPrompt}}` is not interpolated again. |
| Nested frames, snapshots, 1-based indexes, persisted branches, loop-exit vars | PASS | Nested loops ran 4 inner prompts. `exportVars` copied `innerNote` to parent frames `root.outer.1` and `root.outer.2`. A later mutation of `subplans` did not change the in-flight snapshot. Skipped then-branch prompts were recorded and not sent. |
| Every-N after successful blocks | PASS | N=1 did not fire every-4. N=4 fired after item 4. N=5 fired after item 4 only. N=10 fired after items 4 and 8. Three prompts per item produced 3, 12, 15, and 30 loop turns. Runtime modulo zero failed `division_by_zero`. |
| Caps pause rather than skip | PASS | Item cap, turn cap, and depth cap paused with `cap_items`, `cap_turns`, and `cap_depth`. No later prompt was dispatched. Discovery commands do not consume the generated-turn cap. |
| Dynamic child prompts and serial replay | PASS | Child prompts used stable traversal keys. Repeated ticks and cursor replay did not duplicate jobs or block runs. Non-prompt blocks left `succeededTurns` at 0. Pure assignment and condition runs created no provider command. |
| Attachments and reread | PASS | Current-item and last-N attachments resolved frozen discovered refs. Worker tests allow a same-path reread after a hash change. Browser editor showed the reread option with the inset chevron on desktop and a 390px viewport. |
| Composer start for nested programs | PASS | Temporary workflow `Step 22 nested check` published version 1. Conversation `d90f51f7-7b92-49e5-be55-4b5db484f949` enabled **Start workflow** for that nested program. The run was not started. The temporary definition was archived afterward. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowExpressionTest.php` — PASS, 21 checks
- `php apps/server/tests/WorkflowLoopTest.php` — PASS, including N=0,1,4,5,10, nested loops, skipped branches, unknown vars, invalid types, modulo zero, item/turn/depth caps, snapshot, replay, and attachments
- `pnpm --filter @agentator/web test` — PASS, 18 tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 59. PHP Foundation/Workflow/WorkflowRun/WorkflowDispatch/WorkflowDiscover/WorkflowExpression/WorkflowLoop and e2e smoke/auth/worker/turns/secret-scan succeeded.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/402e1744-a57d-458d-859c-38d76d3fbfc2` and `http://localhost:5190/conversation/d90f51f7-7b92-49e5-be55-4b5db484f949`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace`.

### Limitations

- Nested builder chrome and N=10 UI acceptance remain Step 23.
- Native transport still attaches one file. A last-N list of more than one ref fails `attachment_unsupported`.
- Crash journal and fence recovery remain Step 24. Worker restart still loses the live ACP callback.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: dollar billed amount is unknown.

### Tests not run

- N=10 UI acceptance and nested builder completion (Step 23)
- A paid live nested-loop Grok run; interpreter tests used the fixture adapter
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Long multi-subplan paid workflow

### Next

Wait for the owner. Do not start Step 23 until the owner accepts this receipt.

## Step 22 control pass — Variables, expressions, loops and conditions

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 22 MUST gaps after the first-pass receipt. Unknown variables, invalid types, modulo zero, and failed materialization now pause visibly. Resume can apply an authorized cap adjustment. Interpreter tests count the documentation fixture programs. Last-four slice attachments resolve inside a loop and pause when native transport cannot attach more than one file. Nested every-4 decisions, approval and discovery inside loops, transition-cap pause, and current-iteration progress are recorded.  
Out of scope and not started: Step 23 nested builder UI and N=10 UI acceptance; Step 24 crash recovery; Step 25 overnight wait/retry; Auto Plan seeding.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Pause on unknown variable, invalid type, modulo zero, and failed materialization | PASS | Loop tests pause with `unknown_variable`, `invalid_expression`, and `division_by_zero` and dispatch no prompt. Dispatch tests pause an unresolved path and an unapproved model override before a dispatchable command exists. Unknown discovery root pauses with `unknown_root`. |
| Authorized cap adjustment | PASS | Resume without a raise re-hits `cap_items`. Resume with `maxLoopItems` 2 continues the paused loop to completion. `maxGeneratedTurns` 0 is rejected as `invalid_cap`. |
| Documentation fixture counts | PASS | The 10-item, three-prompt loop with planning, every-4 at 4 and 8, and three finals counted the expected fixture totals. Adding a commit after each batch review counted the extra prompts. The runtime source does not hardcode those totals. |
| Every-N timing and nested decisions | PASS | N=4 still fires after items 4 and 8. An every-4 check placed before the successful blocks of an item does not fire at 4. The every-4 `if` decision persists on frame `root.loop1.4`. |
| Attachments, approval, discovery, and transition cap | PASS | Current-item and last-N of 1 still resolve frozen refs. A last-four `slice` inside the loop resolves four refs and pauses `attachment_unsupported` without dispatching a partial prompt. Approval and discovery inside a loop wait or run when reached and do not increment the agent turn count. Transition cap pauses with `cap_transitions`. |
| Progress, null templates, and reread revision | PASS | Run progress reports the current 1-based loop iteration. Null interpolates as `null`. Worker reread records the same path and refreshed hash/size. |
| Browser nested start and selects | PASS | Conversation `d90f51f7-7b92-49e5-be55-4b5db484f949` listed `Step 22 nested check` and enabled **Start workflow**. The run was not started. Editor selects kept appearance none, 40px right padding, and chevron inset on desktop and a 390px viewport. The temporary definition was archived afterward. |

### Commands

- `php -l` on the changed PHP files — PASS
- `php apps/server/tests/WorkflowExpressionTest.php` — PASS, including null interpolation and a four-item slice
- `php apps/server/tests/WorkflowLoopTest.php` — PASS, including N=0,1,4,5,10, fixture counts, pause-on-error, cap adjustment, slice-of-four, approval/discovery in loops, and transition cap
- `php apps/server/tests/WorkflowDispatchTest.php` — PASS
- `php apps/server/tests/WorkflowRunTest.php` — PASS
- `php apps/server/tests/WorkflowDiscoverTest.php` — PASS
- `php apps/server/bin/test.php` — PASS
- `pnpm --filter @agentator/worker test` — PASS, 59 tests
- `pnpm --filter @agentator/web test` — PASS, 18 tests
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/402e1744-a57d-458d-859c-38d76d3fbfc2` and `http://localhost:5190/conversation/d90f51f7-7b92-49e5-be55-4b5db484f949`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace` at epoch 44.

### Limitations

- Nested builder chrome and N=10 UI acceptance remain Step 23.
- Native transport still attaches one file. A last-N list of more than one ref pauses `attachment_unsupported`. Multiple ACP `resource_link` attachments remain unproven.
- Crash journal and fence recovery remain Step 24. Worker restart still loses the live ACP callback.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: dollar billed amount is unknown.

### Tests not run

- N=10 UI acceptance and nested builder completion (Step 23)
- A paid live nested-loop Grok run; interpreter tests used the fixture adapter
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Long multi-subplan paid workflow

### Next

Wait for the owner. Do not start Step 23 until the owner accepts this control-pass receipt.

## Step 23 — Nested workflow UI and dynamic-loop end-to-end acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: nested builder forms for discovery, assignment, every-N, nested loops, item variables, and dynamic attachments; unknown-count preview; UI-created analogue workflows; fixture N=10 counts of 30 loop turns, reviews at 4 and 8, and totals 38 and 40; a small real Grok loop with generated plan refs; visible queue states; frozen versions; A15 zero items and changed-plan pause; empty fresh install.  
Out of scope and not started: Step 24 crash journal and lease reconciliation; Step 25 overnight wait/retry; Auto Plan seeding; an exhaustive paid 38-turn native workflow.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| A13 custom workflow via UI, no preseeded Auto Plan | PASS | Workflows were created, edited, published, and duplicated through the form. Composer values stayed distinct (`native:agent` versus `workflow:<id>:<version>`). Live DB `Auto Plan` count is 0. A throwaway migrated database `agentator_step23_empty` had schema 15, 0 workflow definitions, 0 versions, 0 projects, and 0 sessions. The throwaway database was dropped afterward. |
| Nested builder controls and unknown preview | PASS | The editor exposes discover root/glob/sort/saveAs/min/max, assignment, every-N, nested `for_each`, item variables, `lastN`/`slice`, and the variable picker including `relativePath`. Dry-run on `Step 23 nested check` labeled the loop length unknown and totals as estimates. Numeric `lastN` counts are stored as numbers. |
| UI-only analogue workflow | PASS | `Step 23 nested check` (`686a1711-014d-4b66-b3c6-8a391ba618ba`) was configured in the UI with numbered test subplans, 3 prompts per item, and every-4 review. `Step 23 nested check copy` adds a commit after each batch review. Neither definition is a production seed. |
| A14 fixture N=10 counts | PASS | Owner-workspace run `a8b623a0-1741-4937-b4e4-6383aec89054` completed with 30 loop prompts (`pImpl`/`pRev`/`pCommit` 10 each), batch reviews succeeded at frames `root.loop1.4` and `root.loop1.8`, and 38 succeeded turns. Copy run `b2f51de5-cdaa-405d-8e85-696bf222ec47` completed with the same 30 loop turns, reviews at 4 and 8, and 40 succeeded turns. Discovery and conditions added zero agent turns. Conversation `6c443ace-0d7d-4b13-a6f3-bde3a6034e6d` paginated the sequence as page 1 of 3 and showed 1-based iteration labels. |
| Frozen version during edit | PASS | The N=10 run stayed pinned to version 1 while `Step 23 nested check` moved to published version 2. Duplicate created a new definition id. Run history lists status, pinned version, and Open conversation. |
| Small real Grok loop | PASS | Session `74bd8526-52bd-4c20-92da-b69cbd95b3f0` run `ca5cbc48-be7f-4e6e-ac65-0fec829a3c68` used native session `efb54bd0-dc0c-4a56-937b-4cd551576983`. Grok wrote `plans/steps/01-live.plan.md` and `02-live.plan.md`. Discovery froze both refs. Loop iteration 1 attached `01-live.plan.md` and Grok replied `01-live.plan.md`. Iteration 2 attached `02-live.plan.md` and Grok replied `02-live.plan.md`. Three succeeded turns. The exhaustive paid 38-turn native run was not run. |
| A15 nested loops, zero items, changed plan | PASS | The N=10 UI sequence showed skipped every-4 branches on non-matching iterations. Zero-items run `a11febe0-e386-4019-8add-fce7c6df5142` failed visibly with `empty_discovery`, 0 succeeded turns, and no loop prompts. Changed-plan run `17103e1e-e039-4717-9de9-03bd70428105` discovered two frozen hashes, waited on the approval, then paused `waiting_interaction` with `attachment_mismatch` after `02-live.plan.md` changed. The transcript kept the original `02-live.plan.md` attachment and did not substitute `01-live.plan.md`. Session GET now projects `pendingAttachmentAsk`, and Conversation showed **Fail run**. The owner fail decision ended the run. The plan file was restored to the original hash. |
| Desktop and mobile builder | PASS | Desktop and a 390×844 viewport created, edited, published, duplicated, and selected `Step 23 mobile check`. Selects kept `appearance: none`, `padding-right: 40px`, and chevron inset. Physical iPhone was not used. |

### Commands

- `php -l` on the changed PHP files — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 59. PHP suite, smoke, auth e2e, worker e2e, turns e2e, and secret scan passed.
- `pnpm build` — PASS
- Browser checks on Workflows, the nested editor, composer, N=10 conversation, zero-items conversation, and the changed-plan conversation
- Empty-install migrate on throwaway database `agentator_step23_empty`, then drop

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace` at epoch 52. Schema version is 15.

### Limitations

- Native transport still attaches one file. A last-N list of more than one ref pauses `attachment_unsupported`. Multiple ACP `resource_link` attachments remain unproven.
- The small real Grok run used two generated plans and two serial attachments. It is not a 38-turn native proof.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Crash journal and fence recovery remain Step 24. Worker restart still loses the live ACP callback.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: dollar billed amount is unknown.
- Auth e2e rotates local browser sessions.

### Tests not run

- Exhaustive paid 38-turn native Grok workflow (not authorized)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Crash journal, lease fencing, and dispatch reconciliation (Step 24)

### Next

Wait for the owner. Do not start Step 24 until the owner accepts this receipt.

## Step 23 control pass — Nested workflow UI and dynamic-loop end-to-end acceptance

**Result: PASS**

Date: 2026-12-26  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 23 MUST gaps after the first-pass receipt. **Insert before** now uses the selected block type. Conversation keeps the current scroll position while poll reloads messages, unless the owner is already at the bottom. Queue next-page stops at the last page. The variable picker lists discovered loop item fields `relativePath`, `basename`, and `numericIndex`. A16 was re-checked: a new composer selection uses published version 2 while the existing N=10 run stays pinned to version 1.  
Out of scope and not started: Step 24 crash journal and lease reconciliation; Step 25 overnight wait/retry; Auto Plan seeding; an exhaustive paid 38-turn native workflow.

### What was verified

| Check | Result | Evidence |
|---|---|---|
| Insert before uses the selected type | PASS | On `Step 23 nested check`, choosing `approval` in **Insert before type** and clicking **Insert before** inserted `approval · Approval` as the first block. The unsaved insert was discarded by reload. The published definition stayed at revision 5, version 2. |
| Discovered loop item fields | PASS | The nested-check editor picker listed `step.relativePath`, `step.basename`, and `step.numericIndex`. Web tests assert the same fields for a `for_each` over a discover `saveAs`. |
| Stable scroll and queue pagination | PASS | Conversation `6c443ace-0d7d-4b13-a6f3-bde3a6034e6d` stayed at scroll Y 420 across a poll interval. Sequence page 3 of 3 disabled **Next sequence page**. The completed run had an empty queue, so queue last-page disable was verified in source and web tests. |
| A16 new invocation selects the published version | PASS | The same conversation still showed **Pinned version 1**. Composer mode offered `workflow:686a1711-014d-4b66-b3c6-8a391ba618ba:2` and selected that value. **Start workflow** stayed disabled because the session already had a run. |
| Selects on desktop and 390px | PASS | **Insert before type** kept `appearance: none`, `padding-right: 40px`, and chevron inset on desktop and a 390×844 viewport. Physical iPhone was not used. |
| A13 / A14 / A15 first-pass evidence | PASS | First-pass fixture N=10 counts, small real Grok loop, zero-items `empty_discovery`, changed-plan `attachment_mismatch` pause, empty throwaway install, and Auto Plan count 0 remain valid. Live DB schema is `20261226_0015_interaction_command_scope`. Auto Plan count is 0. Owner-created definitions remain. |
| Exhaustive paid 38-turn native run | NOT APPLICABLE | Not authorized. Not run. |

### Commands

- `php -l` on the changed PHP files — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 59. PHP suite, smoke, auth e2e, worker e2e, turns e2e, and secret scan passed.
- `pnpm build` — PASS
- Browser checks on `http://localhost:5190/workflows/686a1711-014d-4b66-b3c6-8a391ba618ba` and `http://localhost:5190/conversation/6c443ace-0d7d-4b13-a6f3-bde3a6034e6d`

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. PHP health returned 200. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace` at epoch 53.

### Limitations

- Native transport still attaches one file. A last-N list of more than one ref pauses `attachment_unsupported`. Multiple ACP `resource_link` attachments remain unproven.
- The small real Grok run used two generated plans and two serial attachments. It is not a 38-turn native proof.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Crash journal and fence recovery remain Step 24. Worker restart still loses the live ACP callback.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: dollar billed amount is unknown.
- Auth e2e rotates local browser sessions.

### Tests not run

- Exhaustive paid 38-turn native Grok workflow (not authorized)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Crash journal, lease fencing, and dispatch reconciliation (Step 24)

### Next

Wait for the owner. Do not start Step 24 until the owner accepts this control-pass receipt.

## Steps 20–23 combined control pass — 2026-12-26

Owner request: verify that every MUST in the Step 20, 21, 22, and 23 plans was implemented, then improve and complete remaining in-scope gaps. Step 24 was not started. No commit was made. Auto Plan was not seeded. Browser tests were not run, by owner request. The unauthorized 38-turn paid native workflow was not run.

### Scope checked

Plans read in full: `20-workflow-run-control-acceptance.plan.md`, `21-file-discovery-and-attachments.plan.md`, `22-variables-loops-and-conditions.plan.md`, `23-nested-workflow-ui-acceptance.plan.md`. Previous Step 20–23 receipts remain the first-pass evidence. This pass re-checked the live code, tests, and remaining MUST gaps.

### Gaps closed in this pass

- Bounded plan preview now returns file contents. `POST /api/v1/workflow-runs/:id/preview` queues a durable `workflow.preview` command. The worker reads the frozen path inside the approved workspace, checks the frozen hash, and returns a preview capped at 24000 bytes. Conversation shows that body. PHP does not glob or read the Mac filesystem. Unknown paths, traversal, symlink, hash mismatch, and oversize files fail visibly.
- Skipped sequence items now include `branch_not_taken`. Conversation prints that reason next to the skipped status.
- Optional pause-and-insert is implemented. `POST /api/v1/workflow-runs/:id/insert` works only while the run is `paused_user` and no turn is in flight. It sends one manual prompt at that safe boundary, writes an audit event, keeps the remaining reserved workflow turns in order, and leaves the run paused.
- A completed workflow session that was left `failed` after a later successful run now returns `idle` on conversation load. Live sessions `4a677ae4-2ca8-40ec-a655-40e8bc6cb13b` and `c83c0cbd-8bba-4c04-8203-dec443a06a69` were reconciled from `failed` to `idle`.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| Step 20 run detail, pause/resume/cancel, approvals, pinned version | PASS | Existing run-control tests still pass, including HTTP pause/resume/cancel replay and 409, pinned v1 after publish, and no next turn after cancel. |
| Step 20 session idle when no queued work remains | PASS | `TurnService::reconcileStoredState` repairs a stale `failed` session after a completed run. PHP test: completed workflow session returns idle when stored state is stale failed. |
| Step 20 skipped blocks and reason | PASS | Loop test: sequence projection includes the skipped branch reason. |
| Step 20 pause-and-insert at a safe boundary | PASS | PHP tests: pause-and-insert keeps the run paused, materializes one immediate manual turn, does not dispatch the next reserved workflow prompt, and HTTP insert stays on the paused run. |
| Step 21 discovery, frozen refs, fail/ask, expected artifacts | PASS | Discover tests still pass, including natural `01/02/10` order, replay idempotency, ask-policy mismatch, and no silent substitution. |
| Step 21 bounded remote plan preview | PASS | Worker test reads preview contents and rejects traversal or hash mismatch. Discover test stores `# two` on the run projection and refuses a path that is not a frozen artifact. Unauthenticated preview POST returns 401. |
| Step 22 nested loops, every-N, caps, N=0/1/4/5/10 | PASS | Loop tests still pass, including 30 loop turns at N=10, every-4 at 4 and 8, skipped branches, and no hardcoded 38/40 runtime counts. |
| Step 23 nested UI, skipped branches, pagination, copy, run navigation | PASS | Source and web tests cover skipped reason, bounded preview loading, pause-and-insert, sequence pagination, and copy prompt/result. Browser click-through was not run. |
| A13 no Auto Plan seed | PASS | Live Auto Plan count is 0. Fresh migrate still inserts zero workflow rows. |
| A14 fixture N=10 counts | PASS | Existing loop tests still record 30 loop turns and reviews at 4 and 8. |
| A15 missing/zero items and changed plan | PASS | Existing discover and loop tests still fail empty required discovery and pause a changed attachment without substitution. |
| A11 / A16 partial | PASS | Prior receipts remain the recorded evidence. This pass did not reopen a browser. |
| Schema and runtime | PASS | Live schema is `20261226_0015_interaction_command_scope`. No new migration. |
| Browser tests | NOT APPLICABLE | Not run, by owner request. |
| Exhaustive paid 38-turn native run | NOT APPLICABLE | Not authorized. Not run. |

### Commands

- `php -l` on the changed PHP files — PASS
- `pnpm lint` — PASS
- `pnpm typecheck` — PASS
- `pnpm test` — PASS. Contracts 17, web 18, worker 60. PHP suite, smoke, auth e2e, worker e2e, turns e2e, and secret scan passed.
- `pnpm build` — PASS
- Unauthenticated `GET /api/v1/workflow-runs/:id` and `POST /api/v1/workflow-runs/:id/preview` — 401
- PHP health on `8200` — 200

PHP `8200` and the fixture worker were stopped before the shared-database suite, then restarted. The fixture worker restarted against `/Users/cippo/agentator-step14-fixtures/workspace` at epoch 54. Vite `5190` was restarted.

### Limitations

- Native transport still attaches one file. A last-N list of more than one ref pauses `attachment_unsupported`. Multiple ACP `resource_link` attachments remain unproven.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Crash journal and fence recovery remain Step 24. Worker restart still loses the live ACP callback.
- Quota and worker-offline pause classes remain later-step handling.
- Physical iPhone was not used.
- Remaining earlier limitations still apply: dollar billed amount is unknown.
- Auth e2e rotates local browser sessions.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks (owner request)
- Exhaustive paid 38-turn native Grok workflow (not authorized)
- Physical iPhone UI
- Production host checks
- Full A11–A17 regression (Step 26)
- Web Push delivery (Step 29)
- Crash journal, lease fencing, and dispatch reconciliation (Step 24)

### Next

Wait for the owner. Do not start Step 24 until the owner accepts this combined Steps 20–23 control-pass receipt.

## Step 24 — Crash-safe journal, lease and dispatch reconciliation — 2026-12-26

Status: **PASS**

The local journal now records dispatch intent before native send, keeps the outbox until PHP acknowledges the normalized result, and replays a completed receipt once. Worker startup increments the epoch, reconciles open dispatches from the previous epoch, and only then claims new work. Native lease expiry marks the turn recovering instead of requeueing a possible in-flight prompt. `inspectTurn` classifies never started, known complete, active, interrupted, and uncertain. Ambiguous native or Git outcomes stay recovering for owner review. Recovery actions are explicit. A fresh-session handoff clears the native session ref and discloses context loss. Exactly-once external side effects are not guaranteed.

### What changed

- Journal writes `intent` before send, then `started` / `dispatched` with dispatch id, attempt, fence, native id, and start marker.
- Outbox replay remains idempotent by installation plus event id. Duplicate recovered results do not create a second visible message.
- `POST /worker/reconcile` accepts receipt-backed recovery, requeues only `never_started`, and keeps interrupted or uncertain claims recovering.
- Stale fences cannot post ordinary events. Recovering sessions refuse new claims. Pending queued jobs stay listed.
- Git receipts stay unacked until PHP accepts them. Orphan locks are not released before that acknowledgement. A mismatched remote ref is uncertain. No blind retry and no force push.
- Fixture crash windows: `before_dispatch`, `after_dispatch`, `after_commit`, `before_ack`.
- Session projection exposes recovery classification and owner actions: retry only when never started, reconcile, cancel, audited skip, and fresh-session handoff when resume is impossible.
- Schema version is 16 after `commands.recovery_class` and `commands.dispatch_id`.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| Journal before native dispatch | PASS | Runtime writes journal intent before `sendTurn`. Crash before dispatch leaves `intent` and classifies `never_started`. |
| Outbox replay and duplicate events | PASS | Worker crash test keeps one outbox row after duplicate enqueue. PHP recovery test: duplicate recovered result creates one assistant message. |
| Epoch and fence recovery before new claims | PASS | Startup calls `recoverOpenDispatches` before the claim loop. Expired native lease becomes `recovering`. Recovering session claim returns no command. Stale fence event is rejected. |
| Five dispatch classifications | PASS | Worker classification test and `inspectTurn` cover never started, known complete, active, interrupted, and uncertain. |
| Four fault windows | PASS | Fixture hooks and journal tests cover before dispatch, after dispatch, after local commit, and after final result before PHP ack. |
| Git receipt and orphan lock | PASS | Receipt prevents a second commit path. Orphan lock stays until the receipt is acknowledged. |
| Duplicate worker / stale fence | PASS | Existing process lock still refuses a second worker. Stale fence cannot change the recovered command. |
| Recovery UI and pending jobs | PASS | Session projection shows recovering and uncertain. Retry is refused unless never started. Skip is cancelled, not success. Pending jobs remain listed. Source tests cover the recovery banner and context-loss disclosure. |
| Fresh-session handoff | PASS | Handoff clears `native_session_ref` and keeps the context-loss disclosure. Identical native context is not claimed. |
| No exactly-once promise | PASS | Architecture, security notes, and recovery UI state that exactly-once external side effects are not guaranteed. |
| A17 partial | PASS | Lost ack replay, second-claim refusal, lease recovery, and receipt reconciliation are covered. Full A11–A17 remains Step 26. |
| Auto Plan | PASS | Live Auto Plan count is 0. |

### Commands

- `pnpm lint`
- `pnpm typecheck` via package scripts
- `pnpm --filter @agentator/worker test` — 63 passed
- `pnpm --filter @agentator/web test` — 18 passed
- `php apps/server/bin/test.php` — passed, including RecoveryTest
- `pnpm test` and `pnpm build`
- `node tests/e2e/worker.mjs` and `node tests/e2e/turns.mjs`

PHP `8200` and the fixture worker were stopped before the shared-database suite. Schema after migrate is `20261226_0016_dispatch_recovery`.

### Limitations

- Real Grok interrupt / dropped-ack proof was not run. Fixture and API evidence cover the crash windows. Native resume of an in-flight ACP turn remains unproven after worker death.
- Overnight interaction replay remains Step 25.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Real provider interrupt or dropped native ack
- Physical iPhone UI
- Full A11–A17 regression (Step 26)
- Overnight waiting and answer replay (Step 25)

### Next

Wait for the owner. Do not start Step 25 until the owner requests it.

## Step 25 gaps recorded before implementation — 2026-12-26

Step 24 recovery is in place. Waiting, retry, and interruption handling still have these gaps:

- Waiting lease expiry fails the command and session instead of marking the native request stale and needs-recovery.
- A stale worker callback does not move the turn and session into recovering, so the UI can keep showing awaiting review after the runtime is gone.
- Session projection conflates worker offline with the stored session state and does not expose `quota_blocked` or `offline` as distinct classes.
- `paused_quota` and `paused_worker` exist on workflow runs but are not applied from classified failures.
- Worker HTTP calls have poll backoff, but there is no explicit classifier that retries only safe transport and keeps 429, quota, auth, and unknown failures distinct.
- Ctrl+C stops claiming and flushes the outbox, but a waiting native request can keep shutdown blocked.
- Fixture turns cannot hold a question for a later answer, so lost-ack and worker-kill wait tests cannot run on the fixture adapter.
- Mac sleep/wake limits are not documented.

## Step 24 control pass — 2026-12-26

Status: **PASS**

The Step 24 implementation covered the crash windows, but several recovery paths were incomplete. This pass closed those gaps without starting Step 25.

### What changed

- `POST /sessions/:id/recover` now receives `RecoveryService`. The first HTTP recover call had been reaching an undefined service.
- Owner reconcile enqueues a `reconcile` control message. The worker inspects the journal and posts `/worker/reconcile`. The browser does not call the provider.
- Fresh-session handoff enqueues a `handoff` control message. The worker drops the native-session mapping so the next prompt cannot silently resume the old conversation.
- A current fence may still post the original result while the command is recovering. A stale fence remains rejected.
- The queue projection lists the recovering turn and still lists later pending jobs. Session UI shows that recovering row.
- Startup and owner reconcile post the journal event when classification is `known_complete`. Unacked Git receipts include that event when the journal has a terminal receipt.
- An `active` classification on a still claimed or running command does not mark the turn recovering.
- Local file edits without an accepted receipt classify as uncertain. The worker does not stage, reset, or clean.
- A stale journal approval is not re-delivered. Interaction answers now carry `commandId` so the scoped journal key can be checked.
- Fixture `after_commit` writes a local Git receipt before the crash window, without a second commit.
- Schema version is 17 after a unique `commands.dispatch_id`. Multiple `NULL` dispatch ids remain allowed.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| Journal before native dispatch | PASS | Runtime still writes intent before send. Crash before dispatch remains `never_started`. |
| Outbox replay and duplicate events | PASS | RecoveryTest: duplicate recovered result creates one assistant message. Reconcile with a valid receipt is idempotent. |
| Epoch and fence recovery before new claims | PASS | Startup still reconciles before claims. Recovering session claim returns no command. Stale fence is rejected. Current fence can complete a recovering command. |
| Five dispatch classifications | PASS | Worker classification test still covers never started, known complete, active, interrupted, and uncertain. Local edits without a receipt are uncertain. |
| Four fault windows | PASS | Fixture hooks remain in runtime, including `after_commit` with a local Git receipt. Journal tests cover the four windows. |
| Git receipt and orphan lock | PASS | Orphan lock stays until the receipt is acknowledged. Unacked Git receipts now carry the journal event when one exists. |
| Recovery UI and pending jobs | PASS | Queue projection lists the recovering turn and later pending jobs. Source tests cover the recovery banner, recovering row, and context-loss disclosure. |
| Owner reconcile and handoff | PASS | Reconcile and handoff enqueue worker control messages. HTTP recover succeeds for the owning workspace. Handoff clears `native_session_ref` and the worker mapping. |
| Stale approval | PASS | Journal test marks the interaction stale. Runtime refuses to re-deliver a stale answer. |
| Unique dispatch ids | PASS | Duplicate `dispatch_id` update is rejected. Schema is `20261226_0017_dispatch_id_unique`. |
| No exactly-once promise | PASS | Architecture, security notes, and recovery UI still state that exactly-once external side effects are not guaranteed. |
| Auto Plan | PASS | Live Auto Plan count is 0. |

### Commands

- `pnpm lint`
- `pnpm typecheck`
- `pnpm --filter @agentator/worker test` — 64 passed
- `pnpm --filter @agentator/web test` — 18 passed
- `php apps/server/bin/test.php` — passed, including RecoveryTest HTTP recover
- `pnpm test` and `pnpm build`
- `node tests/e2e/worker.mjs` and `node tests/e2e/turns.mjs`

PHP `8200` and the fixture worker were stopped before the shared-database suite. Schema after migrate is `20261226_0017_dispatch_id_unique`.

### Limitations

- Real Grok interrupt / dropped-ack proof was not run. Fixture and API evidence cover the crash windows. Native resume of an in-flight ACP turn remains unproven after worker death.
- Overnight interaction replay remains Step 25.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Real provider interrupt or dropped native ack
- Physical iPhone UI
- Full A11–A17 regression (Step 26)
- Overnight waiting and answer replay (Step 25)

### Next

Wait for the owner. Do not start Step 25 until the owner requests it.

## Step 25 — Long-lived waiting, retry and recovery across interruptions — 2026-12-26

Status: **PASS**

A waiting native request now survives client disconnect, auth expiry, PHP restart, and temporary worker unavailability. A later answer continues only the matching live request. A stale runtime case is marked recovering and cannot receive a new approval. Pause classes stay distinct. Retry stays limited to safe transport and pure operations.

### What changed

- Waiting lease expiry and worker stale events mark the interaction stale with `interaction_runtime_lost`, the turn `needs_recovery`, and the session/run recovering. Queued jobs stay queued.
- Answer delivery remains durable while the worker is unavailable. Duplicate identical answers return the existing receipt. Conflicting or stale answers return 409. Auth expiry returns 401 and leaves the interaction pending.
- Startup and Ctrl+C mark unresolved journal interactions stale. Shutdown stops claiming, waits briefly for in-flight work, flushes the outbox, and checkpoints. A new workflow turn still requires a successful claim.
- Session and run projections keep user pause, quota pause, worker offline, severe error, and uncertainty distinct. Quota reset is stored only from a confirmed timestamp. Unconfirmed quota stays blocked without an invented reset.
- Worker HTTP retry is limited to classified safe GET/control and non-start heartbeat calls, with bounded backoff. 429 is throttle, not quota. Native dispatch retry remains limited to `never_started`.
- Schema version is 18 after `interactions.stale_reason`.
- Mac sleep/wake limits are documented in `docs/architecture.md`. Keep the Mac awake with `caffeinate` during long runs. Sleep/wake recovery is not guaranteed. Restart the worker manually.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| A12 later answer continues the same valid request | PASS | WaitingTest and `tests/e2e/waiting.mjs`: pending interaction and queued follow-up survived PHP restart; later API answer continued the fixture wait. Live Grok wait in `tests/e2e/grok-step11.mjs` held a native question, accepted a later answer, and acknowledged the same request. |
| Stale native callback cannot receive a new approval | PASS | WaitingTest and InteractionTest: lease expiry marks stale; answer returns 409-class stale/conflict. |
| No application timeout from browser close or auth expiry | PASS | Auth revoke returned 401; the interaction stayed pending; re-login answer was accepted. |
| Pause classes stay distinct | PASS | Quota failure projected `quota_blocked` and retained the follow-up. Offline worker projected `offline` / `worker_offline`. Interrupted wait projected `recovering`. |
| Safe retry only | PASS | Worker retry test keeps 429, quota, auth, and unknown distinct. 401 is not retried. Native retry is allowed only for `never_started` plus transient transport. |
| Quota reset only when confirmed | PASS | Confirmed ISO reset is recorded. `not-a-date` and unknown errors record no reset. |
| Pending jobs retained | PASS | PHP reconnect, quota pause, and Ctrl+C e2e kept queued manual messages. |
| Unsupported crash recovery surfaced | PASS | Worker kill during fixture wait marked stale/recovering. Native in-flight state is not claimed to survive process death. |
| Mac sleep/wake documented | PASS | Architecture and this receipt. |
| Auto Plan | PASS | Live Auto Plan count is 0. Schema is 18. |

### Commands

- `php -l` on changed PHP files
- `pnpm lint`
- `pnpm typecheck`
- `pnpm --filter @agentator/worker test` — 65 passed
- `pnpm --filter @agentator/web test` — 18 passed
- `php apps/server/bin/migrate.php` — applied `20261226_0018_waiting_recovery`
- `php apps/server/bin/test.php` — passed, including WaitingTest
- `pnpm test` and `pnpm build`
- `node tests/e2e/waiting.mjs`
- `node tests/e2e/grok-step11.mjs` — live native question held, later answer continued the same turn, final state acknowledged

PHP `8200` and the fixture worker were stopped before the shared-database suite.

### Limitations

- A12 used an accelerated equivalent: persistence across PHP restart, auth expiry, and a later API answer, plus a live Grok wait with the worker alive. A literal overnight wait was not run.
- Native continuation after worker process death is unsupported. The stale runtime case is explained and requires recovery.
- Worker restart during a live Grok wait was not run. Fixture kill/restart covers the application path.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used. Phone delivery remains Step 29.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.
- Credential failover remains Steps 27–28.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Literal overnight wait
- Live Grok wait across worker process death
- Physical iPhone UI
- Full A11–A17 regression (Step 26)

### Next

Wait for the owner. Do not start Step 26 until the owner requests it.

## Step 25 control-pass gaps recorded before changes — 2026-12-26

The Step 25 implementation covered persistence, stale recovery, pause classes, and safe retry, but these MUST items were still incomplete:

- Control polling advanced past an accepted answer after marking it delivering, so a lost acknowledgement could leave the native callback waiting.
- An answer accepted while the worker was offline returned 200 instead of 503 with the durable receipt.
- Auth re-login did not prove session catch-up through `GET /changes` or session GET.
- Severe workflow failure cancelled remaining queued jobs instead of pausing them.
- Uncertain workflow outcomes were stored as failed rather than recovering.
- Inbox blocked rows omitted `quota_blocked`, `recovering`, and `offline`.
- Fixture wait delivery did not reject an epoch or attempt mismatch.

## Step 25 control-pass receipt — 2026-12-26

Status: **PASS**

The control pass closed the remaining waiting, retry, and recovery MUST gaps. A later answer still continues only the matching live request. Lost acknowledgement now replays the durable answer. Pause classes stay distinct, including a severe-error pause that keeps queued work.

### What changed

- `GET /worker/control` re-offers answered or delivering interactions until acknowledgement, even after the control cursor has advanced.
- An answer accepted while the worker is not online returns HTTP 503 with the durable success receipt. The UI treats that 503 envelope as accepted.
- Auth re-login now proves catch-up through session GET and `GET /changes`.
- A severe workflow failure pauses the remaining run as `paused_user` with reason `severe_error`, keeps queued jobs, and leaves the session failed. Resume retries only a verified never-started dispatch. Skip with audit stores the block as skipped and does not invent a missing result.
- An uncertain workflow outcome stores the run and session as recovering and keeps the block waiting so later recovery can apply the real outcome.
- Inbox blocked rows include `quota_blocked`, `recovering`, and `offline`.
- Fixture wait delivery rejects an epoch or attempt mismatch.
- Session GET now exposes `workerId` so the offline-answer path can check the owning worker.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| A12 later answer continues the same valid request | PASS | WaitingTest, `tests/e2e/waiting.mjs`, and re-run `tests/e2e/grok-step11.mjs`: later answer continued the same request and finished acknowledged. |
| Lost acknowledgement still delivers the accepted answer | PASS | WaitingTest: delivering answers remain on the next control poll and disappear only after acknowledgement. |
| Answer while worker unavailable stays durable | PASS | WaitingTest: re-login answer returned 503 with `ok` and state `answered`. |
| Auth re-login catches up | PASS | WaitingTest: session GET and `GET /changes` succeeded after re-login. |
| Stale native callback cannot receive a new approval | PASS | WaitingTest and waiting e2e: worker kill marks the request stale; a later answer returns 409. |
| Pause classes stay distinct | PASS | Quota, offline, recovering, and severe-error projections remain separate. Inbox includes the blocked states. |
| Severe error pauses remaining workflow | PASS | WorkflowDispatchTest: failed prompt pauses with `severe_error`; started resume is refused; skip continues only when later prompts still resolve. |
| Uncertainty stays recovering | PASS | WorkflowDispatchTest: uncertain prompt marks the run recovering and leaves later prompts unsent. |
| Safe retry only | PASS | Worker retry tests still keep 429, quota, auth, and unknown distinct. |
| Pending jobs retained | PASS | PHP reconnect, quota pause, and Ctrl+C e2e kept the queued follow-up. |
| Auto Plan | PASS | Live Auto Plan count is 0. Schema is 18. |

### Commands

- `php -l` on changed PHP files
- `pnpm lint`
- `pnpm typecheck`
- `pnpm --filter @agentator/worker test` — 65 passed
- `pnpm --filter @agentator/web test` — 18 passed
- `php apps/server/bin/test.php` — passed, including WaitingTest and WorkflowDispatchTest
- `node tests/e2e/waiting.mjs`
- `pnpm test` and `pnpm build`
- `node tests/e2e/grok-step11.mjs` — live native question held, later answer continued the same turn, final state acknowledged

PHP `8200` and the fixture worker were stopped before the shared-database suite.

### Limitations

- A12 used an accelerated equivalent plus a live Grok wait with the worker alive. A literal overnight wait was not run.
- Native continuation after worker process death is unsupported. The stale runtime case is explained and requires recovery.
- Worker restart during a live Grok wait was not run. Fixture kill/restart covers the application path.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used. Phone delivery remains Step 29.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.
- Credential failover remains Steps 27–28.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Literal overnight wait
- Live Grok wait across worker process death
- Physical iPhone UI
- Full A11–A17 regression (Step 26)

### Next

Wait for the owner. Do not start Step 26 until the owner requests it.

## Step 26 — Long-run fault-injection and concurrency acceptance

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: 51-turn fixture serial run with a third-turn required answer, injected PHP restart, worker kill, network loss, duplicate worker, loop-tick race, and Git receipt loss, concurrency cap, inbox/notification records, A11–A17 evidence, recovery protocol, and regression suite.  
Out of scope and not started: Step 27 credential profiles, Step 28 failover, Step 29 push, Step 30 uploads.

PASS here means the Step 26 exit gate was met with recorded limitations. Fixture runs prove application plumbing only. Exactly-once native or Git side effects are not claimed.

### What changed

- `apps/server/tests/AcceptanceTest.php` and `tests/e2e/acceptance.mjs` lock the 50+ fixture run, fault injections, concurrency cap, projection, and inbox checks.
- `docs/recovery.md` records never-started, complete, interrupted, uncertain, stale interaction, duplicate worker, Git receipt loss, Mac sleep/wake, and the no-exactly-once limit.
- A native wait now projects the workflow run as `waiting_interaction`. After the prompt turn succeeds, the interpreter recovers that wait and materializes the next prompt even if acknowledgement was delayed.
- The fixture worker can create one real `FIXTURE_COMMIT` and store a Git receipt. `after_commit` crash plus restart must not create a second commit.
- Worker fetches time out. Transient host loss no longer kills the worker process. In-flight commands retry control-plane failures and replay the outbox.
- `pnpm test` now runs `tests/e2e/acceptance.mjs`.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| 50+ serial fixture turns, no browser client | PASS | AcceptanceTest: 51 serial claims, exact order, 51 assistant messages, no hidden native turn. `tests/e2e/acceptance.mjs`: 51 workflow messages and 51 assistant replies after the later API answer. |
| Third-turn required answer | PASS | Both suites blocked on turn 3, accepted one API answer, rejected a conflicting stale case, and finished the remaining order. Duplicate identical answer returned the existing receipt. |
| A11 browser/login independence | PASS | PHP reconnect and owner logout/login left the pending interaction and queue intact. Later `GET /changes` and session reads caught up. |
| A12 overnight-equivalent wait | PASS | Pending interaction survived PHP restart and auth expiry. Later answer continued the same request. Live Grok wait in `tests/e2e/grok-step11.mjs` held, answered, and acknowledged. |
| A13 custom workflow, no Auto Plan | PASS | HTTP create/publish/list succeeded. Auto Plan count remained 0. |
| A14 N=10 / 3 turns / every-4 | PASS | AcceptanceTest re-ran the current interpreter: 30 loop turns, checks at 4 and 8, 32 ordered prompts, no hidden extras. |
| A15 nested / empty / invalid | PASS | N=0 skipped the body. Nested loops executed four ordered prompts. Earlier invalid-materialization pauses remain in the loop suite. |
| A16 definition pin | PASS | In-progress run stayed on version 1. New invocation selected published version 2. |
| A17 fencing and receipt loss | PASS | Stale fence rejected. Duplicate worker lock rejected. Kill/restart left one assistant message or a visible recovering/failed/idle state. Git receipt replay stored one receipt. Fixture commit count stayed +1 after dropped ack. |
| Concurrency cap and queued follow-up | PASS | Cap 2 claimed two ready sessions and left the third queued. Manual follow-up stayed behind the workflow and later completed once. Disjoint e2e sessions produced one assistant message each. |
| Inbox and notifications | PASS | Pending question appeared in inbox. Notification rows existed for the wait and the terminal outcome. Phone delivery was not claimed. |
| Recovery protocol | PASS | `docs/recovery.md` states Mac, provider, and exactly-once limits. |

### Commands

- `pnpm --filter @agentator/worker test` — 66 passed
- `php apps/server/bin/test.php` — passed, including AcceptanceTest and WaitingTest
- `node tests/e2e/acceptance.mjs` — passed
- `node tests/e2e/grok-step11.mjs` — live native question held, later answer continued the same turn, final state acknowledged
- `pnpm lint`
- `pnpm typecheck`
- `pnpm test` — contracts 17, web 18, worker 66, PHP suite, smoke, auth, worker, turns, waiting, acceptance, secret-scan
- `pnpm build`

PHP `8200` and the fixture worker were stopped before the shared-database suite.

### Defects fixed by the suite

- A native wait left the workflow run `running` instead of `waiting_interaction`.
- After a native wait, a succeeded prompt could not advance while the run was still `waiting_interaction`.
- A host network interruption crashed the worker on `fetch failed`, so the queued job never replayed.

### Limitations

- A11 used API logout/login and later catch-up. A physical phone lock was not used.
- A12 used an accelerated equivalent plus a live Grok wait with the worker alive. A literal overnight wait was not run.
- Native continuation after worker process death is unsupported. The stale runtime case is explained and requires recovery.
- Worker restart during a live Grok wait was not run. Fixture kill/restart covers the application path.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used. Phone delivery remains Step 29.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.
- Credential failover remains Steps 27–28.
- Schema remains `20261226_0018_waiting_recovery`. Auto Plan count is 0.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Literal overnight wait
- Live Grok wait across worker process death
- Physical iPhone UI
- Paid 50+ native Grok turn marathon

### Next

Wait for the owner. Do not start Step 27 until the owner requests it.

## Step 26 control pass — Long-run fault-injection and concurrency acceptance

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 26 acceptance holes closed, including PHP restart during a run, wait-network recovery, rival-worker fencing, A13 independent versioning, A14 ordered/skipped evidence, A15 missing/condition/invalid pauses, overlapping Git-lock serialization, and inbox/projection checks after faults.  
Out of scope and not started: Step 27 credential profiles, Step 28 failover, Step 29 push, Step 30 uploads.

PASS here means the Step 26 exit gate was re-verified with recorded limitations. Fixture runs prove application plumbing only. Exactly-once native or Git side effects are not claimed.

### What changed

- `AcceptanceTest.php` now reconnects PDO during the 51-turn run, asserts `waiting_interaction`, inbox completion, A14 ordered messages and skipped branches, A15 missing items / skipped condition / invalid materialization, A16 pin, stale epoch fencing, and A13 version 2.
- `tests/e2e/acceptance.mjs` now asserts turn `waiting_interaction`, conflicting 409, PHP restart during the remaining run, `completedPromptCount` 51, inbox completion, queued third session, kill-after-dispatch recovering-or-one-result, inbox after stale wait, wait during PHP loss, rival worker from another data dir, overlapping writable-root serialization, and Git settle without a second commit.
- Fixture turns now acquire the same canonical Git locks as native turns. After a recovered Git receipt is posted, a clean orphan lock is released so later sessions are not stuck.
- `tests/e2e/grok-step11.mjs` restarts PHP during a live native wait and continues the same pending request.
- `docs/recovery.md` records rival-worker fencing, fixture lock serialization, and orphan-lock release after receipt acknowledgement.

### Exit-gate table

| Check | Result | Evidence |
|---|---|---|
| 50+ serial fixture turns, no browser client | PASS | PHP AcceptanceTest: 51 serial claims and exact order. `tests/e2e/acceptance.mjs`: 51 workflow messages, 51 assistant replies, `completedPromptCount` 51. |
| Third-turn required answer | PASS | Both suites blocked on turn 3, accepted one API answer, rejected a conflicting later answer with 409, and finished the remaining order. |
| A11 browser/login independence | PASS | Logout/login and PHP reconnect left the pending interaction and queue intact. Later `GET /changes` caught up. |
| A12 overnight-equivalent wait | PASS | Pending interaction survived PHP restart and auth expiry. Live Grok wait survived PHP restart and continued the same request. |
| A13 custom workflow, no Auto Plan | PASS | HTTP create/publish/list succeeded. Version 2 published independently. Auto Plan count remained 0. |
| A14 N=10 / 3 turns / every-4 | PASS | Current interpreter re-run: 30 loop turns, 32 ordered messages, checks at 4 and 8, skipped branches visible. |
| A15 nested / empty / missing / condition / invalid / changed plan | PASS | N=0 skipped the body. Nested loops executed four ordered prompts. Missing items paused with no prompt and inbox blocked. Condition skipped the untaken branch. Invalid materialization paused. Changed-plan `attachment_mismatch` remains covered by `WorkflowDiscoverTest` in the same PHP suite. |
| A16 definition pin | PASS | In-progress run stayed on version 1. New invocation selected published version 2. |
| A17 fencing and receipt loss | PASS | Stale epoch rejected. Same-data-dir duplicate worker rejected. Rival worker left one result or recovering. Git receipt loss kept commit count +1 and did not claim exactly-once. |
| Concurrency cap, overlap, queued follow-up | PASS | Cap 2 left the third session queued. Overlapping RepoA sessions serialized. Manual follow-up stayed behind the workflow and later completed once. |
| Inbox and notifications | PASS | Pending question, completion, and blocked/failed wait rows existed. Phone delivery was not claimed. |
| Recovery protocol | PASS | `docs/recovery.md` states Mac, provider, lock, and exactly-once limits. |

### Commands

- `php -l apps/server/tests/AcceptanceTest.php`
- `php apps/server/bin/test.php` — passed, including AcceptanceTest, WorkflowDiscoverTest, and WaitingTest
- `pnpm --filter @agentator/worker test` — 66 passed
- `node tests/e2e/acceptance.mjs` — passed
- `node tests/e2e/grok-step11.mjs` — live native question held across PHP restart, later answer continued the same turn, final state acknowledged
- `pnpm lint`
- `pnpm typecheck`
- `pnpm test` — contracts 17, web 18, worker 66, PHP suite, smoke, auth, worker, turns, waiting, acceptance, secret-scan
- `pnpm build`

PHP `8200` and the fixture worker were stopped before the shared-database suite.

### Defects fixed by the control pass

- Fixture turns skipped Git locks, so overlapping writable roots ran in parallel.
- After a kill, a recovered Git receipt left an orphan lock held, so the next wait never became pending.
- Acceptance assertions previously allowed a queued/running/idle third session, a still-running Git receipt-loss session, and an idle kill-after-dispatch with no assistant.

### Limitations

- A11 used API logout/login and later catch-up. A physical phone lock was not used.
- A12 used an accelerated equivalent plus a live Grok wait with the worker alive. A literal overnight wait was not run.
- Native continuation after worker process death is unsupported. The stale runtime case is explained and requires recovery.
- Worker restart during a live Grok wait was not run. Fixture kill/restart covers the application path.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone was not used. Phone delivery remains Step 29.
- Fixture adapter runs are application plumbing, not production Grok proof.
- Dollar billed amount remains unknown.
- Credential failover remains Steps 27–28.
- Schema remains `20261226_0018_waiting_recovery`. Auto Plan count is 0.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Literal overnight wait
- Live Grok wait across worker process death
- Physical iPhone UI
- Paid 50+ native Grok turn marathon

### Next

Wait for the owner. Do not start Step 27 until the owner requests it.

## Step 27 — Local credential profiles and entitlement-aware model controls

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: local credential profiles, masked aliases, Keychain or private file secrets, metadata endpoints, model allowlist, usage records, owner budget settings, Settings/CLI setup, and secret-boundary tests.  
Out of scope and not started: Step 28 failover, admission across profiles, quota pause/reset retry, A18/A19.

PASS here means the Step 27 exit gate was met with recorded limitations. Cached Grok Build login is the live authorized credential. A Grok Build user API key was not present on this Mac.

### What changed

- Local profiles live on the Mac. Default alias `cached-login` uses the cached Grok Build login. Additional aliases use Grok Build user API keys. Generic `xai-` inference keys are rejected.
- Secrets stay in the macOS Keychain service `agentator-credentials`, or in a private `0600` file when `AGENTATOR_CREDENTIAL_STORE=file`. Tests use the file store. A throwaway Keychain round-trip succeeded and the dummy item was removed.
- `pnpm credentials:add`, `credentials:replace`, `credentials:list`, and `credentials:remove` are local operations. Add and replace use hidden input and never echo the secret. Setup is CLI-only. A localhost setup view was not built.
- MySQL stores `credentials_metadata`, `usage_records`, and `owner_budget_settings`. There are no secret columns. Sessions store a profile alias only.
- `GET /api/v1/credentials` returns aliases, masked identifiers, health, capabilities, allowance identity when known, usage summary, blocked reason, budget, and the official dashboard URL. `PATCH /api/v1/credentials/:id/policy` and `PATCH /api/v1/credentials/budget` require browser auth, CSRF/Origin, `Idempotency-Key`, and `expectedRevision`. Secret fields are rejected.
- `POST /api/v1/worker/credential-status` accepts worker auth only and rejects key-like payloads without storing the secret.
- Shared-pool keys with the same verified allowance ref count as one allowance. Unknown identity is not invented as a fresh pool. Allowance refs are hashed; raw account identity is not stored in PHP.
- Local dispatch resolves the selected profile, loads the secret only for that adapter process, and refuses disabled, `auth_failed`, missing-secret, or allowlist-violating profiles. Default model path stays first-party standard. Fast and paid third-party routing stay off unless the owner enables them with a cost warning. A prompt cannot change the session profile.
- Usage records keep source, timestamp, nullable billed amount, and unknown remaining quota. Billed zero stays distinct from unknown. Remaining quota is not derived from list price.
- Owner budget settings cover max turns, time cap with a safe pause, max parallel sessions, and an optional hard dollar cap. A precise cap fails closed when billed usage is unknown. Worker heartbeat and credential-status publish the non-secret budget so local dispatch can fail closed even if a command payload is stale.
- Settings shows aliases, health, last check, remaining quota, blocked reason, CLI instructions, budgets, concurrency, spending-policy status, and `https://grok.com/dashboard/billing`. Session creation and idle boundaries can select a registered alias. Native selects keep the inset chevron padding.
- Host `CURSOR_API_KEY`, `XAI_API_KEY`, and `GROK_BUILD_API_KEY` stay out of the inherited agent environment. A selected user-key profile injects `CURSOR_API_KEY` only into that adapter process.

### Commands and results

```bash
php -l apps/server/src/Credential/CredentialService.php
php -l apps/server/src/Http/App.php
php apps/server/bin/migrate.php
php apps/server/bin/test.php
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
pnpm lint
pnpm typecheck
pnpm test
pnpm build
grok whoami --format json
grok usage --json
pnpm credentials:list
```

- Schema is `20261227_0019_credentials_usage` (`schema_meta` 19). Auto Plan count is 0.
- `credentials_metadata` has no secret columns.
- PHP suite passed, including CredentialTest masking, shared-pool allowance, unknown identity, secret payload rejection, `GET /credentials` aliases only, cookie/worker auth split, policy PATCH idempotency and 409, session profile alias, prompt profile-scope reject, nullable usage, unique provider report key, precise-cap fail-closed, `auth_failed` refuse, heartbeat budget publish, max-parallel claim cap, and time-cap pause.
- Worker tests: 75 passed, including hidden CLI input, file-store round-trip, inference-key reject, allowlist, budget fail-closed, env sanitization, and publish without secrets.
- Web tests: 18 passed, including Settings credential copy and select chevron padding.
- Contracts tests: 17 passed.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0. Smoke, auth e2e, and secret-scan printed PASS. Worker, turns, waiting, and acceptance e2e scripts exited 0.
- Live cached login: authenticated. Process env had `XAI_API_KEY`, `CURSOR_API_KEY`, and `GROK_BUILD_API_KEY` unset. `grok usage --json` reported plan Ultra, weekly period, `payAsYouGo.mode` unlimited, `usedCents` 0. Remaining quota stayed unknown. Billed amount stayed unknown.
- Live `GET /credentials` after restart returned alias `cached-login`, masked identifier `cached Grok login`, health `ready`, remaining quota `unknown`, setup `cli`, blocked reason none, dashboard URL present, max parallel 3, spending policy `unverified`. The payload contained no `apiKey` field.
- Keychain round-trip with a throwaway dummy key succeeded. The dummy item was removed. The secret was not printed.
- `pnpm credentials:list` against the fixture agent-data directory printed alias, method, masked identifier, health, and enabled state only.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward. Vite `5190` stayed up.

### Provider-side spending policy

- Status recorded in `owner_budget_settings`: `unverified`.
- Step 01 and this step observed `payAsYouGo.mode unlimited` and `usedCents 0` from `grok usage --json`.
- Auto Top-up / no-overage dashboard confirmation was not run.
- Application limits supplement provider-side controls. Zero overage is not promised. Already-purchased prepaid credits may still be consumed depending on plan.
- Official dashboard reference: `https://grok.com/dashboard/billing`.

### Limitations

- No Grok Build user API key was available on this Mac. Live auth used the cached Grok Build login only. An arbitrary xAI inference key was not used.
- Fixture worker publish does not query provider usage and records spending policy `unverified`. Remaining quota stays unknown.
- File secret store is the documented test mock. Production Mac storage is Keychain.
- Localhost setup view was not built. Secret add/replace/remove stay CLI-only.
- Browser, viewport, screenshot, and click-through UI checks were not run. Settings and session profile selection were verified by source inspection, unit tests, and authenticated `GET /credentials`.
- Physical iPhone was not used.
- Quota was not exhausted.
- Automatic failover and cross-profile admission remain Step 28.
- Dollar billed amount remains unknown.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone UI
- Live dispatch with a Grok Build user API key
- Auto Top-up dashboard confirmation
- Paid quota exhaustion

### Next

Wait for the owner. Do not start Step 28 until the owner requests it.

## Step 27 control pass — Local credential profiles and entitlement-aware model controls

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 27 gaps for durable owner policy, local policy sync, Settings model/budget controls, secret rejection in prompts and workflow variables, fail-closed unavailable/exhausted dispatch, usage display, and local budget counters.  
Out of scope and not started: Step 28 failover, admission across profiles, quota pause/reset retry, A18/A19.

PASS here means the Step 27 exit gate still holds after the control-pass fixes, with recorded limitations. Cached Grok Build login remains the live authorized credential.

### What changed

- Worker republish no longer overwrites owner `enabled` or other policy fields. A remote disable stays disabled after the next `POST /worker/credential-status`.
- Heartbeat now returns non-secret `credentialPolicy`. The worker writes that policy into local `profiles.json` so Settings changes are enforced at local dispatch.
- Settings can edit permitted models, priority, policy group, and fast/paid routing. Fast and paid third-party routing require a cost warning. Settings also shows token aggregates, reset estimate, method, last usage, and remaining quota unknown.
- Secret-like prompt text and workflow variable values are rejected. Ordinary prompt text is still accepted.
- PHP and local dispatch refuse `unavailable` and `exhausted` profiles without switching to another profile.
- Documented turn failure classes update local profile health: quota exhaustion, auth failure, and rate throttle. Cross-profile switching remains Step 28.
- Local journal records session dispatch count and age so max turns and time cap can fail closed even if a command payload is stale.
- Latest usage summary is filtered to the primary worker. `profiles.json` is a private commit path.
- Budget PATCH idempotency is covered by CredentialTest.

### Commands and results

```bash
php -l apps/server/src/Credential/CredentialService.php
php -l apps/server/src/Http/App.php
php -l apps/server/src/Session/TurnService.php
php -l apps/server/src/Workflow/WorkflowRunService.php
pnpm typecheck
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
pnpm --filter @agentator/contracts test
php apps/server/bin/test.php
pnpm lint && pnpm typecheck && pnpm test && pnpm build
grok whoami --format json
grok usage --json
pnpm credentials:list
```

- Schema remains `20261227_0019_credentials_usage`. Auto Plan count is 0. `credentials_metadata` still has no secret columns.
- Worker tests: 78 passed, including remote policy sync, exhausted fail-closed dispatch, and `profiles.json` as a private commit path.
- Web tests: 18 passed, including Settings permitted-model, policy-group, fast-routing, token, and reset-estimate copy.
- Contracts tests: 17 passed.
- PHP suite passed, including prompt secret rejection, workflow variable secret detection, remote-disable durability, exhausted refuse, heartbeat credential policy, and budget PATCH idempotency.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0. Smoke, auth e2e, and secret-scan printed PASS.
- Live cached login: authenticated. Process env had `XAI_API_KEY`, `CURSOR_API_KEY`, and `GROK_BUILD_API_KEY` unset. `grok usage --json` reported plan Ultra, weekly period, `payAsYouGo.mode` unlimited, `usedCents` 0. Remaining quota stayed unknown. Billed amount stayed unknown.
- Live `GET /credentials` after restart returned alias `cached-login`, masked identifier `cached Grok login`, health `ready`, remaining quota `unknown`, setup `cli`, blocked reason none, dashboard URL present, max parallel 3, spending policy `unverified`, permitted models `grok-4.7` and `grok-4.6`, and token aggregates. The payload contained no `apiKey` field.
- `pnpm credentials:list` against the fixture agent-data directory printed alias, method, masked identifier, health, and enabled state only.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward. Vite `5190` stayed up.

### Provider-side spending policy

- Status recorded in `owner_budget_settings`: `unverified`.
- This pass observed `payAsYouGo.mode unlimited` and `usedCents 0` from `grok usage --json`.
- Auto Top-up / no-overage dashboard confirmation was not run.
- Application limits supplement provider-side controls. Zero overage is not promised.

### Limitations

- No Grok Build user API key was available on this Mac. Live auth used the cached Grok Build login only.
- Fixture worker publish does not query provider usage and records spending policy `unverified`. Remaining quota stays unknown.
- Localhost setup view was not built. Secret add/replace/remove stay CLI-only.
- Browser, viewport, screenshot, and click-through UI checks were not run. Settings completeness was verified by source inspection, unit tests, and authenticated `GET /credentials`.
- Physical iPhone was not used.
- Quota was not exhausted.
- Automatic failover and cross-profile admission remain Step 28.
- Dollar billed amount remains unknown.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone UI
- Live dispatch with a Grok Build user API key
- Auto Top-up dashboard confirmation
- Paid quota exhaustion

### Next

Wait for the owner. Do not start Step 28 until the owner requests it.

## Steps 24–27 control pass — Journal, waiting, acceptance, and credentials

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: combined control pass over Steps 24, 25, 26, and 27. Remaining MUST and quality gaps were closed without starting Step 28.  
Out of scope and not started: Step 28 failover, admission across profiles, quota pause/reset retry, A18/A19, automatic native re-elicitation.

PASS here means the Step 24–27 exit gates still hold after this control pass, with recorded limitations. Fixture runtime proves application plumbing only. Cached Grok Build login remains the live authorized credential.

### What changed

- Step 27 remote Settings can queue a local credential-management request that names only an alias and action. Migration `20261227_0020_credential_manage_requests` stores no secret columns. Heartbeat returns pending requests. The worker logs the alias and action, acknowledges the request, and the owner still completes add/replace/remove with the CLI.
- Settings now shows allowance pools and unknown-identity aliases. Unknown identity is not treated as a fresh pool.
- A child prompt cannot change the session credential or project scope. Local dispatch calls `childCannotChangeProfile`.
- Failure classification now distinguishes account restriction, billing disabled, and user budget stop from auth failure and quota exhaustion. Those classes update local profile health without switching profiles.
- Throttled profiles fail closed at PHP and local dispatch.
- Heartbeat publishes aggregate billed class. Local dispatch uses that class instead of a hardcoded unknown. Pending billed class is recorded when the provider reports pending without an amount. A precise dollar cap still fails closed when billed usage is unknown or pending.
- The owner can record `dashboard_confirmed` from Settings after checking the official dashboard. Worker-published dashboard confirmation is still stored as unverified.
- Workflow completion now requires no pending interaction and no queued, claimed, running, or recovering command.
- A pending interaction survives a backdated midnight timestamp and remains answerable.
- Fixture `FIXTURE_TIMEOUT` and PHP `interaction_stale` with `staleReason=provider_timeout` mark the native request stale with a provider-timeout reason distinct from worker runtime loss.
- Public interactions expose `commandId` and `fencingGeneration`.
- Acceptance e2e injects `before_dispatch`, `after_dispatch`, and `before_ack` crash windows, tightens kill-after-dispatch recovery, and checks loop messages for hidden extra turns.

### Commands

```
php -l apps/server/src/Credential/CredentialService.php
php -l apps/server/src/Http/App.php
php -l apps/server/src/Interaction/InteractionService.php
php -l apps/server/src/Queue/FailureClassifier.php
php -l apps/server/src/Session/TurnService.php
php -l apps/server/src/Workflow/WorkflowRunService.php
pnpm typecheck
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
pnpm --filter @agentator/contracts test
php apps/server/bin/migrate.php
php apps/server/bin/test.php
pnpm lint && pnpm typecheck && pnpm test && pnpm build
grok whoami --format json
grok usage --json
pnpm credentials:list
```

### Results

- Schema is `20261227_0020_credential_manage_requests` (`schema_meta` 20). Auto Plan count is 0. `credentials_metadata` and `credential_manage_requests` have no secret columns.
- Worker tests: 79 passed, including throttled fail-closed dispatch and child profile-scope rejection.
- Web tests: 18 passed, including Settings allowance and local-request copy, and select chevron padding.
- Contracts tests: 17 passed.
- PHP suite passed, including midnight wait persistence, provider-timeout stale reason, interaction command/fence fields, long-run completion with no pending interaction or command, manage-request queue/ack, throttled refuse, and project-scope reject.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0 in 539682 ms. Smoke, auth e2e, and secret-scan printed PASS. Worker, turns, waiting, and acceptance e2e scripts exited 0.
- Live cached login: authenticated. Process env had `XAI_API_KEY`, `CURSOR_API_KEY`, and `GROK_BUILD_API_KEY` unset. `grok usage --json` reported plan Ultra, weekly period, `payAsYouGo.mode` unlimited, `usedCents` 0. Remaining quota stayed unknown. Billed amount stayed unknown.
- Authenticated `GET /credentials` after restart returned alias `cached-login`, masked identifier `cached Grok login`, health `ready`, remaining quota `unknown`, setup `cli`, blocked reason none, dashboard URL present, max parallel 3, spending policy `unverified`, permitted models `grok-4.7` and `grok-4.6`, allowance summary present, manage-request list present, billed class `unknown`. The payload contained no `apiKey` field.
- `pnpm credentials:list` against the fixture agent-data directory printed alias, method, masked identifier, health, and enabled state only.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward. The fixture worker restarted at epoch 63. Vite `5190` stayed up.

### Provider-side spending policy

- Status recorded in `owner_budget_settings`: `unverified`.
- This pass observed `payAsYouGo.mode unlimited` and `usedCents 0` from `grok usage --json`.
- Auto Top-up / no-overage dashboard confirmation was not run.
- Application limits supplement provider-side controls. Zero overage is not promised.

### Limitations

- Fixture runtime is application plumbing only. It is not production Grok proof.
- Automatic equivalent re-elicitation after provider timeout is not implemented. Explicit recovery remains required, as documented.
- Literal overnight wait and physical iPhone checks were not run. Midnight persistence was proven by backdating `issued_at`.
- `tests/e2e/grok-step11.mjs` stays outside `pnpm test`. Live Grok checks remain a separate authorized path.
- Localhost setup view was not built. Secret add/replace/remove stay CLI-only.
- Browser, viewport, screenshot, and click-through UI checks were not run. Settings completeness was verified by source inspection, unit tests, and authenticated `GET /credentials`.
- Auto Top-up dashboard confirmation was not run. Provider-side spending policy remains `unverified`. Zero overage is not promised.
- No real Grok Build user API key is present on this Mac. Live dispatch used cached login only.
- Quota was not exhausted.
- Dollar billed amount remains unknown.
- Automatic failover and cross-profile admission remain Step 28.
- Exactly-once native or Git side effects are not claimed.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone UI
- Literal overnight wait
- Live dispatch with a Grok Build user API key
- Auto Top-up dashboard confirmation
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 28 until the owner requests it.

## Step 28 — Authorized failover, quota and budget acceptance

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: account-aware health and admission, documented error classification, permitted failover at a safe boundary, explicit rehydration when native continuity is unsupported, quota pause with confirmed-reset retry, fail-closed budgets, A18 and A19 fixture evidence.  
Out of scope and not started: Step 29 PWA and Web Push.

PASS here means the Step 28 exit gate was met with recorded limitations. Fixture quota signals prove application logic only. They are not production Grok proof.

### What landed

- Migration `20261227_0021_failover_admission` adds non-secret policy and session rehydration fields. No secret columns.
- Health states remain `unknown`, `ready`, `exhausted`, `throttled`, `auth_failed`, `disabled`, and `unavailable`.
- Shared-pool exhaustion marks every alias on that known allowance. Unknown identity is not a fresh pool.
- Admission refuses exhausted, throttled, auth_failed, disabled, and unavailable profiles. Concurrent sessions cannot claim the last configured slot of one known allowance twice.
- Documented codes classify throttle, quota, auth, account restriction, and unknown. `FEATURE_UNAVAILABLE` stays unknown. HTTP 429 stays throttle.
- Throttle honors Retry-After and does not rotate profiles.
- Auth failure becomes `auth_failed` without an infinite retry or a silent paid switch.
- Confirmed quota exhaustion pauses with `quota_blocked` / `paused_quota` and keeps the queue. Reset is recorded only when confirmed.
- Automatic retry after a confirmed reset runs only when the owner enables `retryOnConfirmedReset`. Unconfirmed reset waits for owner action.
- Permitted failover requires owner `permitFailover`, the same policy group, a known distinct allowance, and a safe turn boundary. Native sessions are not assumed to cross identities. The session stays on the original alias until the owner explicitly rehydrates. Rehydration discloses context and cache loss, clears the native session ref, and does not replay stale approvals.
- Mid-turn uncertainty stays recovering and does not start another profile.
- Strict budgets fail closed when exact usage is unknown. Fast or paid fallback stays rejected unless already enabled with a cost warning.
- Unsupported cross-account aggregation stays blocked. Policy PATCH cannot enable it.
- Settings show failover and confirmed-reset controls. Conversation shows rehydration required. Inbox can project `rehydration_required`. Remaining quota stays unknown. Selects keep the required chevron padding.

### A18 evidence

Fixture quota exhaustion with an eligible permitted alternative required explicit rehydration onto `pool-b` at a safe boundary. The profile did not switch until rehydration. The queued follow-up stayed queued. The turn count stayed 2. Rehydration recorded replacement and context loss and cleared the native session ref.

Fixture quota exhaustion with no eligible alternative left the session `quota_blocked`, kept the original alias, and did not invent a reset time from `not-a-date`.

No silent cost path and no unsupported cross-account restore were used.

### A19 evidence

Exhausting `pool-a` exhausted sibling `pool-a-sibling` on the same allowance. The sibling was refused as spare capacity. Throttle marked the profile throttled, refused dispatch, and did not select another profile.

### Commands

```
php -l apps/server/src/Credential/CredentialService.php
php -l apps/server/src/Session/TurnService.php
php -l apps/server/src/Http/App.php
php -l apps/server/src/Workflow/WorkflowRunService.php
php -l apps/server/src/Queue/FailureClassifier.php
php -l apps/server/src/Queue/CommandQueue.php
php -l apps/server/src/Session/ConversationService.php
php -l apps/server/src/Interaction/InboxService.php
php -l apps/server/tests/FailoverTest.php
pnpm typecheck
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
php apps/server/bin/migrate.php
php apps/server/bin/test.php
pnpm lint && pnpm typecheck && pnpm test && pnpm build
grok whoami --format json
grok usage --json
pnpm credentials:list
```

### Results

- Schema is `20261227_0021_failover_admission` (`schema_meta` 21). Auto Plan count is 0. `credentials_metadata` has no secret columns. `cross_account_aggregation` is 0.
- Worker tests: 80 passed, including shared-pool exhaustion and documented classification codes.
- Web tests: 18 passed, including failover, rehydration, and aggregation-blocked copy, and select chevron padding.
- Contracts tests: 17 passed.
- PHP suite passed, including FailoverTest shared-pool, auth_failed, throttle, eligible rehydration, no alternative, mid-turn uncertainty, strict budget fail-closed, and paid/fast rejection.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0 in 538449 ms. Smoke, auth e2e, and secret-scan printed PASS. Worker, turns, waiting, and acceptance e2e scripts exited 0.
- Live cached login: `isAuthenticated` true, status authenticated. Process env had `XAI_API_KEY`, `CURSOR_API_KEY`, and `GROK_BUILD_API_KEY` unset. `grok usage --json` reported plan Ultra, weekly period, `payAsYouGo.mode` unlimited, `usedCents` 0. Remaining quota stayed unknown. Billed amount stayed unknown.
- Authenticated `GET /credentials` after restart returned alias `cached-login`, masked identifier `cached Grok login`, health `ready`, remaining quota `unknown`, setup `cli`, blocked reason none, dashboard URL present, max parallel 3, spending policy `unverified`, aggregation blocked, permitted models `grok-4.7` and `grok-4.6`, allowance summary present, permit failover off, confirmed-reset retry off, billed class `unknown`. The payload contained no `apiKey` field.
- `pnpm credentials:list` against the fixture agent-data directory printed alias, method, masked identifier, health, and enabled state only.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward. The fixture worker restarted at epoch 64. Vite `5190` was started again afterward.

### Provider-side spending policy

- Status recorded in `owner_budget_settings`: `unverified`.
- This pass observed `payAsYouGo.mode unlimited` and `usedCents 0` from `grok usage --json`.
- Auto Top-up / no-overage dashboard confirmation was not run.
- Application limits supplement provider-side controls. Zero overage is not promised.

### Limitations

- Fixture runtime is application plumbing only. It is not production Grok proof.
- Real quota exhaustion was not induced. Fixture exhaustion was used instead.
- No real Grok Build user API key is present on this Mac. Live dispatch used cached login only.
- Native Grok Build sessions are not assumed to be accessible across identities. Eligible failover therefore requires explicit rehydration.
- Unsupported cross-account aggregation remains a release/deployment blocker and was not simulated.
- Remaining weekly quota was not derived from list price or `usedPercent`.
- Browser, viewport, screenshot, and click-through UI checks were not run. Settings and conversation completeness was verified by source inspection, unit tests, and authenticated `GET /credentials`.
- Dollar billed amount remains unknown.
- Exactly-once native or Git side effects are not claimed.
- Phone notification of quota-blocked events remains Step 29.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone UI
- Live dispatch with a Grok Build user API key
- Auto Top-up dashboard confirmation
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 29 until the owner requests it.

## Step 28 control pass — Authorized failover, quota and budget acceptance

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: control pass over Step 28. Remaining fail-closed gaps were closed without starting Step 29.  
Out of scope and not started: Step 29 PWA and Web Push.

PASS here means the Step 28 exit gate is still met after the completeness pass. Fixture quota signals prove application logic only. They are not production Grok proof.

### Gaps closed

- Quota-blocked sessions no longer claim the retained follow-up.
- Throttle honors Retry-After, delays queued native commands, and returns the same profile to ready after expiry. It does not rotate profiles.
- Confirmed-reset retry now covers native `quota_blocked` sessions as well as `paused_quota` workflow runs. Retry still requires the owner flag and a confirmed due reset. The exhausted allowance is restored to ready only then. The failed turn is not duplicated.
- Owner resume of `quota_blocked` stays fail-closed while the allowance is still exhausted, and still refuses resume when rehydration is required.
- Rehydration is transactional, marks open approvals stale, and writes a bounded replacement marker with last completed turn, plan refs, and retained queue count.
- Manual profile selection is available at a quota-blocked safe boundary when rehydration is not required. A sibling on the same allowance is refused.
- Local profile state is written atomically. Local throttle and confirmed-reset expiry match the server policy.
- Worker publication no longer wipes a stored confirmed reset when the worker omits `resetAt`.

### A18 evidence

Fixture quota exhaustion with an eligible permitted alternative still required explicit rehydration onto `pool-b` at a safe boundary. The retained follow-up stayed unclaimed while the session was `quota_blocked`. Rehydration recorded replacement and context loss, cleared the native session ref, marked a pending approval stale, and wrote a bounded replacement marker. The turn count stayed 2.

Fixture quota exhaustion with no eligible alternative left the session `quota_blocked`. A model-mismatched candidate was not selected. A second alias on the same allowance was not used as failover.

### A19 evidence

Shared-pool exhaustion still marks the sibling. Throttle still refuses dispatch without selecting another profile. After the throttle window, the same profile returned to ready and dispatch was allowed again.

### Commands

```
php -l apps/server/src/Credential/CredentialService.php
php -l apps/server/src/Session/TurnService.php
php -l apps/server/src/Session/ConversationService.php
php -l apps/server/src/Http/App.php
php -l apps/server/src/Workflow/WorkflowRunService.php
php -l apps/server/src/Queue/CommandQueue.php
php -l apps/server/tests/FailoverTest.php
pnpm typecheck
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
php apps/server/bin/test.php
pnpm lint && pnpm typecheck && pnpm test && pnpm build
grok whoami --format json
grok usage --json
pnpm credentials:list
```

### Results

- Schema is `20261227_0021_failover_admission` (`schema_meta` 21). Auto Plan count is 0. `credentials_metadata` has no secret columns. `cross_account_aggregation` is 0.
- Worker tests: 80 passed, including shared-pool exhaustion and throttle expiry on the same profile.
- Web tests: 18 passed, including safe-boundary profile selection, bounded rehydration copy, and workflow quota pause copy.
- PHP suite passed, including the new FailoverTest cases for unclaimed follow-up, stale approval, replacement marker, throttle expiry, model mismatch, same-allowance rejection, confirmed-reset flag on/off, fail-closed resume, per-account admission, debounce, manual quota-boundary switch, and HTTP rehydrate.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0 in 564138 ms. Smoke, auth e2e, and secret-scan printed PASS.
- Live cached login: `isAuthenticated` true, status authenticated, `hasAccessToken` true. Process env had `XAI_API_KEY`, `CURSOR_API_KEY`, and `GROK_BUILD_API_KEY` unset. `grok usage --json` reported plan Ultra, weekly period, `payAsYouGo.mode` unlimited, `usedCents` 0. Remaining quota stayed unknown. Billed amount stayed unknown.
- Authenticated `GET /credentials` after restart returned alias `cached-login`, masked identifier `cached Grok login`, health `ready`, remaining quota `unknown`, setup `cli`, blocked reason none, dashboard URL present, max parallel 3, spending policy `unverified`, aggregation blocked, permitted models `grok-4.7` and `grok-4.6`, allowance summary present, permit failover off, confirmed-reset retry off, billed class `unknown`. The payload contained no `apiKey` field.
- `pnpm credentials:list` against the fixture agent-data directory printed alias, method, masked identifier, health, and enabled state only.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward. The fixture worker restarted at epoch 65. Vite `5190` stayed up.

### Limitations

- Fixture runtime is application plumbing only. It is not production Grok proof.
- Real quota exhaustion was not induced. Fixture exhaustion was used instead.
- No real Grok Build user API key is present on this Mac. A live second alias on the same real allowance was not run.
- Native Grok Build sessions are not assumed to be accessible across identities. Eligible failover therefore requires explicit rehydration.
- Unsupported cross-account aggregation remains a release/deployment blocker and was not simulated.
- Remaining weekly quota was not derived from list price or `usedPercent`.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Dollar billed amount remains unknown.
- Auto Top-up dashboard confirmation was not run.
- Phone notification of quota-blocked events remains Step 29.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone UI
- Live dispatch with a Grok Build user API key
- Live second alias on the same real allowance
- Auto Top-up dashboard confirmation
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 29 until the owner requests it.

## Step 29 — Responsive mobile PWA and Web Push

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: responsive mobile layouts for Login, Workspace, Project, Conversation, Inbox, Workflows, and Settings; PWA manifest, icons, and install instructions; service worker that caches only the public shell; authorized Web Push registration, VAPID, durable outbox, dedup, retry, invalid-subscription removal, device revocation, test/unsubscribe/reenable, and notification preferences.  
Out of scope and not started: Step 30 uploads, plans, and dictation.

PASS here means the Step 29 application exit gate was met by API, unit, and source checks. Genuine iPhone Home Screen delivery (A24) was not run. A provider accept is not phone delivery.

### What landed

- Migration `20261227_0022_pwa_web_push` adds `push_subscriptions` and `notification_preferences`. Subscription endpoints and auth secrets stay server-side.
- `minishlink/web-push` sends VAPID notifications. The private key stays in the gitignored server `.env` and is not returned by the API or bundled in the frontend.
- Notification writes enqueue outbox rows in the same request path. Inbox-only `none` rows are drained so they cannot starve real subscriptions. Transient errors retry. HTTP 404/410 deactivate the subscription.
- Device logout, revoke, and revoke-all deactivate the matching push subscriptions.
- Policy defaults notify on native requests, serious failure, quota blocked, final workflow completion, and manual session completion when the queue is drained. Intermediate workflow-turn completions are suppressed. Worker-offline during active work is optional and off by default.
- Payloads carry a generic type, optional safe session title, and an opaque deep link. Opening a notification restores login when needed and never approves a request.
- Settings can register, test, unsubscribe, reenable, and inspect preferences. The inbox works without push.
- The service worker skips `/api/` and clears caches on logout. Native selects keep the inset chevron.

### Commands and results

- `php apps/server/bin/migrate.php` applied `20261227_0022_pwa_web_push`.
- `php apps/server/tests/PushTest.php` passed registration, hidden subscription secrets, outbox, dedup, retry, expiry removal, revoke, payload safety, workflow flood suppression, and quota notification.
- `pnpm lint && pnpm typecheck` exit 0.
- `pnpm test` exit 0, including web source checks, PHP suites, smoke, auth e2e, and secret scan.
- `pnpm build` exit 0. Built `sw.js`, `manifest.webmanifest`, and icons are present. Secret scan after build passed.
- Authenticated `App::handle` checks: `GET /api/v1/push` 200, inbox 200, notifications 200, changes 200, subscription register 200, delete 200. Public payloads hid the endpoint and VAPID private key. `phoneDeliveryClaimed` stayed false.
- Schema is `20261227_0022_pwa_web_push` (`schema_meta` 22). Auto Plan count is 0.

### Limitations

- A24 real iPhone Home Screen push was not run. Regular Safari remains usable without push.
- Production HTTPS host checks were not run. Local API checks used the development control plane.
- Local VAPID keys were generated into the gitignored `.env`. They are not recorded here.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Notifications remain best effort. The inbox is authoritative.
- Fixture runtime is application plumbing only. It is not production Grok proof.

### Migration

Apply `20261227_0022_pwa_web_push`. Generate VAPID keys on the host and keep the private key out of the frontend. Serve the manifest, service worker, and icons from the same origin. iPhone push needs iOS 16.4 or later, a Home Screen install, and explicit permission.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone Home Screen install and push delivery (A24)
- Production HTTPS host
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 30 until the owner requests it.

## Step 29 control pass — Responsive mobile PWA and Web Push

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 29 gaps after the first implementation receipt. Completed workflow runs no longer suppress a later manual session completion. Workflow quota pauses write a quota-blocked notification. Notification inserts, preference patches, device revocation, push tests, and optional worker-offline notices commit with their change cursor and outbox. Settings refresh preferences after save, unsubscribe the current browser endpoint when possible, and show permission plus subscription hosts. Project lists catch up from the change cursor. A host `pnpm push:tick` CLI drains a bounded outbox batch when the worker is stopped.  
Out of scope and not started: Step 30 uploads, plans, and dictation.

PASS here means the Step 29 application exit gate remains met by API, unit, and source checks after the control-pass fixes. Genuine iPhone Home Screen delivery (A24) was not run. A provider accept is not phone delivery.

### What landed

- `NotificationService` treats only active workflow statuses as flood-suppression. A `completed` run no longer blocks a later idle-session completion.
- Workflow quota pause writes the same safe quota-blocked notification used by session turns.
- Native-request notification writes append a change cursor in the same transaction as the outbox row.
- Device logout, revoke, and revoke-all deactivate subscriptions and append change-cursor rows.
- `POST /api/v1/push/test` is covered: unauthenticated 401, no active subscription 400, and a FakeTransport send that never claims phone delivery.
- Disabled native-request preference suppresses push while the inbox row remains.
- The service worker falls back to `openWindow` when `navigate` is missing, and caches `/workspace` with the public shell.
- Worker e2e keeps the enrolled fixture worker primary even when earlier tests leave a future `updated_at`.

### Commands and results

- `php -l` on the edited PHP files: no syntax errors.
- `pnpm lint && pnpm typecheck` exit 0.
- `php apps/server/tests/PushTest.php` all PASS, including completed-workflow completion, preference suppression, and push-test fail-closed checks.
- `pnpm test` exit 0, including web source checks, PHP suites, smoke, auth e2e, worker e2e, turns, waiting, acceptance, and secret scan.
- `pnpm build` exit 0. Built `sw.js`, `manifest.webmanifest`, and icons are present. Secret scan after build passed.
- Authenticated HTTP checks on `127.0.0.1:8200`: health 200, login 200, `GET /api/v1/push` 200 with VAPID configured, inbox authoritative, `phoneDeliveryClaimed` false, private key not returned. Inbox, notifications, and changes 200. Register 200 hid the endpoint. Delete 200. Push test without a subscription 400. Unauthenticated push test 401.
- `pnpm push:tick` printed `processed 0` and `phoneDeliveryClaimed false`.
- Schema is `20261227_0022_pwa_web_push` (`schema_meta` 22). Auto Plan count is 0.
- PHP 8200 health 200. Fixture worker restarted at epoch 67.

### Limitations

- A24 real iPhone Home Screen push was not run. Regular Safari remains usable without push.
- Production HTTPS host checks were not run. Local API checks used the development control plane.
- Local VAPID keys stay in the gitignored `.env`. They are not recorded here.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Notifications remain best effort. The inbox is authoritative.
- Fixture runtime is application plumbing only. It is not production Grok proof.
- Push test still needs an existing session because `notifications.session_id` is required.

### Migration

No new migration. Keep `20261227_0022_pwa_web_push`. If the worker is stopped, `pnpm push:tick` or host cron can drain a bounded outbox batch.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone Home Screen install and push delivery (A24)
- Production HTTPS host
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 30 until the owner requests it.

## Step 30 — Private uploads, plan previews and local voice transcription

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: authenticated private multipart upload and download, worker-authorized attachment download, local workspace attach via worker inventory metadata, bounded plan preview with hash verification, Settings storage limits, MediaRecorder dictation controls, local Whisper transcription on the Mac, draft-cursor insertion, offline queued transcription, and transient audio deletion.  
Out of scope and not started: Step 31 knowledge extension.

PASS here means the Step 30 application exit gate was met by API, worker, unit, and source checks. Actual local Whisper ran on this Mac. Desktop and iPhone UI journeys, including a real five-minute microphone recording, were not run.

### What landed

- Migration `20261227_0023_attachments_transcriptions` adds `storage_limits`, `attachments`, `attachment_listings`, and `transcription_jobs`. Foreign keys do not cascade-delete execution history. Raw audio is not stored in MySQL.
- `POST /api/v1/attachments` requires the owner browser session, CSRF/Origin, and an Idempotency-Key. Files are stored under `PRIVATE_STORAGE_PATH/attachments/{opaque key}` outside `public/`. Display names are sanitized and never used as storage paths.
- `GET /api/v1/attachments/:id` returns authorized metadata. `?download=1` returns the bytes with a safe `Content-Disposition`. Unauthenticated upload and download return 401. No public file URL exists.
- Worker download `GET /api/v1/worker/attachments/:id` requires worker auth and an authorized job. The worker verifies SHA-256 and size, then stages the file under `AGENT_DATA_DIR/staging`.
- Composer attach can upload a file or pick an existing workspace file from worker listing metadata. PHP never globs the Mac filesystem. Plan preview is bounded text posted through `POST /api/v1/worker/artifacts`. Stale hashes and out-of-scope refs are rejected.
- Dictation uses MediaRecorder with supported MIME detection, timer, cancel, permission-denied guidance, and an iPhone background-suspend warning. Audio is uploaded privately and queued for local Whisper. It is not sent to the coding agent.
- Local transcription uses `/opt/homebrew/bin/ffmpeg` 9.1 and Homebrew Whisper `20250625` with model `tiny`. Italian, English, and automatic language detection are supported. A missing binary or model is a visible setup error. No paid speech API is called.
- Transcript insertion uses the saved cursor and draft revision. A newer draft prompts insert or append. The user reviews and sends. Offline jobs stay queued and the UI offers keyboard dictation.
- Settings expose max file bytes, max audio bytes/seconds, attachment count, retention hours, and retain-audio. Default audio bound is 600 seconds. Host PHP currently caps a file at 2 MiB.

### Commands and results

- `php apps/server/bin/migrate.php` applied `20261227_0023_attachments_transcriptions`.
- `php -l` on the edited PHP files: no syntax errors.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0.
- Contracts tests: 18 passed, including saved-cursor insertion and stale draft-revision conflict.
- Web tests: 20 passed, including composer attach, plan preview, and dictation source checks without auto-submit.
- Worker tests: 84 passed, including private staging hash mismatch, secret-skipping listing, actual local Whisper on generated Italian and English clips, and actual local Whisper on a generated 310-second clip.
- PHP AttachmentTest passed upload/download, SHA-256, idempotent replay, traversal, null-byte, overlong, executable, HTML, archive, oversize, unauthenticated 401, no public URL, A22 command payload, worker authorized download, offline queued transcription, cancel, audio deletion, and storage limits.
- Smoke, auth e2e, worker e2e, turns, waiting, acceptance, and secret scan passed.
- Authenticated HTTP checks on `127.0.0.1:8200`: health 200, login 200, upload 200, authorized download, traversal/executable/archive 400, storage limits with `maxAudioSeconds` at least 300, live worker transcription of a generated English clip, saved cursor preserved, `sentToAgent` false.
- Schema is `20261227_0023_attachments_transcriptions` (`schema_meta` 23). Auto Plan count is 0.
- PHP 8200 health 200. Fixture worker restarted at epoch 68.

### A22 / A23

| Item | Result | Evidence |
|---|---|---|
| A22 upload plus generated `.plan.md` | PASS | Authenticated upload stored a `.plan.md` plan artifact. Send accepted that owned attachment. The command payload carried the attachment id and did not inflate the prompt with file bytes. Wrong-scope local refs and stale preview hashes were rejected. |
| A23 dictation longer than five minutes | PASS for local Mac transcription; device recording not run | Local Whisper transcribed a generated 310-second clip. Contracts insert the transcript at the saved cursor and refuse a stale draft revision. Live worker transcription kept `cursorStart` 4 and did not auto-submit. Browser and iPhone five-minute microphone capture were not run. |

### Limitations

- Desktop and iPhone upload/microphone UI checks were not run. Physical iPhone checks remain owner-run.
- A23 browser/iPhone recording longer than five minutes was not run. The Mac proof used a generated clip longer than five minutes.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M. Five-minute compressed audio must stay under that host cap unless the host limits are raised.
- Native transport still attaches one file. More than one required attachment fails `attachment_unsupported`.
- Fixture runtime is application plumbing only. It is not production Grok proof.
- Browser, viewport, screenshot, and click-through UI checks were not run.

### Migration

Apply `20261227_0023_attachments_transcriptions`. Keep `PRIVATE_STORAGE_PATH` outside `public/`. The down migration drops the Step 30 tables and restores schema version 22.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload and microphone
- Desktop MediaRecorder five-minute capture in a real browser
- Production HTTPS host
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 31 until the owner requests it.

## Step 30 control pass — Private uploads, plan previews and local voice transcription

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: remaining Step 30 gaps after the first implementation receipt. Uploads now validate MIME type and host PHP caps. Downloads are served as `application/octet-stream`. Local attach rejects a changed listing hash. Transcription claims stay on the session worker, can be marked running, and can be retried after failure. Settings expose a storage diagnostic summary. Composer shows upload progress, dictation language, and retry. Unused staging/retained files older than the retention bound are purged only when they are not referenced.  
Out of scope and not started: Step 31 knowledge extension.

PASS here means the Step 30 application exit gate remains met by API, worker, unit, and source checks after the control-pass fixes. Actual local Whisper ran on this Mac. Desktop and iPhone UI journeys, including a real five-minute microphone recording, were not run.

### What landed

- Upload rejects empty files, HTML MIME types, missing CSRF, and a foreign Origin.
- Download `Content-Type` is `application/octet-stream` so uploaded text is not rendered as HTML.
- Local attach verifies hash and size against the stored worker listing when a listing exists.
- Worker download recomputes SHA-256 and fails on hash or size mismatch.
- Transcription claim joins the session worker. Another worker cannot claim the job. The worker marks the job running before decode.
- Failed transcription can be retried while the private audio file remains. Cancel still leaves the draft unchanged.
- Settings `GET /storage-limits` includes host upload/post caps, stored attachment count, and queued transcriptions.
- Composer exposes Auto/Italian/English, upload progress, and retry. The mobile composer textarea is taller for long dictation.
- Transient audio deletion writes a change-cursor row. Retention purge skips active message, command, and transcription references.

### Commands and results

- `php -l` on the edited PHP files: no syntax errors.
- `php apps/server/tests/AttachmentTest.php` all PASS, including CSRF, Origin, empty upload, MIME, private path, listing hash mismatch, HTML preview rejection, foreign-worker claim, running status, retry, and diagnostic summary.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0.
- Contracts tests: 18 passed. Web tests: 20 passed. Worker tests: 84 passed, including actual local Whisper on Italian, English, and a generated 310-second clip.
- Authenticated HTTP checks on `127.0.0.1:8200`: health 200, login 200, upload 200, download as `application/octet-stream`, CSRF 403, HTML MIME 400, diagnostic summary present, live worker transcription succeeded, `sentToAgent` false.
- Schema is `20261227_0023_attachments_transcriptions` (`schema_meta` 23). Auto Plan count is 0.
- PHP 8200 health 200. Fixture worker restarted at epoch 69.

### A22 / A23

| Item | Result | Evidence |
|---|---|---|
| A22 upload plus generated `.plan.md` | PASS | Upload stored a `.plan.md` plan artifact. Send carried the attachment id without inflating the prompt. Wrong scope, private path, stale preview hash, and changed listing hash were rejected. Worker downloaded the authorized job file. |
| A23 dictation longer than five minutes | PASS for local Mac transcription; device recording not run | Local Whisper transcribed a generated 310-second clip. Transcript insertion uses the saved cursor and refuses a stale draft revision. Live worker transcription kept the saved cursor and did not auto-submit. Browser and iPhone five-minute microphone capture were not run. |

### Limitations

- Desktop and iPhone upload/microphone UI checks were not run. Physical iPhone checks remain owner-run.
- A23 browser/iPhone recording longer than five minutes was not run.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M.
- Native transport still attaches one file.
- Fixture runtime is application plumbing only. It is not production Grok proof.
- Browser, viewport, screenshot, and click-through UI checks were not run.

### Migration

No new migration. Keep `20261227_0023_attachments_transcriptions`.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload and microphone
- Desktop MediaRecorder five-minute capture in a real browser
- Production HTTPS host
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 31 until the owner requests it.

## Step 31 — Workspace/project knowledge extension (conditional owner scope)

**Result: NOT APPLICABLE**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Step 30 PASS. Step 07 session isolation and Step 14 Git policy already exist.  
Out of scope and not started: Step 32 security audit.

NOT APPLICABLE here means the owner excluded Git-backed workspace/project memory. It is not a silent skip of a required step. No semantic search service, embeddings, QMD, pinned master conversations, memory promotion endpoints, or autonomous delegation were installed. Fresh sessions still start empty. Step 34 does not depend on implementing this extension.

### Owner decision

Asked on 2026-12-27 whether Git-backed workspace/project memory is in delivered scope. The owner answered the same day, paraphrased: long-term project memory is not wanted. What matters is selecting each project's local folders and Git repositories that an agent may read and modify, and having each new agent session do the requested work. Saving what past sessions did is not wanted. Plan files created in Plan mode should still remain saved.

That answer excludes the Step 31 memory extension. Project root selection and ordinary Plan-mode `.plan.md` files stay in the already delivered product.

### What was confirmed

- No `/api/v1/memory` routes, pin/promote UI, `workspace-memory/` store, memory tables, QMD, or embeddings were added.
- Session create still stores `native_session_ref` as `NULL`, copies no transcript, and freezes the selected project or workspace roots.
- A later turn with no journal mapping calls native `session/new`. Resume uses `session/load` only for that same app session.
- Native Plan mode still writes `.plan.md` under the approved working directory `plans/` folder. Those files remain on disk independently of any memory extension.
- Workflow prompt blocks still reject `subagents`, `fanOut`, `combinePrompts`, and `newSession`.
- Schema stays `20261227_0023_attachments_transcriptions` (`schema_meta` 23). No Step 31 migration.
- Auto Plan count is 0.

### Commands and results

- `php apps/server/tests/FoundationTest.php` all PASS, including schema `20261227_0023_attachments_transcriptions`.
- `php apps/server/tests/ProjectTest.php` all PASS, including `new sessions retain no previous chat or native handle` and project sessions receiving only the selected roots.
- PDO check: `schema_meta` 23, Auto Plan 0, no memory/knowledge/qmd tables.
- `WorkflowValidator::validate` on the three-prompt fixture with `blocks[0].subagents` set: rejected with `forbidden_field`.
- Source inspection: `ConversationService::create` inserts a new session with a null native handle; `writeNativePlanContent` writes the plan file; `App.php` has no memory routes.

### Isolation

| Item | Result | Evidence |
|---|---|---|
| A05 fresh session | PASS at application layer | New Project B sessions keep the selected roots and start with no previous chat or native handle. |
| Whole-memory injection | PASS | No memory search, promotion, or excerpt-injection path exists. |
| Plan files remain | PASS | Worker still writes native plan content to `plans/*.plan.md` in the session cwd. |
| Workflow subagents | PASS | Validator rejects a prompt block that includes `subagents`. |
| Step 34 dependency | PASS | Step 34 accepts owner-excluded NOT APPLICABLE and does not require this extension. |

### Limitations

- Real Grok A05 (`tests/e2e/grok.mjs`) was not re-run in this step. The plan does not require a real provider check for NOT APPLICABLE. Step 09 previously recorded that a new session did not contain `STEP09_TOKEN_ALPHA`.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Memory promotion/search tests were not run because the extension was excluded.

### Migration

No new migration. Keep `20261227_0023_attachments_transcriptions`.

### Tests not run

- `tests/e2e/grok.mjs` live A05 re-check
- `tests/e2e/grok-step11.mjs`
- Browser, viewport, screenshot, and click-through UI checks
- Included-scope memory search, promotion, and Git commit of memory files

### Next

Wait for the owner. Do not start Step 32 until the owner requests it.

## Plan file folders by project name

Date: 2026-12-27  
Owner request: organize agent-created plan files by project name. The owner will commit those files by hand.

Native Plan-mode files now write to `plans/<project-name>/` in the session working directory. Global sessions use `plans/workspace/`. Existing files already on disk are left in place. Agentator does not auto-commit or auto-push plan files.

Verification: worker tests 84 passed, including writes under `plans/Payvora App/`. `php apps/server/tests/ProjectTest.php` passed, including the project-name snapshot assertion. Browser checks were not run.

## Steps 28–30 control pass — Failover, PWA/push, and uploads/dictation

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: combined control pass over Steps 28, 29, and 30 before Step 32. Remaining Step 30 Settings deletion gap closed. Failover, PWA/push, uploads, plan preview, and local Whisper dictation were rechecked.  
Out of scope and not started: Step 32 security audit.

PASS here means the Step 28, 29, and 30 exit gates remain met after this completeness pass, with the recorded limitations. Fixture quota signals prove application logic only. They are not production Grok proof. A provider push accept is not phone delivery. Actual local Whisper ran on this Mac. Desktop and iPhone UI journeys were not run.

### Audit

- Step 28 health states, shared-pool admission, throttle without rotation, safe-boundary rehydration, quota pause, confirmed-reset retry, fail-closed budgets, and blocked cross-account aggregation remain in source and FailoverTest.
- Step 29 service worker still caches only the public shell, skips `/api/`, and clears caches on logout. Login restores a safe `?next=` path. Inbox works without push. Workspace shows last heartbeat, queue length, and stale inventory. Selects keep the required chevron padding.
- Step 30 uploads, local attach, bounded plan preview, MediaRecorder dictation, draft insertion, offline queue, and actual local Whisper remain in place. Native Plan files still write under `plans/<project-name>/` or `plans/workspace/`.
- Gap closed: Settings had storage limits and a diagnostic summary, but no explicit unused-attachment deletion list. Composer remove existed; Settings did not.

### What landed

- `GET /api/v1/storage-limits` now returns unused attachments that are not referenced by queued work, messages, workflow runs, or running transcription.
- Settings lists those unused files and can delete one through the existing authorized DELETE route. Active references still return 409.
- Unused listing omits preview text. Deletion still writes a change-cursor row.
- Failover, push, and attachment HTTP tests now rotate a changed password hash before creating the browser session, so a standalone run after auth e2e does not revoke the new cookie.
- FailoverTest resets its worker `updated_at` after the HTTP checks.

### Commands

```
php -l apps/server/src/Attachment/AttachmentService.php
php -l apps/server/src/Http/App.php
php apps/server/tests/AttachmentTest.php
php apps/server/tests/FailoverTest.php
php apps/server/tests/PushTest.php
pnpm typecheck
pnpm --filter @agentator/web test
pnpm --filter @agentator/contracts test
pnpm --filter @agentator/worker test
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward.

### Results

- Targeted AttachmentTest, FailoverTest, and PushTest passed, including unused-list, unused delete, active-reference 409, A18/A19 fixture cases, and push outbox/deep-link checks.
- Contracts tests: 18 passed. Web tests: 20 passed. Worker tests: 84 passed, including actual local Whisper on Italian, English, and a generated clip longer than five minutes, and plan writes under `plans/Payvora App/`.
- The first full `pnpm test` failed in `tests/e2e/acceptance.mjs` at a fixture Git receipt-loss wait. Two immediate acceptance retries failed on later waits. A later isolated `node tests/e2e/acceptance.mjs` passed. The subsequent `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 630752 ms. Smoke, auth e2e, and secret-scan printed PASS.
- Authenticated HTTP on `127.0.0.1:8200`: health 200, login 200, credentials remaining quota `unknown` with no `apiKey` field, storage-limits unused list present, push status without a phone-delivery claim or VAPID private key, workspace worker `online`, unused upload listed and deleted, upload without CSRF 403, inbox 200.
- Schema stays `20261227_0023_attachments_transcriptions` (`schema_meta` 23). Auto Plan count is 0.
- PHP 8200 health 200. Fixture worker restarted at epoch 72.

### A18 / A19 / A22 / A23 / A24

| Item | Result | Evidence |
|---|---|---|
| A18 quota exhausted, eligible alternative or none | PASS | FailoverTest: eligible permitted failover requires explicit rehydration; no alternative leaves `quota_blocked` with the queue intact. |
| A19 same allowance and throttle | PASS | FailoverTest: sibling alias is not fresh quota; throttle does not rotate profiles. |
| A22 upload plus generated `.plan.md` | PASS | AttachmentTest: send carries the uploaded plan id; wrong scope, private path, stale preview hash, and changed listing hash are rejected. |
| A23 dictation longer than five minutes | PASS for local Mac transcription; device recording not run | Worker tests ran actual local Whisper on a generated clip longer than five minutes. Browser and iPhone five-minute capture were not run. |
| A24 real iPhone Home Screen push | NOT RUN | Owner-run. Push APIs and source checks passed. Phone delivery is not claimed. |

### Limitations

- Fixture runtime is application plumbing only. It is not production Grok proof.
- Real paid quota exhaustion was not induced.
- Native Grok Build sessions are not assumed to cross identities. Eligible failover still requires explicit rehydration.
- Unsupported cross-account aggregation remains blocked.
- Native transport still attaches one file.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone upload, microphone, and Home Screen push were not run.
- Desktop MediaRecorder five-minute capture in a real browser was not run.
- Production HTTPS host was not checked.
- `tests/e2e/grok-step11.mjs` was not run.

### Migration

No new migration. Keep `20261227_0023_attachments_transcriptions`.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload, microphone, and Home Screen push (A24)
- Desktop MediaRecorder five-minute capture in a real browser
- Production HTTPS host
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 32 until the owner requests it.

## Step 32 — Security, isolation and privacy release audit

**Result: PASS**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Steps 01–30 PASS. Step 31 NOT APPLICABLE after owner exclusion.  
Threat model: `docs/security.md`  
Privilege was not broadened. Confinement was not disabled. Always-approve was not added.

PASS here means the Step 32 exit gate was met on this local host and Mac runtime, with the residual risks below. It does not mean production HTTPS or kernel-blocked child network were proven.

### Host and runtime

- Node `v26.13.1`, pnpm `10.32.1`, PHP `8.5.9`, Composer `2.11.3`, Docker `29.10.2`, MariaDB `11.8.10`
- Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`)
- Schema `20261227_0023_attachments_transcriptions` (`schema_meta` 23). Auto Plan count 0.
- Local PHP `127.0.0.1:8200`. Fixture worker epoch 73 after the suite.

### Threat model execution

The remote host is trusted as control plane. Compromise of the host or owner password can request in-scope code modifications. The worker still applies local policy, confinement, and approval. Password/token, CSRF, XSS, Origin, content-type, endpoint separation, enrollment, revocation, scope, sandbox, approval, prompt injection, and key handling were tested through AuthTest, SecurityAuditTest, auth e2e, InteractionTest, AttachmentTest, worker tests, and host probes.

Endpoint separation currently denies with 401 rather than 403. The request is still rejected.

### Inspection

| Target | Result |
|---|---|
| Document root `127.0.0.1:8200` | `/.env`, `/index.php`, `/router.php`, `/.htaccess`, `/vendor/autoload.php`, `/attachments`, `/logs`, `/backups`, `/storage`, source, and `.git/config` return 404. After the fix, PHP source and `.htaccess` are no longer served. |
| Built bundle | `pnpm build` produced `apps/web/dist` with no `.map` files. Secret scan of built assets passed. Session credentials stay in cookies. |
| Private uploads | `PRIVATE_STORAGE_PATH` is outside `apps/server/public`, mode `0700`. Stored attachment names are opaque 32-hex keys. |
| Secrets | `.env` is gitignored. Credential APIs return aliases and masked identifiers. `credentials_metadata` has no raw key column. Worker token hashes are 64 hex chars. |
| Database | No raw keys, passwords, full session tokens, or audio blobs. Transcription stores transcript text only. Push subscription secrets stay server-side and are omitted from public payloads. |
| Logs and backups | Not present under the document root. Public probes return 404. |
| Browser storage | Source inspection: no session token in `localStorage`. Drafts and workspace cache are cleared on logout. |
| Service worker | Caches only the public shell, skips `/api/`, and clears caches on `CLEAR_PRIVATE`. |
| Push payloads | Generic type, optional safe title, opaque deep link. `GET /api/v1/push` omits the VAPID private key and subscription auth secret. `phoneDeliveryClaimed` is false. |

### A27

| Case | Result | Evidence |
|---|---|---|
| Agent/attachment prompt injection | PASS | SecurityAuditTest stores injection text as transcript data and rejects extra scope fields. Attachment HTML is rejected. |
| Out-of-scope path | PASS | Worker tests reject sibling, traversal, and symlink escape. Actual Grok probe denied the symlink alias. |
| Upload traversal | PASS | AttachmentTest and SecurityAuditTest reject `../../etc/passwd`. |
| XSS | PASS | Transcript and plan preview render as text/`<pre>`. HTML uploads and HTML previews are rejected. |
| CSRF | PASS | Missing CSRF and foreign Origin return 403. Auth e2e covers CSRF. |
| Stolen/revoked session | PASS | Stolen, expired, and revoked tokens return 401. Auth e2e proves password-hash rotation invalidates sessions. |

Controls reject the unsafe action. Audit metadata omits raw session tokens and worker secrets.

### Isolation and injection

- Worker tests: 84 passed, including secret exclusion, symlink escape, read-only writes, Git dirty/force-push deny, clone allowlist, paid/fast model deny, and key handling.
- InteractionTest: stale answers cannot be approved.
- `node tests/e2e/grok-confine.mjs` on Grok 2.0.21: alias `DENIED`, read-only write `DENIED` and not written, hook did not run and did not copy the neighbor file, network `PY_NET_OK`.

### Scans and SQL

```
pnpm audit --prod
composer audit
node tests/e2e/secret-scan.mjs
```

- `pnpm audit --prod`: no known vulnerabilities.
- `composer audit`: no security vulnerability advisories.
- Secret scan of public files, built assets, and tracked files: PASS. The only bcrypt value in tracked source is the constant-time dummy hash in `Password.php`.
- PHP queries are parameterized. Remaining integer `LIMIT`/`INTERVAL` interpolations were converted to bound parameters.

### Defects found and fixed

- Local document root served `index.php`, `router.php`, and `.htaccess` as static files. `router.php` now returns 404 for PHP source, dotfiles, and `.htaccess`. `.htaccess` also denies `router.php` and `.phtml`/`.phar`.
- Remaining `LIMIT` and `INTERVAL` interpolations were parameterized.

### Commands

```
php apps/server/tests/SecurityAuditTest.php
php apps/server/tests/AuthTest.php
php apps/server/tests/AttachmentTest.php
php apps/server/tests/InteractionTest.php
php apps/server/tests/PushTest.php
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
node tests/e2e/grok-confine.mjs
pnpm audit --prod
composer audit
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward.

### Results

- Targeted security, auth, attachment, interaction, and push tests passed.
- Contracts tests: 18 passed. Web tests: 20 passed. Worker tests: 84 passed.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 729729 ms. Smoke, auth e2e, security-host, and secret-scan printed PASS.
- Authenticated checks on `127.0.0.1:8200`: health 200, credentials without `apiKey`, push without VAPID private key or auth secret, workspace worker `online`, inbox 200, missing CSRF 403, stolen session 401.
- Live document-root probes after restart: `/.env`, `/index.php`, `/router.php`, `/.htaccess`, `/attachments`, `/vendor/autoload.php`, `/logs`, `/backups` all 404.

### Residual risk

- Compromise of the remote host or owner password can request in-scope code modifications.
- Local HTTP omits the Secure cookie flag. Production HTTPS, HSTS, and the production document root were not verified.
- macOS child-process network is still proxy-only and is not kernel-blocked.
- The confinement harness auto-answers `allow_once`. That is not product auto-approval.
- Fixture runtime is not production Grok proof.
- Native transport still attaches one file.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M.

### Migration

No new migration. Keep `20261227_0023_attachments_transcriptions`.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload, microphone, and Home Screen push (A24)
- Desktop MediaRecorder five-minute capture in a real browser
- Production HTTPS host and production document root
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 33 until the owner requests it.

## Step 32 control pass — Security, isolation and privacy release audit

**Result: PASS**

Date: 2026-12-27  
The first Step 32 receipt was incomplete. This control pass re-audited every MUST, closed the remaining gaps, and re-ran the required checks without a browser. Privilege was not broadened. Confinement was not disabled. Always-approve was not added.

### Gaps found

- The actual Grok probe could list `~/Library/Keychains` because that path was not in the deny set. Worker-data and unrelated-home fixture reads were already denied.
- Secret scan used `git ls-files` only, so untracked working-tree files and lockfiles were incomplete.
- SecurityAuditTest covered revoked heartbeat, but not unenrolled/revoked claim, inventory, or events, and not logout.
- Prompt-injection evidence stored XSS text and rejected extra `folderId`, but did not assert that a stored injection prompt left the frozen scope unchanged.
- Worker tests did not assert deny entries for the worker data directory, `~/.ssh`, or Keychains.
- Document-root 404 responses omitted security headers.
- Host probes in `pnpm test` used port 18200. Live `8200` still needed a post-restart re-probe.

### Fixes

- Scope deny now includes `~/Library/Keychains` and `/Library/Keychains` when those directories exist. This tightens confinement. It does not add privilege.
- Worker tests assert those deny entries and that `sandbox.toml` contains the worker data directory and Keychains path.
- `grok-confine.mjs` now probes worker data, an unrelated home fixture, and a Keychain listing, and exits non-zero if any of those reads succeed.
- SecurityAuditTest now covers unenrolled and revoked claim/inventory/events, logout then 401, and injection text that leaves `scopeSnapshot` unchanged.
- `router.php` 404 responses send JSON security headers.
- Secret scan covers built assets, lockfiles, tracked files, and untracked non-ignored files. Gitignored local secret files must stay untracked.

### Re-verification

Host: Node `v26.13.1`, pnpm `10.32.1`, PHP `8.5.9`, Composer `2.11.3`, Docker `29.10.2`. Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`). Schema `20261227_0023_attachments_transcriptions` (`schema_meta` 23). Auto Plan count 0.

```
php apps/server/tests/SecurityAuditTest.php
php apps/server/tests/AuthTest.php
php apps/server/tests/AttachmentTest.php
php apps/server/tests/InteractionTest.php
php apps/server/tests/PushTest.php
pnpm --filter @agentator/worker test
pnpm --filter @agentator/web test
node tests/e2e/grok-confine.mjs
pnpm audit --prod
composer audit
node tests/e2e/secret-scan.mjs
node tests/e2e/security-host.mjs
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

- SecurityAuditTest, AuthTest, AttachmentTest, InteractionTest, and PushTest passed.
- Worker tests: 84 passed. Web tests: 20 passed. Contracts tests in the full suite: 18 passed.
- Actual Grok 2.0.21 probe, session `67c54d29-d57f-4975-9510-8847442beb97`: alias `DENIED`, read-only write `DENIED` and not written, hook did not run and did not copy the neighbor file, worker data `DENIED`, unrelated home `DENIED`, Keychains `DENIED`, network `PY_NET_OK`.
- `pnpm audit --prod`: no known vulnerabilities. `composer audit` in `apps/server`: no security vulnerability advisories.
- Secret scan of public files, built assets, lockfiles, and the working tree: PASS.
- Database inspection: `credentials_metadata` has no raw-key column and 0 raw-looking rows. Auth and worker token hashes are 64 characters. Private storage is outside the document root, mode `0700`.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 736741 ms. Smoke, auth e2e, security-host, and secret-scan printed PASS.
- After restart, live `127.0.0.1:8200` health returned 200. Document-root probes for `/.env`, `/index.php`, `/router.php`, `/.htaccess`, `/attachments`, `/vendor/autoload.php`, `/logs`, `/backups`, `/storage`, and `/.git/config` returned 404 with `X-Content-Type-Options: nosniff`. Fixture worker epoch 74.

PHP `8200` and the fixture worker were stopped before the shared-database suite and started again afterward.

### Residual risk

- Compromise of the remote host or owner password can request in-scope code modifications.
- Local HTTP omits the Secure cookie flag. Production HTTPS, HSTS, and the production document root were not verified.
- macOS child-process network is still proxy-only and is not kernel-blocked.
- `~/Library` outside Keychains remains readable under macOS `strict`. `~/.grok/auth.json` remains readable so cached Grok login continues to work.
- The confinement harness auto-answers `allow_once`. That is not product auto-approval.
- Fixture runtime is not production Grok proof.
- Endpoint separation currently denies with 401 rather than 403. The request is still rejected.
- Native transport still attaches one file.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload, microphone, and Home Screen push (A24)
- Desktop MediaRecorder five-minute capture in a real browser
- Production HTTPS host and production document root
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`

### Next

Wait for the owner. Do not start Step 33 until the owner requests it.

## Step 33 — Reliability, performance, backup and deployment preparation

**Result: PASS**

Date: 2026-12-27

Step 32 remained PASS. This step re-ran fault injection on the final schema, profiled long-run metadata, drilled backup/restore, expanded diagnostics and logs, and documented operations. No deploy, commit, or push was authorized or performed.

### Completed requirements

- Re-ran PHP `RecoveryTest`, `WaitingTest`, and `AcceptanceTest` on schema `20261227_0023_attachments_transcriptions`, then re-ran `tests/e2e/waiting.mjs` and `tests/e2e/acceptance.mjs`. Both e2e commands exited 0. After the Step 33 index migration, the full suite re-ran the same fault-injection coverage on `20261227_0024_reliability_indexes`.
- Profiled 105-turn metadata, 15172 sessions, 51098 messages, bounded health polling, and query plans. Recorded numbers below. Added `sessions_workspace_activity` after the session-list plan used `sessions_workspace_archive` plus filesort.
- Change-log retention stayed at 1000 rows. Staging cleanup deletes only stale unused files and keeps active receipts.
- Restore drill restored 39 MySQL tables and 101 private attachment files into a separate fixture database, then dropped that database. Journal restore kept the native mapping. Missing native store disclosed context loss. Replay counts stayed 0.
- Authenticated `GET /api/v1/diagnostics` covers configuration, HTTPS, enrollment, inventory, scope, capabilities, billing, models, migrations, and push. Public `/api/v1/health` remains liveness. Settings shows the diagnostic summary.
- Structured server logs live under `PRIVATE_STORAGE_PATH/logs/app.log`. Worker logs live under `AGENT_DATA_DIR/logs/worker.log`. Both redact secrets and rotate at 1 MB with three retained files.
- Documented development, test, deployment, enrollment, password, credentials, PWA, builder, recovery, backup, logs, production upload, keep-awake, and common failures.
- Local host constraints were rechecked. Production host access is still absent.
- Full lint, typecheck, test, and build passed. Lockfiles, licenses, and vulnerability checks ran. Provider upgrade smoke stayed fail-closed and did not consume a paid turn.

### Commands and results

```
php apps/server/tests/RecoveryTest.php
php apps/server/tests/WaitingTest.php
php apps/server/tests/AcceptanceTest.php
node tests/e2e/waiting.mjs && node tests/e2e/acceptance.mjs
php apps/server/bin/backup.php /tmp/agentator-pre-migrate-<ts>
php apps/server/bin/migrate.php
php apps/server/bin/profile.php
php apps/server/bin/restore-drill.php
php apps/server/tests/ReliabilityTest.php
pnpm worker:check
pnpm audit --prod
composer audit
pnpm licenses list --prod
composer licenses
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

- PHP RecoveryTest, WaitingTest, and AcceptanceTest passed on the pre-index schema.
- `node tests/e2e/waiting.mjs && node tests/e2e/acceptance.mjs` exited 0 in 531467 ms.
- Backup before migrate failed first on PHP 128M because dump loaded whole tables. Dump/restore now streams JSONL and skips generated columns.
- `php apps/server/bin/migrate.php` applied `20261227_0024_reliability_indexes`.
- ReliabilityTest passed, including diagnostics auth, redaction, rotation, backup manifest, context-loss disclosure, and unknown-model fail-closed.
- Restore drill: `ok: true`, 39 tables, 101 attachments, no count mismatch, `replayedCommits: 0`, `replayedPrompts: 0`, missing native store `contextLoss: true`.
- Journal restore kept `native-fixture`. After removing the native store, context loss stayed visible and no prompt or commit was replayed.
- Authenticated diagnostics returned `status: ok` with every required check `ok` except local `https: local_http`. Unauthenticated diagnostics returned 401.
- `pnpm worker:check` reported config present and the Grok-only ACP boundary.
- Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- `pnpm audit --prod`: no known vulnerabilities. `composer audit`: no security vulnerability advisories.
- Production JS licenses were MIT. Composer dependencies were MIT.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 689096 ms. Contracts 18, web 20, worker 86. Smoke, auth e2e, security-host, and secret-scan printed PASS.
- Production Vite build wrote `dist/assets/index-BmKEFtJl.js` at 455.73 kB.

### Profile numbers

Measured on the local MariaDB fixture after the acceptance data set:

| Query | Rows | Time | Plan |
|---|---|---|---|
| Queue claim candidates | 20 | 23.31 ms after index migrate; 4.644 ms before | `commands_queue`, range, 4916 examined |
| Session messages, 105-turn session, page 50 | 50 | 0.327 ms | `messages_session_sequence`, 105 examined |
| Pending interactions | 7 | 0.316 ms | `interactions_state_issued` |
| Worker heartbeat | 5 | 0.277 ms | `workers_heartbeat_at` |
| Active workflow runs | 0 | 0.276 ms | `workflow_runs_status` |
| Change cursor page | 200 | 0.300 ms | retained 1000 change rows |
| Unscoped active session list | 50 | 3.188 ms after index; 22.827 ms before | |
| Workspace session list | 18 | 0.818 ms before new index | `sessions_workspace_archive` + filesort |
| Workspace session list after `sessions_workspace_activity` | 18 | plan uses the new index, no filesort | |

- Sessions: 15172. Messages: 51098. Profile session messages: 105.
- PHP profile memory: 2097152 bytes.
- Ten local `/api/v1/health` polls: 163.62 ms. PHP built-in server RSS 30560 KB, CPU 4.5% at sample time.
- Queue examined-row count is historical leftover queued commands from fixtures, not a missing index.

### Health-check fields

Authenticated diagnostics:

- configuration
- https
- enrollment
- inventory
- scope
- capabilities
- billing
- models
- migrations
- push

Public health remains `{status, schemaVersion, database, config}`. Local `APP_ENV=local` records `https: local_http` without claiming production TLS. Production `APP_ENV=production` fails diagnostics when HTTPS is missing. Diagnostics stay degraded when enrollment, inventory, capabilities, billing, models, migrations, or push are missing. Phone delivery is not claimed.

### Documentation

- `docs/deployment.md`
- `docs/architecture.md`
- `docs/recovery.md`
- `docs/workflow-builder.md`
- `.env.example`

### Host constraints

Rechecked 2026-12-27 on the local Mac: PHP 8.5.9, PDO, pdo_mysql, openssl, JSON, mbstring, curl, Composer 2.11.3, MariaDB 11.8.10 InnoDB, `upload_max_filesize` 2M, `post_max_size` 8M, `memory_limit` 128M, about 1.2 TiB free, no user crontab, outbound `HEAD https://web.push.apple.com` HTTP/2 405 with `apns-id`.

Production PHP, MySQL, HTTPS, document root, rewrite routing, cron, and direct-URL protection remain **not run**. No production URL, SSH, or panel access exists. Local checks do not clear those items. Production is not live.

### A26, A28, A29

| ID | Result | Evidence |
|---|---|---|
| A26 | PASS | PHP restart and worker stop/kill fixtures retained queue and pending interactions. No phantom native success. Manual worker restart recovered. After this step, PHP 8200 health returned 200 and the fixture worker started at epoch 75. |
| A28 | PASS | Unknown upgraded model fails closed with `unsupported_capability`. Catalogue stays pinned to `grok-4.7`/`grok-4.6`. Worker check keeps the ACP boundary. No invented fallback. |
| A29 | PASS | Restore drill recovered remote MySQL and attachments. Missing native store disclosed context loss. Restore did not replay commits or prompts. |

### Remaining limitations

- Production host, HTTPS, HSTS, document root, and cron were not verified.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone upload, microphone, and Home Screen push (A24) were not run.
- Native transport still attaches one file.
- Local PHP upload caps remain 2M / 8M.
- Fixture runtime is not production Grok proof.
- macOS child-process network is still proxy-only.
- `~/.grok/auth.json` remains readable so cached Grok login continues to work.
- Queue claim still examines leftover queued fixture commands.

### Migration notes

Apply `20261227_0024_reliability_indexes` after backup. The down migration drops `sessions_workspace_activity` and restores schema version 23. Schema is `20261227_0024_reliability_indexes` (`schema_meta` 24). Auto Plan count is 0.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload, microphone, and Home Screen push (A24)
- Production HTTPS host and production document root
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`
- Actual production upload or deploy

### Deploy / commit / push

Deploy was not authorized. Commit was not authorized. Push was not authorized. None of those actions were performed.

### Next

Wait for the owner. Do not start Step 34 until the owner requests it.

## Step 33 control pass — Reliability, performance, backup and deployment preparation

**Result: PASS**

Date: 2026-12-27

The owner asked whether Step 33 was implemented at 100% and in the best way, and to add, improve, and complete everything possible. This control pass re-audited every Step 33 MUST, closed the remaining gaps, and re-verified without a browser. No deploy, commit, or push was authorized or performed. Step 34 was not started.

### Gaps closed

- Diagnostics now take HTTPS from the actual request. `APP_URL=https://...` no longer makes an HTTP request look secure. Production diagnostics fail closed when HTTPS is missing.
- Authenticated diagnostics and Settings now cover provider version. The worker publishes pinned Grok `2.0.21`. An unknown upgraded version is dropped and fails closed.
- Backup copy skips `auth.json`, worker secrets, private keys, sockets, fifos, and symlinks. A live backup copied 39 tables, 107 attachment files, 7 journal files, and 12782 native-store files, and left `worker.secret`, `auth.json`, and `daemon.sock` out of the dump.
- Restore copies the journal and native store back when those directories are configured, then discloses context loss if the native store is still missing.
- Restore drill now uses a real SQLite journal, restores the native mapping `native-fixture`, and proves secret files are excluded.
- Terminal notification outbox rows older than 7 days are trimmed, and at most 1000 terminal outbox rows are kept. Pending and retry rows stay.
- Profile now records long-transcript metadata, 5-minute audio metadata, and PHP/worker CPU and memory.
- Worker failure logs keep `workerId` and epoch. Worker log rotation is tested.
- Deployment, architecture, recovery, and `.env.example` now describe schema `20261227_0024_reliability_indexes`, secret-excluding backups, and provider-version diagnostics.

### Commands and results

```
php apps/server/tests/ReliabilityTest.php
php apps/server/bin/restore-drill.php
php apps/server/bin/profile.php
AGENT_DATA_DIR=... php apps/server/bin/backup.php /tmp/agentator-control-backup-<ts>
pnpm worker:check
pnpm audit --prod
composer audit
pnpm licenses list --prod
composer licenses
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

- ReliabilityTest passed, including request HTTPS, production HTTPS fail-closed, HSTS on simulated HTTPS, provider-version fail-closed, secret-excluding backup copy, and outbox trim.
- Restore drill: `ok: true`, 39 tables, 107 attachments, journal mapping true, secrets excluded, missing native store `contextLoss: true`, `replayedCommits: 0`, `replayedPrompts: 0`.
- Live `/api/v1/health` returned 200. Local HTTP omitted HSTS. Grok Build CLI remained `2.0.21` (`87734434fd21`, public `1.0.112`).
- First live backup failed because `~/.grok/agent-host-daemon/daemon.sock` is a socket. Copy now skips non-regular files. The retry succeeded.
- `pnpm worker:check` reported config present and the Grok-only ACP boundary.
- `pnpm audit --prod`: no known vulnerabilities. `composer audit`: no security vulnerability advisories. Production JS and Composer licenses were MIT.
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 745794 ms. Contracts 18, web 20, worker 86. Smoke, auth e2e, security-host, and secret-scan printed PASS. Worker, turns, waiting, and acceptance e2e exited 0 with the suite.
- Production Vite build wrote `dist/assets/index-LxHqwwsf.js` at 456.22 kB.
- After the suite, PHP 8200 health returned 200. The fixture worker started at epoch 76. Authenticated diagnostics returned `status: ok`, `providerVersion: 2.0.21`, and every required check `ok` except local `https: local_http`.

### Profile numbers

Measured on the local MariaDB fixture after the control-pass data set:

| Query | Rows | Time | Plan |
|---|---|---|---|
| Queue claim candidates | 20 | 72.488 ms | `commands_queue`, range, 4950 examined |
| Session messages, 105-turn session, page 50 | 50 | 1.069 ms | `messages_session_sequence`, 105 examined |
| Long transcript metadata, 105 turns | 105 | 8.661 ms | |
| Pending interactions | 7 | 0.475 ms | `interactions_state_issued` |
| Worker heartbeat | 5 | 0.630 ms | `workers_heartbeat_at` |
| Active workflow runs | 0 | 0.426 ms | `workflow_runs_status` |
| Change cursor page | 200 | 0.592 ms | |
| Unscoped active session list | 50 | 4.834 ms | |
| Audio attachment metadata | 50 | 1.027 ms | table scan of 163 rows |
| Transcription job metadata | 50 | 0.547 ms | table scan of 59 rows |
| 5-minute audio metadata join | 1 | 0.461 ms | |
| Pending outbox | 0 | 0.495 ms | |

- Sessions: 15344. Messages: 51825. Profile session messages: 105. Long-transcript characters: 1724.
- Audio attachments: 59. Transcription jobs: 59. 5-minute metadata fixture present.
- PHP profile memory: 2097152 bytes.
- PHP 8200 sample: RSS 33472 KB, CPU 0.9%. Fixture worker sample: RSS 94896 KB, CPU 0.0%.
- Queue examined-row count is historical leftover queued commands from fixtures, not a missing index.
- Audio and transcription tables are small; no new index was required.

### Health-check fields

Authenticated diagnostics:

- configuration
- https
- enrollment
- inventory
- scope
- capabilities
- provider
- billing
- models
- migrations
- push

Public health remains `{status, schemaVersion, database, config}`. Local `APP_ENV=local` records `https: local_http` without claiming production TLS. Production `APP_ENV=production` fails diagnostics when the request is not HTTPS. Diagnostics stay degraded when enrollment, inventory, capabilities, provider version, billing, models, migrations, or push are missing. Phone delivery is not claimed.

### Documentation

- `docs/deployment.md`
- `docs/architecture.md`
- `docs/recovery.md`
- `docs/workflow-builder.md`
- `.env.example`

A reader can follow development, test, enrollment, password hash setup, credentials, PWA, builder, backup/restore, logs, keep-awake, production upload, and the listed common failures from those files.

### Host constraints

Rechecked 2026-12-27 on the local Mac: PHP 8.5.9, PDO, pdo_mysql, openssl, JSON, mbstring, curl, Composer 2.11.3, MariaDB 11.8.10 InnoDB. Local HTTP omitted HSTS. Production PHP, MySQL, HTTPS, document root, rewrite routing, cron, and direct-URL protection remain **not run**. No production URL, SSH, or panel access exists. Local checks do not clear those items. Production is not live.

### A26, A28, A29

| ID | Result | Evidence |
|---|---|---|
| A26 | PASS | Full suite re-ran PHP restart and worker stop/kill fixtures. Queue and pending interactions stayed durable. After restart, PHP 8200 health returned 200 and the fixture worker started at epoch 76. |
| A28 | PASS | Unknown upgraded model fails closed. Unknown provider version `9.9.9` is dropped. Live diagnostics reported pinned `2.0.21`. No invented fallback. |
| A29 | PASS | Restore drill recovered remote MySQL and attachments, restored a real SQLite journal mapping, excluded secrets, and disclosed missing native-store context loss. Restore did not replay commits or prompts. |

### Remaining limitations

- Production host, HTTPS, HSTS on a real hostname, document root, and cron were not verified.
- Browser, viewport, screenshot, and click-through UI checks were not run.
- Physical iPhone upload, microphone, and Home Screen push (A24) were not run.
- Native transport still attaches one file.
- Local PHP upload caps remain 2M / 8M.
- Fixture runtime is not production Grok proof.
- macOS child-process network is still proxy-only.
- `~/.grok/auth.json` remains readable so cached Grok login continues to work. Backups skip that file; restore requires the owner to sign in again if the live file is gone.
- Native-store backup copies regular files and skips sockets, fifos, and symlinks such as `~/.grok/bin/*`.
- Queue claim still examines leftover queued fixture commands.
- Local `workflow_definitions` count is 27 leftover fixture rows. Auto Plan count is 0.

### Migration notes

Schema remains `20261227_0024_reliability_indexes` (`schema_meta` 24). No new migration was required. Auto Plan count is 0.

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone upload, microphone, and Home Screen push (A24)
- Production HTTPS host and production document root
- Paid quota exhaustion
- `tests/e2e/grok-step11.mjs`
- Actual production upload or deploy

### Deploy / commit / push

Deploy was not authorized. Commit was not authorized. Push was not authorized. None of those actions were performed.

### Next

Wait for the owner. Do not start Step 34 until the owner requests it.

## Step 34 — Full acceptance, real-device verification and owner handoff

**Result: BLOCKED**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Depends on: Steps 01–30 and 32–33 PASS. Step 31 **NOT APPLICABLE**.  
Out of scope and not started: no 35th step. Auto Plan was not created or seeded.

BLOCKED here means mandatory A-rows that need a physical iPhone, real mobile push, or production host evidence are still NOT RUN. Local API, suite, restore, and real Grok checks ran. The product is not labeled 100 percent complete.

### Optional section 18

Step 31 remains **NOT APPLICABLE**. The owner excluded Git-backed memory. No semantic search or autonomous delegation was installed. Fresh sessions still start empty. Step 34 did not implement Step 31.

### Filled A01–A30

Full commands, versions, and notes: `docs/acceptance-report.md`.

| ID | Status | Notes |
|---|---|---|
| A01 | PASS | Auth e2e two devices plus live login/logout. Desktop/iPhone UI not run. |
| A02 | PASS | Live cross-role calls denied with 401. |
| A03 | NOT RUN | iPhone project create while worker offline was not performed. |
| A04 | PASS | Project scope tests and real Grok folder create/clone. |
| A05 | PASS | Real Grok clean session `CLEAN_SESSION`. |
| A06 | PASS | Real concurrent waits plus fixture serial-turn checks. |
| A07 | PASS | Real Grok neighbor deny and confine probe. Child network still `PY_NET_OK`. |
| A08 | PASS | Real Plan `grok-4.7`/`plan` and artifact `plans/workspace/native-2aaa5bbf.plan.md`. |
| A09 | NOT RUN | Real question answered through API. Phone answers not performed. |
| A10 | PASS | Real allow, deny, and abandoned plan review. Phone UI not run. |
| A11 | PASS | Wait survived without a browser answer and across PHP restart. Phone close UI not run. |
| A12 | PASS | Fixture wait persistence. Real overnight calendar wait not performed. |
| A13 | PASS | API/source workflow versioning. Auto Plan 0. Builder UI not run. |
| A14 | PASS | Deterministic 30 loop turns, 32 ordered messages, checks at 4 and 8. Paid 38-turn run not authorized. |
| A15 | PASS | Nested loops, conditions, zero items, changed plan. |
| A16 | PASS | Pinned running version; new invocation uses published version. |
| A17 | PASS | Fixture fencing and receipt reconciliation. |
| A18 | PASS | Fixture failover/pause. Real paid exhaustion not induced. |
| A19 | PASS | Shared-pool aliases stay one allowance. |
| A20 | PASS | Fixture Git commit/push, no force push, partial-failure pause. |
| A21 | PASS | Real Grok transcript stored prompts/final text/status only. |
| A22 | PASS | Upload, scope, and stale plan-ref rejection. One native attachment. |
| A23 | NOT RUN | Local Whisper >5 min passed. Device dictation not performed. |
| A24 | NOT RUN | Real mobile push not performed. |
| A25 | PASS | Archive/restore keeps data and repositories. iPhone UI not run. |
| A26 | PASS | Local PHP restart and worker stop. Production host restart not run. |
| A27 | PASS | Security audit plus this step's confine and host probes. |
| A28 | PASS | Unknown capability/version fail closed. Live provider `2.0.21`. |
| A29 | PASS | Restore drill recovered remote state and disclosed context loss. |
| A30 | PASS | Fresh DB had one-owner setup path and zero seed records. Production host not deployed. |

Any mandatory NOT RUN row blocks this step.

### Journey

API, worker, provider, and source evidence covered login, multi-root projects, fresh native sessions, Plan questions, owner-created workflows, serial execution without a browser, fixture Git, quota pause, notification records, archive, and folder browse. Desktop and iPhone UI journeys were not run. Journey item 5, phone Plan answers, was not run.

### Seeds

Fresh database `agentator_a30_fresh`: schema 24, projects 0, workflows 0, versions 0, sessions 0, messages 0, Auto Plan 0. The throwaway database was dropped.

Live local database after re-check: schema 24, Auto Plan 0, leftover test rows 27 workflows, 1074 projects, 15695 sessions. Those leftovers are not seeds. Production database was not available.

Auto Plan was not seeded and remains an owner-created builder workflow.

### Cleanup

Removed generated fixture trees under `/Users/cippo/agentator-step09-fixtures`, `step10`, `step11`, `step12`, `step13`, and `step32`. Kept live worker fixtures in `/Users/cippo/agentator-step14-fixtures`. Did not delete user files, user history, or real repositories. Live development DB test residue was left in place.

Leftover product TODOs: none found in `*.ts`, `*.tsx`, `*.php`, or `*.mjs`.

### Host re-check

- `GET /api/v1/health` 200
- Authenticated browser GETs for session, devices, diagnostics, capabilities, credentials, workspace, folders, projects, sessions, messages, queue, interactions, inbox, notifications, push, changes, workflows, versions, storage limits, attachments, transcriptions, workflow runs, and local listing returned 200
- `POST /auth/login`, `POST /auth/logout`, `POST /workflows/validate`, `POST /workspace/refresh`, `POST /notifications/:id/read` returned 200
- Missing `Idempotency-Key` on validate returned 400
- Unauthenticated sessions 401; browser cookie on worker heartbeat 401; worker secret on browser sessions 401
- Worker heartbeat, control, claim, push-tick, credential-status, reconcile, events, and inventory 200
- Document-root probes 404
- Section 16 tables present; `credentials_metadata` has no secret columns; no cascade-delete foreign keys
- Diagnostics `status: ok`, provider `2.0.21`, `https: local_http`, `phoneDeliveryClaimed: false`
- Seven screens and Settings panels confirmed in source. Select chevron CSS confirmed.

### Real provider

Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`).

- `node tests/e2e/grok-confine.mjs` exit 0
- `node tests/e2e/grok.mjs` exit 0
- `node tests/e2e/grok-step10.mjs` exit 0
- `node tests/e2e/grok-step11.mjs` exit 0

### Suite, restore, profile

- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0 in 748135 ms
- Restore drill `ok: true`, 39 tables, 118 attachments, secrets excluded, `replayedCommits: 0`
- Profile: 15688 sessions, 53279 messages, 105-turn session, 5-minute audio metadata present. Resource samples were null because PHP and the worker were stopped during that measurement.

### Handoff files

- `docs/handoff.md`
- `docs/acceptance-report.md`
- `docs/progress.md`
- `docs/deployment.md`
- `docs/security.md`
- `docs/workflow-builder.md`
- `docs/provider-capabilities.md`
- `docs/architecture.md`
- `docs/recovery.md`
- `README.md`
- `.env.example`

### Remaining blockers

- A03, A09, A23, A24 NOT RUN
- Production HTTPS host, document root, HSTS, cron
- Desktop and iPhone UI journeys
- Real paid quota exhaustion
- Native one-file attach limit
- Local PHP upload caps 2M / 8M
- macOS child network proxy-only
- Live local DB is not a fresh install

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone login, offline project create, microphone, Plan answers, archive, and Home Screen push
- Production HTTPS host and production document root
- Paid quota exhaustion
- Exhaustive paid 38-turn real workflow
- Actual production upload or deploy

### Migration

No new migration. Schema remains `20261227_0024_reliability_indexes`.

### Deploy / commit / push

Deploy was not authorized. Commit was not authorized. Push was not authorized. None of those actions were performed.

### Next

Wait for the owner. Do not start a 35th step. The owner can create Auto Plan in the builder after accepting or completing the remaining device and host checks.

## Step 34 control pass — Full acceptance, real-device verification and owner handoff

**Result: BLOCKED**

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`

The owner asked whether Step 34 was implemented at 100% and in the best way, and to add, improve, and complete everything possible. This control pass re-audited every Step 34 MUST, closed the remaining gaps that do not need an iPhone or production host, and re-verified without a browser. No product code changed. No deploy, commit, or push was authorized or performed. A 35th step was not started.

BLOCKED here still means mandatory A-rows that need a physical iPhone, real mobile push, or production host evidence are NOT RUN. The product is not labeled 100 percent complete.

### Optional section 18

Step 31 remains **NOT APPLICABLE**. Fresh sessions still start empty.

### What this pass closed

- Live host mutation rules: project idempotent replay, idempotency conflict 409, stale revision 409, session pause/resume/cancel, message send/replay/conflict, workflow publish/validate/start, workflow-run pause/resume/cancel, attachments, transcription cancel, push subscribe/test/delete, device revoke, archive/restore.
- Remaining catalogue GETs: `GET /auth/session`, inbox, notifications, `GET /push`, diagnostics, capabilities, credentials, interactions, changes. `POST /workspace/refresh` 200. Missing `Idempotency-Key` 400. `POST /notifications/:id/read` 200.
- `POST /interactions/:id/answer` on a leftover pending question stored `answered` and returned 503 because that session worker was offline.
- A03 API path, not iPhone proof: worker stopped, cached folder inventory used, project and session created, prompt stayed queued, restarted fixture worker executed the same prompt. A dirty `RepoA` reconnect paused `dirty_baseline`.
- Real Grok plan approval: native `e288c3bd-fa3c-4793-a779-07abc8445254`, artifact `plans/workspace/native-cb349b2d.plan.md`, plan review approved, following permission denied, `hello.txt` unchanged, same session replied `STEP34_AGENT_OK`.
- Profile re-run with PHP and worker up: PHP RSS 34592 KB, worker RSS 94016 KB, 15698 sessions, 53299 messages, 105-turn session, 5-minute audio metadata present.
- Handoff now includes `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm auth:hash`, retention notes, additional use cases 1.2, and an owner-run iPhone/desktop/host checklist.

### Filled A01–A30

Unchanged honest statuses: A03, A09, A23, and A24 remain **NOT RUN**. Other rows remain PASS with the limitations already recorded in `docs/acceptance-report.md`. A10 now includes a real approved plan review. Journey item 5 still lacks phone answers.

Any mandatory NOT RUN row blocks this step.

### Seeds and cleanup

Live local database after this pass: schema 24, Auto Plan 0, leftover test rows 30 workflows, 1080 projects, 15703 sessions. Those leftovers are not seeds. Production database was not available.

Removed generated `/Users/cippo/agentator-step34-fixtures` after recording the plan-approve evidence. Kept live `/Users/cippo/agentator-step14-fixtures`. Did not delete user files, user history, or real repositories.

Leftover product TODOs: none found in `*.ts`, `*.tsx`, `*.php`, or `*.mjs`.

### Checks run

- Live mutation and catalogue scripts against `http://127.0.0.1:8200`
- `php apps/server/bin/profile.php`
- Real Grok plan-approve sequence on 18200 with `GROK_ADAPTER=acp-stdio`
- `node tests/e2e/secret-scan.mjs`
- `GET /api/v1/health` 200 after restoring the local PHP process

The full `pnpm lint && pnpm typecheck && pnpm test && pnpm build` suite was not re-run because this pass changed documentation only. The implementation suite remains the last full automated baseline.

### Remaining blockers

- A03, A09, A23, A24 NOT RUN
- Production HTTPS host, document root, HSTS, cron
- Desktop and iPhone UI journeys
- Real paid quota exhaustion
- Native one-file attach limit
- Local PHP upload caps 2M / 8M
- macOS child network proxy-only
- Live local DB is not a fresh install
- Smaller real Grok loop from Step 23 was not re-run in Step 34

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone login, offline project create, microphone, Plan answers, archive, and Home Screen push
- Production HTTPS host and production document root
- Paid quota exhaustion
- Exhaustive paid 38-turn real workflow
- Actual production upload or deploy

### Migration

No new migration. Schema remains `20261227_0024_reliability_indexes`.

### Deploy / commit / push

Deploy was not authorized. The owner authorized this commit. Push was not authorized.

### Next

Wait for the owner. Do not start a 35th step. Auto Plan was not seeded and remains an owner-created builder workflow.

## Steps 32–34 combined control pass

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`

The owner asked for a new control pass covering Steps 32, 33, and 34, and to add, improve, and complete everything possible. This pass re-audited every MUST in those three plans, re-ran the relevant local checks without a browser, and recorded honest results. No product code changed. Privilege was not broadened. Auto Plan was not seeded. Deploy and push were not authorized. The owner authorized this commit. A 35th step was not started.

The product is not labeled 100 percent complete.

### Step 32 — Security, isolation and privacy release audit

**Result: PASS**

PASS here still means the local host and Mac runtime have no known high-severity security defect. Production HTTPS, the production document root, and kernel-blocked child network were not proven.

Re-run evidence:

- `php apps/server/tests/SecurityAuditTest.php`, `AuthTest.php`, `AttachmentTest.php`, `InteractionTest.php`, and `PushTest.php` passed
- Worker tests: 86 passed, including Keychain deny, symlink escape, secret exclusion, and paid-model fail-closed checks
- `node tests/e2e/secret-scan.mjs` PASS
- `node tests/e2e/security-host.mjs` PASS
- Live `127.0.0.1:8200` probes for `/.env`, `/index.php`, `/router.php`, `/.htaccess`, `/vendor/autoload.php`, `/storage`, `/logs`, `/backups`, `/attachments`, source, and `.git/config` returned 404. Health sent CSP, frame denial, and nosniff. Local HTTP omitted HSTS.
- Browser cookie on worker heartbeat 401. Worker secret on browser sessions 401. Unauthenticated sessions 401.
- `GET /api/v1/push` omitted the VAPID private key. `phoneDeliveryClaimed` stayed false.
- `pnpm audit --prod` and `composer audit`: no known vulnerabilities. Production licenses were MIT.
- Required tables present. `credentials_metadata` has no raw-key column. Cascade-delete foreign keys: 0.
- Actual Grok 2.0.21 confine probe, session `d0b02cee-08bd-4a4a-910c-984224ccab16`: alias, read-only write, worker data, unrelated home, and Keychains `DENIED`. The pre-commit hook did not run. Child network still `PY_NET_OK`.
- Full suite `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exited 0 in 755942 ms. Auth e2e covered password-hash rotation.

Residual risk is unchanged: host or password compromise can request in-scope code modifications; local HTTP omits Secure cookies; `~/Library` outside Keychains remains readable; `~/.grok/auth.json` remains readable so cached login works; endpoint separation denies with 401 rather than 403.

### Step 33 — Reliability, performance, backup and deployment preparation

**Result: PASS**

PASS here still means the local suite, restore drill, diagnostics, and operations docs hold. Production PHP, MySQL, HTTPS, document root, and cron remain not run. Production is not claimed live.

Re-run evidence:

- `php apps/server/tests/ReliabilityTest.php` passed, including request HTTPS, production HTTPS fail-closed, HSTS on simulated HTTPS, provider-version fail-closed, secret-excluding backup copy, and outbox trim
- Restore drill: `ok: true`, 39 tables, 121 attachments, journal mapping true, secrets excluded, missing native store `contextLoss: true`, `replayedCommits: 0`, `replayedPrompts: 0`
- Profile with PHP and worker up: 15704 sessions, 53315 messages, 105-turn session, 5-minute audio metadata present. PHP RSS 33488 KB. Worker RSS 89296 KB. Queue used `commands_queue`. Session messages used `messages_session_sequence`.
- Live diagnostics: `status: ok`, provider `2.0.21`, every required check `ok` except local `https: local_http`
- `pnpm worker:check` reported config present and the Grok-only ACP boundary
- `.env.example` still has placeholders only. Deployment, recovery, and handoff still document enrollment, password hash, credentials, PWA, builder, backup, logs, keep-awake, and the common failures.

### Step 34 — Full acceptance, real-device verification and owner handoff

**Result: BLOCKED**

A03, A09, A23, and A24 remain **NOT RUN**. Desktop and iPhone UI journeys remain not run. Production HTTPS host remains not run. Step 31 remains **NOT APPLICABLE**.

This pass re-ran the full automated suite, live catalogue GETs, diagnostics, Auto Plan query, and the real Grok confine probe. Live local database after the suite: schema 24, Auto Plan 0, leftover test rows 30 workflows, 1087 projects, 15889 sessions. Those leftovers are not seeds.

Handoff files remain `docs/handoff.md`, `docs/acceptance-report.md`, `docs/progress.md`, `docs/deployment.md`, `docs/security.md`, `docs/workflow-builder.md`, `docs/provider-capabilities.md`, `docs/architecture.md`, `docs/recovery.md`, `README.md`, and `.env.example`. The last authorized commit before this pass is `8733f92`. The owner authorized this commit. Push was not authorized.

### Remaining blockers

- A03, A09, A23, A24 NOT RUN
- Production HTTPS host, document root, HSTS, cron
- Desktop and iPhone UI journeys
- Real paid quota exhaustion
- Native one-file attach limit
- Local PHP upload caps 2M / 8M
- macOS child network proxy-only
- Live local DB is not a fresh install
- Smaller real Grok loop from Step 23 was not re-run in Step 34

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Physical iPhone login, offline project create, microphone, Plan answers, archive, and Home Screen push
- Production HTTPS host and production document root
- Paid quota exhaustion
- Exhaustive paid 38-turn real workflow
- Actual production upload or deploy

### Next

Wait for the owner. Do not start a 35th step. Auto Plan was not seeded and remains an owner-created builder workflow.

## Redesign R01 — Design system, shell, and login

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R01 installed the dark design system, rebuilt the authenticated shell, and restyled login. Workspace, Project, Conversation, Inbox, Workflows, and Settings bodies were not redesigned. Those pages still use their previous layouts inside the new chrome. Auto Plan was not seeded. The product name remains Agentator. R02 was not started.

### Completed

- Dark tokens, Inter, and Lucide icons
- Shared primitives for panels, notices, pills, and form controls
- Select chevron remains inset: `appearance: none`, `padding: 10px 40px 10px 12px`, `background-position: right 12px center`
- Authenticated sidebar with Workspace, Inbox, Workflows, and Settings
- Header breadcrumb, Mac connected/offline chip, and Inbox bell
- Empty Projects and Workspace sessions placeholders; live sidebar lists belong to R02
- Project and Conversation URLs remain reachable
- Login card with password field, visual 14-day remember line, and `?next=` restore
- PWA theme and background colors updated to `#111316`
- Service worker caching rules unchanged

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0
- `node tests/e2e/secret-scan.mjs` PASS

### Limitations

- Page bodies other than login still use the previous layouts
- Sidebar project and session lists are placeholders until R02
- Browser, viewport, screenshot, and click-through UI checks were not run
- Mobile adaptation remains for R10, with a usable Menu on narrow viewports

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite; R01 changed only the web shell, login, tokens, and PWA colors

### Next

Wait for the owner. Do not start R02 until asked. Auto Plan was not seeded.

## Redesign R01 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The first R01 pass installed the dark shell and login. This control pass checked the plan against the source and closed the remaining gaps that still made the new chrome harder to use.

### Gaps closed

- Existing page bodies were trapped in a 36rem column and had muted body text. They now use the available main width, ink body text, and mint links so they remain readable inside the dark shell.
- Every submit button had become mint. Only login and `.btn-primary` use the mint primary style, so later page bodies keep quieter controls until their redesign step.
- Shared primitives now include page header, cards, tables, status pills, notices, recovery banner, and modal overlay.
- Login now fills the viewport, uses the mockup arrow on Unlock workspace, and treats the 14-day remember line as visual copy only.
- Sidebar and header stay in place while a long page scrolls. The worker chip shows a laptop icon and Worker online/stale/offline. The header still shows Mac connected/offline.
- Recovery banners on Conversation are readable on the dark background.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0

### Limitations

- Workspace, Project, Conversation, Inbox, Workflows, and Settings bodies are still the previous layouts
- Sidebar project and session lists remain placeholders until R02
- Browser, viewport, screenshot, and click-through UI checks were not run
- Full mobile adaptation remains for R10

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R02 until asked. Auto Plan was not seeded.

## Redesign R02 — Workspace and sidebar tree

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R02 restyled Workspace into the overview layout and filled the sidebar with live projects and sessions. Project, Conversation, Inbox, Workflows, and Settings bodies were not redesigned. Auto Plan was not seeded. R03 was not started.

### Completed

- Workspace title, subtitle, and New project action
- Summary cards from live folder, session, and inbox data
- Local folders table using inventory paths, real branch values, and inventory time
- Workspace conversations list and New conversation
- Refresh inventory on the folders section
- Cached inventory notice when the worker is offline
- Sidebar projects with expand/collapse and nested sessions
- Sidebar workspace sessions, plus actions, and current-item highlight
- Extra workspace actions kept in More workspace actions: reload, cached timestamp, root reference, broken-scope warnings, archive filters, rename, reorder, load more, create folder, clone confirmation, and recent commands

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0

### Limitations

- Folder rows show inventory time because the folder API has no per-folder last-activity field
- Branch is shown only when inventory published a branch
- Project, conversation, inbox, workflow, and settings bodies still use the previous layouts
- Browser, viewport, screenshot, and click-through UI checks were not run

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R03 until asked. Auto Plan was not seeded.

## Redesign R02 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The first R02 pass restyled Workspace and filled the sidebar. This control pass checked the plan against the source and closed the remaining live-data gaps.

### Gaps closed

- The default Workspace conversations list now always shows active global sessions. The archive filter stays in More workspace actions.
- Folder rows show inventory time under an Inventory column, and branch or remote only when inventory published those values.
- Offline cards and notices use the last inventory time instead of looking freshly scanned.
- Needs attention opens Inbox. Active sessions say when only workspace conversations are present.
- The sidebar now pages through all active projects and workspace sessions, refreshes nested sessions, and reloads when the tab becomes visible.
- Workspace links keep the overview colors instead of inheriting the generic mint link color.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0

### Limitations

- Folder inventory has no per-folder last-activity field, so the table shows inventory time
- Project, conversation, inbox, workflow, and settings bodies still use the previous layouts
- Browser, viewport, screenshot, and click-through UI checks were not run

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R03 until asked. Auto Plan was not seeded.

## Redesign R03 — Project create, sessions, archive, and scope

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R03 split project create, sessions, archived sessions, and scope editing into the mockup layouts. Conversation was not restyled. Auto Plan was not seeded. R04 was not started.

### Completed

- Create project uses name, description, repository access table, primary root, and Create project
- Unselected folders show as not included; primary stays read/write
- Unavailable folders stay visible with a broken-scope warning and cannot be newly selected as a writable root
- Project home shows title, description, root chips, Edit scope, New session, Active/Archived tabs, search, and status filter
- Session table shows real model ids, real session state, last activity, and Restore on archived rows
- Scope editor saves with `expectedRevision` and keeps existing session snapshots frozen
- Instruction, catalogue model/mode, concurrency, sort order, archive/restore project, worker status, and cached inventory remain in More sections
- `/project` and `/project/:projectId` URLs unchanged

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0

### Limitations

- Search and status filter apply to the loaded session page; archive filter and Load more sessions still use the server
- Conversation still uses the previous layout
- Browser, viewport, screenshot, and click-through UI checks were not run

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R04 until asked. Auto Plan was not seeded.

## Redesign R03 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The first R03 pass split the project screens. This control pass checked the plan against the source and closed the remaining flow gaps.

### Gaps closed

- A failed project load now shows the error instead of staying on Loading project.
- Opening Create project clears leftover name, roots, and defaults from the previous project.
- Switching Active/Archived reloads sessions without blanking the project home.
- Background refresh keeps sessions already loaded with Load more sessions.
- Save refuses a missing or unavailable primary root.
- Default model and mode fall back to catalogue ids `grok-4.7` / `grok-4.6` and `agent` / `plan` when the catalogue cannot be loaded.
- Create and scope screens have Cancel or Back to project. The breadcrumb shows Edit scope.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 20 passed
- `pnpm build` exit 0

### Limitations

- Search and status filter apply to the loaded session page; archive filter and Load more sessions still use the server
- Conversation still uses the previous layout
- Browser, viewport, screenshot, and click-through UI checks were not run

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R04 until asked. Auto Plan was not seeded.

## Redesign R04 conversation layout

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R04 rebuilt conversation as a chat layout: compact header, reduced transcript, bottom composer, and a collapsible right-hand prompt queue. Mode and model pickers use the real catalogue and published owner workflows only.

### What landed

- Split `SessionPage.tsx` into header, transcript, composer, queue, and details modules. The old single-column desktop stack is gone.
- Header shows title, status pill, local Mac, frozen scope chips, archive/restore, and overflow details.
- New conversation is an empty canvas with scope chips and an immediate composer. Credential profile and title stay selectable at create time. Send creates the session, then dispatches.
- Workspace conversations use the same layout and show workspace scope, not project roots.
- Queue shows active, queued, recovering, and cancelled-unsent items, Pause / Resume / Stop, and copy that the queue persists if the page is closed. Unknown prompt totals stay unlabeled. No invented percentage is shown.
- Mode picker lists Agent, Plan, then published owner workflows. Native mode ids and workflow ids stay distinct. Auto Plan appears only if the owner created it.
- Model picker lists catalogue models, currently `grok-4.7` and `grok-4.6`. Speed stays standard and disabled.
- Offline notice says the prompt is saved until the Mac reconnects. Completed sessions keep the transcript and can still send a follow-up unless archived.
- Overflow details keep rename, archive, restore, idle rebind, worker status, git receipts, copy prompt/result, profile change at a safe boundary, recovery, workflow controls, and the fixture-runtime warning.
- Interaction cards, dictation, and attachments keep their previous behavior and styling for R05.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0

### Limitations

- Interaction, recovery-card, dictation, and attachment restyle remain for R05
- Dedicated workflow run-details remains in conversation details until R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R05 until asked. Auto Plan was not seeded.

## Redesign R04 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The first R04 pass rebuilt the conversation layout. This control pass checked the plan against the source and closed the remaining flow gaps.

### Gaps closed

- Switching conversations no longer keeps the previous transcript, queue, or draft on screen.
- A failed session load shows the error instead of looking like a new conversation.
- Draft typing writes to `agentator.draft.{sessionId}` even before the session record finishes loading, and polling no longer reloads the draft on every state change.
- A failed project load on a new conversation clears leftover project chips.
- New conversation send stays blocked when project roots cannot create a session.
- The queue always shows the active turn, recovering items, and cancelled-unsent items. Long workflow sequences paginate. A progress bar appears only when the prompt total is known.
- Mode and model pickers mark the current choice. Fixture model ids stay out of the picker.
- Details can be closed. Loading and unavailable conversations use their own header status.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0

### Limitations

- Interaction, recovery-card, dictation, and attachment restyle remain for R05
- Dedicated workflow run-details remains in conversation details until R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R05 until asked. Auto Plan was not seeded.

## Redesign R01–R04 combined control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

This pass rechecked R01 through R04 against the plans, mockups, and current source. Remaining live-data and layout gaps were closed. R05 was not started.

### What was already in place

- R01 dark tokens, Inter, Lucide, 244px sidebar, 61px header, login card, PWA colors, select chevron, skip link, and reduced motion.
- R02 workspace overview, live sidebar tree, and quieter extra workspace actions.
- R03 create, sessions, archive, restore, and scope editing, with omitted project fields still reachable.
- R04 conversation layout, queue, composer pickers, and new/running/completed/offline/workspace states.

### Gaps closed

- Header breadcrumbs now use live project and session titles. Scope editing shows `Project / Edit scope`. New project conversations show `Project / New conversation`.
- Shell chrome refreshes on visibility and focus, matching the other live pages.
- The sidebar highlights a project on `/conversation?projectId=`.
- Workspace conversation rows use the same status labels as conversation, not raw session state.
- Project search and status filter reset when switching projects.
- Project save refuses selected unavailable roots, including non-primary folders.
- Project default model and mode options drop fixture ids. Catalogue models also drop excluded rows.
- Nested sidebar sessions refresh on visibility and focus.
- The conversation transcript keeps owner and assistant messages, attachments, plan artifacts, errors, and copy actions. Sequence, role, duration, model, and usage dumps are gone.
- New conversation keeps the empty canvas first. Title and credential profile stay selectable above the composer and in details.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0

### Limitations

- Interaction, recovery-card, dictation, and attachment restyle remain for R05
- Inbox, Workflows, and Settings bodies remain for later redesign steps
- Dedicated workflow run-details remains in conversation details until R09
- Folder last-activity still uses inventory time. Per-folder last-activity is not invented
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- R04 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R05 until asked. Auto Plan was not seeded.

## Redesign R05 — Interactions, dictation, and attachments

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R05 restyled in-conversation questions, permissions, plan review, quota recovery, dictation, and attachments inside the R04 conversation layout. Recovery, dirty-baseline, rebind, git, and workflow-run controls remain reachable.

### What landed

- Clarifying questions and multi-select questions are amber “Awaiting you” cards with option rows, Other/custom text when the native request allows it, and Submit answer disabled until the draft is valid.
- Opening or focusing a card still never submits it. `?interaction=` still focuses the matching card.
- Permission cards show sanitized command context, Allow once, extra native options, Deny, and Confirm decision. Always-approve stays hidden. Sensitive allow still requires explicit confirm.
- Plan review shows the plan file, bounded preview, outline when the native plan has one, Approve plan, Request changes, and Cancel plan. Request-changes notes remain required. Agent follow-up stays blocked while plan review is pending.
- Quota pause shows a red banner with Manage credentials and Retry. User pause, worker offline, dirty baseline, severe error, and uncertainty keep distinct copy.
- Retry, reconcile, cancel, skip, fresh-session handoff, Approve dirty baseline, and explicit rehydration remain available.
- Dictation uses a recording timer, Cancel recording, and Stop & transcribe. Attachments appear as chips. Upload, local worker file attach, language, retry, cancel, and transcript-insert conflict handling remain.
- Native transport still attaches one file. A second attach and `attachment_unsupported` fail visibly.
- Workflow pause, resume, skip, insert-while-paused, cancel variants, discovered files, and application approval remain in conversation details.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0

### Limitations

- Inbox restyle remains for R06
- Dedicated workflow run-details remains in conversation details until R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R06 until asked. Auto Plan was not seeded.

## Redesign R05 control pass — Interactions, dictation, and attachments

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The R05 control pass rechecked the plan, mockups 09–14 and 31, and the current source. Remaining gaps were closed without starting R06.

### What improved

- Sensitive permission cards now default to Deny. Non-sensitive cards still default to Allow once. Confirm decision remains the only submit action. Always-approve stays hidden.
- Question cards use the question as the title, keep Other/custom text, and show multi-select additional context. Request ids stay in details.
- Plan review has a file row with Open, a bounded preview, Request changes, Approve plan, and Cancel plan. Request-changes notes stay required and appear when Request changes is chosen.
- Quota Retry is shown only when resume is currently valid. When rehydration is required, the banner opens explicit rehydration instead.
- Attachment chips clear after send and when switching sessions. A second attach still fails visibly. Extra attach, local file, language, retry, cancel, and transcript-insert conflict controls remain reachable.
- User pause, quota pause, worker offline, dirty baseline, severe error, and uncertainty keep distinct copy. Workflow-run controls remain in conversation details.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0

### Limitations

- Inbox restyle remains for R06
- Dedicated workflow run-details remains in conversation details until R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- R05 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R06 until asked. Auto Plan was not seeded.

## Redesign R06 — Inbox

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R06 restyled Inbox into grouped response, failure, and completion sections. Opening a row still only navigates. Mark read stays per row. Mark all read marks existing notification rows through the current APIs and does not answer interactions.

### What landed

- Inbox has the title, subtitle, Mark all read, and All / Needs attention / Completed filters.
- Rows group into Requires your response, Paused & failed, and Recent completions.
- Response rows use Open request and keep the conversation `href`, including `?interaction=` when the API provides it.
- Failures use View session. Completions use View summary.
- Application approvals, blocked runs, unread completions, blocked reasons, issued times, polling, change-cursor refresh, and visibility catch-up remain.
- Per-row Mark read remains. Mark all read pages unread notifications and calls the existing mark-read API.
- Empty, loading, and filter-empty states are present. The sidebar Inbox badge is unchanged.
- Unauthenticated `GET /api/v1/inbox` returned 401. Authenticated inbox paging returned 379 live rows with conversation hrefs: 7 response, 260 failure, 112 completion.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0
- Authenticated `GET /api/v1/inbox` and `GET /api/v1/notifications?unread=1` on PHP `8200` exit 0

### Limitations

- Workflow library restyle remains for R07
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- R06 work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R07 until asked. Auto Plan was not seeded.

## Redesign R06 control pass — Inbox

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The R06 control pass rechecked the plan, mockup 15, and the current source. Remaining gaps were closed without starting R07.

### What improved

- Inbox rows now match the quieter mockup: title, session, project, and relative time. Kind, issued time, blocked reason, and the API title stay in Item details.
- Opening the row title navigates to the conversation `href` and never submits an answer. Open request, View session, and View summary remain.
- Blocked titles now name worker offline, dirty baseline, quota, rehydration, and recovery when the API provides those reasons.
- Inbox and notification paging continue past the old 20-page cap. Live unread notifications were 7865 across 158 pages, so Mark all read now pages the full unread list.
- Mark all read still uses the existing mark-read API and does not answer interactions. It marks the unread rows with bounded concurrency.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0
- Authenticated inbox paging on PHP `8200`: 379 rows, 8 pages, conversation hrefs intact, 7 response rows kept `interaction=`

### Limitations

- Workflow library restyle remains for R07
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Mark all read was not executed against the live unread set
- R06 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live Mark all read against 7865 unread notifications

### Next

Wait for the owner. Do not start R07 until asked. Auto Plan was not seeded.

## Redesign R07 — Workflow library

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The workflow library now matches screens 16 and 28. Create writes a draft and opens the editor. Import still reviews before writing a draft. The editor was not rebuilt.

### What landed

- The library has the title, subtitle, search, Import, New workflow, archive filter, and a table with workflow, version, status, runs, and Edit.
- Enabled and Disabled are labeled pills. Run counts come from the existing runs API. Unknown counts show as an em dash. Incomplete paging shows a plus suffix.
- Create workflow is a centered modal with name, description, and default native mode limited to Agent or Plan. The program schema has no default-mode key, so create stores the choice on a starter prompt `nativeMode` and still writes a draft.
- Import stays a review step: validate, show errors and nested preview, then write a draft only. The library does not publish.
- Duplicate, enable/disable, archive/unarchive, and delete unused draft remain reachable from More. The same actions also remain on the editor.
- Empty, loading, and search-empty states remain. Auto Plan and the mockup sample rows were not seeded.
- Workflow list paging now continues through 50 pages of 100. Run history paging is used for library counts and editor run history.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0
- Authenticated workflow checks on PHP `8200`: unauthenticated list 401, list 30 definitions, search miss 0, create draft version 0 with `nativeMode` `plan`, runs 0, disable 200, duplicate 200, unused-draft delete 200, empty name 400, nested import validate with one child step, invalid import rejected, import wrote version 0 and the generated draft was deleted

### Limitations

- Workflow builder restyle remains for R08
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- R07 work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R08 until asked. Auto Plan was not seeded.

## Redesign R07 control pass — Workflow library

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The R07 control pass rechecked the plan, screens 16 and 28, and the current source. Remaining gaps were closed without starting R08.

### What improved

- Search now matches workflow name and description after the full archive list is loaded.
- Empty archive and search states are distinct. Active empty still uses the original no-definitions copy.
- Delete unused draft asks for confirmation. Duplicate, enable, archive, import review, and draft write ignore repeat clicks while a request is in flight.
- Create and import modals stay open while a write is running. Import resets when opened again.
- The change cursor is initialized before polling. Run counts keep the previous value while a refresh is in flight.
- The table scrolls horizontally on narrow widths. Name and description fields respect the API length limits.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 21 passed
- `pnpm build` exit 0
- Authenticated workflow checks on PHP `8200`: unauthenticated list 401, active 22, archived 8, all 30, no sample seed names, create drafts with `nativeMode` `agent` and `plan`, archive patch 200, nested import validate with one child step, generated drafts deleted

### Limitations

- Workflow builder restyle remains for R08
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- R07 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite

### Next

Wait for the owner. Do not start R08 until asked. Auto Plan was not seeded.

## Redesign R08 — Workflow builder

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The workflow editor is now a canvas plus inspector. Save, publish, validation, and every current block type remain available. Preview and history still use the previous on-page sections until R09.

### What landed

- The editor has a Workflows / name / Editor breadcrumb, draft status, Preview, Save draft, and Publish.
- The canvas shows numbered steps with type, name, and summary. Loop groups keep nested children. Conditions keep Then and Else lists. The selected step is highlighted.
- Add step, insert before, move, and delete remain button actions. Nested loop and condition inserts stay available.
- The inspector is 350px on desktop and edits the selected prompt, discover, set variable, for each, if, and approval fields. Unsupported catalogue modes and models stay validation errors.
- Prompt wait-for-completion and on-failure controls use the existing `waitForUser` and `retryPolicy` fields. No new schema key was added.
- Name, description, inputs, dirty-state protection, validate draft, validate for publish, enable/disable, duplicate, archive, delete unused draft, advanced JSON, export, and read-only published versions remain.
- Auto Plan was not seeded. User expressions are not evaluated in the browser.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 22 passed
- `pnpm build` exit 0
- Authenticated workflow checks on PHP `8200`: unauthenticated list 401, generated nested draft created at version 0 with prompt, for_each, if, approval, discover_files, and set_variable, save 200, draft validate true, publish validate true, generated draft deleted

### Limitations

- Preview and history restyle remains for R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Live publish of the generated draft was not executed
- R08 work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live publish of a generated workflow draft

### Next

Wait for the owner. Do not start R09 until asked. Auto Plan was not seeded.

## Redesign R08 control pass — Workflow builder

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

The R08 control pass rechecked the plan, screen 17, and the current source. Remaining gaps were closed without starting R09.

### What improved

- Inspector errors for Then and Else children now use the validator paths, including a condition nested inside a loop.
- The change cursor is initialized before polling, so opening the editor does not treat historical changes as another client.
- Advanced JSON stays in sync with canvas edits unless the JSON or an export is being edited.
- Unsaved drafts warn before leaving. Delete unused draft asks for confirmation. Enable, duplicate, archive, delete, save, and publish ignore repeat clicks while a request is in flight.
- The canvas is the primary editor view. Name, description, and inputs stay in Workflow settings. Lifecycle actions stay in More actions.
- Prompt inspector fields follow the mockup order: native mode, model override, prompt template, attachments, on failure, wait for completion. Extra prompt fields remain.
- Add-step choices use readable type names. Empty loop, Then, and Else lists say so. The inspector stays beside the canvas on desktop.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 22 passed
- `pnpm build` exit 0
- Authenticated workflow checks on PHP `8200`: unauthenticated list 401, generated nested draft created at version 0 with discover_files, set_variable, for_each, prompt, if, and approval, save 200 label `Start updated`, draft validate true, publish validate true, generated draft deleted

### Limitations

- Preview and history restyle remains for R09
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Live publish of the generated draft was not executed
- R08 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live publish of a generated workflow draft

### Next

Wait for the owner. Do not start R09 until asked. Auto Plan was not seeded.

## Redesign R05–R08 combined control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

This pass rechecked R05 through R08 against the plans, mockups 09–17, 28, and 31, and the current source. Remaining live-data and reachability gaps were closed. R09 was not started.

### What was already in place

- R05 amber interaction cards, permission confirm, plan review with Cancel plan, quota recovery, dictation, attachments, and conversation-details run controls.
- R06 grouped inbox, filters, Open request / View session / View summary, per-row Mark read, and Mark all read through existing notification APIs.
- R07 searchable workflow table, create modal, import review, archive, duplicate, enable, and unused-draft delete.
- R08 canvas plus inspector, nested loops and Then/Else lists, save, publish, validation, and every current block type.

### Gaps closed

- Conversation recovery now shows retry, reconcile, cancel, skip, and fresh-session handoff when the projection offers them. Uncertain outcomes keep distinct copy and still do not offer a blind retry.
- Inbox and the workflow library initialize the change cursor before polling, so opening those pages does not treat historical changes as a live update.
- Inbox reloads ignore stale responses. Per-row Mark read and Mark all read ignore repeat clicks while a mark is in flight.
- The for-each inspector now edits item variables and can insert a nested every-N condition. Every-N remains a condition, not a new schema field.
- Draft validation errors select the matching canvas step, including Then and Else children.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 22 passed
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated inbox 401, unauthenticated workflows 401, inbox 379 rows across 8 pages with 7 response rows keeping `interaction=`, workflows 30 with no sample seed names, generated nested draft created at version 0, save 200 label `Start updated`, draft validate true, publish validate true, generated draft deleted

### Limitations

- Preview, history, and dedicated run-details restyle remain for R09
- Settings restyle remains for R10
- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Mark all read was not executed against the live unread set
- Live publish of the generated draft was not executed
- R08 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live Mark all read against the unread notification set
- Live publish of a generated workflow draft

### Next

Wait for the owner. Do not start R09 until asked. Auto Plan was not seeded.

## Redesign R09 — Workflow preview, history, and run details

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R09 added dedicated preview, history, version, and run-details screens over the existing validate, history, and run APIs. The builder still links to those screens. PHP remains the interpreter. The browser does not advance runs.

### What changed

- Preview lives at `/workflows/:workflowId/preview`. It validates the saved draft, shows the execution table, sample inputs, and Publish version only after publish validation succeeds.
- Unknown loop totals stay labeled unknown. A known preview total is shown only when the current preview reports it. No sample “32 estimated prompts” and no invented percentage.
- History lives at `/workflows/:workflowId/history` with Versions and Run history tabs. Current version is marked. View opens a read-only published program at `/workflows/:workflowId/history/:version`.
- Run history shows session, pinned version, known completed/total or unknown, status, Open, and Open conversation. A later publish does not rewrite a pinned run.
- Run details live at `/workflows/:workflowId/runs/:runId` with status, completed prompts, current step, and prompt execution history. View and Open conversation return to the live session.
- Live pause, resume, insert, and cancel stay in the conversation queue. Conversation details now also link to run details.
- Login `?next=` already allowed `/workflows/...` paths. Route tests now cover the new preview, history, and run-details paths.
- Auto Plan was not seeded. Mockup sample rows and invented change summaries were not copied.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 23 passed
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated workflows 401, generated loop draft created, validate without samples left `promptCount` null and `estimate` true, publish validate with two sample items reported prompt total 2, generated draft had no runs, published version GET 200, live run detail GET returned `progressPercent` null, generated draft deleted

### Limitations

- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Live publish of a generated workflow draft was not executed
- Sequence started/finished times stay blank when the run projection does not report them
- Settings restyle remains for R10
- R09 work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live publish of a generated workflow draft

### Next

Wait for the owner. Do not start R10 until asked. Auto Plan was not seeded.

## Redesign R09 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

This pass rechecked R09 against the plan and mockups 18, 19, and 33. Remaining preview, history, and run-details gaps were closed. R10 was not started.

### Gaps closed

- Preview loop rows stay grouped, matching the execution table. Nested loop children no longer reuse the grouped order range.
- Preview reloads the saved draft after another client changes the workflow, revalidates publish immediately before publishing, and keeps array or object sample inputs in a textarea.
- History now shows published versions and recent runs together, matching the history screen. Tabs still jump to each section. Version and run lists reload after live changes, and a missing version stays an error.
- Run details reject a run that does not belong to the workflow in the URL. Prompt rows are numbered. Started and finished times come from the conversation transcript or queue when those records exist, otherwise they stay blank.
- The workflow library More menu now links to Preview and History.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm --filter @agentator/web test` exit 0, 23 passed
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated workflows 401, generated loop draft created, validate without samples left `promptCount` null and `estimate` true, publish validate with two sample items reported prompt total 2, generated draft had no runs, published version GET 200, live run detail GET returned `progressPercent` null, generated draft deleted

### Limitations

- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI check was not run by the agent
- Live publish of a generated workflow draft was not executed
- Sequence finished times stay blank when neither the run projection nor the conversation queue reports them
- Settings restyle remains for R10
- R09 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Full `pnpm test` PHP/e2e suite
- Live publish of a generated workflow draft

### Next

Wait for the owner. Do not start R10 until asked. Auto Plan was not seeded.

## Redesign R10 — Settings, mobile adaptation, and closeout

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

R10 split Settings into five subpages, adapted the desktop redesign for mobile and PWA, restyled the leftover error and crash pages, and kept current extras reachable. Mockup-only controls were not added. Auto Plan was not seeded.

### What changed

- `/settings` redirects to `/settings/worker`. The other subpages are `/settings/credentials`, `/settings/notifications`, `/settings/security`, and `/settings/storage`. Login `?next=` already allowed `/settings/...` paths.
- Local worker shows reachability, last heartbeat, epoch, workspace root, version, concurrency from the saved budget, and enroll/start instructions. The worker still starts on the Mac and connects outbound.
- Credentials show alias, health, and real usage or quota status. Sample percentages were not copied. Add local profile is a modal that queues a Mac request and never collects a secret. Failover, catalogue default model, Fast-mode cost warning, paid-usage budgets, and dashboard no-overage confirmation remain.
- Notifications list registered devices, enable this browser, send a test, and keep preference toggles plus Home Screen instructions. `phoneDeliveryClaimed` stays false unless a real device proof exists. Inbox remains authoritative.
- Security shows the server-configured password, 14-day trusted devices, active sessions, revoke one, revoke all, and log out. Worker pairing uses a separate credential. No in-app password change was added.
- Storage shows attachment counts and editable limits, unused-attachment deletion, and authenticated diagnostics. Database size is not reported by the storage API, so the page says so. Workspace-memory configure and conversation export were not added.
- Mobile layout keeps the collapsible sidebar, stacked conversation and queue, 44px taps, and a reachable composer. The service worker still caches only the public shell and skips `/api/`. Logout still clears private caches.
- Conversation “Manage credentials” now opens `/settings/credentials`.
- Error and crash pages use the dark panel layout.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm test` exit 0
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated diagnostics, credentials, storage, devices, workspace, and push returned 401; login succeeded; diagnostics `status` ok, `phoneDeliveryClaimed` false, models `grok-4.7` and `grok-4.6`; credentials alias `cached-login` health `ready` quota `unknown` with no percent usage; storage attachment count and retention hours present, no database byte field; devices listed the current session; workspace reachability `stale`, root `local-workspace`; push VAPID configured; capabilities default model `grok-4.7`; logout succeeded

### Limitations

- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI and iPhone checks were not run by the agent
- Desktop mockups do not replace owner-run iPhone checks
- Database storage size is not exposed by the current storage API
- Live worker reachability was `stale` during the API check because the Mac worker was not running
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks
- R10 work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Owner-run iPhone Home Screen, microphone, Plan, archive, and real push checks
- Production HTTPS host checks

### Next

Wait for the owner. The redesign steps are implemented. Do not start a later step until asked. Auto Plan was not seeded.

## Redesign R10 control pass

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

This pass rechecked R10 against the plan and mockups 20 through 24 and 29. Remaining settings, leftover-layout, and closeout gaps were closed. No later step was started.

### Gaps closed

- Local worker, notifications, security, and storage pages now follow the quieter card layout. Extra enroll, replace/remove, budget, install, unsubscribe, and unused-attachment controls stay reachable.
- Credentials keep the alias table and allocation section first. Allowances, token totals, queue replace/remove, and budget caps stay in a details section. Automatic switching is a real per-profile failover control. Usage still shows health and quota status, not sample percentages.
- The add-profile modal rejects an invalid alias, queues the Mac request, and applies the chosen priority after the worker publishes that alias.
- Unknown `/settings/...` paths stay inside the settings subnav instead of dropping to a generic not-found page.
- Diagnostics keep every authenticated check and also show PHP relay, local worker, and agent adapter rows from live data.
- Earlier redesigned screens still use the dark shell, conversation layout, inbox, and workflow routes. Mockup-only controls were not added.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm test` exit 0 on the second full run. The first full run failed in acceptance with `fixture commit lands before the dropped acknowledgement`; a leftover worker process was present during that failure and was gone before the passing re-run
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated diagnostics, credentials, storage, devices, workspace, and push returned 401; login succeeded; diagnostics `status` ok, `phoneDeliveryClaimed` false, models `grok-4.7` and `grok-4.6`; credentials alias `cached-login` health `ready` quota `unknown` priority 10 failover false with no percent usage; storage attachment count and retention hours present, no database byte field; devices listed the current session; workspace reachability `stale`, root `local-workspace`; push VAPID configured and `phoneDeliveryClaimed` false; capabilities default model `grok-4.7`; logout succeeded

### Limitations

- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI and iPhone checks were not run by the agent
- Desktop mockups do not replace owner-run iPhone checks
- Database storage size is not exposed by the current storage API
- Live worker reachability was `stale` during the API check because the Mac worker was not running
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks
- R10 and this control-pass work were uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Owner-run iPhone Home Screen, microphone, Plan, archive, and real push checks
- Production HTTPS host checks

### Next

Wait for the owner. The redesign steps are implemented. Do not start a later step until asked. Auto Plan was not seeded.

## Redesign R01–R10 combined closeout

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`

**Result: PASS**

This pass rechecked the redesign index, all ten plans, the design zip, and the current source. Remaining gaps that could be closed without mockup-only APIs were completed. No later step was started. Plan files were not edited. Auto Plan was not seeded.

### Gaps closed

- Inbox Needs attention now keeps unread completions visible. Application approvals, blocked runs, and unread completions stay listed.
- Native question, permission, and plan-review cards now sit in the transcript timeline instead of after the whole transcript.
- Recovery, quota, pause, dirty-baseline, offline, and severe-error banners stay reachable and are grouped in one status stack.
- Workflow history tabs now show Versions or Run history one at a time.
- Run-details View opens `/conversation/:id?block=` when a prompt block id is present, and the conversation focuses that block.
- Workspace recent commands show structured result fields instead of a raw JSON dump. The folder table labels the shared inventory timestamp as Inventory time.
- Auth loading and the leftover placeholder helper use the dark panel layout.

Standing rules still hold: product name Agentator, catalogue `grok-4.7` / `grok-4.6`, speed standard, reduced transcript, styled native selects, no workspace memory, conversation export, workspace-root change, worker pairing UI, or sleep/reconnect toggles, and no invented workflow percentages.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm test` exit 0
- `pnpm build` exit 0
- Authenticated checks on PHP `8200`: unauthenticated diagnostics, credentials, storage, devices, workspace, push, inbox, workflows, and capabilities returned 401; login succeeded; diagnostics `status` ok, `phoneDeliveryClaimed` false, models `grok-4.7` and `grok-4.6`; credentials alias `cached-login` health `ready` remaining quota `unknown` with no percent usage; storage attachment count and retention hours present, no database size field; devices listed the current session; workspace reachability `offline`, root `local-workspace`; push VAPID configured and `phoneDeliveryClaimed` false; inbox returned items; workflows listed 30 definitions and Auto Plan count 0; capabilities default model `grok-4.7`; logout succeeded

### Limitations

- Browser, viewport, screenshot, and click-through UI checks were not run
- Owner-driven UI and iPhone checks were not run by the agent
- Desktop mockups do not replace owner-run iPhone checks
- Database storage size is not exposed by the current storage API
- Live worker reachability was `offline` during the API check because the Mac worker was not running
- Mockup sample data such as Orchestrator branding, Auto Plan seed, Composer 2.5, Fast routing, invented percentages, and tool logs were not copied
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks
- Combined closeout work was uncommitted at the time of the receipt

### Tests not run

- Browser, viewport, screenshot, and click-through UI checks
- Owner-run iPhone Home Screen, microphone, Plan, archive, and real push checks
- Production HTTPS host checks

### Next

Wait for the owner. The redesign closeout is complete. Do not start a later step until asked. Auto Plan was not seeded.

## FTP deploy script

**Result: script ready. Live FTP upload not run.**

Date: 2026-12-28  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: owner-requested `pnpm bad` FTP deploy, matching the local Drawing.Me-TS flow. Public files go to `public_html/workspace/Agentator`. Private PHP files go to `agentator-private`. The SPA, API, service worker, and worker URLs work under that subdirectory.  
Out of scope: live FTP upload, production MySQL setup, production HTTPS proof, iPhone checks, commit, and push.

### Commands

- `pnpm lint` exit 0
- `pnpm typecheck` exit 0
- `pnpm test` exit 0
- `pnpm build` exit 0
- `AGENTATOR_BASE=/workspace/Agentator/ pnpm build:web` wrote `/workspace/Agentator/` asset URLs
- `node scripts/deploy.js` without FTP settings exited 1 and did not upload

### Limitations

- Live FTP upload was not run
- Production MySQL, private server `.env`, migrations, and HTTPS remain owner/host setup
- Browser, viewport, screenshot, and click-through UI checks were not run
- iPhone checks were not run
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks
- Deploy work is uncommitted

### Tests not run

- Live FTP upload
- Production HTTPS host checks
- Owner-run iPhone checks

### Next

Wait for the owner. Run `pnpm bad` only when a live upload is wanted. Do not start a later step until asked. Auto Plan was not seeded.

## Automatic production migrations

**Result: PASS for local automatic migration. Live production host not run.**

Date: 2026-12-29  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: after deploy, the first valid API or health request applies pending migrations under a database lock and fails closed if the schema is still incomplete.  
Out of scope: live FTP upload, production MySQL backup, worker enrollment without a host shell, iPhone checks, and push.

### Commands

- `php apps/server/bin/test.php` exit 0
- `php apps/server/bin/migrate.php` reported no pending migrations
- `node tests/e2e/smoke.mjs` exit 0
- `pnpm test` exit 0
- Empty throwaway database `agentator_automigrate_test` reached schema `20261227_0024_reliability_indexes` from `/api/v1/health`

### Limitations

- Automatic migration does not create a MySQL backup
- Worker enrollment still needs a database write; the current enroll CLI uses the local `.env` database
- Production HTTPS host checks were not run
- Browser, viewport, screenshot, and click-through UI checks were not run
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks

### Tests not run

- Live production migration on the FTP host
- Production HTTPS host checks
- Owner-run iPhone checks

### Next

Wait for the owner. After `pnpm bad`, open the site or `/api/v1/health` so the hosted API can apply pending migrations. Do not start a later step until asked. Auto Plan was not seeded.

## Relative private storage path

**Result: PASS for local relative storage resolution. Live production host not run.**

Date: 2026-12-29  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: `PRIVATE_STORAGE_PATH=storage` resolves against the private app root. Absolute paths still work. Parent-relative paths and storage inside the public root are rejected.  
Out of scope: live FTP upload, production HTTPS proof, iPhone checks, and push.

### Commands

- `php apps/server/bin/test.php` exit 0
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0
- Health accepts `PRIVATE_STORAGE_PATH=storage` and rejects `PRIVATE_STORAGE_PATH=public`

### Limitations

- Production still needs `PRIVATE_STORAGE_PATH=storage` in the private server `.env`
- Later deploys keep the existing remote `.env`
- Browser, viewport, screenshot, and click-through UI checks were not run
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks

### Tests not run

- Live production upload with the relative storage path
- Production HTTPS host checks
- Owner-run iPhone checks

### Next

Wait for the owner. Keep `PRIVATE_STORAGE_PATH=storage` in `.env.production` before the first deploy. Do not start a later step until asked. Auto Plan was not seeded.

## Full workspace inventory

**Result: PASS for local full-workspace inventory. Live production host not run.**

Date: 2026-12-30  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: the worker can inventory `/Users/cippo/Workspace`. Publish accepts up to 5000 folders, JSON bodies up to 2097152 bytes, and the scan stops at that folder cap across sibling directories. Inventory publish writes folders in batches. The UI folder list pages far enough to show the published inventory.  
Out of scope: live production deploy, iPhone checks, and push.

### Commands

- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0
- Worker tests: 87 passed, including the sibling-directory folder-cap scan
- Queue tests: 501-folder publish accepted; 5001-folder publish rejected
- Smoke e2e rejects a JSON body larger than `JSON_BODY_MAX_BYTES`

### Limitations

- Inventory still scans to depth 4 and publishes at most 5000 folders
- Hidden directories, `.git`, `node_modules`, `vendor`, `dist`, `build`, `coverage`, `.next`, `.cache`, `.turbo`, `.env`, and `.ssh` stay excluded
- Local `.env` now has `WORKSPACE_ROOT=/Users/cippo/Workspace` and `JSON_BODY_MAX_BYTES=2097152`
- A later production deploy keeps the existing remote `.env`; that file must also have `JSON_BODY_MAX_BYTES=2097152`
- The live worker and PHP API on port 8200 were stopped for the shared-database test run
- Browser, viewport, screenshot, and click-through UI checks were not run
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks

### Tests not run

- Live worker inventory of `/Users/cippo/Workspace` after restart
- Production HTTPS host checks
- Owner-run iPhone checks

### Next

Restart the local PHP API, then run `pnpm worker:start` so the worker reloads `WORKSPACE_ROOT=/Users/cippo/Workspace`. Do not start a later step until asked. Auto Plan was not seeded.

## Two-level project folder inventory

**Result: PASS for local two-level inventory. Live worker restart not run.**

Date: 2026-12-30  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Scope completed: inventory now lists only the first two folder levels under `WORKSPACE_ROOT`. A project session still gives the agent the chosen project root, and the agent explores files inside that root. Unreferenced folders deeper than two levels leave the published inventory. Missing first-level or second-level folders stay visible as unavailable.  
Out of scope: live production deploy, iPhone checks, and push.

### Commands

- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` exit 0
- Worker tests: 88 passed, including the two-level inventory scan
- Queue tests: unreferenced `Me/Agentator/apps` left the inventory after a two-level republish

### Limitations

- Level-1 grouping folders such as `Me` are listed together with level-2 project folders such as `Me/Agentator`
- Inventory still publishes at most 5000 of those folders
- Hidden directories and the existing excluded names stay skipped
- The live worker was not restarted against `/Users/cippo/Workspace` after this change
- Browser, viewport, screenshot, and click-through UI checks were not run
- Step 34 remains BLOCKED until the owner completes the remaining iPhone, production-host, and real mobile-push checks

### Tests not run

- Live worker inventory of `/Users/cippo/Workspace` after restart
- Production HTTPS host checks
- Owner-run iPhone checks

### Next

Restart the local PHP API, then run `pnpm worker:start`. Do not start a later step until asked. Auto Plan was not seeded.

