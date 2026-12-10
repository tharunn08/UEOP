# Changelog

All notable changes are recorded here. Versions follow semantic versioning; releases are tagged `release-<date>-<sha>` by the promote workflow.

## Unreleased

### Changed

- Staging and production no longer need `UEOP_SECRET_KEY` typed in by hand. Without it, UEOP creates an owner-only `secret.key` in the data folder on first start and reuses it; the variable still takes precedence. `/api/health/ready` reports the key source and whether an admin account exists.
- A bootstrap admin password shorter than 12 characters no longer stops the server. The sign-in page and `/api/health/ready` explain what to fix, and the check is skipped once an administrator exists.
- Periodic reconciliation and backups survive restarts without running twice; an uptime workflow checks the live site every 10 minutes.

## 0.1.0 (December 2026)

First release: Stages 0 to 3 of the master plan, the order core of Stage 5 and the platform side of Stage 6.

### Added

- Architecture docs, eight ADRs, data model, integration contract, threat model, data ownership matrix, risk register, runbooks.
- CI: formatting, type checks, migration safety, 65 unit and integration tests (including the plan's mandatory scenarios), production build, Playwright smoke test on desktop and mobile, dependency audit, secret scan, container build and scan. Gated promote workflow for staging and production.
- Identity: sessions with CSRF protection, scrypt passwords, lockout, scoped RBAC for 15 roles, privilege-escalation guard, append-only audit trail.
- Organizations, businesses, shared and separate warehouses, location hierarchy, sales channels with encrypted webhook secrets.
- Catalogue: products, SKUs, CSV import with an all-or-nothing validation report, website SKU mappings, stock sharing grants.
- Inventory engine: immutable ledger with before/after balances, database-enforced constraints, reservations with expiry, allocation, dispatch, adjustments with a second-person approval, status moves, transfers with partial receipt and discrepancy handling, reconciliation.
- Orders: fulfilment state machine, payment state kept separate, partial fulfilment, backorder retry, cancellation, holds.
- Integrations: signed webhooks, durable deduplicated inbox, retries with backoff, dead letters with audited replay, historical import, transactional outbox, push and pull stock feeds, website stock mismatch detection, health metrics.
- Command Centre with a stock position strip, exceptions, website health and stock by business and warehouse.
- Encrypted, verified backups with restore tooling; health, readiness and Prometheus metrics endpoints.
