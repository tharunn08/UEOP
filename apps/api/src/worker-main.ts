import { createApp, readBuildInfo } from './app.ts';
import { loadConfig } from './platform/config.ts';
import { createLogger } from './platform/logger.ts';
import { applySecretKeyFile } from './platform/secret-key.ts';

/**
 * Stand-alone worker process (used by docker-compose). On Hostinger the worker runs inside the web process
 * instead (UEOP_WORKER=inline), because shared Node.js hosting runs a single process per app.
 */
const build = readBuildInfo();
const config = loadConfig(process.env, { ...(build.commit ? { commit: build.commit } : {}) });
const log = createLogger(config.logLevel, {
  service: 'ueop-worker',
  env: config.env,
  commit: config.commit.slice(0, 12),
});

applySecretKeyFile(config, log);
if (config.setupProblems.length) {
  log.error('setup required; worker not started', { problems: config.setupProblems });
  process.exit(1);
}

const app = createApp(config, log);
app.worker.start();

async function stop(signal: string): Promise<void> {
  log.info('worker stopping', { signal });
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
