/**
 * Deterministic E2E review for Zero-ML Grouping + Option 3 Compare /
 * Burst Duel / 4-Up against a real release binary under Xvfb +
 * tauri-driver.
 *
 * Reuses the harness in ./lib.mjs (same driver, isolated XDG profile,
 * and screenshot helpers as smoke.mjs). The app runs with isolated
 * XDG_* dirs under $LIXA_OUT/xdg, so the run is read-only with respect
 * to user photos: this scenario never presses P/X/Shift+P, and any
 * marks the app may write stay in the isolated SQLite DB there.
 *
 *   LIXA_BIN=... LIXA_LAUNCHER=... LIXA_FOLDER=... LIXA_OUT=... \
 *   LIXA_E2E_ENV=... node scenarios/grouping-review.mjs
 *
 * Screenshots 01-11 and grouping-report.json land in $LIXA_OUT.
 * Exits non-zero when a hard assertion fails: missing Group: trigger
 * or popover, a mode that fails to switch, the Compare dialog failing
 * to open/close, any object-fit: cover image inside the dialog, or
 * horizontal dialog overflow over 2px.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  By,
  Key,
  connect,
  installObservers,
  openFolder,
  pressKeys,
  procName,
  setScenario,
  shot,
  sleep,
  snapshot,
  waitForGrid,
  writeEnv,
  xpathLiteral,
} from './lib.mjs';

const BIN = process.env.LIXA_BIN;
const LAUNCHER = process.env.LIXA_LAUNCHER;
const FOLDER = process.env.LIXA_FOLDER;
const OUT = process.env.LIXA_OUT;
const ENV_FILE =
  process.env.LIXA_E2E_ENV ||
  (OUT ? path.join(OUT, 'grouping-review.env') : null);
const SCENARIO_FILE = process.env.LIXA_SCENARIO_FILE || null;
const LOG_FILE = OUT ? path.join(OUT, 'grouping-review.log') : null;
const REPORT_FILE = OUT ? path.join(OUT, 'grouping-report.json') : null;

const checks = {};
const measurements = {};
const badgeCounts = {
  off: null,
  bursts: null,
  duplicates: null,
  afterBurstExpand: null,
};
const objectFitViolations = [];
const overflowViolations = [];
const screenshots = [];
const stepErrors = [];

let driver = null;
let fatalError = null;
let consoleErrors = [];
let browserLogs = null;
let browserLogsError = null;
let appLogInfo = null;

const TRIGGER_INFO_JS = `return (() => {
  const btn = document.querySelector('button[aria-label="Grouping"]');
  if (!btn) {
    return { found: false, text: null, expanded: null, rect: null, visible: false };
  }
  const r = btn.getBoundingClientRect();
  const style = getComputedStyle(btn);
  return {
    found: true,
    text: (btn.innerText || btn.textContent || '').trim().replace(/\\s+/g, ' '),
    expanded: btn.getAttribute('aria-expanded'),
    visible:
      r.width > 0 &&
      r.height > 0 &&
      style.display !== 'none' &&
      style.visibility !== 'hidden',
    rect: {
      x: Math.round(r.x),
      y: Math.round(r.y),
      width: Math.round(r.width),
      height: Math.round(r.height),
      top: Math.round(r.top),
      left: Math.round(r.left),
      right: Math.round(r.right),
      bottom: Math.round(r.bottom),
    },
  };
})()`;

const POPOVER_STATE_JS = `return (() => {
  const trigger = document.querySelector('button[aria-label="Grouping"]');
  const region = document.querySelector(
    'div[role="region"][aria-label="Grouping"]',
  );
  const group = document.querySelector('[role="group"][aria-label="Grouping"]');
  return {
    open: Boolean(region),
    groupPresent: Boolean(group),
    expanded: trigger ? trigger.getAttribute('aria-expanded') : null,
    triggerText: trigger
      ? (trigger.innerText || trigger.textContent || '').trim().replace(/\\s+/g, ' ')
      : null,
    text: region ? (region.innerText || '').slice(0, 1000) : null,
  };
})()`;

const BADGE_STATS_JS = `return (() => {
  let expandStack = 0;
  let exposureBrackets = 0;
  let duplicateStack = 0;
  let expandedStacks = 0;
  const samples = [];
  for (const el of document.querySelectorAll('button')) {
    const title = el.getAttribute('title') || '';
    const aria = el.getAttribute('aria-label') || '';
    const hay = title + ' ' + aria;
    let kind = null;
    if (hay.includes('Exposure brackets')) {
      exposureBrackets += 1;
      kind = 'exposureBrackets';
    } else if (hay.includes('Duplicate stack')) {
      duplicateStack += 1;
      kind = 'duplicateStack';
    } else if (hay.includes('Expand stack')) {
      expandStack += 1;
      kind = 'expandStack';
    } else if (hay.includes('Collapse stack')) {
      expandedStacks += 1;
      kind = 'expandedStacks';
    }
    if (kind && samples.length < 8) {
      samples.push({
        kind,
        title: title.slice(0, 160),
        ariaLabel: aria.slice(0, 160),
        text: (el.innerText || '').trim().slice(0, 80),
      });
    }
  }
  const collapsed = expandStack + exposureBrackets + duplicateStack;
  return {
    expandStack,
    exposureBrackets,
    duplicateStack,
    expandedStacks,
    collapsedStackBadges: collapsed,
    totalBadges: collapsed + expandedStacks,
    samples,
  };
})()`;

const FIRST_BADGE_INFO_JS = `return (() => {
  const badge = [...document.querySelectorAll('button')].find((el) => {
    const hay =
      (el.getAttribute('title') || '') +
      ' ' +
      (el.getAttribute('aria-label') || '');
    return (
      hay.includes('Expand stack') ||
      hay.includes('Exposure brackets') ||
      hay.includes('Duplicate stack')
    );
  });
  if (!badge) return { found: false };
  const cell = badge.closest('[role="gridcell"]');
  return {
    found: true,
    title: (badge.getAttribute('title') || '').slice(0, 160),
    ariaLabel: (badge.getAttribute('aria-label') || '').slice(0, 160),
    text: (badge.innerText || '').trim().slice(0, 80),
    galleryIndex: cell ? cell.getAttribute('data-gallery-index') : null,
    cellLabel: cell ? cell.getAttribute('aria-label') : null,
  };
})()`;

const FIRST_BADGE_CLICK_JS = `return (() => {
  const badge = [...document.querySelectorAll('button')].find((el) => {
    const hay =
      (el.getAttribute('title') || '') +
      ' ' +
      (el.getAttribute('aria-label') || '');
    return (
      hay.includes('Expand stack') ||
      hay.includes('Exposure brackets') ||
      hay.includes('Duplicate stack')
    );
  });
  if (!badge) return false;
  badge.click();
  return true;
})()`;

const DIALOG_STATE_JS = `return (() => {
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
  if (!dialog) {
    return {
      present: false,
      modeLabel: null,
      imgCount: 0,
      decodedImgCount: 0,
      objectFitCoverCount: 0,
      objectFitViolations: [],
      scrollWidth: null,
      clientWidth: null,
      overflowPx: null,
      filmstrip: { classPresent: false, computedOverflowX: null },
      text: null,
    };
  }
  const imgs = [...dialog.querySelectorAll('img')];
  const violations = [];
  let decoded = 0;
  for (const img of imgs) {
    if (img.complete && img.naturalWidth > 0) decoded += 1;
    if (getComputedStyle(img).objectFit === 'cover') {
      const r = img.getBoundingClientRect();
      violations.push({
        alt: (img.getAttribute('alt') || '').slice(0, 120),
        src: (img.getAttribute('src') || '').slice(0, 200),
        objectFit: 'cover',
        width: Math.round(r.width),
        height: Math.round(r.height),
      });
    }
  }
  let filmstripEl = null;
  for (const el of dialog.querySelectorAll('div')) {
    if (typeof el.className === 'string' && el.className.includes('overflow-x-auto')) {
      filmstripEl = el;
      break;
    }
  }
  return {
    present: true,
    modeLabel: dialog.getAttribute('aria-label'),
    imgCount: imgs.length,
    decodedImgCount: decoded,
    objectFitCoverCount: violations.length,
    objectFitViolations: violations,
    scrollWidth: dialog.scrollWidth,
    clientWidth: dialog.clientWidth,
    overflowPx: dialog.scrollWidth - dialog.clientWidth,
    filmstrip: filmstripEl
      ? {
          classPresent: true,
          computedOverflowX: getComputedStyle(filmstripEl).overflowX,
          scrollWidth: filmstripEl.scrollWidth,
          clientWidth: filmstripEl.clientWidth,
        }
      : { classPresent: false, computedOverflowX: null },
    text: (dialog.innerText || '').slice(0, 600),
  };
})()`;

const VIEWER_STACK_JS = `return (() => {
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
  if (!dialog) return { present: false, pillText: null };
  const btn = dialog.querySelector('button[aria-haspopup="menu"]');
  let pillText = btn
    ? (btn.innerText || btn.textContent || '').trim().replace(/\\s+/g, ' ')
    : null;
  if (!pillText) {
    const match = (dialog.innerText || '').match(
      /(Burst\\s*\\d+\\s*\\/\\s*\\d+|Duplicate\\s*\\d+\\s*\\/\\s*\\d+|±EV\\s*\\d+)/,
    );
    pillText = match ? match[1] : null;
  }
  return { present: true, pillText: pillText || null, modeLabel: dialog.getAttribute('aria-label') };
})()`;

const FOCUS_FIRST_CELL_JS = `return (() => {
  const cells = [...document.querySelectorAll('[role="gridcell"]')];
  if (!cells.length) {
    return { focused: false, cellCount: 0, label: null, activeLabel: null };
  }
  const cell = cells[0];
  cell.focus();
  const active = document.querySelector('[role="gridcell"][aria-selected="true"]');
  return {
    focused: document.activeElement === cell,
    cellCount: cells.length,
    label: cell.getAttribute('aria-label'),
    galleryIndex: cell.getAttribute('data-gallery-index'),
    activeLabel: active ? active.getAttribute('aria-label') : null,
    activeGalleryIndex: active ? active.getAttribute('data-gallery-index') : null,
  };
})()`;

const CONSOLE_INSTALL_JS = `return (() => {
  if (window.__groupingE2E) return window.__groupingE2E.errors.length;
  const errors = [];
  window.__groupingE2E = { errors };
  const fmt = (value) => {
    try {
      if (typeof value === 'string') return value;
      if (value && value.stack) return String(value.stack);
      return String(value);
    } catch {
      return '[unprintable]';
    }
  };
  const push = (...args) => {
    try {
      errors.push(args.map(fmt).join(' ').slice(0, 500));
      if (errors.length > 200) errors.splice(0, errors.length - 200);
    } catch {
      // Collector must never break the app.
    }
  };
  const original = console.error.bind(console);
  console.error = (...args) => {
    push(...args);
    original(...args);
  };
  window.addEventListener('error', (event) => {
    push(event.message || String(event.error || 'window error'));
  });
  window.addEventListener('unhandledrejection', (event) => {
    push(event.reason);
  });
  return errors.length;
})()`;

const CONSOLE_FETCH_JS =
  'return (window.__groupingE2E && window.__groupingE2E.errors) || []';

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function recordError(step, error) {
  const message = errorMessage(error);
  stepErrors.push({ step, message, timestamp: new Date().toISOString() });
  console.warn(`WARN ${step}: ${message}`);
}

function recordCheck(name, details = {}) {
  const pass = details.pass === true;
  const { pass: _pass, ...rest } = details;
  checks[name] = {
    name,
    status: pass ? 'pass' : 'fail',
    pass,
    hard: details.hard === true,
    ...rest,
  };
  console.log(
    `CHECK ${name} ${pass ? 'pass' : 'fail'}` +
      `${details.hard ? ' (hard)' : ''} ${JSON.stringify(rest).slice(0, 400)}`,
  );
  return checks[name];
}

function computeHardFailures() {
  return Object.values(checks)
    .filter((check) => check.hard && !check.pass)
    .map((check) => check.name);
}

async function pollUntil(fn, timeoutMs, intervalMs = 200) {
  const start = Date.now();
  let value = null;
  while (Date.now() - start < timeoutMs) {
    try {
      value = await fn();
      if (value) break;
    } catch {
      value = null;
    }
    await sleep(intervalMs);
  }
  return { value, waitedMs: Date.now() - start };
}

async function waitForDisplayed(driver, locator, timeoutMs = 10000) {
  const { value } = await pollUntil(
    async () => {
      const found = await driver.findElements(locator).catch(() => []);
      for (const el of found) {
        try {
          if (await el.isDisplayed()) return el;
        } catch {
          // Stale element; keep polling.
        }
      }
      return null;
    },
    timeoutMs,
    200,
  );
  return value;
}

async function capture(driver, name) {
  if (!OUT) return null;
  const file = path.join(OUT, `${name}.png`);
  try {
    await shot(driver, file);
    screenshots.push({ name, file: path.basename(file), ok: true });
    console.log(`SHOT ${name} ${path.basename(file)}`);
    return file;
  } catch (error) {
    screenshots.push({
      name,
      file: path.basename(file),
      ok: false,
      error: errorMessage(error),
    });
    recordError(`capture:${name}`, error);
    return null;
  }
}

async function installConsoleCollector(driver) {
  try {
    return await driver.executeScript(CONSOLE_INSTALL_JS);
  } catch {
    return null;
  }
}

async function triggerInfo(driver) {
  return driver.executeScript(TRIGGER_INFO_JS);
}

async function popoverState(driver) {
  return driver.executeScript(POPOVER_STATE_JS);
}

async function badgeStats(driver) {
  return driver.executeScript(BADGE_STATS_JS);
}

async function dialogState(driver) {
  return driver.executeScript(DIALOG_STATE_JS);
}

function textLineMatching(text, regex) {
  if (!text) return null;
  const line = text
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .find((entry) => regex.test(entry));
  return line || null;
}

async function openGroupPopover(driver) {
  const existing = await popoverState(driver).catch(() => null);
  if (existing && existing.open) {
    return { opened: true, method: 'already-open', state: existing };
  }
  const trigger = await waitForDisplayed(
    driver,
    By.css('button[aria-label="Grouping"]'),
    10000,
  );
  if (!trigger) return { opened: false, method: 'not-found', state: existing };
  const waitOpen = () =>
    pollUntil(
      async () => {
        const state = await popoverState(driver);
        return state.open && state.expanded === 'true' ? state : null;
      },
      5000,
      200,
    );
  let method = 'native-click';
  try {
    await trigger.click();
  } catch {
    method = 'js-click';
    await driver.executeScript('arguments[0].click();', trigger);
  }
  let waited = await waitOpen();
  if (!waited.value) {
    method = 'js-click-fallback';
    const fresh = await driver
      .findElements(By.css('button[aria-label="Grouping"]'))
      .catch(() => []);
    if (fresh.length)
      await driver.executeScript('arguments[0].click();', fresh[0]);
    waited = await waitOpen();
  }
  return {
    opened: Boolean(waited.value),
    method,
    state: waited.value || (await popoverState(driver).catch(() => null)),
  };
}

async function closeGroupPopover(driver) {
  const waitClosed = () =>
    pollUntil(
      async () => {
        const state = await popoverState(driver);
        return !state.open ? state : null;
      },
      4000,
      200,
    );
  const existing = await popoverState(driver).catch(() => null);
  if (!existing || !existing.open) {
    return { closed: true, method: 'already-closed' };
  }
  await pressKeys(driver, Key.ESCAPE, 1);
  await sleep(250);
  let waited = await waitClosed();
  if (waited.value) return { closed: true, method: 'escape' };
  await driver.executeScript(
    `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));`,
  );
  waited = await waitClosed();
  if (waited.value) return { closed: true, method: 'escape-dispatch' };
  const trigger = await waitForDisplayed(
    driver,
    By.css('button[aria-label="Grouping"]'),
    3000,
  );
  if (trigger) {
    try {
      await trigger.click();
    } catch {
      await driver.executeScript('arguments[0].click();', trigger);
    }
  }
  waited = await waitClosed();
  return {
    closed: Boolean(waited.value),
    method: waited.value ? 'trigger-toggle' : 'failed',
  };
}

async function clickGroupingOption(driver, label) {
  const locator = By.xpath(
    `//*[@role='group' and @aria-label='Grouping']//button[normalize-space(.)=${xpathLiteral(label)}]`,
  );
  const isPressed = async () => {
    const found = await driver.findElements(locator).catch(() => []);
    for (const el of found) {
      try {
        if ((await el.getAttribute('aria-pressed')) === 'true') return true;
      } catch {
        // Stale element; keep polling.
      }
    }
    return false;
  };
  const button = await waitForDisplayed(driver, locator, 10000);
  if (!button) return { clicked: false, method: 'not-found', pressed: false };
  let method = 'native-click';
  try {
    await button.click();
  } catch {
    method = 'js-click';
    await driver.executeScript('arguments[0].click();', button);
  }
  let waited = await pollUntil(isPressed, 3000, 150);
  if (!waited.value) {
    method = 'js-click-fallback';
    const fresh = await driver.findElements(locator).catch(() => []);
    if (fresh.length)
      await driver.executeScript('arguments[0].click();', fresh[0]);
    waited = await pollUntil(isPressed, 3000, 150);
  }
  await sleep(400);
  return {
    clicked: true,
    method,
    pressed: waited.value ? true : await isPressed().catch(() => false),
  };
}

async function focusFirstGridCell(driver) {
  try {
    await pressKeys(driver, Key.HOME, 1);
  } catch {
    // JS focus below is the fallback.
  }
  await sleep(300);
  const info = await driver
    .executeScript(FOCUS_FIRST_CELL_JS)
    .catch(() => null);
  await sleep(150);
  return info;
}

async function waitForDialog(
  driver,
  { modeLabel = null, timeoutMs = 8000 } = {},
) {
  const start = Date.now();
  let lastState = null;
  let matched = null;
  while (Date.now() - start < timeoutMs) {
    try {
      lastState = await dialogState(driver);
      if (
        lastState.present &&
        (!modeLabel || lastState.modeLabel === modeLabel)
      ) {
        matched = lastState;
        break;
      }
    } catch {
      lastState = null;
    }
    await sleep(200);
  }
  return {
    state: matched,
    lastState: matched || lastState,
    waitedMs: Date.now() - start,
  };
}

async function waitForNoDialog(driver, timeoutMs = 5000) {
  const { value } = await pollUntil(
    async () => {
      const state = await dialogState(driver);
      return !state.present ? state : null;
    },
    timeoutMs,
    200,
  );
  return value;
}

async function exerciseCompareMode(
  driver,
  { mode, key, expectedLabel, openFromGrid },
) {
  const started = Date.now();
  const result = {
    mode,
    key,
    expectedLabel,
    opened: false,
    dialogPresent: false,
    modeLabel: null,
    imgCount: 0,
    decodedImgCount: 0,
    objectFitCoverCount: null,
    objectFitViolations: [],
    overflowPx: null,
    scrollWidth: null,
    clientWidth: null,
    filmstrip: { classPresent: false, computedOverflowX: null },
    attempts: 0,
    waitedMs: 0,
    decodedWaitedMs: null,
    focus: null,
    error: null,
  };
  let lastState = null;
  try {
    if (openFromGrid) result.focus = await focusFirstGridCell(driver);
    const maxAttempts = openFromGrid ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      result.attempts = attempt;
      await pressKeys(driver, key, 1);
      const waited = await waitForDialog(driver, {
        modeLabel: expectedLabel,
        timeoutMs: 8000,
      });
      lastState = waited.lastState;
      if (waited.state) break;
      if (openFromGrid && attempt === 1 && !(lastState && lastState.present)) {
        result.focus = await focusFirstGridCell(driver);
        continue;
      }
      break;
    }
    if (lastState && lastState.present) {
      const decoded = await pollUntil(
        async () => {
          const state = await dialogState(driver);
          return state.present && state.decodedImgCount > 0 ? state : null;
        },
        8000,
        250,
      );
      result.decodedWaitedMs = decoded.waitedMs;
      await sleep(400);
      lastState = await dialogState(driver).catch(() => lastState);
    }
  } catch (error) {
    result.error = errorMessage(error);
    recordError(`compare-mode:${mode}`, error);
  }
  result.waitedMs = Date.now() - started;
  if (lastState && lastState.present) {
    result.dialogPresent = true;
    result.modeLabel = lastState.modeLabel ?? null;
    result.opened = result.modeLabel === expectedLabel;
    result.imgCount = lastState.imgCount ?? 0;
    result.decodedImgCount = lastState.decodedImgCount ?? 0;
    result.objectFitCoverCount = lastState.objectFitCoverCount ?? null;
    result.objectFitViolations = lastState.objectFitViolations || [];
    result.overflowPx = lastState.overflowPx ?? null;
    result.scrollWidth = lastState.scrollWidth ?? null;
    result.clientWidth = lastState.clientWidth ?? null;
    result.filmstrip = lastState.filmstrip || {
      classPresent: false,
      computedOverflowX: null,
    };
    result.text = lastState.text ?? null;
  }
  return result;
}

function collectDialogViolations(modeResult) {
  if (!modeResult.dialogPresent) return;
  for (const violation of modeResult.objectFitViolations || []) {
    objectFitViolations.push({ mode: modeResult.mode, ...violation });
  }
  if (modeResult.overflowPx != null && modeResult.overflowPx > 2) {
    overflowViolations.push({
      mode: modeResult.mode,
      overflowPx: modeResult.overflowPx,
      scrollWidth: modeResult.scrollWidth,
      clientWidth: modeResult.clientWidth,
    });
  }
}

function readAppLogTail(file, tailCount = 200) {
  if (!file || !fs.existsSync(file)) {
    return {
      file: file || null,
      exists: false,
      totalLines: 0,
      tailLines: 0,
      errors: [],
    };
  }
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return {
      file,
      exists: true,
      totalLines: 0,
      tailLines: 0,
      errors: [],
      readError: errorMessage(error),
    };
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const tail = lines.slice(-tailCount);
  const errors = tail
    .filter((line) => /error|panic|fatal|exception/i.test(line))
    .map((line) => line.trim().slice(0, 500))
    .slice(-50);
  return {
    file,
    exists: true,
    totalLines: lines.length,
    tailLines: tail.length,
    errors,
  };
}

function buildReport() {
  const hardFailures = computeHardFailures();
  return {
    generatedAt: new Date().toISOString(),
    pass: !fatalError && hardFailures.length === 0,
    hardFailures,
    fatalError: fatalError ? fatalError.message : null,
    fatalStack: fatalError
      ? String(fatalError.stack || '').slice(0, 2000)
      : null,
    folder: FOLDER || null,
    bin: BIN || null,
    checks,
    measurements,
    badgeCounts,
    objectFitViolations,
    overflowViolations,
    appErrors: appLogInfo ? appLogInfo.errors : [],
    appLog: appLogInfo
      ? {
          file: appLogInfo.file,
          exists: appLogInfo.exists,
          totalLines: appLogInfo.totalLines,
          tailLines: appLogInfo.tailLines,
        }
      : null,
    consoleErrors,
    browserLogs,
    browserLogsError,
    stepErrors,
    screenshots,
  };
}

function writeReport() {
  if (!REPORT_FILE) return null;
  fs.mkdirSync(OUT, { recursive: true });
  const report = buildReport();
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + '\n');
  return REPORT_FILE;
}

try {
  const missing = [
    ['LIXA_BIN', BIN],
    ['LIXA_LAUNCHER', LAUNCHER],
    ['LIXA_FOLDER', FOLDER],
    ['LIXA_OUT', OUT],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(`missing required env vars: ${missing.join(', ')}`);
  }
  fs.mkdirSync(OUT, { recursive: true });
  if (SCENARIO_FILE) {
    setScenario(SCENARIO_FILE, 'grouping-review');
  }
  writeEnv(ENV_FILE, {
    LIXA_REAL_BIN: BIN,
    LIXA_APP_LOG: LOG_FILE,
    XDG_DATA_HOME: path.join(OUT, 'xdg', 'data'),
    XDG_CONFIG_HOME: path.join(OUT, 'xdg', 'config'),
    XDG_CACHE_HOME: path.join(OUT, 'xdg', 'cache'),
    XDG_STATE_HOME: path.join(OUT, 'xdg', 'state'),
  });
  driver = await connect(LAUNCHER);
  await sleep(1500);
  await installObservers(driver);
  await installConsoleCollector(driver);
  const before = await snapshot(driver).catch(() => null);
  console.log(
    'BEFORE',
    JSON.stringify({
      ready: before ? before.ready : null,
      href: before ? before.href : null,
      photoCount: before ? before.photoCount : null,
    }),
  );
  const opened = await openFolder(driver, FOLDER);
  const timing = await waitForGrid(driver, 60000);
  measurements.open = {
    how: opened.how,
    interactMs: opened.interactMs,
    gridMs: timing.gridMs,
    firstThumbMs: timing.firstThumbMs,
    visibleMs: timing.visibleMs,
    snap: timing.snap,
  };
  console.log('OPEN', JSON.stringify(measurements.open));

  // Wait until at least the first 12 thumbnails have settled, or 15s.
  const settleStart = Date.now();
  let settleSnap = timing.snap;
  let settled = false;
  while (Date.now() - settleStart < 15000) {
    settleSnap = await snapshot(driver).catch(() => settleSnap);
    const cells = settleSnap ? settleSnap.cells || 0 : 0;
    const loaded = settleSnap ? settleSnap.loaded || 0 : 0;
    if (loaded >= Math.min(cells, 12)) {
      settled = true;
      break;
    }
    await sleep(250);
  }
  measurements.thumbnailSettle = {
    settled,
    waitedMs: Date.now() - settleStart,
    target: Math.min(settleSnap ? settleSnap.cells || 0 : 0, 12),
    snap: settleSnap,
  };
  recordCheck('gridThumbnailsSettled', {
    pass: settled,
    hard: false,
    waitedMs: measurements.thumbnailSettle.waitedMs,
    target: measurements.thumbnailSettle.target,
    loaded: settleSnap ? settleSnap.loaded : null,
    cells: settleSnap ? settleSnap.cells : null,
  });
  // openFolder may have refreshed the page (seeded recents); reinstall
  // the collector without losing errors collected so far if present.
  await installConsoleCollector(driver);

  // 01: grid with grouping off; confirm the Group: Off trigger.
  let triggerOff = null;
  try {
    const trigger = await waitForDisplayed(
      driver,
      By.css('button[aria-label="Grouping"]'),
      10000,
    );
    triggerOff = trigger
      ? await triggerInfo(driver)
      : { found: false, text: null, rect: null, visible: false };
  } catch (error) {
    recordError('group-trigger-off', error);
    triggerOff = { found: false, text: null, rect: null, visible: false };
  }
  measurements.groupTriggerOff = triggerOff;
  recordCheck('groupTriggerVisible', {
    pass: Boolean(
      triggerOff &&
        triggerOff.found &&
        triggerOff.visible &&
        /Group:\s*Off/.test(triggerOff.text || ''),
    ),
    hard: true,
    text: triggerOff ? triggerOff.text : null,
    rect: triggerOff ? triggerOff.rect : null,
    visible: triggerOff ? triggerOff.visible : false,
  });
  badgeCounts.off = await badgeStats(driver).catch((error) => {
    recordError('badge-stats-off', error);
    return null;
  });
  await capture(driver, '01-grid-off');

  // 02: open the grouping popover from Group: Off.
  let popoverOffResult = null;
  try {
    popoverOffResult = await openGroupPopover(driver);
  } catch (error) {
    recordError('group-popover-off', error);
  }
  measurements.groupPopoverOff = popoverOffResult;
  recordCheck('groupPopoverOpens', {
    pass: Boolean(popoverOffResult && popoverOffResult.opened),
    hard: true,
    method: popoverOffResult ? popoverOffResult.method : null,
  });
  await capture(driver, '02-group-popover-off');

  // 03/04: switch to Bursts, capture stats, Escape, capture grid.
  let burstsClick = null;
  let burstStatsText = null;
  try {
    burstsClick = await clickGroupingOption(driver, 'Bursts');
    await sleep(500);
    const popover = await popoverState(driver).catch(() => null);
    burstStatsText = textLineMatching(
      popover ? popover.text : null,
      /burst stacks?/i,
    );
    measurements.popoverBurstsText = popover ? popover.text : null;
  } catch (error) {
    recordError('grouping-bursts', error);
  }
  measurements.burstsClick = burstsClick;
  measurements.burstStatsText = burstStatsText;
  recordCheck('burstsModeSwitch', {
    pass: Boolean(burstsClick && burstsClick.pressed),
    hard: true,
    method: burstsClick ? burstsClick.method : null,
    burstStatsText,
  });
  await capture(driver, '03-group-popover-bursts');
  const closeAfterBursts = await closeGroupPopover(driver).catch((error) => {
    recordError('group-popover-close-bursts', error);
    return { closed: false, method: 'error' };
  });
  measurements.groupPopoverCloseAfterBursts = closeAfterBursts;
  recordCheck('groupPopoverClosesAfterBursts', {
    pass: closeAfterBursts.closed,
    hard: false,
    method: closeAfterBursts.method,
  });
  measurements.groupTriggerBursts = await triggerInfo(driver).catch(() => null);
  badgeCounts.bursts = await badgeStats(driver).catch((error) => {
    recordError('badge-stats-bursts', error);
    return null;
  });
  measurements.burstBadgeCounts = badgeCounts.bursts;
  await capture(driver, '04-grid-bursts');

  // 05/06: switch to Duplicates, wait for hashing, Escape, capture grid.
  let duplicatesOpen = null;
  let duplicatesClick = null;
  let analyzingSeen = false;
  let analyzingFinished = false;
  let duplicateStatusText = null;
  let duplicateWaitedMs = 0;
  try {
    duplicatesOpen = await openGroupPopover(driver);
    duplicatesClick = await clickGroupingOption(driver, 'Duplicates');
    const hashStart = Date.now();
    while (Date.now() - hashStart < 20000) {
      const popover = await popoverState(driver).catch(() => null);
      const text = popover ? popover.text : null;
      if (text) {
        duplicateStatusText =
          textLineMatching(text, /Analyzing thumbnails|duplicate stacks?/i) ||
          duplicateStatusText;
        if (/Analyzing thumbnails/.test(text)) {
          analyzingSeen = true;
        } else if (/duplicate stacks?/.test(text)) {
          analyzingFinished = true;
          break;
        }
      }
      await sleep(300);
    }
    duplicateWaitedMs = Date.now() - hashStart;
    if (
      !analyzingFinished &&
      duplicateStatusText &&
      /duplicate stacks?/.test(duplicateStatusText)
    ) {
      analyzingFinished = true;
    }
    const popover = await popoverState(driver).catch(() => null);
    measurements.popoverDuplicatesText = popover ? popover.text : null;
    if (popover && popover.text) {
      duplicateStatusText =
        textLineMatching(
          popover.text,
          /Analyzing thumbnails|duplicate stacks?/i,
        ) || duplicateStatusText;
    }
  } catch (error) {
    recordError('grouping-duplicates', error);
  }
  measurements.duplicatesPopoverOpen = duplicatesOpen;
  measurements.duplicatesClick = duplicatesClick;
  measurements.duplicateStatusText = duplicateStatusText;
  measurements.duplicateAnalyzing = {
    seen: analyzingSeen,
    finished: analyzingFinished,
    waitedMs: duplicateWaitedMs,
  };
  recordCheck('duplicatesModeSwitch', {
    pass: Boolean(duplicatesClick && duplicatesClick.pressed),
    hard: true,
    method: duplicatesClick ? duplicatesClick.method : null,
    duplicateStatusText,
  });
  recordCheck('duplicateAnalyzingFinished', {
    pass: analyzingFinished,
    hard: false,
    seen: analyzingSeen,
    waitedMs: duplicateWaitedMs,
    statusText: duplicateStatusText,
  });
  await capture(driver, '05-group-popover-duplicates');
  const closeAfterDuplicates = await closeGroupPopover(driver).catch(
    (error) => {
      recordError('group-popover-close-duplicates', error);
      return { closed: false, method: 'error' };
    },
  );
  measurements.groupPopoverCloseAfterDuplicates = closeAfterDuplicates;
  recordCheck('groupPopoverClosesAfterDuplicates', {
    pass: closeAfterDuplicates.closed,
    hard: false,
    method: closeAfterDuplicates.method,
  });
  measurements.groupTriggerDuplicates = await triggerInfo(driver).catch(
    () => null,
  );
  badgeCounts.duplicates = await badgeStats(driver).catch((error) => {
    recordError('badge-stats-duplicates', error);
    return null;
  });
  measurements.duplicateBadgeCount = badgeCounts.duplicates
    ? badgeCounts.duplicates.duplicateStack
    : null;
  await capture(driver, '06-grid-duplicates');

  // Back to Bursts; expand the first stack if one is rendered.
  let burstsBackClick = null;
  let burstStatsAfterReturn = null;
  try {
    await openGroupPopover(driver);
    burstsBackClick = await clickGroupingOption(driver, 'Bursts');
    await sleep(500);
    const popover = await popoverState(driver).catch(() => null);
    burstStatsAfterReturn = textLineMatching(
      popover ? popover.text : null,
      /burst stacks?/i,
    );
    await closeGroupPopover(driver);
  } catch (error) {
    recordError('grouping-bursts-return', error);
  }
  measurements.burstsSwitchBackClick = burstsBackClick;
  measurements.burstStatsAfterReturn = burstStatsAfterReturn;
  recordCheck('burstsModeSwitchBack', {
    pass: Boolean(burstsBackClick && burstsBackClick.pressed),
    hard: false,
    method: burstsBackClick ? burstsBackClick.method : null,
    burstStatsText: burstStatsAfterReturn,
  });
  await sleep(400);
  const beforeExpand = await badgeStats(driver).catch(() => null);
  const firstBadge = await driver
    .executeScript(FIRST_BADGE_INFO_JS)
    .catch(() => null);
  const expandResult = {
    attempted: false,
    skipped: true,
    expanded: false,
    reason: null,
    method: null,
    before: beforeExpand,
    after: null,
    firstBadge,
  };
  try {
    if (firstBadge && firstBadge.found && beforeExpand) {
      expandResult.attempted = true;
      expandResult.skipped = false;
      const changed = async () => {
        const current = await badgeStats(driver);
        return current.collapsedStackBadges <
          beforeExpand.collapsedStackBadges ||
          current.expandedStacks > beforeExpand.expandedStacks
          ? current
          : null;
      };
      let after = null;
      let method = null;
      if (String(firstBadge.galleryIndex) === '0') {
        method = 'g-key';
        await focusFirstGridCell(driver);
        await pressKeys(driver, 'g', 1);
        const waited = await pollUntil(changed, 4000, 200);
        after = waited.value;
      }
      if (!after) {
        method = method ? `${method}+badge-click` : 'badge-click';
        const badgeEl = await waitForDisplayed(
          driver,
          By.xpath(
            "//button[contains(@aria-label, 'Expand stack') or " +
              "contains(@aria-label, 'Exposure brackets') or " +
              "contains(@aria-label, 'Duplicate stack') or " +
              "contains(@title, 'Expand stack') or " +
              "contains(@title, 'Exposure brackets') or " +
              "contains(@title, 'Duplicate stack')]",
          ),
          5000,
        );
        if (badgeEl) {
          try {
            await badgeEl.click();
          } catch {
            await driver.executeScript('arguments[0].click();', badgeEl);
          }
        }
        const waited = await pollUntil(changed, 4000, 200);
        after = waited.value;
      }
      if (!after) {
        method = method ? `${method}+badge-js-click` : 'badge-js-click';
        await driver.executeScript(FIRST_BADGE_CLICK_JS).catch(() => false);
        const waited = await pollUntil(changed, 4000, 200);
        after = waited.value;
      }
      expandResult.expanded = Boolean(after);
      expandResult.method = method;
      expandResult.after =
        after || (await badgeStats(driver).catch(() => null));
      if (!expandResult.expanded) {
        expandResult.reason =
          'badge counts did not change after toggle attempts';
      }
    } else {
      expandResult.reason = 'no stack badge in rendered grid';
    }
  } catch (error) {
    recordError('burst-stack-expand', error);
    expandResult.reason = errorMessage(error);
  }
  badgeCounts.afterBurstExpand = expandResult.after || beforeExpand;
  measurements.burstExpand = expandResult;
  recordCheck('burstStackExpand', {
    pass: expandResult.skipped ? true : expandResult.expanded,
    hard: false,
    skipped: expandResult.skipped,
    expanded: expandResult.expanded,
    method: expandResult.method,
    reason: expandResult.reason,
    before: beforeExpand,
    after: expandResult.after,
  });
  if (expandResult.expanded) {
    await capture(driver, '07-grid-burst-expanded');
  }

  // 08: Compare (C) on the active gridcell.
  const compare = await exerciseCompareMode(driver, {
    mode: 'compare',
    key: 'c',
    expectedLabel: 'Compare',
    openFromGrid: true,
  });
  measurements.compare = compare;
  collectDialogViolations(compare);
  recordCheck('compareDialogOpen', {
    pass: compare.opened,
    hard: true,
    modeLabel: compare.modeLabel,
    attempts: compare.attempts,
    focus: compare.focus,
  });
  recordCheck('compareObjectFit', {
    pass: compare.dialogPresent && compare.objectFitCoverCount === 0,
    hard: true,
    imgCount: compare.imgCount,
    decodedImgCount: compare.decodedImgCount,
    objectFitCoverCount: compare.objectFitCoverCount,
    objectFitViolations: compare.objectFitViolations,
  });
  recordCheck('compareOverflow', {
    pass:
      compare.dialogPresent &&
      compare.overflowPx != null &&
      compare.overflowPx <= 2,
    hard: true,
    scrollWidth: compare.scrollWidth,
    clientWidth: compare.clientWidth,
    overflowPx: compare.overflowPx,
  });
  await capture(driver, '08-compare');

  // 09: Burst Duel (D) from Compare.
  const duel = await exerciseCompareMode(driver, {
    mode: 'duel',
    key: 'd',
    expectedLabel: 'Burst Duel',
    openFromGrid: false,
  });
  measurements.burstDuel = duel;
  collectDialogViolations(duel);
  recordCheck('burstDuelDialogOpen', {
    pass: duel.opened,
    hard: true,
    modeLabel: duel.modeLabel,
    attempts: duel.attempts,
  });
  recordCheck('burstDuelObjectFit', {
    pass: duel.dialogPresent && duel.objectFitCoverCount === 0,
    hard: true,
    imgCount: duel.imgCount,
    decodedImgCount: duel.decodedImgCount,
    objectFitCoverCount: duel.objectFitCoverCount,
    objectFitViolations: duel.objectFitViolations,
  });
  recordCheck('burstDuelOverflow', {
    pass: duel.dialogPresent && duel.overflowPx != null && duel.overflowPx <= 2,
    hard: true,
    scrollWidth: duel.scrollWidth,
    clientWidth: duel.clientWidth,
    overflowPx: duel.overflowPx,
  });
  recordCheck('burstDuelFilmstrip', {
    pass: Boolean(
      duel.filmstrip &&
        duel.filmstrip.classPresent &&
        ['auto', 'scroll'].includes(duel.filmstrip.computedOverflowX),
    ),
    hard: false,
    filmstrip: duel.filmstrip,
  });
  await capture(driver, '09-burst-duel');

  // 10: 4-Up (Q) from Burst Duel.
  const fourUp = await exerciseCompareMode(driver, {
    mode: 'fourup',
    key: 'q',
    expectedLabel: '4-Up',
    openFromGrid: false,
  });
  measurements.fourUp = fourUp;
  collectDialogViolations(fourUp);
  recordCheck('fourUpDialogOpen', {
    pass: fourUp.opened,
    hard: true,
    modeLabel: fourUp.modeLabel,
    attempts: fourUp.attempts,
  });
  recordCheck('fourUpObjectFit', {
    pass: fourUp.dialogPresent && fourUp.objectFitCoverCount === 0,
    hard: true,
    imgCount: fourUp.imgCount,
    decodedImgCount: fourUp.decodedImgCount,
    objectFitCoverCount: fourUp.objectFitCoverCount,
    objectFitViolations: fourUp.objectFitViolations,
  });
  recordCheck('fourUpOverflow', {
    pass:
      fourUp.dialogPresent &&
      fourUp.overflowPx != null &&
      fourUp.overflowPx <= 2,
    hard: true,
    scrollWidth: fourUp.scrollWidth,
    clientWidth: fourUp.clientWidth,
    overflowPx: fourUp.overflowPx,
  });
  await capture(driver, '10-4up');

  // Escape closes CompareOverlay.
  let compareClose = { closed: false, method: null };
  try {
    await pressKeys(driver, Key.ESCAPE, 1);
    await sleep(300);
    let gone = await waitForNoDialog(driver, 5000);
    if (gone) {
      compareClose = { closed: true, method: 'escape' };
    } else {
      await driver.executeScript(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));`,
      );
      gone = await waitForNoDialog(driver, 4000);
      if (gone) {
        compareClose = { closed: true, method: 'escape-dispatch' };
      } else {
        const closeBtn = await waitForDisplayed(
          driver,
          By.css('button[aria-label="Exit compare (Esc)"]'),
          3000,
        );
        if (closeBtn) {
          await closeBtn.click().catch(async () => {
            await driver.executeScript('arguments[0].click();', closeBtn);
          });
        }
        gone = await waitForNoDialog(driver, 4000);
        compareClose = {
          closed: Boolean(gone),
          method: gone ? 'close-button' : 'failed',
        };
      }
    }
  } catch (error) {
    recordError('compare-close', error);
    compareClose.method = 'error';
  }
  measurements.compareClose = compareClose;
  recordCheck('compareDialogClosed', {
    pass: compareClose.closed,
    hard: true,
    method: compareClose.method,
  });

  // 11: viewer on the first gridcell; record any stack pill text.
  const viewer = {
    present: false,
    pillText: null,
    closed: false,
    closeMethod: null,
    openMethod: null,
    focus: null,
  };
  try {
    viewer.focus = await focusFirstGridCell(driver);
    await pressKeys(driver, Key.ENTER, 1);
    viewer.openMethod = 'enter-key';
    let waited = await waitForDialog(driver, { timeoutMs: 8000 });
    if (!waited.state) {
      const cells = await driver
        .findElements(By.css('[role="gridcell"]'))
        .catch(() => []);
      if (cells.length) {
        viewer.openMethod = 'cell-click-fallback';
        await cells[0].click().catch(async () => {
          await driver.executeScript('arguments[0].click();', cells[0]);
        });
        waited = await waitForDialog(driver, { timeoutMs: 8000 });
      }
    }
    viewer.present = Boolean(waited.state);
    if (viewer.present) {
      await pollUntil(
        async () => {
          const state = await dialogState(driver);
          return state.present && state.decodedImgCount > 0 ? state : null;
        },
        8000,
        250,
      );
      await sleep(300);
      viewer.stack = await driver
        .executeScript(VIEWER_STACK_JS)
        .catch(() => null);
      viewer.pillText = viewer.stack ? viewer.stack.pillText : null;
      viewer.modeLabel = viewer.stack ? viewer.stack.modeLabel : null;
    }
  } catch (error) {
    recordError('viewer-open', error);
  }
  measurements.viewer = viewer;
  recordCheck('viewerOpens', {
    pass: viewer.present,
    hard: false,
    openMethod: viewer.openMethod,
    pillText: viewer.pillText,
    stackPillText: viewer.pillText,
  });
  await capture(driver, '11-viewer');
  try {
    await pressKeys(driver, Key.ESCAPE, 1);
    await sleep(300);
    let gone = await waitForNoDialog(driver, 5000);
    if (gone) {
      viewer.closed = true;
      viewer.closeMethod = 'escape';
    } else {
      await driver.executeScript(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));`,
      );
      gone = await waitForNoDialog(driver, 4000);
      viewer.closed = Boolean(gone);
      viewer.closeMethod = gone ? 'escape-dispatch' : 'failed';
    }
  } catch (error) {
    recordError('viewer-close', error);
    viewer.closeMethod = 'error';
  }
  recordCheck('viewerClosed', {
    pass: viewer.closed,
    hard: false,
    method: viewer.closeMethod,
  });

  await installConsoleCollector(driver);
  consoleErrors =
    (await driver.executeScript(CONSOLE_FETCH_JS).catch(() => [])) || [];
  try {
    const logs = await driver.manage().logs().get('browser');
    browserLogs = logs.map((entry) => ({
      level: String(entry.level),
      message: String(entry.message).slice(0, 500),
      timestamp: entry.timestamp ?? null,
    }));
  } catch (error) {
    browserLogs = null;
    browserLogsError = errorMessage(error);
  }
  measurements.browserLogsError = browserLogsError;
} catch (error) {
  fatalError = error instanceof Error ? error : new Error(String(error));
  recordError('fatal', error);
  console.error(fatalError.message);
} finally {
  if (driver) {
    await Promise.race([driver.quit().catch(() => {}), sleep(8000)]);
    driver = null;
  }
  if (BIN) {
    try {
      execFileSync('pkill', ['-x', procName(BIN)]);
    } catch {
      // Already exited.
    }
  }
  appLogInfo = readAppLogTail(LOG_FILE);
  let reportFile = null;
  try {
    reportFile = writeReport();
  } catch (error) {
    recordError('write-report', error);
  }
  if (reportFile) {
    console.log(
      `REPORT ${reportFile} pass=${buildReport().pass} ` +
        `hardFailures=${computeHardFailures().join(',') || 'none'}`,
    );
  }
}

const hardFailures = computeHardFailures();
if (fatalError || hardFailures.length) {
  console.error(
    `FAIL grouping-review fatal=${fatalError ? fatalError.message : 'none'} ` +
      `hardFailures=${hardFailures.join(',') || 'none'}`,
  );
  process.exitCode = 1;
} else {
  console.log('PASS grouping-review');
}
