import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.join(scriptDir, 'generate-canonical.mjs');

const EXPECTED_COUNTS = {
  'morning-jeep/heron-burst': 12,
  'riverbank/mist': 8,
  'camp/dusk-portraits': 6,
  'C-nested/sub-a/deep': 4,
  'C-nested/sub-b': 3,
  'C-nested': 1,
};

function runGenerator(args) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
  });
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lixa-canonical-test-'));
}

function removeTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function destinationFor(outDir, relativePath) {
  return path.join(outDir, ...relativePath.split('/'));
}

test('generates the canonical directory layout and counts', () => {
  const outDir = makeTempDir();
  try {
    const result = runGenerator(['--out', outDir]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /GENERATED/);

    for (const [directory, expectedCount] of Object.entries(EXPECTED_COUNTS)) {
      const absolute = destinationFor(outDir, directory);
      assert.ok(fs.statSync(absolute).isDirectory(), directory);
      const pngs = fs
        .readdirSync(absolute)
        .filter((name) => name.endsWith('.png'));
      assert.equal(pngs.length, expectedCount, directory);
    }
    assert.ok(fs.existsSync(destinationFor(outDir, 'C-nested/root-frame.png')));

    const manifest = readManifest(outDir);
    assert.equal(manifest.version, 1);
    assert.equal(manifest.generator, 'e2e/fixtures/generate-canonical.mjs');
    assert.equal(manifest.scale, 1);
    assert.equal(manifest.totalFiles, 34);
    assert.equal(manifest.files.length, 34);
    const paths = manifest.files.map((file) => file.path);
    assert.deepEqual(paths, [...paths].sort());
    assert.deepEqual(
      manifest.directories,
      [...Object.keys(EXPECTED_COUNTS)].sort(),
    );
  } finally {
    removeTempDir(outDir);
  }
});

test('generated PNGs are valid and match the manifest', () => {
  const outDir = makeTempDir();
  try {
    const result = runGenerator(['--out', outDir]);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const manifest = readManifest(outDir);
    assert.ok(manifest.totalBytes < 1024 * 1024);
    assert.equal(
      manifest.totalBytes,
      manifest.files.reduce((sum, file) => sum + file.size, 0),
    );

    const pngMagic = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const iendChunk = Buffer.concat([
      Buffer.alloc(4),
      Buffer.from('IEND', 'ascii'),
      Buffer.from([0xae, 0x42, 0x60, 0x82]),
    ]);

    for (const file of manifest.files) {
      const data = fs.readFileSync(destinationFor(outDir, file.path));
      assert.deepEqual(data.subarray(0, 8), pngMagic, file.path);
      assert.deepEqual(
        data.subarray(data.length - iendChunk.length),
        iendChunk,
        file.path,
      );
      assert.ok(data.includes('LixaFixture'), file.path);
      assert.equal(data.length, file.size, file.path);
      assert.equal(sha256Hex(data), file.sha256, file.path);
      assert.equal(file.width, 16, file.path);
      assert.equal(file.height, 16, file.path);
    }
  } finally {
    removeTempDir(outDir);
  }
});

test('generation is deterministic across output directories', () => {
  const first = makeTempDir();
  const second = makeTempDir();
  try {
    const firstResult = runGenerator(['--out', first]);
    const secondResult = runGenerator(['--out', second]);
    assert.equal(firstResult.status, 0, firstResult.stderr);
    assert.equal(secondResult.status, 0, secondResult.stderr);

    const firstManifest = fs.readFileSync(path.join(first, 'manifest.json'));
    const secondManifest = fs.readFileSync(path.join(second, 'manifest.json'));
    assert.deepEqual(firstManifest, secondManifest);
    assert.ok(firstManifest.toString('utf8').endsWith('\n'));
  } finally {
    removeTempDir(first);
    removeTempDir(second);
  }
});

test('re-running without --force is idempotent', () => {
  const outDir = makeTempDir();
  try {
    const firstResult = runGenerator(['--out', outDir]);
    assert.equal(firstResult.status, 0, firstResult.stderr);
    const before = fs.readFileSync(path.join(outDir, 'manifest.json'));

    const secondResult = runGenerator(['--out', outDir]);
    assert.equal(secondResult.status, 0, secondResult.stderr);

    const after = fs.readFileSync(path.join(outDir, 'manifest.json'));
    assert.deepEqual(after, before);
  } finally {
    removeTempDir(outDir);
  }
});

test('--check detects mutation and missing files', () => {
  const outDir = makeTempDir();
  try {
    const generate = runGenerator(['--out', outDir]);
    assert.equal(generate.status, 0, generate.stderr);

    const clean = runGenerator(['--out', outDir, '--check']);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /VERIFIED/);

    const manifest = readManifest(outDir);
    const target = destinationFor(outDir, manifest.files[0].path);
    const mutated = fs.readFileSync(target);
    mutated[20] ^= 0xff;
    fs.writeFileSync(target, mutated);

    const mutatedCheck = runGenerator(['--out', outDir, '--check']);
    assert.notEqual(mutatedCheck.status, 0);

    const restore = runGenerator(['--out', outDir, '--force']);
    assert.equal(restore.status, 0, restore.stderr);
    const restored = runGenerator(['--out', outDir, '--check']);
    assert.equal(restored.status, 0, restored.stderr);

    fs.rmSync(target);
    const missingCheck = runGenerator(['--out', outDir, '--check']);
    assert.notEqual(missingCheck.status, 0);
  } finally {
    removeTempDir(outDir);
  }
});

test('invalid --scale values fail cleanly', () => {
  const parent = makeTempDir();
  const outDir = path.join(parent, 'canonical');
  try {
    for (const value of ['0', '0.24', '4.01', 'abc']) {
      const result = runGenerator(['--out', outDir, '--scale', value]);
      assert.notEqual(result.status, 0, value);
      assert.match(result.stderr, /scale/i, value);
    }
    assert.equal(fs.existsSync(outDir), false);
  } finally {
    removeTempDir(parent);
  }
});
