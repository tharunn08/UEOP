import type { Db, Param } from '../../platform/db.ts';
import { forbidden } from '../../platform/errors.ts';
import type { AuthUser } from '../../platform/http.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';
import { roleHas, type Permission, type ScopeType } from './permissions.ts';

export interface Target {
  organizationId?: string | null | undefined;
  businessId?: string | null | undefined;
  warehouseId?: string | null | undefined;
}

export interface Assignment {
  id: string;
  role: string;
  scope_type: ScopeType;
  scope_id: string;
}

/** The set of records a user may see for one permission. Used to filter every list query. */
export interface DataScope {
  all: boolean;
  organizationIds: string[];
  businessIds: string[];
  warehouseIds: string[];
}

/**
 * Role-based access control with scope attributes (RBAC + ABAC, plan section 2.2).
 * A role granted for business A never reaches business B. Organization scope covers every business and
 * warehouse in that organization. Warehouse scope covers physical operations in that warehouse only.
 */
export class Authz {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  assignments(userId: string): Assignment[] {
    return this.db.all<Assignment>(
      'SELECT id, role, scope_type, scope_id FROM role_assignments WHERE user_id = ?',
      userId,
    );
  }

  private orgOf(target: Target): string | null {
    if (target.organizationId) return target.organizationId;
    if (target.businessId) {
      return (
        this.db.get<{ o: string }>('SELECT organization_id o FROM businesses WHERE id = ?', target.businessId)
          ?.o ?? null
      );
    }
    if (target.warehouseId) {
      return (
        this.db.get<{ o: string }>(
          'SELECT organization_id o FROM warehouses WHERE id = ?',
          target.warehouseId,
        )?.o ?? null
      );
    }
    return null;
  }

  can(user: AuthUser, permission: Permission, target: Target): boolean {
    if (user.isSuperAdmin) return true;
    const org = this.orgOf(target);
    for (const assignment of this.assignments(user.id)) {
      if (!roleHas(assignment.role, permission)) continue;
      switch (assignment.scope_type) {
        case 'organization':
          if (org && assignment.scope_id === org) return true;
          break;
        case 'business':
          // A business role never reaches through a shared warehouse into another business's data.
          if (target.businessId && assignment.scope_id === target.businessId) return true;
          break;
        case 'warehouse':
          if (target.warehouseId && assignment.scope_id === target.warehouseId) return true;
          break;
      }
    }
    return false;
  }

  /** Throws 403 and records the denied attempt in the audit trail. */
  require(user: AuthUser, actor: Actor, permission: Permission, target: Target): void {
    if (this.can(user, permission, target)) return;
    writeAudit(this.db, actor, {
      action: `denied:${permission}`,
      outcome: 'denied',
      businessId: target.businessId ?? null,
      warehouseId: target.warehouseId ?? null,
      organizationId: target.organizationId ?? null,
      details: { permission },
    });
    throw forbidden();
  }

  scope(user: AuthUser, permission: Permission): DataScope {
    if (user.isSuperAdmin) return { all: true, organizationIds: [], businessIds: [], warehouseIds: [] };
    const orgs = new Set<string>();
    const businesses = new Set<string>();
    const warehouses = new Set<string>();
    for (const assignment of this.assignments(user.id)) {
      if (!roleHas(assignment.role, permission)) continue;
      if (assignment.scope_type === 'organization') orgs.add(assignment.scope_id);
      if (assignment.scope_type === 'business') businesses.add(assignment.scope_id);
      if (assignment.scope_type === 'warehouse') warehouses.add(assignment.scope_id);
    }
    for (const org of orgs) {
      for (const row of this.db.all<{ id: string }>(
        'SELECT id FROM businesses WHERE organization_id = ?',
        org,
      )) {
        businesses.add(row.id);
      }
      for (const row of this.db.all<{ id: string }>(
        'SELECT id FROM warehouses WHERE organization_id = ?',
        org,
      )) {
        warehouses.add(row.id);
      }
    }
    return {
      all: false,
      organizationIds: [...orgs],
      businessIds: [...businesses],
      warehouseIds: [...warehouses],
    };
  }
}

/**
 * Builds a WHERE fragment that limits rows to a data scope.
 * `businessColumn` / `warehouseColumn` name the columns to match; pass null when a table has no such column.
 */
export function scopeClause(
  scope: DataScope,
  businessColumn: string | null,
  warehouseColumn: string | null,
): { sql: string; params: Param[] } {
  if (scope.all) return { sql: '1 = 1', params: [] };
  const parts: string[] = [];
  const params: Param[] = [];
  if (businessColumn && scope.businessIds.length) {
    parts.push(`${businessColumn} IN (${scope.businessIds.map(() => '?').join(', ')})`);
    params.push(...scope.businessIds);
  }
  if (warehouseColumn && scope.warehouseIds.length) {
    parts.push(`${warehouseColumn} IN (${scope.warehouseIds.map(() => '?').join(', ')})`);
    params.push(...scope.warehouseIds);
  }
  return parts.length ? { sql: `(${parts.join(' OR ')})`, params } : { sql: '1 = 0', params: [] };
}
