// Runs the real client modules in a DOM process isolated from node:test globals.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { mock } from 'node:test';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'MouseEvent', 'CustomEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });

const observers = [];
class TestIntersectionObserver {
  constructor(callback, options) {
    this.callback = callback;
    this.options = options;
    this.observed = new Set();
    this.disconnected = false;
    observers.push(this);
  }
  observe(element) { this.observed.add(element); }
  unobserve(element) { this.observed.delete(element); }
  disconnect() { this.disconnected = true; this.observed.clear(); }
}
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);

document.body.innerHTML = '<div id="task-edit-modal" hidden></div>';
globalThis.fetch = async url => ({
  ok: true,
  json: async () => url === '/api/config'
    ? { AVAILABLE_AGENTS: ['claude', 'codex'] }
    : url === '/api/sessions' ? { sessions: [] } : {},
});

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt337-dom-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as cards from './src/client/task-card.js';
        export * as editor from './src/client/task-edit-modal.js';
        export { forwardTaskStateMessage } from './src/client/attention-ws.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
        export { AGENT_PERMISSION_MODES } from './src/client/permission-mode.js';
        export { setProjectPermissionMode } from './src/client/group-label.js';
        export { setLocale } from './src/client/i18n.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, cards, state, api, forwardTaskStateMessage, AGENT_PERMISSION_MODES, setProjectPermissionMode, setLocale } = await import(pathToFileURL(bundlePath).href);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const modal = () => document.getElementById('task-edit-modal');
  const task = (id, overrides = {}) => ({
    id, title: `Title ${id}`, description: `Description ${id}`, status: 'pending',
    category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1,
    agentAssignee: null, ...overrides,
  });
  const tasks = new Map([
    ['TPT1', task('TPT1')],
    ['TPT2', task('TPT2')],
    ['LOCKED', task('LOCKED', { status: 'in_progress', agentAssignee: 'codex' })],
    // (TPT9417) A teammate's task this user may not change: the API's can_edit is false.
    ['OTHER', task('OTHER', { assignee: 2, canEdit: false })],
    ['BLOCKED', task('BLOCKED', { dependencies: ['TPT2'], agentAssignee: 'codex' })],
    ['HUMAN', task('HUMAN', { agentAssignee: 'human' })],
  ]);
  const writes = [];
  const subscriptions = [];
  let comments = [];
  let events = [];
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }, { id: 2, user_id: 2, name: 'Bob' }];
  const httpTasksGet = api.tasks.get; // (TPT665) the real _http() GET, for the open-error labels below
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()];
  const httpTasksUpdate = api.tasks.update; // (TPT9001) the real _http() PATCH, for the save-error labels below
  api.tasks.update = async (id, patch) => { writes.push({ id, patch }); return {}; };
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => comments;
  api.tasks.comments.create = async (id, content) => ({ id: 13, content, user: { id: 1, name: 'Alice' } });
  api.tasks.events.list = async () => ({ events, subscribed: true });
  api.tasks.events.setSubscription = async (id, subscribed) => { subscriptions.push({ id, subscribed }); };

  // Open, edit and save through rendered controls and the real PATCH path.
  await board.openTaskEditModal('TPT1');
  assert.equal(modal().hidden, false);
  assert.equal(modal().dataset.taskId, 'TPT1');
  const title = modal().querySelector('.modal-title-input');
  assert.equal(title.value, 'Title TPT1');
  title.value = 'Edited title';
  title.dispatchEvent(new Event('input', { bubbles: true }));
  assert.equal(modal().querySelector('.btn-modal-save').disabled, false);
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { title: 'Edited title' } });
  assert.equal(modal().querySelector('.btn-modal-save').disabled, true);

  // Interactive close offers one confirmation. Cancel keeps draft; confirm disposes it.
  title.value = 'Unsaved title';
  title.dispatchEvent(new Event('input', { bubbles: true }));
  const canceledClose = board.requestCloseTaskEditModal();
  await tick();
  assert.equal(document.querySelectorAll('.modal-overlay--over-modal').length, 1);
  const duplicateClose = board.requestCloseTaskEditModal();
  assert.equal(await duplicateClose, false);
  document.querySelector('.modal-overlay--over-modal .btn-cancel').click();
  assert.equal(await canceledClose, false);
  assert.equal(modal().hidden, false);
  const confirmedClose = board.requestCloseTaskEditModal();
  await tick();
  document.querySelector('.modal-overlay--over-modal .btn-confirm').click();
  assert.equal(await confirmedClose, true);
  assert.equal(modal().hidden, true);

  // Persist permission choices through the modal; reopening reads saved API state.
  const originalUpdate = api.tasks.update;
  api.tasks.update = async (id, patch) => {
    const result = await originalUpdate(id, patch);
    if ('agent_permission_mode' in patch) tasks.get(id).agentPermissionMode = patch.agent_permission_mode;
    return result;
  };
  const permissionCard = document.createElement('div');
  permissionCard.innerHTML = cards.renderCard(tasks.get('TPT1'));
  document.body.appendChild(permissionCard);
  await cards.openPermissionModeSettings('TPT1');
  const permissionTrigger = () => modal().querySelector('#modal-permission-mode');
  const permissionValue = () => modal().querySelector('input[name="modal-permission-mode"]').value;
  const choosePermission = value => {
    permissionTrigger().click();
    // (TPT9084) The open listbox is portaled to <body>; closed, it sits back inside the modal.
    document.querySelector(`.permission-mode-select-menu[data-portaled="1"] [role="option"][data-value="${value}"]`).click();
  };
  assert.equal(document.activeElement, permissionTrigger());
  assert.equal(modal().querySelectorAll('[data-permission-mode-select] [role="option"]').length, AGENT_PERMISSION_MODES.length + 1);
  assert.equal(permissionValue(), '');
  choosePermission('bypass');
  await cards.openPermissionModeSettings('TPT1');
  assert.equal(permissionValue(), 'bypass', 'focusing an existing workspace keeps the draft');
  assert.equal(document.activeElement, permissionTrigger());
  assert.equal(writes.at(-1).patch.title, 'Edited title', 'selection waits for Save');
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { agent_permission_mode: 'bypass' } });
  assert.ok(permissionCard.querySelector('.card-permission-btn .permission-mode-icon--bypass'));
  board.closeTaskEditModal(true);
  await cards.openPermissionModeSettings('TPT1');
  assert.equal(permissionValue(), 'bypass');
  choosePermission('plan');
  modal().querySelector('.btn-modal-reset').click();
  assert.equal(permissionValue(), 'bypass', 'Reset restores saved choice and rebinds widget');
  choosePermission('');
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { agent_permission_mode: null } });
  assert.equal(permissionCard.querySelector('.card-permission-btn').dataset.permissionMode, '');
  board.closeTaskEditModal(true);
  await cards.openPermissionModeSettings('TPT1');
  assert.equal(permissionValue(), '');
  board.closeTaskEditModal(true);
  permissionCard.remove();
  api.tasks.update = originalUpdate;
  console.log('TPT9071_PERMISSION_MODE_PASS');

  // (TPT9161) Cowboy-coding mode: shown only while the draft starts in Bypass (override or the
  // project default), hidden and unchecked otherwise; Save writes cowboy_mode, an explicit false
  // once the draft leaves Bypass. Every switch must run without a console or listener error.
  const cowboyErrors = [];
  const consoleError = console.error;
  console.error = (...args) => { cowboyErrors.push(args.map(String).join(' ')); consoleError(...args); };
  const onWindowError = event => cowboyErrors.push(String(event.error || event.message));
  window.addEventListener('error', onWindowError);
  api.tasks.update = async (id, patch) => {
    const result = await originalUpdate(id, patch);
    if ('agent_permission_mode' in patch) tasks.get(id).agentPermissionMode = patch.agent_permission_mode;
    if ('cowboy_mode' in patch) tasks.get(id).cowboyMode = patch.cowboy_mode;
    return result;
  };
  tasks.set('COW', task('COW', { agentPermissionMode: null, cowboyMode: false }));
  tasks.set('STALE', task('STALE', { agentPermissionMode: 'auto', cowboyMode: true }));
  tasks.set('OTHERCOW', task('OTHERCOW', { assignee: 2, canEdit: false, agentPermissionMode: 'bypass', cowboyMode: true }));
  const cowboyCard = document.createElement('div');
  cowboyCard.innerHTML = cards.renderCard(tasks.get('COW'));
  document.body.appendChild(cowboyCard);
  const cowboyRow = () => modal().querySelector('.modal-cowboy-mode-row');
  const cowboyBox = () => modal().querySelector('#modal-cowboy-mode');
  const setCowboy = value => {
    cowboyBox().value = value;
    cowboyBox().dispatchEvent(new Event('change', { bubbles: true }));
  };
  const save = async () => { modal().querySelector('.btn-modal-save').click(); await tick(); };
  const cowboyTip = () => cowboyCard.querySelector('.card-permission-btn').dataset.tip;
  setProjectPermissionMode('auto');
  await board.openTaskEditModal('COW');
  assert.equal(cowboyRow().hidden, true, 'Project Default (Auto) hides the checkbox');
  assert.equal(cowboyBox().value, 'disabled');
  assert.equal(modal().querySelector('label[for="modal-cowboy-mode"]').textContent, 'Cowboy-Coding mode');
  assert.equal(cowboyBox().title, 'Starts sessions for the next startable tasks when this one finishes. Bypass only.');
  assert.equal(cowboyRow().previousElementSibling.querySelector('#modal-permission-mode') !== null, true, 'sits right after the permission select');
  choosePermission('bypass');
  assert.equal(cowboyRow().hidden, false, 'Bypass shows it');
  assert.equal(cowboyBox().value, 'disabled');
  assert.equal(cowboyBox().disabled, false);
  setCowboy('project');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COW', patch: { agent_permission_mode: 'bypass', cowboy_mode: 'project' } });
  assert.equal(cowboyTip(), 'Permission mode: Bypass · 🤠 Cowboy-coding mode (Whole Project)', 'the card tip gains the marker');
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('COW');
  assert.equal(cowboyRow().hidden, false);
  assert.equal(cowboyBox().value, 'project', 'reopening reads the saved flag');
  setCowboy('related');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COW', patch: { cowboy_mode: 'related' } });
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('COW');
  assert.equal(cowboyBox().value, 'related');
  setCowboy('project');
  await save();
  choosePermission('');
  assert.equal(cowboyRow().hidden, true, 'back to Project Default (Auto) hides it');
  assert.equal(cowboyBox().value, 'disabled');
  choosePermission('bypass');
  assert.equal(cowboyBox().value, 'disabled', 'a return to Bypass starts unchecked');
  modal().querySelector('.btn-modal-reset').click();
  assert.equal(cowboyRow().hidden, false);
  assert.equal(cowboyBox().value, 'project', 'Reset restores the saved flag');
  choosePermission('plan');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COW', patch: { agent_permission_mode: 'plan', cowboy_mode: 'disabled' } }, 'leaving Bypass saves false');
  assert.equal(cowboyTip(), 'Permission mode: Plan mode');
  board.closeTaskEditModal(true);

  // Inherited Bypass: Project Default ⇄ Bypass keeps the box, any other mode clears it.
  setProjectPermissionMode('bypass');
  tasks.get('COW').agentPermissionMode = null;
  await board.openTaskEditModal('COW');
  assert.equal(cowboyRow().hidden, false, 'an inherited Bypass shows it');
  setCowboy('project');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COW', patch: { cowboy_mode: 'project' } });
  choosePermission('bypass');
  assert.equal(cowboyBox().value, 'project', 'inherited Bypass to explicit Bypass keeps it');
  choosePermission('');
  assert.equal(cowboyBox().value, 'project');
  assert.equal(modal().querySelector('.btn-modal-save').disabled, true, 'a round trip back to the saved mode is clean');
  choosePermission('auto');
  assert.equal(cowboyRow().hidden, true);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COW', patch: { agent_permission_mode: 'auto', cowboy_mode: 'disabled' } });
  board.closeTaskEditModal(true);

  // A flag stored under a Bypass the task no longer starts in stays hidden and untouched.
  await board.openTaskEditModal('STALE');
  assert.equal(cowboyRow().hidden, true);
  assert.equal(cowboyBox().value, 'disabled');
  const staleTitle = modal().querySelector('.modal-title-input');
  staleTitle.value = 'Stale edited';
  staleTitle.dispatchEvent(new Event('input', { bubbles: true }));
  await save();
  assert.deepEqual(writes.at(-1), { id: 'STALE', patch: { title: 'Stale edited' } });
  choosePermission('bypass');
  assert.equal(cowboyRow().hidden, false);
  assert.equal(cowboyBox().value, 'disabled', 'a stale flag never reappears checked');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'STALE', patch: { agent_permission_mode: 'bypass', cowboy_mode: 'disabled' } });
  board.closeTaskEditModal(true);

  // Read-only tasks show the saved state but lock it; proposals never render it; Ukrainian copy.
  await board.openTaskEditModal('OTHERCOW');
  assert.equal(cowboyRow().hidden, false);
  assert.equal(cowboyBox().value, 'project');
  assert.equal(cowboyBox().disabled, true);
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('new-cow', { preloadedTask: task('new-cow', { agentPermissionMode: 'bypass' }), onSavePreview: async () => {} });
  assert.equal(cowboyRow(), null);
  board.closeTaskEditModal(true);
  setLocale('uk');
  tasks.get('COW').agentPermissionMode = 'bypass';
  await board.openTaskEditModal('COW');
  assert.equal(modal().querySelector('label[for="modal-cowboy-mode"]').textContent, 'Ковбойський режим');
  assert.match(cowboyBox().title, /Без підтверджень/);
  board.closeTaskEditModal(true);
  setLocale('en');
  setProjectPermissionMode(null);
  cowboyCard.remove();
  api.tasks.update = originalUpdate;
  window.removeEventListener('error', onWindowError);
  console.error = consoleError;
  assert.deepEqual(cowboyErrors, [], 'no console or listener errors while switching modes');
  console.log('TPT9161_COWBOY_MODE_PASS');

  // View-only and agent-session locks remain distinct, with comments still available.
  await board.openTaskEditModal('OTHER');
  assert.equal(modal().querySelector('.modal-title-input').readOnly, true);
  assert.equal(modal().querySelector('.btn-modal-save').disabled, true);
  assert.ok(modal().querySelector('.modal-readonly-banner'));
  assert.equal(permissionTrigger().disabled, true);
  assert.ok(modal().querySelector('.comment-input'));
  board.closeTaskEditModal(true);
  // (TPT9457) The Agent picker carries the model and effort, and locks and unlocks with the status.
  const agentPicker = () => modal().querySelector('.agent-picker[data-name="agentAssignee"]');
  await board.openTaskEditModal('LOCKED');
  assert.equal(modal().querySelector('.modal-title-input').readOnly, true);
  assert.equal(agentPicker().classList.contains('agent-picker--disabled'), true);
  assert.equal(modal().querySelector('.modal-agent-model-select'), null, 'the menu holds the model');
  const statusSelect = modal().querySelector('.modal-status-select');
  // (TPT9511) Every General-tab field carries the one shared control class — the chip fields its
  // --chips modifier — locked or not, and the Agent trigger keeps it through the re-render a
  // status change runs.
  const fieldControls = () => ({
    sprint: modal().querySelector('.sprint-combo[data-id="modal-sprint-combo"] .sprint-combo-input'),
    member: modal().querySelector('.member-combo[data-id="modal-member-combo"] .member-combo-input'),
    agent: agentPicker()?.querySelector('.agent-picker-trigger'),
    permission: permissionTrigger(),
    cowboy: modal().querySelector('#modal-cowboy-mode'),
    tags: modal().querySelector('.modal-tags'),
    deps: modal().querySelector('.modal-deps'),
  });
  const assertFieldControls = label => {
    for (const [name, el] of Object.entries(fieldControls())) {
      assert.ok(el, `${label}: ${name} is rendered`);
      assert.equal(el.classList.contains('modal-field-control'), true, `${label}: ${name} carries .modal-field-control`);
      assert.equal(el.classList.contains('modal-field-control--chips'), name === 'tags' || name === 'deps', `${label}: ${name} chip modifier`);
    }
  };
  assertFieldControls('locked');
  statusSelect.value = 'pending';
  statusSelect.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(modal().querySelector('.modal-title-input').readOnly, false);
  assert.equal(agentPicker().classList.contains('agent-picker--disabled'), false);
  assertFieldControls('unlocked');
  board.closeTaskEditModal(true);

  // Preview and dependency paths retain their distinct controls after extraction.
  let previewSaved = null;
  await board.openTaskEditModal('new-1', {
    preloadedTask: task('new-1'),
    onSavePreview: async draft => { previewSaved = structuredClone(draft); },
  });
  assert.equal(modal().querySelector('.modal-tab-btn[data-tab="comments"]').hidden, true);
  assert.equal(modal().querySelector('.modal-context-btns').hidden, true);
  const previewTitle = modal().querySelector('.modal-title-input');
  previewTitle.value = 'Planned title';
  previewTitle.dispatchEvent(new Event('input', { bubbles: true }));
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.equal(previewSaved.title, 'Planned title');
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('TPT1', {
    preloadedTask: task('TPT1', { title: 'Proposed title' }),
    compareTask: task('TPT1'),
    onSavePreview: async () => {},
  });
  assert.ok(modal().querySelector('.task-edit-panel--diff'));
  assert.match(modal().querySelector('.diff-title-display[data-diff-side="new"]').textContent, /Proposed title/);
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('BLOCKED');
  await tick();
  assert.equal(modal().querySelector('[data-action="start"]').disabled, true);
  board.closeTaskEditModal(true);

  // Comment and event tabs load live rows, attach visibility observers, and dispose them.
  comments = [{ id: 11, content: 'First comment', user: { id: 2, name: 'Bob' } }];
  events = [{ id: 21, title: 'Task updated', body: 'Status changed', actor: { id: 2, name: 'Bob' } }];
  let resizeListeners = 0;
  const add = window.addEventListener.bind(window);
  const remove = window.removeEventListener.bind(window);
  window.addEventListener = (type, listener, options) => { if (type === 'resize') resizeListeners++; return add(type, listener, options); };
  window.removeEventListener = (type, listener, options) => { if (type === 'resize') resizeListeners--; return remove(type, listener, options); };
  await board.openTaskEditModal('TPT1');
  await tick();
  modal().querySelector('.modal-tab-btn[data-tab="comments"]').click();
  assert.match(modal().querySelector('.comments-list').textContent, /First comment/);
  assert.ok(observers.some(observer => observer.observed.size > 0));
  const commentInput = modal().querySelector('.comment-input');
  commentInput.value = 'New comment';
  modal().querySelector('.comment-submit').click();
  await tick();
  assert.match(modal().querySelector('.comments-list').textContent, /New comment/);
  modal().querySelector('.modal-tab-btn[data-tab="notifications"]').click();
  await tick();
  assert.match(modal().querySelector('.notif-events-list').textContent, /Task updated/);
  const checkbox = modal().querySelector('.modal-notif-subscribed-checkbox');
  checkbox.checked = false;
  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  assert.deepEqual(subscriptions.at(-1), { id: 'TPT1', subscribed: false });
  board.closeTaskEditModal(true);
  assert.ok(observers.every(observer => observer.disconnected));
  assert.equal(resizeListeners, 0);
  assert.equal(document.querySelector('.tag-typeahead-dropdown, .dep-typeahead-dropdown, .member-typeahead-dropdown'), null);

  // Reopening another task does not retain the previous draft, comments or event rows.
  comments = [];
  events = [];
  await board.openTaskEditModal('TPT2');
  await tick();
  assert.equal(modal().dataset.taskId, 'TPT2');
  assert.equal(modal().querySelector('.modal-title-input').value, 'Title TPT2');
  assert.doesNotMatch(modal().textContent, /First comment|Task updated/);
  board.closeTaskEditModal(true);
  assert.equal(resizeListeners, 0);

  // (TPT466) Task workspace: Edit / Agent Terminal / Chat panes in one modal. The terminal and
  // chat come in through the window.TipTask bridges, mounted into their pane on first visit.
  const mounts = { terminal: [], chat: [] };
  window.TipTask = {
    mountTaskTerminal(host, id, title, desc, status, opts) {
      const ctrl = {
        id, host, title, opts, shown: 0, hidden: 0, detached: 0,
        show() { this.shown++; }, hide() { this.hidden++; }, detach() { this.detached++; },
      };
      host.insertAdjacentHTML('beforeend', '<div class="fake-xterm"></div>');
      mounts.terminal.push(ctrl);
      return ctrl;
    },
    taskChat: {
      mount(host, id, opts) {
        const handle = {
          id, host, opts, shown: 0, hidden: 0, disposed: 0, edited: [], launches: [], closeRequests: [], closed: [],
          show() { this.shown++; }, hide() { this.hidden++; }, dispose() { this.disposed++; },
          taskEdited(key) { this.edited.push(key); },
          launch(pick) { this.launches.push(pick); },
          // (TPT9583) The workspace ✕ on the Chat pane: what the chat was asked, and the closer's answer.
          async requestClose(collapse, opts) {
            this.closeRequests.push(opts);
            this.closed.push(await collapse());
          },
        };
        host.insertAdjacentHTML('beforeend', '<textarea class="fake-chat-input"></textarea>');
        mounts.chat.push(handle);
        return handle;
      },
    },
  };
  const tab = pane => modal().querySelector(`.task-modal-tab[data-pane="${pane}"]`);
  const paneEl = pane => modal().querySelector(`.task-modal-pane--${pane}`);
  await board.openTaskEditModal('TPT1');
  await tick();
  assert.equal(modal().querySelectorAll('.task-modal-tab').length, 3);
  assert.equal(modal().querySelector('.task-edit-panel').dataset.pane, 'edit');
  assert.equal(modal().querySelector('.btn-modal-chat'), null);
  // (TPT479) The rail is uncovered on every pane, and ✕ is the close control on Edit too.
  assert.ok(modal().querySelector('.task-edit-overlay--rail'), 'rail stays live beside the edit pane');
  assert.ok(document.body.classList.contains('task-modal-rail'));
  assert.ok(modal().querySelector('.btn-modal-close'));
  const draftTitle = modal().querySelector('.modal-title-input');
  draftTitle.value = 'Draft across tabs';
  draftTitle.dispatchEvent(new Event('input', { bubbles: true }));

  // Chat: mounted once into its pane; the unsaved title rides along, flagged on the Edit tab.
  tab('chat').click();
  assert.equal(modal().dataset.pane, 'chat');
  assert.equal(paneEl('edit').hidden, true);
  assert.equal(paneEl('chat').hidden, false);
  assert.equal(mounts.chat.length, 1);
  assert.equal(mounts.chat[0].host, paneEl('chat'));
  assert.equal(mounts.chat[0].id, 'TPT1');
  assert.equal('launch' in mounts.chat[0].opts, false, 'a tab visit carries no Discuss pick');
  assert.equal(tab('edit').querySelector('.task-modal-tab-dot').hidden, false);
  assert.ok(modal().querySelector('.task-edit-overlay--rail'), 'rail stays live beside the chat pane');
  mounts.chat[0].host.querySelector('.fake-chat-input').value = 'typed in chat';

  // Terminal with no session: an empty state, nothing mounted.
  tab('terminal').click();
  assert.equal(mounts.terminal.length, 0);
  assert.ok(paneEl('terminal').querySelector('.task-modal-empty'));
  assert.ok(modal().querySelector('.task-edit-overlay--rail'), 'rail stays live beside the terminal pane');
  assert.ok(document.body.classList.contains('task-modal-rail'));
  assert.equal(mounts.chat[0].hidden, 1);

  // With a session it mounts into the pane; switching away hides it, back shows the same one.
  state.activeSessions.add('TPT1');
  tab('edit').click();
  assert.equal(modal().querySelector('.modal-title-input').value, 'Draft across tabs', 'draft kept');
  assert.equal(tab('edit').querySelector('.task-modal-tab-dot').hidden, true);
  assert.ok(document.body.classList.contains('task-modal-rail'), 'switching to Edit keeps the rail');
  assert.ok(modal().querySelector('.task-edit-overlay--rail'));
  const termDot = () => tab('terminal').querySelector('.task-modal-tab-dot');
  assert.equal(termDot().hidden, false, 'a live session lights the tab dot');
  assert.equal(termDot().title, 'Connected', 'the board-state fallback names the live session');
  tab('terminal').click();
  assert.equal(mounts.terminal.length, 1);
  assert.equal(mounts.terminal[0].host, paneEl('terminal'));
  assert.equal(typeof mounts.terminal[0].opts.onClosed, 'function');
  // (TPT479) The tab dot is the one status light: it follows what the xterm reports.
  mounts.terminal[0].opts.onStatus('paused', 'Paused');
  assert.ok(termDot().classList.contains('task-modal-tab-dot--paused'));
  assert.equal(termDot().title, 'Paused');
  mounts.terminal[0].opts.onStatus('exited', 'Exited (code 0)');
  assert.ok(termDot().classList.contains('task-modal-tab-dot--exited'));
  assert.equal(termDot().classList.contains('task-modal-tab-dot--paused'), false);
  mounts.terminal[0].opts.onStatus('', 'Connected');
  assert.equal(termDot().classList.contains('task-modal-tab-dot--exited'), false);
  assert.equal(termDot().hidden, false);
  tab('chat').click();
  assert.equal(mounts.terminal[0].hidden, 1);
  assert.equal(mounts.chat.length, 1, 'chat is not remounted');
  assert.equal(paneEl('chat').querySelector('.fake-chat-input').value, 'typed in chat');
  tab('terminal').click();
  assert.equal(mounts.terminal.length, 1, 'terminal is not remounted');
  assert.equal(mounts.terminal[0].shown, 1, 'the return visit shows (refits) the mounted xterm');

  // Reset rebuilds the form only — the mounted panes are carried over node for node.
  const xterm = modal().querySelector('.fake-xterm');
  const chatInput = modal().querySelector('.fake-chat-input');
  modal().querySelector('.btn-modal-reset').click();
  assert.equal(modal().querySelector('.fake-xterm'), xterm);
  assert.equal(modal().querySelector('.fake-chat-input'), chatInput);
  assert.equal(modal().dataset.pane, 'terminal');
  assert.equal(modal().querySelector('.modal-title-input').value, 'Title TPT1');

  // A save from the Edit pane is reported to the chat pane.
  tab('edit').click();
  const savedTitle = modal().querySelector('.modal-title-input');
  savedTitle.value = 'Saved from workspace';
  savedTitle.dispatchEvent(new Event('input', { bubbles: true }));
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(mounts.chat[0].edited, ['TPT1']);

  // The xterm going away on its own leaves the empty state behind.
  mounts.terminal[0].opts.onClosed();
  state.activeSessions.delete('TPT1');
  tab('terminal').click();
  assert.ok(paneEl('terminal').querySelector('.task-modal-empty'));

  // Close detaches both: their server session and chat keep running.
  board.closeTaskEditModal(true);
  assert.equal(mounts.chat[0].disposed, 1);
  assert.equal(modal().dataset.pane, undefined);
  assert.equal(document.body.classList.contains('task-modal-rail'), false);

  // openTaskWorkspace() opens on the requested pane, and switches pane on an open workspace.
  await board.openTaskWorkspace('TPT2', { pane: 'chat' });
  await tick();
  assert.equal(modal().dataset.taskId, 'TPT2');
  assert.equal(modal().dataset.pane, 'chat');
  assert.equal(mounts.chat.at(-1).id, 'TPT2');
  await board.openTaskWorkspace('TPT2', { pane: 'edit' });
  assert.equal(modal().dataset.pane, 'edit');

  // (TPT9268) A card Discuss pick rides the route into the Chat pane: the chat already mounted
  // in the open workspace takes it through launch(), once; a fresh workspace mounts with it.
  const chatMounts = mounts.chat.length;
  await board.openTaskWorkspace('TPT2', { pane: 'chat', chat: { model: 'codex:gpt-5.1' } });
  assert.equal(modal().dataset.pane, 'chat');
  assert.equal(mounts.chat.length, chatMounts, 'the mounted chat is reused');
  assert.deepEqual(mounts.chat.at(-1).launches, [{ model: 'codex:gpt-5.1' }]);
  tab('edit').click();
  tab('chat').click();
  assert.deepEqual(mounts.chat.at(-1).launches, [{ model: 'codex:gpt-5.1' }], 'a pick is applied once');
  board.closeTaskEditModal(true);
  await board.openTaskWorkspace('TPT2', { pane: 'chat', chat: { model: 'claude:opus' } });
  await tick();
  assert.equal(modal().dataset.pane, 'chat');
  assert.equal(mounts.chat.length, chatMounts + 1);
  assert.deepEqual(mounts.chat.at(-1).opts.launch, { model: 'claude:opus' }, 'the first mount starts with the pick');
  assert.deepEqual(mounts.chat.at(-1).launches, []);
  await board.openTaskWorkspace('TPT2', { pane: 'edit' });
  assert.equal(modal().dataset.pane, 'edit');

  // (TPT479) Another task's workspace replaces this one in a single step: the open modal stays
  // up (rail and all) until the next task has loaded, and it opens straight onto its pane.
  const switching = board.openTaskWorkspace('TPT1', { pane: 'chat' });
  assert.equal(modal().hidden, false, 'no modal-less frame while the next task loads');
  assert.equal(modal().dataset.taskId, 'TPT2');
  assert.ok(document.body.classList.contains('task-modal-rail'));
  await switching;
  await tick();
  assert.equal(modal().dataset.taskId, 'TPT1');
  assert.equal(modal().dataset.pane, 'chat');
  assert.ok(modal().querySelector('.task-edit-overlay--rail'));

  // An unsaved draft still asks first, and a cancelled confirm keeps the workspace as it was.
  tab('edit').click();
  const dirtyTitle = modal().querySelector('.modal-title-input');
  dirtyTitle.value = 'Unsaved switch';
  dirtyTitle.dispatchEvent(new Event('input', { bubbles: true }));
  const guarded = board.openTaskWorkspace('TPT2', { pane: 'terminal' });
  await tick();
  const cancel = document.querySelector('.modal-overlay--over-modal .btn-cancel');
  assert.ok(cancel, 'discard confirm is shown');
  cancel.click();
  await guarded;
  await tick();
  assert.equal(modal().dataset.taskId, 'TPT1');
  assert.equal(modal().querySelector('.modal-title-input').value, 'Unsaved switch');
  board.closeTaskEditModal(true);

  // (TPT485) The rail stays clickable while the next task loads, so opens overlap: the latest
  // wins. The open workspace — not only a mounted xterm — owns the rail's active row, on every
  // pane, and the row lets go once the workspace closes.
  const navHost = document.createElement('div');
  navHost.id = 'active-sessions-list';
  document.body.appendChild(navHost);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => (url === '/api/sessions' ? { ok: false, json: async () => null } : realFetch(url));
  state.activeSessions.add('TPT1');
  state.activeSessions.add('TPT2');
  const realGet = api.tasks.get;
  let releaseSlow = null;
  api.tasks.get = async id => {
    if (id === 'TPT2') await new Promise(resolve => { releaseSlow = resolve; });
    return realGet(id);
  };
  const slowOpen = board.openTaskWorkspace('TPT2', { pane: 'edit' });
  await tick();
  await board.openTaskWorkspace('TPT1', { pane: 'edit' });
  await tick();
  releaseSlow();
  await slowOpen;
  await tick();
  api.tasks.get = realGet;
  assert.equal(modal().dataset.taskId, 'TPT1', 'an earlier, slower open never replaces the latest');
  const activeRow = () => navHost.querySelector('.active-session-item.active')?.dataset.taskId;
  assert.equal(activeRow(), 'TPT1');
  for (const pane of ['chat', 'edit']) {
    tab(pane).click();
    await tick();
    assert.equal(activeRow(), 'TPT1', `rail row stays active on ${pane}`);
    assert.ok(document.body.classList.contains('task-modal-rail'));
  }
  board.closeTaskEditModal(true);
  assert.equal(activeRow(), undefined, 'closing the workspace releases its row');
  state.activeSessions.delete('TPT1');
  state.activeSessions.delete('TPT2');

  // (TPT9201) A human row opens the task's Edit pane, never a terminal, and the open workspace
  // owns its highlight the way it owns a session row's.
  const humanHost = document.createElement('div');
  humanHost.id = 'active-human-tasks-list';
  document.body.appendChild(humanHost);
  state.taskCategoryById.set('TPT2', 'HUMAN');
  state.taskStatusById.set('TPT2', 'in_progress');
  state.taskTitleById.set('TPT2', 'Human work');
  board.syncActiveSessionsNav();
  const humanRow = () => humanHost.querySelector('.active-session-item');
  assert.equal(humanRow().dataset.taskId, 'TPT2');
  assert.equal(humanRow().classList.contains('active'), false);
  humanRow().click();
  await tick();
  assert.equal(modal().dataset.taskId, 'TPT2', 'a human row opens its task');
  assert.equal(modal().dataset.pane, 'edit', 'on the Edit pane');
  assert.ok(humanRow().classList.contains('active'), 'the open workspace highlights its human row');
  assert.equal(activeRow(), undefined, 'no session row takes the highlight');
  board.closeTaskEditModal(true);
  assert.equal(humanRow().classList.contains('active'), false, 'closing the workspace releases the human row');
  state.taskCategoryById.delete('TPT2');
  state.taskStatusById.delete('TPT2');
  state.taskTitleById.delete('TPT2');
  humanHost.remove();

  globalThis.fetch = realFetch;
  navHost.remove();

  // (TPT9583) ✕ on the Chat pane is the chat's own close control: the mounted chat gets the
  // request with the workspace's closer (Alt held: ask again), and the session ends only when the
  // closer did close. The other panes' ✕ closes without the chat's dialog.
  const closeX = (init = {}) => modal().querySelector('.btn-modal-close')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }));
  await board.openTaskWorkspace('TPT1', { pane: 'chat' });
  await tick();
  let chatPane = mounts.chat.at(-1);
  closeX();
  await tick();
  assert.deepEqual(chatPane.closeRequests, [{ askAgain: false }], 'the chat is asked');
  assert.deepEqual(chatPane.closed, [true], 'its closer closed the workspace');
  assert.equal(modal().dataset.pane, undefined);
  await board.openTaskWorkspace('TPT1', { pane: 'chat' });
  await tick();
  chatPane = mounts.chat.at(-1);
  tab('edit').click();
  const keptTitle = modal().querySelector('.modal-title-input');
  keptTitle.value = 'Kept while closing';
  keptTitle.dispatchEvent(new Event('input', { bubbles: true }));
  tab('chat').click();
  closeX({ altKey: true });
  await tick();
  document.querySelector('.modal-overlay--over-modal .btn-cancel').click();
  await tick();
  await tick();
  assert.deepEqual(chatPane.closeRequests, [{ askAgain: true }], 'Alt asks again');
  assert.deepEqual(chatPane.closed, [false], 'a kept draft keeps the workspace, and the chat with it');
  assert.equal(modal().dataset.pane, 'chat');
  tab('edit').click();
  closeX();
  await tick();
  document.querySelector('.modal-overlay--over-modal .btn-confirm').click();
  await tick();
  await tick();
  assert.equal(chatPane.closeRequests.length, 1, 'the Edit pane\'s ✕ never asks the chat');
  assert.equal(chatPane.disposed, 1, 'it closes the workspace, detaching the chat');
  assert.equal(modal().dataset.pane, undefined);

  // Proposal, diff and stacked (hideActions) modals stay edit-only.
  await board.openTaskEditModal('new-2', { preloadedTask: task('new-2'), onSavePreview: async () => {} });
  assert.equal(modal().querySelector('.task-modal-tabs'), null);
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('TPT1', { hideActions: true });
  assert.equal(modal().querySelector('.task-modal-tabs'), null);
  board.closeTaskEditModal(true);
  console.log('TPT337_DOM_PASS');

  // Drive the production task-state handler through the Electron attention socket's
  // dispatcher. Keep the board itself unmounted to exercise the editor independently.
  {
    const shell = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
    const reconciler = shell.match(/^function handleObjectiveTaskStateEvent\(msg\) \{[\s\S]*?^}/m)[0];
    const handleTaskState = new Function('state', `
      const isDropInProgress = () => false;
      const isTasksSectionTab = () => false;
      const syncObjectiveTabsState = () => false;
      function invalidateLoadAndRender() {}
      function patchCachedBoardTasks() {}
      ${reconciler}
      return handleObjectiveTaskStateEvent;
    `)({ ...state, activeTab: 'new_task' });
    const onTaskState = e => handleTaskState(e.detail);
    document.addEventListener('tiptask:task-state-update', onTaskState);
    window.TipTask.completionNotifications = { observeTaskStatusForCompletion() {} };
    window.TipTask.taskBoard = { refreshTaskEditSnapshot: board.refreshTaskEditSnapshot };

    const id = 'TPT9631';
    let savedTask = task(id, { status: 'in_progress', agentAssignee: 'codex' });
    let savedComments = [];
    let reads = 0;
    let commentReads = 0;
    let delayedRead;
    let delayedComments;
    const getTask = api.tasks.get;
    const listComments = api.tasks.comments.list;
    api.tasks.get = key => {
      if (key !== id) return getTask(key);
      reads += 1;
      const pending = delayedRead;
      delayedRead = null;
      return pending || Promise.resolve(structuredClone(savedTask));
    };
    api.tasks.comments.list = key => {
      if (key !== id) return listComments(key);
      commentReads += 1;
      const pending = delayedComments;
      delayedComments = null;
      return pending || Promise.resolve(structuredClone(savedComments));
    };
    const sendTask = update => forwardTaskStateMessage({ type: 'task:updated', task: update });
    await board.openTaskEditModal(id);
    await tick();
    state.activeSessions.add(id);
    board.updateClaudeButtons();
    const find = selector => modal().querySelector(selector);
    const select = find('.modal-status-select');
    const save = find('.btn-modal-save');
    const titleInput = find('.modal-title-input');
    const mode = () => find('[data-action="start"]').dataset.sessionMode;
    const stop = () => find('[data-action="stop"]');
    const chips = (selector, key) => [...modal().querySelectorAll(selector)].map(chip => chip.dataset[key]);
    const input = (element, value) => {
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    assert.equal(select.value, 'in_progress');
    assert.equal(mode(), 'running');
    assert.ok(stop());
    tab('terminal').click();
    sendTask({ id: 'TPT2', status: 'completed' });
    assert.equal(select.value, 'in_progress', 'another task cannot change the open form');
    assert.equal(reads, 1);

    savedTask = { ...savedTask, status: 'completed', title: 'Renamed during the run' };
    const olderFrame = { ...savedTask, status: 'in_progress' };
    sendTask(savedTask);
    await tick();
    assert.equal(select.value, 'completed', 'a matching frame refreshes even while Edit is hidden');
    assert.equal(modal().querySelector('.modal-head-title').textContent, savedTask.title);
    assert.equal(titleInput.value, savedTask.title);
    assert.equal(titleInput.readOnly, false);
    assert.equal(mode(), 'resume');
    assert.ok(stop(), 'the process can stay live after the task is completed');
    assert.equal(save.disabled, true);
    assert.equal(reads, 2);
    tab('edit').click();
    await tick();
    assert.equal(reads, 3);
    assert.equal(commentReads, 2);
    assert.equal(modal().querySelector('.modal-status-select'), select, 'the editor stayed mounted');

    savedTask = { ...savedTask, status: 'in_progress' };
    sendTask({ id });
    await tick();
    assert.equal(reads, 4, 'a partial frame rereads the task');
    assert.equal(select.value, 'in_progress');
    tab('terminal').click();
    savedTask = {
      ...savedTask, status: 'completed', description: 'Terminal wrote a fresh description',
      priority: 37, assignee: 2, agentAssignee: 'claude', claudeModel: 'opus',
      effort: 'high', claudeDesignMode: true, agentPermissionMode: 'bypass',
      cowboyMode: 'related', tags: ['from-terminal'], dependencies: ['TPT2'],
    };
    savedComments = [{ id: 101, content: 'Resolution from terminal', user: { id: 1, name: 'Alice' } }];
    window.TipTask.fetchActiveSessions = async () => { state.activeSessions.delete(id); };
    tab('edit').click();
    await tick();
    assert.equal(select.value, 'completed', 'return catches a completion whose frame was missed');
    assert.equal(find('.modal-desc-display').textContent.trim(), savedTask.description);
    assert.equal(find('.sprint-combo').dataset.current, '37');
    assert.match(find('.sprint-combo-input').value, /37/);
    assert.match(find('.assignee-combobox-selection').textContent, /Bob/);
    assert.match(find('#modal-agent-trigger').textContent, /Claude.*Opus.*High/is);
    assert.equal(find('.modal-claude-design-mode').checked, true);
    assert.equal(permissionValue(), 'bypass');
    assert.equal(find('.modal-cowboy-mode').value, 'related');
    assert.deepEqual(chips('.modal-tag-chip', 'tag'), ['from-terminal']);
    assert.deepEqual(chips('.modal-dep-chip', 'dep'), ['TPT2']);
    assert.match(find('.comments-list').textContent, /Resolution from terminal/);
    sendTask(olderFrame);
    await tick();
    assert.equal(select.value, 'completed', 'an old frame cannot roll back the fresh status');
    assert.equal(stop(), null);
    assert.equal(save.disabled, true);

    input(titleInput, 'Unsaved title');
    select.value = 'on_fire';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    input(find('.modal-tag-input'), 'draft-tag');
    find('.modal-tag-input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const composer = find('.comment-input');
    input(composer, 'Unsent comment');
    find('.modal-edit-btn[data-edit-field="description"]').click();
    const desc = find('.modal-desc-textarea');
    input(desc, 'Unsaved description');
    desc.setSelectionRange(2, 7);
    tab('chat').focus();
    tab('chat').click();
    let finishRead, finishComments;
    delayedRead = new Promise(resolve => { finishRead = resolve; });
    delayedComments = new Promise(resolve => { finishComments = resolve; });
    tab('edit').click();
    tab('chat').click();
    savedTask = {
      ...savedTask, status: 'pending', title: 'New saved title', description: 'Description from chat',
      priority: 0, assignee: null, agentAssignee: 'codex', codexModel: 'gpt-5.2',
      effort: 'medium', claudeDesignMode: false, agentPermissionMode: null,
      cowboyMode: 'disabled', tags: ['from-chat'], dependencies: [],
    };
    savedComments = [{ ...savedComments[0], content: 'Resolution edited from chat' }];
    tab('edit').click();
    await tick();
    finishRead(olderFrame);
    finishComments([{ ...savedComments[0], content: 'Stale comment' }]);
    await tick();
    assert.equal(find('.modal-desc-textarea'), desc, 'switching panes preserves the open editor');
    assert.equal(desc.value, 'Unsaved description');
    assert.deepEqual([desc.selectionStart, desc.selectionEnd], [2, 7]);
    assert.equal(titleInput.value, 'Unsaved title');
    assert.equal(select.value, 'on_fire');
    assert.deepEqual(chips('.modal-tag-chip', 'tag'), ['from-terminal', 'draft-tag']);
    assert.deepEqual(chips('.modal-dep-chip', 'dep'), []);
    assert.equal(find('.sprint-combo').dataset.current, 'null');
    assert.match(find('#modal-agent-trigger').textContent, /Codex.*Medium/is);
    assert.equal(permissionValue(), '');
    assert.equal(find('.modal-cowboy-mode-row').hidden, true);
    assert.match(find('.comments-list').textContent, /Resolution edited from chat/);
    assert.equal(composer.value, 'Unsent comment');
    assert.equal(save.disabled, false);
    find('.btn-modal-reset').click();
    assert.equal(find('.modal-status-select').value, 'pending');
    assert.equal(find('.modal-title-input').value, 'New saved title');
    assert.equal(find('.modal-desc-display').textContent.trim(), 'Description from chat');
    assert.deepEqual(chips('.modal-tag-chip', 'tag'), ['from-chat']);
    assert.equal(find('.btn-modal-save').disabled, true);

    // A clean open editor takes new text without losing its textarea or caret.
    find('.modal-edit-btn[data-edit-field="description"]').click();
    const cleanEditor = find('.modal-desc-textarea');
    cleanEditor.setSelectionRange(0, 11);
    tab('terminal').focus();
    tab('terminal').click();
    savedTask = { ...savedTask, description: 'Description from another run', canEdit: false };
    tab('edit').click();
    await tick();
    assert.equal(find('.modal-desc-textarea'), cleanEditor);
    assert.equal(cleanEditor.value, savedTask.description);
    assert.deepEqual([cleanEditor.selectionStart, cleanEditor.selectionEnd], [0, 11]);
    assert.equal(cleanEditor.readOnly, true);
    assert.equal(find('.modal-status-select').disabled, true);
    assert.equal(find('.modal-tag-input').disabled, true);
    assert.equal(find('.modal-tags .chip-remove').hidden, true);
    assert.equal(find('.modal-edit-lock').hidden, false);
    savedTask = { ...savedTask, canEdit: true };
    sendTask({ id });
    await tick();
    assert.equal(cleanEditor.readOnly, false);
    assert.equal(find('.modal-status-select').disabled, false);
    assert.equal(find('.modal-edit-lock'), null);

    const updateTask = api.tasks.update;
    let finishSave;
    api.tasks.update = (key, patch) => {
      assert.equal(key, id);
      assert.deepEqual(patch, { title: 'Saved after the update' });
      return new Promise(resolve => { finishSave = resolve; });
    };
    const nextTitle = modal().querySelector('.modal-title-input');
    nextTitle.value = 'Saved after the update';
    nextTitle.dispatchEvent(new Event('input', { bubbles: true }));
    modal().querySelector('.btn-modal-save').click();
    savedTask = { ...savedTask, status: 'completed', tags: ['concurrent-change'] };
    sendTask(savedTask);
    await tick();
    finishSave({});
    await tick();
    assert.equal(modal().querySelector('.modal-status-select').value, 'completed');
    assert.deepEqual(chips('.modal-tag-chip', 'tag'), ['concurrent-change']);
    assert.equal(modal().querySelector('.btn-modal-save').disabled, true, 'a concurrent save keeps the live status baseline');

    board.closeTaskEditModal(true);
    savedTask = { ...savedTask, status: 'pending', canEdit: false };
    await board.openTaskEditModal(id);
    assert.equal(find('.modal-desc-embed'), null);
    tab('chat').click();
    savedTask = { ...savedTask, canEdit: true };
    tab('edit').click();
    await tick();
    const editDescription = find('.modal-edit-btn[data-edit-field="description"]');
    assert.equal(editDescription.hidden, false);
    editDescription.click();
    assert.equal(find('.modal-desc-textarea').value, savedTask.description);
    api.tasks.update = updateTask;
    api.tasks.get = getTask;
    api.tasks.comments.list = listComments;
    document.removeEventListener('tiptask:task-state-update', onTaskState);
    board.closeTaskEditModal(true);
    delete window.TipTask;
    console.log('LIVE_TASK_EDIT_STATUS_PASS');
  }

  // (TPT568) Saving an agent assignee adds or removes Start without reopening the modal.
  const startBtn = () => modal().querySelector('.modal-actions-run [data-action="start"]');
  const pickAgent = value => modal()
    .querySelector(`.agent-picker[data-name="agentAssignee"] .agent-picker-option[data-value="${value}"]`)
    .click();
  await board.openTaskEditModal('HUMAN');
  await tick();
  assert.equal(startBtn(), null, 'human-assigned task has no Start');
  pickAgent('claude');
  assert.equal(startBtn(), null, 'unsaved agent change does not add Start');
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'HUMAN', patch: { agent_assignee: 'claude' } });
  assert.ok(startBtn(), 'Start appears after saving an agent assignee');
  assert.equal(startBtn().disabled, false);
  assert.equal(startBtn().dataset.sessionMode, 'start');
  assert.ok(startBtn().querySelector('.btn-label'));
  pickAgent('human');
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'HUMAN', patch: { agent_assignee: 'human' } });
  assert.equal(startBtn(), null, 'Start leaves after saving a human assignee');
  assert.equal(modal().querySelector('.modal-actions-run [data-action="stop"]'), null);
  board.closeTaskEditModal(true);
  console.log('TPT568_START_SYNC_PASS');

  // Exercise the page shell's real opener, the modal's save gate, and the shared launcher.
  const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
  const opener = template.slice(template.indexOf('function openBoardTaskEditModal('));
  const openBoardModal = new Function('openTaskEditModal', 'window', 'loadAndRender',
    `${opener.slice(0, opener.indexOf('\n}\n') + 3)}; return openBoardTaskEditModal;`
  )(board.openTaskEditModal, window, () => {});
  const launches = [], selections = [], confirmations = [];
  cards.registerCardCallbacks({
    onOpenTerminal: (...args) => launches.push(args),
    onOpenAgentSelectorModal: (...args) => { selections.push(args); },
    onShowClaudeConfirmModal: (...args) => confirmations.push(args),
  });
  window.TipTask = { taskCard: cards };
  state.availableAgents = ['claude', 'codex', 'pi'];
  state.sessionAgent = 'codex'; // A saved Pi choice takes precedence over a remembered agent.
  const kimi = 'openrouter/moonshotai/kimi-k3';
  state.objectiveProviders = [{ id: 'pi', configuredModels: ['image/model', kimi], toolLessModels: ['image/model'] }];
  // (TPT9457) Pi's rows are Model rows of its flyout in the Agent menu.
  function pickPi() {
    modal().querySelector('#modal-agent-trigger').click();
    const row = document.querySelector('.agent-picker-dropdown[data-portaled] [data-value="pi"]');
    const expand = el => el.querySelector(':scope > .agent-picker-flyout-caret')
      .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    expand(row);
    expand(row.querySelector(`[data-model="${kimi}"]`));
    row.querySelector('[data-effort="high"]').click();
  }
  const updateBeforePi = api.tasks.update;
  let releasePiSave;
  api.tasks.update = async (id, patch) => {
    writes.push({ id, patch });
    await new Promise(resolve => { releasePiSave = resolve; });
    return {};
  };
  await openBoardModal('TPT1');
  await tick();
  const editorBeforeStart = modal().querySelector('.task-edit-panel');
  pickPi();
  startBtn().click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { agent_assignee: 'pi', pi_model: kimi, effort: 'high' } });
  assert.equal(launches.length, 0, 'Start waits for the selection save');
  releasePiSave();
  await tick();
  assert.equal(modal().hidden, false, 'the task workspace stays open for the terminal');
  assert.equal(modal().querySelector('.task-edit-panel'), editorBeforeStart);
  assert.equal(launches.length, 1);
  assert.deepEqual(launches.at(-1)[4], { agent: 'pi', model: kimi });
  assert.equal(selections.length, 0, 'saved Pi selection bypasses the agent picker');
  // api.tasks.get still returns the old task: launch must use the successful save snapshot.
  assert.equal(tasks.get('TPT1').agentAssignee, null);

  api.tasks.update = async () => { throw new Error('Pi selection rejected'); };
  await openBoardModal('TPT1');
  await tick();
  pickPi();
  startBtn().click();
  await tick();
  assert.equal(launches.length, 1, 'failed selection save starts no terminal');
  assert.equal(selections.length, 0, 'failed save opens no picker');
  assert.equal(modal().hidden, false, 'failed save keeps draft open');
  assert.equal(modal().querySelector('.btn-modal-save').disabled, false);
  board.closeTaskEditModal(true);
  api.tasks.update = updateBeforePi;

  const savedTask = tasks.get('TPT1');
  tasks.set('TPT1', { ...savedTask, effort: 'high', agentAssignee: 'pi', piModel: kimi });
  const writesBeforeClean = writes.length;
  await openBoardModal('TPT1');
  await tick();
  startBtn().click();
  await tick();
  assert.equal(writes.length, writesBeforeClean, 'a previously saved Pi choice needs no PATCH');
  assert.deepEqual(launches.at(-1)[4], { agent: 'pi', model: kimi });
  assert.equal(selections.length, 0);

  tasks.set('TPT1', { ...savedTask, effort: 'high', agentAssignee: 'pi', piModel: 'previous/model' });
  await openBoardModal('TPT1');
  await tick();
  pickPi();
  startBtn().click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { pi_model: kimi } });
  assert.deepEqual(launches.at(-1)[4], { agent: 'pi', model: kimi }, 'changing only the Pi model also uses the saved choice');

  tasks.set('TPT1', { ...savedTask, status: 'completed', effort: 'high', agentAssignee: 'pi', piModel: kimi });
  await openBoardModal('TPT1');
  await tick();
  startBtn().click();
  await tick();
  assert.equal(confirmations.length, 1);
  assert.deepEqual(confirmations[0][4], { agent: 'pi', model: kimi });

  tasks.set('TPT1', savedTask);
  state.sessionAgent = null;
  await openBoardModal('TPT1');
  await tick();
  startBtn().click();
  await tick();
  assert.equal(selections.length, 1, 'an unassigned task still asks for an agent');
  delete window.TipTask;
  console.log('TPT9042_PI_START_PASS');

  // (TPT9001) A save the server rejects says "Save failed"; only a request that got no answer
  // says "Network error". Real _http() PATCH path, real tag-gate message.
  const { unregisteredTagError } = createRequire(import.meta.url)('../server/tag-registry-gate.js');
  const gateMessage = unregisteredTagError(['tt-save-label-probe'], {
    projectId: 2,
    registrySize: 1,
    note: 'Automatic registration could not describe these tags (tt-* tags always need create_system_tag).',
  }).message;
  const lastErrorToast = () => [...document.querySelectorAll('.tt-toast--error .tt-saving-label')].at(-1)?.textContent;
  const fetchBeforeSaveErrors = globalThis.fetch;
  const patches = [];
  let answerPatch = null;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method !== 'PATCH') return fetchBeforeSaveErrors(url, options);
    patches.push({ url, body: JSON.parse(options.body) });
    return answerPatch();
  };
  api.tasks.update = httpTasksUpdate;
  await board.openTaskEditModal('TPT1');
  await tick();
  const tagInput = modal().querySelector('.modal-tag-input');
  tagInput.value = 'tt-save-label-probe';
  tagInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  answerPatch = async () => ({ ok: false, status: 500, json: async () => ({ error: gateMessage }) });
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(patches.at(-1), {
    url: '/api/tasks/TPT1',
    body: { tags: ['tt-save-label-probe'], auto_register_tags: true },
  });
  assert.equal(lastErrorToast(), `Save failed: ${gateMessage}`);
  assert.equal(modal().querySelector('.btn-modal-save').disabled, false, 'draft stays dirty for a retry');
  answerPatch = async () => { throw new TypeError('Failed to fetch'); };
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.equal(patches.length, 2);
  assert.equal(lastErrorToast(), 'Network error: Failed to fetch');
  board.closeTaskEditModal(true);
  globalThis.fetch = fetchBeforeSaveErrors;
  console.log('TPT9001_SAVE_ERROR_LABEL_PASS');

  // (TPT665) A task open the server answered with a failure says "Could not open task"; only a
  // request that got no answer says "Network error". Real _http() GET path. The Retry banner is
  // still offered, and a recovered open still clears it.
  const openErrorBanner = () => document.getElementById('task-open-error-banner');
  const fetchBeforeOpenErrors = globalThis.fetch;
  let answerGet = null;
  globalThis.fetch = async (url, options = {}) => (options.method === 'GET' && url === '/api/tasks/TPT1?allowCached=1'
    ? answerGet()
    : fetchBeforeOpenErrors(url, options));
  const stubbedTasksGet = api.tasks.get;
  api.tasks.get = httpTasksGet;
  answerGet = async () => ({ ok: false, status: 500, json: async () => ({ error: 'Authentication required for this project' }) });
  await board.openTaskEditModal('TPT1');
  assert.equal(lastErrorToast(), 'Could not open task: Authentication required for this project');
  assert.equal(modal().hidden, true, 'a failed open paints no modal');
  assert.ok(openErrorBanner(), 'the Retry banner is still offered');
  answerGet = async () => { throw new TypeError('Failed to fetch'); };
  await board.openTaskEditModal('TPT1');
  assert.equal(lastErrorToast(), 'Network error: Failed to fetch');
  // A main process older than this renderer rejects without the envelope: the IPC wrapper never
  // reaches the toast.
  api.tasks.get = async () => { throw new Error("Error invoking remote method 'api:tasks.get': Error: API 500: boom"); };
  await board.openTaskEditModal('TPT1');
  assert.equal(lastErrorToast(), 'Could not open task: API 500: boom');
  // A proposal open whose config fetch got no answer is a network error too.
  globalThis.fetch = async (url, options = {}) => {
    if (url === '/api/config') throw new TypeError('Failed to fetch');
    return fetchBeforeOpenErrors(url, options);
  };
  await board.openTaskEditModal('new-3', { preloadedTask: task('new-3'), onSavePreview: async () => {} });
  assert.equal(lastErrorToast(), 'Network error: Failed to fetch');
  globalThis.fetch = fetchBeforeOpenErrors;
  api.tasks.get = stubbedTasksGet;
  await board.openTaskEditModal('TPT1');
  assert.equal(modal().dataset.taskId, 'TPT1');
  assert.equal(openErrorBanner(), null, 'a recovered open clears the banner');
  board.closeTaskEditModal(true);
  console.log('TPT665_OPEN_ERROR_LABEL_PASS');

  const queuedEdit = task('TPT1', { _cachedForEdit: true, agentAssignee: 'pi', dependencies: ['TPT2'] });
  api.tasks.get = async (id, opts) => {
    assert.equal(id, queuedEdit.id);
    assert.deepEqual(opts, { allowCached: true });
    return queuedEdit;
  };
  const updateBeforeQueue = api.tasks.update;
  const queuedWrites = [];
  api.tasks.update = async (id, patch) => {
    queuedWrites.push({ id, patch });
    return { id, ...patch, _pendingSync: true };
  };
  const cachePatches = [];
  const capturePatch = (event) => cachePatches.push(event.detail.tasks[0]);
  document.addEventListener('tiptask:task-cache-patch', capturePatch);
  await board.openTaskEditModal('TPT1');
  assert.equal(modal().querySelector('.modal-title-input').value, queuedEdit.title);
  assert.equal(modal().querySelector('.modal-status-select').disabled, true);
  assert.ok(modal().querySelector('.modal-fields').hasAttribute('inert'));
  assert.equal(modal().querySelector('[data-tab="comments"]').hidden, true);
  const offlineTitle = modal().querySelector('.modal-title-input');
  offlineTitle.value = 'Queued title';
  offlineTitle.dispatchEvent(new Event('input', { bubbles: true }));
  const offlineSave = modal().querySelector('.btn-modal-save');
  offlineSave.click();
  offlineSave.click();
  await tick();
  assert.deepEqual(queuedWrites, [{ id: 'TPT1', patch: { title: 'Queued title' } }]);
  assert.equal(cachePatches.at(-1)?.title, 'Queued title');
  assert.equal(offlineSave.disabled, true);
  assert.equal(await board.requestCloseTaskEditModal(), true);
  assert.equal(modal().hidden, true);
  document.removeEventListener('tiptask:task-cache-patch', capturePatch);
  api.tasks.get = stubbedTasksGet;
  api.tasks.update = updateBeforeQueue;
  console.log('TPT9516_QUEUED_EDIT_PASS');

  // (TPT9512) A read-only Task Edit (edit-locked, opened read-only from a chat's discuss card, or
  // under task-chat discussion) keeps its dependency chips without a remove button, also after the
  // task list lands and the field rebuilds them (task-board.js refreshChips()). A click or Backspace
  // changes nothing and Save stays off. An editable task and the New Task form still remove one.
  const listAllBeforeDeps = api.tasks.listAll;
  const pendingLists = [];
  api.tasks.listAll = () => new Promise(resolve => { pendingLists.push(() => resolve([...tasks.values()])); });
  const landTaskList = async () => {
    while (pendingLists.length) pendingLists.shift()();
    await tick();
  };
  const updateBeforeDeps = api.tasks.update;
  const depWrites = [];
  api.tasks.update = async (id, patch) => { depWrites.push({ id, patch }); return {}; };
  const twoDeps = { dependencies: ['DEP1', 'DEP2'] };
  for (const [key, overrides] of [
    ['DEP1', {}], ['DEP2', {}],
    ['LOCKDEPS', { ...twoDeps, assignee: 2, canEdit: false }],
    ['VIEWDEPS', twoDeps], ['TALKDEPS', twoDeps], ['EDITDEPS', twoDeps],
  ]) tasks.set(key, task(key, overrides));
  const depChips = (host = modal()) => [...host.querySelectorAll('.modal-deps .modal-dep-chip')];
  const depKeys = (host = modal()) => depChips(host).map(chip => chip.dataset.dep);
  const removeStates = (host = modal()) => [...host.querySelectorAll('.modal-deps .chip-remove')]
    .map(btn => `${btn.hidden ? 'hidden' : 'shown'} ${btn.disabled ? 'disabled' : 'enabled'}`);
  const discussingBefore = state.discussingTaskKeys;
  state.discussingTaskKeys = new Set(['TALKDEPS']);
  const readOnlyOpens = [
    ['edit-locked', 'LOCKDEPS', () => board.openTaskEditModal('LOCKDEPS')],
    ['callbacks.readOnly', 'VIEWDEPS', () => board.openTaskEditModal('VIEWDEPS', { readOnly: true })],
    // A task under discussion opens only on its chat (or terminal) pane; its Edit pane is read-only.
    ['discussion-locked', 'TALKDEPS', async () => {
      await board.openTaskWorkspace('TALKDEPS', { pane: 'chat' });
      await board.openTaskWorkspace('TALKDEPS', { pane: 'edit' });
    }],
  ];
  for (const [label, key, open] of readOnlyOpens) {
    await open();
    assert.equal(modal().hidden, false, `${label}: the modal opens`);
    assert.equal(modal().dataset.taskId, key, `${label}: on its task`);
    assert.ok(modal().querySelector('.modal-readonly-banner'), `${label}: the modal is read-only`);
    assert.deepEqual(depKeys(), ['DEP1', 'DEP2'], `${label}: both chips render`);
    assert.equal(depChips()[0].title, '', `${label}: the task list has not landed yet`);
    assert.deepEqual(removeStates(), ['hidden disabled', 'hidden disabled'], `${label}: first paint`);
    await landTaskList();
    assert.equal(depChips()[0].title, 'Title DEP1', `${label}: the landed list rebuilt the chips`);
    assert.deepEqual(removeStates(), ['hidden disabled', 'hidden disabled'], `${label}: after the rebuild`);
    // A plain Event reaches the field's click handler even on a disabled button (happy-dom drops
    // only a MouseEvent click there), so this drives the handler's own read-only check.
    for (const btn of modal().querySelectorAll('.modal-deps .chip-remove')) btn.dispatchEvent(new window.Event('click', { bubbles: true }));
    const depInput = modal().querySelector('.modal-dep-input');
    assert.equal(depInput.disabled, true, `${label}: the dependency input is disabled`);
    depInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    assert.deepEqual(depKeys(), ['DEP1', 'DEP2'], `${label}: a click or Backspace removes nothing`);
    // Nor does a typeahead pick (dispatched events reach the disabled input all the same).
    depInput.value = 'TPT1';
    depInput.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    assert.ok(document.querySelector('.dep-typeahead-option'), `${label}: probe setup — an option to pick`);
    depInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.deepEqual(depKeys(), ['DEP1', 'DEP2'], `${label}: a pick adds nothing`);
    depInput.value = '';
    depInput.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    assert.equal(modal().querySelector('.btn-modal-save').disabled, true, `${label}: Save stays disabled`);
    assert.equal(modal().querySelector('.btn-modal-reset').disabled, true, `${label}: Reset stays disabled`);
    // The draft still holds both dependencies: it closes without the discard confirm.
    const closing = board.requestCloseTaskEditModal();
    await tick();
    assert.equal(document.querySelectorAll('.modal-overlay--over-modal').length, 0, `${label}: the draft is unchanged`);
    assert.equal(await closing, true);
    // Save and Reset stay off whatever the draft holds — e.g. after a save that gave the task away,
    // the open modal keeps its editable render. Here an input event the read-only title never sends.
    await open();
    const lockedTitle = modal().querySelector('.modal-title-input');
    lockedTitle.value = 'Changed anyway';
    lockedTitle.dispatchEvent(new Event('input', { bubbles: true }));
    assert.equal(modal().querySelector('.btn-modal-save').disabled, true, `${label}: Save stays disabled on a changed draft`);
    assert.equal(modal().querySelector('.btn-modal-reset').disabled, true, `${label}: Reset stays disabled on a changed draft`);
    board.closeTaskEditModal(true);
    await landTaskList();
  }
  state.discussingTaskKeys = discussingBefore;
  assert.deepEqual(depWrites, [], 'no read-only case writes anything');

  // An editable task: × removes a dependency, Save turns on and sends the list.
  await board.openTaskEditModal('EDITDEPS');
  await landTaskList();
  assert.equal(depChips()[0].title, 'Title DEP1');
  assert.deepEqual(removeStates(), ['shown enabled', 'shown enabled']);
  depChips()[0].querySelector('.chip-remove').click();
  assert.deepEqual(depKeys(), ['DEP2']);
  assert.equal(modal().querySelector('.btn-modal-save').disabled, false, 'Save turns on');
  modal().querySelector('.btn-modal-save').click();
  await tick();
  assert.deepEqual(depWrites, [{ id: 'EDITDEPS', patch: { dependencies: ['DEP2'] } }]);
  board.closeTaskEditModal(true);

  // The New Task form shares the field with no read-only predicate: its chips stay removable.
  state.manualTaskState = null;
  sessionStorage.removeItem('todo-draft-task');
  board.ensureManualTaskState().dependencies = ['DEP1', 'DEP2'];
  const newTaskHost = document.createElement('div');
  newTaskHost.innerHTML = board.renderNewTaskForm([], []);
  document.body.appendChild(newTaskHost);
  board.attachNewTaskFormHandlers(newTaskHost.querySelector('#new-task-form'), {});
  assert.deepEqual(depKeys(newTaskHost), ['DEP1', 'DEP2']);
  assert.deepEqual(removeStates(newTaskHost), ['shown enabled', 'shown enabled'], 'New Task first paint');
  await landTaskList();
  assert.equal(depChips(newTaskHost)[0].title, 'Title DEP1', 'the landed list rebuilt the New Task chips');
  assert.deepEqual(removeStates(newTaskHost), ['shown enabled', 'shown enabled'], 'New Task after the rebuild');
  depChips(newTaskHost)[1].querySelector('.chip-remove').click();
  assert.deepEqual(state.manualTaskState.dependencies, ['DEP1']);
  assert.deepEqual(depKeys(newTaskHost), ['DEP1']);
  newTaskHost.querySelector('.modal-dep-input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
  assert.deepEqual(state.manualTaskState.dependencies, []);
  assert.deepEqual(depKeys(newTaskHost), []);
  board.attachNewTaskFormHandlers(null); // destroys the field's listeners
  newTaskHost.remove();
  state.manualTaskState = null;
  sessionStorage.removeItem('todo-draft-task');
  api.tasks.listAll = listAllBeforeDeps;
  api.tasks.update = updateBeforeDeps;
  console.log('TPT9512_READONLY_DEPS_PASS');

  // The project list puts title-only matches ahead of the chain in storage order.
  // KLS27 is also outside the viewer's board scope.
  for (let i = 100; i < 140; i++) {
    tasks.set(`KLS${i}`, task(`KLS${i}`, { title: 'Release 27' }));
  }
  for (const row of [
    task('KLS66', { priority: 26, dependencies: ['KLS11'] }),
    task('KLS11'), task('KLS52'), task('KLS27', { assignee: 2, dependencies: ['KLS26'] }),
    task('KLS28', { priority: 26, dependencies: ['KLS27'] }),
    task('KLS26', { dependencies: ['KLS25'] }), task('KLS25', { dependencies: ['KLS66'] }),
    task('KLS7', { status: 'completed' }),
  ]) tasks.set(row.id, row);
  await board.openTaskEditModal('KLS66');
  const search = modal().querySelector('.modal-dep-input');
  const lookup = async query => {
    search.value = query;
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    return [...document.querySelectorAll('.dep-typeahead-option')];
  };
  const press = key => search.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true }));
  const matches = await lookup('2');
  for (const [key, path] of [
    ['KLS27', 'KLS27 → KLS26 → KLS25 → KLS66'],
    ['KLS28', 'KLS28 → KLS27 → KLS26 → KLS25 → KLS66'],
  ]) {
    const row = matches.find(option => option.firstChild.textContent === key);
    assert.equal(row?.getAttribute('aria-disabled'), 'true', key);
    assert.ok(row.textContent.includes(path), key);
    row.querySelector('small').click();
    assert.deepEqual(depKeys(), ['KLS11']);
  }
  const [firstMatch] = await lookup('27');
  assert.equal(firstMatch.firstChild.textContent, 'KLS27');
  assert.equal(search.getAttribute('aria-activedescendant'), firstMatch.id);
  press('Enter');
  assert.deepEqual(depKeys(), ['KLS11']);
  press('ArrowDown'); // the partial key KLS127 is available
  press('Enter');
  assert.deepEqual(depKeys(), ['KLS11', 'KLS127']);
  (await lookup('52'))[0].click();
  assert.deepEqual(depKeys(), ['KLS11', 'KLS127', 'KLS52']);
  assert.ok((await lookup('KLS11')).every(row => row.firstChild.textContent !== 'KLS11'));
  assert.match((await lookup('KLS7'))[0].textContent, /closed/);
  assert.match((await lookup('KLS66'))[0].textContent, /itself/);
  const page = await lookup('Release 27');
  assert.equal(page.length, 32);
  page[0].parentElement.dispatchEvent(new Event('scroll'));
  assert.equal(document.querySelectorAll('.dep-typeahead-option').length, 39);
  board.closeTaskEditModal(true);
  console.log('DEPENDENCY_CYCLE_PICKER_PASS');

  // (TPT9611) A modified proposal's compare view lists removed and added tags and dependencies as
  // chips in its meta row. Each chip's text, as a screen reader gets it, names its state in the
  // project language; the drawn chip keeps its classes and shows the bare name, as before.
  // A screen reader reads an element's text in document order, skipping what is hidden from
  // assistive technology (aria-hidden, the hidden attribute, display: none, visibility: hidden).
  const spokenText = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    if (node.getAttribute('aria-hidden') === 'true' || node.hidden) return '';
    if (node.style.display === 'none' || node.style.visibility === 'hidden') return '';
    return [...node.childNodes].map(spokenText).join('');
  };
  // What a sighted user reads: the same text without the visually hidden parts.
  const drawnText = (node) => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE || node.classList.contains('visually-hidden')) return '';
    return [...node.childNodes].map(drawnText).join('');
  };
  const squash = (text) => text.replace(/\s+/g, ' ').trim();
  const metaRow = () => [...modal().querySelectorAll('.diff-meta-row .diff-meta-item')].map((item) => ({
    label: item.querySelector('.diff-meta-label')?.textContent,
    chips: [...item.querySelectorAll('.tag-chip')].map((chip) => ({
      className: chip.className,
      spoken: squash(spokenText(chip)),
      drawn: drawnText(chip),
      hidden: [...chip.querySelectorAll('.visually-hidden')].map((el) => el.parentElement === chip
        && el === chip.firstChild && el.getAttribute('aria-hidden') === null && !el.hidden),
    })),
  }));
  const openChipDiff = (id) => board.openTaskEditModal(id, {
    preloadedTask: task(id, { tags: ['bugfix', 'invoice-pdf', 'pdf-export'], dependencies: ['TPT3', 'TPT4'] }),
    compareTask: task(id, { tags: ['bugfix', 'billing', 'csv-export'], dependencies: ['TPT2', 'TPT4'] }),
    onSavePreview: async () => {},
  });
  // Per meta row item: each chip's class, its text as a screen reader gets it, its drawn text.
  const expectChips = (removedWord, addedWord) => [
    [
      ['tag-chip tag-diff-removed', `${removedWord} billing`, 'billing'],
      ['tag-chip tag-diff-removed', `${removedWord} csv-export`, 'csv-export'],
      ['tag-chip tag-diff-added', `${addedWord} invoice-pdf`, 'invoice-pdf'],
      ['tag-chip tag-diff-added', `${addedWord} pdf-export`, 'pdf-export'],
    ],
    [
      ['tag-chip tag-diff-removed', `${removedWord} TPT2`, 'TPT2'],
      ['tag-chip tag-diff-added', `${addedWord} TPT3`, 'TPT3'],
    ],
  ];
  const checkChips = (locale, labels, removedWord, addedWord) => {
    const row = metaRow();
    assert.deepEqual(row.map(({ label }) => label), labels, `${locale}: meta row items`);
    const want = expectChips(removedWord, addedWord);
    for (const [i, item] of row.entries()) {
      assert.deepEqual(item.chips.map(({ className, spoken, drawn }) => [className, spoken, drawn]), want[i],
        `${locale}: ${item.label} chips (class, screen reader text, drawn text)`);
      for (const chip of item.chips) assert.deepEqual(chip.hidden, [true], `${locale}: ${chip.spoken} opens with one visually hidden state`);
    }
  };
  try {
    await openChipDiff('TPT1');
    checkChips('en', ['Tags', 'Dependencies'], 'Removed:', 'Added:');
    // Leaving the proposed title re-renders both columns and the row (_applyModalDiffHighlights());
    // the state text is rendered again with them.
    const rowBefore = modal().querySelector('.diff-meta-row .tag-chip');
    modal().querySelector('.modal-title-input').dispatchEvent(new Event('blur'));
    assert.equal(modal().querySelector('.diff-meta-row .tag-chip') === rowBefore, false, 'the meta row was rendered again');
    checkChips('en after a recompute', ['Tags', 'Dependencies'], 'Removed:', 'Added:');
    board.closeTaskEditModal(true);
    setLocale('uk');
    await openChipDiff('TPT1');
    checkChips('uk', ['Теги', 'Залежності'], 'Вилучено:', 'Додано:');
    board.closeTaskEditModal(true);
    setLocale('zh');
    await openChipDiff('TPT1');
    assert.deepEqual(metaRow().flatMap(({ chips }) => chips.map(({ spoken }) => spoken)),
      ['已移除： billing', '已移除： csv-export', '已添加： invoice-pdf', '已添加： pdf-export', '已移除： TPT2', '已添加： TPT3']);
    board.closeTaskEditModal(true);
    setLocale('es');
    await openChipDiff('TPT1');
    assert.deepEqual(metaRow().flatMap(({ chips }) => chips.map(({ spoken }) => spoken)),
      ['Quitado: billing', 'Quitado: csv-export', 'Añadido: invoice-pdf', 'Añadido: pdf-export', 'Quitado: TPT2', 'Añadido: TPT3']);
    board.closeTaskEditModal(true);
  } finally {
    setLocale('en');
  }
  console.log('TPT9611_DIFF_CHIP_STATE_PASS');

  // (TPT9612) The compare view marks a changed word by element as well as by look: a <del> on the
  // CURRENT side, an <ins> on the PROPOSED side, which browsers expose to assistive technology as a
  // deletion and an insertion. That holds for both titles, for the CURRENT title's refresh while the
  // PROPOSED one is typed, and for the CURRENT description's raw text while the PROPOSED one is
  // edited, as it already did for the rendered descriptions. An unchanged word is plain text, and
  // each run keeps the class that draws it.
  const OLD_TITLE = 'Export invoices as PDF for every customer';
  const OLD_DESC = 'The invoice export breaks when a customer name is longer than 40 characters.';
  // Each child of an element: [tag.class, text], or ['#text', text] for plain text.
  const runsOf = (el) => [...el.childNodes].map((node) => (node.nodeType === Node.TEXT_NODE
    ? ['#text', node.textContent] : [`${node.tagName.toLowerCase()}.${node.className}`, node.textContent]));
  // Every changed run inside an element, however deep.
  const marksOf = (el) => [...el.querySelectorAll('.diff-removed, .diff-added')]
    .map((run) => [`${run.tagName.toLowerCase()}.${run.className}`, run.textContent]);
  const titleOf = (side) => modal().querySelector(`.diff-title-display[data-diff-side="${side}"]`);
  const descOf = (side) => modal().querySelector(`.modal-desc-display[data-diff-side="${side}"]`);
  const OLD_TITLE_RUNS = [['#text', 'Export invoices as PDF for '], ['del.diff-removed', 'every'], ['#text', ' customer']];
  const OLD_DESC_RUNS = [['#text', 'The invoice export '], ['del.diff-removed', 'breaks'],
    ['#text', ' when a customer name is longer than '], ['del.diff-removed', '40'], ['#text', ' characters.']];
  // editDescription() tells a pointer click by `evt instanceof MouseEvent`, a page global.
  const pageMouseEvent = Object.getOwnPropertyDescriptor(globalThis, 'MouseEvent');
  Object.defineProperty(globalThis, 'MouseEvent', { value: window.MouseEvent, configurable: true, writable: true });
  try {
    await board.openTaskEditModal('TPT1', {
      preloadedTask: task('TPT1', {
        title: 'Export invoices as PDF and CSV for each customer',
        description: 'The invoice export fails when a customer name is longer than 60 characters.',
      }),
      compareTask: task('TPT1', { title: OLD_TITLE, description: OLD_DESC }),
      onSavePreview: async () => {},
    });
    assert.deepEqual(runsOf(titleOf('old')), OLD_TITLE_RUNS, 'CURRENT title: the removed word is a <del>, the rest plain text');
    assert.deepEqual(runsOf(titleOf('new')), [['#text', 'Export invoices as PDF '], ['ins.diff-added', 'and CSV '],
      ['#text', 'for '], ['ins.diff-added', 'each'], ['#text', ' customer']], 'PROPOSED title: the added words are <ins>, the rest plain text');
    // The rendered descriptions mark theirs the same way, as before.
    assert.deepEqual(marksOf(descOf('old')), [['del.diff-removed', 'breaks'], ['del.diff-removed', '40']]);
    assert.deepEqual(marksOf(descOf('new')), [['ins.diff-added', 'fails'], ['ins.diff-added', '60']]);

    // Typing the PROPOSED title refreshes the CURRENT one 200 ms after the last key.
    const titleInput = modal().querySelector('.modal-title-input');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      titleInput.value = 'Export invoices for each customer';
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      mock.timers.tick(199);
      assert.deepEqual(runsOf(titleOf('old')), OLD_TITLE_RUNS, 'the CURRENT title waits for the typing to pause');
      mock.timers.tick(1);
      assert.deepEqual(runsOf(titleOf('old')), [['#text', 'Export invoices '], ['del.diff-removed', 'as PDF '],
        ['#text', 'for '], ['del.diff-removed', 'every'], ['#text', ' customer']], 'the refreshed CURRENT title marks its removed words <del>');
    } finally {
      mock.timers.reset();
    }
    // Leaving the title renders both titles again.
    titleInput.dispatchEvent(new Event('blur'));
    assert.deepEqual(runsOf(titleOf('new')), [['#text', 'Export invoices for '], ['ins.diff-added', 'each'], ['#text', ' customer']]);
    assert.deepEqual(runsOf(titleOf('old')).filter(([tag]) => tag !== '#text'), [['del.diff-removed', 'as PDF '], ['del.diff-removed', 'every']]);

    // Editing the PROPOSED description shows the CURRENT one as raw text, removed words <del>.
    descOf('new').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    const textarea = modal().querySelector('.modal-desc-textarea');
    assert.equal(textarea !== null, true, 'the PROPOSED description editor is open');
    assert.equal(descOf('old').classList.contains('diff-raw-mode'), true);
    assert.deepEqual(runsOf(descOf('old')), OLD_DESC_RUNS, 'raw mode: the removed words are <del>, the rest plain text');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      textarea.value = 'The invoice export fails when a client name is longer than 40 characters.';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      mock.timers.tick(200);
      assert.deepEqual(runsOf(descOf('old')), [['#text', 'The invoice export '], ['del.diff-removed', 'breaks'],
        ['#text', ' when a '], ['del.diff-removed', 'customer'], ['#text', ' name is longer than 40 characters.']],
      'raw mode follows the typing, its removed words still <del>');
    } finally {
      mock.timers.reset();
    }
    board.closeTaskEditModal(true);
  } finally {
    if (pageMouseEvent) Object.defineProperty(globalThis, 'MouseEvent', pageMouseEvent);
    else delete globalThis.MouseEvent;
  }
  console.log('TPT9612_DIFF_TITLE_SEMANTICS_PASS');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
  process.exit(exitCode);
}
