import { invoke } from '@tauri-apps/api/core';
import { derived, get, writable } from 'svelte/store';
import { errorText, favouriteToggleError } from '$lib/errorText';
import { patchByPath, rebuildPathIndex } from '$lib/photoListPatch';
import { reportError } from '$lib/logger';
import {
  createKeyedQueue,
  flagAfterAction,
  type CullAction,
  type CullFlag,
  type PhotoCullState,
} from '../lib/cull';
import {
  createCullHistory,
  type CullFlagChange,
  type CullHistoryEntry,
} from '../lib/cullHistory';
import { isPathInsideFolder } from '../lib/pathMatch';
import {
  getSession,
  readSessionMap,
  removeSession,
  upsertSession,
  writeSessionMap,
  type FolderSession,
  type FolderSessionMap,
} from '../lib/sessionState';
import {
  BURST_GAP_OPTIONS_MS,
  DEFAULT_BURST_GAP_MS,
  type BurstGapMs,
  type GroupingMode,
} from '../lib/photoGroups';
import type {
  FavouriteFolderGroup,
  PhotoHash,
  PhotoMetadata,
} from '../types/photo';
import { toasts } from './toastStore';

export interface FolderStats {
  frame_count: number;
  file_count: number;
  total_bytes: number;
  pair_count: number;
  heic_count: number;
  updated_at: number;
}

export interface FolderNode {
  name: string;
  path: string;
  children: FolderNode[];
  /** Subfolders exist. `children` is empty until that level is loaded. */
  has_children: boolean;
  stats?: FolderStats;
  relative_path?: string;
}

function createIndexedPhotoList() {
  const store = writable<PhotoMetadata[]>([]);
  const index = new Map<string, number>();
  return {
    subscribe: store.subscribe,
    set(list: PhotoMetadata[]) {
      rebuildPathIndex(list, index);
      store.set(list);
    },
    update(fn: (list: PhotoMetadata[]) => PhotoMetadata[]) {
      store.update((current) => {
        const next = fn(current);
        if (next !== current) rebuildPathIndex(next, index);
        return next;
      });
    },
    /** Patch by path. Does not copy the list; only changed slots are replaced. */
    patch(updates: PhotoMetadata[]): boolean {
      const list = get(store);
      const changed = patchByPath(list, index, updates, (existing, update) => ({
        ...existing,
        ...update,
      }));
      if (changed) store.set(list);
      return changed;
    },
  };
}

type GroupSlot = { group: number; photo: number };

function createIndexedGroupList() {
  const store = writable<FavouriteFolderGroup[]>([]);
  const index = new Map<string, GroupSlot>();

  function reindex(groups: FavouriteFolderGroup[]) {
    index.clear();
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
      const groupPhotos = groups[groupIndex].photos;
      for (let photoIndex = 0; photoIndex < groupPhotos.length; photoIndex++) {
        index.set(groupPhotos[photoIndex].path, {
          group: groupIndex,
          photo: photoIndex,
        });
      }
    }
  }

  return {
    subscribe: store.subscribe,
    set(groups: FavouriteFolderGroup[]) {
      reindex(groups);
      store.set(groups);
    },
    update(fn: (groups: FavouriteFolderGroup[]) => FavouriteFolderGroup[]) {
      store.update((current) => {
        const next = fn(current);
        if (next !== current) reindex(next);
        return next;
      });
    },
    patch(updates: PhotoMetadata[]): boolean {
      const groups = get(store);
      let changed = false;
      let rebuilt = false;
      for (const update of updates) {
        let slot = index.get(update.path);
        const current = slot
          ? groups[slot.group]?.photos[slot.photo]
          : undefined;
        if (!current || current.path !== update.path) {
          if (!rebuilt) {
            reindex(groups);
            rebuilt = true;
          }
          slot = index.get(update.path);
        }
        if (!slot) continue;
        const existing = groups[slot.group].photos[slot.photo];
        groups[slot.group].photos[slot.photo] = { ...existing, ...update };
        changed = true;
      }
      if (changed) store.set(groups);
      return changed;
    },
  };
}

export const photos = createIndexedPhotoList();
export const isLoading = writable(false);
export const currentFolder = writable<string | null>(null);
/** Photo path to reveal after a folder's saved session is restored. */
export const pendingResumePhotoPath = writable<string | null>(null);
/** Folder session from the last successful `scan_folder`. */
export const folderGeneration = writable(0);
/**
 * Bumps when thumbnail patches mutate `photos` in place. The array identity
 * stays put, so the grid reads this to skip a full re-sort.
 */
export const photosRevision = writable(0);
export const folderTree = writable<FolderNode | null>(null);

export type SortOption = 'name' | 'date' | 'size';
export type SortOrder = 'asc' | 'desc';
export type LoadingMode = 'sync' | 'lazy';

export const searchQuery = writable<string>('');
export const sortBy = writable<SortOption>('name');
export const sortOrder = writable<SortOrder>('asc');

export type CullFilter = 'all' | 'picked' | 'rejected' | 'unflagged';

function createCullFilterStore() {
  const STORAGE_KEY = 'cull_filter';
  const stored =
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY)
      : null;
  const initial: CullFilter =
    stored === 'picked' ||
    stored === 'rejected' ||
    stored === 'unflagged' ||
    stored === 'all'
      ? stored
      : 'all';
  const { subscribe, set } = writable<CullFilter>(initial);
  return {
    subscribe,
    set: (filter: CullFilter) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, filter);
      }
      set(filter);
    },
  };
}

export const cullFilter = createCullFilterStore();

function createGroupingModeStore() {
  const STORAGE_KEY = 'grouping_mode';
  const stored =
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY)
      : null;
  const initial: GroupingMode =
    stored === 'bursts' || stored === 'duplicates' || stored === 'off'
      ? stored
      : 'off';
  const { subscribe, set } = writable<GroupingMode>(initial);
  return {
    subscribe,
    set: (mode: GroupingMode) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, mode);
      }
      set(mode);
    },
  };
}

export const groupingMode = createGroupingModeStore();

function createBurstGapStore() {
  const STORAGE_KEY = 'burst_gap_ms';
  const stored =
    typeof localStorage !== 'undefined'
      ? Number(localStorage.getItem(STORAGE_KEY))
      : Number.NaN;
  const initial: BurstGapMs = (
    BURST_GAP_OPTIONS_MS as readonly number[]
  ).includes(stored)
    ? (stored as BurstGapMs)
    : DEFAULT_BURST_GAP_MS;
  const { subscribe, set } = writable<BurstGapMs>(initial);
  return {
    subscribe,
    set: (gapMs: BurstGapMs) => {
      if (!(BURST_GAP_OPTIONS_MS as readonly number[]).includes(gapMs)) return;
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, gapMs.toString());
      }
      set(gapMs);
    },
  };
}

export const burstGapMs = createBurstGapStore();

function createStacksOnlyStore() {
  const STORAGE_KEY = 'grouping_stacks_only';
  const stored =
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY)
      : null;
  const { subscribe, set } = writable<boolean>(stored === 'true');
  return {
    subscribe,
    set: (enabled: boolean) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
      }
      set(enabled);
    },
  };
}

export const stacksOnly = createStacksOnlyStore();

export interface GroupingStats {
  burstStackCount: number;
  bracketCount: number;
  duplicateStackCount: number;
  hashedCount: number;
  totalCount: number;
  isHashing: boolean;
}

function emptyGroupingStats(): GroupingStats {
  return {
    burstStackCount: 0,
    bracketCount: 0,
    duplicateStackCount: 0,
    hashedCount: 0,
    totalCount: 0,
    isHashing: false,
  };
}

export const groupingStats = writable<GroupingStats>(emptyGroupingStats());

function createExpandedGroupIdsStore() {
  const { subscribe, update, set } = writable<Set<string>>(new Set());
  return {
    subscribe,
    toggle: (id: string) =>
      update((ids) => {
        const next = new Set(ids);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    clear: () => set(new Set()),
  };
}

export const expandedGroupIds = createExpandedGroupIdsStore();

export const photoHashesLoading = writable<boolean>(false);

function createPhotoHashesStore() {
  const hashes = writable<Map<string, string>>(new Map());
  let activeRequestId = 0;
  return {
    subscribe: hashes.subscribe,
    loading: photoHashesLoading,
    async loadForFolder(folder: string, generation?: number) {
      const requestId = ++activeRequestId;
      photoHashesLoading.set(true);
      const isStale = () =>
        requestId !== activeRequestId ||
        get(currentFolder) !== folder ||
        (generation !== undefined && generation !== get(folderGeneration));
      try {
        const rows = await invoke<PhotoHash[]>('get_folder_hashes', {
          folder,
        });
        if (isStale()) return;
        const next = new Map<string, string>();
        for (const row of rows) {
          if (row?.path && typeof row.dhash === 'string') {
            next.set(row.path, row.dhash);
          }
        }
        hashes.set(next);
      } catch (error) {
        if (isStale()) return;
        const message = `Couldn't load duplicate hashes. ${errorText(error)}`;
        reportError(message);
        toasts.show(message);
      } finally {
        if (requestId === activeRequestId) {
          photoHashesLoading.set(false);
        }
      }
    },
    clear() {
      activeRequestId++;
      hashes.set(new Map());
      photoHashesLoading.set(false);
    },
  };
}

export const photoHashes = createPhotoHashesStore();

export type FolderSessionUpdate = Partial<
  Pick<
    FolderSession,
    | 'lastPhotoPath'
    | 'filter'
    | 'sortBy'
    | 'sortOrder'
    | 'pickedCount'
    | 'rejectedCount'
    | 'totalCount'
  >
>;

function createFolderSessionsStore() {
  const store = writable<FolderSessionMap>(readSessionMap());
  let pendingPath: string | null = null;
  let pendingUpdate: FolderSessionUpdate = {};
  let timer: ReturnType<typeof setTimeout> | null = null;

  function applyUpdate(
    base: FolderSession,
    folderPath: string,
    update: FolderSessionUpdate,
    updatedAt: number,
  ): FolderSession {
    return {
      folderPath,
      lastPhotoPath:
        update.lastPhotoPath !== undefined
          ? update.lastPhotoPath
          : base.lastPhotoPath,
      filter: update.filter ?? base.filter,
      sortBy: update.sortBy ?? base.sortBy,
      sortOrder: update.sortOrder ?? base.sortOrder,
      pickedCount: update.pickedCount ?? base.pickedCount,
      rejectedCount: update.rejectedCount ?? base.rejectedCount,
      totalCount: update.totalCount ?? base.totalCount,
      updatedAt,
    };
  }

  function flush() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const folderPath = pendingPath;
    const update = pendingUpdate;
    pendingPath = null;
    pendingUpdate = {};
    if (!folderPath) return;

    const map = get(store);
    const existing = getSession(map, folderPath);
    const base: FolderSession = existing ?? {
      folderPath,
      lastPhotoPath: null,
      filter: 'all',
      sortBy: 'name',
      sortOrder: 'asc',
      pickedCount: 0,
      rejectedCount: 0,
      totalCount: 0,
      updatedAt: 0,
    };
    const session = applyUpdate(base, folderPath, update, Date.now());
    const nextMap = upsertSession(map, session);
    store.set(nextMap);
    writeSessionMap(nextMap);
  }

  function saveCurrent(update: FolderSessionUpdate) {
    const folderPath = get(currentFolder);
    if (!folderPath) return;
    if (pendingPath && pendingPath !== folderPath) flush();
    pendingPath = folderPath;
    pendingUpdate = { ...pendingUpdate, ...update };
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, 250);
  }

  return {
    subscribe: store.subscribe,
    getForFolder(path: string): FolderSession | null {
      return getSession(get(store), path);
    },
    saveCurrent,
    flush,
    remove(path: string) {
      flush();
      const nextMap = removeSession(get(store), path);
      store.set(nextMap);
      writeSessionMap(nextMap);
    },
  };
}

export const folderSessions = createFolderSessionsStore();

export function restoreSessionForFolder(path: string): FolderSession | null {
  const session = folderSessions.getForFolder(path);
  if (!session) {
    pendingResumePhotoPath.set(null);
    return null;
  }
  cullFilter.set(session.filter);
  sortBy.set(session.sortBy);
  sortOrder.set(session.sortOrder);
  pendingResumePhotoPath.set(session.lastPhotoPath);
  return session;
}

function createAutoAdvanceStore() {
  const STORAGE_KEY = 'cull_auto_advance';
  const initial =
    typeof localStorage === 'undefined'
      ? true
      : localStorage.getItem(STORAGE_KEY) !== 'off';
  const { subscribe, set } = writable<boolean>(initial);
  return {
    subscribe,
    set: (enabled: boolean) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off');
      }
      set(enabled);
    },
  };
}

export const autoAdvance = createAutoAdvanceStore();

type StoredFlag = Exclude<CullFlag, 'unflagged'>;

export const canUndo = writable(false);
export const canRedo = writable(false);

function describeHistoryEntry(
  prefix: 'Undid' | 'Redid',
  entry: CullHistoryEntry,
): string {
  if (entry.label) return `${prefix} ${entry.label}`;
  if (entry.changes.length === 1) {
    const path = entry.changes[0].path;
    const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    return `${prefix} change to ${name}`;
  }
  return `${prefix} ${entry.changes.length} changes`;
}

function createCullFlagStore() {
  const flags = writable<Map<string, StoredFlag>>(new Map());
  const queue = createKeyedQueue();
  const latestSequence = new Map<string, number>();
  const history = createCullHistory();
  let nextSequence = 0;

  function current(): Map<string, StoredFlag> {
    return get(flags);
  }

  function flagOf(path: string): CullFlag {
    return current().get(path) ?? 'unflagged';
  }

  function syncHistoryState() {
    canUndo.set(history.canUndo());
    canRedo.set(history.canRedo());
  }

  function writeLocal(path: string, flag: CullFlag) {
    flags.update((map) => {
      const next = new Map(map);
      if (flag === 'unflagged') next.delete(path);
      else next.set(path, flag);
      return next;
    });
  }

  function applyBatch(changes: CullFlagChange[], direction: 'undo' | 'redo') {
    if (changes.length === 0) return;

    const updates = changes.map((change) => ({
      path: change.path,
      target: direction === 'undo' ? change.previous : change.next,
      rollback: flagOf(change.path),
    }));

    flags.update((map) => {
      const next = new Map(map);
      for (const update of updates) {
        if (update.target === 'unflagged') next.delete(update.path);
        else next.set(update.path, update.target);
      }
      return next;
    });

    const tasks = updates.map(({ path, target, rollback }) => {
      const sequence = ++nextSequence;
      latestSequence.set(path, sequence);
      return queue.enqueue(path, async () => {
        try {
          await invoke('set_cull_flag', { path, flag: target });
        } catch (error) {
          const message = favouriteToggleError(error);
          reportError(message);
          toasts.show(message);
          if (latestSequence.get(path) === sequence) {
            writeLocal(path, rollback);
          }
        } finally {
          if (latestSequence.get(path) === sequence) {
            latestSequence.delete(path);
          }
        }
      });
    });

    void Promise.allSettled(tasks).then(() => {
      if (favouritesPageIsOpen()) void refreshFavourites();
    });
  }

  return {
    subscribe: flags.subscribe,
    flagOf,
    apply: (
      path: string,
      action: CullAction,
      options?: { toggle?: boolean; recordHistory?: boolean },
    ) => {
      const previous = flagOf(path);
      const next = flagAfterAction(previous, action, options);
      if (previous !== next && options?.recordHistory !== false) {
        history.record([{ path, previous, next }]);
        syncHistoryState();
      }
      const sequence = ++nextSequence;
      latestSequence.set(path, sequence);
      writeLocal(path, next);
      return queue.enqueue(path, async () => {
        try {
          await invoke('set_cull_flag', { path, flag: next });
        } catch (error) {
          const message = favouriteToggleError(error);
          reportError(message);
          toasts.show(message);
          if (latestSequence.get(path) === sequence) {
            writeLocal(path, previous);
          }
        } finally {
          if (latestSequence.get(path) === sequence) {
            latestSequence.delete(path);
          }
        }
      });
    },
    undo: () => {
      const entry = history.undo();
      if (!entry) return;
      syncHistoryState();
      applyBatch(entry.changes, 'undo');
      toasts.show(describeHistoryEntry('Undid', entry), undefined, 'info');
    },
    redo: () => {
      const entry = history.redo();
      if (!entry) return;
      syncHistoryState();
      applyBatch(entry.changes, 'redo');
      toasts.show(describeHistoryEntry('Redid', entry), undefined, 'info');
    },
    recordHistory: (changes: CullFlagChange[], label?: string) => {
      const recorded = history.record(changes, label);
      syncHistoryState();
      return recorded;
    },
    applyChanges: (changes: CullFlagChange[], label?: string) => {
      if (!history.record(changes, label)) return false;
      syncHistoryState();
      applyBatch(changes, 'redo');
      return true;
    },
    initialize: async () => {
      try {
        const rows = await invoke<PhotoCullState[]>('get_cull_flags');
        const next = new Map<string, StoredFlag>();
        for (const row of rows) {
          if (row.flag === 'picked' || row.flag === 'rejected') {
            next.set(row.path, row.flag);
          }
        }
        flags.set(next);
      } catch (error) {
        const message = `Couldn't load picks. ${errorText(error)}`;
        reportError(message);
        toasts.show(message);
      }
    },
    dropPicked: () => {
      flags.update((map) => {
        const next = new Map(map);
        for (const [path, flag] of next) {
          if (flag === 'picked') next.delete(path);
        }
        return next;
      });
    },
    dropPickedPrefix: (prefix: string) => {
      flags.update((map) => {
        const next = new Map(map);
        for (const [path, flag] of next) {
          if (flag === 'picked' && isPathInsideFolder(path, prefix))
            next.delete(path);
        }
        return next;
      });
    },
  };
}

export const cullFlags = createCullFlagStore();

function createLoadingModeStore() {
  const STORAGE_KEY = 'loading_mode';
  const initialValue = (
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY) || 'lazy'
      : 'lazy'
  ) as LoadingMode;
  const { subscribe, set } = writable<LoadingMode>(initialValue);

  return {
    subscribe,
    set: (mode: LoadingMode) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, mode);
      }
      set(mode);
    },
  };
}

export const loadingMode = createLoadingModeStore();

function createGridSizeStore() {
  const STORAGE_KEY = 'grid_size';
  const initialValue = Number(
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY) || '180'
      : '180',
  );
  const { subscribe, set } = writable<number>(initialValue);

  return {
    subscribe,
    set: (size: number) => {
      const clampedSize = Math.max(100, Math.min(400, size));
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, clampedSize.toString());
      }
      set(clampedSize);
    },
  };
}

export const gridSize = createGridSizeStore();

export type GridFit = 'fill' | 'fit';

function createGridFitStore() {
  const STORAGE_KEY = 'grid_fit';
  const stored =
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY)
      : null;
  const initialValue: GridFit = stored === 'fill' ? 'fill' : 'fit';
  const { subscribe, set } = writable<GridFit>(initialValue);

  return {
    subscribe,
    set: (fit: GridFit) => {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, fit);
      }
      set(fit);
    },
  };
}

export const gridFit = createGridFitStore();

function createExpandedFoldersStore() {
  const { subscribe, update, set } = writable<Set<string>>(new Set());
  return {
    subscribe,
    toggle: (path: string) =>
      update((s) => {
        const newSet = new Set(s);
        if (newSet.has(path)) newSet.delete(path);
        else newSet.add(path);
        return newSet;
      }),
    expand: (path: string) =>
      update((s) => {
        const newSet = new Set(s);
        newSet.add(path);
        return newSet;
      }),
    clear: () => set(new Set()),
  };
}

export const expandedFolders = createExpandedFoldersStore();

function createRecentFoldersStore() {
  const STORAGE_KEY = 'recent_folders';
  const initialValue = JSON.parse(
    typeof localStorage !== 'undefined'
      ? localStorage.getItem(STORAGE_KEY) || '[]'
      : '[]',
  );
  const { subscribe, set, update } = writable<string[]>(initialValue);

  return {
    subscribe,
    add: (path: string) =>
      update((folders) => {
        const newFolders = [path, ...folders.filter((f) => f !== path)].slice(
          0,
          5,
        );
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(newFolders));
        }
        return newFolders;
      }),
    clear: () => {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(STORAGE_KEY);
      }
      set([]);
    },
  };
}

export const recentFolders = createRecentFoldersStore();

const pickedPaths = derived(cullFlags, ($flags) => {
  const picked = new Set<string>();
  for (const [path, flag] of $flags) {
    if (flag === 'picked') picked.add(path);
  }
  return picked;
});

function pickedToUnflagged(paths: string[]): CullFlagChange[] {
  return paths.map((path) => ({
    path,
    previous: 'picked' as const,
    next: 'unflagged' as const,
  }));
}

export const favorites = {
  subscribe: pickedPaths.subscribe,
  initialize: () => cullFlags.initialize(),
  has: (path: string) => get(pickedPaths).has(path),
  toggle: (path: string) => cullFlags.apply(path, 'pick'),
  clear: async () => {
    const clearedPaths = [...get(pickedPaths)];
    try {
      await invoke('clear_favourites');
      cullFlags.dropPicked();
      favouritePhotos.set([]);
      favouriteFolderGroups.set([]);
      if (clearedPaths.length > 0) {
        cullFlags.recordHistory(
          pickedToUnflagged(clearedPaths),
          'clear all picks',
        );
        toasts.show(
          `Cleared ${clearedPaths.length} picks`,
          { label: 'Undo', run: () => void cullFlags.undo() },
          'info',
        );
      }
    } catch (error) {
      const message = `Couldn't clear picks. ${errorText(error)}`;
      reportError(message);
      toasts.show(message);
    }
  },
  clearPrefix: async (prefix: string) => {
    const clearedPaths = [...get(pickedPaths)].filter((path) =>
      isPathInsideFolder(path, prefix),
    );
    try {
      await invoke('clear_favourites_by_prefix', { prefix });
      cullFlags.dropPickedPrefix(prefix);
      await refreshFavourites();
      if (clearedPaths.length > 0) {
        cullFlags.recordHistory(
          pickedToUnflagged(clearedPaths),
          'clear folder picks',
        );
        toasts.show(
          `Cleared ${clearedPaths.length} picks in folder`,
          { label: 'Undo', run: () => void cullFlags.undo() },
          'info',
        );
      }
    } catch (error) {
      const message = `Couldn't clear picks. ${errorText(error)}`;
      reportError(message);
      toasts.show(message);
    }
  },
};

export type FavouriteScope = 'current' | 'all';
export const favouriteScope = writable<FavouriteScope>('current');
export const favouritePhotos = createIndexedPhotoList();
export const favouriteFolderGroups = createIndexedGroupList();
export const isLoadingFavourites = writable<boolean>(false);

export const currentFolderFavoritesCount = derived(
  [favorites, currentFolder],
  ([$favorites, $currentFolder]) => {
    if (!$currentFolder) return 0;
    let count = 0;
    for (const path of $favorites) {
      if (isPathInsideFolder(path, $currentFolder)) {
        count++;
      }
    }
    return count;
  },
);

export async function refreshFavourites() {
  isLoadingFavourites.set(true);
  try {
    await favorites.initialize();
    const groups = await invoke<FavouriteFolderGroup[]>(
      'get_favourite_folder_groups',
    );
    favouriteFolderGroups.set(groups);

    const curr = get(currentFolder);
    const scope = get(favouriteScope);
    const folderScope = scope === 'current' && curr ? curr : null;
    const photosList = await invoke<PhotoMetadata[]>('get_favourite_photos', {
      folderScope,
    });
    favouritePhotos.set(photosList);
  } catch (error) {
    const message = `Couldn't refresh picks. ${errorText(error)}`;
    reportError(message);
    toasts.show(message);
  } finally {
    isLoadingFavourites.set(false);
  }
}

export function clearPhotos() {
  folderSessions.flush();
  photos.set([]);
  currentFolder.set(null);
  folderGeneration.set(0);
  folderTree.set(null);
  expandedFolders.clear();
  expandedGroupIds.clear();
  photoHashes.clear();
  groupingStats.set(emptyGroupingStats());
}

/**
 * Bump the materialization revision at most once per frame.
 *
 * The backend emits a `photos-updated` batch every ~10–64 rows, so a cold
 * 2,000-photo folder produced hundreds of grid re-derives per second. The
 * patches are already in the array by the next frame; one revision bump per
 * frame is enough to make the grid read them.
 */
let revisionFrame = 0;

function schedulePhotosRevision() {
  if (revisionFrame) return;
  const schedule = (callback: () => void): number => {
    if (typeof requestAnimationFrame === 'function') {
      return requestAnimationFrame(callback);
    }
    return setTimeout(callback, 16) as unknown as number;
  };
  revisionFrame = schedule(() => {
    revisionFrame = 0;
    photosRevision.update((revision) => revision + 1);
  });
}

/** True while the Favourites page owns the lists that `mergePhotoUpdates` patches. */
function favouritesPageIsOpen(): boolean {
  if (typeof location === 'undefined') return false;
  const pathname = location.pathname.replace(/\/+$/, '');
  return pathname === '/picks' || pathname === '/favourites';
}

/**
 * Merge backend materialize/EXIF results into the open folder list.
 * Drops patches from a different folder session; patches by path only.
 * Preserves list order so thumb-only patches do not reshuffle the grid.
 */
export function mergePhotoUpdates(
  generation: number,
  updates: PhotoMetadata[],
) {
  if (!Array.isArray(updates) || updates.length === 0) return;
  const liveGeneration = get(folderGeneration);
  // Drop patches from a different folder session. generation 0 means "use live".
  if (generation !== 0 && generation !== liveGeneration) return;

  if (photos.patch(updates)) schedulePhotosRevision();

  // Favourites rebuilds both lists from `refreshFavourites()` when the page
  // mounts, so patching them on every library batch is wasted work for a grid
  // nobody is looking at. Patch them only while that page is open.
  if (favouritesPageIsOpen()) {
    favouritePhotos.patch(updates);
    // All Folders favourites render from group.photos; patch those too or
    // thumbs stay empty after background materialize.
    favouriteFolderGroups.patch(updates);
  }
}

export async function loadFolderTree(path: string) {
  try {
    const tree = await invoke<FolderNode>('get_folder_tree', { path });
    folderTree.set(tree);
  } catch (error) {
    const message = `Couldn't list subfolders in ${path}. ${errorText(error)}`;
    reportError(message);
    toasts.show(message);
  }
}

function findFolder(node: FolderNode, path: string): FolderNode | null {
  if (node.path === path) return node;
  for (const child of node.children) {
    const found = findFolder(child, path);
    if (found) return found;
  }
  return null;
}

function updateNodeFolderStats(
  node: FolderNode,
  folderPath: string,
  stats: FolderStats,
): FolderNode {
  if (node.path === folderPath) {
    return { ...node, stats };
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const next = updateNodeFolderStats(child, folderPath, stats);
    if (next !== child) changed = true;
    return next;
  });
  if (!changed) return node;
  return { ...node, children: nextChildren };
}

/** Immutably set `stats` on the matching node in `folderTree`. */
export function updateFolderNodeStats(
  folderPath: string,
  stats: FolderStats,
): void {
  folderTree.update((current) =>
    current ? updateNodeFolderStats(current, folderPath, stats) : current,
  );
}

function attachFolderChildren(
  node: FolderNode,
  path: string,
  children: FolderNode[],
): FolderNode {
  if (node.path === path) {
    return { ...node, children, has_children: children.length > 0 };
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const next = attachFolderChildren(child, path, children);
    if (next !== child) changed = true;
    return next;
  });
  if (!changed) return node;
  return { ...node, children: nextChildren };
}

/** Loads the next level of the sidebar tree the first time a node is expanded. */
export async function ensureFolderChildren(path: string) {
  const tree = get(folderTree);
  const node = tree ? findFolder(tree, path) : null;
  if (!node || !node.has_children || node.children.length > 0) return;

  try {
    const loaded = await invoke<FolderNode>('get_folder_tree', { path });
    folderTree.update((current) =>
      current ? attachFolderChildren(current, path, loaded.children) : current,
    );
  } catch (error) {
    console.error('Error loading folder children:', error);
  }
}

// Initialize favorites when the store is created
favorites.initialize();
