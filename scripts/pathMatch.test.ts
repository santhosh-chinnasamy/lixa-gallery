import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  folderDisplayName,
  isPathInsideFolder,
  normalizePathForCompare,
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
