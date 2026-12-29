/**
 * Deterministic UI/UX screenshot capture for manual review.
 *
 * Reuses the harness in ./lib.mjs (same driver, isolated XDG profile, and
 * screenshot helpers as smoke.mjs / run-all.mjs). Browsing is read-only:
 * cull marks are written only to the isolated XDG database, and the export
 * and clear-confirmation modals are only ever dismissed with Cancel/Escape
 * -- no export copy/move/delete and no clear-confirm is ever executed.
 *
 * Captures up to 33 deterministic shots (01-25 light, 26-33 dark; 16 needs
 * LIXA_NESTED_FOLDER), each tagged with a manifest `group`:
 * "light-core" | "light-states" | "dark-parity".
 *
 *   LIXA_BIN=... LIXA_LAUNCHER=... LIXA_FOLDER=... LIXA_OUT=... \
 *   LIXA_THEME=both node scenarios/ui-review.mjs
 *
 * Prefer ./e2e/ui-review.sh, which sets up Xvfb/tauri-driver and the
 * environment variables for this scenario.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
  snapshot,
  waitForGrid,
  writeEnv,
} from './lib.mjs';

const BIN = process.env.LIXA_BIN;
const LAUNCHER = process.env.LIXA_LAUNCHER;
const FOLDER = process.env.LIXA_FOLDER;
const OUT = process.env.LIXA_OUT;
const ENV_FILE = process.env.LIXA_E2E_ENV || '/tmp/lixa-e2e-ui-review.env';
const SCENARIO_FILE = process.env.LIXA_SCENARIO_FILE || null;
const THEME_MODE = (process.env.LIXA_THEME || 'both').toLowerCase();
const VIEWPORT = process.env.LIXA_VIEWPORT || '1440x900';
const NESTED_FOLDER = process.env.LIXA_NESTED_FOLDER || '';
const LOG_FILE = OUT ? path.join(OUT, 'ui-review.log') : null;

const screenshots = [];
const errors = [];

function recordError(step, error) {
  const message = error instanceof Error ? error.message : String(error);
  errors.push({ step, message, timestamp: new Date().toISOString() });
  console.warn(`WARN ${step}: ${message}`);
}

async function tryStep(step, fn) {
  try {
    return await fn();
  } catch (error) {
    recordError(step, error);
    return undefined;
  }
}

function writeManifest() {
  if (!OUT) return null;
  fs.mkdirSync(OUT, { recursive: true });
  const manifest = {
    generatedAt: new Date().toISOString(),
    bin: BIN || null,
    folder: FOLDER || null,
    nestedFolder: NESTED_FOLDER || null,
    themeMode: THEME_MODE,
    viewport: VIEWPORT,
    screenshots,
    errors,
  };
  const file = path.join(OUT, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  return file;
}

async function capture(driver, name, route, theme, note, group) {
  if (SCENARIO_FILE) setScenario(SCENARIO_FILE, name);
  let snap = null;
  try {
    snap = await snapshot(driver);
  } catch (error) {
    recordError(name, error);
  }
  const file = path.join(OUT, 'screenshots', `${name}.png`);
  try {
    await shot(driver, file);
  } catch (error) {
    recordError(name, error);
    return null;
  }
  // shot() also writes a *-root.png full-screen grab when DISPLAY is set;
  // record rootFile only when that file is actually on disk.
  const rootAbs = file.replace(/\.png$/, '-root.png');
  const actualTheme = snap ? (snap.dark ? 'dark' : 'light') : null;
  const entry = {
    name,
    file: path.relative(OUT, file),
    ...(fs.existsSync(rootAbs)
      ? { rootFile: path.relative(OUT, rootAbs) }
      : {}),
    route,
    theme,
    actualTheme,
    group: group || null,
    note,
    snapshot: snap,
    timestamp: new Date().toISOString(),
  };
  screenshots.push(entry);
  if (actualTheme && actualTheme !== theme) {
    recordError(
      name,
      new Error(
        `theme mismatch for ${name}: intended theme=${theme} ` +
          `actualTheme=${actualTheme} snapshot.dark=${snap.dark}`,
      ),
    );
  }
  console.log(
    `SHOT ${name} ${entry.file} route=${route} theme=${theme} ` +
      `actualTheme=${actualTheme}`,
  );
  return entry;
}

async function currentPath(driver) {
  try {
    return await driver.executeScript('return location.pathname');
  } catch {
    return null;
  }
}

async function waitForPath(driver, wanted, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await currentPath(driver)) === wanted) return true;
    await sleep(150);
  }
  return (await currentPath(driver)) === wanted;
}

async function waitForCondition(driver, script, wanted, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await driver.executeScript(script);
      if (value === wanted) return true;
    } catch {
      // Page may still be navigating.
    }
    await sleep(100);
  }
  return false;
}

async function waitForElement(driver, locator, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await driver.findElements(locator).catch(() => []);
    if (found.length) return found[0];
    await sleep(200);
  }
  return null;
}

async function waitForVisibleElement(driver, locator, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await driver.findElements(locator).catch(() => []);
    for (const el of found) {
      try {
        if (await el.isDisplayed()) return el;
      } catch {
        // Stale element; keep polling.
      }
    }
    await sleep(200);
  }
  return null;
}

function buttonByText(text) {
  return By.xpath(`//button[contains(normalize-space(.), '${text}')]`);
}

async function collectRouteDiagnostics(driver, href) {
  try {
    return await driver.executeScript(`
      return (() => {
        const link = document.querySelector('a[href="${href}"]');
        let rect = null;
        let atPoint = null;
        if (link) {
          const r = link.getBoundingClientRect();
          rect = {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            top: r.top,
            left: r.left,
            right: r.right,
            bottom: r.bottom,
          };
          const el = document.elementFromPoint(
            r.left + r.width / 2,
            r.top + r.height / 2,
          );
          atPoint = el
            ? {
                tag: el.tagName,
                className: String(el.className || '').slice(0, 200),
                outerHTML: el.outerHTML
                  ? el.outerHTML.slice(0, 300)
                  : null,
                isLink: el === link,
              }
            : null;
        }
        const active = document.activeElement;
        return {
          href: location.href,
          pathname: location.pathname,
          bodyStylePointerEvents: document.body
            ? document.body.style.pointerEvents
            : null,
          computedBodyPointerEvents: document.body
            ? getComputedStyle(document.body).pointerEvents
            : null,
          linkFound: Boolean(link),
          linkRect: rect,
          elementFromPoint: atPoint,
          activeElementTag: active ? active.tagName : null,
          activeElementClass: active
            ? String(active.className || '').slice(0, 200)
            : null,
          dialogs: document.querySelectorAll('[role="dialog"]').length,
        };
      })()
    `);
  } catch (error) {
    return { href, diagnosticsError: String(error) };
  }
}

async function tryGoRouteFallbacks(driver, href) {
  // 1) JS click bypasses any pointer-events hit-testing problem.
  try {
    const links = await driver.findElements(By.css(`a[href="${href}"]`));
    if (links.length) {
      await driver.executeScript('arguments[0].click();', links[0]);
      if (await waitForPath(driver, href, 5000)) {
        return 'executeScript link.click()';
      }
    }
  } catch {
    // Try the next fallback.
  }
  // 2) Full navigation via location.href.
  try {
    await driver.executeScript('location.href = arguments[0];', href);
    if (await waitForPath(driver, href, 8000)) {
      return 'location.href navigation';
    }
  } catch {
    // Try the next fallback.
  }
  // 3) Go Home first (clears dialog/modal state), then click the link.
  try {
    await goHomeClear(driver);
    const links = await driver.findElements(By.css(`a[href="${href}"]`));
    if (links.length) {
      await links[0].click();
      if (await waitForPath(driver, href, 5000)) {
        return 'goHomeClear + link click';
      }
    }
  } catch {
    // No fallback left.
  }
  return null;
}

async function goRoute(driver, href) {
  if ((await currentPath(driver)) === href) return;
  const links = await driver.findElements(By.css(`a[href="${href}"]`));
  if (links.length) {
    await links[0].click();
  } else {
    await clickHref(driver, href);
  }
  if (await waitForPath(driver, href, 5000)) {
    await sleep(300);
    return;
  }
  const diagnostics = await collectRouteDiagnostics(driver, href);
  recordError(
    `goRoute:${href}`,
    new Error(
      `link click to ${href} did not change location.pathname ` +
        `within 5s; diagnostics=${JSON.stringify(diagnostics)}`,
    ),
  );
  const fallback = await tryGoRouteFallbacks(driver, href);
  if (fallback) {
    recordError(
      `goRoute:${href}`,
      `fallback succeeded for ${href} via ${fallback}`,
    );
    await sleep(300);
    return;
  }
  throw new Error(`route did not become ${href}`);
}

async function goPicks(driver) {
  try {
    await goRoute(driver, '/picks');
    return '/picks';
  } catch (goRouteError) {
    const links = await driver.findElements(By.css('a[href="/favourites"]'));
    if (links.length) {
      await links[0].click();
      const arrived =
        (await waitForPath(driver, '/picks', 5000)) ||
        (await waitForPath(driver, '/favourites', 2000));
      if (arrived) return '/favourites';
    }
    throw goRouteError;
  }
}

async function goHomeClear(driver) {
  for (const title of ['Go to Home', 'Go to Home/Landing']) {
    const buttons = await driver.findElements(
      By.css(`button[title="${title}"]`),
    );
    if (buttons.length) {
      await buttons[0].click();
      await sleep(600);
      return;
    }
  }
  await clickHref(driver, '/');
  await sleep(600);
}

async function setTheme(driver, theme) {
  await openSettingsSection(driver, 'Appearance');
  const label = theme === 'dark' ? 'Dark' : 'Light';
  const button = await waitForElement(driver, buttonByText(label), 10000);
  if (button) {
    await button.click();
  } else {
    await clickText(driver, label);
  }
  const applied = await waitForCondition(
    driver,
    'return document.documentElement.classList.contains("dark")',
    theme === 'dark',
    5000,
  );
  if (!applied) throw new Error(`theme did not switch to ${theme}`);
  await sleep(200);
}

// A fresh profile has no stored theme, so the app follows the system
// preference (dark under Xvfb here). Pin the requested theme in
// localStorage and refresh (same pattern as seedRecents in lib.mjs), then
// verify the .dark class. The real Light/Dark buttons in /settings are
// still clicked by setTheme() for shots 22/26.
async function ensureThemeAtStart(driver, theme) {
  const wantDark = theme === 'dark';
  await driver.executeScript(
    'localStorage.setItem("theme", arguments[0]);',
    theme,
  );
  await driver.navigate().refresh();
  await sleep(800);
  await installObservers(driver);
  const applied = await waitForCondition(
    driver,
    'return document.documentElement.classList.contains("dark")',
    wantDark,
    5000,
  );
  if (!applied) {
    throw new Error(
      `localStorage theme=${theme} did not apply ` +
        `(dark=${wantDark}) after refresh`,
    );
  }
}

async function openFolderAndWait(
  driver,
  { fatal = true, folder = FOLDER } = {},
) {
  const opened = await openFolder(driver, folder);
  const timing = await waitForGrid(driver, 90000);
  const snap = timing.snap;
  console.log(
    'OPEN',
    JSON.stringify({
      folder,
      how: opened.how,
      interactMs: opened.interactMs,
      gridMs: timing.gridMs,
      firstThumbMs: timing.firstThumbMs,
      visibleMs: timing.visibleMs,
      snap,
    }),
  );
  if (!snap || (!snap.cells && !snap.emptyFolder)) {
    const error = new Error(
      `folder failed to open (0 cells, not an empty folder): ${folder}`,
    );
    if (fatal) throw error;
    recordError('open-folder', error);
  }
  return timing;
}

async function waitForViewer(driver, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dialogs = await driver
      .findElements(By.css('[role="dialog"]'))
      .catch(() => []);
    if (dialogs.length) return true;
    await sleep(200);
  }
  return false;
}

// Wait until a visible img inside the open dialog has actually decoded.
// Records a manifest warning on timeout (e.g. a lingering spinner) but
// never throws/hangs, so the following screenshot is still taken.
async function waitForDecodedImageInDialog(driver, step, timeoutMs = 8000) {
  const decoded = await waitForCondition(
    driver,
    `return (() => {
      const dialog = document.querySelector('[role="dialog"]');
      if (!dialog) return false;
      return [...dialog.querySelectorAll('img')].some(
        (img) =>
          img.complete &&
          img.naturalWidth > 0 &&
          img.getBoundingClientRect().width > 0,
      );
    })()`,
    true,
    timeoutMs,
  );
  if (!decoded) {
    recordError(
      step,
      new Error(
        `no decoded image inside [role="dialog"] within ${timeoutMs}ms ` +
          '(viewer/slideshow may still be showing a spinner)',
      ),
    );
  }
  return decoded;
}

async function openViewer(driver) {
  await pressKeys(driver, Key.ENTER, 1);
  await sleep(1000);
  if (!(await waitForViewer(driver, 1500))) {
    const cells = await driver.findElements(By.css('[role="gridcell"]'));
    if (cells.length) {
      await cells[0].click();
    } else {
      const imgs = await driver.findElements(By.css('main img'));
      if (imgs.length) await imgs[0].click();
    }
    await sleep(1000);
    if (!(await waitForViewer(driver, 5000))) {
      throw new Error('viewer dialog did not appear');
    }
  }
  await waitForDecodedImageInDialog(driver, 'openViewer', 8000);
  await sleep(200);
}

async function toggleInfo(driver) {
  try {
    await pressKeys(driver, 'i', 1);
  } catch (error) {
    const buttons = await driver.findElements(
      By.css('button[title*="Toggle info" i]'),
    );
    if (!buttons.length) throw error;
    await buttons[0].click();
  }
  await sleep(400);
}

async function dialogState(driver) {
  try {
    return await driver.executeScript(`return {
      dialogs: document.querySelectorAll('[role="dialog"]').length,
      bodyPointerEvents: document.body
        ? document.body.style.pointerEvents
        : null,
      pointerEvents: document.body
        ? getComputedStyle(document.body).pointerEvents
        : null,
      href: location.href,
    }`);
  } catch {
    return null;
  }
}

async function waitForNoDialog(driver, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await dialogState(driver);
    if (state && state.dialogs === 0 && state.pointerEvents !== 'none') {
      return true;
    }
    await sleep(150);
  }
  const state = await dialogState(driver);
  return Boolean(
    state && state.dialogs === 0 && state.pointerEvents !== 'none',
  );
}

async function tryClickCancel(driver) {
  const cancel = await waitForElement(driver, buttonByText('Cancel'), 3000);
  if (!cancel) return false;
  await cancel.click();
  await sleep(300);
  return true;
}

async function closeWithEscape(driver) {
  await pressKeys(driver, Key.ESCAPE, 1);
  await sleep(300);
  if (await waitForNoDialog(driver, 4000)) return;
  const state = await dialogState(driver);
  throw new Error(
    'dialog still present or body pointerEvents="none" after Escape' +
      (state ? `; state=${JSON.stringify(state)}` : ''),
  );
}

// Dismiss a modal via its Cancel button (never a confirm/copy/move
// button); fall back to Escape. Throws only if the dialog survives both.
async function dismissDialogWithCancel(driver) {
  if (await tryClickCancel(driver)) {
    if (await waitForNoDialog(driver, 4000)) return;
  }
  await pressKeys(driver, Key.ESCAPE, 1);
  await sleep(300);
  if (await waitForNoDialog(driver, 4000)) return;
  const state = await dialogState(driver);
  throw new Error(
    'dialog still present after Cancel/Escape' +
      (state ? `; state=${JSON.stringify(state)}` : ''),
  );
}

async function openExportModal(driver) {
  let button = await waitForElement(
    driver,
    buttonByText('Export picks'),
    10000,
  );
  if (!button) {
    button = await waitForElement(driver, buttonByText('Export'), 5000);
  }
  if (!button) throw new Error('Export picks button not found');
  await button.click();
  await sleep(400);
}

async function openSettingsSection(driver, label) {
  await goRoute(driver, '/settings');
  await sleep(300);
  const button = await waitForElement(
    driver,
    By.xpath(`//nav//button[contains(normalize-space(.), '${label}')]`),
    10000,
  );
  if (button) {
    await button.click();
  } else {
    await clickText(driver, label);
  }
  await sleep(300);
}

// Poll (re-finding the element each time, since ControlBar re-renders
// on state change) until some element matching locator reports
// aria-pressed === wanted.
async function waitForAriaPressed(driver, locator, wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await driver.findElements(locator).catch(() => []);
    for (const el of found) {
      try {
        if ((await el.getAttribute('aria-pressed')) === wanted) {
          return true;
        }
      } catch {
        // Stale element; keep polling.
      }
    }
    await sleep(150);
  }
  return false;
}

// ControlBar sits in a data-tauri-drag-region and its native WebDriver
// clicks can lag or miss, so verify aria-pressed after clicking and fall
// back to a JS click (recording a warning, same pattern as goRoute).
async function clickCullFilter(driver, label) {
  const locator = By.xpath(
    `//*[@aria-label='Cull filter']//button[normalize-space(.)='${label}']`,
  );
  const button = await waitForElement(driver, locator, 10000);
  if (!button) throw new Error(`cull filter button "${label}" not found`);
  try {
    await button.click();
  } catch (error) {
    recordError(
      `clickCullFilter:${label}`,
      new Error(
        `native click failed (${error instanceof Error ? error.message : String(error)}); ` +
          'falling back to executeScript click',
      ),
    );
    await driver.executeScript('arguments[0].click();', button);
  }
  if (!(await waitForAriaPressed(driver, locator, 'true', 2000))) {
    recordError(
      `clickCullFilter:${label}`,
      new Error(
        `native click did not set aria-pressed="true" for "${label}" ` +
          'within 2s; falling back to executeScript click',
      ),
    );
    const fresh = await driver.findElements(locator).catch(() => []);
    await driver.executeScript('arguments[0].click();', fresh[0] || button);
    if (!(await waitForAriaPressed(driver, locator, 'true', 3000))) {
      throw new Error(
        `cull filter "${label}" still not aria-pressed="true" ` +
          'after executeScript click fallback',
      );
    }
  }
  await sleep(300);
}

async function ensureCullFilter(driver, label) {
  const locator = By.xpath(
    `//*[@aria-label='Cull filter']//button[normalize-space(.)='${label}']`,
  );
  if (await waitForAriaPressed(driver, locator, 'true', 800)) return;
  await clickCullFilter(driver, label);
}

async function viewOptionsState(driver) {
  try {
    return await driver.executeScript(`return (() => {
      const btn = document.querySelector(
        'button[aria-label="View options"]',
      );
      const region = document.querySelector(
        'div[role="region"][aria-label="View options"]',
      );
      return {
        expanded: btn ? btn.getAttribute('aria-expanded') : null,
        regionPresent: Boolean(region),
      };
    })()`);
  } catch {
    return { expanded: null, regionPresent: false };
  }
}

function viewOptionsMatches(state, wantOpen) {
  return wantOpen
    ? state.expanded === 'true' && state.regionPresent
    : state.expanded === 'false' && !state.regionPresent;
}

async function waitForViewOptionsState(driver, wantOpen, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (viewOptionsMatches(await viewOptionsState(driver), wantOpen)) {
      return true;
    }
    await sleep(150);
  }
  return viewOptionsMatches(await viewOptionsState(driver), wantOpen);
}

async function isViewOptionsOpen(driver) {
  return viewOptionsMatches(await viewOptionsState(driver), true);
}

// Same native-click lag/miss risk as the cull filter (drag-region bar):
// verify aria-expanded + region presence after clicking, and fall back
// to a JS click with a recorded warning if the state does not toggle.
async function setViewOptions(driver, wantOpen) {
  const step = `viewOptions:${wantOpen ? 'open' : 'close'}`;
  if (await waitForViewOptionsState(driver, wantOpen, 0)) return;
  const button = await waitForElement(
    driver,
    By.css('button[aria-label="View options"]'),
    10000,
  );
  if (!button) throw new Error('View options button not found');
  try {
    await button.click();
  } catch (error) {
    recordError(
      step,
      new Error(
        `native click failed (${error instanceof Error ? error.message : String(error)}); ` +
          'falling back to executeScript click',
      ),
    );
    await driver.executeScript('arguments[0].click();', button);
  }
  if (!(await waitForViewOptionsState(driver, wantOpen, 2000))) {
    const state = await viewOptionsState(driver);
    recordError(
      step,
      new Error(
        `native click did not ${wantOpen ? 'open' : 'close'} View options ` +
          `within 2s (state=${JSON.stringify(state)}); ` +
          'falling back to executeScript click',
      ),
    );
    const fresh = await waitForElement(
      driver,
      By.css('button[aria-label="View options"]'),
      5000,
    );
    await driver.executeScript('arguments[0].click();', fresh || button);
    if (!(await waitForViewOptionsState(driver, wantOpen, 3000))) {
      const after = await viewOptionsState(driver);
      throw new Error(
        `View options did not reach ${wantOpen ? 'open' : 'closed'} ` +
          `state after executeScript click fallback (state=${JSON.stringify(after)})`,
      );
    }
  }
}

async function openViewOptions(driver) {
  await setViewOptions(driver, true);
}

async function closeViewOptions(driver) {
  await setViewOptions(driver, false);
}

async function setFrame(driver, label) {
  const locator = By.xpath(
    `//*[@aria-label='Thumbnail framing']//button[normalize-space(.)='${label}']`,
  );
  const button = await waitForElement(driver, locator, 10000);
  if (!button) throw new Error(`frame button "${label}" not found`);
  try {
    await button.click();
  } catch (error) {
    recordError(
      `setFrame:${label}`,
      new Error(
        `native click failed (${error instanceof Error ? error.message : String(error)}); ` +
          'falling back to executeScript click',
      ),
    );
    await driver.executeScript('arguments[0].click();', button);
  }
  if (!(await waitForAriaPressed(driver, locator, 'true', 2000))) {
    recordError(
      `setFrame:${label}`,
      new Error(
        `native click did not set aria-pressed="true" for frame "${label}" ` +
          'within 2s; falling back to executeScript click',
      ),
    );
    const fresh = await driver.findElements(locator).catch(() => []);
    await driver.executeScript('arguments[0].click();', fresh[0] || button);
    if (!(await waitForAriaPressed(driver, locator, 'true', 3000))) {
      throw new Error(
        `frame "${label}" still not aria-pressed="true" ` +
          'after executeScript click fallback',
      );
    }
  }
  await sleep(300);
}

async function toggleSidebar(driver) {
  const button = await waitForVisibleElement(
    driver,
    By.css('button[aria-label="Toggle sidebar"]'),
    10000,
  );
  if (!button) throw new Error('Toggle sidebar button not found');
  await button.click();
  await sleep(600);
}

async function shortcutOverlayVisible(driver) {
  const found = await driver
    .findElements(By.css('[aria-labelledby="shortcut-overlay-title"]'))
    .catch(() => []);
  return found.length > 0;
}

async function waitForShortcutOverlay(driver, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await shortcutOverlayVisible(driver)) return true;
    await sleep(200);
  }
  return shortcutOverlayVisible(driver);
}

async function waitForShortcutOverlayGone(driver, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await shortcutOverlayVisible(driver))) return true;
    await sleep(200);
  }
  return !(await shortcutOverlayVisible(driver));
}

async function openShortcutOverlay(driver) {
  if (await shortcutOverlayVisible(driver)) return;
  await pressKeys(driver, '?', 1);
  await sleep(400);
  if (await waitForShortcutOverlay(driver, 2000)) return;
  await driver.actions().sendKeys(Key.chord(Key.SHIFT, '/')).perform();
  if (!(await waitForShortcutOverlay(driver, 5000))) {
    throw new Error(
      'shortcut overlay [aria-labelledby="shortcut-overlay-title"] ' +
        'did not appear after "?" / Shift+/',
    );
  }
}

async function closeShortcutOverlay(driver) {
  await pressKeys(driver, Key.ESCAPE, 1);
  await sleep(300);
  if (!(await waitForShortcutOverlayGone(driver, 4000))) {
    throw new Error('shortcut overlay did not disappear after Escape');
  }
}

async function openSlideshow(driver) {
  let opened = false;
  try {
    await openViewOptions(driver);
    const start = await waitForElement(
      driver,
      buttonByText('Start slideshow'),
      5000,
    );
    if (!start) throw new Error('Start slideshow button not found');
    await start.click();
    await sleep(600);
    opened = await waitForViewer(driver, 3000);
  } catch {
    opened = false;
  }
  if (!opened) {
    await pressKeys(driver, 's', 1);
    await sleep(600);
    if (!(await waitForViewer(driver, 5000))) {
      throw new Error('slideshow dialog did not appear');
    }
  }
  await waitForDecodedImageInDialog(driver, 'openSlideshow', 8000);
  await pressKeys(driver, ' ', 1);
  await sleep(300);
}

async function clickPicksScope(driver, label) {
  const button = await waitForElement(
    driver,
    By.xpath(
      `//*[@aria-label='Picks scope']//button[contains(normalize-space(.), '${label}')]`,
    ),
    10000,
  );
  if (!button) throw new Error(`picks scope button "${label}" not found`);
  await button.click();
  await sleep(300);
}

async function collectPicksDiagnostics(driver) {
  try {
    return await driver.executeScript(`return {
      href: location.href,
      text: (document.body ? document.body.innerText : '').slice(0, 600),
      scopePressed: [
        ...document.querySelectorAll(
          '[aria-label="Picks scope"] button',
        ),
      ].map((b) => ({
        text: (b.innerText || '').trim(),
        pressed: b.getAttribute('aria-pressed'),
      })),
      clearButtons: [...document.querySelectorAll('button')]
        .map((b) => (b.innerText || '').trim())
        .filter((t) => /clear/i.test(t)),
    }`);
  } catch (error) {
    return { diagnosticsError: String(error) };
  }
}

// Subfolder name rows inside the expanded sidebar-tree children
// (skipping Expand/Collapse chevrons and the C-nested root row itself,
// whose grid is the empty 0-photo root view). Falls back to subfolder
// rows rendered in <main> if the tree wrap is not available yet.
async function discoverSubfolderNames(driver) {
  try {
    return await driver.executeScript(`return (() => {
      const wanted = (el) =>
        (el.innerText || el.textContent || '').trim();
      const expand = document.querySelector(
        'button[aria-label="Expand"], button[aria-label="Collapse"]',
      );
      let names = [];
      if (expand) {
        const rootItem =
          expand.closest('div.flex.flex-col') || expand.parentElement;
        const wrap = rootItem
          ? [...rootItem.children].find(
              (el) =>
                el.classList &&
                el.className.toString().includes('border-l'),
            )
          : null;
        if (wrap) {
          names = [...wrap.querySelectorAll('button')]
            .filter(
              (b) =>
                !['Expand', 'Collapse'].includes(
                  b.getAttribute('aria-label'),
                ),
            )
            .map(wanted)
            .filter(Boolean);
        }
      }
      if (!names.length) {
        const main = document.querySelector('main');
        if (main) {
          names = [...main.querySelectorAll('button, a')]
            .map(wanted)
            .filter(
              (t) =>
                t &&
                !/open folder|export|settings|picks|home/i.test(t),
            );
        }
      }
      return [...new Set(names)];
    })()`);
  } catch {
    return [];
  }
}

async function clickSubfolderByName(driver, name) {
  try {
    return await driver.executeScript(`
      return (() => {
        const wantedName = ${JSON.stringify(name)};
        const wanted = (el) =>
          (el.innerText || el.textContent || '').trim();
        const expand = document.querySelector(
          'button[aria-label="Expand"], button[aria-label="Collapse"]',
        );
        if (expand) {
          const rootItem =
            expand.closest('div.flex.flex-col') ||
            expand.parentElement;
          const wrap = rootItem
            ? [...rootItem.children].find(
                (el) =>
                  el.classList &&
                  el.className.toString().includes('border-l'),
              )
            : null;
          if (wrap) {
            const btn = [...wrap.querySelectorAll('button')]
              .filter(
                (b) =>
                  !['Expand', 'Collapse'].includes(
                    b.getAttribute('aria-label'),
                  ),
              )
              .find((b) => wanted(b) === wantedName);
            if (btn) {
              btn.click();
              return true;
            }
          }
        }
        const main = document.querySelector('main');
        if (main) {
          const btn = [...main.querySelectorAll('button, a')].find(
            (b) => wanted(b) === wantedName,
          );
          if (btn) {
            btn.click();
            return true;
          }
        }
        return false;
      })()
    `);
  } catch {
    return false;
  }
}

// Enter the first subfolder (preferring shoot-01/shoot-03) whose grid
// actually has photos; log and move on from empty subfolders. Returns
// true once a subfolder with cells > 0 is open.
async function enterNestedSubfolderWithPhotos(driver) {
  let names = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    names = await discoverSubfolderNames(driver);
    if (names.length) break;
    await sleep(300);
  }
  if (!names.length) {
    recordError(
      '16-grid-nested-tree-light-subfolder',
      new Error('no subfolder rows appeared after expanding the C-nested tree'),
    );
    return false;
  }
  const preferred = ['shoot-01', 'shoot-03', 'shoot-02'];
  const ordered = [
    ...preferred.filter((name) => names.includes(name)),
    ...names.filter((name) => !preferred.includes(name)),
  ];
  for (const name of ordered) {
    if (!(await clickSubfolderByName(driver, name))) {
      recordError(
        '16-grid-nested-tree-light-subfolder',
        new Error(
          `subfolder "${name}" row not clickable; trying next subfolder`,
        ),
      );
      continue;
    }
    await sleep(500);
    // waitForGrid settles immediately on the stale empty-root view, so
    // first poll until the grid actually changes (cells > 0), treating
    // a sustained emptyFolder as a genuinely empty subfolder.
    let snap = null;
    let emptyStreakMs = 0;
    const subDeadline = Date.now() + 30000;
    while (Date.now() < subDeadline) {
      try {
        snap = await snapshot(driver);
      } catch {
        snap = null;
      }
      if (snap && snap.cells > 0 && !snap.emptyFolder) break;
      if (snap && snap.emptyFolder) {
        emptyStreakMs += 250;
        if (emptyStreakMs >= 4000) break;
      } else {
        emptyStreakMs = 0;
      }
      await sleep(250);
    }
    if (snap && snap.cells > 0 && !snap.emptyFolder) {
      await waitForGrid(driver, 30000);
      console.log(`NESTED subfolder entered: ${name} cells=${snap.cells}`);
      return true;
    }
    recordError(
      '16-grid-nested-tree-light-subfolder',
      new Error(
        `subfolder "${name}" had 0 cells ` +
          `(emptyFolder=${snap ? snap.emptyFolder : '?'}, ` +
          `cells=${snap ? snap.cells : '?'}); trying next subfolder`,
      ),
    );
  }
  return false;
}

async function lightPass(driver) {
  await tryStep('00-theme-light', () => ensureThemeAtStart(driver, 'light'));
  await capture(
    driver,
    '01-landing-empty-light',
    '/',
    'light',
    'First-run empty landing page, no recents (light)',
    'light-core',
  );

  // 02: picks empty state, before opening any folder.
  let picksRoute = '/picks';
  const resolvedEmptyPicks = await tryStep('02-picks-empty-light', async () => {
    picksRoute = await goPicks(driver);
    await sleep(800);
    return picksRoute;
  });
  if (resolvedEmptyPicks) picksRoute = resolvedEmptyPicks;
  await tryStep('02-picks-empty-light-verify', async () => {
    const ok = await waitForCondition(
      driver,
      'return document.body ? document.body.innerText.includes("No Picks Yet") : false',
      true,
      5000,
    );
    if (!ok) {
      throw new Error('"No Picks Yet" empty state not shown on /picks');
    }
  });
  await capture(
    driver,
    '02-picks-empty-light',
    picksRoute,
    'light',
    'Picks empty state before opening any folder (light)',
    'light-states',
  );
  await tryStep('02-picks-empty-light-home', () => goHomeClear(driver));

  await openFolderAndWait(driver, { fatal: true });
  await capture(
    driver,
    '03-grid-light',
    '/',
    'light',
    'Main folder initial grid, Fill framing (light)',
    'light-core',
  );

  await tryStep('04-grid-culled-light', async () => {
    await pressKeys(driver, 'p', 5);
    await pressKeys(driver, 'x', 2);
    await sleep(400);
  });
  await capture(
    driver,
    '04-grid-culled-light',
    '/',
    'light',
    'Grid with pick/reject badges after cull marks (light)',
    'light-states',
  );

  await tryStep('05-grid-filter-picked-light', () =>
    clickCullFilter(driver, 'Picked'),
  );
  await capture(
    driver,
    '05-grid-filter-picked-light',
    '/',
    'light',
    'Grid filtered to Picked (light)',
    'light-states',
  );

  await tryStep('06-grid-filter-rejected-light', () =>
    clickCullFilter(driver, 'Rejected'),
  );
  await capture(
    driver,
    '06-grid-filter-rejected-light',
    '/',
    'light',
    'Grid filtered to Rejected (light)',
    'light-states',
  );
  await tryStep('06-grid-filter-restore-all', () =>
    clickCullFilter(driver, 'All'),
  );

  await tryStep('07-grid-view-options-light', () => openViewOptions(driver));
  await capture(
    driver,
    '07-grid-view-options-light',
    '/',
    'light',
    'View options popover open (light)',
    'light-states',
  );

  await tryStep('08-grid-fit-light', () => setFrame(driver, 'Fit'));
  await capture(
    driver,
    '08-grid-fit-light',
    '/',
    'light',
    'Grid with Fit framing, View options open (light)',
    'light-states',
  );
  await tryStep('08-grid-restore-fill-close', async () => {
    await setFrame(driver, 'Fill');
    await closeViewOptions(driver);
  });

  await tryStep('09-sidebar-collapsed-light', () => toggleSidebar(driver));
  await capture(
    driver,
    '09-sidebar-collapsed-light',
    '/',
    'light',
    'Sidebar collapsed to icon rail (light)',
    'light-states',
  );
  await tryStep('09-sidebar-reexpand', () => toggleSidebar(driver));

  await tryStep('10-shortcut-overlay-grid-light', () =>
    openShortcutOverlay(driver),
  );
  await capture(
    driver,
    '10-shortcut-overlay-grid-light',
    '/',
    'light',
    'Shortcut overlay in Grid context (light)',
    'light-states',
  );
  await tryStep('10-shortcut-overlay-grid-close', () =>
    closeShortcutOverlay(driver),
  );

  await tryStep('11-viewer-light', () => openViewer(driver));
  await capture(
    driver,
    '11-viewer-light',
    '/',
    'light',
    'Image viewer, decoded image (light)',
    'light-core',
  );

  await tryStep('12-viewer-zoomed-light', async () => {
    await pressKeys(driver, '+', 2);
    await sleep(300);
  });
  await capture(
    driver,
    '12-viewer-zoomed-light',
    '/',
    'light',
    'Image viewer zoomed in (light)',
    'light-states',
  );
  await tryStep('12-viewer-zoom-reset', async () => {
    await pressKeys(driver, '0', 1);
    await sleep(300);
  });

  await tryStep('13-viewer-info-light', () => toggleInfo(driver));
  await capture(
    driver,
    '13-viewer-info-light',
    '/',
    'light',
    'Image viewer with info panel (light)',
    'light-states',
  );

  await tryStep('14-shortcut-overlay-viewer-light', () =>
    openShortcutOverlay(driver),
  );
  await capture(
    driver,
    '14-shortcut-overlay-viewer-light',
    '/',
    'light',
    'Shortcut overlay in Viewer context (light)',
    'light-states',
  );
  await tryStep('14-close-overlay-and-viewer', async () => {
    await closeShortcutOverlay(driver);
    await closeWithEscape(driver);
  });

  await tryStep('15-slideshow-light', () => openSlideshow(driver));
  await capture(
    driver,
    '15-slideshow-light',
    '/',
    'light',
    'Slideshow modal paused, decoded image (light)',
    'light-states',
  );
  await tryStep('15-slideshow-light-close', () => closeWithEscape(driver));

  if (NESTED_FOLDER && fs.existsSync(NESTED_FOLDER)) {
    await tryStep('16-grid-nested-tree-light', async () => {
      await openFolderAndWait(driver, {
        fatal: false,
        folder: NESTED_FOLDER,
      });
      const expand = await waitForVisibleElement(
        driver,
        By.css('button[aria-label="Expand"]'),
        8000,
      );
      if (expand) {
        await expand.click();
        await sleep(500);
      } else {
        recordError(
          '16-grid-nested-tree-light-expand',
          new Error(
            `no button[aria-label="Expand"] in sidebar tree for ${NESTED_FOLDER}`,
          ),
        );
      }
      if (await enterNestedSubfolderWithPhotos(driver)) {
        await pressKeys(driver, 'p', 2);
        await sleep(400);
      } else {
        recordError(
          '16-grid-nested-tree-light-picks',
          new Error(
            'did not enter a nested subfolder with photos; ' +
              'skipping nested picks',
          ),
        );
      }
    });
    await capture(
      driver,
      '16-grid-nested-tree-light',
      '/',
      'light',
      'Nested folder tree expanded, subfolder open, 2 picks (light)',
      'light-states',
    );
  } else {
    recordError(
      '16-grid-nested-tree-light',
      `skipped: LIXA_NESTED_FOLDER is ${
        NESTED_FOLDER ? `not a directory (${NESTED_FOLDER})` : 'not set'
      }; nested tree shot skipped`,
    );
  }

  const resolvedCurrent = await tryStep('17-picks-current-light', async () => {
    picksRoute = await goPicks(driver);
    await clickPicksScope(driver, 'Current folder');
    await sleep(800);
    return picksRoute;
  });
  if (resolvedCurrent) picksRoute = resolvedCurrent;
  await capture(
    driver,
    '17-picks-current-light',
    picksRoute,
    'light',
    'Picks, Current folder tab (light)',
    'light-core',
  );

  await tryStep('18-picks-all-folders-light', async () => {
    await clickPicksScope(driver, 'All folders');
    await sleep(1000);
  });
  await capture(
    driver,
    '18-picks-all-folders-light',
    picksRoute,
    'light',
    'Picks, All folders grouped view (light)',
    'light-core',
  );

  // Clear button only exists on the Current scope; dismissing is always
  // via Cancel/Escape, never the destructive confirm button.
  await tryStep('19-clear-picks-modal-light', async () => {
    await clickPicksScope(driver, 'Current folder');
    await sleep(400);
    const findClearButton = async () => {
      let found = await waitForElement(
        driver,
        buttonByText('Clear Current Selection'),
        3000,
      );
      if (!found) {
        found = await waitForElement(
          driver,
          buttonByText('Clear Folder'),
          2000,
        );
      }
      return found;
    };
    let button = await findClearButton();
    if (!button) {
      // The button only exists on Current folder when that folder has
      // picks. Record diagnostics, then fall back to the main folder
      // (whose picks from step 04 are known to exist).
      const diagnostics = await collectPicksDiagnostics(driver);
      recordError(
        '19-clear-picks-modal-diagnostic',
        new Error(
          'Clear Current Selection not found on Current folder tab ' +
            `(diagnostics=${JSON.stringify(diagnostics)}); ` +
            `switching to main folder ${FOLDER} for the clear modal`,
        ),
      );
      await goHomeClear(driver);
      await openFolderAndWait(driver, { fatal: false });
      picksRoute = await goPicks(driver);
      await clickPicksScope(driver, 'Current folder');
      await sleep(600);
      button = await findClearButton();
      if (!button) {
        const after = await collectPicksDiagnostics(driver);
        throw new Error(
          'Clear Current Selection button not found after switching ' +
            `to main folder (diagnostics=${JSON.stringify(after)})`,
        );
      }
    }
    await button.click();
    await sleep(500);
    if (!(await waitForViewer(driver, 3000))) {
      throw new Error('clear confirmation dialog did not appear');
    }
  });
  await capture(
    driver,
    '19-clear-picks-modal-light',
    picksRoute,
    'light',
    'Clear Current Selection confirmation modal, dismissed with Cancel (light)',
    'light-states',
  );
  await tryStep('19-clear-picks-modal-dismiss', () =>
    dismissDialogWithCancel(driver),
  );

  // Export modal only; never run copy/move. Dismissed with Cancel.
  await tryStep('20-export-modal-light', () => openExportModal(driver));
  await capture(
    driver,
    '20-export-modal-light',
    picksRoute,
    'light',
    'Export picks modal, default tab (light)',
    'light-core',
  );

  await tryStep('21-export-select-folders-light', async () => {
    const tab = await waitForElement(
      driver,
      buttonByText('Select Folders'),
      10000,
    );
    if (!tab) {
      throw new Error('Select Folders tab not found in export modal');
    }
    await tab.click();
    await sleep(500);
  });
  await capture(
    driver,
    '21-export-select-folders-light',
    picksRoute,
    'light',
    'Export picks modal, Select Folders checklist (light)',
    'light-states',
  );
  await tryStep('21-export-modal-dismiss', () =>
    dismissDialogWithCancel(driver),
  );

  await tryStep('22-settings-appearance-light', () =>
    setTheme(driver, 'light'),
  );
  await capture(
    driver,
    '22-settings-appearance-light',
    '/settings',
    'light',
    'Settings, Appearance section (light)',
    'light-core',
  );

  await tryStep('23-settings-culling-light', () =>
    openSettingsSection(driver, 'Culling'),
  );
  await capture(
    driver,
    '23-settings-culling-light',
    '/settings',
    'light',
    'Settings, Culling section (light)',
    'light-states',
  );

  await tryStep('24-settings-loading-light', () =>
    openSettingsSection(driver, 'Loading'),
  );
  await capture(
    driver,
    '24-settings-loading-light',
    '/settings',
    'light',
    'Settings, Loading section (light)',
    'light-states',
  );

  await tryStep('25-settings-about-light', () =>
    openSettingsSection(driver, 'About'),
  );
  await capture(
    driver,
    '25-settings-about-light',
    '/settings',
    'light',
    'Settings, About section (light)',
    'light-states',
  );
}

async function darkPass(driver) {
  // Pin dark explicitly first (covers dark-only runs and both mode), so
  // the pass is in dark theme before grid/viewer/landing captures.
  // Step 26 still clicks the real Dark button in /settings.
  await tryStep('26-theme-dark-ensure', () =>
    ensureThemeAtStart(driver, 'dark'),
  );
  await tryStep('26-settings-appearance-dark', () => setTheme(driver, 'dark'));
  await capture(
    driver,
    '26-settings-appearance-dark',
    '/settings',
    'dark',
    'Settings, Appearance section (dark)',
    'dark-parity',
  );

  await tryStep('27-settings-shortcuts-dark', () =>
    openSettingsSection(driver, 'Shortcuts'),
  );
  await capture(
    driver,
    '27-settings-shortcuts-dark',
    '/settings',
    'dark',
    'Settings, Shortcuts section (dark)',
    'dark-parity',
  );

  // Always (re)open the main folder here, not a nested subfolder.
  // Dark-only runs have no picks yet, so mark a few picks to keep the
  // dark picks/export shots meaningful.
  await tryStep('28-grid-dark', async () => {
    await goHomeClear(driver);
    await openFolderAndWait(driver, { fatal: false });
    await ensureCullFilter(driver, 'All');
    if (THEME_MODE === 'dark') {
      await pressKeys(driver, 'p', 3);
      await sleep(400);
    }
  });
  await capture(
    driver,
    '28-grid-dark',
    '/',
    'dark',
    'Main folder grid (dark)',
    'dark-parity',
  );

  let picksRoute = '/picks';
  const resolvedAll = await tryStep('29-picks-all-folders-dark', async () => {
    picksRoute = await goPicks(driver);
    await clickPicksScope(driver, 'All folders');
    await sleep(1000);
    return picksRoute;
  });
  if (resolvedAll) picksRoute = resolvedAll;
  await capture(
    driver,
    '29-picks-all-folders-dark',
    picksRoute,
    'dark',
    'Picks, All folders grouped view (dark)',
    'dark-parity',
  );

  await tryStep('30-export-modal-dark', () => openExportModal(driver));
  await capture(
    driver,
    '30-export-modal-dark',
    picksRoute,
    'dark',
    'Export picks modal, dismissed with Cancel (dark)',
    'dark-parity',
  );
  await tryStep('30-export-modal-dark-dismiss', () =>
    dismissDialogWithCancel(driver),
  );

  await tryStep('31-viewer-dark', async () => {
    await goHomeClear(driver);
    await openFolderAndWait(driver, { fatal: false });
    await openViewer(driver);
  });
  await capture(
    driver,
    '31-viewer-dark',
    '/',
    'dark',
    'Image viewer, decoded image (dark)',
    'dark-parity',
  );

  await tryStep('32-viewer-info-dark', () => toggleInfo(driver));
  await capture(
    driver,
    '32-viewer-info-dark',
    '/',
    'dark',
    'Image viewer with info panel (dark)',
    'dark-parity',
  );
  await tryStep('32-viewer-dark-close', () => closeWithEscape(driver));

  await tryStep('33-landing-resume-dark', async () => {
    await goHomeClear(driver);
    await sleep(800);
  });
  await capture(
    driver,
    '33-landing-resume-dark',
    '/',
    'dark',
    'Landing page with Recent Sessions and resume progress (dark)',
    'dark-parity',
  );
}

let driver = null;
let fatalError = null;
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
  if (!['light', 'dark', 'both'].includes(THEME_MODE)) {
    throw new Error(
      `LIXA_THEME must be light, dark, or both (got ${THEME_MODE})`,
    );
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(path.join(OUT, 'screenshots'), { recursive: true });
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
  if (THEME_MODE === 'light' || THEME_MODE === 'both') {
    await lightPass(driver);
  }
  if (THEME_MODE === 'dark' || THEME_MODE === 'both') {
    await darkPass(driver);
  }
} catch (error) {
  fatalError = error;
  recordError('fatal', error);
  console.error(error instanceof Error ? error.message : String(error));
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
  const manifestFile = writeManifest();
  if (manifestFile) {
    console.log(
      `MANIFEST ${manifestFile} screenshots=${screenshots.length} ` +
        `errors=${errors.length}`,
    );
  }
}
if (fatalError) {
  process.exitCode = 1;
}
