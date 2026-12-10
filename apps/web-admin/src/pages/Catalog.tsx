import { useState } from 'react';
import { ApiError, del, get, post, qs } from '../api.ts';
import { n } from '../format.ts';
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
import { ProductEditor, textToAttributes } from './ProductEditor.tsx';

const CSV_TEMPLATE = [
  'sku_code,product_name,variant_name,attributes,barcode,uom,category,brand,short_description,hsn_code,gst_rate,mrp,base_price,unit_cost,reorder_point',
  'SOH-ZINC-30,Zinc Gummies,30 gummies,Flavour=Orange; Pack=30 gummies,,EA,Nutraceuticals / Gummies,Sake of Health,Daily zinc in an orange gummy,21069099,18,499,449,165.00,30',
].join('\n');

const STATUS_OPTIONS = [
  { value: 'active', label: 'Active' },
  { value: 'draft', label: 'Draft' },
  { value: 'discontinued', label: 'Archived' },
];

function openProductId(): string | null {
  return window.location.hash.replace(/^#\/?/, '').split('?')[0]!.split('/')[1] ?? null;
}

export function CatalogPage() {
  const app = useApp();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [dialog, setDialog] = useState<'product' | 'import' | 'mapping' | 'grant' | 'categories' | null>(
    null,
  );
  const products = useLoad(
    () => get(`/api/v1/products${qs({ q, status, categoryId })}`),
    [q, status, categoryId],
  );
  const skus = useLoad(() => get('/api/v1/skus'), []);
  const categories = useLoad(() => get('/api/v1/categories'), []);
  const duplicates = useLoad(() => get('/api/v1/catalog/duplicates'), []);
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
  const openId = openProductId();
  const productRows = (products.data?.items ?? []).filter(
    (p: any) => !app.scope || !p.owner_business_id || p.owner_business_id === app.scope,
  );
  const categoryOptions = (categories.data?.items ?? []).map((c: any) => ({ value: c.id, label: c.path }));
  const reloadAll = () => {
    products.reload();
    skus.reload();
    duplicates.reload();
  };
  const exportHref = `/api/v1/catalog/export${qs({ organizationId: orgOptions.length === 1 ? orgOptions[0]!.value : undefined })}`;
  return (
    <>
      <PageHeader
        title="Catalogue"
        description="The master list of products. Each product has a permanent code, each variant a permanent SKU used on every website."
        actions={
          <>
            {manage ? (
              <Button kind="primary" onClick={() => setDialog('product')}>
                Add product
              </Button>
            ) : null}
            {manage ? <Button onClick={() => setDialog('import')}>Import CSV</Button> : null}
            <a className="btn btn-secondary" href={exportHref} download>
              Export CSV
            </a>
            <Button kind="quiet" onClick={() => setDialog('categories')}>
              Categories
            </Button>
          </>
        }
      />
      <div className="filters">
        <Search value={q} onChange={setQ} placeholder="Name, product code, SKU or barcode" />
        <Select
          label="Status"
          value={status}
          onChange={setStatus}
          options={STATUS_OPTIONS}
          includeAll="Any status"
        />
        <Select
          label="Category"
          value={categoryId}
          onChange={setCategoryId}
          options={categoryOptions}
          includeAll="All categories"
        />
      </div>
      {duplicates.data?.groups?.length ? (
        <div className="note note-warn">
          <strong>
            {duplicates.data.groups.length === 1
              ? 'One product name is used twice.'
              : `${duplicates.data.groups.length} product names are used more than once.`}
          </strong>{' '}
          If they are the same physical product, open one and merge it into the other:{' '}
          {duplicates.data.groups.map((g: any[]) => g.map((p) => p.product_code).join(' and ')).join('; ')}.
        </div>
      ) : null}
      <ErrorNote error={products.error} />
      {products.loading && !products.data ? (
        <Loading />
      ) : (
        <Section title={`${n(productRows.length)} products`} flush>
          <Table
            rows={productRows}
            onRowClick={(row: any) => app.navigate(`catalog/${row.id}`)}
            empty={<Empty title="No products yet" hint="Add a product or import a CSV." />}
            columns={[
              {
                key: 'primary_image_url',
                label: '',
                width: '56px',
                render: (r: any) =>
                  r.primary_image_url ? (
                    <img className="thumb" src={r.primary_image_url} alt="" loading="lazy" />
                  ) : (
                    <span className="thumb thumb-empty" aria-hidden="true" />
                  ),
              },
              { key: 'product_code', label: 'Code', render: (r: any) => <code>{r.product_code}</code> },
              { key: 'name', label: 'Product' },
              { key: 'category_path', label: 'Category' },
              {
                key: 'skus',
                label: 'SKUs',
                render: (r: any) => r.skus.map((k: any) => k.sku_code).join(', '),
              },
              {
                key: 'published_count',
                label: 'Websites',
                align: 'right',
                render: (r: any) => n(r.published_count),
              },
              {
                key: 'status',
                label: 'Status',
                render: (r: any) => (
                  <Badge value={r.status} label={r.status === 'discontinued' ? 'Archived' : undefined} />
                ),
              },
              { key: 'version', label: 'Version', align: 'right' },
            ]}
          />
        </Section>
      )}
      {openId ? (
        <ProductEditor productId={openId} onClose={() => app.navigate('catalog')} onChanged={reloadAll} />
      ) : null}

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
          description="Creates the product with its first variant and gives it a permanent product code. Add descriptions, images and more variants after saving."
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
            { name: 'categoryId', label: 'Category', type: 'select', options: categoryOptions },
            { name: 'brand', label: 'Brand' },
            { name: 'shortDescription', label: 'Short description' },
            {
              name: 'skuCode',
              label: 'SKU code',
              required: true,
              help: 'Permanent. Use the same code on every website that sells this variant.',
            },
            { name: 'variantName', label: 'Variant name', placeholder: '30 gummies' },
            {
              name: 'attributes',
              label: 'Variant attributes',
              placeholder: 'Flavour=Orange; Pack=30 gummies',
            },
            { name: 'barcode', label: 'Barcode' },
            ...(app.can('catalog.price')
              ? [
                  { name: 'price', label: 'Price (₹)', type: 'number' as const, min: 0, step: '0.01' },
                  { name: 'mrp', label: 'MRP (₹)', type: 'number' as const, min: 0, step: '0.01' },
                ]
              : []),
            { name: 'unitCost', label: 'Unit cost (₹)', type: 'number', min: 0, step: '0.01' },
            { name: 'reorderPoint', label: 'Reorder point', type: 'number', min: 0 },
          ]}
          submitLabel="Add product"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            const body = {
              organizationId: v.organizationId,
              ownerBusinessId: v.ownerBusinessId,
              name: v.name,
              categoryId: v.categoryId,
              brand: v.brand,
              shortDescription: v.shortDescription,
              skus: [
                {
                  skuCode: v.skuCode,
                  variantName: v.variantName,
                  attributes: textToAttributes(v.attributes),
                  barcode: v.barcode,
                  basePriceMinor: v.price === undefined ? undefined : Math.round(v.price * 100),
                  mrpMinor: v.mrp === undefined ? undefined : Math.round(v.mrp * 100),
                  unitCostMinor: v.unitCost === undefined ? undefined : Math.round(v.unitCost * 100),
                  reorderPoint: v.reorderPoint,
                },
              ],
            };
            let created: any;
            try {
              created = await post('/api/v1/products', body);
            } catch (err) {
              if (
                err instanceof ApiError &&
                err.code === 'possible_duplicate' &&
                window.confirm(`${err.message}\n\nCreate it anyway?`)
              )
                created = await post('/api/v1/products', { ...body, allowSimilarName: true });
              else throw err;
            }
            setDialog(null);
            app.toast(`Product ${created.product_code} added`);
            reloadAll();
            app.navigate(`catalog/${created.id}`);
          }}
        />
      ) : null}
      {dialog === 'import' ? (
        <FormDialog
          title="Import products from CSV"
          description="Every row is checked first. If any row fails, nothing is imported and you get a row-by-row report. Import only adds new products; a name or SKU that already exists is reported, never overwritten."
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
              help: 'Columns: sku_code and product_name are required. Optional: variant_name, attributes, barcode, uom, category, brand, manufacturer, short_description, description, hsn_code, gst_rate, mrp, base_price, unit_cost, reorder_point. Rows with the same product_name become variants of one product. Export CSV gives the same columns.',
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
            app.toast(`Imported ${r.imported} SKUs in ${r.products} products`);
            reloadAll();
          }}
        />
      ) : null}
      {dialog === 'categories' ? (
        <CategoriesDialog
          orgOptions={orgOptions}
          onClose={() => setDialog(null)}
          onChanged={() => {
            categories.reload();
            products.reload();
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

function CategoriesDialog({
  orgOptions,
  onClose,
  onChanged,
}: {
  orgOptions: Array<{ value: string; label: string }>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const app = useApp();
  const categories = useLoad(() => get('/api/v1/categories'), []);
  const [adding, setAdding] = useState(false);
  const rows = categories.data?.items ?? [];
  if (adding)
    return (
      <FormDialog
        title="Add category"
        description="Categories have two levels: a category and its subcategories."
        fields={[
          {
            name: 'organizationId',
            label: 'Organization',
            type: 'select',
            required: true,
            options: orgOptions,
          },
          { name: 'name', label: 'Name', required: true },
          {
            name: 'parentId',
            label: 'Inside category',
            type: 'select',
            options: rows.filter((c: any) => !c.parent_id).map((c: any) => ({ value: c.id, label: c.name })),
            help: 'Leave empty for a top-level category.',
          },
        ]}
        submitLabel="Add category"
        onClose={() => setAdding(false)}
        onSubmit={async (v) => {
          await post('/api/v1/categories', v);
          app.toast('Category added');
          setAdding(false);
          categories.reload();
          onChanged();
        }}
      />
    );
  return (
    <Drawer
      title="Categories"
      subtitle="Shared by every business in the organization"
      onClose={onClose}
      actions={
        app.can('catalog.manage') ? (
          <Button kind="primary" onClick={() => setAdding(true)}>
            Add category
          </Button>
        ) : null
      }
    >
      <ErrorNote error={categories.error} />
      <Table
        rows={rows}
        empty={<Empty title="No categories yet" />}
        columns={[
          { key: 'path', label: 'Category' },
          { key: 'products', label: 'Products', align: 'right', render: (r: any) => n(r.products) },
          { key: 'status', label: 'Status', render: (r: any) => <Badge value={r.status} /> },
        ]}
      />
    </Drawer>
  );
}
