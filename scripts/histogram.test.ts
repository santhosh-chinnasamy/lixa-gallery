import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildHistogramOption,
  CHANNEL_COLORS,
  CLIP_HIGHLIGHT,
  CLIP_NONE,
  CLIP_SHADOW,
  decodeClippingMask,
  formatClipPct,
  HIGHLIGHT_MARKER_RGBA,
  normalizeBins,
  SHADOW_MARKER_RGBA,
} from '../src/lib/histogram.ts';
import type { HistogramData } from '../src/types/photo.ts';

function encodeMask(
  width: number,
  height: number,
  values: readonly number[],
): Uint8Array {
  const bytes = new Uint8Array(8 + Math.ceil(values.length / 4));
  const view = new DataView(bytes.buffer);
  view.setUint32(0, width, true);
  view.setUint32(4, height, true);
  values.forEach((value, index) => {
    bytes[8 + (index >> 2)] |= value << ((index & 3) * 2);
  });
  return bytes;
}

test('normalizeBins scales bins to the peak', () => {
  assert.deepEqual(normalizeBins([0, 5, 10]), [0, 0.5, 1]);
  assert.deepEqual(normalizeBins([4]), [1]);
  assert.deepEqual(normalizeBins([10, 20, 5]), [0.5, 1, 0.25]);
});

test('normalizeBins is safe on empty and all-zero input', () => {
  assert.deepEqual(normalizeBins([]), []);
  assert.deepEqual(normalizeBins([0, 0, 0]), [0, 0, 0]);
  assert.deepEqual(normalizeBins([0, Number.NaN, -4]), [0, 0, 0]);
});

test('normalizeBins ignores non-finite and negative bins', () => {
  assert.deepEqual(
    normalizeBins([-10, 10, Number.POSITIVE_INFINITY]),
    [0, 1, 0],
  );
});

function makeHistogramData(
  overrides: Partial<HistogramData> = {},
): HistogramData {
  const zeros = () => Array.from({ length: 256 }, () => 0);
  return {
    r: zeros(),
    g: zeros(),
    b: zeros(),
    luma: zeros(),
    sample_count: 256,
    high_clip_pct: 0,
    low_clip_pct: 0,
    width: 16,
    height: 16,
    ...overrides,
  };
}

type SeriesLike = {
  name?: unknown;
  type?: unknown;
  data?: unknown;
  symbol?: unknown;
  smooth?: unknown;
  lineStyle?: { color?: unknown };
  areaStyle?: { color?: unknown; opacity?: unknown };
};

function seriesOf(
  option: ReturnType<typeof buildHistogramOption>,
): SeriesLike[] {
  return option.series as SeriesLike[];
}

function dataOf(series: SeriesLike): number[] {
  return series.data as number[];
}

test('buildHistogramOption returns four 256-bin line series without animation', () => {
  const luma = Array.from({ length: 256 }, () => 0);
  luma[10] = 10;
  const r = Array.from({ length: 256 }, () => 0);
  r[20] = 5;
  const option = buildHistogramOption(makeHistogramData({ luma, r }));
  assert.equal(option.animation, false);
  const series = seriesOf(option);
  assert.equal(series.length, 4);
  assert.deepEqual(
    series.map((entry) => entry.name),
    ['luma', 'r', 'g', 'b'],
  );
  for (const entry of series) {
    assert.equal(entry.type, 'line');
    assert.equal(entry.symbol, 'none');
    assert.equal(entry.smooth, false);
    assert.equal(dataOf(entry).length, 256);
    assert.equal(
      entry.lineStyle?.color,
      CHANNEL_COLORS[entry.name as keyof typeof CHANNEL_COLORS],
    );
    assert.equal(
      entry.areaStyle?.color,
      CHANNEL_COLORS[entry.name as keyof typeof CHANNEL_COLORS],
    );
    assert.equal(typeof entry.areaStyle?.opacity, 'number');
  }
  // Each channel is normalized by its own peak into 0..1.
  assert.equal(dataOf(series[0])[10], 1);
  assert.equal(dataOf(series[0])[11], 0);
  assert.equal(dataOf(series[1])[20], 1);
});

test('buildHistogramOption hides axes and uses a tight grid over 0..255', () => {
  const option = buildHistogramOption(makeHistogramData());
  assert.deepEqual(option.grid, { left: 0, right: 0, top: 2, bottom: 0 });
  const xAxis = option.xAxis as {
    type?: unknown;
    boundaryGap?: unknown;
    data?: unknown;
    axisLabel?: { show?: unknown };
    axisTick?: { show?: unknown };
    axisLine?: { show?: unknown };
    splitLine?: { show?: unknown };
  };
  assert.equal(xAxis.type, 'category');
  assert.equal(xAxis.boundaryGap, false);
  const categories = xAxis.data as number[];
  assert.equal(categories.length, 256);
  assert.equal(categories[0], 0);
  assert.equal(categories[255], 255);
  assert.equal(xAxis.axisLabel?.show, false);
  assert.equal(xAxis.axisTick?.show, false);
  assert.equal(xAxis.axisLine?.show, false);
  assert.equal(xAxis.splitLine?.show, false);
  const yAxis = option.yAxis as {
    type?: unknown;
    min?: unknown;
    max?: unknown;
    axisLabel?: { show?: unknown };
    axisTick?: { show?: unknown };
    axisLine?: { show?: unknown };
    splitLine?: { show?: unknown };
  };
  assert.equal(yAxis.type, 'value');
  assert.equal(yAxis.min, 0);
  assert.equal(yAxis.max, 1);
  assert.equal(yAxis.axisLabel?.show, false);
  assert.equal(yAxis.axisTick?.show, false);
  assert.equal(yAxis.axisLine?.show, false);
  assert.equal(yAxis.splitLine?.show, false);
});

test('buildHistogramOption is safe on empty and all-zero input', () => {
  const empty = buildHistogramOption(
    makeHistogramData({ luma: [], r: [], g: [], b: [], sample_count: 0 }),
  );
  for (const entry of seriesOf(empty)) {
    const data = dataOf(entry);
    assert.equal(data.length, 256);
    assert.ok(data.every((value) => value === 0));
  }
  const zero = buildHistogramOption(makeHistogramData());
  for (const entry of seriesOf(zero)) {
    assert.ok(dataOf(entry).every((value) => value === 0));
  }
});

test('buildHistogramOption pads short bins and clamps non-finite values', () => {
  const noisy = Array.from({ length: 256 }, () => 0);
  noisy[0] = Number.NaN;
  noisy[1] = Number.POSITIVE_INFINITY;
  noisy[2] = -5;
  noisy[3] = 10;
  const option = buildHistogramOption(
    makeHistogramData({ luma: noisy, r: [0, 5, 10] }),
  );
  const series = seriesOf(option);
  const lumaData = dataOf(series[0]);
  assert.deepEqual(lumaData.slice(0, 4), [0, 0, 0, 1]);
  assert.ok(
    lumaData.every(
      (value) => Number.isFinite(value) && value >= 0 && value <= 1,
    ),
  );
  const redData = dataOf(series[1]);
  assert.equal(redData.length, 256);
  assert.deepEqual(redData.slice(0, 3), [0, 0.5, 1]);
  assert.equal(redData[255], 0);
});

test('buildHistogramOption tooltip reports the bin and raw counts', () => {
  const luma = Array.from({ length: 256 }, () => 0);
  luma[10] = 42;
  const r = Array.from({ length: 256 }, () => 0);
  r[10] = 7;
  const option = buildHistogramOption(makeHistogramData({ luma, r }));
  const tooltip = option.tooltip as {
    trigger?: unknown;
    formatter?: unknown;
  };
  assert.equal(tooltip.trigger, 'axis');
  assert.equal(typeof tooltip.formatter, 'function');
  const formatter = tooltip.formatter as (params: unknown) => string;
  const text = formatter([
    { seriesName: 'luma', dataIndex: 10 },
    { seriesName: 'r', dataIndex: 10 },
  ]);
  assert.ok(text.startsWith('10'));
  assert.ok(text.includes('luma: 42'));
  assert.ok(text.includes('r: 7'));
});

test('formatClipPct renders one decimal with a percent sign', () => {
  assert.equal(formatClipPct(1.4), '1.4%');
  assert.equal(formatClipPct(0), '0.0%');
  assert.equal(formatClipPct(12.345), '12.3%');
  assert.equal(formatClipPct(100), '100.0%');
});

test('formatClipPct clamps non-finite, negative, and oversized values', () => {
  assert.equal(formatClipPct(-3), '0.0%');
  assert.equal(formatClipPct(Number.NaN), '0.0%');
  assert.equal(formatClipPct(Number.NEGATIVE_INFINITY), '0.0%');
  assert.equal(formatClipPct(Number.POSITIVE_INFINITY), '0.0%');
  assert.equal(formatClipPct(250), '100.0%');
});

test('decodeClippingMask parses the header and packed values across byte boundaries', () => {
  // Values intentionally cross 4-pixel byte boundaries.
  const values = [
    CLIP_HIGHLIGHT,
    CLIP_SHADOW,
    CLIP_NONE,
    CLIP_HIGHLIGHT,
    CLIP_SHADOW,
    CLIP_NONE,
    CLIP_NONE,
    CLIP_SHADOW,
    CLIP_HIGHLIGHT,
    CLIP_NONE,
  ];
  const decoded = decodeClippingMask(encodeMask(10, 1, values));
  assert.ok(decoded);
  assert.equal(decoded.width, 10);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.rgba.length, 40);
  assert.deepEqual([...decoded.rgba.slice(0, 4)], [...HIGHLIGHT_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(4, 8)], [...SHADOW_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(8, 12)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(12, 16)], [...HIGHLIGHT_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(16, 20)], [...SHADOW_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(20, 24)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(24, 28)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(28, 32)], [...SHADOW_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(32, 36)], [...HIGHLIGHT_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(36, 40)], [0, 0, 0, 0]);
});

test('decodeClippingMask round-trips packed masks with exact pixel counts', () => {
  const values = [
    CLIP_SHADOW,
    CLIP_NONE,
    CLIP_HIGHLIGHT,
    CLIP_NONE,
    CLIP_HIGHLIGHT,
  ];
  const decoded = decodeClippingMask(encodeMask(5, 1, values));
  assert.ok(decoded);
  assert.equal(decoded.width, 5);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.rgba.length, 20);
  assert.deepEqual([...decoded.rgba.slice(0, 4)], [...SHADOW_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(4, 8)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(8, 12)], [...HIGHLIGHT_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(12, 16)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(16, 20)], [...HIGHLIGHT_MARKER_RGBA]);
});

test('decodeClippingMask accepts ArrayBuffer and Uint8Array views', () => {
  const encoded = encodeMask(2, 1, [CLIP_HIGHLIGHT, CLIP_SHADOW]);
  const fromArrayBuffer = decodeClippingMask(encoded.buffer);
  const fromView = decodeClippingMask(encoded);
  assert.deepEqual(fromArrayBuffer, fromView);

  // A subarray with a non-zero byte offset must decode the same payload.
  const padded = new Uint8Array(encoded.length + 3);
  padded.set(encoded, 3);
  const fromOffsetView = decodeClippingMask(
    padded.subarray(3, 3 + encoded.length),
  );
  assert.deepEqual(fromOffsetView, fromView);
});

test('decodeClippingMask maps markers and treats unknown values as unclipped', () => {
  const decoded = decodeClippingMask(
    encodeMask(4, 1, [CLIP_HIGHLIGHT, CLIP_SHADOW, 3, CLIP_NONE]),
  );
  assert.ok(decoded);
  assert.deepEqual([...decoded.rgba.slice(0, 4)], [...HIGHLIGHT_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(4, 8)], [...SHADOW_MARKER_RGBA]);
  assert.deepEqual([...decoded.rgba.slice(8, 12)], [0, 0, 0, 0]);
  assert.deepEqual([...decoded.rgba.slice(12, 16)], [0, 0, 0, 0]);
});

test('decodeClippingMask returns null for truncated or malformed buffers', () => {
  assert.equal(decodeClippingMask(new Uint8Array(0)), null);
  assert.equal(decodeClippingMask(new Uint8Array(7)), null);
  // Header with non-zero dimensions and no mask bytes.
  assert.equal(decodeClippingMask(encodeMask(4, 1, [])), null);
  // Extra trailing bytes beyond the expected packed length.
  const extra = new Uint8Array(encodeMask(4, 1, [1, 1, 1, 1]).length + 1);
  extra.set(encodeMask(4, 1, [1, 1, 1, 1]));
  assert.equal(decodeClippingMask(extra), null);
  // Zero-dimension header is valid and yields an empty mask.
  const zero = decodeClippingMask(encodeMask(0, 0, []));
  assert.ok(zero);
  assert.equal(zero.width, 0);
  assert.equal(zero.height, 0);
  assert.equal(zero.rgba.length, 0);
});
