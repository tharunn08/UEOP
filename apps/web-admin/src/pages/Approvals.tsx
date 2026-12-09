import { useState } from 'react';
import { get, post, qs } from '../api.ts';
import { when } from '../format.ts';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  FormDialog,
  Loading,
  PageHeader,
  Section,
  Select,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

export function ApprovalsPage() {
  const app = useApp();
  const [status, setStatus] = useState('pending');
  const [deciding, setDeciding] = useState<{
    id: string;
    decision: 'approve' | 'reject';
    summary: string;
  } | null>(null);
  const approvals = useLoad(() => get(`/api/v1/approvals${qs({ status })}`), [status]);
  const rows = (approvals.data?.items ?? []).filter((a: any) => !app.scope || a.business_id === app.scope);
  const canDecide = app.can('inventory.adjust.approve');
  return (
    <>
      <PageHeader
        title="Approvals"
        description="Stock adjustments above a business’s threshold need a second person. You cannot approve your own request."
      />
      <div className="filters">
        <Select
          label="Status"
          value={status}
          onChange={setStatus}
          includeAll="Any status"
          options={[
            { value: 'pending', label: 'Waiting for a decision' },
            { value: 'executed', label: 'Approved and posted' },
            { value: 'rejected', label: 'Rejected' },
            { value: 'failed', label: 'Approved but could not post' },
          ]}
        />
      </div>
      <ErrorNote error={approvals.error} />
      {approvals.loading && !approvals.data ? (
        <Loading />
      ) : (
        <Section title="Requests" flush>
          <Table
            rows={rows}
            empty={
              <Empty title={status === 'pending' ? 'Nothing is waiting for approval' : 'No requests match'} />
            }
            columns={[
              { key: 'summary', label: 'Request' },
              { key: 'business_name', label: 'Business' },
              { key: 'requested_by_name', label: 'Requested by' },
              { key: 'requested_at', label: 'Requested', render: (r) => when(r.requested_at) },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
              { key: 'decided_by_name', label: 'Decided by', render: (r) => r.decided_by_name ?? '–' },
              {
                key: 'actions',
                label: 'Decision',
                render: (r) =>
                  r.status === 'pending' && canDecide && r.requested_by !== app.me.user.id ? (
                    <span className="row-actions">
                      <Button
                        kind="primary"
                        onClick={() => setDeciding({ id: r.id, decision: 'approve', summary: r.summary })}
                      >
                        Approve
                      </Button>
                      <Button
                        onClick={() => setDeciding({ id: r.id, decision: 'reject', summary: r.summary })}
                      >
                        Reject
                      </Button>
                    </span>
                  ) : r.status === 'pending' && r.requested_by === app.me.user.id ? (
                    <span className="muted">Your request</span>
                  ) : (
                    (r.decision_note ?? '–')
                  ),
              },
            ]}
          />
        </Section>
      )}
      {deciding ? (
        <FormDialog
          title={
            deciding.decision === 'approve' ? 'Approve and post this adjustment?' : 'Reject this adjustment?'
          }
          description={deciding.summary}
          fields={[{ name: 'note', label: 'Note for the record' }]}
          submitLabel={deciding.decision === 'approve' ? 'Approve and post' : 'Reject'}
          onClose={() => setDeciding(null)}
          onSubmit={async (v) => {
            await post(`/api/v1/approvals/${deciding.id}/${deciding.decision}`, { note: v.note });
            app.toast(deciding.decision === 'approve' ? 'Approved and posted to the ledger' : 'Rejected');
            setDeciding(null);
            approvals.reload();
          }}
        />
      ) : null}
    </>
  );
}
