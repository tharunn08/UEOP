import { useState } from 'react';
import { del, get, patch, post } from '../api.ts';
import { ago, humanize, n } from '../format.ts';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  FormDialog,
  optionsFrom,
  PageHeader,
  Section,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

export function AdminPage() {
  const app = useApp();
  const [dialog, setDialog] = useState<'business' | 'warehouse' | 'user' | 'password' | null>(null);
  const [grantFor, setGrantFor] = useState<Record<string, any> | null>(null);
  const users = useLoad(
    () => (app.can('users.read') ? get('/api/v1/users') : Promise.resolve({ items: [] })),
    [],
  );
  const roles = useLoad(() => get('/api/v1/roles'), []);
  const orgs = useLoad(() => get('/api/v1/organizations'), []);
  const orgOptions = (orgs.data?.items ?? []).map((o: any) => ({ value: o.id, label: o.name }));
  const scopeOptions = [
    ...(orgs.data?.items ?? []).map((o: any) => ({
      value: `organization:${o.id}`,
      label: `Organization: ${o.name}`,
    })),
    ...app.businesses.map((b) => ({ value: `business:${b.id}`, label: `Business: ${b.name}` })),
    ...app.warehouses.map((w) => ({ value: `warehouse:${w.id}`, label: `Warehouse: ${w.name}` })),
  ];
  const roleOptions = (roles.data?.items ?? []).map((r: any) => ({
    value: r.name,
    label: `${r.label} (${r.scopes.join(' or ')})`,
  }));
  const refresh = (message: string) => {
    setDialog(null);
    setGrantFor(null);
    app.toast(message);
    users.reload();
    void app.reloadReference();
  };
  return (
    <>
      <PageHeader
        title="Administration"
        description="Businesses, warehouses and who can do what. A role is always granted for one organization, business or warehouse."
        actions={
          <>
            {app.can('org.manage') ? (
              <Button onClick={() => setDialog('business')}>Add business</Button>
            ) : null}
            {app.can('org.manage') ? (
              <Button onClick={() => setDialog('warehouse')}>Add warehouse</Button>
            ) : null}
            {app.can('users.manage') ? (
              <Button kind="primary" onClick={() => setDialog('user')}>
                Add user
              </Button>
            ) : null}
            <Button kind="quiet" onClick={() => setDialog('password')}>
              Change my password
            </Button>
          </>
        }
      />
      <Section
        title="Businesses"
        description="Each business owns its own stock unless it shares it with a grant."
        flush
      >
        <Table
          rows={app.businesses}
          columns={[
            { key: 'name', label: 'Business' },
            { key: 'code', label: 'Code' },
            { key: 'organization_name', label: 'Organization' },
            {
              key: 'inventory_policy',
              label: 'Inventory',
              render: (r) => (r.inventory_policy === 'shared' ? 'Separate, may share' : 'Separate'),
            },
            {
              key: 'adjustment_approval_threshold',
              label: 'Approval above',
              align: 'right',
              render: (r) => `${n(r.adjustment_approval_threshold)} units`,
            },
            {
              key: 'warehouses',
              label: 'Warehouses',
              render: (r) => r.warehouses.map((w: any) => w.code).join(', ') || '–',
            },
            { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
          ]}
        />
      </Section>
      <Section
        title="Warehouses"
        description="Physical locations. A shared warehouse serves several businesses while their stock stays separate."
        flush
      >
        <Table
          rows={app.warehouses}
          columns={[
            { key: 'name', label: 'Warehouse' },
            { key: 'code', label: 'Code' },
            { key: 'city', label: 'City' },
            { key: 'capacity_units', label: 'Capacity', align: 'right', render: (r) => n(r.capacity_units) },
            {
              key: 'businesses',
              label: 'Serves',
              render: (r) => r.businesses.map((b: any) => b.name).join(', ') || '–',
            },
          ]}
        />
      </Section>
      {app.can('users.read') ? (
        <Section title="Users" description="Select a user to grant another role." flush>
          <ErrorNote error={users.error} />
          <Table
            rows={users.data?.items ?? []}
            onRowClick={app.can('users.manage') ? setGrantFor : undefined}
            empty={<Empty title="No users in your scope" />}
            columns={[
              { key: 'display_name', label: 'Name' },
              { key: 'email', label: 'Email' },
              {
                key: 'roles',
                label: 'Roles',
                render: (r) =>
                  r.is_super_admin
                    ? 'Super administrator'
                    : r.roles.map((x: any) => `${humanize(x.role)} for ${x.scopeName}`).join('; ') || 'None',
              },
              { key: 'last_login_at', label: 'Last sign-in', render: (r) => ago(r.last_login_at) },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
            ]}
          />
        </Section>
      ) : null}

      {dialog === 'business' ? (
        <FormDialog
          title="Add business"
          fields={[
            {
              name: 'organizationId',
              label: 'Organization',
              type: 'select',
              required: true,
              options: orgOptions,
            },
            { name: 'name', label: 'Business name', required: true },
            { name: 'code', label: 'Short code', required: true, placeholder: 'SOH' },
            { name: 'legalName', label: 'Legal name' },
            { name: 'gstin', label: 'GSTIN' },
            {
              name: 'adjustmentApprovalThreshold',
              label: 'Stock adjustments above this many units need approval',
              type: 'number',
              min: 0,
            },
          ]}
          initial={{ adjustmentApprovalThreshold: 10 }}
          submitLabel="Add business"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/businesses', v);
            refresh('Business added');
          }}
        />
      ) : null}
      {dialog === 'warehouse' ? (
        <FormDialog
          title="Add warehouse"
          fields={[
            {
              name: 'organizationId',
              label: 'Organization',
              type: 'select',
              required: true,
              options: orgOptions,
            },
            { name: 'name', label: 'Warehouse name', required: true },
            { name: 'code', label: 'Code', required: true, placeholder: 'BLR-SOUTH' },
            { name: 'city', label: 'City' },
            { name: 'state', label: 'State' },
            { name: 'capacityUnits', label: 'Capacity in units', type: 'number', min: 0 },
            {
              name: 'businessId',
              label: 'First business it serves',
              type: 'select',
              options: optionsFrom(app.businesses),
            },
          ]}
          submitLabel="Add warehouse"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/warehouses', { ...v, businessIds: v.businessId ? [v.businessId] : [] });
            refresh('Warehouse added');
          }}
        />
      ) : null}
      {dialog === 'user' ? (
        <FormDialog
          title="Add user"
          description="Share the temporary password privately. The user should change it after the first sign-in."
          fields={[
            { name: 'displayName', label: 'Name', required: true },
            { name: 'email', label: 'Email', type: 'email', required: true },
            {
              name: 'password',
              label: 'Temporary password',
              type: 'password',
              required: true,
              help: 'At least 12 characters with letters and numbers.',
            },
            { name: 'role', label: 'Role', type: 'select', required: true, options: roleOptions },
            { name: 'scope', label: 'For', type: 'select', required: true, options: scopeOptions },
          ]}
          submitLabel="Add user"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const [scopeType, scopeId] = String(v.scope).split(':');
            await post('/api/v1/users', {
              displayName: v.displayName,
              email: v.email,
              password: v.password,
              role: v.role,
              scopeType,
              scopeId,
            });
            refresh('User added');
          }}
        />
      ) : null}
      {grantFor ? (
        <FormDialog
          title={`Roles for ${grantFor.display_name}`}
          description={
            grantFor.roles.length
              ? `Current: ${grantFor.roles.map((x: any) => `${humanize(x.role)} for ${x.scopeName}`).join('; ')}`
              : 'No roles yet.'
          }
          fields={[
            { name: 'role', label: 'Grant role', type: 'select', required: true, options: roleOptions },
            { name: 'scope', label: 'For', type: 'select', required: true, options: scopeOptions },
          ]}
          submitLabel="Grant role"
          onClose={() => setGrantFor(null)}
          onSubmit={async (v) => {
            const [scopeType, scopeId] = String(v.scope).split(':');
            await post(`/api/v1/users/${grantFor.id}/roles`, { role: v.role, scopeType, scopeId });
            refresh('Role granted');
          }}
        >
          <div className="inline-actions">
            {grantFor.roles.map((x: any) => (
              <Button
                key={x.id}
                kind="quiet"
                onClick={async () => {
                  await del(`/api/v1/users/${grantFor.id}/roles/${x.id}`);
                  refresh('Role removed');
                }}
              >
                Remove {humanize(x.role).toLowerCase()} for {x.scopeName}
              </Button>
            ))}
            {grantFor.id !== app.me.user.id ? (
              <Button
                kind="danger"
                onClick={async () => {
                  await patch(`/api/v1/users/${grantFor.id}`, {
                    status: grantFor.status === 'active' ? 'suspended' : 'active',
                  });
                  refresh(
                    grantFor.status === 'active' ? 'User suspended and signed out' : 'User reactivated',
                  );
                }}
              >
                {grantFor.status === 'active' ? 'Suspend user' : 'Reactivate user'}
              </Button>
            ) : null}
          </div>
        </FormDialog>
      ) : null}
      {dialog === 'password' ? (
        <FormDialog
          title="Change my password"
          description="Other sessions are signed out."
          fields={[
            { name: 'currentPassword', label: 'Current password', type: 'password', required: true },
            {
              name: 'newPassword',
              label: 'New password',
              type: 'password',
              required: true,
              help: 'At least 12 characters with letters and numbers.',
            },
          ]}
          submitLabel="Change password"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/auth/password', v);
            setDialog(null);
            app.toast('Password changed');
          }}
        />
      ) : null}
    </>
  );
}
