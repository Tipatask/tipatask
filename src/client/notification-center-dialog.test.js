// (TPT9533) The bottom-right notification panel stays usable while a dialog is open (the Task
// Edit workspace with its Agent Terminal and Chat panes, a chat window, any dialog-focus.js
// layer). The panel paints above every modal overlay, so an inert panel looked clickable while
// each click fell through to the dialog underneath. Real modules in happy-dom: dialog-focus.js
// must leave #tt-notif-stack and the full list (#tt-desktop-notif-panel) live, a press on the
// panel keeps the dialog's keyboard focus, Tab keeps cycling inside the dialog and Escape closes
// only the dialog.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost:4455/' });
const actions = [];
const listActions = [];
let listListener = null;
win.electronAPI = {
  notificationSurfaceAction: (action, id) => actions.push([action, id]),
  desktopNotificationListAction: (action, id) => listActions.push([action, id]),
  onDesktopNotificationList: (cb) => { listListener = cb; return () => {}; },
};
for (const key of ['window', 'document', 'MutationObserver', 'getComputedStyle']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (cb) => cb();

const dialogFocus = await import('./dialog-focus.js');
const center = await import('./notification-center.js');
await import('./desktop-notification-panel.js'); // installs its list listener on import
const { setLocale } = await import('./i18n.js');
setLocale('en');

const $ = (sel) => document.querySelector(sel);

function inertWithin(el) {
  for (let node = el; node; node = node.parentElement) if (node.inert) return true;
  return false;
}

// dialog-focus.js re-evaluates the background from a MutationObserver. A sentinel appended after
// the surface under test turns inert once the observer has run over both additions.
async function settle() {
  const sentinel = document.createElement('div');
  document.body.appendChild(sentinel);
  for (let i = 0; i < 500 && !sentinel.inert; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentinel.inert, true, 'the dialog layer re-evaluated the background');
  sentinel.remove();
}

function press(el, button = 0) {
  const event = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

// The Task Edit workspace stand-in: the board behind it, the dialog with a field it focuses, and
// template.html's Escape closer.
function openDialog() {
  document.body.insertAdjacentHTML('beforeend',
    '<div id="app"><button id="board-btn">Board</button></div>'
    + '<div id="task-edit-modal"><input id="title"><button id="close-btn">Close</button></div>');
  const modal = $('#task-edit-modal');
  const handle = dialogFocus.activateDialogFocus({ root: modal, initialFocus: '#title' });
  const onEscape = (event) => { if (event.key === 'Escape') handle.close(); };
  document.addEventListener('keydown', onEscape);
  return {
    handle,
    title: $('#title'),
    closeBtn: $('#close-btn'),
    dispose() {
      handle.close();
      document.removeEventListener('keydown', onEscape);
      $('#app')?.remove();
      modal.remove();
    },
  };
}

function key(target, name, shiftKey = false) {
  const event = new win.KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

test('the in-app panel takes Clear all, × and card clicks over an open dialog, keeping its focus', async () => {
  const dialog = openDialog();
  try {
    const clicked = [];
    const dismissed = [];
    for (const tag of ['TPT7', 'TPT8', 'TPT9']) {
      center.pushNotification({ tag, title: `${tag}: Agent needs input`, category: 'attention',
        onClick: () => clicked.push(tag), onDismiss: () => dismissed.push(tag) });
    }
    await settle();
    const stack = $('#tt-notif-stack');
    assert.equal(document.activeElement === dialog.title, true, 'the dialog holds the focus');
    assert.equal(inertWithin(stack), false, 'the panel stays live over the dialog');
    assert.equal($('#app').inert, true, 'the board behind the dialog stays inert');
    assert.equal(dialogFocus.isBehindDialog(stack.querySelector('.tt-notif-card')), false);
    assert.equal(dialogFocus.isBehindDialog($('#board-btn')), true);

    const close = stack.querySelector('[data-tag="TPT8"] .tt-notif-card-close');
    assert.equal(press(close), true, 'a press on × never takes the focus');
    close.click();
    assert.deepEqual(dismissed, ['TPT8']);
    assert.deepEqual(clicked, []);

    const card = stack.querySelector('[data-tag="TPT9"]');
    assert.equal(press(card.querySelector('.tt-notif-title')), true, 'a press on a card never takes the focus');
    card.click();
    assert.deepEqual(clicked, ['TPT9']);

    center.pushNotification({ tag: 'TPT10', title: 'TPT10: Done', category: 'completed' });
    const clearAll = stack.querySelector('.tt-notif-page-clear');
    assert.equal(clearAll.hidden, false);
    assert.equal(press(clearAll), true, 'a press on Clear all never takes the focus');
    clearAll.click();
    assert.equal(center.getNotificationEntries().length, 0);
    assert.equal($('#tt-notif-stack'), null);
    assert.equal(document.activeElement === dialog.title, true, 'the dialog field kept the focus throughout');
  } finally {
    center.clearAllNotifications();
    dialog.dispose();
  }
});

test('focus may rest on the panel, Tab cycles only the dialog, Escape closes only the dialog', async () => {
  const dialog = openDialog();
  try {
    for (const tag of ['TPT11', 'TPT12']) center.pushNotification({ tag, title: `${tag}: Agent needs input`, category: 'attention' });
    await settle();
    const card = $('#tt-notif-stack [data-tag="TPT12"]');
    card.focus();
    assert.equal(document.activeElement === card, true, 'the dialog does not pull focus back off the panel');

    const fromPanel = key(card, 'Tab');
    assert.equal(fromPanel.defaultPrevented, true);
    assert.equal(document.activeElement === dialog.title, true, 'Tab from the panel returns into the dialog');

    dialog.closeBtn.focus();
    key(dialog.closeBtn, 'Tab');
    assert.equal(document.activeElement === dialog.title, true, 'Tab wraps inside the dialog, never into the panel');
    key(dialog.title, 'Tab', true);
    assert.equal(document.activeElement === dialog.closeBtn, true, 'Shift+Tab wraps inside the dialog');

    key(dialog.closeBtn, 'Escape');
    assert.equal(dialogFocus.hasOpenDialog(), false, 'Escape closed the dialog');
    assert.deepEqual(center.getNotificationEntries().map((entry) => entry.tag), ['TPT12', 'TPT11'], 'and left every notification');
    assert.equal(inertWithin($('#tt-notif-stack')), false);
    assert.equal($('#app').inert, false);
  } finally {
    center.clearAllNotifications();
    dialog.dispose();
  }
});

test('Show More of the shared panel and the full list it opens work over an open dialog', async () => {
  const dialog = openDialog();
  actions.length = 0;
  listActions.length = 0;
  try {
    const entries = Array.from({ length: 7 }, (_, i) => ({ id: String(7 - i), tag: `TPT${20 + i}`, title: `TPT${20 + i}: Needs input`, category: 'attention' }));
    center.applyNotificationSurface({ shared: true, active: true, entries });
    await settle();
    const stack = $('#tt-notif-stack');
    assert.equal(inertWithin(stack), false);
    const more = stack.querySelector('.tt-notif-page-more');
    assert.equal(more.hidden, false);
    assert.equal(press(more), true);
    more.click();
    stack.querySelector('[data-id="6"] .tt-notif-card-close').click();
    stack.querySelector('[data-id="5"]').click();
    stack.querySelector('.tt-notif-page-clear').click();
    assert.deepEqual(actions, [['show-more', null], ['close', '6'], ['click', '5'], ['clear-all', null]]);

    assert.equal(typeof listListener, 'function');
    listListener('open', entries.map((entry) => ({ ...entry, id: entry.tag })));
    await settle();
    const list = $('#tt-desktop-notif-panel');
    assert.equal(inertWithin(list), false, 'the full list stays live over the dialog');
    assert.equal(dialogFocus.isBehindDialog(list), false);
    const clear = list.querySelector('.tt-dnp-clear');
    assert.equal(press(clear), true, 'a press in the full list never takes the focus');
    clear.click();
    list.querySelector('[data-tag="TPT21"]').click();
    list.querySelector('.tt-dnp-close').click();
    assert.deepEqual(listActions, [['clear-all', undefined], ['click', 'TPT21'], ['panel-closed', undefined]]);
    assert.equal($('#tt-desktop-notif-panel'), null);
    assert.equal(document.activeElement === dialog.title, true, 'the dialog field kept the focus');
  } finally {
    center.applyNotificationSurface({ shared: false });
    center.clearAllNotifications();
    $('#tt-desktop-notif-panel')?.remove();
    dialog.dispose();
  }
});

test('a press keeps focus only for the panel\'s buttons and cards, and only for the main button', () => {
  center.pushNotification({ tag: 'TPT30', title: 'TPT30: Done', category: 'completed' });
  try {
    const stack = $('#tt-notif-stack');
    assert.equal(press(stack), false, 'the panel itself (its scrollbar) keeps the default');
    assert.equal(press(stack.querySelector('.tt-notif-card'), 2), false, 'a secondary press keeps the default');
    assert.equal(press(stack.querySelector('.tt-notif-card')), true);
  } finally {
    center.clearAllNotifications();
  }
});

after(() => win.happyDOM.abort());
