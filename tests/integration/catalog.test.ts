import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startTestApp, type Client, type TestApp } from '../helpers.ts';

/** A real PNG header: signature + IHDR chunk with the given size. Enough for UEOP to identify and measure it. */
function png(width: number, height: number, salt = 0): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 6;
  const tail = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, salt]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, tail]);
}

describe('product master', () => {
  let t: TestApp;
  let admin: Client;
  let dataDir: string;

  before(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'ueop-catalog-'));
    t = await startTestApp({ UEOP_DATA_DIR: dataDir });
    admin = await t.as('adminA');
  });
  after(async () => {
    await t.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function createProduct(name: string, sku: string, extra: Record<string, unknown> = {}) {
    const res = await admin.post('/api/v1/products', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      name,
      shortDescription: 'Daily essentials in a gummy.',
      skus: [
        {
          skuCode: sku,
          variantName: '60 gummies',
          attributes: { Flavour: 'Mixed berry', Pack: '60 gummies' },
          unitCostMinor: 21000,
          basePriceMinor: 59900,
          mrpMinor: 79900,
        },
      ],
      ...extra,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body as { id: string; product_code: string };
  }

  it('gives every product a permanent readable code, including products that existed before codes', async () => {
    const created = await createProduct('Multivitamin Gummies', 'SOH-MV-60');
    assert.match(created.product_code, /^UEOP-P\d{3,}$/);
    // The fixture's products were inserted without codes; the startup backfill names them.
    assert.ok(t.s.catalog.ensureProductCodes() >= 2);
    const codes = t.s.db.all<{ product_code: string }>('SELECT product_code FROM products');
    assert.ok(codes.every((row) => /^UEOP-P\d{3,}$/.test(row.product_code)));
    assert.equal(new Set(codes.map((row) => row.product_code)).size, codes.length);
    assert.throws(
      () => t.s.db.run('UPDATE products SET product_code = ? WHERE id = ?', 'UEOP-P999', created.id),
      /product_code is permanent/,
    );
    assert.throws(() => t.s.db.run('DELETE FROM products WHERE id = ?', created.id), /never deleted/);
  });

  it('keeps SKU codes permanent at the API and in the database', async () => {
    const res = await admin.patch(`/api/v1/skus/${t.ids.skuA1}`, { skuCode: 'A-001-NEW' });
    assert.equal(res.status, 422);
    assert.equal(res.body.error.code, 'sku_code_permanent');
    assert.throws(
      () => t.s.db.run('UPDATE skus SET sku_code = ? WHERE id = ?', 'A-001-NEW', t.ids.skuA1),
      /sku_code is permanent/,
    );
    assert.throws(() => t.s.db.run('DELETE FROM skus WHERE id = ?', t.ids.skuA1), /never deleted/);
  });

  it('records a full snapshot per change and nothing when nothing changed', async () => {
    const product = await createProduct('Iron Gummies', 'SOH-FE-60');
    let detail = (await admin.get(`/api/v1/products/${product.id}`)).body;
    assert.equal(detail.product.version, 1);
    assert.equal(detail.versions, 1);

    const edit = await admin.patch(`/api/v1/products/${product.id}`, {
      name: 'Iron + Folic Acid Gummies',
      description: 'Gentle on the stomach.',
      specifications: [{ label: 'Serving', value: '2 gummies' }],
      attributes: { Form: 'Gummy' },
    });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal(edit.body.product.version, 2);

    const same = await admin.patch(`/api/v1/products/${product.id}`, { name: 'Iron + Folic Acid Gummies' });
    assert.equal(same.body.product.version, 2, 'an edit that changes nothing creates no version');

    const versions = (await admin.get(`/api/v1/products/${product.id}/versions`)).body.items;
    assert.deepEqual(
      versions.map((row: { version: number }) => row.version),
      [2, 1],
    );
    assert.deepEqual(JSON.parse(versions[0].changed_fields_json).sort(), [
      'attributes',
      'description',
      'name',
      'specifications',
    ]);
    const v2 = (await admin.get(`/api/v1/products/${product.id}/versions/2`)).body.snapshot;
    assert.equal(v2.name, 'Iron + Folic Acid Gummies');
    assert.deepEqual(v2.specifications, [{ label: 'Serving', value: '2 gummies' }]);
    assert.equal(v2.skus[0].skuCode, 'SOH-FE-60');
    assert.deepEqual(v2.skus[0].attributes, { Flavour: 'Mixed berry', Pack: '60 gummies' });
    assert.equal(v2.skus[0].prices.baseMinor, 59900);
    assert.equal(
      JSON.stringify(v2).includes('21000'),
      false,
      'unit cost never appears in a website snapshot',
    );
    const v1 = (await admin.get(`/api/v1/products/${product.id}/versions/1`)).body.snapshot;
    assert.equal(v1.name, 'Iron Gummies');
    assert.throws(
      () => t.s.db.run(`UPDATE product_versions SET summary = 'x' WHERE product_id = ?`, product.id),
      /append-only/,
    );
    detail = (await admin.get(`/api/v1/products/${product.id}`)).body;
    assert.equal(detail.versions, 2);
  });

  it('keeps price history, never lets a price exceed the MRP, and applies future prices only on their date', async () => {
    const product = await createProduct('Curcumin Gummies', 'SOH-CU-60');
    const skuId = (await admin.get(`/api/v1/products/${product.id}`)).body.skus[0].id;

    const above = await admin.post(`/api/v1/skus/${skuId}/prices`, { kind: 'base', amountMinor: 89900 });
    assert.equal(above.status, 422);
    assert.equal(above.body.error.code, 'price_above_mrp');
    const lowMrp = await admin.post(`/api/v1/skus/${skuId}/prices`, { kind: 'mrp', amountMinor: 50000 });
    assert.equal(lowMrp.status, 422);

    const now = await admin.post(`/api/v1/skus/${skuId}/prices`, {
      kind: 'base',
      amountMinor: 64900,
      reason: 'New season price',
    });
    assert.equal(now.status, 201, JSON.stringify(now.body));
    assert.equal(now.body.prices.base, 64900);

    const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await admin.post(`/api/v1/skus/${skuId}/prices`, {
      kind: 'base',
      amountMinor: 69900,
      effectiveFrom: future,
    });
    const detail = (await admin.get(`/api/v1/products/${product.id}`)).body;
    assert.equal(detail.skus[0].prices.baseMinor, 64900, 'a future price is not current yet');
    assert.equal(detail.skus[0].scheduledPrices[0].amountMinor, 69900);
    assert.equal(t.s.catalog.currentPrices(skuId, future).base, 69900);

    const business = await admin.post(`/api/v1/skus/${skuId}/prices`, {
      kind: 'business',
      businessId: t.ids.bizA,
      amountMinor: 62900,
    });
    assert.equal(business.status, 201);
    assert.equal(business.body.prices.business[t.ids.bizA], 62900);

    const history = (await admin.get(`/api/v1/skus/${skuId}/prices`)).body.items;
    assert.equal(history.length, 5, 'MRP, opening base, new base, future base, business price');
    assert.throws(() => t.s.db.run('DELETE FROM sku_prices WHERE sku_id = ?', skuId), /append-only/);

    const inventory = await t.as('inventoryA');
    const denied = await inventory.post(`/api/v1/skus/${skuId}/prices`, { kind: 'base', amountMinor: 1000 });
    assert.equal(denied.status, 403, 'changing prices needs the catalog.price permission');
  });

  it('warns about a product name that already exists and lists duplicate groups', async () => {
    await createProduct('Probiotic Gummies', 'SOH-PB-60');
    const again = await admin.post('/api/v1/products', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      name: 'probiotic   gummies!',
      skus: [{ skuCode: 'SOH-PB-30' }],
    });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'possible_duplicate');
    assert.equal(again.body.error.details.candidates[0].name, 'Probiotic Gummies');
    const forced = await admin.post('/api/v1/products', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      name: 'Probiotic Gummies',
      allowSimilarName: true,
      skus: [{ skuCode: 'SOH-PB-30' }],
    });
    assert.equal(forced.status, 201);
    const groups = (await admin.get('/api/v1/catalog/duplicates')).body.groups;
    assert.ok(
      groups.some((g: Array<{ name: string }>) => g.length === 2 && g[0]!.name === 'Probiotic Gummies'),
    );
  });

  it('stores images by content, serves them with stable cached addresses and keeps removed files reachable', async () => {
    const product = await createProduct('Sleep Gummies', 'SOH-SL-60');
    const upload = (data: Buffer, extra: Record<string, unknown> = {}) =>
      admin.post(`/api/v1/products/${product.id}/media`, {
        fileName: 'front.png',
        dataBase64: data.toString('base64'),
        ...extra,
      });
    const first = await upload(png(800, 600), { altText: 'Front of the jar' });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.match(first.body.url, /^\/media\/[a-f0-9]{64}\.png$/);
    assert.equal(first.body.media[0].is_primary, 1, 'the first image becomes the main image');
    assert.equal(first.body.media[0].width, 800);

    const image = await fetch(t.base + first.body.url);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.match(image.headers.get('cache-control') ?? '', /immutable/);
    assert.equal(image.headers.get('cross-origin-resource-policy'), 'cross-origin');

    const second = await upload(png(400, 400, 1), { primary: true });
    assert.equal(second.body.media.filter((m: { is_primary: number }) => m.is_primary).length, 1);
    assert.equal(second.body.media[0].url, second.body.url, 'the new main image is listed first');

    const notImage = await upload(Buffer.from('<svg onload="alert(1)"></svg> padding padding'));
    assert.equal(notImage.status, 422);
    assert.equal(notImage.body.error.code, 'invalid_image');

    const removed = await admin.post(`/api/v1/media/${second.body.id}/remove`);
    assert.equal(removed.body.media.length, 1);
    assert.equal(removed.body.media[0].is_primary, 1, 'the remaining image becomes the main image');
    assert.equal(
      (await fetch(t.base + second.body.url)).status,
      200,
      'pages already showing it keep working',
    );
    assert.equal((await fetch(`${t.base}/media/..%2F..%2Fsecret.key`)).status, 404);
    assert.equal((await fetch(`${t.base}/media/${'0'.repeat(64)}.png`)).status, 404);
    const snapshot = t.s.catalog.snapshot(product.id);
    assert.equal(snapshot.images.length, 1);
    assert.equal(snapshot.images[0]!.altText, 'Front of the jar');
  });

  it('publishes only active, priced products to eligible websites and unpublishes on archive', async () => {
    const product = await createProduct('Zinc Gummies', 'SOH-ZN-60');
    const manager = await t.as('managerA');
    let detail = (await manager.get(`/api/v1/products/${product.id}`)).body;
    const websites = detail.publications.map((p: { channelId: string }) => p.channelId);
    assert.ok(websites.includes(t.ids.channelA));
    assert.ok(!websites.includes(t.ids.channelB), 'business B’s website needs a stock-sharing grant first');
    assert.ok(!websites.includes(t.ids.channelAManual), 'manual desks are not websites');

    const otherSite = await manager.post(`/api/v1/products/${product.id}/publications`, {
      channelId: t.ids.channelB,
      state: 'published',
    });
    assert.equal(otherSite.status, 422);

    const policy = await manager.post(`/api/v1/products/${product.id}/publications`, {
      channelId: t.ids.channelA,
      state: 'published',
      pricePolicy: 'business',
    });
    assert.equal(policy.status, 422);
    assert.equal(policy.body.error.code, 'missing_price');

    const published = await manager.post(`/api/v1/products/${product.id}/publications`, {
      channelId: t.ids.channelA,
      state: 'published',
      stockBuffer: 5,
    });
    assert.equal(published.status, 200, JSON.stringify(published.body));
    const pub = published.body.publications.find(
      (p: { channelId: string }) => p.channelId === t.ids.channelA,
    );
    assert.equal(pub.state, 'published');
    assert.equal(pub.syncStatus, 'waiting');
    assert.equal(pub.stockBuffer, 5);
    assert.equal(pub.publishedVersion, published.body.product.version);

    const archived = await admin.post(`/api/v1/products/${product.id}/archive`, {
      reason: 'Discontinued line',
    });
    assert.equal(archived.body.product.status, 'discontinued');
    detail = archived.body;
    assert.equal(
      detail.publications.find((p: { channelId: string }) => p.channelId === t.ids.channelA).state,
      'unpublished',
    );
    const republish = await manager.post(`/api/v1/products/${product.id}/publications`, {
      channelId: t.ids.channelA,
      state: 'published',
    });
    assert.equal(republish.status, 422);
    const restored = await admin.post(`/api/v1/products/${product.id}/restore`);
    assert.equal(restored.body.product.status, 'active');

    const otherAdmin = await t.as('adminB');
    assert.equal((await otherAdmin.get(`/api/v1/products/${product.id}`)).status, 404);
  });

  it('organizes products into categories and subcategories', async () => {
    const top = await admin.post('/api/v1/categories', { organizationId: t.ids.org, name: 'Nutraceuticals' });
    assert.equal(top.status, 403, 'a business admin cannot change the organization’s category tree');
    const sup = await t.as('super');
    const nutra = await sup.post('/api/v1/categories', { organizationId: t.ids.org, name: 'Nutraceuticals' });
    assert.equal(nutra.status, 201);
    const gummies = await sup.post('/api/v1/categories', {
      organizationId: t.ids.org,
      name: 'Gummies',
      parentId: nutra.body.id,
    });
    assert.equal(gummies.body.path, 'Nutraceuticals / Gummies');
    const deeper = await sup.post('/api/v1/categories', {
      organizationId: t.ids.org,
      name: 'X',
      parentId: gummies.body.id,
    });
    assert.equal(deeper.status, 422);
    const duplicate = await sup.post('/api/v1/categories', {
      organizationId: t.ids.org,
      name: 'nutraceuticals',
    });
    assert.equal(duplicate.status, 409);

    const product = await createProduct('Vitamin C Gummies', 'SOH-VC-60', { categoryId: gummies.body.id });
    const detail = (await admin.get(`/api/v1/products/${product.id}`)).body;
    assert.equal(detail.product.category.path, 'Nutraceuticals / Gummies');
    const filtered = (await admin.get(`/api/v1/products?categoryId=${gummies.body.id}`)).body.items;
    assert.deepEqual(
      filtered.map((p: { id: string }) => p.id),
      [product.id],
    );
  });

  it('imports a full catalogue from CSV and exports it in the same format', async () => {
    const csv = [
      'sku_code,product_name,variant_name,attributes,barcode,uom,category,brand,short_description,hsn_code,gst_rate,mrp,base_price,unit_cost,reorder_point',
      'NB-SOAP-CH,Chandan Soap,Chandan,Scent=Chandan; Weight=100 g,8901000000017,EA,Personal care / Soaps,Nature Blends,Handmade soap,34011190,18,249,199,62.50,20',
      'NB-SOAP-RO,Chandan Soap,Rose,Scent=Rose; Weight=100 g,,EA,Personal care / Soaps,Nature Blends,Handmade soap,34011190,18,249,199,62.50,20',
      'NB-OIL-HB,"Hair Oil, Bhringraj",200 ml,,,,Personal care,Nature Blends,,,,399,349,,',
    ].join('\n');
    const res = await admin.post('/api/v1/products/import', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      csv,
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { imported: 3, products: 2 });

    const soap = (await admin.get('/api/v1/products?q=Chandan')).body.items[0];
    assert.equal(soap.sku_count, 2);
    assert.equal(soap.category_path, 'Personal care / Soaps');
    const detail = (await admin.get(`/api/v1/products/${soap.id}`)).body;
    assert.deepEqual(detail.skus[0].attributes, { Scent: 'Chandan', Weight: '100 g' });
    assert.equal(detail.skus[0].prices.mrpMinor, 24900);
    assert.equal(detail.tax.current.gstRateBp, 1800);

    const again = await admin.post('/api/v1/products/import', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      csv: 'sku_code,product_name,base_price,mrp\nNB-SOAP-NEEM,chandan soap,99,90',
    });
    assert.equal(again.status, 422);
    const errors = again.body.error.details.errors.map((e: { error: string }) => e.error).join(' | ');
    assert.match(errors, /base_price cannot be above mrp/);

    const sameName = await admin.post('/api/v1/products/import', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      csv: 'sku_code,product_name\nNB-SOAP-NEEM,chandan soap',
    });
    assert.match(sameName.body.error.details.errors[0].error, /already exists/);

    await admin.patch(`/api/v1/products/${soap.id}`, { shortDescription: '=HYPERLINK("http://x")' });
    const exported = await admin.get(`/api/v1/catalog/export?organizationId=${t.ids.org}`);
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get('content-type') ?? '', /text\/csv/);
    const text = String(exported.body);
    // (fetch removes the byte-order mark that lets Excel read the file as UTF-8.)
    assert.ok(text.startsWith('product_code,product_name,sku_code'));
    assert.match(text, /NB-SOAP-CH,Chandan,Scent=Chandan; Weight=100 g/);
    assert.match(text, /"'=HYPERLINK\(""http:\/\/x""\)"/, 'formulas are neutralised for spreadsheets');
    assert.match(text, /"Hair Oil, Bhringraj"/);
    assert.match(text, /,62\.50,/, 'unit cost is included for catalogue managers');
  });

  it('merges a duplicate into the master product without touching SKU codes or history', async () => {
    const master = await createProduct('Biotin Gummies', 'SOH-BT-60');
    const duplicate = await admin.post('/api/v1/products', {
      organizationId: t.ids.org,
      ownerBusinessId: t.ids.bizA,
      name: 'Biotin Gummies',
      allowSimilarName: true,
      skus: [{ skuCode: 'SOH-BT-30', variantName: '30 gummies' }],
    });
    const merged = await admin.post(`/api/v1/products/${duplicate.body.id}/merge`, {
      intoProductId: master.id,
      reason: 'Same product entered twice',
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.deepEqual(merged.body.skus.map((k: { sku_code: string }) => k.sku_code).sort(), [
      'SOH-BT-30',
      'SOH-BT-60',
    ]);
    const source = (await admin.get(`/api/v1/products/${duplicate.body.id}`)).body.product;
    assert.equal(source.status, 'discontinued');
    assert.equal(source.merged_into_product_code, master.product_code);
    const locked = await admin.patch(`/api/v1/products/${duplicate.body.id}`, { name: 'x' });
    assert.equal(locked.status, 409);
    const listed = (await admin.get('/api/v1/products?q=Biotin')).body.items;
    assert.equal(listed.length, 1, 'merged products are hidden from the list');
    const audit = t.s.db.get<{ details_json: string }>(
      `SELECT details_json FROM audit_log WHERE action = 'product.merged' AND entity_id = ?`,
      duplicate.body.id,
    );
    assert.match(audit!.details_json, /Same product entered twice/);
  });

  it('keeps tax settings dated and append-only, and records who reviewed them', async () => {
    const product = await createProduct('Omega Gummies', 'SOH-OM-60');
    const set = await admin.post(`/api/v1/products/${product.id}/tax`, {
      hsnCode: '21069099',
      gstRateBp: 1800,
      note: 'Food supplement',
    });
    assert.equal(set.status, 201, JSON.stringify(set.body));
    assert.equal(set.body.current.reviewed, false);
    const legacy = t.s.db.get<{ hsn_code: string; gst_rate_bp: number }>(
      'SELECT hsn_code, gst_rate_bp FROM products WHERE id = ?',
      product.id,
    );
    assert.deepEqual({ ...legacy }, { hsn_code: '21069099', gst_rate_bp: 1800 });

    const manager = await t.as('managerA');
    const notAllowed = await manager.post(`/api/v1/tax-rates/${set.body.current.id}/review`, {});
    assert.equal(notAllowed.status, 403);
    const reviewed = await admin.post(`/api/v1/tax-rates/${set.body.current.id}/review`, {
      note: 'Checked by CA',
    });
    assert.equal(reviewed.body.current.reviewed, true);
    assert.throws(
      () => t.s.db.run('UPDATE product_tax_rates SET gst_rate_bp = 500 WHERE id = ?', set.body.current.id),
      /cannot be changed/,
    );
  });
});
