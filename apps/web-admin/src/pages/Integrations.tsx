import { useState } from 'react';
import { get, patch, post, qs } from '../api.ts';
import { ago, humanize, n, when } from '../format.ts';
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
  SecretReveal,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

export function IntegrationsPage() {
  const app = useApp();
  const [inboxStatus, setInboxStatus] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'channel' | null>(null);
  const [editing, setEditing] = useState<Record<string, any> | null>(null);
  const [event, setEvent] = useState<string | null>(null);
  const health = useLoad(() => get('/api/v1/integrations/health'), []);
  const inbox = useLoad(
    () => get(`/api/v1/integrations/inbox${qs({ status: inboxStatus, limit: 200 })}`),
    [inboxStatus],
  );
  const outbox = useLoad(() => get('/api/v1/integrations/outbox'), []);
  const mismatches = useLoad(() => get('/api/v1/integrations/mismatches'), []);
  const manage = app.can('integrations.manage');
  const channels = (health.data?.items ?? []).filter(
    (c: any) => !app.scope || app.businesses.find((b) => b.id === app.scope)?.name === c.business_name,
  );
  const reloadAll = () => {
    health.reload();
    inbox.reload();
    outbox.reload();
    mismatches.reload();
  };
  return (
    <>
      <PageHeader
        title="Integrations"
        description="Websites send signed events to UEOP. UEOP stores each event before processing it, retries failures, and sends stock levels back."
        actions={
          <>
            <Button onClick={reloadAll}>Refresh</Button>
            {manage ? (
              <Button kind="primary" onClick={() => setDialog('channel')}>
                Connect a website
              </Button>
            ) : null}
          </>
        }
      />
      <ErrorNote error={health.error} />
      {health.loading && !health.data ? (
        <Loading />
      ) : (
        <Section
          title="Connected channels"
          description="Select a channel to change its status or stock push address."
          flush
        >
          <Table
            rows={channels}
            onRowClick={manage ? setEditing : undefined}
            empty={<Empty title="No channels yet" />}
            columns={[
              { key: 'name', label: 'Channel' },
              { key: 'code', label: 'Code' },
              { key: 'business_name', label: 'Business' },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
              { key: 'last_event_at', label: 'Last event', render: (r) => ago(r.last_event_at) },
              {
                key: 'avg_latency_seconds',
                label: 'Sync time',
                align: 'right',
                render: (r) =>
                  r.avg_latency_seconds === null ? '–' : `${Number(r.avg_latency_seconds).toFixed(1)} s`,
              },
              { key: 'backlog', label: 'Waiting', align: 'right', render: (r) => n(r.backlog) },
              { key: 'retries', label: 'Retries', align: 'right', render: (r) => n(r.retries) },
              { key: 'dead_letters', label: 'Failed', align: 'right', render: (r) => n(r.dead_letters) },
              {
                key: 'stock',
                label: 'Stock updates',
                render: (r) =>
                  r.kind === 'manual'
                    ? 'Not sent'
                    : r.pushes_stock
                      ? `Pushed, ${n(r.outbox_pending)} waiting`
                      : `Pull feed, ${n(r.outbox_held)} ready`,
              },
            ]}
          />
        </Section>
      )}

      <Section
        title="Incoming events"
        description="Failed events can be replayed after the cause is fixed, for example a missing SKU mapping. Replays are safe: each order is created once."
        actions={
          <Select
            label="Status"
            value={inboxStatus}
            onChange={setInboxStatus}
            includeAll="Any status"
            options={['pending', 'processing', 'processed', 'ignored', 'dead'].map((s) => ({
              value: s,
              label: s === 'dead' ? 'Failed (dead letter)' : humanize(s),
            }))}
          />
        }
        flush
      >
        <ErrorNote error={inbox.error} />
        <Table
          rows={inbox.data?.items ?? []}
          onRowClick={(r) => setEvent(r.id)}
          empty={<Empty title="No events yet" hint="Events appear here the moment a website sends them." />}
          columns={[
            { key: 'received_at', label: 'Received', render: (r) => when(r.received_at) },
            { key: 'channel_code', label: 'Channel' },
            { key: 'event_type', label: 'Event' },
            { key: 'external_event_id', label: 'Event id' },
            {
              key: 'status',
              label: 'Status',
              render: (r) => <Badge value={r.status} label={r.status === 'dead' ? 'Failed' : undefined} />,
            },
            { key: 'attempts', label: 'Attempts', align: 'right' },
            { key: 'last_error', label: 'Last error', render: (r) => r.last_error ?? '–' },
            {
              key: 'replay',
              label: '',
              render: (r) =>
                manage && ['dead', 'ignored'].includes(r.status) ? (
                  <Button
                    kind="quiet"
                    onClick={async () => {
                      try {
                        await post(`/api/v1/integrations/inbox/${r.id}/replay`);
                        app.toast('Event queued again');
                        inbox.reload();
                      } catch (err) {
                        app.toast(err instanceof Error ? err.message : 'Replay failed', 'risk');
                      }
                    }}
                  >
                    Replay
                  </Button>
                ) : null,
            },
          ]}
        />
      </Section>

      <div className="grid-2">
        <Section
          title="Stock mismatches"
          description="Where a website reported a different stock number than UEOP. UEOP’s number is never overwritten."
          flush
        >
          <Table
            rows={mismatches.data?.items ?? []}
            empty={<Empty title="No mismatches" />}
            columns={[
              { key: 'channel_code', label: 'Website' },
              { key: 'external_sku', label: 'Website SKU' },
              {
                key: 'reported_available',
                label: 'Website says',
                align: 'right',
                render: (r) => n(r.reported_available),
              },
              {
                key: 'ueop_available',
                label: 'UEOP says',
                align: 'right',
                render: (r) => (r.ueop_available === null ? 'Not mapped' : n(r.ueop_available)),
              },
              { key: 'observed_at', label: 'Seen', render: (r) => ago(r.observed_at) },
            ]}
          />
        </Section>
        <Section
          title="Outgoing stock updates"
          description="The latest stock number for each mapped website SKU."
          flush
        >
          <Table
            rows={outbox.data?.items ?? []}
            pageSize={10}
            empty={<Empty title="Nothing to send yet" />}
            columns={[
              { key: 'channel_code', label: 'Website' },
              { key: 'subject', label: 'Website SKU' },
              {
                key: 'available',
                label: 'Available',
                align: 'right',
                render: (r) => n(JSON.parse(r.payload_json).available),
              },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
              { key: 'updated_at', label: 'Updated', render: (r) => ago(r.updated_at) },
            ]}
          />
        </Section>
      </div>

      {dialog === 'channel' ? (
        <FormDialog
          title="Connect a website"
          description="UEOP creates a signing secret for the website. Events are accepted at /api/v1/integrations/<code>/events."
          fields={[
            {
              name: 'businessId',
              label: 'Business',
              type: 'select',
              required: true,
              options: optionsFrom(app.businesses.filter((b) => !app.scope || b.id === app.scope)),
            },
            { name: 'name', label: 'Name', required: true, placeholder: 'sakeofhealth.in' },
            { name: 'code', label: 'Code used in the URL', required: true, placeholder: 'sakeofhealth-in' },
            {
              name: 'kind',
              label: 'Kind',
              type: 'select',
              required: true,
              options: [
                { value: 'website', label: 'Website' },
                { value: 'marketplace', label: 'Marketplace' },
                { value: 'api', label: 'API client' },
                { value: 'manual', label: 'Manual desk (no webhooks)' },
              ],
            },
            { name: 'baseUrl', label: 'Website address', placeholder: 'https://sakeofhealth.in' },
            {
              name: 'outboundUrl',
              label: 'Stock push address',
              placeholder: 'https://sakeofhealth.in/api/ueop/stock',
              help: 'Leave empty if the website will pull stock levels instead.',
            },
            {
              name: 'defaultWarehouseId',
              label: 'Ships from',
              type: 'select',
              options: optionsFrom(app.warehouses),
            },
          ]}
          submitLabel="Connect website"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const r = await post('/api/v1/channels', v);
            setDialog(null);
            health.reload();
            if (r.webhookSecret) setSecret(r.webhookSecret);
            else app.toast('Channel created');
          }}
        />
      ) : null}
      {editing ? (
        <FormDialog
          title={`Edit ${editing.name}`}
          description="Pausing stops processing but keeps accepting events. Disconnecting refuses new events."
          fields={[
            {
              name: 'status',
              label: 'Status',
              type: 'select',
              required: true,
              options: [
                { value: 'active', label: 'Active' },
                { value: 'paused', label: 'Paused' },
                { value: 'disconnected', label: 'Disconnected' },
              ],
            },
            { name: 'outboundUrl', label: 'Stock push address (https)' },
          ]}
          initial={{ status: editing.status }}
          submitLabel="Save changes"
          onClose={() => setEditing(null)}
          onSubmit={async (v) => {
            await patch(`/api/v1/channels/${editing.id}`, { status: v.status, outboundUrl: v.outboundUrl });
            setEditing(null);
            app.toast('Channel saved');
            health.reload();
          }}
        >
          {editing.kind !== 'manual' ? (
            <p className="note note-warn">
              Need a new secret?{' '}
              <Button
                kind="quiet"
                onClick={async () => {
                  const r = await post(`/api/v1/channels/${editing.id}/rotate-secret`);
                  setEditing(null);
                  setSecret(r.webhookSecret);
                }}
              >
                Rotate the webhook secret
              </Button>{' '}
              The old one stops working at once.
            </p>
          ) : null}
        </FormDialog>
      ) : null}
      {secret ? <SecretReveal secret={secret} onClose={() => setSecret(null)} /> : null}
      {event ? <EventDrawer id={event} onClose={() => setEvent(null)} /> : null}
    </>
  );
}

function EventDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const detail = useLoad(() => get(`/api/v1/integrations/inbox/${id}`), [id]);
  const e = detail.data;
  return (
    <Drawer
      title={e ? e.event_type : 'Event'}
      subtitle={e ? <Badge value={e.status} /> : null}
      onClose={onClose}
    >
      <ErrorNote error={detail.error} />
      {e ? (
        <>
          <h3>Result</h3>
          <pre className="json">
            {e.last_error ?? JSON.stringify(JSON.parse(e.result_json ?? 'null'), null, 2)}
          </pre>
          <h3>Payload as received</h3>
          <pre className="json">{JSON.stringify(JSON.parse(e.payload_json), null, 2)}</pre>
        </>
      ) : null}
    </Drawer>
  );
}
