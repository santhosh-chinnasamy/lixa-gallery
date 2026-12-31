import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUBPIXEL_EPSILON,
  auditContrastAndPickAchromatic,
  auditShellAndHig,
  meetsMinSize,
  withinSizeRange,
} from './spec-checks.mjs';

test('subpixel epsilon absorbs WebKitGTK fractional rounding only', () => {
  assert.equal(SUBPIXEL_EPSILON, 0.5);
  // v0.9.0 false failures: fractional reports of nominal sizes.
  assert.equal(meetsMinSize(39.99991989135742, 40), true);
  assert.equal(meetsMinSize(23.996946334838867, 24), true);
  assert.equal(meetsMinSize(35.98790740966797, 36), true);
  assert.equal(meetsMinSize(31.99091911315918, 32), true);
  // Genuinely undersized targets still fail.
  assert.equal(meetsMinSize(34, 36), false);
  assert.equal(meetsMinSize(28, 36), false);
  assert.equal(meetsMinSize(35.4, 36), false);
  assert.equal(meetsMinSize(35.5, 36), true);
  assert.equal(withinSizeRange(39.99991989135742, 36, 48), true);
  assert.equal(withinSizeRange(35, 36, 48), false);
  assert.equal(withinSizeRange(49, 36, 48), false);
});

function mockDriver(source) {
  return { executeScript: async () => source };
}

test('auditShellAndHig filters within-epsilon targets Node-side', async () => {
  const withinEps = await auditShellAndHig(
    mockDriver({
      pass: false,
      horizontalOverflowPx: 0,
      dragRegionViolations: [],
      commandBarHeight: 39.99991989135742,
      statusBarHeight: 23.996946334838867,
      smallTargets: [
        {
          tag: 'button',
          label: 'Toggle sidebar',
          width: 31.9909,
          height: 31.9909,
        },
      ],
      topLevelSlideshow: false,
      remoteAssets: [],
    }),
    { minHitTargetPx: 32 },
  );
  assert.deepEqual(withinEps.smallTargets, []);
  assert.equal(withinEps.pass, true);

  const undersized = await auditShellAndHig(
    mockDriver({
      pass: false,
      horizontalOverflowPx: 0,
      dragRegionViolations: [],
      commandBarHeight: 39.99991989135742,
      statusBarHeight: 23.996946334838867,
      smallTargets: [
        { tag: 'button', label: 'Toggle Sidebar', width: 34, height: 34 },
      ],
      topLevelSlideshow: false,
      remoteAssets: [],
    }),
    { minHitTargetPx: 36 },
  );
  assert.equal(undersized.smallTargets.length, 1);
  assert.equal(undersized.pass, false);
});

test('auditContrast passes through hairline/strong border diagnostics', async () => {
  const contrast = await auditContrastAndPickAchromatic(
    mockDriver({
      isDark: false,
      canvasBg: [242, 242, 242],
      canvasBgCss: 'rgb(242, 242, 242)',
      lowestTextRatio: 3.721,
      textFailures: [
        {
          tag: 'span',
          selector: 'span.text-fg-faint',
          ratio: 3.721,
          threshold: 4.5,
          color: 'rgb(102, 102, 102)',
          background: [220, 220, 220],
          backgroundCss: 'rgb(220, 220, 220)',
        },
      ],
      lowestBorderRatio: 3.329,
      borderFailures: [],
      sampledText: 40,
      sampledBorders: 2,
      sampledHairlineBorders: 17,
      noBorderCount: 21,
      lowestHairlineBorderRatio: 1.162,
      hairlineBorders: [
        { tag: 'button', selector: 'button', kind: 'hairline', ratio: 1.162 },
      ],
      borderTokens: { strong: [128, 128, 123], hairline: [207, 207, 207] },
      pickBadges: [],
      pickAchromaticPass: true,
    }),
  );
  assert.equal(contrast.sampledBorders, 2);
  assert.equal(contrast.sampledHairlineBorders, 17);
  assert.equal(contrast.lowestHairlineBorderRatio, 1.162);
  assert.equal(contrast.hairlineBorders[0].kind, 'hairline');
  assert.equal(contrast.textFailures[0].selector, 'span.text-fg-faint');
  assert.equal(contrast.borderTokens.hairline[0], 207);
});
