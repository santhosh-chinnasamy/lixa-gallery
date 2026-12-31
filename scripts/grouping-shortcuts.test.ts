import assert from 'node:assert/strict';
import { test } from 'node:test';
import { get } from 'svelte/store';
import {
  SHORTCUTS,
  setShortcutLayer,
  shortcutContext,
  shortcutMatches,
  shortcutsFor,
} from '../src/lib/shortcuts.ts';

interface KeyInit {
  key: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

function keyEvent({
  key,
  shiftKey = false,
  metaKey = false,
  ctrlKey = false,
  altKey = false,
}: KeyInit): KeyboardEvent {
  return {
    key,
    shiftKey,
    metaKey,
    ctrlKey,
    altKey,
  } as KeyboardEvent;
}

function otherMatches(event: KeyboardEvent, excludeIds: string[]): string[] {
  return SHORTCUTS.filter(
    (shortcut) =>
      !excludeIds.includes(shortcut.id) && shortcutMatches(event, shortcut.id),
  ).map((shortcut) => shortcut.id);
}

test('grouping shortcuts are declared with the expected chords and contexts', () => {
  const byId = new Map(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

  const toggle = byId.get('toggle-stack');
  assert.deepEqual(toggle?.chords, [['G']]);
  assert.deepEqual(toggle?.contexts, ['grid']);

  const winner = byId.get('pick-stack-winner');
  assert.deepEqual(winner?.chords, [['Shift', 'P']]);
  assert.deepEqual(winner?.contexts, ['grid', 'viewer']);

  assert.ok(
    shortcutsFor('grid').some((shortcut) => shortcut.id === 'toggle-stack'),
  );
  assert.ok(
    shortcutsFor('grid').some(
      (shortcut) => shortcut.id === 'pick-stack-winner',
    ),
  );
  assert.ok(
    shortcutsFor('viewer').some(
      (shortcut) => shortcut.id === 'pick-stack-winner',
    ),
  );
  assert.ok(
    !shortcutsFor('viewer').some((shortcut) => shortcut.id === 'toggle-stack'),
  );
});

test('Shift+P matches pick-stack-winner and does not match pick', () => {
  const event = keyEvent({ key: 'P', shiftKey: true });
  assert.equal(shortcutMatches(event, 'pick-stack-winner'), true);
  assert.equal(shortcutMatches(event, 'pick'), false);

  const lowerWithShift = keyEvent({ key: 'p', shiftKey: true });
  assert.equal(shortcutMatches(lowerWithShift, 'pick-stack-winner'), true);
  assert.equal(shortcutMatches(lowerWithShift, 'pick'), false);
});

test('plain p and P without shift still match pick but not pick-stack-winner', () => {
  for (const key of ['p', 'P']) {
    const event = keyEvent({ key });
    assert.equal(shortcutMatches(event, 'pick'), true, key);
    assert.equal(shortcutMatches(event, 'pick-stack-winner'), false, key);
  }
});

test('shifted pick alternates no longer match plain pick', () => {
  for (const key of ['L', 'F']) {
    const event = keyEvent({ key, shiftKey: true });
    assert.equal(shortcutMatches(event, 'pick'), false, key);
    assert.equal(shortcutMatches(event, 'pick-stack-winner'), false, key);
  }
});

test('modified Shift+P does not match pick-stack-winner', () => {
  for (const modifiers of [
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
  ]) {
    const event = keyEvent({ key: 'P', shiftKey: true, ...modifiers });
    assert.equal(shortcutMatches(event, 'pick-stack-winner'), false);
    assert.equal(shortcutMatches(event, 'pick'), false);
  }
});

test('G and g match toggle-stack, shifted G does not', () => {
  // CapsLock (uppercase key, no shift flag) still toggles the stack.
  for (const key of ['g', 'G']) {
    const event = keyEvent({ key });
    assert.equal(shortcutMatches(event, 'toggle-stack'), true, key);
  }

  const shifted = keyEvent({ key: 'G', shiftKey: true });
  assert.equal(shortcutMatches(shifted, 'toggle-stack'), false);
});

test('grouping shortcuts do not collide with existing shortcuts', () => {
  // The grouping chords must not trigger any other shortcut.
  const groupingEvents: { event: KeyboardEvent; excludeIds: string[] }[] = [
    {
      event: keyEvent({ key: 'P', shiftKey: true }),
      excludeIds: ['pick-stack-winner'],
    },
    { event: keyEvent({ key: 'g' }), excludeIds: ['toggle-stack'] },
    { event: keyEvent({ key: 'G' }), excludeIds: ['toggle-stack'] },
  ];
  for (const { event, excludeIds } of groupingEvents) {
    assert.deepEqual(
      otherMatches(event, excludeIds),
      [],
      `${event.key} shift=${event.shiftKey}`,
    );
  }

  // Plain p/P belong to pick alone (and to neither grouping shortcut).
  for (const key of ['p', 'P']) {
    assert.deepEqual(otherMatches(keyEvent({ key }), ['pick']), [], key);
  }

  // Shift+G triggers nothing at all.
  assert.deepEqual(
    otherMatches(keyEvent({ key: 'G', shiftKey: true }), []),
    [],
  );

  // No other shortcut declares the same chords.
  const chordOwners = (chord: string[]): string[] =>
    SHORTCUTS.filter(
      (shortcut) => JSON.stringify(shortcut.chords) === JSON.stringify([chord]),
    ).map((shortcut) => shortcut.id);
  assert.deepEqual(chordOwners(['G']), ['toggle-stack']);
  assert.deepEqual(chordOwners(['Shift', 'P']), ['pick-stack-winner']);
});

test('compare, burst-duel, and four-up shortcuts are declared in grid and viewer', () => {
  const byId = new Map(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

  const compare = byId.get('compare');
  assert.deepEqual(compare?.chords, [['C']]);
  assert.deepEqual(compare?.contexts, ['grid', 'viewer']);

  const duel = byId.get('burst-duel');
  assert.deepEqual(duel?.chords, [['D']]);
  assert.deepEqual(duel?.contexts, ['grid', 'viewer']);

  const fourUp = byId.get('four-up');
  assert.deepEqual(fourUp?.chords, [['Q']]);
  assert.deepEqual(fourUp?.contexts, ['grid', 'viewer']);

  for (const id of ['compare', 'burst-duel', 'four-up']) {
    assert.ok(
      shortcutsFor('grid').some((shortcut) => shortcut.id === id),
      `grid should include ${id}`,
    );
    assert.ok(
      shortcutsFor('viewer').some((shortcut) => shortcut.id === id),
      `viewer should include ${id}`,
    );
  }
});

test('C and c match compare without modifiers', () => {
  for (const key of ['c', 'C']) {
    const event = keyEvent({ key });
    assert.equal(shortcutMatches(event, 'compare'), true, key);
    assert.deepEqual(otherMatches(event, ['compare']), [], key);
  }

  for (const modifiers of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    const event = keyEvent({ key: 'c', ...modifiers });
    assert.equal(shortcutMatches(event, 'compare'), false);
  }
});

test('D and d match burst-duel without modifiers', () => {
  for (const key of ['d', 'D']) {
    const event = keyEvent({ key });
    assert.equal(shortcutMatches(event, 'burst-duel'), true, key);
    assert.deepEqual(otherMatches(event, ['burst-duel']), [], key);
  }

  for (const modifiers of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    const event = keyEvent({ key: 'd', ...modifiers });
    assert.equal(shortcutMatches(event, 'burst-duel'), false);
  }
});

test('Q and q match four-up while Cmd/Ctrl/Shift+Q do not', () => {
  for (const key of ['q', 'Q']) {
    const event = keyEvent({ key });
    assert.equal(shortcutMatches(event, 'four-up'), true, key);
    assert.deepEqual(otherMatches(event, ['four-up']), [], key);
  }

  for (const modifiers of [
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
  ]) {
    const event = keyEvent({ key: 'q', ...modifiers });
    assert.equal(shortcutMatches(event, 'four-up'), false);
  }
});

test('no shortcut matcher collisions in grid or viewer contexts', () => {
  const events = new Map<string, KeyboardEvent>();
  for (const shortcut of SHORTCUTS) {
    for (const chord of shortcut.chords) {
      for (const event of eventsForChord(chord)) {
        const key = JSON.stringify([
          event.key,
          event.shiftKey,
          event.metaKey,
          event.ctrlKey,
          event.altKey,
        ]);
        events.set(key, event);
      }
    }
  }

  for (const context of ['grid', 'viewer'] as const) {
    const contextShortcuts = shortcutsFor(context);
    for (const event of events.values()) {
      const matched = [
        ...new Set(
          contextShortcuts
            .filter((shortcut) => shortcutMatches(event, shortcut.id))
            .map((shortcut) => shortcut.id),
        ),
      ];
      assert.ok(
        matched.length <= 1,
        `${context}: ${event.key} (shift=${event.shiftKey}, meta=${event.metaKey}, ctrl=${event.ctrlKey}, alt=${event.altKey}) matched ${matched.join(', ')}`,
      );
    }
  }
});

test('compare layer overrides viewer and grid while slideshow overrides compare', () => {
  try {
    setShortcutLayer('grid', true);
    assert.equal(get(shortcutContext), 'grid');
    setShortcutLayer('viewer', true);
    assert.equal(get(shortcutContext), 'viewer');

    setShortcutLayer('compare', true);
    assert.equal(get(shortcutContext), 'compare');

    setShortcutLayer('slideshow', true);
    assert.equal(get(shortcutContext), 'slideshow');

    setShortcutLayer('slideshow', false);
    assert.equal(get(shortcutContext), 'compare');
    setShortcutLayer('compare', false);
    assert.equal(get(shortcutContext), 'viewer');
    setShortcutLayer('viewer', false);
    assert.equal(get(shortcutContext), 'grid');
    setShortcutLayer('grid', false);
    assert.equal(get(shortcutContext), 'app');
  } finally {
    for (const layer of [
      'slideshow',
      'compare',
      'viewer',
      'favourites',
      'grid',
    ] as const) {
      setShortcutLayer(layer, false);
    }
  }
});

function eventForChord(chord: string[]): KeyboardEvent | null {
  let shiftKey = false;
  let metaKey = false;
  let ctrlKey = false;
  let altKey = false;
  let keyName: string | null = null;

  for (const token of chord) {
    if (token === 'Ctrl') ctrlKey = true;
    else if (token === '⌘') metaKey = true;
    else if (token === 'Shift') shiftKey = true;
    else if (token === 'Alt') altKey = true;
    else keyName = token;
  }
  if (keyName === null) return null;

  const keyAliases: Record<string, string> = {
    Space: ' ',
    '←': 'ArrowLeft',
    '→': 'ArrowRight',
    '↑': 'ArrowUp',
    '↓': 'ArrowDown',
    PgUp: 'PageUp',
    PgDn: 'PageDown',
    Esc: 'Escape',
    '−': '-',
  };
  const key = keyAliases[keyName] ?? keyName;
  return keyEvent({ key, shiftKey, metaKey, ctrlKey, altKey });
}

function eventsForChord(chord: string[]): KeyboardEvent[] {
  if (chord.length === 1 && chord[0] === '1–5') {
    return ['1', '2', '3', '4', '5'].map((key) => keyEvent({ key }));
  }
  const event = eventForChord(chord);
  return event ? [event] : [];
}
