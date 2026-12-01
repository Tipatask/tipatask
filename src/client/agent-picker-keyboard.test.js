import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9493) The plain agent picker — renderAgentPicker() without `menu`: the New Task form's Agent
// field and the bulk agent start dialog (Start or a sprint's Play All when tasks have no agent) —
// works from the keyboard like the menu picker's rows (_wireAgentMenu()), without flyouts. Its list
// is a listbox of options, the current one selected; ArrowDown/ArrowUp on the trigger open it on
// the current agent (ArrowUp: the last), a keyboard click opens it the same way, the rows take
// roving focus with ArrowDown/ArrowUp/Home/End, Enter or Space picks, Escape closes it back to the
// trigger, and Tab closes it and lets focus move on. Inside the bulk start dialog (a dialog-focus
// layer) the rows stay reachable and Escape closes the list before the dialog. Real task-board.js
// bundle under happy-dom (board-overlay-dialogs.test.js's harness), fetch stubbed.

let window, scratch, api;
const globals = new Map();

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

// Settles the stubbed fetches and the dialog layer's MutationObserver; no wall-clock wait.
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) await new Promise((res) => setImmediate(res));
}

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

before(async () => {
  window = new Window({ url: 'http://localhost:4455/' });
  scratch = mkdtempSync(join(tmpdir(), 'tt-agent-picker-keyboard-'));
  for (const key of ['document', 'location', 'Element', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
  const observer = class { observe() {} unobserve() {} disconnect() {} };
  install('IntersectionObserver', observer);
  window.IntersectionObserver = observer;
  // The New Task form warms its project config, tags and members; none of them matters here.
  install('fetch', async () => ({ ok: true, status: 200, json: async () => ({}) }));
  // happy-dom gives every element a box. A browser lays out none for a hidden input or anything
  // not displayed, and the Tab orders (the Create modal's, a dialog layer's) and the Create
  // modal's test for an open popup read that: without it the picker's own value field would count
  // as a control, and the New Task form's closed tag list as an open popup that owns Escape.
  const boxes = window.Element.prototype.getClientRects;
  window.Element.prototype.getClientRects = function getClientRects() {
    for (let el = this; el; el = el.parentElement) {
      if (el.hidden || (el.tagName === 'INPUT' && el.type === 'hidden') || window.getComputedStyle(el).display === 'none') return [];
    }
    return boxes.call(this);
  };
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export * as board from './src/client/task-board.js';
      export * as objectiveModal from './src/client/objective-modal.js';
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

const keydown = (el, key, init = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};
// The pointer's click carries a click count; a keyboard click (Enter or Space on a button) has none.
const mouseClick = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
const keyboardClick = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));

// A failing assert.equal on two happy-dom nodes hangs in util.inspect: compare identity as a boolean.
const focused = (el) => !!el && document.activeElement === el;
const openList = () => $('.agent-picker-dropdown[data-portaled="1"]');
const focusedValue = () => (openList()?.contains(document.activeElement) ? document.activeElement.dataset.value : null);
const rowOf = (list, value) => list.querySelector(`.agent-picker-option[data-value="${value}"]`);

beforeEach(() => {
  // A list or dialog a failed test left open would hold the next one: close it the way a user would.
  for (let i = 0; i < 6 && (openList() || $('.bulk-agent-start-overlay')); i++) {
    keydown(document.activeElement || document.body, 'Escape');
  }
  api.objectiveModal.closeObjectiveModal({ restoreFocus: false });
  api.objectiveModal.configureObjectiveModal({});
  api.state.availableAgents = ['claude', 'codex'];
  api.state.objectiveProviders = [];
  api.state.manualTaskState = null;
  sessionStorage.clear();
  document.body.innerHTML = '';
});

test('a plain picker is a listbox: the trigger announces it, the rows are options and the current agent is selected', () => {
  document.body.innerHTML = api.board.renderAgentPicker('agentAssignee', 'codex', false, ['human', 'claude', 'codex']);
  const picker = $('.agent-picker');
  const trigger = picker.querySelector('.agent-picker-trigger');
  const list = picker.querySelector('.agent-picker-dropdown');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(list.getAttribute('role'), 'listbox');
  assert.equal(list.getAttribute('aria-label'), api.t('field.agent'), 'the list is named after the field');
  const rows = [...list.querySelectorAll('.agent-picker-option')];
  assert.deepEqual(rows.map((row) => row.dataset.value), ['', 'human', 'claude', 'codex']);
  for (const row of rows) {
    assert.equal(row.getAttribute('role'), 'option');
    assert.equal(row.getAttribute('tabindex'), '-1', 'rows take roving focus, outside the Tab order');
    assert.equal(row.getAttribute('aria-selected'), String(row.dataset.value === 'codex'));
  }

  api.board.initAgentPicker(picker);
  mouseClick(trigger);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true', 'open: the trigger says so');
  mouseClick(trigger);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  // A disabled picker opens nothing, so its trigger announces no list.
  document.body.innerHTML = api.board.renderAgentPicker('agentAssignee', 'codex', true, ['human', 'claude', 'codex']);
  assert.equal($('.agent-picker-trigger').hasAttribute('aria-haspopup'), false);
  assert.equal($('.agent-picker-trigger').hasAttribute('aria-expanded'), false);

  // The menu picker (the bulk bar, Task Edit) keeps its menu roles.
  document.body.innerHTML = api.board.renderAgentPicker('bulkAgent', 'claude', false, ['human', 'claude'], null, { menu: { models: {} } });
  assert.equal($('.agent-picker-trigger').getAttribute('aria-haspopup'), 'menu');
  assert.equal($('.agent-picker-dropdown').getAttribute('role'), 'menu');
  assert.deepEqual($$('.agent-picker-option').map((row) => [row.getAttribute('role'), row.getAttribute('aria-current'), row.hasAttribute('aria-selected')]),
    [['menuitem', null, false], ['menuitem', null, false], ['menuitem', 'true', false]]);
});

// The real New Task form in the real Create modal, as loadAndRender() mounts it:
// openObjectiveModal() + renderNewTaskForm() + attachNewTaskFormHandlers(). The modal runs its own
// Tab cycle and takes Escape, so the picker's keys meet the listeners they meet in the app.
function renderNewTaskForm() {
  document.body.innerHTML = '<main id="app"><button id="board-control">Board control</button></main>';
  const { body } = api.objectiveModal.openObjectiveModal({ mode: 'new_task' });
  body.innerHTML = api.board.renderNewTaskForm([], []);
  api.board.attachNewTaskFormHandlers(body.querySelector('#new-task-form'));
  return body.querySelector('#new-task-form .agent-picker[data-name="agentAssignee"]');
}

// The Create modal's Tab order: its controls in document order (objective-modal.js tabCycle()).
const TABBABLE = 'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]';
function createCycle() {
  return [...$('.objective-modal-panel').querySelectorAll(TABBABLE)].filter((el) => el.tabIndex >= 0 && !el.disabled
    && !el.closest('[hidden], [inert]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
}
const besideInCycle = (el, step) => createCycle()[createCycle().indexOf(el) + step];

test('New Task form: the Agent field picks an agent from the keyboard alone', async () => {
  const closes = [];
  api.objectiveModal.configureObjectiveModal({ onRequestClose: (reason) => closes.push(reason) });
  const picker = renderNewTaskForm();
  await flush();
  const trigger = picker.querySelector('.agent-picker-trigger');
  const field = () => picker.querySelector('input[type="hidden"]').value;
  const seen = [];
  const onDocumentKey = (e) => seen.push(e.key); // e.g. the board's type-to-filter
  document.addEventListener('keydown', onDocumentKey);
  try {
    trigger.focus();
    assert.equal(api.state.manualTaskState.agentAssignee, '', 'a fresh form starts unassigned');

    // ArrowDown on the trigger opens the list on the current agent.
    assert.equal(keydown(trigger, 'ArrowDown').defaultPrevented, true);
    const list = openList();
    assert.ok(list && list.parentElement === document.body, 'the open list sits on <body>');
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.deepEqual([...list.querySelectorAll('.agent-picker-option')].map((row) => row.dataset.value), ['', 'human', 'claude', 'codex', 'pi']);
    assert.equal(focusedValue(), '', 'focus is on the current agent (Unassigned)');

    // Roving focus: ArrowDown/ArrowUp step and wrap, Home/End jump.
    keydown(document.activeElement, 'ArrowDown');
    assert.equal(focusedValue(), 'human');
    keydown(document.activeElement, 'End');
    assert.equal(focusedValue(), 'pi');
    keydown(document.activeElement, 'ArrowDown');
    assert.equal(focusedValue(), '', 'ArrowDown on the last row wraps to the first');
    keydown(document.activeElement, 'ArrowUp');
    assert.equal(focusedValue(), 'pi', 'ArrowUp on the first row wraps to the last');
    keydown(document.activeElement, 'Home');
    assert.equal(focusedValue(), '');
    keydown(document.activeElement, 'ArrowDown');
    keydown(document.activeElement, 'ArrowDown');
    assert.equal(focusedValue(), 'claude');
    keydown(document.activeElement, 'x');
    assert.deepEqual(seen, [], 'every key stops at the list: nothing behind it sees one');

    // Enter picks the focused row through the click's own path.
    assert.equal(keydown(document.activeElement, 'Enter').defaultPrevented, true);
    assert.equal(openList(), null, 'the pick closes the list');
    assert.equal(focused(trigger), true, 'focus is back on the trigger');
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(api.state.manualTaskState.agentAssignee, 'claude', 'the draft takes the agent');
    assert.equal(field(), 'claude');
    assert.equal(trigger.querySelector('.agent-picker-label').textContent, 'Claude Code');
    assert.deepEqual([...picker.querySelectorAll('.agent-picker-option')].filter((row) => row.getAttribute('aria-selected') === 'true')
      .map((row) => row.dataset.value), ['claude'], 'the listbox selects the picked row');

    // ArrowUp on the trigger opens on the last row; Space picks.
    keydown(trigger, 'ArrowUp');
    assert.equal(focusedValue(), 'pi', 'ArrowUp opens the list on its last row');
    keydown(document.activeElement, 'ArrowUp');
    assert.equal(keydown(document.activeElement, ' ').defaultPrevented, true);
    assert.equal(api.state.manualTaskState.agentAssignee, 'codex', 'Space picks too');
    assert.equal(focused(trigger), true);

    // A keyboard click (Enter or Space on the trigger) opens it on the current agent.
    keyboardClick(trigger);
    assert.equal(focusedValue(), 'codex', 'a keyboard click opens on the current agent');

    // Escape closes the list back to the trigger, picks nothing and leaves the Create modal open;
    // with the list open on the trigger, Escape closes only the list too.
    keydown(document.activeElement, 'ArrowDown');
    assert.equal(keydown(document.activeElement, 'Escape').defaultPrevented, true);
    assert.equal(openList(), null);
    assert.equal(focused(trigger), true, 'Escape hands focus back to the trigger');
    assert.equal(api.state.manualTaskState.agentAssignee, 'codex', 'Escape picks nothing');
    mouseClick(trigger);
    assert.equal(keydown(trigger, 'Escape').defaultPrevented, true);
    assert.equal(openList(), null);
    assert.deepEqual(closes, [], 'the Create modal never saw those Escapes');
    assert.deepEqual(seen, [], 'every key stops at the picker while its list is open');

    // Tab closes the list and moves focus on from the trigger: the Create modal's own Tab cycle
    // takes it to the next control, and the closing list does not pull it back.
    const next = besideInCycle(trigger, 1);
    const previous = besideInCycle(trigger, -1);
    assert.ok(next && previous, 'the Agent field sits between two controls');
    assert.equal(picker.contains(next) || picker.contains(previous), false, 'neither is part of the picker');
    keydown(trigger, 'ArrowDown');
    assert.equal(focusedValue(), 'codex');
    keydown(document.activeElement, 'Tab');
    assert.equal(openList(), null, 'Tab closes the list');
    assert.equal(focused(next), true, 'focus moves on to the control after the Agent field');
    trigger.focus();
    keyboardClick(trigger);
    assert.equal(focusedValue(), 'codex');
    keydown(document.activeElement, 'Tab', { shiftKey: true });
    assert.equal(openList(), null);
    assert.equal(focused(previous), true, 'Shift+Tab moves back to the control before it');

    // The pointer opens the list without taking focus into it; Tab on the trigger closes it as
    // focus moves on, so no list stays open behind the focus.
    trigger.focus();
    mouseClick(trigger);
    assert.ok(openList());
    assert.equal(focused(trigger), true);
    keydown(trigger, 'Tab');
    assert.equal(openList(), null);
    assert.equal(focused(next), true);
    mouseClick(trigger);
    mouseClick(rowOf(openList(), 'human'));
    assert.equal(api.state.manualTaskState.agentAssignee, 'human');
    assert.equal(openList(), null);

    // With no list open, the picker lets Escape go on to the Create modal.
    trigger.focus();
    seen.length = 0;
    keydown(trigger, 'Escape');
    assert.deepEqual(seen, ['Escape']);
    assert.deepEqual(closes, ['escape'], 'which closes it');
  } finally {
    document.removeEventListener('keydown', onDocumentKey);
  }
});

// The bulk agent start dialog over a board with a focused opener (the bulk bar's Start).
function openBulkStart({ onConfirm = () => {}, onCancel } = {}) {
  document.body.innerHTML = '<main id="board"><button id="board-control">Board control</button>'
    + '<button id="opener">Start</button></main>';
  const opener = $('#opener');
  opener.focus();
  api.board.showBulkAgentStartModal([{ id: 'TPT1' }, { id: 'TPT2' }], onConfirm, { onCancel });
  return { opener, trigger: $('.bulk-agent-start-overlay .agent-picker-trigger'), start: $('.bulk-agent-start-confirm') };
}

test('bulk agent start: Enter on the picker, ArrowDown to Claude Code and Enter turn Start on; Tab reaches Start and it starts', async () => {
  const confirmed = [];
  const { opener, trigger, start } = openBulkStart({ onConfirm: (agent) => confirmed.push(agent) });
  assert.equal(focused(trigger), true, 'the dialog opens on its agent picker');
  assert.equal(start.disabled, true, 'Start waits for an agent');

  keyboardClick(trigger); // Enter on the focused trigger
  await flush(); // the dialog layer re-reads <body> once the list has moved there
  const list = openList();
  assert.ok(list && list.parentElement === document.body);
  assert.notEqual(list.inert, true, 'the list is one of the dialog\'s portals, not inert behind it');
  assert.equal(focusedValue(), '', 'focus is on the current agent, and the dialog leaves it there');
  keydown(document.activeElement, 'ArrowDown');
  keydown(document.activeElement, 'ArrowDown');
  assert.equal(focusedValue(), 'claude', 'ArrowDown reaches Claude Code');
  assert.equal(focused(rowOf(list, 'claude')), true);

  keydown(document.activeElement, 'Enter');
  assert.equal(openList(), null);
  assert.equal(start.disabled, false, 'the pick turns Start on');
  assert.equal(focused(trigger), true);
  assert.ok($('.bulk-agent-start-overlay'), 'picking an agent starts nothing yet');

  // Tab from the picker is the browser's to move on (to Cancel, then Start); Start is the last
  // control, so the next Tab wraps back to the picker.
  assert.equal(keydown(trigger, 'Tab').defaultPrevented, false);
  start.focus();
  assert.equal(keydown(start, 'Tab').defaultPrevented, true);
  assert.equal(focused(trigger), true, 'Tab from Start wraps to the picker');
  start.focus();
  start.click(); // Enter on the focused Start
  assert.deepEqual(confirmed, ['claude']);
  assert.equal($('.bulk-agent-start-overlay'), null);
  assert.equal(focused(opener), true, 'focus is back on the bulk bar\'s Start');
});

test('bulk agent start: Escape on a row closes only the list, back to the picker; the next Escape closes the dialog', async () => {
  let canceled = 0;
  const { opener, trigger } = openBulkStart({ onCancel: () => { canceled++; } });
  const under = [];
  const surfaceUnder = (e) => { if (e.key === 'Escape') under.push(e.target); }; // e.g. Task Edit's closer
  document.addEventListener('keydown', surfaceUnder);
  try {
    keydown(trigger, 'ArrowDown');
    await flush();
    keydown(document.activeElement, 'ArrowDown');
    assert.equal(focusedValue(), 'human');
    assert.equal(keydown(document.activeElement, 'Escape').defaultPrevented, true);
    assert.equal(openList(), null, 'the first Escape closes the list');
    assert.ok($('.bulk-agent-start-overlay'), 'and leaves the dialog open');
    assert.equal(focused(trigger), true, 'focus is back on the picker, not stranded on a hidden row');
    assert.equal(under.length, 0, 'no surface under the dialog sees that Escape');
    assert.equal(canceled, 0);

    keydown(document.activeElement, 'Escape');
    assert.equal($('.bulk-agent-start-overlay'), null, 'the next Escape closes the dialog');
    assert.equal(canceled, 1);
    assert.equal(focused(opener), true);
  } finally {
    document.removeEventListener('keydown', surfaceUnder);
  }
});

test('bulk agent start: Tab on a row closes the list and moves on from the picker, ahead of the dialog\'s Tab trap', async () => {
  const { trigger } = openBulkStart();
  keydown(trigger, 'ArrowDown');
  await flush();
  keydown(document.activeElement, 'End');
  assert.equal(focusedValue(), 'codex');
  // The dialog's trap would send focus from a tabindex=-1 row to its first control and keep the
  // key there; the list closes first, so the trap finds focus on the picker and lets Tab move on.
  assert.equal(keydown(document.activeElement, 'Tab').defaultPrevented, false);
  assert.equal(openList(), null);
  assert.equal(focused(trigger), true);

  keydown(trigger, 'ArrowUp');
  assert.equal(focusedValue(), 'codex', 'ArrowUp opens on the last row');
  assert.equal(keydown(document.activeElement, 'Tab', { shiftKey: true }).defaultPrevented, true);
  assert.equal(openList(), null);
  assert.equal(focused($('.bulk-agent-start-cancel')), true, 'Shift+Tab from the picker, the first control, wraps to the last');
  keydown(document.activeElement, 'Escape');
  assert.equal($('.bulk-agent-start-overlay'), null);
});

test('styles.css: a keyboard-focused row of any agent picker shows the focus mark, the current row included', () => {
  const css = readFileSync(new URL('styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(/,(?![^(]*\))/).map((s) => s.trim()).filter(Boolean),
    body,
  }));
  const ruleWith = (selector) => rules.find((r) => r.selectors.includes(selector));
  // Not keyed on the menu's own list class: a plain picker's rows take it too.
  const focus = ruleWith('.agent-picker-option:focus-visible');
  assert.ok(focus, 'no :focus-visible rule for .agent-picker-option');
  assert.match(focus.body, /box-shadow:\s*inset 3px 0 0 var\(--c-primary-border\)/, 'an inset accent bar marks the focused row');
  assert.match(focus.body, /background:\s*var\(--c-primary-lighter\)/);
  assert.match(focus.body, /outline:\s*2px solid transparent/, 'forced colors draw the transparent outline as a ring');
  const current = ruleWith('.agent-picker-option.active:focus-visible');
  assert.ok(current, 'the focused current row keeps its own tint under the bar');
  assert.match(current.body, /background:\s*var\(--c-primary-light\)/);
});
