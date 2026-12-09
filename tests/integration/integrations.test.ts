import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { signPayload, verifySignature } from '../../apps/api/src/platform/crypto.ts';
import { MAX_INBOX_ATTEMPTS } from '../../apps/api/src/modules/integrations/integrations.ts';
import { balance, CHANNEL_SECRET, orderEvent, receiveStock, startTestApp, type TestApp } from '../helpers.ts';

const inbox = (t: TestApp, eventId: string) =>
  t.s.db.get<{ status: string; attempts: number; last_error: string | null; id: string }>(
    'SELECT id, status, attempts, last_error FROM integration_inbox WHERE external_event_id = ?',
    eventId,
  );

describe('website -> UEOP synchronisation (Sake of Health journey)', () => {
  let t: TestApp;
  before(async () => {
    t = await startTestApp();
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 10);
  });
  after(() => t.close());

  it('accepts a signed order event, stores it durably and processes it in the background', async () => {
    const res = await t.sendEvent(orderEvent('evt-1', 'SOH-1001', [{ sku: 'web-a-001', quantity: 2 }]));
    assert.equal(res.status, 202);
    assert.equal(res.body.status, 'accepted');
    assert.equal(inbox(t, 'evt-1')!.status, 'pending', 'HTTP success does not mean processing finished');
    await t.runWorker();
    assert.equal(inbox(t, 'evt-1')!.status, 'processed');
    const order = t.s.orders.findByExternal(t.ids.channelA, 'SOH-1001')!;
    assert.equal(order.fulfilment_status, 'reserved');
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, 2);
  });

  it('processes the same webhook delivered several times only once', async () => {
    const event = orderEvent('evt-dup', 'SOH-1002', [{ sku: 'web-a-001', quantity: 1 }]);
    const responses = await Promise.all([t.sendEvent(event), t.sendEvent(event), t.sendEvent(event)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 202]);
    await t.runWorker();
    await t.sendEvent(event);
    await t.runWorker();
    assert.equal(
      t.s.db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM integration_inbox WHERE external_event_id = 'evt-dup'`,
      )!.n,
      1,
    );
    assert.equal(
      t.s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM orders WHERE external_order_id = 'SOH-1002'`)!.n,
      1,
    );
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, 3);
  });

  it('treats a different event for the same order as a duplicate order, not a second deduction', async () => {
    await t.sendEvent(orderEvent('evt-dup-2', 'SOH-1002', [{ sku: 'web-a-001', quantity: 1 }]));
    await t.runWorker();
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, 3);
  });

  it('rejects bad or stale signatures and reused event ids', async () => {
    const bad = await t.sendEvent(orderEvent('evt-bad', 'X-1', [{ sku: 'web-a-001', quantity: 1 }]), {
      secret: 'wrong-secret',
    });
    assert.equal(bad.status, 401);
    const stale = await t.sendEvent(orderEvent('evt-old', 'X-2', [{ sku: 'web-a-001', quantity: 1 }]), {
      timestamp: Math.floor(Date.now() / 1000) - 3600,
    });
    assert.equal(stale.status, 401);
    const reused = await t.sendEvent(orderEvent('evt-1', 'SOH-9999', [{ sku: 'web-a-001', quantity: 9 }]));
    assert.equal(reused.status, 409);
    assert.equal(inbox(t, 'evt-bad'), undefined);
  });

  it('keeps events that arrive while the worker is down and processes them later in order', async () => {
    // Worker not running: events pile up in the durable inbox.
    await t.sendEvent({
      id: 'evt-pay-early',
      type: 'payment.updated',
      version: 1,
      data: { order_id: 'SOH-1003', status: 'failed' },
    });
    await t.sendEvent(
      orderEvent('evt-order-late', 'SOH-1003', [{ sku: 'web-a-001', quantity: 1 }], {
        payment: { status: 'pending' },
      }),
    );
    assert.equal(
      t.s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM integration_inbox WHERE status = 'pending'`)!.n,
      2,
    );
    await t.runWorker();
    // payment.updated ran before its order existed: it is retried later instead of being lost.
    const early = inbox(t, 'evt-pay-early')!;
    assert.equal(early.status, 'pending');
    assert.match(early.last_error!, /not known yet/);
    t.s.db.run(
      `UPDATE integration_inbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = ?`,
      early.id,
    );
    await t.runWorker();
    assert.equal(inbox(t, 'evt-pay-early')!.status, 'processed');
    const order = t.s.orders.findByExternal(t.ids.channelA, 'SOH-1003')!;
    assert.equal(order.payment_status, 'failed');
    assert.equal(order.fulfilment_status, 'on_hold');
  });

  it('recovers when a worker crashes after claiming an event', async () => {
    await t.sendEvent(orderEvent('evt-crash', 'SOH-1004', [{ sku: 'web-a-001', quantity: 1 }]));
    t.s.integrations.processDue('worker-a', 10, { crashAfterClaim: () => true });
    assert.equal(inbox(t, 'evt-crash')!.status, 'processing');
    t.s.integrations.processDue('worker-b', 10);
    assert.equal(inbox(t, 'evt-crash')!.status, 'processing', 'lease not expired yet; nobody else takes it');
    t.s.db.run(
      `UPDATE integration_inbox SET locked_until = '2000-01-01T00:00:00.000Z' WHERE external_event_id = 'evt-crash'`,
    );
    t.s.integrations.processDue('worker-b', 10);
    assert.equal(inbox(t, 'evt-crash')!.status, 'processed');
    assert.equal(
      t.s.db.get<{ n: number }>(`SELECT COUNT(*) n FROM orders WHERE external_order_id = 'SOH-1004'`)!.n,
      1,
    );
  });

  it('dead-letters an unmapped SKU after retries, then replays it once mapped (with audit)', async () => {
    await t.sendEvent(orderEvent('evt-unmapped', 'SOH-1005', [{ sku: 'web-new-sku', quantity: 1 }]));
    for (let i = 0; i < MAX_INBOX_ATTEMPTS; i++) {
      t.s.db.run(
        `UPDATE integration_inbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE external_event_id = 'evt-unmapped'`,
      );
      await t.runWorker();
    }
    const dead = inbox(t, 'evt-unmapped')!;
    assert.equal(dead.status, 'dead');
    assert.equal(dead.attempts, MAX_INBOX_ATTEMPTS);
    const admin = await t.as('adminA');
    const mapped = await admin.post('/api/v1/channel-mappings', {
      channelId: t.ids.channelA,
      externalSku: 'web-new-sku',
      skuId: t.ids.skuA1,
    });
    assert.equal(mapped.status, 201);
    assert.equal((await admin.post(`/api/v1/integrations/inbox/${dead.id}/replay`)).status, 200);
    await t.runWorker();
    assert.equal(inbox(t, 'evt-unmapped')!.status, 'processed');
    assert.ok(
      t.s.db.get(
        `SELECT 1 FROM audit_log WHERE action = 'integration.event_replayed' AND entity_id = ?`,
        dead.id,
      ),
    );
    const health = await admin.get('/api/v1/integrations/health');
    const site = health.body.items.find((c: any) => c.code === 'site-a');
    assert.equal(site.dead_letters, 0);
    assert.ok(site.retries > 0);
  });

  it('imports historical orders without deducting stock again', async () => {
    const before = balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1);
    const ledgerBefore = t.s.db.get<{ n: number }>('SELECT COUNT(*) n FROM inventory_ledger')!.n;
    await t.sendEvent(
      orderEvent('evt-hist', 'SOH-OLD-1', [{ sku: 'web-a-001', quantity: 7 }], {
        historical: true,
        historical_status: 'completed',
      }),
    );
    await t.runWorker();
    const order = t.s.orders.findByExternal(t.ids.channelA, 'SOH-OLD-1')!;
    assert.equal(order.is_historical, 1);
    assert.equal(order.fulfilment_status, 'completed');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
    assert.equal(t.s.db.get<{ n: number }>('SELECT COUNT(*) n FROM inventory_ledger')!.n, ledgerBefore);
    await t.app.worker.runOnce('backorders');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
  });

  it('records website stock as an observation and flags mismatches without overwriting UEOP stock', async () => {
    const before = balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1);
    await t.sendEvent({
      id: 'evt-inv',
      type: 'inventory.reported',
      version: 1,
      data: { items: [{ sku: 'web-a-001', available: 999 }] },
    });
    await t.runWorker();
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
    const mismatches = await (await t.as('adminA')).get('/api/v1/integrations/mismatches');
    assert.equal(mismatches.body.items.length, 1);
    assert.equal(mismatches.body.items[0].reported_available, 999);
  });

  it('dead-letters unsupported event versions immediately and ignores unknown types', async () => {
    await t.sendEvent({ id: 'evt-v2', type: 'order.created', version: 2, data: {} });
    await t.sendEvent({ id: 'evt-unknown', type: 'loyalty.points', version: 1, data: {} });
    await t.runWorker();
    assert.equal(inbox(t, 'evt-v2')!.status, 'dead');
    assert.equal(inbox(t, 'evt-unknown')!.status, 'ignored');
  });

  it('refuses events from a disconnected website', async () => {
    t.s.db.run(`UPDATE sales_channels SET status = 'disconnected' WHERE id = ?`, t.ids.channelA);
    const res = await t.sendEvent(orderEvent('evt-off', 'SOH-1006', [{ sku: 'web-a-001', quantity: 1 }]));
    assert.equal(res.status, 403);
    t.s.db.run(`UPDATE sales_channels SET status = 'active' WHERE id = ?`, t.ids.channelA);
  });
});

describe('UEOP -> website synchronisation', () => {
  let t: TestApp;
  before(async () => (t = await startTestApp()));
  after(() => t.close());

  it('writes availability to the outbox in the same transaction as the stock change and holds it until a URL exists', () => {
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 12);
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 3);
    const rows = t.s.db.all<{ status: string; payload_json: string }>(
      `SELECT status, payload_json FROM integration_outbox WHERE channel_id = ?`,
      t.ids.channelA,
    );
    assert.equal(rows.length, 1, 'one open message per SKU, always the latest number');
    assert.equal(rows[0]!.status, 'held');
    assert.equal(JSON.parse(rows[0]!.payload_json).available, 15);
  });

  it('pushes signed availability updates to the website and retries failures', async () => {
    const received: Array<{ body: string; signature: string }> = [];
    let failNext = true;
    const site = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (failNext) {
          failNext = false;
          res.writeHead(503).end();
          return;
        }
        received.push({ body, signature: String(req.headers['x-ueop-signature']) });
        res.writeHead(200).end('{}');
      });
    });
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/ueop`;
    t.s.db.run('UPDATE sales_channels SET outbound_url = ? WHERE id = ?', url, t.ids.channelA);
    try {
      const first = await t.s.integrations.deliverOutbox();
      assert.deepEqual(first, { delivered: 0, failed: 1 });
      t.s.db.run(
        `UPDATE integration_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE status = 'pending'`,
      );
      const second = await t.s.integrations.deliverOutbox();
      assert.deepEqual(second, { delivered: 1, failed: 0 });
      assert.equal(received.length, 1);
      assert.equal(verifySignature(CHANNEL_SECRET, received[0]!.body, received[0]!.signature).ok, true);
      const message = JSON.parse(received[0]!.body);
      assert.equal(message.type, 'inventory.availability_changed');
      assert.deepEqual(
        { sku: message.data.sku, available: message.data.available },
        { sku: 'web-a-001', available: 15 },
      );
    } finally {
      site.close();
    }
  });

  it('serves a signed pull feed of availability', async () => {
    const signature = signPayload(CHANNEL_SECRET, '');
    const res = await fetch(`${t.base}/api/v1/integrations/site-a/availability`, {
      headers: { 'x-ueop-signature': signature },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { items: unknown };
    assert.deepEqual(body.items, [{ sku: 'web-a-001', available: 15 }]);
    const unsigned = await fetch(`${t.base}/api/v1/integrations/site-a/availability`);
    assert.equal(unsigned.status, 401);
  });
});
