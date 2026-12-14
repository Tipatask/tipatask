// (TPT9576) Tag names and dependency keys are free text any editor stores (the API asks a tag only
// for a real description and bounds a dependency key only by length), and the board card writes
// both as JSON into its data-tags and data-deps attributes. Each value must stay inside its
// attribute whatever it holds, and every reader of those attributes (the tag filter, dependency
// highlighting, the dependency gate on Start) must get the stored arrays back. Runs the real
// client modules (bundled with esbuild) against a happy-dom document — the harness of
// status-name-markup.test.js and expansion-restore.test.js.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
const savedGlobals = new Map();
function setGlobal(key, value) {
  if (!savedGlobals.has(key)) savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node',
]) setGlobal(key, window[key]);
for (const key of ['window', 'self']) setGlobal(key, window);
setGlobal('navigator', window.navigator);
// The page's timers as the globals, so happyDOM.abort() also clears the intervals
// setupCardInteractions() starts (task-merge.js, task-finish.js).
for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  setGlobal(key, window[key].bind(window));
}
class NoopIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
setGlobal('IntersectionObserver', NoopIntersectionObserver);
window.IntersectionObserver = NoopIntersectionObserver;
setGlobal('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
// Node's own BroadcastChannel would keep this process alive after the last test.
setGlobal('BroadcastChannel', undefined);
setGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({}) }));

// An apostrophe closed the single-quoted attribute the card used to write; a double quote closes
// a double-quoted one and is not valid inside a `[data-id="…"]` selector either. The second tag is
// the name the task's verification types; values that read like entities must stay literal, and
// keys named like Object.prototype members must not reach one.
const TAG_SINGLE = "x'><img src=x id=from-tag>";
const TAG_TYPED = "it's <b>";
const TAG_DOUBLE = 'q"><img src=q id=from-tag-dq>';
const DEP_SINGLE = "y'><img src=y id=from-dep>";
const DEP_DOUBLE = 'z"><img src=z id=from-dep-dq>';
const HOSTILE = [TAG_SINGLE, TAG_TYPED, TAG_DOUBLE, DEP_SINGLE, DEP_DOUBLE];
const TAGS = [TAG_SINGLE, TAG_TYPED, TAG_DOUBLE, 'plain & simple', '&quot;&#39;'];
const DEPS = [DEP_DOUBLE, DEP_SINGLE, 'a&amp;b', 'constructor', '__proto__', 'TPT2'];
const INJECTED_IDS = ['from-tag', 'from-tag-dq', 'from-dep', 'from-dep-dq'];

const role = (name, order, flags = {}) => ({
  name, color: 'blue', display_order: order, is_workflow_start: false, is_in_progress: false,
  is_workflow_complete: false, is_workflow_canceled: false, ...flags,
});
const STATUSES = [
  role('pending', 0, { is_workflow_start: true }),
  role('in_progress', 1, { is_in_progress: true }),
  role('completed', 2, { is_workflow_complete: true }),
  role('canceled', 3, { is_workflow_canceled: true }),
];

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9576-card-attrs-'));
let board, cards, registry, state, app;

const task = (id, overrides = {}) => ({
  id, title: `Title ${id}`, description: `Description ${id}`, status: 'pending', category: 'CODING',
  priority: 1, order: 0, tags: [], dependencies: [], assignee: null, agentAssignee: 'claude', ...overrides,
});

// Same markup shape as renderBoardContent(): one sprint holding the cards, wired as the board is.
function render(tasks) {
  app.innerHTML = '<div class="timeline"><div class="tier" data-priority="1">'
    + '<div class="tier-label" data-priority="1">Sprint 1</div>'
    + `<div class="tier-cards">${tasks.map(t => cards.renderCard(t)).join('')}</div></div></div>`;
  cards.setupCardInteractions(app);
}
const card = id => app.querySelector(`.card[data-id="${CSS.escape(id)}"]`);
const ringed = () => [...app.querySelectorAll('.card.chain-hl')].map(el => el.dataset.id);

// Nothing a value carries became markup: no element and no attribute of its own exists.
function assertNoInjectedMarkup(node, where) {
  // Booleans, not nodes: a failing assert.equal() on a happy-dom node never finishes printing it.
  assert.equal(node.querySelector('img') === null, true, `${where}: an injected <img>`);
  assert.equal(node.querySelector('b') === null, true, `${where}: an injected <b>`);
  for (const id of INJECTED_IDS) assert.equal(document.getElementById(id) === null, true, `${where}: an element #${id}`);
  // A value that closes its attribute leaves the rest as attributes: `s` after the apostrophe of
  // "it's", `src` from an <img> the parser did not open, and names holding a quote or a bracket.
  for (const el of [node, ...node.querySelectorAll('*')]) {
    for (const attr of el.getAttributeNames()) {
      assert.ok(!/["'<>]/.test(attr) && attr !== 's' && attr !== 'src',
        `${where}: <${el.tagName.toLowerCase()}> carries an injected attribute ${JSON.stringify(attr)}`);
    }
  }
}

before(async () => {
  document.body.innerHTML = '<div class="container" id="app"></div>';
  app = document.getElementById('app');
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as cards from './src/client/task-card.js';
        export * as registry from './src/client/status-registry.js';
        export { default as state } from './src/client/state.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
    plugins: [{ name: 'terminal-double', setup(b) {
      b.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'terminal-double' }));
      b.onLoad({ filter: /.*/, namespace: 'terminal-double' }, () => ({ contents: `
        export class FitAddon { fit() {} }
        export class Terminal { loadAddon() {} onData() {} open() {} write() {} dispose() {} }` }));
    } }],
  });
  const bundlePath = join(temporary, 'client.mjs');
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  ({ board, cards, registry, state } = await import(pathToFileURL(bundlePath).href));
  registry.seedStatuses(STATUSES);
});

beforeEach(() => {
  cards.collapseCard();
  cards.clearChainHighlights();
  state.selectedCardId = null;
  state.searchQuery = '';
  state.activeTagFilters.clear();
  state.taskStatusById.clear();
  document.querySelectorAll('.card-overlay-backdrop').forEach(el => el.remove());
  app.innerHTML = '';
});

after(async () => {
  cards?.collapseCard();
  registry?.resetStatuses();
  await window.happyDOM.abort();
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  rmSync(temporary, { recursive: true, force: true });
});

test('a card keeps each hostile tag name and dependency key as data and text', () => {
  for (const value of HOSTILE) {
    render([task('TPT1', { tags: [value, 'plain'], dependencies: [value, 'TPT2'] })]);
    assertNoInjectedMarkup(app, `card with ${value}`);
    const tpt1 = card('TPT1');
    assert.equal(tpt1 !== null, true, `the card renders with ${value}`);
    assert.deepEqual(JSON.parse(tpt1.dataset.tags), [value, 'plain'], `data-tags holds ${value}`);
    assert.deepEqual(JSON.parse(tpt1.dataset.deps), [value, 'TPT2'], `data-deps holds ${value}`);
  }
});

test('a card with every value at once shows each tag and key as text', () => {
  render([task('TPT1', { tags: TAGS, dependencies: DEPS }), task('TPT2')]);
  assertNoInjectedMarkup(app, 'card with every value');
  const tpt1 = card('TPT1');
  assert.deepEqual(JSON.parse(tpt1.dataset.tags), TAGS, 'data-tags holds the stored tags');
  assert.deepEqual(JSON.parse(tpt1.dataset.deps), DEPS, 'data-deps holds the stored keys');
  assert.deepEqual([...tpt1.querySelectorAll('.card-tags .tag-badge')].map(el => el.textContent), TAGS,
    'each tag shows as typed');
  const keys = [...tpt1.querySelectorAll('.card-deps-label .dependency-key')];
  assert.deepEqual(keys.map(el => el.textContent), DEPS, 'each dependency key shows as typed');
  assert.deepEqual(keys.map(el => el.dataset.dependencyKey), DEPS, 'each key element carries the stored key');
  // A task without tags still writes a readable empty list.
  render([task('TPT3', { tags: undefined })]);
  assert.deepEqual(JSON.parse(card('TPT3').dataset.tags), []);
  assert.deepEqual(JSON.parse(card('TPT3').dataset.deps), []);
});

test('the tag filter matches a hostile tag name read back from data-tags', () => {
  render([task('TPT1', { tags: TAGS }), task('TPT2', { tags: ['plain'] })]);
  state.activeTagFilters = new Set([TAG_SINGLE, TAG_TYPED]);
  board.applySearchFilter();
  assert.equal(card('TPT1').classList.contains('search-hidden'), false, 'the card holding both tags stays');
  assert.equal(card('TPT2').classList.contains('search-hidden'), true, 'the other card is filtered out');
  state.activeTagFilters = new Set();
  board.applySearchFilter();
  assert.equal(card('TPT2').classList.contains('search-hidden'), false, 'clearing the filter shows it again');
});

test('dependency highlighting follows the stored keys, past keys no card or selector can hold', () => {
  render([task('TPT1', { dependencies: DEPS }), task('TPT2'), task('TPT3')]);
  // Selecting a card rings it and its dependencies (highlightCardAndDeps()).
  card('TPT1').querySelector('.card-title').click();
  assert.equal(state.selectedCardId, 'TPT1');
  assert.deepEqual(ringed(), ['TPT1', 'TPT2']);
  document.querySelector('.card-overlay-backdrop').click();
  assert.deepEqual(ringed(), [], 'the backdrop clears the rings');

  // Highlight Related walks the chain from either end (getFullDependencyChain(), _ringCards()).
  cards.applyRelatedHighlight('TPT2');
  assert.deepEqual(ringed(), ['TPT1', 'TPT2']);
  assert.equal(card('TPT3').classList.contains('chain-blur'), true, 'the unrelated card is blurred');
  cards.clearChainHighlights();
  cards.applyChainHighlight('TPT1');
  assert.deepEqual(ringed(), ['TPT1', 'TPT2']);
});

test('the Start gate reads the stored keys back from data-deps', () => {
  state.taskStatusById.set(DEP_DOUBLE, 'completed');
  state.taskStatusById.set(DEP_SINGLE, 'pending');
  render([task('TPT1', { dependencies: [DEP_DOUBLE, DEP_SINGLE] })]);
  const start = () => card('TPT1').querySelector('.card-start-btn');
  assert.equal(card('TPT1').dataset.depsBlocked, '1', 'an open dependency blocks a fresh start');
  assert.equal(start().disabled, true);
  assert.equal(start().title, `Waiting for: ${DEP_SINGLE}`, 'the tooltip names the open key as stored');

  // The dependency closes: no card of its own is mounted, so every dependent's data-deps is re-read.
  cards.refreshCard({ id: DEP_SINGLE, status: 'completed' });
  assert.equal(card('TPT1').hasAttribute('data-deps-blocked'), false, 'the gate clears');
  assert.equal(start().disabled, false);
  assert.equal(start().classList.contains('deps-blocked'), false);
  assert.equal(start().hasAttribute('title'), false);

  // It reopens: updateClaudeButtons() names it again from data-deps.
  cards.refreshCard({ id: DEP_SINGLE, status: 'pending' });
  assert.equal(card('TPT1').dataset.depsBlocked, '1', 'the gate closes again');
  assert.equal(start().disabled, true);
  assert.equal(start().title, `Waiting for: ${DEP_SINGLE}`);
});
