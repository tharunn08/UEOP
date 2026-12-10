import { useState, type ReactNode } from 'react';
import { ApiError, get, patch, post } from '../api.ts';
import { ago, day, humanize, n, price, when } from '../format.ts';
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
  Table,
  useApp,
  useLoad,
} from '../ui.tsx';

type Tab = 'details' | 'variants' | 'images' | 'tax' | 'websites' | 'history';

const TABS: Array<{ key: Tab; label: string }> = [
  { key: 'details', label: 'Details' },
  { key: 'variants', label: 'Variants and prices' },
  { key: 'images', label: 'Images' },
  { key: 'tax', label: 'HSN and GST' },
  { key: 'websites', label: 'Websites' },
  { key: 'history', label: 'History' },
];

/** "Flavour=Lychee; Pack=60" ↔ { Flavour: "Lychee", Pack: "60" } for compact attribute editing. */
export function attributesToText(attributes: Record<string, string> | null | undefined): string {
  return Object.entries(attributes ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export function textToAttributes(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

const toMinor = (rupees: unknown): number | undefined =>
  rupees === undefined || rupees === null || rupees === '' ? undefined : Math.round(Number(rupees) * 100);

const fromMinor = (minor: unknown): string =>
  minor === undefined || minor === null ? '' : String(Number(minor) / 100);

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function ProductEditor({
  productId,
  onClose,
  onChanged,
}: {
  productId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const app = useApp();
  const [tab, setTab] = useState<Tab>('details');
  const [dialog, setDialog] = useState<'archive' | 'restore' | 'merge' | null>(null);
  const detail = useLoad(() => get(`/api/v1/products/${productId}`), [productId]);
  const data: any = detail.data;
  const product: any = data?.product;
  const readOnly = Boolean(product?.merged_into_product_id) || !app.can('catalog.manage');

  const changed = (next?: any) => {
    if (next) detail.reload();
    onChanged();
  };

  return (
    <Drawer
      title={product ? product.name : 'Product'}
      subtitle={
        product ? (
          <span className="product-meta">
            <code>{product.product_code}</code>
            <Badge
              value={product.status}
              label={product.status === 'discontinued' ? 'Archived' : undefined}
            />
            <span>Version {product.version}</span>
            {product.owner_business_name ? (
              <span>{product.owner_business_name}</span>
            ) : (
              <span>All businesses</span>
            )}
          </span>
        ) : null
      }
      onClose={onClose}
      actions={
        product && !product.merged_into_product_id && app.can('catalog.manage') ? (
          <>
            {product.status === 'discontinued' ? (
              <Button onClick={() => setDialog('restore')}>Restore</Button>
            ) : (
              <Button onClick={() => setDialog('archive')}>Archive</Button>
            )}
            <Button kind="quiet" onClick={() => setDialog('merge')}>
              Merge into another product
            </Button>
          </>
        ) : null
      }
    >
      <ErrorNote error={detail.error} />
      {!data ? (
        <Loading />
      ) : (
        <>
          {product.merged_into_product_id ? (
            <p className="note note-info">
              This product was merged into {product.merged_into_product_code}. It is kept read-only so its
              history stays intact.
            </p>
          ) : null}
          <div className="tabs" role="tablist" aria-label="Product sections">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                className="tab"
                aria-selected={tab === t.key}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div role="tabpanel" className="tab-panel">
            {tab === 'details' ? (
              <DetailsTab key={product.version} data={data} readOnly={readOnly} onSaved={changed} />
            ) : null}
            {tab === 'variants' ? <VariantsTab data={data} readOnly={readOnly} onSaved={changed} /> : null}
            {tab === 'images' ? <ImagesTab data={data} readOnly={readOnly} onSaved={changed} /> : null}
            {tab === 'tax' ? <TaxTab data={data} readOnly={readOnly} onSaved={changed} /> : null}
            {tab === 'websites' ? <WebsitesTab data={data} readOnly={readOnly} onSaved={changed} /> : null}
            {tab === 'history' ? <HistoryTab productId={productId} version={product.version} /> : null}
          </div>
        </>
      )}
      {dialog === 'archive' ? (
        <Confirm
          title={`Archive ${product.name}`}
          message="Archiving hides the product from every website. Its SKUs, orders and stock history stay. You can restore it later."
          confirmLabel="Archive product"
          reason="Reason"
          onClose={() => setDialog(null)}
          onConfirm={async (reason) => {
            await post(`/api/v1/products/${productId}/archive`, { reason });
            setDialog(null);
            app.toast('Product archived');
            changed(true);
          }}
        />
      ) : null}
      {dialog === 'restore' ? (
        <Confirm
          title={`Restore ${product.name}`}
          message="The product becomes active again. Publish it to websites again from the Websites tab."
          confirmLabel="Restore product"
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await post(`/api/v1/products/${productId}/restore`);
            setDialog(null);
            app.toast('Product restored');
            changed(true);
          }}
        />
      ) : null}
      {dialog === 'merge' ? (
        <MergeDialog
          product={product}
          onClose={() => setDialog(null)}
          onMerged={(targetId) => {
            setDialog(null);
            app.toast('Products merged');
            onChanged();
            app.navigate(`catalog/${targetId}`);
          }}
        />
      ) : null}
    </Drawer>
  );
}

// ---- Details ---------------------------------------------------------------------------------------------------

function DetailsTab({
  data,
  readOnly,
  onSaved,
}: {
  data: any;
  readOnly: boolean;
  onSaved: (next?: any) => void;
}) {
  const app = useApp();
  const product = data.product;
  const categories = useLoad(() => get('/api/v1/categories'), []);
  const [values, setValues] = useState<Record<string, any>>({
    name: product.name ?? '',
    brand: product.brand ?? '',
    manufacturer: product.manufacturer ?? '',
    categoryId: product.category_id ?? '',
    status: product.status === 'discontinued' ? 'active' : product.status,
    shortDescription: product.short_description ?? '',
    description: product.description ?? '',
  });
  const [specs, setSpecs] = useState<Array<{ label: string; value: string }>>(
    product.specifications?.length ? product.specifications : [],
  );
  const [attrs, setAttrs] = useState<Array<{ key: string; value: string }>>(
    Object.entries(product.attributes ?? {}).map(([key, value]) => ({ key, value: String(value) })),
  );
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState<any[] | null>(null);
  const set = (name: string, value: string) => setValues((v) => ({ ...v, [name]: value }));
  const categoryOptions = (categories.data?.items ?? [])
    .filter((c: any) => c.organization_id === product.organization_id && c.status === 'active')
    .map((c: any) => ({ value: c.id, label: c.path }));

  async function save(allowSimilarName = false) {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        name: values.name,
        brand: values.brand || null,
        manufacturer: values.manufacturer || null,
        shortDescription: values.shortDescription || null,
        description: values.description || null,
        specifications: specs.filter((s) => s.label.trim() && s.value.trim()),
        attributes: Object.fromEntries(
          attrs.filter((a) => a.key.trim() && a.value.trim()).map((a) => [a.key, a.value]),
        ),
        allowSimilarName,
      };
      if (values.categoryId) body.categoryId = values.categoryId;
      else body.clearCategory = true;
      if (product.status !== 'discontinued') body.status = values.status;
      const next = await patch(`/api/v1/products/${product.id}`, body);
      setDuplicate(null);
      app.toast(
        next.product.version > product.version ? `Saved as version ${next.product.version}` : 'No changes',
      );
      onSaved(next);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'possible_duplicate')
        setDuplicate(((err.details as any)?.candidates as any[]) ?? []);
      else setError(err);
    } finally {
      setBusy(false);
    }
  }

  const field = (name: string, label: string, input: ReactNode, help?: string) => (
    <label className="field" key={name}>
      <span>{label}</span>
      {input}
      {help ? <small>{help}</small> : null}
    </label>
  );
  const text = (name: string, max = 200) => (
    <input
      value={values[name]}
      maxLength={max}
      disabled={readOnly}
      onChange={(e) => set(name, e.target.value)}
    />
  );

  return (
    <form
      className="editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="fields fields-2">
        {field('name', 'Product name', text('name'))}
        {field(
          'categoryId',
          'Category',
          <select
            value={values.categoryId}
            disabled={readOnly}
            onChange={(e) => set('categoryId', e.target.value)}
          >
            <option value="">No category</option>
            {categoryOptions.map((o: { value: string; label: string }) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>,
        )}
        {field('brand', 'Brand', text('brand', 100))}
        {field('manufacturer', 'Manufacturer', text('manufacturer'))}
        {product.status !== 'discontinued'
          ? field(
              'status',
              'Status',
              <select
                value={values.status}
                disabled={readOnly}
                onChange={(e) => set('status', e.target.value)}
              >
                <option value="active">Active</option>
                <option value="draft">Draft (not ready to publish)</option>
              </select>,
            )
          : null}
      </div>
      <div className="fields">
        {field(
          'shortDescription',
          'Short description',
          <textarea
            rows={2}
            maxLength={500}
            value={values.shortDescription}
            disabled={readOnly}
            onChange={(e) => set('shortDescription', e.target.value)}
          />,
          'One or two sentences for product cards and search results.',
        )}
        {field(
          'description',
          'Full description',
          <textarea
            rows={8}
            maxLength={20000}
            value={values.description}
            disabled={readOnly}
            onChange={(e) => set('description', e.target.value)}
          />,
        )}
      </div>

      <h3>Specifications</h3>
      <p className="muted">Shown as a table on product pages, for example Serving: 2 gummies a day.</p>
      <PairsEditor
        rows={specs.map((s) => ({ key: s.label, value: s.value }))}
        onChange={(rows) => setSpecs(rows.map((r) => ({ label: r.key, value: r.value })))}
        keyLabel="Label"
        readOnly={readOnly}
        addLabel="Add specification"
      />

      <h3>Product attributes</h3>
      <p className="muted">
        Facts that apply to every variant, for example Form: Gummy. Variant differences go on each SKU.
      </p>
      <PairsEditor
        rows={attrs}
        onChange={setAttrs}
        keyLabel="Name"
        readOnly={readOnly}
        addLabel="Add attribute"
      />

      {duplicate ? (
        <div className="note note-warn" role="alert">
          <strong>A product with this name already exists:</strong>
          <ul>
            {duplicate.map((d) => (
              <li key={d.id}>
                {d.product_code} {d.name}
              </li>
            ))}
          </ul>
          <Button kind="secondary" onClick={() => void save(true)}>
            Save anyway, it is a different product
          </Button>
        </div>
      ) : null}
      <ErrorNote error={error} />
      {readOnly ? null : (
        <div className="editor-actions">
          <Button kind="primary" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
          <span className="muted">Every saved change becomes a new version in History.</span>
        </div>
      )}
    </form>
  );
}

function PairsEditor({
  rows,
  onChange,
  keyLabel,
  readOnly,
  addLabel,
}: {
  rows: Array<{ key: string; value: string }>;
  onChange: (rows: Array<{ key: string; value: string }>) => void;
  keyLabel: string;
  readOnly: boolean;
  addLabel: string;
}) {
  const update = (index: number, part: 'key' | 'value', value: string) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, [part]: value } : row)));
  return (
    <div className="pairs">
      {rows.length === 0 ? <p className="muted">None yet.</p> : null}
      {rows.map((row, index) => (
        <div className="pair" key={index}>
          <input
            aria-label={`${keyLabel} ${index + 1}`}
            placeholder={keyLabel}
            value={row.key}
            maxLength={80}
            disabled={readOnly}
            onChange={(e) => update(index, 'key', e.target.value)}
          />
          <input
            aria-label={`Value ${index + 1}`}
            placeholder="Value"
            value={row.value}
            maxLength={500}
            disabled={readOnly}
            onChange={(e) => update(index, 'value', e.target.value)}
          />
          {readOnly ? null : (
            <Button kind="quiet" onClick={() => onChange(rows.filter((_, i) => i !== index))}>
              Remove
            </Button>
          )}
        </div>
      ))}
      {readOnly ? null : (
        <Button kind="quiet" onClick={() => onChange([...rows, { key: '', value: '' }])}>
          {addLabel}
        </Button>
      )}
    </div>
  );
}

// ---- Variants and prices ---------------------------------------------------------------------------------------

function VariantsTab({
  data,
  readOnly,
  onSaved,
}: {
  data: any;
  readOnly: boolean;
  onSaved: (next?: any) => void;
}) {
  const app = useApp();
  const [dialog, setDialog] = useState<{ kind: 'add' | 'edit' | 'price'; sku?: any } | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const history = useLoad(
    () => (historyFor ? get(`/api/v1/skus/${historyFor}/prices`) : Promise.resolve({ items: [] })),
    [historyFor],
  );
  const product = data.product;
  const canPrice = app.can('catalog.price');
  const businesses = app.businesses.filter((b) => b.organization_id === product.organization_id);

  return (
    <>
      <div className="tab-head">
        <p className="muted">
          Each variant that is stocked and sold on its own has a permanent SKU. Prices are kept as a history,
          and no selling price may be above the MRP.
        </p>
        {readOnly ? null : (
          <Button kind="primary" onClick={() => setDialog({ kind: 'add' })}>
            Add variant
          </Button>
        )}
      </div>
      <Table
        rows={data.skus}
        empty={<Empty title="No variants" />}
        columns={[
          { key: 'sku_code', label: 'SKU', render: (r: any) => <code>{r.sku_code}</code> },
          { key: 'variant_name', label: 'Variant' },
          {
            key: 'attributes',
            label: 'Attributes',
            render: (r: any) => attributesToText(r.attributes) || '–',
          },
          { key: 'barcode', label: 'Barcode' },
          { key: 'base', label: 'Price', align: 'right', render: (r: any) => price(r.prices.baseMinor) },
          { key: 'mrp', label: 'MRP', align: 'right', render: (r: any) => price(r.prices.mrpMinor) },
          { key: 'status', label: 'Status', render: (r: any) => <Badge value={r.status} /> },
          {
            key: 'actions',
            label: '',
            render: (r: any) => (
              <span className="row-actions">
                {readOnly ? null : (
                  <Button kind="quiet" onClick={() => setDialog({ kind: 'edit', sku: r })}>
                    Edit
                  </Button>
                )}
                {readOnly || !canPrice ? null : (
                  <Button kind="quiet" onClick={() => setDialog({ kind: 'price', sku: r })}>
                    Set price
                  </Button>
                )}
                <Button kind="quiet" onClick={() => setHistoryFor(historyFor === r.id ? null : r.id)}>
                  {historyFor === r.id ? 'Hide prices' : 'Price history'}
                </Button>
              </span>
            ),
          },
        ]}
      />
      {data.skus.some((k: any) => k.prices.business.length || k.scheduledPrices.length) ? (
        <div className="price-notes">
          {data.skus.map((k: any) =>
            k.prices.business.length || k.scheduledPrices.length ? (
              <p key={k.id}>
                <code>{k.sku_code}</code>{' '}
                {k.prices.business.map((b: any) => `${b.businessName} ${price(b.amountMinor)}`).join(', ')}
                {k.scheduledPrices.length
                  ? `${k.prices.business.length ? '; ' : ''}scheduled: ${k.scheduledPrices
                      .map(
                        (p: any) =>
                          `${p.kind === 'business' ? p.businessName : p.kind === 'mrp' ? 'MRP' : 'price'} ${price(
                            p.amountMinor,
                          )} from ${day(p.effectiveFrom)}`,
                      )
                      .join(', ')}`
                  : ''}
              </p>
            ) : null,
          )}
        </div>
      ) : null}
      {historyFor ? (
        <div className="subtable">
          <h3>Price history: {data.skus.find((k: any) => k.id === historyFor)?.sku_code}</h3>
          <Table
            rows={history.data?.items ?? []}
            empty={<Empty title="No prices set yet" />}
            columns={[
              { key: 'effective_from', label: 'From', render: (r: any) => day(r.effective_from) },
              {
                key: 'kind',
                label: 'Price',
                render: (r: any) =>
                  r.kind === 'business'
                    ? `${r.business_name} price`
                    : r.kind === 'mrp'
                      ? 'MRP'
                      : 'Base price',
              },
              {
                key: 'amount_minor',
                label: 'Amount',
                align: 'right',
                render: (r: any) => price(r.amount_minor),
              },
              { key: 'reason', label: 'Reason' },
              { key: 'created_by_name', label: 'Set by', render: (r: any) => r.created_by_name ?? 'System' },
              { key: 'created_at', label: 'Recorded', render: (r: any) => when(r.created_at) },
            ]}
          />
        </div>
      ) : null}

      {dialog?.kind === 'add' ? (
        <FormDialog
          title="Add variant"
          description="The SKU code is permanent once saved. Use the same code on every website that sells this variant."
          fields={[
            { name: 'skuCode', label: 'SKU code', required: true, placeholder: 'SOH-IRON-LYC-60' },
            { name: 'variantName', label: 'Variant name', placeholder: 'Lychee, 60 gummies' },
            {
              name: 'attributes',
              label: 'Variant attributes',
              placeholder: 'Flavour=Lychee; Pack=60 gummies',
              help: 'Name=Value pairs separated by semicolons.',
            },
            { name: 'barcode', label: 'Barcode' },
            ...(canPrice
              ? [
                  { name: 'price', label: 'Price (₹)', type: 'number' as const, min: 0, step: '0.01' },
                  { name: 'mrp', label: 'MRP (₹)', type: 'number' as const, min: 0, step: '0.01' },
                ]
              : []),
            {
              name: 'unitCost',
              label: 'Unit cost (₹)',
              type: 'number',
              min: 0,
              step: '0.01',
              help: 'Internal only, never sent to websites.',
            },
            { name: 'reorderPoint', label: 'Reorder point', type: 'number', min: 0 },
          ]}
          submitLabel="Add variant"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post(`/api/v1/products/${product.id}/skus`, {
              skuCode: v.skuCode,
              variantName: v.variantName,
              attributes: textToAttributes(v.attributes),
              barcode: v.barcode,
              basePriceMinor: toMinor(v.price),
              mrpMinor: toMinor(v.mrp),
              unitCostMinor: toMinor(v.unitCost),
              reorderPoint: v.reorderPoint,
            });
            setDialog(null);
            app.toast('Variant added');
            onSaved(true);
          }}
        />
      ) : null}
      {dialog?.kind === 'edit' ? (
        <FormDialog
          title={`Edit ${dialog.sku.sku_code}`}
          description="The SKU code cannot change. To replace a SKU, add a new variant and discontinue this one."
          fields={[
            { name: 'variantName', label: 'Variant name' },
            {
              name: 'attributes',
              label: 'Variant attributes',
              help: 'Name=Value pairs separated by semicolons.',
            },
            { name: 'barcode', label: 'Barcode' },
            { name: 'unitCost', label: 'Unit cost (₹)', type: 'number', min: 0, step: '0.01' },
            { name: 'reorderPoint', label: 'Reorder point', type: 'number', min: 0 },
            {
              name: 'status',
              label: 'Status',
              type: 'select',
              required: true,
              options: [
                { value: 'active', label: 'Active' },
                { value: 'discontinued', label: 'Discontinued' },
              ],
            },
          ]}
          initial={{
            variantName: dialog.sku.variant_name ?? '',
            attributes: attributesToText(dialog.sku.attributes),
            barcode: dialog.sku.barcode ?? '',
            unitCost: fromMinor(dialog.sku.unit_cost_minor),
            reorderPoint: dialog.sku.reorder_point,
            status: dialog.sku.status,
          }}
          submitLabel="Save variant"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await patch(`/api/v1/skus/${dialog.sku.id}`, {
              variantName: v.variantName,
              attributes: textToAttributes(v.attributes),
              barcode: v.barcode,
              clearBarcode: !v.barcode,
              unitCostMinor: toMinor(v.unitCost),
              reorderPoint: v.reorderPoint,
              status: v.status,
            });
            setDialog(null);
            app.toast('Variant saved');
            onSaved(true);
          }}
        />
      ) : null}
      {dialog?.kind === 'price' ? (
        <FormDialog
          title={`Set a price for ${dialog.sku.sku_code}`}
          description="The new price is added to the history. Leave the date empty to apply it now."
          fields={[
            {
              name: 'kind',
              label: 'Which price',
              type: 'select',
              required: true,
              options: [
                { value: 'base', label: 'Base selling price (all websites on the central price)' },
                { value: 'mrp', label: 'MRP' },
                { value: 'business', label: 'Price for one business' },
              ],
            },
            {
              name: 'businessId',
              label: 'Business (for a business price)',
              type: 'select',
              options: optionsFrom(businesses),
            },
            { name: 'amount', label: 'Amount (₹)', type: 'number', min: 0, step: '0.01', required: true },
            { name: 'effectiveFrom', label: 'Effective from', type: 'date' },
            { name: 'reason', label: 'Reason' },
          ]}
          submitLabel="Add price"
          onClose={() => setDialog(null)}
          onSubmit={async (v) => {
            await post(`/api/v1/skus/${dialog.sku.id}/prices`, {
              kind: v.kind,
              businessId: v.kind === 'business' ? v.businessId : undefined,
              amountMinor: toMinor(v.amount),
              effectiveFrom: v.effectiveFrom
                ? new Date(`${v.effectiveFrom}T00:00:00+05:30`).toISOString()
                : undefined,
              reason: v.reason,
            });
            setDialog(null);
            app.toast('Price added');
            onSaved(true);
          }}
        />
      ) : null}
    </>
  );
}

// ---- Images --------------------------------------------------------------------------------------------------------

function ImagesTab({
  data,
  readOnly,
  onSaved,
}: {
  data: any;
  readOnly: boolean;
  onSaved: (next?: any) => void;
}) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [altFor, setAltFor] = useState<any | null>(null);
  const product = data.product;

  async function upload(files: File[]) {
    if (!files.length) return;
    setBusy(true);
    setError(null);
    try {
      for (const file of files) {
        if (file.size > 5 * 1024 * 1024) throw new Error(`${file.name} is larger than 5 MB`);
        await post(`/api/v1/products/${product.id}/media`, {
          fileName: file.name,
          dataBase64: await readFileAsBase64(file),
        });
      }
      app.toast(files.length === 1 ? 'Image added' : `${files.length} images added`);
      onSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function change(mediaId: string, body: Record<string, unknown>, message: string) {
    setError(null);
    try {
      await patch(`/api/v1/media/${mediaId}`, body);
      app.toast(message);
      onSaved(true);
    } catch (err) {
      setError(err);
    }
  }

  return (
    <>
      <div className="tab-head">
        <p className="muted">
          PNG, JPEG or WebP, up to 5 MB each. The main image is shown first on every website. Image addresses
          never change, so removing an image does not break pages already showing it.
        </p>
        {readOnly ? null : (
          <label className={`btn btn-primary file-button${busy ? ' is-busy' : ''}`}>
            {busy ? 'Uploading…' : 'Upload images'}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              disabled={busy}
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []) as File[];
                e.target.value = '';
                void upload(files);
              }}
            />
          </label>
        )}
      </div>
      <ErrorNote error={error} />
      {data.media.length === 0 ? (
        <Empty title="No images yet" hint="Upload the main product photo first." />
      ) : (
        <ol className="media-grid">
          {data.media.map((m: any, index: number) => (
            <li key={m.id} className={`media-card${m.is_primary ? ' is-primary' : ''}`}>
              <img src={m.url} alt={m.alt_text ?? ''} loading="lazy" />
              <div className="media-info">
                {m.is_primary ? <Badge value="active" label="Main image" /> : null}
                <span className="muted">
                  {m.width && m.height ? `${m.width} × ${m.height}` : ''} {n(Math.round(m.bytes / 1024))} KB
                </span>
                <span>{m.alt_text ? `Alt text: ${m.alt_text}` : 'No alt text'}</span>
              </div>
              {readOnly ? null : (
                <div className="media-actions">
                  {m.is_primary ? null : (
                    <Button
                      kind="quiet"
                      onClick={() => void change(m.id, { primary: true }, 'Main image changed')}
                    >
                      Make main image
                    </Button>
                  )}
                  <Button
                    kind="quiet"
                    disabled={index === 0}
                    onClick={() => void change(m.id, { move: 'earlier' }, 'Moved')}
                  >
                    Move earlier
                  </Button>
                  <Button
                    kind="quiet"
                    disabled={index === data.media.length - 1}
                    onClick={() => void change(m.id, { move: 'later' }, 'Moved')}
                  >
                    Move later
                  </Button>
                  <Button kind="quiet" onClick={() => setAltFor(m)}>
                    Alt text
                  </Button>
                  <Button
                    kind="quiet"
                    onClick={async () => {
                      try {
                        await post(`/api/v1/media/${m.id}/remove`);
                        app.toast('Image removed');
                        onSaved(true);
                      } catch (err) {
                        setError(err);
                      }
                    }}
                  >
                    Remove
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {altFor ? (
        <FormDialog
          title="Alt text"
          description="Describes the image for people using screen readers and for search engines."
          fields={[{ name: 'altText', label: 'Alt text', placeholder: 'Jar of lychee iron gummies, front' }]}
          initial={{ altText: altFor.alt_text ?? '' }}
          submitLabel="Save alt text"
          onClose={() => setAltFor(null)}
          onSubmit={async (v) => {
            await patch(
              `/api/v1/media/${altFor.id}`,
              v.altText ? { altText: v.altText } : { clearAltText: true },
            );
            setAltFor(null);
            app.toast('Alt text saved');
            onSaved(true);
          }}
        />
      ) : null}
    </>
  );
}

// ---- Tax ---------------------------------------------------------------------------------------------------------------

function TaxTab({
  data,
  readOnly,
  onSaved,
}: {
  data: any;
  readOnly: boolean;
  onSaved: (next?: any) => void;
}) {
  const app = useApp();
  const [dialog, setDialog] = useState(false);
  const current = data.tax.current;
  const businesses = app.businesses.filter((b) => b.organization_id === data.product.organization_id);
  return (
    <>
      <p className="note note-warn">
        Tax settings are stored with the date they apply from. Have a chartered accountant review each one
        before invoices use it; reviewed settings are marked below.
      </p>
      {current ? (
        <KeyValues
          items={[
            ['HSN code', current.hsnCode],
            ['GST rate', `${current.gstRateBp / 100}%`],
            [
              'Applies from',
              current.effectiveFrom ? day(current.effectiveFrom) : 'Before dated tax settings',
            ],
            ['Reviewed', current.reviewed ? 'Yes' : 'Not yet'],
          ]}
        />
      ) : (
        <Empty title="No tax setting yet" />
      )}
      <div className="tab-head">
        <span />
        <span className="row-actions">
          {current?.id && !current.reviewed && app.can('catalog.tax_review') ? (
            <Button
              onClick={async () => {
                await post(`/api/v1/tax-rates/${current.id}/review`, {});
                app.toast('Marked as reviewed');
                onSaved(true);
              }}
            >
              Mark current setting as reviewed
            </Button>
          ) : null}
          {readOnly ? null : (
            <Button kind="primary" onClick={() => setDialog(true)}>
              Add tax setting
            </Button>
          )}
        </span>
      </div>
      <Table
        rows={data.tax.history}
        empty={<Empty title="No dated tax settings" />}
        columns={[
          { key: 'effective_from', label: 'From', render: (r: any) => day(r.effective_from) },
          {
            key: 'business_name',
            label: 'Applies to',
            render: (r: any) => r.business_name ?? 'All businesses',
          },
          { key: 'hsn_code', label: 'HSN' },
          { key: 'gst_rate_bp', label: 'GST', align: 'right', render: (r: any) => `${r.gst_rate_bp / 100}%` },
          { key: 'note', label: 'Note' },
          {
            key: 'reviewed_at',
            label: 'Reviewed',
            render: (r: any) =>
              r.reviewed_at ? `${r.reviewed_by_name ?? 'Yes'}, ${day(r.reviewed_at)}` : 'Not yet',
          },
        ]}
      />
      {dialog ? (
        <FormDialog
          title="Add tax setting"
          description="A new setting never changes an old one; it applies from its date onwards."
          fields={[
            { name: 'hsnCode', label: 'HSN code', required: true, placeholder: '21069099' },
            { name: 'gstRate', label: 'GST rate (%)', type: 'number', min: 0, step: '0.01', required: true },
            { name: 'effectiveFrom', label: 'Applies from', type: 'date', help: 'Leave empty for today.' },
            {
              name: 'businessId',
              label: 'Only for this business',
              type: 'select',
              options: optionsFrom(businesses),
              help: 'For a business with its own GST registration or treatment.',
            },
            { name: 'note', label: 'Note' },
          ]}
          submitLabel="Add tax setting"
          onClose={() => setDialog(false)}
          onSubmit={async (v) => {
            await post(`/api/v1/products/${data.product.id}/tax`, {
              hsnCode: v.hsnCode,
              gstRateBp: Math.round(Number(v.gstRate) * 100),
              effectiveFrom: v.effectiveFrom
                ? new Date(`${v.effectiveFrom}T00:00:00+05:30`).toISOString()
                : undefined,
              businessId: v.businessId,
              note: v.note,
            });
            setDialog(false);
            app.toast('Tax setting added');
            onSaved(true);
          }}
        />
      ) : null}
    </>
  );
}

// ---- Websites ----------------------------------------------------------------------------------------------------------

const POLICIES: Record<string, string> = {
  central: 'Central price',
  business: 'Business price',
  website: 'Website sets its own price',
};

function WebsitesTab({
  data,
  readOnly,
  onSaved,
}: {
  data: any;
  readOnly: boolean;
  onSaved: (next?: any) => void;
}) {
  const app = useApp();
  const [settings, setSettings] = useState<any | null>(null);
  const [error, setError] = useState<unknown>(null);
  const canPublish = app.can('catalog.publish') && !readOnly;

  async function publish(row: any, state: 'published' | 'unpublished', extra: Record<string, unknown> = {}) {
    setError(null);
    try {
      await post(`/api/v1/products/${data.product.id}/publications`, {
        channelId: row.channelId,
        state,
        ...extra,
      });
      app.toast(
        state === 'published' ? `Published to ${row.channelName}` : `Unpublished from ${row.channelName}`,
      );
      onSaved(true);
    } catch (err) {
      setError(err);
      throw err;
    }
  }

  return (
    <>
      <p className="note note-info">
        Publishing is recorded now. Websites start receiving the product automatically once the sync engine is
        switched on in Phase 2; until then each row shows <em>Waiting for sync</em>.
      </p>
      <ErrorNote error={error} />
      <Table
        rows={data.publications}
        rowKey="channelId"
        empty={
          <Empty
            title="No websites can sell this product"
            hint="Its business has no connected website yet."
          />
        }
        columns={[
          {
            key: 'channelName',
            label: 'Website',
            render: (r: any) => (
              <span>
                {r.channelName}
                <small className="muted block">{r.businessName}</small>
              </span>
            ),
          },
          { key: 'state', label: 'State', render: (r: any) => <Badge value={r.state} /> },
          {
            key: 'pricePolicy',
            label: 'Price',
            render: (r: any) => POLICIES[r.pricePolicy] ?? r.pricePolicy,
          },
          {
            key: 'stockBuffer',
            label: 'Stock shown',
            render: (r: any) =>
              `${r.stockBuffer ? `keep ${n(r.stockBuffer)} back` : 'all available'}${
                r.maxDisplayQty !== null ? `, at most ${n(r.maxDisplayQty)}` : ''
              }`,
          },
          {
            key: 'syncStatus',
            label: 'Sync',
            render: (r: any) =>
              r.syncStatus ? (
                <Badge
                  value={r.syncStatus}
                  label={r.syncStatus === 'waiting' ? 'Waiting for sync' : undefined}
                />
              ) : (
                '–'
              ),
          },
          {
            key: 'actions',
            label: '',
            render: (r: any) =>
              canPublish ? (
                <span className="row-actions">
                  {r.state === 'published' ? (
                    <Button
                      kind="quiet"
                      onClick={() => void publish(r, 'unpublished').catch(() => undefined)}
                    >
                      Unpublish
                    </Button>
                  ) : (
                    <Button
                      kind="secondary"
                      disabled={data.product.status !== 'active'}
                      title={
                        data.product.status !== 'active' ? 'Only active products can be published' : undefined
                      }
                      onClick={() => void publish(r, 'published').catch(() => undefined)}
                    >
                      Publish
                    </Button>
                  )}
                  <Button kind="quiet" onClick={() => setSettings(r)}>
                    Settings
                  </Button>
                </span>
              ) : null,
          },
        ]}
      />
      {settings ? (
        <FormDialog
          title={`${data.product.name} on ${settings.channelName}`}
          fields={[
            {
              name: 'pricePolicy',
              label: 'Price on this website',
              type: 'select',
              required: true,
              options: Object.entries(POLICIES).map(([value, label]) => ({ value, label })),
              help: 'Central uses the base price. Business uses the price set for this website’s business. Website keeps the website’s own price.',
            },
            {
              name: 'stockBuffer',
              label: 'Units to keep back',
              type: 'number',
              min: 0,
              help: 'The website sees available stock minus this number.',
            },
            {
              name: 'maxDisplayQty',
              label: 'Most units to show',
              type: 'number',
              min: 0,
              help: 'Leave empty for no limit.',
            },
          ]}
          initial={{
            pricePolicy: settings.pricePolicy,
            stockBuffer: settings.stockBuffer,
            maxDisplayQty: settings.maxDisplayQty ?? '',
          }}
          submitLabel="Save settings"
          onClose={() => setSettings(null)}
          onSubmit={async (v) => {
            await publish(settings, settings.state, {
              pricePolicy: v.pricePolicy,
              stockBuffer: v.stockBuffer ?? 0,
              maxDisplayQty: v.maxDisplayQty,
              clearMaxDisplayQty: v.maxDisplayQty === undefined,
            });
            setSettings(null);
          }}
        />
      ) : null}
    </>
  );
}

// ---- History -------------------------------------------------------------------------------------------------------------

const SOURCES: Record<string, string> = {
  ueop: 'UEOP',
  website: 'Website',
  import: 'CSV import',
  system: 'System',
};

function HistoryTab({ productId, version }: { productId: string; version: number }) {
  const versions = useLoad(() => get(`/api/v1/products/${productId}/versions`), [productId, version]);
  const [selected, setSelected] = useState<number | null>(null);
  const snapshot = useLoad(
    () => (selected ? get(`/api/v1/products/${productId}/versions/${selected}`) : Promise.resolve(null)),
    [selected],
  );
  return (
    <>
      <p className="muted">
        Every saved change is a version with a full copy of the product as websites receive it (unit costs are
        never included). Select a version to see that copy.
      </p>
      <ErrorNote error={versions.error} />
      <Table
        rows={versions.data?.items ?? []}
        rowKey="version"
        onRowClick={(r: any) => setSelected(selected === r.version ? null : r.version)}
        empty={<Empty title="No versions recorded yet" />}
        columns={[
          { key: 'version', label: 'Version', align: 'right' },
          { key: 'summary', label: 'Change' },
          {
            key: 'source',
            label: 'Source',
            render: (r: any) =>
              r.channel_code ? `Website ${r.channel_code}` : (SOURCES[r.source] ?? humanize(r.source)),
          },
          { key: 'actor_name', label: 'By', render: (r: any) => r.actor_name ?? humanize(r.actor_type) },
          {
            key: 'created_at',
            label: 'When',
            render: (r: any) => `${when(r.created_at)} (${ago(r.created_at)})`,
          },
        ]}
      />
      {selected && snapshot.data ? (
        <div className="subtable">
          <h3>Version {selected}</h3>
          <pre className="json">{JSON.stringify((snapshot.data as any).snapshot, null, 2)}</pre>
        </div>
      ) : null}
    </>
  );
}

// ---- Merge -----------------------------------------------------------------------------------------------------------------

function MergeDialog({
  product,
  onClose,
  onMerged,
}: {
  product: any;
  onClose: () => void;
  onMerged: (id: string) => void;
}) {
  const candidates = useLoad(() => get('/api/v1/products'), []);
  const options = (candidates.data?.items ?? [])
    .filter(
      (p: any) =>
        p.id !== product.id &&
        p.organization_id === product.organization_id &&
        (p.owner_business_id ?? null) === (product.owner_business_id ?? null),
    )
    .map((p: any) => ({ value: p.id, label: `${p.product_code} ${p.name}` }));
  if (candidates.loading) return null;
  return (
    <FormDialog
      title={`Merge ${product.product_code} into another product`}
      description="Use this when the same physical product was entered twice. Its variants, images and website settings move to the product you choose, and this one is archived with a link to it. SKU codes, orders and stock history do not change."
      fields={[
        { name: 'intoProductId', label: 'Keep this product', type: 'select', required: true, options },
        { name: 'reason', label: 'Reason', required: true },
      ]}
      submitLabel="Merge products"
      onClose={onClose}
      onSubmit={async (v) => {
        const target = await post(`/api/v1/products/${product.id}/merge`, v);
        onMerged(target.product.id);
      }}
    />
  );
}
