import type { Param } from '../../platform/db.ts';
import type { Router } from '../../platform/http.ts';
import { actorOf, paging, userOf, type Services } from '../shared.ts';

export function registerAuditRoutes(r: Router, s: Services): void {
  const { db, authz } = s;

  r.get('/api/v1/audit', (ctx) => {
    const user = userOf(ctx);
    const scope = authz.scope(user, 'audit.read');
    const where: string[] = [];
    const params: Param[] = [];
    if (!scope.all) {
      const parts: string[] = [];
      if (scope.organizationIds.length) {
        parts.push(`a.organization_id IN (${scope.organizationIds.map(() => '?').join(',')})`);
        params.push(...scope.organizationIds);
      }
      if (scope.businessIds.length) {
        parts.push(`a.business_id IN (${scope.businessIds.map(() => '?').join(',')})`);
        params.push(...scope.businessIds);
      }
      if (scope.warehouseIds.length) {
        parts.push(`a.warehouse_id IN (${scope.warehouseIds.map(() => '?').join(',')})`);
        params.push(...scope.warehouseIds);
      }
      if (!parts.length) {
        authz.require(user, actorOf(ctx), 'audit.read', {});
      }
      where.push(`(${parts.join(' OR ')})`);
    }
    for (const [key, column] of [
      ['action', 'a.action'],
      ['entityType', 'a.entity_type'],
      ['entityId', 'a.entity_id'],
      ['businessId', 'a.business_id'],
      ['outcome', 'a.outcome'],
      ['actorId', 'a.actor_id'],
    ] as const) {
      const value = ctx.query.get(key);
      if (value) (where.push(`${column} = ?`), params.push(value));
    }
    const { limit, offset } = paging(ctx, 500);
    return {
      items: db.all(
        `SELECT a.*, u.display_name AS actor_name FROM audit_log a LEFT JOIN users u ON u.id = a.actor_id AND a.actor_type = 'user'
          WHERE ${where.length ? where.join(' AND ') : '1 = 1'} ORDER BY a.seq DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      ),
      limit,
      offset,
    };
  });
}
