import { useState } from 'react';
import { del, get, post, qs } from '../api.ts';
import { money, n } from '../format.ts';
import {
  Badge,
  Button,
  Empty,
  ErrorNote,
  FormDialog,
  Loading,
  optionsFrom,
  PageHeader,
  Search,
  Section,
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

const CSV_TEMPLATE =
  'sku_code,product_name,variant_name,barcode,uom,unit_cost,reorder_point,category,hsn_code\nSOH-ZINC-30,Zinc Gummies,30 gummies,,EA,165.00,30,Nutraceuticals,21069099';

export function CatalogPage() {
  const app = useApp();
  const [q, setQ] = useState('');
  const [dialog, setDialog] = useState<'product' | 'import' | 'mapping' | 'grant' | null>(null);
  const skus = useLoad(() => get(`/api/v1/skus${qs({ q })}`), [q]);
  const mappings = useLoad(() => get('/api/v1/channel-mappings'), []);
  const grants = useLoad(() => get('/api/v1/stock-sharing-grants'), []);
  const channels = useLoad(() => get('/api/v1/channels'), []);
  const businesses = app.businesses.filter((b) => !app.scope || b.id === app.scope);
  const orgOptions = [
    ...new Map(
      app.businesses.map((b) => [b.organization_id, b.organization_name ?? b.organization_id]),
    ).entries(),
  ].map(([value, label]) => ({ value, label }));
  const manage = app.can('catalog.manage');
  const skuRows = (skus.data?.items ?? []).filter(
    (s: any) => !app.scope || !s.owner_business_id || s.owner_business_id === app.scope,
  );
  return (
    <>
      <PageHeader
        title="Catalogue"
        description="The central product and SKU master, how each website names the same SKU, and who may sell whose stock."
        actions={
          manage ? (
            <>
              <Button kind="primary" onClick={() => setDialog('product')}>
                Add product
              </Button>
              <Button onClick={() => setDialog('import')}>Import CSV</Button>
            </>
          ) : null
        }
      />
      <div className="filters">
        <Search value={q} onChange={setQ} placeholder="SKU, product or barcode" />
      </div>
      <ErrorNote error={skus.error} />
      {skus.loading && !skus.data ? (
        <Loading />
      ) : (
        <Section title={`${n(skuRows.length)} SKUs`} flush>
          <Table
            rows={skuRows}
            empty={<Empty title="No SKUs yet" hint="Add a product or import a CSV." />}
            columns={[
              { key: 'sku_code', label: 'SKU' },
              { key: 'product_name', label: 'Product' },
              { key: 'variant_name', label: 'Variant' },
              { key: 'barcode', label: 'Barcode' },
              { key: 'uom', label: 'Unit' },
              {
                key: 'unit_cost_minor',
                label: 'Unit cost',
                align: 'right',
                render: (r) => money(r.unit_cost_minor),
              },
              {
                key: 'reorder_point',
                label: 'Reorder point',
                align: 'right',
                render: (r) => n(r.reorder_point),
              },
              { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
            ]}
          />
        </Section>
      )}

      <Section
        title="Website SKU mappings"
        description="A website’s product code mapped to a UEOP SKU and the business whose stock fulfils it."
        actions={
          app.can('integrations.manage') ? (
            <Button onClick={() => setDialog('mapping')}>Map a website SKU</Button>
          ) : null
        }
        flush
      >
        <Table
          rows={(mappings.data?.items ?? []).filter(
            (m: any) =>
              !app.scope ||
              m.inventory_owner_business_id === app.scope ||
              channels.data?.items.find((c: any) => c.id === m.channel_id)?.business_id === app.scope,
          )}
          empty={<Empty title="No website SKUs mapped yet" />}
          columns={[
            { key: 'channel_code', label: 'Website' },
            { key: 'external_sku', label: 'Website SKU' },
            { key: 'sku_code', label: 'UEOP SKU' },
            { key: 'product_name', label: 'Product' },
            { key: 'owner_name', label: 'Stock owner' },
            {
              key: 'publish_availability',
              label: 'Publishes stock',
              render: (r) => (r.publish_availability ? 'Yes' : 'No'),
            },
            {
              key: 'remove',
              label: '',
              render: (r) =>
                app.can('integrations.manage') ? (
                  <Button
                    kind="quiet"
                    onClick={async () => {
                      await del(`/api/v1/channel-mappings/${r.id}`);
                      app.toast('Mapping removed');
                      mappings.reload();
                    }}
                  >
                    Remove
                  </Button>
                ) : null,
            },
          ]}
        />
      </Section>

      <Section
        title="Shared stock"
        description="Grants that let one business sell another business’s stock (shared inventory model). Every sale stays attributed to both."
        actions={
          app.can('org.manage') ? <Button onClick={() => setDialog('grant')}>Share stock</Button> : null
        }
        flush
      >
        <Table
          rows={grants.data?.items ?? []}
          empty={<Empty title="No stock is shared" hint="Each business sells only its own stock." />}
          columns={[
            { key: 'owner_name', label: 'Owner' },
            { key: 'grantee_name', label: 'May be sold by' },
            { key: 'sku_code', label: 'SKU', render: (r) => r.sku_code ?? 'All SKUs' },
            { key: 'status', label: 'Status', render: (r) => <Badge value={r.status} /> },
            {
              key: 'revoke',
              label: '',
              render: (r) =>
                r.status === 'active' && app.can('org.manage') ? (
                  <Button
                    kind="quiet"
                    onClick={async () => {
                      await post(`/api/v1/stock-sharing-grants/${r.id}/revoke`);
                      app.toast('Sharing revoked');
                      grants.reload();
                    }}
                  >
                    Revoke
                  </Button>
                ) : null,
            },
          ]}
        />
      </Section>

      {dialog === 'product' ? (
        <FormDialog
          title="Add product"
          description="Creates the product with its first SKU. Add more variants later."
          fields={[
            {
              name: 'organizationId',
              label: 'Organization',
              type: 'select',
              required: true,
              options: orgOptions,
            },
            {
              name: 'ownerBusinessId',
              label: 'Owning business',
              type: 'select',
              options: optionsFrom(businesses),
              help: 'Leave empty for a product shared across the organization.',
            },
            { name: 'name', label: 'Product name', required: true },
            { name: 'category', label: 'Category' },
            { name: 'hsnCode', label: 'HSN code' },
            { name: 'gstRatePercent', label: 'GST rate (%)', type: 'number', min: 0 },
            { name: 'skuCode', label: 'SKU code', required: true },
            { name: 'variantName', label: 'Variant' },
            { name: 'barcode', label: 'Barcode' },
            { name: 'unitCost', label: 'Unit cost (₹)', type: 'number', min: 0 },
            { name: 'reorderPoint', label: 'Reorder point', type: 'number', min: 0 },
          ]}
          submitLabel="Add product"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/products', {
              organizationId: v.organizationId,
              ownerBusinessId: v.ownerBusinessId,
              name: v.name,
              category: v.category,
              hsnCode: v.hsnCode,
              gstRatePercent: v.gstRatePercent,
              skus: [
                {
                  skuCode: v.skuCode,
                  variantName: v.variantName,
                  barcode: v.barcode,
                  unitCostMinor: v.unitCost === undefined ? undefined : Math.round(v.unitCost * 100),
                  reorderPoint: v.reorderPoint,
                },
              ],
            });
            setDialog(null);
            app.toast('Product added');
            skus.reload();
          }}
        />
      ) : null}
      {dialog === 'import' ? (
        <FormDialog
          title="Import SKUs from CSV"
          description="Every row is checked first. If any row fails, nothing is imported and you get a row-by-row report."
          fields={[
            {
              name: 'organizationId',
              label: 'Organization',
              type: 'select',
              required: true,
              options: orgOptions,
            },
            {
              name: 'ownerBusinessId',
              label: 'Owning business',
              type: 'select',
              options: optionsFrom(businesses),
            },
            {
              name: 'csv',
              label: 'CSV content',
              type: 'textarea',
              required: true,
              help: 'Columns: sku_code, product_name, variant_name, barcode, uom, unit_cost, reorder_point, category, hsn_code.',
            },
          ]}
          initial={{ csv: CSV_TEMPLATE }}
          submitLabel="Import"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const r = await post('/api/v1/products/import', {
              organizationId: v.organizationId,
              ownerBusinessId: v.ownerBusinessId,
              csv: v.csv,
            });
            setDialog(null);
            app.toast(`Imported ${r.imported} SKUs`);
            skus.reload();
          }}
        />
      ) : null}
      {dialog === 'mapping' && channels.data ? (
        <FormDialog
          title="Map a website SKU"
          fields={[
            {
              name: 'channelId',
              label: 'Website',
              type: 'select',
              required: true,
              options: channels.data.items
                .filter((c: any) => c.kind !== 'manual')
                .map((c: any) => ({ value: c.id, label: c.name })),
            },
            { name: 'externalSku', label: 'SKU as the website calls it', required: true },
            {
              name: 'skuId',
              label: 'UEOP SKU',
              type: 'select',
              required: true,
              options: (skus.data?.items ?? []).map((s: any) => ({
                value: s.id,
                label: `${s.sku_code} – ${s.product_name}`,
              })),
            },
            {
              name: 'inventoryOwnerBusinessId',
              label: 'Stock owner',
              type: 'select',
              options: optionsFrom(app.businesses),
              help: 'Defaults to the website’s business. Another owner needs a sharing grant.',
            },
            { name: 'publishAvailability', label: 'Send stock levels to this website', type: 'checkbox' },
          ]}
          initial={{ publishAvailability: true }}
          submitLabel="Map SKU"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/channel-mappings', v);
            setDialog(null);
            app.toast('Website SKU mapped');
            mappings.reload();
          }}
        />
      ) : null}
      {dialog === 'grant' ? (
        <FormDialog
          title="Share stock with another business"
          fields={[
            {
              name: 'ownerBusinessId',
              label: 'Stock owner',
              type: 'select',
              required: true,
              options: optionsFrom(app.businesses),
            },
            {
              name: 'granteeBusinessId',
              label: 'May be sold by',
              type: 'select',
              required: true,
              options: optionsFrom(app.businesses),
            },
            {
              name: 'skuId',
              label: 'Only this SKU',
              type: 'select',
              options: (skus.data?.items ?? []).map((s: any) => ({ value: s.id, label: s.sku_code })),
            },
          ]}
          submitLabel="Share stock"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post('/api/v1/stock-sharing-grants', v);
            setDialog(null);
            app.toast('Stock shared');
            grants.reload();
          }}
        />
      ) : null}
    </>
  );
}
