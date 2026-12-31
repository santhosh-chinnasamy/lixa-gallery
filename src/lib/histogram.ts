import { invoke } from '@tauri-apps/api/core';
// Type-only import: erased at runtime, so Node tests stay DOM-free.
import type { EChartsOption } from 'echarts';
import type { HistogramData } from '../types/photo';

/** Packed clipping value for a pixel with no clipped channel. */
export const CLIP_NONE = 0;
/** Packed clipping value for a pixel with at least one channel at 255. */
export const CLIP_HIGHLIGHT = 1;
/** Packed clipping value for a pixel with all channels at 0. */
export const CLIP_SHADOW = 2;

/**
 * Stroke colours for the overlaid curves. Kept as `rgba(...)` strings so
 * Svelte components never need hardcoded hex literals.
 */
export const CHANNEL_COLORS = {
  luma: 'rgba(229, 231, 235, 0.92)',
  r: 'rgba(239, 68, 68, 0.85)',
  g: 'rgba(34, 197, 94, 0.85)',
  b: 'rgba(59, 130, 246, 0.85)',
} as const;

/** Marker painted on clipped highlights (`rgba(239, 68, 68, 190)`). */
export const HIGHLIGHT_MARKER_RGBA: readonly [number, number, number, number] =
  [239, 68, 68, 190];

/** Marker painted on clipped shadows (`rgba(59, 130, 246, 190)`). */
export const SHADOW_MARKER_RGBA: readonly [number, number, number, number] = [
  59, 130, 246, 190,
];

/** Fetch the RGB + luminance histogram for one photo from the Rust backend. */
export async function fetchPhotoHistogram(
  path: string,
): Promise<HistogramData> {
  return await invoke<HistogramData>('get_photo_histogram', { path });
}

function toFiniteBin(bin: number): number {
  return Number.isFinite(bin) && bin > 0 ? bin : 0;
}

/**
 * Scale bins into `0..1` by their peak. Empty or all-zero input stays flat at
 * zero so callers can render a baseline instead of dividing by zero.
 */
export function normalizeBins(bins: readonly number[]): number[] {
  if (bins.length === 0) return [];
  const values = bins.map(toFiniteBin);
  const peak = values.reduce((max, value) => Math.max(max, value), 0);
  if (peak <= 0) return values.map(() => 0);
  return values.map((value) => value / peak);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

const HISTOGRAM_BIN_COUNT = 256;

/**
 * Pad/truncate raw bins to the fixed 8-bit histogram width (`0..255`).
 * Non-finite and negative bins clamp to zero, so malformed or empty input
 * renders a flat baseline instead of producing `NaN` points.
 */
function padBinsToHistogram(
  bins: readonly number[] | null | undefined,
): number[] {
  const values = (bins ?? []).slice(0, HISTOGRAM_BIN_COUNT).map(toFiniteBin);
  return Array.from({ length: HISTOGRAM_BIN_COUNT }, (_, index) =>
    index < values.length ? values[index] : 0,
  );
}

/**
 * Build the pure ECharts option for a histogram.
 *
 * Each channel is normalized by its own peak into `0..1` (preserving the
 * previous SVG rendering), while the tooltip reports the raw per-bin counts.
 * The caller registers the tree-shaken chart/components and passes this
 * option to `setOption`; this module stays DOM-free and Node-testable.
 */
export function buildHistogramOption(data: HistogramData): EChartsOption {
  const rawByChannel = {
    luma: padBinsToHistogram(data.luma),
    r: padBinsToHistogram(data.r),
    g: padBinsToHistogram(data.g),
    b: padBinsToHistogram(data.b),
  };

  return {
    animation: false,
    grid: { left: 0, right: 0, top: 2, bottom: 0 },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: 'rgba(24, 24, 27, 0.92)',
      borderWidth: 0,
      padding: [4, 8],
      textStyle: { color: CHANNEL_COLORS.luma, fontSize: 11 },
      axisPointer: {
        type: 'line',
        lineStyle: { color: 'rgba(229, 231, 235, 0.35)', width: 1 },
      },
      formatter: (params) => {
        const entries = Array.isArray(params) ? params : [params];
        const firstIndex = entries[0]?.dataIndex;
        const bin =
          typeof firstIndex === 'number' && Number.isFinite(firstIndex)
            ? Math.min(
                HISTOGRAM_BIN_COUNT - 1,
                Math.max(0, Math.trunc(firstIndex)),
              )
            : 0;
        const lines = entries.map((entry) => {
          const channel = entry.seriesName as keyof typeof rawByChannel;
          const count =
            channel in rawByChannel ? rawByChannel[channel][bin] : 0;
          return `${entry.seriesName ?? ''}: ${count ?? 0}`;
        });
        return [`${bin}`, ...lines].join('<br/>');
      },
    },
    xAxis: {
      type: 'category',
      boundaryGap: false,
      data: Array.from({ length: HISTOGRAM_BIN_COUNT }, (_, index) => index),
      axisLabel: { show: false },
      axisTick: { show: false },
      axisLine: { show: false },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max: 1,
      axisLabel: { show: false },
      axisTick: { show: false },
      axisLine: { show: false },
      splitLine: { show: false },
    },
    series: [
      {
        name: 'luma',
        type: 'line',
        data: normalizeBins(rawByChannel.luma),
        symbol: 'none',
        smooth: false,
        lineStyle: { color: CHANNEL_COLORS.luma, width: 1 },
        itemStyle: { color: CHANNEL_COLORS.luma },
        areaStyle: { color: CHANNEL_COLORS.luma, opacity: 0.18 },
        emphasis: { disabled: true },
      },
      {
        name: 'r',
        type: 'line',
        data: normalizeBins(rawByChannel.r),
        symbol: 'none',
        smooth: false,
        lineStyle: { color: CHANNEL_COLORS.r, width: 1 },
        itemStyle: { color: CHANNEL_COLORS.r },
        areaStyle: { color: CHANNEL_COLORS.r, opacity: 0.22 },
        emphasis: { disabled: true },
      },
      {
        name: 'g',
        type: 'line',
        data: normalizeBins(rawByChannel.g),
        symbol: 'none',
        smooth: false,
        lineStyle: { color: CHANNEL_COLORS.g, width: 1 },
        itemStyle: { color: CHANNEL_COLORS.g },
        areaStyle: { color: CHANNEL_COLORS.g, opacity: 0.22 },
        emphasis: { disabled: true },
      },
      {
        name: 'b',
        type: 'line',
        data: normalizeBins(rawByChannel.b),
        symbol: 'none',
        smooth: false,
        lineStyle: { color: CHANNEL_COLORS.b, width: 1 },
        itemStyle: { color: CHANNEL_COLORS.b },
        areaStyle: { color: CHANNEL_COLORS.b, opacity: 0.22 },
        emphasis: { disabled: true },
      },
    ],
  };
}

/**
 * Render a clipping percentage for tabular readouts (`1.4%`). Non-finite and
 * negative input clamps to `0.0%`; values above 100 clamp to `100.0%`.
 */
export function formatClipPct(pct: number): string {
  const safe = Number.isFinite(pct) ? clamp(pct, 0, 100) : 0;
  return `${safe.toFixed(1)}%`;
}

export type DecodedClippingMask = {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
};

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

/**
 * Decode the binary clipping mask returned by `get_photo_clipping_mask`.
 *
 * The payload is an 8-byte little-endian width/height header followed by the
 * 2-bit-per-pixel packed mask (pixel `i` at byte `i / 4`, shift
 * `(i % 4) * 2`). Returns `null` for truncated or malformed payloads.
 */
export function decodeClippingMask(
  bytes: ArrayBuffer | Uint8Array,
): DecodedClippingMask | null {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength < 8) return null;

  const width = readUint32LE(view, 0);
  const height = readUint32LE(view, 4);
  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount)) return null;

  const expectedLength = 8 + Math.ceil(pixelCount / 4);
  if (view.byteLength !== expectedLength) return null;

  const mask = view.subarray(8);
  const rgba = new Uint8ClampedArray(pixelCount * 4);
  const [highlightR, highlightG, highlightB, highlightA] =
    HIGHLIGHT_MARKER_RGBA;
  const [shadowR, shadowG, shadowB, shadowA] = SHADOW_MARKER_RGBA;

  for (let index = 0; index < pixelCount; index += 1) {
    const value = (mask[index >> 2] >> ((index & 3) * 2)) & 0x03;
    const offset = index * 4;
    if (value === CLIP_HIGHLIGHT) {
      rgba[offset] = highlightR;
      rgba[offset + 1] = highlightG;
      rgba[offset + 2] = highlightB;
      rgba[offset + 3] = highlightA;
    } else if (value === CLIP_SHADOW) {
      rgba[offset] = shadowR;
      rgba[offset + 1] = shadowG;
      rgba[offset + 2] = shadowB;
      rgba[offset + 3] = shadowA;
    }
  }

  return { width, height, rgba };
}

/** Fetch and decode the clipping mask for one photo from the Rust backend. */
export async function fetchPhotoClippingMask(
  path: string,
): Promise<DecodedClippingMask> {
  const bytes = await invoke<ArrayBuffer | Uint8Array>(
    'get_photo_clipping_mask',
    { path },
  );
  const decoded = decodeClippingMask(bytes);
  if (!decoded) {
    throw new Error('Invalid clipping mask payload');
  }
  return decoded;
}
