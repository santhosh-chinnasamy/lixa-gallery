import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BURST_GAP_OPTIONS_MS,
  DEFAULT_BURST_GAP_MS,
  DEFAULT_DUPLICATE_HAMMING_THRESHOLD,
  buildPhotoGroups,
  captureTimestampMs,
  flattenVisibleGroups,
  hammingDistanceHex,
  isExposureBracket,
  planRejectRestOfGroup,
} from '../src/lib/photoGroups.ts';
import type { PhotoMetadata } from '../src/types/photo.ts';

type ExifOverrides = NonNullable<PhotoMetadata['exif']> & {
  exposure_bias_ev?: number;
};

function makePhoto(path: string, exif?: ExifOverrides): PhotoMetadata {
  return {
    path,
    thumbnail_path: '',
    metadata: {
      name: path.split('/').pop() ?? path,
      modified: 0,
      created: 0,
      size: 0,
    },
    exif: exif as PhotoMetadata['exif'],
  };
}

function timedPhoto(
  path: string,
  capturedAt: number,
  capturedSubsec?: number,
  extra: ExifOverrides = {},
): PhotoMetadata {
  return makePhoto(path, {
    captured_at: capturedAt,
    ...(capturedSubsec === undefined
      ? {}
      : { captured_subsec: capturedSubsec }),
    ...extra,
  });
}

test('exported constants match the grouping contract', () => {
  assert.deepEqual([...BURST_GAP_OPTIONS_MS], [1000, 1500, 2000, 3000]);
  assert.equal(DEFAULT_BURST_GAP_MS, 1500);
  assert.equal(DEFAULT_DUPLICATE_HAMMING_THRESHOLD, 8);
});

test('captureTimestampMs uses captured_at and captured_subsec', () => {
  const withSubsec = timedPhoto('/a.jpg', 1700000000, 500000);
  assert.equal(captureTimestampMs(withSubsec), 1700000000500);

  const withoutSubsec = timedPhoto('/b.jpg', 1700000000);
  assert.equal(captureTimestampMs(withoutSubsec), 1700000000000);
});

test('captureTimestampMs returns null without a finite captured_at', () => {
  // No EXIF at all: file modified/created must never fabricate a timestamp.
  const noExif = makePhoto('/a.jpg');
  noExif.metadata.modified = 1700000000;
  noExif.metadata.created = 1700000000;
  assert.equal(captureTimestampMs(noExif), null);

  assert.equal(captureTimestampMs(makePhoto('/b.jpg', {})), null);
  assert.equal(
    captureTimestampMs(makePhoto('/c.jpg', { captured_at: undefined })),
    null,
  );
  assert.equal(
    captureTimestampMs(makePhoto('/d.jpg', { captured_at: Number.NaN })),
    null,
  );
  assert.equal(
    captureTimestampMs(
      makePhoto('/e.jpg', { captured_at: Number.POSITIVE_INFINITY }),
    ),
    null,
  );
  // A null captured_at arriving from untyped data is also rejected.
  const nullCaptured = makePhoto('/f.jpg', {
    captured_at: null as unknown as number,
  });
  assert.equal(captureTimestampMs(nullCaptured), null);
});

test('hammingDistanceHex counts differing bits without 53-bit truncation', () => {
  assert.equal(hammingDistanceHex('0000000000000000', '0000000000000000'), 0);
  assert.equal(hammingDistanceHex('0123456789abcdef', '0123456789ABCDEF'), 0);
  assert.equal(hammingDistanceHex('0000000000000000', 'ffffffffffffffff'), 64);
  // Single LSB flip.
  assert.equal(hammingDistanceHex('0000000000000000', '0000000000000001'), 1);
  // Single MSB flip: converting the 64-bit hash to a JS number would
  // lose this bit above the 53-bit mantissa and report distance 0.
  assert.equal(hammingDistanceHex('0000000000000000', '8000000000000000'), 1);
  assert.equal(hammingDistanceHex('ffffffffffffffff', '7fffffffffffffff'), 1);
});

test('hammingDistanceHex returns null for invalid input', () => {
  assert.equal(hammingDistanceHex('000', '0000000000000000'), null);
  assert.equal(hammingDistanceHex('00000000000000000', '0'.repeat(16)), null);
  assert.equal(hammingDistanceHex('', ''), null);
  assert.equal(
    hammingDistanceHex('g000000000000000', '0000000000000000'),
    null,
  );
  assert.equal(
    hammingDistanceHex('0000000000000000', '000000000000000z'),
    null,
  );
});

test('isExposureBracket detects AEB via exposure_bias_ev', () => {
  const members = [-1, 0, 1].map((bias, i) =>
    makePhoto(`/bracket-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      exposure_bias_ev: bias,
    }),
  );
  assert.equal(isExposureBracket(members), true);
});

test('isExposureBracket detects a manual shutter step at one focal length', () => {
  const members = ['1/125', '1/250', '1/500'].map((shutter, i) =>
    makePhoto(`/manual-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      shutter,
      aperture: 'f/2.8',
      iso: 100,
    }),
  );
  assert.equal(isExposureBracket(members), true);
});

test('isExposureBracket detects a manual aperture step', () => {
  const members = ['f/2.8', 'f/4', 'f/5.6'].map((aperture, i) =>
    makePhoto(`/aperture-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '50mm',
      shutter: '1/250',
      aperture,
      iso: 200,
    }),
  );
  assert.equal(isExposureBracket(members), true);
});

test('isExposureBracket rejects identical, tiny-bias, and EXIF-free runs', () => {
  const identical = [0, 1, 2].map((i) =>
    makePhoto(`/burst-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      shutter: '1/250',
      aperture: 'f/2.8',
      iso: 100,
    }),
  );
  assert.equal(isExposureBracket(identical), false);

  const tinyBias = [0, 0.1, -0.1].map((bias, i) =>
    makePhoto(`/tiny-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      shutter: '1/250',
      aperture: 'f/2.8',
      iso: 100,
      exposure_bias_ev: bias,
    }),
  );
  assert.equal(isExposureBracket(tinyBias), false);

  assert.equal(
    isExposureBracket([makePhoto('/x.jpg'), makePhoto('/y.jpg')]),
    false,
  );
  assert.equal(
    isExposureBracket([makePhoto('/x.jpg', {}), makePhoto('/y.jpg', {})]),
    false,
  );
  assert.equal(isExposureBracket([makePhoto('/only.jpg')]), false);
  assert.equal(isExposureBracket([]), false);
});

test('isExposureBracket rejects long runs over 9 frames', () => {
  const longShutterRun = Array.from({ length: 10 }, (_, i) =>
    makePhoto(`/long-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      shutter: i % 2 === 0 ? '1/125' : '1/500',
      aperture: 'f/2.8',
      iso: 100,
    }),
  );
  assert.equal(isExposureBracket(longShutterRun), false);

  const longBiasRun = Array.from({ length: 10 }, (_, i) =>
    makePhoto(`/long-bias-${i}.jpg`, {
      camera: 'Cam A',
      focal_length: '35mm',
      exposure_bias_ev: [-1, 0, 1][i % 3],
    }),
  );
  assert.equal(isExposureBracket(longBiasRun), false);
});

test("buildPhotoGroups 'off' preserves flat input order as singles", () => {
  const photos = [
    makePhoto('/c.jpg'),
    makePhoto('/a.jpg'),
    makePhoto('/b.jpg'),
  ];
  const groups = buildPhotoGroups(photos, 'off');
  assert.deepEqual(
    groups.map((group) => group.cover.path),
    ['/c.jpg', '/a.jpg', '/b.jpg'],
  );
  assert.deepEqual(
    groups.map((group) => group.kind),
    ['single', 'single', 'single'],
  );
  assert.deepEqual(
    groups.map((group) => group.id),
    ['single:/c.jpg', 'single:/a.jpg', 'single:/b.jpg'],
  );
  for (const group of groups) {
    assert.equal(group.members.length, 1);
    assert.equal(group.cover, group.members[0]);
  }
});

test("buildPhotoGroups 'bursts' groups by capture time regardless of input order", () => {
  // Input order simulates a grid sorted by Size, not by date.
  const burst2 = timedPhoto('/burst-2.jpg', 1001, undefined, {
    camera: 'Cam A',
  });
  const lonely = timedPhoto('/lonely.jpg', 1100, undefined, {
    camera: 'Cam A',
  });
  const missing = makePhoto('/missing.jpg');
  const burst1 = timedPhoto('/burst-1.jpg', 1000, undefined, {
    camera: 'Cam A',
  });
  const burst3 = timedPhoto('/burst-3.jpg', 1002, undefined, {
    camera: 'Cam A',
  });
  const cullFlags = new Map([
    ['/burst-1.jpg', 'picked' as const],
    ['/burst-2.jpg', 'rejected' as const],
  ]);

  const groups = buildPhotoGroups(
    [burst2, lonely, missing, burst1, burst3],
    'bursts',
    undefined,
    { cullFlags },
  );

  // Ordered by earliest appearance in the caller's array: the burst first
  // appears at index 0 (via burst-2), then lonely, then missing-EXIF.
  assert.deepEqual(
    groups.map((group) => group.id),
    ['burst:/burst-1.jpg', 'single:/lonely.jpg', 'single:/missing.jpg'],
  );
  const burst = groups[0];
  assert.equal(burst.kind, 'burst');
  assert.deepEqual(
    burst.members.map((photo) => photo.path),
    ['/burst-1.jpg', '/burst-2.jpg', '/burst-3.jpg'],
  );
  assert.equal(burst.cover, burst1);
  assert.equal(burst.pickedCount, 1);
  assert.equal(burst.rejectedCount, 1);
  assert.deepEqual(
    groups.slice(1).map((group) => group.members.map((p) => p.path)),
    [['/lonely.jpg'], ['/missing.jpg']],
  );
});

test("buildPhotoGroups 'bursts' respects the burstGapMs boundary", () => {
  const a = timedPhoto('/a.jpg', 1000, 0, { camera: 'Cam A' });
  // Exactly 1500 ms after a: inside the default gap (<=).
  const b = timedPhoto('/b.jpg', 1001, 500000, { camera: 'Cam A' });
  // 1501 ms after b: outside the default gap (>).
  const c = timedPhoto('/c.jpg', 1003, 1000, { camera: 'Cam A' });

  const groups = buildPhotoGroups([a, b, c], 'bursts');
  assert.deepEqual(
    groups.map((group) => group.members.map((photo) => photo.path)),
    [['/a.jpg', '/b.jpg'], ['/c.jpg']],
  );
  assert.equal(groups[0].kind, 'burst');
  assert.equal(groups[1].kind, 'single');

  // A wider custom gap merges the whole run.
  const wide = buildPhotoGroups([a, b, c], 'bursts', undefined, {
    burstGapMs: 3000,
  });
  assert.equal(wide.length, 1);
  assert.equal(wide[0].members.length, 3);
});

test("buildPhotoGroups 'bursts' separates different cameras at the same time", () => {
  const camA = timedPhoto('/cam-a.jpg', 1000, 0, { camera: 'Cam A' });
  const camB = timedPhoto('/cam-b.jpg', 1000, 0, { camera: 'Cam B' });
  const camA2 = timedPhoto('/cam-a2.jpg', 1001, 0, { camera: 'Cam A' });

  const groups = buildPhotoGroups([camA, camB], 'bursts');
  assert.deepEqual(
    groups.map((group) => group.kind),
    ['single', 'single'],
  );

  const mixed = buildPhotoGroups([camA, camB, camA2], 'bursts');
  assert.deepEqual(
    mixed.map((group) => group.members.map((photo) => photo.path)),
    [['/cam-a.jpg'], ['/cam-b.jpg'], ['/cam-a2.jpg']],
  );
});

test("buildPhotoGroups 'bursts' tags brackets vs bursts and tracks counts", () => {
  const bracketMembers = [-1, 0, 1].map((bias, i) =>
    timedPhoto(`/bracket-${i}.jpg`, 1000 + i, undefined, {
      camera: 'Cam A',
      focal_length: '35mm',
      exposure_bias_ev: bias,
    }),
  );
  const burstMembers = [2000, 2001].map((at, i) =>
    timedPhoto(`/burst-${i}.jpg`, at, undefined, {
      camera: 'Cam A',
      focal_length: '35mm',
      shutter: '1/250',
      aperture: 'f/2.8',
      iso: 100,
    }),
  );
  const cullFlags = new Map([
    ['/bracket-1.jpg', 'picked' as const],
    ['/burst-0.jpg', 'picked' as const],
    ['/burst-1.jpg', 'rejected' as const],
  ]);

  const groups = buildPhotoGroups(
    [...bracketMembers, ...burstMembers],
    'bursts',
    undefined,
    { cullFlags },
  );
  assert.deepEqual(
    groups.map((group) => group.kind),
    ['bracket', 'burst'],
  );
  assert.equal(groups[0].id, 'bracket:/bracket-0.jpg');
  assert.equal(groups[0].pickedCount, 1);
  assert.equal(groups[0].rejectedCount, 0);
  assert.equal(groups[1].pickedCount, 1);
  assert.equal(groups[1].rejectedCount, 1);
});

test("buildPhotoGroups 'duplicates' clusters non-consecutive near-identical hashes", () => {
  const a = makePhoto('/a.jpg');
  const far = makePhoto('/far.jpg');
  const b = makePhoto('/b.jpg');
  const unhashed = makePhoto('/unhashed.jpg');
  const invalid = makePhoto('/invalid.jpg');
  const c = makePhoto('/c.jpg');
  const hashes = new Map([
    ['/a.jpg', '0000000000000000'],
    ['/far.jpg', 'ffffffffffffffff'],
    ['/b.jpg', '0000000000000001'],
    ['/invalid.jpg', 'not-a-hash'],
    ['/c.jpg', '0000000000000003'],
  ]);

  const groups = buildPhotoGroups(
    [a, far, b, unhashed, invalid, c],
    'duplicates',
    hashes,
  );

  assert.deepEqual(
    groups.map((group) => group.id),
    [
      'dup:/a.jpg',
      'single:/far.jpg',
      'single:/unhashed.jpg',
      'single:/invalid.jpg',
    ],
  );
  assert.equal(groups[0].kind, 'duplicate');
  assert.deepEqual(
    groups[0].members.map((photo) => photo.path),
    ['/a.jpg', '/b.jpg', '/c.jpg'],
  );
  assert.equal(groups[0].cover, a);
});

test("buildPhotoGroups 'duplicates' does not chain transitively across distant anchors", () => {
  // A~B (6 bits), B~C (6 bits), but A!~C (12 bits > threshold 8). Leader
  // clustering compares C only against anchor A, so C starts its own group
  // instead of chaining through B into one mega-cluster.
  const a = makePhoto('/a.jpg');
  const b = makePhoto('/b.jpg');
  const c = makePhoto('/c.jpg');
  const hashes = new Map([
    ['/a.jpg', '0000000000000000'],
    ['/b.jpg', '000000000000003f'],
    ['/c.jpg', '0000000000000fff'],
  ]);
  assert.equal(
    hammingDistanceHex(hashes.get('/a.jpg')!, hashes.get('/b.jpg')!),
    6,
  );
  assert.equal(
    hammingDistanceHex(hashes.get('/b.jpg')!, hashes.get('/c.jpg')!),
    6,
  );
  assert.equal(
    hammingDistanceHex(hashes.get('/a.jpg')!, hashes.get('/c.jpg')!),
    12,
  );

  const groups = buildPhotoGroups([a, b, c], 'duplicates', hashes);
  assert.deepEqual(
    groups.map((group) => group.members.map((photo) => photo.path)),
    [['/a.jpg', '/b.jpg'], ['/c.jpg']],
  );
  assert.deepEqual(
    groups.map((group) => group.kind),
    ['duplicate', 'single'],
  );
});

test("buildPhotoGroups 'duplicates' attaches to the closest anchor within threshold", () => {
  const a = makePhoto('/a.jpg');
  const d = makePhoto('/d.jpg');
  const p = makePhoto('/p.jpg');
  const hashes = new Map([
    ['/a.jpg', '0000000000000000'],
    ['/d.jpg', '0000000000000fff'],
    // 8 bits from A (within threshold), 4 bits from D (closer).
    ['/p.jpg', '00000000000000ff'],
  ]);

  const groups = buildPhotoGroups([a, d, p], 'duplicates', hashes);
  assert.deepEqual(
    groups.map((group) => group.members.map((photo) => photo.path)),
    [['/a.jpg'], ['/d.jpg', '/p.jpg']],
  );
});

test("buildPhotoGroups 'duplicates' respects a custom threshold", () => {
  const a = makePhoto('/a.jpg');
  const b = makePhoto('/b.jpg');
  const hashes = new Map([
    ['/a.jpg', '0000000000000000'],
    ['/b.jpg', '0000000000000007'],
  ]);

  const grouped = buildPhotoGroups([a, b], 'duplicates', hashes);
  assert.deepEqual(
    grouped.map((group) => group.kind),
    ['duplicate'],
  );

  const strict = buildPhotoGroups([a, b], 'duplicates', hashes, {
    duplicateThreshold: 2,
  });
  assert.deepEqual(
    strict.map((group) => group.kind),
    ['single', 'single'],
  );
});

test('flattenVisibleGroups shows covers when collapsed and members when expanded', () => {
  const burstMembers = [1000, 1001, 1002].map((at, i) =>
    timedPhoto(`/burst-${i}.jpg`, at, undefined, { camera: 'Cam A' }),
  );
  const single = makePhoto('/single.jpg');
  const groups = buildPhotoGroups([...burstMembers, single], 'bursts');
  const burstGroup = groups[0];

  const collapsed = flattenVisibleGroups(groups, new Set());
  assert.deepEqual(
    collapsed.map((entry) => [
      entry.photo.path,
      entry.isExpandedMember,
      entry.stackPosition,
      entry.stackSize,
    ]),
    [
      ['/burst-0.jpg', false, 1, 3],
      ['/single.jpg', false, 1, 1],
    ],
  );
  assert.equal(collapsed[0].group, burstGroup);

  const expanded = flattenVisibleGroups(
    groups,
    new Set([burstGroup.id, groups[1].id]),
  );
  assert.deepEqual(
    expanded.map((entry) => [
      entry.photo.path,
      entry.isExpandedMember,
      entry.stackPosition,
      entry.stackSize,
    ]),
    [
      ['/burst-0.jpg', true, 1, 3],
      ['/burst-1.jpg', true, 2, 3],
      ['/burst-2.jpg', true, 3, 3],
      // Singles stay collapsed even when their id is in the expanded set.
      ['/single.jpg', false, 1, 1],
    ],
  );
});

test('planRejectRestOfGroup blocks singles', () => {
  const [group] = buildPhotoGroups([makePhoto('/only.jpg')], 'off');
  assert.deepEqual(planRejectRestOfGroup(group, '/only.jpg', new Map()), {
    blockedReason: 'single',
    changes: [],
    rejectedAdded: 0,
  });
});

test('planRejectRestOfGroup blocks brackets', () => {
  const members = [-1, 0, 1].map((bias, i) =>
    timedPhoto(`/bracket-${i}.jpg`, 1000 + i, undefined, {
      camera: 'Cam A',
      focal_length: '35mm',
      exposure_bias_ev: bias,
    }),
  );
  const [group] = buildPhotoGroups(members, 'bursts');
  assert.equal(group.kind, 'bracket');
  assert.deepEqual(planRejectRestOfGroup(group, '/bracket-1.jpg', new Map()), {
    blockedReason: 'bracket',
    changes: [],
    rejectedAdded: 0,
  });
});

test('planRejectRestOfGroup picks the winner and rejects only the non-rejected rest', () => {
  const members = [1000, 1001, 1002, 1003].map((at, i) =>
    timedPhoto(`/burst-${i}.jpg`, at, undefined, { camera: 'Cam A' }),
  );
  const [group] = buildPhotoGroups(members, 'bursts');
  const cullFlags = new Map([
    ['/burst-0.jpg', 'picked' as const],
    ['/burst-1.jpg', 'rejected' as const],
    ['/burst-2.jpg', 'rejected' as const],
    // /burst-3.jpg intentionally missing: treated as unflagged.
  ]);

  const plan = planRejectRestOfGroup(group, '/burst-1.jpg', cullFlags);
  assert.deepEqual(plan, {
    blockedReason: null,
    changes: [
      // Winner first, with its exact previous value for undo.
      { path: '/burst-1.jpg', previous: 'rejected', next: 'picked' },
      { path: '/burst-0.jpg', previous: 'picked', next: 'rejected' },
      // /burst-2.jpg is already rejected: no change, not counted.
      { path: '/burst-3.jpg', previous: 'unflagged', next: 'rejected' },
    ],
    rejectedAdded: 2,
  });
});

test('planRejectRestOfGroup is idempotent when flags are already set', () => {
  const members = [1000, 1001, 1002].map((at, i) =>
    timedPhoto(`/burst-${i}.jpg`, at, undefined, { camera: 'Cam A' }),
  );
  const [group] = buildPhotoGroups(members, 'bursts');
  const cullFlags = new Map([
    ['/burst-1.jpg', 'picked' as const],
    ['/burst-0.jpg', 'rejected' as const],
    ['/burst-2.jpg', 'rejected' as const],
  ]);
  assert.deepEqual(planRejectRestOfGroup(group, '/burst-1.jpg', cullFlags), {
    blockedReason: null,
    changes: [],
    rejectedAdded: 0,
  });
});

test('planRejectRestOfGroup does nothing when the winner is not a member', () => {
  const members = [1000, 1001].map((at, i) =>
    timedPhoto(`/burst-${i}.jpg`, at, undefined, { camera: 'Cam A' }),
  );
  const [group] = buildPhotoGroups(members, 'bursts');
  assert.deepEqual(planRejectRestOfGroup(group, '/elsewhere.jpg', new Map()), {
    blockedReason: null,
    changes: [],
    rejectedAdded: 0,
  });
});
