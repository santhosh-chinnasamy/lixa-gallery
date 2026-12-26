import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCullHistory } from '../src/lib/cullHistory.ts';

test('records a single change and undoes/redoes it', () => {
  const history = createCullHistory();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);

  const change = {
    path: '/trip/a.jpg',
    previous: 'unflagged' as const,
    next: 'picked' as const,
  };
  assert.equal(history.record([change]), true);
  assert.equal(history.canUndo(), true);
  assert.equal(history.canRedo(), false);

  const undone = history.undo();
  assert.deepEqual(undone, { changes: [change] });
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), true);

  const redone = history.redo();
  assert.deepEqual(redone, { changes: [change] });
  assert.equal(history.canUndo(), true);
  assert.equal(history.canRedo(), false);
});

test('bulk Clear All snapshot restores every picked photo', () => {
  const history = createCullHistory();
  const paths = ['/trip/a.jpg', '/trip/b.jpg', '/trip/c.jpg'];
  const changes = paths.map((path) => ({
    path,
    previous: 'picked' as const,
    next: 'unflagged' as const,
  }));

  assert.equal(history.record(changes, 'clear all picks'), true);
  const undone = history.undo();
  assert.equal(undone?.label, 'clear all picks');
  assert.equal(undone?.changes.length, 3);
  assert.deepEqual(
    undone?.changes.map((change) => change.previous),
    ['picked', 'picked', 'picked'],
  );

  const redone = history.redo();
  assert.equal(redone?.label, 'clear all picks');
  assert.deepEqual(
    redone?.changes.map((change) => change.next),
    ['unflagged', 'unflagged', 'unflagged'],
  );
});

test('filters out no-op changes and ignores empty records', () => {
  const history = createCullHistory();
  assert.equal(
    history.record([
      { path: '/trip/a.jpg', previous: 'picked', next: 'picked' },
    ]),
    false,
  );
  assert.equal(history.record([]), false);
  assert.equal(history.canUndo(), false);

  assert.equal(
    history.record([
      { path: '/trip/a.jpg', previous: 'picked', next: 'picked' },
      { path: '/trip/b.jpg', previous: 'unflagged', next: 'rejected' },
    ]),
    true,
  );
  const undone = history.undo();
  assert.equal(undone?.changes.length, 1);
  assert.equal(undone?.changes[0].path, '/trip/b.jpg');
});

test('recording a new change clears the redo stack', () => {
  const history = createCullHistory();
  history.record([
    { path: '/trip/a.jpg', previous: 'unflagged', next: 'picked' },
  ]);
  assert.ok(history.undo());
  assert.equal(history.canRedo(), true);

  history.record([
    { path: '/trip/b.jpg', previous: 'unflagged', next: 'rejected' },
  ]);
  assert.equal(history.canRedo(), false);
  assert.equal(history.redo(), null);
});

test('evicts oldest entries beyond the stack limit', () => {
  const history = createCullHistory(3);
  for (let index = 0; index < 5; index++) {
    history.record(
      [{ path: `/trip/${index}.jpg`, previous: 'unflagged', next: 'picked' }],
      `change-${index}`,
    );
  }

  const labels: string[] = [];
  let entry = history.undo();
  while (entry) {
    labels.push(entry.label ?? '');
    entry = history.undo();
  }
  assert.deepEqual(labels, ['change-4', 'change-3', 'change-2']);
  assert.equal(history.canUndo(), false);
});

test('undo and redo return null when stacks are empty', () => {
  const history = createCullHistory();
  assert.equal(history.undo(), null);
  assert.equal(history.redo(), null);
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
});

test('clear empties both stacks', () => {
  const history = createCullHistory();
  history.record([
    { path: '/trip/a.jpg', previous: 'unflagged', next: 'picked' },
  ]);
  history.undo();
  assert.equal(history.canRedo(), true);
  history.clear();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
});
