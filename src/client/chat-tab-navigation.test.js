import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
// (TPT9618) deriveTabTitle() and template.html's session rows name a session with it.
import { sessionNameFromPrompt } from './objective-parent-task.js';
// (TPT9629) the tab's tick, shared with the Create flyout's ready row
import { SESSION_TICK } from './session-tick.js';

// Execute the real navigation functions without booting chat-ui's network/DOM
// imports. Browser verification covers pointer events and DOM reconciliation.
const source = readFileSync(new URL('./chat-ui.js', import.meta.url), 'utf8');

const FUNCTIONS = ['getActiveTab', 'computeTabStatus', 'deriveTabTitle', 'tabDisplayTitle', 'syncActiveChatState',
  'switchTab', 'showObjectiveSession', 'showNewObjectivePrompt', 'rememberActiveTabView', 'renderActiveTab',
  'openNewTab', 'tabMark', '_buildTabBarInnerHtml', 'markShownSessionSeen'];

// The functions above, cut out of chat-ui.js and run over `state`, with a recording stand-in for
// everything they reach outside themselves. Returns the vm context that holds them.
function load(state, { maxTabs = 3 } = {}) {
  const renders = [];
  const dismissed = [];
  const toasts = [];
  const outgoing = { composer: { value: 'A draft' }, messagesScrollTop: 24 };
  const subtaskCtx = { taskKey: 'TPT1' };
  const env = {
    state, renders, dismissed, toasts, outgoing, subtaskCtx, MAX_TABS: maxTabs, sessionNameFromPrompt, SESSION_TICK,
    dismissObjectiveNotification(tabId) { dismissed.push(tabId); }, notifyObjectiveStatusChanged() {}, captureCardEdits() {},
    captureObjectiveViewState: () => outgoing,
    captureSubtaskCtx: () => subtaskCtx,
    refreshObjectiveContent: options => { renders.push(options); return true; },
    reload() { throw new Error('Navigation must not wait for the board reload'); },
    showToast: (text) => { toasts.push(text); },
    // Strings are looked up by key: the locale tables are checked where the keys are used.
    t: key => key,
    escapeAttr: value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'),
  };
  vm.createContext(env);
  for (const name of FUNCTIONS) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, name);
    const end = source.indexOf('\n}', start) + 2;
    vm.runInContext(source.slice(start, end), env);
  }
  return env;
}

function navigation() {
  const active = { tabId: 'A', title: 'A', chatState: {
    messages: [{ role: 'assistant', streaming: true }],
    progressStage: 'Reading architecture…', ws: { owner: 'A' },
  } };
  const other = { tabId: 'B', title: 'B', chatState: {
    messages: [{ role: 'assistant', streaming: true }], ws: { owner: 'B' },
  }, viewState: { composer: { value: 'B draft' }, messagesScrollTop: 42 } };
  const state = { tabsState: [active, other], activeTabId: 'A', chatState: active.chatState };
  return { ...load(state), active, other };
}

test('switch during architecture progress preserves each live session and its view', () => {
  const { state, switchTab, active, other, outgoing, renders } = navigation();
  const a = active.chatState, b = other.chatState;
  switchTab('B');
  assert.equal(state.activeTabId, 'B');
  assert.equal(state.chatState, b);
  assert.equal(active.chatState, a);
  assert.equal(active.status, 'streaming');
  assert.equal(active.viewState, outgoing);
  assert.equal(renders[0].viewState, other.viewState);
  assert.equal(a.ws.owner, 'A');
  assert.equal(b.ws.owner, 'B');
  switchTab('A');
  assert.equal(state.chatState, a);
  assert.equal(renders[1].viewState, outgoing);
});

test('same-tab and stale-tab clicks do not clear or repaint the active stream', () => {
  const { state, switchTab, active, renders } = navigation();
  switchTab('A');
  switchTab('gone');
  assert.equal(state.activeTabId, 'A');
  assert.equal(state.chatState, active.chatState);
  assert.equal(renders.length, 0);
});

test('adding a tab during streaming opens an empty composer without stopping the owner', () => {
  const { state, openNewTab, active, outgoing, renders } = navigation();
  const cs = active.chatState;
  openNewTab();
  assert.equal(state.tabsState.length, 3);
  assert.equal(state.activeTabId, state.tabsState[2].tabId);
  assert.equal(state.chatState, null);
  assert.equal(renders[0].viewState, null);
  assert.equal(active.viewState, outgoing);
  assert.equal(active.chatState, cs);
  assert.equal(active.status, 'streaming');
  assert.equal(cs.messages[0].streaming, true);
  openNewTab();
  assert.equal(state.tabsState.length, 3);
  assert.equal(renders.length, 1);
});

// (TPT9600) showObjectiveSession(): a session picked from a row of the left menu's Create flyout.

test('a flyout pick with the objective on screen is the tab switch, in place', () => {
  const { state, showObjectiveSession, active, other, outgoing, renders, dismissed } = navigation();
  state.activeTab = 'objective';
  assert.equal(showObjectiveSession('B'), true);
  assert.equal(state.activeTabId, 'B');
  assert.equal(state.chatState, other.chatState);
  assert.equal(other.chatState.tickSeen, true, 'on screen now: seen');
  assert.equal(active.viewState, outgoing, 'the outgoing composer and scroll are kept for its tab');
  assert.equal(active.status, 'streaming', 'the outgoing turn goes on');
  assert.equal(renders.length, 1);
  assert.equal(renders[0].viewState, other.viewState);
  assert.deepEqual(dismissed, ['B']);
  // the session that is already on screen: nothing is repainted
  assert.equal(showObjectiveSession('B'), true);
  assert.equal(renders.length, 1);
  assert.deepEqual(dismissed, ['B', 'B'], 'its "Objective complete" card still goes');
});

test('a flyout pick with the objective off screen only makes the session the active tab', () => {
  for (const activeTab of ['board', 'new_task']) {
    const { state, showObjectiveSession, active, other, renders, dismissed } = navigation();
    state.activeTab = activeTab;
    const outgoingChat = active.chatState;
    assert.equal(showObjectiveSession('B'), true, activeTab);
    assert.equal(state.activeTabId, 'B');
    assert.equal(state.chatState, other.chatState);
    assert.equal(renders.length, 0, 'the caller renders the Create modal on it');
    assert.equal(active.viewState, undefined, 'no pane is on screen to take a view from');
    assert.equal(active.chatState, outgoingChat, 'the outgoing session keeps its chat');
    assert.equal(active.status, 'streaming');
    assert.equal(other.chatState.tickSeen, undefined, 'seen is the caller\'s to mark, when it opens the objective');
    assert.deepEqual(dismissed, ['B']);
    // already the active tab: still true, still nothing to render
    assert.equal(showObjectiveSession('B'), true);
    assert.equal(state.activeTabId, 'B');
    assert.equal(renders.length, 0);
  }
});

test('a flyout pick of a session whose tab is gone changes nothing', () => {
  for (const activeTab of ['objective', 'board']) {
    const { state, showObjectiveSession, active, renders, dismissed } = navigation();
    state.activeTab = activeTab;
    assert.equal(showObjectiveSession('gone'), false, activeTab);
    assert.equal(state.activeTabId, 'A');
    assert.equal(state.chatState, active.chatState);
    assert.equal(renders.length, 0);
    assert.deepEqual(dismissed, []);
  }
});

// (TPT9601) showNewObjectivePrompt(): the New Objective entry of the left menu's Create flyout.
// The objective view goes to a prompt that was not submitted yet — a tab with no chat — and never
// to a session.

// A session whose proposals wait unseen, a session whose turn streams, a tab nobody submitted.
const session = (tabId, extra = {}) => ({
  tabId, title: tabId, status: 'done',
  chatState: { messages: [{ role: 'user', content: tabId }, { role: 'assistant', content: 'A plan', cards: [{ id: 'TPT1' }] }], tickSeen: false },
  ...extra,
});
const streamingSession = (tabId, extra = {}) => ({
  tabId, title: tabId, status: 'streaming',
  chatState: { messages: [{ role: 'user', content: tabId }, { role: 'assistant', content: 'Reading', streaming: true }], ws: { owner: tabId } },
  ...extra,
});
const promptTab = (tabId, extra = {}) => ({ tabId, title: '', status: 'idle', chatState: null, ...extra });

// The objective's tabs with `activeTabId` as the active one; `activeTab` is what the page shows
// ('objective' | 'new_task' while the Create modal is open on that mode, else a Tasks view).
function page(tabs, activeTabId, activeTab, options) {
  const active = tabs.find(tab => tab.tabId === activeTabId) || null;
  return load({ tabsState: tabs, activeTabId, activeTab, chatState: active ? active.chatState : null, subtaskStack: [] }, options);
}

test('New Objective while a session streams on screen: an empty prompt in place, and the stream goes on', () => {
  const running = streamingSession('A');
  const waiting = session('B');
  const { state, showNewObjectivePrompt, renders, dismissed, toasts, outgoing, subtaskCtx } = page([running, waiting], 'A', 'objective');
  const chat = running.chatState;
  assert.equal(showNewObjectivePrompt(), true);
  assert.equal(state.tabsState.length, 3, 'no unsubmitted tab yet: one is made, as the tab bar\'s + makes it');
  const made = state.tabsState[2];
  assert.match(made.tabId, /^obj-new-\d+$/);
  assert.deepEqual([made.chatState, made.title, made.status, made.originTaskKey], [null, '', 'idle', null]);
  assert.equal(made.subtaskCtx, subtaskCtx, 'the board\'s drill-down top, captured once');
  assert.equal(state.activeTabId, made.tabId);
  assert.equal(state.chatState, null, 'an empty composer: the prompt has no chat');
  assert.equal(renders.length, 1, 'the pane is repainted in place, with no board reload');
  assert.equal(renders[0].viewState, null);
  // the session that was on screen goes on streaming into its own tab
  assert.equal(running.chatState, chat);
  assert.equal(running.status, 'streaming');
  assert.equal(chat.messages[1].streaming, true);
  assert.equal(chat.ws.owner, 'A', 'its socket is not touched');
  assert.equal(running.viewState, outgoing, 'its composer and scroll are kept for its tab');
  // the other session's proposals still wait unseen
  assert.equal(waiting.chatState.tickSeen, false);
  assert.equal(dismissed.includes('B'), false, 'and its "Objective complete" card stays');
  assert.deepEqual(toasts, []);
});

test('New Objective goes back to the prompt that was not submitted yet: the newest one, with what was typed in it', () => {
  const older = promptTab('P1');
  const newer = promptTab('P2', { viewState: { composer: { value: 'half a prompt' }, messagesScrollTop: 0 } });
  const running = streamingSession('A');
  const waiting = session('B');
  const { state, showNewObjectivePrompt, renders, dismissed, toasts } = page([older, running, newer, waiting], 'A', 'objective', { maxTabs: 4 });
  assert.equal(showNewObjectivePrompt(), true);
  assert.equal(state.tabsState.length, 4, 'no tab is made — and none is needed with the tab bar full');
  assert.equal(state.activeTabId, 'P2');
  assert.equal(state.chatState, null);
  assert.equal(renders.length, 1);
  assert.equal(renders[0].viewState, newer.viewState, 'the draft comes back with its tab');
  assert.equal(running.status, 'streaming');
  assert.equal(waiting.chatState.tickSeen, false);
  assert.deepEqual(dismissed.filter(tabId => tabId === 'A' || tabId === 'B'), [], 'no session loses its card');
  assert.deepEqual(toasts, []);
});

test('New Objective on the prompt that is already the active tab changes nothing', () => {
  for (const activeTab of ['objective', 'board', 'new_task']) {
    const waiting = session('B');
    const { state, showNewObjectivePrompt, renders, dismissed } = page([promptTab('P'), waiting, promptTab('P9')], 'P', activeTab);
    assert.equal(showNewObjectivePrompt(), true, activeTab);
    assert.equal(state.activeTabId, 'P', 'the prompt the user was on, not another one');
    assert.equal(state.chatState, null);
    assert.equal(state.tabsState.length, 3);
    assert.equal(renders.length, 0);
    assert.deepEqual(dismissed, []);
    assert.equal(waiting.chatState.tickSeen, false);
  }
  // the objective with no tab at all is the bare composer: that is the prompt
  const bare = page([], null, 'board');
  assert.equal(bare.showNewObjectivePrompt(), true);
  assert.equal(bare.state.tabsState.length, 0, 'no tab is made for it');
  assert.equal(bare.state.activeTabId, null);
  assert.equal(bare.renders.length, 0);
});

test('New Objective with the objective off screen only makes the prompt the active tab: no session is touched', () => {
  for (const activeTab of ['board', 'new_task']) {
    // a prompt that was not submitted exists
    const waiting = session('A');
    const running = streamingSession('B');
    const kept = page([waiting, running, promptTab('P')], 'A', activeTab);
    assert.equal(kept.showNewObjectivePrompt(), true, activeTab);
    assert.equal(kept.state.activeTabId, 'P');
    assert.equal(kept.state.chatState, null);
    assert.equal(kept.state.tabsState.length, 3);
    assert.equal(kept.renders.length, 0, 'the caller renders the Create modal on it');
    assert.equal(waiting.chatState.tickSeen, false, 'the session that was the active tab is not marked seen');
    assert.equal(waiting.viewState, undefined, 'no pane is on screen to take a view from');
    assert.equal(running.status, 'streaming');
    assert.deepEqual(kept.dismissed, [], 'no "Objective complete" card is dismissed');

    // none exists: one is made
    const unseen = session('A');
    const made = page([unseen, streamingSession('B')], 'A', activeTab);
    assert.equal(made.showNewObjectivePrompt(), true, activeTab);
    assert.equal(made.state.tabsState.length, 3);
    const tab = made.state.tabsState[2];
    assert.match(tab.tabId, /^obj-new-\d+$/);
    assert.deepEqual([tab.chatState, tab.title, tab.status, tab.originTaskKey], [null, '', 'idle', null]);
    assert.equal(tab.subtaskCtx, made.subtaskCtx);
    assert.equal(made.state.activeTabId, tab.tabId);
    assert.equal(made.state.chatState, null);
    assert.equal(made.renders.length, 0);
    assert.equal(unseen.chatState.tickSeen, false);
    assert.deepEqual(made.dismissed, []);
  }
});

test('New Objective with every tab holding a session and no room for one more: a toast, and nothing changes', () => {
  for (const activeTab of ['objective', 'board', 'new_task']) {
    const tabs = [session('A'), streamingSession('B'), session('C')];
    const chat = tabs[0].chatState;
    const { state, showNewObjectivePrompt, renders, dismissed, toasts } = page(tabs, 'A', activeTab, { maxTabs: 3 });
    assert.equal(showNewObjectivePrompt(), false, activeTab);
    assert.deepEqual(toasts, ['toast.objectiveTabsFull']);
    assert.equal(state.activeTabId, 'A');
    assert.equal(state.chatState, chat);
    assert.equal(state.tabsState.length, 3);
    assert.equal(renders.length, 0);
    assert.deepEqual(dismissed, []);
    assert.equal(chat.tickSeen, false);
  }
});

// (TPT9665) Each session tab's header carries its own session's mark, and there are two: the
// spinner while its turn streams and the tick once its plan is in — its last turn finished, or it
// holds proposals, looked at or not. Nothing else: no dot, and no "!" for a failed turn.

// The mark each tab of the rendered tab bar carries, by tab id ('' = none). The tick is an SVG
// inside its span; the spinner a bare span.
const tabMarks = html => Object.fromEntries([...html.matchAll(
  /<button class="chat-tab(?: chat-tab--active)?" data-tab-id="([^"]*)">(?:<span class="chat-tab-(spinner|tick)"[^>]*>(?:<svg [\s\S]*?<\/svg>)?<\/span>)?<span class="chat-tab-title">/g,
)].map(([, tabId, mark]) => [tabId, mark || '']));

// One tab per state a session can be in, and the prompt nobody submitted.
const everyState = () => [
  streamingSession('running'),
  streamingSession('stale', { status: 'done' }), // a streaming message under a tab status that lags
  { ...session('again'), status: 'streaming' }, // unseen proposals, and the next turn already runs
  session('waiting'),
  session('seen'),
  { tabId: 'talk', title: 'talk', status: 'done', chatState: { messages: [{ role: 'assistant', content: 'A reply with no proposals' }] } },
  { tabId: 'failed', title: 'failed', status: 'error', chatState: { messages: [{ role: 'user', content: 'failed' }] } },
  promptTab('prompt'),
].map((tab) => { if (tab.tabId === 'seen') tab.chatState.tickSeen = true; return tab; });

test('each session tab\'s header shows its own session\'s mark: a spinner, a tick, or none', () => {
  const tabs = everyState();
  const { state, _buildTabBarInnerHtml } = page(tabs, 'prompt', 'objective', { maxTabs: 10 });
  const html = _buildTabBarInnerHtml();
  const expected = {
    running: 'spinner', stale: 'spinner', again: 'spinner', waiting: 'tick', seen: 'tick', talk: 'tick', failed: '', prompt: '',
  };
  assert.deepEqual(tabMarks(html), expected);
  assert.match(html, /<button class="chat-tab chat-tab--active" data-tab-id="prompt"><span class="chat-tab-title">chat\.tab\.newObjective<\/span>/,
    'the prompt on screen carries no mark');
  // a failed turn with nothing to show says nothing — no "!" — and no other mark exists
  assert.equal(/chat-tab-(?:ready|err)/.test(html), false, 'no dot, no "!"');
  assert.equal(html.includes('>!<'), false);
  // the two shapes are named in the words the session's row in the Create flyout uses; the tick is
  // the one SVG both surfaces share
  assert.equal(html.split('<span class="chat-tab-spinner" role="img" aria-label="nav.createFlyoutPlanning" title="nav.createFlyoutPlanning"></span>').length - 1, 3);
  assert.equal(html.split(`<span class="chat-tab-tick" role="img" aria-label="nav.createFlyoutReady" title="nav.createFlyoutReady">${SESSION_TICK}</span>`).length - 1, 3);

  // the mark reads the session alone: not which tab is on screen, and not whether its proposals
  // were looked at
  for (const { tabId } of tabs) {
    state.activeTabId = tabId;
    assert.deepEqual(tabMarks(_buildTabBarInnerHtml()), expected, `${tabId} on screen`);
  }
  for (const tab of tabs) if (tab.chatState) tab.chatState.tickSeen = !tab.chatState.tickSeen;
  assert.deepEqual(tabMarks(_buildTabBarInnerHtml()), expected, 'seen or not');

  // its plan runs again: the spinner; it lands: the tick
  const waiting = tabs.find(tab => tab.tabId === 'waiting');
  waiting.status = 'streaming';
  assert.equal(tabMarks(_buildTabBarInnerHtml()).waiting, 'spinner');
  waiting.status = 'done';
  assert.equal(tabMarks(_buildTabBarInnerHtml()).waiting, 'tick');
  // a turn that fails after proposals came in leaves them to save: the plan is still in
  waiting.status = 'error';
  assert.equal(tabMarks(_buildTabBarInnerHtml()).waiting, 'tick');
  // while a turn that fails with nothing to show leaves no mark
  const failed = tabs.find(tab => tab.tabId === 'failed');
  assert.equal(tabMarks(_buildTabBarInnerHtml()).failed, '');
  failed.status = 'idle';
  assert.equal(tabMarks(_buildTabBarInnerHtml()).failed, '', 'a chat with nothing yet');
});

// The functions the Create flyout's rows are read through, cut out of template.html the way the
// session rows' own tests do, and run over the same env as the tab bar.
function sessionRowSources() {
  const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
  const fromTemplate = (name) => {
    const match = template.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name}() exists in template.html`);
    return match[0];
  };
  const cap = /^const OBJECTIVE_SESSION_TITLE_MAX = \d+;$/m.exec(template);
  assert.ok(cap, 'OBJECTIVE_SESSION_TITLE_MAX is a one-line number constant in template.html');
  return [cap[0], fromTemplate('objectiveSessionTitle'), fromTemplate('getObjectiveSessions')].join('\n');
}

test('a session\'s tab header and its row in the Create flyout follow one rule', () => {
  const rowSources = sessionRowSources();
  // (TPT9665) the row does not restate the rule: it asks the function the tab asks
  assert.match(rowSources, /const mark = tabMark\(tab\);/);
  assert.match(rowSources, /running: mark === 'running',\s*ready: mark === 'ready',/);
  assert.match(source, /export function tabMark\(tab\) \{/, 'template.html reaches it through window.TipTask.chatUI');
  assert.match(readFileSync(new URL('./template.html', import.meta.url), 'utf8'), /showObjectiveSession, showNewObjectivePrompt, sessionNameFromPrompt, tabMark,\s*\} = chatUI;/);
  let compared = 0;
  // the tab bar exists while the Create modal shows the objective: every tab in turn is on screen
  for (const { tabId: onScreen } of everyState()) {
    const tabs = everyState();
    const env = page(tabs, onScreen, 'objective', { maxTabs: 10 });
    vm.runInContext(rowSources, env);
    const marks = tabMarks(env._buildTabBarInnerHtml());
    const rows = JSON.parse(JSON.stringify(env.getObjectiveSessions(true)));
    assert.deepEqual(rows.map(row => row.id), tabs.filter(tab => tab.chatState).map(tab => tab.tabId), 'a row per session tab');
    for (const row of rows) {
      const where = `${row.id}, with ${onScreen} on screen`;
      assert.equal(marks[row.id] === 'spinner', row.running, `${where}: running`);
      // a row is ready — and shows the tab's tick — whenever its tab shows the tick, and only then
      assert.equal(marks[row.id] === 'tick', row.ready, `${where}: ready`);
      assert.equal(row.running && row.ready, false, `${where}: one state at a time`);
      assert.equal(row.current, row.id === onScreen, where);
      compared++;
    }
  }
  assert.equal(compared, 8 * 7);
});

// (TPT9665) A chat restored from disk has no live turn: its tab status is computeTabStatus()'s
// answer, and the tab and its row must still agree — a restored finished plan shows the tick in
// both, a restored failure with nothing to show neither.
test('restored sessions get the same mark in their tab header and their flyout row', () => {
  const rowSources = sessionRowSources();
  const user = content => ({ role: 'user', content });
  const reply = (extra = {}) => ({ role: 'assistant', content: 'A reply', streaming: false, ...extra });
  const chats = {
    plan: { taskId: 'plan', messages: [user('a'), reply({ cards: [{ id: 'TPT1' }] })] },
    talk: { taskId: 'talk', messages: [user('b'), reply()] },
    asked: { taskId: 'asked', messages: [user('c')] },
    failed: { taskId: 'failed', messages: [user('d')], _lastErrorReason: 'crashed' },
    failedAfterPlan: { taskId: 'failedAfterPlan', messages: [user('e'), reply({ cards: [{ id: 'TPT2' }] })], _lastErrorReason: 'crashed' },
    midTurn: { taskId: 'midTurn', messages: [user('f'), reply({ streaming: true })] },
  };
  const env = load({ tabsState: [], activeTabId: null, activeTab: 'objective', chatState: null });
  env.state.tabsState = Object.values(chats).map(cs => ({ tabId: cs.taskId, title: cs.taskId, status: env.computeTabStatus(cs), chatState: cs }));
  vm.runInContext(rowSources, env);
  const marks = tabMarks(env._buildTabBarInnerHtml());
  assert.deepEqual(marks, { plan: 'tick', talk: 'tick', asked: '', failed: '', failedAfterPlan: 'tick', midTurn: 'spinner' });
  for (const row of JSON.parse(JSON.stringify(env.getObjectiveSessions(false)))) {
    assert.equal(marks[row.id] === 'spinner', row.running, `${row.id}: running`);
    assert.equal(marks[row.id] === 'tick', row.ready, `${row.id}: ready`);
  }
});

test('the session the objective view paints is marked seen, and nothing else is', () => {
  const shown = session('A');
  const other = session('B');
  page([shown, other], 'A', 'objective').markShownSessionSeen();
  assert.equal(shown.chatState.tickSeen, true, 'it is on screen: its ready marks do not come back for these proposals');
  assert.equal(other.chatState.tickSeen, false, 'a session that is not on screen still waits');
  for (const activeTab of ['new_task', 'board']) {
    const off = session('A');
    page([off], 'A', activeTab).markShownSessionSeen();
    assert.equal(off.chatState.tickSeen, false, `${activeTab}: the objective is not on screen`);
  }
  // the new-objective prompt has no session to mark
  page([promptTab('P'), other], 'P', 'objective').markShownSessionSeen();
  assert.equal(other.chatState.tickSeen, false);
  // every paint of the objective pane goes through it: the full render and the in-place one
  assert.match(source, /export function attachChatHandlers\(\) \{\s*markShownSessionSeen\(\);/);
  const refresh = source.slice(source.indexOf('export function refreshObjectiveContent('), source.indexOf('export function ensureGlobalChatBindings('));
  assert.match(refresh, /current\.replaceWith\(next\);[\s\S]*?attachChatHandlers\(\);/);
});

// (TPT9618) The composer's File control writes an image as "![name](url)" and a file as
// "[name](url)": a prompt that starts with an attachment starts with its markdown.
test('a session tab is named by its prompt as the user reads it: attached images left out, files by name, 30 characters', () => {
  const image = '![img](https://web.tipatask.com/api/projects/2/images/539)';
  const file = '[invoice-spec.pdf](https://web.tipatask.com/api/projects/2/files/77)';
  const { deriveTabTitle } = load({ tabsState: [], activeTabId: null });
  const named = content => deriveTabTitle({ messages: [{ role: 'assistant', content: 'Hello' }, { role: 'user', content }] });
  // a prompt that starts with an image: its words, cut at 30 characters and never in a space
  assert.equal(named(`${image} Let in-progress new objective chat button have same size`), 'Let in-progress new objective');
  // one that starts with a file: the file by its name
  assert.equal(named(`${file} Build the export this spec describes`), 'invoice-spec.pdf Build the exp');
  // one that is only an image: the attachment's label
  assert.equal(named(image), 'img');
  assert.equal(named(`${image}\n${image}\n`), 'img');
  // a prompt without attachments is named as before; a blank one leaves the tab untitled
  assert.equal(named('Fix the login\n\n  redirect loop'), 'Fix the login redirect loop');
  assert.equal(named(' \n '), '');
  assert.equal(named('![](https://web.tipatask.com/api/projects/2/images/539)'), '');
  assert.equal(deriveTabTitle({ messages: [{ role: 'assistant', content: 'Hello' }] }), '');
  assert.equal(deriveTabTitle(null), '');

  // The tab chip shows that name once the prompt is sent; a tab opened with a label keeps it.
  const sent = { tabId: 'A', title: '', status: 'idle', chatState: null };
  const split = { tabId: 'B', title: 'Split TPT12', titlePinned: true, status: 'done', chatState: null };
  const env = load({ tabsState: [sent, split], activeTabId: 'A', chatState: { messages: [{ role: 'user', content: `${image} Fix the login redirect` }] } });
  env.syncActiveChatState();
  assert.equal(sent.title, 'Fix the login redirect');
  env.state.activeTabId = 'B';
  env.state.chatState = { messages: [{ role: 'user', content: `${image} Split this task into subtasks` }] };
  env.syncActiveChatState();
  assert.equal(split.title, 'Split TPT12');
  const titles = [...env._buildTabBarInnerHtml().matchAll(/<span class="chat-tab-title">([^<]*)<\/span>/g)].map(match => match[1]);
  assert.deepEqual(titles, ['Fix the login redirect', 'Split TPT12']);
});
