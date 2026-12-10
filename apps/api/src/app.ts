import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BOOTSTRAP_PASSWORD_TOO_SHORT, type Config } from './platform/config.ts';
import { safeEqual, SecretBox } from './platform/crypto.ts';
import { Db } from './platform/db.ts';
import { AppError, notFound, unauthorized } from './platform/errors.ts';
import {
  clientIp,
  parseCookies,
  parseJson,
  readBody,
  requestIdFrom,
  Router,
  securityHeaders,
  sendJson,
  type Ctx,
} from './platform/http.ts';
import type { Logger } from './platform/logger.ts';
import { Metrics } from './platform/metrics.ts';
import { migrate, pendingMigrations } from './platform/migrate.ts';
import { serveMedia } from './platform/media.ts';
import { findWebDir, serveStatic } from './platform/static.ts';
import { listBackups } from './platform/backup.ts';
import { registerAnalyticsRoutes } from './modules/analytics/routes.ts';
import { registerAuditRoutes } from './modules/audit/routes.ts';
import { CatalogService } from './modules/catalog/products.ts';
import { registerCatalogRoutes } from './modules/catalog/routes.ts';
import { AuthService } from './modules/identity/auth.ts';
import { Authz } from './modules/identity/authz.ts';
import { registerIdentityRoutes, SESSION_COOKIE } from './modules/identity/routes.ts';
import { IntegrationService } from './modules/integrations/integrations.ts';
import { registerIntegrationRoutes } from './modules/integrations/routes.ts';
import { InventoryService } from './modules/inventory/inventory.ts';
import { registerInventoryRoutes } from './modules/inventory/routes.ts';
import { TransferService } from './modules/inventory/transfers.ts';
import { OrderService } from './modules/orders/orders.ts';
import { registerOrderRoutes } from './modules/orders/routes.ts';
import { registerOrgRoutes } from './modules/org/routes.ts';
import type { Services } from './modules/shared.ts';
import { ensureBootstrapAdmin, seedDemo } from './seed/seed.ts';
import { Worker } from './worker/runner.ts';

export interface App {
  services: Services;
  router: Router;
  worker: Worker;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  readiness(): { ready: boolean; checks: Record<string, unknown> };
  close(): Promise<void>;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Reads dist/build-info.json (written by scripts/build.mjs) so health checks report the deployed commit. */
export function readBuildInfo(): { version?: string; commit?: string; builtAt?: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '../build-info.json'), join(process.cwd(), 'dist/build-info.json')]) {
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, 'utf8'));
      } catch {
        return {};
      }
    }
  }
  return {};
}

export function createApp(config: Config, log: Logger, existingDb?: Db): App {
  const db = existingDb ?? new Db(config.databaseFile);
  migrate(db, log);
  const metrics = new Metrics();
  const secrets = new SecretBox(
    // Placeholder only while setup is incomplete; no business API runs then.
    config.secretKey ?? 'ueop-setup-required-placeholder-key-000000', // gitleaks:allow
    'channel-secrets',
  );
  const catalog = new CatalogService(db);
  catalog.ensureProductCodes();
  const authz = new Authz(db);
  const auth = new AuthService(db, config);
  const inventory = new InventoryService(db, config);
  const transfers = new TransferService(db, inventory);
  const orders = new OrderService(db, inventory);
  const integrations = new IntegrationService(
    db,
    log.child({ module: 'integrations' }),
    secrets,
    inventory,
    orders,
  );
  const services: Services = {
    config,
    db,
    log,
    metrics,
    authz,
    auth,
    secrets,
    inventory,
    transfers,
    orders,
    integrations,
    catalog,
  };

  if (
    config.setupProblems.includes(BOOTSTRAP_PASSWORD_TOO_SHORT) &&
    db.get('SELECT 1 AS one FROM users LIMIT 1')
  ) {
    // An administrator already exists, so the bootstrap variables are unused: warn instead of blocking.
    config.setupProblems = config.setupProblems.filter((problem) => problem !== BOOTSTRAP_PASSWORD_TOO_SHORT);
    log.warn('UEOP_BOOTSTRAP_ADMIN_PASSWORD is set but unused because an administrator exists; remove it');
  }

  if (!config.setupProblems.length) {
    ensureBootstrapAdmin(services);
    try {
      seedDemo(services);
    } catch (error) {
      log.error('demo seed failed', { error });
    }
  }

  const router = new Router();
  const worker = new Worker(services, `${hostname()}:${process.pid}`);
  const webDir = findWebDir();
  const deployed = config.env === 'production' || config.env === 'staging';
  const startedAt = Date.now();

  function readiness(): { ready: boolean; checks: Record<string, unknown> } {
    const checks: Record<string, unknown> = {};
    let ready = true;
    try {
      db.get('SELECT 1');
      checks.database = 'ok';
    } catch (error) {
      ready = false;
      checks.database = error instanceof Error ? error.message : 'unavailable';
    }
    const pending = pendingMigrations(db);
    checks.migrations = pending.length ? { pending } : 'ok';
    if (pending.length) ready = false;
    if (config.databaseFile !== ':memory:') {
      try {
        accessSync(config.dataDir, constants.W_OK);
        checks.dataDir = {
          path: config.dataDir,
          writable: true,
          databaseBytes: statSync(config.databaseFile).size,
        };
      } catch {
        ready = false;
        checks.dataDir = { path: config.dataDir, writable: false };
      }
      checks.backups = listBackups(join(config.dataDir, 'backups')).slice(0, 3);
    }
    if (config.setupProblems.length) {
      ready = false;
      checks.setup = config.setupProblems;
    }
    checks.secretKey = config.secretKeySource ?? 'missing';
    if (!pending.length)
      checks.adminAccount = db.get('SELECT 1 AS one FROM users LIMIT 1') ? 'present' : 'none';
    checks.webAdmin = webDir ? 'ok' : 'not built';
    checks.worker = db.all(
      'SELECT job, last_finished_at, last_status, last_error FROM worker_heartbeats ORDER BY job',
    );
    return { ready, checks };
  }

  // ---- Health and metrics (no session) -------------------------------------------------------------
  router.get('/api/health/live', () => ({ status: 'ok' }), { auth: 'public' });
  router.get(
    '/api/health/ready',
    (ctx) => {
      const { ready, checks } = readiness();
      ctx.status = ready ? 200 : 503;
      return {
        status: ready ? 'ready' : 'not_ready',
        version: config.version,
        commit: config.commit,
        environment: config.env,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        checks,
      };
    },
    { auth: 'public' },
  );
  router.get(
    '/api/metrics',
    (ctx) => {
      if (deployed && !config.metricsToken) throw notFound('Route');
      if (config.metricsToken) {
        const header = ctx.req.headers.authorization ?? '';
        if (!safeEqual(header, `Bearer ${config.metricsToken}`)) throw unauthorized('Metrics token required');
      }
      const gauge = (name: string, help: string, sql: string) => ({
        name,
        help,
        value: db.get<{ n: number }>(sql)?.n ?? 0,
      });
      const body = metrics.render([
        gauge(
          'ueop_inbox_backlog',
          'Integration events waiting to be processed',
          `SELECT COUNT(*) n FROM integration_inbox WHERE status IN ('pending','processing')`,
        ),
        gauge(
          'ueop_inbox_dead_letters',
          'Integration events that exhausted retries',
          `SELECT COUNT(*) n FROM integration_inbox WHERE status = 'dead'`,
        ),
        gauge(
          'ueop_outbox_pending',
          'Outbound messages waiting for delivery',
          `SELECT COUNT(*) n FROM integration_outbox WHERE status IN ('pending','delivering')`,
        ),
        gauge(
          'ueop_outbox_dead',
          'Outbound messages that exhausted retries',
          `SELECT COUNT(*) n FROM integration_outbox WHERE status = 'dead'`,
        ),
        gauge(
          'ueop_reservations_active',
          'Active stock reservations',
          `SELECT COUNT(*) n FROM reservations WHERE status = 'active'`,
        ),
        gauge(
          'ueop_reservations_overdue',
          'Active reservations past their expiry (should be 0)',
          `SELECT COUNT(*) n FROM reservations WHERE status = 'active' AND expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        ),
        gauge(
          'ueop_orders_on_hold',
          'Orders on hold',
          `SELECT COUNT(*) n FROM orders WHERE fulfilment_status = 'on_hold'`,
        ),
        gauge(
          'ueop_approvals_pending',
          'Stock adjustments waiting for approval',
          `SELECT COUNT(*) n FROM approvals WHERE status = 'pending'`,
        ),
        gauge(
          'ueop_transfers_open',
          'Transfers not yet closed',
          `SELECT COUNT(*) n FROM stock_transfers WHERE status IN ('requested','dispatched','partially_received')`,
        ),
        gauge(
          'ueop_reconciliation_last_mismatches',
          'Mismatches found by the last stock reconciliation',
          'SELECT mismatches n FROM reconciliation_runs ORDER BY finished_at DESC LIMIT 1',
        ),
      ]);
      ctx.headers['Content-Type'] = 'text/plain; version=0.0.4';
      return { __raw: body };
    },
    { auth: 'public' },
  );

  registerIdentityRoutes(router, services);
  registerOrgRoutes(router, services);
  registerCatalogRoutes(router, services);
  registerInventoryRoutes(router, services);
  registerOrderRoutes(router, services);
  registerIntegrationRoutes(router, services);
  registerAnalyticsRoutes(router, services);
  registerAuditRoutes(router, services);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = performance.now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const requestId = requestIdFrom(req);
    const baseHeaders: Record<string, string> = { ...securityHeaders(deployed), 'X-Request-Id': requestId };
    if (path.startsWith('/media/')) {
      serveMedia(config.dataDir, req, res, path, baseHeaders);
      return;
    }
    if (!path.startsWith('/api/')) {
      serveStatic(webDir, req, res, path, baseHeaders);
      return;
    }
    const ctx: Ctx = {
      req,
      res,
      method,
      path,
      route: 'unmatched',
      query: url.searchParams,
      params: {},
      requestId,
      ip: clientIp(req, config.trustProxy),
      rawBody: null,
      body: undefined,
      user: null,
      sessionId: null,
      csrfToken: null,
      log: log.child({ requestId }),
      status: 200,
      headers: {},
    };
    let status = 500;
    try {
      const match = router.match(method, path);
      if (match === null) throw notFound('Route');
      if (match === 'method') throw new AppError(405, 'method_not_allowed', `${method} is not allowed here`);
      const { route, params } = match;
      ctx.route = route.pattern;
      ctx.params = params;
      if (config.setupProblems.length && !path.startsWith('/api/health') && path !== '/api/metrics') {
        throw new AppError(
          503,
          'setup_required',
          `UEOP is not configured yet: ${config.setupProblems.join('; ')}.`,
          {
            problems: config.setupProblems,
          },
        );
      }
      if (MUTATING.has(method)) {
        ctx.rawBody = await readBody(req, route.options.bodyLimit);
        const contentType = req.headers['content-type'] ?? '';
        if (ctx.rawBody.length && !contentType.toLowerCase().includes('application/json')) {
          throw new AppError(415, 'unsupported_media_type', 'Send JSON with Content-Type: application/json');
        }
        ctx.body = route.options.auth === 'signed' ? null : parseJson(ctx.rawBody);
      }
      if (route.options.auth === 'session') {
        const session = auth.authenticate(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
        if (!session) throw unauthorized();
        ctx.user = session.user;
        ctx.sessionId = session.sessionId;
        ctx.csrfToken = session.csrfToken;
        if (MUTATING.has(method) && route.options.csrf) {
          const header = req.headers['x-csrf-token'];
          const token = Array.isArray(header) ? header[0] : header;
          if (!token || !safeEqual(token, session.csrfToken)) {
            throw new AppError(
              403,
              'csrf_failed',
              'Missing or invalid CSRF token. Reload the page and try again.',
            );
          }
        }
      }
      const result = await route.handler(ctx);
      status = ctx.status;
      if (result && typeof result === 'object' && '__raw' in result) {
        const body = String((result as { __raw: string }).__raw);
        res.writeHead(status, {
          ...baseHeaders,
          'Cache-Control': 'no-store',
          ...ctx.headers,
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
      } else {
        sendJson(res, status, result ?? { ok: true }, { ...baseHeaders, ...ctx.headers });
      }
    } catch (error) {
      let body: Record<string, unknown>;
      if (error instanceof AppError) {
        status = error.status;
        body = { error: { code: error.code, message: error.message, details: error.details, requestId } };
      } else if (error instanceof Error && /constraint failed/i.test(error.message)) {
        status = 409;
        body = {
          error: {
            code: 'constraint_violation',
            message: 'The change was rejected by a data-integrity rule',
            requestId,
          },
        };
        ctx.log.warn('constraint violation', { route: ctx.route, error: error.message });
      } else if (error instanceof Error && /database is locked|SQLITE_BUSY/i.test(error.message)) {
        status = 503;
        body = { error: { code: 'busy', message: 'The system is busy. Retry in a moment.', requestId } };
      } else {
        status = 500;
        body = {
          error: {
            code: 'internal_error',
            message: 'Something went wrong. Quote the request id to support.',
            requestId,
          },
        };
        ctx.log.error('unhandled error', { route: ctx.route, error });
      }
      if (!res.headersSent)
        sendJson(res, status, body, { ...baseHeaders, ...(status === 503 ? { 'Retry-After': '5' } : {}) });
    } finally {
      const ms = performance.now() - started;
      metrics.inc('ueop_http_requests_total', 'HTTP requests', {
        method,
        route: ctx.route,
        status: String(status),
      });
      metrics.observe('ueop_http_request_duration_ms', { route: ctx.route }, ms);
      const level = path.startsWith('/api/health') ? 'debug' : status >= 500 ? 'error' : 'info';
      ctx.log[level]('request', {
        method,
        route: ctx.route,
        status,
        ms: Math.round(ms),
        userId: ctx.user?.id,
        ip: ctx.ip,
      });
    }
  }

  return {
    services,
    router,
    worker,
    handle,
    readiness,
    async close() {
      await worker.stop();
      db.close();
    },
  };
}
