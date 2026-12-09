// Builds the production artifact into dist/:
//   dist/api/main.mjs      API server bundle (Node 22, zero runtime dependencies)
//   dist/api/worker.mjs    stand-alone worker bundle (Docker)
//   dist/migrations/       SQL migrations shipped next to the bundle
//   dist/web/              web admin (hashed assets, cached forever; index.html never cached)
//   dist/build-info.json   version + commit, reported by /api/health/ready
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return 'unknown';
  }
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'web/assets'), { recursive: true });

await esbuild.build({
  entryPoints: {
    main: join(root, 'apps/api/src/main.ts'),
    worker: join(root, 'apps/api/src/worker-main.ts'),
  },
  outdir: join(dist, 'api'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  legalComments: 'none',
  logLevel: 'warning',
});

const web = await esbuild.build({
  entryPoints: { app: join(root, 'apps/web-admin/src/main.tsx') },
  outdir: join(dist, 'web/assets'),
  entryNames: '[name]-[hash]',
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2020', 'chrome100', 'safari15', 'firefox100'],
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  external: ['/fonts/*'],
  metafile: true,
  sourcemap: true,
  legalComments: 'linked',
  logLevel: 'warning',
});

const outputs = Object.keys(web.metafile.outputs).map((file) => basename(file));
const js = outputs.find((f) => f.startsWith('app-') && f.endsWith('.js'));
const css = outputs.find((f) => f.startsWith('app-') && f.endsWith('.css'));
if (!js || !css) throw new Error(`Web build is missing outputs: ${outputs.join(', ')}`);
const html = readFileSync(join(root, 'apps/web-admin/index.html'), 'utf8')
  .replace('%JS%', js)
  .replace('%CSS%', css);
writeFileSync(join(dist, 'web/index.html'), html);
cpSync(join(root, 'apps/web-admin/public'), join(dist, 'web'), { recursive: true });
cpSync(join(root, 'database/migrations'), join(dist, 'migrations'), { recursive: true });

const info = {
  name: pkg.name,
  version: pkg.version,
  commit: commit(),
  builtAt: new Date().toISOString(),
  node: process.version,
};
writeFileSync(join(dist, 'build-info.json'), JSON.stringify(info, null, 2));
console.log(`Built UEOP ${info.version} (${info.commit.slice(0, 12)}): api, worker, web (${js}, ${css})`);
