// Hostinger entry file. Hostinger runs `npm install` and `npm run build`, then starts this file.
// It checks the runtime and starts the bundled server in dist/api/main.mjs.
import { existsSync } from 'node:fs';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(
    `UEOP needs Node.js 22.13 or newer (built-in SQLite). This server runs ${process.version}. Choose Node 22 or 24 in hPanel.`,
  );
  process.exit(1);
}

const bundle = new URL('./dist/api/main.mjs', import.meta.url);
if (!existsSync(bundle)) {
  console.error(
    'dist/api/main.mjs is missing. Set the build command to "npm run build" in hPanel and redeploy.',
  );
  process.exit(1);
}

process.env.NODE_ENV ??= 'production';
await import(bundle.href);
