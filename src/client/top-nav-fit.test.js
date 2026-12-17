import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';

// (TPT9424) The board top nav between 768px and 1000px: one 48px row that has to hold the view
// tabs and the whole filter bar in every language. top-nav-fit.js measures the row and adds
// compaction steps to .top-nav[data-fit] until it fits; styles.css § Top nav fit says what each
// step does. Covered here:
//   1. fitTopNav() for real under happy-dom, with the row's width stubbed per applied step: the
//      fewest steps in order, the objective steps only with objective tabs, the short narrow-screen
//      list at 768px and below (TPT9442), a refit on resize, the right-edge and filter-group checks;
//   2. firstWord(), the search field's floor;
//   3. styles.css as a source scan, sliced by its own blocks: every step has rules, the desktop
//      ones above 768px and the narrow ones at 768px and below, and the plain bar's floor rules.

const window = new Window({ url: 'http://127.0.0.1:4455/todo.html' });

class FakeResizeObserver {
  static instances = [];
  constructor(callback) {
    this.callback = callback;
    this.targets = [];
    FakeResizeObserver.instances.push(this);
  }
  observe(target) { this.targets.push(target); }
  unobserve(target) { this.targets = this.targets.filter(t => t !== target); }
  disconnect() { this.targets = []; }
}

for (const [key, value] of Object.entries({
  window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element,
  Node: window.Node, getComputedStyle: window.getComputedStyle.bind(window),
  ResizeObserver: FakeResizeObserver,
})) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

const fit = await import('./top-nav-fit.js');
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

const BAR = '<nav class="top-nav">'
  + '<div class="nav-tabs"><button class="active" data-tab="board"><span class="nav-tab-label">Project Board</span></button>'
  + '<span class="nav-objective-tabs" id="nav-objective-tabs"></span>'
  + '<button data-tab="backlog"><span class="nav-tab-label">Backlog</span></button></div>'
  + '<div class="search-group"><div class="tag-filter-wrap"><button class="btn-tag-filter"></button></div>'
  + '<div class="search-input-wrap"><div class="search-field"><input class="search-input"></div>'
  + '<button class="search-reset-btn" id="search-reset-btn">Clear</button></div>'
  + '<button id="btn-board-refresh" class="btn-board-refresh"></button></div>'
  + '<button class="burger-btn"></button></nav>';

const OBJECTIVE_TAB = '<span class="nav-tab-objective-wrap"><button class="nav-tab-objective">TPT1 · Goal</button>'
  + '<button class="nav-tab-objective-close">×</button></span>';

// happy-dom lays nothing out. The row's own width (`room`) and what its content needs (`need`,
// given the steps applied) stand in for layout: each step frees `saves[step]` pixels.
function mountBar({ room, need, saves = {}, objectiveTabs = 0 }) {
  document.body.innerHTML = BAR;
  const nav = document.querySelector('.top-nav');
  nav.querySelector('.nav-objective-tabs').innerHTML = OBJECTIVE_TAB.repeat(objectiveTabs);
  const layout = { room, need, saves };
  const steps = () => (nav.getAttribute('data-fit') || '').split(' ').filter(Boolean);
  Object.defineProperty(nav, 'clientWidth', { configurable: true, get: () => layout.room });
  Object.defineProperty(nav, 'scrollWidth', {
    configurable: true,
    get: () => Math.max(layout.room, layout.need - steps().reduce((sum, step) => sum + (layout.saves[step] || 0), 0)),
  });
  return { nav, layout, steps };
}

const SAVES = { clear: 30, tight: 30, objectives: 40, menu: 150, tabs: 30, people: 60, status: 30, views: 150 };

function withViewportQuery(matches, run) {
  const original = window.matchMedia;
  window.matchMedia = query => ({ matches: query === '(max-width: 768px)' ? matches : false, media: query });
  try { return run(); } finally { window.matchMedia = original; }
}

test('the steps run in one fixed order: Clear first, the objective tabs before any of the bar\'s own labels', () => {
  assert.deepEqual([...fit.TOP_NAV_FIT_STEPS],
    ['clear', 'tight', 'objectives', 'menu', 'tabs', 'people', 'status', 'views']);
  assert.equal(Object.isFrozen(fit.TOP_NAV_FIT_STEPS), true);
});

test('a bar that fits gets no step, and the plain layout comes back once it fits again', () => {
  withViewportQuery(false, () => {
    const { nav, layout } = mountBar({ room: 800, need: 790, saves: SAVES });
    assert.equal(fit.fitTopNav(nav), '');
    assert.equal(nav.hasAttribute('data-fit'), false);
    layout.need = 840;
    assert.equal(fit.fitTopNav(nav), 'clear tight');
    layout.need = 700;
    assert.equal(fit.fitTopNav(nav), '');
    assert.equal(nav.hasAttribute('data-fit'), false, 'the steps are dropped, not left behind');
  });
});

test('steps are added one at a time until the bar fits, never more', () => {
  withViewportQuery(false, () => {
    const cases = [
      [829, 'clear'],
      [830, 'clear'],
      [831, 'clear tight'],
      [860, 'clear tight'],
      [861, 'clear tight tabs'],
      [951, 'clear tight tabs people status'],
    ];
    for (const [need, expected] of cases) {
      const { nav } = mountBar({ room: 800, need, saves: SAVES });
      assert.equal(fit.fitTopNav(nav), expected, `needs ${need}px in 800px`);
      assert.equal(nav.getAttribute('data-fit'), expected);
    }
  });
});

test('without objective tabs the objective steps are skipped; the last resort is the burger with the view tabs', () => {
  withViewportQuery(false, () => {
    const { nav } = mountBar({ room: 800, need: 1060, saves: SAVES });
    assert.equal(fit.fitTopNav(nav), 'clear tight tabs people status views');
    assert.equal(/objectives|menu/.test(nav.getAttribute('data-fit')), false);
  });
});

test('open objective tabs give way before the bar\'s own labels: shortened, then into the burger menu', () => {
  withViewportQuery(false, () => {
    const shortened = mountBar({ room: 800, need: 900, saves: SAVES, objectiveTabs: 2 });
    assert.equal(fit.fitTopNav(shortened.nav), 'clear tight objectives');
    const menu = mountBar({ room: 800, need: 1000, saves: SAVES, objectiveTabs: 2 });
    assert.equal(fit.fitTopNav(menu.nav), 'clear tight objectives menu');
    const beyond = mountBar({ room: 800, need: 1100, saves: SAVES, objectiveTabs: 2 });
    assert.equal(fit.fitTopNav(beyond.nav), 'clear tight objectives menu tabs people');
  });
});

test('at 768px and below only the narrow steps apply: tight, then People, then Status', () => {
  assert.deepEqual([...fit.TOP_NAV_NARROW_FIT_STEPS], ['tight', 'people', 'status']);
  assert.equal(Object.isFrozen(fit.TOP_NAV_NARROW_FIT_STEPS), true);
  for (const step of fit.TOP_NAV_NARROW_FIT_STEPS) assert.ok(fit.TOP_NAV_FIT_STEPS.includes(step), `${step} is a desktop step too`);
  withViewportQuery(true, () => {
    const fits = mountBar({ room: 400, need: 390, saves: SAVES });
    fits.nav.setAttribute('data-fit', 'clear');
    assert.equal(fit.fitTopNav(fits.nav), '', 'a narrow bar that fits gets no step');
    assert.equal(fits.nav.hasAttribute('data-fit'), false);
    const cases = [[420, 'tight'], [431, 'tight people'], [500, 'tight people status']];
    for (const [need, expected] of cases) {
      const { nav } = mountBar({ room: 400, need, saves: SAVES, objectiveTabs: 2 });
      assert.equal(fit.fitTopNav(nav), expected, `needs ${need}px in 400px`);
    }
  });
});

test('narrow: a filter group squeezed below its content counts as overflow, though the bar itself fits', () => {
  const { nav } = mountBar({ room: 400, need: 400 });
  const group = nav.querySelector('.search-group');
  const groupLayout = { client: 250, scroll: 250 };
  Object.defineProperty(group, 'clientWidth', { configurable: true, get: () => groupLayout.client });
  Object.defineProperty(group, 'scrollWidth', {
    configurable: true,
    // Each narrow step frees 40px of the group's content.
    get: () => groupLayout.scroll - 40 * (nav.getAttribute('data-fit') || '').split(' ').filter(Boolean).length,
  });
  assert.equal(fit.topNavOverflows(nav, { group: true }), false);
  groupLayout.scroll = 330; // Reload runs 80px on under the burger
  assert.equal(fit.topNavOverflows(nav), false, 'the desktop test does not look at the group');
  assert.equal(fit.topNavOverflows(nav, { group: true }), true);
  withViewportQuery(true, () => assert.equal(fit.fitTopNav(nav), 'tight people'));
  withViewportQuery(false, () => assert.equal(fit.fitTopNav(nav), '', 'desktop widths ignore the group check'));
  // A group laid out as display: contents (desktop steps) measures 0 wide and is skipped.
  groupLayout.client = 0;
  assert.equal(fit.topNavOverflows(nav, { group: true }), false);
});

test('a bar no longer in the page is left alone', () => {
  withViewportQuery(false, () => {
    const { nav } = mountBar({ room: 800, need: 900, saves: SAVES });
    nav.remove();
    assert.equal(fit.fitTopNav(nav), '');
    assert.equal(fit.fitTopNav(null), '');
  });
});

test('one ResizeObserver watches the bar in the page and refits it when it resizes', () => {
  withViewportQuery(false, () => {
    const first = mountBar({ room: 800, need: 790, saves: SAVES });
    fit.fitTopNav(first.nav);
    const observer = FakeResizeObserver.instances.at(-1);
    assert.equal(FakeResizeObserver.instances.length, 1, 'one observer for the module');
    assert.equal(observer.targets.length === 1 && observer.targets[0] === first.nav, true);

    // The window narrows: the observer's callback refits without a render.
    first.layout.room = 760;
    observer.callback([{ target: first.nav }]);
    assert.equal(first.nav.getAttribute('data-fit'), 'clear');

    // A full render replaces the bar: the new node is watched instead of the old one.
    const second = mountBar({ room: 800, need: 790, saves: SAVES });
    fit.fitTopNav(second.nav);
    assert.equal(FakeResizeObserver.instances.length, 1);
    assert.equal(observer.targets.length === 1 && observer.targets[0] === second.nav, true);
    // A late entry for the detached bar changes nothing.
    observer.callback([{ target: first.nav }]);
    assert.equal(first.nav.getAttribute('data-fit'), 'clear');
  });
});

test('a control that spills into the end padding counts as overflow, though scrollWidth does not see it', () => {
  const { nav, layout } = mountBar({ room: 800, need: 800 });
  nav.style.paddingRight = '16px';
  nav.getBoundingClientRect = () => ({ left: 0, right: 800, width: 800, top: 0, bottom: 48, height: 48 });
  const refresh = nav.querySelector('#btn-board-refresh');
  refresh.getBoundingClientRect = () => ({ left: 754, right: 784, width: 30, top: 9, bottom: 39, height: 30 });
  assert.equal(fit.topNavOverflows(nav), false, 'ends at the content edge');
  refresh.getBoundingClientRect = () => ({ left: 760, right: 790, width: 30, top: 9, bottom: 39, height: 30 });
  assert.equal(fit.topNavOverflows(nav), true, 'runs 6px into the padding');
  // The burger's own menu lists objective tabs too; its rows are not part of the row.
  refresh.getBoundingClientRect = () => ({ left: 754, right: 784, width: 30, top: 9, bottom: 39, height: 30 });
  nav.insertAdjacentHTML('beforeend', `<div class="mobile-menu"><div class="mobile-objective-tabs">${OBJECTIVE_TAB}</div></div>`);
  nav.querySelector('.mobile-menu .nav-tab-objective-wrap').getBoundingClientRect = () => ({ left: 0, right: 800, width: 800 });
  assert.equal(fit.topNavOverflows(nav), false);
  layout.need = 801;
  assert.equal(fit.topNavOverflows(nav), true, 'and scrollWidth past the edge still counts');
});

test('resetTopNavFit() drops every step', () => {
  const { nav } = mountBar({ room: 800, need: 800 });
  nav.setAttribute('data-fit', 'clear tight');
  fit.resetTopNavFit(nav);
  assert.equal(nav.hasAttribute('data-fit'), false);
  fit.resetTopNavFit(null);
});

test('firstWord() is the search placeholder\'s floor in every language, scripts without spaces included', () => {
  assert.equal(fit.firstWord('Search tasks…'), 'Search');
  assert.equal(fit.firstWord('Пошук завдань…'), 'Пошук');
  assert.equal(fit.firstWord('Buscar tareas…'), 'Buscar');
  assert.equal(fit.firstWord('搜索任务…'), '搜索');
  assert.equal(fit.firstWord('  leading space'), 'leading');
  assert.equal(fit.firstWord(''), '');
  assert.equal(fit.firstWord(undefined), '');
  // Without Intl.Segmenter, whitespace still splits.
  const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
  Object.defineProperty(Intl, 'Segmenter', { value: undefined, configurable: true, writable: true });
  try {
    assert.equal(fit.firstWord('Search tasks…'), 'Search');
  } finally {
    Object.defineProperty(Intl, 'Segmenter', descriptor);
  }
});

// ── styles.css, sliced by its own blocks ──

// The text of the block a `{` at `open` starts, up to its matching `}`.
function block(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error('unbalanced block');
}

// The body of the first rule that starts a line with exactly `selector` as its selector list.
function rule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^\\s*${escaped}\\s*\\{`, 'm').exec(source);
  assert.ok(match, `rule ${selector} found`);
  return block(source, match.index + match[0].length - 1);
}

function fitMediaBlock() {
  const marker = css.indexOf('/* ── Top nav fit (TPT9424) ──');
  assert.ok(marker > 0, 'the Top nav fit section');
  const media = css.indexOf('@media (min-width: 769px) {', marker);
  assert.ok(media > marker, 'its rules sit in a min-width: 769px block');
  return block(css, css.indexOf('{', media));
}

function narrowFitMediaBlock() {
  const marker = css.indexOf('/* (TPT9442) The narrow bar:');
  assert.ok(marker > 0, 'the narrow Top nav fit section');
  const media = css.indexOf('@media (max-width: 768px) {', marker);
  assert.ok(media > marker, 'its rules sit in a max-width: 768px block');
  return block(css, css.indexOf('{', media));
}

test('styles.css: every step has rules, in the min-width: 769px block or the narrow max-width: 768px one', () => {
  const fitBlock = fitMediaBlock();
  const narrowBlock = narrowFitMediaBlock();
  for (const step of fit.TOP_NAV_FIT_STEPS) {
    assert.match(fitBlock, new RegExp(`\\.top-nav\\[data-fit~="${step}"\\]`), `rules for "${step}"`);
  }
  for (const step of fit.TOP_NAV_NARROW_FIT_STEPS) {
    assert.match(narrowBlock, new RegExp(`\\.top-nav\\[data-fit~="${step}"\\]`), `narrow rules for "${step}"`);
  }
  const narrowSteps = [...narrowBlock.matchAll(/data-fit~="([a-z]+)"/g)].map(m => m[1]);
  assert.deepEqual([...new Set(narrowSteps)].filter(s => !fit.TOP_NAV_NARROW_FIT_STEPS.includes(s)), [],
    'the narrow block styles only the narrow steps');
  assert.equal(/\[data-fit\]/.test(narrowBlock), false, 'nothing is flattened on the narrow bar');
  const outside = css.replace(fitBlock, '').replace(narrowBlock, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/\[data-fit/.test(outside), false, 'no data-fit rule outside the two fit blocks');
});

test('styles.css: on the narrow bar People turns into its icon, Status shortens, Reload is a square', () => {
  const narrowBlock = narrowFitMediaBlock();
  assert.match(rule(narrowBlock, '.top-nav[data-fit~="people"] .people-filter-label'), /display:\s*none/);
  assert.match(rule(narrowBlock, '.top-nav[data-fit~="status"] .status-filter-wrap'),
    /flex-shrink:\s*1;[\s\S]*min-width:\s*calc-size\(max-content, min\(size, [^)]+\)\)/);
  assert.match(rule(narrowBlock, '.top-nav[data-fit~="status"] .status-filter-label'), /text-overflow:\s*ellipsis/);
  assert.match(rule(narrowBlock, '.top-nav[data-fit~="tight"] .btn-board-refresh'), /width:\s*var\(--nav-ctl-h\)/);
});

test('styles.css: on the narrow bar Objectives stays only while a ticked objective narrows the board, as an icon (TPT9661)', () => {
  const keepList = /\.top-nav \.search-group > \*:not\(\.btn-board-refresh\):not\(\.status-filter-wrap\):not\(\.people-filter-wrap\):not\(\.objective-filter-wrap\.active\)\s*\{\s*display:\s*none;\s*\}/;
  const at = css.search(keepList);
  assert.ok(at > 0, 'the keep-list leaves an active Objectives control in the row, and hides it otherwise');
  const open = css.lastIndexOf('@media (max-width: 768px) {', at);
  assert.ok(open > 0 && css.indexOf('{', open) < at, 'the keep-list sits in a max-width: 768px block');
  const narrow = block(css, css.indexOf('{', open));
  assert.match(rule(narrow, '.top-nav .search-group > .objective-filter-wrap.active .objective-filter-label'), /display:\s*none/,
    'its label gives way to the icon, so the row keeps its room');
  assert.match(rule(narrow, '.objective-filter-dropdown'), /max-width:\s*min\(26rem, calc\(100vw - 6rem\)\)/,
    'its panel hangs from the control, about 3.5rem in from the window edge, and must not run off the left');
});

test('styles.css: any step lays the bar out as one flex line, and Clear turns into its icon', () => {
  const fitBlock = fitMediaBlock();
  for (const group of ['.nav-tabs', '.nav-objective-tabs', '.search-group', '.search-input-wrap']) {
    assert.match(fitBlock, new RegExp(`\\.top-nav\\[data-fit\\] \\${group}[,\\s]`), `${group} flattened`);
  }
  assert.match(rule(fitBlock, '.top-nav[data-fit] .nav-tabs::after'), /flex:\s*1 0/,
    'a spacer stands in for .search-group\'s margin-left: auto');
  assert.match(rule(fitBlock, '.top-nav[data-fit~="clear"] .search-reset-label'), /display:\s*none/);
  assert.match(rule(fitBlock, '.top-nav[data-fit~="clear"] .search-reset-icon'), /display:\s*block/);
  assert.match(rule(fitBlock, '.top-nav[data-fit~="clear"] .search-reset-btn'), /width:\s*var\(--nav-ctl-h\)/);
  assert.match(rule(fitBlock, '.top-nav[data-fit~="people"] .people-filter-label'), /display:\s*none/);
  // Shortened labels keep a floor of about their first word.
  assert.match(rule(fitBlock, '.top-nav[data-fit~="tabs"] .nav-tabs > button[data-tab]'),
    /min-width:\s*calc-size\(max-content, min\(size, [^)]+\)\)/);
  assert.match(rule(fitBlock, '.top-nav[data-fit~="tabs"] .nav-tab-label'), /text-overflow:\s*ellipsis/);
  assert.match(rule(fitBlock, '.top-nav[data-fit~="status"] .status-filter-label'), /text-overflow:\s*ellipsis/);
  // The burger's menu, hidden outright on desktop, opens while the burger is in the row.
  assert.match(fitBlock, /\.top-nav\[data-fit~="menu"\] \.mobile-menu,\s*\.top-nav\[data-fit~="views"\] \.mobile-menu\s*\{\s*display:\s*flex !important;/);
});

test('styles.css: the search field keeps the first word of its placeholder, also without a step', () => {
  assert.match(rule(css, '.search-field'), /min-width:\s*var\(--search-floor, 0px\)/);
  assert.equal(/min-width/.test(rule(css, '.search-input-wrap')), false,
    'a fixed min-width on the wrap (was 110px) would cut the field below its floor again');
  assert.match(rule(css, '.search-input'), /width:\s*0;/, 'the input adds no intrinsic width of its own');
  assert.match(rule(css, '.search-reset-icon'), /display:\s*none/, 'the icon face stays hidden on the plain bar');
});

// ── template.html: the markup the steps style, and the out-of-band repaint ──

test('template.html: view tab labels sit in spans, and the objective-tab repaint refits the bar', () => {
  const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
  assert.match(template, /data-tab="\$\{v\.tab\}"><span class="nav-tab-label">\$\{t\(v\.key\)\}<\/span><\/button>/,
    'the "tabs" step shortens .nav-tab-label');
  const fnStart = template.indexOf('function repaintObjectiveNavTabs() {');
  assert.ok(fnStart > 0, 'repaintObjectiveNavTabs() found');
  const body = block(template, template.indexOf('{', fnStart));
  assert.match(body, /fitTopNav\(desktop\.closest\('\.top-nav'\)\)/, 'a tab more or less refits the bar');
  assert.match(template, /updateSearchInputWidth, fitTopNav,/, 'fitTopNav comes from the taskBoard module');
});
