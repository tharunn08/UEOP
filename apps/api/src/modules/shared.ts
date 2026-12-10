import type { Config } from '../platform/config.ts';
import type { SecretBox } from '../platform/crypto.ts';
import type { Db } from '../platform/db.ts';
import { notFound, unauthorized } from '../platform/errors.ts';
import { queryInt, type AuthUser, type Ctx } from '../platform/http.ts';
import type { Logger } from '../platform/logger.ts';
import type { Metrics } from '../platform/metrics.ts';
import type { Actor } from './audit/audit.ts';
import type { CatalogService } from './catalog/products.ts';
import type { AuthService } from './identity/auth.ts';
import type { Authz } from './identity/authz.ts';
import type { InventoryService } from './inventory/inventory.ts';
import type { TransferService } from './inventory/transfers.ts';
import type { IntegrationService } from './integrations/integrations.ts';
import type { OrderService } from './orders/orders.ts';

/** Everything a module needs, wired once in app.ts. */
export interface Services {
  config: Config;
  db: Db;
  log: Logger;
  metrics: Metrics;
  authz: Authz;
  auth: AuthService;
  secrets: SecretBox;
  inventory: InventoryService;
  transfers: TransferService;
  orders: OrderService;
  integrations: IntegrationService;
  catalog: CatalogService;
}

export function userOf(ctx: Ctx): AuthUser {
  if (!ctx.user) throw unauthorized();
  return ctx.user;
}

export function actorOf(ctx: Ctx): Actor {
  return { type: 'user', id: ctx.user?.id ?? null, ip: ctx.ip, correlationId: ctx.requestId };
}

export function paging(ctx: Ctx, maxLimit = 200): { limit: number; offset: number } {
  return {
    limit: queryInt(ctx.query, 'limit', 50, 1, maxLimit),
    offset: queryInt(ctx.query, 'offset', 0, 0, 1_000_000),
  };
}

export function mustGet<T>(db: Db, what: string, sql: string, ...params: Array<string | number | null>): T {
  const row = db.get<T>(sql, ...params);
  if (!row) throw notFound(what);
  return row;
}
