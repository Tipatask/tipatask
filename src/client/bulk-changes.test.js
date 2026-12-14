import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hasBulkChanges, stagedBulkFields, stageBulkField, stageBulkAgent, stageBulkModel, stageBulkEffort, stageBulkDesignMode, resolveBulkAgentModel,
  stageBulkMenuPick, bulkPatchBody, bulkCowboyBlockedTaskIds, agentHasEffort, BULK_MODEL_FIELDS, BULK_EFFORT_AGENTS,
  splitBulkEditable, bulkApplyWrites, bulkAgentChecks, stageBulkDependencies,
} from './bulk-changes.js';
import { CODEX_MODELS, CLAUDE_MODELS, EFFORT_LEVELS, normalizeAgentModels } from './constants.js';

// (TPT9159) The bulk bar's staged-edit record and the PATCH body Apply builds from it.

test('an empty record has nothing to apply', () => {
  assert.equal(hasBulkChanges({}), false);
  assert.equal(hasBulkChanges(null), false);
  assert.deepEqual(stagedBulkFields({}), []);
  assert.deepEqual(bulkPatchBody({}, {}), {});
});

test('dependency picks stage unique keys in order and an empty pick unstages them', () => {
  const keys = ['B', 'A', 'B'];
  const changes = stageBulkDependencies({}, keys);
  assert.deepEqual(changes, { dependencies: ['B', 'A'] });
  assert.deepEqual(keys, ['B', 'A', 'B']);
  assert.equal(hasBulkChanges(changes), true);
  assert.deepEqual(stagedBulkFields(changes), ['dependencies']);

  for (const empty of [[], undefined, null, '']) {
    const unstaged = stageBulkDependencies(changes, empty);
    assert.deepEqual(unstaged, {});
    assert.equal(hasBulkChanges(unstaged), false);
    assert.deepEqual(stagedBulkFields(unstaged), []);
  }
  const withStatus = { ...changes, status: 'on_fire' };
  assert.deepEqual(stageBulkDependencies(withStatus, []), { status: 'on_fire' });
  assert.deepEqual(stagedBulkFields(withStatus), ['status', 'dependencies']);
});

test('permission mode stages independently, clears with Project Default, and leaves untouched PATCHes alone', () => {
  const original = { status: 'on_fire' };
  assert.deepEqual(bulkPatchBody(original), { status: 'on_fire' });
  for (const permissionMode of [null, 'plan', 'auto', 'bypass']) {
    const changes = stageBulkField(original, 'permissionMode', permissionMode);
    assert.equal(hasBulkChanges({ permissionMode }), true);
    assert.deepEqual(stagedBulkFields(changes), ['status', 'permissionMode']);
    assert.deepEqual(bulkPatchBody(changes, { reassign: false }), { status: 'on_fire', agent_permission_mode: permissionMode },
      'permission overrides also apply to agent-locked tasks');
    assert.deepEqual(stageBulkField(changes, 'permissionMode', ''), original);
    assert.deepEqual(stageBulkField(changes, 'permissionMode', undefined), original);
  }
  assert.deepEqual(original, { status: 'on_fire' });
});

test('staged Bypass permits either Cowboy scope in the same PATCH regardless of saved overrides', () => {
  const tasks = [{ id: 'plan', agentPermissionMode: 'plan' }, { id: 'auto', agent_permission_mode: 'auto' }, { id: 'unset' }];
  for (const cowboyScope of ['related', 'project']) {
    const changes = { permissionMode: 'bypass', cowboyScope };
    assert.deepEqual(bulkCowboyBlockedTaskIds(changes, tasks, 'plan'), []);
    assert.deepEqual(bulkPatchBody(changes), { agent_permission_mode: 'bypass', cowboy_mode: cowboyScope });
  }
});

test('staged Plan or Auto blocks Cowboy even for saved and inherited Bypass tasks', () => {
  const tasks = [{ id: 'bypass', agentPermissionMode: 'bypass' }, { id: 'raw', agent_permission_mode: 'bypass' }, { id: 'inherited' }];
  for (const permissionMode of ['plan', 'auto']) {
    for (const cowboyScope of ['related', 'project']) {
      assert.deepEqual(bulkCowboyBlockedTaskIds({ permissionMode, cowboyScope }, tasks, 'bypass'), ['bypass', 'raw', 'inherited']);
    }
    assert.deepEqual(bulkCowboyBlockedTaskIds({ permissionMode, cowboyScope: 'disabled' }, tasks, 'bypass'), []);
  }
});

test('staged Project Default resolves the project mode instead of either saved override shape', () => {
  const tasks = [{ id: 'camel', agentPermissionMode: 'auto' }, { id: 'raw', agent_permission_mode: 'plan' }];
  for (const cowboyScope of ['related', 'project']) {
    assert.deepEqual(bulkCowboyBlockedTaskIds({ permissionMode: null, cowboyScope }, tasks, 'bypass'), []);
    for (const projectDefault of ['plan', 'auto', null]) {
      assert.deepEqual(bulkCowboyBlockedTaskIds({ permissionMode: null, cowboyScope }, tasks, projectDefault), ['camel', 'raw']);
    }
  }
});

test('stageBulkField stages a value and unstages it on an empty one', () => {
  let changes = stageBulkField({}, 'status', 'completed');
  assert.deepEqual(changes, { status: 'completed' });
  changes = stageBulkField(changes, 'assignee', 7, { assigneeName: 'Dana' });
  assert.deepEqual(stagedBulkFields(changes), ['status', 'assignee']);
  changes = stageBulkField(changes, 'status', '');
  changes = stageBulkField(changes, 'assignee', undefined, { assigneeName: '' });
  assert.deepEqual(changes, {});
});

test('Design mode lives only beside a staged Claude and is cleared by another agent', () => {
  let changes = stageBulkAgent({}, 'claude');
  assert.equal(changes.claudeDesignMode, false);
  changes = stageBulkDesignMode(changes, true);
  assert.equal(changes.claudeDesignMode, true);
  assert.equal(stageBulkAgent(changes, 'claude').claudeDesignMode, true, 'picking Claude again keeps it');
  changes = stageBulkAgent(changes, 'codex');
  assert.equal('claudeDesignMode' in changes, false);
  assert.deepEqual(stageBulkDesignMode(changes, true), changes, 'no Design mode without Claude');
  assert.equal(stageBulkAgent(changes, 'claude').claudeDesignMode, false);
  assert.deepEqual(stageBulkAgent(changes, ''), {});
});

test('a Pi row id rides with the Pi agent only', () => {
  assert.deepEqual(stageBulkAgent({}, 'pi', 'openrouter/qwen'), { agent: 'pi', model: 'openrouter/qwen' });
  assert.deepEqual(stageBulkAgent({ agent: 'pi', model: 'x' }, 'codex'), { agent: 'codex' });
  assert.deepEqual(bulkPatchBody({ agent: 'pi', model: 'x' }), { agent_assignee: 'pi', pi_model: 'x' });
  assert.deepEqual(bulkPatchBody({ agent: 'pi' }), { agent_assignee: 'pi' });
});

// (TPT9212) The bulk Model select: which model a staged agent is saved with.

// The live Codex catalog as GET /api/agent-models serves it (model-registry.js parseCodexCatalog():
// listed models only, top priority flagged isLatest), here without gpt-5.5, which the CLI dropped.
const liveCodex = normalizeAgentModels('codex', { models: [
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', isLatest: true },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', isLatest: false },
  { id: 'gpt-5.6-sol', label: 'gpt-5.6-sol', isLatest: false },
] });

test('a fresh project assigning Codex saves the recommended live model, never an unavailable gpt-5.5', () => {
  // A new project has no CODEX_MODEL, so the Codex CLI would otherwise run the model its own
  // config names — inherited from ~/.codex/config.toml, possibly gpt-5.5.
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, configuredDefault: '' }), 'gpt-6.1-sol');
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, configuredDefault: 'gpt-5.5' }), 'gpt-6.1-sol',
    'a configured default the agent no longer offers is skipped');
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, picked: 'gpt-5.5', configuredDefault: 'gpt-5.5' }), 'gpt-6.1-sol',
    'so is a pick the agent no longer offers');
  // Before the registry answers, the static list stands in; its first entry is the default.
  assert.ok(CODEX_MODELS.some(m => m.value === 'gpt-5.5'), 'the static fallback still lists gpt-5.5');
  assert.equal(resolveBulkAgentModel('codex', { models: CODEX_MODELS, configuredDefault: '' }), CODEX_MODELS[0].value);
  assert.notEqual(CODEX_MODELS[0].value, 'gpt-5.5');
  const body = bulkPatchBody({ agent: 'codex' }, { model: resolveBulkAgentModel('codex', { models: liveCodex, configuredDefault: '' }) });
  assert.deepEqual(body, { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol' });
});

test('resolveBulkAgentModel prefers the pick, then a valid project default, then the recommended model', () => {
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, picked: 'gpt-6-luna', configuredDefault: 'gpt-5.6-sol' }), 'gpt-6-luna');
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, configuredDefault: 'gpt-5.6-sol' }), 'gpt-5.6-sol');
  assert.equal(resolveBulkAgentModel('codex', { models: liveCodex, picked: '', configuredDefault: ' gpt-6-luna ' }), 'gpt-6-luna');
  // Claude: an unset project default is 'opusplan', the model its launches fall back to.
  assert.equal(resolveBulkAgentModel('claude', { models: CLAUDE_MODELS, configuredDefault: 'opusplan' }), 'opusplan');
  assert.equal(resolveBulkAgentModel('claude', { models: CLAUDE_MODELS, configuredDefault: 'claude-sonnet-4-6' }), 'claude-sonnet-4-6');
  // The first isLatest entry is the recommendation, not necessarily the first entry.
  assert.equal(resolveBulkAgentModel('codex', { models: [{ value: 'old' }, { value: 'new', isLatest: true }] }), 'new');
  // Pi lists its task-capable rows as plain ids; its default is the first row.
  const rows = ['openrouter/qwen/qwen3', 'openrouter/deepseek/r1'];
  assert.equal(resolveBulkAgentModel('pi', { models: rows, configuredDefault: rows[0] }), null);
  assert.equal(resolveBulkAgentModel('pi', { models: rows, picked: rows[1], configuredDefault: rows[0] }), rows[1]);
});

test('resolveBulkAgentModel answers null when the agent has no models to offer', () => {
  assert.equal(resolveBulkAgentModel('human', { models: liveCodex, configuredDefault: 'gpt-6.1-sol' }), null);
  assert.equal(resolveBulkAgentModel('', { models: liveCodex }), null);
  assert.equal(resolveBulkAgentModel(undefined), null);
  for (const inherited of ['constructor', '__proto__', 'toString']) {
    assert.equal(resolveBulkAgentModel(inherited, { models: liveCodex }), null, `${inherited} is no agent`);
  }
  assert.equal(resolveBulkAgentModel('pi', { models: [], configuredDefault: '' }), null, 'Pi rows not known yet');
  assert.equal(resolveBulkAgentModel('codex', { models: null }), null);
  assert.deepEqual(Object.keys(BULK_MODEL_FIELDS), ['claude', 'codex', 'pi']);
});

test('a Model pick belongs to its agent: kept on the same agent, dropped by another agent or none', () => {
  let changes = stageBulkAgent({}, 'codex');
  assert.deepEqual(changes, { agent: 'codex' });
  changes = stageBulkModel(changes, 'gpt-6-luna');
  assert.deepEqual(changes, { agent: 'codex', model: 'gpt-6-luna' });
  assert.deepEqual(stageBulkAgent(changes, 'codex'), changes, 'picking Codex again keeps the pick');
  assert.deepEqual(stageBulkAgent(changes, 'claude'), { agent: 'claude', claudeDesignMode: false }, 'another agent drops it');
  assert.deepEqual(stageBulkAgent(changes, ''), {});
  assert.deepEqual(stageBulkAgent(changes, 'human', 'gpt-6-luna'), { agent: 'human' }, 'Human never carries a model');
  assert.deepEqual(stageBulkModel(changes, ''), { agent: 'codex' }, 'an empty pick goes back to the default');
  assert.deepEqual(stageBulkModel({ status: 'on_fire' }, 'gpt-6-luna'), { status: 'on_fire' }, 'no model without an agent');
  assert.deepEqual(stageBulkModel({ agent: 'human' }, 'gpt-6-luna'), { agent: 'human' });
  assert.equal(hasBulkChanges({ agent: 'codex', model: 'gpt-6-luna' }), true);
  assert.deepEqual(stagedBulkFields({ agent: 'codex', model: 'gpt-6-luna' }), ['agent'], 'the model is part of the agent change');
});

test('bulkPatchBody saves the model in the staged agent\'s own field, only with the agent', () => {
  assert.deepEqual(bulkPatchBody({ agent: 'claude', claudeDesignMode: false }, { model: 'claude-opus-5' }),
    { agent_assignee: 'claude', claude_model: 'claude-opus-5', claude_design_mode: false });
  assert.deepEqual(bulkPatchBody({ agent: 'codex', model: 'gpt-6-luna' }), { agent_assignee: 'codex', codex_model: 'gpt-6-luna' });
  assert.deepEqual(bulkPatchBody({ agent: 'codex', model: 'gpt-6-luna' }, { model: 'gpt-6.1-sol' }),
    { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol' }, 'the resolved model Apply passes wins');
  assert.deepEqual(bulkPatchBody({ agent: 'pi' }, { model: 'openrouter/qwen/qwen3' }), { agent_assignee: 'pi', pi_model: 'openrouter/qwen/qwen3' });
  assert.deepEqual(bulkPatchBody({ agent: 'codex' }, { model: null }), { agent_assignee: 'codex' }, 'no model to save');
  assert.deepEqual(bulkPatchBody({ agent: 'human' }, { model: 'gpt-6.1-sol' }), { agent_assignee: 'human' });
  assert.deepEqual(bulkPatchBody({ status: 'completed', agent: 'codex' }, { reassign: false, model: 'gpt-6.1-sol' }), { status: 'completed' },
    'a locked task keeps its agent and model');
});

// (TPT9323) The Effort flyout beside Claude Code and Codex in the bulk agent picker: one pick
// stages the agent and its effort, saved in tasks.effort like the Task Edit modal's Effort row.

test('stageBulkEffort stages a level beside a staged Claude or Codex', () => {
  assert.deepEqual(BULK_EFFORT_AGENTS, ['claude', 'codex', 'pi']);
  assert.deepEqual(EFFORT_LEVELS, ['low', 'medium', 'high', 'max'], 'the Task Edit modal levels');
  for (const agent of BULK_EFFORT_AGENTS) {
    assert.equal(agentHasEffort(agent), true);
    const withAgent = stageBulkAgent({ status: 'on_fire' }, agent);
    for (const level of EFFORT_LEVELS) assert.equal(stageBulkEffort(withAgent, level).effort, level, `${agent} ${level}`);
    assert.equal(stageBulkEffort(withAgent, ' HIGH ').effort, 'high', 'normalized like the API');
    for (const unstage of ['', undefined, null]) {
      assert.deepEqual(stageBulkEffort(stageBulkEffort(withAgent, 'max'), unstage), withAgent, 'an empty value removes the pick');
    }
    assert.deepEqual(stageBulkEffort(stageBulkEffort(withAgent, 'low'), 'extreme'), { ...withAgent, effort: 'low' }, 'an unknown level stages nothing');
    assert.deepEqual(stageBulkEffort(withAgent, 3), withAgent);
    assert.deepEqual(stagedBulkFields(stageBulkEffort(withAgent, 'max')), ['status', 'agent'], 'the effort is part of the agent change');
  }
  for (const agent of ['human', '', undefined, 'constructor', 'toString']) assert.equal(agentHasEffort(agent), false, `${agent} has no effort`);
});

test('stageBulkEffort stages nothing without a staged Claude or Codex', () => {
  for (const changes of [{}, { status: 'on_fire' }, { agent: 'human' }]) {
    const next = stageBulkEffort(changes, 'high');
    assert.deepEqual(next, changes);
    assert.notEqual(next, changes, 'still a new record');
  }
  assert.deepEqual(stageBulkEffort({ agent: 'pi', effort: 'high' }, 'max'), { agent: 'pi', effort: 'max' });
  assert.equal(hasBulkChanges(stageBulkEffort({}, 'max')), false);
});

test('an Effort pick belongs to its agent: kept on the same agent, dropped by another agent, Human or none', () => {
  const claudeHigh = stageBulkEffort(stageBulkAgent({}, 'claude'), 'high');
  assert.deepEqual(claudeHigh, { agent: 'claude', claudeDesignMode: false, effort: 'high' });
  assert.deepEqual(stageBulkAgent(claudeHigh, 'claude'), claudeHigh, 'picking the Claude row again keeps the effort');
  assert.deepEqual(stageBulkAgent(claudeHigh, 'codex'), { agent: 'codex' }, 'Codex drops the Claude effort');
  assert.deepEqual(stageBulkAgent(claudeHigh, 'human'), { agent: 'human' });
  assert.deepEqual(stageBulkAgent(claudeHigh, 'pi', 'openrouter/qwen'), { agent: 'pi', model: 'openrouter/qwen' });
  assert.deepEqual(stageBulkAgent(claudeHigh, ''), {});
  // A flyout pick re-stages the agent, then its effort: the new level replaces the old one, and
  // the agent's Model pick and Design mode stay.
  const picked = stageBulkEffort(stageBulkAgent({ ...claudeHigh, model: 'claude-opus-5-5', claudeDesignMode: true }, 'claude'), 'max');
  assert.deepEqual(picked, { agent: 'claude', model: 'claude-opus-5-5', claudeDesignMode: true, effort: 'max' });
  // Picking another agent's level switches both at once.
  assert.deepEqual(stageBulkEffort(stageBulkAgent(picked, 'codex'), 'low'), { agent: 'codex', effort: 'low' });
  assert.deepEqual(claudeHigh, { agent: 'claude', claudeDesignMode: false, effort: 'high' }, 'records are never changed in place');
});

test('bulkPatchBody saves the staged effort with the agent only', () => {
  assert.deepEqual(bulkPatchBody({ agent: 'codex', effort: 'max' }, { model: 'gpt-6.1-sol' }),
    { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol', effort: 'max' });
  assert.deepEqual(bulkPatchBody({ agent: 'claude', claudeDesignMode: true, effort: 'low' }, { model: 'opusplan' }),
    { agent_assignee: 'claude', claude_model: 'opusplan', claude_design_mode: true, effort: 'low' });
  assert.deepEqual(bulkPatchBody({ agent: 'claude', claudeDesignMode: false, effort: null }),
    { agent_assignee: 'claude', claude_design_mode: false }, 'a missing level leaves the saved effort alone');
  assert.deepEqual(bulkPatchBody({ agent: 'codex' }, { model: 'gpt-6.1-sol' }), { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol' },
    'no staged effort: every task keeps its own');
  assert.deepEqual(bulkPatchBody({ status: 'completed', agent: 'codex', effort: 'high' }, { reassign: false, model: 'gpt-6.1-sol' }), { status: 'completed' },
    'a locked task keeps its agent, model and effort');
  // A record stageBulkEffort() would not build never writes an effort.
  assert.deepEqual(bulkPatchBody({ agent: 'pi', effort: 'high' }, { model: 'openrouter/qwen' }), { agent_assignee: 'pi', pi_model: 'openrouter/qwen', effort: 'high' });
  assert.deepEqual(bulkPatchBody({ agent: 'human', effort: 'high' }), { agent_assignee: 'human' });
  assert.deepEqual(bulkPatchBody({ agent: 'codex', effort: 'extreme' }), { agent_assignee: 'codex' });
  assert.deepEqual(bulkPatchBody({ status: 'on_fire', effort: 'high' }), { status: 'on_fire' }, 'no effort without an agent');
});

// (TPT9456) The agent menu's flyouts list every model of the row's agent by name, with the
// Effort levels below for Claude Code and Codex: one pick stages the agent with its model or its
// level, and Apply saves all three.

test('stageBulkModel trims the picked id and stages only a real one beside an agent with models', () => {
  const codex = stageBulkAgent({}, 'codex');
  assert.deepEqual(stageBulkModel(codex, ' gpt-6-luna '), { agent: 'codex', model: 'gpt-6-luna' });
  for (const empty of ['', '   ', null, undefined, 7, {}]) {
    assert.deepEqual(stageBulkModel({ ...codex, model: 'gpt-6-luna' }, empty), codex, `${String(empty)} removes the pick`);
  }
  assert.deepEqual(stageBulkModel(stageBulkEffort(codex, 'high'), 'gpt-6-luna'), { agent: 'codex', effort: 'high', model: 'gpt-6-luna' },
    'a model pick leaves the staged effort alone');
});

test('stageBulkMenuPick: a row stages the agent alone, a Model row adds its model, an Effort level its level', () => {
  assert.deepEqual(stageBulkMenuPick({}, 'claude'), { agent: 'claude', claudeDesignMode: false });
  assert.deepEqual(stageBulkMenuPick({}, 'claude', { model: 'claude-opus-5' }), { agent: 'claude', claudeDesignMode: false, model: 'claude-opus-5' });
  assert.deepEqual(stageBulkMenuPick({}, 'codex', { effort: 'max' }), { agent: 'codex', effort: 'max' });
  assert.deepEqual(stageBulkMenuPick({}, 'codex', { effort: null }), { agent: 'codex' });
  // Each Pi row is a Model row of the Pi flyout.
  const rows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1'];
  for (const row of rows) assert.deepEqual(stageBulkMenuPick({}, 'pi', { model: row }), { agent: 'pi', model: row });
  assert.deepEqual(stageBulkMenuPick({}, 'pi', { model: rows[1], effort: 'high' }), { agent: 'pi', model: rows[1], effort: 'high' });
  assert.deepEqual(stageBulkMenuPick({ status: 'on_fire' }, 'human', { model: 'gpt-6-luna', effort: 'high' }), { status: 'on_fire', agent: 'human' });
  assert.deepEqual(stageBulkMenuPick({ agent: 'codex', model: 'gpt-6-luna', effort: 'low' }, ''), {}, '"Change agent…" drops all three');
});

test('picks in the staged agent\'s own flyout add up; another agent\'s flyout starts it afresh', () => {
  let changes = stageBulkMenuPick({ status: 'on_fire' }, 'claude', { model: 'claude-sonnet-5' });
  changes = stageBulkMenuPick(changes, 'claude', { effort: 'high' });
  assert.deepEqual(changes, { status: 'on_fire', agent: 'claude', claudeDesignMode: false, model: 'claude-sonnet-5', effort: 'high' },
    'an effort pick keeps the model pick');
  changes = stageBulkMenuPick(stageBulkDesignMode(changes, true), 'claude', { model: 'claude-opus-5' });
  assert.deepEqual(changes, { status: 'on_fire', agent: 'claude', claudeDesignMode: true, model: 'claude-opus-5', effort: 'high' },
    'a model pick keeps the effort and Design mode');
  assert.deepEqual(stageBulkMenuPick(changes, 'claude'), changes, 'the bare row keeps both');
  assert.deepEqual(stageBulkMenuPick(changes, 'codex', { model: 'gpt-6-luna' }), { status: 'on_fire', agent: 'codex', model: 'gpt-6-luna' },
    'another agent drops the Claude effort and Design mode');
  assert.deepEqual(stageBulkMenuPick(changes, 'codex', { effort: 'low' }), { status: 'on_fire', agent: 'codex', effort: 'low' },
    'and the Claude model');
  assert.deepEqual(stageBulkMenuPick(changes, 'pi', { model: 'openrouter/qwen/qwen3-coder' }), { status: 'on_fire', agent: 'pi', model: 'openrouter/qwen/qwen3-coder' });
});

test('Apply writes one PATCH per task carrying the agent, its picked model and its effort', () => {
  const claudeModels = normalizeAgentModels('claude', { models: [
    { id: 'claude-opus-5', isLatest: true }, { id: 'claude-sonnet-5' }, { id: 'opusplan' },
  ] });
  const tasks = [{ id: 'A' }, { id: 'B', canEdit: true }, { id: 'C' }, { id: 'D', canEdit: false }];
  const reassignable = new Set(['A', 'B', 'D']); // C is in progress: it keeps its agent
  let changes = stageBulkMenuPick({ status: 'on_fire' }, 'claude', { model: 'claude-sonnet-5' });
  changes = stageBulkMenuPick(changes, 'claude', { effort: 'high' });
  const model = resolveBulkAgentModel('claude', { picked: changes.model, models: claudeModels, configuredDefault: 'opusplan' });
  assert.equal(model, 'claude-sonnet-5', 'the picked model wins over the project default');
  const full = { status: 'on_fire', agent_assignee: 'claude', claude_model: 'claude-sonnet-5', effort: 'high', claude_design_mode: false };
  assert.deepEqual(bulkApplyWrites(changes, tasks, { reassignable, model }), {
    writes: [{ id: 'A', body: full }, { id: 'B', body: full }, { id: 'C', body: { status: 'on_fire' } }],
    skipped: ['D'],
  });
  // A Pi row and a Codex model ride in their agent's own field, next to the agent.
  const piRows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1'];
  const pi = stageBulkMenuPick({}, 'pi', { model: piRows[1], effort: 'max' });
  assert.deepEqual(bulkApplyWrites(pi, [{ id: 'A' }], { model: resolveBulkAgentModel('pi', { picked: pi.model, models: piRows, configuredDefault: piRows[0] }) }),
    { writes: [{ id: 'A', body: { agent_assignee: 'pi', pi_model: piRows[1], effort: 'max' } }], skipped: [] });
  const codex = stageBulkMenuPick({}, 'codex', { model: 'gpt-6-luna', effort: 'medium' });
  assert.deepEqual(bulkApplyWrites(codex, [{ id: 'A' }], { model: resolveBulkAgentModel('codex', { picked: codex.model, models: liveCodex }) }),
    { writes: [{ id: 'A', body: { agent_assignee: 'codex', codex_model: 'gpt-6-luna', effort: 'medium' } }], skipped: [] },
    'Apply writes Medium alongside the model');
});

// (TPT9498) The checks of the bulk agent menu's flyouts, and the model row that is staged with
// the effort it checks.
const bulkCodex = { models: [{ value: 'gpt-6.1-sol', isLatest: true }, { value: 'gpt-6-luna' }, { value: 'gpt-5.6-sol' }], configuredDefault: '' };
const bulkClaude = { models: ['opusplan', 'claude-opus-5-5', 'claude-sonnet-5-5'], configuredDefault: 'claude-opus-5-5', defaults: { effort: 'medium' } };

test('bulkAgentChecks: nothing staged checks the model last picked for an agent and the agent\'s effort under every model', () => {
  assert.deepEqual(bulkAgentChecks({}, 'codex', bulkCodex).pick, { model: 'gpt-6.1-sol', effort: undefined }, 'the recommended model with no reported defaults or remembered picks');
  const remembered = { model: 'gpt-6-luna', effort: 'high' };
  const checks = bulkAgentChecks({}, 'codex', { ...bulkCodex, remembered });
  assert.deepEqual(checks.pick, { model: 'gpt-6-luna', effort: 'high' },
    'the model picked last, the agent\'s effort across the available models');
  assert.equal(checks.modelPicks['gpt-6-luna'], checks.pick);
  assert.deepEqual(checks.modelPicks['gpt-6.1-sol'], { model: 'gpt-6.1-sol', effort: 'high' });
  // Another agent staged makes no difference to this one.
  assert.deepEqual(bulkAgentChecks({ agent: 'claude', model: 'opusplan', effort: 'max' }, 'codex', { ...bulkCodex, remembered }), checks);
  assert.equal(bulkAgentChecks({}, 'codex', { ...bulkCodex, remembered: { model: 'gpt-5.5' } }).pick.model, 'gpt-6.1-sol');
  // A remembered "Project default" (the Task Edit menu's row) is the model a pick without one saves here.
  assert.equal(bulkAgentChecks({}, 'claude', { ...bulkClaude, remembered: { model: '' } }).pick.model, 'claude-opus-5-5', 'the configured default');
  assert.equal(bulkAgentChecks({}, 'codex', { ...bulkCodex, remembered: { model: '' } }).pick.model, 'gpt-6.1-sol', 'none configured: the recommended model');
  // Human and an unknown agent have no models.
  const piRows = ['openrouter/qwen/qwen3-coder', 'openrouter/deepseek/deepseek-r1'];
  assert.deepEqual(bulkAgentChecks({}, 'pi', { models: piRows, configuredDefault: piRows[0], remembered: { model: piRows[1], effort: 'high' } }).pick, { model: piRows[1], effort: 'high' });
  // (TPT9581) Pi remembers a level per model (lastAgentPick('pi').efforts): each model row checks its own.
  const piChecks = bulkAgentChecks({}, 'pi', {
    models: piRows, configuredDefault: piRows[0],
    remembered: { model: piRows[1], effort: 'high', efforts: { [piRows[0]]: 'low', [piRows[1]]: 'high' } },
  });
  assert.deepEqual(piChecks.pick, { model: piRows[1], effort: 'high' });
  assert.deepEqual(piChecks.modelPicks[piRows[0]], { model: piRows[0], effort: 'low' });
  assert.deepEqual(bulkAgentChecks({ agent: 'human' }, 'human', {}).pick, { model: undefined, effort: undefined });
});

test('bulkAgentChecks: the staged agent checks the model Apply saves and the staged effort; its other models the agent\'s remembered effort, else Medium', () => {
  const remembered = { model: 'gpt-6-luna', effort: 'high' };
  // The agent alone: the model the project defaults to, not the one picked last, and no effort
  // of its own — so its own model shows the agent's remembered effort.
  assert.deepEqual(bulkAgentChecks({ agent: 'codex' }, 'codex', { ...bulkCodex, remembered }).pick,
    { model: 'gpt-6.1-sol', effort: 'high' });
  // A staged effort wins under the staged model.
  const checks = bulkAgentChecks({ agent: 'codex', effort: 'low' }, 'codex', { ...bulkCodex, remembered });
  assert.deepEqual(checks.pick, { model: 'gpt-6.1-sol', effort: 'low' });
  assert.deepEqual(checks.modelPicks['gpt-6-luna'], { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(bulkAgentChecks({ agent: 'codex', model: 'gpt-5.6-sol', effort: null }, 'codex', { ...bulkCodex, remembered }).pick,
    { model: 'gpt-5.6-sol', effort: 'high' }, 'a missing staged level uses the remembered effort');
  // A staged model the agent no longer offers falls back like resolveBulkAgentModel().
  assert.equal(bulkAgentChecks({ agent: 'claude', model: 'claude-opus-4' }, 'claude', bulkClaude).pick.model, 'claude-opus-5-5');
  // Pi staged with a model alone.
  assert.deepEqual(bulkAgentChecks({ agent: 'pi', model: 'pi/two' }, 'pi', { models: ['pi/one', 'pi/two'], configuredDefault: 'pi/one', remembered: { model: 'pi/one' } }).pick,
    { model: 'pi/two', effort: undefined });
});

test('agent and model rows stage the effort their flyouts check, and Apply writes it', () => {
  const remembered = { model: 'gpt-6-luna', effort: 'high' };
  const clickModel = (changes, agent, source, model) => {
    return stageBulkMenuPick(changes, agent, bulkAgentChecks(changes, agent, source).modelPicks[model]);
  };
  const source = { ...bulkCodex, remembered };
  const bare = stageBulkMenuPick({}, 'codex', bulkAgentChecks({}, 'codex', source).pick);
  assert.deepEqual(bulkPatchBody(bare), { agent_assignee: 'codex', codex_model: 'gpt-6-luna', effort: 'high' });
  // Nothing staged: the model picked last brings the effort picked last for it.
  const luna = clickModel({ status: 'on_fire' }, 'codex', source, 'gpt-6-luna');
  assert.deepEqual(luna, { status: 'on_fire', agent: 'codex', model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(bulkApplyWrites(luna, [{ id: 'A' }, { id: 'B' }], { model: resolveBulkAgentModel('codex', { picked: luna.model, ...bulkCodex }) }), {
    writes: ['A', 'B'].map(id => ({ id, body: { status: 'on_fire', agent_assignee: 'codex', codex_model: 'gpt-6-luna', effort: 'high' } })),
    skipped: [],
  });
  // Another model brings the same agent effort.
  const sol = clickModel({}, 'codex', source, 'gpt-6.1-sol');
  assert.deepEqual(sol, { agent: 'codex', model: 'gpt-6.1-sol', effort: 'high' });
  assert.deepEqual(bulkPatchBody(sol), { agent_assignee: 'codex', codex_model: 'gpt-6.1-sol', effort: 'high' });
  // The staged model keeps its own effort. A different model brings the remembered level.
  const staged = stageBulkMenuPick({}, 'codex', { model: 'gpt-6.1-sol', effort: 'low' });
  assert.deepEqual(clickModel(staged, 'codex', source, 'gpt-6.1-sol'), { agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' });
  assert.deepEqual(clickModel(staged, 'codex', source, 'gpt-6-luna'), { agent: 'codex', model: 'gpt-6-luna', effort: 'high' });
  // A legacy null effort falls back to Medium.
  const fallback = clickModel({}, 'claude', { ...bulkClaude, remembered: { model: 'claude-sonnet-5-5', effort: null } }, 'claude-sonnet-5-5');
  assert.deepEqual(fallback, { agent: 'claude', claudeDesignMode: false, model: 'claude-sonnet-5-5', effort: 'medium' });
  assert.deepEqual(bulkPatchBody(fallback), { agent_assignee: 'claude', claude_model: 'claude-sonnet-5-5', claude_design_mode: false, effort: 'medium' });
  // Another agent's row starts afresh: the Codex level does not follow to Claude Code.
  assert.deepEqual(clickModel(staged, 'claude', bulkClaude, 'opusplan'), { agent: 'claude', claudeDesignMode: false, model: 'opusplan', effort: 'medium' });
});

test('bulkPatchBody carries every staged field in one body', () => {
  const changes = { priority: '4', status: 'on_fire', agent: 'claude', claudeDesignMode: true, assignee: 7, assigneeName: 'Dana' };
  assert.deepEqual(bulkPatchBody(changes, { priority: 4 }), {
    priority: 4, status: 'on_fire', assignee: 7, agent_assignee: 'claude', claude_design_mode: true,
  });
  assert.deepEqual(bulkPatchBody({ agent: 'claude', claudeDesignMode: false }), { agent_assignee: 'claude', claude_design_mode: false });
  assert.deepEqual(bulkPatchBody({ agent: 'codex' }), { agent_assignee: 'codex' }, 'Design mode is never written for another agent');
});

test('a locked task keeps its agent and Design mode but takes the other fields', () => {
  const changes = { status: 'completed', agent: 'claude', claudeDesignMode: true };
  assert.deepEqual(bulkPatchBody(changes, { reassign: false }), { status: 'completed' });
  assert.deepEqual(bulkPatchBody({ agent: 'codex' }, { reassign: false }), {});
});

test('Backlog is sent as sprint_id:null, a sprint as its number', () => {
  assert.deepEqual(bulkPatchBody({ priority: 'null' }, { priority: 0 }), { sprint_id: null });
  assert.deepEqual(bulkPatchBody({ priority: '__new__' }, { priority: 9 }), { priority: 9 });
});

test('Cowboy scopes stage beside Bypass, normalize legacy values and preserve other edits', () => {
  const original = { status: 'on_fire', assignee: 7, agent: 'claude', claudeDesignMode: true, permissionMode: 'bypass' };
  for (const [value, scope] of [['disabled', 'disabled'], ['related', 'related'], ['project', 'project'], [true, 'project'], [false, 'disabled']]) {
    const changes = stageBulkField(original, 'cowboyScope', value);
    assert.equal(hasBulkChanges({ cowboyScope: changes.cowboyScope }), true);
    assert.deepEqual(bulkPatchBody(changes), {
      status: 'on_fire', assignee: 7, agent_permission_mode: 'bypass', agent_assignee: 'claude', claude_design_mode: true, cowboy_mode: scope,
    });
    assert.deepEqual(bulkPatchBody(changes, { reassign: false }), { status: 'on_fire', assignee: 7, agent_permission_mode: 'bypass', cowboy_mode: scope });
    assert.deepEqual(stageBulkField(changes, 'cowboyScope', ''), original);
  }
  assert.deepEqual(bulkPatchBody(original), { status: 'on_fire', assignee: 7, agent_permission_mode: 'bypass', agent_assignee: 'claude', claude_design_mode: true });
  assert.deepEqual(original, { status: 'on_fire', assignee: 7, agent: 'claude', claudeDesignMode: true, permissionMode: 'bypass' });
});

// (TPT9322) The bulk bar shows Cowboy only beside a staged Bypass, and the record follows it.
test('a staged Cowboy scope stays with Bypass and drops with Plan, Auto, Project Default or an unstaged mode', () => {
  for (const scope of ['disabled', 'related', 'project']) {
    const withCowboy = stageBulkField(stageBulkField({ status: 'on_fire' }, 'permissionMode', 'bypass'), 'cowboyScope', scope);
    assert.deepEqual(withCowboy, { status: 'on_fire', permissionMode: 'bypass', cowboyScope: scope });
    assert.deepEqual(bulkPatchBody(withCowboy), { status: 'on_fire', agent_permission_mode: 'bypass', cowboy_mode: scope },
      'Apply sends the scope with Bypass in one PATCH');
    assert.deepEqual(stageBulkField(withCowboy, 'permissionMode', 'bypass'), withCowboy, 'picking Bypass again keeps the scope');
    assert.deepEqual(stageBulkField(withCowboy, 'status', 'completed').cowboyScope, scope, 'other fields leave it alone');
    for (const mode of ['plan', 'auto', null]) {
      const next = stageBulkField(withCowboy, 'permissionMode', mode);
      assert.deepEqual(next, { status: 'on_fire', permissionMode: mode }, `${mode ?? 'Project Default'} drops the scope`);
      assert.deepEqual(bulkPatchBody(next), { status: 'on_fire', agent_permission_mode: mode }, 'and Apply writes no cowboy_mode');
    }
    for (const unstaged of ['', undefined]) {
      assert.deepEqual(stageBulkField(withCowboy, 'permissionMode', unstaged), { status: 'on_fire' }, 'unstaging the mode drops the scope');
    }
    assert.deepEqual(withCowboy, { status: 'on_fire', permissionMode: 'bypass', cowboyScope: scope }, 'the record itself is never changed');
  }
});

test('a Cowboy scope does not stage without a staged Bypass', () => {
  for (const changes of [{}, { status: 'on_fire' }, { permissionMode: 'plan' }, { permissionMode: 'auto' }, { permissionMode: null }]) {
    const next = stageBulkField(changes, 'cowboyScope', 'related');
    assert.deepEqual(next, changes);
    assert.notEqual(next, changes, 'still a new record');
    assert.deepEqual(stageBulkField(next, 'permissionMode', 'bypass').cowboyScope, undefined, 'a later Bypass pick starts with no scope');
  }
  assert.equal(hasBulkChanges(stageBulkField({}, 'cowboyScope', 'project')), false);
});

test('enabling Cowboy requires effective Bypass; disabling and unrelated edits work in any mode', () => {
  const tasks = [
    { id: 'override', agentPermissionMode: 'bypass' },
    { id: 'inherited', agentPermissionMode: null },
    { id: 'auto', agent_permission_mode: 'auto' },
    { id: 'plan', agentPermissionMode: 'plan' },
  ];
  for (const cowboyScope of ['related', 'project']) {
    assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope }, tasks, 'bypass'), ['auto', 'plan']);
    assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope }, tasks, 'auto'), ['inherited', 'auto', 'plan']);
    assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope }, tasks, null), ['inherited', 'auto', 'plan']);
  }
  assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope: 'disabled' }, tasks, 'auto'), []);
  assert.deepEqual(bulkCowboyBlockedTaskIds({ status: 'on_fire' }, tasks, null), []);
});

test('tasks without permission overrides inherit Bypass for either enabled Cowboy scope', () => {
  const tasks = [
    { id: 'omitted' },
    { id: 'null', agentPermissionMode: null },
    { id: 'api-null', agent_permission_mode: null },
  ];
  // The Apply backstop reads any record, including one stageBulkField() would not build.
  for (const cowboyScope of ['related', 'project']) {
    const changes = { cowboyScope };
    assert.deepEqual(bulkCowboyBlockedTaskIds(changes, tasks, 'bypass'), []);
    assert.deepEqual(bulkPatchBody(changes), { cowboy_mode: cowboyScope },
      'the scope does not create a permission override');
  }
});

test('inherited Auto and Plan block enabling Cowboy while explicit Bypass still passes', () => {
  const tasks = [{ id: 'inherited' }, { id: 'override', agent_permission_mode: 'bypass' }];
  for (const projectDefault of ['auto', 'plan']) {
    for (const cowboyScope of ['related', 'project']) {
      assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope }, tasks, projectDefault), ['inherited']);
    }
  }
});

test('mixed inherited Bypass and explicit Plan or Auto reports only the blocking overrides', () => {
  const tasks = [
    { id: 'inherited', agentPermissionMode: null },
    { id: 'bypass', agent_permission_mode: 'bypass' },
    { id: 'plan', agentPermissionMode: 'plan' },
  ];
  assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope: 'related' }, tasks, 'bypass'), ['plan']);
  tasks.push({ id: 'auto', agent_permission_mode: 'auto' });
  assert.deepEqual(bulkCowboyBlockedTaskIds({ cowboyScope: 'project' }, tasks, 'bypass'), ['plan', 'auto']);
});

// (TPT9417) The API's task edit rule: a selected task whose canEdit (the API's can_edit) is false
// gets no Apply write and comes back as skipped; a task without the flag (an older API) is written.
test('splitBulkEditable separates view-only tasks in selection order', () => {
  const tasks = [
    { id: 'A', canEdit: true }, { id: 'X', canEdit: false }, { id: 'B' },
    { id: 'Y', canEdit: false }, { id: 'C', canEdit: null }, { canEdit: false }, null,
  ];
  assert.deepEqual(splitBulkEditable(tasks), { editable: ['A', 'B', 'C'], viewOnly: ['X', 'Y'] });
  assert.deepEqual(splitBulkEditable([]), { editable: [], viewOnly: [] });
  assert.deepEqual(splitBulkEditable(undefined), { editable: [], viewOnly: [] });
});

test('bulkApplyWrites leaves view-only tasks out of the Apply body and reports them as skipped', () => {
  const tasks = [{ id: 'A', canEdit: true }, { id: 'X', canEdit: false }, { id: 'B' }, { id: 'Y', canEdit: false }];
  const changes = stageBulkField({}, 'status', 'completed');
  const { writes, skipped } = bulkApplyWrites(changes, tasks);
  assert.deepEqual(writes, [{ id: 'A', body: { status: 'completed' } }, { id: 'B', body: { status: 'completed' } }]);
  assert.deepEqual(skipped, ['X', 'Y']);
  assert.ok(!writes.some(write => write.id === 'X' || write.id === 'Y'), 'a view-only task gets no PATCH');
});

test('bulkApplyWrites replaces dependencies in each editable task’s PATCH and drops that task’s own key', () => {
  const tasks = [
    { id: 'A', dependencies: ['OLD'] },
    { id: 'B', canEdit: true },
    { id: 'X', canEdit: false },
  ];
  const changes = stageBulkDependencies({ status: 'on_fire' }, ['A', 'PREREQUISITE', 'A']);
  assert.deepEqual(bulkApplyWrites(changes, tasks), {
    writes: [
      { id: 'A', body: { status: 'on_fire', dependencies: ['PREREQUISITE'] } },
      { id: 'B', body: { status: 'on_fire', dependencies: ['A', 'PREREQUISITE'] } },
    ],
    skipped: ['X'],
  });
  assert.deepEqual(bulkApplyWrites(stageBulkDependencies({}, ['A']), [tasks[0]]), {
    writes: [{ id: 'A', body: { dependencies: [] } }],
    skipped: [],
  });
});

test('bulkApplyWrites keeps the sprint, agent lock and model rules of bulkPatchBody for the editable tasks', () => {
  const tasks = [{ id: 'A', canEdit: true }, { id: 'L', canEdit: true }, { id: 'X', canEdit: false }];
  let changes = stageBulkAgent({}, 'claude');
  changes = stageBulkField(changes, 'status', 'on_fire');
  const { writes, skipped } = bulkApplyWrites(changes, tasks, { priority: 0, reassignable: new Set(['A']), model: 'claude-opus-5' });
  assert.deepEqual(writes, [
    { id: 'A', body: { sprint_id: null, status: 'on_fire', agent_assignee: 'claude', claude_model: 'claude-opus-5', claude_design_mode: false } },
    // Agent-locked (in progress, canceled): every staged field except the agent.
    { id: 'L', body: { sprint_id: null, status: 'on_fire' } },
  ]);
  assert.deepEqual(skipped, ['X']);
  // Every selected task view only: nothing to write.
  assert.deepEqual(bulkApplyWrites(changes, [{ id: 'X', canEdit: false }]), { writes: [], skipped: ['X'] });
  // An agent-only change on an agent-locked task has nothing to save, so no empty PATCH either.
  assert.deepEqual(bulkApplyWrites(stageBulkAgent({}, 'codex'), [{ id: 'L' }], { reassignable: new Set() }), { writes: [], skipped: [] });
});
