import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from './db.ts';

const MAGIC = Buffer.from('UEOPBK1');

function backupKey(secretKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', secretKey, 'ueop', 'ueop:backups', 32));
}

export function encryptBuffer(plain: Buffer, secretKey: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', backupKey(secretKey), iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), data]);
}

export function decryptBuffer(sealed: Buffer, secretKey: string): Buffer {
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a UEOP backup file');
  const iv = sealed.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = sealed.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const decipher = createDecipheriv('aes-256-gcm', backupKey(secretKey), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(sealed.subarray(MAGIC.length + 28)), decipher.final()]);
}

export interface BackupResult {
  file: string;
  bytes: number;
  verified: boolean;
  tables: number;
  pruned: number;
}

/**
 * Takes a consistent snapshot (VACUUM INTO), encrypts it with a key derived from UEOP_SECRET_KEY,
 * then proves it can be restored by decrypting it and running SQLite's integrity check.
 * A successful backup job is not proof of recoverability, so verification is part of every backup.
 */
export function createBackup(db: Db, dir: string, secretKey: string, retentionDays: number): BackupResult {
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const plainPath = join(dir, `.tmp-${stamp}-${randomBytes(4).toString('hex')}.sqlite`);
  const file = join(dir, `ueop-${stamp}.sqlite.enc`);
  try {
    db.exec(`VACUUM INTO '${plainPath.replaceAll("'", "''")}'`);
    writeFileSync(file, encryptBuffer(readFileSync(plainPath), secretKey), { mode: 0o600 });
  } finally {
    rmSync(plainPath, { force: true });
  }
  const check = verifyBackup(file, secretKey);
  const pruned = pruneBackups(dir, retentionDays);
  return { file, bytes: statSync(file).size, verified: check.ok, tables: check.tables, pruned };
}

export function verifyBackup(file: string, secretKey: string): { ok: boolean; tables: number } {
  const tempPath = `${file}.verify-${randomBytes(4).toString('hex')}.sqlite`;
  try {
    writeFileSync(tempPath, decryptBuffer(readFileSync(file), secretKey), { mode: 0o600 });
    const copy = new DatabaseSync(tempPath, { readOnly: true });
    try {
      const integrity = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      const tables = (
        copy.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table'`).get() as { n: number }
      ).n;
      return { ok: integrity.integrity_check === 'ok', tables };
    } finally {
      copy.close();
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}

/** Writes a decrypted copy of a backup, ready to replace the live database file during a restore. */
export function restoreBackup(file: string, targetPath: string, secretKey: string): void {
  writeFileSync(targetPath, decryptBuffer(readFileSync(file), secretKey), { mode: 0o600 });
}

export function listBackups(dir: string): Array<{ name: string; bytes: number; modified: string }> {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.sqlite.enc'))
      .map((name) => {
        const stat = statSync(join(dir, name));
        return { name, bytes: stat.size, modified: stat.mtime.toISOString() };
      })
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

function pruneBackups(dir: string, retentionDays: number): number {
  const cutoff = Date.now() - retentionDays * 86_400_000;
  let pruned = 0;
  for (const backup of listBackups(dir).slice(3)) {
    if (Date.parse(backup.modified) < cutoff) {
      rmSync(join(dir, backup.name), { force: true });
      pruned++;
    }
  }
  return pruned;
}
