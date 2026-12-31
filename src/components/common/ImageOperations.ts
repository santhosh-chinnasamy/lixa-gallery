import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { errorText, folderOpenError } from '$lib/errorText';
import { reportError } from '$lib/logger';
import {
  photos,
  isLoading,
  currentFolder,
  folderGeneration,
  recentFolders,
  loadFolderTree,
  loadingMode,
  restoreSessionForFolder,
} from '../../stores/galleryStore';
import {
  clearSourceUnavailable,
  parseSourceUnavailableError,
  setSourceUnavailable,
  sourceStatus,
} from '../../stores/sourceStatusStore';
import { toasts } from '../../stores/toastStore';
import { get } from 'svelte/store';
import type {
  ExportFailure,
  ExportReport,
  FolderScanResult,
  PhotoMetadata,
} from '../../types/photo';
import {
  formatDecimalGb,
  resolveExportOptions,
  type DiskSpaceInfo,
  type ExportFavoritesOptions,
  type ExportFavoritesResult,
} from '$lib/exportOptions';

function normalizeScanResult(raw: unknown): FolderScanResult {
  if (Array.isArray(raw)) {
    // Older backend returned a bare photo list.
    return { generation: Date.now(), photos: raw as PhotoMetadata[] };
  }
  if (
    raw &&
    typeof raw === 'object' &&
    Array.isArray((raw as FolderScanResult).photos)
  ) {
    const result = raw as FolderScanResult;
    return {
      generation: Number(result.generation) || Date.now(),
      photos: result.photos,
    };
  }
  throw new Error('scan_folder returned an unexpected payload');
}

export async function loadPath(
  folderPath: string,
  isRoot = true,
  force = false,
) {
  // Re-clicking the open folder rescans and remounts cards; ImageCards then
  // flash Loading even though WebPs are already on disk. No-op when unchanged,
  // unless the source is offline so a re-click / Home click re-probes it.
  if (!force && folderPath === get(currentFolder) && !get(sourceStatus)) {
    return;
  }

  try {
    isLoading.set(true);
    const mode = get(loadingMode);
    const raw = await invoke<unknown>('scan_folder', {
      path: folderPath,
      mode: mode,
    });
    const result = normalizeScanResult(raw);
    clearSourceUnavailable();
    folderGeneration.set(result.generation);
    photos.set(result.photos);
    currentFolder.set(folderPath);
    restoreSessionForFolder(folderPath);
    toasts.dismissAll();
    if (isRoot) {
      recentFolders.add(folderPath);
      await loadFolderTree(folderPath);
      invoke('save_workspace', { path: folderPath }).catch((e) =>
        reportError(
          `Failed to record workspace for ${folderPath}. ${errorText(e)}`,
        ),
      );
    }
  } catch (error) {
    const message = folderOpenError(folderPath, error);
    reportError(message);
    const unavailable = parseSourceUnavailableError(error);
    if (unavailable) {
      setSourceUnavailable(unavailable);
    } else {
      toasts.show(message, {
        label: 'Retry',
        run: () => {
          void loadPath(folderPath, isRoot);
        },
      });
    }
  } finally {
    isLoading.set(false);
  }
}

export async function loadSubfolder(path: string) {
  await loadPath(path, false);
}

export async function loadPhotos() {
  try {
    const folder = await open({
      multiple: false,
      directory: true,
    });

    if (!folder) {
      return;
    }

    await loadPath(folder);
  } catch (error) {
    const message = `Couldn't open a folder. ${errorText(error)}`;
    reportError(message);
    toasts.show(message);
    isLoading.set(false);
  }
}

export async function exportFavorites(
  mode: 'copy' | 'move' = 'copy',
  paths?: string[],
  options: boolean | ExportFavoritesOptions = {},
  isCancelled: () => boolean = () => false,
): Promise<ExportFavoritesResult | undefined> {
  try {
    if (isCancelled()) return;

    const destination = await open({
      multiple: false,
      directory: true,
    });
    if (!destination || isCancelled()) return;

    const resolved = resolveExportOptions(options);

    const report = await invoke<ExportReport>('export_favourites', {
      destination,
      mode,
      paths: paths && paths.length > 0 ? paths : null,
      preserveFolderStructure: resolved.preset === 'keep_folder_structure',
      rootPath: resolved.rootPath,
      preset: resolved.preset,
      fileType: resolved.fileType,
      clearFlagAfterMove: resolved.clearFlagAfterMove,
    });

    // Best effort only: remaining space never blocks or fails the export.
    let freeSpaceBytes: number | undefined;
    let freeSpaceLabel: string | undefined;
    try {
      const info = await invoke<DiskSpaceInfo>('get_disk_free_space', {
        path: destination,
      });
      if (
        info &&
        Number.isFinite(info.available_bytes) &&
        info.available_bytes >= 0
      ) {
        freeSpaceBytes = info.available_bytes;
        freeSpaceLabel =
          typeof info.available_gb_label === 'string' &&
          info.available_gb_label.trim()
            ? info.available_gb_label
            : formatDecimalGb(info.available_bytes);
      }
    } catch {
      // Ignore: the result modal simply omits the free-space line.
    }

    return { destination, report, freeSpaceBytes, freeSpaceLabel };
  } catch (error) {
    reportError(`Couldn't export picks. ${errorText(error)}`);
    throw error;
  }
}

export function describeExportError(error: unknown): string {
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return 'The export could not be completed.';
}

export function formatExportSuccess(
  mode: 'copy' | 'move',
  destination: string,
  report: ExportReport,
): string {
  const transferred = report.copied + report.renamed;
  const verbPast = mode === 'move' ? 'moved' : 'copied';
  const verbGerund = mode === 'move' ? 'moving' : 'copying';

  let message: string;
  if (report.cancelled) {
    message = `Cancelled after ${verbGerund} ${transferred} of ${report.total}`;
  } else if (report.failed > 0) {
    message = `Exported ${transferred} of ${report.total} to ${destination}`;
  } else {
    message = `Picks successfully ${verbPast} to ${destination}`;
  }

  const notes: string[] = [];
  if (report.renamed > 0) {
    const noun = report.renamed === 1 ? 'file was' : 'files were';
    const whose = report.renamed === 1 ? 'that name was' : 'their names were';
    notes.push(
      `${report.renamed} ${noun} renamed because ${whose} already used`,
    );
  }
  if (report.skipped > 0) {
    const noun = report.skipped === 1 ? 'file was' : 'files were';
    const pronoun = report.skipped === 1 ? 'it was' : 'they were';
    notes.push(
      `${report.skipped} ${noun} skipped because ${pronoun} already in the destination`,
    );
  }
  if (report.failures.length > 0) {
    notes.push(formatFailureNote(report.failures));
  }
  if (notes.length > 0) {
    message += `. ${notes.join('. ')}.`;
  }
  return message;
}

function formatFailureNote(failures: ExportFailure[]): string {
  const shown = failures.slice(0, 8);
  const detail = shown
    .map((failure) => `${failure.path}: ${failure.reason}`)
    .join('; ');
  const extra = failures.length - shown.length;
  const more = extra > 0 ? `; and ${extra} more` : '';
  const noun = failures.length === 1 ? 'file failed' : 'files failed';
  return `${failures.length} ${noun} (${detail}${more})`;
}
