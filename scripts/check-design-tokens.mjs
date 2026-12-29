import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultBaselinePath = resolve(
  rootDir,
  'scripts/design-guard-baseline.json',
);

export const MIN_TEXT_CONTRAST = 4.5;
export const MIN_CONTROL_BORDER_CONTRAST = 3;

const TEXT_PAIRS = [
  ['--fg', '--bg-app'],
  ['--fg', '--bg-chrome'],
  ['--fg', '--bg-elevated'],
  ['--fg-muted', '--bg-app'],
  ['--fg-muted', '--bg-chrome'],
  ['--fg-muted', '--bg-elevated'],
  ['--fg-faint', '--bg-app'],
  ['--fg-faint', '--bg-chrome'],
  ['--fg-faint', '--bg-elevated'],
  ['--wb-accent-fg', '--wb-accent'],
  ['--sidebar-foreground', '--sidebar'],
  ['--sidebar-primary-foreground', '--sidebar-primary'],
];

const BORDER_PAIRS = [
  ['--border-strong', '--bg-app'],
  ['--border-strong', '--bg-elevated'],
  ['--sidebar-border', '--sidebar'],
];

const HEX_LITERAL_RE =
  /(?<![\w{])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g;
const RED_UTILITY_RE =
  /(?<![\w-])(?:[a-z-]+:)*(?:text|bg)-red-\d{2,3}(?:\/\d+)?/g;
const PHOTO_UTILITY_RE = /(?<![\w-])(object-cover|scale-150)(?![\w-])/g;

function blankPreservingNewlines(text) {
  return text.replace(/[^\n]/g, ' ');
}

function lineColumnAt(source, index) {
  let line = 1;
  let column = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source[i] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function stripJsComments(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    if (char === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      out += blankPreservingNewlines(code.slice(i, stop));
      i = stop;
      continue;
    }
    if (char === '/' && next === '/') {
      const end = code.indexOf('\n', i + 2);
      const stop = end === -1 ? code.length : end;
      out += blankPreservingNewlines(code.slice(i, stop));
      i = stop;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      out += char;
      i += 1;
      while (i < code.length) {
        const current = code[i];
        out += current;
        if (current === '\\' && i + 1 < code.length) {
          out += code[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (current === quote) break;
      }
      continue;
    }
    out += char;
    i += 1;
  }
  return out;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) =>
    blankPreservingNewlines(match),
  );
}

function stripSvelteComments(source) {
  const blockRe =
    /<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->/g;
  let out = '';
  let last = 0;
  for (const match of source.matchAll(blockRe)) {
    out += source.slice(last, match.index);
    const text = match[0];
    if (text.startsWith('<!--')) {
      out += blankPreservingNewlines(text);
    } else {
      const openEnd = text.indexOf('>') + 1;
      const closeStart = text.lastIndexOf('<');
      const openTag = text.slice(0, openEnd);
      const inner = text.slice(openEnd, closeStart);
      const closeTag = text.slice(closeStart);
      if (text.startsWith('<script')) {
        out += openTag + stripJsComments(inner) + closeTag;
      } else {
        out += openTag + stripCssComments(inner) + closeTag;
      }
    }
    last = match.index + text.length;
  }
  out += source.slice(last);
  return out;
}

export function stripComments(source, file = 'input.svelte') {
  if (/\.svelte$/i.test(file)) return stripSvelteComments(source);
  if (/\.css$/i.test(file)) return stripCssComments(source);
  return stripJsComments(source);
}

export function parseHexColor(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^#([0-9a-f]{3,8})$/i);
  if (!match) return null;
  const digits = match[1];
  if (![3, 4, 6, 8].includes(digits.length)) return null;
  let rgbHex = digits;
  if (digits.length === 3 || digits.length === 4) {
    rgbHex = [...digits.slice(0, 3)]
      .map((character) => character + character)
      .join('');
  } else if (digits.length === 8) {
    rgbHex = digits.slice(0, 6);
  }
  const r = Number.parseInt(rgbHex.slice(0, 2), 16);
  const g = Number.parseInt(rgbHex.slice(2, 4), 16);
  const b = Number.parseInt(rgbHex.slice(4, 6), 16);
  return { r, g, b, hex: `#${rgbHex.toLowerCase()}` };
}

function toRgb(color) {
  if (typeof color === 'string') return parseHexColor(color);
  if (Array.isArray(color) && color.length >= 3) {
    const [r, g, b] = color.map(Number);
    if ([r, g, b].some((value) => !Number.isFinite(value))) return null;
    return {
      r,
      g,
      b,
      hex: `#${[r, g, b]
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('')}`.toLowerCase(),
    };
  }
  if (color && typeof color === 'object' && 'r' in color) {
    const r = Number(color.r);
    const g = Number(color.g);
    const b = Number(color.b);
    if ([r, g, b].some((value) => !Number.isFinite(value))) return null;
    return {
      r,
      g,
      b,
      hex: `#${[r, g, b]
        .map((value) => value.toString(16).padStart(2, '0'))
        .join('')}`.toLowerCase(),
    };
  }
  return null;
}

function channelLuminance(channel) {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(color) {
  const rgb = toRgb(color);
  if (!rgb) throw new Error(`Unsupported color: ${String(color)}`);
  return (
    0.2126 * channelLuminance(rgb.r) +
    0.7152 * channelLuminance(rgb.g) +
    0.0722 * channelLuminance(rgb.b)
  );
}

export function contrastRatio(foreground, background) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

export function isAchromatic(color) {
  const rgb = toRgb(color);
  if (!rgb) return false;
  return rgb.r === rgb.g && rgb.g === rgb.b;
}

export function parseCssVars(css) {
  const cleaned = stripCssComments(String(css));
  const blocks = { root: {}, dark: {} };
  const blockRe = /(:root|\.dark)\s*\{([^{}]*)\}/g;
  for (const match of cleaned.matchAll(blockRe)) {
    const target = match[1] === ':root' ? blocks.root : blocks.dark;
    for (const part of match[2].split(';')) {
      const separator = part.indexOf(':');
      if (separator === -1) continue;
      const name = part.slice(0, separator).trim();
      if (!name.startsWith('--')) continue;
      const value = part
        .slice(separator + 1)
        .trim()
        .replace(/\s+/g, ' ');
      if (value) target[name] = value;
    }
  }
  return blocks;
}

function findCssVarLine(css, selector, variable) {
  const blockRe = /(:root|\.dark)\s*\{([^{}]*)\}/g;
  for (const match of css.matchAll(blockRe)) {
    if (match[1] !== selector) continue;
    const bodyStart = match.index + match[0].indexOf('{') + 1;
    const varRe = new RegExp(`${variable.replace(/[-]/g, '\\-')}\\s*:`);
    const varMatch = varRe.exec(match[2]);
    if (varMatch) {
      return lineColumnAt(css, bodyStart + varMatch.index).line;
    }
  }
  return 1;
}

function finding({ file, line = 1, column = 1, rule, match, message }) {
  return { file, line, column, rule, match, message };
}

export function auditCssVars(css, file = 'src/app.css') {
  const vars = parseCssVars(css);
  const findings = [];
  const themes = [
    [':root', vars.root],
    ['.dark', vars.dark],
  ];

  for (const [selector, themeVars] of themes) {
    for (const [foregroundVar, backgroundVar] of TEXT_PAIRS) {
      const foreground = parseHexColor(themeVars[foregroundVar]);
      const background = parseHexColor(themeVars[backgroundVar]);
      if (!foreground || !background) continue;
      const ratio = contrastRatio(foreground, background);
      if (ratio < MIN_TEXT_CONTRAST) {
        const match = `${selector} ${foregroundVar} ${foreground.hex} on ${backgroundVar} ${background.hex}`;
        findings.push(
          finding({
            file,
            line: findCssVarLine(css, selector, foregroundVar),
            rule: 'css-text-contrast',
            match,
            message: `Text contrast ${ratio.toFixed(2)}:1 is below ${MIN_TEXT_CONTRAST}:1 (${match})`,
          }),
        );
      }
    }

    for (const [borderVar, backgroundVar] of BORDER_PAIRS) {
      const border = parseHexColor(themeVars[borderVar]);
      const background = parseHexColor(themeVars[backgroundVar]);
      if (!border || !background) continue;
      const ratio = contrastRatio(border, background);
      if (ratio < MIN_CONTROL_BORDER_CONTRAST) {
        const match = `${selector} ${borderVar} ${border.hex} on ${backgroundVar} ${background.hex}`;
        findings.push(
          finding({
            file,
            line: findCssVarLine(css, selector, borderVar),
            rule: 'css-control-border-contrast',
            match,
            message: `Control border contrast ${ratio.toFixed(2)}:1 is below ${MIN_CONTROL_BORDER_CONTRAST}:1 (${match})`,
          }),
        );
      }
    }

    const pick = parseHexColor(themeVars['--pick']);
    if (pick && !isAchromatic(pick)) {
      const match = `${selector} --pick ${pick.hex}`;
      findings.push(
        finding({
          file,
          line: findCssVarLine(css, selector, '--pick'),
          rule: 'pick-not-achromatic',
          match,
          message: `Pick cue must be achromatic (r === g === b), got ${pick.hex} (${match})`,
        }),
      );
    }
  }

  return findings;
}

function extractHexFromUtility(value, prefix) {
  const re = new RegExp(
    `(?<![\\w-])(?:[a-z-]+:)*${prefix}-\\[(#[0-9a-fA-F]{3,8})\\](?:\\/\\d+)?`,
    'g',
  );
  const colors = [];
  for (const match of value.matchAll(re)) {
    const parsed = parseHexColor(match[1]);
    if (parsed) colors.push({ ...parsed, token: match[0] });
  }
  return colors;
}

function scanClassColorPairs(source, stripped, file) {
  const findings = [];
  const seenPairs = new Set();
  const classRe = /\bclass\s*=\s*(?:\{\s*)?(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;
  for (const match of stripped.matchAll(classRe)) {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    const textColors = extractHexFromUtility(value, 'text');
    const bgColors = extractHexFromUtility(value, 'bg');
    for (const textColor of textColors) {
      for (const bgColor of bgColors) {
        const pairKey = `${textColor.hex}|${bgColor.hex}`;
        if (seenPairs.has(pairKey)) continue;
        const ratio = contrastRatio(textColor, bgColor);
        if (ratio < MIN_TEXT_CONTRAST) {
          seenPairs.add(pairKey);
          const tokenIndex = stripped.indexOf(textColor.token, match.index);
          const location = lineColumnAt(
            source,
            tokenIndex === -1 ? match.index : tokenIndex,
          );
          findings.push(
            finding({
              file,
              line: location.line,
              column: location.column,
              rule: 'text-contrast',
              match: `${textColor.hex} on ${bgColor.hex}`,
              message: `Text contrast ${ratio.toFixed(2)}:1 is below ${MIN_TEXT_CONTRAST}:1 (${textColor.token} on ${bgColor.token})`,
            }),
          );
        }
      }
    }
  }
  return findings;
}

function scanStyleColorPairs(source, stripped, file) {
  const findings = [];
  const seenPairs = new Set();
  const styleRe = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;
  for (const match of stripped.matchAll(styleRe)) {
    const style = match[1] ?? match[2] ?? match[3] ?? '';
    const foreground = style.match(
      /(?<![-\w])color\s*:\s*(#[0-9a-fA-F]{3,8})/i,
    )?.[1];
    const background = style.match(
      /(?<![-\w])background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})/i,
    )?.[1];
    if (!foreground || !background) continue;
    const parsedForeground = parseHexColor(foreground);
    const parsedBackground = parseHexColor(background);
    if (!parsedForeground || !parsedBackground) continue;
    const pairKey = `${parsedForeground.hex}|${parsedBackground.hex}`;
    if (seenPairs.has(pairKey)) continue;
    const ratio = contrastRatio(parsedForeground, parsedBackground);
    if (ratio < MIN_TEXT_CONTRAST) {
      seenPairs.add(pairKey);
      const location = lineColumnAt(source, match.index);
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: 'text-contrast',
          match: `${parsedForeground.hex} on ${parsedBackground.hex}`,
          message: `Text contrast ${ratio.toFixed(2)}:1 is below ${MIN_TEXT_CONTRAST}:1 (${foreground} on ${background})`,
        }),
      );
    }
  }
  return findings;
}

function scanCssRuleColorPairs(source, stripped, file) {
  const findings = [];
  const seenPairs = new Set();
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(ruleRe)) {
    const selector = match[1].trim().split('\n').pop()?.trim() ?? '';
    if (selector.startsWith('@')) continue;
    const body = match[2];
    const foreground = body.match(
      /(?<![-\w])color\s*:\s*(#[0-9a-fA-F]{3,8})/i,
    )?.[1];
    const background = body.match(
      /(?<![-\w])background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,8})/i,
    )?.[1];
    if (!foreground || !background) continue;
    const parsedForeground = parseHexColor(foreground);
    const parsedBackground = parseHexColor(background);
    if (!parsedForeground || !parsedBackground) continue;
    const pairKey = `${parsedForeground.hex}|${parsedBackground.hex}`;
    if (seenPairs.has(pairKey)) continue;
    const ratio = contrastRatio(parsedForeground, parsedBackground);
    if (ratio < MIN_TEXT_CONTRAST) {
      seenPairs.add(pairKey);
      const location = lineColumnAt(source, match.index);
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: 'text-contrast',
          match: `${parsedForeground.hex} on ${parsedBackground.hex}`,
          message: `Text contrast ${ratio.toFixed(2)}:1 is below ${MIN_TEXT_CONTRAST}:1 in ${selector || 'rule'} (${foreground} on ${background})`,
        }),
      );
    }
  }
  return findings;
}

function scanBannedPaletteValues(source, stripped, file, existingFindings) {
  const findings = [];
  const lower = stripped.toLowerCase();

  if (
    lower.includes('#f27979') &&
    lower.includes('#93000a') &&
    !existingFindings.some(
      (item) =>
        item.rule === 'text-contrast' && item.match === '#f27979 on #93000a',
    )
  ) {
    const index = lower.indexOf('#f27979');
    const location = lineColumnAt(source, index === -1 ? 0 : index);
    findings.push(
      finding({
        file,
        line: location.line,
        column: location.column,
        rule: 'banned-contrast-pair',
        match: '#f27979 on #93000a',
        message: 'Reject #F27979 text on #93000A: contrast is below 4.5:1',
      }),
    );
  }

  const greyRe = /#777777(?![\da-f])/gi;
  for (const match of stripped.matchAll(greyRe)) {
    const prefix = stripped.slice(0, match.index);
    if (/--[\w-]+\s*:\s*$/.test(prefix)) continue;
    const contextStart = Math.max(0, match.index - 300);
    const contextEnd = Math.min(
      stripped.length,
      match.index + match[0].length + 300,
    );
    const context = stripped.slice(contextStart, contextEnd);
    const hasScrim =
      /\bscrim\b|backdrop-(?:blur|brightness|opacity)|bg-black\/|\bshadow-|data-scrim/i.test(
        context,
      );
    if (!hasScrim) {
      const location = lineColumnAt(source, match.index);
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: 'bare-text-777777',
          match: '#777777',
          message:
            'Reject bare text/background #777777 without a scrim (contrast 4.48:1 against white)',
        }),
      );
    }
  }

  return findings;
}

export function auditSource(source, file = 'input.svelte', options = {}) {
  if (file && typeof file === 'object') {
    options = file;
    file = options.file ?? options.path ?? 'input.svelte';
  }
  const text = String(source);
  const findings = [];
  const isCss = /\.css$/i.test(file);

  if (isCss && /(:root|\.dark)\s*\{/.test(text)) {
    findings.push(...auditCssVars(text, file));
  }

  const stripped = stripComments(text, file);
  const isSvelte = /\.svelte$/i.test(file);

  if (isSvelte) {
    for (const match of stripped.matchAll(HEX_LITERAL_RE)) {
      const location = lineColumnAt(text, match.index);
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: 'hardcoded-hex',
          match: match[0].toLowerCase(),
          message: `Hardcoded hex color ${match[0]} in Svelte source; use a design token`,
        }),
      );
    }
  }

  for (const match of stripped.matchAll(RED_UTILITY_RE)) {
    const location = lineColumnAt(text, match.index);
    findings.push(
      finding({
        file,
        line: location.line,
        column: location.column,
        rule: 'tailwind-pick-red',
        match: match[0].toLowerCase(),
        message: `Tailwind red Pick utility "${match[0]}" is not allowed; Pick must be achromatic`,
      }),
    );
  }

  if (isSvelte) {
    for (const match of stripped.matchAll(PHOTO_UTILITY_RE)) {
      const location = lineColumnAt(text, match.index);
      const utility = match[1];
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: `photo-${utility}`,
          match: utility,
          message: `Avoid ${utility} on photo elements; it crops or zooms the frame`,
        }),
      );
    }
    findings.push(...scanClassColorPairs(text, stripped, file));
    findings.push(...scanStyleColorPairs(text, stripped, file));
  }

  if (isCss) {
    findings.push(...scanCssRuleColorPairs(text, stripped, file));
  }

  findings.push(...scanBannedPaletteValues(text, stripped, file, findings));

  if (options.cssVars && typeof options.cssVars === 'object') {
    for (const [selector, vars] of [
      [':root', options.cssVars.root ?? options.cssVars.light],
      ['.dark', options.cssVars.dark],
    ]) {
      if (!vars) continue;
      const pick = parseHexColor(vars['--pick']);
      if (pick && !isAchromatic(pick)) {
        findings.push(
          finding({
            file,
            rule: 'pick-not-achromatic',
            match: `${selector} --pick ${pick.hex}`,
            message: `Pick cue must be achromatic (r === g === b), got ${pick.hex}`,
          }),
        );
      }
    }
  }

  return sortFindings(findings);
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const left = `${a.file}\u0000${a.line}\u0000${a.column}\u0000${a.rule}\u0000${a.match}`;
    const right = `${b.file}\u0000${b.line}\u0000${b.column}\u0000${b.rule}\u0000${b.match}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

function listSourceFiles(directory) {
  const files = [];
  const entries = readdirSync(directory).sort();
  for (const entry of entries) {
    const absolute = join(directory, entry);
    const info = statSync(absolute);
    if (info.isDirectory()) {
      files.push(...listSourceFiles(absolute));
    } else if (/\.(svelte|ts|css)$/i.test(entry)) {
      files.push(absolute);
    }
  }
  return files;
}

export function auditRepository(directory = rootDir) {
  const srcDir = resolve(directory, 'src');
  const findings = [];
  for (const absolute of listSourceFiles(srcDir)) {
    const file = relative(directory, absolute).split('\\').join('/');
    const source = readFileSync(absolute, 'utf8');
    findings.push(...auditSource(source, file));
  }
  return sortFindings(findings);
}

export function summarizeBaseline(findings) {
  const counts = new Map();
  for (const item of findings) {
    const key = `${item.file}\u0000${item.rule}\u0000${item.match}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, {
        file: item.file,
        rule: item.rule,
        match: item.match,
        count: 1,
      });
    }
  }
  return [...counts.values()].sort((a, b) => {
    const left = `${a.file}\u0000${a.rule}\u0000${a.match}`;
    const right = `${b.file}\u0000${b.rule}\u0000${b.match}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export function compareWithBaseline(findings, baselineEntries) {
  const remaining = new Map();
  for (const entry of baselineEntries ?? []) {
    const key = `${entry.file}\u0000${entry.rule}\u0000${entry.match}`;
    remaining.set(key, (remaining.get(key) ?? 0) + (entry.count ?? 1));
  }
  const newFindings = [];
  for (const item of findings) {
    const key = `${item.file}\u0000${item.rule}\u0000${item.match}`;
    const left = remaining.get(key) ?? 0;
    if (left > 0) {
      remaining.set(key, left - 1);
    } else {
      newFindings.push(item);
    }
  }
  const fixed = [];
  for (const [key, count] of remaining.entries()) {
    if (count <= 0) continue;
    const [file, rule, match] = key.split('\u0000');
    fixed.push({ file, rule, match, count });
  }
  fixed.sort((a, b) => {
    const left = `${a.file}\u0000${a.rule}\u0000${a.match}`;
    const right = `${b.file}\u0000${b.rule}\u0000${b.match}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { newFindings, fixed };
}

function parseArgs(argv) {
  const args = {
    baseline: null,
    baselineExplicit: false,
    strict: false,
    writeBaseline: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict') {
      args.strict = true;
    } else if (arg === '--write-baseline') {
      args.writeBaseline = true;
    } else if (arg === '--baseline') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --baseline');
      }
      args.baseline = value;
      args.baselineExplicit = true;
      i += 1;
    } else if (arg.startsWith('--baseline=')) {
      args.baseline = arg.slice('--baseline='.length);
      args.baselineExplicit = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function readBaseline(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeBaseline(path, section, findings) {
  let document = {
    version: 1,
    generatedFrom: '23786d3',
    designTokens: [],
    copy: [],
  };
  if (existsSync(path)) {
    document = { ...document, ...readBaseline(path) };
  }
  document[section] = summarizeBaseline(findings);
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
}

function formatFinding(item) {
  return `${item.file}:${item.line}:${item.column} [${item.rule}] ${item.message}`;
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const findings = auditRepository(rootDir);

  if (args.writeBaseline) {
    const target = args.baseline
      ? resolve(process.cwd(), args.baseline)
      : defaultBaselinePath;
    writeBaseline(target, 'designTokens', findings);
    process.stdout.write(
      `Wrote ${findings.length} design-token finding(s) to ${relative(rootDir, target) || target}\n`,
    );
    return 0;
  }

  if (args.strict) {
    for (const item of findings) {
      process.stdout.write(`${formatFinding(item)}\n`);
    }
    if (findings.length > 0) {
      process.stdout.write(
        `FAIL design-token guard: ${findings.length} finding(s) in --strict mode\n`,
      );
      return 1;
    }
    process.stdout.write('PASS design-token guard: 0 findings\n');
    return 0;
  }

  const baselinePath = args.baseline
    ? resolve(process.cwd(), args.baseline)
    : defaultBaselinePath;
  if (!existsSync(baselinePath)) {
    if (args.baselineExplicit) {
      process.stderr.write(`Baseline file not found: ${baselinePath}\n`);
      return 2;
    }
    for (const item of findings) {
      process.stdout.write(`${formatFinding(item)}\n`);
    }
    if (findings.length > 0) {
      process.stdout.write(
        `FAIL design-token guard: ${findings.length} finding(s) (no baseline)\n`,
      );
      return 1;
    }
    process.stdout.write('PASS design-token guard: 0 findings\n');
    return 0;
  }

  const baseline = readBaseline(baselinePath);
  const baselineEntries = baseline.designTokens ?? [];
  const { newFindings, fixed } = compareWithBaseline(findings, baselineEntries);
  const baselineTotal = baselineEntries.reduce(
    (total, entry) => total + (entry.count ?? 1),
    0,
  );
  const fixedTotal = fixed.reduce((total, entry) => total + entry.count, 0);

  if (fixed.length > 0) {
    process.stdout.write(`Fixed baseline entries (${fixedTotal}):\n`);
    for (const entry of fixed) {
      process.stdout.write(
        `  - ${entry.file} [${entry.rule}] ${entry.match} (x${entry.count})\n`,
      );
    }
  }

  if (newFindings.length > 0) {
    process.stdout.write(
      `New design-token findings (${newFindings.length}):\n`,
    );
    for (const item of newFindings) {
      process.stdout.write(`  ${formatFinding(item)}\n`);
    }
    process.stdout.write(
      `FAIL design-token guard: ${newFindings.length} new finding(s)\n`,
    );
    return 1;
  }

  process.stdout.write(
    `PASS design-token guard: ${findings.length} existing finding(s) matched baseline (${baselineTotal} baseline entries; ${fixedTotal} fixed)\n`,
  );
  return 0;
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 2;
  }
}
