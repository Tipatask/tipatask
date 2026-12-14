// (TPT9268/TPT9271) Runs the real task-chat.js in a DOM process isolated from node:test globals:
// every open lands on the start gate with the task chat's models and the saved choice — a model
// passed to open() ({ model }) is only preselected there — nothing runs until Start chat, which
// starts the selected model once; Cancel closes; an existing chat keeps its transcript and sends
// its next message with the passed model; a model the server does not offer is named on the gate.
// (TPT9551) Both Model fields are the real shared agent picker (task-board.js): Task Edit's agent
// names and icons, each model's effort levels, one pick of a level saving model and effort, the
// effort riding beside the model on every frame, and the remembered level checked on reopening.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/?projectPath=%2Fproj%2Fa' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0);
globalThis.cancelAnimationFrame ??= handle => clearTimeout(handle);

const sockets = [];
class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    sockets.push(this);
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = FakeWebSocket.CLOSED; }
  frame(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
}
Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });

// (TPT9551) The model registry: Claude Code's and Codex's own default levels are ones the menu
// cannot name (Claude Code's xhigh; Codex's max launches as native xhigh), so each of their model
// rows offers a Default level beside Low … Max, as in Task Edit.
const REGISTRY = { agents: { claude: { models: [], defaults: { effort: 'xhigh' } }, codex: { models: [], defaults: { effort: 'max' } } } };
const fetches = [];
globalThis.fetch = async (url) => {
  fetches.push(String(url));
  if (String(url).startsWith('/api/agent-models')) return { ok: true, status: 200, json: async () => REGISTRY };
  if (String(url).startsWith('/api/project/chat-history')) return { ok: true, status: 200, json: async () => ({ entries: [] }) };
  if (String(url).startsWith('/api/tasks/')) return { ok: true, status: 200, json: async () => ({ id: 'TPT1', title: 'Fix the thing' }) };
  return { ok: true, status: 200, json: async () => ({}) };
};
window.TipTask = { fetchActiveSessions: () => Promise.resolve(), taskBoard: { updateClaudeButtons() {} } };

// The `config` frame's list: gemini is never a task-chat provider, and Pi's tool-less row is dropped.
// The server labels Pi "Other Model"; the picker names it as Task Edit does.
const PROVIDERS = [
  { id: 'claude', label: 'Claude Code', available: true, models: [{ value: 'sonnet' }, { value: 'opus' }], defaultModel: 'sonnet' },
  { id: 'codex', label: 'Codex', available: true, models: [{ value: 'gpt-5.1' }], defaultModel: 'gpt-5.1' },
  { id: 'pi', label: 'Other Model', available: true, models: [{ value: 'qwen' }, { value: 'notools' }], toolLessModels: ['notools'] },
  { id: 'gemini', label: 'Gemini', available: true, models: [{ value: 'pro' }] },
];

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9268-chat-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: "export * as taskChat from './src/client/task-chat.js'; export { default as state } from './src/client/state.js';"
        + " export * as board from './src/client/task-board.js'; export { ensureAgentModels } from './src/client/constants.js';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { taskChat, state, board, ensureAgentModels } = await import(pathToFileURL(bundlePath).href);
  state.objectiveProviders = PROVIDERS;
  await ensureAgentModels();
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  const query = selector => document.querySelector(selector);
  const gateShown = () => query('.task-chat-start')?.hidden === false;
  const historyReads = () => fetches.filter(u => u.startsWith('/api/project/chat-history')).length;
  const stored = () => localStorage.getItem('tipatask-task-chat-model');

  // (TPT9551) The two Model pickers: the gate's and the composer's.
  const SLOTS = { gate: '.task-chat-start-model', composer: '.task-chat-selector-slot' };
  const selectionOf = which => query(`${SLOTS[which]} .chat-model-selector`)?.dataset.selection ?? null;
  const pickerOf = which => query(`${SLOTS[which]} .agent-picker`);
  const triggerOf = which => pickerOf(which).querySelector('.agent-picker-trigger');
  // What a trigger shows: the agent, the model (its full id is the tag's title) and the level.
  const triggerTags = (which) => {
    const trigger = triggerOf(which);
    const level = trigger.querySelector('.agent-picker-effort-tag');
    return [trigger.querySelector('.agent-picker-label')?.textContent ?? null,
      trigger.querySelector('.agent-picker-model-tag')?.title ?? null,
      level ? [...level.classList].find(c => c.startsWith('agent-picker-effort-tag--')).slice(25) : null];
  };
  // The open menu sits on <body>; a closed one inside its picker.
  const openList = () => document.querySelector('.agent-picker-dropdown[data-portaled]');
  const listOf = which => openList() || pickerOf(which).querySelector('.agent-picker-dropdown');
  const rowsOf = which => [...listOf(which).querySelectorAll('.agent-picker-option')];
  const rowOf = (which, agent) => rowsOf(which).find(row => row.dataset.value === agent);
  const modelOf = (which, agent, id) => [...rowOf(which, agent).querySelectorAll('.agent-picker-model')].find(el => el.dataset.model === id);
  const levelsOf = (which, agent) => [...rowOf(which, agent).querySelectorAll('.agent-picker-submenu--effort .agent-picker-effort')];
  const offeredModels = which => rowsOf(which).flatMap(row => [...row.querySelectorAll('.agent-picker-model')].map(el => `${row.dataset.value}:${el.dataset.model}`));
  // A row's chevron opens its flyout without picking anything.
  const clickChevron = el => [...el.children].find(child => child.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const openMenu = (which) => { if (!openList()) triggerOf(which).click(); return openList(); };
  const pickModel = (which, agent, id) => { openMenu(which); clickChevron(rowOf(which, agent)); modelOf(which, agent, id).click(); };
  const openLevels = (which, agent, id) => { openMenu(which); clickChevron(rowOf(which, agent)); clickChevron(modelOf(which, agent, id)); };
  const pickLevel = (which, agent, id, level) => {
    openLevels(which, agent, id);
    levelsOf(which, agent).find(el => el.dataset.effort === level).click();
  };
  const checkedLevel = (which, agent) => levelsOf(which, agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.effort ?? null;
  const remembered = () => JSON.parse(localStorage.getItem('tipatask-agent-picks:/proj/a') || '{}');
  const send = (text) => {
    query('.task-chat-input').value = text;
    query('.task-chat-input').dispatchEvent(new Event('input', { bubbles: true }));
    query('.task-chat-send').click();
  };

  // 1. No chat yet, opened with a model: the start gate shows with that model selected and nothing
  //    is sent — no agent until Start chat. Start sends one frame on that model, once, and only
  //    then saves it as the sticky choice.
  localStorage.setItem('tipatask-task-chat-model', 'claude:sonnet');
  await taskChat.open('TPT1', { model: 'codex:gpt-5.1' }); // no workspace bridge: the standalone window
  let socket = sockets.at(-1);
  assert.match(socket.url, /taskId=taskChat%3ATPT1/);
  assert.equal(socket.sent.length, 0, 'nothing is sent before the server says whether the chat exists');
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0, 'opening spawns no agent');
  assert.equal(gateShown(), true, 'the start gate shows');
  assert.ok(query('.task-chat-panel').classList.contains('task-chat-panel--gated'));
  assert.equal(selectionOf('gate'), 'codex:gpt-5.1', 'the gate picker holds the preselected model');
  assert.deepEqual(triggerTags('gate'), ['Codex', 'gpt-5.1', 'medium'], 'no level picked: the level a Codex turn runs at');
  // Both pickers: the task chat's own models only, under Task Edit's agent names and icons, every
  // model opening the effort levels — with Default for Claude Code and Codex, whose own levels
  // the menu cannot name.
  const taskEdit = document.createElement('div');
  taskEdit.innerHTML = board.renderAgentPicker('agentAssignee', '', false, ['claude', 'codex', 'pi']);
  const taskEditIcon = agent => taskEdit.querySelector(`.agent-picker-option[data-value="${agent}"] > svg`).outerHTML;
  for (const which of ['gate', 'composer']) {
    assert.deepEqual(offeredModels(which), ['claude:sonnet', 'claude:opus', 'codex:gpt-5.1', 'pi:qwen'], `${which}: the task chat's own models only`);
    assert.deepEqual(rowsOf(which).map(row => row.querySelector(':scope > span').textContent), ['Claude Code', 'Codex', 'Pi'], `${which}: Task Edit's names`);
    for (const agent of ['claude', 'codex', 'pi']) {
      assert.equal(rowOf(which, agent).querySelector(':scope > svg').outerHTML, taskEditIcon(agent), `${which}: the Task Edit ${agent} icon`);
      assert.ok([...rowOf(which, agent).querySelectorAll('.agent-picker-model')].every(el => el.getAttribute('aria-haspopup') === 'menu'), `${which}: ${agent} models open levels`);
      assert.deepEqual(levelsOf(which, agent).map(el => el.dataset.effort),
        agent === 'pi' ? ['low', 'medium', 'high', 'max'] : ['low', 'medium', 'high', 'max', 'inherit'], `${which}: ${agent} levels`);
    }
  }
  assert.equal(levelsOf('gate', 'claude').at(-1).textContent, 'Default (xhigh)');
  assert.equal(triggerOf('gate').getAttribute('aria-labelledby'), 'task-chat-start-model-label task-chat-start-model-trigger');
  assert.equal(query('#task-chat-start-model-label').textContent, 'Model');
  assert.equal(query('.task-chat-start-note').hidden, true);
  assert.equal(stored(), 'claude:sonnet', 'a preselection is not saved until Start chat runs it');
  query('.task-chat-start-go').click();
  query('.task-chat-start-go').click();
  assert.deepEqual(socket.sent, [{ type: 'start-task-chat', model: 'codex:gpt-5.1', effort: null }],
    'Start chat launches the selected model once, at the server\'s default level: none was picked');
  assert.equal(gateShown(), false);
  assert.equal(stored(), 'codex:gpt-5.1', 'the started model is the sticky choice now');
  assert.ok(query('.task-chat-panel').classList.contains('task-chat-panel--running'), 'the opening turn runs');
  assert.equal(triggerOf('composer').disabled, true, 'the Model picker is locked while a turn runs');
  // The opening turn lands; the picker unlocks, and a Max pick of the composer's menu changes the
  // level — the trigger shows it, the gate's picker follows, and the next message carries it.
  socket.frame({ type: 'objective-result', content: 'Here is what I see.' });
  socket.frame({ type: 'chat-ready' });
  await settle();
  assert.equal(triggerOf('composer').disabled, false);
  pickLevel('composer', 'codex', 'gpt-5.1', 'max');
  assert.equal(openList(), null, 'the pick closes the menu');
  assert.deepEqual(triggerTags('composer'), ['Codex', 'gpt-5.1', 'max']);
  assert.deepEqual(triggerTags('gate'), ['Codex', 'gpt-5.1', 'max'], 'one selection');
  assert.deepEqual(remembered().codex, { model: 'gpt-5.1', effort: 'max' }, 'the level pick is remembered for the project');
  send('Go on');
  assert.deepEqual(socket.sent.at(-1), { type: 'task-chat-message', content: 'Go on', model: 'codex:gpt-5.1', effort: 'max' });
  socket.frame({ type: 'chat-ready' });
  // The preselection is applied once: a dropped socket's Retry reconnects to the gate.
  socket.onclose?.();
  await settle();
  const retry = query('.task-chat-retry');
  assert.ok(retry, 'the disconnect notice offers a reconnect');
  retry.click();
  const again = sockets.at(-1);
  assert.notEqual(again, socket);
  again.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(again.sent.length, 0, 'no start frame');
  assert.equal(gateShown(), true);
  taskChat.close();

  // Reopened, a new chat's gate shows the remembered level checked, and Start runs it.
  await taskChat.open('TPT1');
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.deepEqual(triggerTags('gate'), ['Codex', 'gpt-5.1', 'max']);
  assert.equal(modelOf('gate', 'codex', 'gpt-5.1').dataset.checkedEffort, 'max');
  openLevels('gate', 'codex', 'gpt-5.1');
  assert.equal(checkedLevel('gate', 'codex'), 'max', 'the remembered level is checked');
  triggerOf('gate').click();
  assert.equal(openList(), null);
  query('.task-chat-start-go').click();
  assert.deepEqual(socket.sent, [{ type: 'start-task-chat', model: 'codex:gpt-5.1', effort: 'max' }]);
  taskChat.close();

  // Cancel on the gate closes the window and sends nothing.
  await taskChat.open('TPT1', { model: 'pi:qwen' });
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(gateShown(), true);
  query('.task-chat-start-cancel').click();
  await settle();
  assert.equal(socket.sent.length, 0, 'Cancel starts nothing');
  assert.equal(query('.task-chat-start'), null, 'Cancel closes the chat');
  assert.equal(stored(), 'codex:gpt-5.1', 'a cancelled preselection is not saved');

  // 2. The chat exists: its transcript comes back, nothing is started, and the pick answers the
  //    next message even though the server's own selection was another model. The session's
  //    level, as the server names it, goes as far as Pi takes it: here none.
  await taskChat.open('TPT1', { model: 'pi:qwen' });
  socket = sockets.at(-1);
  socket.frame({
    type: 'chat-history-reset',
    running: false,
    objectiveSelection: 'codex:gpt-5.1',
    objectiveEffort: null,
    messages: [
      { role: 'user', content: 'seed', seed: true },
      { role: 'user', content: 'Earlier question' },
      { role: 'assistant', content: 'Earlier answer' },
    ],
  });
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0, 'an existing chat is not started again');
  assert.equal(gateShown(), false);
  assert.ok(query('.task-chat-messages').textContent.includes('Earlier answer'), 'the transcript stays');
  assert.equal(selectionOf('composer'), 'pi:qwen');
  assert.deepEqual(triggerTags('composer'), ['Pi', 'qwen', null], 'no level: a Pi turn runs none');
  assert.equal(stored(), 'pi:qwen', 'the pick is the sticky choice now');
  send('Next question');
  assert.deepEqual(socket.sent, [{ type: 'task-chat-message', content: 'Next question', model: 'pi:qwen', effort: null }]);
  taskChat.close();

  // An existing chat reopened shows the level its session runs at, checked, and keeps sending it.
  await taskChat.open('TPT1');
  socket = sockets.at(-1);
  socket.frame({ type: 'chat-history-reset', running: false, objectiveSelection: 'claude:sonnet', objectiveEffort: 'high', messages: [{ role: 'user', content: 'seed', seed: true }] });
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.deepEqual(triggerTags('composer'), ['Claude Code', 'sonnet', 'high']);
  openLevels('composer', 'claude', 'sonnet');
  assert.equal(checkedLevel('composer', 'claude'), 'high');
  levelsOf('composer', 'claude').find(el => el.dataset.effort === 'inherit').click();
  assert.deepEqual(triggerTags('composer'), ['Claude Code', 'sonnet', 'inherit'], 'Default: the CLI\'s own level');
  send('And now?');
  assert.deepEqual(socket.sent, [{ type: 'task-chat-message', content: 'And now?', model: 'claude:sonnet', effort: 'inherit' }]);
  taskChat.close();

  // 3. A model the server does not offer (here Pi's tool-less row) starts nothing: the gate shows,
  //    naming the missed model, with the chat's own default selected; Start then works as before.
  await taskChat.open('TPT1', { model: 'pi:notools' });
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0);
  assert.equal(gateShown(), true);
  const note = query('.task-chat-start-note');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /notools is not available for chat right now/);
  const gateModel = selectionOf('gate');
  assert.notEqual(gateModel, 'pi:notools', 'never the refused pick');
  assert.ok(['claude:sonnet', 'claude:opus', 'codex:gpt-5.1', 'pi:qwen'].includes(gateModel), 'one of the offered models');
  assert.notEqual(stored(), 'pi:notools', 'the refused pick is not remembered');
  query('.task-chat-start-go').click();
  assert.deepEqual(socket.sent, [{ type: 'start-task-chat', model: gateModel, effort: remembered()[gateModel.split(':')[0]]?.effort ?? null }]);
  taskChat.close();

  // Picking another model on the gate clears the note.
  await taskChat.open('TPT1', { model: 'codex:retired' });
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(query('.task-chat-start-note').hidden, false);
  pickModel('gate', 'pi', 'qwen');
  assert.equal(selectionOf('gate'), 'pi:qwen');
  assert.equal(query('.task-chat-start-note').hidden, true);
  taskChat.close();

  // 4. Without a model (the card Discuss button, every other opener) the gate shows the saved choice.
  localStorage.setItem('tipatask-task-chat-model', 'pi:qwen');
  const readsBefore = historyReads();
  await taskChat.open('TPT1');
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0);
  assert.equal(gateShown(), true);
  assert.equal(selectionOf('gate'), 'pi:qwen', 'the saved choice is selected');
  query('.task-chat-start-go').click();
  assert.deepEqual(socket.sent, [{ type: 'start-task-chat', model: 'pi:qwen', effort: null }], 'the saved choice is the selection');
  assert.equal(historyReads(), readsBefore + 1, 'the gate reads its history picker');
  taskChat.close();

  // 5. A workspace pane: mounted with a model it shows the gate with that model selected; a
  //    model for the chat already mounted there only changes the gate's selection.
  const host = document.createElement('div');
  document.body.appendChild(host);
  let handle = taskChat.mount(host, 'TPT2', { onOpenTask() {}, onClosed() {}, launch: { model: 'claude:sonnet' } });
  socket = sockets.at(-1);
  assert.match(socket.url, /taskId=taskChat%3ATPT2/);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0, 'mounting spawns no agent');
  assert.equal(gateShown(), true);
  assert.equal(selectionOf('gate'), 'claude:sonnet');
  handle.dispose();
  handle = taskChat.mount(host, 'TPT2', { onOpenTask() {}, onClosed() {} });
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(gateShown(), true, 'no model: the gate');
  handle.launch({ model: 'codex:gpt-5.1' });
  assert.equal(socket.sent.length, 0, 'a later model on the gate starts nothing');
  assert.equal(gateShown(), true);
  assert.equal(selectionOf('gate'), 'codex:gpt-5.1');
  query('.task-chat-start-go').click();
  assert.deepEqual(socket.sent, [{ type: 'start-task-chat', model: 'codex:gpt-5.1', effort: 'max' }], 'Codex\'s remembered level');
  assert.equal(gateShown(), false);
  // A later pick for that running chat only changes the next message's model.
  handle.launch({ model: 'codex:gpt-5.1' });
  assert.equal(socket.sent.length, 1);
  assert.equal(selectionOf('composer'), 'codex:gpt-5.1');
  // A model that arrives before the server's first frame waits for it, and still starts nothing.
  handle.dispose();
  handle = taskChat.mount(host, 'TPT2', { onOpenTask() {}, onClosed() {} });
  socket = sockets.at(-1);
  handle.launch({ model: 'pi:qwen' });
  assert.equal(socket.sent.length, 0);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(socket.sent.length, 0);
  assert.equal(gateShown(), true);
  assert.equal(selectionOf('gate'), 'pi:qwen');
  handle.dispose();

  // 6. (TPT9583) The × asks whether to end the chat's session or only collapse the window, and
  //    remembers the answer when told to; Escape and a click beside the window collapse without
  //    asking and never end a session, whatever is remembered.
  const CLOSE_KEY = 'tipatask-task-chat-close-choice';
  const closeDialog = () => query('.task-chat-close-modal');
  const chooseClose = choice => closeDialog().querySelector(`[data-close-choice="${choice}"]`).click();
  const ends = () => sockets.filter(s => /[?&]terminate=1(&|$)/.test(s.url));
  let sessionReads = 0;
  window.TipTask.fetchActiveSessions = () => { sessionReads++; return Promise.resolve(); };
  // An existing chat: the server sends its transcript, then `config`.
  const openExisting = async (key) => {
    await taskChat.open(key);
    const s = sockets.at(-1);
    s.frame({
      type: 'chat-history-reset', running: false, objectiveSelection: 'claude:sonnet',
      messages: [{ role: 'user', content: 'seed', seed: true }, { role: 'user', content: 'Close question' }, { role: 'assistant', content: 'Close answer' }],
    });
    s.frame({ type: 'config', objectiveProviders: PROVIDERS });
    await settle();
    return s;
  };
  // The ended session's socket answers `session-ended` (terminateTaskSession() waits for it).
  const confirmEnd = async (sessionId) => {
    const ending = ends().at(-1);
    assert.match(ending.url, new RegExp(`taskId=${encodeURIComponent(sessionId)}&`));
    ending.frame({ type: 'session-ended', taskId: sessionId });
    await settle();
    assert.equal(ending.readyState, FakeWebSocket.CLOSED);
  };
  localStorage.removeItem(CLOSE_KEY);

  // The × asks: the window's own dialog over the chat, Minimize focused, the box clear. (A press
  // of the × focuses it, as in Chromium; a script's click() does not.)
  socket = await openExisting('TPT4');
  query('.task-chat-close').focus();
  query('.task-chat-close').click();
  assert.ok(closeDialog(), 'the × asks');
  assert.ok(closeDialog().parentElement.classList.contains('modal-overlay--over-chat'));
  assert.equal(closeDialog().getAttribute('role'), 'dialog');
  assert.equal(query('#task-chat-close-title').textContent, 'Close this chat?');
  assert.deepEqual([...closeDialog().querySelectorAll('.modal-buttons button')].map(b => b.textContent), ['Terminate', 'Cancel', 'Minimize']);
  assert.equal(query('.task-chat-close-remember').textContent.trim(), 'Remember my choice');
  assert.equal(query('.task-chat-close-remember-box').checked, false);
  assert.match(query('.task-chat-close-hint').textContent, /^To be asked again later, hold (Option|Alt) while you click ×\.$/);
  assert.equal(document.activeElement === closeDialog().querySelector('[data-close-choice="minimize"]'), true, 'Minimize takes the focus');
  // Cancel, and Escape on the dialog, close the dialog alone.
  closeDialog().querySelector('.btn-cancel').click();
  await settle();
  assert.equal(closeDialog(), null);
  assert.ok(query('.task-chat-modal'), 'Cancel keeps the window');
  assert.equal(document.activeElement === query('.task-chat-close'), true, 'the focus is back on the ×');
  query('.task-chat-close').click();
  closeDialog().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await settle();
  assert.equal(closeDialog(), null, 'Escape cancels the dialog');
  assert.ok(query('.task-chat-modal'), 'and leaves the window open');
  assert.equal(socket.readyState, FakeWebSocket.OPEN);
  assert.deepEqual(socket.sent, []);

  // Minimize collapses the window exactly as Escape does: the socket detaches, nothing is killed,
  // and the reopened chat has its transcript back without a new start frame.
  query('.task-chat-close').click();
  chooseClose('minimize');
  await settle();
  assert.equal(closeDialog(), null);
  assert.equal(query('.task-chat-modal'), null, 'Minimize collapses the window');
  assert.equal(socket.readyState, FakeWebSocket.CLOSED);
  assert.deepEqual(socket.sent, [], 'no kill frame');
  assert.equal(ends().length, 0, 'the session is not ended');
  assert.equal(localStorage.getItem(CLOSE_KEY), null, 'nothing remembered: the box was clear');
  socket = await openExisting('TPT4');
  assert.ok(query('.task-chat-messages').textContent.includes('Close answer'), 'the same transcript');
  assert.equal(gateShown(), false);
  assert.deepEqual(socket.sent, [], 'no new start frame');

  // Terminate closes the window, then ends the session over the left menu's End path: a
  // terminate socket of its own (the chat socket only detaches), then the session list is re-read.
  sessionReads = 0;
  query('.task-chat-close').click();
  chooseClose('terminate');
  await settle();
  assert.equal(query('.task-chat-modal'), null, 'Terminate closes the window');
  assert.deepEqual(socket.sent, [], 'the chat socket only detaches');
  assert.equal(ends().length, 1, 'the session is ended');
  await confirmEnd('taskChat:TPT4');
  assert.ok(sessionReads >= 1, 'the left menu is read again');
  assert.equal(localStorage.getItem(CLOSE_KEY), null);

  // "Remember my choice": the next × applies the answer without asking.
  socket = await openExisting('TPT4');
  query('.task-chat-close').click();
  query('.task-chat-close-remember-box').checked = true;
  chooseClose('minimize');
  await settle();
  assert.equal(localStorage.getItem(CLOSE_KEY), 'minimize', 'the answer is remembered');
  assert.equal(query('.task-chat-modal'), null);
  socket = await openExisting('TPT4');
  query('.task-chat-close').click();
  await settle();
  assert.equal(closeDialog(), null, 'a remembered answer does not ask');
  assert.equal(query('.task-chat-modal'), null, 'it minimizes');
  assert.equal(ends().length, 1, 'no session end');

  // Alt / Option held asks again over the remembered answer, its box ticked; Terminate is
  // remembered from then on, and the next × ends the session without asking.
  socket = await openExisting('TPT4');
  query('.task-chat-close').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));
  assert.ok(closeDialog(), 'Alt asks again');
  assert.equal(query('.task-chat-close-remember-box').checked, true);
  chooseClose('terminate');
  await settle();
  assert.equal(localStorage.getItem(CLOSE_KEY), 'terminate');
  assert.equal(ends().length, 2);
  await confirmEnd('taskChat:TPT4');
  socket = await openExisting('TPT4');
  query('.task-chat-close').click();
  await settle();
  assert.equal(closeDialog(), null, 'remembered Terminate does not ask');
  assert.equal(query('.task-chat-modal'), null);
  assert.deepEqual(socket.sent, []);
  assert.equal(ends().length, 3, 'it ends the session');
  await confirmEnd('taskChat:TPT4');

  // With Terminate remembered, Escape and a click beside the window still only collapse it: no
  // dialog, no kill frame, no session end.
  socket = await openExisting('TPT4');
  query('.task-chat-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await settle();
  assert.equal(closeDialog(), null, 'Escape never asks');
  assert.equal(query('.task-chat-modal'), null, 'Escape collapses the window');
  assert.equal(socket.readyState, FakeWebSocket.CLOSED);
  assert.deepEqual(socket.sent, [], 'no kill frame');
  socket = await openExisting('TPT4');
  query('.task-chat-backdrop').click();
  await settle();
  assert.equal(closeDialog(), null, 'a click beside the window never asks');
  assert.equal(query('.task-chat-modal'), null, 'it collapses the window');
  assert.deepEqual(socket.sent, [], 'no kill frame');
  assert.equal(ends().length, 3, 'neither ends the session');
  assert.equal(localStorage.getItem(CLOSE_KEY), 'terminate', 'the remembered answer stays');

  // An answer given with the box cleared forgets the remembered one; a value that is not an
  // answer asks again.
  socket = await openExisting('TPT4');
  query('.task-chat-close').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true }));
  query('.task-chat-close-remember-box').checked = false;
  chooseClose('minimize');
  await settle();
  assert.equal(localStorage.getItem(CLOSE_KEY), null, 'cleared: forgotten');
  assert.equal(ends().length, 3);
  localStorage.setItem(CLOSE_KEY, 'explode');
  socket = await openExisting('TPT4');
  query('.task-chat-close').click();
  assert.ok(closeDialog(), 'an unknown remembered value asks again');
  assert.equal(query('.task-chat-close-remember-box').checked, false);
  // The window going away under the dialog answers it with Cancel.
  socket.frame({ type: 'detached' });
  await settle();
  assert.equal(closeDialog(), null, 'the dialog leaves with its window');
  assert.equal(query('.task-chat-modal'), null);
  assert.equal(ends().length, 3);
  localStorage.removeItem(CLOSE_KEY);

  // A chat with no session to end closes without asking: the start gate, an ended chat.
  await taskChat.open('TPT5');
  socket = sockets.at(-1);
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  assert.equal(gateShown(), true);
  query('.task-chat-close').click();
  await settle();
  assert.equal(closeDialog(), null, 'the gate has no session to end');
  assert.equal(query('.task-chat-modal'), null);
  socket = await openExisting('TPT4');
  socket.frame({ type: 'chat-ended' });
  await settle();
  query('.task-chat-close').click();
  await settle();
  assert.equal(closeDialog(), null, 'an ended chat has none either');
  assert.equal(query('.task-chat-modal'), null);
  assert.equal(ends().length, 3);

  // The workspace's × on the Chat pane comes in through the handle with the workspace's closer.
  // A closer that keeps the workspace (an unsaved draft kept) leaves the session running.
  const pane = document.createElement('div');
  document.body.appendChild(pane);
  handle = taskChat.mount(pane, 'TPT6', { onOpenTask() {}, onClosed() {} });
  socket = sockets.at(-1);
  socket.frame({ type: 'chat-history-reset', running: true, objectiveSelection: 'claude:sonnet', messages: [{ role: 'user', content: 'seed', seed: true }] });
  socket.frame({ type: 'config', objectiveProviders: PROVIDERS });
  await settle();
  let collapses = 0;
  let request = handle.requestClose(() => { collapses++; return false; });
  assert.ok(closeDialog(), 'the workspace × asks while a turn runs');
  assert.ok(closeDialog().parentElement.classList.contains('modal-overlay--over-modal'), 'over the workspace');
  chooseClose('terminate');
  await request;
  await settle();
  assert.equal(collapses, 1, 'the workspace is asked to close');
  assert.equal(ends().length, 3, 'it stayed open: the session is not ended');
  assert.ok(pane.querySelector('.task-chat-embed'), 'the chat stays mounted');
  request = handle.requestClose(() => { collapses++; handle.dispose(); return true; });
  chooseClose('terminate');
  await request;
  await settle();
  assert.equal(collapses, 2);
  assert.equal(pane.querySelector('.task-chat-embed'), null, 'the workspace closed');
  assert.deepEqual(socket.sent, [], 'the chat socket only detached');
  assert.equal(ends().length, 4, 'then the session is ended');
  await confirmEnd('taskChat:TPT6');
  // A handle whose chat is gone hands the close straight to the workspace.
  request = handle.requestClose(() => { collapses++; return true; });
  assert.equal(closeDialog(), null);
  await request;
  assert.equal(collapses, 3);
  pane.remove();
  window.TipTask.fetchActiveSessions = () => Promise.resolve();

  // 7. With the workspace bridge loaded, open() routes there and the model travels as the Chat
  //    pane's launch; a value that is not "provider:model" is no model.
  const routes = [];
  window.TipTask.openTaskWorkspace = (key, opts) => { routes.push([key, opts]); };
  await taskChat.open('TPT3', { model: 'codex:gpt-5.1' });
  await taskChat.open('TPT3');
  await taskChat.open('TPT3', { model: 'codex' });
  assert.deepEqual(routes, [
    ['TPT3', { pane: 'chat', chat: { model: 'codex:gpt-5.1' } }],
    ['TPT3', { pane: 'chat' }],
    ['TPT3', { pane: 'chat' }],
  ]);
  console.log('TPT9271_CHAT_LAUNCH_PASS');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
  process.exit(exitCode);
}
