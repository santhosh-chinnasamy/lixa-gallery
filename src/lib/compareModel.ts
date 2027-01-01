import type { PhotoMetadata } from '../types/photo';
import type { PhotoGroup } from './photoGroups';
// Node's native TypeScript test runner requires an explicit .ts specifier;
// the bundler and Svelte compiler resolve the same module either way.
// @ts-ignore TS5097: allowImportingTsExtensions is not enabled in tsconfig.
import { captureTimestampMs } from './photoGroups.ts';
// @ts-ignore TS5097: allowImportingTsExtensions is not enabled in tsconfig.
import { clampPanOffsets, zoomTowardPoint } from './viewerZoom.ts';

export type CompareMode = 'compare' | 'duel' | 'fourup';

export interface CompareDelta {
  timeDeltaLabel: string | null;
  evDeltaLabel: string | null;
  sizeDeltaLabel: string | null;
}

export interface NormalizedPan {
  x: number;
  y: number;
}

export interface FourUpPage {
  page: PhotoMetadata[];
  pageIndex: number;
  pageCount: number;
  shownStart: number;
  shownEnd: number;
  remaining: number;
}

export interface InitialCompareSelection {
  photos: PhotoMetadata[];
  leftIndex: number;
  rightIndex: number;
}

const FOUR_UP_PAGE_SIZE = 4;
const UNICODE_MINUS = '\u2212';
const BYTES_PER_DECIMAL_MB = 1_000_000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_YEAR = 365 * SECONDS_PER_DAY;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function avoidNegativeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function signedLabel(value: number, decimals: number, suffix: string): string {
  const formatted = Math.abs(value).toFixed(decimals);
  if (Number(formatted) === 0) return `${formatted}${suffix}`;
  const sign = value < 0 ? UNICODE_MINUS : '+';
  return `${sign}${formatted}${suffix}`;
}

function finiteBytes(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

function totalBytes(photo: PhotoMetadata): number {
  return finiteBytes(photo.metadata.size) + finiteBytes(photo.sidecar_size);
}

export function compactStackProgress(
  pickedCount: number,
  rejectedCount: number,
): string | null {
  const picked =
    Number.isFinite(pickedCount) && pickedCount > 0 ? pickedCount : 0;
  const rejected =
    Number.isFinite(rejectedCount) && rejectedCount > 0 ? rejectedCount : 0;
  if (picked <= 0 && rejected <= 0) return null;
  const parts: string[] = [];
  if (picked > 0) parts.push(`${picked}P`);
  if (rejected > 0) parts.push(`${rejected}X`);
  return parts.join(' ');
}

export function formatDecimalMb(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return `${(safe / BYTES_PER_DECIMAL_MB).toFixed(1)} MB`;
}

export function formatCompactSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1_000) return `${safe} B`;
  if (safe < 1_000_000) return `${(safe / 1_000).toFixed(1)} KB`;
  if (safe < 1_000_000_000) return `${(safe / 1_000_000).toFixed(1)} MB`;
  return `${(safe / 1_000_000_000).toFixed(2)} GB`;
}

function signedDurationLabel(seconds: number): string {
  const abs = Math.abs(seconds);
  if (abs < 10) return signedLabel(seconds, 2, 's');
  if (abs < 60) return signedLabel(seconds, 1, 's');

  const totalSeconds = Math.round(abs);
  const sign = seconds < 0 ? UNICODE_MINUS : '+';

  if (abs < SECONDS_PER_HOUR) {
    const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
    const secs = totalSeconds % SECONDS_PER_MINUTE;
    const magnitude = secs === 0 ? `${minutes}m` : `${minutes}m ${secs}s`;
    return `${sign}${magnitude}`;
  }
  if (abs < SECONDS_PER_DAY) {
    const totalMinutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    const magnitude = minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
    return `${sign}${magnitude}`;
  }
  if (abs < SECONDS_PER_YEAR) {
    const totalHours = Math.floor(totalSeconds / SECONDS_PER_HOUR);
    const days = Math.floor(totalHours / 24);
    const hours = totalHours % 24;
    const magnitude = hours === 0 ? `${days}d` : `${days}d ${hours}h`;
    return `${sign}${magnitude}`;
  }
  return signedLabel(seconds / SECONDS_PER_YEAR, 1, 'y');
}

function signedSizeDeltaLabel(deltaBytes: number): string {
  if (deltaBytes === 0) return '0 B';
  const abs = Math.abs(deltaBytes);
  const sign = deltaBytes < 0 ? UNICODE_MINUS : '+';
  if (abs < 1_000) return `${sign}${abs} B`;
  if (abs < 1_000_000) return `${sign}${(abs / 1_000).toFixed(1)} KB`;
  return `${sign}${(abs / 1_000_000).toFixed(1)} MB`;
}

export function buildCompareDelta(
  a: PhotoMetadata,
  b: PhotoMetadata,
): CompareDelta {
  let timeDeltaLabel: string | null = null;
  const aTime = captureTimestampMs(a);
  const bTime = captureTimestampMs(b);
  if (aTime !== null && bTime !== null) {
    timeDeltaLabel = signedDurationLabel((bTime - aTime) / 1000);
  }

  let evDeltaLabel: string | null = null;
  const aBias = a.exif?.exposure_bias_ev;
  const bBias = b.exif?.exposure_bias_ev;
  if (
    typeof aBias === 'number' &&
    Number.isFinite(aBias) &&
    typeof bBias === 'number' &&
    Number.isFinite(bBias)
  ) {
    evDeltaLabel = signedLabel(bBias - aBias, 1, ' EV');
  }

  let sizeDeltaLabel: string | null = null;
  const aBytes = totalBytes(a);
  const bBytes = totalBytes(b);
  if (!(aBytes === 0 && bBytes === 0)) {
    sizeDeltaLabel = signedSizeDeltaLabel(bBytes - aBytes);
  }

  return { timeDeltaLabel, evDeltaLabel, sizeDeltaLabel };
}

export function offsetToNormalizedPan(
  offsetX: number,
  offsetY: number,
  renderedW: number,
  renderedH: number,
  scale: number,
  boxW: number,
  boxH: number,
): NormalizedPan {
  const maxX = Math.max(0, (renderedW * scale - boxW) / 2);
  const maxY = Math.max(0, (renderedH * scale - boxH) / 2);
  const x = maxX === 0 ? 0 : avoidNegativeZero(clamp(offsetX / maxX, -1, 1));
  const y = maxY === 0 ? 0 : avoidNegativeZero(clamp(offsetY / maxY, -1, 1));
  return { x, y };
}

export function normalizedPanToOffset(
  pan: NormalizedPan,
  renderedW: number,
  renderedH: number,
  scale: number,
  boxW: number,
  boxH: number,
): { offsetX: number; offsetY: number } {
  const maxX = Math.max(0, (renderedW * scale - boxW) / 2);
  const maxY = Math.max(0, (renderedH * scale - boxH) / 2);
  const offsetX =
    maxX === 0 ? 0 : avoidNegativeZero(clamp(pan.x * maxX, -maxX, maxX));
  const offsetY =
    maxY === 0 ? 0 : avoidNegativeZero(clamp(pan.y * maxY, -maxY, maxY));
  return { offsetX, offsetY };
}

export function zoomPanTowardPoint(
  currentScale: number,
  targetScale: number,
  currentPan: NormalizedPan,
  renderedW: number,
  renderedH: number,
  boxW: number,
  boxH: number,
  pointerRelX: number,
  pointerRelY: number,
): NormalizedPan {
  if (
    targetScale <= 1.001 ||
    renderedW <= 0 ||
    renderedH <= 0 ||
    boxW <= 0 ||
    boxH <= 0
  ) {
    return { x: 0, y: 0 };
  }
  const current = normalizedPanToOffset(
    currentPan,
    renderedW,
    renderedH,
    currentScale,
    boxW,
    boxH,
  );
  const moved = zoomTowardPoint(
    currentScale,
    targetScale,
    current.offsetX,
    current.offsetY,
    pointerRelX,
    pointerRelY,
  );
  const bounded = clampPanOffsets(
    moved.offsetX,
    moved.offsetY,
    renderedW,
    renderedH,
    targetScale,
    boxW,
    boxH,
  );
  return offsetToNormalizedPan(
    bounded.offsetX,
    bounded.offsetY,
    renderedW,
    renderedH,
    targetScale,
    boxW,
    boxH,
  );
}

export function buildFourUpPage(
  members: readonly PhotoMetadata[],
  requestedPage: number,
): FourUpPage {
  if (members.length === 0) {
    return {
      page: [],
      pageIndex: 0,
      pageCount: 0,
      shownStart: 0,
      shownEnd: 0,
      remaining: 0,
    };
  }

  const pageCount = Math.ceil(members.length / FOUR_UP_PAGE_SIZE);
  const normalizedRequest = Number.isFinite(requestedPage)
    ? Math.trunc(requestedPage)
    : 0;
  const pageIndex = clamp(normalizedRequest, 0, pageCount - 1);
  const pageStart = pageIndex * FOUR_UP_PAGE_SIZE;
  const page = members.slice(pageStart, pageStart + FOUR_UP_PAGE_SIZE);
  const shownStart = pageStart + 1;
  const shownEnd = shownStart + page.length - 1;
  const remaining = members.length - page.length;
  return { page, pageIndex, pageCount, shownStart, shownEnd, remaining };
}

export function initialCompareSelection(
  activePhoto: PhotoMetadata,
  group: PhotoGroup | null,
  visiblePhotos: readonly PhotoMetadata[],
): InitialCompareSelection {
  if (group && group.members.length >= 2) {
    const photos = group.members.slice();
    const found = photos.findIndex((photo) => photo.path === activePhoto.path);
    const leftIndex = found >= 0 ? found : 0;
    const rightIndex =
      leftIndex + 1 < photos.length ? leftIndex + 1 : leftIndex - 1;
    return { photos, leftIndex, rightIndex };
  }

  if (visiblePhotos.length >= 2) {
    const photos = visiblePhotos.slice();
    const found = photos.findIndex((photo) => photo.path === activePhoto.path);
    const leftIndex = found >= 0 ? found : 0;
    const rightIndex =
      leftIndex + 1 < photos.length
        ? leftIndex + 1
        : Math.max(0, leftIndex - 1);
    return { photos, leftIndex, rightIndex };
  }

  return { photos: [activePhoto], leftIndex: 0, rightIndex: 0 };
}

export function nextSlotIndex(
  current: number,
  other: number,
  delta: number,
  length: number,
): number {
  if (length <= 0) return 0;
  const step = delta > 0 ? 1 : delta < 0 ? -1 : 0;
  if (step === 0) return clamp(current, 0, length - 1);

  let next = current;
  for (let attempt = 0; attempt < length; attempt += 1) {
    next = (((next + step) % length) + length) % length;
    if (length <= 2 || next !== other) return next;
  }
  return current;
}
