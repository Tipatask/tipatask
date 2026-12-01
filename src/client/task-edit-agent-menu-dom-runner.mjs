// (TPT9457) Drives the real Task Edit modal's Agent field in a DOM process isolated from
// node:test globals. The field is the bulk bar's 2-in-1 agent menu (renderAgentPicker() `menu`):
// one row per agent, each agent's flyout lists "Project default" and its models by name, and
// Claude Code and Codex their effort levels below them. The trigger names the agent, model and
// effort; a pick is saved to the task's agent, model (claudeModel/codexModel/piModel) and effort
// fields and read back on reopen; a locked or view-only task keeps the picker disabled; the
// keyboard works inside the modal's focus layer.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
const stub = { config: { AVAILABLE_AGENTS: ['claude', 'codex', 'pi'] }, agentModels: {}, configGate: null };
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
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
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
  const { board, state, api, setLocale, t } = await import(pathToFileURL(bundlePath).href);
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
  const flyoutOf = (agent) => rowOf(agent).querySelector('.agent-picker-submenu');
  const modelRows = (agent) => [...(flyoutOf(agent)?.querySelectorAll('.agent-picker-model') || [])];
  const modelOf = (agent, id) => modelRows(agent).find(el => el.dataset.model === id);
  const levelOf = (agent, effort) => flyoutOf(agent).querySelector(`.agent-picker-effort[data-effort="${effort}"]`);
  const checkedModel = (agent) => modelRows(agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.model ?? null;
  const checkedLevel = (agent) => [...flyoutOf(agent).querySelectorAll('.agent-picker-effort')].find(el => el.getAttribute('aria-checked') === 'true')?.dataset.effort ?? null;
  const hover = (el) => el.dispatchEvent(new MouseEvent('mouseenter'));
  const press = (el, key, init = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
  const openMenu = () => { if (!menu()) trigger().click(); };
  const pickModel = (agent, id) => { openMenu(); hover(rowOf(agent)); modelOf(agent, id).click(); };
  const pickEffort = (agent, effort) => { openMenu(); hover(rowOf(agent)); levelOf(agent, effort).click(); };
  const save = async () => { modal().querySelector('.btn-modal-save').click(); await settle(); };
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
  assert.deepEqual([...flyoutOf('claude').querySelectorAll('.agent-picker-effort')].map(el => el.textContent), ['Agent default', 'Low', 'Medium', 'High', 'Max']);
  assert.equal(checkedModel('codex'), null, 'only the task\'s agent checks anything');
  // Codex with no CODEX_MODEL: the Codex default; Pi: the first task-capable row, no tool-less row, no effort.
  assert.equal(modelRows('codex')[0].textContent, 'Project default (codex default)');
  assert.deepEqual(modelRows('pi').map(el => [el.dataset.model, el.textContent]), [
    ['', 'Project default (qwen3-coder)'], [piRows[0], 'qwen3-coder'], [piRows[1], 'deepseek-r1'],
  ]);
  assert.equal(flyoutOf('pi').querySelector('.agent-picker-submenu-section--effort'), null, 'Pi has no effort setting');

  // A Model row picks the agent's model: the trigger names it, Save writes only that field.
  pickModel('claude', 'claude-opus-5');
  assert.equal(menu(), null, 'a pick closes the menu');
  assert.equal(modelTag().textContent, 'Opus 5');
  assert.equal(effortTag().textContent, 'High', 'a model pick keeps the effort');
  assert.equal(saveDisabled(), false);
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { claude_model: 'claude-opus-5' } });
  // An Effort level picks the effort; Agent default clears it.
  pickEffort('claude', 'max');
  assert.equal(effortTag().textContent, 'Max');
  assert.equal(modelTag().textContent, 'Opus 5', 'an effort pick keeps the model');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { effort: 'max' } });
  pickEffort('claude', '');
  assert.equal(effortTag().textContent, 'Agent default');
  assert.equal(effortLevel(), 'default');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'CL', patch: { effort: null } });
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
  pickEffort('claude', '');
  assert.equal(saveDisabled(), true, 'a pick that changes nothing is not an edit');

  // A row picks the agent alone: Codex runs its own saved model and the task keeps its effort.
  pickEffort('claude', 'medium');
  openMenu();
  rowOf('codex').click();
  assert.equal(label(), 'Codex');
  assert.equal(modelTag().textContent, 'gpt-5.6-luna', 'Codex keeps its own saved model');
  assert.equal(effortTag().textContent, 'Medium', 'the task keeps its effort');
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
  trigger().click();
  board.closeTaskEditModal(true);

  // ── Pi: a Model row of its flyout pins the row; Project default is the first task-capable row ──
  await open('PI');
  assert.equal(label(), 'Pi');
  assert.equal(modelTag().textContent, 'qwen3-coder', 'no pin: the row a start without a model runs');
  assert.equal(modelTag().title, 'Project default (qwen3-coder)');
  assert.equal(effortTag(), null, 'Pi has no effort');
  pickModel('pi', piRows[1]);
  assert.equal(modelTag().textContent, 'deepseek-r1');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'PI', patch: { pi_model: piRows[1] } });
  board.closeTaskEditModal(true);
  await open('PI');
  assert.equal(modelTag().title, piRows[1], 'reopening shows the pinned row');
  openMenu();
  assert.equal(checkedModel('pi'), piRows[1]);
  // A row pick keeps the pin; switching to Claude and back loses nothing.
  rowOf('claude').click();
  openMenu();
  rowOf('pi').click();
  assert.equal(modelTag().title, piRows[1]);
  assert.equal(saveDisabled(), true);
  board.closeTaskEditModal(true);
  // A pin on a tool-less row stays named, with the trigger explaining the row a start runs.
  tasks.get('PI').piModel = piRows[2];
  await open('PI');
  assert.equal(modelTag().textContent, 'chat-only');
  assert.match(trigger().title, new RegExp(`starts on ${piRows[0]}`));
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
  assert.equal(modelTag().textContent, 'gpt-5.6-sol (default)', 'the name its flyout row shows');
  board.closeTaskEditModal(true);
  await open('VIEW');
  assert.equal(picker().classList.contains('agent-picker--disabled'), true, 'a task you cannot edit keeps the picker disabled');
  assert.equal(modelTag().textContent, 'opusplan');
  assert.equal(effortTag().textContent, 'Max');
  trigger().click();
  assert.equal(menu(), null);
  board.closeTaskEditModal(true);

  // A task row without model or effort fields (a chat proposal's shape) stays clean on the
  // defaults, and a real pick still saves.
  tasks.set('BARE', { id: 'BARE', title: 'Bare', description: '', status: 'pending', category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1, agentAssignee: 'claude' });
  await open('BARE');
  assert.equal(modelTag().textContent, 'opusplan');
  assert.equal(effortTag().textContent, 'Agent default');
  pickModel('claude', '');
  pickEffort('claude', '');
  openMenu();
  rowOf('claude').click();
  assert.equal(saveDisabled(), true, 'the defaults it already runs are not an edit');
  pickEffort('claude', 'low');
  await save();
  assert.deepEqual(writes.at(-1), { id: 'BARE', patch: { effort: 'low' } });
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
  // Escape on a row closes the menu, never the modal; ArrowLeft and Escape step back out of a flyout.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'Escape');
  assert.equal(document.activeElement === rowOf('claude'), true, 'Escape in the flyout returns to the row');
  press(document.activeElement, 'Escape');
  assert.equal(menu(), null, 'Escape on a row closes the menu');
  assert.equal(document.activeElement === trigger(), true);
  assert.equal(documentEscapes, 0, 'the modal\'s Escape never sees it');
  assert.equal(modal().hidden, false);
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

  // ── Captions, default rows and the hint follow the project language ──
  const english = { def: t('modal.projectDefault'), hint: t('modal.agentHint') };
  const ukrainian = { model: 'Модель', effort: 'Рівень міркування', def: 'Типова для проєкту', inherit: 'Типове для агента' };
  for (const lang of ['en', 'uk', 'zh', 'es']) {
    setLocale(lang);
    await open('KEY');
    openMenu();
    const headings = [...flyoutOf('claude').querySelectorAll('.agent-picker-submenu-heading')].map(el => el.textContent);
    assert.deepEqual(headings, [t('bulk.model'), t('field.effort')], `${lang}: captions`);
    assert.equal(modelRows('claude')[0].textContent, `${t('modal.projectDefault')} (Haiku 4.5)`, `${lang}: Project default row`);
    assert.equal(levelOf('claude', '').textContent, t('effort.inherit'), `${lang}: Agent default`);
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
      assert.equal(levelOf('claude', '').textContent, ukrainian.inherit);
    }
    assert.doesNotMatch(picker().outerHTML + menu().outerHTML, /\b(?:modal|bulk|field|effort|agent|badge)\.[a-zA-Z]+/, `${lang}: no untranslated key`);
    trigger().click();
    board.closeTaskEditModal(true);
  }
  setLocale('en');
  console.log('TPT9457_TASK_EDIT_AGENT_MENU_LOCALES_PASS');
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await window.happyDOM.abort();
  rmSync(temporary, { recursive: true, force: true });
  process.exit(exitCode);
}
