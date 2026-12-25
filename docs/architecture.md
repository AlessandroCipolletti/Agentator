# Architecture

Agentator is a private single-owner control plane plus a local Mac worker.

- Browser: static React/Vite SPA. Production hosting does not need Node.
- Server: PHP 8.2+ routed API under `/api/v1`, PDO, MySQL/MariaDB InnoDB, UTC, utf8mb4.
- Worker: manually started Node process. It owns local files, Git, credentials, and Grok Build.
- Contracts: `packages/contracts` JSON schemas and TypeScript envelope types.

The PHP server is the durable source of truth for visible session, queue, and workflow state. The native Grok store remains the source of truth for conversation context. The later SQLite journal is the source of truth for local execution receipts.

Step 05 implements owner login, device sessions, CSRF, worker enrollment, and private storage checks. Queue, inventory, native dispatch, and workflows are later steps. Browser authentication expiry never drives execution state.

## Standing API and data rules

- Version prefix `/api/v1`.
- JSON envelope `{ok, data, error, requestId, schemaVersion}`.
- Typed errors `{code, message, retryable, requestId, details?}`.
- HTTP map: 400 invalid, 401 auth, 403 forbidden, 404 missing, 409 conflict, 422 invalid workflow, 429 throttle, 503 temporary.
- Mutations require `Idempotency-Key`. Conflicting writes later require `expectedRevision`.
- Lists use cursor pagination `{items, nextCursor, schemaVersion}`.
- Browser and worker auth middleware are separate. Health and login are the public endpoints. Other browser routes need a valid session cookie. Worker routes need an enrolled worker secret.
- Single-owner checks remain even though there is one owner.
- Opaque UUIDs, UTC timestamps, versioned InnoDB migrations, parameterized SQL.
- JSON bodies are capped. Invalid JSON is rejected.
- Clients have no direct database access.
- Change cursors and entity revisions will be committed in the same transaction as later visible writes.
- No native provider calls while a database transaction is open.

## Later tables

Created in Step 05: auth_sessions, workers, idempotency_records, audit_events. Supporting auth tables: login_throttle, auth_meta.

Still later: workspaces, folder_inventory, projects, project_roots, sessions, messages, turns, commands, execution_receipts, workflow_definitions, workflow_versions, workflow_runs, workflow_block_runs, workflow_variables, interactions, attachments, credentials_metadata, usage_records, push_subscriptions, notifications, notification_outbox, changes.

Planned indexes: queue status/`next_attempt`, session sequence, pending interactions, worker `last_seen`, workflow run lookup. Foreign keys will archive rather than cascade-delete execution history.

Transport: ACP stdio, see `docs/adr/transport-feasibility.md`.  
Isolation: hybrid Seatbelt plus Linux Docker volumes, see `docs/adr/isolation-candidate.md`.  
Hosting: static Vite plus PHP, see `docs/adr/monorepo-php-hosting.md`.  
Communication: bounded REST polling, see `docs/adr/polling-vs-sockets.md`.  
Adapter: Grok-only boundary, see `docs/adr/grok-only-adapter.md`.
