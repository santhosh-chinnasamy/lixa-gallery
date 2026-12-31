import type { Subscriber, Unsubscriber, Updater } from 'svelte/store';
import type { ExportFileType, ExportPreset } from '../types/photo';

export type LoupeSurround = 'dark' | 'midgrey';

export interface Preferences {
  loupeSurround: LoupeSurround;
  defaultExportPreset: ExportPreset;
  defaultExportFileType: ExportFileType;
  defaultClearFlagAfterMove: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  loupeSurround: 'dark',
  defaultExportPreset: 'keep_folder_structure',
  defaultExportFileType: 'raw_and_jpeg',
  defaultClearFlagAfterMove: false,
};

export const PREFERENCES_STORAGE_KEY = 'lixa_preferences_v1';

const EXPORT_PRESETS: readonly ExportPreset[] = [
  'keep_folder_structure',
  'flat_folder',
  'subfolder_by_status',
];

const EXPORT_FILE_TYPES: readonly ExportFileType[] = [
  'raw_and_jpeg',
  'jpeg_only',
  'raw_only',
  'heic_only',
];

/**
 * Parse a stored preferences value into a complete `Preferences` object.
 * Accepts the raw `localStorage` string, an already-parsed object, or any
 * other value; malformed JSON, missing fields, and invalid enum values fall
 * back to `DEFAULT_PREFERENCES` field by field. Pure and dependency-free so
 * it can be unit-tested directly under Node.
 */
export function parsePreferences(raw: unknown): Preferences {
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ...DEFAULT_PREFERENCES };
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ...DEFAULT_PREFERENCES };
  }
  const record = candidate as Record<string, unknown>;
  return {
    loupeSurround:
      record.loupeSurround === 'midgrey' || record.loupeSurround === 'dark'
        ? record.loupeSurround
        : DEFAULT_PREFERENCES.loupeSurround,
    defaultExportPreset: EXPORT_PRESETS.includes(
      record.defaultExportPreset as ExportPreset,
    )
      ? (record.defaultExportPreset as ExportPreset)
      : DEFAULT_PREFERENCES.defaultExportPreset,
    defaultExportFileType: EXPORT_FILE_TYPES.includes(
      record.defaultExportFileType as ExportFileType,
    )
      ? (record.defaultExportFileType as ExportFileType)
      : DEFAULT_PREFERENCES.defaultExportFileType,
    defaultClearFlagAfterMove: record.defaultClearFlagAfterMove === true,
  };
}

/** Normalize any candidate value into a complete `Preferences` object. */
export function normalizePreferences(raw: unknown): Preferences {
  return parsePreferences(raw);
}

/** Serialize preferences to the stored JSON string, sanitizing first. */
export function serializePreferences(prefs: Preferences): string {
  return JSON.stringify(parsePreferences(prefs));
}

function readStoredPreferences(): Preferences {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_PREFERENCES };
  try {
    return parsePreferences(localStorage.getItem(PREFERENCES_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function persistPreferences(prefs: Preferences): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PREFERENCES_STORAGE_KEY, serializePreferences(prefs));
  } catch {
    // Storage unavailable; the in-memory value still applies this session.
  }
}

export interface PreferencesStore {
  subscribe: (
    run: Subscriber<Preferences>,
    invalidate?: (value?: Preferences) => void,
  ) => Unsubscriber;
  set: (prefs: Preferences) => void;
  update: (updater: Updater<Preferences>) => void;
  patch: (partial: Partial<Preferences>) => void;
}

/**
 * Persisted preferences store following the Svelte store contract.
 * Implemented without a runtime `svelte/store` import so the pure parser
 * helpers above stay importable under plain Node (tests, SSR).
 */
function createPreferencesStore(): PreferencesStore {
  let value = readStoredPreferences();
  const subscribers = new Set<
    [Subscriber<Preferences>, (value?: Preferences) => void]
  >();

  function set(prefs: Preferences): void {
    value = parsePreferences(prefs);
    persistPreferences(value);
    for (const [run, invalidate] of [...subscribers]) {
      invalidate();
      run(value);
    }
  }

  return {
    subscribe(run, invalidate = () => {}) {
      const subscriber: [
        Subscriber<Preferences>,
        (value?: Preferences) => void,
      ] = [run, invalidate];
      subscribers.add(subscriber);
      run(value);
      return () => {
        subscribers.delete(subscriber);
      };
    },
    set,
    update(updater) {
      set(updater(value));
    },
    patch(partial) {
      set({ ...value, ...partial });
    },
  };
}

export const preferences: PreferencesStore = createPreferencesStore();
