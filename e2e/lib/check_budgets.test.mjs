import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { evaluateBudgets } from './check_budgets.mjs';

const BUDGETS = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../budgets.json', import.meta.url)), 'utf8'),
);

function fixture() {
  const results = [
    // Warm rows are ignored by the cold A budget.
    { scenario: 'first-load', folder: 'A', temperature: 'warm', visibleMs: 9999, failed: 0 },
    { scenario: 'first-load', folder: 'A', temperature: 'cold', visibleMs: 1200, failed: 0, droppedCaches: true },
    { scenario: 'first-load', folder: 'A', temperature: 'cold', visibleMs: 4000, failed: 0, droppedCaches: true },
    { scenario: 'first-load', folder: 'A', temperature: 'cold', visibleMs: 2000, failed: 0, droppedCaches: true },
    { scenario: 'first-load', folder: 'D', temperature: 'cold', visibleMs: 5000, failed: 0, droppedCaches: true },
    { scenario: 'first-load', folder: 'D', temperature: 'warm', visibleMs: 1000, failed: 0 },
    { scenario: 'scroll', run: 1, flickFrame: { max: 20 } },
    { scenario: 'scroll', run: 2, flickFrame: { max: 30 } },
    { scenario: 'scroll', run: 3, flickFrame: { max: 10 } },
    { scenario: 'viewer', arrowMs: 15000 },
    { scenario: 'viewer', arrowMs: 12000 },
    { scenario: 'viewer', arrowMs: 18000 },
    { scenario: 'cull-fast', picked: 220 },
    { scenario: 'cull-fast', picked: 200 },
  ];
  const decodeSwitch = [
    { run: 1, backVisibleMs: 100, sweptFailed: 0, dropped: true },
    { run: 2, backVisibleMs: 300, sweptFailed: 0, dropped: true },
    { run: 3, backVisibleMs: 200, sweptFailed: 0, dropped: true },
  ];
  return { results, decodeSwitch };
}

function evaluate(results, decodeSwitch, options = {}) {
  return evaluateBudgets({ results, decodeSwitch, budgets: BUDGETS, ...options });
}

function find(outcome, name) {
  return outcome.checks.find((check) => check.name === name);
}

test('all budgets pass and medians are used across three runs', () => {
  const { results, decodeSwitch } = fixture();
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, false);
  assert.equal(find(outcome, 'coldVisibleAMsMax').status, 'PASS');
  assert.equal(find(outcome, 'coldVisibleAMsMax').measured, 2000);
  assert.equal(find(outcome, 'decodeSwitchBackVisibleMsMax').measured, 200);
  assert.equal(find(outcome, 'scrollFlickFrameMaxMs').measured, 30);
  assert.equal(find(outcome, 'viewerArrowMsMax').measured, 15000);
  assert.equal(find(outcome, 'cullFastPickedMin').measured, 200);
  assert.equal(find(outcome, 'maxFailedJpegCells').measured, 0);
  assert.equal(find(outcome, 'maxDecodeSwitchSweptFailed').measured, 0);
  assert.equal(outcome.checks.some((check) => check.status === 'FAIL'), false);
});

test('fails when coldVisible A median exceeds the budget', () => {
  const { results, decodeSwitch } = fixture();
  for (const row of results) {
    if (row.scenario === 'first-load' && row.folder === 'A' && row.temperature === 'cold') {
      row.visibleMs = 5000;
    }
  }
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'coldVisibleAMsMax').status, 'FAIL');
});

test('fails when decode-switch backVisibleMs median exceeds the budget', () => {
  const { results, decodeSwitch } = fixture();
  for (const row of decodeSwitch) row.backVisibleMs = 600;
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'decodeSwitchBackVisibleMsMax').status, 'FAIL');
});

test('fails when scroll flickFrame.max exceeds the budget', () => {
  const { results, decodeSwitch } = fixture();
  results.find((row) => row.scenario === 'scroll').flickFrame.max = 51;
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'scrollFlickFrameMaxMs').status, 'FAIL');
});

test('fails when viewer arrowMs median exceeds the budget', () => {
  const { results, decodeSwitch } = fixture();
  for (const row of results) {
    if (row.scenario === 'viewer') row.arrowMs = 16001;
  }
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'viewerArrowMsMax').status, 'FAIL');
});

test('fails when cull-fast picked minimum is below the budget', () => {
  const { results, decodeSwitch } = fixture();
  for (const row of results) {
    if (row.scenario === 'cull-fast') row.picked = 199;
  }
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'cullFastPickedMin').status, 'FAIL');
});

test('fails when any A/D first-load row has failed cells', () => {
  const { results, decodeSwitch } = fixture();
  results.find((row) => row.scenario === 'first-load' && row.folder === 'D').failed = 2;
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'maxFailedJpegCells').status, 'FAIL');
  assert.equal(find(outcome, 'maxFailedJpegCells').measured, 2);
});

test('fails when decode-switch sweptFailed is non-zero', () => {
  const { results, decodeSwitch } = fixture();
  decodeSwitch[1].sweptFailed = 1;
  const outcome = evaluate(results, decodeSwitch);
  assert.equal(outcome.failed, true);
  assert.equal(find(outcome, 'maxDecodeSwitchSweptFailed').status, 'FAIL');
  assert.equal(find(outcome, 'maxDecodeSwitchSweptFailed').measured, 1);
});

test('missing metrics fail by default and become SKIP with skipMissing', () => {
  const { results } = fixture();
  const filtered = results.filter((row) => row.scenario !== 'viewer');
  const strict = evaluate(filtered, []);
  assert.equal(strict.failed, true);
  assert.equal(find(strict, 'viewerArrowMsMax').status, 'FAIL');
  assert.equal(find(strict, 'viewerArrowMsMax').measured, 'missing');
  assert.equal(find(strict, 'decodeSwitchBackVisibleMsMax').status, 'FAIL');

  const skipped = evaluate(filtered, [], { skipMissing: true });
  assert.equal(skipped.failed, false);
  assert.equal(find(skipped, 'viewerArrowMsMax').status, 'SKIP');
  assert.equal(find(skipped, 'decodeSwitchBackVisibleMsMax').status, 'SKIP');
  assert.equal(find(skipped, 'maxDecodeSwitchSweptFailed').status, 'SKIP');
});

test('strictCold fails and default mode warns when cache drops are missing', () => {
  const { results, decodeSwitch } = fixture();
  for (const row of results) {
    if (row.scenario === 'first-load' && row.folder === 'A' && row.temperature === 'cold') {
      row.droppedCaches = false;
    }
  }
  decodeSwitch[0].dropped = false;

  const warned = evaluate(results, decodeSwitch);
  assert.equal(warned.failed, false);
  assert.equal(find(warned, 'coldCacheDropped').status, 'WARN');
  assert.equal(find(warned, 'coldCacheDropped').measured, '4 not dropped');

  const strict = evaluate(results, decodeSwitch, { strictCold: true });
  assert.equal(strict.failed, true);
  assert.equal(find(strict, 'coldCacheDropped').status, 'FAIL');
  assert.equal(find(strict, 'coldCacheDropped').measured, '4 not dropped');
});

test('cull-fast is skipped when the build lacks the feature', () => {
  const { results, decodeSwitch } = fixture();
  const filtered = results.filter((row) => row.scenario !== 'cull-fast');
  filtered.push({ scenario: 'cull-fast', featureNotOnBuild: true });
  const outcome = evaluate(filtered, decodeSwitch);
  assert.equal(outcome.failed, false);
  assert.equal(find(outcome, 'cullFastPickedMin').status, 'SKIP');
  assert.equal(find(outcome, 'cullFastPickedMin').measured, 'feature not on build');
});
