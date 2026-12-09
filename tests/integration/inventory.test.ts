import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { balance, receiveStock, startTestApp, type TestApp } from '../helpers.ts';

describe('inventory ledger', () => {
  let t: TestApp;
  before(async () => (t = await startTestApp()));
  after(() => t.close());

  it('posts receipts with before and after balances', async () => {
    const client = await t.as('inventoryA');
    const res = await client.post('/api/v1/inventory/receipts', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      supplierReference: 'PO-1',
      lines: [{ skuId: t.ids.skuA1, quantity: 30 }],
    });
    assert.equal(res.status, 201);
    assert.match(res.body.grnNo, /^GRN-/);
    const ledger = await client.get(`/api/v1/inventory/ledger?skuId=${t.ids.skuA1}`);
    const row = ledger.body.items[0];
    assert.equal(row.movement_type, 'RECEIPT');
    assert.equal(row.before_on_hand, 0);
    assert.equal(row.after_on_hand, 30);
    assert.equal(row.actor_type, 'user');
    assert.equal(row.actor_id, t.ids.users.inventoryA);
    assert.ok(row.correlation_id);
  });

  it('never lets ledger rows be edited or deleted', () => {
    assert.throws(() => t.s.db.run('UPDATE inventory_ledger SET quantity = 999'), /immutable/);
    assert.throws(() => t.s.db.run('DELETE FROM inventory_ledger'), /immutable/);
    assert.throws(() => t.s.db.run('DELETE FROM audit_log'), /append-only/);
  });

  it('blocks negative or oversold balances at the database level', () => {
    assert.throws(
      () => t.s.db.run('UPDATE inventory_balances SET reserved = on_hand + 1 WHERE sku_id = ?', t.ids.skuA1),
      /constraint failed/i,
    );
    assert.throws(
      () => t.s.db.run('UPDATE inventory_balances SET on_hand = -1 WHERE sku_id = ?', t.ids.skuA1),
      /constraint failed/i,
    );
  });

  it('posts small adjustments immediately and sends large ones for approval', async () => {
    const client = await t.as('inventoryA');
    const small = await client.post('/api/v1/inventory/adjustments', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      skuId: t.ids.skuA1,
      direction: 'decrease',
      quantity: 2,
      reason: 'Cycle count',
    });
    assert.equal(small.status, 201);
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 28);
    const large = await client.post('/api/v1/inventory/adjustments', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      skuId: t.ids.skuA1,
      direction: 'decrease',
      quantity: 15,
      reason: 'Water damage',
    });
    assert.equal(large.status, 202);
    assert.equal(large.body.status, 'pending_approval');
    assert.equal(
      balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand,
      28,
      'nothing changes before approval',
    );

    const self = await client.post(`/api/v1/approvals/${large.body.approvalId}/approve`, {});
    assert.equal(self.status, 403, 'requester cannot approve own request');
    const outsider = await (
      await t.as('adminB')
    ).post(`/api/v1/approvals/${large.body.approvalId}/approve`, {});
    assert.equal(outsider.status, 403, 'another business cannot approve');
    const staff = await (
      await t.as('staffW1')
    ).post(`/api/v1/approvals/${large.body.approvalId}/approve`, {});
    assert.equal(staff.status, 403, 'warehouse staff cannot approve');

    const manager = await t.as('managerA');
    const approved = await manager.post(`/api/v1/approvals/${large.body.approvalId}/approve`, {
      note: 'Photos checked',
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.status, 'executed');
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 13);
    const movement = t.s.db.get<{ approval_id: string }>(
      `SELECT approval_id FROM inventory_ledger WHERE movement_type = 'ADJUSTMENT_OUT' ORDER BY seq DESC LIMIT 1`,
    )!;
    assert.equal(movement.approval_id, large.body.approvalId);
    const again = await manager.post(`/api/v1/approvals/${large.body.approvalId}/approve`, {});
    assert.equal(again.status, 409);
  });

  it('fails an approved adjustment safely when stock is no longer there', async () => {
    const client = await t.as('inventoryA');
    const req = await client.post('/api/v1/inventory/adjustments', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      skuId: t.ids.skuA1,
      direction: 'decrease',
      quantity: 500,
      reason: 'Wrong count',
    });
    const res = await (await t.as('managerA')).post(`/api/v1/approvals/${req.body.approvalId}/approve`, {});
    assert.equal(res.status, 409);
    assert.equal(
      t.s.db.get<{ status: string }>('SELECT status FROM approvals WHERE id = ?', req.body.approvalId)!
        .status,
      'failed',
    );
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 13);
  });

  it('moves stock between statuses and keeps it out of availability', async () => {
    const client = await t.as('inventoryA');
    const res = await client.post('/api/v1/inventory/status-moves', {
      ownerBusinessId: t.ids.bizA,
      warehouseId: t.ids.w1,
      skuId: t.ids.skuA1,
      from: 'sellable',
      to: 'damaged',
      quantity: 3,
      reason: 'Crushed cartons',
    });
    assert.equal(res.status, 200);
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 10);
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 'damaged').on_hand, 3);
    assert.equal(t.s.inventory.available(t.ids.bizA, t.ids.skuA1), 10);
  });

  it('reconciles balances against the ledger and reservations', async () => {
    const res = await (await t.as('inventoryA')).post('/api/v1/inventory/reconcile', {});
    assert.equal(res.status, 200);
    assert.equal(res.body.mismatches, 0);
    assert.ok(res.body.balancesChecked >= 2);
  });

  it('detects a silent stock overwrite during reconciliation', () => {
    t.s.db.run(
      'UPDATE inventory_balances SET on_hand = on_hand + 5 WHERE sku_id = ? AND stock_status = ?',
      t.ids.skuA1,
      'sellable',
    );
    const result = t.s.db.tx(() => t.s.inventory.reconcile('test'));
    assert.equal(result.mismatches.length, 1);
    t.s.db.run(
      'UPDATE inventory_balances SET on_hand = on_hand - 5 WHERE sku_id = ? AND stock_status = ?',
      t.ids.skuA1,
      'sellable',
    );
  });
});

describe('transfers', () => {
  let t: TestApp;
  before(async () => {
    t = await startTestApp();
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 40);
    receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA2, 20);
  });
  after(() => t.close());

  it('does not create destination stock on dispatch, supports partial receipt and discrepancies', async () => {
    const client = await t.as('inventoryA');
    const created = await client.post('/api/v1/transfers', {
      sourceOwnerBusinessId: t.ids.bizA,
      sourceWarehouseId: t.ids.w1,
      destinationWarehouseId: t.ids.w2,
      lines: [
        { skuId: t.ids.skuA1, quantity: 10 },
        { skuId: t.ids.skuA2, quantity: 5 },
      ],
    });
    assert.equal(created.status, 201);
    const id = created.body.transfer.id;
    const lineA1 = created.body.lines.find((l: any) => l.sku_id === t.ids.skuA1).id;
    const lineA2 = created.body.lines.find((l: any) => l.sku_id === t.ids.skuA2).id;

    assert.equal((await client.post(`/api/v1/transfers/${id}/dispatch`, {})).status, 200);
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 30);
    assert.equal(
      balance(t, t.ids.bizA, t.ids.w2, t.ids.skuA1).on_hand,
      0,
      'dispatch must not create destination stock',
    );

    const partial = await client.post(`/api/v1/transfers/${id}/receive`, {
      lines: [{ lineId: lineA1, quantity: 6 }],
    });
    assert.equal(partial.body.status, 'partially_received');
    assert.equal(balance(t, t.ids.bizA, t.ids.w2, t.ids.skuA1).on_hand, 6);

    const noReason = await client.post(`/api/v1/transfers/${id}/receive`, {
      lines: [{ lineId: lineA1, quantity: 3, discrepancy: 1 }],
    });
    assert.equal(noReason.status, 400);
    const tooMuch = await client.post(`/api/v1/transfers/${id}/receive`, {
      lines: [{ lineId: lineA1, quantity: 5 }],
    });
    assert.equal(tooMuch.status, 400);

    const rest = await client.post(`/api/v1/transfers/${id}/receive`, {
      lines: [
        { lineId: lineA1, quantity: 3, discrepancy: 1, reason: 'One carton missing' },
        { lineId: lineA2, quantity: 5 },
      ],
    });
    assert.equal(rest.body.status, 'closed_with_discrepancy');
    assert.equal(balance(t, t.ids.bizA, t.ids.w2, t.ids.skuA1).on_hand, 9);
    assert.equal(balance(t, t.ids.bizA, t.ids.w2, t.ids.skuA2).on_hand, 5);
  });

  it('returns in-transit stock to the source when a transfer is cancelled', async () => {
    const client = await t.as('inventoryA');
    const created = await client.post('/api/v1/transfers', {
      sourceOwnerBusinessId: t.ids.bizA,
      sourceWarehouseId: t.ids.w1,
      destinationWarehouseId: t.ids.w2,
      lines: [{ skuId: t.ids.skuA1, quantity: 4 }],
    });
    const id = created.body.transfer.id;
    await client.post(`/api/v1/transfers/${id}/dispatch`, {});
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 26);
    const cancelled = await client.post(`/api/v1/transfers/${id}/cancel`, { reason: 'Truck broke down' });
    assert.equal(cancelled.body.transfer.status, 'cancelled');
    assert.equal(balance(t, t.ids.bizA, t.ids.w1, t.ids.skuA1).on_hand, 30);
    const recon = t.s.db.tx(() => t.s.inventory.reconcile('test'));
    assert.equal(recon.mismatches.length, 0);
  });

  it('cannot dispatch more than is available', async () => {
    const client = await t.as('inventoryA');
    const created = await client.post('/api/v1/transfers', {
      sourceOwnerBusinessId: t.ids.bizA,
      sourceWarehouseId: t.ids.w1,
      destinationWarehouseId: t.ids.w2,
      lines: [{ skuId: t.ids.skuA1, quantity: 999 }],
    });
    const res = await client.post(`/api/v1/transfers/${created.body.transfer.id}/dispatch`, {});
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'insufficient_stock');
  });
});
