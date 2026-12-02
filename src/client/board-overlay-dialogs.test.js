import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9489) The overlays the board opens on <body> are modal dialogs: Split, Reiterate, the
// single-card Trello import (Reiterate → Import details from Trello), the agent assign picker (a
// card's agent badge), the bulk agent start modal (Start or a sprint's Play All with unassigned
// tasks) and the bulk dependencies modal. Each modal is a role="dialog" aria-modal="true" named by
// its heading. While it is up its overlay is a dialog-focus.js layer: it opens with focus on its
// first control, Tab and Shift+Tab wrap inside it, the board behind it is inert, Escape closes it
// (capture phase, only while it is the top layer) and goes no further, and every way out hands
// focus back to the control that opened it. A list the overlay moves to <body> (the dependency
// typeahead, the agent picker) stays live and takes the first Escape. Real task-board.js bundle
// under happy-dom (import-wizard-actions.test.js's harness), fetch stubbed by pathname.

let window, scratch, api;
const globals = new Map();
let routes = {};     // pathname → (url, opts) => response
let requests = [];   // [method, pathname] of every fetch, in order
let spawned = [];    // spawnObjectiveTab() calls
let spawnResult = 'obj-new-1';

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// Settles the stubbed fetches and the modals' awaits; no wall-clock wait.
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) await new Promise((res) => setImmediate(res));
}

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

before(async () => {
  window = new Window({ url: 'http://localhost:4455/' });
  scratch = mkdtempSync(join(tmpdir(), 'tt-board-overlay-dialogs-'));
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
  install('fetch', async (url, opts = {}) => {
    const path = new URL(String(url), 'http://localhost:4455/').pathname;
    requests.push([opts.method || 'GET', path]);
    const route = routes[path];
    if (!route) throw new Error(`no stub for ${path}`);
    return route(url, opts);
  });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export * as board from './src/client/task-board.js';
      export { removeCardFromDom } from './src/client/task-card.js';
      export * as dialogFocus from './src/client/dialog-focus.js';
      export { default as state } from './src/client/state.js';
      export { t, tc, setLocale } from './src/client/i18n.js';`, resolveDir: root },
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
  api.setLocale('en');
});

after(async () => {
  await window.happyDOM.abort();
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  rmSync(scratch, { recursive: true, force: true });
});

const OVERLAY_SELECTOR = ['.split-modal-overlay', '.reiterate-modal-overlay', '.trello-import-modal-overlay',
  '.agent-assign-overlay', '.bulk-agent-start-overlay', '.bulk-deps-overlay'].join(', ');

const keydown = (el, key, init = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  // An overlay a failed test left open still holds its dialog-focus layer, which would make the
  // next test's board inert: close it the way a user would first.
  for (let i = 0; i < 6 && document.querySelector(OVERLAY_SELECTOR); i++) {
    keydown(document.activeElement || document.body, 'Escape');
  }
  routes = {};
  requests = [];
  spawned = [];
  spawnResult = 'obj-new-1';
  api.state.subtaskStack = [];
  api.state.activeTab = 'board';
  api.state.availableAgents = ['claude', 'codex'];
  document.body.innerHTML = '';
  window.TipTask = { chatUI: { spawnObjectiveTab: (prompt, opts) => { spawned.push({ prompt, opts }); return spawnResult; } } };
});

// A board with a control of its own and the button that opens the overlay, focused like a click
// leaves it.
function openerOnBoard() {
  document.body.innerHTML = '<main id="board"><button id="board-control">Board control</button>'
    + '<button id="opener">Open</button></main>';
  const opener = $('#opener');
  opener.focus();
  return opener;
}

// A failing assert.equal on two happy-dom nodes hangs in util.inspect: compare identity as a boolean.
const focused = (el) => !!el && document.activeElement === el;
const inside = (selector) => !!document.querySelector(selector)?.contains(document.activeElement);

// The text of the element an aria-labelledby / aria-describedby names, inside the modal.
function textOf(modal, attr) {
  const el = document.getElementById(modal.getAttribute(attr) || '');
  return el && modal.contains(el) ? el.textContent.trim() : null;
}

const TITLE = 'Ship the release';

// Each overlay: how to open it, its own controls in Tab order (first, last), the control it opens
// on (its first field where it has one, else its first control), its name and description.
const OVERLAYS = {
  Split: {
    overlay: '.split-modal-overlay',
    open: (cb = {}) => api.board.showSplitModal('TPT1', TITLE, cb.onLoadAndRender || (() => {})),
    name: () => api.t('modal.breakIntoSubtasks', { title: TITLE }),
    first: () => $('.btn-split-auto'),
    last: () => $('.btn-split-close'),
  },
  Reiterate: {
    overlay: '.reiterate-modal-overlay',
    open: (cb = {}) => api.board.showReiterateModal('TPT1', TITLE, cb.onLoadAndRender || (() => {})),
    name: () => api.t('modal.reiterateTitle', { title: TITLE }),
    first: () => $('.btn-reiterate-split'),
    last: () => $('.btn-reiterate-close'),
  },
  'single-card Trello import': {
    overlay: '.trello-import-modal-overlay',
    open: (cb = {}) => api.board.showTrelloImportModal('TPT1', cb.onLoadAndRender || (() => {})),
    name: () => api.t('modal.trelloImportTitle'),
    first: () => $('.btn-trello-import-close'),
    opensOn: () => $('.trello-card-url-input'),
    last: () => $('.btn-trello-fetch'),
  },
  'agent assign': {
    overlay: '.agent-assign-overlay',
    open: (cb = {}) => api.board.openAgentAssignModal('TPT1', 'codex', 'pending', cb.onLoadAndRender || null),
    name: () => api.t('modal.assignAgent'),
    first: () => $$('.agent-assign-option')[0],
    last: () => $$('.agent-assign-option').at(-1),
  },
  'bulk agent start': {
    overlay: '.bulk-agent-start-overlay',
    open: (cb = {}) => api.board.showBulkAgentStartModal([{ id: 'TPT1' }, { id: 'TPT2' }], cb.onConfirm || (() => {}),
      { onCancel: cb.onCancel }),
    name: () => api.tc('board.startTasks', 2),
    desc: () => api.tc('modal.tasksNeedAgent', 2),
    first: () => $('.bulk-agent-start-overlay .agent-picker-trigger'),
    last: () => $('.bulk-agent-start-cancel'), // Start stays off until an agent is picked
  },
  'bulk dependencies': {
    overlay: '.bulk-deps-overlay',
    open: (cb = {}) => api.board.showBulkDepsModal(['TPT1', 'TPT2'], cb.onConfirm || (() => {}), { onCancel: cb.onCancel }),
    name: () => api.tc('bulk.depsTitle', 2),
    desc: () => api.t('bulk.depsHint'),
    first: () => $('.bulk-deps-overlay .modal-dep-input'),
    last: () => $('.bulk-deps-confirm'),
  },
};

for (const [label, o] of Object.entries(OVERLAYS)) {
  test(`${label} is a modal dialog: named by its heading, opens on its first control, Tab wraps inside, the board is inert`, () => {
    const opener = openerOnBoard();
    o.open();
    const overlay = $(o.overlay);
    assert.ok(overlay, 'the overlay is up');
    const modal = overlay.firstElementChild;
    assert.equal(modal.getAttribute('role'), 'dialog');
    assert.equal(modal.getAttribute('aria-modal'), 'true');
    assert.equal(textOf(modal, 'aria-labelledby'), o.name(), 'named by its heading');
    assert.equal(textOf(modal, 'aria-describedby'), o.desc ? o.desc() : null, o.desc ? 'described by its hint' : 'no description');
    assert.equal(focused((o.opensOn || o.first)()), true, 'it opens with focus on its first control');
    assert.equal(focused(opener), false);
    assert.equal($('#board').inert, true, 'the board behind the overlay is inert');
    assert.notEqual(overlay.inert, true, 'the overlay itself is live');

    const first = o.first();
    const last = o.last();
    last.focus();
    assert.equal(keydown(last, 'Tab').defaultPrevented, true, 'Tab from the last control is kept in the dialog');
    assert.equal(focused(first), true, 'Tab from the last control wraps to the first');
    assert.equal(keydown(first, 'Tab', { shiftKey: true }).defaultPrevented, true);
    assert.equal(focused(last), true, 'Shift+Tab from the first control wraps to the last');
    first.focus();
    assert.equal(keydown(first, 'Tab').defaultPrevented, false, 'a Tab between the dialog\'s own controls is left to the browser');
    $('#board-control').focus();
    assert.equal(inside(o.overlay), true, 'focus that lands behind the overlay comes back into the dialog');
  });

  test(`${label}: Escape closes it, goes no further and hands focus back to the opener; a dialog above keeps its own`, () => {
    const opener = openerOnBoard();
    const under = [];
    const surfaceUnder = (e) => { if (e.key === 'Escape') under.push(e.target); }; // e.g. Task Edit's closer
    document.addEventListener('keydown', surfaceUnder);
    try {
      o.open();
      const control = document.activeElement;
      assert.equal(inside(o.overlay), true);
      document.body.insertAdjacentHTML('beforeend', '<div id="above"><button>Above</button></div>');
      const above = api.dialogFocus.activateDialogFocus({ root: $('#above') });
      keydown(document.activeElement, 'Escape');
      assert.ok($(o.overlay), 'a dialog stacked above this one keeps Escape from it');
      above.close();
      $('#above').remove();
      assert.equal(focused(control), true, 'closing that dialog gives focus back to this one');

      under.length = 0;
      const event = keydown(document.activeElement, 'Escape');
      assert.equal(event.defaultPrevented, true);
      assert.equal($(o.overlay), null, 'Escape closes the dialog');
      assert.equal(under.length, 0, 'no surface under the dialog sees that Escape');
      assert.notEqual($('#board').inert, true, 'the board is live again');
      assert.equal(focused(opener), true, 'focus is back on the control that opened it');
    } finally {
      document.removeEventListener('keydown', surfaceUnder);
    }
  });
}

// Every way out — the dialog's own close and cancel buttons, its backdrop, Escape and the action it
// offers — leaves the board live and focus on the opener.
const backdropClick = (selector) => $(selector).click();
const backdropMousedown = (selector) => $(selector).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
const escape = () => keydown(document.activeElement, 'Escape');

const WAYS_OUT = {
  Split: {
    '×': () => $('.btn-split-close').click(),
    backdrop: () => backdropClick('.split-modal-overlay'),
    Escape: escape,
    'Add manually': () => $('.btn-split-manual').click(),
    'With AI': () => $('.btn-split-auto').click(),
  },
  Reiterate: {
    '×': () => $('.btn-reiterate-close').click(),
    backdrop: () => backdropClick('.reiterate-modal-overlay'),
    Escape: escape,
    'Discuss/Improve': () => $('.btn-reiterate-spec').click(),
  },
  'single-card Trello import': {
    '×': () => $('.btn-trello-import-close').click(),
    backdrop: () => backdropClick('.trello-import-modal-overlay'),
    Escape: escape,
    'Cancel after a fetch': async () => {
      routes['/api/trello/cards/abc123'] = () => reply({ id: 'abc123', name: 'Card', desc: 'Body', checklists: [], attachments: [] });
      $('.trello-card-url-input').value = 'https://trello.com/c/abc123/card';
      $('.btn-trello-fetch').click();
      await flush();
      $('.trello-import-modal .btn-trello-cancel').click();
    },
  },
  'agent assign': {
    backdrop: () => backdropMousedown('.agent-assign-overlay'),
    Escape: escape,
    'an agent': async () => {
      routes['/api/tasks/TPT1'] = () => reply({ id: 'TPT1', agentAssignee: 'claude' });
      $('.agent-assign-option[data-value="claude"]').click();
      await flush();
    },
  },
  'bulk agent start': {
    Cancel: () => $('.bulk-agent-start-cancel').click(),
    backdrop: () => backdropMousedown('.bulk-agent-start-overlay'),
    Escape: escape,
    Start: () => {
      $('.bulk-agent-start-overlay .agent-picker-option[data-value="claude"]').click();
      $('.bulk-agent-start-confirm').click();
    },
  },
  'bulk dependencies': {
    Cancel: () => $('.bulk-deps-cancel').click(),
    backdrop: () => backdropMousedown('.bulk-deps-overlay'),
    Escape: escape,
    Apply: () => $('.bulk-deps-confirm').click(),
  },
};

test('every way out of a board overlay hands focus back to the control that opened it', async () => {
  for (const [label, ways] of Object.entries(WAYS_OUT)) {
    for (const [way, leave] of Object.entries(ways)) {
      const opener = openerOnBoard();
      const o = OVERLAYS[label];
      o.open();
      assert.equal(inside(o.overlay), true, `${label}, ${way}: focus is in the dialog`);
      await leave();
      assert.equal($(o.overlay), null, `${label}, ${way}: the dialog closed`);
      assert.notEqual($('#board').inert, true, `${label}, ${way}: the board is live again`);
      assert.equal(focused(opener), true, `${label}, ${way}: focus is back on the opener`);
    }
  }
  assert.deepEqual(spawned.map(({ opts }) => opts.rehashIntent), ['split', 'discuss'], 'the chat options still open their tabs');
  assert.deepEqual(requests.filter(([method]) => method === 'PATCH'), [['PATCH', '/api/tasks/TPT1']], 'the picked agent is saved');
});

test('Reiterate → Split and Reiterate → Trello: the next dialog opens on its first control and hands focus back to the card', () => {
  for (const [option, next] of [['.btn-reiterate-split', 'Split'], ['.btn-reiterate-trello', 'single-card Trello import']]) {
    const opener = openerOnBoard();
    OVERLAYS.Reiterate.open();
    $(option).click();
    assert.equal($('.reiterate-modal-overlay'), null, `${next}: Reiterate closed`);
    const o = OVERLAYS[next];
    assert.ok($(o.overlay), `${next} is up`);
    assert.equal(focused((o.opensOn || o.first)()), true, `${next} opens on its first control`);
    assert.equal($('#board').inert, true, `${next}: the board stays inert`);
    escape();
    assert.equal($(o.overlay), null);
    assert.equal(focused(opener), true, `${next}: Escape hands focus back to the control that opened Reiterate`);
    assert.notEqual($('#board').inert, true);
  }
});

test('single-card Trello import: its URL field is named by the hint above it, and the action row joins the Tab cycle once a card is fetched', async () => {
  openerOnBoard();
  OVERLAYS['single-card Trello import'].open();
  const input = $('.trello-card-url-input');
  assert.equal(document.getElementById(input.getAttribute('aria-labelledby'))?.textContent, api.t('trello.pasteHint'));
  routes['/api/trello/cards/abc123'] = () => reply({ id: 'abc123', name: 'Card', desc: 'Body', checklists: [], attachments: [] });
  input.value = 'abc123';
  $('.btn-trello-fetch').click();
  await flush();
  const confirm = $('.btn-trello-confirm');
  assert.equal(confirm.closest('[hidden]'), null, 'the fetched card can be imported');
  confirm.focus();
  assert.equal(keydown(confirm, 'Tab').defaultPrevented, true, 'Tab from "Import into description" is kept in the dialog');
  assert.equal(focused($('.btn-trello-import-close')), true, 'and wraps to ×');
  escape();
  assert.equal($('.trello-import-modal-overlay'), null);
});

test('bulk dependencies: the typeahead list stays live, the first Escape closes only the list, and nothing under the dialog sees it', async () => {
  const opener = openerOnBoard();
  routes['/api/project/tasks'] = () => reply({ tasks: [
    { id: 'TPT7', title: 'Seven', status: 'pending', dependencies: [] },
    { id: 'TPT8', title: 'Eight', status: 'pending', dependencies: [] },
  ] });
  const under = [];
  const surfaceUnder = (e) => { if (e.key === 'Escape') under.push(e.target); };
  document.addEventListener('keydown', surfaceUnder);
  let confirmed = null;
  try {
    OVERLAYS['bulk dependencies'].open({ onConfirm: (picked) => { confirmed = picked; } });
    const input = $('.bulk-deps-overlay .modal-dep-input');
    assert.equal(focused(input), true);
    input.value = 'TPT';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    const list = $('.dep-typeahead-dropdown');
    assert.ok(list, 'the typeahead list is open');
    assert.equal(list.parentElement === document.body, true, 'the list sits on <body>');
    assert.notEqual(list.inert, true, 'the list is one of the dialog\'s portals, not inert behind it');
    assert.equal($('#board').inert, true);

    assert.equal(keydown(input, 'Escape').defaultPrevented, true);
    assert.equal($('.dep-typeahead-dropdown'), null, 'the first Escape closes the list');
    assert.ok($('.bulk-deps-overlay'), 'and leaves the dialog open');
    assert.equal(focused(input), true);
    assert.equal(under.length, 0, 'no surface under the dialog sees the Escape the list took');

    input.value = 'Eight';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    $('.dep-typeahead-option').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    assert.deepEqual($$('.bulk-deps-overlay .modal-dep-chip').map((chip) => chip.dataset.dep), ['TPT8'], 'a pick from the list adds its chip');

    keydown(input, 'Escape');
    assert.equal($('.bulk-deps-overlay'), null, 'the next Escape closes the dialog');
    assert.equal(under.length, 0);
    assert.equal(confirmed, null, 'Escape applies nothing');
    assert.equal(focused(opener), true);
  } finally {
    document.removeEventListener('keydown', surfaceUnder);
  }
});

test('bulk agent start: the picker list stays live, Escape closes it first, and a closing dialog takes the list with it', async () => {
  const opener = openerOnBoard();
  const confirmed = [];
  OVERLAYS['bulk agent start'].open({ onConfirm: (agent) => confirmed.push(agent) });
  const trigger = $('.bulk-agent-start-overlay .agent-picker-trigger');
  assert.equal(focused(trigger), true);
  trigger.click();
  await flush(); // the layer re-reads <body> once the list has moved there
  const list = $('.agent-picker-dropdown[data-portaled="1"]');
  assert.ok(list && list.parentElement === document.body, 'the open list sits on <body>');
  assert.notEqual(list.inert, true, 'the list is one of the dialog\'s portals, not inert behind it');

  keydown(trigger, 'Escape');
  assert.equal($('.agent-picker-dropdown[data-portaled="1"]'), null, 'the first Escape closes the list');
  assert.ok($('.bulk-agent-start-overlay'), 'and leaves the dialog open');
  assert.equal(focused(trigger), true);

  // A pick turns Start on, and Start joins the Tab cycle as its last control.
  trigger.click();
  $('.agent-picker-dropdown[data-portaled="1"] .agent-picker-option[data-value="codex"]').click();
  const start = $('.bulk-agent-start-confirm');
  assert.equal(start.disabled, false);
  start.focus();
  assert.equal(keydown(start, 'Tab').defaultPrevented, true);
  assert.equal(focused(trigger), true, 'Tab from Start wraps to the picker');

  // The backdrop closes the dialog with the list open: no list is left behind on <body>.
  trigger.click();
  assert.ok($('.agent-picker-dropdown[data-portaled="1"]'));
  backdropMousedown('.bulk-agent-start-overlay');
  assert.equal($('.bulk-agent-start-overlay'), null);
  assert.equal($('.agent-picker-dropdown'), null, 'the list closed with the dialog');
  assert.deepEqual(confirmed, [], 'nothing started');
  assert.equal(focused(opener), true);
});

test('bulk agent start: Escape hands focus back to the bulk bar\'s Start, which onCancel turns back on first', () => {
  // The bulk bar keeps its Start button disabled while the dialog is up; onCancel re-enables it.
  const opener = openerOnBoard();
  opener.disabled = true;
  let canceled = 0;
  OVERLAYS['bulk agent start'].open({ onCancel: () => { canceled++; opener.disabled = false; } });
  assert.equal(inside('.bulk-agent-start-overlay'), true, 'the dialog holds the focus while it is up');
  escape();
  assert.equal(canceled, 1);
  assert.equal($('.bulk-agent-start-overlay'), null);
  assert.equal(focused(opener), true, 'focus is back on Start');
});

// ── A card's action tray keeps the opener reachable ──
// The tray (.card-action-menu) shows only while its card is hovered or holds keyboard focus, so it
// hid while a dialog opened from it was up, and its item (Rehash, Delete) could not take the focus
// back. (TPT9489/TPT9494) dialog-focus.js marks every layer's opener with data-dialog-opener until
// the layer closes; styles.css keeps a tray holding that mark shown (and the card's clip lifted).

// A card's tray item, focused the keyboard's way: Tab to Select, which shows the tray, then Tab on.
function trayOnBoard(item = '.btn-reiterate', ids = ['TPT1']) {
  const cards = ids.map(id => `<div class="card" data-id="${id}"><div class="card-btn-group"><button class="btn-select-card" data-task-id="${id}">Select</button>`
    + '<div class="card-action-menu" role="group"><button class="btn-reiterate">Rehash</button>'
    + '<button class="btn-delete-task">Delete</button></div></div></div>').join('');
  document.body.innerHTML = '<button class="left-nav-btn" data-section="tasks">Project Board</button>'
    + '<main id="board"><div class="tier"><div class="tier-cards">' + cards + '</div></div></main>';
  const card = $('.card[data-id="TPT1"]');
  card.querySelector('.btn-select-card').focus();
  const button = card.querySelector(item);
  button.focus();
  return button;
}

// happy-dom focuses an element whatever its visibility; a browser does not, and the tray is
// `visibility: hidden` unless styles.css shows it: hovered (never, here), holding the focus, or
// holding a [data-dialog-opener] item (the styles.css test below holds the rules to that). This
// models the browser on a tray item, so a lost focus shows here as it does in Chrome: on <body>.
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

test('a tray item that opens a board dialog stays marked until the last dialog it opened closes, then takes the focus back', () => {
  const restore = modelTrayVisibility();
  try {
    let rehash = trayOnBoard();
    OVERLAYS.Reiterate.open();
    assert.equal(rehash.hasAttribute('data-dialog-opener'), true, 'marked while Reiterate is up');
    $('.btn-reiterate-split').click();
    assert.ok($('.split-modal-overlay'), 'Split opened from Reiterate');
    assert.equal(rehash.hasAttribute('data-dialog-opener'), true, 'still marked while Split is up');
    escape();
    assert.equal($('.split-modal-overlay'), null);
    assert.equal(rehash.hasAttribute('data-dialog-opener'), false, 'unmarked once the dialog closed');
    assert.equal(focused(rehash), true, 'focus is back on Rehash');

    // Every way out unmarks it.
    rehash = trayOnBoard();
    OVERLAYS.Reiterate.open();
    $('.btn-reiterate-close').click();
    assert.equal(rehash.hasAttribute('data-dialog-opener'), false, '× unmarks it');
    assert.equal(focused(rehash), true, '× hands the focus back too');
  } finally {
    restore();
  }
  // dialog-focus.js marks every layer's opener: only a tray reads the mark.
  const opener = openerOnBoard();
  OVERLAYS.Reiterate.open();
  assert.equal(opener.hasAttribute('data-dialog-opener'), true, 'a board button outside a tray is marked too');
  escape();
  assert.equal(opener.hasAttribute('data-dialog-opener'), false);
  assert.equal(focused(opener), true);
});

test('the Delete confirmation keeps the tray opener marked and returns focus on dismissal', async () => {
  routes['/api/tasks/TPT1'] = () => reply({ ok: true });
  const restore = modelTrayVisibility();
  try {
    for (const way of ['Escape', 'Cancel', 'backdrop', 'Delete']) {
      const del = trayOnBoard('.btn-delete-task');
      let done = 0;
      api.board.showDeleteConfirmModal('TPT1', TITLE, () => { done++; });
      const overlay = $('.modal-overlay');
      assert.ok(overlay, `${way}: the confirmation is up`);
      assert.equal(focused(overlay.querySelector('.btn-cancel')), true, `${way}: it opens on Cancel`);
      assert.equal(del.hasAttribute('data-dialog-opener'), true, `${way}: Delete is marked while it is up`);
      if (way === 'Escape') escape();
      else if (way === 'Cancel') overlay.querySelector('.btn-cancel').click();
      else if (way === 'backdrop') overlay.click();
      else overlay.querySelector('.btn-confirm').click();
      assert.equal($('.modal-overlay'), null, `${way}: it closed`);
      assert.equal(del.hasAttribute('data-dialog-opener'), false, `${way}: Delete is unmarked`);
      if (way !== 'Delete') {
        assert.equal(focused(del), true, `${way}: focus is back on Delete`);
        assert.equal(done, 0, `${way}: nothing deleted`);
        continue;
      }
      await flush();
      assert.deepEqual(requests.at(-1), ['DELETE', '/api/tasks/TPT1']);
      assert.equal($('.card[data-id="TPT1"]'), null, 'the card is gone');
      assert.equal(done, 1);
    }
  } finally {
    restore();
  }
});

for (const [label, ids, target] of [
  ['middle card', ['TPT2', 'TPT1', 'TPT3'], '.btn-select-card[data-task-id="TPT3"]'],
  ['last card', ['TPT2', 'TPT1'], '.btn-select-card[data-task-id="TPT2"]'],
  ['only card', ['TPT1'], '.left-nav-btn[data-section="tasks"]'],
]) {
  test(`confirming Delete on the ${label} places focus on ${target}`, async () => {
    trayOnBoard('.btn-delete-task', ids);
    routes['/api/tasks/TPT1'] = () => reply({ ok: true });
    api.board.showDeleteConfirmModal('TPT1', TITLE);
    const confirm = $('.modal-overlay .btn-confirm');
    confirm.focus();
    confirm.click();
    await flush();
    assert.equal($('.card[data-id="TPT1"]'), null);
    assert.equal(focused($(target)), true);
  });
}

test('a remote deletion skips a hidden neighbour and leaves focus alone when another control holds it', () => {
  trayOnBoard('.btn-delete-task', ['TPT1', 'TPT2', 'TPT3']);
  $('.card[data-id="TPT2"]').hidden = true;
  api.removeCardFromDom('TPT1');
  assert.equal(focused($('.btn-select-card[data-task-id="TPT3"]')), true);

  const elsewhere = $('.left-nav-btn');
  elsewhere.focus();
  api.removeCardFromDom('TPT3');
  assert.equal(focused(elsewhere), true);
});

test('the delete refresh keeps the currently focused control when it replaces the board', () => {
  trayOnBoard('.btn-delete-task', ['TPT1', 'TPT2']);
  api.removeCardFromDom('TPT1');
  const board = $('#board');
  const markup = board.innerHTML;
  const restore = api.board.rememberBoardFocus(board);
  board.innerHTML = markup;
  restore();
  assert.equal(focused($('.btn-select-card[data-task-id="TPT2"]')), true);

  // The user can Tab on while the fresh board read is outstanding.
  $('.btn-reiterate').focus();
  const restoreTray = api.board.rememberBoardFocus(board);
  board.innerHTML = markup;
  const resetVisibility = modelTrayVisibility();
  try {
    restoreTray();
    assert.equal(focused($('.btn-reiterate')), true);
    assert.equal($('[data-dialog-opener]'), null);
    $('.left-nav-btn').focus();
    assert.equal(api.board.rememberBoardFocus(board), null);
  } finally {
    resetVisibility();
  }
});

test('removing the focused card only prevents scrolling when the destination is in view', () => {
  for (const top of [10, window.innerHeight + 10]) {
    trayOnBoard('.btn-delete-task', ['TPT1', 'TPT2']);
    const target = $('.btn-select-card[data-task-id="TPT2"]');
    target.getBoundingClientRect = () => ({ top, bottom: top + 32, left: 20, right: 52 });
    let options;
    target.focus = value => { options = value; };
    api.removeCardFromDom('TPT1');
    assert.equal(options?.preventScroll, top === 10);
  }
});

test('styles.css keeps a card\'s tray shown and unclipped while one of its items has a dialog up', () => {
  const css = readFileSync(new URL('styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(/,(?![^(]*\))/).map((s) => s.trim()).filter(Boolean),
    body,
  }));
  const ruleWith = (selector) => rules.find((r) => r.selectors.includes(selector));
  const reveal = (selector, decl) => {
    const rule = ruleWith(selector);
    assert.ok(rule, `no rule for ${selector}`);
    assert.match(rule.body, decl, `${selector} does not set ${decl}`);
    // Revealed exactly like keyboard focus reveals it: the same rule.
    assert.equal(rule.selectors.includes(selector.replace('[data-dialog-opener]', ':focus-visible')), true,
      `${selector} sits in the :focus-visible rule`);
  };
  reveal('.card-btn-group:has([data-dialog-opener])', /opacity:\s*1/);
  reveal('.card-btn-group:has([data-dialog-opener]) .card-action-menu', /visibility:\s*visible/);
  reveal('.card-btn-group:has([data-dialog-opener]) > .btn-select-card .merge-attention-dot', /visibility:\s*hidden/);
  reveal('.card-btn-group:has([data-dialog-opener]) > .btn-select-card .finish-attention-dot', /visibility:\s*hidden/);
  const clip = rules.find((r) => r.selectors.some((s) => s.startsWith('.card:not(.is-truncated):has(')));
  assert.ok(clip, 'no rule lifts the card clip for an open tray');
  assert.match(clip.selectors.join(','), /\.card-btn-group \[data-dialog-opener\]/, 'a tray holding a dialog opener escapes the card clip');
  assert.match(clip.body, /overflow:\s*visible/);
});
