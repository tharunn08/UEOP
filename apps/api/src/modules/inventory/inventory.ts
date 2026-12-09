import type { Config } from '../../platform/config.ts';
import type { Db } from '../../platform/db.ts';
import { badRequest, conflict, forbidden, notFound } from '../../platform/errors.ts';
import { documentNumber, json, newId, nowIso } from '../../platform/util.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';

export const STOCK_STATUSES = ['sellable', 'damaged', 'quarantine', 'expired', 'returned'] as const;
export type StockStatus = (typeof STOCK_STATUSES)[number];

export type MovementType =
  | 'RECEIPT'
  | 'ADJUSTMENT_IN'
  | 'ADJUSTMENT_OUT'
  | 'RESERVE'
  | 'RELEASE'
  | 'ALLOCATE'
  | 'DEALLOCATE'
  | 'DISPATCH'
  | 'TRANSFER_OUT'
  | 'TRANSFER_IN'
  | 'STATUS_OUT'
  | 'STATUS_IN'
  | 'RETURN_IN'
  | 'REVERSAL';

export interface Position {
  ownerBusinessId: string;
  skuId: string;
  warehouseId: string;
  status: StockStatus;
}

export interface MovementInput extends Position {
  type: MovementType;
  quantity: number;
  deltaOnHand: number;
  deltaReserved: number;
  deltaAllocated: number;
  referenceType: string;
  referenceId: string;
  actor: Actor;
  reason?: string | undefined;
  approvalId?: string | undefined;
  locationId?: string | undefined;
  reversesMovementId?: string | undefined;
}

export interface BalanceRow {
  id: string;
  organization_id: string;
  owner_business_id: string;
  sku_id: string;
  warehouse_id: string;
  stock_status: StockStatus;
  on_hand: number;
  reserved: number;
  allocated: number;
  version: number;
}

export interface ReservationRow {
  id: string;
  organization_id: string;
  selling_business_id: string;
  owner_business_id: string;
  sku_id: string;
  warehouse_id: string;
  order_id: string;
  order_line_id: string;
  quantity: number;
  status: 'active' | 'allocated' | 'consumed' | 'released' | 'expired';
  expires_at: string | null;
}

export interface AdjustmentPayload {
  ownerBusinessId: string;
  warehouseId: string;
  skuId: string;
  direction: 'increase' | 'decrease';
  quantity: number;
  stockStatus: StockStatus;
  reason: string;
}

type AvailabilityListener = (ownerBusinessId: string, skuId: string) => void;

/**
 * The central inventory engine (plan module 4).
 *
 * - Every change goes through `post()`, which updates the balance and appends an immutable ledger row with
 *   before/after values in one transaction.
 * - Balances have database CHECK constraints (no negatives, reserved + allocated <= on hand), so even a bug
 *   in a caller cannot oversell.
 * - Buckets are disjoint: available = on_hand - reserved - allocated (ADR-0005).
 */
export class InventoryService {
  private readonly listeners: AvailabilityListener[] = [];

  private readonly db: Db;
  private readonly config: Config;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
  }

  onAvailabilityChange(listener: AvailabilityListener): void {
    this.listeners.push(listener);
  }

  // ---- Core posting --------------------------------------------------------------------------------

  post(input: MovementInput): { id: string; after: { onHand: number; reserved: number; allocated: number } } {
    if (!this.db.inTransaction) throw new Error('Inventory movements must be posted inside a transaction');
    if (!Number.isInteger(input.quantity) || input.quantity <= 0)
      throw badRequest('quantity must be a positive whole number');
    const meta = this.db.get<{ organization_id: string; uom: string }>(
      `SELECT b.organization_id, s.uom FROM businesses b, skus s WHERE b.id = ? AND s.id = ? AND s.organization_id = b.organization_id`,
      input.ownerBusinessId,
      input.skuId,
    );
    if (!meta) throw badRequest('SKU does not belong to the inventory owner’s organization');
    const now = nowIso();
    this.db.run(
      `INSERT INTO inventory_balances (id, organization_id, owner_business_id, sku_id, warehouse_id, stock_status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner_business_id, sku_id, warehouse_id, stock_status) DO NOTHING`,
      newId(),
      meta.organization_id,
      input.ownerBusinessId,
      input.skuId,
      input.warehouseId,
      input.status,
      now,
    );
    const balance = this.balance(input)!;
    const after = {
      onHand: balance.on_hand + input.deltaOnHand,
      reserved: balance.reserved + input.deltaReserved,
      allocated: balance.allocated + input.deltaAllocated,
    };
    if (
      after.onHand < 0 ||
      after.reserved < 0 ||
      after.allocated < 0 ||
      after.reserved + after.allocated > after.onHand
    ) {
      throw conflict('insufficient_stock', 'Not enough stock for this movement', {
        available: balance.on_hand - balance.reserved - balance.allocated,
        onHand: balance.on_hand,
        requested: input.quantity,
        movement: input.type,
      });
    }
    if (input.status !== 'sellable' && (after.reserved > 0 || after.allocated > 0)) {
      throw conflict('not_sellable', 'Only sellable stock can be reserved or allocated');
    }
    const updated = this.db.run(
      `UPDATE inventory_balances SET on_hand = ?, reserved = ?, allocated = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND version = ?`,
      after.onHand,
      after.reserved,
      after.allocated,
      now,
      balance.id,
      balance.version,
    );
    if (updated.changes !== 1)
      throw conflict('concurrent_update', 'Stock changed while posting. Retry the operation.');
    const id = newId();
    this.db.run(
      `INSERT INTO inventory_ledger (id, organization_id, owner_business_id, sku_id, warehouse_id, location_id, stock_status,
         movement_type, quantity, uom, delta_on_hand, delta_reserved, delta_allocated, before_on_hand, after_on_hand,
         before_reserved, after_reserved, before_allocated, after_allocated, reference_type, reference_id,
         reverses_movement_id, actor_type, actor_id, reason, approval_id, correlation_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      meta.organization_id,
      input.ownerBusinessId,
      input.skuId,
      input.warehouseId,
      input.locationId,
      input.status,
      input.type,
      input.quantity,
      meta.uom,
      input.deltaOnHand,
      input.deltaReserved,
      input.deltaAllocated,
      balance.on_hand,
      after.onHand,
      balance.reserved,
      after.reserved,
      balance.allocated,
      after.allocated,
      input.referenceType,
      input.referenceId,
      input.reversesMovementId,
      input.actor.type,
      input.actor.id,
      input.reason,
      input.approvalId,
      input.actor.correlationId,
      now,
    );
    if (input.status === 'sellable')
      for (const listener of this.listeners) listener(input.ownerBusinessId, input.skuId);
    return { id, after };
  }

  balance(position: Position): BalanceRow | undefined {
    return this.db.get<BalanceRow>(
      `SELECT * FROM inventory_balances WHERE owner_business_id = ? AND sku_id = ? AND warehouse_id = ? AND stock_status = ?`,
      position.ownerBusinessId,
      position.skuId,
      position.warehouseId,
      position.status,
    );
  }

  /** Sellable quantity not promised to anyone. Optionally limited to one warehouse. */
  available(ownerBusinessId: string, skuId: string, warehouseId?: string): number {
    const row = this.db.get<{ q: number | null }>(
      `SELECT SUM(on_hand - reserved - allocated) q FROM inventory_balances
        WHERE owner_business_id = ? AND sku_id = ? AND stock_status = 'sellable' AND (? IS NULL OR warehouse_id = ?)`,
      ownerBusinessId,
      skuId,
      warehouseId ?? null,
      warehouseId ?? null,
    );
    return row?.q ?? 0;
  }

  /** Model A: a business sells its own stock. Model B: it sells another owner's stock under an active grant. */
  canSellFrom(sellerBusinessId: string, ownerBusinessId: string, skuId: string): boolean {
    if (sellerBusinessId === ownerBusinessId) return true;
    return Boolean(
      this.db.get(
        `SELECT 1 FROM stock_sharing_grants WHERE owner_business_id = ? AND grantee_business_id = ? AND status = 'active'
           AND (sku_id IS NULL OR sku_id = ?)`,
        ownerBusinessId,
        sellerBusinessId,
        skuId,
      ),
    );
  }

  // ---- Receipts, adjustments, status moves ----------------------------------------------------------

  receive(
    actor: Actor,
    input: {
      ownerBusinessId: string;
      warehouseId: string;
      supplierReference?: string | undefined;
      notes?: string | undefined;
      lines: Array<{
        skuId: string;
        quantity: number;
        stockStatus?: 'sellable' | 'quarantine' | 'damaged' | undefined;
      }>;
    },
  ): { id: string; grnNo: string } {
    this.assertWarehouseServesOwner(input.ownerBusinessId, input.warehouseId);
    const id = newId();
    const grnNo = documentNumber('GRN');
    this.db.tx(() => {
      const org = this.db.get<{ o: string }>(
        'SELECT organization_id o FROM businesses WHERE id = ?',
        input.ownerBusinessId,
      )!.o;
      this.db.run(
        `INSERT INTO goods_receipts (id, grn_no, organization_id, owner_business_id, warehouse_id, supplier_reference, notes,
           received_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        grnNo,
        org,
        input.ownerBusinessId,
        input.warehouseId,
        input.supplierReference,
        input.notes,
        actor.type === 'user' ? actor.id : null,
        nowIso(),
      );
      for (const line of input.lines) {
        const status = line.stockStatus ?? 'sellable';
        this.db.run(
          'INSERT INTO goods_receipt_lines (id, receipt_id, sku_id, quantity, stock_status) VALUES (?, ?, ?, ?, ?)',
          newId(),
          id,
          line.skuId,
          line.quantity,
          status,
        );
        this.post({
          ownerBusinessId: input.ownerBusinessId,
          skuId: line.skuId,
          warehouseId: input.warehouseId,
          status,
          type: 'RECEIPT',
          quantity: line.quantity,
          deltaOnHand: line.quantity,
          deltaReserved: 0,
          deltaAllocated: 0,
          referenceType: 'goods_receipt',
          referenceId: id,
          actor,
          reason: input.supplierReference ? `Received against ${input.supplierReference}` : 'Goods received',
        });
      }
      writeAudit(this.db, actor, {
        action: 'inventory.received',
        businessId: input.ownerBusinessId,
        warehouseId: input.warehouseId,
        entityType: 'goods_receipt',
        entityId: id,
        details: { grnNo, lines: input.lines.length },
      });
    });
    return { id, grnNo };
  }

  /** Small adjustments post at once; anything above the business threshold waits for a second person. */
  requestAdjustment(
    actor: Actor & { id: string },
    payload: AdjustmentPayload,
  ): { status: 'posted'; movementId: string } | { status: 'pending_approval'; approvalId: string } {
    const business = this.db.get<{
      organization_id: string;
      adjustment_approval_threshold: number;
      name: string;
    }>(
      'SELECT organization_id, adjustment_approval_threshold, name FROM businesses WHERE id = ?',
      payload.ownerBusinessId,
    );
    if (!business) throw notFound('Business');
    this.assertWarehouseServesOwner(payload.ownerBusinessId, payload.warehouseId);
    if (payload.quantity > business.adjustment_approval_threshold) {
      const sku = this.db.get<{ sku_code: string }>('SELECT sku_code FROM skus WHERE id = ?', payload.skuId);
      const id = newId();
      this.db.tx(() => {
        this.db.run(
          `INSERT INTO approvals (id, organization_id, business_id, kind, status, summary, payload_json, requested_by, requested_at)
           VALUES (?, ?, ?, 'inventory_adjustment', 'pending', ?, ?, ?, ?)`,
          id,
          business.organization_id,
          payload.ownerBusinessId,
          `${payload.direction === 'increase' ? 'Increase' : 'Decrease'} ${sku?.sku_code ?? payload.skuId} by ${payload.quantity} (${payload.stockStatus}): ${payload.reason}`,
          JSON.stringify(payload),
          actor.id,
          nowIso(),
        );
        writeAudit(this.db, actor, {
          action: 'inventory.adjustment_requested',
          businessId: payload.ownerBusinessId,
          warehouseId: payload.warehouseId,
          entityType: 'approval',
          entityId: id,
          details: { ...payload },
        });
      });
      return { status: 'pending_approval', approvalId: id };
    }
    const movementId = this.db.tx(() => {
      const movement = this.executeAdjustment(actor, payload, undefined);
      writeAudit(this.db, actor, {
        action: 'inventory.adjusted',
        businessId: payload.ownerBusinessId,
        warehouseId: payload.warehouseId,
        entityType: 'inventory_movement',
        entityId: movement,
        details: { ...payload },
      });
      return movement;
    });
    return { status: 'posted', movementId };
  }

  private executeAdjustment(
    actor: Actor,
    payload: AdjustmentPayload,
    approvalId: string | undefined,
  ): string {
    const increase = payload.direction === 'increase';
    return this.post({
      ownerBusinessId: payload.ownerBusinessId,
      skuId: payload.skuId,
      warehouseId: payload.warehouseId,
      status: payload.stockStatus,
      type: increase ? 'ADJUSTMENT_IN' : 'ADJUSTMENT_OUT',
      quantity: payload.quantity,
      deltaOnHand: increase ? payload.quantity : -payload.quantity,
      deltaReserved: 0,
      deltaAllocated: 0,
      referenceType: approvalId ? 'approval' : 'adjustment',
      referenceId: approvalId ?? newId(),
      actor,
      reason: payload.reason,
      approvalId,
    }).id;
  }

  decideApproval(
    actor: Actor & { id: string },
    approvalId: string,
    decision: 'approve' | 'reject',
    note: string | undefined,
  ): { status: string; error?: string } {
    const approval = this.db.get<{
      id: string;
      status: string;
      requested_by: string;
      payload_json: string;
      business_id: string;
    }>('SELECT * FROM approvals WHERE id = ?', approvalId);
    if (!approval) throw notFound('Approval');
    if (approval.status !== 'pending')
      throw conflict('already_decided', `This request is already ${approval.status}`);
    if (approval.requested_by === actor.id) {
      writeAudit(this.db, actor, {
        action: 'approval.self_approval_blocked',
        outcome: 'denied',
        businessId: approval.business_id,
        entityType: 'approval',
        entityId: approval.id,
      });
      throw forbidden('You cannot approve or reject your own request');
    }
    const payload = json<AdjustmentPayload>(approval.payload_json, null as unknown as AdjustmentPayload);
    const now = nowIso();
    if (decision === 'reject') {
      this.db.tx(() => {
        this.db.run(
          `UPDATE approvals SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`,
          actor.id,
          now,
          note,
          approval.id,
        );
        writeAudit(this.db, actor, {
          action: 'approval.rejected',
          businessId: approval.business_id,
          entityType: 'approval',
          entityId: approval.id,
          details: { note },
        });
      });
      return { status: 'rejected' };
    }
    try {
      return this.db.tx(() => {
        this.db.run(
          `UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`,
          actor.id,
          now,
          note,
          approval.id,
        );
        const movementId = this.executeAdjustment(actor, payload, approval.id);
        this.db.run(
          `UPDATE approvals SET status = 'executed', result_json = ? WHERE id = ?`,
          JSON.stringify({ movementId }),
          approval.id,
        );
        writeAudit(this.db, actor, {
          action: 'approval.approved',
          businessId: approval.business_id,
          warehouseId: payload.warehouseId,
          entityType: 'approval',
          entityId: approval.id,
          details: { movementId, note },
        });
        return { status: 'executed' };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db.tx(() => {
        this.db.run(
          `UPDATE approvals SET status = 'failed', decided_by = ?, decided_at = ?, decision_note = ?, result_json = ? WHERE id = ?`,
          actor.id,
          now,
          note,
          JSON.stringify({ error: message }),
          approval.id,
        );
        writeAudit(this.db, actor, {
          action: 'approval.execution_failed',
          outcome: 'failure',
          businessId: approval.business_id,
          entityType: 'approval',
          entityId: approval.id,
          details: { error: message },
        });
      });
      return { status: 'failed', error: message };
    }
  }

  moveStatus(
    actor: Actor,
    input: {
      ownerBusinessId: string;
      warehouseId: string;
      skuId: string;
      from: StockStatus;
      to: StockStatus;
      quantity: number;
      reason: string;
    },
  ): void {
    if (input.from === input.to) throw badRequest('from and to must differ');
    const referenceId = newId();
    this.db.tx(() => {
      const base = {
        ownerBusinessId: input.ownerBusinessId,
        skuId: input.skuId,
        warehouseId: input.warehouseId,
        quantity: input.quantity,
        referenceType: 'status_move',
        referenceId,
        actor,
        reason: input.reason,
        deltaReserved: 0,
        deltaAllocated: 0,
      };
      this.post({ ...base, status: input.from, type: 'STATUS_OUT', deltaOnHand: -input.quantity });
      this.post({ ...base, status: input.to, type: 'STATUS_IN', deltaOnHand: input.quantity });
      writeAudit(this.db, actor, {
        action: 'inventory.status_moved',
        businessId: input.ownerBusinessId,
        warehouseId: input.warehouseId,
        entityType: 'status_move',
        entityId: referenceId,
        details: input,
      });
    });
  }

  // ---- Reservations ---------------------------------------------------------------------------------

  /**
   * Reserves up to `quantity` for an order line, preferring the given warehouse, then the warehouse with the
   * most available stock. Returns how much was reserved (can be less: partial fulfilment / backorder).
   */
  reserve(input: {
    actor: Actor;
    sellingBusinessId: string;
    ownerBusinessId: string;
    skuId: string;
    quantity: number;
    preferredWarehouseId?: string | null;
    orderId: string;
    orderLineId: string;
    expiresAt: string;
  }): number {
    if (!this.canSellFrom(input.sellingBusinessId, input.ownerBusinessId, input.skuId)) {
      throw forbidden('The selling business has no grant to sell this owner’s stock');
    }
    const candidates = this.db.all<{ warehouse_id: string; available: number }>(
      `SELECT warehouse_id, on_hand - reserved - allocated AS available FROM inventory_balances
        WHERE owner_business_id = ? AND sku_id = ? AND stock_status = 'sellable' AND on_hand - reserved - allocated > 0
        ORDER BY (warehouse_id = ?) DESC, available DESC, warehouse_id`,
      input.ownerBusinessId,
      input.skuId,
      input.preferredWarehouseId ?? '',
    );
    let remaining = input.quantity;
    const now = nowIso();
    for (const candidate of candidates) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, candidate.available);
      const reservationId = newId();
      const org = this.db.get<{ o: string }>(
        'SELECT organization_id o FROM businesses WHERE id = ?',
        input.ownerBusinessId,
      )!.o;
      this.db.run(
        `INSERT INTO reservations (id, organization_id, selling_business_id, owner_business_id, sku_id, warehouse_id, order_id,
           order_line_id, quantity, status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        reservationId,
        org,
        input.sellingBusinessId,
        input.ownerBusinessId,
        input.skuId,
        candidate.warehouse_id,
        input.orderId,
        input.orderLineId,
        take,
        input.expiresAt,
        now,
        now,
      );
      this.post({
        ownerBusinessId: input.ownerBusinessId,
        skuId: input.skuId,
        warehouseId: candidate.warehouse_id,
        status: 'sellable',
        type: 'RESERVE',
        quantity: take,
        deltaOnHand: 0,
        deltaReserved: take,
        deltaAllocated: 0,
        referenceType: 'reservation',
        referenceId: reservationId,
        actor: input.actor,
        reason: `Reserved for order ${input.orderId}`,
      });
      remaining -= take;
    }
    return input.quantity - remaining;
  }

  /** Gives stock back. Active reservations leave `reserved`; allocated ones leave `allocated`. */
  release(
    reservation: ReservationRow,
    closeStatus: 'released' | 'expired',
    reason: string,
    actor: Actor,
  ): void {
    if (reservation.status !== 'active' && reservation.status !== 'allocated') return;
    const wasAllocated = reservation.status === 'allocated';
    this.post({
      ownerBusinessId: reservation.owner_business_id,
      skuId: reservation.sku_id,
      warehouseId: reservation.warehouse_id,
      status: 'sellable',
      type: wasAllocated ? 'DEALLOCATE' : 'RELEASE',
      quantity: reservation.quantity,
      deltaOnHand: 0,
      deltaReserved: wasAllocated ? 0 : -reservation.quantity,
      deltaAllocated: wasAllocated ? -reservation.quantity : 0,
      referenceType: 'reservation',
      referenceId: reservation.id,
      actor,
      reason,
    });
    const now = nowIso();
    this.db.run(
      'UPDATE reservations SET status = ?, closed_at = ?, close_reason = ?, updated_at = ? WHERE id = ?',
      closeStatus,
      now,
      reason,
      now,
      reservation.id,
    );
  }

  allocate(reservation: ReservationRow, actor: Actor): void {
    if (reservation.status !== 'active')
      throw conflict('invalid_reservation_state', 'Only active reservations can be allocated');
    this.post({
      ownerBusinessId: reservation.owner_business_id,
      skuId: reservation.sku_id,
      warehouseId: reservation.warehouse_id,
      status: 'sellable',
      type: 'ALLOCATE',
      quantity: reservation.quantity,
      deltaOnHand: 0,
      deltaReserved: -reservation.quantity,
      deltaAllocated: reservation.quantity,
      referenceType: 'reservation',
      referenceId: reservation.id,
      actor,
      reason: `Allocated to warehouse for order ${reservation.order_id}`,
    });
    const now = nowIso();
    this.db.run(
      `UPDATE reservations SET status = 'allocated', expires_at = NULL, allocated_at = ?, updated_at = ? WHERE id = ?`,
      now,
      now,
      reservation.id,
    );
  }

  /** Dispatch: allocated stock physically leaves the warehouse. */
  consume(reservation: ReservationRow, actor: Actor, shipmentId: string): void {
    if (reservation.status !== 'allocated')
      throw conflict('invalid_reservation_state', 'Only allocated stock can be dispatched');
    this.post({
      ownerBusinessId: reservation.owner_business_id,
      skuId: reservation.sku_id,
      warehouseId: reservation.warehouse_id,
      status: 'sellable',
      type: 'DISPATCH',
      quantity: reservation.quantity,
      deltaOnHand: -reservation.quantity,
      deltaReserved: 0,
      deltaAllocated: -reservation.quantity,
      referenceType: 'shipment',
      referenceId: shipmentId,
      actor,
      reason: `Dispatched for order ${reservation.order_id}`,
    });
    const now = nowIso();
    this.db.run(
      `UPDATE reservations SET status = 'consumed', closed_at = ?, close_reason = 'dispatched', updated_at = ? WHERE id = ?`,
      now,
      now,
      reservation.id,
    );
  }

  expiredReservations(now = nowIso()): ReservationRow[] {
    return this.db.all<ReservationRow>(
      `SELECT * FROM reservations WHERE status = 'active' AND expires_at <= ? ORDER BY expires_at LIMIT 500`,
      now,
    );
  }

  // ---- Reconciliation -------------------------------------------------------------------------------

  /**
   * Recomputes every balance from the ledger and from open reservations, and reports any difference.
   * A clean run proves no stock was changed outside the ledger.
   */
  reconcile(triggeredBy: string): {
    id: string;
    balancesChecked: number;
    mismatches: Array<Record<string, unknown>>;
  } {
    const startedAt = nowIso();
    const rows = this.db.all<
      BalanceRow & {
        l_on_hand: number | null;
        l_reserved: number | null;
        l_allocated: number | null;
        r_active: number | null;
        r_allocated: number | null;
      }
    >(
      `SELECT b.*, l.on_hand AS l_on_hand, l.reserved AS l_reserved, l.allocated AS l_allocated,
              r.active AS r_active, r.allocated AS r_allocated
         FROM inventory_balances b
         LEFT JOIN (SELECT owner_business_id, sku_id, warehouse_id, stock_status, SUM(delta_on_hand) on_hand,
                           SUM(delta_reserved) reserved, SUM(delta_allocated) allocated
                      FROM inventory_ledger GROUP BY owner_business_id, sku_id, warehouse_id, stock_status) l
           ON l.owner_business_id = b.owner_business_id AND l.sku_id = b.sku_id AND l.warehouse_id = b.warehouse_id
          AND l.stock_status = b.stock_status
         LEFT JOIN (SELECT owner_business_id, sku_id, warehouse_id,
                           SUM(CASE WHEN status = 'active' THEN quantity ELSE 0 END) active,
                           SUM(CASE WHEN status = 'allocated' THEN quantity ELSE 0 END) allocated
                      FROM reservations GROUP BY owner_business_id, sku_id, warehouse_id) r
           ON r.owner_business_id = b.owner_business_id AND r.sku_id = b.sku_id AND r.warehouse_id = b.warehouse_id
          AND b.stock_status = 'sellable'`,
    );
    const mismatches: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const problems: string[] = [];
      if (row.on_hand !== (row.l_on_hand ?? 0))
        problems.push(`on_hand ${row.on_hand} != ledger ${row.l_on_hand ?? 0}`);
      if (row.reserved !== (row.l_reserved ?? 0))
        problems.push(`reserved ${row.reserved} != ledger ${row.l_reserved ?? 0}`);
      if (row.allocated !== (row.l_allocated ?? 0))
        problems.push(`allocated ${row.allocated} != ledger ${row.l_allocated ?? 0}`);
      if (row.stock_status === 'sellable') {
        if (row.reserved !== (row.r_active ?? 0))
          problems.push(`reserved ${row.reserved} != active reservations ${row.r_active ?? 0}`);
        if (row.allocated !== (row.r_allocated ?? 0))
          problems.push(`allocated ${row.allocated} != allocated reservations ${row.r_allocated ?? 0}`);
      }
      if (problems.length) {
        mismatches.push({
          balanceId: row.id,
          ownerBusinessId: row.owner_business_id,
          skuId: row.sku_id,
          warehouseId: row.warehouse_id,
          stockStatus: row.stock_status,
          problems,
        });
      }
    }
    const orphans = this.db.all<Record<string, unknown>>(
      `SELECT l.owner_business_id, l.sku_id, l.warehouse_id, l.stock_status FROM inventory_ledger l
        LEFT JOIN inventory_balances b ON b.owner_business_id = l.owner_business_id AND b.sku_id = l.sku_id
         AND b.warehouse_id = l.warehouse_id AND b.stock_status = l.stock_status
        WHERE b.id IS NULL GROUP BY l.owner_business_id, l.sku_id, l.warehouse_id, l.stock_status`,
    );
    for (const orphan of orphans) mismatches.push({ ...orphan, problems: ['ledger rows without a balance'] });
    const id = newId();
    this.db.run(
      `INSERT INTO reconciliation_runs (id, started_at, finished_at, triggered_by, balances_checked, mismatches, details_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      startedAt,
      nowIso(),
      triggeredBy,
      rows.length,
      mismatches.length,
      JSON.stringify(mismatches.slice(0, 200)),
    );
    return { id, balancesChecked: rows.length, mismatches };
  }

  assertWarehouseServesOwner(ownerBusinessId: string, warehouseId: string): void {
    if (
      !this.db.get(
        'SELECT 1 FROM business_warehouses WHERE business_id = ? AND warehouse_id = ?',
        ownerBusinessId,
        warehouseId,
      )
    ) {
      throw badRequest('That warehouse is not linked to the inventory owner');
    }
  }

  get reservationTtl(): { unpaidMinutes: number; confirmedMinutes: number } {
    return {
      unpaidMinutes: this.config.reservationTtlUnpaidMinutes,
      confirmedMinutes: this.config.reservationTtlConfirmedMinutes,
    };
  }
}
