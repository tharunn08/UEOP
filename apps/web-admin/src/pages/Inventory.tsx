import { useState } from 'react';
import { get, post, qs } from '../api.ts';
import { humanize, n, when } from '../format.ts';
import {
  Badge,
  Button,
  Drawer,
  Empty,
  ErrorNote,
  FormDialog,
  Loading,
  optionsFrom,
  PageHeader,
  Search,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

const STATUSES = ['sellable', 'quarantine', 'damaged', 'expired', 'returned'].map((s) => ({
  value: s,
  label: humanize(s),
}));

export function InventoryPage() {
  const app = useApp();
  const [warehouse, setWarehouse] = useState('');
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [lowStock, setLowStock] = useState(false);
  const [dialog, setDialog] = useState<'receive' | 'adjust' | 'move' | null>(null);
  const [ledgerFor, setLedgerFor] = useState<Record<string, any> | null>(null);
  const balances = useLoad(
    () =>
      get(
        `/api/v1/inventory/balances${qs({ businessId: app.scope, warehouseId: warehouse, status, q, lowStock, nonZero: true, limit: 500 })}`,
      ),
    [app.scope, warehouse, status, q, lowStock],
  );
  const skus = useLoad(() => get('/api/v1/skus'), []);
  const businesses = app.businesses.filter((b) => !app.scope || b.id === app.scope);
  const skuOptions = (skus.data?.items ?? []).map((s: any) => ({
    value: s.id,
    label: `${s.sku_code} – ${s.product_name}${s.variant_name ? `, ${s.variant_name}` : ''}`,
  }));
  const positionFields = [
    {
      name: 'ownerBusinessId',
      label: 'Inventory owner',
      type: 'select' as const,
      required: true,
      options: optionsFrom(businesses),
    },
    {
      name: 'warehouseId',
      label: 'Warehouse',
      type: 'select' as const,
      required: true,
      options: optionsFrom(app.warehouses),
    },
    { name: 'skuId', label: 'SKU', type: 'select' as const, required: true, options: skuOptions },
  ];
  const done = (message: string) => {
    setDialog(null);
    app.toast(message);
    balances.reload();
  };

  return (
    <>
      <PageHeader
        title="Inventory"
        description="Stock by owner, warehouse and status. Every change below is a ledger movement with before and after balances."
        actions={
          <>
            {app.can('inventory.receive') ? (
              <Button kind="primary" onClick={() => setDialog('receive')}>
                Receive stock
              </Button>
            ) : null}
            {app.can('inventory.adjust.request') ? (
              <Button onClick={() => setDialog('adjust')}>Adjust stock</Button>
            ) : null}
            {app.can('inventory.move_status') ? (
              <Button onClick={() => setDialog('move')}>Change status</Button>
            ) : null}
          </>
        }
      />
      <div className="filters">
        <Select
          label="Warehouse"
          value={warehouse}
          onChange={setWarehouse}
          includeAll="All warehouses"
          options={optionsFrom(app.warehouses)}
        />
        <Select
          label="Status"
          value={status}
          onChange={setStatus}
          includeAll="All statuses"
          options={STATUSES}
        />
        <Search value={q} onChange={setQ} placeholder="SKU, product or barcode" />
        <label className="filter filter-check">
          <input type="checkbox" checked={lowStock} onChange={(e) => setLowStock(e.target.checked)} />
          <span>Only positions at or below the reorder point</span>
        </label>
      </div>
      {balances.error ? <ErrorNote error={balances.error} /> : null}
      {balances.loading && !balances.data ? (
        <Loading />
      ) : (
        <Section
          title={`${n(balances.data?.total ?? 0)} stock positions`}
          description="Select a row to see its ledger."
          flush
        >
          <Table
            rows={balances.data?.items ?? []}
            onRowClick={setLedgerFor}
            empty={
              <Empty
                title="No stock matches these filters"
                hint="Receive stock to create the first positions."
              />
            }
            columns={[
              { key: 'sku_code', label: 'SKU' },
              {
                key: 'product_name',
                label: 'Product',
                render: (r) => `${r.product_name}${r.variant_name ? `, ${r.variant_name}` : ''}`,
              },
              { key: 'owner_name', label: 'Owner' },
              { key: 'warehouse_code', label: 'Warehouse' },
              { key: 'stock_status', label: 'Status', render: (r) => <Badge value={r.stock_status} /> },
              { key: 'on_hand', label: 'On hand', align: 'right', render: (r) => n(r.on_hand) },
              { key: 'reserved', label: 'Reserved', align: 'right', render: (r) => n(r.reserved) },
              { key: 'allocated', label: 'Allocated', align: 'right', render: (r) => n(r.allocated) },
              {
                key: 'available',
                label: 'Available',
                align: 'right',
                render: (r) => <strong>{n(r.available)}</strong>,
              },
            ]}
          />
        </Section>
      )}

      {dialog === 'receive' ? (
        <FormDialog
          title="Receive stock"
          description="Creates a goods receipt note (GRN) and a RECEIPT movement for each line."
          fields={[
            ...positionFields,
            { name: 'quantity', label: 'Quantity', type: 'number', required: true, min: 1 },
            {
              name: 'stockStatus',
              label: 'Receive into',
              type: 'select',
              required: true,
              options: STATUSES.slice(0, 3),
              help: 'Use quarantine when goods still need inspection.',
            },
            { name: 'supplierReference', label: 'Supplier reference or PO number' },
          ]}
          submitLabel="Receive stock"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const r = await post('/api/v1/inventory/receipts', {
              ownerBusinessId: v.ownerBusinessId,
              warehouseId: v.warehouseId,
              supplierReference: v.supplierReference,
              lines: [{ skuId: v.skuId, quantity: v.quantity, stockStatus: v.stockStatus }],
            });
            done(`Received on ${r.grnNo}`);
          }}
        />
      ) : null}
      {dialog === 'adjust' ? (
        <FormDialog
          title="Adjust stock"
          description="Small adjustments post immediately. Adjustments above the business threshold wait for a second person to approve."
          fields={[
            ...positionFields,
            {
              name: 'direction',
              label: 'Direction',
              type: 'select',
              required: true,
              options: [
                { value: 'decrease', label: 'Decrease' },
                { value: 'increase', label: 'Increase' },
              ],
            },
            { name: 'quantity', label: 'Quantity', type: 'number', required: true, min: 1 },
            { name: 'stockStatus', label: 'Stock status', type: 'select', required: true, options: STATUSES },
            {
              name: 'reason',
              label: 'Reason',
              required: true,
              help: 'Shown in the ledger and to the approver.',
            },
          ]}
          submitLabel="Submit adjustment"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const r = await post('/api/v1/inventory/adjustments', v);
            done(r.status === 'posted' ? 'Adjustment posted' : 'Sent for approval');
          }}
        />
      ) : null}
      {dialog === 'move' ? (
        <FormDialog
          title="Change stock status"
          description="Moves units between statuses, for example sellable to damaged, or quarantine to sellable after inspection."
          fields={[
            ...positionFields,
            { name: 'from', label: 'From', type: 'select', required: true, options: STATUSES },
            {
              name: 'to',
              label: 'To',
              type: 'select',
              required: true,
              options: [...STATUSES.slice(1), STATUSES[0]!],
            },
            { name: 'quantity', label: 'Quantity', type: 'number', required: true, min: 1 },
            { name: 'reason', label: 'Reason', required: true },
          ]}
          submitLabel="Change status"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/inventory/status-moves', v);
            done('Status changed');
          }}
        />
      ) : null}
      {ledgerFor ? <LedgerDrawer position={ledgerFor} onClose={() => setLedgerFor(null)} /> : null}
    </>
  );
}

function LedgerDrawer({ position, onClose }: { position: Record<string, any>; onClose: () => void }) {
  const ledger = useLoad(
    () =>
      get(
        `/api/v1/inventory/ledger${qs({ skuId: position.sku_id, businessId: position.owner_business_id, warehouseId: position.warehouse_id, stockStatus: position.stock_status, limit: 200 })}`,
      ),
    [position.id],
  );
  return (
    <Drawer
      title={`${position.sku_code} at ${position.warehouse_code}`}
      subtitle={`${position.owner_name}, ${humanize(position.stock_status).toLowerCase()} stock. On hand ${n(position.on_hand)}, available ${n(position.available)}.`}
      onClose={onClose}
    >
      {ledger.loading ? <Loading /> : null}
      <ErrorNote error={ledger.error} />
      <Table
        rows={ledger.data?.items ?? []}
        pageSize={50}
        columns={[
          { key: 'created_at', label: 'When', render: (r) => when(r.created_at) },
          { key: 'movement_type', label: 'Movement', render: (r) => humanize(r.movement_type.toLowerCase()) },
          { key: 'quantity', label: 'Qty', align: 'right', render: (r) => n(r.quantity) },
          {
            key: 'on_hand',
            label: 'On hand',
            align: 'right',
            render: (r) => `${n(r.before_on_hand)} → ${n(r.after_on_hand)}`,
          },
          {
            key: 'reserved',
            label: 'Reserved',
            align: 'right',
            render: (r) => `${n(r.before_reserved)} → ${n(r.after_reserved)}`,
          },
          {
            key: 'allocated',
            label: 'Allocated',
            align: 'right',
            render: (r) => `${n(r.before_allocated)} → ${n(r.after_allocated)}`,
          },
          { key: 'reason', label: 'Reason', render: (r) => r.reason ?? humanize(r.reference_type) },
        ]}
      />
    </Drawer>
  );
}
