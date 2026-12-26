export type CullFlag = 'unflagged' | 'picked' | 'rejected';
export type CullAction = 'pick' | 'reject' | 'unflag';

export interface PhotoCullState {
  path: string;
  flag: CullFlag;
}

/** One flag per photo. Pick and reject toggle off when pressed again unless
 * `toggle` is false, in which case the action is set-only. */
export function flagAfterAction(
  current: CullFlag,
  action: CullAction,
  options?: { toggle?: boolean },
): CullFlag {
  if (action === 'unflag') return 'unflagged';
  const toggle = options?.toggle ?? true;
  if (action === 'pick') {
    return !toggle || current !== 'picked' ? 'picked' : 'unflagged';
  }
  return !toggle || current !== 'rejected' ? 'rejected' : 'unflagged';
}

export interface KeyedQueue {
  enqueue<T>(key: string, task: () => Promise<T> | T): Promise<T>;
}

/** Serializes async work per key while allowing different keys to run
 * concurrently. Tasks for the same key run in strict FIFO order. */
export function createKeyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<void>>();

  return {
    enqueue<T>(key: string, task: () => Promise<T> | T): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(() => task());
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
  };
}
