/**
 * Deterministic E2E review for the right-click photo context menu
 * (gallery grid, picks scopes, and the ImageModal viewer) against a
 * real release binary under Xvfb + tauri-driver.
 *
 * Reuses the harness in ./lib.mjs. The app runs with isolated XDG_*
 * dirs under $LIXA_OUT/xdg (via LIXA_E2E_ENV + e2e/lib/launch.sh), so
 * the run never touches real photos, a real desktop, or host state.
 * This scenario never clicks "Set as Desktop Wallpaper" or "Show in
 * File Manager"; it only verifies those items' presence and
 * enabled/disabled state.
 *
 *   LIXA_BIN=... LIXA_LAUNCHER=... LIXA_FOLDER=... LIXA_OUT=... \
 *   LIXA_E2E_ENV=... node scenarios/context-menu-review.mjs
 *
 * Writes $LIXA_OUT/context-menu-report.json and exits 0 only when
 * there is no fatal error and no hard check failed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  By,
  Key,
  clickHref,
  clickText,
  connect,
  installObservers,
  openFolder,
  pressKeys,
  procName,
  setScenario,
  shot,
  sleep,
  goHome,
  snapshot,
  writeEnv,
} from './lib.mjs';

const execFileAsync = promisify(execFile);

const BIN = process.env.LIXA_BIN;
const LAUNCHER = process.env.LIXA_LAUNCHER;
const FOLDER = process.env.LIXA_FOLDER;
const OUT = process.env.LIXA_OUT;
const ENV_FILE =
  process.env.LIXA_E2E_ENV ||
  (OUT ? path.join(OUT, 'context-menu-review.env') : null);
const SCENARIO_FILE = process.env.LIXA_SCENARIO_FILE || null;
const LOG_FILE = OUT ? path.join(OUT, 'context-menu-review.log') : null;
const REPORT_FILE = OUT ? path.join(OUT, 'context-menu-report.json') : null;

const checks = {};
const screenshots = [];
const stepErrors = [];

let driver = null;
let fatalError = null;
let appLogInfo = null;
let panicLines = [];
let validFilename = null;
let modalFilename = null;

const MENU_STATE_JS = `return (() => {
  const norm = (el) =>
    (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ');
  const rectOf = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      top: r.top,
      left: r.left,
      right: r.right,
      bottom: r.bottom,
    };
  };
  const visOf = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return (
      r.width > 0 &&
      r.height > 0 &&
      s.display !== 'none' &&
      s.visibility !== 'hidden'
    );
  };
  const itemInfo = (el) => ({
    text: norm(el),
    action: el.getAttribute('data-action'),
    haspopup: el.getAttribute('aria-haspopup'),
    expanded: el.getAttribute('aria-expanded'),
    disabled: el.disabled === true,
    ariaDisabled: el.getAttribute('aria-disabled'),
    visible: visOf(el),
    rect: rectOf(el),
  });
  const main = document.querySelector(
    '[role="menu"][aria-label="Photo actions"]',
  );
  const submenu = main
    ? main.querySelector('[role="menu"][aria-label="Share"]')
    : document.querySelector('[role="menu"][aria-label="Share"]');
  const mainItems = main
    ? [...main.querySelectorAll('[data-action]')]
        .filter((el) => el.closest('[role="menu"]') === main)
        .map(itemInfo)
    : [];
  const submenuItems = submenu
    ? [...submenu.querySelectorAll('[data-action]')].map(itemInfo)
    : [];
  const shareTrigger = main
    ? [...main.querySelectorAll('button')].find(
        (el) => el.getAttribute('data-action') === 'share',
      )
    : null;
  const active = document.activeElement;
  const dialog = document.querySelector(
    '[role="dialog"][aria-label="Image preview"]',
  );
  const closeBtn = document.querySelector(
    'button[aria-label="Close viewer (Esc)"]',
  );
  return {
    mainPresent: Boolean(main),
    mainVisible: main ? visOf(main) : false,
    mainLabel: main ? main.getAttribute('aria-label') : null,
    mainRect: rectOf(main),
    mainZIndex: main ? getComputedStyle(main).zIndex : null,
    mainItems,
    shareTrigger: shareTrigger ? itemInfo(shareTrigger) : null,
    submenuPresent: Boolean(submenu),
    submenuVisible: submenu ? visOf(submenu) : false,
    submenuRect: rectOf(submenu),
    submenuItems,
    dialogPresent: Boolean(dialog),
    closeButton: closeBtn
      ? {
          found: true,
          opacity: getComputedStyle(closeBtn).opacity,
          visible: visOf(closeBtn),
        }
      : { found: false, opacity: null, visible: false },
    activeElement: active
      ? {
          tag: active.tagName,
          action:
            typeof active.getAttribute === 'function'
              ? active.getAttribute('data-action')
              : null,
          text:
            typeof active.getAttribute === 'function' ? norm(active) : '',
          galleryIndex:
            typeof active.getAttribute === 'function'
              ? active.getAttribute('data-gallery-index')
              : null,
          ariaLabel:
            typeof active.getAttribute === 'function'
              ? active.getAttribute('aria-label')
              : null,
          role:
            typeof active.getAttribute === 'function'
              ? active.getAttribute('role')
              : null,
        }
      : null,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
})()`;

const MODAL_STATE_JS = `return (() => {
  const dialog = document.querySelector(
    '[role="dialog"][aria-label="Image preview"]',
  );
  if (!dialog) {
    return {
      present: false,
      imgCount: 0,
      decodedImgCount: 0,
      mainDecoded: false,
      panelPresent: false,
      panelVisible: false,
      panelRect: null,
      infoHeadingText: null,
    };
  }
  const imgs = [...dialog.querySelectorAll('img')];
  let decoded = 0;
  let mainDecoded = false;
  for (const img of imgs) {
    if (img.complete && img.naturalWidth > 0) {
      decoded += 1;
      if (!String(img.className || '').includes('blur-md')) {
        mainDecoded = true;
      }
    }
  }
  const panel =
    dialog.querySelector('div.w-72') ||
    [...dialog.querySelectorAll('div')].find((el) =>
      String(el.className || '').includes('w-72'),
    );
  let panelRect = null;
  let panelVisible = false;
  let infoHeadingText = null;
  if (panel) {
    const r = panel.getBoundingClientRect();
    panelRect = {
      top: r.top,
      left: r.left,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
    panelVisible =
      r.width > 0 && r.left < window.innerWidth - 8 && r.right <= window.innerWidth + 2;
    const heading = panel.querySelector('h3');
    infoHeadingText = heading
      ? (heading.innerText || heading.textContent || '').trim().replace(/\\s+/g, ' ')
      : null;
  }
  return {
    present: true,
    imgCount: imgs.length,
    decodedImgCount: decoded,
    mainDecoded,
    panelPresent: Boolean(panel),
    panelVisible,
    panelRect,
    infoHeadingText,
  };
})()`;

const TOAST_STATE_JS = `return (() => {
  const nodes = [...document.querySelectorAll('[role="status"], [role="alert"]')];
  return {
    messages: nodes.map((el) =>
      (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' '),
    ),
    regionText: document.body ? (document.body.innerText || '').slice(0, 4000) : '',
  };
})()`;

const FIND_CARD_JS = `return (() => {
  const mode = arguments[0];
  const cells = [...document.querySelectorAll('[role="gridcell"]')];
  let idx = -1;
  if (mode === 'corrupt') {
    idx = cells.findIndex(
      (c) => c.getAttribute('aria-label') === 'corrupt_01.jpg',
    );
  } else if (mode === 'valid') {
    idx = cells.findIndex(
      (c) => c.getAttribute('aria-label') !== 'corrupt_01.jpg',
    );
  } else {
    idx = cells.findIndex((c) => c.getAttribute('aria-label') === mode);
  }
  if (idx < 0) return null;
  const cell = cells[idx];
  return {
    index: idx,
    label: cell.getAttribute('aria-label'),
    galleryIndex: cell.getAttribute('data-gallery-index'),
    count: cells.length,
  };
})()`;

function errorMessage(error) {
  if (error instanceof Error) {
    return error.message
      ? `${error.name}: ${error.message}`
      : `${error.name}: ${String(error.stack || '').slice(0, 400)}`;
  }
  return String(error);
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
      `${details.hard ? ' (hard)' : ''} ${JSON.stringify(rest).slice(0, 600)}`,
  );
  return checks[name];
}

function computeHardFailures() {
  return Object.values(checks)
    .filter((check) => check.hard && !check.pass)
    .map((check) => check.name);
}

function arraysEqual(a, b) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((value, i) => value === b[i])
  );
}

function rectInsideViewport(rect, viewport) {
  if (!rect || !viewport) return false;
  return (
    rect.left >= 0 &&
    rect.top >= 0 &&
    rect.right <= viewport.width &&
    rect.bottom <= viewport.height
  );
}

function isDisabledItem(item) {
  return Boolean(
    item && (item.disabled === true || item.ariaDisabled === 'true'),
  );
}

function isEnabledItem(item) {
  return Boolean(item && !isDisabledItem(item));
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

async function menuState() {
  try {
    return await driver.executeScript(MENU_STATE_JS);
  } catch {
    return {
      mainPresent: false,
      mainVisible: false,
      mainLabel: null,
      mainRect: null,
      mainZIndex: null,
      mainItems: [],
      shareTrigger: null,
      submenuPresent: false,
      submenuVisible: false,
      submenuRect: null,
      submenuItems: [],
      dialogPresent: false,
      closeButton: { found: false, opacity: null, visible: false },
      activeElement: null,
      viewport: { width: 0, height: 0 },
    };
  }
}

async function modalState() {
  try {
    return await driver.executeScript(MODAL_STATE_JS);
  } catch {
    return {
      present: false,
      imgCount: 0,
      decodedImgCount: 0,
      mainDecoded: false,
      panelPresent: false,
      panelVisible: false,
      panelRect: null,
      infoHeadingText: null,
    };
  }
}

async function toastState() {
  try {
    return await driver.executeScript(TOAST_STATE_JS);
  } catch {
    return { messages: [], regionText: '' };
  }
}

async function capture(name) {
  if (!OUT) return null;
  const file = path.join(OUT, 'screenshots', `${name}.png`);
  try {
    await shot(driver, file);
    screenshots.push({
      name,
      file: path.basename(file),
      relativeFile: path.join('screenshots', path.basename(file)),
      ok: true,
    });
    console.log(`SHOT ${name} ${path.basename(file)}`);
    return file;
  } catch (error) {
    screenshots.push({
      name,
      file: path.basename(file),
      relativeFile: path.join('screenshots', path.basename(file)),
      ok: false,
      error: errorMessage(error),
    });
    recordError(`capture:${name}`, error);
    return null;
  }
}

async function waitForMenuState(predicate, timeoutMs = 5000) {
  const { value } = await pollUntil(
    async () => {
      const state = await menuState();
      return predicate(state) ? state : null;
    },
    timeoutMs,
    200,
  );
  return value;
}

async function revealCardInfo(mode) {
  try {
    return await driver.executeScript(FIND_CARD_JS, mode);
  } catch {
    return null;
  }
}

async function scrollMainToFraction(fraction) {
  try {
    await driver.executeScript(
      'const m = document.querySelector("main"); if (m) m.scrollTop = (m.scrollHeight - m.clientHeight) * arguments[0];',
      fraction,
    );
  } catch {
    // Keep sweeping with the next fraction.
  }
}

async function locateCard(mode) {
  const fractions = [0, 0.25, 0.5, 0.75, 1, 0];
  let info = null;
  for (const fraction of fractions) {
    info = await revealCardInfo(mode);
    if (info) break;
    await scrollMainToFraction(fraction);
    await sleep(300);
  }
  if (!info) info = await revealCardInfo(mode);
  if (!info) return null;
  const cells = await driver
    .findElements(By.css('[role="gridcell"]'))
    .catch(() => []);
  const el = cells[info.index];
  if (!el) return null;
  await driver
    .executeScript(
      'arguments[0].scrollIntoView({ block: "center", inline: "nearest" });',
      el,
    )
    .catch(() => {});
  await sleep(250);
  const fresh = await revealCardInfo(mode);
  const freshCells = await driver
    .findElements(By.css('[role="gridcell"]'))
    .catch(() => []);
  const freshEl = fresh ? freshCells[fresh.index] : el;
  if (!freshEl) return null;
  return {
    el: freshEl,
    index: (fresh || info).index,
    label: (fresh || info).label,
    galleryIndex: (fresh || info).galleryIndex,
    count: (fresh || info).count,
  };
}

async function waitForGridReady(timeoutMs = 45000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await snapshot(driver);
    } catch (error) {
      last = { error: errorMessage(error) };
      await sleep(300);
      continue;
    }
    const cells = last.cells || 0;
    const loaded = last.loaded || 0;
    const failed = last.failed || 0;
    const loading = last.loading || 0;
    // The corrupt fixture card renders as unreadable (neither a
    // decoded thumbnail nor "Failed to load"), so allow one cell
    // short of fully settled instead of waiting out the timeout.
    if (
      cells > 0 &&
      loaded > 0 &&
      loading === 0 &&
      loaded + failed >= Math.max(1, cells - 1)
    ) {
      return { ready: true, snap: last, waitedMs: Date.now() - start };
    }
    await sleep(250);
  }
  return { ready: false, snap: last, waitedMs: Date.now() - start };
}

async function rightClickElement(el, options = {}) {
  const { clientX = null, clientY = null, forceDispatch = false } = options;
  let coords = { x: clientX, y: clientY };
  if (coords.x == null || coords.y == null) {
    coords = await driver.executeScript(
      'const r = arguments[0].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };',
      el,
    );
  }
  let nativeError = null;
  if (!forceDispatch) {
    try {
      await driver.actions({ async: true }).contextClick(el).perform();
    } catch (error) {
      nativeError = errorMessage(error);
    }
    await sleep(200);
    const nativeState = await menuState();
    if (nativeState.mainPresent) {
      const waited = await waitForMenuState((s) => s.mainVisible, 3000);
      return {
        method: 'native-contextClick',
        opened: Boolean(waited || nativeState.mainVisible),
        state: waited || nativeState,
        coords,
        nativeError,
      };
    }
  }
  const dispatched = await driver.executeScript(
    'const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: arguments[1], clientY: arguments[2], button: 2 }); arguments[0].dispatchEvent(ev); return { defaultPrevented: ev.defaultPrevented };',
    el,
    coords.x,
    coords.y,
  );
  const waited = await waitForMenuState((s) => s.mainPresent, 4000);
  return {
    method: forceDispatch
      ? 'dispatch-contextmenu'
      : 'dispatch-contextmenu-fallback',
    opened: Boolean(waited),
    state: waited || (await menuState()),
    coords,
    defaultPrevented: dispatched ? dispatched.defaultPrevented : null,
    nativeError,
  };
}

async function pressEscapeAndWait(predicate, timeoutMs = 3500) {
  const methods = [];
  try {
    await pressKeys(driver, Key.ESCAPE, 1);
    methods.push('native-escape');
  } catch (error) {
    methods.push(`native-escape-error:${errorMessage(error)}`);
  }
  await sleep(250);
  let waited = await pollUntil(
    async () => ((await predicate()) ? true : null),
    timeoutMs,
    200,
  );
  if (!waited.value) {
    try {
      await driver.executeScript(
        `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));`,
      );
      methods.push('escape-dispatch-fallback');
    } catch {
      // Fall through with the last predicate result.
    }
    waited = await pollUntil(
      async () => ((await predicate()) ? true : null),
      2500,
      200,
    );
  }
  return { ok: Boolean(waited.value), methods, waitedMs: waited.waitedMs };
}

async function dismissMenu() {
  const methods = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await menuState();
    if (!before.mainPresent) return { closed: true, methods };
    const step = await pressEscapeAndWait(
      async () => {
        const state = await menuState();
        return !state.mainPresent || !state.submenuVisible;
      },
      attempt === 0 ? 1200 : 3500,
    );
    methods.push(...step.methods);
    const after = await menuState();
    if (!after.mainPresent) return { closed: true, methods };
    if (attempt > 0 && after.submenuVisible === before.submenuVisible) {
      // One more dispatch-backed Escape on the next iteration.
      continue;
    }
  }
  const finalState = await menuState().catch(() => null);
  return { closed: !finalState || !finalState.mainPresent, methods };
}

async function openShareSubmenu({ focusFirst = false } = {}) {
  let state = await menuState();
  if (!state.mainPresent) {
    return { opened: false, method: 'no-main-menu', state };
  }
  if (state.submenuVisible) {
    return { opened: true, method: 'already-open', state };
  }
  const waitSubmenu = () => waitForMenuState((s) => s.submenuVisible, 3500);
  let method = 'arrow-right';
  await driver
    .executeScript(
      'const m = document.querySelector(\'[role="menu"][aria-label="Photo actions"]\'); const b = m ? [...m.querySelectorAll("button")].find((el) => el.getAttribute("data-action") === "share") : null; if (b) b.focus({ preventScroll: true }); return Boolean(b);',
    )
    .catch(() => false);
  await sleep(120);
  await pressKeys(driver, Key.ARROW_RIGHT, 1).catch(() => {});
  await sleep(250);
  let waited = await waitSubmenu();
  if (!waited) {
    method = 'click-share-fallback';
    const triggers = await driver
      .findElements(
        By.css(
          '[role="menu"][aria-label="Photo actions"] button[data-action="share"]',
        ),
      )
      .catch(() => []);
    if (triggers.length) {
      try {
        await triggers[0].click();
      } catch {
        await driver
          .executeScript('arguments[0].click();', triggers[0])
          .catch(() => {});
      }
    }
    await sleep(250);
    waited = await waitSubmenu();
  }
  state = waited || (await menuState());
  let focusMethod = null;
  if (waited && focusFirst) {
    const activeAction = state.activeElement
      ? state.activeElement.action
      : null;
    const inSubmenu = (state.submenuItems || []).some(
      (item) => item.action === activeAction,
    );
    if (!inSubmenu) {
      if (activeAction === 'share') {
        focusMethod = 'arrow-right-again';
        await pressKeys(driver, Key.ARROW_RIGHT, 1).catch(() => {});
        await sleep(250);
      } else {
        focusMethod = 'js-focus-first-submenu-item';
        await driver
          .executeScript(
            'const m = document.querySelector(\'[role="menu"][aria-label="Share"]\'); const b = m ? [...m.querySelectorAll("[data-action]")].find((el) => !(el.disabled === true) && el.getAttribute("aria-disabled") !== "true") : null; if (b) b.focus({ preventScroll: true }); return Boolean(b);',
          )
          .catch(() => false);
        await sleep(200);
      }
      state = await menuState();
    }
  }
  return {
    opened: Boolean(state.submenuVisible),
    method,
    focusMethod,
    state,
  };
}

async function clickMenuAction(action) {
  const locator = By.css(
    `[role="menu"][aria-label="Photo actions"] [data-action="${action}"], [role="menu"][aria-label="Share"] [data-action="${action}"]`,
  );
  const { value: el } = await pollUntil(
    async () => {
      const found = await driver.findElements(locator).catch(() => []);
      for (const candidate of found) {
        try {
          if (await candidate.isDisplayed()) return candidate;
        } catch {
          // Stale element; keep polling.
        }
      }
      return null;
    },
    10000,
    200,
  );
  if (!el) {
    return {
      clicked: false,
      method: 'not-found',
      hitOk: false,
      hitTag: null,
      rect: null,
    };
  }
  const hitTest = await driver
    .executeScript(
      `const el = arguments[0];
       const r = el.getBoundingClientRect();
       const cx = r.left + r.width / 2;
       const cy = r.top + r.height / 2;
       const hit = document.elementFromPoint(cx, cy);
       return {
         hitOk: Boolean(hit && (el === hit || el.contains(hit))),
         hitTag: hit ? hit.tagName : null,
         rect: { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, left: r.left, right: r.right, bottom: r.bottom },
       };`,
      el,
    )
    .catch(() => null);
  const hitOk = Boolean(hitTest && hitTest.hitOk);
  const hitTag = hitTest ? hitTest.hitTag : null;
  const rect = hitTest ? hitTest.rect : null;
  if (!hitOk) {
    return { clicked: false, method: 'hit-test-failed', hitOk, hitTag, rect };
  }
  // WebKitGTK under Xvfb reports a 1230x769 CSS viewport inside a
  // 1280x800 window, so WebDriver's coordinate-scaled el.click()
  // lands ~4% off (e.g. Copy File hits Copy Image above it). The
  // hit-test above proves the CSS-center point is on this item; a
  // DOM click then activates it without scaled coordinates.
  const method = 'dom-click';
  await driver.executeScript('arguments[0].click();', el);
  await sleep(300);
  return { clicked: true, method, hitOk, hitTag, rect };
}

async function waitForToast(expectedText, timeoutMs = 6000) {
  const start = Date.now();
  const observed = [];
  let couldntSeen = false;
  while (Date.now() - start < timeoutMs) {
    const state = await toastState();
    for (const message of state.messages || []) {
      if (!observed.includes(message)) observed.push(message);
      if (message.includes("Couldn't copy")) couldntSeen = true;
    }
    if (
      (state.messages || []).some((message) => message.includes(expectedText))
    ) {
      return {
        found: true,
        expectedText,
        observed,
        couldntSeen,
        waitedMs: Date.now() - start,
      };
    }
    await sleep(200);
  }
  return {
    found: false,
    expectedText,
    observed,
    couldntSeen,
    waitedMs: Date.now() - start,
  };
}

async function readClipboard() {
  try {
    const { stdout } = await execFileAsync(
      'xclip',
      ['-o', '-selection', 'clipboard'],
      { timeout: 2000, env: process.env, encoding: 'utf8' },
    );
    return { ok: true, value: String(stdout).replace(/[\r\n]+$/, '') };
  } catch (error) {
    return { ok: false, value: null, error: errorMessage(error) };
  }
}

async function readClipboardTargets() {
  try {
    const { stdout } = await execFileAsync(
      'xclip',
      ['-o', '-selection', 'clipboard', '-t', 'TARGETS'],
      { timeout: 2000, env: process.env, encoding: 'utf8' },
    );
    const targets = String(stdout)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return { ok: true, targets };
  } catch (error) {
    return { ok: false, targets: [], error: errorMessage(error) };
  }
}

async function readClipboardUriList() {
  try {
    const { stdout } = await execFileAsync(
      'xclip',
      ['-o', '-selection', 'clipboard', '-t', 'text/uri-list'],
      { timeout: 2000, env: process.env, encoding: 'utf8' },
    );
    return { ok: true, value: String(stdout).replace(/[\r\n]+$/, '') };
  } catch (error) {
    return { ok: false, value: null, error: errorMessage(error) };
  }
}

async function waitForClipboard(predicate, timeoutMs = 3000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await readClipboard();
    if (last.ok && predicate(last.value)) {
      return { ...(last || {}), waitedMs: Date.now() - start };
    }
    await sleep(300);
  }
  return {
    ...(last || { ok: false, value: null }),
    waitedMs: Date.now() - start,
  };
}

async function waitForClipboardTargets(predicate, timeoutMs = 3000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    last = await readClipboardTargets();
    if (last.ok && predicate(last.targets)) {
      return { ...(last || {}), waitedMs: Date.now() - start };
    }
    await sleep(200);
  }
  return {
    ...(last || { ok: false, targets: [] }),
    waitedMs: Date.now() - start,
  };
}

async function currentPathname() {
  try {
    return await driver.executeScript('return location.pathname;');
  } catch {
    return null;
  }
}

async function ensureGallery(timeoutMs = 45000) {
  const pathname = await currentPathname();
  if (pathname !== '/') {
    await clickHref(driver, '/').catch(async () => {
      await goHome(driver);
    });
    await sleep(600);
  }
  return waitForGridReady(timeoutMs);
}

async function openImageModal(labelMode) {
  const card = await locateCard(labelMode);
  if (!card) return { opened: false, method: 'card-not-found' };
  modalFilename = card.label;
  await driver.executeScript('arguments[0].focus();', card.el).catch(() => {});
  await sleep(200);
  await pressKeys(driver, Key.ENTER, 1).catch(() => {});
  let waited = await pollUntil(
    async () => {
      const state = await modalState();
      return state.present ? state : null;
    },
    8000,
    200,
  );
  let method = 'enter-key';
  if (!waited.value) {
    const fresh = await locateCard(labelMode);
    method = 'card-click-fallback';
    const target = fresh ? fresh.el : card.el;
    try {
      await target.click();
    } catch {
      await driver
        .executeScript('arguments[0].click();', target)
        .catch(() => {});
    }
    waited = await pollUntil(
      async () => {
        const state = await modalState();
        return state.present ? state : null;
      },
      8000,
      200,
    );
  }
  let decodedWaitedMs = null;
  if (waited.value) {
    const decoded = await pollUntil(
      async () => {
        const state = await modalState();
        return state.present && state.mainDecoded ? state : null;
      },
      10000,
      250,
    );
    decodedWaitedMs = decoded.waitedMs;
  }
  return {
    opened: Boolean(waited.value),
    method,
    cardLabel: card.label,
    cardGalleryIndex: card.galleryIndex,
    decodedWaitedMs,
    state: await modalState(),
  };
}

async function ensureModalOpen() {
  const state = await modalState();
  if (state.present) return { opened: true, method: 'already-open', state };
  const mode = modalFilename || validFilename || 'valid';
  return openImageModal(mode);
}

async function rightClickModalStage() {
  const stageEl = await driver.executeScript(`return (() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="Image preview"]');
    if (!dialog) return null;
    const img =
      [...dialog.querySelectorAll('img')].find(
        (el) => el.complete && el.naturalWidth > 0 && !String(el.className || '').includes('blur-md'),
      ) || dialog.querySelector('img');
    return img ? img.parentElement : null;
  })()`);
  if (!stageEl) throw new Error('modal image stage not found');
  const viewport = await driver.executeScript(
    'return { width: window.innerWidth, height: window.innerHeight };',
  );
  return rightClickElement(stageEl, {
    clientX: Math.round(viewport.width / 2),
    clientY: Math.round(viewport.height / 2),
  });
}

function findLogFilesUnder(dir) {
  const files = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.log')) files.push(full);
    }
  };
  walk(dir);
  return files;
}

function scanAppLogs() {
  const xdgRoot = OUT ? path.join(OUT, 'xdg') : null;
  const files = xdgRoot ? findLogFilesUnder(xdgRoot) : [];
  if (LOG_FILE && fs.existsSync(LOG_FILE) && !files.includes(LOG_FILE)) {
    files.push(LOG_FILE);
  }
  const scanned = [];
  const found = [];
  let totalLines = 0;
  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      scanned.push({
        file: OUT ? path.relative(OUT, file) : file,
        totalLines: 0,
        panicLines: 0,
        readError: errorMessage(error),
      });
      continue;
    }
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    totalLines += lines.length;
    const hits = lines.filter(
      (line) => line.includes('[CRASH]') || line.includes('APPLICATION PANIC'),
    );
    for (const hit of hits) {
      found.push(
        `${OUT ? path.relative(OUT, file) : file}: ${hit.trim().slice(0, 500)}`,
      );
    }
    scanned.push({
      file: OUT ? path.relative(OUT, file) : file,
      totalLines: lines.length,
      panicLines: hits.length,
    });
  }
  return {
    xdgRoot,
    filesScanned: scanned,
    totalLines,
    panicCount: found.length,
    panicLines: found,
  };
}

function buildReport() {
  const hardFailures = computeHardFailures();
  return {
    generatedAt: new Date().toISOString(),
    pass: !fatalError && hardFailures.length === 0,
    hardFailures,
    fatalError: fatalError ? fatalError.message : null,
    folder: FOLDER || null,
    bin: BIN || null,
    checks,
    screenshots,
    appErrors: panicLines,
    stepErrors,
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
  fs.mkdirSync(path.join(OUT, 'screenshots'), { recursive: true });
  if (SCENARIO_FILE) setScenario(SCENARIO_FILE, 'context-menu-review');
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
  const before = await snapshot(driver).catch(() => null);
  console.log(
    'BEFORE',
    JSON.stringify({
      ready: before ? before.ready : null,
      href: before ? before.href : null,
      dark: before ? before.dark : null,
    }),
  );
  const opened = await openFolder(driver, FOLDER);
  // The corrupt fixture card never counts as a decoded thumbnail,
  // so waitForGridReady allows one unsettled cell instead of
  // waiting out a full settle timeout.
  const gridTiming = await waitForGridReady(60000);
  console.log(
    'OPEN',
    JSON.stringify({
      how: opened.how,
      ready: gridTiming.ready,
      waitedMs: gridTiming.waitedMs,
      snap: gridTiming.snap,
    }),
  );
  await installObservers(driver);

  // 1. Gallery menu opens without a modal; exact top-level contract.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    validFilename = card.label;
    const right = await rightClickElement(card.el);
    const state = right.state || (await menuState());
    const texts = (state.mainItems || []).map((item) => item.text);
    const dialogPresent = state.dialogPresent;
    recordCheck('gallery_menu_opens_without_modal', {
      pass: Boolean(
        state.mainPresent &&
          state.mainVisible &&
          state.mainLabel === 'Photo actions' &&
          arraysEqual(texts, [
            'Show in File Manager',
            'Set as Desktop Wallpaper',
            'Share',
          ]) &&
          state.shareTrigger &&
          state.shareTrigger.haspopup === 'menu' &&
          state.shareTrigger.expanded === 'false' &&
          !dialogPresent,
      ),
      hard: true,
      method: right.method,
      cardLabel: card.label,
      cardGalleryIndex: card.galleryIndex,
      mainLabel: state.mainLabel,
      mainItems: texts,
      shareTrigger: state.shareTrigger,
      dialogPresent,
    });
  } catch (error) {
    recordError('gallery_menu_opens_without_modal', error);
    recordCheck('gallery_menu_opens_without_modal', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
  }

  // 2. Share submenu Linux contract; screenshot with both menus open.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    validFilename = card.label;
    const right = await rightClickElement(card.el);
    const share = await openShareSubmenu();
    const state = share.state || (await menuState());
    const subTexts = (state.submenuItems || []).map((item) => item.text);
    const shotFile = await capture('01-gallery-context-menu-dark');
    recordCheck('gallery_share_submenu_linux_contract', {
      pass: Boolean(
        right.opened &&
          state.mainVisible &&
          state.submenuVisible &&
          arraysEqual(subTexts, [
            'Copy Image',
            'Copy File',
            'Copy File Path',
            'Copy Filename',
            'Export This Photo…',
          ]) &&
          !subTexts.includes('System Share…') &&
          !(state.submenuItems || []).some(
            (item) => item.action === 'system-share',
          ),
      ),
      hard: true,
      method: right.method,
      shareMethod: share.method,
      submenuItems: subTexts,
      systemShareAbsent: !subTexts.includes('System Share…'),
      screenshot: shotFile ? path.basename(shotFile) : null,
      shareExpanded: state.shareTrigger ? state.shareTrigger.expanded : null,
    });
    await dismissMenu().catch(() => {});
  } catch (error) {
    recordError('gallery_share_submenu_linux_contract', error);
    recordCheck('gallery_share_submenu_linux_contract', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 3. Keyboard navigation and Escape layering in the gallery menu.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    validFilename = card.label;
    const targetGalleryIndex = card.galleryIndex;
    const right = await rightClickElement(card.el);
    const share = await openShareSubmenu({ focusFirst: true });
    const trail = [];
    const keySteps = [];
    const pressAndRecord = async (label, key, expectedAction) => {
      await pressKeys(driver, key, 1);
      await sleep(250);
      const waited = await waitForMenuState(
        (s) =>
          expectedAction === null ||
          (s.activeElement && s.activeElement.action === expectedAction),
        3000,
      );
      const stateNow = waited || (await menuState());
      const actionNow = stateNow.activeElement
        ? stateNow.activeElement.action
        : null;
      trail.push({ label, action: actionNow });
      keySteps.push({
        label,
        expectedAction,
        action: actionNow,
        ok: actionNow === expectedAction,
      });
      return stateNow;
    };
    // Start from End so Home below is a meaningful first-item move
    // regardless of which submenu item received initial focus.
    await pressAndRecord('end-from-entry', Key.END, 'export-photo');
    await pressAndRecord('home', Key.HOME, 'copy-image');
    await pressAndRecord('arrow-down', Key.ARROW_DOWN, 'copy-file');
    await pressAndRecord('arrow-up', Key.ARROW_UP, 'copy-image');
    await pressAndRecord('end', Key.END, 'export-photo');
    await pressKeys(driver, Key.ARROW_LEFT, 1);
    await sleep(300);
    let afterLeft = await waitForMenuState(
      (s) =>
        !s.submenuPresent &&
        s.activeElement &&
        s.activeElement.action === 'share',
      3500,
    );
    const leftState = afterLeft || (await menuState());
    const arrowLeftOk = Boolean(
      afterLeft && !leftState.submenuVisible && leftState.mainVisible,
    );
    const reopen = await openShareSubmenu({ focusFirst: true });
    const reopenState = reopen.state || (await menuState());
    const reopenFocusOk = Boolean(
      reopenState.submenuVisible &&
        reopenState.activeElement &&
        [
          'copy-image',
          'copy-file',
          'copy-path',
          'copy-filename',
          'export-photo',
        ].includes(reopenState.activeElement.action),
    );
    let escape1Methods = [];
    let escape1Ok = false;
    let afterEscape1 = null;
    if (reopenState.submenuVisible) {
      const step = await pressEscapeAndWait(async () => {
        const s = await menuState();
        return !s.submenuPresent && s.mainVisible && !s.dialogPresent;
      });
      escape1Methods = step.methods;
      escape1Ok = step.ok;
      afterEscape1 = await menuState();
    }
    const escape2 = await pressEscapeAndWait(async () => {
      const s = await menuState();
      return (
        !s.mainPresent &&
        s.activeElement &&
        (s.activeElement === targetGalleryIndex ||
          String(s.activeElement.galleryIndex) === String(targetGalleryIndex))
      );
    });
    const afterEscape2 = await menuState();
    const focusRestoredToCard = Boolean(
      afterEscape2.activeElement &&
        String(afterEscape2.activeElement.galleryIndex) ===
          String(targetGalleryIndex),
    );
    recordCheck('gallery_keyboard_nav_and_escape_layers', {
      pass: Boolean(
        right.opened &&
          share.opened &&
          keySteps.every((step) => step.ok) &&
          arrowLeftOk &&
          reopenFocusOk &&
          escape1Ok &&
          escape2.ok &&
          focusRestoredToCard,
      ),
      hard: true,
      method: right.method,
      shareMethod: share.method,
      keySteps,
      trail,
      arrowLeftOk,
      afterArrowLeftActive: leftState.activeElement,
      reopenFocusOk,
      reopenActive: reopenState.activeElement,
      escape1Methods,
      afterEscape1: afterEscape1
        ? {
            mainVisible: afterEscape1.mainVisible,
            submenuPresent: afterEscape1.submenuPresent,
            dialogPresent: afterEscape1.dialogPresent,
          }
        : null,
      escape2Methods: escape2.methods,
      focusRestoredToCard,
      targetGalleryIndex,
      activeAfterEscape2: afterEscape2.activeElement,
    });
  } catch (error) {
    recordError('gallery_keyboard_nav_and_escape_layers', error);
    recordCheck('gallery_keyboard_nav_and_escape_layers', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 4. Edge clamp and submenu flip at the bottom-right corner.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    validFilename = card.label;
    const dispatched = await driver.executeScript(
      'const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: window.innerWidth - 8, clientY: window.innerHeight - 8, button: 2 }); arguments[0].dispatchEvent(ev); return { clientX: ev.clientX, clientY: ev.clientY, defaultPrevented: ev.defaultPrevented, innerWidth: window.innerWidth, innerHeight: window.innerHeight };',
      card.el,
    );
    let state = await waitForMenuState((s) => s.mainPresent, 5000);
    state = state || (await menuState());
    // The app clamps on the next tick; wait for both rects to settle.
    await pollUntil(
      async () => {
        const s = await menuState();
        return s.mainPresent && rectInsideViewport(s.mainRect, s.viewport)
          ? s
          : null;
      },
      3500,
      200,
    );
    const share = await openShareSubmenu({ focusFirst: true });
    const flipped = await waitForMenuState(
      (s) =>
        s.submenuVisible &&
        rectInsideViewport(s.mainRect, s.viewport) &&
        rectInsideViewport(s.submenuRect, s.viewport) &&
        s.submenuRect &&
        s.mainRect &&
        s.submenuRect.left < s.mainRect.left,
      4500,
    );
    state = flipped || (await menuState());
    const mainInside = rectInsideViewport(state.mainRect, state.viewport);
    const submenuInside = rectInsideViewport(state.submenuRect, state.viewport);
    const submenuFlipped = Boolean(
      state.submenuRect &&
        state.mainRect &&
        state.submenuRect.left < state.mainRect.left,
    );
    const shotFile = await capture('02-gallery-edge-clamped-dark');
    recordCheck('gallery_edge_clamp_and_submenu_flip', {
      pass: Boolean(
        state.mainPresent &&
          state.submenuVisible &&
          mainInside &&
          submenuInside &&
          submenuFlipped,
      ),
      hard: true,
      method: 'dispatch-contextmenu-bottom-right',
      coords: dispatched,
      shareMethod: share.method,
      mainRect: state.mainRect,
      submenuRect: state.submenuRect,
      viewport: state.viewport,
      mainInsideViewport: mainInside,
      submenuInsideViewport: submenuInside,
      submenuFlippedLeft: submenuFlipped,
      screenshot: shotFile ? path.basename(shotFile) : null,
    });
    await dismissMenu().catch(() => {});
  } catch (error) {
    recordError('gallery_edge_clamp_and_submenu_flip', error);
    recordCheck('gallery_edge_clamp_and_submenu_flip', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 5. Copy File Path and Copy Filename toasts + real clipboard.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    const filename = card.label;
    validFilename = filename;
    const rightPath = await rightClickElement(card.el);
    const sharePath = await openShareSubmenu({ focusFirst: true });
    const clickPath = await clickMenuAction('copy-path');
    const toastPath = await waitForToast('File path copied', 6000);
    const clipPath = await waitForClipboard(
      (value) => value.endsWith(filename),
      3000,
    );
    // Copy Filename round.
    const card2 = await locateCard('valid');
    if (!card2) throw new Error('valid card disappeared before filename copy');
    const rightName = await rightClickElement(card2.el);
    const shareName = await openShareSubmenu({ focusFirst: true });
    const clickName = await clickMenuAction('copy-filename');
    const toastName = await waitForToast('Filename copied', 6000);
    const clipName = await waitForClipboard(
      (value) => value === filename,
      3000,
    );
    recordCheck('gallery_copy_path_and_filename', {
      pass: Boolean(
        rightPath.opened &&
          sharePath.opened &&
          clickPath.clicked &&
          clickPath.hitOk &&
          toastPath.found &&
          !toastPath.couldntSeen &&
          clipPath.ok &&
          clipPath.value &&
          clipPath.value.endsWith(filename) &&
          rightName.opened &&
          shareName.opened &&
          clickName.clicked &&
          clickName.hitOk &&
          toastName.found &&
          !toastName.couldntSeen &&
          clipName.ok &&
          clipName.value === filename,
      ),
      hard: true,
      filename,
      pathCopy: {
        rightMethod: rightPath.method,
        shareMethod: sharePath.method,
        clickMethod: clickPath.method,
        clickHitOk: clickPath.hitOk,
        clickHitTag: clickPath.hitTag,
        clickRect: clickPath.rect,
        toast: toastPath,
        clipboard: clipPath.value,
      },
      filenameCopy: {
        rightMethod: rightName.method,
        shareMethod: shareName.method,
        clickMethod: clickName.method,
        clickHitOk: clickName.hitOk,
        clickHitTag: clickName.hitTag,
        clickRect: clickName.rect,
        toast: toastName,
        clipboard: clipName.value,
      },
    });
  } catch (error) {
    recordError('gallery_copy_path_and_filename', error);
    recordCheck('gallery_copy_path_and_filename', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 6. Unreadable fixture card disables image actions only.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('corrupt');
    if (!card) throw new Error('corrupt_01.jpg card not found');
    const right = await rightClickElement(card.el);
    let state = right.state || (await menuState());
    const mainState = state;
    const share = await openShareSubmenu({ focusFirst: true });
    state = share.state || (await menuState());
    const byAction = (items, action) =>
      (items || []).find((item) => item.action === action);
    const wallpaper = byAction(mainState.mainItems, 'wallpaper');
    const reveal = byAction(mainState.mainItems, 'reveal');
    const copyImage = byAction(state.submenuItems, 'copy-image');
    const copyFile = byAction(state.submenuItems, 'copy-file');
    const copyPathItem = byAction(state.submenuItems, 'copy-path');
    const copyFilenameItem = byAction(state.submenuItems, 'copy-filename');
    const exportItem = byAction(state.submenuItems, 'export-photo');
    const shotFile = await capture('03-gallery-unreadable-disabled-dark');
    recordCheck('gallery_unreadable_disables_image_actions', {
      pass: Boolean(
        right.opened &&
          share.opened &&
          isDisabledItem(wallpaper) &&
          isDisabledItem(copyImage) &&
          isEnabledItem(copyFile) &&
          isEnabledItem(copyPathItem) &&
          isEnabledItem(copyFilenameItem) &&
          isEnabledItem(exportItem) &&
          isEnabledItem(reveal),
      ),
      hard: true,
      method: right.method,
      shareMethod: share.method,
      cardLabel: card.label,
      wallpaper,
      reveal,
      copyImage,
      copyFile,
      copyPath: copyPathItem,
      copyFilename: copyFilenameItem,
      exportPhoto: exportItem,
      screenshot: shotFile ? path.basename(shotFile) : null,
    });
    await dismissMenu().catch(() => {});
  } catch (error) {
    recordError('gallery_unreadable_disables_image_actions', error);
    recordCheck('gallery_unreadable_disables_image_actions', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 7. Outside pointerdown dismisses the menu.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    const right = await rightClickElement(card.el);
    const opened = right.state || (await menuState());
    const rect = opened.mainRect;
    const viewport = opened.viewport;
    const candidates = [
      { x: 12, y: 12 },
      { x: viewport.width - 12, y: 12 },
      { x: 12, y: viewport.height - 12 },
      { x: viewport.width - 12, y: viewport.height - 12 },
      { x: Math.round(viewport.width / 2), y: 12 },
    ];
    const point =
      candidates.find(
        (p) =>
          rect &&
          (p.x < rect.left - 20 ||
            p.x > rect.right + 20 ||
            p.y < rect.top - 20 ||
            p.y > rect.bottom + 20),
      ) || candidates[0];
    const dispatched = await driver.executeScript(
      'const t = document.elementFromPoint(arguments[0], arguments[1]) || document.body; const Ctor = typeof PointerEvent === "function" ? PointerEvent : MouseEvent; const ev = new Ctor("pointerdown", { bubbles: true, cancelable: true, clientX: arguments[0], clientY: arguments[1], button: 0, pointerType: "mouse" }); t.dispatchEvent(ev); return { target: t.tagName, defaultPrevented: ev.defaultPrevented };',
      point.x,
      point.y,
    );
    const closed = await waitForMenuState((s) => !s.mainPresent, 4000);
    recordCheck('gallery_outside_click_dismisses', {
      pass: Boolean(right.opened && closed),
      hard: true,
      method: right.method,
      outsideMethod: 'pointerdown-outside-dispatch',
      point,
      menuRect: rect,
      dispatched,
      closed: Boolean(closed),
    });
  } catch (error) {
    recordError('gallery_outside_click_dismisses', error);
    recordCheck('gallery_outside_click_dismisses', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 8. Scrolling the gallery dismisses the menu.
  try {
    await dismissMenu().catch(() => {});
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard found');
    const right = await rightClickElement(card.el);
    const scrolled = await driver.executeScript(`return (() => {
      const main = document.querySelector('main');
      if (!main) return { found: false };
      const before = main.scrollTop;
      main.scrollTop = before + 10;
      main.dispatchEvent(new Event('scroll', { bubbles: true, cancelable: true }));
      return { found: true, before, after: main.scrollTop, scrollHeight: main.scrollHeight, clientHeight: main.clientHeight };
    })()`);
    const closed = await waitForMenuState((s) => !s.mainPresent, 4000);
    recordCheck('gallery_scroll_dismisses', {
      pass: Boolean(right.opened && closed),
      hard: true,
      method: right.method,
      scroll: scrolled,
      closed: Boolean(closed),
    });
  } catch (error) {
    recordError('gallery_scroll_dismisses', error);
    recordCheck('gallery_scroll_dismisses', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 9. Modal context menu sits above the viewer; Escape is isolated.
  try {
    await dismissMenu().catch(() => {});
    await ensureGallery().catch(() => null);
    const modal = await openImageModal(validFilename || 'valid');
    const modalReady = modal.opened && modal.state && modal.state.mainDecoded;
    const stageRight = modalReady
      ? await rightClickModalStage()
      : { opened: false, method: 'modal-not-decoded' };
    let state = stageRight.state || (await menuState());
    const share = modalReady
      ? await openShareSubmenu({ focusFirst: true })
      : { opened: false, method: 'modal-not-ready', state };
    state = share.state || (await menuState());
    const shotFile = await capture('04-modal-context-menu-dark');
    const zIndex = Number.parseInt(state.mainZIndex, 10);
    const menuAbove = Boolean(
      state.mainVisible && Number.isFinite(zIndex) && zIndex >= 70,
    );
    const hudVisible = Boolean(
      state.closeButton &&
        state.closeButton.found &&
        state.closeButton.opacity !== '0',
    );
    const escape1 = await pressEscapeAndWait(async () => {
      const s = await menuState();
      const m = await modalState();
      return !s.submenuPresent && s.mainVisible && m.present;
    });
    const afterEscape1 = await menuState();
    const modalAfterEscape1 = await modalState();
    const escape2 = await pressEscapeAndWait(async () => {
      const s = await menuState();
      const m = await modalState();
      return !s.mainPresent && m.present;
    });
    const afterEscape2 = await menuState();
    const modalAfterEscape2 = await modalState();
    recordCheck('modal_menu_above_dialog_and_escape_isolated', {
      pass: Boolean(
        modalReady &&
          stageRight.opened &&
          state.mainVisible &&
          menuAbove &&
          hudVisible &&
          share.opened &&
          escape1.ok &&
          afterEscape1.mainVisible &&
          modalAfterEscape1.present &&
          escape2.ok &&
          !afterEscape2.mainPresent &&
          modalAfterEscape2.present,
      ),
      hard: true,
      openMethod: modal.method,
      cardLabel: modal.cardLabel,
      decoded: modal.state,
      rightMethod: stageRight.method,
      shareMethod: share.method,
      zIndex: state.mainZIndex,
      menuAboveDialog: menuAbove,
      closeButton: state.closeButton,
      hudVisible,
      escape1Methods: escape1.methods,
      escape2Methods: escape2.methods,
      afterEscape1: {
        mainVisible: afterEscape1.mainVisible,
        submenuPresent: afterEscape1.submenuPresent,
      },
      modalStillOpenAfterEscape1: modalAfterEscape1.present,
      modalStillOpenAfterEscape2: modalAfterEscape2.present,
      screenshot: shotFile ? path.basename(shotFile) : null,
    });
  } catch (error) {
    recordError('modal_menu_above_dialog_and_escape_isolated', error);
    recordCheck('modal_menu_above_dialog_and_escape_isolated', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 10. Info Panel context-menu passthrough inside the modal.
  try {
    const ensured = await ensureModalOpen();
    await dismissMenu().catch(() => {});
    await pressKeys(driver, 'i', 1);
    await sleep(300);
    const panelWaited = await pollUntil(
      async () => {
        const s = await modalState();
        return s.panelVisible && s.infoHeadingText === 'Info' ? s : null;
      },
      6000,
      200,
    );
    const dispatched = await driver.executeScript(`return (() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Image preview"]');
      if (!dialog) return { found: false };
      const panel = dialog.querySelector('div.w-72');
      const heading = panel ? panel.querySelector('h3') : null;
      if (!heading) return { found: false };
      const r = heading.getBoundingClientRect();
      const ev = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
        button: 2,
      });
      heading.dispatchEvent(ev);
      return {
        found: true,
        text: (heading.innerText || heading.textContent || '').trim(),
        defaultPrevented: ev.defaultPrevented,
      };
    })()`);
    await sleep(400);
    const after = await menuState();
    await pressKeys(driver, 'i', 1).catch(() => {});
    await sleep(400);
    const panelClosed = await pollUntil(
      async () => {
        const s = await modalState();
        return !s.panelVisible ? s : null;
      },
      4000,
      200,
    );
    recordCheck('modal_info_panel_passthrough', {
      pass: Boolean(
        ensured.opened &&
          panelWaited.value &&
          dispatched &&
          dispatched.found === true &&
          dispatched.defaultPrevented === false &&
          !after.mainPresent,
      ),
      hard: true,
      ensureMethod: ensured.method,
      panel: panelWaited.value,
      dispatched,
      menuOpened: after.mainPresent,
      infoPanelClosedAfterToggle: Boolean(panelClosed.value),
    });
  } catch (error) {
    recordError('modal_info_panel_passthrough', error);
    recordCheck('modal_info_panel_passthrough', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 11. Modal Copy Image succeeds without an error toast.
  try {
    const ensured = await ensureModalOpen();
    await dismissMenu().catch(() => {});
    const right = await rightClickModalStage();
    const share = await openShareSubmenu({ focusFirst: true });
    const click = await clickMenuAction('copy-image');
    const afterClickMenu = await menuState();
    const toast = await waitForToast('Image copied', 6000);
    const clipboardTargets = await waitForClipboardTargets(
      (targets) => targets.includes('image/png'),
      3000,
    );
    recordCheck('modal_copy_image_no_error', {
      pass: Boolean(
        ensured.opened &&
          right.opened &&
          share.opened &&
          click.clicked &&
          click.hitOk &&
          toast.found &&
          !toast.couldntSeen &&
          clipboardTargets.ok &&
          clipboardTargets.targets.includes('image/png'),
      ),
      hard: true,
      ensureMethod: ensured.method,
      rightMethod: right.method,
      shareMethod: share.method,
      clickMethod: click.method,
      clickHitOk: click.hitOk,
      clickHitTag: click.hitTag,
      clickRect: click.rect,
      afterClickMenuVisible: afterClickMenu.mainVisible,
      toast,
      targets: clipboardTargets.targets,
    });
  } catch (error) {
    recordError('modal_copy_image_no_error', error);
    recordCheck('modal_copy_image_no_error', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 12. Modal Copy File succeeds; Escape then closes the modal.
  try {
    const ensured = await ensureModalOpen();
    await dismissMenu().catch(() => {});
    const right = await rightClickModalStage();
    const share = await openShareSubmenu({ focusFirst: true });
    const click = await clickMenuAction('copy-file');
    const toast = await waitForToast('File copied', 6000);
    const clipboardTargets = await waitForClipboardTargets(
      (targets) => targets.includes('text/uri-list'),
      3000,
    );
    const expectedFilename = modalFilename || validFilename;
    const uriListMatches = (value) => {
      if (!value || !expectedFilename) return false;
      let decoded = value;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        // Keep the raw value when it is not valid percent-encoding.
      }
      return (
        decoded.includes(expectedFilename) ||
        value.includes(expectedFilename) ||
        value.includes(encodeURIComponent(expectedFilename))
      );
    };
    const uriListWaited = await pollUntil(
      async () => {
        const result = await readClipboardUriList();
        return result.ok && uriListMatches(result.value) ? result : null;
      },
      3000,
      200,
    );
    const uriListResult = uriListWaited.value || (await readClipboardUriList());
    const uriListOk = Boolean(
      uriListResult.ok && uriListMatches(uriListResult.value),
    );
    const escapeClose = await pressEscapeAndWait(async () => {
      const m = await modalState();
      return !m.present;
    }, 5000);
    const modalGone = await modalState();
    recordCheck('modal_copy_file_no_error', {
      pass: Boolean(
        ensured.opened &&
          right.opened &&
          share.opened &&
          click.clicked &&
          click.hitOk &&
          toast.found &&
          !toast.couldntSeen &&
          clipboardTargets.ok &&
          clipboardTargets.targets.includes('text/uri-list') &&
          uriListOk &&
          escapeClose.ok &&
          !modalGone.present,
      ),
      hard: true,
      ensureMethod: ensured.method,
      rightMethod: right.method,
      shareMethod: share.method,
      clickMethod: click.method,
      clickHitOk: click.hitOk,
      clickHitTag: click.hitTag,
      clickRect: click.rect,
      toast,
      targets: clipboardTargets.targets,
      uriList: uriListResult.value,
      escapeMethods: escapeClose.methods,
      modalPresentAfterEscape: modalGone.present,
    });
  } catch (error) {
    recordError('modal_copy_file_no_error', error);
    recordCheck('modal_copy_file_no_error', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 13. Picks: Current folder and All folders both open the menu.
  try {
    await dismissMenu().catch(() => {});
    const gallery = await ensureGallery().catch(() => null);
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid gridcard to pick');
    const pickedFilename = card.label;
    validFilename = pickedFilename;
    await driver
      .executeScript('arguments[0].focus();', card.el)
      .catch(() => {});
    await sleep(250);
    await pressKeys(driver, 'p', 1);
    const pickedWaited = await pollUntil(
      async () => {
        const snap = await snapshot(driver).catch(() => null);
        if (snap && snap.picked === 1) return snap;
        const state = await toastState();
        return state.regionText && /\b1 picked\b/.test(state.regionText)
          ? snap
          : null;
      },
      8000,
      250,
    );
    await clickHref(driver, '/picks');
    await sleep(800);
    await waitForGridReady(30000).catch(() => null);
    const scopePressed = await driver
      .executeScript(
        'return [...document.querySelectorAll("button")].map((b) => ({ text: (b.innerText || b.textContent || "").trim().replace(/\\s+/g, " "), pressed: b.getAttribute("aria-pressed") }));',
      )
      .catch(() => []);
    const currentBtn = (scopePressed || []).find((b) =>
      String(b.text || '').startsWith('Current folder'),
    );
    if (!currentBtn || currentBtn.pressed !== 'true') {
      await clickText(driver, 'Current folder').catch(async () => {
        await driver.executeScript(
          'const b = [...document.querySelectorAll("button")].find((el) => (el.innerText || "").trim().startsWith("Current folder")); if (b) b.click();',
        );
      });
      await sleep(600);
      await waitForGridReady(30000).catch(() => null);
    }
    const currentCard = await locateCard(pickedFilename).catch(() => null);
    const currentRight = currentCard
      ? await rightClickElement(currentCard.el)
      : { opened: false, method: 'picked-card-not-found-in-current' };
    const currentState = currentRight.state || (await menuState());
    const currentOk = Boolean(
      currentRight.opened &&
        currentState.mainPresent &&
        currentState.mainLabel === 'Photo actions',
    );
    const currentEscape = await pressEscapeAndWait(async () => {
      const s = await menuState();
      return !s.mainPresent;
    });
    await clickText(driver, 'All folders').catch(async () => {
      await driver.executeScript(
        'const b = [...document.querySelectorAll("button")].find((el) => (el.innerText || "").trim().startsWith("All folders")); if (b) b.click();',
      );
    });
    await sleep(600);
    await waitForGridReady(30000).catch(() => null);
    const allCard = await locateCard(pickedFilename).catch(() => null);
    const allRight = allCard
      ? await rightClickElement(allCard.el)
      : { opened: false, method: 'picked-card-not-found-in-all' };
    const allShare = allRight.opened
      ? await openShareSubmenu({ focusFirst: true })
      : { opened: false, method: 'no-menu-in-all', state: await menuState() };
    const allState = allShare.state || (await menuState());
    const shotFile = await capture('05-picks-all-folders-context-menu-dark');
    await dismissMenu().catch(() => {});
    recordCheck('picks_current_and_all_folders', {
      pass: Boolean(
        gallery &&
          pickedWaited.value &&
          currentOk &&
          currentEscape.ok &&
          allRight.opened &&
          allState.mainVisible &&
          allShare.opened,
      ),
      hard: true,
      pickedFilename,
      pickedWaitedMs: pickedWaited.waitedMs,
      pickedSnap: pickedWaited.value,
      currentScopeButton: currentBtn || null,
      currentFolder: {
        method: currentRight.method,
        opened: currentRight.opened,
        mainLabel: currentState.mainLabel,
        escapeMethods: currentEscape.methods,
      },
      allFolders: {
        method: allRight.method,
        opened: allRight.opened,
        shareMethod: allShare.method,
        submenuVisible: allState.submenuVisible,
      },
      screenshot: shotFile ? path.basename(shotFile) : null,
    });
  } catch (error) {
    recordError('picks_current_and_all_folders', error);
    recordCheck('picks_current_and_all_folders', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }

  // 14. Light-theme parity shot on the gallery.
  try {
    await dismissMenu().catch(() => {});
    const pathname = await currentPathname();
    if (pathname !== '/') {
      await clickHref(driver, '/');
      await sleep(600);
    }
    await driver.executeScript("localStorage.setItem('theme', 'light');");
    await driver.navigate().refresh();
    await sleep(1200);
    await installObservers(driver);
    const openedLight = await openFolder(driver, FOLDER);
    const gridLight = await waitForGridReady(60000);
    const isDark = await driver.executeScript(
      "return document.documentElement.classList.contains('dark');",
    );
    const card = await locateCard('valid');
    if (!card) throw new Error('no valid card in light theme');
    const right = await rightClickElement(card.el);
    const share = await openShareSubmenu({ focusFirst: true });
    const state = share.state || (await menuState());
    const shotFile = await capture('06-gallery-context-menu-light');
    await dismissMenu().catch(() => {});
    recordCheck('light_theme_parity_shot', {
      pass: Boolean(
        gridLight.ready &&
          isDark === false &&
          right.opened &&
          state.mainVisible &&
          share.opened,
      ),
      hard: true,
      openHow: openedLight.how,
      gridReady: gridLight.ready,
      isDark,
      darkClassAbsent: isDark === false,
      rightMethod: right.method,
      shareMethod: share.method,
      submenuVisible: state.submenuVisible,
      screenshot: shotFile ? path.basename(shotFile) : null,
    });
  } catch (error) {
    recordError('light_theme_parity_shot', error);
    recordCheck('light_theme_parity_shot', {
      pass: false,
      hard: true,
      error: errorMessage(error),
    });
    await dismissMenu().catch(() => {});
  }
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
  await sleep(500);
  try {
    appLogInfo = scanAppLogs();
    panicLines = appLogInfo.panicLines || [];
  } catch (error) {
    recordError('scan-app-logs', error);
    appLogInfo = {
      xdgRoot: OUT ? path.join(OUT, 'xdg') : null,
      filesScanned: [],
      totalLines: 0,
      panicCount: 0,
      panicLines: [],
    };
    panicLines = [];
  }
  if (!checks.no_app_panics) {
    recordCheck('no_app_panics', {
      pass: Boolean(appLogInfo && appLogInfo.panicCount === 0),
      hard: true,
      xdgRoot: appLogInfo ? appLogInfo.xdgRoot : null,
      filesScanned: appLogInfo ? appLogInfo.filesScanned : [],
      totalLogLines: appLogInfo ? appLogInfo.totalLines : 0,
      panicCount: appLogInfo ? appLogInfo.panicCount : 0,
      panicLines: panicLines.slice(0, 20),
    });
  }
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
    `FAIL context-menu-review fatal=${fatalError ? fatalError.message : 'none'} ` +
      `hardFailures=${hardFailures.join(',') || 'none'}`,
  );
  process.exitCode = 1;
} else {
  console.log('PASS context-menu-review');
}
