/**
 * Format a byte count compactly (decimal units, one decimal place).
 * Non-finite or non-positive values render as `0 B`.
 */
export function formatBytesCompact(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1_000) return `${Math.floor(safe)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'] as const;
  let value = safe / 1_000;
  let unitIndex = 0;
  while (value >= 1_000 && unitIndex < units.length - 1) {
    value /= 1_000;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}
