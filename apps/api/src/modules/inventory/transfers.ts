import type { Db } from '../../platform/db.ts';
import { badRequest, conflict, notFound } from '../../platform/errors.ts';
import { documentNumber, newId, nowIso } from '../../platform/util.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';
import type { InventoryService } from './inventory.ts';

export interface TransferRow {
  id: string;
  transfer_no: string;
  organization_id: string;
  source_owner_business_id: string;
  destination_owner_business_id: string;
  source_warehouse_id: string;
  destination_warehouse_id: string;
  status:
    | 'requested'
    | 'dispatched'
    | 'partially_received'
    | 'received'
    | 'closed_with_discrepancy'
    | 'cancelled';
}

export interface TransferLineRow {
  id: string;
  transfer_id: string;
  sku_id: string;
  qty_requested: number;
  qty_dispatched: number;
  qty_received: number;
  qty_discrepancy: number;
  qty_returned: number;
}

/**
 * Warehouse-to-warehouse (and authorized business-to-business) transfers (plan module 8).
 * Dispatch takes stock out of the source; it is "in transit" until the destination receives it.
 * Receipt can be partial, and missing quantities must be explained as a discrepancy.
 */
export class TransferService {
  private readonly db: Db;
  private readonly inventory: InventoryService;

  constructor(db: Db, inventory: InventoryService) {
    this.db = db;
    this.inventory = inventory;
  }

  get(id: string): { transfer: TransferRow; lines: TransferLineRow[] } {
    const transfer = this.db.get<TransferRow>('SELECT * FROM stock_transfers WHERE id = ?', id);
    if (!transfer) throw notFound('Transfer');
    const lines = this.db.all<TransferLineRow>(
      'SELECT * FROM stock_transfer_lines WHERE transfer_id = ? ORDER BY rowid',
      id,
    );
    return { transfer, lines };
  }

  create(
    actor: Actor,
    input: {
      sourceOwnerBusinessId: string;
      destinationOwnerBusinessId: string;
      sourceWarehouseId: string;
      destinationWarehouseId: string;
      notes?: string | undefined;
      lines: Array<{ skuId: string; quantity: number }>;
    },
  ): string {
    if (
      input.sourceWarehouseId === input.destinationWarehouseId &&
      input.sourceOwnerBusinessId === input.destinationOwnerBusinessId
    ) {
      throw badRequest('Source and destination are the same');
    }
    this.inventory.assertWarehouseServesOwner(input.sourceOwnerBusinessId, input.sourceWarehouseId);
    this.inventory.assertWarehouseServesOwner(input.destinationOwnerBusinessId, input.destinationWarehouseId);
    const skuIds = new Set(input.lines.map((line) => line.skuId));
    if (skuIds.size !== input.lines.length) throw badRequest('Each SKU may appear only once per transfer');
    const org = this.db.get<{ o: string }>(
      'SELECT organization_id o FROM businesses WHERE id = ?',
      input.sourceOwnerBusinessId,
    )!.o;
    const destinationOrg = this.db.get<{ o: string }>(
      'SELECT organization_id o FROM businesses WHERE id = ?',
      input.destinationOwnerBusinessId,
    )?.o;
    if (destinationOrg !== org) throw badRequest('Transfers between organizations are not supported');
    const id = newId();
    const now = nowIso();
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO stock_transfers (id, transfer_no, organization_id, source_owner_business_id, destination_owner_business_id,
           source_warehouse_id, destination_warehouse_id, status, notes, requested_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)`,
        id,
        documentNumber('TRF'),
        org,
        input.sourceOwnerBusinessId,
        input.destinationOwnerBusinessId,
        input.sourceWarehouseId,
        input.destinationWarehouseId,
        input.notes,
        actor.type === 'user' ? actor.id : null,
        now,
        now,
      );
      for (const line of input.lines) {
        if (!this.db.get('SELECT 1 FROM skus WHERE id = ? AND organization_id = ?', line.skuId, org))
          throw badRequest('Unknown SKU');
        this.db.run(
          'INSERT INTO stock_transfer_lines (id, transfer_id, sku_id, qty_requested) VALUES (?, ?, ?, ?)',
          newId(),
          id,
          line.skuId,
          line.quantity,
        );
      }
      writeAudit(this.db, actor, {
        action: 'transfer.requested',
        businessId: input.sourceOwnerBusinessId,
        warehouseId: input.sourceWarehouseId,
        entityType: 'transfer',
        entityId: id,
        details: { lines: input.lines.length },
      });
    });
    return id;
  }

  /** Takes stock out of the source warehouse. Quantities default to the requested amounts. */
  dispatch(actor: Actor, id: string, quantities?: Array<{ lineId: string; quantity: number }>): void {
    this.db.tx(() => {
      const { transfer, lines } = this.get(id);
      if (transfer.status !== 'requested')
        throw conflict('invalid_transfer_state', `Transfer is ${transfer.status}`);
      const byLine = new Map(quantities?.map((q) => [q.lineId, q.quantity]));
      let dispatchedAny = false;
      for (const line of lines) {
        const qty = byLine.size ? (byLine.get(line.id) ?? 0) : line.qty_requested;
        if (qty < 0 || qty > line.qty_requested)
          throw badRequest('Dispatch quantity must be between 0 and the requested quantity');
        if (qty === 0) continue;
        this.inventory.post({
          ownerBusinessId: transfer.source_owner_business_id,
          skuId: line.sku_id,
          warehouseId: transfer.source_warehouse_id,
          status: 'sellable',
          type: 'TRANSFER_OUT',
          quantity: qty,
          deltaOnHand: -qty,
          deltaReserved: 0,
          deltaAllocated: 0,
          referenceType: 'transfer',
          referenceId: transfer.id,
          actor,
          reason: `Dispatched on ${transfer.transfer_no}`,
        });
        this.db.run('UPDATE stock_transfer_lines SET qty_dispatched = ? WHERE id = ?', qty, line.id);
        dispatchedAny = true;
      }
      if (!dispatchedAny) throw badRequest('Nothing to dispatch');
      const now = nowIso();
      this.db.run(
        `UPDATE stock_transfers SET status = 'dispatched', dispatched_at = ?, updated_at = ? WHERE id = ?`,
        now,
        now,
        id,
      );
      writeAudit(this.db, actor, {
        action: 'transfer.dispatched',
        businessId: transfer.source_owner_business_id,
        warehouseId: transfer.source_warehouse_id,
        entityType: 'transfer',
        entityId: id,
      });
    });
  }

  /**
   * Destination receipt. `quantity` arrives into stock; `discrepancy` is declared missing or damaged in transit
   * and needs a reason. The transfer closes when every dispatched unit is accounted for.
   */
  receive(
    actor: Actor,
    id: string,
    receipts: Array<{
      lineId: string;
      quantity: number;
      discrepancy?: number | undefined;
      reason?: string | undefined;
    }>,
  ): TransferRow['status'] {
    return this.db.tx(() => {
      const { transfer, lines } = this.get(id);
      if (transfer.status !== 'dispatched' && transfer.status !== 'partially_received') {
        throw conflict('invalid_transfer_state', `Transfer is ${transfer.status}`);
      }
      const byId = new Map(lines.map((line) => [line.id, line]));
      for (const receipt of receipts) {
        const line = byId.get(receipt.lineId);
        if (!line) throw badRequest('Unknown transfer line');
        const discrepancy = receipt.discrepancy ?? 0;
        const outstanding =
          line.qty_dispatched - line.qty_received - line.qty_discrepancy - line.qty_returned;
        if (receipt.quantity < 0 || discrepancy < 0 || receipt.quantity + discrepancy > outstanding) {
          throw badRequest(`Line can receive at most ${outstanding} more`);
        }
        if (discrepancy > 0 && !receipt.reason?.trim()) throw badRequest('A discrepancy needs a reason');
        if (receipt.quantity > 0) {
          this.inventory.post({
            ownerBusinessId: transfer.destination_owner_business_id,
            skuId: line.sku_id,
            warehouseId: transfer.destination_warehouse_id,
            status: 'sellable',
            type: 'TRANSFER_IN',
            quantity: receipt.quantity,
            deltaOnHand: receipt.quantity,
            deltaReserved: 0,
            deltaAllocated: 0,
            referenceType: 'transfer',
            referenceId: transfer.id,
            actor,
            reason: `Received on ${transfer.transfer_no}`,
          });
        }
        this.db.run(
          `UPDATE stock_transfer_lines SET qty_received = qty_received + ?, qty_discrepancy = qty_discrepancy + ?,
             discrepancy_reason = COALESCE(?, discrepancy_reason) WHERE id = ?`,
          receipt.quantity,
          discrepancy,
          discrepancy > 0 ? receipt.reason!.trim() : null,
          line.id,
        );
      }
      const totals = this.db.get<{ outstanding: number; discrepancy: number }>(
        `SELECT SUM(qty_dispatched - qty_received - qty_discrepancy - qty_returned) outstanding, SUM(qty_discrepancy) discrepancy
           FROM stock_transfer_lines WHERE transfer_id = ?`,
        id,
      )!;
      const status: TransferRow['status'] =
        totals.outstanding > 0
          ? 'partially_received'
          : totals.discrepancy > 0
            ? 'closed_with_discrepancy'
            : 'received';
      const now = nowIso();
      this.db.run(
        'UPDATE stock_transfers SET status = ?, updated_at = ?, closed_at = CASE WHEN ? THEN ? ELSE closed_at END WHERE id = ?',
        status,
        now,
        status === 'partially_received' ? 0 : 1,
        now,
        id,
      );
      writeAudit(this.db, actor, {
        action: 'transfer.received',
        businessId: transfer.destination_owner_business_id,
        warehouseId: transfer.destination_warehouse_id,
        entityType: 'transfer',
        entityId: id,
        details: { status, receipts },
      });
      return status;
    });
  }

  /** Before dispatch: simply cancelled. In transit: the outstanding quantity is returned to the source. */
  cancel(actor: Actor, id: string, reason: string): void {
    this.db.tx(() => {
      const { transfer, lines } = this.get(id);
      if (!['requested', 'dispatched', 'partially_received'].includes(transfer.status)) {
        throw conflict('invalid_transfer_state', `Transfer is ${transfer.status}`);
      }
      for (const line of lines) {
        const outstanding =
          line.qty_dispatched - line.qty_received - line.qty_discrepancy - line.qty_returned;
        if (outstanding <= 0) continue;
        this.inventory.post({
          ownerBusinessId: transfer.source_owner_business_id,
          skuId: line.sku_id,
          warehouseId: transfer.source_warehouse_id,
          status: 'sellable',
          type: 'TRANSFER_IN',
          quantity: outstanding,
          deltaOnHand: outstanding,
          deltaReserved: 0,
          deltaAllocated: 0,
          referenceType: 'transfer',
          referenceId: transfer.id,
          actor,
          reason: `Returned to source: ${transfer.transfer_no} cancelled (${reason})`,
        });
        this.db.run(
          'UPDATE stock_transfer_lines SET qty_returned = qty_returned + ? WHERE id = ?',
          outstanding,
          line.id,
        );
      }
      const now = nowIso();
      this.db.run(
        `UPDATE stock_transfers SET status = 'cancelled', closed_at = ?, updated_at = ?, notes = COALESCE(notes || ' | ', '') || ? WHERE id = ?`,
        now,
        now,
        `Cancelled: ${reason}`,
        id,
      );
      writeAudit(this.db, actor, {
        action: 'transfer.cancelled',
        businessId: transfer.source_owner_business_id,
        warehouseId: transfer.source_warehouse_id,
        entityType: 'transfer',
        entityId: id,
        details: { reason },
      });
    });
  }
}
