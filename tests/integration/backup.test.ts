import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createBackup, restoreBackup, verifyBackup } from '../../apps/api/src/platform/backup.ts';
import { Db } from '../../apps/api/src/platform/db.ts';
import { receiveStock, startTestApp } from '../helpers.ts';

describe('backup and restore', () => {
  it('creates an encrypted, verified backup that restores to the same data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ueop-backup-'));
    const secret = 'backup-test-secret-key-0123456789abcdef';
    const t = await startTestApp({ UEOP_DATABASE_FILE: join(dir, 'live.sqlite'), UEOP_SECRET_KEY: secret });
    try {
      receiveStock(t, t.ids.bizA, t.ids.w1, t.ids.skuA1, 42);
      const result = createBackup(t.s.db, join(dir, 'backups'), secret, 14);
      assert.equal(result.verified, true);
      assert.ok(result.tables > 20);
      assert.ok(
        !readFileSync(result.file).includes(Buffer.from('SQLite format 3')),
        'backup must be encrypted',
      );

      const restoredPath = join(dir, 'restored.sqlite');
      restoreBackup(result.file, restoredPath, secret);
      const restored = new Db(restoredPath);
      const count = (db: Db, sql: string) => db.get<{ n: number }>(sql)!.n;
      for (const table of ['inventory_ledger', 'inventory_balances', 'users', 'audit_log']) {
        assert.equal(
          count(restored, `SELECT COUNT(*) n FROM ${table}`),
          count(t.s.db, `SELECT COUNT(*) n FROM ${table}`),
          table,
        );
      }
      assert.equal(
        restored.get<{ on_hand: number }>(
          'SELECT on_hand FROM inventory_balances WHERE sku_id = ?',
          t.ids.skuA1,
        )!.on_hand,
        42,
      );
      restored.close();

      assert.throws(() => verifyBackup(result.file, 'a-different-secret-key-0123456789abcd'));
      const tampered = readFileSync(result.file);
      tampered[tampered.length - 10] ^= 0xff;
      writeFileSync(join(dir, 'tampered.sqlite.enc'), tampered);
      assert.throws(() => verifyBackup(join(dir, 'tampered.sqlite.enc'), secret));
    } finally {
      await t.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
