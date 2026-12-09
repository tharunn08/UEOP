# ADR-0002: First production on Hostinger Node.js web hosting

**Status:** Accepted, December 2026

## Context

The business already runs its websites on Hostinger, and the UEOP domain `ixinutra.in` is there. Hostinger's Node.js web apps build from a GitHub branch (`npm install`, then the build command, then start the entry file). The docs state that every deploy replaces `hbuilds/` and `public_html/`. The platform does not run Docker, Redis or extra processes. In earlier projects on the same hosting, an app that did not start listening within a few seconds was restarted.

## Decision

- Entry file `server.js`, build command `npm run build`, Node 22 (default) or 24. Hostinger runs the entry through LiteSpeed's `lsnode.js`, which loads it with `require()` and supplies the listening socket, so the entry file stays free of top-level `await` (the e2e test starts the server the same way).
- The server **listens before doing any work**, then opens the database and runs migrations. `/api/health/live` answers at once; `/api/health/ready` turns 200 when the app is ready.
- Runtime data (database, backups) lives in `UEOP_DATA_DIR`, default `$HOME/ueop-data`, **outside** the deploy folder, so deploys and rollbacks never touch data.
- Releases are Git branches: `main` (integrated), `staging`, `production`. The _Promote release_ workflow fast-forwards a branch only to a commit with green CI. Production only accepts the commit staging already runs.
- Docker and docker-compose stay in the repo for local runs, CI and a future move to a VPS or cloud.

## Consequences

- Hostinger builds from source, so "the same artifact" means "the same commit built the same way". The build is deterministic (pinned versions, no runtime dependencies), and `/api/health/ready` reports the commit.
- Single instance only: no horizontal scaling on this plan. That suits SQLite (ADR-0003) and in-memory rate limiting. Moving to several instances requires MySQL and a shared rate limiter.
- Terraform has nothing to manage on shared hosting. It becomes relevant with a VPS or cloud move (`infrastructure/terraform/README.md`).
