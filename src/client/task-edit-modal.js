// Task Edit modal controller. Board and shared-form commands are configured by the page shell.
// Importing this module does not initialize the board, terminal, or chat modules.
import state from './state.js';
import { t, tc } from './i18n.js';
import { queueReasonText } from './queue-reason.js';
import { piTaskPickError } from './pi-task-models.js';
import { agentModelOptions, ensureAgentModels, DEFAULT_EFFORT, EFFORT_LEVELS, EFFORT_LABELS } from './constants.js';
import { statusNames, statusLabel, statusColor, isActiveName, isInProgressName, startName } from './status-registry.js';
import { sessionButtonMode, SESSION_BUTTON_MODES } from './session-button-state.js';
import { hasTaskSession } from './dependency-status.js';
import { escapeAttr, insertAtCursor, setValueKeepingCaret, caretMapper, renderMarkdown, renderSprintCombobox, initSprintCombobox, showToast, showBoardLoader, hideBoardLoader, showActionBanner, hideActionBanner, taskOpenErrorLabel, sprintRecordMax } from './utils.js';
import { api, isTransportError, errorDetail } from './api-client.js';
import { loadTaskForAction } from './task-fetch.js';
import { isTaskDiscussing, lockIntentOf, lockMessageKey } from './discuss-lock.js';
import { taskEditLockKey, isTaskEditRefusal } from './task-edit-rule.js';
import { buildMentionCandidates, highlightMentionsInHtml, AGENT_HANDLES } from './mention-highlight.js';
import { parseReplyCitation, buildReplyCitation } from './comment-reply.js';
import { sanitizeMarkdownHtml } from './markdown-sanitize.js';
import { diffWords, opsToRanges, highlightPlainText, normalizeRaw, summarizeMetadata, collectTextSegments, applyRanges, markStructuralBlockChanges, mapRenderedOffsetToRaw } from './modified-task-diff.js';
import { hydrateModifiedCard } from './modified-task-merge.js';
import { attachAudioRecorder } from './audio-recorder.js';
import { clearAttention, mergeSessionsSnapshot } from './attention-state.js';
import { syncActivityChips, activityIds, markActivityRead, unmarkActivityRead } from './task-activity.js';
import { taskHasNullSprint } from './board-count-domain.js';
import { groupNoun, groupTitle, getSprintsEnabled, projectPermissionMode } from './group-label.js';
import { perfStart, perfEnd } from './perf-log.js';
import { tagDescription, filterTagOptions } from './tag-match.js';
import { showActionConfirm } from './action-confirm.js';
import { maybeShowFrontierBypassNotice, maybeShowFrontierPickNotice } from './frontier-effort-notice.js';
import { rememberAgentPick } from './agent-pick-memory.js';
import { buildTaskModeOptions, normalizePermissionMode, effectivePermissionMode, normalizeCowboyScope, cowboyModeOptions } from './permission-mode.js';
import { renderPermissionModeSelect, bindPermissionModeSelect } from './permission-mode-select.js';
import { activateDialogFocus } from './dialog-focus.js';
import { openImageLightbox, isImageLightboxOpen } from './image-lightbox.js';
import { embedMenuHtml, attachEmbedMenu, attachFileDrop, closeOpenEmbedMenu, renderAttachmentStrip } from './embed-menu.js';
import { stripPendingImageRefsAt } from './task-chat-model.js';
import { findPendingImageRefs, tidyImageBlocks } from './attachment-markup.js';
import { isTaskKeyLike } from '../server/task-key-format.js';

let commands;
export function configureTaskEditModal(boardCommands) {
  commands = boardCommands;
}

// The board socket's `blob:` → URL swap for an image whose placeholder textarea is gone: the
// description editor it went into was closed (and maybe opened again since, holding the draft's
// copy of the placeholder). A caret remembered for the closed editor follows the swap.
export function replaceModalImageBlobUrl(blobUrl, url) {
  if (!_modalState?.draft?.description?.includes(blobUrl)) return false;
  const editor = _modalState._descEditor?.ta;
  if (editor?.isConnected && editor.value.includes(blobUrl)) {
    setValueKeepingCaret(editor, editor.value.split(blobUrl).join(url));
    editor.dispatchEvent(new Event('input', { bubbles: true })); // the editor syncs the draft
    return true;
  }
  _setClosedDescription(_modalState, _modalState.draft.description.split(blobUrl).join(url));
  return true;
}

let _modalState = null;
let _modalDialogFocus = null;
let _mentionDropdown = null;
let _mentionState = null;
let _taskEditNavigationHandler = null;

export function registerTaskEditNavigation(handler) {
  _taskEditNavigationHandler = typeof handler === 'function' ? handler : null;
}

export function openTaskEditModalFromTerminal(taskId) {
  if (!taskId) return Promise.resolve();
  if (_taskEditNavigationHandler) return _taskEditNavigationHandler(taskId);
  state.activeTab = 'board';
  document.dispatchEvent(new Event('tiptask:reload'));
  return openTaskEditModal(taskId);
}

let _commentSeenObserver = null;
let _notifSeenObserver = null; // (TPT17) IntersectionObserver for the Notifications tab
// (TPT9511) The General tab's one control class (styles.css, C1298 block): every select, input,
// combobox and chip field — Sprint, Member Assignee, Agent, Permission mode, Cowboy-Coding mode,
// Tags, Dependencies — takes its height, radius, border, ground, padding and chevron from it and
// fills its field column. The chip fields add the --chips modifier: they grow when chips wrap and
// show no chevron.
const FIELD_CONTROL = 'modal-field-control';
const FIELD_CONTROL_CHIPS = `${FIELD_CONTROL} modal-field-control--chips`;
const _START_SVG  = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><polygon points="3,2 14,8 3,14"/></svg>';
const _SPLIT_SVG  = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><circle cx="4" cy="11" r="2"/><circle cx="4" cy="5" r="2"/><line x1="5.5" y1="6" x2="14" y2="14"/><line x1="5.5" y1="10" x2="14" y2="2"/></svg>';
const _DELETE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M2 4h12"/><path d="M5.333 4V2.667a1.333 1.333 0 0 1 1.334-1.334h2.666a1.333 1.333 0 0 1 1.334 1.334V4"/><path d="M12.667 4v9.333a1.333 1.333 0 0 1-1.334 1.334H4.667a1.333 1.333 0 0 1-1.334-1.334V4"/><path d="M6.667 7.333v4"/><path d="M9.333 7.333v4"/></svg>';
const _GENERAL_TAB_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M11.5 2.5l2 2L6 12H4v-2l7.5-7.5z"/><path d="M9.5 4.5l2 2"/></svg>';
const _COMMENTS_TAB_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v4.5A1.5 1.5 0 0 1 13 11H7l-3.5 2v-2H3A1.5 1.5 0 0 1 1.5 9.5V5A1.5 1.5 0 0 1 3 3.5z"/></svg>';
// (TPT17) Notifications tab — bell icon, same stroke style as the other tab icons.
const _NOTIF_TAB_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M8 1.5c-2 0-3.5 1.5-3.5 3.5v2.3c0 .5-.2 1-.6 1.4L3 9.7c-.3.3-.1.8.3.8h9.4c.4 0 .6-.5.3-.8l-.9-1c-.4-.4-.6-.9-.6-1.4V5c0-2-1.5-3.5-3.5-3.5z"/><path d="M6.5 12.5a1.5 1.5 0 0 0 3 0"/></svg>';
const _WAND_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" width="14" height="14"><path d="M2 14l7-7"/><path d="M11 1.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z"/><path d="M14 7l.4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4z"/></svg>';
// Speech bubble — same glyph as the board card's .btn-task-chat (task-card.js).
const _CHAT_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 9.5a1.5 1.5 0 0 1-1.5 1.5H5.5l-3 2.5V4A1.5 1.5 0 0 1 4 2.5h8A1.5 1.5 0 0 1 13.5 4z"/><path d="M5.5 6h5"/><path d="M5.5 8.25h3"/></svg>';
const _TERMINAL_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="11" rx="1.5"/><path d="M4.5 6.5 6.5 8.25 4.5 10"/><path d="M8 10.25h3.5"/></svg>';
const _CLOSE_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
// (TPT9336) A reply citation's Show/Hide quote toggle; CSS turns it upside down while expanded.
const _CITATION_CHEVRON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 6.25 8 9.75l3.5-3.5"/></svg>';

// ── (TPT466) Task workspace: the live-task modal is one surface with three panes — Edit (the
// form below), Agent Terminal (the task's xterm session) and Chat (the task chat). The terminal
// and chat are mounted lazily on first visit and only hidden on a tab switch, so the draft, the
// running xterm and the chat transcript all survive switching. Both are reached through
// window.TipTask bridges (console-modal.js mountTaskTerminal, task-chat.js mount): importing
// either module here would pull the board and card modules into this bundle. ──
const _PANES = ['edit', 'terminal', 'chat'];
let _taskWorkspaceOpener = null;

// The page shell's live-task opener (template.html openBoardTaskEditModal) — it owns the
// Start ladder callbacks a workspace opened from a terminal or chat entry point needs too.
export function registerTaskWorkspaceOpener(handler) {
  _taskWorkspaceOpener = typeof handler === 'function' ? handler : null;
}

function _modalUnmetDependencyKeys(task) {
  return commands.unmetDependencyKeys(task, commands._projectTaskIndex());
}

function _syncModalStartDependencyState(modal, task = _modalState?.draft) {
  const btn = modal?.querySelector('.modal-context-btns [data-action="start"]');
  if (!btn || !task) return;
  const taskIndex = commands._projectTaskIndex();
  // (TPT552) Only a fresh launch is dependency-gated: with a session already attached, the
  // button reopens it (Resume / Show Terminal), matching the Agent Terminal tab's live dot.
  const blocked = commands.hasUnmetDeps(task, taskIndex) && !hasTaskSession(task.id);
  const blockers = blocked ? commands.unmetDependencyKeys(task, taskIndex) : [];
  btn.disabled = blocked;
  btn.classList.toggle('deps-blocked', blocked);
  btn.title = blocked
    ? t('tooltip.waitingForDependencies', { ids: blockers.join(', ') })
    : _modalSessionButton(task).title;
}

// (TPT374) Footer Start/Resume/Show button state — icon, caption, and tooltip — for a given
// task. Mode is read off the task's SAVED status (`_modalState.lastSaved`), not `draft`: an
// unsaved status-select edit must not flip the button ahead of what clicking it would actually
// do (persistDraft() runs before launch either way — see § Save before Start, C1316). Falls
// back to `task.status` when no modal session is open yet (e.g. a cold call before
// openTaskEditModal() finishes populating `_modalState`).
function _modalSessionButton(task) {
  const savedStatus = _modalState?.lastSaved?.status ?? task?.status;
  const active = !!task && state.activeSessions.has(task.id);
  const exited = !!task && state.exitedSessions.has(task.id);
  const queuedPosition = task ? state.queuedSessions.get(task.id) : undefined;
  const mode = sessionButtonMode(savedStatus, { active, exited, queued: queuedPosition !== undefined });
  if (mode === SESSION_BUTTON_MODES.QUEUED) {
    // (TPT444) Waiting in the server's start queue — clicking re-attaches to the wait.
    return { mode, icon: _START_SVG, label: t('queue.badge', { position: queuedPosition ?? '?' }), title: queueReasonText(state.queueDiagnostics.get(task.id) || { reason: state.queueReasons?.get(task.id) }) };
  }
  if (mode === SESSION_BUTTON_MODES.RUNNING) {
    return { mode, icon: '<span class="session-spinner" aria-hidden="true"></span>', label: t('btn.show'), title: t('tooltip.showRunningSession') };
  }
  if (mode === SESSION_BUTTON_MODES.RESUME) {
    return { mode, icon: _START_SVG, label: t('btn.resume'), title: t('tooltip.resumeTaskSession') };
  }
  return { mode, icon: _START_SVG, label: t('btn.start'), title: t('tooltip.startTaskSession') };
}

function _depTitleFor(key) {
  const candidates = Array.isArray(_modalState?.callbacks?.depCandidates) ? _modalState.callbacks.depCandidates : [];
  return commands._depTitleFor(key, candidates);
}

// Exported (with _statusOptionsHtml, _agentModelControlHtml, _applyModalAgentModelVisibility
// below): the New Task form in task-board.js renders and repaints through the same builders.
// (TPT9512) `readOnly` renders the remove button disabled and hidden, as a read-only Tags chip's
// is; only a read-only Task Edit passes it, and task-board.js refreshChips() keeps the same rule.
export function _renderDepChip(key, { readOnly = false } = {}) {
  const title = _depTitleFor(key);
  return `<span class="dep-chip modal-dep-chip" data-dep="${escapeAttr(key)}"${title ? ` title="${escapeAttr(title)}"` : ''}>${_depKeyHtml(key)}<button class="chip-remove" type="button" data-dep="${escapeAttr(key)}"${readOnly ? ' disabled hidden' : ''}>&times;</button></span>`;
}

// (TPT9216) The chip's key through the board's dependencyKeyMarkup() (task-card.js): a key whose
// task holds the complete or canceled role is struck through; the remove button stays outside it.
// A bare key when no board supplied the command.
function _depKeyHtml(key) {
  return typeof commands?.dependencyKeyMarkup === 'function' ? commands.dependencyKeyMarkup(key) : escapeAttr(key);
}

function _commentSeenKey(taskId) {
  return `tc-seen-${taskId}`;
}

function _commentId(comment) {
  const id = Number(comment?.id);
  return Number.isFinite(id) ? id : 0;
}

function _getSeenCommentId(taskId) {
  try {
    const stored = Number(localStorage.getItem(_commentSeenKey(taskId)));
    return Number.isFinite(stored) ? stored : 0;
  } catch {
    return 0;
  }
}

function _setSeenCommentId(taskId, id) {
  const next = Number(id);
  if (!Number.isFinite(next) || next <= 0) return;
  const current = _getSeenCommentId(taskId);
  if (next <= current) return;
  try {
    localStorage.setItem(_commentSeenKey(taskId), String(Math.floor(next)));
  } catch { /* localStorage may be unavailable */ }
}

function _modalUnreadCommentCount() {
  if (!_modalState) return 0;
  const seen = _getSeenCommentId(_modalState.taskId);
  return (_modalState.comments || []).filter(comment => _commentId(comment) > seen).length;
}

function _renderUnreadBadge() {
  const unread = _modalUnreadCommentCount();
  return unread > 0 ? `<span class="unread-badge">${escapeAttr(unread)}</span>` : '';
}

function _updateUnreadBadge(modal) {
  if (!modal || !_modalState) return;
  const btn = modal.querySelector('.modal-tab-btn[data-tab="comments"]');
  if (!btn) return;
  const unread = _modalUnreadCommentCount();
  let badge = btn.querySelector('.unread-badge');
  if (unread > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'unread-badge';
      btn.appendChild(badge);
    }
    badge.textContent = String(unread);
  } else if (badge) {
    badge.remove();
  }
}

function _disconnectCommentSeenObserver() {
  if (_commentSeenObserver) _commentSeenObserver.disconnect();
  _commentSeenObserver = null;
}

// (TPT499) IntersectionObserver root for a Comments/Notifications tab panel: the panel itself
// when it is the scrolling element (inside .modal-scroll-body), else the nearest wrapper.
function _tabScrollRoot(modal, panel) {
  if (panel?.parentElement?.classList.contains('modal-scroll-body')) return panel;
  return modal.querySelector('.modal-scroll-body') || modal.querySelector('.task-edit-panel') || null;
}

function _observeVisibleComments(modal) {
  _disconnectCommentSeenObserver();
  if (!modal || !_modalState || typeof IntersectionObserver === 'undefined') return;
  const panel = modal.querySelector('.modal-tab-panel[data-tab="comments"]');
  if (!panel || panel.hidden) return;
  const items = [...panel.querySelectorAll('.comment-item')];
  if (!items.length) return;

  // (TPT499) The Comments panel is its own scroll region; .modal-scroll-body only scrolls as a
  // short-viewport fallback, so it (then the panel) is the fallback root.
  const root = _tabScrollRoot(modal, panel);
  _commentSeenObserver = new IntersectionObserver((entries, observer) => {
    let changed = false;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const id = Number(entry.target.dataset.commentId);
      if (Number.isFinite(id) && id > 0) {
        _setSeenCommentId(_modalState.taskId, id);
        changed = true;
      }
      observer.unobserve(entry.target);
    }
    if (changed) _updateUnreadBadge(modal);
  }, { root, threshold: 0.1 });

  items.forEach(item => _commentSeenObserver.observe(item));
}

// ── TPT17: Notifications tab — task-wide event log + subscription toggle.
// Seen-marker/badge/observer helpers mirror the tc-seen-* comment ones above, keyed
// te-seen-{taskId}, except the unread COUNT also excludes events authored by the current
// user (comments don't need this — you already see your own comment appended locally on
// submit and its id gets marked seen immediately).
function _notifSeenKey(taskId) {
  return `te-seen-${taskId}`;
}

function _eventId(event) {
  const id = Number(event?.id);
  return Number.isFinite(id) ? id : 0;
}

function _getSeenEventId(taskId) {
  try {
    const stored = Number(localStorage.getItem(_notifSeenKey(taskId)));
    return Number.isFinite(stored) ? stored : 0;
  } catch {
    return 0;
  }
}

function _setSeenEventId(taskId, id) {
  const next = Number(id);
  if (!Number.isFinite(next) || next <= 0) return;
  const current = _getSeenEventId(taskId);
  if (next <= current) return;
  try {
    localStorage.setItem(_notifSeenKey(taskId), String(Math.floor(next)));
  } catch { /* localStorage may be unavailable */ }
}

function _modalUnreadEventCount() {
  if (!_modalState) return 0;
  const seen = _getSeenEventId(_modalState.taskId);
  return (_modalState.events || []).filter(event => {
    if (_eventId(event) <= seen) return false;
    const actorId = event?.actor?.id;
    // No actor (system event) or unknown current user → fail toward counting it unread,
    // never toward silently suppressing the badge.
    return actorId == null || state.currentUserId == null || Number(actorId) !== Number(state.currentUserId);
  }).length;
}

function _renderNotifUnreadBadge() {
  const unread = _modalUnreadEventCount();
  return unread > 0 ? `<span class="unread-badge">${escapeAttr(unread)}</span>` : '';
}

function _updateNotifUnreadBadge(modal) {
  if (!modal || !_modalState) return;
  const btn = modal.querySelector('.modal-tab-btn[data-tab="notifications"]');
  if (!btn) return;
  const unread = _modalUnreadEventCount();
  let badge = btn.querySelector('.unread-badge');
  if (unread > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'unread-badge';
      btn.appendChild(badge);
    }
    badge.textContent = String(unread);
  } else if (badge) {
    badge.remove();
  }
}

function _disconnectNotifSeenObserver() {
  if (_notifSeenObserver) _notifSeenObserver.disconnect();
  _notifSeenObserver = null;
}

function _observeVisibleEvents(modal) {
  _disconnectNotifSeenObserver();
  if (!modal || !_modalState || typeof IntersectionObserver === 'undefined') return;
  const panel = modal.querySelector('.modal-tab-panel[data-tab="notifications"]');
  if (!panel || panel.hidden) return;
  const items = [...panel.querySelectorAll('.notif-event-item')];
  if (!items.length) return;

  // (TPT499) Same as _observeVisibleComments(): the Notifications panel is the scroll region.
  const root = _tabScrollRoot(modal, panel);
  _notifSeenObserver = new IntersectionObserver((entries, observer) => {
    let changed = false;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const id = Number(entry.target.dataset.eventId);
      if (Number.isFinite(id) && id > 0) {
        _setSeenEventId(_modalState.taskId, id);
        changed = true;
      }
      observer.unobserve(entry.target);
    }
    if (changed) _updateNotifUnreadBadge(modal);
  }, { root, threshold: 0.1 });

  items.forEach(item => _notifSeenObserver.observe(item));
}

async function _loadModalEvents(taskId) {
  try {
    const data = await api.tasks.events.list(taskId);
    if (!_modalState || _modalState.taskId !== taskId) return;
    _modalState.events = data?.events || [];
    _modalState.subscribed = data?.subscribed !== false;
    _modalState.eventsLoading = false;
    _modalState.eventsError = '';
  } catch (err) {
    if (!_modalState || _modalState.taskId !== taskId) return;
    _modalState.eventsLoading = false;
    _modalState.eventsError = err.message || t('notif.errLoad');
  }
  const modal = document.getElementById('task-edit-modal');
  _renderModalEvents(modal);
  _syncSubscribedCheckbox(modal);
}

function _renderEventItem(event) {
  const name = event?.actor?.name || event?.actor?.email || t('comments.unknownUser');
  const timestamp = _formatTimestamp(event?.created_at);
  return `
    <div class="notif-event-item" data-event-id="${escapeAttr(event?.id || '')}">
      <div class="notif-event-icon">${_NOTIF_TAB_SVG}</div>
      <div class="notif-event-content">
        <div class="notif-event-meta"><strong>${escapeAttr(name)}</strong>${timestamp ? `<span>${escapeAttr(timestamp)}</span>` : ''}</div>
        <div class="notif-event-title">${escapeAttr(event?.title || '')}</div>
        ${event?.body ? `<div class="notif-event-body">${escapeAttr(event.body)}</div>` : ''}
      </div>
    </div>`;
}

function _renderModalEvents(modal) {
  if (!modal || !_modalState) return;
  const list = modal.querySelector('.notif-events-list');
  if (!list) return;
  _disconnectNotifSeenObserver();
  if (_modalState.eventsLoading) {
    list.innerHTML = `<div class="notif-event-empty">${t('notif.loading')}</div>`;
    _updateNotifUnreadBadge(modal);
    return;
  }
  if (_modalState.eventsError) {
    list.innerHTML = `<div class="notif-event-empty">${escapeAttr(_modalState.eventsError)}</div>`;
    _updateNotifUnreadBadge(modal);
    return;
  }
  const events = _modalState.events || [];
  list.innerHTML = events.length
    ? events.map(_renderEventItem).join('')
    : `<div class="notif-event-empty">${t('notif.empty')}</div>`;
  _updateNotifUnreadBadge(modal);
  _observeVisibleEvents(modal);
}

function _syncSubscribedCheckbox(modal) {
  if (!modal || !_modalState) return;
  const checkbox = modal.querySelector('.modal-notif-subscribed-checkbox');
  if (checkbox) checkbox.checked = _modalState.subscribed !== false;
}

async function _loadModalComments(taskId) {
  const st = _modalState;
  const request = st.commentRefreshRequest = {};
  const previous = new Map(st.comments.map(comment => [comment.id, comment]));
  try {
    const comments = await api.tasks.comments.list(taskId);
    if (_modalState !== st || st.commentRefreshRequest !== request) return;
    // A local post or edit may have succeeded after this list read began.
    const local = new Map(st.comments.filter(comment => previous.get(comment.id) !== comment)
      .map(comment => [comment.id, comment]));
    const loaded = (comments || []).slice().reverse().map(comment => {
      const updated = local.get(comment.id);
      local.delete(comment.id);
      return updated || comment;
    });
    const next = _sortModalComments([...local.values(), ...loaded]);
    if (!st.commentsLoading && !st.commentsError && JSON.stringify(st.comments) === JSON.stringify(next)) return;
    st.comments = next;
    st.commentsError = '';
  } catch (err) {
    if (_modalState !== st || st.commentRefreshRequest !== request || !st.commentsLoading) return;
    st.commentsError = err.message || t('comments.errLoad');
  }
  st.commentsLoading = false;
  _renderModalComments(document.getElementById('task-edit-modal'), { preserveFocus: true });
}

function _commentUserName(comment) {
  const user = comment?.user || {};
  return user.name || user.email || t('comments.unknownUser');
}

function _commentInitial(name) {
  const s = String(name || '').trim();
  return s ? s[0].toUpperCase() : '?';
}

function _formatTimestamp(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// (TPT34) Typeahead suggestion list — distinct from the highlighter's candidate table
// (_mentionCandidates() below, mention-highlight.js): this one drives what the dropdown
// SHOWS and INSERTS (one row per member, the display name), searchable by either name or
// email local-part; the highlighter matches either handle form independently once typed.
function _getMentionSuggestions() {
  const seen = new Set();
  const out = [];
  for (const m of (state.projectMembers || [])) {
    const name = m?.name && String(m.name).trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const localPart = m?.email ? String(m.email).split('@')[0].toLowerCase() : '';
    out.push({ name, search: localPart ? `${key} ${localPart}` : key });
  }
  for (const handle of AGENT_HANDLES) {
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: handle, search: key });
  }
  return out;
}

// (TPT34) Candidate table for the mention HIGHLIGHTER — server-parity matching (real
// members by name/email-local-part + agent handles), no catch-all. See mention-highlight.js.
function _mentionCandidates() {
  return buildMentionCandidates(state.projectMembers || [], AGENT_HANDLES);
}

// (TPT34) Shared entry point for anywhere rendered markdown needs mention highlighting —
// currently comment bodies (_renderCommentContent below) and the modal description
// display (_renderDescriptionHtml). Diff mode deliberately does NOT use this — see
// _applyModalDiffHighlights, which splits the same text nodes into <ins>/<del>.
function _renderDescriptionHtml(raw, options) {
  return _withPendingImages(raw, text => sanitizeMarkdownHtml(highlightMentionsInHtml(renderMarkdown(text, options), _mentionCandidates())));
}

function openDescriptionReader(opener) {
  const st = _modalState;
  if (!st || st._closeDescriptionReader || !_modalDialogFocus?.isTop()) return;
  const raw = st._descEditor?.ta.value ?? st.draft.description;
  const reader = document.createElement('div');
  reader.className = 'modal-desc-reader';
  reader.setAttribute('role', 'dialog');
  reader.setAttribute('aria-modal', 'true');
  reader.setAttribute('aria-labelledby', 'modal-desc-reader-title');
  reader.innerHTML = `
    <header class="modal-desc-reader-header">
      <h2 id="modal-desc-reader-title">${escapeAttr(t('field.description'))}</h2>
      <button type="button" class="modal-desc-reader-close">${escapeAttr(t('btn.close'))}</button>
    </header>
    <div class="modal-desc-reader-scroll" role="region" aria-labelledby="modal-desc-reader-title" tabindex="0">
      <article class="modal-desc-reader-page task-chat-md">${_renderDescriptionHtml(raw, { breaks: false })}</article>
    </div>`;
  document.body.appendChild(reader);
  const focus = activateDialogFocus({ root: reader, initialFocus: '.modal-desc-reader-close', returnFocus: opener });
  const close = () => {
    document.removeEventListener('keydown', onEscape, true);
    reader.remove();
    focus.close();
    st._closeDescriptionReader = null;
  };
  const onEscape = (event) => {
    if (event.key !== 'Escape' || event.isComposing || !focus.isTop()) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  st._closeDescriptionReader = close;
  document.addEventListener('keydown', onEscape, true);
  reader.querySelector('.modal-desc-reader-close').addEventListener('click', close);
}

// (TPT9346) An image still uploading into the description is a `![…](blob:…)` placeholder, and the
// markdown sanitizer takes http(s) images only — the rendered description would show a broken
// image until the upload lands. Show the picked image itself instead, dimmed: each placeholder
// becomes a token while `render` runs, then an <img> of this page's own blob URL (nothing else is
// let through). replaceModalImageBlobUrl() swaps the real URL in once the board socket answers.
// (TPT9411) The <img> sits in the image block every rendered image gets (attachment-markup.js), on
// lines of its own, so it does not jump to a new line when the upload lands. findPendingImageRefs()
// (attachment-markup.js) finds the placeholders in time linear in the description.
function _ownBlobUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'blob:' && new URL(parsed.pathname).origin === window.location.origin;
  } catch {
    return false;
  }
}
function _withPendingImages(raw, render) {
  const blobs = [];
  const source = String(raw || '');
  let text = '';
  let kept = 0;
  for (const ref of findPendingImageRefs(source)) {
    if (!_ownBlobUrl(ref.url)) continue;
    blobs.push(ref.url);
    text += source.slice(kept, ref.index) + `TIPATASKPENDINGIMAGE${blobs.length - 1}X`;
    kept = ref.end;
  }
  text += source.slice(kept);
  let html = render(text);
  blobs.forEach((url, i) => {
    html = html.split(`TIPATASKPENDINGIMAGE${i}X`).join(`<span class="md-image"><img class="modal-desc-pending-image" src="${escapeAttr(url)}" alt=""></span>`);
  });
  return blobs.length ? tidyImageBlocks(html) : html;
}

// (TPT9337) The end marker of an auto-posted agent exit comment (exit-resolution.js), where it is
// written: alone on the last non-empty line. A marker anywhere else, such as inside the code of a
// comment about it, is the comment's own text and stays.
const _AGENT_EXIT_MARKER_RE = /(?:^|\n)[ \t]*<!--\s*tipatask:agent-exit\s*-->\s*$/;

// A comment's markdown (or a reply's quote) without machine markers: the Trello importer's
// action ids and the agent exit marker. renderMarkdown() escapes raw HTML, so either would show
// as text. Display only: the stored comment keeps its exit marker, which the API's
// isAgentLogTailComment() reads.
function _cleanCommentMarkdown(content) {
  return String(content || '')
    .replace(/<!--\s*trello-action:[^\s>]*\s*-->/g, '')
    .replace(_AGENT_EXIT_MARKER_RE, '')
    .trim();
}

function _renderCommentContent(content) {
  return sanitizeMarkdownHtml(highlightMentionsInHtml(renderMarkdown(_cleanCommentMarkdown(content)), _mentionCandidates()));
}

// (TPT9336) A comment body: a reply (TPT9334 format, comment-reply.js) shows its citation as a
// one-line quote, collapsed until its toggle opens it, then the reply's own text; any other
// comment renders whole. Names inside the quote are not highlighted: the API notifies nobody
// for them (it scans stripReplyCitation(content) only), and a highlighted name here always means
// a person the API notifies. Expanded state lives in _modalState.expandedCitations, not in the
// DOM, because _renderModalComments() rebuilds the list with innerHTML.
function _renderCommentBody(comment) {
  const content = comment?.content || '';
  const reply = parseReplyCitation(content);
  const id = _commentId(comment);
  if (!reply || !id) return _renderCommentContent(content);
  const expanded = !!_modalState?.expandedCitations?.has(id);
  const quoteId = `comment-citation-${id}`;
  const quoteHtml = renderMarkdown(_cleanCommentMarkdown(reply.quote)); // sanitized by renderMarkdown()
  // (TPT9481) The quote is rendered Markdown inside the body's .task-desc-md box, so the shared
  // description rules style its chips, lists and code as they do the reply's own text.
  return `<div class="comment-citation${expanded ? ' is-expanded' : ''}" data-cited-comment-id="${reply.commentId}">`
    + (reply.author ? `<span class="comment-citation-author">${escapeAttr(reply.author)}</span>` : '')
    + `<blockquote class="comment-citation-text" id="${quoteId}">${quoteHtml}</blockquote>`
    + `<button type="button" class="comment-citation-toggle" data-act="toggle-citation" aria-expanded="${expanded}" aria-controls="${quoteId}">`
    + `<span class="comment-citation-toggle-label">${t(expanded ? 'comments.hideQuote' : 'comments.showQuote')}</span>${_CITATION_CHEVRON_SVG}</button>`
    + `</div>${_renderCommentContent(reply.body)}`;
}

// (TPT9336) The name a reply cites and mentions: the author's display name, else the email
// local-part (the API resolves either as a mention; a whole address is never highlighted),
// else null, so a comment whose author is gone is quoted without a label or a mention.
function _commentAuthorHandle(comment) {
  const user = comment?.user;
  const name = typeof user?.name === 'string' ? user.name.trim() : '';
  if (name) return name;
  const localPart = typeof user?.email === 'string' ? user.email.split('@')[0].trim() : '';
  return localPart || null;
}

function _sortModalComments(arr) {
  const resolutions = arr.filter(c => c.comment_type === 'resolution');
  const regular = arr.filter(c => c.comment_type !== 'resolution');
  return [...resolutions, ...regular];
}

// (TPT34) Own-comment edit gate. `resolution`/`spec` rows are machine-written audit
// records (agent-authored reports, origin-spec captures) — never editable regardless of
// author. A null comment.user.id (author account since deleted) always 403s server-side,
// so it's never offered either way. state.currentUserId == null fails OPEN (same idiom as
// task-card.js's commands.canStartTaskCard) — the author-only 403 + apiRequest's allowForbidden
// non-latching path (api-backend.js) is the real backstop, not this client-side check.
function _canEditComment(comment) {
  if ((comment?.comment_type || 'comment') !== 'comment') return false;
  const authorId = comment?.user?.id;
  if (authorId == null) return false;
  if (state.currentUserId == null) return true;
  return Number(authorId) === Number(state.currentUserId);
}

function _renderCommentItem(comment) {
  const name = _commentUserName(comment);
  const timestamp = _formatTimestamp(comment?.created_at);
  const isResolution = comment?.comment_type === 'resolution';
  const badge = isResolution ? `<span class="badge-resolution">${t('comments.resolutionBadge')}</span>` : '';
  const edited = comment?.updated_at
    ? `<span class="comment-edited" title="${escapeAttr(_formatTimestamp(comment.updated_at))}">${t('comments.edited')}</span>`
    : '';
  const isEditing = _modalState && _modalState.editingCommentId === _commentId(comment);
  const canEdit = !isEditing && _canEditComment(comment);
  const editBtn = canEdit ? `<button type="button" class="comment-edit-btn" data-act="edit">${t('comments.edit')}</button>` : '';
  // (TPT9336) Reply on every row with a real id; hidden like Edit while the row is being edited.
  const replyBtn = !isEditing && _commentId(comment) > 0
    ? `<button type="button" class="comment-reply-btn" data-act="reply">${t('comments.reply')}</button>`
    : '';
  const actions = editBtn || replyBtn ? `<div class="comment-actions">${editBtn}${replyBtn}</div>` : '';
  // (TPT9340) Every body with a real id carries a Show more / Show less toggle, hidden until
  // _syncCommentClamps() measures the body as long; the clamp itself is applied there too.
  // (TPT9481) The body is rendered Markdown in a .task-desc-md box, like the description above
  // it: inline code and @file references are chips, fenced code a tinted block, lists keep their
  // markers inside the text column (styles.css, task-desc-md.test.js).
  const id = _commentId(comment);
  const bodyId = id > 0 ? `comment-body-${id}` : '';
  const expanded = !!_modalState?.expandedComments?.has(id);
  const clampToggle = bodyId
    ? `<button type="button" class="comment-clamp-toggle" data-act="toggle-clamp" aria-expanded="${expanded}" aria-controls="${bodyId}" hidden>`
      + `<span class="comment-clamp-toggle-label">${t(expanded ? 'comments.showLess' : 'comments.showMore')}</span>${_CITATION_CHEVRON_SVG}</button>`
    : '';
  const bodyHtml = isEditing
    ? `<textarea class="comment-edit-input">${escapeAttr(_modalState.editingDraft)}</textarea>
       <div class="comment-edit-actions">
         <button type="button" class="comment-edit-cancel" data-act="cancel">${t('btn.cancel')}</button>
         <button type="button" class="comment-edit-save" data-act="save">${t('btn.save')}</button>
       </div>`
    : `<div class="comment-body task-desc-md"${bodyId ? ` id="${bodyId}"` : ''}${_canEditComment(comment) ? ' data-act="edit"' : ''}>${_renderCommentBody(comment)}</div>${clampToggle}`;
  return `
    <div class="comment-item" data-comment-id="${escapeAttr(comment?.id || '')}" data-comment-type="${escapeAttr(comment?.comment_type || 'comment')}">
      <div class="comment-avatar">${escapeAttr(_commentInitial(name))}</div>
      <div class="comment-content">
        <div class="comment-meta">${badge}<strong>${escapeAttr(name)}</strong>${timestamp ? `<span>${escapeAttr(timestamp)}</span>` : ''}${edited}${actions}</div>
        ${bodyHtml}
      </div>
    </div>`;
}

function _renderModalComments(modal, { preserveFocus = false } = {}) {
  if (!modal || !_modalState) return;
  const list = modal.querySelector('.comments-list');
  if (!list) return;
  _disconnectCommentSeenObserver();
  if (_modalState.commentsLoading) {
    list.innerHTML = `<div class="comment-empty">${t('comments.loading')}</div>`;
    _updateUnreadBadge(modal);
    return;
  }
  if (_modalState.commentsError) {
    list.innerHTML = `<div class="comment-empty">${escapeAttr(_modalState.commentsError)}</div>`;
    _updateUnreadBadge(modal);
    return;
  }
  const comments = _modalState.comments || [];
  const focusedEditor = list.querySelector('.comment-edit-input:focus');
  const selection = focusedEditor && [focusedEditor.selectionStart, focusedEditor.selectionEnd, focusedEditor.selectionDirection];
  list.innerHTML = comments.length
    ? comments.map(_renderCommentItem).join('')
    : `<div class="comment-empty">${t('comments.empty')}</div>`;
  _updateUnreadBadge(modal);
  _syncCommentClamps(list); // (TPT9340) before the observer below, so it sees the clamped rows
  _observeVisibleComments(modal);
  _syncCitationToggles(list); // (TPT9336)
  // (TPT34) The edit textarea is brand new every render — safe to attach unconditionally.
  const editTa = list.querySelector('.comment-edit-input');
  if (editTa) {
    _attachMentionTypeahead(editTa);
    if (!preserveFocus || focusedEditor) {
      editTa.focus({ preventScroll: preserveFocus });
      editTa.setSelectionRange(...(selection || [editTa.value.length, editTa.value.length]));
    }
  }
}

function _removeMentionDropdown() {
  if (_mentionDropdown) _mentionDropdown.remove();
  _mentionDropdown = null;
  _mentionState = null;
}

function _activeMention(textarea) {
  const pos = textarea.selectionStart;
  if (pos == null || pos !== textarea.selectionEnd) return null;
  const before = textarea.value.slice(0, pos);
  const match = before.match(/(^|\s)@([^\s@]*)$/);
  if (!match) return null;
  return {
    start: pos - match[2].length - 1,
    end: pos,
    query: match[2].toLowerCase(),
  };
}

function _caretPoint(textarea) {
  const rect = textarea.getBoundingClientRect();
  const style = getComputedStyle(textarea);
  const mirror = document.createElement('div');
  const props = [
    'boxSizing', 'width', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
    'letterSpacing', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom',
    'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth',
    'borderLeftWidth',
  ];
  for (const prop of props) mirror.style[prop] = style[prop];
  mirror.style.position = 'fixed';
  mirror.style.visibility = 'hidden';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.top = `${rect.top}px`;
  mirror.style.left = `${rect.left}px`;
  mirror.style.minHeight = `${textarea.offsetHeight}px`;
  mirror.textContent = textarea.value.slice(0, textarea.selectionStart);
  const marker = document.createElement('span');
  marker.textContent = textarea.value.slice(textarea.selectionStart) || ' ';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const markerRect = marker.getBoundingClientRect();
  const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2 || 18;
  mirror.remove();
  return {
    left: markerRect.left - textarea.scrollLeft + window.scrollX,
    top: markerRect.top - textarea.scrollTop + lineHeight + window.scrollY,
  };
}

function _positionMentionDropdown(textarea) {
  if (!_mentionDropdown) return;
  const point = _caretPoint(textarea);
  _mentionDropdown.style.left = `${Math.max(8, Math.min(point.left, window.scrollX + window.innerWidth - 220))}px`;
  _mentionDropdown.style.top = `${point.top + 4}px`;
}

function _selectMention(index) {
  if (!_mentionState) return;
  const opt = _mentionState.options[index];
  if (!opt) return;
  const { textarea, start, end } = _mentionState;
  const insert = `@${opt.name} `;
  textarea.value = textarea.value.slice(0, start) + insert + textarea.value.slice(end);
  const cursor = start + insert.length;
  textarea.setSelectionRange(cursor, cursor);
  textarea.focus();
  _removeMentionDropdown();
}

function _refreshMentionDropdown(textarea) {
  const active = _activeMention(textarea);
  if (!active) {
    _removeMentionDropdown();
    return;
  }
  const options = _getMentionSuggestions()
    .filter(opt => opt.search.includes(active.query))
    .slice(0, 8);
  if (!options.length) {
    _removeMentionDropdown();
    return;
  }
  if (!_mentionDropdown) {
    _mentionDropdown = document.createElement('div');
    _mentionDropdown.className = 'mention-dropdown';
    document.body.appendChild(_mentionDropdown);
  }
  const priorIndex = _mentionState ? _mentionState.activeIndex : 0;
  _mentionState = { textarea, ...active, options, activeIndex: Math.min(priorIndex, options.length - 1) };
  _mentionDropdown.innerHTML = options.map((opt, i) =>
    `<div class="mention-option${i === _mentionState.activeIndex ? ' active' : ''}" data-index="${i}">${escapeAttr(opt.name)}</div>`
  ).join('');
  _mentionDropdown.querySelectorAll('.mention-option').forEach(option => {
    option.addEventListener('mousedown', (e) => {
      e.preventDefault();
      _selectMention(Number(option.dataset.index));
    });
  });
  _positionMentionDropdown(textarea);
}

function _moveMentionSelection(delta) {
  if (!_mentionDropdown || !_mentionState) return;
  const count = _mentionState.options.length;
  _mentionState.activeIndex = (_mentionState.activeIndex + delta + count) % count;
  _mentionDropdown.querySelectorAll('.mention-option').forEach((option, i) => {
    option.classList.toggle('active', i === _mentionState.activeIndex);
  });
}

// (TPT34) Wires the @ typeahead onto any textarea — extracted so it can be shared by the
// comment composer, the description field's dynamically-created textarea, and a comment's
// inline edit textarea, instead of being re-wired ad hoc at each call site.
//
// e.stopImmediatePropagation() (not just preventDefault) alongside every dropdown-handled
// key is load-bearing for the description field: #modal-desc-textarea has its OWN keydown
// listener (Escape → blur, see the click-to-edit handler below) on the same element. Two
// listeners both fire on one event; a bare early return only exits THIS listener, so
// without stopImmediatePropagation an Escape meant to close the mention dropdown would
// also fall through and blur the whole textarea. Call this BEFORE registering any other
// keydown listener on the same element so ordering can't matter either way.
function _attachMentionTypeahead(textarea) {
  textarea.addEventListener('keydown', (e) => {
    if (_mentionDropdown && _mentionState?.textarea === textarea) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopImmediatePropagation();
        _moveMentionSelection(1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopImmediatePropagation();
        _moveMentionSelection(-1);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopImmediatePropagation();
        _selectMention(_mentionState.activeIndex);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        _removeMentionDropdown();
        return;
      }
    }
    if (e.key === '@') {
      setTimeout(() => _refreshMentionDropdown(textarea), 0);
    }
  });
  textarea.addEventListener('input', () => _refreshMentionDropdown(textarea));
  textarea.addEventListener('click', () => _refreshMentionDropdown(textarea));
  textarea.addEventListener('blur', () => setTimeout(_removeMentionDropdown, 120));
}

// (C1259) Timed wrapper — the fork-map profiling for this task found the dblclick→edit-
// modal path pays 2-3 sequential/parallel network round-trips (task/sessions/config)
// before anything paints; this measures the whole open end to end. Kept as a thin outer
// shell around the real implementation (many early returns below) for the same reason
// loadAndRender() is wrapped rather than instrumented internally.
export async function openTaskEditModal(taskId, callbacks = {}) {
  const _h = perfStart('edit-modal-open', { taskId, preloaded: !!callbacks.preloadedTask });
  // (TPT111) Board-blocking loader, shown from entry until the modal paints (or the
  // open fails). Ref-counted — see utils.js showBoardLoader() for why.
  showBoardLoader();
  try {
    return await _openTaskEditModalImpl(taskId, callbacks);
  } finally {
    hideBoardLoader();
    perfEnd(_h);
  }
}

// (TPT485) Opens overlap now that the rail stays clickable while the next task loads: the
// latest request wins, and a slower fetch for an earlier click never replaces it.
let _openSeq = 0;

async function _openTaskEditModalImpl(taskId, callbacks = {}) {
  const openSeq = ++_openSeq;
  const invokingElement = callbacks.trigger || document.activeElement;
  // callbacks.preloadedTask: optional task object — skips API fetch (for in-memory proposals)
  // callbacks.onSavePreview: optional async (draft) => void — custom save for in-memory proposals
  // callbacks.depCandidates: optional [{id, title, status}] — sibling chat proposals offered
  //   alongside persisted tasks in the dependency typeahead (preview mode)
  // callbacks.compareTask: optional live task object (C1095) — when set, the modal renders
  //   a two-column diff: compareTask read-only on the left, preloadedTask/draft editable on
  //   the right, with title/description differences highlighted. Distinct from
  //   _modalState.original/lastSaved (the proposal's own dirty baseline) — compareTask never
  //   changes while the modal is open.
  // callbacks.compareTaskId: optional task key (C1095) — fallback fetched here (task-board.js
  //   already imports `api`; template.html's inline script does not) when the caller couldn't
  //   supply compareTask directly (e.g. msg._existingTasksSnapshot hadn't loaded yet).
  // callbacks.onOpenLiveTask: optional (taskId) => void — diff-mode escape hatch, shown as a
  //   button in .modal-top-bar, that closes this modal and opens the real board-path modal.
  // callbacks.onCompareTaskResolved: optional (compareTask) => void — fired once compareTask
  //   resolves (C1109), so the caller (template.html) can hydrate its own in-memory proposal
  //   object too, not just the modal's local clones below.
  // callbacks.readOnly: optional boolean (TPT179) — view-only regardless of assignee. Locks the
  //   same surfaces as a teammate's task (commands.isTaskReadOnly, C1407) and additionally hides Start,
  //   with its own banner. Used by the objective chat's pinned discuss card, where a direct edit
  //   would race the "modified" proposal whose baseline is hydrated from the live task.
  // callbacks.hideActions: optional boolean — fully editable, but without the footer actions
  //   (Start/Resume/Show, Stop, Reiterate, Delete). For an opener stacked above the board (the
  //   task chat window): each of those opens a terminal or a board-level dialog that would land
  //   underneath it.
  // callbacks.onSaved: optional (taskId) => void — fired after each successful save of a real
  //   (non-preview) task, so the opener can react to a hand-made edit.
  // callbacks.initialPane: optional 'edit' | 'terminal' | 'chat' (TPT466) — the workspace pane
  //   shown on open. callbacks.terminalLaunch: optional { title, desc, status, opts } — the
  //   openTerminal() arguments of the launch that opened this workspace on its terminal pane.
  //   callbacks.chatLaunch: optional { model } (TPT9268/TPT9271) — the model the Chat pane
  //   preselects on its start gate (task-chat.js mount()'s `launch`); it never starts the chat.
  // (TPT272/TPT283) A task locked by an open Rehash → Discuss/Split tab can't be edited from the
  // board or the terminal bridge until the chat is saved or closed. The chat's own read-only view
  // and in-memory proposals (preloadedTask) stay openable. The toast names the lock's mode.
  // (TPT466) Opening its terminal or chat pane stays allowed — the Edit pane is then read-only.
  const discussLocked = isTaskDiscussing(state, taskId) && !callbacks.readOnly && !callbacks.preloadedTask;
  if (discussLocked && !(callbacks.initialPane && callbacks.initialPane !== 'edit')) {
    showToast(t(lockMessageKey(lockIntentOf(state, taskId))));
    return;
  }
  commands.resetProjectTaskList(); // tasks change often — refetch once per modal open
  let task;
  let projectConfig = {};
  let compareTask = callbacks.compareTask || null;
  // (TPT111) Sessions/config/task-list results the deferred repaint block below (right
  // after _renderTaskEditModal()) consumes — null in the preloaded-task branch and on
  // any error path, both of which skip the deferred repaints entirely.
  let deferred = null;
  try {
    if (!compareTask && callbacks.compareTaskId) {
      try { compareTask = await api.tasks.get(callbacks.compareTaskId); } catch { compareTask = null; }
    }
    if (callbacks.preloadedTask) {
      task = callbacks.preloadedTask;
      // C1109: compareTask (a modified proposal's live-task baseline) may carry fields the
      // proposal itself omitted (title, description, ...). Hydrate `task` from it here — before
      // original/draft/lastSaved are cloned from `task` below — so the modal never opens
      // already-dirty (hydrating after the clones would leave `original` thin and `draft` fat,
      // lighting the Save button and firing a false "Discard unsaved changes?" on close) and the
      // PROPOSED column never renders blank. Idempotent: the proposal's own values always win,
      // so this is a no-op once a card is already hydrated (the common case after C1109's other
      // fixes — see chat-task-preview.js ensureExistingSnapshot/reconcileModifiedCards). Callers
      // only ever pass compareTask alongside a `modified` proposal (template.html), never a
      // `new` one, so the synthetic type below is safe.
      if (compareTask) {
        hydrateModifiedCard({ type: 'modified', task }, compareTask);
        callbacks.onCompareTaskResolved?.(compareTask);
      }
      // (TPT665) A rejected fetch got no answer: marked like api-client.js's _http() does, so
      // the catch below labels it "Network error", not "Could not open task".
      const configRes = await fetch('/api/config').catch((err) => { err.networkError = true; throw err; });
      if (configRes.ok) { try { projectConfig = await configRes.json(); } catch {} }
    } else {
      // (TPT111) All four legs still fire concurrently, but only the task fetch gates
      // first paint now — the other three only refine surfaces the board can already
      // render (Start/Stop state, model-default labels, dependency blocking) and are
      // repainted in place once they land, right after _renderTaskEditModal() below,
      // the same fire-and-forget-then-surgically-repaint shape as the C1505/C1520
      // blocks further down. Handlers are attached synchronously at creation (not
      // after awaiting the task) so a `!task`/catch early-return never leaves an
      // unhandled rejection.
      const sessionsP = fetch('/api/sessions').then(r => (r.ok ? r.json() : null)).catch(() => null);
      const configP = fetch('/api/config').then(r => (r.ok ? r.json() : null)).catch(() => null);
      const listP = commands._ensureProjectTaskList(); // single-flight, never rejects (own .catch above)
      deferred = { sessionsP, configP, listP };
      task = await api.tasks.get(taskId, { allowCached: !callbacks.initialPane || callbacks.initialPane === 'edit' });
      // (C1392) Was alert() — a native dialog blocks the page event loop and stalls every
      // CDP/Claude-in-Chrome command (root-caused by C1391). This is a data condition (the
      // fetch itself succeeded), not a connectivity one, so a toast is enough — no server
      // guidance banner needed.
      if (!task) { showToast(t('modal.errTaskNotFound', { id: taskId }), 'error'); return; }
      // Warm seed for first paint — refined by the deferred configP repaint below, and by
      // whichever open resolves it first if this is a cold session (_cachedProjectConfig
      // starts undefined).
      projectConfig = commands.getCachedProjectConfig() || {};
    }
  } catch (err) {
    if (err?.statusCode === 403 || err?.statusCode === 404) {
      showToast(t('modal.errTaskUnavailable', { id: taskId }), 'error');
      return;
    }
    // (C1392) Was alert() — the actual CDP-freezing call: this catch is what fires for the
    // browser-mode unscoped-fetch 500 that C1391 root-caused. The toast names the cause;
    // the persistent banner carries mode-specific recovery guidance + a Retry.
    // (TPT665) Labelled like the task writes: "Network error" only when the request got no
    // answer, otherwise "Could not open task: …" with the server's text, IPC wrapper stripped.
    _toastWriteFailure(err, 'modal.errOpen');
    showActionBanner({
      id: 'task-open-error-banner',
      label: taskOpenErrorLabel({ isElectron: !!window.electronAPI?.api, taskId }),
      actionLabel: t('btn.retry'),
      busyLabel: t('btn.retrying'),
      onAction: async () => {
        hideActionBanner('task-open-error-banner');
        await openTaskEditModal(taskId, callbacks);
      },
    });
    return;
  }

  if (openSeq !== _openSeq) return; // (TPT485) a newer open superseded this one mid-fetch

  hideActionBanner('task-open-error-banner'); // (C1392) clear a stale banner on a recovered open

  const { _cachedForEdit: cachedForEdit, _pendingSync, ...taskFields } = task;
  const tabs = !cachedForEdit && _paneTabsEnabled(callbacks);
  if (_modalState) closeTaskEditModal(true, { keepRail: true });
  _modalState = {
    taskId,
    original: structuredClone(taskFields),
    draft: structuredClone(taskFields),
    lastSaved: structuredClone(taskFields),
    cachedForEdit,
    hasSavedOnce: false,
    projectConfig,
    callbacks,
    compareTask: compareTask ? structuredClone(compareTask) : null,
    comments: [],
    commentsLoading: !callbacks.preloadedTask,
    commentsError: '',
    events: [],
    eventsLoading: !callbacks.preloadedTask,
    eventsError: '',
    subscribed: true,
    // (TPT34) Own-comment inline edit — render-from-state, not DOM-stashed, because
    // _renderModalComments() rebuilds .comments-list via wholesale innerHTML from several
    // call sites (incl. a background member-list refresh); a DOM-held draft would vanish
    // out from under the user on any of those.
    editingCommentId: null,
    editingDraft: '',
    // (TPT9336) Ids of the reply comments whose citation the user expanded. Same reason as the
    // edit state above: the list's innerHTML rebuild would collapse a DOM-only toggle.
    expandedCitations: new Set(),
    // (TPT9340) Ids of the long comments the user expanded with Show more (same reason again),
    // and whether Show description opened the description clamped on the Comments /
    // Notifications sub-tabs — reset when General shows, see _syncDescCollapse().
    expandedComments: new Set(),
    descExpanded: false,
    editHeight: null,
    discussLocked,
    // (TPT466) Workspace panes — see _switchPane(). `panes` holds the mounted terminal/chat
    // handles ({ show, hide, dispose }); `pendingTerminal` the launch args for the next mount.
    // (TPT479) The first paint already shows the requested pane, so a workspace opened onto its
    // terminal or chat never flashes the Edit form (or its panel geometry) first.
    tabs,
    pane: tabs && _PANES.includes(callbacks.initialPane) ? callbacks.initialPane : 'edit',
    panes: { terminal: null, chat: null },
    pendingTerminal: callbacks.terminalLaunch || null,
    // (TPT9268/TPT9271) A model ({ model }) the Chat pane preselects on its next show.
    pendingChat: callbacks.chatLaunch || null,
    terminalStatus: null,
  };
  _renderTaskEditModal();
  document.addEventListener('keydown', _onSaveShortcut, true); // (TPT9224) Cmd/Ctrl+S; deduped across reopen
  commands.syncActiveSessionsNav?.(); // (TPT485) this workspace's rail row is the open one now
  const modalRoot = document.getElementById('task-edit-modal');
  _modalDialogFocus = activateDialogFocus({
    root: modalRoot,
    initialFocus: () => (callbacks.focusField && modalRoot.querySelector(`#${CSS.escape(callbacks.focusField)}:not(:disabled)`))
      || (_modalState?.pane === 'edit' && !_isModalReadOnly(_modalState?.draft) && modalRoot.querySelector('.modal-title-input:not([hidden]):not(:disabled)'))
      || modalRoot.querySelector('.task-modal-tab.active')
      || modalRoot.querySelector('.modal-task-id'),
    returnFocus: () => {
      if (invokingElement?.isConnected && invokingElement.getClientRects().length) return invokingElement;
      return [...document.querySelectorAll('.card-edit-btn')]
        .find(btn => btn.dataset.taskId === taskId) || document.getElementById('left-nav-toggle');
    },
    // (TPT466/TPT479) A tabbed workspace leaves the left-nav rail uncovered (TPT360) on every
    // pane, so its active-session rows stay live: the rail joins this layer while it is.
    portals: '.tag-typeahead-dropdown, .dep-typeahead-dropdown, .member-typeahead-dropdown, .mention-dropdown, [data-portaled="1"], body.task-modal-rail #left-nav-panel',
  });
  if (_modalState.tabs && _PANES.includes(callbacks.initialPane) && callbacks.initialPane !== 'edit') {
    _switchPane(callbacks.initialPane);
  }
  // (TPT111) Sessions/config/task-list all resolve after first paint now (see the split
  // above) — never re-run _renderTaskEditModal() here, a wholesale innerHTML rebuild would
  // clobber in-progress typing, scroll position, or an open dropdown. Each leg surgically
  // repaints only the surface it owns, same shape as C1505/C1520 just below.
  if (deferred) {
    void deferred.sessionsP.then((json) => {
      if (!json) return;
      // (C1387) Same merge helper fetchActiveSessions() uses — never wholesale-replace
      // attentionSessions/attentionDetails. Global board state, not modal-scoped, so this
      // runs unconditionally; commands.updateClaudeButtons() self-guards on _modalState itself and
      // also repaints the board cards, which the pre-TPT111 code never did after this merge.
      mergeSessionsSnapshot(json);
      commands.updateClaudeButtons();
    });
    void deferred.configP.then((cfg) => {
      if (!cfg || _modalState?.taskId !== taskId) return;
      _modalState.projectConfig = cfg; // commitAgentChoice() reads this live (5590-ish)
      // Warms the module-lifetime cache for New Task + next open; (TPT9457) the Agent menu's
      // "Project default" rows read it (taskAgentMenu()).
      commands.setCachedProjectConfig(cfg);
      _refreshModalAgentFields(document.getElementById('task-edit-modal'));
    });
    void deferred.listP.then(() => {
      if (_modalState?.taskId !== taskId) return;
      const modalEl = document.getElementById('task-edit-modal');
      if (!modalEl || modalEl.hidden) return;
      _syncModalStartDependencyState(modalEl, _modalState.draft);
    });
  }
  // (C1505) Warm the live model registry and repaint the Agent menu in place — not part of
  // the pre-paint Promise.all above, since a cold probe can take up to ~1.5s (model-registry.js
  // TTL/timeout notes) and this open path is already round-trip-bound (see perf comment above).
  // Renders from _modalState.draft, so an already-picked model survives the repaint; (TPT9457)
  // skipped while the menu is open, so it is never yanked away.
  void ensureAgentModels().then(() => {
    if (_modalState?.taskId !== taskId) return;
    _refreshModalAgentFields(document.getElementById('task-edit-modal'));
  });
  // (C1520) Re-check membership on every modal open — fire-and-forget, never
  // awaited (this open path is already round-trip-bound, see the C1505 perf
  // comment above). Repaints only the two surfaces that bake member names in at
  // render time rather than reading state.projectMembers live: the Assignee
  // combo-box (an assignee added after boot renders as `#42` until its row is
  // cached — see syncLabel()) and @mention highlighting in already-rendered
  // comments (_renderCommentContent). The mention *typeahead* needs nothing —
  // _getMentionSuggestions() reads state.projectMembers live on every keystroke.
  void commands.refreshProjectMembers().then((changed) => {
    if (!changed || _modalState?.taskId !== taskId) return;
    const modalEl = document.getElementById('task-edit-modal');
    if (!modalEl) return;
    _modalState._memberCombo?.refresh();
    if (!callbacks.preloadedTask) _renderModalComments(modalEl);
  });
  if (!callbacks.preloadedTask && !cachedForEdit) {
    void _loadModalComments(taskId);
    void _loadModalEvents(taskId);
    _clearTaskActivityOnOpen(taskId);
  }
}

// (TPT12) Clear the card's unread-activity chip on open — optimistic local mark-read
// (immediate repaint) plus a batched server PATCH so the API's `notifications` inbox agrees.
// Fire-and-forget: the modal itself never blocks on this. On a partial or total failure,
// un-suppress exactly the ids that didn't actually get marked read server-side — the next
// poll tick then naturally re-shows them, rather than the chip silently lying "read" forever.
// Only for a real, persisted task (preview/proposal cards have no server-side activity of
// their own — see the `!callbacks.preloadedTask` guard at the call site above).
function _clearTaskActivityOnOpen(taskId) {
  const ids = activityIds(taskId);
  if (ids.length === 0) return;
  markActivityRead(taskId, ids);
  syncActivityChips();
  api.project.notifications.markRead(ids)
    .then((res) => {
      const failedIds = (res?.results || []).filter((r) => !r.ok).map((r) => r.id);
      if (failedIds.length === 0) return;
      unmarkActivityRead(taskId, failedIds);
      syncActivityChips();
    })
    .catch(() => {
      unmarkActivityRead(taskId, ids); // request never completed — assume nothing was marked
      syncActivityChips();
    });
}

// (C1392) force-close stays fully SYNCHRONOUS on purpose: the diff-mode "Open live task"
// escape hatch (.btn-diff-open-live click, above) calls closeTaskEditModal(true) and
// immediately reopens the modal on the very next statement, writing a new _modalState —
// a deferred/async teardown here would race and null out that new state. The dirty-discard
// confirm() that used to live in this function's `!force` branch is gone (it was a native
// blocking dialog); interactive callers now go through requestCloseTaskEditModal() below,
// which awaits a non-blocking confirm and then calls this with force=true.
// (TPT485) `keepRail`: the next workspace replaces this one in the same synchronous step, and
// paints the rail itself once its state is in place — no in-between repaint with nothing open.
export function closeTaskEditModal(force = false, { keepRail = false } = {}) {
  if (!_modalState) return;
  _modalState._closeDescriptionReader?.();
  document.removeEventListener('keydown', _onSaveShortcut, true); // (TPT9224)
  // (TPT466) Detach the terminal and chat before the DOM goes: their server-side session and
  // chat keep running, only this window's xterm and socket are released.
  _disposePanes();
  _modalState._permissionModeSelect?.destroy();
  closeOpenEmbedMenu(); // (TPT9346) the description's Embed menu and its document listeners
  document.body.classList.remove('task-modal-rail');
  const el = document.getElementById('task-edit-modal');
  if (el) commands.closeOpenAgentPicker(el);
  if (el) { el.hidden = true; el.innerHTML = ''; delete el.dataset.taskId; delete el.dataset.pane; }
  clearTimeout(_modalState._diffTimer); // C1095 — no stray live-diff recompute after close
  _removeMentionDropdown();
  _disconnectCommentSeenObserver();
  _disconnectNotifSeenObserver(); // (TPT17)
  _disconnectCommentListObserver(); // (TPT9336/TPT9340)
  _disconnectDescObserver(); // (TPT9340)
  _modalState._memberCombo?.destroy(); // (C1251) removes its resize/scroll listeners
  // Clean up all dropdowns portaled to body (tag typeahead, dep typeahead, member typeahead, sprint combo, agent picker)
  document.querySelectorAll('.tag-typeahead-dropdown').forEach(d => d.remove());
  document.querySelectorAll('.dep-typeahead-dropdown').forEach(d => d.remove());
  document.querySelectorAll('.member-typeahead-dropdown').forEach(d => d.remove());
  document.querySelectorAll('[data-portaled="1"]').forEach(d => d.remove());
  if (_modalState?._tagDropdownHandlers) {
    window.removeEventListener('resize', _modalState._tagDropdownHandlers.resize);
  }
  if (_modalState?._depDropdownHandlers) {
    window.removeEventListener('resize', _modalState._depDropdownHandlers.resize);
  }
  _modalState = null;
  _modalDialogFocus?.close();
  _modalDialogFocus = null;
  if (!keepRail) commands?.syncActiveSessionsNav?.(); // the workspace's row is no longer the open one
}

// (TPT9224) Cmd+S / Ctrl+S while the modal holds focus: the Save button's own path (validation,
// error toasts, onSavePreview for proposal and diff cards), then close once the save succeeds.
// Capture phase on document, added on open and removed on close. Once the modal is the top focus
// layer the key is always swallowed (no browser/Electron Save Page), but it saves nothing when:
// a higher layer is open (discard confirm, image lightbox, Settings — the event is left alone for
// that layer), the modal is read-only, Save is missing or disabled (nothing to save), a save is
// already running, or the tabbed workspace shows anything other than Edit ▸ General (Comments,
// Notifications, Agent Terminal, Chat). A failed save leaves the modal open.
function _onSaveShortcut(e) {
  if (!(e.metaKey || e.ctrlKey) || typeof e.key !== 'string' || e.key.toLowerCase() !== 's') return;
  const st = _modalState;
  if (!st || e.isComposing) return;
  if (!_modalDialogFocus?.isTop()) return;
  e.preventDefault();
  const modal = document.getElementById('task-edit-modal');
  if (!modal || modal.hidden) return;
  if (st.tabs) {
    const subTab = modal.querySelector('.modal-tab-btn.active')?.dataset.tab || 'general';
    if (st.pane !== 'edit' || subTab !== 'general') return;
  }
  if (st._savesRunning > 0 || _isModalReadOnly(st.draft) || typeof st._runSave !== 'function') return;
  const saveBtn = modal.querySelector('.btn-modal-save');
  if (!saveBtn || saveBtn.disabled || saveBtn.closest('[hidden]')) return;
  void st._runSave().then((ok) => {
    if (!ok || _modalState !== st) return;
    // An open description editor commits on blur and reads _modalState: let it run first.
    const focused = document.activeElement;
    if (focused && focused !== document.body && modal.contains(focused)) focused.blur();
    if (_modalState === st) closeTaskEditModal(true);
  });
}

// (C1392) Interactive close path (Esc key, backdrop click) — replaces the native
// confirm() that used to gate closeTaskEditModal()'s !force branch (a blocking dialog
// that stalls CDP/Claude-in-Chrome automation). Non-interactive/force callers keep
// calling closeTaskEditModal(true) directly and are unaffected.
let _discardConfirmOpen = false;
// Asks before an unsaved draft is thrown away; closes nothing itself. True = go ahead.
async function _confirmDiscardIfDirty() {
  if (!_modalState) return true;
  if (!_isModalDirty()) return true;
  if (_discardConfirmOpen) return false; // Esc re-entered while the confirm is already up
  _discardConfirmOpen = true;
  try {
    return !!(await showActionConfirm({
      message: t('modal.confirmDiscard'),
      confirmLabel: t('btn.discard'),
      danger: true,
      overlayClass: 'modal-overlay--over-modal',
    }));
  } finally {
    _discardConfirmOpen = false;
  }
}

export async function requestCloseTaskEditModal() {
  if (!_modalState) return false;
  const closingState = _modalState;
  if (!(await _confirmDiscardIfDirty())) return false;
  if (_modalState !== closingState) return false;
  closeTaskEditModal(true);
  return true;
}

// (TPT9583) The workspace ✕. On the Chat pane it is the chat's own close control: the mounted chat
// (task-chat.js mount() handle, requestClose()) may ask whether to end its session too, then closes
// the workspace through requestCloseTaskEditModal() and ends the session only if the workspace did
// close. Alt / Option held asks again over a remembered answer. On the other panes, and for Escape
// and a backdrop click on every pane, the workspace closes as before and the chat keeps running.
function _requestCloseFromCloseButton(event) {
  const chat = _modalState?.pane === 'chat' ? _modalState.panes?.chat : null;
  if (typeof chat?.requestClose === 'function') {
    return chat.requestClose(() => requestCloseTaskEditModal(), { askAgain: !!event?.altKey });
  }
  return requestCloseTaskEditModal();
}

// (C1245) Pure option-builders shared by _renderTaskEditModal and the New Task
// form (renderNewTaskForm) — extracted so both surfaces stay in sync instead of
// drifting apart. Kept string-identical to what they replaced in the modal.

export function _statusOptionsHtml(selected) {
  const names = statusNames();
  if (!names.length) {
    // Cold-boot guard: registry not loaded yet. Never emit an empty <select>.
    const fallback = startName() || 'pending';
    return `<option value="${escapeAttr(fallback)}" selected>${escapeAttr(statusLabel(fallback))}</option>`;
  }
  // A status name is free text a project admin stores: escaped as the option's value and text.
  return names.map(s =>
    `<option value="${escapeAttr(s)}"${s === selected ? ' selected' : ''}>${escapeAttr(statusLabel(s))}</option>`
  ).join('');
}

// (C1505) Options come from agentModelOptions() — the live per-agent registry
// (GET /api/agent-models, C1504) once warm, else the static CLAUDE_MODELS/CODEX_MODELS
// fallback baked into constants.js. Same {value,label,description?} shape either way, so this
// mapper and the "Project default (…)" first option are unchanged from before C1505.
function _modelOptionHtml(m, selectedValue) {
  return `<option value="${escapeAttr(m.value)}"${selectedValue === m.value ? ' selected' : ''}${m.description ? ` title="${escapeAttr(m.description)}"` : ''}>${escapeAttr(m.label)}</option>`;
}

function _modelOptionsForAgent(assignee, draft, projectConfig) {
  const projClaudeModel = projectConfig.CLAUDE_MODEL || 'opusplan';
  const projCodexModel  = projectConfig.CODEX_MODEL  || '';
  if (assignee === 'claude') {
    return [
      `<option value=""${!draft.claudeModel ? ' selected' : ''}>${t('modal.projectDefault')} (${escapeAttr(projClaudeModel)})</option>`,
      ...agentModelOptions('claude').map(m => _modelOptionHtml(m, draft.claudeModel)),
    ].join('');
  }
  if (assignee === 'codex') {
    return [
      `<option value=""${!draft.codexModel ? ' selected' : ''}>${t('modal.projectDefault')}${projCodexModel ? ` (${escapeAttr(projCodexModel)})` : ` (${t('modal.codexDefault')})`}</option>`,
      ...agentModelOptions('codex').map(m => _modelOptionHtml(m, draft.codexModel)),
    ].join('');
  }
  return '';
}

// Pi has no default effort. Keep its empty placeholder until the user chooses a level.
function _effortOptionsHtml(draft) {
  const pi = draft.agentAssignee === 'pi';
  const cur = draft.effort || (pi ? '' : DEFAULT_EFFORT);
  const placeholder = pi ? `<option value="" disabled${cur ? '' : ' selected'}>${escapeAttr(t('agent.chooseEffort'))}</option>` : '';
  return placeholder + EFFORT_LEVELS.map(v => `<option value="${v}"${cur === v ? ' selected' : ''}>${escapeAttr(t(EFFORT_LABELS[v]))}</option>`).join('');
}

// (TPT95) Codex-only browser-tools MCP presets row. Checked state comes from
// state.browserTools (project-level, sticky) — NOT from `draft` — since this setting
// isn't part of the task's own fields and Save doesn't persist it; see
// _isModalDirty()'s draft/original comparison, which must never see this value.
function _browserToolCheckboxHtml(id, labelText, disabled) {
  return `<label class="modal-browser-tool-label"><input type="checkbox" class="modal-browser-tool" value="${escapeAttr(id)}"${state.browserTools.includes(id) ? ' checked' : ''}${disabled ? ' disabled' : ''}> ${escapeAttr(labelText)}</label>`;
}

// (TPT197) `hideBrowserTools` keeps ONLY the Codex browser-tools row hidden — used by the
// objective-chat proposal-edit modal, where model + design-mode are now editable (they live
// on the draft and ride onSavePreview back to proposal.task) but browser tools are a
// project-level MCP_BROWSER_TOOLS setting written immediately, with no draft/Save gating.
// (TPT9457) `modelEffortRows: false` leaves the Model and Effort rows out: the Task Edit modal
// picks both in its Agent menu's flyouts (_agentPickerHtml()); the New Task form keeps the rows.
export function _agentModelControlHtml(assignee, draft, projectConfig, { hidden = false, hideBrowserTools = false, disabled = false, modelEffortRows = true } = {}) {
  const supportsModel = assignee === 'claude' || assignee === 'codex';
  const modelEffortHtml = modelEffortRows ? `
            <div class="modal-field-row modal-agent-model-row"${hidden || !supportsModel ? ' hidden' : ''}><label>${t('field.model')}</label><select class="modal-agent-model-select" data-agent="${escapeAttr(supportsModel ? assignee : '')}"${disabled ? ' disabled' : ''}>${_modelOptionsForAgent(assignee, draft, projectConfig)}</select></div>
            <div class="modal-field-row modal-effort-row"${hidden || (!supportsModel && assignee !== 'pi') ? ' hidden' : ''}><label>${t('field.effort')}</label><select class="modal-effort-select" title="${escapeAttr(t('tooltip.effort'))}"${disabled ? ' disabled' : ''}>${_effortOptionsHtml(draft)}</select></div>` : '';
  return `${modelEffortHtml}
            <div class="modal-field-row modal-claude-design-row"${hidden || assignee !== 'claude' ? ' hidden' : ''}><label>${t('field.designMode')}</label><input type="checkbox" class="modal-claude-design-mode"${draft.claudeDesignMode ? ' checked' : ''}${disabled ? ' disabled' : ''} title="${escapeAttr(t('tooltip.designMode'))}"></div>
            <div class="modal-field-row modal-codex-browser-row"${hidden || hideBrowserTools || assignee !== 'codex' ? ' hidden' : ''}><label>${t('field.browserTools')}</label><span class="modal-browser-tools" title="${escapeAttr(t('tooltip.browserTools'))}">${_browserToolCheckboxHtml('playwright', t('label.playwright'), disabled)}${_browserToolCheckboxHtml('chrome-devtools', t('label.chromeDevtools'), disabled)}</span></div>`;
}

// (TPT9161) Cowboy-coding mode is offered only while the draft starts in Bypass — its own override,
// else the cached project default (effectivePermissionMode()). In every other mode the row is
// hidden and the select shows Disabled; permission changes clear the draft scope.
function _draftStartsInBypass(draft) {
  return effectivePermissionMode(draft, projectPermissionMode()).mode === 'bypass';
}

// Sits right after the Permission mode row. The hint rides title (like Design mode) and the
// select's accessible description. Disabled only in read-only mode, like the permission select:
// both configure what happens when a run ends, so they stay editable while one is active.
function _cowboyModeRowHtml(draft, disabled) {
  const bypass = _draftStartsInBypass(draft);
  const hint = escapeAttr(t('cowboyMode.hint'));
  return `<div class="modal-field-row modal-cowboy-mode-row"${bypass ? '' : ' hidden'}><label for="modal-cowboy-mode">${t('field.cowboyMode')}</label><select id="modal-cowboy-mode" class="modal-cowboy-mode ${FIELD_CONTROL}"${disabled ? ' disabled' : ''} title="${hint}" aria-describedby="modal-cowboy-mode-hint">${cowboyModeOptions(bypass ? draft.cowboyMode : 'disabled', t).map(option => `<option value="${option.value}"${option.selected ? ' selected' : ''}>${option.label}</option>`).join('')}</select><span id="modal-cowboy-mode-hint" hidden>${hint}</span></div>`;
}

// Re-derive visibility and selected scope after permission changes.
function _syncCowboyModeRow(modal, draft) {
  const row = modal.querySelector('.modal-cowboy-mode-row');
  const box = row?.querySelector('.modal-cowboy-mode');
  if (!row || !box) return;
  const bypass = _draftStartsInBypass(draft);
  row.hidden = !bypass;
  box.value = bypass ? normalizeCowboyScope(draft.cowboyMode) : 'disabled';
}

// (TPT9613) The pencil of a card's Edit action (task-card.js), on the buttons that open the title and
// description editors.
const _EDIT_FIELD_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 13h10"/><path d="M4 10.5V12h1.5l7-7-1.5-1.5-7 7Z"/><path d="m10.5 4 1.5-1.5 1.5 1.5L12 5.5"/></svg>';

// (TPT9613) "Edit title" (the compare view's PROPOSED title) or "Edit description": a button that
// opens that field's editor, so the field itself stays text a screen reader reads. Its visible text
// is its whole name — speech input users say what they see. `hidden` while the field is locked;
// _applyModalLockState() and _syncDescEmbed() keep it in step afterwards.
function _editFieldButtonHtml(field, hidden = false) {
  const label = t(field === 'title' ? 'modal.editTitle' : 'modal.editDescription');
  return `<button type="button" class="modal-edit-btn" data-edit-field="${field}"${hidden ? ' hidden' : ''}>${_EDIT_FIELD_SVG}<span class="modal-edit-btn-label">${escapeAttr(label)}</span></button>`;
}

function _descriptionEmbedHtml(locked) {
  return `
    <div class="modal-desc-embed"${locked ? ' hidden' : ''}>
      <span class="modal-desc-embed-status" role="status" aria-live="polite" hidden></span>
      ${_editFieldButtonHtml('description', locked)}
      ${embedMenuHtml({ title: t('modal.embedTooltip') })}
    </div>`;
}

function _renderTaskEditModal() {
  const modal = document.getElementById('task-edit-modal');
  if (!modal) return;
  _modalState._closeDescriptionReader?.();
  _modalState._permissionModeSelect?.destroy();
  closeOpenEmbedMenu(); // (TPT9346) the description's Embed menu lives on <body>
  commands.closeOpenAgentPicker(modal);
  _modalState._descEditor = null;
  _modalState._descPickerOpen = false;
  const { draft } = _modalState;
  const tierKeys = state.tierKeys || [];
  const dirty = _isModalDirty();

  const statusOptions = _statusOptionsHtml(draft.status);

  const isPreviewTask = !!_modalState.callbacks.preloadedTask;
  const compareTask = _modalState.compareTask;
  const isDiffMode = !!compareTask;

  // (C1407) A teammate's task — reachable via the People filter's All-Tasks scope,
  // subtask drill-down, or (formerly) the API's project-owner exemption. Per the answered
  // design decision: view + comment only. Everything else that would mutate the task
  // locks below, alongside a banner stating why (never a stray-looking disabled field).
  const readOnly = _isModalReadOnly(draft);
  const cachedForEdit = _modalState.cachedForEdit;
  const canEditText = !readOnly && !isInProgressName(draft.status);
  const agentLocked = commands.isAgentLocked(draft.status) || readOnly;

  const agentPickerHtml = _agentPickerHtml(draft);

  // Derive assignee once for conditional model visibility
  const assignee = draft.agentAssignee || '';

  // Agent model select
  const projectConfig = _modalState.projectConfig || {};

  const depsHtml = (draft.dependencies || []).map(key => _renderDepChip(key, { readOnly })).join('');

  const hideActions = !!_modalState.callbacks.hideActions;
  const showStart = _shouldShowModalStart(draft);
  const hasActiveSession = state.activeSessions.has(draft.id);
  // (TPT374) mode/icon/label/title for the footer Start/Resume/Show button — see
  // _modalSessionButton() just below _syncModalStartDependencyState().
  const sessionBtn = _modalSessionButton(draft);
  const projectTaskIndex = commands._projectTaskIndex(); // (TPT111) falls back to state.taskStatusById pre-list
  const startBlocked = showStart && commands.hasUnmetDeps(draft, projectTaskIndex) && !hasTaskSession(draft.id); // (TPT552)
  const unmetDeps = startBlocked ? _modalUnmetDependencyKeys(draft) : [];
  const startLabel = sessionBtn.label;
  const startTitle = startBlocked
    ? t('tooltip.waitingForDependencies', { ids: unmetDeps.join(', ') })
    : sessionBtn.title;
  const unreadBadge = _renderUnreadBadge();
  const notifUnreadBadge = _renderNotifUnreadBadge();

  // ── C1095: dual-panel old/new diff header when compareTask is set (a modified
  // objective-chat proposal opened for editing). Both `.diff-title-display` /
  // `.modal-desc-display` bodies are left empty here and filled by
  // _applyModalDiffHighlights() right after this innerHTML assignment — that keeps
  // exactly one code path that renders markdown + computes highlights, run for the
  // initial paint, Reset, and every live recompute alike. `.modal-title-input` stays
  // in the DOM (just `hidden`) so _attachModalHandlers' unguarded querySelector never
  // throws, and Reset/Save need no diff-mode awareness. ──
  const openLiveBtnHtml = (isDiffMode && _modalState.callbacks.onOpenLiveTask)
    ? `<button type="button" class="btn-diff-open-live">${escapeAttr(t('diff.openLiveTask'))}</button>`
    : '';
  // (TPT466) Workspace tabs — Edit / Agent Terminal / Chat — real, live tasks only (see
  // _paneTabsEnabled()). Not for a proposal (no server task), the locked discuss view, or a
  // modal stacked above the project chat window (hideActions).
  const tabs = !!_modalState.tabs;
  const pane = tabs ? _modalState.pane : 'edit';
  const tabsHtml = tabs ? _paneTabsHtml(pane) : '';
  const closeBtnHtml = tabs
    ? `<button type="button" class="btn-modal-close" title="${escapeAttr(t('btn.close'))}" aria-label="${escapeAttr(t('btn.close'))}">${_CLOSE_SVG}</button>`
    : '';
  // (TPT9346) The composer's Embed control under the editable description — in diff mode under
  // both columns, right-aligned below the PROPOSED one, so the two descriptions keep one height;
  // none for a read-only task. _syncDescEmbed() hides it while the description is locked. Wired
  // in _attachModalHandlers().
  // (TPT9613) The rendered title and description stay text a screen reader reads; a click on them
  // still opens their editor (data-click-to-edit, set while they are editable), and a real Edit
  // title / Edit description button does the same from the keyboard. Edit title ends the PROPOSED
  // column's label row, above the title; Edit description leads the row under the description,
  // before File.
  const descActionsHtml = `
    <div class="modal-desc-actions">
      ${isDiffMode ? '' : `<button type="button" class="modal-desc-toggle" aria-controls="modal-desc-display" aria-expanded="false" hidden><span class="modal-desc-toggle-label">${t('modal.showDescription')}</span>${_CITATION_CHEVRON_SVG}</button>`}
      ${readOnly ? '' : _descriptionEmbedHtml(!canEditText)}
      <button type="button" class="modal-desc-expand" aria-haspopup="dialog">${escapeAttr(t('modal.expandDescription'))}</button>
    </div>`;
  const clickToEdit = canEditText ? ' data-click-to-edit' : '';
  const titleDescHtml = isDiffMode ? `
    <div class="diff-header-row">
      <div class="diff-col" data-diff-side="old">
        <div class="diff-col-label">${escapeAttr(t('diff.current'))}</div>
        <div class="diff-title-display" data-diff-side="old"></div>
        <div class="modal-desc-display task-desc-md" data-diff-side="old"></div>
      </div>
      <div class="diff-col" data-diff-side="new">
        <div class="diff-col-label">${escapeAttr(t('diff.proposed'))}<span class="diff-change-badge" hidden></span>${readOnly ? '' : _editFieldButtonHtml('title', !canEditText)}</div>
        <div class="diff-title-display" data-diff-side="new"${clickToEdit}></div>
        <input class="modal-title-input" type="text" aria-label="${escapeAttr(t('field.title'))}" value="${escapeAttr(draft.title)}" hidden>
        <div class="modal-desc-display task-desc-md" data-diff-side="new"${clickToEdit}></div>
      </div>
    </div>
    ${descActionsHtml}
    <div class="diff-meta-row" hidden></div>
  ` : `
    <input class="modal-title-input" type="text" aria-label="${escapeAttr(t('field.title'))}" value="${escapeAttr(draft.title)}">
    <div class="modal-desc-display task-desc-md" id="modal-desc-display"${clickToEdit}>${_renderDescriptionHtml(draft.description)}</div>
    ${descActionsHtml}
  `;

  _disconnectCommentSeenObserver();
  // (TPT466) A re-render (Reset) rebuilds the form only — a mounted terminal or chat pane is
  // carried over into the new panel as-is, so its xterm and transcript are never rebuilt.
  const keptPanes = tabs
    ? [...modal.querySelectorAll('.task-modal-pane--terminal, .task-modal-pane--chat')].map(el => { el.remove(); return el; })
    : [];
  modal.innerHTML = `
    <div class="task-edit-overlay${tabs ? ' task-edit-overlay--rail' : ''}">
      <div class="task-edit-panel${isDiffMode ? ' task-edit-panel--diff' : ''}${tabs ? ' task-edit-panel--tabs' : ''}" data-pane="${pane}" role="dialog" aria-modal="true" aria-label="${escapeAttr(t(readOnly ? 'modal.taskDetails' : 'modal.editTask', { id: draft.id }))}">
        <div class="modal-top-bar">
          <div class="modal-head-meta">
            <span class="modal-task-id" tabindex="-1">${escapeAttr(draft.id)}</span>
            <select class="modal-status-select" style="--status-color:${statusColor(draft.status)}" aria-label="${escapeAttr(t('field.status'))}" title="${escapeAttr(t('field.status'))}"${readOnly || cachedForEdit ? ' disabled' : ''}>${statusOptions}</select>
            ${tabs ? `<span class="modal-head-title" title="${escapeAttr(draft.title || '')}">${escapeAttr(draft.title || '')}</span>` : ''}
          </div>
          ${openLiveBtnHtml}
          ${tabsHtml}
          <div class="modal-primary-actions">
            <button class="btn-modal-cancel" type="button">${t('btn.cancel')}</button>
            <button class="btn-modal-reset"${!dirty || readOnly ? ' disabled' : ''}>${t('btn.reset')}</button>
            <button class="btn-modal-save"${!dirty || readOnly ? ' disabled' : ''}>${t('btn.save')}</button>
          </div>
          ${closeBtnHtml}
        </div>
        <div class="task-modal-pane task-modal-pane--edit" id="task-modal-pane-edit"${tabs ? ' role="tabpanel" aria-labelledby="task-modal-tab-edit"' : ''}${pane !== 'edit' ? ' hidden' : ''}>
        <div class="modal-scroll-body">
        ${cachedForEdit ? `<div class="modal-readonly-banner" role="status">${escapeAttr(t('modal.cachedForEdit'))}</div>` : ''}
        ${titleDescHtml}
        <div class="modal-tabs">
          <button class="modal-tab-btn active" type="button" data-tab="general">${_GENERAL_TAB_SVG}<span>${t('modal.tabGeneral')}</span></button>
          <button class="modal-tab-btn" type="button" data-tab="comments"${isPreviewTask || cachedForEdit ? ' hidden' : ''}>${_COMMENTS_TAB_SVG}<span>${t('modal.tabComments')}</span>${unreadBadge}</button>
          <button class="modal-tab-btn" type="button" data-tab="notifications"${isPreviewTask || cachedForEdit ? ' hidden' : ''}>${_NOTIF_TAB_SVG}<span>${t('modal.tabNotifications')}</span>${notifUnreadBadge}</button>
        </div>
        <div class="modal-tab-panel" data-tab="general">
          <div class="modal-fields"${cachedForEdit ? ' inert' : ''}>
            <section class="modal-field-group" data-group="planning">
            ${getSprintsEnabled() ? `<div class="modal-field-row"><label>${groupNoun()}</label>${renderSprintCombobox({ id: 'modal-sprint-combo', current: taskHasNullSprint(draft) ? null : draft.priority ?? '', keys: tierKeys, variant: 'plain', includeBacklog: true, globalMaxKey: sprintRecordMax(state.sprints), inputClass: FIELD_CONTROL })}</div>` : ''}
            <div class="modal-field-row"><label>${t('field.memberAssignee')}</label>${commands._renderMemberCombobox({ id: 'modal-member-combo', assignee: draft.assignee ?? null, disabled: agentLocked, inputClass: FIELD_CONTROL })}</div>
            </section>
            <section class="modal-field-group" data-group="agent">
              <div class="modal-field-group-title">${t('modal.groupAgent')}</div>
            <div class="modal-field-row modal-agent-row"><label id="modal-agent-label">${t('field.agent')}</label>${agentPickerHtml}<span id="modal-agent-hint" hidden>${escapeAttr(t('modal.agentHint'))}</span></div>
            ${_agentModelControlHtml(assignee, draft, projectConfig, { hideBrowserTools: isPreviewTask, disabled: agentLocked, modelEffortRows: false })}
            ${!isPreviewTask ? `<div class="modal-field-row"><label for="modal-permission-mode">${t('field.permissionMode')}</label>${renderPermissionModeSelect({ name: 'modal-permission-mode', options: buildTaskModeOptions(draft.agentPermissionMode !== undefined ? draft.agentPermissionMode : draft.agent_permission_mode, projectPermissionMode(), t), t, triggerClass: FIELD_CONTROL })}</div>
            ${_cowboyModeRowHtml(draft, readOnly)}` : ''}
            </section>
            <section class="modal-field-group modal-field-group--wide" data-group="links">
            <div class="modal-field-row"><label>${t('field.tags')}</label>
              <div class="modal-tags ${FIELD_CONTROL_CHIPS}">
                ${_modalTagsHtml(draft.tags, readOnly)}
                <input class="modal-tag-input" type="text" placeholder="${escapeAttr(t('field.addTagPlaceholder'))}" autocomplete="off"${readOnly ? ' disabled' : ''}>
              </div>
            </div>
            <div class="modal-field-row"><label>${t('field.dependencies')}</label>
              <div class="modal-deps ${FIELD_CONTROL_CHIPS}">
                ${depsHtml}
                <input class="modal-dep-input" type="text" placeholder="${escapeAttr(t('field.addDepPlaceholder'))}" autocomplete="off"${readOnly ? ' disabled' : ''}>
              </div>
            </div>
            </section>
          </div>
        </div>
        <div class="modal-tab-panel" data-tab="comments" hidden>
          <div class="modal-comments">
            <div class="modal-comments-title">${t('modal.tabComments')}</div>
            <div class="comments-list"></div>
            <div class="comment-compose">
              <textarea id="modal-comment-input" class="comment-input" placeholder="${escapeAttr(t('comments.placeholder'))}"></textarea>
              <div class="comment-compose-actions">
                <span class="comment-compose-status" role="status" aria-live="polite" hidden></span>
                ${embedMenuHtml({ title: t('comments.embedTooltip') })}
                <button class="comment-submit" type="button">${t('btn.submit')}</button>
              </div>
            </div>
          </div>
        </div>
        <div class="modal-tab-panel" data-tab="notifications" hidden>
          <div class="modal-notifications">
            <label class="modal-notif-subscribe-row">
              <input type="checkbox" class="modal-notif-subscribed-checkbox"${_modalState.subscribed !== false ? ' checked' : ''}>
              <span>${t('notif.subscribed')}</span>
            </label>
            <div class="notif-events-list"></div>
          </div>
        </div>
        </div>
        <div class="modal-context-btns"${isPreviewTask ? ' hidden' : ''}>
          <div class="modal-actions-run">
          ${showStart ? `<button type="button" data-action="start" data-session-mode="${sessionBtn.mode}" class="${startBlocked ? 'deps-blocked' : ''}" title="${escapeAttr(startTitle)}"${startBlocked ? ' disabled' : ''}>${sessionBtn.icon}<span class="btn-label">${startLabel}</span></button>` : ''}
          ${showStart && hasActiveSession ? `<button type="button" data-action="stop" title="${escapeAttr(t('tooltip.stopSession'))}">${commands.STOP_ICON}<span class="btn-label">${t('btn.stop')}</span></button>` : ''}
          </div>
          ${hideActions || cachedForEdit ? '' : `<div class="modal-actions-manage"${readOnly ? ' hidden' : ''}>
          <button type="button" data-action="reiterate" title="${escapeAttr(t('tooltip.reiterate'))}">${_WAND_SVG}<span class="btn-label">${t('btn.reiterate')}</span></button>
          <button type="button" data-action="delete" title="${escapeAttr(t('tooltip.deleteTask'))}">${_DELETE_SVG}<span class="btn-label">${t('btn.delete')}</span></button>
          </div>`}
        </div>
        ${isDiffMode ? '' : '<div class="modal-resize-handle" aria-hidden="true"></div>'}
        </div>
        ${tabs ? `<div class="task-modal-pane task-modal-pane--terminal" id="task-modal-pane-terminal" role="tabpanel" aria-labelledby="task-modal-tab-terminal" hidden></div>
        <div class="task-modal-pane task-modal-pane--chat" id="task-modal-pane-chat" role="tabpanel" aria-labelledby="task-modal-tab-chat" hidden></div>` : ''}
      </div>
    </div>`;

  for (const kept of keptPanes) {
    const fresh = modal.querySelector(`#${kept.id}`);
    if (fresh) fresh.replaceWith(kept);
  }
  modal.dataset.taskId = draft.id;
  modal.hidden = false;
  if (tabs) _applyPaneState(modal);
  if (isDiffMode) _applyModalDiffHighlights(modal);
  _applyModalLockState(modal, draft);
  _renderModalComments(modal);
  _renderModalEvents(modal);
  _syncSubscribedCheckbox(modal);
  _attachModalHandlers(modal);
}

// ════════════════════════════════════════════════════════════════════════
// C1095 — dual-panel old/new diff helpers for a modified-task proposal.
// Called only when _modalState.compareTask is set. See modified-task-diff.js
// for the underlying pure diff algorithm and DOM-segment mapping.
// ════════════════════════════════════════════════════════════════════════

// ── Full recompute: renders both title/description panels from source (compareTask
// = old, draft = new) and re-applies highlights. This is the single code path used
// for the initial paint, Reset, and "commit" recompute on blur — regenerating from
// source every time means highlight spans can never nest/accumulate. ──
function _applyModalDiffHighlights(modal) {
  const { compareTask, draft } = _modalState;
  if (!compareTask) return;

  // Title — plain text, no rendering step, both sides highlighted directly. (TPT9612) Its changed
  // words are <del> / <ins>, like the description's below, so a screen reader can tell them too.
  const titleOps = diffWords(compareTask.title || '', draft.title || '');
  const { oldRanges: titleOldRanges, newRanges: titleNewRanges } = opsToRanges(titleOps);
  const oldTitleEl = modal.querySelector('.diff-title-display[data-diff-side="old"]');
  const newTitleEl = modal.querySelector('.diff-title-display[data-diff-side="new"]');
  const emptyHtml = () => `<span class="diff-empty">${escapeAttr(t('diff.empty'))}</span>`;
  if (oldTitleEl) {
    oldTitleEl.classList.remove('diff-raw-mode');
    oldTitleEl.innerHTML = highlightPlainText(compareTask.title || '', titleOldRanges, 'diff-removed', 'del') || emptyHtml();
  }
  if (newTitleEl) {
    newTitleEl.innerHTML = highlightPlainText(draft.title || '', titleNewRanges, 'diff-added', 'ins') || emptyHtml();
  }

  // Description — render markdown fresh on both sides, then diff the RENDERED TEXT
  // (not raw markdown source — offsets don't survive rendering) and map ranges back
  // onto the live rendered DOM via collectTextSegments/applyRanges.
  const oldDescEl = modal.querySelector('.modal-desc-display[data-diff-side="old"]');
  const newDescEl = modal.querySelector('.modal-desc-display[data-diff-side="new"]');
  if (oldDescEl) {
    oldDescEl.classList.remove('diff-raw-mode');
    oldDescEl.innerHTML = renderMarkdown(compareTask.description || '') || emptyHtml();
  }
  if (newDescEl) {
    newDescEl.innerHTML = _withPendingImages(draft.description, renderMarkdown) || emptyHtml();
  }
  if (oldDescEl && newDescEl) {
    const oldSeg = collectTextSegments(oldDescEl);
    const newSeg = collectTextSegments(newDescEl);
    const ops = diffWords(oldSeg.text, newSeg.text);
    const { oldRanges, newRanges } = opsToRanges(ops);
    applyRanges(oldSeg.segments, oldRanges, 'diff-removed', 'del');
    applyRanges(newSeg.segments, newRanges, 'diff-added', 'ins');
    markStructuralBlockChanges(oldDescEl, newDescEl, 'diff-block-changed');
  }

  _updateModalDiffBadgeAndMeta(modal);
  _fitDiffDescriptions(modal); // (TPT9615) the descriptions' floors follow their new content
}

// ── Live (debounced) recompute while the user is actively typing. Only touches the
// OLD side + the badge/meta row — the NEW side is either the focused input/textarea
// itself (title) or intentionally left as plain raw text (description, per the "plain
// text while editing" requirement) until blur triggers the full _applyModalDiffHighlights. ──
function _scheduleModalDiffRecompute(modal, { title, description } = {}) {
  if (!_modalState) return;
  clearTimeout(_modalState._diffTimer);
  _modalState._diffTimer = setTimeout(() => {
    if (!_modalState?.compareTask) return;
    if (title) {
      const oldTitleEl = modal.querySelector('.diff-title-display[data-diff-side="old"]');
      if (oldTitleEl) {
        const ops = diffWords(_modalState.compareTask.title || '', _modalState.draft.title || '');
        const { oldRanges } = opsToRanges(ops);
        oldTitleEl.innerHTML = highlightPlainText(_modalState.compareTask.title || '', oldRanges, 'diff-removed', 'del')
          || `<span class="diff-empty">${escapeAttr(t('diff.empty'))}</span>`;
      }
    }
    if (description) _switchOldSideToRawMode(modal);
    _updateModalDiffBadgeAndMeta(modal);
  }, 200);
}

// ── Switch the OLD description panel to plain raw-text highlighting (used while the
// NEW side's textarea is focused, so both sides compare apples-to-apples raw text). ──
function _switchOldSideToRawMode(modal) {
  const oldDescEl = modal.querySelector('.modal-desc-display[data-diff-side="old"]');
  if (!oldDescEl || !_modalState?.compareTask) return;
  // Diff and display must use the SAME string — ranges computed against
  // normalizeRaw()'d text but sliced out of the original would be off by however
  // many "\~" -> "~" collapses occurred before each offset. Unescaping is also the
  // right thing to *show* here: a rendered-markdown view would show "~" too.
  const rawOld = normalizeRaw(_modalState.compareTask.description || '');
  const rawNew = normalizeRaw(_modalState.draft.description || '');
  const ops = diffWords(rawOld, rawNew);
  const { oldRanges } = opsToRanges(ops);
  oldDescEl.classList.add('diff-raw-mode');
  oldDescEl.innerHTML = highlightPlainText(rawOld, oldRanges, 'diff-removed', 'del')
    || `<span class="diff-empty">${escapeAttr(t('diff.empty'))}</span>`;
  _fitDiffDescriptions(modal); // (TPT9615) the raw text's floor, not the rendered one's
}

// ── Compact "what else changed" row (tags/dependencies/sprint) + the change-count
// badge. status is deliberately excluded — see summarizeMetadata() in
// modified-task-diff.js for why. ──
function _updateModalDiffBadgeAndMeta(modal) {
  const { compareTask, draft } = _modalState;
  const titleChanged = normalizeRaw(compareTask.title || '') !== normalizeRaw(draft.title || '');
  const descChanged = normalizeRaw(compareTask.description || '') !== normalizeRaw(draft.description || '');
  const metaSummary = summarizeMetadata(compareTask, draft);
  _renderDiffMetaRow(modal, metaSummary);
  const totalChanges = (titleChanged ? 1 : 0) + (descChanged ? 1 : 0)
    + metaSummary.tags.added.length + metaSummary.tags.removed.length
    + metaSummary.dependencies.added.length + metaSummary.dependencies.removed.length
    + (metaSummary.priority ? 1 : 0) + (metaSummary.category ? 1 : 0) + (metaSummary.assignee ? 1 : 0);
  const badge = modal.querySelector('.diff-change-badge');
  if (badge) {
    badge.hidden = false;
    badge.textContent = totalChanges > 0 ? tc('diff.changeCount', totalChanges) : t('diff.noChanges');
  }
}

// (TPT9611) One removed or added tag or dependency chip of the meta row. Its state is drawn (a
// struck-through red tint, a ringed green one) and also written: a visually hidden "Removed:" or
// "Added:" in the project language opens the chip, so a screen reader reads "Removed: billing",
// not a bare name it cannot tell from the added ones. .visually-hidden takes no room, so the chip
// draws only the name and keeps its size and wrapping.
function _diffChipHtml(name, removed) {
  const cls = removed ? 'tag-diff-removed' : 'tag-diff-added';
  const state = t(removed ? 'diff.chipRemoved' : 'diff.chipAdded');
  return `<span class="tag-chip ${cls}"><span class="visually-hidden">${escapeAttr(state)} </span>${escapeAttr(name)}</span>`;
}

function _renderDiffMetaRow(modal, summary) {
  const row = modal.querySelector('.diff-meta-row');
  if (!row) return;
  const parts = [];
  if (summary.tags.added.length || summary.tags.removed.length) {
    const chips = [
      ...summary.tags.removed.map(tag => _diffChipHtml(tag, true)),
      ...summary.tags.added.map(tag => _diffChipHtml(tag, false)),
    ].join('');
    parts.push(`<div class="diff-meta-item"><span class="diff-meta-label">${escapeAttr(t('field.tags'))}</span>${chips}</div>`);
  }
  if (summary.dependencies.added.length || summary.dependencies.removed.length) {
    const chips = [
      ...summary.dependencies.removed.map(id => _diffChipHtml(id, true)),
      ...summary.dependencies.added.map(id => _diffChipHtml(id, false)),
    ].join('');
    parts.push(`<div class="diff-meta-item"><span class="diff-meta-label">${escapeAttr(t('field.dependencies'))}</span>${chips}</div>`);
  }
  if (summary.priority) {
    const fmt = (p) => p === 0 ? t('backlog.title') : groupTitle(p);
    parts.push(`<div class="diff-meta-item"><span class="diff-meta-label">${escapeAttr(groupNoun())}</span> ${escapeAttr(fmt(summary.priority.from))} → ${escapeAttr(fmt(summary.priority.to))}</div>`);
  }
  row.innerHTML = parts.length ? parts.join('') : `<span class="diff-meta-empty">${escapeAttr(t('diff.noOtherChanges'))}</span>`;
  row.hidden = false;
}

// (TPT197) `hideBrowserTools` mirrors _agentModelControlHtml's flag so an agent switch inside
// the objective-chat proposal-edit modal can't re-reveal the Codex browser-tools row that
// render-time keeps hidden there. Default false = New Task form + board modal, unchanged.
export function _applyModalAgentModelVisibility(modal, assignee, draft, projectConfig = {}, { hideBrowserTools = false } = {}) {
  const a = assignee || '';
  const supportsModel = a === 'claude' || a === 'codex';
  const modelRow = modal.querySelector('.modal-agent-model-row');
  const modelSelect = modal.querySelector('.modal-agent-model-select');
  const designRow = modal.querySelector('.modal-claude-design-row');
  const browserRow = modal.querySelector('.modal-codex-browser-row');
  if (modelRow) modelRow.hidden = !supportsModel;
  if (modelSelect) {
    modelSelect.dataset.agent = supportsModel ? a : '';
    modelSelect.innerHTML = _modelOptionsForAgent(a, draft, projectConfig);
  }
  if (designRow) designRow.hidden = a !== 'claude';
  // The New Task form sets the draft's effort when the agent changes.
  const effortRow = modal.querySelector('.modal-effort-row');
  const effortSelect = modal.querySelector('.modal-effort-select');
  if (effortRow) effortRow.hidden = !supportsModel && a !== 'pi';
  if (effortSelect) {
    effortSelect.innerHTML = _effortOptionsHtml(draft);
    effortSelect.value = draft.effort || (a === 'pi' ? '' : DEFAULT_EFFORT);
  }
  // (TPT95) Same hidden-toggle-only convention as designRow above — checked state is
  // baked in at HTML-render time from state.browserTools and doesn't need a rebuild
  // here (state.browserTools doesn't change mid-visibility-toggle).
  if (browserRow) browserRow.hidden = hideBrowserTools || a !== 'codex';
}

// (TPT9457) The General tab's Agent field: the shared agent picker with the bulk bar's flyout
// menu (renderAgentPicker() `menu`, built by the board's taskAgentMenu()). One row per agent; each
// agent with models opens a flyout of "Project default" and its models by name, and (TPT9497)
// each task model row a second flyout of the effort levels, so one pick sets
// agent, model and effort. The trigger names the agent, its model and the effort. (TPT9498) The
// menu is built from the draft, so the flyouts of the draft's own agent check the draft's own
// model and, under it, the draft's effort — saved or just picked; every other row is pre-loaded
// from the picks remembered for this project: beside another agent the model last picked for it,
// under another model the effort last picked for its agent (taskAgentMenu()). Locked — the
// same trigger, no menu — while the agent is locked (in progress, canceled) or the task is
// read-only. One builder for the render and every re-render (_syncModalAgentPicker()).
function _agentPickerHtml(draft) {
  const locked = commands.isAgentLocked(draft.status) || _isModalReadOnly(draft);
  return commands.renderAgentPicker('agentAssignee', draft.agentAssignee || '', locked, commands._taskAgentMenuIds(), null, { menu: commands.taskAgentMenu(draft, _modalState?.projectConfig), triggerClass: FIELD_CONTROL });
}

// (TPT9457) The trigger's accessible name is the row label plus what it shows (agent, model,
// effort), and an unlocked trigger is described by the flyout hint (also its title, after a Pi pin
// hint). A pick goes to the handler _attachModalHandlers() keeps on _modalState.
function _wireModalAgentPicker(picker) {
  commands.mountAgentPicker(picker, {
    labelId: 'modal-agent-label',
    triggerId: 'modal-agent-trigger',
    hint: picker?.classList.contains('agent-picker--disabled') ? '' : t('modal.agentHint'),
    hintId: 'modal-agent-hint',
    onPick: (value, pick) => _modalState?._onAgentPick?.(value, pick),
  });
}

// (TPT9457) Re-renders the Agent field from the draft: after a pick (initAgentPicker() repaints
// the trigger with the agent only), after a status change (the lock), and — `refresh` — once fresh
// project defaults or models arrive, which leaves an open menu alone like the bulk bar's refresh.
// Keyboard focus on the old trigger moves to the new one.
function _syncModalAgentPicker(modal, { refresh = false } = {}) {
  const old = modal?.querySelector('.agent-picker[data-name="agentAssignee"]');
  if (!old || !_modalState) return;
  if (refresh && old._portaledDropdown) return;
  commands.closeOpenAgentPicker(old);
  const hadFocus = old.contains(document.activeElement);
  const tmp = document.createElement('div');
  tmp.innerHTML = _agentPickerHtml(_modalState.draft);
  const next = tmp.firstElementChild;
  old.replaceWith(next);
  _wireModalAgentPicker(next);
  if (hadFocus) next.querySelector('.agent-picker-trigger')?.focus();
}

// (C1505/TPT9457) Fresh project defaults or the live model registry: the Agent menu re-renders
// (its "Project default" rows and model lists) and the Design mode / Browser tools rows follow the
// agent.
function _refreshModalAgentFields(modalEl, { refresh = true } = {}) {
  if (!modalEl || !_modalState) return;
  _syncModalAgentPicker(modalEl, { refresh });
  _applyModalAgentModelVisibility(modalEl, _modalState.draft.agentAssignee || '', _modalState.draft, _modalState.projectConfig || {}, { hideBrowserTools: !!_modalState.callbacks.preloadedTask });
}

// A confirmed Start updates the Agent field and both save baselines. Keep every other draft
// field and its DOM intact, including a description editor with a live selection or upload.
export function applyTaskStartAgentPatch({ id, ...fields }) {
  if (_modalState?.taskId !== id || _modalState.callbacks.preloadedTask) return;
  Object.assign(_modalState.draft, fields);
  Object.assign(_modalState.original, fields);
  Object.assign(_modalState.lastSaved, fields);
  if (_modalState.taskRefreshRequest) void refreshTaskEditSnapshot();
  const modal = document.getElementById('task-edit-modal');
  if (!modal) return;
  _refreshModalAgentFields(modal, { refresh: false });
  _syncModalStartVisibility();
  _modalUpdateButtonStates(modal.querySelector('.btn-modal-save'), modal.querySelector('.btn-modal-reset'));
}

// Editable draft fields and their PATCH keys. Priority also writes sprint_id for Backlog.
const TASK_EDIT_PATCH_KEYS = {
  title: 'title', description: 'description', status: 'status', priority: 'priority',
  assignee: 'assignee', agentAssignee: 'agent_assignee',
  claudeModel: 'claude_model', codexModel: 'codex_model', piModel: 'pi_model', effort: 'effort',
  claudeDesignMode: 'claude_design_mode', agentPermissionMode: 'agent_permission_mode',
  cowboyMode: 'cowboy_mode', tags: 'tags', dependencies: 'dependencies',
};

function _sameTaskField(a, b) {
  return a === b || (Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => value === b[index]));
}

// Frames arrive through multiple channels and carry no revision. Treat a matching frame as an
// invalidation so a delayed frame can't replace the snapshot from the authoritative task read.
export async function refreshTaskEditSnapshot(update) {
  const st = _modalState;
  if (!st || st.cachedForEdit || st.callbacks.preloadedTask || st.compareTask
      || (update && update.id !== st.taskId)) return;
  const request = st.taskRefreshRequest = {};
  const { task } = await loadTaskForAction(st.taskId, 'modal.errOpen');
  if (_modalState !== st || st.taskRefreshRequest !== request) return;
  st.taskRefreshRequest = null;
  if (task?.id !== st.taskId || !task.status) return;
  _rebaseTaskEditSnapshot(st, task);
}

function _rebaseTaskEditSnapshot(st, task, baseline = st.original) {
  const { draft, original, lastSaved } = st;
  const changed = new Set();
  const previousDescription = draft.description;
  for (const field of [...Object.keys(TASK_EDIT_PATCH_KEYS), 'canEdit', 'category']) {
    if (task[field] === undefined) continue;
    if (_sameTaskField(draft[field], baseline[field]) && !_sameTaskField(draft[field], task[field])) {
      draft[field] = structuredClone(task[field]);
      changed.add(field);
    }
    original[field] = lastSaved[field] = structuredClone(task[field]);
  }
  const modal = document.getElementById('task-edit-modal');
  if (!modal) return;
  if (changed.has('title')) {
    const titleInput = modal.querySelector('.modal-title-input');
    if (titleInput) setValueKeepingCaret(titleInput, draft.title);
    const headerTitle = modal.querySelector('.modal-head-title');
    if (headerTitle) headerTitle.textContent = headerTitle.title = draft.title;
  }
  if (changed.has('description')) {
    const editor = st._descEditor?.ta;
    if (editor?.isConnected) {
      setValueKeepingCaret(editor, draft.description || '');
      renderAttachmentStrip(editor);
      if (st.pane === 'edit') _growDescTextarea(editor, false);
    } else {
      _paintClosedDescription(st, previousDescription);
    }
  }
  if (changed.has('priority')) {
    st._sprintCombo?.setValue(taskHasNullSprint(draft) ? 'null' : draft.priority);
  }
  const select = modal.querySelector('.modal-status-select');
  if (select && select.value !== draft.status) {
    // A newly configured status may have arrived before the workflow registry refreshed.
    if (![...select.options].some(option => option.value === draft.status)) {
      const option = document.createElement('option');
      option.value = draft.status;
      option.textContent = statusLabel(draft.status);
      select.append(option);
    }
    select.value = draft.status;
  }
  const lockChanged = changed.has('status') || changed.has('canEdit') || changed.has('assignee');
  if (lockChanged) {
    if (!_isModalReadOnly(draft)) st._mountDescriptionEmbed?.();
    _syncModalStatusControls(modal, select);
  } else if (['agentAssignee', 'claudeModel', 'codexModel', 'piModel', 'effort'].some(field => changed.has(field))) {
    _refreshModalAgentFields(modal, { refresh: false });
  }
  if (changed.has('assignee')) st._memberCombo?.refresh();
  if (changed.has('claudeDesignMode')) {
    const designMode = modal.querySelector('.modal-claude-design-mode');
    if (designMode) designMode.checked = !!draft.claudeDesignMode;
  }
  if (changed.has('agentPermissionMode') && st._permissionModeSelect) {
    st._permissionModeSelect.value = draft.agentPermissionMode || '';
  }
  if (changed.has('agentPermissionMode') || changed.has('cowboyMode')) {
    _syncCowboyModeRow(modal, draft);
  }
  if (changed.has('tags')) st._refreshTagChips?.();
  if (changed.has('dependencies')) st._depsInput?.refreshChips();
  _syncModalStartVisibility();
  _modalUpdateButtonStates(modal.querySelector('.btn-modal-save'), modal.querySelector('.btn-modal-reset'));
}

function _syncModalStatusControls(modal, select) {
  const { draft, _memberCombo } = _modalState;
  select.style.setProperty('--status-color', statusColor(draft.status));
  _applyModalLockState(modal, draft);
  _refreshModalAgentFields(modal, { refresh: false });
  _memberCombo?.setDisabled(commands.isAgentLocked(draft.status) || _isModalReadOnly(draft));
}

// ── (C1470) Map a click inside the rendered .modal-desc-display onto an offset in
//    rawMarkdown, so entering edit mode lands the caret near the clicked word instead
//    of always at 0. document.caretRangeFromPoint is the standard/Chromium API;
//    caretPositionFromPoint is the (older-Firefox-only) fallback shape, {offsetNode,
//    offset} instead of {startContainer, startOffset}. Returns null on anything it
//    can't resolve — callers fall back to today's caret-0 behavior. try/catch on
//    purpose: a caret nicety must never be able to break click-to-edit itself. ──
function _caretOffsetFromClick(evt, rawMarkdown) {
  try {
    const root = evt.currentTarget;
    if (!root || !rawMarkdown) return null;
    if (evt.detail === 0) return null; // synthetic click (e.g. keyboard-triggered) — no real coords
    let node, offset;
    if (typeof document.caretRangeFromPoint === 'function') {
      const range = document.caretRangeFromPoint(evt.clientX, evt.clientY);
      if (!range) return null;
      node = range.startContainer;
      offset = range.startOffset;
    } else if (typeof document.caretPositionFromPoint === 'function') {
      const pos = document.caretPositionFromPoint(evt.clientX, evt.clientY);
      if (!pos) return null;
      node = pos.offsetNode;
      offset = pos.offset;
    } else {
      return null;
    }
    if (!node || node.nodeType !== Node.TEXT_NODE || !root.contains(node)) return null;

    const { segments } = collectTextSegments(root);
    const hitIndex = segments.findIndex(seg => seg.node === node);
    if (hitIndex === -1) return null;
    const nodeTexts = segments.map(seg => seg.node.nodeValue);
    return mapRenderedOffsetToRaw(nodeTexts, hitIndex, offset, rawMarkdown);
  } catch {
    return null;
  }
}

// (TPT179) Single predicate for every read-only lock in the edit modal: a task this user may not
// change (commands.isTaskReadOnly — (TPT9417) the API's can_edit, task-edit-rule.js; was an
// assignee comparison, C1407) OR an explicit callbacks.readOnly opt-in from the opener.
function _isModalReadOnly(draft) {
  return commands.isTaskReadOnly(draft) || !!_modalState?.callbacks?.readOnly || !!_modalState?.discussLocked;
}

// (TPT9417) The banner of a task the API's task edit rule makes read-only: another member's task
// names its assignee and who may change it; a locked task that is unassigned or the user's own can
// only be locked by a project role that cannot change tasks.
function _editLockBannerText(draft) {
  return taskEditLockKey(draft, state.currentUserId) === 'task.editLockedRole'
    ? t('modal.readOnlyRole')
    : t('modal.readOnlyAssignee', { name: commands._memberLabelFor(draft.assignee) });
}

function _applyModalLockState(modal, draft) {
  const readOnly = _isModalReadOnly(draft);
  const locked = isInProgressName(draft.status) || readOnly;
  const titleInput = modal.querySelector('.modal-title-input');
  // C1095: in diff mode there are two .modal-desc-display elements (old + new) —
  // the lock only ever applies to the editable (new/no-diff-attr) one; the old side
  // is inherently read-only regardless of lock state.
  const descDisplay = modal.querySelector('.modal-desc-display:not([data-diff-side="old"])');
  const descTextarea = modal.querySelector('.modal-desc-textarea');
  const sprintComboEl = modal.querySelector('.sprint-combo[data-id="modal-sprint-combo"]');
  const sprintInput = sprintComboEl?.querySelector('.sprint-combo-input');
  const sprintDropdown = sprintComboEl && (sprintComboEl._portaledDropdown || sprintComboEl.querySelector('.sprint-combo-dropdown'));

  if (titleInput) {
    titleInput.readOnly = locked;
    titleInput.classList.toggle('field-locked', locked);
  }
  // (TPT9613) The description and the compare view's PROPOSED title are text in every state: no
  // role, tab stop or name of their own. While editable a click on them opens their editor
  // (data-click-to-edit), and their Edit button shows — Edit description through _syncDescEmbed()
  // below, Edit title unless its input is up. Locked, neither does.
  if (descDisplay) {
    descDisplay.classList.toggle('field-locked', locked);
    descDisplay.toggleAttribute('data-click-to-edit', !locked);
  }
  modal.querySelector('.diff-title-display[data-diff-side="new"]')?.toggleAttribute('data-click-to-edit', !locked);
  const editTitleBtn = modal.querySelector('.modal-edit-btn[data-edit-field="title"]');
  if (editTitleBtn) editTitleBtn.hidden = locked || !titleInput?.hidden;
  if (descTextarea) {
    const wasLocked = descTextarea.readOnly;
    descTextarea.readOnly = locked;
    descTextarea.classList.toggle('field-locked', locked);
    if (locked !== wasLocked) renderAttachmentStrip(descTextarea);
  }
  if (sprintInput) {
    sprintInput.disabled = locked;
    sprintInput.classList.toggle('field-locked', locked);
  }
  if (sprintDropdown && locked) {
    sprintDropdown.hidden = true;
  }

  // (TPT55) The Claude design-mode checkbox carries a `disabled` attribute baked in at render
  // time from the `agentLocked` local (_renderTaskEditModal — same predicate as below). Unlike
  // the agent picker (re-rendered by _syncModalAgentPicker(), which carries the model and effort
  // since TPT9457) and the member combo (setDisabled()), it had no live re-sync, so switching
  // status back to a pending role inside an already-open modal left it stuck disabled from the
  // prior in_progress/canceled/read-only render. Re-derive and reapply here so status changes
  // take effect immediately; the call from _renderTaskEditModal() itself is a no-op since it
  // recomputes the identical value the markup already used.
  const agentLocked = commands.isAgentLocked(draft.status) || readOnly;
  const designModeCb = modal.querySelector('.modal-claude-design-mode');
  if (designModeCb) designModeCb.disabled = agentLocked;
  // (TPT95) Same live re-sync as the checkbox above.
  modal.querySelectorAll('.modal-browser-tool').forEach(cb => { cb.disabled = agentLocked; });
  modal.querySelector('.task-edit-panel').setAttribute('aria-label',
    t(readOnly ? 'modal.taskDetails' : 'modal.editTask', { id: draft.id }));
  let banner = modal.querySelector('.modal-edit-lock');
  if (readOnly) {
    if (!banner) {
      banner = document.createElement('div');
      banner.className = 'modal-readonly-banner modal-edit-lock';
      modal.querySelector('.modal-scroll-body').prepend(banner);
    }
    banner.textContent = commands.isTaskReadOnly(draft)
      ? _editLockBannerText(draft) : t('modal.readOnlyDiscuss');
  } else {
    banner?.remove();
  }
  modal.querySelector('.modal-status-select').disabled = readOnly || !!_modalState.cachedForEdit;
  for (const input of modal.querySelectorAll('.modal-tag-input, .modal-dep-input, .modal-cowboy-mode')) {
    input.disabled = readOnly;
  }
  for (const button of modal.querySelectorAll('.modal-tags .chip-remove, .modal-deps .chip-remove')) {
    button.disabled = button.hidden = readOnly;
  }
  const manage = modal.querySelector('.modal-actions-manage');
  if (manage) manage.hidden = readOnly;
  if (_modalState._permissionModeSelect) _modalState._permissionModeSelect.disabled = readOnly;
  _syncDescEmbed(modal); // (TPT9346) the description's Embed row follows the description lock
}

// (C1316) Single source of truth for the modal dirty check — was inlined identically
// at 4 call sites (closeTaskEditModal, initial render, button-state sync, Start branch).
function _isModalDirty() {
  if (!_modalState) return false;
  const { draft, original } = _modalState;
  return Object.keys(TASK_EDIT_PATCH_KEYS).some(field => !_sameTaskField(draft[field], original[field]));
}

// (TPT9001/TPT660) Failure toast for every task write this modal makes, and (TPT665) for the
// task-open fetch. "Network error" only when the request got no answer (isTransportError:
// fetch rejected, API unreachable, gateway 502/503/504); anything the server answered — a
// validation rejection such as the TAGS_UNREGISTERED tag gate, the TPT34 author-only comment
// 403, an auth failure on open — gets `key` ("Save failed", "Comment failed", "Could not open
// task", …) with errorDetail(err): the server's text without Electron's IPC wrapper.
function _toastWriteFailure(err, key, opts) {
  // (TPT9417) The API's task edit rule refused the write (the task changed hands since it opened):
  // name the rule, not the raw 403.
  if (isTaskEditRefusal(err)) {
    showToast(t('task.editLocked'), 'error', opts);
    return;
  }
  showToast(t(isTransportError(err) ? 'common.networkError' : key, { msg: errorDetail(err) }), 'error', opts);
}

// persistDraft()'s toast: held 10s like the chat's save errors — a gate message is long and
// says what to do next.
const SAVE_ERROR_TOAST_MS = 10000;
function _toastSaveFailure(err) {
  _toastWriteFailure(err, 'modal.errSave', { durationMs: SAVE_ERROR_TOAST_MS });
}

function _modalUpdateButtonStates(saveBtn, resetBtn) {
  // (TPT9512) The render's own rule (`!dirty || readOnly`): a read-only modal offers no Save or
  // Reset, whatever its draft holds. _isModalDirty() is false without a modal state.
  const off = !_isModalDirty() || _isModalReadOnly(_modalState.draft);
  // (TPT9346) A save waiting for description uploads keeps Save disabled, whatever lands meanwhile.
  saveBtn.disabled = off || !!_modalState?._waitingForUploads;
  resetBtn.disabled = off;
  _syncPaneDots(document.getElementById('task-edit-modal'));
}

// (TPT499) Scroll position of a scroll region as a 0..1 fraction (0 when it doesn't scroll).
function _scrollRatio(el) {
  const range = el.scrollHeight - el.clientHeight;
  return range > 0 ? el.scrollTop / range : 0;
}
function _applyScrollRatio(el, ratio) {
  el.scrollTop = Math.round(ratio * Math.max(0, el.scrollHeight - el.clientHeight));
}

// (TPT499) Grow the description editor to its content. Unlike utils.js autoGrowTextarea(), it
// leaves overflow-y to CSS: in the modal's flex body the textarea can be shrunk below this height
// when the panel hits its cap, and must still scroll then. The diff view keeps its 40vh cap
// (styles.css .task-edit-panel--diff .modal-desc-textarea); the plain view has none — the panel's
// cap and flex shrink bound it.
function _growDescTextarea(ta, isDiff) {
  if (!ta?.isConnected) return;
  const scrollTop = ta.scrollTop;
  ta.style.height = 'auto';
  const cap = isDiff ? window.innerHeight * 0.4 : Infinity;
  ta.style.height = Math.min(ta.scrollHeight, cap) + 'px';
  ta.scrollTop = scrollTop;
}

function _bindHeightResize(modal) {
  const handle = modal.querySelector('.modal-resize-handle');
  if (!handle) return;
  const panel = modal.querySelector('.task-edit-panel');
  const body = modal.querySelector('.modal-scroll-body');
  const st = _modalState;
  const setHeight = (height) => panel.style.setProperty('--task-edit-height', `min(${height}px, 100%)`);
  if (st.editHeight != null) setHeight(st.editHeight);

  let drag = null;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || drag) return;
    const height = panel.getBoundingClientRect().height;
    // Start with space in use, including any fixed content overflowing the body in a short window.
    // Subtract only the space the visible flex regions can give up before hitting their floors.
    let minHeight = height + Math.max(0, body.scrollHeight - body.clientHeight);
    for (const child of body.children) {
      const style = getComputedStyle(child);
      const min = Number.parseFloat(style.minHeight);
      if (style.display !== 'none' && Number(style.flexShrink) > 0 && min > 0) {
        minHeight -= child.getBoundingClientRect().height - min;
      }
    }
    // Keep focus in the description editor while dragging its containing panel.
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, y: event.clientY, height, minHeight, moved: false };
  });
  handle.addEventListener('pointermove', (event) => {
    if (drag?.pointerId !== event.pointerId || (!drag.moved && event.clientY === drag.y)) return;
    // A centered standalone panel moves its bottom edge by half the height change.
    const scale = st.tabs ? 1 : 2;
    setHeight(Math.max(drag.minHeight, drag.height + (event.clientY - drag.y) * scale));
    drag.moved = true;
  });
  handle.addEventListener('lostpointercapture', (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    if (drag.moved && panel.getAttribute('data-pane') === 'edit') {
      // Save the rendered height after the existing frame cap has been applied.
      st.editHeight = panel.getBoundingClientRect().height;
      setHeight(st.editHeight);
    }
    drag = null;
  });
}

function _attachModalHandlers(modal) {
  const overlay  = modal.querySelector('.task-edit-overlay');
  _bindHeightResize(modal);
  const titleInput = modal.querySelector('.modal-title-input');
  // C1095: in diff mode there are two .modal-desc-display elements (old + new) — the
  // editable one is always the one WITHOUT data-diff-side="old" (either the plain
  // no-diff-mode element, or the new/right-hand one).
  const descDisplay = modal.querySelector('.modal-desc-display:not([data-diff-side="old"])');
  const statusSelect = modal.querySelector('.modal-status-select');
  const agentPickerEl = modal.querySelector('.agent-picker[data-name="agentAssignee"]');
  const saveBtn  = modal.querySelector('.btn-modal-save');
  const resetBtn = modal.querySelector('.btn-modal-reset');
  modal.querySelector('.btn-modal-cancel').addEventListener('click', () => { void requestCloseTaskEditModal(); });
  const sprintCombo = modal.querySelector('.sprint-combo[data-id="modal-sprint-combo"]');

  const upd = () => _modalUpdateButtonStates(saveBtn, resetBtn);
  const permissionSelect = modal.querySelector('[data-permission-mode-select]');
  if (permissionSelect) {
    _modalState._permissionModeSelect = bindPermissionModeSelect(permissionSelect, value => {
      const draft = _modalState.draft;
      const wasBypass = _draftStartsInBypass(draft);
      draft.agentPermissionMode = value || null;
      // Leaving Bypass clears the scope; returning to Bypass starts Disabled. Bypass to Bypass (override ⇄ an inherited Bypass) keeps it.
      if (draft.cowboyMode && (!wasBypass || !_draftStartsInBypass(draft))) draft.cowboyMode = 'disabled';
      _syncCowboyModeRow(modal, draft);
      upd();
      const { model, effort } = commands.taskAgentModelAndEffort(draft, _modalState.projectConfig);
      void maybeShowFrontierBypassNotice(draft.agentAssignee, model, effort, {
        task: draft,
        projectDefault: projectPermissionMode(),
        returnFocus: () => modal.querySelector('.permission-mode-select-trigger'),
        allowUseHigh: false,
      });
    });
    // Permission changes configure the next run, including while a session is active.
    _modalState._permissionModeSelect.disabled = _isModalReadOnly(_modalState.draft);
  }
  // Apply the menu's model and effort together. The picker re-renders from those draft fields,
  // and the Design mode / Browser tools rows follow the selected agent.
  const commitAgentChoice = (value, pick = {}) => {
    commands._applyAgentMenuPick(_modalState.draft, value, pick);
    _syncModalAgentPicker(modal);
    _applyModalAgentModelVisibility(modal, _modalState.draft.agentAssignee || '', _modalState.draft, _modalState.projectConfig || {}, { hideBrowserTools: !!_modalState.callbacks.preloadedTask });
    upd();
  };
  _modalState._onAgentPick = async (value, pick) => {
    const stateAtPick = _modalState;
    commitAgentChoice(value, pick);
    const { model, effort } = commands.taskAgentModelAndEffort(stateAtPick.draft, stateAtPick.projectConfig);
    const useHigh = await maybeShowFrontierPickNotice(value, model, effort, {
      task: stateAtPick.draft,
      projectDefault: projectPermissionMode(),
      returnFocus: () => modal.querySelector('#modal-agent-trigger'),
    });
    if (useHigh && _modalState === stateAtPick) {
      rememberAgentPick(value, { effort: 'high' });
      commitAgentChoice(value, { effort: 'high' });
    }
  };
  const switchTab = (tab) => {
    modal.querySelectorAll('.modal-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    modal.querySelectorAll('.modal-tab-panel').forEach(panel => {
      panel.hidden = panel.dataset.tab !== tab;
    });
    // (TPT9340) Compact description on Comments / Notifications, whole on General; then the
    // comment clamps, measured now that the list has layout (before the read observer below).
    _syncDescCollapse(modal);
    if (tab === 'comments') {
      _syncCommentClamps(modal.querySelector('.comments-list'));
      _observeVisibleComments(modal);
    } else {
      _disconnectCommentSeenObserver();
    }
    if (tab === 'notifications') {
      // (TPT17) Refetch on every activation — not just on modal open — so a comment/status
      // change made by someone else while the modal was already open shows up, and the
      // Subscribed checkbox always reflects the server's current state.
      _disconnectNotifSeenObserver();
      if (_modalState) {
        _modalState.eventsLoading = true;
        _renderModalEvents(modal);
        void _loadModalEvents(_modalState.taskId);
      }
    } else {
      _disconnectNotifSeenObserver();
    }
  };

  modal.querySelectorAll('.modal-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Backdrop close: require both mousedown+mouseup on overlay — prevents resize-drag
  // releasing over backdrop from closing the modal.
  let _overlayMdTarget = null;
  overlay.addEventListener('mousedown', (e) => { _overlayMdTarget = e.target; });
  overlay.addEventListener('mouseup', (e) => {
    if (_overlayMdTarget === overlay && e.target === overlay) void requestCloseTaskEditModal();
    _overlayMdTarget = null;
  });

  // C981: delegated click-to-zoom on rendered images inside the description
  // and comments. Registered on .task-edit-panel (rebuilt each full re-render,
  // but survives per-comment re-renders which only replace .comments-list) so
  // one listener covers both surfaces without re-attaching per image. Capture
  // phase + stopPropagation so an image click never reaches descDisplay's own
  // click handler (which would otherwise swap the description into edit mode).
  const panel = modal.querySelector('.task-edit-panel');
  panel?.addEventListener('click', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (!img.closest('.modal-desc-display') && !img.closest('.comment-item')) return;
    e.preventDefault();
    e.stopPropagation();
    // The shared lightbox (image-lightbox.js): Escape or a click closes only it, never the modal.
    openImageLightbox(img.currentSrc || img.src, { alt: img.alt });
  }, true);

  // Title
  titleInput.addEventListener('input', () => {
    _modalState.draft.title = titleInput.value;
    upd();
    if (_modalState.compareTask) _scheduleModalDiffRecompute(modal, { title: true });
  });

  // C1095: diff mode — title display swaps to the (hidden-by-default) input on click,
  // mirroring the description's click-to-edit pattern below. Non-diff mode leaves
  // titleInput visible/editable directly, exactly as before. (TPT9613) The Edit title button above
  // the display opens it too — Enter or Space, as on any button. The button steps aside while the
  // input is up, and Escape gives the focus back to it.
  if (_modalState.compareTask) {
    const newTitleDisplay = modal.querySelector('.diff-title-display[data-diff-side="new"]');
    const editTitleBtn = modal.querySelector('.modal-edit-btn[data-edit-field="title"]');
    const titleLocked = () => !_modalState || isInProgressName(_modalState.draft.status) || _isModalReadOnly(_modalState.draft);
    const editTitle = () => {
      if (titleLocked()) return;
      if (newTitleDisplay) newTitleDisplay.hidden = true;
      titleInput.hidden = false;
      titleInput.focus();
      if (editTitleBtn) editTitleBtn.hidden = true;
    };
    newTitleDisplay?.addEventListener('click', editTitle);
    editTitleBtn?.addEventListener('click', editTitle);
    titleInput.addEventListener('blur', () => {
      titleInput.hidden = true;
      if (newTitleDisplay) newTitleDisplay.hidden = false;
      if (editTitleBtn) editTitleBtn.hidden = titleLocked();
      _applyModalDiffHighlights(modal);
    });
    titleInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); titleInput.blur(); _focusEditFieldButton(modal, 'title');
      }
    });
  }

  // (TPT9346) Description attachments — the Embed control under the description, files dropped on
  // the description or its editor, images pasted into the editor — counted per render of the form
  // (open, Reset): see _descUploadOptions(). Each reference goes in at the caret
  // (_descInsertTarget()).
  const formState = _modalState;
  const descSession = { pending: 0, waiters: [], images: new Map() };
  formState._descUploads = descSession;
  const descUploads = _descUploadOptions(formState, descSession);
  const descTarget = () => _descInsertTarget(formState, descSession);

  // A click on the description display opens its editor when the text is editable; (TPT9613) from
  // the keyboard the Edit description button under it does (`evt` null: the caret starts at 0).
  // (TPT9346) An attachment insert opens it too: unfocused, with the caret at `caret`
  // ([start, end]). Returns the editor ({ ta, close }), or null when the description can't be
  // edited now.
  const editDescription = (evt, { focus = true, caret = null } = {}) => {
    if (!_modalState) return null; // modal torn down mid-flight — draft below would throw
    // (TPT9411) A link in the rendered description — a file chip, a web link — does what a link
    // does (file-attach.js downloads a chip); it never also opens the editor.
    if (evt && evt.target !== descDisplay && evt.target?.closest?.('a[href]')) return null;
    if (isInProgressName(_modalState.draft.status)) return null;
    if (_isModalReadOnly(_modalState.draft)) return null; // (C1470) was CSS-only (.field-locked pointer-events) before
    if (descDisplay.dataset.diffSide === 'old') return null; // defensive — old side never has this listener (selector at top of fn), but never let it click-to-edit if it ever does
    if (descDisplay.style.display === 'none') return null;
    const st = _modalState;
    const rawDesc = st.draft.description || '';
    // (C1470) Resolve BEFORE any DOM changes — needs the display's live rendered geometry.
    // Maps against the raw value verbatim (not normalizeRaw()'d) since that's what ta.value
    // is about to hold.
    const caretOffset = !caret && evt instanceof MouseEvent && evt.detail > 0
      ? _caretOffsetFromClick(evt, rawDesc) : null;
    // Measure before any DOM changes so layout is stable
    const displayHeight = descDisplay.getBoundingClientRect().height;
    // (TPT499) The description is a scroll region now — carry its scroll position into the
    // editor (as a fraction: rendered markdown and raw text differ in height) and back out.
    const displayScrollRatio = _scrollRatio(descDisplay);
    // (TPT9340) A description clamped to three lines (Comments / Notifications) opens the editor
    // at its full size rather than at the clamp's height.
    const fromCollapsed = descDisplay.classList.contains('modal-desc-display--collapsed');
    const ta = document.createElement('textarea');
    ta.id = 'modal-desc-textarea';
    ta.className = 'modal-desc-textarea';
    ta.setAttribute('aria-label', t('field.description'));
    ta.value = rawDesc;
    ta.style.height = displayHeight + 'px'; // pre-reparent pin, avoids a flash before the correction below
    descDisplay.style.display = 'none';
    descDisplay.parentNode.insertBefore(ta, descDisplay.nextSibling);
    // (TPT9346) A pasted image goes in at the caret through task-board.js attachImagePaste(),
    // dropped files through the Embed control's drop (embed-menu.js) — both counted as this
    // form's description uploads.
    commands.attachImagePaste(ta, null, descUploads.imageOpts);
    attachFileDrop(ta, descTarget, descUploads);
    // (C1212) mic → dictate into description via createLiveInserter. keep handle: blur
    // teardown below must not rip field out from under a live recording.
    const micHandle = attachAudioRecorder(ta);
    // (C1470) attachAudioRecorder just re-parented ta into a .audio-rec-wrap and stacked a
    // mic button above it — that adds height the displayHeight pin above didn't account for.
    // Subtract the wrap's overhead so the TOTAL swapped-in block still matches displayHeight.
    const micWrap = ta.closest('.audio-rec-wrap');
    // (TPT499) The wrap stands in for the display in .modal-scroll-body's layout.
    micWrap?.classList.add('modal-desc-edit-wrap');
    // (TPT9410) The images and files the description references, in a strip under the editor
    // (embed-menu.js) — inside the wrap, so the height pin below counts it and it leaves with the
    // editor.
    const strip = renderAttachmentStrip(ta, { container: micWrap });
    if (micWrap) {
      const overhead = micWrap.getBoundingClientRect().height - ta.getBoundingClientRect().height;
      ta.style.height = Math.max(0, displayHeight - overhead) + 'px';
    }
    // `forInsert`: opened unfocused for attachment inserts (_descInsertTarget()), until the user
    // takes it over.
    const editor = { ta, close: null, forInsert: false };
    st._descEditor = editor;
    ta.addEventListener('focus', () => { editor.forInsert = false; });
    if (fromCollapsed) _growDescTextarea(ta, !!_modalState.compareTask);
    _syncDescCollapse(modal); // (TPT9340) hides the Show description toggle while editing
    // (TPT34) Must run before the keydown listener below (Escape→blur) is registered — see
    // _attachMentionTypeahead's own comment for why ordering matters on a shared element.
    _attachMentionTypeahead(ta);
    // C1095: while editing raw markdown, show the OLD side as raw highlighted text too
    // (not rendered) — comparing raw-vs-raw while typing, rendered-vs-rendered once
    // blurred, keeps highlight ranges internally consistent on both sides at all times.
    if (_modalState.compareTask) _switchOldSideToRawMode(modal);
    // (C1470) Set selection before focus() — Chromium scrolls the caret into view on focus,
    // so doing it in this order means the visible scroll position already matches the caret.
    // Null (unresolved click, e.g. clicked padding/an image/unsupported API) falls back to
    // today's top-anchored behavior instead of an arbitrary position.
    if (caret) ta.setSelectionRange(caret[0], caret[1]);
    else ta.setSelectionRange(caretOffset ?? 0, caretOffset ?? 0);
    if (focus) {
      ta.focus();
      if (caretOffset == null && !caret) _applyScrollRatio(ta, displayScrollRatio);
    }
    ta.addEventListener('input', () => {
      _modalState.draft.description = ta.value;
      // (C1470) Auto-grow while typing so leaving edit mode isn't a jump either.
      _growDescTextarea(ta, !!_modalState.compareTask);
      upd();
      if (_modalState.compareTask) _scheduleModalDiffRecompute(modal, { description: true });
    });
    let restoreDisplayFocus = false;
    let closed = false;
    // Commits the text and swaps the rendered description back in. (TPT9346) Remembers the caret:
    // an attachment inserted while the editor is closed goes in there (_descInsertTarget()).
    editor.close = () => {
      if (closed) return;
      closed = true;
      if (st._descEditor === editor) st._descEditor = null;
      if (_modalState !== st || !ta.isConnected) return; // the form was rebuilt or closed meanwhile
      st.draft.description = ta.value;
      st.descCaret = [ta.selectionStart, ta.selectionEnd];
      const wrap = ta.closest('.audio-rec-wrap') || ta; // (C1212) remove mic wrap too, not just ta
      const editorScrollRatio = _scrollRatio(ta);
      if (st.compareTask) {
        descDisplay.style.display = '';
        wrap.remove();
        _applyModalDiffHighlights(modal); // restores rendered markdown + highlights, both sides
      } else {
        descDisplay.innerHTML = _renderDescriptionHtml(ta.value);
        descDisplay.style.display = '';
        wrap.remove();
      }
      strip?.remove(); // (TPT9410) gone with the wrap already, unless the editor had none
      _applyScrollRatio(descDisplay, editorScrollRatio);
      _syncDescCollapse(modal); // (TPT9340) back to the clamp on Comments / Notifications
      upd();
      // (TPT9613) Escape returns to Edit description, shown again by _syncDescCollapse() above.
      if (restoreDisplayFocus) _focusEditFieldButton(modal, 'description');
    };
    ta.addEventListener('blur', (e) => {
      if (closed || _modalState !== st || !ta.isConnected) return;
      st.draft.description = ta.value;
      // (C1212) mic click blurs field (mousedown preventDefault stops focus-steal, but
      // toggling mid-dictation still blurs via other paths) — keep editor open while
      // recording live, else field ripped out from under createLiveInserter. (TPT9346) Same for
      // the native file dialog the Embed control opens: some engines blur the field while it is
      // up, and the picked file goes in at this editor's caret. (TPT9433) And under the image
      // preview a strip tile opens (image-lightbox.js), which takes the focus while it is up and
      // gives it back to that tile.
      if (micHandle?.isActive || st._descPickerOpen || isImageLightboxOpen()
          || st.pane !== 'edit' || e.relatedTarget?.closest('.task-modal-tab')) { upd(); return; }
      // (TPT9410) Tab onto a tile in the attachment strip keeps the editor open.
      if (e.relatedTarget && strip?.contains(e.relatedTarget)) { upd(); return; }
      editor.close();
    });
    // (TPT9410) Leaving the strip for anywhere but the editor closes it as a blur would; Escape
    // there closes it as Escape in the editor does.
    strip?.addEventListener('focusout', (e) => {
      if (closed || _modalState !== st || !ta.isConnected) return;
      if (e.relatedTarget && (e.relatedTarget === ta || strip.contains(e.relatedTarget))) return;
      if (micHandle?.isActive || st._descPickerOpen || isImageLightboxOpen()
          || st.pane !== 'edit' || e.relatedTarget?.closest('.task-modal-tab')) return;
      editor.close();
    });
    strip?.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation(); restoreDisplayFocus = true; editor.close();
    });
    ta.addEventListener('keydown', (e) => {
      // stopPropagation: without it, Escape also reaches template.html's document-level
      // Escape listener (closeTaskEditModal()) on the same keypress — blurring the
      // textarea AND closing the modal at once. Pre-existing; matters more here because
      // blur also triggers a full diff re-highlight.
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation(); restoreDisplayFocus = true; ta.blur();
      }
    });
    return editor;
  };
  formState._openDescEditor = editDescription;
  descDisplay.addEventListener('click', editDescription);
  // (TPT9613) The keyboard way in is the Edit description button: the description takes no keys of
  // its own, so Enter on one of its links follows the link and Space scrolls a long description.
  // (TPT9346) The Embed control under the description (embed-menu.js) and files dropped on the
  // rendered description. The menu moves to <body> — the scroll body would clip it; pressing the
  // trigger or a row leaves an open editor focused, and the editor stays open while the file
  // dialog is up. No row for a read-only task. (TPT9469) A locked description takes no drop: it
  // stays readable and scrollable (styles.css .modal-desc-display.field-locked), so the lock is
  // asked here on every drag rather than left to pointer-events.
  const wireDescriptionEmbed = () => {
    const embedWrap = modal.querySelector('.modal-desc-embed .embed-menu-wrap');
    if (!embedWrap) return;
    modal.querySelector('.modal-edit-btn[data-edit-field="description"]')
      .addEventListener('click', () => { editDescription(null); });
    attachEmbedMenu(embedWrap, descTarget, {
      ...descUploads,
      portal: true,
      keepFocus: true,
      onPickerOpen: () => { formState._descPickerOpen = true; },
      onPickerClose: () => { formState._descPickerOpen = false; },
    });
    attachFileDrop(descDisplay, descTarget, {
      ...descUploads,
      accepts: () => _modalState === formState
        && !isInProgressName(formState.draft.status) && !_isModalReadOnly(formState.draft),
    });
  };
  wireDescriptionEmbed();
  formState._mountDescriptionEmbed = () => {
    if (modal.querySelector('.modal-desc-embed')) return;
    modal.querySelector('.modal-desc-expand')
      .insertAdjacentHTML('beforebegin', _descriptionEmbedHtml(isInProgressName(formState.draft.status)));
    wireDescriptionEmbed();
  };
  modal.querySelector('.modal-desc-expand').addEventListener('click', event => openDescriptionReader(event.currentTarget));

  // (TPT9340) Show description / Hide description under the description clamped on the Comments
  // and Notifications sub-tabs. A render always starts on General, so the first sync resets it.
  modal.querySelector('.modal-desc-toggle')?.addEventListener('click', () => {
    if (!_modalState) return;
    _modalState.descExpanded = !_modalState.descExpanded;
    _syncDescCollapse(modal);
  });
  _observeDescriptionSize(modal, descDisplay);
  _syncDescCollapse(modal);

  // C1095: diff-mode escape hatch — close this modal and open the real board-path one.
  const openLiveBtn = modal.querySelector('.btn-diff-open-live');
  if (openLiveBtn) {
    openLiveBtn.addEventListener('click', () => {
      const onOpenLiveTask = _modalState.callbacks.onOpenLiveTask;
      const liveTaskId = _modalState.taskId;
      closeTaskEditModal(true);
      if (onOpenLiveTask) onOpenLiveTask(liveTaskId);
    });
  }

  // Status
  statusSelect.addEventListener('change', () => {
    _modalState.draft.status = statusSelect.value;
    _syncModalStatusControls(modal, statusSelect);
    upd();
  });

  // Sprint
  if (sprintCombo) {
    _modalState._sprintCombo = initSprintCombobox(sprintCombo, { onSelect: (raw) => {
      _modalState.draft.priority = raw === 'null'
        ? 0
        : raw === '__new__'
          ? Math.max(...commands.sprintTierKeys(state.tierKeys), 0, sprintRecordMax(state.sprints)) + 1
          : Number(raw);
      upd();
    }});
  }

  // Agent assignee, with its model and effort (TPT9457)
  _wireModalAgentPicker(agentPickerEl);

  // Member assignee — host-agnostic combo-box factory (C1251). Destroy any
  // prior handle first: Reset re-renders the modal and re-runs this whole
  // function against the same _modalState, and the factory owns a resize
  // listener + a body-portaled dropdown that would otherwise leak.
  _modalState._memberCombo?.destroy();
  _modalState._memberCombo = commands._createMemberCombobox(modal, {
    getValue: () => _modalState.draft.assignee ?? null,
    setValue: (id) => { _modalState.draft.assignee = id; },
    isAlive: () => modal.isConnected && !!_modalState,
    // (C1407) Also locked for the lifetime of a read-only (teammate's) task — status can't
    // change out from under it since the status select itself is disabled in that case.
    isDisabled: () => commands.isAgentLocked(_modalState.draft.status) || _isModalReadOnly(_modalState.draft),
    scrollEl: modal.querySelector('.task-edit-overlay'),
    onResizeHandler: () => {}, // destroy() above owns teardown
    onUpdate: upd,
  });

  // C1207 — per-task Claude /design mode checkbox
  const designModeCb = modal.querySelector('.modal-claude-design-mode');
  if (designModeCb) designModeCb.addEventListener('change', () => { _modalState.draft.claudeDesignMode = designModeCb.checked; upd(); });

  // Cowboy scope select — only reachable while the draft starts in Bypass.
  _syncCowboyModeRow(modal, _modalState.draft);
  const cowboyModeSelect = modal.querySelector('.modal-cowboy-mode');
  if (cowboyModeSelect) cowboyModeSelect.addEventListener('change', () => { _modalState.draft.cowboyMode = cowboyModeSelect.value; upd(); });

  // (TPT95) Codex-only browser-tools checkboxes — project-level MCP_BROWSER_TOOLS, NOT
  // a task field: writes straight to state/config via commands.writeProjectBrowserTools(), never
  // into _modalState.draft. Must not call upd() either — upd()'s dirty check is a
  // draft/original diff (_isModalDirty()), and this setting has no draft/original pair
  // for Save to act on.
  modal.querySelectorAll('.modal-browser-tool').forEach(cb => {
    cb.addEventListener('change', () => {
      const ids = Array.from(modal.querySelectorAll('.modal-browser-tool:checked')).map(el => el.value);
      commands.writeProjectBrowserTools(ids);
    });
  });

  // Tags
  _attachModalTagInput(modal, upd);

  // Dependencies
  _attachModalDepsInput(modal, () => {
    upd();
    _syncModalStartDependencyState(modal);
  });

  // Comments
  _attachModalCommentHandlers(modal);
  _attachCommentEditHandlers(modal);

  // Notifications
  _attachModalNotifHandlers(modal);

  // (C1316) Shared persist path — used by the Save button and by Start, which must write
  // a dirty draft before launching (agent sessions read the task from the server, so an
  // unsaved edit would otherwise be invisible to the launched agent). Resolves true when
  // the stored task matches the draft (saved, or nothing to save), false when the write
  // failed and an error alert has already been shown to the user.
  const persistDraft = async () => {
    try {
    // (TPT9346) An attachment still uploading into the description would be saved as its `blob:`
    // placeholder (an image) or not at all (a file's link goes in once it lands): wait for the
    // description's uploads first, Save saying so meanwhile. One that never settles is left out.
    if (_descUploadsPending(_modalState)) {
      const st = _modalState;
      const saveLabel = saveBtn.textContent;
      st._waitingForUploads = true;
      saveBtn.disabled = true;
      saveBtn.textContent = t('modal.embedUploading');
      let settled = false;
      try { settled = await _descUploadsSettled(st, DESC_UPLOAD_WAIT_MS); } finally {
        st._waitingForUploads = false;
        saveBtn.textContent = saveLabel;
      }
      if (_modalState !== st) return false; // closed or replaced while waiting: nothing to save
      if (!settled) {
        _abandonDescUploads(st, st._descUploads);
        _dropPendingImageRefs(st, st._descUploads);
        showToast(t('modal.embedLeftOut'), 'error', { durationMs: SAVE_ERROR_TOAST_MS });
      }
      upd();
    }
    const st = _modalState;
    const { draft, original, taskId, callbacks } = st;
    const missing = st.cachedForEdit ? null : piTaskPickError(draft, t);
    if (missing) {
      showToast(missing, 'error');
      modal.querySelector('#modal-agent-trigger')?.focus();
      return false;
    }
    const patch = {};
    if (draft.title !== original.title) patch.title = draft.title;
    if (draft.description !== original.description) patch.description = draft.description;
    if (!st.cachedForEdit) {
      if (draft.status !== original.status) patch.status = draft.status;
      if (draft.priority !== original.priority) {
        if (taskHasNullSprint(draft)) patch.sprint_id = null;
        else patch.priority = draft.priority;
      }
      if ((draft.agentAssignee || null) !== (original.agentAssignee || null)) patch.agent_assignee = draft.agentAssignee || null;
      if ((draft.assignee || null) !== (original.assignee || null)) patch.assignee = draft.assignee || null;
      if (JSON.stringify(draft.tags || []) !== JSON.stringify(original.tags || [])) patch.tags = draft.tags || [];
      if (JSON.stringify(draft.dependencies || []) !== JSON.stringify(original.dependencies || [])) patch.dependencies = draft.dependencies || [];
      if ((draft.claudeModel || null) !== (original.claudeModel || null)) patch.claude_model = draft.claudeModel || null;
      if ((draft.codexModel  || null) !== (original.codexModel  || null)) patch.codex_model  = draft.codexModel  || null;
      if ((draft.piModel     || null) !== (original.piModel     || null)) patch.pi_model     = draft.piModel     || null;
      const permissionMode = normalizePermissionMode(draft.agentPermissionMode !== undefined ? draft.agentPermissionMode : draft.agent_permission_mode);
      const originalPermissionMode = normalizePermissionMode(original.agentPermissionMode !== undefined ? original.agentPermissionMode : original.agent_permission_mode);
      if (permissionMode !== originalPermissionMode) patch.agent_permission_mode = permissionMode;
      if ((draft.effort      || null) !== (original.effort      || null)) patch.effort       = draft.effort      || null;
      // C1207: `!!` on BOTH sides, not the `|| null` shape used for the model fields above.
      // `false || null` is `null`, and `null !== false` would fire a spurious PATCH on every
      // save of any task with design mode off.
      if (!!draft.claudeDesignMode !== !!original.claudeDesignMode) patch.claude_design_mode = !!draft.claudeDesignMode;
      // (TPT9161) Cowboy-coding mode, `!!` on both sides like design mode. The permission select's
      // handler clears the draft flag whenever the draft leaves Bypass, so a stored flag the hidden
      // select no longer shows is saved as Disabled. An untouched flag stored under a Bypass the
      // project default no longer gives is left alone: the cached default may lag the server's, and
      // the API clears the flag itself whenever this patch moves the override off Bypass.
      if (normalizeCowboyScope(draft.cowboyMode) !== normalizeCowboyScope(original.cowboyMode)) patch.cowboy_mode = normalizeCowboyScope(draft.cowboyMode);
    }
    if (!Object.keys(patch).length) return true;
    // In-memory proposal save: delegate to caller, skip all DB/board-DOM operations.
    if (callbacks.onSavePreview) {
      await callbacks.onSavePreview(draft);
      return true;
    }
    const submitted = structuredClone(draft);
    const sprintChanged = 'priority' in patch || 'sprint_id' in patch;
    // (TPT623) Tags the project registry doesn't have yet: the server registers them with a
    // description written by the default LLM instead of failing the save. That takes seconds,
    // so the Save button says so meanwhile.
    const newTagCount = patch.tags ? (await commands.unregisteredProjectTags(patch.tags)).length : 0;
    const saveLabel = saveBtn.textContent;
    if (newTagCount > 0) {
      patch.auto_register_tags = true;
      saveBtn.disabled = true;
      saveBtn.textContent = tc('common.registeringTags', newTagCount);
    }
    let updateResult;
    try {
      updateResult = await api.tasks.update(taskId, patch);
    } catch (err) {
      console.error('[modal] Task update failed:', err);
      _toastSaveFailure(err);
      return false;
    } finally {
      if (newTagCount > 0) { saveBtn.textContent = saveLabel; upd(); }
    }
    if (updateResult === null) {
      showToast(t('modal.errTaskNotFound', { id: taskId }), 'error');
      return false;
    }
    if (updateResult?._pendingSync) {
      // The queue owns the pending marker. Update the mounted card and board snapshots
      // without emitting a replay event, which would clear that marker.
      document.dispatchEvent(new CustomEvent('tiptask:task-cache-patch', { detail: { tasks: [submitted] } }));
    }
    if (newTagCount > 0) commands.invalidateProjectTags();
    // Before the staleness check below: the write landed whether or not this modal is still open.
    try { callbacks.onSaved?.(taskId); } catch (err) { console.warn('[modal] onSaved callback failed:', err); }
    // (TPT466) This task's chat pane tells its agent about the hand-made edit next turn.
    try { if (_modalState?.taskId === taskId) _modalState.panes?.chat?.taskEdited?.(taskId); } catch (err) { console.warn('[modal] chat edit notice failed:', err); }
    // (C1316) The modal may have been closed/replaced by the time the PATCH resolves
    // (e.g. Start already tore it down while awaiting persistDraft()) — the write itself
    // succeeded, so report success, but skip the board-DOM/baseline bookkeeping below
    // since _modalState no longer refers to this save.
    if (_modalState !== st) return true;
    // Advance the baseline for the fields this PATCH wrote, leaving other fields at
    // their live baseline. A draft edited again during the write keeps its newer text.
    const saved = {};
    for (const [field, key] of Object.entries(TASK_EDIT_PATCH_KEYS)) {
      if (key in patch || (field === 'priority' && sprintChanged)) {
        saved[field] = updateResult?.[field] !== undefined ? updateResult[field] : submitted[field];
      }
    }
    if (typeof updateResult?.canEdit === 'boolean') saved.canEdit = updateResult.canEdit;
    if (st.taskRefreshRequest) {
      st.taskRefreshRequest = null;
      if (!updateResult?._pendingSync) void refreshTaskEditSnapshot();
    }
    _rebaseTaskEditSnapshot(st, saved, submitted);
    // Sprint change: immediately move card to its new tier (or reload for edge cases).
    if (sprintChanged) {
      const r = commands.regroupCardToSprint(taskId, st.lastSaved.priority, taskHasNullSprint(st.lastSaved));
      // TPT3 — the server only ever emits parent_rescheduled when this PATCH actually
      // changed priority, so gating the cascade check inside this same branch is correct.
      const parentTouched = updateResult?.parentRescheduled
        && commands.applyParentSprintFollow(updateResult.parentRescheduled);
      if (commands.regroupNeedsReload(r) || parentTouched) _modalState.callbacks?.onLoadAndRender?.({ forceFresh: true });
    }
    if ('agent_assignee' in patch) {
      const card = document.querySelector(`.card[data-id="${CSS.escape(taskId)}"]`);
      if (card) {
        card.querySelector('.agent-badge')?.remove();
        const newAssignee = st.lastSaved.agentAssignee || '';
        card.dataset.agentAssignee = newAssignee;
        card.classList.toggle('has-agent-badge', !!newAssignee);
        if (newAssignee) {
          const html = commands.renderAgentBadge({ id: taskId, agentAssignee: newAssignee, status: card.dataset.status });
          if (html) card.querySelector('.card-top')?.insertAdjacentHTML('beforebegin', html);
        }
      }
    }
    if (typeof updateResult?.canEdit === 'boolean') submitted.canEdit = draft.canEdit = updateResult.canEdit;
    // Patch card in-place so title/description/tags/status update immediately.
    // Required in Electron mode where the board WS is not connected and
    // task:updated broadcasts never reach the renderer. Safe no-op when the
    // card was detached by the sprint-move above (priority changed case).
    commands.refreshCard(st.lastSaved);
    st.hasSavedOnce = true;
    return true;
    } catch (err) { console.error('[modal] Save failed:', err); _toastSaveFailure(err); return false; }
  };

  // Save. (TPT9224) `runSave` counts in-flight saves on this modal's state so the Cmd/Ctrl+S
  // shortcut (_onSaveShortcut) never starts a second save while one is still running.
  const runSave = async () => {
    const st = _modalState;
    if (st?._savesRunning) return false;
    if (st) st._savesRunning = (st._savesRunning || 0) + 1;
    try { return await persistDraft(); } finally { if (st) st._savesRunning -= 1; }
  };
  _modalState._runSave = runSave;
  saveBtn.addEventListener('click', () => { void runSave(); });

  // (TPT466) Workspace tabs. A switch only hides the form, so an unsaved draft rides along
  // untouched — the Edit tab carries a dot meanwhile. Arrow keys move between tabs.
  const tabList = modal.querySelector('.task-modal-tabs');
  if (tabList) {
    tabList.addEventListener('click', (e) => {
      const tab = e.target.closest('.task-modal-tab');
      if (tab) _switchPane(tab.dataset.pane);
    });
    tabList.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
      const i = _PANES.indexOf(_modalState?.pane);
      if (i < 0) return;
      e.preventDefault();
      let next = i + (e.key === 'ArrowRight' ? 1 : -1);
      if (e.key === 'Home') next = 0;
      if (e.key === 'End') next = _PANES.length - 1;
      const pane = _PANES[(next + _PANES.length) % _PANES.length];
      _switchPane(pane, { focus: false });
      modal.querySelector(`.task-modal-tab[data-pane="${pane}"]`)?.focus();
    });
  }
  modal.querySelector('.btn-modal-close')?.addEventListener('click', (e) => { void _requestCloseFromCloseButton(e); });
  // The terminal pane's empty state (no session yet) launches through the footer's own Start
  // button, so it shares the dependency gate and save-first path below.
  modal.querySelector('.task-edit-panel').addEventListener('click', (e) => {
    if (!e.target.closest('.task-modal-terminal-start')) return;
    modal.querySelector('.modal-context-btns [data-action="start"]')?.click();
  });

  // Reset
  resetBtn.addEventListener('click', () => {
    _modalState.draft = structuredClone(_modalState.lastSaved);
    _modalState.descCaret = null; // (TPT9346) a caret in the discarded text
    _renderTaskEditModal();
    _modalDialogFocus?.focusFirst();
  });

  // Context buttons
  modal.querySelector('.modal-context-btns').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const { draft, taskId, callbacks } = _modalState;
    const action = btn.dataset.action;

    if (action === 'start') {
      const startingModal = _modalState;
      // Dependencies can change without a full modal re-render. Re-check the shared
      // predicate before saving or launching so stale button state cannot bypass the gate.
      // (TPT111) The modal is interactive from first paint now, before the project task
      // list round-trip lands — a click that races it must wait for the real list rather
      // than gate on the state.taskStatusById fallback, which is assignee/sprint-window
      // scoped (see loadAndRender()) and can fail a dependency open by omission. No-op
      // once the list is already cached (the common case — the request was fired at
      // modal open, well before a user can click Start).
      if (!Array.isArray(commands.getProjectTaskList())) await commands._ensureProjectTaskList();
      if (_modalState !== startingModal) return;
      // (TPT552) An existing session is reopened below, never relaunched — no dependency gate.
      if (!hasTaskSession(taskId) && commands.hasUnmetDeps(draft, commands.getProjectTaskList())) {
        _syncModalStartDependencyState(modal, draft);
        return;
      }
      // (C1316) Persist a dirty draft and wait for success before launching — the agent
      // reads the task from the server, so an unsaved edit must land before Start fires.
      // A clean draft launches immediately, no extra round-trip. (TPT9346) So does an
      // attachment still uploading into the description: persistDraft() waits for it.
      if (_isModalDirty() || _descUploadsPending(_modalState)) {
        btn.disabled = true; // re-entrancy guard: no double-launch while the save is in flight
        let saved = false;
        try { saved = await persistDraft(); } finally { _syncModalStartDependencyState(modal, draft); }
        if (!saved) return; // error already alerted; modal stays open, nothing launched
      }
      if (_modalState !== startingModal) return;
      // Existing and fresh runs both use the workspace's Terminal pane. The picker and
      // closed-task confirmation have their own focus layers above this workspace.
      if (_modalState?.tabs && _modalState.taskId === taskId
        && (state.activeSessions.has(taskId) || state.exitedSessions.has(taskId))) {
        _switchPane('terminal');
        return;
      }
      if (!startingModal.tabs) closeTaskEditModal(true);
      if (callbacks.onStart) await callbacks.onStart(draft);
    } else if (action === 'stop') {
      // (TPT395) Same save-first path as Start (C1316): persist a dirty draft before
      // stopping so edits made while the session ran are not discarded by the close.
      if (_isModalDirty() || _descUploadsPending(_modalState)) {
        btn.disabled = true; // re-entrancy guard while the save is in flight
        let saved = false;
        try { saved = await persistDraft(); } finally { btn.disabled = false; }
        if (!saved) return; // persistDraft() already toasted; modal stays open, session untouched
      }
      clearAttention(taskId, 'session-ended');
      commands.terminateSessionFromCard(taskId, { dismissAlerts: true });
      closeTaskEditModal(true);
    } else if (action === 'reiterate') {
      closeTaskEditModal(true);
      if (callbacks.onLoadAndRender) commands.showReiterateModal(taskId, draft.title, callbacks.onLoadAndRender);
    } else if (action === 'delete') {
      commands.showDeleteConfirmModal(taskId, draft.title, () => {
        closeTaskEditModal(true);
        if (callbacks.onLoadAndRender) callbacks.onLoadAndRender();
      });
    }
  });
}

// ── (TPT9346) Description attachments ──
// The Embed control under the description (embed-menu.js — the composer's control, not a copy),
// file drop on the description and image paste in its editor. Images upload through task-board.js
// uploadImageFile() / attachImagePaste(), other files through file-attach.js
// uploadAttachmentFile(); each reference goes into the draft description at the caret
// (_descInsertTarget()). A form render (open, Reset) counts its uploads in
// `_modalState._descUploads`: Save, the Save shortcut, Start and Stop wait for them
// (persistDraft()), so a `blob:` placeholder is never saved, and a failed image's placeholder goes
// once nothing is pending.

// How long a save waits for the description's uploads. One that never settles (its socket went
// away mid-upload) is then left out instead of holding the save forever.
const DESC_UPLOAD_WAIT_MS = 120000;

// The key an upload from this modal is linked to (GET /images|files/task/:key, which the agent's
// attachment localizers read too): the task's own key. A proposal has no server task yet when it
// is a `new` card (`new-…` id) and uploads with none; a `modified` card names the live task.
function _uploadTaskKey(st) {
  const id = st?.taskId || null;
  if (!id || !st.callbacks?.preloadedTask) return id;
  return isTaskKeyLike(id) ? id : null;
}

function _descUploadsPending(st) {
  return !!st?._descUploads?.pending;
}

// Options for embed-menu.js and attachImagePaste(): the task key, and every upload counted in
// `session` until it settles — an image from detection to the board socket's answer, a file until
// its upload promise settles. A failed image toasts like the board's own path does.
function _descUploadOptions(st, session) {
  return _countedUploadOptions(st, session, {
    onChange: () => _syncDescUploadStatus(st, session),
    onIdle: () => _dropPendingImageRefs(st, session),
  });
}

// (TPT9410) The counting behind _descUploadOptions(), shared with the comment composer:
// `onChange` after every start and settle, `onIdle` once nothing is pending any more (before
// `session.waiters` resolve).
function _countedUploadOptions(st, session, { onChange, onIdle }) {
  const taskKey = _uploadTaskKey(st);
  const begin = () => {
    const gen = session.gen || 0;
    session.pending += 1;
    onChange();
    let done = false;
    return () => {
      if (done || (session.gen || 0) !== gen) return; // abandoned by a save that gave up waiting
      done = true;
      session.pending -= 1;
      if (!session.pending) {
        onIdle();
        session.waiters.splice(0).forEach(resolve => resolve(true));
      }
      onChange();
    };
  };
  const settleImage = (file) => {
    const queue = session.images.get(file);
    const settle = queue && queue.shift();
    if (queue && !queue.length) session.images.delete(file);
    if (settle) settle();
  };
  return {
    imageOpts: {
      taskKey,
      onFileDetected: (file) => {
        const queue = session.images.get(file) || [];
        queue.push(begin());
        session.images.set(file, queue);
      },
      onUploaded: file => settleImage(file),
      onUploadError: (file, err) => {
        if (_modalState === st) showToast(t('common.errImageUpload', { msg: err?.message || '' }), 'error');
        settleImage(file);
      },
    },
    fileOpts: { taskKey },
    // uploadAttachmentFile() shows its own progress and error toasts and never rejects.
    onFileUpload: (upload) => {
      const settle = begin();
      Promise.resolve(upload).then(settle, settle);
    },
  };
}

// Resolves true once nothing uploads into the description any more, false after `timeoutMs`.
function _descUploadsSettled(st, timeoutMs) {
  const session = st?._descUploads;
  if (!session || !session.pending) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (settled) => { clearTimeout(timer); resolve(settled); };
    const timer = setTimeout(() => {
      const i = session.waiters.indexOf(finish);
      if (i >= 0) session.waiters.splice(i, 1);
      resolve(false);
    }, timeoutMs);
    session.waiters.push(finish);
  });
}

// A save gave up waiting: what still uploads is left out, and a late answer changes nothing.
function _abandonDescUploads(st, session) {
  if (!session) return;
  session.gen = (session.gen || 0) + 1;
  session.pending = 0;
  session.images.clear();
  session.waiters.splice(0).forEach(resolve => resolve(false));
  _syncDescUploadStatus(st, session);
}

// The "Uploading attachment…" note beside the Embed trigger.
function _syncDescUploadStatus(st, session) {
  if (_modalState !== st || st._descUploads !== session) return;
  const status = document.querySelector('#task-edit-modal .modal-desc-embed-status');
  if (!status) return;
  status.hidden = !session.pending;
  status.textContent = session.pending ? t('modal.embedUploading') : '';
}

// With nothing uploading, a `![…](blob:…)` placeholder still in the description belongs to an
// image that failed (or was left out): it goes, and the caret stays on its text.
function _dropPendingImageRefs(st, session) {
  if (_modalState !== st || st._descUploads !== session) return;
  const editor = st._descEditor?.ta;
  if (editor?.isConnected) {
    const { text, offsets } = stripPendingImageRefsAt(editor.value, [editor.selectionStart, editor.selectionEnd]);
    if (text === editor.value) return;
    editor.value = text;
    editor.setSelectionRange(offsets[0], offsets[1]);
    editor.dispatchEvent(new Event('input', { bubbles: true })); // the editor syncs the draft
    return;
  }
  const { text, offsets } = stripPendingImageRefsAt(st.draft.description || '', st.descCaret || []);
  _setClosedDescription(st, text, st.descCaret ? offsets : null);
}

// A change to the draft description while its editor is closed: the remembered caret follows it
// (`caret` when the caller knows it exactly), and the rendered description (or diff) and
// Save / Reset repaint.
function _setClosedDescription(st, next, caret = null) {
  const prev = st.draft.description || '';
  if (next === prev) return;
  st.draft.description = next;
  _paintClosedDescription(st, prev, caret);
  const modal = document.getElementById('task-edit-modal');
  const saveBtn = modal?.querySelector('.btn-modal-save');
  const resetBtn = modal?.querySelector('.btn-modal-reset');
  if (saveBtn && resetBtn) _modalUpdateButtonStates(saveBtn, resetBtn);
}

function _paintClosedDescription(st, previous, caret = null) {
  const next = st.draft.description || '';
  if (caret) st.descCaret = caret;
  else if (Array.isArray(st.descCaret)) st.descCaret = st.descCaret.map(caretMapper(previous || '', next));
  const modal = document.getElementById('task-edit-modal');
  const display = modal?.querySelector('.modal-desc-display:not([data-diff-side="old"])');
  if (!display || display.style.display === 'none') return;
  if (st.compareTask) _applyModalDiffHighlights(modal);
  else display.innerHTML = _renderDescriptionHtml(next);
  _syncDescCollapse(modal);
}

// The textarea an attachment reference goes into, resolved when it is inserted (embed-menu.js):
// the open description editor, at its caret, as a composer does. With the editor closed: the
// editor opened unfocused where its last edit left the caret (the end of the text when there was
// none; after a selection, never over it), each reference put on a line of its own there — every
// one of a pick of several, too (TPT9361) — and the editor closed again right after the inserts:
// the references show in the rendered description, the focus stays where it is, and the next one
// goes on the line below. Null once the form is gone, rebuilt (Reset) or locked.
function _descInsertTarget(st, session) {
  if (_modalState !== st || st._descUploads !== session) return null;
  let editor = st._descEditor?.ta.isConnected ? st._descEditor : null;
  if (editor && !editor.forInsert) return editor.ta;
  if (!editor) {
    const length = (st.draft.description || '').length;
    const at = Array.isArray(st.descCaret) ? Math.min(st.descCaret[1], length) : length;
    editor = st._openDescEditor?.(null, { focus: false, caret: [at, at] });
    if (!editor) return null;
    editor.forInsert = true;
    // The inserts run right after each resolve (an image's placeholder at once, every image of a
    // pick in the same task; a file's link when its upload lands).
    queueMicrotask(() => {
      if (st._descEditor === editor && document.activeElement !== editor.ta) editor.close();
    });
  }
  const { ta } = editor;
  const at = ta.selectionStart;
  if (at > 0 && ta.value[at - 1] !== '\n') insertAtCursor(ta, '\n');
  const pos = ta.selectionStart;
  if (pos < ta.value.length && ta.value[pos] !== '\n') {
    insertAtCursor(ta, '\n');
    ta.setSelectionRange(pos, pos); // the reference goes before that line break
  }
  return ta;
}

// The description's Embed row shows while the description can be edited: never while it is locked
// (in progress, read-only), and on the Comments / Notifications sub-tabs only with the editor open
// — the compact description has its Show description toggle there.
function _syncDescEmbed(modal) {
  const row = modal?.querySelector('.modal-desc-embed');
  if (!row || !_modalState) return;
  const { draft } = _modalState;
  const locked = isInProgressName(draft.status) || _isModalReadOnly(draft);
  const tab = modal.querySelector('.modal-tab-btn.active')?.dataset.tab || 'general';
  const editing = !!_modalState._descEditor?.ta.isConnected;
  // (TPT9613) The row is the description's controls while it is editable. Edit description is the
  // keyboard way into the editor on every sub-tab and steps aside while the editor is open; File
  // shows on General, and on Comments / Notifications only while the editor is open.
  row.hidden = locked;
  const editBtn = row.querySelector('.modal-edit-btn');
  if (editBtn) editBtn.hidden = locked || editing;
  const fileWrap = row.querySelector('.embed-menu-wrap');
  if (fileWrap) fileWrap.hidden = tab !== 'general' && !editing;
}

// (TPT9613) Where Escape leaves an editor: its field's Edit button. A button that cannot take the
// focus (the field locked meanwhile) hands it to the task key, so it never falls to <body>.
function _focusEditFieldButton(modal, field) {
  const btn = modal?.querySelector(`.modal-edit-btn[data-edit-field="${field}"]`);
  btn?.focus();
  if (!btn || document.activeElement !== btn) modal?.querySelector('.modal-task-id')?.focus();
}

// (TPT9410) The comment composer takes attachments the way the description does: the File
// control under it (embed-menu.js, its menu on <body> like the description's), files dropped on it
// and images pasted into it, uploaded through the shared paths and linked to the task, with the
// strip of what the comment references under it. Submit waits while an upload runs — a comment
// never posts an image's `blob:` placeholder — and a failed image's placeholder goes once nothing
// is pending, the caret staying on its text.
function _attachCommentUploads(modal, textarea, onChange) {
  const st = _modalState;
  const session = { pending: 0, waiters: [], images: new Map() };
  const target = () => (_modalState === st && textarea.isConnected ? textarea : null);
  const uploads = _countedUploadOptions(st, session, {
    onChange: () => {
      const status = modal.querySelector('.comment-compose-status');
      if (status) {
        status.hidden = !session.pending;
        status.textContent = session.pending ? t('modal.embedUploading') : '';
      }
      onChange();
    },
    onIdle: () => {
      if (!target()) return;
      const { text, offsets } = stripPendingImageRefsAt(textarea.value, [textarea.selectionStart, textarea.selectionEnd]);
      if (text === textarea.value) return;
      textarea.value = text;
      textarea.setSelectionRange(offsets[0], offsets[1]);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    },
  });
  commands.attachImagePaste(textarea, null, uploads.imageOpts);
  const embedWrap = modal.querySelector('.comment-compose .embed-menu-wrap');
  if (embedWrap) attachEmbedMenu(embedWrap, target, { ...uploads, portal: true, keepFocus: true });
  attachFileDrop(textarea, target, uploads);
  renderAttachmentStrip(textarea);
  return session;
}

// (TPT17) Subscribed checkbox — toggling calls PUT .../subscription, reverts + toasts on
// failure. Independent of the comment-submit compose box below; wired separately so a
function _attachModalNotifHandlers(modal) {
  const checkbox = modal.querySelector('.modal-notif-subscribed-checkbox');
  if (!checkbox) return;
  checkbox.addEventListener('change', async () => {
    if (!_modalState) return;
    const next = checkbox.checked;
    const taskId = _modalState.taskId;
    checkbox.disabled = true;
    try {
      await api.tasks.events.setSubscription(taskId, next);
      if (_modalState && _modalState.taskId === taskId) {
        _modalState.subscribed = next;
      }
    } catch (err) {
      checkbox.checked = !next;
      _toastWriteFailure(err, 'modal.errNotifToggle');
    } finally {
      checkbox.disabled = false;
    }
  });
}

function _attachModalCommentHandlers(modal) {
  const textarea = modal.querySelector('.comment-input');
  const submitBtn = modal.querySelector('.comment-submit');
  if (!textarea || !submitBtn) return;

  // (TPT9410) Submit is off while a comment posts or an attachment still uploads.
  let posting = false;
  let uploads = null;
  const syncSubmit = () => { submitBtn.disabled = posting || (uploads?.pending || 0) > 0; };
  uploads = _attachCommentUploads(modal, textarea, syncSubmit);
  attachAudioRecorder(textarea); // (C1212) mic → dictate into comment box via createLiveInserter
  _attachMentionTypeahead(textarea);

  submitBtn.addEventListener('click', async () => {
    if (!_modalState || uploads.pending > 0) return;
    const content = textarea.value.trim();
    if (!content) return;
    posting = true;
    syncSubmit();
    try {
      const comment = await api.tasks.comments.create(_modalState.taskId, content);
      _modalState.comments = _sortModalComments([comment, ...(_modalState.comments || [])]);
      _setSeenCommentId(_modalState.taskId, _commentId(comment));
      _modalState.commentsLoading = false;
      _modalState.commentsError = '';
      textarea.value = '';
      renderAttachmentStrip(textarea); // (TPT9410) the posted comment's tiles go with its text
      _removeMentionDropdown();
      _renderModalComments(modal);
    } catch (err) {
      _toastWriteFailure(err, 'modal.errCommentPost');
    } finally {
      posting = false;
      syncSubmit();
    }
  });
}

// (TPT34) Own-comment inline edit — separate from _attachModalCommentHandlers above (that
// one early-returns when the composer textarea/submit button are missing, e.g. read-only
// mode; the edit affordance must not inherit that coupling). DELEGATED on .comments-list:
// _renderModalComments() rebuilds that element's innerHTML wholesale from several call
// sites (incl. a background member-list refresh), so per-row listeners would be lost on
// the very next render — the .comments-list element itself only changes on a full modal
// render, and this function re-runs then (see the call site below), same reasoning as the
// C981 .task-edit-panel image-lightbox delegation elsewhere in this file.
function _attachCommentEditHandlers(modal) {
  const list = modal.querySelector('.comments-list');
  if (!list) return;
  _observeCommentListWidth(list); // (TPT9336/TPT9340)

  // (TPT9340) An image that loads after the clamp was measured can make a short comment long.
  // `load` does not bubble, so listen in the capture phase.
  list.addEventListener('load', (e) => {
    if (e.target instanceof HTMLImageElement && e.target.closest('.comment-body')) _syncCommentClamps(list);
  }, true);

  list.addEventListener('input', (e) => {
    if (!_modalState || !e.target.classList?.contains('comment-edit-input')) return;
    _modalState.editingDraft = e.target.value;
  });

  // Double-click a own-comment body as a second way into edit mode, alongside the Edit
  // button — both routes land on the same [data-act="edit"] handling below. (TPT9336) Not on a
  // reply's citation: that is the quoted person's text, and a quick double-click on its toggle
  // must only toggle.
  list.addEventListener('dblclick', (e) => {
    if (e.target.closest('.comment-citation')) return;
    const body = e.target.closest('.comment-body[data-act="edit"]');
    if (body) _startCommentEdit(modal, list, body.closest('.comment-item'));
  });

  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || btn.tagName !== 'BUTTON' || !list.contains(btn) || !_modalState) return;
    const item = btn.closest('.comment-item');

    if (btn.dataset.act === 'reply') return replyToComment(modal, item);
    if (btn.dataset.act === 'toggle-citation') return _toggleCitation(item, btn);
    if (btn.dataset.act === 'toggle-clamp') return _toggleCommentClamp(item, btn);
    if (btn.dataset.act === 'edit') return _startCommentEdit(modal, list, item);

    if (btn.dataset.act === 'cancel') {
      _modalState.editingCommentId = null;
      _modalState.editingDraft = '';
      _removeMentionDropdown();
      return _renderModalComments(modal);
    }

    if (btn.dataset.act === 'save') {
      const id = Number(item?.dataset.commentId);
      if (!id) return;
      const content = String(_modalState.editingDraft || '').trim();
      if (!content) return;
      btn.disabled = true;
      try {
        const updated = await api.tasks.comments.update(_modalState.taskId, id, content);
        if (!_modalState) return; // modal torn down mid-flight
        _modalState.comments = _sortModalComments(
          (_modalState.comments || []).map(c => (_commentId(c) === id ? updated : c))
        );
        _modalState.editingCommentId = null;
        _modalState.editingDraft = '';
        _removeMentionDropdown();
        _renderModalComments(modal);
      } catch (err) {
        _toastWriteFailure(err, 'modal.errSave');
        btn.disabled = false; // leave edit mode open so the user can retry
      }
    }
  });
}

function _startCommentEdit(modal, list, item) {
  const id = Number(item?.dataset.commentId);
  if (!id || !_modalState) return;
  const comment = (_modalState.comments || []).find(c => _commentId(c) === id);
  if (!comment || !_canEditComment(comment)) return;
  _modalState.editingCommentId = id;
  _modalState.editingDraft = comment.content || '';
  _removeMentionDropdown();
  _renderModalComments(modal);
}

// (TPT9336) Reply button: start a reply to one comment in the composer (.comment-input) — the
// TPT9334 citation (marker, "> **Author:**" quote) and "@Author ", from buildReplyCitation() —
// then focus it with the caret at the end. Posting stays the composer's ordinary Submit.
function replyToComment(modal, item) {
  const id = Number(item?.dataset.commentId);
  if (!id || !_modalState) return;
  const comment = (_modalState.comments || []).find(c => _commentId(c) === id);
  const textarea = modal.querySelector('.comment-input');
  if (!comment || !textarea) return;
  const citation = buildReplyCitation({
    commentId: id,
    author: _commentAuthorHandle(comment),
    text: _cleanCommentMarkdown(comment.content),
  });
  textarea.value = _replyComposerText(textarea.value, citation);
  renderAttachmentStrip(textarea); // (TPT9410) a quoted comment's images and files show in the strip
  _removeMentionDropdown();
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  textarea.scrollTop = textarea.scrollHeight;
}

// (TPT9336) Composer text after Reply: the new citation, then what the user had typed. A
// citation an earlier Reply left there is replaced rather than stacked, together with the
// "@Author " it opened with, so moving the reply to another comment keeps only the typed text.
function _replyComposerText(current, citation) {
  const draft = String(current || '');
  const earlier = parseReplyCitation(draft);
  let typed = earlier ? earlier.body : draft;
  if (earlier?.author) {
    const mention = `@${earlier.author}`;
    if (typed.startsWith(mention) && (typed.length === mention.length || /\s/.test(typed[mention.length]))) {
      typed = typed.slice(mention.length);
    }
  }
  return citation + typed.replace(/^\s+/, '');
}

// (TPT9336) Show/Hide quote on a reply's citation. Updates the row in place (no list rebuild, so
// keyboard focus stays on the toggle) and records the choice for the next rebuild.
function _toggleCitation(item, btn) {
  const id = Number(item?.dataset.commentId);
  const citation = btn.closest('.comment-citation');
  if (!id || !citation || !_modalState) return;
  const expandedIds = _modalState.expandedCitations || (_modalState.expandedCitations = new Set());
  const expanded = !expandedIds.has(id);
  if (expanded) expandedIds.add(id);
  else expandedIds.delete(id);
  citation.classList.toggle('is-expanded', expanded);
  btn.setAttribute('aria-expanded', String(expanded));
  const label = btn.querySelector('.comment-citation-toggle-label');
  if (label) label.textContent = t(expanded ? 'comments.hideQuote' : 'comments.showQuote');
}

let _commentListObserver = null;
let _commentListWidth = 0;
let _commentClampFrame = 0;

function _disconnectCommentListObserver() {
  _commentListObserver?.disconnect();
  _commentListObserver = null;
  if (_commentClampFrame) cancelAnimationFrame(_commentClampFrame);
  _commentClampFrame = 0;
}

// (TPT9336) Marks each collapsed citation whose quote already shows whole on its one line
// (.is-whole), which hides its toggle: Show quote would reveal nothing. Needs layout, so a
// hidden Comments tab (nothing measured) keeps every toggle; _observeCitationWidth() runs this
// again once the tab shows or the list's width changes. A collapsed quote hides its images, so
// a quote with one always keeps its toggle, and a focused toggle is left alone so keyboard focus
// never lands on a hidden control. Reads all sizes before writing any class: one layout pass.
function _syncCitationToggles(list) {
  if (!list) return;
  const citations = [...list.querySelectorAll('.comment-citation:not(.is-expanded)')]
    .filter(citation => !citation.contains(document.activeElement));
  const whole = citations.map((citation) => {
    const quote = citation.querySelector('.comment-citation-text');
    if (!quote || !quote.clientHeight || quote.querySelector('img')) return false;
    return quote.scrollHeight <= quote.clientHeight + 1;
  });
  citations.forEach((citation, i) => citation.classList.toggle('is-whole', whole[i]));
}

// (TPT9336/TPT9340) One observer per rendered .comments-list (the element only changes on a full
// modal render, which calls this again); disconnected on close. Any size change re-checks the
// citation toggles, which only change visibility. A width change (the tab showing, a window, rail
// or chat-panel resize) also re-measures the comment clamps, in the next frame: clamping changes
// the list's own height, which inside this callback would raise the browser's ResizeObserver loop
// error. The tab switch measures synchronously, so a first showing never paints unclamped.
function _observeCommentListWidth(list) {
  _disconnectCommentListObserver();
  if (typeof ResizeObserver === 'undefined') return;
  _commentListWidth = list.clientWidth;
  _commentListObserver = new ResizeObserver(() => {
    _syncCitationToggles(list);
    if (list.clientWidth === _commentListWidth) return;
    _commentListWidth = list.clientWidth;
    if (_commentClampFrame) return;
    _commentClampFrame = requestAnimationFrame(() => {
      _commentClampFrame = 0;
      _syncCommentClamps(list);
    });
  });
  _commentListObserver.observe(list);
}

// (TPT9340) Comment bodies taller than about _COMMENT_CLAMP_LINES lines are clamped to that many
// lines (.comment-body--clamped, faded at the bottom) with a Show more / Show less toggle under
// them. _COMMENT_CLAMP_LINES matches the class's max-height in styles.css; a body counts as long
// only past _COMMENT_CLAMP_SLACK_LINES more, so Show more never reveals just a line or two.
const _COMMENT_CLAMP_LINES = 12;
const _COMMENT_CLAMP_SLACK_LINES = 2;

function _lineHeightPx(el) {
  const style = getComputedStyle(el);
  return parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 || 20;
}

// (TPT9481) The height of a body's text: its scroll height less the card's vertical padding,
// which lies outside the clamp's twelve lines (.comment-body--clamped is content-box).
function _textHeightPx(el) {
  const style = getComputedStyle(el);
  return el.scrollHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0);
}

// (TPT9340) Measures every comment body against the clamp and applies it: a long body is clamped
// unless its id is in _modalState.expandedComments, and its toggle shows; a short one shows whole
// with no toggle. Needs layout, so a hidden Comments tab (the list has no width) keeps the state
// it has: switchTab() runs this again once the tab shows. A focused toggle is left as it is, so
// keyboard focus never lands on a control that just hid. Reads every height before writing a
// class: one layout pass.
function _syncCommentClamps(list) {
  if (!list || !_modalState || !list.clientWidth) return;
  const rows = [];
  for (const item of list.querySelectorAll('.comment-item')) {
    const body = item.querySelector('.comment-body');
    const toggle = item.querySelector('.comment-clamp-toggle');
    if (body && toggle && toggle !== document.activeElement) rows.push({ item, body, toggle });
  }
  if (!rows.length) return;
  const limit = _lineHeightPx(rows[0].body) * (_COMMENT_CLAMP_LINES + _COMMENT_CLAMP_SLACK_LINES);
  const long = rows.map(({ body }) => _textHeightPx(body) > limit);
  const expandedIds = _modalState.expandedComments;
  rows.forEach(({ item, body, toggle }, i) => {
    _applyCommentClamp(body, toggle, !!expandedIds?.has(Number(item.dataset.commentId)), long[i]);
  });
}

function _applyCommentClamp(body, toggle, expanded, long) {
  body.classList.toggle('comment-body--clamped', long && !expanded);
  toggle.hidden = !long;
  toggle.setAttribute('aria-expanded', String(expanded));
  const label = toggle.querySelector('.comment-clamp-toggle-label');
  if (label) label.textContent = t(expanded ? 'comments.showLess' : 'comments.showMore');
}

// (TPT9340) Show more / Show less on a long comment. Updates the row in place (no list rebuild,
// so keyboard focus stays on the toggle) and records the choice for the next rebuild. Show less
// shortens the list above the toggle, so the toggle is scrolled back into view.
function _toggleCommentClamp(item, btn) {
  const id = Number(item?.dataset.commentId);
  const body = item?.querySelector('.comment-body');
  if (!id || !body || !_modalState) return;
  const expandedIds = _modalState.expandedComments || (_modalState.expandedComments = new Set());
  const expanded = !expandedIds.has(id);
  if (expanded) expandedIds.add(id);
  else expandedIds.delete(id);
  _applyCommentClamp(body, btn, expanded, true);
  if (!expanded) btn.scrollIntoView?.({ block: 'nearest' });
}

// (TPT9340) The description on the Comments and Notifications sub-tabs gives the room to the list:
// .modal-desc-display--collapsed stops it growing and clamps it to three lines, .is-clipped marks
// text cut by that clamp (styles.css fades it out), and the Show description / Hide description
// toggle under it shows whenever there is more to show or the reader opened it. General always
// shows the description whole, and resets the reader's choice, so the next visit to Comments
// starts compact again. The toggle hides while the description editor is open (the display is
// display:none then). Not for diff mode, which has no Comments tab and no toggle.
function _syncDescCollapse(modal) {
  if (!modal || !_modalState) return;
  _syncDescEmbed(modal); // (TPT9346) same moments: tab switch, editor open and close, render
  const display = modal.querySelector('.modal-scroll-body > .modal-desc-display');
  const toggle = modal.querySelector('.modal-desc-toggle');
  if (!display || !toggle) return;
  const tab = modal.querySelector('.modal-tab-btn.active')?.dataset.tab || 'general';
  const listTab = tab === 'comments' || tab === 'notifications';
  if (!listTab) _modalState.descExpanded = false;
  const collapsed = listTab && !_modalState.descExpanded;
  const editing = display.style.display === 'none';
  display.classList.toggle('modal-desc-display--collapsed', collapsed);
  if (collapsed) display.scrollTop = 0; // the clamp shows the start, whatever was scrolled before
  const clipped = collapsed && !editing && display.clientWidth > 0
    && display.scrollHeight > display.clientHeight + 1;
  display.classList.toggle('is-clipped', clipped);
  const wanted = listTab && !editing && (clipped || _modalState.descExpanded);
  if (wanted || toggle !== document.activeElement) toggle.hidden = !wanted;
  toggle.setAttribute('aria-expanded', String(!collapsed));
  const label = toggle.querySelector('.modal-desc-toggle-label');
  if (label) label.textContent = t(collapsed ? 'modal.showDescription' : 'modal.hideDescription');
}

let _descResizeObserver = null;
let _diffFitFrame = 0;

function _disconnectDescObserver() {
  _descResizeObserver?.disconnect();
  _descResizeObserver = null;
  if (_diffFitFrame) cancelAnimationFrame(_diffFitFrame);
  _diffFitFrame = 0;
}

// (TPT9340) Re-checks the description clamp when the description's box changes: a resize rewraps
// its lines, a late image grows it. _syncDescCollapse() never changes the observed box itself here
// (the collapsed class only changes on a tab switch or the toggle), so no ResizeObserver loop.
// (TPT9615) In the compare view it watches the two descriptions for _fitDiffDescriptions() instead.
function _observeDescriptionSize(modal, display) {
  _disconnectDescObserver();
  if (display?.dataset.diffSide) { _observeDiffDescriptions(modal); return; }
  if (!display || typeof ResizeObserver === 'undefined') return;
  _descResizeObserver = new ResizeObserver(() => _syncDescCollapse(modal));
  _descResizeObserver.observe(display);
}

// (TPT9615) Side by side, a compare description gives way down to three lines, or to its own height
// when that is shorter (styles.css, the side-by-side @media block). A grid row takes no floor from
// an intrinsic min-height, so the own height is measured here and handed to the styles as
// --diff-desc-fit: the height the description takes for its content alone, out of its row's
// stretch and under no floor, rounded up to Chrome's 1/64px layout unit so the floor never cuts its
// last line. Stacked, the styles' calc-size() floor needs no measure.
function _fitDiffDescriptions(modal) {
  const body = modal?.querySelector('.modal-scroll-body');
  if (!body || getComputedStyle(body).display !== 'grid') return;
  for (const display of body.querySelectorAll('.diff-col > .modal-desc-display[data-diff-side]')) {
    if (display.style.display === 'none') continue; // its editor stands in its place
    const { alignSelf, minHeight } = display.style;
    display.style.alignSelf = 'start';
    display.style.minHeight = '0px';
    const height = display.getBoundingClientRect().height;
    display.style.alignSelf = alignSelf;
    display.style.minHeight = minHeight;
    if (height > 0) display.style.setProperty('--diff-desc-fit', `${Math.ceil(height * 64) / 64}px`);
  }
}

// (TPT9615) Measures the compare descriptions again when their content can have changed height
// without a render: an image in them loads, or their width changes (the window, a scroll bar). The
// width check and the next-frame write keep the observer from feeding itself, since a new floor
// only changes a description's height. A render measures them itself (_applyModalDiffHighlights(),
// _switchOldSideToRawMode()).
function _observeDiffDescriptions(modal) {
  const displays = [...modal.querySelectorAll('.diff-col > .modal-desc-display[data-diff-side]')];
  for (const display of displays) {
    display.addEventListener('load', () => _fitDiffDescriptions(modal), true);
  }
  if (typeof ResizeObserver === 'undefined') return;
  const widths = new WeakMap();
  _descResizeObserver = new ResizeObserver((entries) => {
    let changed = false;
    for (const { target, contentRect } of entries) {
      if (widths.get(target) === contentRect.width) continue;
      widths.set(target, contentRect.width);
      changed = true;
    }
    if (!changed) return;
    if (_diffFitFrame) cancelAnimationFrame(_diffFitFrame);
    _diffFitFrame = requestAnimationFrame(() => {
      _diffFitFrame = 0;
      _fitDiffDescriptions(modal);
    });
  });
  for (const display of displays) _descResizeObserver.observe(display);
}

function _modalTagsHtml(tags, readOnly) {
  return (tags || []).map(tag =>
    `<span class="tag-chip modal-tag-chip" data-tag="${escapeAttr(tag)}"${state.tagDescriptions.get(tag) ? ` title="${escapeAttr(state.tagDescriptions.get(tag))}"` : ''}>${escapeAttr(tag)}<button class="chip-remove" type="button" data-tag="${escapeAttr(tag)}"${readOnly ? ' disabled hidden' : ''}>&times;</button></span>`
  ).join('');
}

function _attachModalTagInput(modal, onUpdate) {
  const tagsDiv = modal.querySelector('.modal-tags');
  const input   = modal.querySelector('.modal-tag-input');
  if (!tagsDiv || !input) return;
  let dropdown = null;
  let options = [];
  let activeIndex = -1;
  let blurTimer = null;

  function positionDropdown() {
    if (!dropdown) return;
    const inputR = input.getBoundingClientRect();
    const rowR = tagsDiv.getBoundingClientRect();
    dropdown.style.top   = `${inputR.bottom + 2}px`;
    dropdown.style.left  = `${rowR.left}px`;
    dropdown.style.width = `${rowR.width}px`;
  }

  const onScrollOrResize = () => positionDropdown();
  const overlay = modal.querySelector('.task-edit-overlay');
  if (overlay) overlay.addEventListener('scroll', onScrollOrResize, true);
  window.addEventListener('resize', onScrollOrResize);
  if (_modalState) _modalState._tagDropdownHandlers = { resize: onScrollOrResize };

  function refreshChips() {
    tagsDiv.querySelectorAll('.modal-tag-chip').forEach(c => c.remove());
    input.insertAdjacentHTML('beforebegin', _modalTagsHtml(_modalState.draft.tags, _isModalReadOnly(_modalState.draft)));
  }
  _modalState._refreshTagChips = refreshChips;

  function hideDropdown() {
    if (dropdown) dropdown.remove();
    dropdown = null;
    options = [];
    activeIndex = -1;
  }

  function updateDropdownActive() {
    if (!dropdown) return;
    dropdown.querySelectorAll('.tag-typeahead-option').forEach((option, i) => {
      option.classList.toggle('active', i === activeIndex);
    });
  }

  function addTag(raw) {
    if (_isModalReadOnly(_modalState.draft)) return;
    const tag = raw.trim();
    if (!tag) return;
    const tags = _modalState.draft.tags = _modalState.draft.tags || [];
    if (tags.some(t => t.toLowerCase() === tag.toLowerCase())) { input.value = ''; hideDropdown(); return; }
    tags.push(tag);
    refreshChips();
    input.value = '';
    hideDropdown();
    onUpdate();
  }

  function selectOption(index) {
    const entry = options[index];
    const name = commands._projectTagName(entry);
    if (!name) return;
    addTag(name);
  }

  function renderDropdown() {
    if (!options.length) {
      hideDropdown();
      return;
    }
    if (!dropdown) {
      dropdown = document.createElement('div');
      dropdown.className = 'tag-typeahead-dropdown';
      document.body.appendChild(dropdown);
    }
    dropdown.innerHTML = options.map((entry, i) => {
      const name = commands._projectTagName(entry);
      const desc = tagDescription(entry, state.tagDescriptions);
      return `<div class="tag-typeahead-option${i === activeIndex ? ' active' : ''}" data-index="${i}">${escapeAttr(name)}${desc ? `<small>${escapeAttr(desc)}</small>` : ''}</div>`;
    }).join('');
    dropdown.querySelectorAll('.tag-typeahead-option').forEach(option => {
      option.addEventListener('mousedown', (e) => {
        e.preventDefault();
        selectOption(Number(option.dataset.index));
      });
    });
    positionDropdown();
  }

  async function refreshDropdown() {
    const query = input.value.trim().toLowerCase();
    if (!query) {
      hideDropdown();
      return;
    }
    const tags = await commands._ensureProjectTags();
    if (!modal.isConnected || !_modalState) return;
    if (query !== input.value.trim().toLowerCase()) {
      void refreshDropdown();
      return;
    }
    options = filterTagOptions(tags, query, {
      selected: _modalState.draft.tags || [],
      descriptions: state.tagDescriptions,
      limit: 8,
    });
    activeIndex = options.length ? 0 : -1;
    renderDropdown();
  }

  tagsDiv.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip-remove');
    if (!btn || _isModalReadOnly(_modalState.draft)) return;
    const tag = btn.dataset.tag;
    _modalState.draft.tags = (_modalState.draft.tags || []).filter(t => t !== tag);
    refreshChips();
    void refreshDropdown();
    onUpdate();
  });

  input.addEventListener('input', () => {
    void refreshDropdown();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' && options.length) {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % options.length;
      updateDropdownActive();
    } else if (e.key === 'ArrowUp' && options.length) {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + options.length) % options.length;
      updateDropdownActive();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (options.length && activeIndex >= 0) selectOption(activeIndex);
      else addTag(input.value);
    } else if (e.key === ',') {
      e.preventDefault();
      addTag(input.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hideDropdown();
    } else if (e.key === 'Backspace' && !input.value && (_modalState.draft.tags || []).length
        && !_isModalReadOnly(_modalState.draft)) {
      _modalState.draft.tags.pop();
      refreshChips();
      void refreshDropdown();
      onUpdate();
    }
  });

  input.addEventListener('blur', () => {
    blurTimer = setTimeout(hideDropdown, 50);
  });

  input.addEventListener('focus', () => {
    if (blurTimer) clearTimeout(blurTimer);
    void refreshDropdown();
  });
}

// Adapt the shared dependency chip control to this modal's draft and lifetime. (TPT9512) Its
// read-only rule is the render's: the chips it rebuilds once the task list lands (after this
// render) keep no remove button, and it changes nothing, while _isModalReadOnly() holds.
function _attachModalDepsInput(modal, onUpdate) {
  _modalState._depsInput?.destroy();
  _modalState._depsInput = commands._createDepsChipInput(modal, {
    scrollEl: modal.querySelector('.task-edit-overlay'),
    isAlive: () => modal.isConnected && !!_modalState,
    isReadOnly: () => !_modalState || _isModalReadOnly(_modalState.draft),
    getDeps: () => _modalState.draft.dependencies || [],
    setDeps: (next) => { _modalState.draft.dependencies = next; },
    getExcludedIds: () => (_modalState.draft.id ? [_modalState.draft.id] : []),
    getCandidates: () => (Array.isArray(_modalState.callbacks.depCandidates) ? _modalState.callbacks.depCandidates : []),
    onResizeHandler: (h) => { if (_modalState) _modalState._depDropdownHandlers = { resize: h }; },
    onUpdate,
  });
}

// Active HUMAN tasks assigned to an agent use the same execution flow as CODING tasks.
// Shared by the render and post-save sync; drafts alone never change Start visibility.
function _shouldShowModalStart(task) {
  const callbacks = _modalState?.callbacks || {};
  return !!task && !callbacks.preloadedTask && !callbacks.hideActions && !_isModalReadOnly(task)
    && !_modalState?.cachedForEdit
    && (task.category === 'CODING' || (task.category === 'HUMAN' && isActiveName(task.status)
      && ['claude', 'codex', 'pi'].includes(task.agentAssignee)))
    && task.agentAssignee !== 'human' && commands.canStartTaskCard(task);
}

// (TPT568) The footer is painted once per render, so a saved agent change (Human → Claude, or
// back) would leave Start missing or stale until the modal reopens. Re-evaluate against the
// saved task and add or drop the pill; syncTaskEditSessionButtons() then fills its icon, label
// and dependency state, adds Stop for a live session and repaints the terminal empty pane.
function _syncModalStartVisibility() {
  if (!_modalState) return;
  const run = document.getElementById('task-edit-modal')?.querySelector('.modal-actions-run');
  if (run) {
    const startBtn = run.querySelector('[data-action="start"]');
    if (_shouldShowModalStart(_modalState.lastSaved)) {
      if (!startBtn) run.insertAdjacentHTML('afterbegin', '<button type="button" data-action="start"></button>');
    } else {
      startBtn?.remove();
      run.querySelector('[data-action="stop"]')?.remove();
    }
  }
  syncTaskEditSessionButtons();
}

export function syncTaskEditSessionButtons() {
  if (!_modalState) return;
  const modalTaskId = _modalState.draft?.id;
  const modal = document.getElementById('task-edit-modal');
  _syncPaneDots(modal);
  _syncTerminalEmpty(modal);
  const startBtn = modal?.querySelector('[data-action="start"]');
  if (!startBtn || !modalTaskId) return;
  const isActive = state.activeSessions.has(modalTaskId);
  const sessionBtn = _modalSessionButton(_modalState.draft);
  // (TPT374) Only rebuild icon+label when the mode actually changed — rewriting the spinner
  // span on every repaint (session/attention events fire often) would restart its CSS
  // animation. _syncModalStartDependencyState() below still owns the title on every call.
  if (startBtn.dataset.sessionMode !== sessionBtn.mode) {
    startBtn.dataset.sessionMode = sessionBtn.mode;
    startBtn.innerHTML = `${sessionBtn.icon}<span class="btn-label">${sessionBtn.label}</span>`;
  }
  _syncModalStartDependencyState(modal, _modalState.draft);
  const ctxBtns = modal.querySelector('.modal-context-btns');
  const existingStop = ctxBtns?.querySelector('[data-action="stop"]');
  if (isActive && !existingStop && ctxBtns) {
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.dataset.action = 'stop';
    stopBtn.innerHTML = `${commands.STOP_ICON}<span class="btn-label">${t('btn.stop')}</span>`;
    startBtn.insertAdjacentElement('afterend', stopBtn);
  } else if (!isActive && existingStop) {
    existingStop.remove();
  }
}

// ════════════════════════════════════════════════════════════════════════
// (TPT466) Task workspace panes — Edit / Agent Terminal / Chat.
// ════════════════════════════════════════════════════════════════════════

// Tabs belong to the live-task modal only: a proposal (preview/diff) has no server session or
// chat, the read-only discuss card is a view, and a modal stacked above the project chat
// (hideActions) must not grow a second chat inside it.
function _paneTabsEnabled(callbacks) {
  return !callbacks.preloadedTask && !callbacks.compareTask && !callbacks.compareTaskId
    && !callbacks.hideActions && !callbacks.readOnly;
}

const _PANE_ICONS = { edit: _GENERAL_TAB_SVG, terminal: _TERMINAL_SVG, chat: _CHAT_SVG };
const _PANE_LABELS = { edit: 'modal.paneEdit', terminal: 'modal.paneTerminal', chat: 'modal.paneChat' };

function _paneTabsHtml(active) {
  const buttons = _PANES.map(p => {
    const label = escapeAttr(t(_PANE_LABELS[p]));
    return `<button type="button" role="tab" class="task-modal-tab${p === active ? ' active' : ''}" id="task-modal-tab-${p}" data-pane="${p}" aria-controls="task-modal-pane-${p}" aria-selected="${p === active}" tabindex="${p === active ? 0 : -1}" title="${label}">${_PANE_ICONS[p]}<span class="task-modal-tab-label">${label}</span><span class="task-modal-tab-dot" aria-hidden="true" hidden></span></button>`;
  }).join('');
  return `<div class="task-modal-tabs" role="tablist" aria-label="${escapeAttr(t('modal.paneTabs'))}">${buttons}</div>`;
}

// Writes the active pane everywhere it is read: the tab strip, the panes' `hidden`, the panel's
// data-pane (styles.css), #task-edit-modal[data-pane] (Escape guard in template.html,
// attention focus check) and the rail class that un-covers the left nav.
// (TPT479) The rail is uncovered on every pane, not only the terminal one: the session menu
// stays reachable from Edit and Chat, and the overlay's left edge — so the panel — never moves.
function _applyPaneState(modal) {
  if (!modal || !_modalState?.tabs) return;
  const pane = _modalState.pane;
  modal.dataset.pane = pane;
  modal.querySelector('.task-edit-panel')?.setAttribute('data-pane', pane);
  modal.querySelector('.task-edit-overlay')?.classList.add('task-edit-overlay--rail');
  for (const tab of modal.querySelectorAll('.task-modal-tab')) {
    const on = tab.dataset.pane === pane;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.tabIndex = on ? 0 : -1;
  }
  for (const p of _PANES) {
    const el = modal.querySelector(`.task-modal-pane--${p}`);
    if (el) el.hidden = p !== pane;
  }
  if (!document.body.classList.contains('task-modal-rail')) {
    document.body.classList.add('task-modal-rail');
    _modalDialogFocus?.refresh?.();
  }
  _syncPaneDots(modal);
}

const _TERM_DOT_STATES = ['paused', 'exited', 'disconnected'];

// The Agent Terminal tab's dot is the workspace's one session-status light (TPT479 — the
// embedded terminal toolbar shows none). A mounted xterm reports its own status (onStatus,
// console-modal.js); without one the board's session state stands in.
function _terminalDotState(id) {
  const reported = _modalState?.panes.terminal ? _modalState.terminalStatus : null;
  if (reported) return reported;
  if (state.lostSessions.has(id)) return { cls: 'disconnected', title: t('terminal.sessionLostTitle') };
  if (state.sessionMeta.get(id)?.paused) return { cls: 'paused', title: t('terminal.pausedTitle') };
  if (state.activeSessions.has(id)) return { cls: '', title: t('terminal.status.connected') };
  if (state.exitedSessions.has(id)) return { cls: 'exited', title: t('terminal.status.exited') };
  return null;
}

// Edit: unsaved edits while another pane is showing. Agent Terminal: the session's status,
// accented while it waits on the user.
function _syncPaneDots(modal) {
  if (!modal || !_modalState?.tabs) return;
  const id = _modalState.taskId;
  const editDot = modal.querySelector('.task-modal-tab[data-pane="edit"] .task-modal-tab-dot');
  if (editDot) {
    editDot.hidden = !(_isModalDirty() && _modalState.pane !== 'edit');
    editDot.title = t('modal.unsaved');
  }
  const termDot = modal.querySelector('.task-modal-tab[data-pane="terminal"] .task-modal-tab-dot');
  if (termDot) {
    const status = _terminalDotState(id);
    termDot.hidden = !status;
    for (const s of _TERM_DOT_STATES) termDot.classList.toggle(`task-modal-tab-dot--${s}`, status?.cls === s);
    termDot.classList.toggle('task-modal-tab-dot--attention',
      !!status && state.attentionSessions.has(id) && !state.lostSessions.has(id));
    if (status) termDot.title = status.title || '';
    else termDot.removeAttribute('title');
  }
}

function _switchPane(name, { focus = true } = {}) {
  if (!_modalState?.tabs || !_PANES.includes(name)) return;
  const st = _modalState;
  const modal = document.getElementById('task-edit-modal');
  if (!modal) return;
  const prev = _modalState.pane;
  _modalState.pane = name;
  _applyPaneState(modal);
  if (prev !== name) {
    try { _modalState.panes[prev]?.hide?.(); } catch (err) { console.warn('[modal] pane hide failed:', err); }
  }
  if (name === 'terminal') _showTerminalPane(modal, { focus });
  else if (name === 'chat') _showChatPane(modal, { focus });
  else if (prev !== 'edit' && _modalState === st) {
    void refreshTaskEditSnapshot();
    void _loadModalComments(st.taskId);
    if (prev === 'terminal') {
      // A reconnect may also have missed the process exit. The footer reads both
      // the saved workflow status and the live/retained session inventory.
      void window.TipTask?.fetchActiveSessions?.().then(commands.updateClaudeButtons);
    }
    const editor = st._descEditor?.ta;
    if (editor?.isConnected) _growDescTextarea(editor, false);
    if (focus) {
      if (editor?.isConnected && !editor.readOnly) editor.focus({ preventScroll: true });
      else _modalDialogFocus?.focusFirst();
    }
  }
}

function _hasTaskSession(id) {
  return state.activeSessions.has(id) || state.exitedSessions.has(id) || state.queuedSessions.has(id);
}

function _showTerminalPane(modal, { focus = true } = {}) {
  const pane = modal.querySelector('.task-modal-pane--terminal');
  if (!pane) return;
  const taskId = _modalState.taskId;
  const launch = _modalState.pendingTerminal;
  _modalState.pendingTerminal = null;
  // A restart of a lost session replaces the xterm that showed the loss; (TPT614) so does the
  // Finish action's relaunch of a retained exited session.
  if (launch?.opts?.restartLost || launch?.opts?.relaunch) _disposePane('terminal');
  const current = _modalState.panes.terminal;
  if (current) { current.show({ focus }); return; }
  const mount = window.TipTask?.mountTaskTerminal;
  if ((!launch && !_hasTaskSession(taskId)) || typeof mount !== 'function') {
    _renderTerminalEmpty(pane);
    return;
  }
  pane.innerHTML = '';
  pane.classList.remove('task-modal-pane--empty');
  const saved = _modalState.lastSaved || _modalState.draft;
  const workspaceState = _modalState;
  const args = launch || { title: saved.title, desc: saved.description, status: saved.status, opts: {} };
  let ctrl = null;
  const handle = {
    show: (o = {}) => ctrl?.show?.(o),
    hide: () => ctrl?.hide?.(),
    dispose: () => ctrl?.detach?.({ refreshBoard: true }),
  };
  _modalState.panes.terminal = handle;
  _modalState.terminalStatus = null; // the new xterm reports its own (onStatus below)
  try {
    ctrl = mount(pane, taskId, args.title, args.desc, args.status, {
      ...(args.opts || {}),
      // The xterm went away on its own (session ended, another client took over, another
      // console opened): show the pane's empty state in its place.
      onClosed: () => {
        if (_modalState?.panes.terminal !== handle) return;
        _modalState.panes.terminal = null;
        _modalState.terminalStatus = null;
        const m = document.getElementById('task-edit-modal');
        const p = m?.querySelector('.task-modal-pane--terminal');
        if (p) _renderTerminalEmpty(p);
        _syncPaneDots(m);
      },
      onRequestClose: () => {
        if (_modalState !== workspaceState) return false;
        // onClosed clears this handle before a successful termination asks to close.
        // A replacement terminal in the same workspace must also remain untouched.
        if (_modalState.panes.terminal && _modalState.panes.terminal !== handle) return false;
        return requestCloseTaskEditModal();
      },
      // (TPT479) The embedded toolbar has no status dot; the xterm's status lights the tab's.
      onStatus: (cls, title) => {
        if (_modalState?.panes.terminal !== handle) return;
        _modalState.terminalStatus = { cls: cls || '', title: title || '' };
        _syncPaneDots(document.getElementById('task-edit-modal'));
      },
    });
  } catch (err) {
    console.error('[modal] terminal mount failed:', err);
  }
  if (!ctrl) {
    if (_modalState?.panes.terminal === handle) _modalState.panes.terminal = null;
    _renderTerminalEmpty(pane);
  }
}

// No xterm in the pane: Start (or Resume / Show, per the footer button's own state) when this
// task can be launched from here, else only the explanation.
function _renderTerminalEmpty(pane) {
  if (!pane || !_modalState) return;
  const modal = document.getElementById('task-edit-modal');
  const startBtn = modal?.querySelector('.modal-context-btns [data-action="start"]');
  const session = _modalSessionButton(_modalState.draft);
  const hasSession = _hasTaskSession(_modalState.taskId);
  pane.classList.add('task-modal-pane--empty');
  pane.innerHTML = `
    <div class="task-modal-empty">
      <span class="task-modal-empty-mark">${_TERMINAL_SVG}</span>
      <p class="task-modal-empty-title">${escapeAttr(t(hasSession ? 'modal.sessionDetached' : 'modal.noSession'))}</p>
      <p class="task-modal-empty-hint">${escapeAttr(t(startBtn ? 'modal.noSessionHint' : 'modal.noSessionManual'))}</p>
      ${startBtn ? `<button type="button" class="task-modal-terminal-start"${startBtn.disabled ? ' disabled' : ''} title="${escapeAttr(startBtn.title || session.title)}">${session.icon}<span>${escapeAttr(session.label)}</span></button>` : ''}
    </div>`;
  pane.dataset.emptyMode = `${session.mode}:${startBtn ? (startBtn.disabled ? 'blocked' : 'on') : 'none'}`;
}

// Session state changed under an open empty pane (started elsewhere, ended): repaint it.
function _syncTerminalEmpty(modal) {
  const pane = modal?.querySelector('.task-modal-pane--terminal.task-modal-pane--empty');
  if (!pane || _modalState?.panes.terminal) return;
  const startBtn = modal.querySelector('.modal-context-btns [data-action="start"]');
  const mode = `${_modalSessionButton(_modalState.draft).mode}:${startBtn ? (startBtn.disabled ? 'blocked' : 'on') : 'none'}`;
  if (pane.dataset.emptyMode !== mode) _renderTerminalEmpty(pane);
}

function _showChatPane(modal, { focus = true } = {}) {
  const pane = modal.querySelector('.task-modal-pane--chat');
  if (!pane) return;
  // (TPT9268/TPT9271) A preselected model: the chat mounted below shows it on its start gate, or
  // the chat already mounted here takes it. Neither starts a chat.
  const launch = _modalState.pendingChat;
  _modalState.pendingChat = null;
  let handle = _modalState.panes.chat;
  if (!handle) {
    const mount = window.TipTask?.taskChat?.mount;
    if (typeof mount !== 'function') return;
    const taskId = _modalState.taskId;
    try {
      let mounted = null;
      handle = mount(pane, taskId, {
        // Another window took this chat over: the next visit to the pane mounts it afresh.
        onClosed: () => { if (mounted && _modalState?.panes.chat === mounted) _modalState.panes.chat = null; },
        // A task card in the transcript: this task is the Edit pane next door; another task
        // opens its own workspace (this chat keeps running server-side and restores on return).
        onOpenTask: (key) => {
          if (_modalState?.taskId === key) _switchPane('edit');
          else void openTaskWorkspace(key, { pane: 'edit' });
        },
        ...(launch ? { launch } : {}),
      });
      mounted = handle;
    } catch (err) {
      console.error('[modal] chat mount failed:', err);
      handle = null;
    }
    if (!handle) return;
    _modalState.panes.chat = handle;
  } else if (launch) {
    handle.launch?.(launch);
  }
  handle.show({ focus });
}

function _disposePane(name) {
  const handle = _modalState?.panes?.[name];
  if (!handle) return;
  _modalState.panes[name] = null; // first: a dispose that reports back (onClosed) is ignored
  try { handle.dispose(); } catch (err) { console.warn(`[modal] ${name} pane dispose failed:`, err); }
}

function _disposePanes() {
  _disposePane('terminal');
  _disposePane('chat');
}

// (TPT485) The task whose tabbed workspace is on screen, whatever pane it shows — the rail
// (task-board.js syncActiveSessionsNav) highlights this row. Null for no modal or a tab-less one.
export function getOpenWorkspaceTaskId() {
  return _modalState?.tabs ? _modalState.taskId : null;
}

export async function openTaskAgentPicker(taskId) {
  await openTaskWorkspace(taskId, { pane: 'edit', focusField: 'modal-agent-trigger' });
  if (_modalState?.taskId === taskId) document.getElementById('modal-agent-trigger')?.click();
}

// One entry point for "show this task's workspace on that pane" — the terminal and chat
// launchers route here (console-modal.js openTerminal, task-chat.js open). An open workspace
// on the same task just switches pane; another task's goes through the dirty-close confirm.
// (TPT9268) `chat` = { model } is a card Discuss pick for the Chat pane (task-chat.js open()).
export async function openTaskWorkspace(taskId, { pane = 'edit', terminal = null, chat = null, trigger, focusField } = {}) {
  if (!taskId) return;
  const target = _PANES.includes(pane) ? pane : 'edit';
  if (_modalState && _modalState.taskId === taskId && _modalState.tabs) {
    if (terminal) _modalState.pendingTerminal = terminal;
    if (chat) _modalState.pendingChat = chat;
    _switchPane(target);
    if (focusField) document.getElementById(focusField)?.focus();
    return;
  }
  // (TPT479) Only ask about an unsaved draft here — the open workspace stays on screen until
  // openTaskEditModal() swaps it for the next task in one synchronous step after its fetch.
  // Closing first left a frame with no modal and re-added the rail class to a fresh overlay,
  // whose `left` transition slid the backdrop across the session menu (the rail-click flicker).
  // (TPT485) The rail stays live during that fetch (the board loader starts at its edge,
  // styles.css), so a second rail click can overtake this one: the latest open wins.
  if (_modalState && !(await _confirmDiscardIfDirty())) return;
  const opts = { initialPane: target, terminalLaunch: terminal, chatLaunch: chat, trigger, focusField };
  if (_taskWorkspaceOpener) return _taskWorkspaceOpener(taskId, opts);
  return openTaskEditModal(taskId, opts);
}
