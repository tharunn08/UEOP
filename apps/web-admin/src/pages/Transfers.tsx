import { useState } from 'react';
import { get, post, qs } from '../api.ts';
import { humanize, n, when } from '../format.ts';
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
  optionsFrom,
  PageHeader,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

export function TransfersPage() {
  const app = useApp();
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const transfers = useLoad(() => get(`/api/v1/transfers${qs({ status })}`), [status]);
  const skus = useLoad(() => get('/api/v1/skus'), []);
  const rows = (transfers.data?.items ?? []).filter(
    (t: any) =>
      !app.scope || t.source_owner_business_id === app.scope || t.destination_owner_business_id === app.scope,
  );
  return (
    <>
      <PageHeader
        title="Transfers"
        description="Stock moving between warehouses. Dispatched stock is in transit until the destination receives it."
        actions={
          app.can('transfers.manage') ? (
            <Button kind="primary" onClick={() => setCreating(true)}>
              Request transfer
            </Button>
          ) : null
        }
      />
      <div className="filters">
        <Select
          label="Status"
          value={status}
          onChange={setStatus}
          includeAll="Any status"
          options={[
            'requested',
            'dispatched',
            'partially_received',
            'received',
            'closed_with_discrepancy',
            'cancelled',
          ].map((s) => ({ value: s, label: humanize(s) }))}
        />
      </div>
      <ErrorNote error={transfers.error} />
      {transfers.loading && !transfers.data ? (
        <Loading />
      ) : (
        <Section title={`${n(rows.length)} transfers`} flush>
          <Table
            rows={rows}
            onRowClick={(r) => setSelected(r.id)}
            empty={
              <Empty
                title="No transfers yet"
                hint="Request a transfer to rebalance stock between warehouses."
              />
            }
            columns={[
              { key: 'transfer_no', label: 'Transfer' },
              {
                key: 'route',
                label: 'Route',
                render: (r) => `${r.source_warehouse_code} to ${r.destination_warehouse_code}`,
              },
              {
                key: 'source_owner_name',
                label: 'Owner',
                render: (r) =>
                  r.source_owner_name === r.destination_owner_name
                    ? r.source_owner_name
                    : `${r.source_owner_name} to ${r.destination_owner_name}`,
              },
              { key: 'qty_requested', label: 'Requested', align: 'right', render: (r) => n(r.qty_requested) },
              {
                key: 'qty_in_transit',
                label: 'In transit',
                align: 'right',
                render: (r) => n(r.qty_in_transit),
              },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
              { key: 'created_at', label: 'Requested', render: (r) => when(r.created_at) },
            ]}
          />
        </Section>
      )}
      {creating && skus.data ? (
        <FormDialog
          title="Request transfer"
          fields={[
            {
              name: 'sourceOwnerBusinessId',
              label: 'Stock owner',
              type: 'select',
              required: true,
              options: optionsFrom(app.businesses.filter((b) => !app.scope || b.id === app.scope)),
            },
            {
              name: 'sourceWarehouseId',
              label: 'From warehouse',
              type: 'select',
              required: true,
              options: optionsFrom(app.warehouses),
            },
            {
              name: 'destinationWarehouseId',
              label: 'To warehouse',
              type: 'select',
              required: true,
              options: optionsFrom(app.warehouses),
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
            { name: 'notes', label: 'Notes' },
          ]}
          submitLabel="Request transfer"
          onClose={() => setCreating(false)}
          onSubmit={async (v) => {
            const r = await post('/api/v1/transfers', {
              sourceOwnerBusinessId: v.sourceOwnerBusinessId,
              sourceWarehouseId: v.sourceWarehouseId,
              destinationWarehouseId: v.destinationWarehouseId,
              notes: v.notes,
              lines: [{ skuId: v.skuId, quantity: v.quantity }],
            });
            setCreating(false);
            app.toast(`Requested ${r.transfer.transfer_no}`);
            transfers.reload();
            setSelected(r.transfer.id);
          }}
        />
      ) : null}
      {selected ? (
        <TransferDrawer id={selected} onClose={() => setSelected(null)} onChanged={transfers.reload} />
      ) : null}
    </>
  );
}

function TransferDrawer({
  id,
  onClose,
  onChanged,
}: {
  id: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const app = useApp();
  const detail = useLoad(() => get(`/api/v1/transfers/${id}`), [id]);
  const [dialog, setDialog] = useState<'receive' | 'cancel' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const t = detail.data?.transfer;
  const refresh = (message: string) => {
    app.toast(message);
    detail.reload();
    onChanged();
  };
  const open = (detail.data?.lines ?? []).filter(
    (l: any) => l.qty_dispatched - l.qty_received - l.qty_discrepancy - l.qty_returned > 0,
  );
  return (
    <Drawer
      title={t?.transfer_no ?? 'Transfer'}
      subtitle={t ? <Badge value={t.status} /> : null}
      onClose={onClose}
      actions={
        t ? (
          <>
            {t.status === 'requested' && app.can('transfers.manage') ? (
              <Button
                kind="primary"
                onClick={async () => {
                  setError(null);
                  try {
                    await post(`/api/v1/transfers/${id}/dispatch`);
                    refresh('Dispatched: stock is now in transit');
                  } catch (err) {
                    setError(err);
                  }
                }}
              >
                Dispatch
              </Button>
            ) : null}
            {['dispatched', 'partially_received'].includes(t.status) && app.can('transfers.receive') ? (
              <Button kind="primary" onClick={() => setDialog('receive')}>
                Receive
              </Button>
            ) : null}
            {['requested', 'dispatched', 'partially_received'].includes(t.status) &&
            app.can('transfers.manage') ? (
              <Button kind="danger" onClick={() => setDialog('cancel')}>
                Cancel transfer
              </Button>
            ) : null}
          </>
        ) : null
      }
    >
      {detail.loading && !detail.data ? <Loading /> : null}
      <ErrorNote error={detail.error ?? error} />
      {t ? (
        <>
          <KeyValues
            items={[
              ['Requested', when(t.created_at)],
              ['Dispatched', when(t.dispatched_at)],
              ['Closed', when(t.closed_at)],
              ['Notes', t.notes],
            ]}
          />
          <h3>Lines</h3>
          <Table
            rows={detail.data.lines}
            columns={[
              { key: 'sku_code', label: 'SKU' },
              { key: 'qty_requested', label: 'Requested', align: 'right' },
              { key: 'qty_dispatched', label: 'Dispatched', align: 'right' },
              { key: 'qty_received', label: 'Received', align: 'right' },
              { key: 'qty_discrepancy', label: 'Missing', align: 'right' },
              { key: 'qty_returned', label: 'Returned', align: 'right' },
              { key: 'discrepancy_reason', label: 'Discrepancy reason' },
            ]}
          />
          <h3>Ledger movements</h3>
          <Table
            rows={detail.data.movements}
            empty={<p className="muted">No stock has moved yet.</p>}
            columns={[
              { key: 'created_at', label: 'When', render: (r) => when(r.created_at) },
              {
                key: 'movement_type',
                label: 'Movement',
                render: (r) => humanize(r.movement_type.toLowerCase()),
              },
              { key: 'quantity', label: 'Qty', align: 'right' },
              { key: 'reason', label: 'Reason' },
            ]}
          />
        </>
      ) : null}
      {dialog === 'receive' && open.length ? (
        <FormDialog
          title="Receive transfer"
          description="Enter what arrived. Anything that did not arrive must be declared as missing with a reason."
          fields={open.flatMap((l: any) => {
            const outstanding = l.qty_dispatched - l.qty_received - l.qty_discrepancy - l.qty_returned;
            return [
              {
                name: `q_${l.id}`,
                label: `${l.sku_code}: received (up to ${outstanding})`,
                type: 'number' as const,
                required: true,
                min: 0,
              },
              {
                name: `d_${l.id}`,
                label: `${l.sku_code}: missing or damaged`,
                type: 'number' as const,
                min: 0,
              },
              { name: `r_${l.id}`, label: `${l.sku_code}: reason for missing units` },
            ];
          })}
          initial={Object.fromEntries(
            open.map((l: any) => [
              `q_${l.id}`,
              l.qty_dispatched - l.qty_received - l.qty_discrepancy - l.qty_returned,
            ]),
          )}
          submitLabel="Receive"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const r = await post(`/api/v1/transfers/${id}/receive`, {
              lines: open.map((l: any) => ({
                lineId: l.id,
                quantity: v[`q_${l.id}`] ?? 0,
                discrepancy: v[`d_${l.id}`],
                reason: v[`r_${l.id}`],
              })),
            });
            setDialog(null);
            refresh(`Received: transfer is ${humanize(r.status).toLowerCase()}`);
          }}
        />
      ) : null}
      {dialog === 'cancel' ? (
        <Confirm
          title="Cancel this transfer?"
          message="Anything still in transit goes back into stock at the source warehouse."
          confirmLabel="Cancel transfer"
          reason="Reason"
          onClose={() => setDialog(null)}
          onConfirm={async (reason) => {
            await post(`/api/v1/transfers/${id}/cancel`, { reason });
            setDialog(null);
            refresh('Transfer cancelled');
          }}
        />
      ) : null}
    </Drawer>
  );
}
