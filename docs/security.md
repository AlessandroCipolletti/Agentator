# Security notes

Step 09 adds the production ACP adapter. The worker launches a pinned Grok executable with a sanitized environment, injects only the cached Grok Build login reference, and applies the session scope snapshot before the native turn. Secrets stay in Keychain or a private file, not in the journal or MySQL. Pending native questions, permissions, and plan review stay waiting until one validated API answer is delivered. There is no auto-approval. Step 08 added durable messages, turns, and a reduced transcript. Step 07 added project and session scope. Step 06 added outbound worker polling, command leases, and workspace inventory. Step 05 added owner login, CSRF, throttling, worker enrollment, and private storage checks.

- Exactly one owner. No signup, reset, invite, or email delivery.
- `APP_PASSWORD_HASH` lives in a server-side `.env` outside the public document root. The shared password is never stored in frontend JS or sent to the worker.
- Browser sessions use a cryptographically random opaque token of at least 256 bits. Only the token hash is stored. Cookies are HttpOnly, SameSite=Lax, path `/`, and expire 14 days after issue. There is no silent rolling expiry.
- Local HTTP development omits the Secure cookie flag so the browser can keep the session on `http://127.0.0.1`. Production HTTPS sets Secure. HSTS is sent only after HTTPS is detected. JSON API responses use a strict CSP. Static SPA assets use a same-origin CSP plus the same frame, referrer, and content-type headers.
- CSRF uses a synchronizer token plus Origin checks on state-changing browser requests. Credentials stay in cookies, not localStorage. Logout and 401 responses clear private in-memory state and the cached workspace inventory.
- Login failures are generic. Per-source and global throttles return 429. Passwords, raw tokens, and worker secrets are not logged.
- Password-hash rotation revokes existing browser sessions. `pnpm auth:rotate-sessions` revokes every browser session without changing the password.
- CSRF tokens stay stable for a device session so two tabs do not invalidate each other. The token is stored sealed server-side and returned by `GET /auth/session`.
- Worker enrollment is a local CLI. The worker secret is independent of browser cookies. Browser routes reject worker secrets. Worker routes reject browser cookies, including mixed cookie-plus-secret requests. Enrolled workers are pinned to the version recorded at enrollment.
- Worker secrets may be resolved from a private `file:` path or a macOS `keychain:` reference.
- `PRIVATE_STORAGE_PATH` must be an absolute path outside `apps/server/public`. The public document root serves only the PHP front controller and static assets.
- Browser session expiry does not change worker rows, enrollment, or later execution queue state.
- Health responses report reachability, never database passwords or hashes.
- JSON bodies are capped. Oversized or invalid payloads fail closed.
- Clients have no direct database access. SQL uses PDO prepared statements.
- Transcript text is rendered as React text nodes, so owner prompts and assistant results are escaped. The stored transcript is reduced: diffs, terminal output, tool logs, deltas, and thinking are not kept. Composer drafts stay in localStorage per session and are cleared on logout or an authenticated 401. The fixture adapter is test-only and is not enabled by production worker config.
- Production Grok launches use a controlled executable path, a sanitized environment allowlist, and the cached login reference `cached-grok-login`. Host secrets such as `XAI_API_KEY`, Git tokens, SSH agent sockets, and worker secrets are not inherited by the agent process. Auto-update is disabled during sessions.
- Production direct-URL protection remains unverified on the real host.
- The Mac worker connects outbound only. Command types are application operations, not a remote shell. Inventory publishes metadata, not file contents. Canonical path checks fail closed on traversal and symlink escape. The SQLite journal lives in a private application-data directory outside the workspace root.
- Project and session scope is a stored permission set. A prompt that names directories does not widen it. Project sessions never receive the workspace root. Missing or moved roots fail closed. Read-only roots reject writes. Idle rebind requires an online worker and a recent inventory, and still fails closed when a root is missing or moved. `workspace.create_folder` and `workspace.clone_repo` execute in the worker. Destinations must stay under the workspace on an approved HTTPS host.
