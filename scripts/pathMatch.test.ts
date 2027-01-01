import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildBreadcrumbs,
  folderDisplayName,
  isPathInsideFolder,
  normalizePathForCompare,
  shortenFolderPath,
} from '../src/lib/pathMatch.ts';

test('isPathInsideFolder matches exact path and direct child', () => {
  assert.equal(isPathInsideFolder('/trip/a.jpg', '/trip/a.jpg'), true);
  assert.equal(isPathInsideFolder('/trip/a.jpg', '/trip'), true);
  assert.equal(isPathInsideFolder('/trip', '/trip'), true);
});

test('isPathInsideFolder matches nested child', () => {
  assert.equal(isPathInsideFolder('/trip/day1/a.jpg', '/trip'), true);
  assert.equal(isPathInsideFolder('/trip/day1/sub/a.jpg', '/trip/day1'), true);
});

test('isPathInsideFolder does not match sibling prefixes', () => {
  assert.equal(isPathInsideFolder('/trip-2/a.jpg', '/trip'), false);
  assert.equal(isPathInsideFolder('/trip2/a.jpg', '/trip'), false);
  assert.equal(isPathInsideFolder('/trip-2/day1/a.jpg', '/trip'), false);
});

test('isPathInsideFolder handles trailing slashes', () => {
  assert.equal(isPathInsideFolder('/trip/a.jpg', '/trip/'), true);
  assert.equal(isPathInsideFolder('/trip/a.jpg/', '/trip/'), true);
  assert.equal(isPathInsideFolder('/trip-2/a.jpg', '/trip/'), false);
});

test('isPathInsideFolder handles Windows backslashes', () => {
  assert.equal(
    isPathInsideFolder('C:\\Shoot\\Day1\\a.jpg', 'C:\\Shoot\\Day1'),
    true,
  );
  assert.equal(
    isPathInsideFolder('C:\\Shoot\\Day1\\a.jpg', 'C:/Shoot/Day1/'),
    true,
  );
  assert.equal(
    isPathInsideFolder('C:\\Shoot\\Day10\\a.jpg', 'C:\\Shoot\\Day1'),
    false,
  );
  assert.equal(
    isPathInsideFolder('C:\\Shoot\\Day1\\a.jpg', 'C:\\Shoot\\Day10'),
    false,
  );
});

test('isPathInsideFolder handles repeated slashes and UNC paths', () => {
  assert.equal(isPathInsideFolder('/trip//day1//a.jpg', '/trip'), true);
  assert.equal(
    isPathInsideFolder('\\\\server\\share\\a.jpg', '\\\\server\\share'),
    true,
  );
  assert.equal(
    isPathInsideFolder('\\\\server\\share-2\\a.jpg', '\\\\server\\share'),
    false,
  );
});

test('isPathInsideFolder handles root', () => {
  assert.equal(isPathInsideFolder('/a.jpg', '/'), true);
  assert.equal(isPathInsideFolder('/trip/a.jpg', '/'), true);
  assert.equal(isPathInsideFolder('/', '/'), true);
  assert.equal(isPathInsideFolder('C:/a.jpg', 'C:/'), true);
});

test('isPathInsideFolder returns false for empty strings', () => {
  assert.equal(isPathInsideFolder('', '/trip'), false);
  assert.equal(isPathInsideFolder('/trip/a.jpg', ''), false);
  assert.equal(isPathInsideFolder('', ''), false);
  assert.equal(isPathInsideFolder('   ', '/trip'), false);
  assert.equal(isPathInsideFolder('/trip/a.jpg', '   '), false);
});

test('normalizePathForCompare converts and collapses slashes', () => {
  assert.equal(
    normalizePathForCompare('/trip//day1///a.jpg'),
    '/trip/day1/a.jpg',
  );
  assert.equal(normalizePathForCompare('C:\\Shoot\\\\Day1\\'), 'C:/Shoot/Day1');
  assert.equal(normalizePathForCompare('/trip/'), '/trip');
  assert.equal(normalizePathForCompare('/'), '/');
  assert.equal(normalizePathForCompare('C:/'), 'C:/');
  assert.equal(normalizePathForCompare('C:\\'), 'C:/');
  assert.equal(
    normalizePathForCompare('\\\\server\\share\\a.jpg'),
    '//server/share/a.jpg',
  );
  assert.equal(normalizePathForCompare(''), '');
});

test('buildBreadcrumbs builds POSIX breadcrumbs', () => {
  assert.deepEqual(buildBreadcrumbs('/photos/trip/day1', '/photos', 'Photos'), [
    { name: 'Photos', path: '/photos' },
    { name: 'trip', path: '/photos/trip' },
    { name: 'day1', path: '/photos/trip/day1' },
  ]);
  assert.deepEqual(buildBreadcrumbs('/photos', '/photos', 'Photos'), [
    { name: 'Photos', path: '/photos' },
  ]);
  assert.deepEqual(buildBreadcrumbs('/trip/day1', '/', 'Root'), [
    { name: 'Root', path: '/' },
    { name: 'trip', path: '/trip' },
    { name: 'day1', path: '/trip/day1' },
  ]);
});

test('buildBreadcrumbs preserves backslash for Windows backslash roots', () => {
  assert.deepEqual(
    buildBreadcrumbs('C:\\Photos\\trip\\day1', 'C:\\Photos', 'Photos'),
    [
      { name: 'Photos', path: 'C:\\Photos' },
      { name: 'trip', path: 'C:\\Photos\\trip' },
      { name: 'day1', path: 'C:\\Photos\\trip\\day1' },
    ],
  );
  assert.deepEqual(
    buildBreadcrumbs('C:\\Photos\\trip', 'C:/Photos', 'Photos'),
    [
      { name: 'Photos', path: 'C:/Photos' },
      { name: 'trip', path: 'C:/Photos/trip' },
    ],
  );
});

test('buildBreadcrumbs does not match sibling prefixes', () => {
  assert.deepEqual(
    buildBreadcrumbs('/photos/trip-2', '/photos/trip', 'Trip'),
    [],
  );
  assert.deepEqual(
    buildBreadcrumbs('/photos/trip-2/day1', '/photos/trip', 'Trip'),
    [],
  );
  assert.deepEqual(
    buildBreadcrumbs('C:\\Photos\\Trip-2\\day1', 'C:\\Photos\\Trip', 'Trip'),
    [],
  );
  assert.deepEqual(buildBreadcrumbs('/other/day1', '/photos', 'Photos'), []);
  assert.deepEqual(buildBreadcrumbs('', '/photos', 'Photos'), []);
  assert.deepEqual(buildBreadcrumbs('/photos/trip', '', 'Photos'), []);
});

test('buildBreadcrumbs handles trailing separators', () => {
  assert.deepEqual(
    buildBreadcrumbs('/photos/trip/day1/', '/photos/trip/', 'Trip'),
    [
      { name: 'Trip', path: '/photos/trip/' },
      { name: 'day1', path: '/photos/trip/day1' },
    ],
  );
  assert.deepEqual(
    buildBreadcrumbs('C:\\Photos\\trip\\', 'C:\\Photos\\', 'Photos'),
    [
      { name: 'Photos', path: 'C:\\Photos\\' },
      { name: 'trip', path: 'C:\\Photos\\trip' },
    ],
  );
});

test('buildBreadcrumbs handles UNC paths', () => {
  assert.deepEqual(
    buildBreadcrumbs(
      '\\\\server\\share\\trip\\day1',
      '\\\\server\\share',
      'Share',
    ),
    [
      { name: 'Share', path: '\\\\server\\share' },
      { name: 'trip', path: '\\\\server\\share\\trip' },
      { name: 'day1', path: '\\\\server\\share\\trip\\day1' },
    ],
  );
  assert.deepEqual(
    buildBreadcrumbs('//server/share/trip', '//server/share', 'Share'),
    [
      { name: 'Share', path: '//server/share' },
      { name: 'trip', path: '//server/share/trip' },
    ],
  );
  assert.deepEqual(
    buildBreadcrumbs('\\\\server\\share-2\\trip', '\\\\server\\share', 'Share'),
    [],
  );
});

test('folderDisplayName returns last segment for POSIX paths', () => {
  assert.equal(folderDisplayName('/trip/day1'), 'day1');
  assert.equal(folderDisplayName('/trip'), 'trip');
});

test('folderDisplayName handles trailing slashes', () => {
  assert.equal(folderDisplayName('/trip/day1/'), 'day1');
  assert.equal(folderDisplayName('/trip/day1//'), 'day1');
});

test('folderDisplayName handles Windows paths', () => {
  assert.equal(folderDisplayName('C:\\Shoot\\Day1'), 'Day1');
  assert.equal(folderDisplayName('C:\\Shoot\\Day1\\'), 'Day1');
  assert.equal(folderDisplayName('C:/Shoot/Day1'), 'Day1');
});

test('folderDisplayName handles root paths', () => {
  assert.equal(folderDisplayName('/'), '/');
  assert.equal(folderDisplayName(''), '');
});

test('shortenFolderPath returns empty for blank input', () => {
  assert.equal(shortenFolderPath(''), '');
  assert.equal(shortenFolderPath('   '), '');
});

test('shortenFolderPath collapses Linux and macOS home prefixes', () => {
  assert.equal(
    shortenFolderPath('/home/user/Pictures/trip'),
    '~/Pictures/trip',
  );
  assert.equal(shortenFolderPath('/home/user'), '~');
  assert.equal(shortenFolderPath('/home/user/'), '~');
  assert.equal(
    shortenFolderPath('/home/user/Pictures/trip/'),
    '~/Pictures/trip',
  );
  assert.equal(
    shortenFolderPath('/Users/user/Pictures/trip'),
    '~/Pictures/trip',
  );
  assert.equal(shortenFolderPath('/Users/user'), '~');
});

test('shortenFolderPath collapses Windows home prefixes case-insensitively', () => {
  assert.equal(
    shortenFolderPath('C:\\Users\\user\\Pictures\\trip'),
    '~/Pictures/trip',
  );
  assert.equal(
    shortenFolderPath('C:/Users/user/Pictures/trip'),
    '~/Pictures/trip',
  );
  assert.equal(
    shortenFolderPath('c:\\users\\user\\Pictures\\trip'),
    '~/Pictures/trip',
  );
  assert.equal(shortenFolderPath('C:\\Users\\user'), '~');
});

test('shortenFolderPath preserves drives and UNC prefixes when short', () => {
  assert.equal(shortenFolderPath('C:\\Shoot\\Day1'), 'C:/Shoot/Day1');
  assert.equal(
    shortenFolderPath('\\\\server\\share\\trip\\day1'),
    '//server/share/trip/day1',
  );
  assert.equal(shortenFolderPath('/Volumes/CARD/DCIM'), '/Volumes/CARD/DCIM');
});

test('shortenFolderPath shows shoot-root relative paths', () => {
  assert.equal(
    shortenFolderPath('/home/user/marriage/ENGAGEMENT', {
      rootPath: '/home/user/marriage',
    }),
    'marriage/ENGAGEMENT',
  );
  assert.equal(
    shortenFolderPath('/home/user/marriage', {
      rootPath: '/home/user/marriage',
    }),
    'marriage',
  );
  assert.equal(
    shortenFolderPath('/home/user/marriage/', {
      rootPath: '/home/user/marriage/',
    }),
    'marriage',
  );
  assert.equal(
    shortenFolderPath('C:\\Shoot\\marriage\\ENGAGEMENT\\day1', {
      rootPath: 'C:\\Shoot\\marriage',
    }),
    'marriage/ENGAGEMENT/day1',
  );
});

test('shortenFolderPath falls back to home collapse outside the root', () => {
  assert.equal(
    shortenFolderPath('/home/user/other/trip', {
      rootPath: '/home/user/marriage',
    }),
    '~/other/trip',
  );
  assert.equal(
    shortenFolderPath('/home/user/other/trip', { rootPath: '' }),
    '~/other/trip',
  );
  assert.equal(
    shortenFolderPath('/home/user/other/trip', { rootPath: null }),
    '~/other/trip',
  );
});

test('shortenFolderPath truncates deeply nested root paths', () => {
  const shortened = shortenFolderPath(
    '/shoot/marriage/alpha/bravo/charlie/delta/echo/foxtrot/golf',
    { rootPath: '/shoot/marriage' },
  );
  assert.equal(shortened, 'marriage/…/foxtrot/golf');
  assert.ok(shortened.length <= 48);
});

test('shortenFolderPath truncates long home and non-home paths', () => {
  const home = shortenFolderPath(
    '/home/user/alpha/bravo/charlie/delta/echo/foxtrot/golf/hotel',
  );
  assert.equal(home, '~/…/golf/hotel');
  assert.ok(home.length <= 48);

  const other = shortenFolderPath(
    '/Volumes/External/alpha/bravo/charlie/delta/echo/foxtrot/golf/hotel',
  );
  assert.equal(other, '…/golf/hotel');
  assert.ok(other.length <= 48);
});

test('shortenFolderPath falls back to the last segment when even two are huge', () => {
  const longA = 'a'.repeat(30);
  const longB = 'b'.repeat(30);
  const home = shortenFolderPath(`/home/user/${longA}/${longB}`);
  assert.equal(home, `~/…/${longB}`);
  assert.ok(home.length <= 48);

  const rooted = shortenFolderPath(`/shoot/marriage/${longA}/${longB}`, {
    rootPath: '/shoot/marriage',
  });
  assert.equal(rooted, `marriage/…/${longB}`);
});

test('shortenFolderPath respects a custom maxLength', () => {
  assert.equal(
    shortenFolderPath('/home/user/alpha/bravo/charlie', {
      maxLength: 20,
    }),
    '~/…/bravo/charlie',
  );
});
