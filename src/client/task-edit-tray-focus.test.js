// (TPT9494) Task Edit opened from a card tray's Edit item hands the focus back to that item when it
// closes. The tray (.card-action-menu) shows only while its card is hovered or holds keyboard focus,
// so it hid while Task Edit was up, and its `visibility: hidden` left Edit unable to take the focus
// back: Escape left the focus on <body>. dialog-focus.js marks the opener with data-dialog-opener
// while the layer is up, and marks the element it actually hands the focus to while that element
// takes it (a card re-rendered meanwhile has a new Edit item); styles.css keeps a tray holding the
// mark shown. Real client modules bundled with esbuild, run against a happy-dom document.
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
setGlobal('requestAnimationFrame', callback => setTimeout(() => callback(Date.now()), 0));
setGlobal('cancelAnimationFrame', id => clearTimeout(id));
class NoopIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
setGlobal('IntersectionObserver', NoopIntersectionObserver);
window.IntersectionObserver = NoopIntersectionObserver;
setGlobal('fetch', async url => ({
  ok: true,
  json: async () => url === '/api/config'
    ? { AVAILABLE_AGENTS: ['claude', 'codex'] }
    : url === '/api/sessions' ? { sessions: [] } : {},
}));

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9494-tray-focus-'));
let board, state, api;

const $ = selector => document.querySelector(selector);
const modal = () => document.getElementById('task-edit-modal');
// A failing assert.equal on two happy-dom nodes hangs in util.inspect: compare identity as a boolean.
const focused = el => !!el && document.activeElement === el;
const task = { id: 'TPT1', title: 'Ship the release', description: 'Release notes', status: 'pending',
  category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1, agentAssignee: null };

// The board: one card whose tray holds Edit, the way renderCard() nests it. Rendering again
// replaces every node, as a board re-render does.
function renderBoard() {
  $('#board').innerHTML = '<button id="board-control">Board control</button>'
    + '<div class="card" data-id="TPT1"><div class="card-btn-group">'
    + '<button class="btn-select-card" data-task-id="TPT1">Select</button>'
    + '<div class="card-action-menu" role="group"><button class="card-edit-btn" type="button" data-task-id="TPT1">Edit</button>'
    + '<button class="btn-delete-task" data-task-id="TPT1">Delete</button></div></div></div>';
  return $('.card-edit-btn');
}

// Edit focused the keyboard's way: Tab to Select, which shows the tray, then Tab to Edit.
function focusEdit() {
  const edit = renderBoard();
  $('.btn-select-card').focus();
  edit.focus();
  assert.equal(focused(edit), true, 'Edit holds the focus before Task Edit opens');
  return edit;
}

// happy-dom focuses an element whatever its visibility; a browser does not, and the tray is
// `visibility: hidden` unless styles.css shows it: hovered (never, here), holding the focus, or
// holding a [data-dialog-opener] item (board-overlay-dialogs.test.js holds the rules to that). This
// models the browser on a tray item, so a lost focus shows here as it does in Chrome: on <body>.
let restoreFocus = null;
function modelTrayVisibility() {
  const proto = window.HTMLElement.prototype;
  const ownFocus = Object.getOwnPropertyDescriptor(proto, 'focus');
  const focus = proto.focus;
  proto.focus = function focusShownOnly(options) {
    const tray = this.closest?.('.card-action-menu') ? this.closest('.card-btn-group') : null;
    if (tray && !tray.contains(document.activeElement) && !tray.querySelector('[data-dialog-opener]')) return;
    focus.call(this, options);
  };
  return () => {
    if (ownFocus) Object.defineProperty(proto, 'focus', ownFocus);
    else delete proto.focus;
  };
}

before(async () => {
  document.body.innerHTML = '<main id="board"></main><div id="task-edit-modal" hidden></div>';
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  const bundlePath = join(temporary, 'client.mjs');
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  ({ board, state, api } = await import(pathToFileURL(bundlePath).href));
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }];
  api.tasks.get = async () => structuredClone(task);
  api.tasks.listAll = async () => [structuredClone(task)];
  api.tasks.update = async () => ({});
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });
  restoreFocus = modelTrayVisibility();
});

beforeEach(() => {
  board.closeTaskEditModal(true);
});

after(() => {
  board?.closeTaskEditModal(true);
  restoreFocus?.();
  for (const [key, descriptor] of savedGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  window.happyDOM?.abort?.();
  rmSync(temporary, { recursive: true, force: true });
});

test('Task Edit opened from a tray\'s Edit keeps Edit marked while it is up, and closing it hands the focus back to Edit', async () => {
  const edit = focusEdit();
  await board.openTaskEditModal('TPT1', { trigger: edit }); // the tray's Edit click (task-card.js)
  assert.equal(modal().hidden, false, 'Task Edit is up');
  assert.equal(modal().contains(document.activeElement), true, 'the focus moved into Task Edit');
  assert.equal(edit.hasAttribute('data-dialog-opener'), true, 'Edit is marked while Task Edit is up');

  // template.html's Escape closer runs the same request.
  assert.equal(await board.requestCloseTaskEditModal(), true);
  assert.equal(modal().hidden, true, 'Task Edit closed');
  assert.equal(focused(edit), true, 'focus is back on Edit');
  assert.equal(edit.hasAttribute('data-dialog-opener'), false, 'Edit is unmarked once Task Edit closed');
});

test('a card re-rendered while Task Edit is up: its new Edit takes the focus back, marked while it does', async () => {
  const edit = focusEdit();
  await board.openTaskEditModal('TPT1', { trigger: edit });
  assert.equal(edit.hasAttribute('data-dialog-opener'), true);

  const fresh = renderBoard();
  assert.equal(fresh === edit, false, 'the card was rebuilt');
  const marked = [];
  fresh.addEventListener('focus', () => marked.push(fresh.hasAttribute('data-dialog-opener')));
  assert.equal(await board.requestCloseTaskEditModal(), true);
  assert.equal(focused(fresh), true, 'focus is on the re-rendered card\'s Edit');
  assert.deepEqual(marked, [true], 'its tray was shown while it took the focus');
  assert.equal(document.querySelectorAll('[data-dialog-opener]').length, 0, 'nothing stays marked');
});
