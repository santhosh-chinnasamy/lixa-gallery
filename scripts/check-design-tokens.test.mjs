import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditSource,
  compareWithBaseline,
  contrastRatio,
  isAchromatic,
  parseCssVars,
  parseHexColor,
  summarizeBaseline,
} from './check-design-tokens.mjs';

test('contrastRatio computes exact WCAG 2.1 extremes', () => {
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#000000'), 21);
  assert.equal(contrastRatio('#ffffff', '#ffffff'), 1);
  assert.equal(contrastRatio('#000', '#fff'), 21);
});

test('contrastRatio reproduces seeded WCAG failures', () => {
  const roseOnWine = contrastRatio('#F27979', '#93000A');
  assert.ok(roseOnWine < 4.5, `expected < 4.5, got ${roseOnWine}`);
  assert.ok(roseOnWine > 3.4, `expected > 3.4, got ${roseOnWine}`);

  const greyOnWhite = contrastRatio('#777777', '#ffffff');
  assert.ok(greyOnWhite < 4.5, `expected < 4.5, got ${greyOnWhite}`);
  assert.ok(greyOnWhite > 4.47, `expected > 4.47, got ${greyOnWhite}`);

  const whiteOnGrey = contrastRatio('#ffffff', '#777777');
  assert.equal(whiteOnGrey, greyOnWhite);
});

test('contrastRatio accepts arrays and channel objects', () => {
  assert.equal(contrastRatio([0, 0, 0], [255, 255, 255]), 21);
  assert.equal(
    contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }),
    21,
  );
});

test('isAchromatic enforces r === g === b', () => {
  assert.equal(isAchromatic('#777777'), true);
  assert.equal(isAchromatic('#ffffff'), true);
  assert.equal(isAchromatic('#000'), true);
  assert.equal(isAchromatic('#c23b3b'), false);
  assert.equal(isAchromatic('#d45959'), false);
  assert.equal(isAchromatic('#F27979'), false);
  assert.deepEqual(parseHexColor('#c23b3b'), {
    r: 194,
    g: 59,
    b: 59,
    hex: '#c23b3b',
  });
});

test('parseCssVars reads :root and .dark custom properties and ignores comments', () => {
  const css = `
    :root {
      /* --pick: #ff0000; */
      --fg: #1a1a1a;
      --bg-app: #f3f3f3;
      --font-ui: system-ui, sans-serif;
    }
    .dark {
      --fg: #ededed;
      --bg-app: #141414;
      --pick: #c23b3b;
    }
  `;
  assert.deepEqual(parseCssVars(css), {
    root: {
      '--fg': '#1a1a1a',
      '--bg-app': '#f3f3f3',
      '--font-ui': 'system-ui, sans-serif',
    },
    dark: {
      '--fg': '#ededed',
      '--bg-app': '#141414',
      '--pick': '#c23b3b',
    },
  });
});

test('auditSource rejects low-contrast CSS text, borders, and red Picks', () => {
  const css = `
    :root {
      --fg: #777777;
      --bg-app: #ffffff;
      --border-strong: #dddddd;
      --pick: #c23b3b;
    }
    .dark {
      --fg: #ededed;
      --bg-app: #141414;
      --pick: #d45959;
    }
  `;
  const findings = auditSource(css, 'src/app.css');
  assert.ok(
    findings.some((item) => item.rule === 'css-text-contrast'),
    'expected css-text-contrast finding',
  );
  assert.ok(
    findings.some((item) => item.rule === 'css-control-border-contrast'),
    'expected css-control-border-contrast finding',
  );
  const pickMatches = findings
    .filter((item) => item.rule === 'pick-not-achromatic')
    .map((item) => item.match)
    .sort();
  assert.deepEqual(pickMatches, [
    '.dark --pick #d45959',
    ':root --pick #c23b3b',
  ]);
});

test('auditSource accepts achromatic Pick and sufficient CSS contrast', () => {
  const css = `
    :root {
      --fg: #111111;
      --bg-app: #ffffff;
      --border-strong: #767676;
      --pick: #777777;
    }
    .dark {
      --fg: #eeeeee;
      --bg-app: #141414;
      --pick: #888888;
    }
  `;
  const findings = auditSource(css, 'src/app.css');
  assert.deepEqual(findings, []);
});

test('auditSource scans Svelte hex literals excluding comments', () => {
  const source = `
    <script>
      // #ff0000 is a comment
      /* #00ff00 is also a comment */
      const route = '/favourites';
      const favorites = '#abcdef';
    </script>
    <!-- #123456 should be ignored -->
    <style>
      /* #654321 ignored */
      .probe { color: #c4a574; }
    </style>
    <div class="ring-[#8a6a3d]">ok</div>
    {#each ['a'] as item}
      <span>{item}</span>
    {/each}
  `;
  const findings = auditSource(source, 'src/components/Probe.svelte');
  const hexes = findings
    .filter((item) => item.rule === 'hardcoded-hex')
    .map((item) => item.match)
    .sort();
  assert.deepEqual(hexes, ['#8a6a3d', '#abcdef', '#c4a574']);
});

test('auditSource rejects Tailwind red Pick utilities and photo utilities', () => {
  const source = `
    <img class="object-cover scale-150" src="a.jpg" alt="a" />
    <button class="bg-background/95 hover:text-red-600 group-hover:bg-red-500">
      Pick
    </button>
  `;
  const findings = auditSource(source, 'src/components/ImageCard.svelte');
  const rules = findings.map((item) => item.rule);
  assert.ok(rules.includes('photo-object-cover'));
  assert.ok(rules.includes('photo-scale-150'));
  assert.deepEqual(
    findings
      .filter((item) => item.rule === 'tailwind-pick-red')
      .map((item) => item.match)
      .sort(),
    ['group-hover:bg-red-500', 'hover:text-red-600'],
  );
});

test('auditSource rejects the seeded #F27979/#93000A text pair', () => {
  const source = `<div class="text-[#F27979] bg-[#93000A]">Bad</div>`;
  const findings = auditSource(source, 'src/components/Probe.svelte');
  assert.ok(
    findings.some(
      (item) =>
        item.rule === 'text-contrast' && item.match === '#f27979 on #93000a',
    ),
  );
});

test('auditSource rejects bare #777777 copy unless a scrim is present', () => {
  const bare = auditSource(
    `<span class="text-[#777777]">Bare</span>`,
    'src/components/Probe.svelte',
  );
  assert.ok(bare.some((item) => item.rule === 'bare-text-777777'));

  const scrimmed = auditSource(
    `<span class="text-[#777777]" data-scrim>Scrimmed</span>`,
    'src/components/Probe.svelte',
  );
  assert.equal(
    scrimmed.some((item) => item.rule === 'bare-text-777777'),
    false,
  );
});

test('compareWithBaseline separates new regressions from fixed entries', () => {
  const baseline = summarizeBaseline([
    {
      file: 'src/a.svelte',
      rule: 'hardcoded-hex',
      match: '#111111',
      line: 1,
      column: 1,
    },
    {
      file: 'src/a.svelte',
      rule: 'hardcoded-hex',
      match: '#111111',
      line: 2,
      column: 1,
    },
    {
      file: 'src/b.svelte',
      rule: 'photo-object-cover',
      match: 'object-cover',
      line: 1,
      column: 1,
    },
  ]);
  const current = [
    {
      file: 'src/a.svelte',
      rule: 'hardcoded-hex',
      match: '#111111',
      line: 1,
      column: 1,
    },
    {
      file: 'src/a.svelte',
      rule: 'hardcoded-hex',
      match: '#222222',
      line: 2,
      column: 1,
    },
  ];
  const { newFindings, fixed } = compareWithBaseline(current, baseline);
  assert.equal(newFindings.length, 1);
  assert.equal(newFindings[0].match, '#222222');
  assert.deepEqual(fixed, [
    {
      file: 'src/a.svelte',
      rule: 'hardcoded-hex',
      match: '#111111',
      count: 1,
    },
    {
      file: 'src/b.svelte',
      rule: 'photo-object-cover',
      match: 'object-cover',
      count: 1,
    },
  ]);
});
