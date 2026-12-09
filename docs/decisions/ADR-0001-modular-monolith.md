# ADR-0001: Modular monolith on Node.js 22 + TypeScript

**Status:** Accepted, December 2026

## Context

The plan asks for a modular monolith with clear domain boundaries, NestJS as the proposed framework, and no premature microservices. The first build environment could not install npm packages, and Hostinger's Node.js hosting runs one process per app.

## Decision

- One deployable API (`apps/api`) split into domain modules: identity, organization, catalog, inventory (ledger, transfers, approvals), orders, integrations, analytics, audit.
- Modules talk through services passed in `Services` (see `apps/api/src/modules/shared.ts`), never through each other's tables. Each module owns its routes and its tables.
- HTTP is served by a small router on `node:http` instead of NestJS. Module boundaries mirror Nest modules, so a later move to NestJS is a mechanical change.
- TypeScript in "erasable syntax" mode: tests and development run the `.ts` files directly on Node 22.18+, and production runs one esbuild bundle (`dist/api/main.mjs`) with **zero runtime npm dependencies**.
- The background worker is a separate module (`apps/api/src/worker`) that can run inline (Hostinger) or as its own process (`dist/api/worker.mjs`, Docker).

## Consequences

- Very small attack surface and nothing to install at runtime. Startup takes about 0.2 s, which matters on Hostinger (ADR-0002).
- We write a little more plumbing (router, validation, metrics) ourselves. That plumbing is covered by tests.
- Revisit NestJS when the team grows or when dependency installs are available in the build environment. Record the change as a new ADR.
