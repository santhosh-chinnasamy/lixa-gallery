import type { PhotoMetadata } from '../types/photo';
import type { CullFlag } from './cull';
import type { CullFlagChange } from './cullHistory';

type ExifWithOptionalBias = NonNullable<PhotoMetadata['exif']> & {
  exposure_bias_ev?: number;
};

export type GroupingMode = 'off' | 'bursts' | 'duplicates';
export type PhotoGroupKind = 'single' | 'burst' | 'bracket' | 'duplicate';

export const BURST_GAP_OPTIONS_MS = [1000, 1500, 2000, 3000] as const;
export type BurstGapMs = (typeof BURST_GAP_OPTIONS_MS)[number];
export const DEFAULT_BURST_GAP_MS: BurstGapMs = 1500;
export const DEFAULT_DUPLICATE_HAMMING_THRESHOLD = 8;

export interface PhotoGroup {
  id: string;
  kind: PhotoGroupKind;
  cover: PhotoMetadata;
  members: PhotoMetadata[];
  pickedCount: number;
  rejectedCount: number;
}

export interface FlattenedGroupEntry {
  group: PhotoGroup;
  photo: PhotoMetadata;
  /** True when the group has > 1 member and is currently expanded. */
  isExpandedMember: boolean;
  /** 1-based position inside the group (1 for singles and collapsed covers). */
  stackPosition: number;
  /** Total members in the group (1 for singles). */
  stackSize: number;
}

export interface GroupOptions {
  burstGapMs?: number;
  duplicateThreshold?: number;
  cullFlags?: ReadonlyMap<string, CullFlag>;
}

export interface RejectRestPlan {
  blockedReason: 'single' | 'bracket' | null;
  changes: CullFlagChange[];
  rejectedAdded: number;
}

const NIBBLE_POPCOUNT_LUT: readonly number[] = [
  0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4,
];

const GROUP_ID_PREFIX: Record<PhotoGroupKind, string> = {
  single: 'single',
  burst: 'burst',
  bracket: 'bracket',
  duplicate: 'dup',
};

export function captureTimestampMs(photo: PhotoMetadata): number | null {
  const capturedAt = photo.exif?.captured_at;
  if (typeof capturedAt !== 'number' || !Number.isFinite(capturedAt)) {
    return null;
  }
  const capturedSubsec = photo.exif?.captured_subsec;
  const subsecMs =
    typeof capturedSubsec === 'number' && Number.isFinite(capturedSubsec)
      ? capturedSubsec / 1000
      : 0;
  return capturedAt * 1000 + subsecMs;
}

function nibbleValue(code: number): number | null {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return null;
}

function parseHexNibbles(value: string): number[] | null {
  if (typeof value !== 'string' || value.length !== 16) return null;
  const nibbles: number[] = [];
  for (let i = 0; i < 16; i++) {
    const nibble = nibbleValue(value.charCodeAt(i));
    if (nibble === null) return null;
    nibbles.push(nibble);
  }
  return nibbles;
}

export function hammingDistanceHex(a: string, b: string): number | null {
  const aNibbles = parseHexNibbles(a);
  const bNibbles = parseHexNibbles(b);
  if (aNibbles === null || bNibbles === null) return null;
  let distance = 0;
  for (let i = 0; i < 16; i++) {
    const xor = (aNibbles[i] as number) ^ (bNibbles[i] as number);
    distance += NIBBLE_POPCOUNT_LUT[xor] as number;
  }
  return distance;
}

type ExifStringField = 'camera' | 'focal_length' | 'shutter' | 'aperture';

function exifStringValues(
  members: readonly PhotoMetadata[],
  field: ExifStringField,
): string[] {
  const values: string[] = [];
  for (const member of members) {
    const value = member.exif?.[field];
    if (typeof value === 'string' && value.length > 0) {
      values.push(value);
    }
  }
  return values;
}

function distinctCount<T>(values: readonly T[]): number {
  return new Set(values).size;
}

export function isExposureBracket(members: readonly PhotoMetadata[]): boolean {
  if (members.length < 2 || members.length > 9) return false;

  const cameraValues = exifStringValues(members, 'camera');
  const focalValues = exifStringValues(members, 'focal_length');
  const sharesCamera = distinctCount(cameraValues) <= 1;
  const sharesFocal = distinctCount(focalValues) <= 1;

  // Case A: AEB via exposure_bias_ev.
  const biasValues: number[] = [];
  for (const member of members) {
    const bias = (member.exif as ExifWithOptionalBias | undefined)
      ?.exposure_bias_ev;
    if (typeof bias === 'number' && Number.isFinite(bias)) {
      biasValues.push(bias);
    }
  }
  if (
    biasValues.length >= 2 &&
    sharesCamera &&
    sharesFocal &&
    Math.max(...biasValues) - Math.min(...biasValues) >= 0.25 - 1e-9
  ) {
    return true;
  }

  // Case B: manual exposure bracket.
  if (members.length > 7) return false;
  if (focalValues.length < 2 || distinctCount(focalValues) !== 1) return false;
  if (!sharesCamera) return false;

  const shutterVaries =
    distinctCount(exifStringValues(members, 'shutter')) >= 2;
  const apertureVaries =
    distinctCount(exifStringValues(members, 'aperture')) >= 2;
  if (!shutterVaries && !apertureVaries) return false;

  const isoValues: number[] = [];
  for (const member of members) {
    const iso = member.exif?.iso;
    if (typeof iso === 'number' && Number.isFinite(iso)) {
      isoValues.push(iso);
    }
  }
  const isoConstant = distinctCount(isoValues) <= 1;

  // Exactly one stepping field qualifies on its own; if both shutter and
  // aperture vary, require constant ISO to rule out auto-exposure jitter.
  return !shutterVaries || !apertureVaries || isoConstant;
}

function flagFor(
  path: string,
  cullFlags: ReadonlyMap<string, CullFlag> | undefined,
): CullFlag {
  return cullFlags?.get(path) ?? 'unflagged';
}

function makePhotoGroup(
  kind: PhotoGroupKind,
  members: PhotoMetadata[],
  cullFlags: ReadonlyMap<string, CullFlag> | undefined,
): PhotoGroup {
  const cover = members[0] as PhotoMetadata;
  let pickedCount = 0;
  let rejectedCount = 0;
  for (const member of members) {
    const flag = flagFor(member.path, cullFlags);
    if (flag === 'picked') pickedCount++;
    else if (flag === 'rejected') rejectedCount++;
  }
  return {
    id: `${GROUP_ID_PREFIX[kind]}:${cover.path}`,
    kind,
    cover,
    members,
    pickedCount,
    rejectedCount,
  };
}

export function buildPhotoGroups(
  photos: readonly PhotoMetadata[],
  mode: GroupingMode,
  hashes?: ReadonlyMap<string, string>,
  options?: GroupOptions,
): PhotoGroup[] {
  const cullFlags = options?.cullFlags;

  if (mode === 'off') {
    return photos.map((photo) => makePhotoGroup('single', [photo], cullFlags));
  }

  if (mode === 'bursts') {
    const burstGapMs = options?.burstGapMs ?? DEFAULT_BURST_GAP_MS;
    interface IndexedPhoto {
      photo: PhotoMetadata;
      index: number;
      timestampMs: number;
    }
    interface RawGroup {
      members: PhotoMetadata[];
      earliestIndex: number;
    }

    const timestamped: IndexedPhoto[] = [];
    const rawGroups: RawGroup[] = [];
    photos.forEach((photo, index) => {
      const timestampMs = captureTimestampMs(photo);
      if (timestampMs === null) {
        rawGroups.push({ members: [photo], earliestIndex: index });
      } else {
        timestamped.push({ photo, index, timestampMs });
      }
    });

    timestamped.sort(
      (a, b) => a.timestampMs - b.timestampMs || a.index - b.index,
    );

    let currentRun: IndexedPhoto[] = [];
    const flushRun = (): void => {
      if (currentRun.length === 0) return;
      rawGroups.push({
        members: currentRun.map((entry) => entry.photo),
        earliestIndex: Math.min(...currentRun.map((entry) => entry.index)),
      });
      currentRun = [];
    };

    for (const entry of timestamped) {
      const previous = currentRun[currentRun.length - 1];
      if (previous === undefined) {
        currentRun.push(entry);
        continue;
      }
      const previousCamera = previous.photo.exif?.camera;
      const currentCamera = entry.photo.exif?.camera;
      const cameraConflict =
        typeof previousCamera === 'string' &&
        previousCamera.length > 0 &&
        typeof currentCamera === 'string' &&
        currentCamera.length > 0 &&
        previousCamera !== currentCamera;
      const withinGap = entry.timestampMs - previous.timestampMs <= burstGapMs;
      if (withinGap && !cameraConflict) {
        currentRun.push(entry);
      } else {
        flushRun();
        currentRun.push(entry);
      }
    }
    flushRun();

    rawGroups.sort((a, b) => a.earliestIndex - b.earliestIndex);
    return rawGroups.map((raw) => {
      if (raw.members.length === 1) {
        return makePhotoGroup('single', raw.members, cullFlags);
      }
      const kind = isExposureBracket(raw.members) ? 'bracket' : 'burst';
      return makePhotoGroup(kind, raw.members, cullFlags);
    });
  }

  const duplicateThreshold =
    options?.duplicateThreshold ?? DEFAULT_DUPLICATE_HAMMING_THRESHOLD;
  const orderedMemberLists: PhotoMetadata[][] = [];
  const clusters: { members: PhotoMetadata[]; anchorHash: string }[] = [];

  for (const photo of photos) {
    const hash = hashes?.get(photo.path);
    if (hash === undefined || parseHexNibbles(hash) === null) {
      orderedMemberLists.push([photo]);
      continue;
    }

    let bestCluster: { members: PhotoMetadata[]; anchorHash: string } | null =
      null;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const cluster of clusters) {
      const distance = hammingDistanceHex(hash, cluster.anchorHash);
      if (
        distance !== null &&
        distance <= duplicateThreshold &&
        distance < bestDistance
      ) {
        bestDistance = distance;
        bestCluster = cluster;
      }
    }

    if (bestCluster !== null) {
      bestCluster.members.push(photo);
    } else {
      const members = [photo];
      orderedMemberLists.push(members);
      clusters.push({ members, anchorHash: hash });
    }
  }

  return orderedMemberLists.map((members) =>
    makePhotoGroup(
      members.length >= 2 ? 'duplicate' : 'single',
      members,
      cullFlags,
    ),
  );
}

export function flattenVisibleGroups(
  groups: readonly PhotoGroup[],
  expandedGroupIds: ReadonlySet<string>,
): FlattenedGroupEntry[] {
  const entries: FlattenedGroupEntry[] = [];
  for (const group of groups) {
    const stackSize = group.members.length;
    if (stackSize <= 1 || !expandedGroupIds.has(group.id)) {
      entries.push({
        group,
        photo: group.cover,
        isExpandedMember: false,
        stackPosition: 1,
        stackSize,
      });
    } else {
      group.members.forEach((photo, index) => {
        entries.push({
          group,
          photo,
          isExpandedMember: true,
          stackPosition: index + 1,
          stackSize,
        });
      });
    }
  }
  return entries;
}

export function planRejectRestOfGroup(
  group: PhotoGroup,
  winnerPath: string,
  cullFlags: ReadonlyMap<string, CullFlag>,
): RejectRestPlan {
  if (group.members.length <= 1) {
    return { blockedReason: 'single', changes: [], rejectedAdded: 0 };
  }
  if (group.kind === 'bracket') {
    return { blockedReason: 'bracket', changes: [], rejectedAdded: 0 };
  }
  if (!group.members.some((member) => member.path === winnerPath)) {
    return { blockedReason: null, changes: [], rejectedAdded: 0 };
  }

  const changes: CullFlagChange[] = [];
  let rejectedAdded = 0;

  const winnerPrevious = flagFor(winnerPath, cullFlags);
  if (winnerPrevious !== 'picked') {
    changes.push({
      path: winnerPath,
      previous: winnerPrevious,
      next: 'picked',
    });
  }

  for (const member of group.members) {
    if (member.path === winnerPath) continue;
    const previous = flagFor(member.path, cullFlags);
    if (previous !== 'rejected') {
      changes.push({ path: member.path, previous, next: 'rejected' });
      rejectedAdded++;
    }
  }

  return { blockedReason: null, changes, rejectedAdded };
}
