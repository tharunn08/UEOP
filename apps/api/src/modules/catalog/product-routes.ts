import { badRequest, conflict, notFound, unprocessable } from '../../platform/errors.ts';
import type { Ctx, Router } from '../../platform/http.ts';
import { MAX_IMAGE_BYTES, mediaUrl, storeImage } from '../../platform/media.ts';
import { newId, nowIso } from '../../platform/util.ts';
import { parse, v, type Validator } from '../../platform/validate.ts';
import { writeAudit } from '../audit/audit.ts';
import type { Permission } from '../identity/permissions.ts';
import { actorOf, mustGet, userOf, type Services } from '../shared.ts';
import { normalizeName, parseJsonColumn, type ProductRow, type SkuRow } from './products.ts';
import { catalogOrgs, productFilter } from './routes.ts';

// ---- Shared validators ------------------------------------------------------------------------------------

/** A flat map of short text values, e.g. variant attributes { "Flavour": "Lychee", "Pack": "60 gummies" }. */
export function stringMap(maxEntries = 40): Validator<Record<string, string>> {
  return (value, path) => {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw badRequest(`${path} must be an object`);
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > maxEntries) throw badRequest(`${path} may have at most ${maxEntries} entries`);
    const out: Record<string, string> = {};
    for (const [rawKey, rawValue] of entries) {
      const key = rawKey.trim();
      if (!key || key.length > 60) throw badRequest(`${path} keys must be 1 to 60 characters`);
      const text = typeof rawValue === 'number' ? String(rawValue) : rawValue;
      if (typeof text !== 'string' || text.trim().length > 200)
        throw badRequest(`${path}.${key} must be text of at most 200 characters`);
      if (text.trim()) out[key] = text.trim();
    }
    return out;
  };
}

export const specificationsShape = v.array(
  v.object({ label: v.string({ max: 80 }), value: v.string({ max: 500 }) }),
  { max: 60 },
);

const moneyMinor = v.int({ min: 0, max: 100_000_000_00 });

/** "Flavour=Lychee; Pack=60" → { Flavour: "Lychee", Pack: "60" } (CSV import and export). */
export function parseAttributeText(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text) return out;
  for (const part of text.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) {
      if (part.trim()) throw new Error(`Attribute "${part.trim()}" must look like Name=Value`);
      continue;
    }
    out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return stringMap()(out, 'attributes');
}

export function attributeText(json: string): string {
  return Object.entries(parseJsonColumn<Record<string, string>>(json, {}))
    .map(([k, value]) => `${k}=${value}`)
    .join('; ');
}

/** CSV cell with quoting, and a leading apostrophe on anything a spreadsheet would run as a formula. */
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// ---- Routes -----------------------------------------------------------------------------------------------

export function registerProductMasterRoutes(r: Router, s: Services): void {
  const { db, authz, catalog } = s;

  function loadProduct(ctx: Ctx, id = ctx.params.id!): ProductRow {
    const user = userOf(ctx);
    const filter = productFilter(s, user);
    const product = db.get<ProductRow>(
      `SELECT p.* FROM products p WHERE p.id = ? AND ${filter.sql}`,
      id,
      ...filter.params,
    );
    if (!product) throw notFound('Product');
    return product;
  }

  function requireOn(ctx: Ctx, permission: Permission, product: ProductRow) {
    authz.require(
      userOf(ctx),
      actorOf(ctx),
      permission,
      product.owner_business_id
        ? { businessId: product.owner_business_id }
        : { organizationId: product.organization_id },
    );
  }

  function loadSku(ctx: Ctx, id: string): { sku: SkuRow; product: ProductRow } {
    const sku = db.get<SkuRow>('SELECT * FROM skus WHERE id = ?', id);
    if (!sku) throw notFound('SKU');
    return { sku, product: loadProduct(ctx, sku.product_id) };
  }

  function assertEditable(product: ProductRow) {
    if (product.merged_into_product_id)
      throw conflict('product_merged', 'This product was merged into another product and is read-only');
  }

  /** Channels this product can be offered on: org-wide products anywhere in the organization; otherwise the
   * owning business's channels and those of businesses holding a stock-sharing grant from the owner. */
  function eligibleChannels(product: ProductRow) {
    return db.all<{
      id: string;
      code: string;
      name: string;
      kind: string;
      status: string;
      business_id: string;
      business_name: string;
      outbound_url: string | null;
    }>(
      `SELECT c.id, c.code, c.name, c.kind, c.status, c.business_id, b.name AS business_name, c.outbound_url
         FROM sales_channels c JOIN businesses b ON b.id = c.business_id
        WHERE b.organization_id = ? AND c.kind <> 'manual'
          AND (? IS NULL OR c.business_id = ? OR EXISTS (
                SELECT 1 FROM stock_sharing_grants g WHERE g.owner_business_id = ? AND g.grantee_business_id = c.business_id
                   AND g.status = 'active'))
        ORDER BY b.name, c.name`,
      product.organization_id,
      product.owner_business_id,
      product.owner_business_id,
      product.owner_business_id,
    );
  }

  function detail(productId: string) {
    const product = catalog.product(productId)!;
    const owner = product.owner_business_id
      ? db.get<{ name: string }>('SELECT name FROM businesses WHERE id = ?', product.owner_business_id)
      : null;
    const businessNames = new Map(
      db
        .all<{
          id: string;
          name: string;
        }>('SELECT id, name FROM businesses WHERE organization_id = ?', product.organization_id)
        .map((b) => [b.id, b.name]),
    );
    const skus = catalog.skus(productId).map((sku) => {
      const prices = catalog.currentPrices(sku.id);
      return {
        ...sku,
        attributes: parseJsonColumn<Record<string, string>>(sku.attributes_json, {}),
        prices: {
          baseMinor: prices.base,
          mrpMinor: prices.mrp,
          business: Object.entries(prices.business).map(([businessId, amountMinor]) => ({
            businessId,
            businessName: businessNames.get(businessId) ?? businessId,
            amountMinor,
          })),
        },
        scheduledPrices: catalog.scheduledPrices(sku.id).map((p) => ({
          kind: p.kind,
          businessId: p.business_id,
          businessName: p.business_id ? (businessNames.get(p.business_id) ?? p.business_id) : null,
          amountMinor: p.amount_minor,
          effectiveFrom: p.effective_from,
        })),
      };
    });
    const media = db
      .all<Record<string, unknown> & { file_name: string; sku_id: string | null }>(
        `SELECT m.id, m.sku_id, k.sku_code, m.file_name, m.original_name, m.content_type, m.bytes, m.width, m.height,
                m.alt_text, m.sort_order, m.is_primary, m.created_at
           FROM product_media m LEFT JOIN skus k ON k.id = m.sku_id
          WHERE m.product_id = ? AND m.removed_at IS NULL ORDER BY m.is_primary DESC, m.sort_order, m.created_at`,
        productId,
      )
      .map((m) => ({ ...m, url: mediaUrl(m.file_name) }));
    const publications = eligibleChannels(product).map((channel) => {
      const pub = db.get<Record<string, unknown>>(
        'SELECT * FROM product_publications WHERE product_id = ? AND channel_id = ?',
        productId,
        channel.id,
      );
      return {
        channelId: channel.id,
        channelCode: channel.code,
        channelName: channel.name,
        channelStatus: channel.status,
        businessId: channel.business_id,
        businessName: channel.business_name,
        websiteAddressSet: Boolean(channel.outbound_url),
        state: (pub?.state as string | undefined) ?? 'unpublished',
        pricePolicy: (pub?.price_policy as string | undefined) ?? 'central',
        stockBuffer: (pub?.stock_buffer as number | undefined) ?? 0,
        maxDisplayQty: (pub?.max_display_qty as number | null | undefined) ?? null,
        publishedVersion: (pub?.published_version as number | null | undefined) ?? null,
        syncedVersion: (pub?.synced_version as number | null | undefined) ?? null,
        syncStatus: (pub?.sync_status as string | undefined) ?? null,
        updatedAt: (pub?.updated_at as string | undefined) ?? null,
      };
    });
    const currentTax = catalog.currentTax(productId);
    return {
      product: {
        ...product,
        specifications: parseJsonColumn(product.specifications_json, []),
        attributes: parseJsonColumn(product.attributes_json, {}),
        category: catalog.category(product.category_id),
        owner_business_name: owner?.name ?? null,
        merged_into_product_code: product.merged_into_product_id
          ? (db.get<{ c: string }>(
              'SELECT product_code c FROM products WHERE id = ?',
              product.merged_into_product_id,
            )?.c ?? null)
          : null,
      },
      skus,
      media,
      tax: {
        current: currentTax
          ? {
              id: currentTax.id,
              hsnCode: currentTax.hsn_code,
              gstRateBp: currentTax.gst_rate_bp,
              effectiveFrom: currentTax.effective_from,
              reviewed: Boolean(currentTax.reviewed_at),
            }
          : product.hsn_code
            ? {
                id: null,
                hsnCode: product.hsn_code,
                gstRateBp: product.gst_rate_bp,
                effectiveFrom: null,
                reviewed: false,
              }
            : null,
        history: catalog.taxHistory(productId),
      },
      publications,
      versions: db.get<{ n: number }>(
        'SELECT COUNT(*) n FROM product_versions WHERE product_id = ?',
        productId,
      )!.n,
    };
  }

  // ---- Product detail and edits ------------------------------------------------------------------------------

  r.get('/api/v1/products/:id', (ctx) => detail(loadProduct(ctx).id));

  r.patch('/api/v1/products/:id', (ctx) => {
    const product = loadProduct(ctx);
    requireOn(ctx, 'catalog.manage', product);
    assertEditable(product);
    const input = parse(
      v.object({
        name: v.optional(v.string({ max: 200 })),
        brand: v.optional(v.string({ max: 100 })),
        manufacturer: v.optional(v.string({ max: 200 })),
        categoryId: v.optional(v.string()),
        clearCategory: v.optional(v.bool()),
        shortDescription: v.optional(v.string({ max: 500 })),
        description: v.optional(v.string({ max: 20_000, trim: false })),
        specifications: v.optional(specificationsShape),
        attributes: v.optional(stringMap()),
        status: v.optional(v.oneOf(['draft', 'active'] as const)),
        trackBatches: v.optional(v.bool()),
        trackExpiry: v.optional(v.bool()),
        allowSimilarName: v.optional(v.bool()),
      }),
      ctx.body,
    );
    if (product.status === 'discontinued' && input.status)
      throw conflict('product_archived', 'Restore the product before changing its status');
    if (input.categoryId) {
      const category = mustGet<{ organization_id: string }>(
        db,
        'Category',
        'SELECT organization_id FROM categories WHERE id = ?',
        input.categoryId,
      );
      if (category.organization_id !== product.organization_id)
        throw badRequest('Category belongs to another organization');
    }
    if (input.name && normalizeName(input.name) !== normalizeName(product.name) && !input.allowSimilarName) {
      const similar = catalog.similarProducts(product.organization_id, input.name, product.id);
      if (similar.length)
        throw conflict('possible_duplicate', `A product named "${similar[0]!.name}" already exists`, {
          candidates: similar,
        });
    }
    // Which content fields actually change. Only these create a new version.
    const next: Record<string, unknown> = {
      name: input.name ?? product.name,
      brand: input.brand !== undefined ? input.brand : product.brand,
      manufacturer: input.manufacturer !== undefined ? input.manufacturer : product.manufacturer,
      category_id: input.clearCategory ? null : (input.categoryId ?? product.category_id),
      short_description:
        input.shortDescription !== undefined ? input.shortDescription : product.short_description,
      description: input.description !== undefined ? input.description : product.description,
      specifications_json: input.specifications
        ? JSON.stringify(input.specifications)
        : product.specifications_json,
      attributes_json: input.attributes ? JSON.stringify(input.attributes) : product.attributes_json,
      status: input.status ?? product.status,
    };
    const labels: Record<string, string> = {
      name: 'name',
      brand: 'brand',
      manufacturer: 'manufacturer',
      category_id: 'category',
      short_description: 'shortDescription',
      description: 'description',
      specifications_json: 'specifications',
      attributes_json: 'attributes',
      status: 'status',
    };
    const words: Record<string, string> = {
      name: 'name',
      brand: 'brand',
      manufacturer: 'manufacturer',
      category_id: 'category',
      short_description: 'short description',
      description: 'description',
      specifications_json: 'specifications',
      attributes_json: 'attributes',
      status: 'status',
    };
    const changed = Object.keys(next).filter(
      (key) => (next[key] ?? null) !== ((product as unknown as Record<string, unknown>)[key] ?? null),
    );
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(
        product.id,
        {
          fields: changed.map((k) => labels[k]!),
          summary: `Changed ${changed.map((k) => words[k]).join(', ')}`,
          actor,
        },
        () => {
          if (changed.length) {
            const categoryName = next.category_id ? catalog.category(next.category_id as string)?.name : null;
            db.run(
              `UPDATE products SET name = ?, brand = ?, manufacturer = ?, category_id = ?, category = ?, short_description = ?,
                 description = ?, specifications_json = ?, attributes_json = ?, status = ?, updated_at = ? WHERE id = ?`,
              next.name as string,
              next.brand as string | null,
              next.manufacturer as string | null,
              next.category_id as string | null,
              categoryName ?? (next.category_id ? product.category : null),
              next.short_description as string | null,
              next.description as string | null,
              next.specifications_json as string,
              next.attributes_json as string,
              next.status as string,
              nowIso(),
              product.id,
            );
          }
          if (input.trackBatches !== undefined || input.trackExpiry !== undefined) {
            db.run(
              'UPDATE products SET track_batches = COALESCE(?, track_batches), track_expiry = COALESCE(?, track_expiry) WHERE id = ?',
              input.trackBatches,
              input.trackExpiry,
              product.id,
            );
          }
        },
      );
      if (changed.length || input.trackBatches !== undefined || input.trackExpiry !== undefined)
        writeAudit(db, actor, {
          action: 'product.updated',
          organizationId: product.organization_id,
          businessId: product.owner_business_id,
          entityType: 'product',
          entityId: product.id,
          details: {
            fields: changed.map((k) => labels[k]),
            trackBatches: input.trackBatches,
            trackExpiry: input.trackExpiry,
          },
        });
    });
    return detail(product.id);
  });

  r.post('/api/v1/products/:id/archive', (ctx) => {
    const product = loadProduct(ctx);
    requireOn(ctx, 'catalog.manage', product);
    assertEditable(product);
    const input = parse(v.object({ reason: v.string({ max: 500 }) }), ctx.body);
    if (product.status === 'discontinued')
      throw conflict('already_archived', 'The product is already archived');
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(
        product.id,
        { fields: ['status'], summary: `Archived: ${input.reason}`, actor },
        () => {
          db.run(
            `UPDATE products SET status = 'discontinued', archived_at = ? WHERE id = ?`,
            nowIso(),
            product.id,
          );
          db.run(
            `UPDATE product_publications SET state = 'unpublished', sync_status = 'waiting', updated_by = ?, updated_at = ?
            WHERE product_id = ? AND state = 'published'`,
            actor.id,
            nowIso(),
            product.id,
          );
        },
      );
      writeAudit(db, actor, {
        action: 'product.archived',
        organizationId: product.organization_id,
        businessId: product.owner_business_id,
        entityType: 'product',
        entityId: product.id,
        details: { reason: input.reason },
      });
    });
    return detail(product.id);
  });

  r.post('/api/v1/products/:id/restore', (ctx) => {
    const product = loadProduct(ctx);
    requireOn(ctx, 'catalog.manage', product);
    assertEditable(product);
    if (product.status !== 'discontinued') throw conflict('not_archived', 'The product is not archived');
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(
        product.id,
        { fields: ['status'], summary: 'Restored from archive', actor },
        () => {
          db.run(`UPDATE products SET status = 'active', archived_at = NULL WHERE id = ?`, product.id);
        },
      );
      writeAudit(db, actor, {
        action: 'product.restored',
        organizationId: product.organization_id,
        businessId: product.owner_business_id,
        entityType: 'product',
        entityId: product.id,
      });
    });
    return detail(product.id);
  });

  /**
   * Merges a duplicate product into another: its SKUs, images and website publications move to the target, and the
   * duplicate is archived with a pointer to the target. SKU codes, orders and stock history are untouched.
   */
  r.post('/api/v1/products/:id/merge', (ctx) => {
    const source = loadProduct(ctx);
    const input = parse(v.object({ intoProductId: v.string(), reason: v.string({ max: 500 }) }), ctx.body);
    const target = loadProduct(ctx, input.intoProductId);
    requireOn(ctx, 'catalog.manage', source);
    requireOn(ctx, 'catalog.manage', target);
    assertEditable(source);
    assertEditable(target);
    if (source.id === target.id) throw badRequest('A product cannot be merged into itself');
    if (
      source.organization_id !== target.organization_id ||
      source.owner_business_id !== target.owner_business_id
    )
      throw unprocessable(
        'merge_scope',
        'Only products of the same organization and owning business can be merged',
      );
    const actor = actorOf(ctx);
    const now = nowIso();
    db.tx(() => {
      const moved = catalog.skus(source.id).map((k) => k.sku_code);
      catalog.changeProduct(
        target.id,
        { fields: ['skus', 'images'], summary: `Merged in ${source.product_code} (${source.name})`, actor },
        () => {
          db.run(
            'UPDATE skus SET product_id = ?, updated_at = ? WHERE product_id = ?',
            target.id,
            now,
            source.id,
          );
          db.run(
            'UPDATE product_media SET product_id = ?, is_primary = 0 WHERE product_id = ? AND removed_at IS NULL',
            target.id,
            source.id,
          );
          for (const pub of db.all<{ id: string; channel_id: string }>(
            'SELECT id, channel_id FROM product_publications WHERE product_id = ?',
            source.id,
          )) {
            const exists = db.get(
              'SELECT 1 FROM product_publications WHERE product_id = ? AND channel_id = ?',
              target.id,
              pub.channel_id,
            );
            if (!exists)
              db.run(
                `UPDATE product_publications SET product_id = ?, sync_status = 'waiting', updated_at = ? WHERE id = ?`,
                target.id,
                now,
                pub.id,
              );
            else
              db.run(
                `UPDATE product_publications SET state = 'unpublished', sync_status = 'waiting', updated_at = ? WHERE id = ?`,
                now,
                pub.id,
              );
          }
        },
      );
      catalog.changeProduct(
        source.id,
        {
          fields: ['status', 'skus', 'images'],
          summary: `Merged into ${target.product_code}: ${input.reason}`,
          actor,
        },
        () => {
          db.run(
            `UPDATE products SET status = 'discontinued', archived_at = ?, merged_into_product_id = ? WHERE id = ?`,
            now,
            target.id,
            source.id,
          );
        },
      );
      writeAudit(db, actor, {
        action: 'product.merged',
        organizationId: source.organization_id,
        businessId: source.owner_business_id,
        entityType: 'product',
        entityId: source.id,
        details: { into: target.id, intoCode: target.product_code, skus: moved, reason: input.reason },
      });
    });
    return detail(target.id);
  });

  r.get('/api/v1/products/:id/versions', (ctx) => {
    const product = loadProduct(ctx);
    return {
      items: db.all(
        `SELECT pv.version, pv.summary, pv.changed_fields_json, pv.source, pv.actor_type, u.display_name AS actor_name,
                c.code AS channel_code, pv.created_at
           FROM product_versions pv LEFT JOIN users u ON u.id = pv.actor_id LEFT JOIN sales_channels c ON c.id = pv.channel_id
          WHERE pv.product_id = ? ORDER BY pv.version DESC`,
        product.id,
      ),
    };
  });

  r.get('/api/v1/products/:id/versions/:version', (ctx) => {
    const product = loadProduct(ctx);
    const row = db.get<{ snapshot_json: string } & Record<string, unknown>>(
      'SELECT * FROM product_versions WHERE product_id = ? AND version = ?',
      product.id,
      Number(ctx.params.version),
    );
    if (!row) throw notFound('Version');
    return { ...row, snapshot: JSON.parse(row.snapshot_json), snapshot_json: undefined };
  });

  // ---- Prices -------------------------------------------------------------------------------------------------

  r.get('/api/v1/skus/:id/prices', (ctx) => {
    const { sku } = loadSku(ctx, ctx.params.id!);
    return { items: catalog.priceHistory(sku.id) };
  });

  r.post('/api/v1/skus/:id/prices', (ctx) => {
    const { sku, product } = loadSku(ctx, ctx.params.id!);
    requireOn(ctx, 'catalog.price', product);
    assertEditable(product);
    const input = parse(
      v.object({
        kind: v.oneOf(['base', 'mrp', 'business'] as const),
        businessId: v.optional(v.string()),
        amountMinor: moneyMinor,
        effectiveFrom: v.optional(v.isoDate()),
        reason: v.optional(v.string({ max: 300 })),
      }),
      ctx.body,
    );
    if (input.kind === 'business') {
      if (!input.businessId) throw badRequest('businessId is required for a business price');
      const business = mustGet<{ organization_id: string }>(
        db,
        'Business',
        'SELECT organization_id FROM businesses WHERE id = ?',
        input.businessId,
      );
      if (business.organization_id !== product.organization_id)
        throw badRequest('Business belongs to another organization');
      // A business override is that business's commercial decision: it needs price rights there too.
      authz.require(userOf(ctx), actorOf(ctx), 'catalog.price', { businessId: input.businessId });
    }
    const effectiveFrom = input.effectiveFrom ?? nowIso();
    const actor = actorOf(ctx);
    const label = { base: 'base price', mrp: 'MRP', business: 'business price' }[input.kind];
    db.tx(() => {
      catalog.changeProduct(
        product.id,
        {
          fields: ['prices'],
          summary: `${sku.sku_code} ${label} ₹${(input.amountMinor / 100).toFixed(2)}${
            effectiveFrom > nowIso() ? ` from ${effectiveFrom.slice(0, 10)}` : ''
          }`,
          actor,
        },
        () => {
          catalog.addPrice(
            sku,
            {
              kind: input.kind,
              businessId: input.businessId ?? null,
              amountMinor: input.amountMinor,
              effectiveFrom,
              reason: input.reason,
            },
            actor,
          );
        },
      );
      writeAudit(db, actor, {
        action: 'sku.price_set',
        organizationId: product.organization_id,
        businessId: input.businessId ?? product.owner_business_id,
        entityType: 'sku',
        entityId: sku.id,
        details: { kind: input.kind, amountMinor: input.amountMinor, effectiveFrom, reason: input.reason },
      });
    });
    ctx.status = 201;
    return { prices: catalog.currentPrices(sku.id), history: catalog.priceHistory(sku.id) };
  });

  // ---- Tax ------------------------------------------------------------------------------------------------------

  r.post('/api/v1/products/:id/tax', (ctx) => {
    const product = loadProduct(ctx);
    requireOn(ctx, 'catalog.manage', product);
    assertEditable(product);
    const input = parse(
      v.object({
        hsnCode: v.string({ min: 4, max: 8, pattern: /^[0-9]+$/ }),
        gstRateBp: v.int({ min: 0, max: 10_000 }),
        effectiveFrom: v.optional(v.isoDate()),
        businessId: v.optional(v.string()),
        note: v.optional(v.string({ max: 500 })),
      }),
      ctx.body,
    );
    if (input.businessId) {
      const business = mustGet<{ organization_id: string }>(
        db,
        'Business',
        'SELECT organization_id FROM businesses WHERE id = ?',
        input.businessId,
      );
      if (business.organization_id !== product.organization_id)
        throw badRequest('Business belongs to another organization');
    }
    const actor = actorOf(ctx);
    const effectiveFrom = input.effectiveFrom ?? nowIso();
    db.tx(() => {
      catalog.changeProduct(
        product.id,
        {
          fields: ['tax'],
          summary: `HSN ${input.hsnCode}, GST ${input.gstRateBp / 100}%${input.businessId ? ' (business-specific)' : ''}`,
          actor,
        },
        () => {
          catalog.addTax(product, { ...input, effectiveFrom }, actor);
        },
      );
      writeAudit(db, actor, {
        action: 'product.tax_set',
        organizationId: product.organization_id,
        businessId: input.businessId ?? product.owner_business_id,
        entityType: 'product',
        entityId: product.id,
        details: { ...input, effectiveFrom },
      });
    });
    ctx.status = 201;
    return detail(product.id).tax;
  });

  r.post('/api/v1/tax-rates/:id/review', (ctx) => {
    const row = mustGet<{ id: string; product_id: string; reviewed_at: string | null }>(
      db,
      'Tax setting',
      'SELECT id, product_id, reviewed_at FROM product_tax_rates WHERE id = ?',
      ctx.params.id!,
    );
    const product = loadProduct(ctx, row.product_id);
    requireOn(ctx, 'catalog.tax_review', product);
    if (row.reviewed_at) throw conflict('already_reviewed', 'This tax setting is already marked as reviewed');
    const input = parse(v.object({ note: v.optional(v.string({ max: 500 })) }), ctx.body);
    const actor = actorOf(ctx);
    db.tx(() => {
      db.run(
        'UPDATE product_tax_rates SET reviewed_by = ?, reviewed_at = ? WHERE id = ?',
        actor.id,
        nowIso(),
        row.id,
      );
      writeAudit(db, actor, {
        action: 'product.tax_reviewed',
        organizationId: product.organization_id,
        entityType: 'product_tax_rate',
        entityId: row.id,
        details: { productId: product.id, note: input.note },
      });
    });
    return detail(product.id).tax;
  });

  // ---- Images -----------------------------------------------------------------------------------------------------

  r.post(
    '/api/v1/products/:id/media',
    (ctx) => {
      const product = loadProduct(ctx);
      requireOn(ctx, 'catalog.manage', product);
      assertEditable(product);
      const input = parse(
        v.object({
          fileName: v.optional(v.string({ max: 200 })),
          dataBase64: v.string({ max: Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16, trim: false }),
          altText: v.optional(v.string({ max: 300 })),
          skuId: v.optional(v.string()),
          primary: v.optional(v.bool()),
        }),
        ctx.body,
      );
      if (input.skuId)
        mustGet(db, 'SKU', 'SELECT id FROM skus WHERE id = ? AND product_id = ?', input.skuId, product.id);
      const data = Buffer.from(input.dataBase64.replace(/^data:[^,]*,/, ''), 'base64');
      const stored = storeImage(s.config.dataDir, data);
      const actor = actorOf(ctx);
      const id = newId();
      db.tx(() => {
        catalog.changeProduct(
          product.id,
          {
            fields: ['images'],
            summary: `Added image ${input.fileName ?? stored.fileName.slice(0, 12)}`,
            actor,
          },
          () => {
            const live = db.get<{ n: number; maxSort: number | null }>(
              'SELECT COUNT(*) n, MAX(sort_order) maxSort FROM product_media WHERE product_id = ? AND removed_at IS NULL',
              product.id,
            )!;
            const primary = input.primary || live.n === 0;
            if (primary)
              db.run(
                'UPDATE product_media SET is_primary = 0 WHERE product_id = ? AND removed_at IS NULL',
                product.id,
              );
            db.run(
              `INSERT INTO product_media (id, product_id, sku_id, file_name, original_name, content_type, bytes, width, height,
                 sha256, alt_text, sort_order, is_primary, created_by, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              id,
              product.id,
              input.skuId ?? null,
              stored.fileName,
              input.fileName ?? null,
              stored.contentType,
              stored.bytes,
              stored.width,
              stored.height,
              stored.sha256,
              input.altText ?? null,
              (live.maxSort ?? -1) + 1,
              primary ? 1 : 0,
              actor.id,
              nowIso(),
            );
          },
        );
        writeAudit(db, actor, {
          action: 'product.image_added',
          organizationId: product.organization_id,
          businessId: product.owner_business_id,
          entityType: 'product',
          entityId: product.id,
          details: { mediaId: id, file: stored.fileName, bytes: stored.bytes },
        });
      });
      ctx.status = 201;
      return { id, url: mediaUrl(stored.fileName), ...detail(product.id) };
    },
    { bodyLimit: Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 64 * 1024 },
  );

  function loadMedia(ctx: Ctx) {
    const media = mustGet<{ id: string; product_id: string; removed_at: string | null; file_name: string }>(
      db,
      'Image',
      'SELECT id, product_id, removed_at, file_name FROM product_media WHERE id = ?',
      ctx.params.id!,
    );
    if (media.removed_at) throw notFound('Image');
    const product = loadProduct(ctx, media.product_id);
    requireOn(ctx, 'catalog.manage', product);
    assertEditable(product);
    return { media, product };
  }

  r.patch('/api/v1/media/:id', (ctx) => {
    const { media, product } = loadMedia(ctx);
    const input = parse(
      v.object({
        altText: v.optional(v.string({ max: 300 })),
        clearAltText: v.optional(v.bool()),
        primary: v.optional(v.bool()),
        move: v.optional(v.oneOf(['earlier', 'later'] as const)),
      }),
      ctx.body,
    );
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(product.id, { fields: ['images'], summary: 'Changed an image', actor }, () => {
        if (input.altText !== undefined || input.clearAltText)
          db.run(
            'UPDATE product_media SET alt_text = ? WHERE id = ?',
            input.clearAltText ? null : input.altText,
            media.id,
          );
        if (input.primary) {
          db.run(
            'UPDATE product_media SET is_primary = 0 WHERE product_id = ? AND removed_at IS NULL',
            product.id,
          );
          db.run('UPDATE product_media SET is_primary = 1 WHERE id = ?', media.id);
        }
        if (input.move) {
          const ordered = db.all<{ id: string }>(
            `SELECT id FROM product_media WHERE product_id = ? AND removed_at IS NULL ORDER BY sort_order, created_at`,
            product.id,
          );
          const index = ordered.findIndex((m) => m.id === media.id);
          const swap = input.move === 'earlier' ? index - 1 : index + 1;
          if (swap >= 0 && swap < ordered.length) {
            [ordered[index], ordered[swap]] = [ordered[swap]!, ordered[index]!];
            ordered.forEach((m, position) =>
              db.run('UPDATE product_media SET sort_order = ? WHERE id = ?', position, m.id),
            );
          }
        }
      });
      writeAudit(db, actor, {
        action: 'product.image_changed',
        organizationId: product.organization_id,
        entityType: 'product',
        entityId: product.id,
        details: { mediaId: media.id, ...input },
      });
    });
    return detail(product.id);
  });

  /** Removing hides the image from the product; the file stays so any page already showing it keeps working. */
  r.post('/api/v1/media/:id/remove', (ctx) => {
    const { media, product } = loadMedia(ctx);
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(product.id, { fields: ['images'], summary: 'Removed an image', actor }, () => {
        const wasPrimary = db.get<{ p: number }>(
          'SELECT is_primary p FROM product_media WHERE id = ?',
          media.id,
        )!.p;
        db.run(
          'UPDATE product_media SET removed_at = ?, removed_by = ?, is_primary = 0 WHERE id = ?',
          nowIso(),
          actor.id,
          media.id,
        );
        if (wasPrimary) {
          const next = db.get<{ id: string }>(
            'SELECT id FROM product_media WHERE product_id = ? AND removed_at IS NULL ORDER BY sort_order, created_at LIMIT 1',
            product.id,
          );
          if (next) db.run('UPDATE product_media SET is_primary = 1 WHERE id = ?', next.id);
        }
      });
      writeAudit(db, actor, {
        action: 'product.image_removed',
        organizationId: product.organization_id,
        entityType: 'product',
        entityId: product.id,
        details: { mediaId: media.id, file: media.file_name },
      });
    });
    return detail(product.id);
  });

  // ---- Publishing ----------------------------------------------------------------------------------------------

  r.post('/api/v1/products/:id/publications', (ctx) => {
    const product = loadProduct(ctx);
    assertEditable(product);
    const input = parse(
      v.object({
        channelId: v.string(),
        state: v.oneOf(['published', 'unpublished'] as const),
        pricePolicy: v.optional(v.oneOf(['central', 'business', 'website'] as const)),
        stockBuffer: v.optional(v.int({ min: 0, max: 1_000_000 })),
        maxDisplayQty: v.optional(v.int({ min: 0, max: 1_000_000 })),
        clearMaxDisplayQty: v.optional(v.bool()),
      }),
      ctx.body,
    );
    const channel = eligibleChannels(product).find((c) => c.id === input.channelId);
    if (!channel)
      throw unprocessable(
        'channel_not_eligible',
        'This product cannot be offered on that website: the website belongs to another business without a stock-sharing grant',
      );
    authz.require(userOf(ctx), actorOf(ctx), 'catalog.publish', { businessId: channel.business_id });
    const existing = db.get<{
      id: string;
      price_policy: string;
      stock_buffer: number;
      max_display_qty: number | null;
    }>('SELECT * FROM product_publications WHERE product_id = ? AND channel_id = ?', product.id, channel.id);
    const pricePolicy = input.pricePolicy ?? existing?.price_policy ?? 'central';
    if (input.state === 'published') {
      if (product.status !== 'active')
        throw unprocessable(
          'product_not_active',
          'Only active products can be published. Set the status to active first.',
        );
      if (channel.status === 'disconnected')
        throw unprocessable('channel_disconnected', 'That website is disconnected');
      const skus = catalog.skus(product.id).filter((k) => k.status === 'active');
      if (!skus.length) throw unprocessable('no_active_skus', 'The product has no active SKU to sell');
      if (pricePolicy !== 'website') {
        const missing = skus.filter((k) => {
          const prices = catalog.currentPrices(k.id);
          return pricePolicy === 'business'
            ? prices.business[channel.business_id] === undefined
            : prices.base === null;
        });
        if (missing.length)
          throw unprocessable(
            'missing_price',
            `${missing.map((k) => k.sku_code).join(', ')} ha${missing.length === 1 ? 's' : 've'} no ${
              pricePolicy === 'business' ? `${channel.business_name} price` : 'base price'
            }. Set it before publishing with this price policy.`,
          );
      }
    }
    const actor = actorOf(ctx);
    const now = nowIso();
    const maxDisplay = input.clearMaxDisplayQty
      ? null
      : (input.maxDisplayQty ?? existing?.max_display_qty ?? null);
    db.tx(() => {
      if (existing) {
        db.run(
          `UPDATE product_publications SET state = ?, price_policy = ?, stock_buffer = ?, max_display_qty = ?,
             published_version = CASE WHEN ? = 'published' THEN ? ELSE published_version END,
             sync_status = 'waiting', updated_by = ?, updated_at = ? WHERE id = ?`,
          input.state,
          pricePolicy,
          input.stockBuffer ?? existing.stock_buffer,
          maxDisplay,
          input.state,
          product.version,
          actor.id,
          now,
          existing.id,
        );
      } else {
        db.run(
          `INSERT INTO product_publications (id, product_id, channel_id, state, price_policy, stock_buffer, max_display_qty,
             published_version, sync_status, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)`,
          newId(),
          product.id,
          channel.id,
          input.state,
          pricePolicy,
          input.stockBuffer ?? 0,
          maxDisplay,
          input.state === 'published' ? product.version : null,
          actor.id,
          now,
          now,
        );
      }
      writeAudit(db, actor, {
        action: input.state === 'published' ? 'product.published' : 'product.unpublished',
        organizationId: product.organization_id,
        businessId: channel.business_id,
        entityType: 'product',
        entityId: product.id,
        details: {
          channel: channel.code,
          pricePolicy,
          stockBuffer: input.stockBuffer,
          maxDisplayQty: maxDisplay,
        },
      });
    });
    return detail(product.id);
  });

  /** The publishing grid: every product against every website the user may see. */
  r.get('/api/v1/publications', (ctx) => {
    const user = userOf(ctx);
    const filter = productFilter(s, user);
    return {
      items: db.all(
        `SELECT pp.product_id, p.product_code, p.name, pp.channel_id, c.code AS channel_code, pp.state, pp.price_policy,
                pp.sync_status, pp.published_version, p.version
           FROM product_publications pp JOIN products p ON p.id = pp.product_id JOIN sales_channels c ON c.id = pp.channel_id
          WHERE ${filter.sql} ORDER BY p.product_code, c.code`,
        ...filter.params,
      ),
    };
  });

  // ---- Categories -----------------------------------------------------------------------------------------------

  r.get('/api/v1/categories', (ctx) => {
    const user = userOf(ctx);
    const scope = catalogOrgs(s, user, 'catalog.read');
    const where = scope.all
      ? '1 = 1'
      : scope.orgIds.length
        ? `c.organization_id IN (${scope.orgIds.map(() => '?').join(',')})`
        : '1 = 0';
    const rows = db.all<{ id: string } & Record<string, unknown>>(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.merged_into_product_id IS NULL) AS products
         FROM categories c WHERE ${where} ORDER BY c.path_key`,
      ...(scope.all ? [] : scope.orgIds),
    );
    return { items: rows.map((row) => ({ ...row, path: catalog.category(row.id)?.path })) };
  });

  r.post('/api/v1/categories', (ctx) => {
    const input = parse(
      v.object({
        organizationId: v.string(),
        name: v.string({ max: 100 }),
        parentId: v.optional(v.string()),
        sortOrder: v.optional(v.int({ min: 0, max: 10_000 })),
      }),
      ctx.body,
    );
    mustGet(db, 'Organization', 'SELECT id FROM organizations WHERE id = ?', input.organizationId);
    authz.require(userOf(ctx), actorOf(ctx), 'catalog.manage', { organizationId: input.organizationId });
    if (input.parentId) {
      const parent = mustGet<{ organization_id: string; parent_id: string | null }>(
        db,
        'Parent category',
        'SELECT organization_id, parent_id FROM categories WHERE id = ?',
        input.parentId,
      );
      if (parent.organization_id !== input.organizationId)
        throw badRequest('Parent category belongs to another organization');
      if (parent.parent_id)
        throw unprocessable('too_deep', 'Categories have two levels: category and subcategory');
    }
    const id = catalog.createCategory(
      input.organizationId,
      input.name,
      input.parentId ?? null,
      actorOf(ctx),
      input.sortOrder,
    );
    ctx.status = 201;
    return {
      ...db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', id),
      path: catalog.category(id)?.path,
    };
  });

  r.patch('/api/v1/categories/:id', (ctx) => {
    const category = mustGet<{ id: string; organization_id: string; parent_id: string | null; name: string }>(
      db,
      'Category',
      'SELECT * FROM categories WHERE id = ?',
      ctx.params.id!,
    );
    authz.require(userOf(ctx), actorOf(ctx), 'catalog.manage', { organizationId: category.organization_id });
    const input = parse(
      v.object({
        name: v.optional(v.string({ max: 100 })),
        sortOrder: v.optional(v.int({ min: 0, max: 10_000 })),
        status: v.optional(v.oneOf(['active', 'archived'] as const)),
      }),
      ctx.body,
    );
    if (input.name && db.get('SELECT 1 FROM categories WHERE parent_id = ?', category.id))
      throw unprocessable('has_subcategories', 'Rename the subcategories first, or keep this name');
    const pathKey = input.name ? catalog.categoryKey(input.name, category.parent_id) : null;
    if (
      pathKey &&
      db.get(
        'SELECT 1 FROM categories WHERE organization_id = ? AND path_key = ? AND id <> ?',
        category.organization_id,
        pathKey,
        category.id,
      )
    )
      throw conflict('duplicate_category', 'A category with that name already exists there');
    db.tx(() => {
      db.run(
        `UPDATE categories SET name = COALESCE(?, name), path_key = COALESCE(?, path_key), sort_order = COALESCE(?, sort_order),
           status = COALESCE(?, status), updated_at = ? WHERE id = ?`,
        input.name,
        pathKey,
        input.sortOrder,
        input.status,
        nowIso(),
        category.id,
      );
      if (input.name)
        db.run('UPDATE products SET category = ? WHERE category_id = ?', input.name, category.id);
      writeAudit(db, actorOf(ctx), {
        action: 'category.updated',
        organizationId: category.organization_id,
        entityType: 'category',
        entityId: category.id,
        details: input,
      });
    });
    return {
      ...db.get<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', category.id),
      path: catalog.category(category.id)?.path,
    };
  });

  // ---- Export and duplicates -----------------------------------------------------------------------------------

  r.get('/api/v1/catalog/export', (ctx) => {
    const user = userOf(ctx);
    const filter = productFilter(s, user);
    const organizationId = ctx.query.get('organizationId');
    const rows = db.all<ProductRow & SkuRow & { sku_id: string; sku_status: string; sku_attributes: string }>(
      `SELECT p.*, k.id AS sku_id, k.sku_code, k.variant_name, k.barcode, k.uom, k.unit_cost_minor, k.reorder_point,
              k.status AS sku_status, k.attributes_json AS sku_attributes
         FROM products p JOIN skus k ON k.product_id = p.id
        WHERE ${filter.sql} AND p.merged_into_product_id IS NULL AND (? IS NULL OR p.organization_id = ?)
        ORDER BY p.product_code, k.sort_order, k.sku_code`,
      ...filter.params,
      organizationId,
      organizationId,
    );
    // Unit cost is confidential: only people who can manage the catalogue for that product see it.
    const costVisible = (row: ProductRow) =>
      s.authz.can(
        user,
        'catalog.manage',
        row.owner_business_id
          ? { businessId: row.owner_business_id }
          : { organizationId: row.organization_id },
      );
    const header = [
      'product_code',
      'product_name',
      'sku_code',
      'variant_name',
      'attributes',
      'barcode',
      'uom',
      'category',
      'brand',
      'manufacturer',
      'short_description',
      'hsn_code',
      'gst_rate',
      'mrp',
      'base_price',
      'unit_cost',
      'reorder_point',
      'sku_status',
      'product_status',
      'version',
    ];
    const lines = [header.join(',')];
    for (const row of rows) {
      const prices = catalog.currentPrices(row.sku_id);
      const tax = catalog.currentTax(row.id);
      const cells: unknown[] = [
        row.product_code,
        row.name,
        row.sku_code,
        row.variant_name,
        attributeText(row.sku_attributes),
        row.barcode,
        row.uom,
        catalog.category(row.category_id)?.path ?? row.category,
        row.brand,
        row.manufacturer,
        row.short_description,
        tax?.hsn_code ?? row.hsn_code,
        tax ? tax.gst_rate_bp / 100 : row.gst_rate_bp === null ? null : row.gst_rate_bp / 100,
        prices.mrp === null ? null : (prices.mrp / 100).toFixed(2),
        prices.base === null ? null : (prices.base / 100).toFixed(2),
        costVisible(row) ? (row.unit_cost_minor / 100).toFixed(2) : null,
        row.reorder_point,
        row.sku_status,
        row.status,
        row.version,
      ];
      lines.push(cells.map(csvCell).join(','));
    }
    writeAudit(db, actorOf(ctx), {
      action: 'catalog.exported',
      organizationId: organizationId ?? null,
      details: { rows: rows.length },
    });
    ctx.headers['Content-Type'] = 'text/csv; charset=utf-8';
    ctx.headers['Content-Disposition'] = `attachment; filename="ueop-catalogue-${nowIso().slice(0, 10)}.csv"`;
    // A byte-order mark lets Excel open the file as UTF-8 (₹ and other characters stay intact).
    return { __raw: `﻿${lines.join('\r\n')}\r\n` };
  });

  r.get('/api/v1/catalog/duplicates', (ctx) => {
    const user = userOf(ctx);
    const scope = catalogOrgs(s, user, 'catalog.read');
    return { groups: catalog.duplicateGroups(scope.all ? null : scope.orgIds) };
  });
}
