import { writable } from 'svelte/store';

export interface ToastAction {
  label: string;
  run: () => void;
}

export type ToastTone = 'error' | 'info';

export interface ToastMessage {
  id: number;
  message: string;
  action?: ToastAction;
  tone?: ToastTone;
}

let nextId = 1;

function createToastStore() {
  const { subscribe, update } = writable<ToastMessage[]>([]);

  return {
    subscribe,
    show(message: string, action?: ToastAction, tone: ToastTone = 'error') {
      const id = nextId++;
      update((items) => [...items, { id, message, action, tone }].slice(-3));
      if (tone === 'info' && action) {
        setTimeout(() => {
          update((items) => items.filter((item) => item.id !== id));
        }, 10000);
      } else if (!action) {
        setTimeout(() => {
          update((items) => items.filter((item) => item.id !== id));
        }, 8000);
      }
      return id;
    },
    dismiss(id: number) {
      update((items) => items.filter((item) => item.id !== id));
    },
    dismissAll() {
      update(() => []);
    },
  };
}

export const toasts = createToastStore();
