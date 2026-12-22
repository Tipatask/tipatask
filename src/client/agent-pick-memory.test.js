import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_PICK_STORAGE_KEY, AGENT_PICK_AGENTS, AGENT_PICK_EFFORT_AGENTS, AGENT_PICK_MODEL_EFFORT_AGENTS,
  normalizeAgentPicks, recordAgentPick, agentPickOf, agentPickChecks,
  agentPickStorageKey, lastAgentPick, rememberAgentPick, reportAgentPicks, piStartEffort, taskStartPicks,
  OBJECTIVE_PRESET_STORAGE_KEY, readObjectivePreset, rememberObjectivePreset,
} from './agent-pick-memory.js';
import { BULK_MODEL_FIELDS, BULK_EFFORT_AGENTS } from './bulk-changes.js';
import { EFFORT_LEVELS, ensureAgentModels, _resetAgentModelsForTest } from './constants.js';

// (TPT9498) The agent menu's remembered picks: the model last picked for each agent and the
// effort last picked for each agent — (TPT9581) for Pi, for each Pi model — kept per project in
// localStorage, and the rule that turns them — with the values a task or a staged change already
// has — into the check marks of an agent's two flyouts.

// A window's storage and address, installed for one test and removed after it.
function fakeWindow(t, { search = '', storage = new Map(), failWrites = false, failReads = false } = {}) {
  const state = { failWrites, failReads, writes: 0 };
  const localStorage = {
    getItem(key) {
      if (state.failReads) throw new Error('storage unavailable');
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      if (state.failWrites) throw new Error('quota exceeded');
      state.writes += 1;
      storage.set(key, String(value));
    },
  };
  const before = ['localStorage', 'location'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'location', { value: { search }, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { storage, state, setSearch: (next) => { globalThis.location.search = next; } };
}

test('the initial report and later picks reach the local listener in order and retain their project', async t => {
  const { storage, setSearch } = fakeWindow(t, { search: '?projectPath=%2Fone' });
  storage.set(agentPickStorageKey(), JSON.stringify({ claude: { model: 'opus', efforts: { opus: ' HIGH ' } } }));
  globalThis.window = { electronAPI: {} };
  t.after(() => { delete globalThis.window; });
  const first = Promise.withResolvers();
  const reports = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    reports.push([url, options.method, JSON.parse(options.body)]);
    if (reports.length === 1) await first.promise;
    return { ok: true };
  });
  const initial = reportAgentPicks();
  rememberAgentPick('claude', { effort: 'low' });
  rememberAgentPick('pi', { model: 'a', effort: 'max' });
  rememberAgentPick('pi', { model: 'b' });
  setSearch('?projectPath=%2Ftwo');
  const switched = reportAgentPicks();
  await Promise.resolve();
  assert.equal(reports.length, 1, 'later writes wait for the initial report');
  first.resolve();
  await initial;
  await switched;
  const one = '/api/project/agent-picks?projectPath=%2Fone';
  const claude = { model: 'opus', effort: 'low' };
  assert.deepEqual(reports, [
    [one, 'POST', { claude: { model: 'opus', effort: 'high' } }],
    [one, 'POST', { claude }],
    [one, 'POST', { claude, pi: { model: 'a', efforts: { a: 'max' } } }],
    [one, 'POST', { claude, pi: { model: 'b', efforts: { a: 'max' } } }],
    ['/api/project/agent-picks?projectPath=%2Ftwo', 'POST', {}],
  ]);
});

test('the agents with models and with an effort setting are the bulk bar\'s', () => {
  assert.deepEqual([...AGENT_PICK_AGENTS], Object.keys(BULK_MODEL_FIELDS));
  assert.deepEqual([...AGENT_PICK_EFFORT_AGENTS], [...BULK_EFFORT_AGENTS]);
});

test('recordAgentPick: a model row sets the agent\'s last model, a level the last effort of its agent', () => {
  const none = {};
  const model = recordAgentPick(none, 'codex', { model: 'gpt-6-luna' });
  assert.deepEqual(model, { codex: { model: 'gpt-6-luna' } });
  assert.deepEqual(none, {}, 'the record it was given is left as it was');
  const level = recordAgentPick(model, 'codex', { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(level, { codex: { model: 'gpt-6-luna', effort: 'high' } });
  assert.deepEqual(model, { codex: { model: 'gpt-6-luna' } });
  // A level picked under another model replaces the agent's effort.
  const other = recordAgentPick(level, 'codex', { model: 'gpt-6-sol', effort: 'low' });
  assert.deepEqual(other, { codex: { model: 'gpt-6-sol', effort: 'low' } });
  // A model row alone moves the last model and keeps the agent's effort.
  assert.deepEqual(recordAgentPick(other, 'codex', { model: 'gpt-6-luna' }),
    { codex: { model: 'gpt-6-luna', effort: 'low' } });
  // Each agent has its own entry.
  assert.deepEqual(recordAgentPick(other, 'claude', { model: 'claude-opus-5-5', effort: 'max' }), {
    codex: other.codex,
    claude: { model: 'claude-opus-5-5', effort: 'max' },
  });
  for (const effort of EFFORT_LEVELS) {
    assert.equal(recordAgentPick({}, 'claude', { model: 'm', effort }).claude.effort, effort, `${effort} is a level`);
  }
});

test('recordAgentPick: Project default remembers its model and empty levels leave memory alone', () => {
  const projectDefault = recordAgentPick({}, 'claude', { model: '', effort: 'high' });
  assert.deepEqual(projectDefault, { claude: { model: '', effort: 'high' } });
  assert.deepEqual(recordAgentPick(projectDefault, 'claude', { model: '', effort: null }), projectDefault);
  assert.deepEqual(recordAgentPick(projectDefault, 'claude', { effort: '' }), projectDefault);
  const effortOnly = recordAgentPick({}, 'codex', { effort: 'max' });
  assert.deepEqual(effortOnly, { codex: { effort: 'max' } });
  assert.deepEqual(recordAgentPick(effortOnly, 'codex', { effort: null }), effortOnly);
});

test('recordAgentPick: values are stored trimmed and lowercased', () => {
  assert.deepEqual(recordAgentPick({}, 'codex', { model: '  gpt-6-luna ', effort: ' HIGH ' }),
    { codex: { model: 'gpt-6-luna', effort: 'high' } });
});

test('recordAgentPick: an agent without models, a pick that names nothing, and values nobody offers change nothing', () => {
  const picks = recordAgentPick({}, 'codex', { model: 'gpt-6-luna', effort: 'high' });
  for (const [agent, pick, why] of [
    ['human', { model: 'gpt-6-luna', effort: 'high' }, 'Human runs no model'],
    ['', { model: 'gpt-6-luna' }, 'the "unassigned" row'],
    ['gemini', { model: 'gemini-3' }, 'an agent the menus do not list'],
    ['codex', {}, 'a row pick names neither'],
    ['codex', undefined, 'no pick at all'],
    ['codex', { effort: 'turbo' }, 'a level nobody offers'],
    ['codex', { model: 42 }, 'a model that is not an id'],
    ['codex', { model: '__proto__' }, 'a key that would reach the prototype'],
    ['codex', { model: 'x'.repeat(201) }, 'an id longer than any model\'s'],
  ]) {
    assert.equal(recordAgentPick(picks, agent, pick), picks, `${why}: the same record back`);
  }
  // A bad level beside a good model still remembers the model.
  assert.deepEqual(recordAgentPick(picks, 'codex', { model: 'gpt-6-sol', effort: 'turbo' }),
    { codex: { model: 'gpt-6-sol', effort: 'high' } });
  // (TPT9581) Pi keeps the level under its model; a level with no Pi model to keep it under is dropped.
  assert.deepEqual(recordAgentPick({}, 'pi', { model: 'openrouter/qwen/qwen3-coder', effort: 'high' }),
    { pi: { model: 'openrouter/qwen/qwen3-coder', efforts: { 'openrouter/qwen/qwen3-coder': 'high' } } });
  assert.equal(recordAgentPick(picks, 'pi', { effort: 'high' }), picks);
});

test('recordAgentPick: Pi keeps one level per Pi model', () => {
  const one = recordAgentPick({}, 'pi', { model: 'pi/one', effort: 'high' });
  const two = recordAgentPick(one, 'pi', { model: 'pi/two', effort: 'low' });
  assert.deepEqual(two, { pi: { model: 'pi/two', efforts: { 'pi/one': 'high', 'pi/two': 'low' } } });
  assert.deepEqual(one, { pi: { model: 'pi/one', efforts: { 'pi/one': 'high' } } }, 'the record it was given is left as it was');
  // A model row alone moves the last model and keeps every model's level.
  const back = recordAgentPick(two, 'pi', { model: 'pi/one' });
  assert.deepEqual(back, { pi: { model: 'pi/one', efforts: { 'pi/one': 'high', 'pi/two': 'low' } } });
  // A level without a model is the last model's; another level replaces that model's only.
  assert.deepEqual(recordAgentPick(back, 'pi', { effort: 'MAX' }).pi.efforts, { 'pi/two': 'low', 'pi/one': 'max' });
  // 'inherit' forgets the model's level, and the map goes when it holds none.
  assert.deepEqual(recordAgentPick(back, 'pi', { model: 'pi/two', effort: 'inherit' }).pi, { model: 'pi/two', efforts: { 'pi/one': 'high' } });
  assert.deepEqual(recordAgentPick(one, 'pi', { model: 'pi/one', effort: 'inherit' }).pi, { model: 'pi/one' });
  // Project default ('') names no Pi model, so it keeps no level.
  assert.deepEqual(recordAgentPick(one, 'pi', { model: '', effort: 'low' }).pi, { model: '', efforts: { 'pi/one': 'high' } });
  // The newest 64 models keep their levels: a model picked again counts as the newest.
  let many = {};
  for (let i = 0; i < 70; i++) many = recordAgentPick(many, 'pi', { model: `pi/m${i}`, effort: 'low' });
  many = recordAgentPick(many, 'pi', { model: 'pi/m6', effort: 'max' });
  const kept = Object.keys(many.pi.efforts);
  assert.equal(kept.length, 64);
  assert.deepEqual(kept.slice(0, 2), ['pi/m7', 'pi/m8'], 'the oldest give way');
  assert.equal(kept.at(-1), 'pi/m6');
  assert.equal(many.pi.efforts['pi/m6'], 'max');
  // Claude Code and Codex keep one level per agent.
  assert.deepEqual([...AGENT_PICK_MODEL_EFFORT_AGENTS], ['pi']);
});

test('normalizeAgentPicks: every field is checked on its own', () => {
  for (const raw of [null, undefined, 'claude', 7, [], [{ claude: { model: 'm' } }]]) {
    assert.deepEqual(normalizeAgentPicks(raw), {}, `${JSON.stringify(raw)} holds no picks`);
  }
  assert.deepEqual(normalizeAgentPicks({
    claude: { model: 9, effort: ' MAX ' },
    codex: { model: 'gpt-6-luna', effort: 'turbo' },
    pi: { model: ' openrouter/qwen/qwen3-coder ', effort: 'high' },
    human: { model: 'x' },
    gemini: { model: 'gemini-3' },
  }), {
    claude: { effort: 'max' },
    codex: { model: 'gpt-6-luna' },
    pi: { model: 'openrouter/qwen/qwen3-coder', efforts: { 'openrouter/qwen/qwen3-coder': 'high' } },
  });
  assert.deepEqual(normalizeAgentPicks({ claude: 'opus', codex: null, pi: [] }), {});
});

test('normalizeAgentPicks: legacy entries use the last model, including Project default', () => {
  const efforts = { 'gpt-6-luna': 'HIGH', 'gpt-6-sol': 'low', '': 'medium' };
  assert.deepEqual(normalizeAgentPicks({
    claude: { model: '', efforts },
    codex: { model: 'gpt-6-luna', efforts },
    pi: { model: 'pi/one', efforts: { 'pi/one': 'max' } },
  }), {
    claude: { model: '', effort: 'medium' },
    codex: { model: 'gpt-6-luna', effort: 'high' },
    pi: { model: 'pi/one', efforts: { 'pi/one': 'max' } },
  });
  assert.deepEqual(normalizeAgentPicks({ codex: { model: 'gpt-6-luna', efforts: { ...efforts, 'gpt-6-luna': null } } }),
    { codex: { model: 'gpt-6-luna' } });
  assert.deepEqual(normalizeAgentPicks({ codex: { model: 'gpt-6.1-sol', efforts }, claude: { efforts } }),
    { codex: { model: 'gpt-6.1-sol' } });
  assert.deepEqual(normalizeAgentPicks({ codex: { model: 'gpt-6-luna', effort: null, efforts } }),
    { codex: { model: 'gpt-6-luna' } });
  assert.deepEqual(normalizeAgentPicks({ codex: { model: 'gpt-6-luna', effort: 'max', efforts } }),
    { codex: { model: 'gpt-6-luna', effort: 'max' } });
  assert.deepEqual(normalizeAgentPicks(JSON.parse('{"codex":{"model":"__proto__","efforts":{"__proto__":"max"}}}')), {});
});

test('normalizeAgentPicks: Pi levels are checked one model at a time, and an older single level becomes its model\'s', () => {
  assert.deepEqual(normalizeAgentPicks(JSON.parse(JSON.stringify({
    pi: { model: 'pi/b', efforts: { 'pi/a': 'turbo', '': 'low', 'pi/b': ' HIGH ', 'pi/c': 7 } },
  }))), { pi: { model: 'pi/b', efforts: { 'pi/b': 'high' } } });
  assert.deepEqual(normalizeAgentPicks(JSON.parse('{"pi":{"model":"pi/a","efforts":{"__proto__":"max","pi/a":"low"}}}')),
    { pi: { model: 'pi/a', efforts: { 'pi/a': 'low' } } });
  // An entry from before kept one level for Pi: it was the last model's. A level the map already
  // holds for that model wins.
  assert.deepEqual(normalizeAgentPicks({ pi: { model: 'pi/a', effort: 'max', efforts: { 'pi/b': 'low' } } }),
    { pi: { model: 'pi/a', efforts: { 'pi/b': 'low', 'pi/a': 'max' } } });
  assert.deepEqual(normalizeAgentPicks({ pi: { model: 'pi/a', effort: 'max', efforts: { 'pi/a': 'low' } } }),
    { pi: { model: 'pi/a', efforts: { 'pi/a': 'low' } } });
  assert.deepEqual(normalizeAgentPicks({ pi: { effort: 'max' } }), {}, 'a level with no model is nobody\'s');
  assert.deepEqual(normalizeAgentPicks({ pi: { model: '', effort: 'max' } }), { pi: { model: '' } });
  assert.deepEqual(normalizeAgentPicks({ pi: { model: 'pi/a', efforts: 'high' } }), { pi: { model: 'pi/a' } });
});

test('agentPickOf returns the last model and effort of that agent', () => {
  const picks = { codex: { model: 'gpt-6-luna', effort: 'high' }, pi: { model: 'pi/one' } };
  assert.deepEqual(agentPickOf(picks, 'codex'), { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(agentPickOf(picks, 'pi'), { model: 'pi/one', effort: undefined, efforts: {} });
  assert.deepEqual(agentPickOf(picks, 'claude'), { model: undefined, effort: undefined });
  assert.deepEqual(agentPickOf(null, 'codex'), { model: undefined, effort: undefined });
  assert.deepEqual(agentPickOf({ claude: { model: '' } }, 'claude'), { model: '', effort: undefined });
  assert.deepEqual(agentPickOf(null, 'pi'), { model: undefined, effort: undefined, efforts: {} });
});

test('agentPickOf: Pi answers with the level of the asked model, else of its last model', () => {
  const picks = normalizeAgentPicks({ pi: { model: 'pi/two', efforts: { 'pi/one': 'low', 'pi/two': 'max' } } });
  const efforts = { 'pi/one': 'low', 'pi/two': 'max' };
  assert.deepEqual(agentPickOf(picks, 'pi'), { model: 'pi/two', effort: 'max', efforts });
  assert.deepEqual(agentPickOf(picks, 'pi', 'pi/one'), { model: 'pi/two', effort: 'low', efforts });
  assert.deepEqual(agentPickOf(picks, 'pi', ' pi/one '), { model: 'pi/two', effort: 'low', efforts });
  for (const model of ['pi/three', '', null, '__proto__', 42]) {
    assert.equal(agentPickOf(picks, 'pi', model).effort, undefined, `${String(model)}: nothing remembered`);
  }
  // The answer is a copy: changing it leaves the record alone.
  agentPickOf(picks, 'pi').efforts['pi/one'] = 'high';
  assert.equal(picks.pi.efforts['pi/one'], 'low');
  // Claude Code and Codex keep one level per agent, whatever model is asked.
  assert.deepEqual(agentPickOf({ codex: { model: 'gpt-a', effort: 'high' } }, 'codex', 'gpt-b'), { model: 'gpt-a', effort: 'high' });
});

const FABLE = 'claude-fable-5-2';
const CLAUDE_ROWS = ['', 'claude-opus-5-5', 'claude-sonnet-5-5', FABLE];

test('agentPickChecks: bare Claude Code and its Fable 5.2 row both pick the remembered Max', () => {
  const picks = recordAgentPick({}, 'claude', { model: FABLE, effort: 'max' });
  const remembered = agentPickOf(picks, 'claude');
  const { pick, modelPicks } = agentPickChecks({
    agent: 'claude', rows: CLAUDE_ROWS, model: null, effort: 'medium', remembered, defaults: { effort: 'medium' },
  });
  assert.deepEqual(pick, { model: FABLE, effort: 'max' });
  assert.equal(modelPicks[FABLE], pick);
  assert.deepEqual(modelPicks['claude-sonnet-5-5'], { model: 'claude-sonnet-5-5', effort: 'max' });
});

test('agentPickChecks: the current model keeps its own effort when set', () => {
  const remembered = { model: 'claude-sonnet-5-5', effort: 'high' };
  const checks = agentPickChecks({ rows: CLAUDE_ROWS, current: true, model: 'claude-opus-5-5', effort: 'max', remembered });
  assert.deepEqual(checks.pick, { model: 'claude-opus-5-5', effort: 'max' });
  assert.equal(checks.modelPicks['claude-opus-5-5'], checks.pick);
  assert.deepEqual(checks.modelPicks[''], { model: null, effort: 'high' });
  const defaults = agentPickChecks({ rows: CLAUDE_ROWS, current: true, model: null, effort: 'low', remembered });
  assert.deepEqual(defaults.pick, { model: 'claude-sonnet-5-5', effort: 'high' });
  assert.deepEqual(defaults.modelPicks[''], { model: null, effort: 'low' }, 'the implicit model keeps the task effort');
  const noStagedEffort = agentPickChecks({ rows: ['gpt-a', 'gpt-b'], current: true, model: 'gpt-a', remembered: { effort: 'high' } });
  assert.deepEqual(noStagedEffort.pick, { model: 'gpt-a', effort: 'high' });
});

test('agentPickChecks: falls back when the remembered model is unavailable or effort is absent', () => {
  const task = { rows: CLAUDE_ROWS, model: 'claude-opus-5-5', effort: 'max' };
  assert.equal(agentPickChecks({ ...task, remembered: { model: '' } }).pick.model, null);
  assert.deepEqual(agentPickChecks({ ...task, remembered: { model: 'claude-opus-4', effort: 'low' } }).pick, {
    model: 'claude-opus-5-5', effort: 'low',
  });
  for (const remembered of [undefined, { effort: null }]) {
    assert.deepEqual(agentPickChecks({ ...task, remembered }).pick, { model: 'claude-opus-5-5', effort: undefined });
  }
});

test('agentPickChecks: each Pi model row checks the level remembered for it', () => {
  const rows = ['pi/one', 'pi/two', 'pi/three'];
  const remembered = { model: 'pi/two', effort: 'max', efforts: { 'pi/one': 'low', 'pi/two': 'max' } };
  const fresh = agentPickChecks({ agent: 'pi', rows, remembered });
  assert.deepEqual(fresh.pick, { model: 'pi/two', effort: 'max' });
  assert.deepEqual(fresh.modelPicks['pi/one'], { model: 'pi/one', effort: 'low' });
  assert.deepEqual(fresh.modelPicks['pi/three'], { model: 'pi/three', effort: undefined }, 'Pi has no system level');
  // The task's own level stays on its own model; the other models keep theirs.
  const task = agentPickChecks({ agent: 'pi', rows, current: true, model: 'pi/one', effort: 'high', remembered });
  assert.deepEqual(task.pick, { model: 'pi/one', effort: 'high' });
  assert.deepEqual(task.modelPicks['pi/two'], { model: 'pi/two', effort: 'max' });
  // A task model with no level of its own checks the level remembered for that model.
  assert.deepEqual(agentPickChecks({ agent: 'pi', rows, current: true, model: 'pi/one', remembered }).pick, { model: 'pi/one', effort: 'low' });
  assert.deepEqual(agentPickChecks({ agent: 'pi', rows, current: true, model: 'pi/three', remembered }).pick, { model: 'pi/three', effort: undefined });
});

test('agentPickChecks: an agent without an effort setting checks its model only', () => {
  const rows = ['pi/one', 'pi/two'];
  assert.deepEqual(agentPickChecks({ rows, effortAgent: false, remembered: { model: 'pi/two', effort: 'high' } }).pick, { model: 'pi/two', effort: undefined });
  assert.deepEqual(agentPickChecks({ rows, current: true, model: 'pi/one', effort: 'max', effortAgent: false, remembered: { model: 'pi/two' } }).pick, { model: 'pi/one', effort: undefined });
  assert.deepEqual(agentPickChecks(), { pick: { model: undefined, effort: undefined }, modelPicks: {} });
});

test('agentPickStorageKey: one entry per project window, and one for a window without a project path', () => {
  assert.equal(agentPickStorageKey(), AGENT_PICK_STORAGE_KEY, 'no window address at all (a plain Node process)');
  assert.equal(agentPickStorageKey(''), AGENT_PICK_STORAGE_KEY);
  assert.equal(agentPickStorageKey('?views=all'), AGENT_PICK_STORAGE_KEY);
  assert.equal(agentPickStorageKey('?projectPath=%2Fwork%2Falpha'), `${AGENT_PICK_STORAGE_KEY}:/work/alpha`);
  assert.equal(agentPickStorageKey('?projectPath=C%3A%5Cwork%5Cbeta&views=all'), `${AGENT_PICK_STORAGE_KEY}:C:\\work\\beta`);
  assert.notEqual(agentPickStorageKey('?projectPath=%2Fwork%2Falpha'), agentPickStorageKey('?projectPath=%2Fwork%2Fbeta'));
});

test('rememberAgentPick and lastAgentPick: written on every pick, read back, and kept apart per project', (t) => {
  const { storage, setSearch } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Falpha' });
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, effort: undefined }, 'nothing picked yet');
  rememberAgentPick('codex', { model: 'gpt-6-luna' });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', effort: undefined });
  rememberAgentPick('codex', { model: 'gpt-6-luna', effort: 'high' });
  rememberAgentPick('claude', { model: '', effort: null });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(lastAgentPick('claude'), { model: '', effort: undefined });
  assert.deepEqual([...storage.keys()], [`${AGENT_PICK_STORAGE_KEY}:/work/alpha`]);
  assert.deepEqual(JSON.parse(storage.get(`${AGENT_PICK_STORAGE_KEY}:/work/alpha`)), {
    codex: { model: 'gpt-6-luna', effort: 'high' },
    claude: { model: '' },
  });
  // The window switches to another project: nothing of the first one shows, and its picks stay.
  setSearch('?projectPath=%2Fwork%2Fbeta');
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, effort: undefined });
  rememberAgentPick('codex', { model: 'gpt-6-sol', effort: 'low' });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-sol', effort: 'low' });
  setSearch('?projectPath=%2Fwork%2Falpha');
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', effort: 'high' });
  // A window without a project path (browser mode) has an entry of its own.
  setSearch('');
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, effort: undefined });
  rememberAgentPick('pi', { model: 'pi/one' });
  assert.deepEqual(JSON.parse(storage.get(AGENT_PICK_STORAGE_KEY)), { pi: { model: 'pi/one' } });
  assert.equal(storage.size, 3);
});

test('the objective preset round-trips per project without changing Pi task efforts', (t) => {
  const { storage, setSearch } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Falpha' });
  rememberAgentPick('pi', { model: 'pi/one', effort: 'max' });
  rememberAgentPick('pi', { model: 'pi/two', effort: 'low' });
  assert.equal(readObjectivePreset(), null);
  rememberObjectivePreset('pi:pi/one', 'high');
  expectAlpha();
  assert.equal(lastAgentPick('pi', 'pi/one').effort, 'max');
  assert.equal(lastAgentPick('pi', 'pi/two').effort, 'low');

  setSearch('');
  assert.equal(readObjectivePreset('/work/beta'), null);
  rememberObjectivePreset('claude:claude-fable-5', null, '/work/beta');
  assert.deepEqual(readObjectivePreset('/work/beta'), { agent: 'claude', model: 'claude-fable-5', effort: null });
  expectAlpha('/work/alpha');

  function expectAlpha(path) {
    const expected = { agent: 'pi', model: 'pi/one', effort: 'high' };
    assert.deepEqual(JSON.parse(storage.get(`${OBJECTIVE_PRESET_STORAGE_KEY}:/work/alpha`)), expected);
    assert.deepEqual(readObjectivePreset(path), expected);
  }
});

test('rememberAgentPick and lastAgentPick: two Pi models return their own efforts', (t) => {
  const { storage } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Fpi' });
  rememberAgentPick('pi', { model: 'pi/one', effort: 'high' });
  rememberAgentPick('pi', { model: 'pi/two', effort: 'low' });
  assert.equal(lastAgentPick('pi', 'pi/one').effort, 'high');
  assert.equal(lastAgentPick('pi', 'pi/two').effort, 'low');
  assert.equal(lastAgentPick('pi', 'pi/three').effort, undefined);
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', effort: 'low', efforts: { 'pi/one': 'high', 'pi/two': 'low' } });
  // A model pick alone (a Pi button of a start dialog) moves the last model and changes no level.
  rememberAgentPick('pi', { model: 'pi/one' });
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/one', effort: 'high', efforts: { 'pi/one': 'high', 'pi/two': 'low' } });
  assert.deepEqual(JSON.parse(storage.get(`${AGENT_PICK_STORAGE_KEY}:/work/pi`)),
    { pi: { model: 'pi/one', efforts: { 'pi/one': 'high', 'pi/two': 'low' } } });
});

test('piStartEffort: the task\'s own level, else the level remembered for that Pi model', (t) => {
  fakeWindow(t, { search: '?projectPath=%2Fwork%2Fstart' });
  rememberAgentPick('pi', { model: 'pi/one', effort: 'high' });
  rememberAgentPick('pi', { model: 'pi/two', effort: 'low' });
  assert.equal(piStartEffort('max', 'pi/one'), 'max', 'the task keeps its own level');
  assert.equal(piStartEffort(' MEDIUM ', 'pi/two'), 'medium');
  for (const own of [undefined, null, '', 'inherit', 'turbo']) {
    assert.equal(piStartEffort(own, 'pi/one'), 'high', `${String(own)}: the level remembered for pi/one`);
    assert.equal(piStartEffort(own, 'pi/two'), 'low', `${String(own)}: the level remembered for pi/two`);
  }
  assert.equal(piStartEffort(null, 'pi/three'), undefined, 'a model with no level remembered');
  assert.equal(piStartEffort(null, null), undefined, 'no model');
  assert.equal(piStartEffort(undefined, ''), undefined);
});

test('taskStartPicks: task fields, available remembered picks, then the launch defaults', async (t) => {
  fakeWindow(t, { search: '?projectPath=%2Fwork%2Flaunch' });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({
      agents: {
        claude: { models: [{ id: 'claude-one' }], defaults: { model: 'claude-private', effort: 'medium' } },
        codex: { models: [{ id: 'gpt-one' }, { id: 'gpt-two' }], defaults: { model: 'gpt-two', effort: 'max' } },
      },
    }),
  }));
  t.after(_resetAgentModelsForTest);
  await ensureAgentModels();

  assert.deepEqual(taskStartPicks('claude').patch, { claude_model: 'claude-private', effort: 'medium' });
  assert.deepEqual(taskStartPicks('codex').patch, { codex_model: 'gpt-two', effort: null }, 'native max is inherited');
  rememberAgentPick('codex', { model: 'gpt-one', effort: 'max' });
  rememberAgentPick('claude', { model: 'retired-claude', effort: 'high' });
  assert.deepEqual(taskStartPicks('codex').patch, { codex_model: 'gpt-one', effort: 'max' });
  assert.deepEqual(taskStartPicks('codex', { effort: 'low' }).patch, { codex_model: 'gpt-one', effort: 'low' });
  assert.deepEqual(taskStartPicks('codex', { codex_model: 'gpt-custom' }).patch, { codex_model: 'gpt-custom', effort: 'max' });
  assert.deepEqual(taskStartPicks('codex', { codexModel: 'gpt-two', effort: 'low' }).patch, {});
  assert.deepEqual(taskStartPicks('claude').patch, { claude_model: 'claude-private', effort: 'high' });
  assert.deepEqual(taskStartPicks('claude', {}, { projectModel: 'claude-one' }).patch, { claude_model: null, effort: 'high' });
  rememberAgentPick('codex', { model: '' });
  assert.deepEqual(taskStartPicks('codex').patch, { codex_model: null, effort: 'max' });

  rememberAgentPick('pi', { model: 'pi/one', effort: 'low' });
  rememberAgentPick('pi', { model: 'pi/two', effort: 'high' });
  assert.deepEqual(taskStartPicks('pi', { piModel: 'pi/one' }, { piModel: 'pi/two' }).patch, { pi_model: 'pi/one', effort: 'low' });
  assert.equal(taskStartPicks('pi', {}, { piModel: 'pi/three' }).effort, undefined);
});

test('rememberAgentPick: a pick that names nothing writes nothing', (t) => {
  const { storage, state } = fakeWindow(t);
  rememberAgentPick('human', { model: 'x' });
  rememberAgentPick('codex', {});
  rememberAgentPick('codex');
  rememberAgentPick('codex', { effort: 'turbo' });
  assert.equal(state.writes, 0);
  assert.equal(storage.size, 0);
});

test('lastAgentPick: a damaged or foreign entry reads as nothing remembered, and the next pick starts it over', (t) => {
  const { storage } = fakeWindow(t);
  for (const raw of ['{"codex":', 'null', '[]', '"codex"', '{"codex":{"model":7,"efforts":"high"}}']) {
    storage.set(AGENT_PICK_STORAGE_KEY, raw);
    assert.deepEqual(lastAgentPick('codex'), { model: undefined, effort: undefined }, raw);
  }
  storage.set(AGENT_PICK_STORAGE_KEY, '{"codex":');
  rememberAgentPick('codex', { model: 'gpt-6-luna', effort: 'max' });
  assert.deepEqual(JSON.parse(storage.get(AGENT_PICK_STORAGE_KEY)), { codex: { model: 'gpt-6-luna', effort: 'max' } });
  // A valid field beside a damaged one survives the next write.
  storage.set(AGENT_PICK_STORAGE_KEY, '{"codex":{"model":"gpt-6-luna","efforts":{"gpt-6-luna":"turbo"}},"claude":{"model":"claude-opus-5-5"}}');
  rememberAgentPick('codex', { model: 'gpt-6-sol' });
  assert.deepEqual(JSON.parse(storage.get(AGENT_PICK_STORAGE_KEY)), { codex: { model: 'gpt-6-sol' }, claude: { model: 'claude-opus-5-5' } });
});

test('rememberAgentPick: storage that refuses the write keeps the pick for this window, and writes it once it can', (t) => {
  const { storage, state } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Ffull' });
  const key = `${AGENT_PICK_STORAGE_KEY}:/work/full`;
  rememberAgentPick('codex', { model: 'gpt-6-luna', effort: 'high' });
  state.failWrites = true;
  assert.doesNotThrow(() => rememberAgentPick('codex', { model: 'gpt-6-sol', effort: 'low' }));
  assert.deepEqual(JSON.parse(storage.get(key)), { codex: { model: 'gpt-6-luna', effort: 'high' } }, 'storage still holds the older pick');
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-sol', effort: 'low' },
    'the window remembers the pick storage refused');
  rememberAgentPick('claude', { model: 'claude-opus-5-5' });
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5-5', effort: undefined }, 'and builds on it');
  // Storage accepts writes again: the next pick lands with everything remembered meanwhile.
  state.failWrites = false;
  rememberAgentPick('claude', { model: 'claude-opus-5-5', effort: 'max' });
  assert.deepEqual(JSON.parse(storage.get(key)), {
    codex: { model: 'gpt-6-sol', effort: 'low' },
    claude: { model: 'claude-opus-5-5', effort: 'max' },
  });
  // From then on storage is the source again: a pick another window wrote shows here.
  storage.set(key, JSON.stringify({ codex: { model: 'gpt-7' } }));
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-7', effort: undefined });
});

test('rememberAgentPick and lastAgentPick never throw without a usable localStorage', (t) => {
  const { state } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Fnostore', failReads: true, failWrites: true });
  assert.deepEqual(lastAgentPick('pi'), { model: undefined, effort: undefined, efforts: {} });
  assert.doesNotThrow(() => rememberAgentPick('pi', { model: 'pi/two' }));
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', effort: undefined, efforts: {} }, 'remembered for the window');
  assert.equal(state.writes, 0);
  // No storage object at all (a plain Node process).
  const working = globalThis.localStorage;
  delete globalThis.localStorage;
  assert.doesNotThrow(() => rememberAgentPick('pi', { model: 'pi/one' }));
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/one', effort: undefined, efforts: {} });
  // Storage comes back: the next pick is written, with nothing left behind in the window.
  globalThis.localStorage = working;
  state.failReads = false;
  state.failWrites = false;
  rememberAgentPick('pi', { model: 'pi/two' });
  assert.equal(state.writes, 1);
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', effort: undefined, efforts: {} });
});
