import { invoke } from '@tauri-apps/api/core';
import { get, writable } from 'svelte/store';
import { createKeyedQueue } from '../lib/cull';
import { errorText } from '../lib/errorText';
import { toasts } from './toastStore';
import { syncPhotoXmpIfEnabled } from './xmpStore';
import type { ColorLabel, PhotoMarks } from '../types/photo';

export const minRatingFilter = writable<number>(0);
export const labelFilter = writable<'all' | ColorLabel>('all');

export function labelSwatchClass(label: ColorLabel): string {
  switch (label) {
    case 'red':
      return 'bg-rose-500';
    case 'yellow':
      return 'bg-amber-400';
    case 'green':
      return 'bg-emerald-500';
    case 'blue':
      return 'bg-sky-500';
    case 'purple':
      return 'bg-violet-500';
  }
}

function clampRating(rating: number): number {
  if (!Number.isFinite(rating)) return 0;
  return Math.max(0, Math.min(5, Math.trunc(rating)));
}

function createPhotoMarksStore() {
  const marks = writable<Map<string, PhotoMarks>>(new Map());
  const queue = createKeyedQueue();
  const latestSequence = new Map<string, number>();
  let nextSequence = 0;
  let initialized = false;
  let initializing: Promise<void> | null = null;

  function current(): Map<string, PhotoMarks> {
    return get(marks);
  }

  function writeLocal(path: string, entry: PhotoMarks | undefined) {
    marks.update((map) => {
      const next = new Map(map);
      if (!entry || (entry.rating === 0 && !entry.label)) next.delete(path);
      else next.set(path, entry);
      return next;
    });
  }

  function setRating(path: string, rating: number): Promise<void> {
    const clamped = clampRating(rating);
    const previous = current().get(path);
    const previousCopy = previous ? { ...previous } : undefined;
    const entry: PhotoMarks = {
      path,
      rating: clamped,
      label: previous?.label ?? null,
    };
    const sequence = ++nextSequence;
    latestSequence.set(path, sequence);
    writeLocal(path, entry);
    return queue.enqueue(path, async () => {
      try {
        await invoke('set_photo_rating', { path, rating: clamped });
        void syncPhotoXmpIfEnabled(path);
      } catch (error) {
        toasts.show(`Couldn't update rating. ${errorText(error)}`);
        if (latestSequence.get(path) === sequence) {
          writeLocal(path, previousCopy);
        }
      } finally {
        if (latestSequence.get(path) === sequence) {
          latestSequence.delete(path);
        }
      }
    });
  }

  function setLabel(path: string, label: ColorLabel | null): Promise<void> {
    const previous = current().get(path);
    const previousCopy = previous ? { ...previous } : undefined;
    const entry: PhotoMarks = {
      path,
      rating: previous?.rating ?? 0,
      label,
    };
    const sequence = ++nextSequence;
    latestSequence.set(path, sequence);
    writeLocal(path, entry);
    return queue.enqueue(path, async () => {
      try {
        await invoke('set_photo_label', { path, label });
        void syncPhotoXmpIfEnabled(path);
      } catch (error) {
        toasts.show(`Couldn't update label. ${errorText(error)}`);
        if (latestSequence.get(path) === sequence) {
          writeLocal(path, previousCopy);
        }
      } finally {
        if (latestSequence.get(path) === sequence) {
          latestSequence.delete(path);
        }
      }
    });
  }

  function initialize(): Promise<void> {
    if (initialized) return Promise.resolve();
    if (initializing) return initializing;
    initializing = (async () => {
      try {
        const rows = await invoke<PhotoMarks[]>('get_photo_marks');
        const next = new Map<string, PhotoMarks>();
        for (const row of rows ?? []) {
          if (!row?.path) continue;
          const rating = clampRating(row.rating ?? 0);
          const label = row.label ?? null;
          if (rating === 0 && !label) continue;
          next.set(row.path, { path: row.path, rating, label });
        }
        for (const [pendingPath] of latestSequence) {
          const local = current().get(pendingPath);
          if (local) next.set(pendingPath, local);
          else next.delete(pendingPath);
        }
        marks.set(next);
        initialized = true;
      } catch (error) {
        toasts.show(`Couldn't load ratings and labels. ${errorText(error)}`);
      } finally {
        initializing = null;
      }
    })();
    return initializing;
  }

  return {
    subscribe: marks.subscribe,
    initialize,
    refresh(): Promise<void> {
      initialized = false;
      return initialize();
    },
    setRating,
    setLabel,
    toggleLabel(path: string, label: ColorLabel): Promise<void> {
      const currentLabel = current().get(path)?.label ?? null;
      return setLabel(path, currentLabel === label ? null : label);
    },
  };
}

export const photoMarks = createPhotoMarksStore();
