import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditCatalog,
  auditSvelte,
  auditVisibleString,
  compareWithBaseline,
  findBannedTerms,
  summarizeBaseline,
} from './check-copy.mjs';

test('findBannedTerms matches all banned terms case-insensitively', () => {
  const text =
    'Favorites, favourites, Workspace, Clear Current Selection, Lixa Pass, Folio, Bracket, Darkroom Optical Workbench';
  const terms = findBannedTerms(text).map((item) => item.term);
  assert.deepEqual(terms, [
    'Favorites',
    'Favourites',
    'Workspace',
    'Clear Current Selection',
    'Lixa Pass',
    'Folio',
    'Bracket',
    'Darkroom Optical Workbench',
  ]);
});

test('findBannedTerms uses word boundaries', () => {
  assert.deepEqual(findBannedTerms('Folder and brackets are fine'), []);
  assert.equal(findBannedTerms('Loading Workspace…').length, 1);
});

test('auditCatalog checks en.json values but not keys', () => {
  const catalog = {
    'nav.favorites': 'Picks',
    'nav.workspace': 'Workspace',
    'picks.clearCurrentSelection': 'Clear Current Selection',
    'picks.folio': 'Folio',
  };
  const findings = auditCatalog(catalog);
  const banned = findings
    .filter((item) => item.rule === 'banned-vocabulary')
    .map((item) => item.match)
    .sort();
  assert.deepEqual(banned, ['clear current selection', 'folio', 'workspace']);
});

test('auditVisibleString rejects hex literals and Command glyphs in copy', () => {
  const findings = auditVisibleString('Use #Ff00Aa or press ⌘ Z', {
    file: 'src/components/Probe.svelte',
  });
  assert.ok(findings.some((item) => item.rule === 'hex-in-copy'));
  assert.ok(findings.some((item) => item.rule === 'command-glyph'));
  assert.equal(
    findings.find((item) => item.rule === 'hex-in-copy')?.match,
    '#ff00aa',
  );
});

test('auditVisibleString skips route-like strings', () => {
  assert.deepEqual(auditVisibleString('/favourites'), []);
  assert.deepEqual(auditVisibleString('/favourites/nested'), []);
});

test('auditSvelte scans text and aria-label/title/placeholder literals', () => {
  const source = `
    <script>
      // Favorites and Workspace in a comment
      const route = '/favourites';
      const favorites = 1;
    </script>
    <!-- Favourites in an HTML comment -->
    <div title="Workspace">
      <p>Clear Current Selection</p>
      <a href="/favourites">Open</a>
      <button aria-label={'Favorites'}>Pick</button>
      <p>Folio #fff</p>
      <p>Press ⌘ K</p>
    </div>
  `;
  const findings = auditSvelte(source, 'src/components/Probe.svelte');
  const bannedMatches = findings
    .filter((item) => item.rule === 'banned-vocabulary')
    .map((item) => item.match)
    .sort();
  assert.deepEqual(bannedMatches, [
    'clear current selection',
    'favorites',
    'folio',
    'workspace',
  ]);
  assert.ok(findings.some((item) => item.rule === 'hex-in-copy'));
  assert.ok(findings.some((item) => item.rule === 'command-glyph'));
  assert.equal(
    findings.filter((item) => item.rule === 'banned-vocabulary').length,
    4,
  );
});

test('auditSvelte ignores identifiers and routes outside visible copy', () => {
  const source = `
    <script lang="ts">
      const favourites = ['/favourites', '/picks'];
      const workspace = { favourites };
    </script>
    <a href="/favourites">Picks</a>
    <p>{favourites.length} picked</p>
  `;
  assert.deepEqual(auditSvelte(source, 'src/routes/picks/+page.svelte'), []);
});

test('auditSvelte allows Command glyphs in shortcut references', () => {
  const overlay = '<p>Press ⌘ Z</p>';
  assert.deepEqual(
    auditSvelte(overlay, 'src/components/ShortcutOverlay.svelte'),
    [],
  );
  assert.deepEqual(
    auditSvelte(overlay, 'src/components/ShortcutKeys.svelte'),
    [],
  );
  const elsewhere = auditSvelte(overlay, 'src/components/Probe.svelte');
  assert.ok(elsewhere.some((item) => item.rule === 'command-glyph'));
});

test('auditSvelte reports line numbers for visible findings', () => {
  const source = `\n<p>ok</p>\n<p>Favorites</p>\n`;
  const findings = auditSvelte(source, 'src/components/Probe.svelte');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'banned-vocabulary');
  assert.equal(findings[0].line, 3);
});

test('compareWithBaseline fails only on new findings and reports fixed entries', () => {
  const baseline = summarizeBaseline([
    {
      file: 'src/routes/+page.svelte',
      rule: 'banned-vocabulary',
      match: 'workspace',
      line: 25,
      column: 1,
    },
    {
      file: 'src/lib/i18n/en.json',
      rule: 'banned-vocabulary',
      match: 'workspace',
      line: 69,
      column: 1,
    },
  ]);
  const current = [
    {
      file: 'src/routes/+page.svelte',
      rule: 'banned-vocabulary',
      match: 'workspace',
      line: 25,
      column: 1,
    },
    {
      file: 'src/routes/+page.svelte',
      rule: 'banned-vocabulary',
      match: 'folio',
      line: 30,
      column: 1,
    },
  ];
  const { newFindings, fixed } = compareWithBaseline(current, baseline);
  assert.equal(newFindings.length, 1);
  assert.equal(newFindings[0].match, 'folio');
  assert.deepEqual(fixed, [
    {
      file: 'src/lib/i18n/en.json',
      rule: 'banned-vocabulary',
      match: 'workspace',
      count: 1,
    },
  ]);
});
