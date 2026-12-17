import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });

class TestIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;
globalThis.fetch = async () => ({ ok: true, json: async () => ({}) });

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'board-filter-dom-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  // Execute production template event handlers with the real board module and a cached snapshot.
  const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
  const from = template.indexOf('  // ── Search input ──');
  const to = template.indexOf('  // ── Show More button ──', from);
  assert.ok(from > 0 && to > from);
  const moreFrom = template.indexOf('  const loadMoreBtn = document.getElementById(\'btn-load-more\');', to);
  const moreTo = template.indexOf('  // Apply search filter after render', moreFrom);
  assert.ok(moreFrom > to && moreTo > moreFrom);
  const bundled = await build({
    stdin: { contents: `import * as board from './src/client/task-board.js';
      import state from './src/client/state.js';
      import { nextStatusSelection } from './src/client/status-filter-select.js';
      import { statusNames } from './src/client/status-registry.js';
      import { escapeAttr } from './src/client/utils.js';
      import { getSprintSortOrder } from './src/client/group-label.js';
      export { setSprintSortOrder } from './src/client/group-label.js';
      export { board, state };
      const { updateSearchInputWidth, assigneeFilterActive, statusFilterActive,
        onBoardFiltersChanged, refreshBoardForFilters, clearSearchQuery, refreshFilterBarChrome,
        computeVisibleTiers, anyNarrowingFilterActive, FILTERED_TIER_PAGE_SIZE,
        patchObjectiveFilter } = board;
      const getSprintsEnabled = () => true;
      const perfStart = () => {}, perfEnd = () => {};
      let _statusFilterPanelOpen = false, _statusFilterPanelCleanup = null;
      let _peopleFilterPanelOpen = false, _peopleFilterPanelCleanup = null;
      let _objectiveFilterPanelOpen = false, _objectiveFilterPanelCleanup = null;
      // The Objectives dropdown's rows loader and the board's task opener belong to template.html's
      // outer scope; the test stands in for both. pending: what ensureObjectiveRows() answers (null =
      // nothing to load); snapshot: the full-window rows the board task cache holds (null = none
      // cached yet), which template.html's _objectiveRowsFor() lists with the board's rows it lacks —
      // objectiveListRows(), the real rule — and installs as state.objectiveRowsFor; opened: every
      // (i) press, as the task key and the control the modal was opened from.
      const harness = { pending: null, snapshot: null, opened: [], loads: 0 };
      const ensureObjectiveRows = () => { harness.loads++; return harness.pending; };
      state.objectiveRowsFor = rows => (harness.snapshot ? board.objectiveListRows(harness.snapshot, rows) : rows);
      const openBoardTaskEditModal = (key, trigger) => { harness.opened.push({ key, trigger }); };
      export { harness };
      export function bindFilters(app, tasks, loadAndRender) { ${template.slice(from, to)} }
      export function bindShowMore(loadAndRender) { ${template.slice(moreFrom, moreTo)} }`, resolveDir: root },
    bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, state, bindFilters, bindShowMore, setSprintSortOrder, harness } = await import(pathToFileURL(bundlePath).href);
  window.scrollTo = () => {};
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  let fetches = 0;
  // The project config file as the board saves and reads it: the last `boardFilters` written.
  let savedFilters = null;
  globalThis.fetch = async (url, options) => {
    // Persisting filter preferences is expected; task reads must stay cached.
    if (url === '/api/project-config' && options?.method === 'POST') {
      savedFilters = JSON.parse(options.body).boardFilters ?? savedFilters;
      return { ok: true, json: async () => ({}) };
    }
    if (url === '/api/project-config') return { ok: true, json: async () => ({ config: { boardFilters: savedFilters } }) };
    fetches++;
    throw new Error(`Unexpected fetch: ${url}`);
  };
  const unhandled = [];
  process.on('unhandledRejection', err => unhandled.push(err));
  let keys = Array.from({ length: 10 }, (_, i) => 356 + i);
  let tasks = keys.map(priority => ({
    id: `T${priority}`, priority, category: 'CODING',
    title: priority === 360 ? 'Unique needle' : 'Shared work', description: '',
    tags: priority === 360 ? ['special'] : ['general'],
    status: priority === 356 ? 'pending' : 'completed',
  }));
  Object.assign(state, { activeTab: 'board', tierKeys: keys,
    tiers: Object.fromEntries(tasks.map(task => [task.priority, [task]])),
    _lastVisibleTasks: tasks, allStepsLoaded: false, boardWindow: null, searchQuery: '' });
  state.activeTagFilters.clear(); state.statusFilter.clear();
  setSprintSortOrder('asc');
  document.body.innerHTML = '<main id="app"></main>';
  const app = document.getElementById('app');
  let renders = 0;
  // Set by a scenario that derives the board's tiers from the rows itself, as template.html does.
  let prepare = () => {};
  const card = task => `<div class="card" data-id="${task.id}" data-status="${task.status}"
    data-tags='${JSON.stringify(task.tags)}'><span class="card-title">${task.title}</span></div>`;
  async function render() {
    renders++;
    prepare();
    app.innerHTML = `<div class="search-group"><input class="search-input"><button class="search-clear-btn">Clear phrase</button></div>
      <button id="search-reset-btn">Clear</button><button class="btn-tag-filter">Tags</button>
      ${board.renderStatusFilter(board.computeStatusCounts(tasks))}
      ${board.renderObjectiveFilter(board.computeObjectiveOptions())}
      ${board.renderBoardContent(keys, state.tiers, rows => rows, card)}`;
    app.querySelector('.search-input').value = state.searchQuery;
    bindFilters(app, tasks, render);
    bindShowMore(render);
    board.applySearchFilter();
    board.refreshFilterBarChrome(app, render);
  }
  const visible = () => [...app.querySelectorAll('.tier:not(.tier--empty)')].map(el => Number(el.dataset.priority));
  const type = async (value, start = value.length, end = start) => {
    const input = app.querySelector('.search-input');
    input.focus(); input.value = value; input.setSelectionRange(start, end);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick(180);
  };
  await render();
  assert.deepEqual(visible(), [356]);
  state.extraStepsLoaded = 1;
  await type('needle', 1, 4);
  assert.deepEqual(visible(), [360]);
  assert.equal(state.extraStepsLoaded, 0);
  assert.equal(board.computeVisibleTiers(keys, state.tiers).hiddenCount, 0);
  assert.equal(app.querySelectorAll('.tier.tier--empty').length, 9);
  assert.equal(app.querySelectorAll('.tier-drop-sentinel').length, 10);
  assert.equal(document.activeElement, app.querySelector('.search-input'));
  assert.equal(document.activeElement.selectionStart, 1);
  assert.equal(document.activeElement.selectionEnd, 4);
  await type('Shared');
  assert.deepEqual(visible(), keys.filter(k => k !== 360));
  app.querySelector('.search-input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  assert.equal(state.searchQuery, '');
  assert.deepEqual(visible(), [356]);

  // Clearing must cancel a pending debounce referencing the detached input.
  const pending = app.querySelector('.search-input');
  pending.value = 'needle'; pending.dispatchEvent(new Event('input', { bubbles: true }));
  app.querySelector('.search-clear-btn').click();
  await tick(180);
  assert.equal(state.searchQuery, '');
  assert.deepEqual(visible(), [356]);

  state.statusFilter = new Set(['pending']);
  await render();
  const changeStatus = async (status, checked) => {
    const cb = app.querySelector(`input[data-status="${status}"]`);
    cb.focus(); cb.checked = checked; cb.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  };
  for (let n = 0; n < 3; n++) {
    state.extraStepsLoaded = 1;
    await changeStatus('completed', true);
    assert.deepEqual(visible(), keys);
    assert.equal(state.extraStepsLoaded, 0);
    assert.equal(document.activeElement.dataset.status, 'completed');
    await changeStatus('pending', false);
    assert.deepEqual(visible(), keys.slice(1));
    await changeStatus('pending', true);
  }
  setSprintSortOrder('desc'); await render();
  assert.deepEqual(visible(), [...keys].reverse());
  setSprintSortOrder('asc'); state.statusFilter.clear(); await render();

  app.querySelector('.btn-tag-filter').click();
  const overlay = document.querySelector('.tag-cloud-modal-overlay');
  const toggleTag = async () => { overlay.querySelector('[data-tag="special"]').click(); await tick(); };
  await toggleTag();
  assert.equal(overlay.isConnected, true);
  assert.deepEqual(visible(), [360]);
  await toggleTag(); assert.deepEqual(visible(), [356]);
  await toggleTag();
  overlay.querySelector('.tag-cloud-close').click();
  const beforeChip = renders;
  app.querySelector('.tag-chip').click(); await tick();
  assert.equal(renders, beforeChip + 1);
  assert.deepEqual(visible(), [356]);
  assert.equal(state.activeTagFilters.size, 0);
  state.extraStepsLoaded = 50;
  await board.refreshBoardForFilters(render);
  assert.equal(state.extraStepsLoaded, 0);
  assert.equal(fetches, 0);
  assert.deepEqual(unhandled, []);

  // Completed spans many old sprints: only the newest 20 matching tiers appear at
  // first, and each real Show More click adds the next 20 without clearing the filter.
  keys = Array.from({ length: 163 }, (_, i) => 214 + i);
  const matchingKeys = keys.filter(priority => priority % 13 !== 0);
  tasks = keys.map(priority => ({
    id: `T${priority}`, priority, category: 'CODING', title: 'Finished work',
    description: '', tags: [], status: priority % 13 === 0 ? 'pending' : 'completed',
  }));
  state.tierKeys = keys;
  state.tiers = Object.fromEntries(tasks.map(task => [task.priority, [task]]));
  state._lastVisibleTasks = tasks;
  state.allStepsLoaded = true; // Full search results still need local paging.
  state.statusFilter = new Set(['completed']);
  await board.refreshBoardForFilters(render);
  assert.deepEqual(visible(), matchingKeys.slice(-20));
  assert.equal(board.computeVisibleTiers(keys, state.tiers).hiddenCount, matchingKeys.length - 20);
  assert.ok(app.querySelector('#btn-load-more'));
  setSprintSortOrder('desc'); await render();
  assert.deepEqual(visible(), [...matchingKeys.slice(-20)].reverse());
  setSprintSortOrder('asc'); await render();
  for (let page = 2; page <= Math.ceil(matchingKeys.length / 20); page++) {
    app.querySelector('#btn-load-more').click();
    await tick();
    assert.deepEqual(visible(), matchingKeys.slice(-Math.min(page * 20, matchingKeys.length)));
    assert.deepEqual([...state.statusFilter], ['completed']);
  }
  assert.equal(board.computeVisibleTiers(keys, state.tiers).hiddenCount, 0);
  assert.equal(app.querySelector('#btn-load-more'), null);
  await board.refreshBoardForFilters(render);
  assert.deepEqual(visible(), matchingKeys.slice(-20));
  assert.equal(state.extraStepsLoaded, 0);
  assert.equal(fetches, 0);
  assert.deepEqual(unhandled, []);

  // ── Objectives filter (TPT9661) ──
  // Real template wiring over the real board module. The tiers come from board.rootBoardTasks(), the
  // way template.html derives them, so a ticked objective narrows the board to its subtasks in every
  // sprint — here a sprint 3 and a sprint 7 task of Alpha, one sprint 9 task of Beta.
  state.statusFilter = new Set(); state.activeTagFilters.clear(); state.searchQuery = '';
  state.extraStepsLoaded = 0; state.allStepsLoaded = false; state.objectiveFilter = new Set();
  harness.snapshot = null;
  // A row with subtasks is an objective (is_objective), the kind of task the board never draws.
  const row = (id, dbId, parentDbId, priority, status, title, hasChildren = false) => ({
    id, dbId, parentDbId, hasChildren, isObjective: hasChildren, priority, status, title, category: 'CODING', description: '', tags: [],
  });
  tasks = [
    row('OBJ1', 101, null, 5, 'pending', 'Alpha objective', true),
    row('OBJ1-A', 111, 101, 3, 'pending', 'Alpha first'),
    row('OBJ1-B', 112, 101, 7, 'completed', 'Alpha second'),
    row('OBJ2', 102, null, 5, 'pending', 'Beta objective', true),
    row('OBJ2-A', 121, 102, 9, 'pending', 'Beta first'),
    row('PLAIN', 130, null, 4, 'pending', 'Plain task'),
  ];
  prepare = () => {
    state._lastVisibleTasks = tasks;
    const rows = board.rootBoardTasks(tasks);
    keys = [...new Set(rows.map(t => t.priority))].sort((a, b) => a - b);
    state.tierKeys = keys;
    state.tiers = Object.fromEntries(keys.map(p => [p, rows.filter(t => t.priority === p)]));
  };
  const cards = () => [...app.querySelectorAll('.tier:not(.tier--empty) .card')].map(el => el.dataset.id).sort();
  const objectiveBox = id => [...app.querySelectorAll('input[data-objective]')].find(el => el.dataset.objective === String(id));
  const trigger = () => app.querySelector('.btn-objective-filter');
  const panel = () => app.querySelector('.objective-filter-dropdown');
  const tickObjective = async (id, checked) => {
    const cb = objectiveBox(id);
    cb.focus(); cb.checked = checked; cb.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
  };
  await render();

  // The objectives' own cards never show, their subtasks do — and no sprint is widened: Alpha's
  // finished sprint 7 waits behind Show More like any sprint whose cards are all closed.
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ2-A', 'PLAIN']);
  assert.equal(panel().hidden, true);
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Objectives');
  assert.equal(app.querySelector('#search-reset-btn').disabled, true, 'nothing to clear yet');

  // The dropdown lists each objective with the tasks it holds in ANY sprint, none of them ticked.
  trigger().click(); await tick();
  assert.equal(panel().hidden, false);
  assert.equal(trigger().getAttribute('aria-expanded'), 'true');
  assert.equal(harness.loads, 1, 'opening asks for the full-window rows once');
  const listed = () => [...app.querySelectorAll('.objective-filter-option')].map(el => ({
    id: el.querySelector('input').dataset.objective,
    key: el.querySelector('.objective-filter-key').textContent,
    title: el.querySelector('.objective-filter-title').textContent,
    count: el.querySelector('.objective-filter-count').textContent,
    checked: el.querySelector('input').checked,
  }));
  const rowTexts = () => [...app.querySelectorAll('.objective-filter-pick')].map(el => el.textContent);
  assert.deepEqual(listed(), [
    { id: '102', key: 'OBJ2', title: 'Beta objective', count: '(1)', checked: false },
    { id: '101', key: 'OBJ1', title: 'Alpha objective', count: '(2)', checked: false },
  ]);
  // (TPT9699) Each row names its objective's task key before the title, so two objectives with the
  // same title can be told apart: "OBJ2 Beta objective (1)", in that order, as one readable text.
  assert.deepEqual(rowTexts(), ['OBJ2 Beta objective (1)', 'OBJ1 Alpha objective (2)']);
  for (const pick of app.querySelectorAll('.objective-filter-pick')) {
    assert.deepEqual([...pick.children].map(el => el.className),
      ['', 'objective-filter-key', 'objective-filter-title', 'objective-filter-count']);
  }
  assert.equal(app.querySelector('.objective-filter-empty').hidden, true);

  // (i) opens that objective's task and ticks nothing.
  const info = app.querySelector('button[data-objective-info="OBJ1"]');
  assert.ok(info, 'each row carries its own (i) button');
  assert.equal(info.closest('label'), null, 'the (i) button sits beside the label, not inside it');
  info.click(); await tick();
  assert.deepEqual(harness.opened.map(o => o.key), ['OBJ1']);
  assert.equal(harness.opened[0].trigger, trigger(), 'the modal is opened from the Objectives trigger');
  assert.equal(state.objectiveFilter.size, 0);
  assert.equal(objectiveBox(101).checked, false);
  assert.equal(panel().hidden, true, 'the dropdown closes behind the modal');
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ2-A', 'PLAIN']);

  // Ticking Alpha narrows the board to its subtasks in both of its sprints; the panel stays open on
  // the same checkbox, and the trigger names the pick.
  trigger().click(); await tick();
  state.extraStepsLoaded = 1;
  await tickObjective(101, true);
  assert.deepEqual([...state.objectiveFilter], [101]);
  assert.equal(state.extraStepsLoaded, 0);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ1-B']);
  assert.deepEqual(visible(), [3, 7]);
  assert.equal(panel().hidden, false);
  assert.equal(document.activeElement, objectiveBox(101));
  assert.equal(objectiveBox(101).checked, true);
  assert.equal(app.querySelector('.objective-filter-wrap').classList.contains('active'), true);
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Alpha objective');
  assert.equal(app.querySelector('#search-reset-btn').disabled, false);
  assert.equal(board.objectiveFilterActive(), true);
  assert.equal(board.anyNarrowingFilterActive(), true);

  // A second pick adds Beta's sprint; the trigger counts the picks.
  await tickObjective(102, true);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ1-B', 'OBJ2-A']);
  assert.deepEqual(visible(), [3, 7, 9]);
  assert.equal(app.querySelector('.objective-filter-label').textContent, '2 objectives');

  // Un-ticking one narrows again; un-ticking the last restores the whole board.
  await tickObjective(101, false);
  assert.deepEqual(cards(), ['OBJ2-A']);
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Beta objective');
  await tickObjective(102, false);
  assert.equal(state.objectiveFilter.size, 0);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ2-A', 'PLAIN']);
  assert.equal(board.objectiveFilterActive(), false);
  assert.equal(app.querySelector('#search-reset-btn').disabled, true);

  // The picks are saved with the other filters: every tick writes them, a restart restores them,
  // and Clear writes none.
  await tickObjective(101, true);
  await tickObjective(102, true);
  assert.deepEqual(savedFilters.objectives, [101, 102]);
  state.objectiveFilter = new Set();
  await board.applyProjectBoardFilters();
  assert.deepEqual([...state.objectiveFilter], [101, 102], 'a restart restores the picks');
  await render();
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ1-B', 'OBJ2-A']);
  assert.equal(objectiveBox(101).checked && objectiveBox(102).checked, true);
  await tickObjective(102, false);
  assert.deepEqual(savedFilters.objectives, [101]);
  app.querySelector('#search-reset-btn').click(); await tick();
  assert.deepEqual(savedFilters.objectives, [], 'Clear saves no picks');
  state.objectiveFilter = new Set([5]);
  await board.applyProjectBoardFilters();
  assert.equal(state.objectiveFilter.size, 0, 'a restart after Clear restores nothing');
  await render();

  // The counts follow the OTHER filters: with Pending ticked, Alpha holds one pending task.
  state.statusFilter = new Set(['pending']);
  await render();
  assert.deepEqual(listed().map(o => `${o.id}${o.count}`), ['102(1)', '101(1)']);
  state.statusFilter = new Set();

  // Clear drops the picks with every other filter and closes the dropdown.
  await tickObjective(101, true);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ1-B']);
  app.querySelector('#search-reset-btn').click(); await tick();
  assert.equal(state.objectiveFilter.size, 0);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ2-A', 'PLAIN']);
  assert.equal(panel().hidden, true);
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Objectives');

  // Opening the Objectives dropdown closes an open Status one (the click reaches document); Escape
  // and a click outside close it, Escape handing focus back to the trigger.
  app.querySelector('.btn-filter-status').click(); await tick();
  assert.equal(app.querySelector('.status-filter-dropdown').hidden, false);
  trigger().click(); await tick();
  assert.equal(app.querySelector('.status-filter-dropdown').hidden, true);
  assert.equal(panel().hidden, false);
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await tick();
  assert.equal(panel().hidden, true);
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, trigger());
  trigger().click(); await tick();
  assert.equal(panel().hidden, false);
  document.body.click(); await tick();
  assert.equal(panel().hidden, true);

  // A re-render straight after opening — before the outside-click listener's bind has fired — leaves no
  // listener of the replaced panel behind. One that stayed would read every click in the new panel as an
  // outside click, close it and clear the open flag, so the next re-render would show it closed.
  state.objectiveFilter = new Set();
  await render();
  trigger().click();
  await render();
  await tick(10);
  assert.equal(panel().hidden, false, 'the open flag re-opens the replacement panel');
  const racePick = objectiveBox(101);
  racePick.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  racePick.checked = true; racePick.dispatchEvent(new Event('change', { bubbles: true }));
  await tick(10);
  assert.equal(state.objectiveFilter.has(101), true);
  assert.equal(panel().hidden, false, 'a click inside the panel does not close it');
  document.body.click(); await tick();
  assert.equal(panel().hidden, true, 'an outside click still does');
  state.objectiveFilter.clear();
  await render();

  // A saved pick whose objective is gone filters nothing — but Clear can still drop it.
  state.objectiveFilter = new Set([999]);
  await render();
  assert.equal(board.objectiveFilterActive(), false);
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ2-A', 'PLAIN']);
  assert.equal(app.querySelector('#search-reset-btn').disabled, false);
  app.querySelector('#search-reset-btn').click(); await tick();
  assert.equal(state.objectiveFilter.size, 0);

  // While the window is partial the dropdown loads every sprint's rows once: a loading line shows, and
  // the objective whose tasks all sit in an older sprint appears when they arrive.
  const older = row('OBJ9-A', 191, 109, 1, 'completed', 'Old work');
  const fullRows = [...tasks, row('OBJ9', 109, null, 2, 'completed', 'Archive objective', true), older];
  let release;
  harness.pending = new Promise(resolve => { release = resolve; });
  harness.loads = 0;
  trigger().click(); await tick();
  assert.equal(harness.loads, 1);
  assert.equal(app.querySelector('.objective-filter-loading').hidden, false);
  assert.deepEqual(listed().map(o => o.id), ['102', '101']);
  harness.snapshot = fullRows;
  release(); await tick();
  assert.equal(app.querySelector('.objective-filter-loading').hidden, true);
  assert.deepEqual(listed().map(o => o.id), ['109', '102', '101']);
  assert.deepEqual(listed().map(o => o.key), ['OBJ9', 'OBJ2', 'OBJ1']);
  harness.pending = null;

  // (TPT9699) A parent batch that arrives after the full-window rows were cached. Those rows are a
  // picture of the opening above; an objective saved with its subtasks later reaches the rows the
  // board holds and not the picture (a structural event reloads the windowed board only). The dropdown
  // must list it at once, with the picks kept and the panel open, and take the reloaded rows when
  // they land — which also bring an objective the board never fetched at all.
  await tickObjective(101, true);
  assert.equal(panel().hidden, false);
  assert.deepEqual(listed().map(o => `${o.id}:${o.checked}`), ['109:false', '102:false', '101:true']);
  const batch = [
    row('OBJ10', 110, null, 11, 'pending', 'Fresh objective', true),
    row('OBJ10-A', 1101, 110, 11, 'pending', 'Fresh one'),
    row('OBJ10-B', 1102, 110, 11, 'pending', 'Fresh two'),
    row('OBJ10-C', 1103, 110, 12, 'pending', 'Fresh three'),
  ];
  tasks = [...tasks, ...batch];
  harness.loads = 0;
  harness.pending = new Promise(resolve => { release = resolve; });
  await render();
  assert.equal(panel().hidden, false, 'the open dropdown stays open through the re-render');
  assert.equal(harness.loads, 1, 'the re-opened panel asks for the stale rows again');
  assert.deepEqual(listed(), [
    { id: '110', key: 'OBJ10', title: 'Fresh objective', count: '(3)', checked: false },
    { id: '109', key: 'OBJ9', title: 'Archive objective', count: '(1)', checked: false },
    { id: '102', key: 'OBJ2', title: 'Beta objective', count: '(1)', checked: false },
    { id: '101', key: 'OBJ1', title: 'Alpha objective', count: '(2)', checked: true },
  ], 'the new parent is listed before the reload lands, the pick kept');
  assert.equal(rowTexts()[0], 'OBJ10 Fresh objective (3)');
  assert.equal(app.querySelector('.objective-filter-label').textContent, 'Alpha objective');
  assert.deepEqual(cards(), ['OBJ1-A', 'OBJ1-B'], 'the picked objective still narrows the board');
  // The reload lands: an objective created elsewhere, in a sprint the windowed board never fetched.
  const elsewhere = [
    row('OBJ12', 1200, null, 1, 'pending', 'Elsewhere objective', true),
    row('OBJ12-A', 1201, 1200, 1, 'pending', 'Elsewhere one'),
  ];
  harness.snapshot = [...fullRows, ...batch, ...elsewhere];
  release(); await tick();
  harness.pending = null;
  assert.equal(panel().hidden, false);
  assert.equal(app.querySelector('.objective-filter-loading').hidden, true);
  assert.deepEqual(listed().map(o => `${o.key}:${o.checked}`), ['OBJ12:false', 'OBJ10:false', 'OBJ9:false', 'OBJ2:false', 'OBJ1:true']);
  // With nothing cached (the window is whole, or the load has not landed) the list is simply the
  // board's own rows, the new parent among them.
  harness.snapshot = null;
  await render();
  assert.deepEqual(listed().map(o => o.key), ['OBJ10', 'OBJ2', 'OBJ1']);
  assert.equal(listed().at(-1).checked, true);
  state.objectiveFilter = new Set();
  tasks = tasks.filter(t => !batch.includes(t));
  await render();

  // A project of many sprints: the picked objective shows every one of its sprints, with no page cap.
  state.objectiveFilter = new Set();
  tasks = [
    row('BIG', 103, null, 5, 'pending', 'Big objective', true),
    ...Array.from({ length: 30 }, (_, i) => row(`BIG-${i}`, 300 + i, 103, 200 + i, 'pending', `Step ${i}`)),
  ];
  await render();
  trigger().click(); await tick();
  await tickObjective(103, true);
  assert.equal(visible().length, 30, 'every sprint holding the objective is drawn');
  assert.equal(cards().length, 30);
  assert.equal(board.computeVisibleTiers(keys, state.tiers).hiddenCount, 0);
  assert.equal(app.querySelector('#btn-load-more'), null);
  assert.equal(fetches, 0);
  assert.deepEqual(unhandled, []);
  console.log('BOARD_FILTER_DOM_PASS');
} catch (err) { console.error(err); exitCode = 1; }
finally { window.happyDOM.abort(); rmSync(temporary, { recursive: true, force: true }); }
process.exit(exitCode);
