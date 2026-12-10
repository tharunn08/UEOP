import type { Param } from '../../platform/db.ts';
import { badRequest, conflict, unprocessable } from '../../platform/errors.ts';
import type { AuthUser, Router } from '../../platform/http.ts';
import { newId, nowIso } from '../../platform/util.ts';
import { parse, v } from '../../platform/validate.ts';
import { writeAudit } from '../audit/audit.ts';
import type { Permission } from '../identity/permissions.ts';
import { actorOf, mustGet, userOf, type Services } from '../shared.ts';
import {
  parseAttributeText,
  registerProductMasterRoutes,
  specificationsShape,
  stringMap,
} from './product-routes.ts';
import { normalizeName, type CatalogService } from './products.ts';

const skuShape = v.object({
  skuCode: v.string({ max: 64, pattern: /^[A-Za-z0-9][A-Za-z0-9._/-]*$/ }),
  variantName: v.optional(v.string({ max: 200 })),
  barcode: v.optional(v.string({ max: 64, pattern: /^[A-Za-z0-9-]+$/ })),
  uom: v.optional(v.string({ max: 10 })),
  unitCostMinor: v.optional(v.int({ min: 0, max: 1_000_000_000 })),
  reorderPoint: v.optional(v.int({ min: 0, max: 10_000_000 })),
  attributes: v.optional(stringMap()),
  basePriceMinor: v.optional(v.int({ min: 0, max: 100_000_000_00 })),
  mrpMinor: v.optional(v.int({ min: 0, max: 100_000_000_00 })),
});

type SkuInput = ReturnType<typeof skuShape>;

/** Organizations whose catalogue the user can see for a permission. */
export function catalogOrgs(
  s: Services,
  user: AuthUser,
  permission: Permission,
): { all: boolean; orgIds: string[]; businessIds: string[] } {
  const scope = s.authz.scope(user, permission);
  if (scope.all) return { all: true, orgIds: [], businessIds: [] };
  const orgs = new Set(scope.organizationIds);
  for (const id of scope.businessIds) {
    const row = s.db.get<{ o: string }>('SELECT organization_id o FROM businesses WHERE id = ?', id);
    if (row) orgs.add(row.o);
  }
  for (const id of scope.warehouseIds) {
    const row = s.db.get<{ o: string }>('SELECT organization_id o FROM warehouses WHERE id = ?', id);
    if (row) orgs.add(row.o);
  }
  return { all: false, orgIds: [...orgs], businessIds: scope.businessIds };
}

export function productFilter(s: Services, user: AuthUser): { sql: string; params: Param[] } {
  const scope = catalogOrgs(s, user, 'catalog.read');
  if (scope.all) return { sql: '1 = 1', params: [] };
  if (!scope.orgIds.length) return { sql: '1 = 0', params: [] };
  // Org-wide products are visible across the organization; business-owned ones only inside that business scope.
  const orgPlaceholders = scope.orgIds.map(() => '?').join(',');
  const businessClause = scope.businessIds.length
    ? ` OR p.owner_business_id IN (${scope.businessIds.map(() => '?').join(',')})`
    : '';
  const fullOrgs = s.authz.scope(user, 'catalog.read').organizationIds;
  const fullOrgClause = fullOrgs.length
    ? ` OR p.organization_id IN (${fullOrgs.map(() => '?').join(',')})`
    : '';
  return {
    sql: `((p.organization_id IN (${orgPlaceholders}) AND p.owner_business_id IS NULL)${businessClause}${fullOrgClause})`,
    params: [...scope.orgIds, ...scope.businessIds, ...fullOrgs],
  };
}

export function registerCatalogRoutes(r: Router, s: Services): void {
  const { db, authz } = s;
  const catalog: CatalogService = s.catalog;

  function requireCatalogManage(
    user: AuthUser,
    ctxActor: ReturnType<typeof actorOf>,
    organizationId: string,
    ownerBusinessId?: string | null,
  ) {
    authz.require(
      user,
      ctxActor,
      'catalog.manage',
      ownerBusinessId ? { businessId: ownerBusinessId } : { organizationId },
    );
  }

  function insertSku(
    organizationId: string,
    productId: string,
    sku: SkuInput,
    now: string,
    actorId?: string | null,
  ): string {
    if (
      db.get('SELECT 1 FROM skus WHERE organization_id = ? AND sku_code = ?', organizationId, sku.skuCode)
    ) {
      throw conflict('duplicate_sku', `SKU ${sku.skuCode} already exists`);
    }
    if (
      sku.barcode &&
      db.get('SELECT 1 FROM skus WHERE organization_id = ? AND barcode = ?', organizationId, sku.barcode)
    ) {
      throw conflict('duplicate_barcode', `Barcode ${sku.barcode} is already used by another SKU`);
    }
    if (sku.basePriceMinor !== undefined && sku.mrpMinor !== undefined && sku.basePriceMinor > sku.mrpMinor)
      throw unprocessable('price_above_mrp', `${sku.skuCode}: the base price cannot be above the MRP`);
    const id = newId();
    const position = db.get<{ n: number }>('SELECT COUNT(*) n FROM skus WHERE product_id = ?', productId)!.n;
    db.run(
      `INSERT INTO skus (id, organization_id, product_id, sku_code, variant_name, barcode, uom, unit_cost_minor, reorder_point,
         attributes_json, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      organizationId,
      productId,
      sku.skuCode,
      sku.variantName,
      sku.barcode,
      (sku.uom ?? 'EA').toUpperCase(),
      sku.unitCostMinor ?? 0,
      sku.reorderPoint ?? 0,
      JSON.stringify(sku.attributes ?? {}),
      position,
      now,
      now,
    );
    const actor = { type: 'user' as const, id: actorId ?? null };
    if (sku.mrpMinor !== undefined)
      catalog.addPrice({ id }, { kind: 'mrp', amountMinor: sku.mrpMinor, effectiveFrom: now }, actor);
    if (sku.basePriceMinor !== undefined)
      catalog.addPrice({ id }, { kind: 'base', amountMinor: sku.basePriceMinor, effectiveFrom: now }, actor);
    return id;
  }

  function requirePriceRights(
    user: AuthUser,
    ctxActor: ReturnType<typeof actorOf>,
    organizationId: string,
    ownerBusinessId: string | null | undefined,
    skus: SkuInput[],
  ) {
    if (skus.some((k) => k.basePriceMinor !== undefined || k.mrpMinor !== undefined))
      authz.require(
        user,
        ctxActor,
        'catalog.price',
        ownerBusinessId ? { businessId: ownerBusinessId } : { organizationId },
      );
  }

  r.get('/api/v1/products', (ctx) => {
    const user = userOf(ctx);
    const filter = productFilter(s, user);
    const q = ctx.query.get('q')?.trim();
    const status = ctx.query.get('status');
    const categoryId = ctx.query.get('categoryId');
    const includeMerged = ctx.query.get('includeMerged') === '1';
    const products = db.all<Record<string, unknown> & { id: string; category_id: string | null }>(
      `SELECT p.*, b.name AS owner_business_name,
              (SELECT COUNT(*) FROM skus k WHERE k.product_id = p.id) AS sku_count,
              (SELECT COUNT(*) FROM product_publications pp WHERE pp.product_id = p.id AND pp.state = 'published') AS published_count,
              (SELECT m.file_name FROM product_media m WHERE m.product_id = p.id AND m.removed_at IS NULL AND m.is_primary = 1) AS primary_image
         FROM products p LEFT JOIN businesses b ON b.id = p.owner_business_id
        WHERE ${filter.sql}
          AND (? IS NULL OR p.name LIKE ? OR p.product_code LIKE ?
               OR EXISTS (SELECT 1 FROM skus k WHERE k.product_id = p.id AND (k.sku_code LIKE ? OR k.barcode = ?)))
          AND (? IS NULL OR p.status = ?) AND (? IS NULL OR p.category_id = ?)
          AND (? = 1 OR p.merged_into_product_id IS NULL)
        ORDER BY p.product_code LIMIT 1000`,
      ...filter.params,
      q ?? null,
      `%${q ?? ''}%`,
      `%${q ?? ''}%`,
      `%${q ?? ''}%`,
      q ?? null,
      status,
      status,
      categoryId,
      categoryId,
      includeMerged ? 1 : 0,
    );
    for (const product of products) {
      product.skus = db.all(
        'SELECT * FROM skus WHERE product_id = ? ORDER BY sort_order, sku_code',
        product.id,
      );
      product.category_path = catalog.category(product.category_id)?.path ?? product.category ?? null;
      product.primary_image_url = product.primary_image ? `/media/${String(product.primary_image)}` : null;
    }
    return { items: products };
  });

  r.get('/api/v1/skus', (ctx) => {
    const filter = productFilter(s, userOf(ctx));
    const q = ctx.query.get('q')?.trim();
    return {
      items: db.all(
        `SELECT k.id, k.sku_code, k.variant_name, k.barcode, k.uom, k.reorder_point, k.unit_cost_minor, k.status,
                p.id AS product_id, p.name AS product_name, p.organization_id, p.owner_business_id
           FROM skus k JOIN products p ON p.id = k.product_id
          WHERE ${filter.sql} AND (? IS NULL OR k.sku_code LIKE ? OR p.name LIKE ? OR k.barcode = ?)
          ORDER BY k.sku_code LIMIT 500`,
        ...filter.params,
        q ?? null,
        `%${q ?? ''}%`,
        `%${q ?? ''}%`,
        q ?? null,
      ),
    };
  });

  r.post('/api/v1/products', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        organizationId: v.string(),
        ownerBusinessId: v.optional(v.string()),
        name: v.string({ max: 200 }),
        category: v.optional(v.string({ max: 100 })),
        categoryId: v.optional(v.string()),
        brand: v.optional(v.string({ max: 100 })),
        manufacturer: v.optional(v.string({ max: 200 })),
        shortDescription: v.optional(v.string({ max: 500 })),
        description: v.optional(v.string({ max: 20_000, trim: false })),
        specifications: v.optional(specificationsShape),
        attributes: v.optional(stringMap()),
        status: v.optional(v.oneOf(['draft', 'active'] as const)),
        hsnCode: v.optional(v.string({ min: 4, max: 8, pattern: /^[0-9]+$/ })),
        gstRatePercent: v.optional(v.int({ min: 0, max: 100 })),
        gstRateBp: v.optional(v.int({ min: 0, max: 10_000 })),
        trackBatches: v.optional(v.bool()),
        trackExpiry: v.optional(v.bool()),
        allowSimilarName: v.optional(v.bool()),
        skus: v.array(skuShape, { min: 1, max: 100 }),
      }),
      ctx.body,
    );
    const gstRateBp =
      input.gstRateBp ?? (input.gstRatePercent === undefined ? undefined : input.gstRatePercent * 100);
    if (gstRateBp !== undefined && !input.hsnCode)
      throw badRequest('Give the HSN code together with the GST rate');
    mustGet(db, 'Organization', 'SELECT id FROM organizations WHERE id = ?', input.organizationId);
    if (input.ownerBusinessId) {
      const owner = mustGet<{ organization_id: string }>(
        db,
        'Business',
        'SELECT organization_id FROM businesses WHERE id = ?',
        input.ownerBusinessId,
      );
      if (owner.organization_id !== input.organizationId)
        throw badRequest('Owner business belongs to another organization');
    }
    requireCatalogManage(user, actorOf(ctx), input.organizationId, input.ownerBusinessId);
    requirePriceRights(user, actorOf(ctx), input.organizationId, input.ownerBusinessId, input.skus);
    const codes = new Set(input.skus.map((sku) => sku.skuCode.toLowerCase()));
    if (codes.size !== input.skus.length)
      throw conflict('duplicate_sku', 'The same SKU code appears twice in the request');
    let categoryName = input.category ?? null;
    if (input.categoryId) {
      const category = mustGet<{ organization_id: string; name: string }>(
        db,
        'Category',
        'SELECT organization_id, name FROM categories WHERE id = ?',
        input.categoryId,
      );
      if (category.organization_id !== input.organizationId)
        throw badRequest('Category belongs to another organization');
      categoryName = category.name;
    }
    if (!input.allowSimilarName) {
      const similar = catalog.similarProducts(input.organizationId, input.name);
      if (similar.length)
        throw conflict(
          'possible_duplicate',
          `A product named "${similar[0]!.name}" (${similar[0]!.product_code}) already exists. Add a variant to it, or confirm this is a different product.`,
          { candidates: similar },
        );
    }
    const id = newId();
    const now = nowIso();
    const actor = actorOf(ctx);
    db.tx(() => {
      db.run(
        `INSERT INTO products (id, organization_id, owner_business_id, product_code, name, category, category_id, brand, manufacturer,
           short_description, description, specifications_json, attributes_json, status, hsn_code, gst_rate_bp, track_batches,
           track_expiry, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.organizationId,
        input.ownerBusinessId,
        catalog.nextProductCode(),
        input.name,
        categoryName,
        input.categoryId ?? null,
        input.brand,
        input.manufacturer,
        input.shortDescription,
        input.description,
        JSON.stringify(input.specifications ?? []),
        JSON.stringify(input.attributes ?? {}),
        input.status ?? 'active',
        input.hsnCode,
        gstRateBp ?? null,
        input.trackBatches ?? false,
        input.trackExpiry ?? false,
        now,
        now,
      );
      for (const sku of input.skus) insertSku(input.organizationId, id, sku, now, actor.id);
      if (input.hsnCode && gstRateBp !== undefined)
        catalog.addTax({ id }, { hsnCode: input.hsnCode, gstRateBp, effectiveFrom: now }, actor);
      catalog.recordInitialVersion(id, actor, 'ueop', 'Created');
      writeAudit(db, actor, {
        action: 'product.created',
        organizationId: input.organizationId,
        businessId: input.ownerBusinessId,
        entityType: 'product',
        entityId: id,
        details: { name: input.name, skus: input.skus.map((k) => k.skuCode) },
      });
    });
    ctx.status = 201;
    return {
      ...db.get<Record<string, unknown>>('SELECT * FROM products WHERE id = ?', id),
      skus: db.all('SELECT * FROM skus WHERE product_id = ?', id),
    };
  });

  r.post('/api/v1/products/:id/skus', (ctx) => {
    const user = userOf(ctx);
    const product = mustGet<{ id: string; organization_id: string; owner_business_id: string | null }>(
      db,
      'Product',
      'SELECT * FROM products WHERE id = ?',
      ctx.params.id!,
    );
    requireCatalogManage(user, actorOf(ctx), product.organization_id, product.owner_business_id);
    if ((product as { merged_into_product_id?: string | null }).merged_into_product_id)
      throw conflict('product_merged', 'This product was merged into another product and is read-only');
    const sku = parse(skuShape, ctx.body);
    requirePriceRights(user, actorOf(ctx), product.organization_id, product.owner_business_id, [sku]);
    const actor = actorOf(ctx);
    const id = db.tx(() => {
      let skuId = '';
      catalog.changeProduct(
        product.id,
        { fields: ['skus'], summary: `Added variant ${sku.skuCode}`, actor },
        () => {
          skuId = insertSku(product.organization_id, product.id, sku, nowIso(), actor.id);
        },
      );
      writeAudit(db, actorOf(ctx), {
        action: 'sku.created',
        organizationId: product.organization_id,
        entityType: 'sku',
        entityId: skuId,
        details: sku,
      });
      return skuId;
    });
    ctx.status = 201;
    return db.get('SELECT * FROM skus WHERE id = ?', id);
  });

  r.patch('/api/v1/skus/:id', (ctx) => {
    const user = userOf(ctx);
    const sku = mustGet<{
      id: string;
      sku_code: string;
      organization_id: string;
      product_id: string;
      owner_business_id: string | null;
      variant_name: string | null;
      barcode: string | null;
      status: string;
      attributes_json: string;
      merged_into_product_id: string | null;
    }>(
      db,
      'SKU',
      `SELECT k.id, k.sku_code, k.organization_id, k.product_id, p.owner_business_id, k.variant_name, k.barcode, k.status,
              k.attributes_json, p.merged_into_product_id
         FROM skus k JOIN products p ON p.id = k.product_id WHERE k.id = ?`,
      ctx.params.id!,
    );
    requireCatalogManage(user, actorOf(ctx), sku.organization_id, sku.owner_business_id);
    if (sku.merged_into_product_id)
      throw conflict('product_merged', 'This product was merged into another product and is read-only');
    const input = parse(
      v.object({
        reorderPoint: v.optional(v.int({ min: 0, max: 10_000_000 })),
        unitCostMinor: v.optional(v.int({ min: 0, max: 1_000_000_000 })),
        status: v.optional(v.oneOf(['active', 'discontinued'] as const)),
        variantName: v.optional(v.string({ max: 200 })),
        barcode: v.optional(v.string({ max: 64, pattern: /^[A-Za-z0-9-]+$/ })),
        clearBarcode: v.optional(v.bool()),
        attributes: v.optional(stringMap()),
        skuCode: v.optional(v.string({ max: 64 })),
      }),
      ctx.body,
    );
    if (input.skuCode !== undefined && input.skuCode !== sku.sku_code)
      throw unprocessable('sku_code_permanent', 'SKU codes are permanent and cannot be changed');
    if (
      input.barcode &&
      input.barcode !== sku.barcode &&
      db.get(
        'SELECT 1 FROM skus WHERE organization_id = ? AND barcode = ? AND id <> ?',
        sku.organization_id,
        input.barcode,
        sku.id,
      )
    )
      throw conflict('duplicate_barcode', `Barcode ${input.barcode} is already used by another SKU`);
    const nextBarcode = input.clearBarcode ? null : (input.barcode ?? sku.barcode);
    const nextAttributes = input.attributes ? JSON.stringify(input.attributes) : sku.attributes_json;
    const contentChanges = [
      input.variantName !== undefined && input.variantName !== sku.variant_name ? 'variantName' : null,
      nextBarcode !== sku.barcode ? 'barcode' : null,
      nextAttributes !== sku.attributes_json ? 'attributes' : null,
      input.status !== undefined && input.status !== sku.status ? 'status' : null,
    ].filter((f): f is string => f !== null);
    const actor = actorOf(ctx);
    db.tx(() => {
      catalog.changeProduct(
        sku.product_id,
        {
          fields: contentChanges.length ? ['skus'] : [],
          summary: `${sku.sku_code}: changed ${contentChanges
            .map((f) => ({ variantName: 'variant name' })[f] ?? f)
            .join(', ')}`,
          actor,
        },
        () => {
          db.run(
            `UPDATE skus SET reorder_point = COALESCE(?, reorder_point), unit_cost_minor = COALESCE(?, unit_cost_minor),
               status = COALESCE(?, status), variant_name = COALESCE(?, variant_name), barcode = ?, attributes_json = ?,
               updated_at = ? WHERE id = ?`,
            input.reorderPoint,
            input.unitCostMinor,
            input.status,
            input.variantName,
            nextBarcode,
            nextAttributes,
            nowIso(),
            sku.id,
          );
        },
      );
      writeAudit(db, actorOf(ctx), {
        action: 'sku.updated',
        organizationId: sku.organization_id,
        entityType: 'sku',
        entityId: sku.id,
        details: input,
      });
    });
    return db.get('SELECT * FROM skus WHERE id = ?', sku.id);
  });

  /**
   * CSV import. Required columns: sku_code, product_name. Optional: variant_name, attributes ("Flavour=Lychee; Pack=60"),
   * barcode, uom, unit_cost, reorder_point, category ("Nutraceuticals / Gummies"), brand, manufacturer, short_description,
   * description, hsn_code, gst_rate (percent), mrp, base_price (rupees). The export uses the same columns.
   * Import only creates: every row is validated first, and if any row fails nothing is imported. A product name that
   * already exists, or an existing SKU code, is an error, so an import can never create duplicates.
   */
  r.post(
    '/api/v1/products/import',
    (ctx) => {
      const user = userOf(ctx);
      const input = parse(
        v.object({
          organizationId: v.string(),
          ownerBusinessId: v.optional(v.string()),
          csv: v.string({ max: 5_000_000, trim: false }),
        }),
        ctx.body,
      );
      mustGet(db, 'Organization', 'SELECT id FROM organizations WHERE id = ?', input.organizationId);
      requireCatalogManage(user, actorOf(ctx), input.organizationId, input.ownerBusinessId);
      const lines = input.csv
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '');
      const header = splitCsv(lines.shift() ?? '').map((h) => h.trim().toLowerCase());
      for (const column of ['sku_code', 'product_name'])
        if (!header.includes(column)) throw badRequest(`CSV is missing the ${column} column`);
      type Row = {
        product: string;
        category?: string | undefined;
        hsn?: string | undefined;
        gstRateBp?: number | undefined;
        brand?: string | undefined;
        manufacturer?: string | undefined;
        shortDescription?: string | undefined;
        description?: string | undefined;
        sku: SkuInput;
      };
      const errors: Array<{ row: number; error: string }> = [];
      const rows: Row[] = [];
      const seen = new Set<string>();
      const existingNames = new Map(
        db
          .all<{
            name: string;
            product_code: string | null;
          }>(
            'SELECT name, product_code FROM products WHERE organization_id = ? AND merged_into_product_id IS NULL',
            input.organizationId,
          )
          .map((p) => [normalizeName(p.name), p.product_code]),
      );
      const money = (text: string | undefined, column: string) => {
        if (text === undefined) return undefined;
        const value = Number(text.replace(/[₹,\s]/g, ''));
        if (!Number.isFinite(value) || value < 0) throw new Error(`${column} must be an amount in rupees`);
        return Math.round(value * 100);
      };
      lines.forEach((line, index) => {
        const cells = splitCsv(line);
        const get = (name: string) => {
          const i = header.indexOf(name);
          const text = i >= 0 ? cells[i]?.trim() : undefined;
          return text ? text.replace(/^'(?=[=+\-@])/, '') : undefined;
        };
        try {
          const sku = parse(skuShape, {
            skuCode: get('sku_code'),
            variantName: get('variant_name'),
            barcode: get('barcode'),
            uom: get('uom'),
            unitCostMinor: money(get('unit_cost'), 'unit_cost'),
            reorderPoint: get('reorder_point'),
            attributes: parseAttributeText(get('attributes')),
            mrpMinor: money(get('mrp'), 'mrp'),
            basePriceMinor: money(get('base_price'), 'base_price'),
          });
          if (
            sku.basePriceMinor !== undefined &&
            sku.mrpMinor !== undefined &&
            sku.basePriceMinor > sku.mrpMinor
          )
            throw new Error('base_price cannot be above mrp');
          const product = parse(v.string({ max: 200 }), get('product_name'));
          const key = sku.skuCode.toLowerCase();
          if (seen.has(key)) throw new Error(`SKU ${sku.skuCode} appears twice in the file`);
          seen.add(key);
          if (
            db.get(
              'SELECT 1 FROM skus WHERE organization_id = ? AND sku_code = ?',
              input.organizationId,
              sku.skuCode,
            )
          )
            throw new Error(`SKU ${sku.skuCode} already exists`);
          if (existingNames.has(normalizeName(product)))
            throw new Error(
              `A product named "${product}" already exists (${existingNames.get(normalizeName(product))}); add this variant on its product page`,
            );
          const gst = get('gst_rate');
          const gstRateBp = gst === undefined ? undefined : Math.round(Number(gst.replace('%', '')) * 100);
          if (
            gstRateBp !== undefined &&
            (!Number.isInteger(gstRateBp) || gstRateBp < 0 || gstRateBp > 10_000)
          )
            throw new Error('gst_rate must be a percentage between 0 and 100');
          const hsn = get('hsn_code');
          if (hsn && !/^[0-9]{4,8}$/.test(hsn)) throw new Error('hsn_code must be 4 to 8 digits');
          if (gstRateBp !== undefined && !hsn) throw new Error('gst_rate needs an hsn_code in the same row');
          rows.push({
            product,
            category: get('category'),
            hsn,
            gstRateBp,
            brand: get('brand'),
            manufacturer: get('manufacturer'),
            shortDescription: get('short_description'),
            description: get('description'),
            sku,
          });
        } catch (error) {
          errors.push({ row: index + 2, error: error instanceof Error ? error.message : String(error) });
        }
      });
      if (errors.length)
        throw unprocessable(
          'import_validation_failed',
          `${errors.length} row(s) failed validation. Nothing was imported.`,
          { errors },
        );
      if (!rows.length) throw badRequest('The CSV has no data rows');
      requirePriceRights(
        user,
        actorOf(ctx),
        input.organizationId,
        input.ownerBusinessId,
        rows.map((row) => row.sku),
      );
      const now = nowIso();
      const actor = actorOf(ctx);
      db.tx(() => {
        const productIds = new Map<string, string>();
        for (const row of rows) {
          let productId = productIds.get(normalizeName(row.product));
          if (!productId) {
            productId = newId();
            productIds.set(normalizeName(row.product), productId);
            const categoryId = row.category
              ? catalog.ensureCategoryPath(input.organizationId, row.category, actor)
              : null;
            db.run(
              `INSERT INTO products (id, organization_id, owner_business_id, product_code, name, category, category_id, brand,
                 manufacturer, short_description, description, hsn_code, gst_rate_bp, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              productId,
              input.organizationId,
              input.ownerBusinessId,
              catalog.nextProductCode(),
              row.product,
              categoryId ? (catalog.category(categoryId)?.name ?? null) : null,
              categoryId,
              row.brand,
              row.manufacturer,
              row.shortDescription,
              row.description,
              row.hsn,
              row.gstRateBp ?? null,
              now,
              now,
            );
            if (row.hsn && row.gstRateBp !== undefined)
              catalog.addTax(
                { id: productId },
                { hsnCode: row.hsn, gstRateBp: row.gstRateBp, effectiveFrom: now, note: 'CSV import' },
                actor,
              );
          }
          insertSku(input.organizationId, productId, row.sku, now, actor.id);
        }
        for (const productId of productIds.values())
          catalog.recordInitialVersion(productId, actor, 'import', 'Created by CSV import');
        writeAudit(db, actor, {
          action: 'catalog.imported',
          organizationId: input.organizationId,
          businessId: input.ownerBusinessId,
          details: { rows: rows.length, products: productIds.size },
        });
      });
      return { imported: rows.length, products: new Set(rows.map((row) => normalizeName(row.product))).size };
    },
    { bodyLimit: 6 * 1024 * 1024 },
  );

  // ---- Channel SKU mappings ------------------------------------------------------------------------
  r.get('/api/v1/channel-mappings', (ctx) => {
    const user = userOf(ctx);
    const channelId = ctx.query.get('channelId');
    const scope = authz.scope(user, 'integrations.read');
    const ids = scope.businessIds;
    const filter = scope.all
      ? '1 = 1'
      : ids.length
        ? `c.business_id IN (${ids.map(() => '?').join(',')})`
        : '1 = 0';
    return {
      items: db.all(
        `SELECT m.*, c.code AS channel_code, c.name AS channel_name, k.sku_code, p.name AS product_name, b.name AS owner_name
           FROM channel_sku_mappings m JOIN sales_channels c ON c.id = m.channel_id JOIN skus k ON k.id = m.sku_id
           JOIN products p ON p.id = k.product_id JOIN businesses b ON b.id = m.inventory_owner_business_id
          WHERE ${filter} AND (? IS NULL OR m.channel_id = ?) ORDER BY c.code, m.external_sku`,
        ...(scope.all ? [] : ids),
        channelId,
        channelId,
      ),
    };
  });

  r.post('/api/v1/channel-mappings', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({
        channelId: v.string(),
        externalSku: v.string({ max: 120 }),
        externalProductId: v.optional(v.string({ max: 120 })),
        skuId: v.string(),
        inventoryOwnerBusinessId: v.optional(v.string()),
        publishAvailability: v.optional(v.bool()),
      }),
      ctx.body,
    );
    const channel = mustGet<{ id: string; business_id: string }>(
      db,
      'Channel',
      'SELECT id, business_id FROM sales_channels WHERE id = ?',
      input.channelId,
    );
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: channel.business_id });
    const owner = input.inventoryOwnerBusinessId ?? channel.business_id;
    const sku = mustGet<{ organization_id: string }>(
      db,
      'SKU',
      'SELECT organization_id FROM skus WHERE id = ?',
      input.skuId,
    );
    const ownerOrg = mustGet<{ organization_id: string }>(
      db,
      'Business',
      'SELECT organization_id FROM businesses WHERE id = ?',
      owner,
    );
    if (sku.organization_id !== ownerOrg.organization_id)
      throw badRequest('SKU belongs to another organization');
    if (!s.inventory.canSellFrom(channel.business_id, owner, input.skuId)) {
      throw badRequest('The channel’s business has no stock-sharing grant from that inventory owner');
    }
    if (
      db.get(
        'SELECT 1 FROM channel_sku_mappings WHERE channel_id = ? AND external_sku = ?',
        channel.id,
        input.externalSku,
      )
    ) {
      throw conflict('duplicate_mapping', 'This website SKU is already mapped');
    }
    const id = newId();
    const now = nowIso();
    db.tx(() => {
      db.run(
        `INSERT INTO channel_sku_mappings (id, channel_id, external_sku, external_product_id, sku_id, inventory_owner_business_id,
           publish_availability, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        channel.id,
        input.externalSku,
        input.externalProductId,
        input.skuId,
        owner,
        input.publishAvailability ?? true,
        now,
        now,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'channel_mapping.created',
        businessId: channel.business_id,
        entityType: 'channel_mapping',
        entityId: id,
        details: input,
      });
      s.integrations.enqueueAvailability(owner, input.skuId);
    });
    ctx.status = 201;
    return db.get('SELECT * FROM channel_sku_mappings WHERE id = ?', id);
  });

  r.delete('/api/v1/channel-mappings/:id', (ctx) => {
    const user = userOf(ctx);
    const mapping = mustGet<{ id: string; business_id: string }>(
      db,
      'Mapping',
      'SELECT m.id, c.business_id FROM channel_sku_mappings m JOIN sales_channels c ON c.id = m.channel_id WHERE m.id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: mapping.business_id });
    db.tx(() => {
      db.run('DELETE FROM channel_sku_mappings WHERE id = ?', mapping.id);
      writeAudit(db, actorOf(ctx), {
        action: 'channel_mapping.deleted',
        businessId: mapping.business_id,
        entityType: 'channel_mapping',
        entityId: mapping.id,
      });
    });
    return { ok: true };
  });

  // ---- Stock sharing grants (Model B) --------------------------------------------------------------
  r.get('/api/v1/stock-sharing-grants', (ctx) => {
    const scope = authz.scope(userOf(ctx), 'inventory.read');
    const ids = scope.businessIds;
    const placeholders = ids.map(() => '?').join(',');
    const filter = scope.all
      ? '1 = 1'
      : ids.length
        ? `(g.owner_business_id IN (${placeholders}) OR g.grantee_business_id IN (${placeholders}))`
        : '1 = 0';
    return {
      items: db.all(
        `SELECT g.*, o.name AS owner_name, gr.name AS grantee_name, k.sku_code
           FROM stock_sharing_grants g JOIN businesses o ON o.id = g.owner_business_id JOIN businesses gr ON gr.id = g.grantee_business_id
           LEFT JOIN skus k ON k.id = g.sku_id WHERE ${filter} ORDER BY g.created_at DESC`,
        ...(scope.all ? [] : [...ids, ...ids]),
      ),
    };
  });

  r.post('/api/v1/stock-sharing-grants', (ctx) => {
    const user = userOf(ctx);
    const input = parse(
      v.object({ ownerBusinessId: v.string(), granteeBusinessId: v.string(), skuId: v.optional(v.string()) }),
      ctx.body,
    );
    if (input.ownerBusinessId === input.granteeBusinessId)
      throw badRequest('A business cannot share with itself');
    const owner = mustGet<{ organization_id: string }>(
      db,
      'Business',
      'SELECT organization_id FROM businesses WHERE id = ?',
      input.ownerBusinessId,
    );
    const grantee = mustGet<{ organization_id: string }>(
      db,
      'Business',
      'SELECT organization_id FROM businesses WHERE id = ?',
      input.granteeBusinessId,
    );
    if (owner.organization_id !== grantee.organization_id)
      throw badRequest('Both businesses must be in the same organization');
    authz.require(user, actorOf(ctx), 'org.manage', { businessId: input.ownerBusinessId });
    const id = newId();
    db.tx(() => {
      db.run(
        `INSERT INTO stock_sharing_grants (id, owner_business_id, grantee_business_id, sku_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.ownerBusinessId,
        input.granteeBusinessId,
        input.skuId,
        user.id,
        nowIso(),
      );
      writeAudit(db, actorOf(ctx), {
        action: 'stock_sharing.granted',
        businessId: input.ownerBusinessId,
        entityType: 'stock_sharing_grant',
        entityId: id,
        details: input,
      });
    });
    ctx.status = 201;
    return db.get('SELECT * FROM stock_sharing_grants WHERE id = ?', id);
  });

  r.post('/api/v1/stock-sharing-grants/:id/revoke', (ctx) => {
    const user = userOf(ctx);
    const grant = mustGet<{ id: string; owner_business_id: string; status: string }>(
      db,
      'Grant',
      'SELECT * FROM stock_sharing_grants WHERE id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'org.manage', { businessId: grant.owner_business_id });
    if (grant.status !== 'active') throw conflict('already_revoked', 'Grant is already revoked');
    db.tx(() => {
      db.run(
        `UPDATE stock_sharing_grants SET status = 'revoked', revoked_at = ? WHERE id = ?`,
        nowIso(),
        grant.id,
      );
      writeAudit(db, actorOf(ctx), {
        action: 'stock_sharing.revoked',
        businessId: grant.owner_business_id,
        entityType: 'stock_sharing_grant',
        entityId: grant.id,
      });
    });
    return { ok: true };
  });

  registerProductMasterRoutes(r, s);
}

/** Splits one CSV line, honouring double-quoted cells. */
export function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quoted) {
      if (char === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (char === '"') quoted = false;
      else current += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      cells.push(current);
      current = '';
    } else current += char;
  }
  cells.push(current);
  return cells;
}
