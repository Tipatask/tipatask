// Pure, DOM-free helpers behind task-chat.js — the per-task chat window. Same split as
// merge-branches-model.js: everything that can be unit-tested under plain node lives here
// (provider filtering, selection choice, transcript shaping, ask_user fence handling, a reply's
// progress notes and answer, and the markup + answer rules of the dialog / tool / task widgets,
// a user turn's images and file chips), the window only renders and wires. The one import is the
// pure, import-free attachment-markup.js — the test imports this module directly under node.

import { attachmentFromUrl, fileChipHtml, fileRefFromHref, findAttachmentLinks, findPendingImageRefs, imageBlockHtml } from './attachment-markup.js';

// The attachment URL reader moved to attachment-markup.js (TPT9411); task-chat.js and
// embed-menu.js keep importing it from here.
export { fileRefFromHref };

// Providers that can enforce the task-chat tool fence. Mirrors the server's profile list
// (providers/tool-profiles.js); gemini is refused there, so it is never offered here even
// though the `config` frame's objectiveProviders list still carries it.
export const TASK_CHAT_PROVIDER_IDS = Object.freeze(['claude', 'codex', 'pi']);

// The task chat's sticky model choice ("provider:model"), shared by the chat window's selectors
// and the board card's Discuss menu. Deliberately not the objective chat's key: the two chats
// offer different provider sets and a pick here must not move the planner's default.
export const TASK_CHAT_MODEL_STORAGE_KEY = 'tipatask-task-chat-model';

// A Pi row whose PI_MODELS entry sets `tools: false` cannot run a task or project chat (the
// server refuses it with `model-no-tools`), so the ids the pi entry lists in `toolLessModels`
// are dropped from a copy of its models. The pi entry stays even when nothing is left, so the
// start gate still reports that no model is usable. The objective chat reads the unfiltered list.
export function taskChatProviders(providers) {
  return (Array.isArray(providers) ? providers : [])
    .filter(p => p && TASK_CHAT_PROVIDER_IDS.includes(p.id))
    .map((p) => {
      const toolLess = p.id === 'pi' && Array.isArray(p.toolLessModels) ? p.toolLessModels : [];
      if (!toolLess.length || !Array.isArray(p.models)) return p;
      return { ...p, models: p.models.filter(m => !(m && toolLess.includes(m.value))) };
    });
}

function splitSelection(raw) {
  const s = typeof raw === 'string' ? raw : '';
  const i = s.indexOf(':');
  if (i <= 0) return null;
  return { providerId: s.slice(0, i), model: s.slice(i + 1) };
}

// True when `raw` ("provider:model") names an available task-chat provider and one of its models.
export function isSelectable(providers, raw) {
  const sel = splitSelection(raw);
  if (!sel) return false;
  const p = taskChatProviders(providers).find(pr => pr.id === sel.providerId);
  return !!(p && p.available && Array.isArray(p.models) && p.models.some(m => m.value === sel.model));
}

// The "provider:model" the selector should show. Candidates in priority order: the server's
// own selection for an existing session, this window's sticky choice, the objective chat's
// choice. The first selectable one wins; otherwise the first available model; otherwise ''.
export function pickSelection({ providers, serverSelection, stored, fallback } = {}) {
  for (const candidate of [serverSelection, stored, fallback]) {
    if (isSelectable(providers, candidate)) return candidate;
  }
  for (const p of taskChatProviders(providers)) {
    if (!p.available || !Array.isArray(p.models) || !p.models.length) continue;
    const preferred = p.models.find(m => m.value === p.defaultModel) || p.models[0];
    return `${p.id}:${preferred.value}`;
  }
  return '';
}

function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// (TPT9551) What the Model picker (task-board.js objectiveAgentMenu()) shows for `selection`: the
// providers that list models, as { offered, agent, model }. With no selection — nothing a chat can
// run — the first offered provider and its default (else first) model are shown, so the menu
// still opens on each provider's reason; the selection itself stays empty. null when no provider
// lists a model: no picker at all.
export function pickerChoice(providers, selection) {
  const offered = taskChatProviders(providers).filter(p => Array.isArray(p.models) && p.models.length);
  if (!offered.length) return null;
  const sel = splitSelection(selection);
  if (sel && offered.some(p => p.id === sel.providerId && p.models.some(m => m.value === sel.model))) {
    return { offered, agent: sel.providerId, model: sel.model };
  }
  const first = offered.find(p => p.available) || offered[0];
  const model = first.models.find(m => m.value === first.defaultModel) || first.models[0];
  return { offered, agent: first.id, model: model.value };
}

// (TPT9551) The effort a task or project chat sends beside `selection` ("provider:model"): `level`
// when its agent takes it — one of `levels` (constants.js EFFORT_LEVELS: Low to Max) on Claude
// Code, Codex and Pi, or 'inherit', the CLI's own default, on Claude Code and Codex — else null:
// none picked, so the server runs its default (OBJECTIVE_EFFORT for Claude Code and Codex, none
// for Pi). The server drops a level an agent does not take the same way (providers/registry.js
// normalizeSelectionEffort()).
export function chatEffort(selection, level, levels = []) {
  const agent = splitSelection(selection)?.providerId;
  if (!agent || !TASK_CHAT_PROVIDER_IDS.includes(agent)) return null;
  if (level === 'inherit') return agent === 'pi' ? null : level;
  return Array.isArray(levels) && levels.includes(level) ? level : null;
}

// The agent asks for a choice with a fenced block tagged `ask_user`; the server keeps that
// fence in the text and sends the parsed dialog as its own frame. Remove every complete block,
// and a trailing unterminated one (the block is still streaming).
const ASK_USER_BLOCK_RE = /```ask_user[^\n]*\n[\s\S]*?```/gi;
const ASK_USER_OPEN_RE = /```ask_user[\s\S]*$/i;

export function stripAskUserFence(text) {
  if (typeof text !== 'string' || !text) return '';
  if (!/```ask_user/i.test(text)) return text;
  return text.replace(ASK_USER_BLOCK_RE, '').replace(ASK_USER_OPEN_RE, '').replace(/\s+$/, '');
}

// ── Dialog widget ──

function optionLabel(opt) {
  return typeof opt === 'string' ? opt : (opt && typeof opt.label === 'string' ? opt.label : '');
}

// What the widget's current picks would send as `task-chat-answer`, or null while they are not
// a valid answer. Same rules as the server's resolveDialogAnswer(): a single-choice dialog takes
// exactly one answer (one option or the free text), a multi-choice dialog one or more.
export function dialogSubmission(dialog, { picked, other } = {}) {
  if (!dialog || !Array.isArray(dialog.options)) return null;
  const selected = [...new Set((Array.isArray(picked) ? picked : [])
    .filter(i => Number.isInteger(i) && i >= 0 && i < dialog.options.length))].sort((a, b) => a - b);
  const free = typeof other === 'string' ? other.trim() : '';
  const total = selected.length + (free ? 1 : 0);
  if (total === 0 || (!dialog.multi && total !== 1)) return null;
  const submission = { dialogId: dialog.id, selected };
  if (free) submission.other = free;
  return submission;
}

// The chat's latest turn: the last message that is not a window notice (`system`).
export function lastTurnMessage(messages) {
  return (Array.isArray(messages) ? messages : []).findLast(m => m && m.role !== 'system') || null;
}

// The user turn the server records for a dialog answer: `Answer to "<question>": <labels>`,
// carrying `dialogAnswer`. It is never part of the transcript — the answered dialog, locked
// with its picks, is the answer's only rendering.
export function isDialogAnswerTurn(message) {
  return !!(message && message.role === 'user' && message.dialogAnswer && message.dialogAnswer.dialogId);
}

// The dialog of `message` the user answered, or null. With no answer turn in the transcript,
// a reply whose dialog is answered is where the conversation moved on from — and the dialog an
// dropped answer turn opens again, whether aborted or failed.
export function answeredDialog(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.dialogs)) return null;
  return message.dialogs.find(d => d && d.answer) || null;
}

// A dialog widget's state. The server takes an answer only for an unanswered dialog on the
// chat's latest turn, with no turn running — the widget is `open` under exactly those
// conditions and the socket up; `waiting` while that turn runs or the socket is down (a
// reattach restores history before its `config` frame says it is connected); `skipped` once
// the conversation moved on (a later turn, or an answer to another dialog of the same reply);
// `answered` once `dialog.answer` is set.
export function dialogState({ messages, message, dialog, connected, running } = {}) {
  if (dialog && dialog.answer) return 'answered';
  if (!message || message !== lastTurnMessage(messages) || answeredDialog(message)) return 'skipped';
  return connected && !running && !message.streaming ? 'open' : 'waiting';
}

// The `dialog.answer` shape the server will store for a submission, so the widget can lock
// with the right picks before the server's copy arrives.
export function localAnswer(dialog, submission) {
  const indexes = submission && Array.isArray(submission.selected) ? submission.selected : [];
  return {
    selected: indexes.map(i => optionLabel(dialog.options[i])),
    indexes,
    other: (submission && submission.other) || '',
  };
}

// Markup of one dialog: the question, an option per row (radio for single choice, checkbox for
// multi), a free-text "Other" row and the submit button. `name` must be unique per rendered
// widget — dialog ids are content hashes, so the same question asked twice shares an id.
// An answered dialog renders locked with its picks, a free-text answer in full in place of the
// one-line input; the window toggles the open/closed state.
export function dialogWidgetHtml(dialog, { t, name } = {}) {
  if (!dialog || !Array.isArray(dialog.options)) return '';
  const tr = typeof t === 'function' ? t : key => key;
  const answer = dialog.answer || null;
  const type = dialog.multi ? 'checkbox' : 'radio';
  const group = esc(name || dialog.id);
  const picked = new Set(answer && Array.isArray(answer.indexes) ? answer.indexes : []);
  const freeText = answer && typeof answer.other === 'string' ? answer.other : '';
  const questionId = `${group}-q`;
  const options = dialog.options.map((opt, i) => {
    const description = opt && typeof opt.description === 'string' ? opt.description.trim() : '';
    return `<label class="task-chat-dialog-option">`
      + `<input type="${type}" name="${group}" value="${i}"${picked.has(i) ? ' checked' : ''}>`
      + `<span class="task-chat-dialog-text"><span class="task-chat-dialog-label">${esc(optionLabel(opt))}</span>`
      + (description ? `<span class="task-chat-dialog-desc">${esc(description)}</span>` : '')
      + '</span></label>';
  }).join('');
  const otherLabel = esc(tr('taskChat.dialog.other'));
  return `<fieldset class="task-chat-widget task-chat-widget--dialog" data-state="${answer ? 'answered' : 'open'}" aria-labelledby="${questionId}"${answer ? ' disabled' : ''}>`
    + `<div class="task-chat-dialog-question" id="${questionId}">${esc(dialog.question)}</div>`
    + `<div class="task-chat-dialog-hint">${esc(tr(dialog.multi ? 'taskChat.dialog.hintMulti' : 'taskChat.dialog.hintSingle'))}</div>`
    + `<div class="task-chat-dialog-options">${options}`
    + '<label class="task-chat-dialog-option task-chat-dialog-option--other">'
    + `<input type="${type}" name="${group}" value="other" aria-label="${otherLabel}"${freeText ? ' checked' : ''}>`
    + `<span class="task-chat-dialog-text"><span class="task-chat-dialog-label">${otherLabel}</span>`
    + `<input type="text" class="task-chat-dialog-other" maxlength="2000" autocomplete="off" placeholder="${esc(tr('taskChat.dialog.otherPlaceholder'))}" aria-label="${esc(tr('taskChat.dialog.otherPlaceholder'))}" value="${esc(freeText)}"${freeText ? ' hidden' : ''}>`
    + `<span class="task-chat-dialog-other-answer"${freeText ? '' : ' hidden'}>${esc(freeText)}</span>`
    + '</span></label></div>'
    + '<div class="task-chat-dialog-actions">'
    + `<span class="task-chat-dialog-state">${answer ? esc(tr('taskChat.dialog.answered')) : ''}</span>`
    + `<button type="button" class="task-chat-dialog-submit" disabled${answer ? ' hidden' : ''}>${esc(tr('taskChat.dialog.submit'))}</button>`
    + '</div></fieldset>';
}

// ── Tool chip ──

const KB_DOC_TOOLS = new Set(['get_tag_architecture', 'get_tag_architectures']);
const FILE_TOOLS = new Set(['read']);
const SEARCH_TOOLS = new Set(['batch_grep_tags', 'grep', 'find', 'ls', 'glob']);
const KB_PATH_RE = /(?:^|\/)ai\/architecture\/([^/]+)\.md$/;
const MAX_TOOL_ROWS = 20;

function inputText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(v => v === null || typeof v !== 'object')) return value.join(', ');
  if (typeof value === 'object') { try { return JSON.stringify(value); } catch { return ''; } }
  return String(value);
}

function firstOf(list) {
  const items = (Array.isArray(list) ? list : []).filter(v => typeof v === 'string' && v);
  if (!items.length) return '';
  return items.length > 1 ? `${items[0]} +${items.length - 1}` : items[0];
}

function tailPath(path) {
  const parts = String(path).split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : String(path);
}

// What a tool call is, in the terms a chip shows: its kind (`kb` doc, `file`, `search`, `task`
// or `other`), the short tool name, the thing it acted on, and the argument rows behind the
// chip. Covers the naming of all three providers (MCP tools, Claude's `Read`, Pi's `read` /
// `grep` / `tipatask_api`). Results are never part of a tool frame, so there is none to show.
export function toolChipModel(tool) {
  const record = tool && typeof tool === 'object' ? tool : {};
  const name = shortToolName(record.tool || record.name) || 'tool';
  const key = name.toLowerCase();
  const input = record.input && typeof record.input === 'object' && !Array.isArray(record.input) ? record.input : {};
  let kind = 'other';
  let target = '';
  if (KB_DOC_TOOLS.has(key)) {
    kind = 'kb';
    target = typeof input.tag_name === 'string' ? input.tag_name : firstOf(input.tag_names);
  } else if (FILE_TOOLS.has(key)) {
    const path = typeof input.file_path === 'string' ? input.file_path : (typeof input.path === 'string' ? input.path : '');
    const doc = KB_PATH_RE.exec(path);
    kind = doc ? 'kb' : 'file';
    target = doc ? doc[1] : tailPath(path);
  } else if (SEARCH_TOOLS.has(key)) {
    kind = 'search';
    target = firstOf(input.symbols) || firstOf(input.tag_names)
      || (typeof input.pattern === 'string' && input.pattern) || (typeof input.path === 'string' && tailPath(input.path)) || '';
  } else if (key === 'tipatask_api') {
    kind = 'task';
    target = `${String(input.method || 'GET').toUpperCase()} ${typeof input.path === 'string' ? input.path : ''}`.trim();
  } else if (record.server === 'tipatask' || /task/.test(key)) {
    kind = 'task';
    target = (typeof input.task_key === 'string' && input.task_key) || (typeof input.title === 'string' && input.title) || '';
  }
  const rows = Object.keys(input).slice(0, MAX_TOOL_ROWS)
    .map(k => [k, inputText(input[k])])
    .filter(([, value]) => value !== '');
  const error = record.status === 'error' ? (typeof record.error === 'string' && record.error ? record.error : 'error') : '';
  const status = ['running', 'done', 'error'].includes(record.status) ? record.status : 'running';
  return { kind, name, fullName: typeof record.name === 'string' ? record.name : name, target, rows, error, status, expandable: rows.length > 0 || !!error };
}

const TOOL_KIND_KEYS = { kb: 'taskChat.tool.kind.kb', file: 'taskChat.tool.kind.file', search: 'taskChat.tool.kind.search' };

// Markup of one tool chip. A chip with something behind it (arguments, an error) is a button
// that expands its detail block; otherwise it is a plain label.
export function toolChipHtml(tool, { t, open = false } = {}) {
  const tr = typeof t === 'function' ? t : key => key;
  const chip = toolChipModel(tool);
  const label = TOOL_KIND_KEYS[chip.kind] ? tr(TOOL_KIND_KEYS[chip.kind]) : chip.name;
  const status = tr(`taskChat.tool.status.${chip.status}`);
  const inner = '<span class="task-chat-tool-dot" aria-hidden="true"></span>'
    + `<span class="task-chat-tool-label">${esc(label)}</span>`
    + (chip.target ? `<span class="task-chat-tool-target">${esc(chip.target)}</span>` : '')
    + (chip.status === 'error' ? `<span class="task-chat-tool-status">${esc(status)}</span>` : '');
  const expanded = open && chip.expandable;
  const head = chip.expandable
    ? `<button type="button" class="task-chat-tool-chip" aria-expanded="${expanded ? 'true' : 'false'}" title="${esc(status)}">${inner}</button>`
    : `<span class="task-chat-tool-chip" title="${esc(status)}">${inner}</span>`;
  const rows = chip.rows.map(([k, v]) => `<div class="task-chat-tool-row"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
  const detail = chip.expandable
    ? `<div class="task-chat-tool-detail"${expanded ? '' : ' hidden'}>`
      + `<div class="task-chat-tool-name">${esc(chip.fullName)}</div>`
      + (rows ? `<dl class="task-chat-tool-rows">${rows}</dl>` : '')
      + (chip.error ? `<div class="task-chat-tool-error">${esc(chip.error)}</div>` : '')
      + '</div>'
    : '';
  return `<div class="task-chat-widget task-chat-widget--tool${expanded ? ' task-chat-widget--open' : ''}" data-status="${esc(chip.status)}" data-kind="${esc(chip.kind)}">${head}${detail}</div>`;
}

// ── Task widget ──

// A turn can touch one task several times (create, then update). One card per task: its
// latest copy, shown as created when the turn created it.
export function collapseTaskEvents(events) {
  const byKey = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const task = event && event.task;
    if (!task || task.id == null) continue;
    const key = String(task.id);
    const seen = byKey.get(key);
    byKey.set(key, { id: key, action: (seen && seen.action === 'created') || event.action === 'created' ? 'created' : 'updated', task });
  }
  return [...byKey.values()];
}

export function hasWidgets(m) {
  return !!m && ['dialogs', 'tools', 'taskEvents'].some(k => Array.isArray(m[k]) && m[k].length > 0);
}

// ── Reply segments (TPT9383) ──
// A reply's text arrives in runs. What the agent writes before calling tools ("I'll check…") is a
// progress note; what it writes after them is another note or the answer. The server marks where
// each run ends — `breaks`, offsets into `content`, from `task-chat-segment` frames or the stored
// message — and where each tool call happened (`tool.at`, the same offsets). The window draws
// every run as its own block, with the chips of the calls that followed a run right after it.

// A reply's boundaries, ready to split its `length`-long text: whole offsets past its start,
// beyond-the-end ones pulled back to its end, sorted, each once.
export function segmentBreaks(breaks, length) {
  const end = Number.isInteger(length) && length > 0 ? length : 0;
  const offsets = (Array.isArray(breaks) ? breaks : [])
    .filter(at => Number.isInteger(at) && at > 0)
    .map(at => Math.min(at, end))
    .filter(at => at > 0);
  return [...new Set(offsets)].sort((a, b) => a - b);
}

// The boundary a `task-chat-segment` frame adds. A frame replayed on reconnect adds nothing new.
export function withBreak(breaks, at) {
  const list = Array.isArray(breaks) ? breaks.filter(Number.isInteger) : [];
  if (!Number.isInteger(at) || at <= 0 || list.includes(at)) return list;
  return [...list, at].sort((a, b) => a - b);
}

// A run as markdown: no `ask_user` fence (the dialog widget stands for it), no blank lines around
// it — the server opens each run after the first with one — and no trailing whitespace. The first
// line keeps its indent.
function runText(text) {
  return stripAskUserFence(text).replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
}

// The reply in reading order: [{ kind: 'note' | 'answer', key, text, step } | { kind: 'tools',
// key, tools, step }].
// - Runs: the text split at its boundaries. Each run with text is a block; a run of blank lines
//   is none.
// - The answer is the run still being written while the reply streams (no text yet while its
//   tools run), else the last run with text. There is always one answer block, its text empty
//   when the reply has none. The runs with text before it are notes.
// - A call goes after the run that ended where it started (`tool.at`) and before the next one;
//   calls with no text between them share one group. A call with no `at` goes after the text.
// - `step` marks what comes before an answer that is streaming or has text: the notes and the
//   chips of the work done on the way to it.
export function replyBlocks(message) {
  const m = message || {};
  const content = typeof m.content === 'string' ? m.content : '';
  const starts = [0, ...segmentBreaks(m.breaks, content.length)];
  const runs = starts.map((start, i) => ({ start, end: i + 1 < starts.length ? starts[i + 1] : content.length }));
  const texts = runs.map(run => runText(content.slice(run.start, run.end)));
  // slots[i] holds the calls made before run i; slots[runs.length] the calls after the last run.
  const slots = Array.from({ length: runs.length + 1 }, () => []);
  for (const tool of Array.isArray(m.tools) ? m.tools : []) {
    if (!tool || tool.id == null) continue;
    const at = Number.isInteger(tool.at) && tool.at >= 0 ? Math.min(tool.at, content.length) : null;
    slots[at === null ? runs.length : starts.filter(start => start < at).length].push(tool);
  }
  const answer = m.streaming ? runs.length - 1 : texts.findLastIndex(Boolean);
  const blocks = [];
  const addTools = (tools) => {
    if (!tools.length) return;
    const last = blocks[blocks.length - 1];
    if (last && last.kind === 'tools') last.tools.push(...tools);
    else blocks.push({ kind: 'tools', key: `tools:${tools[0].id}`, tools: [...tools] });
  };
  runs.forEach((run, i) => {
    addTools(slots[i]);
    if (i === answer) blocks.push({ kind: 'answer', key: 'answer', text: texts[i] });
    else if (texts[i]) blocks.push({ kind: 'note', key: `note:${run.start}`, text: texts[i] });
  });
  addTools(slots[runs.length]);
  if (answer < 0) blocks.push({ kind: 'answer', key: 'answer', text: '' });
  const answerAt = blocks.findIndex(block => block.kind === 'answer');
  const pending = !!m.streaming || !!blocks[answerAt].text;
  blocks.forEach((block, i) => { block.step = pending && i < answerAt; });
  return blocks;
}

// The reply's answer — its last run, without the progress notes before it.
export function replyAnswer(message) {
  return replyBlocks(message).find(block => block.kind === 'answer').text;
}

// True when the reply holds a progress note besides its answer.
export function replyHasNotes(message) {
  return replyBlocks(message).some(block => block.kind === 'note');
}

// A user turn sent after the user edited tasks by hand opens with a fenced `task_edits` block
// for the agent (server: buildTaskEditNote()). It is context, not something the user typed.
const TASK_EDITS_RE = /^```task_edits[^\n]*\n[^\n]*\n```[ \t]*\n*/;

export function stripTaskEditNote(text) {
  if (typeof text !== 'string' || !text.startsWith('```task_edits')) return typeof text === 'string' ? text : '';
  return text.replace(TASK_EDITS_RE, '');
}

// The user turn the server writes for its objective check (server: buildObjectiveCheckNote(),
// one fenced `objective_check` block): it asks the agent to group the tasks the chat created and
// is no turn of the user's. Flagged `objectiveCheck` on a live chat; a conversation read back from
// the provider's session has only its text.
export function isObjectiveCheckTurn(message) {
  return !!(message && message.role === 'user'
    && (message.objectiveCheck || (typeof message.content === 'string' && message.content.startsWith('```objective_check'))));
}

// What a message's Copy action puts on the clipboard: its markdown source as the transcript shows
// it — a reply's answer alone (replyAnswer(): no progress notes, no `ask_user` fence, which the
// dialog widget stands for), a user turn without the `task_edits` note. Attachment references
// stay, so the text pasted into the composer attaches the same files again. A notice has nothing
// to copy. Blank lines around the text are dropped.
export function messageCopyText(message) {
  const m = message || {};
  const text = m.role === 'assistant' ? replyAnswer(m)
    : m.role === 'user' ? stripTaskEditNote(m.content) : '';
  return text.replace(/^(?:[ \t]*\n)+/, '').replace(/\s+$/, '');
}

// Server history -> transcript entries. The generated first message (`seed: true`: task JSON,
// comments, opening ask) is context for the agent, not part of the conversation; so is the
// `task_edits` block a user turn may open with, and the objective check's turn
// (isObjectiveCheckTurn()), whose reply follows the reply before it. A dialog answer turn
// (isDialogAnswerTurn()) is left out: the answered dialog on the reply before it shows the picks.
//
// A chat resumed from history (TPT539) holds the earlier conversation read back from the
// provider's session (`restored: true`, shown as ordinary turns) and then the hidden resume
// marker, which becomes the resumed-session indicator in its place.
//
// (TPT9383) A reply keeps its segment boundaries (`breaks`, offsets into its `content`) and its
// tool records their `at`, so reopening or resuming a chat splits its progress notes from its
// answer exactly as the live turn did. A restored reply has boundaries and no tools.
export function visibleHistory(serverMessages) {
  return (Array.isArray(serverMessages) ? serverMessages : [])
    .filter(m => m && (m.resumed || (!m.seed && !isDialogAnswerTurn(m) && !isObjectiveCheckTurn(m)
      && (m.role === 'user' || m.role === 'assistant'))))
    .map(m => m.resumed ? resumedIndicator(m) : ({
      ...(m.restored ? { restored: true } : {}),
      role: m.role,
      content: stripTaskEditNote(m.content),
      dialogs: Array.isArray(m.dialogs) ? m.dialogs.slice() : [],
      tools: Array.isArray(m.tools) ? m.tools.slice() : [],
      taskEvents: Array.isArray(m.taskEvents) ? m.taskEvents.slice() : [],
      breaks: m.role === 'assistant' && Array.isArray(m.breaks) ? m.breaks.filter(Number.isInteger) : [],
    }));
}

// Tool and dialog frames are re-sent with the same id whenever the record changes: replace in
// place, append when new. Returns the same array.
export function upsertById(list, item) {
  if (!Array.isArray(list) || !item || item.id == null) return list;
  const i = list.findIndex(x => x && x.id === item.id);
  if (i >= 0) list[i] = item;
  else list.push(item);
  return list;
}

// Short tool name for the status line: `mcp__tipatask__update_task` -> `update_task`.
export function shortToolName(name) {
  const s = typeof name === 'string' ? name : '';
  const parts = s.split('__');
  return parts[parts.length - 1] || s;
}

// ── Attachments in user messages ──
// The composer's File control, paste and drop insert the objective chat's references at the
// caret: `![img](<base>/api/projects/<p>/images/<i>)` for an image, `[name](<base>/api/projects/
// <p>/files/<i>)` for a file. A sent turn draws each one where its reference stood, in the markup
// rendered Markdown uses for descriptions and comments (attachment-markup.js, TPT9411): an image
// as a block on lines of its own, a file as a chip in the line of text, both at the same-origin
// address. A label may carry `\]` escapes (the artifact rows escape brackets in file names); a
// link title is allowed and ignored. findAttachmentLinks() (attachment-markup.js) reads the
// references, in time linear in the message: a turn may be an imported e-mail or issue.

// A user message as the transcript draws it: its text in order, split at every attachment
// reference into `{ kind: 'text', text }`, `{ kind: 'image', name, src }` and `{ kind: 'file',
// name, href, artifact }` parts, so each attachment is drawn exactly where it was inserted. An
// image is a block of its own lines: the text next to it loses the blanks and line breaks that
// touch it, and text left with nothing is dropped. Other links, and an image still uploading
// (`blob:` URL), stay text.
export function userMessageParts(text) {
  const source = typeof text === 'string' ? text : '';
  const parts = [];
  let last = 0;
  if (source.includes('/api/')) {
    for (const ref of findAttachmentLinks(source)) {
      const attachment = attachmentFromUrl(ref.url);
      if (!attachment) continue;
      if (ref.index > last) parts.push({ kind: 'text', text: source.slice(last, ref.index) });
      const name = ref.label.replace(/\\(.)/g, '$1').trim();
      parts.push(attachment.kind === 'image'
        ? { kind: 'image', name, src: attachment.src }
        : { kind: 'file', name, href: attachment.href, artifact: attachment.artifact });
      last = ref.end;
    }
  }
  if (last < source.length) parts.push({ kind: 'text', text: source.slice(last) });
  return parts
    .map((part, i) => {
      if (part.kind !== 'text') return part;
      let value = part.text;
      if (parts[i - 1] && parts[i - 1].kind === 'image') value = value.trimStart();
      if (parts[i + 1] && parts[i + 1].kind === 'image') value = value.trimEnd();
      return { kind: 'text', text: value };
    })
    .filter(part => part.kind !== 'text' || part.text);
}

// A user message's body: its text (escaped; newlines kept by CSS) with every image and file drawn
// where its reference was. A pasted image is named `img`, and a file link may have no label: both
// get their kind's plain name, the one the composer's attachment strip shows (embed-menu.js).
// The task and project chat (task-chat.js) and the objective chat (chat-ui.js) draw user turns
// with it; the task chat then links each image to its file viewer.
export function userMessageHtml(text, { t } = {}) {
  const tr = typeof t === 'function' ? t : key => key;
  const body = userMessageParts(text).map((part) => {
    if (part.kind === 'image') {
      return imageBlockHtml({ src: part.src, alt: part.name && part.name !== 'img' ? part.name : tr('embed.image') });
    }
    if (part.kind === 'file') {
      return fileChipHtml({ href: part.href, name: part.name || tr('embed.strip.file'), artifact: part.artifact });
    }
    return esc(part.text);
  }).join('');
  return body ? `<div class="task-chat-user-text">${body}</div>` : '';
}

// An image whose upload failed leaves its `![…](blob:…)` placeholder behind: drop every one once
// no upload is pending any more. findPendingImageRefs() (attachment-markup.js) finds them.
function pendingImageSpans(source) {
  return findPendingImageRefs(source, { emptyUrl: true }).map(ref => [ref.index, ref.end]);
}
function withoutSpans(source, spans) {
  let out = '';
  let kept = 0;
  for (const [start, end] of spans) {
    out += source.slice(kept, start);
    kept = end;
  }
  return out + source.slice(kept);
}

export function stripPendingImageRefs(text) {
  if (typeof text !== 'string' || !text.includes('](blob:')) return typeof text === 'string' ? text : '';
  return withoutSpans(text, pendingImageSpans(text));
}

// (TPT9346) The same strip, carrying caret offsets through it exactly: an offset moves back by the
// placeholders removed before it, one inside a placeholder lands where that placeholder began. A
// head/tail text diff can't do this when the next reference starts with the same `![img](`.
export function stripPendingImageRefsAt(text, offsets = []) {
  const source = typeof text === 'string' ? text : '';
  const spans = pendingImageSpans(source);
  if (!spans.length) return { text: source, offsets: [...offsets] };
  const map = (pos) => {
    let removed = 0;
    for (const [start, end] of spans) {
      if (pos >= end) removed += end - start;
      else { if (pos > start) removed += pos - start; break; }
    }
    return pos - removed;
  };
  return { text: withoutSpans(source, spans), offsets: offsets.map(map) };
}

// ── Chat history picker (TPT539) ──

// The transcript entry that marks where a resumed chat continues; its text is looked up with
// t() when drawn, so it follows a language switch.
export function resumedIndicator({ provider = '', transcriptUnavailable = false } = {}) {
  return { role: 'system', kind: 'resumed', content: '', provider: provider || '', transcriptUnavailable: !!transcriptUnavailable };
}

const PROVIDER_NAMES = { claude: 'Claude', codex: 'Codex', pi: 'Pi' };

export function providerName(id) {
  return PROVIDER_NAMES[id] || String(id || '');
}

// "3 minutes ago" / "yesterday" in the project language; a date once it is over a month old.
export function relativeTime(ts, { now = Date.now(), locale = 'en' } = {}) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const seconds = Math.round((t - now) / 1000);
  const abs = Math.abs(seconds);
  const units = [['second', 60], ['minute', 3600], ['hour', 86400], ['day', 86400 * 30]];
  const div = { second: 1, minute: 60, hour: 3600, day: 86400 };
  try {
    if (abs >= 86400 * 30) return new Date(t).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    if (abs < 45) return rtf.format(0, 'second');
    for (const [unit, limit] of units) {
      if (abs < limit) return rtf.format(Math.round(seconds / div[unit]), unit);
    }
  } catch { /* no Intl support for this locale */ }
  return new Date(t).toISOString().slice(0, 10);
}

// The `/api/project/chat-history` query for one picker: a task chat lists its own task's chats,
// a project chat lists project chats. `q` searches title, keywords and excerpts on the server.
export function historyQuery({ kind, key, q = '', limit = 50 } = {}) {
  const params = new URLSearchParams();
  if (kind === 'task') params.set('taskKey', key || '');
  else params.set('kind', 'project');
  const needle = String(q || '').trim();
  if (needle) params.set('q', needle);
  params.set('limit', String(limit));
  return `/api/project/chat-history?${params.toString()}`;
}

// Inner markup of one picker row. `label(providerId, model)` names the model.
export function historyRowHtml(row, { t, label = (p, m) => m, now = Date.now(), locale = 'en' } = {}) {
  const title = row.title || row.taskKey || t('taskChat.history.untitled');
  const model = row.model ? label(row.provider, row.model) : '';
  const meta = [providerName(row.provider), model].filter(Boolean).join(' · ');
  const when = relativeTime(row.lastActivityAt, { now, locale });
  const excerpt = (row.excerpts && row.excerpts.first) || '';
  const reason = row.available ? '' : t(`taskChat.history.reason.${row.unavailableReason || 'missing'}`);
  return `<span class="task-chat-history-item-head"><span class="task-chat-history-item-title">${esc(title)}</span>`
    + (when ? `<span class="task-chat-history-item-time">${esc(when)}</span>` : '')
    + '</span>'
    + `<span class="task-chat-history-item-meta">${esc(meta)}</span>`
    + (excerpt ? `<span class="task-chat-history-item-excerpt">${esc(excerpt)}</span>` : '')
    + (reason ? `<span class="task-chat-history-item-reason">${esc(reason)}</span>` : '');
}

// Arrow-key movement inside the picker: the next/previous row from `index` (-1 = the search box),
// wrapping at neither end.
export function historyFocusIndex(index, key, count) {
  if (!count) return -1;
  if (key === 'ArrowDown') return Math.min(count - 1, index + 1);
  if (key === 'ArrowUp') return index - 1; // -1 hands focus back to the search box
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return index;
}

// ── Close dialog (TPT9583) ──
// The chat's × asks whether to end the chat's session or only collapse the window; "Remember my
// choice" saves the answer under this key, and the × applies it from then on without asking.
// Escape and a click beside the window never read it: they only collapse.

export const TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY = 'tipatask-task-chat-close-choice';
// 'terminate' ends the chat session; 'minimize' collapses the window, the session running on.
export const TASK_CHAT_CLOSE_CHOICES = Object.freeze(['terminate', 'minimize']);

// The remembered choice, else '': nothing saved, a value that is not a choice, or storage that
// cannot be read — the × asks again.
export function readCloseChoice(storage) {
  let value = null;
  try { value = storage ? storage.getItem(TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY) : null; } catch { return ''; }
  return TASK_CHAT_CLOSE_CHOICES.includes(value) ? value : '';
}

// Saves `choice`; '' (or null) forgets the saved one. Anything else is refused and nothing is
// written. True when storage took the change.
export function writeCloseChoice(storage, choice) {
  if (!storage || !(TASK_CHAT_CLOSE_CHOICES.includes(choice) || !choice)) return false;
  try {
    if (choice) storage.setItem(TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY, choice);
    else storage.removeItem(TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

// Markup of the close dialog, the window's own (never a native confirm): what each choice does,
// "Remember my choice" (ticked when it asks again over a saved choice) with how to be asked again
// (`modifier` held on the ×: Option on a Mac, else Alt), then Terminate (danger, at the start),
// Cancel and Minimize (the default — what Escape and a click beside the window do anyway).
export function closeDialogHtml({ t, remembered = '', modifier = 'Alt' } = {}) {
  const tr = typeof t === 'function' ? t : key => key;
  return '<div class="modal task-chat-close-modal" role="dialog" aria-modal="true"'
    + ' aria-labelledby="task-chat-close-title" aria-describedby="task-chat-close-message">'
    + `<h2 id="task-chat-close-title">${esc(tr('taskChat.close.title'))}</h2>`
    + `<p id="task-chat-close-message">${esc(tr('taskChat.close.message'))}</p>`
    + '<label class="task-chat-close-remember">'
    + `<input type="checkbox" class="task-chat-close-remember-box"${TASK_CHAT_CLOSE_CHOICES.includes(remembered) ? ' checked' : ''}>`
    + ` ${esc(tr('taskChat.close.remember'))}</label>`
    + `<p class="task-chat-close-hint">${esc(tr('taskChat.close.askAgainHint', { key: modifier }))}</p>`
    + '<div class="modal-buttons">'
    + `<button type="button" class="btn-confirm settings-row-btn-danger" data-close-choice="terminate">${esc(tr('taskChat.close.terminate'))}</button>`
    + `<button type="button" class="btn-cancel">${esc(tr('btn.cancel'))}</button>`
    + `<button type="button" class="btn-confirm" data-close-choice="minimize">${esc(tr('taskChat.close.minimize'))}</button>`
    + '</div></div>';
}
