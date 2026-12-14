// (TPT9534) The body-level surfaces that paint above every modal overlay stay usable while a
// dialog is open (the Task Edit workspace with its Agent Terminal and Chat panes, a chat window,
// Settings, a confirm): the voice recording card's Stop button (audio-recorder.js
// showRecordingToast()), the action banners' buttons — Re-authenticate, project setup, task-open
// Retry (utils.js showActionBanner(), class .tt-action-banner) — and the API status banner's ×
// (utils.js showApiStatusBanner()). An inert surface there looked clickable while each click fell
// through to the dialog underneath. Real modules in happy-dom: dialog-focus.js must leave them live
// (never inert, isBehindDialog() false) while the board behind the dialog stays inert; a press on
// their buttons keeps the dialog's keyboard focus, the click runs the action and the dialog stays
// open; Tab keeps cycling inside the dialog and Escape closes only the dialog. Re-authenticate may
// open a dialog of its own (the setup / re-auth wizard owns a layer): it opens above the
// workspace, the banner stays live over it, and closing it hands the focus back to the workspace.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost:4455/', width: 1280, height: 900 });
for (const key of ['window', 'document', 'MutationObserver', 'getComputedStyle', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (cb) => { cb(); return 0; };
globalThis.cancelAnimationFrame = () => {};

const dialogFocus = await import('./dialog-focus.js');
const utils = await import('./utils.js');
const recorder = await import('./audio-recorder.js');
const { setLocale } = await import('./i18n.js');
setLocale('en');

const $ = (sel) => document.querySelector(sel);

function inertWithin(el) {
  for (let node = el; node; node = node.parentElement) if (node.inert) return true;
  return false;
}

// dialog-focus.js re-evaluates the background from a MutationObserver. A sentinel appended after
// the surfaces under test turns inert once the observer has run over every addition.
async function settle() {
  const sentinel = document.createElement('div');
  document.body.appendChild(sentinel);
  for (let i = 0; i < 500 && !sentinel.inert; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentinel.inert, true, 'the dialog layer re-evaluated the background');
  sentinel.remove();
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function press(el, button = 0) {
  const event = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

function key(target, name, shiftKey = false) {
  const event = new win.KeyboardEvent('keydown', { key: name, shiftKey, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

// The Task Edit workspace stand-in: the board behind it, the dialog with the field it focuses, and
// template.html's Escape closer.
function openDialog() {
  document.body.insertAdjacentHTML('beforeend',
    '<div id="app"><button id="board-btn">Board</button></div>'
    + '<div id="task-edit-modal"><input id="title"><button id="close-btn">Close</button></div>');
  const modal = $('#task-edit-modal');
  const handle = dialogFocus.activateDialogFocus({ root: modal, initialFocus: '#title' });
  const onEscape = (event) => { if (event.key === 'Escape' && handle.isTop()) handle.close(); };
  document.addEventListener('keydown', onEscape);
  return {
    handle,
    modal,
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

// Every surface under test, the first one shown before the dialog opened (the layer's own
// re-evaluation keeps it live) and the rest while it is open (the MutationObserver path).
function showSurfaces(calls, { before } = {}) {
  const entry = { stop: () => calls.push('stop') };
  const show = {
    reauth: () => utils.showReauthBanner({ onReauth: async () => { calls.push('reauth'); } }),
    setup: () => utils.showSetupRequiredBanner({ onSetup: () => { calls.push('setup'); } }),
    retry: () => utils.showActionBanner({ id: 'task-open-error-banner', label: 'Could not open TPT7', actionLabel: 'Retry',
      busyLabel: 'Retrying…', onAction: () => { calls.push('retry'); } }),
    api: () => utils.showApiStatusBanner('disconnected', 'fetch failed'),
    voice: () => recorder.showRecordingToast(entry),
  };
  if (before) show[before]();
  for (const [name, fn] of Object.entries(show)) if (name !== before) fn();
  return entry;
}

function removeSurfaces(entry) {
  recorder.hideRecordingToast(entry);
  for (const id of ['reauth-banner', 'setup-required-banner', 'task-open-error-banner', 'api-status-banner', 'voice-rec-toast']) {
    document.getElementById(id)?.remove();
  }
}

const BUTTONS = {
  voice: '#voice-rec-toast .voice-rec-stop',
  reauth: '#reauth-banner button',
  setup: '#setup-required-banner button',
  retry: '#task-open-error-banner button',
  api: '#api-status-banner button',
};

test('the voice Stop button, the action banners and the API status × take clicks over an open dialog, keeping its focus', async () => {
  const calls = [];
  // The 401 banner is up before the workspace opens; the rest appear while it is open.
  utils.showReauthBanner({ onReauth: async () => { calls.push('reauth'); } });
  const dialog = openDialog();
  const entry = showSurfaces(calls, { before: 'reauth' });
  try {
    await settle();
    assert.equal(document.activeElement === dialog.title, true, 'the dialog holds the focus');
    assert.equal($('#app').inert, true, 'the board behind the dialog stays inert');
    assert.equal(dialogFocus.isBehindDialog($('#board-btn')), true);
    for (const id of ['reauth-banner', 'setup-required-banner', 'task-open-error-banner']) {
      assert.equal(document.getElementById(id).classList.contains('tt-action-banner'), true, `#${id} carries the shared class`);
    }
    for (const [name, sel] of Object.entries(BUTTONS)) {
      const button = $(sel);
      assert.ok(button, `${name}: the button is shown`);
      assert.equal(inertWithin(button), false, `${name}: the surface stays live over the dialog`);
      assert.equal(dialogFocus.isBehindDialog(button), false, `${name}: not behind the dialog`);
    }

    assert.equal(press($(BUTTONS.voice)), true, 'a press on Stop never takes the focus');
    $(BUTTONS.voice).click();
    assert.deepEqual(calls, ['stop'], 'Stop ends the recording');

    for (const name of ['reauth', 'setup', 'retry']) {
      const button = $(BUTTONS[name]);
      assert.equal(press(button), true, `${name}: a press on the button never takes the focus`);
      button.click();
      await flush();
      assert.equal(calls.at(-1), name, `${name}: the click runs the action`);
      assert.equal(button.disabled, false, `${name}: the button is ready again once its action settled`);
    }

    const close = $(BUTTONS.api);
    assert.equal(press(close), true, 'a press on the API status × never takes the focus');
    close.click();
    assert.equal($('#api-status-banner').style.opacity, '0', 'the × fades the banner out');
    for (let i = 0; i < 100 && $('#api-status-banner'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal($('#api-status-banner'), null, 'and removes it');

    assert.deepEqual(calls, ['stop', 'reauth', 'setup', 'retry']);
    assert.equal(document.activeElement === dialog.title, true, 'the dialog field kept the focus throughout');
    assert.equal(dialogFocus.hasOpenDialog(), true, 'the dialog stayed open');
  } finally {
    removeSurfaces(entry);
    dialog.dispose();
  }
});

test('focus may rest on the surfaces, Tab cycles only the dialog, Escape closes only the dialog', async () => {
  const calls = [];
  const dialog = openDialog();
  const entry = showSurfaces(calls);
  try {
    await settle();
    for (const [name, sel] of Object.entries(BUTTONS)) {
      const button = $(sel);
      button.focus();
      assert.equal(document.activeElement === button, true, `${name}: the dialog does not pull focus back off the surface`);
      const fromSurface = key(button, 'Tab');
      assert.equal(fromSurface.defaultPrevented, true, `${name}: Tab is the dialog's`);
      assert.equal(document.activeElement === dialog.title, true, `${name}: Tab from the surface returns into the dialog`);
    }

    dialog.closeBtn.focus();
    key(dialog.closeBtn, 'Tab');
    assert.equal(document.activeElement === dialog.title, true, 'Tab wraps inside the dialog, never into a surface');
    key(dialog.title, 'Tab', true);
    assert.equal(document.activeElement === dialog.closeBtn, true, 'Shift+Tab wraps inside the dialog');

    key(dialog.closeBtn, 'Escape');
    assert.equal(dialogFocus.hasOpenDialog(), false, 'Escape closed the dialog');
    assert.deepEqual(calls, [], 'and ran no surface action');
    for (const [name, sel] of Object.entries(BUTTONS)) {
      assert.ok($(sel), `${name}: the surface is still shown`);
      assert.equal(inertWithin($(sel)), false, `${name}: and live`);
    }
    assert.equal($('#app').inert, false, 'the board is live again');
  } finally {
    removeSurfaces(entry);
    dialog.dispose();
  }
});

test('Re-authenticate over the workspace: its own dialog opens on top, the banner stays live, closing it returns to the workspace', async () => {
  const dialog = openDialog();
  let wizard = null;
  // The setup / re-auth wizard as setup-modal.js runs it: a dialog-focus.js layer on one overlay
  // root, and a capture-phase Escape that closes only the wizard (root removed, then the layer).
  utils.showReauthBanner({
    onReauth: () => {
      document.body.insertAdjacentHTML('beforeend',
        '<div class="setup-modal" role="dialog" aria-modal="true"><button class="setup-modal-close">×</button><input id="setup-field"></div>');
      const root = $('.setup-modal');
      const handle = dialogFocus.activateDialogFocus({ root, initialFocus: '#setup-field' });
      const onKey = (event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        wizard.close();
      };
      document.addEventListener('keydown', onKey, { capture: true });
      wizard = {
        root,
        handle,
        close() {
          document.removeEventListener('keydown', onKey, { capture: true });
          root.remove();
          handle.close();
        },
      };
    },
  });
  try {
    await settle();
    const button = $(BUTTONS.reauth);
    assert.equal(press(button), true);
    button.click();
    await flush();
    assert.ok(wizard, 'Re-authenticate opened the wizard');
    assert.equal(wizard.handle.isTop(), true, 'the wizard is the top layer, above the workspace');
    assert.equal(dialog.handle.isTop(), false);
    assert.equal(document.activeElement === $('#setup-field'), true, 'the wizard took the focus');
    assert.equal(dialogFocus.isBehindDialog(dialog.title), true, 'the workspace waits behind the wizard');
    assert.equal(inertWithin(dialog.modal), true);
    await settle();
    assert.equal(inertWithin($(BUTTONS.reauth)), false, 'the banner stays live over the wizard');
    assert.equal(dialogFocus.isBehindDialog($(BUTTONS.reauth)), false);

    key($('#setup-field'), 'Escape');
    assert.equal($('.setup-modal'), null, 'Escape closed the wizard');
    assert.equal(dialogFocus.hasOpenDialog(), true, 'and left the workspace open');
    assert.equal(dialog.handle.isTop(), true, 'the workspace is the top layer again');
    assert.equal(inertWithin(dialog.modal), false);
    assert.equal(document.activeElement === dialog.title, true,
      'closing the wizard hands the focus back to the workspace field the press never left');
    assert.equal(inertWithin($(BUTTONS.reauth)), false, 'the banner is still live');
  } finally {
    if (wizard?.root.isConnected) wizard.close();
    document.getElementById('reauth-banner')?.remove();
    dialog.dispose();
  }
});

test('a press keeps the focus only for the banners\' buttons, and only for the main button', async () => {
  utils.showReauthBanner({ onReauth: () => {} });
  utils.showApiStatusBanner('reconnecting');
  // A later state rebuilds the banner's content: the new × keeps the focus too.
  utils.showApiStatusBanner('disconnected', 'bad gateway');
  try {
    const reauth = $('#reauth-banner');
    assert.equal(press(reauth.querySelector('span')), false, 'the label keeps the default');
    assert.equal(press(reauth.querySelector('button'), 2), false, 'a secondary press keeps the default');
    assert.equal(press(reauth.querySelector('button')), true);
    const api = $('#api-status-banner');
    assert.equal(api.querySelectorAll('button').length, 1, 'one × after the rebuild');
    assert.equal(press(api), false, 'the banner itself keeps the default');
    assert.equal(press(api.querySelector('button')), true);
  } finally {
    utils.hideReauthBanner();
    $('#api-status-banner')?.remove();
  }
});

after(() => win.happyDOM.abort());
