# Provider capabilities — Steps 01–02

Captured: 2026-12-24. Transport is **not** finalized. SDK, CLI headless, and ACP remain candidates until Step 03. Step 02 proved CLI/ACP session behavior and a candidate isolation method. See `docs/adr/isolation-candidate.md`.

Pinned candidates:

| Runtime | Pinned version | Notes |
|---|---|---|
| Grok Build CLI | `2.0.21` (`87734434fd21`, public `1.0.112`) | Installed at `/Users/cippo/.local/bin/grok`. `grok about` reported `2.0.25` available. This step did not auto-update. |
| TypeScript SDK | `@cursor/sdk@1.7.0` | Published npm name retained after the Grok Build rebrand. Engines: Node `>=22.13`. Types: `dist/esm/index.d.ts`. |
| Node | `v26.13.1` | Local Mac. |
| ACP | protocolVersion `1` on CLI `2.0.21` | Initialize, `session/new`, `session/prompt`, `session/load`, and `session/set_mode` probed. |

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
| Local session resume | Yes. `-r` / `-c` | Yes. Serial resume kept native context; idle resume restored `STEP02_TOKEN_ALPHA` | Interrupted in-flight turn is uncertain | Continuity session `8a3f655e-2c85-47b0-bfdc-b78e3cc1be20` |
| Native Agent mode | Yes. Default conversation mode | Yes. Default headless turns succeeded | Headless CLI resume did not leave Plan | Smoke reply `STEP01_OK`; Step 02 Agent turns |
| Native Plan mode | Yes. TUI `/plan`, `--permission-mode plan`, `--no-plan` | Yes. `--permission-mode plan` produced a native CreatePlan artifact; `hello.txt` stayed unchanged | Headless `exit_plan_mode` is not approved | Session `c506f8a1-008a-4316-8fca-99bf4c2cb3b8`; `tests/fixtures/native-session-spike/evidence/plan-artifact.md` |
| Model options / override | Yes. `-m` / `--model` | Yes. Same session switched `grok-4.7` → `grok-4.6` and kept the remembered token | Fast vs standard not exercised | Session `bf65e6c2-57fd-49b3-b518-670ca2527fd3` usage `modelUsage` |
| Multi-root / extra dirs | Yes. `--add-dir` | Partial. Custom sandbox `read_write` granted RepoB | `--add-dir` refused sibling folders that share one parent, and refused a read-only extra dir | Step 02 confinement probes |
| Attachments / file refs | `--prompt-json` content blocks documented | Yes. `resource_link` returned the file token and stored a URI, not inflated padding. Unknown `file` / `file_ref` variants failed closed | Missing `resource_link` did not yield a dedicated CLI attach error; `--prompt-file` inflates file text into the prompt | Sessions `024e0fdc-dc54-4e2a-ae5e-86b997e96768`, `ee57ba6e-30a5-4c46-9ea5-45fb21c61cef` |
| Interaction / question events | TUI Plan questions documented | No | Headless/ACP question round-trip still Step 03 | Plan-mode docs |
| Permission requests | Yes. `--permission-mode`, `--allow`, `--deny` | Partial. Sandboxed Write tool was blocked by permissions configuration; shell writes in allowed roots succeeded with `--always-approve` | Interactive permission round-trip unproven | Step 02 daemon logs |
| Plan review | TUI approval screen documented | Partial. Native plan artifact existed; ACP load reported `currentModeId: plan` | TUI review UI not used | Session `c506f8a1-008a-4316-8fca-99bf4c2cb3b8` |
| Usage metadata | Yes. `grok usage --json` and `grok usage SESSION_ID` | Yes. Plan weekly pool and per-session tokens. Daemon-route sessions also persist `usage.json` | Dollar cost absent from session usage. `grok usage` missed daemon session `ffad004b-9528-4ea4-95d3-989d136b1644` | Smoke evidence; Step 02 `grok usage` / `usage.json` |
| Credential / entitlement refs | Yes. `grok whoami`, `grok about` | Yes. Logged-in Ultra account | Email redacted in receipts. Cross-account session access not assumed. Sandboxed macOS tools could still read `~/.grok/auth.json` | Probe; Step 02 confinement |
| Recovery / inspect turn | Partial. sessions list/search; usage by session | Partial. Idle resume proven. Interrupted turn left `grok-unfinished-prompts` and omitted turn-1 usage. Ambiguous commit reconciled from native ids plus Git receipt | Exactly-once side effects not claimed | Sessions `860afa99-552b-4de6-b253-d8f2d2d87bfb`, `ffad004b-9528-4ea4-95d3-989d136b1644` |
| Headless permission flow | Headless modes such as `dontAsk` documented for enterprise | Partial. Spike used `--always-approve` so confinement probes reached the sandbox | Product must not treat always-approve as isolation | Permissions docs; Step 02 ADR |
| Sandbox read confinement | `--sandbox` exists | Yes for macOS filesystem on custom `strict` profile. Neighbor, aliases, subprocess, Git neighbor, hooks, read-only Git mutation, and worker-secret fixtures denied | macOS child network is proxy-only. Linux Grok in Docker proved adapter-path network allow/deny on volume roots. Bind-mounted host checkouts were not writable under that Linux sandbox | `docs/adr/isolation-candidate.md` |

## ACP (`grok agent stdio`, version 2.0.21)

Initialize, `session/new`, `session/prompt`, `session/load`, and `session/set_mode` were run. Permission cards and elicitation were not exercised. A protocol specification does not guarantee Grok exposes optional capabilities.

| Capability | Documented | Proven on installed version | Unsupported / unknown | Evidence |
|---|---|---|---|---|
| Local session create | Yes. `session/new` | Yes. Session `c2688b11-8a9f-499a-875e-a7e724bfa251` | — | ACP `session/new` |
| Local session resume | Yes if `loadSession` / resume capability | Yes. `session/load` restored the Plan session | `session/resume` without history replay not separately proven | Load of `c506f8a1-008a-4316-8fca-99bf4c2cb3b8` |
| Native Agent mode | Product TUI has Agent mode | Yes. `session/set_mode` left Plan; `hello.txt` then received `STEP02_PLAN_OK` | Advertised Agent id is `default`; `agent` was also accepted | ACP load modes `default`/`plan`/`ask` |
| Native Plan mode | TUI Plan mode documented | Yes. Loaded session reported `currentModeId: plan` and a `plan` session update | Initialize `availableCommands` still did not advertise `plan` | ACP load of the Plan session |
| Model options / override | Happier comparison says models come from the ACP session | Partial. CLI `grok models` listed first-party and third-party IDs | ACP live model inventory not captured in the compact initialize summary | `grok models` |
| Multi-root / extra dirs | CLI `--add-dir`; ACP cwd on `session/new` | No | Unproven | CLI help |
| Attachments / file refs | ACP `promptCapabilities.image` | Partial. Initialize advertised `image: true`, `audio: false`, `embeddedContext: true` | Image prompt not sent | ACP initialize |
| Interaction / question events | ACP optional `elicitation/create` | No | Not advertised in the compact initialize summary; unproven | ACP overview |
| Permission requests | ACP baseline `session/request_permission` | No | Not exercised | ACP overview |
| Plan review | TUI documented | No | Unproven on ACP | Plan-mode docs |
| Usage metadata | ACP `session/update` can include usage | No | Unproven on a live ACP turn | ACP overview |
| Credential / entitlement refs | ACP `authenticate` | Partial. Advertised `cached_token` and `grok.com` | Authenticate call not sent after initialize | ACP initialize |
| Recovery / inspect turn | `session/load`, `sessionCapabilities.close` | Partial. `session/load` exercised | Close/reconcile after crash unproven | ACP load |
| Headless permission flow | ACP client must answer permission requests | Partial. Spike answered nothing extra because `--always-approve` / `yoloMode` was used | Restrictive ACP permission mediation unproven | ACP overview |
| Sandbox read confinement | Separate from ACP | Partial. CLI sandbox proven. ACP client advertised fs/terminal mediation; Grok did not invoke those client methods | ACP is not itself the filesystem or network boundary | Session `c2688b11-8a9f-499a-875e-a7e724bfa251`; isolation ADR |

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
| Hard quota exhaustion | Documented allowance exhausted | `{ "code": "USAGE_LIMIT_EXCEEDED" }` | Later: pause, preserve queue, no extra-cost fallback by default. |
| Auth failure | Invalid/revoked key, forbidden, billing disabled | Live SDK: `{ "status": 401, "message": "Invalid User API Key" }` | Do not retry a revoked or forbidden credential indefinitely. Do not log the secret. |
| Account restriction | Provider restriction distinct from throttle | `{ "status": 403, "code": "PLAN_REQUIRED" }` | Record. Do not scrape private dashboards. |
| Unknown | Unclassified error, including gated features | `{ "status": 403, "code": "feature_unavailable" }` | Unknown is not presumed quota exhaustion. |

Billed-amount classes: `zero`, `pending`, `unknown`, `reported`. The smoke run is `unknown` because session usage omitted cost. `payAsYouGo.usedCents: 0` is a separate prepaid-spend observation, not a substitute for per-turn billed cost.

Profile health states reserved for later: `unknown`, `ready`, `exhausted`, `throttled`, `auth_failed`, `disabled`, `unavailable`. Current observed profile health for the cached Ultra login: `ready` for a tiny included first-party call. Remaining weekly quota was not derived from list price.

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

## Appendix A outstanding gates

Still unproven after this step:

- Native Plan questions and permission round-trip on official machine interfaces
- Quota measurements and authorized failover
- Production PHP host constraints
- iPhone Web Push
- Product worker mapping of live Mac checkouts into the Linux sandbox path
- SDK live session, Plan, and confinement behavior
- Dedicated CLI error for a missing `resource_link`

Do not claim those gates from Steps 01–02.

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
