import { invoke } from '@tauri-apps/api/core';
// Node's native TypeScript test runner requires explicit .ts specifiers;
// the bundler and Svelte compiler resolve the same modules either way.
// @ts-ignore TS5097: allowImportingTsExtensions is not enabled in tsconfig.
import { formatBytesCompact } from './formatBytes.ts';
// @ts-ignore TS5097: allowImportingTsExtensions is not enabled in tsconfig.
import { isPathInsideFolder } from './pathMatch.ts';
import type { FolderSession } from './sessionState.ts';

export interface RecentFolderSummary {
  path: string;
  exists: boolean;
  has_stats: boolean;
  frame_count: number;
  file_count: number;
  total_bytes: number;
  pair_count: number;
  heic_count: number;
  subfolder_count?: number;
  free_space_bytes: number | null;
  free_space_label: string | null;
}

export interface SessionCountSummary {
  picks: number;
  rejects: number;
  unflagged: number;
  culledPercent: number | null;
}

function toCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/** Cached stats and existence for the Home recent folders. Returns `[]` when
 * the IPC call is unavailable or fails so Home still renders recent rows. */
export async function fetchRecentFolderSummaries(
  paths: string[],
): Promise<RecentFolderSummary[]> {
  if (!Array.isArray(paths) || paths.length === 0) return [];
  try {
    const rows = await invoke<RecentFolderSummary[]>(
      'get_recent_folder_summaries',
      { paths },
    );
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

/** Format total shoot bytes compactly (e.g. `24.0 MB`, `6.4 GB`). */
export function formatTotalBytes(bytes: number): string {
  return formatBytesCompact(bytes);
}

/**
 * @deprecated Use {@link formatTotalBytes}; kept as an alias so existing
 * callers stop rendering small totals as `0.0 GB`.
 */
export function formatTotalBytesGb(bytes: number): string {
  return formatBytesCompact(bytes);
}

/** Percentage of frames culled (picked + rejected), rounded to a whole
 * percent. Returns `null` when there are no frames to divide by. */
export function computeCulledPercent(
  picked: number,
  rejected: number,
  totalFrames: number,
): number | null {
  const total = toCount(totalFrames);
  if (total <= 0) return null;
  const culled = Math.min(total, toCount(picked) + toCount(rejected));
  return Math.min(100, Math.max(0, Math.round((culled / total) * 100)));
}

/** Counts for a saved folder session: picks, rejects, unflagged, and the
 * culled percentage. Missing or empty sessions yield zeros and `null`. */
export function summarizeSessionCounts(
  session:
    | Pick<FolderSession, 'pickedCount' | 'rejectedCount' | 'totalCount'>
    | null
    | undefined,
): SessionCountSummary {
  if (!session) {
    return { picks: 0, rejects: 0, unflagged: 0, culledPercent: null };
  }
  const picks = toCount(session.pickedCount);
  const rejects = toCount(session.rejectedCount);
  const total = toCount(session.totalCount);
  const unflagged = Math.max(0, total - picks - rejects);
  return {
    picks,
    rejects,
    unflagged,
    culledPercent: computeCulledPercent(picks, rejects, total),
  };
}

/** Counts for one subfolder derived purely from the in-memory cull flags. */
export function summarizeSubfolderProgress(
  folderPath: string,
  frameCount: number,
  flags: ReadonlyMap<string, string>,
): SessionCountSummary {
  const total = toCount(frameCount);
  let picks = 0;
  let rejects = 0;
  if (folderPath.trim()) {
    for (const [photoPath, flag] of flags) {
      if (!isPathInsideFolder(photoPath, folderPath)) continue;
      if (flag === 'picked') picks += 1;
      else if (flag === 'rejected') rejects += 1;
    }
  }
  const unflagged = Math.max(0, total - picks - rejects);
  return {
    picks,
    rejects,
    unflagged,
    culledPercent: computeCulledPercent(picks, rejects, total),
  };
}
