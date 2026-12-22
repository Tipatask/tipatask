// Shared by the window's agent picker and the local server's chained starts.
// Task levels mirror the API's writable EFFORT_LEVELS. A CLI default is not a saved pick.
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'max']);

// The agents with models to pick, and those of them with an effort setting — the lists
// bulk-changes.js keeps as BULK_MODEL_FIELDS and BULK_EFFORT_AGENTS (agent-pick-memory.test.js
// holds the two files together).
export const AGENT_PICK_AGENTS = Object.freeze(['claude', 'codex', 'pi']);
export const AGENT_PICK_EFFORT_AGENTS = AGENT_PICK_AGENTS;
// (TPT9581) The agents whose effort is remembered per model. Pi's rows are separate models,
// often from different providers, so a level picked for one says nothing about another; Claude
// Code and Codex keep one level per agent (TPT9499).
export const AGENT_PICK_MODEL_EFFORT_AGENTS = Object.freeze(['pi']);

const MAX_MODEL_LENGTH = 200;
// One agent's models with a remembered level; the oldest give way past it.
const MAX_EFFORT_MODELS = 64;

const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// A model id as it is stored: trimmed, '' for Project default. Undefined for anything else.
export function cleanModel(model) {
  if (typeof model !== 'string') return undefined;
  const id = model.trim();
  return id.length <= MAX_MODEL_LENGTH && id !== '__proto__' ? id : undefined;
}

export function cleanEffort(effort) {
  if (typeof effort !== 'string') return undefined;
  const level = effort.trim().toLowerCase();
  return EFFORT_LEVELS.includes(level) ? level : undefined;
}

// (TPT9581) A stored map of model id → level, every entry checked on its own and the newest
// MAX_EFFORT_MODELS kept. An empty id names no model, so it keeps no level.
function cleanModelEfforts(raw) {
  const efforts = {};
  if (!isRecord(raw)) return efforts;
  for (const [key, value] of Object.entries(raw).slice(-MAX_EFFORT_MODELS)) {
    const id = cleanModel(key);
    const level = cleanEffort(value);
    if (id && level !== undefined) efforts[id] = level;
  }
  return efforts;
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
    if (AGENT_PICK_MODEL_EFFORT_AGENTS.includes(agent)) {
      // (TPT9581) One level per model. An entry from before kept one `effort` for the agent:
      // it was picked with the model picked last, so it becomes that model's level.
      const efforts = cleanModelEfforts(entry.efforts);
      const legacy = Object.hasOwn(entry, 'effort') ? cleanEffort(entry.effort) : undefined;
      if (model && legacy !== undefined && !Object.hasOwn(efforts, model)) efforts[model] = legacy;
      if (Object.keys(efforts).length) next.efforts = efforts;
    } else if (AGENT_PICK_EFFORT_AGENTS.includes(agent)) {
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
// becomes the agent's last model, and a level becomes its last effort — (TPT9581) for Pi the
// level of the pick's model, else of the agent's last model; a Pi level with no model to keep it
// under is dropped.
export function recordAgentPick(picks, agent, { model, effort } = {}) {
  if (!AGENT_PICK_AGENTS.includes(agent)) return picks;
  const id = cleanModel(model);
  const level = AGENT_PICK_EFFORT_AGENTS.includes(agent) ? cleanEffort(effort) : undefined;
  const inherit = effort === 'inherit' && AGENT_PICK_EFFORT_AGENTS.includes(agent);
  if (id === undefined && level === undefined && !inherit) return picks;
  const next = normalizeAgentPicks(picks);
  const entry = { ...(next[agent] || {}) };
  if (AGENT_PICK_MODEL_EFFORT_AGENTS.includes(agent)) {
    const key = id !== undefined ? id : entry.model;
    if (id === undefined && !key) return picks;
    if (id !== undefined) entry.model = id;
    if (key && (inherit || level !== undefined)) {
      const efforts = { ...(entry.efforts || {}) };
      delete efforts[key]; // written again below: the latest pick is the last key
      if (!inherit) efforts[key] = level;
      const keys = Object.keys(efforts);
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_EFFORT_MODELS))) delete efforts[old];
      if (Object.keys(efforts).length) entry.efforts = efforts;
      else delete entry.efforts;
    }
  } else {
    if (id !== undefined) entry.model = id;
    if (inherit) delete entry.effort;
    else if (level !== undefined) entry.effort = level;
  }
  next[agent] = entry;
  return next;
}

// What `picks` (a normalized record) remembers for `agent`, as lastAgentPick() returns it:
// `model` is its last picked model ('' for Project default) and `effort` its last picked level.
// (TPT9581) For Pi `effort` is the level remembered for `model` — the last picked model when
// `model` is left out — and `efforts` maps every model with a remembered level to it.
export function agentPickOf(picks, agent, model) {
  const entry = isRecord(picks) ? picks[agent] : null;
  const last = typeof entry?.model === 'string' ? entry.model : undefined;
  if (!AGENT_PICK_MODEL_EFFORT_AGENTS.includes(agent)) return { model: last, effort: entry?.effort };
  const efforts = isRecord(entry?.efforts) ? { ...entry.efforts } : {};
  const key = model === undefined ? last : model;
  return { model: last, effort: pickEffort(undefined, { efforts }, key), efforts };
}

// Effort for one model row or a start whose agent and model are already fixed.
// Pi's map takes precedence over its last model's single convenience value.
export function pickEffort(taskEffort, remembered, model) {
  const saved = cleanEffort(taskEffort);
  if (saved) return saved;
  const levels = remembered?.efforts;
  if (!isRecord(levels)) return cleanEffort(remembered?.effort);
  const key = cleanModel(model);
  return key && Object.hasOwn(levels, key) ? cleanEffort(levels[key]) : undefined;
}
