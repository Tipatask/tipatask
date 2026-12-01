import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9467) The action rows of the Trello and Gmail import flows (task-board.js). The wizards'
// card and thread steps keep Cancel in reach and leave "Use as Objective" disabled until the
// picked card's or thread's preview has loaded; a reply that lands after a later pick is dropped,
// and the Trello import is busy while the card's images upload. styles.css must let [hidden] win
// over every class these flows render hidden, or a "hidden" row still paints (the rows' flex
// display outranks the UA [hidden] rule). Real task-board.js bundle under happy-dom
// (backlog-patch.test.js's harness) with a fetch stub keyed by pathname; happy-dom has no
// cascade, so the [hidden] override is checked on the sheet.

const CLIENT = new URL('./', import.meta.url);

let window, scratch, api;
const globals = new Map();
let routes = {};     // pathname → (url, opts) => response or a promise of one
let requests = [];   // every pathname fetched, in order
let spawned = [];    // spawnObjectiveTab() calls
let spawnResult = 'obj-new-1';

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

// Settles the stubbed fetches and the wizard's awaits; no wall-clock wait.
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) await new Promise((res) => setImmediate(res));
}

const $ = (selector) => document.querySelector(selector);

before(async () => {
  window = new Window({ url: 'http://localhost:4455/' });
  scratch = mkdtempSync(join(tmpdir(), 'tt-import-wizard-actions-'));
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
  install('fetch', async (url, opts = {}) => {
    const path = new URL(String(url), 'http://localhost:4455/').pathname;
    requests.push(path);
    const route = routes[path];
    if (!route) throw new Error(`no stub for ${path}`);
    return route(url, opts);
  });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export * as board from './src/client/task-board.js';
      export * as dialogFocus from './src/client/dialog-focus.js';
      export { t, setLocale } from './src/client/i18n.js';`, resolveDir: root },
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

beforeEach(() => {
  // (TPT9485) A wizard a failed test left open still holds its dialog-focus layer, which would make
  // the next test's board inert: close it the way a user would first. (TPT9489) So does the
  // single-card import modal.
  for (let i = 0; i < 4 && document.querySelector('.trello-wizard-overlay, .gmail-wizard-overlay, .trello-import-modal-overlay'); i++) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }
  routes = {};
  requests = [];
  spawned = [];
  spawnResult = 'obj-new-1';
  document.body.innerHTML = '';
  window.TipTask = { chatUI: { spawnObjectiveTab: (prompt, opts) => { spawned.push({ prompt, opts }); return spawnResult; } } };
});

async function openTrello(cards) {
  routes['/api/trello/board-association'] = () => reply({ association: { trello_board_id: 'board-1' } });
  routes['/api/trello/cards-list'] = typeof cards === 'function' ? cards : () => reply(cards);
  await api.board.openTrelloWizard();
  await flush();
}

async function openGmail(threads) {
  routes['/api/gmail/status'] = () => reply({ connected: true });
  routes['/api/gmail/threads'] = typeof threads === 'function' ? threads : () => reply(threads);
  await api.board.openGmailWizard();
  await flush();
}

const card = (id, name, desc = `${name} body`) => ({ id, name, desc, checklists: [], attachments: [] });
const thread = (id, subject, body = `${subject} body`) => ({
  id, subject, messages: [{ from: 'ana@example.com', date: 'Mon, 30 Nov 2026', body }],
});

// The failed and empty lists a pick never reaches: the button must stay off over each of them.
const UNPICKABLE = {
  empty: () => reply([]),
  'failed (HTTP 500)': () => reply({ error: 'upstream' }, 500),
  'failed (network)': () => Promise.reject(new Error('offline')),
};

test('Trello card step: Cancel in reach, "Use as Objective" off until the picked card\'s preview loads', async () => {
  await openTrello([card('c1', 'Card one'), card('c2', 'Card two')]);
  const row = $('#tw-actions');
  const use = $('#tw-use-objective-btn');
  assert.equal(row.hidden, false, 'the action row shows on the card step');
  assert.ok(row.querySelector('.btn-trello-cancel'), 'Cancel sits in the row');
  assert.equal(use.disabled, true, 'nothing is picked yet');
  use.click();
  await flush();
  assert.equal(spawned.length, 0, 'a click before a pick does nothing');

  const detail = deferred();
  routes['/api/trello/cards/c1'] = () => detail.promise;
  $('.trello-wizard-card-item[data-id="c1"]').click();
  await flush();
  assert.equal(use.disabled, true, 'still off while the card loads');
  assert.equal($('#tw-preview').hidden, true);

  detail.resolve(reply(card('c1', 'Card one', 'First card body')));
  await flush();
  assert.equal($('#tw-preview').hidden, false, 'the preview shows');
  assert.equal(use.disabled, false, 'the preview loaded: ready');

  routes['/api/trello/cards/c1/images'] = () => reply({ images: [] });
  use.click();
  await flush();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /^### Card one\n\nFirst card body/);
  assert.deepEqual(spawned[0].opts, { title: 'Card one' });
  assert.equal($('.trello-wizard-overlay'), null, 'the wizard closed');
});

test('Trello card step: empty and failed lists keep "Use as Objective" off, and Cancel closes', async () => {
  for (const [label, cards] of Object.entries(UNPICKABLE)) {
    await openTrello(cards);
    assert.equal($('#tw-actions').hidden, false, `${label}: the action row shows`);
    assert.equal($('#tw-use-objective-btn').disabled, true, `${label}: nothing to use`);
    $('#tw-actions .btn-trello-cancel').click();
    assert.equal($('.trello-wizard-overlay'), null, `${label}: Cancel closes the wizard`);
  }
});

test('Trello card step: a card reply that lands after a later pick is dropped', async () => {
  await openTrello([card('a', 'Alpha'), card('b', 'Beta')]);
  const use = $('#tw-use-objective-btn');
  let first = deferred();
  let second = deferred();
  routes['/api/trello/cards/a'] = () => first.promise;
  routes['/api/trello/cards/b'] = () => second.promise;

  // The earlier pick answers first: it must not switch the button on for the later one.
  $('[data-id="a"]').click(); await flush();
  $('[data-id="b"]').click(); await flush();
  first.resolve(reply(card('a', 'Alpha')));
  await flush();
  assert.equal(use.disabled, true, 'Beta is still loading');
  assert.equal($('#tw-preview').hidden, true, 'no Alpha preview under the Beta pick');
  second.resolve(reply(card('b', 'Beta')));
  await flush();
  assert.equal(use.disabled, false);
  assert.match($('#tw-preview').textContent, /Beta body/);

  // The earlier pick answers last: Beta's preview stays, and so does what the button loads.
  first = deferred();
  second = deferred();
  $('[data-id="a"]').click(); await flush();
  $('[data-id="b"]').click(); await flush();
  second.resolve(reply(card('b', 'Beta')));
  await flush();
  first.resolve(reply({ error: 'card_not_found' }, 404));
  await flush();
  assert.match($('#tw-preview').textContent, /Beta body/);
  assert.equal(use.disabled, false);
  assert.ok(!$('.trello-wizard-error') || $('.trello-wizard-error').hidden, 'no error for a card no longer picked');

  routes['/api/trello/cards/b/images'] = () => reply({ images: [] });
  use.click();
  await flush();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /^### Beta\n\nBeta body$/);
});

test('Trello card step: "Use as Objective" is busy while the card\'s images upload', async () => {
  await openTrello([card('c1', 'Card one'), card('c2', 'Card two')]);
  const use = $('#tw-use-objective-btn');
  routes['/api/trello/cards/c1'] = () => reply(card('c1', 'Card one'));
  $('[data-id="c1"]').click();
  await flush();

  const upload = deferred();
  routes['/api/trello/cards/c1/images'] = () => upload.promise;
  use.click();
  use.click();
  await flush();
  assert.equal(use.disabled, true, 'busy during the upload');
  assert.equal(use.textContent, api.t('trello.importing'));
  assert.equal(requests.filter((p) => p.endsWith('/images')).length, 1, 'one upload for two clicks');

  $('[data-id="c2"]').click();
  await flush();
  assert.equal(requests.includes('/api/trello/cards/c2'), false, 'the list waits for the import');

  upload.resolve(reply({ images: [{ name: 'shot.png', url: 'https://api.example.test/api/projects/2/images/9' }] }));
  await flush();
  assert.equal(spawned.length, 1, 'one Objective tab');
  assert.match(spawned[0].prompt, /!\[shot\.png\]\(https:\/\/api\.example\.test\/api\/projects\/2\/images\/9\)$/);
  assert.equal($('.trello-wizard-overlay'), null);
});

test('Trello card step: Cancel during the upload wins, and a full tab bar leaves the button ready again', async () => {
  await openTrello([card('c1', 'Card one')]);
  routes['/api/trello/cards/c1'] = () => reply(card('c1', 'Card one'));
  $('[data-id="c1"]').click();
  await flush();
  const upload = deferred();
  routes['/api/trello/cards/c1/images'] = () => upload.promise;
  $('#tw-use-objective-btn').click();
  await flush();
  $('#tw-actions .btn-trello-cancel').click();
  assert.equal($('.trello-wizard-overlay'), null, 'Cancel closes the wizard mid-upload');
  upload.resolve(reply({ images: [] }));
  await flush();
  assert.equal(spawned.length, 0, 'no Objective tab after Cancel');

  spawnResult = null; // spawnObjectiveTab() answers null when every tab is taken
  await openTrello([card('c1', 'Card one')]);
  const use = $('#tw-use-objective-btn');
  $('[data-id="c1"]').click();
  await flush();
  routes['/api/trello/cards/c1/images'] = () => reply({ images: [] });
  use.click();
  await flush();
  assert.equal(spawned.length, 1, 'the tab was asked for');
  assert.ok($('.trello-wizard-overlay'), 'the wizard stays open');
  assert.equal(use.disabled, false, 'ready for another try');
  assert.equal(use.textContent, api.t('btn.useAsObjective'));
  $('#tw-actions .btn-trello-cancel').click();
});

test('Gmail search step: Cancel in reach, "Use as Objective" off until the picked thread\'s preview loads', async () => {
  await openGmail([{ id: 't1', subject: 'Quarterly plan', from: 'ana@example.com' }, { id: 't2', subject: 'Invoice' }]);
  const row = $('#gw-actions');
  const use = $('#gw-use-objective-btn');
  assert.equal(row.hidden, false, 'the action row shows on the search step');
  assert.ok(row.querySelector('.btn-trello-cancel'), 'Cancel sits in the row');
  assert.equal(use.disabled, true, 'nothing is picked yet');
  use.click();
  await flush();
  assert.equal(spawned.length, 0, 'a click before a pick does nothing');

  const detail = deferred();
  routes['/api/gmail/threads/t1'] = () => detail.promise;
  $('.gmail-wizard-thread-item[data-id="t1"]').click();
  await flush();
  assert.equal(use.disabled, true, 'still off while the thread loads');
  detail.resolve(reply(thread('t1', 'Quarterly plan', 'Numbers attached')));
  await flush();
  assert.equal($('#gw-preview').hidden, false, 'the preview shows');
  assert.equal(use.disabled, false, 'the preview loaded: ready');

  use.click();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /^### Quarterly plan\n\n\*\*From:\*\* ana@example\.com · Mon, 30 Nov 2026\n\nNumbers attached$/);
  assert.deepEqual(spawned[0].opts, { title: 'Quarterly plan' });
  assert.equal($('.gmail-wizard-overlay'), null, 'the wizard closed');
});

test('Gmail search step: empty, failed and not-connected lists keep "Use as Objective" off', async () => {
  const lists = { ...UNPICKABLE, 'not connected': () => reply({ error: 'not_connected' }, 400) };
  for (const [label, threads] of Object.entries(lists)) {
    await openGmail(threads);
    assert.equal($('#gw-actions').hidden, false, `${label}: the action row shows`);
    assert.equal($('#gw-use-objective-btn').disabled, true, `${label}: nothing to use`);
    $('#gw-actions .btn-trello-cancel').click();
    assert.equal($('.gmail-wizard-overlay'), null, `${label}: Cancel closes the wizard`);
  }
});

test('Gmail search step: a thread reply that lands after a later pick is dropped', async () => {
  await openGmail([{ id: 'a', subject: 'Alpha' }, { id: 'b', subject: 'Beta' }]);
  const use = $('#gw-use-objective-btn');
  const first = deferred();
  const second = deferred();
  routes['/api/gmail/threads/a'] = () => first.promise;
  routes['/api/gmail/threads/b'] = () => second.promise;
  $('[data-id="a"]').click(); await flush();
  $('[data-id="b"]').click(); await flush();
  first.resolve(reply(thread('a', 'Alpha')));
  await flush();
  assert.equal(use.disabled, true, 'Beta is still loading');
  assert.equal($('#gw-preview').hidden, true, 'no Alpha preview under the Beta pick');
  second.resolve(reply(thread('b', 'Beta')));
  await flush();
  assert.equal(use.disabled, false);
  assert.match($('#gw-preview').textContent, /Beta body/);
  use.click();
  assert.match(spawned[0].prompt, /^### Beta\n\n/);
});

test('rows the flows never hide stay in place: Trello board step, Gmail connect step, setup notice', async () => {
  routes['/api/trello/board-association'] = () => reply({});
  routes['/api/trello/workspaces'] = () => reply([{ id: 'w1', name: 'Team' }]);
  await api.board.openTrelloWizard();
  await flush();
  assert.equal($('.trello-wizard-body .trello-import-actions').hidden, false, 'board step');
  assert.equal($('#tw-board-confirm').disabled, true, 'Continue waits for a board');
  $('.trello-wizard-body .btn-trello-cancel').click();

  routes = { '/api/gmail/status': () => reply({ connected: false }) };
  await api.board.openGmailWizard();
  await flush();
  assert.equal($('.gmail-wizard-body .trello-import-actions').hidden, false, 'connect step');
  $('.gmail-wizard-body .btn-trello-cancel').click();

  await openTrello(() => reply({ error: 'trello_not_configured', missing: ['TRELLO_API_KEY'] }, 503));
  assert.equal($('.trello-wizard-body .trello-import-actions').hidden, false, 'setup notice');
  $('.trello-wizard-body .btn-trello-cancel').click();
  assert.equal($('.trello-wizard-overlay'), null);
});

test('single-card import modal: its action row stays hidden until a card is fetched', async () => {
  routes['/api/trello/cards/abc123'] = () => reply(card('abc123', 'Fetched card'));
  api.board.showTrelloImportModal('TPT1');
  const row = $('.trello-import-modal .trello-import-actions');
  assert.equal(row.hidden, true, 'no import before a fetch');
  $('.trello-card-url-input').value = 'https://trello.com/c/abc123/fetched-card';
  $('.btn-trello-fetch').click();
  await flush();
  assert.equal(row.hidden, false, 'the fetched card can be imported');
  row.querySelector('.btn-trello-cancel').click();
  assert.equal($('.trello-import-modal-overlay'), null);
});

// ── (TPT9478) The card and thread lists from the keyboard ──
// Each list is a single-select listbox. One row is in the Tab order: the picked row, else the
// first. ArrowDown in the search field enters the list; ArrowDown, ArrowUp, Home and End move
// between rows, and ArrowUp on the first row goes back to the search field. Moving picks nothing:
// Enter or Space picks the focused row through the click's own path (the same request, preview and
// button state). A re-render (the Trello filter, a Gmail search reply) puts focus back on the row of
// the same id, or in the search field when that row is gone, never on a removed node.

const keydown = (el, key, init = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};
// A failing assert.equal on two happy-dom nodes hangs in util.inspect: compare identity as a boolean.
const focused = (el) => !!el && document.activeElement === el;
const optionRows = (list) => [...document.querySelectorAll(`${list} [role="listbox"] > [role="option"]`)];
const tabStops = (list) => optionRows(list).map((row) => row.tabIndex);
const picks = (list) => optionRows(list).map((row) => row.getAttribute('aria-selected'));

test('Trello card step: the keyboard reaches the cards, moves through them and picks one', async () => {
  await openTrello([card('c1', 'Card one'), card('c2', 'Card two'), card('c3', 'Card three')]);
  const search = $('.trello-wizard-search');
  const listbox = $('#tw-card-list [role="listbox"]');
  assert.ok(listbox, 'the cards sit in a listbox');
  assert.equal(listbox.getAttribute('aria-label'), api.t('trello.cardListLabel'));
  let rows = optionRows('#tw-card-list');
  assert.deepEqual(rows.map((row) => row.dataset.id), ['c1', 'c2', 'c3'], 'every card is an option');
  assert.ok(rows.every((row) => row.classList.contains('trello-wizard-card-item')), 'the options keep the row look');
  assert.deepEqual(picks('#tw-card-list'), ['false', 'false', 'false']);
  assert.deepEqual(tabStops('#tw-card-list'), [0, -1, -1], 'one row in the Tab order: the first, before a pick');
  assert.equal(focused(search), true, 'the card step opens with focus in its search field');

  assert.equal(keydown(search, 'ArrowDown').defaultPrevented, true);
  assert.equal(focused(rows[0]), true, 'ArrowDown in the search field enters the list');
  keydown(rows[0], 'ArrowDown');
  assert.equal(focused(rows[1]), true, 'ArrowDown moves to the next card');
  keydown(rows[1], 'End');
  assert.equal(focused(rows[2]), true, 'End moves to the last card');
  keydown(rows[2], 'ArrowDown');
  assert.equal(focused(rows[2]), true, 'ArrowDown stays on the last card');
  keydown(rows[2], 'Home');
  assert.equal(focused(rows[0]), true, 'Home moves to the first card');
  keydown(rows[0], 'ArrowUp');
  assert.equal(focused(search), true, 'ArrowUp on the first card goes back to the search field');
  keydown(search, 'ArrowDown');
  keydown(rows[0], 'ArrowDown');
  assert.deepEqual(tabStops('#tw-card-list'), [-1, 0, -1], 'the Tab stop follows the focus');
  assert.equal(requests.some((p) => p.startsWith('/api/trello/cards/')), false, 'moving the focus picks nothing');

  const detail = deferred();
  routes['/api/trello/cards/c2'] = () => detail.promise;
  assert.equal(keydown(rows[1], 'Enter').defaultPrevented, true);
  await flush();
  assert.deepEqual(picks('#tw-card-list'), ['false', 'true', 'false'], 'Enter picks the focused card');
  assert.ok(rows[1].classList.contains('selected'), 'the picked card shows as picked');
  assert.equal($('#tw-use-objective-btn').disabled, true, 'still off while the card loads');
  detail.resolve(reply(card('c2', 'Card two', 'Second card body')));
  await flush();
  assert.match($('#tw-preview').textContent, /Second card body/);
  assert.equal($('#tw-use-objective-btn').disabled, false, 'the preview loaded: ready');
  keydown(rows[1], 'Enter', { repeat: true });
  await flush();
  assert.equal(requests.filter((p) => p === '/api/trello/cards/c2').length, 1, 'a held Enter picks once');

  routes['/api/trello/cards/c3'] = () => reply(card('c3', 'Card three', 'Third card body'));
  keydown(rows[1], 'ArrowDown');
  assert.equal(keydown(rows[2], ' ').defaultPrevented, true, 'Space does not scroll the list');
  await flush();
  assert.deepEqual(picks('#tw-card-list'), ['false', 'false', 'true'], 'Space picks the focused card');
  assert.deepEqual(tabStops('#tw-card-list'), [-1, -1, 0]);
  assert.match($('#tw-preview').textContent, /Third card body/);
  assert.equal($('#tw-use-objective-btn').disabled, false);

  // The filter re-renders the list: focus stays on the card of the same id, still picked…
  search.value = 'three';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  rows = optionRows('#tw-card-list');
  assert.deepEqual(rows.map((row) => row.dataset.id), ['c3']);
  assert.equal(focused(rows[0]), true, 'focus stays on the card it was on');
  assert.deepEqual(picks('#tw-card-list'), ['true'], 'the picked card stays picked');
  assert.deepEqual(tabStops('#tw-card-list'), [0]);
  // …and moves to the search field when the filter drops that card, or every card.
  search.value = 'one';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(focused(search), true, 'focus moves to the search field, not a removed card');
  assert.deepEqual(tabStops('#tw-card-list'), [0], 'with no picked card on screen the first card is the Tab stop');
  keydown(search, 'ArrowDown');
  search.value = 'nothing like it';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(focused(search), true, 'an empty filter result leaves focus in the search field');
  assert.equal(keydown(search, 'ArrowDown').defaultPrevented, false, 'no card to enter');
  search.value = '';
  search.dispatchEvent(new Event('input', { bubbles: true }));
  assert.deepEqual(picks('#tw-card-list'), ['false', 'false', 'true'], 'clearing the filter shows the pick again');
  assert.deepEqual(tabStops('#tw-card-list'), [-1, -1, 0], 'the picked card is the Tab stop');

  // "Use as Objective" opens the Objective tab for the card picked from the keyboard.
  routes['/api/trello/cards/c3/images'] = () => reply({ images: [] });
  $('#tw-use-objective-btn').click();
  await flush();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /^### Card three\n\nThird card body/);
  assert.equal($('.trello-wizard-overlay'), null, 'the wizard closed');
});

test('Gmail search step: the keyboard picks a thread, and a search reply never strands focus', async (t) => {
  await openGmail([{ id: 't1', subject: 'Alpha' }, { id: 't2', subject: 'Beta' }, { id: 't3', subject: 'Gamma' }]);
  const search = $('.gmail-wizard-search');
  const listbox = $('#gw-thread-list [role="listbox"]');
  assert.ok(listbox, 'the threads sit in a listbox');
  assert.equal(listbox.getAttribute('aria-label'), api.t('gmail.threadListLabel'));
  let rows = optionRows('#gw-thread-list');
  assert.deepEqual(rows.map((row) => row.dataset.id), ['t1', 't2', 't3'], 'every thread is an option');
  assert.ok(rows.every((row) => row.classList.contains('gmail-wizard-thread-item')), 'the options keep the row look');
  assert.deepEqual(picks('#gw-thread-list'), ['false', 'false', 'false']);
  assert.deepEqual(tabStops('#gw-thread-list'), [0, -1, -1]);
  assert.equal(focused(search), true, 'the search step opens with focus in its search field');

  keydown(search, 'ArrowDown');
  keydown(rows[0], 'ArrowDown');
  assert.equal(focused(rows[1]), true, 'ArrowDown moves to the next thread');
  const detail = deferred();
  routes['/api/gmail/threads/t2'] = () => detail.promise;
  assert.equal(keydown(rows[1], 'Enter').defaultPrevented, true);
  await flush();
  assert.deepEqual(picks('#gw-thread-list'), ['false', 'true', 'false'], 'Enter picks the focused thread');
  assert.equal($('#gw-use-objective-btn').disabled, true, 'still off while the thread loads');
  detail.resolve(reply(thread('t2', 'Beta', 'Beta numbers')));
  await flush();
  assert.match($('#gw-preview').textContent, /Beta numbers/);
  assert.equal($('#gw-use-objective-btn').disabled, false, 'the preview loaded: ready');

  // Search replies re-render the list (the 300 ms debounce runs on a mocked clock).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const searchFor = async (q, route) => {
    routes['/api/gmail/threads'] = route;
    search.value = q;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    t.mock.timers.tick(300);
    await flush();
  };
  // Focus on the picked thread: a reply that still lists it keeps focus there, and the pick.
  await searchFor('beta', () => reply([{ id: 't0', subject: 'Before' }, { id: 't2', subject: 'Beta' }]));
  rows = optionRows('#gw-thread-list');
  assert.deepEqual(rows.map((row) => row.dataset.id), ['t0', 't2']);
  assert.equal(focused(rows[1]), true, 'focus stays on the thread it was on');
  assert.deepEqual(picks('#gw-thread-list'), ['false', 'true'], 'the picked thread stays picked');
  assert.deepEqual(tabStops('#gw-thread-list'), [-1, 0]);
  // A reply without it, an empty one, a failed one and a not-connected one: the search field.
  const replies = {
    'a reply without that thread': () => reply([{ id: 't9', subject: 'Other' }]),
    'an empty reply': () => reply([]),
    'a failed reply': () => reply({ error: 'upstream' }, 500),
    'a failed request': () => Promise.reject(new Error('offline')),
    'a not-connected reply': () => reply({ error: 'not_connected' }, 400),
  };
  for (const [label, route] of Object.entries(replies)) {
    await searchFor('a', () => reply([{ id: 't1', subject: 'Alpha' }, { id: 't2', subject: 'Beta' }]));
    keydown(search, 'ArrowDown');
    assert.equal(focused(optionRows('#gw-thread-list')[1]), true, `${label}: focus enters on the picked thread`);
    await searchFor('zz', route);
    assert.equal(focused(search), true, `${label}: focus moves to the search field, not a removed thread`);
  }
  // A reply that lands while focus sits in the search field leaves it there.
  await searchFor('a', () => reply([{ id: 't1', subject: 'Alpha' }, { id: 't3', subject: 'Gamma' }]));
  assert.equal(focused(search), true, 'focus stays in the search field');
  assert.deepEqual(tabStops('#gw-thread-list'), [0, -1], 'with no picked thread on screen the first is the Tab stop');

  // Space picks too, and "Use as Objective" opens the Objective tab for that thread.
  routes['/api/gmail/threads/t3'] = () => reply(thread('t3', 'Gamma', 'Gamma notes'));
  keydown(search, 'ArrowDown');
  rows = optionRows('#gw-thread-list');
  keydown(rows[0], 'End');
  assert.equal(keydown(rows[1], ' ').defaultPrevented, true, 'Space does not scroll the list');
  await flush();
  assert.deepEqual(picks('#gw-thread-list'), ['false', 'true'], 'Space picks the focused thread');
  assert.equal($('#gw-use-objective-btn').disabled, false);
  $('#gw-use-objective-btn').click();
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].prompt, /^### Gamma\n\n\*\*From:\*\* ana@example\.com · Mon, 30 Nov 2026\n\nGamma notes$/);
  assert.equal($('.gmail-wizard-overlay'), null, 'the wizard closed');
});

// ── (TPT9485) The wizards are modal dialogs ──
// Each wizard's modal is a role="dialog" aria-modal="true" named by the heading of the step on
// screen (aria-labelledby its id; on a screen without one, aria-label's wizard title). While a
// wizard is up its overlay is a dialog-focus.js layer: Tab and Shift+Tab wrap inside it, the board
// behind it is inert, every step opens with focus on its own control (the modal itself during the
// opening check), and every way out hands focus back to the control that opened the wizard. A
// board control and the Import… button that opens the wizard sit behind the overlay.

function openerOnBoard() {
  document.body.innerHTML = '<main id="board"><button id="board-control">Board control</button>'
    + '<button id="opener">Import…</button></main>';
  const opener = $('#opener');
  opener.focus();
  return opener;
}

// The dialog's accessible name: the heading its aria-labelledby names, else (no such element on
// screen) its aria-label.
function nameOf(modal) {
  const heading = document.getElementById(modal.getAttribute('aria-labelledby') || '');
  return heading && modal.contains(heading) ? heading.textContent.trim() : modal.getAttribute('aria-label');
}

function assertDialog(modal, titleId, title) {
  assert.equal(modal.getAttribute('role'), 'dialog');
  assert.equal(modal.getAttribute('aria-modal'), 'true');
  assert.equal(modal.getAttribute('aria-labelledby'), titleId);
  assert.equal(modal.getAttribute('aria-label'), title, 'the fallback name is the wizard title');
}

const inside = (selector) => !!document.querySelector(selector)?.contains(document.activeElement);

test('Trello wizard is a modal dialog: Tab from "Use as Objective" wraps to ×, the board is inert, Escape hands focus back', async () => {
  const opener = openerOnBoard();
  routes['/api/trello/board-association'] = () => reply({ association: { trello_board_id: 'board-1' } });
  routes['/api/trello/cards-list'] = () => reply([card('c1', 'Card one'), card('c2', 'Card two')]);
  const opening = api.board.openTrelloWizard();
  const modal = $('.trello-wizard-modal');
  assertDialog(modal, 'tw-title', api.t('modal.trelloImportTitle'));
  assert.equal(focused(modal), true, 'the opening check holds focus on the dialog itself');
  assert.equal(nameOf(modal), api.t('modal.trelloImportTitle'), 'no heading yet: named by the wizard title');
  assert.equal($('#board').inert, true, 'the board behind the overlay is inert');
  assert.equal($('.trello-wizard-overlay').inert, false);
  await opening;
  await flush();
  assert.equal(focused($('.trello-wizard-search')), true, 'the card step opens on its search field');
  assert.equal(nameOf(modal), api.t('modal.trelloImportTitle'), 'named by the card step heading');

  routes['/api/trello/cards/c1'] = () => reply(card('c1', 'Card one'));
  $('[data-id="c1"]').click();
  await flush();
  const use = $('#tw-use-objective-btn');
  const x = $('.trello-wizard-body .trello-wizard-close');
  assert.equal(use.disabled, false);
  use.focus();
  assert.equal(keydown(use, 'Tab').defaultPrevented, true, 'Tab from the last control is kept in the wizard');
  assert.equal(focused(x), true, 'Tab from "Use as Objective" wraps to ×');
  assert.equal(keydown(x, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(focused(use), true, 'Shift+Tab from × wraps to the last control');
  x.focus();
  assert.equal(keydown(x, 'Tab').defaultPrevented, false, 'a Tab between the wizard\'s own controls is left to the browser');
  $('#board-control').focus();
  assert.equal(inside('.trello-wizard-overlay'), true, 'focus that lands behind the overlay comes back into the wizard');

  const event = keydown(document.activeElement, 'Escape');
  assert.equal(event.defaultPrevented, true);
  assert.equal($('.trello-wizard-overlay'), null, 'Escape closes the wizard');
  assert.notEqual($('#board').inert, true, 'the board is live again');
  assert.equal(focused(opener), true, 'focus is back on the control that opened the wizard');
});

test('Trello wizard: the board step, the card step after Continue and a setup notice each open with focus on their control', async () => {
  const opener = openerOnBoard();
  routes['/api/trello/board-association'] = (url, opts) => reply(opts.method === 'POST' ? { ok: true } : {});
  routes['/api/trello/workspaces'] = () => reply([{ id: 'w1', name: 'Team' }]);
  routes['/api/trello/boards'] = () => reply([{ id: 'b1', name: 'Roadmap' }]);
  routes['/api/trello/cards-list'] = () => reply([card('c1', 'Card one')]);
  await api.board.openTrelloWizard();
  await flush();
  const modal = $('.trello-wizard-modal');
  const workspace = $('#tw-workspace-select');
  assert.equal(focused(workspace), true, 'the board step opens on its workspace select');
  assert.equal(nameOf(modal), api.t('trello.selectBoard'), 'named by the board step heading');
  for (const [id, key] of [['tw-workspace-select', 'trello.workspace'], ['tw-board-select', 'trello.board']]) {
    assert.equal($(`label[for="${id}"]`)?.textContent, api.t(key), `#${id} is named by its label`);
  }
  // Continue is still off, so Cancel is the last control.
  const cancel = $('.trello-wizard-body .btn-trello-cancel');
  cancel.focus();
  keydown(cancel, 'Tab');
  assert.equal(focused($('.trello-wizard-body .trello-wizard-close')), true, 'Tab from Cancel wraps to ×');
  keydown(document.activeElement, 'Tab', { shiftKey: true });
  assert.equal(focused(cancel), true, 'Shift+Tab from × wraps to Cancel');

  workspace.value = 'w1';
  workspace.dispatchEvent(new Event('change'));
  await flush();
  const boardSelect = $('#tw-board-select');
  boardSelect.value = 'b1';
  boardSelect.dispatchEvent(new Event('change'));
  const confirm = $('#tw-board-confirm');
  confirm.focus();
  confirm.click();
  await flush();
  assert.equal(focused($('.trello-wizard-search')), true, 'Continue: the card step opens on its search field, not the removed button');
  assert.equal(nameOf(modal), api.t('modal.trelloImportTitle'));

  // A setup notice that replaces the step after a pick: focus leaves the removed card for Close.
  routes['/api/trello/cards/c1'] = () => reply({ error: 'trello_not_configured', missing: ['TRELLO_API_KEY'] }, 503);
  keydown($('.trello-wizard-search'), 'ArrowDown');
  keydown($('[data-id="c1"]'), 'Enter');
  await flush();
  const close = $('.trello-wizard-body .btn-trello-cancel');
  assert.equal(close.textContent, api.t('btn.close'));
  assert.equal(focused(close), true, 'the setup notice opens on its Close button');
  assert.equal(nameOf(modal), api.t('integration.notConfiguredTitle', { service: 'Trello' }), 'named by the notice heading');
  close.click();
  assert.equal(focused(opener), true, 'Close hands focus back to the opener');
});

test('Gmail wizard: the connect step, its setup notice and the status error each open with focus inside the dialog', async () => {
  let opener = openerOnBoard();
  routes['/api/gmail/status'] = () => reply({ connected: false });
  const opening = api.board.openGmailWizard();
  let modal = $('.gmail-wizard-modal');
  assertDialog(modal, 'gw-title', api.t('gmail.importTitle'));
  assert.equal(focused(modal), true, 'the connection check holds focus on the dialog itself');
  assert.equal($('#board').inert, true, 'the board behind the overlay is inert');
  await opening;
  await flush();
  const connect = $('#gw-connect-btn');
  assert.equal(focused(connect), true, 'the connect step opens on Connect Gmail');
  assert.equal(nameOf(modal), api.t('gmail.connectTitle'), 'named by the connect step heading');
  assert.equal(keydown(connect, 'Tab').defaultPrevented, true);
  assert.equal(focused($('.gmail-wizard-body .trello-wizard-close')), true, 'Tab from Connect Gmail wraps to ×');
  keydown(document.activeElement, 'Tab', { shiftKey: true });
  assert.equal(focused(connect), true, 'Shift+Tab from × wraps to Connect Gmail');

  routes['/api/gmail/auth/initiate'] = () => reply({ error: 'gmail_not_configured', missing: ['GMAIL_CLIENT_ID'] }, 503);
  connect.click();
  await flush();
  const close = $('.gmail-wizard-body .btn-trello-cancel');
  assert.equal(focused(close), true, 'the setup notice opens on its Close button');
  assert.equal(nameOf(modal), api.t('integration.notConfiguredTitle', { service: 'Gmail' }));
  keydown(close, 'Escape');
  assert.equal($('.gmail-wizard-overlay'), null, 'Escape closes the wizard');
  assert.equal(focused(opener), true, 'focus is back on the opener');

  // The status check fails: the error screen has no heading, so the wizard title names the dialog.
  opener = openerOnBoard();
  routes = { '/api/gmail/status': () => Promise.reject(new Error('offline')) };
  await api.board.openGmailWizard();
  await flush();
  modal = $('.gmail-wizard-modal');
  const closeError = $('.gmail-wizard-body .btn-trello-cancel');
  assert.equal(focused(closeError), true, 'the status error opens on its Close button');
  assert.equal(document.getElementById('gw-title'), null, 'that screen has no heading');
  assert.equal(nameOf(modal), api.t('gmail.importTitle'));
  closeError.click();
  assert.equal(focused(opener), true);
});

test('Gmail search step: Tab from "Use as Objective" wraps to × and Shift+Tab back, inside the wizard', async () => {
  const opener = openerOnBoard();
  await openGmail([{ id: 't1', subject: 'Alpha' }]);
  const modal = $('.gmail-wizard-modal');
  assert.equal(focused($('.gmail-wizard-search')), true, 'the search step opens on its search field');
  assert.equal(nameOf(modal), api.t('gmail.importTitle'));
  routes['/api/gmail/threads/t1'] = () => reply(thread('t1', 'Alpha'));
  $('[data-id="t1"]').click();
  await flush();
  const use = $('#gw-use-objective-btn');
  const x = $('.gmail-wizard-body .trello-wizard-close');
  use.focus();
  assert.equal(keydown(use, 'Tab').defaultPrevented, true);
  assert.equal(focused(x), true, 'Tab from "Use as Objective" wraps to ×');
  assert.equal(keydown(x, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(focused(use), true, 'Shift+Tab from × wraps to the last control');
  assert.equal($('#board').inert, true);
  use.click();
  assert.equal($('.gmail-wizard-overlay'), null, 'the wizard closed');
  assert.notEqual($('#board').inert, true, 'the board is live again');
  assert.equal(focused(opener), true, 'no composer on this page: focus is back on the opener');
});

test('every way out of a wizard hands focus back to the control that opened it', async () => {
  const ways = {
    '×': (kind) => $(`.${kind}-wizard-body .trello-wizard-close`).click(),
    Cancel: (kind) => $(`.${kind}-wizard-body .btn-trello-cancel`).click(),
    backdrop: (kind) => $(`.${kind}-wizard-overlay`).click(),
    Escape: () => keydown(document.activeElement, 'Escape'),
  };
  for (const kind of ['trello', 'gmail']) {
    for (const [label, leave] of Object.entries(ways)) {
      const opener = openerOnBoard();
      if (kind === 'trello') await openTrello([card('c1', 'Card one')]);
      else await openGmail([{ id: 't1', subject: 'Alpha' }]);
      assert.equal(inside(`.${kind}-wizard-overlay`), true, `${kind}, ${label}: focus is in the wizard`);
      leave(kind);
      assert.equal($(`.${kind}-wizard-overlay`), null, `${kind}, ${label}: the wizard closed`);
      assert.notEqual($('#board').inert, true, `${kind}, ${label}: the board is live again`);
      assert.equal(focused(opener), true, `${kind}, ${label}: focus is back on the opener`);
    }
  }
});

test('Escape belongs to the wizard on top: no surface under it sees the key, and a layer above it keeps it', async () => {
  const opener = openerOnBoard();
  const under = [];
  const surfaceUnder = (e) => { if (e.key === 'Escape') under.push(e.target); }; // e.g. the task workspace's closer
  document.addEventListener('keydown', surfaceUnder);
  try {
    await openGmail([{ id: 't1', subject: 'Alpha' }]);
    const search = $('.gmail-wizard-search');
    document.body.insertAdjacentHTML('beforeend', '<div id="above"><button>Above</button></div>');
    const above = api.dialogFocus.activateDialogFocus({ root: $('#above') });
    keydown(document.activeElement, 'Escape');
    assert.ok($('.gmail-wizard-overlay'), 'a dialog stacked above the wizard keeps Escape from it');
    above.close();
    $('#above').remove();
    assert.equal(focused(search), true, 'closing that dialog gives focus back to the wizard');

    under.length = 0;
    keydown(search, 'Escape');
    assert.equal($('.gmail-wizard-overlay'), null, 'Escape closes the wizard');
    assert.equal(under.length, 0, 'the surface under the wizard never saw that Escape');
    assert.equal(focused(opener), true);
  } finally {
    document.removeEventListener('keydown', surfaceUnder);
  }
});

// ── The sheet: [hidden] must win over every class the import flows render hidden ──

function sliceFunction(source, signature) {
  const at = source.indexOf(signature);
  assert.ok(at >= 0, `${signature} not found in task-board.js`);
  const open = source.indexOf('{', source.indexOf(')', at));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(at, i + 1);
  }
  return assert.fail(`no body to slice for ${signature}`);
}

test('styles.css lets [hidden] win over every class the import flows render hidden', () => {
  const board = readFileSync(new URL('task-board.js', CLIENT), 'utf8');
  const css = readFileSync(new URL('styles.css', CLIENT), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(',').map((s) => s.trim()).filter(Boolean),
    body,
  }));
  const flows = ['export async function showTrelloImportModal(', 'export async function openTrelloWizard(',
    'export async function openGmailWizard('].map((signature) => sliceFunction(board, signature)).join('\n');

  // Every element the flows render with a bare `hidden` attribute, by its classes.
  const hiddenClasses = new Set();
  for (const [tag] of flows.matchAll(/<[a-z][\w-]*\s[^<>]*?\shidden(?=[\s>])[^<>]*>/g)) {
    const cls = tag.match(/\sclass="([^"]+)"/);
    if (cls) for (const name of cls[1].split(/\s+/)) hiddenClasses.add(`.${name}`);
  }
  assert.ok(hiddenClasses.has('.trello-import-actions'), 'the single-card modal still renders its action row hidden');
  assert.ok(hiddenClasses.has('.trello-import-preview'), 'the previews still render hidden');

  for (const target of hiddenClasses) {
    // A rule whose last compound is the class and that sets a display beats the UA [hidden] rule.
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        const last = selector.split(/[\s>+~]+/).pop();
        if (last !== target || !/(^|;|\s)display\s*:\s*(?!none)/.test(rule.body)) continue;
        const override = rules.some((r) => r.selectors.includes(`${selector}[hidden]`) && /display\s*:\s*none/.test(r.body));
        assert.ok(override, `${selector} sets display but has no ${selector}[hidden] { display: none } override`);
      }
    }
  }
  assert.ok(rules.some((r) => r.selectors.includes('.trello-import-actions') && /display\s*:\s*flex/.test(r.body)),
    'the action row keeps its flex layout');
});
