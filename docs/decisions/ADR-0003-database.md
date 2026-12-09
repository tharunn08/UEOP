# ADR-0003: SQLite for phase 1, MySQL 8 next

**Status:** Accepted, temporary. To be superseded when the MySQL adapter ships.

## Context

The plan recommends MySQL 8, "subject to infrastructure and compatibility validation". The phase-1 build environment could not install a MySQL driver (`mysql2`), so a MySQL implementation could not be tested before deployment. Shipping untested database code would break the plan's own rule: no untested deployment.

## Decision

- Phase 1 uses SQLite through Node's built-in `node:sqlite` driver (Node ≥ 22.13), in WAL mode with `synchronous=FULL` and foreign keys on.
- All SQL lives in the modules behind a thin `Db` class (`apps/api/src/platform/db.ts`) with `get`, `all`, `run` and `tx`. The SQL deliberately sticks to features MySQL 8 also has (CHECK constraints, partial-index equivalents noted in the data model, `ON CONFLICT` to be mapped to `ON DUPLICATE KEY`).
- Writes take the write lock up front (`BEGIN IMMEDIATE`). Because the driver is synchronous, a transaction cannot interleave with another request in the same process, and other processes wait on the lock. The balance table also has CHECK constraints and an optimistic `version` column.
- Migrations are versioned SQL files with checksums. Edited migrations stop startup. CI rejects destructive statements without a reviewed marker.

## Consequences

- Strong consistency with zero operational overhead on Hostinger. Backups are a single encrypted file.
- One writer at a time. This is fine for the initial three businesses. Measure before it becomes a limit: the `ueop_http_request_duration_ms` histogram and the busy (503) rate show contention.
- **Next step (technical debt KI-001):** add a MySQL 8 adapter with the same interface, run the full test suite against a MySQL service container in CI, then migrate the data with a verified export/import. The trigger is either a second app instance, or a write rate that makes SQLite contention measurable.
