import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCompareDelta,
  buildFourUpPage,
  compactStackProgress,
  formatCompactSize,
  formatDecimalMb,
  initialCompareSelection,
  nextSlotIndex,
  normalizedPanToOffset,
  offsetToNormalizedPan,
  zoomPanTowardPoint,
} from '../src/lib/compareModel.ts';
import type { PhotoGroup } from '../src/lib/photoGroups.ts';
import type { PhotoMetadata } from '../src/types/photo.ts';

type ExifOverrides = NonNullable<PhotoMetadata['exif']>;

interface PhotoOptions {
  size?: number;
  sidecarSize?: number;
  exif?: ExifOverrides;
}

function makePhoto(
  path: string,
  { size = 0, sidecarSize, exif }: PhotoOptions = {},
): PhotoMetadata {
  return {
    path,
    thumbnail_path: '',
    metadata: {
      name: path.split('/').pop() ?? path,
      modified: 0,
      created: 0,
      size,
    },
    ...(sidecarSize === undefined ? {} : { sidecar_size: sidecarSize }),
    exif,
  };
}

function timedPhoto(
  path: string,
  capturedAt: number,
  capturedSubsec?: number,
): PhotoMetadata {
  return makePhoto(path, {
    exif: {
      captured_at: capturedAt,
      ...(capturedSubsec === undefined
        ? {}
        : { captured_subsec: capturedSubsec }),
    },
  });
}

function makeGroup(members: PhotoMetadata[]): PhotoGroup {
  return {
    id: `burst:${members[0]?.path ?? ''}`,
    kind: 'burst',
    cover: members[0] as PhotoMetadata,
    members,
    pickedCount: 0,
    rejectedCount: 0,
  };
}

test('compactStackProgress returns null when both counts are zero or negative', () => {
  assert.equal(compactStackProgress(0, 0), null);
  assert.equal(compactStackProgress(-1, -2), null);
  assert.equal(compactStackProgress(0, -3), null);
});

test('compactStackProgress formats picked and rejected counts', () => {
  assert.equal(compactStackProgress(1, 0), '1P');
  assert.equal(compactStackProgress(0, 2), '2X');
  assert.equal(compactStackProgress(1, 2), '1P 2X');
  assert.equal(compactStackProgress(3, 4), '3P 4X');
});

test('compactStackProgress treats non-finite counts as absent', () => {
  assert.equal(compactStackProgress(Number.NaN, Number.NaN), null);
  assert.equal(compactStackProgress(Number.POSITIVE_INFINITY, 2), '2X');
});

test('formatDecimalMb uses decimal megabytes and clamps invalid input', () => {
  assert.equal(formatDecimalMb(50_600_000), '50.6 MB');
  assert.equal(formatDecimalMb(1_000_000), '1.0 MB');
  assert.equal(formatDecimalMb(0), '0.0 MB');
  assert.equal(formatDecimalMb(-0), '0.0 MB');
  assert.equal(formatDecimalMb(-5_000_000), '0.0 MB');
  assert.equal(formatDecimalMb(Number.NaN), '0.0 MB');
  assert.equal(formatDecimalMb(Number.POSITIVE_INFINITY), '0.0 MB');
});

test('buildCompareDelta formats capture-time deltas with Unicode minus', () => {
  const a = timedPhoto('/a.jpg', 1_700_000_000, 0);
  const b = timedPhoto('/b.jpg', 1_700_000_000, 80_000);
  assert.equal(buildCompareDelta(a, b).timeDeltaLabel, '+0.08s');
  assert.equal(buildCompareDelta(b, a).timeDeltaLabel, '\u22120.08s');

  const earlier = timedPhoto('/earlier.jpg', 1_699_999_999, 880_000);
  const base = timedPhoto('/base.jpg', 1_700_000_000, 0);
  assert.equal(buildCompareDelta(base, earlier).timeDeltaLabel, '\u22120.12s');

  const same = timedPhoto('/same.jpg', 1_700_000_000, 0);
  assert.equal(buildCompareDelta(base, same).timeDeltaLabel, '0.00s');
});

test('buildCompareDelta switches to one decimal at ten seconds', () => {
  const a = timedPhoto('/a.jpg', 1000, 0);
  const b = timedPhoto('/b.jpg', 1012, 0);
  assert.equal(buildCompareDelta(a, b).timeDeltaLabel, '+12.0s');

  const negative = timedPhoto('/neg.jpg', 987, 700_000);
  assert.equal(buildCompareDelta(a, negative).timeDeltaLabel, '\u221212.3s');
});

test('buildCompareDelta formats minute deltas with optional seconds', () => {
  const a = timedPhoto('/a.jpg', 1000, 0);
  const b = timedPhoto('/b.jpg', 1252, 0);
  assert.equal(buildCompareDelta(a, b).timeDeltaLabel, '+4m 12s');
  assert.equal(buildCompareDelta(b, a).timeDeltaLabel, '\u22124m 12s');

  const twoMinutes = timedPhoto('/2m.jpg', 1120, 0);
  assert.equal(buildCompareDelta(a, twoMinutes).timeDeltaLabel, '+2m');
});

test('buildCompareDelta formats hour deltas with optional minutes', () => {
  const a = timedPhoto('/a.jpg', 1000, 0);
  const b = timedPhoto('/b.jpg', 9100, 0);
  assert.equal(buildCompareDelta(a, b).timeDeltaLabel, '+2h 15m');
  assert.equal(buildCompareDelta(b, a).timeDeltaLabel, '\u22122h 15m');

  const threeHours = timedPhoto('/3h.jpg', 10_800 + 1000, 0);
  assert.equal(buildCompareDelta(a, threeHours).timeDeltaLabel, '+3h');
});

test('buildCompareDelta formats day deltas with optional hours', () => {
  const a = timedPhoto('/a.jpg', 1000, 0);
  const fourteenDays = timedPhoto('/14d.jpg', 1000 + 14 * 86_400, 0);
  assert.equal(buildCompareDelta(a, fourteenDays).timeDeltaLabel, '+14d');
  assert.equal(buildCompareDelta(fourteenDays, a).timeDeltaLabel, '\u221214d');

  const twoDaysFourHours = timedPhoto(
    '/2d4h.jpg',
    1000 + 2 * 86_400 + 4 * 3600,
    0,
  );
  assert.equal(buildCompareDelta(a, twoDaysFourHours).timeDeltaLabel, '+2d 4h');
});

test('buildCompareDelta formats year deltas with one decimal', () => {
  const a = timedPhoto('/a.jpg', 1000, 0);
  const b = timedPhoto('/b.jpg', 1000 + 44_150_400, 0);
  assert.equal(buildCompareDelta(a, b).timeDeltaLabel, '+1.4y');

  const older = timedPhoto('/older.jpg', 1000 - 227_059_200, 0);
  assert.equal(buildCompareDelta(older, a).timeDeltaLabel, '+7.2y');
  assert.equal(buildCompareDelta(a, older).timeDeltaLabel, '\u22127.2y');
});

test('buildCompareDelta returns null time delta when EXIF timestamps are missing', () => {
  const noExif = makePhoto('/no-exif.jpg');
  const timestamped = timedPhoto('/time.jpg', 1000, 0);
  assert.equal(buildCompareDelta(noExif, timestamped).timeDeltaLabel, null);
  assert.equal(buildCompareDelta(timestamped, noExif).timeDeltaLabel, null);

  const nonFinite = makePhoto('/bad-time.jpg', {
    exif: { captured_at: Number.NaN },
  });
  assert.equal(buildCompareDelta(nonFinite, timestamped).timeDeltaLabel, null);
});

test('buildCompareDelta formats EV deltas with explicit sign and one decimal', () => {
  const low = makePhoto('/low.jpg', { exif: { exposure_bias_ev: -1 } });
  const zero = makePhoto('/zero.jpg', { exif: { exposure_bias_ev: 0 } });
  const high = makePhoto('/high.jpg', { exif: { exposure_bias_ev: 0.7 } });

  assert.equal(buildCompareDelta(low, zero).evDeltaLabel, '+1.0 EV');
  assert.equal(buildCompareDelta(high, zero).evDeltaLabel, '\u22120.7 EV');
  assert.equal(buildCompareDelta(zero, zero).evDeltaLabel, '0.0 EV');
});

test('buildCompareDelta returns null EV delta for missing or non-finite values', () => {
  const withBias = makePhoto('/bias.jpg', { exif: { exposure_bias_ev: 1 } });
  const noBias = makePhoto('/no-bias.jpg');
  const nanBias = makePhoto('/nan.jpg', {
    exif: { exposure_bias_ev: Number.NaN },
  });
  const infBias = makePhoto('/inf.jpg', {
    exif: { exposure_bias_ev: Number.POSITIVE_INFINITY },
  });

  assert.equal(buildCompareDelta(withBias, noBias).evDeltaLabel, null);
  assert.equal(buildCompareDelta(noBias, withBias).evDeltaLabel, null);
  assert.equal(buildCompareDelta(withBias, nanBias).evDeltaLabel, null);
  assert.equal(buildCompareDelta(withBias, infBias).evDeltaLabel, null);
});

test('formatCompactSize uses decimal byte units', () => {
  assert.equal(formatCompactSize(0), '0 B');
  assert.equal(formatCompactSize(-0), '0 B');
  assert.equal(formatCompactSize(-5_000), '0 B');
  assert.equal(formatCompactSize(Number.NaN), '0 B');
  assert.equal(formatCompactSize(Number.POSITIVE_INFINITY), '0 B');
  assert.equal(formatCompactSize(420), '420 B');
  assert.equal(formatCompactSize(999), '999 B');
  assert.equal(formatCompactSize(1_000), '1.0 KB');
  assert.equal(formatCompactSize(19_000), '19.0 KB');
  assert.equal(formatCompactSize(1_000_000), '1.0 MB');
  assert.equal(formatCompactSize(50_600_000), '50.6 MB');
  assert.equal(formatCompactSize(1_000_000_000), '1.00 GB');
  assert.equal(formatCompactSize(2_500_000_000), '2.50 GB');
});

test('buildCompareDelta formats size deltas by magnitude including sidecars', () => {
  const larger = makePhoto('/larger.jpg', { size: 50_600_000 });
  const smaller = makePhoto('/smaller.jpg', { size: 46_600_000 });
  assert.equal(
    buildCompareDelta(larger, smaller).sizeDeltaLabel,
    '\u22124.0 MB',
  );
  assert.equal(buildCompareDelta(smaller, larger).sizeDeltaLabel, '+4.0 MB');

  const plus = makePhoto('/plus.jpg', { size: 12_500_000 });
  const base = makePhoto('/base.jpg', { size: 10_000_000 });
  assert.equal(buildCompareDelta(base, plus).sizeDeltaLabel, '+2.5 MB');

  const withSidecar = makePhoto('/sidecar.jpg', {
    size: 9_000_000,
    sidecarSize: 1_500_000,
  });
  assert.equal(
    buildCompareDelta(base, withSidecar).sizeDeltaLabel,
    '+500.0 KB',
  );

  const kbA = makePhoto('/kb-a.jpg', { size: 10_000 });
  const kbB = makePhoto('/kb-b.jpg', { size: 11_200 });
  assert.equal(buildCompareDelta(kbA, kbB).sizeDeltaLabel, '+1.2 KB');
  assert.equal(buildCompareDelta(kbB, kbA).sizeDeltaLabel, '\u22121.2 KB');

  const byteA = makePhoto('/byte-a.jpg', { size: 10_000 });
  const byteB = makePhoto('/byte-b.jpg', { size: 10_420 });
  assert.equal(buildCompareDelta(byteA, byteB).sizeDeltaLabel, '+420 B');
  assert.equal(buildCompareDelta(byteB, byteA).sizeDeltaLabel, '\u2212420 B');

  const equalA = makePhoto('/equal-a.jpg', { size: 2_000_000 });
  const equalB = makePhoto('/equal-b.jpg', { size: 2_000_000 });
  assert.equal(buildCompareDelta(equalA, equalB).sizeDeltaLabel, '0 B');

  const bothZero = makePhoto('/zero-a.jpg');
  const bothZeroB = makePhoto('/zero-b.jpg', { sidecarSize: 0 });
  assert.equal(buildCompareDelta(bothZero, bothZeroB).sizeDeltaLabel, null);
});

test('buildCompareDelta reports tiny non-zero size deltas in bytes', () => {
  const a = makePhoto('/a.jpg', { size: 100 });
  const b = makePhoto('/b.jpg', { size: 50 });
  assert.equal(buildCompareDelta(a, b).sizeDeltaLabel, '\u221250 B');
});

test('offsetToNormalizedPan maps offsets to [-1, 1] and clamps overflow', () => {
  // maxX = (2000 * 2 - 1000) / 2 = 1500, maxY = (1000 * 2 - 1000) / 2 = 500.
  const pan = offsetToNormalizedPan(750, -250, 2000, 1000, 2, 1000, 1000);
  assert.deepEqual(pan, { x: 0.5, y: -0.5 });

  assert.deepEqual(
    offsetToNormalizedPan(5000, 5000, 2000, 1000, 2, 1000, 1000),
    { x: 1, y: 1 },
  );
  assert.deepEqual(
    offsetToNormalizedPan(-5000, -5000, 2000, 1000, 2, 1000, 1000),
    { x: -1, y: -1 },
  );
});

test('offsetToNormalizedPan returns zero pan when the image fits the box', () => {
  const pan = offsetToNormalizedPan(100, -100, 800, 600, 1, 1000, 1000);
  assert.deepEqual(pan, { x: 0, y: 0 });
});

test('offsetToNormalizedPan avoids negative zero', () => {
  const pan = offsetToNormalizedPan(-0, -0, 2000, 2000, 2, 1000, 1000);
  assert.equal(Object.is(pan.x, -0), false);
  assert.equal(Object.is(pan.y, -0), false);
  assert.deepEqual(pan, { x: 0, y: 0 });
});

test('normalizedPanToOffset inverts offsetToNormalizedPan and clamps', () => {
  const offset = normalizedPanToOffset(
    { x: 0.5, y: -0.5 },
    2000,
    1000,
    2,
    1000,
    1000,
  );
  assert.deepEqual(offset, { offsetX: 750, offsetY: -250 });

  assert.deepEqual(
    normalizedPanToOffset({ x: 3, y: -3 }, 2000, 1000, 2, 1000, 1000),
    { offsetX: 1500, offsetY: -500 },
  );

  assert.deepEqual(
    normalizedPanToOffset({ x: 0, y: 0 }, 800, 600, 1, 1000, 1000),
    { offsetX: 0, offsetY: 0 },
  );

  const roundTrip = normalizedPanToOffset(
    offsetToNormalizedPan(321, -123, 2000, 1000, 2, 1000, 1000),
    2000,
    1000,
    2,
    1000,
    1000,
  );
  assert.equal(roundTrip.offsetX, 321);
  assert.equal(roundTrip.offsetY, -123);
});

test('normalizedPanToOffset avoids negative zero', () => {
  const offset = normalizedPanToOffset(
    { x: -0, y: -0 },
    2000,
    2000,
    2,
    1000,
    1000,
  );
  assert.equal(Object.is(offset.offsetX, -0), false);
  assert.equal(Object.is(offset.offsetY, -0), false);
  assert.deepEqual(offset, { offsetX: 0, offsetY: 0 });
});

test('zoomPanTowardPoint keeps pan at origin for a center pointer', () => {
  const pan = zoomPanTowardPoint(
    1,
    3,
    { x: 0, y: 0 },
    1000,
    1000,
    1000,
    1000,
    0,
    0,
  );
  assert.deepEqual(pan, { x: 0, y: 0 });
});

test('zoomPanTowardPoint shifts pan toward +1 for a top-left corner pointer', () => {
  // Top-left corner is (-boxW/2, -boxH/2) relative to the center. Zooming
  // toward it moves the image right/down so that corner stays anchored.
  const pan = zoomPanTowardPoint(
    1,
    2,
    { x: 0, y: 0 },
    1000,
    1000,
    1000,
    1000,
    -500,
    -500,
  );
  assert.ok(pan.x > 0);
  assert.ok(pan.y > 0);
});

test('zoomPanTowardPoint shifts pan toward -1 for a bottom-right corner pointer', () => {
  const pan = zoomPanTowardPoint(
    1,
    2,
    { x: 0, y: 0 },
    1000,
    1000,
    1000,
    1000,
    500,
    500,
  );
  assert.ok(pan.x < 0);
  assert.ok(pan.y < 0);
});

test('zoomPanTowardPoint clamps within [-1, 1] for extreme pointer offsets', () => {
  const pan = zoomPanTowardPoint(
    1,
    4,
    { x: 0.9, y: -0.9 },
    1000,
    800,
    1000,
    800,
    10000,
    -10000,
  );
  assert.ok(pan.x >= -1 && pan.x <= 1);
  assert.ok(pan.y >= -1 && pan.y <= 1);

  const opposite = zoomPanTowardPoint(
    1,
    4,
    { x: -0.9, y: 0.9 },
    1000,
    800,
    1000,
    800,
    -10000,
    10000,
  );
  assert.ok(opposite.x >= -1 && opposite.x <= 1);
  assert.ok(opposite.y >= -1 && opposite.y <= 1);
});

test('zoomPanTowardPoint returns origin when target scale or dimensions are invalid', () => {
  const currentPan = { x: 0.5, y: -0.5 };
  assert.deepEqual(
    zoomPanTowardPoint(2, 1, currentPan, 1000, 1000, 1000, 1000, 100, 100),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    zoomPanTowardPoint(2, 1.001, currentPan, 1000, 1000, 1000, 1000, 100, 100),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    zoomPanTowardPoint(1, 2, currentPan, 0, 1000, 1000, 1000, 100, 100),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    zoomPanTowardPoint(1, 2, currentPan, 1000, 0, 1000, 1000, 100, 100),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    zoomPanTowardPoint(1, 2, currentPan, 1000, 1000, 0, 1000, 100, 100),
    { x: 0, y: 0 },
  );
  assert.deepEqual(
    zoomPanTowardPoint(1, 2, currentPan, 1000, 1000, 1000, 0, 100, 100),
    { x: 0, y: 0 },
  );
});

test('zoomPanTowardPoint preserves the prior pan anchor on incremental wheel zoom', () => {
  const renderedW = 2000;
  const renderedH = 1000;
  const boxW = 1000;
  const boxH = 1000;
  const currentScale = 2;
  const targetScale = 2.2;
  const currentPan = { x: 0.2, y: -0.2 };
  const pointerRelX = 100;
  const pointerRelY = 50;

  const before = normalizedPanToOffset(
    currentPan,
    renderedW,
    renderedH,
    currentScale,
    boxW,
    boxH,
  );
  const localX = (pointerRelX - before.offsetX) / currentScale;
  const localY = (pointerRelY - before.offsetY) / currentScale;

  const nextPan = zoomPanTowardPoint(
    currentScale,
    targetScale,
    currentPan,
    renderedW,
    renderedH,
    boxW,
    boxH,
    pointerRelX,
    pointerRelY,
  );
  const after = normalizedPanToOffset(
    nextPan,
    renderedW,
    renderedH,
    targetScale,
    boxW,
    boxH,
  );

  assert.ok(
    Math.abs(after.offsetX + localX * targetScale - pointerRelX) < 1e-9,
  );
  assert.ok(
    Math.abs(after.offsetY + localY * targetScale - pointerRelY) < 1e-9,
  );
});

test('buildFourUpPage handles empty members safely', () => {
  assert.deepEqual(buildFourUpPage([], 0), {
    page: [],
    pageIndex: 0,
    pageCount: 0,
    shownStart: 0,
    shownEnd: 0,
    remaining: 0,
  });
  assert.deepEqual(buildFourUpPage([], 7), {
    page: [],
    pageIndex: 0,
    pageCount: 0,
    shownStart: 0,
    shownEnd: 0,
    remaining: 0,
  });
});

test('buildFourUpPage pages six frames as 1-4 and 5-6', () => {
  const members = Array.from({ length: 6 }, (_, i) =>
    makePhoto(`/frame-${i + 1}.jpg`),
  );

  const first = buildFourUpPage(members, 0);
  assert.deepEqual(
    first.page.map((photo) => photo.path),
    ['/frame-1.jpg', '/frame-2.jpg', '/frame-3.jpg', '/frame-4.jpg'],
  );
  assert.equal(first.pageIndex, 0);
  assert.equal(first.pageCount, 2);
  assert.equal(first.shownStart, 1);
  assert.equal(first.shownEnd, 4);
  assert.equal(first.remaining, 2);

  const second = buildFourUpPage(members, 1);
  assert.deepEqual(
    second.page.map((photo) => photo.path),
    ['/frame-5.jpg', '/frame-6.jpg'],
  );
  assert.equal(second.pageIndex, 1);
  assert.equal(second.pageCount, 2);
  assert.equal(second.shownStart, 5);
  assert.equal(second.shownEnd, 6);
  assert.equal(second.remaining, 4);
});

test('buildFourUpPage clamps requested pages and handles non-finite input', () => {
  const members = Array.from({ length: 4 }, (_, i) =>
    makePhoto(`/frame-${i + 1}.jpg`),
  );
  assert.equal(buildFourUpPage(members, -10).pageIndex, 0);
  assert.equal(buildFourUpPage(members, 99).pageIndex, 0);
  assert.equal(buildFourUpPage(members, Number.NaN).pageIndex, 0);

  const six = Array.from({ length: 6 }, (_, i) =>
    makePhoto(`/six-${i + 1}.jpg`),
  );
  assert.equal(buildFourUpPage(six, 99).pageIndex, 1);
  assert.equal(buildFourUpPage(six, Number.POSITIVE_INFINITY).pageIndex, 0);
});

test('initialCompareSelection uses stack members when a multi-member group is active', () => {
  const [a, b, c] = [1, 2, 3].map((i) => makePhoto(`/member-${i}.jpg`));
  const group = makeGroup([a, b, c]);
  const visible = [a, makePhoto('/other.jpg')];

  const middle = initialCompareSelection(b, group, visible);
  assert.deepEqual(
    middle.photos.map((photo) => photo.path),
    ['/member-1.jpg', '/member-2.jpg', '/member-3.jpg'],
  );
  assert.equal(middle.leftIndex, 1);
  assert.equal(middle.rightIndex, 2);

  const last = initialCompareSelection(c, group, visible);
  assert.equal(last.leftIndex, 2);
  assert.equal(last.rightIndex, 1);

  const missing = initialCompareSelection(
    makePhoto('/missing.jpg'),
    group,
    visible,
  );
  assert.equal(missing.leftIndex, 0);
  assert.equal(missing.rightIndex, 1);
});

test('initialCompareSelection falls back to visible photos in a flat folder', () => {
  const photos = [1, 2, 3, 4].map((i) => makePhoto(`/flat-${i}.jpg`));
  const active = photos[2];

  const middle = initialCompareSelection(active, null, photos);
  assert.deepEqual(
    middle.photos.map((photo) => photo.path),
    ['/flat-1.jpg', '/flat-2.jpg', '/flat-3.jpg', '/flat-4.jpg'],
  );
  assert.notEqual(middle.photos, photos);
  assert.equal(middle.leftIndex, 2);
  assert.equal(middle.rightIndex, 3);

  const last = initialCompareSelection(photos[3], null, photos);
  assert.equal(last.leftIndex, 3);
  assert.equal(last.rightIndex, 2);

  const missing = initialCompareSelection(
    makePhoto('/not-here.jpg'),
    null,
    photos,
  );
  assert.equal(missing.leftIndex, 0);
  assert.equal(missing.rightIndex, 1);
});

test('initialCompareSelection falls back to the active photo for single-photo folders', () => {
  const only = makePhoto('/only.jpg');

  const single = initialCompareSelection(only, null, [only]);
  assert.deepEqual(single.photos, [only]);
  assert.equal(single.leftIndex, 0);
  assert.equal(single.rightIndex, 0);

  const emptyFolder = initialCompareSelection(only, null, []);
  assert.deepEqual(emptyFolder.photos, [only]);
  assert.equal(emptyFolder.leftIndex, 0);
  assert.equal(emptyFolder.rightIndex, 0);
});

test('initialCompareSelection ignores single-member groups and uses visible photos', () => {
  const a = makePhoto('/a.jpg');
  const b = makePhoto('/b.jpg');
  const singleGroup = makeGroup([a]);

  const selection = initialCompareSelection(a, singleGroup, [a, b]);
  assert.deepEqual(
    selection.photos.map((photo) => photo.path),
    ['/a.jpg', '/b.jpg'],
  );
  assert.equal(selection.leftIndex, 0);
  assert.equal(selection.rightIndex, 1);
});

test('nextSlotIndex steps within bounds and skips the sibling slot when length > 2', () => {
  assert.equal(nextSlotIndex(0, 1, 1, 3), 2);
  assert.equal(nextSlotIndex(2, 1, -1, 3), 0);
  assert.equal(nextSlotIndex(3, 0, 1, 4), 1);
  assert.equal(nextSlotIndex(0, 1, -1, 4), 3);
});

test('nextSlotIndex permits the sibling slot when length <= 2', () => {
  assert.equal(nextSlotIndex(0, 1, 1, 2), 1);
  assert.equal(nextSlotIndex(1, 0, -1, 2), 0);
  assert.equal(nextSlotIndex(0, 0, 1, 1), 0);
  assert.equal(nextSlotIndex(0, 0, -1, 0), 0);
});

test('nextSlotIndex keeps the current slot when delta is zero', () => {
  assert.equal(nextSlotIndex(2, 1, 0, 4), 2);
});
