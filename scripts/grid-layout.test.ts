import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GRID_CARD_BORDER_PX,
  GRID_CELL_PADDING_PX,
  GRID_COLUMN_GAP_FACTOR,
  GRID_MAX_CARD_SCALE,
  computeGridLayout,
} from '../src/lib/gridLayout.ts';

test('wide column rowHeight exceeds legacy estimate', () => {
  const layout = computeGridLayout(960, 180);
  const cardH = Math.ceil(layout.cardWidth) + GRID_CARD_BORDER_PX;
  const needed = cardH + GRID_CELL_PADDING_PX * 2;

  assert.equal(layout.columns, 4);
  assert.equal(layout.columnWidth, 240);
  assert.equal(layout.cardWidth, 224);
  assert.ok(layout.rowHeight >= needed);
  assert.ok(layout.rowHeight > 180 + 48);
  assert.equal(layout.rowHeight, 242);
});

test('narrow viewport keeps two columns at 480px', () => {
  const layout = computeGridLayout(480, 180);

  assert.equal(layout.columns, 2);
  assert.equal(layout.columnWidth, 240);
  assert.equal(layout.cardWidth, 224);
  assert.equal(layout.rowHeight, 242);
});

test('zero and tiny widths fall back safely', () => {
  const zero = computeGridLayout(0, 180);
  const tiny = computeGridLayout(32, 180);

  assert.equal(zero.columns, 1);
  assert.equal(zero.columnWidth, 0);
  assert.equal(zero.cardWidth, 0);
  assert.equal(zero.rowHeight, 198);
  assert.equal(tiny.columns, 1);
  assert.equal(tiny.columnWidth, 32);
  assert.equal(tiny.cardWidth, 16);
  assert.equal(tiny.rowHeight, 198);
});

test('card width caps at gridSize times 1.5', () => {
  const huge = computeGridLayout(2000, 1000);
  const single = computeGridLayout(384, 180);

  assert.equal(huge.columns, 1);
  assert.equal(huge.cardWidth, 1000 * GRID_MAX_CARD_SCALE);
  assert.equal(huge.cardWidth, 1500);
  assert.equal(huge.rowHeight, 1518);
  assert.equal(single.columns, 1);
  assert.equal(single.cardWidth, 180 * GRID_MAX_CARD_SCALE);
  assert.equal(single.cardWidth, 270);
});

test('padding clears the outward active ring', () => {
  assert.equal(GRID_CELL_PADDING_PX, 8);
  assert.ok(GRID_CELL_PADDING_PX >= 6);
  assert.equal(GRID_CELL_PADDING_PX * 2, 16);
  // ring-offset-2 + ring-2 extend 4px outward; padding leaves 4px air.
  assert.equal(GRID_CELL_PADDING_PX - 4, 4);
});

test('layout constants match the grid contract', () => {
  assert.equal(GRID_CARD_BORDER_PX, 2);
  assert.equal(GRID_COLUMN_GAP_FACTOR, 16);
  assert.equal(GRID_MAX_CARD_SCALE, 1.5);
});

test('rowHeight covers card border and padding at any width', () => {
  for (const containerWidth of [0, 32, 480, 960, 1440]) {
    const layout = computeGridLayout(containerWidth, 180);
    const cardH = Math.ceil(layout.cardWidth) + GRID_CARD_BORDER_PX;
    const needed = cardH + GRID_CELL_PADDING_PX * 2;

    assert.ok(layout.rowHeight >= needed);
    assert.ok(layout.cardWidth <= 180 * GRID_MAX_CARD_SCALE);
  }
});
