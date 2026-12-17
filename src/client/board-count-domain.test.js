import assert from 'node:assert/strict';
import { test } from 'node:test';

const {
  taskHasNullSprint, tasksForActiveTab, taskHiddenByGrouping, tasksVisibleUnderGrouping,
  objectiveFilterOptions, objectiveListRows, resolveObjectiveFilter,
} = await import('./board-count-domain.js');

// ── taskHasNullSprint ──

test('taskHasNullSprint: priority 0 is backlog', () => {
  assert.equal(taskHasNullSprint({ priority: 0 }), true);
});

test('taskHasNullSprint: sprint_id/sprintId explicitly null is backlog, even with a priority', () => {
  assert.equal(taskHasNullSprint({ priority: 3, sprint_id: null }), true);
  assert.equal(taskHasNullSprint({ priority: 3, sprintId: null }), true);
});

test('taskHasNullSprint: a real sprint priority is not backlog', () => {
  assert.equal(taskHasNullSprint({ priority: 5 }), false);
});

test('taskHasNullSprint: missing/empty priority is not treated as backlog by itself', () => {
  assert.equal(taskHasNullSprint({}), false);
  assert.equal(taskHasNullSprint({ priority: '' }), false);
  assert.equal(taskHasNullSprint({ priority: undefined }), false);
});

test('taskHasNullSprint: string "0" priority counts as backlog (Number coercion)', () => {
  assert.equal(taskHasNullSprint({ priority: '0' }), true);
});

// ── tasksForActiveTab ──

const rows = [
  { id: 'C1', priority: 5 },   // sprinted
  { id: 'C2', priority: 0 },   // backlog
  { id: 'C3', priority: 0 },   // backlog
  { id: 'C4', priority: 3 },   // sprinted
];

test('tasksForActiveTab: board tab, sprints enabled — excludes backlog', () => {
  const out = tasksForActiveTab(rows, { tab: 'board', sprintsEnabled: true });
  assert.deepEqual(out.map(t => t.id), ['C1', 'C4']);
});

test('tasksForActiveTab: board tab, sprints DISABLED (flat board) — backlog stays merged in', () => {
  const out = tasksForActiveTab(rows, { tab: 'board', sprintsEnabled: false });
  assert.deepEqual(out.map(t => t.id), ['C1', 'C2', 'C3', 'C4']);
});

test('tasksForActiveTab: list tab — excludes backlog', () => {
  const out = tasksForActiveTab(rows, { tab: 'list', sprintsEnabled: true });
  assert.deepEqual(out.map(t => t.id), ['C1', 'C4']);
});

test('tasksForActiveTab: todo tab — excludes backlog', () => {
  const out = tasksForActiveTab(rows, { tab: 'todo', sprintsEnabled: true });
  assert.deepEqual(out.map(t => t.id), ['C1', 'C4']);
});

test('tasksForActiveTab: backlog tab — ONLY backlog', () => {
  const out = tasksForActiveTab(rows, { tab: 'backlog', sprintsEnabled: true });
  assert.deepEqual(out.map(t => t.id), ['C2', 'C3']);
});

test('tasksForActiveTab: backlog tab still applies even with sprints disabled', () => {
  const out = tasksForActiveTab(rows, { tab: 'backlog', sprintsEnabled: false });
  assert.deepEqual(out.map(t => t.id), ['C2', 'C3']);
});

test('tasksForActiveTab: other tabs (new_task/objective) pass every row through unchanged', () => {
  assert.deepEqual(tasksForActiveTab(rows, { tab: 'new_task', sprintsEnabled: true }).map(t => t.id), ['C1', 'C2', 'C3', 'C4']);
  assert.deepEqual(tasksForActiveTab(rows, { tab: 'objective', sprintsEnabled: true }).map(t => t.id), ['C1', 'C2', 'C3', 'C4']);
});

test('tasksForActiveTab: non-array input does not throw, returns []', () => {
  assert.deepEqual(tasksForActiveTab(null, { tab: 'board', sprintsEnabled: true }), []);
  assert.deepEqual(tasksForActiveTab(undefined, { tab: 'backlog' }), []);
});

// ── C1442 regression: the exact production scenario ──
// One unassigned task, backlog-only (priority 0). Board/List/To-Do must NOT count it;
// Backlog must.
test('tasksForActiveTab: C1442 regression — sole unassigned backlog task excluded from board/list/todo domains, included in backlog domain', () => {
  const liveRows = [
    { id: 'TIPA-1', priority: 0, assignee: null, status: 'pending' },
    { id: 'C10', priority: 226, assignee: 1, status: 'in_progress' },
  ];
  const boardDomain = tasksForActiveTab(liveRows, { tab: 'board', sprintsEnabled: true });
  assert.equal(boardDomain.some(t => t.id === 'TIPA-1'), false);
  const backlogDomain = tasksForActiveTab(liveRows, { tab: 'backlog', sprintsEnabled: true });
  assert.equal(backlogDomain.some(t => t.id === 'TIPA-1'), true);
});

// ── taskHiddenByGrouping / tasksVisibleUnderGrouping (C1460, TPT9662) ──
// The root board never draws an objective (is_objective) that has subtasks; its subtasks are the
// root cards. There is no project setting to turn that off.

const ids_ = rows => rows.map(t => t.id);

test('an objective with subtasks is never a card, and its subtasks are', () => {
  const parent = { id: 'C1', dbId: 1, isObjective: true, hasChildren: true };
  const child = { id: 'C2', dbId: 2, parentDbId: 1 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([parent, child], { drilldown: false })), ['C2']);
  // Order of the fetch does not matter: the child may arrive before its parent.
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([child, parent])), ['C2']);
});

test('a promoted split origin is hidden and each of its subtasks is a root card', () => {
  const origin = { id: 'TPT42', dbId: 42, isObjective: true, hasChildren: true };
  const children = [
    { id: 'TPT43', dbId: 43, parentDbId: 42 },
    { id: 'TPT44', dbId: 44, parentDbId: 42 },
  ];
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([origin, ...children], { drilldown: false })), ['TPT43', 'TPT44']);
});

test('an ordinary parent task (no is_objective flag) stays a card beside its subtasks', () => {
  // Its Start button and Subtasks N/M drill-in must stay on the board; only objectives are containers.
  const parent = { id: 'C1', dbId: 1, hasChildren: true };
  const child = { id: 'C2', dbId: 2, parentDbId: 1 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([parent, child])), ['C1', 'C2']);
});

test('an objective is recognised by its subtasks in the fetch even when its hasChildren flag is missing', () => {
  const parent = { id: 'C1', dbId: 1, isObjective: true };
  const child = { id: 'C2', dbId: 2, parentDbId: 1 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([parent, child])), ['C2']);
});

test('an objective whose subtasks are not in this fetch is still hidden (hasChildren says it has them)', () => {
  // The subtasks may belong to a teammate (an assignee-scoped fetch) or sit below the sprint
  // window's floor: the objective is still a container, never a card.
  const parent = { id: 'C1', dbId: 1, isObjective: true, hasChildren: true };
  const plain = { id: 'C2', dbId: 2 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([parent, plain])), ['C2']);
});

test('an orphan child (parent not in this fetch) stays visible', () => {
  // e.g. parent owned by a teammate and filtered out by assignee scoping, or fell out of the
  // sprint window — the child must not become unreachable.
  const child = { id: 'C2', dbId: 2, parentDbId: 999 };
  const root = { id: 'C3', dbId: 3 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([child, root])).sort(), ['C2', 'C3']);
});

test('a CHILDLESS objective stays a card (C1559 — web-created, subtasks not generated yet)', () => {
  const parent = { id: 'C1', dbId: 1, isObjective: true, hasChildren: false };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([parent])), ['C1']);
});

test('plain root tasks are unaffected', () => {
  const plain = { id: 'C2', dbId: 2 };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([plain])), ['C2']);
});

test('nested objectives: every objective with subtasks is hidden, only the leaf tasks are cards', () => {
  const a = { id: 'A', dbId: 1, isObjective: true, hasChildren: true };
  const b = { id: 'B', dbId: 2, parentDbId: 1, isObjective: true, hasChildren: true }; // child of A, itself an objective
  const c = { id: 'C', dbId: 3, parentDbId: 2 }; // child of B
  const d = { id: 'D', dbId: 4, parentDbId: 1 }; // second child of A
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([a, b, c, d])), ['C', 'D']);
});

test('a row naming itself as its parent is bad data, not a parent', () => {
  const loop = { id: 'L', dbId: 1, parentDbId: 1, isObjective: true };
  assert.deepEqual(ids_(tasksVisibleUnderGrouping([loop])), ['L']);
});

test('a parent cycle in bad data neither loops nor empties the board of its leaf tasks', () => {
  const rows = [
    { id: 'A', dbId: 1, parentDbId: 2, isObjective: true, hasChildren: true },
    { id: 'B', dbId: 2, parentDbId: 1, isObjective: true, hasChildren: true },
    { id: 'L', dbId: 3, parentDbId: 2 },
  ];
  assert.deepEqual(ids_(tasksVisibleUnderGrouping(rows)), ['L']);
});

test('drilldown: true returns every row untouched', () => {
  // Mirrors a real getChildren() payload — rows carry parentDbId even though this IS the
  // board being rendered (the drill-down board), so nothing may be filtered here, a child
  // that is itself an objective included.
  const rows = [
    { id: 'C2', dbId: 2, parentDbId: 1 },
    { id: 'C3', dbId: 3, parentDbId: 1, isObjective: true, hasChildren: true },
  ];
  assert.deepEqual(ids_(tasksVisibleUnderGrouping(rows, { drilldown: true })), ['C2', 'C3']);
});

test('tasksVisibleUnderGrouping: non-array input does not throw, returns []', () => {
  assert.deepEqual(tasksVisibleUnderGrouping(null), []);
  assert.deepEqual(tasksVisibleUnderGrouping(undefined, { drilldown: false }), []);
  assert.deepEqual(tasksVisibleUnderGrouping([null, { id: 'X' }, undefined]).length, 3, 'rows with no id/dbId are kept, never dropped');
});

test('taskHiddenByGrouping: one row at a time, with or without the fetch\'s parent test', () => {
  const objective = { id: 'C1', dbId: 1, isObjective: true, hasChildren: true };
  const leaf = { id: 'C2', dbId: 2, isObjective: true, parentDbId: 1 };
  assert.equal(taskHiddenByGrouping(objective), true);
  assert.equal(taskHiddenByGrouping(leaf), false, 'a childless objective is a card');
  assert.equal(taskHiddenByGrouping(leaf, { isParent: id => id === 2 }), true, 'the fetch\'s own parent test wins');
  assert.equal(taskHiddenByGrouping({ id: 'C3', dbId: 3, hasChildren: true }), false, 'only objectives are containers');
  assert.equal(taskHiddenByGrouping(objective, { drilldown: true }), false);
  assert.equal(taskHiddenByGrouping(null), false);
  assert.equal(taskHiddenByGrouping({ id: 'X', isObjective: true, hasChildren: true }), false, 'a row with no dbId is never hidden');
  // The old string parentId was a dead field (fromApi() never sets it): it hides nothing.
  assert.equal(taskHiddenByGrouping({ id: 'C4', dbId: 4, parentId: 'C1' }), false);
});

test('the root board and the Objectives filter agree on every objective that has subtasks', () => {
  // Each objective the dropdown lists is a container the root board does not draw, each leaf is a card,
  // and ticking an objective narrows the board to leaf rows the unfiltered board draws too.
  const rows = objectiveRows();
  const listed = new Set(objectiveFilterOptions(rows).map(o => o.dbId));
  const drawn = new Set(tasksVisibleUnderGrouping(rows).map(t => t.dbId));
  assert.ok(listed.size > 0);
  for (const dbId of listed) assert.equal(drawn.has(dbId), false, `objective ${dbId} must not be a card`);
  for (const t of rows) if (!listed.has(t.dbId)) assert.equal(drawn.has(t.dbId), true, `${t.id} must be a card`);
  const { scope } = resolveObjectiveFilter(rows, [1]);
  for (const dbId of scope) assert.equal(drawn.has(dbId), true);
});

test('the Objectives filter also lists an ordinary parent task, which the board keeps drawing', () => {
  // The dropdown offers every task with subtasks; only a flagged objective is a container the board
  // never draws, so a hand-built parent is both a filter option and a card.
  const rows = [
    { id: 'C1', dbId: 1, hasChildren: true, priority: 1, status: 'pending' },
    { id: 'C2', dbId: 2, parentDbId: 1, priority: 1, status: 'pending' },
  ];
  assert.deepEqual(objectiveFilterOptions(rows).map(o => o.dbId), [1]);
  assert.deepEqual(ids_(tasksVisibleUnderGrouping(rows)), ['C1', 'C2']);
});

// ── Objectives filter (TPT9661) ──
// Fixture: objective A (dbId 1) holds subtasks A1 (sprint 3, pending), A2 (sprint 1, completed) and a
// nested objective B (dbId 2); B holds B1 (sprint 2, pending) and B2 (backlog). Objective C (dbId 10)
// holds C1 (sprint 7, pending). P is a plain task with no parent.
const objectiveRows = () => [
  { id: 'TPT1', dbId: 1, title: 'Objective A', isObjective: true, hasChildren: true, priority: 0 },
  { id: 'TPT2', dbId: 2, parentDbId: 1, title: 'Nested B', isObjective: true, hasChildren: true, priority: 0 },
  { id: 'TPT3', dbId: 3, parentDbId: 1, title: 'A1', priority: 3, status: 'pending' },
  { id: 'TPT4', dbId: 4, parentDbId: 1, title: 'A2', priority: 1, status: 'completed' },
  { id: 'TPT5', dbId: 5, parentDbId: 2, title: 'B1', priority: 2, status: 'pending' },
  { id: 'TPT6', dbId: 6, parentDbId: 2, title: 'B2', priority: 0, status: 'pending' },
  { id: 'TPT10', dbId: 10, title: 'Objective C', isObjective: true, hasChildren: true, priority: 0 },
  { id: 'TPT11', dbId: 11, parentDbId: 10, title: 'C1', priority: 7, status: 'pending' },
  { id: 'TPT20', dbId: 20, title: 'P', priority: 4, status: 'pending' },
];
const ids = rows => rows.map(r => r.taskKey);

test('objectiveFilterOptions: lists every parent with its leaf tasks counted in ANY sprint, nested ones included', () => {
  const out = objectiveFilterOptions(objectiveRows());
  // A: A1 + A2 + B1 + B2 (the nested objective's tasks count towards the objective above it).
  assert.deepEqual(out.map(o => [o.taskKey, o.count, o.depth]), [
    ['TPT10', 1, 0], // newest top-level objective first
    ['TPT1', 4, 0],
    ['TPT2', 2, 1], // nested right under its parent
  ]);
  assert.equal(out.find(o => o.taskKey === 'TPT1').title, 'Objective A');
  assert.equal(out.find(o => o.taskKey === 'TPT1').dbId, 1);
});

test('objectiveFilterOptions: a plain task and a leaf are never offered as objectives', () => {
  assert.deepEqual(ids(objectiveFilterOptions(objectiveRows())).filter(k => ['TPT20', 'TPT3', 'TPT5'].includes(k)), []);
});

test('objectiveFilterOptions: counts only the tasks that pass the OTHER filters, an objective with none drops out', () => {
  const pending = t => t.status === 'pending';
  const out = objectiveFilterOptions(objectiveRows(), { matches: pending });
  assert.deepEqual(out.map(o => [o.taskKey, o.count]), [['TPT10', 1], ['TPT1', 3], ['TPT2', 2]]);
  const sprint3Only = t => t.priority === 3;
  assert.deepEqual(objectiveFilterOptions(objectiveRows(), { matches: sprint3Only }).map(o => [o.taskKey, o.count]), [['TPT1', 1]]);
  assert.deepEqual(objectiveFilterOptions(objectiveRows(), { matches: () => false }), []);
});

test('objectiveFilterOptions: matches() is asked about leaf tasks only, never about a parent', () => {
  const asked = [];
  objectiveFilterOptions(objectiveRows(), { matches: t => { asked.push(t.id); return true; } });
  assert.deepEqual(asked.sort(), ['TPT11', 'TPT20', 'TPT3', 'TPT4', 'TPT5', 'TPT6']);
});

test('objectiveFilterOptions: the active tab domain composes through matches() — Backlog counts only backlog tasks', () => {
  const rowsNow = objectiveRows();
  const backlog = new Set(tasksForActiveTab(rowsNow, { tab: 'backlog', sprintsEnabled: true }).map(t => t.dbId));
  const out = objectiveFilterOptions(rowsNow, { matches: t => backlog.has(t.dbId) });
  assert.deepEqual(out.map(o => [o.taskKey, o.count]), [['TPT1', 1], ['TPT2', 1]]); // B2 only
  const board = new Set(tasksForActiveTab(rowsNow, { tab: 'board', sprintsEnabled: true }).map(t => t.dbId));
  assert.deepEqual(objectiveFilterOptions(rowsNow, { matches: t => board.has(t.dbId) }).map(o => [o.taskKey, o.count]),
    [['TPT10', 1], ['TPT1', 3], ['TPT2', 1]]);
});

test('objectiveFilterOptions: a ticked objective with no matching task stays listed with (0) so it can be unticked', () => {
  const out = objectiveFilterOptions(objectiveRows(), { matches: t => t.dbId === 3, selected: new Set([10, 2]) });
  assert.deepEqual(out.map(o => [o.taskKey, o.count, o.depth]), [['TPT10', 0, 0], ['TPT1', 1, 0], ['TPT2', 0, 1]]);
});

test('objectiveFilterOptions: a selected id that is no parent row (leaf, plain task, unknown id) is not listed', () => {
  const out = objectiveFilterOptions(objectiveRows(), { matches: () => false, selected: [3, 20, 999, 'x'] });
  assert.deepEqual(out, []);
});

test('objectiveFilterOptions: depth counts LISTED ancestors — an unlisted parent leaves its nested objective top-level', () => {
  // Only B1 matches: A and B both list, B right under A.
  const out = objectiveFilterOptions(objectiveRows(), { matches: t => t.dbId === 5 });
  assert.deepEqual(out.map(o => [o.taskKey, o.depth]), [['TPT1', 0], ['TPT2', 1]]);
  // Selected-but-empty nested objective with an unlisted parent shows at depth 0.
  const lone = objectiveFilterOptions(objectiveRows(), { matches: () => false, selected: [2] });
  assert.deepEqual(lone.map(o => [o.taskKey, o.depth, o.count]), [['TPT2', 0, 0]]);
});

test('objectiveFilterOptions: siblings are newest first at every level', () => {
  const rowsNow = [
    { id: 'O1', dbId: 1, title: 'old', hasChildren: true },
    { id: 'O2', dbId: 2, title: 'new', hasChildren: true },
    { id: 'N1', dbId: 3, parentDbId: 1, title: 'n1', hasChildren: true },
    { id: 'N2', dbId: 4, parentDbId: 1, title: 'n2', hasChildren: true },
    { id: 'L1', dbId: 5, parentDbId: 3 }, { id: 'L2', dbId: 6, parentDbId: 4 }, { id: 'L3', dbId: 7, parentDbId: 2 },
  ];
  assert.deepEqual(ids(objectiveFilterOptions(rowsNow)), ['O2', 'O1', 'N2', 'N1']);
});

// ── Objectives dropdown rows while the board's fetch is windowed (TPT9699) ──

test('objectiveListRows: the snapshot, plus every board row it lacks (a parent batch created after it was loaded)', () => {
  const snapshot = objectiveRows();
  const batch = [
    { id: 'TPT30', dbId: 30, title: 'Fresh objective', isObjective: true, hasChildren: true, priority: 0 },
    { id: 'TPT31', dbId: 31, parentDbId: 30, title: 'F1', priority: 9, status: 'pending' },
    { id: 'TPT32', dbId: 32, parentDbId: 30, title: 'F2', priority: 9, status: 'pending' },
    { id: 'TPT33', dbId: 33, parentDbId: 30, title: 'F3', priority: 10, status: 'pending' },
  ];
  const board = [{ id: 'TPT20', dbId: 20, title: 'P', priority: 4, status: 'pending' }, ...batch];
  const rows = objectiveListRows(snapshot, board);
  assert.deepEqual(rows.map(t => t.id), [...snapshot.map(t => t.id), 'TPT30', 'TPT31', 'TPT32', 'TPT33']);
  // The new parent is a dropdown row at once, counting its three subtasks, with its key.
  const out = objectiveFilterOptions(rows);
  assert.deepEqual(out.find(o => o.taskKey === 'TPT30'), { dbId: 30, taskKey: 'TPT30', title: 'Fresh objective', count: 3, depth: 0 });
  // Without the board's rows the snapshot alone would have missed it: the bug this rule fixes.
  assert.equal(objectiveFilterOptions(snapshot).some(o => o.taskKey === 'TPT30'), false);
});

test('objectiveListRows: a row both hold keeps the snapshot copy, and is listed once', () => {
  const snapshot = [{ id: 'T1', dbId: 1, title: 'from the snapshot', hasChildren: true }, { id: 'T2', dbId: 2, parentDbId: 1 }];
  const board = [{ id: 'T1', dbId: 1, title: 'from the board', hasChildren: true }, { id: 'T3', dbId: 3 }];
  const rows = objectiveListRows(snapshot, board);
  assert.deepEqual(rows.map(t => [t.id, t.title]), [['T1', 'from the snapshot'], ['T2', undefined], ['T3', undefined]]);
});

test('objectiveListRows: reservation placeholders are never rows, from either side', () => {
  const snapshot = [{ id: 'T1', dbId: 1 }, { id: 'RES1', dbId: 2, isReservation: true }];
  const board = [{ id: 'RES2', dbId: 3, isReservation: true }, { id: 'T4', dbId: 4 }];
  assert.deepEqual(objectiveListRows(snapshot, board).map(t => t.id), ['T1', 'T4']);
});

test('objectiveListRows: returns a new list and changes neither input; bad input is an empty side', () => {
  const snapshot = [{ id: 'T1', dbId: 1 }];
  const board = [{ id: 'T2', dbId: 2 }];
  const before = JSON.stringify([snapshot, board]);
  const rows = objectiveListRows(snapshot, board);
  assert.notEqual(rows, snapshot);
  assert.notEqual(rows, board);
  assert.equal(JSON.stringify([snapshot, board]), before);
  assert.deepEqual(objectiveListRows(null, board).map(t => t.id), ['T2']);
  assert.deepEqual(objectiveListRows(snapshot, undefined).map(t => t.id), ['T1']);
  assert.deepEqual(objectiveListRows(undefined, null), []);
  assert.deepEqual(objectiveListRows([null, { id: 'T1' }], [null, { id: 'T1' }, undefined]).map(t => t.id), ['T1']);
});

test('objectiveFilterOptions: a title-less parent is listed by its key; bad input does not throw', () => {
  const out = objectiveFilterOptions([{ id: 'K1', dbId: 1, hasChildren: true }, { id: 'K2', dbId: 2, parentDbId: 1 }]);
  assert.deepEqual(out.map(o => [o.taskKey, o.title, o.count]), [['K1', 'K1', 1]]);
  assert.deepEqual(objectiveFilterOptions(null), []);
  assert.deepEqual(objectiveFilterOptions(undefined, { selected: [1] }), []);
  assert.deepEqual(objectiveFilterOptions([null, {}, { id: 'X' }]), []);
});

test('objectiveFilterOptions: a parent cycle in bad data neither loops nor loses the rows', () => {
  const cyc = [
    { id: 'A', dbId: 1, parentDbId: 2, hasChildren: true },
    { id: 'B', dbId: 2, parentDbId: 1, hasChildren: true },
    { id: 'L', dbId: 3, parentDbId: 2 },
  ];
  assert.deepEqual(objectiveFilterOptions(cyc).map(o => o.taskKey).sort(), ['A', 'B']);
  assert.equal(resolveObjectiveFilter(cyc, [1]).scope.has(3), true);
});

test('objectiveFilterOptions: a parent whose subtasks were not fetched (hasChildren only) is selectable but has no count', () => {
  const rowsNow = [{ id: 'P1', dbId: 1, title: 'Hidden kids', hasChildren: true }];
  assert.deepEqual(objectiveFilterOptions(rowsNow), []);
  assert.deepEqual(objectiveFilterOptions(rowsNow, { selected: [1] }).map(o => [o.taskKey, o.count]), [['P1', 0]]);
});

test('objectiveFilterOptions: an orphan whose parent row is not in the list contributes to no row', () => {
  // Teammate-owned parent filtered out by assignee scoping: its dbId has no row, so no option names it.
  assert.deepEqual(objectiveFilterOptions([{ id: 'C2', dbId: 2, parentDbId: 999 }]), []);
});

// ── resolveObjectiveFilter ──

test('resolveObjectiveFilter: scope is the leaf tasks beneath the ticked objectives at any depth', () => {
  const a = resolveObjectiveFilter(objectiveRows(), new Set([1]));
  assert.deepEqual([...a.ids], [1]);
  assert.deepEqual([...a.scope].sort((x, y) => x - y), [3, 4, 5, 6]); // not A itself, not the nested parent B
  const b = resolveObjectiveFilter(objectiveRows(), [2]);
  assert.deepEqual([...b.scope].sort((x, y) => x - y), [5, 6]);
});

test('resolveObjectiveFilter: several objectives are a union, a nested one ticked with its parent adds nothing twice', () => {
  const both = resolveObjectiveFilter(objectiveRows(), [1, 10]);
  assert.deepEqual([...both.scope].sort((x, y) => x - y), [3, 4, 5, 6, 11]);
  const nested = resolveObjectiveFilter(objectiveRows(), [1, 2]);
  assert.deepEqual([...nested.ids].sort(), [1, 2]);
  assert.deepEqual([...nested.scope].sort((x, y) => x - y), [3, 4, 5, 6]);
});

test('resolveObjectiveFilter: scope never holds a parent card, the ticked objective itself or an unrelated task', () => {
  const { scope } = resolveObjectiveFilter(objectiveRows(), [1]);
  for (const parent of [1, 2, 10]) assert.equal(scope.has(parent), false);
  assert.equal(scope.has(11), false);
  assert.equal(scope.has(20), false);
});

test('resolveObjectiveFilter: nothing ticked, or only ids with no parent row, is no filter at all (scope null)', () => {
  assert.equal(resolveObjectiveFilter(objectiveRows(), new Set()).scope, null);
  assert.equal(resolveObjectiveFilter(objectiveRows(), undefined).scope, null);
  assert.equal(resolveObjectiveFilter(objectiveRows(), [3, 20, 999]).scope, null); // leaf, plain task, unknown
  assert.deepEqual([...resolveObjectiveFilter(objectiveRows(), [3, 20, 999]).ids], []);
  // A stale id is dropped while a live one still filters.
  assert.deepEqual([...resolveObjectiveFilter(objectiveRows(), [999, 10]).scope], [11]);
});

test('resolveObjectiveFilter: a nested parent whose own subtasks are not in the list is not drawn as a card', () => {
  const rowsNow = [
    { id: 'A', dbId: 1, hasChildren: true },
    { id: 'B', dbId: 2, parentDbId: 1, hasChildren: true }, // subtasks not fetched
    { id: 'L', dbId: 3, parentDbId: 1 },
  ];
  assert.deepEqual([...resolveObjectiveFilter(rowsNow, [1]).scope], [3]);
});
