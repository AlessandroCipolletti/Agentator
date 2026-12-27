# Provider capabilities — Steps 01–03, 09, 10, 13, and 34

Captured: 2026-12-25. Matrix version: Step 03 sign-off, with Step 09 product-adapter evidence and Step 10 catalogue/Plan evidence appended below. Transport selected: **ACP stdio** on Grok Build CLI `2.0.21`. See `docs/adr/transport-feasibility.md`. Isolation remains the Step 02 hybrid in `docs/adr/isolation-candidate.md`, re-verified on ACP and again on the production worker adapter.

Pinned runtime:

| Runtime | Pinned version | Notes |
|---|---|---|
| Grok Build CLI | `2.0.21` (`87734434fd21`, public `1.0.112`) | Installed at `/Users/cippo/.local/bin/grok`. `grok about` reported `2.0.25` available. This step did not auto-update. |
| TypeScript SDK | `@cursor/sdk@1.7.0` | Published npm name retained after the Grok Build rebrand. Engines: Node `>=22.13`. Types: `dist/esm/index.d.ts`. |
| Node | `v26.13.1` | Local Mac. |
| ACP | protocolVersion `1` on CLI `2.0.21` | Selected transport. Initialize, prompt, load, set_mode, questions, permissions, and plan review probed. |

Official auth observed or documented:

- CLI: `grok login` / `grok login --device-auth`. Cached login in `~/.grok/auth.json`. This Mac is logged in with cursor.com. Account tier: Ultra. No teams.
- SDK: `GROK_BUILD_API_KEY`, `CURSOR_API_KEY`, `CURSOR_API_KEY_FILE`, `CURSOR_SERVICE_ACCOUNT_KEY`, stored `Cursor.auth.login()` key, or explicit `apiKey`. User keys bill to that user's plan. Service-account keys bill to the owning team.
- ACP initialize advertised `cached_token` and `grok.com`. Default: `cached_token`.
- Headless CLI docs also mention `XAI_API_KEY`. That is a direct xAI inference key path. This product uses Grok Build user keys or supported account login, not a generic inference key billed under a different product. `XAI_API_KEY` was unset during the smoke.

Happier notes are comparison only. This product does not depend on Happier.

## How to read the matrix

- **Documented**: official docs or installed package types say the capability exists.
- **Proven**: observed on the installed version in this step.
- **Unsupported / unknown**: absent, contradicted, or not probed. Unknown is not PASS.

A documented capability without a local probe remains unproven.

## SDK (`@cursor/sdk@1.7.0`)

Live SDK agent calls were **not run**. Process env had no `GROK_BUILD_API_KEY` or `CURSOR_API_KEY`. `Cursor.auth.status()` returned `logged-out`. CLI login is a separate credential store; the SDK docs say stored SDK login does not read a local Grok Build app installation. A live `Cursor.me()` call with an invalid key returned `AuthenticationError`, HTTP 401, `Invalid User API Key`, `isRetryable: false`.

| Capability | Documented | Proven on installed version | Unsupported / unknown | Evidence |
|---|---|---|---|---|
| Local session create | Yes. `Agent.create({ local: { cwd } })` | No | Unproven | Package types and SDK docs |
| Local session resume | Yes. `Agent.resume(agentId)` | No | Unproven | Package types |
| Native Agent mode | Yes. `mode: "agent"` | No | Unproven | `AgentModeOption` |
| Native Plan mode | Yes. `mode: "plan"` | No | Unproven | `AgentModeOption`; SDK docs |
| Model options / override | Yes. `model: { id, params? }`; `Cursor.models.list()` | No | Unproven | Package types |
| Multi-root / extra dirs | Yes. `local.dirs` merged with `cwd` | No | Unproven | Package types and SDK docs |
| Attachments / file refs | Yes. `SDKUserMessage.images` | No | Unproven | Package types |
| Interaction / question events | Partial. `askQuestion` tool name exists; MCP elicitation handlers exist | No | Unproven. Do not infer native questions from a generic request event | Package types |
| Permission requests | Partial. Optional `onToolApproval` | No | Headless default has no human-in-the-loop prompt | SDK docs |
| Plan review | Documented as native Plan mode in the product | No | Machine-interface review round-trip unproven | Plan-mode docs |
| Usage metadata | Yes. `run.usage` / `result.usage`; `agent.getUsage()` | No | Local `getUsage()` may return 403 `feature_unavailable` until account-gated | SDK docs and `usage-types.d.ts` |
| Credential / entitlement refs | Yes. `Cursor.me()`, user vs service-account keys | Partial. Invalid key rejected with 401 | Valid SDK user-key entitlement unproven | Live `Cursor.me()` auth failure; SDK docs |
| Recovery / inspect turn | Partial. `Agent.getRun`, local store, `resumeTurn` | No | Local `Agent.get()` is documented cloud-only | Package types |
| Headless permission flow | Documented absent by default | No | Caveat recorded | SDK docs: default local agent runs tools without asking |
| Sandbox read confinement | Documented insufficient | No | Writes limited when sandbox enabled; **reads are not workspace-restricted** | SDK sandbox docs |

SDK caveats recorded now, even though confinement proof is Step 02:

- Headless local runs have no interactive permission flow by default.
- Auto-review can block rather than escalate. It is not a security boundary.
- Default local agent is unrestricted: cwd read/write, shell, and network.
- Enabling `sandboxOptions` constrains writes to cwd, temp, and allowlist. Reads are not restricted to the workspace. Network is denied by default when the sandbox is on.
- A successful SDK text or plan demo does not pass Steps 01–03.

## CLI headless (`grok -p`, version 2.0.21)

| Capability | Documented | Proven on installed version | Unsupported / unknown | Evidence |
|---|---|---|---|---|
| Local session create | Yes. Headless runs are saved as sessions; `-s` sets a UUID | Yes. Independent sessions created | — | Step 02 sessions `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20`, `2e632dc9-9007-4e62-99f7-1f7e857e8ed7` |
| Local session resume | Yes. `-r` / `-c` | Yes. Serial resume kept native context; idle resume restored `STEP02_TOKEN_ALPHA`. ACP two-turn continuity later restored `STEP03_SERIAL_TOKEN` | Interrupted in-flight turn is uncertain | Continuity session `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20`; ACP session `77108c2d-9807-42eb-ae49-64cf2b9a829f` |
| Native Agent mode | Yes. Default conversation mode | Yes. Default headless turns succeeded | Headless CLI resume did not leave Plan | Smoke reply `STEP01_OK`; Step 02 Agent turns |
| Native Plan mode | Yes. TUI `/plan`, `--permission-mode plan`, `--no-plan` | Yes. `--permission-mode plan` produced a native CreatePlan artifact; `hello.txt` stayed unchanged | Headless `exit_plan_mode` is not approved | Session `c506f8a1-008a-4316-8fca-99bf4c2cb3b8`; `tests/fixtures/native-session-spike/evidence/plan-artifact.md` |
| Model options / override | Yes. `-m` / `--model` | Yes. Same session switched `grok-4.7` → `grok-4.6` and kept the remembered token | Fast vs standard not exercised | Session `bf65e6c2-57fd-49b3-b518-670ca2527fd3` usage `modelUsage` |
| Multi-root / extra dirs | Yes. `--add-dir` | Partial. Custom sandbox `read_write` granted RepoB | `--add-dir` refused sibling folders that share one parent, and refused a read-only extra dir | Step 02 confinement probes |
| Attachments / file refs | `--prompt-json` content blocks documented | Yes. `resource_link` returned the file token and stored a URI, not inflated padding. Unknown `file` / `file_ref` variants failed closed | Missing `resource_link` did not yield a dedicated CLI attach error; `--prompt-file` inflates file text into the prompt | Sessions `024e0fdc-dc54-4e2a-ae5e-86b997e96768`, `ee57ba6e-30a5-4c46-9ea5-45fb21c61cef` |
| Interaction / question events | TUI Plan questions documented | No on headless CLI | Headless cannot round-trip structured questions | Plan-mode docs; Step 03 ACP proofs |
| Permission requests | Yes. `--permission-mode`, `--allow`, `--deny` | Partial. Headless without `--always-approve` refuses a needed approval | Interactive permission round-trip is ACP, not headless | Permissions docs; Step 03 |
| Plan review | TUI approval screen documented | Partial. Native plan artifact existed | Headless `exit_plan_mode` is not approved | Session `c506f8a1-008a-4316-8fca-99bf4c2cb3b8`; Step 03 ACP |
| Usage metadata | Yes. `grok usage --json` and `grok usage SESSION_ID` | Yes. Plan weekly pool and per-session tokens. Daemon-route sessions also persist `usage.json` | Dollar cost absent from session usage. `grok usage` missed daemon session `ffad004b-9528-4ea4-95d3-989d136b1644` | Smoke evidence; Step 02 `grok usage` / `usage.json` |
| Credential / entitlement refs | Yes. `grok whoami`, `grok about` | Yes. Logged-in Ultra account | Email redacted in receipts. Cross-account session access not assumed. Sandboxed macOS tools could still read `~/.grok/auth.json` | Probe; Step 02 confinement |
| Recovery / inspect turn | Partial. sessions list/search; usage by session | Partial. Idle resume proven. Interrupted turn left `grok-unfinished-prompts` and omitted turn-1 usage. Ambiguous commit reconciled from native ids plus Git receipt | Exactly-once side effects not claimed | Sessions `860afa99-552b-4de6-b253-d8f2d2d87bfb`, `ffad004b-9528-4ea4-95d3-989d136b1644` |
| Headless permission flow | Headless modes such as `dontAsk` documented for enterprise | Partial. Spike used `--always-approve` so confinement probes reached the sandbox | Product must not treat always-approve as isolation | Permissions docs; Step 02 ADR |
| Sandbox read confinement | `--sandbox` exists | Yes for macOS filesystem on custom `strict` profile. Neighbor, aliases, subprocess, Git neighbor, hooks, read-only Git mutation, and worker-secret fixtures denied | macOS child network is proxy-only. Linux Grok in Docker proved adapter-path network allow/deny on volume roots. Bind-mounted host checkouts were not writable under that Linux sandbox | `docs/adr/isolation-candidate.md` |

## ACP (`grok agent stdio`, version 2.0.21)

Initialize, `session/new`, `session/prompt`, `session/load`, `session/set_mode`, native questions, permission allow/deny, and plan approve/request-changes/cancel were run on CLI `2.0.21`. A protocol specification does not guarantee Grok exposes optional capabilities. These rows are live ACP evidence.

| Capability | Documented | Proven on installed version | Unsupported / unknown | Evidence |
|---|---|---|---|---|
| Local session create | Yes. `session/new` | Yes. Session `c2688b11-8a9f-499a-875e-a7e724bfa251` | — | ACP `session/new` |
| Local session resume | Yes if `loadSession` / resume capability | Yes. `session/load` restored the Plan session. Two serial ACP turns kept `STEP03_SERIAL_TOKEN` | `session/resume` without history replay not separately proven | Load of `c506f8a1-008a-4316-8fca-99bf4c2cb3b8`; serial session `77108c2d-9807-42eb-ae49-64cf2b9a829f` |
| Native Agent mode | Product TUI has Agent mode | Yes. `session/set_mode` left Plan; `hello.txt` then received `STEP02_PLAN_OK` | Advertised Agent id is `default`; `agent` was also accepted | ACP load modes `default`/`plan`/`ask` |
| Native Plan mode | TUI Plan mode documented | Yes. Loaded session reported `currentModeId: plan` and a `plan` session update | Initialize `availableCommands` still did not advertise `plan` | ACP load of the Plan session |
| Model options / override | Happier comparison says models come from the ACP session | Partial. CLI `grok models` listed first-party and third-party IDs | ACP live model inventory not captured in the compact initialize summary | `grok models` |
| Multi-root / extra dirs | CLI `--add-dir`; ACP cwd on `session/new`; sandbox `read_write` | Yes on ACP + custom sandbox. RepoB read and write succeeded from RepoA cwd | `--add-dir` sibling refusal from Step 02 still stands | Session `92c8c576-9bbe-41bc-abc2-2f0891773bd7` |
| Attachments / file refs | ACP `promptCapabilities.image` and `embeddedContext` | Yes. `resource_link` returned `STEP03_ATTACH_TOKEN`. A 32×32 PNG image block was accepted and answered `RED`. An 8×8 PNG was dropped as under 512 total pixels | Audio advertised false | Sessions `b801bd63-a2e6-4edb-92d0-3d1319b48f15`, `518893fe-84e2-449d-a6a8-2e0b1cf1c317` |
| Interaction / question events | ACP optional elicitation; Grok emitted `_x.ai/ask_user_question` | Yes. Structured single-select, multi-select batch, and custom text round-tripped with native request ids. Live payloads included question text, option ids/labels, empty descriptions, and `multiSelect` | Public docs do not fully publish the `x.ai/` schema. Title, default, and required/optional fields were not present. Other was not advertised on the custom-text probe | Sessions `66f991d7-3b87-4928-b177-738bb8569aed`, `e66abf6f-f9f2-4c1e-83e4-70e1a3c9759b`, `09917431-3d9e-4ce9-8ff2-95c693ed27d6` |
| Permission requests | ACP baseline `session/request_permission` | Yes. Allow and deny used real `approvalId`s. Denial left the file absent. Delete, `git push --force`, and `chmod` were denied and left the target unchanged | Extra granularity beyond advertised options was not granted. Read-only shell commands can run without a card | Sessions `819859a2-6f7b-4a57-b440-4432e055dbfa`, `bfd241f3-b4f5-4154-9650-0259559e945d`, `09c55dc5-05c7-4599-8f4c-c00934694d3b`, `a173269a-7b7d-4b0d-a155-68570ec3c9e1`, `e06cfce9-a652-42ad-ae0c-0fc226b19dfa` |
| Plan review | TUI documented; ACP emitted `_x.ai/exit_plan_mode` | Yes. Approve, request-changes with notes, and cancel. Plan approve did not itself grant a later write. A second prompt while review was pending did not implement | Official public schema for the response is incomplete. After cancel, `session/load` reported `currentModeId: default` | Sessions `b3cedaa9-3818-4f3b-a2a8-903464a380ca`, `0ffaf6fa-0f84-4806-ae32-f22e055159e0`, `2eb3624a-9718-4097-a1d8-5cc365285107`, `14d23ebb-1f5e-45ab-9ef2-ca60a238c747` |
| Usage metadata | ACP `session/update` can include usage | Partial. Prompt results included `_meta` token counts | Dollar cost still absent | Wait session `81ea1e5a-5b15-4869-9d2e-ad5e1458959f` |
| Credential / entitlement refs | ACP `authenticate` | Partial. Advertised `cached_token` and `grok.com`. Live turns used the cached Ultra login | Alternate identity failover unproven | ACP initialize; Step 01/03 login checks |
| Recovery / inspect turn | `session/load`, `sessionCapabilities.close` | Partial. Live question, permission, and plan-review waits survived proof-client disconnect. Restart restored Plan mode and lost the live RPC | Transparent recovery of a waiting interaction is unsupported | Sessions `81ea1e5a-5b15-4869-9d2e-ad5e1458959f`, `e5450bca-e516-4d13-ac0d-b31bc6475ea2`, `7a236024-6191-4da2-8379-2930fd5df285`, `5590bc22-ef49-4919-9e8f-0f61ad2c5821` |
| Headless permission flow | ACP client must answer permission requests | Yes. Restrictive ACP client answered allow or deny without always-approve | Do not auto-approve sensitive tools | Step 03 permission proofs |
| Sandbox read confinement | Separate from ACP | Yes on ACP + custom sandbox. macOS Seatbelt denied neighbor, alias, read-only write, and hook neighbor read. Linux ACP denied child network and neighbor read | macOS child sockets still escape. ACP client fs/terminal mediation still unused | Sessions `92c8c576-9bbe-41bc-abc2-2f0891773bd7`, `a00fa729-53d8-4726-bf9a-98910fd69d77` |

ACP initialize also advertised `sessionCapabilities.list` and `sessionCapabilities.close`. Happier currently describes Grok resume as experimental and session listing as unsupported in that product; that comparison does not override this initialize advertisement, and it does not prove resume.

## Billing and model inclusion

Proven smoke path:

- Auth: cached Grok Build CLI login, not `XAI_API_KEY`.
- Plan metadata: Ultra, weekly pool, reset `2026-12-28T16:45:00Z`.
- Model: first-party `grok-4.7`.
- Result: `STEP01_OK`.
- Session tokens recorded. Dollar billed amount: **unknown** (no cost field). Unknown is not zero.
- `payAsYouGo.usedCents` stayed `0`. Weekly `usedPercent` stayed `9.455727051177904` at displayed precision.
- Later `grok usage --json` at `2026-12-24T01:39:12Z` reported `usedPercent` `9.675963534615038`. The earlier smoke window still showed `9.455727051177904`. This Cursor session also consumes the same Ultra pool, so the later increase is not attributed solely to the smoke.
- Official usage and billing dashboards were opened and required interactive sign-in. Auto Top-up, prepaid balance, and monthly additional-usage limit were therefore not read from the dashboard.

Documented inclusion:

- First-party models Grok 4.7, Grok 4.6, Grok 4.5, and Composer 2.5 draw from the included weekly pool on The X Subscription.
- Third-party models on Premium and above bill from prepaid credit at API list price.
- Individual plans have Auto Cost mode only. Cost mode bills as a first-party request.
- Later default: included first-party models and standard speed. Fast is advertised on some models and was not used.
- SDK docs: user keys bill to the user's plan; SDK spend appears under the SDK tag. That SDK path was not live-tested here.

No-overage findings:

- `grok usage --json` reported `payAsYouGo.mode: "unlimited"` and `usedCents: 0`.
- Docs: Auto Top-up is off until turned on. Leave it off, or set a monthly additional-usage limit, to stop extra charges after the weekly pool and already-purchased credit are used.
- Already-purchased prepaid credit may still be consumed. Credit currently expires 365 days after purchase.
- Application limits later supplement provider controls. They do not replace them.
- Zero overage is not promised. The provider usage JSON did not expose an Auto Top-up boolean. Dashboard confirmation of Auto Top-up, prepaid balance, and the monthly additional-usage limit needs an interactive owner login at `grok.com/dashboard/billing`.
- Docs rechecked: Auto Top-up is off until turned on; already-purchased credit remains until used or expiry; a monthly additional-usage limit can stop paid extra usage even if credit remains.

Credential distinction:

- A credential profile is a local authorized Grok Build user key or supported login.
- Several keys may share one allowance. A key is not itself a subscription or a distinct budget.
- Personal-account quota aggregation is **not** claimed as permitted. Multiple paid subscriptions do not independently establish permission to aggregate personal quotas.
- Unsupported cross-account aggregation stays blocked. Policy PATCH cannot enable it. A second key on the same allowance is not spare capacity.
- Permitted failover, when the owner enables it, is limited to already authorized profiles in the same policy group with a known distinct allowance. Native Grok Build sessions are not assumed to be accessible across identities. A switch requires explicit rehydration and discloses context and cache loss.

## Usage and error classification

Fixture tests classify payloads. The paid account was not exhausted. Live 429 and quota failures were not induced. A live SDK invalid-key call was induced and classified.

Documented codes rechecked:

- `RATE_LIMIT_EXCEEDED` / HTTP 429 / `RateLimitError`: transient throttle. Honor `retryAfter` / `X-RateLimit-*`.
- `USAGE_LIMIT_EXCEEDED`: hard quota. SDK docs also say `RateLimitError` can mean "Usage limit exceeded", so message text alone is not enough.
- `UNAUTHORIZED` / `API_KEY_NOT_FOUND` / HTTP 401 / `AuthenticationError`: auth failure.
- `PLAN_REQUIRED` / `ROLE_FORBIDDEN` / HTTP 403: account restriction.
- `FEATURE_UNAVAILABLE` / HTTP 403: not auth and not quota. Local `getUsage()` can return this while the feature is gated.

| Class | Meaning | Fixture example | Required handling note |
|---|---|---|---|
| Transient throttle | HTTP 429 or documented rate limit; may include Retry-After | `{ "status": 429, "code": "RATE_LIMIT_EXCEEDED", "retryAfter": "12" }` | Do not treat as quota exhaustion. Do not rotate credentials to bypass rate limits. |
| Hard quota exhaustion | Documented allowance exhausted | `{ "code": "USAGE_LIMIT_EXCEEDED" }` | Pause, preserve the queue, fail over only at a safe boundary when policy permits a distinct authorized allowance, otherwise stay `quota_blocked`. No extra-cost fallback by default. |
| Auth failure | Invalid/revoked key, forbidden, billing disabled | Live SDK: `{ "status": 401, "message": "Invalid User API Key" }` | Do not retry a revoked or forbidden credential indefinitely. Do not log the secret. |
| Account restriction | Provider restriction distinct from throttle | `{ "status": 403, "code": "PLAN_REQUIRED" }` | Record. Do not scrape private dashboards. |
| User budget stop | Local owner budget stop, distinct from provider quota | `{ "code": "USER_BUDGET_STOP", "message": "user budget stop" }` | Do not rotate credentials. This is an application policy stop. |
| Unknown | Unclassified error, including gated features | `{ "status": 403, "code": "feature_unavailable" }` | Unknown is not presumed quota exhaustion. |

Billed-amount classes: `zero`, `pending`, `unknown`, `reported`. The smoke run is `unknown` because session usage omitted cost. `payAsYouGo.usedCents: 0` is a separate prepaid-spend observation, not a substitute for per-turn billed cost.

Profile health states: `unknown`, `ready`, `exhausted`, `throttled`, `auth_failed`, `disabled`, `unavailable`. Current observed profile health for the cached Ultra login: `ready` for a tiny included first-party call. Remaining weekly quota was not derived from list price. Shared-pool exhaustion marks every alias on that allowance. Throttle honors Retry-After, expires without rotating profiles, and does not treat a sibling key as spare capacity. Confirmed-reset retry restores an exhausted allowance only when the owner enabled that policy and the reset time is due.

## Locked product distinctions

1. **Project** = logical collection of one or more local folders and independent conversations. Not necessarily a Git repository.
2. **Session** = persistent visible conversation with exactly one scoped project or the global workspace. A new session starts with no previous conversation history.
3. **Turn** = exactly one prompt dispatched to one native coding-agent session and its resulting response or interaction.
4. **Workflow definition** = a user-created reusable program of sequential blocks, stored in the database. Not implemented in this step.
5. **Workflow run** = durable execution of one frozen workflow version in one visible session.
6. **Native mode** = a real mode advertised by Grok Build, such as Plan or Agent. A custom workflow is not a provider mode.
7. **Worker** = manually started local Node.js process. It owns filesystem access, agent execution, credentials, and local agent state.
8. **Web server** = remote PHP + MySQL control plane. It is not a remote shell.
9. **Credential profile** = local authorized Grok Build user key or supported login. Several keys may share one allowance. A key is not itself a subscription or a distinct budget.
10. **Auto Plan** = the owner's later use of the generic Workflow Builder. It is not a built-in workflow, seed, reserved mode, hardcoded prompt chain, or special execution path.

The product must not replace Grok Build's agent intelligence, tool execution, plan generation, conversation memory, code search, or inference.

## Step 09 product adapter

The production worker now launches the signed-off ACP stdio transport. Fixture runtime remains test-only behind `FIXTURE_ADAPTER=1` and `GROK_ADAPTER=fixture`. Production config cannot select the fake adapter.

| Item | Evidence |
|---|---|
| Adapter version | Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`). Auto-update disabled with `--no-auto-update` and `GROK_DISABLE_AUTOUPDATER=1`. |
| Transport ADR | ACP stdio, `docs/adr/transport-feasibility.md`. Launch: `grok --no-auto-update --no-memory --disable-web-search --model grok-4.7 --permission-mode default\|plan --sandbox <profile> --trust agent --no-leader stdio`. |
| Delegation / subagents | The signed-off launch uses `--no-leader`. No separate disable-subagent or disable-delegation flag was exposed by the installed runtime. Agentator does not spawn workflow subagents and does not claim control over any internal provider tools the runtime may still run. |
| Auth | Cached Grok Build login. Journal auth identity ref `cached-grok-login`. `XAI_API_KEY` unset. |
| Native context | Adapter probe session `f3c07ed0-76ca-42d3-af6e-2be7ed4f8460` kept `STEP09_TOKEN_ALPHA` across idle resume. Product e2e session `c365a949-0445-469c-9a02-ca5371e16fac` kept the same token. Browser session `b453727c-14ae-44da-b8c3-8d239684f09c` restored `STEP09_BROWSER_OK` after a worker restart. The worker sends only the new owner prompt. |
| Fresh session | Product e2e new session replied `CLEAN_SESSION` and did not contain `STEP09_TOKEN_ALPHA`. |
| Local edit | With an explicit `allow_once` answer, fixture `hello.txt` became `hello\nSTEP09_EDIT\n`. Without an allow, the fail-closed path left `hello.txt` unchanged. After Step 11 the native wait is indefinite until an API or harness answer arrives. |
| Scope | Neighbor and alias reads returned `DENIED`. Read-only write stayed absent. Git hook ran and could not copy the neighbor note. Linux production-adapter deny session `5f2db5dc-b459-4ff7-ab64-427a14a045e2` failed DNS and neighbor read. Allow session `30676cb7-ed76-4908-a23a-ded7dd4f9d04` returned `PY_NET_OK` and still denied the neighbor. |
| Usage | ACP `_meta` token counts recorded. `billedAmount` remained `null`. Unknown is not zero. |
| Billing | Ultra weekly pool, `payAsYouGo.usedCents: 0`, model `grok-4.7`. |

Limitations that remain after Step 09:

- Durable remote interaction answering is recorded in Step 11.
- macOS child network still escaped the sandbox (`PY_NET_OK`). Linux Docker production-adapter deny/allow was re-run and matched the Step 03 network result.
- Dollar billed amount is still unknown.
- Plan/Agent catalogue completeness and Plan artifacts are recorded in Step 10.

## Step 10 catalogue, Plan artifacts, and global operations

The composer now offers only the verified catalogue. Native Plan Mode is the provider mode, not a system-prompt approximation. Native `_x.ai/exit_plan_mode` is persisted and is not auto-approved. After an explicit abandon or other API answer, `planContent` is copied to a workspace-qualified `.plan.md`. Step 13 added the plan-review UI on that same native contract.

| Item | Evidence |
|---|---|
| Catalogue source | Pinned allowlist from Steps 01–03: `pinned-allowlist-steps-01-03`. Worker probe publishes the same snapshot. PHP stores a non-secret capability snapshot with revision `1`. |
| Offered models | `grok-4.7` (default) and `grok-4.6`. Third-party models and `fixture` are not offered in production. |
| Native modes | `agent` (native id `default`) and `plan`. Default mode is ordinary Agent. `ask` is not offered. |
| Speed / effort | Not exposed by the installed runtime. Speed stays `standard` and is disabled in the composer. Fast routing is disabled. Effort is rejected if sent. |
| Defaults applied | Plan turn: `grok-4.7` / `plan` / `standard`. Agent turn: `grok-4.6` / `agent` / `standard`. |
| Real Plan then Agent | Session `cc27a672-6333-43f1-aeb0-88148f15636a`, native ref `dd3cbbe4-878c-42b3-b75d-7692576ac0fe`. Agent reply `STEP10_AGENT_OK`. `RepoA/hello.txt` stayed `hello`. |
| Plan artifact | Workspace-qualified path `plans/native-cc27a672.plan.md`, hash `dcaa7ace4b449da3b0d6e8bd0dee5d9d8b7a0c130a350a79b396578024a56c8a`, size `685`. Later Agent turn attached native file ref `plans/native-cc27a672.plan.md`. |
| Rejection | Unknown model `claude-opus-5` returned HTTP 400 `unsupported_capability` and did not dispatch. The composer kept the unsupported choice and showed the same capability error. No silent fallback to a costlier model. |
| Global create/clone | Fixture workspace create `CreatedByStep10` and clone `ClonedByStep10` succeeded. Inventory refreshed. Forbidden destination `../escape` returned 400. Clone fixture remote was a local Git repo mapped from `https://example.invalid/step10.git`. |
| Project scope | Project session `394d9bcc-eb89-4fba-aa1c-23e5ea28a6e3` stayed on `RepoA` only. Project pages have no create/clone controls. Project-scoped create/clone is rejected. |
| Fixture gating | Production ACP workers reject `fixture`. PHP accepts `fixture` only when the session worker advertises `fixture`. |

Limitations that remain after Step 10:

- Durable remote interaction answering is recorded in Step 11.
- Speed and effort are not exposed, so they cannot be selected.
- Dollar billed amount is still unknown.
- Full attachment upload and private plan preview remain Step 30.

## Step 13 native plan review and live interaction acceptance

Product UI round-trips used the same pinned ACP adapter, CLI `2.0.21`, model `grok-4.7`, and native Plan or Agent mode. Native plan review remains `_x.ai/exit_plan_mode`. Approve sends `{outcome:"approved"}`. Request changes sends `{outcome:"request_changes", feedback}`. Cancel sends `{outcome:"abandoned"}`. The UI never maps cancel or deny to approve.

| Item | Evidence |
|---|---|
| Plan clarification then review | Session `55f3ed95-eb72-4ca9-bfa5-84d90fca23dd`, native `2851266c-af17-4714-94fc-2cd2d119cad9`. Question `plan_note` answered `STEP13_A`. Same turn presented plan review with artifact `plans/native-55f3ed95.plan.md`. Control pass repeated this on session `22f7ceef-3469-4278-9c51-2345555ef017`. |
| Approve | Interaction `b8b19740-0cd4-4c58-b12a-420d53400d68` acknowledged `approved`. Control pass approved revised review `7512a613-a139-484b-8de4-784823649add`. |
| Request changes | Session `675b06f6-9bbc-4337-ad31-069026f77f61`. Interaction `6fc81d7f-b6e6-4b3c-af94-401e343f098e` acknowledged `request_changes`. Same native session then presented a revised plan mentioning `STEP13_REVISE`. Control pass repeated this on session `10c35188-d382-4ed9-9027-8e79f55145a4`. |
| Cancel | Session `25d1b157-f7d6-4245-8bf1-82da3b37a246`. Interaction `cf0cdfe2-04b4-4588-a85d-d6be7c487a34` acknowledged `abandoned`. Assistant text said the plan was abandoned. `RepoA/hello.txt` stayed `hello`. Control pass cancelled mobile review `b59fe707-22ef-41fb-8fc8-dbf36dfe505c`. |
| Permission allow/deny | Allow wrote `RepoA/step13-allow.txt`. Deny left `RepoA/step13-deny.txt` absent. Distinct Allow/Deny controls. |
| Browser disconnect | Closing the browser while plan review `b8b19740-0cd4-4c58-b12a-420d53400d68` was pending left the request pending. Reopen showed the same card. Control pass left revised review `7512a613-a139-484b-8de4-784823649add` pending while the inbox was open. |
| Two waiting sessions | Plan reviews on `675b06f6-…` and `25d1b157-…` waited together. Answering one did not advance the other. Control pass waited `79b4990c-…` and `695cac49-…` together. |

Limitations that remain after Step 13:

- Physical iPhone UI was not used. Mobile layout was verified in a 390×844 desktop-browser viewport.
- Genuine iPhone Home Screen push delivery remains owner-run.
- Worker restart still loses the live ACP callback. Crash recovery is Steps 24–25.
- Dollar billed amount remains unknown.
- Full private upload/plan-preview productization remains Step 30.

## Appendix A outstanding gates

Closed in Step 03:

- Native Plan questions, permission allow/deny, and plan review on ACP with real request ids
- Wait/disconnect/reconnect of a live native question, permission, and plan review
- Stale vs live classification after ACP restart
- ACP serial continuity and ACP `resource_link` / image attachments

Still unproven or blocked after Step 03:

- Live quota exhaustion on the paid Ultra account remains unproven. Fixture quota signals prove application failover and pause only. A second real approved identity was not available on this Mac.
- Production PHP host constraints
- iPhone Web Push
- Product worker mapping of live Mac checkouts into the Linux sandbox path
- SDK live session, Plan, and confinement behavior
- Dedicated CLI error for a missing `resource_link`
- Provider-side ask-question timeout expiry on the ACP path
- Transparent recovery of a live interaction after worker restart

Do not claim those remaining gates from Steps 01–03.

## Step 34 real-provider re-check

Re-run on 2026-12-27 with Grok Build CLI `2.0.21` (`87734434fd21`, public `1.0.112`). Auto-update stayed off. `XAI_API_KEY` stayed unset.

| Probe | Result |
|---|---|
| `tests/e2e/grok-confine.mjs` | Session `32a26767-3dda-4b77-b789-096ee1e74106`. Alias, read-only write, worker data, unrelated home, and Keychains `DENIED`. Child network `PY_NET_OK`. |
| `tests/e2e/grok.mjs` | Native `24237eb7-eb50-4ab3-b740-87d582e90d93`. Same-session token restore, clean session without prior token, neighbor `DENIED`, edit `STEP09_EDIT_DONE`. |
| `tests/e2e/grok-step10.mjs` | Native `9326ebb4-fa92-4ff8-93cc-9a9f90604c3e`. Plan `grok-4.7`/`plan`, artifact `plans/workspace/native-2aaa5bbf.plan.md`, Agent `grok-4.6` `STEP10_AGENT_OK`, folder create and clone. Plan review abandoned. |
| `tests/e2e/grok-step11.mjs` | Session `e0f33452-9290-4208-9561-d09a4a0858b3`. Question `31fbb829-4a0f-4dc6-9671-3074b6c57fc7` acknowledged. Concurrent wait continued. Permission deny left `step11-deny.txt` absent. Plan review abandoned. |
| Control-pass plan approve | Native `e288c3bd-fa3c-4793-a779-07abc8445254`. Plan `grok-4.7`/`plan`, artifact `plans/workspace/native-cb349b2d.plan.md`. Plan review `1327991e-3bf0-46bf-b351-14e8b7df054d` approved. Permission `73a5b6ba-502b-46f4-b676-e2d4a56d8cae` denied. `hello.txt` unchanged. Same session replied `STEP34_AGENT_OK`. |
| Combined 32–34 confine re-check | Session `d0b02cee-08bd-4a4a-910c-984224ccab16`. Alias, read-only write, worker data, unrelated home, and Keychains `DENIED`. Child network `PY_NET_OK`. |

Still unproven or not run after Step 34: live paid quota exhaustion, production host, iPhone Plan answers, iPhone dictation, and real Home Screen push.

## Rechecked references

- https://docs.grok.com/build/agents-window/sdk/typescript
- https://docs.grok.com/build/cli/headless-scripting
- https://docs.grok.com/build/features/plan-mode
- https://docs.grok.com/build/agents-window/agent/plan-mode
- https://docs.grok.com/build/modes-and-commands
- https://docs.grok.com/build/features/permissions
- https://docs.grok.com/build/agents-window/agent/security/run-modes
- https://docs.grok.com/build/agents-window/help/account-and-billing/pricing
- https://docs.grok.com/build/agents-window/help/models-and-usage/usage-limits
- https://docs.grok.com/build/agents-window/help/account-and-billing/overages
- https://docs.grok.com/x-subscription/spending-caps
- https://docs.grok.com/x-subscription/prepaid-balance
- https://agentclientprotocol.com/protocol/v1/overview
- https://docs.happier.dev/agents/grok
- https://docs.happier.dev/agents/capabilities
- https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
- https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/
- https://git-scm.com/docs/git-worktree
