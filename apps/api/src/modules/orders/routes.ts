import type { Param } from '../../platform/db.ts';
import { forbidden } from '../../platform/errors.ts';
import type { AuthUser, Router } from '../../platform/http.ts';
import { randomToken } from '../../platform/crypto.ts';
import { parse, v } from '../../platform/validate.ts';
import { scopeClause } from '../identity/authz.ts';
import type { Permission } from '../identity/permissions.ts';
import { actorOf, mustGet, paging, userOf, type Services } from '../shared.ts';
import { FULFILMENT_STATUSES, PAYMENT_STATUSES, type OrderRow } from './orders.ts';

export function registerOrderRoutes(r: Router, s: Services): void {
  const { db, authz, orders } = s;

  /** Business-scoped users see their business's orders; warehouse-scoped users see orders they fulfil. */
  function canSeeOrder(user: AuthUser, order: OrderRow, permission: Permission): boolean {
    if (authz.can(user, permission, { businessId: order.business_id })) return true;
    const warehouses = db.all<{ warehouse_id: string }>(
      'SELECT DISTINCT warehouse_id FROM reservations WHERE order_id = ?',
      order.id,
    );
    return warehouses.some((w) => authz.can(user, permission, { warehouseId: w.warehouse_id }));
  }

  function load(
    user: AuthUser,
    id: string,
    permission: Permission,
    ctxActor: ReturnType<typeof actorOf>,
  ): OrderRow {
    const order = orders.get(id);
    if (!canSeeOrder(user, order, permission)) {
      authz.require(user, ctxActor, permission, { businessId: order.business_id });
    }
    return order;
  }

  r.get('/api/v1/orders', (ctx) => {
    const user = userOf(ctx);
    const scope = authz.scope(user, 'orders.read');
    const business = scopeClause(scope, 'o.business_id', null);
    const where: string[] = [];
    const params: Param[] = [];
    if (scope.all) where.push('1 = 1');
    else {
      const warehouseIds = scope.warehouseIds;
      const byWarehouse = warehouseIds.length
        ? ` OR EXISTS (SELECT 1 FROM reservations rv WHERE rv.order_id = o.id AND rv.warehouse_id IN (${warehouseIds.map(() => '?').join(',')}))`
        : '';
      where.push(`(${business.sql}${byWarehouse})`);
      params.push(...business.params, ...warehouseIds);
    }
    for (const [key, column] of [
      ['businessId', 'o.business_id'],
      ['channelId', 'o.channel_id'],
      ['status', 'o.fulfilment_status'],
      ['paymentStatus', 'o.payment_status'],
    ] as const) {
      const value = ctx.query.get(key);
      if (value) (where.push(`${column} = ?`), params.push(value));
    }
    const q = ctx.query.get('q')?.trim();
    if (q)
      (where.push('(o.order_no LIKE ? OR o.external_order_id LIKE ? OR cu.name LIKE ?)'),
        params.push(`%${q}%`, `%${q}%`, `%${q}%`));
    if (ctx.query.get('open') === '1')
      where.push(`o.fulfilment_status NOT IN ('delivered', 'completed', 'cancelled')`);
    const { limit, offset } = paging(ctx, 200);
    const items = db.all(
      `SELECT o.id, o.order_no, o.external_order_id, o.business_id, b.name AS business_name, o.channel_id, c.code AS channel_code,
              o.fulfilment_status, o.payment_status, o.hold_reason, o.is_historical, o.currency, o.total_minor, o.placed_at,
              o.updated_at, cu.name AS customer_name, cu.city AS customer_city,
              (SELECT SUM(qty_ordered) FROM order_lines WHERE order_id = o.id) AS units
         FROM orders o JOIN businesses b ON b.id = o.business_id JOIN sales_channels c ON c.id = o.channel_id
         LEFT JOIN customers cu ON cu.id = o.customer_id
        WHERE ${where.join(' AND ')} ORDER BY o.placed_at DESC LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    );
    const total = db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM orders o LEFT JOIN customers cu ON cu.id = o.customer_id WHERE ${where.join(' AND ')}`,
      ...params,
    )!.n;
    return { items, total, limit, offset };
  });

  r.get('/api/v1/orders/:id', (ctx) => {
    const user = userOf(ctx);
    const order = load(user, ctx.params.id!, 'orders.read', actorOf(ctx));
    return {
      order: db.get(
        `SELECT o.*, b.name AS business_name, c.code AS channel_code, c.name AS channel_name FROM orders o
           JOIN businesses b ON b.id = o.business_id JOIN sales_channels c ON c.id = o.channel_id WHERE o.id = ?`,
        order.id,
      ),
      customer:
        db.get(
          'SELECT name, email, phone, city, state, postal_code, external_ref FROM customers WHERE id = (SELECT customer_id FROM orders WHERE id = ?)',
          order.id,
        ) ?? null,
      lines: db.all(
        `SELECT l.*, k.sku_code, p.name AS product_name, ob.name AS owner_name FROM order_lines l JOIN skus k ON k.id = l.sku_id
           JOIN products p ON p.id = k.product_id JOIN businesses ob ON ob.id = l.inventory_owner_business_id
          WHERE l.order_id = ? ORDER BY l.line_no`,
        order.id,
      ),
      reservations: db.all(
        `SELECT rv.*, w.code AS warehouse_code, k.sku_code FROM reservations rv JOIN warehouses w ON w.id = rv.warehouse_id
           JOIN skus k ON k.id = rv.sku_id WHERE rv.order_id = ? ORDER BY rv.created_at`,
        order.id,
      ),
      shipments: db.all(
        'SELECT s.*, w.code AS warehouse_code FROM shipments s JOIN warehouses w ON w.id = s.warehouse_id WHERE s.order_id = ?',
        order.id,
      ),
      events: db.all('SELECT * FROM order_events WHERE order_id = ? ORDER BY seq', order.id),
    };
  });

  r.post('/api/v1/orders', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        channelId: v.string(),
        externalOrderId: v.optional(v.string({ max: 120 })),
        paymentStatus: v.optional(v.oneOf(PAYMENT_STATUSES)),
        customer: v.optional(
          v.object({
            name: v.optional(v.string({ max: 200 })),
            email: v.optional(v.email()),
            phone: v.optional(v.string({ max: 30 })),
            city: v.optional(v.string({ max: 100 })),
            state: v.optional(v.string({ max: 100 })),
            postalCode: v.optional(v.string({ max: 12 })),
          }),
        ),
        lines: v.array(
          v.object({
            skuId: v.string(),
            quantity: v.int({ min: 1, max: 100_000 }),
            unitPriceMinor: v.optional(v.int({ min: 0, max: 1_000_000_000 })),
          }),
          { min: 1, max: 200 },
        ),
      }),
      ctx.body,
    );
    const channel = mustGet<{ business_id: string }>(
      db,
      'Channel',
      'SELECT business_id FROM sales_channels WHERE id = ?',
      input.channelId,
    );
    authz.require(user, actorOf(ctx), 'orders.manage', { businessId: channel.business_id });
    const result = orders.create(actorOf(ctx), {
      channelId: input.channelId,
      externalOrderId: input.externalOrderId ?? `MAN-${randomToken(6)}`,
      paymentStatus: input.paymentStatus ?? 'pending',
      customer: input.customer,
      lines: input.lines,
    });
    ctx.status = result.created ? 201 : 200;
    return { ...result, order: orders.get(result.orderId) };
  });

  const fulfil = (
    path: string,
    run: (id: string, ctx: Parameters<Parameters<Router['post']>[1]>[0]) => void,
    permission: Permission,
  ) =>
    r.post(`/api/v1/orders/:id/${path}`, (ctx) => {
      const user = userOf(ctx);
      const order = load(user, ctx.params.id!, permission, actorOf(ctx));
      if (!canSeeOrder(user, order, permission)) throw forbidden();
      run(order.id, ctx);
      return orders.get(order.id);
    });

  fulfil('allocate', (id, ctx) => orders.allocate(id, actorOf(ctx)), 'orders.fulfil');
  fulfil('pick', (id, ctx) => orders.advance(id, 'picking', actorOf(ctx)), 'orders.fulfil');
  fulfil('pack', (id, ctx) => orders.advance(id, 'packed', actorOf(ctx)), 'orders.fulfil');
  fulfil(
    'dispatch',
    (id, ctx) => {
      const input = parse(
        v.object({
          carrier: v.optional(v.string({ max: 80 })),
          trackingNo: v.optional(v.string({ max: 80 })),
        }),
        ctx.body ?? {},
      );
      orders.dispatch(id, actorOf(ctx), input);
    },
    'orders.fulfil',
  );
  fulfil('deliver', (id, ctx) => orders.advance(id, 'delivered', actorOf(ctx)), 'orders.fulfil');
  fulfil('complete', (id, ctx) => orders.advance(id, 'completed', actorOf(ctx)), 'orders.manage');
  fulfil(
    'cancel',
    (id, ctx) => {
      const input = parse(v.object({ reason: v.string({ min: 3, max: 300 }) }), ctx.body);
      orders.cancel(id, input.reason, actorOf(ctx));
    },
    'orders.manage',
  );
  fulfil(
    'payment',
    (id, ctx) => {
      const input = parse(v.object({ status: v.oneOf(PAYMENT_STATUSES) }), ctx.body);
      orders.updatePayment(id, input.status, actorOf(ctx));
    },
    'orders.manage',
  );
  fulfil('resume', (id, ctx) => void orders.resume(id, actorOf(ctx)), 'orders.manage');
  fulfil('retry-reservation', (id, ctx) => void orders.reserve(id, actorOf(ctx)), 'orders.manage');

  r.get('/api/v1/order-statuses', () => ({ fulfilment: FULFILMENT_STATUSES, payment: PAYMENT_STATUSES }));
}
