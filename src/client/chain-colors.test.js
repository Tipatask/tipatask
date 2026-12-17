import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';

// (TPT9659) Dependency chains keep one palette color for good: chain-colors.js groups
// buildDepGraph() output into chains and saves each task's color per project.

const { CHAIN_COLORS } = await import('./constants.js');
const chains = await import('./chain-colors.js');
const {
  assignChainColors, assignProjectChainColors, chainColorOf, chainMembersOf, chainColorStorageKey,
  compareTaskKeys, findChains, normalizeChainState, CHAIN_COLOR_STORAGE_KEY, MAX_STORED_CHAIN_TASKS,
  _resetChainColorsForTest,
} = chains;

const P = CHAIN_COLORS;
const KEY = 'test-chain-colors';

// { A: [], B: ['A'] } → [{ id: 'A', dependencies: [] }, { id: 'B', dependencies: ['A'] }]
const tasks = spec => Object.entries(spec).map(([id, dependencies]) => ({ id, dependencies }));

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    writes: 0,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { this.writes++; map.set(key, String(value)); },
  };
}

const stored = (storage, key = KEY) => JSON.parse(storage.getItem(key));
const colorsOf = (map, ids) => ids.map(id => map.get(id.toLowerCase()) ?? null);

beforeEach(() => {
  _resetChainColorsForTest();
});

// ── Palette ─────────────────────────────────────────────────────────────────────────────────

test('CHAIN_COLORS is one fixed, ordered palette', () => {
  // Stored chains keep an index into this list: its entries are only ever appended.
  assert.deepEqual([...P], ['#b472e1', '#48a132', '#df62a4', '#c08200', '#009ac3', '#ea6452', '#5c8af7', '#00a186']);
  assert.equal(Object.isFrozen(P), true);
  assert.equal(new Set(P).size, P.length);
});

const luminance = hex => {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map(c => c + c).join('');
  const [r, g, b] = [0, 2, 4].map(i => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('every chain color clears 3:1 on every light and dark card', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const cards = [...css.matchAll(/--c-bg-card:\s*([^;]+);/g)].map(match => match[1].trim());
  for (const card of cards) assert.match(card, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i, `card ground ${card} is not a plain color`);
  assert.ok(cards.some(card => luminance(card) > 0.5), 'light cards were read');
  assert.ok(cards.some(card => luminance(card) < 0.1), 'dark cards were read');
  for (const color of P) {
    for (const card of cards) {
      const ratio = contrast(color, card);
      assert.ok(ratio >= 3, `${color} on ${card} is ${ratio.toFixed(2)}:1`);
    }
  }
});

// ── Chains ──────────────────────────────────────────────────────────────────────────────────

test('findChains links tasks in either direction, through any number of steps and through keys the list lacks', () => {
  const list = tasks({
    A: [], B: ['A'], C: ['B'], D: ['C'], // A ← B ← C ← D: one chain, links in both directions
    E: ['X9'], F: ['x9'], // linked through X9, which the list does not hold, in any case
    G: [], // alone
    H: ['H'], // linked only to itself
    I: ['K'], J: ['I'], K: ['J'], // a cycle
  });
  assert.deepEqual(findChains(list), [['a', 'b', 'c', 'd'], ['e', 'f', 'x9'], ['i', 'j', 'k']]);
  assert.deepEqual(findChains([]), []);
  assert.deepEqual(findChains(null), []);
});

test('compareTaskKeys reads digit runs as numbers', () => {
  const keys = ['tpt10', 'tpt9', 'c2', 'tpt100', 'tpt09', 'c10'];
  assert.deepEqual([...keys].sort(compareTaskKeys), ['c2', 'c10', 'tpt09', 'tpt9', 'tpt10', 'tpt100']);
  assert.equal(compareTaskKeys('tpt9', 'tpt9'), 0);
});

// ── Assignment ──────────────────────────────────────────────────────────────────────────────

test('new chains take the least-used color, the earlier entry on a tie, and reuse the palette', () => {
  const storage = memoryStorage();
  const spec = {};
  for (let i = 1; i <= 10; i++) spec[`k${i}b`] = [`k${i}a`];
  const colors = assignChainColors(tasks(spec), { storage, storageKey: KEY });
  const firsts = Array.from({ length: 10 }, (_, i) => colors.get(`k${i + 1}a`));
  // Chains are colored in the order of their smallest key: k1 … k10.
  assert.deepEqual(firsts, [...P, P[0], P[1]]);
  for (let i = 1; i <= 10; i++) assert.equal(colors.get(`k${i}b`), colors.get(`k${i}a`));
  const state = stored(storage);
  assert.equal(state.next, 11);
  assert.deepEqual(state.chains.map(record => record.color), [0, 1, 2, 3, 4, 5, 6, 7, 0, 1]);
});

test('least-used counts the chains the graph holds now', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors(tasks({ B: ['A'], D: ['C'], F: ['E'] }), options); // P0, P1, P2
  // C and D are gone; the next chain takes the color nothing holds now.
  const colors = assignChainColors(tasks({ B: ['A'], F: ['E'], H: ['G'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'E', 'G']), [P[0], P[2], P[1]]);
});

test('a task new to a chain takes its color', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors(tasks({ B: ['A'], D: ['C'] }), options);
  const colors = assignChainColors(tasks({ B: ['A'], D: ['C'], E: ['B'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'B', 'E', 'C', 'D']), [P[0], P[0], P[0], P[1], P[1]]);
  assert.equal(stored(storage).next, 3, 'no new color was numbered');
});

test('joined chains keep the color assigned earliest', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors(tasks({ B: ['A'], D: ['C'] }), options); // A–B P0 (first), C–D P1
  // A–B leaves the project; the new E–F takes the free P0 after C–D took P1.
  assignChainColors(tasks({ D: ['C'], F: ['E'] }), options);
  // C–D joins E–F: C–D was colored earlier, so its P1 wins over E–F's lower entry.
  const colors = assignChainColors(tasks({ D: ['C'], E: ['D'], F: ['E'] }), options);
  assert.deepEqual(colorsOf(colors, ['C', 'D', 'E', 'F']), [P[1], P[1], P[1], P[1]]);
  const state = stored(storage);
  assert.deepEqual(state.chains.map(record => [record.seq, record.color, record.tasks]),
    [[1, 0, ['a', 'b']], [2, 1, ['c', 'd', 'e', 'f']]]);
});

test('a join through several chains at once keeps the earliest of them', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors(tasks({ B: ['A'], D: ['C'], F: ['E'] }), options);
  const colors = assignChainColors(tasks({ B: ['A'], D: ['C'], F: ['E'], X: ['F', 'D', 'B'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'B', 'C', 'D', 'E', 'F', 'X']), Array(7).fill(P[0]));
  assert.deepEqual(stored(storage).chains.map(record => record.seq), [1]);
});

test('the parts of a split chain keep their color, a task left alone keeps it for later', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors(tasks({ A: [], B: ['A'], C: ['B'], D: ['C'] }), options);
  // C stops depending on B: A–B and C–D are two chains, both still P0.
  let colors = assignChainColors(tasks({ A: [], B: ['A'], C: [], D: ['C'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'B', 'C', 'D']), [P[0], P[0], P[0], P[0]]);
  // A new chain counts P0 twice.
  colors = assignChainColors(tasks({ A: [], B: ['A'], C: [], D: ['C'], Y: ['X'] }), options);
  assert.equal(colors.get('x'), P[1]);
  // B stops depending on A: A and B are no chain and have no chain color …
  colors = assignChainColors(tasks({ A: [], B: [], C: [], D: ['C'], Y: ['X'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'B']), [null, null]);
  // … until A joins one again.
  colors = assignChainColors(tasks({ A: [], B: [], C: [], D: ['C'], Y: ['X'], Z: ['A'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'Z']), [P[0], P[0]]);
});

test('cycles are one chain, and a task linked only to itself is none', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  const list = tasks({ A: ['C'], B: ['A'], C: ['B'], S: ['S'], T: ['T', 'A'] });
  const first = assignChainColors(list, options);
  assert.deepEqual(colorsOf(first, ['A', 'B', 'C', 'T', 'S']), [P[0], P[0], P[0], P[0], null]);
  const again = assignChainColors(list, options);
  assert.deepEqual([...again], [...first]);
  assert.equal(storage.writes, 1);
});

test('reloads, filters and sorting change no color', async () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  const project = tasks({
    TPT1: [], TPT2: ['TPT1'], TPT3: ['TPT2'], // one chain
    TPT10: ['TPT40'], TPT11: ['TPT40'], // linked through TPT40, a closed task the board never shows
    TPT20: [], TPT21: ['TPT20'],
    TPT30: [], // no chain
  });
  const colors = assignChainColors(project, options);
  const text = storage.getItem(KEY);

  // Sorting: the same tasks in any order, colored for the first time or again.
  const reversed = assignChainColors([...project].reverse(), options);
  assert.deepEqual(new Map([...reversed].sort()), new Map([...colors].sort()));
  assert.equal(storage.getItem(KEY), text);
  assert.equal(storage.writes, 1, 'nothing new to save');
  const elsewhere = memoryStorage();
  const shuffled = [project[5], project[2], project[7], project[0], project[6], project[3], project[1], project[4]];
  assert.equal(shuffled.length, project.length);
  assignChainColors(shuffled, { storage: elsewhere, storageKey: KEY });
  assert.equal(elsewhere.getItem(KEY), text, 'the first assignment does not depend on the order either');

  // Reload: a new window reads the same storage with a fresh module.
  const reloaded = await import(new URL('./chain-colors.js?reload', import.meta.url).href);
  assert.notEqual(reloaded.assignChainColors, assignChainColors);
  assert.deepEqual(reloaded.assignChainColors([...project].reverse(), options), colors);

  // Filters: the board shows part of the project, with or without the project list loaded.
  const board = project.filter(task => ['TPT2', 'TPT3', 'TPT11', 'TPT21'].includes(task.id));
  const filtered = assignProjectChainColors(project, board, options);
  assert.deepEqual(filtered, colors);
  const boardOnly = assignProjectChainColors(null, board, options);
  for (const id of ['TPT2', 'TPT3', 'TPT11', 'TPT21']) assert.equal(boardOnly.get(id.toLowerCase()), colors.get(id.toLowerCase()), id);
  assert.equal(storage.getItem(KEY), text);
});

test('the board colors a new chain only once the project task list has loaded', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  // The board shows A and C, each depending on a task of another assignee; the project list
  // shows that those two depend on each other, so A and C are one chain.
  const board = tasks({ A: ['B'], C: ['D'] });
  const project = [...tasks({ B: ['D'] }), ...board];
  const before = assignProjectChainColors(null, board, options);
  assert.equal(before.size, 0, 'a chain seen only in part stays uncolored');
  assert.equal(chainColorOf('A', { storageKey: KEY }), null);
  assert.equal(storage.getItem(KEY), null, 'nothing is saved from a part');
  const after = assignProjectChainColors(project, board, options);
  assert.deepEqual(colorsOf(after, ['A', 'B', 'C', 'D']), Array(4).fill(P[0]));
  // A new member seen only on the board still takes its chain's color.
  const later = assignProjectChainColors(null, [...board, ...tasks({ E: ['A'] })], options);
  assert.equal(later.get('e'), P[0]);
  // A link either list holds counts: the board's newer row of X …
  const joined = assignProjectChainColors(
    [...project, ...tasks({ X: [], Y: ['X'] })],
    [...board, ...tasks({ X: ['A'] })],
    options,
  );
  assert.deepEqual(colorsOf(joined, ['X', 'Y']), [P[0], P[0]]);
  // … and the project list's row of Q, which the board shows without it.
  const kept = assignProjectChainColors(
    [...project, ...tasks({ P1: [], Q: ['P1'] })],
    [...board, ...tasks({ Q: [] })],
    options,
  );
  assert.deepEqual(colorsOf(kept, ['P1', 'Q', 'A']), [P[1], P[1], P[0]]);
});

test('reservation rows are no task', () => {
  const colors = assignProjectChainColors(
    [{ id: 'A', dependencies: [] }, { id: 'R', dependencies: ['A'], isReservation: true }],
    [], { storage: null, storageKey: KEY });
  assert.equal(colors.size, 0);
});

// ── Storage ─────────────────────────────────────────────────────────────────────────────────

test('blocked storage never throws and keeps the colors for this window', () => {
  const blocked = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('SecurityError'); },
  };
  const options = { storage: blocked, storageKey: KEY };
  const first = assignChainColors(tasks({ D: ['C'] }), options);
  assert.equal(first.get('c'), P[0]);
  // C–D was colored first: it keeps P0 although A–B now comes first in key order.
  const second = assignChainColors(tasks({ B: ['A'], D: ['C'] }), options);
  assert.deepEqual(colorsOf(second, ['A', 'C']), [P[1], P[0]]);
  assert.equal(chainColorOf('a', { storageKey: KEY }), P[1]);

  // No storage at all, the same.
  const none = assignChainColors(tasks({ Y: ['X'] }), { storage: null, storageKey: 'other' });
  assert.equal(none.get('x'), P[0]);
});

test('a full storage keeps the colors until a write lands', () => {
  const storage = memoryStorage();
  let full = true;
  const quota = {
    getItem: key => storage.getItem(key),
    setItem: (key, value) => {
      if (full) throw new Error('QuotaExceededError');
      storage.setItem(key, value);
    },
  };
  const options = { storage: quota, storageKey: KEY };
  assignChainColors(tasks({ B: ['A'] }), options);
  assert.equal(storage.getItem(KEY), null);
  full = false;
  const colors = assignChainColors(tasks({ B: ['A'], D: ['C'] }), options);
  assert.deepEqual(colorsOf(colors, ['A', 'C']), [P[0], P[1]]);
  assert.deepEqual(stored(storage).chains.map(record => record.tasks), [['a', 'b'], ['c', 'd']]);
});

test('without a usable localStorage or location the defaults still work', () => {
  const saved = new Map(['localStorage', 'location'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true, get() { throw new Error('SecurityError'); },
    });
    delete globalThis.location;
    const colors = assignChainColors(tasks({ B: ['A'] }));
    assert.equal(colors.get('a'), P[0]);
    assert.equal(chainColorOf('B'), P[0]);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test('each project window keeps its own colors', () => {
  assert.equal(chainColorStorageKey('?projectPath=%2Fwork%2Fa'), `${CHAIN_COLOR_STORAGE_KEY}:/work/a`);
  assert.equal(chainColorStorageKey(''), CHAIN_COLOR_STORAGE_KEY);
  const storage = memoryStorage();
  const a = chainColorStorageKey('?projectPath=/a');
  const b = chainColorStorageKey('?projectPath=/b');
  assignChainColors(tasks({ B: ['A'], D: ['C'] }), { storage, storageKey: a });
  const colors = assignChainColors(tasks({ D: ['C'] }), { storage, storageKey: b });
  assert.equal(colors.get('c'), P[0], 'project b numbers its own chains');
  assert.equal(stored(storage, a).chains.length, 2);
  assert.equal(stored(storage, b).chains.length, 1);
  assert.equal(chainColorOf('c', { storageKey: b }), P[0]);
  assert.equal(chainColorOf('c', { storageKey: a }), null, 'the last assignment was for project b');
});

test('damaged entries lose only themselves', () => {
  for (const text of ['not json', '[]', '{"v":2,"chains":[]}', 'null']) {
    _resetChainColorsForTest();
    const storage = memoryStorage({ [KEY]: text });
    const colors = assignChainColors(tasks({ B: ['A'] }), { storage, storageKey: KEY });
    assert.equal(colors.get('a'), P[0], text);
    assert.equal(stored(storage).next, 2, text);
  }
  const state = normalizeChainState({
    v: 1,
    next: 2,
    chains: [
      { seq: 5, color: 3, tasks: ['B', 'c', 7, ''] }, // keys lowercased, non-keys dropped
      { seq: 2, color: 1, tasks: ['b', 'd'] }, // earlier: keeps b
      { seq: 2, color: 4, tasks: ['e'] }, // a second seq 2
      { seq: 6, color: 99, tasks: ['f'] }, // no such palette entry
      { seq: 0, color: 0, tasks: ['g'] },
      { seq: 7, color: 2, tasks: 'h' },
      { seq: 8, color: 2, tasks: [] },
      null,
    ],
  });
  assert.deepEqual(state.chains.map(record => [record.seq, record.color, [...record.tasks]]),
    [[2, 1, ['b', 'd']], [5, 3, ['c']]]);
  assert.equal(state.next, 6, 'never numbers a color that exists');
});

test('saves only when something changed', () => {
  const storage = memoryStorage();
  const options = { storage, storageKey: KEY };
  assignChainColors([], options);
  assert.equal(storage.writes, 0, 'no chain, nothing to save');
  const list = tasks({ B: ['A'] });
  for (let i = 0; i < 3; i++) assignChainColors(list, options);
  assert.equal(storage.writes, 1);
  assignChainColors(tasks({ B: ['A'], C: ['B'] }), options);
  assert.equal(storage.writes, 2);
});

test('past the stored limit, the oldest colors no chain holds give way', () => {
  const block = (prefix) => Array.from({ length: 8000 }, (_, i) => `${prefix}${i}`);
  const storage = memoryStorage({
    [KEY]: JSON.stringify({
      v: 1,
      next: 4,
      chains: [
        { seq: 1, color: 1, tasks: block('held') },
        { seq: 2, color: 0, tasks: block('old') },
        { seq: 3, color: 2, tasks: block('mid') },
      ],
    }),
  });
  // The graph holds a chain of the oldest record, seq 1: seq 2 is the one to go.
  const colors = assignChainColors(tasks({ held1: ['held0'], B: ['A'] }), { storage, storageKey: KEY });
  assert.deepEqual(colorsOf(colors, ['held0', 'A']), [P[1], P[0]]);
  const state = stored(storage);
  assert.deepEqual(state.chains.map(record => record.seq), [1, 3, 4]);
  assert.ok(state.chains.reduce((sum, record) => sum + record.tasks.length, 0) <= MAX_STORED_CHAIN_TASKS);
});

test('chainColorOf and chainMembersOf answer from the last assignment', () => {
  assert.equal(chainColorOf('A', { storageKey: KEY }), null, 'nothing assigned yet');
  assert.deepEqual(chainMembersOf('A', { storageKey: KEY }), []);
  assignChainColors(tasks({ A: ['X1'], B: ['X1'], C: [] }), { storage: null, storageKey: KEY });
  assert.equal(chainColorOf('a', { storageKey: KEY }), P[0]);
  assert.equal(chainColorOf('X1', { storageKey: KEY }), P[0]);
  assert.equal(chainColorOf('C', { storageKey: KEY }), null, 'no chain');
  assert.deepEqual(chainMembersOf('B', { storageKey: KEY }).sort(), ['a', 'b', 'x1']);
  assert.deepEqual(chainMembersOf('C', { storageKey: KEY }), []);
  assert.equal(chainColorOf(null, { storageKey: KEY }), null);
});
