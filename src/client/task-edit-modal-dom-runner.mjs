// Runs the real client modules in a DOM process isolated from node:test globals.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent',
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
  const { board, cards, state, api, AGENT_PERMISSION_MODES, setProjectPermissionMode, setLocale } = await import(pathToFileURL(bundlePath).href);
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
          id, host, opts, shown: 0, hidden: 0, disposed: 0, edited: [], launches: [],
          show() { this.shown++; }, hide() { this.hidden++; }, dispose() { this.disposed++; },
          taskEdited(key) { this.edited.push(key); },
          launch(pick) { this.launches.push(pick); },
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

  // Proposal, diff and stacked (hideActions) modals stay edit-only.
  await board.openTaskEditModal('new-2', { preloadedTask: task('new-2'), onSavePreview: async () => {} });
  assert.equal(modal().querySelector('.task-modal-tabs'), null);
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('TPT1', { hideActions: true });
  assert.equal(modal().querySelector('.task-modal-tabs'), null);
  board.closeTaskEditModal(true);
  delete window.TipTask;
  console.log('TPT337_DOM_PASS');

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
    onOpenAgentSelectorModal: (...args) => selections.push(args),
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
  pickPi();
  startBtn().click();
  await tick();
  assert.deepEqual(writes.at(-1), { id: 'TPT1', patch: { agent_assignee: 'pi', pi_model: kimi, effort: 'high' } });
  assert.equal(launches.length, 0, 'Start waits for the selection save');
  releasePiSave();
  await tick();
  assert.equal(modal().hidden, true);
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
  globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0); // toasts fade in on a frame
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
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
  process.exit(exitCode);
}
