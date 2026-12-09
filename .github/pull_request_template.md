## What changes

<!-- One or two sentences. Link the issue or plan section. -->

## Definition of done (plan section 17)

- [ ] Business rules and acceptance criteria are written down
- [ ] Database changes are a new migration (never an edit), with a recovery plan if destructive
- [ ] Authorization is checked on the server for every new endpoint, with tenant isolation
- [ ] Inventory changes go through the ledger; nothing writes balances directly
- [ ] Unit / integration tests cover the happy path and the failure paths
- [ ] Logs, metrics or audit entries added where an operator would need them
- [ ] Docs updated (API, runbook, ADR if a decision changed)
- [ ] Verified on staging before promotion

## Risk and rollback

<!-- What could break, and how to undo it (redeploy previous commit, forward migration, data fix). -->
