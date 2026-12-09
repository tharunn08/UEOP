// Backup and restore from the command line (see docs/runbooks/OPERATIONS.md).
//   node scripts/backup.mjs                 create an encrypted, verified backup in $UEOP_DATA_DIR/backups
//   node scripts/backup.mjs list            list backups
//   node scripts/backup.mjs verify <file>   decrypt and integrity-check a backup
//   node scripts/backup.mjs restore <file>  write a decrypted copy next to the live database (does not replace it)
import { join } from 'node:path';
import { createBackup, listBackups, restoreBackup, verifyBackup } from '../apps/api/src/platform/backup.ts';
import { loadConfig } from '../apps/api/src/platform/config.ts';
import { Db } from '../apps/api/src/platform/db.ts';
import { createLogger } from '../apps/api/src/platform/logger.ts';
import { applySecretKeyFile } from '../apps/api/src/platform/secret-key.ts';

const config = loadConfig();
applySecretKeyFile(config, createLogger('warn', { service: 'ueop-backup' }));
if (!config.secretKey) {
  console.error('No secret key: set UEOP_SECRET_KEY or run this where the data directory holds secret.key.');
  process.exit(1);
}
const dir = join(config.dataDir, 'backups');
const [command = 'create', file] = process.argv.slice(2);

if (command === 'create') {
  const db = new Db(config.databaseFile);
  const result = createBackup(db, dir, config.secretKey, config.backupRetentionDays);
  db.close();
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.verified ? 0 : 1);
} else if (command === 'list') {
  console.table(listBackups(dir));
} else if (command === 'verify' && file) {
  console.log(verifyBackup(file, config.secretKey));
} else if (command === 'restore' && file) {
  const target = `${config.databaseFile}.restored-${Date.now()}`;
  restoreBackup(file, target, config.secretKey);
  console.log(
    `Decrypted copy written to ${target}.\nStop the app, move the live database aside, rename this file to ${config.databaseFile}, start the app.`,
  );
} else {
  console.error('Usage: node scripts/backup.mjs [create | list | verify <file> | restore <file>]');
  process.exit(1);
}
