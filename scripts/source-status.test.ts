import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from 'svelte/store';
import {
  clearSourceUnavailable,
  parseSourceUnavailableError,
  setSourceUnavailable,
  sourceStatus,
} from '../src/stores/sourceStatusStore.ts';

test('parseSourceUnavailableError parses the exact backend format', () => {
  assert.deepEqual(
    parseSourceUnavailableError(
      'Source unavailable (/Volumes/Card): device gone',
    ),
    { path: '/Volumes/Card', reason: 'device gone' },
  );
});

test('parseSourceUnavailableError handles Error instances', () => {
  assert.deepEqual(
    parseSourceUnavailableError(
      new Error('Source unavailable (/Volumes/Card): device gone'),
    ),
    { path: '/Volumes/Card', reason: 'device gone' },
  );
});

test('parseSourceUnavailableError handles paths with colons and spaces', () => {
  assert.deepEqual(
    parseSourceUnavailableError(
      'Source unavailable (C:\\My Photos: Card): device gone: not mounted',
    ),
    {
      path: 'C:\\My Photos: Card',
      reason: 'device gone: not mounted',
    },
  );
  assert.deepEqual(
    parseSourceUnavailableError(
      'Source unavailable (/Volumes/My Card: backup): device disconnected',
    ),
    {
      path: '/Volumes/My Card: backup',
      reason: 'device disconnected',
    },
  );
});

test('parseSourceUnavailableError trims surrounding whitespace', () => {
  assert.deepEqual(
    parseSourceUnavailableError(
      '  Source unavailable (/Volumes/Card): device gone  ',
    ),
    { path: '/Volumes/Card', reason: 'device gone' },
  );
});

test('parseSourceUnavailableError ignores empty and unrelated errors', () => {
  assert.equal(parseSourceUnavailableError(''), null);
  assert.equal(parseSourceUnavailableError('   '), null);
  assert.equal(parseSourceUnavailableError(new Error('')), null);
  assert.equal(
    parseSourceUnavailableError('IO error: Permission denied (os error 13)'),
    null,
  );
  assert.equal(parseSourceUnavailableError('Source unavailable'), null);
  assert.equal(parseSourceUnavailableError('Source unavailable (/path)'), null);
  assert.equal(
    parseSourceUnavailableError('Source unavailable (/path):'),
    null,
  );
  assert.equal(
    parseSourceUnavailableError('Source unavailable (/path):   '),
    null,
  );
  assert.equal(
    parseSourceUnavailableError('Source unavailable (): device gone'),
    null,
  );
});

test('parseSourceUnavailableError ignores null and undefined', () => {
  assert.equal(parseSourceUnavailableError(null), null);
  assert.equal(parseSourceUnavailableError(undefined), null);
});

test('sourceStatus helpers set and clear the unavailable source', () => {
  clearSourceUnavailable();
  assert.equal(get(sourceStatus), null);

  setSourceUnavailable({ path: '/Volumes/Card', reason: 'device gone' });
  assert.deepEqual(get(sourceStatus), {
    path: '/Volumes/Card',
    reason: 'device gone',
  });

  clearSourceUnavailable();
  assert.equal(get(sourceStatus), null);
});
