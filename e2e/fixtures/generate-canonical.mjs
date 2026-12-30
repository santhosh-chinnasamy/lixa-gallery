#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const WIDTH = 16;
const HEIGHT = 16;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = path.join(SCRIPT_DIR, 'canonical');
const USAGE = `Usage: node e2e/fixtures/generate-canonical.mjs [options]

Options:
  --out <dir>     Output directory (default: e2e/fixtures/canonical)
  --scale <float> Size scale multiplier, 0.25..4 (default: 1)
  --force         Regenerate files even if existing files match
  --check         Verify manifest.json checksums and sizes; write nothing
  --help          Print this help and exit 0`;

// Pure-JS CRC32 (IEEE) table, as required for PNG chunks.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function burstTimes() {
  // Fixed sequential gaps, each between 400ms and 1200ms inclusive.
  const gaps = [400, 1200, 700, 500, 1100, 400, 900, 600, 1200, 800, 1000];
  const times = [Date.parse('2026-01-15T06:00:00.000Z')];
  for (const gap of gaps) {
    times.push(times[times.length - 1] + gap);
  }
  return times;
}

function spacedTimes(startIso, count, stepMs) {
  const start = Date.parse(startIso);
  return Array.from({ length: count }, (_, i) => start + i * stepMs);
}

function buildSpecs() {
  const specs = [];
  const addGroup = (group, prefix, times, minBytes, maxBytes) => {
    times.forEach((mtimeMs, index) => {
      const name = `${prefix}-${String(index + 1).padStart(3, '0')}.png`;
      specs.push({
        path: `${group}/${name}`,
        group,
        mtimeMs,
        minBytes,
        maxBytes,
      });
    });
  };

  addGroup(
    'morning-jeep/heron-burst',
    'heron',
    burstTimes(),
    4 * 1024,
    12 * 1024,
  );
  addGroup(
    'riverbank/mist',
    'mist',
    spacedTimes('2026-01-15T06:30:00.000Z', 8, 30_000),
    6 * 1024,
    10 * 1024,
  );
  addGroup(
    'camp/dusk-portraits',
    'portrait',
    spacedTimes('2026-01-15T17:45:00.000Z', 6, 10_000),
    8 * 1024,
    16 * 1024,
  );
  addGroup(
    'C-nested/sub-a/deep',
    'deep',
    spacedTimes('2026-01-15T08:00:00.000Z', 4, 5_000),
    2 * 1024,
    6 * 1024,
  );
  addGroup(
    'C-nested/sub-b',
    'sub-b',
    spacedTimes('2026-01-15T09:00:00.000Z', 3, 5_000),
    2 * 1024,
    6 * 1024,
  );
  specs.push({
    path: 'C-nested/root-frame.png',
    group: 'C-nested',
    mtimeMs: Date.parse('2026-01-15T07:00:00.000Z'),
    minBytes: 2 * 1024,
    maxBytes: 6 * 1024,
  });
  return specs;
}

function targetBytesFor(spec, scale) {
  const digest = createHash('sha256').update(spec.path).digest();
  const fraction = digest.readUInt32BE(0) / 0x100000000;
  const unscaled = spec.minBytes + fraction * (spec.maxBytes - spec.minBytes);
  return Math.max(256, Math.round(unscaled * scale));
}

function hexPadding(spec, length) {
  let padding = '';
  let seed = sha256Hex(spec.path);
  while (padding.length < length) {
    seed = sha256Hex(`${spec.path}:${padding.length}:${seed}`);
    padding += seed;
  }
  return padding.slice(0, length);
}

function createPng(spec, targetBytes) {
  const seed = createHash('sha256').update(spec.path).digest();
  const raw = Buffer.alloc(HEIGHT * (1 + WIDTH * 3));
  let offset = 0;
  for (let y = 0; y < HEIGHT; y += 1) {
    raw[offset] = 0; // Filter type: None, for every scanline.
    offset += 1;
    for (let x = 0; x < WIDTH; x += 1) {
      raw[offset] = (seed[0] + seed[5] + x * 7 + y * 11) & 0xff;
      raw[offset + 1] = (seed[1] + seed[6] + x * 3 + y * 13) & 0xff;
      raw[offset + 2] = (seed[2] + seed[7] + (x + y) * 5) & 0xff;
      offset += 3;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; // Bit depth.
  ihdr[9] = 2; // Colour type: truecolour RGB.
  // Compression, filter method, and interlace bytes remain 0.

  const ihdrChunk = pngChunk('IHDR', ihdr);
  const idatChunk = pngChunk('IDAT', deflateSync(raw, { level: 9 }));
  const iendChunk = pngChunk('IEND', Buffer.alloc(0));
  const keyword = Buffer.from('LixaFixture', 'ascii');
  const withoutText =
    PNG_SIGNATURE.length +
    ihdrChunk.length +
    idatChunk.length +
    iendChunk.length;
  // tEXt overhead: length(4) + type(4) + keyword + NUL(1) + CRC(4).
  const textOverhead = 4 + 4 + keyword.length + 1 + 4;
  const paddingLength = Math.max(0, targetBytes - withoutText - textOverhead);
  const textData = Buffer.concat([
    keyword,
    Buffer.from([0]),
    Buffer.from(hexPadding(spec, paddingLength), 'ascii'),
  ]);

  return Buffer.concat([
    PNG_SIGNATURE,
    ihdrChunk,
    pngChunk('tEXt', textData),
    idatChunk,
    iendChunk,
  ]);
}

function comparePaths(a, b) {
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

function buildEntries(scale) {
  return buildSpecs()
    .map((spec) => {
      const png = createPng(spec, targetBytesFor(spec, scale));
      return {
        path: spec.path,
        group: spec.group,
        width: WIDTH,
        height: HEIGHT,
        size: png.length,
        mtimeMs: spec.mtimeMs,
        sha256: sha256Hex(png),
        png,
      };
    })
    .sort(comparePaths);
}

function buildManifest(entries, scale) {
  return {
    version: 1,
    generator: 'e2e/fixtures/generate-canonical.mjs',
    scale,
    totalFiles: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
    directories: [...new Set(entries.map((entry) => entry.group))].sort(),
    files: entries.map((entry) => ({
      path: entry.path,
      group: entry.group,
      width: entry.width,
      height: entry.height,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      sha256: entry.sha256,
    })),
  };
}

export function generateCanonical({ outDir, scale = 1, force = false }) {
  const entries = buildEntries(scale);
  const manifest = buildManifest(entries, scale);
  const manifestBuffer = Buffer.from(
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  mkdirSync(outDir, { recursive: true });
  let written = 0;
  let skipped = 0;
  for (const entry of entries) {
    const destination = path.join(outDir, ...entry.path.split('/'));
    mkdirSync(path.dirname(destination), { recursive: true });

    let shouldWrite = force || !existsSync(destination);
    if (!shouldWrite) {
      const existing = readFileSync(destination);
      shouldWrite =
        existing.length !== entry.size || sha256Hex(existing) !== entry.sha256;
    }
    if (shouldWrite) {
      writeFileSync(destination, entry.png);
      written += 1;
    } else {
      skipped += 1;
    }
    const when = new Date(entry.mtimeMs);
    utimesSync(destination, when, when);
  }

  const manifestPath = path.join(outDir, 'manifest.json');
  const manifestUnchanged =
    existsSync(manifestPath) &&
    readFileSync(manifestPath).equals(manifestBuffer);
  if (!manifestUnchanged) {
    writeFileSync(manifestPath, manifestBuffer);
  }

  return {
    manifest,
    manifestSha256: sha256Hex(manifestBuffer),
    totalFiles: manifest.totalFiles,
    totalBytes: manifest.totalBytes,
    written,
    skipped,
  };
}

export function checkCanonical(outDir) {
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest: ${manifestPath}`);
  }
  const manifestBuffer = readFileSync(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBuffer.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid manifest JSON: ${error.message}`);
  }
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error('Invalid manifest: expected a files array');
  }

  const errors = [];
  const seen = new Set();
  let totalBytes = 0;
  const resolvedOut = path.resolve(outDir);
  for (const entry of manifest.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      entry.path.length === 0 ||
      typeof entry.size !== 'number' ||
      typeof entry.sha256 !== 'string'
    ) {
      errors.push(`Invalid manifest entry: ${JSON.stringify(entry)}`);
      continue;
    }
    if (seen.has(entry.path)) {
      errors.push(`Duplicate manifest path: ${entry.path}`);
    }
    seen.add(entry.path);
    totalBytes += entry.size;

    const destination = path.resolve(resolvedOut, entry.path);
    if (
      destination !== resolvedOut &&
      !destination.startsWith(`${resolvedOut}${path.sep}`)
    ) {
      errors.push(`Manifest path escapes output directory: ${entry.path}`);
      continue;
    }
    if (!existsSync(destination)) {
      errors.push(`Missing file: ${entry.path}`);
      continue;
    }
    const data = readFileSync(destination);
    if (data.length !== entry.size) {
      errors.push(
        `Size mismatch: ${entry.path} ` +
          `(expected ${entry.size}, got ${data.length})`,
      );
    }
    if (sha256Hex(data) !== entry.sha256) {
      errors.push(`SHA-256 mismatch: ${entry.path}`);
    }
  }

  if (
    manifest.totalFiles !== undefined &&
    manifest.totalFiles !== manifest.files.length
  ) {
    errors.push(
      `Total file count mismatch: expected ${manifest.files.length}, ` +
        `manifest says ${manifest.totalFiles}`,
    );
  }
  if (
    manifest.totalBytes !== undefined &&
    manifest.totalBytes !==
      manifest.files.reduce(
        (sum, entry) =>
          sum + (typeof entry?.size === 'number' ? entry.size : 0),
        0,
      )
  ) {
    errors.push('Manifest totalBytes does not match file sizes');
  }

  if (errors.length > 0) {
    throw new Error(errors.join('\n'));
  }
  return {
    manifest,
    manifestSha256: sha256Hex(manifestBuffer),
    totalFiles: manifest.files.length,
    totalBytes,
  };
}

export function parseArgs(argv) {
  const options = {
    outDir: DEFAULT_OUT,
    scale: 1,
    force: false,
    check: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let value;
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--check') {
      options.check = true;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      value = arg === '--out' ? argv[++i] : arg.slice('--out='.length);
      if (!value) throw new Error('Option --out requires a value');
      options.outDir = path.resolve(value);
    } else if (arg === '--scale' || arg.startsWith('--scale=')) {
      value = arg === '--scale' ? argv[++i] : arg.slice('--scale='.length);
      if (value === undefined) {
        throw new Error('Option --scale requires a value');
      }
      const scale = Number(value);
      if (!Number.isFinite(scale) || scale < 0.25 || scale > 4) {
        throw new Error(
          `Invalid --scale "${value}": expected a number between 0.25 and 4`,
        );
      }
      options.scale = scale;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(USAGE);
    return;
  }

  try {
    if (options.check) {
      const result = checkCanonical(options.outDir);
      console.log(
        `VERIFIED OK files=${result.totalFiles} ` +
          `bytes=${result.totalBytes} ` +
          `manifestSha256=${result.manifestSha256}`,
      );
    } else {
      const result = generateCanonical(options);
      console.log(
        `GENERATED OK files=${result.totalFiles} ` +
          `bytes=${result.totalBytes} ` +
          `manifestSha256=${result.manifestSha256} ` +
          `written=${result.written} skipped=${result.skipped}`,
      );
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}

const entryPoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : '';
if (entryPoint && import.meta.url === entryPoint) {
  main(process.argv.slice(2));
}
