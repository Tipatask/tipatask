// Drives the real task-start pickers in a DOM process isolated from node:test globals, with a Pi
// provider entry (the server's providers/registry.js listObjectiveProviders() shape) whose PI_MODELS
// rows include one that sets `tools: false`: the launch modal (openAgentSelectorModal), the agent
// picker the New Task form shares with the Task Edit modal, the card's agent-assign modal and the
// bulk start modal. A tool-less row can never run a task, so none of them may offer it.
// The launch modal's title and Remember label are also checked in English and Ukrainian.
// (TPT9581) None of the three dialogs picks an effort level: a Pi button saves its model with the
// task's own level, else the level remembered for that Pi model, and with neither opens Task
// Edit's Agent menu to pick one.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
// (TPT9581) An error toast (utils.js showToast()) fades in on the next frame.
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, key, { value: window[key].bind(window), configurable: true });
}

class TestIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;

// The launch modal fetches the provider list itself when it opens before one arrived.
const providerFetches = [];
let providersPayload = { objectiveProviders: [] };
const agentModels = {
  claude: { models: [{ id: 'claude-default' }, { id: 'claude-remembered' }], defaults: { model: 'claude-default', effort: 'high' } },
  codex: { models: [{ id: 'gpt-default' }, { id: 'gpt-remembered' }], defaults: { model: 'gpt-default', effort: 'medium' } },
};
globalThis.fetch = async (url) => {
  if (url === '/api/agent-models') return { ok: true, json: async () => ({ agents: agentModels }) };
  const isProviders = String(url).includes('/api/objective/providers');
  if (isProviders) providerFetches.push(String(url));
  return { ok: true, status: 200, json: async () => (isProviders ? providersPayload : {}) };
};

const TOOLLESS = 'recraft-v3';
const CAPABLE = 'openrouter/a/b';
const claude = {
  id: 'claude', label: 'Claude Code', available: true, enabled: true, selectable: true,
  defaultModel: 'opus', models: [{ value: 'opus' }], configuredModels: [], toolLessModels: [],
};
const pi = (configuredModels, toolLessModels) => ({
  id: 'pi', label: 'Other Model', available: true, enabled: true, selectable: configuredModels.length > 0,
  defaultModel: configuredModels[0] || '', models: configuredModels.map((value) => ({ value })),
  configuredModels, toolLessModels,
});
// Row 0 sets tools:false (it stays the objective-chat default), row 1 is tool-capable.
const ROW0_TOOLLESS = [claude, pi([TOOLLESS, CAPABLE], [TOOLLESS])];
const ALL_TOOLLESS = [claude, pi([TOOLLESS], [TOOLLESS])];

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'pi-task-pickers-dom-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as card from './src/client/task-card.js';
        export * as modal from './src/client/console-modal.js';
        export { setLocale, t } from './src/client/i18n.js';
        export { shortModelName } from './src/client/utils.js';
        export { ensureAgentModels } from './src/client/constants.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
        export * as memory from './src/client/agent-pick-memory.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, card, modal, state, api, memory, setLocale, t, shortModelName, ensureAgentModels } = await import(pathToFileURL(bundlePath).href);

  // A ReferenceError inside a fire-and-forget `.then()` would otherwise surface only as an
  // unhandled rejection, so collect them and assert none at the end.
  const unhandled = [];
  process.on('unhandledRejection', (err) => unhandled.push(err));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const escape = () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

  state.availableAgents = ['claude', 'pi'];
  state.taskAgent = 'pi';
  state.currentUserId = 7;
  state.projectMembers = [];
  api.members.list = async () => [];

  // ── Launch modal ──
  const launchButtons = () => [...document.querySelectorAll('.agent-selector-overlay .agent-selector-btn')]
    .map((b) => ({ agent: b.dataset.agent, model: b.dataset.model || null, current: b.classList.contains('agent-selector-btn--current') }));
  const launchCopy = () => {
    const overlay = document.querySelector('.agent-selector-overlay');
    return [overlay.querySelector('.agent-selector-title').textContent, overlay.querySelector('.agent-selector-remember label').textContent.trim()];
  };

  state.objectiveProviders = ROW0_TOOLLESS;
  modal.openAgentSelectorModal('TPT1', 'Title', 'Desc', 'pending');
  assert.deepEqual(launchButtons(), [
    { agent: 'pi', model: CAPABLE, current: true },
    { agent: 'claude', model: null, current: false },
  ], 'row 0 is tool-less: only the tool-capable row is offered, first and marked current');
  assert.deepEqual(launchCopy(), ['Choose agent for this task', 'Remember for this session']);
  escape();
  assert.equal(document.querySelector('.agent-selector-overlay'), null);

  // The title and Remember label follow the project language.
  setLocale('uk');
  modal.openAgentSelectorModal('TPT1', 'Title', 'Desc', 'pending');
  assert.deepEqual(launchCopy(), ['Виберіть агента для цього завдання', 'Запам’ятати для цієї сесії']);
  escape();
  setLocale('en');

  state.objectiveProviders = ALL_TOOLLESS;
  modal.openAgentSelectorModal('TPT1', 'Title', 'Desc', 'pending');
  assert.deepEqual(launchButtons(), [{ agent: 'claude', model: null, current: false }], 'no Pi row can run a task: Pi is not offered');
  escape();
  assert.equal(providerFetches.length, 0, 'a loaded provider list is not fetched again');

  // Opened before any provider list arrived: the modal's own fetch re-renders by the same rule.
  state.objectiveProviders = [];
  providersPayload = { objectiveProviders: ROW0_TOOLLESS };
  modal.openAgentSelectorModal('TPT1', 'Title', 'Desc', 'pending');
  assert.deepEqual(launchButtons(), [{ agent: 'claude', model: null, current: false }], 'Pi stays hidden until providers load');
  for (let i = 0; i < 50 && !launchButtons().some((b) => b.agent === 'pi'); i++) await tick();
  assert.equal(providerFetches.length, 1);
  assert.deepEqual(launchButtons().filter((b) => b.agent === 'pi').map((b) => b.model), [CAPABLE]);
  escape();

  // ── Agent picker: New Task form (the Task Edit modal's Agent menu lists the same Pi rows as
  // Model rows of Pi's flyout: task-edit-agent-menu-dom-runner.mjs) ──
  const pickerOptions = () => [...document.querySelectorAll('#new-task-form .agent-picker[data-name="agentAssignee"] .agent-picker-option')]
    .map((o) => ({ value: o.dataset.value, piModel: o.dataset.piModel || null }));
  const renderForm = (draft) => {
    state.manualTaskState = null;
    sessionStorage.clear();
    if (draft) Object.assign(board.ensureManualTaskState(), draft);
    document.body.innerHTML = board.renderNewTaskForm([], []);
  };

  state.objectiveProviders = ROW0_TOOLLESS;
  renderForm();
  assert.deepEqual(pickerOptions(), [
    { value: '', piModel: null },
    { value: 'human', piModel: null },
    { value: 'claude', piModel: null },
    { value: 'codex', piModel: null },
    { value: 'pi', piModel: CAPABLE },
  ]);

  state.objectiveProviders = ALL_TOOLLESS;
  renderForm();
  assert.deepEqual(pickerOptions().filter((o) => o.value === 'pi'), [], 'no Pi row can run a task: no Pi option at all');

  state.objectiveProviders = [claude];
  renderForm();
  assert.deepEqual(pickerOptions().filter((o) => o.value === 'pi'), [{ value: 'pi', piModel: null }], 'rows not known yet: the generic Pi option stays');

  // Saved pins stay visible, but their titles explain the model a task will actually run.
  // Drive the real shared picker, card renderer, and independent To-Do badge renderer.
  const assertPinDisplays = (providers, pin, hint) => {
    state.objectiveProviders = providers;
    renderForm({ agentAssignee: 'pi', piModel: pin });
    const picker = document.querySelector('#new-task-form .agent-picker[data-name="agentAssignee"]');
    assert.equal(picker.querySelector('.agent-picker-trigger').title, hint);
    assert.equal(picker.querySelector('.agent-picker-label').textContent, pin ? shortModelName(pin) : 'Pi');
    assert.equal(picker.querySelector('input').dataset.piModel, pin || '', 'rendering never changes the saved pin');
    const task = { id: 'TPT1', title: 'Task', status: 'pending', priority: 1, agentAssignee: 'pi', piModel: pin };
    const title = `${pin ? shortModelName(pin) : 'Pi'}${hint ? ` — ${hint}` : ''}`;
    const host = document.createElement('div');
    host.innerHTML = card.renderAgentBadge(task);
    assert.equal(host.querySelector('.agent-badge').title, title, 'card badge');
    host.innerHTML = board.renderTodoContent([task], [1]);
    assert.equal(host.querySelector('.agent-badge').title, title, 'To-Do badge');
    return picker;
  };

  const fallbackHint = `Choose an available Pi task model.`;
  assertPinDisplays(ROW0_TOOLLESS, TOOLLESS, fallbackHint);
  assertPinDisplays([claude, pi([CAPABLE], [])], 'removed/model', fallbackHint);
  assertPinDisplays([pi(['provider/first', CAPABLE], [])], TOOLLESS, 'Choose an available Pi task model.');
  assertPinDisplays(ALL_TOOLLESS, TOOLLESS, 'Choose an available Pi task model.');
  assertPinDisplays(ROW0_TOOLLESS, CAPABLE, '');
  assertPinDisplays(ROW0_TOOLLESS, ` ${CAPABLE.toUpperCase()} `, '');
  assertPinDisplays(ROW0_TOOLLESS, null, '');
  for (const providers of [[], [claude], [{ id: 'pi' }], [pi([], [])]]) {
    assertPinDisplays(providers, TOOLLESS, '');
  }
  // Both the saved id and fallback id are endpoint-defined text, never HTML attributes.
  assertPinDisplays([pi(['provider/"<&model'], [])], 'removed/"<&pin', 'Choose an available Pi task model.');
  // (TPT9493) Besides its title, the trigger announces the listbox it opens.
  assert.deepEqual([...document.querySelector('.agent-picker-trigger').attributes].map((a) => a.name),
    ['type', 'class', 'aria-haspopup', 'aria-expanded', 'title']);

  state.objectiveProviders = ROW0_TOOLLESS;
  renderForm({ agentAssignee: 'claude', piModel: TOOLLESS });
  assert.equal(document.querySelector('.agent-picker-trigger').title, '', 'an old Pi pin on another agent is irrelevant');
  const otherBadge = document.createElement('div');
  otherBadge.innerHTML = card.renderAgentBadge({ id: 'TPT1', agentAssignee: 'claude', piModel: TOOLLESS });
  assert.equal(otherBadge.querySelector('.agent-badge').title, 'Claude Code');

  // Locked pickers retain their explanation as well as the fallback hint.
  document.body.innerHTML = board.renderAgentPicker('agentAssignee', 'pi', true, ['pi'], TOOLLESS);
  const lockedPicker = document.querySelector('.agent-picker');
  assert.equal(lockedPicker.title, `${t('tooltip.cannotReassign')}\n${fallbackHint}`);
  assert.equal(lockedPicker.querySelector('.agent-picker-trigger').title, lockedPicker.title);

  // Changing the choice updates the existing trigger, so it must also retire the old warning.
  for (const choice of ['pi', 'claude']) {
    const picker = assertPinDisplays(ROW0_TOOLLESS, TOOLLESS, fallbackHint);
    const changes = [];
    board.initAgentPicker(picker, { onChange: (...args) => changes.push(args) });
    picker.querySelector('.agent-picker-trigger').click();
    document.querySelector(`.agent-picker-dropdown[data-portaled] .agent-picker-option[data-value="${choice}"]`).click();
    assert.equal(picker.querySelector('.agent-picker-trigger').hasAttribute('title'), false);
    assert.equal(picker.hasAttribute('title'), false);
    assert.deepEqual(changes, [[choice, { piModel: choice === 'pi' ? CAPABLE : null }]]);
  }

  setLocale('uk');
  assertPinDisplays(ROW0_TOOLLESS, TOOLLESS, `Виберіть доступну модель Pi для завдань.`);
  assertPinDisplays(ALL_TOOLLESS, TOOLLESS, 'Виберіть доступну модель Pi для завдань.');
  setLocale('en');
  document.body.innerHTML = '';

  // ── Card agent-assign modal ──
  const assignOptions = () => [...document.querySelectorAll('.agent-assign-overlay .agent-assign-option')]
    .map((b) => ({ value: b.dataset.value, piModel: b.dataset.piModel || null }));

  state.objectiveProviders = ROW0_TOOLLESS;
  board.openAgentAssignModal('TPT1', '', 'pending', null);
  assert.deepEqual(assignOptions().filter((o) => o.value === 'pi'), [{ value: 'pi', piModel: CAPABLE }]);
  escape();

  state.objectiveProviders = ALL_TOOLLESS;
  board.openAgentAssignModal('TPT1', '', 'pending', null);
  assert.deepEqual(assignOptions().map((o) => o.value), ['human', 'claude', 'codex']);
  escape();
  assert.equal(document.querySelector('.agent-assign-overlay'), null);

  // ── Bulk start modal: a plain Pi start runs the first tool-capable row ──
  const bulkOptions = () => [...document.querySelectorAll('.bulk-agent-start-overlay .agent-picker-option')].map((o) => o.dataset.value);

  state.objectiveProviders = ROW0_TOOLLESS;
  board.showBulkAgentStartModal([{ id: 'TPT1' }], () => {});
  assert.deepEqual(bulkOptions(), ['', 'human', 'claude', 'pi']);
  escape();

  state.objectiveProviders = ALL_TOOLLESS;
  board.showBulkAgentStartModal([{ id: 'TPT1' }], () => {});
  assert.deepEqual(bulkOptions(), ['', 'human', 'claude'], 'no Pi row can run a task: Pi is not offered');
  escape();
  assert.equal(document.querySelector('.bulk-agent-start-overlay'), null);

  // ── (TPT9581) The effort level: no dialog picks one ──
  const SECOND = 'deepseek/deepseek-r1';
  const THIRD = 'qwen/qwen3-coder';
  const TWO_LEVELS = [claude, pi([CAPABLE, SECOND, THIRD], [])];
  const patches = [];
  const savePick = async (id, body) => { patches.push([id, body]); return { id }; };
  api.tasks.update = savePick;
  // openTerminal() hands a task's terminal to its workspace (template.html's bridge) ...
  const launches = [];
  window.TipTask = { openTaskWorkspace: (id, opts) => { launches.push([id, opts.pane, opts.terminal?.opts]); } };
  // ... and Task Edit's Agent menu opens through the workspace opener (openTaskAgentPicker()).
  const agentMenus = [];
  board.registerTaskWorkspaceOpener((id, opts) => { agentMenus.push([id, opts.initialPane, opts.focusField]); });
  const errorToasts = () => [...document.querySelectorAll('.tt-toast--error .tt-saving-label')].map((el) => el.textContent);
  const reset = () => {
    patches.length = 0;
    launches.length = 0;
    agentMenus.length = 0;
    for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  };
  const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const effortControls = (overlay) => overlay.querySelectorAll('select, [class*="effort"]').length;
  const noLevel = t('terminal.error.ESTART.pi_pick_effort');
  localStorage.clear();
  state.objectiveProviders = TWO_LEVELS;
  state.availableAgents = ['claude', 'codex', 'pi'];
  state.agentStatuses = [];
  // Step 2: each Pi model keeps its own remembered level.
  memory.rememberAgentPick('pi', { model: CAPABLE, effort: 'high' });
  memory.rememberAgentPick('pi', { model: SECOND, effort: 'low' });
  assert.equal(memory.lastAgentPick('pi', CAPABLE).effort, 'high');
  assert.equal(memory.lastAgentPick('pi', SECOND).effort, 'low');
  assert.equal(memory.lastAgentPick('pi', THIRD).effort, undefined);

  // Step 1, the start dialog: only agent buttons and the Remember box, for every agent.
  const startDialog = () => document.querySelector('.agent-selector-overlay');
  const startButton = (agent, model) => startDialog().querySelector(`.agent-selector-btn[data-agent="${agent}"]${model ? `[data-model="${model}"]` : ''}`);
  for (const remember of [false, true]) {
    const result = modal.openAgentSelectorModal('TPT7', 'Title', 'Desc', 'pending', {}, { piModel: CAPABLE });
    startDialog().querySelector('.agent-selector-remember-cb').checked = remember;
    startButton('pi', SECOND).click();
    assert.deepEqual(await result, { agent: 'pi', model: SECOND, effort: 'low' });
    assert.equal(state.sessionAgent, remember ? 'pi' : null);
    state.sessionAgent = state.sessionAgentModel = null;
  }
  reset();
  card.startTaskWithAgentSelector('TPT7', 'Title', 'Desc', 'pending', {}, {});
  assert.deepEqual(launchButtons().map((b) => b.agent + (b.model ? `:${b.model}` : '')),
    [`pi:${CAPABLE}`, `pi:${SECOND}`, `pi:${THIRD}`, 'claude', 'codex']);
  assert.equal(effortControls(startDialog()), 0, 'no effort control for any agent');
  assert.deepEqual([...startDialog().querySelectorAll('input')].map((el) => el.className), ['agent-selector-remember-cb']);
  assert.doesNotMatch(startDialog().textContent, /effort/i);
  // A Pi button with no task level: the level remembered for its model.
  startButton('pi', SECOND).click();
  await settle();
  assert.deepEqual(patches, [['TPT7', { agent_assignee: 'pi', pi_model: SECOND, effort: 'low' }]]);
  assert.deepEqual(launches, [['TPT7', 'terminal', { agent: 'pi', model: SECOND, effort: 'low' }]]);
  assert.equal(startDialog() === null, true, 'the start dialog closed');
  assert.equal(memory.lastAgentPick('pi').model, SECOND, 'the button is a model pick');
  assert.deepEqual(memory.lastAgentPick('pi').efforts, { [CAPABLE]: 'high', [SECOND]: 'low' }, 'and changes no level');
  reset();
  card.startTaskWithAgentSelector('TPT7', 'Title', 'Desc', 'pending', {}, {});
  startButton('pi', CAPABLE).click();
  await settle();
  assert.deepEqual(patches, [['TPT7', { agent_assignee: 'pi', pi_model: CAPABLE, effort: 'high' }]], 'each Pi model its own level');
  // The task's own level wins, as it does for every agent.
  reset();
  card.startTaskWithAgentSelector('TPT8', 'Title', 'Desc', 'pending', {}, { effort: 'max' });
  startButton('pi', SECOND).click();
  await settle();
  assert.deepEqual(patches, [['TPT8', { agent_assignee: 'pi', pi_model: SECOND, effort: 'max' }]]);
  assert.deepEqual(launches, [['TPT8', 'terminal', { agent: 'pi', model: SECOND, effort: 'max' }]]);
  // Neither: nothing is saved or started; Task Edit's Agent menu opens to pick the level.
  reset();
  card.startTaskWithAgentSelector('TPT9', 'Title', 'Desc', 'pending', {}, { effort: null });
  startButton('pi', THIRD).click();
  await settle();
  assert.deepEqual(patches, []);
  assert.deepEqual(launches, []);
  assert.equal(startDialog() === null, true, 'the start dialog closed');
  assert.deepEqual(errorToasts(), [noLevel]);
  assert.deepEqual(agentMenus, [['TPT9', 'edit', 'modal-agent-trigger']]);
  assert.equal(memory.lastAgentPick('pi').model, THIRD, 'the menu opens on the model the button named');
  // Claude Code and Codex save their available defaults when memory is empty, and each
  // agent's own remembered pair once picked.
  await ensureAgentModels();
  for (const [agent, model, effort, rememberedModel] of [
    ['claude', 'claude-default', 'high', 'claude-remembered'],
    ['codex', 'gpt-default', 'medium', 'gpt-remembered'],
  ]) {
    reset();
    card.startTaskWithAgentSelector('TPT10', 'Title', 'Desc', 'pending', {}, {});
    startButton(agent).click();
    await settle();
    assert.deepEqual(patches, [['TPT10', { agent_assignee: agent, [`${agent}_model`]: model, effort }]]);
    assert.deepEqual(launches, [['TPT10', 'terminal', { agent, model, effort }]]);

    reset();
    memory.rememberAgentPick(agent, { model: rememberedModel, effort: 'max' });
    card.startTaskWithAgentSelector('TPT10', 'Title', 'Desc', 'pending', {}, {});
    startButton(agent).click();
    await settle();
    assert.deepEqual(patches, [['TPT10', { agent_assignee: agent, [`${agent}_model`]: rememberedModel, effort: 'max' }]]);
    assert.deepEqual(launches, [['TPT10', 'terminal', { agent, model: rememberedModel, effort: 'max' }]]);
  }

  reset();
  let finishSave;
  api.tasks.update = (id, body) => new Promise(resolve => {
    finishSave = () => resolve(savePick(id, body));
  });
  card.startTaskWithAgentSelector('TPT10', 'Title', 'Desc', 'pending', {}, {});
  startDialog().querySelector('.agent-selector-remember-cb').checked = true;
  startButton('codex').click();
  assert.deepEqual(launches, [], 'the terminal waits for the save');
  assert.equal(state.sessionAgent, null, 'the session pick waits for the save too');
  finishSave();
  await settle();
  assert.deepEqual(patches, [['TPT10', { agent_assignee: 'codex', codex_model: 'gpt-remembered', effort: 'max' }]]);
  assert.equal(state.sessionAgent, 'codex');
  assert.deepEqual(launches, [['TPT10', 'terminal', { agent: 'codex', model: 'gpt-remembered', effort: 'max' }]]);
  reset();
  state.sessionAgent = null;
  api.tasks.update = async () => { throw new Error('Write refused'); };
  card.startTaskWithAgentSelector('TPT10', 'Title', 'Desc', 'pending', {}, {});
  startDialog().querySelector('.agent-selector-remember-cb').checked = true;
  startButton('codex').click();
  await settle();
  assert.deepEqual(launches, []);
  assert.equal(state.sessionAgent, null);
  assert.ok(startDialog(), 'a failed save leaves the dialog available for retry');
  assert.deepEqual(errorToasts(), [t('modal.errSave', { msg: 'Write refused' })]);
  escape();
  api.tasks.update = savePick;

  // template.html's wiring of the card Start.
  card.registerCardCallbacks({
    onOpenTerminal: (...args) => modal.openTerminal(...args),
    onOpenAgentSelectorModal: modal.openAgentSelectorModal,
  });
  reset();
  state.sessionAgent = 'codex';
  await card.startTaskById('TPT10B', {}, { id: 'TPT10B', status: 'pending', effort: 'low' });
  assert.deepEqual(patches, [['TPT10B', { agent_assignee: 'codex', codex_model: 'gpt-remembered', effort: 'low' }]]);
  assert.deepEqual(launches, [['TPT10B', 'terminal', { agent: 'codex' }]]);
  reset();
  state.sessionAgent = null;
  const cardHost = document.createElement('div');
  cardHost.innerHTML = card.renderCard({
    id: 'TPT10C', title: 'Own model', description: '', status: 'pending', category: 'CODING',
    codexModel: 'gpt-default', dependencies: [], tags: [],
  });
  document.body.appendChild(cardHost);
  card.setupCardInteractions(cardHost);
  cardHost.querySelector('.btn-claude').click();
  startButton('codex').click();
  await settle();
  assert.deepEqual(patches, [['TPT10C', { agent_assignee: 'codex', codex_model: 'gpt-default', effort: 'max' }]]);
  assert.match(cardHost.querySelector('.agent-badge--codex').title, /gpt-default/);
  assert.equal(cardHost.querySelector('.effort-badge').textContent, 'max');
  cardHost.remove();

  reset();
  // The card's Start without a pinned agent passes the task's level to the dialog.
  const startHost = document.createElement('div');
  startHost.innerHTML = `<div class="card" data-id="TPT11" data-status="pending" data-agent-assignee="" data-pi-model="" data-effort="medium"><div class="card-title">Card</div></div>`;
  document.body.appendChild(startHost);
  const start = card.startTaskById('TPT11', {}, { id: 'TPT11', title: 'Card', description: '', status: 'pending', agentAssignee: null, piModel: null, effort: 'medium' });
  startButton('pi', CAPABLE).click();
  await start;
  assert.deepEqual(patches, [['TPT11', { agent_assignee: 'pi', pi_model: CAPABLE, effort: 'medium' }]]);
  startHost.remove();

  // "Remember for this session" with a Pi button: the next start runs that model the same way.
  reset();
  card.startTaskWithAgentSelector('TPT12', 'Title', 'Desc', 'pending', {}, {});
  startDialog().querySelector('.agent-selector-remember-cb').checked = true;
  startButton('pi', SECOND).click();
  await settle();
  assert.equal(state.sessionAgent, 'pi');
  assert.equal(state.sessionAgentModel, SECOND);
  reset();
  await card.startTaskById('TPT13', {}, { id: 'TPT13', title: 'Next', description: '', status: 'pending', agentAssignee: null, piModel: null, effort: null });
  await settle();
  assert.deepEqual(patches, [['TPT13', { agent_assignee: 'pi', pi_model: SECOND, effort: 'low' }]]);
  assert.deepEqual(launches, [['TPT13', 'terminal', { agent: 'pi', model: SECOND }]]);
  assert.deepEqual(errorToasts(), []);
  reset();
  const unchanged = card.startTaskWithAgentSelector('TPT14', 'Own', '', 'pending', {}, { agentAssignee: 'pi', piModel: SECOND, effort: 'low' });
  startButton('pi', SECOND).click();
  await unchanged;
  assert.deepEqual(patches, [], 'a task that already holds the pick needs no write');
  assert.deepEqual(launches, [['TPT14', 'terminal', { agent: 'pi', model: SECOND, effort: 'low' }]]);
  reset();
  const readOnly = card.startTaskWithAgentSelector('TPT15', 'Read only', '', 'pending', {}, { canEdit: false });
  startButton('pi', SECOND).click();
  await readOnly;
  assert.deepEqual(patches, [], 'the start never edits a read-only task');
  assert.deepEqual(launches, [['TPT15', 'terminal', { agent: 'pi', model: SECOND, effort: 'low' }]]);
  state.sessionAgent = null;
  state.sessionAgentModel = null;

  // The card's assign dialog: no level either.
  const assignDialog = () => document.querySelector('.agent-assign-overlay');
  const assignHost = document.createElement('div');
  assignHost.innerHTML = '<div class="card" data-id="TPT15" data-effort=""></div><div class="card" data-id="TPT16" data-effort="max"></div>';
  document.body.appendChild(assignHost);
  reset();
  board.openAgentAssignModal('TPT15', 'claude', 'pending', null);
  assert.equal(effortControls(assignDialog()), 0);
  assignDialog().querySelector(`.agent-assign-option[data-value="pi"][data-pi-model="${SECOND}"]`).click();
  await settle();
  assert.deepEqual(patches, [['TPT15', { agent_assignee: 'pi', pi_model: SECOND, effort: 'low' }]]);
  reset();
  board.openAgentAssignModal('TPT16', 'claude', 'pending', null);
  assignDialog().querySelector(`.agent-assign-option[data-value="pi"][data-pi-model="${CAPABLE}"]`).click();
  await settle();
  assert.deepEqual(patches, [['TPT16', { agent_assignee: 'pi', pi_model: CAPABLE, effort: 'max' }]], 'the card keeps its own level');
  reset();
  board.openAgentAssignModal('TPT15', 'claude', 'pending', null);
  assignDialog().querySelector(`.agent-assign-option[data-value="pi"][data-pi-model="${THIRD}"]`).click();
  await settle();
  assert.deepEqual(patches, []);
  assert.equal(assignDialog() === null, true, 'the assign dialog closed');
  assert.deepEqual(errorToasts(), [noLevel]);
  assert.deepEqual(agentMenus, [['TPT15', 'edit', 'modal-agent-trigger']]);
  assignHost.remove();

  // The bulk start dialog: each task keeps its own level, else runs the one remembered for the model.
  const bulkDialog = () => document.querySelector('.bulk-agent-start-overlay');
  const pickBulk = (agent, model) => {
    bulkDialog().querySelector('.agent-picker-trigger').click();
    const modelAttr = model ? `[data-pi-model="${model}"]` : '';
    document.querySelector(`.agent-picker-dropdown[data-portaled] .agent-picker-option[data-value="${agent}"]${modelAttr}`).click();
  };
  reset();
  const confirmed = [];
  const batch = [{ id: 'B1', effort: null }, { id: 'B2', effort: 'max' }];
  board.showBulkAgentStartModal(batch, (agent, picksFor) => confirmed.push([agent, batch.map(picksFor)]));
  assert.equal(effortControls(bulkDialog()), 0);
  pickBulk('pi', SECOND);
  bulkDialog().querySelector('.bulk-agent-start-confirm').click();
  assert.deepEqual(confirmed, [['pi', [{ pi_model: SECOND, effort: 'low' }, { pi_model: SECOND, effort: 'max' }]]]);
  assert.equal(bulkDialog() === null, true, 'the bulk dialog closed');
  // A task left with no level keeps the dialog open.
  reset();
  confirmed.length = 0;
  board.showBulkAgentStartModal(batch, (agent, picksFor) => confirmed.push([agent, batch.map(picksFor)]));
  pickBulk('pi', THIRD);
  bulkDialog().querySelector('.bulk-agent-start-confirm').click();
  assert.deepEqual(confirmed, []);
  assert.deepEqual(errorToasts(), [noLevel]);
  assert.equal(bulkDialog() !== null, true, 'the bulk dialog stays open');
  escape();
  confirmed.length = 0;
  board.showBulkAgentStartModal(batch, (agent, picksFor) => confirmed.push([agent, batch.map(picksFor)]));
  pickBulk('codex');
  bulkDialog().querySelector('.bulk-agent-start-confirm').click();
  assert.deepEqual(confirmed, [['codex', [
    { codex_model: 'gpt-remembered', effort: 'max' },
    { codex_model: 'gpt-remembered', effort: 'max' },
  ]]]);
  escape();
  delete window.TipTask;

  await tick();
  assert.deepEqual(unhandled, []);
  console.log('PI_TASK_PICKERS_DOM_PASS');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
process.exit(exitCode);
