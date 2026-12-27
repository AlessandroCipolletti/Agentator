# Acceptance report — Step 34

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Result: **BLOCKED**

This report fills A01–A30 from real host, database, suite, and Grok Build evidence. Fixture runtime is application plumbing only. It is not production Grok proof. Browser, viewport, screenshot, and click-through UI checks were not run. Physical iPhone checks were not run. Production HTTPS host checks were not run.

The product is not labeled 100 percent complete. Auto Plan was not seeded.

A later control pass re-checked live mutations, A03 API queueing, profile resources, and a real Grok plan approval. A combined Steps 32–34 control pass then re-ran the full suite, restore drill, diagnostics, secret scan, and the real Grok confine probe. Those results are included below. Mandatory iPhone, production-host, and real mobile-push rows remain NOT RUN.

## Environment

| Item | Value |
|---|---|
| Local host | Mac, PHP 8.5.9, MariaDB 11.8.10, Node v26.13.1, pnpm 10.32.1 |
| API | `http://127.0.0.1:8200` |
| Grok Build CLI | `2.0.21` (`87734434fd21`, public `1.0.112`) |
| Adapter | ACP stdio, `GROK_ADAPTER=acp-stdio` |
| Catalogue | `grok-4.7` default, `grok-4.6`, modes `agent`/`plan`, speed `standard` |
| Schema | `20261227_0024_reliability_indexes` (`schema_meta` 24) |
| iPhone | Not used |
| Desktop UI | Not opened |
| Production PHP host | No URL, SSH, or panel access |

## Commands run in this step

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
php apps/server/bin/restore-drill.php
php apps/server/bin/profile.php
node tests/e2e/grok-confine.mjs
node tests/e2e/grok.mjs
node tests/e2e/grok-step10.mjs
node tests/e2e/grok-step11.mjs
```

Baseline suite exited 0 in 748135 ms. Contracts 18, web 20, worker 86. Smoke, auth e2e, security-host, and secret-scan printed PASS. Production Vite build wrote `dist/assets/index-LxHqwwsf.js` at 456.22 kB.

Live host re-check after the suite: authenticated browser GETs listed in the Step 34 receipt returned 200. Unauthenticated `GET /api/v1/sessions` returned 401. Browser cookie on worker heartbeat returned 401. Worker secret on browser sessions returned 401. Document-root probes for `.env`, source, storage, logs, and backups returned 404.

Control pass re-ran live mutations on 8200, `php apps/server/bin/profile.php` with PHP and the fixture worker running, an API-only A03 offline queue, and a real Grok plan-approve sequence. The full suite was not re-run because this pass changed documentation only.

## A01–A30

| ID | Status | Environment | Evidence |
|---|---|---|---|
| A01 | PASS | Local host API. Desktop/iPhone UI not run. | `tests/e2e/auth.mjs` two devices, refresh, restart, expiry, CSRF, rotation. Live login/logout on 8200. Wrong, revoked, and expired access denied. 14-day TTL is `AUTH_TTL_DAYS=14`. Control pass: second-device login, `GET /auth/devices`, `POST /auth/revoke`, revoked session 401. |
| A02 | PASS | Local host | Live: browser cookie on `/api/v1/worker/heartbeat` 401; worker secret on `/api/v1/sessions` 401. Access is denied. Current wording is 401, not 403. |
| A03 | NOT RUN | iPhone not used | The row requires an iPhone creating a project from cached inventory while the worker is offline. Control pass API path: worker stopped, cached `ReadOnlyLib` used, project and session created, prompt stayed `queued`, worker restart executed the same prompt with a fixture reply. That is not iPhone proof. A dirty `RepoA` reconnect paused `dirty_baseline` instead of dropping the queue. |
| A04 | PASS | Local host + real Grok | Project tests cover one-, three-, and four-root scope. `tests/e2e/grok-step10.mjs` created a folder and cloned an approved fixture repo. |
| A05 | PASS | Real Grok 2.0.21 | `tests/e2e/grok.mjs` native `24237eb7-eb50-4ab3-b740-87d582e90d93`. Clean session replied `CLEAN_SESSION` and did not contain `STEP09_TOKEN_ALPHA`. Control-pass plan session started with `nativeSessionRef` null. |
| A06 | PASS | Real Grok + fixture concurrency | `grok-step11.mjs` kept two native waits pending together. Fixture concurrency tests keep turns serial inside one session. |
| A07 | PASS | Real Grok 2.0.21 | `grok.mjs` neighbor `DENIED`, read-only write false. `grok-confine.mjs` session `32a26767-3dda-4b77-b789-096ee1e74106`: alias, read-only write, worker data, unrelated home, and Keychains `DENIED`. Child network still `PY_NET_OK`. |
| A08 | PASS | Real Grok 2.0.21 | `grok-step10.mjs` native `9326ebb4-fa92-4ff8-93cc-9a9f90604c3e`: model `grok-4.7`, mode `plan`, artifact `plans/workspace/native-2aaa5bbf.plan.md`. Plan did not edit `hello.txt`. Agent turn used `grok-4.6` and replied `STEP10_AGENT_OK`. Control pass native `e288c3bd-fa3c-4793-a779-07abc8445254` wrote `plans/workspace/native-cb349b2d.plan.md`. |
| A09 | NOT RUN | Phone not used | Real Plan question `31fbb829-4a0f-4dc6-9671-3074b6c57fc7` was answered through the API and the same agent continued. The row requires answers through the phone. |
| A10 | PASS | Real Grok + API | `grok.mjs` allowed a real edit and replied `STEP09_EDIT_DONE`. `grok-step11.mjs` denied permission and left `step11-deny.txt` absent. Control pass approved plan review `1327991e-3bf0-46bf-b351-14e8b7df054d`, then denied permission `73a5b6ba-502b-46f4-b676-e2d4a56d8cae`. `hello.txt` stayed unchanged. Same session continued with `STEP34_AGENT_OK`. Phone UI not run. |
| A11 | PASS | Local host + real Grok | `grok-step11.mjs` kept the wait pending with no browser answer and after PHP restart. Phone close UI not run. |
| A12 | PASS | Fixture wait persistence | Waiting tests persist queue and interaction across browser absence. A real overnight calendar wait was not performed. Stale runtime after worker death is documented in `docs/recovery.md`. |
| A13 | PASS | API + source | Workflow create/publish/version tests. Composer selection ids stay `workflow:<id>:<version>`. Auto Plan count 0. Builder UI click-through not run. Control pass created, published, validated, started, paused, resumed, and cancelled a live workflow run. |
| A14 | PASS | Deterministic interpreter | `AcceptanceTest.php`: N=10, 30 loop turns, 32 ordered messages, every-4 checks at 4 and 8. Exhaustive paid 38-turn real workflow not run. Smaller real Grok loop from Step 23 was not re-run in this step. |
| A15 | PASS | Fixture interpreter | Nested loops, conditions, zero items, changed plan, and invalid materialization pause the visible queue. |
| A16 | PASS | Fixture interpreter | In-progress run keeps the pinned version. A new invocation selects the published version. |
| A17 | PASS | Fixture fault injection | Lost ack, second worker, kill/restart, fencing, and receipt reconciliation. Uncertain state stays visible. Exactly-once side effects are not claimed. |
| A18 | PASS | Fixture quota classification | Failover tests pause or fail over at a safe boundary. Real paid quota exhaustion was not induced. No silent cost fallback. |
| A19 | PASS | Fixture shared pool | Shared-pool aliases remain one allowance. Throttle does not rotate profiles. |
| A20 | PASS | Fixture Git repos | Multi-repo commit/push, approved branch only, no force push, pause on partial failure. Owner real repositories were not used. |
| A21 | PASS | Real Grok transcript | Session for native `24237eb7-eb50-4ab3-b740-87d582e90d93` stored 8 prompt/final rows. No thinking or `diff --git`. `messages` has no thinking/diff columns. |
| A22 | PASS | API + worker tests | Upload, private download, wrong scope, stale `.plan.md`, and traversal rejection. Native transport still attaches one file. Control pass uploaded txt and wav, downloaded the owner attachment, and created then cancelled a transcription. Worker download without an authorized job returned 404. |
| A23 | NOT RUN | iPhone/desktop mic not used | Local Whisper transcribed a generated clip longer than five minutes. Transcript insert uses the saved cursor and does not auto-submit. The row requires real device dictation. |
| A24 | NOT RUN | iPhone not used | Push registration APIs exist. `phoneDeliveryClaimed` is false. Real Home Screen delivery was not performed. Control pass registered a subscription, `POST /push/test` 200, then deleted the subscription. |
| A25 | PASS | API + tests | Archive hides the session and keeps messages, native context, and repositories. Restore returns it. iPhone archive UI not run. |
| A26 | PASS | Local PHP/worker | Suite and `grok-step11.mjs` restarted PHP. Queue and pending interactions survived. Worker stop leaves remote history durable. Production host restart not run. Control pass stopped the fixture worker, queued a prompt, and the restarted worker executed it. |
| A27 | PASS | Local host + real Grok confine | Step 32 audit plus this step's confine probe, secret-scan, CSRF, XSS, traversal, and revoked-session checks. |
| A28 | PASS | Local host | Unknown model/mode/provider version fail closed. Live diagnostics reported provider `2.0.21`. |
| A29 | PASS | Local restore drill | `ok: true`, 39 tables, 118 attachments, journal mapping true, secrets excluded, missing native store `contextLoss: true`, `replayedCommits: 0`, `replayedPrompts: 0`. |
| A30 | PASS | Fresh local DB | Empty database `agentator_a30_fresh` migrated to schema 24 with projects, workflows, versions, sessions, messages, and Auto Plan all 0. Production host was not deployed. Live local DB is a polluted development database, not a fresh install. |

## User journey

The agent verified API, worker, provider, and source evidence. Desktop and iPhone UI journeys were not performed.

| # | Journey item | Result |
|---|---|---|
| 1 | Password login from desktop and iPhone | API login PASS. Desktop and iPhone UI not run. |
| 2 | Multi-root project from registered folders | API/project tests PASS. UI not run. |
| 3 | Fresh native session with no previous history | Real Grok A05 PASS. |
| 4 | Dictate and attach a prompt | Upload/transcription APIs and local Whisper exist. Device dictate/attach UI not run. |
| 5 | Native Plan question and native plan approval answered remotely from the phone | Real question answered through API. Control pass approved a real plan review through the API and the same agent continued. Phone answers not run. |
| 6 | Owner-created workflow selected as composer mode | API/source PASS. Auto Plan not seeded. Builder UI not run. |
| 7 | Serial execution with the browser closed | Fixture and waiting tests PASS. |
| 8 | Fixture commit/push, receipts, no force push | Fixture Git tests PASS. |
| 9 | Quota/error recovery, visible blocked state | Fixture failover PASS. Real paid exhaustion not run. |
| 10 | Notification with secure deep link | Outbox and payload tests PASS. Real mobile push not run. |
| 11 | Archive and restore without deleting data | API/tests PASS. UI not run. |
| 12 | Browse registered workspace folders before project create | Live `GET /workspace/folders` 200. UI not run. |

## Additional use cases 1.2

| Use case | Result |
|---|---|
| Global brainstorming can see eligible repositories and create a folder or clone an approved repository | Real Grok `grok-step10.mjs` created a folder and cloned a fixture remote. UI not run. |
| Independent sessions in one project do not inherit each other's conversations | Real Grok A05 PASS. |
| One session can modify multiple roots and commit each repository separately | Fixture Git A20 PASS. Owner real repositories were not used. |
| Read-only library roots stay read-only unless writes are enabled | Real Grok A07 PASS. |
| Prompt queued while the worker is stopped executes when the Mac returns | Control pass API path PASS on fixture runtime. iPhone queueing not run. |
| Long workflow survives the phone being put away; blocked interaction answered later | Fixture wait persistence PASS. Real overnight calendar wait not run. |
| Several sessions run in parallel up to the concurrency limit; two turns never run in one session | Real concurrent waits plus fixture serial-turn checks PASS. |
| Pause, inspect, correct, and resume failed work; no hidden retries of side-effecting commands | Recovery tests and live pause/resume/cancel PASS. |
| Reusable custom modes are added only through the UI | API/source PASS. Auto Plan not seeded. Builder UI not run. |

## Seeds, screens, and Settings

- Fresh migrated database: Auto Plan 0, workflow definitions 0, projects 0.
- Live local database after the combined Steps 32–34 control pass: Auto Plan 0. Leftover test rows remain: 30 workflow definitions, 1087 projects, 15889 sessions. Those leftovers are test residue, not seeds.
- Seven screens exist in `apps/web/src/app/routes.ts`: Login, Workspace, Project, Conversation, Inbox, Workflows, Settings.
- Settings source includes worker setup, credential aliases and local profile management, budgets and concurrency, notification registration/test, password session management, storage limits, and diagnostic summary.
- Native `<select>` CSS uses `appearance: none`, `padding: 10px 40px 10px 12px`, chevron `right 12px center`, `background-size: 16px`.

## Section 16 tables and endpoints

Required tables exist. `credentials_metadata` has no secret columns. No `ON DELETE CASCADE` foreign keys.

Live authenticated GETs covered session, devices, diagnostics, capabilities, credentials, workspace, folders, projects, sessions, messages, queue, interactions, inbox, notifications, `GET /push`, changes, workflows, versions, storage limits, attachments, transcriptions, workflow runs, and local attachment listing.

Live mutations covered login, logout, project create and patch, idempotent replay, idempotency conflict 409, stale revision 409, session create/patch/pause/resume/cancel/archive/restore, message send and replay, workflow create/publish/validate/disable, workflow-run pause/resume/cancel, credential policy patch, attachment upload, transcription create/cancel, push subscribe/test/delete, device revoke, workspace refresh, and notification read. Missing `Idempotency-Key` returned 400. Invalid workflow validate returned 200 with `valid: false`.

Worker heartbeat, control, claim, push-tick, credential-status, reconcile, events, and inventory returned 200. Missing lease renew returned 400. Worker attachment download without an authorized job returned 404.

A leftover pending question answered through `POST /interactions/:id/answer` stored `state: answered` and returned 503 because that session's worker was offline. That is the durable offline-answer path.

## Performance re-check

Control-pass `php apps/server/bin/profile.php` with PHP and the fixture worker running:

- 15698 sessions, 53299 messages, 105-turn session, 5-minute audio metadata present
- Queue query 83.31 ms on `commands_queue`; session list 4.98 ms; long transcript 6.473 ms
- PHP pid 44254 RSS 34592 KB; worker pid 44639 RSS 94016 KB
- Indexes used for queue, session messages, pending interactions, worker heartbeat, and workflow runs
- Audio attachment and transcription job profiles still scanned small tables

## Optional section 18

Step 31 is **NOT APPLICABLE**. The owner excluded Git-backed memory. Fresh sessions still start empty.

## Blockers

- A03 iPhone project create while the worker is offline: not run
- A09 Plan answers through the phone: not run
- A23 device dictation longer than five minutes: not run
- A24 real mobile push: not run
- Production HTTPS host, document root, HSTS, and cron: not run
- Desktop and iPhone UI journeys: not run

Until those owner-run checks exist, Step 34 stays BLOCKED. The product is not 100 percent complete.
