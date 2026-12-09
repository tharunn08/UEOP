import { createServer } from 'node:http';
import { createApp, readBuildInfo, type App } from './app.ts';
import { loadConfig } from './platform/config.ts';
import { sendJson } from './platform/http.ts';
import { createLogger } from './platform/logger.ts';
import { applySecretKeyFile } from './platform/secret-key.ts';

/**
 * Production entry point.
 *
 * The server starts listening first and only then opens the database and runs migrations. Hostinger
 * restarts a Node app that does not listen quickly, so nothing slow may happen before listen().
 * Until the app is ready, /api/health/live answers 200 and everything else answers 503.
 */
const build = readBuildInfo();
const config = loadConfig(process.env, {
  ...(process.env.UEOP_VERSION ? {} : build.version ? { version: build.version } : {}),
  ...(process.env.UEOP_COMMIT ? {} : build.commit ? { commit: build.commit } : {}),
});
const log = createLogger(config.logLevel, {
  service: 'ueop-api',
  env: config.env,
  version: config.version,
  commit: config.commit.slice(0, 12),
});

let app: App | null = null;
let startupError: string | null = null;

const server = createServer((req, res) => {
  if (app) {
    void app.handle(req, res);
    return;
  }
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/api/health/live') {
    sendJson(res, 200, { status: 'ok', starting: true });
    return;
  }
  sendJson(
    res,
    503,
    {
      status: startupError ? 'failed' : 'starting',
      error: startupError ? 'Startup failed; see the runtime logs' : undefined,
    },
    { 'Retry-After': '5' },
  );
});
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 30_000;

function boot(): void {
  try {
    applySecretKeyFile(config, log);
    app = createApp(config, log);
    if (config.setupProblems.length) {
      log.error('setup required; business API disabled until fixed', { problems: config.setupProblems });
    } else if (config.workerMode === 'inline') {
      app.worker.start();
    }
    log.info('ready', { dataDir: config.dataDir, worker: config.workerMode });
  } catch (error) {
    startupError = error instanceof Error ? error.message : String(error);
    log.error('startup failed', { error });
  }
}

server.listen(config.port, config.host, () => {
  log.info('listening', { port: config.port, host: config.host });
  setImmediate(boot);
});

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info('shutting down', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  server.close();
  await app?.close();
  log.info('stopped');
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => log.error('unhandled promise rejection', { error: reason }));
process.on('uncaughtException', (error) => {
  log.error('uncaught exception', { error });
  void shutdown('uncaughtException');
});
