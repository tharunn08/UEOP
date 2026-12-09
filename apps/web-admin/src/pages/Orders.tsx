import { useState } from 'react';
import { get, post, qs } from '../api.ts';
import { humanize, money, n, when } from '../format.ts';
import {
  Badge,
  Button,
  Confirm,
  Drawer,
  Empty,
  ErrorNote,
  FormDialog,
  KeyValues,
  Loading,
  PageHeader,
  Search,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

const STATUSES = [
  'received',
  'awaiting_stock',
  'partially_reserved',
  'reserved',
  'allocated',
  'picking',
  'packed',
  'partially_dispatched',
  'dispatched',
  'delivered',
  'completed',
  'cancelled',
  'on_hold',
].map((s) => ({ value: s, label: humanize(s) }));
const PAYMENTS = ['pending', 'authorized', 'paid', 'cod', 'failed', 'refunded'].map((s) => ({
  value: s,
  label: s === 'cod' ? 'Cash on delivery' : humanize(s),
}));

export function OrdersPage() {
  const app = useApp();
  const [status, setStatus] = useState('');
  const [payment, setPayment] = useState('');
  const [q, setQ] = useState('');
  const [openOnly, setOpenOnly] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const orders = useLoad(
    () =>
      get(
        `/api/v1/orders${qs({ businessId: app.scope, status, paymentStatus: payment, q, open: openOnly, limit: 200 })}`,
      ),
    [app.scope, status, payment, q, openOnly],
  );
  return (
    <>
      <PageHeader
        title="Orders"
        description="Orders arrive automatically from connected websites. Fulfilment and payment are tracked separately."
        actions={
          app.can('orders.manage') ? (
            <Button kind="primary" onClick={() => setCreating(true)}>
              Create order
            </Button>
          ) : null
        }
      />
      <div className="filters">
        <Select
          label="Fulfilment"
          value={status}
          onChange={setStatus}
          includeAll="Any status"
          options={STATUSES}
        />
        <Select
          label="Payment"
          value={payment}
          onChange={setPayment}
          includeAll="Any payment"
          options={PAYMENTS}
        />
        <Search value={q} onChange={setQ} placeholder="Order number or customer" />
        <label className="filter filter-check">
          <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />
          <span>Open orders only</span>
        </label>
      </div>
      <ErrorNote error={orders.error} />
      {orders.loading && !orders.data ? (
        <Loading />
      ) : (
        <Section title={`${n(orders.data?.total ?? 0)} orders`} flush>
          <Table
            rows={orders.data?.items ?? []}
            onRowClick={(r) => setSelected(r.id)}
            empty={
              <Empty
                title="No orders match these filters"
                hint="Website orders appear here as soon as the worker processes them."
              />
            }
            columns={[
              { key: 'order_no', label: 'Order' },
              { key: 'external_order_id', label: 'Website ref' },
              { key: 'business_name', label: 'Business' },
              {
                key: 'customer_name',
                label: 'Customer',
                render: (r) =>
                  r.customer_name
                    ? `${r.customer_name}${r.customer_city ? `, ${r.customer_city}` : ''}`
                    : '–',
              },
              { key: 'placed_at', label: 'Placed', render: (r) => when(r.placed_at) },
              { key: 'units', label: 'Units', align: 'right', render: (r) => n(r.units) },
              { key: 'total_minor', label: 'Total', align: 'right', render: (r) => money(r.total_minor) },
              {
                key: 'fulfilment_status',
                label: 'Fulfilment',
                render: (r) => <Badge value={r.fulfilment_status} />,
              },
              {
                key: 'payment_status',
                label: 'Payment',
                render: (r) => (
                  <Badge value={r.payment_status} label={r.payment_status === 'cod' ? 'COD' : undefined} />
                ),
              },
            ]}
          />
        </Section>
      )}
      {selected ? (
        <OrderDrawer id={selected} onClose={() => setSelected(null)} onChanged={orders.reload} />
      ) : null}
      {creating ? (
        <CreateOrder
          onClose={() => setCreating(false)}
          onCreated={(id) => {
            setCreating(false);
            orders.reload();
            setSelected(id);
          }}
        />
      ) : null}
    </>
  );
}

function CreateOrder({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const app = useApp();
  const channels = useLoad(() => get('/api/v1/channels'), []);
  const skus = useLoad(() => get('/api/v1/skus'), []);
  if (!channels.data || !skus.data) return null;
  const channelOptions = channels.data.items
    .filter((c: any) => !app.scope || c.business_id === app.scope)
    .map((c: any) => ({ value: c.id, label: `${c.name} (${c.business_name})` }));
  return (
    <FormDialog
      title="Create order"
      description="For phone, marketplace or test orders. Website orders do not need manual entry."
      fields={[
        {
          name: 'channelId',
          label: 'Sales channel',
          type: 'select',
          required: true,
          options: channelOptions,
        },
        {
          name: 'skuId',
          label: 'SKU',
          type: 'select',
          required: true,
          options: skus.data.items.map((s: any) => ({
            value: s.id,
            label: `${s.sku_code} – ${s.product_name}`,
          })),
        },
        { name: 'quantity', label: 'Quantity', type: 'number', required: true, min: 1 },
        { name: 'unitPrice', label: 'Unit price (₹)', type: 'number', min: 0 },
        {
          name: 'paymentStatus',
          label: 'Payment',
          type: 'select',
          required: true,
          options: PAYMENTS.slice(0, 4),
        },
        { name: 'customerName', label: 'Customer name' },
        { name: 'customerCity', label: 'City' },
      ]}
      submitLabel="Create order"
      onClose={onClose}
      onSubmit={async (v) => {
        const r = await post('/api/v1/orders', {
          channelId: v.channelId,
          paymentStatus: v.paymentStatus,
          customer:
            v.customerName || v.customerCity ? { name: v.customerName, city: v.customerCity } : undefined,
          lines: [
            {
              skuId: v.skuId,
              quantity: v.quantity,
              unitPriceMinor: v.unitPrice === undefined ? undefined : Math.round(v.unitPrice * 100),
            },
          ],
        });
        app.toast(`Order ${r.order.order_no} created: ${humanize(r.order.fulfilment_status).toLowerCase()}`);
        onCreated(r.orderId);
      }}
    />
  );
}

const NEXT: Record<string, Array<{ action: string; label: string }>> = {
  reserved: [{ action: 'allocate', label: 'Allocate to warehouse' }],
  partially_reserved: [{ action: 'allocate', label: 'Allocate what is reserved' }],
  partially_dispatched: [{ action: 'allocate', label: 'Allocate the rest' }],
  allocated: [{ action: 'pick', label: 'Start picking' }],
  picking: [{ action: 'pack', label: 'Mark packed' }],
  packed: [{ action: 'dispatch', label: 'Dispatch' }],
  dispatched: [{ action: 'deliver', label: 'Mark delivered' }],
  delivered: [{ action: 'complete', label: 'Complete' }],
  on_hold: [{ action: 'resume', label: 'Resume' }],
  awaiting_stock: [{ action: 'retry-reservation', label: 'Check stock again' }],
};

function OrderDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const app = useApp();
  const detail = useLoad(() => get(`/api/v1/orders/${id}`), [id]);
  const [dialog, setDialog] = useState<'cancel' | 'payment' | 'dispatch' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const order = detail.data?.order;
  const run = async (action: string, body: unknown = {}) => {
    setError(null);
    try {
      await post(`/api/v1/orders/${id}/${action}`, body);
      app.toast(`${humanize(action)} done`);
      detail.reload();
      onChanged();
    } catch (err) {
      setError(err);
    }
  };
  const fulfilment = app.can('orders.fulfil');
  const manage = app.can('orders.manage');
  return (
    <Drawer
      title={order ? order.order_no : 'Order'}
      subtitle={
        order ? (
          <>
            <Badge value={order.fulfilment_status} />{' '}
            <Badge value={order.payment_status} label={order.payment_status === 'cod' ? 'COD' : undefined} />
            {order.hold_reason ? (
              <span className="muted"> Held: {humanize(order.hold_reason).toLowerCase()}</span>
            ) : null}
          </>
        ) : null
      }
      onClose={onClose}
      actions={
        order && !order.is_historical ? (
          <>
            {(NEXT[order.fulfilment_status] ?? []).map((step) =>
              (
                step.action === 'complete' || step.action === 'resume' || step.action === 'retry-reservation'
                  ? manage
                  : fulfilment
              ) ? (
                <Button
                  key={step.action}
                  kind="primary"
                  onClick={() => (step.action === 'dispatch' ? setDialog('dispatch') : void run(step.action))}
                >
                  {step.label}
                </Button>
              ) : null,
            )}
            {manage ? <Button onClick={() => setDialog('payment')}>Update payment</Button> : null}
            {manage &&
            !['dispatched', 'delivered', 'completed', 'cancelled'].includes(order.fulfilment_status) ? (
              <Button kind="danger" onClick={() => setDialog('cancel')}>
                Cancel order
              </Button>
            ) : null}
          </>
        ) : null
      }
    >
      {detail.loading && !detail.data ? <Loading /> : null}
      <ErrorNote error={detail.error ?? error} />
      {order ? (
        <>
          {order.is_historical ? (
            <p className="note note-info">Imported from history. It never reserves or deducts stock.</p>
          ) : null}
          <KeyValues
            items={[
              ['Business', order.business_name],
              ['Channel', `${order.channel_name} (${order.channel_code})`],
              ['Website ref', order.external_order_id],
              ['Placed', when(order.placed_at)],
              ['Total', money(order.total_minor)],
              [
                'Customer',
                detail.data.customer
                  ? [detail.data.customer.name, detail.data.customer.city].filter(Boolean).join(', ')
                  : '–',
              ],
            ]}
          />
          <h3>Lines</h3>
          <Table
            rows={detail.data.lines}
            columns={[
              { key: 'sku_code', label: 'SKU' },
              { key: 'product_name', label: 'Product' },
              { key: 'owner_name', label: 'Stock owner' },
              { key: 'qty_ordered', label: 'Ordered', align: 'right' },
              { key: 'qty_reserved', label: 'Reserved', align: 'right' },
              { key: 'qty_allocated', label: 'Allocated', align: 'right' },
              { key: 'qty_dispatched', label: 'Dispatched', align: 'right' },
              { key: 'qty_cancelled', label: 'Cancelled', align: 'right' },
            ]}
          />
          <h3>Stock reservations</h3>
          <Table
            rows={detail.data.reservations}
            empty={<p className="muted">No stock is held for this order.</p>}
            columns={[
              { key: 'sku_code', label: 'SKU' },
              { key: 'warehouse_code', label: 'Warehouse' },
              { key: 'quantity', label: 'Qty', align: 'right' },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
              {
                key: 'expires_at',
                label: 'Expires',
                render: (r) => (r.status === 'active' ? when(r.expires_at) : '–'),
              },
            ]}
          />
          <h3>History</h3>
          <ol className="timeline">
            {detail.data.events.map((e: any) => (
              <li key={e.id}>
                <span className="timeline-when">{when(e.created_at)}</span>
                <span>
                  {humanize(e.type)}
                  {e.from_status && e.to_status && e.from_status !== e.to_status
                    ? `: ${humanize(e.from_status).toLowerCase()} to ${humanize(e.to_status).toLowerCase()}`
                    : ''}
                </span>
                <span className="muted">{e.actor_type === 'user' ? 'by a user' : `by ${e.actor_type}`}</span>
              </li>
            ))}
          </ol>
        </>
      ) : null}
      {dialog === 'cancel' ? (
        <Confirm
          title="Cancel this order?"
          message="Reserved and allocated stock goes back to available."
          confirmLabel="Cancel order"
          reason="Reason"
          onClose={() => setDialog(null)}
          onConfirm={async (reason) => {
            await run('cancel', { reason });
            setDialog(null);
          }}
        />
      ) : null}
      {dialog === 'payment' ? (
        <FormDialog
          title="Update payment"
          description="A failed payment releases the order’s stock. A confirmed payment resumes an order on hold."
          fields={[
            { name: 'status', label: 'Payment status', type: 'select', required: true, options: PAYMENTS },
          ]}
          initial={{ status: order?.payment_status }}
          submitLabel="Update payment"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post(`/api/v1/orders/${id}/payment`, { status: v.status });
            setDialog(null);
            app.toast('Payment updated');
            detail.reload();
            onChanged();
          }}
        />
      ) : null}
      {dialog === 'dispatch' ? (
        <FormDialog
          title="Dispatch order"
          fields={[
            { name: 'carrier', label: 'Carrier' },
            { name: 'trackingNo', label: 'Tracking number' },
          ]}
          submitLabel="Dispatch"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post(`/api/v1/orders/${id}/dispatch`, { carrier: v.carrier, trackingNo: v.trackingNo });
            setDialog(null);
            app.toast('Dispatched');
            detail.reload();
            onChanged();
          }}
        />
      ) : null}
    </Drawer>
  );
}
