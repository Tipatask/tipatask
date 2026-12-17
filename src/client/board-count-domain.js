// ── Board filter-count domain (C1442) ──
// Pure helpers deciding which fetched rows the ACTIVE tab can actually render, so faceted
// filter counts (computeStatusCounts/computeAssigneeCounts in task-board.js) never promise a
// match the board can't draw. No DOM/network here, same idiom as board-filter-prefs.js/
// dep-graph.js/status-registry.js, so this is unit-testable in isolation.
//
// Bug this fixes: the sprint-grouped Board/List/To-Do tabs drop backlog (no-sprint,
// priority===0) tasks entirely — they only ever appear on the Backlog tab (or inline, sorted
// last, on the flat board when sprints_enabled is off). Before C1442 the People/Status filter
// counts were computed over every fetched row regardless of tab, so a backlog-only task (e.g.
// the sole Unassigned task in a project) could show "Unassigned (1)" on the Board tab while
// the board itself had nowhere to put it — ticking the filter then rendered an empty board
// with no explanation. See tt-task-board.md § Filter Count Domain (C1442).

// ── Null sprint / backlog task predicate ──
// Moved here (was task-board.js) so it's shared, without a DOM-heavy import, by both the
// tier-building code in template.html and the count-domain helper below.
export function taskHasNullSprint(t) {
  const p = t?.priority;
  return t?.sprint_id === null || t?.sprintId === null || (p !== undefined && p !== '' && Number(p) === 0);
}

// tasks: fetched rows (already assignee/window-scoped upstream).
// opts.tab: state.activeTab. opts.sprintsEnabled: getSprintsEnabled().
// Returns the subset of `tasks` the given tab's render actually draws — the domain faceted
// filter counts must be computed over.
export function tasksForActiveTab(tasks, { tab, sprintsEnabled } = {}) {
  const src = Array.isArray(tasks) ? tasks : [];
  if (tab === 'backlog') return src.filter(taskHasNullSprint);
  if (tab === 'board' && !sprintsEnabled) return src; // flat board merges backlog in, sorted last
  if (tab === 'board' || tab === 'list' || tab === 'todo') return src.filter(t => !taskHasNullSprint(t));
  return src; // new_task/objective/etc — no board render, no domain narrowing to apply
}

// ── Objective cards (C1460, TPT9233, TPT9662) ──
// The root board never draws an objective (is_objective) that has subtasks. Such an objective is a
// container: what the board draws are its subtasks, each a root card in its own sprint, and the
// objective itself is reached through the Objectives filter (below), which lists every parent. An
// objective with NO subtasks is always a card (a web-created one before its subtasks are
// generated, C1559), and so is an ordinary parent task — one without the is_objective flag, whose
// Start button and `Subtasks N/M` drill-in stay on the board. There is no project setting for any
// of this. The web board applies the same rule (api/web/src/lib/board-window.js boardRootRows()).
//
// "Has subtasks" is objectiveHierarchy()'s isParent() below — the one definition the Objectives
// filter shares: a row of the SAME fetch names the task as its parent, or `hasChildren` says so
// (the API's children_count, C1340, which also covers subtasks this fetch left out: an
// assignee-scoped fetch, the sprint window's floor). Nested objectives collapse the same way —
// each has subtasks, so each is hidden, and only the leaf tasks are drawn.

// t: one fetched row. opts.drilldown: state.subtaskStack.length > 0. opts.isParent: the isParent()
// of objectiveHierarchy() over the same fetch; without it the row's own `hasChildren` decides.
export function taskHiddenByGrouping(t, { drilldown, isParent } = {}) {
  // getChildren() rows carry parentDbId too (fromApi()) — a subtask drill-down board is never filtered.
  if (drilldown || !t || t.dbId == null || !t.isObjective) return false;
  return isParent ? isParent(t.dbId) : !!t.hasChildren;
}

// tasks: fetched rows (root-board fetch OR a drill-down's getChildren() rows).
// opts.drilldown: state.subtaskStack.length > 0. The drill-down board is one parent's children, so
// nothing is hidden there, a child that is itself an objective included.
export function tasksVisibleUnderGrouping(tasks, { drilldown } = {}) {
  const src = Array.isArray(tasks) ? tasks : [];
  if (drilldown) return src;
  const { isParent } = objectiveHierarchy(src);
  return src.filter(t => !taskHiddenByGrouping(t, { isParent }));
}

// ── Objectives filter (TPT9661) ──
// A parent task is an "objective" here: any task with subtasks, whether or not it carries the
// is_objective flag (a parent built by hand has none). The Objectives filter narrows the root board
// to the subtasks of the objectives the user ticked, in any sprint, nested objectives included.
// What it draws are the LEAF tasks of the ticked objectives' subtrees — tasks with no subtasks of
// their own. A parent task is the container the filter looks inside, never a card in it.
//
// Everything below is a pure function of the fetched rows (dbId, parentDbId, hasChildren, id,
// title). The rows must be the board's full-window list: a windowed one omits older sprints, so
// an objective whose tasks all sit there would be missing (task-board.js asks for the full list
// the moment the filter is used, template.html § Objectives filter source).

// Rows by dbId, the subtasks present under each parent, and the leaf test every function below
// shares. `hasChildren` (the API's children_count, C1340) covers a parent whose subtasks the fetch
// did not return (an assignee-scoped fetch, a window floor), so such a row is never taken for a leaf.
function objectiveHierarchy(tasks) {
  const rows = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (t && t.dbId != null) rows.set(t.dbId, t);
  }
  const children = new Map();
  for (const t of rows.values()) {
    if (t.parentDbId == null || t.parentDbId === t.dbId) continue;
    const siblings = children.get(t.parentDbId);
    if (siblings) siblings.push(t);
    else children.set(t.parentDbId, [t]);
  }
  const isParent = id => children.has(id) || !!rows.get(id)?.hasChildren;
  return { rows, children, isParent, isLeaf: t => !isParent(t.dbId) };
}

// The ids of `selected` (a Set or array of dbIds) that name a parent row present in `tasks`, and
// the dbIds of the leaf tasks beneath them at any depth. `scope` is null while no selected id
// qualifies — a stale or foreign id filters nothing instead of emptying the board.
export function resolveObjectiveFilter(tasks, selected) {
  const picked = [...(selected || [])];
  if (picked.length === 0) return { ids: new Set(), scope: null };
  const { rows, children, isParent, isLeaf } = objectiveHierarchy(tasks);
  const ids = new Set(picked.filter(id => rows.has(id) && isParent(id)));
  if (ids.size === 0) return { ids, scope: null };
  const scope = new Set();
  const seen = new Set();
  const stack = [...ids];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue; // a parent cycle in bad data must not loop
    seen.add(id);
    for (const child of children.get(id) || []) {
      if (isLeaf(child)) scope.add(child.dbId);
      else stack.push(child.dbId);
    }
  }
  return { ids, scope };
}

// The rows the Objectives dropdown lists from while the board's own fetch is windowed (TPT9699).
//   fullRows  — the full-window snapshot loaded when the dropdown was opened: every sprint's rows,
//     as of that load, patched in place by every task event since.
//   boardRows — the rows the board in view holds: the sprint window, as of its last fetch.
// A task created after the snapshot was loaded — an objective saved with its subtasks — is in the
// board's rows and not in the snapshot, so the list is the snapshot plus every board row it lacks. A
// row both hold keeps the snapshot's copy: events patch it in place, and the next loading of a
// snapshot that an event marked stale replaces every copy at once. Reservation placeholders ("New
// task", C1017) are never rows. Returns a new array; neither input is changed.
export function objectiveListRows(fullRows, boardRows) {
  const full = (Array.isArray(fullRows) ? fullRows : []).filter(t => t && !t.isReservation);
  const known = new Set(full.map(t => t.id));
  const added = (Array.isArray(boardRows) ? boardRows : []).filter(t => t && !t.isReservation && !known.has(t.id));
  return added.length > 0 ? [...full, ...added] : full;
}

// The Objectives dropdown's rows, from the board's full-window rows.
//   opts.matches(task) — whether a leaf task passes every OTHER filter (status, people, tags,
//     search, the active tab's sprint domain); omitted = every task does.
//   opts.selected      — the ticked objective dbIds. A ticked objective stays listed with (0) when
//     the other filters leave it nothing, so it can still be unticked.
// An objective is listed with the number of its leaf tasks that pass `matches`, counted at any
// depth: a nested objective's tasks count towards each objective above it. Objectives with no
// matching task are left out. Order: depth-first, newest objective first among siblings, a nested
// objective right under its parent. Returns [{ dbId, taskKey, title, count, depth }].
export function objectiveFilterOptions(tasks, { matches, selected } = {}) {
  const { rows, isParent, isLeaf } = objectiveHierarchy(tasks);
  const counts = new Map();
  for (const t of rows.values()) {
    if (!isLeaf(t) || (typeof matches === 'function' && !matches(t))) continue;
    const seen = new Set([t.dbId]);
    for (let up = rows.get(t.parentDbId); up && !seen.has(up.dbId); up = rows.get(up.parentDbId)) {
      seen.add(up.dbId);
      counts.set(up.dbId, (counts.get(up.dbId) || 0) + 1);
    }
  }
  const listed = new Set(counts.keys());
  for (const id of selected || []) {
    if (rows.has(id) && isParent(id)) listed.add(id);
  }
  // The nearest listed ancestor is an option's visual parent; one with none is a top-level row.
  const under = new Map();
  const top = [];
  for (const id of listed) {
    const seen = new Set([id]);
    let up = rows.get(rows.get(id).parentDbId);
    while (up && !listed.has(up.dbId) && !seen.has(up.dbId)) {
      seen.add(up.dbId);
      up = rows.get(up.parentDbId);
    }
    const parentId = up && listed.has(up.dbId) && !seen.has(up.dbId) ? up.dbId : null;
    if (parentId == null) top.push(id);
    else if (under.has(parentId)) under.get(parentId).push(id);
    else under.set(parentId, [id]);
  }
  const newestFirst = (a, b) => Number(b) - Number(a);
  const out = [];
  const emitted = new Set();
  const emit = (id, depth) => {
    if (emitted.has(id)) return;
    emitted.add(id);
    const t = rows.get(id);
    out.push({ dbId: id, taskKey: t.id, title: t.title || t.id, count: counts.get(id) || 0, depth });
    for (const child of (under.get(id) || []).sort(newestFirst)) emit(child, depth + 1);
  };
  for (const id of top.sort(newestFirst)) emit(id, 0);
  // Rows of a parent cycle (bad data) have no top-level ancestor: list them rather than lose them.
  for (const id of [...listed].sort(newestFirst)) emit(id, 0);
  return out;
}
