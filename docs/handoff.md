# Owner handoff

Date: 2026-12-27  
Repository: `/Users/cippo/Workspace/Me/Agentator`  
Acceptance result: **BLOCKED**. See `docs/acceptance-report.md`.

This package is the section 20 handoff. It contains no raw keys, worker secrets, VAPID private keys, or account emails. Auto Plan is not installed. Create it yourself in the Workflows builder after you accept the remaining device and host checks.

The product is not labeled 100 percent complete. Mandatory iPhone, production-host, and real mobile-push evidence is still missing.

## Source and build

Working source is this repository.

```bash
pnpm install
composer install --working-dir=apps/server
cp .env.example .env
# Replace every placeholder. Keep .env out of any public document root.
# Generate APP_PASSWORD_HASH with: pnpm auth:hash
docker compose up -d
pnpm db:migrate
pnpm dev:server
pnpm dev:web
pnpm lint
pnpm typecheck
pnpm build
pnpm build:web
pnpm worker:check
pnpm worker:start
pnpm test
```

Local ports: Vite 5190, preview 4190, PHP 8200, smoke PHP 18200, MariaDB 13370.

`.env.example` covers both the PHP server and the Mac worker. It has placeholders only. Prefer a private `.env.local` for worker secrets.

Versioned migrations live in `apps/server/migrations`. Current schema is `20261227_0024_reliability_indexes`. Back up first with `php apps/server/bin/backup.php /absolute/private/backup-dir`, then `pnpm db:migrate`.

Production upload, when you authorize it:

1. Copy `.env.deploy.example` to `.env.deploy` and fill in the FTP login.
2. Put production PHP settings in `.env.production`, or create `agentator-private/.env` on the server. `PRIVATE_STORAGE_PATH=storage` resolves to `agentator-private/storage`. The MySQL user must already exist. The first API request can create the named database if that user may create it.
3. Run `pnpm bad`. It runs CI, builds the SPA for the public subdirectory, and uploads public web files plus private PHP files over FTP.
4. Keep `.env`, private storage, logs, source, and backups outside the document root.
5. Open the site or `/api/v1/health`. The PHP API applies pending migrations automatically. Keep a MySQL backup before a deploy that adds schema files.
6. Confirm HTTPS and that `/.env`, `/logs`, `/backups`, and `/storage` return 404.
7. Point the Mac worker `CONTROL_PLANE_URL` at the public HTTPS URL, including the subdirectory.

Production host access was not available. Do not treat local checks as production proof. Details: `docs/deployment.md`.

## Adapter and capabilities

Supported adapter: Grok Build CLI `2.0.21` over ACP stdio. Do not substitute a plain LLM API. Capability evidence and limitations: `docs/provider-capabilities.md`.

Known restrictions:

- Models `grok-4.7` and `grok-4.6`. Speed and effort are not exposed.
- Native transport attaches one file. More than one required attachment fails `attachment_unsupported`.
- Cross-account aggregation is unsupported.
- Shared-pool aliases are one allowance.
- Dollar billed amount stays unknown. Strict budgets fail closed when exact usage is unknown.
- Cached login uses `~/.grok/auth.json`. That file remains readable so Grok can stay signed in. Backups skip it.
- macOS child-process network is proxy-only on this Mac.
- Fixture runtime is not production Grok proof.

## Tests and verification

Filled A01–A30 table, journey notes, and blockers: `docs/acceptance-report.md`.  
Step receipts: `docs/progress.md`.

Not run: browser UI, physical iPhone, production HTTPS host, paid quota exhaustion, exhaustive 38-turn paid workflow.

The redesign mockups are desktop-only. Agent sessions do not run browser click-through. Owner-run iPhone checks remain required.

## Worker commands

| Action | Command |
|---|---|
| Check config | `pnpm worker:check` |
| Start | `pnpm worker:start` |
| Stop | Ctrl+C in the worker terminal |
| Restart | Stop, then `pnpm worker:start` |
| Enroll | `pnpm worker:enroll` |
| Revoke | `pnpm worker:revoke -- --id=<installation-id>` |
| Add credential | `pnpm credentials:add -- <alias> [priority]` |
| List credentials | `pnpm credentials:list` |
| Replace credential | `pnpm credentials:replace -- <alias>` |
| Remove credential | `pnpm credentials:remove -- <alias>` |
| Hash owner password | `pnpm auth:hash` |
| Drain push outbox | `pnpm push:tick` |

The worker connects outbound only. Restart it manually after sleep, crash, or Ctrl+C. Keep the Mac awake with `caffeinate` during long runs.

## Enrollment and secrets

- Enroll once. The secret is printed once.
- Store the worker secret in a private `file:` path or macOS `keychain:` reference.
- Add Grok API keys from console.x.ai only through the local CLI. Settings never accepts a raw key.
- Keys starting with `xai-` are accepted. A selected key is injected as `XAI_API_KEY`, and cached Mac login is not used for that process.
- Host `CURSOR_API_KEY`, `XAI_API_KEY`, and `GROK_BUILD_API_KEY` are not inherited by the agent process.

## PWA and push

- Serve the built SPA, `manifest.webmanifest`, `/sw.js`, and icons from the HTTPS origin.
- iPhone delivery needs iOS 16.4 or later, a Home Screen install, and explicit permission.
- Regular Safari remains usable without push. The inbox stays authoritative.
- Settings is split into Local worker, Credentials & budgets, Notifications, Security, and Storage & diagnostics. `/settings` opens the worker page. Unknown `/settings/...` paths stay inside the settings subnav.
- Inbox Needs attention still lists unread completions. Conversation request cards appear in transcript order. Workflow history tabs switch between versions and runs. Run-details View can open `/conversation/:id?block=`.
- Settings can register, test, unsubscribe, and inspect preferences.
- A provider accept is not phone delivery. A24 remains owner-run.
- If push is disabled, use Inbox.

Details: `docs/deployment.md`.

## Workflow builder

Manual: `docs/workflow-builder.md`.

The illustrative Auto Plan-like example in that file is documentation only. It is not a seed, reserved mode, or runtime branch. Production starts with zero custom workflows.

## Recovery, security, backups, retention

- Recovery: `docs/recovery.md`
- Security: `docs/security.md`
- Backups: `php apps/server/bin/backup.php`, `php apps/server/bin/restore.php`, `pnpm restore:drill`
- Restore never replays commits or prompts. Missing native store discloses context loss.
- Change log keeps the latest 1000 rows and trims older cursors.
- Terminal notification outbox rows older than 7 days are trimmed, and at most 1000 terminal rows are kept. Pending and retry rows stay.
- Unused staging or retained attachments older than the storage `retentionHours` bound are purged only when they are not referenced. Default retention is 72 hours.

Known failures: worker stopped, quota exhausted, expired key, stale answer, missing root, dirty repo, lock, bad attachment, push disabled, host SSL or DB issue. See `docs/recovery.md`.

## Owner-run device and host checklist

These checks were not performed by the agent. Record the result yourself. Until they pass, Step 34 stays BLOCKED.

1. Open the same application URL on the Mac and on the iPhone. Log in with the owner password. Confirm the session survives refresh.
2. Stop the Mac worker. On the iPhone, browse cached folders, create a project, and queue a prompt. Confirm the desktop sees the project and the queue waits. Start the worker and confirm the queued prompt runs after root revalidation.
3. Start a native Plan session. Answer the real Plan question and the plan review from the iPhone. Confirm the same agent continues.
4. Dictate a recording longer than five minutes on the device. Insert the transcript at the saved cursor. Confirm it is editable and not auto-submitted.
5. Install the PWA on the iPhone Home Screen, grant notification permission, and confirm a real interaction or completion notice opens the opaque deep link. Inbox must still work if push is denied.
6. Archive and restore a session from the phone. Confirm messages and repositories remain.
7. On the production host, confirm PHP, MySQL, HTTPS, document root, HSTS, cron or `pnpm push:tick`, and that `.env`, source, storage, logs, and backups are not publicly reachable.
8. After those checks, create Auto Plan yourself in the Workflows builder. Do not import a seed.

## Remaining blockers

- Physical iPhone login, project create while offline, microphone, Plan answers, archive, and Home Screen push
- Production PHP/MySQL/HTTPS/document root/cron
- Real paid quota exhaustion
- Desktop UI click-through, which this repository does not run in agent sessions

## Progress and commits

Step 31 is NOT APPLICABLE. Steps 01–30 and 32–33 previously recorded PASS. Step 34 is BLOCKED.

Last authorized commit before this pass: `8733f92`. The owner authorized the combined Steps 32–34 control-pass commit. Push was not authorized.
