import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
  parsePreferences,
  preferences,
  serializePreferences,
  type Preferences,
} from '../src/stores/preferencesStore.ts';

const CUSTOM_PREFERENCES: Preferences = {
  loupeSurround: 'midgrey',
  defaultExportPreset: 'subfolder_by_status',
  defaultExportFileType: 'heic_only',
  defaultClearFlagAfterMove: true,
};

test('DEFAULT_PREFERENCES holds the documented defaults', () => {
  assert.deepEqual(DEFAULT_PREFERENCES, {
    loupeSurround: 'dark',
    defaultExportPreset: 'keep_folder_structure',
    defaultExportFileType: 'raw_and_jpeg',
    defaultClearFlagAfterMove: false,
  });
  assert.equal(PREFERENCES_STORAGE_KEY, 'lixa_preferences_v1');
});

test('parsePreferences returns fresh defaults for empty or malformed input', () => {
  for (const raw of [
    null,
    undefined,
    '',
    '   ',
    '{not json',
    '[]',
    '"dark"',
    '42',
    '{}',
  ]) {
    assert.deepEqual(
      parsePreferences(raw),
      DEFAULT_PREFERENCES,
      `input ${JSON.stringify(raw)}`,
    );
  }
  const parsed = parsePreferences(null);
  assert.notStrictEqual(parsed, DEFAULT_PREFERENCES);
  parsed.loupeSurround = 'midgrey';
  assert.equal(DEFAULT_PREFERENCES.loupeSurround, 'dark');
});

test('parsePreferences round-trips valid preferences', () => {
  assert.deepEqual(
    parsePreferences(JSON.stringify(CUSTOM_PREFERENCES)),
    CUSTOM_PREFERENCES,
  );
  assert.deepEqual(
    parsePreferences(serializePreferences(CUSTOM_PREFERENCES)),
    CUSTOM_PREFERENCES,
  );
  assert.deepEqual(
    parsePreferences({ ...CUSTOM_PREFERENCES }),
    CUSTOM_PREFERENCES,
  );
  assert.equal(
    serializePreferences(DEFAULT_PREFERENCES),
    JSON.stringify(DEFAULT_PREFERENCES),
  );
});

test('parsePreferences falls back per field for invalid enum values', () => {
  assert.deepEqual(
    parsePreferences(
      JSON.stringify({
        loupeSurround: 'sepia',
        defaultExportPreset: 'bogus_preset',
        defaultExportFileType: 'png_only',
        defaultClearFlagAfterMove: true,
      }),
    ),
    { ...DEFAULT_PREFERENCES, defaultClearFlagAfterMove: true },
  );
  assert.deepEqual(
    parsePreferences(
      JSON.stringify({
        loupeSurround: 'midgrey',
        defaultExportPreset: 42,
        defaultExportFileType: null,
        defaultClearFlagAfterMove: 'yes',
      }),
    ),
    { ...DEFAULT_PREFERENCES, loupeSurround: 'midgrey' },
  );
});

test('parsePreferences fills missing fields and ignores extras', () => {
  assert.deepEqual(parsePreferences('{"loupeSurround":"midgrey"}'), {
    ...DEFAULT_PREFERENCES,
    loupeSurround: 'midgrey',
  });
  const parsed = parsePreferences(
    JSON.stringify({ ...CUSTOM_PREFERENCES, unexpected: 'field' }),
  );
  assert.deepEqual(parsed, CUSTOM_PREFERENCES);
  assert.deepEqual(Object.keys(parsed), [
    'loupeSurround',
    'defaultExportPreset',
    'defaultExportFileType',
    'defaultClearFlagAfterMove',
  ]);
});

test('serializePreferences sanitizes invalid runtime values', () => {
  const bogus = {
    loupeSurround: 'sepia',
    defaultExportPreset: 'bogus',
    defaultExportFileType: 'png',
    defaultClearFlagAfterMove: 1,
  } as unknown as Preferences;
  assert.deepEqual(
    parsePreferences(serializePreferences(bogus)),
    DEFAULT_PREFERENCES,
  );
});

test('preferences store defaults and patches fields in memory', () => {
  const seen: Preferences[] = [];
  const unsubscribe = preferences.subscribe((value) => seen.push(value));
  try {
    assert.deepEqual(seen.at(-1), DEFAULT_PREFERENCES);
    preferences.patch({
      loupeSurround: 'midgrey',
      defaultClearFlagAfterMove: true,
    });
    assert.deepEqual(seen.at(-1), {
      ...DEFAULT_PREFERENCES,
      loupeSurround: 'midgrey',
      defaultClearFlagAfterMove: true,
    });
    preferences.set(CUSTOM_PREFERENCES);
    assert.deepEqual(seen.at(-1), CUSTOM_PREFERENCES);
    preferences.update((current) => ({
      ...current,
      defaultExportFileType: 'jpeg_only',
    }));
    assert.deepEqual(seen.at(-1), {
      ...CUSTOM_PREFERENCES,
      defaultExportFileType: 'jpeg_only',
    });
  } finally {
    preferences.set(DEFAULT_PREFERENCES);
    unsubscribe();
  }
  assert.deepEqual(seen.at(-1), DEFAULT_PREFERENCES);
  const count = seen.length;
  preferences.patch({ loupeSurround: 'dark' });
  assert.equal(seen.length, count);
});
