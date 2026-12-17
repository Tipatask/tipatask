import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9660) A hover, a pinned click and Highlight Related ring the whole dependency chain —
// upstream and downstream — in the chain's saved color (chain-colors.js): real task-card.js,
// task-board.js and chain-colors.js bundled under happy-dom (chain-colors-board.test.js's harness).

let window, scratch, api, app;
const globals = new Map();
let listAllCalls = 0;
let listAllImpl = async () => [];

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

before(async () => {
  window = new Window({ url: 'http://localhost:4455/' });
  scratch = mkdtempSync(join(tmpdir(), 'tt-chain-highlight-'));
  for (const key of ['document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'KeyboardEvent',
    'MouseEvent', 'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) {
    install(key, window[key]);
  }
  install('window', window); install('self', window);
  // The page's timers as the globals, so happyDOM.abort() also clears the intervals
  // setupCardInteractions() starts (task-merge.js, task-finish.js).
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} addEventListener() {} });
  install('fetch', async url => ({
    ok: true, status: 200,
    json: async () => (String(url).startsWith('/api/config') ? { AVAILABLE_AGENTS: ['claude'] }
      : String(url).startsWith('/api/sessions') ? { sessions: [] } : {}),
  }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export { default as state } from './src/client/state.js';
      export * as cards from './src/client/task-card.js';
      export * as board from './src/client/task-board.js';
      export * as chains from './src/client/chain-colors.js';
      export { CHAIN_COLORS } from './src/client/constants.js';
      export { api } from './src/client/api-client.js';`, resolveDir: root },
    bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
    plugins: [{ name: 'terminal-double', setup(b) {
      b.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'terminal-double' }));
      b.onLoad({ filter: /.*/, namespace: 'terminal-double' }, () => ({ contents: `
        export class FitAddon { fit() {} }
        export class Terminal { loadAddon() {} onData() {} open() {} write() {} dispose() {} }` }));
    } }],
  });
  const bundle = join(scratch, 'client.mjs');
  writeFileSync(bundle, result.outputFiles[0].contents);
  api = await import(pathToFileURL(bundle).href);
  api.api.tasks.listAll = async () => { listAllCalls++; return listAllImpl(); };
});

after(async () => {
  await window.happyDOM.abort();
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  api.cards.collapseCard();
  api.board.resetProjectTaskList();
  api.chains._resetChainColorsForTest();
  window.localStorage.clear();
  api.state.taskStatusById = new Map();
  api.state.currentUserId = 1;
  api.state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }];
  listAllCalls = 0;
  listAllImpl = async () => [];
  document.body.innerHTML = '<div class="container" id="app"></div><div id="task-edit-modal" hidden></div>';
  app = document.getElementById('app');
});

function task(id, overrides = {}) {
  return { id, title: `Task ${id}`, description: 'Body', status: 'pending', category: 'CODING', agentAssignee: 'claude',
    assignee: 1, dependencies: [], tags: [], priority: 1, order: 0, ...overrides };
}
// One render as template.html does it: the fetched rows first, then the cards.
function render(rows) {
  api.state._lastVisibleTasks = rows;
  app.innerHTML = api.board.renderFlatBoardContent(rows, api.board.sortTier, api.cards.renderCard);
  api.cards.setupCardInteractions(app);
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const colorOf = id => api.chains.chainColorOf(id);
const colorsOf = ids => ids.map(colorOf);

const card = id => app.querySelector(`.card[data-id="${id}"]`);
const ringed = () => [...app.querySelectorAll('.card.chain-hl')].map(el => el.dataset.id).sort();
const ringColor = id => card(id).style.getPropertyValue('--chain-hl-color');
const hover = id => card(id).dispatchEvent(new window.MouseEvent('mouseenter'));
const leave = id => card(id).dispatchEvent(new window.MouseEvent('mouseleave'));

// A → B → C one chain (C depends on B, B on A); D depends on X, a teammate's task the board never
// shows, which links D to E; F has no dependency.
const project = () => [
  task('A'), task('B', { dependencies: ['A'] }), task('C', { dependencies: ['B'] }),
  task('D', { dependencies: ['X'] }), task('E'), task('X', { assignee: 2, dependencies: ['E'] }),
  task('F'),
];
const mine = () => project().filter(row => row.assignee === 1);
async function loaded() {
  listAllImpl = async () => project();
  render(mine());
  await settle();
}

test('hovering any card of A → B → C rings all three in the chain color, and leaving clears them', async () => {
  await loaded();
  const color = api.chains.chainColorOf('A');
  assert.ok(color, 'the chain has a saved color');
  for (const id of ['A', 'B', 'C']) {
    hover(id);
    assert.deepEqual(ringed(), ['A', 'B', 'C'], `hovering ${id} rings the whole chain`);
    assert.deepEqual(['A', 'B', 'C'].map(ringColor), [color, color, color]);
    leave(id);
    assert.deepEqual(ringed(), [], `leaving ${id} clears the rings`);
  }
  // D and E are one chain through X, which has no card: only the cards found are ringed.
  hover('E');
  assert.deepEqual(ringed(), ['D', 'E']);
  assert.equal(ringColor('D'), api.chains.chainColorOf('D'));
  assert.notEqual(ringColor('D'), color, 'another chain, another color');
  leave('E');
});

test('a card without dependencies rings alone in the highlight cycle color', async () => {
  await loaded();
  api.state.chainHighlightColorIndex = 3;
  hover('F');
  assert.deepEqual(ringed(), ['F']);
  assert.equal(ringColor('F'), api.CHAIN_COLORS[3]);
  assert.equal(api.state.chainHighlightColorIndex, 3, 'a hover does not move the cycle');
  leave('F');
  assert.deepEqual(ringed(), []);
});

test('a new chain rings from the rendered links before the project task list has loaded', () => {
  listAllImpl = () => new Promise(() => {});
  api.state.chainHighlightColorIndex = 0;
  render(mine());
  assert.equal(api.chains.chainColorOf('A'), null, 'not colored yet');
  hover('C');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.deepEqual(['A', 'B', 'C'].map(ringColor), Array(3).fill(api.CHAIN_COLORS[0]));
  leave('C');
});

test('a pinned click rings the chain, and a re-render restores the rings', async () => {
  await loaded();
  const color = api.chains.chainColorOf('B');
  card('B').querySelector('.card-title').click();
  assert.equal(api.state.selectedCardId, 'B');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.equal(ringColor('C'), color);
  // A hover elsewhere while pinned leaves the pinned rings alone.
  hover('F');
  leave('F');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);

  const snapshot = api.cards.takeExpandedCard(app);
  render(mine());
  assert.deepEqual(ringed(), [], 'the render rebuilt the cards');
  api.cards.restoreExpandedCard(app, snapshot);
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.deepEqual(['A', 'B', 'C'].map(ringColor), Array(3).fill(color));
  document.querySelector('.card-overlay-backdrop').click();
  assert.deepEqual(ringed(), []);
});

test('Highlight Related and Highlight Chain ring the chain in the hover color, also after a re-render', async () => {
  await loaded();
  const color = api.chains.chainColorOf('A');
  hover('A');
  const hoverColor = ringColor('A');
  leave('A');
  api.state.chainHighlightColorIndex = 5;
  api.cards.applyRelatedHighlight('C');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.deepEqual(['A', 'B', 'C'].map(ringColor), Array(3).fill(hoverColor));
  assert.equal(hoverColor, color);
  assert.equal(card('F').classList.contains('chain-blur'), true);
  assert.equal(api.state.chainHighlightColorIndex, 6, 'each apply moves the cycle one step');

  // template.html's restore after a render: one step back, then the same apply.
  render(mine());
  api.state.chainHighlightColorIndex--;
  api.cards.applyRelatedHighlight('C');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.equal(ringColor('B'), color);
  assert.equal(api.state.chainHighlightColorIndex, 6, 'the cycle stays where it was');

  api.cards.clearChainHighlights();
  api.cards.applyChainHighlight('A');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.equal(ringColor('A'), color);
  api.cards.clearChainHighlights();
  assert.deepEqual(ringed(), []);
});

test('completed cards of the chain are ringed too', async () => {
  const rows = () => project().map(row => (row.id === 'B' ? { ...row, status: 'completed' } : row));
  listAllImpl = async () => rows();
  render(rows().filter(row => row.assignee === 1));
  await settle();
  const color = api.chains.chainColorOf('A');
  hover('A');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.equal(ringColor('B'), color, 'the closed card rings in the chain color');
  leave('A');
});

test('on the subtask board the chain rings in its color and the parent pane in the cycle color', async () => {
  const kids = () => [
    task('S1', { dbId: 11, parentDbId: 10 }),
    task('S2', { dbId: 12, parentDbId: 10, dependencies: ['S1'] }),
    // S3 is S2's own subtask: family to Highlight Related, no dependency link.
    task('S3', { dbId: 13, parentDbId: 12 }),
  ];
  listAllImpl = async () => [task('P', { dbId: 10, isObjective: true }), ...kids()];
  render(kids());
  await settle();
  const pane = document.createElement('div');
  pane.className = 'parent-task-pane';
  pane.dataset.dbId = '10';
  document.body.prepend(pane);
  const color = api.chains.chainColorOf('S1');
  assert.ok(color);

  hover('S2');
  assert.deepEqual(ringed(), ['S1', 'S2'], 'the subtask outside the chain stays unringed on hover');
  leave('S2');

  api.state.chainHighlightColorIndex = 2;
  api.cards.applyRelatedHighlight('S2');
  assert.deepEqual(ringed(), ['S1', 'S2', 'S3'], 'Highlight Related adds the family');
  assert.equal(ringColor('S1'), color);
  assert.equal(ringColor('S2'), color);
  assert.equal(ringColor('S3'), api.CHAIN_COLORS[2], 'family outside the chain keeps the cycle color');
  assert.equal(pane.classList.contains('chain-hl'), true);
  assert.equal(pane.style.getPropertyValue('--chain-hl-color'), api.CHAIN_COLORS[2]);
  api.cards.clearChainHighlights();
  assert.equal(pane.classList.contains('chain-hl'), false);
  pane.remove();
});
