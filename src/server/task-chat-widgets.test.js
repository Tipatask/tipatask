'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  ASK_USER_CONTRACT,
  ASK_USER_REMINDER,
  parseAskUserBlocks,
  resetTaskChatTurn,
  emitDialogs,
  markSegmentBoundary,
  separateTextRun,
  toolStarted,
  toolFinished,
  classifyTaskMutation,
  taskKeyFromResult,
  resultText,
  attachTaskChatWidgets,
  replayTaskChatTurn,
  findOpenDialog,
  resolveDialogAnswer,
  dropTaskChatUserTurn,
  TASK_EDITS_RE,
  changedTaskFields,
  buildTaskEditNote,
  OBJECTIVE_CHECK_RE,
  ungroupedCreatedTasks,
  isGroupedTask,
  buildObjectiveCheckNote,
  isObjectiveCheckMessage,
  settleTaskChatTurn,
  taskChatTurnEnded,
} = require('./task-chat-widgets');

const BLOCK = '```ask_user\n{"question": "Which sprint?", "options": [{"label": "Current", "description": "Same as this task"}, "Backlog"], "multi": false}\n```';

function chat(extra = {}) {
  const frames = [];
  const session = { type: 'taskChat', taskKey: 'TPT1', tabId: 'tab-1', turnBuffer: '', messages: [], ...extra };
  return { session, frames, send: frame => frames.push(frame), ofType: type => frames.filter(f => f.type === type) };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('dropping an answer turn reopens only its dialog and allows another answer', () => {
  const [dialog] = parseAskUserBlocks(BLOCK);
  const other = { ...dialog, id: 'dlg-other', answer: { selected: ['Backlog'] } };
  const resolved = resolveDialogAnswer(dialog, { selected: [0] });
  dialog.answer = resolved.answer;
  const asked = { role: 'assistant', dialogs: [other, dialog] };
  const answer = { role: 'user', content: resolved.content, dialogAnswer: { dialogId: dialog.id } };
  const { session } = chat({ messages: [asked, answer] });
  assert.equal(dropTaskChatUserTurn(session), answer);
  assert.equal(session.messages.at(-1), asked);
  assert.equal(dialog.answer, undefined);
  assert.ok(other.answer, 'unrelated dialog remains answered');
  assert.equal(findOpenDialog(session.messages, dialog.id).dialog, dialog);
  assert.equal(resolveDialogAnswer(dialog, { selected: [1] }).content, 'Answer to "Which sprint?": Backlog');
  assert.equal(dropTaskChatUserTurn(session), null, 'no user turn left to drop');
});

test('dropping a typed turn preserves the seed and tolerates a missing dialog', () => {
  const seed = { role: 'user', content: 'context', seed: true };
  const typed = { role: 'user', content: 'Try again' };
  const { session } = chat({ messages: [seed, typed] });
  assert.equal(dropTaskChatUserTurn(session), typed);
  assert.equal(dropTaskChatUserTurn(session), null);
  assert.deepEqual(session.messages, [seed]);
  session.messages.push({ role: 'user', dialogAnswer: { dialogId: 'missing' } });
  assert.ok(dropTaskChatUserTurn(session));
  session.messages = [];
  assert.equal(dropTaskChatUserTurn(session), null);
});

for (const newerTitle of ['Latest title', 'Original title']) {
  test(`dropping a turn restores edits against their original baseline (${newerTitle})`, () => {
    const prev = { id: 'TPT1', title: 'Original title', status: 'pending' };
    const drained = { task: { ...prev, title: 'First edit' }, changed: ['title'], prev };
    const queued = { task: { ...prev, title: newerTitle }, changed: ['title'], prev: drained.task };
    const otherEdit = { task: { id: 'TPT2', title: 'Another task' }, changed: ['title'], prev: null };
    const { session } = chat({
      messages: [{ role: 'user', content: 'Check edits', taskEdits: [{ taskKey: 'TPT1' }, { taskKey: 'TPT2' }] }],
      _drainedTaskEdits: [drained, otherEdit], pendingTaskEdits: new Map([['TPT1', queued]]),
    });
    dropTaskChatUserTurn(session);
    assert.equal(session._drainedTaskEdits, null);
    assert.equal(session.pendingTaskEdits.get('TPT2'), otherEdit);
    if (newerTitle === prev.title) assert.equal(session.pendingTaskEdits.has('TPT1'), false, 'reverted edit needs no note');
    else assert.deepEqual(session.pendingTaskEdits.get('TPT1'), { task: queued.task, changed: ['title'], prev });
  });
}

test('an ask_user block becomes a dialog with normalized options and a stable id', () => {
  const [dialog] = parseAskUserBlocks(`Pick one.\n\n${BLOCK}`);
  assert.equal(dialog.question, 'Which sprint?');
  assert.deepEqual(dialog.options, [
    { label: 'Current', description: 'Same as this task' },
    { label: 'Backlog', description: '' },
  ]);
  assert.equal(dialog.multi, false);
  assert.match(dialog.id, /^dlg-[0-9a-f]{12}$/);
  assert.equal(parseAskUserBlocks(BLOCK)[0].id, dialog.id, 'same content, same id');
});

test('half-streamed, malformed and unusable blocks are not dialogs', () => {
  assert.deepEqual(parseAskUserBlocks(BLOCK.slice(0, -3)), [], 'no closing fence yet');
  assert.deepEqual(parseAskUserBlocks('```ask_user\n{"question": "Q", "options": [\n```'), []);
  assert.deepEqual(parseAskUserBlocks('```ask_user\n{"question": "Q", "options": ["only one"]}\n```'), []);
  assert.deepEqual(parseAskUserBlocks('```ask_user\n{"options": ["a", "b"]}\n```'), []);
  assert.deepEqual(parseAskUserBlocks('```json\n{"question": "Q", "options": ["a", "b"]}\n```'), [], 'only the ask_user tag counts');
  assert.deepEqual(parseAskUserBlocks(null), []);
});

test('options are deduplicated and capped, multi is read from the block', () => {
  const many = Array.from({ length: 12 }, (_, i) => `opt ${i}`);
  const [dialog] = parseAskUserBlocks('```ask_user\n' + JSON.stringify({ question: 'Q', options: ['a', 'a', ...many], multi: true }) + '\n```');
  assert.equal(dialog.options.length, 8);
  assert.equal(dialog.options.filter(o => o.label === 'a').length, 1);
  assert.equal(dialog.multi, true);
});

test('a dialog is sent once per turn however often the text is scanned', () => {
  const { session, send, ofType } = chat();
  session.turnBuffer = 'Thinking';
  assert.deepEqual(emitDialogs(session, send), []);
  session.turnBuffer = `Pick.\n\n${BLOCK}`;
  emitDialogs(session, send);
  session.turnBuffer += '\n';
  emitDialogs(session, send);
  const frames = ofType('task-chat-dialog');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].taskKey, 'TPT1');
  assert.equal(frames[0].dialog.question, 'Which sprint?');

  resetTaskChatTurn(session);
  emitDialogs(session, send);
  assert.equal(ofType('task-chat-dialog').length, 2, 'a new turn asks again');
});

test('with no send function the frame goes to the session socket, with its tab id', () => {
  const sent = [];
  const { session } = chat({ ws: { OPEN: 1, readyState: 1, send: raw => sent.push(JSON.parse(raw)) } });
  session.turnBuffer = BLOCK;
  emitDialogs(session);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tabId, 'tab-1');
  session.ws.readyState = 3;
  resetTaskChatTurn(session);
  assert.doesNotThrow(() => emitDialogs(session));
  assert.equal(sent.length, 1);
});

test('a tool call sends running, input and done frames — never the same one twice', () => {
  const { session, send, ofType } = chat();
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__get_task', input: {} });
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__get_task', input: {} });
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__get_task', input: { task_key: 'TPT1' } });
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__get_task', input: { task_key: 'TPT1' } });
  toolFinished(session, send, { id: 't1', result: [{ type: 'text', text: '{"task":{"id":"TPT1"}}' }] });
  toolFinished(session, send, { id: 't1', result: 'again' });
  const tools = ofType('task-chat-tool').map(f => f.tool);
  assert.deepEqual(tools.map(t => [t.status, t.input ? t.input.task_key : null]), [['running', null], ['running', 'TPT1'], ['done', 'TPT1']]);
  assert.deepEqual([tools[0].name, tools[0].server, tools[0].tool], ['mcp__tipatask__get_task', 'tipatask', 'get_task']);
  assert.equal(tools[2].error, undefined);
});

test('a failed tool call reports a clipped error and long inputs are capped', () => {
  const { session, send, ofType } = chat();
  toolStarted(session, send, { id: 't1', name: 'Read', input: { file_path: 'x'.repeat(2000) } });
  toolFinished(session, send, { id: 't1', isError: true, result: 'E'.repeat(1000) });
  const last = ofType('task-chat-tool').at(-1).tool;
  assert.equal(last.status, 'error');
  assert.ok(last.error.length <= 300);
  assert.ok(last.input.file_path.length <= 501);
  assert.deepEqual([last.server, last.tool], ['', 'Read']);
});

test('create and update calls are recognised per provider; everything else is not', () => {
  assert.deepEqual(classifyTaskMutation({ name: 'mcp__tipatask__update_task', input: { task_key: 'TPT9' } }), { action: 'updated', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'mcp__tipatask__create_task', input: { title: 'x' } }), { action: 'created', taskKey: '' });
  assert.deepEqual(classifyTaskMutation({ server: 'tipatask', tool: 'update_task', input: { task_key: 'TPT9' } }), { action: 'updated', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask_api', input: { method: 'patch', path: '/tasks/TPT9?x=1' } }), { action: 'updated', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask_api', input: { method: 'POST', path: '/tasks/' } }), { action: 'created', taskKey: '' });
  assert.equal(classifyTaskMutation({ name: 'tipatask_api', input: { path: '/tasks/TPT9' } }), null, 'a GET changes nothing');
  assert.equal(classifyTaskMutation({ name: 'tipatask_api', input: { method: 'POST', path: '/tasks/TPT9/comments' } }), null);
  assert.equal(classifyTaskMutation({ name: 'mcp__tipatask__get_task', input: { task_key: 'TPT9' } }), null);
  assert.equal(classifyTaskMutation({ name: 'mcp__tipatask-local__batch_grep_tags' }), null);
  assert.equal(classifyTaskMutation({ name: 'mcp__other__update_task', input: { task_key: 'TPT9' } }), null);
  // Pi's MCP bridge: `<server>__<tool>`, no `mcp__` prefix.
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask__update_task', input: { task_key: 'TPT9' } }), { action: 'updated', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask__create_task', input: { title: 'x' } }), { action: 'created', taskKey: '' });
  assert.equal(classifyTaskMutation({ name: 'tipatask__get_task', input: { task_key: 'TPT9' } }), null);
  assert.equal(classifyTaskMutation({ name: 'tipatask-local__batch_grep_tags' }), null);
  assert.equal(classifyTaskMutation({ name: 'other__update_task', input: { task_key: 'TPT9' } }), null);
});

test('a Pi bridged MCP call is one tool record under the canonical mcp__ name and reaches the hook', async () => {
  const calls = [];
  const { session, send, ofType } = chat({ onTaskChatMutation: info => { calls.push(info); } });
  toolStarted(session, send, { id: 'b1', name: 'tipatask__update_task', input: { task_key: 'TPT1', status: 'pending' } });
  toolFinished(session, send, { id: 'b1', name: 'tipatask__update_task', result: { content: [{ type: 'text', text: '{"task":{"id":"TPT1"}}' }] } });
  toolStarted(session, send, { id: 'b2', name: 'tipatask-local__batch_grep_tags', input: { tag_names: ['tt-task-chat'] } });
  await flush();
  const tools = ofType('task-chat-tool').map(f => f.tool);
  const done = tools.find(t => t.id === 'b1' && t.status === 'done');
  assert.deepEqual({ name: done.name, server: done.server, tool: done.tool }, { name: 'mcp__tipatask__update_task', server: 'tipatask', tool: 'update_task' });
  assert.equal(tools.find(t => t.id === 'b2').server, 'tipatask-local');
  assert.deepEqual(calls, [{ action: 'updated', taskKey: 'TPT1', toolId: 'b1' }]);
});

test('the created task key is read out of each result shape', () => {
  assert.equal(taskKeyFromResult('{"project_id":2,"task":{"id":"TPT50","dbId":9}}'), 'TPT50');
  assert.equal(taskKeyFromResult('HTTP 201\n{"task":{"id":812,"task_key":"TPT51"}}'), 'TPT51');
  assert.equal(taskKeyFromResult('{"id":"C12","title":"x"}'), 'C12');
  assert.equal(taskKeyFromResult('HTTP 201\n{"task":{"id":812,"task_key":"TPT52","description":"cut of'), 'TPT52', 'truncated body');
  assert.equal(taskKeyFromResult('{"task":{"id":812}}'), '', 'a numeric row id is not a key');
  assert.equal(taskKeyFromResult(''), '');
  assert.equal(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(resultText({ message: 'boom' }), 'boom');
});

test('a successful create/update reaches the mutation hook once and is kept as a task event', async () => {
  const calls = [];
  const { session, send } = chat({
    onTaskChatMutation: async (info) => { calls.push(info); return { action: info.action, toolId: info.toolId, task: { id: info.taskKey } }; },
  });
  toolStarted(session, send, { id: 'u1', name: 'mcp__tipatask__update_task', input: { task_key: 'TPT1', title: 'New' } });
  toolFinished(session, send, { id: 'u1', result: '{"task":{"id":"TPT1"}}' });
  toolFinished(session, send, { id: 'u1', result: '{"task":{"id":"TPT1"}}' });
  toolStarted(session, send, { id: 'c1', server: 'tipatask', tool: 'create_task', input: { title: 'Another' } });
  toolFinished(session, send, { id: 'c1', result: { content: [{ type: 'text', text: '{"task":{"id":"TPT77"}}' }] } });
  toolStarted(session, send, { id: 'g1', name: 'mcp__tipatask__get_task', input: { task_key: 'TPT1' } });
  toolFinished(session, send, { id: 'g1', result: '{"task":{"id":"TPT1"}}' });
  await flush();
  assert.deepEqual(calls, [
    { action: 'updated', taskKey: 'TPT1', toolId: 'u1' },
    { action: 'created', taskKey: 'TPT77', toolId: 'c1' },
  ]);
  assert.deepEqual(session._taskChatTurn.taskEvents.map(e => e.task.id), ['TPT1', 'TPT77']);
});

test('a failed write never reaches the hook — tool error, or a non-2xx reply from the Pi REST tool', async () => {
  const calls = [];
  const { session, send, ofType } = chat({ onTaskChatMutation: info => { calls.push(info); } });
  toolStarted(session, send, { id: 'u1', name: 'mcp__tipatask__update_task', input: { task_key: 'TPT1' } });
  toolFinished(session, send, { id: 'u1', isError: true, result: 'Invalid status' });
  toolStarted(session, send, { id: 'p1', name: 'tipatask_api', input: { method: 'PATCH', path: '/tasks/TPT1', body: { status: 'nope' } } });
  toolFinished(session, send, { id: 'p1', isError: false, result: { content: [{ type: 'text', text: 'HTTP 400\n{"error":"Invalid status"}' }] } });
  toolStarted(session, send, { id: 'p2', name: 'tipatask_api', input: { method: 'PATCH', path: '/tasks/TPT1', body: { title: 'ok' } } });
  toolFinished(session, send, { id: 'p2', isError: false, result: { content: [{ type: 'text', text: 'HTTP 200\n{"task":{"task_key":"TPT1"}}' }] } });
  await flush();
  assert.deepEqual(ofType('task-chat-tool').filter(f => f.tool.status !== 'running').map(f => [f.tool.id, f.tool.status]), [['u1', 'error'], ['p1', 'error'], ['p2', 'done']]);
  assert.equal(ofType('task-chat-tool').find(f => f.tool.id === 'p1' && f.tool.status === 'error').tool.error, 'HTTP 400');
  assert.deepEqual(calls.map(c => c.toolId), ['p2']);
});

test('a throwing hook cannot break the turn', async () => {
  const { session, send } = chat({ onTaskChatMutation: () => { throw new Error('backend down'); } });
  toolStarted(session, send, { id: 'u1', name: 'mcp__tipatask__update_task', input: { task_key: 'TPT1' } });
  assert.doesNotThrow(() => toolFinished(session, send, { id: 'u1', result: '{}' }));
  await flush();
  assert.deepEqual(session._taskChatTurn.taskEvents, []);
});

test('widgets ride on the assistant message and replay to a client that attaches mid-turn', async () => {
  const { session, send } = chat({ onTaskChatMutation: info => ({ action: info.action, toolId: info.toolId, task: { id: info.taskKey } }) });
  session.turnBuffer = BLOCK;
  emitDialogs(session, send);
  toolStarted(session, send, { id: 'u1', name: 'mcp__tipatask__update_task', input: { task_key: 'TPT1' } });
  toolFinished(session, send, { id: 'u1', result: '{}' });
  const msg = { role: 'assistant', content: session.turnBuffer };
  attachTaskChatWidgets(session, msg);
  await flush();
  assert.equal(msg.dialogs.length, 1);
  assert.equal(msg.tools[0].status, 'done');
  assert.equal(msg.taskEvents[0].task.id, 'TPT1', 'an event that resolved after the attach still lands');
  assert.doesNotThrow(() => JSON.stringify(msg));

  assert.deepEqual(msg.breaks, [BLOCK.length], 'the call after the text ended its run');
  assert.equal(msg.tools[0].at, BLOCK.length);

  const replayed = [];
  replayTaskChatTurn(session, frame => replayed.push(frame));
  assert.deepEqual(replayed.map(f => f.type), ['task-chat-segment', 'task-chat-tool', 'task-chat-task', 'task-chat-dialog'],
    'boundaries first, so each replayed chip lands between its runs');
  assert.equal(replayed[0].at, BLOCK.length);
  assert.equal(replayed[2].action, 'updated');

  const plain = { role: 'assistant', content: 'no widgets' };
  attachTaskChatWidgets(chat().session, plain);
  assert.equal(plain.dialogs, undefined);
});

// ── (TPT9383) Text segments ──

// The turn text split at its boundaries, as a client does.
const segmentsOf = (text, breaks) => [0, ...breaks].map((start, i, all) => text.slice(start, all[i + 1] ?? text.length));
// What a provider loop does with a chunk of the agent's text.
const stream = (session, chunk) => { session.turnBuffer += separateTextRun(session, chunk); };

const NOTE = "I'll check how the wizard saves preset selections and how the planner and task agents read them.";
const ANSWER = 'Yes. The wizard sends `projectPresets` through the existing `POST /api/projects` endpoint.';

test('(TPT9383) a turn with one tool call yields two text segments: the note before it, the answer after it', () => {
  const { session, send, frames } = chat();
  stream(session, NOTE.slice(0, 20));
  stream(session, NOTE.slice(20));
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__list_system_tags', input: {} });
  toolStarted(session, send, { id: 't1', name: 'mcp__tipatask__list_system_tags', input: { x: 1 } });
  toolFinished(session, send, { id: 't1', result: '[]' });
  stream(session, ANSWER);
  const msg = { role: 'assistant', content: session.turnBuffer };
  attachTaskChatWidgets(session, msg);

  assert.deepEqual(frames.map(f => f.type), ['task-chat-segment', 'task-chat-tool', 'task-chat-tool', 'task-chat-tool'],
    'the boundary goes out ahead of the call that ended the run, once');
  assert.deepEqual(frames[0], { type: 'task-chat-segment', taskKey: 'TPT1', at: NOTE.length });
  assert.ok(frames.slice(1).every(f => f.tool.at === NOTE.length), 'every frame of the call says where it happened');
  assert.deepEqual(msg.breaks, [NOTE.length]);
  assert.equal(msg.content, `${NOTE}\n\n${ANSWER}`, 'the answer opens on a blank line: never "…read them.Yes."');
  assert.deepEqual(segmentsOf(msg.content, msg.breaks).map(s => s.trim()), [NOTE, ANSWER]);
});

test('(TPT9383) no boundary without text since the last one: a call that opens the turn, calls in a row', () => {
  const { session, send, ofType } = chat();
  toolStarted(session, send, { id: 'a', name: 'Read', input: { file_path: 'x' } });
  toolStarted(session, send, { id: 'b', name: 'Read', input: { file_path: 'y' } });
  assert.deepEqual(ofType('task-chat-segment'), [], 'nothing was written before the first calls');
  assert.deepEqual(ofType('task-chat-tool').map(f => f.tool.at), [0, 0]);
  stream(session, 'Both files read.');
  assert.equal(session.turnBuffer, 'Both files read.', 'the first run opens with no blank line');
  toolStarted(session, send, { id: 'c', name: 'Read', input: { file_path: 'z' } });
  toolStarted(session, send, { id: 'd', name: 'Read', input: { file_path: 'w' } });
  assert.equal(markSegmentBoundary(session, send), null, 'still nothing new to close');
  assert.deepEqual(ofType('task-chat-segment').map(f => f.at), [16]);
  assert.deepEqual(session._taskChatTurn.tools.map(tool => tool.at), [0, 0, 16, 16]);
  assert.equal(separateTextRun(session, ''), '', 'an empty chunk carries no separator');
  assert.equal(separateTextRun(session, 'Done.'), '\n\nDone.');
  assert.equal(separateTextRun(session, ' More.'), ' More.', 'only the first text after a boundary');
  resetTaskChatTurn(session);
  assert.equal(separateTextRun(session, 'Fresh turn.'), 'Fresh turn.');
});

test('(TPT9383) a new message marks a boundary on its own (Codex), and to the session socket by default', () => {
  const sent = [];
  const { session } = chat({ ws: { OPEN: 1, readyState: 1, send: raw => sent.push(JSON.parse(raw)) } });
  session.turnBuffer = NOTE;
  assert.equal(markSegmentBoundary(session), NOTE.length);
  assert.deepEqual(sent, [{ type: 'task-chat-segment', taskKey: 'TPT1', at: NOTE.length, tabId: 'tab-1' }]);
  assert.equal(markSegmentBoundary(session), null);
});

test('only an unanswered dialog on the latest assistant message can be answered', () => {
  const [dialog] = parseAskUserBlocks(BLOCK);
  const asked = { role: 'assistant', content: BLOCK, dialogs: [dialog] };
  assert.equal(findOpenDialog([asked], dialog.id).dialog, dialog);
  assert.match(findOpenDialog([asked], 'dlg-nope').error, /Unknown dialog/);
  assert.match(findOpenDialog([asked, { role: 'user', content: 'never mind' }], dialog.id).error, /no open dialog/);
  assert.match(findOpenDialog([], dialog.id).error, /no open dialog/);
  dialog.answer = { selected: ['Current'] };
  assert.match(findOpenDialog([asked], dialog.id).error, /already answered/);
});

test('an answer is validated against the dialog and rendered as the next user turn', () => {
  const [single] = parseAskUserBlocks(BLOCK);
  const one = resolveDialogAnswer(single, { selected: [1] });
  assert.equal(one.content, 'Answer to "Which sprint?": Backlog');
  assert.deepEqual(one.answer, { selected: ['Backlog'], indexes: [1], other: '' });
  assert.equal(resolveDialogAnswer(single, { other: ' Next sprint ' }).content, 'Answer to "Which sprint?": Next sprint');
  assert.match(resolveDialogAnswer(single, { selected: [0, 1] }).error, /exactly one/);
  assert.match(resolveDialogAnswer(single, { selected: [0], other: 'and this' }).error, /exactly one/);
  assert.match(resolveDialogAnswer(single, {}).error, /at least one/);
  assert.match(resolveDialogAnswer(single, { selected: [5] }).error, /option indexes/);
  assert.match(resolveDialogAnswer(single, { selected: 'Backlog' }).error, /option indexes/);

  const multi = { ...single, multi: true };
  const many = resolveDialogAnswer(multi, { selected: [1, 0, 1], other: 'plus a note' });
  assert.equal(many.content, 'Answer to "Which sprint?": Current; Backlog; Other: plus a note');
  assert.deepEqual(many.answer.indexes, [0, 1]);
});

test('the prompt contract names the ask_user block and never a json fence', () => {
  assert.match(ASK_USER_CONTRACT, /```ask_user\n/);
  assert.doesNotMatch(ASK_USER_CONTRACT, /```json/);
  assert.doesNotMatch(ASK_USER_REMINDER, /\n/);
  assert.equal(parseAskUserBlocks(ASK_USER_CONTRACT).length, 1, 'the example in the contract is itself a valid block');
});

test('changedTaskFields names the fields an agent reasons about, ignoring list order and bookkeeping', () => {
  const prev = { id: 'TPT5', title: 'Old', description: 'D', status: 'pending', priority: 3, tags: ['a', 'b'], dependencies: [], order: 1, piModel: null };
  assert.deepEqual(changedTaskFields(prev, { ...prev, tags: ['b', 'a'], order: 9, piModel: 'x' }), []);
  assert.deepEqual(changedTaskFields(prev, { ...prev, title: 'New', status: 'completed', tags: ['a'] }), ['title', 'status', 'tags']);
  assert.deepEqual(changedTaskFields(prev, { ...prev, due_date: '2026-11-01', assignee: 2 }), ['assignee', 'due_date']);
  assert.deepEqual(changedTaskFields({ ...prev, assignee: null }, { ...prev, assignee: undefined }), [], 'null and missing are the same');
  assert.deepEqual(changedTaskFields(null, { id: 'TPT5', title: 'T', status: 'pending', tags: [] }), ['title', 'status', 'tags'],
    'with no earlier copy nothing can be ruled out');
  assert.deepEqual(changedTaskFields(prev, null), []);
});

test('buildTaskEditNote is one task_edits fence holding single-line JSON', () => {
  const task = { id: 'TPT5', title: 'T', description: `line one\n\`\`\`js\ncode\n\`\`\`\n${'x'.repeat(5000)}`, status: 'pending', tags: ['a'], dbId: 7, totalCostUsd: 1 };
  const note = buildTaskEditNote([{ task, changed: ['description'] }, { task: null }, { task: { id: 'TPT6', title: 'Other' } }]);
  const lines = note.split('\n');
  assert.equal(lines.length, 3, 'fence, one JSON line, fence');
  assert.equal(lines[0], '```task_edits');
  assert.equal(lines[2], '```');
  const body = JSON.parse(lines[1]);
  assert.match(body.note, /edited these tasks by hand/);
  assert.deepEqual(body.tasks.map(t => t.task.id), ['TPT5', 'TPT6']);
  assert.deepEqual(body.tasks[0].changed, ['description']);
  assert.deepEqual(body.tasks[1].changed, []);
  assert.ok(body.tasks[0].task.description.length <= 4000, 'a long description is capped');
  assert.equal('dbId' in body.tasks[0].task, false, 'bookkeeping fields stay out');
  assert.equal('totalCostUsd' in body.tasks[0].task, false);
  assert.doesNotMatch(note, /```json/);
  assert.match(`${note}\n\nNext message`, TASK_EDITS_RE);
  assert.equal(`${note}\n\nNext message`.replace(TASK_EDITS_RE, ''), 'Next message');
  assert.equal(buildTaskEditNote([]), '');
  assert.equal(buildTaskEditNote(undefined), '');
});

// ── Objective check: tasks a chat created that no objective holds ──

const LOOSE = (id, extra = {}) => ({ id, dbId: Number(id.slice(3)), title: `Task ${id}`, category: 'CODING', priority: 7, status: 'pending', parentDbId: null, isObjective: false, ...extra });
const createdEvent = (task, toolId = `c-${task.id}`) => ({ action: 'created', toolId, task });

test('a deleted task is recognized on MCP and on the Pi REST tool, and remembered for the whole chat', async () => {
  assert.deepEqual(classifyTaskMutation({ name: 'mcp__tipatask__delete_task', input: { task_key: 'TPT9' } }), { action: 'deleted', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask__delete_task', input: { task_key: 'TPT9' } }), { action: 'deleted', taskKey: 'TPT9' });
  assert.deepEqual(classifyTaskMutation({ name: 'tipatask_api', input: { method: 'delete', path: '/tasks/TPT9/' } }), { action: 'deleted', taskKey: 'TPT9' });
  assert.equal(classifyTaskMutation({ name: 'tipatask_api', input: { method: 'DELETE', path: '/tasks/TPT9/comments/4' } }), null);
  assert.equal(classifyTaskMutation({ name: 'mcp__other__delete_task', input: { task_key: 'TPT9' } }), null);

  const calls = [];
  const { session, send } = chat({ onTaskChatMutation: info => { calls.push(info); } });
  toolStarted(session, send, { id: 'd1', name: 'mcp__tipatask__delete_task', input: { task_key: 'TPT10' } });
  toolFinished(session, send, { id: 'd1', result: '{"deleted":true}' });
  toolStarted(session, send, { id: 'd2', name: 'tipatask_api', input: { method: 'DELETE', path: '/tasks/TPT11' } });
  toolFinished(session, send, { id: 'd2', result: { content: [{ type: 'text', text: 'HTTP 404\n{"error":"Task not found"}' }] } });
  toolStarted(session, send, { id: 'd3', name: 'mcp__tipatask__delete_task', input: { task_key: 'TPT12' } });
  toolFinished(session, send, { id: 'd3', isError: true, result: 'Task not found' });
  await flush();
  assert.deepEqual([...session._taskChatDeleted], ['TPT10'], 'only a delete that succeeded counts');
  assert.deepEqual(calls, [], 'a deletion has no task to read back');
  resetTaskChatTurn(session);
  assert.deepEqual([...session._taskChatDeleted], ['TPT10'], 'it outlives its turn');
});

test('ungroupedCreatedTasks: two or more loose created tasks, each as its latest copy; linked, objective, deleted and single tasks give nothing', () => {
  const a = LOOSE('TPT10');
  const b = LOOSE('TPT11', { category: 'HUMAN' });
  const reply = (events) => ({ role: 'assistant', content: 'Done.', taskEvents: events });
  const ids = tasks => tasks.map(task => task.id);

  assert.deepEqual(ids(ungroupedCreatedTasks(chat({ messages: [reply([createdEvent(a), createdEvent(b)])] }).session)), ['TPT10', 'TPT11'], 'HUMAN tasks count too');
  // Created over two turns, the second still running: one chat, creation order.
  const running = chat({ messages: [reply([createdEvent(b)])] }).session;
  running._taskChatTurn = { taskEvents: [createdEvent(a)] };
  assert.deepEqual(ids(ungroupedCreatedTasks(running)), ['TPT11', 'TPT10']);
  // The last reply's events are the running turn's own array (attachTaskChatWidgets()): counted once.
  const shared = [createdEvent(a), createdEvent(b)];
  const attached = chat({ messages: [reply(shared)] }).session;
  attached._taskChatTurn = { taskEvents: shared };
  assert.deepEqual(ids(ungroupedCreatedTasks(attached)), ['TPT10', 'TPT11']);

  const none = (label, messages, extra = {}) => {
    const { session } = chat({ messages, ...extra });
    assert.deepEqual(ungroupedCreatedTasks(session), [], label);
  };
  none('a single task', [reply([createdEvent(a)])]);
  none('a task under an objective (numeric parent)', [reply([createdEvent(a), createdEvent(LOOSE('TPT11', { parentDbId: 900 }))])]);
  none('a task under an objective (parent key)', [reply([createdEvent(a), createdEvent(LOOSE('TPT11', { parentDbId: undefined, parentKey: 'TPT900' }))])]);
  none('an objective and a task', [reply([createdEvent(LOOSE('TPT9', { isObjective: true })), createdEvent(a)])]);
  none('linked by a later update', [reply([createdEvent(a), createdEvent(b)]), reply([{ action: 'updated', toolId: 'u1', task: { ...b, parentDbId: 900 } }])]);
  none('deleted by the agent', [reply([createdEvent(a), createdEvent(b)])], { _taskChatDeleted: new Set(['TPT11']) });
  none('only updated, never created here', [reply([{ action: 'updated', toolId: 'u1', task: a }, { action: 'updated', toolId: 'u2', task: b }])]);
  none('no events at all', [{ role: 'user', content: 'seed', seed: true }]);
  assert.deepEqual(ungroupedCreatedTasks(null), []);

  // A task the check's own turn created is its objective, flagged or not (an API whose task tools
  // drop is_objective saves it as a plain task): it never counts, whether the turn ended or runs.
  const check = { role: 'user', content: buildObjectiveCheckNote([a, b], { create: 'C', link: 'L' }), objectiveCheck: { keys: ['TPT10', 'TPT11'] } };
  const plainObjective = LOOSE('TPT12');
  const afterCheck = chat({ messages: [reply([createdEvent(a), createdEvent(b)]), check, reply([createdEvent(plainObjective)])] }).session;
  assert.deepEqual(ids(ungroupedCreatedTasks(afterCheck)), ['TPT10', 'TPT11'], 'the check turn\'s task is left out');
  const duringCheck = chat({ messages: [reply([createdEvent(a), createdEvent(b)]), check] }).session;
  duringCheck._taskChatTurn = { taskEvents: [createdEvent(plainObjective)] };
  assert.deepEqual(ids(ungroupedCreatedTasks(duringCheck)), ['TPT10', 'TPT11']);
  const readBack = chat({ messages: [reply([createdEvent(a), createdEvent(b)]), { role: 'user', content: check.content }, reply([createdEvent(plainObjective)])] }).session;
  assert.deepEqual(ids(ungroupedCreatedTasks(readBack)), ['TPT10', 'TPT11'], 'recognized by its text too');
  // Its updates still count: a task it linked is grouped.
  const linked = chat({ messages: [reply([createdEvent(a), createdEvent(b)]), check,
    reply([createdEvent(LOOSE('TPT12', { isObjective: true })), { action: 'updated', toolId: 'u1', task: { ...a, parentDbId: 12 } }])] }).session;
  assert.deepEqual(ungroupedCreatedTasks(linked), []);
  const later = chat({ messages: [reply([createdEvent(a)]), check, reply([createdEvent(plainObjective)]), { role: 'user', content: 'More.' }, reply([createdEvent(b)])] }).session;
  assert.deepEqual(ids(ungroupedCreatedTasks(later)), ['TPT10', 'TPT11'], 'an ordinary turn after it counts as usual');

  // A hand edit replaces the chat's copies in place (ws-handlers.js handleTaskChatUserEdit()).
  const events = [createdEvent(a), createdEvent(b)];
  const { session } = chat({ messages: [reply(events)] });
  events[1].task = { ...b, isObjective: true };
  assert.deepEqual(ungroupedCreatedTasks(session), []);
  assert.equal(isGroupedTask({ is_objective: 1 }), true, 'raw API rows too');
  assert.equal(isGroupedTask({ parent_id: 4 }), true);
  assert.equal(isGroupedTask(LOOSE('TPT1')), false);
});

test('the objective check message is one objective_check fence of single-line JSON naming the calls it asks for', () => {
  const tasks = [LOOSE('TPT10', { title: `Line one\n\`\`\`\n${'x'.repeat(400)}` }), LOOSE('TPT11', { category: 'HUMAN', priority: 0 }), null, { title: 'no key' }];
  const calls = { create: '`create_task` with `is_objective: true`', link: '`update_task` with `parent_key` set to the objective\'s key' };
  const note = buildObjectiveCheckNote(tasks, calls);
  const lines = note.split('\n');
  assert.equal(lines.length, 3, 'fence, one JSON line, fence');
  assert.equal(lines[0], '```objective_check');
  assert.equal(lines[2], '```');
  assert.match(note, OBJECTIVE_CHECK_RE);
  const body = JSON.parse(lines[1]);
  assert.deepEqual(body.tasks.map(t => [t.id, t.category, t.priority, t.status]), [['TPT10', 'CODING', 7, 'pending'], ['TPT11', 'HUMAN', 0, 'pending']]);
  assert.ok(body.tasks[0].title.length <= 200, 'a long title is cut');
  assert.equal('dbId' in body.tasks[0], false);
  assert.match(body.note, /^Server check, not a message from the user/);
  assert.ok(body.note.includes(`otherwise create it (${calls.create}), then put each of those tasks under it with ${calls.link}.`));
  assert.match(body.note, /Leave a task that is unrelated to the others as it is/);
  assert.match(body.note, /change nothing when the user asked for these tasks to stay separate/);
  assert.match(body.note, /Do not ask the user anything and create no task other than the objective/);
  assert.match(body.note, /in the language of this conversation/);
  assert.doesNotMatch(note, /```json|```ask_user/);
  assert.equal(buildObjectiveCheckNote([], calls), '');
  assert.equal(buildObjectiveCheckNote(undefined, calls), '');

  assert.equal(isObjectiveCheckMessage({ role: 'user', content: note }), true, 'recognized by its text (a read-back transcript)');
  assert.equal(isObjectiveCheckMessage({ role: 'user', content: 'x', objectiveCheck: { keys: [] } }), true);
  assert.equal(isObjectiveCheckMessage({ role: 'user', content: `${note}\n\n${ASK_USER_REMINDER}` }), true, 'with the resumed-turn reminder');
  assert.equal(isObjectiveCheckMessage({ role: 'assistant', content: note }), false);
  assert.equal(isObjectiveCheckMessage({ role: 'user', content: `Look: ${note}` }), false);
  assert.equal(isObjectiveCheckMessage(null), false);
});

test('settleTaskChatTurn waits for the turn\'s task read-backs; taskChatTurnEnded reaches only a task chat\'s hook and never throws', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { session, send } = chat({ onTaskChatMutation: async (info) => { await gate; return { action: info.action, toolId: info.toolId, task: LOOSE(info.taskKey) }; } });
  toolStarted(session, send, { id: 'c1', name: 'mcp__tipatask__create_task', input: { title: 'A' } });
  toolFinished(session, send, { id: 'c1', result: '{"task":{"id":"TPT10"}}' });
  let settled = false;
  const done = settleTaskChatTurn(session).then(() => { settled = true; });
  await flush();
  assert.equal(settled, false, 'the read-back is still out');
  release();
  await done;
  assert.deepEqual(session._taskChatTurn.taskEvents.map(e => e.task.id), ['TPT10']);
  await settleTaskChatTurn({});
  await settleTaskChatTurn(null);

  const ended = [];
  taskChatTurnEnded({ type: 'taskChat', onTaskChatTurnEnd: () => ended.push('chat') });
  taskChatTurnEnded({ type: 'objective', onTaskChatTurnEnd: () => ended.push('objective') });
  taskChatTurnEnded({ type: 'taskChat' });
  taskChatTurnEnded(null);
  assert.doesNotThrow(() => taskChatTurnEnded({ type: 'taskChat', onTaskChatTurnEnd: () => { throw new Error('boom'); } }));
  assert.deepEqual(ended, ['chat']);
});
