# Architecture Decision Records

Each record states the context, the decision, and its consequences. A decision is changed by writing a new ADR that supersedes the old one, never by editing history.

| ADR                                        | Decision                                                                                          | Status              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------- |
| [0001](ADR-0001-modular-monolith.md)       | Modular monolith on Node.js 22 + TypeScript, no web framework yet                                 | Accepted            |
| [0002](ADR-0002-hosting-hostinger.md)      | First production on Hostinger Node.js web hosting, deployed from Git branches                     | Accepted            |
| [0003](ADR-0003-database.md)               | SQLite (built into Node) for phase 1 behind a storage layer; MySQL 8 next                         | Accepted, temporary |
| [0004](ADR-0004-jobs-without-redis.md)     | Background jobs and queues in the database, no Redis/BullMQ                                       | Accepted            |
| [0005](ADR-0005-inventory-state-model.md)  | Disjoint stock buckets and an immutable ledger                                                    | Accepted            |
| [0006](ADR-0006-integration-pattern.md)    | Signed webhooks, durable inbox, transactional outbox, observation-only website stock              | Accepted            |
| [0007](ADR-0007-web-admin-stack.md)        | React 19 + TypeScript bundled by esbuild, own CSS design system                                   | Accepted            |
| [0008](ADR-0008-authorization.md)          | Scoped RBAC with attribute checks; approvals only for sensitive actions                           | Accepted            |
| [0009](ADR-0009-central-product-master.md) | UEOP owns the product master: permanent codes, versions, dated prices and tax, images, publishing | Accepted            |
