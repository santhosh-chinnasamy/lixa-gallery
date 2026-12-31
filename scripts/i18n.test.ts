import assert from 'node:assert/strict';
import { test } from 'node:test';
import en from '../src/lib/i18n/en.json' with { type: 'json' };
import { t, tp } from '../src/lib/i18n/index.ts';

test('t returns the exact catalog string without params', () => {
  assert.equal(t('toolbar.openFolder'), 'Open Folder');
  assert.equal(t('nav.allPhotos'), 'All Photos');
  assert.equal(t('picks.exportPicks'), 'Export picks');
});

test('t interpolates {param} placeholders', () => {
  assert.equal(
    t('picks.pickedAcrossAllFolders', { count: 3 }),
    '3 picked across all folders',
  );
  assert.equal(
    t('export.selectedSummary', { selected: 2, total: 5 }),
    '2 of 5 selected',
  );
});

test('t leaves missing params intact without throwing', () => {
  assert.doesNotThrow(() => t('picks.pickedAcrossAllFolders'));
  assert.equal(
    t('picks.pickedAcrossAllFolders'),
    '{count} picked across all folders',
  );
  assert.equal(
    t('export.selectedSummary', { selected: 2 }),
    '2 of {total} selected',
  );
});

test('tp pluralizes photo for 0, 1, 2, and 1000', () => {
  assert.equal(tp(0, 'photo.one', 'photo.other'), '0 photos');
  assert.equal(tp(1, 'photo.one', 'photo.other'), '1 photo');
  assert.equal(tp(2, 'photo.one', 'photo.other'), '2 photos');
  assert.equal(tp(1000, 'photo.one', 'photo.other'), '1000 photos');
  assert.equal(tp(-1, 'photo.one', 'photo.other'), '-1 photo');
});

test('tp pluralizes pickedCount for 0, 1, 2, and 1000', () => {
  assert.equal(tp(0, 'pickedCount.one', 'pickedCount.other'), '0 picked');
  assert.equal(tp(1, 'pickedCount.one', 'pickedCount.other'), '1 picked');
  assert.equal(tp(2, 'pickedCount.one', 'pickedCount.other'), '2 picked');
  assert.equal(tp(1000, 'pickedCount.one', 'pickedCount.other'), '1000 picked');
});

test('Clear Folder Picks copy uses the canonical label', () => {
  assert.equal(t('picks.clearCurrentSelection'), 'Clear Folder Picks');
  assert.equal(t('picks.clearFolder'), 'Clear Folder Picks');
  assert.equal(
    t('picks.clearCurrentFolderTitle'),
    'Clear Current Folder Picks',
  );
});

test('Clear Folder Picks confirmation names the exact picks count', () => {
  assert.equal(
    t('picks.clearCurrentFolderDescription', {
      count: tp(1, 'picksCount.one', 'picksCount.other'),
      folder: 'Wedding',
    }),
    'Are you sure you want to remove 1 pick from Wedding?',
  );
  assert.equal(
    t('picks.clearCurrentFolderDescription', {
      count: tp(5, 'picksCount.one', 'picksCount.other'),
      folder: 'Wedding',
    }),
    'Are you sure you want to remove 5 picks from Wedding?',
  );
});

test('every value in en.json is a non-empty trimmed string', () => {
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string', `${key} should be a string`);
    assert.ok(value.length > 0, `${key} should be non-empty`);
    assert.equal(value, value.trim(), `${key} should be trimmed`);
  }
});
