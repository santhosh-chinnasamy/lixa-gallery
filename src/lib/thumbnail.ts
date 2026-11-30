import type { PhotoMetadata } from '../types/photo';
import { mediaUrl } from './protocolImage';

/**
 * Grid thumbnail URL.
 *
 * The filesystem path is a query parameter: WebKit decodes `%2F` in the URI
 * path segment and drops the leading slash, which then 404s.
 *
 * Dev (`http://localhost:1420`) uses `/__lixa_thumb__`, release uses
 * `lixa-thumbnail://` — same contract, different transport.
 */
export function thumbnailUrl(
  photo: Pick<PhotoMetadata, 'path' | 'metadata'>,
): string {
  return mediaUrl({
    kind: 'thumb',
    path: photo.path,
    mtime: photo.metadata.modified,
    size: photo.metadata.size,
  });
}

/**
 * Decoded viewer preview for a format the webview cannot paint, such as TIFF
 * on Windows and Linux, or the fast path before the full original arrives.
 *
 * Release generates the WebP inside the protocol handler. Dev resolves the
 * cached preview path first (`ensure_preview_path`) and then streams it from
 * the thumb endpoint; see `webviewSafeImageSrc`.
 */
export function previewUrl(
  photo: Pick<PhotoMetadata, 'path' | 'metadata'>,
): string {
  return mediaUrl({
    kind: 'preview',
    path: photo.path,
    mtime: photo.metadata.modified,
    size: photo.metadata.size,
  });
}
