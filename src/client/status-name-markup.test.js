// (TPT9552) A project's status names are free text a project admin stores (the API bounds only
// their length), and every member's Task App writes them into its markup. Each surface that paints
// a status must escape the name where it writes it, so a name that closes an attribute or opens a
// tag stays text. Runs the real client modules (bundled with esbuild) against a happy-dom document
// with a status registry whose custom names try to inject an element and an attribute.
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
// The page's timers as the globals, so happyDOM.abort() also clears the intervals the board starts.
for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  setGlobal(key, window[key].bind(window));
}
class NoopIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
setGlobal('IntersectionObserver', NoopIntersectionObserver);
window.IntersectionObserver = NoopIntersectionObserver;
setGlobal('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
// chat-ui.js (bundled through chat-task-preview.js) opens a BroadcastChannel at import; Node's own
// would keep this process alive after the last test.
setGlobal('BroadcastChannel', undefined);
setGlobal('fetch', async url => ({
  ok: true,
  status: 200,
  json: async () => url === '/api/config' ? { AVAILABLE_AGENTS: ['claude', 'codex'] }
    : url === '/api/sessions' ? { sessions: [] } : {},
}));

// The task's own payload: closes the attribute it is written into, adds an element, then opens a
// new attribute. The second is the name the task's verification types; the third has an apostrophe.
const HOSTILE = 'x"><img src=x><i a="';
const QUOTED = 'QA "review" <b>';
const APOSTROPHE = "won't fix";
const role = (name, order, flags = {}) => ({
  name, color: 'blue', display_order: order, is_workflow_start: false, is_in_progress: false,
  is_workflow_complete: false, is_workflow_canceled: false, ...flags,
});
const STATUSES = [
  role('pending', 0, { is_workflow_start: true, color: 'overlay1' }),
  role('in_progress', 1, { is_in_progress: true }),
  role(HOSTILE, 2, { color: 'red' }),
  role(QUOTED, 3, { color: 'teal' }),
  role(APOSTROPHE, 4, { color: 'peach' }),
  role('completed', 5, { is_workflow_complete: true, color: 'green' }),
  role('canceled', 6, { is_workflow_canceled: true, color: 'overlay0' }),
];
const NAMES = STATUSES.map(s => s.name);

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9552-status-markup-'));
let board, cards, registry, preview, edit, state, api, escapeAttr;
const tasks = new Map();

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const task = (id, overrides = {}) => ({
  id, title: `Title ${id}`, description: `Description ${id}`, status: HOSTILE,
  category: 'CODING', priority: 1, order: 0, tags: [], dependencies: [], assignee: 1,
  agentAssignee: 'claude', ...overrides,
});

// Nothing the names carry became markup: no element and no attribute of theirs exists.
function assertNoInjectedMarkup(node, where) {
  // Booleans, not nodes: a failing assert.equal() on a happy-dom node never finishes printing it.
  assert.equal(node.querySelector('img') === null, true, `${where}: an injected <img>`);
  assert.equal(node.querySelector('i, b') === null, true, `${where}: an injected <i> or <b>`);
  // A name that closes its attribute leaves the rest as attributes: `a` from the first name, and
  // names holding a quote or a bracket from the second.
  for (const el of [node, ...node.querySelectorAll('*')]) {
    for (const attr of el.getAttributeNames()) {
      assert.ok(attr !== 'a' && !/["'<>]/.test(attr), `${where}: <${el.tagName.toLowerCase()}> carries an injected attribute ${JSON.stringify(attr)}`);
    }
  }
}

function assertStatusOptions(select, selected, where) {
  assert.deepEqual([...select.options].map(o => o.value), NAMES, `${where}: one option per status, values as stored`);
  assert.deepEqual([...select.options].map(o => o.textContent), NAMES.map(n => registry.statusLabel(n)),
    `${where}: each option shows its label as text`);
  // The markup's own `selected`: happy-dom does not apply it to an option parsed from nested innerHTML.
  assert.deepEqual([...select.options].filter(o => o.hasAttribute('selected')).map(o => o.value), [selected],
    `${where}: the task's status is the selected option`);
}

before(async () => {
  document.body.innerHTML = '<div class="container" id="app"></div><div id="task-edit-modal" hidden></div>';
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as cards from './src/client/task-card.js';
        export * as registry from './src/client/status-registry.js';
        export * as preview from './src/client/chat-task-preview.js';
        export * as edit from './src/client/task-edit-modal.js';
        export { escapeAttr } from './src/client/utils.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';`,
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
  ({ board, cards, registry, preview, edit, state, api, escapeAttr } = await import(pathToFileURL(bundlePath).href));
  registry.seedStatuses(STATUSES);
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }];
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()];
  api.tasks.update = async (id, patch) => ({ ...tasks.get(id), ...patch });
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });
});

beforeEach(() => {
  board.closeTaskEditModal(true);
  document.querySelectorAll('.modal-overlay').forEach(el => el.remove());
  document.getElementById('app').innerHTML = '';
  tasks.clear();
  tasks.set('TPT1', task('TPT1'));
});

after(async () => {
  board?.closeTaskEditModal(true);
  registry?.resetStatuses();
  await window.happyDOM.abort();
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  rmSync(temporary, { recursive: true, force: true });
});

test('a board card keeps every status name as data and text', () => {
  for (const name of [HOSTILE, QUOTED, APOSTROPHE]) {
    const app = document.getElementById('app');
    app.innerHTML = cards.renderCard(task('TPT1', { status: name }));
    assertNoInjectedMarkup(app, `card in ${name}`);
    const card = app.querySelector('.card[data-id="TPT1"]');
    assert.equal(card !== null, true, 'the card renders');
    assert.equal(card.dataset.status, name, 'data-status holds the stored name');
    const select = card.querySelector('.card-status-select');
    assert.equal(select.dataset.current, name, 'data-current holds the stored name');
    assertStatusOptions(select, name, `card select in ${name}`);
    assert.equal(card.querySelector('.card-start-btn').dataset.taskStatus, name, 'the Start button carries the stored name');
  }
});

test('the Task Edit status select lists every name as an option value and label', async () => {
  for (const name of [HOSTILE, QUOTED]) {
    tasks.set('TPT1', task('TPT1', { status: name }));
    await board.openTaskEditModal('TPT1');
    const modal = document.getElementById('task-edit-modal');
    assert.equal(modal.hidden, false, 'the modal opened');
    assertNoInjectedMarkup(modal, `Task Edit in ${name}`);
    assertStatusOptions(modal.querySelector('.modal-status-select'), name, `Task Edit in ${name}`);
    board.closeTaskEditModal(true);
  }
  // The New Task form renders the same option builder.
  const select = document.createElement('select');
  select.innerHTML = edit._statusOptionsHtml(QUOTED);
  assertStatusOptions(select, QUOTED, 'option builder');
});

test('the change-status confirmation names the status as text', () => {
  for (const name of [HOSTILE, QUOTED]) {
    board.showConfirmModal('TPT1', 'pending', name, () => {});
    const overlay = document.querySelector('.modal-overlay');
    assertNoInjectedMarkup(overlay, `confirmation for ${name}`);
    const strong = [...overlay.querySelectorAll('#status-change-message strong')].map(el => el.textContent);
    assert.deepEqual(strong, ['TPT1', registry.statusLabel(name)], 'the key and the label read as typed');
    overlay.querySelector('.btn-cancel').click();
    assert.equal(document.querySelector('.modal-overlay') === null, true, 'Cancel closes it');
  }
});

test('the status filter, parent pane, to-do list and New Task preview write the name as text', () => {
  const app = document.getElementById('app');
  const counts = Object.fromEntries(NAMES.map(n => [n, 1]));
  counts.all = NAMES.length;
  state.statusFilter = new Set([HOSTILE]);
  app.innerHTML = board.renderStatusFilter(counts);
  assertNoInjectedMarkup(app, 'status filter');
  assert.deepEqual([...app.querySelectorAll('.status-filter-dropdown input[type="checkbox"]')].map(cb => cb.dataset.status),
    ['', ...NAMES], 'each row carries the stored name');
  assert.equal(app.querySelector('.status-filter-label').textContent, `${registry.statusLabel(HOSTILE)} (1)`);
  state.statusFilter = new Set();

  app.innerHTML = board.renderParentTaskPane(task('TPT1', { status: QUOTED }), { children: [] });
  assertNoInjectedMarkup(app, 'parent pane');
  assert.equal(app.querySelector('.parent-task-pane .status').textContent, registry.statusLabel(QUOTED));

  app.innerHTML = board.renderTodoContent([task('TPT1'), task('TPT2', { status: QUOTED })], [1]);
  assertNoInjectedMarkup(app, 'to-do list');
  assert.equal(app.querySelectorAll('.todo-item').length, 2);

  app.innerHTML = board.renderNewTaskPreviewCard({ id: 'TPT9', title: 'New', status: HOSTILE, category: 'CODING', priority: 1 });
  assertNoInjectedMarkup(app, 'New Task preview');
  assert.equal(app.querySelector('.card-preview-meta .status').textContent, registry.statusLabel(HOSTILE));
});

test('an objective proposal card shows the target status as text', () => {
  const target = task('TPT1', { status: QUOTED });
  const msg = {
    cards: [{ type: 'modified', task: { id: 'TPT1', title: 'Proposed change', description: 'Body', priority: 1, category: 'CODING', tags: [], dependencies: [] } }],
    acceptedMask: [true],
    confirmedMask: [false],
    _existingTasksSnapshot: new Map([['TPT1', target]]),
  };
  state.chatState = { messages: [msg] };
  const app = document.getElementById('app');
  app.innerHTML = preview.renderCardHtml(msg, 0);
  assertNoInjectedMarkup(app, 'proposal card');
  assert.equal(app.querySelector('.preview-meta-controls .status').textContent, registry.statusLabel(QUOTED));
  state.chatState = null;
});

test('escapeAttr() escapes both quote characters, so a value stays one attribute in either quote', () => {
  assert.equal(escapeAttr(`a"b'c<d>&e`), 'a&quot;b&#39;c&lt;d&gt;&amp;e');
  const value = `${APOSTROPHE}' data-x='1`;
  const app = document.getElementById('app');
  app.innerHTML = `<span title='${escapeAttr(value)}'></span><span title="${escapeAttr(HOSTILE)}"></span>`;
  const [single, double] = app.querySelectorAll('span');
  assert.deepEqual(single.getAttributeNames(), ['title']);
  assert.equal(single.getAttribute('title'), value);
  assert.deepEqual(double.getAttributeNames(), ['title']);
  assert.equal(double.getAttribute('title'), HOSTILE);
});
