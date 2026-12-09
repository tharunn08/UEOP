-- UEOP migration 0001: organizations, businesses, warehouses, channels, identity and audit.
-- Conventions: TEXT UUID primary keys, ISO-8601 UTC timestamps in TEXT, quantities as INTEGER base units,
-- money as INTEGER minor units (paise). See docs/database/DATA-MODEL.md.

CREATE TABLE organizations (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE businesses (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  legal_name TEXT,
  gstin TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  inventory_policy TEXT NOT NULL DEFAULT 'separate' CHECK (inventory_policy IN ('separate', 'shared')),
  adjustment_approval_threshold INTEGER NOT NULL DEFAULT 10 CHECK (adjustment_approval_threshold >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, code)
);
CREATE INDEX ix_businesses_org ON businesses (organization_id);

-- A warehouse is a physical place. It is never the same thing as a business (plan section 2.1).
CREATE TABLE warehouses (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  city TEXT,
  state TEXT,
  country TEXT NOT NULL DEFAULT 'IN',
  capacity_units INTEGER CHECK (capacity_units IS NULL OR capacity_units >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (organization_id, code)
);

-- Zone -> rack -> shelf -> bin hierarchy inside a warehouse.
CREATE TABLE warehouse_locations (
  id TEXT PRIMARY KEY,
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  parent_id TEXT REFERENCES warehouse_locations(id),
  kind TEXT NOT NULL CHECK (kind IN ('zone', 'rack', 'shelf', 'bin')),
  code TEXT NOT NULL,
  name TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (warehouse_id, code)
);

-- Which businesses may store and fulfil from which warehouse. Shared warehouses have several rows.
CREATE TABLE business_warehouses (
  business_id TEXT NOT NULL REFERENCES businesses(id),
  warehouse_id TEXT NOT NULL REFERENCES warehouses(id),
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (business_id, warehouse_id)
);
CREATE INDEX ix_business_warehouses_wh ON business_warehouses (warehouse_id);

-- A website, marketplace or API client that sells for a business.
CREATE TABLE sales_channels (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('website', 'marketplace', 'manual', 'api')),
  base_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'disconnected')),
  default_warehouse_id TEXT REFERENCES warehouses(id),
  webhook_secret_enc TEXT,
  secret_rotated_at TEXT,
  outbound_url TEXT,
  last_event_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_channels_business ON sales_channels (business_id);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  is_super_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_super_admin IN (0, 1)),
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  last_login_at TEXT,
  password_changed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- RBAC with scope: a role is always granted for one organization, business or warehouse.
CREATE TABLE role_assignments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('organization', 'business', 'warehouse')),
  scope_id TEXT NOT NULL,
  granted_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (user_id, role, scope_type, scope_id)
);
CREATE INDEX ix_role_assignments_user ON role_assignments (user_id);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf_token TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX ix_sessions_user ON sessions (user_id);

-- Append-only audit trail for critical actions, including denied attempts.
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  occurred_at TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service', 'system', 'integration')),
  actor_id TEXT,
  action TEXT NOT NULL,
  organization_id TEXT,
  business_id TEXT,
  warehouse_id TEXT,
  entity_type TEXT,
  entity_id TEXT,
  outcome TEXT NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'denied', 'failure')),
  ip TEXT,
  correlation_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX ix_audit_occurred ON audit_log (occurred_at);
CREATE INDEX ix_audit_entity ON audit_log (entity_type, entity_id);
CREATE INDEX ix_audit_business ON audit_log (business_id);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;

CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'audit_log is append-only');
END;
