import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { computeTierWindow } from './sprint-tier-visibility.js';
import { objectiveListRows } from './board-count-domain.js';

const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
const boardSource = readFileSync(new URL('./task-board.js', import.meta.url), 'utf8');
function section(start, end) {
  const from = template.indexOf(start);
  const to = template.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing template section: ${start}`);
  return template.slice(from, to);
}

test('search fetches an older matching sprint on the first render, then clearing search restores the active window', async () => {
  const state = {
    searchQuery: 'older hit',
    boardWindow: { floor: 365, has_older: true, extended: 0 },
    subtaskStack: [], sprintWindowExtend: 0, assigneeScope: 'me', allStepsLoaded: false,
  };
  const urls = [];
  const sandbox = {
    state, window: {}, projectHeader: () => ({}),
    fetch: async (url) => {
      urls.push(url);
      const isFull = new URL(url, 'http://localhost').searchParams.has('full_window');
      const payload = isFull
        ? { tasks: [{ id: 'C4', priority: 350, title: 'Older hit' }], window: null }
        : { tasks: [], window: { floor: 365, has_older: true, extended: 0 } };
      return { ok: true, text: async () => `# TODO\n\n\`\`\`json\n${JSON.stringify(payload)}\n\`\`\`` };
    },
  };
  vm.runInNewContext([
    section('let _searchFullWindowActive = false;', 'function _boardTaskFilterHash'),
    section('function _applyBoardWindow(win, fullWindow = false)', '// Rebuild breadcrumbs'),
    section('async function fetchBoardWindow(', 'async function hydrateSprints'),
    'globalThis.boardApi = { context: _boardTaskCacheContext, apply: _applyBoardWindow, fetch: fetchBoardWindow };',
  ].join('\n'), sandbox);
  const buttonStart = boardSource.indexOf('function _loadMoreButtonHtml(');
  const buttonEnd = boardSource.indexOf('// ── Board view HTML', buttonStart);
  assert.ok(buttonStart >= 0 && buttonEnd > buttonStart);
  vm.runInNewContext(`${boardSource.slice(buttonStart, buttonEnd)}\nglobalThis.loadMoreHtml = _loadMoreButtonHtml;`, sandbox);
  const { context, apply, fetch: fetchBoardWindow } = sandbox.boardApi;

  const searchContext = context();
  assert.equal(searchContext.fullWindow, true);
  const full = await fetchBoardWindow(null, 0, false, searchContext.fullWindow);
  apply(full.window, searchContext.fullWindow);
  assert.equal(full.window, null);
  assert.equal(state.allStepsLoaded, true);
  assert.equal(state.boardWindow, null);
  assert.equal(sandbox.loadMoreHtml(0), '', 'full results must not offer Load More');
  const visible = computeTierWindow(full.tasks.map(t => t.priority), {
    revealAll: true, hasActiveMatch: () => false,
    hasAnyMatch: priority => full.tasks.some(t => t.priority === priority && /older hit/i.test(t.title)),
  });
  assert.deepEqual(Array.from(visible.visibleKeys), [350]);
  assert.equal(visible.hiddenCount, 0);
  assert.equal(context().fullWindow, true, 'a null response window must not shrink the next search fetch');
  assert.equal(new URL(urls[0], 'http://localhost').searchParams.has('window'), false);
  assert.equal(new URL(urls[0], 'http://localhost').searchParams.has('extend_sprints'), false);

  state.searchQuery = '';
  state.allStepsLoaded = false;
  const clearedContext = context();
  assert.equal(clearedContext.fullWindow, false);
  const limited = await fetchBoardWindow(null, 0, false, clearedContext.fullWindow);
  apply(limited.window, clearedContext.fullWindow);
  assert.equal(new URL(urls[1], 'http://localhost').searchParams.get('window'), 'active');
  assert.equal(state.boardWindow.floor, 365);
  assert.equal(state.allStepsLoaded, false);
});

// ── Objectives filter (TPT9661) ──
// The board's fetch context and the dropdown's snapshot loader, run as written in template.html
// against a fake state and a fake snapshot fetch.
function objectiveBoard(overrides = {}) {
  const state = {
    searchQuery: '', boardWindow: { floor: 365, has_older: true, extended: 0 },
    subtaskStack: [], sprintWindowExtend: 0, assigneeScope: 'me', allStepsLoaded: false,
    objectiveFilter: new Set(), objectiveRowsFor: null, sprints: [], tagDescriptions: new Map(),
    taskPermissionModeById: new Map(), taskCategoryById: new Map(), taskAssigneeById: new Map(),
    ...overrides,
  };
  const fetched = [];
  // release: hold ONE fetch until the test calls gate.release(); hold/held: hold every fetch and
  // collect each resolver, so two loads can be in flight at once; tasks: the rows the next fetch
  // answers (the project as the server has it at that moment).
  const gate = { fail: false, release: null, hold: false, held: [], tasks: null };
  const sandbox = {
    state, window: {}, BOARD_TASK_CACHE_LIMIT: 24, objectiveListRows,
    fetchBoardSnapshot: async (context) => {
      fetched.push(JSON.parse(JSON.stringify(context)));
      if (gate.release) await new Promise(resolve => { gate.release = resolve; });
      if (gate.hold) await new Promise(resolve => { gate.held.push(resolve); });
      if (gate.fail) throw new Error('offline');
      return {
        tasks: gate.tasks || [
          { id: 'OBJ', dbId: 1, hasChildren: true, priority: 3, title: 'Objective' },
          { id: 'OLD', dbId: 2, parentDbId: 1, priority: 1, title: 'Old sprint task' },
          { id: 'PLACEHOLDER', dbId: 3, isReservation: true, priority: 3, title: 'New task' },
        ],
        window: null, sprints: [], tagDescriptions: new Map(),
      };
    },
  };
  vm.runInNewContext([
    section('const _boardTaskCache = new Map();', '// (C1293) Every full render gets'),
    section('function _cloneBoardJson(value, fallback) {', 'function _stableSetValues'),
    section('function _serializeTagDescriptions(map) {', '// Fetch dimensions: project'),
    section('let _searchFullWindowActive = false;', 'function _canUseBoardTaskCache'),
    section('function _boardSnapshotFingerprint(snapshot) {', '// Adopt the response'),
    section('function _applyBoardWindow(win, fullWindow = false)', '// Rebuild breadcrumbs'),
    section('function _rememberBoardSnapshot(', 'function clearBoardTaskCache()'),
    section('function patchCachedBoardTasks(updates) {', 'function reconcileBoardTaskStatuses('),
    `globalThis.boardApi = {
      context: _boardTaskCacheContext, hash: _boardTaskFilterHash, apply: _applyBoardWindow,
      ensure: ensureObjectiveRows, rowsFor: _objectiveRowsFor, invalidate: invalidateBoardTaskCache,
      stale: staleBoardTaskCache, patch: patchCachedBoardTasks,
      cached: () => [..._boardTaskCache.keys()],
      entries: () => JSON.stringify([..._boardTaskCache.values()].map(e => ({ storedAt: e.storedAt, ids: e.tasks.map(t => t.id) }))),
    };`,
  ].join('\n'), sandbox);
  // Arrays built inside the vm carry its Array prototype; hand the test main-realm copies.
  const api = {
    ...sandbox.boardApi,
    cached: () => Array.from(sandbox.boardApi.cached()),
    entries: () => JSON.parse(sandbox.boardApi.entries()),
  };
  return { state, api, fetched, gate };
}

test('a ticked objective fetches every sprint on the first render with no search, and unticking restores the window', () => {
  const { state, api } = objectiveBoard();
  assert.equal(api.context().fullWindow, false, 'nothing ticked: the active window');
  state.objectiveFilter.add(101);
  const ticked = api.context();
  assert.equal(ticked.fullWindow, true, 'an objective\'s tasks may sit in any sprint');
  assert.notEqual(api.hash(ticked), api.hash({ ...ticked, fullWindow: false }), 'the full window caches under its own key');
  // The full response carries no window; the next render must not shrink back to the active one.
  api.apply(null, ticked.fullWindow);
  assert.equal(state.allStepsLoaded, true);
  assert.equal(state.boardWindow, null);
  assert.equal(api.context().fullWindow, true);
  // A second pick keeps it; the last un-tick drops it.
  state.objectiveFilter.add(102);
  assert.equal(api.context().fullWindow, true);
  state.objectiveFilter.clear();
  const cleared = api.context();
  assert.equal(cleared.fullWindow, false);
  api.apply({ floor: 365, has_older: true, extended: 0 }, cleared.fullWindow);
  assert.equal(state.allStepsLoaded, false, 'the windowed board again offers its older sprints');
});

test('an objective pick never widens a subtask drill-down, and search keeps its own rule', () => {
  const { state, api } = objectiveBoard({ subtaskStack: [{ taskKey: 'OBJ1' }] });
  state.objectiveFilter.add(101);
  assert.equal(api.context().fullWindow, false, 'a drill-down is its own unwindowed fetch');
  state.subtaskStack = [];
  state.searchQuery = 'needle';
  state.objectiveFilter.clear();
  assert.equal(api.context().fullWindow, true, 'search alone still widens the fetch');
  state.searchQuery = '';
  api.apply(null, true);
  assert.equal(api.context().fullWindow, false, 'clearing the search restores the window');
});

test('a ticked objective with no older sprint (window has_older false) still asks for the full response', () => {
  const { state, api } = objectiveBoard({ boardWindow: { floor: 1, has_older: false, extended: 0 } });
  state.objectiveFilter.add(101);
  assert.equal(api.context().fullWindow, true);
});

test('opening the dropdown loads the full-window snapshot once, under the key a ticked objective then asks for', async () => {
  const { state, api, fetched } = objectiveBoard();
  const visible = [{ id: 'NEWER', dbId: 9, priority: 8, title: 'Newer task' }];
  assert.equal(api.rowsFor(visible), visible, 'before the load: the rows the board holds');
  const first = api.ensure();
  assert.ok(first, 'a windowed board with older sprints needs the load');
  assert.equal(api.ensure(), first, 'a second opening joins the load in flight');
  await first;
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].fullWindow, true);
  assert.equal(fetched[0].parentKey, null);
  // The very key a ticked objective's render hashes to: ticking is a cache hit, not a second fetch.
  state.objectiveFilter.add(2);
  assert.deepEqual(api.cached(), [api.hash(api.context())]);
  state.objectiveFilter.clear();
  const rows = api.rowsFor(visible);
  assert.deepEqual(Array.from(rows, t => t.id), ['OBJ', 'OLD', 'NEWER'],
    'the older sprint is listed beside the board\'s own row the snapshot lacks; the reservation placeholder is not');
  assert.equal(api.ensure(), null, 'nothing more to load once cached');
  assert.equal(fetched.length, 1);
});

test('nothing is loaded when the board already holds every sprint', async () => {
  for (const overrides of [
    { boardWindow: null },
    { boardWindow: { floor: 1, has_older: false, extended: 0 } },
    { subtaskStack: [{ taskKey: 'OBJ1' }] },
    { searchQuery: 'needle' },
  ]) {
    const { api, fetched } = objectiveBoard(overrides);
    const visible = [{ id: 'A' }];
    assert.equal(api.ensure(), null, JSON.stringify(overrides));
    assert.equal(api.rowsFor(visible), visible);
    assert.equal(fetched.length, 0);
  }
  const { state, api, fetched } = objectiveBoard();
  state.objectiveFilter.add(1); // the ticked board is already a full-window fetch
  assert.equal(api.ensure(), null);
  assert.equal(fetched.length, 0);
});

test('a failed load is forgotten so the next opening retries, and an invalidation mid-load caches nothing stale', async () => {
  const { state, api, fetched, gate } = objectiveBoard();
  gate.fail = true;
  await assert.rejects(api.ensure(), /offline/);
  assert.deepEqual(api.cached(), []);
  gate.fail = false;
  await api.ensure();
  assert.equal(fetched.length, 2, 'the retry fetched again');
  assert.equal(api.cached().length, 1);

  api.invalidate();
  assert.deepEqual(api.cached(), []);
  const board = [{ id: 'NEWER', dbId: 9, priority: 8, title: 'Newer task' }];
  assert.equal(api.rowsFor(board), board, 'with nothing cached the dropdown lists the board rows');
  assert.equal(typeof state.objectiveRowsFor, 'function', 'the hook task-board.js reads is installed');
  gate.release = true; // hold the next fetch until released below
  const pending = api.ensure();
  api.invalidate();
  gate.release();
  await pending;
  assert.deepEqual(api.cached(), [], 'a snapshot that began before the invalidation is dropped');
});

// ── (TPT9699) The dropdown's rows after the snapshot was cached ──
// The snapshot is a picture of the project at its load. A task created later reaches the board's own
// rows, and a soft invalidation (staleBoardTaskCache()) keeps the snapshot while marking it stale.
const ids = rows => Array.from(rows, t => t.id);
const parent = (id, dbId, priority) => ({ id, dbId, hasChildren: true, isObjective: true, priority, title: `Parent ${id}` });
const child = (id, dbId, parentDbId, priority) => ({ id, dbId, parentDbId, priority, title: `Subtask ${id}` });

test('a parent batch created after the snapshot was cached is listed at once, without waiting for a load', async () => {
  const { api, fetched } = objectiveBoard();
  await api.ensure();
  api.stale(); // the batch's task:created event
  // The board's forced reload fetched the batch: a parent and three subtasks the snapshot lacks.
  const board = [
    { id: 'NEWER', dbId: 9, priority: 8, title: 'Newer task' },
    parent('NEW-OBJ', 20, 9), child('NEW-A', 21, 20, 9), child('NEW-B', 22, 20, 9), child('NEW-C', 23, 20, 10),
  ];
  assert.deepEqual(ids(api.rowsFor(board)), ['OBJ', 'OLD', 'NEWER', 'NEW-OBJ', 'NEW-A', 'NEW-B', 'NEW-C'],
    'the snapshot first, then every board row it lacks; the reservation placeholder is never a row');
  assert.equal(fetched.length, 1, 'listing the rows costs no fetch');
});

test('a snapshot an event marked stale is loaded again on the next opening, and a fresh one is not', async () => {
  const { api, fetched, gate } = objectiveBoard();
  await api.ensure();
  assert.equal(api.ensure(), null, 'a fresh snapshot needs no load');
  api.stale();
  assert.deepEqual(api.entries().map(e => e.storedAt), [0], 'the stale snapshot stays cached, marked by storedAt 0');
  // The server now holds an objective created elsewhere, in a sprint the windowed board never fetched.
  gate.tasks = [
    { id: 'OBJ', dbId: 1, hasChildren: true, priority: 3, title: 'Objective' },
    { id: 'OLD', dbId: 2, parentDbId: 1, priority: 1, title: 'Old sprint task' },
    parent('ELSEWHERE', 30, 1), child('ELSEWHERE-A', 31, 30, 1),
  ];
  const board = [{ id: 'NEWER', dbId: 9, priority: 8, title: 'Newer task' }];
  assert.deepEqual(ids(api.rowsFor(board)), ['OBJ', 'OLD', 'NEWER'], 'until it lands the list is the stale snapshot and the board rows');
  const reload = api.ensure();
  assert.ok(reload, 'a stale snapshot is loaded again');
  assert.equal(api.ensure(), reload, 'a second opening joins that load');
  await reload;
  assert.equal(fetched.length, 2);
  assert.deepEqual(api.entries().map(e => e.storedAt !== 0), [true], 'the snapshot is current again, in the same cache slot');
  assert.deepEqual(ids(api.rowsFor(board)), ['OBJ', 'OLD', 'ELSEWHERE', 'ELSEWHERE-A', 'NEWER']);
  assert.equal(api.ensure(), null, 'nothing more to load');
  assert.equal(fetched.length, 2);
});

test('an opening after an invalidation starts its own load: one that began before it would be dropped, not cached', async () => {
  const { api, fetched, gate } = objectiveBoard();
  gate.hold = true;
  const doomed = api.ensure();
  api.stale(); // a structural event while the first load is in flight
  const current = api.ensure();
  assert.notEqual(current, doomed, 'the load that began before the event is not joined');
  assert.equal(fetched.length, 2);
  const joined = api.ensure();
  assert.equal(joined, current, 'a load that began after the event is');
  gate.tasks = [{ id: 'ONLY-CURRENT', dbId: 7, priority: 1, title: 'Only the current load' }];
  while (gate.held.length > 0) gate.held.shift()();
  await Promise.all([doomed, current]);
  assert.deepEqual(api.entries().map(e => e.ids), [['ONLY-CURRENT']], 'the cache holds the current load alone');
  assert.deepEqual(api.entries().map(e => e.storedAt !== 0), [true]);
});

test('a task an event patched in the cached snapshot is listed as patched, with no render and no load', async () => {
  const { api, fetched } = objectiveBoard();
  await api.ensure();
  // task:updated moved OLD under another parent and renamed it.
  api.patch(new Map([['OLD', { id: 'OLD', parentDbId: 5, title: 'Renamed' }]]));
  const old = Array.from(api.rowsFor([])).find(t => t.id === 'OLD');
  assert.equal(old.parentDbId, 5);
  assert.equal(old.title, 'Renamed');
  assert.equal(api.ensure(), null, 'an in-place patch is authoritative: the snapshot is still current');
  assert.equal(fetched.length, 1);
});

test('a row the snapshot and the board both hold is listed once, as the snapshot has it', async () => {
  const { api } = objectiveBoard();
  await api.ensure();
  const board = [{ id: 'OLD', dbId: 2, parentDbId: 99, priority: 1, title: 'Board copy' }, { id: 'NEWER', dbId: 9, priority: 8, title: 'Newer task' }];
  const rows = Array.from(api.rowsFor(board));
  assert.deepEqual(ids(rows), ['OBJ', 'OLD', 'NEWER']);
  assert.equal(rows.find(t => t.id === 'OLD').title, 'Old sprint task', 'events patch the snapshot\'s copy in place');
});
