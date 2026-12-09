import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, type App } from '../apps/api/src/app.ts';
import { loadConfig, type Config } from '../apps/api/src/platform/config.ts';
import { hashPassword, signPayload } from '../apps/api/src/platform/crypto.ts';
import { createLogger } from '../apps/api/src/platform/logger.ts';
import { newId, nowIso } from '../apps/api/src/platform/util.ts';
import type { Services } from '../apps/api/src/modules/shared.ts';

export const PASSWORD = 'Test-password-123';
export const CHANNEL_SECRET = 'whsec_test_secret_for_channel_a_0123456789';

export interface Fixture {
  org: string;
  bizA: string;
  bizB: string;
  w1: string;
  w2: string;
  skuA1: string;
  skuA2: string;
  skuB1: string;
  channelA: string;
  channelAManual: string;
  channelB: string;
  users: Record<'super' | 'adminA' | 'adminB' | 'managerA' | 'inventoryA' | 'staffW1', string>;
}

export interface Response<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export class Client {
  private cookie = '';
  private csrf = '';
  readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response<T>> {
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf && method !== 'GET') headers['x-csrf-token'] = this.csrf;
    const res = await fetch(this.base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0]!;
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  get = <T = any>(path: string) => this.request<T>('GET', path);
  post = <T = any>(path: string, body: unknown = {}) => this.request<T>('POST', path, body);
  patch = <T = any>(path: string, body: unknown) => this.request<T>('PATCH', path, body);
  del = <T = any>(path: string) => this.request<T>('DELETE', path);

  async login(email: string, password = PASSWORD): Promise<this> {
    const res = await this.post('/api/v1/auth/login', { email, password });
    if (res.status !== 200)
      throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
    this.csrf = res.body.csrfToken;
    return this;
  }
}

export interface TestApp {
  app: App;
  s: Services;
  base: string;
  ids: Fixture;
  config: Config;
  as(user: keyof Fixture['users']): Promise<Client>;
  anonymous(): Client;
  sendEvent(
    event: Record<string, unknown>,
    options?: { secret?: string; timestamp?: number; channelCode?: string },
  ): Promise<Response>;
  runWorker(): Promise<void>;
  close(): Promise<void>;
}

const EMAILS: Record<keyof Fixture['users'], string> = {
  super: 'super@test.local',
  adminA: 'admin.a@test.local',
  adminB: 'admin.b@test.local',
  managerA: 'manager.a@test.local',
  inventoryA: 'inventory.a@test.local',
  staffW1: 'staff.w1@test.local',
};

/**
 * Starts a real HTTP server on a random port with an in-memory database and a known fixture:
 * business A (separate inventory) and B, warehouse W1 shared by A and B, W2 used only by A,
 * a website channel for A with a known webhook secret, and one user per role under test.
 */
export async function startTestApp(
  env: Record<string, string> = {},
  overrides: Partial<Config> = {},
): Promise<TestApp> {
  const config = loadConfig(
    { NODE_ENV: 'test', UEOP_DATABASE_FILE: ':memory:', LOG_LEVEL: 'error', ...env },
    overrides,
  );
  const app = createApp(config, createLogger('error'));
  const s = app.services;
  const now = nowIso();
  const ids = {} as Fixture;
  ids.org = newId();
  ids.bizA = newId();
  ids.bizB = newId();
  ids.w1 = newId();
  ids.w2 = newId();
  const passwordHash = hashPassword(PASSWORD);
  s.db.tx(() => {
    s.db.run(
      `INSERT INTO organizations (id, code, name, created_at, updated_at) VALUES (?, 'ORG', 'Test Org', ?, ?)`,
      ids.org,
      now,
      now,
    );
    for (const [id, code] of [
      [ids.bizA, 'A'],
      [ids.bizB, 'B'],
    ] as const) {
      s.db.run(
        `INSERT INTO businesses (id, organization_id, code, name, adjustment_approval_threshold, created_at, updated_at) VALUES (?, ?, ?, ?, 10, ?, ?)`,
        id,
        ids.org,
        code,
        `Business ${code}`,
        now,
        now,
      );
    }
    for (const [id, code] of [
      [ids.w1, 'W1'],
      [ids.w2, 'W2'],
    ] as const) {
      s.db.run(
        `INSERT INTO warehouses (id, organization_id, code, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        ids.org,
        code,
        `Warehouse ${code}`,
        now,
        now,
      );
    }
    const link = (b: string, w: string, d: boolean) =>
      s.db.run(
        'INSERT INTO business_warehouses (business_id, warehouse_id, is_default, created_at) VALUES (?, ?, ?, ?)',
        b,
        w,
        d,
        now,
      );
    link(ids.bizA, ids.w1, true);
    link(ids.bizA, ids.w2, false);
    link(ids.bizB, ids.w1, true);
    const product = (owner: string, name: string, skus: Array<[string, string]>) => {
      const productId = newId();
      s.db.run(
        `INSERT INTO products (id, organization_id, owner_business_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        productId,
        ids.org,
        owner,
        name,
        now,
        now,
      );
      return skus.map(([code, key]) => {
        const skuId = newId();
        s.db.run(
          `INSERT INTO skus (id, organization_id, product_id, sku_code, unit_cost_minor, reorder_point, created_at, updated_at) VALUES (?, ?, ?, ?, 10000, 5, ?, ?)`,
          skuId,
          ids.org,
          productId,
          code,
          now,
          now,
        );
        (ids as unknown as Record<string, string>)[key] = skuId;
        return skuId;
      });
    };
    product(ids.bizA, 'Product A', [
      ['A-001', 'skuA1'],
      ['A-002', 'skuA2'],
    ]);
    product(ids.bizB, 'Product B', [['B-001', 'skuB1']]);
    ids.channelA = newId();
    ids.channelAManual = newId();
    ids.channelB = newId();
    s.db.run(
      `INSERT INTO sales_channels (id, business_id, code, name, kind, default_warehouse_id, webhook_secret_enc, created_at, updated_at)
       VALUES (?, ?, 'site-a', 'Site A', 'website', ?, ?, ?, ?)`,
      ids.channelA,
      ids.bizA,
      ids.w1,
      s.secrets.encrypt(CHANNEL_SECRET),
      now,
      now,
    );
    s.db.run(
      `INSERT INTO sales_channels (id, business_id, code, name, kind, default_warehouse_id, created_at, updated_at) VALUES (?, ?, 'ops-a', 'Ops A', 'manual', ?, ?, ?)`,
      ids.channelAManual,
      ids.bizA,
      ids.w1,
      now,
      now,
    );
    s.db.run(
      `INSERT INTO sales_channels (id, business_id, code, name, kind, default_warehouse_id, created_at, updated_at) VALUES (?, ?, 'ops-b', 'Ops B', 'manual', ?, ?, ?)`,
      ids.channelB,
      ids.bizB,
      ids.w1,
      now,
      now,
    );
    s.db.run(
      `INSERT INTO channel_sku_mappings (id, channel_id, external_sku, sku_id, inventory_owner_business_id, created_at, updated_at) VALUES (?, ?, 'web-a-001', ?, ?, ?, ?)`,
      newId(),
      ids.channelA,
      ids.skuA1,
      ids.bizA,
      now,
      now,
    );
    ids.users = {} as Fixture['users'];
    for (const [key, email] of Object.entries(EMAILS) as Array<[keyof Fixture['users'], string]>) {
      const id = newId();
      ids.users[key] = id;
      s.db.run(
        `INSERT INTO users (id, email, display_name, password_hash, is_super_admin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        email,
        key,
        passwordHash,
        key === 'super',
        now,
        now,
      );
    }
    const grant = (user: string, role: string, type: string, scope: string) =>
      s.db.run(
        `INSERT INTO role_assignments (id, user_id, role, scope_type, scope_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        newId(),
        user,
        role,
        type,
        scope,
        now,
      );
    grant(ids.users.adminA, 'business_admin', 'business', ids.bizA);
    grant(ids.users.adminB, 'business_admin', 'business', ids.bizB);
    grant(ids.users.managerA, 'business_manager', 'business', ids.bizA);
    grant(ids.users.inventoryA, 'inventory_manager', 'business', ids.bizA);
    grant(ids.users.staffW1, 'warehouse_staff', 'warehouse', ids.w1);
  });

  const server: Server = createServer((req, res) => void app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    app,
    s,
    base,
    ids,
    config,
    as: (user) => new Client(base).login(EMAILS[user]),
    anonymous: () => new Client(base),
    async sendEvent(event, options = {}) {
      const body = JSON.stringify(event);
      const res = await fetch(`${base}/api/v1/integrations/${options.channelCode ?? 'site-a'}/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ueop-signature': signPayload(options.secret ?? CHANNEL_SECRET, body, options.timestamp),
        },
        body,
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
    },
    async runWorker() {
      await app.worker.runOnce('inbox');
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
    },
  };
}

/** Posts stock directly through the service (fast setup for tests). */
export function receiveStock(
  t: TestApp,
  owner: string,
  warehouse: string,
  sku: string,
  quantity: number,
): void {
  t.s.inventory.receive(
    { type: 'system', id: null },
    { ownerBusinessId: owner, warehouseId: warehouse, lines: [{ skuId: sku, quantity }] },
  );
}

export function balance(t: TestApp, owner: string, warehouse: string, sku: string, status = 'sellable') {
  return {
    ...(t.s.db.get<{ on_hand: number; reserved: number; allocated: number }>(
      'SELECT on_hand, reserved, allocated FROM inventory_balances WHERE owner_business_id = ? AND warehouse_id = ? AND sku_id = ? AND stock_status = ?',
      owner,
      warehouse,
      sku,
      status,
    ) ?? { on_hand: 0, reserved: 0, allocated: 0 }),
  };
}

export function orderEvent(
  id: string,
  orderId: string,
  lines: Array<{ sku: string; quantity: number }>,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    type: 'order.created',
    version: 1,
    occurred_at: new Date().toISOString(),
    data: {
      order_id: orderId,
      payment: { status: 'paid' },
      customer: { id: `cust-${orderId}`, name: 'Test Customer' },
      lines,
      ...extra,
    },
  };
}
