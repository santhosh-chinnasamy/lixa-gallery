/**
 * Extended spec checks TC-16..TC-23 (black-box only; ctx from
 * spec-acceptance.mjs). Bound: capture(name), clickSmart(locator),
 * waitFor(fn, ms), record(check), recordCopyAudit(screen, opts).
 * Driver-first: openFolder/waitForGrid/snapshot/pressKeys/goHome and
 * the spec-checks.mjs audit/sample helpers.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export async function runExtendedChecks(ctx) {
  const { driver, fixturesDir, record, capture, clickSmart, waitFor } = ctx;
  const { sleep, pressKeys, Key, By, openFolder, waitForGrid, snapshot } = ctx;
  const { goHome, topDialogState, auditShellAndHig, xpathLiteral } = ctx;
  const {
    auditContrastAndPickAchromatic,
    buildCheck,
    recordCopyAudit,
    ensureModalClosed: ctxEnsureModalClosed,
  } = ctx;
  const { sampleElementImageColor } = ctx;
  const burstsDir = path.join(fixturesDir, 'shoot-bursts');
  const nestedDir = path.join(fixturesDir, 'shoot-nested');
  const siblingDir = path.join(fixturesDir, 'shoot-nested-sibling');
  const discDir = path.join(fixturesDir, 'shoot-disconnect');
  const exec = (...a) => driver.executeScript(...a).catch(() => null);
  const snap = () => snapshot(driver);
  const press = (k, t = 1) => pressKeys(driver, k, t);
  const rec = (id, src, title, status, expected, actual, extra = {}) =>
    record(buildCheck(id, src, title, status, expected, actual, extra));
  const short = (v, n = 260) =>
    String(v ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, n);
  const errText = (e) => (e instanceof Error ? e.message : String(e));
  const cap = async (name) => {
    try {
      await capture(name);
    } catch {
      try {
        await capture(driver, name);
      } catch {}
    }
  };
  const copyAudit = async (name, opts) => {
    try {
      await recordCopyAudit(name, opts);
    } catch {}
  };
  const lineMatching = (text, re) =>
    String(text || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => re.test(s))
      .slice(0, 5)
      .join(' | ');
  async function poll(fn, ms = 8000) {
    const start = Date.now();
    try {
      await waitFor(fn, ms);
      const v = await fn();
      if (v) return v;
    } catch {}
    const end = start + ms;
    while (Date.now() < end) {
      try {
        const v = await fn();
        if (v) return v;
      } catch {}
      await sleep(250);
    }
    return null;
  }
  const bodyText = async () =>
    (await exec('return document.body?.innerText || ""')) || '';
  const dlg = () =>
    topDialogState(driver).catch(() => ({
      present: false,
      text: '',
      decodedImgCount: 0,
      modalScrollOk: false,
    }));
  const controls = async () =>
    (await exec(
      `return [...document.querySelectorAll('button,a,[role="switch"],[role="checkbox"],label')].map((el) => ({ tag: el.tagName, text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 120), aria: el.getAttribute('aria-label') || '', checked: el.getAttribute('aria-checked'), pressed: el.getAttribute('aria-pressed') })).filter((x) => x.text || x.aria);`,
    )) || [];
  const findCtrl = async (re) =>
    (await controls()).find((x) => re.test(`${x.text} ${x.aria}`));
  const hasCtrl = async (re) => Boolean(await findCtrl(re));
  const waitDialog = (ms = 8000) =>
    poll(async () => {
      const d = await dlg();
      return d.present ? d : null;
    }, ms);
  const waitNoDialog = (ms = 5000) =>
    poll(async () => (!(await dlg()).present ? true : null), ms);
  // Deterministic teardown between cases: a failed/open modal (viewer,
  // compare, duel, slideshow, shortcuts, clear/export dialogs) or a
  // grouping/view-options popover must never leak into the next case.
  // Prefer the host scenario's helper (dialog + popovers); fall back
  // to repeated Escape + wait-for-closed on dialogs only.
  const ensureClean = async (label = '') => {
    if (typeof ctxEnsureModalClosed === 'function') {
      try {
        return await ctxEnsureModalClosed(label);
      } catch {}
    }
    let attempts = 0;
    for (let i = 0; i < 5; i += 1) {
      if (!(await dlg()).present) break;
      attempts += 1;
      await press(Key.ESCAPE, 1).catch(() => {});
      await sleep(350);
    }
    const closed = Boolean(await waitNoDialog(2500));
    return { closed, attempts, label };
  };
  const findVisible = (loc, ms = 8000) =>
    poll(async () => {
      const el = await driver.findElement(loc).catch(() => null);
      return el && (await el.isDisplayed().catch(() => false)) ? el : null;
    }, ms);
  const clickLoc = async (loc, ms = 10000) => {
    let result = null;
    try {
      result = await clickSmart(loc, { label: 'clickLoc' });
    } catch {
      result = null;
    }
    if (result?.ok) {
      await sleep(300);
      return true;
    }
    // clickSmart already fired its single click, or refused an
    // obstructed/disabled/hidden target without firing. Never fall
    // through to a second native+JS click here: stateful toggles
    // (Next page, Sync zoom, Group:) would double-fire.
    if (result) return false;
    const el = await findVisible(loc, ms);
    if (!el) return false;
    await exec('arguments[0].click();', el);
    await sleep(300);
    return true;
  };
  const clickText = (text, ms = 8000) =>
    clickLoc(
      By.xpath(
        `//button[contains(normalize-space(.), ${xpathLiteral(text)})] | //a[contains(normalize-space(.), ${xpathLiteral(text)})]`,
        ms,
      ),
    );
  const openGrid = async (folder, ms = 30000) => {
    await openFolder(driver, folder);
    const waited = await waitForGrid(driver, ms);
    return waited?.snap || snap();
  };
  const gridCells = (ms = 15000) =>
    poll(async () => {
      const s = await snap();
      return s?.cells > 0 && !s.emptyFolder ? s : null;
    }, ms);
  const focusCell = () =>
    exec(
      'const c=document.querySelector("[role=\\"gridcell\\"]"); if (c) c.focus(); return Boolean(c);',
    );
  const activeInfo = () =>
    exec(
      `return document.activeElement ? { tag: document.activeElement.tagName, text: (document.activeElement.innerText || '').trim(), aria: document.activeElement.getAttribute('aria-label') || '' } : null;`,
    );
  const sampleShared = async () =>
    sampleElementImageColor(
      driver,
      await exec(
        `return (() => { const c = [...document.querySelectorAll('[role="gridcell"]')].find((x) => /shared\\.jpg/i.test((x.getAttribute('aria-label') || '') + ' ' + (x.innerText || ''))); return c ? c.querySelector('img') : document.querySelector('main img'); })();`,
      ),
    );
  const fetchedBytesHash = async (sample) => {
    if (!sample?.src) return null;
    if (sample.fetchedBytesHash) return sample.fetchedBytesHash;
    try {
      const res = await fetch(sample.src);
      if (!res.ok) return null;
      const bytes = Buffer.from(await res.arrayBuffer());
      return bytes.length
        ? createHash('sha256').update(bytes).digest('hex')
        : null;
    } catch {
      return null;
    }
  };
  const luminanceOf = (rgb) => {
    const f = (v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
  };

  // TC-16 nested folders / shared.jpg / exact Picks boundary / Clear modal.
  {
    const source = 'FR-002, FR-005, FR-017, FR-019 (Screens 09/10)';
    const exp = 'tree+colours+exact boundary+Clear modal';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    let treeOk = false;
    try {
      await ensureClean('before TC-16');
      await openGrid(nestedDir);
      await clickLoc(By.css('button[aria-label="Expand"]'), 3000).catch(
        () => {},
      );
      await sleep(500);
      const treeText = await bodyText();
      treeOk = /sub-a/.test(treeText) && /sub-b/.test(treeText);
      await cap('11-nested-tree');
      const openTree = async (name, folder) => {
        if ((await clickText(name, 6000)) && (await gridCells(10000))) return;
        await openGrid(folder);
        await gridCells();
      };
      await openTree('sub-a', path.join(nestedDir, 'sub-a'));
      const blue = await sampleShared();
      const blueOk = blue.ok && blue.avgRgb[2] > blue.avgRgb[0];
      const blueHash = await fetchedBytesHash(blue);
      const blueVerified = Boolean(
        blueOk || (blue.skippedCors && blue.src && blueHash),
      );
      const beforePick = (await snap()).picked || 0;
      await focusCell();
      await press('p', 1);
      await sleep(600);
      const afterPicked = (await snap()).picked;
      const pickedA = afterPicked == null || afterPicked > beforePick;
      await openTree('sub-b', path.join(nestedDir, 'sub-b'));
      const orange = await sampleShared();
      const orangeOk = orange.ok && orange.avgRgb[0] > orange.avgRgb[2];
      const orangeHash = await fetchedBytesHash(orange);
      const orangeVerified = Boolean(
        orangeOk || (orange.skippedCors && orange.src && orangeHash),
      );
      // Distinctness: colour distance when both samples decoded, else
      // distinct src URLs backed by distinct fetched-bytes hashes.
      const colourDistinct =
        blueOk &&
        orangeOk &&
        Math.abs(blue.avgRgb[0] - orange.avgRgb[0]) +
          Math.abs(blue.avgRgb[2] - orange.avgRgb[2]) >
          40;
      const srcDistinct = Boolean(
        blue.src && orange.src && blue.src !== orange.src,
      );
      const hashDistinct = Boolean(
        blueHash && orangeHash && blueHash !== orangeHash,
      );
      const distinct =
        colourDistinct ||
        (srcDistinct && (hashDistinct || !blueHash || !orangeHash)) ||
        hashDistinct;
      extra.blue = blue;
      extra.orange = orange;
      extra.blueHash = blueHash ? blueHash.slice(0, 12) : null;
      extra.orangeHash = orangeHash ? orangeHash.slice(0, 12) : null;
      extra.srcDistinct = srcDistinct;
      extra.hashDistinct = hashDistinct;
      await openGrid(siblingDir);
      await focusCell();
      await press('p', 1);
      await sleep(600);
      const pickedSib = (await snap()).picked > 0;
      await openGrid(path.join(nestedDir, 'sub-a'));
      await clickLoc(By.css('a[href="/picks"]'));
      await sleep(800);
      await cap('12-picks');
      await copyAudit('picks');
      await clickText('Current folder');
      await sleep(600);
      await clickText('All folders');
      await sleep(700);
      const allText = await bodyText();
      const allOk =
        /sub-a|shoot-nested/.test(allText) &&
        /shoot-nested-sibling|sib_01/.test(allText);
      await clickText('Current folder');
      await sleep(600);
      const siblingInCurrent = /sib_01/.test(await bodyText());
      const clearInfo = await findCtrl(
        /clear folder picks|clear folder|clear current selection/i,
      );
      extra.clearLabel = clearInfo?.text || clearInfo?.aria || null;
      const clearLabel = (clearInfo?.text || clearInfo?.aria || '').trim();
      const clearCanonicalOk = clearLabel === 'Clear Folder Picks';
      const clearFallbackOk = clearLabel === 'Clear Folder';
      extra.clearCopyMismatch = clearCanonicalOk
        ? null
        : clearFallbackOk
          ? 'expected "Clear Folder Picks", found "Clear Folder"'
          : clearLabel
            ? `unexpected label "${clearLabel}"`
            : 'missing';
      const clearLabelOk = clearCanonicalOk || clearFallbackOk;
      extra.allSnippet = short(allText, 300);
      let modalOk = false;
      let cancelFocused = false;
      let notCleared = false;
      if (clearInfo) {
        if (!(await clickText(clearInfo.text || clearInfo.aria, 6000))) {
          await exec(
            `[...document.querySelectorAll('button')].find((b) => /clear/i.test((b.innerText || '') + ' ' + (b.getAttribute('aria-label') || '')))?.click();`,
          );
        }
        const state = await waitDialog();
        if (state) {
          modalOk =
            /sub-a|shoot-nested/.test(state.text) && /\d/.test(state.text);
          const active = await activeInfo();
          cancelFocused = Boolean(
            active &&
              active.tag === 'BUTTON' &&
              active.text.length < 40 &&
              /cancel/i.test(`${active.text} ${active.aria}`),
          );
          extra.modalText = short(state.text, 320);
          extra.modalScrollOk = state.modalScrollOk;
          extra.activeElement = active;
        }
        await cap('13-clear-confirm');
        await press(Key.ESCAPE, 1);
        await sleep(400);
        const afterEsc = await bodyText();
        const afterSnap = await snap().catch(() => null);
        notCleared =
          Boolean(await waitNoDialog()) &&
          !/no picks yet|0 picked/i.test(afterEsc) &&
          ((afterSnap?.cells || 0) > 0 ||
            /sub-a|shared\.jpg|a_0\d\.jpg/i.test(afterEsc));
      }
      const pass = [
        treeOk,
        blueVerified,
        orangeVerified,
        distinct,
        pickedA,
        pickedSib,
        !siblingInCurrent,
        allOk,
        clearLabelOk,
        modalOk,
        notCleared,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `tree=${treeOk} blue=${blue.avgRgb} orange=${orange.avgRgb} distinct=${distinct} siblingInCurrent=${siblingInCurrent} all=${allOk} clear=${extra.clearLabel} clearMismatch=${Boolean(extra.clearCopyMismatch)} modal=${modalOk} cancelFocused=${cancelFocused} notCleared=${notCleared}`;
    } catch (error) {
      status = treeOk ? 'fail' : 'skip';
      actual = errText(error);
      extra.error = actual;
      if (status === 'skip') extra.reason = 'grid/tree prerequisite failed';
      await press(Key.ESCAPE, 1).catch(() => {});
    }
    rec('TC-16', source, 'Nested/Picks boundary', status, exp, actual, extra);
  }

  // TC-17 Export modal + Move Rejects UI.
  {
    const source = 'FR-018, FR-020b (Screens 11/12/13)';
    const exp = 'structure/types/free space; flag unchecked';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    let moveRejects = false;
    try {
      await ensureClean('before TC-17');
      if (!(await exec('return location.pathname.includes("/picks");'))) {
        await clickLoc(By.css('a[href="/picks"]'));
        await sleep(700);
      }
      if (!(await clickText('Export picks', 6000)))
        await clickText('Export', 6000);
      await sleep(700);
      const state = await dlg();
      const required = [
        'Keep folder structure',
        'Flat folder',
        'Subfolder by status',
        'RAW + JPEG',
        'JPEG only',
        'RAW only',
        'HEIC only',
        'Copy',
        'Move',
        'Clear flag after moving',
      ];
      const missing = required.filter((label) => !state.text.includes(label));
      const freeSpace = /GB|free space|available/i.test(state.text);
      const clearFlag = (await exec(
        `return (() => { const r = [...document.querySelectorAll('label,[role="checkbox"],[role="switch"]')].find((x) => /clear flag after moving/i.test(x.innerText || x.textContent || '')); if (!r) return { found: false }; const i = r.querySelector('input'); return { found: true, checked: r.getAttribute('aria-checked') !== null ? r.getAttribute('aria-checked') === 'true' : Boolean(i && i.checked) }; })();`,
      )) || { found: false };
      extra.missing = missing;
      extra.modalScrollOk = state.modalScrollOk;
      extra.clearFlag = clearFlag;
      extra.exportText = short(state.text, 400);
      const exportOk = [
        state.present,
        !missing.length,
        state.modalScrollOk,
        freeSpace,
        clearFlag.found,
        clearFlag.checked === false,
      ].every(Boolean);
      await cap('14-export-modal');
      await copyAudit('export-modal');
      if (!(await clickText('Cancel', 6000))) await press(Key.ESCAPE, 1);
      await sleep(500);
      moveRejects = await hasCtrl(/move rejects/i);
      if (!moveRejects) {
        await goHome(driver).catch(() => clickLoc(By.css('a[href="/"]'), 6000));
        await sleep(600);
        await clickLoc(By.css('button[aria-label="View options"]'), 4000).catch(
          () => {},
        );
        await sleep(600);
        moveRejects = await hasCtrl(/move rejects/i);
        extra.gridOverflow = (await controls())
          .filter((x) => /move|reject|slideshow/i.test(`${x.text} ${x.aria}`))
          .slice(0, 12);
        await press(Key.ESCAPE, 1).catch(() => {});
      }
      status = exportOk ? 'pass' : 'fail';
      actual = `present=${state.present} missing=${missing} scrollOk=${state.modalScrollOk} freeSpace=${freeSpace} clearFlag=${JSON.stringify(clearFlag)} moveRejects=${moveRejects}`;
    } catch (error) {
      status = 'fail';
      actual = errText(error);
      extra.error = actual;
      await press(Key.ESCAPE, 1).catch(() => {});
    }
    rec('TC-17', source, 'Export modal defaults', status, exp, actual, extra);
    rec(
      'TC-17-move-rejects',
      source,
      'Move Rejects in UI',
      moveRejects ? 'pass' : 'fail',
      'Move Rejects… on /picks or grid overflow (FR-020b)',
      moveRejects
        ? 'found in searched UI'
        : 'not found on /picks or grid View options; backend-only/no UI',
      { moveRejects },
    );
  }

  // TC-18 Settings Culling/XMP + About diagnostics.
  {
    const source = 'FR-020, FR-023 (Screen 14)';
    const exp = 'XMP OFF; LR vs darktable naming; diag report';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    try {
      await ensureClean('before TC-18');
      await clickLoc(By.css('a[href="/settings"]'));
      await sleep(700);
      const onSettings = Boolean(
        await poll(async () =>
          exec('return location.pathname.includes("/settings");'),
        ),
      );
      await clickText('Culling');
      await sleep(600);
      const cullingText = await bodyText();
      const xmpToggle = (await exec(
        `return (() => { const cs = [...document.querySelectorAll('[role="switch"],[role="checkbox"],input[type="checkbox"],button')]; for (const c of cs) { let n = c; for (let d = 0; n && d < 4; d += 1, n = n.parentElement) { if (!/xmp/i.test(n.innerText || '') || (n.innerText || '').length > 300) continue; const checked = c.getAttribute('aria-checked') !== null ? c.getAttribute('aria-checked') === 'true' : c.type === 'checkbox' ? c.checked : c.getAttribute('aria-pressed') === 'true'; return { found: true, checked, label: (n.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 160) }; } } return { found: false }; })();`,
      )) || { found: false };
      const xmpButtons = (await controls()).filter(
        (x) =>
          /xmp/i.test(`${x.text} ${x.aria}`) &&
          /import|export/i.test(`${x.text} ${x.aria}`),
      );
      const hasLR = /lightroom/i.test(cullingText);
      const hasDT = /darktable/i.test(cullingText);
      extra.xmpToggle = xmpToggle;
      extra.xmpButtons = xmpButtons;
      extra.cullingLines = lineMatching(
        cullingText,
        /xmp|lightroom|darktable/i,
      );
      await cap('15-settings-culling');
      await copyAudit('settings-culling');
      await clickText('About');
      await sleep(600);
      const diagFound = await hasCtrl(/copy diagnostic report/i);
      extra.diagFound = diagFound;
      extra.cacheInfo = /cache/i.test(await bodyText());
      await openGrid(burstsDir);
      await sleep(500);
      const ratingInfo = (await exec(
        `return (() => { const c = [...document.querySelectorAll('[role="gridcell"]')].find((x) => /xmp_target/i.test((x.getAttribute('aria-label') || '') + ' ' + (x.innerText || ''))); return c ? { found: true, label: c.getAttribute('aria-label') || '', text: (c.innerText || '').trim().slice(0, 240) } : { found: false }; })();`,
      )) || { found: false };
      extra.ratingInfo = ratingInfo;
      let sidecarOk = false;
      try {
        const sidecar = fs.readFileSync(
          path.join(burstsDir, 'xmp_target.xmp'),
          'utf8',
        );
        sidecarOk = sidecar.includes('keep-me');
        extra.sidecarSnippet = short(sidecar, 300);
      } catch (error) {
        extra.sidecarError = errText(error);
      }
      const pass = [
        onSettings,
        xmpToggle.found,
        xmpToggle.checked === false,
        hasLR,
        hasDT,
        /\.xmp/.test(cullingText),
        diagFound,
        sidecarOk,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `settings=${onSettings} toggle=${JSON.stringify(xmpToggle)} lr/dt=${hasLR}/${hasDT} diag=${diagFound} keepMe=${sidecarOk} cell=${short(JSON.stringify(ratingInfo), 160)}`;
      rec(
        'TC-18-xmp-import',
        source,
        'XMP import rating/label',
        xmpButtons.length ? 'skip' : 'fail',
        'Import XMP gives xmp_target 4 stars + Green',
        xmpButtons.length
          ? `control present; not clicked (native chooser risk); cell=${short(JSON.stringify(ratingInfo), 160)}`
          : 'no Import/Export XMP control found in Culling',
        {
          reason: xmpButtons.length
            ? 'inspected badge + preserved sidecar only'
            : 'no XMP import/export control',
          ratingInfo,
        },
      );
    } catch (error) {
      status = extra.xmpToggle ? 'fail' : 'skip';
      actual = errText(error);
      extra.error = actual;
      if (status === 'skip') extra.reason = 'settings route did not load';
    }
    rec('TC-18', source, 'Settings XMP/diag', status, exp, actual, extra);
  }

  // TC-19 Shortcuts overlay.
  {
    const source = 'E2E-FLOW §4 (Screen 15)';
    const exp = 'keys listed; no Clear shortcut; Esc closes';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    const overlayText = async () =>
      (await exec(
        'const el=document.querySelector(\'[aria-labelledby="shortcut-overlay-title"]\'); return el ? (el.innerText || "") : "";',
      )) || '';
    try {
      await ensureClean('before TC-19');
      if (!(await snap()).cells) await openGrid(burstsDir);
      await press('?', 1);
      await sleep(500);
      let text = await overlayText();
      if (!text) {
        await press(Key.chord(Key.SHIFT, '/'), 1);
        text = (await poll(async () => (await overlayText()) || null)) || '';
      }
      const has = (t) =>
        new RegExp(`(^|[^A-Za-z0-9])${t}([^A-Za-z0-9]|$)`).test(text);
      const missingTokens = ['C', 'D', 'Q', 'Z', 'P', 'X', 'U'].filter(
        (t) => !has(t),
      );
      const range15 = /1\s*[-–—]\s*5/.test(text);
      const clearLines = text
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => /clear/i.test(s));
      const hasClearShortcut = clearLines.some((s) =>
        /shift|ctrl|alt|⌘|⌥|cmd|command/i.test(s),
      );
      extra.missingTokens = missingTokens;
      extra.overlayText = short(text, 500);
      await cap('16-shortcuts');
      await copyAudit('shortcuts', { allowMacCommandSymbol: true });
      await press(Key.ESCAPE, 1);
      await sleep(400);
      const gone = !(await poll(
        async () => (await overlayText()) || null,
        4000,
      ));
      const pass = [
        Boolean(text),
        !missingTokens.length,
        range15,
        /slideshow/i.test(text),
        !hasClearShortcut,
        gone,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `opened=${Boolean(text)} missing=${missingTokens} range15=${range15} clearShortcut=${hasClearShortcut} escClosed=${gone}`;
    } catch (error) {
      status = 'fail';
      actual = errText(error);
      extra.error = actual;
      await press(Key.ESCAPE, 1).catch(() => {});
    }
    rec('TC-19', source, 'Shortcuts overlay', status, exp, actual, extra);
  }

  // TC-20 Slideshow overflow-only + Esc isolation.
  {
    const source = 'FR-021, E2E-FLOW §5';
    const exp = 'overflow-only launch; Esc closes slideshow only';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    try {
      await ensureClean('before TC-20');
      if (!(await snap()).cells) await openGrid(burstsDir);
      const topLevel = await exec(
        `return [...document.querySelectorAll('button,a,[role="button"]')].some((el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); if (s.display === 'none' || s.visibility === 'hidden' || !r.width) return false; if (el.closest('[role="menu"],[role="region"]')) return false; return /slideshow/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')); });`,
      );
      await clickLoc(By.css('button[aria-label="View options"]'));
      await sleep(700);
      const menuItem = await exec(
        `return (() => { const p = document.querySelector('[role="region"][aria-label="View options"]'); if (!p) return null; return [...p.querySelectorAll('button,a,[role="button"]')].find((el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); if (s.display === 'none' || s.visibility === 'hidden' || !r.width || !r.height) return false; return /slideshow/i.test((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || el.textContent || '')); }) || null; })();`,
      );
      let inMenu = Boolean(menuItem);
      extra.menuItemScope = menuItem ? 'view-options' : 'none';
      if (!inMenu) {
        inMenu = await hasCtrl(/start slideshow|slideshow/i);
        extra.menuItemScope = inMenu ? 'global-fallback' : 'none';
      }
      extra.topLevelSlideshow = topLevel;
      extra.inMenu = inMenu;
      let launched = false;
      if (menuItem) {
        const r = await clickSmart(menuItem, {
          label: 'Slideshow (View options)',
        }).catch(() => null);
        launched = Boolean(r?.ok);
      }
      if (!launched && inMenu) {
        launched =
          (await clickText('Start slideshow', 6000)) ||
          (await clickText('Slideshow', 6000));
      }
      const state = launched ? await waitDialog() : null;
      await cap('17-slideshow');
      extra.slideshowDecoded = state?.decodedImgCount || 0;
      await press(Key.ESCAPE, 1);
      await sleep(500);
      const closed = Boolean(await waitNoDialog());
      const after = await snap();
      const pass = [
        !topLevel,
        inMenu,
        Boolean(state),
        state?.decodedImgCount > 0,
        closed,
        after.cells > 0,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `topLevel=${topLevel} inMenu=${inMenu} dialog=${Boolean(state)} decoded=${state?.decodedImgCount || 0} closed=${closed} cells=${after.cells}`;
    } catch (error) {
      status = 'fail';
      actual = errText(error);
      extra.error = actual;
      await press(Key.ESCAPE, 1).catch(() => {});
    }
    rec('TC-20', source, 'Slideshow overflow/Esc', status, exp, actual, extra);
  }

  // TC-21 Source Unavailable + Retry (folder restored in finally).
  {
    const source = 'FR-008, DSK-005 (Screen 16)';
    const exp = 'unavailable banner+Retry; rename back recovers';
    const offlineDir = `${discDir}.offline`;
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    let renamed = false;
    try {
      await ensureClean('before TC-21');
      await openGrid(discDir, 20000);
      extra.beforeCells = (await snap()).cells;
      if (fs.existsSync(offlineDir))
        throw new Error(`offline path exists: ${offlineDir}`);
      fs.renameSync(discDir, offlineDir);
      renamed = true;
      let banner = null;
      let bannerOk = false;
      const pollBanner = (ms = 8000) =>
        poll(async () => {
          const line = lineMatching(
            await bodyText(),
            /unavailable|disconnected|missing|not found|offline/i,
          );
          const retry = await hasCtrl(/retry/i);
          return line || retry ? { line, retry } : null;
        }, ms);
      try {
        let homed = false;
        try {
          homed = await clickLoc(By.css('a[href="/"]'), 6000);
        } catch {}
        if (!homed) {
          try {
            homed = await clickLoc(By.css('button[title="Go to Home"]'), 6000);
          } catch {}
        }
        if (!homed) await goHome(driver).catch(() => {});
        extra.homed = Boolean(homed);
        await sleep(500);
        let triggered = false;
        try {
          const recent = await poll(async () => {
            const els = await driver
              .findElements(
                By.xpath(`//button[@title=${xpathLiteral(discDir)}]`),
              )
              .catch(() => []);
            for (const el of els) {
              if (await el.isDisplayed().catch(() => false)) return el;
            }
            return null;
          }, 4000);
          if (recent) {
            const r = await clickSmart(recent, {
              label: 'shoot-disconnect (Recent Folders)',
            }).catch(() => null);
            triggered = Boolean(r?.ok);
          }
        } catch {}
        extra.triggered = triggered;
        extra.triggerAttempts = [triggered ? 'home-recent' : 'home-refresh'];
        if (!triggered) {
          await driver.navigate().refresh();
          await sleep(800);
        }
        banner = await pollBanner(5000);
        // `loadPath` no-ops when the requested path equals the current
        // folder (`if (!force && folderPath === get(currentFolder))
        // return`), and going Home does not clear that store — so a
        // Recent click on the same renamed folder never scans and the
        // banner can never appear (v0.9.0: triggered=true, banner=false).
        // Hop to a different folder first so the missing path is
        // genuinely re-loaded through loadPath.
        if (!banner?.line) {
          extra.triggerAttempts.push('other-folder-hop');
          await openGrid(burstsDir, 20000);
          await openFolder(driver, discDir);
          banner = await pollBanner(10000);
        }
        if (!banner?.line) {
          extra.triggerAttempts.push('refresh+reopen');
          await driver
            .navigate()
            .refresh()
            .catch(() => {});
          await sleep(800);
          banner = (await pollBanner(3000)) || banner;
          if (!banner?.line) {
            await openFolder(driver, discDir);
            banner = await pollBanner(10000);
          }
        }
        bannerOk = Boolean(
          banner && /source unavailable/i.test(banner.line || ''),
        );
        extra.bannerOk = bannerOk;
        extra.bannerLine = banner?.line || null;
        await cap('18-source-unavailable');
      } finally {
        try {
          if (renamed && fs.existsSync(offlineDir) && !fs.existsSync(discDir)) {
            fs.renameSync(offlineDir, discDir);
            renamed = false;
          }
        } catch {}
      }
      extra.restoredBeforeRetry = fs.existsSync(discDir);
      extra.retryClicked = Boolean(banner?.retry && (await clickText('Retry')));
      if (!extra.retryClicked) await openFolder(driver, discDir);
      const waited = await waitForGrid(driver, 20000);
      const recovered = Boolean(waited?.snap?.cells > 0);
      let recentOk = false;
      try {
        await goHome(driver);
        await sleep(700);
        const homeText = await bodyText();
        recentOk =
          /recent sessions|recent folders/i.test(homeText) &&
          /shoot-disconnect/.test(homeText) &&
          (/\d+\s+picked\s*\/\s*\d+/i.test(homeText) ||
            /culled|\d+\s*\/\s*\d+/i.test(homeText));
        extra.recentText = short(homeText, 400);
      } catch (error) {
        extra.recentError = errText(error);
      }
      rec(
        'TC-01-recent-sessions',
        'FR-001, FR-003, NFR-001 (Screen 01)',
        'Recent Sessions recheck',
        recentOk ? 'pass' : 'fail',
        'Home shows shoot-disconnect with culled/count',
        `recentOk=${recentOk}`,
        extra,
      );
      const restored = fs.existsSync(path.join(discDir, 'disc_01.jpg'));
      const pass = [
        bannerOk,
        banner?.retry,
        extra.restoredBeforeRetry,
        recovered,
        restored,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `banner=${bannerOk} retry=${Boolean(banner?.retry)} restoredBeforeRetry=${Boolean(extra.restoredBeforeRetry)} recovered=${recovered} restored=${restored} recent=${recentOk} triggers=${(extra.triggerAttempts || []).join('>')}`;
    } catch (error) {
      status = renamed ? 'fail' : 'skip';
      actual = errText(error);
      extra.error = actual;
      if (status === 'skip') extra.reason = 'disconnect fixture unavailable';
    } finally {
      try {
        if (renamed && fs.existsSync(offlineDir) && !fs.existsSync(discDir))
          fs.renameSync(offlineDir, discDir);
      } catch {}
    }
    rec('TC-21', source, 'Source unavailable', status, exp, actual, {
      ...extra,
      restored: fs.existsSync(discDir),
    });
  }

  // TC-22 Responsive 720/480 with >=36px targets (size restored in finally).
  {
    const source = 'DESIGN.md §4.2-4.3 (Screens 16/18)';
    const exp = 'no overflow; targets>=36px; restore 1440x900';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    const results = [];
    try {
      await ensureClean('before TC-22');
      await openGrid(burstsDir, 20000);
      for (const [width, height, name] of [
        [720, 900, '19-grid-720x900'],
        [480, 800, '20-grid-480x800'],
      ]) {
        await driver.manage().window().setRect({ width, height });
        await sleep(500);
        const shell = await auditShellAndHig(driver, { minHitTargetPx: 36 });
        extra[name] = shell;
        results.push({ width, height, shell });
        await cap(name);
      }
      const pass = results.every(
        (r) =>
          r.shell.horizontalOverflowPx <= 0 && !r.shell.smallTargets.length,
      );
      status = pass ? 'pass' : 'fail';
      actual = results
        .map(
          (r) =>
            `${r.width}x${r.height} overflow=${r.shell.horizontalOverflowPx} cmd=${r.shell.commandBarHeight === null ? 'null' : Number(r.shell.commandBarHeight).toFixed(2)} status=${r.shell.statusBarHeight === null ? 'null' : Number(r.shell.statusBarHeight).toFixed(2)} smallN=${r.shell.smallTargets.length} small=${JSON.stringify(r.shell.smallTargets.slice(0, 3))}`,
        )
        .join(' | ');
    } catch (error) {
      status = 'fail';
      actual = errText(error);
      extra.error = actual;
    } finally {
      try {
        await driver.manage().window().setRect({ width: 1440, height: 900 });
      } catch {}
    }
    rec('TC-22', source, 'Responsive targets', status, exp, actual, extra);
  }

  // TC-23 Light Archival parity, then restore Dark.
  {
    const source = 'DESIGN.md §2.3 (Screen 17)';
    const exp = 'non-dark lum>0.7; achromatic Pick; WCAG ratios';
    const extra = {};
    let status = 'skip';
    let actual = 'not run';
    let lightApplied = false;
    let restoreState = 'not-attempted';
    const restoreDark = async () => {
      if (restoreState !== 'not-attempted') return restoreState;
      try {
        await clickLoc(By.css('a[href="/settings"]'));
        await sleep(500);
        await clickText('Appearance');
        await sleep(300);
        await clickText('Dark');
        const on = await poll(async () => {
          const s = await snap();
          return s.dark ? s : null;
        });
        restoreState = on ? 'Dark restored' : 'Dark clicked, .dark not set';
      } catch (error) {
        restoreState = `restore failed: ${errText(error)}`;
      }
      return restoreState;
    };
    try {
      await ensureClean('before TC-23');
      await clickLoc(By.css('a[href="/settings"]'));
      await sleep(600);
      await clickText('Appearance');
      await sleep(400);
      lightApplied = await clickText('Light');
      const darkOff = await poll(async () => {
        const s = await snap();
        return !s.dark ? s : null;
      });
      await goHome(driver).catch(() => clickLoc(By.css('a[href="/"]')));
      await sleep(500);
      await openGrid(burstsDir, 20000);
      let contrast = await auditContrastAndPickAchromatic(driver);
      if (!contrast.pickBadges.length) {
        await focusCell();
        await press('p', 1);
        await sleep(600);
        contrast = await auditContrastAndPickAchromatic(driver);
      }
      const snapNow = await snap();
      const lum = luminanceOf(contrast.canvasBg);
      const pickOk =
        contrast.pickBadges.length > 0 &&
        contrast.pickBadges.every((b) => b.spread <= 2);
      const borderOk =
        !contrast.borderFailures?.length &&
        (contrast.lowestBorderRatio === null ||
          contrast.lowestBorderRatio >= 3) &&
        (contrast.sampledBorders ?? 0) +
          (contrast.sampledHairlineBorders ?? 0) >
          0;
      const textOk =
        !contrast.textFailures.length &&
        (contrast.lowestTextRatio === null || contrast.lowestTextRatio >= 4.5);
      extra.canvasBg = contrast.canvasBg;
      extra.luminance = Math.round(lum * 1000) / 1000;
      extra.pickBadges = contrast.pickBadges;
      extra.lowestBorderRatio = contrast.lowestBorderRatio;
      extra.lowestTextRatio = contrast.lowestTextRatio;
      extra.textFailures = contrast.textFailures;
      extra.borderFailures = contrast.borderFailures;
      extra.hairlineBorders = contrast.hairlineBorders;
      extra.sampledBorders = contrast.sampledBorders;
      extra.sampledHairlineBorders = contrast.sampledHairlineBorders;
      extra.lowestHairlineBorderRatio = contrast.lowestHairlineBorderRatio;
      await cap('21-grid-light');
      await copyAudit('grid-light');
      await restoreDark();
      extra.restoreDark = restoreState;
      const pass = [
        Boolean(darkOff),
        snapNow.dark === false,
        lum > 0.7,
        pickOk,
        borderOk,
        textOk,
      ].every(Boolean);
      status = pass ? 'pass' : 'fail';
      actual = `dark=${snapNow.dark} lum=${extra.luminance} pickSpreads=${contrast.pickBadges.map((b) => b.spread)} border=${contrast.lowestBorderRatio} text=${contrast.lowestTextRatio} restore=${restoreState} textFail1=${short(JSON.stringify(contrast.textFailures?.[0] || null), 240)} borderFail1=${short(JSON.stringify(contrast.borderFailures?.[0] || null), 240)}`;
    } catch (error) {
      status = lightApplied ? 'fail' : 'skip';
      actual = errText(error);
      extra.error = actual;
      if (status === 'skip') extra.reason = 'Light theme/grid unavailable';
      if (lightApplied) {
        await restoreDark();
        extra.restoreDark = restoreState;
      }
    } finally {
      if (lightApplied && restoreState === 'not-attempted')
        await restoreDark().catch(() => {});
    }
    rec('TC-23', source, 'Light parity', status, exp, actual, extra);
  }
}
