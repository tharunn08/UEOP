# Testing strategy

| Layer              | Tool                                                                  | Where                              | Runs                                                                                        |
| ------------------ | --------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------- |
| Unit               | `node:test`                                                           | `tests/unit`                       | every push (validation, crypto, config, logging, migrations, state machine, role catalogue) |
| Integration        | `node:test` against a real HTTP server and an in-memory database      | `tests/integration`                | every push                                                                                  |
| Concurrency        | parallel HTTP requests                                                | `tests/integration/orders.test.ts` | every push                                                                                  |
| Browser end-to-end | Playwright (Chromium), production build started with `node server.js` | `tests/e2e/smoke.mjs`              | every push (CI), screenshots kept as artifacts                                              |
| Migration safety   | `scripts/check-migrations.mjs`                                        | –                                  | every push                                                                                  |
| Container          | build, boot, health check, Trivy scan                                 | CI `container` job                 | every push                                                                                  |
| Security           | gitleaks, `npm audit`, authorization tests                            | CI                                 | every push                                                                                  |

Commands: `npm test`, `npm run test:e2e` (after `npm run build`), `npm run typecheck`, `npm run check:migrations`.

## Plan section 9: mandatory scenarios

| Scenario                                                     | Covered by                                                                                                                          |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Two customers buy the last unit at once                      | `concurrency: reserves the last unit exactly once under parallel orders` (25 parallel orders)                                       |
| The same webhook arrives several times                       | `processes the same webhook delivered several times only once`                                                                      |
| A website sends an order while UEOP is unavailable           | `keeps events that arrive while the worker is down…`; the website keeps and retries events (integration contract)                   |
| An order is cancelled after reservation                      | `releases stock when an order is cancelled after reservation`                                                                       |
| Payment fails after reservation                              | `releases stock when payment fails after reservation, and resumes when paid`                                                        |
| A warehouse transfer is partially received / discrepancy     | `does not create destination stock on dispatch, supports partial receipt and discrepancies`                                         |
| A user tries to access another business's inventory          | `tenant isolation` suite (lists, direct reads, writes, orders, shared warehouse)                                                    |
| A website disconnects and reconnects                         | `refuses events from a disconnected website`; backlog processing after outage                                                       |
| Historical data imported without duplicate deductions        | `imports historical orders without deducting stock again`                                                                           |
| A background worker crashes while processing an event        | `recovers when a worker crashes after claiming an event` (lease expiry)                                                             |
| A database backup is restored                                | `backup and restore` (encrypted, verified, round-trip, tamper detection)                                                            |
| An unauthorized user tries to approve a sensitive adjustment | `posts small adjustments immediately and sends large ones for approval` (self, other business, warehouse staff all refused)         |
| A purchase order is partially received                       | Not yet: procurement is Stage 8                                                                                                     |
| A deployment fails during a release                          | Hostinger keeps the previous build when a build fails; rollback procedure in DEPLOYMENT.md; the promote workflow verifies readiness |

Release rule: a module is not done because its screen works. Its data integrity, permissions, failure handling and recovery tests must pass (plan section 9).
