# ADR-0005: Inventory state model and ledger

**Status:** Accepted

## Context

The plan's first inventory rule is that the same quantity must never be subtracted twice. It says the availability formula depends on the reservation lifecycle chosen.

## Decision

A balance row exists per **owner business × SKU × warehouse × stock status** (`sellable`, `quarantine`, `damaged`, `expired`, `returned`). Within sellable stock the buckets are **disjoint**:

```
on_hand    units physically in the warehouse
reserved   promised to an order (soft hold, always has an expiry)
allocated  released to the warehouse for pick/pack/dispatch
available = on_hand − reserved − allocated
```

Lifecycle of one reservation: `RESERVE` (reserved +q) → `ALLOCATE` (reserved −q, allocated +q) → `DISPATCH` (allocated −q, on_hand −q). Cancelling releases from whichever bucket currently holds the units (`RELEASE` or `DEALLOCATE`). Allocated stock is never counted in reserved, so nothing is deducted twice.

- Every change is posted through `InventoryService.post()`, which updates the balance and writes an `inventory_ledger` row with before and after values for all three buckets, the actor, the reason, the reference and the correlation id, in one transaction.
- The ledger and the audit log have triggers that reject UPDATE and DELETE. Corrections are new movements.
- The database enforces `on_hand ≥ 0`, `reserved + allocated ≤ on_hand`, and "only sellable stock can be reserved", even if application code had a bug.
- Transfers take stock out at dispatch (`TRANSFER_OUT`) and add it at the destination only on receipt (`TRANSFER_IN`). In transit = dispatched − received − declared discrepancy − returned.
- Reconciliation recomputes every balance from the ledger and from open reservations, every 6 hours and on demand.
- Reservation expiry policy: unpaid orders 60 minutes, confirmed (paid, authorized, COD) 7 days, both configurable. Expired orders go on hold for review. Allocated stock does not expire silently; allocations older than 72 hours are reported as stuck.

## Consequences

- Batch, serial and bin-level balances are not yet dimensions of the balance key. They are planned for Stage 4/Module 9, and adding them means a new balance dimension plus a data migration (KI-004).
