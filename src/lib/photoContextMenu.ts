export type PlatformCapabilities = {
  os: string;
  supports_system_share: boolean;
};

export type ContextMenuSource = 'grid' | 'picks' | 'modal';

export type PhotoContextActionId =
  | 'reveal'
  | 'wallpaper'
  | 'copy-image'
  | 'copy-file'
  | 'copy-path'
  | 'copy-filename'
  | 'system-share'
  | 'export-photo';

/** i18n key for the platform-specific "reveal this file" menu label. */
export function revealLabelKey(
  os: string,
):
  | 'contextMenu.revealFinder'
  | 'contextMenu.revealExplorer'
  | 'contextMenu.revealFileManager' {
  const normalized = (os ?? '').trim().toLowerCase();
  if (normalized === 'macos') return 'contextMenu.revealFinder';
  if (normalized === 'windows') return 'contextMenu.revealExplorer';
  return 'contextMenu.revealFileManager';
}

/** Display name for a photo: `metadata.name` when present, else the final
 * path segment (splitting on both POSIX and Windows separators). */
export function photoFileName(photo: {
  path: string;
  metadata?: { name?: string };
}): string {
  const name = photo.metadata?.name?.trim();
  if (name) return name;
  const parts = (photo.path ?? '').split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** True when the backend could not read the photo's bytes. */
export function isPhotoUnreadable(photo: {
  unreadable_reason?: string | null;
}): boolean {
  return Boolean(photo.unreadable_reason?.trim());
}

/** Clamp a menu opened at `(x, y)` so a `menuWidth` × `menuHeight` menu stays
 * inside a `viewportWidth` × `viewportHeight` viewport with `margin` pixels
 * of breathing room. Tiny viewports pin the menu to the margin. */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);
  return {
    left: Math.min(Math.max(x, margin), maxLeft),
    top: Math.min(Math.max(y, margin), maxTop),
  };
}

/** Which side a submenu should open on: to the `right` of the parent menu
 * when it fully fits, otherwise flipped to the `left`. */
export function computeSubmenuSide(
  menuRight: number,
  submenuWidth: number,
  viewportWidth: number,
  margin = 8,
): 'right' | 'left' {
  return menuRight + submenuWidth + margin <= viewportWidth ? 'right' : 'left';
}

/** Clamp a submenu's viewport-space top so a submenu of `submenuHeight`
 * opening at `triggerTop` stays inside a `viewportHeight`-tall viewport
 * with `margin` pixels of breathing room. A submenu taller than the
 * viewport pins to the margin. */
export function clampSubmenuTop(
  triggerTop: number,
  submenuHeight: number,
  viewportHeight: number,
  margin = 8,
): number {
  const maxTop = Math.max(margin, viewportHeight - submenuHeight - margin);
  return Math.min(Math.max(triggerTop, margin), maxTop);
}

/** Ordered action ids for the Share submenu. `system-share` is only offered
 * when the platform reports support for it. */
export function buildShareMenuIds(
  supportsSystemShare: boolean,
): PhotoContextActionId[] {
  return [
    'copy-image',
    'copy-file',
    'copy-path',
    'copy-filename',
    ...(supportsSystemShare ? (['system-share'] as const) : []),
    'export-photo',
  ];
}

/** Best-effort OS guess from `navigator` before the backend capabilities
 * arrive. Falls back to `'linux'` when nothing recognizable is found. */
export function inferOsFromNavigator(nav?: {
  userAgent?: string;
  platform?: string;
}): string {
  const candidate =
    nav ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  if (!candidate) return 'linux';
  const haystack =
    `${candidate.platform ?? ''} ${candidate.userAgent ?? ''}`.toLowerCase();
  if (
    haystack.includes('macintosh') ||
    haystack.includes('macintel') ||
    haystack.includes('mac os') ||
    haystack.includes('macos') ||
    haystack.includes('darwin')
  ) {
    return 'macos';
  }
  if (
    haystack.includes('windows') ||
    haystack.includes('win32') ||
    haystack.includes('win64')
  ) {
    return 'windows';
  }
  return 'linux';
}
