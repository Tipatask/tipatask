import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9660) Every dependency ring takes the saved color of the card's chain (chain-colors.js).
// (TPT9694) A hover and a pinned click ring only the card, the tasks it directly depends on and the
// tasks that directly depend on it — one step each way (directDependencyCardIds()); Highlight
// Related and Highlight Chain still ring the whole chain, upstream and downstream. Real
// task-card.js, task-board.js and chain-colors.js bundled under happy-dom
// (chain-colors-board.test.js's harness).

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
  api.state.selectedCardId = null;
  api.state.chainHighlightedTaskId = null;
  api.state.collapsedTiers.clear();
  api.state.expandedTiers.clear();
  delete document.elementFromPoint; // back to happy-dom's own (always null)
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
// Sprints as renderBoardContent() writes them: one .tier per number, the `folded` ones collapsed.
function renderSprints(sprints, folded) {
  api.state._lastVisibleTasks = Object.values(sprints).flat();
  app.innerHTML = '<div class="timeline">' + Object.entries(sprints).map(([number, rows]) =>
    `<div class="tier${folded.includes(Number(number)) ? ' collapsed' : ''}" data-priority="${number}">`
    + `<div class="tier-label" data-priority="${number}">Sprint ${number}</div>`
    + `<div class="tier-cards">${rows.map(row => api.cards.renderCard(row)).join('')}</div></div>`).join('') + '</div>';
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
const folded = number => app.querySelector(`.tier[data-priority="${number}"]`).classList.contains('collapsed');

// The pointer rests on card `id`: a tracked mousemove records its position, and the hit test
// answers with that card's description (expansion-restore.test.js's pointAt()).
function pointAt(id) {
  document.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 40, clientY: 40 }));
  document.elementFromPoint = () => app.querySelector(`.card[data-id="${id}"] > .card-desc`);
}

// A → B → C → D one chain (each depends on the one before it); R1 and R2 both depend on R; G depends
// on X, a teammate's task the board never shows, and X on E, which links G to E; F has no dependency.
const project = () => [
  task('A'), task('B', { dependencies: ['A'] }), task('C', { dependencies: ['B'] }), task('D', { dependencies: ['C'] }),
  task('R'), task('R1', { dependencies: ['R'] }), task('R2', { dependencies: ['R'] }),
  task('G', { dependencies: ['X'] }), task('E'), task('X', { assignee: 2, dependencies: ['E'] }),
  task('F'),
];
const mine = () => project().filter(row => row.assignee === 1);
async function loaded() {
  listAllImpl = async () => project();
  render(mine());
  await settle();
}

test('hovering a card of A → B → C → D rings it and the cards one step each way, and leaving clears them', async () => {
  await loaded();
  const color = colorOf('A');
  assert.ok(color, 'the chain has a saved color');
  const oneStep = { A: ['A', 'B'], B: ['A', 'B', 'C'], C: ['B', 'C', 'D'], D: ['C', 'D'] };
  for (const [id, expected] of Object.entries(oneStep)) {
    hover(id);
    assert.deepEqual(ringed(), expected, `hovering ${id} rings the tasks it depends on and those depending on it`);
    assert.deepEqual(expected.map(ringColor), expected.map(() => color), 'every ring in the color of the whole chain');
    leave(id);
    assert.deepEqual(ringed(), [], `leaving ${id} clears the rings`);
  }
  assert.deepEqual([...api.cards.directDependencyCardIds('B')].sort(), ['A', 'B', 'C']);
  assert.deepEqual([...api.cards.chainCardIds('B')].sort(), ['A', 'B', 'C', 'D'], 'the whole chain is still what the Highlight actions read');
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

test('siblings sharing a dependency are not ringed together; the dependency rings both', async () => {
  await loaded();
  const color = colorOf('R');
  assert.ok(color);
  assert.deepEqual(colorsOf(['R1', 'R2']), [color, color], 'the chain colors still hold the three as one chain');
  hover('R1');
  assert.deepEqual(ringed(), ['R', 'R1'], 'R2 depends on R too, not on R1');
  assert.deepEqual(['R', 'R1'].map(ringColor), [color, color]);
  leave('R1');
  hover('R2');
  assert.deepEqual(ringed(), ['R', 'R2'], 'R1 stays out the same way');
  leave('R2');
  hover('R');
  assert.deepEqual(ringed(), ['R', 'R1', 'R2'], 'both of them depend on R');
  leave('R');
});

test('a link through a task the board does not show rings neither end', async () => {
  await loaded();
  assert.equal(card('X') === null, true, 'X has no card on this board');
  const color = colorOf('E');
  assert.ok(color);
  assert.equal(colorOf('G'), color, 'the chain colors still link G and E through X');
  assert.notEqual(color, colorOf('A'), 'another chain, another color');
  hover('E');
  assert.deepEqual(ringed(), ['E'], 'G depends on X, not on E');
  assert.equal(ringColor('E'), color);
  leave('E');
  hover('G');
  assert.deepEqual(ringed(), ['G'], 'its dependency X has no card to ring');
  assert.equal(ringColor('G'), color);
  leave('G');
});

test('dependency keys match card ids case-insensitively, up and down', async () => {
  const rows = [task('ab-1', { dependencies: ['AB-2'] }), task('AB-2'), task('ab-3', { dependencies: ['Ab-1'] })];
  listAllImpl = async () => rows;
  render(rows);
  await settle();
  hover('ab-1');
  assert.deepEqual(ringed(), ['AB-2', 'ab-1', 'ab-3'], 'a key stored in another case still finds its card');
  leave('ab-1');
  hover('AB-2');
  assert.deepEqual(ringed(), ['AB-2', 'ab-1'], 'the card naming it as AB-2 is a dependent');
  leave('AB-2');
  hover('ab-3');
  assert.deepEqual(ringed(), ['ab-1', 'ab-3'], 'Ab-1 reaches the card ab-1');
  leave('ab-3');
});

test('a card whose data-deps cannot be read rings its dependents and nothing else', async () => {
  await loaded();
  for (const damaged of ['{not json', '{"A":1}', '"A"']) {
    card('B').dataset.deps = damaged;
    hover('B');
    assert.deepEqual(ringed(), ['B', 'C'], `its own dependencies cannot be read (${damaged}), the card naming it still can`);
    leave('B');
  }
});

test('a new chain rings from the rendered links before the project task list has loaded', () => {
  listAllImpl = () => new Promise(() => {});
  api.state.chainHighlightColorIndex = 0;
  render(mine());
  assert.equal(colorOf('A'), null, 'not colored yet');
  hover('C');
  assert.deepEqual(ringed(), ['B', 'C', 'D']);
  assert.deepEqual(['B', 'C', 'D'].map(ringColor), Array(3).fill(api.CHAIN_COLORS[0]));
  leave('C');
});

test('a pinned click rings the card and the cards one step from it, and a re-render restores the rings', async () => {
  await loaded();
  const color = colorOf('B');
  card('B').querySelector('.card-title').click();
  assert.equal(api.state.selectedCardId, 'B');
  assert.deepEqual(ringed(), ['A', 'B', 'C'], 'D depends on C: two steps from B');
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

  // Another card takes the focus: its neighbors ring, B's no longer do.
  card('C').querySelector('.card-title').click();
  assert.equal(api.state.selectedCardId, 'C');
  assert.deepEqual(ringed(), ['B', 'C', 'D']);
  document.querySelector('.card-overlay-backdrop').click();
  assert.deepEqual(ringed(), []);
});

test('a hovered card kept open by a re-render rings the cards one step from it again', async () => {
  await loaded();
  api.cards.expandCard(card('B'), 'hover');
  const snapshot = api.cards.takeExpandedCard(app);
  assert.equal(snapshot.mode, 'hover');
  render(mine());
  pointAt('B');
  assert.equal(api.cards.restoreExpandedCard(app, snapshot), true, 'the pointer is still over it');
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.deepEqual(['A', 'B', 'C'].map(ringColor), Array(3).fill(colorOf('B')));
});

test('a pinned click unfolds the sprints of the cards it rings, not those of cards farther along the chain', async () => {
  const rows = project();
  const row = id => rows.find(r => r.id === id);
  listAllImpl = async () => rows;
  renderSprints({ 1: [row('B'), row('C')], 2: [row('A')], 3: [row('D')] }, [2, 3]);
  await settle();
  card('B').querySelector('.card-title').click();
  assert.deepEqual(ringed(), ['A', 'B', 'C']);
  assert.equal(folded(2), false, 'A, a dependency of B, is shown');
  assert.equal(api.state.expandedTiers.has(2), true);
  assert.equal(folded(3), true, 'D is two steps from B: its sprint stays folded');
  document.querySelector('.card-overlay-backdrop').click();
});

test('Highlight Related and Highlight Chain still ring the whole chain in the hover color, also after a re-render', async () => {
  await loaded();
  const color = colorOf('A');
  hover('A');
  const hoverColor = ringColor('A');
  leave('A');
  api.state.chainHighlightColorIndex = 5;
  api.cards.applyRelatedHighlight('C');
  assert.deepEqual(ringed(), ['A', 'B', 'C', 'D'], 'A is two steps from C: the Highlight actions are not limited to one');
  assert.deepEqual(['A', 'B', 'C', 'D'].map(ringColor), Array(4).fill(hoverColor));
  assert.equal(hoverColor, color);
  assert.equal(card('F').classList.contains('chain-blur'), true);
  assert.equal(api.state.chainHighlightColorIndex, 6, 'each apply moves the cycle one step');

  // template.html's restore after a render: one step back, then the same apply.
  render(mine());
  api.state.chainHighlightColorIndex--;
  api.cards.applyRelatedHighlight('C');
  assert.deepEqual(ringed(), ['A', 'B', 'C', 'D']);
  assert.equal(ringColor('B'), color);
  assert.equal(api.state.chainHighlightColorIndex, 6, 'the cycle stays where it was');

  api.cards.clearChainHighlights();
  api.cards.applyChainHighlight('A');
  assert.deepEqual(ringed(), ['A', 'B', 'C', 'D']);
  assert.equal(ringColor('A'), color);
  api.cards.clearChainHighlights();
  assert.deepEqual(ringed(), []);
});

test('completed cards one step away are ringed too', async () => {
  const rows = () => project().map(row => (row.id === 'B' ? { ...row, status: 'completed' } : row));
  listAllImpl = async () => rows();
  render(rows().filter(row => row.assignee === 1));
  await settle();
  const color = colorOf('A');
  hover('A');
  assert.deepEqual(ringed(), ['A', 'B']);
  assert.equal(ringColor('B'), color, 'the closed card rings in the chain color');
  leave('A');
  hover('C');
  assert.deepEqual(ringed(), ['B', 'C', 'D']);
  assert.equal(ringColor('B'), color);
  leave('C');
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
