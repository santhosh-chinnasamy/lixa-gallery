import type { PhotoMetadata } from '../types/photo';
import { gridImageUrl } from './imageSource';
import { hasMediaServer, mediaUrl, pageIsHttpOrigin } from './protocolImage';

/**
 * Grid thumb URL that stays same-origin under Vite.
 *
 * WebKitGTK 2.54 blocks `lixa-thumbnail://` / `asset://` from
 * `http://localhost:1420` (tauri#16201). Under an http origin, only emit
 * `/__lixa_thumb__` for an absolute on-disk `.webp` path — never a custom
 * protocol URL (img can sit forever without onload). Empty/missing thumbs
 * return null so ImageCard can ensure once and stay on Loading.
 *
 * Release keeps `gridImageUrl` (protocol). With the loopback media server,
 * always use `gridImageUrl(photo)`: it passes the original `photo.path` to
 * the server's `/thumb` route (validated against the opened roots), which
 * resolves/generates the cached `.webp` — never pass `thumbnail_path`.
 */
export function gridThumbUrl(
  photo: Pick<PhotoMetadata, 'path' | 'metadata' | 'thumbnail_path'>,
): string | null {
  const thumb = photo.thumbnail_path?.trim() ?? '';
  const absoluteWebp =
    thumb.length > 0 &&
    /\.webp$/i.test(thumb) &&
    (thumb.startsWith('/') || /^[A-Za-z]:[\\/]/.test(thumb));

  if (hasMediaServer()) {
    return gridImageUrl(photo);
  }
  if (pageIsHttpOrigin()) {
    if (!absoluteWebp) return null;
    return mediaUrl({ kind: 'thumb', path: thumb });
  }
  return gridImageUrl(photo);
}
