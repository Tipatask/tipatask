// What the agent menu remembers between picks, kept per project in localStorage: the
// model last picked for each agent and the effort last picked — for Claude Code and Codex one
// level per agent, (TPT9581) for Pi one per Pi model. The Task
// Edit modal's Agent field and the bulk action bar's agent menu (task-board.js taskAgentMenu(),
// bulkEffortMenu()) and the task and project chat's Model fields (task-chat.js) open with their check
// marks on those picks, so the setup used last is one click away: agent and model rows save the
// model and effort their flyouts check. A task or project chat can also start at the remembered
// effort (task-chat.js sentEffort()). Task starts that choose an agent use taskStartPicks()
// to fill missing task fields from the same memory.
//
// Only an explicit pick is written (rememberAgentPick()): a model row or an effort level of a
// menu, a Pi row of a plain picker or of those
// dialogs (its model only), the New Task form's Model and Effort selects.
//
// Stored shape, one JSON object per project (agentPickStorageKey()):
//   { claude: { model: 'claude-opus-5-5', effort: 'max' },
//     codex:  { model: 'gpt-6-luna', effort: 'high' },
//     pi:     { model: 'openrouter/qwen/qwen3-coder',
//               efforts: { 'openrouter/qwen/qwen3-coder': 'high', 'deepseek/deepseek-r1': 'low' } } }
// `model` '' is the Task Edit menu's "Project default" row. A missing `effort` (a model missing
// from Pi's `efforts`) means there is no remembered level.

import { agentModelDefaults, agentModelOptions, systemEffortPick } from './constants.js';
import {
  AGENT_PICK_AGENTS, AGENT_PICK_EFFORT_AGENTS, AGENT_PICK_MODEL_EFFORT_AGENTS,
  agentPickOf, cleanEffort, cleanModel, normalizeAgentPicks, pickEffort, recordAgentPick,
} from '../agent-picks.mjs';
export {
  AGENT_PICK_AGENTS, AGENT_PICK_EFFORT_AGENTS, AGENT_PICK_MODEL_EFFORT_AGENTS,
  agentPickOf, normalizeAgentPicks, recordAgentPick,
};

export const AGENT_PICK_STORAGE_KEY = 'tipatask-agent-picks';
export const OBJECTIVE_PRESET_STORAGE_KEY = 'tipatask-objective-preset';

// What one agent's two flyouts check (renderAgentPicker() `menu.saved[agent]`), from the values
// of the task or staged change — which win — and the remembered picks, which fill in the rest.
//   rows        the model values the agent's flyout offers ('' = Project default)
//   current     the agent is the task's agent, or the staged one
//   model       the task's own model for the agent (null = Project default; undefined = none).
//               It is the checked model of the current agent, and of another agent when nothing
//               its flyout offers is remembered
//   effort      the task's or staged effort, if set
//   remembered  the agent's remembered picks, { model, effort } (lastAgentPick()); (TPT9581)
//               with `efforts`, a level per model (Pi), each model row checks its own
//   defaults    what a run uses with nothing picked, { model, effort }: the CLI's own
//               (agentModelDefaults()) for a task; (TPT9543) for a New Objective turn the
//               objective level (objectiveAgentMenu())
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
  const systemEffort = effortAgent ? systemEffortPick(agent, defaults?.effort) : undefined;
  const pickForModel = (pickedModel) => {
    if (!effortAgent) return { model: pickedModel, effort: undefined };
    const own = current && pickedModel === model ? effort : undefined;
    // 'inherit' is a staged menu choice. Persisted task levels are always concrete or absent.
    const level = own === 'inherit' ? own : pickEffort(own, remembered, pickedModel);
    return { model: pickedModel, effort: level ?? systemEffort };
  };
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
function windowProject(search = globalThis.location?.search || '') {
  try { return new URLSearchParams(search).get('projectPath') || ''; } catch { return ''; }
}

function projectStorageKey(key, search, projectPath) {
  const path = windowProject(search) || projectPath;
  return path ? `${key}:${path}` : key;
}

export function agentPickStorageKey(search) {
  return projectStorageKey(AGENT_PICK_STORAGE_KEY, search);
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

// Send full snapshots in pick order so a slow initial report cannot undo a later click.
// The local listener checks the URL hint against the authenticated window's project,
// including when a queued report outlives an in-place switch. Menus never wait for it.
let pendingReport = Promise.resolve();
export function reportAgentPicks(picks = readAgentPicks()) {
  const project = windowProject();
  if (!globalThis.window || (!project && window.electronAPI)) return;
  const query = project ? '?projectPath=' + encodeURIComponent(project) : '';
  pendingReport = pendingReport.then(async () => {
    const response = await fetch('/api/project/agent-picks' + query, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(picks), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
  }).catch(err => console.warn('[agent-picks] local report failed:', err.message));
  return pendingReport;
}

// lastAgentPick('codex') → { model, effort }: the model and effort last picked for the agent in
// this project (agentPickOf()). (TPT9581) lastAgentPick('pi', model) → the level remembered for
// that Pi model, with every Pi model's level in `efforts`. Read on
// every menu render, so a pick made in another window of the project shows too.
export function lastAgentPick(agent, model) {
  return agentPickOf(readAgentPicks(), agent, model);
}

// (TPT9581) The level a Pi run of `model` starts with when it is picked without one — a Pi
// button of the start dialog (console-modal.js openAgentSelectorModal()), of the card's assign
// dialog or of the bulk start dialog (task-board.js): the task's own saved level, as every other
// agent keeps it, else the level remembered for that model. Undefined when neither is known, so
// the level is picked in Task Edit's Agent menu.
export function piStartEffort(taskEffort, model) {
  return pickEffort(taskEffort, lastAgentPick('pi'), model);
}

// Choosing an agent for a start preserves the task's own model and effort independently.
// Pi buttons name an explicit model, while Claude Code and Codex offer an agent button
// and use its last available model. A configured project default stays inherited.
export function taskStartPicks(agent, task = {}, { piModel, projectModel } = {}) {
  if (!AGENT_PICK_AGENTS.includes(agent)) return { patch: {} };
  const modelField = `${agent}_model`;
  const taskModel = task[`${agent}Model`] || task[modelField] || null;
  const taskEffort = cleanEffort(task.effort);
  let model;
  let effort;
  if (agent === 'pi') {
    model = taskModel || piModel || null;
    effort = piStartEffort(taskEffort, model);
  } else {
    const defaults = agentModelDefaults(agent);
    const rows = ['', ...agentModelOptions(agent).map(row => row.value)];
    if (defaults?.model) rows.push(defaults.model);
    const { pick } = agentPickChecks({
      agent, rows, current: true, model: taskModel, effort: taskEffort,
      remembered: lastAgentPick(agent),
      defaults: projectModel ? { effort: defaults?.effort } : defaults,
    });
    model = pick.model;
    effort = taskEffort ?? pick.effort;
  }
  // The API uses null for native inheritance. Save the pair together when filling either field.
  const savedEffort = cleanEffort(effort);
  const patch = model === taskModel && savedEffort === taskEffort
    ? {} : { [modelField]: model, effort: savedEffort ?? null };
  return { model, effort: savedEffort, patch };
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
  void reportAgentPicks(next);
}

// New Objective has one preset per project. The effort belongs to the saved model.
const _unsavedObjectivePresets = new Map();

function normalizeObjectivePreset(raw) {
  const agent = raw?.agent;
  if (agent !== 'gemini' && !AGENT_PICK_AGENTS.includes(agent)) return null;
  const model = cleanModel(raw.model);
  if (!model) return null;
  const effort = raw.effort === 'inherit' && (agent === 'claude' || agent === 'codex')
    ? 'inherit'
    : AGENT_PICK_EFFORT_AGENTS.includes(agent) ? cleanEffort(raw.effort) ?? null : null;
  return { agent, model, effort };
}

export function readObjectivePreset(projectPath) {
  const key = projectStorageKey(OBJECTIVE_PRESET_STORAGE_KEY, undefined, projectPath);
  if (_unsavedObjectivePresets.has(key)) return _unsavedObjectivePresets.get(key);
  try {
    return normalizeObjectivePreset(JSON.parse(globalThis.localStorage.getItem(key)));
  } catch {
    return null;
  }
}

export function rememberObjectivePreset(selection, effort, projectPath) {
  const separator = selection.indexOf(':');
  if (separator < 0) return;
  const preset = normalizeObjectivePreset({ agent: selection.slice(0, separator), model: selection.slice(separator + 1), effort });
  if (!preset) return;
  const key = projectStorageKey(OBJECTIVE_PRESET_STORAGE_KEY, undefined, projectPath);
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(preset));
    _unsavedObjectivePresets.delete(key);
  } catch {
    _unsavedObjectivePresets.set(key, preset);
  }
}
