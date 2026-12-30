# Agentator

Private single-owner orchestrator for local Grok Build sessions. The remote control plane is a static Vite SPA plus PHP/MySQL. The Mac worker starts manually and talks to Grok Build over ACP stdio.

This repository is at Step 34 acceptance and owner handoff. The local worker starts manually. The remote UI is a password-protected SPA. Native Grok Build runs on the Mac over ACP stdio. Workflows are owner-created. A fresh database contains no workflow definitions, including Auto Plan. Step 34 is **BLOCKED** until the owner completes the remaining iPhone, production-host, and real mobile-push checks. See `docs/handoff.md` and `docs/acceptance-report.md`. The fixture adapter is enabled only with `FIXTURE_ADAPTER=1` and `GROK_ADAPTER=fixture`, and is not production Grok proof. Production worker config uses `GROK_ADAPTER=acp-stdio` and cannot select the fake adapter.

## Requirements

- Node.js 22.13+ and pnpm 10
- PHP 8.2+ with PDO MySQL, openssl, JSON, mbstring
- Composer
- MySQL 8+ or MariaDB with InnoDB
- Docker is optional and only for local MariaDB. Production does not require Docker or Node.

## Local setup

```bash
pnpm install
composer install --working-dir=apps/server
cp .env.example .env
# Replace every <placeholder> with local private values. Keep .env out of any public document root.
# Generate APP_PASSWORD_HASH with: php apps/server/bin/hash-password.php
# Optional Docker MariaDB: set DB_PASSWORD to MARIADB_PASSWORD from compose.yaml.
docker compose up -d
pnpm db:migrate
pnpm dev:server
pnpm dev:web
```

Local reserved ports: Vite `5190`, preview `4190`, PHP API `8200`, smoke-test PHP `18200`, MariaDB `13370`. The Vite dev server proxies `/api` to `http://127.0.0.1:8200`. Worker secrets may also be placed in a private `.env.local`.

## Commands

| Command | Purpose |
|---|---|
| `pnpm install` | Install JS workspace dependencies |
| `pnpm dev:web` | Vite development server on `127.0.0.1:5190` |
| `pnpm build:web` | Production static SPA build |
| `pnpm dev:server` | Local PHP API on `127.0.0.1:8200` |
| `pnpm db:migrate` | Apply versioned migrations |
| `pnpm db:rollback` | Roll back the latest migration |
| `pnpm auth:hash` | Hash an owner password offline for `APP_PASSWORD_HASH` |
| `pnpm auth:rotate-sessions` | Revoke every browser session after a suspected compromise |
| `pnpm worker:enroll` | Enroll a worker and write its secret to private storage |
| `pnpm worker:revoke -- --id=<installation-id>` | Revoke a worker independently of browser sessions |
| `pnpm worker:start` | Start the outbound worker; Ctrl+C stops claiming and flushes the outbox |
| `pnpm worker:check` | Validate worker config; fails closed on missing placeholders |
| `pnpm lint` | Lint web, worker, and contracts |
| `pnpm typecheck` | Typecheck web, worker, and contracts |
| `pnpm test` | Unit, server, and PHP-to-TypeScript smoke tests. Server and e2e tests use the isolated `agentator_test` database and never write to the local product database. |
| `pnpm build` | Build web, worker, and contracts |
| `pnpm lint && pnpm typecheck && pnpm test && pnpm build` | CI-friendly check |

## Production upload

1. Copy `.env.deploy.example` to `.env.deploy` and fill in the FTP login. That file stays local.
2. Put production PHP settings in a local `.env.production` for the first upload, or create `.env` yourself in the private server folder. The MySQL user and password must already exist. The first API request can create the named database if that user is allowed to create it.
3. Run `pnpm bad`. It runs CI, builds the SPA, and uploads the public web files plus the private PHP files over FTP.
4. Keep `.env`, private storage, logs, source, and DB backups outside the public document root.
5. After the first request, the PHP API applies pending migrations automatically. Keep a MySQL backup before a deploy that adds schema files.
6. Point the Mac worker `CONTROL_PLANE_URL` at the public HTTPS URL, including the subdirectory if the app is not at the domain root.

The public folder can be a subdirectory such as `public_html/workspace/Agentator`. Private PHP files go to `agentator-private`, outside `public_html`. Production can set `PRIVATE_STORAGE_PATH=storage`, which resolves to `agentator-private/storage`.

## Non-goals

No code editor, live diff viewer, terminal emulator, debug UI, real-time tool transcript, native mobile app, multi-user accounts, payments, hosted agents, public sharing, or provider marketplace. Grok Build only. No Auto Plan seed.
