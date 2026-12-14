// (TPT9457) Drives the real Task Edit modal's Agent field in a DOM process isolated from
// node:test globals. The field is the bulk bar's 2-in-1 agent menu (renderAgentPicker() `menu`):
// one row per agent, each agent's flyout lists "Project default" and its models by name, and
// (TPT9497) each Claude Code and Codex model row opens the effort levels in a second flyout, so
// one pick sets agent, model and effort. The trigger names the agent, model and effort; a pick is
// saved to the task's agent, model (claudeModel/codexModel/piModel) and effort fields and read
// back on reopen; every agent's flyouts check what the task keeps for it; a locked or view-only
// task keeps the picker disabled; the keyboard works inside the modal's focus layer.
// (TPT9498) The flyouts open pre-loaded: beside the task's agent its own model and effort, and
// everywhere else the picks remembered for the project — the model last picked for an agent, the
// effort last picked for an agent. Agent and model rows save their checked effort.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { mock } from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'MouseEvent',
  'KeyboardEvent', 'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame']) globalThis[key] = window[key].bind(window);
class TestIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;

// GET /api/config is the project the modal opens with — held back while `configGate` is pending —
// and GET /api/agent-models the live registry.
const stub = { config: { CLAUDE_MODEL: 'opusplan', AVAILABLE_AGENTS: ['claude', 'codex', 'pi'] }, agentModels: { agents: { claude: { defaults: { effort: 'medium' } }, codex: { defaults: { effort: 'medium' } } } }, configGate: null };
globalThis.fetch = async (url) => {
  if (url === '/api/config' && stub.configGate) await stub.configGate;
  return {
    ok: true,
    json: async () => url === '/api/config'
      ? structuredClone(stub.config)
      : String(url).startsWith('/api/agent-models') ? structuredClone(stub.agentModels)
        : url === '/api/sessions' ? { sessions: [] } : {},
  };
};

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9457-dom-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as cards from './src/client/task-card.js';
        export { rememberAgentPick } from './src/client/agent-pick-memory.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
        export { setProjectPermissionMode } from './src/client/group-label.js';
        export { setLocale, t } from './src/client/i18n.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, cards, state, api, rememberAgentPick, setProjectPermissionMode, setLocale, t } = await import(pathToFileURL(bundlePath).href);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  async function settle() { for (let i = 0; i < 5; i++) await tick(); }

  const piRows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1', 'openrouter/acme/chat-only'];
  state.objectiveProviders = [{ id: 'pi', configuredModels: piRows, toolLessModels: [piRows[2]], imageModels: [] }];
  state.availableAgents = ['claude', 'codex', 'pi'];
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }, { id: 2, user_id: 2, name: 'Bob' }];

  const task = (id, overrides = {}) => ({
    id, title: `Title ${id}`, description: '', status: 'pending', category: 'CODING', priority: 1,
    tags: [], dependencies: [], assignee: 1, agentAssignee: null, claudeModel: null, codexModel: null,
    piModel: null, effort: null, claudeDesignMode: false, ...overrides,
  });
  const tasks = new Map([
    ['CL', task('CL', { agentAssignee: 'claude', claudeModel: 'claude-sonnet-4-6', codexModel: 'gpt-5.6-luna', effort: 'high' })],
    ['PI', task('PI', { agentAssignee: 'pi' })],
    ['RUN', task('RUN', { status: 'in_progress', agentAssignee: 'codex', codexModel: 'gpt-5.6-terra', effort: 'low' })],
    ['VIEW', task('VIEW', { assignee: 2, canEdit: false, agentAssignee: 'claude', effort: 'max' })],
  ]);
  const writes = [];
  const fields = { agent_assignee: 'agentAssignee', claude_model: 'claudeModel', codex_model: 'codexModel', pi_model: 'piModel', effort: 'effort' };
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()].map(row => structuredClone(row));
  api.tasks.update = async (id, patch) => {
    writes.push({ id, patch: structuredClone(patch) });
    for (const [wire, field] of Object.entries(fields)) if (wire in patch) tasks.get(id)[field] = patch[wire];
    return structuredClone(tasks.get(id));
  };
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });
  document.body.innerHTML = '<div id="task-edit-modal" hidden></div>';
  // template.html closes the modal on an Escape that reaches the document.
  let documentEscapes = 0;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') documentEscapes++; });

  const modal = () => document.getElementById('task-edit-modal');
  const picker = () => modal().querySelector('.agent-picker[data-name="agentAssignee"]');
  const trigger = () => picker().querySelector('.agent-picker-trigger');
  const label = () => trigger().querySelector('.agent-picker-label').textContent;
  const modelTag = () => trigger().querySelector('.agent-picker-model-tag');
  const effortTag = () => trigger().querySelector('.agent-picker-effort-tag');
  const effortLevel = () => [...(effortTag()?.classList || [])].find(c => c.startsWith('agent-picker-effort-tag--'))?.slice(25) ?? null;
  // The open menu, portaled to <body>; rows are found in the picker while it is closed.
  const menu = () => document.querySelector('.agent-picker-dropdown[data-portaled]');
  const list = () => menu() || picker().querySelector('.agent-picker-dropdown');
  const rowOf = (agent) => list().querySelector(`.agent-picker-option[data-value="${agent}"]`);
  // (TPT9497) An agent row holds its model flyout (its first .agent-picker-submenu) and, beside
  // Claude Code and Codex, the effort flyout its model rows open (.agent-picker-submenu--effort).
  const flyoutOf = (agent) => rowOf(agent).querySelector('.agent-picker-submenu');
  const effortFlyoutOf = (agent) => rowOf(agent).querySelector('.agent-picker-submenu--effort');
  const modelRows = (agent) => [...(flyoutOf(agent)?.querySelectorAll('.agent-picker-model') || [])];
  const modelOf = (agent, id) => modelRows(agent).find(el => el.dataset.model === id);
  const levelRows = (agent) => [...(effortFlyoutOf(agent)?.querySelectorAll('.agent-picker-effort') || [])];
  const levelOf = (agent, effort) => levelRows(agent).find(el => el.dataset.effort === effort);
  const checkedModel = (agent) => modelRows(agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.model ?? null;
  const checkedLevel = (agent) => levelRows(agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.effort ?? null;
  // The model row whose effort levels are open.
  const openModel = (agent) => modelRows(agent).find(el => el.getAttribute('aria-expanded') === 'true')?.dataset.model ?? null;
  const hover = (el) => el.dispatchEvent(new MouseEvent('mouseenter'));
  const press = (el, key, init = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  // A row's own chevron opens its flyout at once and picks nothing (hover waits on a model row).
  const clickChevron = (el) => [...el.children].find(child => child.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const openMenu = () => { if (!menu()) trigger().click(); };
  const pickModel = (agent, id) => { openMenu(); hover(rowOf(agent)); modelOf(agent, id).click(); };
  // An effort level is picked under a model row: `model`, else the agent's checked model (the one
  // the task keeps for it), so the pick changes the effort alone.
  const pickEffort = (agent, effort, model) => {
    openMenu();
    clickChevron(rowOf(agent));
    clickChevron(modelOf(agent, model ?? checkedModel(agent)));
    levelOf(agent, effort).click();
  };
  const save = async () => { modal().querySelector('.btn-modal-save').click(); await settle(); };
  // (TPT9498) Every model or effort pick below is remembered for the next menu
  // (agent-pick-memory.js, one localStorage entry per project; this window has no project path).
  // forgetPicks() puts the menu back to a first run's, where only the task's values are checked.
  const PICKS_KEY = 'tipatask-agent-picks';
  const forgetPicks = () => localStorage.removeItem(PICKS_KEY);
  const rememberedPicks = () => JSON.parse(localStorage.getItem(PICKS_KEY));
  const open = async (id) => { await board.openTaskEditModal(id); await settle(); };
  const saveDisabled = () => modal().querySelector('.btn-modal-save').disabled;

  // ── The Agent field is the 2-in-1 menu; the modal has no Model or Effort row of its own ──
  await open('CL');
  assert.equal(picker().classList.contains('agent-picker--menu'), true);
  assert.equal(modal().querySelector('.modal-agent-model-select'), null, 'the menu holds the model');
  assert.equal(modal().querySelector('.modal-effort-select'), null, 'the menu holds the effort');
  assert.equal(modal().querySelector('.modal-claude-design-row').hidden, false, 'Design mode stays beside Claude');
  assert.equal(label(), 'Claude Code');
  assert.equal(modelTag().textContent, 'Sonnet 4.6', 'the trigger names the model');
  assert.equal(modelTag().title, 'claude-sonnet-4-6');
  assert.equal(effortTag().textContent, 'High', 'and the effort');
  assert.equal(effortLevel(), 'high');
  const order = [...trigger().children].map(el => ['agent-picker-label', 'agent-picker-model-tag', 'agent-picker-effort-tag'].find(c => el.classList.contains(c))).filter(Boolean);
  assert.deepEqual(order, ['agent-picker-label', 'agent-picker-model-tag', 'agent-picker-effort-tag'], 'agent, model, effort');
  assert.equal(trigger().getAttribute('aria-labelledby'), 'modal-agent-label modal-agent-trigger');
  assert.equal(modal().querySelector('#modal-agent-label').textContent, 'Agent');
  assert.equal(trigger().getAttribute('aria-describedby'), 'modal-agent-hint');
  assert.equal(modal().querySelector('#modal-agent-hint').textContent, t('modal.agentHint'));
  assert.match(trigger().title, /→/, 'the hint is the trigger title too');

  openMenu();
  assert.equal(menu().getAttribute('role'), 'menu');
  assert.equal(menu().getAttribute('aria-labelledby'), 'modal-agent-label');
  assert.deepEqual([...menu().children].map(el => el.dataset.value), ['', 'human', 'claude', 'codex', 'pi'], 'one row per agent, no Pi row per model');
  for (const [agent, hasFlyout] of [['', false], ['human', false], ['claude', true], ['codex', true], ['pi', true]]) {
    assert.equal(!!flyoutOf(agent), hasFlyout, `${agent || 'unassigned'}: a flyout beside every agent with models`);
  }
  assert.equal(rowOf('claude').getAttribute('aria-current'), 'true');
  // Claude: Project default first (CLAUDE_MODEL unset: opusplan), then every registry model by name.
  assert.equal(modelRows('claude')[0].dataset.model, '');
  assert.equal(modelRows('claude')[0].textContent, 'Project default (opusplan)');
  assert.ok(modelRows('claude')[0].classList.contains('agent-picker-model--default'));
  assert.deepEqual(modelRows('claude').slice(1).map(el => el.textContent), ['opusplan (default)', 'Opus 4.8', 'Sonnet 4.6', 'Haiku 4.5', 'Fable 5', 'Opus 5', 'Sonnet 5']);
  assert.equal(checkedModel('claude'), 'claude-sonnet-4-6', 'the task\'s model is checked');
  assert.equal(checkedLevel('claude'), 'high', 'and its effort');
  // (TPT9497) Two levels: the models are the agent's flyout, the effort levels a second flyout
  // every Claude Code and Codex model row opens.
  assert.equal(flyoutOf('claude').querySelector('.agent-picker-effort'), null, 'no effort level among the models');
  assert.deepEqual(levelRows('claude').map(el => el.textContent), ['Low', 'Medium', 'High', 'Max']);
  assert.equal(effortFlyoutOf('claude').getAttribute('role'), 'menu');
  assert.equal(effortFlyoutOf('claude').getAttribute('aria-label'), 'Effort');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'closed until a model row opens it');
  for (const agent of ['claude', 'codex']) {
    for (const el of modelRows(agent)) {
      assert.equal(el.getAttribute('aria-haspopup'), 'menu', `${agent}: every model row opens the levels, Project default too`);
      assert.equal(el.getAttribute('aria-controls'), `agent-picker-agentAssignee-${agent}-effort`);
      assert.equal(el.getAttribute('aria-controls'), effortFlyoutOf(agent).id);
    }
  }
  // Codex keeps its saved model and checks Medium while it has no remembered effort.
  assert.equal(checkedModel('codex'), 'gpt-5.6-luna', 'Codex: the model the task keeps for it');
  assert.equal(checkedLevel('codex'), 'medium', 'Codex starts at Medium');
  assert.equal(checkedModel('pi'), null);
  // Codex with no CODEX_MODEL: the Codex default; Pi: only task-capable rows, each with its effort levels.
  assert.equal(modelRows('codex')[0].textContent, 'Project default');
  assert.deepEqual(modelRows('pi').map(el => [el.dataset.model, el.textContent]), [
    [piRows[0], 'qwen3-coder'], [piRows[1], 'deepseek-r1'],
  ]);
  assert.deepEqual(levelRows('pi').map(el => el.textContent), ['Low', 'Medium', 'High', 'Max']);

  // A first model pick checks Medium and saves it alongside the selected model.
  pickModel('claude', 'claude-opus-5');
  assert.equal(menu(), null, 'a pick closes the menu');
  assert.equal(modelTag().textContent, 'Opus 5');
  assert.equal(effortTag().textContent, 'Medium', 'a different model uses Medium when memory is empty');
  assert.equal(saveDisabled(), false);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { claude_model: 'claude-opus-5', effort: 'medium' } });
  // An effort level under the task's own model changes the effort alone.
  pickEffort('claude', 'max');
  assert.equal(effortTag().textContent, 'Max');
  assert.equal(modelTag().textContent, 'Opus 5', 'an effort pick keeps the model');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { effort: 'max' } });
  pickEffort('claude', 'low');
  assert.equal(effortTag().textContent, 'Low');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { effort: 'low' } });
  // Project default clears the model: the trigger names the default model, titled as the default.
  pickModel('claude', '');
  assert.equal(modelTag().textContent, 'opusplan');
  assert.equal(modelTag().title, 'Project default (opusplan)');
  openMenu();
  assert.equal(checkedModel('claude'), '', 'Project default is checked');
  trigger().click();
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { claude_model: null } });
  // Re-picking what the task already has leaves the draft clean.
  pickModel('claude', '');
  pickEffort('claude', 'low');
  assert.equal(saveDisabled(), true, 'a pick that changes nothing is not an edit');

  // A bare row applies the target agent's checked model and effort.
  forgetPicks();
  openMenu();
  rowOf('codex').click();
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().textContent, 'gpt-5.6-luna', 'Codex keeps its own saved model');
  assert.equal(effortTag().textContent, 'Medium', 'Codex uses its checked effort');
  assert.equal(modal().querySelector('.modal-claude-design-row').hidden, true, 'Design mode leaves with Claude');
  assert.equal(modal().querySelector('.modal-codex-browser-row').hidden, false, 'Browser tools come with Codex');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { agent_assignee: 'codex', effort: 'medium' } });
  // Reopening shows the saved pick.
  board.closeTaskEditModal(true);
  await open('CL');
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().title, 'gpt-5.6-luna');
  assert.equal(effortTag().textContent, 'Medium');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-luna');
  assert.equal(checkedLevel('codex'), 'medium');
  assert.equal(checkedModel('claude'), '', 'Claude Code keeps its own model: Project default');
  assert.equal(checkedLevel('claude'), 'medium', 'Claude Code uses its system effort');
  trigger().click();
  board.closeTaskEditModal(true);

  // ── Pi: a Model row of its flyout pins the row; Project default is the first task-capable row ──
  await open('PI');
  assert.equal(label(), 'Pi');
  assert.equal(modelTag(), null);
  assert.equal(effortTag(), null);
  const beforePi = writes.length;
  pickModel('pi', piRows[1]);
  await save();
  assert.equal(writes.length, beforePi, 'a model alone cannot be saved');
  assert.ok(document.body.textContent.includes(t('terminal.error.ESTART.pi_pick_effort')));
  pickEffort('pi', 'max', piRows[1]);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'PI', patch: { pi_model: piRows[1], effort: 'max' } });
  // (TPT9581) Pi's level is remembered for its model.
  assert.deepEqual(rememberedPicks().pi, { model: piRows[1], efforts: { [piRows[1]]: 'max' } });
  board.closeTaskEditModal(true);
  await open('PI');
  assert.equal(modelTag().title, piRows[1], 'reopening shows the pinned row');
  openMenu();
  assert.equal(checkedModel('pi'), piRows[1]);
  // Switching back uses the remembered Pi model and effort.
  rowOf('claude').click();
  openMenu();
  rowOf('pi').click();
  assert.equal(modelTag().title, piRows[1]);
  assert.equal(effortTag().textContent, 'Max');
  board.closeTaskEditModal(true);
  // (TPT9581) Another Pi model keeps a level of its own: picked under it, the pair saves, and
  // each Pi model row checks its own level after.
  await open('PI');
  pickEffort('pi', 'low', piRows[0]);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'PI', patch: { pi_model: piRows[0], effort: 'low' } });
  assert.deepEqual(rememberedPicks().pi, { model: piRows[0], efforts: { [piRows[1]]: 'max', [piRows[0]]: 'low' } });
  const levelUnder = (model) => {
    if (menu()) trigger().click();
    openMenu();
    clickChevron(rowOf('pi'));
    clickChevron(modelOf('pi', model));
    assert.equal(openModel('pi'), model);
    return checkedLevel('pi');
  };
  assert.equal(levelUnder(piRows[0]), 'low', 'the saved model checks its own level');
  assert.equal(levelUnder(piRows[1]), 'max', 'the other Pi model checks the level remembered for it');
  // A Pi model row picked alone brings the level remembered for that model.
  modelOf('pi', piRows[1]).click();
  assert.equal(modelTag().title, piRows[1]);
  assert.equal(effortTag().textContent, 'Max');
  board.closeTaskEditModal(true);
  // A pin on a tool-less row stays named, with the trigger explaining the row a start runs.
  tasks.get('PI').piModel = piRows[2];
  await open('PI');
  assert.equal(modelTag().textContent, 'chat-only');
  assert.ok(trigger().title.includes(t('agent.piModelUnavailable')));
  openMenu();
  assert.equal(checkedModel('pi'), null, 'no offered row is checked');
  trigger().click();
  board.closeTaskEditModal(true);

  // ── Locked: in progress or view only keeps the picker disabled, still naming the agent's setup ──
  await open('RUN');
  assert.equal(picker().classList.contains('agent-picker--disabled'), true);
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().textContent, 'gpt-5.6-terra');
  assert.equal(effortTag().textContent, 'Low');
  assert.equal(trigger().getAttribute('tabindex'), '-1');
  assert.equal(trigger().hasAttribute('aria-describedby'), false, 'no menu to describe');
  trigger().click();
  assert.equal(menu(), null, 'a locked picker opens no menu');
  // Back to a pending status, the menu works again.
  const status = modal().querySelector('.modal-status-select');
  status.value = 'pending';
  status.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(picker().classList.contains('agent-picker--disabled'), false);
  pickModel('codex', 'gpt-5.6-sol');
  assert.equal(modelTag().textContent, 'gpt-5.6-sol', 'the name its flyout row shows');
  board.closeTaskEditModal(true);
  await open('VIEW');
  assert.equal(picker().classList.contains('agent-picker--disabled'), true, 'a task you cannot edit keeps the picker disabled');
  assert.equal(modelTag().textContent, 'opusplan');
  assert.equal(effortTag().textContent, 'Max');
  trigger().click();
  assert.equal(menu(), null);
  board.closeTaskEditModal(true);

  // A task row without model or effort fields can pick Medium without pinning a model.
  forgetPicks();
  tasks.set('BARE', { id: 'BARE', title: 'Bare', description: '', status: 'pending', category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1, agentAssignee: 'claude' });
  await open('BARE');
  assert.equal(modelTag().textContent, 'opusplan');
  assert.equal(effortTag().textContent, 'Medium');
  openMenu();
  rowOf('claude').click();
  assert.equal(effortTag().textContent, 'Medium');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'BARE', patch: { effort: 'medium' } });
  board.closeTaskEditModal(true);

  // ── Keyboard inside the modal's focus layer ──
  tasks.set('KEY', task('KEY', { agentAssignee: 'claude', claudeModel: 'claude-opus-4-8', effort: 'low' }));
  await open('KEY');
  trigger().focus();
  press(trigger(), 'ArrowDown');
  assert.ok(menu(), 'ArrowDown opens the menu');
  assert.equal(document.activeElement === rowOf('claude'), true, 'on the task\'s agent');
  press(rowOf('claude'), 'ArrowRight');
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-4-8'), true, 'ArrowRight lands on the checked model');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement?.dataset.model, 'claude-sonnet-4-6');
  press(document.activeElement, 'Enter');
  assert.equal(menu(), null);
  assert.equal(document.activeElement === trigger(), true, 'focus goes to the re-rendered trigger');
  assert.equal(modelTag().textContent, 'Sonnet 4.6');
  // (TPT9497) ArrowRight on a model opens its effort levels on the checked one; ArrowLeft and
  // Escape step back one level at a time: levels, models, menu. The modal never sees an Escape.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('claude', 'claude-sonnet-4-6'), true, 'the model just picked is the checked one');
  press(document.activeElement, 'ArrowRight');
  assert.equal(effortFlyoutOf('claude').hidden, false, 'ArrowRight on a model opens its levels');
  assert.equal(openModel('claude'), 'claude-sonnet-4-6');
  assert.equal(document.activeElement === levelOf('claude', 'medium'), true, 'on the task\'s effort');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === levelOf('claude', 'high'), true);
  press(document.activeElement, 'ArrowLeft');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'ArrowLeft closes the levels');
  assert.equal(flyoutOf('claude').hidden, false, 'not the models');
  assert.equal(document.activeElement === modelOf('claude', 'claude-sonnet-4-6'), true, 'and returns to the model row');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('claude', 'medium'), true);
  press(document.activeElement, 'Escape');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'Escape among the levels closes them only');
  assert.equal(document.activeElement === modelOf('claude', 'claude-sonnet-4-6'), true);
  assert.ok(menu());
  press(document.activeElement, 'Escape');
  assert.equal(flyoutOf('claude').hidden, true, 'Escape among the models closes them only');
  assert.equal(document.activeElement === rowOf('claude'), true, 'Escape in the flyout returns to the row');
  press(document.activeElement, 'Escape');
  assert.equal(menu(), null, 'Escape on a row closes the menu');
  assert.equal(document.activeElement === trigger(), true);
  assert.equal(documentEscapes, 0, 'the modal\'s Escape never sees it');
  assert.equal(modal().hidden, false);
  // One pass on the keyboard: Down, Right, Home, Right, End, Enter picks Project default at Max.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'Home');
  assert.equal(document.activeElement === modelOf('claude', ''), true);
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'End');
  assert.equal(document.activeElement === levelOf('claude', 'max'), true);
  press(document.activeElement, 'Enter');
  assert.equal(menu(), null, 'the pick closes the menu');
  assert.equal(document.activeElement === trigger(), true, 'focus is on the re-rendered trigger');
  assert.equal(modelTag().title, 'Project default (opusplan)');
  assert.equal(effortTag().textContent, 'Max');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'KEY', patch: { claude_model: null, effort: 'max' } }, 'the model and the effort in one PATCH');
  // Tab from a level closes the menu like Tab from a row.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('claude', 'max'), true);
  assert.equal(press(document.activeElement, 'Tab'), true, 'the focus layer lets Tab move on from the trigger');
  assert.equal(menu(), null, 'Tab among the levels closes the menu');
  assert.equal(document.activeElement === trigger(), true);
  // Tab closes the menu ahead of the modal's Tab trap, so the key moves on from the trigger.
  press(trigger(), 'ArrowDown');
  const notPrevented = press(document.activeElement, 'Tab');
  assert.equal(menu(), null, 'Tab closes the menu');
  assert.equal(document.activeElement === trigger(), true, 'focus is back on the trigger');
  assert.equal(notPrevented, true, 'the focus layer lets Tab move on from the trigger');
  board.closeTaskEditModal(true);

  // ── The project defaults the modal opens with re-render the menu, never under an open one ──
  tasks.get('KEY').claudeModel = null;
  let releaseConfig;
  stub.configGate = new Promise((resolve) => { releaseConfig = resolve; });
  stub.config = { ...stub.config, CLAUDE_MODEL: 'claude-opus-5', CODEX_MODEL: 'gpt-5.6-terra' };
  await board.openTaskEditModal('KEY');
  assert.equal(modelTag().textContent, 'opusplan', 'first paint: the config the board already had');
  const firstPicker = picker();
  releaseConfig();
  await settle();
  assert.equal(picker() === firstPicker, false, 'the answer re-renders the field');
  assert.equal(modelTag().textContent, 'Opus 5', 'Project default names CLAUDE_MODEL');
  openMenu();
  assert.equal(modelRows('claude')[0].textContent, 'Project default (Opus 5)');
  assert.equal(modelRows('codex')[0].textContent, 'Project default (gpt-5.6-terra)');
  trigger().click();
  board.closeTaskEditModal(true);
  stub.configGate = new Promise((resolve) => { releaseConfig = resolve; });
  stub.config = { ...stub.config, CLAUDE_MODEL: 'claude-haiku-4-5-20251001' };
  await board.openTaskEditModal('KEY');
  openMenu();
  const openPicker = picker();
  releaseConfig();
  await settle();
  assert.equal(picker() === openPicker, true, 'an open menu is left alone');
  assert.ok(menu(), 'and stays open');
  assert.equal(modelRows('claude')[0].textContent, 'Project default (Opus 5)');
  pickEffort('claude', 'high');
  assert.equal(modelTag().textContent, 'Haiku 4.5', 'the next render catches up');
  stub.configGate = null;
  board.closeTaskEditModal(true);
  assert.equal(document.querySelector('.agent-picker-dropdown[data-portaled]'), null, 'closing the modal leaves no menu behind');
  console.log('TPT9457_TASK_EDIT_AGENT_MENU_PASS');

  // ── (TPT9497) One pass through agent › model › effort sets all three ──
  // The live registry adds Opus 5.5 to models the static list knows.
  stub.agentModels = { agents: { claude: { agent: 'claude', source: 'probe', defaults: { effort: 'medium' }, models: [
    { id: 'opusplan' }, { id: 'claude-opus-5-5', label: 'Opus 5.5', isLatest: true }, { id: 'claude-opus-5' },
    { id: 'claude-sonnet-4-6' }, { id: 'claude-haiku-4-5-20251001' },
  ] } } };
  tasks.set('ONE', task('ONE', { codexModel: 'gpt-5.6-terra' }));
  forgetPicks();
  await open('ONE');
  assert.equal(label(), t('agent.unassigned'));
  assert.equal(modelTag(), null);
  assert.equal(effortTag(), null);
  trigger().click();
  // No agent yet, and every agent's flyouts are pre-loaded all the same.
  assert.equal(checkedModel('claude'), '', 'Claude Code would run the project default');
  assert.equal(checkedLevel('claude'), 'medium', 'starts at Medium');
  assert.equal(checkedModel('codex'), 'gpt-5.6-terra', 'Codex the model the task keeps for it');
  assert.equal(modelOf('claude', 'claude-opus-5-5').textContent, 'Opus 5.5');
  // The pointer: the agent row opens its models at once, a model row its levels once the pointer
  // has rested on it (FLYOUT_SWITCH_MS, on mock timers: no wall-clock wait decides an assertion).
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    hover(rowOf('claude'));
    assert.equal(flyoutOf('claude').hidden, false, 'the agent row opens its models');
    assert.equal(effortFlyoutOf('claude').hidden, true, 'and no levels yet');
    hover(modelOf('claude', 'claude-opus-5-5'));
    mock.timers.tick(159);
    assert.equal(effortFlyoutOf('claude').hidden, true);
    mock.timers.tick(1);
    assert.equal(effortFlyoutOf('claude').hidden, false, 'the model row opens its effort levels');
    assert.equal(openModel('claude'), 'claude-opus-5-5');
  } finally {
    mock.timers.reset();
  }
  levelOf('claude', 'max').click();
  assert.equal(menu(), null, 'one click on the level closes the menu');
  assert.equal(label(), 'Claude Code');
  assert.equal(modelTag().textContent, 'Opus 5.5');
  assert.equal(modelTag().title, 'claude-opus-5-5');
  assert.equal(effortTag().textContent, 'Max');
  const writesBefore = writes.length;
  await save();
  assert.equal(writes.length, writesBefore + 1);
  assert.deepEqual(writes.at(-1), { id: 'ONE', patch: { agent_assignee: 'claude', claude_model: 'claude-opus-5-5', effort: 'max' } },
    'agent, model and effort in one PATCH');
  // Reopened, the path is checked: Opus 5.5 among the models, Max among the levels — under every
  // model, because the effort is the task's, whichever model runs it.
  board.closeTaskEditModal(true);
  await open('ONE');
  openMenu();
  assert.equal(rowOf('claude').getAttribute('aria-current'), 'true');
  assert.equal(checkedModel('claude'), 'claude-opus-5-5');
  assert.ok(modelOf('claude', 'claude-opus-5-5').querySelector('.agent-picker-check'));
  assert.equal(checkedLevel('claude'), 'max');
  assert.ok(levelOf('claude', 'max').querySelector('.agent-picker-check'));
  clickChevron(rowOf('claude'));
  clickChevron(modelOf('claude', 'claude-sonnet-4-6'));
  assert.equal(openModel('claude'), 'claude-sonnet-4-6');
  assert.equal(checkedLevel('claude'), 'max', 'another model shows the same effort: picking its row keeps it');
  // A model row picks the model alone.
  modelOf('claude', 'claude-sonnet-4-6').click();
  assert.equal(modelTag().textContent, 'Sonnet 4.6');
  assert.equal(effortTag().textContent, 'Max', 'a model row keeps the effort');
  // A level under another model picks that model with it.
  pickEffort('claude', 'low', 'claude-opus-5');
  assert.equal(modelTag().textContent, 'Opus 5');
  assert.equal(effortTag().textContent, 'Low');
  // A level under another agent's model switches all three: the agent, its model, the level.
  pickEffort('codex', 'high', 'gpt-5.6-luna');
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().textContent, 'gpt-5.6-luna');
  assert.equal(effortTag().textContent, 'High');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'ONE', patch: { agent_assignee: 'codex', claude_model: 'claude-opus-5', codex_model: 'gpt-5.6-luna', effort: 'high' } });
  board.closeTaskEditModal(true);
  console.log('TPT9497_TASK_EDIT_TWO_LEVEL_PASS');

  // ── (TPT9498) The flyouts open pre-loaded: the task's own model and effort beside its agent,
  // and everywhere else the picks remembered for the project ──
  forgetPicks();
  tasks.set('OWN', task('OWN', { agentAssignee: 'claude', claudeModel: 'claude-opus-5-5', effort: 'max' }));
  tasks.set('NEW', task('NEW'));
  tasks.set('ROW', task('ROW'));
  tasks.set('COD', task('COD', { agentAssignee: 'codex', codexModel: 'gpt-5.6-terra', claudeModel: 'claude-opus-5', effort: 'low' }));
  // A task saved as Opus 5.5 + Max shows those checks.
  await open('OWN');
  assert.equal(modelTag().textContent, 'Opus 5.5');
  assert.equal(effortTag().textContent, 'Max');
  openMenu();
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'the task\'s own model');
  assert.equal(checkedLevel('claude'), 'max', 'and its own effort');
  clickChevron(rowOf('claude'));
  clickChevron(modelOf('claude', 'claude-opus-5-5'));
  assert.equal(checkedLevel('claude'), 'max', 'under its own model, its own effort');
  assert.ok(levelOf('claude', 'max').querySelector('.agent-picker-check'));
  // With empty memory, a different model starts at Medium.
  assert.equal(rememberedPicks(), null);
  clickChevron(modelOf('claude', 'claude-sonnet-4-6'));
  assert.equal(checkedLevel('claude'), 'medium');
  assert.equal(checkedModel('codex'), '');
  // Codex › gpt-5.6-luna › High in one pass. The pick is remembered as it is made, before Save.
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-5.6-luna'));
  levelOf('codex', 'high').click();
  assert.deepEqual(rememberedPicks(), { codex: { model: 'gpt-5.6-luna', effort: 'high' } });
  // Reopening the picker shows both checks.
  openMenu();
  assert.equal(rowOf('codex').getAttribute('aria-current'), 'true');
  assert.equal(checkedModel('codex'), 'gpt-5.6-luna');
  assert.ok(modelOf('codex', 'gpt-5.6-luna').querySelector('.agent-picker-check'));
  assert.equal(checkedLevel('codex'), 'high');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-5.6-luna'));
  assert.ok(levelOf('codex', 'high').querySelector('.agent-picker-check'));
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'nothing picked for Claude Code yet: the model the task keeps for it');
  trigger().click();
  await save();
  assert.deepEqual(writes.at(-1), { id: 'OWN', patch: { agent_assignee: 'codex', codex_model: 'gpt-5.6-luna', effort: 'high' } });
  board.closeTaskEditModal(true);

  // Another task, with no agent and nothing saved: Codex's flyouts are pre-loaded with that pick.
  await open('NEW');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-luna', 'the model last picked for Codex');
  assert.equal(checkedLevel('codex'), 'high', 'the effort last picked for Codex');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-5.6-terra'));
  assert.equal(checkedLevel('codex'), 'high', 'Terra shares the level picked under Luna');
  clickChevron(modelOf('codex', 'gpt-5.6-luna'));
  assert.equal(checkedLevel('codex'), 'high', 'Luna still checks High');
  assert.equal(levelRows('codex').filter(el => el.querySelector('.agent-picker-check')).length, 1, 'one check mark, on that level');
  assert.equal(saveDisabled(), true, 'looking changes nothing');
  // Terra picks up the remembered High and saves it with its model.
  modelOf('codex', 'gpt-5.6-terra').click();
  assert.equal(menu(), null);
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().textContent, 'gpt-5.6-terra');
  assert.equal(effortTag().textContent, 'High', 'the model row brought its remembered effort');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'NEW', patch: { agent_assignee: 'codex', codex_model: 'gpt-5.6-terra', effort: 'high' } });
  board.closeTaskEditModal(true);

  // An agent row carries the checked model and effort from memory.
  await open('ROW');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-terra');
  rowOf('codex').click();
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().title, 'gpt-5.6-terra');
  assert.equal(effortTag().textContent, 'High');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'ROW', patch: { agent_assignee: 'codex', codex_model: 'gpt-5.6-terra', effort: 'high' } });
  // Now Codex is the task's agent, so its flyouts show the task's own values.
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-terra');
  assert.equal(checkedLevel('codex'), 'high');
  trigger().click();
  board.closeTaskEditModal(true);

  // The task's own values win beside its agent: COD runs Codex on Terra at Low.
  await open('COD');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-terra', 'its own model, not the one picked last');
  assert.equal(checkedLevel('codex'), 'low');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-5.6-terra'));
  assert.equal(checkedLevel('codex'), 'low', 'its own effort under its own model');
  clickChevron(modelOf('codex', 'gpt-5.6-luna'));
  assert.equal(checkedLevel('codex'), 'high', 'the remembered effort under another model');
  clickChevron(modelOf('codex', 'gpt-5.6-sol'));
  assert.equal(checkedLevel('codex'), 'high', 'Sol shares the remembered effort');
  // Its own agent row and its own model row change nothing.
  rowOf('codex').click();
  pickModel('codex', 'gpt-5.6-terra');
  assert.equal(saveDisabled(), true, 'the values it already has are not an edit');
  // An explicit level replaces the stored effort for Codex and applies under every model.
  pickEffort('codex', 'max', 'gpt-5.6-terra');
  assert.deepEqual(rememberedPicks().codex, { model: 'gpt-5.6-terra', effort: 'max' });
  await save();
  assert.deepEqual(writes.at(-1), { id: 'COD', patch: { effort: 'max' } });
  pickModel('codex', 'gpt-5.6-luna');
  assert.equal(effortTag().textContent, 'Max');
  pickModel('codex', 'gpt-5.6-sol');
  assert.equal(modelTag().textContent, 'gpt-5.6-sol');
  assert.equal(effortTag().textContent, 'Max');
  assert.deepEqual(rememberedPicks().codex, { model: 'gpt-5.6-sol', effort: 'max' });
  pickModel('codex', 'gpt-5.6-terra');
  assert.equal(effortTag().textContent, 'Max');
  assert.equal(saveDisabled(), true, 'back on the saved model and effort');
  // Claude Code is not this task's agent. A remembered Project default is checked there, ahead
  // of the model the task keeps for Claude Code (Opus 5), and its levels on the remembered Medium.
  pickEffort('claude', 'medium', '');
  assert.equal(label(), 'Claude Code');
  assert.equal(modelTag().title, 'Project default (Haiku 4.5)');
  assert.equal(effortTag().textContent, 'Medium');
  assert.deepEqual(rememberedPicks().claude, { model: '', effort: 'medium' });
  board.closeTaskEditModal(true);
  await open('COD');
  openMenu();
  assert.equal(rowOf('codex').getAttribute('aria-current'), 'true', 'the unsaved pick is gone with the modal');
  assert.equal(checkedModel('claude'), '', 'Project default was picked last for Claude Code');
  assert.equal(checkedLevel('claude'), 'medium');
  clickChevron(rowOf('claude'));
  clickChevron(modelOf('claude', 'claude-opus-5'));
  assert.equal(checkedLevel('claude'), 'medium', 'Opus 5 shares the effort picked under Project default');
  // A remembered model the menu no longer offers gives way to the model the task keeps.
  trigger().click();
  localStorage.setItem(PICKS_KEY, JSON.stringify({ claude: { model: 'claude-gone-1', efforts: { 'claude-gone-1': 'max' } } }));
  board.closeTaskEditModal(true);
  await open('COD');
  openMenu();
  assert.equal(checkedModel('claude'), 'claude-opus-5', 'the model the task keeps for Claude Code');
  trigger().click();
  board.closeTaskEditModal(true);
  forgetPicks();
  console.log('TPT9498_TASK_EDIT_REMEMBERED_PASS');

  // ── Captions, default rows and the hint follow the project language ──
  const english = { def: t('modal.projectDefault'), hint: t('modal.agentHint') };
  const ukrainian = { model: 'Модель', effort: 'Рівень міркування', def: 'Типова для проєкту', medium: 'Середній' };
  for (const lang of ['en', 'uk', 'zh', 'es']) {
    setLocale(lang);
    await open('KEY');
    openMenu();
    const headings = [...rowOf('claude').querySelectorAll('.agent-picker-submenu-heading')].map(el => el.textContent);
    assert.deepEqual(headings, [t('bulk.model'), t('field.effort')], `${lang}: captions of the model flyout and of the effort flyout`);
    assert.equal(effortFlyoutOf('claude').getAttribute('aria-label'), t('field.effort'), `${lang}: the effort flyout's name`);
    assert.equal(modelRows('claude')[0].textContent, `${t('modal.projectDefault')} (Haiku 4.5)`, `${lang}: Project default row`);
    assert.deepEqual(levelRows('claude').map(el => el.textContent), ['low', 'medium', 'high', 'max'].map(level => t(`effort.${level}`)), `${lang}: four localized levels`);
    const hint = modal().querySelector('#modal-agent-hint').textContent;
    assert.equal(hint, t('modal.agentHint'));
    assert.match(hint, /Claude Code/, `${lang}: the hint names the agents`);
    if (lang !== 'en') {
      assert.notEqual(hint, english.hint, `${lang}: the hint is translated`);
      assert.notEqual(t('modal.projectDefault'), english.def, `${lang}: Project default is translated`);
    }
    if (lang === 'uk') {
      assert.deepEqual(headings, [ukrainian.model, ukrainian.effort]);
      assert.equal(t('modal.projectDefault'), ukrainian.def);
      assert.equal(levelOf('claude', 'medium').textContent, ukrainian.medium);
    }
    assert.doesNotMatch(picker().outerHTML + menu().outerHTML, /\b(?:modal|bulk|field|effort|agent|badge)\.[a-zA-Z]+/, `${lang}: no untranslated key`);
    trigger().click();
    board.closeTaskEditModal(true);
  }
  setLocale('en');
  console.log('TPT9457_TASK_EDIT_AGENT_MENU_LOCALES_PASS');

  forgetPicks();
  stub.config = {};
  stub.agentModels.agents.claude.defaults = { model: 'claude-opus-5', effort: 'low' };
  stub.agentModels.agents.codex = { defaults: { model: 'private/coder', effort: 'xhigh' } };
  tasks.set('FRESH', task('FRESH', { agentAssignee: 'claude' }));
  await open('FRESH');
  openMenu();
  assert.equal(checkedModel('claude'), 'claude-opus-5');
  assert.equal(checkedLevel('claude'), 'low');
  assert.equal(checkedModel('codex'), 'private/coder');
  assert.equal(checkedLevel('codex'), 'max');
  assert.equal(modelTag().textContent, 'Opus 5');
  assert.equal(effortTag().textContent, 'Low');
  assert.equal(saveDisabled(), true, 'showing the defaults leaves the task clean');
  board.closeTaskEditModal(true);

  stub.agentModels.agents.codex.defaults.effort = 'max';
  tasks.get('FRESH').effort = 'low';
  await open('FRESH');
  openMenu();
  assert.equal(checkedLevel('codex'), 'inherit');
  assert.equal(levelOf('codex', 'inherit').textContent, 'Default (max)');
  pickEffort('codex', 'inherit', 'private/coder');
  await save();
  assert.deepEqual(writes.at(-1).patch, { agent_assignee: 'codex', codex_model: 'private/coder', effort: null });
  board.closeTaskEditModal(true);

  // Remember Fable 5.2 + Max through a real effort pick, then reuse it on two other tasks.
  forgetPicks();
  const fable = 'claude-fable-5-2';
  stub.agentModels.agents.claude.models.push({ id: fable, label: 'Fable 5.2' });
  for (const row of ['level', 'agent', 'model']) {
    const id = `FABLE-${row}`;
    tasks.set(id, task(id, { agentAssignee: 'codex', effort: 'medium' }));
    await open(id);
    openMenu();
    if (row === 'agent') {
      assert.equal(checkedModel('claude'), fable);
      assert.equal(checkedLevel('claude'), 'max');
      rowOf('claude').click();
    } else {
      clickChevron(rowOf('claude'));
      clickChevron(modelOf('claude', fable));
      if (row === 'level') levelOf('claude', 'max').click();
      else {
        assert.equal(checkedLevel('claude'), 'max');
        modelOf('claude', fable).click();
      }
    }
    assert.equal(modelTag().title, fable);
    assert.equal(effortTag().textContent, 'Max');
    assert.equal(document.querySelector('.frontier-effort-modal h2').textContent, t('frontierEffort.title'));
    document.querySelector('.frontier-effort-modal .btn-cancel').click();
    await save();
    assert.deepEqual(writes.at(-1), { id, patch: { agent_assignee: 'claude', claude_model: fable, effort: 'max' } });
    openMenu();
    assert.equal(checkedLevel('claude'), writes.at(-1).patch.effort);
    board.closeTaskEditModal(true);
  }

  setProjectPermissionMode('bypass');
  await open('FABLE-level');
  pickEffort('claude', 'max', fable);
  assert.equal(document.querySelectorAll('.frontier-effort-modal').length, 1);
  assert.equal(document.querySelector('.frontier-effort-modal h2').textContent, t('frontierBypass.title'));
  document.querySelector('.frontier-effort-modal .btn-confirm').click();
  await settle();
  assert.equal(effortTag().textContent, 'High');
  board.closeTaskEditModal(true);

  setProjectPermissionMode('auto');
  await open('FABLE-level');
  const permissionTrigger = modal().querySelector('#modal-permission-mode');
  permissionTrigger.getClientRects = () => [{}];
  permissionTrigger.click();
  document.querySelector('.permission-mode-select-menu[data-portaled] [data-value="bypass"]').click();
  assert.equal(document.querySelectorAll('.frontier-effort-modal').length, 1);
  assert.equal(document.querySelector('.frontier-effort-modal h2').textContent, t('frontierBypass.title'));
  assert.equal(document.querySelector('.frontier-effort-modal .btn-confirm').textContent, t('btn.ok'));
  document.querySelector('.frontier-effort-modal .btn-confirm').click();
  assert.equal(document.activeElement, permissionTrigger);
  assert.equal(effortTag().textContent, 'Max');
  board.closeTaskEditModal(true);

  // A start from outside an open editor refreshes only the saved Agent fields.
  tasks.set('START', task('START', { claudeModel: 'claude-sonnet-4-6' }));
  await open('START');
  const editor = modal();
  const titleInput = editor.querySelector('.modal-title-input');
  titleInput.value = 'Unsaved title';
  titleInput.dispatchEvent(new Event('input'));
  rememberAgentPick('codex', { model: '', effort: 'high' });
  const launches = [];
  cards.registerCardCallbacks({ onOpenTerminal: (...args) => launches.push(args) });
  const writeCount = writes.length;
  const start = cards.startTaskById('START', {}, tasks.get('START'));
  document.querySelector('.agent-selector-btn[data-agent="codex"]').click();
  await start;
  assert.deepEqual(writes.slice(writeCount), [{ id: 'START', patch: { agent_assignee: 'codex', codex_model: null, effort: 'high' } }]);
  assert.equal(launches.length, 1);
  assert.equal(modal(), editor);
  assert.equal(label(), 'Codex');
  assert.equal(effortTag().textContent, 'High');
  assert.equal(titleInput.value, 'Unsaved title');
  assert.equal(saveDisabled(), false);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'START', patch: { title: 'Unsaved title' } });
  assert.equal(tasks.get('START').claudeModel, 'claude-sonnet-4-6');
  assert.equal(saveDisabled(), true);
  board.closeTaskEditModal(true);
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await window.happyDOM.abort();
  rmSync(temporary, { recursive: true, force: true });
  process.exit(exitCode);
}
