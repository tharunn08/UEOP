# ADR-0008: Authorization model

**Status:** Accepted

## Decision

- Roles from the plan are granted **for a scope**: an organization, a business or a warehouse (`role_assignments`). Permissions are fine-grained (`inventory.adjust.approve`, `orders.fulfil`…), listed in `apps/api/src/modules/identity/permissions.ts`.
- Organization scope covers every business and warehouse in it. Business scope covers only that business's records, **even in a shared warehouse**. Warehouse scope covers physical operations in that warehouse only.
- Every list query is filtered by the caller's data scope (`Authz.scope()` + `scopeClause()`). Every write checks `Authz.require()`, which also writes denied attempts to the audit log.
- Privilege escalation is blocked: a user can grant a role only if they hold every permission of that role in that scope.
- Approvals are configurable and limited to genuinely sensitive actions. Today that means stock adjustments above the business's threshold, which need a second person (the requester can never approve; enforced in code and by a database CHECK). Routine role assignment does not need two administrators.
- Super administrator is a flag set only by the bootstrap process, never through the API.
