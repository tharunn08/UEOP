import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../../apps/api/src/platform/config.ts';
import { applySecretKeyFile } from '../../apps/api/src/platform/secret-key.ts';
import { imageInfo } from '../../apps/api/src/platform/media.ts';
import { csvCell, parseAttributeText } from '../../apps/api/src/modules/catalog/product-routes.ts';
import { formatProductCode, normalizeName } from '../../apps/api/src/modules/catalog/products.ts';
import {
  hashPassword,
  SecretBox,
  signPayload,
  verifyPassword,
  verifySignature,
} from '../../apps/api/src/platform/crypto.ts';
import { Db } from '../../apps/api/src/platform/db.ts';
import { createLogger, redact } from '../../apps/api/src/platform/logger.ts';
import { loadMigrations, migrate } from '../../apps/api/src/platform/migrate.ts';
import { RateLimiter } from '../../apps/api/src/platform/util.ts';
import { parse, v } from '../../apps/api/src/platform/validate.ts';
import { splitCsv } from '../../apps/api/src/modules/catalog/routes.ts';

describe('validation', () => {
  it('accepts valid input and trims strings', () => {
    const schema = v.object({ name: v.string(), qty: v.int({ min: 1 }), note: v.optional(v.string()) });
    assert.deepEqual(parse(schema, { name: '  Iron Gummies ', qty: 3 }), {
      name: 'Iron Gummies',
      qty: 3,
      note: undefined,
    });
  });

  it('rejects bad input with the field name', () => {
    const schema = v.object({ qty: v.int({ min: 1 }) });
    assert.throws(() => parse(schema, { qty: 0 }), /qty must be at least 1/);
    assert.throws(() => parse(schema, { qty: 1.5 }), /qty must be a whole number/);
    assert.throws(() => parse(v.oneOf(['a', 'b'] as const), 'c'), /must be one of/);
    assert.throws(() => parse(v.email(), 'not-an-email'), /email/);
  });
});

describe('crypto', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('Correct-horse-1');
    assert.ok(hash.startsWith('scrypt$'));
    assert.equal(verifyPassword('Correct-horse-1', hash), true);
    assert.equal(verifyPassword('wrong-password-1', hash), false);
  });

  it('encrypts secrets and detects tampering', () => {
    const box = new SecretBox('k'.repeat(40), 'test');
    const sealed = box.encrypt('whsec_abc');
    assert.equal(box.decrypt(sealed), 'whsec_abc');
    const parts = sealed.split(':');
    parts[3] = Buffer.from('tampered').toString('base64url');
    assert.throws(() => box.decrypt(parts.join(':')));
    assert.throws(() => new SecretBox('x'.repeat(40), 'test').decrypt(sealed));
  });

  it('verifies webhook signatures with a timestamp window', () => {
    const body = '{"id":"evt_1"}';
    const now = Math.floor(Date.now() / 1000);
    assert.deepEqual(verifySignature('secret', body, signPayload('secret', body, now), now), {
      ok: true,
      timestamp: now,
    });
    assert.equal(verifySignature('other', body, signPayload('secret', body, now), now).ok, false);
    assert.equal(verifySignature('secret', body + ' ', signPayload('secret', body, now), now).ok, false);
    const stale = verifySignature('secret', body, signPayload('secret', body, now - 600), now);
    assert.deepEqual(stale, { ok: false, reason: 'timestamp outside tolerance' });
    assert.equal(verifySignature('secret', body, undefined, now).ok, false);
  });
});

describe('config', () => {
  it('requires a secret key in production and keeps the process alive in setup mode', () => {
    const config = loadConfig({ NODE_ENV: 'production', HOME: '/home/u' });
    assert.deepEqual(config.setupProblems, ['UEOP_SECRET_KEY is not set']);
    assert.equal(config.dataDir, '/home/u/ueop-data');
    assert.equal(config.trustProxy, true);
  });

  it('rejects invalid values at startup', () => {
    assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
    assert.throws(() => loadConfig({ UEOP_SECRET_KEY: 'short' }), /UEOP_SECRET_KEY/);
  });

  it('keeps running with a clear setup problem when the bootstrap password is too short', () => {
    const config = loadConfig({
      UEOP_BOOTSTRAP_ADMIN_EMAIL: 'a@b.c',
      UEOP_BOOTSTRAP_ADMIN_PASSWORD: 'short',
    });
    assert.equal(config.bootstrapAdmin, null);
    assert.deepEqual(config.setupProblems, [
      'UEOP_BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters (letters and numbers)',
    ]);
  });
});

describe('secret key file', () => {
  const quiet = () => {
    const lines: string[] = [];
    return { lines, log: createLogger('debug', {}, (line) => lines.push(line)) };
  };

  it('creates an owner-only key on first start, reuses it after, and never logs it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ueop-key-'));
    try {
      const first = loadConfig({ NODE_ENV: 'production', UEOP_DATA_DIR: join(dir, 'data') });
      const { lines, log } = quiet();
      applySecretKeyFile(first, log, {});
      const file = join(dir, 'data', 'secret.key');
      assert.equal(first.secretKeySource, 'file');
      assert.deepEqual(first.setupProblems, []);
      assert.ok(first.secretKey && first.secretKey.length >= 60);
      assert.equal(readFileSync(file, 'utf8').trim(), first.secretKey);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.ok(lines.some((line) => line.includes('generated a new secret key')));
      assert.ok(lines.every((line) => !line.includes(first.secretKey!)));

      const second = loadConfig({ NODE_ENV: 'production', UEOP_DATA_DIR: join(dir, 'data') });
      applySecretKeyFile(second, quiet().log, {});
      assert.equal(second.secretKey, first.secretKey);

      chmodSync(file, 0o644);
      const third = loadConfig({ NODE_ENV: 'production', UEOP_DATA_DIR: join(dir, 'data') });
      applySecretKeyFile(third, quiet().log, {});
      assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers UEOP_SECRET_KEY and leaves development alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ueop-key-'));
    try {
      const key = 'k'.repeat(40);
      const fromEnv = loadConfig({ NODE_ENV: 'production', UEOP_DATA_DIR: dir, UEOP_SECRET_KEY: key });
      applySecretKeyFile(fromEnv, quiet().log, {});
      assert.equal(fromEnv.secretKey, key);
      assert.equal(fromEnv.secretKeySource, 'environment');
      const dev = loadConfig({ NODE_ENV: 'development', UEOP_DATA_DIR: dir });
      applySecretKeyFile(dev, quiet().log, {});
      assert.equal(dev.secretKeySource, 'development');
      assert.throws(() => statSync(join(dir, 'secret.key')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays in setup mode with a clear reason when the key file is unusable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ueop-key-'));
    try {
      writeFileSync(join(dir, 'secret.key'), 'too-short\n', { mode: 0o600 });
      const config = loadConfig({ NODE_ENV: 'production', UEOP_DATA_DIR: dir });
      applySecretKeyFile(config, quiet().log, {});
      assert.equal(config.secretKey, null);
      assert.match(
        config.setupProblems[0]!,
        /UEOP_SECRET_KEY is not set and .*secret\.key could not be used/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('product master helpers', () => {
  it('identifies images by their bytes and reads their size', () => {
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    assert.deepEqual(imageInfo(png), { contentType: 'image/png', extension: 'png', width: 640, height: 480 });

    // JPEG: start marker, an APP0 segment, then a baseline frame header (SOF0): height 300, width 500.
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0xf4,
      0x03, 0x01, 0x22, 0x00,
    ]);
    assert.deepEqual(imageInfo(jpeg), {
      contentType: 'image/jpeg',
      extension: 'jpg',
      width: 500,
      height: 300,
    });

    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBPVP8X', 8, 'latin1');
    webp.writeUIntLE(1199, 24, 3);
    webp.writeUIntLE(799, 27, 3);
    assert.deepEqual(imageInfo(webp), {
      contentType: 'image/webp',
      extension: 'webp',
      width: 1200,
      height: 800,
    });

    assert.throws(
      () => imageInfo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
      /PNG, JPEG or WebP/,
    );
    assert.throws(() => imageInfo(Buffer.from('GIF89a................')), /PNG, JPEG or WebP/);
  });

  it('formats codes, normalizes names and handles CSV cells safely', () => {
    assert.equal(formatProductCode(1), 'UEOP-P001');
    assert.equal(formatProductCode(1234), 'UEOP-P1234');
    assert.equal(normalizeName('  Iron + Folic   Gummies! '), normalizeName('iron folic gummies'));
    assert.notEqual(normalizeName('Iron Gummies'), normalizeName('Iron Gummies 2'));
    assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
    assert.equal(csvCell('-5'), "'-5");
    assert.equal(csvCell('a, "b"'), '"a, ""b"""');
    assert.equal(csvCell(null), '');
    assert.deepEqual(parseAttributeText('Flavour=Lychee; Pack = 60 gummies'), {
      Flavour: 'Lychee',
      Pack: '60 gummies',
    });
    assert.throws(() => parseAttributeText('Lychee'), /Name=Value/);
  });
});

describe('logging', () => {
  it('never writes secrets', () => {
    const lines: string[] = [];
    createLogger('info', {}, (line) => lines.push(line)).info('login', {
      email: 'a@b.c',
      password: 'p',
      nested: { apiKey: 'k', token: 't' },
    });
    const entry = JSON.parse(lines[0]!);
    assert.equal(entry.password, '[redacted]');
    assert.equal(entry.nested.apiKey, '[redacted]');
    assert.equal(entry.nested.token, '[redacted]');
    assert.equal(entry.email, 'a@b.c');
    assert.deepEqual(redact({ authorization: 'Bearer x' }), { authorization: '[redacted]' });
  });
});

describe('migrations', () => {
  it('apply cleanly and refuse edited migrations', () => {
    const db = new Db(':memory:');
    const migrations = loadMigrations();
    assert.equal(migrate(db, undefined, migrations).length, migrations.length);
    assert.equal(migrate(db, undefined, migrations).length, 0);
    const edited = migrations.map((m, i) => (i === 0 ? { ...m, checksum: 'different' } : m));
    assert.throws(() => migrate(db, undefined, edited), /was changed after it was applied/);
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
    db.close();
  });

  it('roll back a failed transaction completely', () => {
    const db = new Db(':memory:');
    db.exec('CREATE TABLE t (x INTEGER CHECK (x >= 0))');
    assert.throws(() =>
      db.tx(() => {
        db.run('INSERT INTO t VALUES (1)');
        db.run('INSERT INTO t VALUES (-1)');
      }),
    );
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM t')!.n, 0);
    db.close();
  });
});

describe('helpers', () => {
  it('rate limiter blocks after the limit and resets after the window', () => {
    const limiter = new RateLimiter(2, 1000);
    assert.equal(limiter.take('k', 0), true);
    assert.equal(limiter.take('k', 1), true);
    assert.equal(limiter.take('k', 2), false);
    assert.equal(limiter.take('k', 1001), true);
  });

  it('splits CSV lines with quotes', () => {
    assert.deepEqual(splitCsv('A-1,"Gummies, Iron",30'), ['A-1', 'Gummies, Iron', '30']);
    assert.deepEqual(splitCsv('"say ""hi""",x'), ['say "hi"', 'x']);
  });
});
