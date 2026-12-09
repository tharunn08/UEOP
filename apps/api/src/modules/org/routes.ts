import { randomToken } from '../../platform/crypto.ts';
import { badRequest, conflict, forbidden } from '../../platform/errors.ts';
import type { Router } from '../../platform/http.ts';
import { nowIso, newId } from '../../platform/util.ts';
import { parse, v } from '../../platform/validate.ts';
import { writeAudit } from '../audit/audit.ts';
import { scopeClause } from '../identity/authz.ts';
import { actorOf, mustGet, userOf, type Services } from '../shared.ts';

interface BusinessRow {
  id: string;
  organization_id: string;
}

interface WarehouseRow {
  id: string;
  organization_id: string;
}

interface ChannelRow {
  id: string;
  business_id: string;
  code: string;
}

const CHANNEL_COLUMNS = `c.id, c.business_id, c.code, c.name, c.kind, c.base_url, c.status, c.default_warehouse_id,
  c.outbound_url, c.last_event_at, c.secret_rotated_at, c.created_at, c.updated_at,
  (c.webhook_secret_enc IS NOT NULL) AS has_secret, b.name AS business_name`;

export function newWebhookSecret(): string {
  return `whsec_${randomToken(32)}`;
}

export function registerOrgRoutes(r: Router, s: Services): void {
  const { db, authz } = s;

  // ---- Organizations -------------------------------------------------------------------------------
  r.get('/api/v1/organizations', (ctx) => {
    const user = userOf(ctx);
    if (user.isSuperAdmin) return { items: db.all('SELECT * FROM organizations ORDER BY name') };
    const scope = authz.scope(user, 'org.read');
    const ids = new Set(scope.organizationIds);
    for (const id of scope.businessIds) {
      const org = db.get<{ o: string }>('SELECT organization_id o FROM businesses WHERE id = ?', id);
      if (org) ids.add(org.o);
    }
    for (const id of scope.warehouseIds) {
      const org = db.get<{ o: string }>('SELECT organization_id o FROM warehouses WHERE id = ?', id);
      if (org) ids.add(org.o);
    }
    const list = [...ids];
    if (!list.length) return { items: [] };
    return {
      items: db.all(
        `SELECT * FROM organizations WHERE id IN (${list.map(() => '?').join(',')}) ORDER BY name`,
        ...list,
      ),
    };
  });

  r.post('/api/v1/organizations', (ctx) => {
    const user = userOf(ctx);
    if (!user.isSuperAdmin) throw forbidden('Only a super administrator can create organizations');
    const input = parse(v.object({ code: v.code(), name: v.string({ max: 200 }) }), ctx.body);
    if (db.get('SELECT 1 FROM organizations WHERE code = ?', input.code)) {
      throw conflict('duplicate_code', 'An organization with this code already exists');
    }
    const id = newId();
    const now = nowIso();
    db.tx(() => {
      db.run(
        'INSERT INTO organizations (id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        id,
        input.code,
        input.name,
        now,
        now,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'organization.created',
        organizationId: id,
        entityType: 'organization',
        entityId: id,
        details: input,
      });
    });
    ctx.status = 201;
    return db.get('SELECT * FROM organizations WHERE id = ?', id);
  });

  // ---- Businesses ----------------------------------------------------------------------------------
  r.get('/api/v1/businesses', (ctx) => {
    const scope = authz.scope(userOf(ctx), 'org.read');
    const filter = scopeClause(scope, 'b.id', null);
    const items = db.all<Record<string, unknown> & { id: string }>(
      `SELECT b.*, o.name AS organization_name FROM businesses b JOIN organizations o ON o.id = b.organization_id
        WHERE ${filter.sql} ORDER BY b.name`,
      ...filter.params,
    );
    for (const item of items) {
      item.warehouses = db.all(
        `SELECT w.id, w.code, w.name, bw.is_default FROM business_warehouses bw JOIN warehouses w ON w.id = bw.warehouse_id
          WHERE bw.business_id = ? ORDER BY w.name`,
        item.id,
      );
    }
    return { items };
  });

  r.post('/api/v1/businesses', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        organizationId: v.string(),
        code: v.code(),
        name: v.string({ max: 200 }),
        legalName: v.optional(v.string({ max: 300 })),
        gstin: v.optional(v.string({ min: 15, max: 15, pattern: /^[0-9A-Z]{15}$/ })),
        inventoryPolicy: v.optional(v.oneOf(['separate', 'shared'] as const)),
        adjustmentApprovalThreshold: v.optional(v.int({ min: 0, max: 1_000_000 })),
      }),
      ctx.body,
    );
    mustGet(db, 'Organization', 'SELECT id FROM organizations WHERE id = ?', input.organizationId);
    authz.require(user, actorOf(ctx), 'org.manage', { organizationId: input.organizationId });
    if (
      db.get(
        'SELECT 1 FROM businesses WHERE organization_id = ? AND code = ?',
        input.organizationId,
        input.code,
      )
    ) {
      throw conflict('duplicate_code', 'A business with this code already exists in the organization');
    }
    const id = newId();
    const now = nowIso();
    db.tx(() => {
      db.run(
        `INSERT INTO businesses (id, organization_id, code, name, legal_name, gstin, inventory_policy,
           adjustment_approval_threshold, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.organizationId,
        input.code,
        input.name,
        input.legalName,
        input.gstin,
        input.inventoryPolicy ?? 'separate',
        input.adjustmentApprovalThreshold ?? 10,
        now,
        now,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'business.created',
        organizationId: input.organizationId,
        businessId: id,
        entityType: 'business',
        entityId: id,
        details: input,
      });
    });
    ctx.status = 201;
    return db.get('SELECT * FROM businesses WHERE id = ?', id);
  });

  r.patch('/api/v1/businesses/:id', (ctx) => {
    const user = userOf(ctx);
    const business = mustGet<BusinessRow>(
      db,
      'Business',
      'SELECT id, organization_id FROM businesses WHERE id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'org.manage', { businessId: business.id });
    const input = parse(
      v.object({
        name: v.optional(v.string({ max: 200 })),
        legalName: v.optional(v.string({ max: 300 })),
        gstin: v.optional(v.string({ min: 15, max: 15, pattern: /^[0-9A-Z]{15}$/ })),
        status: v.optional(v.oneOf(['active', 'suspended'] as const)),
        inventoryPolicy: v.optional(v.oneOf(['separate', 'shared'] as const)),
        adjustmentApprovalThreshold: v.optional(v.int({ min: 0, max: 1_000_000 })),
      }),
      ctx.body,
    );
    db.tx(() => {
      db.run(
        `UPDATE businesses SET name = COALESCE(?, name), legal_name = COALESCE(?, legal_name), gstin = COALESCE(?, gstin),
           status = COALESCE(?, status), inventory_policy = COALESCE(?, inventory_policy),
           adjustment_approval_threshold = COALESCE(?, adjustment_approval_threshold), updated_at = ? WHERE id = ?`,
        input.name,
        input.legalName,
        input.gstin,
        input.status,
        input.inventoryPolicy,
        input.adjustmentApprovalThreshold,
        nowIso(),
        business.id,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'business.updated',
        organizationId: business.organization_id,
        businessId: business.id,
        entityType: 'business',
        entityId: business.id,
        details: input,
      });
    });
    return db.get('SELECT * FROM businesses WHERE id = ?', business.id);
  });

  // ---- Warehouses ----------------------------------------------------------------------------------
  r.get('/api/v1/warehouses', (ctx) => {
    const scope = authz.scope(userOf(ctx), 'org.read');
    const filter = scopeClause(scope, 'bw.business_id', 'w.id');
    const items = db.all<Record<string, unknown> & { id: string }>(
      `SELECT DISTINCT w.* FROM warehouses w LEFT JOIN business_warehouses bw ON bw.warehouse_id = w.id
        WHERE ${filter.sql} ORDER BY w.name`,
      ...filter.params,
    );
    for (const item of items) {
      item.businesses = db.all(
        `SELECT b.id, b.code, b.name FROM business_warehouses bw JOIN businesses b ON b.id = bw.business_id
          WHERE bw.warehouse_id = ? ORDER BY b.name`,
        item.id,
      );
    }
    return { items };
  });

  r.post('/api/v1/warehouses', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        organizationId: v.string(),
        code: v.code(),
        name: v.string({ max: 200 }),
        city: v.optional(v.string({ max: 100 })),
        state: v.optional(v.string({ max: 100 })),
        capacityUnits: v.optional(v.int({ min: 0 })),
        businessIds: v.optional(v.array(v.string(), { max: 100 })),
      }),
      ctx.body,
    );
    mustGet(db, 'Organization', 'SELECT id FROM organizations WHERE id = ?', input.organizationId);
    authz.require(user, actorOf(ctx), 'org.manage', { organizationId: input.organizationId });
    if (
      db.get(
        'SELECT 1 FROM warehouses WHERE organization_id = ? AND code = ?',
        input.organizationId,
        input.code,
      )
    ) {
      throw conflict('duplicate_code', 'A warehouse with this code already exists in the organization');
    }
    const id = newId();
    const now = nowIso();
    db.tx(() => {
      db.run(
        `INSERT INTO warehouses (id, organization_id, code, name, city, state, capacity_units, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.organizationId,
        input.code,
        input.name,
        input.city,
        input.state,
        input.capacityUnits,
        now,
        now,
      );
      for (const businessId of input.businessIds ?? []) {
        const business = mustGet<BusinessRow>(
          db,
          'Business',
          'SELECT id, organization_id FROM businesses WHERE id = ?',
          businessId,
        );
        if (business.organization_id !== input.organizationId)
          throw badRequest('Business belongs to another organization');
        db.run(
          'INSERT INTO business_warehouses (business_id, warehouse_id, created_at) VALUES (?, ?, ?)',
          businessId,
          id,
          now,
        );
      }
      writeAudit(db, actorOf(ctx), {
        action: 'warehouse.created',
        organizationId: input.organizationId,
        warehouseId: id,
        entityType: 'warehouse',
        entityId: id,
        details: input,
      });
    });
    ctx.status = 201;
    return db.get('SELECT * FROM warehouses WHERE id = ?', id);
  });

  r.post('/api/v1/warehouses/:id/businesses', (ctx) => {
    const user = userOf(ctx);
    const warehouse = mustGet<WarehouseRow>(
      db,
      'Warehouse',
      'SELECT id, organization_id FROM warehouses WHERE id = ?',
      ctx.params.id!,
    );
    const input = parse(v.object({ businessId: v.string(), isDefault: v.optional(v.bool()) }), ctx.body);
    const business = mustGet<BusinessRow>(
      db,
      'Business',
      'SELECT id, organization_id FROM businesses WHERE id = ?',
      input.businessId,
    );
    if (business.organization_id !== warehouse.organization_id)
      throw badRequest('Business belongs to another organization');
    authz.require(user, actorOf(ctx), 'org.manage', { organizationId: warehouse.organization_id });
    db.tx(() => {
      if (input.isDefault)
        db.run('UPDATE business_warehouses SET is_default = 0 WHERE business_id = ?', business.id);
      db.run(
        `INSERT INTO business_warehouses (business_id, warehouse_id, is_default, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (business_id, warehouse_id) DO UPDATE SET is_default = excluded.is_default`,
        business.id,
        warehouse.id,
        input.isDefault ? 1 : 0,
        nowIso(),
      );
      writeAudit(db, actorOf(ctx), {
        action: 'warehouse.business_linked',
        organizationId: warehouse.organization_id,
        businessId: business.id,
        warehouseId: warehouse.id,
        entityType: 'warehouse',
        entityId: warehouse.id,
      });
    });
    return { ok: true };
  });

  r.get('/api/v1/warehouses/:id/locations', (ctx) => {
    const user = userOf(ctx);
    const warehouse = mustGet<WarehouseRow>(
      db,
      'Warehouse',
      'SELECT id, organization_id FROM warehouses WHERE id = ?',
      ctx.params.id!,
    );
    const linkedBusinesses = db.all<{ business_id: string }>(
      'SELECT business_id FROM business_warehouses WHERE warehouse_id = ?',
      warehouse.id,
    );
    const allowed =
      authz.can(user, 'org.read', { warehouseId: warehouse.id }) ||
      linkedBusinesses.some((link) => authz.can(user, 'org.read', { businessId: link.business_id }));
    if (!allowed) authz.require(user, actorOf(ctx), 'org.read', { warehouseId: warehouse.id });
    return {
      items: db.all('SELECT * FROM warehouse_locations WHERE warehouse_id = ? ORDER BY code', warehouse.id),
    };
  });

  r.post('/api/v1/warehouses/:id/locations', (ctx) => {
    const user = userOf(ctx);
    const warehouse = mustGet<WarehouseRow>(
      db,
      'Warehouse',
      'SELECT id, organization_id FROM warehouses WHERE id = ?',
      ctx.params.id!,
    );
    if (!authz.can(user, 'warehouse.manage', { warehouseId: warehouse.id })) {
      authz.require(user, actorOf(ctx), 'org.manage', { organizationId: warehouse.organization_id });
    }
    const input = parse(
      v.object({
        kind: v.oneOf(['zone', 'rack', 'shelf', 'bin'] as const),
        code: v.code(),
        name: v.optional(v.string({ max: 100 })),
        parentId: v.optional(v.string()),
      }),
      ctx.body,
    );
    const order = ['zone', 'rack', 'shelf', 'bin'];
    if (input.parentId) {
      const parent = mustGet<{ kind: string; warehouse_id: string }>(
        db,
        'Parent location',
        'SELECT kind, warehouse_id FROM warehouse_locations WHERE id = ?',
        input.parentId,
      );
      if (parent.warehouse_id !== warehouse.id) throw badRequest('Parent location is in another warehouse');
      if (order.indexOf(parent.kind) !== order.indexOf(input.kind) - 1) {
        throw badRequest(`A ${input.kind} must sit inside a ${order[order.indexOf(input.kind) - 1]}`);
      }
    } else if (input.kind !== 'zone') {
      throw badRequest('Only zones can be created without a parent');
    }
    if (
      db.get(
        'SELECT 1 FROM warehouse_locations WHERE warehouse_id = ? AND code = ?',
        warehouse.id,
        input.code,
      )
    ) {
      throw conflict('duplicate_code', 'A location with this code already exists in the warehouse');
    }
    const id = newId();
    db.run(
      'INSERT INTO warehouse_locations (id, warehouse_id, parent_id, kind, code, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      warehouse.id,
      input.parentId,
      input.kind,
      input.code,
      input.name,
      nowIso(),
    );
    ctx.status = 201;
    return db.get('SELECT * FROM warehouse_locations WHERE id = ?', id);
  });

  // ---- Sales channels ------------------------------------------------------------------------------
  r.get('/api/v1/channels', (ctx) => {
    const scope = authz.scope(userOf(ctx), 'integrations.read');
    const filter = scopeClause(scope, 'c.business_id', null);
    return {
      items: db.all(
        `SELECT ${CHANNEL_COLUMNS} FROM sales_channels c JOIN businesses b ON b.id = c.business_id WHERE ${filter.sql} ORDER BY c.name`,
        ...filter.params,
      ),
    };
  });

  r.post('/api/v1/channels', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        businessId: v.string(),
        code: v.code(),
        name: v.string({ max: 200 }),
        kind: v.oneOf(['website', 'marketplace', 'manual', 'api'] as const),
        baseUrl: v.optional(v.string({ max: 300, pattern: /^https?:\/\// })),
        outboundUrl: v.optional(v.string({ max: 500, pattern: /^https:\/\// })),
        defaultWarehouseId: v.optional(v.string()),
      }),
      ctx.body,
    );
    mustGet(db, 'Business', 'SELECT id FROM businesses WHERE id = ?', input.businessId);
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: input.businessId });
    if (db.get('SELECT 1 FROM sales_channels WHERE code = ?', input.code)) {
      throw conflict('duplicate_code', 'A channel with this code already exists');
    }
    if (input.defaultWarehouseId) assertWarehouseLinked(s, input.businessId, input.defaultWarehouseId);
    const id = newId();
    const now = nowIso();
    const secret = input.kind === 'manual' ? null : newWebhookSecret();
    db.tx(() => {
      db.run(
        `INSERT INTO sales_channels (id, business_id, code, name, kind, base_url, outbound_url, default_warehouse_id,
           webhook_secret_enc, secret_rotated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.businessId,
        input.code,
        input.name,
        input.kind,
        input.baseUrl,
        input.outboundUrl,
        input.defaultWarehouseId,
        secret ? s.secrets.encrypt(secret) : null,
        secret ? now : null,
        now,
        now,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'channel.created',
        businessId: input.businessId,
        entityType: 'channel',
        entityId: id,
        details: { ...input },
      });
    });
    ctx.status = 201;
    return {
      channel: db.get(
        `SELECT ${CHANNEL_COLUMNS} FROM sales_channels c JOIN businesses b ON b.id = c.business_id WHERE c.id = ?`,
        id,
      ),
      webhookSecret: secret,
      notice: secret ? 'Store this secret in the website now. UEOP will not show it again.' : undefined,
    };
  });

  r.patch('/api/v1/channels/:id', (ctx) => {
    const user = userOf(ctx);
    const channel = mustGet<ChannelRow>(
      db,
      'Channel',
      'SELECT id, business_id, code FROM sales_channels WHERE id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: channel.business_id });
    const input = parse(
      v.object({
        name: v.optional(v.string({ max: 200 })),
        status: v.optional(v.oneOf(['active', 'paused', 'disconnected'] as const)),
        baseUrl: v.optional(v.string({ max: 300, pattern: /^https?:\/\// })),
        outboundUrl: v.optional(v.string({ max: 500, pattern: /^https:\/\// })),
        clearOutboundUrl: v.optional(v.bool()),
        defaultWarehouseId: v.optional(v.string()),
      }),
      ctx.body,
    );
    if (input.defaultWarehouseId) assertWarehouseLinked(s, channel.business_id, input.defaultWarehouseId);
    db.tx(() => {
      db.run(
        `UPDATE sales_channels SET name = COALESCE(?, name), status = COALESCE(?, status), base_url = COALESCE(?, base_url),
           outbound_url = CASE WHEN ? THEN NULL ELSE COALESCE(?, outbound_url) END,
           default_warehouse_id = COALESCE(?, default_warehouse_id), updated_at = ? WHERE id = ?`,
        input.name,
        input.status,
        input.baseUrl,
        input.clearOutboundUrl ? 1 : 0,
        input.outboundUrl,
        input.defaultWarehouseId,
        nowIso(),
        channel.id,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'channel.updated',
        businessId: channel.business_id,
        entityType: 'channel',
        entityId: channel.id,
        details: input,
      });
    });
    return db.get(
      `SELECT ${CHANNEL_COLUMNS} FROM sales_channels c JOIN businesses b ON b.id = c.business_id WHERE c.id = ?`,
      channel.id,
    );
  });

  r.post('/api/v1/channels/:id/rotate-secret', (ctx) => {
    const user = userOf(ctx);
    const channel = mustGet<ChannelRow>(
      db,
      'Channel',
      'SELECT id, business_id, code FROM sales_channels WHERE id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: channel.business_id });
    const secret = newWebhookSecret();
    const now = nowIso();
    db.tx(() => {
      db.run(
        'UPDATE sales_channels SET webhook_secret_enc = ?, secret_rotated_at = ?, updated_at = ? WHERE id = ?',
        s.secrets.encrypt(secret),
        now,
        now,
        channel.id,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'channel.secret_rotated',
        businessId: channel.business_id,
        entityType: 'channel',
        entityId: channel.id,
      });
    });
    return {
      webhookSecret: secret,
      notice: 'Update the website with this secret now. The old secret no longer works.',
    };
  });
}

export function assertWarehouseLinked(s: Services, businessId: string, warehouseId: string): void {
  if (
    !s.db.get(
      'SELECT 1 FROM business_warehouses WHERE business_id = ? AND warehouse_id = ?',
      businessId,
      warehouseId,
    )
  ) {
    throw badRequest('That warehouse is not linked to the business');
  }
}
