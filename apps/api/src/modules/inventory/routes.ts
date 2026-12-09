import type { Param } from '../../platform/db.ts';
import { badRequest, conflict, forbidden } from '../../platform/errors.ts';
import type { Router } from '../../platform/http.ts';
import { parse, v } from '../../platform/validate.ts';
import { scopeClause } from '../identity/authz.ts';
import { actorOf, mustGet, paging, userOf, type Services } from '../shared.ts';
import { STOCK_STATUSES } from './inventory.ts';

const BALANCE_SELECT = `SELECT bal.id, bal.owner_business_id, ob.name AS owner_name, bal.sku_id, k.sku_code, k.variant_name,
  p.name AS product_name, k.uom, k.reorder_point, k.unit_cost_minor, bal.warehouse_id, w.code AS warehouse_code,
  w.name AS warehouse_name, bal.stock_status, bal.on_hand, bal.reserved, bal.allocated,
  (bal.on_hand - bal.reserved - bal.allocated) AS available, bal.updated_at
  FROM inventory_balances bal JOIN skus k ON k.id = bal.sku_id JOIN products p ON p.id = k.product_id
  JOIN businesses ob ON ob.id = bal.owner_business_id JOIN warehouses w ON w.id = bal.warehouse_id`;

export function registerInventoryRoutes(r: Router, s: Services): void {
  const { db, authz, inventory, transfers } = s;

  r.get('/api/v1/inventory/balances', (ctx) => {
    const user = userOf(ctx);
    const scope = scopeClause(
      authz.scope(user, 'inventory.read'),
      'bal.owner_business_id',
      'bal.warehouse_id',
    );
    const where: string[] = [scope.sql];
    const params: Param[] = [...scope.params];
    const businessId = ctx.query.get('businessId');
    const warehouseId = ctx.query.get('warehouseId');
    const status = ctx.query.get('status');
    const q = ctx.query.get('q')?.trim();
    if (businessId) (where.push('bal.owner_business_id = ?'), params.push(businessId));
    if (warehouseId) (where.push('bal.warehouse_id = ?'), params.push(warehouseId));
    if (status) (where.push('bal.stock_status = ?'), params.push(status));
    if (q)
      (where.push('(k.sku_code LIKE ? OR p.name LIKE ? OR k.barcode = ?)'),
        params.push(`%${q}%`, `%${q}%`, q));
    if (ctx.query.get('lowStock') === '1') {
      where.push(
        `bal.stock_status = 'sellable' AND (bal.on_hand - bal.reserved - bal.allocated) <= k.reorder_point`,
      );
    }
    if (ctx.query.get('nonZero') === '1')
      where.push('(bal.on_hand > 0 OR bal.reserved > 0 OR bal.allocated > 0)');
    const { limit, offset } = paging(ctx, 500);
    const items = db.all(
      `${BALANCE_SELECT} WHERE ${where.join(' AND ')} ORDER BY k.sku_code, w.code, bal.stock_status LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    );
    const total = db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM inventory_balances bal JOIN skus k ON k.id = bal.sku_id JOIN products p ON p.id = k.product_id
        WHERE ${where.join(' AND ')}`,
      ...params,
    )!.n;
    return { items, total, limit, offset };
  });

  r.get('/api/v1/inventory/ledger', (ctx) => {
    const user = userOf(ctx);
    const scope = scopeClause(authz.scope(user, 'inventory.read'), 'l.owner_business_id', 'l.warehouse_id');
    const where: string[] = [scope.sql];
    const params: Param[] = [...scope.params];
    for (const [key, column] of [
      ['skuId', 'l.sku_id'],
      ['businessId', 'l.owner_business_id'],
      ['warehouseId', 'l.warehouse_id'],
      ['type', 'l.movement_type'],
      ['referenceId', 'l.reference_id'],
      ['stockStatus', 'l.stock_status'],
    ] as const) {
      const value = ctx.query.get(key);
      if (value) (where.push(`${column} = ?`), params.push(value));
    }
    const { limit, offset } = paging(ctx, 500);
    return {
      items: db.all(
        `SELECT l.*, k.sku_code, w.code AS warehouse_code, b.name AS owner_name
           FROM inventory_ledger l JOIN skus k ON k.id = l.sku_id JOIN warehouses w ON w.id = l.warehouse_id
           JOIN businesses b ON b.id = l.owner_business_id
          WHERE ${where.join(' AND ')} ORDER BY l.seq DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      ),
      limit,
      offset,
    };
  });

  r.get('/api/v1/inventory/availability', (ctx) => {
    const user = userOf(ctx);
    const skuId = ctx.query.get('skuId');
    const businessId = ctx.query.get('businessId');
    if (!skuId || !businessId) throw badRequest('skuId and businessId are required');
    authz.require(user, actorOf(ctx), 'inventory.read', { businessId });
    return {
      skuId,
      businessId,
      available: inventory.available(businessId, skuId),
      byWarehouse: db.all(
        `SELECT w.id AS warehouse_id, w.code, w.name, bal.on_hand, bal.reserved, bal.allocated,
                (bal.on_hand - bal.reserved - bal.allocated) AS available
           FROM inventory_balances bal JOIN warehouses w ON w.id = bal.warehouse_id
          WHERE bal.owner_business_id = ? AND bal.sku_id = ? AND bal.stock_status = 'sellable' ORDER BY w.code`,
        businessId,
        skuId,
      ),
    };
  });

  r.post('/api/v1/inventory/receipts', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        ownerBusinessId: v.string(),
        warehouseId: v.string(),
        supplierReference: v.optional(v.string({ max: 120 })),
        notes: v.optional(v.string({ max: 500 })),
        lines: v.array(
          v.object({
            skuId: v.string(),
            quantity: v.int({ min: 1, max: 10_000_000 }),
            stockStatus: v.optional(v.oneOf(['sellable', 'quarantine', 'damaged'] as const)),
          }),
          { min: 1, max: 200 },
        ),
      }),
      ctx.body,
    );
    authz.require(user, actorOf(ctx), 'inventory.receive', {
      businessId: input.ownerBusinessId,
      warehouseId: input.warehouseId,
    });
    ctx.status = 201;
    return inventory.receive(actorOf(ctx), input);
  });

  r.post('/api/v1/inventory/adjustments', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        ownerBusinessId: v.string(),
        warehouseId: v.string(),
        skuId: v.string(),
        direction: v.oneOf(['increase', 'decrease'] as const),
        quantity: v.int({ min: 1, max: 10_000_000 }),
        stockStatus: v.optional(v.oneOf(STOCK_STATUSES)),
        reason: v.string({ min: 3, max: 500 }),
      }),
      ctx.body,
    );
    authz.require(user, actorOf(ctx), 'inventory.adjust.request', {
      businessId: input.ownerBusinessId,
      warehouseId: input.warehouseId,
    });
    const result = inventory.requestAdjustment(
      { ...actorOf(ctx), id: user.id },
      { ...input, stockStatus: input.stockStatus ?? 'sellable' },
    );
    ctx.status = result.status === 'posted' ? 201 : 202;
    return result;
  });

  r.post('/api/v1/inventory/status-moves', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        ownerBusinessId: v.string(),
        warehouseId: v.string(),
        skuId: v.string(),
        from: v.oneOf(STOCK_STATUSES),
        to: v.oneOf(STOCK_STATUSES),
        quantity: v.int({ min: 1, max: 10_000_000 }),
        reason: v.string({ min: 3, max: 500 }),
      }),
      ctx.body,
    );
    authz.require(user, actorOf(ctx), 'inventory.move_status', {
      businessId: input.ownerBusinessId,
      warehouseId: input.warehouseId,
    });
    inventory.moveStatus(actorOf(ctx), input);
    return { ok: true };
  });

  r.post('/api/v1/inventory/reconcile', (ctx) => {
    const user = userOf(ctx);
    const scope = authz.scope(user, 'inventory.reconcile');
    if (!scope.all && !scope.businessIds.length) throw forbidden();
    const result = db.tx(() => inventory.reconcile(`user:${user.id}`));
    return {
      id: result.id,
      balancesChecked: result.balancesChecked,
      mismatches: result.mismatches.length,
      details: result.mismatches.slice(0, 50),
    };
  });

  r.get('/api/v1/inventory/reconciliation-runs', (ctx) => {
    userOf(ctx);
    return {
      items: db.all(
        'SELECT id, started_at, finished_at, triggered_by, balances_checked, mismatches FROM reconciliation_runs ORDER BY started_at DESC LIMIT 20',
      ),
    };
  });

  // ---- Approvals ------------------------------------------------------------------------------------
  r.get('/api/v1/approvals', (ctx) => {
    const user = userOf(ctx);
    const scope = scopeClause(authz.scope(user, 'inventory.adjust.approve'), 'a.business_id', null);
    const status = ctx.query.get('status');
    return {
      items: db.all(
        `SELECT a.*, b.name AS business_name, ru.display_name AS requested_by_name, du.display_name AS decided_by_name
           FROM approvals a JOIN businesses b ON b.id = a.business_id JOIN users ru ON ru.id = a.requested_by
           LEFT JOIN users du ON du.id = a.decided_by
          WHERE (${scope.sql} OR a.requested_by = ?) AND (? IS NULL OR a.status = ?)
          ORDER BY a.requested_at DESC LIMIT 200`,
        ...scope.params,
        user.id,
        status,
        status,
      ),
    };
  });

  for (const decision of ['approve', 'reject'] as const) {
    r.post(`/api/v1/approvals/:id/${decision}`, (ctx) => {
      const user = userOf(ctx);
      const approval = mustGet<{ business_id: string }>(
        db,
        'Approval',
        'SELECT business_id FROM approvals WHERE id = ?',
        ctx.params.id!,
      );
      authz.require(user, actorOf(ctx), 'inventory.adjust.approve', { businessId: approval.business_id });
      const input = parse(v.object({ note: v.optional(v.string({ max: 500 })) }), ctx.body ?? {});
      const result = inventory.decideApproval(
        { ...actorOf(ctx), id: user.id },
        ctx.params.id!,
        decision,
        input.note,
      );
      if (result.status === 'failed')
        throw conflict('approval_execution_failed', result.error ?? 'Execution failed');
      return result;
    });
  }

  // ---- Transfers ------------------------------------------------------------------------------------
  r.get('/api/v1/transfers', (ctx) => {
    const user = userOf(ctx);
    const scope = authz.scope(user, 'transfers.read');
    const a = scopeClause(scope, 't.source_owner_business_id', 't.source_warehouse_id');
    const b = scopeClause(scope, 't.destination_owner_business_id', 't.destination_warehouse_id');
    const status = ctx.query.get('status');
    return {
      items: db.all(
        `SELECT t.*, sw.code AS source_warehouse_code, dw.code AS destination_warehouse_code, so.name AS source_owner_name,
                dob.name AS destination_owner_name,
                (SELECT SUM(qty_requested) FROM stock_transfer_lines WHERE transfer_id = t.id) AS qty_requested,
                (SELECT SUM(qty_dispatched - qty_received - qty_discrepancy - qty_returned) FROM stock_transfer_lines WHERE transfer_id = t.id) AS qty_in_transit
           FROM stock_transfers t JOIN warehouses sw ON sw.id = t.source_warehouse_id JOIN warehouses dw ON dw.id = t.destination_warehouse_id
           JOIN businesses so ON so.id = t.source_owner_business_id JOIN businesses dob ON dob.id = t.destination_owner_business_id
          WHERE (${a.sql} OR ${b.sql}) AND (? IS NULL OR t.status = ?) ORDER BY t.created_at DESC LIMIT 200`,
        ...a.params,
        ...b.params,
        status,
        status,
      ),
    };
  });

  r.get('/api/v1/transfers/:id', (ctx) => {
    const user = userOf(ctx);
    const { transfer, lines } = transfers.get(ctx.params.id!);
    const allowed =
      authz.can(user, 'transfers.read', {
        businessId: transfer.source_owner_business_id,
        warehouseId: transfer.source_warehouse_id,
      }) ||
      authz.can(user, 'transfers.read', {
        businessId: transfer.destination_owner_business_id,
        warehouseId: transfer.destination_warehouse_id,
      });
    if (!allowed) throw forbidden();
    return {
      transfer,
      lines: db.all(
        `SELECT l.*, k.sku_code, p.name AS product_name FROM stock_transfer_lines l JOIN skus k ON k.id = l.sku_id
           JOIN products p ON p.id = k.product_id WHERE l.transfer_id = ? ORDER BY k.sku_code`,
        transfer.id,
      ),
      movements: db.all(
        `SELECT * FROM inventory_ledger WHERE reference_type = 'transfer' AND reference_id = ? ORDER BY seq`,
        transfer.id,
      ),
      linesCount: lines.length,
    };
  });

  r.post('/api/v1/transfers', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        sourceOwnerBusinessId: v.string(),
        destinationOwnerBusinessId: v.optional(v.string()),
        sourceWarehouseId: v.string(),
        destinationWarehouseId: v.string(),
        notes: v.optional(v.string({ max: 500 })),
        lines: v.array(v.object({ skuId: v.string(), quantity: v.int({ min: 1, max: 10_000_000 }) }), {
          min: 1,
          max: 200,
        }),
      }),
      ctx.body,
    );
    const destinationOwner = input.destinationOwnerBusinessId ?? input.sourceOwnerBusinessId;
    authz.require(user, actorOf(ctx), 'transfers.manage', {
      businessId: input.sourceOwnerBusinessId,
      warehouseId: input.sourceWarehouseId,
    });
    if (destinationOwner !== input.sourceOwnerBusinessId) {
      authz.require(user, actorOf(ctx), 'transfers.manage', { businessId: destinationOwner });
    }
    const id = transfers.create(actorOf(ctx), { ...input, destinationOwnerBusinessId: destinationOwner });
    ctx.status = 201;
    return transfers.get(id);
  });

  r.post('/api/v1/transfers/:id/dispatch', (ctx) => {
    const user = userOf(ctx);
    const { transfer } = transfers.get(ctx.params.id!);
    authz.require(user, actorOf(ctx), 'transfers.manage', {
      businessId: transfer.source_owner_business_id,
      warehouseId: transfer.source_warehouse_id,
    });
    const input = parse(
      v.object({
        lines: v.optional(
          v.array(v.object({ lineId: v.string(), quantity: v.int({ min: 0 }) }), { max: 200 }),
        ),
      }),
      ctx.body ?? {},
    );
    transfers.dispatch(actorOf(ctx), transfer.id, input.lines);
    return transfers.get(transfer.id);
  });

  r.post('/api/v1/transfers/:id/receive', (ctx) => {
    const user = userOf(ctx);
    const { transfer } = transfers.get(ctx.params.id!);
    authz.require(user, actorOf(ctx), 'transfers.receive', {
      businessId: transfer.destination_owner_business_id,
      warehouseId: transfer.destination_warehouse_id,
    });
    const input = parse(
      v.object({
        lines: v.array(
          v.object({
            lineId: v.string(),
            quantity: v.int({ min: 0 }),
            discrepancy: v.optional(v.int({ min: 0 })),
            reason: v.optional(v.string({ max: 300 })),
          }),
          { min: 1, max: 200 },
        ),
      }),
      ctx.body,
    );
    const status = transfers.receive(actorOf(ctx), transfer.id, input.lines);
    return { status, ...transfers.get(transfer.id) };
  });

  r.post('/api/v1/transfers/:id/cancel', (ctx) => {
    const user = userOf(ctx);
    const { transfer } = transfers.get(ctx.params.id!);
    authz.require(user, actorOf(ctx), 'transfers.manage', {
      businessId: transfer.source_owner_business_id,
      warehouseId: transfer.source_warehouse_id,
    });
    const input = parse(v.object({ reason: v.string({ min: 3, max: 300 }) }), ctx.body);
    transfers.cancel(actorOf(ctx), transfer.id, input.reason);
    return transfers.get(transfer.id);
  });
}
