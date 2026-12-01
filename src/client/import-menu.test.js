// (TPT9484) The objective composer's Import… menu (import-menu.js): From Jira, From Trello and From
// Gmail as a real menu the keyboard opens and walks, the way the File menu beside it works
// (embed-menu.js). The module runs under happy-dom with recording stand-ins for the wizards; the
// last tests run template.html's wireObjectivePaneExtras() from source in a vm over the same
// document, so a keypress reaches the composer's real wiring, and check the seams it relies on.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, after, beforeEach } from 'node:test';
import vm from 'node:vm';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement', 'Node',
  'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });

// The Trello entry's requests, answered by pathname; nothing reaches the network.
let routes = {};
const realFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  writable: true,
  value: async (url) => {
    const route = routes[new URL(String(url), 'http://localhost:4455/').pathname];
    if (!route) throw new Error(`no stub for ${url}`);
    return route();
  },
});
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const { importMenuHtml, attachImportMenu } = await import('./import-menu.js');
const { embedMenuHtml, attachEmbedMenu, closeOpenEmbedMenu } = await import('./embed-menu.js');
const { setLocale } = await import('./i18n.js');

after(async () => {
  closeOpenEmbedMenu();
  if (realFetch) Object.defineProperty(globalThis, 'fetch', realFetch);
  await window.happyDOM.abort();
});

beforeEach(() => {
  closeOpenEmbedMenu();
  setLocale('en');
  routes = {};
  document.body.innerHTML = '';
});

// A keydown the way the browser sends it: to the focused element, bubbling, cancelable.
function key(el, name) {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event;
}
// The click a button gets from Enter or Space (detail 0), and a pointer's (detail 1).
const keyClick = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
const pointerClick = el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
// Lets the Trello entry's awaited requests settle; no wall-clock wait.
async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
}
// Node identity as a boolean: a failing assert.equal() on happy-dom nodes never finishes printing.
const focused = el => document.activeElement === el;

// task-board.js's side of the menu: the two wizards record what they were opened with, and
// whether the focus was already back on the button.
function fakeBoard() {
  const opened = [];
  let trigger = null;
  return {
    opened,
    watch(button) { trigger = button; },
    openTrelloWizard: onLoad => opened.push({ wizard: 'trello', onLoad, focusOnButton: focused(trigger) }),
    openGmailWizard: onLoad => opened.push({ wizard: 'gmail', onLoad, focusOnButton: focused(trigger) }),
    integrationNotConfigured: data => (data && data.error === 'trello_not_configured'
      ? { service: 'trello', missing: data.missing, docs: '' } : null),
  };
}

// The composer's action row: the File control, then the Import… button.
function mount({ board = fakeBoard() } = {}) {
  document.body.innerHTML = `<div class="chat-input-area"><textarea id="chat-input"></textarea>
    <div class="chat-input-action-controls">${embedMenuHtml()}${importMenuHtml()}</div></div>
    <button id="elsewhere" type="button">Send</button>`;
  const wrap = document.querySelector('.import-menu-wrap');
  const trigger = wrap.querySelector('.import-menu-trigger');
  const toasts = [];
  const loadAndRender = async () => {};
  board.watch?.(trigger);
  attachImportMenu(wrap, { loadAndRender, taskBoard: board, toast: message => toasts.push(message) });
  return { wrap, trigger, board, toasts, loadAndRender };
}
const menu = () => document.querySelector('.import-menu-wrap [role="menu"]');
const items = () => [...document.querySelectorAll('.import-menu-wrap [role="menuitem"]')];
// Opens the menu from the keyboard: the button focused, then Enter.
function openFromKeyboard(trigger) {
  trigger.focus();
  keyClick(trigger);
  return items();
}

test('the Import… button announces a menu and starts closed', () => {
  const { trigger } = mount();
  assert.equal(trigger.getAttribute('type'), 'button');
  assert.equal(trigger.getAttribute('aria-haspopup'), 'true');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.textContent.trim(), 'Import...');
  assert.ok(trigger.id, 'the button has an id for the menu to be named by');
  assert.equal(menu(), null);
});

test('Enter or Space on the button opens a menu of three focusable items with the focus on the first', () => {
  const { trigger } = mount();
  const rows = openFromKeyboard(trigger);
  assert.ok(menu(), 'the menu is open');
  assert.equal(menu().getAttribute('aria-labelledby'), trigger.id);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(trigger.getAttribute('aria-controls'), menu().id);
  assert.deepEqual(rows.map(row => row.textContent), ['From Jira', 'From Trello', 'From Gmail']);
  for (const row of rows) {
    assert.equal(row.getAttribute('role'), 'menuitem');
    assert.equal(row.tabIndex, -1, `${row.textContent} takes the focus, outside the Tab order`);
    assert.ok(row.classList.contains('import-submenu-item'), 'the entries keep their look');
  }
  assert.equal(focused(rows[0]), true, 'the focus is on From Jira');
});

test('ArrowDown, ArrowUp, Home and End move between the entries and wrap at the ends', () => {
  const { trigger } = mount();
  const rows = openFromKeyboard(trigger);
  const at = () => rows.findIndex(focused);
  const moves = [['ArrowDown', 1], ['ArrowDown', 2], ['ArrowDown', 0], ['ArrowUp', 2], ['Home', 0], ['End', 2], ['ArrowUp', 1]];
  for (const [name, expected] of moves) {
    const event = key(document.activeElement, name);
    assert.equal(at(), expected, `${name} lands on entry ${expected}`);
    assert.equal(event.defaultPrevented, true, `${name} does not scroll the page`);
  }
  assert.equal(key(document.activeElement, 'x').defaultPrevented, false, 'other keys are left alone');
  assert.equal(at(), 1);
});

test('Enter on From Gmail opens the Gmail wizard, with the focus back on the button first', () => {
  const { trigger, board, loadAndRender } = mount();
  const rows = openFromKeyboard(trigger);
  key(document.activeElement, 'End');
  assert.equal(focused(rows[2]), true);
  const event = key(rows[2], 'Enter');
  assert.equal(event.defaultPrevented, true);
  assert.equal(board.opened.length, 1);
  assert.equal(board.opened[0].wizard, 'gmail');
  assert.equal(board.opened[0].onLoad === loadAndRender, true, 'the wizard gets the page render');
  assert.equal(board.opened[0].focusOnButton, true, 'the wizard opens with the focus on Import…');
  assert.equal(menu(), null, 'the menu closed');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.hasAttribute('aria-controls'), false);
  assert.equal(focused(trigger), true);
});

test('Space runs the focused entry the way a click does: From Jira says the integration is coming', () => {
  const { trigger, toasts, board } = mount();
  const rows = openFromKeyboard(trigger);
  const event = key(rows[0], ' ');
  assert.equal(event.defaultPrevented, true, 'Space does not scroll the page');
  assert.deepEqual(toasts, ['Jira integration coming soon']);
  assert.equal(board.opened.length, 0);
  assert.equal(menu(), null);
  assert.equal(focused(trigger), true);
});

test('From Trello checks the connection, then opens the wizard or the authorization page', async () => {
  const { trigger, board, toasts, loadAndRender } = mount();
  const opened = [];
  window.open = (url, target) => { opened.push([url, target]); return null; };
  const pickTrello = async () => {
    const rows = openFromKeyboard(trigger);
    key(rows[0], 'ArrowDown');
    key(rows[1], 'Enter');
    assert.equal(menu(), null, 'the menu closes before the connection check');
    await flush();
  };

  routes['/api/trello/status'] = () => reply({ connected: true });
  await pickTrello();
  assert.deepEqual(board.opened.map(o => [o.wizard, o.onLoad === loadAndRender, o.focusOnButton]), [['trello', true, true]]);

  routes['/api/trello/status'] = () => reply({ connected: false });
  routes['/api/trello/auth/initiate'] = () => reply({ url: 'https://trello.example/authorize' });
  await pickTrello();
  assert.deepEqual(opened, [['https://trello.example/authorize', '_blank']]);

  routes['/api/trello/status'] = () => reply({ error: 'trello_not_configured', missing: ['TRELLO_API_KEY'] }, 503);
  await pickTrello();
  routes['/api/trello/status'] = () => { throw new Error('offline'); };
  await pickTrello();
  assert.deepEqual(toasts, [
    "Trello import isn't configured on this server yet. TRELLO_API_KEY",
    'Failed to initiate Trello connection',
  ]);
  assert.equal(board.opened.length, 1);
});

test('Escape closes the menu, puts the focus back on the button and goes no further', () => {
  const { trigger } = mount();
  const seen = [];
  const onDocument = event => seen.push(event.key);
  document.addEventListener('keydown', onDocument, true);
  try {
    const rows = openFromKeyboard(trigger);
    key(rows[0], 'ArrowDown');
    const event = key(rows[1], 'Escape');
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(seen, ['ArrowDown'], 'the Create modal never sees the Escape that closed the menu');
    assert.equal(menu(), null);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(focused(trigger), true);

    // A menu the pointer opened, with the focus still on the button, closes the same way.
    pointerClick(trigger);
    assert.ok(menu());
    key(trigger, 'Escape');
    assert.equal(menu(), null);
    assert.equal(focused(trigger), true);
  } finally {
    document.removeEventListener('keydown', onDocument, true);
  }
});

test('Tab leaves the menu: it closes, and the key moves on from the button', () => {
  const { trigger } = mount();
  const rows = openFromKeyboard(trigger);
  const event = key(rows[0], 'Tab');
  assert.equal(event.defaultPrevented, false, 'the browser (or the Create modal) moves the focus on');
  assert.equal(menu(), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(focused(trigger), true);
});

test('the pointer works as before: a click toggles the menu, a click elsewhere closes it, a click on an entry runs it', () => {
  const { trigger, board } = mount();
  trigger.focus();
  pointerClick(trigger);
  assert.ok(menu(), 'a click opens the menu');
  assert.equal(items().some(focused), false, 'a pointer opening leaves the focus where it was');
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  pointerClick(trigger);
  assert.equal(menu(), null, 'a second click closes it');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  pointerClick(trigger);
  pointerClick(document.getElementById('elsewhere'));
  assert.equal(menu(), null, 'a click outside closes it');

  pointerClick(trigger);
  pointerClick(menu());
  assert.ok(menu(), 'a click on the menu between entries keeps it open');
  pointerClick(items()[2]);
  assert.deepEqual(board.opened.map(o => o.wizard), ['gmail']);
  assert.equal(menu(), null);
});

test('one composer menu is open at a time: the File menu and the Import… menu close each other', () => {
  const { trigger } = mount();
  const fileWrap = document.querySelector('.embed-menu-wrap');
  const fileTrigger = fileWrap.querySelector('.embed-menu-trigger');
  attachEmbedMenu(fileWrap, document.getElementById('chat-input'));
  const fileMenu = () => fileWrap.querySelector('.import-submenu');

  pointerClick(fileTrigger);
  assert.ok(fileMenu(), 'the File menu is open');
  pointerClick(trigger);
  assert.equal(fileMenu(), null, 'opening Import… closed the File menu');
  assert.equal(fileTrigger.getAttribute('aria-expanded'), 'false');
  assert.ok(menu());

  keyClick(fileTrigger);
  assert.equal(menu(), null, 'opening the File menu closed Import…');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.ok(fileMenu());
  closeOpenEmbedMenu();
  assert.equal(fileMenu(), null);
});

test('a render that replaces the composer takes the open menu and its key handling with it', () => {
  const { trigger, wrap } = mount();
  openFromKeyboard(trigger);
  wrap.remove();
  // ensureGlobalChatBindings() (chat-ui.js) runs this on every render.
  closeOpenEmbedMenu({ detachedOnly: true });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(key(document.body, 'Escape').defaultPrevented, false, 'Escape is the page\'s again');

  // Without that cleanup the first key after the swap drops the menu and is left alone too.
  const second = mount();
  openFromKeyboard(second.trigger);
  second.wrap.remove();
  assert.equal(key(document.body, 'Escape').defaultPrevented, false);
  assert.equal(second.trigger.getAttribute('aria-expanded'), 'false');
});

test('a menu that would run past the window\'s left edge lines up with the button\'s left edge instead', () => {
  const { trigger } = mount();
  // happy-dom lays nothing out: the menu's box is given here, the rest keep their own.
  const proto = window.HTMLElement.prototype;
  const own = Object.getOwnPropertyDescriptor(proto, 'getBoundingClientRect');
  let left = -57;
  proto.getBoundingClientRect = function getBoundingClientRect() {
    if (this.getAttribute('role') !== 'menu') return window.Element.prototype.getBoundingClientRect.call(this);
    return { left, right: left + 180, x: left, top: 400, bottom: 520, y: 400, width: 180, height: 120 };
  };
  try {
    pointerClick(trigger);
    assert.equal(menu().classList.contains('import-submenu--start'), true, 'a narrow composer starts the row with the button');
    pointerClick(trigger);
    left = 240;
    pointerClick(trigger);
    assert.equal(menu().classList.contains('import-submenu--start'), false, 'room on the left: the usual right-anchored place');
    pointerClick(trigger);
  } finally {
    if (own) Object.defineProperty(proto, 'getBoundingClientRect', own);
    else delete proto.getBoundingClientRect;
  }
  pointerClick(trigger);
  assert.equal(menu().classList.contains('import-submenu--start'), false, 'no layout, nothing to correct');
});

test('the entries follow the page language', () => {
  setLocale('uk');
  const { trigger, toasts } = mount();
  const rows = openFromKeyboard(trigger);
  assert.deepEqual(rows.map(row => row.textContent), ['З Jira', 'З Trello', 'З Gmail']);
  key(rows[0], 'Enter');
  assert.deepEqual(toasts, ['Інтеграція з Jira — незабаром']);
});

test('without the Gmail wizard the entry says it is coming, and a second attach wires the button once', () => {
  const board = { watch() {} };
  const { trigger, wrap, toasts } = mount({ board });
  attachImportMenu(wrap, { taskBoard: board, toast: message => toasts.push(`again: ${message}`) });
  pointerClick(trigger);
  assert.ok(menu(), 'one click opens it: the button has one handler');
  pointerClick(items()[2]);
  assert.deepEqual(toasts, ['Gmail import wizard coming soon']);
});

// ── The composer's own wiring (template.html) ──────────────────────────────────────────────

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const templateSrc = read('./template.html');

function templateFunction(name) {
  const match = templateSrc.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} exists in template.html`);
  return match[0];
}

test('the composer\'s Import… button: Enter opens the menu, and Enter on From Gmail opens the Gmail wizard', () => {
  document.body.innerHTML = `<div class="chat-container"><div class="chat-input-area"><textarea id="chat-input"></textarea>
    <div class="chat-input-action-controls">${importMenuHtml()}</div></div></div>`;
  const root = document.querySelector('.chat-container');
  const trigger = root.querySelector('.import-menu-trigger');
  const board = fakeBoard();
  board.watch(trigger);
  const loadAndRender = async () => {};
  const toasts = [];
  window.TipTask = { importMenu: { attachImportMenu }, taskBoard: board };
  try {
    // wireObjectivePaneExtras() over the page it runs in: every name it reads is defined here.
    const context = vm.createContext({
      window, document, setTimeout, clearTimeout, fetch: globalThis.fetch,
      taskBoard: board, loadAndRender, showToast: message => toasts.push(message), t: name => name,
      showRecipesModal: () => {}, openObjectiveConsole: () => {},
    });
    vm.runInContext(templateFunction('wireObjectivePaneExtras'), context);
    context.wireObjectivePaneExtras(root);

    trigger.focus();
    keyClick(trigger);
    const rows = [...root.querySelectorAll('.import-submenu [role="menuitem"]')];
    assert.deepEqual(rows.map(row => row.textContent), ['From Jira', 'From Trello', 'From Gmail'], 'three menu items');
    assert.equal(rows.every(row => row.tabIndex === -1), true, 'every entry takes the focus');
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.equal(focused(rows[0]), true, 'the focus is on the first entry');
    key(document.activeElement, 'ArrowDown');
    key(document.activeElement, 'ArrowDown');
    assert.equal(focused(rows[2]), true, 'the focus is on From Gmail');
    key(document.activeElement, 'Enter');
    assert.deepEqual(board.opened.map(o => [o.wizard, o.onLoad === loadAndRender, o.focusOnButton]), [['gmail', true, true]]);
    assert.equal(root.querySelector('.import-submenu'), null);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(toasts, []);
  } finally {
    delete window.TipTask;
  }
});

test('the seams the menu relies on: chat-ui.js renders the button, index.js hands template.html the module, task-board.js names the wizards', () => {
  const chatUi = read('./chat-ui.js');
  assert.match(chatUi, /^import \{ importMenuHtml \} from '\.\/import-menu\.js';/m);
  assert.match(chatUi, /<div class="chat-input-action-controls">\s*\$\{buildEmbedMenuHtml\(inputDisabled\)\}\s*\$\{importMenuHtml\(\)\}/,
    'the composer renders the Import… button beside the File control');
  assert.equal(/class="import-menu-trigger"/.test(chatUi), false, 'no second copy of the button markup');
  assert.match(read('./index.js'), /^window\.TipTask\.importMenu = \{ attachImportMenu \};$/m);
  assert.equal(templateSrc.includes('import-submenu-item'), false, 'template.html builds no menu entries of its own');
  const board = read('./task-board.js');
  for (const name of ['openTrelloWizard', 'openGmailWizard']) {
    assert.match(board, new RegExp(`^export async function ${name}\\(onLoadAndRender\\)`, 'm'), `task-board.js exports ${name}()`);
  }
  assert.match(board, /^export function integrationNotConfigured\(data\)/m);
  assert.match(templateSrc, /^const \{[^}]*\btaskBoard\b[^}]*\} = window\.TipTask;$/m, 'template.html holds task-board.js as taskBoard');
});
