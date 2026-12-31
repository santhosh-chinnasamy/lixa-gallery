import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeCulledPercent,
  fetchRecentFolderSummaries,
  formatTotalBytesGb,
  summarizeSessionCounts,
} from '../src/lib/recentSessions.ts';

test('fetchRecentFolderSummaries returns an empty list without IPC', async () => {
  assert.deepEqual(await fetchRecentFolderSummaries([]), []);
  assert.deepEqual(await fetchRecentFolderSummaries(['/shoot']), []);
});

test('formatTotalBytesGb mirrors decimal GB formatting', () => {
  assert.equal(formatTotalBytesGb(0), '0.0 GB');
  assert.equal(formatTotalBytesGb(500_000_000), '0.5 GB');
  assert.equal(formatTotalBytesGb(6_400_000_000), '6.4 GB');
  assert.equal(formatTotalBytesGb(256_400_000_000), '256 GB');
  assert.equal(formatTotalBytesGb(Number.NaN), '0.0 GB');
  assert.equal(formatTotalBytesGb(-1), '0.0 GB');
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
