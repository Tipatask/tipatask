// (TPT9159) Drives the real bulk action bar in a DOM process isolated from node:test globals:
// fields stage edits, Apply writes them in one pass, Reset/Clear drop them, Design mode shows
// only beside a staged Claude, and the Task Edit modal reads the applied Design mode back.
// (TPT9212) The agent menu offers each agent's available models, resets the pick on an agent
// change, and Apply saves the shown model with the agent.
// (TPT9322) Permission mode is offered for any selection; Cowboy-Coding mode shows only while
// Bypass is staged, and Apply saves the scope with that Bypass.
// (TPT9323) The agent picker is a 2-in-1 agent menu: an agent row opens a flyout to the right, by
// pointer or keyboard, and one pick in it stages the agent with a model or an effort level.
// (TPT9456) Each flyout lists every configured model of its agent by name — Claude Code and Codex
// their registry models, Pi each row a task can start on — the trigger names the model, and Apply
// saves agent, model and effort in one PATCH per task.
// (TPT9497) The menu is two levels deep: a Claude Code or Codex model row opens the Effort levels
// in a second flyout, and one pick of a level stages agent, model and effort together.
// (TPT9498) The flyouts open pre-loaded with the picks remembered for the project: the model last
// picked for an agent, and under each model the effort last picked for it. A model row stages
// its model with that effort, and Apply writes it; the staged values win.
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
// showSavingIndicator() paints on the next frame.
for (const key of ['requestAnimationFrame', 'cancelAnimationFrame']) globalThis[key] = window[key].bind(window);
class TestIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;
// (TPT9212) The project config and model registry the bulk Model select reads; the TPT9212 cases
// swap in a live registry and project defaults.
const stub = { config: { AVAILABLE_AGENTS: ['claude', 'codex', 'pi'] }, agentModels: {} };
globalThis.fetch = async url => ({
  ok: true,
  json: async () => url === '/api/config'
    ? structuredClone(stub.config)
    : String(url).startsWith('/api/agent-models') ? structuredClone(stub.agentModels)
      : url === '/api/sessions' ? { sessions: [] } : {},
});

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9159-dom-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export * as cards from './src/client/task-card.js';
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
  const { board, cards, state, api, setLocale, t, setProjectPermissionMode } = await import(pathToFileURL(bundlePath).href);
  setProjectPermissionMode('bypass');
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  async function until(predicate, label) {
    for (let i = 0; i < 200; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${label}`);
  }

  const task = (id, overrides = {}) => ({
    id, title: `Title ${id}`, description: '', status: 'pending', category: 'CODING', priority: 3,
    tags: [], dependencies: [], assignee: 1, agentAssignee: 'codex', claudeDesignMode: false, ...overrides,
  });
  const tasks = new Map([
    ['A', task('A')],
    ['B', task('B', { agentAssignee: 'pi' })],
    ['C', task('C', { status: 'in_progress' })], // agent locked: keeps codex
    ['D', task('D', { agentAssignee: 'claude', claudeDesignMode: true })],
    ['F', task('F', { priority: 4 })], // keeps Sprint 4 in the Move to list
    ['G', task('G', { status: 'canceled', priority: 4 })],
  ]);
  const writes = [];
  api.tasks.update = async (id, patch) => {
    writes.push({ id, patch: structuredClone(patch) });
    const row = tasks.get(id);
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.priority !== undefined) row.priority = patch.priority;
    if (patch.sprint_id === null) row.priority = 0;
    if (patch.assignee !== undefined) row.assignee = patch.assignee;
    if (patch.agent_assignee !== undefined) row.agentAssignee = patch.agent_assignee;
    if (patch.claude_model !== undefined) row.claudeModel = patch.claude_model;
    if (patch.codex_model !== undefined) row.codexModel = patch.codex_model;
    if (patch.pi_model !== undefined) row.piModel = patch.pi_model;
    if (patch.effort !== undefined) row.effort = patch.effort;
    if (patch.claude_design_mode !== undefined) row.claudeDesignMode = patch.claude_design_mode;
    if (patch.agent_permission_mode !== undefined) row.agentPermissionMode = patch.agent_permission_mode;
    if (patch.cowboy_mode !== undefined) row.cowboyMode = patch.cowboy_mode;
    if (patch.dependencies !== undefined) row.dependencies = patch.dependencies;
    return { ...row };
  };
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()];
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });

  state.activeTab = 'board';
  state.currentUserId = 1;
  state.availableAgents = ['claude', 'codex', 'pi'];
  state.projectMembers = [{ id: 1, name: 'Alice' }, { id: 7, name: 'Dana' }];
  document.body.innerHTML = '<div id="task-edit-modal" hidden></div><div id="app"></div>';
  const paint = () => {
    const tier = (p) => `<div class="tier" data-priority="${p}"><div class="tier-cards">`
      + [...tasks.values()].filter(row => row.priority === p).map(row => cards.renderCard(row)).join('')
      + '</div></div>';
    document.getElementById('app').innerHTML = tier(3) + tier(4);
    state.tiers = { 3: [...tasks.values()].filter(row => row.priority === 3), 4: [...tasks.values()].filter(row => row.priority === 4) };
    state.tierKeys = [3, 4];
  };
  paint();
  const renders = [];
  const starts = [];
  let repaintOnApply = false;
  board.initBulkActionBar(async (opts) => { renders.push(opts); if (repaintOnApply) paint(); }, {
    onStartTaskSession: async (row) => { starts.push(row.id); return { ok: true }; },
    onFetchActiveSessions: async () => {},
  });
  const bar = document.getElementById('bulk-action-bar');
  const $ = (selector) => bar.querySelector(selector);
  const select = (...ids) => {
    state.selectedCardIds.clear();
    for (const id of ids) state.selectedCardIds.add(id);
    board.updateBulkActionBar();
  };
  const pickAgent = (agent) => {
    $('.agent-picker-trigger').click();
    document.querySelector(`.agent-picker-dropdown[data-portaled] .agent-picker-option[data-value="${agent}"]`).click();
  };
  const pickStatus = (status) => {
    $('.bulk-status-select').value = status;
    $('.bulk-status-select').dispatchEvent(new Event('change', { bubbles: true }));
  };
  const pickCowboy = (scope) => {
    $('.bulk-cowboy-select').value = scope;
    $('.bulk-cowboy-select').dispatchEvent(new Event('change', { bubbles: true }));
  };
  const pickPermissionMode = (mode) => {
    $('.bulk-permission-mode-select').value = mode === null ? '__project_default__' : mode;
    $('.bulk-permission-mode-select').dispatchEvent(new Event('change', { bubbles: true }));
  };
  const pickSprint = (value) => {
    $('.bulk-priority-combo .sprint-combo-input').click();
    const item = document.querySelector(`.sprint-combo-dropdown[data-portaled] .sprint-combo-item[data-value="${value}"]`);
    const label = item.textContent;
    item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    return label;
  };
  const pickMember = (name) => {
    $('.bulk-assignee-input').dispatchEvent(new Event('focus'));
    [...bar.querySelectorAll('.bulk-assignee-option')].find(el => el.dataset.name === name)
      .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  };
  const designMode = () => $('.bulk-design-mode');
  const designCheckbox = () => $('.bulk-design-mode-input');
  const staged = () => [...bar.querySelectorAll('[data-bulk-field].is-staged')].map(el => el.dataset.bulkField);
  const permissionField = () => $('.bulk-permission-mode-select').closest('[data-bulk-field]');
  const cowboyField = () => $('.bulk-cowboy-select').closest('[data-bulk-field]');
  const disabledCowboyOptions = () => [...$('.bulk-cowboy-select').options].filter(option => option.disabled).map(option => option.value);
  const depsButton = $('.btn-bulk-deps');
  const depsInput = () => $('.bulk-deps-flyout .modal-dep-input');
  const typeDependency = query => {
    depsInput().value = query;
    depsInput().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const depKey = key => depsInput().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  const depChips = () => [...bar.querySelectorAll('.bulk-deps-flyout .modal-dep-chip')].map(chip => chip.dataset.dep);

  // Dependencies stage on their own. The typeahead explains the selection and cycle-causing
  // candidates, and keyboard picks, Escape, and outside clicks leave the bar in control.
  tasks.set('CYCLE', task('CYCLE', { title: 'Title Cycle', dependencies: ['A'] }));
  select('A', 'B');
  depsButton.click();
  assert.equal(document.activeElement, depsInput());
  assert.equal(depsButton.getAttribute('aria-expanded'), 'true');
  assert.equal($('.btn-bulk-apply').disabled, true);
  typeDependency('title');
  await until(() => $('.bulk-deps-flyout [role="option"]'), 'dependency options');
  const options = [...bar.querySelectorAll('.bulk-deps-flyout [role="option"]')];
  const available = options.filter(row => row.getAttribute('aria-disabled') !== 'true');
  assert.deepEqual(available.map(row => row.firstChild.textContent), ['C', 'D', 'F']);
  depKey('ArrowUp');
  const last = options.at(-1);
  assert.equal(depsInput().getAttribute('aria-activedescendant'), last.id);
  assert.match(last.textContent, /CYCLE → A/);
  depKey('Enter');
  assert.deepEqual(depChips(), []);
  depKey('ArrowUp'); // G is closed.
  depKey('ArrowUp'); // F is available.
  depKey('Enter');
  assert.deepEqual(depChips(), ['F']);
  assert.equal(depsButton.textContent, 'Deps (1)');
  assert.equal($('.btn-bulk-apply').disabled, false);
  typeDependency('Title D');
  await until(() => $('.bulk-deps-flyout [role="listbox"]'), 'another open option list');
  depKey('Escape');
  assert.equal($('.bulk-deps-flyout'), null);
  assert.equal(document.activeElement, depsButton);
  assert.equal(depsButton.getAttribute('aria-expanded'), 'false');
  depsButton.click();
  assert.deepEqual(depChips(), ['F']);
  document.getElementById('app').click();
  assert.equal($('.bulk-deps-flyout'), null);
  assert.equal(depsButton.textContent, 'Deps (1)');
  assert.deepEqual(writes, []);

  // Adding a destination after a pick cannot turn it into a cross-dependency or a cycle.
  select('A', 'B', 'F');
  $('.btn-bulk-apply').click();
  assert.deepEqual(writes, []);
  assert.equal(depsButton.textContent, 'Deps (1)');
  const conflictToast = document.querySelector('.tt-toast--error');
  assert.equal(conflictToast.querySelector('.tt-saving-label').textContent, t('bulk.depsConflict', { ids: 'F' }));
  conflictToast.querySelector('.toast-close').click();
  select('A', 'B');
  depsButton.click();
  depKey('Backspace');
  assert.equal($('.btn-bulk-apply').disabled, true, 'removing the last dependency unstages the field');
  assert.equal(depsButton.textContent, 'Deps');
  typeDependency('Title F');
  await until(() => $('.bulk-deps-flyout [role="option"]'), 'the restaged dependency option');
  depKey('Enter');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the dependency-only Apply');
  assert.equal($('.bulk-deps-flyout, .modal-overlay'), null);
  assert.deepEqual(writes, [
    { id: 'A', patch: { dependencies: ['F'] } },
    { id: 'B', patch: { dependencies: ['F'] } },
  ]);
  // Restore the fixture for the rest of the bulk scenarios.
  tasks.get('A').dependencies = [];
  tasks.get('B').dependencies = [];
  tasks.delete('CYCLE');
  writes.length = 0;
  renders.length = 0;

  // At rest: nothing staged, Apply off, Reset and Design mode hidden, Start/Deps usable, and
  // Cowboy waiting for a staged Bypass.
  select('A', 'B', 'C', 'D');
  assert.equal(bar.hidden, false);
  assert.equal($('.btn-bulk-apply').disabled, true);
  assert.equal($('.btn-bulk-reset').hidden, true);
  assert.equal(designMode().hidden, true);
  assert.equal($('.btn-bulk-start').getAttribute('aria-disabled'), null);
  assert.equal($('.agent-picker-label').textContent, 'Change agent…');
  assert.equal($('.bulk-cowboy-select').value, '');
  assert.equal(permissionField().hidden, false);
  assert.equal(cowboyField().hidden, true);

  // Every field only stages — no write, no confirm dialog, no re-render.
  pickStatus('on_fire');
  assert.equal($('.bulk-status-select').value, 'on_fire');
  assert.equal(document.querySelector('.modal-overlay'), null, 'a status pick no longer asks to confirm');
  const sprintLabel = pickSprint('4');
  assert.ok(sprintLabel);
  assert.equal($('.bulk-priority-combo .sprint-combo-input').value, sprintLabel);
  pickMember('Dana');
  assert.equal($('.bulk-assignee-input').value, 'Dana');
  pickAgent('claude');
  pickPermissionMode('bypass');
  assert.equal(cowboyField().hidden, false, 'a staged Bypass brings up Cowboy');
  pickCowboy('related');
  assert.equal(writes.length, 0, 'staging writes nothing');
  assert.equal(renders.length, 0);
  assert.deepEqual(staged(), ['priority', 'status', 'agent', 'assignee', 'permissionMode', 'cowboyScope']);
  assert.equal($('.btn-bulk-apply').disabled, false);
  assert.equal($('.btn-bulk-reset').hidden, false);
  assert.equal($('.btn-bulk-start').getAttribute('aria-disabled'), 'true');
  assert.equal(depsButton.disabled, false);

  // Design mode: shown only beside a staged Claude; another agent hides it and clears it.
  assert.equal(designMode().hidden, false);
  assert.equal(designCheckbox().checked, false);
  designCheckbox().click();
  assert.equal(designCheckbox().checked, true);
  assert.equal(designMode().classList.contains('is-checked'), true);
  pickAgent('codex');
  assert.equal(designMode().hidden, true);
  assert.equal(designCheckbox().checked, false);
  pickAgent('pi');
  assert.equal(designMode().hidden, true);
  pickAgent('claude');
  assert.equal(designMode().hidden, false);
  assert.equal(designCheckbox().checked, false, 'a value cleared by another agent stays cleared');
  designCheckbox().click();

  // Staged values survive the re-render every loadAndRender() triggers.
  board.updateBulkActionBar();
  assert.equal($('.bulk-status-select').value, 'on_fire');
  assert.equal($('.bulk-priority-combo .sprint-combo-input').value, sprintLabel);
  assert.equal($('.agent-picker-label').textContent, 'Claude Code');
  assert.equal(designCheckbox().checked, true);
  assert.equal($('.bulk-assignee-input').value, 'Dana');
  assert.equal($('.bulk-permission-mode-select').value, 'bypass');
  assert.equal($('.bulk-cowboy-select').value, 'related');
  assert.equal(cowboyField().hidden, false);

  // Start waits while edits are staged. Deps adds to the same Apply.
  $('.btn-bulk-start').click();
  depsButton.click();
  typeDependency('Title F');
  await until(() => $('.bulk-deps-flyout [role="option"]'), 'the dependency alongside other edits');
  $('.bulk-deps-flyout [role="option"]').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  assert.deepEqual(starts, []);
  assert.equal(depsButton.textContent, 'Deps (1)');
  assert.equal(writes.length, 0);

  // Apply: C is in progress, so it keeps its agent (one confirm), every other staged field
  // lands on every selected task in one PATCH each, then the bar closes.
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.modal-overlay--over-board .btn-confirm'), 'the locked-task confirm');
  assert.match(document.querySelector('.modal-overlay--over-board').textContent, /1 locked task\(s\) will be skipped/);
  document.querySelector('.modal-overlay--over-board .btn-confirm').click();
  await until(() => bar.hidden, 'the bar to close');
  // (TPT9212) The agent carries its model: no project CLAUDE_MODEL and no live registry here, so
  // Claude's default 'opusplan' from the static list.
  const full = { priority: 4, status: 'on_fire', assignee: 7, agent_assignee: 'claude', claude_model: 'opusplan', claude_design_mode: true, agent_permission_mode: 'bypass', cowboy_mode: 'related', dependencies: ['F'] };
  assert.deepEqual(writes, [
    { id: 'A', patch: full },
    { id: 'B', patch: full },
    { id: 'C', patch: { priority: 4, status: 'on_fire', assignee: 7, agent_permission_mode: 'bypass', cowboy_mode: 'related', dependencies: ['F'] } },
    { id: 'D', patch: full },
  ]);
  assert.equal(state.selectedCardIds.size, 0);
  assert.equal(renders.length, 1);
  for (const id of ['A', 'B', 'C', 'D']) tasks.get(id).dependencies = [];

  // The Task Edit modal reads the applied Design mode back.
  const modal = () => document.getElementById('task-edit-modal');
  await board.openTaskEditModal('A');
  assert.equal(modal().querySelector('.modal-claude-design-row').hidden, false);
  assert.equal(modal().querySelector('.modal-claude-design-mode').checked, true);
  board.closeTaskEditModal(true);
  await board.openTaskEditModal('C');
  assert.equal(modal().querySelector('.modal-claude-design-row').hidden, true, 'the locked task kept Codex');
  board.closeTaskEditModal(true);

  // Applying Claude with Design mode left unchecked writes false.
  paint();
  writes.length = 0;
  select('A', 'D');
  assert.equal($('.bulk-status-select').value, '', 'the applied record was dropped');
  assert.equal($('.btn-bulk-apply').disabled, true);
  pickAgent('claude');
  assert.equal(designCheckbox().checked, false);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [
    { id: 'A', patch: { agent_assignee: 'claude', claude_model: 'opusplan', claude_design_mode: false } },
    { id: 'D', patch: { agent_assignee: 'claude', claude_model: 'opusplan', claude_design_mode: false } },
  ]);
  await board.openTaskEditModal('D');
  assert.equal(modal().querySelector('.modal-claude-design-mode').checked, false);
  board.closeTaskEditModal(true);

  // A backlog move rides sprint_id:null, the backlog signal both update routes accept.
  paint();
  writes.length = 0;
  select('F');
  pickSprint('null');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'F', patch: { sprint_id: null } }]);

  // Every write failing keeps the bar and its staged edits for a retry; a partial failure
  // closes it and names the tasks that missed the change.
  paint();
  writes.length = 0;
  const recordingUpdate = api.tasks.update;
  api.tasks.update = async () => { throw new Error('offline'); };
  select('A', 'B');
  pickStatus('completed');
  pickPermissionMode('bypass');
  pickCowboy('project');
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.tt-toast--error'), 'the failure toast');
  assert.match(document.querySelector('.tt-toast--error').textContent, /Failed to save changes for: A, B/);
  assert.equal(bar.hidden, false);
  assert.equal($('.bulk-status-select').value, 'completed');
  assert.equal($('.bulk-permission-mode-select').value, 'bypass');
  assert.equal($('.bulk-cowboy-select').value, 'project');
  assert.equal($('.btn-bulk-apply').disabled, false);
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  api.tasks.update = async (id, patch) => {
    if (id === 'B') throw new Error('rejected');
    return recordingUpdate(id, patch);
  };
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'A', patch: { status: 'completed', agent_permission_mode: 'bypass', cowboy_mode: 'project' } }]);
  assert.match(document.querySelector('.tt-toast--error')?.textContent || '', /Failed to save changes for: B/);
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  api.tasks.update = recordingUpdate;

  // Reset drops the staged edits and keeps the selection.
  paint();
  writes.length = 0;
  select('A', 'B');
  pickStatus('completed');
  pickAgent('claude');
  designCheckbox().click();
  pickPermissionMode('bypass');
  pickCowboy('project');
  $('.btn-bulk-reset').click();
  assert.equal(bar.hidden, false);
  assert.equal(state.selectedCardIds.size, 2);
  assert.deepEqual(staged(), []);
  assert.equal($('.bulk-status-select').value, '');
  assert.equal($('.bulk-permission-mode-select').value, '');
  assert.equal($('.bulk-cowboy-select').value, '');
  assert.equal(cowboyField().hidden, true, 'Reset drops the Bypass that showed Cowboy');
  assert.equal($('.agent-picker-label').textContent, 'Change agent…');
  assert.equal(designMode().hidden, true);
  assert.equal($('.btn-bulk-apply').disabled, true);
  assert.equal($('.btn-bulk-start').getAttribute('aria-disabled'), null);

  // Closing the bar (Clear) discards: nothing written, nothing staged on reopen.
  pickStatus('completed');
  pickMember('Dana');
  pickPermissionMode('bypass');
  pickCowboy('related');
  $('.bulk-clear').click();
  assert.equal(bar.hidden, true);
  select('A');
  assert.equal($('.bulk-status-select').value, '');
  assert.equal($('.bulk-assignee-input').value, '');
  assert.equal($('.bulk-permission-mode-select').value, '');
  assert.equal($('.bulk-cowboy-select').value, '');
  assert.equal(cowboyField().hidden, true);
  assert.equal($('.btn-bulk-apply').disabled, true);

  // Emptying the assignee field and leaving it unstages the assignee.
  pickMember('Dana');
  assert.deepEqual(staged(), ['assignee']);
  $('.bulk-assignee-input').value = '';
  document.body.click();
  assert.deepEqual(staged(), []);
  assert.equal(writes.length, 0);

  // Picking an agent when every selected task is locked is refused at once, as before.
  select('G');
  pickAgent('claude');
  assert.deepEqual(staged(), []);
  assert.equal(designMode().hidden, true);
  assert.match(document.querySelector('.tt-toast--error')?.textContent || '', /All selected tasks are locked/);
  board.clearBulkSelection();
  console.log('TPT9159_BULK_APPLY_PASS');

  // (TPT9322) Permission mode stays shown and enabled for any selection: agent-locked (in
  // progress, canceled), Human, or mixed. Cowboy waits for a staged Bypass.
  tasks.get('F').agentAssignee = 'human';
  paint();
  for (const ids of [['C'], ['G'], ['F'], ['A', 'C', 'F', 'G']]) {
    select(...ids);
    assert.equal(permissionField().hidden, false, `${ids}: Permission mode shown`);
    assert.equal($('.bulk-permission-mode-select').disabled, false, `${ids}: Permission mode enabled`);
    assert.equal(cowboyField().hidden, true, `${ids}: no Cowboy before Bypass`);
  }
  tasks.get('F').agentAssignee = 'codex';
  paint();

  // Locked tasks take Bypass and the scope like any other: no agent change, so no confirm.
  writes.length = 0;
  select('C', 'G');
  pickPermissionMode('bypass');
  pickCowboy('project');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'locked tasks to take Bypass and Cowboy');
  assert.deepEqual(writes, ['C', 'G'].map(id => ({ id, patch: { agent_permission_mode: 'bypass', cowboy_mode: 'project' } })));

  // Whatever the project default or the saved overrides, only a staged Bypass brings up Cowboy,
  // and beside it every scope is offered.
  tasks.get('A').agentPermissionMode = 'plan';
  tasks.get('B').agentPermissionMode = null;
  for (const projectDefault of ['bypass', 'auto', 'plan']) {
    setProjectPermissionMode(projectDefault);
    paint();
    select('A', 'B');
    assert.equal(cowboyField().hidden, true, `${projectDefault} default: Cowboy waits for a staged Bypass`);
    pickPermissionMode(null);
    assert.equal(cowboyField().hidden, true, `${projectDefault} default: Project Default is no staged Bypass`);
    pickPermissionMode('bypass');
    assert.equal(cowboyField().hidden, false, `${projectDefault} default: a staged Bypass brings up Cowboy`);
    assert.deepEqual(disabledCowboyOptions(), [], `${projectDefault} default: every scope is offered`);
    $('.btn-bulk-reset').click();
    assert.equal(cowboyField().hidden, true);
  }
  setProjectPermissionMode('bypass');

  // Plan, Auto, Project Default or the no-change placeholder drop a staged scope and hide
  // Cowboy; picking Bypass again starts it on its placeholder.
  for (const mode of ['plan', 'auto', null, '']) {
    const label = mode === null ? 'Project Default' : (mode || 'the placeholder');
    select('A', 'B');
    pickPermissionMode('bypass');
    pickCowboy('project');
    assert.deepEqual(staged(), ['permissionMode', 'cowboyScope']);
    pickPermissionMode(mode);
    assert.equal(cowboyField().hidden, true, `${label} hides Cowboy`);
    assert.equal($('.bulk-cowboy-select').value, '', `${label} drops the scope`);
    assert.deepEqual(staged(), mode === '' ? [] : ['permissionMode']);
    pickPermissionMode('bypass');
    assert.equal(cowboyField().hidden, false);
    assert.equal($('.bulk-cowboy-select').value, '', `${label}: Bypass again starts on the placeholder`);
    assert.deepEqual(staged(), ['permissionMode']);
    $('.btn-bulk-reset').click();
  }

  // A change event on the hidden select stages nothing without a staged Bypass.
  select('A');
  pickCowboy('related');
  assert.deepEqual(staged(), []);
  assert.equal($('.bulk-cowboy-select').value, '');
  assert.equal($('.btn-bulk-apply').disabled, true);

  // One .bulk-field-pair holds both, Cowboy right after Permission mode, so they wrap together;
  // the Permission mode hint names Bypass as the way to Cowboy.
  const pair = permissionField().parentElement;
  assert.equal(pair.classList.contains('bulk-field-pair'), true);
  assert.equal(cowboyField().parentElement === pair, true);
  assert.equal(permissionField().nextElementSibling === cowboyField(), true);
  assert.equal($('.bulk-permission-mode-select').getAttribute('aria-describedby'), 'bulk-permission-mode-hint');
  assert.equal($('#bulk-permission-mode-hint').textContent, $('.bulk-permission-mode-select').title);
  assert.match($('.bulk-permission-mode-select').title, /Bypass.*Cowboy/);
  board.clearBulkSelection();
  tasks.get('A').agentPermissionMode = 'bypass';
  paint();
  console.log('TPT9322_BULK_COWBOY_ON_BYPASS_PASS');

  // (TPT9630) Four named groups in reading order. The fields sit in two row units and the two
  // button groups in .bulk-commands, so a narrow bar moves whole rows and whole button groups,
  // and every field starts with its label, right before its control. The bar sits in the dock
  // whose width picks its layout, with no inline placement of its own.
  {
    const groupName = el => [...el.classList].find(name => name.startsWith('bulk-group--'));
    assert.deepEqual([...bar.querySelectorAll('.bulk-group')].map(groupName),
      ['bulk-group--selection', 'bulk-group--fields', 'bulk-group--apply', 'bulk-group--actions']);
    assert.deepEqual([...bar.children].map(el => el.classList.item(el.classList.length - 1)),
      ['bulk-group--selection', 'bulk-group--fields', 'bulk-commands']);
    const fieldsGroup = $('.bulk-group--fields');
    const rows = [...fieldsGroup.children];
    assert.equal(rows.every(row => row.classList.contains('bulk-field-row')), true, 'every field sits in a row');
    assert.deepEqual(rows.map(row => [...row.querySelectorAll('[data-bulk-field]')].map(field => field.dataset.bulkField)),
      [['priority', 'status', 'agent'], ['assignee', 'permissionMode', 'cowboyScope']]);
    const fields = [...bar.querySelectorAll('.bulk-field')];
    assert.equal(fields.length, 6);
    for (const field of fields) {
      const name = field.dataset.bulkField;
      assert.equal(field.firstElementChild.classList.contains('bulk-field-label'), true, `${name}: label first`);
      assert.equal(field.children.length >= 2, true, `${name}: label and control in one unit`);
      assert.equal(fieldsGroup.contains(field), true, `${name}: in the fields group`);
    }
    const commands = $('.bulk-commands');
    assert.deepEqual([...commands.children].map(groupName), ['bulk-group--apply', 'bulk-group--actions']);
    const buttons = group => [...$(group).querySelectorAll('button')].map(button => button.classList.item(0));
    assert.deepEqual(buttons('.bulk-group--selection'), ['bulk-clear']);
    assert.deepEqual(buttons('.bulk-group--apply'), ['btn-bulk-reset', 'btn-bulk-apply']);
    assert.deepEqual(buttons('.bulk-group--actions'), ['btn-bulk-start', 'btn-bulk-deps', 'bulk-delete']);
    const dock = bar.parentElement;
    assert.equal(dock.classList.contains('bulk-action-dock'), true);
    assert.equal(dock.parentElement === document.body, true);
    assert.equal(dock.children.length, 1);
    assert.equal(bar.getAttribute('style'), null, 'placement is CSS only');
    assert.equal(dock.getAttribute('style'), null, 'placement is CSS only');
    console.log('TPT9630_BULK_GROUPS_PASS');
  }

  // Bypass staged over mixed saved modes writes Bypass and the scope to every selected task
  // with the other staged fields; nothing is refused.
  paint();
  writes.length = 0;
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  tasks.get('A').agentPermissionMode = 'bypass';
  tasks.get('B').agentPermissionMode = 'auto';
  select('A', 'B');
  pickStatus('on_fire');
  pickPermissionMode('bypass');
  pickCowboy('project');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'Cowboy with a staged Bypass to save');
  assert.deepEqual(writes, ['A', 'B'].map(id => ({ id, patch: { status: 'on_fire', agent_permission_mode: 'bypass', cowboy_mode: 'project' } })));
  assert.equal(document.querySelector('.tt-toast--error') === null, true, 'nothing refused');
  assert.equal(tasks.get('B').agentPermissionMode, 'bypass');

  // Disabled is an explicit write too, saved with the Bypass that shows it. The placeholder
  // removes only the scope.
  writes.length = 0;
  select('B');
  pickPermissionMode('bypass');
  pickCowboy('disabled');
  assert.equal($('.btn-bulk-apply').disabled, false);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'Cowboy disabling to save');
  assert.deepEqual(writes, [{ id: 'B', patch: { agent_permission_mode: 'bypass', cowboy_mode: 'disabled' } }]);
  select('A');
  pickStatus('completed');
  pickPermissionMode('bypass');
  pickCowboy('related');
  pickCowboy('');
  assert.deepEqual(staged(), ['status', 'permissionMode']);
  $('.btn-bulk-reset').click();

  // A newer server snapshot may refuse Cowboy after a permission change: report it and
  // retain the selection for retry, even when PATCH itself resolves successfully.
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  api.tasks.update = async (id, patch) => ({ ...await recordingUpdate(id, patch), cowboyMode: 'disabled' });
  pickPermissionMode('bypass');
  pickCowboy('related');
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.tt-toast--error'), 'normalized-scope refusal');
  assert.match(document.querySelector('.tt-toast--error').textContent, /Failed to save changes for: A/);
  assert.equal(bar.hidden, false);
  assert.equal($('.bulk-permission-mode-select').value, 'bypass');
  assert.equal($('.bulk-cowboy-select').value, 'related');
  assert.equal($('.btn-bulk-apply').disabled, false);
  api.tasks.update = recordingUpdate;
  board.clearBulkSelection();
  console.log('TPT9209_BULK_COWBOY_PASS');

  // (TPT9212) The agent carries its model — (TPT9456) picked from the Model rows of the agent
  // menu's flyouts and named in its trigger — against a live registry that no longer lists
  // gpt-5.5 and a brand-new project: no CODEX_MODEL, a valid CLAUDE_MODEL, and three Pi rows, one
  // of them tool-less.
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const liveIds = { codex: ['gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol'], claude: ['opusplan', 'claude-opus-5-5', 'claude-sonnet-5-5'] };
  // The registry's label for an id the static list does not know, the static label for the rest.
  const liveLabels = { codex: ['GPT-6.1-SOL', 'GPT-6-LUNA', 'gpt-5.6-sol'], claude: ['opusplan (default)', 'CLAUDE-OPUS-5-5', 'CLAUDE-SONNET-5-5'] };
  stub.agentModels = { agents: Object.fromEntries(['codex', 'claude'].map(agent => [agent, {
    agent, source: 'probe', defaults: { effort: 'medium' }, models: liveIds[agent].map((id, i) => ({ id, label: id.toUpperCase(), isLatest: i === 0 })),
  }])) };
  stub.config = { CLAUDE_MODEL: 'claude-opus-5-5', CODEX_MODEL: '', TASK_AGENT: 'claude' };
  const piRows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1', 'openrouter/acme/chat-only'];
  const piProviders = [{ id: 'pi', configuredModels: piRows, toolLessModels: [piRows[2]], imageModels: [] }];
  state.objectiveProviders = piProviders;
  tasks.get('C').status = 'in_progress'; // agent locked again
  paint();
  writes.length = 0;
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  // The agent menu, portaled to <body> while open: its rows, each row's model flyout (the first
  // .agent-picker-submenu of the row) and (TPT9497) the effort flyout its Claude Code and Codex
  // model rows open (.agent-picker-submenu--effort, one per agent row).
  const menu = () => document.querySelector('.agent-picker-dropdown[data-portaled]');
  const rowOf = (agent) => menu().querySelector(`.agent-picker-option[data-value="${agent}"]`);
  const flyoutOf = (agent) => rowOf(agent).querySelector('.agent-picker-submenu');
  const effortFlyoutOf = (agent) => rowOf(agent).querySelector('.agent-picker-submenu--effort');
  const sectionOf = (agent, kind) => rowOf(agent).querySelector(`.agent-picker-submenu-section--${kind}`);
  const modelRows = (agent) => [...(flyoutOf(agent)?.querySelectorAll('.agent-picker-model') || [])];
  const modelOf = (agent, id) => modelRows(agent).find(el => el.dataset.model === id);
  const levelRows = (agent) => [...(effortFlyoutOf(agent)?.querySelectorAll('.agent-picker-effort') || [])];
  const levelOf = (agent, effort) => levelRows(agent).find(el => el.dataset.effort === effort);
  const checkedModel = (agent) => modelRows(agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.model ?? null;
  const checkedLevel = (agent) => levelRows(agent).find(el => el.getAttribute('aria-checked') === 'true')?.dataset.effort ?? null;
  // The model row whose effort levels are open.
  const openModel = (agent) => modelRows(agent).find(el => el.getAttribute('aria-expanded') === 'true')?.dataset.model ?? null;
  const hover = (el) => el.dispatchEvent(new MouseEvent('mouseenter'));
  const unhover = (el) => el.dispatchEvent(new MouseEvent('mouseleave'));
  const press = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  // A row's own chevron opens its flyout at once and picks nothing (hover waits on a model row).
  const clickChevron = (el) => [...el.children].find(child => child.classList.contains('agent-picker-flyout-caret'))
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const trigger = () => $('.agent-picker-trigger');
  const modelTag = () => $('.agent-picker-model-tag');
  const effortTag = () => $('.agent-picker-effort-tag');
  // The model the trigger names: its tag's title is the full id.
  const shownModel = () => modelTag()?.title ?? null;
  const openMenu = () => { if (!menu()) trigger().click(); };
  const closeMenu = () => { if (menu()) trigger().click(); };
  const pickModel = (agent, id) => {
    openMenu();
    hover(rowOf(agent));
    modelOf(agent, id).click();
  };
  // (TPT9497) An effort level is picked under a model row — `model`, else the agent's checked
  // model (the one it is saved with), else its first — so one pick names agent, model and effort.
  const openLevels = (agent, model) => {
    openMenu();
    clickChevron(rowOf(agent));
    clickChevron(modelOf(agent, model ?? checkedModel(agent) ?? modelRows(agent)[0].dataset.model));
  };
  const pickEffort = (agent, effort, model) => {
    openLevels(agent, model);
    levelOf(agent, effort).click();
  };
  const levelValues = ['low', 'medium', 'high', 'max'];
  // (TPT9498) Every model or effort pick below is remembered for the next menu
  // (agent-pick-memory.js, one localStorage entry per project; this window has no project path).
  // forgetPicks() puts the menus back to a first run's, with Medium for models that have no staged effort.
  const PICKS_KEY = 'tipatask-agent-picks';
  const forgetPicks = () => localStorage.removeItem(PICKS_KEY);
  const rememberedPicks = () => JSON.parse(localStorage.getItem(PICKS_KEY));
  const bareModel = agent => $(`.agent-picker-option[data-value="${agent}"]`)?.dataset.pickModel;

  select('A', 'B', 'C', 'D');
  assert.equal($('.bulk-model'), null, 'no separate Model select: the agent menu offers the models');
  assert.equal($('.bulk-model-select'), null);
  assert.equal(modelTag(), null, 'no model in the trigger without a staged agent');
  await until(() => bareModel('codex') === 'gpt-6.1-sol', 'the live Codex choice in the menu');
  pickAgent('codex');
  await until(() => shownModel() === 'gpt-6.1-sol', 'the recommended live Codex model');
  assert.equal(modelTag().textContent, 'GPT-6.1-SOL', 'a fresh project starts Codex on the recommended live model');
  openMenu();
  assert.deepEqual(modelRows('codex').map(el => el.dataset.model), liveIds.codex, 'the Codex flyout lists the live models');
  assert.ok(!modelRows('codex').some(el => el.dataset.model === 'gpt-5.5'));
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol', 'the model Apply would save is checked');
  closeMenu();
  assert.equal(trigger().closest('[data-bulk-field]').dataset.bulkField, 'agent', 'the model is part of the agent change');
  assert.deepEqual(staged(), ['agent']);
  pickModel('codex', 'gpt-6-luna');
  assert.equal(menu(), null, 'a model pick closes the menu');
  assert.equal(shownModel(), 'gpt-6-luna');
  assert.equal(modelTag().textContent, 'GPT-6-LUNA', 'the trigger names the picked model');
  board.updateBulkActionBar();
  assert.equal(shownModel(), 'gpt-6-luna', 'a pick survives the re-render');
  assert.equal(writes.length, 0, 'picking a model writes nothing');

  // Another agent uses its own checked model. Codex still remembers the last model chosen for it.
  pickAgent('claude');
  await until(() => shownModel() === 'claude-opus-5-5', 'Claude on the available project default');
  assert.equal(designMode().hidden, false);
  pickAgent('codex');
  assert.equal(shownModel(), 'gpt-6-luna');
  pickAgent('pi');
  assert.equal(modelTag(), null, 'Pi has no default model');
  pickAgent('human');
  assert.equal(modelTag(), null);
  pickAgent('');
  assert.equal(modelTag(), null);
  assert.deepEqual(staged(), []);

  // Apply saves the picked model with the agent on every task that takes the agent; the locked
  // task keeps both. One flyout pick stages the agent and its model at once.
  pickModel('codex', 'gpt-6-luna');
  assert.equal($('.agent-picker-label').textContent, 'Codex');
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.modal-overlay--over-board .btn-confirm'), 'the locked-task confirm');
  document.querySelector('.modal-overlay--over-board .btn-confirm').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, ['A', 'B', 'D'].map(id => ({ id, patch: { agent_assignee: 'codex', codex_model: 'gpt-6-luna', effort: 'medium' } })));
  assert.equal(tasks.get('C').codexModel, undefined);
  await board.openTaskEditModal('A');
  // (TPT9457) The Task Edit modal's Agent menu names the model in its trigger, the full id as title.
  assert.equal(modal().querySelector('.agent-picker[data-name="agentAssignee"] .agent-picker-model-tag')?.title, 'gpt-6-luna', 'the Task Edit modal reads the model back');
  board.closeTaskEditModal(true);

  // The Codex default: never gpt-5.5, which the registry no longer lists, even when a stale
  // CODEX_MODEL names it; a CODEX_MODEL the registry lists is the default.
  for (const [codexDefault, expected] of [['', 'gpt-6.1-sol'], ['gpt-5.5', 'gpt-6.1-sol'], ['gpt-6-luna', 'gpt-6-luna']]) {
    forgetPicks();
    stub.config = { ...stub.config, CODEX_MODEL: codexDefault };
    paint();
    writes.length = 0;
    select('A');
    await until(() => bareModel('codex') === expected, 'the project default in the menu');
    pickAgent('codex');
    await settle();
    assert.equal(shownModel(), expected, `Codex default with CODEX_MODEL=${codexDefault || '(unset)'}`);
    $('.btn-bulk-apply').click();
    await until(() => bar.hidden, 'the bar to close');
    assert.deepEqual(writes, [{ id: 'A', patch: { agent_assignee: 'codex', codex_model: expected, effort: 'medium' } }]);
  }

  // Pi saves its row; Claude its model beside Design mode.
  paint();
  writes.length = 0;
  select('B');
  pickModel('pi', piRows[1]);
  $('.btn-bulk-apply').click();
  await until(() => document.body.textContent.includes(t('terminal.error.ESTART.pi_pick_effort')), 'missing Pi effort toast');
  assert.equal(writes.length, 0);
  pickEffort('pi', 'high', piRows[1]);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'B', patch: { agent_assignee: 'pi', pi_model: piRows[1], effort: 'high' } }]);
  paint();
  writes.length = 0;
  select('D');
  pickAgent('claude');
  await settle();
  assert.equal(shownModel(), 'claude-opus-5-5');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'D', patch: { agent_assignee: 'claude', claude_model: 'claude-opus-5-5', claude_design_mode: false, effort: 'medium' } }]);

  // Reset drops the agent and its model pick.
  select('A');
  pickModel('codex', 'gpt-5.6-sol');
  assert.equal(shownModel(), 'gpt-5.6-sol');
  $('.btn-bulk-reset').click();
  assert.equal(modelTag(), null);
  pickAgent('codex');
  assert.equal(shownModel(), 'gpt-5.6-sol', 'the reset picker uses the remembered model');
  $('.btn-bulk-reset').click();
  board.clearBulkSelection();
  console.log('TPT9212_BULK_MODEL_PASS');

  // (TPT9456) Every agent row's flyout lists all its configured models by name: Claude Code and
  // Codex their registry models — (TPT9497) each of which opens the Effort levels in a second
  // flyout — Pi each row a task can start on (the two tool-capable rows; the tool-less third is
  // left out), one level deep. No bare "Pi" entry is left: the Pi row opens its rows, and every Pi
  // pick names one.
  forgetPicks();
  paint();
  writes.length = 0;
  select('A', 'B', 'C', 'D');
  openMenu();
  const agentRows = [...menu().children].filter(el => el.classList.contains('agent-picker-option'));
  assert.deepEqual(agentRows.map(el => el.dataset.value), ['', 'human', 'claude', 'codex', 'pi'], 'one vertical agent list');
  for (const el of agentRows) {
    const hasFlyout = ['claude', 'codex', 'pi'].includes(el.dataset.value);
    const name = el.dataset.value || 'placeholder';
    assert.equal(!!el.querySelector('.agent-picker-submenu'), hasFlyout, `${name}: a flyout beside every agent with models`);
    assert.equal(el.classList.contains('agent-picker-option--has-flyout'), hasFlyout);
    assert.equal(el.getAttribute('aria-haspopup'), hasFlyout ? 'menu' : null);
    assert.equal(!!el.querySelector('.agent-picker-flyout-caret'), hasFlyout, `${name}: a chevron marks the flyout`);
  }
  const captions = (flyout) => [...flyout.querySelectorAll('.agent-picker-submenu-section')]
    .map(el => [el.querySelector('.agent-picker-submenu-heading').textContent, el.querySelector('[role="group"]').getAttribute('aria-label')]);
  // (TPT9497) Two levels: an agent's flyout holds its models alone, and the effort levels are a
  // flyout of their own beside it, which every model row of Claude Code and Codex opens.
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(captions(flyoutOf(agent)), [['Model', 'Model']], `${agent}: its flyout lists its models only`);
    assert.deepEqual(captions(effortFlyoutOf(agent)), [['Effort', 'Effort']], `${agent}: the effort levels are the second flyout`);
    assert.equal(rowOf(agent).querySelectorAll('.agent-picker-submenu').length, 2, `${agent}: one model flyout, one effort flyout`);
    assert.equal(effortFlyoutOf(agent).parentElement === rowOf(agent), true, `${agent}: the effort flyout sits beside the model list, not inside it`);
    assert.equal(effortFlyoutOf(agent).getAttribute('role'), 'menu');
    assert.equal(effortFlyoutOf(agent).getAttribute('aria-label'), 'Effort');
    assert.equal(effortFlyoutOf(agent).hidden, true, `${agent}: no levels until a model row opens them`);
    assert.equal(effortFlyoutOf(agent).id, `agent-picker-bulkAgent-${agent}-effort`);
    for (const el of modelRows(agent)) {
      assert.equal(el.getAttribute('aria-haspopup'), 'menu', `${agent} ${el.dataset.model}: the row says it opens a menu`);
      assert.equal(el.getAttribute('aria-expanded'), 'false');
      assert.equal(el.getAttribute('aria-controls'), effortFlyoutOf(agent).id, 'and names the effort flyout');
      assert.equal(el.querySelectorAll('.agent-picker-flyout-caret').length, 1, 'a chevron marks it');
    }
  }
  assert.deepEqual(levelRows('pi').map(el => el.textContent), ['Low', 'Medium', 'High', 'Max']);
  for (const [agent, label] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['pi', 'Pi']]) {
    assert.equal(flyoutOf(agent).getAttribute('role'), 'menu');
    assert.equal(flyoutOf(agent).getAttribute('aria-label'), label, `${agent}: the flyout is named after its agent`);
    assert.equal(flyoutOf(agent).hidden, true, `${agent}: closed until reached`);
  }
  for (const agent of ['claude', 'codex']) {
    assert.deepEqual(modelRows(agent).map(el => [el.dataset.model, el.textContent]), liveIds[agent].map((id, i) => [id, liveLabels[agent][i]]),
      `${agent}: every model, under its name`);
  }
  assert.deepEqual(modelRows('pi').map(el => [el.dataset.model, el.textContent, el.title]),
    [[piRows[0], 'qwen3-coder', piRows[0]], [piRows[1], 'deepseek-r1', piRows[1]]], 'both Pi rows by name, the full id as the title');
  for (const el of menu().querySelectorAll('.agent-picker-model')) {
    assert.equal(el.getAttribute('role'), 'menuitemradio');
    assert.ok(el.dataset.model, 'every model row names its model');
    assert.notEqual(el.textContent.trim(), 'Pi', 'no bare Pi entry');
  }
  assert.equal(checkedModel('claude'), 'claude-opus-5-5');
  assert.equal(checkedModel('codex'), 'gpt-6-luna');
  assert.equal(checkedModel('pi'), null, 'Pi has no default model');

  // Pointer: the Pi row opens its rows on hover; one pick stages Pi with that row, and the
  // trigger names it.
  hover(rowOf('pi'));
  assert.equal(flyoutOf('pi').hidden, false, 'hovering Pi opens its models');
  modelOf('pi', piRows[1]).click();
  assert.equal(menu(), null, 'the pick closes the menu');
  assert.equal($('.agent-picker-label').textContent, 'Pi');
  assert.equal(modelTag().textContent, 'deepseek-r1');
  assert.equal(modelTag().title, piRows[1]);
  assert.equal(effortTag(), null, 'Pi has no default effort');
  assert.deepEqual(staged(), ['agent']);
  openMenu();
  assert.equal(rowOf('pi').getAttribute('aria-current'), 'true');
  assert.equal(checkedModel('pi'), piRows[1], 'the picked row is checked');
  assert.ok(modelOf('pi', piRows[1]).querySelector('.agent-picker-check'));
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'Claude Code keeps its own default');
  closeMenu();

  // Keyboard: ArrowRight on the staged Pi row lands on its checked row; the rows wrap.
  trigger().focus();
  press(trigger(), 'ArrowDown');
  assert.equal(document.activeElement === rowOf('pi'), true, 'focus starts on the staged agent');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('pi', piRows[1]), true, 'the checked row');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === modelOf('pi', piRows[0]), true, 'the rows wrap');
  press(document.activeElement, 'Enter');
  assert.equal(menu(), null);
  assert.equal(document.activeElement === trigger(), true, 'focus is back on the trigger');
  assert.equal(modelTag().textContent, 'qwen3-coder');

  // (TPT9497) Claude Code, one pass: its row opens its models, the Sonnet row its levels, and one
  // click on High stages agent, model and effort together (Pi was staged until now).
  openMenu();
  hover(rowOf('claude'));
  clickChevron(modelOf('claude', 'claude-sonnet-5-5'));
  assert.equal(effortFlyoutOf('claude').hidden, false, 'the model row opens its effort levels');
  assert.equal(openModel('claude'), 'claude-sonnet-5-5');
  assert.equal(modelOf('claude', 'claude-sonnet-5-5').classList.contains('is-open'), true);
  assert.equal(checkedLevel('claude'), 'medium', 'no staged or remembered effort starts at Medium');
  assert.deepEqual(staged(), ['agent'], 'opening the levels stages nothing new');
  assert.equal($('.agent-picker-label').textContent, 'Pi');
  levelOf('claude', 'high').click();
  assert.equal(menu(), null, 'the pick closes the menu');
  assert.equal($('.agent-picker-label').textContent, 'Claude Code');
  assert.equal(modelTag().textContent, 'CLAUDE-SONNET-5-5', 'the level was picked with its model');
  assert.equal(effortTag().textContent, 'High');
  // A model row picks the model alone and keeps the staged effort.
  pickModel('claude', 'opusplan');
  assert.equal(modelTag().textContent, 'opusplan (default)');
  assert.equal(effortTag().textContent, 'High', 'the model pick kept the effort');
  const tagOrder = [...trigger().children]
    .map(el => ['agent-picker-label', 'agent-picker-model-tag', 'agent-picker-effort-tag'].find(name => el.classList.contains(name)))
    .filter(Boolean);
  assert.deepEqual(tagOrder, ['agent-picker-label', 'agent-picker-model-tag', 'agent-picker-effort-tag'], 'the trigger reads agent, model, effort');
  // The staged model is checked, and the staged level under every model of the staged agent: a
  // model pick keeps it.
  openMenu();
  assert.equal(checkedModel('claude'), 'opusplan');
  assert.equal(checkedLevel('claude'), 'high');
  assert.equal(checkedModel('codex'), 'gpt-6-luna');
  assert.equal(checkedLevel('codex'), 'medium');
  closeMenu();
  assert.equal(designMode().hidden, false);
  assert.equal(writes.length, 0);
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.modal-overlay--over-board .btn-confirm'), 'the locked-task confirm');
  document.querySelector('.modal-overlay--over-board .btn-confirm').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, ['A', 'B', 'D'].map(id => ({ id, patch: { agent_assignee: 'claude', claude_model: 'opusplan', effort: 'high', claude_design_mode: false } })),
    'one PATCH per task with the agent, its model and its effort');
  assert.equal(tasks.get('C').claudeModel, undefined, 'the locked task keeps its agent and model');

  // The same model from two providers: each keeps its full id as its name.
  state.objectiveProviders = [{ id: 'pi', configuredModels: ['openrouter/qwen/qwen3-coder', 'groq/qwen3-coder', piRows[1]], toolLessModels: [], imageModels: [] }];
  paint();
  select('A');
  openMenu();
  assert.deepEqual(modelRows('pi').map(el => el.textContent), ['openrouter/qwen/qwen3-coder', 'groq/qwen3-coder', 'deepseek-r1']);
  closeMenu();
  // Before the project's Pi rows are known, the Pi row stays a plain agent pick.
  state.objectiveProviders = [];
  board.updateBulkActionBar();
  openMenu();
  assert.equal(rowOf('pi').querySelector('.agent-picker-submenu'), null);
  closeMenu();
  state.objectiveProviders = piProviders;
  board.clearBulkSelection();
  console.log('TPT9456_BULK_AGENT_MODELS_PASS');

  // (TPT9323) The Effort levels of the 2-in-1 agent menu. The list stays vertical; (TPT9497) each
  // model row of Claude Code and Codex opens the Task Edit modal's levels in a second flyout.
  forgetPicks();
  stub.config = { CLAUDE_MODEL: 'claude-opus-5-5', CODEX_MODEL: '', TASK_AGENT: 'claude' };
  paint();
  writes.length = 0;
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();

  select('A', 'B', 'C', 'D');
  await until(() => bareModel('codex') === 'gpt-6.1-sol', 'the refreshed Codex default');
  assert.equal(trigger().getAttribute('aria-haspopup'), 'menu');
  assert.equal(trigger().getAttribute('aria-expanded'), 'false');
  assert.equal(trigger().getAttribute('aria-labelledby'), 'bulk-agent-label bulk-agent-trigger', 'named Agent plus what it shows');
  assert.equal(trigger().id, 'bulk-agent-trigger');
  assert.equal(trigger().getAttribute('aria-describedby'), 'bulk-agent-hint');
  assert.match($('#bulk-agent-hint').textContent, /models to the right.*each Claude Code, Codex or Pi model its effort levels.*agent, its model and the effort/);
  assert.match(trigger().title, /opens its models to the right/);
  assert.equal(effortTag() === null, true, 'nothing staged, no effort in the trigger');
  openMenu();
  assert.equal(trigger().getAttribute('aria-expanded'), 'true');
  assert.equal(menu().getAttribute('role'), 'menu');
  const rows = [...menu().children].filter(el => el.classList.contains('agent-picker-option'));
  assert.deepEqual(rows.map(el => el.dataset.value), ['', 'human', 'claude', 'codex', 'pi'], 'one vertical agent list, as before');
  for (const el of rows) {
    const hasEffort = ['claude', 'codex', 'pi'].includes(el.dataset.value);
    assert.equal(el.getAttribute('role'), 'menuitem');
    assert.equal(el.getAttribute('tabindex'), '-1');
    assert.equal(!!el.querySelector('.agent-picker-submenu-section--effort'), hasEffort, `${el.dataset.value || 'placeholder'}: effort levels only beside Claude and Codex`);
  }
  for (const agent of ['claude', 'codex']) {
    assert.equal(flyoutOf(agent).hidden, true, `${agent}: closed until reached`);
    assert.equal(effortFlyoutOf(agent).hidden, true, `${agent}: and so are its levels`);
    assert.equal(flyoutOf(agent).querySelector('.agent-picker-effort'), null, `${agent}: no level among the models`);
    assert.equal(sectionOf(agent, 'effort').querySelector('.agent-picker-submenu-heading').textContent, 'Effort');
    assert.equal(sectionOf(agent, 'effort').querySelector('[role="group"]').getAttribute('aria-label'), 'Effort');
    const items = levelRows(agent);
    assert.deepEqual(items.map(el => el.dataset.effort), levelValues, 'the four Task Edit levels');
    assert.deepEqual(items.map(el => el.textContent), ['Low', 'Medium', 'High', 'Max']);
    assert.deepEqual(items.map(el => [el.getAttribute('role'), el.getAttribute('aria-checked')]), levelValues.map(level => ['menuitemradio', String(level === 'medium')]));
  }

  // Pointer: hovering a row opens its flyout at once; another row switches only after a pause,
  // and reaching the open flyout first keeps it. The pause (FLYOUT_SWITCH_MS, 160ms) runs on
  // node:test mock timers: tick() moves it, so no wall-clock sleep decides an assertion.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    hover(rowOf('claude'));
    assert.equal(flyoutOf('claude').hidden, false);
    assert.equal(rowOf('claude').getAttribute('aria-expanded'), 'true');
    assert.equal(rowOf('claude').classList.contains('is-open'), true);
    hover(rowOf('codex'));
    mock.timers.tick(60);
    assert.equal(flyoutOf('claude').hidden, false, 'a diagonal path over Codex keeps the Claude flyout');
    assert.equal(flyoutOf('codex').hidden, true);
    hover(flyoutOf('claude'));
    mock.timers.tick(220);
    assert.equal(flyoutOf('claude').hidden, false, 'reaching the open flyout cancels the switch');
    assert.equal(flyoutOf('codex').hidden, true);
    hover(rowOf('codex'));
    mock.timers.tick(159);
    assert.equal(flyoutOf('codex').hidden, true, 'not before the pause is over');
    mock.timers.tick(1);
    assert.equal(flyoutOf('codex').hidden, false, 'resting on Codex switches');
    assert.equal(flyoutOf('claude').hidden, true);
    assert.equal(rowOf('claude').getAttribute('aria-expanded'), 'false');
    hover(rowOf('pi'));
    mock.timers.tick(220);
    assert.equal(flyoutOf('pi').hidden, false, 'resting on Pi switches to its models');
    assert.equal(flyoutOf('codex').hidden, true);
    hover(rowOf('human'));
    mock.timers.tick(220);
    assert.equal(flyoutOf('pi').hidden, true, 'a row without one closes the flyout');
    // A click on a caption picks nothing; a click on a chevron opens that flyout without picking
    // the agent (the way in without hovering).
    hover(rowOf('claude'));
    for (const heading of rowOf('claude').querySelectorAll('.agent-picker-submenu-heading')) heading.click();
    assert.ok(menu(), 'the captions leave the menu open');
    assert.deepEqual(staged(), []);
    rowOf('codex').querySelector('.agent-picker-flyout-caret').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assert.ok(menu(), 'the chevron leaves the menu open');
    assert.equal(flyoutOf('codex').hidden, false, 'and opens its flyout at once');
    assert.equal(flyoutOf('claude').hidden, true);
    assert.deepEqual(staged(), []);
    hover(rowOf('claude'));
    mock.timers.tick(220);
    assert.equal(flyoutOf('claude').hidden, false);

    // (TPT9497) The second level. A model row opens its effort levels once the pointer has rested
    // on it for the same pause, so nothing flashes beside every row the pointer crosses on its
    // way down the list.
    const [opusplan, opus, sonnet] = liveIds.claude.map(id => modelOf('claude', id));
    hover(opusplan);
    mock.timers.tick(159);
    assert.equal(effortFlyoutOf('claude').hidden, true, 'not before the pointer has rested on the model');
    mock.timers.tick(1);
    assert.equal(effortFlyoutOf('claude').hidden, false, 'resting on a model opens its levels');
    assert.equal(openModel('claude'), 'opusplan');
    assert.equal(opusplan.classList.contains('is-open'), true);
    // Crossing a row on the way to somewhere else opens nothing for it.
    hover(opus);
    mock.timers.tick(60);
    unhover(opus);
    mock.timers.tick(220);
    assert.equal(openModel('claude'), 'opusplan', 'a row the pointer only crossed keeps the open levels where they are');
    // A diagonal path into the open levels over the next row keeps them.
    hover(opus);
    mock.timers.tick(60);
    hover(effortFlyoutOf('claude'));
    mock.timers.tick(220);
    assert.equal(openModel('claude'), 'opusplan', 'reaching the open levels cancels the switch');
    assert.equal(flyoutOf('claude').hidden, false, 'and keeps the models behind them');
    // Resting on another model moves the levels there.
    hover(sonnet);
    mock.timers.tick(160);
    assert.equal(openModel('claude'), 'claude-sonnet-5-5', 'resting on another model switches');
    assert.equal(opusplan.getAttribute('aria-expanded'), 'false');
    assert.equal(opusplan.classList.contains('is-open'), false);
    assert.equal(effortFlyoutOf('claude').hidden, false);
    // A model row's chevron opens its levels at once and picks nothing.
    clickChevron(opus);
    assert.equal(openModel('claude'), 'claude-opus-5-5', 'the chevron opens the levels at once');
    assert.ok(menu(), 'and leaves the menu open');
    assert.deepEqual(staged(), []);
    // Another agent row takes both levels away.
    hover(rowOf('codex'));
    mock.timers.tick(160);
    assert.equal(effortFlyoutOf('claude').hidden, true, 'switching the agent closes the old levels');
    assert.equal(openModel('claude'), null);
    assert.equal(flyoutOf('claude').hidden, true);
    assert.equal(flyoutOf('codex').hidden, false);
    assert.equal(effortFlyoutOf('codex').hidden, true, 'the new agent\'s levels wait for a model row');
    hover(rowOf('claude'));
    mock.timers.tick(160);
    assert.equal(flyoutOf('claude').hidden, false);
    // A level picks only for the model row that opened it: with no levels open there is none.
    levelOf('claude', 'max').click();
    assert.ok(menu(), 'a level clicked without an open model row picks nothing');
    assert.deepEqual(staged(), []);
  } finally {
    mock.timers.reset();
  }

  // (TPT9497) One pick stages agent, model and effort: a level under the Opus row. The trigger
  // shows all three, and nothing is written yet.
  clickChevron(modelOf('claude', 'claude-opus-5-5'));
  levelOf('claude', 'high').click();
  assert.equal(menu() === null, true, 'the pick closes the menu');
  assert.deepEqual(staged(), ['agent']);
  assert.equal($('.agent-picker-label').textContent, 'Claude Code');
  assert.equal(effortTag().textContent, 'High');
  assert.equal(effortTag().title, 'Effort: High');
  assert.ok(effortTag().classList.contains('agent-picker-effort-tag--high'));
  assert.equal(designMode().hidden, false, 'Design mode still follows a staged Claude');
  assert.equal(shownModel(), 'claude-opus-5-5', 'the trigger names the model the level was picked under');
  await settle();
  assert.equal(shownModel(), 'claude-opus-5-5', 'and keeps it once the fresh defaults arrive');
  assert.equal(writes.length, 0);
  openMenu();
  assert.equal(rowOf('claude').getAttribute('aria-current'), 'true');
  assert.equal(levelOf('claude', 'high').getAttribute('aria-checked'), 'true');
  assert.ok(levelOf('claude', 'high').querySelector('.agent-picker-check'), 'the staged level is checked');
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'and so is the model');
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol');
  assert.equal(checkedLevel('codex'), 'medium', 'Codex has no remembered effort');
  closeMenu();
  board.updateBulkActionBar();
  assert.equal($('.agent-picker-label').textContent, 'Claude Code', 'both survive a board refresh');
  assert.equal(effortTag().textContent, 'High');

  // The bare row keeps the same agent's level; another agent or Human drops it.
  pickAgent('claude');
  assert.equal(effortTag()?.textContent, 'High', 'picking the Claude row again keeps the effort');
  pickEffort('claude', 'max');
  assert.equal(effortTag().textContent, 'Max', 'a new level replaces the old one');
  pickAgent('codex');
  assert.equal(effortTag().textContent, 'Medium', 'Codex uses its own default effort');
  pickEffort('claude', 'low');
  pickAgent('human');
  assert.equal(effortTag() === null, true);
  assert.equal(modelTag(), null);
  pickAgent('pi');
  assert.equal(effortTag() === null, true, 'Pi has no default effort');

  // Keyboard: ArrowDown on the trigger opens on the staged row, ArrowRight opens a row's models
  // on the checked one (else the first), (TPT9497) ArrowRight on a model its effort levels the
  // same way, Enter on a level picks agent, model and level, focus comes back to the trigger, and
  // no key reaches the board's own document listeners. With no remembered model, the project
  // default is checked.
  forgetPicks();
  let leaked = 0;
  const countLeak = () => { leaked += 1; };
  document.addEventListener('keydown', countLeak);
  pickAgent('codex');
  trigger().focus();
  press(trigger(), 'ArrowDown');
  assert.ok(menu(), 'ArrowDown opens the menu');
  assert.equal(document.activeElement === rowOf('codex'), true, 'focus starts on the staged agent');
  press(document.activeElement, 'ArrowUp');
  assert.equal(document.activeElement === rowOf('claude'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(flyoutOf('claude').hidden, false);
  const claudeModels = modelRows('claude');
  assert.equal(claudeModels.length, liveIds.claude.length, 'its models');
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true, 'the checked project default');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'the levels wait for ArrowRight on a model');
  press(document.activeElement, 'End');
  assert.equal(document.activeElement === claudeModels.at(-1), true, 'End is the last model: the levels are not part of this list');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === claudeModels[0], true, 'the models wrap');
  press(document.activeElement, 'ArrowUp');
  assert.equal(document.activeElement === claudeModels.at(-1), true);
  press(document.activeElement, 'ArrowLeft');
  assert.equal(flyoutOf('claude').hidden, true, 'ArrowLeft goes back to the row');
  assert.equal(document.activeElement === rowOf('claude'), true);
  // Right to the checked Opus row, Right to its levels, starting on Medium.
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(effortFlyoutOf('claude').hidden, false, 'ArrowRight on a model opens its levels');
  assert.equal(openModel('claude'), 'claude-opus-5-5');
  assert.equal(document.activeElement === levelOf('claude', 'medium'), true, 'the default level is focused');
  press(document.activeElement, 'End');
  assert.equal(document.activeElement === levelOf('claude', 'max'), true);
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === levelOf('claude', 'low'), true, 'the levels wrap among themselves');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('claude', 'low'), true, 'nothing opens beside a level');
  // ArrowLeft steps back one level: to the model row, with the models still open.
  press(document.activeElement, 'ArrowLeft');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'ArrowLeft closes the levels');
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true, 'and returns to their model row');
  assert.equal(modelOf('claude', 'claude-opus-5-5').getAttribute('aria-expanded'), 'false');
  assert.equal(flyoutOf('claude').hidden, false, 'the models stay open');
  // A chevron clicked while the keyboard is in the menu takes focus into the levels; levels left
  // open behind the focus (the pointer's row takes it back) close as the keyboard moves on.
  clickChevron(modelOf('claude', 'opusplan'));
  assert.equal(openModel('claude'), 'opusplan');
  assert.equal(document.activeElement === levelOf('claude', 'medium'), true, 'the chevron moved focus into the levels');
  modelOf('claude', 'opusplan').focus();
  assert.equal(effortFlyoutOf('claude').hidden, false, 'focus back on the model row leaves its levels open');
  press(document.activeElement, 'ArrowDown');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'moving to another model closes them');
  assert.equal(openModel('claude'), null);
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true);
  // Right again, down to High, Enter: one pick, three values.
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === levelOf('claude', 'high'), true);
  press(document.activeElement, 'Enter');
  assert.equal(menu() === null, true);
  assert.equal(document.activeElement === trigger(), true, 'focus is back on the (re-rendered) trigger');
  assert.equal($('.agent-picker-label').textContent, 'Claude Code');
  assert.equal(shownModel(), 'claude-opus-5-5', 'the level was picked with its model');
  assert.equal(effortTag().textContent, 'High');
  // Reopened, ArrowRight lands on the checked model — the one the staged agent is saved with —
  // and ArrowRight again on the checked level; Escape steps back out one level at a time.
  press(trigger(), 'ArrowDown');
  assert.equal(document.activeElement === rowOf('claude'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true, 'the checked model');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('claude', 'high'), true, 'the checked level');
  press(document.activeElement, 'Escape');
  assert.equal(effortFlyoutOf('claude').hidden, true, 'the first Escape closes the levels only');
  assert.equal(flyoutOf('claude').hidden, false);
  assert.equal(document.activeElement === modelOf('claude', 'claude-opus-5-5'), true);
  press(document.activeElement, 'Escape');
  assert.ok(menu(), 'the second Escape closes the models only');
  assert.equal(flyoutOf('claude').hidden, true);
  assert.equal(document.activeElement === rowOf('claude'), true);
  press(document.activeElement, 'Home');
  assert.equal(document.activeElement === rowOf(''), true);
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === rowOf('human'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === rowOf('human'), true, 'no flyout beside Human');
  press(document.activeElement, 'End');
  assert.equal(document.activeElement === rowOf('pi'), true);
  press(document.activeElement, 'Escape');
  assert.equal(menu() === null, true, 'the second Escape closes the menu');
  assert.equal(document.activeElement === trigger(), true);
  assert.equal(effortTag().textContent, 'High', 'Escape picks nothing');
  // A Codex level picked by keyboard replaces agent, model and effort: Right to the checked
  // model, Right to that model's levels, then End.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === rowOf('codex'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('codex', 'gpt-6.1-sol'), true);
  press(document.activeElement, 'ArrowRight');
  press(document.activeElement, 'End');
  assert.equal(document.activeElement === levelOf('codex', 'max'), true, 'End jumps to Max');
  press(document.activeElement, ' ');
  assert.equal($('.agent-picker-label').textContent, 'Codex');
  assert.equal(shownModel(), 'gpt-6.1-sol');
  assert.equal(effortTag().textContent, 'Max', 'Space picks like Enter');
  await settle();
  // A board refresh (every loadAndRender()) leaves the open menu and its keyboard focus alone.
  press(trigger(), 'ArrowDown');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('codex', 'gpt-6.1-sol'), true, 'the checked model of the staged agent');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('codex', 'max'), true, 'the checked level');
  const openPicker = $('.agent-picker');
  board.updateBulkActionBar();
  assert.equal($('.agent-picker') === openPicker, true, 'the open picker is not re-rendered');
  assert.equal(document.activeElement === levelOf('codex', 'max'), true, 'focus stays on the level');
  press(document.activeElement, 'ArrowUp');
  press(document.activeElement, 'Enter');
  assert.equal(document.activeElement === trigger(), true);
  assert.equal(effortTag().textContent, 'High');
  board.updateBulkActionBar();
  assert.equal($('.agent-picker') === openPicker, false, 'a closed picker refreshes again');
  assert.equal(effortTag().textContent, 'High');
  press(trigger(), 'ArrowUp');
  assert.equal(document.activeElement === rowOf('pi'), true, 'ArrowUp opens on the last row');
  press(document.activeElement, 'Tab');
  assert.equal(menu() === null, true, 'Tab closes the menu');
  assert.equal(document.activeElement === trigger(), true, 'and leaves from the trigger');
  assert.equal(leaked, 1, 'only Tab travels on past the menu');
  document.removeEventListener('keydown', countLeak);
  assert.deepEqual(staged(), ['agent']);
  assert.equal(writes.length, 0);

  // Apply saves agent, model and effort on every selected task that takes the agent; the locked
  // task keeps all three.
  pickEffort('codex', 'high');
  await settle();
  assert.equal(shownModel(), 'gpt-6.1-sol');
  $('.btn-bulk-apply').click();
  await until(() => document.querySelector('.modal-overlay--over-board .btn-confirm'), 'the locked-task confirm');
  document.querySelector('.modal-overlay--over-board .btn-confirm').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, ['A', 'B', 'D'].map(id => ({ id, patch: { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol', effort: 'high' } })));
  assert.equal(tasks.get('C').effort, undefined, 'the locked task keeps its effort');
  await board.openTaskEditModal('A');
  // (TPT9457) …and the effort beside it.
  const modalEffort = modal().querySelector('.agent-picker[data-name="agentAssignee"] .agent-picker-effort-tag');
  assert.ok(modalEffort?.classList.contains('agent-picker-effort-tag--high'), 'the Task Edit modal reads the effort back');
  board.closeTaskEditModal(true);

  // A model pick with no remembered effort applies Medium to every selected task.
  forgetPicks();
  paint();
  writes.length = 0;
  select('A', 'D');
  pickModel('claude', 'claude-opus-5-5');
  assert.equal(effortTag().textContent, 'Medium');
  assert.ok(effortTag().classList.contains('agent-picker-effort-tag--medium'));
  await settle();
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, ['A', 'D'].map(id => ({ id, patch: { agent_assignee: 'claude', claude_model: 'claude-opus-5-5', claude_design_mode: false, effort: 'medium' } })));
  assert.equal(tasks.get('A').effort, 'medium');

  // A bare agent pick applies the reported default. Reset drops the staged change.
  paint();
  writes.length = 0;
  select('B');
  pickAgent('codex');
  await settle();
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'B', patch: { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol', effort: 'medium' } }], 'the agent pick applies its default effort');
  assert.equal(tasks.get('B').effort, 'medium');
  select('A');
  pickEffort('codex', 'max');
  $('.btn-bulk-reset').click();
  assert.equal(effortTag() === null, true);
  assert.equal($('.agent-picker-label').textContent, 'Change agent…');
  assert.deepEqual(staged(), []);
  pickAgent('codex');
  assert.equal(effortTag().textContent, 'Max', 'Reset drops the staged effort but preserves picker memory');
  $('.btn-bulk-reset').click();
  board.clearBulkSelection();
  console.log('TPT9323_BULK_AGENT_EFFORT_PASS');

  // (TPT9498) The flyouts open pre-loaded with the picks remembered for the project: beside an
  // agent that is not staged the model last picked for it, and under each model the effort last
  // picked for its agent. One click on a model row stages it with that effort and Apply writes
  // it. A bare agent row stages its checked model and effort together.
  forgetPicks();
  paint();
  writes.length = 0;
  for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
  select('A');
  assert.equal(rememberedPicks(), null, 'a first run remembers nothing');
  // Codex › GPT-6-LUNA › High. The level is remembered with its model at the pick, before any Apply.
  pickEffort('codex', 'high', 'gpt-6-luna');
  assert.deepEqual(rememberedPicks(), { codex: { model: 'gpt-6-luna', effort: 'high' } });
  $('.btn-bulk-reset').click();
  assert.deepEqual(staged(), []);
  assert.equal(rememberedPicks().codex.model, 'gpt-6-luna', 'Reset drops the staged change, not what was picked last');
  // Reopened with nothing staged, the picker shows both checks.
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-6-luna', 'the model last picked for Codex');
  assert.ok(modelOf('codex', 'gpt-6-luna').querySelector('.agent-picker-check'));
  assert.equal(checkedLevel('codex'), 'high', 'and the effort last picked for Codex');
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'Claude Code uses the project default');
  assert.equal(checkedLevel('claude'), 'medium');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-6.1-sol'));
  assert.equal(checkedLevel('codex'), 'high', 'Sol shares the effort picked under Luna');
  clickChevron(modelOf('codex', 'gpt-6-luna'));
  assert.equal(checkedLevel('codex'), 'high', 'Luna still checks High');
  assert.equal(levelOf('codex', 'high').classList.contains('active'), true);
  assert.equal(levelRows('codex').filter(el => el.querySelector('.agent-picker-check')).length, 1, 'one check mark, on that level');
  assert.deepEqual(staged(), [], 'looking stages nothing');
  // A different model row stages that model with the same remembered effort.
  modelOf('codex', 'gpt-6.1-sol').click();
  assert.equal(menu(), null);
  assert.equal($('.agent-picker-label').textContent, 'Codex');
  assert.equal(shownModel(), 'gpt-6.1-sol');
  assert.equal(effortTag().textContent, 'High', 'the model row brought the agent effort');
  await settle();
  assert.equal(effortTag().textContent, 'High', 'and keeps it once the fresh defaults arrive');
  assert.equal(writes.length, 0);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'A', patch: { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol', effort: 'high' } }],
    'Apply writes the agent, the model and the remembered effort');

  // A bare agent row stages the remembered model and effort from its flyouts.
  paint();
  writes.length = 0;
  select('B');
  pickAgent('codex');
  await settle();
  assert.equal(shownModel(), 'gpt-6.1-sol', 'an agent row brings the checked model');
  assert.equal(effortTag().textContent, 'High', 'the trigger shows the remembered effort');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol', 'the staged agent checks the model Apply saves');
  assert.equal(checkedLevel('codex'), 'high', 'the flyout and trigger show the staged effort');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-6-luna'));
  assert.equal(checkedLevel('codex'), 'high', 'Luna shares the remembered effort');
  // The staged default model keeps its Low effort when memory is updated elsewhere.
  clickChevron(modelOf('codex', 'gpt-6.1-sol'));
  levelOf('codex', 'low').click();
  assert.equal(shownModel(), 'gpt-6.1-sol');
  assert.equal(effortTag().textContent, 'Low');
  // A pick made elsewhere meanwhile (the Task Edit modal, another window of the project) does
  // not move the staged model's check: the staged effort wins.
  localStorage.setItem(PICKS_KEY, JSON.stringify({ codex: { model: 'gpt-6-luna', effort: 'high' } }));
  board.updateBulkActionBar();
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol', 'the staged model, not the one remembered since');
  assert.equal(checkedLevel('codex'), 'low', 'the staged effort, not the one remembered since');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-6-luna'));
  assert.equal(checkedLevel('codex'), 'high');
  clickChevron(modelOf('codex', 'gpt-5.6-sol'));
  assert.equal(checkedLevel('codex'), 'high', 'the agent effort applies to every other model');
  modelOf('codex', 'gpt-5.6-sol').click();
  assert.equal(shownModel(), 'gpt-5.6-sol');
  assert.equal(effortTag().textContent, 'High', 'the model pick uses the remembered effort');
  assert.deepEqual(rememberedPicks().codex, { model: 'gpt-5.6-sol', effort: 'high' },
    'the model is remembered and the agent effort stays the same');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the bar to close');
  assert.deepEqual(writes, [{ id: 'B', patch: { agent_assignee: 'codex', codex_model: 'gpt-5.6-sol', effort: 'high' } }]);

  paint();
  writes.length = 0;
  select('B');
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-5.6-sol');
  assert.equal(checkedLevel('codex'), 'high');
  rowOf('codex').click();
  assert.equal(shownModel(), 'gpt-5.6-sol');
  assert.equal(effortTag().textContent, 'High');
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'the remembered agent pick applied');
  assert.deepEqual(writes, [{ id: 'B', patch: { agent_assignee: 'codex', codex_model: 'gpt-5.6-sol', effort: 'high' } }]);

  // Keyboard: beside an agent that is not staged, ArrowRight lands on the remembered model and
  // ArrowRight again on its remembered effort, so Enter repeats the last pick.
  forgetPicks();
  select('A');
  pickEffort('codex', 'max', 'gpt-6-luna');
  $('.btn-bulk-reset').click();
  trigger().focus();
  press(trigger(), 'ArrowDown');
  for (let i = 0; i < 3; i++) press(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement === rowOf('codex'), true);
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === modelOf('codex', 'gpt-6-luna'), true, 'the remembered model');
  press(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement === levelOf('codex', 'max'), true, 'its remembered effort');
  press(document.activeElement, 'ArrowLeft');
  press(document.activeElement, 'Enter');
  assert.equal(shownModel(), 'gpt-6-luna');
  assert.equal(effortTag().textContent, 'Max', 'Enter on the model row brings its effort');
  $('.btn-bulk-reset').click();

  // A remembered "Project default" (the Task Edit menu's row) is, in this menu, the model a pick
  // without one saves: the project's default model for the agent.
  localStorage.setItem(PICKS_KEY, JSON.stringify({ claude: { model: '', effort: 'medium' } }));
  board.updateBulkActionBar();
  openMenu();
  assert.equal(checkedModel('claude'), 'claude-opus-5-5', 'CLAUDE_MODEL, the project default');
  assert.equal(checkedLevel('claude'), 'medium');
  closeMenu();
  // An unavailable remembered model falls back to the project's default.
  localStorage.setItem(PICKS_KEY, JSON.stringify({ codex: { model: 'gpt-5.5', efforts: { 'gpt-5.5': 'max' } } }));
  board.updateBulkActionBar();
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol', 'gpt-5.5 is no longer offered');
  clickChevron(rowOf('codex'));
  clickChevron(modelOf('codex', 'gpt-6-luna'));
  assert.equal(checkedLevel('codex'), 'max', 'the migrated effort applies to an available model');
  closeMenu();
  localStorage.setItem(PICKS_KEY, '{"codex":');
  board.updateBulkActionBar();
  openMenu();
  assert.equal(checkedModel('codex'), 'gpt-6.1-sol', 'unreadable memory falls back to the default model');
  assert.equal(checkedLevel('codex'), 'medium', 'unreadable memory falls back to Medium');
  closeMenu();
  pickModel('pi', piRows[0]);
  assert.deepEqual(rememberedPicks(), { pi: { model: piRows[0] } }, 'a Pi row is remembered too, without an effort');
  $('.btn-bulk-reset').click();
  openMenu();
  assert.equal(checkedModel('pi'), piRows[0]);
  closeMenu();
  forgetPicks();
  board.clearBulkSelection();
  console.log('TPT9498_BULK_REMEMBERED_PASS');

  // The Effort caption, levels, trigger tag and hint follow the project language.
  const effortLabels = {
    en: ['Effort', ['Low', 'Medium', 'High', 'Max']],
    uk: ['Рівень міркування', ['Низький', 'Середній', 'Високий', 'Максимальний']],
    zh: ['推理强度', ['低', '中', '高', '最高']],
    es: ['Nivel de razonamiento', ['Bajo', 'Medio', 'Alto', 'Máximo']],
  };
  const agentHints = new Set();
  for (const [lang, [heading, labels]] of Object.entries(effortLabels)) {
    setLocale(lang);
    select('A');
    openMenu();
    for (const agent of ['claude', 'codex']) {
      assert.equal(sectionOf(agent, 'effort').querySelector('.agent-picker-submenu-heading').textContent, heading, `${lang}: caption`);
      assert.equal(sectionOf(agent, 'effort').querySelector('[role="group"]').getAttribute('aria-label'), heading);
      assert.deepEqual(levelRows(agent).map(el => el.textContent), labels, `${lang}: levels`);
    }
    assert.doesNotMatch(menu().outerHTML, /\b(?:bulk|effort|field|badge)\.[a-zA-Z]/, `${lang}: no raw keys in the menu`);
    pickEffort('claude', 'high');
    assert.equal(effortTag().textContent, labels[2], `${lang}: the trigger names the level`);
    assert.ok(effortTag().title.includes(labels[2]));
    const hint = $('#bulk-agent-hint').textContent;
    assert.ok(trigger().title.includes(hint), `${lang}: the hint is the trigger's title`);
    agentHints.add(hint);
    assert.doesNotMatch(bar.outerHTML, /\b(?:bulk|effort|field|badge)\.[a-zA-Z]/, `${lang}: no raw keys in the bar`);
    $('.btn-bulk-reset').click();
    board.clearBulkSelection();
  }
  assert.equal(agentHints.size, 4, 'each locale has its own agent hint');
  setLocale('en');
  console.log('TPT9323_BULK_AGENT_EFFORT_LOCALES_PASS');

  // Permission mode and Cowboy can be applied together; the repaint must use fresh data so
  // every shield changes without a page reload, including an agent-locked task's shield.
  repaintOnApply = true;
  setProjectPermissionMode('auto');
  tasks.get('A').agentPermissionMode = 'plan';
  tasks.get('B').agentPermissionMode = 'auto';
  tasks.get('C').agentPermissionMode = 'bypass';
  paint();
  writes.length = 0;
  select('A', 'B', 'C');
  assert.equal($('.bulk-permission-mode-select').value, '', 'untouched means no change');
  assert.equal($('.bulk-permission-mode-text').getAttribute('for'), 'bulk-permission-mode-select');
  assert.equal(cowboyField().hidden, true, 'a saved Bypass (C) is not a staged one');
  pickPermissionMode('bypass');
  assert.equal(cowboyField().hidden, false, 'staged Bypass brings up Cowboy');
  assert.deepEqual(disabledCowboyOptions(), [], 'with every scope offered');
  pickCowboy('related');
  board.updateBulkActionBar();
  assert.equal($('.bulk-permission-mode-select').value, 'bypass', 'staged mode survives bar refresh');
  assert.equal($('.bulk-cowboy-select').value, 'related', 'so does the scope beside it');
  assert.equal(cowboyField().hidden, false);
  assert.deepEqual(staged(), ['permissionMode', 'cowboyScope']);
  assert.equal(writes.length, 0);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'permission mode plus Cowboy to save');
  assert.deepEqual(writes, ['A', 'B', 'C'].map(id => ({ id, patch: { agent_permission_mode: 'bypass', cowboy_mode: 'related' } })));
  assert.deepEqual(renders.at(-1), { forceFresh: true });
  const shield = id => document.querySelector(`.card[data-id="${id}"] .card-permission-btn`);
  for (const id of ['A', 'B', 'C']) {
    assert.equal(shield(id).dataset.permissionMode, 'bypass');
    assert.ok(shield(id).querySelector('.permission-mode-icon--bypass'));
  }

  // Project Default is a distinct staged clear, not the no-change placeholder. Its effective
  // mode drives the resulting inherited shield; even a Bypass default brings up no Cowboy.
  setProjectPermissionMode('bypass');
  tasks.get('A').agentPermissionMode = 'plan';
  paint();
  writes.length = 0;
  select('A', 'B');
  pickPermissionMode(null);
  assert.equal(cowboyField().hidden, true);
  board.updateBulkActionBar();
  assert.equal($('.bulk-permission-mode-select').value, '__project_default__');
  assert.deepEqual(staged(), ['permissionMode']);
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'Project Default to clear the overrides');
  assert.deepEqual(writes, ['A', 'B'].map(id => ({ id, patch: { agent_permission_mode: null } })));
  for (const id of ['A', 'B']) {
    assert.equal(tasks.get(id).agentPermissionMode, null);
    assert.equal(shield(id).dataset.permissionMode, '');
    assert.equal(shield(id).classList.contains('card-permission-btn--override'), false);
    assert.match(shield(id).getAttribute('aria-label'), /Project Default.*Bypass/);
  }

  // (TPT9322) Moving off Bypass drops the staged scope with the field, so a Plan or Auto batch
  // saves the permission override alone: nothing to refuse, no cowboy_mode in the PATCH.
  for (const mode of ['plan', 'auto']) {
    writes.length = 0;
    for (const toast of document.querySelectorAll('.tt-toast--error')) toast.remove();
    select('A', 'B');
    pickPermissionMode('bypass');
    pickCowboy('project');
    pickPermissionMode(mode);
    assert.equal(cowboyField().hidden, true, `${mode} hides Cowboy`);
    assert.equal($('.bulk-cowboy-select').value, '');
    assert.deepEqual(staged(), ['permissionMode'], `${mode} drops the staged scope`);
    $('.btn-bulk-apply').click();
    await until(() => bar.hidden, `${mode} permissions to save`);
    assert.deepEqual(writes, ['A', 'B'].map(id => ({ id, patch: { agent_permission_mode: mode } })));
    assert.equal(document.querySelector('.tt-toast--error') === null, true, `${mode}: nothing refused`);
    assert.ok(shield('A').querySelector(`.permission-mode-icon--${mode}`));
  }
  select('A');
  pickPermissionMode(null);
  pickPermissionMode('');
  assert.deepEqual(staged(), []);
  assert.equal($('.btn-bulk-apply').disabled, true);
  pickPermissionMode('bypass');
  pickCowboy('related');
  $('.btn-bulk-reset').click();
  assert.equal($('.bulk-permission-mode-select').value, '');
  assert.equal(cowboyField().hidden, true);
  pickPermissionMode(null);
  $('.bulk-clear').click();
  select('A');
  assert.equal($('.bulk-permission-mode-select').value, '');
  assert.equal($('.btn-bulk-apply').disabled, true);
  board.clearBulkSelection();
  repaintOnApply = false;
  tasks.get('A').agentPermissionMode = 'bypass';
  paint();
  console.log('TPT9308_BULK_PERMISSION_MODE_PASS');

  const permissionLabels = {
    en: ['Permission mode', 'Change permission mode…', 'Project Default (Auto mode)', 'Plan mode', 'Auto mode', 'Bypass'],
    uk: ['Режим дозволів', 'Змінити режим дозволів…', 'Типовий для проєкту (Автоматичний режим)', 'Режим планування', 'Автоматичний режим', 'Без підтверджень'],
    zh: ['权限模式', '更改权限模式…', '项目默认值（自动模式）', '计划模式', '自动模式', '免确认模式'],
    es: ['Modo de permisos', 'Cambiar modo de permisos…', 'Predeterminado del proyecto (Modo automático)', 'Modo de planificación', 'Modo automático', 'Sin confirmación'],
  };
  const permissionHints = new Set();
  setProjectPermissionMode('auto');
  for (const [lang, [label, ...options]] of Object.entries(permissionLabels)) {
    setLocale(lang);
    select('A');
    assert.equal($('.bulk-permission-mode-text').textContent, label);
    assert.deepEqual([...$('.bulk-permission-mode-select').options].map(option => option.textContent), options);
    assert.deepEqual([...$('.bulk-permission-mode-select').options].map(option => option.value), ['', '__project_default__', 'plan', 'auto', 'bypass']);
    // (TPT9322) The hint is the select's title and its accessible description.
    const hint = $('.bulk-permission-mode-select').title;
    assert.ok(hint.includes(options.at(-1)), `${lang}: the hint names Bypass`);
    assert.equal($('#bulk-permission-mode-hint').textContent, hint);
    permissionHints.add(hint);
    pickPermissionMode('bypass');
    assert.equal(cowboyField().hidden, false, `${lang}: Bypass brings up Cowboy`);
    assert.doesNotMatch(bar.outerHTML, /(?:bulk|permissionMode|field)\.[a-zA-Z]/, `${lang}: no raw keys`);
    board.clearBulkSelection();
  }
  assert.equal(permissionHints.size, 4, 'each locale has its own Permission mode hint');
  setProjectPermissionMode('bypass');
  setLocale('en');
  console.log('TPT9308_BULK_PERMISSION_MODE_LOCALES_PASS');

  // Both locales render every bar string from its own table — no raw keys, no English
  // fallback in Ukrainian.
  const expected = {
    en: { apply: 'Apply', reset: 'Reset', design: 'Design mode', agent: 'Change agent…' },
    uk: { apply: 'Застосувати', reset: 'Скинути', design: 'Режим дизайну', agent: 'Змінити агента…' },
  };
  const titles = {};
  for (const lang of ['en', 'uk']) {
    setLocale(lang);
    select('A');
    assert.equal($('.agent-picker-label').textContent, expected[lang].agent);
    pickAgent('claude');
    assert.equal($('.btn-bulk-apply').textContent, expected[lang].apply);
    assert.equal($('.btn-bulk-reset').textContent, expected[lang].reset);
    assert.equal($('.bulk-design-mode-text').textContent, expected[lang].design);
    titles[lang] = [$('.btn-bulk-apply'), $('.btn-bulk-reset'), designMode(), $('.btn-bulk-start')].map(el => el.title);
    for (const title of titles[lang]) assert.ok(title, `${lang}: every bar control has a title`);
    assert.doesNotMatch(bar.outerHTML, /\bbulk\.[a-zA-Z]/, `${lang}: no untranslated bulk.* key`);
    if (lang === 'uk') {
      for (const [key, en] of Object.entries(expected.en)) assert.notEqual(expected.uk[key], en, `uk ${key} is translated`);
      titles.uk.forEach((title, i) => assert.notEqual(title, titles.en[i], `uk title ${i} is not the English fallback`));
    }
    $('.btn-bulk-reset').click();
    board.clearBulkSelection();
  }
  setLocale('en');
  console.log('TPT9159_BULK_LOCALES_PASS');

  const cowboyLabels = {
    en: ['Change Cowboy mode…', 'Disabled', 'Related Tasks Only', 'Whole Project'],
    uk: ['Змінити ковбойський режим…', 'Вимкнено', 'Лише пов’язані завдання', 'Увесь проєкт'],
    zh: ['更改牛仔模式…', '已禁用', '仅关联任务', '整个项目'],
    es: ['Cambiar modo vaquero…', 'Desactivado', 'Solo tareas relacionadas', 'Todo el proyecto'],
  };
  const hints = new Set();
  for (const [lang, labels] of Object.entries(cowboyLabels)) {
    setLocale(lang);
    select('A');
    assert.deepEqual([...$('.bulk-cowboy-select').options].map(option => option.textContent), labels);
    assert.deepEqual([...$('.bulk-cowboy-select').options].map(option => option.value), ['', 'disabled', 'related', 'project']);
    hints.add($('.bulk-cowboy-select').title);
    assert.equal($('#bulk-cowboy-hint').textContent, $('.bulk-cowboy-select').title);
    pickPermissionMode('bypass');
    pickCowboy('related');
    board.updateBulkActionBar();
    assert.equal($('.bulk-cowboy-select').value, 'related');
    assert.doesNotMatch(bar.outerHTML, /(?:bulk|cowboyMode|field)\.[a-zA-Z]/);
    board.clearBulkSelection();
  }
  assert.equal(hints.size, 4, 'each locale has its own hint');
  setLocale('en');
  console.log('TPT9209_BULK_COWBOY_LOCALES_PASS');

  // (TPT9212, TPT9456) The Model caption of every agent's flyout follows the project language,
  // and the trigger names the picked model in each.
  const modelCaptions = { en: 'Model', uk: 'Модель', zh: '模型', es: 'Modelo' };
  for (const [lang, caption] of Object.entries(modelCaptions)) {
    setLocale(lang);
    select('A');
    openMenu();
    for (const agent of ['claude', 'codex', 'pi']) {
      assert.equal(sectionOf(agent, 'model').querySelector('.agent-picker-submenu-heading').textContent, caption, `${lang} ${agent}: Model caption`);
      assert.equal(sectionOf(agent, 'model').querySelector('[role="group"]').getAttribute('aria-label'), caption, `${lang} ${agent}: the group's name`);
    }
    closeMenu();
    pickModel('codex', 'gpt-6-luna');
    assert.equal(modelTag().textContent, 'GPT-6-LUNA', `${lang}: the trigger names the model`);
    assert.doesNotMatch(bar.outerHTML, /\bbulk\.[a-zA-Z]/, `${lang}: no untranslated bulk.* key`);
    $('.btn-bulk-reset').click();
    board.clearBulkSelection();
  }
  setLocale('en');
  console.log('TPT9212_BULK_MODEL_LOCALES_PASS');

  // A bare agent change must save what the trigger shows, including defaults
  // outside the public catalog and native efforts outside the writable enum.
  forgetPicks();
  stub.config = {};
  for (const [agent, model, native, shown, stored] of [
    ['claude', 'claude-sonnet-5-5', 'high', 'High', 'high'],
    ['codex', 'private/coder', 'xhigh', 'Max', 'max'],
    ['codex', 'private/coder', 'max', 'Default (max)', null],
  ]) {
    stub.agentModels.agents[agent].defaults = { model, effort: native };
    writes.length = 0;
    tasks.get('A').effort = 'low';
    paint();
    select('A');
    await until(() => bareModel(agent) === model
      && $(`.agent-picker-option[data-value="${agent}"]`).dataset.checkedEffort === (stored ?? 'inherit'),
    'CLI defaults checked in the menu');
    pickAgent(agent);
    await until(() => shownModel() === model && effortTag()?.textContent === shown, 'CLI defaults in the bulk trigger');
    $('.btn-bulk-apply').click();
    await until(() => bar.hidden, 'bulk defaults applied');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].patch[`${agent}_model`], model);
    assert.equal(writes[0].patch.effort, stored);
    const row = task('TIP123', { agentAssignee: agent });
    const host = document.createElement('div');
    host.innerHTML = cards.renderCard(row);
    const title = host.querySelector('.agent-badge').title;
    assert.ok(title.includes(model), title);
    assert.ok(title.toLowerCase().includes(`effort: ${native}`), title);
  }

  const astra = 'gpt-6.2-astra';
  stub.agentModels.agents.codex.models.push({ id: astra, label: 'GPT Astra' });
  Object.assign(tasks.get('A'), { agentAssignee: 'codex', codexModel: astra, effort: 'max', agentPermissionMode: 'auto' });
  tasks.get('B').agentPermissionMode = null;
  paint();
  select('A');
  await until(() => $(`.agent-picker-model[data-model="${astra}"]`), 'Astra in the agent picker');
  const noticeTitle = () => document.querySelector('.frontier-effort-modal h2')?.textContent;
  const acknowledge = button => document.querySelector(`.frontier-effort-modal .btn-${button}`).click();
  pickEffort('codex', 'max', astra);
  assert.equal(noticeTitle(), t('frontierEffort.title'), 'task Auto overrides project Bypass');
  acknowledge('cancel');
  pickPermissionMode('bypass');
  assert.equal(noticeTitle(), t('frontierBypass.title'), 'staged agent and permission are used together');
  acknowledge('confirm');
  assert.equal(effortTag().textContent, 'Max');
  board.clearBulkSelection();

  select('A', 'B');
  pickEffort('codex', 'max', astra);
  assert.equal(document.querySelectorAll('.frontier-effort-modal').length, 1);
  assert.equal(noticeTitle(), t('frontierBypass.title'), 'one task inherits project Bypass');
  acknowledge('confirm');
  await until(() => effortTag()?.textContent === 'High', 'High staged from the Bypass notice');
  board.clearBulkSelection();

  select('A');
  pickPermissionMode(null);
  assert.equal(noticeTitle(), t('frontierBypass.title'), 'permission-only edit uses the saved Astra pick');
  acknowledge('confirm');
  writes.length = 0;
  $('.btn-bulk-apply').click();
  await until(() => bar.hidden, 'permission-only Bypass applied');
  assert.deepEqual(writes, [{ id: 'A', patch: { agent_permission_mode: null } }]);
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await window.happyDOM.abort();
  rmSync(temporary, { recursive: true, force: true });
  process.exit(exitCode);
}
