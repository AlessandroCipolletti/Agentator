# Deployment and host checklist

Step 01 started the host checklist. Step 03 finishes it with the access that exists. Step 04 adds local development commands. Unverified production deployment remains blocked for later deployment.

## Access

| Target | Access | Status |
|---|---|---|
| Local Mac development environment | Yes | Rechecked 2026-12-27 |
| Production PHP host | No URL, SSH, or panel access was available | **Not run**. Facts below are not invented. Later deployment remains blocked. |
| Production MySQL / MariaDB | No | **Not run** |
| iPhone Web Push | No device test | **Not run**. Outstanding Appendix A gate. |

## Local Mac PHP (development only)

These facts describe the Mac used for Steps 01 and 03. They are not production-host proof. Rechecked 2026-12-27: PHP 8.5.9, PDO, pdo_mysql, openssl, JSON, mbstring, curl, Composer 2.11.3, MariaDB 11.8.10 in Docker, no local `mysql`/`mariadb` client, about 1.2 TiB free on `/`.

| Check | Result |
|---|---|
| PHP version | 8.5.9 CLI, Homebrew, NTS. Meets PHP 8.2+. |
| PDO | Loaded |
| PDO MySQL | Loaded (`pdo_mysql`, `mysqlnd`) |
| openssl | Loaded |
| JSON | Loaded |
| mbstring | Loaded |
| curl | Loaded |
| Composer | 2.11.3 |
| `upload_max_filesize` | 2M |
| `post_max_size` | 8M |
| `memory_limit` | 128M |
| `max_execution_time` | 0 (CLI unlimited) |
| `max_file_uploads` | 20 |
| Local MySQL / MariaDB server | Host CLI not installed. Current local development uses Docker MariaDB on port 13370. An earlier Step 01 check used a throwaway container on port 3307. |
| InnoDB / transactions | Local only: MariaDB `11.8.10`, InnoDB default, PHP PDO rollback left 0 rows, commit left 1 row. Production MySQL remains **not run**. |
| Document root / rewrite routing | **Not run**. No product vhost exists. |
| HTTPS on a product hostname | **Not run** |
| Private storage outside the public document root | Local path check only. Production host **not run**. |
| Direct-URL protection for `.env`, source, attachments, logs, DB backups | Local public-root denial only. Production host **not run**. |
| Disk space on `/` | About 1.2 TiB available on the local Mac volume. Not a production measurement. |
| Outbound HTTPS to Apple push | From this Mac, `HEAD https://web.push.apple.com` returned HTTP/2 405 with an `apns-id`. That shows outbound reachability, not a completed push send. |
| Cron | `crontab -l` reported no crontab for this user. Production cron **not run**. |
| Node on host | Local Mac has Node. Production host may have no Node; Vite is built separately. Production Node presence **not run**. |
| Shared-hosting HTTP polling | Design constraint recorded. Not measured on a production host. |

## Production host checklist still required

When production access exists, record:

- PHP version and PDO MySQL, openssl, JSON, mbstring
- Composer or a locally built `vendor/` upload
- MySQL 8+ or compatible MariaDB, InnoDB, transaction support
- Document root limited to public assets, rewrite routing
- HTTPS
- Private storage outside the public document root
- Upload limits, max execution time, storage space
- Outbound HTTPS to push endpoints, including `https://*.push.apple.com`
- Cron availability
- Confirmation that `.env`, source, attachments, logs, and DB backups are inaccessible by direct URL

If the host cannot support required PHP, security, or push, report the exact limitation. Do not start product implementation to work around an unverified host.

## Step 03 remaining deployment blockers

- Production PHP version, extensions, Composer/`vendor`, document root, rewrite routing, and HTTPS: **not run**
- Production MySQL/MariaDB transactions: **not run**
- Private storage, upload limits, max execution time, and production disk: **not run**
- Direct-URL protection for `.env`, source, attachments, logs, and DB backups: **not run**
- Production outbound HTTPS to push endpoints and cron: **not run**
- Production Node absence / separate Vite build: **not run**
- Shared-hosting HTTP polling measurement: **not run**
- iPhone/Web Push device proof: **not run**

Local Mac checks do not clear those items.

## Step 04 local development

- `pnpm install`
- `composer install --working-dir=apps/server`
- Copy `.env.example` to a private `.env` and replace placeholders. Worker secrets may also live in `.env.local`.
- `docker compose up -d` for local MariaDB on port 13370
- Back up the database before applying migrations
- Generate `APP_PASSWORD_HASH` with `php apps/server/bin/hash-password.php` and keep the hash only in private `.env`
- `PRIVATE_STORAGE_PATH` may be an absolute directory, or a relative path such as `storage` resolved against the private app root. It must stay outside `apps/server/public`
- `JSON_BODY_MAX_BYTES=2097152` so a workspace inventory can be published. The worker lists folders only to depth 2 under `WORKSPACE_ROOT` and publishes at most 5000 of those folders. Project sessions still let the agent explore inside the chosen project root.
- `pnpm db:migrate`
- `pnpm db:rollback` reverses the latest migration when a down file exists
- `pnpm dev:server` for the PHP API on `127.0.0.1:8200`
- `pnpm dev:web` for the Vite shell on `127.0.0.1:5190`
- Smoke tests use PHP on `127.0.0.1:18200` so they can run beside the dev API
- `pnpm lint && pnpm typecheck && pnpm test && pnpm build` is the CI-friendly check
- Production still needs a static Vite upload plus PHP. Docker is not required on the production host.
- Local credential setup is CLI-only: `pnpm credentials:add -- <alias> [priority]`, `pnpm credentials:list`, `pnpm credentials:replace -- <alias>`, and `pnpm credentials:remove -- <alias>`. Hidden input is used for add and replace. A localhost setup view was not built. Secrets stay in the macOS Keychain, or in a private `0600` file when `AGENTATOR_CREDENTIAL_STORE=file`.
- Apply migration `20261227_0024_reliability_indexes` before starting the worker. Local development still uses `pnpm db:migrate`. The hosted API applies pending migrations on the first request. The worker publishes non-secret profile metadata through `POST /api/v1/worker/credential-status`. Remote Settings can queue a local add/replace/remove request through `POST /api/v1/credentials/manage-request`; the worker acknowledges it and the owner completes the secret operation with the CLI. Policy PATCH may enable permitted failover and confirmed-reset retry. It cannot upload secrets or authorize cross-account aggregation.

Backup guidance: dump MySQL/MariaDB and copy private attachments before schema changes. Keep dumps outside the public document root. Do not store provider keys in backups.

## Step 33 operations

Development:

- `pnpm install`
- `composer install --working-dir=apps/server`
- Copy `.env.example` to a private `.env`. Never commit secrets.
- `docker compose up -d`
- `pnpm db:migrate`
- `pnpm dev:server`
- `pnpm dev:web`
- `pnpm worker:start` after enrollment

Test:

- `pnpm lint && pnpm typecheck && pnpm test && pnpm build`
- `pnpm profile` records queue, session, interaction, worker, workflow, change-cursor, long-transcript, and 5-minute audio metadata timings, plus PHP and worker CPU/memory samples
- `pnpm restore:drill` restores into a separate fixture database and never overwrites the live schema

Password:

- Generate `APP_PASSWORD_HASH` with `php apps/server/bin/hash-password.php`
- Keep the hash only in private `.env`
- Changing the hash revokes existing browser sessions

Worker enrollment and credentials:

- `pnpm worker:enroll` prints the worker id and secret once
- Put `WORKER_ID` and `WORKER_SECRET_REF` in private worker env
- Add local profiles with `pnpm credentials:add -- <alias> [priority]`
- The remote Settings page never accepts a raw key

PWA:

- Serve the built SPA, `manifest.webmanifest`, `/sw.js`, and icons from the HTTPS origin
- iPhone Home Screen install and push remain owner-run

Workflow builder:

- See `docs/workflow-builder.md`
- Production starts with zero custom workflows

Backup and restore:

- `php apps/server/bin/backup.php /absolute/private/backup-dir`
- Set `AGENT_DATA_DIR` so the same command copies `journal.sqlite`. Set `GROK_HOME` or leave the default `~/.grok` so the native store is copied.
- Backups skip `auth.json`, worker secrets, `.env`, and private key files. Re-provision those secrets after a restore.
- `php apps/server/bin/restore.php /absolute/private/backup-dir` restores MySQL and attachments, then copies the journal and native store back when those directories are configured.
- If the native store is missing, the restore output discloses context loss. Start a fresh session handoff. Do not replay commits or prompts.
- Terminal notification outbox rows older than 7 days are trimmed, and at most 1000 terminal outbox rows are kept. Pending and retry rows stay.
- The change log keeps the latest 1000 rows and trims older cursors.
- Unused staging or retained attachments older than storage `retentionHours` are purged only when they are not referenced. Default retention is 72 hours.

Logs:

- Server logs: `PRIVATE_STORAGE_PATH/logs/app.log`
- Worker logs: `AGENT_DATA_DIR/logs/worker.log`
- Both redact secrets, keep a request or worker correlation field, and rotate at 1 MB with three retained files

Production upload:

- Copy `.env.deploy.example` to `.env.deploy`. That file stays local and is not committed.
- Copy `.env.production.example` to `.env.production` for the first upload, or create `.env` in the private server folder. Set `PRIVATE_STORAGE_PATH=storage` so attachments and logs stay in `agentator-private/storage`. Create the MySQL user in the hosting panel. The first API request can create the named database only if that user has permission.
- Run `pnpm bad` on a machine that has Node, Composer, and the FTP login. It runs CI, builds the SPA for the public path, and uploads over FTP.
- Public files go to `FTP_REMOTE_DIR`, for example `public_html/workspace/Agentator`.
- Private PHP, `vendor/`, migrations, `.env`, and storage go to `FTP_PRIVATE_DIR`, default `agentator-private`, outside `public_html`.
- Keep `.env`, private storage, logs, and backups outside the document root. Later deploys keep the existing private `.env`, storage, logs, and backups.
- After upload, the first API request applies pending migrations automatically. Keep a MySQL backup before a deploy that adds schema files. `php agentator-private/bin/migrate.php` remains available when a shell exists.
- Confirm HTTPS, rewrite routing, and that `/.env`, `/logs`, `/backups`, and `/storage` return 404
- Point the Mac worker `CONTROL_PLANE_URL` at the public HTTPS URL, including the subdirectory
- Docker is not required on the production host
- Do not deploy without owner authorization

Mac keep-awake:

- Use `caffeinate` or another supported sleep inhibitor during long runs
- Sleep/wake recovery is not guaranteed
- Restart the worker manually after sleep or Ctrl+C

Host constraints:

- Recheck PHP, PDO MySQL, openssl, JSON, mbstring, upload limits, and MariaDB locally
- Production PHP, MySQL, HTTPS, document root, cron, and outbound push remain unverified until host access exists
- If the host cannot meet required PHP, security, or push, record the exact limitation and do not claim production is ready

## PWA and Web Push

- Generate VAPID keys with `Minishlink\WebPush\VAPID::createVapidKeys()` and store them only in the private server `.env`. Never put the private key in the frontend bundle.
- The host needs HTTPS and outbound HTTPS to push endpoints, including `https://*.push.apple.com`.
- Serve `manifest.webmanifest`, `/sw.js`, and `/icons/` from the same origin as the app.
- The service worker caches only the public shell. It does not cache `/api/` responses. Logout posts `CLEAR_PRIVATE` and deletes caches.
- Settings can register, test, unsubscribe, reenable, and inspect notification preferences. The inbox works when push is disabled.
- An enrolled worker heartbeat drains a bounded outbox batch. If the worker is stopped, `pnpm push:tick` or host cron can run the same bounded batch. A provider accept is recorded as `provider_accepted` and is not phone delivery.
- iPhone delivery requires iOS 16.4 or later, a Home Screen install, and explicit permission. Regular Safari remains usable without push.
- A provider accept is not phone delivery. Record real Home Screen evidence only after the owner performs it.

## Step 34 handoff

Owner package: `docs/handoff.md`. Filled acceptance matrix: `docs/acceptance-report.md`.

Local host re-check on 2026-12-27: PHP 8200 health 200, document-root probes 404, schema 24, Auto Plan 0. Control pass re-checked live mutations, profile resources, and an API offline queue. The combined Steps 32–34 control pass re-ran the full suite, restore drill, and diagnostics. Production PHP, MySQL, HTTPS, document root, cron, and iPhone push remain **not run**. Local checks do not clear those items.

## Uploads and local dictation

- Apply migration `20261227_0024_reliability_indexes`. Keep `PRIVATE_STORAGE_PATH` outside `public/`.
- Local PHP `upload_max_filesize` is 2M and `post_max_size` is 8M. Settings cannot raise a file above that host cap.
- Five-minute compressed recordings must stay under the host upload cap. Raise the PHP limits on a host before promising larger audio.
- The Mac worker needs `/opt/homebrew/bin/ffmpeg` and `/opt/homebrew/bin/whisper`. The default local model is `tiny`. The first transcription may download that model into `~/.cache/whisper` with owner awareness. Do not configure a paid external speech API.
- Apple Silicon is the supported local transcription host. Italian, English, and automatic language detection are supported.
- `Permissions-Policy` allows `microphone=(self)` so MediaRecorder can capture while the page is active.
- Settings lists unused attachments and can delete a file only when it is not referenced by queued work, messages, workflow runs, or running transcription.

## Push references rechecked

- Apple Web Push requires VAPID, service worker, user gesture, and outbound access to `https://*.push.apple.com`.
- iOS/iPadOS Web Push applies to Home Screen web apps on 16.4 or later. Regular Safari on iPhone remains usable without push. Device proof is owner-run.
