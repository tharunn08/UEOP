import { useState } from 'react';
import { get, qs } from '../api.ts';
import { humanize, when } from '../format.ts';
import {
  Badge,
  Drawer,
  Empty,
  ErrorNote,
  Loading,
  PageHeader,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

export function AuditPage() {
  const app = useApp();
  const [outcome, setOutcome] = useState('');
  const [selected, setSelected] = useState<Record<string, any> | null>(null);
  const audit = useLoad(
    () => get(`/api/v1/audit${qs({ outcome, businessId: app.scope, limit: 500 })}`),
    [outcome, app.scope],
  );
  return (
    <>
      <PageHeader
        title="Audit trail"
        description="Every critical action, including denied attempts. Entries cannot be edited or deleted."
      />
      <div className="filters">
        <Select
          label="Outcome"
          value={outcome}
          onChange={setOutcome}
          includeAll="Any outcome"
          options={[
            { value: 'success', label: 'Succeeded' },
            { value: 'denied', label: 'Denied' },
            { value: 'failure', label: 'Failed' },
          ]}
        />
      </div>
      <ErrorNote error={audit.error} />
      {audit.loading && !audit.data ? (
        <Loading />
      ) : (
        <Section title="Latest entries" flush>
          <Table
            rows={audit.data?.items ?? []}
            pageSize={50}
            onRowClick={setSelected}
            empty={<Empty title="No audit entries match" />}
            columns={[
              { key: 'occurred_at', label: 'When', render: (r) => when(r.occurred_at) },
              { key: 'action', label: 'Action', render: (r) => humanize(r.action) },
              { key: 'actor', label: 'By', render: (r) => r.actor_name ?? humanize(r.actor_type) },
              {
                key: 'entity_type',
                label: 'Record',
                render: (r) => (r.entity_type ? humanize(r.entity_type) : '–'),
              },
              { key: 'outcome', label: 'Outcome', render: (r) => <Badge value={r.outcome} /> },
              { key: 'ip', label: 'IP address' },
            ]}
          />
        </Section>
      )}
      {selected ? (
        <Drawer
          title={humanize(selected.action)}
          subtitle={when(selected.occurred_at)}
          onClose={() => setSelected(null)}
        >
          <pre className="json">
            {JSON.stringify(
              { ...selected, details: JSON.parse(selected.details_json || '{}'), details_json: undefined },
              null,
              2,
            )}
          </pre>
        </Drawer>
      ) : null}
    </>
  );
}
