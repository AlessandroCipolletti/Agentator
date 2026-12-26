# Agentator

Private single-owner orchestrator for local Grok Build sessions. The remote control plane is a static Vite SPA plus PHP/MySQL. The Mac worker starts manually and talks to Grok Build over ACP stdio.

This repository is at Step 23: the form-based builder can configure discovery, assignments, every-N conditions, nested loops, item variables, and dynamic attachments without writing JSON. Dry-run preview labels unknown loop totals as estimates. In-progress runs show completed, active, queued, waiting, and skipped work, a 1-based loop index, and paginated long sequences. The PHP interpreter executes nested `for_each` and `if` control flow across persisted state. Loops snapshot arrays, use 1-based indexes, and generate child prompts only when reached. Every-N checks fire after the successful blocks of the matching completed items. Caps pause rather than skip. Workflow runs can discover generated plan files as a frozen ordered list of structured refs and attach the intended file to a later native prompt. Discovery stays on the Mac worker, uses approved roots and bounded globs, and fails, asks, or rereads the same path on missing, stale, or changed files without substituting another file. Workflow runs show durable progress and can be paused, resumed, or cancelled independently of the browser. Cancel unsent leaves an in-flight turn running and does not send later prompts. Enabled published workflows appear in the composer beside native modes. Custom-mode start pins the published version, stores the original user message once, and dispatches one resolved prompt at a time to the same native session. Later definition edits cannot mutate an in-progress run. A fresh database still contains no workflow definitions, including Auto Plan. Uploads and dictation are later steps. The fixture adapter is enabled only with `FIXTURE_ADAPTER=1` and `GROK_ADAPTER=fixture`, and is not production Grok proof. Production worker config uses `GROK_ADAPTER=acp-stdio` and cannot select the fake adapter.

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
| `pnpm test` | Unit, server, and PHP-to-TypeScript smoke tests |
| `pnpm build` | Build web, worker, and contracts |
| `pnpm lint && pnpm typecheck && pnpm test && pnpm build` | CI-friendly check |

## Production upload

1. Build the SPA locally with `pnpm build:web`.
2. Upload `apps/web/dist` as static assets.
3. Upload `apps/server` with `vendor/` built locally if the host has no Composer.
4. Point the document root at `apps/server/public` plus the static assets, or serve the SPA from the same public root with rewrite routing.
5. Keep `.env`, private storage, logs, source, and DB backups outside the public document root.
6. Back up MySQL and private storage before migrations.
7. Do not deploy automatically. Production host checks remain blocked until access exists.

## Non-goals

No code editor, live diff viewer, terminal emulator, debug UI, real-time tool transcript, native mobile app, multi-user accounts, payments, hosted agents, public sharing, or provider marketplace. Grok Build only. No Auto Plan seed.
