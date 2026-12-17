import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { Marked } from 'marked';

// The new-objective prompt beside running sessions, on the real chat-ui.js in a DOM: the Create
// flyout's New Objective entry (showNewObjectivePrompt()) puts an unsubmitted prompt on screen while
// a session's turn streams on into its own tab, and each session tab's header carries its own
// session's mark: a spinner while its turn streams, a tick once its plan is in (TPT9665). The session's socket is a stand-in this file feeds frames to; nothing leaves the
// process.

const BLUEPRINT = 'Add the export endpoint in @api/src/routes/billing.js exportInvoices() and wire the button in '
  + '@api/web/src/pages/billing.js onExportClick(); verify the endpoint returns 200 with a CSV body and the page '
  + 'downloads it. Then cover the empty month in @api/src/routes/billing.test.js and confirm it returns a header row.';

function open(t) {
  const { window } = new JSDOM('<main id="app"></main>', {
    url: 'http://localhost/?projectPath=fixture', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => window.close());
  window.marked = new Marked();
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.AbortSignal.timeout = AbortSignal.timeout;
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  // jsdom has no innerText; leaving a tab reads each proposal card's title through it.
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    configurable: true, get() { return this.textContent; }, set(value) { this.textContent = value; },
  });
  window.fetch = async () => Response.json({});
  const sockets = [];
  window.WebSocket = class {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(data); }
    close() { this.readyState = 3; }
  };
  const bundled = buildSync({
    stdin: {
      contents: `export * as chat from './chat-ui.js'; export * as modal from './objective-modal.js';
        export {default as state} from './state.js'; export {setLocale} from './i18n.js';`,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    },
    bundle: true, format: 'iife', globalName: 'fixture', loader: { '.css': 'empty' }, write: false,
  });
  window.eval(bundled.outputFiles[0].text);
  const { chat, modal, state, setLocale } = window.fixture;
  setLocale('en');
  const body = modal.openObjectiveModal().body;
  const paint = () => {
    modal.renderObjectiveModalBody(body, chat.renderObjectiveContent());
    chat.attachChatHandlers();
  };
  // The mark each session tab's header carries, by tab id: [kind, accessible name] ('' = none).
  const marks = () => Object.fromEntries(Array.from(body.querySelectorAll('#chat-tab-bar .chat-tab'), (tab) => {
    const mark = tab.querySelector('.chat-tab-spinner, .chat-tab-tick');
    return [tab.dataset.tabId, mark ? [mark.className.replace('chat-tab-', ''), mark.getAttribute('aria-label') || ''] : ''];
  }));
  const activeTab = () => body.querySelector('#chat-tab-bar .chat-tab--active');
  const composer = () => body.querySelector('#chat-input');
  const frame = (socket, message) => socket.onmessage({ data: JSON.stringify(message) });
  // Lets the page's own follow-up work finish — a stubbed fetch and what reads its answer — by
  // event-loop turns, never by the clock. Every test ends on it with the modal closed, so nothing
  // of the page is still pending when its window goes.
  const drain = async () => { for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve)); };
  const finish = async () => { modal.closeObjectiveModal(); await drain(); };
  return { window, chat, modal, state, body, sockets, paint, marks, activeTab, composer, frame, drain, finish };
}

const message = (role, content, extra = {}) => ({
  role, content, cards: [], acceptedMask: [], confirmedMask: [], discarded: false, streaming: false, timestamp: 1, ...extra,
});
const chatOf = (taskId, messages, extra = {}) => ({
  taskId, messages, clientBuffer: '', cleanContent: null, allChanges: [], originalUserText: messages[0].content,
  tickSeen: false, retryable: false, autoRetryCount: 0, ...extra,
});
const proposal = (id, title) => ({ type: 'new', task: { id, title, description: BLUEPRINT, tags: ['billing'] } });

test('New Objective while a session streams: an empty prompt on screen, the stream goes on in its own tab', async (t) => {
  const { chat, state, body, sockets, paint, marks, activeTab, composer, frame, drain, finish } = open(t);
  const running = { tabId: 'obj-1', title: 'Billing export', status: 'streaming', subtaskCtx: null, originTaskKey: null,
    chatState: chatOf('obj-1', [message('user', 'Plan the billing export'), message('assistant', 'Reading', { streaming: true })]) };
  const waiting = { tabId: 'obj-2', title: 'Search filters', status: 'done', subtaskCtx: null, originTaskKey: null,
    chatState: chatOf('obj-2', [message('user', 'Plan the search filters'),
      message('assistant', 'Two tasks.', { cards: [proposal('TPT1', 'Filter by tag')], acceptedMask: [true], confirmedMask: [false] })], { processExited: true }) };
  state.tabsState = [running, waiting];
  state.activeTab = 'objective';
  state.activeTabId = 'obj-1';
  state.chatState = running.chatState;
  paint();
  chat.connectObjectiveWS('obj-1', null, { reconnect: true });
  assert.equal(sockets.length, 1);
  const socket = sockets[0];
  socket.onopen();

  // two sessions in different states: each tab header says its own
  assert.deepEqual(marks(), { 'obj-1': ['spinner', 'Planning…'], 'obj-2': ['tick', 'Ready to review'] });
  assert.equal(activeTab().dataset.tabId, 'obj-1');
  assert.equal(composer().disabled, true, 'the session on screen is mid-turn');

  // the flyout's New Objective entry
  assert.equal(chat.showNewObjectivePrompt(), true);
  const prompt = state.tabsState[2];
  assert.ok(prompt && prompt.chatState === null, 'a tab nobody submitted yet');
  assert.equal(state.activeTabId, prompt.tabId);
  assert.equal(state.chatState, null);
  assert.equal(activeTab().dataset.tabId, prompt.tabId);
  assert.equal(activeTab().querySelector('.chat-tab-title').textContent, 'New objective');
  assert.equal(composer().value, '', 'an empty composer');
  assert.equal(composer().disabled, false);
  assert.equal(composer().dataset.tabId, prompt.tabId);
  assert.equal(body.querySelectorAll('#chat-messages .chat-msg').length, 0, 'none of the session\'s messages');
  assert.deepEqual(marks(), { 'obj-1': ['spinner', 'Planning…'], 'obj-2': ['tick', 'Ready to review'], [prompt.tabId]: '' });
  assert.equal(waiting.chatState.tickSeen, false, 'the other session\'s proposals still wait unseen');
  assert.equal(socket.readyState, 1, 'the running session keeps its socket');
  assert.deepEqual(socket.sent, [], 'and nothing was sent on it');

  // the user starts typing; the session goes on streaming behind the prompt
  const pane = body.querySelector('.chat-container');
  composer().value = 'Half a prompt';
  frame(socket, { type: 'objective-progress', stage: 'working' });
  frame(socket, { type: 'data', data: ' the routes' });
  assert.equal(running.chatState.messages[1].content, 'Reading the routes', 'the stream lands in its own session');
  assert.equal(running.chatState.messages[1].streaming, true);
  assert.equal(state.chatState, null);
  assert.equal(body.querySelector('.chat-container'), pane, 'the prompt is not repainted by another session\'s frames');
  assert.equal(composer().value, 'Half a prompt');
  assert.equal(body.querySelectorAll('#chat-messages .chat-msg').length, 0);
  assert.equal(marks()['obj-1'][0], 'spinner');

  // its proposals land while the prompt is on screen: the spinner on its tab gives way to the tick
  frame(socket, { type: 'objective-result', content: 'One task.', cards: [proposal('TPT2', 'Export invoices')] });
  frame(socket, { type: 'exit', code: 0 });
  await drain();
  assert.equal(running.chatState.messages[1].streaming, false);
  assert.equal(running.chatState.messages[1].cards.length, 1);
  assert.equal(running.chatState.tickSeen, false, 'landed off screen: unseen');
  assert.deepEqual(marks(), { 'obj-1': ['tick', 'Ready to review'], 'obj-2': ['tick', 'Ready to review'], [prompt.tabId]: '' });
  assert.equal(body.querySelector('.chat-container'), pane);
  assert.equal(composer().value, 'Half a prompt', 'what was typed is still there');

  // a session's tab (or its row in the flyout) shows that session, and marks it seen
  assert.equal(chat.showObjectiveSession('obj-1'), true);
  assert.equal(activeTab().dataset.tabId, 'obj-1');
  assert.match(body.querySelector('#chat-messages').textContent, /Reading the routes/);
  assert.equal(running.chatState.tickSeen, true);
  // (TPT9665) looked at: the same tick, named the same — ready is ready, seen or not
  assert.deepEqual(marks(), { 'obj-1': ['tick', 'Ready to review'], 'obj-2': ['tick', 'Ready to review'], [prompt.tabId]: '' });

  // New Objective again: back to the prompt that was not submitted, with its draft — no second one
  assert.equal(chat.showNewObjectivePrompt(), true);
  assert.equal(state.tabsState.length, 3);
  assert.equal(state.activeTabId, prompt.tabId);
  assert.equal(composer().value, 'Half a prompt');
  assert.deepEqual(marks(), { 'obj-1': ['tick', 'Ready to review'], 'obj-2': ['tick', 'Ready to review'], [prompt.tabId]: '' });
  // and once more on the prompt itself: nothing to do
  const shown = body.querySelector('.chat-container');
  assert.equal(chat.showNewObjectivePrompt(), true);
  assert.equal(body.querySelector('.chat-container'), shown);
  await finish();
});

test('a session painted on screen is seen, and its tab shows the same tick as the one still waiting', async (t) => {
  const { chat, state, paint, marks, finish } = open(t);
  const shown = { tabId: 'obj-1', title: 'Billing export', status: 'done', subtaskCtx: null, originTaskKey: null,
    chatState: chatOf('obj-1', [message('user', 'Plan the billing export'),
      message('assistant', 'One task.', { cards: [proposal('TPT2', 'Export invoices')], acceptedMask: [true], confirmedMask: [false] })], { processExited: true }) };
  const other = { tabId: 'obj-2', title: 'Search filters', status: 'done', subtaskCtx: null, originTaskKey: null,
    chatState: chatOf('obj-2', [message('user', 'Plan the search filters'),
      message('assistant', 'One task.', { cards: [proposal('TPT1', 'Filter by tag')], acceptedMask: [true], confirmedMask: [false] })], { processExited: true }) };
  state.tabsState = [shown, other];
  state.activeTab = 'objective';
  state.activeTabId = 'obj-1';
  state.chatState = shown.chatState;
  // put on screen by a render alone — a restore, or the tab bar re-pointed after a close — with
  // no tab click to mark it
  paint();
  assert.equal(shown.chatState.tickSeen, true);
  assert.equal(other.chatState.tickSeen, false);
  assert.deepEqual(marks(), { 'obj-1': ['tick', 'Ready to review'], 'obj-2': ['tick', 'Ready to review'] });
  // the prompt takes the screen: the session that was seen keeps its tick, and so does the other
  assert.equal(chat.showNewObjectivePrompt(), true);
  const prompt = state.tabsState[2];
  assert.deepEqual(marks(), { 'obj-1': ['tick', 'Ready to review'], 'obj-2': ['tick', 'Ready to review'], [prompt.tabId]: '' });
  await finish();
});
