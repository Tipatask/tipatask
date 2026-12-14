// (TPT9535) The action banners — Re-authenticate (#reauth-banner), project setup
// (#setup-required-banner) and task-open Retry (#task-open-error-banner), all from utils.js
// showActionBanner() — are rows of one bottom-left column, #tt-action-banner-stack, instead of
// each drawing itself on the same fixed spot, where the last one shown covered the others. Real
// utils.js and dialog-focus.js in happy-dom, with styles.css's own rules for the column and the
// banners applied to the document: two or three banners shown at once each take their own row of
// the column (the first one shown at the bottom, each later one above it), hiding one closes its
// gap so the rows above it move down, and every button still takes its click over an open dialog
// while the dialog keeps the keyboard focus; the column clears the left menu's collapse toggle, and
// each banner's text reads at 4.5:1. happy-dom has no layout engine: the pixel positions are
// checked in a real browser, outside the suite.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost:4455/', width: 1440, height: 900 });
for (const key of ['window', 'document', 'MutationObserver', 'getComputedStyle', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (cb) => { cb(); return 0; };
globalThis.cancelAnimationFrame = () => {};

const dialogFocus = await import('./dialog-focus.js');
const utils = await import('./utils.js');
const { setLocale } = await import('./i18n.js');
setLocale('en');

const STACK = 'tt-action-banner-stack';
const $ = (sel) => document.querySelector(sel);
const stack = () => document.getElementById(STACK);
const rows = () => [...(stack()?.children || [])].map((el) => el.id);
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Every top-level rule of styles.css whose selector names the column or a banner part, cut at the
// rule's own braces.
const CSS = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const bannerRules = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selector, body]) => ({ selector: selector.trim(), body: body.trim() }))
  .filter(({ selector }) => /#tt-action-banner-stack|\.tt-action-banner/.test(selector));
const sheet = document.createElement('style');
sheet.textContent = bannerRules.map(({ selector, body }) => `${selector} { ${body} }`).join('\n');
document.head.appendChild(sheet);

function declarations(selector) {
  const rule = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.trim() === selector);
  assert.ok(rule, `styles.css has a ${selector} rule`);
  return Object.fromEntries(rule[2].split(';').map((d) => d.split(':')).filter((d) => d.length > 1)
    .map(([name, ...value]) => [name.trim(), value.join(':').trim()]));
}

// A length in px: Npx, Nrem (16px) or a calc() sum of those.
function px(value) {
  const terms = value.replace(/^calc\((.*)\)$/, '$1').split('+').map((term) => term.trim());
  return terms.reduce((sum, term) => {
    const m = /^(-?[\d.]+)(px|rem)$/.exec(term);
    assert.ok(m, `"${term}" is a px or rem length`);
    return sum + Number(m[1]) * (m[2] === 'rem' ? 16 : 1);
  }, 0);
}

const SHOW = {
  reauth: (onAction) => utils.showReauthBanner({ onReauth: onAction }),
  setup: (onAction) => utils.showSetupRequiredBanner({ onSetup: onAction }),
  retry: (onAction) => utils.showActionBanner({ id: 'task-open-error-banner', label: 'Could not open TPT7',
    actionLabel: 'Retry', busyLabel: 'Retrying…', onAction }),
};
const ID = { reauth: 'reauth-banner', setup: 'setup-required-banner', retry: 'task-open-error-banner' };

function hideAll() {
  for (const id of Object.values(ID)) utils.hideActionBanner(id);
}

test('two banners shown at once take their own rows of one bottom-left column, the first one shown at the bottom', () => {
  SHOW.reauth(() => {});
  SHOW.setup(() => {});
  try {
    const column = stack();
    assert.ok(column, 'the banners share the column');
    assert.equal(column.parentElement === document.body, true, 'the column is a body child');
    assert.deepEqual(rows(), ['setup-required-banner', 'reauth-banner'], 'the later one sits above the first one');
    assert.equal(document.querySelectorAll('.tt-action-banner').length, 2);

    const style = getComputedStyle(column);
    assert.equal(style.position, 'fixed', 'the column holds the bottom-left spot');
    assert.equal(style.display, 'flex');
    assert.equal(style.flexDirection, 'column', 'one banner per row');
    assert.equal(style.pointerEvents, 'none', 'the column itself is click-through');
    for (const id of rows()) {
      const banner = document.getElementById(id);
      assert.equal(banner.classList.contains('tt-action-banner'), true, `${id} keeps the shared class`);
      assert.equal(banner.style.position, '', `${id} sets no position of its own`);
      assert.equal(/^(fixed|absolute)$/.test(getComputedStyle(banner).position), false,
        `${id} is a row of the column, not a box placed on its own`);
      assert.equal(getComputedStyle(banner).pointerEvents, 'auto', `${id} takes the pointer`);
      assert.equal(banner.querySelector('.tt-action-banner-btn')?.type, 'button');
    }
  } finally {
    hideAll();
  }
  assert.equal(stack() === null, true, 'the column goes with its last banner');
});

test('three banners stack in the order shown; hiding a lower one moves the others down, a new one goes on top', () => {
  SHOW.reauth(() => {});
  SHOW.retry(() => {});
  SHOW.setup(() => {});
  try {
    assert.deepEqual(rows(), ['setup-required-banner', 'task-open-error-banner', 'reauth-banner'],
      'top to bottom: the newest first, the first one shown at the bottom');
    const reauth = $('#reauth-banner');
    SHOW.reauth(() => {});
    assert.equal($('#reauth-banner') === reauth, true, 'showing a banner again keeps it');
    assert.deepEqual(rows(), ['setup-required-banner', 'task-open-error-banner', 'reauth-banner'], 'and its row');

    utils.hideReauthBanner();
    assert.deepEqual(rows(), ['setup-required-banner', 'task-open-error-banner'],
      'the bottom one went: Retry moved down to the bottom row, Set up… with it');
    assert.equal(stack().lastElementChild.id, 'task-open-error-banner');

    SHOW.reauth(() => {});
    assert.deepEqual(rows(), ['reauth-banner', 'setup-required-banner', 'task-open-error-banner'],
      'shown again, it stacks on top');

    utils.hideSetupRequiredBanner();
    assert.deepEqual(rows(), ['reauth-banner', 'task-open-error-banner'], 'a middle one goes without a gap');
    utils.hideActionBanner('task-open-error-banner');
    assert.deepEqual(rows(), ['reauth-banner'], 'the last one left holds the bottom row');
    utils.hideActionBanner('task-open-error-banner');
    assert.deepEqual(rows(), ['reauth-banner'], 'hiding a banner that is not shown changes nothing');
  } finally {
    hideAll();
  }
  assert.equal(stack() === null, true, 'the column went with the last banner');
  assert.equal(document.querySelectorAll('.tt-action-banner').length, 0);
});

function inertWithin(el) {
  for (let node = el; node; node = node.parentElement) if (node.inert) return true;
  return false;
}

// dialog-focus.js re-evaluates the background from a MutationObserver: a sentinel appended after
// the banners turns inert once the observer has run over every addition.
async function settle() {
  const sentinel = document.createElement('div');
  document.body.appendChild(sentinel);
  for (let i = 0; i < 500 && !sentinel.inert; i++) await flush();
  assert.equal(sentinel.inert, true, 'the dialog layer re-evaluated the background');
  sentinel.remove();
}

function press(el) {
  const event = new win.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

test('over an open dialog each stacked banner takes its click and runs its action, and the dialog keeps the focus', async () => {
  const calls = [];
  const pending = {};
  const action = (name) => () => new Promise((resolve) => { calls.push(name); pending[name] = resolve; });
  // The first banner is up before the dialog opens; the rest appear while it is open.
  SHOW.reauth(action('reauth'));
  document.body.insertAdjacentHTML('beforeend',
    '<div id="app"><button id="board-btn">Board</button></div>'
    + '<div id="task-edit-modal"><input id="title"><button id="close-btn">Close</button></div>');
  const dialog = dialogFocus.activateDialogFocus({ root: $('#task-edit-modal'), initialFocus: '#title' });
  const title = $('#title');
  try {
    SHOW.retry(action('retry'));
    SHOW.setup(action('setup'));
    await settle();
    assert.equal(document.activeElement === title, true, 'the dialog holds the focus');
    assert.equal($('#app').inert, true, 'the board behind the dialog stays inert');
    assert.equal(stack().inert, false, 'the column stays live');
    assert.deepEqual(rows(), ['setup-required-banner', 'task-open-error-banner', 'reauth-banner']);

    const LABELS = {
      reauth: ['Re-authenticate', 'Authenticating…'],
      setup: ['Set up…', 'Opening…'],
      retry: ['Retry', 'Retrying…'],
    };
    for (const name of ['reauth', 'retry', 'setup']) {
      const button = $(`#${ID[name]} button`);
      assert.equal(inertWithin(button), false, `${name}: live over the dialog`);
      assert.equal(dialogFocus.isBehindDialog(button), false, `${name}: not behind the dialog`);
      assert.equal(press(button), true, `${name}: a press never takes the focus`);
      button.click();
      assert.equal(calls.at(-1), name, `${name}: the click runs the action`);
      assert.equal(button.disabled, true, `${name}: busy while the action runs`);
      assert.equal(button.textContent, LABELS[name][1]);
      pending[name]();
      await flush();
      assert.equal(button.disabled, false, `${name}: ready again once the action settled`);
      assert.equal(button.textContent, LABELS[name][0]);
      assert.equal(document.activeElement === title, true, `${name}: the dialog field kept the focus`);
    }
    assert.deepEqual(calls, ['reauth', 'retry', 'setup']);
    assert.deepEqual(rows(), ['setup-required-banner', 'task-open-error-banner', 'reauth-banner'], 'every banner kept its row');
    assert.equal(dialog.isTop(), true, 'the dialog stayed open');

    utils.hideReauthBanner();
    await settle();
    assert.equal(stack().inert, false, 'the column stays live after a banner went');
    assert.equal(inertWithin($(`#${ID.retry} button`)), false);
  } finally {
    dialog.close();
    hideAll();
    $('#app')?.remove();
    $('#task-edit-modal')?.remove();
  }
  assert.equal($('#board-btn') === null, true, 'the dialog stand-in is gone');
});

test('the column rises above the left menu\'s collapse toggle and keeps inside the window', () => {
  const column = declarations('#tt-action-banner-stack');
  const toggle = declarations('.sidebar-toggle');
  // margin: top right bottom left — the toggle sits `bottom` above the window's bottom edge.
  const [, , toggleBottom, toggleLeft] = toggle.margin.split(/\s+/);
  const toggleTop = px(toggleBottom) + px(toggle.height);
  const toggleRight = px(toggleLeft) + px(toggle.width);
  assert.ok(px(column.left) < toggleRight, 'the column starts above the toggle, not beside it');
  assert.ok(px(column.bottom) - toggleTop >= 8,
    `the bottom row clears the toggle by at least 8px (column bottom ${px(column.bottom)}px, toggle top ${toggleTop}px)`);
  assert.equal(column['max-width'], `calc(100vw - ${2 * px(column.left) / 16}rem)`, 'as far from the right edge as from the left');
  assert.equal(column['z-index'], '10001', 'above the API status banner (10000) and every modal overlay');
  assert.ok(bannerRules.length >= 3, 'the banner rules were applied to the test document');
});

// WCAG 2 contrast of two #rgb / #rrggbb colours.
function luminance(colour) {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(colour);
  const hex = short ? short.slice(1).map((c) => c + c).join('') : /^#([0-9a-f]{6})$/i.exec(colour)?.[1];
  assert.ok(hex, `${colour} is a hex colour`);
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('each banner\'s label and button text read at 4.5:1, and both keep an edge in forced colours', () => {
  for (const [name, selector] of [['label', '.tt-action-banner'], ['button', '.tt-action-banner-btn']]) {
    const rule = declarations(selector);
    const ratio = contrast(rule.color, rule.background);
    assert.ok(ratio >= 4.5, `${name}: ${rule.color} on ${rule.background} is ${ratio.toFixed(2)}:1`);
    assert.equal(rule.outline, '1px solid transparent', `${name}: a transparent outline, drawn in forced colours`);
  }
});

after(() => win.happyDOM.abort());
