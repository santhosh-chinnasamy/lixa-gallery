import { writable } from 'svelte/store';

export const sourceStatus = writable<{ path: string; reason: string } | null>(
  null,
);

export function parseSourceUnavailableError(
  error: unknown,
): { path: string; reason: string } | null {
  const text =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : null;
  if (!text) return null;

  const match = /^Source unavailable \((.*?)\):\s*(.+)$/s.exec(text.trim());
  if (!match) return null;

  const path = match[1].trim();
  const reason = match[2].trim();
  if (!path || !reason) return null;

  return { path, reason };
}

export function setSourceUnavailable(status: {
  path: string;
  reason: string;
}): void {
  sourceStatus.set(status);
}

export function clearSourceUnavailable(): void {
  sourceStatus.set(null);
}
