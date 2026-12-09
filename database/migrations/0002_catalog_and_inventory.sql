-- UEOP migration 0002: product master, channel SKU mapping, inventory balances, the immutable inventory
-- ledger, reservations, approvals, goods receipts, transfers and reconciliation.

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  owner_business_id TEXT REFERENCES businesses(id),
  name TEXT NOT NULL,
  category TEXT,
  brand TEXT,
  hsn_code TEXT,
  gst_rate_bp INTEGER CHECK (gst_rate_bp IS NULL OR gst_rate_bp BETWEEN 0 AND 10000),
  track_batches INTEGER NOT NULL DEFAULT 0 CHECK (track_batches IN (0, 1)),
  track_expiry INTEGER NOT NULL DEFAULT 0 CHECK (track_expiry IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'discontinued')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_products_org ON products (organization_id);

CREATE TABLE skus (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  sku_code TEXT NOT NULL,
  variant_name TEXT,
  barcode TEXT,
  uom TEXT NOT NULL DEFAULT 'EA',
  unit_cost_minor INTEGER NOT NULL DEFAULT 0 CHECK (unit_cost_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  reorder_point INTEGER NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'discontinued')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, sku_code)
);
CREATE UNIQUE INDEX ux_skus_barcode ON skus (organization_id, barcode) WHERE barcode IS NOT NULL;
CREATE INDEX ix_skus_product ON skus (product_id);

-- A website's own identifier for a product is mapped explicitly; the same SKU is never assumed everywhere.
CREATE TABLE channel_sku_mappings (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  external_sku TEXT NOT NULL,
  external_product_id TEXT,
  sku_id TEXT NOT NULL REFERENCES skus(id),
  inventory_owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  publish_availability INTEGER NOT NULL DEFAULT 1 CHECK (publish_availability IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (channel_id, external_sku)
);
CREATE INDEX ix_mappings_sku ON channel_sku_mappings (sku_id, inventory_owner_business_id);

-- Model B (shared inventory): the owner lets another business sell from its stock. Attribution stays traceable.
CREATE TABLE stock_sharing_grants (
  id TEXT PRIMARY KEY,
  owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  grantee_business_id TEXT NOT NULL REFERENCES businesses(id),
  sku_id TEXT REFERENCES skus(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK (owner_business_id <> grantee_business_id)
);
CREATE INDEX ix_grants_grantee ON stock_sharing_grants (grantee_business_id, status);

-- Current position per owner + SKU + warehouse + stock status. The ledger is the source of truth;
-- balances are maintained in the same transaction and checked by reconciliation.
-- Buckets are disjoint: available = on_hand - reserved - allocated (ADR-0005).
CREATE TABLE inventory_balances (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  sku_id TEXT NOT NULL REFERENCES skus(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  stock_status TEXT NOT NULL CHECK (stock_status IN ('sellable', 'damaged', 'quarantine', 'expired', 'returned')),
  on_hand INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  allocated INTEGER NOT NULL DEFAULT 0 CHECK (allocated >= 0),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  CHECK (reserved + allocated <= on_hand),
  CHECK (stock_status = 'sellable' OR (reserved = 0 AND allocated = 0)),
  UNIQUE (owner_business_id, sku_id, warehouse_id, stock_status)
);
CREATE INDEX ix_balances_sku ON inventory_balances (sku_id, stock_status);
CREATE INDEX ix_balances_wh ON inventory_balances (warehouse_id);

-- Every posted movement, with before and after balances. Never updated or deleted; corrections are new rows.
CREATE TABLE inventory_ledger (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  organization_id TEXT NOT NULL,
  owner_business_id TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  warehouse_id TEXT NOT NULL,
  location_id TEXT,
  stock_status TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN (
    'RECEIPT', 'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'RESERVE', 'RELEASE', 'ALLOCATE', 'DEALLOCATE',
    'DISPATCH', 'TRANSFER_OUT', 'TRANSFER_IN', 'STATUS_OUT', 'STATUS_IN', 'RETURN_IN', 'REVERSAL'
  )),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  uom TEXT NOT NULL,
  delta_on_hand INTEGER NOT NULL,
  delta_reserved INTEGER NOT NULL,
  delta_allocated INTEGER NOT NULL,
  before_on_hand INTEGER NOT NULL,
  after_on_hand INTEGER NOT NULL,
  before_reserved INTEGER NOT NULL,
  after_reserved INTEGER NOT NULL,
  before_allocated INTEGER NOT NULL,
  after_allocated INTEGER NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reverses_movement_id TEXT REFERENCES inventory_ledger(id),
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  reason TEXT,
  approval_id TEXT,
  correlation_id TEXT,
  created_at TEXT NOT NULL,
  CHECK (after_on_hand = before_on_hand + delta_on_hand),
  CHECK (after_reserved = before_reserved + delta_reserved),
  CHECK (after_allocated = before_allocated + delta_allocated)
);
CREATE INDEX ix_ledger_position ON inventory_ledger (owner_business_id, sku_id, warehouse_id, stock_status);
CREATE INDEX ix_ledger_reference ON inventory_ledger (reference_type, reference_id);
CREATE INDEX ix_ledger_created ON inventory_ledger (created_at);

CREATE TRIGGER inventory_ledger_no_update BEFORE UPDATE ON inventory_ledger
BEGIN
  SELECT RAISE(ABORT, 'inventory_ledger is immutable: post a reversal instead');
END;

CREATE TRIGGER inventory_ledger_no_delete BEFORE DELETE ON inventory_ledger
BEGIN
  SELECT RAISE(ABORT, 'inventory_ledger is immutable: post a reversal instead');
END;

-- Lifecycle: active (counts in reserved, always has expires_at) -> allocated (counts in allocated)
-- -> consumed (dispatched). Or released / expired, which give the stock back.
CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  selling_business_id TEXT NOT NULL REFERENCES businesses(id),
  owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  sku_id TEXT NOT NULL REFERENCES skus(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  order_id TEXT NOT NULL,
  order_line_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'allocated', 'consumed', 'released', 'expired')),
  expires_at TEXT,
  allocated_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'active' OR expires_at IS NOT NULL)
);
CREATE INDEX ix_reservations_order ON reservations (order_id);
CREATE INDEX ix_reservations_active ON reservations (status, expires_at);

-- Configurable approvals for genuinely sensitive actions. The requester can never approve their own request.
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  kind TEXT NOT NULL CHECK (kind IN ('inventory_adjustment')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'failed', 'cancelled')),
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  requested_by TEXT NOT NULL REFERENCES users(id),
  requested_at TEXT NOT NULL,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  result_json TEXT,
  CHECK (decided_by IS NULL OR decided_by <> requested_by)
);
CREATE INDEX ix_approvals_status ON approvals (business_id, status);

CREATE TABLE goods_receipts (
  id TEXT PRIMARY KEY,
  grn_no TEXT NOT NULL UNIQUE,
  organization_id TEXT NOT NULL,
  owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  supplier_reference TEXT,
  notes TEXT,
  received_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE goods_receipt_lines (
  id TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL REFERENCES goods_receipts(id),
  sku_id TEXT NOT NULL REFERENCES skus(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  stock_status TEXT NOT NULL CHECK (stock_status IN ('sellable', 'quarantine', 'damaged'))
);

-- Source, in-transit and destination are accounted separately: dispatch never creates destination stock.
CREATE TABLE stock_transfers (
  id TEXT PRIMARY KEY,
  transfer_no TEXT NOT NULL UNIQUE,
  organization_id TEXT NOT NULL,
  source_owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  destination_owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  source_warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  destination_warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  status TEXT NOT NULL CHECK (status IN (
    'requested', 'dispatched', 'partially_received', 'received', 'closed_with_discrepancy', 'cancelled'
  )),
  notes TEXT,
  requested_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dispatched_at TEXT,
  closed_at TEXT,
  CHECK (source_warehouse_id <> destination_warehouse_id OR source_owner_business_id <> destination_owner_business_id)
);
CREATE INDEX ix_transfers_status ON stock_transfers (status);

CREATE TABLE stock_transfer_lines (
  id TEXT PRIMARY KEY,
  transfer_id TEXT NOT NULL REFERENCES stock_transfers(id),
  sku_id TEXT NOT NULL REFERENCES skus(id),
  qty_requested INTEGER NOT NULL CHECK (qty_requested > 0),
  qty_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (qty_dispatched >= 0),
  qty_received INTEGER NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  qty_discrepancy INTEGER NOT NULL DEFAULT 0 CHECK (qty_discrepancy >= 0),
  qty_returned INTEGER NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  discrepancy_reason TEXT,
  CHECK (qty_dispatched <= qty_requested),
  CHECK (qty_received + qty_discrepancy + qty_returned <= qty_dispatched)
);
CREATE INDEX ix_transfer_lines_transfer ON stock_transfer_lines (transfer_id);

CREATE TABLE reconciliation_runs (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  triggered_by TEXT NOT NULL,
  balances_checked INTEGER NOT NULL,
  mismatches INTEGER NOT NULL,
  details_json TEXT NOT NULL DEFAULT '[]'
);
