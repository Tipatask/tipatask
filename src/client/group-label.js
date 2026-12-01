// C1235 — client twin of api/src/lib/task-group-labels.js. Per-project noun for board
// group containers (sprint/batch/etc), replacing hardcoded "Sprint" across the board.
//
// Sync-read / async-refresh split, same discipline as status-registry.js: most render
// paths (task-board.js, task-card.js, template.html) are synchronous and must stay that
// way. Module state seeded at load with DEFAULT_TASK_GROUP_LABEL, so the very first
// synchronous render — before loadGroupLabel() resolves — matches the migration's own
// column default ('Batches'). Callers kick off loadGroupLabel() (async) at fixed trigger
// points (template.html boot/project-switch); every other call site reads synchronously.
//
// Dependency-light on purpose: only imports i18n.js (dependency-free), api-client.js
// (already `typeof window !== 'undefined'`-guarded) and the server's pure task-key-format.js
// (dependency-free, the same import task-card.js makes). Keeps this importable under bare
// `node --test`.

import { t, tc } from './i18n.js';
import { api } from './api-client.js';
import { maxNumbersByPrefix, isTaskKeyLike, HUMAN_TASK_PREFIX } from '../server/task-key-format.js';
import { isAgentPermissionMode } from './permission-mode.js';

// Mirrors api/src/lib/task-group-labels.js exactly.
export const TASK_GROUP_LABELS = ['Sprints', 'Batches', 'Bags', 'Jars', 'Groups', 'Steps'];
export const DEFAULT_TASK_GROUP_LABEL = 'Batches';

// Stored value (English plural, e.g. 'Batches') -> i18n key stem used for group.<key>.*.
const LABEL_TO_KEY = {
  Sprints: 'sprint',
  Batches: 'batch',
  Bags: 'bag',
  Jars: 'jar',
  Groups: 'group',
  Steps: 'step',
};

let _label = DEFAULT_TASK_GROUP_LABEL;
// (C1332) Sprints (task group container) visibility — project.sprints_enabled. Lives here
// rather than a dedicated module: same settings bundle (api.project.settings()), same load
// triggers (boot + project switch) as the group label above, one fetch for both. Default
// true matches migration 054's column default and the server's fail-open contract.
let _sprintsEnabled = true;
// (C1558) Objective/parent-task grouping — project.use_objective_grouping. Same settings
// bundle/load-trigger reasoning as sprintsEnabled above. Read SYNCHRONOUSLY by
// objective-parent-task.js's shouldCreateObjectiveParent() (via chat-task-preview.js) and by
// utils.js's buildObjectivePrompt() — both must stay pure/sync, so this cached value (not an
// async re-fetch) is what they consult. Default true matches migration 059's column default.
let _objectiveGroupingEnabled = true;
// Board and List read the signed-in user's sprint order for this project synchronously.
// The settings response identifies the account and project to bind a queued pick to.
let _sprintSortOrder = 'asc';
let _sprintSortContext = '';
let _groupLabelRead = 0;
// (TPT9407) The board header's Oldest first / Newest first switch (saveSprintSortOrder()):
// _savedSprintSortOrder is the order the API last confirmed for this user and project — the one a failed
// save goes back to. Saves run one after another on _sprintSortOrderSaves, so the last pick is
// the one stored; _sprintSortOrderSeq numbers the picks so only the latest one may roll back;
// _sprintSortOrderPending counts saves not yet settled (loadGroupLabel() keeps the shown order
// while any is); _sprintSortOrderEpoch changes on a project switch, so a save started for one
// project never touches the next project's order or sends its request on that project's behalf.
let _savedSprintSortOrder = 'asc';
let _sprintSortOrderSaves = Promise.resolve();
let _sprintSortOrderSeq = 0;
let _sprintSortOrderPending = 0;
let _sprintSortOrderEpoch = 0;
// (TPT632) This project's CODING task-key prefix — project.task_prefix, already run through
// the server's resolveCodingPrefix(). Same settings bundle/load-trigger reasoning as the
// flags above. Read SYNCHRONOUSLY by nextTaskKeyGuess() below (the New Task Preview's id
// badge). Default 'C' matches the server's own legacy fallback.
const LEGACY_TASK_PREFIX = 'C';
let _taskPrefix = LEGACY_TASK_PREFIX;
// (TPT9063) Project-default agent permission mode — project.agent_permission_mode, reported by
// the settings bundle as `agentPermissionMode` (one of the five canonical modes, or null = "Not
// set", the legacy behaviour). Same settings bundle/load-trigger reasoning as the flags above.
// Read SYNCHRONOUSLY by card permission tips and task-board.js's active-session nav shields.
// Workflow settings refresh it on open and through setProjectPermissionMode() after a save.
// Null matches the migration's column default; navigation never fetches its own settings.
let _agentPermissionMode = null;

function _keyFor(label) {
  return LABEL_TO_KEY[label] || LABEL_TO_KEY[DEFAULT_TASK_GROUP_LABEL];
}

// Sets current label. Unknown/blank/null -> DEFAULT (never adopt an invalid value).
export function setGroupLabel(value) {
  _label = TASK_GROUP_LABELS.includes(value) ? value : DEFAULT_TASK_GROUP_LABEL;
}

export function getGroupLabel() {
  return _label;
}

// Project switch -> back to default until the new project's loadGroupLabel() resolves.
export function resetGroupLabel() {
  _groupLabelRead++;
  _label = DEFAULT_TASK_GROUP_LABEL;
  resetSprintsEnabled();
  resetObjectiveGroupingEnabled();
  resetSprintSortOrder();
  resetTaskPrefix();
  resetProjectPermissionMode();
}

// (TPT9063) Sets the project-default permission mode. Unknown/blank/null -> null ("Not set" —
// never adopt an invalid value).
export function setProjectPermissionMode(value) {
  _agentPermissionMode = isAgentPermissionMode(value) ? value : null;
}

export function projectPermissionMode() {
  return _agentPermissionMode;
}

export function resetProjectPermissionMode() {
  _agentPermissionMode = null;
}

// (C1332) Sets sprints_enabled. Unknown/null/undefined -> true (never adopt a falsy value
// that isn't an explicit false — mirrors setGroupLabel()'s "never adopt invalid" discipline).
export function setSprintsEnabled(value) {
  _sprintsEnabled = value !== false;
}

export function getSprintsEnabled() {
  return _sprintsEnabled;
}

// Project switch -> back to default (shown) until loadGroupLabel() resolves.
export function resetSprintsEnabled() {
  _sprintsEnabled = true;
}

// (C1558) Sets use_objective_grouping. Unknown/null/undefined -> true (never adopt a falsy
// value that isn't an explicit false — mirrors setSprintsEnabled()'s discipline).
export function setObjectiveGroupingEnabled(value) {
  _objectiveGroupingEnabled = value !== false;
}

export function getObjectiveGroupingEnabled() {
  return _objectiveGroupingEnabled;
}

// Project switch -> back to default (grouping on) until loadGroupLabel() resolves.
export function resetObjectiveGroupingEnabled() {
  _objectiveGroupingEnabled = true;
}

// (C1577) Sets sprint_sort_order. Only the literal 'desc' opts into the legacy
// highest-first board order; anything else (unknown/null/undefined/'asc') -> 'asc' —
// mirrors setSprintsEnabled()'s "never adopt invalid" discipline. (TPT9407) The value
// adopted here is the user's stored order (loadGroupLabel()), so it is also what a failed
// saveSprintSortOrder() rolls back to.
export function setSprintSortOrder(value) {
  _sprintSortOrder = _normalizeSprintSortOrder(value);
  _savedSprintSortOrder = _sprintSortOrder;
}

function _normalizeSprintSortOrder(value) {
  return value === 'desc' ? 'desc' : 'asc';
}

export function getSprintSortOrder() {
  return _sprintSortOrder;
}

// Project switch -> back to default (ascending) until loadGroupLabel() resolves. (TPT9407)
// Also detaches the previous project's board-switch saves: they settle without changing this
// project's order, one still queued never sends its request, and this project's first save
// does not wait behind them.
export function resetSprintSortOrder() {
  _sprintSortContext = '';
  _sprintSortOrder = 'asc';
  _savedSprintSortOrder = 'asc';
  _sprintSortOrderEpoch++;
  _sprintSortOrderPending = 0;
  _sprintSortOrderSaves = Promise.resolve();
}

// (TPT9407) The board header's Oldest first / Newest first switch. Shows `value` at once —
// getSprintSortOrder() returns it before this resolves, so the caller re-renders straight
// away — and saves it as this user's sprint_sort_order through the effective settings PATCH
// (api.project.update() -> PATCH /api/project or the api:project.update IPC ->
// backend.updateProject() -> the API's PATCH /settings). Saves run one after another, so the
// last pick is the one stored. When the latest pick's save fails, the order goes back to the
// one the API last confirmed and the result says `rolledBack` — the caller re-renders and
// shows the error. Never rejects. Resolves one of:
//   { ok: true, changed: false, order }                 `value` is already the shown order
//   { ok: true, changed: true, order }                  saved
//   { ok: false, rolledBack: true, order, error }       latest pick failed; `order` is the restored one
//   { ok: false, superseded: true, order, error }       failed, but a later pick is still on its way
//   { ok: true|false, stale: true, order }              a project switch happened meanwhile
export function saveSprintSortOrder(value) {
  const order = _normalizeSprintSortOrder(value);
  if (order === _sprintSortOrder) return Promise.resolve({ ok: true, changed: false, order });
  const epoch = _sprintSortOrderEpoch;
  const context = _sprintSortContext;
  const seq = ++_sprintSortOrderSeq;
  _sprintSortOrder = order;
  _sprintSortOrderPending++;
  const run = _sprintSortOrderSaves.then(async () => {
    if (epoch !== _sprintSortOrderEpoch) return { ok: false, stale: true, order: _sprintSortOrder };
    try {
      await api.project.update({ sprint_sort_order: order }, context);
      if (epoch !== _sprintSortOrderEpoch) return { ok: true, stale: true, order: _sprintSortOrder };
      _savedSprintSortOrder = order;
      return { ok: true, changed: true, order };
    } catch (error) {
      if (epoch !== _sprintSortOrderEpoch) return { ok: false, stale: true, order: _sprintSortOrder, error };
      if (seq !== _sprintSortOrderSeq) return { ok: false, superseded: true, order: _sprintSortOrder, error };
      _sprintSortOrder = _savedSprintSortOrder;
      return { ok: false, rolledBack: true, order: _sprintSortOrder, error };
    } finally {
      if (epoch === _sprintSortOrderEpoch) _sprintSortOrderPending--;
    }
  });
  _sprintSortOrderSaves = run;
  return run;
}

// (TPT632) Sets task_prefix. Adopts only a derived-prefix shape (2-8 capitals, what
// resolveCodingPrefix() accepts); anything else -> legacy 'C', mirroring setGroupLabel()'s
// "never adopt an invalid value" discipline.
export function setTaskPrefix(value) {
  _taskPrefix = typeof value === 'string' && /^[A-Z]{2,8}$/.test(value) ? value : LEGACY_TASK_PREFIX;
}

export function getTaskPrefix() {
  return _taskPrefix;
}

// Project switch -> back to legacy 'C' until loadGroupLabel() resolves.
export function resetTaskPrefix() {
  _taskPrefix = LEGACY_TASK_PREFIX;
}

// (TPT632) The New Task Preview's id badge: one past the highest key in `tasks` carrying
// this category's prefix — H for HUMAN, the project's own prefix for CODING. A display
// guess only: the board's task list is assignee-scoped and sprint-windowed, so the key the
// API allocates on save can be a later number. template.html's Confirm handler never sends
// it as the task key.
export function nextTaskKeyGuess(tasks, category) {
  const prefix = category === 'HUMAN' ? HUMAN_TASK_PREFIX : _taskPrefix;
  return `${prefix}${(maxNumbersByPrefix(tasks || []).get(prefix) ?? 0) + 1}`;
}

// (TPT659) The key the API would actually allocate for the next keyless create of `category`
// — api.project.nextTaskKey() (IPC in Electron, same-origin GET /api/project/next-task-key in
// browser), a read-only peek at the API's task_key_counters that nextTaskKeyGuess() above
// cannot see (deleted tasks, purged reservations, keys outside this board's window). Resolves
// a key-shaped string or null; never throws and never blocks — template.html's Preview handler
// shows the guess first and swaps in this answer when it arrives.
export async function fetchNextTaskKey(category) {
  try {
    const result = await api.project.nextTaskKey(category === 'HUMAN' ? 'HUMAN' : 'CODING');
    const key = result && result.taskKey;
    return isTaskKeyLike(key) ? key : null;
  } catch {
    return null;
  }
}

// Fetches this project's task_group_label + sprints_enabled + use_objective_grouping +
// sprint_sort_order + task_prefix + agent_permission_mode via api.project.settings() (IPC in
// Electron, same-origin GET /api/project/settings in browser — see ws-handlers.js). Never
// throws — a failed read falls back to every default (mirrors getProjectSettings()'s fail-open
// contract server-side). (TPT9407) While a board-switch save is unsettled the shown sprint
// order stays: a read racing that save can return the order it replaces, and the save's own
// outcome (kept or rolled back) is the one that counts.
export async function loadGroupLabel() {
  const read = ++_groupLabelRead;
  const pick = _sprintSortOrderSeq;
  const mayRefreshOrder = _sprintSortOrderPending === 0;
  try {
    const result = await api.project.settings();
    if (read !== _groupLabelRead) return _label;
    const context = result?.settingsContext || '';
    if (context !== _sprintSortContext) {
      resetSprintSortOrder();
      _sprintSortContext = context;
      setSprintSortOrder(result?.sprintSortOrder);
    } else if (mayRefreshOrder && pick === _sprintSortOrderSeq) {
      setSprintSortOrder(result?.sprintSortOrder);
    }
    setGroupLabel(result?.taskGroupLabel);
    setSprintsEnabled(result?.sprintsEnabled);
    setObjectiveGroupingEnabled(result?.useObjectiveGrouping);
    setTaskPrefix(result?.taskPrefix);
    setProjectPermissionMode(result?.agentPermissionMode);
  } catch {
    if (read !== _groupLabelRead) return _label;
    setGroupLabel(null); // -> DEFAULT
    setSprintsEnabled(null); // -> true
    setObjectiveGroupingEnabled(null); // -> true
    if (mayRefreshOrder && pick === _sprintSortOrderSeq) setSprintSortOrder(null); // -> 'asc'
    setTaskPrefix(null); // -> 'C'
    setProjectPermissionMode(null); // -> Not set
  }
  return _label;
}

// Singular noun in current locale, e.g. 'Batch' / 'Партія'.
export function groupNoun() {
  return t(`group.${_keyFor(_label)}.noun`);
}

// (C1271) Plural label for an arbitrary stored value, e.g. groupPluralFor('Bags') ->
// 'Bags' / 'Сумки'. Unlike the other helpers above (which read the *current* _label),
// this takes the label as an argument — the Settings modal's Group Tasks Into <select>
// renders an option for every enum value, not just the active one.
export function groupPluralFor(label) {
  return t(`group.${_keyFor(label)}.plural`);
}

// Noun + numeral, e.g. 'Batch 237' / 'Партія 237'. Composed rather than a dedicated key —
// mirrors the pre-existing board.sprint = 'Спринт {n}' pattern.
export function groupTitle(n) {
  return `${groupNoun()} ${n}`;
}

// 'New Batch (238)' / 'Нова партія (238)'.
export function groupNewLabel(n) {
  return t(`group.${_keyFor(_label)}.new`, { n });
}

// Plural-aware 'Show More (N earlier batches)'.
export function groupShowMore(n) {
  return tc(`group.${_keyFor(_label)}.showMore`, n);
}

// 'No tasks in this batch.' — To-Do tab empty-sprint message.
export function groupEmpty() {
  return t(`group.${_keyFor(_label)}.empty`);
}

// (C1259) 'Load Earlier Batches' — Show More button label when every already-fetched
// tier is already visible but the server-side sprint window (see task-board.js
// updateShowMoreButton()) says older sprints exist. No count: unlike groupShowMore(n),
// the size of the next window page isn't known until it's fetched.
export function groupLoadMore() {
  return t(`group.${_keyFor(_label)}.loadMore`);
}

// 'Priority / Batch' — New Task form field label.
export function groupPriorityFieldLabel() {
  return t('group.priorityFieldLabel', { label: groupNoun() });
}

// ── Boilerplate sprint-name detection (C1395) ──
//
// Every auto-created sprint row (sprint-assign.js's resolveAndAssign(), mcp/server.js's
// create_task/update_task dep-heal paths, cli/migrate-tasks.js) writes the literal English
// name `Sprint ${n}` — never the project's own noun, never localized. Pre-C1395,
// task-board.js's _tierTitleFor() treated ANY stored name as custom and rendered it
// verbatim, so a group whose row happened to exist (the common case) kept showing
// "Sprint 237" forever regardless of the project's task_group_label — only a
// never-materialized tier (post "Load Earlier") ever fell through to the real noun. A
// boilerplate name isn't a custom name: strip it and fall back to the live noun instead.
//
// Alternation covers the legacy literal 'Sprint' (what every writer above actually emits)
// plus all six English singular nouns and the current locale's own noun — defensive
// against a row named under a since-changed label, or (future-proofing only — no writer
// does this today) a localized auto-name.
const _escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let _boilerplateReCache = null;
let _boilerplateReNoun = null;
function _boilerplateNameRe() {
  const noun = groupNoun();
  if (_boilerplateReCache && _boilerplateReNoun === noun) return _boilerplateReCache;
  _boilerplateReNoun = noun;
  const nouns = new Set([
    'Sprint',
    ...Object.values(LABEL_TO_KEY).map((key) => key.charAt(0).toUpperCase() + key.slice(1)),
    noun,
  ]);
  const alt = [...nouns].map(_escapeRe).join('|');
  _boilerplateReCache = new RegExp(`^\\s*(?:${alt})\\s*#?\\s*(\\d+)\\s*$`, 'i');
  return _boilerplateReCache;
}

// True when `name` is exactly an auto-generated "<noun> <n>" name for THIS n — a genuinely
// custom name (including one that merely leads with the noun, e.g. "Sprint 5 — Auth
// revamp") or a mismatched number returns false. Consumed by task-board.js's
// _tierTitleFor() ahead of its existing lead-noun check (_tierTitleLeadRe).
export function isGeneratedGroupName(name, n) {
  if (!name) return false;
  const m = _boilerplateNameRe().exec(name);
  return !!m && Number(m[1]) === n;
}
