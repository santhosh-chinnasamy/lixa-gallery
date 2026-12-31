import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import { errorText } from '../lib/errorText';
import { reportError } from '../lib/logger';

export type SidecarNaming = 'lightroom' | 'darktable';

export interface XmpImportReport {
  scanned: number;
  sidecars_found: number;
  updated: number;
  failed: number;
}

export interface XmpExportReport {
  scanned: number;
  written: number;
  skipped: number;
  failed: number;
}

export function parseSidecarNaming(raw: unknown): SidecarNaming {
  if (typeof raw !== 'string') return 'lightroom';
  return raw.trim().toLowerCase() === 'darktable' ? 'darktable' : 'lightroom';
}

export function parseXmpEnabled(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === 'on' || normalized === '1';
}

function reportCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function formatXmpImportSummary(report: XmpImportReport): string {
  const scanned = reportCount(report.scanned);
  const updated = reportCount(report.updated);
  const sidecarsFound = reportCount(report.sidecars_found);
  const failed = reportCount(report.failed);
  return `Scanned ${scanned} · ${updated} updated · ${sidecarsFound} sidecars found · ${failed} failed`;
}

export function formatXmpExportSummary(report: XmpExportReport): string {
  const scanned = reportCount(report.scanned);
  const written = reportCount(report.written);
  const skipped = reportCount(report.skipped);
  const failed = reportCount(report.failed);
  return `Scanned ${scanned} · ${written} written · ${skipped} skipped · ${failed} failed`;
}

const XMP_ENABLED_STORAGE_KEY = 'lixa_xmp_enabled';
const XMP_NAMING_STORAGE_KEY = 'lixa_xmp_naming';

function readStoredValue(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStoredValue(key: string, value: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable; the in-memory value still applies this session.
  }
}

function createXmpEnabledStore() {
  const initial = parseXmpEnabled(readStoredValue(XMP_ENABLED_STORAGE_KEY));
  const { subscribe, set } = writable<boolean>(initial);
  return {
    subscribe,
    set(value: boolean) {
      const enabled = parseXmpEnabled(value);
      writeStoredValue(XMP_ENABLED_STORAGE_KEY, enabled ? 'true' : 'false');
      set(enabled);
    },
  };
}

function createXmpNamingStore() {
  const initial = parseSidecarNaming(readStoredValue(XMP_NAMING_STORAGE_KEY));
  const { subscribe, set } = writable<SidecarNaming>(initial);
  return {
    subscribe,
    set(value: SidecarNaming) {
      const naming = parseSidecarNaming(value);
      writeStoredValue(XMP_NAMING_STORAGE_KEY, naming);
      set(naming);
    },
  };
}

export const xmpEnabled = createXmpEnabledStore();
export const xmpNaming = createXmpNamingStore();

/** Best-effort: a sidecar failure must never break the rating/label save. */
export async function syncPhotoXmpIfEnabled(path: string): Promise<void> {
  if (!get(xmpEnabled)) return;
  try {
    await invoke('sync_photo_xmp', { path, naming: get(xmpNaming) });
  } catch (error) {
    reportError(`Couldn't sync XMP sidecar. ${errorText(error)}`);
  }
}
