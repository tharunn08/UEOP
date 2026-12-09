# UEOP: Unified Enterprise Operations Platform

**One control plane. Every business. Every warehouse.**

UEOP connects independent businesses, their websites and their warehouses to one central system. It starts with Sake of Health, Nature Blends and Ixitek. Orders arrive automatically from each website, stock is reserved against a single auditable ledger, and each website gets its available stock back. No one re-types an order or logs into five admin panels.

Live: [ixinutra.in](https://ixinutra.in). The full master plan is in [docs/product/UEOP-master-plan.md](docs/product/UEOP-master-plan.md).

## What works today (release 0.1.0)

| Area                 | Highlights                                                                                                                                                                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Multi-business model | Organizations, businesses and warehouses are separate concepts. Shared warehouses keep separate ownership. Stock sharing grants (shared-inventory model) keep sales attribution traceable                                                                                                    |
| Inventory engine     | Immutable ledger with before/after balances; available = on hand − reserved − allocated, enforced by database constraints; reservations that always expire; adjustments above a threshold need a second person; transfers with in-transit, partial receipt and discrepancies; reconciliation |
| Orders               | Explicit fulfilment state machine; payment tracked separately (a failed payment releases stock); partial fulfilment and backorders                                                                                                                                                           |
| Website integration  | HMAC-signed webhooks into a durable, deduplicated inbox; retries, dead letters and audited replay; historical import that never deducts stock; stock pushed back through a transactional outbox or pulled by the site; mismatch detection                                                    |
| Security             | Scoped RBAC for 15 roles, tenant isolation tests, CSRF protection, strict CSP, scrypt passwords, lockout, append-only audit trail including denied attempts                                                                                                                                  |
| Operations           | Command Centre, health/readiness/metrics endpoints, structured JSON logs, encrypted and verified backups, runbooks                                                                                                                                                                           |

See [docs/STATUS.md](docs/STATUS.md) for progress per roadmap stage and [docs/KNOWN-ISSUES.md](docs/KNOWN-ISSUES.md) for what is deliberately not done yet.

## Run it locally

Requires Node.js 22.18 or newer. The API has **no runtime npm dependencies**; npm installs only the build and test tools.

```bash
npm install
UEOP_SEED_DEMO=true UEOP_BOOTSTRAP_ADMIN_EMAIL=you@example.com UEOP_BOOTSTRAP_ADMIN_PASSWORD='Choose-a-password-1' npm run dev
npm run build && node server.js     # production build, as Hostinger runs it
```

Open http://localhost:3000 and sign in with the bootstrap admin. Or run it with Docker: `cp .env.example .env`, fill it in, then `docker compose up --build`.

| Command                                            | What it does                                                                  |
| -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `npm test`                                         | Unit and integration tests (in-memory database, real HTTP server)             |
| `npm run test:e2e`                                 | Browser smoke test of the production build (desktop and mobile)               |
| `npm run typecheck`                                | Strict TypeScript for the API, tests and web admin                            |
| `npm run check:migrations`                         | Migration naming, destructive-change and integrity checks                     |
| `npm run format`                                   | Prettier                                                                      |
| `npm run backup`                                   | Encrypted, verified database backup (`list`, `verify`, `restore` subcommands) |
| `npm run verify:deployment -- https://ixinutra.in` | Post-deploy readiness, headers and web admin check                            |

## How it is built

```text
apps/api/          Node.js 22 + TypeScript modular monolith: identity, organization, catalogue, inventory, orders,
                   integrations, analytics, audit, background worker
apps/web-admin/    React 19 web admin bundled by esbuild (white/blue design system, Fira Sans)
database/          versioned SQL migrations (checksummed, additive)
tests/             unit, integration (mandatory scenarios), browser end-to-end
infrastructure/    Dockerfile, Prometheus config and alert rules, Terraform notes
docs/              plan, architecture, ADRs, data model, API, integration contract, security, deployment, runbooks
.github/           CI, promote-release workflow, PR template with the Definition of Done, Dependabot
```

Key decisions are recorded as ADRs in [docs/decisions](docs/decisions/README.md): a modular monolith, Hostinger Git deployments, SQLite now and MySQL 8 next, database-backed queues instead of Redis, the inventory state model, the integration pattern and the authorization model.

## Deploying

Hostinger builds and deploys from the `production` branch (build command `npm run build`, entry file `server.js`). Releases move `main → staging → production` through the **Promote release** workflow, which requires green CI on the exact commit and verifies the deployment afterwards. Full steps, environment variables and rollback are in [docs/deployment/DEPLOYMENT.md](docs/deployment/DEPLOYMENT.md).

## Documentation

- [Architecture](docs/architecture/ARCHITECTURE.md) and [data ownership](docs/architecture/DATA-OWNERSHIP.md)
- [Data model](docs/database/DATA-MODEL.md)
- [API](docs/api/API.md) and [website integration contract](docs/api/INTEGRATION-CONTRACT.md)
- [Threat model](docs/security/THREAT-MODEL.md)
- [Deployment](docs/deployment/DEPLOYMENT.md) and [operations runbook](docs/runbooks/OPERATIONS.md)
- [Testing strategy](docs/TESTING.md), [status](docs/STATUS.md), [known issues](docs/KNOWN-ISSUES.md), [risks](docs/RISK-REGISTER.md), [changelog](CHANGELOG.md)

Our standard is not simply to make the application work. It is to make it secure, reliable, testable, maintainable, observable, recoverable and ready to grow.
