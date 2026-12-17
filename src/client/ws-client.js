// ── WebSocket shared helpers ──
import state from './state.js';
import { forgetQueuedStart } from './queued-start-rollback.js';
import { liveModeState } from './permission-mode.js';

// One IPC bridge per renderer. Socket owners subscribe independently, including
// retained terminals whose viewport listeners are detached while minimized.
export function onSystemResume(cb) {
  document.addEventListener('tiptask:system-resume', cb);
  return () => document.removeEventListener('tiptask:system-resume', cb);
}

if (typeof window !== 'undefined') {
  window.electronAPI?.onSystemResume?.(() => {
    document.dispatchEvent(new Event('tiptask:system-resume'));
  });
}

export function buildWsUrl(taskId, extraParams) {
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let url = `${wsProto}//${location.host}/?taskId=${encodeURIComponent(taskId)}`;
  // Forward per-project context so the WS handler can scope chat-draft reads.
  const projectPath = new URLSearchParams(location.search).get('projectPath');
  if (projectPath) url += `&projectPath=${encodeURIComponent(projectPath)}`;
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      url += `&${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    }
  }
  return url;
}

export function wsSend(ws, type, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, ...payload }));
  }
}

// Task descriptions and verbatim handoffs can exceed the HTTP upgrade's header limit
// after URL encoding. Only the launch options belong in the handshake.
export function buildTerminalWsUrl(taskId, { prompt, ...options } = {}) {
  if (prompt) options.startTerminal = '1';
  return buildWsUrl(taskId, options);
}

export function sendTerminalPrompt(ws, prompt) {
  if (prompt) wsSend(ws, 'terminal-start', { prompt });
}

export function startTerminalSession(taskId, extraParams, opts = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(buildTerminalWsUrl(taskId, extraParams));
    ws.onopen = () => sendTerminalPrompt(ws, extraParams?.prompt);
    let settled = false;
    let sawConfig = false;
    let terminalState = null;
    const timeout = setTimeout(() => finish(false), opts.timeoutMs || 15000);

    function finish(ok, message = null) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      resolve({ ok, message });
    }

    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'config') {
        sawConfig = true;
        if (terminalState) finish(true, terminalState);
      } else if (msg.type === 'terminal-state') {
        forgetQueuedStart(taskId);
        terminalState = msg;
        if (sawConfig) finish(true, msg);
      } else if (msg.type === 'session-queued') {
        // (TPT444) The server accepted the start and parked it in its start queue (no free slot
        // right now). That is a successful start from Play All's point of view — closing the
        // socket is fine, the server starts the session itself when a slot frees.
        finish(true, msg);
      } else if (msg.type === 'error' || msg.type === 'session-ended') {
        finish(false, msg);
      }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

export function terminateTaskSession(taskId, opts = {}) {
  return new Promise((resolve) => {
    const useExistingWs = opts.useExistingWs === true && opts.ws && opts.ws.readyState === WebSocket.OPEN;
    const ownedWs = !useExistingWs;
    const ws = ownedWs ? new WebSocket(buildWsUrl(taskId, { terminate: '1' })) : opts.ws;
    let settled = false;
    let killSent = false;
    const timeout = setTimeout(() => finish(false), opts.timeoutMs || 5000);

    function cleanup() {
      clearTimeout(timeout);
      if (ws.removeEventListener) {
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('open', onOpen);
      }
      if (ownedWs && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      }
    }

    function finish(ok, message = null) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok, message });
    }

    function sendKill() {
      if (killSent || ws.readyState !== WebSocket.OPEN) return;
      killSent = true;
      ws.send(JSON.stringify({ type: 'kill' }));
    }

    function onOpen() {
      if (!ownedWs) sendKill();
    }

    function onMessage(event) {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'session-ended' && (!msg.taskId || msg.taskId === taskId)) finish(true, msg);
      else if (msg.type === 'error') finish(false, msg);
    }

    function onError() {
      finish(false);
    }

    function onClose() {
      if (killSent) finish(false);
    }

    if (ws.addEventListener) {
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      ws.addEventListener('open', onOpen);
    } else {
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
      ws.onopen = onOpen;
    }

    if (!ownedWs && ws.readyState === WebSocket.OPEN) sendKill();
  });
}

// One-shot control for the active-sessions rail. The server handles this before terminal
// reattachment, so a visible modal keeps its socket and the action never spawns a session.
export function resumePausedTaskSession(taskId) {
  return new Promise((resolve) => {
    const ws = new WebSocket(buildWsUrl(taskId, { resumePaused: '1' }));
    let done = false;
    const timeout = setTimeout(() => finish(false), 5000);
    function finish(ok) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      resolve(ok);
    }
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'resume-paused-result') finish(msg.ok === true);
        else if (msg.type === 'error') finish(false);
      } catch { finish(false); }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

// (C1463) Objective tab close — teardown of every running terminal session under an
// objective's whole descendant tree, gated server-side by a fresh, unscoped, role-derived
// "every descendant closed" check (see ws-handlers.js's terminateChildren connect branch;
// never trust the client's own cosmetic tab tick for this decision — see objective-tabs.js's
// isObjectiveTabDone() doc comment). Two-phase: call with confirmed:false first — a
// { needsConfirm: true } reply means work is still open and the caller must show its own
// confirm dialog before re-calling with confirmed:true to actually kill anything.
//
// A dedicated short-lived socket (mirroring terminateTaskSession() below), not a message on
// the board socket: Electron never opens __board__, and __attention__ accepts no inbound
// messages, so neither transport would reach every client.
export function terminateObjectiveSessions(parentKey, { confirmed = false } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(buildWsUrl(parentKey, { terminateChildren: '1', confirmed: confirmed ? '1' : '0' }));
    let settled = false;
    // 15s, not terminateTaskSession()'s 5s default — the server-side check walks a full
    // unfiltered task-list fetch (getTasksUnfiltered(), api-backend.js) before it can even
    // answer the confirm question, on top of however many sessions the kill phase stops.
    const timeout = setTimeout(() => finish({ ok: false }), 15000);

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      resolve(result);
    }

    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'objective-close-needs-confirm') finish({ needsConfirm: true });
      else if (msg.type === 'objective-sessions-terminated') finish({ ok: true, taskIds: msg.taskIds || [] });
      else if (msg.type === 'error') finish({ ok: false, message: msg.message });
      // Any other frame (e.g. a session-ended broadcast reaching this same unfiltered
      // socket — see websocket.js's broadcastToProject(), which this connection is never
      // scoped out of) is deliberately ignored — only the two frames above settle this call.
    };
    ws.onerror = () => finish({ ok: false });
    ws.onclose = () => finish({ ok: false });
  });
}

// ── Live permission mode (TPT9139) ──
// A running task terminal can change permission mode without a restart; the server owns the
// state machine (requestPermissionMode(), terminal-session.js) and accepts the request only on
// the socket that currently owns the session. The terminal registers that socket here.
// state.sessionMeta[id].permissionMode keeps the run's { requested, confirmed, pending, error,
// supported } object, the shape GET /api/sessions returns; only a server frame ever changes
// `confirmed`.
const _sessionSockets = new Map();

export function bindSessionSocket(sessionId, ws) {
  _sessionSockets.set(sessionId, ws);
  return () => { if (_sessionSockets.get(sessionId) === ws) _sessionSockets.delete(sessionId); };
}

// Sends `session:permission-mode` and records the request as pending, so the terminal shows
// "Switching to {mode}…" at once and cannot send a second one before the server answers.
// Returns { ok: true, state } or { ok: false, reason } — a reason
// liveModeErrorText() knows (`offline`, `busy`, `plan_target`, `invalid_target`) or `unchanged`.
export function requestPermissionMode(sessionId, mode) {
  const meta = state.sessionMeta.get(sessionId) || {};
  const current = liveModeState(meta.permissionMode);
  if (mode === 'plan') return { ok: false, reason: 'plan_target' };
  if (mode !== 'auto' && mode !== 'bypass') return { ok: false, reason: 'invalid_target' };
  if (current.pending) return { ok: false, reason: 'busy' };
  if (mode === current.confirmed) return { ok: false, reason: 'unchanged' };
  const ws = _sessionSockets.get(sessionId);
  if (!ws || ws.readyState !== WebSocket.OPEN) return { ok: false, reason: 'offline' };
  ws.send(JSON.stringify({ type: WS_SEND_TYPES.SESSION_PERMISSION_MODE, mode }));
  const next = { ...current, requested: mode, pending: true, error: null };
  state.sessionMeta.set(sessionId, { ...meta, permissionMode: next });
  return { ok: true, state: next };
}

// Applies a `session:permission-mode-changed` frame to state.sessionMeta and returns the run's
// state, or null for any other frame and for a frame from an earlier run of the task.
export function applyPermissionModeChanged(msg) {
  if (!msg || msg.type !== WS_RECV_TYPES.SESSION_PERMISSION_MODE_CHANGED || !msg.taskId) return null;
  const meta = state.sessionMeta.get(msg.taskId) || {};
  const startedAt = Number.isFinite(msg.startedAt) && msg.startedAt > 0 ? msg.startedAt : null;
  if (startedAt && Number.isFinite(meta.startedAt) && startedAt < meta.startedAt) return null;
  const next = liveModeState(msg);
  state.sessionMeta.set(msg.taskId, { ...meta, ...(startedAt ? { startedAt } : {}), permissionMode: next });
  return next;
}

// Types the client sends to the server
export const WS_SEND_TYPES = {
  DATA: 'data',
  RESIZE: 'resize',
  KILL: 'kill',
  START: 'start',
  ABORT: 'abort',
  RESTART: 'restart',
  START_SPEC_CHAT: 'start-spec-chat',
  SPEC_CHAT_MESSAGE: 'spec-chat-message',
  APPLY_SPEC_UPDATE: 'apply-spec-update',
  // Task chat (task-chat.js) — session id `taskChat:<taskKey>`
  START_TASK_CHAT: 'start-task-chat',
  START_PROJECT_CHAT: 'start-project-chat', // project chat, session id `projectChat:<API_PROJECT_ID>:<chatId>`
  TASK_CHAT_MESSAGE: 'task-chat-message',
  TASK_CHAT_ANSWER: 'task-chat-answer',
  TASK_CHAT_TASK_EDITED: 'task-chat-task-edited', // the user saved a task from one of the chat's cards
  SESSION_PERMISSION_MODE: 'session:permission-mode', // (TPT9139) { mode: 'auto' | 'bypass' }
};

// ── api-status subscription ──
const _apiStatusSubscribers = new Set();

export function onApiStatus(cb) {
  _apiStatusSubscribers.add(cb);
  return () => _apiStatusSubscribers.delete(cb);
}

export function _notifyApiStatus(state, message, pendingCount = 0, pendingTaskIds = []) {
  for (const cb of _apiStatusSubscribers) {
    try { cb(state, message, pendingCount, pendingTaskIds); } catch (e) { console.error('[onApiStatus] subscriber error', e); }
  }
}

// Types the client receives from the server
export const WS_RECV_TYPES = {
  DATA: 'data',
  EXIT: 'exit',
  SESSION_ENDED: 'session-ended',
  ERROR: 'error',
  DETACHED: 'detached',
  OBJECTIVE_RESULT: 'objective-result',
  CHAT_HISTORY: 'chat-history',
  CHAT_HISTORY_RESET: 'chat-history-reset',
  CHAT_HISTORY_RESUMED: 'chat-history-resumed',
  CHAT_HISTORY_CHANGED: 'chat-history-changed',
  CHAT_HISTORY_UPDATED: 'chat-history-updated', // (TPT9116) watcher sockets: the project's chat history index was written
  CHAT_READY: 'chat-ready',
  TASK_CARDS: 'task-cards',
  GENERATION_ABORTED: 'generation-aborted',
  RESTARTED: 'restarted',
  TASKS_UPDATED: 'tasks-updated',
  CONTEXT_TRIMMED: 'context-trimmed',
  SPEC_SUGGESTION: 'spec-suggestion',
  SPEC_APPLIED: 'spec-applied',
  SPEC_APPLY_ERROR: 'spec-apply-error',
  // Task chat widget frames (task-chat.js)
  TASK_CHAT_DIALOG: 'task-chat-dialog',
  TASK_CHAT_TOOL: 'task-chat-tool',
  TASK_CHAT_TASK: 'task-chat-task',
  TASK_CHAT_SEGMENT: 'task-chat-segment', // (TPT9383) one run of the reply's text ended at `at`; the next begins
  TASK_CHAT_OBJECTIVE_CHECK: 'task-chat-objective-check', // the server started a hidden turn grouping the chat's loose tasks; `keys`
  TASK_CHAT_TASK_EDITED: 'task-chat-task-edited',
  PROJECT_CHAT_TITLED: 'project-chat-titled', // (TPT469) first user message named the chat
  CHAT_ENDED: 'chat-ended',
  // Granular task mutation events
  TASK_CREATED: 'task:created',
  TASK_UPDATED: 'task:updated',
  TASK_DELETED: 'task:deleted',
  TASKS_FINALIZED: 'tasks:finalized',
  // API connectivity state broadcasts
  API_STATUS: 'api-status',
  // (TPT662) Offline-queued writes the reconnect drain gave up on — { entries }
  MUTATIONS_DROPPED: 'mutations-dropped',
  // (C1463) Objective tab close — see terminateObjectiveSessions() above
  OBJECTIVE_CLOSE_NEEDS_CONFIRM: 'objective-close-needs-confirm',
  OBJECTIVE_SESSIONS_TERMINATED: 'objective-sessions-terminated',
  // (TPT9139) A task terminal's live permission-mode state — see applyPermissionModeChanged()
  SESSION_PERMISSION_MODE_CHANGED: 'session:permission-mode-changed',
};
