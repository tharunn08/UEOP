// CI gate for database changes (plan section 4):
// - file names are NNNN_name.sql, numbered without gaps or duplicates
// - no destructive statement unless the file carries a reviewed marker:  -- ueop:destructive-reviewed <ticket>
// - migrations already on the base branch are never edited (pull requests only)
// - every migration applies cleanly to an empty database and passes integrity and foreign-key checks
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = 'database/migrations';
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.sql'))
  .sort();
const problems = [];
const DESTRUCTIVE =
  /\b(DROP\s+(TABLE|COLUMN|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE\s+\S+\s+(DROP|RENAME)|DELETE\s+FROM|TRUNCATE|UPDATE\s+\S+\s+SET)\b/i;

files.forEach((file, index) => {
  const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(file);
  if (!match) return problems.push(`${file}: name must look like 0001_name.sql`);
  if (Number(match[1]) !== index + 1)
    problems.push(`${file}: expected number ${String(index + 1).padStart(4, '0')}`);
  const sql = readFileSync(join(dir, file), 'utf8');
  const code = sql.replace(/--.*$/gm, '').replace(/CREATE TRIGGER[\s\S]*?END;/gi, '');
  if (DESTRUCTIVE.test(code) && !/--\s*ueop:destructive-reviewed\s+\S+/.test(sql)) {
    problems.push(
      `${file}: destructive statement without a "-- ueop:destructive-reviewed <ticket>" marker and recovery plan`,
    );
  }
});

const base = process.env.GITHUB_BASE_REF;
if (base) {
  try {
    const changed = execSync(`git diff --name-status origin/${base}...HEAD -- ${dir}`, { encoding: 'utf8' });
    for (const line of changed.split('\n').filter(Boolean)) {
      const [status, path] = line.split(/\s+/);
      if (status !== 'A')
        problems.push(
          `${path}: existing migrations must not be ${status === 'D' ? 'deleted' : 'modified'}; add a new one`,
        );
    }
  } catch (error) {
    problems.push(`could not compare with origin/${base}: ${error.message}`);
  }
}

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys = ON');
for (const file of files) {
  try {
    db.exec('BEGIN');
    db.exec(readFileSync(join(dir, file), 'utf8'));
    db.exec('COMMIT');
  } catch (error) {
    problems.push(`${file}: failed to apply: ${error.message}`);
    break;
  }
}
const integrity = db.prepare('PRAGMA integrity_check').get();
if (integrity.integrity_check !== 'ok') problems.push(`integrity check: ${integrity.integrity_check}`);
const fk = db.prepare('PRAGMA foreign_key_check').all();
if (fk.length) problems.push(`foreign key check: ${JSON.stringify(fk)}`);

if (problems.length) {
  console.error(`Migration check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`Migration check passed: ${files.length} migrations apply cleanly, none destructive or edited.`);
