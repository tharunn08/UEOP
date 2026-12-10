import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../apps/api/src/app.ts';
import { loadConfig } from '../../apps/api/src/platform/config.ts';
import { createLogger } from '../../apps/api/src/platform/logger.ts';
import { PASSWORD, receiveStock, startTestApp, type TestApp } from '../helpers.ts';

describe('authentication and sessions', () => {
  let t: TestApp;
  before(async () => (t = await startTestApp()));
  after(() => t.close());

  it('logs in with an HttpOnly, SameSite=Strict cookie and rejects wrong passwords', async () => {
    const client = t.anonymous();
    const bad = await client.post('/api/v1/auth/login', {
      email: 'admin.a@test.local',
      password: 'Wrong-password-1',
    });
    assert.equal(bad.status, 401);
    const good = await client.post('/api/v1/auth/login', { email: 'ADMIN.A@test.local', password: PASSWORD });
    assert.equal(good.status, 200);
    const cookie = good.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.ok(good.body.csrfToken);
    const audit = t.s.db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM audit_log WHERE action = 'auth.login' AND outcome = 'failure'`,
    )!;
    assert.ok(audit.n >= 1);
  });

  it('requires a session for business APIs', async () => {
    const res = await t.anonymous().get('/api/v1/inventory/balances');
    assert.equal(res.status, 401);
  });

  it('requires the CSRF header and JSON content type on changes', async () => {
    const client = await t.as('adminA');
    const withoutCsrf = await fetch(`${t.base}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: (client as any).cookie },
      body: '{}',
    });
    assert.equal(withoutCsrf.status, 403);
    const form = await fetch(`${t.base}/api/v1/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: (client as any).cookie,
        'x-csrf-token': (client as any).csrf,
      },
      body: 'a=b',
    });
    assert.equal(form.status, 415);
  });

  it('ends the session on logout', async () => {
    const client = await t.as('managerA');
    assert.equal((await client.post('/api/v1/auth/logout')).status, 200);
    assert.equal((await client.get('/api/v1/auth/me')).status, 401);
  });

  it('locks the account after repeated failures', async () => {
    const client = t.anonymous();
    for (let i = 0; i < 10; i++)
      await client.post('/api/v1/auth/login', {
        email: 'inventory.a@test.local',
        password: 'Wrong-password-1',
      });
    const res = await client.post('/api/v1/auth/login', {
      email: 'inventory.a@test.local',
      password: PASSWORD,
    });
    assert.ok(res.status === 423 || res.status === 429, `expected lock, got ${res.status}`);
    t.s.db.run(
      'UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE email = ?',
      'inventory.a@test.local',
    );
  });

  it('sends security headers', async () => {
    const res = await t.anonymous().get('/api/health/live');
    assert.match(res.headers.get('content-security-policy')!, /default-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.headers.get('x-request-id'));
  });
});

describe('tenant isolation (no cross-business data leakage)', () => {
  let t: TestApp;
  before(async () => {
    t = await startTestApp();
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 50);
    receiveStock(t, t.ids.bizB, t.ids.w1, t.ids.skuB1, 40);
  });
  after(() => t.close());

  it('lists only the caller’s business stock', async () => {
    const a = await (await t.as('adminA')).get('/api/v1/inventory/balances');
    const b = await (await t.as('adminB')).get('/api/v1/inventory/balances');
    assert.deepEqual([...new Set(a.body.items.map((i: any) => i.owner_business_id))], [t.ids.bizA]);
    assert.deepEqual([...new Set(b.body.items.map((i: any) => i.owner_business_id))], [t.ids.bizB]);
  });

  it('blocks direct access to another business and records the attempt', async () => {
    const b = await t.as('adminB');
    const read = await b.get(`/api/v1/inventory/availability?skuId=${t.ids.skuA1}&businessId=${t.ids.bizA}`);
    assert.equal(read.status, 403);
    const write = await b.post('/api/v1/inventory/receipts', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      lines: [{ skuId: t.ids.skuA1, quantity: 5 }],
    });
    assert.equal(write.status, 403);
    const denied = t.s.db.get<{ n: number }>(
      `SELECT COUNT(*) n FROM audit_log WHERE outcome = 'denied' AND actor_id = ?`,
      t.ids.users.adminB,
    )!;
    assert.ok(denied.n >= 2);
  });

  it('does not show another business’s orders', async () => {
    const a = await t.as('adminA');
    const created = await a.post('/api/v1/orders', {
      channelId: t.ids.channelAManual,
      paymentStatus: 'paid',
      lines: [{ skuId: t.ids.skuA1, quantity: 1 }],
    });
    assert.equal(created.status, 201);
    const b = await t.as('adminB');
    assert.equal((await b.get('/api/v1/orders')).body.items.length, 0);
    assert.equal((await b.get(`/api/v1/orders/${created.body.orderId}`)).status, 403);
  });

  it('limits warehouse staff to their warehouse', async () => {
    const staff = await t.as('staffW1');
    const inW1 = await staff.post('/api/v1/inventory/receipts', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      lines: [{ skuId: t.ids.skuA1, quantity: 2 }],
    });
    assert.equal(inW1.status, 201);
    const inW2 = await staff.post('/api/v1/inventory/receipts', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w2,
      lines: [{ skuId: t.ids.skuA1, quantity: 2 }],
    });
    assert.equal(inW2.status, 403);
    const adjust = await staff.post('/api/v1/inventory/adjustments', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      skuId: t.ids.skuA1,
      direction: 'decrease',
      quantity: 1,
      reason: 'count',
    });
    assert.equal(adjust.status, 403);
  });

  it('stops privilege escalation when granting roles', async () => {
    const manager = await t.as('managerA');
    const res = await manager.post(`/api/v1/users/${t.ids.users.staffW1}/roles`, {
      role: 'business_admin',
      scopeType: 'business',
      scopeId: t.ids.bizA,
    });
    assert.equal(res.status, 403);
    const admin = await t.as('adminA');
    const crossBusiness = await admin.post(`/api/v1/users/${t.ids.users.staffW1}/roles`, {
      role: 'salesperson',
      scopeType: 'business',
      scopeId: t.ids.bizB,
    });
    assert.equal(crossBusiness.status, 403);
    const ok = await admin.post(`/api/v1/users/${t.ids.users.staffW1}/roles`, {
      role: 'salesperson',
      scopeType: 'business',
      scopeId: t.ids.bizA,
    });
    assert.equal(ok.status, 201);
  });
});

describe('health, readiness and setup mode', () => {
  it('reports readiness and protects metrics with a token', async () => {
    const t = await startTestApp({ UEOP_METRICS_TOKEN: 'metrics-token-123' });
    try {
      const ready = await t.anonymous().get('/api/health/ready');
      assert.equal(ready.status, 200);
      assert.equal(ready.body.status, 'ready');
      assert.equal((await t.anonymous().get('/api/metrics')).status, 401);
      const metrics = await t
        .anonymous()
        .request('GET', '/api/metrics', undefined, { authorization: 'Bearer metrics-token-123' });
      assert.equal(metrics.status, 200);
      assert.match(String(metrics.body), /ueop_inbox_backlog/);
    } finally {
      await t.close();
    }
  });

  it('refuses business traffic until production secrets are configured', async () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      UEOP_DATABASE_FILE: ':memory:',
      LOG_LEVEL: 'error',
      HOME: '/tmp',
    });
    const app = createApp(config, createLogger('error'));
    const server = createServer((q, r) => void app.handle(q, r));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.equal((await fetch(`${base}/api/health/live`)).status, 200);
      const ready = await fetch(`${base}/api/health/ready`);
      assert.equal(ready.status, 503);
      assert.deepEqual(((await ready.json()) as any).checks.setup, ['UEOP_SECRET_KEY is not set']);
      const api = await fetch(`${base}/api/v1/auth/me`);
      assert.equal(api.status, 503);
      const body = (await api.json()) as any;
      assert.equal(body.error.code, 'setup_required');
      assert.match(body.error.message, /UEOP_SECRET_KEY is not set/);
    } finally {
      server.close();
      await app.close();
    }
  });

  it('explains a short bootstrap password instead of crashing, and ignores it once an admin exists', async () => {
    const fresh = await startTestApp({
      UEOP_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.com',
      UEOP_BOOTSTRAP_ADMIN_PASSWORD: 'abc123',
    });
    try {
      // startTestApp creates users after createApp, so this instance saw an empty database.
      const ready = (await (await fetch(`${fresh.base}/api/health/ready`)).json()) as any;
      assert.match(ready.checks.setup[0], /at least 12 characters/);
      const session = await fetch(`${fresh.base}/api/v1/auth/session`);
      assert.equal(session.status, 503);
      assert.match(((await session.json()) as any).error.message, /UEOP_BOOTSTRAP_ADMIN_PASSWORD/);
    } finally {
      await fresh.close();
    }

    const dir = mkdtempSync(join(tmpdir(), 'ueop-bootstrap-'));
    const env = {
      NODE_ENV: 'test',
      UEOP_DATABASE_FILE: join(dir, 'ueop.sqlite'),
      LOG_LEVEL: 'error',
      UEOP_BOOTSTRAP_ADMIN_EMAIL: 'owner@example.com',
    };
    try {
      const first = createApp(
        loadConfig({ ...env, UEOP_BOOTSTRAP_ADMIN_PASSWORD: 'long-enough-passw0rd' }),
        createLogger('error'),
      );
      assert.ok(first.services.db.get('SELECT 1 AS one FROM users LIMIT 1'));
      await first.close();
      const later = loadConfig({ ...env, UEOP_BOOTSTRAP_ADMIN_PASSWORD: 'abc123' });
      const second = createApp(later, createLogger('error'));
      assert.deepEqual(later.setupProblems, []);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session probe', () => {
  it('answers 200 for signed-out visitors and returns the session when signed in', async () => {
    const t = await startTestApp();
    try {
      const anonymous = await t.anonymous().get('/api/v1/auth/session');
      assert.equal(anonymous.status, 200);
      assert.equal(anonymous.body.authenticated, false);
      const signedIn = await (await t.as('adminA')).get('/api/v1/auth/session');
      assert.equal(signedIn.body.authenticated, true);
      assert.ok(signedIn.body.permissions.includes('inventory.read'));
      assert.ok(signedIn.body.csrfToken);
    } finally {
      await t.close();
    }
  });
});
