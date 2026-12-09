import type { Param } from '../../platform/db.ts';
import { AppError, badRequest, tooManyRequests } from '../../platform/errors.ts';
import type { AuthUser, Router } from '../../platform/http.ts';
import { RateLimiter } from '../../platform/util.ts';
import { actorOf, mustGet, paging, userOf, type Services } from '../shared.ts';

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function registerIntegrationRoutes(r: Router, s: Services): void {
  const { db, authz, integrations } = s;
  const perChannel = new RateLimiter(600, 60_000);

  /** Channels whose integration data the user may see (null = all). */
  function channelScope(user: AuthUser): string[] | null {
    const scope = authz.scope(user, 'integrations.read');
    if (scope.all) return null;
    if (!scope.businessIds.length) return [];
    return db
      .all<{
        id: string;
      }>(
        `SELECT id FROM sales_channels WHERE business_id IN (${scope.businessIds.map(() => '?').join(',')})`,
        ...scope.businessIds,
      )
      .map((row) => row.id);
  }

  // ---- Machine endpoints used by websites (HMAC signed, no session) --------------------------------
  r.post(
    '/api/v1/integrations/:channelCode/events',
    (ctx) => {
      if (!perChannel.take(ctx.params.channelCode!)) throw tooManyRequests();
      if (!ctx.rawBody?.length) throw badRequest('Empty body');
      const result = integrations.receive(
        ctx.params.channelCode!,
        ctx.rawBody,
        headerValue(ctx.req.headers['x-ueop-signature']),
        ctx.requestId,
      );
      ctx.status = result.status;
      return result.body;
    },
    { auth: 'signed', csrf: false },
  );

  r.get(
    '/api/v1/integrations/:channelCode/availability',
    (ctx) => {
      if (!perChannel.take(ctx.params.channelCode!)) throw tooManyRequests();
      return integrations.availabilityFeed(
        ctx.params.channelCode!,
        headerValue(ctx.req.headers['x-ueop-signature']),
        ctx.requestId,
      );
    },
    { auth: 'signed', csrf: false },
  );

  // ---- Integration Control Centre ------------------------------------------------------------------
  r.get('/api/v1/integrations/health', (ctx) => ({ items: integrations.health(channelScope(userOf(ctx))) }));

  r.get('/api/v1/integrations/inbox', (ctx) => {
    const channels = channelScope(userOf(ctx));
    const where: string[] = [
      channels === null
        ? '1 = 1'
        : channels.length
          ? `i.channel_id IN (${channels.map(() => '?').join(',')})`
          : '1 = 0',
    ];
    const params: Param[] = [...(channels ?? [])];
    for (const [key, column] of [
      ['status', 'i.status'],
      ['channelId', 'i.channel_id'],
      ['type', 'i.event_type'],
    ] as const) {
      const value = ctx.query.get(key);
      if (value) (where.push(`${column} = ?`), params.push(value));
    }
    const { limit, offset } = paging(ctx, 200);
    return {
      items: db.all(
        `SELECT i.id, i.channel_id, c.code AS channel_code, i.external_event_id, i.event_type, i.event_version, i.status, i.attempts,
                i.received_at, i.processed_at, i.next_attempt_at, i.last_error, i.result_json, i.replay_count
           FROM integration_inbox i JOIN sales_channels c ON c.id = i.channel_id
          WHERE ${where.join(' AND ')} ORDER BY i.received_at DESC LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      ),
    };
  });

  r.get('/api/v1/integrations/inbox/:id', (ctx) => {
    const channels = channelScope(userOf(ctx));
    const event = mustGet<{ channel_id: string }>(
      db,
      'Event',
      'SELECT * FROM integration_inbox WHERE id = ?',
      ctx.params.id!,
    );
    if (channels !== null && !channels.includes(event.channel_id))
      throw new AppError(404, 'not_found', 'Event not found');
    return event;
  });

  r.post('/api/v1/integrations/inbox/:id/replay', (ctx) => {
    const user = userOf(ctx);
    const event = mustGet<{ business_id: string }>(
      db,
      'Event',
      'SELECT c.business_id FROM integration_inbox i JOIN sales_channels c ON c.id = i.channel_id WHERE i.id = ?',
      ctx.params.id!,
    );
    authz.require(user, actorOf(ctx), 'integrations.manage', { businessId: event.business_id });
    integrations.replay(ctx.params.id!, actorOf(ctx));
    return { ok: true };
  });

  r.get('/api/v1/integrations/outbox', (ctx) => {
    const channels = channelScope(userOf(ctx));
    const status = ctx.query.get('status');
    return {
      items: db.all(
        `SELECT o.*, c.code AS channel_code FROM integration_outbox o JOIN sales_channels c ON c.id = o.channel_id
          WHERE ${channels === null ? '1 = 1' : channels.length ? `o.channel_id IN (${channels.map(() => '?').join(',')})` : '1 = 0'}
            AND (? IS NULL OR o.status = ?) ORDER BY o.updated_at DESC LIMIT 200`,
        ...(channels ?? []),
        status,
        status,
      ),
    };
  });

  r.get('/api/v1/integrations/mismatches', (ctx) => {
    const channels = channelScope(userOf(ctx));
    return {
      items: db.all(
        `SELECT s.*, c.code AS channel_code, k.sku_code FROM channel_stock_observations s JOIN sales_channels c ON c.id = s.channel_id
           LEFT JOIN skus k ON k.id = s.sku_id
          WHERE s.matched = 0 AND ${channels === null ? '1 = 1' : channels.length ? `s.channel_id IN (${channels.map(() => '?').join(',')})` : '1 = 0'}
          ORDER BY s.observed_at DESC LIMIT 500`,
        ...(channels ?? []),
      ),
    };
  });
}
