// What the agent menu remembers between picks, kept per project in localStorage: the
// model and effort last picked for each agent. The Task
// Edit modal's Agent field and the bulk action bar's agent menu (task-board.js taskAgentMenu(),
// bulkEffortMenu()) open with their check marks on those picks, so the setup used last is one
// click away: agent and model rows save the model and effort their flyouts check.
//
// Only an explicit pick is written (rememberAgentPick()): a model row or an effort level of a
// menu, a Pi row of a plain picker, the New Task form's Model and Effort selects.
//
// Stored shape, one JSON object per project (agentPickStorageKey()):
//   { claude: { model: 'claude-opus-5-5', effort: 'max' },
//     codex:  { model: 'gpt-6-luna', effort: 'high' },
//     pi:     { model: 'openrouter/qwen/qwen3-coder', effort: 'high' } }
// `model` '' is the Task Edit menu's "Project default" row. A missing `effort` means there is
// no remembered level.

import { EFFORT_LEVELS, systemEffortPick } from './constants.js';

export const AGENT_PICK_STORAGE_KEY = 'tipatask-agent-picks';

// The agents with models to pick, and those of them with an effort setting — the lists
// bulk-changes.js keeps as BULK_MODEL_FIELDS and BULK_EFFORT_AGENTS (agent-pick-memory.test.js
// holds the two files together).
export const AGENT_PICK_AGENTS = Object.freeze(['claude', 'codex', 'pi']);
export const AGENT_PICK_EFFORT_AGENTS = AGENT_PICK_AGENTS;

const MAX_MODEL_LENGTH = 200;

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// A model id as it is stored: trimmed, '' for Project default. Undefined for anything else.
function cleanModel(model) {
  if (typeof model !== 'string') return undefined;
  const id = model.trim();
  return id.length <= MAX_MODEL_LENGTH && id !== '__proto__' ? id : undefined;
}

function cleanEffort(effort) {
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
    if (AGENT_PICK_EFFORT_AGENTS.includes(agent)) {
      // Legacy entries stored a map keyed by model. Migrate only the last picked model's level.
      const legacy = entry.efforts;
      const legacyEffort = model !== undefined && isRecord(legacy) && Object.hasOwn(legacy, model)
        ? legacy[model] : undefined;
      const level = cleanEffort(Object.hasOwn(entry, 'effort') ? entry.effort : legacyEffort);
      if (level !== undefined) next.effort = level;
    }
    if (Object.keys(next).length) picks[agent] = next;
  }
  return picks;
}

// One pick recorded onto `picks`, as a new record: `model` (an id, or '' for Project default)
// becomes the agent's last model, and a level becomes its last effort.
export function recordAgentPick(picks, agent, { model, effort } = {}) {
  if (!AGENT_PICK_AGENTS.includes(agent)) return picks;
  const id = cleanModel(model);
  const level = AGENT_PICK_EFFORT_AGENTS.includes(agent) ? cleanEffort(effort) : undefined;
  const inherit = effort === 'inherit' && AGENT_PICK_EFFORT_AGENTS.includes(agent);
  if (id === undefined && level === undefined && !inherit) return picks;
  const next = normalizeAgentPicks(picks);
  const entry = { ...(next[agent] || {}) };
  if (id !== undefined) entry.model = id;
  if (inherit) delete entry.effort;
  else if (level !== undefined) entry.effort = level;
  next[agent] = entry;
  return next;
}

// What `picks` (a normalized record) remembers for `agent`, as lastAgentPick() returns it:
// `model` is its last picked model ('' for Project default) and `effort` its last picked level.
export function agentPickOf(picks, agent) {
  const entry = isRecord(picks) ? picks[agent] : null;
  return {
    model: typeof entry?.model === 'string' ? entry.model : undefined,
    effort: entry?.effort,
  };
}

// What one agent's two flyouts check (renderAgentPicker() `menu.saved[agent]`), from the values
// of the task or staged change — which win — and the remembered picks, which fill in the rest.
//   rows        the model values the agent's flyout offers ('' = Project default)
//   current     the agent is the task's agent, or the staged one
//   model       the task's own model for the agent (null = Project default; undefined = none).
//               It is the checked model of the current agent, and of another agent when nothing
//               its flyout offers is remembered
//   effort      the task's or staged effort, if set
//   remembered  the agent's remembered picks, { model, effort } (lastAgentPick())
//   effortAgent false for an agent without an effort setting
// Returns an agent row's `pick` and `modelPicks` keyed by the flyout's model values. Each pick
// contains both model and effort. An explicit task or staged effort applies to its own model.
// Without a remembered effort, use the reported system effort. Older registries omit defaults.
export function agentPickChecks({ agent, rows = [], current = false, model, effort, remembered, defaults, effortAgent = true } = {}) {
  const offered = (Array.isArray(rows) ? rows : []).map(row => String(row ?? ''));
  const last = typeof remembered?.model === 'string' ? remembered.model : undefined;
  const useMemory = !current || (effortAgent && !model);
  let checked = model;
  if (useMemory && last !== undefined && offered.includes(last)) checked = last || null;
  else if (!model && defaults?.model && offered.includes(defaults.model)) checked = defaults.model;
  const ownEffort = effortAgent && current ? (effort === 'inherit' ? effort : cleanEffort(effort)) : undefined;
  const fallbackEffort = effortAgent
    ? cleanEffort(remembered?.effort) ?? systemEffortPick(agent, defaults?.effort)
    : undefined;
  const pickForModel = (pickedModel) => ({
    model: pickedModel,
    effort: (pickedModel === model ? ownEffort : undefined) ?? fallbackEffort,
  });
  const pick = pickForModel(checked);
  return {
    pick,
    modelPicks: Object.fromEntries(offered.map(value => {
      const rowModel = value || null;
      return [value, rowModel === checked ? pick : pickForModel(rowModel)];
    })),
  };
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

// lastAgentPick('codex') → { model, effort }: the model and effort last picked for the agent in
// this project (agentPickOf()). Read on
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
