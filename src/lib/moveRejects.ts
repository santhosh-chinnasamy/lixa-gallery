import { invoke } from '@tauri-apps/api/core';
import type {
  MoveRejectsEstimate,
  MoveRejectsReport,
  RejectDestination,
} from '../types/photo';

/** Default destination: the recoverable `_rejected/` subfolder. */
export const DEFAULT_REJECT_DESTINATION: RejectDestination =
  'rejected_subfolder';

// Node's native TypeScript test runner requires an explicit .ts specifier;
// the bundler and Svelte compiler resolve the same module either way.
// @ts-ignore TS5097: allowImportingTsExtensions is not enabled in tsconfig.
export { formatBytesCompact } from './formatBytes.ts';

/** Dry-run count of rejected photos/files for `folderRoot`. */
export async function estimateMoveRejects(
  folderRoot: string,
  destination: RejectDestination = DEFAULT_REJECT_DESTINATION,
): Promise<MoveRejectsEstimate> {
  return invoke<MoveRejectsEstimate>('estimate_move_rejects', {
    folderRoot,
    destination,
  });
}

/** Move every rejected photo under `folderRoot` to the destination. */
export async function executeMoveRejects(
  folderRoot: string,
  destination: RejectDestination = DEFAULT_REJECT_DESTINATION,
): Promise<MoveRejectsReport> {
  return invoke<MoveRejectsReport>('move_rejects', {
    folderRoot,
    destination,
  });
}

export interface MoveRejectsFolderCount {
  folder: string;
  count: number;
}

/**
 * Per-folder counts from a report. The destination-root key (`.`) sorts
 * first; the rest sort alphabetically by folder label.
 */
export function moveRejectsByFolderEntries(
  report: MoveRejectsReport | null | undefined,
): MoveRejectsFolderCount[] {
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

export interface MoveRejectsReportSummary {
  moved: number;
  renamed: number;
  skipped: number;
  failed: number;
  total: number;
  /** Files placed under the destination (`moved + renamed`). */
  placed: number;
  destinationPath: string;
  failureCount: number;
}

/** Flatten a report into the counts shown by the result summary. */
export function summarizeMoveRejectsReport(
  report: MoveRejectsReport | null | undefined,
): MoveRejectsReportSummary | null {
  if (!report) return null;
  return {
    moved: report.moved,
    renamed: report.renamed,
    skipped: report.skipped,
    failed: report.failed,
    total: report.total,
    placed: report.moved + report.renamed,
    destinationPath: report.destination_path,
    failureCount: report.failures?.length ?? report.failed,
  };
}
