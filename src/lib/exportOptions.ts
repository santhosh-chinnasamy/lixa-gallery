import { invoke } from '@tauri-apps/api/core';
import type {
  ExportFileType,
  ExportPreset,
  ExportReport,
} from '../types/photo';

/** Structured export request passed from the export modal to the picks page. */
export interface ExportRequestOptions {
  mode: 'copy' | 'move';
  paths: string[];
  preset: ExportPreset;
  fileType: ExportFileType;
  clearFlagAfterMove: boolean;
}

/** Options accepted by `exportFavorites` (new structured form). */
export interface ExportFavoritesOptions {
  preset?: ExportPreset;
  fileType?: ExportFileType;
  clearFlagAfterMove?: boolean;
  rootPath?: string | null;
}

/** Resolved export options with defaults applied. */
export interface ResolvedExportOptions {
  preset: ExportPreset;
  fileType: ExportFileType;
  clearFlagAfterMove: boolean;
  rootPath: string | null;
}

/** Shape returned by the `get_disk_free_space` IPC command. */
export interface DiskSpaceInfo {
  available_bytes: number;
  total_bytes: number;
  queried_path: string;
  available_gb_label: string;
}

export interface ExportFavoritesResult {
  destination: string;
  report: ExportReport;
  freeSpaceBytes?: number;
  freeSpaceLabel?: string;
}

export type ExportFileKind = 'raw' | 'jpeg' | 'heic' | 'other';

export interface ExportFileKindCount {
  kind: ExportFileKind;
  count: number;
}

export interface ExportFolderCount {
  folder: string;
  count: number;
}

export const DEFAULT_EXPORT_PRESET: ExportPreset = 'keep_folder_structure';
export const DEFAULT_EXPORT_FILE_TYPE: ExportFileType = 'raw_and_jpeg';

/**
 * Resolve legacy (`boolean`) or structured export options to the values
 * sent to the backend. A legacy boolean keeps its old meaning
 * (`true` = keep folder structure, `false` = flat folder); structured
 * callers that omit `preset` default to keeping folder structure.
 */
export function resolveExportOptions(
  input: boolean | ExportFavoritesOptions | undefined,
): ResolvedExportOptions {
  if (typeof input === 'boolean') {
    return {
      preset: input ? 'keep_folder_structure' : 'flat_folder',
      fileType: DEFAULT_EXPORT_FILE_TYPE,
      clearFlagAfterMove: false,
      rootPath: null,
    };
  }
  const options = input ?? {};
  const rootPath = options.rootPath?.trim() ? options.rootPath : null;
  return {
    preset: options.preset ?? DEFAULT_EXPORT_PRESET,
    fileType: options.fileType ?? DEFAULT_EXPORT_FILE_TYPE,
    clearFlagAfterMove: options.clearFlagAfterMove ?? false,
    rootPath,
  };
}

export function presetPreservesFolderStructure(preset: ExportPreset): boolean {
  return preset === 'keep_folder_structure';
}

/**
 * Format bytes as decimal GB (1 GB = 1e9 bytes), mirroring the backend
 * `format_decimal_gb`: round to the nearest tenth first, then show one
 * decimal place below 100 GB and whole GB at or above 100 GB.
 */
export function formatDecimalGb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0.0 GB';
  }
  const tenths = Math.floor((bytes + 50_000_000) / 100_000_000);
  if (tenths < 1000) {
    return `${Math.floor(tenths / 10)}.${tenths % 10} GB`;
  }
  const wholeGb = Math.floor((bytes + 500_000_000) / 1_000_000_000);
  return `${wholeGb} GB`;
}

/**
 * Pick the path whose volume's free space to probe before exporting: an
 * explicit custom path first, then the current folder, then the first
 * folder group. Blank values fall through; `null` when nothing can be probed.
 */
export function pickFreeSpaceProbePath(
  currentFolderPath: string | null | undefined,
  folderGroups: readonly { folder_path: string }[],
  customPath?: string | null,
): string | null {
  const custom = customPath?.trim();
  if (custom) return custom;
  const current = currentFolderPath?.trim();
  if (current) return current;
  const first = folderGroups?.[0]?.folder_path?.trim();
  return first ? first : null;
}

/**
 * Display label for a disk-space result: the backend GB label when present,
 * otherwise the decimal-GB formatting of `available_bytes`. Missing info or
 * an invalid/negative byte count yields `null` so callers omit the readout.
 */
export function normalizeDiskSpaceLabel(
  info: DiskSpaceInfo | null | undefined,
): string | null {
  if (
    !info ||
    !Number.isFinite(info.available_bytes) ||
    info.available_bytes < 0
  ) {
    return null;
  }
  const label =
    typeof info.available_gb_label === 'string'
      ? info.available_gb_label.trim()
      : '';
  if (label) return label;
  return formatDecimalGb(info.available_bytes);
}

/**
 * Probe the free space on the volume containing `path`. Best effort only:
 * resolves to `null` on any IPC error so a failed lookup never blocks or
 * breaks exporting.
 */
export async function fetchDiskFreeSpace(
  path: string,
): Promise<DiskSpaceInfo | null> {
  try {
    return await invoke<DiskSpaceInfo>('get_disk_free_space', { path });
  } catch {
    return null;
  }
}

/** Non-zero per-kind counts from a report, in raw/jpeg/heic/other order. */
export function fileKindBreakdown(
  report: ExportReport | null | undefined,
): ExportFileKindCount[] {
  if (!report) return [];
  const entries: ExportFileKindCount[] = [
    { kind: 'raw', count: report.raw_count ?? 0 },
    { kind: 'jpeg', count: report.jpeg_count ?? 0 },
    { kind: 'heic', count: report.heic_count ?? 0 },
    { kind: 'other', count: report.other_count ?? 0 },
  ];
  return entries.filter((entry) => entry.count > 0);
}

/**
 * Per-folder counts from a report. The destination-root key (`.`) sorts
 * first; the rest sort alphabetically by folder label.
 */
export function byFolderEntries(
  report: ExportReport | null | undefined,
): ExportFolderCount[] {
  if (!report?.by_folder) return [];
  return Object.entries(report.by_folder)
    .filter(([, count]) => count > 0)
    .map(([folder, count]) => ({ folder, count }))
    .sort((a, b) => {
      if (a.folder === b.folder) return 0;
      if (a.folder === '.') return -1;
      if (b.folder === '.') return 1;
      return a.folder < b.folder ? -1 : 1;
    });
}
