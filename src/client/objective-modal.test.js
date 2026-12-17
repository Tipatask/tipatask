import { piTaskPickError } from './pi-task-models.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';

// (TPT9389) The Create modal: New Objective and New Task open in one dialog over the project
// board. Three layers are covered here —
//   1. objective-modal.js, the shell, for real in happy-dom (open/close, labels, the three close
//      gestures, who owns an Escape, the Tab cycle across the dialog and the left menu, focus);
//   2. template.html's closeCreateModal() / boardUnderlayCurrent(), run from source in a vm:
//      closing never renders the board unless it changed while the modal was open;
//   3. the wiring that cannot run under node (template.html's render root, chat-ui.js's repaint
//      path, task-card.js's backdrop host, styles.css's fixed size), as source scans;
//   4. (TPT9454) a save in one objective tab, through the real save paths, chat teardown and
//      reload routing into the shell: it closes only its own tab, and the modal only with the last.

const window = new Window({ url: 'http://127.0.0.1:4455/todo.html' });
for (const [key, value] of Object.entries({
  window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
  Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent,
  KeyboardEvent: window.KeyboardEvent, MouseEvent: window.MouseEvent,
  MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
})) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

const modal = await import('./objective-modal.js');
const i18n = await import('./i18n.js');
const dialogFocus = await import('./dialog-focus.js');

const read = name => readFileSync(new URL('./' + name, import.meta.url), 'utf8');
const templateSrc = read('template.html');
const chatUiSrc = read('chat-ui.js');
const css = read('styles.css');

// happy-dom lays nothing out: give every element one client rect so "is it displayed" holds, and
// let a test hide one by flagging it.
window.HTMLElement.prototype.getClientRects = function getClientRects() {
  return this.closest('[hidden]') || this.dataset.offscreen === '1' ? [] : [{ width: 10, height: 10 }];
};

const overlay = () => document.getElementById('objective-modal');
const panel = () => overlay().querySelector('.objective-modal-panel');
const is = (a, b) => a === b; // node identity as a boolean (assert.equal on nodes inspects them)

function key(target, name, init = {}) {
  const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function reset({ covered = false } = {}) {
  modal.closeObjectiveModal({ restoreFocus: false });
  i18n.setLocale('en');
  for (const el of [...document.body.children]) if (el.id !== 'objective-modal') el.remove();
  document.body.insertAdjacentHTML('afterbegin',
    '<div id="app"><button id="board-btn">board card</button></div>'
    + '<div id="left-nav-panel"><button data-section="tasks">Tasks</button><button data-section="new">Create</button></div>');
  const calls = [];
  modal.configureObjectiveModal({ onRequestClose: reason => calls.push(reason), isCovered: () => covered });
  return calls;
}

function fill(html) {
  const { body } = modal.openObjectiveModal({ mode: 'objective' });
  body.innerHTML = html;
  return body;
}

const OBJECTIVE = '<div class="chat-container"><button id="mode-objective">Objective</button>'
  + '<button id="btn-archive">History</button><textarea id="chat-input"></textarea>'
  + '<button id="btn-chat-send">Send</button></div>';

// ── 1. The shell ────────────────────────────────────────────────────────────────────────────

test('opening builds one body-level dialog and returns where to render; closing empties it', () => {
  reset();
  assert.equal(modal.isObjectiveModalOpen(), false);
  assert.equal(modal.objectiveModalBody() === null || !modal.isObjectiveModalOpen(), true);

  const first = modal.openObjectiveModal({ mode: 'objective' });
  assert.equal(first.opened, true, 'this call opened it');
  assert.equal(is(overlay().parentElement, document.body), true, 'a child of <body>, outside #app');
  assert.equal(overlay().classList.contains('objective-modal'), true);
  assert.equal(overlay().hidden, false);
  assert.equal(is(first.body, modal.objectiveModalBody()), true);
  assert.equal(first.body.classList.contains('objective-modal-body'), true);
  assert.equal(modal.isObjectiveModalOpen(), true);
  assert.equal(document.documentElement.classList.contains('objective-modal-open'), true, 'page held still');

  first.body.innerHTML = OBJECTIVE;
  const again = modal.openObjectiveModal({ mode: 'new_task' });
  assert.equal(again.opened, false, 'a render of the open dialog does not reopen it');
  assert.equal(document.querySelectorAll('#objective-modal').length, 1, 'never a second host');
  assert.equal(is(again.body, first.body), true);
  assert.equal(again.body.querySelector('#chat-input') !== null, true, 'content is the caller\'s to replace');

  assert.equal(modal.closeObjectiveModal(), true);
  assert.equal(overlay().hidden, true);
  assert.equal(modal.objectiveModalBody().children.length, 0, 'no Create DOM is left behind while closed');
  assert.equal(document.documentElement.classList.contains('objective-modal-open'), false);
  assert.equal(modal.closeObjectiveModal(), false, 'already closed');
});

// (TPT9452) The shell is the overlay, one panel, the close button and the body, and a Create view
// goes straight into that body: nothing is built between them, and nothing the stylesheet has no
// rule for. The panel's edge is the dialog's one frame; the views draw their own inside it.
test('the shell is one panel holding the close button and the body, in both modes, every class styled', () => {
  reset();
  for (const mode of ['objective', 'new_task']) {
    const { body } = modal.openObjectiveModal({ mode });
    assert.deepEqual([...overlay().children].map(el => el.className), ['objective-modal-panel'], mode);
    assert.deepEqual([...panel().children].map(el => el.className), ['objective-modal-close', 'objective-modal-body'], mode);
    assert.equal(is(body.parentElement, panel()), true, `${mode}: the view renders into the panel's own body`);
    assert.equal(body.children.length, 0, `${mode}: nothing stands between the body and the caller's view`);
    const classes = new Set([overlay(), ...overlay().querySelectorAll('*')].flatMap(el => [...el.classList]));
    assert.deepEqual([...classes].sort(), ['objective-modal', 'objective-modal-body', 'objective-modal-close', 'objective-modal-panel'], mode);
    for (const cls of classes) {
      assert.equal(new RegExp(`^ *\\.${cls} \\{`, 'm').test(css), true, `${mode}: .${cls} has a rule in styles.css`);
    }
    modal.closeObjectiveModal({ restoreFocus: false });
  }
});

test('the dialog is labelled for its mode, in the project language', () => {
  reset();
  modal.openObjectiveModal({ mode: 'objective' });
  assert.equal(panel().getAttribute('role'), 'dialog');
  assert.equal(panel().getAttribute('aria-modal'), 'true');
  assert.equal(panel().getAttribute('aria-label'), 'New Objective', 'what its heading and the Create flyout call it');
  assert.equal(panel().dataset.mode, 'objective');
  const close = overlay().querySelector('.objective-modal-close');
  assert.equal(close.getAttribute('aria-label'), 'Close');
  assert.equal(close.title, 'Close (Esc)');

  modal.openObjectiveModal({ mode: 'new_task' });
  assert.equal(panel().getAttribute('aria-label'), 'New Task');
  assert.equal(panel().dataset.mode, 'new_task');

  i18n.setLocale('uk');
  modal.openObjectiveModal({ mode: 'objective' });
  assert.equal(panel().getAttribute('aria-label'), i18n.t('nav.newObjective'));
  assert.notEqual(panel().getAttribute('aria-label'), 'New Objective');
  assert.equal(close.getAttribute('aria-label'), i18n.t('btn.close'));
});

test('×, Escape and a backdrop click ask the page to close, each with its reason', () => {
  const calls = reset();
  fill(OBJECTIVE);
  overlay().querySelector('.objective-modal-close').click();
  key(document.getElementById('chat-input'), 'Escape');
  overlay().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  overlay().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(calls, ['button', 'escape', 'backdrop']);
  assert.equal(modal.isObjectiveModalOpen(), true, 'the page decides; the shell does not close itself');
});

test('a press that starts inside the panel never closes on the backdrop', () => {
  const calls = reset();
  fill(OBJECTIVE);
  // a text selection dragged out of the composer: mousedown in the panel, click lands on the overlay
  document.getElementById('chat-input').dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  overlay().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  // and a click inside the panel after a backdrop press
  overlay().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  panel().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(calls, []);
});

test('with no page handler the shell closes itself', () => {
  reset();
  modal.configureObjectiveModal({});
  fill(OBJECTIVE);
  key(document.getElementById('chat-input'), 'Escape');
  assert.equal(modal.isObjectiveModalOpen(), false);
});

// ── Escape ownership ────────────────────────────────────────────────────────────────────────

test('Escape belongs to whatever is above the dialog', async () => {
  let calls = reset({ covered: true });
  fill(OBJECTIVE);
  key(document.getElementById('chat-input'), 'Escape');
  assert.deepEqual(calls, [], 'an unlayered overlay (History, the lightbox, a terminal) is up');

  calls = reset();
  fill(OBJECTIVE);
  document.body.insertAdjacentHTML('beforeend', '<div id="layer"><button id="layer-btn">ok</button></div>');
  const layer = dialogFocus.activateDialogFocus({ root: document.getElementById('layer') });
  key(document.getElementById('layer-btn'), 'Escape');
  assert.deepEqual(calls, [], 'a dialog-focus layer is up');
  layer.close();

  key(document.getElementById('chat-input'), 'Escape');
  assert.deepEqual(calls, ['escape'], 'and it is the dialog\'s again once that layer is gone');
});

test('Escape typed in another body-level surface is not the dialog\'s', () => {
  const calls = reset();
  fill(OBJECTIVE);
  document.body.insertAdjacentHTML('beforeend', '<div class="portaled-menu"><input id="menu-input"></div>');
  key(document.getElementById('menu-input'), 'Escape');
  assert.deepEqual(calls, []);
  key(document.querySelector('[data-section="tasks"]'), 'Escape');
  key(document.body, 'Escape');
  assert.deepEqual(calls, ['escape', 'escape'], 'from the left menu, or with nothing focused, it is');
});

test('an open menu or an in-place edit inside the dialog takes the first Escape', () => {
  const calls = reset();
  const body = fill(OBJECTIVE + '<div class="tag-dropdown" data-offscreen="1"></div>');
  key(document.getElementById('chat-input'), 'Escape');
  assert.deepEqual(calls, ['escape'], 'a closed list that merely stays in the DOM does not count');

  for (const owner of ['<div class="import-submenu"></div>', '<span class="preview-title editing">t</span>',
    '<div class="sprint-combo-dropdown"></div>', '<div class="dep-typeahead-dropdown"></div>']) {
    calls.length = 0;
    body.insertAdjacentHTML('beforeend', `<div id="owner">${owner}</div>`);
    key(document.getElementById('chat-input'), 'Escape');
    assert.deepEqual(calls, [], owner);
    document.getElementById('owner').remove();
  }
});

test('a menu that closes itself on the same Escape does not let the dialog close too', () => {
  const calls = reset();
  const body = fill(OBJECTIVE + '<div class="import-submenu" id="menu"></div>');
  // The menu's own listener runs first in the bubble phase and removes it — as embed-menu.js does.
  const closeMenu = (event) => { if (event.key === 'Escape') document.getElementById('menu')?.remove(); };
  body.addEventListener('keydown', closeMenu);
  key(document.getElementById('chat-input'), 'Escape');
  assert.equal(document.getElementById('menu'), null, 'the menu closed');
  assert.deepEqual(calls, [], 'the dialog did not');
  key(document.getElementById('chat-input'), 'Escape');
  assert.deepEqual(calls, ['escape'], 'the next Escape is the dialog\'s');
});

test('an Escape another handler already consumed is left alone', () => {
  const calls = reset();
  fill(OBJECTIVE);
  const input = document.getElementById('chat-input');
  input.addEventListener('keydown', event => event.preventDefault());
  key(input, 'Escape');
  assert.deepEqual(calls, []);
});

test('(TPT9405) the open guide popover takes the first Escape; the next one closes the dialog', async () => {
  const guide = await import('./objective-stage.js');
  const { renderComposerHeader } = await import('./composer-header.js');
  const { default: state } = await import('./state.js');
  const calls = reset();
  const previous = state.activeTab;
  state.activeTab = 'objective';
  try {
    fill(`<div class="chat-container">${renderComposerHeader('<button id="btn-archive">History</button>', '',
      { helpHtml: guide.renderObjectiveGuideHtml() })}<textarea id="chat-input"></textarea></div>`);
  } finally {
    state.activeTab = previous;
  }
  guide.bindObjectiveGuideDismiss(document);
  const help = document.getElementById('objective-help-btn');

  key(help, 'Escape');
  assert.deepEqual(calls, ['escape'], 'closed, the popover leaves Escape to the dialog');
  calls.length = 0;

  guide.setObjectiveGuideOpen(document, true);
  const example = document.querySelector('.objective-example');
  example.focus();
  key(example, 'Escape');
  assert.deepEqual(calls, [], 'the popover closed and the dialog stayed');
  assert.equal(guide.objectiveGuideOpen(document), false);
  assert.equal(is(document.activeElement, help), true, 'focus is back on the (?) button');
  key(help, 'Escape');
  assert.deepEqual(calls, ['escape'], 'the next Escape is the dialog\'s');
});

// ── Tab cycle and focus ─────────────────────────────────────────────────────────────────────

test('Tab walks the dialog, then the left menu, and wraps — never into the board', () => {
  reset();
  fill(OBJECTIVE);
  const order = ['mode-objective', 'btn-archive', 'chat-input', 'btn-chat-send'];
  const close = overlay().querySelector('.objective-modal-close');
  const [tasks, create] = document.querySelectorAll('#left-nav-panel button');
  close.focus();
  const visited = [];
  for (let i = 0; i < 8; i++) {
    const event = key(document.activeElement, 'Tab');
    assert.equal(event.defaultPrevented, true, 'the order is the dialog\'s, not the document\'s');
    visited.push(document.activeElement.id || document.activeElement.dataset.section || 'close');
  }
  assert.deepEqual(visited, [...order, 'tasks', 'new', 'close', 'mode-objective']);
  assert.equal(visited.includes('board-btn'), false);

  close.focus();
  key(close, 'Tab', { shiftKey: true });
  assert.equal(is(document.activeElement, create), true, 'Shift+Tab from the first control wraps to the last');
  key(create, 'Tab', { shiftKey: true });
  assert.equal(is(document.activeElement, tasks), true);

  document.getElementById('board-btn').focus();
  document.activeElement.blur?.();
  key(document.body, 'Tab');
  assert.equal(is(document.activeElement, close), true, 'with nothing focused, Tab enters the dialog');
});

test('disabled and hidden controls are skipped; a covered dialog leaves Tab alone', () => {
  reset();
  fill('<div class="chat-container"><button id="a">a</button><button id="b" disabled>b</button>'
    + '<button id="c" hidden>c</button><button id="d" tabindex="-1">d</button><button id="e">e</button></div>');
  document.getElementById('a').focus();
  key(document.activeElement, 'Tab');
  assert.equal(document.activeElement.id, 'e');

  reset({ covered: true });
  fill(OBJECTIVE);
  const input = document.getElementById('chat-input');
  input.focus();
  const event = key(input, 'Tab');
  assert.equal(event.defaultPrevented, false);
  assert.equal(is(document.activeElement, input), true);
});

test('focus goes to the composer or the New Task title, and comes back from the board', () => {
  reset();
  fill(OBJECTIVE);
  assert.equal(modal.focusObjectiveModal(), true);
  assert.equal(document.activeElement.id, 'chat-input');

  fill('<div class="objective-form"><button id="mode">Task</button><input id="new-task-title"></div>');
  modal.focusObjectiveModal();
  assert.equal(document.activeElement.id, 'new-task-title');

  fill('<div class="chat-container"><button id="mode">Objective</button><textarea id="chat-input" disabled></textarea></div>');
  modal.focusObjectiveModal();
  assert.equal(document.activeElement.id, 'mode', 'a locked composer (a turn is running) is skipped');

  // focus that lands on the board behind the backdrop returns to where it was in the dialog
  const board = document.getElementById('board-btn');
  board.focus();
  assert.equal(document.activeElement.id, 'mode');

  modal.closeObjectiveModal();
  assert.equal(modal.focusObjectiveModal(), false, 'nothing to focus while closed');
});

test('closing returns focus to what opened the dialog, else to the Create item', () => {
  reset();
  const opener = document.querySelector('[data-section="new"]');
  opener.focus();
  fill(OBJECTIVE);
  modal.focusObjectiveModal();
  modal.closeObjectiveModal();
  assert.equal(is(document.activeElement, opener), true);

  // opened from a control that is gone by the time it closes (an empty-board button)
  const temp = document.createElement('button');
  document.getElementById('app').appendChild(temp);
  temp.focus();
  fill(OBJECTIVE);
  modal.focusObjectiveModal();
  temp.remove();
  modal.closeObjectiveModal();
  assert.equal(is(document.activeElement, opener), true);

  // focus that had already moved elsewhere is not pulled back
  fill(OBJECTIVE);
  const tasks = document.querySelector('[data-section="tasks"]');
  tasks.focus();
  modal.closeObjectiveModal();
  assert.equal(is(document.activeElement, tasks), true);
});

// ── 2. template.html: closing the modal ─────────────────────────────────────────────────────

function templateFunction(name) {
  const match = templateSrc.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} exists in template.html`);
  return match[0];
}

// closeCreateModal() and its helpers from source, over a fake page: one painted board, one cached
// snapshot, the modal open on `tab`.
function closeHarness({ tab = 'objective', boardTab = 'board', recording = false, pinned = false } = {}) {
  const calls = { renders: [], refreshes: [], closed: 0, nav: 0, bulk: 0, toasts: [], captured: 0, collapsed: 0, backdropClicks: 0 };
  const entry = { fingerprint: 'F1', storedAt: Date.now(), context: { project: 'p' } };
  const state = { activeTab: tab, boardTab, expandedCardMode: pinned ? 'pinned' : null };
  const context = vm.createContext({
    state, calls, Map,
    _paintedBoard: { tab: boardTab, key: 'K1' },
    _underlay: { fingerprint: 'F1', dirty: false },
    _boardTaskCache: new Map([['K1', entry]]),
    _currentKey: 'K1',
    _boardTaskFilterHash: () => context._currentKey,
    isNewSectionTab: (t = state.activeTab) => t === 'objective' || t === 'new_task',
    isTasksSectionTab: (t = state.activeTab) => ['board', 'list', 'todo', 'backlog'].includes(t),
    captureCardEdits: () => { calls.captured++; },
    collapseCard: () => { calls.collapsed++; },
    syncLeftNavFromState: () => { calls.nav++; },
    updateBulkActionBar: () => { calls.bulk++; },
    showToast: text => calls.toasts.push(text),
    t: key => key,
    loadAndRender: async options => { calls.renders.push(options); },
    refreshBoardSnapshotInBackground: (...args) => calls.refreshes.push(args),
    objectiveModal: { closeObjectiveModal: () => { calls.closed++; return true; }, isObjectiveModalOpen: () => true },
    window: { TipTask: { audioRecorder: { hasLiveFieldRecording: () => recording } } },
    document: { querySelector: selector => {
      if (selector === '.card-overlay-backdrop') return pinned ? { click: () => { calls.backdropClicks++; } } : null;
      if (selector === '#objective-modal .card-expanded') return pinned ? {} : null;
      return null;
    } },
  });
  vm.runInContext(['markBoardUnderlayDirty', 'boardUnderlayCurrent', 'closeCreateModal', 'dropCreateModalForBoardRender']
    .map(templateFunction).join('\n'), context);
  return { context, state, calls, entry };
}

test('closing with nothing changed goes back to the board without rendering or fetching it', () => {
  for (const tab of ['objective', 'new_task']) {
    const h = closeHarness({ tab, boardTab: 'backlog' });
    assert.equal(h.context.closeCreateModal('button'), true);
    assert.equal(h.state.activeTab, 'backlog', 'back on the Tasks view that was behind the modal');
    assert.equal(h.calls.closed, 1);
    assert.equal(h.calls.captured, 1, 'proposal card edits are read before the DOM goes');
    assert.equal(h.calls.nav, 1, 'left menu follows');
    assert.equal(h.calls.bulk, 1, 'the bulk bar comes back for the board');
    assert.deepEqual(h.calls.renders, [], `${tab}: no board render`);
    assert.deepEqual(h.calls.refreshes, [], `${tab}: no board fetch`);
    assert.equal(h.context._underlay, null);
  }
});

test('closing renders the board once when it changed behind the modal', () => {
  const cases = {
    'a task event patched the cached snapshot': h => { h.entry.fingerprint = 'F2'; },
    'a reload was asked for while it was open': h => { h.context.markBoardUnderlayDirty(); },
    'the fetch context moved (a drill-down was pushed)': h => { h.context._currentKey = 'K2'; },
    'the cached snapshot was dropped': h => { h.context._boardTaskCache.clear(); },
    'no board was ever painted': h => { h.context._paintedBoard = null; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = closeHarness();
    change(h);
    assert.equal(h.context.closeCreateModal('escape'), true, name);
    assert.equal(h.calls.renders.length, 1, name);
    assert.equal(h.calls.renders[0], undefined, `${name}: an in-place render, not a navigation`);
    assert.deepEqual(h.calls.refreshes, [], name);
  }
});

test('a snapshot only marked stale is re-read in the background, and rendered only if it differs', () => {
  const h = closeHarness();
  h.entry.storedAt = 0; // staleBoardTaskCache(): an aggregate event, no payload to merge
  h.context.closeCreateModal('backdrop');
  assert.deepEqual(h.calls.renders, []);
  assert.equal(h.calls.refreshes.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.refreshes[0])), ['K1', 'F1', { project: 'p' }]);
});

test('markBoardUnderlayDirty() is a no-op while no modal is open', () => {
  const h = closeHarness();
  h.context._underlay = null;
  h.context.markBoardUnderlayDirty();
  assert.equal(h.context._underlay, null);
});

test('a live field recording keeps the modal open; a pinned card takes the first Escape', () => {
  const recording = closeHarness({ recording: true });
  assert.equal(recording.context.closeCreateModal('button'), false);
  assert.equal(recording.state.activeTab, 'objective');
  assert.equal(recording.calls.closed, 0);
  assert.deepEqual(recording.calls.toasts, ['chat.closeWhileRecording']);

  const pinned = closeHarness({ pinned: true });
  assert.equal(pinned.context.closeCreateModal('escape'), false);
  assert.equal(pinned.calls.backdropClicks, 1, 'collapsed the way a click on its backdrop does');
  assert.equal(pinned.calls.closed, 0);
  // any other gesture closes, collapsing the card first so its backdrop does not outlive it
  assert.equal(pinned.context.closeCreateModal('button'), true);
  assert.equal(pinned.calls.collapsed, 1);
  assert.equal(pinned.calls.closed, 1);
});

test('closeCreateModal() does nothing on a Tasks view; a board render drops a modal still up', () => {
  const h = closeHarness({ tab: 'board' });
  assert.equal(h.context.closeCreateModal('escape'), false);
  assert.equal(h.calls.closed, 0);

  h.context.dropCreateModalForBoardRender();
  assert.equal(h.calls.closed, 1);
  assert.equal(h.calls.captured, 1);
  assert.equal(h.context._underlay, null);
  assert.deepEqual(h.calls.renders, [], 'the render in flight is the board\'s own');
});

// ── 3. Wiring ───────────────────────────────────────────────────────────────────────────────

function extractFunctionBody(source, name) {
  const start = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(start, `function ${name}() not found`);
  const nextRe = /^(?:export )?(?:async )?function \w+\(/gm;
  nextRe.lastIndex = start.index + start[0].length;
  const next = nextRe.exec(source);
  return source.slice(start.index, next ? next.index : source.length);
}

test('template.html: a Create render commits to the modal and leaves #app alone', () => {
  const impl = extractFunctionBody(templateSrc, '_loadAndRenderImpl');
  const root = impl.indexOf('const createModal = isNewSection ? objectiveModal.openObjectiveModal({ mode: state.activeTab }) : null;');
  const app = impl.indexOf("const app = createModal ? createModal.body : document.getElementById('app');");
  const createCommit = impl.indexOf('objectiveModal.renderObjectiveModalBody(app, tabContent);');
  const boardCommit = impl.indexOf('app.innerHTML = `\n    <nav class="top-nav');
  assert.ok(root !== -1 && app > root, 'the render root is chosen once, after the last await');
  assert.ok(impl.lastIndexOf('_deferRenderForDrag(options)', root) !== -1, 'after the commit-time drag check');
  assert.ok(createCommit > app && boardCommit > createCommit, 'Create branch first, the board commit in its else');
  assert.match(impl.slice(createCommit - 200, boardCommit + 20), /if \(isNewSection\) \{[\s\S]*objectiveModal\.renderObjectiveModalBody\(app, tabContent\);\s*\} else \{\s*app\.innerHTML = `/);
  // the board commit records what #app holds; nothing before the root choice names `app`
  assert.match(impl.slice(boardCommit), /_paintedBoard = \{ tab: state\.activeTab, key: cacheKey \};\s*state\.boardTab = state\.activeTab;/);
  assert.equal(/(?<![\w.#'"`-])app(?![\w-])\s*[.(]/.test(impl.slice(0, root).replace(/\/\/.*$/gm, '')), false, 'no use of app above its declaration');
  // the board's own scroll, filter pass and chain highlight are not touched by a Create render
  assert.match(impl, /if \(isNewSection\) \{[^}]*if \(wantTop\) app\.scrollTop = 0;\s*\} else if \(state\.activeTerminal\) \{/);
  assert.match(impl, /if \(!isNewSection\) applySearchFilter\(\);/);
  assert.match(impl, /if \(state\.chainHighlightedTaskId && !isNewSection\) \{/);
  assert.match(impl, /if \(createModal\?\.opened\) objectiveModal\.focusObjectiveModal\(\);/);
  // the inline-edit delegates bind once per root, so the modal's body gets them too
  assert.match(impl, /if \(!_delegateRoots\.has\(app\)\) \{\s*_delegateRoots\.add\(app\);/);
});

test('template.html: loadAndRender() paints a board before the first Create render and drops a stale modal', () => {
  const load = extractFunctionBody(templateSrc, 'loadAndRender');
  assert.match(load, /if \(isNewSectionTab\(\)\) \{\s*if \(!_paintedBoard && !\(await paintBoardBehindCreate\(options\)\)\) return;\s*\} else \{\s*dropCreateModalForBoardRender\(\);\s*\}/);
  assert.ok(load.indexOf('_deferRenderForDrag(options)') < load.indexOf('paintBoardBehindCreate(options)'));
  assert.ok(load.indexOf('paintBoardBehindCreate(options)') < load.indexOf('invalidateLoadAndRender()'));
  const paint = extractFunctionBody(templateSrc, 'paintBoardBehindCreate');
  assert.match(paint, /state\.activeTab = isTasksSectionTab\(state\.boardTab\) \? state\.boardTab : 'board';/);
  assert.match(paint, /finally \{[\s\S]*if \(isTasksSectionTab\(\)\) state\.activeTab = createTab;/);
  // a project switch repaints the board under an open modal
  assert.match(templateSrc, /clearBoardTaskCache\(\);[\s\S]{0,260}_paintedBoard = null;/);
});

test('template.html: the left menu opens, refocuses and closes the modal; Create shows a background turn', () => {
  const nav = extractFunctionBody(templateSrc, 'syncLeftNavPanel');
  assert.match(nav, /if \(section === 'tasks'\) \{[\s\S]{0,400}if \(isNewSectionTab\(\)\) \{\s*closeCreateModal\(\);/);
  // (TPT9390) Create opens through its flyout: a pick of the mode already showing refocuses the
  // modal instead of rendering it again (create-flyout.test.js runs openCreateMode()).
  assert.match(nav, /createFlyout\.mountCreateFlyout\(\{\s*trigger: panel\.querySelector\('\[data-section="new"\]'\),\s*onSelect: openCreateMode,/);
  assert.match(extractFunctionBody(templateSrc, 'openCreateMode'),
    /if \(alreadyShown\) \{\s*syncLeftNavFromState\(\);\s*objectiveModal\.focusObjectiveModal\(\);/);
  assert.match(nav, /newBtn\.classList\.toggle\('running', isStreaming && inBackground\);/);
  assert.match(nav, /isStreaming \? t\('nav\.createRunning'\) : isReady \? t\('nav\.createReady'\) : ''/);
  assert.match(templateSrc, /objectiveModal\.configureObjectiveModal\(\{\s*onRequestClose: closeCreateModal,/);
  // the two strings exist in every locale (i18n.test.js checks parity with en)
  for (const key of ['nav.createRunning', 'nav.createReady', 'chat.closeWhileRecording']) {
    assert.equal(read('i18n.js').split(key).length - 1, 4, `${key} in en, uk, zh and es`);
  }
});

test('reload routing: chat repaints stay in the modal, everything else marks the board', () => {
  for (const [file, src] of [['chat-ui.js', chatUiSrc], ['chat-task-preview.js', read('chat-task-preview.js')]]) {
    assert.match(extractFunctionBody(src, 'reload'),
      /if \(typeof window !== 'undefined' && window\.TipTask\?\.repaintCreateModal\?\.\(\)\) return;\s*document\.dispatchEvent\(new Event\('tiptask:reload'\)\);/, file);
  }
  const repaint = templateSrc.slice(templateSrc.indexOf('window.TipTask.repaintCreateModal = '));
  assert.match(repaint.slice(0, 260), /if \(!isNewSectionTab\(\)\) return false;\s*staleBoardTaskCache\(\);\s*loadAndRender\(\{ forceFresh: true \}\)/);
  assert.equal(repaint.slice(0, 260).includes('markBoardUnderlayDirty'), false, 'a chat repaint is not a board change');
  const listener = templateSrc.slice(templateSrc.indexOf("document.addEventListener('tiptask:reload'"));
  assert.match(listener.slice(0, 1400), /staleBoardTaskCache\(\);\s*markBoardUnderlayDirty\(\);\s*loadAndRender\(\{ forceFresh: true \}\)/);
});

test('chat-ui.js: the Objective view is looked up in the modal, never in the page', () => {
  assert.match(extractFunctionBody(chatUiSrc, 'refreshObjectiveContent'),
    /const current = document\.querySelector\('\.objective-modal \.chat-container'\);/);
  assert.equal(/querySelector\('\.content-area/.test(chatUiSrc), false);
  assert.equal(chatUiSrc.includes("closest('.content-area')"), false);
  // proposals that land out of sight raise the ready tick again; a tab brought on screen is seen
  assert.match(extractFunctionBody(chatUiSrc, 'notifyObjectiveCardsReady'),
    /readyTab\.chatState\.tickSeen = state\.activeTab === 'objective' && state\.activeTabId === tabId;/);
  assert.match(extractFunctionBody(chatUiSrc, 'switchTab'), /if \(state\.chatState\) state\.chatState\.tickSeen = true;/);
});

test('task-card.js: a card pinned inside the modal puts its backdrop there and takes no scroll lock', () => {
  const src = read('task-card.js');
  assert.match(extractFunctionBody(src, 'overlayHost'), /return card\.closest\('\.objective-modal'\) \|\| document\.body;/);
  assert.equal((src.match(/overlayHost\(card\)\.appendChild\(backdrop\);/g) || []).length, 2, 'both pin paths');
  assert.equal(src.includes('document.body.appendChild(backdrop)'), false);
  assert.equal((src.match(/overlayHost\(card\) === document\.body\) lockBodyScroll\(\);/g) || []).length, 2);
});

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^ *${escaped} \\{([^}]*)\\}`, 'm'));
  assert.ok(match, `${selector} { … } not found in styles.css`);
  return match[1];
}

test('styles.css: Objective keeps its chat height and New Task fits its content beside the left menu', () => {
  const overlayRule = rule('.objective-modal');
  const panelRule = rule('.objective-modal-panel');
  assert.match(overlayRule, /position: fixed;/);
  assert.match(overlayRule, /inset: 0 0 0 200px;/, 'starts at the left menu\'s edge');
  assert.match(css, /body\.left-nav-collapsed \.objective-modal \{ left: 56px; \}/);
  assert.match(overlayRule, /z-index: 1500;/, 'above the board, below the terminal overlay and the dialogs');
  assert.match(panelRule, /width: min\(1040px, 100%\);/);
  assert.match(panelRule, /height: min\(880px, 100%\);/, 'Objective keeps its height across chat turns');
  assert.equal(/max-height|min-height|fit-content|auto;/.test(panelRule.replace(/\/\*[\s\S]*?\*\//g, '')), false);
  // an expanded proposal card is position:fixed inside: nothing here may become its containing block
  for (const [name, body] of [['overlay', overlayRule], ['panel', panelRule]]) {
    assert.equal(/(?:^|\s)(?:transform|filter|backdrop-filter|will-change|contain|perspective)\s*:/.test(body), false, name);
  }
  // colours come from the palette, so every theme gets them
  assert.match(panelRule, /background: var\(--c-bg\);/);
  assert.match(panelRule, /border: 1px solid var\(--objective-modal-edge\);/);
  assert.match(panelRule, /--objective-modal-edge: color-mix\(in srgb, var\(--c-text\) 14%, transparent\);/);
  const shell = css.slice(css.indexOf('/* ── Create modal (TPT9389) ──'), css.indexOf('/* ── Chat UI ── */'));
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(shell.replace(/\/\*[\s\S]*?\*\//g, '')), false, 'no hard-coded hex colours');
  // the page behind is held still, keeping its scrollbar track where that takes room
  assert.match(css, /html\.objective-modal-open \{\s*overflow-y: hidden;\s*\}/);
  assert.match(css, /html\.objective-modal-open--gutter \{\s*scrollbar-gutter: stable;\s*\}/);
  assert.match(rule('.objective-modal-body'), /overscroll-behavior: contain;/);
  const taskPanel = rule('.objective-modal-panel[data-mode="new_task"]');
  assert.match(taskPanel, /height: auto;/);
  assert.match(taskPanel, /max-height: 100%;/);
  assert.match(rule('.objective-modal-body'), /overflow-y: auto;/, 'oversized content remains reachable');
  assert.match(rule('.objective-modal-panel[data-mode="new_task"] > .objective-modal-body'), /scrollbar-gutter: auto;/);
});

test('styles.css: narrow windows get the whole width; the Create views take their size from the modal', () => {
  const shell = css.slice(css.indexOf('/* ── Create modal (TPT9389) ──'), css.indexOf('/* ── Chat UI ── */'));
  assert.match(shell, /@media \(max-width: 768px\) \{\s*\.objective-modal \{\s*left: 56px;\s*padding: 8px;/);
  assert.match(shell, /@media \(max-width: 480px\) \{\s*\.objective-modal \{ padding: 0; \}\s*\.objective-modal-panel \{\s*border-radius: 0;/);
  assert.match(shell, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*animation: none;/);
  // The chat fills the modal body. The form and preview contribute their intrinsic height.
  assert.match(css, /\.objective-chat--empty,\s*\.objective-chat--active \{\s*height: 100%;\s*min-height: 0;\s*\}/);
  const form = rule('.objective-form');
  assert.doesNotMatch(form, /(?:min-)?height:\s*100%/);
  for (const [name, body] of [['.objective-form', form], ['.chat-container', rule('.chat-container')]]) {
    assert.equal(/100d?vh|max-width|--chat-tab-count/.test(body.replace(/\/\*[\s\S]*?\*\//g, '')), false, name);
  }
  assert.equal(css.includes('--chat-chrome-above'), false);
  assert.equal(css.includes('.top-nav--bare'), false, 'the page-era bare top nav is gone with the Create page');
  assert.equal(templateSrc.includes('top-nav--bare'), false);
  // the left menu's Create item: the arc while a turn runs, the green tick once proposals wait
  // unseen (create-flyout.test.js pins that the two are never painted together)
  assert.match(css, /\.left-nav-btn--primary\.loading \.left-nav-icon::after \{[^}]*border-top-color: var\(--c-primary-border\);/);
  assert.match(css, /\.left-nav-btn--primary\.ready:not\(\.loading\):not\(\.running\) \.left-nav-ready-tick \{[^}]*color: var\(--c-success\);/);
});

// (TPT9452) Two content frames. Inside the dialog's edge the Objective view draws one content
// outline of its own, the composer's textarea. The transcript and the composer sit on the dialog's
// ground with no panel, card or rule around or between them. New Task keeps its card.
// (TPT9515) Buttons and selects are not frames: the heading row's buttons and the composer's
// controls are bordered as everywhere else in the app; the session tabs, like the app's other tab
// strips, are told apart by their ground. Real Chrome proves the rendering; this pins the rules.
const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
// Every innermost rule of the sheet as [selectors, body]; an @media wrapper is not a rule.
const cssRules = [...plainCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(m => [m[1].split(',').map(part => part.trim().replace(/\s+/g, ' ')), m[2]]);
const rulesFor = selector => cssRules.filter(([selectors]) => selectors.includes(selector));
// A selector's own rule: the first that lists it (narrow-window overrides come later in the sheet).
function baseRule(selector) {
  const found = rulesFor(selector);
  assert.ok(found.length > 0, `${selector} { … } not found in styles.css`);
  return found[0][1];
}
// The rule that lists `selector` and declares `property`.
function ruleWith(selector, property) {
  const found = rulesFor(selector).filter(([, body]) => new RegExp(`(?:^|[\\s;])${property}\\s*:`).test(body));
  assert.equal(found.length, 1, `${selector} { ${property} }: expected one rule, found ${found.length}`);
  return { selectors: found[0][0], body: found[0][1] };
}
const FRAME_PAINT = /(?:^|[\s;])(?:border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width))?|border-radius|background(?:-color)?|box-shadow|outline)\s*:/;

test('styles.css: the Objective view has two frames, the dialog\'s edge and the composer\'s textarea', () => {
  // The two frames.
  assert.match(baseRule('.objective-modal-panel'), /border: 1px solid var\(--objective-modal-edge\);/);
  assert.match(baseRule('.chat-input-area textarea'), /border: 1px solid var\(--c-border-input\);/);
  assert.match(baseRule('.chat-input-area textarea:focus'), /border-color: var\(--c-primary-border\);/);

  // No panel around the transcript and the composer: the wrapper and its rules are gone, and the
  // two are direct children of the view.
  assert.equal(/\.chat-body\b/.test(plainCss), false, 'no .chat-body rule is left');
  const render = chatUiSrc.slice(chatUiSrc.indexOf('export function renderObjectiveContent('), chatUiSrc.indexOf('export function refreshObjectiveContent('));
  assert.equal(render.includes('chat-body'), false, 'renderObjectiveContent() builds no panel wrapper');
  assert.match(render, /<div class="objective-stage-slot" id="objective-stage-slot">[^\n]*<\/div>\s*<div class="chat-messages" id="chat-messages"/);
  assert.match(render, /\$\{messagesHtml\}\s*<\/div>\s*<div class="chat-input-area">/, 'the composer follows the transcript directly');

  // The composer: no card, no rule above it, no ground of its own, in either layout.
  const composerRules = cssRules.filter(([selectors]) => selectors.some(sel => /(?:^| )\.chat-input-area$/.test(sel)));
  assert.ok(composerRules.length >= 2, 'the composer\'s own rule and the empty layout\'s');
  for (const [selectors, body] of composerRules) {
    assert.equal(FRAME_PAINT.test(body), false, `${selectors.join(', ')} paints no frame or ground`);
  }
  assert.equal(rulesFor('.objective-chat--active .chat-input-area').length, 0, 'the active layout adds nothing to the composer');

  // The transcript: on the dialog's ground, its scrollbar track always reserved, so a message's
  // edge stays level with the textarea's.
  const transcript = baseRule('.objective-chat--active .chat-messages');
  assert.match(transcript, /background: transparent;/);
  assert.match(transcript, /overflow-y: auto;/);
  assert.match(transcript, /scrollbar-gutter: stable;/);
  assert.match(transcript, /margin-inline: calc\(-1 \* var\(--transcript-room\)\) calc\(-1 \* \(var\(--transcript-room\) \+ 10px\)\);/);
  assert.equal(/(?:^|[\s;])(?:border(?:-[a-z]+)*|box-shadow|outline)\s*:/.test(transcript), false, 'no edge around the transcript');
  const body = baseRule('.objective-modal-body:has(> .objective-chat--active)');
  assert.match(body, /scrollbar-gutter: auto;/);
  assert.match(body, /padding-inline: var\(--objective-modal-inset\);/);

  // A reply has no bubble, so a reply on its way is bare typing dots; it spans the column.
  const reply = baseRule('.objective-chat--active .chat-bubble--assistant');
  for (const decl of ['padding: 0;', 'border: 0;', 'border-radius: 0;', 'background: transparent;', 'box-shadow: none;']) {
    assert.equal(reply.includes(decl), true, `reply: ${decl}`);
  }
  assert.match(baseRule('.objective-chat--active .chat-msg--assistant'), /max-width: 100%;/);
  assert.match(baseRule('.objective-chat--active .chat-progress-stage'), /color: var\(--c-text-secondary\);\s*opacity: 1;/);

  // New Task keeps its card.
  const card = rulesFor('.new-task-composer-card').map(([, ruleBody]) => ruleBody).join('\n');
  for (const decl of ['border: 1px solid var(--c-border);', 'border-radius: 16px;', 'background: var(--c-bg-card);', 'box-shadow: 0 10px 28px var(--c-shadow);']) {
    assert.equal(card.includes(decl), true, `New Task card: ${decl}`);
  }
});

test('styles.css: Objective buttons and the shared picker use the app borders, and tabs and notices have no outline', () => {
  // (TPT9515) The heading row's (?), console and History buttons are bordered buttons with the
  // edge, ground and radius of the composer's File and Import buttons — the tokens Task Edit's
  // header buttons use too: a 1px --c-border edge on --c-bg-card. Hover is the accent tint.
  const declaration = (body, property) => (body.match(new RegExp(`(?:^|[\\s;])${property}\\s*:\\s*([^;]+);`)) || [])[1];
  const trigger = rulesFor('.embed-menu-trigger')[0];
  assert.deepEqual(trigger[0], ['.embed-menu-trigger', '.import-menu-trigger'], 'File and Import share one base look');
  assert.equal(declaration(trigger[1], 'border'), '1px solid var(--c-border)');
  assert.equal(declaration(trigger[1], 'background'), 'var(--c-bg-card)');
  assert.equal(declaration(baseRule('.modal-top-bar button'), 'border'), '1px solid var(--c-border)', 'Task Edit\'s header buttons');
  assert.equal(declaration(baseRule('.modal-top-bar button'), 'background'), 'var(--c-bg-card)', 'Task Edit\'s header buttons');
  for (const selector of ['.btn-archive', '.chat-console-toggle', '.objective-help-btn']) {
    const body = baseRule(selector);
    for (const property of ['border', 'background', 'border-radius']) {
      assert.equal(declaration(body, property), declaration(trigger[1], property), `${selector}: the File button's ${property}`);
    }
  }

  // (TPT9515) The composer's controls have their own bordered look, the one they have in the task
  // chat, New Task and Task Edit: no rule scoped to the composer repaints their edge or clears
  // their ground (TPT9452 had set both transparent there). Send stays the filled primary button.
  const composerControl = /\.chat-input-area\b.*(?:\.objective-model-trigger|\.embed-menu-trigger|\.import-menu-trigger|\.btn-clear-draft|\.audio-rec-btn|\.btn-chat-(?:send|stop|retry))/;
  const scoped = cssRules.filter(([selectors]) => selectors.some(sel => composerControl.test(sel)));
  assert.ok(scoped.length >= 3, 'the composer keeps its open-menu, focus-ring and layout rules');
  for (const [selectors, body] of scoped) {
    assert.equal(/(?:^|[\s;])border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width))?\s*:/.test(body), false, `${selectors.join(', ')}: repaints no edge`);
    assert.equal(/transparent|none|(?:^|[\s;])background\s*:/.test(body), false, `${selectors.join(', ')}: clears no ground`);
  }
  assert.equal(declaration(baseRule('.agent-picker-trigger'), 'border'), '1px solid var(--c-border-input)');
  assert.equal(declaration(baseRule('.agent-picker-trigger'), 'background'), 'var(--c-bg-card)');
  assert.equal(declaration(baseRule('.btn-clear-draft'), 'border'), '1px solid var(--c-danger-border)');
  assert.equal(declaration(baseRule('.audio-rec-btn.voice-btn-emphasis'), 'border'), '1px solid var(--c-primary)');
  const send = baseRule('.btn-chat-send');
  assert.equal(declaration(send, 'border'), '1px solid var(--c-primary)');
  assert.equal(declaration(send, 'background'), 'var(--c-primary)');
  assert.equal(declaration(send, 'color'), 'var(--c-on-primary)');
  // The close button is the one bare control, as Task Edit's and Settings' × are.
  assert.equal(declaration(baseRule('.objective-modal-close'), 'border'), '0');
  assert.match(baseRule('.modal-top-bar button.btn-modal-close'), /border-color: transparent;/);

  // The session tabs and the add-tab button show no outline, like the app's other tab strips
  // (Task Edit's segmented tabs, Settings' underline tabs): the selected tab is its tint. Notices
  // are a ground, not a box, and the load-earlier row is bare.
  for (const selector of ['.chat-tab', '.chat-tab-add', '.objective-example', '.chat-discuss-note', '.chat-retry-banner']) {
    const body = baseRule(selector);
    assert.match(body, /border: 1px solid transparent;/, `${selector}: transparent border`);
    assert.equal(/dashed|(?:^|[\s;])border-color\s*:/.test(body), false, `${selector}: no dashed or coloured edge`);
  }
  assert.match(ruleWith('.new-obj-upload-error', 'border').body, /border: 1px solid transparent;/);
  assert.equal(FRAME_PAINT.test(baseRule('.chat-history-banner')), false, 'the load-earlier row is bare');
  assert.match(ruleWith('.chat-tab--active', 'background').body, /background: var\(--c-primary-light\);/);

  // Hover is the accent tint and moves no edge; a File or Import menu that is open keeps it.
  assert.match(baseRule('.embed-menu-trigger:hover'), /background: var\(--c-primary-light\);/);
  for (const selector of ['.chat-tab:hover', '.chat-tab-add:hover:not(:disabled)', '.btn-archive:hover', '.chat-console-toggle:hover',
    '.objective-help-btn:hover', '.objective-example:hover']) {
    const hoverBody = baseRule(selector);
    assert.match(hoverBody, /background: var\(--c-primary-light(?:er)?\);/, `${selector}: a ground`);
    assert.equal(/(?:^|[\s;])(?:border|outline)[\w-]*\s*:/.test(hoverBody), false, `${selector}: no edge`);
  }
  const open = ruleWith('.chat-input-area .embed-menu-trigger[aria-expanded="true"]', 'background-color');
  assert.deepEqual(open.selectors, ['.chat-input-area .objective-model-trigger[aria-expanded="true"]', '.chat-input-area .embed-menu-trigger[aria-expanded="true"]', '.chat-input-area .import-menu-wrap:has(> .import-submenu) > .import-menu-trigger']);
  assert.match(open.body, /background-color: var\(--c-primary-light\);\s*color: var\(--c-primary-text\);/);

  // Focus rings: --c-primary-border, the 3:1 non-text accent. The tab bar scrolls sideways and
  // clips its children, so a chip's ring is drawn inside it.
  const tabRing = ruleWith('.chat-tab:focus-visible', 'box-shadow');
  assert.match(tabRing.body, /box-shadow: inset 0 0 0 2px var\(--c-primary-border\);/);
  assert.deepEqual(tabRing.selectors, ['.chat-tab:focus-visible', '.chat-tab-add:focus-visible']);
  const headRing = ruleWith('.btn-archive:focus-visible', 'box-shadow');
  assert.match(headRing.body, /box-shadow: 0 0 0 2px var\(--c-primary-border\);/);
  assert.deepEqual(headRing.selectors, ['.btn-archive:focus-visible', '.chat-console-toggle:focus-visible']);
  assert.match(baseRule('.objective-help-btn:focus-visible'), /box-shadow: 0 0 0 2px var\(--c-primary-border\);/);
  assert.match(baseRule('.objective-modal-close:focus-visible'), /box-shadow: 0 0 0 2px var\(--c-primary-border\);/);
  const ring = ruleWith('.chat-input-area .objective-model-trigger:focus-visible', 'outline');
  assert.match(ring.body, /outline: 2px solid var\(--c-primary-border\);\s*outline-offset: 2px;/);
  assert.deepEqual(ring.selectors, [
    '.chat-input-area .objective-model-trigger:focus-visible', '.chat-input-area .embed-menu-trigger:focus-visible',
    '.chat-input-area .import-menu-trigger:focus-visible', '.chat-input-area .btn-clear-draft:focus-visible',
    '.chat-input-area .btn-chat-send:focus-visible', '.chat-input-area .btn-chat-stop:focus-visible',
    '.chat-input-area .btn-chat-retry:focus-visible', '.chat-input-area .audio-rec-btn:focus-visible', '.chat-save-bar button:focus-visible',
  ]);
});

// ── 4. A save closes only its own chat tab (TPT9454) ───────────────────────────────────────
// Real code end to end: the two save paths from chat-task-preview.js (Save Tasks' click handler,
// and checkAllCardsHandled(), which per-card Accept, Reject and Discard call once a reply is
// finished), the chat teardown cleanupChat() (console-modal.js), repaintAfterSavedChatClosed() and
// reload() (chat-ui.js), template.html's repaintCreateModal(), 'tiptask:reload' listener,
// loadAndRender() and dropCreateModalForBoardRender(), and the Create modal shell above. Stubbed:
// the network, and the render itself — it records what it paints and, for a Create tab, opens the
// modal as _loadAndRenderImpl()'s render root does.

const { attachOriginalSpecPayload, getOriginalSpec } = await import('./objective-spec-payload.js');
const { missingSourceRefsBlock } = await import('../server/spec-comment.js');
const { attachNewTagsPayload } = await import('./objective-new-tags.js');
const originTask = await import('./objective-origin-task.js');
const { shouldCreateObjectiveParent, buildObjectiveParentTask, insertObjectiveParent, newObjectiveParentClientId } = await import('./objective-parent-task.js');
const { buildUsedIds, upsertTaskEntry } = await import('./utils.js');
const { normalizeSingleItemList } = await import('./description-list.js');
const { reconcileModifiedCards } = await import('./modified-task-merge.js');

const moduleBody = src => src.replace(/^import[\s\S]*?;\n/gm, '').replace(/^export \{[^}]+\};/gm, '').replace(/^export /gm, '');
function statementFrom(source, head, end) {
  const at = source.indexOf(head);
  assert.notEqual(at, -1, head);
  return source.slice(at, source.indexOf(end, at) + end.length);
}

// An objective chat whose reply proposes two new tasks, none saved yet.
function objectiveChat(label) {
  const cards = [1, 2].map(n => ({ type: 'new', task: {
    id: `${label}${n}`, title: `${label} task ${n}`, description: `Do part ${n} of ${label}.`,
    status: 'pending', priority: 3, category: 'CODING', tags: [], dependencies: [],
  } }));
  return { taskId: `obj-${label}`, messages: [
    { role: 'user', content: `${label} objective` },
    { role: 'assistant', content: 'Plan', cards, acceptedMask: [true, true], confirmedMask: [false, false], _existingTasksSnapshot: new Map() },
  ] };
}

// The page with the Create modal open on its Objective view: one tab per entry of `tabs` (a label
// for a chat, null for an empty tab from +), the last one on screen, the board painted behind.
function createModalPage(tabs, { onWrite = () => {} } = {}) {
  reset();
  modal.openObjectiveModal({ mode: 'objective' });
  const tabsState = tabs.map((label, i) => {
    const chatState = label ? objectiveChat(label) : null;
    return { tabId: chatState ? chatState.taskId : `obj-new-${i}`, title: label || '', status: 'done', chatState };
  });
  const state = {
    activeTab: 'objective', boardTab: 'board', expandedCardMode: null, pendingScrollTop: false,
    tabsState, chatState: tabsState.at(-1).chatState, activeTabId: tabsState.at(-1).tabId,
    currentUser: { id: 1 }, collapsedTiers: new Set(), expandedTiers: new Set(),
    chatPersistEpoch: 0, cleanupInProgress: false, sessionAgent: 'claude',
  };
  const log = { renders: [], tabBar: 0, writes: 0, toasts: [] };
  const listeners = {};
  const clicks = {};
  const shared = { state, console, Map, Set, Date, window: { TipTask: {} } };

  const page = vm.createContext({
    ...shared, objectiveModal: modal, log, _paintedBoard: { tab: 'board', key: 'K1' }, _underlay: { fingerprint: 'F1', dirty: false },
    _boardTaskCache: new Map([['K1', { fingerprint: 'F1', storedAt: Date.now(), context: null }]]), _boardTaskFilterHash: () => 'K1',
    document: { querySelector: selector => document.querySelector(selector), addEventListener: (type, fn) => { listeners[type] = fn; } },
    captureCardEdits() {}, collapseCard() {}, syncLeftNavFromState() {}, updateBulkActionBar() {}, showToast() {}, t: key => key,
    staleBoardTaskCache() {}, refreshBoardSnapshotInBackground() {}, isHiddenViewTab: () => false, _deferRenderForDrag: () => false,
    invalidateLoadAndRender: () => 1, perfStart() {}, perfEnd() {}, _canUseBoardTaskCache: () => false,
  });
  vm.runInContext([
    ...['isTasksSectionTab', 'isNewSectionTab', 'markBoardUnderlayDirty', 'boardUnderlayCurrent', 'closeCreateModal',
      'dropCreateModalForBoardRender', 'loadAndRender'].map(templateFunction),
    `async function _loadAndRenderImpl(options) {
      log.renders.push({ tab: state.activeTab, forceFresh: !!options.forceFresh, top: !!(options.scrollToTop || state.pendingScrollTop) });
      if (isNewSectionTab()) objectiveModal.openObjectiveModal({ mode: state.activeTab });
    }`,
    statementFrom(templateSrc, 'window.TipTask.repaintCreateModal = ', '\n};'),
    statementFrom(templateSrc, "document.addEventListener('tiptask:reload', ", '\n});'),
  ].join('\n'), page);

  const ui = vm.createContext({
    ...shared, Event: class { constructor(type) { this.type = type; } }, renderTabBarOnly: () => { log.tabBar++; },
    document: { dispatchEvent: event => listeners[event.type]?.(event) },
  });
  vm.runInContext(moduleBody(extractFunctionBody(chatUiSrc, 'reload') + extractFunctionBody(chatUiSrc, 'repaintAfterSavedChatClosed')), ui);

  const teardown = vm.createContext({
    ...shared, WebSocket: { CONNECTING: 0, OPEN: 1 }, CHAT_CLEANUP_GUARD_MS: 500, setTimeout: () => 0, CustomEvent: class {},
    document: { getElementById: () => null, dispatchEvent() {} }, sessionStorage: { removeItem() {} },
    objectiveTag: id => `objective-${id}`, clearDebounce() {}, dismissNotification() {}, clearDraft() {},
    CHAT_STATE_KEY: 'chat-state', DRAFT_KEY_OBJECTIVE: 'draft', LAST_PROMPT_KEY: 'prompt',
    fetchWithRetry: async () => ({ ok: true }), projectHeader: () => ({}),
  });
  vm.runInContext(moduleBody(extractFunctionBody(read('console-modal.js'), 'cleanupChat')), teardown);

  const preview = vm.createContext({
    ...shared, ...originTask, attachOriginalSpecPayload, getOriginalSpec, missingSourceRefsBlock, attachNewTagsPayload,
    shouldCreateObjectiveParent, buildObjectiveParentTask, insertObjectiveParent, newObjectiveParentClientId,
    buildUsedIds, upsertTaskEntry, normalizeSingleItemList, reconcileModifiedCards,
    getLocale: () => 'en', piTaskPickError, translate: key => key, projectHeader: () => ({}),
    isStartName: status => status === 'pending', startName: () => 'pending', loadStatuses: async () => [],
    captureCardEdits() {}, syncObjectiveStage() {}, noteObjectiveSaved() {}, showSavingIndicator() {}, hideSavingIndicator() {},
    showSaveToast() {}, saveChatState() {}, discardUnsavedProposals() {}, showToast: (text, type) => log.toasts.push(text),
    cleanupChat: teardown.cleanupChat, repaintAfterSavedChatClosed: ui.repaintAfterSavedChatClosed,
    document: { getElementById: id => (id === 'chat-messages' ? { addEventListener: (type, fn) => { clicks[type] = fn; } } : null) },
    async fetchWithRetry(url, options) {
      if (url.startsWith('./TODO.md')) return { ok: true, text: async () => '```json\n{"tasks":[]}\n```' };
      if (url === '/api/resolve-sprints') {
        return { ok: true, status: 200, json: async () => ({ changes: JSON.parse(options.body).changes, autoBumped: [] }) };
      }
      log.writes++;
      onWrite(page);
      // The two new tasks are saved under a parent task; the API answers with the real key it reserved for it.
      const sent = JSON.parse(options.body.match(/```json\s*\n([\s\S]*?)```/)[1]);
      const idRemap = Object.fromEntries(sent.tasks.filter(task => task.isObjective).map(task => [task.id, 'TPT90']));
      return { ok: true, json: async () => ({ idRemap }) };
    },
  });
  vm.runInContext(`${moduleBody(read('chat-task-preview.js'))}\nattachCardHandlers();`, preview);

  // How the chat on screen gets saved: its Save Tasks button, or each card's Accept landing.
  async function save(how) {
    const cs = state.chatState;
    if (how === 'Save Tasks') {
      await clicks.click({ target: { closest: selector => (selector === '.chat-save-btn' ? { dataset: { msgIdx: '1' }, disabled: false } : null) } });
    } else {
      cs.messages[1].confirmedMask = [true, true];
      assert.equal(preview.checkAllCardsHandled(cs), true, 'the reply is finished');
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return { state, log, preview, save, tab: label => tabsState.find(t => t.title === label) };
}

const SAVE_PATHS = ['Save Tasks', 'Accept'];
// The renders as plain data: they are built inside the vm, whose objects have their own prototype.
const rendersOf = p => JSON.parse(JSON.stringify(p.log.renders));

test('(TPT9454) a save with another objective tab open closes only its own tab; the modal stays on that tab', async () => {
  for (const how of SAVE_PATHS) {
    const p = createModalPage(['Alpha', 'Bravo']);
    const alpha = p.tab('Alpha');
    await p.save(how);
    assert.equal(modal.isObjectiveModalOpen(), true, `${how}: the Create modal stays open`);
    assert.equal(p.state.activeTab, 'objective', how);
    assert.deepEqual(p.state.tabsState.map(t => t.title), ['Alpha'], `${how}: only the saved chat's tab closed`);
    assert.equal(p.state.activeTabId, 'obj-Alpha', how);
    assert.equal(p.state.chatState === alpha.chatState, true, `${how}: the remaining tab is on screen`);
    assert.deepEqual(alpha.chatState.messages[1].confirmedMask, [false, false], `${how}: its proposals are untouched`);
    assert.deepEqual(alpha.chatState.messages[1].acceptedMask, [true, true], how);
    assert.deepEqual(rendersOf(p), [{ tab: 'objective', forceFresh: true, top: false }], `${how}: one modal repaint, no board render`);
    assert.equal(p.log.writes, how === 'Save Tasks' ? 1 : 0, how);
  }

  // An empty tab from + counts as an open tab: the modal shows its composer.
  for (const how of SAVE_PATHS) {
    const p = createModalPage([null, 'Alpha']);
    await p.save(how);
    assert.equal(modal.isObjectiveModalOpen(), true, how);
    assert.equal(p.state.activeTab, 'objective', how);
    assert.equal(p.state.activeTabId, 'obj-new-0', how);
    assert.equal(p.state.chatState, null, how);
  }

  // A chat that finishes in a background tab leaves the modal and the tab on screen alone (TPT525).
  const p = createModalPage(['Alpha', 'Bravo']);
  p.tab('Alpha').chatState.messages[1].confirmedMask = [true, true];
  assert.equal(p.preview.checkAllCardsHandled(p.tab('Alpha').chatState), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(modal.isObjectiveModalOpen(), true);
  assert.equal(p.state.activeTabId, 'obj-Bravo');
  assert.deepEqual(rendersOf(p), [], 'no render: the strip alone is patched');
  assert.equal(p.log.tabBar, 1);
});

test('(TPT9454) a save in the last objective tab closes the modal and renders the board at its top', async () => {
  for (const how of SAVE_PATHS) {
    const p = createModalPage(['Alpha']);
    p.state.sessionAgent = 'claude';
    await p.save(how);
    assert.equal(modal.isObjectiveModalOpen(), false, `${how}: the Create modal closed`);
    assert.equal(p.state.activeTab, 'board', how);
    assert.deepEqual(p.state.tabsState, [], how);
    assert.equal(p.state.chatState, null, how);
    assert.equal(p.state.sessionAgent, null, `${how}: a finished objective forgets the session's agent pick`);
    assert.deepEqual(rendersOf(p), [{ tab: 'board', forceFresh: true, top: true }], `${how}: one fresh board render, at its top`);
  }
});

test('(TPT9454) Save Tasks that finishes after the user closed the modal moves nothing and says so', async () => {
  const p = createModalPage(['Alpha'], { onWrite: page => { page.state.boardTab = 'backlog'; page.closeCreateModal('button'); } });
  await p.save('Save Tasks');
  assert.equal(modal.isObjectiveModalOpen(), false);
  assert.equal(p.state.activeTab, 'backlog', 'still on the Tasks view the user went back to');
  assert.deepEqual(p.state.tabsState, []);
  assert.deepEqual(p.log.toasts, ['chat.objectiveSaved']);
  assert.equal(rendersOf(p).every(r => r.tab === 'backlog' && !r.top), true, JSON.stringify(rendersOf(p)));
});

// ── 5. (TPT9607) The transcript keeps the reader's place across the file viewer ─────────────────
// Opening a file docks the drawer in the body (the chat becomes a slim column, so every message
// wraps much taller) and the panel moves to the board area; closing the last tab undoes both. The
// transcript keeps the reader's place: the link just clicked stays where it was in the view, the
// message cut by the top edge keeps its share above the edge, and a transcript at its end stays
// there — placed at once, past the transcript's smooth scrolling. happy-dom lays nothing out, so
// the transcript's geometry is emulated: message heights and the view by the body's drawer class.
test('(TPT9607) New Objective keeps the reader\'s place in the transcript when a file opens and closes', (t) => {
  reset();
  // The drawer's frame hooks, as the browser has them (this file installs no others).
  for (const name of ['requestAnimationFrame', 'cancelAnimationFrame']) {
    const had = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value: window[name].bind(window), configurable: true, writable: true });
    t.after(() => { if (had) Object.defineProperty(globalThis, name, had); else delete globalThis[name]; });
  }
  const HEIGHTS = [120, 70, 260, 70, 340, 90, 300, 80];
  const items = HEIGHTS.map((_, i) => `<div class="chat-message"><p>Message ${i + 1}, see <a href="docs/f${i}.md">f${i}</a></p></div>`);
  const body = fill(`<div class="chat-container"><div id="chat-messages" class="chat-messages">${items.join('')}</div>`
    + '<textarea id="chat-input"></textarea></div>');
  const scroller = body.querySelector('#chat-messages');
  const messages = [...scroller.children];
  const slim = () => body.classList.contains('objective-modal-body--with-drawer');
  const view = () => (slim() ? { top: 90, height: 600 } : { top: 110, height: 500 });
  const heightOf = i => HEIGHTS[i] * (slim() ? 2.5 : 1);
  const above = i => HEIGHTS.slice(0, i).reduce((sum, _, j) => sum + heightOf(j), 0);
  const maxScroll = () => Math.max(0, above(HEIGHTS.length) - view().height);
  let pos = 0;
  const at = () => Math.min(pos, maxScroll()); // a shorter transcript clamps the position at once
  const behaviors = [];
  Object.defineProperties(scroller, {
    scrollTop: { configurable: true, get: at, set: value => { pos = Math.min(Math.max(0, Math.round(value)), maxScroll()); } },
    scrollHeight: { configurable: true, get: () => above(HEIGHTS.length) },
    clientHeight: { configurable: true, get: () => view().height },
  });
  scroller.scrollTo = ({ top, behavior }) => { behaviors.push(behavior); scroller.scrollTop = top; };
  const rect = (top, height) => ({ top, bottom: top + height, height, left: 0, right: 300, width: 300, x: 0, y: top });
  const proto = window.HTMLElement.prototype;
  const realRect = proto.getBoundingClientRect;
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (this === scroller) return rect(view().top, view().height);
    const i = messages.indexOf(this.closest('.chat-message'));
    if (i < 0 || !scroller.contains(this)) return rect(0, 0);
    const top = view().top - at() + above(i);
    return this.tagName === 'A' ? rect(top + Math.round(heightOf(i) * 0.4), 20) : rect(top, heightOf(i));
  };
  t.after(() => { proto.getBoundingClientRect = realRect; modal.objectiveFileDrawer(null); });
  const offsetOf = el => el.getBoundingClientRect().top - view().top;
  const file = () => Object.assign(document.createElement('article'), { textContent: 'file' });
  const drawer = modal.objectiveFileDrawer('one');

  // 1. The link just clicked (focused, in view) stays where it was in the view.
  const link = messages[4].querySelector('a');
  scroller.scrollTop = above(4) - 150;
  link.focus();
  const before = offsetOf(link);
  assert.ok(before > 0 && before < view().height, `the link is in view (${before})`);
  drawer.open({ id: 'f', title: 'f', body: file() });
  assert.equal(slim(), true, 'the slim column');
  assert.ok(Math.abs(offsetOf(link) - before) <= 1, `the clicked link stays put: ${before} → ${offsetOf(link)}`);
  assert.deepEqual(behaviors, ['instant'], 'placed at once, not smoothly');

  // 2. Closing: the message cut by the top edge keeps the same share of it above the edge.
  scroller.scrollTop = above(4) + Math.round(heightOf(4) * 0.6);
  const share = () => -offsetOf(messages[4]) / heightOf(4);
  const shareBefore = share();
  assert.ok(shareBefore > 0.55 && shareBefore < 0.65, `the edge cuts message 5 (${shareBefore})`);
  drawer.closeAll();
  assert.equal(slim(), false, 'back to the wide transcript');
  assert.ok(Math.abs(share() - shareBefore) < 0.01, `same share above the edge: ${shareBefore} → ${share()}`);

  // 3. At its end it stays at its end, both ways.
  scroller.scrollTop = maxScroll();
  drawer.open({ id: 'g', title: 'g', body: file() });
  assert.equal(scroller.scrollTop, maxScroll(), 'still at its end in the slim column');
  assert.ok(maxScroll() > 0);
  drawer.closeAll();
  assert.equal(scroller.scrollTop, maxScroll(), 'and in the wide one');
});
