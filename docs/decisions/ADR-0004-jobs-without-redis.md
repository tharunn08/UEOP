# ADR-0004: Background jobs in the database, no Redis/BullMQ

**Status:** Accepted

## Context

The plan proposes Redis + BullMQ. Hostinger web hosting provides neither, and an outage of a separate queue would be a second place to lose events.

## Decision

- Durable queues are tables: `integration_inbox` (website events), `integration_outbox` (stock updates to websites), with `status`, `attempts`, `next_attempt_at` and a lease (`locked_until`, `locked_by`).
- Claiming an item is an atomic `UPDATE ... RETURNING` inside a write transaction. A worker that crashes leaves a lease that expires after 60 s, and the item is picked up again.
- Retries back off exponentially (15 s, 30 s, 60 s… capped at 1 h) with jitter. After 8 attempts an event becomes a **dead letter** that a person replays from the Integration Control Centre. Every replay is audited.
- Periodic jobs (reservation expiry, backorder retry, reconciliation, backups, session cleanup) run in `Worker` and record heartbeats in `worker_heartbeats`, shown by `/api/health/ready`.

## Consequences

- An event is stored in the same database, in the same durability domain, as the orders it creates. It cannot be acknowledged and then lost.
- Throughput is bounded by the database. That is far beyond the current order volume. Revisit with measurements.
