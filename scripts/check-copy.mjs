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

export const BANNED_TERMS = [
  'Favorites',
  'Favourites',
  'Workspace',
  'Clear Current Selection',
  'Lixa Pass',
  'Folio',
  'Bracket',
  'Darkroom Optical Workbench',
];

const BANNED_TERM_PATTERNS = BANNED_TERMS.map((term) => {
  const escaped = term
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  const optionalPlural = term.endsWith('s') ? '?' : '';
  return {
    term,
    regex: new RegExp(`\\b${escaped}${optionalPlural}\\b`, 'i'),
  };
});

const HEX_IN_COPY_RE = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![0-9a-fA-F])/g;
const COMMAND_GLYPH_RE = /⌘|\bCmd\b/g;
const ROUTE_LIKE_RE = /^\/[\w./-]*$/;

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

function maskNonTemplateSvelte(source) {
  const blockRe =
    /<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->/g;
  let out = '';
  let last = 0;
  for (const match of source.matchAll(blockRe)) {
    out += source.slice(last, match.index);
    out += blankPreservingNewlines(match[0]);
    last = match.index + match[0].length;
  }
  out += source.slice(last);
  return out;
}

function maskSvelteExpressions(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    if (source[i] !== '{') {
      out += source[i];
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    let j = i;
    while (j < source.length) {
      const char = source[j];
      if (char === "'" || char === '"' || char === '`') {
        const quote = char;
        j += 1;
        while (j < source.length) {
          if (source[j] === '\\') {
            j += 2;
            continue;
          }
          if (source[j] === quote) {
            j += 1;
            break;
          }
          j += 1;
        }
        continue;
      }
      if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }
    out += blankPreservingNewlines(source.slice(start, j));
    i = j;
  }
  return out;
}

function isShortcutReferenceFile(file) {
  const normalized = String(file).split('\\').join('/');
  return (
    /(?:^|\/)(?:ShortcutOverlay\.svelte|ShortcutKeys\.svelte|shortcuts\.ts)$/.test(
      normalized,
    ) || /(?:^|\/)shortcuts\.ts$/.test(normalized)
  );
}

function finding({ file, line = 1, column = 1, rule, match, message }) {
  return { file, line, column, rule, match, message };
}

export function findBannedTerms(text) {
  const results = [];
  for (const { term, regex } of BANNED_TERM_PATTERNS) {
    const globalRe = new RegExp(regex.source, 'gi');
    for (const match of String(text).matchAll(globalRe)) {
      results.push({ term, matched: match[0], index: match.index });
    }
  }
  return results.sort((a, b) => a.index - b.index);
}

export function auditVisibleString(
  text,
  {
    file = 'input.svelte',
    line = 1,
    column = 1,
    sourceOffset = 0,
    source = null,
    context = 'user-visible copy',
    allowCommandGlyph = false,
  } = {},
) {
  const value = String(text);
  if (!value.trim()) return [];
  if (ROUTE_LIKE_RE.test(value.trim())) return [];

  const findings = [];
  const resolveLocation = (index) => {
    if (!source) {
      return { line, column: column + index };
    }
    return lineColumnAt(source, sourceOffset + index);
  };

  const seenBanned = new Set();
  for (const banned of findBannedTerms(value)) {
    const canonical = banned.term.toLowerCase();
    if (seenBanned.has(canonical)) continue;
    seenBanned.add(canonical);
    const location = resolveLocation(banned.index);
    findings.push(
      finding({
        file,
        line: location.line,
        column: location.column,
        rule: 'banned-vocabulary',
        match: canonical,
        message: `Banned vocabulary "${banned.matched}" in ${context}; use Pick/Library language instead`,
      }),
    );
  }

  for (const match of value.matchAll(HEX_IN_COPY_RE)) {
    const location = resolveLocation(match.index);
    findings.push(
      finding({
        file,
        line: location.line,
        column: location.column,
        rule: 'hex-in-copy',
        match: match[0].toLowerCase(),
        message: `Hex color literal "${match[0]}" in ${context}; use a design token`,
      }),
    );
  }

  if (!allowCommandGlyph) {
    for (const match of value.matchAll(COMMAND_GLYPH_RE)) {
      const location = resolveLocation(match.index);
      findings.push(
        finding({
          file,
          line: location.line,
          column: location.column,
          rule: 'command-glyph',
          match: match[0],
          message: `macOS/dual Command glyph "${match[0]}" outside ShortcutOverlay/shortcuts reference in ${context}`,
        }),
      );
    }
  }

  return findings;
}

function extractStringLiterals(expression) {
  const literals = [];
  const literalRe = /(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  for (const match of expression.matchAll(literalRe)) {
    const raw = match[2];
    if (raw.includes('${')) continue;
    literals.push({ value: raw, index: match.index });
  }
  return literals;
}

function auditAttributes(source, masked, file, allowCommandGlyph) {
  const findings = [];
  const attrRe =
    /\b(aria-label|title|placeholder)\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|\{([^{}]*)\})/g;
  for (const match of masked.matchAll(attrRe)) {
    const attrName = match[1];
    const valueStart = (() => {
      const equalsIndex = masked.indexOf('=', match.index);
      const raw = masked.slice(equalsIndex + 1);
      const leading = raw.match(/^\s*/)?.[0]?.length ?? 0;
      return equalsIndex + 1 + leading;
    })();
    if (match[5] !== undefined) {
      for (const literal of extractStringLiterals(match[5])) {
        findings.push(
          ...auditVisibleString(literal.value, {
            file,
            source,
            sourceOffset: valueStart + 1 + literal.index,
            context: `${attrName} attribute`,
            allowCommandGlyph,
          }),
        );
      }
    } else {
      const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
      const maskedValue = maskSvelteExpressions(rawValue);
      findings.push(
        ...auditVisibleString(maskedValue, {
          file,
          source,
          sourceOffset: valueStart + 1,
          context: `${attrName} attribute`,
          allowCommandGlyph,
        }),
      );
    }
  }
  return findings;
}

function auditTextNodes(source, masked, file, allowCommandGlyph) {
  const findings = [];
  const withoutExpressions = maskSvelteExpressions(masked);
  const tagRe = /<[^>]*>/g;
  let lastTagEnd = 0;
  const processSegment = (segment, offset) => {
    if (!segment.trim()) return;
    const leading = segment.match(/^\s*/)?.[0]?.length ?? 0;
    const trailing = segment.match(/\s*$/)?.[0]?.length ?? 0;
    const end = trailing === 0 ? segment.length : segment.length - trailing;
    findings.push(
      ...auditVisibleString(segment.slice(leading, end), {
        file,
        source,
        sourceOffset: offset + leading,
        context: 'rendered text',
        allowCommandGlyph,
      }),
    );
  };
  for (const tag of withoutExpressions.matchAll(tagRe)) {
    processSegment(withoutExpressions.slice(lastTagEnd, tag.index), lastTagEnd);
    lastTagEnd = tag.index + tag[0].length;
  }
  processSegment(withoutExpressions.slice(lastTagEnd), lastTagEnd);
  return findings;
}

export function auditSvelte(source, file = 'input.svelte') {
  const text = String(source);
  const masked = maskNonTemplateSvelte(text);
  const allowCommandGlyph = isShortcutReferenceFile(file);
  const findings = [
    ...auditAttributes(text, masked, file, allowCommandGlyph),
    ...auditTextNodes(text, masked, file, allowCommandGlyph),
  ];
  return sortFindings(findings);
}

function findCatalogKeyLine(rawSource, key) {
  if (!rawSource) return 1;
  const lines = String(rawSource).split('\n');
  const needle = `"${key}"`;
  const index = lines.findIndex((line) => line.includes(needle));
  return index === -1 ? 1 : index + 1;
}

export function auditCatalog(
  catalog,
  file = 'src/lib/i18n/en.json',
  rawSource = null,
) {
  const findings = [];
  const entries = Object.entries(catalog ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [key, value] of entries) {
    if (typeof value !== 'string') continue;
    const line = findCatalogKeyLine(rawSource, key);
    findings.push(
      ...auditVisibleString(value, {
        file,
        line,
        column: 1,
        context: `catalog value ${key}`,
      }),
    );
  }
  return sortFindings(findings);
}

export function auditCopy({ catalog, catalogSource, svelte = [] }) {
  const findings = auditCatalog(catalog, 'src/lib/i18n/en.json', catalogSource);
  for (const entry of [...svelte].sort((a, b) =>
    a.file < b.file ? -1 : a.file > b.file ? 1 : 0,
  )) {
    findings.push(...auditSvelte(entry.source, entry.file));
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

function listSvelteFiles(directory) {
  const files = [];
  const entries = readdirSync(directory).sort();
  for (const entry of entries) {
    const absolute = join(directory, entry);
    const info = statSync(absolute);
    if (info.isDirectory()) {
      files.push(...listSvelteFiles(absolute));
    } else if (/\.svelte$/i.test(entry)) {
      files.push(absolute);
    }
  }
  return files;
}

export function auditRepository(directory = rootDir) {
  const enPath = resolve(directory, 'src/lib/i18n/en.json');
  const enSource = readFileSync(enPath, 'utf8');
  const catalog = JSON.parse(enSource);
  const svelte = [];
  for (const absolute of listSvelteFiles(resolve(directory, 'src'))) {
    svelte.push({
      file: relative(directory, absolute).split('\\').join('/'),
      source: readFileSync(absolute, 'utf8'),
    });
  }
  return auditCopy({ catalog, catalogSource: enSource, svelte });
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
    writeBaseline(target, 'copy', findings);
    process.stdout.write(
      `Wrote ${findings.length} copy finding(s) to ${relative(rootDir, target) || target}\n`,
    );
    return 0;
  }

  if (args.strict) {
    for (const item of findings) {
      process.stdout.write(`${formatFinding(item)}\n`);
    }
    if (findings.length > 0) {
      process.stdout.write(
        `FAIL copy guard: ${findings.length} finding(s) in --strict mode\n`,
      );
      return 1;
    }
    process.stdout.write('PASS copy guard: 0 findings\n');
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
        `FAIL copy guard: ${findings.length} finding(s) (no baseline)\n`,
      );
      return 1;
    }
    process.stdout.write('PASS copy guard: 0 findings\n');
    return 0;
  }

  const baseline = readBaseline(baselinePath);
  const baselineEntries = baseline.copy ?? [];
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
    process.stdout.write(`New copy findings (${newFindings.length}):\n`);
    for (const item of newFindings) {
      process.stdout.write(`  ${formatFinding(item)}\n`);
    }
    process.stdout.write(
      `FAIL copy guard: ${newFindings.length} new finding(s)\n`,
    );
    return 1;
  }

  process.stdout.write(
    `PASS copy guard: ${findings.length} existing finding(s) matched baseline (${baselineTotal} baseline entries; ${fixedTotal} fixed)\n`,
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
