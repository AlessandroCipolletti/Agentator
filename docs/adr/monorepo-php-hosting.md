# ADR: monorepo and PHP hosting

Status: accepted for Step 04.  
Date: 2026-12-25

## Decision

Keep one repository with `apps/web`, `apps/server`, `apps/worker`, and `packages/contracts`.

Production hosting is a static Vite build plus PHP. The host may have no Node. Docker is allowed for local MariaDB and is not required on the production host.

The PHP public entry is `apps/server/public/index.php`. `.env` lives at the repository root or another private path outside that document root.

## Consequences

Vite is built separately. The worker is a local process, not a host daemon. Production upload steps are in `README.md` and `docs/deployment.md`.
