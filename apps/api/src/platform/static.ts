import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** Locates the built web admin (dist/web) from either the bundle or the source tree. */
export function findWebDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [process.env.UEOP_WEB_DIR, join(here, '../web'), join(process.cwd(), 'dist/web')].filter(
    (c): c is string => Boolean(c),
  );
  for (const candidate of candidates)
    if (existsSync(join(candidate, 'index.html'))) return resolve(candidate);
  return null;
}

/**
 * Serves the single-page web admin. Hashed assets are cached for a year; index.html is never cached,
 * so a deploy is picked up on the next page load.
 */
export function serveStatic(
  webDir: string | null,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  headers: Record<string, string>,
): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', ...headers });
    res.end();
    return;
  }
  if (!webDir) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
    res.end('UEOP web admin is not built. Run `npm run build`.');
    return;
  }
  let file = resolve(webDir, '.' + normalize(decodeSafe(path)));
  if (file !== webDir && !file.startsWith(webDir + sep)) {
    res.writeHead(400, headers);
    res.end();
    return;
  }
  let isAsset = path.startsWith('/assets/');
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (isAsset || extname(path)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
      res.end('Not found');
      return;
    }
    file = join(webDir, 'index.html');
    isAsset = false;
  }
  const stat = statSync(file);
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...headers,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}

function decodeSafe(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return '/';
  }
}
