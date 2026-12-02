// (TPT9498) What the agent menu remembers between picks, kept per project in localStorage: the
// model last picked for each agent, and the effort last picked for each of its models. The Task
// Edit modal's Agent field and the bulk action bar's agent menu (task-board.js taskAgentMenu(),
// bulkEffortMenu()) open with their check marks on those picks, so the setup used last is one
// click away: a model row saves its model with the effort its levels check.
//
// Only an explicit pick is written (rememberAgentPick()): a model row or an effort level of a
// menu, a Pi row of a plain picker, the New Task form's Model and Effort selects. A value a task
// merely kept is never written, so a model nobody picked an effort for has none remembered.
//
// Stored shape, one JSON object per project (agentPickStorageKey()):
//   { claude: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'max', '': null } },
//     codex:  { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } },
//     pi:     { model: 'openrouter/qwen/qwen3-coder' } }
// `model` '' is the Task Edit menu's "Project default" row, and so is the '' key of `efforts`; an
// `efforts` value null is Agent default. A missing key means nothing was picked yet, which is
// neither of the two.

import { EFFORT_LEVELS } from './constants.js';

export const AGENT_PICK_STORAGE_KEY = 'tipatask-agent-picks';

// The agents with models to pick, and those of them with an effort setting — the lists
// bulk-changes.js keeps as BULK_MODEL_FIELDS and BULK_EFFORT_AGENTS (agent-pick-memory.test.js
// holds the two files together).
export const AGENT_PICK_AGENTS = Object.freeze(['claude', 'codex', 'pi']);
export const AGENT_PICK_EFFORT_AGENTS = Object.freeze(['claude', 'codex']);

const MAX_MODEL_LENGTH = 200;
// One agent's models with a remembered effort; the oldest picks give way past it.
const MAX_EFFORT_MODELS = 64;

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// A model id as it is stored: trimmed, '' for Project default. Undefined for anything else.
function cleanModel(model) {
  if (typeof model !== 'string') return undefined;
  const id = model.trim();
  return id.length <= MAX_MODEL_LENGTH && id !== '__proto__' ? id : undefined;
}

// An effort as it is stored: a level, or null for Agent default (also written ''). Undefined for
// no effort at all and for a level nobody offers.
function cleanEffort(effort) {
  if (effort === null || effort === '') return null;
  if (typeof effort !== 'string') return undefined;
  const level = effort.trim().toLowerCase();
  return EFFORT_LEVELS.includes(level) ? level : undefined;
}

// Whatever was stored → the shape above, every field checked on its own: a damaged or foreign
// value loses only itself.
export function normalizeAgentPicks(raw) {
  const picks = {};
  if (!isRecord(raw)) return picks;
  for (const agent of AGENT_PICK_AGENTS) {
    const entry = raw[agent];
    if (!isRecord(entry)) continue;
    const next = {};
    const model = cleanModel(entry.model);
    if (model !== undefined) next.model = model;
    if (AGENT_PICK_EFFORT_AGENTS.includes(agent) && isRecord(entry.efforts)) {
      const efforts = {};
      for (const [id, value] of Object.entries(entry.efforts).slice(-MAX_EFFORT_MODELS)) {
        const key = cleanModel(id);
        const level = cleanEffort(value);
        if (key !== undefined && level !== undefined) efforts[key] = level;
      }
      if (Object.keys(efforts).length) next.efforts = efforts;
    }
    if (Object.keys(next).length) picks[agent] = next;
  }
  return picks;
}

// One pick recorded onto `picks`, as a new record: `model` (an id, or '' for Project default)
// becomes the agent's last model, and `effort` (a level, or null for Agent default) the last
// effort of that model — of the agent's default model ('') when the pick names none. An agent
// without models, a pick that names neither, or values nobody offers return `picks` itself.
export function recordAgentPick(picks, agent, { model, effort } = {}) {
  if (!AGENT_PICK_AGENTS.includes(agent)) return picks;
  const id = cleanModel(model);
  const level = AGENT_PICK_EFFORT_AGENTS.includes(agent) && effort !== undefined ? cleanEffort(effort) : undefined;
  if (id === undefined && level === undefined) return picks;
  const next = normalizeAgentPicks(picks);
  const entry = { ...(next[agent] || {}) };
  if (id !== undefined) entry.model = id;
  if (level !== undefined) {
    const key = id ?? '';
    const efforts = { ...(entry.efforts || {}) };
    delete efforts[key]; // written again below: the latest pick is the last key
    efforts[key] = level;
    const keys = Object.keys(efforts);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_EFFORT_MODELS))) delete efforts[old];
    entry.efforts = efforts;
  }
  next[agent] = entry;
  return next;
}

// What `picks` (a normalized record) remembers for `agent`, as lastAgentPick() returns it:
// `model` is its last picked model — undefined when none, '' for Project default — and `efforts`
// maps each of its models to the effort last picked for it (null = Agent default); a model with
// no key has none remembered.
export function agentPickOf(picks, agent) {
  const entry = isRecord(picks) ? picks[agent] : null;
  return {
    model: typeof entry?.model === 'string' ? entry.model : undefined,
    efforts: { ...(isRecord(entry?.efforts) ? entry.efforts : {}) },
  };
}

// What one agent's two flyouts check (renderAgentPicker() `menu.saved[agent]`), from the values
// of the task or staged change — which win — and the remembered picks, which fill in the rest.
//   rows        the model values the agent's flyout offers ('' = Project default)
//   current     the agent is the task's agent, or the staged one
//   model       the task's own model for the agent (null = Project default; undefined = none).
//               It is the checked model of the current agent, and of another agent when nothing
//               its flyout offers is remembered
//   effort      the effort a model pick keeps: the task's, or the staged one (null = Agent
//               default; undefined = none, every task keeps its own)
//   remembered  the agent's remembered picks, { model, efforts } (lastAgentPick())
//   effortAgent false for an agent without an effort setting (Pi)
// Returns { model, effort, efforts }: `model` is the checked model, `efforts` maps a model value
// to the level checked under it, and a model it leaves out checks `effort`. Under the current
// agent's own model that is the own effort, when there is one; under every other model the
// effort last picked for it. So each check names what a click on its row saves.
export function agentPickChecks({ rows = [], current = false, model, effort, remembered, effortAgent = true } = {}) {
  const offered = (Array.isArray(rows) ? rows : []).map(row => String(row ?? ''));
  const last = typeof remembered?.model === 'string' ? remembered.model : undefined;
  const checked = !current && last !== undefined && offered.includes(last) ? (last || null) : model;
  if (!effortAgent) return { model: checked };
  const lastEfforts = isRecord(remembered?.efforts) ? remembered.efforts : {};
  const own = current && model !== undefined && effort !== undefined ? (model || '') : null;
  const efforts = {};
  for (const row of offered) {
    if (row !== own && Object.hasOwn(lastEfforts, row)) efforts[row] = lastEfforts[row];
  }
  return { model: checked, effort, efforts };
}

// ── Window state ───────────────────────────────────────────────────────────────────────────

// One entry per project window, like the brand accents (brand-accents.js): Electron loads
// todo.html?projectPath=<dir> and keeps the query current across in-window project switches;
// browser mode has no path and one entry.
export function agentPickStorageKey(search = globalThis.location?.search || '') {
  let project = '';
  try { project = new URLSearchParams(search).get('projectPath') || ''; } catch { /* malformed */ }
  return project ? `${AGENT_PICK_STORAGE_KEY}:${project}` : AGENT_PICK_STORAGE_KEY;
}

// Picks whose write to localStorage failed (storage full, or none in this window), by storage
// key: they stay remembered until the window closes. A write that lands drops its entry.
const _unsavedPicks = new Map();

// Every remembered pick of this project, normalized. A damaged entry reads as nothing remembered.
function readAgentPicks() {
  const key = agentPickStorageKey();
  if (_unsavedPicks.has(key)) return _unsavedPicks.get(key); // newer than whatever storage holds
  let raw = null;
  try { raw = globalThis.localStorage.getItem(key); } catch { /* storage unavailable */ }
  if (raw) {
    try { return normalizeAgentPicks(JSON.parse(raw)); } catch { /* damaged entry */ }
  }
  return {};
}

// lastAgentPick('codex') → { model, efforts }: the model last picked for the agent in this
// project, and for each of its models the effort last picked for it (agentPickOf()). Read on
// every menu render, so a pick made in another window of the project shows too.
export function lastAgentPick(agent) {
  return agentPickOf(readAgentPicks(), agent);
}

// Writes one explicit pick (recordAgentPick()): rememberAgentPick('codex', { model }) for a
// model row, { model, effort } for an effort level of that row. Never throws: storage that
// refuses the write keeps the pick for this window only.
export function rememberAgentPick(agent, pick) {
  const before = readAgentPicks();
  const next = recordAgentPick(before, agent, pick);
  if (next === before) return;
  const key = agentPickStorageKey();
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(next));
    _unsavedPicks.delete(key);
  } catch {
    _unsavedPicks.set(key, next);
  }
}
