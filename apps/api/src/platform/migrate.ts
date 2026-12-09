import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';
import type { Logger } from './logger.ts';

export interface Migration {
  version: string;
  name: string;
  sql: string;
  checksum: string;
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** Finds the migrations folder whether we run from source (tests, dev) or from the dist bundle (Hostinger). */
export function findMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env.UEOP_MIGRATIONS_DIR,
    join(here, '../migrations'), // dist/api/main.mjs -> dist/migrations
    join(here, '../../../../database/migrations'), // apps/api/src/platform -> database/migrations
    join(process.cwd(), 'database/migrations'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  throw new Error(`Migrations folder not found. Looked in: ${candidates.join(', ')}`);
}

export function loadMigrations(dir = findMigrationsDir()): Migration[] {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const seen = new Set<string>();
  return files.map((file) => {
    const match = FILE_PATTERN.exec(file);
    if (!match) throw new Error(`Migration file name must look like 0001_name.sql: ${file}`);
    const [, version, name] = match as unknown as [string, string, string];
    if (seen.has(version)) throw new Error(`Duplicate migration version ${version}`);
    seen.add(version);
    const sql = readFileSync(join(dir, file), 'utf8');
    return { version, name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/**
 * Applies pending migrations in order, each in its own transaction.
 * Applied migrations are immutable: a changed checksum stops startup instead of silently diverging.
 */
export function migrate(db: Db, logger?: Logger, migrations = loadMigrations()): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = new Map(
    db
      .all<{ version: string; checksum: string }>('SELECT version, checksum FROM schema_migrations')
      .map((row) => [row.version, row.checksum]),
  );
  const ran: string[] = [];
  for (const migration of migrations) {
    const existing = applied.get(migration.version);
    if (existing) {
      if (existing !== migration.checksum) {
        throw new Error(
          `Migration ${migration.version}_${migration.name} was changed after it was applied. ` +
            'Write a new migration instead of editing an applied one.',
        );
      }
      continue;
    }
    db.tx(() => {
      db.exec(migration.sql);
      db.run(
        'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
        migration.version,
        migration.name,
        migration.checksum,
        new Date().toISOString(),
      );
    });
    logger?.info('migration applied', { version: migration.version, name: migration.name });
    ran.push(`${migration.version}_${migration.name}`);
  }
  return ran;
}

export function pendingMigrations(db: Db, migrations = loadMigrations()): string[] {
  const applied = new Set(
    db.all<{ version: string }>('SELECT version FROM schema_migrations').map((r) => r.version),
  );
  return migrations.filter((m) => !applied.has(m.version)).map((m) => `${m.version}_${m.name}`);
}
