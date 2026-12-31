import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as L from './lib.mjs';
import * as S from '../lib/spec-checks.mjs';
import { runExtendedChecks } from './spec-extended.mjs';
const { By, Key } = L;
const sleep = L.sleep;
const connect = L.connect;
const writeEnv = L.writeEnv;
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const resP = (v) => (v.includes('/') ? path.resolve(v) : v);
const BIN = resP(
  process.env.LIXA_BIN ||
    path.join(ROOT, 'src-tauri/target/release/lixa-gallery'),
);
const LAUNCHER = resP(
  process.env.LIXA_LAUNCHER || path.join(ROOT, 'e2e/lib/launch.sh'),
);
const OUT = path.resolve(
  process.env.LIXA_OUT || path.join(ROOT, 'e2e/out/spec-acceptance'),
);
const FIXTURES = path.resolve(
  process.env.LIXA_FIXTURES || path.join(OUT, 'fixtures'),
);
const ENV_FILE =
  process.env.LIXA_E2E_ENV || '/tmp/lixa-e2e-spec-acceptance.env';
const FN_FILE =
  process.env.LIXA_SCENARIO_FILE || path.join(OUT, 'scenario.txt');
let driver = null;
const checks = [],
  screenshots = [],
  errors = [],
  copyAudits = [];
let tc04Done = false,
  homeShell = null,
  snap0 = null,
  openHow = '';
let burstBadge = '',
  bracketBadge = '',
  dupBadge = '',
  t7 = { baseIdx: 0, rejectIdx: 1 };
const J = (s) => JSON.parse(s);
const D_SNAP = J(
  '{"cells":0,"loaded":0,"failed":0,"loading":0,"picked":null,"photoCount":null,"dark":false}',
);
const D_DLG = J(
  '{"present":false,"ariaLabel":null,"decodedImgCount":0,"imgCount":0,"objectFitCoverCount":0,"overflowPx":0,"text":"","filmstrip":{"classPresent":false,"computedOverflowX":null}}',
);
const D_SHELL = J(
  '{"horizontalOverflowPx":0,"dragRegionViolations":[],"commandBarHeight":null,"statusBarHeight":null,"smallTargets":[],"topLevelSlideshow":true,"remoteAssets":[{"error":"audit unavailable"}]}',
);
const D_FRAM = J(
  '{"objectFitCoverCount":0,"objectFitViolations":[],"hoverTransformRisk":true,"hoverTransformViolations":[],"bareMidGreyText":[],"badDestructivePair":[]}',
);
const D_CON = J(
  '{"isDark":false,"canvasBg":[255,255,255],"lowestTextRatio":null,"textFailures":[],"lowestBorderRatio":null,"borderFailures":[],"sampledBorders":0,"sampledHairlineBorders":0,"hairlineBorders":[],"lowestHairlineBorderRatio":null,"pickBadges":[],"pickAchromaticPass":false}',
);
const short = (v, n = 220) =>
  String(v ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);
const errText = (e) => String(e?.message || e);
const att = (f, fb) =>
  Promise.resolve()
    .then(f)
    .catch(() => fb);
function record(a, src, title, status, exp, act, extra = {}) {
  const c =
    a && typeof a === 'object' && a.id
      ? a
      : S.buildCheck(a, src, title, status, exp, act, extra);
  checks.push(c);
  console.log(`${c.id} ${c.status} — ${short(c.title || c.actual, 150)}`);
  return c;
}
const done = (m, o, a) =>
  record(
    m.slice(0, 5),
    m.slice(6),
    m.slice(6),
    o ? 'pass' : 'fail',
    m.slice(6),
    a,
  );
async function capture(name) {
  const f = path.join(OUT, 'screenshots', `${name}.png`);
  const r = await att(async () => {
    await L.shot(driver, f);
    return true;
  }, null);
  (r ? screenshots : errors).push(r ? f : `capture ${name} failed`);
  return r ? f : null;
}
async function waitFor(...args) {
  const fn = args.find((a) => typeof a === 'function');
  const timeout = args.find((a) => typeof a === 'number') ?? 10000;
  if (!fn) return null;
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeout) {
    try {
      last = await fn();
      if (last) return last;
    } catch {
      /* keep polling */
    }
    await sleep(200);
  }
  return last;
}
const W = (fn, ms = 10000) => waitFor(fn, ms);
const JS_CLICK_PREFLIGHT = `return (()=>{const el=arguments[0];if(!el||el.nodeType!==1)return{found:false};const style=getComputedStyle(el);const rect=el.getBoundingClientRect();const visible=style.display!=='none'&&style.visibility!=='hidden'&&style.opacity!=='0'&&rect.width>0&&rect.height>0;let enabled=true;try{enabled=!el.disabled&&el.getAttribute('aria-disabled')!=='true'}catch(e){enabled=true}const fxarr=[0.5,0.25,0.75];let unobstructed=false;for(const fx of fxarr){for(const fy of fxarr){const x=rect.left+rect.width*fx;const y=rect.top+rect.height*fy;if(x<0||y<0||x>window.innerWidth||y>window.innerHeight)continue;const hit=document.elementFromPoint(x,y);if(hit&&(hit===el||el.contains(hit))){unobstructed=true;break}}if(unobstructed)break}return{found:true,visible,enabled,unobstructed}})()`;
async function clickSmart(
  locatorOrEl,
  { verify, label = '', nativeFirst = false } = {},
) {
  let el = locatorOrEl;
  const resolve = async () => {
    if (el && typeof el.click === 'function') return el;
    el =
      typeof el === 'string'
        ? await driver.findElement(
            el.startsWith('/') ? By.xpath(el) : By.css(el),
          )
        : await driver.findElement(el);
    return el;
  };
  const resolved = await att(async () => resolve(), null);
  if (!resolved) return { ok: false, method: 'not-found', label };
  el = resolved;
  const preflight = async () =>
    att(async () => driver.executeScript(JS_CLICK_PREFLIGHT, el), null);
  let pre = await preflight();
  if (pre && (pre.visible === false || pre.unobstructed === false)) {
    await att(async () =>
      driver.executeScript(
        'arguments[0].scrollIntoView({block:"center",inline:"nearest"})',
        el,
      ),
    );
    await sleep(200);
    pre = (await preflight()) || pre;
  }
  if (pre && pre.found) {
    if (pre.visible === false)
      return { ok: false, method: 'not-visible', label };
    if (pre.enabled === false) return { ok: false, method: 'disabled', label };
    if (pre.unobstructed === false)
      return { ok: false, method: 'obstructed', label };
  }
  const vOk = async () =>
    Boolean(await W(async () => ((await verify()) ? true : null), 1500));
  if (nativeFirst) {
    const clicked = await att(async () => {
      await el.click();
      return true;
    }, false);
    if (!clicked) return { ok: false, method: 'native', label };
    return { ok: verify ? await vOk() : true, method: 'native', label };
  }
  const clicked = await att(async () => {
    await driver.executeScript('arguments[0].click()', el);
    return true;
  }, false);
  if (!clicked) return { ok: false, method: 'js', label };
  return { ok: verify ? await vOk() : true, method: 'js', label };
}
const press = (k, n = 1) => att(async () => L.pressKeys(driver, k, n));
const esc = () => press(Key.ESCAPE);
const ctrlZ = () => press(Key.chord(Key.CONTROL, 'z'));
const txt = async (n = 12000) =>
  att(
    async () =>
      driver.executeScript(
        'return document.body?document.body.innerText.slice(0,arguments[0]):""',
        n,
      ),
    '',
  );
const snap = async () => att(async () => L.snapshot(driver), D_SNAP);
const cnt = async () => {
  const s = await snap();
  const t = await txt();
  const r = t.match(/(\d+)\s+rejected/i) || t.match(/rejected\s*\(?(\d+)\)?/i);
  return {
    snap: s,
    text: t,
    picked: s.picked ?? null,
    rejected: r ? Number(r[1]) : null,
  };
};
const waitCnt = async (k, v, ms = 3000) =>
  W(async () => {
    const c = await cnt();
    return c[k] === v ? c : null;
  }, ms);
const pickedIs = async (v) => (await cnt()).picked === v;
const dlg = () => att(async () => S.topDialogState(driver), D_DLG);
const waitDlg = (pred, ms = 8000) =>
  W(async () => {
    const s = await dlg();
    return pred(s) ? s : null;
  }, ms);
const JS_CELLS = `return [...document.querySelectorAll('[role="gridcell"]')].map((c,i)=>{const sw=[...c.querySelectorAll('span')].map(s=>String(s.className||'')).filter(cl=>/bg-(rose|amber|emerald|sky|violet)-/.test(cl)).join(' ');return{i,t:(c.innerText||c.textContent||'').replace(/\\s+/g,' ').trim().slice(0,200),a:c.getAttribute('aria-label')||'',sw}})`;
const cells = async () => att(async () => driver.executeScript(JS_CELLS), []);
async function focusIdx(i) {
  const els = await att(
    async () => driver.findElements(By.css('[role="gridcell"]')),
    [],
  );
  if (i < 0 || i >= els.length)
    return { ok: false, idx: i, how: 'range', text: '' };
  const how = await att(async () => {
    await driver.executeScript('arguments[0].click()', els[i]);
    return 'js';
  }, 'js-error');
  await sleep(250);
  // A gridcell click selects the photo AND opens the viewer
  // (selectedImage); grid shortcuts are dead while it is up and a
  // leaked viewer obstructs every later toolbar click (the TC-07 ->
  // TC-09/TC-10 cascade). Close it with Escape so the cell stays
  // selected/active on the grid, then put real DOM focus on the cell
  // (blurring any INPUT/SELECT/TEXTAREA that would swallow shortcut
  // keys via isTextEntry) before WebDriver key events are sent.
  const opened = await W(async () => {
    const s = await dlg();
    return s.present ? s : null;
  }, 1200);
  let viewerClosed = false;
  if (opened) {
    await esc();
    viewerClosed = Boolean(await waitDlg((s) => !s.present, 4000));
  }
  await att(async () =>
    driver.executeScript(
      'const a=document.activeElement; if (a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName||"")) a.blur(); arguments[0].focus();',
      els[i],
    ),
  );
  const text = await att(
    async () =>
      short(
        `${await els[i].getText()} ${await els[i].getAttribute('aria-label')}`,
      ),
    '',
  );
  return {
    ok: true,
    idx: i,
    how,
    text,
    viewerOpened: Boolean(opened),
    viewerClosed,
  };
}
async function focusFirst() {
  const i = await att(
    async () =>
      driver.executeScript(
        `return (()=>{const c=[...document.querySelectorAll('[role="gridcell"]')];const f=c.findIndex(x=>{const m=x.querySelector('img');return m&&m.complete&&m.naturalWidth>0});return f>=0?f:0})()`,
      ),
    0,
  );
  return focusIdx(i);
}
async function focusMatch(re, fallback) {
  const hit = (await cells()).find((c) => re.test(`${c.t} ${c.a}`));
  if (hit) return { ...(await focusIdx(hit.i)), how: 'text-match' };
  if (typeof fallback === 'number')
    return { ...(await focusIdx(fallback)), how: 'fallback-index' };
  return { ok: false, how: 'not-found', text: '', idx: -1 };
}
async function findBtns(text, contains = false) {
  const lit = L.xpathLiteral(text);
  const p = contains
    ? `contains(normalize-space(.),${lit})`
    : `normalize-space(.)=${lit}`;
  const xp = `//button[${p}]|//a[${p}]|//*[@role="button"][${p}]|//*[@role="menuitem"][${p}]|//*[@role="option"][${p}]|//*[@role="radio"][${p}]`;
  return att(async () => driver.findElements(By.xpath(xp)), []);
}
async function clickTxt(text, opts = {}) {
  let els = await findBtns(text, false);
  if (!els.length) els = await findBtns(text, true);
  for (const el of els.slice(0, 4)) {
    if (await att(async () => el.isDisplayed(), false))
      return clickSmart(el, { ...opts, label: opts.label || text });
  }
  return { ok: false, method: 'not-found', label: text };
}
const filtCells = async (nm, en) => {
  await clickTxt(nm);
  await sleep(550);
  return (await snap()).cells === en;
};
const JS_REGION = `return (()=>{const r=document.querySelector('div[role="region"][aria-label="Grouping"]');if(!r)return{present:false,text:''};const b=r.getBoundingClientRect();return{present:b.width>0&&b.height>0,text:r.innerText||''}})()`;
const region = async () =>
  att(async () => driver.executeScript(JS_REGION), {
    present: false,
    text: '',
  });
async function openGrp() {
  const b = await att(
    async () => driver.findElements(By.css('button[aria-label="Grouping"]')),
    [],
  );
  if (!b.length) return { ok: false, method: 'missing' };
  const r = await clickSmart(b[0], {
    label: 'Grouping',
    verify: async () => (await region()).present,
  });
  return { ok: r.ok || (await region()).present, method: r.method };
}
async function grpApplied(mode, el) {
  if (!(await region()).present) return true;
  const b = await att(
    async () => driver.findElements(By.css('button[aria-label="Grouping"]')),
    [],
  );
  if (b.length && (await att(async () => b[0].getText(), '')).includes(mode))
    return true;
  const s = await att(
    async () =>
      `${await el.getAttribute('aria-checked')} ${await el.getAttribute('aria-pressed')} ${await el.getAttribute('data-state')} ${await el.getAttribute('class')}`,
    '',
  );
  return /true|checked|selected|active/i.test(s);
}
async function clickGrpOpt(mode) {
  const lit = L.xpathLiteral(mode);
  const base = `//div[@role="region" and @aria-label="Grouping"]`;
  const xp = `${base}//button[contains(normalize-space(.),${lit})]|${base}//*[@role="menuitem"][contains(normalize-space(.),${lit})]|${base}//*[@role="option"][contains(normalize-space(.),${lit})]|${base}//*[@role="radio"][contains(normalize-space(.),${lit})]`;
  let chosen = null;
  for (const el of await att(
    async () => driver.findElements(By.xpath(xp)),
    [],
  )) {
    if (!(await att(async () => el.isDisplayed(), false))) continue;
    const t = short(await att(async () => el.getText(), ''));
    if (t === mode) {
      chosen = el;
      break;
    }
    if (!chosen && t.includes(mode)) chosen = el;
  }
  if (!chosen) return { ok: false, method: 'not-found' };
  const r = await clickSmart(chosen, {
    label: `Grouping:${mode}`,
    verify: async () => ((await grpApplied(mode, chosen)) ? true : null),
  });
  await sleep(300);
  return { ok: r.ok, method: r.method };
}
async function closePop() {
  for (let i = 0; i < 3; i += 1) {
    if (!(await region()).present) return true;
    await esc();
    if (await W(async () => (!(await region()).present ? true : null), 1500))
      return true;
  }
  const b = await att(
    async () => driver.findElements(By.css('button[aria-label="Grouping"]')),
    [],
  );
  if (b.length) await clickSmart(b[0], { label: 'Grouping (close popover)' });
  await sleep(500);
  return !(await region()).present;
}
async function setGrp(mode) {
  const o = await openGrp();
  if (!o.ok) return { ok: false, method: o.method };
  const r = await clickGrpOpt(mode);
  await closePop();
  return { ok: r.ok, method: `${o.method}+${r.method}` };
}
const JS_STACKS = `return (()=>{const R=document.querySelector('div[role="region"][aria-label="Grouping"]');if(!R)return{found:false,before:''};const has=e=>{const n=e.closest('label')||e.parentElement;return ((e.getAttribute('aria-label')||'')+' '+(e.innerText||'')+' '+(n?n.innerText||'':'')).includes('Stacks only')};const t=[...R.querySelectorAll('input')].filter(has)[0]||[...R.querySelectorAll('button,[role="switch"],[role="checkbox"]')].filter(has)[0];if(!t)return{found:false,before:''};const read=()=>String(t.checked??t.getAttribute('aria-checked')??t.getAttribute('aria-pressed')??t.getAttribute('data-state')??'');const before=read();if(arguments[0])t.click();return{found:true,before,after:read()}})()`;
async function toggleStacks() {
  const b = await att(async () => driver.executeScript(JS_STACKS, false), {
    found: false,
    before: '',
  });
  if (!b.found) return { ok: false, before: b.before, after: b.before };
  await att(async () => driver.executeScript(JS_STACKS, true));
  const ch = await W(async () => {
    const n = await att(async () => driver.executeScript(JS_STACKS, false), b);
    return n.found && n.before !== b.before ? n : null;
  }, 2000);
  return { ok: Boolean(ch), before: b.before, after: ch?.before ?? b.before };
}
const EX0 = J(
  '{"spinners":0,"flags":[],"pill":[],"menuBtns":[],"histogram":{},"focusDesc":"","sync":null}',
);
const JS_EXTRAS = `return (()=>{const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).display!=='none'};const ds=[...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].filter(vis);if(!ds.length)return ${JSON.stringify(EX0)};const d=ds[ds.length-1];const dir=e=>[...e.childNodes].filter(n=>n.nodeType===3).map(n=>n.nodeValue||'').join(' ').replace(/\\s+/g,' ').trim();const flags=[...new Set([...d.querySelectorAll('*')].map(dir).filter(t=>/^(Picked|Rejected)\\b/.test(t)).map(t=>t.split(' ')[0]))];const pill=[...d.querySelectorAll('*')].filter(e=>{const t=dir(e);return /\\b(Burst|Duplicate|Exposure brackets?|±EV)\\b/.test(t)&&/\\d+\\s*\\/\\s*\\d+/.test(t)}).slice(0,6).map(e=>({tag:e.tagName,text:dir(e).slice(0,80),hp:e.getAttribute('aria-haspopup')||''}));let cn=0,hc=0;let nd=[...d.querySelectorAll('*')].filter(e=>(e.innerText||'').includes('NIKON'));let node=nd[nd.length-1]||null;for(let k=0;node&&k<8;k++){cn+=node.querySelectorAll('canvas').length;hc+=node.querySelectorAll('[class*="hist" i]').length;node=node.parentElement}const sy=[...d.querySelectorAll('button,[role="button"]')].find(e=>(e.innerText||e.textContent||'').includes('Sync zoom'));const marked=[...d.querySelectorAll('*')].filter(e=>/ring-|focused|focus-visible/.test(String(e.className||''))).slice(0,3).map(e=>(e.innerText||'').trim().slice(0,60));const ae=document.activeElement;return{spinners:[...d.querySelectorAll('[class*="animate-spin"]')].filter(vis).length,flags,pill,menuBtns:[...d.querySelectorAll('button[aria-haspopup="menu"]')].map(e=>({text:(e.innerText||'').trim().slice(0,80),aria:e.getAttribute('aria-label')||''})),histogram:{text:/histogram/i.test(d.innerText||''),canvasNear:cn,histClass:hc},focusDesc:(ae?ae.tagName+':'+(ae.getAttribute('aria-label')||(ae.innerText||'').slice(0,60)):'')+'|'+marked.join('~'),sync:sy?{text:(sy.innerText||'').trim().slice(0,60),pressed:sy.getAttribute('aria-pressed')||'',state:sy.getAttribute('data-state')||'',cls:String(sy.className||'').slice(0,120)}:null}})()`;
const extras = async () =>
  att(async () => driver.executeScript(JS_EXTRAS), EX0);
const JS_REJ = `return [...document.querySelectorAll('[role="gridcell"]')].map(c=>{const t=(c.innerText||c.textContent||'').replace(/\\s+/g,' ').trim();const rejectBadge=[...c.querySelectorAll('button')].some(b=>/unflag reject/i.test((b.getAttribute('aria-label')||'')+' '+(b.getAttribute('title')||'')));const dimOverlay=[...c.querySelectorAll('*')].some(e=>typeof e.className==='string'&&e.className.includes('bg-background/55'));return{text:t.slice(0,160),opacity:parseFloat(getComputedStyle(c).opacity),strike:[...c.querySelectorAll('*')].some(e=>getComputedStyle(e).textDecorationLine.includes('line-through')),cross:/(×|✕|Rejected)/.test(t),rejectBadge,dimOverlay}}).filter(r=>r.rejectBadge||r.dimOverlay||r.cross||r.strike)`;
const rejScan = async () => att(async () => driver.executeScript(JS_REJ), []);
async function undoClean(p, r) {
  for (let i = 0; i < 4; i += 1) {
    const c = await cnt();
    if (c.picked === p && (r === null || c.rejected === r)) return true;
    await clearTextEntryFocus();
    await ctrlZ();
    await sleep(450);
  }
  const c = await cnt();
  return c.picked === p && (r === null || c.rejected === r);
}
const JS_VIEWOPTS = `return (()=>{const el=document.querySelector('#view-options-search');if(!el)return false;const r=el.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(el).display!=='none'})()`;
const viewOptsOpen = async () =>
  att(async () => driver.executeScript(JS_VIEWOPTS), false);
const JS_CLEAR_TEXT_FOCUS = `return (()=>{const a=document.activeElement;if(a&&(/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName||"")||a.isContentEditable)){a.blur();return{blurred:true,tag:a.tagName||''}}return{blurred:false,tag:a?(a.tagName||''):''}})()`;
const clearTextEntryFocus = async () =>
  att(async () => driver.executeScript(JS_CLEAR_TEXT_FOCUS), {
    blurred: false,
    tag: 'unknown',
  });
const JS_ACTIVE = `return (()=>{const a=document.activeElement;if(!a)return{tag:'none',role:'',aria:'',textEntry:false,gridcell:false};return{tag:a.tagName||'',role:a.getAttribute('role')||'',aria:(a.getAttribute('aria-label')||'').slice(0,60),textEntry:/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName||'')||Boolean(a.isContentEditable),gridcell:a.getAttribute('role')==='gridcell'}})()`;
const activeDesc = async () =>
  att(async () => driver.executeScript(JS_ACTIVE), {
    tag: 'unknown',
    role: '',
    aria: '',
    textEntry: false,
    gridcell: false,
  });
async function ensureModalClosed(label = '') {
  let attempts = 0;
  for (let i = 0; i < 5; i += 1) {
    const d = await dlg();
    const reg = (await region()).present;
    const vo = await viewOptsOpen();
    if (!d.present && !reg && !vo) break;
    attempts += 1;
    await esc();
    await sleep(350);
    if (reg) await closePop();
    else if (vo) await closeVO().catch(() => {});
  }
  const finalDlg = await dlg();
  const closed =
    !finalDlg.present && !(await region()).present && !(await viewOptsOpen());
  return {
    closed,
    attempts,
    dialogPresent: finalDlg.present,
    dialogLabel: finalDlg.ariaLabel || null,
    label,
  };
}
const recover = () => ensureModalClosed('recover');
async function recordCopyAudit(screen, opts) {
  const r = await att(
    async () => S.auditCanonicalCopy(driver, opts || {}),
    null,
  );
  const e = {
    screen: String(screen),
    pass: r ? r.pass !== false : false,
    violations: r
      ? r.violations || []
      : [{ kind: 'audit-error', match: 'audit failed', snippet: '' }],
  };
  copyAudits.push(e);
  return e;
}
function emitTC04() {
  if (tc04Done) return;
  tc04Done = true;
  const vi = copyAudits.flatMap((a) =>
    (a.violations || []).map((v) => ({ screen: a.screen, ...v })),
  );
  const names = copyAudits.map((a) =>
    a.screen.toLowerCase().replaceAll('-', ''),
  );
  const need =
    'home grid viewer compare duel 4up picks export setting shortcut'.split(
      ' ',
    );
  const missing = need.filter((k) => !names.some((s) => s.includes(k)));
  const act = `screens=[${copyAudits.map((a) => a.screen).join(',')}] violations=${vi.length} ${vi.length ? JSON.stringify(vi.slice(0, 3)) : ''} missing=${missing.join(',') || 'none'}`;
  done(
    'TC-04 DESIGN vocabulary audit all screens zero banned/hex/cmd',
    !vi.length && !missing.length,
    act,
  );
}
const pickO = (...a) =>
  a.find(
    (x) =>
      x &&
      typeof x === 'object' &&
      typeof x.executeScript !== 'function' &&
      typeof x.click !== 'function',
  ) || {};
const samp = (...a) =>
  S.sampleElementImageColor(
    driver,
    a.length > 1 && a[0]?.executeScript ? a[1] : a[0],
  );
const ctxPress = (...a) => {
  const b = a.filter((x) => !x?.executeScript);
  return L.pressKeys(driver, b[0], b[1] || 1);
};
const ctx = {
  driver: null,
  fixturesDir: FIXTURES,
  outDir: OUT,
  record,
  capture,
  clickSmart,
  waitFor,
  sleep,
  pressKeys: ctxPress,
  Key,
  By,
  buildCheck: S.buildCheck,
  xpathLiteral: L.xpathLiteral,
  recordCopyAudit,
  openFolder: (...a) =>
    L.openFolder(
      driver,
      typeof a[0] === 'string' ? a[0] : a[1],
      (typeof a[0] === 'string' ? a[1] : a[2]) || {},
    ),
  waitForGrid: (...a) =>
    L.waitForGrid(driver, a.find((x) => typeof x === 'number') ?? 15000),
  snapshot: () => snap(),
  goHome: () => L.goHome(driver),
  topDialogState: () => S.topDialogState(driver),
  ensureModalClosed: (label = '') => ensureModalClosed(label),
  auditCanonicalCopy: (...a) => S.auditCanonicalCopy(driver, pickO(...a)),
  auditShellAndHig: (...a) => S.auditShellAndHig(driver, pickO(...a)),
  auditFramingAndMotion: () => S.auditFramingAndMotion(driver),
  auditContrastAndPickAchromatic: () =>
    S.auditContrastAndPickAchromatic(driver),
  sampleElementImageColor: samp,
};
const ensureAll = async () => {
  const r = await clickTxt('All');
  await sleep(450);
  return r;
};
async function openVO() {
  let b = await att(
    async () =>
      driver.findElements(By.css('button[aria-label="View options"]')),
    [],
  );
  if (!b.length) b = await findBtns('View options', true);
  if (!b.length) return { ok: false, method: 'missing' };
  const r = await clickSmart(b[0], {
    label: 'View options',
    verify: async () =>
      (await txt(6000)).includes('Min rating') ? true : null,
  });
  await sleep(400);
  return r;
}
async function closeVO() {
  if (!(await txt(8000)).includes('Min rating')) return true;
  await esc();
  if (
    await W(
      async () => (!(await txt(8000)).includes('Min rating') ? true : null),
      2000,
    )
  )
    return true;
  const b = await att(
    async () =>
      driver.findElements(By.css('button[aria-label="View options"]')),
    [],
  );
  if (b.length) await clickSmart(b[0], { label: 'View options (close)' });
  await sleep(400);
  return !(await txt(8000)).includes('Min rating');
}
async function setViewValue(val, expCells, kind) {
  const sel = await att(
    async () =>
      driver.executeScript(
        `return (()=>{const ks=[...document.querySelectorAll('select')];for(const s of ks){let n=s,t='';for(let d=0;n&&d<5;d++){t+=' '+(n.innerText||'');n=n.parentElement}if(!t.includes(arguments[0]))continue;const o=[...s.options].find(x=>x.text.trim()===arguments[1]||x.value===arguments[1]);if(!o)continue;s.value=o.value;s.dispatchEvent(new Event('input',{bubbles:true}));s.dispatchEvent(new Event('change',{bubbles:true}));return{done:true,text:o.text}}return{done:false}})()`,
        kind,
        val,
      ),
    null,
  );
  if (
    sel?.done &&
    (await W(
      async () => ((await snap()).cells === expCells ? true : null),
      1800,
    ))
  )
    return { ok: true, method: 'select' };
  // Scoped candidates for the real View-options controls: Min rating
  // renders digit values as "4+" buttons inside the labelled group
  // (not <select> options and not bare "4" text), and Label colours
  // are swatch buttons carrying the colour in aria-label/title with
  // no text content at all.
  const scopedXps = [];
  if (kind === 'Min rating') {
    const shown = /^\d$/.test(val) && val !== '0' ? `${val}+` : val;
    scopedXps.push(
      `//*[@role="group" and @aria-label="Min rating"]//button[normalize-space(.)=${L.xpathLiteral(shown)}]`,
    );
  }
  if (kind === 'Label') {
    scopedXps.push(
      `//*[@role="group" and @aria-label="Label"]//button[@aria-label=${L.xpathLiteral(val)} or @title=${L.xpathLiteral(val)}]`,
    );
    scopedXps.push(
      `//button[@aria-label=${L.xpathLiteral(val)} or @title=${L.xpathLiteral(val)}]`,
    );
  }
  for (const sxp of scopedXps) {
    for (const el of await att(
      async () => driver.findElements(By.xpath(sxp)),
      [],
    )) {
      if (!(await att(async () => el.isDisplayed(), false))) continue;
      const r = await clickSmart(el, { label: `view:${kind}=${val}` });
      await sleep(300);
      if (
        await W(
          async () => ((await snap()).cells === expCells ? true : null),
          1800,
        )
      )
        return { ok: true, method: `${r.method}:scoped` };
    }
  }
  const lit = L.xpathLiteral(val);
  let xp = `//button[normalize-space(.)=${lit}]|//*[@role="menuitem"][normalize-space(.)=${lit}]|//*[@role="option"][normalize-space(.)=${lit}]|//*[@role="radio"][normalize-space(.)=${lit}]`;
  if (val === '4')
    xp += `|//button[starts-with(normalize-space(.),'4 star')]|//button[contains(normalize-space(.),'★★★★')]|//*[@role="menuitem"][contains(normalize-space(.),'★★★★')]`;
  let tried = 0;
  for (const el of await att(
    async () => driver.findElements(By.xpath(xp)),
    [],
  )) {
    if (tried >= 3) break;
    if (!(await att(async () => el.isDisplayed(), false))) continue;
    tried += 1;
    const r = await clickSmart(el, { label: `view:${kind}=${val}` });
    await sleep(300);
    if (
      await W(
        async () => ((await snap()).cells === expCells ? true : null),
        1800,
      )
    )
      return { ok: true, method: r.method };
  }
  return { ok: false, method: 'not-applied', tried };
}
try {
  const xdg = path.join(OUT, 'xdg');
  for (const d of ['home', 'config', 'data', 'cache', 'state'])
    fs.mkdirSync(path.join(xdg, d), { recursive: true });
  fs.mkdirSync(path.join(OUT, 'screenshots'), { recursive: true });
  if (process.env.LIXA_SCENARIO_FILE)
    await att(async () => L.setScenario(FN_FILE, 'spec-acceptance.mjs'));
  writeEnv(ENV_FILE, {
    LIXA_REAL_BIN: BIN,
    LIXA_APP_LOG: path.join(OUT, 'app.log'),
    HOME: path.join(xdg, 'home'),
    XDG_CONFIG_HOME: path.join(xdg, 'config'),
    XDG_DATA_HOME: path.join(xdg, 'data'),
    XDG_CACHE_HOME: path.join(xdg, 'cache'),
    XDG_STATE_HOME: path.join(xdg, 'state'),
  });
  driver = await connect(LAUNCHER);
  ctx.driver = driver;
  await att(async () =>
    driver.manage().window().setRect({ x: 0, y: 0, width: 1440, height: 900 }),
  );
  await sleep(800);
  await W(async () => {
    const t = await txt(4000);
    return /Open Folder|Recent Sessions|Circle the keepers/.test(t) ? t : null;
  }, 15000);
  homeShell = await att(async () => S.auditShellAndHig(driver), D_SHELL);
  await capture('01-home');
  await recordCopyAudit('home');
  const burstsDir = path.join(FIXTURES, 'shoot-bursts');
  const op0 = await att(async () => L.openFolder(driver, burstsDir), null);
  openHow = op0?.how || '';
  if (!op0) errors.push('openFolder shoot-bursts failed');
  snap0 =
    (await att(async () => L.waitForGrid(driver, 45000), null))?.snap ||
    (await snap());
  const s2 =
    (await W(async () => {
      const x = await snap();
      return x.cells > 0 && x.loading === 0 && x.loaded + x.failed >= x.cells
        ? x
        : null;
    }, 20000)) || (await snap());
  const un2 = (await txt()).match(/[^\n]*unreadable[^\n]*/i)?.[0] || '';
  await capture('02-grid-dark');
  await recordCopyAudit('grid');
  done(
    'TC-02 FR-005,FR-008 loaded>=10 unreadable present no crash',
    s2.loaded >= 10 && (s2.failed > 0 || Boolean(un2)),
    `cells=${s2.cells} loaded=${s2.loaded} failed=${s2.failed} names=${JSON.stringify(s2.failedNames || [])} unreadable=${short(un2, 140)}`,
  );
  const s3 = await snap();
  const fr3 = await att(async () => S.auditFramingAndMotion(driver), D_FRAM);
  const fit3 = await att(
    async () =>
      driver.executeScript(
        `return (()=>{const im=[...document.querySelectorAll('[role="gridcell"] img')];const fs2=[...new Set(im.map(i=>getComputedStyle(i).objectFit))];return{n:im.length,fits:fs2,cover:fs2.filter(f=>f==='cover').length,contain:im.filter(i=>String(i.className||'').includes('object-contain')).length}})()`,
      ),
    J('{"n":0,"fits":[],"cover":-1,"contain":0}'),
  );
  const ok3a =
    s3.dark === true &&
    fr3.objectFitCoverCount === 0 &&
    !fr3.bareMidGreyText.length;
  const ok3b =
    !fr3.badDestructivePair.length &&
    !fr3.hoverTransformRisk &&
    fit3.cover === 0 &&
    fit3.contain > 0;
  done(
    'TC-03 FR-006 dark default Fit no cover/hover shifts',
    ok3a && ok3b,
    `dark=${s3.dark} cover=${fr3.objectFitCoverCount} bare=${fr3.bareMidGreyText.length} badPair=${fr3.badDestructivePair.length} hover=${fr3.hoverTransformRisk} imgs=${fit3.n} fits=${JSON.stringify(fit3.fits)} contain=${fit3.contain}`,
  );
  const sh5 = await att(
    async () => S.auditShellAndHig(driver, { minHitTargetPx: 32 }),
    D_SHELL,
  );
  // Subpixel epsilon: WebKitGTK reports 31.9909px for a nominal 32px
  // hit target and 39.9999px for a 40px bar; withinSizeRange absorbs
  // <=0.5px rounding while still failing genuinely undersized bars.
  const cmd5 =
    sh5.commandBarHeight !== null &&
    S.withinSizeRange(sh5.commandBarHeight, 32, 56);
  const st5 =
    sh5.statusBarHeight !== null &&
    S.withinSizeRange(sh5.statusBarHeight, 18, 36);
  const ok5a =
    sh5.horizontalOverflowPx <= 2 &&
    !sh5.dragRegionViolations.length &&
    cmd5 &&
    st5;
  const ok5b =
    !sh5.smallTargets.length &&
    !sh5.topLevelSlideshow &&
    !sh5.remoteAssets.length;
  done(
    'TC-05 DESIGN shell HIG 1440 command/status/targets',
    ok5a && ok5b,
    `command=${sh5.commandBarHeight}px status=${sh5.statusBarHeight}px overflow=${sh5.horizontalOverflowPx} drag=${sh5.dragRegionViolations.length} small=${JSON.stringify(sh5.smallTargets.slice(0, 3))} slideshow=${sh5.topLevelSlideshow} remote=${sh5.remoteAssets.length}`,
  );
  await ensureModalClosed('before TC-07');
  const g7 = await setGrp('Off');
  await ensureAll();
  const b7 = await cnt();
  const bc7 = (await snap()).cells;
  const f7 = await focusFirst();
  t7 = { baseIdx: f7.idx, rejectIdx: f7.idx + 1 };
  await press('p');
  const ap7 = await waitCnt('picked', b7.picked === null ? -1 : b7.picked + 1);
  await press(Key.ARROW_RIGHT);
  const rb7 = (await cnt()).rejected;
  await press('x');
  const ar7 = rb7 === null ? null : await waitCnt('rejected', rb7 + 1);
  await press(Key.ARROW_RIGHT);
  const ri7 = t7.baseIdx + 2;
  const rB7 = (await cells())[ri7]?.t || '';
  await press('4');
  await sleep(600);
  const r47 = (await cells())[ri7]?.t || '';
  await press('0');
  await sleep(500);
  const r07 = (await cells())[ri7]?.t || '';
  await press('4');
  await sleep(600);
  const r4b7 = (await cells())[ri7]?.t || '';
  await press(Key.ARROW_RIGHT);
  await press('7');
  await sleep(600);
  const lt7cell = (await cells())[t7.baseIdx + 3] || {};
  const lt7 = lt7cell.t || '';
  const cols7 =
    'Red Orange Yellow Green Blue Purple Pink Black White Grey Gray'.split(' ');
  // Colour labels render as a swatch dot (no text); read the swatch
  // class first, then fall back to any colour word in the cell text.
  const swatches7 = {
    'bg-rose-500': 'Red',
    'bg-amber-400': 'Yellow',
    'bg-emerald-500': 'Green',
    'bg-sky-500': 'Blue',
    'bg-violet-500': 'Purple',
  };
  const col7 =
    Object.entries(swatches7).find(([cls]) =>
      (lt7cell.sw || '').includes(cls),
    )?.[1] ||
    cols7.find((c) => new RegExp(`\\b${c}\\b`, 'i').test(lt7)) ||
    null;
  const vo7 = await openVO();
  const vtx7 = await txt(8000);
  const at7 = vtx7.indexOf('Min rating');
  const voSnip7 = short(vtx7.slice(Math.max(0, at7 - 10), at7 + 420), 300);
  const ms7 = await setViewValue('4', 1, 'Min rating');
  const mr7 = await setViewValue('Any', bc7, 'Min rating');
  let ls7 = col7
    ? await setViewValue(col7, 1, 'Label')
    : { ok: false, method: 'no-color' };
  if (!ls7.ok)
    for (const c7 of cols7) {
      if (!vtx7.includes(c7)) continue;
      ls7 = await setViewValue(c7, 1, 'Label');
      if (ls7.ok) {
        ls7 = { ...ls7, method: `${ls7.method}:${c7}` };
        break;
      }
    }
  let lr7 = await setViewValue('Any', bc7, 'Label');
  if (!lr7.ok) lr7 = await setViewValue('All', bc7, 'Label');
  await closeVO();
  const cc7 = await cnt();
  const p7 = cc7.picked ?? 1;
  const r7c = cc7.rejected ?? 1;
  const fP7 = await filtCells('Picked', p7);
  const fR7 = await filtCells('Rejected', r7c);
  const fU7 = await filtCells('Unflagged', bc7 - p7 - r7c);
  const fA7 = await filtCells('All', bc7);
  await focusIdx(t7.rejectIdx);
  await press('u');
  const au7 = r7c === null ? null : await waitCnt('rejected', r7c - 1);
  await press('x');
  await waitCnt('rejected', r7c);
  const rt7 = r4b7 !== rB7 || /4|★/.test(r4b7);
  const ok7a = g7.ok && Boolean(ap7) && Boolean(ar7) && rt7;
  const ok7b =
    vo7.ok &&
    at7 >= 0 &&
    vtx7.includes('Label') &&
    ms7.ok &&
    mr7.ok &&
    ls7.ok &&
    lr7.ok;
  const ok7c = fP7 && fR7 && fU7 && fA7 && Boolean(au7);
  const act7 = `P ${b7.picked}->${ap7?.picked ?? '?'} X ${rb7}->${ar7?.rejected ?? 'unparseable'} ratingDiff=${r4b7 !== rB7} after0diff=${r07 !== r47} rate=${short(r4b7, 100)} label=${short(lt7, 110)} color=${col7 || 'not-visible'} sw=${short(lt7cell.sw || 'none', 40)} vo=${voSnip7} min=${ms7.method}/${mr7.method} labelF=${ls7.method}/${lr7.method} filters P=${fP7} R=${fR7} U=${fU7} A=${fA7} baseCells=${bc7} Urej=${au7?.rejected ?? '?'}`;
  done(
    'TC-07 FR-012 marks+filters round-trip accurate',
    ok7a && ok7b && ok7c,
    act7,
  );
  await ensureModalClosed('before TC-06 contrast audit');
  const ca6 = await att(
    async () => S.auditContrastAndPickAchromatic(driver),
    D_CON,
  );
  const fr6 = await att(async () => S.auditFramingAndMotion(driver), D_FRAM);
  const rj6 = await rejScan();
  const ok6a =
    ca6.pickBadges.length > 0 && ca6.pickBadges.every((b) => b.spread <= 2);
  const ok6b =
    rj6.some(
      (r) =>
        r.rejectBadge ||
        r.dimOverlay ||
        r.opacity <= 0.55 ||
        (r.cross && r.strike),
    ) && !fr6.badDestructivePair.length;
  // Interactive boundaries (`--border-strong`/other, sampledBorders)
  // must meet 3:1; decorative `--border` hairlines are counted and
  // logged separately (sampledHairlineBorders), never as failures.
  // A null strong ratio is only honest when hairlines were sampled.
  const ok6c =
    !ca6.borderFailures.length &&
    (ca6.lowestBorderRatio === null || ca6.lowestBorderRatio >= 3) &&
    (ca6.sampledBorders ?? 0) + (ca6.sampledHairlineBorders ?? 0) > 0;
  const ok6d =
    ca6.lowestTextRatio !== null &&
    ca6.lowestTextRatio >= 4.5 &&
    !ca6.textFailures.length;
  done(
    'TC-06 DESIGN contrast Pick/Reject tokens dark',
    ok6a && ok6b && ok6c && ok6d,
    `pickSpreads=${JSON.stringify(ca6.pickBadges.map((b) => b.spread))} rej=${JSON.stringify(rj6.slice(0, 2))} border=${ca6.lowestBorderRatio} borderFails=${ca6.borderFailures.length} strongN=${ca6.sampledBorders ?? '?'} hairN=${ca6.sampledHairlineBorders ?? '?'} hairLow=${ca6.lowestHairlineBorderRatio ?? '?'} hairEx=${JSON.stringify((ca6.hairlineBorders || []).slice(0, 1))} text=${ca6.lowestTextRatio} textFails=${JSON.stringify(ca6.textFailures.slice(0, 2))} badPair=${fr6.badDestructivePair.length}`,
  );
  await recover();
  await att(async () => L.goHome(driver));
  await sleep(700);
  const ht1 = await txt(10000);
  const at1 = ht1.indexOf('shoot-bursts');
  const snip1 =
    at1 >= 0
      ? short(ht1.slice(Math.max(0, at1 - 80), at1 + 240), 320)
      : 'shoot-bursts not found';
  const ok1a =
    (homeShell?.remoteAssets?.length ?? 1) === 0 &&
    (snap0?.cells ?? 0) > 0 &&
    (snap0?.loaded ?? 0) > 0;
  const ok1b = /(\d+)\s*\/\s*\d+|\d+\s+picked|culled/i.test(snip1);
  const cl1 = await att(async () => {
    await L.openFolder(driver, burstsDir);
    await L.waitForGrid(driver, 45000);
    await ensureAll();
    await focusIdx(t7.baseIdx);
    await press('u');
    await focusIdx(t7.rejectIdx);
    await press('u');
    await focusIdx(t7.baseIdx + 2);
    await press('0');
    await sleep(600);
    const c = await cnt();
    return `picked=${c.picked} rejected=${c.rejected}`;
  }, 'cleanup-failed');
  done(
    'TC-01 FR-001,003 home clean Recent progress',
    ok1a && ok1b,
    `remote=${homeShell?.remoteAssets?.length ?? 'unknown'} openHow=${openHow} cells=${snap0?.cells} loaded=${snap0?.loaded} recent=${snip1} cleanup=${cl1}`,
  );
  await recover();
  await ensureAll();
  await focusFirst();
  const b8 = await cnt();
  await press('p');
  const ap8 =
    b8.picked === null ? null : await waitCnt('picked', b8.picked + 1);
  // The layout undo handler ignores Ctrl+Z when the event target is a
  // text entry (INPUT/SELECT/TEXTAREA/contentEditable). Record the
  // focused element and blur any text-entry focus before sending the
  // chord so a harness focus leak cannot masquerade as an undo bug.
  const ad8 = await activeDesc();
  const blur8 = await clearTextEntryFocus();
  await ctrlZ();
  const au8 = b8.picked === null ? null : await waitCnt('picked', b8.picked);
  done(
    'TC-08 FR-013 Undo Ctrl+Z reverts mark',
    Boolean(ap8) && Boolean(au8),
    `picked ${b8.picked}->P ${ap8?.picked ?? '?'}->Ctrl+Z ${au8?.picked ?? '?'} focus=${ad8.tag}/${ad8.role || '-'} textEntry=${ad8.textEntry} gridcell=${ad8.gridcell} blurred=${blur8.blurred}`,
  );
  await ensureAll();
  const burstRe = /burst/i;
  const bracketRe = /±EV|exposure brackets?/i;
  const clean9 = await ensureModalClosed('before TC-09');
  const o9 = await openGrp();
  const pop9 = (await region()).text;
  await capture('03-group-popover');
  await recordCopyAudit('grouping-popover');
  const sel9 = await clickGrpOpt('Bursts');
  await closePop();
  const found9 = await W(async () => {
    const cs = await cells();
    const b = cs.find((c) => burstRe.test(`${c.t} ${c.a}`));
    const br = cs.find((c) => bracketRe.test(`${c.t} ${c.a}`));
    return b && br ? { b, br } : null;
  }, 20000);
  burstBadge = found9 ? short(found9.b.t, 120) : '';
  bracketBadge = found9 ? short(found9.br.t, 120) : '';
  const grouped9 = (await snap()).cells;
  await capture('04-grid-bursts');
  await recordCopyAudit('grid-bursts');
  const o9b = await openGrp();
  const tOn9 = o9b.ok ? await toggleStacks() : { ok: false };
  await closePop();
  await sleep(600);
  const on9 = (await snap()).cells;
  await openGrp();
  await toggleStacks();
  await closePop();
  const off9 = await W(
    async () => ((await snap()).cells === grouped9 ? true : null),
    4000,
  );
  await focusMatch(burstRe);
  await press('g');
  const exp9 = await W(
    async () => ((await snap()).cells === grouped9 + 3 ? true : null),
    5000,
  );
  await press('g');
  const col9 = await W(
    async () => ((await snap()).cells === grouped9 ? true : null),
    5000,
  );
  await focusMatch(burstRe);
  const b9 = await cnt();
  await press(Key.chord(Key.SHIFT, 'p'));
  await sleep(700);
  const b9a = await cnt();
  let sOk9 =
    b9.picked !== null &&
    b9a.picked === b9.picked + 1 &&
    b9a.rejected === (b9.rejected ?? -1) + 3;
  if (!sOk9) {
    const fc = await filtCells('Rejected', (b9.rejected ?? 0) + 3);
    await filtCells('All', grouped9);
    sOk9 = b9a.picked === b9.picked + 1 && fc;
  }
  await ctrlZ();
  await sleep(600);
  const a9 = await cnt();
  const one9 =
    a9.picked === b9.picked &&
    (b9.rejected === null || a9.rejected === b9.rejected);
  if (!one9) await undoClean(b9.picked, b9.rejected);
  await focusMatch(bracketRe);
  const k9 = await cnt();
  await press(Key.chord(Key.SHIFT, 'p'));
  await sleep(700);
  const k9a = await cnt();
  let kOk9 =
    k9.picked !== null &&
    k9a.picked === k9.picked + 1 &&
    k9a.rejected === k9.rejected;
  if (!kOk9) {
    const fc = await filtCells('Rejected', k9.rejected ?? 0);
    await filtCells('All', grouped9);
    kOk9 = k9a.picked === k9.picked + 1 && fc;
  }
  await undoClean(k9.picked, k9.rejected);
  const ok9a =
    o9.ok &&
    /Off/.test(pop9) &&
    /Bursts/.test(pop9) &&
    /Duplicates/.test(pop9) &&
    sel9.ok;
  const ok9b =
    Boolean(found9) &&
    burstBadge !== bracketBadge &&
    tOn9.ok &&
    on9 <= 4 &&
    on9 < grouped9 &&
    Boolean(off9);
  const ok9c = Boolean(exp9) && Boolean(col9) && sOk9 && one9 && kOk9;
  done(
    'TC-09 FR-015,020e Bursts stacks Shift+P semantics',
    ok9a && ok9b && ok9c,
    `pop=${o9.method} ${short(pop9, 150)} sel=${sel9.method} burst=${burstBadge || 'missing'} bracket=${bracketBadge || 'missing'} groupedCells=${grouped9} stacksOnlyOn=${on9} expand=${Boolean(exp9)} burstShift=${b9.picked}->${b9a.picked}/${b9.rejected}->${b9a.rejected} oneUndo=${one9} bracketShift=${k9.picked}->${k9a.picked}/${k9.rejected}->${k9a.rejected} clean9=${clean9.closed}(${clean9.attempts})`,
  );
  const clean10 = await ensureModalClosed('before TC-10');
  const sel10 = await setGrp('Duplicates');
  const dupRe = /duplicat/i;
  const settled10 = await W(async () => {
    const hits = (await cells()).filter((c) => dupRe.test(`${c.t} ${c.a}`));
    return hits.length && !/Analyzing thumbnails/.test(await txt(8000))
      ? hits
      : null;
  }, 25000);
  if (settled10) dupBadge = short(settled10[0].t, 120);
  await closePop();
  await capture('05-grid-duplicates');
  await recordCopyAudit('grid-duplicates');
  const nDup10 = (await cells()).filter((c) =>
    dupRe.test(`${c.t} ${c.a}`),
  ).length;
  const back10 = await setGrp('Bursts');
  done(
    'TC-10 FR-020e Duplicates cluster dup pair',
    sel10.ok &&
      Boolean(settled10) &&
      nDup10 >= 1 &&
      Boolean(dupBadge) &&
      dupBadge !== burstBadge &&
      back10.ok,
    `sel=${sel10.method} dupStacks=${nDup10} badge=${dupBadge || 'missing'} distinct=${dupBadge !== burstBadge} back=${back10.method} clean10=${clean10.closed}(${clean10.attempts})`,
  );
  await ensureModalClosed('before TC-11 viewer');
  if (!(await cells()).some((c) => /burst_01/.test(`${c.t} ${c.a}`))) {
    await focusMatch(burstRe);
    await press('g');
    await sleep(700);
  }
  const mem11 = await focusMatch(/burst_01/, 0);
  await press(Key.ENTER);
  const opened11 = await waitDlg(
    (s) => s.present && s.decodedImgCount >= 1,
    10000,
  );
  const sharp11 = opened11
    ? await W(async () => {
        const s = await dlg();
        const e = await extras();
        return s.present && s.decodedImgCount >= 1 && e.spinners === 0
          ? true
          : null;
      }, 8000)
    : null;
  await capture('06-viewer-open');
  await recordCopyAudit('viewer');
  const ex11 = await extras();
  const pill11 =
    ex11.pill.length > 0 ||
    ex11.menuBtns.some((m) =>
      /burst|duplicat|±EV|exposure/i.test(`${m.text} ${m.aria}`),
    );
  done(
    'TC-15 FR-015 in-viewer stack pill burst member',
    pill11,
    `pill=${JSON.stringify(ex11.pill)} menus=${JSON.stringify(ex11.menuBtns.slice(0, 3))}`,
  );
  await press('i');
  await sleep(900);
  const ds11 = await dlg();
  const exI11 = await extras();
  const xt11 = ds11.text || '';
  const e11a =
    /NIKON D850|D850/.test(xt11) && /f\/2\.8|1\/500|50\s*mm/i.test(xt11);
  const e11b =
    /2026/.test(xt11) &&
    /\d+\s*[×x]\s*\d+|\d+(?:\.\d+)?\s*(MB|KB)\b/i.test(xt11);
  const h11 = exI11.histogram;
  const hist11 = Boolean(h11.text || h11.canvasNear > 0 || h11.histClass > 0);
  await capture('06b-viewer-exif');
  await recordCopyAudit('viewer-exif');
  await press('z');
  const zm11 = await waitDlg((s) => /100%|1\s*:\s*1/.test(s.text || ''), 4000);
  const xy11 = /x\s*:\s*\d|y\s*:\s*\d|pixel|reticle/i.test(zm11?.text || '');
  await esc();
  await sleep(700);
  const esc1_11 = (await dlg()).present;
  const reg11 = await att(
    async () => {
      const b = await att(
        async () =>
          driver.findElements(By.css('button[aria-label="Grouping"]')),
        [],
      );
      if (!b.length)
        return {
          ok: false,
          method: 'Grouping button missing',
          present: false,
          decoded: 0,
          spin: -1,
        };
      await driver.executeScript('arguments[0].click()', b[0]);
      let method = 'js-click Grouping under viewer';
      await sleep(900);
      if ((await region()).present) {
        const offs = await att(
          async () =>
            driver.findElements(
              By.xpath(
                `//div[@role="region" and @aria-label="Grouping"]//button[contains(normalize-space(.),'Off')]`,
              ),
            ),
          [],
        );
        if (offs.length) {
          await driver.executeScript('arguments[0].click()', offs[0]);
          method += ' + js-click Off';
        } else method += ' + Off missing';
      } else method += ' + popover did not open';
      await sleep(1500);
      const s = await dlg();
      const e = await extras();
      return {
        ok: s.present && s.decodedImgCount >= 1 && e.spinners === 0,
        method,
        present: s.present,
        decoded: s.decodedImgCount,
        spin: e.spinners,
      };
    },
    { ok: false, method: 'error', present: false, decoded: 0, spin: -1 },
  );
  await capture('07-viewer-after-grouping-change');
  let closed11 = false;
  for (let i = 0; i < 3 && !closed11; i += 1) {
    await esc();
    await sleep(500);
    closed11 = !(await dlg()).present;
  }
  const back11 = await setGrp('Bursts');
  const ok11a =
    Boolean(opened11) && Boolean(sharp11) && Boolean(zm11) && esc1_11;
  const ok11b = e11a && e11b && hist11 && reg11.ok && closed11;
  done(
    'TC-11 FR-009,010,011 viewer EXIF zoom regression',
    ok11a && ok11b,
    `member=${mem11.how}:${mem11.idx} label=${opened11?.ariaLabel} decoded=${opened11?.decodedImgCount ?? 0} spinners=${ex11.spinners} exif=${e11a}/${e11b} histogram=${JSON.stringify(h11)} Z100=${Boolean(zm11)} xy=${xy11} esc1=${esc1_11} regression=${reg11.method} present=${reg11.present} decoded=${reg11.decoded} spin=${reg11.spin} closed=${closed11} restore=${back11.method}`,
  );
  await ensureModalClosed('after TC-11');
  const g12 = await setGrp('Off');
  await ensureAll();
  const solo12 = await focusMatch(/solo_01/, 10);
  await press('c');
  const op12 = await waitDlg((s) => s.present, 8000);
  const dec12 = await waitDlg((s) => s.decodedImgCount >= 2, 8000);
  const st12 = dec12 || op12 || (await dlg());
  await capture('08-compare');
  await recordCopyAudit('compare');
  const raw12 = (st12.text || '').match(/\d{5,}\.\d+s/);
  const dl12 =
    (st12.text || '')
      .split('\n')
      .find((l) => /Δ|delta|apart|difference/i.test(l)) || '';
  const fB12 = (await extras()).focusDesc;
  await press(Key.TAB);
  await sleep(500);
  const fA12 = (await extras()).focusDesc;
  const syB12 = (await extras()).sync;
  await press('z');
  const zm12 = await waitDlg((s) => /100%|1\s*:\s*1/.test(s.text || ''), 4000);
  let syOk12 = false;
  let syA12 = null;
  let syR12 = { ok: false, method: 'missing' };
  if (syB12) {
    syR12 = await clickTxt('Sync zoom');
    await sleep(600);
    syA12 = (await extras()).sync;
    syOk12 = syR12.ok && JSON.stringify(syA12) !== JSON.stringify(syB12);
  }
  await press('p');
  await sleep(600);
  const fP12 = (await extras()).flags.join(',');
  await press('x');
  await sleep(600);
  const fX12 = (await extras()).flags.join(',');
  await press('u');
  await sleep(600);
  const fU12 = (await extras()).flags.join(',');
  await esc();
  await sleep(600);
  const still12 = (await dlg()).present;
  await esc();
  const gone12 = Boolean(await waitDlg((s) => !s.present, 4000));
  await focusMatch(/solo_01/, 10);
  await press('u');
  await sleep(400);
  const ok12a =
    g12.ok &&
    st12.present &&
    st12.ariaLabel === 'Compare' &&
    st12.imgCount >= 2;
  const ok12b =
    st12.objectFitCoverCount === 0 &&
    st12.overflowPx <= 2 &&
    !raw12 &&
    fB12 !== fA12;
  const ok12c =
    Boolean(zm12) &&
    syOk12 &&
    /Pick/.test(fP12) &&
    /Reject/.test(fX12) &&
    !/Pick|Reject/.test(fU12);
  done(
    'TC-12 FR-015 Compare Delta Sync pane flags',
    ok12a && ok12b && ok12c && gone12 && still12,
    `solo=${solo12.how}:${solo12.idx} label=${st12.ariaLabel} decoded=${st12.decodedImgCount} imgs=${st12.imgCount} cover=${st12.objectFitCoverCount} overflow=${st12.overflowPx} deltaRaw=${raw12 ? raw12[0] : 'none'} deltaLine=${short(dl12, 130)} tabFocus=${short(fB12, 70)}->${short(fA12, 70)} Z100=${Boolean(zm12)} sync=${syR12.method} ${JSON.stringify(syB12)}->${JSON.stringify(syA12)} flags P=[${fP12}] X=[${fX12}] U=[${fU12}] escStill=${still12} closed=${gone12}`,
  );
  await ensureModalClosed('after TC-12');
  const g13 = await setGrp('Bursts');
  await focusMatch(burstRe);
  await press('d');
  const op13 = await waitDlg((s) => s.present, 8000);
  const dec13 = await waitDlg((s) => s.decodedImgCount >= 2, 8000);
  const st13 = dec13 || op13 || (await dlg());
  const film13 = st13.filmstrip || {};
  const miss13 = ['Pick left', 'Pick right', 'Keep both', 'Reject both'].filter(
    (l) => !(st13.text || '').includes(l),
  );
  await capture('09-burst-duel');
  await recordCopyAudit('burst-duel');
  // Reset flags first so Pick left is a genuine unflagged -> picked
  // transition: U unflags the focused pane, Tab to the other pane, U
  // again, then Tab back. Without this the left frame may already be
  // picked and the picked count would not increase.
  await press('u');
  await sleep(300);
  await press(Key.TAB);
  await sleep(300);
  await press('u');
  await sleep(300);
  await press(Key.TAB);
  await sleep(400);
  const resetFlags13 = (await extras()).flags.join(',');
  const pb13 = (await cnt()).picked;
  const r13 = await clickTxt('Pick left', {
    verify: () => pickedIs((pb13 ?? -2) + 1),
  });
  await sleep(600);
  const pa13 = (await cnt()).picked;
  await esc();
  const closed13 = Boolean(await waitDlg((s) => !s.present, 4000));
  await ctrlZ();
  await sleep(500);
  const ok13a =
    g13.ok &&
    st13.present &&
    st13.ariaLabel === 'Burst Duel' &&
    st13.decodedImgCount >= 2;
  const ok13b =
    st13.objectFitCoverCount === 0 &&
    film13.classPresent &&
    ['auto', 'scroll'].includes(film13.computedOverflowX) &&
    !miss13.length;
  done(
    'TC-13 FR-015 Burst Duel filmstrip actions',
    ok13a && ok13b && r13.ok && pa13 === (pb13 ?? -2) + 1 && closed13,
    `label=${st13.ariaLabel} decoded=${st13.decodedImgCount} cover=${st13.objectFitCoverCount} filmstrip=${JSON.stringify(film13)} missing=[${miss13.join(',')}] resetFlags=[${resetFlags13}] pickLeft=${r13.method} picked=${pb13}->${pa13} escClosed=${closed13}`,
  );
  await ensureModalClosed('after TC-13');
  const g14 = await setGrp('Off');
  await ensureAll();
  await focusFirst();
  await press('q');
  const op14 = await waitDlg((s) => s.present, 8000);
  const dec14 = await waitDlg(
    (s) => s.present && s.decodedImgCount >= 4,
    12000,
  );
  const st14 = dec14 || op14 || (await dlg());
  await capture('10-4up');
  await recordCopyAudit('4up');
  const rangeOf14 = (t) =>
    (t || '').match(
      /Showing[^\n]*|\d+\s*[–-]\s*\d+[^\n]*|\d+\s+of\s+\d+/,
    )?.[0] || '';
  const turn14 = async (label, check) => {
    const r = await clickTxt(label, {
      verify: async () => (check(rangeOf14((await dlg()).text)) ? true : null),
    });
    await sleep(450);
    return { r, range: rangeOf14((await dlg()).text) };
  };
  const r014 = rangeOf14(st14.text);
  const nx14 = await turn14('Next page', (r) => r && r !== r014);
  const pv14 = await turn14('Previous page', (r) => r === r014);
  const fB14 = (await extras()).focusDesc;
  await press(Key.ARROW_RIGHT);
  await sleep(500);
  const fA14 = (await extras()).focusDesc;
  await press(Key.ENTER);
  const loupe14 = await waitDlg(
    (s) => s.present && s.ariaLabel !== '4-Up',
    4000,
  );
  if (loupe14) {
    await esc();
    await sleep(600);
  }
  let closed14 = !(await dlg()).present;
  for (let i = 0; i < 3 && !closed14; i += 1) {
    await esc();
    await sleep(500);
    closed14 = !(await dlg()).present;
  }
  const ok14a =
    g14.ok &&
    st14.present &&
    st14.ariaLabel === '4-Up' &&
    st14.decodedImgCount >= 4;
  const ok14b =
    st14.objectFitCoverCount === 0 &&
    st14.overflowPx <= 2 &&
    nx14.r.ok &&
    Boolean(nx14.range) &&
    nx14.range !== r014 &&
    pv14.r.ok &&
    pv14.range === r014;
  done(
    'TC-14 FR-015 4-Up paging focus loupe',
    ok14a && ok14b && fB14 !== fA14 && Boolean(loupe14) && closed14,
    `label=${st14.ariaLabel} decoded=${st14.decodedImgCount} cover=${st14.objectFitCoverCount} overflow=${st14.overflowPx} imgs=${st14.imgCount} next=${nx14.r.method} ${short(r014, 50)}->${short(nx14.range, 50)} prev=${pv14.r.method}->${short(pv14.range, 50)} focus=${short(fB14, 70)}->${short(fA14, 70)} loupe=${loupe14?.ariaLabel || 'none'} closed=${closed14}`,
  );
  await ensureModalClosed('before extended checks');
  try {
    await runExtendedChecks(ctx);
  } catch (e) {
    errors.push(`runExtendedChecks: ${errText(e)}`);
  }
  emitTC04();
} catch (e) {
  errors.push(`fatal: ${errText(e)}`);
  await att(async () => emitTC04());
} finally {
  await att(async () => {
    if (driver) await driver.quit();
  });
  await att(async () =>
    execFileSync('pkill', ['-x', L.procName(BIN)], { stdio: 'ignore' }),
  );
}
checks.sort(
  (a, b) =>
    Number(String(a.id).match(/TC-(\d+)/)?.[1] ?? 999) -
    Number(String(b.id).match(/TC-(\d+)/)?.[1] ?? 999),
);
const summary = {
  total: checks.length,
  pass: checks.filter((c) => c.status === 'pass').length,
  fail: checks.filter((c) => c.status === 'fail').length,
  skip: checks.filter((c) => c.status === 'skip').length,
};
const report = {
  generatedAt: new Date().toISOString(),
  bin: BIN,
  fixtures: FIXTURES,
  summary,
  checks,
  screenshots,
  errors,
  copyAudits,
};
const wrote = await att(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(
    path.join(OUT, 'spec-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return true;
}, false);
if (!wrote) errors.push('write spec-report.json failed');
console.log(
  `summary: total=${summary.total} pass=${summary.pass} fail=${summary.fail} skip=${summary.skip} errors=${errors.length}`,
);
process.exitCode = summary.fail > 0 || errors.length > 0 ? 1 : 0;
