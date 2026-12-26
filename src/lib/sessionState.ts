export type SessionFilter = 'all' | 'picked' | 'rejected' | 'unflagged';
export type SessionSortBy = 'name' | 'date' | 'size';
export type SessionSortOrder = 'asc' | 'desc';

export interface FolderSession {
  folderPath: string;
  lastPhotoPath: string | null;
  filter: SessionFilter;
  sortBy: SessionSortBy;
  sortOrder: SessionSortOrder;
  pickedCount: number;
  rejectedCount: number;
  totalCount: number;
  updatedAt: number;
}

export type FolderSessionMap = Record<string, FolderSession>;

export const SESSION_STORAGE_KEY = 'lixa_folder_sessions_v1';

/** Mirrors `normalizePathForCompare` in pathMatch.ts without a runtime import,
 * so this module works in both Vite and direct `node --test` runs. */
function normalizeFolderKey(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;

  const slashed = trimmed.replace(/\\/g, '/');
  const isUnc = slashed.startsWith('//');

  let collapsed: string;
  if (isUnc) {
    const rest = slashed.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
    collapsed = `//${rest}`;
  } else {
    collapsed = slashed.replace(/\/{2,}/g, '/');
  }

  if (
    collapsed.length > 1 &&
    collapsed.endsWith('/') &&
    collapsed !== '//' &&
    !/^[A-Za-z]:\/$/.test(collapsed)
  ) {
    collapsed = collapsed.replace(/\/+$/, '');
    if (!collapsed) collapsed = '/';
  }

  return collapsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function isFilter(value: unknown): value is SessionFilter {
  return (
    value === 'all' ||
    value === 'picked' ||
    value === 'rejected' ||
    value === 'unflagged'
  );
}

function isSortBy(value: unknown): value is SessionSortBy {
  return value === 'name' || value === 'date' || value === 'size';
}

function isSortOrder(value: unknown): value is SessionSortOrder {
  return value === 'asc' || value === 'desc';
}

function parseSession(value: unknown): FolderSession | null {
  if (!isRecord(value)) return null;
  if (typeof value.folderPath !== 'string' || !value.folderPath.trim()) {
    return null;
  }

  const lastPhotoPath =
    typeof value.lastPhotoPath === 'string' ? value.lastPhotoPath : null;
  const updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)
      ? value.updatedAt
      : 0;

  return {
    folderPath: value.folderPath,
    lastPhotoPath,
    filter: isFilter(value.filter) ? value.filter : 'all',
    sortBy: isSortBy(value.sortBy) ? value.sortBy : 'name',
    sortOrder: isSortOrder(value.sortOrder) ? value.sortOrder : 'asc',
    pickedCount: toCount(value.pickedCount),
    rejectedCount: toCount(value.rejectedCount),
    totalCount: toCount(value.totalCount),
    updatedAt,
  };
}

export function parseSessionMap(raw: string | null): FolderSessionMap {
  if (typeof raw !== 'string' || !raw.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};

  const result: FolderSessionMap = {};
  for (const value of Object.values(parsed)) {
    const session = parseSession(value);
    if (!session) continue;
    const key = normalizeFolderKey(session.folderPath);
    if (!key) continue;
    const existing = result[key];
    if (existing && existing.updatedAt > session.updatedAt) continue;
    result[key] = session;
  }
  return result;
}

export function upsertSession(
  map: FolderSessionMap,
  session: FolderSession,
  maxEntries = 25,
): FolderSessionMap {
  const key = normalizeFolderKey(session.folderPath);
  if (!key) return map;

  const next: FolderSessionMap = { ...map };
  for (const existingKey of Object.keys(next)) {
    if (normalizeFolderKey(existingKey) === key) delete next[existingKey];
  }
  next[key] = session;

  const limit = Math.max(0, Math.floor(maxEntries));
  const entries = Object.entries(next).sort(
    ([, a], [, b]) => b.updatedAt - a.updatedAt,
  );
  const pruned: FolderSessionMap = {};
  for (const [entryKey, entry] of entries.slice(0, limit)) {
    pruned[entryKey] = entry;
  }
  return pruned;
}

export function getSession(
  map: FolderSessionMap,
  folderPath: string,
): FolderSession | null {
  const key = normalizeFolderKey(folderPath);
  if (!key) return null;
  const direct = map[key];
  if (direct) return direct;

  for (const entry of Object.values(map)) {
    if (normalizeFolderKey(entry.folderPath) === key) return entry;
  }
  return null;
}

export function removeSession(
  map: FolderSessionMap,
  folderPath: string,
): FolderSessionMap {
  const key = normalizeFolderKey(folderPath);
  if (!key) return map;

  const next: FolderSessionMap = {};
  for (const [entryKey, entry] of Object.entries(map)) {
    if (entryKey === key) continue;
    if (normalizeFolderKey(entry.folderPath) === key) continue;
    next[entryKey] = entry;
  }
  return next;
}

export function formatResumeProgress(
  session: Pick<FolderSession, 'pickedCount' | 'rejectedCount' | 'totalCount'>,
): string {
  if (!Number.isFinite(session.totalCount) || session.totalCount <= 0) {
    return '';
  }
  const total = Math.floor(session.totalCount);
  const picked = Number.isFinite(session.pickedCount)
    ? Math.max(0, Math.floor(session.pickedCount))
    : 0;
  const rejected = Number.isFinite(session.rejectedCount)
    ? Math.max(0, Math.floor(session.rejectedCount))
    : 0;
  const culled = Math.min(total, picked + rejected);
  return `${culled.toLocaleString('en-US')} / ${total.toLocaleString('en-US')} culled`;
}

export function readSessionMap(): FolderSessionMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    return parseSessionMap(localStorage.getItem(SESSION_STORAGE_KEY));
  } catch {
    return {};
  }
}

export function writeSessionMap(map: FolderSessionMap): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Storage can be unavailable or full; session resume is best-effort.
  }
}
