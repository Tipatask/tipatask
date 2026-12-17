import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Window } from 'happy-dom';

// Pure-model coverage for the task chat window. task-chat-model.js has no DOM and no imports,
// so everything the window decides about providers, selection and transcript text — and the
// markup and answer rules of its dialog / tool / task widgets — is unit-tested here under plain
// node (widget markup is parsed with happy-dom).
const m = await import('./task-chat-model.js');
const { LOCALES } = await import('./i18n.js');
// The server builds the `task_edits` block the window strips: test against the real builder.
const { buildTaskEditNote, TASK_EDITS_RE, buildObjectiveCheckNote } = createRequire(import.meta.url)('../server/task-chat-widgets.js');

const providers = [
  { id: 'claude', label: 'Claude', available: true, defaultModel: 'sonnet', models: [{ value: 'opus' }, { value: 'sonnet' }] },
  { id: 'gemini', label: 'Gemini', available: true, defaultModel: 'pro', models: [{ value: 'pro' }] },
  { id: 'codex', label: 'Codex', available: false, reason: 'CLI not installed', models: [{ value: 'gpt-5' }] },
  { id: 'pi', label: 'Pi', available: true, models: [{ value: 'pi-large' }] },
];

test('taskChatProviders: keeps claude/codex/pi and drops gemini', () => {
  assert.deepEqual(m.taskChatProviders(providers).map(p => p.id), ['claude', 'codex', 'pi']);
  assert.deepEqual(m.taskChatProviders(null), []);
});

test('isSelectable: needs an available task-chat provider and one of its models', () => {
  assert.equal(m.isSelectable(providers, 'claude:opus'), true);
  assert.equal(m.isSelectable(providers, 'claude:haiku'), false);
  assert.equal(m.isSelectable(providers, 'gemini:pro'), false);
  assert.equal(m.isSelectable(providers, 'codex:gpt-5'), false);
  assert.equal(m.isSelectable(providers, 'claude'), false);
  assert.equal(m.isSelectable(providers, null), false);
});

test('pickSelection: server selection, then stored, then fallback', () => {
  const base = { providers, serverSelection: 'pi:pi-large', stored: 'claude:opus', fallback: 'claude:sonnet' };
  assert.equal(m.pickSelection(base), 'pi:pi-large');
  assert.equal(m.pickSelection({ ...base, serverSelection: '' }), 'claude:opus');
  assert.equal(m.pickSelection({ ...base, serverSelection: '', stored: '' }), 'claude:sonnet');
});

test('pickSelection: skips candidates task chat cannot run and falls back to the first available default', () => {
  assert.equal(
    m.pickSelection({ providers, serverSelection: 'gemini:pro', stored: 'codex:gpt-5', fallback: 'claude:gone' }),
    'claude:sonnet',
  );
  const noDefault = [{ id: 'pi', available: true, models: [{ value: 'a' }, { value: 'b' }] }];
  assert.equal(m.pickSelection({ providers: noDefault }), 'pi:a');
  assert.equal(m.pickSelection({ providers: [providers[1], providers[2]] }), '');
  assert.equal(m.pickSelection(), '');
});

// (TPT9551) The Model picker (the shared agent picker, task-board.js objectiveAgentMenu()) is fed
// the providers that list models and the agent and model its trigger names.
test('pickerChoice: the task chat providers with models, and the selection\'s agent and model', () => {
  const choice = m.pickerChoice(providers, 'claude:opus');
  assert.deepEqual(choice.offered.map(p => p.id), ['claude', 'codex', 'pi'], 'gemini is no task chat provider');
  assert.equal(choice.offered.find(p => p.id === 'codex').available, false, 'an unavailable provider stays, as a disabled row');
  assert.deepEqual([choice.agent, choice.model], ['claude', 'opus']);
  assert.deepEqual(m.pickerChoice(providers, 'pi:pi-large').agent, 'pi');
});

test('pickerChoice: with no usable selection it shows the first available provider, else the first one', () => {
  assert.deepEqual(['agent', 'model'].map(k => m.pickerChoice(providers, '')[k]), ['claude', 'sonnet'], 'its default model');
  assert.deepEqual(['agent', 'model'].map(k => m.pickerChoice(providers, 'claude:haiku')[k]), ['claude', 'sonnet'], 'a model no longer listed');
  const none = providers.map(p => ({ ...p, available: false }));
  assert.deepEqual(['agent', 'model'].map(k => m.pickerChoice(none, '')[k]), ['claude', 'sonnet'], 'nothing usable: still a picker to read the reasons in');
  assert.equal(m.pickerChoice([], ''), null, 'no provider lists a model: no picker');
  assert.equal(m.pickerChoice([{ id: 'gemini', available: true, models: [{ value: 'pro' }] }], 'gemini:pro'), null);
  assert.equal(m.pickerChoice(null, ''), null);
});

test('chatEffort: a level the agent takes, else none', () => {
  const levels = ['low', 'medium', 'high', 'max'];
  for (const agent of ['claude', 'codex', 'pi']) {
    for (const level of levels) assert.equal(m.chatEffort(`${agent}:x`, level, levels), level, `${agent} ${level}`);
    assert.equal(m.chatEffort(`${agent}:x`, null, levels), null);
    assert.equal(m.chatEffort(`${agent}:x`, undefined, levels), null);
    assert.equal(m.chatEffort(`${agent}:x`, 'turbo', levels), null, 'an unknown level is none');
  }
  assert.equal(m.chatEffort('claude:opus', 'inherit', levels), 'inherit', 'the CLI default level');
  assert.equal(m.chatEffort('codex:gpt', 'inherit', levels), 'inherit');
  assert.equal(m.chatEffort('pi:a/b', 'inherit', levels), null, 'Pi has no CLI default level to inherit');
  assert.equal(m.chatEffort('gemini:pro', 'high', levels), null, 'no task chat provider');
  assert.equal(m.chatEffort('', 'high', levels), null, 'no selection');
  assert.equal(m.chatEffort('claude:opus', 'high'), null, 'no level list: none');
});

// A Pi row whose PI_MODELS entry sets `tools: false` can plan an objective but cannot run a task
// chat; the server lists it in the pi entry's `toolLessModels`.
const toolLessPi = {
  id: 'pi', label: 'Other Model', available: true, defaultModel: 'recraft-v3',
  models: [{ value: 'recraft-v3' }, { value: 'a/b' }], toolLessModels: ['recraft-v3'],
};

test('taskChatProviders: drops the tool-less Pi models and leaves the input and other providers alone', () => {
  const list = [providers[0], toolLessPi];
  const out = m.taskChatProviders(list);
  assert.deepEqual(out.find(p => p.id === 'pi').models, [{ value: 'a/b' }]);
  assert.equal(out.find(p => p.id === 'claude'), providers[0], 'a provider with nothing to drop is passed through as is');
  assert.deepEqual(toolLessPi.models, [{ value: 'recraft-v3' }, { value: 'a/b' }], 'the objective chat list is not mutated');
  const allToolLess = m.taskChatProviders([{ ...toolLessPi, models: [{ value: 'recraft-v3' }] }]);
  assert.deepEqual(allToolLess.map(p => [p.id, p.models]), [['pi', []]], 'the pi entry stays, with no models');
});

test('task chat selection never lands on a tool-less Pi model', () => {
  const list = [providers[0], toolLessPi];
  assert.equal(m.isSelectable(list, 'pi:recraft-v3'), false);
  assert.equal(m.isSelectable(list, 'pi:a/b'), true);
  assert.equal(m.pickSelection({ providers: list, serverSelection: 'pi:recraft-v3', stored: 'pi:recraft-v3', fallback: 'pi:recraft-v3' }), 'claude:sonnet');
  assert.equal(m.pickSelection({ providers: [toolLessPi] }), 'pi:a/b', 'the pi default is tool-less: its first usable model');
  const choice = m.pickerChoice(list, 'pi:a/b');
  assert.deepEqual(choice.offered.find(p => p.id === 'pi').models, [{ value: 'a/b' }], 'the picker never offers it');
  assert.deepEqual([choice.agent, choice.model], ['pi', 'a/b']);
  const onlyToolLess = [{ ...toolLessPi, models: [{ value: 'recraft-v3' }] }];
  assert.equal(m.pickerChoice(onlyToolLess, ''), null, 'no row for a provider with nothing left');
  assert.equal(m.pickSelection({ providers: onlyToolLess }), '', 'nothing usable: the start gate reports it');
});

test('stripAskUserFence: removes a complete block and keeps the prose', () => {
  const text = 'Where should it go?\n\n```ask_user\n{"question":"Where?","options":["A","B"]}\n```';
  assert.equal(m.stripAskUserFence(text), 'Where should it go?');
});

test('stripAskUserFence: removes a block that is still streaming', () => {
  assert.equal(m.stripAskUserFence('Pick one.\n\n```ask_user\n{"question":"Wh'), 'Pick one.');
  assert.equal(m.stripAskUserFence('Pick one.\n\n```ask_user'), 'Pick one.');
});

test('stripAskUserFence: leaves other fences and plain text alone', () => {
  const code = 'Example:\n\n```json\n{"a":1}\n```\n\nDone.';
  assert.equal(m.stripAskUserFence(code), code);
  assert.equal(m.stripAskUserFence('plain'), 'plain');
  assert.equal(m.stripAskUserFence(''), '');
  assert.equal(m.stripAskUserFence(undefined), '');
});

test('stripAskUserFence: keeps text that follows a complete block', () => {
  const text = 'Before.\n\n```ask_user\n{"question":"Q","options":["A","B"]}\n```\n\nAfter.';
  assert.equal(m.stripAskUserFence(text), 'Before.\n\n\n\nAfter.');
});

const SINGLE = {
  id: 'dlg-1',
  question: 'Where should the new task go?',
  options: [{ label: 'Current sprint', description: 'Same priority as this task' }, { label: 'Backlog', description: '' }, 'Later'],
  multi: false,
};
const MULTI = { ...SINGLE, id: 'dlg-2', multi: true };

test('dialogSubmission: a single-choice dialog takes exactly one option or the free text', () => {
  assert.deepEqual(m.dialogSubmission(SINGLE, { picked: [1] }), { dialogId: 'dlg-1', selected: [1] });
  assert.deepEqual(m.dialogSubmission(SINGLE, { picked: [], other: '  Next month ' }), { dialogId: 'dlg-1', selected: [], other: 'Next month' });
  assert.equal(m.dialogSubmission(SINGLE, { picked: [] }), null);
  assert.equal(m.dialogSubmission(SINGLE, { picked: [0, 1] }), null);
  assert.equal(m.dialogSubmission(SINGLE, { picked: [0], other: 'and this' }), null);
  assert.equal(m.dialogSubmission(SINGLE, { picked: [], other: '   ' }), null);
  assert.equal(m.dialogSubmission(SINGLE, { picked: [9] }), null, 'an out-of-range index is not a pick');
  assert.equal(m.dialogSubmission(null, { picked: [0] }), null);
});

test('dialogSubmission: a multi-choice dialog takes one or more, deduplicated and sorted', () => {
  assert.deepEqual(m.dialogSubmission(MULTI, { picked: [2, 0, 2] }), { dialogId: 'dlg-2', selected: [0, 2] });
  assert.deepEqual(m.dialogSubmission(MULTI, { picked: [1], other: 'plus a note' }), { dialogId: 'dlg-2', selected: [1], other: 'plus a note' });
  assert.equal(m.dialogSubmission(MULTI, { picked: [], other: '' }), null);
});

test('dialogSubmission: the single-choice Other row alone is a valid answer once it has text', () => {
  // The window sends `other` only while the Other radio is checked; no option index goes with it.
  assert.deepEqual(m.dialogSubmission(SINGLE, { picked: [], other: 'Start in batch 20' }), { dialogId: 'dlg-1', selected: [], other: 'Start in batch 20' });
  assert.deepEqual(m.dialogSubmission(SINGLE, { picked: [2], other: '' }), { dialogId: 'dlg-1', selected: [2] });
});

test('dialogState: open on the latest finished turn once connected, waiting before and while a turn runs', () => {
  const dialog = { ...SINGLE };
  const reply = { role: 'assistant', content: 'Pick one', dialogs: [dialog] };
  const messages = [{ role: 'user', content: 'Plan it' }, reply];
  const state = (over = {}) => m.dialogState({ messages, message: reply, dialog, connected: true, running: false, ...over });
  // A reattach restores the history before its `config` frame: built `waiting`, `open` once connected.
  assert.equal(state({ connected: false }), 'waiting');
  assert.equal(state(), 'open');
  assert.equal(state({ running: true }), 'waiting');
  assert.equal(m.dialogState({ messages, message: { ...reply, streaming: true }, dialog, connected: true, running: false }), 'skipped',
    'a message that is not in the transcript is not the latest turn');
  reply.streaming = true;
  assert.equal(state(), 'waiting', 'the reply is still streaming');
  delete reply.streaming;
});

test('dialogState: a window notice after the reply keeps it open; a later turn skips it; an answer locks it', () => {
  const dialog = { ...SINGLE };
  const reply = { role: 'assistant', content: '', dialogs: [dialog] };
  const messages = [{ role: 'user', content: 'Plan it' }, reply, { role: 'system', content: 'TPT1 edited' }];
  const args = { messages, message: reply, dialog, connected: true, running: false };
  assert.equal(m.lastTurnMessage(messages), reply);
  assert.equal(m.dialogState(args), 'open');
  messages.push({ role: 'user', content: 'Never mind' });
  assert.equal(m.dialogState(args), 'skipped');
  assert.equal(m.dialogState({ ...args, dialog: { ...dialog, answer: { selected: ['Backlog'], indexes: [1], other: '' } } }), 'answered');
  assert.equal(m.lastTurnMessage([]), null);
  assert.equal(m.dialogState({ messages: [], message: null, dialog }), 'skipped');
});

test('dialogState: answering one dialog of a reply skips the others, even with no later turn', () => {
  // The answer turn is not in the transcript: when its reply fails or comes back empty, the
  // asking reply is the latest turn again, and the answer itself says the chat moved on.
  const first = { ...SINGLE };
  const second = { ...MULTI };
  const reply = { role: 'assistant', content: 'Two questions.', dialogs: [first, second] };
  const messages = [{ role: 'user', content: 'Plan it' }, reply, { role: 'system', content: 'Turn failed' }];
  const state = dialog => m.dialogState({ messages, message: reply, dialog, connected: true, running: false });
  assert.equal(state(second), 'open');
  first.answer = { selected: ['Backlog'], indexes: [1], other: '' };
  assert.equal(state(first), 'answered');
  assert.equal(state(second), 'skipped');
  delete first.answer; // an aborted answer turn re-opens its dialog, and the others with it
  assert.equal(state(first), 'open');
  assert.equal(state(second), 'open');
});

test('isDialogAnswerTurn: only the user turn the server records for a dialog answer', () => {
  assert.equal(m.isDialogAnswerTurn({ role: 'user', content: 'Answer to "Q": Backlog', dialogAnswer: { dialogId: 'dlg-1', selected: ['Backlog'] } }), true);
  assert.equal(m.isDialogAnswerTurn({ role: 'user', content: 'Backlog' }), false, 'a typed message is a turn of its own');
  assert.equal(m.isDialogAnswerTurn({ role: 'user', content: 'x', dialogAnswer: {} }), false, 'no dialog id, no answer');
  assert.equal(m.isDialogAnswerTurn({ role: 'assistant', content: 'x', dialogAnswer: { dialogId: 'dlg-1' } }), false);
  assert.equal(m.isDialogAnswerTurn(null), false);
});

test('answeredDialog: the dialog of a reply the user answered', () => {
  const answered = { ...MULTI, answer: { selected: ['Later'], indexes: [2], other: '' } };
  assert.equal(m.answeredDialog({ role: 'assistant', dialogs: [{ ...SINGLE }, answered] }), answered);
  assert.equal(m.answeredDialog({ role: 'assistant', dialogs: [{ ...SINGLE }] }), null);
  assert.equal(m.answeredDialog({ role: 'assistant', content: 'No widgets.' }), null);
  assert.equal(m.answeredDialog({ role: 'user', dialogs: [answered] }), null);
  assert.equal(m.answeredDialog(null), null);
});

test('localAnswer: the picks as the server stores them', () => {
  assert.deepEqual(m.localAnswer(MULTI, { dialogId: 'dlg-2', selected: [0, 2], other: 'plus a note' }),
    { selected: ['Current sprint', 'Later'], indexes: [0, 2], other: 'plus a note' });
  assert.deepEqual(m.localAnswer(SINGLE, { selected: [1] }), { selected: ['Backlog'], indexes: [1], other: '' });
});

const tr = key => `[${key}]`;

function parse(t, html) {
  const window = new Window();
  t.after(() => window.happyDOM.close());
  window.document.body.innerHTML = html;
  return window.document.body.firstElementChild;
}

test('dialogWidgetHtml: radios for single choice, a free-text Other row and a disabled submit', (t) => {
  const el = parse(t, m.dialogWidgetHtml(SINGLE, { t: tr, name: 'grp-1' }));
  assert.equal(el.tagName, 'FIELDSET');
  assert.ok(el.classList.contains('task-chat-widget--dialog'));
  assert.equal(el.dataset.state, 'open');
  assert.equal(el.hasAttribute('disabled'), false);
  assert.equal(el.querySelector('.task-chat-dialog-question').textContent, SINGLE.question);
  assert.equal(el.getAttribute('aria-labelledby'), el.querySelector('.task-chat-dialog-question').id);
  const toggles = [...el.querySelectorAll('.task-chat-dialog-options input[name="grp-1"]')];
  assert.deepEqual(toggles.map(i => [i.type, i.value]), [['radio', '0'], ['radio', '1'], ['radio', '2'], ['radio', 'other']]);
  assert.equal(toggles.some(i => i.hasAttribute('checked')), false);
  assert.deepEqual([...el.querySelectorAll('.task-chat-dialog-label')].map(n => n.textContent),
    ['Current sprint', 'Backlog', 'Later', '[taskChat.dialog.other]']);
  assert.equal(el.querySelectorAll('.task-chat-dialog-desc').length, 1, 'only an option with a description gets a description row');
  assert.equal(el.querySelector('.task-chat-dialog-other').type, 'text');
  assert.equal(el.querySelector('.task-chat-dialog-hint').textContent, '[taskChat.dialog.hintSingle]');
  const submit = el.querySelector('.task-chat-dialog-submit');
  assert.ok(submit.hasAttribute('disabled'));
  assert.equal(submit.hasAttribute('hidden'), false);
  assert.equal(el.querySelector('.task-chat-dialog-other').hasAttribute('hidden'), false);
  assert.ok(el.querySelector('.task-chat-dialog-other-answer').hasAttribute('hidden'), 'no answer to show yet');
});

test('dialogWidgetHtml: checkboxes for multi choice; an answered dialog is locked with its picks', (t) => {
  const answered = { ...MULTI, answer: { selected: ['Backlog'], indexes: [1], other: 'plus "this"' } };
  const el = parse(t, m.dialogWidgetHtml(answered, { t: tr, name: 'grp-2' }));
  assert.ok(el.hasAttribute('disabled'));
  assert.equal(el.dataset.state, 'answered');
  const toggles = [...el.querySelectorAll('.task-chat-dialog-options input[name="grp-2"]')];
  assert.ok(toggles.every(i => i.type === 'checkbox'));
  assert.deepEqual(toggles.filter(i => i.hasAttribute('checked')).map(i => i.value), ['1', 'other']);
  assert.equal(el.querySelector('.task-chat-dialog-other').getAttribute('value'), 'plus "this"');
  // The dialog is the answer's only rendering: the free text in full, not a one-line input.
  assert.ok(el.querySelector('.task-chat-dialog-other').hasAttribute('hidden'));
  const freeText = el.querySelector('.task-chat-dialog-other-answer');
  assert.equal(freeText.hasAttribute('hidden'), false);
  assert.equal(freeText.textContent, 'plus "this"');
  assert.equal(el.querySelector('.task-chat-dialog-state').textContent, '[taskChat.dialog.answered]');
  assert.ok(el.querySelector('.task-chat-dialog-submit').hasAttribute('hidden'));
  assert.equal(el.querySelector('.task-chat-dialog-hint').textContent, '[taskChat.dialog.hintMulti]');

  const picked = parse(t, m.dialogWidgetHtml({ ...SINGLE, answer: { selected: ['Backlog'], indexes: [1], other: '' } }, { t: tr, name: 'grp-3' }));
  assert.equal(picked.querySelector('.task-chat-dialog-other').hasAttribute('hidden'), false);
  assert.ok(picked.querySelector('.task-chat-dialog-other-answer').hasAttribute('hidden'), 'an option answer has no free text to show');
});

test('dialogWidgetHtml: escapes agent-supplied text', () => {
  const html = m.dialogWidgetHtml({ id: 'd', question: '<img src=x onerror=1>', options: [{ label: '<b>A</b>', description: '"q"' }, 'B'], multi: false }, { t: tr });
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /&lt;img src=x onerror=1&gt;/);
  assert.match(html, /&lt;b&gt;A&lt;\/b&gt;/);
  assert.equal(m.dialogWidgetHtml(null), '');
});

test('toolChipModel: KB docs, files, searches and task calls across the three providers', () => {
  const kb = m.toolChipModel({ id: '1', name: 'mcp__tipatask__get_tag_architectures', server: 'tipatask', tool: 'get_tag_architectures', status: 'done', input: { tag_names: ['tt-task-chat', 'tt-task-cards', 'tt-websocket'] } });
  assert.deepEqual([kb.kind, kb.target, kb.status, kb.expandable], ['kb', 'tt-task-chat +2', 'done', true]);
  assert.deepEqual(kb.rows, [['tag_names', 'tt-task-chat, tt-task-cards, tt-websocket']]);
  assert.equal(m.toolChipModel({ name: 'mcp__tipatask__get_tag_architecture', input: { tag_name: 'tt-api' } }).target, 'tt-api');

  const file = m.toolChipModel({ id: '2', name: 'Read', status: 'running', input: { file_path: '/Users/x/proj/src/client/task-card.js', offset: 10, limit: 40 } });
  assert.deepEqual([file.kind, file.target, file.status], ['file', '…/client/task-card.js', 'running']);
  assert.deepEqual(file.rows, [['file_path', '/Users/x/proj/src/client/task-card.js'], ['offset', '10'], ['limit', '40']]);

  const doc = m.toolChipModel({ name: 'read', input: { path: 'ai/architecture/tt-task-chat.md' } });
  assert.deepEqual([doc.kind, doc.target], ['kb', 'tt-task-chat'], 'a KB doc read as a file (Codex, Pi) is still a KB doc');

  const grep = m.toolChipModel({ name: 'mcp__tipatask-local__batch_grep_tags', server: 'tipatask-local', tool: 'batch_grep_tags', input: { tag_names: ['tt-task-chat'], symbols: ['renderCard'] } });
  assert.deepEqual([grep.kind, grep.target], ['search', 'renderCard']);
  assert.deepEqual([m.toolChipModel({ name: 'grep', input: { pattern: 'paintWidgets', path: 'src' } }).target], ['paintWidgets']);

  const update = m.toolChipModel({ name: 'mcp__tipatask__update_task', server: 'tipatask', tool: 'update_task', status: 'error', error: 'HTTP 400', input: { task_key: 'TPT5', tags: ['a'] } });
  assert.deepEqual([update.kind, update.name, update.target, update.error], ['task', 'update_task', 'TPT5', 'HTTP 400']);
  const rest = m.toolChipModel({ name: 'tipatask_api', status: 'done', input: { method: 'patch', path: '/tasks/TPT5', body: { status: 'completed' } } });
  assert.deepEqual([rest.kind, rest.target], ['task', 'PATCH /tasks/TPT5']);
  assert.deepEqual(rest.rows.at(-1), ['body', '{"status":"completed"}']);

  const bare = m.toolChipModel({ id: '9', name: 'ToolSearch', status: 'running' });
  assert.deepEqual([bare.kind, bare.name, bare.target, bare.expandable], ['other', 'ToolSearch', '', false]);
  assert.equal(m.toolChipModel(undefined).expandable, false);
});

test('toolChipHtml: an expandable chip is a button with a hidden detail block; a bare one is a label', (t) => {
  const tool = { id: 't1', name: 'mcp__tipatask__get_tag_architecture', server: 'tipatask', tool: 'get_tag_architecture', status: 'done', input: { tag_name: 'tt-<x>' } };
  const el = parse(t, m.toolChipHtml(tool, { t: tr }));
  assert.ok(el.classList.contains('task-chat-widget--tool'));
  assert.deepEqual([el.dataset.status, el.dataset.kind], ['done', 'kb']);
  const button = el.querySelector('button.task-chat-tool-chip');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.querySelector('.task-chat-tool-label').textContent, '[taskChat.tool.kind.kb]');
  assert.equal(button.querySelector('.task-chat-tool-target').textContent, 'tt-<x>');
  const detail = el.querySelector('.task-chat-tool-detail');
  assert.ok(detail.hasAttribute('hidden'));
  assert.equal(detail.querySelector('.task-chat-tool-name').textContent, 'mcp__tipatask__get_tag_architecture');
  assert.equal(detail.querySelector('dt').textContent, 'tag_name');

  const open = parse(t, m.toolChipHtml({ ...tool, status: 'error', error: 'boom' }, { t: tr, open: true }));
  assert.ok(open.classList.contains('task-chat-widget--open'));
  assert.equal(open.querySelector('button').getAttribute('aria-expanded'), 'true');
  assert.equal(open.querySelector('.task-chat-tool-detail').hasAttribute('hidden'), false);
  assert.equal(open.querySelector('.task-chat-tool-error').textContent, 'boom');
  assert.equal(open.querySelector('.task-chat-tool-status').textContent, '[taskChat.tool.status.error]');

  const bare = parse(t, m.toolChipHtml({ id: 't2', name: 'ToolSearch', status: 'running' }, { t: tr, open: true }));
  assert.equal(bare.querySelector('button'), null);
  assert.equal(bare.querySelector('.task-chat-tool-detail'), null);
  assert.equal(bare.querySelector('span.task-chat-tool-chip .task-chat-tool-label').textContent, 'ToolSearch');
});

test('collapseTaskEvents: one card per task, latest copy, created wins over updated', () => {
  const cards = m.collapseTaskEvents([
    { id: 'a', action: 'created', task: { id: 'TPT9', title: 'v1' } },
    { id: 'b', action: 'updated', task: { id: 'TPT5', title: 'other' } },
    { id: 'c', action: 'updated', task: { id: 'TPT9', title: 'v2' } },
    { id: 'd', action: 'updated' },
  ]);
  assert.deepEqual(cards.map(c => [c.id, c.action, c.task.title]), [['TPT9', 'created', 'v2'], ['TPT5', 'updated', 'other']]);
  assert.deepEqual(m.collapseTaskEvents(null), []);
});

test('hasWidgets: true when a message carries any dialog, tool or task event', () => {
  assert.equal(m.hasWidgets({ dialogs: [], tools: [], taskEvents: [] }), false);
  assert.equal(m.hasWidgets({ dialogs: [{ id: 'd' }] }), true);
  assert.equal(m.hasWidgets({ taskEvents: [{ id: 'e' }] }), true);
  assert.equal(m.hasWidgets(null), false);
});

test('stripTaskEditNote: removes exactly the block the server puts in front of a user turn', () => {
  const tricky = { id: 'TPT5', title: 'T', description: 'has ```ts\ncode\n``` and a\n```task_edits fence of its own' };
  const note = buildTaskEditNote([{ task: tricky, changed: ['description'] }]);
  assert.match(`${note}\n\nNow split it.`, TASK_EDITS_RE);
  assert.equal(m.stripTaskEditNote(`${note}\n\nNow split it.`), 'Now split it.');
  assert.equal(m.stripTaskEditNote(`${note}\n\nAnswer to "Q": A`), 'Answer to "Q": A');
  assert.equal(m.stripTaskEditNote('No note here.'), 'No note here.');
  assert.equal(m.stripTaskEditNote('Mentions ```task_edits later.'), 'Mentions ```task_edits later.');
  assert.equal(m.stripTaskEditNote(undefined), '');
});

test('(TPT9134) messageCopyText: a reply\'s markdown source without its ask_user fence', () => {
  const reply = 'Two options:\n\n```js\nconst a = 1;\n```\n\n```ask_user\n{"question":"Which?"}\n```\n';
  assert.equal(m.messageCopyText({ role: 'assistant', content: reply }), 'Two options:\n\n```js\nconst a = 1;\n```');
  assert.equal(m.messageCopyText({ role: 'assistant', content: 'Still typing\n\n```ask_user\n{"quest' }), 'Still typing',
    'a fence still streaming goes too');
  assert.equal(m.messageCopyText({ role: 'assistant', content: '\n\n    indented code\nrest  \n\n' }), '    indented code\nrest',
    'blank lines around the text go, the first line keeps its indent');
  assert.equal(m.messageCopyText({ role: 'assistant', content: '```ask_user\n{"question":"Which?"}\n```' }), '',
    'a reply that is only a dialog has nothing to copy');
});

test('(TPT9134) messageCopyText: a user turn without its task_edits note, attachment references kept; notices give nothing', () => {
  const note = buildTaskEditNote([{ task: { id: 'TPT5', title: 'T' }, changed: ['title'] }]);
  assert.equal(m.messageCopyText({ role: 'user', content: `${note}\n\nAnd rename it.` }), 'And rename it.');
  const withImage = 'See this:\n![img](https://h/api/projects/2/images/9)';
  assert.equal(m.messageCopyText({ role: 'user', content: withImage }), withImage);
  assert.equal(m.messageCopyText({ role: 'system', content: 'The connection to this chat was lost.' }), '');
  assert.equal(m.messageCopyText({ role: 'system', kind: 'resumed', content: '' }), '');
  assert.equal(m.messageCopyText(null), '');
  assert.equal(m.messageCopyText({ role: 'assistant' }), '');
});

test('(TPT9296) messageCopyText: streamed, restored and resumed turns all give their whole text, never an empty string', () => {
  const reply = 'Here is the fix:\n\n```js\nconst a = 1;\n```\n\nDone.';
  const dialogFence = '\n\n```ask_user\n{"question":"Which?","options":["A","B"]}\n```\n';

  // Streamed: the window's own reply record, grown by `data` frames, closed by `objective-result`
  // (finishStreaming() keeps the final text and clears `streaming`).
  const streamed = { role: 'assistant', content: '', streaming: true, dialogs: [], tools: [], taskEvents: [] };
  for (const chunk of ['Here is the fix:\n\n```js\n', 'const a = 1;\n```\n', '\nDone.']) streamed.content += chunk;
  assert.equal(m.messageCopyText(streamed), reply, 'the text so far, while it streams');
  streamed.content = `${reply}${dialogFence}`;
  streamed.streaming = false;
  streamed.dialogs.push({ id: 'd1', question: 'Which?', options: ['A', 'B'] });
  assert.equal(m.messageCopyText(streamed), reply, 'finished, without the dialog fence');

  // Restored: a reattach (`chat-history-reset`) replays the server's history through visibleHistory().
  const note = buildTaskEditNote([{ task: { id: 'TPT5', title: 'T' }, changed: ['title'] }]);
  const restored = m.visibleHistory([
    { role: 'user', content: 'task JSON and the opening ask', seed: true },
    { role: 'assistant', content: 'Opening reply' },
    { role: 'user', content: `${note}\n\nAnd rename it.` },
    { role: 'assistant', content: `${reply}${dialogFence}`, dialogs: [{ id: 'd1', question: 'Which?', options: ['A', 'B'] }] },
  ]);
  assert.deepEqual(restored.map(turn => m.messageCopyText(turn)), ['Opening reply', 'And rename it.', reply]);

  // Resumed: `chat-history-resumed` and any later reattach carry the provider's read-back turns
  // (`restored: true`), then the hidden resume marker, then the turns of the resumed chat.
  const resumed = m.visibleHistory([
    { role: 'user', content: 'What was the codeword?', restored: true },
    { role: 'assistant', content: 'The codeword is **TEAL**.\n\n```sh\necho TEAL\n```', restored: true },
    { role: 'user', content: '', seed: true, resumed: true, provider: 'claude' },
    { role: 'user', content: 'Thanks' },
    { role: 'assistant', content: 'Any time.' },
  ]);
  const turns = resumed.filter(turn => turn.role === 'user' || turn.role === 'assistant');
  assert.deepEqual(turns.map(turn => m.messageCopyText(turn)),
    ['What was the codeword?', 'The codeword is **TEAL**.\n\n```sh\necho TEAL\n```', 'Thanks', 'Any time.']);
  assert.deepEqual(turns.map(turn => !!turn.restored), [true, true, false, false]);
  // The resumed-session line is a notice: no Copy button, nothing to copy.
  assert.equal(m.messageCopyText(resumed.find(turn => turn.kind === 'resumed')), '');

  for (const turn of [streamed, ...restored, ...turns]) assert.ok(m.messageCopyText(turn).length > 0, turn.content);
});

test('visibleHistory: a dialog answer turn is left out; a typed user turn stays and loses its task_edits block', () => {
  const note = buildTaskEditNote([{ task: { id: 'TPT5', title: 'T' }, changed: ['title'] }]);
  const asked = { id: 'dlg-1', answer: { selected: ['Backlog'], indexes: [1], other: 'soon' } };
  const history = m.visibleHistory([
    { role: 'user', content: 'seed', seed: true },
    { role: 'assistant', content: 'Which?', dialogs: [asked] },
    { role: 'user', content: `${note}\n\nAnswer to "Which?": Backlog; Other: soon`, dialogAnswer: { dialogId: 'dlg-1', selected: ['Backlog'], indexes: [1], other: 'soon' }, taskEdits: [{ taskKey: 'TPT5', changed: ['title'] }] },
    { role: 'assistant', content: 'Ok.' },
    { role: 'user', content: `${note}\n\nAnd rename it.` },
  ]);
  assert.deepEqual(history.map(h => [h.role, h.content]), [
    ['assistant', 'Which?'],
    ['assistant', 'Ok.'],
    ['user', 'And rename it.'],
  ], 'the answer shows only as the dialog it answered');
  assert.deepEqual(history[0].dialogs, [asked], 'which keeps the server\'s answer');
  assert.ok(history.every(h => !('dialogAnswer' in h)));
});

test('every taskChat.* string the widget markup uses exists in both locales', () => {
  const source = readFileSync(new URL('./task-chat-model.js', import.meta.url), 'utf8');
  const keys = new Set([...source.matchAll(/'(taskChat\.[A-Za-z.]+)'/g)].map(match => match[1]));
  for (const status of ['running', 'done', 'error']) keys.add(`taskChat.tool.status.${status}`);
  assert.ok(keys.size >= 10, 'found the widget strings');
  for (const key of keys) {
    assert.ok(key in LOCALES.en, `en has ${key}`);
    assert.ok(key in LOCALES.uk, `uk has ${key}`);
  }
});

test('visibleHistory: the objective check\'s hidden turn is left out, flagged or read back from a transcript', () => {
  const note = buildObjectiveCheckNote([{ id: 'TPT10', title: 'A' }, { id: 'TPT11', title: 'B' }], { create: 'C', link: 'L' });
  const flagged = { role: 'user', content: note, objectiveCheck: { keys: ['TPT10', 'TPT11'] } };
  const readBack = { role: 'user', content: note };
  assert.equal(m.isObjectiveCheckTurn(flagged), true);
  assert.equal(m.isObjectiveCheckTurn(readBack), true, 'a resumed chat\'s read-back carries only the text');
  assert.equal(m.isObjectiveCheckTurn({ role: 'assistant', content: note }), false);
  assert.equal(m.isObjectiveCheckTurn({ role: 'user', content: 'Group them under one objective.' }), false);
  assert.equal(m.isObjectiveCheckTurn(null), false);
  const history = m.visibleHistory([
    { role: 'user', content: 'seed', seed: true },
    { role: 'assistant', content: 'Created TPT10 and TPT11.' },
    flagged,
    { role: 'assistant', content: 'Put both under TPT12.' },
    readBack,
    { role: 'assistant', content: 'They stay separate.' },
    { role: 'user', content: 'Thanks.' },
  ]);
  assert.deepEqual(history.map(h => [h.role, h.content]), [
    ['assistant', 'Created TPT10 and TPT11.'],
    ['assistant', 'Put both under TPT12.'],
    ['assistant', 'They stay separate.'],
    ['user', 'Thanks.'],
  ], 'the agent\'s reply to the check stays, as its own turn');
});

test('visibleHistory: hides the generated seed and carries the widget arrays', () => {
  const history = m.visibleHistory([
    { role: 'user', content: '{"id":"TPT1"}\n\nRead the task above…', seed: true },
    { role: 'assistant', content: 'This task is about X.', dialogs: [{ id: 'dlg-1' }], tools: [{ id: 't1' }], taskEvents: [] },
    { role: 'user', content: 'Split it.' },
    { role: 'assistant', content: 'Done.' },
  ]);
  assert.deepEqual(history.map(h => [h.role, h.content]), [
    ['assistant', 'This task is about X.'],
    ['user', 'Split it.'],
    ['assistant', 'Done.'],
  ]);
  assert.deepEqual(history[0].dialogs, [{ id: 'dlg-1' }]);
  assert.deepEqual(history[0].tools, [{ id: 't1' }]);
  assert.deepEqual(history[2].dialogs, []);
  assert.deepEqual(m.visibleHistory(undefined), []);
});

// ── (TPT9383) Reply segments ──

const NOTE = "I'll check how the wizard saves preset selections and how the planner and task agents read them.";
const ANSWER = 'Yes. The wizard sends `projectPresets` through the existing `POST /api/projects` endpoint.';
const chip = (id, at, extra = {}) => ({ id, name: `mcp__tipatask__${id}`, server: 'tipatask', tool: id, status: 'done', at, ...extra });
// Blocks as [kind, text or tool ids, step] — what the window draws, in order.
const layout = message => m.replyBlocks(message).map(b => [b.kind, b.kind === 'tools' ? b.tools.map(t => t.id) : b.text, b.step]);

test('(TPT9383) replyBlocks: the note, the chips of the calls after it, then the answer', () => {
  const reply = { role: 'assistant', content: `${NOTE}\n\n${ANSWER}`, breaks: [NOTE.length], tools: [chip('list_system_tags', NOTE.length), chip('get_tag_architecture', NOTE.length)] };
  assert.deepEqual(layout(reply), [
    ['note', NOTE, true],
    ['tools', ['list_system_tags', 'get_tag_architecture'], true],
    ['answer', ANSWER, false],
  ]);
  assert.equal(m.replyAnswer(reply), ANSWER);
  assert.equal(m.messageCopyText(reply), ANSWER, 'Copy takes the final answer only');
  assert.equal(m.replyHasNotes(reply), true);
  assert.deepEqual(m.replyBlocks(reply).map(b => b.key), [`note:0`, 'tools:list_system_tags', 'answer']);
});

test('(TPT9383) replyBlocks: a reply with no boundary is one answer, as before', () => {
  assert.deepEqual(layout({ role: 'assistant', content: 'Just text.' }), [['answer', 'Just text.', false]]);
  assert.deepEqual(layout({ role: 'assistant', content: 'Read it.', tools: [{ id: 'old', name: 'Read', status: 'done' }] }),
    [['answer', 'Read it.', false], ['tools', ['old'], false]], 'a call with no `at` goes after the text');
  assert.deepEqual(layout({ role: 'assistant', content: '' }), [['answer', '', false]], 'always one answer block');
  assert.deepEqual(layout(null), [['answer', '', false]]);
  assert.equal(m.replyHasNotes({ role: 'assistant', content: 'Just text.' }), false);
});

test('(TPT9383) replyBlocks while streaming: a closed run is a note, the open run is the answer, even empty', () => {
  const streaming = { role: 'assistant', streaming: true, content: NOTE, breaks: [NOTE.length], tools: [chip('get_task', NOTE.length, { status: 'running' })] };
  assert.deepEqual(layout(streaming), [['note', NOTE, true], ['tools', ['get_task'], true], ['answer', '', false]]);
  streaming.content += '\n\nYes';
  assert.deepEqual(layout(streaming), [['note', NOTE, true], ['tools', ['get_task'], true], ['answer', 'Yes', false]]);
  // The turn ends with the call: its last text is the answer, the chips after it.
  const done = { role: 'assistant', content: 'Renaming it.', breaks: [12], tools: [chip('update_task', 12)] };
  assert.deepEqual(layout(done), [['answer', 'Renaming it.', false], ['tools', ['update_task'], false]]);
  assert.equal(m.replyHasNotes(done), false);
});

test('(TPT9383) replyBlocks: calls before any text come first; calls with no text between share a group', () => {
  assert.deepEqual(layout({ role: 'assistant', content: ANSWER, tools: [chip('a', 0), chip('b', 0)] }),
    [['tools', ['a', 'b'], true], ['answer', ANSWER, false]]);
  // A run of blank lines is no block: the chips around it read as one group.
  const content = `${NOTE}\n\n\n\n${ANSWER}`;
  const blank = NOTE.length + 2;
  assert.deepEqual(layout({ role: 'assistant', content, breaks: [NOTE.length, blank], tools: [chip('a', NOTE.length), chip('b', blank)] }),
    [['note', NOTE, true], ['tools', ['a', 'b'], true], ['answer', ANSWER, false]]);
  // Two notes, then the answer.
  const two = `One.\n\nTwo.\n\n${ANSWER}`;
  assert.deepEqual(layout({ role: 'assistant', content: two, breaks: [4, 10], tools: [chip('a', 4), chip('b', 10)] }),
    [['note', 'One.', true], ['tools', ['a'], true], ['note', 'Two.', true], ['tools', ['b'], true], ['answer', ANSWER, false]]);
});

test('(TPT9383) replyBlocks: the ask_user fence leaves the answer; boundaries past the text are pulled back', () => {
  const asked = { role: 'assistant', content: `${NOTE}\n\nPick one.\n\n\`\`\`ask_user\n{"question":"Which?"}\n\`\`\`\n`, breaks: [NOTE.length], tools: [chip('a', NOTE.length)] };
  assert.deepEqual(layout(asked), [['note', NOTE, true], ['tools', ['a'], true], ['answer', 'Pick one.', false]]);
  assert.deepEqual(layout({ role: 'assistant', content: 'Short.', breaks: [99], tools: [chip('a', 99)] }),
    [['answer', 'Short.', false], ['tools', ['a'], false]]);
  assert.deepEqual(m.segmentBreaks([30, 'x', 0, -2, 30, 12, 1.5], 20), [12, 20]);
  assert.deepEqual(m.withBreak([12], 30), [12, 30]);
  assert.deepEqual(m.withBreak([12, 30], 30), [12, 30], 'a replayed boundary adds nothing');
  assert.deepEqual(m.withBreak(undefined, 0), []);
});

test('(TPT9383) visibleHistory keeps the boundaries: reopen and resume split a reply as it streamed', () => {
  const tools = [chip('list_system_tags', NOTE.length), chip('get_tag_architecture', NOTE.length, { status: 'error' })];
  const reopened = m.visibleHistory([
    { role: 'user', content: 'seed', seed: true },
    { role: 'user', content: 'Does the API take preset selections?', breaks: [3] },
    { role: 'assistant', content: `${NOTE}\n\n${ANSWER}`, breaks: [NOTE.length, 'bad'], tools },
  ]);
  assert.deepEqual(reopened[0].breaks, [], 'a user turn has none');
  assert.deepEqual(reopened[1].breaks, [NOTE.length]);
  assert.deepEqual(layout(reopened[1]), [
    ['note', NOTE, true],
    ['tools', ['list_system_tags', 'get_tag_architecture'], true],
    ['answer', ANSWER, false],
  ]);
  assert.equal(m.messageCopyText(reopened[1]), ANSWER);

  // Resumed from the provider's own session: the read-back keeps the boundary, not the calls.
  const resumed = m.visibleHistory([
    { role: 'user', content: 'Does the API take preset selections?', restored: true },
    { role: 'assistant', content: `${NOTE}\n\n${ANSWER}`, breaks: [NOTE.length], restored: true },
    { role: 'user', content: '', seed: true, resumed: true, provider: 'codex' },
  ]);
  assert.deepEqual(layout(resumed[1]), [['note', NOTE, true], ['answer', ANSWER, false]]);
  assert.equal(m.messageCopyText(resumed[1]), ANSWER);
  // A stored reply from before boundaries existed reads as one answer.
  assert.deepEqual(layout(m.visibleHistory([{ role: 'assistant', content: 'Old reply.' }])[0]), [['answer', 'Old reply.', false]]);
});

test('upsertById: replaces a re-sent record in place and appends a new one', () => {
  const list = [{ id: 'a', status: 'running' }];
  m.upsertById(list, { id: 'a', status: 'done' });
  m.upsertById(list, { id: 'b', status: 'running' });
  m.upsertById(list, { status: 'no id' });
  assert.deepEqual(list, [{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }]);
});

test('shortToolName: strips the mcp server prefix', () => {
  assert.equal(m.shortToolName('mcp__tipatask__update_task'), 'update_task');
  assert.equal(m.shortToolName('tipatask_api'), 'tipatask_api');
  assert.equal(m.shortToolName(undefined), '');
});

// ── Attachments (TPT473) ──

const IMG = 'http://127.0.0.1:4454/api/projects/2/images/41';
const PDF = 'https://web.tipatask.com/api/projects/2/files/7';

test('(TPT9411) userMessageParts: every image and file stays where it was inserted', () => {
  assert.deepEqual(m.userMessageParts(`Look at this ![img](${IMG}) and [spec.pdf](${PDF}) here`), [
    { kind: 'text', text: 'Look at this' },
    { kind: 'image', name: 'img', src: '/api/images/2/41' },
    { kind: 'text', text: 'and ' },
    { kind: 'file', name: 'spec.pdf', href: '/api/files/2/7', artifact: false },
    { kind: 'text', text: ' here' },
  ]);
  // Two images in a row, one opening the message: each in place, nothing merged or dropped.
  assert.deepEqual(m.userMessageParts(`![img](${IMG})![shot](/api/projects/3/images/9)\nwhy?`), [
    { kind: 'image', name: 'img', src: '/api/images/2/41' },
    { kind: 'image', name: 'shot', src: '/api/images/3/9' },
    { kind: 'text', text: 'why?' },
  ]);
  // A link to an uploaded image is an image; image syntax naming an uploaded file is a file. A
  // line anchor stays on the file's address, an artifact revision is marked, `\]` escapes read.
  assert.deepEqual(m.userMessageParts('[chart](/api/images/2/5) ![a.pdf](/api/projects/2/files/8#L3) [r \\[1\\] · r2](/api/projects/2/files/artifacts/4/revisions/2/content)'), [
    { kind: 'image', name: 'chart', src: '/api/images/2/5' },
    { kind: 'file', name: 'a.pdf', href: '/api/files/2/8#L3', artifact: false },
    { kind: 'text', text: ' ' },
    { kind: 'file', name: 'r [1] · r2', href: '/api/projects/2/files/artifacts/4/revisions/2/content', artifact: true },
  ]);
});

test('(TPT9411) userMessageParts: an image takes the blanks and line breaks next to it; a file keeps them', () => {
  const parts = m.userMessageParts(`one\n\n![img](${IMG})\n\n\ntwo   \n[spec.pdf](${PDF})\nthree`);
  assert.deepEqual(parts.map(p => (p.kind === 'text' ? p.text : p.kind)), ['one', 'image', 'two   \n', 'file', '\nthree']);
  // Text that held nothing but the blanks around an image is gone.
  assert.deepEqual(m.userMessageParts(`a  \n\n\n![img](${IMG})  \n `).map(p => p.kind), ['text', 'image']);
});

test('(TPT9279) userMessageParts: other links and an uploading blob stay text; no text gives no parts', () => {
  const plain = 'see [docs](https://example.com/api/projects/x) and ![img](blob:http://x/1)';
  assert.deepEqual(m.userMessageParts(plain), [{ kind: 'text', text: plain }]);
  assert.deepEqual(m.userMessageParts('no refs'), [{ kind: 'text', text: 'no refs' }]);
  assert.deepEqual(m.userMessageParts(null), []);
  assert.deepEqual(m.userMessageParts(''), []);
});

// The text row of a userMessageHtml() render, as [node kind, content] pairs in document order.
function userTextNodes(html) {
  const doc = new Window().document;
  doc.body.innerHTML = html;
  const row = doc.querySelector('.task-chat-user-text');
  const describe = (n) => {
    if (n.nodeType === 3) return ['text', n.textContent];
    if (n.classList.contains('md-image')) return ['image', n.querySelector('img').getAttribute('src')];
    return [n.className, n.getAttribute('href')];
  };
  return { doc, row, nodes: row ? [...row.childNodes].map(describe) : [] };
}

test('(TPT9411) userMessageHtml: one image and one file show inline — the image a block of its own lines, the file a chip in the text', () => {
  const tr = key => LOCALES.en[key] || key;
  const { doc, nodes } = userTextNodes(m.userMessageHtml(`Before ![img](${IMG}) after [spec.pdf](${PDF}) end`, { t: tr }));
  assert.deepEqual(nodes, [
    ['text', 'Before'],
    ['image', '/api/images/2/41'],
    ['text', 'after '],
    ['file-attachment-link', '/api/files/2/7'],
    ['text', ' end'],
  ]);
  const img = doc.querySelector('.md-image > img');
  assert.equal(img.getAttribute('alt'), LOCALES.en['embed.image'], 'a pasted image is named plainly');
  assert.equal(img.getAttribute('loading'), 'lazy');
  const chip = doc.querySelector('a.file-attachment-link');
  assert.equal(chip.querySelector('.file-attachment-name').textContent, 'spec.pdf');
  assert.equal(chip.querySelector('.file-attachment-icon').textContent, '', 'the icon is drawn by CSS');
  assert.equal(chip.getAttribute('title'), 'spec.pdf');
  assert.equal(chip.hasAttribute('download'), false);
  // An image's own name is its alt text; a file link with no label gets the strip's plain name.
  assert.equal(userTextNodes(m.userMessageHtml(`![chart.png](${IMG})`)).doc.querySelector('img').getAttribute('alt'), 'chart.png');
  assert.equal(userTextNodes(m.userMessageHtml(`[](${PDF})`, { t: tr })).doc.querySelector('.file-attachment-name').textContent, LOCALES.en['embed.strip.file']);
});

test('(TPT9411) userMessageHtml: the same markup rendered Markdown gives descriptions and comments', async () => {
  const markup = await import('./attachment-markup.js');
  const html = m.userMessageHtml(`a ![shot](${IMG}) b [spec.pdf](${PDF}) c [s · r2](/api/projects/2/files/artifacts/4/revisions/2/content)`);
  assert.ok(html.includes(markup.imageBlockHtml({ src: '/api/images/2/41', alt: 'shot' })));
  assert.ok(html.includes(markup.fileChipHtml({ href: '/api/files/2/7', name: 'spec.pdf' })));
  assert.ok(html.includes(markup.fileChipHtml({ href: '/api/projects/2/files/artifacts/4/revisions/2/content', name: 's · r2', artifact: true })));
  assert.match(html, /<a class="file-attachment-link" href="\/api\/projects\/2\/files\/artifacts\/4\/revisions\/2\/content" title="s · r2" download>/,
    'an artifact downloads in its window');
});

test('(TPT9279) userMessageHtml: escaped text; names escaped; plain text alone', () => {
  const html = m.userMessageHtml(`<b>hi</b>\n![x" onerror="alert(1)](${IMG}) [r&d.pdf](${PDF})`);
  const { doc, row, nodes } = userTextNodes(html);
  assert.equal(doc.querySelector('b'), null);
  assert.deepEqual(nodes.map(([kind]) => kind), ['text', 'image', 'file-attachment-link']);
  assert.equal(row.firstChild.textContent, '<b>hi</b>');
  assert.equal(doc.querySelector('img').getAttribute('alt'), 'x" onerror="alert(1)');
  assert.equal(doc.querySelector('img').getAttribute('onerror'), null);
  assert.equal(doc.querySelector('.file-attachment-name').textContent, 'r&d.pdf');
  assert.equal(m.userMessageHtml('a < b'), '<div class="task-chat-user-text">a &lt; b</div>');
  assert.equal(m.userMessageHtml(''), '');
  assert.equal(doc.querySelector('.task-chat-attachments'), null, 'files are no longer a strip below the text');
});

test('(TPT9279) messageCopyText: a turn drawn with its attachments copies its original references', () => {
  const content = `Before ![img](${IMG}) after [spec.pdf](${PDF})`;
  assert.equal(m.messageCopyText({ role: 'user', content }), content);
  assert.match(m.userMessageHtml(content), /class="md-image"/, 'while the transcript draws the image');
});

test('stripPendingImageRefs: drops blob placeholders and keeps uploaded refs', () => {
  assert.equal(m.stripPendingImageRefs(`a![img](blob:http://x/1)b![img](${IMG})`), `ab![img](${IMG})`);
  assert.equal(m.stripPendingImageRefs('plain'), 'plain');
  assert.equal(m.stripPendingImageRefs(undefined), '');
});

test('(TPT9346) stripPendingImageRefsAt: carries offsets exactly, even before a same-prefix reference', () => {
  const blob = '![img](blob:http://x/1)';
  // The caret right after a failed placeholder that a real image follows: a head/tail diff would
  // put it 7 characters into the next `![img](`.
  const text = `ab${blob}![img](${IMG})c`;
  const after = 2 + blob.length;
  assert.deepEqual(m.stripPendingImageRefsAt(text, [after, after]), { text: `ab![img](${IMG})c`, offsets: [2, 2] });
  // Before, inside and after placeholders; two of them.
  const two = `x${blob}y${blob}z`;
  assert.deepEqual(m.stripPendingImageRefsAt(two, [0, 1, 5, 1 + blob.length + 1, two.length]).offsets, [0, 1, 1, 2, 3]);
  assert.deepEqual(m.stripPendingImageRefsAt('plain', [3]), { text: 'plain', offsets: [3] });
  assert.deepEqual(m.stripPendingImageRefsAt(undefined), { text: '', offsets: [] });
});

// ── (TPT539) history picker ──
test('(TPT539) visibleHistory shows restored turns and turns the resume marker into the indicator', async () => {
  const { visibleHistory } = await import('./task-chat-model.js');
  const shown = visibleHistory([
    { role: 'assistant', content: 'Earlier reply', restored: true },
    { role: 'user', content: '', seed: true, resumed: true, historyId: 'h', provider: 'codex', transcriptUnavailable: false },
    { role: 'user', content: 'New question' },
  ]);
  assert.equal(shown.length, 3);
  assert.equal(shown[0].restored, true);
  assert.equal(shown[0].content, 'Earlier reply');
  assert.deepEqual(shown[1], { role: 'system', kind: 'resumed', content: '', provider: 'codex', transcriptUnavailable: false });
  assert.equal(shown[2].restored, undefined);
  assert.equal(visibleHistory([{ role: 'user', content: 'SEED', seed: true }]).length, 0, 'a plain seed stays hidden');
});

test('(TPT539) historyQuery scopes a task chat to its task and a project chat to project chats', async () => {
  const { historyQuery } = await import('./task-chat-model.js');
  assert.equal(historyQuery({ kind: 'task', key: 'TPT1' }), '/api/project/chat-history?taskKey=TPT1&limit=50');
  assert.equal(historyQuery({ kind: 'project', key: '2', q: '  flamingo plan ' }), '/api/project/chat-history?kind=project&q=flamingo+plan&limit=50');
});

test('(TPT539) historyRowHtml shows title, provider/model, time and first excerpt, escaped; unavailable rows give the reason', async () => {
  const { historyRowHtml, relativeTime } = await import('./task-chat-model.js');
  const t = (key) => `«${key}»`;
  const now = Date.UTC(2026, 9, 6, 12, 0, 0);
  const row = {
    historyId: 'h1', title: 'Fix <login>', provider: 'claude', model: 'opus', lastActivityAt: now - 3 * 60 * 1000,
    available: true, excerpts: { first: 'Why does <b>it</b> fail?', latest: 'x' },
  };
  const html = historyRowHtml(row, { t, label: (p, m) => `${m.toUpperCase()}`, now, locale: 'en' });
  assert.match(html, /Fix &lt;login&gt;/);
  assert.match(html, /Claude · OPUS/);
  assert.match(html, /3 minutes ago/);
  assert.match(html, /Why does &lt;b&gt;it&lt;\/b&gt; fail\?/);
  assert.doesNotMatch(html, /reason/);
  const gone = historyRowHtml({ ...row, title: '', taskKey: 'TPT9', available: false, unavailableReason: 'checkout', excerpts: {} }, { t, now });
  assert.match(gone, /TPT9/);
  assert.match(gone, /«taskChat\.history\.reason\.checkout»/);
  assert.doesNotMatch(gone, /excerpt/);
  assert.match(historyRowHtml({ ...row, title: '' }, { t, now }), /«taskChat\.history\.untitled»/);
  assert.equal(relativeTime(now - 2 * 86400 * 1000, { now, locale: 'uk' }), 'позавчора');
  assert.match(relativeTime(now - 90 * 86400 * 1000, { now, locale: 'en' }), /2026/);
  assert.equal(relativeTime(0, { now }), '');
});

test('(TPT539) historyFocusIndex moves through rows and hands ArrowUp at the top back to the search box', async () => {
  const { historyFocusIndex } = await import('./task-chat-model.js');
  assert.equal(historyFocusIndex(-1, 'ArrowDown', 3), 0);
  assert.equal(historyFocusIndex(2, 'ArrowDown', 3), 2);
  assert.equal(historyFocusIndex(0, 'ArrowUp', 3), -1);
  assert.equal(historyFocusIndex(1, 'End', 3), 2);
  assert.equal(historyFocusIndex(2, 'Home', 3), 0);
  assert.equal(historyFocusIndex(0, 'ArrowDown', 0), -1);
});

// ── (TPT9268/TPT9271) Card Discuss button ──

test('the chat window owns the sticky model key; the card Discuss button has no menu and no model state', () => {
  assert.equal(m.TASK_CHAT_MODEL_STORAGE_KEY, 'tipatask-task-chat-model');
  const chat = readFileSync(new URL('./task-chat.js', import.meta.url), 'utf8');
  assert.match(chat, /const MODEL_STORAGE_KEY = TASK_CHAT_MODEL_STORAGE_KEY;/);
  const discuss = readFileSync(new URL('./card-discuss.js', import.meta.url), 'utf8');
  assert.doesNotMatch(discuss, /localStorage|role', 'menu'|aria-haspopup|discussMenu/, 'a plain action, not a model menu');
  for (const name of ['discussMenuGroups', 'hasDiscussChoice', 'discussMenuHtml', 'discussMenuStep']) {
    assert.equal(m[name], undefined, `${name} is gone`);
  }
});

test('i18n: the Discuss strings exist in every locale with their placeholders', () => {
  for (const [locale, table] of Object.entries(LOCALES)) {
    for (const k of ['card.discuss', 'tooltip.discuss', 'taskChat.start.launchUnavailable']) {
      assert.ok(typeof table[k] === 'string' && table[k].trim(), `${locale}.${k}`);
    }
    for (const k of ['card.discussMenu', 'card.discussMenuTitle', 'card.discussLoading']) {
      assert.equal(table[k], undefined, `${locale}.${k} went with the card menu`);
    }
    assert.ok(table['taskChat.start.launchUnavailable'].includes('{model}'), `${locale}.taskChat.start.launchUnavailable keeps {model}`);
  }
});

test('fileRefFromHref recognizes project files, attachments and pinned revisions', () => {
  assert.deepEqual(m.fileRefFromHref('./reports/My%20file.sql#L209'), { path: 'reports/My file.sql', line: 209, endLine: 209 });
  assert.deepEqual(m.fileRefFromHref('LICENSE'), { path: 'LICENSE', line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref(PDF + '#L8'), { href: '/api/files/2/7', line: 8, endLine: 8 });
  assert.deepEqual(m.fileRefFromHref('/api/images/2/41'), { href: '/api/images/2/41', line: null, endLine: null });
  const artifact = '/api/projects/2/files/artifacts/12/revisions/3/content';
  assert.deepEqual(m.fileRefFromHref('reports/brief.pdf'), { path: 'reports/brief.pdf', line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref('/api/projects/2/files/7'), { href: '/api/files/2/7', line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref('/api/files/2/7'), { href: '/api/files/2/7', line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref('https://web.tipatask.com/api/projects/2/images/41'), { href: '/api/images/2/41', line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref('https://web.tipatask.com' + artifact), { href: artifact, line: null, endLine: null });
  assert.deepEqual(m.fileRefFromHref(artifact), { href: artifact, line: null, endLine: null });
  for (const ordinary of ['https://example.com/docs.md#L2', '//example.com/file.pdf', 'mailto:a@b.com',
    '#task-1', '?page=2', '/tasks', '../outside', 'x/%2E%2E/y', 'C:/data.txt', 'a%00', '%zz', 'file:///a']) {
    assert.equal(m.fileRefFromHref(ordinary), null, ordinary);
  }
});

test('(TPT9670) fileRefFromHref reads a line range: #L12-L20 and #L12-20, either way round', () => {
  assert.deepEqual(m.fileRefFromHref('reports/check.sql#L12-L20'), { path: 'reports/check.sql', line: 12, endLine: 20 });
  assert.deepEqual(m.fileRefFromHref('reports/check.sql#L12-20'), { path: 'reports/check.sql', line: 12, endLine: 20 });
  assert.deepEqual(m.fileRefFromHref('reports/check.sql#L20-L12'), { path: 'reports/check.sql', line: 12, endLine: 20 }, 'a reversed range');
  assert.deepEqual(m.fileRefFromHref('reports/check.sql#L7-L7'), { path: 'reports/check.sql', line: 7, endLine: 7 });
  assert.deepEqual(m.fileRefFromHref('reports/check.sql#L12'), { path: 'reports/check.sql', line: 12, endLine: 12 }, 'one line still parses');
  assert.deepEqual(m.fileRefFromHref(PDF + '#L3-L9'), { href: '/api/files/2/7', line: 3, endLine: 9 });
  const artifact = '/api/projects/2/files/artifacts/12/revisions/3/content';
  assert.deepEqual(m.fileRefFromHref(artifact + '#L4-6'), { href: artifact, line: 4, endLine: 6 });
  // A malformed anchor leaves the link an ordinary one, as #L0 always did.
  for (const ordinary of ['a.sql#L0', 'a.sql#L12-', 'a.sql#L12-L0', 'a.sql#L0-L3', 'a.sql#L12-L20-L30', 'a.sql#L12-LL20',
    'a.sql#L12--20', 'a.sql#L12-L', 'a.sql#l12-l20', 'a.sql#L12_L20', 'a.sql#L99999999999999999999-L1']) {
    assert.equal(m.fileRefFromHref(ordinary), null, ordinary);
  }
});

test('user-turn readers: a message built to stall the attachment or pending-image search is read in linear time', () => {
  // The patterns these readers replaced read the rest of the message again from every "[" or
  // "![": about two minutes on each of these, on every render of the chat. The readers take a
  // few milliseconds. The budget sits far from both.
  const links = `/api/${'['.repeat(450000)}`;
  const pending = `${'!['.repeat(350000)}](blob:x`;
  const started = process.hrtime.bigint();
  assert.deepEqual(m.userMessageParts(links), [{ kind: 'text', text: links }]);
  assert.equal(m.stripPendingImageRefs(pending), pending);
  assert.deepEqual(m.stripPendingImageRefsAt(pending, [3]), { text: pending, offsets: [3] });
  const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsed < 3000, `reading the messages took ${elapsed.toFixed(0)} ms`);
});

// ── (TPT9583) The chat ×'s close dialog ──

test('readCloseChoice / writeCloseChoice: a remembered answer round-trips; anything else reads as "ask"', () => {
  const store = new Map();
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  };
  assert.equal(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY, 'tipatask-task-chat-close-choice');
  assert.deepEqual(m.TASK_CHAT_CLOSE_CHOICES, ['terminate', 'minimize']);
  assert.equal(m.readCloseChoice(storage), '', 'nothing saved: ask');
  for (const choice of ['terminate', 'minimize']) {
    assert.equal(m.writeCloseChoice(storage, choice), true);
    assert.equal(store.get(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY), choice);
    assert.equal(m.readCloseChoice(storage), choice);
  }
  // An unknown stored value asks again.
  for (const odd of ['explode', 'Terminate', ' minimize', '1', '']) {
    store.set(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY, odd);
    assert.equal(m.readCloseChoice(storage), '', JSON.stringify(odd));
  }
  // A value that is not an answer is refused and writes nothing; '' forgets.
  store.set(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY, 'minimize');
  assert.equal(m.writeCloseChoice(storage, 'explode'), false);
  assert.equal(store.get(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY), 'minimize');
  assert.equal(m.writeCloseChoice(storage, ''), true);
  assert.equal(store.has(m.TASK_CHAT_CLOSE_CHOICE_STORAGE_KEY), false);
  // No storage, or storage that throws: ask, and report the write as not taken.
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.equal(m.readCloseChoice(broken), '');
  assert.equal(m.readCloseChoice(null), '');
  assert.equal(m.writeCloseChoice(broken, 'terminate'), false);
  assert.equal(m.writeCloseChoice(null, 'terminate'), false);
});

test('closeDialogHtml: title, both answers, the remember box and how to be asked again', () => {
  const { document } = new Window();
  const t = (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key);
  document.body.innerHTML = m.closeDialogHtml({ t, modifier: 'Option' });
  const dialog = document.querySelector('.task-chat-close-modal');
  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(document.getElementById(dialog.getAttribute('aria-labelledby')).textContent, 'taskChat.close.title');
  assert.equal(document.getElementById(dialog.getAttribute('aria-describedby')).textContent, 'taskChat.close.message');
  const buttons = [...dialog.querySelectorAll('.modal-buttons button')];
  assert.deepEqual(buttons.map(b => [b.className, b.dataset.closeChoice ?? null, b.textContent]), [
    ['btn-confirm settings-row-btn-danger', 'terminate', 'taskChat.close.terminate'],
    ['btn-cancel', null, 'btn.cancel'],
    ['btn-confirm', 'minimize', 'taskChat.close.minimize'],
  ]);
  assert.ok(buttons.every(b => b.getAttribute('type') === 'button'));
  const box = dialog.querySelector('label.task-chat-close-remember input[type="checkbox"]');
  assert.equal(box.checked, false, 'nothing remembered: the box is clear');
  assert.equal(dialog.querySelector('.task-chat-close-remember').textContent.trim(), 'taskChat.close.remember');
  assert.equal(dialog.querySelector('.task-chat-close-hint').textContent, 'taskChat.close.askAgainHint:{"key":"Option"}');
  document.body.innerHTML = m.closeDialogHtml({ t, remembered: 'terminate' });
  assert.equal(document.querySelector('.task-chat-close-remember-box').checked, true, 'asked again over a saved answer: ticked');
  assert.match(document.querySelector('.task-chat-close-hint').textContent, /"key":"Alt"/, 'Alt off a Mac');
  document.body.innerHTML = m.closeDialogHtml({ t: () => '<b>"x"</b>' });
  assert.equal(document.querySelector('.task-chat-close-modal b'), null, 'copy is escaped');
});

test('i18n: the close dialog strings exist in every locale, {key} kept', () => {
  const keys = ['taskChat.close.title', 'taskChat.close.message', 'taskChat.close.remember',
    'taskChat.close.askAgainHint', 'taskChat.close.terminate', 'taskChat.close.minimize'];
  for (const [locale, table] of Object.entries(LOCALES)) {
    for (const key of keys) assert.ok(table[key]?.trim(), `${locale}.${key}`);
    assert.match(table['taskChat.close.askAgainHint'], /\{key\}/, `${locale} keeps {key}`);
    assert.match(table['taskChat.close.askAgainHint'], /×/, `${locale} names the ×`);
    if (locale !== 'en') assert.notEqual(table['taskChat.close.message'], LOCALES.en['taskChat.close.message'], `${locale} is translated`);
  }
});

test('task-chat.js: only the × asks; the backdrop and Escape collapse through close()', () => {
  const chat = readFileSync(new URL('./task-chat.js', import.meta.url), 'utf8');
  assert.match(chat, /querySelector\('\.task-chat-backdrop'\)\.addEventListener\('click', close\);/);
  assert.match(chat, /querySelector\('\.task-chat-close'\)\.addEventListener\('click', \(event\) => \{\s*void requestClose\(\{ askAgain: !!event\.altKey \}\);/);
  const escape = chat.slice(chat.indexOf('keyHandler = (e) => {'), chat.indexOf("document.addEventListener('keydown', keyHandler, true);"));
  assert.match(escape, /if \(!picker\) \{ close\(\); return; \}/, 'Escape closes');
  assert.doesNotMatch(escape, /requestClose/, 'Escape never asks');
  assert.deepEqual([...chat.matchAll(/(?:void|return) requestClose\(/g)].length, 2, 'the × and the workspace handle are the only callers');
});
