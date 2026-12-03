'use strict';

// TPT286 — a task's persisted effort (task.effort, threaded into getSpawnSpec() as opts.task)
// must reach every agent CLI that supports one: Claude via CLAUDE_CODE_EFFORT_LEVEL (+ --effort
// when the installed CLI's --help lists it), interactive Codex via config (max -> xhigh),
// Pi not at all (spawn unchanged).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BaseTaskAgent = require('./base-agent');
const ClaudeAgent = require('./claude-agent');
const CodexAgent = require('./codex-agent');
const PiAgent = require('./pi-agent');
const registry = require('./model-registry');
const { codexEffortArgs, toCodexEffort } = require('../codex-env');

function makeProjectDir(cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-effort-'));
  fs.mkdirSync(path.join(dir, '.tipatask'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.tipatask', 'config.json'), JSON.stringify(cfg), 'utf8');
  return dir;
}

function effortArgPairs(args) {
  const out = [];
  args.forEach((a, i) => {
    if (a === '-c' && /^model_reasoning_effort=/.test(args[i + 1] || '')) out.push(args[i + 1]);
  });
  return out;
}

function withEffortProbe(t, value) {
  const original = ClaudeAgent._cliSupportsEffortFlag;
  ClaudeAgent._cliSupportsEffortFlag = async () => value;
  t.after(() => { ClaudeAgent._cliSupportsEffortFlag = original; });
}

const CLAUDE_CONFIG = {
  CLAUDE_MODEL: 'opusplan',
  SIMPLE_MODE: true,
  PROJECT_ROOT: '/fallback/global/project',
  USER_DATA_ROOT: os.tmpdir(),
  CLAUDE_BIN: 'claude',
};

test('Claude applies the scaled native delegation limit on supported versions', async t => {
  const dir = makeProjectDir({});
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  t.mock.method(ClaudeAgent, '_cliHelpText', async () => '');
  t.mock.method(ClaudeAgent, '_cliSupportsHeadersHelper', async () => false);
  const agent = new ClaudeAgent();
  const opts = { projectPath: dir, agentLimits: { maxSubagents: 2 } };
  const key = 'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS';
  const prev = process.env[key];
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  process.env[key] = '8';
  const spawn = cliVersion => agent.getSpawnSpec(CLAUDE_CONFIG, 'Read the fixture.', '', { ...opts, cliVersion });
  assert.equal((await spawn('2.1.216')).env[key], '8');
  assert.equal((await spawn('2.1.217')).env[key], '2');
  process.env[key] = '1';
  assert.equal((await spawn('2.1.335 (Claude Code)')).env[key], '1');
});

test('resolveEffort: canonical level or null', () => {
  const agent = new BaseTaskAgent('x', 'X');
  assert.equal(agent.resolveEffort(null), null);
  assert.equal(agent.resolveEffort(undefined), null);
  assert.equal(agent.resolveEffort({}), null);
  assert.equal(agent.resolveEffort({ effort: null }), null);
  assert.equal(agent.resolveEffort({ effort: '' }), null);
  for (const level of ['low', 'medium', 'high', 'max']) {
    assert.equal(agent.resolveEffort({ effort: level }), level);
  }
  assert.equal(agent.resolveEffort({ effort: ' HIGH ' }), 'high');
  assert.equal(agent.resolveEffort({ effort: 'xhigh' }), null, 'not a task-level value');
  assert.equal(agent.resolveEffort({ effort: 'ultra' }), null);
  assert.equal(agent.resolveEffort({ effort: 3 }), null);
  assert.deepEqual([...BaseTaskAgent.EFFORT_LEVELS], ['low', 'medium', 'high', 'max']);
});

test('Claude: effort exports CLAUDE_CODE_EFFORT_LEVEL and --effort when the CLI supports it', async (t) => {
  withEffortProbe(t, true);
  const dir = makeProjectDir({});
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = await new ClaudeAgent().getSpawnSpec(CLAUDE_CONFIG, 'Work on task C1.', 'C1', { projectPath: dir, task: { effort: 'high' } });
  assert.equal(spec.env.CLAUDE_CODE_EFFORT_LEVEL, 'high');
  const i = spec.args.indexOf('--effort');
  assert.ok(i >= 0, '--effort flag expected');
  assert.equal(spec.args[i + 1], 'high');
  assert.equal(spec.args.filter(a => a === '--effort').length, 1);
});

test('Claude: env only when the installed CLI does not list --effort', async (t) => {
  withEffortProbe(t, false);
  const dir = makeProjectDir({});
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = await new ClaudeAgent().getSpawnSpec(CLAUDE_CONFIG, 'Work on task C1.', 'C1', { projectPath: dir, task: { effort: 'max' } });
  assert.equal(spec.env.CLAUDE_CODE_EFFORT_LEVEL, 'max');
  assert.ok(!spec.args.includes('--effort'));
});

test('Claude: no discovered effort delegates to the CLI without a flag', async (t) => {
  const original = ClaudeAgent._cliSupportsEffortFlag;
  let probed = false;
  ClaudeAgent._cliSupportsEffortFlag = async () => { probed = true; return true; };
  t.after(() => { ClaudeAgent._cliSupportsEffortFlag = original; });
  const dir = makeProjectDir({});
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prevEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  t.after(() => { if (prevEnv !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = prevEnv; });
  for (const task of [undefined, null, { effort: null }]) {
    const spec = await new ClaudeAgent().getSpawnSpec(CLAUDE_CONFIG, 'Work on task C1.', 'C1', { projectPath: dir, task });
    assert.ok(!('CLAUDE_CODE_EFFORT_LEVEL' in spec.env));
    assert.ok(!spec.args.includes('--effort'));
  }
  assert.equal(probed, false);
});

test('Claude: a task without effort spawns with the discovered native level', async t => {
  const dir = makeProjectDir({});
  const cfg = { ...CLAUDE_CONFIG, USER_DATA_ROOT: dir };
  const agent = new ClaudeAgent();
  registry._resetForTest();
  t.after(() => { registry._resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(agent, 'probeModels', async () => ({
    models: [{ id: 'opus' }], defaults: { model: 'opus', effort: 'xhigh' },
  }));
  withEffortProbe(t, true);
  await agent.getAvailableModels(cfg);
  const spec = await agent.getSpawnSpec(cfg, 'Work on task C1.', 'C1', { projectPath: dir, task: {} });
  assert.equal(spec.env.CLAUDE_CODE_EFFORT_LEVEL, 'xhigh');
  assert.equal(spec.args[spec.args.indexOf('--effort') + 1], 'xhigh');
  assert.equal(agent.resolveEffort({ effort: 'low' }, cfg), 'low');
});

test('toCodexEffort maps max to xhigh and passes the rest through', () => {
  assert.equal(toCodexEffort('max'), 'xhigh');
  for (const level of ['low', 'medium', 'high']) assert.equal(toCodexEffort(level), level);
  assert.deepEqual(codexEffortArgs('xhigh'), ['-c', 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(codexEffortArgs(), ['-c', 'model_reasoning_effort="high"']);
});

test('Codex: task effort replaces the default model_reasoning_effort, max -> xhigh', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-effort-codex-'));
  const previousCodexHome = process.env.CODEX_HOME;
  t.after(() => {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const projectRoot = path.join(dir, 'project');
  const globalCodexHome = path.join(dir, 'user-codex');
  fs.mkdirSync(path.join(projectRoot, '.tipatask'), { recursive: true });
  fs.mkdirSync(globalCodexHome, { recursive: true });
  fs.writeFileSync(path.join(globalCodexHome, 'config.toml'), '', 'utf8');
  fs.writeFileSync(path.join(projectRoot, '.tipatask', 'config.json'), JSON.stringify({
    API_BASE_URL: 'https://effort-spawn.test', API_PROJECT_ID: '2', API_TOKEN: 'test-token',
  }), 'utf8');
  process.env.CODEX_HOME = globalCodexHome;
  const cfg = { CODEX_BIN: 'codex', PROJECT_ROOT: projectRoot, USER_DATA_ROOT: dir };
  const agent = new CodexAgent();
  registry._resetForTest();
  t.after(registry._resetForTest);
  t.mock.method(agent, 'probeModels', async () => ({
    models: [{ id: 'test-model' }], defaults: { model: 'test-model', effort: 'max' },
  }));
  await agent.getAvailableModels(cfg);

  const cases = [
    [undefined, 'model_reasoning_effort="max"'],
    [{ effort: null }, 'model_reasoning_effort="max"'],
    [{ effort: 'low' }, 'model_reasoning_effort="low"'],
    [{ effort: 'medium' }, 'model_reasoning_effort="medium"'],
    [{ effort: 'high' }, 'model_reasoning_effort="high"'],
    [{ effort: 'max' }, 'model_reasoning_effort="xhigh"'],
  ];
  for (const [task, expected] of cases) {
    const spec = await agent.getSpawnSpec(cfg, 'Work on task TPT99.', '', { projectPath: projectRoot, task });
    assert.deepEqual(effortArgPairs(spec.args), [], `task=${JSON.stringify(task)}`);
    assert.equal(require('toml').parse(fs.readFileSync(path.join(spec.env.CODEX_HOME, 'config.toml'), 'utf8')).model_reasoning_effort, expected.split('"')[1]);
  }
});

test('Pi requires both task picks and passes every supported effort to --thinking', async t => {
  const model = 'openrouter/test-model';
  const dir = makeProjectDir({ PI_MODEL: model });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { SIMPLE_MODE: true, PROJECT_ROOT: dir, USER_DATA_ROOT: dir };
  const agent = new PiAgent();
  const spawn = task => agent.getSpawnSpec(cfg, 'Work on C1.', 'C1', { projectPath: dir, model, task });
  for (const [task, missing] of [[{}, 'both'], [{ piModel: ' ', effort: 'max' }, 'model'], [{ piModel: model }, 'effort'], [{ piModel: model, effort: 'inherit' }, 'effort']]) {
    await assert.rejects(spawn(task), { reasonCode: `pi_pick_${missing}` });
  }
  for (const effort of ['low', 'medium', 'high', 'max']) {
    const spec = await spawn({ piModel: model, effort });
    assert.equal(spec.args[spec.args.indexOf('--model') + 1], model);
    assert.equal(spec.args[spec.args.indexOf('--thinking') + 1], effort);
  }
});
