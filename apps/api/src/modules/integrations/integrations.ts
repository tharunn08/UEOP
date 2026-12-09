import { sha256, signPayload, verifySignature, type SecretBox } from '../../platform/crypto.ts';
import type { Db } from '../../platform/db.ts';
import { AppError, conflict, notFound, PermanentError, RetryableError } from '../../platform/errors.ts';
import type { Logger } from '../../platform/logger.ts';
import { newId, nowIso } from '../../platform/util.ts';
import { parse, v } from '../../platform/validate.ts';
import { writeAudit, type Actor } from '../audit/audit.ts';
import type { InventoryService } from '../inventory/inventory.ts';
import { PAYMENT_STATUSES, type OrderService } from '../orders/orders.ts';

export const MAX_INBOX_ATTEMPTS = 8;
export const MAX_OUTBOX_ATTEMPTS = 10;
const LEASE_SECONDS = 60;

export const SUPPORTED_EVENTS = [
  'order.created',
  'order.updated',
  'order.cancelled',
  'payment.updated',
  'delivery.updated',
  'return.initiated',
  'refund.recorded',
  'inventory.reported',
  'product.upserted',
] as const;

interface ChannelRow {
  id: string;
  business_id: string;
  code: string;
  status: string;
  webhook_secret_enc: string | null;
  outbound_url: string | null;
}

export interface InboxRow {
  id: string;
  channel_id: string;
  external_event_id: string;
  event_type: string;
  event_version: number;
  payload_json: string;
  status: string;
  attempts: number;
  correlation_id: string | null;
}

const envelope = v.object({
  id: v.string({ max: 120 }),
  type: v.string({ max: 60 }),
  version: v.int({ min: 1, max: 100 }),
  occurred_at: v.optional(v.isoDate()),
  data: v.record(),
});

const orderCreated = v.object({
  order_id: v.string({ max: 120 }),
  placed_at: v.optional(v.isoDate()),
  currency: v.optional(v.string({ min: 3, max: 3 })),
  total: v.optional(v.int({ min: 0 })),
  payment: v.optional(
    v.object({ status: v.oneOf(PAYMENT_STATUSES), method: v.optional(v.string({ max: 40 })) }),
  ),
  customer: v.optional(
    v.object({
      id: v.optional(v.string({ max: 120 })),
      name: v.optional(v.string({ max: 200 })),
      email: v.optional(v.string({ max: 254 })),
      phone: v.optional(v.string({ max: 30 })),
      city: v.optional(v.string({ max: 100 })),
      state: v.optional(v.string({ max: 100 })),
      postal_code: v.optional(v.string({ max: 12 })),
    }),
  ),
  lines: v.array(
    v.object({
      sku: v.string({ max: 120 }),
      quantity: v.int({ min: 1, max: 100_000 }),
      unit_price: v.optional(v.int({ min: 0 })),
      name: v.optional(v.string({ max: 200 })),
    }),
    { min: 1, max: 200 },
  ),
  historical: v.optional(v.bool()),
  historical_status: v.optional(v.oneOf(['completed', 'cancelled', 'dispatched', 'delivered'] as const)),
});

/**
 * Automated multi-business integration (plan module 11).
 *
 * Website -> UEOP: signed webhook -> durable inbox (deduplicated) -> worker -> idempotent handler.
 * UEOP -> website: transactional outbox of availability changes, pushed to the website or pulled by it.
 * A website never overwrites UEOP stock; what it reports is stored as an observation and compared.
 */
export class IntegrationService {
  private readonly outboundTimeoutMs = 10_000;

  private readonly db: Db;
  private readonly log: Logger;
  private readonly secrets: SecretBox;
  private readonly inventory: InventoryService;
  private readonly orders: OrderService;

  constructor(db: Db, log: Logger, secrets: SecretBox, inventory: InventoryService, orders: OrderService) {
    this.db = db;
    this.log = log;
    this.secrets = secrets;
    this.inventory = inventory;
    this.orders = orders;
    inventory.onAvailabilityChange((owner, sku) => this.enqueueAvailability(owner, sku));
  }

  private channelByCode(code: string): ChannelRow {
    const channel = this.db.get<ChannelRow>('SELECT * FROM sales_channels WHERE code = ?', code);
    if (!channel) throw notFound('Channel');
    return channel;
  }

  private secretOf(channel: ChannelRow): string {
    if (!channel.webhook_secret_enc)
      throw new AppError(403, 'channel_not_configured', 'This channel has no webhook secret');
    return this.secrets.decrypt(channel.webhook_secret_enc);
  }

  private verify(channel: ChannelRow, body: string, header: string | undefined, requestId: string): void {
    const check = verifySignature(this.secretOf(channel), body, header);
    if (!check.ok) {
      writeAudit(
        this.db,
        { type: 'integration', id: channel.id, correlationId: requestId },
        {
          action: 'integration.signature_rejected',
          outcome: 'denied',
          businessId: channel.business_id,
          entityType: 'channel',
          entityId: channel.id,
          details: { reason: check.reason },
        },
      );
      throw new AppError(401, 'invalid_signature', `Webhook signature rejected: ${check.reason}`);
    }
  }

  // ---- Inbound -------------------------------------------------------------------------------------

  /** Stores a verified event durably and acknowledges it. Processing happens later in the worker. */
  receive(
    channelCode: string,
    rawBody: Buffer,
    signature: string | undefined,
    requestId: string,
  ): { status: number; body: Record<string, unknown> } {
    const channel = this.channelByCode(channelCode);
    if (channel.status === 'disconnected')
      throw new AppError(403, 'channel_disconnected', 'This channel is disconnected');
    const text = rawBody.toString('utf8');
    this.verify(channel, text, signature, requestId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AppError(400, 'bad_request', 'Body is not valid JSON');
    }
    const event = parse(envelope, parsed);
    const hash = sha256(text);
    const now = nowIso();
    const existing = this.db.get<{ id: string; payload_sha256: string; status: string }>(
      'SELECT id, payload_sha256, status FROM integration_inbox WHERE channel_id = ? AND external_event_id = ?',
      channel.id,
      event.id,
    );
    if (existing) {
      if (existing.payload_sha256 !== hash) {
        throw conflict('event_id_reused', 'This event id was already received with a different payload');
      }
      return {
        status: 200,
        body: { status: 'duplicate', inboxId: existing.id, processing: existing.status },
      };
    }
    const id = newId();
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO integration_inbox (id, channel_id, external_event_id, event_type, event_version, payload_json, payload_sha256,
           received_at, status, next_attempt_at, correlation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        id,
        channel.id,
        event.id,
        event.type,
        event.version,
        text,
        hash,
        now,
        now,
        requestId,
      );
      this.db.run('UPDATE sales_channels SET last_event_at = ? WHERE id = ?', now, channel.id);
    });
    return { status: 202, body: { status: 'accepted', inboxId: id } };
  }

  /** Claims one due event with a lease, so a crashed worker's event is picked up again after the lease. */
  private claim(workerId: string): InboxRow | undefined {
    const now = nowIso();
    const leaseUntil = new Date(Date.now() + LEASE_SECONDS * 1000).toISOString();
    return this.db.tx(() => {
      const next = this.db.get<{ id: string }>(
        `SELECT i.id FROM integration_inbox i JOIN sales_channels c ON c.id = i.channel_id
          WHERE c.status = 'active' AND ((i.status = 'pending' AND i.next_attempt_at <= ?)
             OR (i.status = 'processing' AND i.locked_until < ?))
          ORDER BY i.received_at, i.rowid LIMIT 1`,
        now,
        now,
      );
      if (!next) return undefined;
      return this.db.get<InboxRow>(
        `UPDATE integration_inbox SET status = 'processing', attempts = attempts + 1, locked_until = ?, locked_by = ?
          WHERE id = ? RETURNING *`,
        leaseUntil,
        workerId,
        next.id,
      );
    });
  }

  /** Processes due events. `failOnce` is a test hook that simulates a crash after claiming. */
  processDue(
    workerId: string,
    limit = 50,
    hooks: { crashAfterClaim?: (event: InboxRow) => boolean } = {},
  ): { processed: number; failed: number } {
    let processed = 0;
    let failed = 0;
    for (let i = 0; i < limit; i++) {
      const event = this.claim(workerId);
      if (!event) break;
      if (hooks.crashAfterClaim?.(event)) continue; // simulated crash: lease stays, event is retried after expiry
      const actor: Actor = {
        type: 'integration',
        id: event.channel_id,
        correlationId: event.correlation_id ?? undefined,
      };
      try {
        this.db.tx(() => {
          const result = this.handle(event, actor);
          this.db.run(
            `UPDATE integration_inbox SET status = ?, processed_at = ?, result_json = ?, last_error = NULL, locked_until = NULL
              WHERE id = ?`,
            result.ignored ? 'ignored' : 'processed',
            nowIso(),
            JSON.stringify(result),
            event.id,
          );
        });
        processed++;
      } catch (error) {
        failed++;
        this.fail(event, error);
      }
    }
    return { processed, failed };
  }

  private fail(event: InboxRow, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const permanent =
      error instanceof PermanentError ||
      (error instanceof AppError && error.status < 500 && !(error instanceof RetryableError));
    const dead = permanent || event.attempts >= MAX_INBOX_ATTEMPTS;
    const delaySeconds =
      Math.min(3600, 15 * 2 ** Math.max(0, event.attempts - 1)) + Math.floor(Math.random() * 5);
    this.db.run(
      `UPDATE integration_inbox SET status = ?, last_error = ?, next_attempt_at = ?, locked_until = NULL WHERE id = ?`,
      dead ? 'dead' : 'pending',
      message.slice(0, 1000),
      new Date(Date.now() + delaySeconds * 1000).toISOString(),
      event.id,
    );
    const level = dead ? 'error' : 'warn';
    this.log[level]('integration event failed', {
      inboxId: event.id,
      type: event.event_type,
      attempts: event.attempts,
      dead,
      error: message,
    });
  }

  private handle(event: InboxRow, actor: Actor): Record<string, unknown> & { ignored?: boolean } {
    if (!(SUPPORTED_EVENTS as readonly string[]).includes(event.event_type)) {
      return { ignored: true, reason: `Event type ${event.event_type} is not handled by UEOP` };
    }
    if (event.event_version !== 1)
      throw new PermanentError(`Unsupported ${event.event_type} version ${event.event_version}`);
    let data: Record<string, unknown>;
    try {
      data = parse(envelope, JSON.parse(event.payload_json)).data;
    } catch (error) {
      throw new PermanentError(`Invalid payload: ${error instanceof Error ? error.message : String(error)}`);
    }
    const asPermanent = <T>(fn: () => T): T => {
      try {
        return fn();
      } catch (error) {
        if (error instanceof AppError && error.status === 400) throw new PermanentError(error.message);
        throw error;
      }
    };
    const findOrder = (externalId: string) => {
      const order = this.orders.findByExternal(event.channel_id, externalId);
      // The order may simply not have arrived yet (events can arrive out of order): retry later.
      if (!order) throw new RetryableError(`Order ${externalId} is not known yet`);
      return order;
    };

    switch (event.event_type) {
      case 'order.created': {
        const input = asPermanent(() => parse(orderCreated, data));
        const result = this.orders.create(actor, {
          channelId: event.channel_id,
          externalOrderId: input.order_id,
          placedAt: input.placed_at,
          currency: input.currency?.toUpperCase(),
          totalMinor: input.total,
          paymentStatus: input.payment?.status ?? 'pending',
          historical: input.historical,
          historicalStatus: input.historical_status,
          sourceEventId: event.id,
          customer: input.customer && {
            externalRef: input.customer.id,
            name: input.customer.name,
            email: input.customer.email,
            phone: input.customer.phone,
            city: input.customer.city,
            state: input.customer.state,
            postalCode: input.customer.postal_code,
          },
          lines: input.lines.map((line) => ({
            externalSku: line.sku,
            quantity: line.quantity,
            unitPriceMinor: line.unit_price,
            description: line.name,
          })),
        });
        return { orderId: result.orderId, created: result.created, duplicateOrder: !result.created };
      }
      case 'order.updated': {
        const input = asPermanent(() =>
          parse(
            v.object({
              order_id: v.string({ max: 120 }),
              payment_status: v.optional(v.oneOf(PAYMENT_STATUSES)),
              customer: v.optional(v.record()),
            }),
            data,
          ),
        );
        const order = findOrder(input.order_id);
        if (input.customer) {
          const c = input.customer as Record<string, string | undefined>;
          this.db.run(
            `UPDATE customers SET name = COALESCE(?, name), email = COALESCE(?, email), phone = COALESCE(?, phone),
               city = COALESCE(?, city), state = COALESCE(?, state), postal_code = COALESCE(?, postal_code), updated_at = ?
             WHERE id = (SELECT customer_id FROM orders WHERE id = ?)`,
            c.name,
            c.email,
            c.phone,
            c.city,
            c.state,
            c.postal_code,
            nowIso(),
            order.id,
          );
        }
        if (input.payment_status) this.orders.updatePayment(order.id, input.payment_status, actor);
        return { orderId: order.id };
      }
      case 'order.cancelled': {
        const input = asPermanent(() =>
          parse(
            v.object({ order_id: v.string({ max: 120 }), reason: v.optional(v.string({ max: 300 })) }),
            data,
          ),
        );
        const order = findOrder(input.order_id);
        if (order.fulfilment_status === 'cancelled') return { orderId: order.id, alreadyCancelled: true };
        if (['dispatched', 'delivered', 'completed'].includes(order.fulfilment_status)) {
          return {
            orderId: order.id,
            ignored: true,
            reason: `Order already ${order.fulfilment_status}; needs a return`,
          };
        }
        this.orders.cancel(order.id, input.reason ?? 'Cancelled on website', actor);
        return { orderId: order.id, cancelled: true };
      }
      case 'payment.updated': {
        const input = asPermanent(() =>
          parse(v.object({ order_id: v.string({ max: 120 }), status: v.oneOf(PAYMENT_STATUSES) }), data),
        );
        const order = findOrder(input.order_id);
        this.orders.updatePayment(order.id, input.status, actor);
        return { orderId: order.id, paymentStatus: input.status };
      }
      case 'delivery.updated': {
        const input = asPermanent(() =>
          parse(
            v.object({
              order_id: v.string({ max: 120 }),
              status: v.oneOf(['in_transit', 'delivered'] as const),
            }),
            data,
          ),
        );
        const order = findOrder(input.order_id);
        if (input.status === 'delivered' && order.fulfilment_status === 'dispatched')
          this.orders.advance(order.id, 'delivered', actor);
        return { orderId: order.id, status: input.status };
      }
      case 'return.initiated':
      case 'refund.recorded': {
        const input = asPermanent(() =>
          parse(v.object({ order_id: v.string({ max: 120 }), full: v.optional(v.bool()) }), data),
        );
        const order = findOrder(input.order_id);
        if (event.event_type === 'refund.recorded') {
          this.orders.updatePayment(
            order.id,
            input.full === false ? 'partially_refunded' : 'refunded',
            actor,
          );
        } else {
          this.db.run(
            `INSERT INTO order_events (id, order_id, type, details_json, actor_type, actor_id, created_at) VALUES (?, ?, 'return.initiated', ?, ?, ?, ?)`,
            newId(),
            order.id,
            JSON.stringify(data),
            actor.type,
            actor.id,
            nowIso(),
          );
        }
        return { orderId: order.id };
      }
      case 'inventory.reported': {
        const input = asPermanent(() =>
          parse(
            v.object({
              items: v.array(
                v.object({ sku: v.string({ max: 120 }), available: v.int({ min: -1_000_000 }) }),
                { min: 1, max: 1000 },
              ),
            }),
            data,
          ),
        );
        let mismatches = 0;
        for (const item of input.items) {
          const mapping = this.db.get<{ sku_id: string; inventory_owner_business_id: string }>(
            'SELECT sku_id, inventory_owner_business_id FROM channel_sku_mappings WHERE channel_id = ? AND external_sku = ?',
            event.channel_id,
            item.sku,
          );
          const ueop = mapping
            ? this.inventory.available(mapping.inventory_owner_business_id, mapping.sku_id)
            : null;
          const matched = ueop !== null && ueop === item.available;
          if (!matched) mismatches++;
          this.db.run(
            `INSERT INTO channel_stock_observations (id, channel_id, external_sku, sku_id, reported_available, ueop_available, matched,
               observed_at, source_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (channel_id, external_sku) DO UPDATE SET sku_id = excluded.sku_id, reported_available = excluded.reported_available,
               ueop_available = excluded.ueop_available, matched = excluded.matched, observed_at = excluded.observed_at,
               source_event_id = excluded.source_event_id`,
            newId(),
            event.channel_id,
            item.sku,
            mapping?.sku_id ?? null,
            item.available,
            ueop,
            matched,
            nowIso(),
            event.id,
          );
        }
        return {
          items: input.items.length,
          mismatches,
          note: 'Observation only: website stock never overwrites UEOP stock',
        };
      }
      case 'product.upserted': {
        const input = asPermanent(() =>
          parse(
            v.object({ sku: v.string({ max: 120 }), product_id: v.optional(v.string({ max: 120 })) }),
            data,
          ),
        );
        const mapping = this.db.get<{ id: string }>(
          'SELECT id FROM channel_sku_mappings WHERE channel_id = ? AND external_sku = ?',
          event.channel_id,
          input.sku,
        );
        if (!mapping)
          return {
            ignored: true,
            reason: `Website SKU ${input.sku} is not mapped; map it in the Integration Control Centre`,
          };
        if (input.product_id) {
          this.db.run(
            'UPDATE channel_sku_mappings SET external_product_id = ?, updated_at = ? WHERE id = ?',
            input.product_id,
            nowIso(),
            mapping.id,
          );
        }
        return { mappingId: mapping.id };
      }
    }
    return { ignored: true };
  }

  /** Re-queues an event (for example after fixing a SKU mapping). Handlers are idempotent, so replays are safe. */
  replay(inboxId: string, actor: Actor): void {
    const event = this.db.get<{ id: string; status: string; channel_id: string }>(
      'SELECT id, status, channel_id FROM integration_inbox WHERE id = ?',
      inboxId,
    );
    if (!event) throw notFound('Event');
    if (event.status === 'pending' || event.status === 'processing')
      throw conflict('not_replayable', 'Event is already queued');
    this.db.tx(() => {
      this.db.run(
        `UPDATE integration_inbox SET status = 'pending', attempts = 0, next_attempt_at = ?, last_error = NULL, replay_count = replay_count + 1
          WHERE id = ?`,
        nowIso(),
        inboxId,
      );
      const business = this.db.get<{ b: string }>(
        'SELECT business_id b FROM sales_channels WHERE id = ?',
        event.channel_id,
      )?.b;
      writeAudit(this.db, actor, {
        action: 'integration.event_replayed',
        businessId: business,
        entityType: 'inbox_event',
        entityId: inboxId,
        details: { previousStatus: event.status },
      });
    });
  }

  // ---- Outbound ------------------------------------------------------------------------------------

  /**
   * Called inside the same transaction as the stock change (transactional outbox). Keeps at most one open
   * message per channel + SKU, always carrying the latest number.
   */
  enqueueAvailability(ownerBusinessId: string, skuId: string): void {
    const mappings = this.db.all<{ channel_id: string; external_sku: string; outbound_url: string | null }>(
      `SELECT m.channel_id, m.external_sku, c.outbound_url FROM channel_sku_mappings m JOIN sales_channels c ON c.id = m.channel_id
        WHERE m.sku_id = ? AND m.inventory_owner_business_id = ? AND m.publish_availability = 1 AND c.status <> 'disconnected'`,
      skuId,
      ownerBusinessId,
    );
    if (!mappings.length) return;
    const available = Math.max(0, this.inventory.available(ownerBusinessId, skuId));
    const now = nowIso();
    for (const mapping of mappings) {
      const payload = JSON.stringify({ sku: mapping.external_sku, available, as_of: now });
      const status = mapping.outbound_url ? 'pending' : 'held';
      const updated = this.db.run(
        `UPDATE integration_outbox SET payload_json = ?, status = ?, next_attempt_at = ?, updated_at = ?
          WHERE channel_id = ? AND event_type = 'inventory.availability_changed' AND subject = ? AND status IN ('pending', 'held')`,
        payload,
        status,
        now,
        now,
        mapping.channel_id,
        mapping.external_sku,
      );
      if (updated.changes === 0) {
        this.db.run(
          `INSERT INTO integration_outbox (id, channel_id, event_type, subject, payload_json, status, next_attempt_at, created_at, updated_at)
           VALUES (?, ?, 'inventory.availability_changed', ?, ?, ?, ?, ?, ?)`,
          newId(),
          mapping.channel_id,
          mapping.external_sku,
          payload,
          status,
          now,
          now,
          now,
        );
      }
    }
  }

  /** Pushes due outbox messages to websites that have an outbound URL. Network calls happen outside transactions. */
  async deliverOutbox(
    limit = 50,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ delivered: number; failed: number }> {
    const now = nowIso();
    this.db.run(
      `UPDATE integration_outbox SET status = 'pending', next_attempt_at = ? WHERE status = 'held'
          AND channel_id IN (SELECT id FROM sales_channels WHERE outbound_url IS NOT NULL AND status = 'active')`,
      now,
    );
    let delivered = 0;
    let failed = 0;
    for (let i = 0; i < limit; i++) {
      const message = this.db.tx(() => {
        const next = this.db.get<{ id: string }>(
          `SELECT o.id FROM integration_outbox o JOIN sales_channels c ON c.id = o.channel_id
            WHERE c.status = 'active' AND c.outbound_url IS NOT NULL
              AND ((o.status = 'pending' AND o.next_attempt_at <= ?) OR (o.status = 'delivering' AND o.locked_until < ?))
            ORDER BY o.created_at LIMIT 1`,
          nowIso(),
          nowIso(),
        );
        if (!next) return undefined;
        return this.db.get<{
          id: string;
          channel_id: string;
          event_type: string;
          payload_json: string;
          attempts: number;
        }>(
          `UPDATE integration_outbox SET status = 'delivering', attempts = attempts + 1, locked_until = ? WHERE id = ? RETURNING *`,
          new Date(Date.now() + LEASE_SECONDS * 1000).toISOString(),
          next.id,
        );
      });
      if (!message) break;
      const channel = this.db.get<ChannelRow>(
        'SELECT * FROM sales_channels WHERE id = ?',
        message.channel_id,
      )!;
      const body = JSON.stringify({
        id: message.id,
        type: message.event_type,
        version: 1,
        occurred_at: nowIso(),
        data: JSON.parse(message.payload_json),
      });
      try {
        const response = await fetchImpl(channel.outbound_url!, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-UEOP-Signature': signPayload(this.secretOf(channel), body),
            'User-Agent': 'UEOP/1',
          },
          body,
          signal: AbortSignal.timeout(this.outboundTimeoutMs),
        });
        if (!response.ok) throw new Error(`Website answered HTTP ${response.status}`);
        this.db.run(
          `UPDATE integration_outbox SET status = 'delivered', delivered_at = ?, updated_at = ?, last_error = NULL WHERE id = ?`,
          nowIso(),
          nowIso(),
          message.id,
        );
        delivered++;
      } catch (error) {
        failed++;
        const dead = message.attempts >= MAX_OUTBOX_ATTEMPTS;
        const delay = Math.min(3600, 30 * 2 ** Math.max(0, message.attempts - 1));
        this.db.run(
          `UPDATE integration_outbox SET status = ?, last_error = ?, next_attempt_at = ?, locked_until = NULL, updated_at = ? WHERE id = ?`,
          dead ? 'dead' : 'pending',
          (error instanceof Error ? error.message : String(error)).slice(0, 500),
          new Date(Date.now() + delay * 1000).toISOString(),
          nowIso(),
          message.id,
        );
      }
    }
    return { delivered, failed };
  }

  /** Pull feed for websites that prefer to poll. Authenticated with the same HMAC signature over an empty body. */
  availabilityFeed(
    channelCode: string,
    signature: string | undefined,
    requestId: string,
  ): Record<string, unknown> {
    const channel = this.channelByCode(channelCode);
    this.verify(channel, '', signature, requestId);
    const items = this.db.all<{ external_sku: string; sku_id: string; inventory_owner_business_id: string }>(
      'SELECT external_sku, sku_id, inventory_owner_business_id FROM channel_sku_mappings WHERE channel_id = ? AND publish_availability = 1 ORDER BY external_sku',
      channel.id,
    );
    return {
      channel: channel.code,
      generated_at: nowIso(),
      items: items.map((item) => ({
        sku: item.external_sku,
        available: Math.max(0, this.inventory.available(item.inventory_owner_business_id, item.sku_id)),
      })),
    };
  }

  health(channelIds: string[] | null): Array<Record<string, unknown>> {
    const filter =
      channelIds === null
        ? '1 = 1'
        : channelIds.length
          ? `c.id IN (${channelIds.map(() => '?').join(',')})`
          : '1 = 0';
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    return this.db.all(
      `SELECT c.id, c.code, c.name, c.status, c.kind, c.last_event_at, c.outbound_url IS NOT NULL AS pushes_stock, b.name AS business_name,
              (SELECT COUNT(*) FROM integration_inbox i WHERE i.channel_id = c.id AND i.status IN ('pending', 'processing')) AS backlog,
              (SELECT MIN(received_at) FROM integration_inbox i WHERE i.channel_id = c.id AND i.status IN ('pending', 'processing')) AS oldest_pending_at,
              (SELECT COUNT(*) FROM integration_inbox i WHERE i.channel_id = c.id AND i.status = 'dead') AS dead_letters,
              (SELECT COUNT(*) FROM integration_inbox i WHERE i.channel_id = c.id AND i.received_at >= ?) AS received_24h,
              (SELECT COUNT(*) FROM integration_inbox i WHERE i.channel_id = c.id AND i.status = 'processed' AND i.processed_at >= ?) AS processed_24h,
              (SELECT COALESCE(SUM(attempts - 1), 0) FROM integration_inbox i WHERE i.channel_id = c.id AND i.attempts > 1) AS retries,
              (SELECT MAX(processed_at) FROM integration_inbox i WHERE i.channel_id = c.id AND i.status = 'processed') AS last_success_at,
              (SELECT AVG((julianday(processed_at) - julianday(received_at)) * 86400.0) FROM integration_inbox i
                 WHERE i.channel_id = c.id AND i.status = 'processed' AND i.processed_at >= ?) AS avg_latency_seconds,
              (SELECT COUNT(*) FROM integration_outbox o WHERE o.channel_id = c.id AND o.status IN ('pending', 'delivering')) AS outbox_pending,
              (SELECT COUNT(*) FROM integration_outbox o WHERE o.channel_id = c.id AND o.status = 'held') AS outbox_held,
              (SELECT COUNT(*) FROM integration_outbox o WHERE o.channel_id = c.id AND o.status = 'dead') AS outbox_dead,
              (SELECT COUNT(*) FROM channel_stock_observations s WHERE s.channel_id = c.id AND s.matched = 0) AS mismatches
         FROM sales_channels c JOIN businesses b ON b.id = c.business_id WHERE ${filter} ORDER BY c.name`,
      since,
      since,
      since,
      ...(channelIds ?? []),
    );
  }
}
