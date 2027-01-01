import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeCulledPercent,
  fetchRecentFolderSummaries,
  formatTotalBytes,
  formatTotalBytesGb,
  summarizeSessionCounts,
  summarizeSubfolderProgress,
} from '../src/lib/recentSessions.ts';

test('fetchRecentFolderSummaries returns an empty list without IPC', async () => {
  assert.deepEqual(await fetchRecentFolderSummaries([]), []);
  assert.deepEqual(await fetchRecentFolderSummaries(['/shoot']), []);
});

test('formatTotalBytes uses compact decimal units', () => {
  assert.equal(formatTotalBytes(0), '0 B');
  assert.equal(formatTotalBytes(842), '842 B');
  assert.equal(formatTotalBytes(842_000), '842.0 KB');
  assert.equal(formatTotalBytes(24_000_000), '24.0 MB');
  assert.notEqual(formatTotalBytes(24_000_000), '0.0 GB');
  assert.equal(formatTotalBytes(500_000_000), '500.0 MB');
  assert.equal(formatTotalBytes(6_400_000_000), '6.4 GB');
  assert.equal(formatTotalBytes(1_200_000_000_000), '1.2 TB');
  assert.equal(formatTotalBytes(Number.NaN), '0 B');
  assert.equal(formatTotalBytes(-1), '0 B');
  assert.equal(formatTotalBytes(Number.POSITIVE_INFINITY), '0 B');
});

test('formatTotalBytesGb is a compact alias of formatTotalBytes', () => {
  assert.equal(formatTotalBytesGb(0), '0 B');
  assert.equal(formatTotalBytesGb(24_000_000), '24.0 MB');
  assert.equal(formatTotalBytesGb(6_400_000_000), '6.4 GB');
  assert.equal(formatTotalBytesGb(Number.NaN), '0 B');
  assert.equal(formatTotalBytesGb(-1), '0 B');
});

test('computeCulledPercent returns null when there are no frames', () => {
  assert.equal(computeCulledPercent(0, 0, 0), null);
  assert.equal(computeCulledPercent(5, 2, 0), null);
  assert.equal(computeCulledPercent(0, 0, -10), null);
  assert.equal(computeCulledPercent(0, 0, Number.NaN), null);
});

test('computeCulledPercent rounds and clamps safely', () => {
  assert.equal(computeCulledPercent(0, 0, 100), 0);
  assert.equal(computeCulledPercent(100, 0, 100), 100);
  assert.equal(computeCulledPercent(100, 50, 200), 75);
  assert.equal(computeCulledPercent(1, 0, 3), 33);
  assert.equal(computeCulledPercent(2, 0, 3), 67);
  assert.equal(computeCulledPercent(120, 40, 100), 100);
  assert.equal(computeCulledPercent(-5, 2, 10), 20);
  assert.equal(computeCulledPercent(Number.NaN, 5, 10), 50);
});

test('summarizeSessionCounts derives unflagged and culled percent', () => {
  assert.deepEqual(
    summarizeSessionCounts({
      pickedCount: 12,
      rejectedCount: 8,
      totalCount: 40,
    }),
    {
      picks: 12,
      rejects: 8,
      unflagged: 20,
      culledPercent: 50,
    },
  );
});

test('summarizeSessionCounts handles zero, missing, and inconsistent counts', () => {
  assert.deepEqual(
    summarizeSessionCounts({
      pickedCount: 0,
      rejectedCount: 0,
      totalCount: 0,
    }),
    {
      picks: 0,
      rejects: 0,
      unflagged: 0,
      culledPercent: null,
    },
  );
  assert.deepEqual(summarizeSessionCounts(null), {
    picks: 0,
    rejects: 0,
    unflagged: 0,
    culledPercent: null,
  });
  assert.deepEqual(summarizeSessionCounts(undefined), {
    picks: 0,
    rejects: 0,
    unflagged: 0,
    culledPercent: null,
  });
  assert.deepEqual(
    summarizeSessionCounts({
      pickedCount: 8,
      rejectedCount: 5,
      totalCount: 10,
    }),
    {
      picks: 8,
      rejects: 5,
      unflagged: 0,
      culledPercent: 100,
    },
  );
});

test('summarizeSubfolderProgress counts flags inside the folder only', () => {
  const flags = new Map<string, string>([
    ['/shoot/album1/IMG_1.jpg', 'picked'],
    ['/shoot/album1/day2/IMG_2.jpg', 'rejected'],
    ['/shoot/album1/IMG_3.jpg', 'unflagged'],
    ['/shoot/album2/IMG_4.jpg', 'picked'],
    ['/shoot/album1x/IMG_5.jpg', 'rejected'],
    ['/other/IMG_6.jpg', 'picked'],
  ]);
  assert.deepEqual(summarizeSubfolderProgress('/shoot/album1', 10, flags), {
    picks: 1,
    rejects: 1,
    unflagged: 8,
    culledPercent: 20,
  });
});

test('summarizeSubfolderProgress handles Windows separators', () => {
  const flags = new Map<string, string>([
    ['C:/Shoot/Album/day1/IMG_1.jpg', 'picked'],
    ['C:\\Shoot\\Album\\IMG_2.jpg', 'rejected'],
    ['C:\\Shoot\\Album2\\IMG_3.jpg', 'picked'],
  ]);
  assert.deepEqual(summarizeSubfolderProgress('C:\\Shoot\\Album', 4, flags), {
    picks: 1,
    rejects: 1,
    unflagged: 2,
    culledPercent: 50,
  });
});

test('summarizeSubfolderProgress handles zero frames and blank folders', () => {
  const flags = new Map<string, string>([
    ['/shoot/album1/IMG_1.jpg', 'picked'],
  ]);
  assert.deepEqual(summarizeSubfolderProgress('/shoot/album1', 0, flags), {
    picks: 1,
    rejects: 0,
    unflagged: 0,
    culledPercent: null,
  });
  assert.deepEqual(summarizeSubfolderProgress('', 5, flags), {
    picks: 0,
    rejects: 0,
    unflagged: 5,
    culledPercent: 0,
  });
  assert.deepEqual(
    summarizeSubfolderProgress('/shoot/album1', Number.NaN, flags),
    {
      picks: 1,
      rejects: 0,
      unflagged: 0,
      culledPercent: null,
    },
  );
});
