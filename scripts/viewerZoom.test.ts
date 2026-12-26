import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampPanOffsets,
  fitScaleFor,
  realZoomPercent,
  scaleForOneToOne,
  zoomLabel,
  zoomTowardPoint,
} from '../src/lib/viewerZoom.ts';

test('fitScaleFor returns the fitted-to-natural ratio', () => {
  assert.equal(fitScaleFor(6000, 4000, 1200, 800), 0.2);
  assert.equal(fitScaleFor(3000, 4000, 1200, 800), 0.2);
  assert.equal(fitScaleFor(1000, 1000, 500, 500), 0.5);
});

test('fitScaleFor falls back to 1 for missing dimensions', () => {
  assert.equal(fitScaleFor(0, 4000, 1200, 800), 1);
  assert.equal(fitScaleFor(6000, 0, 1200, 800), 1);
  assert.equal(fitScaleFor(6000, 4000, 0, 800), 1);
  assert.equal(fitScaleFor(6000, 4000, 1200, 0), 1);
});

test('realZoomPercent reports true real-pixel percentages', () => {
  // 6000x4000 fit inside 1200x800 renders at 20% of natural pixels.
  assert.equal(realZoomPercent(1, 6000, 4000, 1200, 800), 20);
  assert.equal(realZoomPercent(5, 6000, 4000, 1200, 800), 100);
  assert.equal(realZoomPercent(1.2, 6000, 4000, 1200, 800), 24);
  assert.equal(realZoomPercent(2, 6000, 4000, 1200, 800), 40);
});

test('realZoomPercent does not upscale images smaller than the viewport', () => {
  assert.equal(realZoomPercent(1, 600, 400, 1200, 800), 100);
  assert.equal(realZoomPercent(2, 600, 400, 1200, 800), 200);
});

test('realZoomPercent returns 100 when dimensions are unknown', () => {
  assert.equal(realZoomPercent(1, 0, 0, 1200, 800), 100);
  assert.equal(realZoomPercent(3, 6000, 4000, 0, 0), 100);
});

test('zoomLabel shows Fit at fit scale and real percentages when zoomed', () => {
  assert.equal(zoomLabel(1, 6000, 4000, 1200, 800), 'Fit');
  assert.equal(zoomLabel(1.001, 6000, 4000, 1200, 800), 'Fit');
  assert.equal(zoomLabel(1.2, 6000, 4000, 1200, 800), '24%');
  assert.equal(zoomLabel(5, 6000, 4000, 1200, 800), '100%');
  assert.equal(zoomLabel(10, 6000, 4000, 1200, 800), '200%');
});

test('scaleForOneToOne reaches true 1:1 for large images', () => {
  assert.equal(scaleForOneToOne(6000, 4000, 1200, 800), 5);
  assert.equal(scaleForOneToOne(3000, 4000, 1200, 800), 5);
  assert.equal(scaleForOneToOne(2400, 1600, 1200, 800), 2);
});

test('scaleForOneToOne stays at 1 for images smaller than the viewport', () => {
  assert.equal(scaleForOneToOne(600, 400, 1200, 800), 1);
  assert.equal(scaleForOneToOne(6000, 4000, 0, 0), 1);
});

test('zoomTowardPoint keeps the cursor-pointed pixel fixed when zooming in', () => {
  const pointerRelX = 120;
  const pointerRelY = -60;
  const currentScale = 1;
  const offsetX = 10;
  const offsetY = -20;
  const targetScale = 5;

  const result = zoomTowardPoint(
    currentScale,
    targetScale,
    offsetX,
    offsetY,
    pointerRelX,
    pointerRelY,
  );

  assert.equal(result.scale, targetScale);
  // Image-local point under the cursor before the zoom.
  const localX = (pointerRelX - offsetX) / currentScale;
  const localY = (pointerRelY - offsetY) / currentScale;
  // Same image-local point must still map to the cursor afterwards.
  assert.ok(
    Math.abs(result.offsetX + localX * targetScale - pointerRelX) < 1e-9,
  );
  assert.ok(
    Math.abs(result.offsetY + localY * targetScale - pointerRelY) < 1e-9,
  );
});

test('zoomTowardPoint keeps the cursor-pointed pixel fixed when zooming out', () => {
  const pointerRelX = -150;
  const pointerRelY = 80;
  const currentScale = 4;
  const offsetX = -360;
  const offsetY = 210;
  const targetScale = 1.5;

  const result = zoomTowardPoint(
    currentScale,
    targetScale,
    offsetX,
    offsetY,
    pointerRelX,
    pointerRelY,
  );

  assert.equal(result.scale, targetScale);
  const localX = (pointerRelX - offsetX) / currentScale;
  const localY = (pointerRelY - offsetY) / currentScale;
  assert.ok(
    Math.abs(result.offsetX + localX * targetScale - pointerRelX) < 1e-9,
  );
  assert.ok(
    Math.abs(result.offsetY + localY * targetScale - pointerRelY) < 1e-9,
  );
});

test('clampPanOffsets bounds panning to the edge without empty space', () => {
  // Rendered fit box 1000x800 at 2x = 2000x1600 inside 1200x800.
  // Max offsets are (2000 - 1200) / 2 = 400 and (1600 - 800) / 2 = 400.
  assert.deepEqual(clampPanOffsets(1000, -1000, 1000, 800, 2, 1200, 800), {
    offsetX: 400,
    offsetY: -400,
  });
  assert.deepEqual(clampPanOffsets(-250, 120, 1000, 800, 2, 1200, 800), {
    offsetX: -250,
    offsetY: 120,
  });
});

test('clampPanOffsets pins offsets to zero when the image fits the box', () => {
  // Rendered fit box 1000x800 at 1x is smaller than 1200x800 in X.
  assert.deepEqual(clampPanOffsets(100, -100, 1000, 800, 1, 1200, 800), {
    offsetX: 0,
    offsetY: 0,
  });
  // Rendered fit box smaller than box in both dimensions.
  assert.deepEqual(clampPanOffsets(50, 50, 400, 300, 1, 1200, 800), {
    offsetX: 0,
    offsetY: 0,
  });
});
