import type { Db } from '../../platform/db.ts';
import { newId, nowIso } from '../../platform/util.ts';

/** Who did something. Every inventory movement and audit entry records one. */
export interface Actor {
  type: 'user' | 'service' | 'system' | 'integration';
  id: string | null;
  ip?: string | undefined;
  correlationId?: string | undefined;
}

export const SYSTEM_ACTOR: Actor = { type: 'system', id: null };

export interface AuditEntry {
  action: string;
  organizationId?: string | null | undefined;
  businessId?: string | null | undefined;
  warehouseId?: string | null | undefined;
  entityType?: string | undefined;
  entityId?: string | null | undefined;
  outcome?: 'success' | 'denied' | 'failure';
  details?: Record<string, unknown>;
}

export function writeAudit(db: Db, actor: Actor, entry: AuditEntry): void {
  db.run(
    `INSERT INTO audit_log (id, occurred_at, actor_type, actor_id, action, organization_id, business_id, warehouse_id,
       entity_type, entity_id, outcome, ip, correlation_id, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId(),
    nowIso(),
    actor.type,
    actor.id,
    entry.action,
    entry.organizationId ?? null,
    entry.businessId ?? null,
    entry.warehouseId ?? null,
    entry.entityType ?? null,
    entry.entityId ?? null,
    entry.outcome ?? 'success',
    actor.ip ?? null,
    actor.correlationId ?? null,
    JSON.stringify(entry.details ?? {}),
  );
}
