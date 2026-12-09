import type { Param } from '../../platform/db.ts';
import type { Router } from '../../platform/http.ts';
import { scopeClause, type DataScope } from '../identity/authz.ts';
import { userOf, type Services } from '../shared.ts';

/** Written next to every number so nobody has to guess how a metric is calculated (plan module 10). */
export const METRIC_DEFINITIONS: Record<string, string> = {
  onHandUnits: 'Units physically in warehouses in sellable status (sum of on_hand).',
  availableUnits: 'Sellable units not reserved or allocated: on_hand - reserved - allocated.',
  reservedUnits: 'Units promised to orders but not yet released to the warehouse.',
  allocatedUnits: 'Units released to a warehouse for picking, packing and dispatch.',
  nonSellableUnits: 'Units in damaged, quarantine, expired or returned status.',
  inventoryValueMinor: 'Sellable on_hand x SKU unit cost, in paise. Cost comes from the SKU master.',
  inTransitUnits: 'Units dispatched on open transfers and not yet received, returned or written off.',
  openOrders: 'Orders not delivered, completed or cancelled. Historical imports excluded.',
  fulfilmentRate30d:
    'Dispatched units / ordered units (minus cancelled) for orders placed in the last 30 days.',
  lowStockSkus: 'SKU + owner combinations whose available units are at or below the SKU reorder point.',
  stuckAllocations: 'Allocations older than 72 hours that have not been dispatched.',
  integrationBacklog: 'Website events received but not yet processed.',
  deadLetters: 'Website events that failed all retries and need a person.',
};

function sumScope(scope: DataScope, ownerCol: string, whCol: string) {
  return scopeClause(scope, ownerCol, whCol);
}

export function registerAnalyticsRoutes(r: Router, s: Services): void {
  const { db, authz, integrations } = s;

  r.get('/api/v1/analytics/command-centre', (ctx) => {
    const user = userOf(ctx);
    const scope = authz.scope(user, 'analytics.read');
    const businessId = ctx.query.get('businessId');
    const inv = sumScope(scope, 'bal.owner_business_id', 'bal.warehouse_id');
    const invWhere = `${inv.sql}${businessId ? ' AND bal.owner_business_id = ?' : ''}`;
    const invParams: Param[] = [...inv.params, ...(businessId ? [businessId] : [])];
    const ord = scopeClause(scope, 'o.business_id', null);
    const ordWhere = `${ord.sql} AND o.is_historical = 0${businessId ? ' AND o.business_id = ?' : ''}`;
    const ordParams: Param[] = [...ord.params, ...(businessId ? [businessId] : [])];
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const today = new Date().toISOString().slice(0, 10);

    const stock = db.get<Record<string, number | null>>(
      `SELECT SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand END) AS onHandUnits,
              SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand - bal.reserved - bal.allocated END) AS availableUnits,
              SUM(bal.reserved) AS reservedUnits, SUM(bal.allocated) AS allocatedUnits,
              SUM(CASE WHEN bal.stock_status <> 'sellable' THEN bal.on_hand END) AS nonSellableUnits,
              SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand * k.unit_cost_minor END) AS inventoryValueMinor
         FROM inventory_balances bal JOIN skus k ON k.id = bal.sku_id WHERE ${invWhere}`,
      ...invParams,
    )!;
    const lowStock = db.all<Record<string, unknown>>(
      `SELECT k.sku_code, p.name AS product_name, ob.name AS owner_name, k.reorder_point,
              SUM(bal.on_hand - bal.reserved - bal.allocated) AS available
         FROM inventory_balances bal JOIN skus k ON k.id = bal.sku_id JOIN products p ON p.id = k.product_id
         JOIN businesses ob ON ob.id = bal.owner_business_id
        WHERE ${invWhere} AND bal.stock_status = 'sellable'
        GROUP BY bal.owner_business_id, bal.sku_id HAVING available <= k.reorder_point ORDER BY available LIMIT 50`,
      ...invParams,
    );
    const tr = scopeClause(scope, 't.source_owner_business_id', 't.source_warehouse_id');
    const transfers = db.get<{ inTransitUnits: number | null; pendingTransfers: number }>(
      `SELECT SUM(l.qty_dispatched - l.qty_received - l.qty_discrepancy - l.qty_returned) AS inTransitUnits,
              COUNT(DISTINCT CASE WHEN t.status IN ('requested', 'dispatched', 'partially_received') THEN t.id END) AS pendingTransfers
         FROM stock_transfers t JOIN stock_transfer_lines l ON l.transfer_id = t.id
        WHERE ${tr.sql} AND t.status IN ('requested', 'dispatched', 'partially_received')`,
      ...tr.params,
    )!;
    const orders = db.get<Record<string, number | null>>(
      `SELECT COUNT(CASE WHEN o.fulfilment_status NOT IN ('delivered', 'completed', 'cancelled') THEN 1 END) AS openOrders,
              COUNT(CASE WHEN substr(o.placed_at, 1, 10) = ? THEN 1 END) AS ordersToday,
              COUNT(CASE WHEN o.placed_at >= ? THEN 1 END) AS ordersLast7d,
              COUNT(CASE WHEN o.fulfilment_status = 'on_hold' THEN 1 END) AS ordersOnHold,
              COUNT(CASE WHEN o.fulfilment_status = 'awaiting_stock' OR o.fulfilment_status = 'partially_reserved' THEN 1 END) AS backorders
         FROM orders o WHERE ${ordWhere}`,
      today,
      iso(7 * 86_400_000),
      ...ordParams,
    )!;
    const fulfilment = db.get<{ ordered: number | null; dispatched: number | null }>(
      `SELECT SUM(l.qty_ordered - l.qty_cancelled) AS ordered, SUM(l.qty_dispatched) AS dispatched
         FROM orders o JOIN order_lines l ON l.order_id = o.id WHERE ${ordWhere} AND o.placed_at >= ?`,
      ...ordParams,
      iso(30 * 86_400_000),
    )!;
    const ordersByStatus = db.all(
      `SELECT o.fulfilment_status AS status, COUNT(*) AS count FROM orders o WHERE ${ordWhere} GROUP BY o.fulfilment_status ORDER BY count DESC`,
      ...ordParams,
    );
    const ordersByDay = db.all(
      `SELECT substr(o.placed_at, 1, 10) AS day, COUNT(*) AS orders,
              SUM((SELECT SUM(qty_ordered) FROM order_lines WHERE order_id = o.id)) AS units
         FROM orders o WHERE ${ordWhere} AND o.placed_at >= ? GROUP BY day ORDER BY day`,
      ...ordParams,
      iso(14 * 86_400_000),
    );
    const byBusiness = db.all(
      `SELECT ob.id, ob.name, SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand END) AS on_hand,
              SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand - bal.reserved - bal.allocated END) AS available,
              SUM(bal.reserved + bal.allocated) AS committed,
              SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand * k.unit_cost_minor END) AS value_minor
         FROM inventory_balances bal JOIN businesses ob ON ob.id = bal.owner_business_id JOIN skus k ON k.id = bal.sku_id
        WHERE ${invWhere} GROUP BY ob.id ORDER BY ob.name`,
      ...invParams,
    );
    const byWarehouse = db.all(
      `SELECT w.id, w.code, w.name, w.capacity_units, SUM(bal.on_hand) AS on_hand,
              SUM(CASE WHEN bal.stock_status = 'sellable' THEN bal.on_hand - bal.reserved - bal.allocated END) AS available,
              SUM(CASE WHEN bal.stock_status <> 'sellable' THEN bal.on_hand END) AS non_sellable
         FROM inventory_balances bal JOIN warehouses w ON w.id = bal.warehouse_id
        WHERE ${invWhere} GROUP BY w.id ORDER BY w.code`,
      ...invParams,
    );
    const ap = scopeClause(scope, 'a.business_id', null);
    const pendingApprovals = db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM approvals a WHERE ${ap.sql} AND a.status = 'pending'`,
      ...ap.params,
    )!.n;
    const rv = scopeClause(scope, 'rv.owner_business_id', 'rv.warehouse_id');
    const stuckAllocations = db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM reservations rv WHERE ${rv.sql} AND rv.status = 'allocated' AND rv.allocated_at < ?`,
      ...rv.params,
      iso(72 * 3_600_000),
    )!.n;
    let channelIds: string[] | null = null;
    if (!scope.all) {
      channelIds = scope.businessIds.length
        ? db
            .all<{
              id: string;
            }>(
              `SELECT id FROM sales_channels WHERE business_id IN (${scope.businessIds.map(() => '?').join(',')})`,
              ...scope.businessIds,
            )
            .map((row) => row.id)
        : [];
    }
    const channels = integrations.health(channelIds) as Array<Record<string, number>>;
    const integrationBacklog = channels.reduce((sum, c) => sum + Number(c.backlog ?? 0), 0);
    const deadLetters = channels.reduce((sum, c) => sum + Number(c.dead_letters ?? 0), 0);
    const mismatches = channels.reduce((sum, c) => sum + Number(c.mismatches ?? 0), 0);
    const lastReconciliation = db.get<{ finished_at: string; mismatches: number; balances_checked: number }>(
      'SELECT finished_at, mismatches, balances_checked FROM reconciliation_runs ORDER BY finished_at DESC LIMIT 1',
    );

    const exceptions: Array<{
      kind: string;
      severity: 'high' | 'medium' | 'low';
      count: number;
      message: string;
      workspace: string;
    }> = [];
    const add = (
      kind: string,
      severity: 'high' | 'medium' | 'low',
      count: number,
      message: string,
      workspace: string,
    ) => {
      if (count > 0) exceptions.push({ kind, severity, count, message, workspace });
    };
    add(
      'dead_letters',
      'high',
      deadLetters,
      'Website events failed every retry and need review',
      'integrations',
    );
    add(
      'reconciliation',
      'high',
      lastReconciliation?.mismatches ?? 0,
      'Last stock reconciliation found mismatches',
      'inventory',
    );
    add(
      'stuck_allocations',
      'medium',
      stuckAllocations,
      'Allocations older than 72 hours are not dispatched',
      'orders',
    );
    add(
      'orders_on_hold',
      'medium',
      orders.ordersOnHold ?? 0,
      'Orders are on hold (payment or expired reservation)',
      'orders',
    );
    add(
      'channel_mismatch',
      'medium',
      mismatches,
      'Website stock differs from UEOP availability',
      'integrations',
    );
    add('low_stock', 'low', lowStock.length, 'SKUs are at or below their reorder point', 'inventory');
    add('backorders', 'low', orders.backorders ?? 0, 'Orders are waiting for stock', 'orders');
    add('approvals', 'low', pendingApprovals, 'Stock adjustments are waiting for approval', 'approvals');

    return {
      generatedAt: new Date().toISOString(),
      freshness: 'Live: computed from the database on every request.',
      definitions: METRIC_DEFINITIONS,
      kpis: {
        onHandUnits: stock.onHandUnits ?? 0,
        availableUnits: stock.availableUnits ?? 0,
        reservedUnits: stock.reservedUnits ?? 0,
        allocatedUnits: stock.allocatedUnits ?? 0,
        nonSellableUnits: stock.nonSellableUnits ?? 0,
        inventoryValueMinor: stock.inventoryValueMinor ?? 0,
        inTransitUnits: transfers.inTransitUnits ?? 0,
        pendingTransfers: transfers.pendingTransfers,
        openOrders: orders.openOrders ?? 0,
        ordersToday: orders.ordersToday ?? 0,
        ordersLast7d: orders.ordersLast7d ?? 0,
        fulfilmentRate30d: fulfilment.ordered
          ? Math.round(((fulfilment.dispatched ?? 0) / fulfilment.ordered) * 1000) / 10
          : null,
        lowStockSkus: lowStock.length,
        pendingApprovals,
        stuckAllocations,
        integrationBacklog,
        deadLetters,
        mismatches,
      },
      lastReconciliation: lastReconciliation ?? null,
      exceptions,
      lowStock: lowStock.slice(0, 10),
      inventoryByBusiness: byBusiness,
      inventoryByWarehouse: byWarehouse,
      ordersByStatus,
      ordersByDay,
      channels,
    };
  });
}
