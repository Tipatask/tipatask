import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { Window } from 'happy-dom';

// (TPT9390) The Create flyout: the left menu's Create item opens a menu to its right with New
// Objective and New Task, and a pick opens the Create modal in that mode. The Objective / Task
// tabs that used to sit at the top of the modal are gone. Four layers are covered here —
//   1. create-flyout.js, the menu, for real in happy-dom (roles, the three ways it opens, the
//      keys, a pick, every way it closes, who owns an Escape next to the Create modal, and
//      (TPT9434) how it opens over the task workspace, inside that dialog's focus layer);
//   2. composer-header.js: the modal's header names the mode and holds no switch;
//   3. template.html's openCreateMode() / leaveTaskSurfacesForNav(), run from source in a vm:
//      each entry opens the right mode;
//   4. what cannot run under node (template.html's mounting, styles.css's placement and
//      palette use, the locale tables), as source scans and palette arithmetic.
// (TPT9435) The Create item's own activity mark — the spinner arc while a turn runs, the green
// tick once proposals wait unseen, never both — is covered the same ways: template.html's
// syncLeftNavPanel() run from source over the real item markup, then source scans and palette
// arithmetic for what styles.css paints. (TPT9667) The tick is the shape of a ready session's
// tick on its row and its tab header (session-tick.js, an SVG), not a dot, and the burger menu's
// Create row has the same two marks in place of the ⟳ and ✓ text glyphs (template.html's
// mobileCreateItemHtml(), run from source too). (TPT9700) On the left menu's item the tick is
// centred over the + icon, layered above it, while the + is dimmed: styles.css's geometry and
// dimming are source scans, and the palette arithmetic covers the dimmed + as well.
// (TPT9600) The session rows under New Objective — one per objective session that is not saved
// yet — are covered on the same four layers: the rows themselves in happy-dom (what each shows,
// the keys, a pick, a row that goes), template.html's getObjectiveSessions() and a row's pick
// through openCreateMode() run from source, then source scans and palette arithmetic.
// (TPT9601) The New Objective entry stands for the new-objective prompt alone — the objective tab
// that was not submitted yet. It carries no session's status, it is the current item only while
// no session is on screen, and its pick opens that prompt and touches no session (the prompt's
// tab is found or made by chat-ui.js showNewObjectivePrompt(), which chat-tab-navigation.test.js
// runs from source). A session's state shows on its row here and on its tab header there.
// (TPT9665) A session has two marks, on its row and on its tab header alike — a spinner while its
// plan runs, a green tick (session-tick.js, an SVG) once it is in — and none otherwise: no ring,
// no dot. A row asks chat-ui.js tabMark() for its state, so that function runs from source here
// too.

const window = new Window({ url: 'http://127.0.0.1:4455/todo.html' });
for (const [key, value] of Object.entries({
  window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
  Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent,
  KeyboardEvent: window.KeyboardEvent, MouseEvent: window.MouseEvent,
  MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
})) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

const flyout = await import('./create-flyout.js');
const { CREATE_MODES, createMode } = await import('./create-modes.js');
// (TPT9618) The session rows' titles come from objective-parent-task.js, as on the page, where
// template.html reaches it through chat-ui.js.
const { sessionNameFromPrompt } = await import('./objective-parent-task.js');
const { SESSION_TICK } = await import('./session-tick.js');
const modal = await import('./objective-modal.js');
const i18n = await import('./i18n.js');
const dialogFocus = await import('./dialog-focus.js');
const { renderComposerHeader } = await import('./composer-header.js');
const state = (await import('./state.js')).default;

const read = name => readFileSync(new URL('./' + name, import.meta.url), 'utf8');
const templateSrc = read('template.html');
const css = read('styles.css');
const boardSrc = read('task-board.js');

// happy-dom lays nothing out: every element gets one client rect unless it is hidden, which is
// all objective-modal.js asks ("is it displayed").
window.HTMLElement.prototype.getClientRects = function getClientRects() {
  return this.closest('[hidden]') ? [] : [{ width: 10, height: 10 }];
};

const host = () => document.getElementById('create-flyout');
const menu = () => host().querySelector('.create-flyout-menu');
const entries = () => [...host().querySelectorAll('.create-flyout-item')];
const entry = mode => host().querySelector(`.create-flyout-item[data-mode="${mode}"]`);
// (TPT9600) The session rows under New Objective, and the group that holds them. A row is looked
// up by its data, not by an attribute selector: a session id is free text.
const group = () => host().querySelector('.create-flyout-sessions');
const rows = () => [...host().querySelectorAll('.create-flyout-session')];
const row = id => rows().find(el => el.dataset.sessionId === String(id));
const trigger = () => document.querySelector('#left-nav-panel [data-section="new"]');
const is = (a, b) => a === b; // node identity as a boolean (assert.equal on nodes inspects them)
const focused = () => document.activeElement?.dataset.mode || document.activeElement?.dataset.sessionId
  || document.activeElement?.dataset.section || document.activeElement?.dataset.action
  || document.activeElement?.id || 'body';

function key(target, name, init = {}) {
  const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

// A pointer click carries detail 1; Enter and Space arrive as a click with detail 0, which is
// what element.click() dispatches too.
function mouseClick(target) {
  const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
  target.dispatchEvent(event);
  return event;
}

const pointer = (target, type, init = {}) => target.dispatchEvent(new window.MouseEvent(type, init));
const press = target => target.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));

function reset() {
  flyout.closeCreateFlyout();
  modal.closeObjectiveModal({ restoreFocus: false });
  i18n.setLocale('en');
  for (const el of [...document.body.children]) {
    if (el.id !== 'create-flyout' && el.id !== 'objective-modal') el.remove();
  }
  document.body.insertAdjacentHTML('afterbegin',
    '<div id="app"><button id="board-btn">board card</button></div>'
    + '<div id="left-nav-panel"><button data-section="tasks">Tasks</button>'
    + '<button data-section="new">Create</button><button data-action="start-chat">Start Chat</button></div>');
  const picks = [];
  flyout.mountCreateFlyout({ trigger: trigger(), onSelect: mode => picks.push(mode) });
  return picks;
}

// ── 1. The menu ─────────────────────────────────────────────────────────────────────────────

test('mounting builds one body-level menu and makes the Create item its button', () => {
  reset();
  assert.equal(is(host().parentElement, document.body), true, 'a child of <body>: the left menu clips its content');
  assert.equal(host().hidden, true);
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(menu().getAttribute('role'), 'menu');
  assert.equal(menu().getAttribute('aria-label'), 'Create');
  assert.equal(menu().getAttribute('aria-orientation'), 'vertical');

  assert.deepEqual(entries().map(el => el.dataset.mode), ['objective', 'new_task']);
  const expected = { objective: ['New Objective', 'Describe a goal — AI plans the tasks'], new_task: ['New Task', 'Create a task yourself'] };
  for (const el of entries()) {
    assert.equal(el.tagName, 'BUTTON');
    assert.equal(el.getAttribute('type'), 'button');
    assert.equal(el.getAttribute('role'), 'menuitem');
    assert.equal(el.getAttribute('tabindex'), '-1', 'reached with the arrow keys, never with Tab');
    // named by its label alone, described by its hint
    const label = document.getElementById(el.getAttribute('aria-labelledby'));
    const hint = document.getElementById(el.getAttribute('aria-describedby'));
    assert.equal(el.contains(label) && el.contains(hint), true);
    assert.deepEqual([label.textContent, hint.textContent], expected[el.dataset.mode]);
    assert.equal(label.classList.contains('create-flyout-label') && hint.classList.contains('create-flyout-hint'), true);
    assert.equal(el.querySelector('.create-flyout-icon svg') !== null, true);
    assert.deepEqual([...el.children].map(child => child.className),
      ['create-flyout-icon', 'create-flyout-label', 'create-flyout-hint'],
      'an icon, a name and a hint: an entry has no status of its own');
  }

  assert.equal(trigger().getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');
  assert.equal(trigger().getAttribute('aria-controls'), menu().id);

  flyout.mountCreateFlyout({ trigger: trigger(), onSelect: () => {} });
  assert.equal(document.querySelectorAll('#create-flyout').length, 1, 'never a second menu');
  assert.equal(flyout.mountCreateFlyout({}), null, 'nothing to mount on');
});

test('a mouse click opens and closes it; the keyboard goes in only when the keyboard opened it', () => {
  reset();
  trigger().focus();
  mouseClick(trigger());
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  assert.equal(host().hidden, false);
  assert.equal(trigger().getAttribute('aria-expanded'), 'true');
  assert.equal(focused(), 'new', 'a pointer click leaves focus on the Create item');
  mouseClick(trigger());
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');

  trigger().click(); // Enter / Space
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  assert.equal(focused(), 'objective', 'the keyboard lands on the first entry');
  trigger().click();
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(focused(), 'new', 'and comes back to the Create item when the menu closes');
});

test('hovering opens it after a pause, and leaving closes it after a grace period', (t) => {
  reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pointer(trigger(), 'mouseenter');
  assert.equal(flyout.isCreateFlyoutOpen(), false, 'not at once');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS - 1);
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  t.mock.timers.tick(1);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  assert.equal(trigger().getAttribute('aria-expanded'), 'true');
  assert.equal(host().contains(document.activeElement), false, 'hover never moves the keyboard');

  // across to the menu: leaving the item starts the grace period, entering the menu ends it
  pointer(trigger(), 'mouseleave');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS - 1);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  pointer(host(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS * 2);
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'the pointer is in the menu');

  // and back to the item
  pointer(host(), 'mouseleave');
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS * 2);
  assert.equal(flyout.isCreateFlyoutOpen(), true);

  pointer(trigger(), 'mouseleave');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS - 1);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  t.mock.timers.tick(1);
  assert.equal(flyout.isCreateFlyoutOpen(), false, 'left for good');
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');
});

test('a pointer that only crosses the item, or drags over it, opens nothing', (t) => {
  reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS - 10);
  pointer(trigger(), 'mouseleave');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS * 3);
  assert.equal(flyout.isCreateFlyoutOpen(), false, 'gone before the pause ended');

  pointer(trigger(), 'mouseenter', { buttons: 1 }); // a card being dragged across the menu
  t.mock.timers.tick(flyout.HOVER_OPEN_MS * 3);
  assert.equal(flyout.isCreateFlyoutOpen(), false);
});

test('a click on a menu that hover opened keeps it open; the next click closes it', (t) => {
  reset();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  mouseClick(trigger());
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'the click does not undo what the hover did');
  pointer(trigger(), 'mouseleave');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS * 3);
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'and it now stays without the pointer');
  mouseClick(trigger());
  assert.equal(flyout.isCreateFlyoutOpen(), false);

  // a click that lands before the hover pause ended opens it once, not twice
  pointer(trigger(), 'mouseenter');
  mouseClick(trigger());
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  t.mock.timers.tick(flyout.HOVER_OPEN_MS * 3);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  pointer(trigger(), 'mouseleave');
  t.mock.timers.tick(flyout.HOVER_CLOSE_MS * 3);
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'opened by the click, so it is not a hover menu');

  // Enter on a hover-opened menu takes the keyboard into it
  flyout.closeCreateFlyout();
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS);
  trigger().click();
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  assert.equal(focused(), 'objective');
});

test('arrow keys on the Create item open the menu: Right and Down on the first entry, Up on the last', () => {
  for (const [name, landsOn] of [['ArrowRight', 'objective'], ['ArrowDown', 'objective'], ['ArrowUp', 'new_task']]) {
    reset();
    trigger().focus();
    const event = key(trigger(), name);
    assert.equal(flyout.isCreateFlyoutOpen(), true, name);
    assert.equal(event.defaultPrevented, true, name);
    assert.equal(focused(), landsOn, name);
  }
  reset();
  trigger().focus();
  for (const init of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
    key(trigger(), 'ArrowRight', init);
    assert.equal(flyout.isCreateFlyoutOpen(), false, 'a modified arrow is some other shortcut');
  }
  key(trigger(), 'ArrowLeft');
  key(trigger(), 'a');
  assert.equal(flyout.isCreateFlyoutOpen(), false);
});

test('arrow keys walk the entries and wrap; Home and End jump', () => {
  reset();
  trigger().focus();
  key(trigger(), 'ArrowRight');
  const walk = [];
  for (const name of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'End', 'Home', 'PageDown', 'PageUp']) {
    const event = key(document.activeElement, name);
    assert.equal(event.defaultPrevented, true, `${name} never scrolls the page`);
    walk.push(focused());
  }
  assert.deepEqual(walk, ['new_task', 'objective', 'new_task', 'objective', 'new_task', 'objective', 'new_task', 'objective']);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
});

test('Left closes the menu back onto the Create item; Tab closes it and lets the browser move on', () => {
  reset();
  trigger().focus();
  key(trigger(), 'ArrowRight');
  const left = key(document.activeElement, 'ArrowLeft');
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(left.defaultPrevented, true);
  assert.equal(focused(), 'new');

  key(trigger(), 'ArrowRight');
  const tab = key(document.activeElement, 'Tab');
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(focused(), 'new', 'focus is on the Create item when the default Tab runs');
  assert.equal(tab.defaultPrevented, false, 'so Tab goes to what follows it in the left menu');
});

test('Escape closes the menu from an entry and from the Create item, and nothing else hears it', () => {
  reset();
  const heard = [];
  const listener = event => { if (event.key === 'Escape') heard.push(event.target.dataset.mode || event.target.dataset.section); };
  document.addEventListener('keydown', listener, true);
  document.addEventListener('keydown', listener);
  try {
    trigger().focus();
    key(trigger(), 'ArrowRight');
    let event = key(document.activeElement, 'Escape');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(event.defaultPrevented, true);
    assert.equal(focused(), 'new');

    mouseClick(trigger()); // open, focus still on the Create item
    event = key(trigger(), 'Escape');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(heard, [], 'taken in the window\'s capture phase, ahead of every other listener');

    // with the menu closed, Escape is nobody's business here
    event = key(trigger(), 'Escape');
    assert.equal(event.defaultPrevented, false);
    assert.deepEqual(heard, ['new', 'new']);
  } finally {
    document.removeEventListener('keydown', listener, true);
    document.removeEventListener('keydown', listener);
  }
});

test('a pick closes the menu, returns focus to the Create item and reports the mode', () => {
  const picks = reset();
  trigger().focus();
  key(trigger(), 'ArrowRight');
  let seen = null;
  flyout.mountCreateFlyout({
    trigger: trigger(),
    onSelect: (mode) => { seen = { mode, open: flyout.isCreateFlyoutOpen(), focus: focused() }; picks.push(mode); },
  });
  document.activeElement.click(); // Enter on New Objective
  assert.deepEqual(seen, { mode: 'objective', open: false, focus: 'new' },
    'closed and refocused before the page acts, so the Create modal returns focus to the item');
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');

  mouseClick(trigger());
  mouseClick(entry('new_task').querySelector('.create-flyout-hint')); // a click on the text inside
  assert.deepEqual(picks, ['objective', 'new_task']);
  assert.equal(flyout.isCreateFlyoutOpen(), false);

  mouseClick(trigger());
  mouseClick(menu()); // the card's padding, between entries
  assert.deepEqual(picks, ['objective', 'new_task'], 'not a pick');
  assert.equal(flyout.isCreateFlyoutOpen(), true);
});

test('with the keyboard in the menu, the entry under the pointer takes focus too', () => {
  reset();
  mouseClick(trigger());
  entry('new_task').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(host().contains(document.activeElement), false, 'a pointer menu leaves focus where it is');

  flyout.closeCreateFlyout();
  trigger().focus();
  key(trigger(), 'ArrowRight');
  assert.equal(focused(), 'objective');
  entry('new_task').querySelector('.create-flyout-label').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(focused(), 'new_task', 'one highlighted entry, not two');
});

test('a press anywhere else closes it; a press on the menu or the Create item does not', () => {
  reset();
  mouseClick(trigger());
  press(entry('objective'));
  press(trigger());
  press(host());
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  press(document.getElementById('board-btn'));
  assert.equal(flyout.isCreateFlyoutOpen(), false);

  mouseClick(trigger());
  press(document.querySelector('[data-section="tasks"]'));
  assert.equal(flyout.isCreateFlyoutOpen(), false, 'the rest of the left menu is "anywhere else"');

  // focus that was in the menu is not left on a hidden entry
  trigger().focus();
  key(trigger(), 'ArrowRight');
  press(document.body);
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(focused(), 'new');
});

test('focus moving elsewhere closes a menu that was clicked or keyed open, not one under the pointer', (t) => {
  reset();
  trigger().focus();
  mouseClick(trigger());
  document.querySelector('[data-action="start-chat"]').focus(); // Tab from the Create item
  assert.equal(flyout.isCreateFlyoutOpen(), false);

  key(trigger(), 'ArrowRight');
  entry('new_task').focus();
  trigger().focus();
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'between the menu and its button is not "elsewhere"');
  document.getElementById('board-btn').focus();
  assert.equal(flyout.isCreateFlyoutOpen(), false);

  // a hover menu follows the pointer: a chat repaint refocusing its composer does not take it away
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS);
  document.getElementById('board-btn').focus();
  document.querySelector('[data-section="tasks"]').focus();
  assert.equal(flyout.isCreateFlyoutOpen(), true);
});

test('a resized or backgrounded window, and a dialog opening over the page, close it', (t) => {
  reset();
  for (const type of ['resize', 'blur']) {
    mouseClick(trigger());
    window.dispatchEvent(new window.Event(type));
    assert.equal(flyout.isCreateFlyoutOpen(), false, type);
  }

  // a dialog-focus layer makes the rest of the page inert: even a hover menu goes
  t.mock.timers.enable({ apis: ['setTimeout'] });
  pointer(trigger(), 'mouseenter');
  t.mock.timers.tick(flyout.HOVER_OPEN_MS);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  document.body.insertAdjacentHTML('beforeend', '<div id="layer"><button id="layer-btn">ok</button></div>');
  const layer = dialogFocus.activateDialogFocus({ root: document.getElementById('layer') });
  try {
    assert.equal(focused(), 'layer-btn');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(flyout.openCreateFlyout({ via: 'click' }), false, 'and it does not open behind a dialog');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
  } finally {
    layer.close();
  }
  assert.equal(flyout.openCreateFlyout({ via: 'click' }), true);
});

// ── Over the task workspace (TPT9434) ───────────────────────────────────────────────────────

// The task workspace (Task Edit with its Edit / Agent Terminal / Chat panes) is a dialog-focus.js
// layer that keeps the left menu live as one of its portals while `body.task-modal-rail` is set.
// The layer here is opened with the workspace's own `portals` selector, read from
// task-edit-modal.js, so it holds exactly what the real one holds.
const WORKSPACE_PORTALS = (() => {
  const call = /_modalDialogFocus = activateDialogFocus\(\{[\s\S]*?\n {2}\}\);/.exec(read('task-edit-modal.js'))?.[0] || '';
  return /portals: '([^']+)'/.exec(call)?.[1] || '';
})();

function openWorkspace() {
  document.body.classList.add('task-modal-rail');
  document.body.insertAdjacentHTML('beforeend', '<div id="task-edit-modal"><div class="task-edit-overlay"><div class="task-edit-panel">'
    + '<button id="ws-tab">Edit</button><input id="ws-title"><textarea id="ws-composer"></textarea></div></div></div>');
  // template.html closes the workspace on an Escape that reaches the document's bubble phase
  const escapes = [];
  const closer = (event) => { if (event.key === 'Escape') escapes.push(event.target.id || event.target.dataset.mode || 'body'); };
  document.addEventListener('keydown', closer);
  const layer = dialogFocus.activateDialogFocus({ root: document.getElementById('task-edit-modal'), portals: WORKSPACE_PORTALS });
  return {
    layer, escapes,
    close() {
      layer.close();
      document.removeEventListener('keydown', closer);
      document.body.classList.remove('task-modal-rail');
      document.getElementById('task-edit-modal')?.remove();
    },
  };
}

test('over the task workspace the menu opens by click, hover and keyboard, and the workspace leaves it open', (t) => {
  reset();
  assert.match(WORKSPACE_PORTALS, /(?:^|, )body\.task-modal-rail #left-nav-panel(?:,|$)/, 'the workspace keeps the left menu in its layer');
  const ws = openWorkspace();
  try {
    assert.equal(focused(), 'ws-tab', 'the workspace took focus');
    assert.equal(document.getElementById('app').inert, true, 'the board is behind the workspace');
    assert.notEqual(document.getElementById('left-nav-panel').inert, true, 'the left menu is part of its layer');
    assert.notEqual(host().inert, true, 'and so is the menu of its Create item');
    assert.equal(dialogFocus.isBehindDialog(trigger()), false);

    // a click opens it, and it stays open: a press on it is no outside press
    trigger().focus();
    assert.equal(focused(), 'new', 'the workspace lets focus rest on the Create item');
    mouseClick(trigger());
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    assert.equal(trigger().getAttribute('aria-expanded'), 'true');
    press(entry('objective'));
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    press(document.getElementById('ws-title'));
    assert.equal(flyout.isCreateFlyoutOpen(), false, 'a press in the workspace closes it');
    assert.deepEqual(ws.escapes, []);

    // hover: the workspace focusing one of its own controls does not take it from under the pointer
    t.mock.timers.enable({ apis: ['setTimeout'] });
    pointer(trigger(), 'mouseenter');
    t.mock.timers.tick(flyout.HOVER_OPEN_MS);
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    document.getElementById('ws-composer').focus();
    assert.equal(focused(), 'ws-composer');
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    pointer(trigger(), 'mouseleave');
    t.mock.timers.tick(flyout.HOVER_CLOSE_MS);
    assert.equal(flyout.isCreateFlyoutOpen(), false);

    // keyboard: focus goes into the menu and stays there — the workspace does not pull it back
    trigger().focus();
    key(trigger(), 'ArrowRight');
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    assert.equal(focused(), 'objective');
    key(document.activeElement, 'ArrowDown');
    assert.equal(focused(), 'new_task');
    assert.equal(flyout.isCreateFlyoutOpen(), true);

    // Escape is the menu's alone: the workspace stays open
    key(document.activeElement, 'Escape');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(focused(), 'new');
    assert.deepEqual(ws.escapes, [], 'the workspace\'s Escape closer never heard it');
    assert.equal(ws.layer.isTop(), true);

    // Tab leaves the menu from the Create item: the workspace's Tab cycle moves on from there
    // instead of sending focus to its own first control
    key(trigger(), 'ArrowDown');
    assert.equal(focused(), 'objective');
    const tab = key(document.activeElement, 'Tab');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(focused(), 'new');
    assert.equal(tab.defaultPrevented, false, 'the browser moves on from the Create item');

    // a pick reports its mode; openCreateMode() then closes the workspace and opens Create
    const picks = [];
    flyout.mountCreateFlyout({ trigger: trigger(), onSelect: mode => picks.push(mode) });
    mouseClick(trigger());
    mouseClick(entry('new_task'));
    key(trigger(), 'ArrowUp');
    document.activeElement.click(); // Enter on New Task, the last entry
    assert.deepEqual(picks, ['new_task', 'new_task']);
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(focused(), 'new');
  } finally {
    ws.close();
  }
});

test('a dialog over the workspace, or a Task Edit modal over the left menu, keeps the menu shut', (t) => {
  reset();
  const ws = openWorkspace();
  let confirm = null;
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    pointer(trigger(), 'mouseenter');
    t.mock.timers.tick(flyout.HOVER_OPEN_MS);
    assert.equal(flyout.isCreateFlyoutOpen(), true);

    // a confirm opening over the workspace (its discard confirm, Settings) takes even a hover menu
    document.body.insertAdjacentHTML('beforeend', '<div id="confirm"><button id="confirm-btn">ok</button></div>');
    confirm = dialogFocus.activateDialogFocus({ root: document.getElementById('confirm') });
    assert.equal(focused(), 'confirm-btn');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.equal(dialogFocus.isBehindDialog(trigger()), true);
    assert.equal(document.getElementById('left-nav-panel').inert, true);
    assert.equal(host().inert, true, 'the menu is behind the confirm too');
    assert.equal(flyout.openCreateFlyout({ via: 'click' }), false);
    pointer(trigger(), 'mouseleave');
    pointer(trigger(), 'mouseenter');
    t.mock.timers.tick(flyout.HOVER_OPEN_MS * 3);
    assert.equal(flyout.isCreateFlyoutOpen(), false, 'nor does hovering open it');
    confirm.close();
    confirm = null;
    assert.equal(ws.layer.isTop(), true);
    assert.notEqual(host().inert, true);
    assert.equal(flyout.openCreateFlyout({ via: 'click' }), true, 'with the workspace on top again it opens');
    flyout.closeCreateFlyout();

    // a Task Edit modal that covers the left menu (no rail: a proposal's, a read-only one)
    document.body.classList.remove('task-modal-rail');
    ws.layer.refresh();
    assert.equal(document.getElementById('left-nav-panel').inert, true);
    assert.equal(host().inert, true);
    assert.equal(dialogFocus.isBehindDialog(trigger()), true);
    assert.equal(flyout.openCreateFlyout({ via: 'click' }), false);
  } finally {
    confirm?.close();
    ws.close();
  }
  assert.equal(dialogFocus.hasOpenDialog(), false);
  assert.equal(flyout.openCreateFlyout({ via: 'click' }), true, 'with no dialog it opens as before');
});

// ── Next to the Create modal ────────────────────────────────────────────────────────────────

test('with the Create modal open, Escape in the menu closes the menu and leaves the modal alone', (t) => {
  reset();
  const closes = [];
  modal.configureObjectiveModal({ onRequestClose: reason => closes.push(reason), isCovered: () => false });
  const { body } = modal.openObjectiveModal({ mode: 'objective' });
  body.innerHTML = '<div class="chat-container"><textarea id="chat-input"></textarea></div>';
  try {
    trigger().focus();
    key(trigger(), 'ArrowRight');
    key(document.activeElement, 'Escape');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.deepEqual(closes, [], 'one Escape, one thing closed');
    assert.equal(modal.isObjectiveModalOpen(), true);

    mouseClick(trigger());
    key(trigger(), 'Escape');
    assert.equal(flyout.isCreateFlyoutOpen(), false);
    assert.deepEqual(closes, []);

    key(trigger(), 'Escape');
    assert.deepEqual(closes, ['escape'], 'with the menu closed, the next Escape is the modal\'s');

    // a hover menu does not take an Escape typed in the composer: that one is the modal's
    closes.length = 0;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    pointer(trigger(), 'mouseenter');
    t.mock.timers.tick(flyout.HOVER_OPEN_MS);
    const input = document.getElementById('chat-input');
    input.focus();
    assert.equal(flyout.isCreateFlyoutOpen(), true);
    key(input, 'Escape');
    assert.deepEqual(closes, ['escape']);

    // Tab in the menu is the menu's: the modal's Tab cycle stands down for that one press
    flyout.closeCreateFlyout();
    trigger().focus();
    key(trigger(), 'ArrowRight');
    const tab = key(document.activeElement, 'Tab');
    assert.equal(tab.defaultPrevented, false);
    assert.equal(focused(), 'new');
    // the entries are no part of the modal's own cycle
    const visited = new Set();
    for (let i = 0; i < 12; i++) { key(document.activeElement, 'Tab'); visited.add(focused()); }
    assert.equal(visited.has('objective') || visited.has('new_task'), false);
  } finally {
    modal.configureObjectiveModal({});
    modal.closeObjectiveModal({ restoreFocus: false });
  }
});

test('the Create modal is named after the entry that opened it', () => {
  reset();
  const panel = () => document.querySelector('#objective-modal .objective-modal-panel');
  try {
    for (const { mode, labelKey } of CREATE_MODES) {
      modal.openObjectiveModal({ mode });
      assert.equal(panel().getAttribute('aria-label'), i18n.t(labelKey));
      assert.equal(panel().getAttribute('aria-label'), entry(mode).querySelector('.create-flyout-label').textContent);
      assert.equal(panel().dataset.mode, mode);
    }
  } finally {
    modal.closeObjectiveModal({ restoreFocus: false });
  }
});

// ── What the menu shows ─────────────────────────────────────────────────────────────────────

// A menu item's accessible name and description, and the items in the order the menu shows them.
const named = el => document.getElementById(el.getAttribute('aria-labelledby'))?.textContent;
const described = el => (el.getAttribute('aria-describedby') || '').split(' ').filter(Boolean)
  .map(id => document.getElementById(id).textContent).join(' | ');
const menuOrder = () => [...menu().querySelectorAll('[role="menuitem"]')].map(el => el.dataset.sessionId || el.dataset.mode);

test('the entry for the mode the modal is showing is marked current', () => {
  reset();
  const current = () => entries().filter(el => el.getAttribute('aria-current') === 'true').map(el => el.dataset.mode);
  assert.deepEqual(current(), []);
  flyout.syncCreateFlyout({ current: 'objective' });
  assert.deepEqual(current(), ['objective']);
  assert.equal(entry('objective').classList.contains('is-current'), true);
  flyout.syncCreateFlyout({ current: 'new_task' });
  assert.deepEqual(current(), ['new_task']);
  assert.equal(entry('objective').classList.contains('is-current'), false);
  assert.equal(entry('objective').hasAttribute('aria-current'), false);
  flyout.syncCreateFlyout({ current: null });
  assert.deepEqual(current(), [], 'the modal is closed');
  flyout.syncCreateFlyout({ current: 'board' });
  assert.deepEqual(current(), [], 'a Tasks view is no Create mode');
});

// (TPT9601) A plan that runs, or waits to be read, is its session's news: the session's row says
// it, and the New Objective entry — which opens the new-objective prompt, not that session — never
// does.
test('New Objective carries no status: a plan that runs or waits is said by its session\'s row', () => {
  reset();
  const hints = { objective: 'Describe a goal — AI plans the tasks', new_task: 'Create a task yourself' };
  const texts = () => entries().map(el => el.textContent);
  const atRest = texts();
  assert.deepEqual(atRest, ['New Objective' + hints.objective, 'New Task' + hints.new_task]);
  for (const sessions of [
    [],
    [{ id: 'a', title: 'A', running: true }],
    [{ id: 'a', title: 'A', ready: true }],
    [{ id: 'a', title: 'A', running: true, current: true }, { id: 'b', title: 'B', ready: true }],
  ]) {
    // `running` and `ready` beside `sessions` are what the page once passed for all sessions
    // together: the menu takes no such state any more
    flyout.syncCreateFlyout({ current: 'objective', running: true, ready: true, sessions });
    for (const el of entries()) {
      assert.equal(described(el), hints[el.dataset.mode], `${el.dataset.mode} is described by its hint alone`);
      assert.equal(el.hasAttribute('data-state'), false);
      assert.equal(el.querySelector('[data-state], .create-flyout-status') === null, true);
    }
    assert.deepEqual(texts(), atRest, 'no "Planning…" and no "Ready to review" in an entry');
    assert.deepEqual(rows().map(el => el.dataset.state || ''), sessions.map(session => (session.running ? 'running' : 'ready')),
      'each session\'s own row says it');
  }
});

test('syncing the same state again writes nothing to the DOM', async () => {
  reset();
  mouseClick(trigger());
  flyout.syncCreateFlyout({ current: 'objective' });
  const records = [];
  const observer = new window.MutationObserver(list => records.push(...list));
  observer.observe(host(), { subtree: true, attributes: true, childList: true, characterData: true });
  try {
    // the page syncs on every render and on every objective status event while a turn streams
    for (let i = 0; i < 5; i++) flyout.syncCreateFlyout({ current: 'objective' });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(records.map(r => `${r.type}:${r.attributeName || ''}`), []);
    flyout.syncCreateFlyout({ current: 'new_task' });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(records.length > 0, true, 'a real change is written');
  } finally {
    observer.disconnect();
  }
});

test('the menu follows the project language', () => {
  reset();
  flyout.syncCreateFlyout({});
  const texts = () => [menu().getAttribute('aria-label'), ...entries().flatMap(el => [
    el.querySelector('.create-flyout-label').textContent, el.querySelector('.create-flyout-hint').textContent,
  ])];
  const en = texts();
  for (const locale of ['uk', 'zh', 'es']) {
    i18n.setLocale(locale);
    flyout.syncCreateFlyout({});
    const now = texts();
    assert.deepEqual(now, [i18n.t('nav.create'), i18n.t('nav.newObjective'), i18n.t('nav.objectiveSub'),
      i18n.t('nav.newTask'), i18n.t('nav.taskSub')], locale);
    now.forEach((text, index) => assert.notEqual(text, en[index], `${locale}: "${text}" is translated`));
  }
  i18n.setLocale('en');
});

test('every string the flyout, the modal heading and the session tabs\' marks use exists in en, uk, zh and es', () => {
  const keys = ['nav.create', 'nav.createFlyoutPlanning', 'nav.createFlyoutReady',
    'nav.createFlyoutSessions', 'nav.createFlyoutUntitled',
    ...CREATE_MODES.flatMap(mode => [mode.labelKey, mode.hintKey])];
  assert.equal(new Set(keys).size, 9);
  for (const locale of ['en', 'uk', 'zh', 'es']) {
    for (const name of keys) {
      const text = i18n.LOCALES[locale][name];
      assert.equal(typeof text === 'string' && text.trim().length > 0, true, `${locale} lacks ${name}`);
      if (locale !== 'en') assert.notEqual(text, i18n.LOCALES.en[name], `${locale} ${name} is still English`);
    }
  }
});

// ── Session rows (TPT9600) ──────────────────────────────────────────────────────────────────
// Under New Objective the menu lists the objective sessions that are not saved yet. The page
// passes them to syncCreateFlyout() as `sessions`; a row's pick is onSelect('objective', id).

test('each unsaved session gets a row under New Objective: a menu item named by its title', () => {
  reset();
  assert.equal(group().hidden, true, 'no session: no rows, and the menu is as it was');
  assert.deepEqual(menuOrder(), ['objective', 'new_task']);
  assert.equal(group().getAttribute('role'), 'group');
  assert.equal(is(group().previousElementSibling, entry('objective')) && is(group().nextElementSibling, entry('new_task')), true,
    'the rows sit between New Objective and New Task');

  flyout.syncCreateFlyout({ sessions: [
    { id: 'obj-1', title: 'Add a billing webhook' },
    { id: 'obj-2', title: '  Fix   login\n redirect ' },
  ] });
  assert.equal(group().hidden, false);
  assert.equal(group().getAttribute('aria-label'), 'Objectives not saved yet');
  assert.deepEqual(menuOrder(), ['objective', 'obj-1', 'obj-2', 'new_task'], 'in the order given, under New Objective');
  assert.equal(rows().length, 2);
  for (const el of rows()) {
    assert.equal(el.tagName, 'BUTTON');
    assert.equal(el.getAttribute('type'), 'button');
    assert.equal(el.getAttribute('role'), 'menuitem');
    assert.equal(el.getAttribute('tabindex'), '-1');
    assert.equal(is(el.parentElement, group()), true);
    assert.equal(el.querySelector('.create-flyout-session-mark').getAttribute('aria-hidden'), 'true');
    // at rest: no status, not current
    assert.equal(el.hasAttribute('data-state'), false);
    assert.equal(el.hasAttribute('aria-describedby'), false);
    assert.equal(el.hasAttribute('aria-current'), false);
    assert.equal(el.classList.contains('is-current'), false);
    const status = el.querySelector('.create-flyout-session-status');
    assert.equal(status.hidden, true, 'the status is spoken, not shown: the mark shows it');
    assert.equal(status.textContent, '');
  }
  assert.equal(named(row('obj-1')), 'Add a billing webhook');
  assert.equal(row('obj-1').querySelector('.create-flyout-session-title').textContent, 'Add a billing webhook');
  assert.equal(named(row('obj-2')), 'Fix login redirect', 'one line: runs of white space collapse');
  const ids = [...host().querySelectorAll('[id]')].map(el => el.id);
  assert.equal(new Set(ids).size, ids.length, 'every id in the menu is unique');

  flyout.syncCreateFlyout({});
  assert.equal(rows().length, 0, 'no sessions passed: no rows');
  assert.equal(group().hidden, true);
  assert.deepEqual(menuOrder(), ['objective', 'new_task']);
});

test('each row shows its own session\'s status: planning, ready, or none', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [
    { id: 'a', title: 'A', running: true },
    { id: 'b', title: 'B', ready: true },
    { id: 'c', title: 'C', running: true, ready: true },
    { id: 'd', title: 'D' },
  ] });
  assert.deepEqual(rows().map(el => el.dataset.state || ''), ['running', 'ready', 'running', ''], 'a running turn comes first');
  assert.deepEqual(rows().map(described), ['Planning…', 'Ready to review', 'Planning…', '']);
  assert.deepEqual(rows().map(named), ['A', 'B', 'C', 'D'], 'the status is a description, never part of the name');
  for (const el of rows()) {
    const status = el.querySelector('.create-flyout-session-status');
    assert.equal(el.getAttribute('aria-describedby') ?? '', el.dataset.state ? status.id : '');
    assert.equal(status.hidden, true);
  }
  // the states are the rows' alone: the New Objective entry above them says none of it
  assert.equal(described(entry('objective')), 'Describe a goal — AI plans the tasks');

  flyout.syncCreateFlyout({ sessions: [
    { id: 'a', title: 'A', running: true }, { id: 'b', title: 'B', ready: true }, { id: 'c', title: 'C' }, { id: 'd', title: 'D' },
  ] });
  assert.deepEqual(rows().map(el => el.dataset.state || ''), ['running', 'ready', '', '']);
  assert.equal(described(row('c')), '', 'a status that ended is no longer described');
  assert.equal(row('c').querySelector('.create-flyout-session-status').textContent, '');

  // the plan lands: planning → ready; it is looked at: ready → none
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A', ready: true }] });
  assert.equal(row('a').dataset.state, 'ready');
  assert.equal(described(row('a')), 'Ready to review');
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A' }] });
  assert.equal(row('a').hasAttribute('data-state'), false);
  assert.equal(row('a').hasAttribute('aria-describedby'), false);
});

// (TPT9665) A ready row's mark is the tick its tab header shows in the Create modal
// (.chat-tab-tick, the same SVG); a planning row keeps its spinner; a row in neither state has an
// empty mark — no ring, no dot. While the mark shows a status it is an image named in that
// status's words in the project language; an empty one is hidden from assistive technology.
test('a ready row shows the tab\'s tick, a planning row its spinner, each named in the project language', () => {
  reset();
  const mark = id => row(id).querySelector('.create-flyout-session-mark');
  // what a mark draws: 'tick' for the SVG, '' for nothing
  const drawn = el => (el.querySelector('svg') ? 'tick' : el.childElementCount === 0 && el.textContent === '' ? '' : 'other');
  const says = el => [drawn(el), el.getAttribute('role'), el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('aria-hidden')];
  const chatUi = read('chat-ui.js');
  assert.match(chatUi, /import \{ SESSION_TICK \} from '\.\/session-tick\.js';/);
  assert.match(chatUi, /mark === 'ready' \? `<span class="chat-tab-tick"\$\{named\('nav\.createFlyoutReady'\)\}>\$\{SESSION_TICK\}<\/span>`/, 'the tab draws the same SVG');
  // the tick: a bold check, stroked in the holder's colour, with no circle or fill around it
  assert.match(SESSION_TICK, /^<svg class="session-tick" viewBox="0 0 16 16" /);
  assert.match(SESSION_TICK, /stroke="currentColor"/);
  assert.match(SESSION_TICK, /fill="none"/);
  assert.equal(Number(/stroke-width="([\d.]+)"/.exec(SESSION_TICK)?.[1]) >= 2.5, true, 'bold');
  assert.equal(/<(?:circle|ellipse|rect|path)\b/.test(SESSION_TICK), false, 'a check mark and nothing around it');
  assert.equal((SESSION_TICK.match(/<polyline\b/g) || []).length, 1);
  assert.match(SESSION_TICK, /aria-hidden="true"/);
  const reference = document.createElement('div');
  reference.innerHTML = SESSION_TICK;
  assert.equal(reference.children.length, 1);
  try {
    for (const locale of ['en', 'uk', 'zh', 'es']) {
      i18n.setLocale(locale);
      const planning = i18n.t('nav.createFlyoutPlanning');
      const ready = i18n.t('nav.createFlyoutReady');
      assert.notEqual(planning, 'nav.createFlyoutPlanning', `${locale}: planning has its own words`);
      assert.notEqual(ready, 'nav.createFlyoutReady', `${locale}: ready has its own words`);
      flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A', running: true }, { id: 'b', title: 'B', ready: true }, { id: 'c', title: 'C' }] });
      assert.deepEqual(says(mark('a')), ['', 'img', planning, planning, null], `${locale}: planning keeps its spinner`);
      assert.deepEqual(says(mark('b')), ['tick', 'img', ready, ready, null], `${locale}: ready shows the tick`);
      assert.equal(mark('b').innerHTML, reference.innerHTML, `${locale}: the very SVG the tab header draws`);
      assert.deepEqual(says(mark('c')), ['', null, null, null, 'true'], `${locale}: a row in neither state shows nothing, and says nothing`);
      assert.equal(named(row('b')), 'B', `${locale}: the mark is never part of the row's name`);
    }
  } finally {
    i18n.setLocale('en');
  }
  // the turn completes with the menu open: the same mark turns into the tick in place
  flyout.openCreateFlyout({ via: 'click' });
  const before = mark('a');
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A', ready: true }] });
  assert.equal(mark('a') === before, true, 'the same mark, no rebuild');
  assert.equal(flyout.isCreateFlyoutOpen(), true, 'the menu stays open');
  assert.deepEqual(says(mark('a')), ['tick', 'img', 'Ready to review', 'Ready to review', null]);
  // a sync that changes nothing leaves the drawn tick as it is
  const drawnTick = mark('a').firstElementChild;
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A', ready: true }] });
  assert.equal(mark('a').firstElementChild === drawnTick, true, 'the same SVG node, not redrawn');
  // another turn runs: the tick goes, the spinner comes
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A', running: true }] });
  assert.deepEqual(says(mark('a')), ['', 'img', 'Planning…', 'Planning…', null]);
  assert.equal(mark('a').childElementCount, 0, 'the spinner is the mark itself: nothing is drawn inside it');
  // the row loses its state: the mark is empty again
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: 'A' }] });
  assert.deepEqual(says(mark('a')), ['', null, null, null, 'true']);
  flyout.closeCreateFlyout();
});

// (TPT9601) The Create modal shows one thing at a time, and the menu marks the item that leads to
// it: a session's row while that session is on screen, the New Objective entry while the modal is
// on the new-objective prompt (no session on screen), the New Task entry for the task form.
test('one item is current at a time: the row of the session on screen, else the entry for what the modal shows', () => {
  reset();
  const items = () => [...menu().querySelectorAll('[role="menuitem"]')];
  const id = el => el.dataset.sessionId || el.dataset.mode;
  const current = () => items().filter(el => el.getAttribute('aria-current') === 'true').map(id);
  const marked = () => items().filter(el => el.classList.contains('is-current')).map(id);
  const sessions = on => ['a', 'b'].map(name => ({ id: name, title: name, current: name === on }));

  flyout.syncCreateFlyout({ sessions: sessions(null) });
  assert.deepEqual([current(), marked()], [[], []], 'the modal is closed');

  // session b is on screen: its row, and not New Objective — that entry does not lead there
  flyout.syncCreateFlyout({ current: 'objective', sessions: sessions('b') });
  assert.deepEqual([current(), marked()], [['b'], ['b']]);
  assert.equal(entry('objective').hasAttribute('aria-current'), false);
  flyout.syncCreateFlyout({ current: 'objective', sessions: sessions('a') });
  assert.deepEqual([current(), marked()], [['a'], ['a']]);
  assert.equal(row('b').hasAttribute('aria-current'), false);

  // the new-objective prompt is on screen, beside two sessions: the entry, and no row
  flyout.syncCreateFlyout({ current: 'objective', sessions: sessions(null) });
  assert.deepEqual([current(), marked()], [['objective'], ['objective']]);
  // a session's tab is picked again, and the entry gives the mark back
  flyout.syncCreateFlyout({ current: 'objective', sessions: sessions('a') });
  assert.deepEqual([current(), marked()], [['a'], ['a']]);

  // New Task is on screen: its entry, and no row
  flyout.syncCreateFlyout({ current: 'new_task', sessions: sessions(null) });
  assert.deepEqual([current(), marked()], [['new_task'], ['new_task']]);
  // the modal is closed again
  flyout.syncCreateFlyout({ current: null, sessions: sessions(null) });
  assert.deepEqual([current(), marked()], [[], []]);
  // with no session at all, the objective on screen can only be the prompt
  flyout.syncCreateFlyout({ current: 'objective' });
  assert.deepEqual([current(), marked()], [['objective'], ['objective']]);
});

test('a session with no title gets a placeholder name', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [{ id: 'a', title: '' }, { id: 'b', title: ' \n ' }, { id: 'c' }, { id: 'd', title: null }] });
  assert.deepEqual(rows().map(named), Array(4).fill('Untitled objective'));
});

test('a row goes once its session is left out — saved or closed — and the rows that stay are the same buttons', () => {
  reset();
  const sync = ids => flyout.syncCreateFlyout({ sessions: ids.map(id => ({ id, title: `Session ${id}` })) });
  const order = () => rows().map(el => el.dataset.sessionId);
  sync(['a', 'b', 'c']);
  const [a, b, c] = rows();
  sync(['a', 'c']);
  assert.deepEqual(order(), ['a', 'c']);
  assert.equal(b.isConnected, false, 'the saved session\'s row is removed');
  assert.equal(is(rows()[0], a) && is(rows()[1], c), true, 'rows are kept by session id, not rebuilt');
  // new sessions take their place in the page's order
  sync(['d', 'a', 'c', 'e']);
  assert.deepEqual(order(), ['d', 'a', 'c', 'e']);
  assert.equal(is(row('a'), a) && is(row('c'), c), true);
  sync(['c', 'a']);
  assert.deepEqual(order(), ['c', 'a']);
  assert.equal(is(row('a'), a) && is(row('c'), c), true);
  sync([]);
  assert.equal(rows().length, 0);
  assert.equal(group().hidden, true, 'the last one gone: the group is hidden again');
  assert.equal(a.isConnected || c.isConnected, false);
  // the same id later is a new row
  sync(['a']);
  assert.equal(is(row('a'), a), false);
  assert.equal(named(row('a')), 'Session a');
});

test('what the page passes is taken as it comes: one row per id, a title is text, anything else is skipped', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [
    { id: 'a', title: 'first' }, null, { title: 'no id' }, { id: '', title: 'empty id' },
    { id: 'a', title: 'again' }, { id: 7, title: 'a number' }, 'text', { id: 'x"y]', title: '<img src=x onerror=boom()> & co' },
  ] });
  assert.deepEqual(rows().map(el => [el.dataset.sessionId, named(el)]),
    [['a', 'first'], ['7', 'a number'], ['x"y]', '<img src=x onerror=boom()> & co']]);
  assert.equal(host().querySelector('img'), null, 'a title is never parsed as markup');
  for (const sessions of [null, undefined, 'obj-1', { id: 'a' }, 3]) {
    flyout.syncCreateFlyout({ sessions });
    assert.equal(rows().length, 0, `${JSON.stringify(sessions)} is no list of sessions`);
    assert.equal(group().hidden, true);
  }
});

test('syncing the same sessions again writes nothing; a change to one session touches only its row', () => {
  reset();
  mouseClick(trigger());
  const sessions = (b = {}) => [
    { id: 'a', title: 'A', running: true, current: true },
    { id: 'b', title: 'B', ...b },
    { id: 'c', title: 'C', ready: true },
  ];
  const sync = b => flyout.syncCreateFlyout({ current: 'objective', sessions: sessions(b) });
  sync();
  const observer = new window.MutationObserver(() => {});
  observer.observe(host(), { subtree: true, attributes: true, childList: true, characterData: true });
  try {
    // the page syncs on every render and on every objective status event while a turn streams
    for (let i = 0; i < 5; i++) sync();
    assert.deepEqual(observer.takeRecords().map(r => `${r.type}:${r.attributeName || ''}`), []);
    sync({ running: true });
    const records = observer.takeRecords();
    assert.equal(records.length > 0, true, 'a real change is written');
    assert.equal(records.every(r => row('b').contains(r.target)), true, 'only that session\'s row is written to');
  } finally {
    observer.disconnect();
  }
});

test('the arrow keys walk the rows between the two entries; Home, End, Left and Escape work from a row', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [{ id: 's1', title: 'One' }, { id: 's2', title: 'Two' }] });
  trigger().focus();
  key(trigger(), 'ArrowDown');
  assert.equal(focused(), 'objective');
  const walk = [];
  for (let i = 0; i < 4; i++) {
    const event = key(document.activeElement, 'ArrowDown');
    assert.equal(event.defaultPrevented, true, 'never scrolls the page');
    walk.push(focused());
  }
  assert.deepEqual(walk, ['s1', 's2', 'new_task', 'objective'], 'down the menu in the order it shows, wrapping');
  const back = [];
  for (let i = 0; i < 4; i++) { key(document.activeElement, 'ArrowUp'); back.push(focused()); }
  assert.deepEqual(back, ['new_task', 's2', 's1', 'objective']);
  key(document.activeElement, 'ArrowDown');
  key(document.activeElement, 'End');
  assert.equal(focused(), 'new_task');
  key(document.activeElement, 'ArrowUp');
  key(document.activeElement, 'Home');
  assert.equal(focused(), 'objective');

  // Left on a row closes the menu back onto the Create item, as on an entry
  key(document.activeElement, 'ArrowDown');
  assert.equal(focused(), 's1');
  const left = key(document.activeElement, 'ArrowLeft');
  assert.equal(left.defaultPrevented, true);
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(focused(), 'new');

  // Up on the Create item still lands on the last entry, not on a row
  key(trigger(), 'ArrowUp');
  assert.equal(focused(), 'new_task');

  // Escape on a row closes the menu, and nothing else hears it
  key(document.activeElement, 'ArrowUp');
  assert.equal(focused(), 's2');
  const heard = [];
  const listener = (event) => { if (event.key === 'Escape') heard.push(event.target.dataset.sessionId); };
  document.addEventListener('keydown', listener, true);
  document.addEventListener('keydown', listener);
  try {
    const escape = key(document.activeElement, 'Escape');
    assert.equal(escape.defaultPrevented, true);
    assert.deepEqual(heard, []);
  } finally {
    document.removeEventListener('keydown', listener, true);
    document.removeEventListener('keydown', listener);
  }
  assert.equal(flyout.isCreateFlyoutOpen(), false);
  assert.equal(focused(), 'new');
});

test('with the keyboard in the menu, the row under the pointer takes focus too', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [{ id: 's1', title: 'One' }] });
  mouseClick(trigger());
  row('s1').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(host().contains(document.activeElement), false, 'a pointer menu leaves focus where it is');

  flyout.closeCreateFlyout();
  trigger().focus();
  key(trigger(), 'ArrowRight');
  assert.equal(focused(), 'objective');
  row('s1').querySelector('.create-flyout-session-title').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(focused(), 's1', 'one highlighted item, not two');
  entry('new_task').dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  assert.equal(focused(), 'new_task');
});

test('a pick of a row closes the menu, returns focus to the Create item and reports the objective with its session', () => {
  reset();
  const picks = [];
  let seen = null;
  flyout.mountCreateFlyout({
    trigger: trigger(),
    onSelect: (...args) => { seen = { open: flyout.isCreateFlyoutOpen(), focus: focused() }; picks.push(args); },
  });
  flyout.syncCreateFlyout({ sessions: [{ id: 'obj-1', title: 'One' }, { id: 'obj-2', title: 'Two', running: true }] });
  trigger().focus();
  key(trigger(), 'ArrowDown');
  key(document.activeElement, 'ArrowDown');
  key(document.activeElement, 'ArrowDown');
  assert.equal(focused(), 'obj-2');
  document.activeElement.click(); // Enter and Space on a menu item
  assert.deepEqual(picks, [['objective', 'obj-2']]);
  assert.deepEqual(seen, { open: false, focus: 'new' },
    'closed and refocused before the page acts, so the Create modal returns focus to the item');
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');

  // a mouse click anywhere in the row: its mark, its title
  for (const part of ['.create-flyout-session-mark', '.create-flyout-session-title']) {
    mouseClick(trigger());
    mouseClick(row('obj-1').querySelector(part));
    assert.deepEqual(picks.at(-1), ['objective', 'obj-1'], part);
    assert.equal(flyout.isCreateFlyoutOpen(), false);
  }
  // the two entries report their mode alone, as before
  mouseClick(trigger());
  mouseClick(entry('objective'));
  mouseClick(trigger());
  mouseClick(entry('new_task').querySelector('.create-flyout-hint'));
  assert.deepEqual(picks.slice(-2), [['objective'], ['new_task']]);
  // the gap between two rows is not a pick
  mouseClick(trigger());
  mouseClick(group());
  assert.equal(picks.length, 5);
  assert.equal(flyout.isCreateFlyoutOpen(), true);
});

test('a row removed under the keyboard hands focus to New Objective; a row that stays keeps it', () => {
  reset();
  const sync = ids => flyout.syncCreateFlyout({ sessions: ids.map(id => ({ id, title: id })) });
  sync(['s1', 's2', 's3']);
  trigger().focus();
  key(trigger(), 'ArrowDown');
  key(document.activeElement, 'ArrowDown');
  key(document.activeElement, 'ArrowDown');
  assert.equal(focused(), 's2');
  const kept = document.activeElement;
  // the session before it is saved, and one is added on each side: s2 is neither moved nor blurred
  sync(['s0', 's2', 's3', 's4']);
  assert.deepEqual(rows().map(el => el.dataset.sessionId), ['s0', 's2', 's3', 's4']);
  assert.equal(is(document.activeElement, kept), true);
  // s2 itself is saved while the keyboard is on it
  sync(['s0', 's3', 's4']);
  assert.equal(focused(), 'objective', 'never left on a removed item');
  assert.equal(flyout.isCreateFlyoutOpen(), true);
  // rows that go while the menu is closed take focus from nothing
  flyout.closeCreateFlyout();
  document.getElementById('board-btn').focus();
  sync([]);
  assert.equal(focused(), 'board-btn');
});

test('in a menu taller than its box, the item the keyboard lands on is scrolled into view', () => {
  reset();
  flyout.syncCreateFlyout({ sessions: [{ id: 's1', title: 'One' }, { id: 's2', title: 'Two' }] });
  const box = menu();
  // The box: 202px tall from y=100, a 1px border and 6px of padding inside it; its content is taller.
  const geometry = { scrollHeight: 600, clientHeight: 200, clientTop: 1 };
  for (const [name, value] of Object.entries(geometry)) Object.defineProperty(box, name, { value, configurable: true });
  box.getBoundingClientRect = () => ({ top: 100, bottom: 302, left: 206, right: 492, width: 286, height: 202 });
  const stubbed = [];
  const at = (el, top, height = 28) => {
    stubbed.push(el);
    el.getBoundingClientRect = () => ({ top, bottom: top + height, left: 213, right: 485, width: 272, height });
  };
  try {
    trigger().focus();
    at(entry('objective'), 107, 54); // where it rests: just below the border and the padding
    key(trigger(), 'ArrowDown');
    assert.equal(box.scrollTop, 0, 'already in view: nothing scrolls');
    at(row('s1'), 163);
    key(document.activeElement, 'ArrowDown');
    assert.equal(box.scrollTop, 0);
    at(row('s2'), 290); // its foot, 318, is below the padding edge at 302 - 1 - 6
    key(document.activeElement, 'ArrowDown');
    assert.equal(focused(), 's2');
    assert.equal(box.scrollTop, 23, 'down just far enough to clear the padding');
    box.scrollTop = 100;
    at(entry('objective'), 60, 54); // now above the box's top
    key(document.activeElement, 'Home');
    assert.equal(box.scrollTop, 53, 'up until the entry rests below the top padding');
    // a menu that fits its box is never scrolled
    Object.defineProperty(box, 'scrollHeight', { value: 200, configurable: true });
    at(entry('new_task'), 900, 54);
    key(document.activeElement, 'End');
    assert.equal(focused(), 'new_task');
    assert.equal(box.scrollTop, 53);
  } finally {
    for (const name of Object.keys(geometry)) delete box[name];
    delete box.getBoundingClientRect;
    for (const el of stubbed) delete el.getBoundingClientRect;
    box.scrollTop = 0;
  }
});

test('the rows follow the project language; a session\'s own title is never translated', () => {
  reset();
  const sessions = [{ id: 'a', title: '', running: true }, { id: 'b', title: 'Kept as typed', ready: true }];
  flyout.syncCreateFlyout({ sessions });
  const texts = () => [group().getAttribute('aria-label'), named(row('a')), described(row('a')), described(row('b'))];
  const en = texts();
  assert.deepEqual(en, ['Objectives not saved yet', 'Untitled objective', 'Planning…', 'Ready to review']);
  for (const locale of ['uk', 'zh', 'es']) {
    i18n.setLocale(locale);
    flyout.syncCreateFlyout({ sessions });
    const now = texts();
    assert.deepEqual(now, [i18n.t('nav.createFlyoutSessions'), i18n.t('nav.createFlyoutUntitled'),
      i18n.t('nav.createFlyoutPlanning'), i18n.t('nav.createFlyoutReady')], locale);
    now.forEach((text, index) => assert.notEqual(text, en[index], `${locale}: "${text}" is translated`));
    assert.equal(named(row('b')), 'Kept as typed');
  }
  i18n.setLocale('en');
});

// ── Where it sits ───────────────────────────────────────────────────────────────────────────

test('createFlyoutTop() keeps the menu level with the Create item and inside the window', () => {
  const top = flyout.createFlyoutTop;
  assert.equal(top({ anchorTop: 46, menuHeight: 132, viewportHeight: 900 }), 40, 'the first entry lines up with the item');
  assert.equal(top({ anchorTop: 700, menuHeight: 132, viewportHeight: 760 }), 620, 'pulled up: its foot stays 8px inside');
  assert.equal(top({ anchorTop: 46, menuHeight: 132, viewportHeight: 120 }), 8, 'a window shorter than the menu: from the top');
  assert.equal(top({ anchorTop: 2, menuHeight: 132, viewportHeight: 900 }), 8, 'never above the window');
  assert.equal(top({ anchorTop: 46.4, menuHeight: 131.6, viewportHeight: 900 }), 40, 'whole pixels');
  for (let anchorTop = 0; anchorTop <= 1200; anchorTop += 37) {
    for (const viewportHeight of [200, 480, 900]) {
      const value = top({ anchorTop, menuHeight: 132, viewportHeight });
      assert.equal(value >= 8, true);
      if (viewportHeight >= 132 + 16) assert.equal(value + 132 <= viewportHeight - 8, true, `${anchorTop}/${viewportHeight}`);
    }
  }
});

test('opening measures the Create item and the menu, and hands the top to the stylesheet', () => {
  reset();
  const rects = { anchorTop: 300, menuHeight: 150 };
  trigger().getBoundingClientRect = () => ({ top: rects.anchorTop, bottom: rects.anchorTop + 38, left: 7, right: 193, width: 186, height: 38 });
  host().getBoundingClientRect = () => ({ top: 0, bottom: rects.menuHeight, left: 200, right: 520, width: 320, height: rects.menuHeight });
  mouseClick(trigger());
  assert.equal(host().style.getPropertyValue('--create-flyout-top'), '294px');
  assert.equal(host().style.left, '', 'the horizontal offset is the stylesheet\'s');

  flyout.closeCreateFlyout();
  rects.anchorTop = 740; // a short window: 768 high in happy-dom
  mouseClick(trigger());
  assert.equal(host().style.getPropertyValue('--create-flyout-top'), `${window.innerHeight - 150 - 8}px`);

  // a session row made the open menu taller: it is placed again
  rects.menuHeight = 260;
  flyout.syncCreateFlyout({ sessions: [{ id: 's1', title: 'One' }] });
  assert.equal(host().style.getPropertyValue('--create-flyout-top'), `${window.innerHeight - 260 - 8}px`);
  flyout.syncCreateFlyout({});
  delete host().getBoundingClientRect;
});

// ── 2. composer-header.js ───────────────────────────────────────────────────────────────────

test('the modal header names the mode and holds no Objective / Task switch', () => {
  const previous = state.activeTab;
  const page = document.createElement('div');
  try {
    for (const { mode, labelKey, hintKey } of CREATE_MODES) {
      state.activeTab = mode;
      page.innerHTML = renderComposerHeader();
      assert.equal(page.querySelector('[data-tab], [role="tab"], [role="tablist"], .composer-header-btn, .composer-header-nav') === null, true, `${mode}: no tab strip`);
      assert.equal(page.querySelectorAll('button').length, 0, 'a heading, not a control');
      const title = page.querySelector('.composer-header > .composer-header-inner > .composer-header-title');
      assert.equal(title.dataset.mode, mode);
      const heading = title.querySelector('h2.composer-header-heading');
      assert.equal(heading.textContent, i18n.t(labelKey));
      assert.equal(title.querySelector('.composer-subheader').textContent, i18n.t(hintKey));
      assert.equal(title.querySelector('.composer-header-icon svg') !== null, true);
      // the same name and hint as the flyout entry that opens this mode
      reset();
      assert.equal(heading.textContent, entry(mode).querySelector('.create-flyout-label').textContent);
      assert.equal(title.querySelector('.composer-subheader').textContent, entry(mode).querySelector('.create-flyout-hint').textContent);
    }
    assert.equal(page.querySelector('.composer-header-actions') === null, true, 'New Task passes no actions');
  } finally {
    state.activeTab = previous;
  }
});

test('the modal header keeps History and the session tabs', () => {
  const previous = state.activeTab;
  const page = document.createElement('div');
  try {
    state.activeTab = 'objective';
    page.innerHTML = renderComposerHeader(
      '<button id="chat-console-toggle">console</button><button id="btn-archive">History</button>',
      '<div class="chat-tab-bar" id="chat-tab-bar"><button class="chat-tab" data-tab-id="t1">one</button><button class="chat-tab-add" id="chat-tab-add">+</button></div>',
    );
    const header = page.querySelector('.composer-header');
    assert.deepEqual([...header.children].map(el => el.className), ['composer-header-inner', 'chat-tab-bar']);
    assert.deepEqual([...header.querySelector('.composer-header-inner').children].map(el => el.className),
      ['composer-header-title', 'composer-header-actions']);
    assert.deepEqual([...header.querySelectorAll('.composer-header-actions > button')].map(el => el.id), ['chat-console-toggle', 'btn-archive']);
    assert.deepEqual([...header.querySelectorAll('.chat-tab-bar > button')].map(el => el.className), ['chat-tab', 'chat-tab-add']);

    // a page-level tab id that is no Create mode still renders the Objective heading
    state.activeTab = 'board';
    page.innerHTML = renderComposerHeader();
    assert.equal(page.querySelector('.composer-header-heading').textContent, 'New Objective');
  } finally {
    state.activeTab = previous;
  }
  assert.equal(createMode('new_task').mode, 'new_task');
  assert.equal(createMode('objective').mode, 'objective');
  assert.equal(createMode(undefined).mode, 'objective');
});

// ── 3. template.html: a pick opens the right mode ───────────────────────────────────────────

function templateFunction(name) {
  const match = templateSrc.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} exists in template.html`);
  return match[0];
}

// openCreateMode(), leaveTaskSurfacesForNav() and openNewObjectiveForm() from source, over a fake page.
// (TPT9600) `tabs` adds objective session tabs after the active one, for a pick of a session row.
// (TPT9601) The active tab holds a session (`chat`, the default) or is the new-objective prompt;
// `full` is the objective with every tab holding a session and no room for one more.
function pickHarness({ tab = 'board', workspaceOpen = false, workspaceCloses = true, terminal = false, chat = true, tabs = null, full = false, chatWindow = false } = {}) {
  const calls = { renders: [], focused: 0, navSyncs: 0, dismissed: [], stored: [], closeRequests: 0, detached: [], sessionSyncs: 0, events: [], perf: [], perfEnds: [], shown: [], prompts: [], composerFocus: [], windowCloses: [] };
  let finishRender;
  const state = {
    activeTab: tab,
    activeTabId: chat ? 'tab-1' : null,
    chatState: chat ? { tickSeen: false } : null,
    activeTerminal: terminal ? { detach: options => calls.detached.push(options) } : null,
    pendingRestoreContext: { scrollY: 420 },
  };
  state.tabsState = [...(chat ? [{ tabId: 'tab-1', chatState: state.chatState }] : []), ...(tabs || [])];
  let closeWorkspace;
  const context = vm.createContext({
    state, calls, Event: class { constructor(type) { this.type = type; } },
    // (TPT9606) task-chat.js closeWindow(): collapses a standalone chat window, if one is open.
    window: { TipTask: { taskChat: { closeWindow: () => {
      calls.windowCloses.push({ open: chatWindow, tab: state.activeTab, renders: calls.renders.length });
      const had = chatWindow;
      chatWindow = false;
      return had;
    } } } },
    ACTIVE_NEW_TAB_KEY: 'todo-active-new-form',
    sessionStorage: { setItem: (name, value) => calls.stored.push([name, value]) },
    isNewSectionTab: (t = state.activeTab) => t === 'objective' || t === 'new_task',
    perfStart: (name, detail) => { calls.perf.push([name, detail]); return name; },
    perfEnd: (name, detail) => { calls.perfEnds.push([name, detail]); },
    // What the pick itself dismisses. A picked session's "Objective complete" card goes inside
    // showObjectiveSession() (chat-tab-navigation.test.js), which this stub of it leaves out.
    dismissObjectiveNotification: id => calls.dismissed.push(id),
    // chat-ui.js showObjectiveSession(), as far as the pick reads it: the session becomes the
    // active tab, or there is no such tab (chat-tab-navigation.test.js runs the function itself).
    showObjectiveSession: (id) => {
      calls.shown.push({ id, tab: state.activeTab, renders: calls.renders.length });
      const next = state.tabsState.find(candidate => candidate.tabId === id);
      if (!next) return false;
      state.activeTabId = id;
      state.chatState = next.chatState;
      return true;
    },
    // chat-ui.js showNewObjectivePrompt(), as far as the pick reads it: the new-objective prompt —
    // a tab with no chat — becomes the active tab, made when there is none; or every tab holds a
    // session and there is no room for one more (chat-tab-navigation.test.js runs the function).
    showNewObjectivePrompt: () => {
      calls.prompts.push({ tab: state.activeTab, renders: calls.renders.length });
      if (!state.chatState) return true;
      if (full) return false;
      let prompt = state.tabsState.find(candidate => !candidate.chatState);
      if (!prompt) state.tabsState.push(prompt = { tabId: 'tab-prompt', chatState: null });
      state.activeTabId = prompt.tabId;
      state.chatState = null;
      return true;
    },
    syncLeftNavFromState: () => { calls.navSyncs++; },
    objectiveModal: { focusObjectiveModal: () => { calls.focused++; return true; } },
    loadAndRender: (options) => {
      calls.renders.push({ options, tab: state.activeTab });
      return new Promise((resolve) => { finishRender = resolve; });
    },
    taskBoard: { syncActiveSessionsNav: () => { calls.sessionSyncs++; } },
    requestCloseTaskEditModal: () => {
      calls.closeRequests++;
      return new Promise((resolve) => { closeWorkspace = () => { workspaceOpen = false; resolve(workspaceCloses); }; });
    },
    document: {
      getElementById: (id) => {
        if (id === 'task-edit-modal') return { hidden: !workspaceOpen };
        if (id === 'chat-input') return { focus: (options) => { calls.composerFocus.push({ options, tab: state.activeTab, renders: calls.renders.length }); } };
        return null;
      },
      dispatchEvent: event => calls.events.push(event.type),
    },
  });
  vm.runInContext(['leaveTaskSurfacesForNav', 'openCreateMode', 'openNewObjectiveForm'].map(templateFunction).join('\n'), context);
  return {
    context, state, calls,
    finishRender: async () => { finishRender(); await new Promise(resolve => setImmediate(resolve)); },
    closeWorkspace: async () => { closeWorkspace(); await new Promise(resolve => setImmediate(resolve)); },
  };
}

// (TPT9601) The New Objective entry: openCreateMode('objective'), with no session named.

test('New Objective opens the Create modal on the new-objective prompt and leaves the session as it was', async () => {
  const h = pickHarness({ tab: 'backlog' });
  const session = h.state.chatState;
  h.context.openCreateMode('objective');
  assert.deepEqual(h.calls.prompts, [{ tab: 'backlog', renders: 0 }],
    'the prompt becomes the active tab first: before the mode is read, before anything renders');
  assert.deepEqual(h.calls.shown, [], 'no session is asked for');
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.activeTabId, 'tab-prompt');
  assert.equal(h.state.chatState, null, 'a prompt nobody submitted, not the session that was active');
  assert.equal(h.state.tabsState[0].chatState === session, true, 'the session keeps its tab and its chat');
  assert.equal(session.tickSeen, false, 'its proposals have not been looked at: its ready marks stay');
  assert.deepEqual(h.calls.dismissed, [], 'and so does its "Objective complete" card');
  assert.deepEqual(h.calls.stored, [['todo-active-new-form', 'objective']]);
  assert.equal(h.calls.renders.length, 1);
  assert.deepEqual({ ...h.calls.renders[0].options }, { scrollToTop: true });
  assert.equal(h.calls.renders[0].tab, 'objective', 'the mode is set before the render reads it');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.perf)), [['nav-section-switch', { section: 'new', mode: 'objective', from: 'backlog' }]]);
  await h.finishRender();
  assert.equal(h.calls.focused, 0, 'a render that opens the modal moves focus in itself');
  assert.equal(h.calls.perfEnds.length, 1);
});

test('New Objective with the prompt already the active tab opens the modal on it', () => {
  // an unsubmitted tab beside a session, and the objective with no tab at all
  for (const tabs of [[{ tabId: 'tab-2', chatState: { tickSeen: false } }], null]) {
    const h = pickHarness({ tab: 'board', chat: false, tabs });
    h.context.openCreateMode('objective');
    assert.equal(h.calls.prompts.length, 1);
    assert.equal(h.state.activeTab, 'objective');
    assert.equal(h.state.chatState, null);
    assert.equal(h.state.activeTabId, null, 'the active tab is left as it is');
    assert.equal(h.state.tabsState.length, tabs ? 1 : 0, 'no tab is made');
    if (tabs) assert.equal(tabs[0].chatState.tickSeen, false);
    assert.deepEqual(h.calls.dismissed, []);
    assert.equal(h.calls.renders.length, 1);
  }
});

test('New Objective with every tab holding a session and no room for one more opens nothing', () => {
  for (const tab of ['board', 'new_task', 'objective']) {
    const h = pickHarness({ tab, full: true });
    const session = h.state.chatState;
    h.context.openCreateMode('objective');
    assert.equal(h.calls.prompts.length, 1, tab);
    assert.equal(h.state.activeTab, tab, 'the page stays where it was');
    assert.equal(h.state.activeTabId, 'tab-1');
    assert.equal(h.state.chatState === session, true, 'the active session is not swapped out');
    assert.equal(session.tickSeen, false);
    assert.deepEqual(h.calls.renders, []);
    assert.deepEqual(h.calls.stored, [], 'the last Create mode is not rewritten');
    assert.deepEqual([h.calls.navSyncs, h.calls.focused], [0, 0]);
    assert.deepEqual(h.calls.dismissed, []);
    assert.deepEqual(JSON.parse(JSON.stringify(h.calls.perfEnds)), [['nav-section-switch', { bailed: true }]], 'the timing span is closed');
  }
  // the sessions are still reached through their rows, and New Task still opens
  const row = pickHarness({ tab: 'board', full: true, tabs: [{ tabId: 'tab-2', chatState: { tickSeen: false } }] });
  row.context.openCreateMode('objective', 'tab-2');
  assert.deepEqual([row.state.activeTab, row.state.activeTabId, row.calls.renders.length], ['objective', 'tab-2', 1]);
  assert.deepEqual(row.calls.prompts, []);
  const task = pickHarness({ tab: 'board', full: true });
  task.context.openCreateMode('new_task');
  assert.deepEqual([task.state.activeTab, task.calls.renders.length], ['new_task', 1]);
});

test('New Task opens the Create modal on the task form and leaves the objective\'s tick alone', async () => {
  const h = pickHarness({ tab: 'board' });
  h.context.openCreateMode('new_task');
  assert.equal(h.state.activeTab, 'new_task');
  assert.deepEqual(h.calls.stored, [['todo-active-new-form', 'new_task']]);
  assert.equal(h.state.chatState.tickSeen, false, 'the proposals have not been looked at');
  assert.equal(h.state.activeTabId, 'tab-1', 'the objective\'s active tab is left alone');
  assert.deepEqual(h.calls.dismissed, []);
  assert.deepEqual([h.calls.prompts, h.calls.shown], [[], []], 'New Task asks for no objective tab');
  assert.equal(h.calls.renders.length, 1);
  assert.equal(h.calls.renders[0].tab, 'new_task');
  await h.finishRender();
  assert.equal(h.calls.focused, 0);
});

test('a pick of the other mode switches the open modal and moves focus into it', async () => {
  for (const [from, to] of [['objective', 'new_task'], ['new_task', 'objective']]) {
    const h = pickHarness({ tab: from });
    h.context.openCreateMode(to);
    assert.equal(h.state.activeTab, to);
    assert.equal(h.calls.renders.length, 1, `${from} → ${to}: one render of the modal`);
    assert.equal(h.calls.focused, 0, 'not before the new mode is rendered');
    await h.finishRender();
    assert.equal(h.calls.focused, 1, 'the render did not open the modal, so focus is moved here');
  }

  // something navigated away while the render was in flight: focus is left alone
  const h = pickHarness({ tab: 'objective' });
  h.context.openCreateMode('new_task');
  h.state.activeTab = 'board';
  await h.finishRender();
  assert.equal(h.calls.focused, 0);
});

test('a pick of the mode that is already showing renders nothing and refocuses the modal', () => {
  for (const mode of ['objective', 'new_task']) {
    const h = pickHarness({ tab: mode });
    const session = h.state.chatState;
    h.context.openCreateMode(mode);
    assert.equal(h.state.activeTab, mode);
    assert.deepEqual(h.calls.renders, [], 'no render: it would wipe an in-progress composer');
    assert.equal(h.calls.navSyncs, 1, 'the current item can have changed');
    assert.equal(h.calls.focused, 1);
    assert.equal(session.tickSeen, false, 'an entry\'s pick marks no session seen');
    assert.deepEqual(h.calls.dismissed, []);
    // New Objective over a session on screen: the pane goes to the prompt's tab, in place
    // (chat-ui.js showNewObjectivePrompt()), and the page renders nothing
    assert.equal(h.calls.prompts.length, mode === 'objective' ? 1 : 0);
    assert.equal(h.state.chatState === null, mode === 'objective');
  }
  // the prompt is what the modal already shows: nothing changes but focus
  const prompt = pickHarness({ tab: 'objective', chat: false });
  prompt.context.openCreateMode('objective');
  assert.deepEqual(prompt.calls.renders, []);
  assert.deepEqual([prompt.calls.navSyncs, prompt.calls.focused], [1, 1]);
});

test('anything that is not New Task opens the objective', () => {
  for (const mode of [undefined, null, '', 'board', 'task']) {
    const h = pickHarness();
    h.context.openCreateMode(mode);
    assert.equal(h.state.activeTab, 'objective', String(mode));
  }
});

test('an open task terminal is minimized, and an open task workspace closed, before Create opens', async () => {
  const terminal = pickHarness({ terminal: true });
  terminal.context.openCreateMode('new_task');
  assert.deepEqual(JSON.parse(JSON.stringify(terminal.calls.detached)), [{ refreshBoard: false }]);
  assert.equal(terminal.state.pendingRestoreContext, null, 'this is navigation: no scroll restore');
  assert.deepEqual(terminal.calls.events, ['tiptask:sync-nav-statuses']);
  assert.equal(terminal.calls.sessionSyncs, 1);
  assert.equal(terminal.calls.renders.length, 1);

  const workspace = pickHarness({ workspaceOpen: true });
  workspace.context.openCreateMode('new_task');
  assert.equal(workspace.calls.closeRequests, 1);
  assert.equal(workspace.state.activeTab, 'board', 'nothing navigates while the discard confirm is up');
  assert.deepEqual(workspace.calls.renders, []);
  assert.deepEqual(workspace.calls.perf, []);
  await workspace.closeWorkspace();
  assert.equal(workspace.state.activeTab, 'new_task', 'the pick is taken again once it has closed');
  assert.equal(workspace.calls.renders.length, 1);

  const kept = pickHarness({ workspaceOpen: true, workspaceCloses: false });
  kept.context.openCreateMode('objective');
  await kept.closeWorkspace();
  assert.equal(kept.state.activeTab, 'board', 'the user kept the workspace: the pick is dropped');
  assert.deepEqual(kept.calls.renders, []);
});

// (TPT9606) The chat window leaves the left menu usable beside it: a pick collapses it first —
// the session runs on — so the Create modal never opens hidden behind it.
test('an open chat window is collapsed before Create opens, and a workspace waits first', async () => {
  const h = pickHarness({ tab: 'backlog', chatWindow: true });
  h.context.openCreateMode('new_task');
  assert.deepEqual(h.calls.windowCloses, [{ open: true, tab: 'backlog', renders: 0 }],
    'collapsed once, before the mode changes and before anything renders');
  assert.equal(h.state.activeTab, 'new_task');
  assert.equal(h.calls.renders.length, 1);

  const workspace = pickHarness({ workspaceOpen: true });
  workspace.context.openCreateMode('objective');
  assert.deepEqual(workspace.calls.windowCloses, [], 'the workspace closes first; its chat is its own');
  await workspace.closeWorkspace();
  assert.equal(workspace.calls.windowCloses.length, 1, 'then the navigation runs through as usual');
  assert.equal(workspace.state.activeTab, 'objective');
});

// (TPT9600) A pick of a session row: openCreateMode('objective', sessionId).

test('a pick of a session row opens the Create modal on that session', async () => {
  const picked = { tickSeen: false };
  const h = pickHarness({ tab: 'backlog', tabs: [{ tabId: 'tab-2', chatState: picked }] });
  const before = h.state.chatState;
  h.context.openCreateMode('objective', 'tab-2');
  assert.deepEqual(h.calls.shown, [{ id: 'tab-2', tab: 'backlog', renders: 0 }],
    'the session becomes the active tab first: before the mode is read, before anything renders');
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.activeTabId, 'tab-2');
  assert.equal(h.state.chatState === picked, true);
  assert.equal(picked.tickSeen, true, 'the picked session is the one on screen: its proposals are seen');
  assert.equal(before.tickSeen, false, 'the session that was active before is not');
  assert.deepEqual(h.calls.prompts, [], 'a session was named: no prompt is asked for');
  assert.deepEqual(h.calls.dismissed, [], 'the other session\'s "Objective complete" card stays');
  assert.deepEqual(h.calls.stored, [['todo-active-new-form', 'objective']]);
  assert.equal(h.calls.renders.length, 1, 'one render, which opens the modal on the picked tab');
  assert.equal(h.calls.renders[0].tab, 'objective');
  await h.finishRender();
  assert.equal(h.calls.focused, 0, 'a render that opens the modal moves focus in itself');
});

test('a pick of a session row with New Task showing switches the open modal to that session', async () => {
  const picked = { tickSeen: false };
  const h = pickHarness({ tab: 'new_task', tabs: [{ tabId: 'tab-2', chatState: picked }] });
  h.context.openCreateMode('objective', 'tab-2');
  assert.deepEqual(h.calls.shown, [{ id: 'tab-2', tab: 'new_task', renders: 0 }]);
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.activeTabId, 'tab-2');
  assert.equal(picked.tickSeen, true);
  assert.equal(h.calls.renders.length, 1);
  assert.equal(h.calls.focused, 0, 'not before the objective is rendered');
  await h.finishRender();
  assert.equal(h.calls.focused, 1, 'the modal was already open, so focus is moved here');
});

test('a pick of a session row with the objective showing switches tabs in place: no render', () => {
  const picked = { tickSeen: false };
  const h = pickHarness({ tab: 'objective', tabs: [{ tabId: 'tab-2', chatState: picked }] });
  const before = h.state.chatState;
  h.context.openCreateMode('objective', 'tab-2');
  assert.deepEqual(h.calls.shown, [{ id: 'tab-2', tab: 'objective', renders: 0 }]);
  assert.deepEqual(h.calls.renders, [], 'the tab switch repaints the pane; a full render would reload the board behind it');
  assert.equal(h.state.activeTabId, 'tab-2');
  assert.equal(picked.tickSeen, true);
  assert.equal(before.tickSeen, false);
  assert.deepEqual(h.calls.dismissed, []);
  assert.equal(h.calls.navSyncs, 1, 'the rows and the Create item follow: another row is current, a ready tick is gone');
  assert.equal(h.calls.focused, 1, 'keyboard focus goes into the modal');

  // the row of the session that is already on screen: nothing changes but focus
  const same = pickHarness({ tab: 'objective', tabs: [{ tabId: 'tab-2', chatState: { tickSeen: false } }] });
  same.context.openCreateMode('objective', 'tab-1');
  assert.equal(same.state.activeTabId, 'tab-1');
  assert.deepEqual(same.calls.renders, []);
  assert.equal(same.calls.focused, 1);
});

test('a pick of a row whose session was saved or closed meanwhile opens New Objective as its entry does', async () => {
  const other = { tickSeen: false };
  const h = pickHarness({ tab: 'board', tabs: [{ tabId: 'tab-2', chatState: other }] });
  const active = h.state.chatState;
  h.context.openCreateMode('objective', 'gone');
  assert.deepEqual(h.calls.shown, [{ id: 'gone', tab: 'board', renders: 0 }]);
  assert.deepEqual(h.calls.prompts, [{ tab: 'board', renders: 0 }], 'no such session: the new-objective prompt');
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.chatState, null);
  assert.deepEqual([active.tickSeen, other.tickSeen], [false, false], 'no session is marked seen');
  assert.deepEqual(h.calls.dismissed, []);
  assert.equal(h.calls.renders.length, 1);
});

test('only a session row\'s pick names a session: New Objective asks for the prompt, New Task for no tab', () => {
  const other = { tickSeen: false };
  const entry = pickHarness({ tab: 'board', tabs: [{ tabId: 'tab-2', chatState: other }] });
  const active = entry.state.chatState;
  entry.context.openCreateMode('objective');
  assert.deepEqual(entry.calls.shown, [], 'no session is switched to');
  assert.equal(entry.calls.prompts.length, 1);
  assert.equal(entry.state.chatState, null);
  assert.equal(['tab-1', 'tab-2'].includes(entry.state.activeTabId), false, 'neither session is the active tab');
  assert.deepEqual([active.tickSeen, other.tickSeen], [false, false], 'neither is marked seen');
  // New Task never reads a session id
  const task = pickHarness({ tab: 'board', tabs: [{ tabId: 'tab-2', chatState: other }] });
  task.context.openCreateMode('new_task', 'tab-2');
  assert.deepEqual([task.calls.shown, task.calls.prompts], [[], []]);
  assert.equal(task.state.activeTab, 'new_task');
  assert.equal(task.state.activeTabId, 'tab-1');
  assert.equal(other.tickSeen, false);
  assert.deepEqual(task.calls.dismissed, []);
});

test('a row\'s pick over an open task workspace waits for it to close, then opens that session', async () => {
  const picked = { tickSeen: false };
  const h = pickHarness({ workspaceOpen: true, tabs: [{ tabId: 'tab-2', chatState: picked }] });
  h.context.openCreateMode('objective', 'tab-2');
  assert.equal(h.calls.closeRequests, 1);
  assert.deepEqual(h.calls.shown, [], 'no tab is switched while the discard confirm is up');
  assert.equal(h.state.activeTabId, 'tab-1');
  assert.deepEqual(h.calls.renders, []);
  await h.closeWorkspace();
  assert.deepEqual(h.calls.shown, [{ id: 'tab-2', tab: 'board', renders: 0 }], 'the pick is taken again with its session');
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.activeTabId, 'tab-2');
  assert.equal(picked.tickSeen, true);
  assert.equal(h.calls.renders.length, 1);

  const kept = pickHarness({ workspaceOpen: true, workspaceCloses: false, tabs: [{ tabId: 'tab-2', chatState: { tickSeen: false } }] });
  kept.context.openCreateMode('objective', 'tab-2');
  await kept.closeWorkspace();
  assert.deepEqual(kept.calls.shown, [], 'the user kept the workspace: the pick is dropped');
  assert.equal(kept.state.activeTabId, 'tab-1');
});

// ── 4. Wiring ───────────────────────────────────────────────────────────────────────────────

function extractFunctionBody(source, name) {
  const start = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm').exec(source);
  assert.ok(start, `function ${name}() not found`);
  const nextRe = /^(?:export )?(?:async )?function \w+\(/gm;
  nextRe.lastIndex = start.index + start[0].length;
  const next = nextRe.exec(source);
  return source.slice(start.index, next ? next.index : source.length);
}

test('template.html: the Create item is the flyout\'s button, not a section link', () => {
  const nav = extractFunctionBody(templateSrc, 'syncLeftNavPanel');
  const item = /<button class="left-nav-btn left-nav-btn--primary" data-section="new" type="button">([\s\S]*?)<\/button>/.exec(nav);
  assert.ok(item, 'the Create item carries no tooltip: hovering it opens the menu');
  assert.match(item[1], /<span class="left-nav-chevron" aria-hidden="true">\$\{CHEVRON_NAV_SVG\}<\/span>/);
  // its click is the menu's; the section loop leaves it alone
  assert.match(nav, /panel\.querySelectorAll\('\.left-nav-btn\[data-section\]'\)\.forEach\(btn => \{[\s\S]{0,260}if \(btn\.dataset\.section === 'new'\) return;\s*btn\.addEventListener\('click'/);
  assert.match(nav, /createFlyout\.mountCreateFlyout\(\{\s*trigger: panel\.querySelector\('\[data-section="new"\]'\),\s*onSelect: openCreateMode,\s*\}\);/);
  assert.equal(/else if \(section === 'new'\)|ACTIVE_NEW_TAB_KEY/.test(nav), false, 'no "open the last mode" branch is left');
  // mounted once with the panel, synced on every pass
  assert.ok(nav.indexOf('createFlyout.mountCreateFlyout(') < nav.indexOf("document.body.classList.toggle(\n    'left-nav-collapsed'"));
  // (TPT9601) what the modal shows and the sessions: the menu takes no state for all sessions together
  assert.match(nav, /createFlyout\.syncCreateFlyout\(\{\s*current: isNewSection \? state\.activeTab : null,\s*sessions: getObjectiveSessions\(isNewSection\),\s*\}\);/);
  // always named: the collapsed rail hides the label, and there is no tooltip to fall back on
  assert.match(nav, /applyNavLabel\(newBtn, 'nav\.create', \{ tooltip: false \}\);/);
  assert.match(nav, /newBtn\.setAttribute\('aria-label', stateLabel \|\| t\('nav\.create'\)\);/);
  assert.equal(/newBtn\.title\s*=/.test(nav), false);
  assert.match(templateSrc, /const createFlyout = window\.TipTask\.createFlyout;/);
  assert.match(read('index.js'), /import \* as createFlyout from '\.\/create-flyout\.js';[^\n]*\n[\s\S]*window\.TipTask\.createFlyout = createFlyout;/);
});

// ── The Create item's activity mark (TPT9435) ───────────────────────────────────────────────

// syncLeftNavPanel() from source, over reset()'s left menu with its Create item swapped for the
// real markup. The panel exists, so only the per-render sync runs: the part that sets the marks.
// (TPT9600) It reads the objective's tabs for the flyout's session rows, so the functions it
// takes them from run from source beside it; fromState() is the page's own entry,
// syncLeftNavFromState(), with every argument derived from `page`.
function navHarness() {
  reset();
  const nav = templateFunction('syncLeftNavPanel');
  const markup = /<button class="left-nav-btn left-nav-btn--primary" data-section="new" type="button">[\s\S]*?<\/button>/.exec(nav);
  assert.ok(markup, 'the Create item markup is in syncLeftNavPanel()');
  const plusSrc = /^const PLUS_NAV_SVG = ('[^'\n]*');$/m.exec(templateSrc);
  assert.ok(plusSrc, 'PLUS_NAV_SVG is a one-line string constant in template.html');
  const page = { activeTab: 'board' };
  const context = vm.createContext({
    document, state: page,
    localStorage: { getItem: () => null },
    LEFT_NAV_COLLAPSED_KEY: 'todo-left-nav-collapsed',
    t: i18n.t,
    escapeAttr: value => String(value),
    PLUS_NAV_SVG: vm.runInNewContext(plusSrc[1]),
    SESSION_TICK,
    CHEVRON_NAV_SVG: '<svg data-icon="chevron"></svg>',
    syncAgentQuotaSidebarLocale: () => {},
    setLeftNavCollapsed: () => {},
    createFlyout: flyout,
    sessionNameFromPrompt,
  });
  const holder = document.createElement('div');
  holder.innerHTML = vm.runInContext('`' + markup[0] + '`', context);
  trigger().replaceWith(holder.firstElementChild);
  flyout.mountCreateFlyout({ trigger: trigger(), onSelect: () => {} });
  vm.runInContext([sessionSources(), nav,
    ...['getObjectiveNavState', 'syncLeftNavFromState', 'isTasksSectionTab', 'isNewSectionTab'].map(templateFunction)].join('\n'), context);
  return {
    page,
    fromState: () => context.syncLeftNavFromState(),
    sync: ({ modalOpen = false, streaming = false, ready = false } = {}) => {
      page.activeTab = modalOpen ? 'objective' : 'board';
      context.syncLeftNavPanel(!modalOpen, modalOpen, streaming, ready);
    },
    marks: () => ({
      arc: trigger().classList.contains('loading'),
      running: trigger().classList.contains('running'),
      tick: trigger().classList.contains('ready'),
    }),
    icon: () => trigger().querySelector('.left-nav-icon'),
    // (TPT9667) the tick the item carries from the start, hidden by styles.css until `ready`
    readyTick: () => trigger().querySelector('.left-nav-icon > .left-nav-ready-tick'),
  };
}

// The Create item's icon box holds the + icon and, after it, the ready tick's wrapper — written
// once with the markup, never swapped or rewritten by a sync.
function iconIsUntouched(h, plus, tick) {
  const icon = h.icon();
  return is(icon.firstElementChild, plus) && is(icon.lastElementChild, tick) && icon.childElementCount === 2;
}

test('the Create item shows one mark at a time: the arc while a turn runs, the tick once proposals wait unseen with the modal closed', () => {
  const h = navHarness();
  const { sync, marks, icon, readyTick } = h;
  const plus = icon().firstElementChild;
  const tick = readyTick();
  assert.equal(plus?.tagName.toLowerCase(), 'svg', 'the + icon is in the markup from the start');
  assert.ok(tick, 'so is the tick\'s wrapper, hidden by styles.css until the item is ready');
  assert.equal(tick.getAttribute('aria-hidden'), 'true', 'a shape: the item is named by its aria-label');
  // (TPT9667) the tick is session-tick.js's SVG, the one a ready session draws on its row and its tab header
  const reference = document.createElement('div');
  reference.innerHTML = SESSION_TICK;
  assert.equal(tick.childElementCount, 1);
  assert.equal(tick.firstElementChild.outerHTML, reference.firstElementChild.outerHTML, 'the shared tick, not a copy of it');
  assert.equal(tick.querySelector('svg.session-tick polyline') !== null, true);
  assert.equal(tick.querySelector('circle, ellipse, rect, path') === null, true, 'no circle or disc under it');
  // (TPT9700) `.left-nav-icon > svg`, which styles.css dims behind the tick, reaches the + alone: the
  // tick's own svg sits inside its span, one level deeper, so the dimming never touches the tick
  const direct = [...icon().children].filter(el => el.tagName.toLowerCase() === 'svg');
  assert.equal(direct.length === 1 && direct[0] === plus, true, 'the + is the one svg directly in the icon box');
  assert.equal(tick.parentElement === icon() && tick.firstElementChild.parentElement === tick, true, 'the tick\'s svg is in its span, the span in the icon box');
  // every combination the page passes, and the one it cannot (a turn running with proposals unseen)
  for (const modalOpen of [false, true]) {
    for (const streaming of [false, true]) {
      for (const ready of [false, true]) {
        sync({ modalOpen, streaming, ready });
        const where = `modal ${modalOpen ? 'open' : 'closed'}, ${streaming ? 'a turn running' : 'no turn running'}, ${ready ? 'proposals unseen' : 'nothing unseen'}`;
        const { arc, running, tick: shown } = marks();
        assert.equal(arc, streaming, `${where}: the arc is the running turn's`);
        assert.equal(running, streaming && !modalOpen, where);
        assert.equal(shown, !streaming && ready && !modalOpen, `${where}: the tick comes only after the turn, with the modal closed`);
        assert.equal(shown && (arc || running), false, `${where}: never both`);
        assert.equal(trigger().getAttribute('aria-busy'), String(streaming), where);
        assert.equal(iconIsUntouched(h, plus, tick), true, `${where}: the + icon and the tick's wrapper stay, untouched`);
      }
    }
  }
});

test('a turn that starts takes the tick away; the tick comes back only once the reply lands with the modal closed', () => {
  const { sync, marks } = navHarness();
  const seen = () => {
    const { arc, running, tick } = marks();
    return [arc || running ? 'arc' : '', tick ? 'tick' : ''].filter(Boolean).join('+') || 'none';
  };
  const named = () => trigger().getAttribute('aria-label');
  sync({ ready: true }); // an earlier plan waits unseen
  assert.deepEqual([seen(), named()], ['tick', i18n.t('nav.createReady')]);
  sync({ modalOpen: true, streaming: true }); // Create opened (seen), the next message sent
  assert.deepEqual([seen(), named()], ['arc', i18n.t('nav.create')]);
  sync({ streaming: true }); // the modal closed while the turn runs
  assert.deepEqual([seen(), named()], ['arc', i18n.t('nav.createRunning')]);
  sync({ ready: true }); // the reply lands with the modal still closed
  assert.deepEqual([seen(), named()], ['tick', i18n.t('nav.createReady')]);
  sync({ modalOpen: true }); // opening the objective marks its proposals seen
  assert.deepEqual([seen(), named()], ['none', i18n.t('nav.create')]);
  sync({});
  assert.deepEqual([seen(), named()], ['none', i18n.t('nav.create')]);

  // a turn that ends while the modal is open, on proposals the user has not looked at (New Task
  // was showing): no tick over the open modal, the tick once it closes
  sync({ modalOpen: true, ready: true });
  assert.equal(seen(), 'none');
  sync({ ready: true });
  assert.equal(seen(), 'tick');

  // a stale class is overwritten by the next sync, never painted beside the other mark
  trigger().classList.add('ready');
  sync({ streaming: true });
  assert.equal(seen(), 'arc');
  trigger().classList.add('loading', 'running');
  sync({ ready: true });
  assert.equal(seen(), 'tick');
});

// (TPT9700) The box an absolutely positioned badge takes inside a `size`px icon box, read from its
// declarations: its offset from each edge of the icon box (`inset` in its one to four value forms,
// or `top` / `right` / `bottom` / `left`) and no width or height of its own — the badge is the icon
// box grown by its offsets. Returns the offsets, the box's size and its centre in the icon box's
// coordinates, so a corner placement and a centred one tell apart by arithmetic.
function badgeBox(declarations, size) {
  const px = (value) => {
    const m = /^(-?\d+(?:\.\d+)?)(?:px)?$/.exec(value.trim());
    assert.ok(m, `expected a px length, got "${value.trim()}"`);
    return Number(m[1]);
  };
  const edge = {};
  for (const [, prop, value] of declarations.matchAll(/(?:^|[\s;])(inset|top|right|bottom|left|width|height)\s*:\s*([^;]+);/g)) {
    assert.equal(prop === 'width' || prop === 'height', false, `the badge takes its size from its offsets, not from a ${prop}`);
    if (prop !== 'inset') { edge[prop] = px(value); continue; }
    const v = value.trim().split(/\s+/).map(px);
    const [top, right = top, bottom = top, left = right] = v.length === 2 ? [v[0], v[1], v[0], v[1]] : v;
    Object.assign(edge, { top, right, bottom, left });
  }
  for (const side of ['top', 'right', 'bottom', 'left']) assert.equal(typeof edge[side], 'number', `the badge is offset from the ${side} edge`);
  return {
    ...edge,
    width: size - edge.left - edge.right,
    height: size - edge.top - edge.bottom,
    cx: (edge.left + size - edge.right) / 2,
    cy: (edge.top + size - edge.bottom) / 2,
  };
}

// The `@media … { … }` block that opens at `text[from]`, braces balanced.
function mediaBlock(text, prelude, from = 0) {
  const start = text.indexOf(prelude, from);
  assert.ok(start >= 0, `${prelude} not found`);
  let depth = 0;
  for (let i = text.indexOf('{', start); i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  throw new Error(`${prelude} is not closed`);
}

test('template.html and styles.css: the running marks and the tick are never set, or painted, together', () => {
  const nav = extractFunctionBody(templateSrc, 'syncLeftNavPanel');
  // the item's three mark classes are each written once, from conditions that exclude each other
  const writes = [...nav.matchAll(/newBtn\??\.classList\.(?:add|remove|toggle|replace)\([^;]*;/g)]
    .map(m => m[0]).filter(line => /'(?:loading|running|ready)'/.test(line));
  assert.deepEqual(writes, [
    "newBtn.classList.toggle('loading', isStreaming);",
    "newBtn.classList.toggle('running', isStreaming && inBackground);",
    "newBtn.classList.toggle('ready', !isStreaming && isReady && inBackground);",
  ]);
  assert.match(nav, /const inBackground = !isNewSection;/);
  assert.equal((templateSrc.match(/\bnewBtn\b/g) || []).length, (nav.match(/\bnewBtn\b/g) || []).length,
    'only syncLeftNavPanel() holds the Create item');
  // the + icon and the tick are set once, in the markup, and never swapped for another
  assert.match(nav, /data-section="new" type="button">\s*<span class="left-nav-icon">\$\{PLUS_NAV_SVG\}<span class="left-nav-ready-tick" aria-hidden="true">\$\{SESSION_TICK\}<\/span><\/span>/);
  assert.equal(/\.left-nav-icon'\)|iconEl|innerHTML = isReady/.test(nav), false, 'no per-render icon write');
  assert.equal(templateSrc.includes('TICK_NAV_SVG'), false, 'no tick icon of the menu\'s own: the session tick is the one');
  // (TPT9667) that one tick reaches template.html from index.js, like the flyout does
  assert.match(templateSrc, /const \{ SESSION_TICK \} = window\.TipTask\.sessionTick;/);
  assert.match(read('index.js'), /import \* as sessionTick from '\.\/session-tick\.js';[^\n]*\n[\s\S]*window\.TipTask\.sessionTick = sessionTick;/);

  // styles.css: the arc belongs to .loading, and the tick's only selector refuses a running item
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...rules.matchAll(/([^{}]+)\{/g)]
    .flatMap(m => m[1].split(',').map(s => s.trim()))
    .filter(s => s.includes('.left-nav-btn--primary'));
  const tick = '.left-nav-btn--primary.ready:not(.loading):not(.running) .left-nav-ready-tick';
  // (TPT9700) the + under the tick is dimmed behind the tick's own gate: the same selector, one level down
  const dimmed = tick.replace('.left-nav-ready-tick', '.left-nav-icon > svg');
  const arc = '.left-nav-btn--primary.loading .left-nav-icon::after';
  const painted = selectors.filter(s => /\.left-nav-icon(?:::before|::after)?$/.test(s) || /\.(?:ready|running)\b/.test(s));
  assert.deepEqual([...new Set(painted)].sort(), [arc, '.left-nav-btn--primary.running', tick, dimmed].sort(),
    'the arc, the running label, the tick and the + it dims are the only marks on the Create item: no dot is left on ::before');
  assert.match(rule(arc), /border-top-color: var\(--c-primary-border\);/);
  // the tick: hidden by default, shown only by the one selector above, in the session tick's colour
  assert.match(rule('.left-nav-ready-tick'), /display: none;/, 'hidden unless the item is ready');
  const shown = rule(tick);
  assert.match(shown, /display: block;/);
  assert.match(shown, /color: var\(--c-success\);/);
  assert.match(shown, /animation: left-nav-ready-in 0\.2s ease-out;/);
  assert.equal(/background|box-shadow|border/.test(shown), false, 'a tick, not a disc and a ring');
  // (TPT9700) centred on the + icon's own box and layered above the +, not parked on a corner of it:
  // the badge is the 20px icon box grown by the same offset on every side, so both centres are one point
  const iconBox = rule('.left-nav-icon');
  assert.match(iconBox, /width: 20px;\s*height: 20px;\s*position: relative;/, 'the 20px box both marks are drawn on');
  assert.match(shown, /position: absolute;/);
  const badge = badgeBox(shown, 20);
  assert.deepEqual([badge.cx, badge.cy], [10, 10], 'the tick\'s centre is the + icon\'s centre');
  assert.equal(badge.top === badge.right && badge.right === badge.bottom && badge.bottom === badge.left, true, 'the same offset on every side');
  assert.equal(badge.width >= 20, true, `at least as big as the + icon's box, to read as the main mark: ${badge.width}px`);
  assert.equal(badge.width <= badgeBox(rule(arc), 20).width, true, `no wider than the spinner arc it takes over from, so clear of the label and the rail's edge: ${badge.width}px`);
  assert.match(shown, /z-index: 1;/, 'above the + (which sets no z-index), whatever the markup order');
  assert.equal(/(?:^|[\s;])(?:transform|translate|margin)\s*:/.test(shown), false, 'centred by its box: no offset arithmetic, and `transform` belongs to the pop-in\'s scale');
  // one placement for every state of the menu: the expanded menu, the collapsed rail and a narrow window share it
  const placed = [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, body]) => selector.includes('.left-nav-ready-tick') && /(?:^|[\s;])(?:inset|top|right|bottom|left)\s*:/.test(body))
    .map(([, selector]) => selector.trim());
  assert.deepEqual(placed, [tick], 'the tick is placed by one rule, with no per-state override');
  assert.match(rule('.left-nav-ready-tick .session-tick'), /width: 100%;\s*height: 100%;/, 'sized by the badge: `.left-nav-icon svg` would make it the icon\'s 20px');
  assert.match(rule('.left-nav-icon'), /position: relative;/, 'both marks are drawn on the icon\'s own box');
  // (TPT9700) the + beneath is grayed out a little, only while the tick shows: opacity, never hidden,
  // set in one place behind the tick's own gate, so an idle, running or open item keeps it at full strength
  const dim = Number(/opacity: ([\d.]+);/.exec(rule(dimmed))?.[1]);
  assert.equal(dim >= 0.5 && dim < 1, true, `grayed out a little, not hidden: opacity ${dim}`);
  const dimming = [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selector, body]) => selector.includes('.left-nav-icon > svg') && /(?:^|[\s;])opacity\s*:/.test(body))
    .map(([, selector]) => selector.trim());
  assert.deepEqual(dimming, [dimmed], 'the + is dimmed in one rule, and only behind the tick\'s gate');
  assert.match(rules, /\.left-nav-btn--primary \.left-nav-icon > svg \{ transition: opacity 0\.2s ease-out; \}/, 'the + eases with the tick\'s pop-in');
  assert.match(rules, /@keyframes left-nav-ready-in \{\s*from \{ opacity: 0; transform: scale\(0\.4\); \}\s*\}/);
  assert.match(rules, /@media \(prefers-reduced-motion: reduce\) \{\s*\.left-nav-btn--primary\.loading \.left-nav-icon::after \{ animation-duration: 2\.4s; \}\s*\.left-nav-btn--primary\.ready:not\(\.loading\):not\(\.running\) \.left-nav-ready-tick \{ animation: none; \}\s*\.left-nav-btn--primary \.left-nav-icon > svg \{ transition: none; \}\s*\}/);
  // forced colours: the tick keeps a colour of its own, and the arc stays an arc
  assert.match(rules, /@media \(forced-colors: active\) \{\s*\.left-nav-btn--primary\.loading \.left-nav-icon::after \{\s*forced-color-adjust: none;\s*border-color: transparent;\s*border-top-color: Highlight;\s*\}\s*\.left-nav-btn--primary\.ready:not\(\.loading\):not\(\.running\) \.left-nav-ready-tick \{\s*forced-color-adjust: none;\s*color: Highlight;/);
  // …and they leave the dimmed + alone: opacity is not a forced colour
  const forced = [...rules.matchAll(/@media \(forced-colors: active\) \{/g)]
    .map(m => mediaBlock(rules, m[0], m.index)).filter(media => media.includes('.left-nav-ready-tick'));
  assert.equal(forced.length, 1, 'one forced-colours block carries the Create item\'s marks');
  assert.equal(forced[0].includes('.left-nav-icon > svg'), false, 'forced colours leave the + as dimmed as it is');
  const block = css.slice(css.indexOf('/* (TPT9435) The Create item shows one activity mark'), css.indexOf('.left-nav-chevron {'));
  assert.ok(block.length > 0);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block.replace(/\/\*[\s\S]*?\*\//g, '')), false, 'no hard-coded hex colours');
  assert.equal(/left-nav-icon::before/.test(rules), false, 'the filled dot (the icon\'s ::before) is gone');
});

// (TPT9667) The burger menu's Create row has the Create item's two marks, as shapes after its
// text, in place of the ⟳ and ✓ glyphs: template.html's mobileCreateItemHtml(), from source.
function mobileRow(isNewSection, isStreaming, isReady) {
  const context = vm.createContext({ t: i18n.t, escapeAttr: value => String(value), SESSION_TICK });
  vm.runInContext(templateFunction('mobileCreateItemHtml'), context);
  const holder = document.createElement('div');
  holder.innerHTML = context.mobileCreateItemHtml(isNewSection, isStreaming, isReady);
  assert.equal(holder.childElementCount, 1, 'one button');
  return holder.firstElementChild;
}

test('the burger menu\'s Create row shows the Create item\'s marks: the spinner while a turn runs, the tick once proposals wait unseen', () => {
  const reference = document.createElement('div');
  reference.innerHTML = SESSION_TICK;
  for (const isNewSection of [false, true]) {
    for (const isStreaming of [false, true]) {
      for (const isReady of [false, true]) {
        const where = `modal ${isNewSection ? 'open' : 'closed'}, ${isStreaming ? 'a turn running' : 'no turn running'}, ${isReady ? 'proposals unseen' : 'nothing unseen'}`;
        const el = mobileRow(isNewSection, isStreaming, isReady);
        assert.equal(el.tagName.toLowerCase(), 'button', where);
        assert.equal(el.className, `mobile-menu-item${isNewSection ? ' active' : ''}`, where);
        assert.equal(el.dataset.mobileTab, 'new', where);
        assert.equal(/[⟳✓]/.test(el.textContent), false, `${where}: no text glyph`);
        assert.equal(el.firstChild.textContent, `${i18n.t('nav.create')} ...`, `${where}: the row's text is as it was`);
        const spinner = el.querySelector('.mobile-menu-mark--running');
        const tick = el.querySelector('.mobile-menu-mark--ready');
        const marks = el.querySelectorAll('.mobile-menu-mark');
        // the same rule as the left item's classes: the spinner follows the turn, the tick the
        // plan that waits unseen — only after the turn, only with the modal closed — never both
        assert.equal(spinner !== null, isStreaming, `${where}: the spinner is the running turn's`);
        assert.equal(tick !== null, !isStreaming && isReady && !isNewSection, `${where}: the tick comes only after the turn, with the modal closed`);
        assert.equal(marks.length, (spinner ? 1 : 0) + (tick ? 1 : 0), `${where}: one mark at most`);
        for (const mark of marks) assert.equal(mark.getAttribute('aria-hidden'), 'true', `${where}: a shape, not a name`);
        if (spinner) {
          assert.equal(spinner.childElementCount, 1, where);
          assert.equal(spinner.firstElementChild.className, 'session-spinner', `${where}: the generic spinner`);
        }
        if (tick) assert.equal(tick.firstElementChild.outerHTML, reference.firstElementChild.outerHTML, `${where}: the shared tick`);
        // named as the left item is, and only when that item is: never while the modal is open
        const label = isNewSection ? null : isStreaming ? i18n.t('nav.createRunning') : tick ? i18n.t('nav.createReady') : null;
        assert.equal(el.getAttribute('aria-label'), label, where);
      }
    }
  }
  // the call site hands it the page's own three values, in place of the glyph conditions
  const menu = extractFunctionBody(templateSrc, '_loadAndRenderImpl');
  assert.match(menu, /\$\{mobileCreateItemHtml\(isNewSection, isStreaming, isReady\)\}/);
  assert.equal(/data-mobile-tab="new"/.test(menu), false, 'the row\'s markup is the function\'s alone');
  assert.equal(/⟳|\? ' ✓'/.test(menu), false, 'no text glyph is written after the row\'s text');
});

test('styles.css: the burger menu\'s marks keep the Create item\'s colours, and a colour of their own under forced colours', () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(rule('.mobile-menu-mark'), /display: inline-flex;[\s\S]*margin-left: 0\.45rem;/);
  assert.match(rule('.mobile-menu-mark--running .session-spinner'), /border-top-color: var\(--c-primary-border\);/, 'the arc\'s colour on the item');
  assert.match(rule('.mobile-menu-mark--ready'), /color: var\(--c-success\);/, 'the tick\'s colour everywhere');
  assert.match(rules, /@media \(forced-colors: active\) \{\s*\.mobile-menu-mark--running \.session-spinner \{\s*forced-color-adjust: none;\s*border-color: transparent;\s*border-top-color: Highlight;\s*\}\s*\.mobile-menu-mark--ready \{\s*forced-color-adjust: none;\s*color: Highlight;/);
  assert.match(rule('.session-tick'), /width: 1rem;\s*height: 1rem;/, 'the tick is sized by the shared rule');
});

// ── The session rows' data (TPT9600) ────────────────────────────────────────────────────────
// template.html's getObjectiveSessions() says which objective sessions get a row and what each
// row shows, from the objective's tabs (chat-ui.js state.tabsState). Run from source.

// (TPT9665) chat-ui.js tabMark(), the one rule a row's state is read through — the tab header
// asks the same function. chat-ui.js cannot be imported here, so it is cut out of the source.
function tabMarkSource() {
  const chatSource = read('chat-ui.js');
  const start = chatSource.indexOf('function tabMark(');
  assert.notEqual(start, -1, 'chat-ui.js has tabMark()');
  return chatSource.slice(start, chatSource.indexOf('\n}', start) + 2);
}

// tabMark(), the title cap, objectiveSessionTitle() and getObjectiveSessions(), as the page has them.
function sessionSources() {
  const cap = /^const OBJECTIVE_SESSION_TITLE_MAX = \d+;$/m.exec(templateSrc);
  assert.ok(cap, 'OBJECTIVE_SESSION_TITLE_MAX is a one-line number constant in template.html');
  return [tabMarkSource(), cap[0], templateFunction('objectiveSessionTitle'), templateFunction('getObjectiveSessions')].join('\n');
}

// Values built inside the vm belong to its realm: compare their JSON.
const plain = value => JSON.parse(JSON.stringify(value));

function sessionsOf(page, isNewSection = false) {
  const context = vm.createContext({ state: page, sessionNameFromPrompt });
  vm.runInContext(sessionSources(), context);
  return plain(context.getObjectiveSessions(isNewSection));
}

const asked = content => ({ role: 'user', content });
const answered = (extra = {}) => ({ role: 'assistant', content: 'A plan', ...extra });
const proposals = () => answered({ cards: [{ id: 'TPT1' }] });
// A tab as chat-ui.js keeps it: a tab with no chat is a New Objective form nobody has submitted.
const sessionTab = (tabId, messages, extra = {}) => ({
  tabId, title: `tab ${tabId}`, status: 'done', chatState: messages ? { messages } : null, ...extra,
});

test('template.html: a session is a tab whose prompt was submitted, and stays one until its tab goes', () => {
  const page = {
    activeTab: 'board',
    activeTabId: 'A',
    tabsState: [
      sessionTab('A', [asked('Add a billing webhook'), proposals()]),
      sessionTab('B', null), // the unsubmitted form
      sessionTab('C', [asked('Fix the login redirect')], { status: 'streaming' }),
    ],
  };
  assert.deepEqual(sessionsOf(page).map(session => [session.id, session.title]),
    [['A', 'Add a billing webhook'], ['C', 'Fix the login redirect']], 'in the order of the tabs');
  // Saving a session's tasks, or closing its tab, removes the tab: its row goes with it.
  page.tabsState.splice(0, 1);
  assert.deepEqual(sessionsOf(page).map(session => session.id), ['C']);
  // no tab holds a chat: no rows
  for (const tabsState of [[sessionTab('B', null)], [], null, undefined]) {
    assert.deepEqual(sessionsOf({ activeTab: 'board', activeTabId: 'B', tabsState }), []);
  }
});

test('template.html: each session carries its own state — running, ready, neither', () => {
  const page = {
    activeTab: 'board',
    activeTabId: 'ready',
    tabsState: [
      sessionTab('sent', [asked('one')], { status: 'streaming' }), // sent, nothing streamed back yet
      sessionTab('streaming', [asked('two'), answered({ streaming: true })], { status: 'done' }), // a stale tab status
      sessionTab('again', [asked('three'), proposals(), asked('more'), answered({ streaming: true })], { status: 'streaming' }),
      sessionTab('ready', [asked('four'), proposals()]),
      sessionTab('seen', [asked('five'), proposals()]),
      sessionTab('talk', [asked('six'), answered()]), // a reply with no proposals
      // a chat restored with no messages: computeTabStatus() (chat-ui.js) calls it idle
      sessionTab('bare', undefined, { chatState: {}, status: 'idle' }),
    ],
  };
  page.tabsState[4].chatState.tickSeen = true;
  const states = isNewSection => Object.fromEntries(sessionsOf(page, isNewSection)
    .map(({ id, running, ready }) => [id, running ? 'running' : ready ? 'ready' : '']));
  // (TPT9665) ready once the plan is in, seen or not — exactly when the session's tab header shows
  // its tick (chat-tab-navigation.test.js holds the two to one rule)
  assert.deepEqual(states(false), {
    sent: 'running', streaming: 'running', again: 'running', ready: 'ready', seen: 'ready', talk: 'ready', bare: '',
  });
  for (const session of sessionsOf(page)) {
    assert.equal(session.running && session.ready, false, `${session.id}: one state at a time`);
    assert.equal(session.current, false, 'the Create modal is closed: no session is on screen');
  }

  // The Create modal shows the objective on the "ready" tab: that session is current. Its plan is
  // in, so it stays ready — the row shows the tick its tab on screen shows.
  page.activeTab = 'objective';
  const shown = sessionsOf(page, true);
  assert.deepEqual(shown.filter(session => session.current).map(session => session.id), ['ready']);
  assert.equal(shown.find(session => session.id === 'ready').ready, true);
  // a session that holds proposals is ready whatever its turn status says, on screen or not
  const unfinished = sessionTab('pending', [asked('seven'), proposals()], { status: 'idle' });
  page.tabsState.push(unfinished);
  page.activeTabId = 'pending';
  assert.equal(sessionsOf(page, true).find(session => session.id === 'pending').ready, true, 'on screen');
  page.activeTabId = 'ready';
  assert.equal(sessionsOf(page, true).find(session => session.id === 'pending').ready, true, 'waiting unseen');
  // a turn that failed leaves no mark — unless proposals came before it
  const failed = sessionTab('failed', [asked('eight')], { status: 'error' });
  const failedAfterPlan = sessionTab('failedAfterPlan', [asked('nine'), proposals()], { status: 'error' });
  page.tabsState.push(failed, failedAfterPlan);
  assert.deepEqual(plain(sessionsOf(page, true).filter(session => session.id.startsWith('failed')).map(({ id, running, ready }) => [id, running, ready])),
    [['failed', false, false], ['failedAfterPlan', false, true]]);
  page.tabsState.pop();
  page.tabsState.pop();
  page.tabsState.pop();
  assert.equal(states(true).sent, 'running', 'the other sessions keep their own state');
  // a running session on screen is both current and running
  page.activeTabId = 'again';
  assert.deepEqual(plain(sessionsOf(page, true).find(session => session.id === 'again')),
    { id: 'again', title: 'three', running: true, ready: false, current: true });
  assert.equal(states(true).ready, 'ready', 'left for another tab unseen: ready again');

  // The modal shows New Task: the objective is not on screen, so no session is current.
  page.activeTab = 'new_task';
  page.activeTabId = 'ready';
  assert.equal(sessionsOf(page, true).some(session => session.current), false);
  assert.equal(states(true).ready, 'ready');
  // The modal is closed, whatever tab the objective last showed.
  page.activeTab = 'objective';
  assert.equal(sessionsOf(page, false).some(session => session.current), false);
});

test('template.html: a session\'s title is its tab\'s pinned label, else its prompt on one line, cut at 80 characters', () => {
  const titleOf = (tab) => {
    const [session] = sessionsOf({ activeTab: 'board', activeTabId: tab.tabId, tabsState: [tab] });
    return session.title;
  };
  const tab = (messages, extra = {}) => ({ tabId: 'A', title: '', status: 'done', chatState: { messages }, ...extra });
  // the whole prompt, not the 30 characters the tab header keeps
  const prompt = 'Let customers export their invoices as PDF from the billing page';
  assert.equal(titleOf(tab([asked(prompt)], { title: prompt.slice(0, 30) })), prompt);
  assert.equal(titleOf(tab([asked('Line one\n\n  line two\tand three  ')])), 'Line one line two and three');
  // a tab opened with a label of its own (a split, an import) keeps it
  assert.equal(titleOf(tab([asked('Split this task into subtasks: …')], { title: 'Split TPT12', titlePinned: true })), 'Split TPT12');
  assert.equal(titleOf(tab([asked('The prompt')], { title: '', titlePinned: true })), 'The prompt', 'an empty pinned label names nothing');
  // the cap
  const exact = 'a'.repeat(80);
  assert.equal(titleOf(tab([asked(exact)])), exact);
  assert.equal(titleOf(tab([asked(`${exact}b`)])), `${exact}…`);
  assert.equal(titleOf(tab([asked(`${'a'.repeat(79)} ${'b'.repeat(40)}`)])), `${'a'.repeat(79)}…`, 'no space before the ellipsis');
  const huge = titleOf(tab([asked('word '.repeat(400000))]));
  assert.equal(huge.length <= 81 && huge.endsWith('…'), true, 'a pasted document is cut like any other prompt');
  // the first message that says something
  assert.equal(titleOf(tab([answered(), asked(''), asked('The real prompt')])), 'The real prompt');
  // nothing to name it by: the tab's own title, else none — the row then shows its placeholder
  assert.equal(titleOf(tab([answered()], { title: 'Imported' })), 'Imported');
  assert.equal(titleOf(tab([asked('   \n ')], { title: 'Imported' })), 'Imported');
  assert.equal(titleOf(tab([answered()])), '');
  assert.equal(titleOf({ tabId: 'A', status: 'done', chatState: {} }), '');
});

// (TPT9618) The composer's File control writes an image as "![name](url)" and a file as
// "[name](url)": a prompt that starts with an attachment starts with its markdown.
test('template.html: a session\'s title reads its prompt as the user does — attached images left out, attached files by name', () => {
  const titleOf = (content, extra = {}) => {
    const tab = { tabId: 'A', title: '', status: 'done', chatState: { messages: [asked(content)] }, ...extra };
    return sessionsOf({ activeTab: 'board', activeTabId: 'A', tabsState: [tab] })[0].title;
  };
  const image = '![img](https://web.tipatask.com/api/projects/2/images/539)';
  const file = '[invoice-spec.pdf](https://web.tipatask.com/api/projects/2/files/77)';
  // a prompt that starts with an image
  assert.equal(titleOf(`${image} Let in-progress new objective chat button have same size`),
    'Let in-progress new objective chat button have same size');
  assert.equal(titleOf(`${image}\n\n${image}\nCompare the two screenshots`), 'Compare the two screenshots');
  // one that starts with a file
  assert.equal(titleOf(`${file} Build the export this spec describes`), 'invoice-spec.pdf Build the export this spec describes');
  // an image between words keeps them apart, as it stands on a line of its own
  assert.equal(titleOf(`Make this${image}look like the mockup`), 'Make this look like the mockup');
  // one that is only an image: the attachment's label, the first one that says something
  assert.equal(titleOf(image), 'img');
  assert.equal(titleOf(`  ${image.replace('img', '')}\n![Billing page.png](https://web.tipatask.com/api/projects/2/images/540)\n${image}\n`),
    'Billing page.png');
  // nothing names it: the tab's own title, else none — the row then shows its placeholder
  assert.equal(titleOf('![](https://web.tipatask.com/api/projects/2/images/539)', { title: 'Imported' }), 'Imported');
  assert.equal(titleOf('![ ](https://web.tipatask.com/api/projects/2/images/539)'), '');
  // the cap counts what the row shows, not the markdown in front of it
  assert.equal(titleOf(`${image} ${'a'.repeat(80)}`), 'a'.repeat(80));
  assert.equal(titleOf(`${image} ${'a'.repeat(80)}b`), `${'a'.repeat(80)}…`);
  // a tab opened with a label of its own still keeps it
  assert.equal(titleOf(`${image} Split this task`, { title: 'Split TPT12', titlePinned: true }), 'Split TPT12');
  // a pasted document or an imported e-mail full of brackets is read in one pass, where a pattern
  // that backtracks reads the rest of the second of these again from every "["
  assert.equal(titleOf('[]'.repeat(200000)), `${'[]'.repeat(40)}…`);
  assert.equal(titleOf(`${'['.repeat(200000)}](x`), `${'['.repeat(80)}…`);
  assert.equal(titleOf(`${image} `.repeat(50000)), 'img');
});

test('the rows follow the objective\'s tabs through the left menu\'s sync; the Create item\'s marks stay as they were', () => {
  const nav = navHarness();
  const { page, fromState, marks, icon } = nav;
  const plus = icon().firstElementChild;
  const readyTick = nav.readyTick();
  const shown = () => rows().map(el => [el.dataset.sessionId, el.dataset.state || '', el.classList.contains('is-current') ? 'current' : '']);
  // (TPT9601) New Objective says nothing of any session, and is the current item only while the
  // modal is on the new-objective prompt.
  const entrySays = () => described(entry('objective'));
  const entryCurrent = () => entry('objective').classList.contains('is-current');
  const hint = i18n.t('nav.objectiveSub');
  const named = () => trigger().getAttribute('aria-label');

  // No objective yet: the menu is the two entries.
  fromState();
  assert.equal(rows().length, 0);
  assert.equal(group().hidden, true);
  assert.equal(entryCurrent(), false, 'the Create modal is closed');

  // The New Objective form is open and nothing is submitted: still no row, and the entry is current.
  page.tabsState = [sessionTab('A', null)];
  page.activeTabId = 'A';
  page.activeTab = 'objective';
  fromState();
  assert.equal(rows().length, 0);
  assert.equal(entryCurrent(), true, 'the modal is on the new-objective prompt');

  // The prompt is submitted: a row, running and current; the Create item spins.
  page.tabsState[0] = sessionTab('A', [asked('Add a billing webhook')], { status: 'streaming' });
  fromState();
  assert.deepEqual(shown(), [['A', 'running', 'current']]);
  assert.equal(row('A').querySelector('.create-flyout-session-title').textContent, 'Add a billing webhook');
  assert.deepEqual(marks(), { arc: true, running: false, tick: false });
  assert.deepEqual([entrySays(), entryCurrent()], [hint, false],
    'a session is on screen now: its row says it runs and is current, New Objective neither');
  const rowA = row('A');

  // The modal is closed while it plans: the row is no longer current.
  page.activeTab = 'board';
  fromState();
  assert.deepEqual(shown(), [['A', 'running', '']]);
  assert.deepEqual([marks(), named()], [{ arc: true, running: true, tick: false }, i18n.t('nav.createRunning')]);

  // Its proposals land: the row turns ready, in place; the Create item shows its tick.
  page.tabsState[0].status = 'done';
  page.tabsState[0].chatState.messages.push(proposals());
  fromState();
  assert.deepEqual(shown(), [['A', 'ready', '']]);
  assert.equal(is(row('A'), rowA), true, 'the same button: a pointer or the keyboard resting on it is not disturbed');
  assert.deepEqual([marks(), named()], [{ arc: false, running: false, tick: true }, i18n.t('nav.createReady')]);
  assert.equal(entrySays(), hint);

  // A second session starts planning: each row shows its own state, the Create item the arc alone.
  page.tabsState.push(sessionTab('B', [asked('Fix the login redirect')], { status: 'streaming' }));
  fromState();
  assert.deepEqual(shown(), [['A', 'ready', ''], ['B', 'running', '']]);
  assert.deepEqual(marks(), { arc: true, running: true, tick: false }, 'a running turn comes first: no tick beside the arc');
  assert.equal(entrySays(), hint);

  // (TPT9601) New Objective is picked while one plan waits and one runs: the modal opens on a new
  // prompt tab. Neither session is touched — each row keeps its state, neither is current — and
  // the entry is the current item.
  page.tabsState.push(sessionTab('C', null));
  page.activeTab = 'objective';
  page.activeTabId = 'C';
  fromState();
  assert.deepEqual(shown(), [['A', 'ready', ''], ['B', 'running', '']]);
  assert.equal(entryCurrent(), true);
  assert.deepEqual(marks(), { arc: true, running: false, tick: false });

  // The first session is opened from its row (openCreateMode() marks it seen): current, and
  // (TPT9629) still ready — its row shows the tick its tab header does; the Create item, no tick.
  page.activeTabId = 'A';
  page.tabsState[0].chatState.tickSeen = true;
  fromState();
  assert.deepEqual(shown(), [['A', 'ready', 'current'], ['B', 'running', '']]);
  assert.equal(row('A').querySelector('.create-flyout-session-mark svg.session-tick') !== null, true, 'the tick, an SVG');
  assert.equal(entryCurrent(), false);
  assert.deepEqual(marks(), { arc: true, running: false, tick: false });

  // Its tasks are saved: the tab is gone, and so is the row. The other row is the same button.
  const rowB = row('B');
  page.tabsState.splice(0, 1);
  page.activeTabId = 'B';
  page.activeTab = 'board';
  fromState();
  assert.deepEqual(shown(), [['B', 'running', '']]);
  assert.equal(rowA.isConnected, false);
  assert.equal(is(row('B'), rowB), true);

  // The last session is closed: the rows are gone and the Create item is at rest.
  page.tabsState = [];
  page.activeTabId = null;
  fromState();
  assert.equal(rows().length, 0);
  assert.equal(group().hidden, true);
  assert.deepEqual([marks(), named(), entrySays(), entryCurrent()],
    [{ arc: false, running: false, tick: false }, i18n.t('nav.create'), hint, false]);
  assert.equal(iconIsUntouched(nav, plus, readyTick), true, 'the + icon and the tick\'s wrapper are untouched throughout');
});

// (TPT9601) The other New Objective controls follow the entry's rule: the empty board's Create
// Objective and a new project's first-open prompt (openNewObjectiveForm()), and the burger menu's
// Objective item.

test('the New Objective form opens on the new-objective prompt, beside a session that runs or waits', async () => {
  const h = pickHarness({ tab: 'board' });
  const session = h.state.chatState;
  const opened = h.context.openNewObjectiveForm({ focus: true });
  assert.deepEqual(h.calls.prompts, [{ tab: 'board', renders: 0 }], 'the prompt becomes the active tab before anything renders');
  assert.equal(h.state.activeTab, 'objective');
  assert.equal(h.state.activeTabId, 'tab-prompt');
  assert.equal(h.state.chatState, null);
  assert.equal(session.tickSeen, false, 'the session is not marked seen');
  assert.deepEqual(h.calls.dismissed, [], 'and keeps its "Objective complete" card');
  assert.deepEqual(h.calls.stored, [['todo-active-new-form', 'objective']]);
  assert.equal(h.calls.renders.length, 1);
  assert.deepEqual(plain(h.calls.renders[0]), { options: { scrollToTop: true }, tab: 'objective' });
  assert.deepEqual(h.calls.composerFocus, [], 'the caret waits for the render');
  await h.finishRender();
  await opened;
  assert.deepEqual(plain(h.calls.composerFocus), [{ options: { preventScroll: true }, tab: 'objective', renders: 1 }]);

  // the empty board's CTA asks for no caret
  const cta = pickHarness({ tab: 'board', chat: false });
  const done = cta.context.openNewObjectiveForm();
  assert.equal(cta.state.activeTab, 'objective');
  assert.equal(cta.calls.renders.length, 1);
  await cta.finishRender();
  await done;
  assert.deepEqual(cta.calls.composerFocus, []);
});

test('the New Objective form with every tab holding a session and no room for one more opens nothing', async () => {
  const h = pickHarness({ tab: 'board', full: true });
  const session = h.state.chatState;
  await h.context.openNewObjectiveForm({ focus: true });
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.state.activeTab, 'board');
  assert.equal(h.state.activeTabId, 'tab-1');
  assert.equal(h.state.chatState, session);
  assert.deepEqual(h.calls.renders, []);
  assert.deepEqual(h.calls.stored, []);
  assert.deepEqual(h.calls.composerFocus, []);
});

test('template.html: the burger menu\'s Objective item is a New Objective pick; its Create item reopens the modal as it was', () => {
  const at = templateSrc.indexOf("app.querySelectorAll('.mobile-menu-item').forEach(btn => {");
  assert.notEqual(at, -1, 'the burger menu\'s item handler exists');
  const end = templateSrc.indexOf('\n  });\n', at);
  assert.notEqual(end, -1);
  const handler = templateSrc.slice(at, end).replace(/^\s*\/\/.*$/gm, '');
  // Objective: the prompt, or nothing when there is no room for one — and no session is touched
  assert.match(handler, /\} else \{\s*if \(tab === 'objective' && !showNewObjectivePrompt\(\)\) \{\s*toggleMobileMenu\(false\);\s*return;\s*\}\s*state\.activeTab = tab;\s*\}/);
  const [create, rest] = handler.split('} else {');
  assert.equal(/tickSeen|dismissObjectiveNotification|showObjectiveSession/.test(rest), false,
    'the Objective item marks no session seen and dismisses no card');
  // Create: the mode the modal was last in, on the objective tab that was active — whose session
  // is seen, and its card dismissed, only when the objective is the mode that opens
  assert.match(create, /if \(tab === 'new'\) \{\s*if \(!isNewSection\) \{[\s\S]*?\}\s*if \(state\.activeTab === 'objective'\) \{\s*if \(state\.chatState\) state\.chatState\.tickSeen = true;\s*if \(state\.activeTabId\) dismissObjectiveNotification\(state\.activeTabId\);\s*\}\s*$/);
  assert.equal((create.match(/tickSeen = /g) || []).length, 1);
  assert.equal((create.match(/dismissObjectiveNotification\(/g) || []).length, 1);
  assert.equal(create.includes('showNewObjectivePrompt'), false);
  // every New Objective control goes through the one helper: the flyout's entry, the shared
  // opener of the empty board and the first-open prompt, and this menu's item
  assert.equal((templateSrc.match(/showNewObjectivePrompt\(\)/g) || []).length, 3);
  assert.match(templateFunction('openNewObjectiveForm'), /^async function openNewObjectiveForm\(\{ focus = false \} = \{\}\) \{\n  if \(!showNewObjectivePrompt\(\)\) return;\n  state\.activeTab = 'objective';/);
});

test('template.html: the rows are synced from the objective\'s tabs, and a row\'s pick reaches the tab switch', () => {
  const nav = extractFunctionBody(templateSrc, 'syncLeftNavPanel');
  assert.match(nav, /createFlyout\.syncCreateFlyout\(\{[^}]*\bsessions: getObjectiveSessions\(isNewSection\),\s*\}\);/);
  // one handler for entries and rows: the flyout passes a row's session id as the second argument
  assert.match(nav, /createFlyout\.mountCreateFlyout\(\{\s*trigger: panel\.querySelector\('\[data-section="new"\]'\),\s*onSelect: openCreateMode,\s*\}\);/);
  const pick = extractFunctionBody(templateSrc, 'openCreateMode');
  assert.match(pick, /^function openCreateMode\(mode, sessionId\) \{/);
  assert.match(pick, /leaveTaskSurfacesForNav\(\(\) => openCreateMode\(next, sessionId\)\)/, 'a pick retried after the workspace closes keeps its session');
  // the tab the pick names — the row's session, else (TPT9601) the new-objective prompt — is made
  // the active tab before the pick decides between "already showing" and a render
  assert.match(pick, /if \(next === 'objective'\) \{[\s\S]*?if \(sessionId && showObjectiveSession\(sessionId\)\) \{\s*if \(state\.chatState\) state\.chatState\.tickSeen = true;\s*\} else if \(!showNewObjectivePrompt\(\)\) \{[\s\S]{0,260}?return;\s*\}\s*\}\s*const alreadyShown = state\.activeTab === next;/);
  assert.equal((pick.match(/showObjectiveSession\(/g) || []).length, 1);
  assert.equal((pick.match(/showNewObjectivePrompt\(/g) || []).length, 1);
  assert.equal((pick.match(/tickSeen = /g) || []).length, 1, 'only a session row\'s pick marks a session seen');
  assert.match(templateSrc, /const \{[^}]*\bshowObjectiveSession,[^}]*\} = chatUI;/);
  assert.match(templateSrc, /const \{[^}]*\bshowNewObjectivePrompt,[^}]*\} = chatUI;/);
  assert.match(read('chat-ui.js'), /^export function showObjectiveSession\(tabId\) \{/m);
  assert.match(read('chat-ui.js'), /^export function showNewObjectivePrompt\(\) \{/m);
});

test('no Objective / Task tab strip is rendered, bound or styled anywhere', () => {
  for (const file of ['template.html', 'chat-ui.js', 'task-board.js', 'composer-header.js', 'chat-task-preview.js', 'objective-modal.js']) {
    const src = read(file);
    assert.equal(src.includes('composer-header-btn'), false, `${file} still names .composer-header-btn`);
    assert.equal(src.includes('composer-header-nav'), false, `${file} still names .composer-header-nav`);
  }
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\.composer-header-(?:btn|nav)\b/.test(rules), false, 'styles.css still styles the mode switch');
  // the only data-tab buttons left are the Tasks views' own
  assert.match(templateSrc, /app\.querySelectorAll\('\.nav-tabs button\[data-tab\], \.backlog-hint-link\[data-tab\]'\)\.forEach\(bindTabButton\);/);
  assert.equal((templateSrc.match(/\.forEach\(bindTabButton\)/g) || []).length, 1);
  const bind = extractFunctionBody(templateSrc, 'bindTabButton');
  assert.equal(/objective|new_task|ACTIVE_NEW_TAB_KEY|isNewSectionTab/.test(bind.replace(/\/\/.*$/gm, '')), false,
    'bindTabButton() switches Tasks views only');
  assert.match(read('composer-header.js'), /import \{ createMode \} from '\.\/create-modes\.js';/);
});

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^ *${escaped} \\{([^}]*)\\}`, 'm'));
  assert.ok(match, `${selector} { … } not found in styles.css`);
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '');
}

const zIndex = body => Number(/z-index:\s*(\d+)/.exec(body)?.[1]);

test('styles.css: the menu sits at the left menu\'s edge, expanded, collapsed and in a narrow window', () => {
  const box = rule('.create-flyout');
  assert.match(box, /position: fixed;/);
  assert.match(box, /--create-flyout-rail: 200px;/);
  assert.match(box, /left: var\(--create-flyout-rail\);/);
  assert.match(box, /top: var\(--create-flyout-top, 52px\);/, 'create-flyout.js supplies the top');
  assert.match(css, /body\.left-nav-collapsed \.create-flyout \{ --create-flyout-rail: 56px; \}/);
  assert.match(css, /@media \(max-width: 768px\) \{\s*\.create-flyout \{ --create-flyout-rail: 56px; \}/);
  // the same offsets as the surfaces that leave the left menu uncovered
  assert.match(rule('.objective-modal'), /inset: 0 0 0 200px;/);
  assert.match(css, /body\.left-nav-collapsed \.objective-modal \{ left: 56px; \}/);
  assert.match(css, /\.create-flyout\[hidden\] \{ display: none; \}/);
  // the gap to the card belongs to the box, so the pointer crosses no dead strip
  assert.match(box, /padding-left: 6px;/);
});

test('styles.css: the menu never leaves the window', () => {
  const box = rule('.create-flyout');
  const card = rule('.create-flyout-menu');
  assert.match(box, /max-height: calc\(100vh - 16px\);/, '8px clear of the top and the bottom');
  assert.match(box, /display: flex;\s*flex-direction: column;/);
  assert.match(card, /min-height: 0;\s*overflow-y: auto;/, 'the card scrolls inside when the window is shorter still');
  assert.match(card, /max-width: min\(22rem, calc\(100vw - var\(--create-flyout-rail\) - 14px\)\);/,
    'no wider than what is left beside the left menu: its 6px gap plus 8px to the window\'s edge');
  assert.match(card, /width: max-content;/);
  assert.equal(/white-space:\s*nowrap/.test(rule('.create-flyout-label') + rule('.create-flyout-hint') + rule('.create-flyout-item')), false,
    'entries wrap in a narrow window');
  assert.match(rule('.create-flyout-item'), /grid-template-columns: auto minmax\(0, 1fr\);/);
});

test('styles.css: the menu shows above every surface that leaves the left menu uncovered', () => {
  const own = zIndex(rule('.create-flyout'));
  assert.equal(own, 3500);
  const railLive = {
    'the Create modal': zIndex(rule('.objective-modal')),
    'a task terminal': zIndex(rule('.terminal-overlay')),
    'the task workspace': zIndex(/^\.task-edit-overlay \{([^}]*)\}/m.exec(css)[1]),
    'the task workspace with its chat open': zIndex(/body\.task-chat-open \.task-edit-overlay \{([^}]*)\}/.exec(css)[1]),
  };
  for (const [name, value] of Object.entries(railLive)) {
    assert.equal(Number.isFinite(value) && value < own, true, `${name} (${value}) would cover the menu`);
  }
  assert.equal(own < zIndex(rule('.tt-saving-indicator')), true, 'toasts and tooltips stay above it');
});

test('styles.css: the menu is painted from the palette, with the accent tokens made for each job', () => {
  const start = css.indexOf('/* ── Create flyout (TPT9390) ──');
  const end = css.indexOf('.sidebar-toggle {');
  assert.ok(start > 0 && end > start);
  const block = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(block), false, 'no hard-coded hex colours');
  assert.equal(/var\(--c-primary(?:-hover)?\)/.test(block), false, 'raw --c-primary is a fill colour, not text or a ring');

  const card = rule('.create-flyout-menu');
  assert.match(card, /background: var\(--c-bg-card\);/);
  assert.match(card, /border: 1px solid var\(--create-flyout-edge\);/);
  assert.match(card, /--create-flyout-edge: color-mix\(in srgb, var\(--c-text\) 14%, transparent\);/);
  assert.match(rule('.create-flyout-hint'), /color: var\(--c-text-secondary\);/, '--c-text-muted misses AA on several light cards');
  assert.match(rule('.create-flyout-icon'), /background-color: var\(--left-nav-active-bg\);\s*color: var\(--left-nav-active-fg\);/);
  assert.match(block, /\.create-flyout-item:hover,\s*\.create-flyout-item:focus \{\s*background-color: var\(--left-nav-btn-state-bg\);/);
  assert.match(rule('.create-flyout-item:focus-visible'), /outline: 2px solid var\(--c-primary-border\);/);
  assert.match(block, /\.create-flyout-item\.is-current,\s*\.create-flyout-item\.is-current:hover,\s*\.create-flyout-item\.is-current:focus \{\s*background-color: var\(--left-nav-active-bg\);\s*box-shadow: inset 3px 0 0 var\(--left-nav-active-fg\);/);
  assert.match(rule('.create-flyout-item.is-current .create-flyout-label'), /color: var\(--left-nav-active-fg\);/);
  // (TPT9601) an entry has no status to paint: a session's state is on its row
  assert.equal(css.includes('create-flyout-status'), false);
  assert.match(rule('.create-flyout-item'), /grid-template-areas:\s*"icon label"\s*"icon hint";/);
  assert.match(block, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?animation: none;/);
  assert.match(block, /@media \(forced-colors: active\) \{\s*\.create-flyout-item\.is-current \{\s*outline: 1px solid Highlight;/);

  // the modal heading: same icon pair, AA text tokens on the modal's ground
  assert.match(rule('.composer-header-icon'), /background-color: var\(--left-nav-active-bg\);\s*color: var\(--left-nav-active-fg\);/);
  assert.match(rule('.composer-header-heading'), /color: var\(--c-text\);/);
  assert.match(rule('.composer-subheader'), /color: var\(--c-text-secondary\);/);
});

test('styles.css: the Create item shows it opens a menu, and only while its label shows', () => {
  assert.match(rule('.left-nav-chevron'), /margin-left: auto;/);
  assert.match(css, /body\.left-nav-collapsed \.left-nav-label,\s*body\.left-nav-collapsed \.left-nav-chevron \{\s*display: none;\s*\}/);
  assert.match(css, /@media \(max-width: 768px\) \{\s*\.create-flyout \{ --create-flyout-rail: 56px; \}\s*\.left-nav-chevron \{ display: none; \}\s*\}/);
  assert.match(rule('.left-nav-btn[aria-expanded="true"]:not(.active)'), /background-color: var\(--left-nav-btn-state-bg\);/);
});

// (TPT9600) The session rows under New Objective.
test('styles.css: a session row is an entry\'s size, one indented line in the entries\' own colours', () => {
  const start = css.indexOf('/* ── Create flyout (TPT9390) ──');
  const end = css.indexOf('.sidebar-toggle {');
  assert.ok(start > 0 && end > start);
  const block = css.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const value = (body, property) => new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(body)?.[1];

  // indented to the entries' text column: the first column is their icon tile, the gap is
  // theirs, and the mark is centred where the icon is
  const row = rule('.create-flyout-session');
  const item = rule('.create-flyout-item');
  const icon = rule('.create-flyout-icon');
  const tile = value(icon, 'width');
  assert.equal(tile, '2.1rem');
  assert.equal(value(row, 'grid-template-columns'), `${tile} minmax(0, 1fr)`);
  assert.equal(value(row, 'column-gap'), value(item, 'column-gap'));
  assert.match(rule('.create-flyout-session-mark'), /justify-self: center;/);
  assert.match(row, /align-items: center;/, 'the mark and the title sit in the middle of the row\'s height');
  assert.equal(parseFloat(value(row, 'font-size')) < parseFloat(value(rule('.create-flyout-label'), 'font-size')), true,
    'a row is quieter than the entry it belongs to');

  // (TPT9616) an entry's size: its padding, its corners, and its height — one token both take
  // as their least height, so the row and the entries come out exactly the same height
  assert.equal(value(row, 'padding'), value(item, 'padding'), 'the same padding as an entry, on all four sides');
  assert.equal(value(row, 'border-radius'), value(item, 'border-radius'));
  assert.equal(value(row, 'min-height'), 'var(--create-flyout-item-height)');
  assert.equal(value(item, 'min-height'), 'var(--create-flyout-item-height)');
  // the token is an entry's own height while its label and hint take a line each: the block
  // padding around the taller of the icon tile and label line + gap + hint line — built from the
  // entry's rules, so a change to any of those numbers that leaves the token behind fails here
  const [padTop, , padBottom] = value(item, 'padding').split(' ');
  assert.equal(padTop, padBottom, 'an entry is padded alike above and below');
  const label = rule('.create-flyout-label');
  const hint = rule('.create-flyout-hint');
  assert.equal(value(icon, 'height'), tile, 'the icon tile is square');
  assert.equal(value(rule('.create-flyout-menu'), '--create-flyout-item-height'),
    `calc(2 * ${padTop} + max(${value(icon, 'height')}, ${value(label, 'font-size')} * ${value(label, 'line-height')}`
    + ` + ${value(item, 'row-gap')} + ${value(hint, 'font-size')} * ${value(hint, 'line-height')}))`);
  assert.equal(value(row, 'height'), undefined, 'a least height, never a fixed one');

  // one line, cut with an ellipsis; a long title never widens the menu or pushes New Task around
  assert.match(rule('.create-flyout-session-title'), /overflow: hidden;\s*white-space: nowrap;\s*text-overflow: ellipsis;/);
  assert.match(row, /minmax\(0, 1fr\)/, 'the title column may shrink below its text');
  assert.match(rule('.create-flyout-sessions'), /contain: inline-size;/);
  assert.match(rule('.create-flyout-sessions'), /display: flex;\s*flex-direction: column;\s*gap: 2px;\s*flex-shrink: 0;/);
  assert.match(block, /\.create-flyout-sessions\[hidden\] \{ display: none; \}/, 'display: flex would otherwise show the empty group');
  assert.match(rule('.create-flyout-menu:has(.create-flyout-session)'),
    /min-width: min\(15rem, calc\(100vw - var\(--create-flyout-rail\) - 14px\)\);/,
    'room for a readable title in a language with short entry texts, and never past the window');
  assert.match(row, /flex-shrink: 0;/, 'in a short window the menu scrolls; rows are not squeezed');

  // the entries' grounds and rings, token for token
  assert.match(row, /background-color: transparent;\s*color: var\(--c-text\);/);
  assert.match(row, /border: 0;/);
  assert.match(block, /\.create-flyout-session:hover,\s*\.create-flyout-session:focus \{\s*background-color: var\(--left-nav-btn-state-bg\);/);
  assert.equal(rule('.create-flyout-session:focus-visible').replace(/\s+/g, ' ').trim(),
    rule('.create-flyout-item:focus-visible').replace(/\s+/g, ' ').trim(), 'the same keyboard ring as an entry');
  assert.match(block, /\.create-flyout-session\.is-current,\s*\.create-flyout-session\.is-current:hover,\s*\.create-flyout-session\.is-current:focus \{\s*background-color: var\(--left-nav-active-bg\);\s*box-shadow: inset 3px 0 0 var\(--left-nav-active-fg\);/);
  assert.match(rule('.create-flyout-session.is-current .create-flyout-session-title'), /color: var\(--left-nav-active-fg\);/);

  // (TPT9665) the mark: no look of its own while the row has no state — no ring, no dot, only its
  // place in the first column — a spinner while the plan runs, the tab's tick once it is in
  const blank = rule('.create-flyout-session-mark');
  assert.equal(blank.replace(/\s+/g, ' ').trim(), 'justify-self: center;', 'a row with no state draws nothing');
  const spinner = rule('.create-flyout-session[data-state="running"] .create-flyout-session-mark');
  assert.match(spinner, /border-radius: 50%;\s*border-top-color: currentColor;\s*color: var\(--c-primary-text\);\s*animation: spin 0\.8s linear infinite;/);
  assert.match(css, /@keyframes spin \{/);
  // ready: the tab's tick — the SVG is drawn in currentColor and sized by .session-tick, so the
  // row only names the colour: the tab's token, no ring, no fill
  const tick = rule('.create-flyout-session[data-state="ready"] .create-flyout-session-mark');
  assert.equal(tick.replace(/\s+/g, ' ').trim(), 'color: var(--c-success);');
  assert.match(rule('.chat-tab-tick'), /color: var\(--c-success\);/, 'the same token on the tab header');
  assert.match(rule('.session-tick'), /display: block;\s*flex-shrink: 0;\s*width: 1rem;\s*height: 1rem;/, 'one size, 1rem, wherever it is drawn');
  assert.equal(css.includes('chat-tab-ready'), false, 'no ready dot');
  assert.equal(css.includes('chat-tab-err'), false, 'no failed mark');

  // reduced motion: no spinning, no fade; forced colours: the marks and the current row stay visible
  const media = (query) => {
    const at = block.indexOf(`@media (${query}) {`);
    assert.ok(at >= 0, `the flyout has a ${query} block`);
    const next = block.indexOf('@media', at + 1);
    return block.slice(at, next < 0 ? block.length : next);
  };
  const calm = media('prefers-reduced-motion: reduce');
  assert.match(calm, /\.create-flyout-session\[data-state="running"\] \.create-flyout-session-mark \{ animation: none; \}/);
  assert.match(calm, /\.create-flyout-session \{ transition: none; \}/);
  const forced = media('forced-colors: active');
  assert.match(forced, /\.create-flyout-session\.is-current \{\s*outline: 1px solid Highlight;\s*outline-offset: -3px;\s*\}/);
  assert.match(forced, /\.create-flyout-session:focus-visible \{\s*outline: 2px solid Highlight;\s*outline-offset: -2px;\s*\}/);
  assert.match(forced, /\.create-flyout-session-mark \{\s*forced-color-adjust: none;\s*\}/);
  assert.match(forced, /\.create-flyout-session\[data-state="running"\] \.create-flyout-session-mark \{\s*border-color: transparent;\s*border-top-color: Highlight;\s*\}/);
  assert.match(forced, /\.create-flyout-session\[data-state="ready"\] \.create-flyout-session-mark \{\s*color: Highlight;\s*\}/);

  // a project's brand colours mark the current row with the same secondary accent as the entry
  const bar = css.indexOf('box-shadow: inset 3px 0 0 var(--c-accent-2-border);');
  assert.ok(bar > 0, 'the brand-accent selection bar rule');
  const open = css.lastIndexOf('{', bar);
  const marked = css.slice(css.lastIndexOf('}', open) + 1, open).replace(/\/\*[\s\S]*?\*\//g, '')
    .split(',').map(selector => selector.trim());
  assert.equal(marked.includes('html[data-brand-accents] .create-flyout-item.is-current'), true);
  assert.equal(marked.includes('html[data-brand-accents] .create-flyout-session.is-current'), true);
});

// ── Palette arithmetic ──────────────────────────────────────────────────────────────────────
// The flyout's text sits on three grounds: the card, the card under the hover tint, and the
// current entry's --left-nav-active-bg. Every text colour it uses must clear 4.5:1 on each of
// the grounds it can meet, in every palette — computed from the palette blocks themselves.

function tokens(block) {
  const out = {};
  for (const m of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function block(selectorPattern) {
  const m = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(m, `styles.css has no ${selectorPattern} block`);
  return m[1];
}

function rgb(hex) {
  assert.match(hex, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i, `expected a hex colour, got ${hex}`);
  const raw = hex.slice(1);
  return (raw.length === 3 ? [...raw].map(c => c + c).join('') : raw).match(/../g).map(pair => parseInt(pair, 16));
}

function luminance(colour) {
  const [r, g, b] = colour.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

const mix = (a, b, percentOfA) => a.map((channel, i) => channel * (percentOfA / 100) + b[i] * (1 - percentOfA / 100));

function over(rgba, base) {
  const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(rgba);
  assert.ok(m, `expected an rgba() colour, got ${rgba}`);
  const alpha = Number(m[4]);
  return [Number(m[1]), Number(m[2]), Number(m[3])].map((channel, i) => channel * alpha + base[i] * (1 - alpha));
}

const mixPercent = (name, source) => {
  const m = new RegExp(`${name}:\\s*color-mix\\(in srgb, var\\(--c-primary\\) (\\d+)%`).exec(source);
  assert.ok(m, `${name} is not a --c-primary mix`);
  return Number(m[1]);
};

// :root, .theme-dark, the dark palette ids and every palette block, each with its own tokens.
function paletteSet() {
  const root = tokens(block(':root'));
  const dark = tokens(block('\\.theme-dark'));
  const darkIds = new Set([.../_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(boardSrc)[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
  const palettes = [{ id: ':root', values: root }];
  for (const m of css.matchAll(/^\s*\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/gm)) palettes.push({ id: m[1], values: tokens(m[2]) });
  assert.equal(palettes.length >= 21, true, 'every palette is checked');
  return { root, dark, darkIds, palettes };
}

test('flyout and heading text clear AA on every ground they sit on, in every palette', () => {
  const { palettes } = paletteSet();
  const activeBgPercent = mixPercent('--left-nav-active-bg', block(':root'));

  for (const { id, values } of palettes) {
    const card = rgb(values['--c-bg-card']);
    const page = rgb(values['--c-bg']);
    const primary = rgb(values['--c-primary']);
    const text = rgb(values['--c-text']);
    const secondary = rgb(values['--c-text-secondary']);
    const grounds = {
      card,
      'hover tint': over(values['--c-primary-light'], card),
      'current entry': mix(primary, card, activeBgPercent),
    };
    const need = (name, fg, bg, ground) => {
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= 4.5, `${id}: ${name} on ${ground} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
    };
    for (const [ground, bg] of Object.entries(grounds)) need('the hint (--c-text-secondary)', secondary, bg, ground);
    need('the label (--c-text)', text, grounds.card, 'card');
    need('the label (--c-text)', text, grounds['hover tint'], 'hover tint');
    // the Create modal's heading row sits on the page colour
    need('the modal heading (--c-text)', text, page, 'the modal');
    need('the modal hint (--c-text-secondary)', secondary, page, 'the modal');
  }
});

// (TPT9435) The Create item's marks are graphics, not text: each must clear 3:1 against every
// ground next to it. The arc meets the card, the hover tint and — with the Create modal open —
// the active row's --left-nav-active-bg; the tick only ever shows with the modal closed, on the
// card or the hover tint.
test('the Create item\'s arc and tick clear 3:1 on every ground they sit on, in every palette', () => {
  const { root, dark, darkIds, palettes } = paletteSet();
  const activeBgPercent = mixPercent('--left-nav-active-bg', block(':root'));
  const arcPercent = { light: mixPercent('--c-primary-border', block(':root')), dark: mixPercent('--c-primary-border', block('\\.theme-dark')) };
  for (const { id, values } of palettes) {
    const isDark = darkIds.has(id);
    const card = rgb(values['--c-bg-card']);
    const primary = rgb(values['--c-primary']);
    const arc = mix(primary, rgb(values['--c-text']), isDark ? arcPercent.dark : arcPercent.light);
    const tick = rgb((isDark ? dark : root)['--c-success']);
    const grounds = {
      card,
      'hover tint': over(values['--c-primary-light'], card),
      'the active row': mix(primary, card, activeBgPercent),
    };
    const need = (name, fg, ground) => {
      const ratio = contrast(fg, grounds[ground]);
      assert.ok(ratio >= 3, `${id}: ${name} on ${ground} is ${ratio.toFixed(2)}:1; expected at least 3:1`);
    };
    for (const ground of Object.keys(grounds)) need('the arc (--c-primary-border)', arc, ground);
    need('the tick (--c-success)', tick, 'card');
    need('the tick (--c-success)', tick, 'hover tint');
  }
  // the colours the arithmetic is done for: the tick is --c-success on the card or the hover tint
  assert.match(rule('.left-nav-btn--primary.ready:not(.loading):not(.running) .left-nav-ready-tick'), /color: var\(--c-success\);/);
  assert.match(block(':root'), /--left-nav-btn-state-bg: var\(--c-primary-light\);/);
});

// (TPT9700) The + a ready tick sits over is grayed out, not taken away: it stays readable behind the
// green mark. At the opacity styles.css gives it, the + — --c-text-muted at rest, --c-text hovered —
// blended toward the ground it sits on keeps at least 2:1 against the card and the hover tint, in
// every palette. (Not 3:1, as the tick and the arc must: the + names no state — the label and the
// item's accessible name do — and at full strength it is only 3.6:1 to 5.4:1 in the palettes.)
test('the Create item\'s dimmed + stays visible behind the tick: at least 2:1 on the card and the hover tint, in every palette', () => {
  const dim = Number(/opacity: ([\d.]+);/.exec(rule('.left-nav-btn--primary.ready:not(.loading):not(.running) .left-nav-icon > svg'))?.[1]);
  assert.equal(dim > 0 && dim < 1, true, `the + is dimmed: opacity ${dim}`);
  // the colours the arithmetic is done for: the + is the item's text colour, muted at rest and full on hover or focus
  assert.match(rule('.left-nav-btn'), /color: var\(--c-text-muted\);/);
  assert.match(/\.left-nav-btn:hover,\s*\.left-nav-btn:focus \{([^}]*)\}/.exec(css)?.[1] ?? '', /color: var\(--c-text\);/);
  assert.match(block(':root'), /--left-nav-btn-state-bg: var\(--c-primary-light\);/);
  const { palettes } = paletteSet();
  let checked = 0;
  for (const { id, values } of palettes) {
    const card = rgb(values['--c-bg-card']);
    const grounds = { card, 'hover tint': over(values['--c-primary-light'], card) };
    const pluses = { 'at rest (--c-text-muted)': rgb(values['--c-text-muted']), 'hovered (--c-text)': rgb(values['--c-text']) };
    for (const [ground, bg] of Object.entries(grounds)) {
      for (const [state, ink] of Object.entries(pluses)) {
        const ratio = contrast(mix(ink, bg, dim * 100), bg);
        assert.ok(ratio >= 2, `${id}: the dimmed + ${state} on ${ground} is ${ratio.toFixed(2)}:1; expected at least 2:1`);
        checked++;
      }
    }
  }
  assert.equal(checked, palettes.length * 4, 'every palette, ground and state was checked');
});

// (TPT9667) The burger menu's marks are graphics too: the spinner arc (--c-primary-border) and the
// tick (--c-success) must clear 3:1 on the menu's own ground (--c-nav-bg) and on a row's hover
// tint (--c-primary-lighter over it), in every palette.
test('the burger menu\'s Create marks clear 3:1 on the menu and on a hovered row, in every palette', () => {
  assert.match(rule('.mobile-menu'), /background: var\(--c-nav-bg\);/);
  assert.match(rule('.mobile-menu-item:hover'), /background: var\(--c-primary-lighter\);/);
  assert.match(rule('.mobile-menu-mark--running .session-spinner'), /border-top-color: var\(--c-primary-border\);/);
  assert.match(rule('.mobile-menu-mark--ready'), /color: var\(--c-success\);/);
  const { root, dark, darkIds, palettes } = paletteSet();
  const arcPercent = { light: mixPercent('--c-primary-border', block(':root')), dark: mixPercent('--c-primary-border', block('\\.theme-dark')) };
  let checked = 0;
  for (const { id, values } of palettes) {
    const isDark = darkIds.has(id);
    const menu = rgb(values['--c-nav-bg']);
    const primary = rgb(values['--c-primary']);
    const marks = {
      'the spinner (--c-primary-border)': mix(primary, rgb(values['--c-text']), isDark ? arcPercent.dark : arcPercent.light),
      'the tick (--c-success)': rgb((isDark ? dark : root)['--c-success']),
    };
    const grounds = { 'the menu': menu, 'a hovered row': over(values['--c-primary-lighter'], menu) };
    for (const [name, colour] of Object.entries(marks)) {
      for (const [ground, bg] of Object.entries(grounds)) {
        const ratio = contrast(colour, bg);
        assert.ok(ratio >= 3, `${id}: ${name} on ${ground} is ${ratio.toFixed(2)}:1; expected at least 3:1`);
        checked++;
      }
    }
  }
  assert.equal(checked, palettes.length * 4, 'every palette, both marks, both grounds');
});

// (TPT9600) A row's title is text (4.5:1) and its mark a graphic (3:1). Each is checked in the
// colour its own rule names, on every ground a row shows: the card, the hover and keyboard tint,
// and the tint of the session the Create modal is showing.
test('a session row\'s title and mark clear AA on every ground the row shows, in every palette', () => {
  const colourToken = selector => /(?:^|[;\s])color: var\((--[\w-]+)\);/.exec(rule(selector))?.[1];
  assert.deepEqual({
    title: colourToken('.create-flyout-session'),
    currentTitle: colourToken('.create-flyout-session.is-current .create-flyout-session-title'),
    blank: colourToken('.create-flyout-session-mark'),
    spinner: colourToken('.create-flyout-session[data-state="running"] .create-flyout-session-mark'),
    tick: colourToken('.create-flyout-session[data-state="ready"] .create-flyout-session-mark'),
  }, {
    title: '--c-text', currentTitle: '--left-nav-active-fg', blank: undefined,
    spinner: '--c-primary-text', tick: '--c-success',
  }, 'the colours the arithmetic below is done for: a row with no state draws nothing, so it has none');

  const { root, dark, darkIds, palettes } = paletteSet();
  const percent = name => ({ light: mixPercent(name, block(':root')), dark: mixPercent(name, block('\\.theme-dark')) });
  const activeBgPercent = mixPercent('--left-nav-active-bg', block(':root'));
  const activeFgPercent = percent('--left-nav-active-fg');
  const accentPercent = percent('--c-primary-text');
  let checked = 0;
  for (const { id, values } of palettes) {
    const isDark = darkIds.has(id);
    const theme = isDark ? 'dark' : 'light';
    const card = rgb(values['--c-bg-card']);
    const primary = rgb(values['--c-primary']);
    const text = rgb(values['--c-text']);
    const grounds = {
      card,
      'hover tint': over(values['--c-primary-light'], card),
      'current row': mix(primary, card, activeBgPercent),
    };
    const need = (name, fg, ground, least) => {
      const ratio = contrast(fg, grounds[ground]);
      assert.ok(ratio >= least, `${id}: ${name} on ${ground} is ${ratio.toFixed(2)}:1; expected at least ${least}:1`);
      checked++;
    };
    need('the title (--c-text)', text, 'card', 4.5);
    need('the title (--c-text)', text, 'hover tint', 4.5);
    need('the current row\'s title (--left-nav-active-fg)', mix(primary, text, activeFgPercent[theme]), 'current row', 4.5);
    const marks = {
      'the spinner (--c-primary-text)': mix(primary, text, accentPercent[theme]),
      'the ready tick (--c-success)': rgb((isDark ? dark : root)['--c-success']),
    };
    for (const [name, colour] of Object.entries(marks)) {
      for (const ground of Object.keys(grounds)) need(name, colour, ground, 3);
    }
  }
  assert.equal(checked, palettes.length * 9);
});

// (TPT9665) A session's tick on its tab header in the Create modal is the tick of its row here, in
// the same token, on the modal's own ground. Any tab can carry it, the selected one included
// (chat-ui.js tabMark(); chat-tab-navigation.test.js), so it meets the panel's --c-bg, the hover
// tint of a tab under the pointer and the tint of the selected tab. A graphic: 3:1.
test('a session tab\'s tick is its row\'s tick, and clears 3:1 on every tab ground of the Create modal in every palette', () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const tick = rule('.chat-tab-tick');
  assert.match(tick, /display: inline-flex;\s*flex-shrink: 0;\s*color: var\(--c-success\);/);
  assert.match(rule('.create-flyout-session[data-state="ready"] .create-flyout-session-mark'), /color: var\(--c-success\);/, 'the same token as the row\'s tick');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(tick), false, 'no hard-coded hex colour');
  // forced colours repaint the stroke in the text colour: the tick keeps one of its own
  assert.match(rules, /@media \(forced-colors: active\) \{\s*\.chat-tab-tick \{\s*forced-color-adjust: none;\s*color: Highlight;\s*\}\s*\}/);
  // the grounds the arithmetic below is done for
  assert.match(rule('.objective-modal-panel'), /background: var\(--c-bg\);/);
  assert.match(rule('.chat-tab'), /background: transparent;/);
  assert.match(rules, /\.chat-tab:hover \{ background: var\(--c-primary-lighter\);/);
  assert.match(rules, /\.chat-tab--active,\s*\.chat-tab--active:hover \{ background: var\(--c-primary-light\);/);

  const { root, dark, darkIds, palettes } = paletteSet();
  let checked = 0;
  for (const { id, values } of palettes) {
    const success = rgb((darkIds.has(id) ? dark : root)['--c-success']);
    const page = rgb(values['--c-bg']);
    const grounds = {
      'the modal': page,
      'a tab under the pointer': over(values['--c-primary-lighter'], page),
      'the selected tab': over(values['--c-primary-light'], page),
    };
    for (const [ground, bg] of Object.entries(grounds)) {
      const ratio = contrast(success, bg);
      assert.ok(ratio >= 3, `${id}: the ready tick (--c-success) on ${ground} is ${ratio.toFixed(2)}:1; expected at least 3:1`);
      checked++;
    }
  }
  assert.equal(checked, palettes.length * 3);
});
