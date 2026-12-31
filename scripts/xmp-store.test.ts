import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

// `xmpStore.ts` (via `../lib/logger.ts` / `../lib/errorText.ts`) uses Vite-style
// extensionless relative imports, which Node ESM cannot resolve directly.
// Register a tiny resolver hook so this test can import it under
// `node --test`; production code is unchanged and the hook is a no-op for
// specifiers that already carry an extension or have no sibling `.ts` file.
// (Same approach as `scripts/protocol-image.test.ts`.)
const extensionlessLoader = `
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL || '';
  if (
    parent.startsWith('file:') &&
    (specifier.startsWith('./') || specifier.startsWith('../'))
  ) {
    const lastSegment = specifier.split('/').pop() || '';
    if (!lastSegment.includes('.')) {
      const candidate = new URL(specifier + '.ts', parent);
      if (existsSync(fileURLToPath(candidate))) {
        return { url: candidate.href, shortCircuit: true };
      }
    }
  }
  return nextResolve(specifier, context);
}
`;
register(`data:text/javascript,${encodeURIComponent(extensionlessLoader)}`);

const {
  formatXmpExportSummary,
  formatXmpImportSummary,
  parseSidecarNaming,
  parseXmpEnabled,
  syncPhotoXmpIfEnabled,
  xmpEnabled,
  xmpNaming,
} = await import('../src/stores/xmpStore.ts');
const { get } = await import('svelte/store');

test('xmp stores default to off with lightroom naming', () => {
  assert.equal(get(xmpEnabled), false);
  assert.equal(get(xmpNaming), 'lightroom');
});

test('parseSidecarNaming keeps darktable and defaults everything else', () => {
  assert.equal(parseSidecarNaming('lightroom'), 'lightroom');
  assert.equal(parseSidecarNaming('darktable'), 'darktable');
  assert.equal(parseSidecarNaming(' Darktable '), 'darktable');
  assert.equal(parseSidecarNaming('LIGHTROOM'), 'lightroom');
  assert.equal(parseSidecarNaming(null), 'lightroom');
  assert.equal(parseSidecarNaming(undefined), 'lightroom');
  assert.equal(parseSidecarNaming(''), 'lightroom');
  assert.equal(parseSidecarNaming('bogus'), 'lightroom');
  assert.equal(parseSidecarNaming(42), 'lightroom');
  assert.equal(parseSidecarNaming({ naming: 'darktable' }), 'lightroom');
});

test('parseXmpEnabled defaults to false', () => {
  assert.equal(parseXmpEnabled(true), true);
  assert.equal(parseXmpEnabled('true'), true);
  assert.equal(parseXmpEnabled(' True '), true);
  assert.equal(parseXmpEnabled('on'), true);
  assert.equal(parseXmpEnabled('1'), true);
  assert.equal(parseXmpEnabled(1), true);
  assert.equal(parseXmpEnabled(false), false);
  assert.equal(parseXmpEnabled('false'), false);
  assert.equal(parseXmpEnabled('off'), false);
  assert.equal(parseXmpEnabled('0'), false);
  assert.equal(parseXmpEnabled(0), false);
  assert.equal(parseXmpEnabled(null), false);
  assert.equal(parseXmpEnabled(undefined), false);
  assert.equal(parseXmpEnabled(''), false);
  assert.equal(parseXmpEnabled('bogus'), false);
  assert.equal(parseXmpEnabled({}), false);
});

test('syncPhotoXmpIfEnabled is a no-op while XMP is off by default', async () => {
  await assert.doesNotReject(() =>
    syncPhotoXmpIfEnabled('/photos/IMG_0001.CR3'),
  );
});

test('xmp stores round-trip explicit values and reset', () => {
  try {
    xmpEnabled.set(true);
    assert.equal(get(xmpEnabled), true);
    xmpNaming.set('darktable');
    assert.equal(get(xmpNaming), 'darktable');
  } finally {
    xmpEnabled.set(false);
    xmpNaming.set('lightroom');
  }
  assert.equal(get(xmpEnabled), false);
  assert.equal(get(xmpNaming), 'lightroom');
});

test('formatXmpImportSummary summarizes an import report', () => {
  assert.equal(
    formatXmpImportSummary({
      scanned: 120,
      sidecars_found: 10,
      updated: 8,
      failed: 2,
    }),
    'Scanned 120 · 8 updated · 10 sidecars found · 2 failed',
  );
  assert.equal(
    formatXmpImportSummary({
      scanned: 0,
      sidecars_found: 0,
      updated: 0,
      failed: 0,
    }),
    'Scanned 0 · 0 updated · 0 sidecars found · 0 failed',
  );
});

test('formatXmpExportSummary summarizes an export report', () => {
  assert.equal(
    formatXmpExportSummary({
      scanned: 120,
      written: 8,
      skipped: 110,
      failed: 2,
    }),
    'Scanned 120 · 8 written · 110 skipped · 2 failed',
  );
  assert.equal(
    formatXmpExportSummary({
      scanned: 0,
      written: 0,
      skipped: 0,
      failed: 0,
    }),
    'Scanned 0 · 0 written · 0 skipped · 0 failed',
  );
});
