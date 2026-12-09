# UEOP system architecture

UEOP is a modular monolith (ADR-0001) running as one Node.js process on Hostinger (ADR-0002), with an embedded SQLite database (ADR-0003) and an in-process background worker (ADR-0004).

## Context

```mermaid
flowchart LR
  subgraph Websites
    SOH[sakeofhealth.in]
    NB[natureblends.in]
    IXI[Ixitek store]
  end
  Users[Operations staff, managers, auditors] -->|HTTPS, session cookie| UEOP
  SOH -->|signed order and payment events| UEOP
  NB -->|signed events| UEOP
  IXI -->|signed events| UEOP
  UEOP -->|signed stock updates, or pull feed| SOH
  UEOP -->|stock updates| NB
  UEOP -->|stock updates| IXI
  UEOP[(UEOP at ixinutra.in)]
```

## Components

```mermaid
flowchart TB
  subgraph Process["node server.js (one process)"]
    HTTP[HTTP pipeline: request id, security headers, JSON only, session + CSRF, rate limits, metrics, structured logs]
    subgraph Modules
      ID[Identity and access: users, sessions, scoped RBAC]
      ORG[Organizations, businesses, warehouses, channels]
      CAT[Catalogue: products, SKUs, website SKU mappings, stock sharing]
      INV[Inventory engine: ledger, balances, reservations, approvals, transfers, reconciliation]
      ORD[Orders: state machine, payment state, fulfilment]
      INT[Integrations: inbox, handlers, outbox, health]
      ANA[Analytics: Command Centre]
      AUD[Audit trail]
    end
    W[Worker: inbox, outbox, reservation expiry, backorders, reconciliation, backups, session cleanup]
    WEB[Static web admin: React bundle]
  end
  DB[(SQLite in UEOP_DATA_DIR, WAL)]
  BK[(Encrypted backups in UEOP_DATA_DIR/backups)]
  HTTP --> Modules
  Modules --> DB
  W --> Modules
  W --> BK
```

## Order flow (first end-to-end demonstration, plan section 18)

```mermaid
sequenceDiagram
  participant Site as Sake of Health website
  participant API as UEOP API
  participant Inbox as integration_inbox
  participant Worker
  participant Inv as Inventory engine
  participant Out as integration_outbox
  Site->>API: POST /api/v1/integrations/sakeofhealth-in/events (signed order.created)
  API->>API: verify HMAC + timestamp, validate envelope
  API->>Inbox: insert (unique per event id)
  API-->>Site: 202 accepted (duplicate delivery: 200 duplicate)
  Worker->>Inbox: claim with 60 s lease
  Worker->>Inv: map website SKU, create order once, reserve stock (ledger RESERVE)
  Inv->>Out: same transaction: new availability per mapped website SKU
  Worker->>Inbox: mark processed (same transaction)
  Worker->>Site: POST signed inventory.availability_changed (or website pulls the feed)
```

If the website cannot reach UEOP, it retries with the same event id; UEOP stores it once. If the worker crashes, the lease expires and another run processes the event; the order is still created once.

## Cross-cutting rules

| Concern                          | Where it is enforced                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| No silent stock overwrite        | All changes through `InventoryService.post()`; ledger is immutable (triggers); reconciliation detects direct edits  |
| No duplicate order / deduction   | `UNIQUE(channel_id, external_order_id)`, inbox `UNIQUE(channel_id, external_event_id)`, reservations per order line |
| No overselling under concurrency | `BEGIN IMMEDIATE` transactions, balance CHECK constraints, optimistic `version`                                     |
| No cross-business leakage        | `Authz.scope()` filters every list query; `Authz.require()` on every write; tested                                  |
| No reservation without expiry    | `CHECK (status <> 'active' OR expires_at IS NOT NULL)`; expiry job every minute                                     |
| No lost events in outages        | Inbox written before acknowledging; leases; retries; dead letters; replay                                           |
| Every change audited             | `audit_log` (append-only) + ledger actor and correlation id                                                         |
| HTTP success is not completion   | Webhooks answer 202; processing state is visible in the inbox                                                       |

## Repository layout

```text
apps/api/src/          API, modules, worker, seed (TypeScript, runs directly on Node 22.18+)
apps/web-admin/        React web admin (bundled by esbuild)
database/migrations/   versioned SQL migrations
tests/unit, tests/integration, tests/e2e
scripts/               build, migration check, backup/restore, deployment verification
infrastructure/        Dockerfile, monitoring config, Terraform notes
docs/                  product plan, architecture, ADRs, data model, API, security, deployment, runbooks
.github/               CI, promote workflow, PR template, Dependabot
```

The plan's `services/` and `packages/` folders are not created yet: workers live in `apps/api/src/worker`, and shared types live inside the API until a second app (mobile, supplier portal) needs them.
