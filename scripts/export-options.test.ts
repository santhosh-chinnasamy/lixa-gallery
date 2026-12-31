import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  byFolderEntries,
  fileKindBreakdown,
  formatDecimalGb,
  normalizeDiskSpaceLabel,
  pickFreeSpaceProbePath,
  presetPreservesFolderStructure,
  resolveExportOptions,
} from '../src/lib/exportOptions.ts';

test('resolveExportOptions defaults to keep structure, RAW+JPEG, keep flag', () => {
  assert.deepEqual(resolveExportOptions(undefined), {
    preset: 'keep_folder_structure',
    fileType: 'raw_and_jpeg',
    clearFlagAfterMove: false,
    rootPath: null,
  });
  assert.deepEqual(resolveExportOptions({}), {
    preset: 'keep_folder_structure',
    fileType: 'raw_and_jpeg',
    clearFlagAfterMove: false,
    rootPath: null,
  });
});

test('resolveExportOptions maps the legacy boolean preserve flag', () => {
  assert.equal(resolveExportOptions(true).preset, 'keep_folder_structure');
  assert.equal(resolveExportOptions(false).preset, 'flat_folder');
});

test('resolveExportOptions keeps explicit structured options', () => {
  assert.deepEqual(
    resolveExportOptions({
      preset: 'subfolder_by_status',
      fileType: 'heic_only',
      clearFlagAfterMove: true,
      rootPath: '/shoot',
    }),
    {
      preset: 'subfolder_by_status',
      fileType: 'heic_only',
      clearFlagAfterMove: true,
      rootPath: '/shoot',
    },
  );
  assert.equal(resolveExportOptions({ rootPath: '  ' }).rootPath, null);
  assert.equal(resolveExportOptions({ rootPath: '' }).rootPath, null);
});

test('presetPreservesFolderStructure only matches keep_folder_structure', () => {
  assert.equal(presetPreservesFolderStructure('keep_folder_structure'), true);
  assert.equal(presetPreservesFolderStructure('flat_folder'), false);
  assert.equal(presetPreservesFolderStructure('subfolder_by_status'), false);
});

test('formatDecimalGb mirrors backend decimal-GB formatting', () => {
  assert.equal(formatDecimalGb(0), '0.0 GB');
  assert.equal(formatDecimalGb(500_000_000), '0.5 GB');
  assert.equal(formatDecimalGb(999_999_999), '1.0 GB');
  assert.equal(formatDecimalGb(1_000_000_000), '1.0 GB');
  assert.equal(formatDecimalGb(12_340_000_000), '12.3 GB');
  assert.equal(formatDecimalGb(99_940_000_000), '99.9 GB');
  assert.equal(formatDecimalGb(99_950_000_000), '100 GB');
  assert.equal(formatDecimalGb(100_000_000_000), '100 GB');
  assert.equal(formatDecimalGb(256_400_000_000), '256 GB');
  assert.equal(formatDecimalGb(1_500_000_000_000), '1500 GB');
});

test('pickFreeSpaceProbePath prefers custom, then current, then first folder', () => {
  const groups = [{ folder_path: '/one' }, { folder_path: '/two' }];
  assert.equal(
    pickFreeSpaceProbePath('/current', groups, '/custom'),
    '/custom',
  );
  assert.equal(pickFreeSpaceProbePath('/current', groups), '/current');
  assert.equal(pickFreeSpaceProbePath('/current', groups, null), '/current');
  assert.equal(
    pickFreeSpaceProbePath('/current', groups, undefined),
    '/current',
  );
  assert.equal(pickFreeSpaceProbePath(null, groups), '/one');
  assert.equal(pickFreeSpaceProbePath(undefined, groups), '/one');
  assert.equal(pickFreeSpaceProbePath(null, []), null);
  assert.equal(pickFreeSpaceProbePath(undefined, []), null);
});

test('pickFreeSpaceProbePath skips blank paths', () => {
  const groups = [{ folder_path: '/one' }];
  assert.equal(pickFreeSpaceProbePath('/current', groups, ''), '/current');
  assert.equal(pickFreeSpaceProbePath('/current', groups, '   '), '/current');
  assert.equal(pickFreeSpaceProbePath('  ', groups, ''), '/one');
  assert.equal(pickFreeSpaceProbePath(null, [{ folder_path: '  ' }]), null);
  assert.equal(pickFreeSpaceProbePath(null, []), null);
});

test('normalizeDiskSpaceLabel prefers the backend GB label', () => {
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: 128_400_000_000,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '128.4 GB',
    }),
    '128.4 GB',
  );
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: 128_400_000_000,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '  128.4 GB  ',
    }),
    '128.4 GB',
  );
});

test('normalizeDiskSpaceLabel formats bytes when the label is blank', () => {
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: 12_340_000_000,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '',
    }),
    '12.3 GB',
  );
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: 12_340_000_000,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '   ',
    }),
    '12.3 GB',
  );
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: 0,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '',
    }),
    '0.0 GB',
  );
});

test('normalizeDiskSpaceLabel returns null for missing or invalid info', () => {
  assert.equal(normalizeDiskSpaceLabel(null), null);
  assert.equal(normalizeDiskSpaceLabel(undefined), null);
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: -1,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '',
    }),
    null,
  );
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: Number.NaN,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '',
    }),
    null,
  );
  assert.equal(
    normalizeDiskSpaceLabel({
      available_bytes: Number.POSITIVE_INFINITY,
      total_bytes: 500_000_000_000,
      queried_path: '/photos',
      available_gb_label: '',
    }),
    null,
  );
});

test('fileKindBreakdown only includes non-zero kinds in a stable order', () => {
  assert.deepEqual(fileKindBreakdown(null), []);
  assert.deepEqual(fileKindBreakdown(undefined), []);
  assert.deepEqual(
    fileKindBreakdown({
      copied: 0,
      renamed: 0,
      skipped: 0,
      failed: 0,
      failures: [],
      cancelled: false,
      total: 0,
    }),
    [],
  );
  assert.deepEqual(
    fileKindBreakdown({
      copied: 5,
      renamed: 0,
      skipped: 0,
      failed: 0,
      failures: [],
      cancelled: false,
      total: 5,
      raw_count: 2,
      jpeg_count: 0,
      heic_count: 3,
      other_count: 0,
    }),
    [
      { kind: 'raw', count: 2 },
      { kind: 'heic', count: 3 },
    ],
  );
});

test('byFolderEntries puts the destination root first and drops zeros', () => {
  assert.deepEqual(byFolderEntries(null), []);
  assert.deepEqual(byFolderEntries({ by_folder: undefined } as never), []);
  assert.deepEqual(
    byFolderEntries({
      copied: 6,
      renamed: 0,
      skipped: 0,
      failed: 0,
      failures: [],
      cancelled: false,
      total: 6,
      by_folder: { 'b-day': 2, '.': 1, 'a-day': 3, empty: 0 },
    }),
    [
      { folder: '.', count: 1 },
      { folder: 'a-day', count: 3 },
      { folder: 'b-day', count: 2 },
    ],
  );
});
