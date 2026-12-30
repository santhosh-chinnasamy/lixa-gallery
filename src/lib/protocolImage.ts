/**
 * One media-URL contract for every build.
 *
 * When the unified Rust loopback media server is available, dev and release
 * use the exact same transport — `http://127.0.0.1:<port>/m/<token>/…` — with
 * the server validating every path against the opened roots. Legacy
 * transports remain only as a fallback while the base URL is null:
 *
 * | build   | originals                      | thumbs / previews              |
 * |---------|--------------------------------|--------------------------------|
 * | release | Tauri `asset://` (streamed)    | `lixa-thumbnail://` protocol   |
 * | dev     | `/__lixa_asset__?p=` (Vite)    | `/__lixa_thumb__?p=` (Vite)    |
 *
 * All transports answer 200/206/304/404 with ETag + single-range support.
 * No base64 bridge and no blob cache: `<img src>` streams directly.
 */

import { convertFileSrc } from '@tauri-apps/api/core';

const LOOPBACK_BASE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/m\/[0-9a-f]{32,}$/i;

let mediaServerBaseUrl: string | null = null;
let mediaServerInitPromise: Promise<string | null> | null = null;

export function getMediaServerBaseUrl(): string | null {
  return mediaServerBaseUrl;
}

export function hasMediaServer(): boolean {
  return mediaServerBaseUrl !== null;
}

/**
 * Set (or clear, with `null`) the loopback media server base URL.
 *
 * Only `http://127.0.0.1:<port>/m/<token>` values are accepted; anything else
 * is rejected and the current value is left unchanged, so arbitrary hosts can
 * never be injected into media URLs.
 */
export function setMediaServerBaseUrl(url: string | null): void {
  if (url === null) {
    mediaServerBaseUrl = null;
    mediaServerInitPromise = null;
    return;
  }
  const candidate = url.replace(/\/+$/, '');
  if (!LOOPBACK_BASE_URL_RE.test(candidate)) return;
  mediaServerBaseUrl = candidate;
}

/**
 * Fetch the loopback media server base URL from the backend exactly once per
 * session (idempotent). On any failure — IPC error or a non-loopback URL —
 * log a generic warning (never the base URL or token) and resolve to `null`
 * so callers fall back to the legacy transport. The failed promise is kept
 * for the session; `setMediaServerBaseUrl(null)` resets it for a retry.
 */
export function initMediaServer(): Promise<string | null> {
  if (mediaServerBaseUrl !== null) {
    return Promise.resolve(mediaServerBaseUrl);
  }
  if (mediaServerInitPromise !== null) {
    return mediaServerInitPromise;
  }
  mediaServerInitPromise = (async (): Promise<string | null> => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const info = await invoke<{ base_url: string; port: number }>(
        'get_media_server_info',
      );
      const candidate = info?.base_url?.replace(/\/+$/, '');
      if (!candidate || !LOOPBACK_BASE_URL_RE.test(candidate)) {
        console.warn(
          'Loopback media server unavailable; using legacy media transport',
        );
        return null;
      }
      mediaServerBaseUrl = candidate;
      return candidate;
    } catch {
      console.warn(
        'Loopback media server unavailable; using legacy media transport',
      );
      return null;
    }
  })();
  return mediaServerInitPromise;
}

/** True when the page is served by the Vite dev server over http(s). */
export function pageIsHttpOrigin(): boolean {
  if (typeof location === 'undefined') return false;
  return location.protocol === 'http:' || location.protocol === 'https:';
}

/** Normalise a custom-scheme URL for the current origin. */
export function webviewProtocolUrl(url: string): string {
  if (!pageIsHttpOrigin()) return url;
  return url
    .replace(
      /^lixa-thumbnail:\/\/localhost\//i,
      'http://lixa-thumbnail.localhost/',
    )
    .replace(/^asset:\/\/localhost\//i, 'http://asset.localhost/');
}

export type MediaKind = 'thumb' | 'preview' | 'original';

export type MediaRequest = {
  kind: MediaKind;
  /** Absolute filesystem path of the original (or of the cached WebP). */
  path: string;
  mtime?: number;
  size?: number;
};

function versionOf(request: MediaRequest): string | null {
  if (request.mtime === undefined || request.size === undefined) return null;
  return `${request.mtime}_${request.size}`;
}

/**
 * Resolve a media request to a plain URL for `<img src>`.
 *
 * With a loopback media server: its `asset` / `thumb` / `preview` routes,
 * with the original filesystem path as `p`. Legacy fallback (Phase 2): Dev
 * uses same-origin Vite endpoints, release uses Tauri asset/protocol URLs.
 * The caller no longer needs a revoke handle: the browser owns the response.
 */
export function mediaUrl(request: MediaRequest): string {
  const { kind, path } = request;
  const encoded = encodeURIComponent(path);
  const version = versionOf(request);

  if (mediaServerBaseUrl !== null) {
    const route = kind === 'original' ? 'asset' : kind;
    const params = new URLSearchParams({ p: path });
    if (version && kind !== 'original') params.set('v', version);
    return `${mediaServerBaseUrl}/${route}?${params.toString()}`;
  }

  if (pageIsHttpOrigin()) {
    const endpoint =
      kind === 'original' ? '/__lixa_asset__' : '/__lixa_thumb__';
    const params = new URLSearchParams({ p: path });
    if (version) params.set('v', version);
    if (kind === 'preview') params.set('kind', 'preview');
    return `${endpoint}?${params.toString()}`;
  }

  if (kind === 'original') {
    return convertFileSrc(path);
  }
  const suffix = kind === 'preview' ? '&kind=preview' : '';
  const versionPart = version ? `&v=${version}` : '';
  return `lixa-thumbnail://localhost/thumb?path=${encoded}${versionPart}${suffix}`;
}

/**
 * Resolve a media URL to a plain `<img src>`.
 *
 * With a loopback media server, URLs on it pass through untouched (its
 * `/preview` route generates previews on demand) and legacy
 * `lixa-thumbnail://` / `asset://` URLs are remapped onto it — no
 * `ensure_preview_path` IPC either way.
 *
 * Legacy fallback: dev preview requests need the cached preview path because
 * the Vite middleware does not own the scheduler; one small IPC resolves it,
 * then the bytes still stream over HTTP. Thumbs and originals need no IPC.
 */
export async function webviewSafeImageSrc(url: string): Promise<{
  src: string;
  revoke: () => void;
}> {
  if (hasMediaServer()) {
    const baseUrl = mediaServerBaseUrl;
    if (baseUrl !== null && url.startsWith(`${baseUrl}/`)) {
      return { src: url, revoke: () => {} };
    }
    return { src: mapLegacyUrl(url), revoke: () => {} };
  }

  const thumb = parseThumbUrl(url);
  if (thumb?.preview && pageIsHttpOrigin()) {
    const cached = await ensurePreviewPath(thumb.path);
    return {
      src: mediaUrl({ kind: 'thumb', path: cached }),
      revoke: () => {},
    };
  }
  const mapped = mapLegacyUrl(url);
  return { src: mapped, revoke: () => {} };
}

async function ensurePreviewPath(path: string): Promise<string> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<string>('ensure_preview_path', { path });
}

function mapLegacyUrl(url: string): string {
  const thumb = parseThumbUrl(url);
  if (thumb) {
    return mediaUrl({
      kind: thumb.preview ? 'preview' : 'thumb',
      path: thumb.path,
      mtime: thumb.mtime,
      size: thumb.size,
    });
  }
  const asset = parseAssetUrl(url);
  if (asset) {
    return mediaUrl({ kind: 'original', path: asset });
  }
  return webviewProtocolUrl(url);
}

function parseThumbUrl(
  url: string,
): { path: string; preview: boolean; mtime?: number; size?: number } | null {
  try {
    const parsed = new URL(url);
    if (!/lixa-thumbnail/i.test(parsed.protocol + parsed.hostname)) return null;
    const path = parsed.searchParams.get('path');
    if (!path) return null;
    const version = parsed.searchParams.get('v')?.split('_') ?? [];
    const mtime = Number(version[0]);
    const size = Number(version[1]);
    return {
      path,
      preview: parsed.searchParams.get('kind') === 'preview',
      mtime: Number.isFinite(mtime) && mtime > 0 ? mtime : undefined,
      size: Number.isFinite(size) && size > 0 ? size : undefined,
    };
  } catch {
    return null;
  }
}

function parseAssetUrl(url: string): string | null {
  if (!/^(asset:)|(^https?:\/\/asset\.localhost)/i.test(url)) return null;
  try {
    const parsed = new URL(
      url.replace(/^asset:\/\/localhost\//i, 'http://asset.localhost/'),
    );
    const raw = parsed.pathname.replace(/^\//, '');
    return raw ? decodeURIComponent(raw) : null;
  } catch {
    return null;
  }
}
