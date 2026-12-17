import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Client half of the task chat WS contract. task-chat.js pulls in DOM modules, so these are
// source-scan guards on its wiring; the pure decisions are covered in task-chat-model.test.js
// and the server half in src/server/task-chat-wiring.test.js.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const taskChat = read('./task-chat.js');
const styles = read('./styles.css');
const index = read('./index.js');
const wsHandlers = read('../server/ws-handlers.js');
const editModal = read('./task-edit-modal.js');
const taskCard = read('./task-card.js');
const dialogFocus = read('./dialog-focus.js');
const widgets = read('../server/task-chat-widgets.js');
const { WS_SEND_TYPES, WS_RECV_TYPES } = await import('./ws-client.js');
const { LOCALES } = await import('./i18n.js');

test('ws-client: task chat message types match the strings the server handles', () => {
  assert.equal(WS_SEND_TYPES.START_TASK_CHAT, 'start-task-chat');
  assert.equal(WS_SEND_TYPES.TASK_CHAT_MESSAGE, 'task-chat-message');
  assert.equal(WS_SEND_TYPES.TASK_CHAT_ANSWER, 'task-chat-answer');
  for (const type of [WS_SEND_TYPES.START_TASK_CHAT, WS_SEND_TYPES.TASK_CHAT_MESSAGE, WS_SEND_TYPES.TASK_CHAT_ANSWER]) {
    assert.ok(wsHandlers.includes(`msg.type === '${type}'`), `ws-handlers.js handles ${type}`);
  }
  assert.equal(WS_RECV_TYPES.TASK_CHAT_DIALOG, 'task-chat-dialog');
  assert.equal(WS_RECV_TYPES.TASK_CHAT_TOOL, 'task-chat-tool');
  assert.equal(WS_RECV_TYPES.TASK_CHAT_TASK, 'task-chat-task');
  for (const type of [WS_RECV_TYPES.TASK_CHAT_DIALOG, WS_RECV_TYPES.TASK_CHAT_TOOL, WS_RECV_TYPES.TASK_CHAT_TASK]) {
    assert.ok(widgets.includes(`type: '${type}'`), `task-chat-widgets.js emits ${type}`);
  }
});

test('ws-client: the hand-edit message is one string in both directions and the server handles it', () => {
  assert.equal(WS_SEND_TYPES.TASK_CHAT_TASK_EDITED, 'task-chat-task-edited');
  assert.equal(WS_RECV_TYPES.TASK_CHAT_TASK_EDITED, 'task-chat-task-edited');
  assert.ok(wsHandlers.includes("msg.type === 'task-chat-task-edited' && session.type === 'taskChat'"));
  assert.ok(wsHandlers.includes("type: 'task-chat-task-edited'"), 'and answers with the task it read back');
});

test('task-chat.js: the three widget renderers exist and every widget frame repaints where it is drawn', () => {
  for (const fn of ['renderDialogWidget', 'renderTaskWidget', 'renderToolChip', 'paintWidgets', 'paintAssistant']) {
    assert.match(taskChat, new RegExp(`function ${fn}\\(`), `${fn}() is defined`);
  }
  const caseBody = (type) => {
    const start = taskChat.indexOf(`case WS_RECV_TYPES.${type}: {`);
    assert.notEqual(start, -1, `${type} is handled`);
    return taskChat.slice(start, taskChat.indexOf('\n    case ', start + 1));
  };
  // Task cards and dialogs live in the widget slot; (TPT9383) tool chips and segment boundaries
  // in the reply's flow, between the runs of text.
  for (const type of ['TASK_CHAT_DIALOG', 'TASK_CHAT_TASK']) assert.match(caseBody(type), /paintWidgets\(m\)/, `${type} repaints the widgets`);
  for (const type of ['TASK_CHAT_TOOL', 'TASK_CHAT_SEGMENT']) assert.match(caseBody(type), /paintAssistant\(m\)/, `${type} repaints the reply`);
  assert.equal(WS_RECV_TYPES.TASK_CHAT_SEGMENT, 'task-chat-segment');
  assert.ok(widgets.includes("type: 'task-chat-segment'"), 'task-chat-widgets.js emits task-chat-segment');
  assert.match(taskChat, /WS_RECV_TYPES\.TASK_CHAT_SEGMENT,\n\]\);/, 'a segment frame is a turn frame');
});

test('task-chat.js: the objective check\'s frame opens a running turn with its own status line, in every locale', () => {
  assert.equal(WS_RECV_TYPES.TASK_CHAT_OBJECTIVE_CHECK, 'task-chat-objective-check');
  assert.ok(wsHandlers.includes("type: 'task-chat-objective-check'"), 'ws-handlers.js sends it');
  const start = taskChat.indexOf('case WS_RECV_TYPES.TASK_CHAT_OBJECTIVE_CHECK: {');
  assert.notEqual(start, -1, 'task-chat.js handles it');
  const body = taskChat.slice(start, taskChat.indexOf('\n    case ', start + 1));
  assert.match(body, /finishStreaming\(\);\s*const m = ensureStreaming\(\);\s*m\.objectiveCheck = true;\s*setRunning\(true\);\s*setStatus\(t\('taskChat\.status\.objectiveCheck'\)\);/);
  assert.match(taskChat, /WS_RECV_TYPES\.TASK_CHAT_OBJECTIVE_CHECK, WS_RECV_TYPES\.TASK_CHAT_SEGMENT,\n\]\);/, 'a turn frame');
  // A reattach during the check shows the same line; Stop leaves no typed message to restore.
  assert.match(taskChat, /isObjectiveCheckTurn\(msg\.messages\[msg\.messages\.length - 1\]\)/);
  assert.match(taskChat, /if \(partial && partial\.objectiveCheck\) return;/);
  for (const locale of ['en', 'uk', 'zh', 'es']) {
    const text = LOCALES[locale]['taskChat.status.objectiveCheck'];
    assert.ok(typeof text === 'string' && text.trim() && text.endsWith('…'), `${locale} has the status line`);
  }
});

test('task-chat.js: a dialog answer goes out as task-chat-answer with the model selection and its effort', () => {
  assert.match(taskChat, /wsSend\(ws, WS_SEND_TYPES\.TASK_CHAT_ANSWER, \{ \.\.\.submission, model: selection \|\| undefined, effort: sentEffort\(\) \}\)/);
  assert.equal(taskChat.split('WS_SEND_TYPES.TASK_CHAT_ANSWER').length - 1, 1, 'sent from one place');
});

test('task-chat.js: a task card reuses the board card and opens the edit modal editable, without footer actions', () => {
  assert.match(taskChat, /import \{ renderCard \} from '\.\/task-card\.js'/);
  assert.match(taskChat, /renderCard\(task, \{ preview: true \}\)/);
  const opener = taskChat.slice(taskChat.indexOf('function openTaskFromChat('), taskChat.indexOf('function lastTurnMessage('));
  assert.match(opener, /openTaskEditModal\(key, \{/);
  assert.match(opener, /hideActions: true/);
  assert.doesNotMatch(opener, /readOnly/);
  assert.match(opener, /wsSend\(ws, WS_SEND_TYPES\.TASK_CHAT_TASK_EDITED, \{ taskKey: key \}\)/);
});

test('task-edit-modal.js: hideActions drops Start and the manage actions, onSaved fires after the write', () => {
  assert.match(editModal, /const hideActions = !!_modalState\.callbacks\.hideActions;/);
  assert.match(editModal, /const showStart = _shouldShowModalStart\(draft\);/);
  assert.match(editModal, /function _shouldShowModalStart\(task\) \{[\s\S]*?!callbacks\.hideActions/);
  assert.match(editModal, /\$\{hideActions \|\| cachedForEdit \? '' : `<div class="modal-actions-manage"/);
  const update = editModal.indexOf('updateResult = await api.tasks.update(taskId, patch);');
  const saved = editModal.indexOf('callbacks.onSaved?.(taskId)');
  const stale = editModal.indexOf('if (_modalState !== st) return true;', saved);
  assert.ok(update !== -1 && saved > update && saved < stale, 'between the write and the stale-modal early return');
});

test('stacking: the chat marks the body, lifts the edit modal above itself and yields Escape to the top layer', () => {
  assert.match(taskChat, /document\.body\.classList\.add\('task-chat-open'\)/);
  assert.match(taskChat, /document\.body\.classList\.remove\('task-chat-open'\)/);
  // (TPT9344) An Escape a higher layer (Settings) already handled never also closes the chat.
  assert.match(taskChat, /e\.key !== 'Escape' \|\| e\.defaultPrevented \|\| !focusHandle \|\| !focusHandle\.isTop\(\)/);
  assert.match(taskChat, /document\.addEventListener\('keydown', keyHandler, true\)/);
  assert.match(taskChat, /document\.removeEventListener\('keydown', keyHandler, true\)/);
  assert.match(dialogFocus, /isTop: \(\) => top\(\) === layer/);
  const chatZ = Number(/\.task-chat-modal \{[^}]*?z-index: (\d+)/.exec(styles)[1]);
  const lifted = Number(/body\.task-chat-open \.task-edit-overlay \{ z-index: (\d+); \}/.exec(styles)[1]);
  assert.ok(lifted > chatZ, 'above the chat window');
  assert.ok(lifted < 3200, 'below the edit modal\'s portaled dropdowns');
});

// (TPT9551) The Model fields are the shared agent picker, sized like the New Objective field: a
// pill in the composer. A narrow slot drops the effort's word, then the model's name, then the
// agent's, and nothing paints past the trigger.
test('styles.css: the chat Model picker keeps inside its slot, dropping parts in order when narrow', () => {
  assert.doesNotMatch(styles, /\.chat-model-selector select/, 'no select rules left for the chat');
  const rule = (selector) => {
    const at = styles.indexOf(`${selector} {`);
    assert.ok(at >= 0, `rule found: ${selector}`);
    return styles.slice(at, styles.indexOf('}', at));
  };
  assert.match(rule('.task-chat-panel .task-chat-model-trigger'), /min-width: 0;[\s\S]*max-width: 100%;[\s\S]*border-radius: 8px;/);
  assert.match(rule('.task-chat-panel .task-chat-selector-slot .task-chat-model-trigger'), /border-radius: 999px;/);
  assert.match(styles, /\.task-chat-panel \.task-chat-model-trigger \{ overflow: hidden; \}/);
  assert.match(styles, /\.task-chat-panel \.task-chat-model-trigger \.agent-picker-label \{ flex: 0 0 auto; \}/, 'the agent never shares the model\'s shrink');
  assert.match(rule('  .task-chat-start-model'), /container: task-chat-model \/ inline-size;/, 'the gate slot is a container');
  assert.equal((styles.match(/\.task-chat-selector-slot \{ flex: 1; container: task-chat-model \/ inline-size; \}/g) || []).length, 2,
    'the composer slot is one where it fills the row: phone width and the slim column');
  const steps = [...styles.matchAll(/@container task-chat-model \(max-width: ([\d.]+)rem\) \{([\s\S]*?)\n {2}\}/g)]
    .map(([, width, body]) => [Number(width), body]);
  assert.deepEqual(steps.map(([width]) => width), [19.5, 14, 9], 'three steps, widest first');
  assert.match(steps[0][1], /\.task-chat-model-trigger \.agent-picker-effort-text,\s*\.task-chat-start-model \.chat-model-selector label \{[^}]*clip: rect\(0 0 0 0\)/);
  assert.match(steps[1][1], /\.task-chat-model-trigger \.agent-picker-model-tag \{[^}]*clip: rect\(0 0 0 0\)/);
  assert.match(steps[1][1], /\.agent-picker-label \{[^}]*flex: 0 1 auto;[^}]*text-overflow: ellipsis;/, 'then the agent may shorten');
  assert.match(steps[2][1], /\.task-chat-model-trigger \.agent-picker-label \{[^}]*clip: rect\(0 0 0 0\)/);
  for (const [, body] of steps) assert.doesNotMatch(body, /display: none/, 'hidden parts stay in the accessible name');
});

// (TPT9344) Settings opened with ⌘, over a standalone chat window paints above it, and the
// dialogs Settings opens itself (action confirms --over-settings) stay above Settings.
test('styles.css: Settings over a chat window stacks above it and below its own confirms', () => {
  const zOf = (re, what) => {
    const m = re.exec(styles);
    assert.ok(m, `rule found: ${what}`);
    return Number(m[1]);
  };
  const chatZ = zOf(/\.task-chat-modal \{[^}]*?z-index: (\d+)/, '.task-chat-modal');
  const liftedEdit = zOf(/body\.task-chat-open \.task-edit-overlay \{ z-index: (\d+); \}/, 'lifted .task-edit-overlay');
  const settingsZ = zOf(/(?:^|,)\s*body\.task-chat-open #settings-modal \{\s*z-index: (\d+);/m, 'body.task-chat-open #settings-modal');
  const confirmZ = zOf(/\.modal-overlay--over-settings,[^{]*\{\s*z-index: (\d+);/, '.modal-overlay--over-settings');
  const agentsZ = zOf(/\n\.agents-modal \{[^}]*?z-index: (\d+)/, '.agents-modal');
  assert.ok(settingsZ > chatZ, `Settings (${settingsZ}) above the chat window (${chatZ})`);
  assert.ok(settingsZ > liftedEdit, `Settings (${settingsZ}) above a task modal opened from the chat (${liftedEdit})`);
  assert.ok(settingsZ < confirmZ, `Settings (${settingsZ}) below its --over-settings confirms (${confirmZ})`);
  assert.ok(settingsZ < agentsZ, `Settings (${settingsZ}) below Edit Agents (${agentsZ})`);
  // Its Workflow permission-mode listbox follows Settings up to that tier.
  assert.match(styles, /body\.task-chat-open #settings-modal\.open ~ \.permission-mode-select-menu\[data-portaled="1"\] \{ z-index: 3260; \}/);
});

test('styles.css: every widget variant is styled and cannot widen the transcript', () => {
  const start = styles.indexOf('/* ── Task Chat window ──');
  const block = styles.slice(start, styles.indexOf('/* ── end Task Chat window ── */'));
  for (const selector of ['.task-chat-widget {', '.task-chat-widget--tool {', '.task-chat-widget--task {', '.task-chat-widget--dialog {']) {
    assert.ok(block.includes(selector), `${selector} is in the Task Chat block`);
  }
  assert.match(block, /\.task-chat-widget \{\s*min-width: 0;\s*max-width: 100%;/);
  assert.match(block, /\.task-chat-widget--dialog \{[^}]*min-width: 0;/, 'a fieldset defaults to min-content');
  assert.match(block, /\.task-chat-tool-target \{[^}]*text-overflow: ellipsis;/);
  assert.match(block, /\.task-chat-widget--tool\.task-chat-widget--open \{ flex-basis: 100%; \}/);
});

test('task-chat.js: connects on the taskChat: / projectChat: session id and exports open/openProjectChat/close', () => {
  assert.match(taskChat, /const SESSION_PREFIX = 'taskChat:'/);
  assert.match(taskChat, /const PROJECT_SESSION_PREFIX = 'projectChat:'/);
  assert.match(taskChat, /sessionId: SESSION_PREFIX \+ key/);
  // (TPT469) One project holds several chats: projectChat:<projectId>:<chatId>.
  assert.match(taskChat, /return `\$\{PROJECT_SESSION_PREFIX\}\$\{projectId\}:\$\{Date\.now\(\)\.toString\(36\)\}\$\{rand\}`;/);
  assert.match(taskChat, /buildWsUrl\(chat\.sessionId\)/);
  assert.match(taskChat, /export async function open\(taskId, opts = \{\}\)/);
  assert.match(taskChat, /export async function openProjectChat\(\{ chatId = '' \} = \{\}\)/);
  assert.match(taskChat, /export function close\(\)/);
});

test('task-chat.js: openProjectChat() reads this window\'s project id, never a task', () => {
  const fn = taskChat.slice(taskChat.indexOf('export async function openProjectChat('), taskChat.indexOf('function openChat('));
  // Header-scoped config: the id the server checks the session id against in multi-window Electron.
  assert.match(fn, /fetch\('\/api\/project-config', \{ headers: projectHeader\(\)/);
  assert.match(fn, /cfg\.API_PROJECT_ID/);
  assert.match(fn, /if \(seq !== openSeq\) return;/, 'a superseded open does nothing');
  assert.match(fn, /showToast\(t\('taskChat\.error\.noProject'\)/);
  assert.match(fn, /kind: 'project'/);
  assert.doesNotMatch(fn, /wsSend|START_/, 'opening sends nothing');
});

test('task-chat.js: a follow-up turn carries `content`, the model selection and its effort', () => {
  assert.match(taskChat, /wsSend\(ws, WS_SEND_TYPES\.TASK_CHAT_MESSAGE, \{ content: text, model: selection \|\| undefined, effort: sentEffort\(\) \}\)/);
  assert.doesNotMatch(taskChat, /TASK_CHAT_MESSAGE, \{ text\b/);
});

test('task-chat.js: a socket with no history reset shows the start gate instead of starting', () => {
  const configCase = taskChat.slice(taskChat.indexOf("case 'config':"), taskChat.indexOf('case WS_RECV_TYPES.DATA:'));
  // (TPT9268/TPT9271) A chat opened with a model shows the gate too, that model preselected
  // (gateFromLaunch()); an existing chat only adopts the model.
  assert.match(configCase, /if \(!sawReset\) \{[\s\S]*if \(launch\) gateFromLaunch\(launch\);\s*else showStartGate\(\);[\s\S]*\} else \{\s*if \(launch\) adoptLaunchModel\(launch\);\s*focusComposer\(\);/);
  assert.doesNotMatch(configCase, /beginChat|sendStartFrame|START_/, 'no start frame from the config frame itself');
  // Only the gate's Start button begins a chat.
  assert.match(taskChat, /querySelector\('\.task-chat-start-go'\)\.addEventListener\('click', beginChat\)/);
  assert.equal(taskChat.split('beginChat(').length - 1, 1, 'beginChat() is only defined; the Start button is its one caller');
  const launchFn = taskChat.slice(taskChat.indexOf('function gateFromLaunch('), taskChat.indexOf('function adoptLaunchModel('));
  assert.match(launchFn, /if \(isSelectable\(providers, launch\.model\)\) setSelection\(launch\.model, \{ remember: false \}\);\s*else launchMissed = launch\.model;\s*showStartGate\(\);/,
    'a preselection only fills the gate; nothing starts');
  assert.doesNotMatch(launchFn, /beginChat|sendStartFrame/);
});

test('task-chat.js: dialogs repaint on every socket state change, including the config frame of a reattach', () => {
  // chat-history-reset (and a finished turn's flush) arrive before `config`, so restored dialogs
  // are built `waiting`; `config` must flip them to `open`.
  const setConnected = taskChat.slice(taskChat.indexOf('function setConnected('), taskChat.indexOf('function syncComposer('));
  assert.match(setConnected, /connected = !!value;[\s\S]*syncDialogWidgets\(\);/);
  const configCase = taskChat.slice(taskChat.indexOf("case 'config':"), taskChat.indexOf('case WS_RECV_TYPES.DATA:'));
  assert.match(configCase, /setConnected\(true\)/);
  assert.equal((taskChat.match(/^\s+connected = (true|false);/gm) || []).length, 2,
    'only openChat() and close() (no root to repaint) set the flag directly');
  // The open-state rule is the tested model helper, not a copy in the window.
  assert.match(taskChat, /dialogState\(\{ messages, message: m, dialog, connected, running \}\)/);
});

test('task-chat.js: Start sends one start frame per socket, carrying the chosen model and its effort', () => {
  const begin = taskChat.slice(taskChat.indexOf('function beginChat()'), taskChat.indexOf('function focusComposer()'));
  assert.match(begin, /if \(!awaitingStart \|\| starting \|\| !connected \|\| !ws \|\| noUsableModel\(\)\) return;\s*starting = true;\s*awaitingStart = false;/);
  assert.match(begin, /sendStartFrame\(\);/);
  assert.match(taskChat, /const type = isProjectChat\(\) \? WS_SEND_TYPES\.START_PROJECT_CHAT : WS_SEND_TYPES\.START_TASK_CHAT;\s*wsSend\(ws, type, historyId \? \{ historyId \} : \{ model: selection \|\| undefined, effort: sentEffort\(\) \}\);/);
  assert.equal(taskChat.split('WS_SEND_TYPES.START_TASK_CHAT').length - 1, 1, 'start-task-chat is sent from one place');
  assert.equal(taskChat.split('WS_SEND_TYPES.START_PROJECT_CHAT').length - 1, 1, 'start-project-chat is sent from one place');
  // Every new socket re-arms the gate; a reused one cannot start twice.
  assert.match(taskChat.slice(taskChat.indexOf('function connect()')), /awaitingStart = false;\s*starting = false;/);
});

test('task-chat.js: Cancel at the gate only closes — it never kills or starts', () => {
  // Standalone it closes the window; in a workspace pane it hands back to the Edit pane.
  const cancel = taskChat.slice(taskChat.indexOf("querySelector('.task-chat-start-cancel').addEventListener('click'"), taskChat.indexOf("querySelector('.task-chat-start-go').addEventListener('click', beginChat)"));
  assert.match(cancel, /if \(embedded && embedded\.onOpenTask && chat\) embedded\.onOpenTask\(chat\.key\);\s*else close\(\);/);
  assert.doesNotMatch(cancel, /wsSend|KILL|START_/);
  // The server drops a still-pending session when its socket closes, so nothing was spawned —
  // only its own map entry, never a newer connect's replacement.
  assert.match(wsHandlers, /if \(session\.pending\) \{[^}]*?if \(sessions\.get\(sessionKey\) === session\) sessions\.delete\(sessionKey\);/);
});

test('ws-client: start-project-chat matches the string the server handles', () => {
  assert.equal(WS_SEND_TYPES.START_PROJECT_CHAT, 'start-project-chat');
  assert.ok(wsHandlers.includes("msg.type === 'start-project-chat'"));
});

test('template.html: left-menu Start Chat opens the project chat and is not a navigation section', () => {
  const template = read('./template.html');
  assert.match(template, /<button class="left-nav-btn left-nav-btn--chat" data-action="start-chat"/);
  assert.match(template, /querySelector\('\[data-action="start-chat"\]'\)\.addEventListener\('click', \(\) => \{\s*window\.TipTask\?\.taskChat\?\.openProjectChat\?\.\(\);/);
  assert.match(template, /panel\.querySelectorAll\('\.left-nav-btn\[data-section\]'\)\.forEach/);
  assert.match(template, /applyNavLabel\(panel\.querySelector\('\[data-action="start-chat"\]'\), 'nav\.startChat'\)/);
  // Sits right under Create.
  assert.ok(template.indexOf('data-action="start-chat"') > template.indexOf('data-section="new"'));
  assert.ok(LOCALES.en['nav.startChat'] && LOCALES.uk['nav.startChat']);
  assert.notEqual(LOCALES.uk['nav.startChat'], LOCALES.en['nav.startChat']);
});

test('styles.css: the gate hides transcript and composer, and the composer waits for the first connect', () => {
  assert.match(styles, /\.task-chat-panel--gated \.task-chat-messages,\s*\.task-chat-panel--gated \.task-chat-footer,\s*\.task-chat-panel--connecting \.task-chat-footer \{ display: none; \}/);
  assert.match(styles, /\.task-chat-start\[hidden\] \{ display: none; \}/);
});

test('task-chat.js: Stop aborts the turn and closing the window does not kill the chat', () => {
  assert.match(taskChat, /function stopTurn\(\) \{[\s\S]*?wsSend\(ws, WS_SEND_TYPES\.ABORT, \{\}\)/);
  const closeFn = taskChat.slice(taskChat.indexOf('export function close()'), taskChat.indexOf('// ── Window ──'));
  assert.doesNotMatch(closeFn, /WS_SEND_TYPES\.KILL/);
});

test('task-chat.js: every taskChat.* string it uses exists in both locales', () => {
  const keys = new Set([...taskChat.matchAll(/'(taskChat\.[A-Za-z.]+)'/g)].map(m => m[1]));
  assert.ok(keys.size > 10, 'found the window strings');
  for (const key of keys) {
    assert.ok(key in LOCALES.en, `en has ${key}`);
    assert.ok(key in LOCALES.uk, `uk has ${key}`);
  }
});

test('styles.css: the Task Chat block is built from theme tokens', () => {
  const start = styles.indexOf('/* ── Task Chat window ──');
  const end = styles.indexOf('/* ── end Task Chat window ── */');
  assert.ok(start !== -1 && end > start, 'block markers present');
  const block = styles.slice(start, end);
  assert.match(block, /\.task-chat-panel \{/);
  assert.match(block, /\.task-chat-composer \{/);
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, 'no hex colours');
  // The only literal colours are the black scrim and the panel drop shadow.
  const literals = block.match(/rgba?\([^)]*\)/g) || [];
  assert.ok(literals.every(c => /^rgba\(0, 0, 0, /.test(c)), `unexpected colour literal in ${literals.join(' ')}`);
});

test('task-chat.js: the mic mounts in its own row above the composer card', () => {
  const row = taskChat.indexOf('<div class="task-chat-voice-row"></div>');
  const composer = taskChat.indexOf('<div class="task-chat-composer">');
  assert.ok(row !== -1 && composer > row, 'voice row precedes the composer');
  assert.match(taskChat, /attachAudioRecorder\(input, \{[\s\S]*?mountTarget: root\.querySelector\('\.task-chat-voice-row'\)/);
  const block = styles.slice(styles.indexOf('/* ── Task Chat window ──'), styles.indexOf('/* ── end Task Chat window ── */'));
  assert.match(block, /\.task-chat-voice-row \{/);
  assert.match(block, /\.task-chat-voice-row:empty \{ display: none; \}/);
});

test('audio-recorder.js: mountTarget keeps the field in place and puts a button-only wrap in the target', () => {
  const recorder = read('./audio-recorder.js');
  assert.match(recorder, /if \(mountTarget\) mountTarget\.appendChild\(wrap\);\s*else inputEl\.parentNode\.insertBefore\(wrap, inputEl\);/);
  assert.match(recorder, /if \(!mountTarget\) wrap\.appendChild\(inputEl\);/);
});

test('index.js: the window is bundled and reachable as TipTask.taskChat', () => {
  assert.match(index, /import \* as taskChat from '\.\/task-chat\.js'/);
  assert.match(index, /window\.TipTask = \{[^}]*\btaskChat\b/);
});

// ── Entry points ──
// The window is opened from the board card and from the Task Edit Modal header. Both hand the
// bare task key to the same open(), so both land on the one `taskChat:<key>` server session.

test('task-card.js: .btn-task-chat opens the chat for its task, behind the discuss lock and pending-sync guards', () => {
  const start = taskCard.indexOf("appEl.querySelectorAll('.btn-task-chat')");
  assert.notEqual(start, -1, 'handler is attached');
  const handler = taskCard.slice(start, taskCard.indexOf("appEl.querySelectorAll('.card[data-id]')", start));
  assert.match(handler, /e\.stopPropagation\(\);/);
  assert.match(handler, /const taskId = btn\.dataset\.taskId;/);
  const lock = handler.indexOf('if (isTaskDiscussing(state, taskId)) {');
  const pending = handler.indexOf("classList.contains('pending-sync')) return;");
  const open = handler.indexOf('window.TipTask?.taskChat?.open(taskId);');
  assert.ok(lock !== -1 && pending > lock && open > pending, 'lock, then pending-sync, then open');
  assert.match(handler.slice(lock, pending), /showToast\(translate\(lockMessageKey\(lockIntentOf\(state, taskId\)\)\)\);\s*return;/);
  // An import would be a cycle: task-chat.js imports renderCard from task-card.js.
  assert.doesNotMatch(taskCard, /from '\.\/task-chat\.js'/);
});

test('task-edit-modal.js: the workspace tabs (Edit / Agent Terminal / Chat) are shown for a live task only', () => {
  const enabled = editModal.slice(editModal.indexOf('function _paneTabsEnabled(callbacks)'), editModal.indexOf('const _PANE_ICONS'));
  assert.match(enabled, /return !callbacks\.preloadedTask && !callbacks\.compareTask && !callbacks\.compareTaskId\s*&& !callbacks\.hideActions && !callbacks\.readOnly;/);
  assert.match(editModal, /const _PANES = \['edit', 'terminal', 'chat'\];/);
  // In the header, between the key/status group and Cancel/Reset/Save — where the chat button was.
  const bar = editModal.slice(editModal.indexOf('<div class="modal-top-bar">'), editModal.indexOf('<div class="modal-scroll-body">'));
  const meta = bar.indexOf('<div class="modal-head-meta">');
  const tabs = bar.indexOf('${tabsHtml}');
  const primary = bar.indexOf('<div class="modal-primary-actions">');
  assert.ok(meta !== -1 && tabs > meta && primary > tabs, 'meta, tabs, primary actions');
  assert.doesNotMatch(editModal, /btn-modal-chat/, 'the separate chat button is gone');
});

test('task-edit-modal.js: the chat pane mounts the task chat through the bridge, and a save tells it', () => {
  const show = editModal.slice(editModal.indexOf('function _showChatPane('), editModal.indexOf('function _disposePane('));
  assert.match(show, /const mount = window\.TipTask\?\.taskChat\?\.mount;/);
  assert.match(show, /handle = mount\(pane, taskId, \{/);
  assert.match(show, /handle\.show\(\{ focus \}\);/);
  assert.match(editModal, /_modalState\.panes\?\.chat\?\.taskEdited\?\.\(taskId\)/);
  // The module boundary (task-edit-modal.behavior.test.js) forbids pulling task-card.js in here.
  assert.doesNotMatch(editModal, /from '\.\/task-chat\.js'/);
  assert.doesNotMatch(editModal, /from '\.\/console-modal\.js'/);
});

test('task-chat.js: open() routes a task chat to its workspace; the project chat stays a window', () => {
  const open = taskChat.slice(taskChat.indexOf('export async function open(taskId'), taskChat.indexOf('function launchOf('));
  // (TPT9268/TPT9271) A preselected model travels with the route as the Chat pane's `chat` launch.
  assert.match(open, /const openWorkspace = window\.TipTask\?\.openTaskWorkspace;\s*if \(typeof openWorkspace === 'function'\) return openWorkspace\(key, launch \? \{ pane: 'chat', chat: launch \} : \{ pane: 'chat' \}\);/);
  const project = taskChat.slice(taskChat.indexOf('export async function openProjectChat('), taskChat.indexOf('function openChat('));
  assert.doesNotMatch(project, /openTaskWorkspace/);
  assert.match(project, /openChat\(\{ kind: 'project'/);
});

test('styles.css: workspace tabs share one panel frame on every pane, and drop captions on a phone', () => {
  // (TPT479) One frame for Edit / Agent Terminal / Chat — a pane switch never moves the header.
  // (TPT499) Edit fits its content inside that frame; Terminal and Chat fill it. The overlay is
  // top-anchored and the margin reproduces the centred frame's top edge.
  assert.match(styles, /\.task-edit-panel--tabs \{\s*max-width: min\(1400px, 100%\); height: auto; max-height: min\(900px, calc\(100vh - 40px\)\);\s*margin-top: max\(0px, calc\(\(100vh - 940px\) \/ 2\)\);/);
  assert.match(styles, /\.task-edit-panel--tabs:not\(\[data-pane="edit"\]\) \{ height: min\(900px, calc\(100vh - 40px\)\); \}/);
  assert.doesNotMatch(styles, /\.task-edit-panel--tabs\[data-pane="(?:chat|terminal|edit)"\] \{[^}]*(?:max-width|height)/);
  assert.match(styles, /\.task-edit-overlay--rail \{\s*left: 200px; padding: 20px; align-items: flex-start;/);
  const phone = styles.slice(styles.indexOf('.modal-top-bar button { padding: 0 10px; }'));
  assert.match(phone.slice(0, 400), /\.modal-top-bar \.task-modal-tab-label \{ display: none; \}/);
});

test('styles.css: the edit body fits its content and only the description or a tab panel scrolls', () => {
  // (TPT499) .modal-scroll-body is a flex column; the description (or its editor wrap) and the
  // Comments / Notifications panels are the parts that shrink and scroll at the panel's cap.
  assert.match(styles, /\.modal-scroll-body \{\s*display: flex; flex-direction: column;\s*flex: 1 1 auto; min-height: 0;/);
  assert.match(styles, /\.modal-scroll-body > \.modal-desc-display \{\s*flex: 1 1 auto; min-height: 6rem; max-height: none;/);
  assert.match(styles, /\.modal-desc-edit-wrap,\s*\.modal-scroll-body > \.modal-desc-textarea \{\s*flex: 1 1 auto; min-height: 6rem;/);
  assert.match(styles, /\.modal-scroll-body > \.modal-tab-panel\[data-tab="comments"\],\s*\.modal-scroll-body > \.modal-tab-panel\[data-tab="notifications"\] \{\s*flex: 1 1 auto; min-height: 8rem; overflow-y: auto;/);
  assert.doesNotMatch(styles, /\.modal-scroll-body > \.modal-tabs \{[^}]*position: sticky/);
  // The Settings modal's tab strip stays unscoped and untouched.
  assert.match(styles, /\n\.modal-tabs \{\s*display: flex;/);
});

test('task-edit-modal.js: read-marking observers root on the scrolling tab panel', () => {
  const helper = editModal.slice(editModal.indexOf('function _tabScrollRoot('), editModal.indexOf('function _observeVisibleComments('));
  assert.match(helper, /panel\?\.parentElement\?\.classList\.contains\('modal-scroll-body'\)\) return panel;/);
  for (const fn of ['function _observeVisibleComments(', 'function _observeVisibleEvents(']) {
    const body = editModal.slice(editModal.indexOf(fn), editModal.indexOf('new IntersectionObserver', editModal.indexOf(fn)));
    assert.match(body, /const root = _tabScrollRoot\(modal, panel\);/, fn);
  }
  assert.match(editModal, /micWrap\?\.classList\.add\('modal-desc-edit-wrap'\);/);
});

test('i18n: the entry-point labels exist and are translated in both locales', () => {
  for (const key of ['btn.taskChat', 'tooltip.taskChat']) {
    assert.ok(LOCALES.en[key], `en has ${key}`);
    assert.ok(LOCALES.uk[key], `uk has ${key}`);
    assert.notEqual(LOCALES.uk[key], LOCALES.en[key], `${key} is translated`);
  }
});

test('task-chat.js: every label is looked up when it is drawn, and a language switch redraws them', () => {
  // A t() result captured at module level would freeze in the locale of the first import.
  const moduleLevel = taskChat.split('\n').filter(line => /^(const|let|var) /.test(line) && /\bt\(/.test(line));
  assert.deepEqual(moduleLevel, []);
  // The window's own markup carries no label text; applyChromeLabels() writes all of it.
  const template = taskChat.slice(taskChat.indexOf('root.innerHTML = `'), taskChat.indexOf('(host || document.body).appendChild(root);'));
  assert.ok(template.length > 0, 'window template found');
  assert.doesNotMatch(template, /\bt\(/);
  assert.match(taskChat, /function relabel\(\) \{\s*if \(!root \|\| getLocale\(\) === renderedLocale\) return;\s*applyChromeLabels\(\);\s*renderSelector\(\);\s*renderTranscript\(\);/);
  assert.match(taskChat, /document\.addEventListener\('tiptask:reload', reloadHandler\)/);
  assert.match(taskChat, /document\.removeEventListener\('tiptask:reload', reloadHandler\)/);
});

// ── Attachments (TPT473) ──
// The composer reuses the objective chat's Embed control and upload helpers; nothing is copied.

test('task-chat.js: Embed, paste and drop come from the shared helpers, with no upload code of its own', () => {
  assert.match(taskChat, /import \{[^}]*\battachImagePaste\b[^}]*\} from '\.\/task-board\.js'/);
  assert.match(taskChat, /import \{[^}]*\battachEmbedMenu\b[^}]*\battachFileDrop\b[^}]*\} from '\.\/embed-menu\.js'/);
  for (const own of ['FileReader', 'api.files.upload', "'upload-image'", 'createObjectURL']) {
    assert.ok(!taskChat.includes(own), `task-chat.js does not implement uploads itself (${own})`);
  }
  // Only the composer carries the control (never the start gate); the drop target is the whole panel.
  assert.match(taskChat, /task-chat-embed-slot">\$\{embedMenuHtml\(\{ label: '' \}\)/);
  assert.equal(taskChat.match(/embedMenuHtml\(/g).length, 1);
  assert.ok(!taskChat.includes('task-chat-start-embed') && !taskChat.includes('task-chat-start-attachments'));
  assert.match(taskChat, /attachFileDrop\(root\.querySelector\('\.task-chat-panel'\)/);
  // Send waits for uploads; user turns render their attachments.
  assert.match(taskChat, /send\.disabled = [^;]*uploadsPending > 0/);
  assert.match(taskChat, /userMessageHtml\(m\.content/);
  // (TPT9279) Dropping a failed upload's placeholder keeps the caret, and so does the shared
  // blob-to-URL swap: the next paste or Embed goes in at the caret, never at the end.
  assert.match(taskChat, /setValueKeepingCaret\(input, stripPendingImageRefs\(input\.value\)\)/);
  assert.ok(!/input\.value = (?:cleaned|stripPendingImageRefs)/.test(taskChat), 'no bare value write moves the caret to the end');
  const swap = read('./task-board.js');
  const swapFn = swap.slice(swap.indexOf('function _replaceImageBlobUrl('), swap.indexOf('function _reportImagePasteError('));
  assert.match(swapFn, /setValueKeepingCaret\(target\.textarea, target\.textarea\.value\.split\(blobUrl\)\.join\(url\)\)/);
  assert.ok(!swapFn.includes('textarea.value ='), 'the swap never assigns the value directly');
  // An inline image that loads later keeps a transcript that was at its end there.
  assert.match(taskChat, /scroller\.addEventListener\('load', \(e\) => \{\s*if \(e\.target && e\.target\.tagName === 'IMG' && stickToBottom\) scrollToBottom\(false\);\s*\}, true\);/);
});

test('chat-ui.js: the objective chat uses the same shared File control', () => {
  const chatUi = read('./chat-ui.js');
  const embed = read('./embed-menu.js');
  assert.match(chatUi, /from '\.\/embed-menu\.js'/);
  assert.match(chatUi, /attachEmbedMenu\(embedWrap, chatInput/);
  assert.ok(!chatUi.includes('_embedMenuCleanup'), 'the menu teardown lives in embed-menu.js');
  assert.ok(!chatUi.includes('import-submenu--up'), 'the menu is built in embed-menu.js');
  assert.match(embed, /uploadImageFile\(image, textarea, null, imageOpts\)/);
  assert.match(embed, /uploadAttachmentFile\(file, target, fileOpts\)/);
  // (TPT9346) The board hands its image upload over; the shared module never imports the board,
  // so the Task Edit modal can mount it without loading task-board.js.
  assert.doesNotMatch(embed, /from '\.\/task-board\.js'/);
  assert.match(read('./task-board.js'), /configureEmbedUploads\(\{ uploadImage: uploadImageFile \}\)/);
});

test('styles.css: attachments and the drop state are styled inside the Task Chat block', () => {
  const block = styles.slice(styles.indexOf('/* ── Task Chat window ──'), styles.indexOf('/* ── end Task Chat window ── */'));
  for (const sel of ['.task-chat-user-text .md-image', '.task-chat-user-text .md-image img', '.task-chat-panel--drop::after', '.task-chat-upload-status']) {
    assert.ok(block.includes(sel), `styled: ${sel}`);
  }
  assert.ok(!styles.includes('.task-chat-start-embed') && !styles.includes('.task-chat-start-attachments'), 'the start gate has no Embed styles');
  // (TPT9411) A user turn's files are chips in its text, its images blocks of the shared markup:
  // no strip of chips below the text, no chat-only image or chip classes.
  for (const gone of ['.task-chat-attachments', '.task-chat-attach', '.task-chat-inline-image']) {
    assert.ok(!styles.includes(gone), `no longer styled: ${gone}`);
  }
});

// (TPT9411) A user turn's image is a block of the read-only attachment markup (attachment-markup.js),
// bounded as a thumbnail: a fixed width bound on the block (a percentage would not cap the bubble's
// own sizing) and a height bound on the image, smaller on a narrow window or a slim chat column.
test("(TPT9411) styles.css: a user turn's image is a bounded block thumbnail; images and file chips share one global look", () => {
  const block = styles.slice(styles.indexOf('/* ── Task Chat window ──'), styles.indexOf('/* ── end Task Chat window ── */'));
  assert.match(block, /\n {2}\.task-chat-user-text \.md-image \{ max-width: 240px; \}/);
  assert.match(block, /\n {2}\.task-chat-user-text \.md-image img \{ max-height: 160px; \}/);
  const narrow = block.slice(block.indexOf('@media (max-width: 640px)'));
  assert.match(narrow, /\.task-chat-user-text \.md-image \{ max-width: 180px; \}/);
  assert.match(narrow, /\.task-chat-user-text \.md-image img \{ max-height: 120px; \}/);
  const column = styles.slice(styles.indexOf('@container task-chat-column (max-width: 36rem) {'));
  assert.match(column.slice(0, column.indexOf('\n  }')), /\.task-chat-user-text \.md-image \{ max-width: 180px; \}/);
  // The global rules come after the chat block, so a chip out-ranks `.task-chat-md a` (same
  // specificity, later) and a reply's or a turn's image takes the shared frame.
  const shared = styles.indexOf('/* ── Read-only attachments (TPT9411)');
  assert.ok(shared > styles.indexOf('/* ── end Task Chat window ── */'), 'the shared rules are the later ones');
  const rule = (sel) => {
    const at = styles.indexOf(`\n${sel} {`, shared);
    assert.ok(at >= 0, `rule: ${sel}`);
    return styles.slice(at, styles.indexOf('}', at) + 1);
  };
  assert.match(rule('.md-image'), /display: flex;/, 'an image is a block: it starts on a new line');
  assert.match(rule('.md-image img'), /max-width: 100%;/);
  const chip = rule('a.file-attachment-link');
  assert.match(chip, /display: inline-flex;/, 'a file is a chip in the line of text');
  assert.match(chip, /white-space: nowrap;/);
  assert.ok(!/\.file-attachment-link::before/.test(styles), 'no paperclip: the chip draws its own icon');
  const shapes = styles.slice(shared, styles.indexOf('@media (forced-colors: active)', shared));
  assert.doesNotMatch(shapes.replace(/url\("data:[^"]*"\)/g, ''), /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'colors come from palette tokens');
});

test('(TPT539) task-chat.js: the history picker resumes by historyId and never falls back to a fresh chat', () => {
  assert.equal(WS_RECV_TYPES.CHAT_HISTORY_RESUMED, 'chat-history-resumed');
  assert.ok(wsHandlers.includes("type: 'chat-history-resumed'"));
  // Rows come from the project-scoped listing; the window's project goes in the header.
  const load = taskChat.slice(taskChat.indexOf('async function loadHistory('), taskChat.indexOf('function renderHistoryPicker('));
  assert.match(load, /fetch\(historyQuery\(\{ kind: chat\.kind, key: chat\.key, q: historySearch \}\), \{\s*headers: projectHeader\(\)/);
  assert.match(load, /if \(seq !== historySeq \|\| chat !== target \|\| !root\) return;/, 'a stale reply is dropped');
  // A pick sends one start frame with the historyId, through the same single sender as Start.
  const resume = taskChat.slice(taskChat.indexOf('function beginResume('), taskChat.indexOf('function applyResumed('));
  assert.match(resume, /if \(!awaitingStart \|\| starting \|\| !connected \|\| !ws \|\| !historyId\) return;/);
  assert.match(resume, /sendStartFrame\(historyId\);/);
  // Unavailable rows cannot be picked.
  assert.match(taskChat, /if \(!item \|\| item\.getAttribute\('aria-disabled'\) === 'true'\) return;\s*beginResume\(item\.dataset\.historyId\);/);
  // A refused resume goes back to the gate with the reason; nothing starts on its own.
  const refused = taskChat.slice(taskChat.indexOf('function resumeRefused('), taskChat.indexOf('// ── Transcript ──'));
  assert.match(refused, /historyError = t\('taskChat\.history\.failed'/);
  assert.match(refused, /connect\(\);/);
  assert.doesNotMatch(refused, /sendStartFrame|beginChat|startFresh/);
  assert.match(taskChat, /if \(reason === 'history-unavailable'\) \{[\s\S]*?if \(resuming\) \{ resumeRefused\(msg\); break; \}/);
  // Composer stays locked while the resume is pending.
  assert.match(taskChat, /send\.disabled = !connected \|\| running \|\| awaitingStart \|\| resuming/);
  for (const locale of ['en', 'uk']) {
    for (const key of ['title', 'searchPlaceholder', 'loading', 'empty', 'emptySearch', 'error', 'newChat', 'untitled', 'resuming',
      'resumed', 'transcriptUnavailable', 'failed', 'changed', 'reason.missing', 'reason.checkout', 'reason.provider']) {
      assert.ok(LOCALES[locale][`taskChat.history.${key}`], `${locale} taskChat.history.${key}`);
    }
  }
  // Palette tokens only in the picker rules.
  const block = styles.slice(styles.indexOf('/* History picker (TPT539)'), styles.indexOf('.task-chat-resumed-note'));
  assert.doesNotMatch(block.replace(/var\(--c-[a-z-]+\)/g, ''), /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
