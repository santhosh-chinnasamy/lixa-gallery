import type { CullFlag } from './cull';

export type CullFlagChange = {
  path: string;
  previous: CullFlag;
  next: CullFlag;
};

export type CullHistoryEntry = {
  label?: string;
  changes: CullFlagChange[];
};

export interface CullHistory {
  record(changes: CullFlagChange[], label?: string): boolean;
  undo(): CullHistoryEntry | null;
  redo(): CullHistoryEntry | null;
  canUndo(): boolean;
  canRedo(): boolean;
  clear(): void;
}

export function createCullHistory(limit = 200): CullHistory {
  const undoStack: CullHistoryEntry[] = [];
  const redoStack: CullHistoryEntry[] = [];
  const maxLength = Math.max(1, Math.floor(limit));

  return {
    record(changes: CullFlagChange[], label?: string): boolean {
      const effective = changes.filter(
        (change) => change.previous !== change.next,
      );
      if (effective.length === 0) return false;

      const entry: CullHistoryEntry =
        label === undefined
          ? { changes: effective }
          : { label, changes: effective };
      undoStack.push(entry);
      while (undoStack.length > maxLength) {
        undoStack.shift();
      }
      redoStack.length = 0;
      return true;
    },

    undo(): CullHistoryEntry | null {
      const entry = undoStack.pop();
      if (!entry) return null;
      redoStack.push(entry);
      return entry;
    },

    redo(): CullHistoryEntry | null {
      const entry = redoStack.pop();
      if (!entry) return null;
      undoStack.push(entry);
      return entry;
    },

    canUndo(): boolean {
      return undoStack.length > 0;
    },

    canRedo(): boolean {
      return redoStack.length > 0;
    },

    clear(): void {
      undoStack.length = 0;
      redoStack.length = 0;
    },
  };
}
