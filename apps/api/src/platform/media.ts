import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { unprocessable } from './errors.ts';

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_SIDE = 12_000;

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ImageInfo {
  contentType: ImageType;
  extension: 'png' | 'jpg' | 'webp';
  width: number | null;
  height: number | null;
}

const EXTENSIONS: Record<ImageType, ImageInfo['extension']> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * Identifies an image by its bytes, never by its file name or the type the browser claims, and reads its size.
 * Only PNG, JPEG and WebP are accepted: they are what every storefront can show, and none can carry script.
 */
export function imageInfo(data: Buffer): ImageInfo {
  if (data.length < 16) throw unprocessable('invalid_image', 'The file is too small to be an image');
  let contentType: ImageType | null = null;
  let width: number | null = null;
  let height: number | null = null;
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    contentType = 'image/png';
    if (data.length >= 24 && data.toString('latin1', 12, 16) === 'IHDR') {
      width = data.readUInt32BE(16);
      height = data.readUInt32BE(20);
    }
  } else if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    contentType = 'image/jpeg';
    ({ width, height } = jpegSize(data));
  } else if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
    contentType = 'image/webp';
    ({ width, height } = webpSize(data));
  }
  if (!contentType) throw unprocessable('invalid_image', 'Upload a PNG, JPEG or WebP image');
  if (
    (width !== null && (width < 1 || width > MAX_SIDE)) ||
    (height !== null && (height < 1 || height > MAX_SIDE))
  )
    throw unprocessable('invalid_image', `Images may be at most ${MAX_SIDE} pixels on each side`);
  return { contentType, extension: EXTENSIONS[contentType], width, height };
}

function jpegSize(data: Buffer): { width: number | null; height: number | null } {
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = data[offset + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = data.readUInt16BE(offset + 2);
    // Start-of-frame markers carry the size; 0xC4, 0xC8 and 0xCC are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  return { width: null, height: null };
}

function webpSize(data: Buffer): { width: number | null; height: number | null } {
  const chunk = data.toString('latin1', 12, 16);
  if (chunk === 'VP8X' && data.length >= 30) {
    return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
  }
  if (chunk === 'VP8 ' && data.length >= 30) {
    return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && data.length >= 25) {
    const bits = data.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return { width: null, height: null };
}

export interface StoredImage extends ImageInfo {
  fileName: string;
  sha256: string;
  bytes: number;
}

export function mediaDir(dataDir: string): string {
  return join(dataDir, 'media');
}

/**
 * Stores an image under its content hash. The same bytes always get the same name, and an existing file is never
 * rewritten, so a published image address keeps working for as long as the data folder exists.
 */
export function storeImage(dataDir: string, data: Buffer): StoredImage {
  if (data.length > MAX_IMAGE_BYTES)
    throw unprocessable('image_too_large', `Images may be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  const info = imageInfo(data);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const fileName = `${sha256}.${info.extension}`;
  const dir = mediaDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, fileName);
  if (!existsSync(target)) {
    const temp = join(dir, `.${fileName}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(temp, data, { mode: 0o644 });
    renameSync(temp, target);
  }
  return { ...info, fileName, sha256, bytes: data.length };
}

export function mediaUrl(fileName: string): string {
  return `/media/${fileName}`;
}

const MEDIA_NAME = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

/** Serves /media/<hash>.<ext>. Names are content hashes, so responses can be cached for a year. */
export function serveMedia(
  dataDir: string,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  headers: Record<string, string>,
): void {
  const name = path.slice('/media/'.length);
  const method = req.method ?? 'GET';
  const notFound = () => {
    res.writeHead(404, {
      ...headers,
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end('Not found');
  };
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { ...headers, Allow: 'GET, HEAD' });
    res.end();
    return;
  }
  if (!MEDIA_NAME.test(name)) return notFound();
  const file = join(mediaDir(dataDir), name);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return notFound();
  }
  const etag = `"${name.slice(0, 64)}"`;
  const common = {
    ...headers,
    // Storefronts on other domains may show these images directly.
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Content-Type': TYPES[name.split('.').pop()!]!,
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, common);
    res.end();
    return;
  }
  res.writeHead(200, { ...common, 'Content-Length': String(size) });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).pipe(res);
}
