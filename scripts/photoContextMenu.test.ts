import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildShareMenuIds,
  clampMenuPosition,
  clampSubmenuTop,
  computeSubmenuSide,
  inferOsFromNavigator,
  isPhotoUnreadable,
  photoFileName,
  revealLabelKey,
} from '../src/lib/photoContextMenu.ts';

test('revealLabelKey maps each OS to its file-manager label', () => {
  assert.equal(revealLabelKey('macos'), 'contextMenu.revealFinder');
  assert.equal(revealLabelKey('windows'), 'contextMenu.revealExplorer');
  assert.equal(revealLabelKey('linux'), 'contextMenu.revealFileManager');
});

test('revealLabelKey falls back to the file-manager label for unknown OSes', () => {
  assert.equal(revealLabelKey('freebsd'), 'contextMenu.revealFileManager');
  assert.equal(revealLabelKey(''), 'contextMenu.revealFileManager');
  assert.equal(revealLabelKey('MACOS'), 'contextMenu.revealFinder');
  assert.equal(revealLabelKey(' Windows '), 'contextMenu.revealExplorer');
});

test('photoFileName prefers metadata.name', () => {
  assert.equal(
    photoFileName({
      path: '/shoot/day1/IMG_0001.CR3',
      metadata: { name: 'IMG_preferred.jpg' },
    }),
    'IMG_preferred.jpg',
  );
});

test('photoFileName falls back to the last POSIX path segment', () => {
  assert.equal(
    photoFileName({ path: '/shoot/day1/IMG_0001.CR3' }),
    'IMG_0001.CR3',
  );
  assert.equal(photoFileName({ path: '/shoot/day1/', metadata: {} }), 'day1');
});

test('photoFileName falls back to the last Windows path segment', () => {
  assert.equal(
    photoFileName({ path: 'C:\\shoot\\day1\\IMG_0002.jpg' }),
    'IMG_0002.jpg',
  );
  assert.equal(
    photoFileName({ path: 'C:\\shoot\\IMG_0003.jpg\\' }),
    'IMG_0003.jpg',
  );
});

test('photoFileName ignores a blank metadata.name', () => {
  assert.equal(
    photoFileName({ path: '/a/b.jpg', metadata: { name: '   ' } }),
    'b.jpg',
  );
  assert.equal(photoFileName({ path: '' }), '');
});

test('isPhotoUnreadable is true only for a non-blank reason', () => {
  assert.equal(isPhotoUnreadable({ unreadable_reason: null }), false);
  assert.equal(isPhotoUnreadable({}), false);
  assert.equal(isPhotoUnreadable({ unreadable_reason: undefined }), false);
  assert.equal(isPhotoUnreadable({ unreadable_reason: '' }), false);
  assert.equal(isPhotoUnreadable({ unreadable_reason: '   ' }), false);
  assert.equal(
    isPhotoUnreadable({ unreadable_reason: 'corrupt header' }),
    true,
  );
});

test('clampMenuPosition keeps an in-bounds menu where it opened', () => {
  assert.deepEqual(clampMenuPosition(100, 120, 200, 150, 1024, 768), {
    left: 100,
    top: 120,
  });
});

test('clampMenuPosition pulls the menu back from the right and bottom edges', () => {
  assert.deepEqual(clampMenuPosition(1000, 760, 200, 150, 1024, 768), {
    left: 1024 - 200 - 8,
    top: 768 - 150 - 8,
  });
});

test('clampMenuPosition respects the margin at the top and left', () => {
  assert.deepEqual(clampMenuPosition(0, 2, 200, 150, 1024, 768), {
    left: 8,
    top: 8,
  });
  assert.deepEqual(clampMenuPosition(0, 2, 200, 150, 1024, 768, 16), {
    left: 16,
    top: 16,
  });
});

test('clampMenuPosition pins to the margin in a tiny viewport', () => {
  assert.deepEqual(clampMenuPosition(50, 60, 200, 150, 120, 100), {
    left: 8,
    top: 8,
  });
});

test('computeSubmenuSide opens right when the submenu fits', () => {
  assert.equal(computeSubmenuSide(300, 208, 1024), 'right');
  assert.equal(computeSubmenuSide(808, 208, 1024), 'right');
});

test('computeSubmenuSide flips left when the submenu would overflow', () => {
  assert.equal(computeSubmenuSide(809, 208, 1024), 'left');
  assert.equal(computeSubmenuSide(900, 208, 1024, 8), 'left');
});

test('clampSubmenuTop keeps a fitting submenu at the trigger top', () => {
  assert.equal(clampSubmenuTop(100, 200, 800), 100);
  assert.equal(clampSubmenuTop(592, 200, 800), 592);
});

test('clampSubmenuTop shifts a bottom-overflowing submenu up into view', () => {
  assert.equal(clampSubmenuTop(700, 200, 800), 800 - 200 - 8);
  assert.equal(clampSubmenuTop(760, 200, 800, 16), 800 - 200 - 16);
});

test('clampSubmenuTop respects the margin at the top edge', () => {
  assert.equal(clampSubmenuTop(0, 200, 800), 8);
  assert.equal(clampSubmenuTop(2, 200, 800, 16), 16);
});

test('clampSubmenuTop pins to the margin in a tiny viewport', () => {
  assert.equal(clampSubmenuTop(50, 200, 100), 8);
});

test('buildShareMenuIds includes system-share when supported', () => {
  assert.deepEqual(buildShareMenuIds(true), [
    'copy-image',
    'copy-file',
    'copy-path',
    'copy-filename',
    'system-share',
    'export-photo',
  ]);
});

test('buildShareMenuIds omits system-share when unsupported', () => {
  assert.deepEqual(buildShareMenuIds(false), [
    'copy-image',
    'copy-file',
    'copy-path',
    'copy-filename',
    'export-photo',
  ]);
});

test('inferOsFromNavigator detects macOS', () => {
  assert.equal(
    inferOsFromNavigator({
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    }),
    'macos',
  );
  assert.equal(inferOsFromNavigator({ platform: 'MacIntel' }), 'macos');
});

test('inferOsFromNavigator detects Windows', () => {
  assert.equal(
    inferOsFromNavigator({
      platform: 'Win32',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    }),
    'windows',
  );
});

test('inferOsFromNavigator detects Linux and defaults to linux when unknown', () => {
  assert.equal(
    inferOsFromNavigator({
      platform: 'Linux x86_64',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    }),
    'linux',
  );
  assert.equal(inferOsFromNavigator({}), 'linux');
  assert.equal(inferOsFromNavigator({ userAgent: '' }), 'linux');
  assert.equal(inferOsFromNavigator({ platform: '', userAgent: '' }), 'linux');
});
