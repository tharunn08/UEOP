import { hashPassword } from '../platform/crypto.ts';
import { newId, nowIso } from '../platform/util.ts';
import { SYSTEM_ACTOR, writeAudit } from '../modules/audit/audit.ts';
import { newWebhookSecret } from '../modules/org/routes.ts';
import type { Services } from '../modules/shared.ts';

/** Creates the first super administrator from environment variables, only when no user exists yet. */
export function ensureBootstrapAdmin(s: Services): boolean {
  const admin = s.config.bootstrapAdmin;
  if (!admin) return false;
  if (s.db.get('SELECT 1 FROM users LIMIT 1')) return false;
  const id = newId();
  const now = nowIso();
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO users (id, email, display_name, password_hash, is_super_admin, created_at, updated_at, password_changed_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      id,
      admin.email.toLowerCase(),
      admin.name,
      hashPassword(admin.password),
      now,
      now,
      now,
    );
    writeAudit(s.db, SYSTEM_ACTOR, {
      action: 'user.bootstrap_admin_created',
      entityType: 'user',
      entityId: id,
      details: { email: admin.email },
    });
  });
  s.log.warn(
    'bootstrap super administrator created; remove UEOP_BOOTSTRAP_ADMIN_PASSWORD from the environment',
    { email: admin.email },
  );
  return true;
}

interface DemoSku {
  code: string;
  variant: string;
  attributes: Record<string, string>;
  costRupees: number;
  /** Illustrative prices in rupees. */
  price: number;
  mrp: number;
  reorder: number;
  stock: Array<[warehouse: string, quantity: number]>;
  websiteSku?: string;
}

interface DemoProduct {
  owner: string;
  name: string;
  category: string;
  brand: string;
  hsn: string;
  shortDescription: string;
  description: string;
  specifications: Array<{ label: string; value: string }>;
  skus: DemoSku[];
}

/**
 * Demo data for the first controlled rollout: the three initial businesses, a shared and a separate warehouse,
 * website channels, products and stock. Runs only when UEOP_SEED_DEMO=true and the database has no organizations.
 * All quantities and orders are illustrative.
 */
export function seedDemo(s: Services): boolean {
  if (!s.config.seedDemo) return false;
  if (s.db.get('SELECT 1 FROM organizations LIMIT 1')) return false;
  const now = nowIso();
  const actor = { ...SYSTEM_ACTOR, correlationId: 'seed:demo' };
  const id = () => newId();
  const org = id();
  const business: Record<string, string> = { SOH: id(), NB: id(), IXI: id() };
  const warehouse: Record<string, string> = { BLR1: id(), BLR2: id() };
  const channel: Record<string, string> = {};

  s.db.tx(() => {
    s.db.run(
      'INSERT INTO organizations (id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      org,
      'UEOP-GROUP',
      'UEOP Group',
      now,
      now,
    );
    for (const [code, name, policy] of [
      ['SOH', 'Sake of Health', 'separate'],
      ['NB', 'Nature Blends', 'shared'],
      ['IXI', 'Ixitek', 'shared'],
    ] as const) {
      s.db.run(
        `INSERT INTO businesses (id, organization_id, code, name, inventory_policy, adjustment_approval_threshold, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 10, ?, ?)`,
        business[code]!,
        org,
        code,
        name,
        policy,
        now,
        now,
      );
    }
    s.db.run(
      `INSERT INTO warehouses (id, organization_id, code, name, city, state, capacity_units, created_at, updated_at)
       VALUES (?, ?, 'BLR-CENTRAL', 'Bengaluru Central (shared)', 'Bengaluru', 'Karnataka', 20000, ?, ?)`,
      warehouse.BLR1!,
      org,
      now,
      now,
    );
    s.db.run(
      `INSERT INTO warehouses (id, organization_id, code, name, city, state, capacity_units, created_at, updated_at)
       VALUES (?, ?, 'BLR-NORTH', 'Bengaluru North', 'Bengaluru', 'Karnataka', 8000, ?, ?)`,
      warehouse.BLR2!,
      org,
      now,
      now,
    );
    const link = (b: string, w: string, isDefault: boolean) =>
      s.db.run(
        'INSERT INTO business_warehouses (business_id, warehouse_id, is_default, created_at) VALUES (?, ?, ?, ?)',
        business[b]!,
        warehouse[w]!,
        isDefault,
        now,
      );
    link('SOH', 'BLR1', true);
    link('SOH', 'BLR2', false);
    link('NB', 'BLR1', true);
    link('IXI', 'BLR1', true);
    let zoneSeq = 0;
    for (const w of ['BLR1', 'BLR2']) {
      const zone = id();
      s.db.run(
        `INSERT INTO warehouse_locations (id, warehouse_id, kind, code, name, created_at) VALUES (?, ?, 'zone', ?, 'Zone A', ?)`,
        zone,
        warehouse[w]!,
        `Z${++zoneSeq}-A`,
        now,
      );
      const rack = id();
      s.db.run(
        `INSERT INTO warehouse_locations (id, warehouse_id, parent_id, kind, code, created_at) VALUES (?, ?, ?, 'rack', ?, ?)`,
        rack,
        warehouse[w]!,
        zone,
        `Z${zoneSeq}-A-R01`,
        now,
      );
      const shelf = id();
      s.db.run(
        `INSERT INTO warehouse_locations (id, warehouse_id, parent_id, kind, code, created_at) VALUES (?, ?, ?, 'shelf', ?, ?)`,
        shelf,
        warehouse[w]!,
        rack,
        `Z${zoneSeq}-A-R01-S1`,
        now,
      );
      s.db.run(
        `INSERT INTO warehouse_locations (id, warehouse_id, parent_id, kind, code, created_at) VALUES (?, ?, ?, 'bin', ?, ?)`,
        id(),
        warehouse[w]!,
        shelf,
        `Z${zoneSeq}-A-R01-S1-B01`,
        now,
      );
    }
    for (const [code, b, name, kind, url, wh] of [
      ['sakeofhealth-in', 'SOH', 'sakeofhealth.in', 'website', 'https://sakeofhealth.in', 'BLR1'],
      ['sakeofhealth-com', 'SOH', 'sakeofhealth.com', 'website', 'https://sakeofhealth.com', 'BLR1'],
      ['natureblends-in', 'NB', 'natureblends.in', 'website', 'https://natureblends.in', 'BLR1'],
      ['ixitek-web', 'IXI', 'Ixitek web store', 'website', 'https://ixitek.com', 'BLR1'],
      ['soh-ops', 'SOH', 'Sake of Health – operations desk', 'manual', null, 'BLR1'],
      ['nb-ops', 'NB', 'Nature Blends – operations desk', 'manual', null, 'BLR1'],
      ['ixi-ops', 'IXI', 'Ixitek – operations desk', 'manual', null, 'BLR1'],
    ] as const) {
      channel[code] = id();
      s.db.run(
        `INSERT INTO sales_channels (id, business_id, code, name, kind, base_url, default_warehouse_id, webhook_secret_enc,
           secret_rotated_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        channel[code]!,
        business[b]!,
        code,
        name,
        kind,
        url,
        warehouse[wh]!,
        kind === 'website' ? s.secrets.encrypt(newWebhookSecret()) : null,
        kind === 'website' ? now : null,
        now,
        now,
      );
    }
  });

  const catalog: DemoProduct[] = [
    {
      owner: 'SOH',
      name: 'Multivitamin Gummies',
      category: 'Nutraceuticals / Gummies',
      brand: 'Sake of Health',
      hsn: '21069099',
      shortDescription: 'Daily vitamins and minerals in a mixed-berry gummy.',
      description: 'Demo product description. Replace it with the approved product copy before publishing.',
      specifications: [
        { label: 'Serving', value: '2 gummies a day' },
        { label: 'Suitable for', value: 'Vegetarians' },
      ],
      skus: [
        {
          code: 'SOH-MULTI-30',
          variant: '30 gummies',
          attributes: { Flavour: 'Mixed berry', Pack: '30 gummies' },
          price: 499,
          mrp: 599,
          costRupees: 180,
          reorder: 40,
          stock: [
            ['BLR1', 220],
            ['BLR2', 60],
          ],
          websiteSku: 'multivitamin-gummies-30',
        },
      ],
    },
    {
      owner: 'SOH',
      name: 'Curcumin Gummies',
      category: 'Nutraceuticals / Gummies',
      brand: 'Sake of Health',
      hsn: '21069099',
      shortDescription: 'Turmeric curcumin with black pepper in a mango gummy.',
      description: 'Demo product description. Replace it with the approved product copy before publishing.',
      specifications: [{ label: 'Serving', value: '2 gummies a day' }],
      skus: [
        {
          code: 'SOH-CURC-30',
          variant: '30 gummies',
          attributes: { Flavour: 'Mango', Pack: '30 gummies' },
          price: 549,
          mrp: 649,
          costRupees: 190,
          reorder: 40,
          stock: [['BLR1', 35]],
          websiteSku: 'curcumin-gummies-30',
        },
      ],
    },
    {
      owner: 'SOH',
      name: 'Iron Gummies',
      category: 'Nutraceuticals / Gummies',
      brand: 'Sake of Health',
      hsn: '21069099',
      shortDescription: 'Iron with folic acid in a lychee gummy.',
      description: 'Demo product description. Replace it with the approved product copy before publishing.',
      specifications: [{ label: 'Serving', value: '1 gummy a day' }],
      skus: [
        {
          code: 'SOH-IRON-LYC-30',
          variant: 'Lychee, 30 gummies',
          attributes: { Flavour: 'Lychee', Pack: '30 gummies' },
          price: 449,
          mrp: 549,
          costRupees: 175,
          reorder: 30,
          stock: [
            ['BLR1', 140],
            ['BLR2', 25],
          ],
          websiteSku: 'iron-gummies-lychee-30',
        },
      ],
    },
    {
      owner: 'NB',
      name: 'Demo Herbal Blend',
      category: 'Demo catalogue / Blends',
      brand: 'Nature Blends',
      hsn: '09109100',
      shortDescription: 'Demo product for testing variants and shared stock.',
      description: 'Demo product description.',
      specifications: [],
      skus: [
        {
          code: 'NB-DEMO-100G',
          variant: '100 g',
          attributes: { Weight: '100 g' },
          price: 199,
          mrp: 249,
          costRupees: 120,
          reorder: 25,
          stock: [['BLR1', 90]],
          websiteSku: 'demo-blend-100g',
        },
        {
          code: 'NB-DEMO-250G',
          variant: '250 g',
          attributes: { Weight: '250 g' },
          price: 449,
          mrp: 549,
          costRupees: 260,
          reorder: 15,
          stock: [['BLR1', 12]],
          websiteSku: 'demo-blend-250g',
        },
      ],
    },
    {
      owner: 'IXI',
      name: 'Demo Wellness Kit',
      category: 'Demo catalogue / Kits',
      brand: 'Ixitek',
      hsn: '21069099',
      shortDescription: 'Demo product for testing a separate catalogue.',
      description: 'Demo product description.',
      specifications: [],
      skus: [
        {
          code: 'IXI-DEMO-KIT',
          variant: 'Starter kit',
          attributes: { Kit: 'Starter' },
          price: 999,
          mrp: 1199,
          costRupees: 450,
          reorder: 10,
          stock: [['BLR1', 18]],
          websiteSku: 'demo-wellness-kit',
        },
      ],
    },
  ];
  const skuIds: Record<string, string> = {};
  s.db.tx(() => {
    for (const product of catalog) {
      const productId = id();
      const categoryId = s.catalog.ensureCategoryPath(org, product.category, actor);
      s.db.run(
        `INSERT INTO products (id, organization_id, owner_business_id, product_code, name, category, category_id, brand,
           short_description, description, specifications_json, hsn_code, gst_rate_bp, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1800, ?, ?)`,
        productId,
        org,
        business[product.owner]!,
        s.catalog.nextProductCode(),
        product.name,
        s.catalog.category(categoryId)?.name ?? null,
        categoryId,
        product.brand,
        product.shortDescription,
        product.description,
        JSON.stringify(product.specifications),
        product.hsn,
        now,
        now,
      );
      s.catalog.addTax(
        { id: productId },
        { hsnCode: product.hsn, gstRateBp: 1800, effectiveFrom: now, note: 'Demo value, not reviewed' },
        actor,
      );
      for (const sku of product.skus) {
        const skuId = id();
        skuIds[sku.code] = skuId;
        s.db.run(
          `INSERT INTO skus (id, organization_id, product_id, sku_code, variant_name, attributes_json, unit_cost_minor, reorder_point,
             created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          skuId,
          org,
          productId,
          sku.code,
          sku.variant,
          JSON.stringify(sku.attributes),
          sku.costRupees * 100,
          sku.reorder,
          now,
          now,
        );
        s.catalog.addPrice(
          { id: skuId },
          { kind: 'mrp', amountMinor: sku.mrp * 100, effectiveFrom: now },
          actor,
        );
        s.catalog.addPrice(
          { id: skuId },
          { kind: 'base', amountMinor: sku.price * 100, effectiveFrom: now },
          actor,
        );
        const websiteChannel = { SOH: 'sakeofhealth-in', NB: 'natureblends-in', IXI: 'ixitek-web' }[
          product.owner
        ]!;
        if (sku.websiteSku) {
          s.db.run(
            `INSERT INTO channel_sku_mappings (id, channel_id, external_sku, sku_id, inventory_owner_business_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            id(),
            channel[websiteChannel]!,
            sku.websiteSku,
            skuId,
            business[product.owner]!,
            now,
            now,
          );
        }
      }
      s.catalog.recordInitialVersion(productId, actor, 'system', 'Demo data');
      if (product.owner === 'SOH')
        for (const site of ['sakeofhealth-in', 'sakeofhealth-com'])
          s.db.run(
            `INSERT INTO product_publications (id, product_id, channel_id, state, price_policy, published_version, sync_status,
               created_at, updated_at) VALUES (?, ?, ?, 'published', 'central', 1, 'waiting', ?, ?)`,
            id(),
            productId,
            channel[site]!,
            now,
            now,
          );
    }
    // Model B: Nature Blends lets Ixitek sell its 100 g blend from Nature Blends stock.
    s.db.run(
      `INSERT INTO stock_sharing_grants (id, owner_business_id, grantee_business_id, sku_id, created_at) VALUES (?, ?, ?, ?, ?)`,
      id(),
      business.NB!,
      business.IXI!,
      skuIds['NB-DEMO-100G']!,
      now,
    );
    s.db.run(
      `INSERT INTO channel_sku_mappings (id, channel_id, external_sku, sku_id, inventory_owner_business_id, created_at, updated_at)
       VALUES (?, ?, 'nb-blend-100g', ?, ?, ?, ?)`,
      id(),
      channel['ixitek-web']!,
      skuIds['NB-DEMO-100G']!,
      business.NB!,
      now,
      now,
    );
  });

  for (const product of catalog) {
    for (const sku of product.skus) {
      for (const [w, quantity] of sku.stock) {
        s.inventory.receive(actor, {
          ownerBusinessId: business[product.owner]!,
          warehouseId: warehouse[w]!,
          supplierReference: 'OPENING-BALANCE',
          notes: 'Demo opening stock',
          lines: [{ skuId: skuIds[sku.code]!, quantity }],
        });
      }
    }
  }

  const customers = [
    'Asha R',
    'Vikram S',
    'Meera K',
    'Rahul P',
    'Divya N',
    'Karthik M',
    'Sneha L',
    'Arjun T',
  ];
  const cities = ['Bengaluru', 'Mysuru', 'Chennai', 'Hyderabad', 'Pune', 'Mumbai', 'Kochi', 'Delhi'];
  const plan: Array<{
    channel: string;
    lines: Array<[string, number, number]>;
    payment: 'paid' | 'pending' | 'cod';
    steps: string[];
  }> = [
    {
      channel: 'soh-ops',
      lines: [['SOH-MULTI-30', 2, 49900]],
      payment: 'paid',
      steps: ['allocate', 'pick', 'pack', 'dispatch', 'deliver'],
    },
    {
      channel: 'soh-ops',
      lines: [['SOH-IRON-LYC-30', 3, 44900]],
      payment: 'paid',
      steps: ['allocate', 'pick', 'pack', 'dispatch'],
    },
    {
      channel: 'soh-ops',
      lines: [
        ['SOH-CURC-30', 4, 52900],
        ['SOH-MULTI-30', 1, 49900],
      ],
      payment: 'cod',
      steps: ['allocate', 'pick'],
    },
    { channel: 'soh-ops', lines: [['SOH-MULTI-30', 1, 49900]], payment: 'pending', steps: [] },
    { channel: 'nb-ops', lines: [['NB-DEMO-250G', 6, 69900]], payment: 'paid', steps: ['allocate'] },
    { channel: 'nb-ops', lines: [['NB-DEMO-100G', 3, 34900]], payment: 'paid', steps: [] },
    {
      channel: 'ixi-ops',
      lines: [['IXI-DEMO-KIT', 2, 129900]],
      payment: 'paid',
      steps: ['allocate', 'pick', 'pack'],
    },
    { channel: 'nb-ops', lines: [['NB-DEMO-250G', 10, 69900]], payment: 'paid', steps: [] },
  ];
  plan.forEach((entry, index) => {
    const { orderId } = s.orders.create(actor, {
      channelId: channel[entry.channel]!,
      externalOrderId: `DEMO-${1001 + index}`,
      placedAt: new Date(Date.now() - (plan.length - index) * 7 * 3_600_000).toISOString(),
      paymentStatus: entry.payment,
      customer: { externalRef: `demo-${index}`, name: customers[index], city: cities[index], state: 'Demo' },
      lines: entry.lines.map(([code, quantity, price]) => ({
        skuId: skuIds[code]!,
        quantity,
        unitPriceMinor: price,
      })),
    });
    for (const step of entry.steps) {
      if (step === 'allocate') s.orders.allocate(orderId, actor);
      if (step === 'pick') s.orders.advance(orderId, 'picking', actor);
      if (step === 'pack') s.orders.advance(orderId, 'packed', actor);
      if (step === 'dispatch')
        s.orders.dispatch(orderId, actor, { carrier: 'Demo Courier', trackingNo: `DC${100200 + index}` });
      if (step === 'deliver') s.orders.advance(orderId, 'delivered', actor);
    }
  });

  const transferId = s.transfers.create(actor, {
    sourceOwnerBusinessId: business.SOH!,
    destinationOwnerBusinessId: business.SOH!,
    sourceWarehouseId: warehouse.BLR1!,
    destinationWarehouseId: warehouse.BLR2!,
    notes: 'Rebalance north warehouse',
    lines: [{ skuId: skuIds['SOH-MULTI-30']!, quantity: 30 }],
  });
  s.transfers.dispatch(actor, transferId);
  s.db.tx(() => s.inventory.reconcile('system:seed'));
  s.log.info('demo data seeded', { organization: 'UEOP Group' });
  return true;
}
