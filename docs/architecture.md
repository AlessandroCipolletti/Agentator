# Architecture

Agentator is a private single-owner control plane plus a local Mac worker.

- Browser: static React/Vite SPA. Production hosting does not need Node.
- Server: PHP 8.2+ routed API under `/api/v1`, PDO, MySQL/MariaDB InnoDB, UTC, utf8mb4.
- Worker: manually started Node process. It owns local files, Git, credentials, and Grok Build.
- Contracts: `packages/contracts` JSON schemas and TypeScript envelope types.

The PHP server is the durable source of truth for visible session, queue, and workflow state. The native Grok store remains the source of truth for conversation context. The later SQLite journal is the source of truth for local execution receipts.

Step 23 completes the nested builder and in-progress queue. The editor exposes discover, assignment, every-N, nested loop, item-variable, and dynamic-attachment forms. Preview labels unknown loop totals as estimates. Conversation paginates long sequences and shows 1-based iteration, skipped branches, and waiting dynamic expansion. Session GET projects `pendingAttachmentAsk` so a changed frozen file can pause the visible queue. Schema version is 15 after interaction command-scope uniqueness.

Step 22 evaluates workflow expressions as a schema-validated AST and never evals user text. PHP is the only interpreter for nested `for_each` and `if`. Loops snapshot arrays, use 1-based `iterationIndex`, persist branch decisions, and generate child prompts only when reached. Every-N fires when `completedIterations % N == 0` after the successful blocks of that iteration. Caps, unknown variables, invalid types, and failed materialization pause rather than skip. Resume may apply an authorized cap adjustment. Non-prompt blocks do not increment the agent turn count.

Step 21 discovers generated plan files on the Mac worker. PHP materializes a durable `workflow.discover` command. The worker stays inside the approved root, rejects traversal and symlink escape, natural-sorts numbered files, and returns frozen refs with hashes and sizes. PHP stores that list once. A later prompt attaches the approved native file reference after format, size, ownership, and scope checks. Missing or changed files fail the run, or wait for an owner fail decision when the prompt asks. Discovery is not an agent turn.

Step 20 exposes durable run progress, pause at a safe turn boundary, resume, cancel of unsent jobs, and a distinct native cancel of the active turn. Cancel unsent leaves an in-flight turn running and records its later outcome without sending the next prompt. Browser close does not pause or cancel a run. Application approvals appear in Conversation and Inbox. A later publish cannot mutate a pinned in-progress run. Unknown prompt totals stay labeled unknown, and no invented percentage is shown.

Step 19 resolves workflow prompt templates in PHP, records the effective native mode and model, and dispatches one `workflow.prompt` turn at a time to the same native session. Unknown paths, oversized prompts, and unapproved model overrides fail before a dispatchable command exists. User text is interpolated once and is not scanned again. The worker claims the resolved job, resumes the stored native session, and sends exactly one prompt. PHP advances the run only after a fenced terminal result is accepted. Failed, uncertain, cancelled, or unmet Git assertions stop later prompts. Provider text success is not treated as a verified Git receipt. Manual messages stay behind the reserved workflow segment. Generated transcript rows keep the block identity, effective model, effective native mode, and resolved attachment refs. Schema version is 14.

Step 18 makes PHP the only workflow interpreter. Custom-mode send pins the published version, inserts the original user message once, and creates a frozen `workflow_runs` row with block-run and variable snapshots. Sequential `set_variable`, application `approval`, and prompt-job materialization advance on bounded ticks. Worker heartbeat, claim, and events trigger those ticks. Browser `GET /changes` only reads. JS does not advance runs. At that step, `for_each` and `if` still failed closed at start. Step 22 later enabled those runtimes. Cancelled workflow prompt messages are repaired if a leftover queued status remains.

Step 17 makes the server the authority for workflow validation. `POST /api/v1/workflows/validate` checks a program or stored draft/version and returns field-level errors plus a dry-run preview. Publish, import, and save re-run the same checks. Native mode and model overrides must match the verified catalogue; unsupported values are errors. Variable paths resolve by type: file refs expose known fields, and scalars cannot be walked as objects. `if` conditions must be boolean. Dry-run walks the nested static tree, accepts sample inputs and results, labels unknown loop totals as estimates, and creates no run. Import requires review and writes a draft only. Published version JSON stays immutable. At that step the interpreter did not yet exist, so custom-mode start stayed unavailable.

Step 16 adds the Workflows editor and composer custom modes on top of the Step 15 store. Schema-versioned drafts and immutable published versions stay in `workflow_definitions` and `workflow_versions`. PHP and TypeScript validators share the same fixtures. Publish copies a validated draft into the next version integer; later draft edits do not rewrite published JSON. Archive keeps historical versions. Hard delete is allowed only before the first publish. Migrate inserts zero workflow rows. Enabled published definitions appear in the composer with selection ids distinct from native modes. Version history opens a read-only block view. At that step the interpreter did not yet exist, so custom-mode start stayed unavailable.

Step 14 locks writable Git repositories by canonical common-dir identity, including a linked worktree gitdir mapped to that same identity, without enabling worktree execution. Locks are acquired in stable sorted order through SQLite plus the process interlock, held across native waits, and released after confirmed completion, cancellation, and cleanup. Overlapping writable sessions wait. Disjoint writable sessions may run in parallel under the global concurrency limit. Before mutation the worker snapshots branch, HEAD, identity, and dirty files. Unrelated dirt pauses the session as `dirty_baseline` until the owner approves; the worker never stashes, resets, or cleans automatically. Native `.grok` runtime files are treated as private and are not staged. After a turn, including an early cancel, the worker inspects actual Git state for per-repo receipts. A commit or push is treated as authorized only after the owner allows the native permission card. If that allowed push is a normal push and the remote SHA does not yet match the local HEAD, the worker performs that approved push and reconciles the remote ref. A denied push does not update the remote. Partial multi-repo failure keeps successful commits, pauses the session, and does not retry or roll back automatically. On worker start, a stored baseline without a receipt is reconciled from the current HEAD. Compact receipts keep session, turn, and command linkage. Direct working directories remain the execution mode. Schema version remains 11; compact Git summaries live on `execution_receipts.git_summary`. Git commands run on the Mac worker, never on the PHP host.

Workflow run preview uses `POST /workflow-runs/:id/preview` and a durable `workflow.preview` worker command so Conversation can show a bounded plan body without PHP reading the Mac filesystem. Pause-and-insert uses `POST /workflow-runs/:id/insert` only while the run is `paused_user` and no turn is in flight. Step 13 renders native plan-review cards with the actual plan artifact or a bounded preview, plus approve, request-changes with notes, and cancel. Cancel is stored as `abandoned` and is never rewritten as approve. Session status `awaiting_plan_review` stays until the native review is answered. An Agent-mode follow-up is refused while that review is pending, including in the composer. The worker writes the full native `planContent` to a workspace-qualified `.plan.md`, hashes the stored file, and posts a bounded preview through `POST /worker/artifacts`. Preview uploads keep the pending revision, stay inside the session scope, and are refused after the review is answered. Waiting plan reviews persist the native session ref as soon as the request is stored. A waiting-lease expiry marks the interaction stale, the turn uncertain, and the session failed. A failed lease renew is logged and does not crash the worker. Heartbeat continues on its own interval so claim backoff cannot leave a live worker stale. Schema version remains 11; preview metadata lives on the interaction schema.

Step 12 renders durable clarification and permission cards in the conversation view and a cross-project inbox. Cards submit exact native option ids through `POST /interactions/:id/answer`. Question cards show the native question id, option ids, cardinality, and custom-text allowance, and Submit stays disabled until the draft is valid. Permission cards show sanitized command context and never offer always-approve. A confirmed sensitive allow is stored with `confirmSensitive` so the worker can deliver it. Accepted and acknowledged states are shown separately. Composer follow-ups are never treated as answers. Opening an inbox row never submits an answer. Inbox completions and failed runs collapse to one unread row per session. Schema version 11 allows session-level completion notifications.

Step 11 persists native question, permission, and plan-review requests before any change-cursor publish. The worker journals the live callback first, holds it while the browser is closed, and delivers exactly one validated API answer back to the same native turn. Answers are correlated by native session, request id, epoch, and attempt so a stale decision cannot approve a later command. Duplicate answers return the existing acceptance. Conflicting or stale answers cannot approve. Sensitive force-push, destructive, and access-change allows stay denied unless the owner confirms them. There is no auto-approval. Waiting sessions keep their queue and native process, yield the worker scheduling slot, and write safe notification outbox rows. Proven Grok questions use `_x.ai/ask_user_question`. An unexpected `elicitation/create` request is cancelled rather than auto-approved. Phone delivery remains Step 29.

Step 09 runs production turns through the local ACP stdio adapter on Grok Build CLI `2.0.21`. The worker journals the native session mapping and `cached-grok-login` identity locally, stores the native session ref remotely without secrets, and sends only the new owner prompt. Native context is not reconstructed from the remote transcript. After a completed turn the ACP process is closed; the next prompt uses `session/load`. Schema version 7 already stored `native_session_ref`, usage, and turn status, so Step 09 added no remote migration. The fixture adapter runs only when `FIXTURE_ADAPTER=1` and `GROK_ADAPTER=fixture`. Production config uses `GROK_ADAPTER=acp-stdio` and cannot select the fake adapter.

Step 08 stores durable messages and turns. A manual send creates one owner message, one turn, and one `session.turn` command in the same transaction. Per-session FIFO keeps follow-ups queued behind the active turn. Pause waits for a safe turn boundary. Stop/cancel is a separate action and does not roll back completed work. `MAX_CONCURRENT_SESSIONS` limits claimed session turns; inventory and fixture echo commands do not consume that session budget. The conversation UI shows a reduced transcript: owner text, final assistant text, status, duration, compact errors, and nullable usage. Diffs, terminal output, tool logs, deltas, and thinking are not stored.

Step 07 stores projects, project roots, and session scope snapshots. A project session freezes the selected roots at creation. A global session uses the registered workspace and does not grant that workspace root to project sessions. Existing snapshots stay unchanged until an explicit idle rebind. Rebind requires an idle session, an online worker, and a recent inventory. Archive is reversible and does not delete sources or session history. Schema version 6 adds a unique primary-root slot and a session worker foreign key. Global folder create and clone execute in the worker with confined destinations, then inventory is refreshed. Project sessions cannot create or clone against the global workspace. Browser authentication expiry never drives execution state.

## Standing API and data rules

- Version prefix `/api/v1`.
- JSON envelope `{ok, data, error, requestId, schemaVersion}`.
- Typed errors `{code, message, retryable, requestId, details?}`.
- HTTP map: 400 invalid, 401 auth, 403 forbidden, 404 missing, 409 conflict, 422 invalid workflow, 429 throttle, 503 temporary.
- Mutations require the `Idempotency-Key` header. Conflicting writes require `expectedRevision` in the JSON body.
- Lists use cursor pagination `{items, nextCursor, schemaVersion}`.
- Browser and worker auth middleware are separate. Health and login are the public endpoints. Other browser routes need a valid session cookie. Worker routes need an enrolled worker secret.
- Single-owner checks remain even though there is one owner.
- Opaque UUIDs, UTC timestamps, versioned InnoDB migrations, parameterized SQL.
- JSON bodies are capped. Invalid JSON is rejected.
- Clients have no direct database access.
- Change cursors and entity revisions are committed in the same transaction as visible project, session, queue, inventory, and workflow writes.
- No native provider calls while a database transaction is open.

## Later tables

Created through Step 08: auth_sessions, workers, idempotency_records, audit_events, login_throttle, auth_meta, workspaces, folder_inventory, commands, changes, execution_receipts, worker_events, projects, project_roots, sessions, messages, turns, control_messages.

Created through Step 11: interactions, notifications, notification_outbox.

Created through Step 15: workflow_definitions, workflow_versions.

Created through Step 18: workflow_runs, workflow_block_runs, workflow_variables.

Still later: attachments, credentials_metadata, usage_records, push_subscriptions.

Planned indexes: queue status/`next_attempt`, session sequence, pending interactions, worker `last_seen`, workflow run lookup. Foreign keys will archive rather than cascade-delete execution history.

Transport: ACP stdio, see `docs/adr/transport-feasibility.md`.  
Isolation: hybrid Seatbelt plus Linux Docker volumes, see `docs/adr/isolation-candidate.md`.  
Hosting: static Vite plus PHP, see `docs/adr/monorepo-php-hosting.md`.  
Communication: bounded REST polling, see `docs/adr/polling-vs-sockets.md`.  
Adapter: Grok-only boundary, see `docs/adr/grok-only-adapter.md`.
