// Hostinger entry file. Hostinger runs `npm install` and `npm run build`, then starts this file through
// LiteSpeed's lsnode.js, which loads it with require(). Node can require() an ES module only when it has no
// top-level await, so this file must stay synchronous and start the server with a non-awaited import().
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
import(bundle.href).catch((error) => {
  console.error('UEOP failed to start', error);
  process.exit(1);
});
