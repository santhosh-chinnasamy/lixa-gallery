// @ts-nocheck — Node builtins; Vite config is not part of the app tsc project.
import { defineConfig } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import fs from 'fs';
import path from 'path';

const host = process.env.TAURI_DEV_HOST;
const home = process.env.HOME || process.env.USERPROFILE || '';

const THUMB_PREFIX = '/__lixa_thumb__';
const ASSET_PREFIX = '/__lixa_asset__';

const MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heic',
  svg: 'image/svg+xml',
};

function mimeFor(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

/**
 * Parse one `bytes=` range. Mirrors `asset_serve::parse_range` in Rust:
 * returns null for absent/unsupported headers (full response), `false` for
 * an unsatisfiable range (416), or `[start, end]` inclusive.
 */
function parseRange(header, len) {
  if (!header) return null;
  const match = /^bytes=(.*)$/.exec(header.trim());
  if (!match || match[1].includes(',')) return null;
  const [startRaw, endRaw] = match[1].split('-');
  let start;
  let end;
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return false;
    start = Math.max(0, len - suffix);
    end = len - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? len - 1 : Number(endRaw);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  }
  if (len === 0 || start >= len || start > end) return false;
  return [start, Math.min(end, len - 1)];
}

function etagFor(stat) {
  return `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
}

/**
 * Serve one file with the same semantics as the production
 * `lixa-thumbnail` protocol handler (`src-tauri/src/asset_serve.rs`):
 * 200 / 206 / 304 / 404 / 416, ETag revalidation, single-range support.
 */
function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.statusCode = 404;
    res.end('missing');
    return;
  }
  if (!stat.isFile()) {
    res.statusCode = 404;
    res.end('missing');
    return;
  }

  const etag = etagFor(stat);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Accept-Ranges', 'bytes');

  if (req.headers['if-none-match'] === etag) {
    res.statusCode = 304;
    res.end();
    return;
  }

  const range = parseRange(req.headers.range, stat.size);
  if (range === false) {
    res.statusCode = 416;
    res.setHeader('Content-Range', `bytes */${stat.size}`);
    res.end();
    return;
  }

  res.setHeader('Content-Type', mimeFor(filePath));
  if (range) {
    const [start, end] = range;
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', String(stat.size));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

/**
 * Serve gallery bytes same-origin under Vite.
 *
 * WebKitGTK 2.54 blocks custom-scheme `<img>` loads from the Vite http
 * origin (tauri#16201). Rather than bridging bytes through invoke → base64 →
 * blob (which changes memory and latency between dev and release), dev gets
 * the same plain-URL transport with the same HTTP semantics. Images:
 * `__lixa_thumb__` for cached thumbs/previews, `__lixa_asset__` for originals.
 */
function lixaMediaPlugin(allowedRoots) {
  const roots = allowedRoots.filter(Boolean).map((root) => {
    const resolved = path.resolve(root);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  });

  function isWithin(root, candidate) {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return candidate === root || candidate.startsWith(prefix);
  }

  function allowed(filePath, extensions) {
    if (typeof filePath !== 'string' || filePath.length === 0) return false;
    if (filePath.includes('\0')) return false;
    if (filePath.split(/[\\/]+/).some((segment) => segment === '..')) {
      return false;
    }
    const resolved = path.resolve(filePath);
    if (!extensions.includes(path.extname(resolved).slice(1).toLowerCase())) {
      return false;
    }
    let realFile;
    try {
      realFile = fs.realpathSync(resolved);
    } catch {
      return false;
    }
    return roots.some((root) => isWithin(root, realFile));
  }

  return {
    name: 'lixa-media-dev',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        try {
          if (!req.url) {
            next();
            return;
          }
          const isThumb = req.url.startsWith(THUMB_PREFIX);
          const isAsset = req.url.startsWith(ASSET_PREFIX);
          if (!isThumb && !isAsset) {
            next();
            return;
          }
          const url = new URL(req.url, 'http://localhost');
          const filePath = url.searchParams.get('p') ?? '';
          const extensions = isThumb ? ['webp'] : Object.keys(MIME);
          if (!filePath || !allowed(filePath, extensions)) {
            res.statusCode = 403;
            res.end('forbidden');
            return;
          }
          serveFile(req, res, filePath);
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      });
    },
  };
}

const shareRoot = path.join(home, '.local/share');
const picturesRoot = path.join(home, 'Pictures');
// Extra library roots for `__lixa_asset__` during development.
const extraRoots = (process.env.LIXA_ASSET_ROOTS ?? '')
  .split(path.delimiter)
  .filter(Boolean);

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [
    lixaMediaPlugin([shareRoot, picturesRoot, ...extraRoots]),
    sveltekit(),
  ],

  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
    fs: {
      allow: [path.resolve('.'), shareRoot, picturesRoot, ...extraRoots],
    },
  },
  resolve: {
    alias: {
      $lib: path.resolve('./src/lib'),
    },
  },
}));
