/**
 * Black-box DOM/Stitch audit helpers for selenium-webdriver scripts.
 *
 * Every check is based only on the spec/Stitch contract in
 * `spec-test-matrix.md` (TC-01..TC-23) and standard DOM/CSS/WCAG 2.1
 * rules. Page-side functions are fully self-contained so they can be
 * passed directly to `driver.executeScript(fn, ...args)` (a string
 * fallback is used for string-only drivers).
 */
import { createHash } from 'node:crypto';

/**
 * Run a self-contained page function through selenium-webdriver.
 * Tries the function form first, then a serialized string form for
 * drivers/mocks that only accept script strings.
 */
async function runInPage(driver, pageFn, ...args) {
  if (!driver || typeof driver.executeScript !== 'function') {
    throw new TypeError('driver.executeScript is required');
  }
  let result;
  let firstError = null;
  let hasResult = false;
  try {
    result = await driver.executeScript(pageFn, ...args);
    hasResult = true;
  } catch (error) {
    firstError = error;
  }
  if (hasResult && result !== undefined) return result;
  try {
    const script = `return (${pageFn.toString()})(...arguments);`;
    const fallback = await driver.executeScript(script, ...args);
    if (fallback !== undefined) return fallback;
  } catch (fallbackError) {
    if (firstError) throw firstError;
    throw fallbackError;
  }
  if (hasResult) return result;
  if (firstError) throw firstError;
  return result;
}

function toNumberOrNull(value) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * WebKitGTK reports fractional layout sizes (e.g. `39.99991989135742px`
 * for a nominal 40px bar, `35.98790740966797px` for a 36px target).
 * Exact `>=` comparisons against integer CSS sizes therefore fail on
 * subpixel rounding alone. A 0.5px epsilon absorbs that rounding while
 * still catching genuinely undersized targets (e.g. a 34px or 28px
 * button against a 36px minimum, or a 31.4px target against 32px).
 */
export const SUBPIXEL_EPSILON = 0.5;

export function meetsMinSize(value, minPx) {
  const size = toNumberOrNull(value);
  const min = toNumberOrNull(minPx);
  if (size === null || min === null) return false;
  return size + SUBPIXEL_EPSILON >= min;
}

export function withinSizeRange(value, minPx, maxPx) {
  const size = toNumberOrNull(value);
  const min = toNumberOrNull(minPx);
  const max = toNumberOrNull(maxPx);
  if (size === null || min === null || max === null) return false;
  return size + SUBPIXEL_EPSILON >= min && size - SUBPIXEL_EPSILON <= max;
}

// ---------------------------------------------------------------------------
// 1. topDialogState
// ---------------------------------------------------------------------------

function topDialogStateInPage() {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const emptyFilmstrip = {
    classPresent: false,
    computedOverflowX: null,
    scrollWidth: 0,
    clientWidth: 0,
  };
  const dialogs = [
    ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
  ].filter(isVisible);
  let top = null;
  let topZ = null;
  dialogs.forEach((el) => {
    const parsed = parseInt(getComputedStyle(el).zIndex, 10);
    const z = Number.isNaN(parsed) ? 0 : parsed;
    // `>=` while walking DOM order makes the last dialog win ties.
    if (top === null || z >= topZ) {
      top = el;
      topZ = z;
    }
  });
  if (!top) {
    return {
      count: 0,
      present: false,
      role: null,
      ariaLabel: null,
      ariaModal: false,
      text: '',
      imgCount: 0,
      decodedImgCount: 0,
      objectFitCoverCount: 0,
      objectFitViolations: [],
      scrollWidth: 0,
      clientWidth: 0,
      overflowPx: 0,
      modalScrollOk: false,
      modalMaxHeight: null,
      filmstrip: emptyFilmstrip,
      imgs: [],
    };
  }
  const topStyle = getComputedStyle(top);
  const topRect = top.getBoundingClientRect();
  const imgs = [...top.querySelectorAll('img')].map((img) => {
    const style = getComputedStyle(img);
    const rect = img.getBoundingClientRect();
    return {
      alt: img.getAttribute('alt') || '',
      src: img.currentSrc || img.getAttribute('src') || img.src || '',
      complete: Boolean(img.complete),
      naturalWidth: img.naturalWidth || 0,
      naturalHeight: img.naturalHeight || 0,
      objectFit: style.objectFit || '',
      width: rect.width,
      height: rect.height,
    };
  });
  const objectFitViolations = imgs.filter((img) => img.objectFit === 'cover');
  const descendants = [...top.querySelectorAll('*')];
  const hasScrollableDescendant = descendants.some((el) => {
    const overflowY = getComputedStyle(el).overflowY;
    return (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      el.scrollHeight >= el.clientHeight
    );
  });
  const fitsViewport =
    topRect.top >= 0 &&
    topRect.bottom <= window.innerHeight + 1 &&
    topRect.height <= window.innerHeight;
  const maxHeightRaw = topStyle.maxHeight;
  const modalMaxHeight = (() => {
    if (!maxHeightRaw || maxHeightRaw === 'none') return null;
    const px = /^([0-9.]+)px$/.exec(String(maxHeightRaw).trim());
    return px ? Number(px[1]) : maxHeightRaw;
  })();
  const filmstripEl =
    descendants.find((el) => {
      const cls = String(el.className || '');
      const testId = el.getAttribute('data-testid') || '';
      return /filmstrip/i.test(cls) || /filmstrip/i.test(testId);
    }) ||
    // Fallback strip detection: the Burst Duel filmstrip is a wide,
    // short, horizontally scrollable strip (overflow-x auto/scroll)
    // pinned inside the dialog. Match that geometry rather than a
    // class name so the check survives utility-class markup.
    descendants.find((el) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return false;
      const overflowX = getComputedStyle(el).overflowX || '';
      return (
        (overflowX === 'auto' || overflowX === 'scroll') &&
        rect.height >= 40 &&
        rect.height <= 200 &&
        rect.width >= topRect.width * 0.5
      );
    }) ||
    null;
  const filmstrip = filmstripEl
    ? {
        classPresent: true,
        computedOverflowX: getComputedStyle(filmstripEl).overflowX || null,
        scrollWidth: filmstripEl.scrollWidth || 0,
        clientWidth: filmstripEl.clientWidth || 0,
      }
    : emptyFilmstrip;
  const scrollWidth = top.scrollWidth || 0;
  const clientWidth = top.clientWidth || 0;
  return {
    count: dialogs.length,
    present: true,
    role: top.getAttribute('role'),
    ariaLabel: top.getAttribute('aria-label'),
    ariaModal: top.getAttribute('aria-modal') === 'true',
    text: (top.innerText || top.textContent || '').trim(),
    imgCount: imgs.length,
    decodedImgCount: imgs.filter((img) => img.complete && img.naturalWidth > 0)
      .length,
    objectFitCoverCount: objectFitViolations.length,
    objectFitViolations,
    scrollWidth,
    clientWidth,
    overflowPx: Math.max(0, scrollWidth - clientWidth),
    modalScrollOk: fitsViewport || hasScrollableDescendant,
    modalMaxHeight,
    filmstrip,
    imgs,
  };
}

function normalizeTopDialogState(result) {
  const base = {
    count: 0,
    present: false,
    role: null,
    ariaLabel: null,
    ariaModal: false,
    text: '',
    imgCount: 0,
    decodedImgCount: 0,
    objectFitCoverCount: 0,
    objectFitViolations: [],
    scrollWidth: 0,
    clientWidth: 0,
    overflowPx: 0,
    modalScrollOk: false,
    modalMaxHeight: null,
    filmstrip: {
      classPresent: false,
      computedOverflowX: null,
      scrollWidth: 0,
      clientWidth: 0,
    },
    imgs: [],
  };
  if (!result || typeof result !== 'object') return base;
  const imgs = Array.isArray(result.imgs) ? result.imgs : [];
  const violations = Array.isArray(result.objectFitViolations)
    ? result.objectFitViolations
    : imgs.filter((img) => img && img.objectFit === 'cover');
  const scrollWidth = result.scrollWidth ?? 0;
  const clientWidth = result.clientWidth ?? 0;
  return {
    count: result.count ?? (result.present ? 1 : 0),
    present: result.present ?? (result.count ?? 0) > 0,
    role: result.role ?? null,
    ariaLabel: result.ariaLabel ?? null,
    ariaModal: result.ariaModal ?? false,
    text: result.text ?? '',
    imgCount: result.imgCount ?? imgs.length,
    decodedImgCount:
      result.decodedImgCount ??
      imgs.filter((img) => img && img.complete && img.naturalWidth > 0).length,
    objectFitCoverCount: result.objectFitCoverCount ?? violations.length,
    objectFitViolations: violations,
    scrollWidth,
    clientWidth,
    overflowPx: result.overflowPx ?? Math.max(0, scrollWidth - clientWidth),
    modalScrollOk: result.modalScrollOk ?? false,
    modalMaxHeight: result.modalMaxHeight ?? null,
    filmstrip: {
      ...base.filmstrip,
      ...(result.filmstrip && typeof result.filmstrip === 'object'
        ? result.filmstrip
        : {}),
    },
    imgs,
  };
}

export async function topDialogState(driver) {
  const result = await runInPage(driver, topDialogStateInPage);
  return normalizeTopDialogState(result);
}

// ---------------------------------------------------------------------------
// 2. auditCanonicalCopy
// ---------------------------------------------------------------------------

function auditCanonicalCopyInPage(allowMacCommandSymbol) {
  const violations = [];
  const segments = [];
  const body = document.body;
  if (!body) return { pass: true, violations };
  // Filesystem folder paths (e.g. the status-bar path button showing
  // `/home/<user>/workspace/<repo>/.../fixtures/...`) are user data, not
  // UI copy, so they must never trip the banned-vocabulary audit. Real
  // UI copy in buttons/spans/links/headings/dialogs is still audited.
  const isFolderPathElement = (node, tag) => {
    const title =
      typeof node.getAttribute === 'function'
        ? node.getAttribute('title') || ''
        : '';
    if (title.trim().startsWith('/')) return true;
    const isButtonSpanLink =
      tag === 'button' ||
      tag === 'span' ||
      tag === 'a' ||
      (typeof node.getAttribute === 'function' &&
        node.getAttribute('role') === 'button');
    if (!isButtonSpanLink) return false;
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (!text) return false;
    if (text.startsWith('/')) return true;
    const pathMatch = /\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\/?/.exec(text);
    return Boolean(
      pathMatch &&
        (pathMatch[0].includes('fixtures') ||
          pathMatch[0].includes('workspace/') ||
          text.includes('workspace/')),
    );
  };
  const walk = (node, inCode, inFolderPath) => {
    if (node.nodeType === 3) {
      const text = node.nodeValue || '';
      if (!inFolderPath && text.trim()) segments.push({ text, inCode });
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName || '').toLowerCase();
    if (
      tag === 'script' ||
      tag === 'style' ||
      tag === 'textarea' ||
      tag === 'input' ||
      tag === 'select'
    ) {
      return;
    }
    if (inFolderPath || isFolderPathElement(node, tag)) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const children = node.childNodes ? [...node.childNodes] : [];
    children.forEach((child) =>
      walk(child, inCode || tag === 'code', inFolderPath),
    );
  };
  walk(body, false, false);
  const add = (kind, match, segmentText, index) => {
    const start = Math.max(0, index - 20);
    const end = Math.min(segmentText.length, index + match.length + 20);
    const snippet = segmentText.slice(start, end).replace(/\s+/g, ' ').trim();
    violations.push({ kind, match, snippet });
  };
  const bannedSources = [
    '\\bfavorites\\b',
    '\\bfavourites\\b',
    '\\bworkspace\\b',
    '\\bclear current selection\\b',
    '\\blixa pass\\b',
    '\\bfolio\\b',
    '\\bdarkroom optical workbench\\b',
  ];
  segments.forEach((segment) => {
    bannedSources.forEach((source) => {
      const re = new RegExp(source, 'gi');
      for (const m of segment.text.matchAll(re)) {
        add('banned-word', m[0], segment.text, m.index);
      }
    });
    // Singular "Bracket" only: the allowed plural phrase is removed
    // first, and `\bbracket\b` never matches the plural "brackets".
    const bracketText = segment.text.replace(/exposure\s+brackets/gi, ' ');
    for (const m of bracketText.matchAll(/\bbracket\b/gi)) {
      add('singular-bracket', m[0], bracketText, m.index);
    }
    if (!segment.inCode) {
      for (const m of segment.text.matchAll(
        /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/g,
      )) {
        if (m[0]) add('hex-code', m[0], segment.text, m.index);
      }
    }
    if (!allowMacCommandSymbol) {
      for (const m of segment.text.matchAll(/⌘/g)) {
        add('mac-command-symbol', m[0], segment.text, m.index);
      }
    }
  });
  return { pass: violations.length === 0, violations };
}

export async function auditCanonicalCopy(
  driver,
  { allowMacCommandSymbol = false } = {},
) {
  const result = await runInPage(
    driver,
    auditCanonicalCopyInPage,
    Boolean(allowMacCommandSymbol),
  );
  const violations =
    result && Array.isArray(result.violations) ? result.violations : [];
  return {
    pass:
      result && typeof result.pass === 'boolean'
        ? result.pass
        : violations.length === 0,
    violations,
  };
}

// ---------------------------------------------------------------------------
// 3. auditShellAndHig
// ---------------------------------------------------------------------------

function auditShellAndHigInPage(minHitTargetPx) {
  // Keep in sync with the exported SUBPIXEL_EPSILON (this function is
  // serialized into the page, so it cannot reference module scope).
  const SUBPIXEL_EPSILON = 0.5;
  const meetsMin = (size, min) => size + SUBPIXEL_EPSILON >= min;
  const inRangeEps = (size, min, max) =>
    size + SUBPIXEL_EPSILON >= min && size - SUBPIXEL_EPSILON <= max;
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const rectOf = (el) => {
    const rect = el.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      top: rect.top,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
    };
  };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label') || '';
    const text = (el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    const title = el.getAttribute('title') || '';
    const value =
      el.tagName && el.tagName.toLowerCase() === 'input'
        ? el.getAttribute('value') || ''
        : '';
    return (aria || text || title || value).slice(0, 80);
  };
  const viewportWidth =
    window.innerWidth || document.documentElement.clientWidth || 0;
  const viewportHeight =
    window.innerHeight || document.documentElement.clientHeight || 0;
  const horizontalOverflowPx =
    document.documentElement.scrollWidth - document.documentElement.clientWidth;

  const interactiveSelector =
    'button, a, input, select, textarea, [role="button"], [role="tab"]';
  const dragRegionViolations = [];
  document.querySelectorAll('[data-tauri-drag-region]').forEach((el) => {
    if (el.getAttribute('data-tauri-drag-region') === 'false') return;
    let offender = null;
    if (
      typeof el.matches === 'function' &&
      el.matches(interactiveSelector) &&
      isVisible(el)
    ) {
      offender = el;
    } else if (typeof el.querySelectorAll === 'function') {
      offender =
        [...el.querySelectorAll(interactiveSelector)].find((child) =>
          isVisible(child),
        ) || null;
    }
    if (offender) {
      const rect = rectOf(offender);
      dragRegionViolations.push({
        tag: (offender.tagName || '').toLowerCase(),
        label: labelOf(offender),
        text: labelOf(offender),
        width: rect.width,
        height: rect.height,
        rect,
      });
    }
  });

  let commandBarHeight = null;
  {
    const preferred = [
      ...document.querySelectorAll('header, [role="banner"]'),
    ].filter(isVisible);
    let bar = null;
    if (preferred.length) {
      preferred.sort(
        (a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top,
      );
      bar = preferred[0];
    } else if (viewportWidth > 0) {
      const candidates = [
        ...document.querySelectorAll('div, nav, section'),
      ].filter((el) => {
        if (!isVisible(el)) return false;
        const rect = el.getBoundingClientRect();
        return (
          rect.width >= viewportWidth * 0.5 &&
          rect.height >= 16 &&
          rect.height <= 120 &&
          rect.top < 60 &&
          el.querySelector('button, a, [role="button"]')
        );
      });
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.top - rb.top || ra.height - rb.height;
      });
      bar = candidates[0] || null;
    }
    if (bar) commandBarHeight = bar.getBoundingClientRect().height;
  }

  let statusBarHeight = null;
  {
    const isThinWide = (el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.width > viewportWidth * 0.5 &&
        rect.height >= 12 &&
        rect.height <= 64
      );
    };
    const preferred = [
      ...document.querySelectorAll(
        'footer, [role="contentinfo"], [role="status"]',
      ),
    ].filter((el) => isVisible(el) && isThinWide(el));
    preferred.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.bottom - ra.bottom || ra.height - rb.height;
    });
    let bar = preferred[0] || null;
    if (!bar && viewportWidth > 0 && viewportHeight > 0) {
      const candidates = [
        ...document.querySelectorAll('div, nav, section, footer'),
      ].filter((el) => {
        if (!isVisible(el) || !isThinWide(el)) return false;
        const rect = el.getBoundingClientRect();
        return Math.abs(rect.bottom - viewportHeight) <= 4;
      });
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.bottom - ra.bottom || ra.height - rb.height;
      });
      bar = candidates[0] || null;
    }
    if (bar) statusBarHeight = bar.getBoundingClientRect().height;
  }

  const smallTargets = [];
  const controls = [
    ...document.querySelectorAll(
      'button, a, [role="button"], [role="tab"], input[type="checkbox"]',
    ),
  ];
  for (const el of controls) {
    if (smallTargets.length >= 20) break;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'a' && typeof el.closest === 'function' && el.closest('p')) {
      continue;
    }
    if (
      !meetsMin(rect.width, minHitTargetPx) ||
      !meetsMin(rect.height, minHitTargetPx)
    ) {
      smallTargets.push({
        tag,
        label: labelOf(el),
        width: rect.width,
        height: rect.height,
        rect: rectOf(el),
      });
    }
  }

  const topLevelSlideshow = [
    ...document.querySelectorAll('button, a, [role="button"]'),
  ].some((el) => {
    if (!isVisible(el)) return false;
    if (
      typeof el.closest === 'function' &&
      el.closest('[role="menu"], [role="region"]')
    ) {
      return false;
    }
    const label = `${el.getAttribute('aria-label') || ''} ${labelOf(el)}`;
    return /slideshow/i.test(label);
  });

  const remoteAssets = [];
  const checkAsset = (el, tag) => {
    const raw = el.getAttribute('href') || el.getAttribute('src') || '';
    if (!raw) return;
    let url;
    try {
      url = raw.startsWith('//')
        ? new URL(`https:${raw}`)
        : new URL(raw, document.baseURI || window.location.href);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
      return;
    }
    remoteAssets.push({
      tag,
      url: url.href,
      src: url.href,
      href: url.href,
      hostname: url.hostname,
    });
  };
  document
    .querySelectorAll('link[rel~="stylesheet"], script[src], img[src]')
    .forEach((el) => {
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'link') {
        const rel = (el.getAttribute('rel') || '').toLowerCase();
        if (!rel.split(/\s+/).includes('stylesheet')) return;
      }
      checkAsset(el, tag);
    });

  const pass =
    horizontalOverflowPx <= 0 &&
    dragRegionViolations.length === 0 &&
    smallTargets.length === 0 &&
    !topLevelSlideshow &&
    remoteAssets.length === 0 &&
    (commandBarHeight === null || inRangeEps(commandBarHeight, 36, 48)) &&
    (statusBarHeight === null || inRangeEps(statusBarHeight, 20, 32));
  return {
    pass,
    horizontalOverflowPx,
    dragRegionViolations,
    commandBarHeight,
    statusBarHeight,
    smallTargets,
    topLevelSlideshow,
    remoteAssets,
    subpixelEpsilon: SUBPIXEL_EPSILON,
  };
}

function shellPass(shell) {
  return (
    shell.horizontalOverflowPx <= 0 &&
    shell.dragRegionViolations.length === 0 &&
    shell.smallTargets.length === 0 &&
    !shell.topLevelSlideshow &&
    shell.remoteAssets.length === 0 &&
    (shell.commandBarHeight === null ||
      withinSizeRange(shell.commandBarHeight, 36, 48)) &&
    (shell.statusBarHeight === null ||
      withinSizeRange(shell.statusBarHeight, 20, 32))
  );
}

export async function auditShellAndHig(driver, { minHitTargetPx = 32 } = {}) {
  const threshold =
    typeof minHitTargetPx === 'number' && minHitTargetPx > 0
      ? minHitTargetPx
      : 32;
  const result = await runInPage(driver, auditShellAndHigInPage, threshold);
  const source = result && typeof result === 'object' ? result : {};
  // Re-apply the subpixel epsilon Node-side as well, so dimensions
  // reported by the page (e.g. 35.9879px against a 36px minimum or
  // 31.9909px against 32px) do not fail on rounding alone, while a
  // genuinely undersized target (34px against 36px) still fails.
  const reportedTargets = Array.isArray(source.smallTargets)
    ? source.smallTargets.slice(0, 20)
    : [];
  const smallTargets = reportedTargets.filter(
    (t) =>
      !(
        t &&
        meetsMinSize(t.width, threshold) &&
        meetsMinSize(t.height, threshold)
      ),
  );
  const shell = {
    pass: false,
    horizontalOverflowPx: source.horizontalOverflowPx ?? 0,
    dragRegionViolations: Array.isArray(source.dragRegionViolations)
      ? source.dragRegionViolations
      : [],
    commandBarHeight: toNumberOrNull(source.commandBarHeight),
    statusBarHeight: toNumberOrNull(source.statusBarHeight),
    smallTargets,
    topLevelSlideshow: Boolean(source.topLevelSlideshow),
    remoteAssets: Array.isArray(source.remoteAssets) ? source.remoteAssets : [],
    subpixelEpsilon: SUBPIXEL_EPSILON,
  };
  shell.pass = shellPass(shell);
  return shell;
}

// ---------------------------------------------------------------------------
// 4. auditFramingAndMotion
// ---------------------------------------------------------------------------

function auditFramingAndMotionInPage() {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const parseColor = (value) => {
    if (!value) return [0, 0, 0, 0];
    const m = /rgba?\(([^)]+)\)/.exec(value);
    if (!m) return [0, 0, 0, 0];
    const parts = m[1].split(',').map((part) => parseFloat(part));
    return [
      parts[0] || 0,
      parts[1] || 0,
      parts[2] || 0,
      parts.length > 3 ? parts[3] : 1,
    ];
  };
  const composite = (fg, bg) => {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      a + bg[3] * (1 - a),
    ];
  };
  const effectiveBackground = (el) => {
    const layers = [];
    let node = el;
    while (node && node.nodeType === 1) {
      layers.push(parseColor(getComputedStyle(node).backgroundColor));
      node = node.parentElement;
    }
    let result = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      result = composite(layers[i], result);
    }
    return [
      Math.round(result[0]),
      Math.round(result[1]),
      Math.round(result[2]),
    ];
  };
  const directText = (el) => {
    let text = '';
    const children = el.childNodes ? [...el.childNodes] : [];
    children.forEach((child) => {
      if (child.nodeType === 3) text += child.nodeValue || '';
    });
    return text.replace(/\s+/g, ' ').trim();
  };

  const imgEls = [...document.querySelectorAll('img')].filter(isVisible);
  const imgs = imgEls.map((img) => {
    const rect = img.getBoundingClientRect();
    return {
      alt: img.getAttribute('alt') || '',
      src: img.currentSrc || img.getAttribute('src') || img.src || '',
      objectFit: getComputedStyle(img).objectFit || '',
      width: rect.width,
      height: rect.height,
    };
  });
  const objectFitViolations = imgs.filter((img) => img.objectFit === 'cover');

  // Best-effort heuristic only: grid-card candidates are gridcells,
  // card/tile elements, images, and immediate image ancestors. A
  // candidate is risky when it has a transform transition or a
  // scale/translate (especially hover) class. Never mutates the app.
  const candidateSet = new Set();
  document
    .querySelectorAll('[role="gridcell"], [class*="card"], [class*="tile"]')
    .forEach((el) => {
      if (isVisible(el)) candidateSet.add(el);
    });
  imgEls.forEach((img) => {
    candidateSet.add(img);
    let node = img.parentElement;
    let depth = 0;
    while (node && depth < 4 && node.nodeType === 1) {
      candidateSet.add(node);
      node = node.parentElement;
      depth += 1;
    }
  });
  const hoverTransformViolations = [];
  candidateSet.forEach((el) => {
    if (!isVisible(el) || hoverTransformViolations.length >= 20) return;
    const cls = String(el.className || '');
    const style = getComputedStyle(el);
    const transition = `${style.transitionProperty || ''} ${style.transition || ''}`;
    const tokens = cls.split(/\s+/).filter(Boolean);
    const hasTransformTransition = /transform/.test(transition);
    const hasScaleTranslateClass = tokens.some(
      (token) => /(^|:)scale-/.test(token) || /(^|:)translate-/.test(token),
    );
    const hasHoverTransformClass = tokens.some(
      (token) =>
        /(^|:)(group-)?hover:/.test(token) && /(scale|translate)/.test(token),
    );
    const hasInlineTransform = Boolean(
      el.style && el.style.transform && el.style.transform !== 'none',
    );
    if (
      hasHoverTransformClass ||
      hasScaleTranslateClass ||
      hasTransformTransition ||
      hasInlineTransform
    ) {
      hoverTransformViolations.push({
        tag: (el.tagName || '').toLowerCase(),
        label: (el.getAttribute('aria-label') || '').slice(0, 80),
        className: cls.slice(0, 200),
        transform: style.transform || '',
        transitionProperty: style.transitionProperty || '',
      });
    }
  });
  const hoverTransformRisk = hoverTransformViolations.length > 0;

  const bareMidGreyText = [];
  const badDestructivePair = [];
  const allElements = document.body
    ? [...document.body.querySelectorAll('*')]
    : [];
  allElements.forEach((el) => {
    const text = directText(el);
    if (!text || !isVisible(el)) return;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style') return;
    const style = getComputedStyle(el);
    const bg = effectiveBackground(el);
    const fg = composite(parseColor(style.color), [...bg, 1]);
    const fgRounded = [Math.round(fg[0]), Math.round(fg[1]), Math.round(fg[2])];
    if (bg[0] === 119 && bg[1] === 119 && bg[2] === 119) {
      bareMidGreyText.push({
        tag,
        label: text.slice(0, 80),
        text: text.slice(0, 80),
        color: style.color,
        background: bg,
        backgroundCss: `rgb(${bg.join(', ')})`,
      });
    }
    if (
      fgRounded[0] === 242 &&
      fgRounded[1] === 121 &&
      fgRounded[2] === 121 &&
      bg[0] === 147 &&
      bg[1] === 0 &&
      bg[2] === 10
    ) {
      badDestructivePair.push({
        tag,
        label: text.slice(0, 80),
        text: text.slice(0, 80),
        color: style.color,
        background: bg,
        backgroundCss: `rgb(${bg.join(', ')})`,
      });
    }
  });

  const pass =
    objectFitViolations.length === 0 &&
    !hoverTransformRisk &&
    bareMidGreyText.length === 0 &&
    badDestructivePair.length === 0;
  return {
    pass,
    imgCount: imgs.length,
    objectFitCoverCount: objectFitViolations.length,
    objectFitViolations,
    hoverTransformRisk,
    hoverTransformViolations,
    bareMidGreyText,
    badDestructivePair,
  };
}

export async function auditFramingAndMotion(driver) {
  const result = await runInPage(driver, auditFramingAndMotionInPage);
  const source = result && typeof result === 'object' ? result : {};
  const violations = Array.isArray(source.objectFitViolations)
    ? source.objectFitViolations
    : [];
  const hoverViolations = Array.isArray(source.hoverTransformViolations)
    ? source.hoverTransformViolations
    : [];
  const bareMidGreyText = Array.isArray(source.bareMidGreyText)
    ? source.bareMidGreyText
    : [];
  const badDestructivePair = Array.isArray(source.badDestructivePair)
    ? source.badDestructivePair
    : [];
  const hoverTransformRisk =
    typeof source.hoverTransformRisk === 'boolean'
      ? source.hoverTransformRisk
      : hoverViolations.length > 0;
  const framing = {
    pass: false,
    imgCount: source.imgCount ?? 0,
    objectFitCoverCount: source.objectFitCoverCount ?? violations.length,
    objectFitViolations: violations,
    hoverTransformRisk,
    hoverTransformViolations: hoverViolations,
    bareMidGreyText,
    badDestructivePair,
  };
  framing.pass =
    typeof source.pass === 'boolean'
      ? source.pass
      : violations.length === 0 &&
        framing.objectFitCoverCount === 0 &&
        !hoverTransformRisk &&
        bareMidGreyText.length === 0 &&
        badDestructivePair.length === 0;
  return framing;
}

// ---------------------------------------------------------------------------
// 5. auditContrastAndPickAchromatic
// ---------------------------------------------------------------------------

function auditContrastAndPickAchromaticInPage() {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const parseColor = (value) => {
    if (!value) return [0, 0, 0, 0];
    const raw = String(value).trim().toLowerCase();
    if (raw === 'transparent') return [0, 0, 0, 0];
    if (raw === 'black') return [0, 0, 0, 1];
    if (raw === 'white') return [255, 255, 255, 1];
    const tokenMatch =
      /(#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|oklch|oklab|lch|lab|color)\([^)]+\))/.exec(
        raw,
      );
    if (!tokenMatch) return [0, 0, 0, 0];
    const token = tokenMatch[1];
    if (token.startsWith('#')) {
      let hex = token.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        hex = [...hex].map((c) => c + c).join('');
      }
      if (hex.length === 6) hex += 'ff';
      if (hex.length !== 8) return [0, 0, 0, 0];
      const n = parseInt(hex, 16);
      return [
        (n >> 24) & 255,
        (n >> 16) & 255,
        (n >> 8) & 255,
        (n & 255) / 255,
      ];
    }
    const fn = /^([a-z]+)\(([^)]+)\)$/.exec(token);
    if (!fn) return [0, 0, 0, 0];
    const name = fn[1];
    const tokens = fn[2]
      .replace('/', ',')
      .split(/[,\s]+/)
      .filter(Boolean);
    const pctVal = (tok) =>
      !tok ? 0 : tok.endsWith('%') ? parseFloat(tok) / 100 : parseFloat(tok);
    const alpha = tokens.length > 3 ? pctVal(tokens[3]) : 1;
    const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    const withAlpha = (rgb) => [
      clamp255(rgb[0]),
      clamp255(rgb[1]),
      clamp255(rgb[2]),
      clamp01(alpha),
    ];
    const linToRgb255 = (lin) =>
      withAlpha(
        lin.map((v) => {
          const c =
            v <= 0.0031308
              ? 12.92 * v
              : 1.055 * Math.pow(Math.max(v, 0), 1 / 2.4) - 0.055;
          return c * 255;
        }),
      );
    const hueDeg = (tok) => {
      const v = parseFloat(tok) || 0;
      if (tok && tok.endsWith('rad')) return (v * 180) / Math.PI;
      if (tok && tok.endsWith('turn')) return v * 360;
      if (tok && tok.endsWith('grad')) return v * 0.9;
      return v;
    };
    if (name === 'rgb' || name === 'rgba') {
      const ch = (tok) =>
        tok && tok.endsWith('%') ? pctVal(tok) * 255 : parseFloat(tok) || 0;
      return withAlpha([ch(tokens[0]), ch(tokens[1]), ch(tokens[2])]);
    }
    if (name === 'hsl' || name === 'hsla') {
      const h = (((hueDeg(tokens[0]) % 360) + 360) % 360) / 360;
      const s = pctVal(tokens[1]);
      const l = pctVal(tokens[2]);
      const hue2rgb = (p, q, t) => {
        let tt = t;
        if (tt < 0) tt += 1;
        if (tt > 1) tt -= 1;
        if (tt < 1 / 6) return p + (q - p) * 6 * tt;
        if (tt < 1 / 2) return q;
        if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
        return p;
      };
      let r = l;
      let g = l;
      let b = l;
      if (s !== 0) {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1 / 3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1 / 3);
      }
      return withAlpha([r * 255, g * 255, b * 255]);
    }
    if (name === 'color') {
      const off = tokens[0] === 'srgb' ? 1 : 0;
      const a2 = tokens.length > off + 3 ? pctVal(tokens[off + 3]) : 1;
      return [
        clamp255(pctVal(tokens[off]) * 255),
        clamp255(pctVal(tokens[off + 1]) * 255),
        clamp255(pctVal(tokens[off + 2]) * 255),
        clamp01(a2),
      ];
    }
    const oklabToRgb = (L, a, b) => {
      const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
      const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
      const s_ = L - 0.0894841775 * a - 1.291485548 * b;
      const l3 = l_ ** 3;
      const m3 = m_ ** 3;
      const s3 = s_ ** 3;
      return linToRgb255([
        4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
        -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
        -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
      ]);
    };
    const labToRgb = (Lstar, a, b) => {
      const fy = (Lstar + 16) / 116;
      const fx = fy + a / 500;
      const fz = fy - b / 200;
      const eps = 216 / 24389;
      const kap = 24389 / 27;
      const xr = fx ** 3 > eps ? fx ** 3 : (116 * fx - 16) / kap;
      const yr = Lstar > kap * eps ? fy ** 3 : Lstar / kap;
      const zr = fz ** 3 > eps ? fz ** 3 : (116 * fz - 16) / kap;
      const x = xr * 0.95047;
      const y = yr;
      const z = zr * 1.08883;
      return linToRgb255([
        3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
        -0.969266 * x + 1.8760108 * y + 0.04151752 * z,
        0.0556434 * x - 0.2040259 * y + 1.0572252 * z,
      ]);
    };
    if (name === 'oklch') {
      const rad = (hueDeg(tokens[2]) * Math.PI) / 180;
      const c = parseFloat(tokens[1]) || 0;
      return oklabToRgb(
        pctVal(tokens[0]),
        c * Math.cos(rad),
        c * Math.sin(rad),
      );
    }
    if (name === 'oklab') {
      return oklabToRgb(
        pctVal(tokens[0]),
        parseFloat(tokens[1]) || 0,
        parseFloat(tokens[2]) || 0,
      );
    }
    if (name === 'lab') {
      return labToRgb(
        pctVal(tokens[0]) * 100,
        parseFloat(tokens[1]) || 0,
        parseFloat(tokens[2]) || 0,
      );
    }
    if (name === 'lch') {
      const rad = (hueDeg(tokens[2]) * Math.PI) / 180;
      const c = parseFloat(tokens[1]) || 0;
      return labToRgb(
        pctVal(tokens[0]) * 100,
        c * Math.cos(rad),
        c * Math.sin(rad),
      );
    }
    return [0, 0, 0, 0];
  };
  const composite = (fg, bg) => {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      a + bg[3] * (1 - a),
    ];
  };
  const effectiveBackground = (el) => {
    const layers = [];
    let node = el;
    while (node && node.nodeType === 1) {
      layers.push(parseColor(getComputedStyle(node).backgroundColor));
      node = node.parentElement;
    }
    let result = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      result = composite(layers[i], result);
    }
    return [
      Math.round(result[0]),
      Math.round(result[1]),
      Math.round(result[2]),
    ];
  };
  const relativeLuminance = (rgb) => {
    const channel = (value) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return (
      0.2126 * channel(rgb[0]) +
      0.7152 * channel(rgb[1]) +
      0.0722 * channel(rgb[2])
    );
  };
  const contrastRatio = (a, b) => {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    const lighter = Math.max(la, lb);
    const darker = Math.min(la, lb);
    return (lighter + 0.05) / (darker + 0.05);
  };
  const round3 = (value) => Math.round(value * 1000) / 1000;
  const directText = (el) => {
    let text = '';
    const children = el.childNodes ? [...el.childNodes] : [];
    children.forEach((child) => {
      if (child.nodeType === 3) text += child.nodeValue || '';
    });
    return text.replace(/\s+/g, ' ').trim();
  };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label') || '';
    const text = (el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    return (aria || text).slice(0, 80);
  };
  const selectorOf = (el) => {
    const escIdent = (s) =>
      typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function'
        ? CSS.escape(s)
        : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
    const escAttr = (s) => String(s).replace(/"/g, '\\"');
    const tag = (el.tagName || '').toLowerCase();
    const id = el.getAttribute('id') || '';
    const classes = String(el.className || '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .map((c) => `.${escIdent(c)}`)
      .join('');
    const role = el.getAttribute('role') || '';
    const aria = el.getAttribute('aria-label') || '';
    const testId = el.getAttribute('data-testid') || '';
    return (
      `${tag}${id ? `#${escIdent(id)}` : ''}${classes}` +
      `${testId ? `[data-testid="${escAttr(testId)}"]` : ''}` +
      `${role ? `[role="${escAttr(role)}"]` : ''}` +
      `${aria ? `[aria-label="${escAttr(aria.slice(0, 60))}"]` : ''}`
    );
  };
  const cumulativeOpacity = (el) => {
    let opacity = 1;
    let node = el;
    while (node && node.nodeType === 1) {
      const parsed = parseFloat(getComputedStyle(node).opacity);
      if (!Number.isNaN(parsed)) opacity *= parsed;
      node = node.parentElement;
    }
    return opacity;
  };
  const tokenRgb = (name) => {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue(name)
      .trim();
    if (!raw) return null;
    const wrapped =
      /^-?[\d.]+/.test(raw) && !/^(rgb|hsl|#)/i.test(raw) ? `hsl(${raw})` : raw;
    const parsed = parseColor(wrapped);
    return parsed && parsed[3] > 0
      ? [Math.round(parsed[0]), Math.round(parsed[1]), Math.round(parsed[2])]
      : null;
  };
  const strongBorderToken =
    tokenRgb('--border-strong') ||
    tokenRgb('--lx-border-strong') ||
    tokenRgb('--sidebar-border');
  const hairlineBorderToken = tokenRgb('--border') || tokenRgb('--input');
  const rgbClose = (a, b, tol = 3) =>
    Boolean(
      a &&
        b &&
        Math.abs(a[0] - b[0]) <= tol &&
        Math.abs(a[1] - b[1]) <= tol &&
        Math.abs(a[2] - b[2]) <= tol,
    );
  // `--border-strong` is the design token for boundaries that identify
  // a control; `--border`/`--input` hairlines are decorative separators
  // (the app base layer applies `border-border` to every element).
  // Classify by the computed token colour so a hairline is never
  // reported as a failing interactive boundary, while a strong/other
  // boundary below 3:1 still fails honestly.
  const classifyBorder = (rgb, el) => {
    const cls = String(el.className || '');
    if (
      rgbClose(rgb, strongBorderToken) ||
      /border-strong|sidebar-border|lx-border/.test(cls)
    ) {
      return 'strong';
    }
    if (
      rgbClose(rgb, hairlineBorderToken) ||
      cls.includes('border-border') ||
      cls.includes('border-input')
    ) {
      return 'hairline';
    }
    return 'other';
  };
  const splitTopLevelCommas = (value) => {
    const out = [];
    let depth = 0;
    let current = '';
    for (const ch of String(value)) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        out.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) out.push(current);
    return out;
  };
  const parseRingShadows = (shadow) =>
    splitTopLevelCommas(shadow)
      .map((segment) => {
        const m = /^\s*(?:inset\s+)?0\s+0\s+0\s+([0-9.]+)px\s+(.+)$/.exec(
          segment.trim(),
        );
        if (!m) return null;
        const spread = parseFloat(m[1]);
        if (!(spread >= 1)) return null;
        const color = parseColor(m[2]);
        return color[3] > 0.05 ? { spread, color } : null;
      })
      .filter(Boolean);

  const canvasRoot = document.body || document.documentElement;
  const canvasBg = canvasRoot
    ? effectiveBackground(canvasRoot)
    : [255, 255, 255];
  const isDark = relativeLuminance(canvasBg) < 0.5;

  const allElements = document.body
    ? [...document.body.querySelectorAll('*')]
    : [];
  const textFailures = [];
  let lowestTextRatio = null;
  let sampledText = 0;
  for (const el of allElements) {
    if (sampledText >= 40) break;
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'script' || tag === 'style') continue;
    if (!isVisible(el)) continue;
    const text = directText(el);
    if (!text) continue;
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
      continue;
    }
    // Visually-hidden (`sr-only` clipped 1x1), aria-hidden, and
    // fieldset-disabled text is not rendered foreground copy.
    const srRect = el.getBoundingClientRect();
    if (srRect.width <= 2 && srRect.height <= 2) continue;
    if (
      String(el.className || '')
        .split(/\s+/)
        .includes('sr-only')
    )
      continue;
    if (
      typeof el.closest === 'function' &&
      el.closest('[aria-hidden="true"], fieldset[disabled]')
    ) {
      continue;
    }
    // Dimmed overlays (e.g. rejected cards at 0.42 opacity) are exempt
    // from the text threshold; the sampler already skips them.
    const opacity = cumulativeOpacity(el);
    if (opacity < 0.5) continue;
    const style = getComputedStyle(el);
    const fontSize = parseFloat(style.fontSize) || 0;
    const weight = style.fontWeight || '';
    const bold =
      weight === 'bold' || weight === 'bolder' || parseInt(weight, 10) >= 700;
    const isLarge = fontSize >= 24 || (fontSize >= 18.66 && bold);
    const threshold = isLarge ? 3.0 : 4.5;
    const bg = effectiveBackground(el);
    const fg = composite(parseColor(style.color), [...bg, 1]);
    const ratio = contrastRatio(fg, bg);
    sampledText += 1;
    if (lowestTextRatio === null || ratio < lowestTextRatio) {
      lowestTextRatio = ratio;
    }
    if (ratio < threshold) {
      textFailures.push({
        tag,
        selector: selectorOf(el),
        label: text.slice(0, 80),
        text: text.slice(0, 80),
        ratio: round3(ratio),
        threshold,
        fontSize,
        color: style.color,
        background: bg,
        backgroundCss: `rgb(${bg.join(', ')})`,
        opacity: Math.round(opacity * 1000) / 1000,
      });
    }
  }

  const borderFailures = [];
  const hairlineBorders = [];
  let lowestBorderRatio = null;
  let lowestHairlineBorderRatio = null;
  let sampledBorders = 0;
  let sampledHairlines = 0;
  let noBorderCount = 0;
  const bordered = [
    ...document.querySelectorAll(
      'button, a[href], input, select, textarea, [role="radio"], [role="switch"], [role="checkbox"], [role="tab"]',
    ),
  ];
  for (const el of bordered) {
    if (sampledBorders + sampledHairlines >= 40) break;
    if (!isVisible(el)) continue;
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') {
      continue;
    }
    if (
      typeof el.closest === 'function' &&
      el.closest('fieldset[disabled], [aria-hidden="true"]')
    ) {
      continue;
    }
    if (cumulativeOpacity(el) < 0.5) continue;
    const style = getComputedStyle(el);
    if (style.pointerEvents === 'none') continue;
    // Sample per-side longhands first (Tailwind `border` utilities set
    // borderTopWidth/borderTopColor/...), then the `borderWidth` /
    // `borderStyle` / `borderColor` shorthands, then fall back to any
    // computed borderColor whose style is not `none`, and finally to a
    // box-shadow ring color. This keeps lowestBorderRatio non-null for
    // real borders instead of silently sampling nothing.
    const candidates = [];
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      candidates.push({
        width: parseFloat(style[`border${side}Width`]),
        styleName: style[`border${side}Style`],
        color: parseColor(style[`border${side}Color`]),
      });
    }
    candidates.push({
      width: parseFloat(style.borderWidth),
      styleName: style.borderStyle,
      color: parseColor(style.borderColor),
    });
    const validStyle = (c) =>
      c.styleName !== 'none' && c.styleName !== 'hidden';
    // Only a rendered border (>=1px with a visible style) counts as a
    // boundary. A zero-width `border-color` utility is not sampled.
    const chosen =
      candidates.find(
        (c) => c.width >= 1 && validStyle(c) && c.color[3] > 0.05,
      ) || null;
    let borderColor = chosen ? chosen.color : null;
    let borderWidth = chosen ? chosen.width : null;
    let borderStyleName = chosen ? chosen.styleName : null;
    let borderSource = chosen ? 'border' : 'none';
    if (!borderColor) {
      // A box-shadow counts only when it is a ring (`0 0 0 Npx`),
      // never a drop shadow: `shadow-sm`/`shadow-md` elevation
      // shading was previously misread as a near-1:1 "border".
      const rings = parseRingShadows(style.boxShadow || '');
      if (rings.length) {
        const preferred =
          rings.find((r) => classifyBorder(r.color, el) === 'strong') ||
          rings[0];
        borderColor = preferred.color;
        borderWidth = preferred.spread;
        borderStyleName = 'ring';
        borderSource = 'box-shadow-ring';
      }
    }
    if (!borderColor) {
      noBorderCount += 1;
      continue;
    }
    const bg = effectiveBackground(el);
    const fg = composite(borderColor, [...bg, 1]);
    const ratio = contrastRatio(fg, bg);
    const borderRgb = [
      Math.round(borderColor[0]),
      Math.round(borderColor[1]),
      Math.round(borderColor[2]),
    ];
    const kind = classifyBorder(borderRgb, el);
    const entry = {
      tag: (el.tagName || '').toLowerCase(),
      selector: selectorOf(el),
      kind,
      label: labelOf(el),
      text: labelOf(el),
      ratio: round3(ratio),
      threshold: 3.0,
      borderColor,
      borderColorCss: `rgba(${borderRgb.join(', ')}, ${borderColor[3]})`,
      borderWidth,
      borderStyle: borderStyleName,
      borderSource,
      background: bg,
      backgroundCss: `rgb(${bg.join(', ')})`,
    };
    if (kind === 'hairline') {
      // Decorative `--border` hairline: recorded for diagnostics,
      // never counted as a failing interactive boundary.
      sampledHairlines += 1;
      if (
        lowestHairlineBorderRatio === null ||
        ratio < lowestHairlineBorderRatio
      ) {
        lowestHairlineBorderRatio = ratio;
      }
      hairlineBorders.push(entry);
      continue;
    }
    sampledBorders += 1;
    if (lowestBorderRatio === null || ratio < lowestBorderRatio) {
      lowestBorderRatio = ratio;
    }
    if (ratio < 3.0) {
      borderFailures.push(entry);
    }
  }

  const pickBadges = [];
  for (const el of allElements) {
    if (!isVisible(el)) continue;
    const aria = el.getAttribute('aria-label') || '';
    const direct = directText(el);
    const full = (el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    const tag = (el.tagName || '').toLowerCase();
    const isPickButton =
      el.getAttribute('aria-pressed') !== null &&
      /pick/i.test(`${aria} ${direct} ${full}`);
    const matches =
      /picked/i.test(aria) ||
      /^picked\b/i.test(direct) ||
      (/^picked\b/i.test(full) && full.length <= 32) ||
      isPickButton;
    if (!matches) continue;
    const bg = effectiveBackground(el);
    const spread =
      Math.max(bg[0], bg[1], bg[2]) - Math.min(bg[0], bg[1], bg[2]);
    pickBadges.push({
      tag,
      label: (aria || direct || full).slice(0, 80),
      text: (aria || direct || full).slice(0, 80),
      background: bg,
      backgroundCss: `rgb(${bg.join(', ')})`,
      spread,
      achromatic: spread <= 4,
    });
  }

  return {
    isDark,
    canvasBg,
    canvasBgCss: `rgb(${canvasBg.join(', ')})`,
    lowestTextRatio: lowestTextRatio === null ? null : round3(lowestTextRatio),
    textFailures,
    lowestBorderRatio:
      lowestBorderRatio === null ? null : round3(lowestBorderRatio),
    borderFailures,
    sampledText,
    sampledBorders,
    sampledHairlineBorders: sampledHairlines,
    noBorderCount,
    lowestHairlineBorderRatio:
      lowestHairlineBorderRatio === null
        ? null
        : round3(lowestHairlineBorderRatio),
    hairlineBorders: [...hairlineBorders]
      .sort((a, b) => a.ratio - b.ratio)
      .slice(0, 8),
    borderTokens: { strong: strongBorderToken, hairline: hairlineBorderToken },
    pickBadges,
    pickAchromaticPass: pickBadges.every((badge) => badge.achromatic),
  };
}

export async function auditContrastAndPickAchromatic(driver) {
  const result = await runInPage(driver, auditContrastAndPickAchromaticInPage);
  const source = result && typeof result === 'object' ? result : {};
  const pickBadges = Array.isArray(source.pickBadges) ? source.pickBadges : [];
  const canvasBg = Array.isArray(source.canvasBg) ? source.canvasBg : null;
  return {
    isDark: Boolean(source.isDark),
    canvasBg: canvasBg || [255, 255, 255],
    canvasBgCss:
      source.canvasBgCss ||
      (canvasBg ? `rgb(${canvasBg.join(', ')})` : 'rgb(255, 255, 255)'),
    lowestTextRatio: toNumberOrNull(source.lowestTextRatio),
    textFailures: Array.isArray(source.textFailures) ? source.textFailures : [],
    lowestBorderRatio: toNumberOrNull(source.lowestBorderRatio),
    borderFailures: Array.isArray(source.borderFailures)
      ? source.borderFailures
      : [],
    sampledText:
      typeof source.sampledText === 'number' ? source.sampledText : 0,
    sampledBorders:
      typeof source.sampledBorders === 'number' ? source.sampledBorders : 0,
    sampledHairlineBorders:
      typeof source.sampledHairlineBorders === 'number'
        ? source.sampledHairlineBorders
        : 0,
    noBorderCount:
      typeof source.noBorderCount === 'number' ? source.noBorderCount : 0,
    lowestHairlineBorderRatio: toNumberOrNull(source.lowestHairlineBorderRatio),
    hairlineBorders: Array.isArray(source.hairlineBorders)
      ? source.hairlineBorders
      : [],
    borderTokens:
      source.borderTokens && typeof source.borderTokens === 'object'
        ? source.borderTokens
        : { strong: null, hairline: null },
    pickBadges,
    pickAchromaticPass:
      typeof source.pickAchromaticPass === 'boolean'
        ? source.pickAchromaticPass
        : pickBadges.every((badge) => badge && badge.achromatic),
  };
}

// ---------------------------------------------------------------------------
// 6. sampleElementImageColor
// ---------------------------------------------------------------------------

async function sampleElementImageColorInPage(locator) {
  const errText = (error) =>
    String(error && error.message ? error.message : error);
  const isSecurityError = (error) =>
    Boolean(
      error &&
        (error.name === 'SecurityError' ||
          /securityerror|insecure|tainted/i.test(errText(error))),
    );
  const drawAndSample = (source) => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2d canvas context unavailable');
    }
    ctx.drawImage(source, 0, 0, 8, 8);
    const data = ctx.getImageData(0, 0, 8, 8).data;
    let r = 0;
    let g = 0;
    let b = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0) {
        r += data[i];
        g += data[i + 1];
        b += data[i + 2];
        count += 1;
      }
    }
    if (!count) {
      throw new Error('sampled image has no opaque pixels');
    }
    return [
      Math.round(r / count),
      Math.round(g / count),
      Math.round(b / count),
    ];
  };
  try {
    let img = null;
    if (typeof locator === 'string') {
      img = document.querySelector(locator);
    } else if (locator && locator.nodeType === 1) {
      img = locator;
    } else if (locator && typeof locator === 'object') {
      img = locator;
    }
    if (
      img &&
      typeof img === 'object' &&
      (img.tagName || '').toUpperCase() !== 'IMG' &&
      typeof img.querySelector === 'function'
    ) {
      img = img.querySelector('img') || img;
    }
    if (!img) {
      return {
        ok: false,
        avgRgb: [0, 0, 0],
        error: `no element matched ${String(locator)}`,
      };
    }
    const src =
      img.currentSrc ||
      (typeof img.getAttribute === 'function' ? img.getAttribute('src') : '') ||
      img.src ||
      '';
    try {
      return { ok: true, avgRgb: drawAndSample(img), src };
    } catch (error) {
      if (!isSecurityError(error)) throw error;
      // Tainted-canvas (loopback media) fallback: re-fetch the image and
      // decode it via createImageBitmap, then sample the bitmap instead
      // of the cross-origin <img>. Never hack CORS in the app.
      try {
        if (!src || typeof fetch !== 'function') {
          throw new Error('no fetchable image src for CORS fallback');
        }
        const response = await fetch(src);
        if (!response.ok) {
          throw new Error(`fetch ${src} failed: ${response.status}`);
        }
        const blob = await response.blob();
        let decoded = null;
        if (typeof createImageBitmap === 'function') {
          decoded = await createImageBitmap(blob);
        } else if (typeof Image === 'function') {
          decoded = await new Promise((resolve, reject) => {
            const probe = new Image();
            probe.onload = () => resolve(probe);
            probe.onerror = () =>
              reject(new Error('decoded image failed to load'));
            probe.src = URL.createObjectURL(blob);
          });
        } else {
          throw new Error('no image decoder available for CORS fallback');
        }
        try {
          return { ok: true, avgRgb: drawAndSample(decoded), src };
        } finally {
          if (decoded && typeof decoded.close === 'function') decoded.close();
        }
      } catch (fallbackError) {
        return {
          ok: false,
          avgRgb: [0, 0, 0],
          skippedCors: true,
          src,
          error: errText(fallbackError),
        };
      }
    }
  } catch (error) {
    return {
      ok: false,
      avgRgb: [0, 0, 0],
      error: errText(error),
    };
  }
}

async function resolveImageLocator(driver, locator) {
  if (typeof locator === 'string') return locator;
  if (!locator || typeof locator !== 'object') return locator;
  if ('nodeType' in locator || 'tagName' in locator) return locator;
  // selenium-webdriver By.css(...) objects carry { using, value }.
  if (locator.using === 'css selector' && typeof locator.value === 'string') {
    return locator.value;
  }
  if (typeof locator.selector === 'string') return locator.selector;
  if (typeof locator.css === 'string') return locator.css;
  const text = typeof locator.toString === 'function' ? String(locator) : '';
  const looksLikeBy = /^By[.(]/.test(text);
  if (looksLikeBy && driver && typeof driver.findElement === 'function') {
    try {
      return await driver.findElement(locator);
    } catch {
      return locator;
    }
  }
  // Otherwise assume a WebElement (or DOM element from a mock driver)
  // and pass it straight through to the page.
  return locator;
}

export async function sampleElementImageColor(driver, cssOrImgLocator) {
  const locator = await resolveImageLocator(driver, cssOrImgLocator);
  const result = await runInPage(
    driver,
    sampleElementImageColorInPage,
    locator,
  );
  const source = result && typeof result === 'object' ? result : {};
  const avgRgb = Array.isArray(source.avgRgb) ? source.avgRgb : [0, 0, 0];
  const sampled = {
    ok: Boolean(source.ok),
    avgRgb: [
      Math.round(avgRgb[0] || 0),
      Math.round(avgRgb[1] || 0),
      Math.round(avgRgb[2] || 0),
    ],
  };
  if (source.error) sampled.error = String(source.error);
  if (source.skippedCors) {
    sampled.skippedCors = true;
    sampled.src = source.src ? String(source.src) : '';
    // Node-side fallback for loopback media: fetch the bytes (no CORS in
    // Node) and hash them so callers can still verify distinct images.
    if (sampled.src) {
      try {
        const url = new URL(sampled.src);
        if (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          (url.hostname === '127.0.0.1' || url.hostname === 'localhost')
        ) {
          const signal =
            typeof AbortSignal !== 'undefined' &&
            typeof AbortSignal.timeout === 'function'
              ? AbortSignal.timeout(5000)
              : undefined;
          const response = await fetch(sampled.src, { signal });
          if (response.ok) {
            const bytes = Buffer.from(await response.arrayBuffer());
            sampled.fetchedBytesHash = createHash('sha256')
              .update(bytes)
              .digest('hex');
            sampled.fetchedBytes = bytes.length;
          }
        }
      } catch {
        // Hash fallback is best-effort; skippedCors/src remain available.
      }
    }
  } else if (source.src) {
    sampled.src = String(source.src);
  }
  return sampled;
}

// ---------------------------------------------------------------------------
// 7. buildCheck
// ---------------------------------------------------------------------------

export function buildCheck(
  id,
  source,
  title,
  status,
  expected,
  actual,
  extra = {},
) {
  return { id, source, title, status, expected, actual, ...extra };
}
