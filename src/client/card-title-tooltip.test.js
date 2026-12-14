import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9624) The board card's full-title tooltip is the only tooltip on a card title (no native
// title= bubble beside it), shows only when the title is truncated, and lies on the title itself:
// its text over the title's text, the rest of the title wrapping below. On the last card of a row
// it is anchored to the title's right edge, protruding left inside the visible board (#app cut to
// the window). It stays on its title when the title moves under a still pointer (the hover overlay
// lifting a card, a scroll) and goes away with a title a render replaced or one now shown whole.
// Real task-card.js bundle under happy-dom (expansion-restore.test.js's harness). happy-dom has no
// layout, so the title, its text, the board and the tooltip's wrapped size are stubbed;
// inPlaceTooltipBox()'s own cases are in utils.test.js.

let window, scratch, api, app;
let slot = null; // the expanded overlay's placeholder rect (its card's resting slot)
const globals = new Map();
const VIEW = { width: 1280, height: 800 };
const TIP = { width: 448, height: 46 }; // a two-line tooltip at its 28rem max-width
const PAD = { x: 8, y: 2 }; // the injected tooltip padding below
const INSET = { x: PAD.x + 1, y: PAD.y + 1 }; // + its 1px border
let board = null; // #app's rect, the visible board

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

before(async () => {
  window = new Window({ url: 'http://localhost:4455/', width: VIEW.width, height: VIEW.height });
  scratch = mkdtempSync(join(tmpdir(), 'tt-card-title-tooltip-'));
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  // The page's timers as the globals, so happyDOM.abort() also clears the intervals
  // setupCardInteractions() starts (task-merge.js, task-finish.js).
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
  install('fetch', async () => ({ ok: true, status: 200, json: async () => ({}) }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export { default as state } from './src/client/state.js';
      export * as cards from './src/client/task-card.js';`, resolveDir: root },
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
  // The tooltip's padding and border, so its insets from the title are real numbers.
  const style = document.createElement('style');
  style.textContent = `.card-title-tooltip { padding: ${PAD.y}px ${PAD.x}px; border: 1px solid #000; }`;
  document.head.appendChild(style);
  // The tooltip's measured size: what Chrome gives a body-appended .card-title-tooltip once it has
  // wrapped against its max-width. And the placeholder expandCard() leaves in the card's slot.
  const own = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.classList?.contains('card-title-tooltip') && !this.classList.contains('card-title-tooltip--wrap')) {
      return box({ left: 0, top: 0, width: TIP.width, height: TIP.height });
    }
    if (this.classList?.contains('card-placeholder') && slot) return slot;
    if (this.id === 'app' && board) return board;
    return own.call(this);
  };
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
  api.cards.collapseCard();
  slot = null;
  board = null;
  window.happyDOM.setViewport({ width: VIEW.width, height: VIEW.height });
  document.body.innerHTML = '<div class="container" id="app"></div>';
  app = document.getElementById('app');
});

function box({ left, top, width, height }) {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top };
}

function task(id, overrides = {}) {
  return { id, title: `A long title for ${id} that runs past the card edge into the next card`, description: 'Body',
    status: 'pending', category: 'CODING', agentAssignee: 'claude', assignee: null, dependencies: [], tags: [],
    priority: 1, order: 0, ...overrides };
}

// One sprint row of cards, the markup renderBoardContent() writes into #app.
function render(tasks) {
  app.innerHTML = '<div class="timeline"><div class="tier" data-priority="1"><div class="tier-label" data-priority="1">Sprint 1</div>'
    + `<div class="tier-cards">${tasks.map(t => api.cards.renderCard(t)).join('')}</div></div></div>`;
  api.cards.setupCardInteractions(app);
}

const card = id => app.querySelector(`.card[data-id="${id}"]`);
const tips = () => [...document.querySelectorAll('.card-title-tooltip')];

// Puts card `id`'s title row on screen: the row (28px tall) at `at.left`/`at.top`, `at.width`
// wide, with the title inside it from `at.titleLeft` to `at.titleRight`; the card's top edge is
// 20px above the row. The title's text is `at.textWidth` wide (default: wider than the title, so
// it is truncated). `at` is mutable, so a test can move a resting card (a scroll) or widen it. An
// expanded card is wherever expandCard() put it: its row follows the overlay's inline top.
function place(id, at) {
  const c = card(id);
  const rowTop = () => (c.style.position === 'fixed' ? parseFloat(c.style.top) + 20 : at.top);
  const title = c.querySelector('.card-title');
  c.querySelector('.card-top').getBoundingClientRect = () => box({ left: at.left, top: rowTop(), width: at.width, height: 28 });
  title.getBoundingClientRect = () => box({ left: at.titleLeft, top: rowTop() + 1, width: at.titleRight - at.titleLeft, height: 26 });
  Object.defineProperty(title, 'clientWidth', { configurable: true, get: () => at.titleRight - at.titleLeft });
  title.querySelector('.card-title-inner').getBoundingClientRect = () => box({ left: at.titleLeft, top: rowTop() + 4, width: at.textWidth ?? 900, height: 19 });
  c.getBoundingClientRect = () => box({ left: at.left - 24, top: rowTop() - 20, width: at.width + 48, height: 220 });
  return at;
}

function hover(id) {
  card(id).querySelector('.card-title').dispatchEvent(new MouseEvent('mouseenter'));
  const shown = tips();
  assert.equal(shown.length, 1, 'one tooltip');
  return shown[0];
}

const px = value => Number(String(value).replace(/px$/, ''));

test('a card title carries no native title=, and no card element has both title= and data-tip', () => {
  render([task('A'), task('B', { canEdit: false, assignee: 7 }), task('C', { status: 'in_progress', dependencies: ['A'] })]);
  const check = () => {
    for (const el of app.querySelectorAll('.card, .card *')) {
      assert.ok(!(el.hasAttribute('title') && el.hasAttribute('data-tip')), `${el.className} has both title= and data-tip`);
    }
    for (const title of app.querySelectorAll('.card-title')) {
      for (let el = title; el && el !== app; el = el.parentElement) {
        assert.equal(el.hasAttribute('title'), false, `${el.className} would add a native bubble over the title`);
      }
    }
  };
  check();
  // A later title update writes none either.
  api.cards.refreshCard({ ...task('A'), title: 'A renamed title that is also long enough to be cut' });
  assert.equal(card('A').querySelector('.card-title').textContent, 'A renamed title that is also long enough to be cut');
  check();
});

test('a title the card shows whole gets no tooltip', () => {
  render([task('A', { title: 'Short' })]);
  place('A', { left: 96, top: 200, width: 380, titleLeft: 170, titleRight: 430, textWidth: 60 });
  card('A').querySelector('.card-title').dispatchEvent(new MouseEvent('mouseenter'));
  assert.equal(tips().length, 0);
});

test('a truncated title\'s tooltip lies on the title: its text over the title\'s, at least the title\'s width', () => {
  render([task('A'), task('B')]);
  const at = place('A', { left: 96, top: 200, width: 380, titleLeft: 170, titleRight: 430 });
  const tip = hover('A');
  assert.equal(tip.textContent, task('A').title);
  assert.equal(px(tip.style.left), at.titleLeft - INSET.x, 'its text starts at the title\'s first letter');
  assert.equal(px(tip.style.top), at.top + 1 - INSET.y, 'its first line is the title line');
  assert.equal(px(tip.style.minWidth), at.titleRight - at.titleLeft + 2 * INSET.x, 'covers the whole ellipsized title');
  assert.equal(tip.classList.contains('card-title-tooltip--flip'), false);
});

test('on the last card of a row it is anchored to the title\'s right edge and stays inside the board', () => {
  board = box({ left: 200, top: 0, width: VIEW.width - 200, height: 2000 });
  render([task('A'), task('Z')]);
  const at = place('Z', { left: 900, top: 300, width: 356, titleLeft: 990, titleRight: 1220 });
  const tip = hover('Z');
  assert.equal(tip.classList.contains('card-title-tooltip--flip'), true);
  assert.equal(px(tip.style.left) + TIP.width, at.titleRight + INSET.x, 'its right edge is the title\'s');
  assert.ok(px(tip.style.left) >= board.left + 8, 'inside the board on the left');
  assert.ok(px(tip.style.left) + TIP.width <= VIEW.width - 8, 'inside the board on the right');
  assert.equal(px(tip.style.top), at.top + 1 - INSET.y);
});

test('a board narrower than the tooltip holds it at the board\'s left margin, never over the left menu', () => {
  board = box({ left: 600, top: 0, width: VIEW.width - 600, height: 2000 });
  window.happyDOM.setViewport({ width: 1000, height: VIEW.height });
  render([task('A')]);
  place('A', { left: 620, top: 300, width: 356, titleLeft: 700, titleRight: 960 });
  const tip = hover('A');
  assert.equal(px(tip.style.left), board.left + 8);
});

test('an expanded card\'s tooltip follows its title when the overlay lifts and drops back', () => {
  render([task('A')]);
  place('A', { left: 96, top: 600, width: 380, titleLeft: 170, titleRight: 430 });
  const c = card('A');
  // A 300px overlay does not fit under its 580px slot in an 800px window: expandCard() lifts it to
  // 800 - 300 - 10 (OVERLAY_MARGIN) = 490.
  Object.defineProperty(c, 'offsetHeight', { configurable: true, get: () => 300 });
  slot = box({ left: 72, top: 580, width: 428, height: 220 });
  const tip = hover('A');
  assert.equal(px(tip.style.top), 601 - INSET.y, 'resting: on the title');
  api.cards.expandCard(c, 'hover');
  assert.ok(c.classList.contains('card-expanded'));
  assert.equal(parseFloat(c.style.top), 490, 'the overlay is lifted');
  assert.equal(px(tip.style.top), 490 + 21 - INSET.y, 'the tooltip followed the lifted title');
  const again = hover('A');
  assert.equal(px(again.style.top), 490 + 21 - INSET.y);
  api.cards.collapseCard();
  assert.equal(tips().length, 1);
  assert.equal(px(tips()[0].style.top), 601 - INSET.y);
});

test('a scroll keeps the tooltip on its title; leaving the title removes it', () => {
  render([task('A')]);
  const at = place('A', { left: 96, top: 300, width: 380, titleLeft: 170, titleRight: 430 });
  const tip = hover('A');
  at.top = 260;
  window.dispatchEvent(new Event('scroll'));
  assert.equal(px(tip.style.top), 261 - INSET.y);
  card('A').querySelector('.card-title').dispatchEvent(new MouseEvent('mouseleave'));
  assert.equal(tips().length, 0);
});

test('a title the card now shows whole takes its tooltip away', () => {
  render([task('A')]);
  const at = place('A', { left: 96, top: 300, width: 380, titleLeft: 170, titleRight: 430 });
  hover('A');
  at.titleRight = 1100; // a wider card, a resized window
  window.dispatchEvent(new Event('resize'));
  assert.equal(tips().length, 0);
});

test('a render that replaces the hovered title takes its tooltip away', () => {
  render([task('A')]);
  place('A', { left: 96, top: 300, width: 380, titleLeft: 170, titleRight: 430 });
  hover('A');
  render([task('A')]);
  assert.equal(tips().length, 0, 'no stranded tooltip over the new board');
  window.dispatchEvent(new Event('scroll'));
  assert.equal(tips().length, 0);
});

test('hovering another title replaces the tooltip', () => {
  render([task('A'), task('B')]);
  place('A', { left: 96, top: 300, width: 380, titleLeft: 170, titleRight: 430 });
  const atB = place('B', { left: 500, top: 300, width: 380, titleLeft: 574, titleRight: 834 });
  hover('A');
  const tip = hover('B');
  assert.equal(tip.textContent, task('B').title);
  assert.equal(px(tip.style.left), atB.titleLeft - INSET.x);
});
