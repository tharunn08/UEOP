import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SECRET_KEY_MISSING } from './secret-key.ts';

export const BOOTSTRAP_PASSWORD_TOO_SHORT =
  'UEOP_BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters (letters and numbers)';

export type Environment = 'development' | 'test' | 'staging' | 'production';

export interface Config {
  env: Environment;
  port: number;
  host: string;
  /** Directory for the database, backups and other runtime state. Must live outside the deploy folder. */
  dataDir: string;
  /** ':memory:' for tests, otherwise a file inside dataDir. */
  databaseFile: string;
  secretKey: string | null;
  /** Where the key came from. Deployed environments without UEOP_SECRET_KEY get a generated key file at boot. */
  secretKeySource: 'environment' | 'file' | 'development' | null;
  publicUrl: string | null;
  trustProxy: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  metricsToken: string | null;
  workerMode: 'inline' | 'off';
  bootstrapAdmin: { email: string; password: string; name: string } | null;
  seedDemo: boolean;
  reservationTtlUnpaidMinutes: number;
  reservationTtlConfirmedMinutes: number;
  backupRetentionDays: number;
  backupIntervalHours: number;
  sessionIdleMinutes: number;
  sessionAbsoluteHours: number;
  version: string;
  commit: string;
  /** Problems that stop the platform from serving business traffic. Shown by /api/health/ready. */
  setupProblems: string[];
}

type Env = Record<string, string | undefined>;

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  throw new Error(`${key} must be true or false`);
}

/**
 * Reads and validates configuration from environment variables (12-factor).
 * Invalid values throw at startup; missing production secrets put the platform in
 * "setup required" mode instead, so the process still answers health checks.
 */
export function loadConfig(env: Env = process.env, overrides: Partial<Config> = {}): Config {
  const rawEnv = (env.UEOP_ENV ?? env.NODE_ENV ?? 'development').toLowerCase();
  const envName: Environment = (['development', 'test', 'staging', 'production'] as const).includes(
    rawEnv as Environment,
  )
    ? (rawEnv as Environment)
    : 'development';
  const deployed = envName === 'production' || envName === 'staging';

  const dataDir = resolve(
    env.UEOP_DATA_DIR ||
      (deployed
        ? join(env.HOME || homedir(), envName === 'production' ? 'ueop-data' : `ueop-data-${envName}`)
        : join(process.cwd(), '.data')),
  );
  const setupProblems: string[] = [];

  let secretKey = env.UEOP_SECRET_KEY?.trim() || null;
  let secretKeySource: Config['secretKeySource'] = secretKey ? 'environment' : null;
  if (secretKey && secretKey.length < 32) {
    throw new Error('UEOP_SECRET_KEY must be at least 32 characters');
  }
  if (!secretKey) {
    // Deployed: main.ts resolves this from the key file (applySecretKeyFile) before the app opens.
    if (deployed) setupProblems.push(SECRET_KEY_MISSING);
    else {
      secretKey = 'development-only-secret-key-change-me-0000'; // gitleaks:allow (local development placeholder)
      secretKeySource = 'development';
    }
  }

  const adminEmail = env.UEOP_BOOTSTRAP_ADMIN_EMAIL?.trim();
  let adminPassword = env.UEOP_BOOTSTRAP_ADMIN_PASSWORD;
  if (adminPassword && adminPassword.length < 12) {
    // Not fatal: the server keeps running and explains the problem. createApp drops it once an admin exists.
    setupProblems.push(BOOTSTRAP_PASSWORD_TOO_SHORT);
    adminPassword = undefined;
  }

  const logLevel = (env.LOG_LEVEL ?? (envName === 'test' ? 'error' : 'info')).toLowerCase();
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) throw new Error('LOG_LEVEL is invalid');

  const workerMode = (env.UEOP_WORKER ?? 'inline').toLowerCase();
  if (workerMode !== 'inline' && workerMode !== 'off') throw new Error('UEOP_WORKER must be inline or off');

  const config: Config = {
    env: envName,
    port: int(env, 'PORT', 3000, 1, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir,
    databaseFile: env.UEOP_DATABASE_FILE || join(dataDir, 'ueop.sqlite'),
    secretKey,
    secretKeySource,
    publicUrl: env.UEOP_PUBLIC_URL || null,
    trustProxy: bool(env, 'UEOP_TRUST_PROXY', deployed),
    logLevel: logLevel as Config['logLevel'],
    metricsToken: env.UEOP_METRICS_TOKEN || null,
    workerMode,
    bootstrapAdmin:
      adminEmail && adminPassword
        ? {
            email: adminEmail,
            password: adminPassword,
            name: env.UEOP_BOOTSTRAP_ADMIN_NAME || 'Platform Administrator',
          }
        : null,
    seedDemo: bool(env, 'UEOP_SEED_DEMO', false),
    reservationTtlUnpaidMinutes: int(env, 'UEOP_RESERVATION_TTL_UNPAID_MINUTES', 60, 1, 7 * 24 * 60),
    reservationTtlConfirmedMinutes: int(
      env,
      'UEOP_RESERVATION_TTL_CONFIRMED_MINUTES',
      7 * 24 * 60,
      60,
      60 * 24 * 60,
    ),
    backupRetentionDays: int(env, 'UEOP_BACKUP_RETENTION_DAYS', 14, 1, 365),
    backupIntervalHours: int(env, 'UEOP_BACKUP_INTERVAL_HOURS', 24, 1, 24 * 7),
    sessionIdleMinutes: int(env, 'UEOP_SESSION_IDLE_MINUTES', 8 * 60, 5, 7 * 24 * 60),
    sessionAbsoluteHours: int(env, 'UEOP_SESSION_ABSOLUTE_HOURS', 24, 1, 30 * 24),
    version: env.UEOP_VERSION || '0.1.0',
    commit: env.UEOP_COMMIT || 'unknown',
    setupProblems,
    ...overrides,
  };
  return config;
}
