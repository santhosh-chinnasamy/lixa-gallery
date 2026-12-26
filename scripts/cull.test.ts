import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createKeyedQueue,
  flagAfterAction,
  type CullFlag,
} from '../src/lib/cull.ts';

test('flagAfterAction toggles pick and reject by default', () => {
  assert.equal(flagAfterAction('unflagged', 'pick'), 'picked');
  assert.equal(flagAfterAction('picked', 'pick'), 'unflagged');
  assert.equal(flagAfterAction('rejected', 'pick'), 'picked');

  assert.equal(flagAfterAction('unflagged', 'reject'), 'rejected');
  assert.equal(flagAfterAction('rejected', 'reject'), 'unflagged');
  assert.equal(flagAfterAction('picked', 'reject'), 'rejected');

  assert.equal(flagAfterAction('picked', 'unflag'), 'unflagged');
  assert.equal(flagAfterAction('rejected', 'unflag'), 'unflagged');
});

test('flagAfterAction is set-only when toggle is false', () => {
  const flags: CullFlag[] = ['unflagged', 'picked', 'rejected'];
  for (const current of flags) {
    assert.equal(flagAfterAction(current, 'pick', { toggle: false }), 'picked');
    assert.equal(
      flagAfterAction(current, 'reject', { toggle: false }),
      'rejected',
    );
    assert.equal(
      flagAfterAction(current, 'unflag', { toggle: false }),
      'unflagged',
    );
  }
});

test('createKeyedQueue serializes work for the same key in FIFO order', async () => {
  const queue = createKeyedQueue();
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = queue.enqueue('photo-a', async () => {
    order.push('start-1');
    await firstBlocked;
    order.push('end-1');
  });
  const second = queue.enqueue('photo-a', async () => {
    order.push('start-2');
  });
  const third = queue.enqueue('photo-a', () => {
    order.push('run-3');
  });

  await Promise.resolve();
  assert.deepEqual(order, ['start-1']);

  releaseFirst();
  await Promise.all([first, second, third]);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'run-3']);
});

test('createKeyedQueue runs different keys concurrently', async () => {
  const queue = createKeyedQueue();
  const order: string[] = [];
  let releaseA!: () => void;
  const blockA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });

  const a = queue.enqueue('a', async () => {
    order.push('a-start');
    await blockA;
    order.push('a-end');
  });
  const b = queue.enqueue('b', () => {
    order.push('b-run');
  });

  await b;
  assert.deepEqual(order, ['a-start', 'b-run']);

  releaseA();
  await a;
  assert.deepEqual(order, ['a-start', 'b-run', 'a-end']);
});

test('createKeyedQueue continues with later tasks after a failure', async () => {
  const queue = createKeyedQueue();
  const order: string[] = [];

  const failed = queue.enqueue('a', () => {
    order.push('fail');
    throw new Error('boom');
  });
  const next = queue.enqueue('a', () => {
    order.push('next');
  });

  await assert.rejects(failed, /boom/);
  await next;
  assert.deepEqual(order, ['fail', 'next']);
});
