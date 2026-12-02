// Which of the project's configured Pi ("Other Model") rows can start a task. The provider list
// (server providers/registry.js listObjectiveProviders()) carries the pi entry's configured row
// ids as `configuredModels` and the subset whose PI_MODELS row sets `tools: false` as
// `toolLessModels`. A tool-less row still runs objective planning, but a task terminal never
// starts on it, so the task-start pickers — the launch modal (console-modal.js) and the agent
// pickers and bulk agent lists (task-board.js) — offer only the rest. No DOM, so it
// is unit-tested directly (pi-task-models.test.js).

import { EFFORT_LEVELS } from './constants.js';

// A task must explicitly name both picks. Accept board/draft and API field names.
export function piPickMissing(task) {
  const model = task?.piModel ?? task?.pi_model;
  const hasModel = typeof model === 'string' && !!model.trim();
  const hasEffort = EFFORT_LEVELS.includes(task?.effort);
  if (!hasModel) return hasEffort ? 'model' : 'both';
  return hasEffort ? null : 'effort';
}

export function piTaskPickError(task, translate) {
  if ((task?.agentAssignee ?? task?.agent_assignee) !== 'pi') return '';
  const missing = piPickMissing(task);
  return missing ? translate(`terminal.error.ESTART.pi_pick_${missing}`) : '';
}

function piEntry(providers) {
  return (Array.isArray(providers) ? providers : []).find((p) => p && p.id === 'pi') || null;
}

function idList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))];
}

// Task-capable configured model ids, in display order.
export function piTaskModelIds(providers) {
  const pi = piEntry(providers);
  if (!pi) return [];
  const toolLess = new Set(idList(pi.toolLessModels).map(id => id.toLowerCase()));
  const images = new Set(idList(pi.imageModels).map(id => id.toLowerCase()));
  // Match capability flags like the server, while retaining each full configured id.
  return idList(pi.configuredModels).filter((id) => images.has(id.toLowerCase()) || !toolLess.has(id.toLowerCase()));
}

// True only when the project has configured Pi rows and none of them can run a task: Pi can plan
// but not start a task. An empty or not-yet-loaded list says nothing, so it answers false and
// callers keep their existing fallbacks.
export function piOnlyToolLess(providers) {
  const pi = piEntry(providers);
  return !!pi && idList(pi.configuredModels).length > 0 && piTaskModelIds(providers).length === 0;
}

// Explain a saved model that no longer has an eligible row.
export function piTaskPinHint(providers, model, translate) {
  const pin = String(model || '').trim().toLowerCase();
  if (!pin || !idList(piEntry(providers)?.configuredModels).length) return '';
  const models = piTaskModelIds(providers);
  if (models.some(id => id.toLowerCase() === pin)) return '';
  return translate('agent.piModelUnavailable');
}
