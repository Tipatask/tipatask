// Task chat window — a conversation with an agent (Claude / Codex / Pi) about one task, or about
// the selected project (no task). Server side: ws-handlers.js `taskChat:<taskKey>` /
// `projectChat:<API_PROJECT_ID>:<chatId>` session (see tt-task-chat.md). The chat lives on the server
// until it is killed, so closing this window only detaches: reopening restores the transcript
// from `chat-history-reset` and picks a running turn back up. A chat with no session yet waits
// behind the start gate: nothing is sent to the server until the user picks a model and Starts.
// (TPT9583) Only the × asks whether to end the session too (requestClose()); Escape and a click
// beside the window keep collapsing it without asking.
// (TPT466) A task's chat is shown on the Chat pane of its workspace modal (task-edit-modal.js),
// mounted there through mount(); open() routes to that workspace. The project chat (left menu
// "Start Chat") stays a window of its own.
import { buildWsUrl, wsSend, terminateTaskSession, WS_SEND_TYPES, WS_RECV_TYPES } from './ws-client.js';
import { renderMarkdown, escapeAttr, autoGrowTextarea, projectHeader, showToast, setValueKeepingCaret, isMacPlatform } from './utils.js';
import { modelLabel, CHAT_BUBBLE_SVG, EFFORT_LEVELS } from './constants.js';
import state from './state.js';
import { activateDialogFocus } from './dialog-focus.js';
import { t, getLocale } from './i18n.js';
import { renderCard } from './task-card.js';
import { openTaskEditModal } from './task-edit-modal.js';
import {
  attachImagePaste, renderAgentPicker, mountAgentPicker, closeOpenAgentPicker, objectiveAgentMenu, objectiveAgentOptions,
} from './task-board.js';
import { lastAgentPick } from './agent-pick-memory.js';
import { attachAudioRecorder } from './audio-recorder.js';
import { embedMenuHtml, attachEmbedMenu, attachFileDrop, closeOpenEmbedMenu, renderAttachmentStrip } from './embed-menu.js';
import { createPreviewDrawer } from './preview-drawer.js';
import { openChatFileLink, linkTranscriptImages, scrollToFileLine } from './chat-file-preview.js';
import { writeClipboardText } from './clipboard-write.js';
import {
  taskChatProviders, pickSelection, isSelectable, pickerChoice, chatEffort, stripAskUserFence,
  visibleHistory, upsertById, shortToolName, hasWidgets, collapseTaskEvents,
  dialogSubmission, localAnswer, dialogWidgetHtml, toolChipHtml,
  userMessageHtml, stripPendingImageRefs, messageCopyText,
  replyBlocks, replyHasNotes, withBreak,
  dialogState, lastTurnMessage, isDialogAnswerTurn, isObjectiveCheckTurn, answeredDialog,
  resumedIndicator, providerName, historyQuery, historyRowHtml, historyFocusIndex,
  TASK_CHAT_MODEL_STORAGE_KEY, readCloseChoice, writeCloseChoice, closeDialogHtml,
} from './task-chat-model.js';

const SESSION_PREFIX = 'taskChat:';
const PROJECT_SESSION_PREFIX = 'projectChat:';
// Sticky model choice: the start gate's and the composer's default on the next open.
const MODEL_STORAGE_KEY = TASK_CHAT_MODEL_STORAGE_KEY;
const DRAFT_STORAGE_PREFIX = 'tipatask-task-chat-draft:';
const STICK_THRESHOLD_PX = 64;
const FRESH_START_TIMEOUT_MS = 3000;
const HISTORY_SEARCH_DEBOUNCE_MS = 250;
const COPIED_LABEL_MS = 1500;
// The window's dialog-focus portals (renderWindow()): body children that stay usable beside it.
const WINDOW_PORTALS = '.agent-picker-dropdown[data-portaled="1"], #left-nav-panel';

const ICON_SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/></svg>';
const ICON_STOP = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
const ICON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"/><path d="m6 13 6 6 6-6"/></svg>';
const ICON_COPY = '<svg class="task-chat-copy-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const ICON_COPIED = '<svg class="task-chat-copy-done" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_CHAT = CHAT_BUBBLE_SVG;
const TYPING_HTML = '<span class="chat-typing-indicator"><span></span><span></span><span></span></span>';
// (TPT469) A project holds several chats, `projectChat:<projectId>:<chatId>`. The bare
// `projectChat:<projectId>` is a chat started before that, still reopened from the left menu.
const PROJECT_CHAT_ID_RE = /^projectChat:([1-9]\d*)(?::[a-z0-9]{6,32})?$/;

let ws = null;
let chat = null;            // { kind: 'task'|'project', key, sessionId, title } — the open chat
let openSeq = 0;            // bumped per open request; a slower project-config read loses to a newer one
let root = null;            // .task-chat-modal
let viewer = null;
let messages = [];          // [{ role, content, streaming?, error?, retry?, dialogs, tools, taskEvents, breaks, el }]
let providers = [];
let selection = '';         // "provider:model" sent with the next turn
// (TPT9551) The effort picked with `selection`, sent beside it: a level, 'inherit' (Claude Code and
// Codex: the CLI's own default) or null — none, so the server runs its default. undefined while a
// chat that has not started has no pick: it then runs its agent's remembered effort (sentEffort()).
let effort;
let running = false;        // a turn is in progress on the server
let connected = false;
let sawReset = false;       // this socket attached to an existing session
let resetSelection = '';
let resetEffort = null;     // the effort that session runs at (chat-history-reset `objectiveEffort`)
let selectorLocked = null;  // whether the Model pickers were last drawn locked (a turn running)
let ended = false;          // the server confirmed this session is gone
let wantFresh = false;      // discard whatever session exists and start a new chat
let freshTimer = null;
let awaitingStart = false;  // the start gate is up: connected, no session, nothing sent yet
let starting = false;       // Start was pressed on this socket — a second press sends nothing
let resuming = false;       // a start frame with a historyId went out; waiting for resumed / refused
let listOnTurn = false;     // (TPT9116) a task chat was just started here: list it in the left menu on its first turn frame
let launchMissed = '';      // (TPT9268/TPT9271) a preselected model the server no longer offers — named on the start gate
// (TPT539) History picker at the start gate: earlier chats of this task (or project chats).
let historyRows = [];
let historyStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
let historySearch = '';     // the search box text the rows were (or are being) fetched for
let historySeq = 0;         // bumped per request; a slower reply to an older query is dropped
let historyTimer = null;
let historyError = '';      // why the last resume was refused — shown on the gate until acted on
let stickToBottom = true;
let composerHidden = true;  // the composer was hidden at the last syncComposerShown() — see there
let renderFrame = 0;
let focusHandle = null;
let keyHandler = null;
let providersHandler = null;
let reloadHandler = null;
let renderedLocale = '';     // locale the window's labels were last written in
let pendingAnswer = null;   // { dialog } — an answer sent, no frame of its turn back yet
let widgetSeq = 0;
const widgetSig = new WeakMap(); // widget element -> signature of the record it was built from
const blockSig = new WeakMap(); // note or answer element -> the text (or typing state) it was last drawn from
const codeCopyButtons = new WeakMap(); // message element -> Copy buttons of its code blocks, in order
const copyResetTimers = new WeakMap(); // Copy button -> timer that turns "Copied" back into its label
let embedded = null;        // { host, onOpenTask, onClosed } while mounted in a workspace pane
let uploadsPending = 0;     // attachments uploading into the composer; Send waits for them
let uploadGen = 0;          // bumped per built window; a late upload callback of an old one is ignored
let voiceRecorder = null;  // belongs to this composer, never reused across chat windows
let closeAsk = null;       // (TPT9583) the × dialog while it is open: { finish(answer) }
// (TPT469) Per project, the chat Start Chat opens: kept until its first user message gives it a
// title, so repeated clicks land on the same untouched draft instead of piling up new ones.
// localStorage carries it across a renderer reload, together with that chat's composer text.
const DRAFT_CHAT_STORAGE_PREFIX = 'tipatask-project-chat-draft:';
const projectDraftChats = new Map();
// Unsent composer text per project and chat. The map also keeps drafts available when browser
// storage is blocked; localStorage carries them across a renderer reload.
const composerDrafts = new Map();

// Opens a task's chat. With no chat yet it lands on the start gate: its model selector lists the
// task chat's own models (the `config` frame's providers, taskChatProviders()) with the saved or
// default choice selected (pickSelection()), and nothing runs until Start chat. An existing chat
// comes back with its transcript. (TPT9271) The card Discuss button opens it exactly like this.
// `opts.model` ("provider:model") only preselects that model — on the gate, or for an existing
// chat's next message; it never starts a chat by itself.
export async function open(taskId, opts = {}) {
  const key = String(taskId || '').trim();
  if (!key) return;
  const launch = launchOf(opts);
  const openWorkspace = window.TipTask?.openTaskWorkspace;
  if (typeof openWorkspace === 'function') return openWorkspace(key, launch ? { pane: 'chat', chat: launch } : { pane: 'chat' });
  openSeq++;
  openChat({ kind: 'task', key, sessionId: SESSION_PREFIX + key, title: '', launch });
}

// (TPT9268) A launch request: `{ model }` when `opts.model` is a "provider:model" string, else null.
function launchOf(opts) {
  const model = opts && typeof opts.model === 'string' ? opts.model.trim() : '';
  return model.indexOf(':') > 0 ? { model } : null;
}

// (TPT466) The task's chat inside `host` — a workspace pane — rather than a window of its own.
// The pane's modal owns the backdrop, focus layer, Escape and heading; this fills the rest.
// The returned handle: show()/hide() for pane switches (transcript, scroll and typed text stay
// as they are), dispose() to detach (the server chat keeps running), taskEdited(key) to tell
// the agent about a save made in the Edit pane, launch({ model }) to preselect a model later
// (TPT9268/TPT9271), requestClose(collapse, { askAgain }) for the workspace's × while the Chat pane
// shows (TPT9583: see requestClose(); `collapse` closes the workspace and answers whether it did).
// `onOpenTask(key)` handles a task card click; `onClosed()` fires if the chat closes on its own
// (another window took it over). `launch` is the model this pane opened with.
export function mount(host, taskId, { onOpenTask, onClosed, launch } = {}) {
  const key = String(taskId || '').trim();
  if (!host || !key) return null;
  openSeq++;
  openChat({ kind: 'task', key, sessionId: SESSION_PREFIX + key, title: '', launch: launchOf(launch) }, { host, onOpenTask, onClosed });
  const target = chat;
  const live = () => chat === target && !!root;
  return {
    show({ focus = true } = {}) {
      if (!live()) return;
      growInput();
      scrollToBottom(stickToBottom);
      if (!focus) return;
      if (awaitingStart) {
        const go = root.querySelector('.task-chat-start-go');
        if (go && !go.disabled) go.focus({ preventScroll: true });
      } else {
        focusComposer();
      }
    },
    hide() {
      if (live()) voiceRecorder?.stop();
      if (live() && root.contains(document.activeElement)) document.activeElement.blur();
    },
    dispose() {
      if (chat === target) close();
    },
    taskEdited(editedKey) {
      if (live() && connected && ws) wsSend(ws, WS_SEND_TYPES.TASK_CHAT_TASK_EDITED, { taskKey: editedKey || key });
    },
    launch(next) {
      if (live()) applyLaunch(launchOf(next));
    },
    requestClose(collapse, { askAgain = false } = {}) {
      if (live()) return requestClose({ collapse, askAgain });
      return typeof collapse === 'function' ? collapse() : undefined;
    },
  };
}

// The project id a project chat session id belongs to ('' for anything else).
export function projectIdOfChat(id) {
  const m = typeof id === 'string' ? PROJECT_CHAT_ID_RE.exec(id) : null;
  return m ? m[1] : '';
}

// Session id of the chat window open right now ('' when none) — the left menu marks its row.
export function currentChatId() {
  return chat && root ? chat.sessionId : '';
}

function newProjectChatId(projectId) {
  const rand = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  return `${PROJECT_SESSION_PREFIX}${projectId}:${Date.now().toString(36)}${rand}`;
}

// A started draft whose first turn failed or was stopped before the agent answered: idle, with
// nothing in it to keep. A row without these fields (an older server) counts as a live draft.
function failedDraft(row) {
  return !!row && row.running === false && row.answered === false;
}

// Which chat Start Chat opens: the remembered draft while it is still untitled, else an untitled
// chat of this project the server already holds (started in another window or before a reload),
// else a new one. A titled chat is a conversation of its own and is only opened from its row.
// A failed draft is never opened again: Start Chat would keep landing on it, and it is in no
// left-menu row that could end it, so the remembered one is ended here and a new chat opens.
function pickProjectChatId(projectId) {
  const meta = state.sessionMeta instanceof Map ? state.sessionMeta : new Map();
  const untitled = id => !meta.get(id)?.title;
  const remembered = readDraftChat(projectId);
  if (remembered && untitled(remembered)) {
    if (!failedDraft(meta.get(remembered))) return remembered;
    forgetDraftChat(projectId, remembered);
    endChat(remembered);
  }
  const serverDraft = [...meta.entries()]
    .filter(([id, row]) => projectIdOfChat(id) === projectId && id !== PROJECT_SESSION_PREFIX + projectId
      && !row?.title && !failedDraft(row))
    .sort((a, b) => (b[1]?.startedAt || 0) - (a[1]?.startedAt || 0))[0];
  const id = serverDraft ? serverDraft[0] : newProjectChatId(projectId);
  writeDraftChat(projectId, id);
  return id;
}

// The left menu's End control, for a chat that has no row or a window that already closed (a
// failed draft, the × answered Terminate): the server drops the session (its history entry, if
// any, stays resumable), then the session list is read again.
function endChat(id) {
  Promise.resolve(terminateTaskSession(id, { timeoutMs: 5000 }))
    .catch(() => {})
    .finally(() => refreshSessionsNav(true));
}

function draftChatKey(projectId) {
  return DRAFT_CHAT_STORAGE_PREFIX + JSON.stringify([projectHeader()['x-tipatask-project'] || '', projectId]);
}

function readDraftChat(projectId) {
  const key = draftChatKey(projectId);
  if (projectDraftChats.has(key)) return projectDraftChats.get(key);
  let id = '';
  try { id = localStorage.getItem(key) || ''; } catch { /* storage unavailable */ }
  return projectIdOfChat(id) === projectId ? id : '';
}

function writeDraftChat(projectId, id) {
  const key = draftChatKey(projectId);
  projectDraftChats.set(key, id);
  try { localStorage.setItem(key, id); } catch { /* storage unavailable */ }
}

// The chat is named: Start Chat must open a new draft from now on.
function forgetDraftChat(projectId, id) {
  if (readDraftChat(projectId) !== id) return;
  const key = draftChatKey(projectId);
  projectDraftChats.delete(key);
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

// Repaint the left menu's session rows; `refetch` first reloads GET /api/sessions.
function refreshSessionsNav(refetch = false) {
  const repaint = () => window.TipTask?.taskBoard?.updateClaudeButtons?.();
  if (!refetch) { repaint(); return; }
  Promise.resolve(window.TipTask?.fetchActiveSessions?.()).then(repaint).catch(() => {});
}

// (TPT9116) `chat-history-updated` — this window's project wrote its chat history index (a chat
// reported its native session, finished a turn, ended or was resumed). It arrives on the window's
// watcher socket: attention-ws.js in Electron, template.html's __board__ socket in browser mode.
// The left menu lists started chats from GET /api/sessions, so that list is refetched and
// repainted. A start gate on screen re-reads its history picker when the entry is one of its own
// task's chats (task chat) or a project chat (project chat).
export function historyUpdated(msg) {
  refreshSessionsNav(true);
  if (!root || !chat || !awaitingStart || !msg) return;
  // Task keys match case-insensitively, as the history route's `taskKey` filter does.
  const ours = chat.kind === 'project'
    ? msg.kind === 'project'
    : msg.kind === 'task' && String(msg.taskKey || '').toUpperCase() === String(chat.key).toUpperCase();
  if (ours) loadHistory(historySearch, { quiet: true });
}

// A chat about the project selected in this window, with no task. The id is read from this
// window's own project config (header-scoped) — the one the server checks the session id against.
// Without `chatId` (Start Chat) it opens the project's draft chat; a left-menu row passes its own.
export async function openProjectChat({ chatId = '' } = {}) {
  const seq = ++openSeq;
  // (TPT466) Started from the left menu, which stays live beside a task workspace on its Agent
  // Terminal pane: close that workspace first (dirty-discard confirm), or the chat would open
  // underneath it (body.task-chat-open lifts the task modal above this window).
  const workspace = document.getElementById('task-edit-modal');
  if (workspace && !workspace.hidden && typeof window.TipTask?.requestCloseTaskEditModal === 'function') {
    if (!(await window.TipTask.requestCloseTaskEditModal())) return;
    if (seq !== openSeq) return;
  }
  let cfg = {};
  try {
    const res = await fetch('/api/project-config', { headers: projectHeader(), cache: 'no-store' });
    if (res.ok) cfg = ((await res.json()) || {}).config || {};
  } catch { /* no id: reported below */ }
  if (seq !== openSeq) return; // a later open (double click, task chat) superseded this one
  const id = String(cfg.API_PROJECT_ID || '').trim();
  if (!/^[1-9]\d*$/.test(id)) { showToast(t('taskChat.error.noProject'), 'error'); return; }
  if (chatId && projectIdOfChat(chatId) !== id) { showToast(t('taskChat.error.noProject'), 'error'); return; }
  // Fresh titles first: a draft another window has since named must not be reused.
  try { await window.TipTask?.fetchActiveSessions?.(); } catch { /* the known list still works */ }
  if (seq !== openSeq) return;
  const sessionId = chatId || pickProjectChatId(id);
  if (chat && chat.sessionId === sessionId && root && !embedded) return; // already in front
  const title = (state.sessionMeta instanceof Map && state.sessionMeta.get(sessionId)?.title) || '';
  openChat({ kind: 'project', key: id, sessionId, title, projectName: String(cfg.projectName || '') });
}

function openChat(target, embedOpts = null) {
  if (chat) close();
  const projectPath = projectHeader()['x-tipatask-project'] || '';
  // (TPT9268/TPT9271) `launch` is a preselected model waiting for the first `config` frame,
  // which tells whether this chat already exists.
  chat = { ...target, launch: target.launch || null, draftKey: DRAFT_STORAGE_PREFIX + JSON.stringify([projectPath, target.sessionId]) };
  embedded = embedOpts;
  launchMissed = '';
  messages = [];
  providers = taskChatProviders(state.objectiveProviders);
  selection = pickSelection({ providers, stored: readStoredSelection(), fallback: state.objectiveModel });
  effort = undefined;
  running = false;
  connected = false;
  sawReset = false;
  ended = false;
  resetSelection = '';
  resetEffort = null;
  selectorLocked = null;
  resuming = false;
  wantFresh = false;
  awaitingStart = false;
  starting = false;
  stickToBottom = true;
  pendingAnswer = null;

  renderWindow();
  connect();
  if (chat.kind === 'task' && !embedded) loadTaskTitle(chat.key);
  if (chat.kind === 'project') refreshSessionsNav();
}

function isProjectChat() {
  return !!chat && chat.kind === 'project';
}

// (TPT9606) The window leaves the left menu usable beside it. A navigation there that would open
// a view of its own — Project Board, a Create pick (template.html leaveTaskSurfacesForNav()) —
// collapses the window first, as Escape does (the session runs on), so the view never opens
// hidden behind it. Answers whether there was a window to collapse. A chat inside the task
// workspace is the workspace's to close.
export function closeWindow() {
  if (!chat || !root || embedded) return false;
  close();
  return true;
}

export function close() {
  closeAsk?.finish(null); // the window going away answers its × dialog with Cancel
  voiceRecorder?.setLocked(true);
  voiceRecorder?.stop();
  voiceRecorder = null;
  const wasEmbedded = embedded;
  embedded = null;
  closeOpenEmbedMenu();
  if (root) closeOpenAgentPicker(root);
  uploadsPending = 0;
  uploadGen++;
  detachSocket();
  clearTimeout(freshTimer);
  freshTimer = null;
  if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
  if (keyHandler) { document.removeEventListener('keydown', keyHandler, true); keyHandler = null; }
  if (providersHandler) { document.removeEventListener('tiptask:providers-changed', providersHandler); providersHandler = null; }
  if (reloadHandler) { document.removeEventListener('tiptask:reload', reloadHandler); reloadHandler = null; }
  viewer?.destroy();
  viewer = null;
  if (root) { root.remove(); root = null; }
  if (focusHandle) { focusHandle.close(); focusHandle = null; }
  if (!wasEmbedded) {
    document.documentElement.style.overflowY = '';
    document.body.style.paddingRight = '';
    document.body.classList.remove('task-chat-open');
  }
  const wasProject = isProjectChat();
  chat = null;
  messages = [];
  running = false;
  connected = false;
  sawReset = false;
  ended = false;
  resetSelection = '';
  resetEffort = null;
  selectorLocked = null;
  wantFresh = false;
  awaitingStart = false;
  starting = false;
  resuming = false;
  listOnTurn = false;
  launchMissed = '';
  pendingAnswer = null;
  clearTimeout(historyTimer);
  historyTimer = null;
  historySeq++;
  historyRows = [];
  historyStatus = 'idle';
  historySearch = '';
  historyError = '';
  if (wasProject) refreshSessionsNav();
}

// ── Close: the × (TPT9583) ──

// The chat's × — the window's own, or the task workspace's while its Chat pane shows (mount()'s
// handle) — asks whether to end the chat's session (Terminate) or only collapse the window, the
// session running on so it reopens with its transcript (Minimize). "Remember my choice" saves the
// answer (TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY) and the × applies it from then on without asking;
// `askAgain` (Alt / Option held on the ×) asks over a saved choice, its box ticked, and an answer
// with the box cleared forgets it. Only the × comes here: Escape and a click beside the window call
// close() (the workspace: requestCloseTaskEditModal()) and never end a session, whatever is saved.
// A chat with no session to end — the start gate, an ended chat — closes without asking.
// `collapse` closes the window (default close()); a workspace passes its own closer, whose false
// answer (an unsaved Edit draft kept) leaves the chat and its session as they were.
export async function requestClose({ collapse = close, askAgain = false } = {}) {
  const target = chat;
  if (!target || !root || closeAsk) return;
  if (!hasSessionToEnd()) { await collapse(); return; }
  const storage = browserStorage();
  const saved = readCloseChoice(storage);
  let choice = askAgain ? '' : saved;
  if (!choice) {
    const answer = await askCloseChoice(saved);
    if (!answer || chat !== target) return; // Cancel, or the window went away meanwhile
    choice = answer.choice;
    if (answer.remember) writeCloseChoice(storage, choice);
    else if (saved) writeCloseChoice(storage, '');
  }
  const closed = await collapse();
  if (choice !== 'terminate' || closed === false) return;
  if (target.kind === 'project') forgetDraftChat(target.key, target.sessionId); // Start Chat opens a new one
  endChat(target.sessionId);
}

// A server session the × could end: this socket attached to one, or Start (or a resume) went out
// from this window — and the server has not ended it.
function hasSessionToEnd() {
  return !!chat && !ended && !awaitingStart && (sawReset || starting);
}

function browserStorage() {
  try { return localStorage; } catch { return null; }
}

// The × dialog over the chat: Terminate / Cancel / Minimize and "Remember my choice". Resolves
// { choice, remember }, or null for Cancel, Escape, a click beside it, or the chat closing under it.
// Minimize takes the focus; the focus goes back to the × when it closes.
function askCloseChoice(saved) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    // The tier names what it stacks over (styles.css): the chat window, or the task workspace.
    overlay.className = `modal-overlay ${embedded ? 'modal-overlay--over-modal' : 'modal-overlay--over-chat'} task-chat-close-overlay`;
    overlay.innerHTML = closeDialogHtml({ t, remembered: saved, modifier: isMacPlatform() ? 'Option' : 'Alt' });
    document.body.appendChild(overlay);
    const focus = activateDialogFocus({ root: overlay, initialFocus: '[data-close-choice="minimize"]' });
    const ask = {
      finish(answer) {
        if (closeAsk !== ask) return;
        closeAsk = null;
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        focus.close();
        resolve(answer);
      },
    };
    // Capture phase, as the window's own Escape: the dialog is the top layer, so Escape is its
    // Cancel and goes no further (the workspace's document-level closer never sees it).
    function onKey(event) {
      if (event.key !== 'Escape' || !focus.isTop()) return;
      event.preventDefault();
      event.stopPropagation();
      ask.finish(null);
    }
    closeAsk = ask;
    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('click', (event) => { if (event.target === overlay) ask.finish(null); });
    overlay.querySelector('.btn-cancel').addEventListener('click', () => ask.finish(null));
    const remember = overlay.querySelector('.task-chat-close-remember-box');
    for (const button of overlay.querySelectorAll('[data-close-choice]')) {
      button.addEventListener('click', () => ask.finish({ choice: button.dataset.closeChoice, remember: remember.checked }));
    }
  });
}

// ── Window ──

function renderWindow() {
  const host = embedded ? embedded.host : null;
  composerHidden = true; // the panel below starts out task-chat-panel--connecting
  root = document.createElement('div');
  root.className = host ? 'task-chat-embed' : 'task-chat-modal';
  if (!host) {
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'task-chat-title');
  }
  // Standalone: one quiet header row — connection dot, kind and title, Close. Embedded, the
  // workspace's own top bar carries the task key and title, so there is no header at all.
  const headerHtml = host ? '' : `
      <header class="task-chat-header">
        <span class="task-chat-dot" aria-hidden="true"></span>
        <div class="task-chat-title" id="task-chat-title">
          <span class="task-chat-eyebrow-text"></span>
          ${chat.kind === 'task' ? `<span class="task-chat-key">${escapeAttr(chat.key)}</span>` : ''}
          <span class="task-chat-title-text"></span>
        </div>
        <button type="button" class="task-chat-icon-btn task-chat-close">${ICON_CLOSE}</button>
      </header>`;
  root.innerHTML = `
    ${host ? '' : '<div class="task-chat-backdrop"></div>'}
    <div class="task-chat-panel task-chat-panel--connecting${host ? ' task-chat-panel--embedded' : ''}">
      ${headerHtml}
      <div class="task-chat-scroll">
        <section class="task-chat-start" aria-labelledby="task-chat-start-title" hidden>
          <span class="task-chat-start-mark">${ICON_CHAT}</span>
          <h2 class="task-chat-start-title" id="task-chat-start-title"></h2>
          <p class="task-chat-start-lead"></p>
          <p class="task-chat-history-error" role="alert" hidden></p>
          <div class="task-chat-start-model"></div>
          <p class="task-chat-start-note" role="status" hidden></p>
          <div class="task-chat-start-actions">
            <button type="button" class="task-chat-start-cancel"></button>
            <button type="button" class="task-chat-start-go"></button>
          </div>
          <div class="task-chat-history" role="group" aria-labelledby="task-chat-history-title">
            <h3 class="task-chat-history-title" id="task-chat-history-title"></h3>
            <input type="search" class="task-chat-history-search" autocomplete="off" spellcheck="false">
            <div class="task-chat-history-list" role="listbox" aria-labelledby="task-chat-history-title"></div>
            <p class="task-chat-history-status" role="status"></p>
          </div>
        </section>
        <div class="task-chat-messages" role="log" aria-live="polite"></div>
      </div>
      <footer class="task-chat-footer">
        <button type="button" class="task-chat-jump" hidden>${ICON_DOWN}<span></span></button>
        <div class="task-chat-voice-row"></div>
        <div class="task-chat-composer">
          <textarea class="task-chat-input" rows="1"></textarea>
          <div class="task-chat-actions">
            <div class="task-chat-embed-slot">${embedMenuHtml({ label: '' })}</div>
            <div class="task-chat-selector-slot"></div>
            <span class="task-chat-hint"></span>
            <span class="task-chat-upload-status" role="status" hidden></span>
            <button type="button" class="btn-chat-send task-chat-send">${ICON_SEND}<span></span></button>
            <button type="button" class="btn-chat-stop task-chat-stop" hidden>${ICON_STOP}<span></span></button>
          </div>
        </div>
      </footer>
    </div>`;
  (host || document.body).appendChild(root);
  viewer = createPreviewDrawer(root.querySelector('.task-chat-panel'), {
    hostClass: 'task-chat-panel--with-drawer', onSelect: scrollToFileLine, onLayoutChange: keepTranscriptPosition,
    surface: chatSurface,
  });
  listEl().addEventListener('click', onFileLinkClick);

  if (!host) {
    const scrollbarWidth = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.paddingRight = scrollbarWidth + 'px';
    document.documentElement.style.overflowY = 'hidden';
    // Lifts the Task Edit Modal (opened from a task widget) above this window — see styles.css.
    document.body.classList.add('task-chat-open');
    // (TPT9583) A click beside the window collapses it, as Escape does; only the × asks.
    root.querySelector('.task-chat-backdrop').addEventListener('click', close);
    root.querySelector('.task-chat-close').addEventListener('click', (event) => {
      void requestClose({ askAgain: !!event.altKey });
    });
  }

  const input = root.querySelector('.task-chat-input');
  // The saved draft, at the height it was typed at. The composer is still hidden here, where a
  // textarea measures zero: syncComposerShown() measures it again once the composer shows.
  input.value = readDraft(chat.draftKey);
  growInput();
  root.querySelector('.task-chat-send').addEventListener('click', sendMessage);
  root.querySelector('.task-chat-stop').addEventListener('click', stopTurn);
  root.querySelector('.task-chat-jump').addEventListener('click', () => scrollToBottom(true));
  // Cancel at the gate closes the window (embedded: the workspace goes back to Edit — its
  // onOpenTask with this task's own key). The socket only ever held a pending session, which
  // the server drops on close — no start frame went out, so nothing was spawned.
  root.querySelector('.task-chat-start-cancel').addEventListener('click', () => {
    if (embedded && embedded.onOpenTask && chat) embedded.onOpenTask(chat.key);
    else close();
  });
  root.querySelector('.task-chat-start-go').addEventListener('click', beginChat);
  wireHistoryPicker();

  input.addEventListener('input', () => { rememberDraft(); growInput(); syncComposer(); });
  const voiceRoot = root;
  const voiceChat = chat;
  voiceRecorder = attachAudioRecorder(input, {
    emphasis: true,
    // Mic sits in its own row above the composer card, like the objective chat's.
    mountTarget: root.querySelector('.task-chat-voice-row'),
    // stop() drains asynchronously. Results belong only to the original, connected composer.
    acceptTranscript: () => root === voiceRoot && chat === voiceChat && input.isConnected,
  });
  wireAttachments(input);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
  });

  const scroller = root.querySelector('.task-chat-scroll');
  scroller.addEventListener('scroll', () => {
    stickToBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= STICK_THRESHOLD_PX;
    if (stickToBottom) root.querySelector('.task-chat-jump').hidden = true;
  });
  // An image in the transcript takes its height only once it has loaded: a transcript that was at
  // its end stays there.
  scroller.addEventListener('load', (e) => {
    if (e.target && e.target.tagName === 'IMG' && stickToBottom) scrollToBottom(false);
  }, true);

  if (!host) {
    // Capture phase, and only while this window is the top dialog layer: with the Task Edit Modal
    // or a confirm open above it, Escape belongs to that layer and must not also close the chat.
    // An open Embed menu takes Escape for itself (embed-menu.js). (TPT9344) An Escape a layer
    // above already handled is skipped: Settings' capture-phase closer was registered first and
    // runs first, so once it has closed Settings this window is top again — without the
    // defaultPrevented check the same key would close the chat too. (TPT9551) So does an open
    // Model menu: its own keys close it or step back a level (task-board.js _wireAgentMenu()) —
    // this capture-phase handler runs first, so it only closes the menu when the key comes from
    // anywhere else.
    const embedMenuOpen = () => !!(root && root.querySelector('.embed-menu-wrap .import-submenu'));
    keyHandler = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !focusHandle || !focusHandle.isTop() || embedMenuOpen()) return;
      const picker = openModelPicker();
      if (!picker) { close(); return; }
      if (!picker.contains(e.target) && !picker._portaledDropdown.contains(e.target)) closeOpenAgentPicker(picker);
    };
    document.addEventListener('keydown', keyHandler, true);
  }
  providersHandler = (e) => {
    const list = e && e.detail && e.detail.objectiveProviders;
    if (Array.isArray(list)) applyProviders(list);
  };
  document.addEventListener('tiptask:providers-changed', providersHandler);
  // The project language can change under an open window (Settings dispatches tiptask:reload
  // after setLocale); every other reload leaves the locale alone and is a no-op here.
  reloadHandler = () => relabel();
  document.addEventListener('tiptask:reload', reloadHandler);

  // The composer is hidden until the chat is known to exist or has been started (dialog-focus
  // skips a hidden target), so Close takes focus while connecting; focusComposer() moves it on.
  // (TPT9551) The Model menu moves to <body> while it is open (task-board.js initAgentPicker()):
  // it belongs to this layer, or the layer would make it inert and take the focus back.
  // (TPT9606) So does the left menu: the window starts at its edge (styles.css), and the menu
  // stays usable beside it — its session rows, Create, Start chat — as beside the task workspace.
  if (!host) focusHandle = activateDialogFocus({ root, initialFocus: () => input, portals: WINDOW_PORTALS });
  applyChromeLabels();
  renderSelector();
  renderTranscript();
  syncComposer();
}

function onFileLinkClick(event) {
  // A reply's links, and a user turn's file chips and image links (linkTranscriptImages()).
  const link = event.target.closest?.('.task-chat-md a[href], .task-chat-msg--user a[href]');
  openChatFileLink(event, link, viewer);
}

// (TPT9607) What the drawer's layout switch resizes, moving it between its card and the board
// area: the window's panel, or in a workspace pane the workspace's panel (styles.css § Preview
// drawer). The same nodes move — focus, typed text, the transcript and the open tabs stay put.
function chatSurface() {
  const panel = root && root.querySelector('.task-chat-panel');
  return (embedded && panel && panel.closest('.task-edit-panel--tabs')) || panel;
}

// The drawer docking or leaving switches the panel's layout — the window, or the workspace the
// pane is in, grows to the board area (right of the left menu, below the top nav) with the chat
// in a slim column, and back — and the transcript reflows at its new width. A transcript at its
// end stays at its end; otherwise the line being read stays where it was in the transcript's
// view. The composer re-measures its text at the new width. (TPT9607) While the surface moves
// (chatSurface()) the transcript is placed again on every frame (`frame`), as its width follows
// the edges; the composer only at the switch and once the move settles, so text being typed
// never shifts under the caret mid-move.
function keepTranscriptPosition() {
  const scroller = root && root.querySelector('.task-chat-scroll');
  if (!scroller) return null;
  const stick = stickToBottom;
  const anchor = stick ? null : transcriptAnchor(scroller);
  return ({ frame = false } = {}) => {
    if (!root || !root.contains(scroller)) return;
    if (!frame && !composerHidden) growInput();
    if (stick) {
      scrollToBottom(false);
    } else if (anchor && anchor.el.isConnected) {
      const r = anchor.el.getBoundingClientRect();
      // An element cut by the top edge keeps the same share of it above the edge: it has a new
      // height at the new width, so its top alone would move what is in view.
      const offset = anchor.offset < 0 ? -anchor.above * r.height : anchor.offset;
      scroller.scrollTop += r.top - scroller.getBoundingClientRect().top - offset;
    }
  };
}

// What the reader is looking at, and where it sits in the transcript's view: the focused element
// when it is in the transcript and in view (the file link just clicked), else the innermost
// in-flow element at the top of the view. `offset` is its top below the view's top edge;
// `above` is the share of it above that edge when the edge cuts it.
function transcriptAnchor(scroller) {
  const list = listEl();
  if (!list) return null;
  const view = scroller.getBoundingClientRect();
  const inView = (el) => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > view.top && r.top < view.bottom;
  };
  const inFlow = (el) => !/^(absolute|fixed)$/.test(getComputedStyle(el).position);
  const focused = document.activeElement;
  let el = focused && focused !== list && list.contains(focused) && inView(focused) ? focused : null;
  if (!el) {
    for (let at = list, depth = 0; depth < 8; depth++) {
      const next = [...at.children].find((child) => inFlow(child) && inView(child));
      if (!next) break;
      el = at = next;
    }
  }
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const offset = r.top - view.top;
  return { el, offset, above: offset < 0 ? -offset / r.height : 0 };
}

function rememberDraft() {
  const input = root && root.querySelector('.task-chat-input');
  if (!chat || !input) return;
  if (input.value) {
    composerDrafts.set(chat.draftKey, input.value);
    try { localStorage.setItem(chat.draftKey, input.value); } catch { /* storage unavailable */ }
  } else {
    clearDraft();
  }
}

function readDraft(key) {
  if (composerDrafts.has(key)) return composerDrafts.get(key);
  try { return localStorage.getItem(key) || ''; } catch { return ''; }
}

function clearDraft() {
  if (!chat) return;
  composerDrafts.delete(chat.draftKey);
  try { localStorage.removeItem(chat.draftKey); } catch { /* storage unavailable */ }
}

// The window's fixed labels, written when it is built and again when the language changes.
function applyChromeLabels() {
  if (!root) return;
  const q = sel => root.querySelector(sel);
  const name = (el, text) => { el.title = text; el.setAttribute('aria-label', text); };
  const project = isProjectChat();
  const eyebrow = q('.task-chat-eyebrow-text');
  if (eyebrow) eyebrow.textContent = t(project ? 'taskChat.projectEyebrow' : 'taskChat.eyebrow');
  const title = q('.task-chat-title-text');
  if (project && title) {
    title.textContent = chatTitle();
    title.title = chatTitle();
  }
  const closeBtn = q('.task-chat-close');
  if (closeBtn) name(closeBtn, t('btn.close'));
  if (embedded) root.setAttribute('aria-label', t(project ? 'taskChat.projectEyebrow' : 'taskChat.eyebrow'));
  q('.task-chat-jump span').textContent = t('taskChat.jumpToLatest');
  const input = q('.task-chat-input');
  const placeholder = t(project ? 'taskChat.project.placeholder' : 'taskChat.placeholder');
  input.placeholder = placeholder;
  input.setAttribute('aria-label', placeholder);
  q('.task-chat-hint').textContent = t('taskChat.hint');
  q('.task-chat-send span').textContent = t('taskChat.send');
  q('.task-chat-stop').title = t('tooltip.stop');
  q('.task-chat-stop span').textContent = t('btn.stop');
  q('.task-chat-start-title').textContent = t('taskChat.start.title');
  q('.task-chat-start-lead').textContent = project
    ? t('taskChat.start.projectLead', { project: projectLabel() })
    : t('taskChat.start.taskLead', { key: chat.key });
  q('.task-chat-start-cancel').textContent = t('btn.cancel');
  q('.task-chat-history-title').textContent = t('taskChat.history.title');
  const search = q('.task-chat-history-search');
  search.placeholder = t('taskChat.history.searchPlaceholder');
  search.setAttribute('aria-label', t('taskChat.history.searchPlaceholder'));
  for (const trigger of root.querySelectorAll('.embed-menu-trigger')) {
    trigger.querySelector('.embed-menu-label').textContent = t('taskChat.embed.button');
    trigger.title = t('taskChat.embed.tooltip');
    trigger.setAttribute('aria-label', t('taskChat.embed.button'));
  }
  q('.task-chat-panel').dataset.dropLabel = t('taskChat.embed.drop');
  syncStartGate();
  renderedLocale = getLocale();
}

// The project's name, else its id.
function projectLabel() {
  if (!chat) return '';
  return chat.projectName || `#${chat.key}`;
}

// A project chat's heading: its summary title once the first message named it, else the project.
function chatTitle() {
  if (!chat) return '';
  return chat.title || projectLabel();
}

// The server named this project chat from its first user message (or a reattach carried the
// name): show it, stop treating the chat as the project's draft, and list it in the left menu.
function applyProjectChatTitle(title) {
  const text = String(title || '').trim();
  if (!isProjectChat() || !text) return;
  const changed = chat.title !== text;
  chat.title = text;
  forgetDraftChat(chat.key, chat.sessionId);
  const el = root && root.querySelector('.task-chat-title-text');
  if (el) { el.textContent = text; el.title = text; }
  if (changed) refreshSessionsNav(true);
}

// Language switched while the window is open: rewrite the fixed labels and rebuild the
// transcript from state, which re-translates author names, widget captions and the model label.
// Notices already shown keep the language they were written in.
function relabel() {
  if (!root || getLocale() === renderedLocale) return;
  applyChromeLabels();
  renderSelector();
  renderTranscript();
  renderHistoryPicker();
  for (const el of root.querySelectorAll('[data-viewer-message]')) el.textContent = t(el.dataset.viewerMessage);
  syncComposer();
}

async function loadTaskTitle(key) {
  let title = '';
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(key)}`, { headers: projectHeader() });
    if (res.ok) title = ((await res.json()) || {}).title || '';
  } catch { /* the key alone still identifies the chat */ }
  if (!chat || chat.kind !== 'task' || chat.key !== key || !root) return;
  const el = root.querySelector('.task-chat-title-text'); // none when embedded

  if (el) { el.textContent = title; el.title = title; }
}

// ── Model selector ──

function readStoredSelection() {
  try { return localStorage.getItem(MODEL_STORAGE_KEY) || ''; } catch { return ''; }
}

// `serverSelection` is passed only when attaching to an existing session, where the server's
// provider is the one the conversation is actually running on.
function applyProviders(list, serverSelection = '') {
  providers = taskChatProviders(list);
  selection = pickSelection({
    providers,
    serverSelection,
    stored: selection || readStoredSelection(),
    fallback: state.objectiveModel,
  });
  renderSelector();
}

// (TPT9551) The effort the next start, message or answer frame carries beside `selection`: the
// one picked in this window or adopted from the server, else — a chat not started yet — the level
// last picked for its agent in this project (agent-pick-memory.js lastAgentPick(); (TPT9581) for Pi
// the level remembered for the selected model), as a New Objective
// tab without a conversation runs its agent's (chat-ui.js objectiveEffortFor()). null: none, so
// the server runs its default — OBJECTIVE_EFFORT for Claude Code and Codex, none for Pi.
function sentEffort() {
  const agent = selection.split(':')[0];
  const level = effort !== undefined ? effort : lastAgentPick(agent, selection.slice(agent.length + 1)).effort;
  return chatEffort(selection, level, EFFORT_LEVELS);
}

// (TPT9551) Two Model pickers drive the one `selection` and its effort: the composer's and the
// start gate's. Each is the shared agent picker (task-board.js renderAgentPicker()) with the New
// Objective Model field's menu (objectiveAgentMenu()): a provider row named as Task Edit names
// that agent, its models, and each model's effort levels, one pick naming all three.
const SELECTOR_SLOTS = [
  { slot: '.task-chat-selector-slot', name: 'taskChatModel', id: 'task-chat-model' },
  { slot: '.task-chat-start-model', name: 'taskChatStartModel', id: 'task-chat-start-model' },
];

// Draws both pickers from the state. The trigger names the provider, the model and the effort
// the next turn is sent with (or the level a turn runs at with none: objectiveAgentMenu()); the
// menu checks the picks the agent menus remember (agentPickChecks()). Locked while a turn runs —
// a locked picker is drawn unwired, so the lock is drawn again when it lifts (syncComposer()).
// An open menu closes first; a trigger that had the focus, or the one of the `focus` slot (the
// picker a pick came from), has it afterwards.
function renderSelector({ focus = '' } = {}) {
  if (!root) return;
  selectorLocked = running;
  const choice = pickerChoice(providers, selection);
  for (const { slot: slotSel, name, id } of SELECTOR_SLOTS) {
    const slot = root.querySelector(slotSel);
    if (!slot) continue;
    closeOpenAgentPicker(slot);
    const hadFocus = slot.contains(document.activeElement);
    if (!choice) { slot.innerHTML = ''; continue; }
    const { offered, agent, model } = choice;
    const picker = renderAgentPicker(name, agent, running, objectiveAgentOptions(offered), null, {
      menu: objectiveAgentMenu(offered, { agent, model, effort: sentEffort() }),
      triggerClass: 'task-chat-model-trigger',
    });
    slot.innerHTML = `<div class="chat-model-selector" data-selection="${escapeAttr(selection)}">`
      + `<label id="${id}-label" for="${id}-trigger">${escapeAttr(t('field.model'))}</label>${picker}</div>`;
    const trigger = mountAgentPicker(slot.querySelector('.agent-picker'), {
      labelId: `${id}-label`,
      triggerId: `${id}-trigger`,
      hint: t('taskChat.modelHint'),
      // A provider row brings the model and level its flyouts check, a model row its checked
      // level, a level row itself (task-board.js initAgentPicker()).
      onPick: (picked, { model: pickedModel, effort: level } = {}) => {
        if (pickedModel) setSelection(`${picked}:${pickedModel}`, { effort: level ?? null, focus: slotSel });
      },
    });
    if ((hadFocus || focus === slotSel) && trigger && !trigger.disabled) trigger.focus({ preventScroll: true });
  }
  syncStartGate();
}

// The Model picker whose menu is open (its list sits on <body> meanwhile), else null.
function openModelPicker() {
  return root ? [...root.querySelectorAll('.agent-picker')].find(p => p._portaledDropdown) || null : null;
}

// The sticky choice, read back by pickSelection() on the next open.
function rememberSelection() {
  if (!selection) return;
  try { localStorage.setItem(MODEL_STORAGE_KEY, selection); } catch { /* private mode */ }
}

// `effort` (TPT9551) is the level picked with `value` (a level, 'inherit' or null). Left out, a
// chat keeps the level it has — for another agent, as far as that agent takes it — and a chat not
// started yet without a pick keeps following the agent's remembered level. `focus`: renderSelector().
function setSelection(value, { remember = true, effort: level, focus = '' } = {}) {
  if (level !== undefined) effort = level;
  else if (effort !== undefined && value.split(':')[0] !== selection.split(':')[0]) effort = chatEffort(value, effort, EFFORT_LEVELS);
  selection = value;
  launchMissed = ''; // a model is chosen now; the missed preselection no longer applies
  if (remember) rememberSelection();
  renderSelector({ focus });
}

// ── Start gate ──
// A socket that connected with no session behind it (the `config` frame came without a
// `chat-history-reset`) shows the gate: model choice, Start, Cancel. Only Start sends the start
// frame, at most once per socket, carrying the chosen model for the first turn.

function showStartGate() {
  awaitingStart = true;
  starting = false;
  resuming = false;
  syncStartGate();
  loadHistory(historySearch);
  syncEmptyState();
  syncComposer();
  const go = root && root.querySelector('.task-chat-start-go');
  if (go && !go.disabled) go.focus({ preventScroll: true });
}

function syncStartGate() {
  if (!root) return;
  const gate = root.querySelector('.task-chat-start');
  gate.hidden = !awaitingStart;
  root.querySelector('.task-chat-panel').classList.toggle('task-chat-panel--gated', awaitingStart);
  const go = gate.querySelector('.task-chat-start-go');
  // With earlier chats on offer, Start names what it does instead of resuming one.
  const hasHistory = historyRows.length > 0 || !!historySearch;
  go.textContent = t(starting ? 'taskChat.start.starting' : (hasHistory ? 'taskChat.history.newChat' : 'taskChat.start.button'));
  go.disabled = !awaitingStart || starting || !connected || noUsableModel();
  const note = gate.querySelector('.task-chat-start-note');
  // Looked up when drawn, so a language switch rewrites it.
  const noteText = noUsableModel() ? t('taskChat.start.noModels')
    : launchMissed ? t('taskChat.start.launchUnavailable', { model: launchModelName(launchMissed) }) : '';
  note.hidden = !noteText;
  note.textContent = noteText;
  const error = gate.querySelector('.task-chat-history-error');
  error.hidden = !historyError;
  error.textContent = historyError;
  syncComposerShown();
}

// Providers were offered but none of them can run a chat. With no provider list at all the start
// frame goes out without `model` and the server applies its own default.
function noUsableModel() {
  return providers.length > 0 && !selection;
}

function beginChat() {
  if (!awaitingStart || starting || !connected || !ws || noUsableModel()) return;
  starting = true;
  awaitingStart = false;
  historyError = '';
  launchMissed = '';
  rememberSelection(); // the model Start chat ran on is the next open's default (a preselection was not saved yet)
  // (TPT9551) The chat keeps the level it starts at: a level remembered later moves it no more.
  effort = sentEffort();
  // The server lists a task chat once its start is accepted, before the CLI reports a session.
  listOnTurn = chat.kind === 'task';
  syncStartGate();
  pushMessage({ role: 'assistant', content: '', streaming: true });
  setRunning(true);
  sendStartFrame();
  focusComposer();
}

// Hand focus to the input once the composer shows, unless the user already moved it elsewhere.
function focusComposer() {
  const input = root && root.querySelector('.task-chat-input');
  if (!input || !input.getClientRects().length) return;
  const active = document.activeElement;
  if (!active || active === document.body || !root.contains(active) || active.closest('.task-chat-start, .task-chat-header')) {
    input.focus({ preventScroll: true });
  }
}

// ── Model preselection (TPT9268/TPT9271) ──
// A chat opened with `{ model }` (open(), mount(), the handle's launch()) gets that model as its
// selection once the socket's `config` frame says whether the chat exists. It never starts a
// chat: a new chat shows the start gate with the model selected, and only Start chat runs it; an
// existing one keeps its transcript and sends its next message with that model. A model the server
// does not offer now is never selected: the gate names it above the chat's own default.

function applyLaunch(launch) {
  if (!launch || !chat) return;
  if (!connected) {
    chat.launch = launch; // the next `config` frame applies it
    // A dead socket or an ended chat sends no more frames: connect afresh, as their notice's Retry does.
    if (!ws || ended) reconnect();
    return;
  }
  if (awaitingStart) { gateFromLaunch(launch); return; }
  adoptLaunchModel(launch);
  focusComposer();
}

// Called with the gate state for this socket: connected, no session, nothing sent yet. The gate
// shows with the model selected; it is saved as the sticky choice only once Start chat runs it.
function gateFromLaunch(launch) {
  if (isSelectable(providers, launch.model)) setSelection(launch.model, { remember: false });
  else launchMissed = launch.model;
  showStartGate();
}

function adoptLaunchModel(launch) {
  if (!isSelectable(providers, launch.model)) {
    showToast(t('taskChat.start.launchUnavailable', { model: launchModelName(launch.model) }), 'error');
    return;
  }
  if (launch.model !== selection) setSelection(launch.model);
}

// "provider:model" → the model's display label.
function launchModelName(raw) {
  const i = String(raw || '').indexOf(':');
  return i > 0 ? modelLabel(raw.slice(0, i), raw.slice(i + 1)) : String(raw || '');
}

// A history pick continues that saved session: its historyId goes instead of the model.
// (TPT9551) The effort picked with the model goes beside it (null: none, the server's default).
function sendStartFrame(historyId = '') {
  const type = isProjectChat() ? WS_SEND_TYPES.START_PROJECT_CHAT : WS_SEND_TYPES.START_TASK_CHAT;
  wsSend(ws, type, historyId ? { historyId } : { model: selection || undefined, effort: sentEffort() });
}

// ── History picker (TPT539) ──
// Earlier chats at the start gate, newest first, searchable by title, keywords and excerpts.
// Picking one sends the start frame with its historyId instead of a model: the server continues
// that provider session, or refuses with `history-unavailable` — never a silent fresh chat.

function wireHistoryPicker() {
  const search = root.querySelector('.task-chat-history-search');
  const list = root.querySelector('.task-chat-history-list');
  search.value = historySearch;
  search.addEventListener('input', () => {
    clearTimeout(historyTimer);
    const value = search.value;
    historyTimer = setTimeout(() => loadHistory(value), HISTORY_SEARCH_DEBOUNCE_MS);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown') return;
    const items = historyItems();
    if (!items.length) return;
    e.preventDefault();
    items[0].focus();
  });
  list.addEventListener('keydown', (e) => {
    const items = historyItems();
    const index = items.indexOf(document.activeElement);
    if (index < 0 || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const next = historyFocusIndex(index, e.key, items.length);
    if (next < 0) search.focus();
    else items[next].focus();
  });
  list.addEventListener('click', (e) => {
    const item = e.target.closest('.task-chat-history-item');
    if (!item || item.getAttribute('aria-disabled') === 'true') return;
    beginResume(item.dataset.historyId);
  });
}

function historyItems() {
  return root ? [...root.querySelectorAll('.task-chat-history-item')] : [];
}

// `quiet` (TPT9116, a live refresh): rows already on screen stay put while the new ones load, and
// a failed read keeps them instead of showing the error state.
async function loadHistory(q = '', { quiet = false } = {}) {
  if (!root || !chat) return;
  const seq = ++historySeq;
  const target = chat;
  const keepRows = quiet && historyStatus === 'ready';
  historySearch = String(q || '');
  if (!keepRows) {
    historyStatus = 'loading';
    renderHistoryPicker();
  }
  let rows = null;
  try {
    const res = await fetch(historyQuery({ kind: chat.kind, key: chat.key, q: historySearch }), {
      headers: projectHeader(), cache: 'no-store',
    });
    if (res.ok) {
      const body = await res.json();
      rows = Array.isArray(body && body.entries) ? body.entries : [];
    }
  } catch { /* shown as the error state */ }
  if (seq !== historySeq || chat !== target || !root) return;
  if (!rows && keepRows) return;
  historyStatus = rows ? 'ready' : 'error';
  if (rows) historyRows = rows;
  renderHistoryPicker();
  syncStartGate();
}

function renderHistoryPicker() {
  if (!root) return;
  const section = root.querySelector('.task-chat-history');
  const list = section.querySelector('.task-chat-history-list');
  const status = section.querySelector('.task-chat-history-status');
  const search = section.querySelector('.task-chat-history-search');
  const keepFocus = list.contains(document.activeElement) ? document.activeElement.dataset.historyId : null;
  // No earlier chats at all and nothing searched: one quiet line, no search box.
  const nothingYet = historyStatus === 'ready' && !historyRows.length && !historySearch.trim();
  search.hidden = nothingYet;
  section.classList.toggle('task-chat-history--loading', historyStatus === 'loading');
  const now = Date.now();
  const locale = getLocale();
  const rows = historyStatus === 'error' ? [] : historyRows;
  list.innerHTML = '';
  for (const row of rows) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `task-chat-history-item${row.available ? '' : ' task-chat-history-item--unavailable'}`;
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', 'false');
    item.dataset.historyId = row.historyId;
    if (!row.available) item.setAttribute('aria-disabled', 'true');
    item.innerHTML = historyRowHtml(row, { t, label: modelLabel, now, locale });
    list.appendChild(item);
  }
  list.hidden = !rows.length;
  status.innerHTML = '';
  status.classList.toggle('task-chat-history-status--error', historyStatus === 'error');
  if (historyStatus === 'loading' && !rows.length) {
    status.textContent = t('taskChat.history.loading');
  } else if (historyStatus === 'error') {
    status.textContent = t('taskChat.history.error');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'task-chat-history-retry';
    retry.textContent = t('btn.retry');
    retry.addEventListener('click', () => loadHistory(historySearch));
    status.append(' ', retry);
  } else if (historyStatus === 'ready' && !rows.length) {
    status.textContent = t(historySearch.trim() ? 'taskChat.history.emptySearch' : 'taskChat.history.empty');
  }
  status.hidden = !status.textContent;
  if (keepFocus) {
    const again = historyItems().find(el => el.dataset.historyId === keepFocus);
    if (again) again.focus({ preventScroll: true });
  }
}

function beginResume(historyId) {
  if (!awaitingStart || starting || !connected || !ws || !historyId) return;
  historyError = '';
  starting = true;
  resuming = true;
  awaitingStart = false;
  syncStartGate();
  pushNotice(t('taskChat.history.resuming'), { kind: 'resuming' });
  syncComposer();
  sendStartFrame(historyId);
}

// The server attached the saved session: the earlier conversation (as far as the provider's
// file could be read) becomes the transcript, followed by the resumed-session indicator.
function applyResumed(msg) {
  resuming = false;
  starting = false;
  sawReset = true; // a session exists now: starting over must end it first
  messages = visibleHistory(msg.messages);
  messages.push(resumedIndicator({ provider: msg.provider, transcriptUnavailable: msg.transcriptUnavailable }));
  if (msg.title) applyProjectChatTitle(msg.title);
  // (TPT9551) The saved session runs the model it was recorded with, at the effort the server
  // names beside it (none: its default).
  if (msg.objectiveSelection) {
    effort = msg.objectiveEffort ?? null;
    applyProviders(providers, msg.objectiveSelection);
  }
  running = false;
  renderTranscript();
  syncComposer();
  focusComposer();
}

// The server refused the resume and dropped the pending session: back to a fresh gate on a new
// socket, with the reason on top and the explicit new-chat choice.
function resumeRefused(msg) {
  resuming = false;
  historyError = t('taskChat.history.failed', { reason: msg.detail || msg.message || '' }).trim();
  messages = [];
  setRunning(false);
  renderTranscript();
  connect();
}

// ── Transcript ──

function listEl() { return root ? root.querySelector('.task-chat-messages') : null; }

function renderTranscript() {
  const list = listEl();
  if (!list) return;
  list.innerHTML = '';
  for (const m of messages) list.appendChild(buildMessageEl(m));
  syncEmptyState();
  syncDialogWidgets();
  scrollToBottom(true);
}

function syncEmptyState() {
  const list = listEl();
  if (!list) return;
  let empty = list.querySelector('.task-chat-empty');
  // The start gate stands in for the empty state.
  if (messages.length || awaitingStart) { if (empty) empty.remove(); return; }
  if (!empty) {
    empty = document.createElement('div');
    empty.className = 'task-chat-empty';
    list.appendChild(empty);
  }
  if (!connected) empty.textContent = t('taskChat.connecting');
  else empty.textContent = t(isProjectChat() ? 'taskChat.project.empty' : 'taskChat.empty');
}

function buildMessageEl(m) {
  const el = document.createElement('div');
  el.className = `task-chat-msg task-chat-msg--${m.role}${m.error ? ' task-chat-msg--error' : ''}`
    + (m.restored ? ' task-chat-msg--restored' : '') + (m.kind ? ` task-chat-msg--${m.kind}` : '');
  if (m.kind === 'resumed') {
    // Drawn from state, so a language switch re-translates it.
    el.setAttribute('role', 'note');
    el.innerHTML = '<div class="task-chat-body"></div>';
    const body = el.querySelector('.task-chat-body');
    const line = document.createElement('span');
    line.className = 'task-chat-resumed-line';
    line.textContent = t('taskChat.history.resumed', { provider: providerName(m.provider) || t('taskChat.assistant') });
    body.appendChild(line);
    if (m.transcriptUnavailable) {
      const note = document.createElement('span');
      note.className = 'task-chat-resumed-note';
      note.textContent = t('taskChat.history.transcriptUnavailable');
      body.appendChild(note);
    }
    m.el = el;
    return el;
  }
  if (m.role === 'assistant') {
    el.innerHTML = `<div class="task-chat-author">${escapeAttr(t('taskChat.assistant'))}</div>`
      // The reply in order (paintAssistant()): progress notes, the tool chips of the calls after
      // each, and the answer, which is always this one `.task-chat-body`.
      + '<div class="task-chat-flow"><div class="task-chat-body task-chat-md" data-block-key="answer"></div></div>'
      // Slot for the task cards and dialogs of this turn.
      + '<div class="task-chat-widgets"></div>'
      + '<div class="task-chat-status" hidden></div>';
  } else {
    el.innerHTML = '<div class="task-chat-body"></div>';
    const body = el.querySelector('.task-chat-body');
    // A user turn shows each image and file where it was inserted, as descriptions and comments
    // do: an image on lines of its own, a file as a chip in the text (TPT9411). A notice is plain
    // text.
    if (m.role === 'user') {
      body.innerHTML = userMessageHtml(m.content, { t });
      linkTranscriptImages(body);
    } else body.textContent = m.content;
    if (m.retry) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'task-chat-retry';
      btn.textContent = m.retryLabel || t('btn.retry');
      btn.addEventListener('click', m.retry);
      el.appendChild(btn);
    }
  }
  m.el = el;
  if (m.role === 'assistant') { paintAssistant(m); paintWidgets(m); }
  else if (m.role === 'user') attachCopyControls(el, m);
  return el;
}

// The reply text without its `ask_user` fence — the dialog widget stands in for it.
function assistantMarkdown(m) {
  return stripAskUserFence(m.content);
}

// (TPT9383) The reply in reading order, laid out by replyBlocks() (task-chat-model.js): each
// progress note the agent wrote before calling tools (`.task-chat-note`), the chips of the calls
// that followed it (`.task-chat-tools`), then the answer (`.task-chat-body`). A segment boundary
// closes the block being written; later text starts the next one. Elements are kept by block key
// and redrawn only when their text changed, so a finished note renders once, an expanded chip
// stays open and a selection inside a note survives the answer streaming below it. The notes
// and chips before the answer carry `task-chat-step`: the work on the way to it.
function paintAssistant(m) {
  const flow = m.el && m.el.querySelector(':scope > .task-chat-flow');
  const body = flow && flow.querySelector(':scope > .task-chat-body');
  if (!body) return;
  // A code block's Copy button focused in the old render moves into the new one: keep its focus.
  const focused = flow.contains(document.activeElement) ? document.activeElement : null;
  const old = new Map([...flow.children].map(el => [el.dataset.blockKey, el]));
  // A chip can change groups between two paints: lend every chip of this reply to every group.
  const chips = new Map([...flow.querySelectorAll(':scope > .task-chat-tools > .task-chat-widget--tool')]
    .map(el => [el.dataset.widgetId, el]));
  let prev = null;
  for (const block of replyBlocks(m)) {
    let el = old.get(block.key);
    old.delete(block.key);
    if (block.kind === 'answer') {
      el = body;
      paintAnswer(m, body, block.text);
    } else if (block.kind === 'note') {
      if (!el) el = flowBlock('task-chat-note task-chat-md', block.key);
      paintBlock(el, `md:${block.text}`, () => renderMarkdown(block.text, { cache: true }));
    } else {
      if (!el) el = flowBlock('task-chat-tools', block.key);
      syncWidgetList(el, block.tools.map(tool => ({ id: tool.id, sig: JSON.stringify(tool), record: tool })), renderToolChip, chips);
    }
    el.classList.toggle('task-chat-step', block.step);
    const want = prev ? prev.nextSibling : flow.firstChild;
    if (el !== want) flow.insertBefore(el, want);
    prev = el;
  }
  for (const el of old.values()) if (el !== body) el.remove();
  m.el.classList.toggle('task-chat-msg--streaming', !!m.streaming);
  attachCopyControls(m.el, m);
  if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

function flowBlock(className, key) {
  const el = document.createElement('div');
  el.className = className;
  el.dataset.blockKey = key;
  return el;
}

// Rewrite a block only when what it shows changed (`sig`): its markdown source, or its typing dots.
function paintBlock(el, sig, html) {
  if (blockSig.get(el) === sig) return;
  blockSig.set(el, sig);
  el.innerHTML = typeof html === 'function' ? html() : html;
  linkTranscriptImages(el);
}

// The answer: re-rendered as it streams (without the renderMarkdown() memo), the typing dots
// while the reply has no answer text yet, and nothing at all — hidden — for a finished reply
// with no text (only widgets: a dialog, a task card).
function paintAnswer(m, body, text) {
  if (text) paintBlock(body, `md:${text}`, () => renderMarkdown(text, { cache: !m.streaming }));
  else paintBlock(body, m.streaming ? 'typing' : '', m.streaming ? TYPING_HTML : '');
  body.hidden = !text && !m.streaming;
}

// ── Copy ──
// Every reply has a Copy action for its answer (its progress notes stay out, TPT9383), every user
// turn one for its whole text, and every code block of a reply one for that block alone. They
// are added by the paint step after each markdown render, never by renderMarkdown() (its
// memoized HTML is shared with the board), so they come back with every re-render of a
// streaming reply. A code block's button is kept by position across re-renders:
// the same element moves into the new block, so a press, its focus and "Copied" are not lost.

function attachCopyControls(msgEl, m) {
  if (!msgEl || !m || (m.role !== 'assistant' && m.role !== 'user')) return;
  let whole = msgEl.querySelector(':scope > .task-chat-msg-copy');
  if (!whole) {
    whole = copyButton('task-chat-msg-copy', 'taskChat.copy.message');
    // A reply's sits on its author line, a user turn's beside the bubble (styles.css).
    const author = msgEl.querySelector(':scope > .task-chat-author');
    if (author) author.after(whole);
    else msgEl.appendChild(whole);
  }
  // A reply still streaming is not done yet; one that is only widgets has no text at all.
  whole.hidden = !!m.streaming || !messageCopyText(m);
  // (TPT9383) A reply with progress notes copies its answer alone, and says so.
  const labelKey = m.role === 'assistant' && replyHasNotes(m) ? 'taskChat.copy.answer' : 'taskChat.copy.message';
  if (whole.dataset.labelKey !== labelKey) {
    whole.dataset.labelKey = labelKey;
    if (!whole.hasAttribute('data-copied')) setCopyLabel(whole, false);
  }
  const kept = codeCopyButtons.get(msgEl) || [];
  // Every code block of the reply, notes and answer alike, in reading order.
  const blocks = [...msgEl.querySelectorAll('.task-chat-md pre')];
  codeCopyButtons.set(msgEl, blocks.map((pre, i) => {
    const btn = kept[i] || copyButton('task-chat-copy', 'taskChat.copy.button');
    pre.appendChild(btn);
    return btn;
  }));
}

function copyButton(cls, labelKey) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = cls;
  btn.dataset.labelKey = labelKey;
  btn.innerHTML = `${ICON_COPY}${ICON_COPIED}<span class="task-chat-copy-label"></span>`;
  setCopyLabel(btn, false);
  btn.addEventListener('click', () => copySnippet(btn));
  return btn;
}

// The label is the button's name (a visually hidden span, inside the transcript's live region, so
// "Copied" is announced) and its tooltip; `data-copied` swaps the icon for a check mark.
function setCopyLabel(btn, copied) {
  const label = t(copied ? 'taskChat.copy.copied' : btn.dataset.labelKey);
  btn.querySelector('.task-chat-copy-label').textContent = label;
  btn.title = label;
  btn.toggleAttribute('data-copied', copied);
}

// What a Copy button puts on the clipboard: a code block's own text (every node of the `pre` but
// the button, less the newline marked ends a block with), or a whole message's markdown source.
function copySnippetText(el) {
  if (!el) return '';
  if (el.tagName === 'PRE') {
    return [...el.childNodes]
      .filter(node => !(node.classList && node.classList.contains('task-chat-copy')))
      .map(node => node.textContent).join('').replace(/\n$/, '');
  }
  return messageCopyText(messages.find(m => m.el === el));
}

// writeClipboardText() tries navigator.clipboard.writeText() first and, when that rejects (logged
// with its real reason), a hidden textarea + document.execCommand('copy') placed beside the button.
// The failure toast is only for a copy that neither path could make.
async function copySnippet(btn) {
  const text = copySnippetText(btn.closest('pre') || btn.closest('.task-chat-msg'));
  if (!text) return;
  const result = await writeClipboardText(text, { anchor: btn });
  if (!result.ok) {
    showToast(t('taskChat.copy.failed'), 'error');
    return;
  }
  clearTimeout(copyResetTimers.get(btn));
  setCopyLabel(btn, true);
  copyResetTimers.set(btn, setTimeout(() => setCopyLabel(btn, false), COPIED_LABEL_MS));
}

function pushMessage(m) {
  // A dialog answer is shown by its dialog alone, never as a turn of its own.
  if (isDialogAnswerTurn(m)) return null;
  const entry = { dialogs: [], tools: [], taskEvents: [], breaks: [], ...m };
  messages.push(entry);
  const list = listEl();
  if (list) {
    syncEmptyState();
    list.appendChild(buildMessageEl(entry));
    scrollToBottom(entry.role === 'user');
  }
  syncDialogWidgets();
  return entry;
}

function removeMessage(m) {
  const i = messages.indexOf(m);
  if (i >= 0) messages.splice(i, 1);
  if (m.el) m.el.remove();
  syncEmptyState();
  syncDialogWidgets();
}

function pushNotice(text, { error = false, retry = null, retryLabel = '', kind = '' } = {}) {
  return pushMessage({ role: 'system', content: text, error, retry, ...(retryLabel ? { retryLabel } : {}), ...(kind ? { kind } : {}) });
}

function streamingMessage() {
  return messages.findLast(m => m.role === 'assistant' && m.streaming) || null;
}

function ensureStreaming() {
  return streamingMessage() || pushMessage({ role: 'assistant', content: '', streaming: true });
}

// The assistant message widget frames belong to: the running turn, else the latest reply
// (a task read-back can arrive just after its turn closed).
function widgetTarget() {
  return streamingMessage() || messages.findLast(m => m.role === 'assistant') || null;
}

// Re-render the streaming reply at most once per frame, however many chunks arrive.
function schedulePaint() {
  if (renderFrame) return;
  renderFrame = requestAnimationFrame(() => {
    renderFrame = 0;
    const m = streamingMessage();
    if (m) { paintAssistant(m); scrollToBottom(false); }
  });
}

function setStatus(text) {
  const m = streamingMessage();
  const el = m && m.el && m.el.querySelector('.task-chat-status');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
  scrollToBottom(false);
}

function finishStreaming(finalContent) {
  const m = streamingMessage();
  if (!m) return null;
  // The final text is the streamed one, at most trimmed: keep the streamed copy, which the
  // segment boundaries and the tools' `at` count in. A different text (nothing streamed, a
  // provider's own result) replaces it, and its boundaries no longer describe it.
  if (typeof finalContent === 'string' && finalContent && finalContent.trim() !== m.content.trim()) {
    m.content = finalContent;
    m.breaks = [];
  }
  m.streaming = false;
  const status = m.el && m.el.querySelector('.task-chat-status');
  if (status) { status.hidden = true; status.textContent = ''; }
  if (!assistantMarkdown(m) && !hasWidgets(m)) { removeMessage(m); return null; }
  paintAssistant(m);
  scrollToBottom(false);
  return m;
}

function scrollToBottom(force) {
  const scroller = root && root.querySelector('.task-chat-scroll');
  if (!scroller) return;
  if (force) stickToBottom = true;
  const jump = root.querySelector('.task-chat-jump');
  if (stickToBottom) {
    scroller.scrollTop = scroller.scrollHeight;
    jump.hidden = true;
  } else {
    jump.hidden = false;
  }
}

// ── Widgets ──
// Each assistant message has a `.task-chat-widgets` slot holding, in this order, the cards of
// the tasks the turn created or updated and the dialogs it asked. Its tool chips are part of the
// reply's flow, between the runs of text they came between (paintAssistant()).

const WIDGET_GROUPS = ['task-chat-tasks', 'task-chat-dialogs'];

function fromHtml(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return tpl.content.firstElementChild;
}

function widgetGroup(slot, cls) {
  let el = slot.querySelector(`:scope > .${cls}`);
  if (el) return el;
  el = document.createElement('div');
  el.className = cls;
  const after = WIDGET_GROUPS.slice(WIDGET_GROUPS.indexOf(cls) + 1)
    .map(c => slot.querySelector(`:scope > .${c}`)).find(Boolean);
  slot.insertBefore(el, after || null);
  return el;
}

// Reconcile one group's elements with its records `[{ id, sig, record }]`. An element whose
// record did not change is kept as it is, so an expanded chip or a half-filled dialog survives
// later frames. `pool` (id -> element) lends elements of other groups: a chip whose call moved
// into this group keeps its element.
function syncWidgetList(group, items, build, pool = null) {
  const old = new Map([...group.children].map(el => [el.dataset.widgetId, el]));
  let prev = null;
  for (const item of items) {
    const id = String(item.id);
    let el = old.get(id) || (pool && pool.get(id)) || null;
    if (!el || widgetSig.get(el) !== item.sig) {
      const next = build(item.record, el);
      if (!next) continue;
      next.dataset.widgetId = id;
      widgetSig.set(next, item.sig);
      if (el) el.replaceWith(next);
      el = next;
    }
    old.delete(id);
    if (pool) pool.delete(id);
    const want = prev ? prev.nextSibling : group.firstChild;
    if (el !== want) group.insertBefore(el, want);
    prev = el;
  }
  for (const el of old.values()) el.remove();
}

function syncWidgetGroup(slot, cls, items, build) {
  if (!items.length && !slot.querySelector(`:scope > .${cls}`)) return;
  const group = widgetGroup(slot, cls);
  syncWidgetList(group, items, build);
  if (!group.children.length) group.remove();
}

function paintWidgets(m) {
  const slot = m.el && m.el.querySelector('.task-chat-widgets');
  if (!slot) return;
  syncWidgetGroup(slot, 'task-chat-tasks',
    collapseTaskEvents(m.taskEvents).map(entry => ({ id: entry.id, sig: JSON.stringify([entry.action, entry.task]), record: entry })),
    renderTaskWidget);
  // A dialog is built once (sig = its id); its open / answered state is synced separately.
  syncWidgetGroup(slot, 'task-chat-dialogs',
    (m.dialogs || []).filter(dialog => dialog && dialog.id != null).map(dialog => ({ id: dialog.id, sig: String(dialog.id), record: dialog })),
    dialog => renderDialogWidget(m, dialog));
}

// A tool call as a chip: what it read or wrote. One with arguments or an error expands.
function renderToolChip(tool, previous) {
  const open = !!(previous && previous.classList.contains('task-chat-widget--open'));
  const el = fromHtml(toolChipHtml(tool, { t, open }));
  const button = el.querySelector('button.task-chat-tool-chip');
  const detail = el.querySelector('.task-chat-tool-detail');
  if (button && detail) {
    button.addEventListener('click', () => {
      const expand = detail.hidden;
      detail.hidden = !expand;
      button.setAttribute('aria-expanded', expand ? 'true' : 'false');
      el.classList.toggle('task-chat-widget--open', expand);
      scrollToBottom(false);
    });
  }
  return el;
}

// A task the agent created or updated, drawn with the board's own card in its inert `preview`
// form. Click / Enter / Space opens the Task Edit Modal above this window.
function renderTaskWidget(entry) {
  const key = String(entry.id);
  const task = {
    ...entry.task,
    id: entry.task.id || key,
    title: entry.task.title || key,
    description: entry.task.description || '',
    tags: entry.task.tags || [],
    dependencies: entry.task.dependencies || [],
  };
  const el = document.createElement('div');
  el.className = 'task-chat-widget task-chat-widget--task';
  el.dataset.action = entry.action;
  el.dataset.taskKey = key;
  el.setAttribute('role', 'button');
  el.tabIndex = 0;
  const label = t('taskChat.task.open', { key });
  el.title = label;
  el.setAttribute('aria-label', label);
  let cardHtml;
  try {
    cardHtml = renderCard(task, { preview: true });
  } catch {
    // The board's status registry is not ready (or the task is malformed): key and title only.
    cardHtml = `<div class="task-chat-task-fallback"><span class="task-chat-key">${escapeAttr(key)}</span> ${escapeAttr(task.title)}</div>`;
  }
  el.innerHTML = `<span class="task-chat-task-badge">${escapeAttr(t(entry.action === 'created' ? 'taskChat.task.created' : 'taskChat.task.updated'))}</span>${cardHtml}`;
  const open = () => openTaskFromChat(key, el);
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => {
    if (e.target === el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); }
  });
  return el;
}

// Editable, without the footer actions (Start, Reiterate, Delete): each opens a terminal or a
// board dialog underneath this window. A save is reported to the server, which tells the agent
// about it with the next user turn.
function openTaskFromChat(key, trigger) {
  if (embedded && embedded.onOpenTask) { embedded.onOpenTask(key); return; }
  const chatId = chat && chat.sessionId;
  const socket = ws;
  Promise.resolve(openTaskEditModal(key, {
    trigger,
    hideActions: true,
    onSaved: () => {
      if (chat && chat.sessionId === chatId && ws === socket && connected) {
        wsSend(ws, WS_SEND_TYPES.TASK_CHAT_TASK_EDITED, { taskKey: key });
      }
    },
  })).catch((err) => console.warn('[task-chat] Could not open task', key, err));
}

// open / waiting / answered / skipped — the rule is dialogState() in task-chat-model.js.
function widgetState(m, dialog) {
  return dialogState({ messages, message: m, dialog, connected, running });
}

function readDialog(el, dialog) {
  const toggles = [...el.querySelectorAll('.task-chat-dialog-options input:checked:not(.task-chat-dialog-other)')];
  const otherOn = toggles.some(input => input.value === 'other');
  return dialogSubmission(dialog, {
    picked: toggles.filter(input => input.value !== 'other').map(input => Number(input.value)),
    other: otherOn ? el.querySelector('.task-chat-dialog-other').value : '',
  });
}

function applyDialogState(el, m, dialog) {
  const state = widgetState(m, dialog);
  el.dataset.state = state;
  el.disabled = state !== 'open';
  const submit = el.querySelector('.task-chat-dialog-submit');
  const caption = el.querySelector('.task-chat-dialog-state');
  const other = el.querySelector('.task-chat-dialog-other');
  const otherAnswer = el.querySelector('.task-chat-dialog-other-answer');
  const free = state === 'answered' ? (dialog.answer.other || '') : '';
  if (state === 'answered') {
    const picked = new Set(Array.isArray(dialog.answer.indexes) ? dialog.answer.indexes : []);
    for (const input of el.querySelectorAll('.task-chat-dialog-options input:not(.task-chat-dialog-other)')) {
      input.checked = input.value === 'other' ? !!free : picked.has(Number(input.value));
    }
    other.value = free;
  }
  // The dialog is the answer's only rendering: a free-text answer shows in full, wrapped, where
  // the one-line input was. A dialog that opens again gets the input back with that text in it.
  otherAnswer.textContent = free;
  otherAnswer.hidden = !free;
  other.hidden = !!free;
  caption.textContent = state === 'answered' ? t('taskChat.dialog.answered') : (state === 'skipped' ? t('taskChat.dialog.skipped') : '');
  submit.hidden = state === 'answered' || state === 'skipped';
  submit.disabled = state !== 'open' || !readDialog(el, dialog);
}

// The agent's question as a form: one option per row (radio or checkbox), a free-text Other,
// and Submit. Answering locks it with the picks — the answer's only rendering in the transcript.
function renderDialogWidget(m, dialog) {
  const el = fromHtml(dialogWidgetHtml(dialog, { t, name: `task-chat-dlg-${++widgetSeq}` }));
  if (!el) return null;
  // A re-sent frame replaces the record in m.dialogs (upsertById) while this element is kept:
  // read and answer the current one, the record syncDialogWidgets() checks.
  const current = () => (m.dialogs || []).find(d => d && String(d.id) === String(dialog.id)) || dialog;
  const other = el.querySelector('.task-chat-dialog-other');
  const otherToggle = el.querySelector('.task-chat-dialog-options input[value="other"]');
  const submit = el.querySelector('.task-chat-dialog-submit');
  const sync = () => { submit.disabled = el.disabled || !readDialog(el, current()); };
  el.addEventListener('change', (e) => {
    if (e.target === otherToggle && otherToggle.checked) other.focus();
    sync();
  });
  other.addEventListener('input', () => {
    if (other.value.trim()) otherToggle.checked = true;
    sync();
  });
  other.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitDialog(el, m, current()); }
  });
  submit.addEventListener('click', () => submitDialog(el, m, current()));
  applyDialogState(el, m, dialog);
  return el;
}

function submitDialog(el, m, dialog) {
  if (!ws || widgetState(m, dialog) !== 'open') return;
  const submission = readDialog(el, dialog);
  if (!submission) return;
  wsSend(ws, WS_SEND_TYPES.TASK_CHAT_ANSWER, { ...submission, model: selection || undefined, effort: sentEffort() });
  // The server stores the same answer and starts the turn; show both right away. The dialog,
  // locked with the picks, stands for the answer: no user turn of its own under it.
  dialog.answer = localAnswer(dialog, submission);
  applyDialogState(el, m, dialog);
  pushMessage({ role: 'assistant', content: '', streaming: true });
  scrollToBottom(true);
  pendingAnswer = { dialog };
  setRunning(true);
}

function syncDialogWidgets() {
  for (const m of messages) {
    if (!m.el || !Array.isArray(m.dialogs) || !m.dialogs.length) continue;
    for (const el of m.el.querySelectorAll('.task-chat-dialogs > .task-chat-widget--dialog')) {
      const dialog = m.dialogs.find(d => String(d.id) === el.dataset.widgetId);
      if (dialog) applyDialogState(el, m, dialog);
    }
  }
}

// The server refused the answer before starting a turn (bad pick, dialog no longer open, model
// unavailable): take the optimistic turn back and re-open the dialog.
function revertPendingAnswer() {
  const pending = pendingAnswer;
  pendingAnswer = null;
  if (!pending) return false;
  delete pending.dialog.answer;
  const partial = streamingMessage();
  if (partial) removeMessage(partial);
  return true;
}

// The user saved a task from one of this chat's cards: redraw every card of it.
function applyEditedTask(task) {
  for (const m of messages) {
    let touched = false;
    for (const event of m.taskEvents || []) {
      if (event.task && event.task.id === task.id) { event.task = task; touched = true; }
    }
    if (touched) paintWidgets(m);
  }
}

// ── Composer ──

// ── Attachments ──
// The objective chat's Embed control (embed-menu.js), clipboard image paste (task-board.js
// attachImagePaste) and file drop, all inserting their markdown reference into the composer
// textarea at the caret (insertAtCursor()) — so the reference is part of the `task-chat-message`
// content, and an image shows in the sent turn where it was inserted. Swapping an uploaded
// image's `blob:` placeholder for its URL keeps the caret (setValueKeepingCaret()). The Embed
// control lives in the composer only, never on the start gate; the drop target is the whole
// panel, so a file dropped before Start waits in the composer draft for the first message.

function wireAttachments(input) {
  const gen = ++uploadGen;
  const live = () => gen === uploadGen && !!root;
  const started = () => {
    if (!live()) return;
    uploadsPending++;
    syncComposer();
  };
  const settled = () => {
    if (!live()) return;
    uploadsPending = Math.max(0, uploadsPending - 1);
    if (!uploadsPending) {
      // A failed image upload leaves its blob placeholder behind. The caret stays where it was,
      // so the next paste or Embed still goes in at the caret.
      if (setValueKeepingCaret(input, stripPendingImageRefs(input.value))) { rememberDraft(); growInput(); }
    }
    syncComposer();
  };
  const imageOpts = {
    // A task chat links its images to the task, as the spec chat does.
    taskKey: chat && chat.kind === 'task' ? chat.key : null,
    onFileDetected: started,
    onUploaded: settled,
    onUploadError: (file, err) => {
      if (live()) {
        const name = (file && file.name) || t('taskChat.embed.image');
        showToast(t('taskChat.embed.error', { name, msg: (err && err.message) || '' }), 'error');
      }
      settled();
    },
  };
  // uploadAttachmentFile() shows its own progress and error toasts and never rejects.
  const onFileUpload = (upload) => {
    if (!live()) return;
    started();
    Promise.resolve(upload).then(settled, settled);
  };
  const labels = {
    image: () => t('taskChat.embed.image'),
    file: () => t('taskChat.embed.file'),
    fileTitle: () => t('taskChat.embed.fileTooltip'),
  };
  attachImagePaste(input, null, imageOpts);
  attachEmbedMenu(root.querySelector('.task-chat-embed-slot .embed-menu-wrap'), input, { imageOpts, onFileUpload, labels });
  attachFileDrop(root.querySelector('.task-chat-panel'), input, { imageOpts, onFileUpload, activeClass: 'task-chat-panel--drop' });
}

// The input's height follows its text (the composer has no resize handle), up to 30% of the window.
// (TPT9410) So does the attachment strip under it (embed-menu.js): it follows typing by itself,
// and this brings it up to date after a write with no input event — a restored draft, a send.
function growInput() {
  const input = root && root.querySelector('.task-chat-input');
  if (!input) return;
  autoGrowTextarea(input, Math.round(window.innerHeight * 0.3));
  renderAttachmentStrip(input);
}

// The composer is display: none while the first connect is still deciding between restore and the
// start gate (task-chat-panel--connecting) and while the gate is up (task-chat-panel--gated), and a
// hidden textarea measures zero height: the draft renderWindow() restored, or a file dropped on the
// gate, would show one row tall. Once neither class hides it any more, growInput() measures it
// again, and a transcript that was at its end stays there above the taller composer. Called by
// syncComposer() and syncStartGate(), which toggle those classes.
function syncComposerShown() {
  const panel = root && root.querySelector('.task-chat-panel');
  if (!panel) return;
  const hidden = panel.classList.contains('task-chat-panel--connecting') || panel.classList.contains('task-chat-panel--gated');
  const shown = composerHidden && !hidden;
  composerHidden = hidden;
  if (!shown) return;
  growInput();
  if (stickToBottom) scrollToBottom(false);
}

function setRunning(value) {
  running = !!value;
  syncComposer();
  syncDialogWidgets();
}

// Every change of the socket state repaints the dialogs too: a reattach restores the history
// (and closes a finished turn) before its `config` frame, so its dialogs are built `waiting`.
function setConnected(value) {
  connected = !!value;
  syncComposer();
  syncDialogWidgets();
}

function syncComposer() {
  if (!root) return;
  const input = root.querySelector('.task-chat-input');
  const send = root.querySelector('.task-chat-send');
  const stop = root.querySelector('.task-chat-stop');
  voiceRecorder?.setLocked(!connected || running || awaitingStart || resuming);
  send.hidden = running;
  stop.hidden = !running;
  if (!running) stop.disabled = false;
  send.disabled = !connected || running || awaitingStart || resuming || uploadsPending > 0 || !input.value.trim();
  const uploading = root.querySelector('.task-chat-upload-status');
  uploading.hidden = uploadsPending === 0;
  uploading.textContent = uploadsPending ? t('taskChat.embed.uploading') : '';
  root.querySelector('.task-chat-hint').hidden = uploadsPending > 0;
  // (TPT9551) The Model pickers lock while a turn runs: a model or effort picked now would apply
  // to no turn, and the server refuses a switch mid-turn.
  if (selectorLocked !== null && selectorLocked !== running) renderSelector();
  // No composer until there is a chat to type into: while the first connect is still deciding
  // between restore and the start gate, and while the gate is up.
  root.querySelector('.task-chat-panel').classList.toggle('task-chat-panel--connecting', !connected && !messages.length);
  // Keep assistive tech from announcing every streamed re-render; the finished reply is read once.
  root.querySelector('.task-chat-messages').setAttribute('aria-busy', running ? 'true' : 'false');
  root.querySelector('.task-chat-panel').classList.toggle('task-chat-panel--running', running);
  syncComposerShown();
}

function sendMessage() {
  if (!root || !connected || running || awaitingStart || resuming || uploadsPending > 0 || ws?.readyState !== WebSocket.OPEN) return;
  const input = root.querySelector('.task-chat-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  growInput();
  pushMessage({ role: 'user', content: text });
  pushMessage({ role: 'assistant', content: '', streaming: true });
  setRunning(true);
  wsSend(ws, WS_SEND_TYPES.TASK_CHAT_MESSAGE, { content: text, model: selection || undefined, effort: sentEffort() });
  clearDraft();
}

function stopTurn() {
  if (!running) return;
  root.querySelector('.task-chat-stop').disabled = true;
  wsSend(ws, WS_SEND_TYPES.ABORT, {});
}

// ── Connection ──

function detachSocket() {
  if (!ws) return;
  const old = ws;
  ws = null;
  old.onopen = old.onmessage = old.onerror = old.onclose = null;
  try { old.close(); } catch { /* already closed */ }
}

function connect() {
  detachSocket();
  setConnected(false);
  sawReset = false;
  ended = false;
  resetSelection = '';
  resetEffort = null;
  pendingAnswer = null;
  awaitingStart = false;
  starting = false;
  resuming = false;
  listOnTurn = false;
  syncStartGate();
  const socket = new WebSocket(buildWsUrl(chat.sessionId));
  ws = socket;
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleFrame(msg);
  };
  socket.onerror = () => {};
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    setConnected(false);
    // A gate on a dead socket cannot start anything; the notice below offers the reconnect.
    awaitingStart = false;
    syncStartGate();
    finishStreaming();
    setRunning(false);
    // After `chat-ended` the transcript already says why the socket went away.
    if (root && !ended) pushNotice(t('taskChat.error.disconnected'), { error: true, retry: reconnect });
  };
  syncEmptyState();
  syncComposer();
}

function reconnect() {
  messages = [];
  setRunning(false);
  renderTranscript();
  connect();
}

// Drop the server session (if any) and begin a new chat. The kill is confirmed by
// `chat-ended` before reconnecting, so the new socket cannot race onto the old session.
function startFresh() {
  wantFresh = true;
  messages = [];
  setRunning(false);
  renderTranscript();
  if (ws && ws.readyState === WebSocket.OPEN && sawReset) {
    wsSend(ws, WS_SEND_TYPES.KILL, {});
    clearTimeout(freshTimer);
    freshTimer = setTimeout(() => { if (wantFresh && root) connect(); }, FRESH_START_TIMEOUT_MS);
  } else {
    connect();
  }
}

const PROGRESS_KEYS = {
  spawned: 'taskChat.status.starting',
  'cli-init': 'taskChat.status.initializing',
  'model-thinking': 'taskChat.status.thinking',
  working: 'taskChat.status.working',
  'pi-retry': 'taskChat.status.retrying',
  'pi-compaction': 'taskChat.status.compacting',
};

function turnFailed(text, { chatContinues = false } = {}) {
  // Terminal provider failures can retain a resumable chat even before its first
  // completed reply. Only offer a fresh chat when no continuation is known.
  const established = chatContinues || messages.some(m => m.role === 'assistant' && !m.streaming);
  finishStreaming();
  setRunning(false);
  pushNotice(text, { error: true, retry: established ? null : startFresh });
}

function turnStillRunning(text) {
  revertPendingAnswer();
  ensureStreaming();
  setRunning(true);
  pushNotice(text, { error: true });
}

// The server removed the turn: discard its partial reply and return its submission. An
// objective check's turn (`objectiveCheck` on its reply) had no submission of the user's.
function restoreDroppedTurn() {
  pendingAnswer = null;
  const partial = streamingMessage();
  if (partial) removeMessage(partial);
  if (partial && partial.objectiveCheck) return;
  const last = lastTurnMessage(messages);
  if (last && last.role === 'user') {
    removeMessage(last);
    const input = root.querySelector('.task-chat-input');
    if (!input.value.trim()) { input.value = last.content; rememberDraft(); growInput(); }
  } else {
    // Dialog answers have no user bubble; the dialog keeps the picks to resend.
    const dialog = answeredDialog(last);
    if (dialog) delete dialog.answer;
  }
}

// Frames that can only come from a turn that started — the answer that began it was accepted.
const TURN_FRAMES = new Set([
  WS_RECV_TYPES.DATA, 'objective-progress', 'objective-thinking', 'objective-retry',
  WS_RECV_TYPES.OBJECTIVE_RESULT, WS_RECV_TYPES.CHAT_READY, WS_RECV_TYPES.EXIT,
  WS_RECV_TYPES.TASK_CHAT_DIALOG, WS_RECV_TYPES.TASK_CHAT_TOOL, WS_RECV_TYPES.TASK_CHAT_TASK,
  WS_RECV_TYPES.TASK_CHAT_OBJECTIVE_CHECK, WS_RECV_TYPES.TASK_CHAT_SEGMENT,
]);

function handleFrame(msg) {
  if (pendingAnswer && TURN_FRAMES.has(msg.type)) pendingAnswer = null;
  // (TPT9116) The chat started here is running: its left-menu row exists now.
  if (listOnTurn && TURN_FRAMES.has(msg.type)) { listOnTurn = false; refreshSessionsNav(true); }
  switch (msg.type) {
    case WS_RECV_TYPES.CHAT_HISTORY_RESET: {
      sawReset = true;
      resetSelection = msg.objectiveSelection || '';
      // (TPT9551) The effort that session runs at, picked with its model; null: the server's default.
      resetEffort = msg.objectiveEffort ?? null;
      // History without even the generated seed is a session that cannot continue.
      if (!msg.running && !(Array.isArray(msg.messages) && msg.messages.length)) wantFresh = true;
      const checking = msg.running && Array.isArray(msg.messages) && isObjectiveCheckTurn(msg.messages[msg.messages.length - 1]);
      messages = visibleHistory(msg.messages);
      if (msg.title) applyProjectChatTitle(msg.title);
      if (msg.running) {
        messages.push({ role: 'assistant', content: '', streaming: true, dialogs: [], tools: [], taskEvents: [], breaks: [], ...(checking ? { objectiveCheck: true } : {}) });
      }
      renderTranscript();
      setRunning(msg.running);
      if (checking) setStatus(t('taskChat.status.objectiveCheck'));
      break;
    }

    case WS_RECV_TYPES.CHAT_HISTORY_RESUMED:
      applyResumed(msg);
      break;

    // The provider answered from a new session instead of the restored one.
    case WS_RECV_TYPES.CHAT_HISTORY_CHANGED:
      pushNotice(t('taskChat.history.changed'), { error: true });
      break;

    // Last frame of every connect, fresh or reattached — the point where both are known.
    case 'config': {
      setConnected(true);
      // (TPT9551) An existing chat shows and keeps the effort its session runs at, as its model.
      if (sawReset) effort = resetEffort;
      applyProviders(
        Array.isArray(msg.objectiveProviders) ? msg.objectiveProviders : providers,
        sawReset ? resetSelection : '',
      );
      if (wantFresh && sawReset) {
        startFresh();
        break;
      }
      syncEmptyState();
      syncComposer();
      // (TPT9268/TPT9271) A preselected model is applied once, here, where it is known whether a chat exists.
      const launch = chat && chat.launch;
      if (chat) chat.launch = null;
      if (!sawReset) {
        // No session behind this socket: wait for the user's model choice and Start chat.
        wantFresh = false;
        clearTimeout(freshTimer);
        if (launch) gateFromLaunch(launch);
        else showStartGate();
      } else {
        if (launch) adoptLaunchModel(launch);
        focusComposer();
      }
      break;
    }

    case WS_RECV_TYPES.DATA: {
      const m = ensureStreaming();
      if (!running) setRunning(true);
      m.content += msg.data || '';
      setStatus('');
      schedulePaint();
      break;
    }

    case 'objective-progress': {
      if (msg.stage === 'tool') setStatus(t('taskChat.status.tool', { tool: shortToolName(msg.name) }));
      else if (PROGRESS_KEYS[msg.stage]) setStatus(t(PROGRESS_KEYS[msg.stage]));
      break;
    }

    case 'objective-thinking': {
      const m = streamingMessage();
      if (m && !m.content) setStatus(t('taskChat.status.thinking'));
      break;
    }

    case 'objective-retry':
      setStatus(t('taskChat.status.retrying'));
      break;

    case WS_RECV_TYPES.OBJECTIVE_RESULT: {
      const content = typeof msg.content === 'string' ? msg.content : '';
      if (!finishStreaming(content) && content) {
        // A turn that finished while no window was attached is flushed after the history,
        // which normally holds it already (its stored text untrimmed, this one maybe trimmed).
        const last = messages.findLast(m => m.role === 'assistant');
        if (!last || String(last.content || '').trim() !== content.trim()) pushMessage({ role: 'assistant', content });
      }
      setRunning(false);
      break;
    }

    case WS_RECV_TYPES.CHAT_READY:
    case WS_RECV_TYPES.EXIT:
      finishStreaming();
      setRunning(false);
      break;

    case WS_RECV_TYPES.GENERATION_ABORTED: {
      restoreDroppedTurn();
      setRunning(false);
      break;
    }

    // The server checks the tasks this chat created and asks the agent, in a turn of its own with
    // no user message, to put related ones under an objective: its reply streams like any other.
    case WS_RECV_TYPES.TASK_CHAT_OBJECTIVE_CHECK: {
      finishStreaming();
      const m = ensureStreaming();
      m.objectiveCheck = true;
      setRunning(true);
      setStatus(t('taskChat.status.objectiveCheck'));
      break;
    }

    case WS_RECV_TYPES.RESTARTED:
      messages = [];
      renderTranscript();
      pushMessage({ role: 'assistant', content: '', streaming: true });
      setRunning(true);
      break;

    case WS_RECV_TYPES.TASK_CHAT_DIALOG: {
      const m = widgetTarget();
      if (m && msg.dialog) {
        upsertById(m.dialogs, msg.dialog);
        paintAssistant(m);
        paintWidgets(m);
        scrollToBottom(false);
      }
      break;
    }

    // (TPT9383) A run of the reply's text ended: the block being written is closed, the chips
    // of the calls that follow land after it, and later text starts a new block.
    case WS_RECV_TYPES.TASK_CHAT_SEGMENT: {
      const m = streamingMessage();
      if (!m) break;
      m.breaks = withBreak(m.breaks, msg.at);
      paintAssistant(m);
      scrollToBottom(false);
      break;
    }

    case WS_RECV_TYPES.TASK_CHAT_TOOL: {
      const m = widgetTarget();
      if (!m || !msg.tool) break;
      upsertById(m.tools, msg.tool);
      // Chips are part of the reply's flow, between the runs of text they came between.
      paintAssistant(m);
      if (msg.tool.status === 'running') {
        setStatus(t('taskChat.status.tool', { tool: shortToolName(msg.tool.tool || msg.tool.name) }));
      } else {
        scrollToBottom(false);
      }
      break;
    }

    case WS_RECV_TYPES.TASK_CHAT_TASK: {
      const m = widgetTarget();
      if (m && msg.task) {
        upsertById(m.taskEvents, { id: msg.toolId, action: msg.action, task: msg.task });
        paintWidgets(m);
        scrollToBottom(false);
      }
      break;
    }

    case WS_RECV_TYPES.TASK_CHAT_TASK_EDITED: {
      if (!msg.task || !msg.task.id) break;
      applyEditedTask(msg.task);
      // `changed` is empty when the save touched nothing the agent reasons about.
      if (Array.isArray(msg.changed) && msg.changed.length) {
        const text = t('taskChat.edit.queued', { key: msg.task.id });
        const last = messages[messages.length - 1];
        if (!last || last.role !== 'system' || last.content !== text) pushNotice(text);
      }
      break;
    }

    case 'objective-error': {
      if (msg.droppedUserTurn === true) restoreDroppedTurn();
      const reason = msg.reason || 'error';
      if (reason === 'turn-in-progress') {
        turnStillRunning(msg.detail || msg.message || t('taskChat.error.selection'));
        break;
      }
      if (reason === 'history-unavailable') {
        pendingAnswer = null;
        if (resuming) { resumeRefused(msg); break; }
        // A resumed chat lost its saved session mid-way: say so, and offer a new chat.
        finishStreaming();
        setRunning(false);
        pushNotice(msg.detail || msg.message || t('taskChat.history.failed', { reason: '' }), {
          error: true, retry: startFresh, retryLabel: t('taskChat.history.newChat'),
        });
        break;
      }
      let text;
      if (reason === 'session-gone') text = t('taskChat.error.sessionGone');
      else if (reason === 'provider-unavailable') text = msg.detail || t('taskChat.error.selection');
      // The model takes no tool definitions (pi-session.js toolCompatMessage): the server's own sentence, alone.
      else if (reason === 'model-no-tools') text = msg.detail || msg.message || t('taskChat.error.turn', { reason });
      else text = t('taskChat.error.turn', { reason }) + ((msg.detail || msg.message) ? ` ${msg.detail || msg.message}` : '');
      if (reason === 'session-gone') {
        pendingAnswer = null;
        finishStreaming();
        setRunning(false);
        pushNotice(text, { error: true, retry: startFresh });
      } else if (reason === 'provider-unavailable' && revertPendingAnswer()) {
        // Refused before the answer was stored: the dialog is open again for another model.
        setRunning(false);
        pushNotice(text, { error: true });
      } else {
        pendingAnswer = null;
        turnFailed(text, { chatContinues: msg.chatContinues === true });
      }
      break;
    }

    case WS_RECV_TYPES.ERROR:
      if (msg.reason === 'turn-in-progress') {
        turnStillRunning(msg.message || t('taskChat.error.selection'));
        break;
      }
      if (revertPendingAnswer()) {
        setRunning(false);
        pushNotice(msg.message || t('taskChat.error.turn', { reason: 'error' }), { error: true });
        break;
      }
      turnFailed(msg.message || t('taskChat.error.turn', { reason: 'error' }));
      break;

    case WS_RECV_TYPES.PROJECT_CHAT_TITLED:
      applyProjectChatTitle(msg.title);
      break;

    case WS_RECV_TYPES.CHAT_ENDED:
      if (msg.reason === 'account-changed') {
        const onClosed = embedded?.onClosed;
        close();
        onClosed?.();
        break;
      }
      clearTimeout(freshTimer);
      if (isProjectChat()) refreshSessionsNav(true);
      if (wantFresh) { connect(); break; }
      ended = true;
      setConnected(false);
      finishStreaming();
      setRunning(false);
      pushNotice(t('taskChat.ended'), { retry: startFresh });
      break;

    case WS_RECV_TYPES.DETACHED: {
      showToast(t('taskChat.detached'));
      const onClosed = embedded && embedded.onClosed;
      close();
      if (onClosed) onClosed();
      break;
    }

    default:
      break;
  }
}
