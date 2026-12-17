import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9659) The board keeps dependency chain colors from the whole project: real task-card.js,
// task-board.js and chain-colors.js bundled under happy-dom (dependency-key-strike.test.js's
// harness). A render colors chains once the project task list has loaded; filters, sorting and
// a new window keep every color; a dependency patch joins chains without a render.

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
  scratch = mkdtempSync(join(tmpdir(), 'tt-chain-colors-'));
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

// The project: A depends on B; C and D are linked through X and Y, a teammate's tasks the
// board never shows; E has no dependency.
const project = () => [
  task('A', { dependencies: ['B'] }), task('B'),
  task('C', { dependencies: ['X'] }), task('D', { dependencies: ['Y'] }),
  task('X', { assignee: 2, dependencies: ['Y'] }), task('Y', { assignee: 2 }),
  task('E'),
];
const mine = () => project().filter(row => row.assignee === 1);

test('a render colors the chains once the project task list lands, and filters, sorting and a new window keep them', async () => {
  const P = api.CHAIN_COLORS;
  listAllImpl = async () => project();
  render(mine());
  assert.deepEqual(colorsOf(['A', 'C', 'D']), [null, null, null], 'the board alone shows C and D apart: no new color yet');
  assert.equal(listAllCalls, 1, 'a board with dependencies loads the project task list');
  await settle();
  assert.deepEqual(colorsOf(['A', 'B', 'C', 'D', 'X', 'Y', 'E']), [P[0], P[0], P[1], P[1], P[1], P[1], null]);
  const saved = window.localStorage.getItem(api.chains.CHAIN_COLOR_STORAGE_KEY);
  assert.ok(saved, 'the colors are saved for the project');

  // A filter shows only D, then the board sorts the other way: nothing moves.
  render(mine().filter(row => row.id === 'D'));
  assert.deepEqual(colorsOf(['A', 'C', 'D']), [P[0], P[1], P[1]]);
  render(mine().reverse());
  assert.deepEqual(colorsOf(['A', 'B', 'C', 'D']), [P[0], P[0], P[1], P[1]]);
  await settle();
  assert.equal(listAllCalls, 1, 'no second fetch');
  assert.equal(window.localStorage.getItem(api.chains.CHAIN_COLOR_STORAGE_KEY), saved);

  // A new window: nothing loaded yet, the saved colors answer at once — C and D look apart on
  // this board, yet both keep their chain's color.
  api.board.resetProjectTaskList();
  api.chains._resetChainColorsForTest();
  render(mine());
  assert.deepEqual(colorsOf(['A', 'B', 'C', 'D']), [P[0], P[0], P[1], P[1]]);
  await settle();
  assert.equal(listAllCalls, 2, 'one fetch per window');
  assert.deepEqual(colorsOf(['A', 'B', 'C', 'D', 'X', 'Y']), [P[0], P[0], P[1], P[1], P[1], P[1]]);
  assert.equal(window.localStorage.getItem(api.chains.CHAIN_COLOR_STORAGE_KEY), saved);
});

test('a dependency patch joins chains before the next render, the earliest color winning', async () => {
  const P = api.CHAIN_COLORS;
  listAllImpl = async () => project();
  render(mine());
  await settle();
  // E gains a dependency on A: it takes A's color.
  api.board.patchProjectTaskList({ id: 'E', dependencies: ['A'] });
  await settle();
  assert.equal(colorOf('E'), P[0]);
  // B gains a dependency on C: the two chains join in A's earlier color.
  api.board.patchProjectTaskList({ id: 'B', dependencies: ['C'] });
  await settle();
  assert.deepEqual(colorsOf(['A', 'B', 'C', 'D', 'X', 'Y', 'E']), Array(7).fill(P[0]));
  // The link goes again: both parts keep the color.
  api.board.patchProjectTaskList({ id: 'B', dependencies: [] });
  render(mine().map(row => (row.id === 'E' ? { ...row, dependencies: ['A'] } : row)));
  assert.deepEqual(colorsOf(['A', 'C', 'D']), [P[0], P[0], P[0]]);
});

test('chain colors load the project task list only for a board that shows a dependency', async () => {
  const P = api.CHAIN_COLORS;
  // Every task status known, so the dependency keys load nothing of their own (TPT9216).
  api.state.taskStatusById = new Map([['A', 'pending'], ['B', 'pending']]);
  listAllImpl = async () => [task('A', { dependencies: ['B'] }), task('B')];
  render([task('A'), task('B')]);
  await settle();
  assert.equal(listAllCalls, 0);
  assert.equal(colorOf('A'), null);
  assert.equal(window.localStorage.getItem(api.chains.CHAIN_COLOR_STORAGE_KEY), null);

  render([task('A', { dependencies: ['B'] }), task('B')]);
  assert.equal(listAllCalls, 1);
  await settle();
  assert.deepEqual(colorsOf(['A', 'B']), [P[0], P[0]]);
});
