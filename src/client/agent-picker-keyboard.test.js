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
// (TPT9497) The menu picker — renderAgentPicker() with `menu`: the bulk bar's and the Task Edit
// modal's Agent field — is two levels deep: an agent row opens its models, and a Claude Code or
// Codex model row its effort levels. ArrowRight goes a level in, ArrowLeft or Escape a level out,
// Enter or Space on a model picks agent and model, on a level agent, model and level; Pi stays one
// level deep. The effort flyout is placed beside its model row, inside the window.
// (TPT9498) Each model row checks a level of its own and is picked with it, and every model or
// effort pick — a menu's, a plain picker's Pi row, the New Task form's Model and Effort selects —
// is remembered for the project (agent-pick-memory.js).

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
      export * as picks from './src/client/agent-pick-memory.js';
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
  localStorage.clear(); // (TPT9498) each test starts with no remembered pick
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

// ── (TPT9497) The 2-in-1 agent menu (renderAgentPicker() `menu`: the bulk bar's and the Task Edit
// modal's Agent field), two levels deep: agent › model › effort ──
// The menu shape agentFlyoutMenu() builds: three Claude Code models and two Codex models, every
// one of which opens four effort levels, and two Pi rows that open nothing.
const LEVELS = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['max', 'Max']];
function mountMenu({ agent = 'claude', model = 'claude-opus-5-5', effort = 'max', saved, modelEfforts = {} } = {}) {
  const picks = [];
  const menu = {
    models: {
      claude: [{ value: '', label: 'Project default (Opus 5.5)', tag: 'Opus 5.5' }, { value: 'claude-opus-5-5', label: 'Opus 5.5' }, { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' }],
      codex: [{ value: 'gpt-a', label: 'GPT A' }, { value: 'gpt-b', label: 'GPT B' }],
      pi: [{ value: 'pi/one', label: 'one' }, { value: 'pi/two', label: 'two' }],
    },
    modelHeading: 'Model',
    model,
    effortAgents: ['claude', 'codex'],
    effortHeading: 'Effort',
    levels: LEVELS.map(([value, label]) => ({ value, label })),
    effort,
    effortTagTitle: (level) => `Effort: ${level}`,
  };
  menu.saved = Object.fromEntries(Object.entries(menu.models).map(([id, rows]) => [
    id,
    api.picks.agentPickChecks({
      rows: rows.map(row => row.value),
      effortAgent: menu.effortAgents.includes(id),
      remembered: saved?.[id] ?? (id === agent ? { model, effort } : undefined),
    }),
  ]));
  for (const [id, efforts] of Object.entries(modelEfforts)) {
    for (const [modelId, level] of Object.entries(efforts)) menu.saved[id].modelPicks[modelId].effort = level;
  }
  document.body.innerHTML = `<main><button id="before">Before</button>${
    api.board.renderAgentPicker('menuAgent', agent, false, ['human', 'claude', 'codex', 'pi'], null, { menu })
  }<button id="after">After</button></main>`;
  const picker = $('.agent-picker');
  api.board.initAgentPicker(picker, { onChange: (value, pick) => picks.push({ value, ...pick }) });
  const trigger = picker.querySelector('.agent-picker-trigger');
  trigger.focus();
  return { picker, trigger, picks };
}
// An agent row of the open menu holds its model flyout and, beside it, the effort flyout its model
// rows share.
const agentRow = (agent) => openList().querySelector(`.agent-picker-option[data-value="${agent}"]`);
const modelsOf = (agent) => [...agentRow(agent).children]
  .find((el) => el.classList.contains('agent-picker-submenu') && !el.classList.contains('agent-picker-submenu--effort')) || null;
const levelsOf = (agent) => [...agentRow(agent).children].find((el) => el.classList.contains('agent-picker-submenu--effort')) || null;
const modelRow = (agent, id) => modelsOf(agent).querySelector(`.agent-picker-model[data-model="${id}"]`);
// Where the focus is: 'trigger', an agent row ('claude'), one of its models ('claude>claude-opus-5-5')
// or one of a model's effort levels ('claude>>max').
function where() {
  const el = document.activeElement;
  if (el?.classList?.contains('agent-picker-trigger')) return 'trigger';
  const row = el?.closest?.('.agent-picker-option');
  if (!row) return null;
  if (el.classList.contains('agent-picker-effort')) return `${row.dataset.value}>>${el.dataset.effort}`;
  if (el.classList.contains('agent-picker-model')) return `${row.dataset.value}>${el.dataset.model}`;
  return row.dataset.value;
}
const key = (name, init) => keydown(document.activeElement, name, init);

test('agent menu: the effort levels are a second flyout beside the model list, opened by every Claude Code and Codex model row', () => {
  mountMenu();
  key('ArrowDown');
  for (const agent of ['claude', 'codex']) {
    const models = modelsOf(agent);
    const levels = levelsOf(agent);
    assert.equal(models.querySelector('.agent-picker-effort'), null, `${agent}: no effort level among its models`);
    assert.equal(levels.parentElement === agentRow(agent), true, `${agent}: the levels are the list's sibling, outside its scroll box`);
    assert.equal(levels.getAttribute('role'), 'menu');
    assert.equal(levels.getAttribute('aria-label'), 'Effort');
    assert.equal(levels.hidden, true);
    assert.equal(levels.id, `agent-picker-menuAgent-${agent}-effort`);
    assert.deepEqual([...levels.querySelectorAll('.agent-picker-effort')].map((el) => [el.dataset.effort, el.textContent, el.getAttribute('role')]),
      LEVELS.map(([value, label]) => [value, label, 'menuitemradio']));
    for (const row of models.querySelectorAll('.agent-picker-model')) {
      assert.equal(row.getAttribute('role'), 'menuitemradio');
      assert.equal(row.getAttribute('aria-haspopup'), 'menu', `${agent} ${row.dataset.model || 'Project default'}: opens a menu`);
      assert.equal(row.getAttribute('aria-expanded'), 'false');
      assert.equal(row.getAttribute('aria-controls'), levels.id);
      assert.equal(row.classList.contains('agent-picker-model--has-flyout'), true);
      assert.equal(row.querySelectorAll('.agent-picker-flyout-caret').length, 1, 'a chevron marks it');
    }
  }
  // The current agent's flyouts check its model and, under every model, its effort.
  assert.deepEqual([...modelsOf('claude').querySelectorAll('.agent-picker-model')].map((el) => el.getAttribute('aria-checked')), ['false', 'true', 'false']);
  assert.deepEqual([...levelsOf('claude').querySelectorAll('.agent-picker-effort')].map((el) => el.getAttribute('aria-checked')), ['false', 'false', 'false', 'true']);
  assert.equal(agentRow('codex').querySelector('[aria-checked="true"]'), null, 'nothing is checked beside another agent without `saved`');
  // Pi: models only, and its rows open nothing.
  assert.equal(levelsOf('pi'), null);
  for (const row of modelsOf('pi').querySelectorAll('.agent-picker-model')) {
    assert.equal(row.hasAttribute('aria-haspopup'), false);
    assert.equal(row.hasAttribute('aria-controls'), false);
    assert.equal(row.querySelector('.agent-picker-flyout-caret'), null);
  }
  assert.equal(modelsOf('human'), null, 'Human has no flyout');
});

test('agent menu: ArrowRight opens an agent\'s models and a model\'s effort levels; ArrowLeft and Escape step back one level at a time', () => {
  const { picks } = mountMenu();
  const seen = [];
  const onDocumentKey = (e) => seen.push(e.key); // e.g. the board's type-to-filter, a modal's Escape
  document.addEventListener('keydown', onDocumentKey);
  try {
    assert.equal(key('ArrowDown').defaultPrevented, true);
    assert.equal(where(), 'claude', 'the menu opens on the current agent');
    assert.equal(modelsOf('claude').hidden, true);

    // Right: the agent's models, on the checked one.
    assert.equal(key('ArrowRight').defaultPrevented, true);
    assert.equal(modelsOf('claude').hidden, false);
    assert.equal(agentRow('claude').getAttribute('aria-expanded'), 'true');
    assert.equal(where(), 'claude>claude-opus-5-5', 'focus lands on the checked model');
    assert.equal(levelsOf('claude').hidden, true, 'its effort levels wait for the next ArrowRight');

    // Right again: that model's effort levels, on the checked one.
    assert.equal(key('ArrowRight').defaultPrevented, true);
    assert.equal(levelsOf('claude').hidden, false);
    assert.equal(modelRow('claude', 'claude-opus-5-5').getAttribute('aria-expanded'), 'true');
    assert.equal(modelRow('claude', 'claude-opus-5-5').classList.contains('is-open'), true);
    assert.equal(where(), 'claude>>max', 'focus lands on the checked level');
    assert.equal(modelsOf('claude').hidden, false, 'the models stay open behind the levels');

    // The levels are a list of their own: the arrows wrap among the four, Home and End jump.
    key('ArrowDown');
    assert.equal(where(), 'claude>>low', 'ArrowDown on Max wraps to Low');
    key('ArrowUp');
    assert.equal(where(), 'claude>>max', 'ArrowUp on Low wraps to Max');
    key('Home');
    assert.equal(where(), 'claude>>low');
    key('End');
    assert.equal(where(), 'claude>>max');
    key('ArrowUp');
    assert.equal(where(), 'claude>>high');
    key('ArrowRight');
    assert.equal(where(), 'claude>>high', 'nothing opens beside a level');

    // Left: back to the model row; its levels close, the models stay.
    assert.equal(key('ArrowLeft').defaultPrevented, true);
    assert.equal(where(), 'claude>claude-opus-5-5');
    assert.equal(levelsOf('claude').hidden, true);
    assert.equal(modelRow('claude', 'claude-opus-5-5').getAttribute('aria-expanded'), 'false');
    assert.equal(modelRow('claude', 'claude-opus-5-5').classList.contains('is-open'), false);
    assert.equal(modelsOf('claude').hidden, false);

    // The models are a list of their own too, and another model's levels open on the same level.
    key('ArrowDown');
    assert.equal(where(), 'claude>claude-sonnet-5-5');
    key('ArrowDown');
    assert.equal(where(), 'claude>', 'ArrowDown on the last model wraps to Project default');
    key('End');
    assert.equal(where(), 'claude>claude-sonnet-5-5');
    key('ArrowRight');
    assert.equal(where(), 'claude>>max', 'the same effort is checked under every model');
    assert.equal(modelRow('claude', 'claude-sonnet-5-5').getAttribute('aria-expanded'), 'true');

    // Escape steps back the same way: levels, models, menu.
    assert.equal(key('Escape').defaultPrevented, true);
    assert.equal(where(), 'claude>claude-sonnet-5-5', 'Escape among the levels returns to their model');
    assert.equal(levelsOf('claude').hidden, true);
    assert.ok(openList(), 'the menu stays open');
    assert.equal(key('Escape').defaultPrevented, true);
    assert.equal(where(), 'claude', 'Escape among the models returns to their agent');
    assert.equal(modelsOf('claude').hidden, true);
    assert.equal(agentRow('claude').getAttribute('aria-expanded'), 'false');
    assert.ok(openList());
    key('ArrowLeft');
    assert.equal(where(), 'claude', 'ArrowLeft on an agent row has nothing to close');
    assert.ok(openList());
    assert.equal(key('Escape').defaultPrevented, true);
    assert.equal(openList(), null, 'Escape on an agent row closes the menu');
    assert.equal(where(), 'trigger');
    assert.deepEqual(picks, [], 'none of it picked anything');
    assert.deepEqual(seen, [], 'every key stopped at the menu');
  } finally {
    document.removeEventListener('keydown', onDocumentKey);
  }
});

test('agent menu: Enter on a model picks agent and model; Enter or Space on a level picks agent, model and level in one pass', () => {
  const { picks } = mountMenu();
  // Claude Code › Sonnet 5.5: the model alone.
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowDown');
  assert.equal(where(), 'claude>claude-sonnet-5-5');
  assert.equal(key('Enter').defaultPrevented, true);
  assert.equal(openList(), null, 'a pick closes the menu');
  assert.equal(where(), 'trigger', 'and hands focus back to the trigger');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-sonnet-5-5', effort: 'max' },
    'the model row brings the level its flyout checks: here the current effort, under every model');

  // Claude Code › Opus 5.5 › Max in one pass: Down, Right, Right, Enter (both lists open on the
  // checked row).
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(where(), 'claude>>max');
  assert.equal(key('Enter').defaultPrevented, true);
  assert.equal(openList(), null);
  assert.equal(where(), 'trigger');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-opus-5-5', effort: 'max' }, 'one pick, three values');

  // Space picks Low under Project default (empty model).
  key('ArrowDown');
  key('ArrowRight');
  key('Home');
  key('ArrowRight');
  key('Home');
  assert.equal(where(), 'claude>>low');
  assert.equal(key(' ').defaultPrevented, true);
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: '', effort: 'low' });

  // Another agent: Codex › GPT B › High. Nothing is checked beside it, so each list opens on its
  // first row.
  key('ArrowDown');
  key('ArrowDown');
  assert.equal(where(), 'codex');
  key('ArrowRight');
  assert.equal(where(), 'codex>gpt-a');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'codex>>low');
  key('ArrowUp');
  key('ArrowUp');
  assert.equal(where(), 'codex>>high');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'codex', piModel: null, model: 'gpt-b', effort: 'high' });
  assert.deepEqual(picks, []);
});

// One effort flyout serves all model rows of an agent. Its check follows the open row's pick.
const modelRows = (agent) => [...modelsOf(agent).querySelectorAll('.agent-picker-model')];
const levelRows = (agent) => [...levelsOf(agent).querySelectorAll('.agent-picker-effort')];
const checkedLevels = (agent) => levelRows(agent).filter((el) => el.getAttribute('aria-checked') === 'true').map((el) => el.dataset.effort);
const markedLevels = (agent) => levelRows(agent).filter((el) => el.querySelector('.agent-picker-check')).map((el) => el.dataset.effort);

test('agent menu: each model row checks a level of its own, the effort flyout moves its check to the row that opens it, and a model row is picked with that level', () => {
  const { picks } = mountMenu({ saved: {
    claude: { model: 'claude-opus-5-5', effort: 'max' },
    codex: { model: 'gpt-b', effort: 'high' },
    pi: { model: 'pi/two' },
  }, modelEfforts: {
    claude: { 'claude-sonnet-5-5': 'low', '': 'medium' },
    codex: { 'gpt-a': 'medium' },
  } });
  key('ArrowDown');
  // Each model row names the level its flyout checks.
  assert.deepEqual(modelRows('claude').map((el) => el.getAttribute('data-checked-effort')), ['medium', 'max', 'low']);
  assert.deepEqual(modelRows('codex').map((el) => el.getAttribute('data-checked-effort')), ['medium', 'high']);
  assert.equal(modelRows('pi').some((el) => el.hasAttribute('data-checked-effort')), false, 'Pi has no effort');
  // Closed, the shared flyout is rendered with the level of the checked model checked.
  assert.deepEqual(checkedLevels('claude'), ['max']);
  assert.deepEqual(checkedLevels('codex'), ['high']);

  // Opus 5.5, the checked model: its levels open on Max.
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(where(), 'claude>>max');
  // Sonnet 5.5: the same flyout, now on Low — one check mark, moved.
  key('ArrowLeft');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'claude>>low', 'the levels open on the level of the row that opened them');
  assert.deepEqual(checkedLevels('claude'), ['low']);
  assert.deepEqual(markedLevels('claude'), ['low'], 'one check mark, on that level');
  assert.deepEqual(levelRows('claude').filter((el) => el.classList.contains('active')).map((el) => el.dataset.effort), ['low']);
  // Project default: Medium.
  key('ArrowLeft');
  key('Home');
  key('ArrowRight');
  assert.equal(where(), 'claude>>medium');
  assert.deepEqual(checkedLevels('claude'), ['medium']);
  assert.deepEqual(markedLevels('claude'), ['medium']);
  // Back on Opus 5.5 the check is on Max again.
  key('ArrowLeft');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'claude>>max');
  assert.deepEqual(markedLevels('claude'), ['max']);
  key('ArrowLeft');

  // Enter on a model row picks it with the level it checks.
  key('End');
  assert.equal(where(), 'claude>claude-sonnet-5-5');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-sonnet-5-5', effort: 'low' });
  key('ArrowDown');
  key('ArrowRight');
  key('Home');
  key(' ');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: '', effort: 'medium' });

  // Codex: GPT B opens on High and GPT A on the agent's Medium.
  key('ArrowDown');
  key('ArrowDown');
  assert.equal(where(), 'codex');
  key('ArrowRight');
  assert.equal(where(), 'codex>gpt-b');
  key('ArrowRight');
  assert.equal(where(), 'codex>>high');
  key('ArrowLeft');
  key('ArrowUp');
  key('ArrowRight');
  assert.equal(where(), 'codex>>medium');
  assert.deepEqual(checkedLevels('codex'), ['medium']);
  assert.deepEqual(markedLevels('codex'), ['medium'], 'the check mark moved from the other row');
  key('ArrowLeft');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'codex', piModel: null, model: 'gpt-a', effort: 'medium' });
  // A level picked under a row still names that row's model and the level itself.
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  key('ArrowUp');
  assert.equal(where(), 'codex>>medium');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'codex', piModel: null, model: 'gpt-b', effort: 'medium' });
  // The pointer: resting on a model row opens the flyout with that row's level checked, and a
  // click on the row picks it with that level.
  mouseClick($('.agent-picker-trigger'));
  agentRow('claude').dispatchEvent(new MouseEvent('mouseenter'));
  [...modelRow('claude', 'claude-sonnet-5-5').children].find((el) => el.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(levelsOf('claude').hidden, false);
  assert.deepEqual(markedLevels('claude'), ['low']);
  mouseClick(modelRow('claude', 'claude-sonnet-5-5'));
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-sonnet-5-5', effort: 'low' });
  assert.deepEqual(picks, []);
});

test('agent menu: a model pick and a level pick are remembered for the project; an agent row pick and the level a model row merely brought are not', () => {
  const { lastAgentPick, AGENT_PICK_STORAGE_KEY } = api.picks;
  assert.deepEqual(lastAgentPick('claude'), { model: undefined, effort: undefined }, 'nothing remembered yet');
  const { picks } = mountMenu();
  // The agent row carries its checked model and effort without updating picker memory.
  key('ArrowDown');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-opus-5-5', effort: 'max' });
  assert.equal(localStorage.getItem(AGENT_PICK_STORAGE_KEY), null, 'an agent row pick writes nothing');
  // A model row: its model is remembered. The level it brought (Max, the current effort) was not
  // picked for it.
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowDown');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'claude', piModel: null, model: 'claude-sonnet-5-5', effort: 'max' });
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-sonnet-5-5', effort: undefined });
  // A level: remembered with the model row it was opened from.
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  key('ArrowUp');
  assert.equal(where(), 'claude>>high');
  key('Enter');
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5-5', effort: 'high' });
  // Low replaces the remembered effort when picked under Project default.
  key('ArrowDown');
  key('ArrowRight');
  key('Home');
  key('ArrowRight');
  key('Home');
  key(' ');
  assert.deepEqual(lastAgentPick('claude'), { model: '', effort: 'low' });
  // The pointer writes the same: Codex › GPT B › High, then the GPT A row.
  mouseClick($('.agent-picker-trigger'));
  agentRow('codex').dispatchEvent(new MouseEvent('mouseenter'));
  [...modelRow('codex', 'gpt-b').children].find((el) => el.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  mouseClick(levelsOf('codex').querySelector('.agent-picker-effort[data-effort="high"]'));
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-b', effort: 'high' });
  mouseClick($('.agent-picker-trigger'));
  mouseClick(modelRow('codex', 'gpt-a'));
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-a', effort: 'high' }, 'a model pick retains the agent effort');
  // Pi: its row is remembered as its model; it has no effort.
  key('ArrowUp');
  assert.equal(where(), 'pi');
  key('ArrowRight');
  key('ArrowDown');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'pi', piModel: null, model: 'pi/two' });
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', effort: undefined, efforts: {} });
  // One entry for the project (this window has no project path).
  assert.deepEqual(JSON.parse(localStorage.getItem(AGENT_PICK_STORAGE_KEY)), {
    claude: { model: '', effort: 'low' },
    codex: { model: 'gpt-a', effort: 'high' },
    pi: { model: 'pi/two' },
  });
});

test('New Task form and the agent assign dialog: a Pi row, the Model select and the Effort select are remembered like a menu\'s picks', async () => {
  const { lastAgentPick } = api.picks;
  const piRows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1'];
  api.state.availableAgents = ['claude', 'codex', 'pi'];
  api.state.objectiveProviders = [{ id: 'pi', configuredModels: piRows, toolLessModels: [], imageModels: [] }];
  const picker = renderNewTaskForm();
  await flush();
  const trigger = picker.querySelector('.agent-picker-trigger');
  const form = $('#new-task-form');
  const pickRow = (selector) => {
    mouseClick(trigger);
    mouseClick(openList().querySelector(selector));
  };
  const change = (el, value) => {
    el.value = value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  // A plain picker lists one Pi row per model: picking one is a model pick.
  pickRow(`.agent-picker-option[data-value="pi"][data-pi-model="${piRows[1]}"]`);
  assert.equal(api.state.manualTaskState.piModel, piRows[1]);
  assert.deepEqual(lastAgentPick('pi'), { model: piRows[1], effort: undefined, efforts: {} });
  // An agent row of a plain picker names no model.
  pickRow('.agent-picker-option[data-value="claude"]');
  assert.deepEqual(lastAgentPick('claude'), { model: undefined, effort: undefined });
  // The form's Model select, then its Effort select: both picks are stored for the agent.
  const model = form.querySelector('.modal-agent-model-select');
  const effort = form.querySelector('.modal-effort-select');
  assert.equal(model.dataset.agent, 'claude');
  assert.deepEqual([...effort.options].map(option => [option.value, option.textContent]), LEVELS);
  assert.equal(effort.value, 'medium');
  assert.equal(api.state.manualTaskState.effort, 'medium');
  change(model, 'claude-opus-5');
  assert.equal(api.state.manualTaskState.claudeModel, 'claude-opus-5');
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5', effort: undefined });
  change(effort, 'high');
  assert.equal(api.state.manualTaskState.effort, 'high');
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5', effort: 'high' });
  change(model, '');
  assert.equal(api.state.manualTaskState.claudeModel, null);
  assert.equal(effort.value, 'high', 'changing models keeps the agent effort');
  assert.deepEqual(lastAgentPick('claude'), { model: '', effort: 'high' });

  pickRow('.agent-picker-option[data-value="codex"]');
  assert.equal(effort.value, 'medium', 'Codex starts at Medium with no memory');
  change(effort, 'max');
  pickRow('.agent-picker-option[data-value="claude"]');
  assert.equal(effort.value, 'high', 'Claude restores its remembered level');
  assert.equal(api.state.manualTaskState.effort, 'high');
  pickRow('.agent-picker-option[data-value="codex"]');
  assert.equal(effort.value, 'max', 'Codex restores its own remembered level');
  assert.equal(api.state.manualTaskState.effort, 'max');
  api.objectiveModal.closeObjectiveModal({ restoreFocus: false });

  // A restored draft keeps its chosen level even if a later pick changed agent memory.
  api.picks.rememberAgentPick('codex', { effort: 'low' });
  api.state.manualTaskState = null;
  renderNewTaskForm();
  await flush();
  assert.equal($('#new-task-form .modal-effort-select').value, 'max');
  assert.equal(api.state.manualTaskState.effort, 'max');
  api.objectiveModal.closeObjectiveModal({ restoreFocus: false });

  // The card's agent assign dialog lists the same Pi rows. (TPT9581) It picks no level: a Pi row
  // saves its model with the level remembered for that model (here the card has none of its own).
  api.picks.rememberAgentPick('pi', { model: piRows[0], effort: 'high' });
  api.picks.rememberAgentPick('pi', { model: piRows[1], effort: 'low' });
  document.body.innerHTML = '<button id="opener">Agent</button>';
  $('#opener').focus();
  api.board.openAgentAssignModal('T-1', 'claude', 'pending', null);
  assert.equal(document.querySelectorAll('.agent-assign-overlay select, .agent-assign-overlay [class*="effort"]').length, 0, 'no effort control');
  const sent = [];
  const stubFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH') sent.push([String(url), JSON.parse(init.body)]);
    return stubFetch(url, init);
  };
  try {
    mouseClick($(`.agent-assign-option[data-value="pi"][data-pi-model="${piRows[0]}"]`));
    await flush();
  } finally {
    globalThis.fetch = stubFetch;
  }
  assert.equal($('.agent-assign-overlay'), null);
  assert.deepEqual(sent, [['/api/tasks/T-1', { agent_assignee: 'pi', pi_model: piRows[0], effort: 'high' }]]);
  assert.deepEqual(lastAgentPick('pi'), { model: piRows[0], effort: 'high', efforts: { [piRows[0]]: 'high', [piRows[1]]: 'low' } });

  // (TPT9581) The New Task form: a Pi row brings the level remembered for its model; another Pi
  // row fills a draft with no level of its own, and leaves a level the draft holds alone.
  api.state.manualTaskState = null;
  const piForm = renderNewTaskForm();
  await flush();
  const piTrigger = piForm.querySelector('.agent-picker-trigger');
  const pickPiRow = (model) => {
    mouseClick(piTrigger);
    mouseClick(openList().querySelector(`.agent-picker-option[data-value="pi"][data-pi-model="${model}"]`));
  };
  const piEffort = () => $('#new-task-form .modal-effort-select');
  pickPiRow(piRows[1]);
  assert.equal(api.state.manualTaskState.effort, 'low', 'the level remembered for that Pi model');
  assert.equal(piEffort().value, 'low');
  pickPiRow(piRows[0]);
  assert.equal(api.state.manualTaskState.effort, 'low', 'the draft keeps the level it holds');
  api.state.manualTaskState.effort = null;
  pickPiRow(piRows[1]);
  assert.equal(api.state.manualTaskState.effort, 'low', 'a draft without a level takes the one remembered for the row');
  api.state.manualTaskState.effort = null;
  pickPiRow(piRows[0]);
  assert.equal(api.state.manualTaskState.effort, 'high');
  api.objectiveModal.closeObjectiveModal({ restoreFocus: false });
});

// ── (TPT9543) The New Objective Model field: the Task Edit Agent menu over the objective providers
// (chat-ui.js buildModelSelectorHtml() renders objectiveAgentMenu() through renderAgentPicker()) ──
const PI_ROWS = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1'];
const OBJECTIVE_PROVIDERS = [
  { id: 'claude', label: 'Claude Code', available: true, models: [{ value: 'claude-opus-5' }, { value: 'claude-sonnet-5' }], defaultModel: 'claude-opus-5' },
  { id: 'codex', label: 'Codex', available: true, models: [{ value: 'gpt-5.5' }, { value: 'gpt-5.4' }], defaultModel: 'gpt-5.5' },
  { id: 'gemini', label: 'Gemini', available: true, models: [{ value: 'gemini-2.5-pro' }, { value: 'gemini-2.5-flash' }], defaultModel: 'gemini-2.5-flash' },
  { id: 'pi', label: 'Other Model', available: true, models: PI_ROWS.map(value => ({ value })) },
];
// The field as buildModelSelectorHtml() renders it and mountObjectiveModelPicker() mounts it, in
// the Create modal; `selection` is the tab's "<provider>:<model>", `effort` the level it is sent with.
function mountObjectivePicker(selection, effort = null, providers = OBJECTIVE_PROVIDERS) {
  const separator = selection.indexOf(':');
  const agent = selection.slice(0, separator);
  const model = selection.slice(separator + 1);
  const { body } = api.objectiveModal.openObjectiveModal();
  body.innerHTML = '<div class="chat-model-selector"><label id="objective-model-label">Model</label>' + api.board.renderAgentPicker('objectiveModel', agent, false, api.board.objectiveAgentOptions(providers), null, {
    menu: api.board.objectiveAgentMenu(providers, { agent, model, effort, useTaskPicks: false }), triggerClass: 'objective-model-trigger',
  }) + '</div>';
  const picks = [];
  const trigger = api.board.mountAgentPicker(body.querySelector('.agent-picker'), {
    labelId: 'objective-model-label', triggerId: 'objective-model-trigger',
    useTaskPicks: false,
    onPick: (value, pick, explicitEffort) => {
      picks.push({ value, ...pick });
      api.picks.rememberObjectivePreset(`${value}:${pick.model}`, explicitEffort ? pick.effort : null);
    },
  });
  trigger.focus();
  return { trigger, picks };
}
const triggerTags = () => {
  const trigger = $('.agent-picker-trigger');
  return [trigger.querySelector('.agent-picker-label')?.textContent ?? null,
    trigger.querySelector('.agent-picker-model-tag')?.textContent ?? null,
    trigger.querySelector('.agent-picker-effort-tag .agent-picker-effort-text')?.textContent ?? null];
};
// What an agent row's flyouts offer: the model list's caption, whether its model rows open levels
// and the level each checks, and the effort flyout's caption and levels. null: no such flyout.
function flyoutShape(row) {
  const kids = [...row.children];
  const models = kids.find(el => el.classList.contains('agent-picker-submenu') && !el.classList.contains('agent-picker-submenu--effort'));
  const levels = kids.find(el => el.classList.contains('agent-picker-submenu--effort'));
  return {
    modelHeading: models?.querySelector('.agent-picker-submenu-section--model .agent-picker-submenu-heading')?.textContent ?? null,
    modelRowsOpenLevels: models ? [...models.querySelectorAll('.agent-picker-model')].map(el => el.getAttribute('aria-haspopup') === 'menu') : null,
    effortHeading: levels?.getAttribute('aria-label') ?? null,
    levels: levels ? [...levels.querySelectorAll('.agent-picker-effort')].map(el => [el.dataset.effort, el.textContent]) : null,
  };
}

test('New Objective Model field: the same agent › model › effort levels and effort options as the Task Edit Agent field for Claude Code, Codex and Pi, and no Effort level for Gemini', () => {
  api.state.availableAgents = ['claude', 'codex', 'pi'];
  api.state.objectiveProviders = [{ id: 'pi', configuredModels: PI_ROWS, toolLessModels: [], imageModels: [] }];
  const LEVEL_ROWS = LEVELS.map(([value, label]) => [value, label]);
  // The Task Edit modal's Agent field (task-edit-modal.js _agentPickerHtml(), its rows
  // _taskAgentMenuIds() with a tool-capable Pi row configured).
  document.body.innerHTML = api.board.renderAgentPicker('agentAssignee', 'claude', false, ['human', 'claude', 'codex', 'pi'], null, {
    menu: api.board.taskAgentMenu({ agentAssignee: 'claude', claudeModel: 'claude-opus-5', effort: 'high' }, {}),
  });
  const taskEdit = Object.fromEntries($$('.agent-picker-option').map(row => [row.dataset.value, flyoutShape(row)]));
  const taskEditIcons = Object.fromEntries($$('.agent-picker-option').map(row => [row.dataset.value, row.querySelector(':scope > svg')?.outerHTML]));
  const taskTrigger = $('.agent-picker-trigger').innerHTML;
  // The New Objective Model field on the same agent, model and level.
  document.body.innerHTML = '';
  mountObjectivePicker('claude:claude-opus-5', 'high');
  const objective = Object.fromEntries($$('.agent-picker-option').map(row => [row.dataset.value, flyoutShape(row)]));
  for (const agent of ['claude', 'codex', 'pi']) {
    assert.equal(objective[agent].effortHeading, 'Effort', agent);
    assert.deepEqual(objective[agent].levels, LEVEL_ROWS, `${agent}: the four levels`);
    assert.deepEqual(objective[agent].levels, taskEdit[agent].levels, `${agent}: the Task Edit levels`);
    assert.equal(objective[agent].modelHeading, taskEdit[agent].modelHeading, `${agent}: the Task Edit model caption`);
    assert.equal(objective[agent].modelRowsOpenLevels.every(Boolean), true, `${agent}: every model row opens the levels`);
  }
  // Pi's rows read as Task Edit's do: the model's name, the full id as title.
  const piModels = () => [...$$('.agent-picker-option[data-value="pi"] .agent-picker-model')].map(el => [el.dataset.model, el.textContent, el.title]);
  assert.deepEqual(piModels(), [[PI_ROWS[0], 'qwen3-coder', PI_ROWS[0]], [PI_ROWS[1], 'deepseek-r1', PI_ROWS[1]]]);
  // Gemini has models and no effort setting: no Effort level, its model rows pick straight away.
  assert.deepEqual(objective.gemini, { modelHeading: 'Model', modelRowsOpenLevels: [false, false], effortHeading: null, levels: null });
  assert.equal($$('.agent-picker-option[data-value="gemini"] .agent-picker-model').some(el => el.hasAttribute('data-checked-effort')), false);
  // No "Unassigned" row: the field always names a provider. The agents Task Edit offers are named
  // and drawn as there; Gemini, which it does not offer, keeps the server's label.
  assert.deepEqual($$('.agent-picker-option').map(row => [row.dataset.value, row.querySelector(':scope > span').textContent]),
    [['claude', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Gemini'], ['pi', 'Pi']]);
  for (const agent of ['claude', 'codex', 'pi']) {
    assert.equal($(`.agent-picker-option[data-value="${agent}"] > svg`)?.outerHTML, taskEditIcons[agent], `${agent}: the Task Edit icon`);
  }
  // The trigger names the agent, the model and the level, drawn as Task Edit draws them.
  assert.deepEqual(triggerTags(), ['Claude Code', 'Opus 5', 'High']);
  assert.equal($('.agent-picker-trigger').innerHTML.replace(/\s+/g, ' ').includes('agent-picker-effort-tag agent-picker-effort-tag--high'), true);
  assert.equal(taskTrigger.includes('agent-picker-effort-tag agent-picker-effort-tag--high'), true);
  assert.equal($('.agent-picker-trigger').classList.contains('objective-model-trigger'), true);
  // A Codex or Pi selection shows its level the same way; Gemini shows none.
  mountObjectivePicker('codex:gpt-5.4', 'max');
  assert.deepEqual(triggerTags(), ['Codex', 'gpt-5.4', 'Max']);
  mountObjectivePicker(`pi:${PI_ROWS[1]}`, 'low');
  assert.deepEqual(triggerTags(), ['Pi', 'deepseek-r1', 'Low']);
  mountObjectivePicker('gemini:gemini-2.5-pro', null);
  assert.deepEqual(triggerTags(), ['Gemini', 'Gemini 2.5 Pro', null]);
});

test('New Objective Model field: with nothing picked the trigger and checks show the level a turn runs at; one pick saves provider, model and level, from the keyboard or the pointer', () => {
  const providers = [{ ...OBJECTIVE_PROVIDERS[0], available: false, reason: 'Sign in to Claude Code' }, ...OBJECTIVE_PROVIDERS.slice(1)];
  const { trigger, picks } = mountObjectivePicker('codex:gpt-5.5', null, providers);
  // Nothing picked: Codex turns run at the objective default, Medium.
  assert.deepEqual(triggerTags(), ['Codex', 'gpt-5.5', 'Medium']);
  key('ArrowDown');
  assert.equal(where(), 'codex', 'the menu opens on the current provider');
  assert.deepEqual(modelRows('codex').map(el => el.getAttribute('data-checked-effort')), ['medium', 'medium']);
  assert.deepEqual(checkedLevels('codex'), ['medium']);
  // An unavailable provider is a disabled row: no flyout, and Enter picks nothing.
  key('Home');
  assert.equal(where(), 'claude');
  assert.equal(document.activeElement.getAttribute('aria-disabled'), 'true');
  assert.equal(modelsOf('claude'), null);
  key('ArrowRight');
  assert.equal(where(), 'claude');
  key('Enter');
  assert.deepEqual(picks, []);
  // Codex › gpt-5.4 › High: the deepest pick saves the whole path.
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'codex>gpt-5.5');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'codex>>medium');
  key('ArrowDown');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'codex', piModel: null, model: 'gpt-5.4', effort: 'high' });
  assert.ok(focused(trigger) && !openList(), 'the pick closes the menu back to the trigger');
  // Gemini: one level deep, a model row picks provider and model.
  key('ArrowDown');
  key('ArrowDown');
  assert.equal(where(), 'gemini');
  key('ArrowRight');
  assert.equal(where(), 'gemini>gemini-2.5-flash', 'on its default model');
  key('ArrowRight');
  assert.equal(where(), 'gemini>gemini-2.5-flash', 'no Effort level beside a Gemini model');
  key('ArrowUp');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'gemini', piModel: null, model: 'gemini-2.5-pro' });
  // A provider row picks its checked model and level, as Task Edit's agent row does.
  key('ArrowUp');
  assert.equal(where(), 'pi');
  key('Enter');
  assert.deepEqual(picks.pop(), { value: 'pi', piModel: null, model: PI_ROWS[0], effort: null }, 'no level picked or remembered for Pi: its own default');
  // The pointer: rest on Codex, open gpt-5.5's levels from its chevron, click Max.
  mouseClick(trigger);
  agentRow('codex').dispatchEvent(new MouseEvent('mouseenter'));
  [...modelRow('codex', 'gpt-5.5').children].find((el) => el.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  mouseClick(levelsOf('codex').querySelector('.agent-picker-effort[data-effort="max"]'));
  assert.deepEqual(picks.pop(), { value: 'codex', piModel: null, model: 'gpt-5.5', effort: 'max' });
  assert.deepEqual(picks, []);
});

test('New Objective remembers its effort separately from Task Edit', () => {
  const { lastAgentPick, readObjectivePreset, rememberAgentPick } = api.picks;
  rememberAgentPick('claude', { model: 'claude-sonnet-5', effort: 'max' });
  mountObjectivePicker('claude:claude-opus-5', null);
  assert.deepEqual(triggerTags(), ['Claude Code', 'Opus 5', 'Medium']);
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'claude>>medium');
  key('ArrowDown');
  assert.equal(where(), 'claude>>high');
  key('Enter');
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-sonnet-5', effort: 'max' });
  api.objectiveModal.closeObjectiveModal({ restoreFocus: false });

  document.body.innerHTML = api.board.renderAgentPicker('agentAssignee', 'claude', false, ['claude'], null, {
    menu: api.board.taskAgentMenu({ agentAssignee: 'claude', claudeModel: 'claude-opus-5', effort: 'low' }, {}),
  });
  api.board.initAgentPicker($('.agent-picker'));
  $('.agent-picker-trigger').focus();
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  key('End');
  key('Enter');
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5', effort: 'max' });
  const preset = readObjectivePreset();
  assert.deepEqual(preset, { agent: 'claude', model: 'claude-sonnet-5', effort: 'high' });

  document.body.innerHTML = '';
  mountObjectivePicker(`${preset.agent}:${preset.model}`, preset.effort);
  assert.deepEqual(triggerTags(), ['Claude Code', 'Sonnet 5', 'High']);
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'claude>claude-sonnet-5');
  key('ArrowRight');
  assert.equal(where(), 'claude>>high');
});

test('New Objective displays the configured effort for a model-only pick', () => {
  const [claude] = OBJECTIVE_PROVIDERS;
  const { picks } = mountObjectivePicker('claude:claude-opus-5', null, [{ ...claude, defaultEffort: 'low' }]);
  assert.deepEqual(triggerTags(), ['Claude Code', 'Opus 5', 'Low']);
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowDown');
  key('Enter');
  assert.equal(picks.at(-1).effort, 'low');
  assert.deepEqual(api.picks.readObjectivePreset(), { agent: 'claude', model: 'claude-sonnet-5', effort: null });
});

test('agent menu: Pi stays one level deep, Human has no flyout, and `saved` opens every agent\'s flyouts on what is kept for it', () => {
  const { picks } = mountMenu({ agent: 'human', model: undefined, effort: undefined, saved: {
    claude: { model: '', effort: 'high' }, codex: { model: 'gpt-b', effort: 'high' }, pi: { model: 'pi/two' },
  } });
  key('ArrowDown');
  assert.equal(where(), 'human');
  key('ArrowRight');
  assert.equal(where(), 'human', 'nothing opens beside Human');

  // Pi: its rows, and nothing beside them.
  key('End');
  assert.equal(where(), 'pi');
  key('ArrowRight');
  assert.equal(where(), 'pi>pi/two', 'on the model kept for Pi');
  key('ArrowRight');
  assert.equal(where(), 'pi>pi/two', 'ArrowRight on a Pi row opens nothing');
  key('ArrowLeft');
  assert.equal(where(), 'pi');

  // Codex is not the current agent, yet both its lists open on what is kept for it.
  key('ArrowUp');
  assert.equal(where(), 'codex');
  key('ArrowRight');
  assert.equal(where(), 'codex>gpt-b');
  key('ArrowRight');
  assert.equal(where(), 'codex>>high');
  key('Escape');
  key('Escape');
  assert.equal(where(), 'codex');

  // Claude Code: a null model is its Project default row.
  key('ArrowUp');
  key('ArrowRight');
  assert.equal(where(), 'claude>');
  assert.equal(modelRow('claude', '').getAttribute('aria-checked'), 'true');
  key('ArrowRight');
  assert.equal(where(), 'claude>>high');
  key('Escape');
  key('Escape');
  key('Escape');
  assert.equal(openList(), null);

  // A Pi row picks Pi with its model.
  key('ArrowUp');
  assert.equal(where(), 'pi', 'ArrowUp on the trigger opens on the last row');
  key('ArrowRight');
  key('ArrowUp');
  key('Enter');
  assert.deepEqual(picks, [{ value: 'pi', piModel: null, model: 'pi/one' }]);
});

test('agent menu: Tab among the levels or the models closes the whole menu and lets focus move on from the trigger', () => {
  mountMenu();
  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  assert.equal(where(), 'claude>>max');
  assert.equal(key('Tab').defaultPrevented, false, 'Tab is left to move on');
  assert.equal(openList(), null, 'Tab among the levels closes the menu');
  assert.equal(where(), 'trigger', 'focus is on the trigger, not on a hidden level');
  assert.equal($$('.agent-picker-submenu').every((el) => el.hidden), true, 'both flyouts closed with it');
  assert.equal($$('.is-open').length, 0);
  key('ArrowDown');
  key('ArrowRight');
  assert.equal(where(), 'claude>claude-opus-5-5');
  assert.equal(key('Tab', { shiftKey: true }).defaultPrevented, false);
  assert.equal(openList(), null, 'Shift+Tab among the models closes it too');
  assert.equal(where(), 'trigger');
});

test('agent menu: the effort flyout is placed beside its model row, on the list\'s other side when the window ends first, and always inside the window', () => {
  // happy-dom lays nothing out: the boxes _wireAgentMenu() placeEffort() reads are given here.
  const view = (width, height) => window.happyDOM.setViewport({ width, height });
  const box = (el, left, top, width, height) => {
    el.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
  };
  try {
    mountMenu();
    key('ArrowDown');
    key('ArrowRight');
    const list = modelsOf('claude');
    const flyout = levelsOf('claude');
    const row = modelRow('claude', 'claude-opus-5-5');
    const placed = () => ({ left: flyout.style.left, top: flyout.style.top, flipped: flyout.classList.contains('agent-picker-submenu--flip') });
    box(flyout, 0, 0, 150, 199);

    // A 1280×700 window with room to the right: 3px past the list, its top on the row's.
    view(1280, 700);
    box(list, 635, 8, 217, 684);
    box(row, 636, 236, 215, 32);
    key('ArrowRight');
    assert.deepEqual(placed(), { left: '855px', top: '232px', flipped: false });

    // The list's last row: the effort levels are held inside the window's bottom edge (700 - 8 - 199).
    key('ArrowLeft');
    box(row, 636, 660, 215, 32);
    key('ArrowRight');
    assert.deepEqual(placed(), { left: '855px', top: '493px', flipped: false });

    // A row at the top edge: held inside that edge too.
    key('ArrowLeft');
    box(row, 636, 9, 215, 32);
    key('ArrowRight');
    assert.deepEqual(placed(), { left: '855px', top: '8px', flipped: false });

    // 900px wide: the window ends before the flyout would, so it opens on the list's near side
    // (542 - 3 - 150), over the agent list.
    key('ArrowLeft');
    view(900, 700);
    box(list, 542, 8, 217, 684);
    box(row, 543, 236, 215, 32);
    key('ArrowRight');
    assert.deepEqual(placed(), { left: '389px', top: '232px', flipped: true });

    // 360px wide: room on neither side, so the roomier one, held 8px inside the window.
    key('ArrowLeft');
    view(360, 700);
    box(list, 135, 8, 217, 684);
    box(row, 136, 236, 215, 32);
    key('ArrowRight');
    assert.deepEqual(placed(), { left: '8px', top: '232px', flipped: true });

    // The model list scrolls (the open menu's window scroll listener places the flyouts again):
    // the levels follow their row, and close once it has left the list.
    assert.equal(where(), 'claude>>max');
    box(row, 136, 300, 215, 32);
    window.dispatchEvent(new window.Event('scroll'));
    assert.deepEqual(placed(), { left: '8px', top: '296px', flipped: true });
    box(row, 136, 700, 215, 32);
    window.dispatchEvent(new window.Event('scroll'));
    assert.equal(flyout.hidden, true, 'a row scrolled out of the list takes its levels with it');
    assert.equal(row.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(placed(), { left: '', top: '', flipped: false });
    assert.equal(where(), 'claude>claude-opus-5-5', 'and focus goes back to the row, not to a hidden level');
    assert.ok(openList(), 'the menu and its models stay open');
    assert.equal(list.hidden, false);
  } finally {
    view(1024, 768);
  }
});

// styles.css without its comments, as rules: each one's selector list and declarations.
function stylesheet() {
  const css = readFileSync(new URL('styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(/,(?![^(]*\))/).map((s) => s.trim()).filter(Boolean),
    body,
  }));
  return { css, rules, ruleWith: (selector) => rules.find((r) => r.selectors.includes(selector)) };
}

test('styles.css: the effort flyout is fixed in the window above the model list and scrolls like it; an open row lights only its own chevron', () => {
  const { css, rules, ruleWith } = stylesheet();
  const list = ruleWith('.agent-picker-submenu');
  const effort = ruleWith('.agent-picker-submenu--effort');
  assert.ok(list && effort, 'no rule for the flyouts');
  // The model list scrolls, so the levels cannot be laid out inside it.
  assert.match(list.body, /overflow-y:\s*auto/);
  assert.match(list.body, /max-height:\s*calc\(100vh - 16px\)/, 'both flyouts stay inside the window and scroll when it is shorter');
  assert.match(effort.body, /position:\s*fixed/, 'placed in the window by placeEffort(), outside the list\'s scroll box');
  assert.doesNotMatch(effort.body, /overflow|max-height/, 'the scroll box is the shared flyout rule\'s');
  assert.match(list.body, /z-index:\s*1\b/);
  assert.match(effort.body, /z-index:\s*2\b/, 'above the list it may cover at the edge');
  // Declared after the flip rule: on a flipped effort flyout its own left/right win, and the flip
  // only mirrors the slide.
  const flip = ruleWith('.agent-picker-submenu--flip');
  assert.ok(rules.indexOf(effort) > rules.indexOf(flip));
  assert.match(effort.body, /right:\s*auto/);
  // placeFlyout() takes the flip class off and puts it back on every scroll of the model list. A
  // flip that named another animation would start the fade again each time and blink the list, so
  // the one slide reads its direction from a variable the class sets.
  assert.doesNotMatch(flip.body, /animation/, 'the flip class names no animation of its own');
  assert.match(flip.body, /--agent-picker-flyout-slide:\s*4px/);
  assert.match(css, /@keyframes agent-picker-flyout-in\s*\{\s*from\s*\{[^}]*translateX\(var\(--agent-picker-flyout-slide, -4px\)\)/);
  assert.equal((css.match(/@keyframes agent-picker-flyout-in/g) || []).length, 1, 'one slide for both directions');
  // The open path stays lit, one chevron per open row.
  assert.ok(ruleWith('.agent-picker-model--has-flyout.is-open:not(.active)'), 'the open model row keeps its tint while the pointer is among its levels');
  assert.ok(ruleWith('.agent-picker-option--has-flyout.is-open > .agent-picker-flyout-caret'));
  assert.ok(ruleWith('.agent-picker-model--has-flyout.is-open > .agent-picker-flyout-caret'));
  assert.equal(rules.some((r) => r.selectors.some((s) => /\.is-open\s+\.agent-picker-flyout-caret/.test(s))), false,
    'a descendant selector would light every model row\'s chevron under an open agent row');
});

test('styles.css: a keyboard-focused row of any agent picker shows the focus mark, the current row included', () => {
  const { ruleWith } = stylesheet();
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
