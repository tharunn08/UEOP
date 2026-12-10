-- Phase 1: central product master (ADR-0009).
-- Additive only: new tables and new nullable or defaulted columns. Existing rows keep every value.
-- Product codes for existing products are filled in by the application at startup (CatalogService.ensureProductCodes),
-- so this file needs no UPDATE statements.

-- ---- Categories (a category with a parent is a subcategory) -------------------------------------------
CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  parent_id TEXT REFERENCES categories(id),
  name TEXT NOT NULL,
  path_key TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, path_key)
);
CREATE INDEX ix_categories_parent ON categories(parent_id);

-- ---- Product master fields ----------------------------------------------------------------------------
ALTER TABLE products ADD COLUMN product_code TEXT;
ALTER TABLE products ADD COLUMN category_id TEXT REFERENCES categories(id);
ALTER TABLE products ADD COLUMN manufacturer TEXT;
ALTER TABLE products ADD COLUMN short_description TEXT;
ALTER TABLE products ADD COLUMN description TEXT;
ALTER TABLE products ADD COLUMN specifications_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE products ADD COLUMN attributes_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE products ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN archived_at TEXT;
ALTER TABLE products ADD COLUMN merged_into_product_id TEXT REFERENCES products(id);
CREATE UNIQUE INDEX ux_products_code ON products(product_code) WHERE product_code IS NOT NULL;
CREATE INDEX ix_products_category ON products(category_id);

ALTER TABLE skus ADD COLUMN attributes_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE skus ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

-- Identifiers are permanent: a SKU code or product code never changes once issued, and neither row is ever deleted
-- (products are archived or merged instead), so historical orders and ledger rows always resolve.
CREATE TRIGGER skus_code_permanent BEFORE UPDATE OF sku_code ON skus
WHEN NEW.sku_code IS NOT OLD.sku_code
BEGIN SELECT RAISE(ABORT, 'sku_code is permanent'); END;

CREATE TRIGGER products_code_permanent BEFORE UPDATE OF product_code ON products
WHEN OLD.product_code IS NOT NULL AND NEW.product_code IS NOT OLD.product_code
BEGIN SELECT RAISE(ABORT, 'product_code is permanent'); END;

CREATE TRIGGER skus_never_deleted BEFORE DELETE ON skus
BEGIN SELECT RAISE(ABORT, 'SKUs are never deleted; discontinue them instead'); END;

CREATE TRIGGER products_never_deleted BEFORE DELETE ON products
BEGIN SELECT RAISE(ABORT, 'products are never deleted; archive or merge them instead'); END;

-- ---- Images (files live in <data dir>/media, named by content hash, never overwritten) -------------------
CREATE TABLE product_media (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  sku_id TEXT REFERENCES skus(id),
  file_name TEXT NOT NULL,
  original_name TEXT,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  sha256 TEXT NOT NULL,
  alt_text TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
  created_by TEXT,
  created_at TEXT NOT NULL,
  removed_at TEXT,
  removed_by TEXT
);
CREATE INDEX ix_media_product ON product_media(product_id, removed_at, sort_order);
CREATE UNIQUE INDEX ux_media_one_primary ON product_media(product_id)
  WHERE is_primary = 1 AND removed_at IS NULL;

-- ---- Prices: append-only history with effective dates ---------------------------------------------------
CREATE TABLE sku_prices (
  id TEXT PRIMARY KEY,
  sku_id TEXT NOT NULL REFERENCES skus(id),
  kind TEXT NOT NULL CHECK (kind IN ('base', 'mrp', 'business')),
  business_id TEXT REFERENCES businesses(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  effective_from TEXT NOT NULL,
  reason TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  CHECK ((kind = 'business') = (business_id IS NOT NULL))
);
CREATE INDEX ix_sku_prices_lookup ON sku_prices(sku_id, kind, business_id, effective_from);

CREATE TRIGGER sku_prices_no_update BEFORE UPDATE ON sku_prices
BEGIN SELECT RAISE(ABORT, 'price history is append-only'); END;
CREATE TRIGGER sku_prices_no_delete BEFORE DELETE ON sku_prices
BEGIN SELECT RAISE(ABORT, 'price history is append-only'); END;

-- ---- Tax settings with effective dates (business-specific rows override the organization default) --------
CREATE TABLE product_tax_rates (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  business_id TEXT REFERENCES businesses(id),
  hsn_code TEXT NOT NULL,
  gst_rate_bp INTEGER NOT NULL CHECK (gst_rate_bp BETWEEN 0 AND 10000),
  effective_from TEXT NOT NULL,
  note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT
);
CREATE INDEX ix_tax_rates_lookup ON product_tax_rates(product_id, business_id, effective_from);

-- Only the review stamp may change after a tax row is written.
CREATE TRIGGER product_tax_rates_fixed BEFORE UPDATE OF product_id, business_id, hsn_code, gst_rate_bp, effective_from
ON product_tax_rates
BEGIN SELECT RAISE(ABORT, 'tax rows cannot be changed; add a new row with a new effective date'); END;
CREATE TRIGGER product_tax_rates_no_delete BEFORE DELETE ON product_tax_rates
BEGIN SELECT RAISE(ABORT, 'tax history is append-only'); END;

-- ---- Publishing per website ---------------------------------------------------------------------------------
-- sync_status 'waiting' means the publication is recorded and waits for the sync engine (Phase 2).
CREATE TABLE product_publications (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  state TEXT NOT NULL CHECK (state IN ('published', 'unpublished')),
  price_policy TEXT NOT NULL DEFAULT 'central' CHECK (price_policy IN ('central', 'business', 'website')),
  stock_buffer INTEGER NOT NULL DEFAULT 0 CHECK (stock_buffer >= 0),
  max_display_qty INTEGER CHECK (max_display_qty IS NULL OR max_display_qty >= 0),
  published_version INTEGER,
  synced_version INTEGER,
  sync_status TEXT NOT NULL DEFAULT 'waiting' CHECK (sync_status IN ('waiting', 'pending', 'synced', 'failed')),
  last_synced_at TEXT,
  last_error TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (product_id, channel_id)
);
CREATE INDEX ix_publications_channel ON product_publications(channel_id, state);

-- ---- Version history: one full snapshot per approved change ---------------------------------------------------
CREATE TABLE product_versions (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot_json TEXT NOT NULL,
  changed_fields_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT,
  source TEXT NOT NULL DEFAULT 'ueop' CHECK (source IN ('ueop', 'website', 'import', 'system')),
  channel_id TEXT REFERENCES sales_channels(id),
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (product_id, version)
);

CREATE TRIGGER product_versions_no_update BEFORE UPDATE ON product_versions
BEGIN SELECT RAISE(ABORT, 'product versions are append-only'); END;
CREATE TRIGGER product_versions_no_delete BEFORE DELETE ON product_versions
BEGIN SELECT RAISE(ABORT, 'product versions are append-only'); END;
