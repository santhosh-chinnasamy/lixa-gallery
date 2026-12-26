#!/usr/bin/env node
/**
 * Check a branch run against e2e/budgets.json.
 *
 *   node e2e/lib/check_budgets.mjs <branchOutDir> [--budgets <path>] [--strict-cold] [--skip-missing]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BUDGETS = fileURLToPath(new URL('../budgets.json', import.meta.url));

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function fmt(value) {
  if (typeof value !== 'number') return String(value);
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Pure budget evaluation.
 *
 * @param {object} input
 * @param {object[]} input.results parsed results.jsonl rows
 * @param {object[]} [input.decodeSwitch] parsed decode-switch.jsonl rows
 * @param {object} input.budgets parsed budgets.json
 * @param {boolean} [input.skipMissing] turn missing metrics into SKIP
 * @param {boolean} [input.strictCold] fail when cache drops did not run
 * @returns {{ checks: object[], failed: boolean, skipped: boolean }}
 */
export function evaluateBudgets({
  results = [],
  decodeSwitch = [],
  budgets,
  skipMissing = false,
  strictCold = false,
}) {
  const checks = [];

  const add = (name, status, measured, limit, relation) => {
    checks.push({ name, status, measured, limit, relation });
  };

  const missing = (name, limit, relation) => {
    add(name, skipMissing ? 'SKIP' : 'FAIL', 'missing', limit, relation);
  };

  const maxCheck = (name, values, limit) => {
    if (!values.length) return missing(name, limit, 'max');
    const measured = Math.max(...values);
    add(name, measured <= limit ? 'PASS' : 'FAIL', measured, limit, 'max');
  };

  const minCheck = (name, values, limit) => {
    if (!values.length) return missing(name, limit, 'min');
    const measured = Math.min(...values);
    add(name, measured >= limit ? 'PASS' : 'FAIL', measured, limit, 'min');
  };

  const medianCheck = (name, values, limit) => {
    if (!values.length) return missing(name, limit, 'max');
    const measured = median(values);
    add(name, measured <= limit ? 'PASS' : 'FAIL', measured, limit, 'median');
  };

  const firstLoad = results.filter((row) => row && row.scenario === 'first-load');
  const coldA = firstLoad.filter(
    (row) => row.folder === 'A' && row.temperature === 'cold',
  );

  medianCheck(
    'coldVisibleAMsMax',
    coldA.map((row) => row.visibleMs).filter(numeric),
    budgets.coldVisibleAMsMax,
  );

  medianCheck(
    'decodeSwitchBackVisibleMsMax',
    decodeSwitch.map((row) => row && row.backVisibleMs).filter(numeric),
    budgets.decodeSwitchBackVisibleMsMax,
  );

  maxCheck(
    'scrollFlickFrameMaxMs',
    results
      .filter((row) => row && row.scenario === 'scroll')
      .map((row) => row.flickFrame?.max)
      .filter(numeric),
    budgets.scrollFlickFrameMaxMs,
  );

  medianCheck(
    'viewerArrowMsMax',
    results
      .filter((row) => row && row.scenario === 'viewer')
      .map((row) => row.arrowMs)
      .filter(numeric),
    budgets.viewerArrowMsMax,
  );

  const cullRows = results.filter((row) => row && row.scenario === 'cull-fast');
  const cullSkipped =
    cullRows.length > 0 && cullRows.every((row) => Boolean(row.featureNotOnBuild));
  if (cullSkipped) {
    add('cullFastPickedMin', 'SKIP', 'feature not on build', budgets.cullFastPickedMin, 'min');
  } else {
    minCheck(
      'cullFastPickedMin',
      cullRows
        .filter((row) => !row.featureNotOnBuild)
        .map((row) => row.picked)
        .filter(numeric),
      budgets.cullFastPickedMin,
    );
  }

  maxCheck(
    'maxFailedJpegCells',
    firstLoad
      .filter((row) => row.folder === 'A' || row.folder === 'D')
      .map((row) => row.failed)
      .filter(numeric),
    budgets.maxFailedJpegCells,
  );

  maxCheck(
    'maxDecodeSwitchSweptFailed',
    decodeSwitch.map((row) => row && row.sweptFailed).filter(numeric),
    budgets.maxDecodeSwitchSweptFailed,
  );

  const undropped =
    coldA.filter((row) => row.droppedCaches === false).length +
    decodeSwitch.filter((row) => row && row.dropped === false).length;
  if (strictCold) {
    add(
      'coldCacheDropped',
      undropped ? 'FAIL' : 'PASS',
      undropped ? `${undropped} not dropped` : 'all dropped',
      'all dropped',
      'strict',
    );
  } else if (undropped) {
    add(
      'coldCacheDropped',
      'WARN',
      `${undropped} not dropped`,
      'all dropped',
      'warn',
    );
  }

  return {
    checks,
    failed: checks.some((check) => check.status === 'FAIL'),
    skipped: checks.some((check) => check.status === 'SKIP'),
  };
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return null;
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function formatTable(checks) {
  const headers = ['Status', 'Budget', 'Measured', 'Limit'];
  const rows = checks.map((check) => {
    const op = check.relation === 'min' ? '>=' : check.relation === 'median' ? 'median <=' : '<=';
    const limit =
      check.relation === 'strict' || check.relation === 'warn'
        ? check.limit
        : `${op} ${check.limit}`;
    return [check.status, check.name, fmt(check.measured), limit];
  });
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => row[index].length)),
  );
  const line = (cells) =>
    cells.map((cell, index) => cell.padEnd(widths[index])).join('  ').trimEnd();
  return [line(headers), ...rows.map(line)].join('\n');
}

function parseArgs(argv) {
  const args = { dir: null, budgets: null, strictCold: false, skipMissing: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--budgets') {
      args.budgets = argv[++i];
      if (!args.budgets) throw new Error('--budgets requires a path');
    } else if (arg === '--strict-cold') {
      args.strictCold = true;
    } else if (arg === '--skip-missing') {
      args.skipMissing = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option: ${arg}`);
    } else if (!args.dir) {
      args.dir = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  if (!args.dir) {
    throw new Error(
      'usage: check_budgets.mjs <branchOutDir> [--budgets <path>] [--strict-cold] [--skip-missing]',
    );
  }
  return args;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const resultsFile = path.join(args.dir, 'results.jsonl');
  if (!fs.existsSync(resultsFile)) {
    console.error(`missing results file: ${resultsFile}`);
    return 1;
  }
  const budgetsFile = args.budgets || DEFAULT_BUDGETS;
  let budgets;
  try {
    budgets = JSON.parse(fs.readFileSync(budgetsFile, 'utf8'));
  } catch (error) {
    console.error(`cannot read budgets ${budgetsFile}: ${error.message}`);
    return 1;
  }
  let results;
  let decodeSwitch;
  try {
    results = readJsonl(resultsFile) || [];
    decodeSwitch = readJsonl(path.join(args.dir, 'decode-switch.jsonl')) || [];
  } catch (error) {
    console.error(`cannot parse results: ${error.message}`);
    return 1;
  }
  const outcome = evaluateBudgets({
    results,
    decodeSwitch,
    budgets,
    skipMissing: args.skipMissing,
    strictCold: args.strictCold,
  });
  if (budgets.note) console.log(`note: ${budgets.note}`);
  console.log(formatTable(outcome.checks));
  console.log(outcome.failed ? 'budgets: FAIL' : 'budgets: PASS');
  return outcome.failed ? 1 : 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
