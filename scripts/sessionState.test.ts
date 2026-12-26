import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatResumeProgress,
  getSession,
  parseSessionMap,
  removeSession,
  upsertSession,
  type FolderSession,
} from '../src/lib/sessionState.ts';

function makeSession(
  folderPath: string,
  overrides: Partial<FolderSession> = {},
): FolderSession {
  return {
    folderPath,
    lastPhotoPath: null,
    filter: 'all',
    sortBy: 'name',
    sortOrder: 'asc',
    pickedCount: 0,
    rejectedCount: 0,
    totalCount: 0,
    updatedAt: 1,
    ...overrides,
  };
}

test('parseSessionMap survives corrupt JSON and wrong shapes', () => {
  assert.deepEqual(parseSessionMap(null), {});
  assert.deepEqual(parseSessionMap(''), {});
  assert.deepEqual(parseSessionMap('{not json'), {});
  assert.deepEqual(parseSessionMap('[]'), {});
  assert.deepEqual(parseSessionMap('"string"'), {});
  assert.deepEqual(parseSessionMap('42'), {});

  const mixed = JSON.stringify({
    bad: 'nope',
    missingPath: { filter: 'all' },
    good: makeSession('/trip', { totalCount: 10, pickedCount: 4 }),
  });
  const parsed = parseSessionMap(mixed);
  assert.deepEqual(Object.keys(parsed), ['/trip']);
  assert.equal(parsed['/trip'].pickedCount, 4);
});

test('parseSessionMap sanitizes invalid field values', () => {
  const raw = JSON.stringify({
    broken: {
      folderPath: '/trip',
      lastPhotoPath: 123,
      filter: 'bogus',
      sortBy: 'weird',
      sortOrder: 'sideways',
      pickedCount: -5,
      rejectedCount: 'many',
      totalCount: Number.NaN,
      updatedAt: 'now',
    },
  });
  const parsed = parseSessionMap(raw);
  const session = parsed['/trip'];
  assert.ok(session);
  assert.equal(session.lastPhotoPath, null);
  assert.equal(session.filter, 'all');
  assert.equal(session.sortBy, 'name');
  assert.equal(session.sortOrder, 'asc');
  assert.equal(session.pickedCount, 0);
  assert.equal(session.rejectedCount, 0);
  assert.equal(session.totalCount, 0);
  assert.equal(session.updatedAt, 0);
});

test('sessions are isolated per folder across slash styles and siblings', () => {
  let map = {};
  map = upsertSession(
    map,
    makeSession('/trip', { lastPhotoPath: '/trip/a.jpg', pickedCount: 2 }),
  );
  map = upsertSession(
    map,
    makeSession('/trip-2', { lastPhotoPath: '/trip-2/b.jpg', pickedCount: 9 }),
  );
  map = upsertSession(
    map,
    makeSession('C:\\Shoot\\Day1\\', {
      lastPhotoPath: 'C:\\Shoot\\Day1\\c.jpg',
      pickedCount: 5,
    }),
  );

  assert.equal(getSession(map, '/trip/')?.lastPhotoPath, '/trip/a.jpg');
  assert.equal(getSession(map, '/trip//')?.lastPhotoPath, '/trip/a.jpg');
  assert.equal(getSession(map, '/trip-2')?.lastPhotoPath, '/trip-2/b.jpg');
  assert.equal(getSession(map, '/trip-2/')?.pickedCount, 9);
  assert.equal(
    getSession(map, 'C:/Shoot/Day1')?.lastPhotoPath,
    'C:\\Shoot\\Day1\\c.jpg',
  );
  assert.equal(getSession(map, 'C:/Shoot/Day10'), null);
  assert.equal(getSession(map, '/missing'), null);
});

test('upserting same folder slash variant updates rather than duplicates', () => {
  let map = {};
  map = upsertSession(map, makeSession('/trip/', { updatedAt: 1 }));
  map = upsertSession(map, makeSession('/trip', { updatedAt: 2 }));
  assert.equal(Object.keys(map).length, 1);
  assert.equal(getSession(map, '/trip/')?.updatedAt, 2);
});

test('upsertSession prunes to maxEntries keeping most recent updatedAt', () => {
  let map = {};
  map = upsertSession(map, makeSession('/a', { updatedAt: 10 }), 3);
  map = upsertSession(map, makeSession('/b', { updatedAt: 30 }), 3);
  map = upsertSession(map, makeSession('/c', { updatedAt: 20 }), 3);
  assert.equal(Object.keys(map).length, 3);

  map = upsertSession(map, makeSession('/d', { updatedAt: 25 }), 3);
  assert.equal(Object.keys(map).length, 3);
  assert.equal(getSession(map, '/a'), null);
  assert.equal(getSession(map, '/b')?.updatedAt, 30);
  assert.equal(getSession(map, '/c')?.updatedAt, 20);
  assert.equal(getSession(map, '/d')?.updatedAt, 25);
});

test('removeSession removes only the matching folder', () => {
  let map = {};
  map = upsertSession(map, makeSession('/trip', { updatedAt: 2 }));
  map = upsertSession(map, makeSession('/trip-2', { updatedAt: 1 }));

  const next = removeSession(map, '/trip/');
  assert.equal(getSession(next, '/trip'), null);
  assert.equal(getSession(next, '/trip-2')?.updatedAt, 1);
  assert.equal(Object.keys(map).length, 2);
});

test('formatResumeProgress formats culled progress and clamps', () => {
  assert.equal(
    formatResumeProgress({
      pickedCount: 100,
      rejectedCount: 312,
      totalCount: 2000,
    }),
    '412 / 2,000 culled',
  );
  assert.equal(
    formatResumeProgress({
      pickedCount: 500,
      rejectedCount: 500,
      totalCount: 800,
    }),
    '800 / 800 culled',
  );
  assert.equal(
    formatResumeProgress({ pickedCount: 0, rejectedCount: 0, totalCount: 0 }),
    '',
  );
  assert.equal(
    formatResumeProgress({ pickedCount: 5, rejectedCount: 5, totalCount: -1 }),
    '',
  );
});
