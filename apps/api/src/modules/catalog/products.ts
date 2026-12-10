import type { Db } from '../../platform/db.ts';
import { conflict, notFound, unprocessable } from '../../platform/errors.ts';
import { mediaUrl } from '../../platform/media.ts';
import { newId, nowIso } from '../../platform/util.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';

/** Readable, permanent product codes: UEOP-P001, UEOP-P002, … (more digits once past 999). */
export const PRODUCT_CODE_PREFIX = 'UEOP-P';

export type PriceKind = 'base' | 'mrp' | 'business';
export type VersionSource = 'ueop' | 'website' | 'import' | 'system';

export interface Specification {
  label: string;
  value: string;
}

export interface ProductRow {
  id: string;
  organization_id: string;
  owner_business_id: string | null;
  product_code: string | null;
  name: string;
  category: string | null;
  category_id: string | null;
  brand: string | null;
  manufacturer: string | null;
  short_description: string | null;
  description: string | null;
  specifications_json: string;
  attributes_json: string;
  hsn_code: string | null;
  gst_rate_bp: number | null;
  track_batches: number;
  track_expiry: number;
  status: 'draft' | 'active' | 'discontinued';
  version: number;
  archived_at: string | null;
  merged_into_product_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface SkuRow {
  id: string;
  organization_id: string;
  product_id: string;
  sku_code: string;
  variant_name: string | null;
  barcode: string | null;
  uom: string;
  unit_cost_minor: number;
  reorder_point: number;
  status: string;
  attributes_json: string;
  sort_order: number;
}

export interface CurrentPrices {
  base: number | null;
  mrp: number | null;
  business: Record<string, number>;
}

/** The product as every website will receive it. Unit cost and internal settings are deliberately absent. */
export interface ProductSnapshot {
  productId: string;
  productCode: string | null;
  version: number;
  status: string;
  name: string;
  brand: string | null;
  manufacturer: string | null;
  category: { id: string; name: string; path: string } | null;
  shortDescription: string | null;
  description: string | null;
  specifications: Specification[];
  attributes: Record<string, string>;
  tax: { hsnCode: string; gstRateBp: number; effectiveFrom: string; reviewed: boolean } | null;
  skus: Array<{
    skuCode: string;
    variantName: string | null;
    attributes: Record<string, string>;
    barcode: string | null;
    uom: string;
    status: string;
    prices: { baseMinor: number | null; mrpMinor: number | null; currency: 'INR' };
    scheduledPrices: Array<{ kind: 'base' | 'mrp'; amountMinor: number; effectiveFrom: string }>;
  }>;
  images: Array<{ url: string; altText: string | null; primary: boolean; skuCode: string | null }>;
}

export function parseJsonColumn<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** Lower case, single spaces, no punctuation: "Iron + Folic  Gummies" and "iron folic gummies" compare equal. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function formatProductCode(n: number): string {
  return `${PRODUCT_CODE_PREFIX}${String(n).padStart(3, '0')}`;
}

export class CatalogService {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  // ---- Codes ------------------------------------------------------------------------------------------------

  nextProductCode(): string {
    const row = this.db.get<{ n: number | null }>(
      `SELECT MAX(CAST(SUBSTR(product_code, ${PRODUCT_CODE_PREFIX.length + 1}) AS INTEGER)) AS n
         FROM products WHERE product_code LIKE '${PRODUCT_CODE_PREFIX}%'`,
    );
    return formatProductCode((row?.n ?? 0) + 1);
  }

  /** Gives every product created before codes existed a code, oldest first. Safe to run on every start. */
  ensureProductCodes(): number {
    const missing = this.db.all<{ id: string }>(
      'SELECT id FROM products WHERE product_code IS NULL ORDER BY created_at, id',
    );
    if (!missing.length) return 0;
    this.db.tx(() => {
      for (const product of missing) {
        this.db.run(
          'UPDATE products SET product_code = ? WHERE id = ? AND product_code IS NULL',
          this.nextProductCode(),
          product.id,
        );
      }
    });
    return missing.length;
  }

  // ---- Reading ------------------------------------------------------------------------------------------------

  product(productId: string): ProductRow | undefined {
    return this.db.get<ProductRow>('SELECT * FROM products WHERE id = ?', productId);
  }

  skus(productId: string): SkuRow[] {
    return this.db.all<SkuRow>(
      'SELECT * FROM skus WHERE product_id = ? ORDER BY sort_order, sku_code',
      productId,
    );
  }

  category(categoryId: string | null): { id: string; name: string; path: string } | null {
    if (!categoryId) return null;
    const row = this.db.get<{ id: string; name: string; parent_id: string | null }>(
      'SELECT id, name, parent_id FROM categories WHERE id = ?',
      categoryId,
    );
    if (!row) return null;
    const names = [row.name];
    let parent = row.parent_id;
    for (let depth = 0; parent && depth < 10; depth++) {
      const up = this.db.get<{ name: string; parent_id: string | null }>(
        'SELECT name, parent_id FROM categories WHERE id = ?',
        parent,
      );
      if (!up) break;
      names.unshift(up.name);
      parent = up.parent_id;
    }
    return { id: row.id, name: row.name, path: names.join(' / ') };
  }

  /** Unique key for a category within its organization: "nutraceuticals/gummies". */
  categoryKey(name: string, parentId: string | null): string {
    const own = normalizeName(name).replace(/ /g, '-');
    if (!parentId) return own;
    const parent = this.db.get<{ path_key: string }>(
      'SELECT path_key FROM categories WHERE id = ?',
      parentId,
    );
    if (!parent) throw notFound('Parent category');
    return `${parent.path_key}/${own}`;
  }

  createCategory(
    organizationId: string,
    name: string,
    parentId: string | null,
    actor: Actor,
    sortOrder = 0,
  ): string {
    const pathKey = this.categoryKey(name, parentId);
    if (
      this.db.get(
        'SELECT 1 FROM categories WHERE organization_id = ? AND path_key = ?',
        organizationId,
        pathKey,
      )
    )
      throw conflict('duplicate_category', `The category "${name}" already exists there`);
    const id = newId();
    const now = nowIso();
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO categories (id, organization_id, parent_id, name, path_key, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        organizationId,
        parentId,
        name,
        pathKey,
        sortOrder,
        now,
        now,
      );
      writeAudit(this.db, actor, {
        action: 'category.created',
        organizationId,
        entityType: 'category',
        entityId: id,
        details: { name, parentId },
      });
    });
    return id;
  }

  /** "Nutraceuticals / Gummies" → the subcategory's id, creating either level when missing (CSV import). */
  ensureCategoryPath(organizationId: string, path: string, actor: Actor): string {
    const parts = path
      .split(/\s*[/>]\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (!parts.length || parts.length > 2)
      throw unprocessable(
        'invalid_category',
        'A category path has one or two levels, e.g. "Nutraceuticals / Gummies"',
      );
    let parentId: string | null = null;
    for (const name of parts) {
      if (name.length > 100)
        throw unprocessable('invalid_category', 'Category names are at most 100 characters');
      const key = this.categoryKey(name, parentId);
      const existing: { id: string } | undefined = this.db.get<{ id: string }>(
        'SELECT id FROM categories WHERE organization_id = ? AND path_key = ?',
        organizationId,
        key,
      );
      parentId = existing?.id ?? this.createCategory(organizationId, name, parentId, actor);
    }
    return parentId!;
  }

  // ---- Prices -------------------------------------------------------------------------------------------------

  currentPrices(skuId: string, at = nowIso()): CurrentPrices {
    const rows = this.db.all<{ kind: PriceKind; business_id: string | null; amount_minor: number }>(
      `SELECT p.kind, p.business_id, p.amount_minor FROM sku_prices p
        WHERE p.sku_id = ? AND p.effective_from <= ?
          AND NOT EXISTS (
            SELECT 1 FROM sku_prices q
             WHERE q.sku_id = p.sku_id AND q.kind = p.kind AND q.business_id IS p.business_id
               AND q.effective_from <= ? AND (q.effective_from > p.effective_from
                 OR (q.effective_from = p.effective_from AND q.created_at > p.created_at)))`,
      skuId,
      at,
      at,
    );
    const prices: CurrentPrices = { base: null, mrp: null, business: {} };
    for (const row of rows) {
      if (row.kind === 'business' && row.business_id) prices.business[row.business_id] = row.amount_minor;
      else if (row.kind === 'base') prices.base = row.amount_minor;
      else if (row.kind === 'mrp') prices.mrp = row.amount_minor;
    }
    return prices;
  }

  scheduledPrices(skuId: string, at = nowIso()) {
    return this.db.all<{
      kind: PriceKind;
      business_id: string | null;
      amount_minor: number;
      effective_from: string;
    }>(
      `SELECT kind, business_id, amount_minor, effective_from FROM sku_prices
        WHERE sku_id = ? AND effective_from > ? ORDER BY effective_from`,
      skuId,
      at,
    );
  }

  priceHistory(skuId: string) {
    return this.db.all(
      `SELECT p.id, p.kind, p.business_id, b.name AS business_name, p.amount_minor, p.currency, p.effective_from,
              p.reason, p.created_at, u.display_name AS created_by_name
         FROM sku_prices p LEFT JOIN businesses b ON b.id = p.business_id LEFT JOIN users u ON u.id = p.created_by
        WHERE p.sku_id = ? ORDER BY p.effective_from DESC, p.created_at DESC`,
      skuId,
    );
  }

  /**
   * Adds a price to the history. Selling prices may never exceed the MRP in force on the same date, and an MRP may
   * not drop below a selling price already set (Indian Legal Metrology rules: nothing sells above MRP).
   */
  addPrice(
    sku: { id: string },
    input: {
      kind: PriceKind;
      businessId?: string | null;
      amountMinor: number;
      effectiveFrom: string;
      reason?: string;
    },
    actor: Actor,
  ): string {
    const at = input.effectiveFrom;
    const current = this.currentPrices(sku.id, at);
    if (input.kind === 'mrp') {
      const selling = [current.base, ...Object.values(current.business)].filter(
        (p): p is number => p !== null,
      );
      const highest = selling.length ? Math.max(...selling) : null;
      if (highest !== null && input.amountMinor < highest)
        throw unprocessable(
          'price_above_mrp',
          `The MRP cannot be below a selling price already set (₹${(highest / 100).toFixed(2)})`,
        );
    } else if (current.mrp !== null && input.amountMinor > current.mrp) {
      throw unprocessable(
        'price_above_mrp',
        `The price cannot be above the MRP (₹${(current.mrp / 100).toFixed(2)})`,
      );
    }
    const id = newId();
    this.db.run(
      `INSERT INTO sku_prices (id, sku_id, kind, business_id, amount_minor, currency, effective_from, reason, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?)`,
      id,
      sku.id,
      input.kind,
      input.kind === 'business' ? (input.businessId ?? null) : null,
      input.amountMinor,
      input.effectiveFrom,
      input.reason ?? null,
      actor.id,
      nowIso(),
    );
    return id;
  }

  // ---- Tax ----------------------------------------------------------------------------------------------------

  currentTax(productId: string, businessId: string | null = null, at = nowIso()) {
    type TaxRow = {
      id: string;
      business_id: string | null;
      hsn_code: string;
      gst_rate_bp: number;
      effective_from: string;
      reviewed_at: string | null;
    };
    const pick = (business: string | null) =>
      this.db.get<TaxRow>(
        `SELECT id, business_id, hsn_code, gst_rate_bp, effective_from, reviewed_at FROM product_tax_rates
          WHERE product_id = ? AND business_id IS ? AND effective_from <= ?
          ORDER BY effective_from DESC, created_at DESC LIMIT 1`,
        productId,
        business,
        at,
      );
    return (businessId ? pick(businessId) : undefined) ?? pick(null);
  }

  taxHistory(productId: string) {
    return this.db.all(
      `SELECT t.id, t.business_id, b.name AS business_name, t.hsn_code, t.gst_rate_bp, t.effective_from, t.note,
              t.created_at, cu.display_name AS created_by_name, t.reviewed_at, ru.display_name AS reviewed_by_name
         FROM product_tax_rates t LEFT JOIN businesses b ON b.id = t.business_id
         LEFT JOIN users cu ON cu.id = t.created_by LEFT JOIN users ru ON ru.id = t.reviewed_by
        WHERE t.product_id = ? ORDER BY t.effective_from DESC, t.created_at DESC`,
      productId,
    );
  }

  addTax(
    product: { id: string },
    input: {
      hsnCode: string;
      gstRateBp: number;
      effectiveFrom: string;
      businessId?: string | null;
      note?: string;
    },
    actor: Actor,
  ): string {
    const id = newId();
    this.db.run(
      `INSERT INTO product_tax_rates (id, product_id, business_id, hsn_code, gst_rate_bp, effective_from, note, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      product.id,
      input.businessId ?? null,
      input.hsnCode,
      input.gstRateBp,
      input.effectiveFrom,
      input.note ?? null,
      actor.id,
      nowIso(),
    );
    this.syncLegacyTaxColumns(product.id);
    return id;
  }

  /** Keeps products.hsn_code and gst_rate_bp equal to the organization-wide rate in force, for older reports. */
  syncLegacyTaxColumns(productId: string): void {
    const tax = this.currentTax(productId);
    if (tax)
      this.db.run(
        'UPDATE products SET hsn_code = ?, gst_rate_bp = ? WHERE id = ?',
        tax.hsn_code,
        tax.gst_rate_bp,
        productId,
      );
  }

  // ---- Snapshots and versions -------------------------------------------------------------------------------

  snapshot(productId: string): ProductSnapshot {
    const product = this.product(productId);
    if (!product) throw new Error(`Product ${productId} not found`);
    const skus = this.skus(productId);
    const skuCodes = new Map(skus.map((k) => [k.id, k.sku_code]));
    const tax = this.currentTax(productId);
    const legacyTax =
      !tax && product.hsn_code && product.gst_rate_bp !== null
        ? {
            hsnCode: product.hsn_code,
            gstRateBp: product.gst_rate_bp,
            effectiveFrom: product.created_at,
            reviewed: false,
          }
        : null;
    return {
      productId: product.id,
      productCode: product.product_code,
      version: product.version,
      status: product.status,
      name: product.name,
      brand: product.brand,
      manufacturer: product.manufacturer,
      category: this.category(product.category_id),
      shortDescription: product.short_description,
      description: product.description,
      specifications: parseJsonColumn<Specification[]>(product.specifications_json, []),
      attributes: parseJsonColumn<Record<string, string>>(product.attributes_json, {}),
      tax: tax
        ? {
            hsnCode: tax.hsn_code,
            gstRateBp: tax.gst_rate_bp,
            effectiveFrom: tax.effective_from,
            reviewed: Boolean(tax.reviewed_at),
          }
        : legacyTax,
      skus: skus.map((sku) => {
        const prices = this.currentPrices(sku.id);
        return {
          skuCode: sku.sku_code,
          variantName: sku.variant_name,
          attributes: parseJsonColumn<Record<string, string>>(sku.attributes_json, {}),
          barcode: sku.barcode,
          uom: sku.uom,
          status: sku.status,
          prices: { baseMinor: prices.base, mrpMinor: prices.mrp, currency: 'INR' as const },
          scheduledPrices: this.scheduledPrices(sku.id)
            .filter((p) => p.kind !== 'business')
            .map((p) => ({
              kind: p.kind as 'base' | 'mrp',
              amountMinor: p.amount_minor,
              effectiveFrom: p.effective_from,
            })),
        };
      }),
      images: this.db
        .all<{ file_name: string; alt_text: string | null; is_primary: number; sku_id: string | null }>(
          `SELECT file_name, alt_text, is_primary, sku_id FROM product_media
            WHERE product_id = ? AND removed_at IS NULL ORDER BY is_primary DESC, sort_order, created_at`,
          productId,
        )
        .map((m) => ({
          url: mediaUrl(m.file_name),
          altText: m.alt_text,
          primary: Boolean(m.is_primary),
          skuCode: m.sku_id ? (skuCodes.get(m.sku_id) ?? null) : null,
        })),
    };
  }

  private insertVersion(
    productId: string,
    version: number,
    changedFields: string[],
    summary: string,
    source: VersionSource,
    actor: Actor,
    channelId: string | null,
  ): void {
    this.db.run(
      `INSERT INTO product_versions (id, product_id, version, snapshot_json, changed_fields_json, summary, source, channel_id,
         actor_type, actor_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      productId,
      version,
      JSON.stringify(this.snapshot(productId)),
      JSON.stringify(changedFields),
      summary,
      source,
      channelId,
      actor.type,
      actor.id,
      nowIso(),
    );
  }

  /** The first snapshot of a product, taken when it is created (or before its first change, for older products). */
  recordInitialVersion(productId: string, actor: Actor, source: VersionSource, summary: string): void {
    const product = this.product(productId)!;
    if (this.db.get('SELECT 1 FROM product_versions WHERE product_id = ?', productId)) return;
    this.insertVersion(productId, product.version, [], summary, source, actor, null);
  }

  /**
   * Applies a change and records it as a new version with a full snapshot. Call inside a transaction.
   * `change` performs the writes; nothing is recorded when it reports no change.
   */
  changeProduct(
    productId: string,
    opts: {
      fields: string[];
      summary: string;
      actor: Actor;
      source?: VersionSource;
      channelId?: string | null;
    },
    change: () => void,
  ): number {
    this.recordInitialVersion(productId, opts.actor, 'system', 'Version before the first recorded change');
    change();
    if (!opts.fields.length) return this.product(productId)!.version;
    this.db.run(
      'UPDATE products SET version = version + 1, updated_at = ? WHERE id = ?',
      nowIso(),
      productId,
    );
    const version = this.product(productId)!.version;
    this.insertVersion(
      productId,
      version,
      opts.fields,
      opts.summary,
      opts.source ?? 'ueop',
      opts.actor,
      opts.channelId ?? null,
    );
    return version;
  }

  // ---- Duplicates ---------------------------------------------------------------------------------------------

  similarProducts(organizationId: string, name: string, excludeId?: string) {
    const key = normalizeName(name);
    return this.db
      .all<{ id: string; product_code: string | null; name: string; status: string }>(
        `SELECT id, product_code, name, status FROM products
          WHERE organization_id = ? AND merged_into_product_id IS NULL AND id IS NOT ?`,
        organizationId,
        excludeId ?? null,
      )
      .filter((p) => normalizeName(p.name) === key);
  }

  /** Groups of live products in one organization whose names match once normalized. */
  duplicateGroups(organizationIds: string[] | null) {
    const rows = this.db.all<{
      id: string;
      organization_id: string;
      product_code: string | null;
      name: string;
      status: string;
    }>(
      `SELECT id, organization_id, product_code, name, status FROM products
        WHERE merged_into_product_id IS NULL AND status <> 'discontinued'
        ${organizationIds ? `AND organization_id IN (${organizationIds.map(() => '?').join(',') || "''"})` : ''}`,
      ...(organizationIds ?? []),
    );
    const groups = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = `${row.organization_id}|${normalizeName(row.name)}`;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return [...groups.values()].filter((g) => g.length > 1);
  }
}
