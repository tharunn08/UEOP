import type { Db } from '../../platform/db.ts';
import { badRequest, conflict, notFound, RetryableError } from '../../platform/errors.ts';
import { addMinutes, documentNumber, newId, nowIso } from '../../platform/util.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';
import type { InventoryService, ReservationRow } from '../inventory/inventory.ts';

export const FULFILMENT_STATUSES = [
  'received',
  'awaiting_stock',
  'partially_reserved',
  'reserved',
  'allocated',
  'picking',
  'packed',
  'partially_dispatched',
  'dispatched',
  'delivered',
  'completed',
  'cancelled',
  'on_hold',
] as const;
export type FulfilmentStatus = (typeof FULFILMENT_STATUSES)[number];

export const PAYMENT_STATUSES = [
  'pending',
  'authorized',
  'paid',
  'cod',
  'failed',
  'refunded',
  'partially_refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const CONFIRMED_PAYMENTS: PaymentStatus[] = ['authorized', 'paid', 'cod'];

/** Explicit state machine for fulfilment (plan section 8: "Explicit state machines"). */
export const TRANSITIONS: Record<FulfilmentStatus, FulfilmentStatus[]> = {
  received: ['awaiting_stock', 'partially_reserved', 'reserved', 'cancelled', 'on_hold', 'completed'],
  awaiting_stock: ['partially_reserved', 'reserved', 'cancelled', 'on_hold'],
  partially_reserved: ['awaiting_stock', 'reserved', 'allocated', 'cancelled', 'on_hold'],
  reserved: ['awaiting_stock', 'partially_reserved', 'allocated', 'cancelled', 'on_hold'],
  allocated: ['picking', 'cancelled', 'on_hold'],
  picking: ['packed', 'cancelled', 'on_hold'],
  packed: ['dispatched', 'partially_dispatched', 'cancelled', 'on_hold'],
  partially_dispatched: ['allocated', 'dispatched', 'on_hold'],
  dispatched: ['delivered'],
  delivered: ['completed'],
  completed: [],
  cancelled: [],
  on_hold: ['awaiting_stock', 'partially_reserved', 'reserved', 'partially_dispatched', 'cancelled'],
};

export function canTransition(from: FulfilmentStatus, to: FulfilmentStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export interface OrderRow {
  id: string;
  organization_id: string;
  business_id: string;
  channel_id: string;
  order_no: string;
  external_order_id: string;
  fulfilment_status: FulfilmentStatus;
  payment_status: PaymentStatus;
  hold_reason: string | null;
  is_historical: number;
}

export interface OrderLineRow {
  id: string;
  order_id: string;
  line_no: number;
  sku_id: string;
  inventory_owner_business_id: string;
  qty_ordered: number;
  qty_reserved: number;
  qty_allocated: number;
  qty_dispatched: number;
  qty_cancelled: number;
}

export interface NewOrderInput {
  channelId: string;
  externalOrderId: string;
  placedAt?: string | undefined;
  currency?: string | undefined;
  totalMinor?: number | undefined;
  paymentStatus: PaymentStatus;
  historical?: boolean | undefined;
  historicalStatus?: 'completed' | 'cancelled' | 'dispatched' | 'delivered' | undefined;
  sourceEventId?: string | undefined;
  customer?:
    | {
        externalRef?: string | undefined;
        name?: string | undefined;
        email?: string | undefined;
        phone?: string | undefined;
        city?: string | undefined;
        state?: string | undefined;
        postalCode?: string | undefined;
      }
    | undefined;
  lines: Array<{
    skuId?: string | undefined;
    externalSku?: string | undefined;
    quantity: number;
    unitPriceMinor?: number | undefined;
    description?: string | undefined;
  }>;
}

/** Derives the reservation-driven status from line quantities. Workflow states are set explicitly. */
export function deriveStatus(lines: OrderLineRow[]): FulfilmentStatus {
  let open = 0;
  let dispatched = 0;
  let held = 0;
  for (const line of lines) {
    open += line.qty_ordered - line.qty_cancelled - line.qty_dispatched;
    dispatched += line.qty_dispatched;
    held += line.qty_reserved + line.qty_allocated;
  }
  if (open === 0) return dispatched > 0 ? 'dispatched' : 'cancelled';
  if (dispatched > 0) return 'partially_dispatched';
  if (held === 0) return 'awaiting_stock';
  if (held < open) return 'partially_reserved';
  return 'reserved';
}

/**
 * Order management (plan module 6). Payment and inventory are separate: a failed payment releases stock,
 * and every reservation has an expiry so nothing stays reserved forever.
 */
export class OrderService {
  private readonly db: Db;
  private readonly inventory: InventoryService;

  constructor(db: Db, inventory: InventoryService) {
    this.db = db;
    this.inventory = inventory;
  }

  get(orderId: string): OrderRow {
    const order = this.db.get<OrderRow>('SELECT * FROM orders WHERE id = ?', orderId);
    if (!order) throw notFound('Order');
    return order;
  }

  lines(orderId: string): OrderLineRow[] {
    return this.db.all<OrderLineRow>(
      'SELECT * FROM order_lines WHERE order_id = ? ORDER BY line_no',
      orderId,
    );
  }

  findByExternal(channelId: string, externalOrderId: string): OrderRow | undefined {
    return this.db.get<OrderRow>(
      'SELECT * FROM orders WHERE channel_id = ? AND external_order_id = ?',
      channelId,
      externalOrderId,
    );
  }

  private event(
    orderId: string,
    type: string,
    actor: Actor,
    from: string | null,
    to: string | null,
    details: Record<string, unknown> = {},
  ): void {
    this.db.run(
      `INSERT INTO order_events (id, order_id, type, from_status, to_status, details_json, actor_type, actor_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId(),
      orderId,
      type,
      from,
      to,
      JSON.stringify(details),
      actor.type,
      actor.id,
      nowIso(),
    );
  }

  private setStatus(
    order: OrderRow,
    to: FulfilmentStatus,
    actor: Actor,
    type: string,
    details: Record<string, unknown> = {},
    holdReason: string | null = null,
  ): void {
    const from = order.fulfilment_status;
    if (from === to && holdReason === order.hold_reason) return;
    if (!canTransition(from, to))
      throw conflict('invalid_transition', `Order cannot move from ${from} to ${to}`);
    this.db.run(
      'UPDATE orders SET fulfilment_status = ?, hold_reason = ?, updated_at = ? WHERE id = ?',
      to,
      to === 'on_hold' ? holdReason : null,
      nowIso(),
      order.id,
    );
    this.event(order.id, type, actor, from, to, details);
    order.fulfilment_status = to;
    order.hold_reason = to === 'on_hold' ? holdReason : null;
  }

  private expiryFor(payment: PaymentStatus): string {
    const ttl = this.inventory.reservationTtl;
    return addMinutes(
      nowIso(),
      CONFIRMED_PAYMENTS.includes(payment) ? ttl.confirmedMinutes : ttl.unpaidMinutes,
    );
  }

  /** Creates an order once per (channel, external order id). Repeat calls return the existing order. */
  create(actor: Actor, input: NewOrderInput): { orderId: string; created: boolean } {
    return this.db.tx(() => {
      const existing = this.findByExternal(input.channelId, input.externalOrderId);
      if (existing) return { orderId: existing.id, created: false };
      const channel = this.db.get<{
        id: string;
        business_id: string;
        status: string;
        default_warehouse_id: string | null;
        organization_id: string;
      }>(
        `SELECT c.id, c.business_id, c.status, c.default_warehouse_id, b.organization_id FROM sales_channels c
           JOIN businesses b ON b.id = c.business_id WHERE c.id = ?`,
        input.channelId,
      );
      if (!channel) throw notFound('Channel');
      const lines = input.lines.map((line, index) => {
        if (line.skuId) {
          const sku = this.db.get<{ id: string; organization_id: string }>(
            'SELECT id, organization_id FROM skus WHERE id = ?',
            line.skuId,
          );
          if (!sku || sku.organization_id !== channel.organization_id)
            throw badRequest(`Line ${index + 1}: unknown SKU`);
          return { ...line, skuId: sku.id, ownerBusinessId: channel.business_id };
        }
        const mapping = this.db.get<{ sku_id: string; inventory_owner_business_id: string }>(
          'SELECT sku_id, inventory_owner_business_id FROM channel_sku_mappings WHERE channel_id = ? AND external_sku = ?',
          input.channelId,
          line.externalSku ?? '',
        );
        if (!mapping)
          throw new RetryableError(`Website SKU "${line.externalSku}" is not mapped to a UEOP SKU yet`);
        return { ...line, skuId: mapping.sku_id, ownerBusinessId: mapping.inventory_owner_business_id };
      });
      let customerId: string | null = null;
      const now = nowIso();
      if (input.customer) {
        const c = input.customer;
        const found = c.externalRef
          ? this.db.get<{ id: string }>(
              'SELECT id FROM customers WHERE channel_id = ? AND external_ref = ?',
              input.channelId,
              c.externalRef,
            )
          : undefined;
        customerId = found?.id ?? newId();
        if (found) {
          this.db.run(
            `UPDATE customers SET name = COALESCE(?, name), email = COALESCE(?, email), phone = COALESCE(?, phone),
               city = COALESCE(?, city), state = COALESCE(?, state), postal_code = COALESCE(?, postal_code), updated_at = ? WHERE id = ?`,
            c.name,
            c.email,
            c.phone,
            c.city,
            c.state,
            c.postalCode,
            now,
            customerId,
          );
        } else {
          this.db.run(
            `INSERT INTO customers (id, organization_id, business_id, channel_id, external_ref, name, email, phone, city, state,
               postal_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            customerId,
            channel.organization_id,
            channel.business_id,
            input.channelId,
            c.externalRef ?? null,
            c.name,
            c.email,
            c.phone,
            c.city,
            c.state,
            c.postalCode,
            now,
            now,
          );
        }
      }
      const orderId = newId();
      const historical = input.historical === true;
      const initial: FulfilmentStatus = historical ? (input.historicalStatus ?? 'completed') : 'received';
      const totalMinor =
        input.totalMinor ?? lines.reduce((sum, l) => sum + (l.unitPriceMinor ?? 0) * l.quantity, 0);
      this.db.run(
        `INSERT INTO orders (id, organization_id, business_id, channel_id, order_no, external_order_id, customer_id,
           fulfilment_status, payment_status, is_historical, currency, total_minor, placed_at, source_event_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        orderId,
        channel.organization_id,
        channel.business_id,
        input.channelId,
        documentNumber('ORD'),
        input.externalOrderId,
        customerId,
        initial,
        input.paymentStatus,
        historical,
        input.currency ?? 'INR',
        totalMinor,
        input.placedAt ?? now,
        input.sourceEventId,
        now,
        now,
      );
      lines.forEach((line, index) => {
        // Historical lines are recorded as already fulfilled so they can never reserve or deduct stock again.
        const done = historical && initial !== 'cancelled' ? line.quantity : 0;
        const cancelled = historical && initial === 'cancelled' ? line.quantity : 0;
        this.db.run(
          `INSERT INTO order_lines (id, order_id, line_no, sku_id, inventory_owner_business_id, external_sku, description, qty_ordered,
             qty_dispatched, qty_cancelled, unit_price_minor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId(),
          orderId,
          index + 1,
          line.skuId,
          line.ownerBusinessId,
          line.externalSku,
          line.description,
          line.quantity,
          done,
          cancelled,
          line.unitPriceMinor ?? 0,
        );
      });
      this.event(orderId, historical ? 'order.imported_historical' : 'order.received', actor, null, initial, {
        externalOrderId: input.externalOrderId,
        lines: lines.length,
        paymentStatus: input.paymentStatus,
      });
      writeAudit(this.db, actor, {
        action: historical ? 'order.imported' : 'order.created',
        organizationId: channel.organization_id,
        businessId: channel.business_id,
        entityType: 'order',
        entityId: orderId,
        details: { externalOrderId: input.externalOrderId, channelId: input.channelId },
      });
      if (!historical) {
        if (input.paymentStatus === 'failed') {
          this.setStatus(
            this.get(orderId),
            'on_hold',
            actor,
            'order.held',
            { reason: 'payment_failed' },
            'payment_failed',
          );
        } else {
          this.reserve(orderId, actor, channel.default_warehouse_id);
        }
      }
      return { orderId, created: true };
    });
  }

  /** Reserves whatever is still open on each line and re-derives the status. */
  reserve(orderId: string, actor: Actor, preferredWarehouseId?: string | null): FulfilmentStatus {
    return this.db.tx(() => {
      const order = this.get(orderId);
      if (order.is_historical) return order.fulfilment_status;
      const preferred =
        preferredWarehouseId ??
        this.db.get<{ w: string | null }>(
          'SELECT default_warehouse_id w FROM sales_channels WHERE id = ?',
          order.channel_id,
        )?.w ??
        null;
      const expiresAt = this.expiryFor(order.payment_status);
      for (const line of this.lines(orderId)) {
        const unreserved =
          line.qty_ordered -
          line.qty_cancelled -
          line.qty_dispatched -
          line.qty_reserved -
          line.qty_allocated;
        if (unreserved <= 0) continue;
        const got = this.inventory.reserve({
          actor,
          sellingBusinessId: order.business_id,
          ownerBusinessId: line.inventory_owner_business_id,
          skuId: line.sku_id,
          quantity: unreserved,
          preferredWarehouseId: preferred,
          orderId,
          orderLineId: line.id,
          expiresAt,
        });
        if (got > 0)
          this.db.run('UPDATE order_lines SET qty_reserved = qty_reserved + ? WHERE id = ?', got, line.id);
      }
      const next = deriveStatus(this.lines(orderId));
      if (
        ['received', 'awaiting_stock', 'partially_reserved', 'reserved', 'on_hold'].includes(
          order.fulfilment_status,
        )
      ) {
        if (next !== order.fulfilment_status) this.setStatus(order, next, actor, 'order.reservation_updated');
      }
      return order.fulfilment_status;
    });
  }

  private activeReservations(orderId: string, statuses: Array<ReservationRow['status']>): ReservationRow[] {
    return this.db.all<ReservationRow>(
      `SELECT * FROM reservations WHERE order_id = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at`,
      orderId,
      ...statuses,
    );
  }

  private releaseAll(
    orderId: string,
    reason: string,
    actor: Actor,
    closeStatus: 'released' | 'expired' = 'released',
  ): number {
    let released = 0;
    for (const reservation of this.activeReservations(orderId, ['active', 'allocated'])) {
      const column = reservation.status === 'allocated' ? 'qty_allocated' : 'qty_reserved';
      this.inventory.release(reservation, closeStatus, reason, actor);
      this.db.run(
        `UPDATE order_lines SET ${column} = ${column} - ? WHERE id = ?`,
        reservation.quantity,
        reservation.order_line_id,
      );
      released += reservation.quantity;
    }
    return released;
  }

  allocate(orderId: string, actor: Actor): void {
    this.db.tx(() => {
      const order = this.get(orderId);
      if (!CONFIRMED_PAYMENTS.includes(order.payment_status)) {
        throw conflict(
          'payment_not_confirmed',
          'Payment must be paid, authorized or cash-on-delivery before allocation',
        );
      }
      if (!canTransition(order.fulfilment_status, 'allocated')) {
        throw conflict('invalid_transition', `Order cannot be allocated while ${order.fulfilment_status}`);
      }
      const reservations = this.activeReservations(orderId, ['active']);
      if (!reservations.length) throw conflict('nothing_reserved', 'There is no reserved stock to allocate');
      for (const reservation of reservations) {
        this.inventory.allocate(reservation, actor);
        this.db.run(
          'UPDATE order_lines SET qty_reserved = qty_reserved - ?, qty_allocated = qty_allocated + ? WHERE id = ?',
          reservation.quantity,
          reservation.quantity,
          reservation.order_line_id,
        );
      }
      this.setStatus(order, 'allocated', actor, 'order.allocated', { reservations: reservations.length });
    });
  }

  advance(orderId: string, to: 'picking' | 'packed' | 'delivered' | 'completed', actor: Actor): void {
    this.db.tx(() => {
      const order = this.get(orderId);
      this.setStatus(order, to, actor, `order.${to}`);
      if (to === 'delivered') {
        this.db.run(
          `UPDATE shipments SET status = 'delivered', delivered_at = ? WHERE order_id = ? AND status = 'dispatched'`,
          nowIso(),
          orderId,
        );
      }
    });
  }

  dispatch(
    orderId: string,
    actor: Actor,
    shipping: { carrier?: string | undefined; trackingNo?: string | undefined },
  ): string[] {
    return this.db.tx(() => {
      const order = this.get(orderId);
      if (order.fulfilment_status !== 'packed')
        throw conflict('invalid_transition', 'Only packed orders can be dispatched');
      const allocated = this.activeReservations(orderId, ['allocated']);
      if (!allocated.length) throw conflict('nothing_allocated', 'Nothing is allocated to dispatch');
      const shipments = new Map<string, string>();
      const now = nowIso();
      for (const reservation of allocated) {
        let shipmentId = shipments.get(reservation.warehouse_id);
        if (!shipmentId) {
          shipmentId = newId();
          shipments.set(reservation.warehouse_id, shipmentId);
          this.db.run(
            `INSERT INTO shipments (id, order_id, warehouse_id, carrier, tracking_no, status, dispatched_at) VALUES (?, ?, ?, ?, ?, 'dispatched', ?)`,
            shipmentId,
            orderId,
            reservation.warehouse_id,
            shipping.carrier,
            shipping.trackingNo,
            now,
          );
        }
        this.inventory.consume(reservation, actor, shipmentId);
        this.db.run(
          'UPDATE order_lines SET qty_allocated = qty_allocated - ?, qty_dispatched = qty_dispatched + ? WHERE id = ?',
          reservation.quantity,
          reservation.quantity,
          reservation.order_line_id,
        );
      }
      const next = deriveStatus(this.lines(orderId));
      this.setStatus(
        order,
        next === 'dispatched' ? 'dispatched' : 'partially_dispatched',
        actor,
        'order.dispatched',
        {
          shipments: [...shipments.values()],
          ...shipping,
        },
      );
      return [...shipments.values()];
    });
  }

  cancel(orderId: string, reason: string, actor: Actor): void {
    this.db.tx(() => {
      const order = this.get(orderId);
      if (['dispatched', 'delivered', 'completed', 'cancelled'].includes(order.fulfilment_status)) {
        throw conflict('invalid_transition', `Order is ${order.fulfilment_status}; use a return instead`);
      }
      const released = this.releaseAll(orderId, `Order cancelled: ${reason}`, actor);
      this.db.run(
        'UPDATE order_lines SET qty_cancelled = qty_ordered - qty_dispatched, qty_reserved = 0, qty_allocated = 0 WHERE order_id = ?',
        orderId,
      );
      this.db.run('UPDATE orders SET cancel_reason = ? WHERE id = ?', reason, orderId);
      const next = order.fulfilment_status === 'partially_dispatched' ? 'dispatched' : 'cancelled';
      if (next === 'dispatched') {
        this.db.run(
          'UPDATE orders SET fulfilment_status = ?, updated_at = ? WHERE id = ?',
          next,
          nowIso(),
          orderId,
        );
        this.event(orderId, 'order.remainder_cancelled', actor, order.fulfilment_status, next, {
          reason,
          released,
        });
      } else {
        this.setStatus(order, 'cancelled', actor, 'order.cancelled', { reason, released });
      }
      writeAudit(this.db, actor, {
        action: 'order.cancelled',
        businessId: order.business_id,
        entityType: 'order',
        entityId: orderId,
        details: { reason, released },
      });
    });
  }

  /** Payment is its own state machine. Failure releases stock; confirmation resumes or extends reservations. */
  updatePayment(orderId: string, status: PaymentStatus, actor: Actor): void {
    this.db.tx(() => {
      const order = this.get(orderId);
      const previous = order.payment_status;
      if (previous === status) return;
      this.db.run(
        'UPDATE orders SET payment_status = ?, updated_at = ? WHERE id = ?',
        status,
        nowIso(),
        orderId,
      );
      this.event(orderId, 'payment.updated', actor, null, null, { from: previous, to: status });
      order.payment_status = status;
      if (order.is_historical) return;
      const open = !['dispatched', 'delivered', 'completed', 'cancelled'].includes(order.fulfilment_status);
      if (status === 'failed' && open) {
        const released = this.releaseAll(orderId, 'Payment failed', actor);
        this.setStatus(
          order,
          'on_hold',
          actor,
          'order.held',
          { reason: 'payment_failed', released },
          'payment_failed',
        );
      } else if (CONFIRMED_PAYMENTS.includes(status) && open) {
        this.db.run(
          `UPDATE reservations SET expires_at = ?, updated_at = ? WHERE order_id = ? AND status = 'active'`,
          this.expiryFor(status),
          nowIso(),
          orderId,
        );
        if (order.fulfilment_status === 'on_hold') this.reserve(orderId, actor);
      } else if (status === 'refunded' && open) {
        this.cancel(orderId, 'Payment refunded', actor);
      }
    });
  }

  resume(orderId: string, actor: Actor): FulfilmentStatus {
    const order = this.get(orderId);
    if (order.fulfilment_status !== 'on_hold')
      throw conflict('invalid_transition', 'Only orders on hold can be resumed');
    if (order.payment_status === 'failed')
      throw conflict('payment_failed', 'Payment failed; update the payment first');
    return this.reserve(orderId, actor);
  }

  /** Releases expired reservations and puts their orders on hold for review. Returns affected order ids. */
  expireReservations(actor: Actor, now = nowIso()): string[] {
    const affected = new Set<string>();
    for (const reservation of this.inventory.expiredReservations(now)) {
      this.db.tx(() => {
        this.inventory.release(reservation, 'expired', 'Reservation expired', actor);
        this.db.run(
          'UPDATE order_lines SET qty_reserved = qty_reserved - ? WHERE id = ?',
          reservation.quantity,
          reservation.order_line_id,
        );
        affected.add(reservation.order_id);
      });
    }
    for (const orderId of affected) {
      this.db.tx(() => {
        const order = this.get(orderId);
        // Release the rest of the order's active reservations too, so a half-expired order does not keep stock.
        for (const reservation of this.activeReservations(orderId, ['active'])) {
          this.inventory.release(reservation, 'expired', 'Reservation expired with order', actor);
          this.db.run(
            'UPDATE order_lines SET qty_reserved = qty_reserved - ? WHERE id = ?',
            reservation.quantity,
            reservation.order_line_id,
          );
        }
        const reason = CONFIRMED_PAYMENTS.includes(order.payment_status)
          ? 'reservation_expired'
          : 'payment_pending';
        if (canTransition(order.fulfilment_status, 'on_hold')) {
          this.setStatus(order, 'on_hold', actor, 'order.reservation_expired', { reason }, reason);
        }
      });
    }
    return [...affected];
  }

  /** Tries again to reserve stock for backordered orders, oldest first. */
  retryBackorders(actor: Actor, limit = 100): number {
    const candidates = this.db.all<{ id: string }>(
      `SELECT o.id FROM orders o WHERE o.is_historical = 0 AND o.payment_status NOT IN ('failed', 'refunded')
          AND (o.fulfilment_status IN ('awaiting_stock', 'partially_reserved')
               OR (o.fulfilment_status = 'partially_dispatched' AND EXISTS (
                     SELECT 1 FROM order_lines l WHERE l.order_id = o.id
                        AND l.qty_ordered - l.qty_cancelled - l.qty_dispatched - l.qty_reserved - l.qty_allocated > 0)))
        ORDER BY o.placed_at LIMIT ?`,
      limit,
    );
    let changed = 0;
    for (const candidate of candidates) {
      const before = this.get(candidate.id).fulfilment_status;
      const linesBefore = JSON.stringify(this.lines(candidate.id).map((l) => l.qty_reserved));
      this.reserve(candidate.id, actor);
      if (
        before !== this.get(candidate.id).fulfilment_status ||
        linesBefore !== JSON.stringify(this.lines(candidate.id).map((l) => l.qty_reserved))
      )
        changed++;
    }
    return changed;
  }
}
