import { get, post, qs } from '../api.ts';
import { ago, humanize, money, n, when } from '../format.ts';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  Loading,
  PageHeader,
  Section,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

interface CommandData {
  generatedAt: string;
  definitions: Record<string, string>;
  kpis: Record<string, number | null>;
  exceptions: Array<{ kind: string; severity: string; count: number; message: string; workspace: string }>;
  lowStock: Array<Record<string, any>>;
  inventoryByBusiness: Array<Record<string, any>>;
  inventoryByWarehouse: Array<Record<string, any>>;
  ordersByStatus: Array<{ status: string; count: number }>;
  ordersByDay: Array<{ day: string; orders: number; units: number }>;
  channels: Array<Record<string, any>>;
  lastReconciliation: { finished_at: string; mismatches: number; balances_checked: number } | null;
}

/**
 * The signature element: one bar that shows where every unit is. It is the inventory state model
 * (available = on hand - reserved - allocated) drawn to scale, with in-transit and not-sellable stock beside it.
 */
function StockPosition({ k, definitions }: { k: CommandData['kpis']; definitions: Record<string, string> }) {
  const segments = [
    {
      key: 'availableUnits',
      label: 'Available',
      value: Number(k.availableUnits ?? 0),
      className: 'seg-available',
    },
    {
      key: 'reservedUnits',
      label: 'Reserved',
      value: Number(k.reservedUnits ?? 0),
      className: 'seg-reserved',
    },
    {
      key: 'allocatedUnits',
      label: 'Allocated',
      value: Number(k.allocatedUnits ?? 0),
      className: 'seg-allocated',
    },
    {
      key: 'inTransitUnits',
      label: 'In transit',
      value: Number(k.inTransitUnits ?? 0),
      className: 'seg-transit',
    },
    {
      key: 'nonSellableUnits',
      label: 'Not sellable',
      value: Number(k.nonSellableUnits ?? 0),
      className: 'seg-blocked',
    },
  ];
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  return (
    <div className="position">
      <div className="position-head">
        <div>
          <p className="position-total">{n(total)}</p>
          <p className="position-caption">
            units in your warehouses or on the road between them. Sellable stock is worth{' '}
            {money(k.inventoryValueMinor)} at cost.
          </p>
        </div>
        <p className="position-formula" title={definitions.availableUnits}>
          Available = on hand − reserved − allocated
        </p>
      </div>
      <div
        className="position-bar"
        role="img"
        aria-label={segments.map((s) => `${s.label} ${s.value}`).join(', ')}
      >
        {total > 0
          ? segments.map((s) =>
              s.value > 0 ? (
                <span
                  key={s.key}
                  className={`seg ${s.className}`}
                  style={{ flexGrow: s.value }}
                  title={`${s.label}: ${n(s.value)}`}
                />
              ) : null,
            )
          : null}
      </div>
      <dl className="position-legend">
        {segments.map((s) => (
          <div key={s.key} title={definitions[s.key]}>
            <dt>
              <span className={`swatch ${s.className}`} aria-hidden="true" />
              {s.label}
            </dt>
            <dd>{n(s.value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function OrdersSpark({ days }: { days: CommandData['ordersByDay'] }) {
  const map = new Map(days.map((d) => [d.day, d.orders]));
  const series = Array.from({ length: 14 }, (_, i) => {
    const day = new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10);
    return { day, orders: map.get(day) ?? 0 };
  });
  const max = Math.max(1, ...series.map((s) => s.orders));
  return (
    <div
      className="spark"
      role="img"
      aria-label={`Orders per day for 14 days: ${series.map((s) => s.orders).join(', ')}`}
    >
      {series.map((s) => (
        <span
          key={s.day}
          className="spark-bar"
          style={{ height: `${Math.max(4, (s.orders / max) * 100)}%` }}
          title={`${s.day}: ${s.orders} orders`}
        />
      ))}
    </div>
  );
}

export function CommandCentre() {
  const app = useApp();
  const { data, error, loading, reload } = useLoad<CommandData>(
    () => get(`/api/v1/analytics/command-centre${qs({ businessId: app.scope })}`),
    [app.scope],
  );
  if (loading && !data) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;
  const k = data.kpis;
  const metrics: Array<[string, string, string]> = [
    ['openOrders', 'Open orders', n(k.openOrders)],
    ['ordersToday', 'Orders today', n(k.ordersToday)],
    [
      'fulfilmentRate30d',
      'Fulfilment, 30 days',
      k.fulfilmentRate30d === null ? '–' : `${k.fulfilmentRate30d}%`,
    ],
    ['lowStockSkus', 'Low-stock SKUs', n(k.lowStockSkus)],
    ['integrationBacklog', 'Events waiting', n(k.integrationBacklog)],
    ['pendingApprovals', 'Approvals waiting', n(k.pendingApprovals)],
  ];

  return (
    <>
      <PageHeader
        title="Command Centre"
        description={`Live position across businesses and warehouses. Updated ${when(data.generatedAt)}.`}
        actions={
          <>
            <Button onClick={reload}>Refresh</Button>
            {app.can('inventory.reconcile') ? (
              <Button
                onClick={async () => {
                  const r = await post('/api/v1/inventory/reconcile');
                  app.toast(
                    r.mismatches
                      ? `Reconciliation found ${r.mismatches} mismatch(es)`
                      : `Reconciled ${r.balancesChecked} balances: no mismatches`,
                    r.mismatches ? 'risk' : 'ok',
                  );
                  reload();
                }}
              >
                Run reconciliation
              </Button>
            ) : null}
          </>
        }
      />
      <StockPosition k={k} definitions={data.definitions} />

      <dl className="metrics">
        {metrics.map(([key, label, value]) => (
          <div key={key} title={data.definitions[key]}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      <div className="grid-2">
        <Section title="Needs attention" description="Exceptions that need a person, most serious first.">
          {data.exceptions.length ? (
            <ul className="exceptions">
              {data.exceptions.map((e) => (
                <li key={e.kind}>
                  <Badge value={e.severity} label={n(e.count)} />
                  <span>{e.message}</span>
                  <Button kind="quiet" onClick={() => app.navigate(e.workspace)}>
                    Open {humanize(e.workspace).toLowerCase()}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <Empty
              title="Nothing needs attention"
              hint="No dead letters, mismatches, stuck allocations or held orders."
            />
          )}
          <p className="footnote">
            {data.lastReconciliation
              ? `Last reconciliation ${ago(data.lastReconciliation.finished_at)}: ${n(data.lastReconciliation.balances_checked)} balances checked, ${n(data.lastReconciliation.mismatches)} mismatches.`
              : 'Reconciliation has not run yet.'}
          </p>
        </Section>
        <Section
          title="Orders"
          description="Orders per day over the last 14 days, and where open orders stand."
        >
          <OrdersSpark days={data.ordersByDay} />
          <ul className="status-list">
            {data.ordersByStatus.map((s) => (
              <li key={s.status}>
                <Badge value={s.status} />
                <span className="num">{n(s.count)}</span>
              </li>
            ))}
          </ul>
        </Section>
      </div>

      <Section
        title="Website connections"
        description="Each connected website, its event backlog and its last successful sync."
        flush
      >
        <Table
          rows={data.channels.filter((c) => c.kind !== 'manual')}
          onRowClick={() => app.navigate('integrations')}
          empty={<Empty title="No websites connected yet" hint="Connect a website in Integrations." />}
          columns={[
            { key: 'name', label: 'Website' },
            { key: 'business_name', label: 'Business' },
            { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
            { key: 'last_success_at', label: 'Last success', render: (r) => ago(r.last_success_at) },
            { key: 'received_24h', label: 'Events, 24 h', align: 'right', render: (r) => n(r.received_24h) },
            { key: 'backlog', label: 'Waiting', align: 'right', render: (r) => n(r.backlog) },
            {
              key: 'dead_letters',
              label: 'Failed',
              align: 'right',
              render: (r) => (r.dead_letters ? <Badge value="dead" label={n(r.dead_letters)} /> : '0'),
            },
            { key: 'mismatches', label: 'Stock mismatches', align: 'right', render: (r) => n(r.mismatches) },
          ]}
        />
      </Section>

      <div className="grid-2">
        <Section title="Stock by business" description="Who owns the stock, wherever it is stored." flush>
          <Table
            rows={data.inventoryByBusiness}
            columns={[
              { key: 'name', label: 'Business' },
              { key: 'on_hand', label: 'On hand', align: 'right', render: (r) => n(r.on_hand) },
              { key: 'available', label: 'Available', align: 'right', render: (r) => n(r.available) },
              {
                key: 'value_minor',
                label: 'Value at cost',
                align: 'right',
                render: (r) => money(r.value_minor),
              },
            ]}
          />
        </Section>
        <Section
          title="Stock by warehouse"
          description="Where the stock physically is, including shared warehouses."
          flush
        >
          <Table
            rows={data.inventoryByWarehouse}
            columns={[
              { key: 'name', label: 'Warehouse' },
              { key: 'on_hand', label: 'On hand', align: 'right', render: (r) => n(r.on_hand) },
              { key: 'available', label: 'Available', align: 'right', render: (r) => n(r.available) },
              {
                key: 'utilisation',
                label: 'Capacity used',
                align: 'right',
                sort: (r) => (r.capacity_units ? r.on_hand / r.capacity_units : 0),
                render: (r) =>
                  r.capacity_units ? `${Math.round((r.on_hand / r.capacity_units) * 100)}%` : '–',
              },
            ]}
          />
        </Section>
      </div>

      <Section title="Running low" description="At or below the reorder point set on the SKU." flush>
        <Table
          rows={data.lowStock}
          rowKey="sku_code"
          onRowClick={() => app.navigate('inventory')}
          empty={<Empty title="Every SKU is above its reorder point" />}
          columns={[
            { key: 'sku_code', label: 'SKU' },
            { key: 'product_name', label: 'Product' },
            { key: 'owner_name', label: 'Owner' },
            { key: 'available', label: 'Available', align: 'right', render: (r) => n(r.available) },
            {
              key: 'reorder_point',
              label: 'Reorder point',
              align: 'right',
              render: (r) => n(r.reorder_point),
            },
          ]}
        />
      </Section>
    </>
  );
}
