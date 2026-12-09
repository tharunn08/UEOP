-- UEOP migration 0003: customers, orders, shipments, integration inbox/outbox, channel stock observations
-- and background worker heartbeats.

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  channel_id TEXT REFERENCES sales_channels(id),
  external_ref TEXT,
  name TEXT,
  email TEXT,
  phone TEXT,
  city TEXT,
  state TEXT,
  postal_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_customers_channel_ref ON customers (channel_id, external_ref) WHERE external_ref IS NOT NULL;

-- Fulfilment status and payment status are separate state machines (plan module 6).
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  order_no TEXT NOT NULL UNIQUE,
  external_order_id TEXT NOT NULL,
  customer_id TEXT REFERENCES customers(id),
  fulfilment_status TEXT NOT NULL CHECK (fulfilment_status IN (
    'received', 'awaiting_stock', 'partially_reserved', 'reserved', 'allocated', 'picking', 'packed',
    'partially_dispatched', 'dispatched', 'delivered', 'completed', 'cancelled', 'on_hold'
  )),
  payment_status TEXT NOT NULL CHECK (payment_status IN (
    'pending', 'authorized', 'paid', 'cod', 'failed', 'refunded', 'partially_refunded'
  )),
  hold_reason TEXT,
  is_historical INTEGER NOT NULL DEFAULT 0 CHECK (is_historical IN (0, 1)),
  currency TEXT NOT NULL DEFAULT 'INR',
  total_minor INTEGER NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  placed_at TEXT NOT NULL,
  source_event_id TEXT,
  cancel_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (channel_id, external_order_id)
);
CREATE INDEX ix_orders_business_status ON orders (business_id, fulfilment_status);
CREATE INDEX ix_orders_placed ON orders (placed_at);

CREATE TABLE order_lines (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  line_no INTEGER NOT NULL,
  sku_id TEXT NOT NULL REFERENCES skus(id),
  inventory_owner_business_id TEXT NOT NULL REFERENCES businesses(id),
  external_sku TEXT,
  description TEXT,
  qty_ordered INTEGER NOT NULL CHECK (qty_ordered > 0),
  qty_reserved INTEGER NOT NULL DEFAULT 0 CHECK (qty_reserved >= 0),
  qty_allocated INTEGER NOT NULL DEFAULT 0 CHECK (qty_allocated >= 0),
  qty_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (qty_dispatched >= 0),
  qty_cancelled INTEGER NOT NULL DEFAULT 0 CHECK (qty_cancelled >= 0),
  unit_price_minor INTEGER NOT NULL DEFAULT 0 CHECK (unit_price_minor >= 0),
  CHECK (qty_reserved + qty_allocated + qty_dispatched + qty_cancelled <= qty_ordered),
  UNIQUE (order_id, line_no)
);
CREATE INDEX ix_order_lines_sku ON order_lines (sku_id);

-- Order history: every state change and notable event.
CREATE TABLE order_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL REFERENCES orders(id),
  type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  actor_type TEXT NOT NULL,
  actor_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX ix_order_events_order ON order_events (order_id, seq);

CREATE TABLE shipments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  carrier TEXT,
  tracking_no TEXT,
  status TEXT NOT NULL CHECK (status IN ('dispatched', 'delivered', 'returned')),
  dispatched_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX ix_shipments_order ON shipments (order_id);

-- Durable inbox: an event is stored before it is acknowledged, then processed by the worker.
-- UNIQUE (channel_id, external_event_id) is the duplicate-delivery guard.
CREATE TABLE integration_inbox (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  external_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'ignored', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  locked_until TEXT,
  locked_by TEXT,
  last_error TEXT,
  processed_at TEXT,
  result_json TEXT,
  correlation_id TEXT,
  replay_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE (channel_id, external_event_id)
);
CREATE INDEX ix_inbox_due ON integration_inbox (status, next_attempt_at);

-- Transactional outbox: written in the same transaction as the stock change that caused it.
CREATE TABLE integration_outbox (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  event_type TEXT NOT NULL,
  subject TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'held', 'dead', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  locked_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX ix_outbox_due ON integration_outbox (status, next_attempt_at);
CREATE UNIQUE INDEX ux_outbox_open_subject ON integration_outbox (channel_id, event_type, subject)
  WHERE status IN ('pending', 'held');

-- What each website last reported about its own stock, compared with UEOP. Never overwrites UEOP stock.
CREATE TABLE channel_stock_observations (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES sales_channels(id),
  external_sku TEXT NOT NULL,
  sku_id TEXT REFERENCES skus(id),
  reported_available INTEGER NOT NULL,
  ueop_available INTEGER,
  matched INTEGER NOT NULL CHECK (matched IN (0, 1)),
  observed_at TEXT NOT NULL,
  source_event_id TEXT,
  UNIQUE (channel_id, external_sku)
);

CREATE TABLE worker_heartbeats (
  job TEXT PRIMARY KEY,
  worker_id TEXT NOT NULL,
  last_started_at TEXT,
  last_finished_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_result_json TEXT
);
