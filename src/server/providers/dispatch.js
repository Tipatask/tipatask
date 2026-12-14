'use strict';

// Provider dispatcher for objective-chat turns.
// Routes based on session.providerType (C1029: user-switchable per turn via the
// chat-model-selector — see applyModelSelection() below — not just frozen at creation).
// Falls back to config.OBJECTIVE_PROVIDER for any pre-existing sessions without the field.
// spec-chat sessions are always routed to Claude (no Gemini/Pi/Codex spec-chat support in v1).
// A session carrying a tool profile (task chat — providers/tool-profiles.js) only runs on a
// provider that can enforce that profile; anything else falls back to Claude.

const config = require('../config');
const { spawnObjectiveTurn, killPrewarm, killColdPrewarm } = require('../claude-session');
const { spawnGeminiTurn } = require('./gemini-session');
const { spawnPiTurn } = require('./pi-session');
const { spawnCodexTurn } = require('./codex-session');
const registry = require('./registry');
const { listTaskAgentStatuses } = require('../task-agent');
const { providerSupportsProfile } = require('./tool-profiles');
const { prepareObjectiveProposalContext } = require('../objective-proposal-status');
const { projectContextIdentity } = require('../api-credentials');

// Every turn either reaches a provider or fails visibly: a refused or failed turn sends
// `objective-error`, and a task/project chat also gets the `chat-ready` that ends its turn, so
// a waiting window never keeps showing a pending reply.
function failTurn(session, frame) {
  if (session.ws?.readyState !== 1) return;
  session.ws.send(JSON.stringify({ type: 'objective-error', tabId: session.tabId, ...frame }));
  if (session.type === 'taskChat') {
    session.ws.send(JSON.stringify({ type: 'chat-ready', tabId: session.tabId, turnIndex: (session.messages || []).length - 1 }));
  }
}

// A provider spawn that throws before it owns a process (prompt assembly, argv, env) ends the
// turn here instead of escaping into the WS handler, where nothing would ever answer it.
function failSpawn(session, taskId, err) {
  console.error(`[${session.type}] turn spawn failed for task ${taskId}: ${err && err.stack || err}`);
  session._spawning = false;
  // The throttle slot an objective turn was granted (C1031 early-return contract).
  if (session.type === 'objective') require('../objective-throttle').recordAbort(taskId);
  failTurn(session, { reason: 'spawn-error', provider: session.providerType || config.OBJECTIVE_PROVIDER,
    detail: String((err && err.message) || err).slice(0, 300) });
}

/**
 * Provider-agnostic objective-turn entry point.
 * Drop-in replacement for spawnObjectiveTurn(session, taskId) — same signature.
 */
function spawnTurn(session, taskId) {
  const identity = projectContextIdentity(session.projectPath);
  session._agentContextIdentity ??= identity;
  if (!checkTurnContext(session, taskId, identity)) return;
  // A chat resumed from history (ws-handlers.js resumeChatFromHistory) has no local transcript
  // to rebuild from (its `restored` messages are display-only): without the provider's session id a turn would silently start a new
  // conversation, so it is refused instead.
  const resumed = session._resumedHistory;
  if (resumed && resumed.provider === (session.providerType || config.OBJECTIVE_PROVIDER) && !providerSessionId(session)) {
    failTurn(session, { reason: 'history-unavailable', status: 410, historyId: resumed.historyId,
      detail: 'The saved session for this chat is no longer attached. Start a new chat.' });
    return;
  }
  if (session.type === 'objective' && session.backend) {
    if (session._spawning || session.proc) return;
    const epoch = session._epoch || 0;
    session._aborted = false;
    session._spawning = true;
    const preparing = prepareObjectiveProposalContext(session);
    const context = session._proposalContext;
    return preparing.then(() => {
      // Teardown/restart owns its throttle slot and replacement spawn state.
      if (session._closed || session._aborted || (session._epoch || 0) !== epoch
        || session._proposalContext !== context) return;
      session._spawning = false;
      if (!checkTurnContext(session, taskId)) return;
      return spawnGuarded(session, taskId);
    });
  }
  return spawnGuarded(session, taskId);
}

function checkTurnContext(session, taskId, identity = projectContextIdentity(session.projectPath)) {
  if (session._agentContextIdentity === identity) return true;
  if (session.type === 'objective') require('../objective-throttle').recordAbort(taskId);
  failTurn(session, { reason: 'project-context-changed', status: 409, detail: 'Project or account changed. Reopen the chat under its original project and account.' });
  return false;
}

function spawnGuarded(session, taskId) {
  try {
    return spawnPreparedTurn(session, taskId);
  } catch (err) {
    failSpawn(session, taskId, err);
    return undefined;
  }
}

function spawnPreparedTurn(session, taskId) {
  let provider = session.providerType || config.OBJECTIVE_PROVIDER;
  if (!providerSupportsProfile(session, provider)) {
    // Never run a fenced chat on a provider with no fence. Reachable only through a server
    // default (OBJECTIVE_PROVIDER) — applyModelSelection() rejects an explicit pick.
    console.warn(`[${session.type}] provider "${provider}" cannot enforce the ${session.toolProfile} tool profile — using claude for task ${taskId}`);
    provider = 'claude';
    session.providerType = 'claude';
    session.selectedModel = null;
    session.selectedEffort = null;
  }
  if (provider === 'gemini' && session.type !== 'specChat') {
    return spawnGeminiTurn(session, taskId);
  }
  if (provider === 'pi' && session.type !== 'specChat') {
    return spawnPiTurn(session, taskId);
  }
  if (provider === 'codex' && session.type !== 'specChat') {
    return spawnCodexTurn(session, taskId);
  }
  return spawnObjectiveTurn(session, taskId);
}

/**
 * Return the active session-id for the session's current provider.
 * Use instead of session.claudeSessionId in guards that must work for all providers —
 * i.e. any non-null value means "a prior turn exists and follow-up is valid."
 */
function providerSessionId(session) {
  const provider = session.providerType || config.OBJECTIVE_PROVIDER;
  return registry.getProviderSessionId(session, provider);
}

// Clear the CURRENT provider's session id (used by trimContext/maybeCompressHistory when
// forcing a fresh CLI session without a full provider switch).
function clearProviderSessionId(session) {
  const provider = session.providerType || config.OBJECTIVE_PROVIDER;
  registry.clearProviderSessionId(session, provider);
}

/**
 * Apply an incoming selection — `msg.model` ("provider:model") and the `msg.effort` sent beside
 * it — to a session, ahead of a start/chat/revise/restart spawn. Returns:
 *   { changed: false }                                           — no-op (absent/invalid/specChat, or nothing differs)
 *   { changed: true, providerChanged: bool, effortChanged: bool } — applied
 *   { error: 'provider-unavailable'|'turn-in-progress' }         — caller must reject the turn
 *
 * A stale or malformed client value never breaks an objective chat — it's treated as "keep
 * current." A task/project chat (tool profile) refuses it with `provider-unavailable` instead,
 * unless `ignoreUnknown` (a history resume, which checks the recorded model itself).
 *
 * The effort belongs to the selection it arrives with: an applied selection stores
 * session.selectedEffort = the level registry.parseSelection() accepts for that provider and
 * model, else null (the provider's default effort — so a selection without one runs as it did
 * before efforts existed). An unknown effort is dropped and logged; it never refuses a turn. With
 * no `raw` selection the effort is ignored too. An effort-only change keeps every provider session
 * id and the conversation: each CLI resumes its own session at the new level.
 */
async function applyModelSelection(session, raw, { taskId, ignoreUnknown = false, effort } = {}) {
  if (!session || session.type === 'specChat') return { changed: false };
  if (!raw) return { changed: false };
  // C1101 — project-scoped view so a project's saved "Other Model" (PI_MODEL) choice
  // validates instead of being rejected against the global PI_MODELS allowlist.
  const cfg = registry.configForProject(session.projectPath);
  if (!registry.isValidSelection(raw, cfg)) {
    // A task or project chat runs exactly the model it names: answering from another one would
    // hide the failure, so the turn is refused and the client shows its own "pick another model"
    // text. Objective chat keeps its current model, as below.
    if (session.toolProfile && !ignoreUnknown) {
      console.warn(`[${session.type}:model] refusing unknown selection "${raw}" for ${taskId}`);
      return { error: 'provider-unavailable' };
    }
    console.warn(`[objective:model] ignoring invalid selection "${raw}" for task ${taskId}`);
    return { changed: false };
  }
  const { providerId, model, effort: level = null } = registry.parseSelection(raw, effort);
  if (!providerSupportsProfile(session, providerId)) {
    const label = (registry.PROVIDER_META[providerId] && registry.PROVIDER_META[providerId].label) || providerId;
    return { error: 'provider-unavailable', reason: `${label} is not available in this chat` };
  }
  if (session.proc || session._spawning) return { error: 'turn-in-progress' };
  const selectionEpoch = (session._modelSelectionEpoch || 0) + 1;
  session._modelSelectionEpoch = selectionEpoch;

  // (C1136) isValidSelection() above only checks the model against cfg.PI_MODELS, which
  // (configForProject) is still deliberately unioned with the global env-default list for
  // back-compat — so a stale/crafted selection naming a global Pi default this project has
  // no key for would pass it. This is the real enforcement point: entry.selectable folds in
  // enabled (AVAILABLE_AGENTS) + CLI availability + has-any-configured-model.
  // (C1515) The membership check reads entry.allowedModels, not entry.models — for
  // claude/codex that's the wider live-∪-static allowlist (registry.js allowedModelIds()),
  // so a resumed session or sticky pick naming an id the live catalog has since dropped from
  // the DISPLAYED `models` list still gets accepted here, matching what isValidSelection()
  // already allows. For pi, allowedModels is just an alias for the same narrowed `models`
  // value (see registry.js), so the pi-narrowed-models case isValidSelection lets through
  // is still caught here exactly as before.
  // `providers.find` never returns undefined here (listObjectiveProviders always returns all
  // SELECTABLE_PROVIDERS), but the fallback stays defensive.
  const providers = registry.listObjectiveProviders(cfg, { statuses: await listTaskAgentStatuses(cfg) });
  if (session._modelSelectionEpoch !== selectionEpoch) return { changed: false };
  const entry = providers.find(p => p.id === providerId);
  const offered = !!entry && entry.selectable && entry.allowedModels.some(m => m === model);
  if (!offered) {
    const label = (entry && entry.label) || providerId;
    return { error: 'provider-unavailable', reason: (entry && entry.reason) || `${label} is not available for this project` };
  }

  if (session.proc || session._spawning) {
    return { error: 'turn-in-progress' };
  }

  if (!level && typeof effort === 'string' && effort.trim()) {
    console.warn(`[${session.type}:model] dropping unknown effort "${effort.trim().slice(0, 40)}" for ${providerId}:${model} (task ${taskId}) — the provider default applies`);
  }

  const currentProvider = session.providerType || config.OBJECTIVE_PROVIDER;
  const providerChanged = providerId !== currentProvider;
  const modelChanged = model !== session.selectedModel;
  const effortChanged = level !== (session.selectedEffort || null);
  if (!providerChanged && !modelChanged && !effortChanged) return { changed: false };

  session.providerType = providerId;
  session.selectedModel = model;
  session.selectedEffort = level;

  if (providerChanged) {
    session._providerSwitchPending = true;
    // An explicit switch leaves a resumed history entry behind: the new provider gets the
    // in-memory handoff and a native session (and history entry) of its own.
    session._resumedHistory = null;
    // Risk 10: any provider change nulls ALL provider session ids, so returning to a
    // provider used earlier in the same chat forces a fresh handoff instead of silently
    // --resume-ing a CLI history that's missing everything that happened in between.
    registry.clearAllProviderSessionIds(session);
    killPrewarm(taskId, 'provider-change');
    killColdPrewarm('provider-change');
  } else if (currentProvider === 'claude' && (modelChanged || effortChanged)) {
    // Model-only change within Claude keeps claudeSessionId by default (--resume still
    // valid — verified: Claude CLI accepts a different --model on a resumed session and
    // keeps prior context); the prewarm pool always needs invalidating since it was
    // spawned with the old model's (or effort's) argv. OBJECTIVE_MODEL_SWITCH_RESUME=false
    // is an escape hatch that routes model-only changes through the same full-transcript
    // handoff a provider switch uses, in case --resume+--model ever misbehaves for some
    // model pair. An effort change alone never does: --effort is a per-launch setting.
    const reason = modelChanged ? 'model-change' : 'effort-change';
    killPrewarm(taskId, reason);
    killColdPrewarm(reason);
    if (modelChanged && !config.OBJECTIVE_MODEL_SWITCH_RESUME) {
      session._providerSwitchPending = true;
      session._resumedHistory = null;
      registry.clearAllProviderSessionIds(session);
    }
  }
  // Codex and Pi keep no prewarm: their next turn resumes the same native session with the
  // new model or effort flags.

  return { changed: true, providerChanged, effortChanged };
}

module.exports = { spawnTurn, providerSessionId, clearProviderSessionId, applyModelSelection };
