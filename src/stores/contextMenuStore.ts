import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import {
  inferOsFromNavigator,
  type ContextMenuSource,
  type PlatformCapabilities,
} from '../lib/photoContextMenu';
import type { PhotoMetadata } from '../types/photo';

export type { ContextMenuSource, PlatformCapabilities };

export interface PhotoContextMenuState {
  open: boolean;
  x: number;
  y: number;
  photo: PhotoMetadata | null;
  source: ContextMenuSource | null;
  triggerEl: HTMLElement | null;
}

const closedState: PhotoContextMenuState = {
  open: false,
  x: 0,
  y: 0,
  photo: null,
  source: null,
  triggerEl: null,
};

/** The single global photo context menu. Mounted once in the root layout. */
export const photoContextMenu = writable<PhotoContextMenuState>({
  ...closedState,
});

/** Platform capabilities, seeded with a navigator-based guess so the menu is
 * safe (no system share) until the backend answers. */
export const platformCapabilities = writable<PlatformCapabilities>({
  os: inferOsFromNavigator(),
  supports_system_share: false,
});

let platformInitPromise: Promise<PlatformCapabilities> | null = null;

/** Fetch `get_platform_capabilities` exactly once. On any failure (including
 * non-Tauri browser previews) keep the safe fallback: the inferred OS and no
 * system share. */
export function initPlatformCapabilities(): Promise<PlatformCapabilities> {
  if (platformInitPromise) return platformInitPromise;
  platformInitPromise = (async (): Promise<PlatformCapabilities> => {
    try {
      const caps = await invoke<PlatformCapabilities>(
        'get_platform_capabilities',
      );
      if (caps && typeof caps === 'object') {
        const os =
          typeof caps.os === 'string' && caps.os.trim()
            ? caps.os
            : inferOsFromNavigator();
        const next: PlatformCapabilities = {
          os,
          supports_system_share: caps.supports_system_share === true,
        };
        platformCapabilities.set(next);
        return next;
      }
      throw new Error('get_platform_capabilities returned no capabilities');
    } catch {
      const fallback: PlatformCapabilities = {
        os: inferOsFromNavigator(),
        supports_system_share: false,
      };
      platformCapabilities.set(fallback);
      return fallback;
    }
  })();
  return platformInitPromise;
}

export function openPhotoContextMenu(args: {
  x: number;
  y: number;
  photo: PhotoMetadata;
  source: ContextMenuSource;
  triggerEl: HTMLElement | null;
}): void {
  photoContextMenu.set({
    open: true,
    x: args.x,
    y: args.y,
    photo: args.photo,
    source: args.source,
    triggerEl: args.triggerEl,
  });
}

export function closePhotoContextMenu(restoreFocus = false): void {
  const triggerEl = get(photoContextMenu).triggerEl;
  photoContextMenu.set({ ...closedState });
  if (restoreFocus && triggerEl?.isConnected) {
    triggerEl.focus({ preventScroll: true });
  }
}
