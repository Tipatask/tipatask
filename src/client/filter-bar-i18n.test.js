import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9414) The board top nav's filter bar: the tag filter button, the search field, the Clear
// button and the refresh button were hard-coded English in template.html, so a Ukrainian,
// Chinese or Spanish project showed them untranslated beside localized controls. task-board.js
// renderFilterBar() now renders the bar through t(). These tests render the real function in
// every locale, bundled under happy-dom (sprint-order-switch.test.js's recipe) — no server, no
// network — and hold template.html's top nav to it.

const LANGS = ['en', 'uk', 'zh', 'es'];

let window, scratch, mod, app;
const globals = new Map();

function install(key, value) {
  globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

before(async () => {
  window = new Window({ url: 'http://localhost:4455/' });
  scratch = mkdtempSync(join(tmpdir(), 'tt-filter-bar-i18n-'));
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
    'FocusEvent', 'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  for (const key of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    install(key, window[key].bind(window));
  }
  install('WebSocket', class { constructor() { this.readyState = 0; } send() {} close() {} });
  install('fetch', async (url) => { throw new Error(`Unexpected fetch: ${url}`); });
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const result = await build({
    stdin: { contents: `export { default as state } from './src/client/state.js';
      export * as board from './src/client/task-board.js';
      export { LOCALES, setLocale } from './src/client/i18n.js';`, resolveDir: root },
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
  mod = await import(pathToFileURL(bundle).href);
});

after(async () => {
  mod?.setLocale('en');
  await window.happyDOM.abort();
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
  }
  rmSync(scratch, { recursive: true, force: true });
});

// The board's default filter state: My Tasks, nothing narrowing.
function resetFilters() {
  Object.assign(mod.state, {
    activeTab: 'board', searchQuery: '', humanFilterActive: false, assigneeScope: 'me',
    statusFilter: new Set(), projectMembers: [], _lastVisibleTasks: [], subtaskStack: [],
    objectiveFilter: new Set(), objectiveRowsFor: null,
  });
  mod.state.activeTagFilters.clear();
  mod.state.assigneeFilter.clear();
}

beforeEach(() => {
  resetFilters();
  mod.setLocale('en');
  document.body.innerHTML = '<div class="container" id="app"></div>';
  app = document.getElementById('app');
});

// What template.html's _loadAndRenderImpl() puts in the top nav on a tasks-section tab.
function renderBar(objectiveOptions) {
  app.innerHTML = mod.board.renderFilterBar(mod.board.computeAssigneeCounts([]), mod.board.computeStatusCounts([]), objectiveOptions);
}

// (TPT9661) Two objectives over the board's rows: Alpha holds a sprint 3 and a sprint 7 task, Beta
// one in sprint 9. Titles carry markup so every render below also proves they are escaped.
function objectiveRows() {
  const row = (id, dbId, parentDbId, priority, title, hasChildren = false) => ({
    id, dbId, parentDbId, hasChildren, priority, title, status: 'pending', category: 'CODING', tags: [],
  });
  return [
    row('OBJ1', 101, null, 5, 'Alpha "first" <b>objective</b>', true),
    row('OBJ1-A', 111, 101, 3, 'Alpha one'),
    row('OBJ1-B', 112, 101, 7, 'Alpha two'),
    row('OBJ2', 102, null, 5, 'Beta objective', true),
    row('OBJ2-A', 121, 102, 9, 'Beta one'),
  ];
}

// The four controls' texts as the user and a screen reader get them.
function labels() {
  const tag = app.querySelector('.btn-tag-filter');
  const refresh = app.querySelector('#btn-board-refresh');
  return {
    tagTitle: tag?.getAttribute('title'),
    tagName: tag?.getAttribute('aria-label'),
    placeholder: app.querySelector('.search-input')?.getAttribute('placeholder'),
    clear: app.querySelector('#search-reset-btn')?.textContent,
    clearTitle: app.querySelector('#search-reset-btn')?.getAttribute('title'),
    clearName: app.querySelector('#search-reset-btn')?.getAttribute('aria-label'),
    refreshTitle: refresh?.getAttribute('title'),
    refreshName: refresh?.getAttribute('aria-label'),
  };
}

function expected(lang) {
  const table = mod.LOCALES[lang];
  return {
    tagTitle: table['filter.byTag'],
    tagName: table['filter.byTag'],
    placeholder: table['filter.searchPlaceholder'],
    clear: table['filter.clearAll'],
    // (TPT9424) Clear keeps its name as an icon (the "clear" top-nav fit step hides the label).
    clearTitle: table['filter.clearAll'],
    clearName: table['filter.clearAll'],
    refreshTitle: table['nav.refreshBoard'],
    refreshName: table['nav.refreshBoard'],
  };
}

test('the tag filter, search placeholder, Clear and refresh labels render in every locale', () => {
  const english = Object.values(expected('en'));
  for (const lang of LANGS) {
    mod.setLocale(lang);
    renderBar();
    const rendered = labels();
    assert.deepEqual(rendered, expected(lang), lang);
    for (const [control, text] of Object.entries(rendered)) assert.ok(text?.trim(), `${lang} ${control} is empty`);
    if (lang === 'en') continue;
    for (const [control, text] of Object.entries(rendered)) {
      assert.equal(english.includes(text), false, `${lang} ${control} is the English "${text}"`);
    }
    // Nor does the English text hide anywhere else in the bar's markup.
    for (const literal of ['Filter by tag', 'Search tasks', 'Clear search', '>Clear<', 'Refresh board']) {
      assert.equal(app.innerHTML.includes(literal), false, `${lang}: "${literal}" in the filter bar`);
    }
  }
});

test('a language change repaints the bar, and DOM-only filter refreshes never bring English back', () => {
  renderBar();
  assert.deepEqual(labels(), expected('en'));
  // Settings → General saves the language, calls setLocale() and dispatches tiptask:reload:
  // a full render, which rebuilds the bar.
  mod.setLocale('uk');
  renderBar();
  assert.deepEqual(labels(), expected('uk'));
  // A tag, a search phrase and a status change are patched onto the bar in place
  // (refreshFilterBarChrome(), updateSearchInputWidth()) — state only, never the labels.
  mod.state.activeTagFilters.add('ui');
  mod.state.searchQuery = 'needle';
  mod.state.statusFilter.add('pending');
  app.querySelector('.search-input').value = 'needle';
  mod.board.refreshFilterBarChrome(app);
  mod.board.updateSearchInputWidth();
  assert.deepEqual(labels(), expected('uk'));
  assert.equal(app.querySelector('.btn-tag-filter').classList.contains('active'), true);
  assert.equal(app.querySelector('.tag-filter-chips .tag-chip[data-tag="ui"]') !== null, true);
  assert.equal(app.querySelector('#search-reset-btn').disabled, false);
  assert.equal(app.querySelector('.search-clear-btn').hidden, false);
});

test('the search field fits its localized placeholder beside the localized Clear button', (t) => {
  // Layout stand-in for happy-dom, which measures nothing: 7px a character, and the Clear
  // button 25px wider than its label (padding and border).
  const proto = window.HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
  const textPx = text => text.length * 7;
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get() {
    return this.id === 'search-reset-btn' ? textPx(this.textContent) + 25 : textPx(this.textContent || '');
  } });
  t.after(() => Object.defineProperty(proto, 'offsetWidth', original));
  const wrapWidth = () => parseFloat(app.querySelector('.search-input-wrap').style.width);
  const gap = 6;
  for (const lang of LANGS) {
    mod.setLocale(lang);
    renderBar();
    const input = app.querySelector('.search-input');
    mod.board.updateSearchInputWidth();
    const placeholder = mod.LOCALES[lang]['filter.searchPlaceholder'];
    const clear = textPx(mod.LOCALES[lang]['filter.clearAll']) + 25;
    const rest = wrapWidth();
    // At rest the field holds the whole placeholder and its paddings (40px) next to Clear,
    // never narrower than the bar's 180px layout width.
    assert.ok(rest - clear - gap >= textPx(placeholder) + 40, `${lang}: ${rest}px wrap clips "${placeholder}"`);
    assert.ok(rest >= 180, `${lang}: ${rest}px is under the 180px minimum`);
    // (TPT9424) The field's floor shows the placeholder's first word ("搜索" in Chinese, which
    // writes no spaces) and its paddings; the top-nav fit steps size the field from its own want.
    const wrapVar = name => parseFloat(app.querySelector('.search-input-wrap').style.getPropertyValue(name));
    const word = { en: 'Search', uk: 'Пошук', zh: '搜索', es: 'Buscar' }[lang];
    assert.equal(placeholder.startsWith(word), true, `${lang}: the placeholder starts with "${word}"`);
    assert.equal(wrapVar('--search-floor'), textPx(word) + 44, `${lang}: floor`);
    assert.equal(wrapVar('--search-want'), textPx(placeholder) + 44, `${lang}: want`);
    // Typing a short phrase keeps the width; a longer one grows it, up to the 320px cap.
    input.value = 'ab';
    mod.board.updateSearchInputWidth();
    assert.equal(wrapWidth(), rest, `${lang}: typing a short phrase changes the width`);
    input.value = 'x'.repeat(24);
    mod.board.updateSearchInputWidth();
    assert.equal(wrapWidth(), Math.min(320, Math.max(rest, textPx(input.value) + 40 + 16 + clear + gap)), `${lang}: grows with the phrase`);
    input.value = 'x'.repeat(80);
    mod.board.updateSearchInputWidth();
    assert.equal(wrapWidth(), 320, `${lang}: capped`);
  }
});

// The render, the DOM-only chrome refresh and the search pass that runs after every full render
// all set Clear's disabled state; applySearchFilter() used to leave the All Tasks scope out, so
// a render under All Tasks enabled Clear and the pass right after disabled it again.
test('Clear is enabled exactly when there is a filter to reset, through every path that sets it', () => {
  const cases = [
    ['nothing narrowing', () => {}, true],
    ['blank search phrase', s => { s.searchQuery = '   '; }, true],
    ['search phrase', s => { s.searchQuery = 'needle'; }, false],
    ['tag', s => { s.activeTagFilters.add('ui'); }, false],
    ['Human Tasks', s => { s.humanFilterActive = true; }, false],
    ['All Tasks scope', s => { s.assigneeScope = 'all'; }, false],
    ['member', s => { s.assigneeFilter.add(3); }, false],
    ['status', s => { s.statusFilter.add('pending'); }, false],
    // (TPT9661) A ticked objective narrows the board; one whose task is gone narrows nothing, yet
    // stays saved and keeps fetching every sprint, so Clear must still be able to drop it.
    ['objective', s => { s._lastVisibleTasks = objectiveRows(); s.objectiveFilter.add(101); }, false],
    ['an objective that is gone', s => { s.objectiveFilter.add(999); }, false],
  ];
  for (const [name, apply, disabled] of cases) {
    resetFilters();
    apply(mod.state);
    renderBar();
    const clear = app.querySelector('#search-reset-btn');
    assert.equal(clear.disabled, disabled, `${name}: rendered`);
    clear.disabled = !disabled;
    mod.board.refreshFilterBarChrome(app);
    assert.equal(clear.disabled, disabled, `${name}: after refreshFilterBarChrome()`);
    clear.disabled = !disabled;
    mod.board.applySearchFilter();
    assert.equal(clear.disabled, disabled, `${name}: after applySearchFilter()`);
  }
});

test('the bar keeps the structure, classes and ids its bindings and styles select by', () => {
  renderBar();
  const group = app.querySelector('.search-group');
  assert.equal(group !== null && group.parentElement === app, true, 'one .search-group');
  // styles.css hides every direct child but these three below 768px — keep them direct children.
  assert.deepEqual([...group.children].map(el => el.className),
    ['tag-filter-wrap', 'people-filter-wrap', 'status-filter-wrap', 'objective-filter-wrap', 'search-input-wrap', 'btn-board-refresh']);
  assert.equal(group.querySelector('.tag-filter-wrap > button.btn-tag-filter') !== null, true);
  const input = group.querySelector('.search-input-wrap > .search-field > input.search-input');
  assert.equal(input?.getAttribute('type'), 'text');
  assert.equal(group.querySelector('.search-field > button.search-clear-btn[type="button"][hidden]') !== null, true,
    'the inline X starts hidden with no phrase');
  assert.equal(group.querySelector('.search-input-wrap > button#search-reset-btn.search-reset-btn') !== null, true);
  assert.equal(group.querySelector('button#btn-board-refresh.btn-board-refresh') !== null, true);
  for (const selector of ['.btn-tag-filter', '.search-clear-btn', '#search-reset-btn', '#btn-board-refresh', '.btn-objective-filter']) {
    assert.equal(group.querySelector(`${selector} > svg[aria-hidden="true"]`) !== null, true, `${selector}: decorative icon`);
  }
  // (TPT9661) The Objectives dropdown: a trigger that names its popup, and a hidden panel holding
  // the scrolling list and the two status lines — the bindings and the styles select by these.
  const objectives = group.querySelector('.objective-filter-wrap');
  const trigger = objectives.querySelector(':scope > button.btn-objective-filter[type="button"]');
  assert.equal(trigger?.getAttribute('aria-haspopup'), 'true');
  assert.equal(trigger?.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger?.querySelector(':scope > span.objective-filter-label') !== null, true, 'the label sits in its own span');
  const panel = objectives.querySelector(':scope > .objective-filter-dropdown');
  assert.equal(panel?.hidden, true);
  assert.equal(panel?.querySelector(':scope > .objective-filter-list') !== null, true);
  assert.equal(panel?.querySelector(':scope > .objective-filter-note.objective-filter-empty:not([hidden])') !== null, true,
    'with no objective the panel says so');
  assert.equal(panel?.querySelector(':scope > .objective-filter-note.objective-filter-loading[hidden]') !== null, true);

  // Active tag filters add their chips in front of the tag filter button.
  mod.state.activeTagFilters.add('ui');
  renderBar();
  assert.deepEqual([...app.querySelector('.search-group').children].slice(0, 2).map(el => el.className),
    ['tag-filter-chips', 'tag-filter-wrap']);
  assert.equal(app.querySelector('.btn-tag-filter').classList.contains('active'), true);
});

test('tag chips and the search phrase are escaped', () => {
  mod.state.activeTagFilters.add('a"b<i>c</i>');
  mod.state.searchQuery = 'say "hi" <b>now</b>';
  renderBar();
  const chip = app.querySelector('.tag-filter-chips .tag-chip');
  assert.equal(chip.dataset.tag, 'a"b<i>c</i>');
  assert.equal(chip.textContent, 'a"b<i>c</i> ×');
  assert.equal(app.querySelector('.search-input').value, 'say "hi" <b>now</b>');
  assert.equal(app.querySelector('.search-group i, .search-group b') === null, true, 'no injected markup');
  assert.equal(app.querySelector('.search-clear-btn').hidden, false, 'the inline X shows with a phrase');
});

// (TPT9424) The status trigger's label sits in a span the "status" top-nav fit step can shorten
// with an ellipsis; the DOM-only chrome refresh writes that span and keeps it.
test('the Status trigger keeps its label in a span through the chrome refresh', () => {
  renderBar();
  const label = () => app.querySelector('.btn-filter-status > .status-filter-label');
  assert.equal(label() !== null, true);
  const before = label().textContent;
  mod.state.statusFilter.add('pending');
  mod.board.refreshFilterBarChrome(app);
  assert.equal(label() !== null, true, 'the span survives the refresh');
  assert.notEqual(label().textContent, before, 'and carries the new label');
});

// (TPT9424) updateSearchInputWidth() (every render, every search change) and
// refreshFilterBarChrome() re-run the top-nav fit: happy-dom lays nothing out, so the bar's
// width is stubbed — it fits only once Clear is an icon.
test('the width pass and the chrome refresh fit the top nav, measuring Clear on the plain bar', (t) => {
  const proto = window.HTMLElement.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
  // Clear measures as its label on the plain bar, as a 30px square under the "clear" step.
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get() {
    if (this.id === 'search-reset-btn') {
      return /\bclear\b/.test(this.closest('.top-nav')?.getAttribute('data-fit') || '') ? 30 : this.textContent.length * 7 + 25;
    }
    return (this.textContent || '').length * 7;
  } });
  t.after(() => Object.defineProperty(proto, 'offsetWidth', original));
  app.innerHTML = `<nav class="top-nav">${mod.board.renderFilterBar(mod.board.computeAssigneeCounts([]), mod.board.computeStatusCounts([]))}</nav>`;
  const nav = app.querySelector('.top-nav');
  let room = 600;
  Object.defineProperty(nav, 'clientWidth', { configurable: true, get: () => room });
  Object.defineProperty(nav, 'scrollWidth', { configurable: true, get: () => (nav.getAttribute('data-fit') ? 600 : 640) });

  nav.setAttribute('data-fit', 'clear tight');
  mod.board.updateSearchInputWidth();
  assert.equal(nav.getAttribute('data-fit'), 'clear', 'refit: one step is enough');
  // The wrap was sized from Clear's label (5 chars), not from the 30px icon.
  const wrap = app.querySelector('.search-input-wrap');
  assert.equal(parseFloat(wrap.style.width), Math.max(180, Math.min(320, 13 * 7 + 44 + 5 * 7 + 25 + 6)));

  room = 700;
  mod.board.refreshFilterBarChrome(app);
  assert.equal(nav.hasAttribute('data-fit'), false, 'with room again the plain bar comes back');
});

test('template.html renders the top nav filter bar through renderFilterBar(), with no English literals left', () => {
  const html = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
  const start = html.indexOf('app.innerHTML = `\n    <nav class="top-nav">');
  const end = html.indexOf('</nav>', start);
  assert.ok(start >= 0 && end > start, 'top nav markup found');
  const nav = html.slice(start, end);
  assert.match(nav, /\$\{isTasksSection \? (?:\/\*[^*]*\*\/ )?renderFilterBar\(assigneeCounts, statusCounts, computeObjectiveOptions\(\)\) : ''\}/);
  assert.equal(nav.includes('class="search-group"'), false, 'the bar markup lives in renderFilterBar() only');
  assert.match(nav, /<button class="burger-btn" aria-label="\$\{escapeAttr\(t\('nav\.menu'\)\)\}"/);
  for (const literal of ['Filter by tag', 'Search tasks', 'Refresh board', '>Clear<', 'aria-label="Menu"']) {
    assert.equal(nav.includes(literal), false, `template.html top nav still holds "${literal}"`);
  }
});

// ── Objectives filter (TPT9661) ──

const OBJECTIVE_TEXT = {
  en: { all: 'Objectives', two: '2 objectives', title: 'Filter by objective', open: 'Open OBJ1 details' },
  uk: { all: 'Мети', two: '2 мети', title: 'Фільтр за метою', open: 'Відкрити деталі OBJ1' },
  zh: { all: '目标', two: '2 个目标', title: '按目标筛选', open: '打开 OBJ1 的详情' },
  es: { all: 'Objetivos', two: '2 objetivos', title: 'Filtrar por objetivo', open: 'Abrir detalles de OBJ1' },
};

test('the Objectives filter renders its labels in every locale, none of them English', () => {
  const rows = objectiveRows();
  for (const lang of LANGS) {
    mod.setLocale(lang);
    mod.state.objectiveFilter.clear();
    mod.state._lastVisibleTasks = rows;
    renderBar(mod.board.computeObjectiveOptions(rows));
    const want = OBJECTIVE_TEXT[lang];
    const table = mod.LOCALES[lang];
    const trigger = app.querySelector('.btn-objective-filter');
    assert.equal(trigger.getAttribute('title'), want.title, `${lang}: trigger title`);
    assert.equal(trigger.getAttribute('aria-label'), want.title, `${lang}: trigger name`);
    assert.equal(trigger.querySelector('.objective-filter-label').textContent, want.all, `${lang}: trigger label`);
    const info = app.querySelector('button[data-objective-info="OBJ1"]');
    assert.equal(info.getAttribute('title'), want.open, `${lang}: (i) title`);
    assert.equal(info.getAttribute('aria-label'), want.open, `${lang}: (i) name`);
    assert.equal(app.querySelector('.objective-filter-empty').textContent, table['filter.objectivesEmpty'], `${lang}: empty line`);
    assert.equal(app.querySelector('.objective-filter-loading').textContent, table['filter.objectivesLoading'], `${lang}: loading line`);
    // Two picks read as a count, in the locale's plural form.
    mod.state.objectiveFilter.add(101); mod.state.objectiveFilter.add(102);
    mod.board.patchObjectiveFilter(app.querySelector('.objective-filter-wrap'), mod.board.computeObjectiveOptions(rows));
    assert.equal(app.querySelector('.objective-filter-label').textContent, want.two, `${lang}: two picks`);
    if (lang === 'en') continue;
    for (const key of ['filter.byObjective', 'filter.objectivesAll', 'filter.objectiveInfo', 'filter.objectivesEmpty', 'filter.objectivesLoading']) {
      assert.notEqual(table[key], mod.LOCALES.en[key], `${lang}: ${key} is the English text`);
    }
  }
});

test('Ukrainian counts the picks in all three plural forms', () => {
  mod.setLocale('uk');
  const rows = [{ id: 'P', dbId: 1, hasChildren: true, priority: 1, title: 'P', status: 'pending', tags: [] }];
  for (let i = 2; i <= 22; i++) rows.push({ id: `P${i}`, dbId: i, hasChildren: true, priority: 1, title: `P${i}`, status: 'pending', tags: [] });
  const withLeaf = rows.map((r, i) => ({ ...r, hasChildren: false, id: `L${i}`, dbId: 100 + i, parentDbId: r.dbId }));
  const all = [...rows, ...withLeaf];
  const options = mod.board.computeObjectiveOptions(all);
  const label = n => {
    mod.state.objectiveFilter = new Set(rows.slice(0, n).map(r => r.dbId));
    renderBar(options);
    return app.querySelector('.objective-filter-label').textContent;
  };
  assert.equal(label(2), '2 мети');
  assert.equal(label(5), '5 мет');
  assert.equal(label(21), '21 мета');
});

test('an objective title is escaped in the row, its tooltip and the trigger', () => {
  const rows = objectiveRows();
  mod.state._lastVisibleTasks = rows;
  mod.state.objectiveFilter.add(101);
  renderBar(mod.board.computeObjectiveOptions(rows));
  const title = 'Alpha "first" <b>objective</b>';
  assert.equal(app.querySelector('.objective-filter-wrap b'), null, 'no injected markup');
  assert.equal(app.querySelector('.objective-filter-label').textContent, title);
  const pick = app.querySelector('input[data-objective="101"]').closest('label');
  assert.equal(pick.querySelector('.objective-filter-title').textContent, title);
  assert.equal(pick.getAttribute('title'), `OBJ1 · ${title}`);
});

test('each objective row names its task key before its title, escaped, in one readable text (TPT9699)', () => {
  const rows = objectiveRows();
  mod.state._lastVisibleTasks = rows;
  renderBar(mod.board.computeObjectiveOptions(rows));
  const picks = [...app.querySelectorAll('.objective-filter-pick')];
  assert.deepEqual(picks.map(el => el.textContent), ['OBJ2 Beta objective (1)', 'OBJ1 Alpha "first" <b>objective</b> (2)']);
  for (const pick of picks) {
    assert.deepEqual([...pick.children].map(el => el.className),
      ['', 'objective-filter-key', 'objective-filter-title', 'objective-filter-count']);
  }
  assert.deepEqual(picks.map(el => el.querySelector('.objective-filter-key').textContent), ['OBJ2', 'OBJ1']);
  // The key is its own text, so a key with markup characters cannot open an element.
  const hostile = [
    { id: 'A<b>', dbId: 1, hasChildren: true, priority: 1, title: 'Hostile', status: 'pending', tags: [] },
    { id: 'A-1', dbId: 2, parentDbId: 1, priority: 1, title: 'Leaf', status: 'pending', tags: [] },
  ];
  mod.state._lastVisibleTasks = hostile;
  renderBar(mod.board.computeObjectiveOptions(hostile));
  assert.equal(app.querySelector('.objective-filter-wrap b'), null);
  assert.equal(app.querySelector('.objective-filter-key').textContent, 'A<b>');
  // The trigger names a pick by its title alone.
  mod.state.objectiveFilter.add(1);
  renderBar(mod.board.computeObjectiveOptions(hostile));
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Hostile');
});

test('the dropdown reads its rows through state.objectiveRowsFor at every use, so no copy of them can go stale (TPT9699)', () => {
  const board = objectiveRows();
  mod.state._lastVisibleTasks = board;
  const keysNow = () => mod.board.computeObjectiveOptions().map(o => o.taskKey);
  assert.deepEqual(keysNow(), ['OBJ2', 'OBJ1'], 'no hook: the rows the board holds');
  // template.html's hook adds the rows of sprints the windowed board never fetched.
  let elsewhere = [];
  mod.state.objectiveRowsFor = rows => [...rows, ...elsewhere];
  assert.deepEqual(keysNow(), ['OBJ2', 'OBJ1']);
  elsewhere = [
    { id: 'OLD', dbId: 150, hasChildren: true, priority: 1, title: 'Older objective', status: 'completed', category: 'CODING', tags: [] },
    { id: 'OLD-A', dbId: 151, parentDbId: 150, priority: 1, title: 'Older task', status: 'completed', category: 'CODING', tags: [] },
  ];
  assert.deepEqual(keysNow(), ['OLD', 'OBJ2', 'OBJ1'], 'the very next call sees them: nothing was kept between calls');
  renderBar(mod.board.computeObjectiveOptions());
  assert.deepEqual([...app.querySelectorAll('input[data-objective]')].map(el => el.dataset.objective), ['150', '102', '101']);
  // A change that lands between renders — here the rows leaving the hook's answer — reaches the next chrome refresh.
  elsewhere = [];
  mod.board.refreshFilterBarChrome(app);
  assert.deepEqual([...app.querySelectorAll('input[data-objective]')].map(el => el.dataset.objective), ['102', '101']);
});

test('the chrome refresh shows a renamed objective in its row, on the same checkbox (TPT9699)', () => {
  const rows = objectiveRows();
  mod.state._lastVisibleTasks = rows;
  mod.state.objectiveFilter.add(101);
  renderBar(mod.board.computeObjectiveOptions(rows));
  const box = () => app.querySelector('input[data-objective="101"]');
  const before = box();
  rows[0].title = 'Alpha, renamed <i>';
  mod.board.refreshFilterBarChrome(app);
  assert.equal(box(), before, 'the row was patched, not rebuilt');
  const pick = box().closest('label');
  assert.equal(pick.querySelector('.objective-filter-title').textContent, 'Alpha, renamed <i>');
  assert.equal(pick.querySelector('.objective-filter-key').textContent, 'OBJ1');
  assert.equal(pick.getAttribute('title'), 'OBJ1 · Alpha, renamed <i>');
  assert.equal(pick.querySelector('i'), null, 'a title is text, never markup');
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Alpha, renamed <i>', 'the trigger follows the rename too');
  assert.equal(box().checked, true);
});

test('the (i) button is a sibling of the row label, so pressing it cannot tick the row', () => {
  const rows = objectiveRows();
  mod.state._lastVisibleTasks = rows;
  renderBar(mod.board.computeObjectiveOptions(rows));
  for (const option of app.querySelectorAll('.objective-filter-option')) {
    const info = option.querySelector('button[data-objective-info]');
    const label = option.querySelector('label.objective-filter-pick');
    assert.ok(info && label);
    assert.equal(info.parentElement, option);
    assert.equal(label.contains(info), false);
    assert.equal(info.getAttribute('type'), 'button');
    assert.equal(label.querySelectorAll('input[type="checkbox"]').length, 1);
  }
});

test('a subtask drill-down has no Objectives filter, and the bar gets it back on the root board', () => {
  mod.state.subtaskStack = [{ taskKey: 'OBJ1' }];
  renderBar(mod.board.computeObjectiveOptions(objectiveRows()));
  assert.equal(app.querySelector('.objective-filter-wrap'), null);
  assert.deepEqual([...app.querySelector('.search-group').children].map(el => el.className),
    ['tag-filter-wrap', 'people-filter-wrap', 'status-filter-wrap', 'search-input-wrap', 'btn-board-refresh']);
  mod.state.subtaskStack = [];
  renderBar(mod.board.computeObjectiveOptions(objectiveRows()));
  assert.equal(app.querySelector('.objective-filter-wrap') !== null, true);
});

test('a ticked objective that is not listed never reads as a selection', () => {
  mod.state.objectiveFilter.add(999);
  renderBar([]);
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Objectives');
  assert.equal(app.querySelector('.objective-filter-wrap').classList.contains('active'), false);
});

test('the chrome refresh patches the Objectives dropdown in place: label, counts, checks, and the rows when they change', () => {
  const rows = objectiveRows();
  mod.state._lastVisibleTasks = rows;
  renderBar(mod.board.computeObjectiveOptions(rows));
  const wrap = () => app.querySelector('.objective-filter-wrap');
  const box = id => [...app.querySelectorAll('input[data-objective]')].find(el => el.dataset.objective === String(id));
  const counts = () => [...app.querySelectorAll('.objective-filter-option')]
    .map(el => `${el.querySelector('input').dataset.objective}${el.querySelector('.objective-filter-count').textContent}`);
  assert.deepEqual(counts(), ['102(1)', '101(2)']);
  const before = box(101);

  // A tick: the same checkbox elements stay, now checked, and the trigger turns active.
  mod.state.objectiveFilter.add(101);
  mod.board.refreshFilterBarChrome(app);
  assert.equal(box(101), before, 'the row was patched, not rebuilt');
  assert.equal(box(101).checked, true);
  assert.equal(wrap().classList.contains('active'), true);
  assert.match(app.querySelector('.objective-filter-label').textContent, /^Alpha/);

  // Another filter changes the counts: Alpha's sprint 7 task is no longer pending.
  rows[2].status = 'completed';
  mod.state.statusFilter.add('pending');
  mod.board.refreshFilterBarChrome(app);
  assert.deepEqual(counts(), ['102(1)', '101(1)']);
  assert.equal(box(101), before);

  // A filter that leaves Beta without a task takes its row away; Alpha stays, ticked.
  rows[4].status = 'completed';
  mod.board.refreshFilterBarChrome(app);
  assert.deepEqual(counts(), ['101(1)']);
  assert.equal(box(101).checked, true);

  // The rows return with the full window; a focused checkbox stays focused through the rebuild.
  rows[4].status = 'pending';
  box(101).focus();
  mod.board.refreshFilterBarChrome(app);
  assert.deepEqual(counts(), ['102(1)', '101(1)']);
  assert.equal(document.activeElement, box(101), 'focus survives the rebuild');
  assert.equal(app.querySelector('.objective-filter-empty').hidden, true);

  // Nothing matches any more: the panel says so.
  rows[4].status = 'completed'; rows[1].status = 'completed';
  mod.state.objectiveFilter.clear();
  mod.board.refreshFilterBarChrome(app);
  assert.deepEqual(counts(), []);
  assert.equal(app.querySelector('.objective-filter-empty').hidden, false);
  assert.equal(wrap().classList.contains('active'), false);
});
