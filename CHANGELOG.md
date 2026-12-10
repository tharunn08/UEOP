# Changelog

All notable changes are recorded here. Versions follow semantic versioning; releases are tagged `release-<date>-<sha>` by the promote workflow.

## Unreleased

### Added (Phase 1: central product master, ADR-0009)

- Permanent product codes (`UEOP-P001`) for every product, including existing ones; SKU codes and product codes cannot change, and products and SKUs are never deleted (database rules).
- Product content: categories and subcategories, brand, manufacturer, short and full description, specifications, product and variant attributes.
- Version history: every content change records a full snapshot of the product as websites will receive it; unit cost is never included.
- Prices with history and effective dates: base price, MRP and per-business prices; no selling price above the MRP; scheduled future prices; new `catalog.price` permission.
- HSN and GST with effective dates, optional per-business rows, and a review stamp (`catalog.tax_review`).
- Product images: PNG, JPEG or WebP up to 5 MB, checked by content, stored by hash, served from `/media` with stable cached addresses; main image, order and alt text.
- Publishing per website with price policy (central, business, website), stock buffer and maximum shown quantity (`catalog.publish`). Delivery to websites follows in Phase 2.
- Duplicate protection: warning on a product name that already exists, a duplicates list, and merging a duplicate into the master product with an audit record.
- Archive and restore. CSV export of the whole catalogue (safe against spreadsheet formulas) and a CSV import with the same columns that refuses names and SKUs that already exist.
- Catalogue screen rebuilt around products, with a product editor (details, variants and prices, images, HSN and GST, websites, history).
- Staging site `staging.ixinutra.in` on its own data folder, deployed from the `staging` branch.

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
