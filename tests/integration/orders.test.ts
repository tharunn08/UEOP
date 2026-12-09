import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { balance, receiveStock, startTestApp, type TestApp } from '../helpers.ts';

describe('order lifecycle', () => {
  let t: TestApp;
  before(async () => {
    t = await startTestApp();
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 20);
  });
  after(() => t.close());

  const create = async (quantity: number, paymentStatus = 'paid') => {
    const client = await t.as('adminA');
    const res = await client.post('/api/v1/orders', {
      channelId: t.ids.channelAManual,
      paymentStatus,
      lines: [{ skuId: t.ids.skuA1, quantity, unitPriceMinor: 49900 }],
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { client, id: res.body.orderId as string, order: res.body.order };
  };

  it('reserves, allocates, picks, packs, dispatches and delivers with full traceability', async () => {
    const { client, id, order } = await create(3);
    assert.equal(order.fulfilment_status, 'reserved');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), {
      on_hand: 20,
      reserved: 3,
      allocated: 0,
    });
    for (const step of ['allocate', 'pick', 'pack'])
      assert.equal((await client.post(`/api/v1/orders/${id}/${step}`)).status, 200);
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), {
      on_hand: 20,
      reserved: 0,
      allocated: 3,
    });
    const dispatched = await client.post(`/api/v1/orders/${id}/dispatch`, {
      carrier: 'Courier',
      trackingNo: 'TRK1',
    });
    assert.equal(dispatched.body.fulfilment_status, 'dispatched');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), {
      on_hand: 17,
      reserved: 0,
      allocated: 0,
    });
    assert.equal((await client.post(`/api/v1/orders/${id}/deliver`)).body.fulfilment_status, 'delivered');
    const detail = await client.get(`/api/v1/orders/${id}`);
    assert.deepEqual(detail.body.events.map((e: any) => e.to_status).filter(Boolean), [
      'received',
      'reserved',
      'allocated',
      'picking',
      'packed',
      'dispatched',
      'delivered',
    ]);
    const movements = t.s.db.all<{ movement_type: string }>(
      `SELECT movement_type FROM inventory_ledger WHERE reference_id IN (SELECT id FROM reservations WHERE order_id = ?)
          OR reference_id IN (SELECT id FROM shipments WHERE order_id = ?) ORDER BY seq`,
      id,
      id,
    );
    assert.deepEqual(
      movements.map((m) => m.movement_type),
      ['RESERVE', 'ALLOCATE', 'DISPATCH'],
    );
  });

  it('rejects impossible transitions', async () => {
    const { client, id } = await create(1);
    const res = await client.post(`/api/v1/orders/${id}/dispatch`, {});
    assert.equal(res.status, 409);
    await client.post(`/api/v1/orders/${id}/cancel`, { reason: 'test cleanup' });
  });

  it('releases stock when an order is cancelled after reservation', async () => {
    const before = balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1);
    const { client, id } = await create(4);
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, before.reserved + 4);
    await client.post(`/api/v1/orders/${id}/allocate`);
    const res = await client.post(`/api/v1/orders/${id}/cancel`, { reason: 'Customer changed mind' });
    assert.equal(res.body.fulfilment_status, 'cancelled');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
  });

  it('releases stock when payment fails after reservation, and resumes when paid', async () => {
    const before = balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1);
    const { client, id } = await create(2, 'pending');
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, before.reserved + 2);
    const blocked = await client.post(`/api/v1/orders/${id}/allocate`);
    assert.equal(blocked.status, 409, 'unpaid orders cannot be allocated');
    const failed = await client.post(`/api/v1/orders/${id}/payment`, { status: 'failed' });
    assert.equal(failed.body.fulfilment_status, 'on_hold');
    assert.equal(failed.body.hold_reason, 'payment_failed');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
    const paid = await client.post(`/api/v1/orders/${id}/payment`, { status: 'paid' });
    assert.equal(paid.body.fulfilment_status, 'reserved');
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).reserved, before.reserved + 2);
    await client.post(`/api/v1/orders/${id}/cancel`, { reason: 'cleanup' });
  });

  it('expires unpaid reservations instead of holding stock forever', async () => {
    const before = balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1);
    const { id } = await create(5, 'pending');
    const reservation = t.s.db.get<{ expires_at: string }>(
      `SELECT expires_at FROM reservations WHERE order_id = ? AND status = 'active'`,
      id,
    )!;
    assert.ok(reservation.expires_at, 'every active reservation has an expiry');
    t.s.db.run(`UPDATE reservations SET expires_at = '2000-01-01T00:00:00.000Z' WHERE order_id = ?`, id);
    await t.app.worker.runOnce('reservation-expiry');
    const order = t.s.orders.get(id);
    assert.equal(order.fulfilment_status, 'on_hold');
    assert.equal(order.hold_reason, 'payment_pending');
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1), before);
    assert.equal(
      t.s.db.get<{ status: string }>('SELECT status FROM reservations WHERE order_id = ?', id)!.status,
      'expired',
    );
  });

  it('handles partial fulfilment and fills the backorder when stock arrives', async () => {
    const available = t.s.inventory.available(t.ids.bizA, t.ids.skuA1);
    const { client, id, order } = await create(available + 3);
    assert.equal(order.fulfilment_status, 'partially_reserved');
    await client.post(`/api/v1/orders/${id}/allocate`);
    await client.post(`/api/v1/orders/${id}/pick`);
    await client.post(`/api/v1/orders/${id}/pack`);
    const partial = await client.post(`/api/v1/orders/${id}/dispatch`, {});
    assert.equal(partial.body.fulfilment_status, 'partially_dispatched');
    receiveStock(t, t.ids.bizA, t.ids.w2, t.ids.skuA1, 10);
    await t.app.worker.runOnce('backorders');
    const lines = t.s.orders.lines(id);
    assert.equal(lines[0]!.qty_reserved, 3);
    assert.equal(lines[0]!.qty_dispatched, available);
    await client.post(`/api/v1/orders/${id}/allocate`);
    await client.post(`/api/v1/orders/${id}/pick`);
    await client.post(`/api/v1/orders/${id}/pack`);
    const done = await client.post(`/api/v1/orders/${id}/dispatch`, {});
    assert.equal(done.body.fulfilment_status, 'dispatched');
    const recon = t.s.db.tx(() => t.s.inventory.reconcile('test'));
    assert.equal(recon.mismatches.length, 0);
  });
});

describe('concurrency: two customers, one last unit', () => {
  let t: TestApp;
  before(async () => {
    t = await startTestApp();
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA2, 1);
  });
  after(() => t.close());

  it('reserves the last unit exactly once under parallel orders', async () => {
    const client = await t.as('adminA');
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        client.post('/api/v1/orders', {
          channelId: t.ids.channelAManual,
          externalOrderId: `RACE-${i}`,
          paymentStatus: 'paid',
          lines: [{ skuId: t.ids.skuA2, quantity: 1 }],
        }),
      ),
    );
    assert.ok(results.every((r) => r.status === 201));
    const statuses = results.map((r) => r.body.order.fulfilment_status);
    assert.equal(statuses.filter((s) => s === 'reserved').length, 1);
    assert.equal(statuses.filter((s) => s === 'awaiting_stock').length, 24);
    assert.deepEqual(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA2), {
      on_hand: 1,
      reserved: 1,
      allocated: 0,
    });
    assert.equal(t.s.inventory.available(t.ids.bizA, t.ids.skuA2), 0);
  });

  it('creates one order when the same order is submitted twice at once', async () => {
    const client = await t.as('adminA');
    const [a, b] = await Promise.all([
      client.post('/api/v1/orders', {
        channelId: t.ids.channelAManual,
        externalOrderId: 'DUP-1',
        lines: [{ skuId: t.ids.skuA1, quantity: 1 }],
      }),
      client.post('/api/v1/orders', {
        channelId: t.ids.channelAManual,
        externalOrderId: 'DUP-1',
        lines: [{ skuId: t.ids.skuA1, quantity: 1 }],
      }),
    ]);
    assert.equal(a.body.orderId, b.body.orderId);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  });
});
