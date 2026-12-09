import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PERMISSIONS, ROLES } from '../../apps/api/src/modules/identity/permissions.ts';
import {
  canTransition,
  deriveStatus,
  FULFILMENT_STATUSES,
  TRANSITIONS,
  type OrderLineRow,
} from '../../apps/api/src/modules/orders/orders.ts';

const line = (q: Partial<OrderLineRow>): OrderLineRow => ({
  id: 'l',
  order_id: 'o',
  line_no: 1,
  sku_id: 's',
  inventory_owner_business_id: 'b',
  qty_ordered: 10,
  qty_reserved: 0,
  qty_allocated: 0,
  qty_dispatched: 0,
  qty_cancelled: 0,
  ...q,
});

describe('order status derivation', () => {
  it('derives reservation states from line quantities', () => {
    assert.equal(deriveStatus([line({})]), 'awaiting_stock');
    assert.equal(deriveStatus([line({ qty_reserved: 4 })]), 'partially_reserved');
    assert.equal(deriveStatus([line({ qty_reserved: 6, qty_allocated: 4 })]), 'reserved');
    assert.equal(deriveStatus([line({ qty_dispatched: 3, qty_reserved: 7 })]), 'partially_dispatched');
    assert.equal(deriveStatus([line({ qty_dispatched: 8, qty_cancelled: 2 })]), 'dispatched');
    assert.equal(deriveStatus([line({ qty_cancelled: 10 })]), 'cancelled');
  });
});

describe('order state machine', () => {
  it('has a rule for every status and only known targets', () => {
    for (const status of FULFILMENT_STATUSES) {
      assert.ok(TRANSITIONS[status], `missing transitions for ${status}`);
      for (const target of TRANSITIONS[status]) assert.ok(FULFILMENT_STATUSES.includes(target));
    }
  });

  it('blocks impossible moves', () => {
    assert.equal(canTransition('received', 'dispatched'), false);
    assert.equal(canTransition('cancelled', 'reserved'), false);
    assert.equal(canTransition('dispatched', 'cancelled'), false);
    assert.equal(canTransition('packed', 'dispatched'), true);
    assert.equal(canTransition('on_hold', 'reserved'), true);
  });
});

describe('role catalogue', () => {
  it('only uses known permissions and scopes', () => {
    for (const [name, role] of Object.entries(ROLES)) {
      assert.ok(role.scopes.length > 0, `${name} has no scope`);
      for (const permission of role.permissions)
        assert.ok(PERMISSIONS.includes(permission), `${name}: ${permission}`);
    }
  });

  it('keeps approval away from warehouse floor roles', () => {
    for (const role of ['warehouse_staff', 'warehouse_supervisor', 'warehouse_manager'] as const) {
      assert.equal(
        (ROLES[role].permissions as readonly string[]).includes('inventory.adjust.approve'),
        false,
      );
    }
  });
});
