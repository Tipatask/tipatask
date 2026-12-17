// (TPT9659) Every dependency chain keeps one palette color for good, saved per project in
// localStorage.
//
// A chain is every task linked by dependencies, in either direction and through any number of
// steps: a connected part of buildDepGraph() output read as an undirected graph. A dependency key
// the list does not hold (a closed task outside the board window, a teammate's task) is a member
// too, so two tasks that depend on it are linked through it. A task with no link is no chain and
// has no chain color.
//
// assignChainColors() keeps the colors:
// - A chain seen for the first time takes the least-used CHAIN_COLORS entry: the one the fewest
//   chains of the graph hold, the earlier entry on a tie. New chains are colored in the order of
//   their smallest task key (compareTaskKeys()), so the order of the input never matters.
// - Chains that join keep the color assigned earliest; a task new to a chain takes its color.
// - The parts of a split chain keep the color they had, and so does a task left without a link,
//   for when it joins a chain again.
// - Nothing else changes a color: not a reload, a filter or a sort. The board colors new chains
//   only from the whole project's task list (assignProjectChainColors()), so a chain is never
//   colored from a part of itself.
//
// Stored shape, one JSON object per project (chainColorStorageKey()):
//   { v: 1, next: 14, chains: [{ seq: 3, color: 0, tasks: ['tpt12', 'tpt13'] }, …] }
// `seq` numbers the colors in the order they were assigned (lower = earlier). `color` is an index
// into CHAIN_COLORS, which is why that list only ever grows at its end. Task keys are lowercased,
// as buildDepGraph() keys them. Storage that refuses the write keeps the colors for this window.

import { CHAIN_COLORS } from './constants.js';
import { buildDepGraph } from './dep-graph.js';

export const CHAIN_COLOR_STORAGE_KEY = 'tipatask-chain-colors';
const STATE_VERSION = 1;
// Task keys kept across all stored chains. Past it, the oldest colors that no chain of the
// assigned graph holds give way.
export const MAX_STORED_CHAIN_TASKS = 20000;

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isDigit = (code) => code >= 48 && code <= 57;

// One entry per project window, like the remembered agent picks (agent-pick-memory.js): Electron
// loads todo.html?projectPath=<dir> and keeps the query current across in-window project
// switches; browser mode has no path and one entry.
export function chainColorStorageKey(search = globalThis.location?.search || '') {
  let project = '';
  try { project = new URLSearchParams(search).get('projectPath') || ''; } catch { /* malformed */ }
  return project ? `${CHAIN_COLOR_STORAGE_KEY}:${project}` : CHAIN_COLOR_STORAGE_KEY;
}

// Task keys in reading order: digit runs compare as numbers ('tpt9' before 'tpt10'), everything
// else by code unit, and keys that differ only in leading zeros by code unit. Plain string work,
// so the order is the same in every runtime.
export function compareTaskKeys(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.charCodeAt(i);
    const cb = b.charCodeAt(j);
    if (isDigit(ca) && isDigit(cb)) {
      let endA = i; while (endA < a.length && isDigit(a.charCodeAt(endA))) endA++;
      let endB = j; while (endB < b.length && isDigit(b.charCodeAt(endB))) endB++;
      let startA = i; while (startA < endA - 1 && a.charCodeAt(startA) === 48) startA++;
      let startB = j; while (startB < endB - 1 && b.charCodeAt(startB) === 48) startB++;
      if (endA - startA !== endB - startB) return (endA - startA) - (endB - startB);
      for (let k = 0; k < endA - startA; k++) {
        const diff = a.charCodeAt(startA + k) - b.charCodeAt(startB + k);
        if (diff) return diff;
      }
      i = endA;
      j = endB;
    } else {
      if (ca !== cb) return ca - cb;
      i++;
      j++;
    }
  }
  const rest = (a.length - i) - (b.length - j);
  if (rest) return rest;
  return a < b ? -1 : a > b ? 1 : 0;
}

// The chains of `input` (buildDepGraph() output, or the task list to build it from): each one
// { first, keys }, `first` its smallest key, chains ordered by it. `keys` are lowercased and in
// no particular order.
function groupChains(input) {
  const graph = input instanceof Map ? input : buildDepGraph(input);
  const index = new Map();
  const keys = [];
  const parent = [];
  const nodeOf = (raw) => {
    if (raw === null || raw === undefined) return -1;
    const key = String(raw).toLowerCase();
    if (!key) return -1;
    let node = index.get(key);
    if (node === undefined) {
      node = keys.length;
      index.set(key, node);
      keys.push(key);
      parent.push(node);
    }
    return node;
  };
  const find = (node) => {
    while (parent[node] !== node) {
      parent[node] = parent[parent[node]];
      node = parent[node];
    }
    return node;
  };
  for (const [task, deps] of graph) {
    const a = nodeOf(task);
    if (a < 0 || !Array.isArray(deps)) continue;
    for (const dep of deps) {
      const b = nodeOf(dep);
      if (b < 0 || b === a) continue;
      const rootA = find(a);
      const rootB = find(b);
      if (rootA !== rootB) parent[Math.max(rootA, rootB)] = Math.min(rootA, rootB);
    }
  }
  const groups = new Map();
  for (let node = 0; node < keys.length; node++) {
    const root = find(node);
    const group = groups.get(root);
    if (group) group.push(keys[node]);
    else groups.set(root, [keys[node]]);
  }
  const chains = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue; // a task with no link, or linked only to itself
    let first = members[0];
    for (const key of members) if (compareTaskKeys(key, first) < 0) first = key;
    chains.push({ first, keys: members });
  }
  chains.sort((x, y) => compareTaskKeys(x.first, y.first));
  return chains;
}

// The chains of `input` as lists of lowercased task keys, each in compareTaskKeys() order and
// ordered by its first key.
export function findChains(input) {
  return groupChains(input).map(chain => [...chain.keys].sort(compareTaskKeys));
}

// Whatever was stored → { next, chains: [{ seq, color, tasks: Set }] } ordered by seq. Each record
// is checked on its own, so a damaged or foreign value loses only itself; a key held by two
// records stays with the earlier one.
export function normalizeChainState(raw, paletteSize = CHAIN_COLORS.length) {
  const state = { next: 1, chains: [] };
  if (!isRecord(raw) || raw.v !== STATE_VERSION || !Array.isArray(raw.chains)) return state;
  const records = raw.chains
    .filter(record => isRecord(record)
      && Number.isSafeInteger(record.seq) && record.seq > 0
      && Number.isInteger(record.color) && record.color >= 0 && record.color < paletteSize
      && Array.isArray(record.tasks))
    .sort((x, y) => x.seq - y.seq);
  const seqs = new Set();
  const seen = new Set();
  let last = 0;
  for (const record of records) {
    if (seqs.has(record.seq)) continue;
    seqs.add(record.seq);
    const tasks = new Set();
    for (const task of record.tasks) {
      if (typeof task !== 'string' || !task) continue;
      const key = task.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      tasks.add(key);
    }
    if (!tasks.size) continue;
    state.chains.push({ seq: record.seq, color: record.color, tasks });
    last = record.seq;
  }
  const next = Number.isSafeInteger(raw.next) && raw.next > 0 ? raw.next : 1;
  state.next = Math.max(next, last + 1);
  return state;
}

function serializeChainState(state) {
  return JSON.stringify({
    v: STATE_VERSION,
    next: state.next,
    chains: [...state.chains]
      .sort((x, y) => x.seq - y.seq)
      .map(record => ({ seq: record.seq, color: record.color, tasks: [...record.tasks].sort() })),
  });
}

// ── Window state ───────────────────────────────────────────────────────────────────────────

// Stored text whose write failed (storage full, or none in this window), by storage key: newer
// than whatever storage holds, it stands until the window closes. A write that lands drops it.
const _unsaved = new Map();
// The last assignment of this window: { storageKey, colors, chainOf } (chainColorOf()).
let _last = null;

function defaultStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function readStoredText(storage, key) {
  if (_unsaved.has(key)) return _unsaved.get(key);
  try {
    const text = storage ? storage.getItem(key) : null;
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

function writeStoredText(storage, key, text) {
  try {
    if (!storage) throw new Error('no storage');
    storage.setItem(key, text);
    _unsaved.delete(key);
  } catch {
    _unsaved.set(key, text);
  }
}

// Colors every chain of `input` (buildDepGraph() output, or the task list to build it from) by
// the rules above and saves them. Returns a Map of lowercased task key → color for every task of
// a colored chain, dependency keys the list does not hold included. Never throws.
// Options: `create: false` colors only chains that hold a colored task — joins and new members
// still apply, a chain with no colored task stays uncolored and nothing new is numbered; for
// tests, `storage` (default localStorage; null keeps the colors for this window), `storageKey`
// (default chainColorStorageKey()) and `palette` (default CHAIN_COLORS).
export function assignChainColors(input, options = {}) {
  const palette = Array.isArray(options.palette) && options.palette.length ? options.palette : CHAIN_COLORS;
  const storage = Object.hasOwn(options, 'storage') ? options.storage : defaultStorage();
  const storageKey = options.storageKey || chainColorStorageKey();
  const create = options.create !== false;
  const chains = groupChains(input);
  const saved = readStoredText(storage, storageKey);
  let raw = null;
  if (saved) {
    try { raw = JSON.parse(saved); } catch { /* damaged entry: start over */ }
  }
  const state = normalizeChainState(raw, palette.length);

  const recordOf = new Map();
  for (const record of state.chains) for (const key of record.tasks) recordOf.set(key, record);
  const usage = palette.map(() => 0);
  const colors = new Map();
  const chainOf = new Map();
  const held = new Set();
  const claim = (record, keys) => {
    for (const key of keys) {
      const had = recordOf.get(key);
      if (had !== record) {
        had?.tasks.delete(key);
        record.tasks.add(key);
        recordOf.set(key, record);
      }
      colors.set(key, palette[record.color]);
      chainOf.set(key, keys);
    }
    usage[record.color]++;
    held.add(record);
  };

  // Known chains first, so the usage counts are complete before a new chain picks. Chains are
  // disjoint: a claim moves only its own keys, so no claim changes what a later chain finds.
  const fresh = [];
  for (const chain of chains) {
    let keep = null;
    for (const key of chain.keys) {
      const record = recordOf.get(key);
      if (record && (!keep || record.seq < keep.seq)) keep = record;
    }
    if (keep) claim(keep, chain.keys);
    else if (create) fresh.push(chain);
  }
  for (const chain of fresh) {
    let color = 0;
    for (let i = 1; i < usage.length; i++) if (usage[i] < usage[color]) color = i;
    const record = { seq: state.next++, color, tasks: new Set() };
    state.chains.push(record);
    claim(record, chain.keys);
  }

  state.chains = state.chains.filter(record => record.tasks.size);
  let total = 0;
  for (const record of state.chains) total += record.tasks.size;
  if (total > MAX_STORED_CHAIN_TASKS) {
    const dropped = new Set();
    for (const record of [...state.chains].sort((x, y) => x.seq - y.seq)) {
      if (total <= MAX_STORED_CHAIN_TASKS) break;
      if (held.has(record)) continue;
      dropped.add(record);
      total -= record.tasks.size;
    }
    state.chains = state.chains.filter(record => !dropped.has(record));
  }

  if (saved !== null || state.chains.length) {
    const text = serializeChainState(state);
    if (text !== saved) writeStoredText(storage, storageKey, text);
  }
  _last = { storageKey, colors, chainOf };
  return colors;
}

// The board's call (task-board.js syncChainColors()). `projectTasks` is the project task list —
// every assignee, sprint and status — or null while it has not loaded; `boardTasks` the rows the
// board fetched, which can be newer. They are read as one graph: a link either one holds counts.
// Until the project list has loaded, only chains that already have a color are colored: the board
// shows part of the project (a filter, the sprint window, another assignee's tasks), and a chain
// colored from a part could meet the rest of itself later and have to change color.
export function assignProjectChainColors(projectTasks, boardTasks, options = {}) {
  const graph = new Map();
  for (const list of [projectTasks, boardTasks]) {
    if (!Array.isArray(list)) continue;
    for (const [key, deps] of buildDepGraph(list.filter(row => row && !row.isReservation))) {
      const had = graph.get(key);
      graph.set(key, had ? [...new Set([...had, ...deps])] : deps);
    }
  }
  return assignChainColors(graph, { ...options, create: Array.isArray(projectTasks) && options.create !== false });
}

// The color of `taskId`'s chain from this window's last assignment for the current project, or
// null: a task with no link, or a chain not colored yet. Case-insensitive, like the stored keys.
export function chainColorOf(taskId, { storageKey = chainColorStorageKey() } = {}) {
  if (!_last || _last.storageKey !== storageKey || taskId === null || taskId === undefined) return null;
  return _last.colors.get(String(taskId).toLowerCase()) ?? null;
}

// Every lowercased task key of `taskId`'s colored chain in the same assignment, `taskId`
// included, or [] — dependency keys no list held included, so two cards linked through a task
// the board does not show are found as one chain.
export function chainMembersOf(taskId, { storageKey = chainColorStorageKey() } = {}) {
  if (!_last || _last.storageKey !== storageKey || taskId === null || taskId === undefined) return [];
  return [...(_last.chainOf.get(String(taskId).toLowerCase()) || [])];
}

export function _resetChainColorsForTest() {
  _unsaved.clear();
  _last = null;
}
