import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from './config.ts';
import type { Logger } from './logger.ts';

export const SECRET_KEY_MISSING = 'UEOP_SECRET_KEY is not set';
const MIN_LENGTH = 32;

export function secretKeyFilePath(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): string {
  return env.UEOP_SECRET_KEY_FILE || join(config.dataDir, 'secret.key');
}

function readKeyFile(path: string): string {
  const key = readFileSync(path, 'utf8').trim();
  if (key.length < MIN_LENGTH) throw new Error(`${path} must hold at least ${MIN_LENGTH} characters`);
  return key;
}

/**
 * Gives a deployed environment a secret key without anyone having to type one.
 *
 * Order: UEOP_SECRET_KEY from the environment wins. Otherwise the key file in the data directory is used,
 * and on the very first start it is created with 48 random bytes, readable by the app's user only. The
 * file is created with an exclusive open, so the web process and a worker starting together end up with
 * the same key. The key itself is never logged.
 *
 * The key encrypts channel secrets and backups. Whoever runs the platform must keep a copy outside the
 * server (password manager): if the data directory is lost, backups cannot be decrypted without it.
 */
export function applySecretKeyFile(
  config: Config,
  log: Logger,
  env: Record<string, string | undefined> = process.env,
): void {
  if (config.secretKey) {
    config.secretKeySource ??= 'environment';
    return;
  }
  if (config.env !== 'production' && config.env !== 'staging') return;
  const path = secretKeyFilePath(config, env);
  try {
    let key: string;
    try {
      key = readKeyFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path, `${randomBytes(48).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
        log.warn('generated a new secret key; copy it to a password manager, backups need it', { path });
      } catch (writeError) {
        if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
      }
      key = readKeyFile(path);
    }
    if ((statSync(path).mode & 0o077) !== 0) {
      chmodSync(path, 0o600);
      log.warn('tightened secret key file permissions to owner-only', { path });
    }
    config.secretKey = key;
    config.secretKeySource = 'file';
    config.setupProblems = config.setupProblems.filter((problem) => problem !== SECRET_KEY_MISSING);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.error('could not load or create the secret key file', { path, error: reason });
    config.setupProblems = config.setupProblems.map((problem) =>
      problem === SECRET_KEY_MISSING
        ? `${SECRET_KEY_MISSING} and ${path} could not be used: ${reason}`
        : problem,
    );
  }
}
