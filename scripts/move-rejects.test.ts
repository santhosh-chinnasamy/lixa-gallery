import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_REJECT_DESTINATION,
  formatBytesCompact,
  moveRejectsByFolderEntries,
  summarizeMoveRejectsReport,
} from '../src/lib/moveRejects.ts';
import type { MoveRejectsReport } from '../src/types/photo.ts';

function report(overrides: Partial<MoveRejectsReport> = {}): MoveRejectsReport {
  return {
    moved: 0,
    renamed: 0,
    skipped: 0,
    failed: 0,
    failures: [],
    total: 0,
    destination_path: '',
    by_folder: {},
    ...overrides,
  };
}

test('default reject destination is the _rejected subfolder', () => {
  assert.equal(DEFAULT_REJECT_DESTINATION, 'rejected_subfolder');
});

test('formatBytesCompact uses decimal units with one decimal place', () => {
  assert.equal(formatBytesCompact(0), '0 B');
  assert.equal(formatBytesCompact(999), '999 B');
  assert.equal(formatBytesCompact(1_000), '1.0 KB');
  assert.equal(formatBytesCompact(1_500), '1.5 KB');
  assert.equal(formatBytesCompact(1_000_000), '1.0 MB');
  assert.equal(formatBytesCompact(2_500_000), '2.5 MB');
  assert.equal(formatBytesCompact(1_000_000_000), '1.0 GB');
  assert.equal(formatBytesCompact(12_340_000_000), '12.3 GB');
  assert.equal(formatBytesCompact(1_500_000_000_000), '1.5 TB');
});

test('formatBytesCompact clamps invalid input to 0 B', () => {
  assert.equal(formatBytesCompact(-5), '0 B');
  assert.equal(formatBytesCompact(Number.NaN), '0 B');
  assert.equal(formatBytesCompact(Number.POSITIVE_INFINITY), '0 B');
});

test('moveRejectsByFolderEntries puts the destination root first and drops zeros', () => {
  assert.deepEqual(moveRejectsByFolderEntries(null), []);
  assert.deepEqual(moveRejectsByFolderEntries(undefined), []);
  assert.deepEqual(moveRejectsByFolderEntries(report()), []);
  assert.deepEqual(
    moveRejectsByFolderEntries(
      report({ by_folder: { 'b-day': 2, '.': 1, 'a-day': 3, empty: 0 } }),
    ),
    [
      { folder: '.', count: 1 },
      { folder: 'a-day', count: 3 },
      { folder: 'b-day', count: 2 },
    ],
  );
});

test('summarizeMoveRejectsReport flattens counts and placed files', () => {
  assert.equal(summarizeMoveRejectsReport(null), null);
  assert.equal(summarizeMoveRejectsReport(undefined), null);
  assert.deepEqual(
    summarizeMoveRejectsReport(
      report({
        moved: 4,
        renamed: 1,
        skipped: 2,
        failed: 1,
        failures: [{ path: '/shoot/IMG_9.CR3', reason: 'Permission denied' }],
        total: 8,
        destination_path: '/shoot/_rejected',
      }),
    ),
    {
      moved: 4,
      renamed: 1,
      skipped: 2,
      failed: 1,
      total: 8,
      placed: 5,
      destinationPath: '/shoot/_rejected',
      failureCount: 1,
    },
  );
});
