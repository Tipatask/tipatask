import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { computeTierWindow } from './sprint-tier-visibility.js';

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
    objectiveFilter: new Set(), objectiveRows: null, sprints: [], tagDescriptions: new Map(),
    ...overrides,
  };
  const fetched = [];
  const gate = { fail: false, release: null };
  const sandbox = {
    state, window: {}, BOARD_TASK_CACHE_LIMIT: 24,
    fetchBoardSnapshot: async (context) => {
      fetched.push(JSON.parse(JSON.stringify(context)));
      if (gate.release) await new Promise(resolve => { gate.release = resolve; });
      if (gate.fail) throw new Error('offline');
      return {
        tasks: [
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
    `globalThis.boardApi = {
      context: _boardTaskCacheContext, hash: _boardTaskFilterHash, apply: _applyBoardWindow,
      ensure: ensureObjectiveRows, rowsFor: _objectiveRowsFor, invalidate: invalidateBoardTaskCache,
      cached: () => [..._boardTaskCache.keys()],
    };`,
  ].join('\n'), sandbox);
  // Arrays built inside the vm carry its Array prototype; hand the test main-realm copies.
  const api = { ...sandbox.boardApi, cached: () => Array.from(sandbox.boardApi.cached()) };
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
  assert.deepEqual(Array.from(rows, t => t.id), ['OBJ', 'OLD'], 'the older sprint is listed; the reservation placeholder is not');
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
  assert.equal(state.objectiveRows, null);
  gate.release = true; // hold the next fetch until released below
  const pending = api.ensure();
  api.invalidate();
  gate.release();
  await pending;
  assert.deepEqual(api.cached(), [], 'a snapshot that began before the invalidation is dropped');
});
