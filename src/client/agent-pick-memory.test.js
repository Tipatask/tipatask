import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENT_PICK_STORAGE_KEY, AGENT_PICK_AGENTS, AGENT_PICK_EFFORT_AGENTS,
  normalizeAgentPicks, recordAgentPick, agentPickOf, agentPickChecks,
  agentPickStorageKey, lastAgentPick, rememberAgentPick,
} from './agent-pick-memory.js';
import { BULK_MODEL_FIELDS, BULK_EFFORT_AGENTS } from './bulk-changes.js';
import { EFFORT_LEVELS } from './constants.js';

// (TPT9498) The agent menu's remembered picks: the model last picked for each agent and the
// effort last picked for each of its models, kept per project in localStorage, and the rule that
// turns them — with the values a task or a staged change already has — into the check marks of an
// agent's two flyouts.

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

test('the agents with models and with an effort setting are the bulk bar\'s', () => {
  assert.deepEqual([...AGENT_PICK_AGENTS], Object.keys(BULK_MODEL_FIELDS));
  assert.deepEqual([...AGENT_PICK_EFFORT_AGENTS], [...BULK_EFFORT_AGENTS]);
});

test('recordAgentPick: a model row sets the agent\'s last model, a level the last effort of its model', () => {
  const none = {};
  const model = recordAgentPick(none, 'codex', { model: 'gpt-6-luna' });
  assert.deepEqual(model, { codex: { model: 'gpt-6-luna' } });
  assert.deepEqual(none, {}, 'the record it was given is left as it was');
  const level = recordAgentPick(model, 'codex', { model: 'gpt-6-luna', effort: 'high' });
  assert.deepEqual(level, { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } } });
  assert.deepEqual(model, { codex: { model: 'gpt-6-luna' } });
  // Another model of the same agent: it becomes the last model, and each model keeps its own effort.
  const other = recordAgentPick(level, 'codex', { model: 'gpt-6-sol', effort: 'low' });
  assert.deepEqual(other, { codex: { model: 'gpt-6-sol', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': 'low' } } });
  // A model row alone moves the last model and leaves every effort.
  assert.deepEqual(recordAgentPick(other, 'codex', { model: 'gpt-6-luna' }),
    { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': 'low' } } });
  // Each agent has its own entry.
  assert.deepEqual(recordAgentPick(other, 'claude', { model: 'claude-opus-5-5', effort: 'max' }), {
    codex: other.codex,
    claude: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'max' } },
  });
  for (const effort of EFFORT_LEVELS) {
    assert.equal(recordAgentPick({}, 'claude', { model: 'm', effort }).claude.efforts.m, effort, `${effort} is a level`);
  }
});

test('recordAgentPick: Project default is the \'\' model and Agent default a null effort, both remembered as picks', () => {
  const projectDefault = recordAgentPick({}, 'claude', { model: '' });
  assert.deepEqual(projectDefault, { claude: { model: '' } });
  assert.equal(Object.hasOwn(projectDefault.claude, 'model'), true, 'a picked Project default is not "nothing picked"');
  const agentDefault = recordAgentPick(projectDefault, 'claude', { model: '', effort: null });
  assert.deepEqual(agentDefault, { claude: { model: '', efforts: { '': null } } });
  assert.equal(Object.hasOwn(agentDefault.claude.efforts, ''), true);
  assert.deepEqual(recordAgentPick({}, 'codex', { model: 'gpt-6-luna', effort: '' }), { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': null } } },
    'an empty effort is Agent default too');
  // A level picked with no model row (an agent whose flyout lists levels only) belongs to the
  // agent's default model, and names no last model.
  assert.deepEqual(recordAgentPick({}, 'codex', { effort: 'max' }), { codex: { efforts: { '': 'max' } } });
});

test('recordAgentPick: values are stored trimmed and lowercased, and the latest effort pick is the last key', () => {
  assert.deepEqual(recordAgentPick({}, 'codex', { model: '  gpt-6-luna ', effort: ' HIGH ' }), { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } } });
  let picks = {};
  for (const id of ['a', 'b', 'c']) picks = recordAgentPick(picks, 'claude', { model: id, effort: 'low' });
  picks = recordAgentPick(picks, 'claude', { model: 'a', effort: 'max' });
  assert.deepEqual(Object.keys(picks.claude.efforts), ['b', 'c', 'a'], 'a model picked again moves to the end');
  assert.equal(picks.claude.efforts.a, 'max');
});

test('recordAgentPick: only the latest 64 models of an agent keep an effort', () => {
  let picks = {};
  for (let i = 0; i < 70; i++) picks = recordAgentPick(picks, 'codex', { model: `model-${i}`, effort: 'medium' });
  const kept = Object.keys(picks.codex.efforts);
  assert.equal(kept.length, 64);
  assert.equal(kept[0], 'model-6', 'the oldest picks gave way');
  assert.equal(kept.at(-1), 'model-69');
  assert.equal(picks.codex.model, 'model-69');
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
    { codex: { model: 'gpt-6-sol', efforts: { 'gpt-6-luna': 'high' } } });
  // Pi has no effort setting: its row is remembered as its model, whatever rides with it.
  assert.deepEqual(recordAgentPick({}, 'pi', { model: 'openrouter/qwen/qwen3-coder', effort: 'high' }), { pi: { model: 'openrouter/qwen/qwen3-coder' } });
  assert.equal(recordAgentPick(picks, 'pi', { effort: 'high' }), picks);
});

test('normalizeAgentPicks: every field is checked on its own, so a damaged value loses only itself', () => {
  for (const raw of [null, undefined, 'claude', 7, [], [{ claude: { model: 'm' } }]]) {
    assert.deepEqual(normalizeAgentPicks(raw), {}, `${JSON.stringify(raw)} holds no picks`);
  }
  assert.deepEqual(normalizeAgentPicks({
    claude: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'max', 'claude-sonnet-5-5': 'turbo', '': null, bad: 3 }, extra: true },
    codex: { model: 9, efforts: ['high'] },
    pi: { model: ' openrouter/qwen/qwen3-coder ', efforts: { 'openrouter/qwen/qwen3-coder': 'high' } },
    human: { model: 'x' },
    gemini: { model: 'gemini-3' },
  }), {
    claude: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'max', '': null } },
    pi: { model: 'openrouter/qwen/qwen3-coder' },
  });
  assert.deepEqual(normalizeAgentPicks({ claude: 'opus', codex: null, pi: [] }), {});
  assert.deepEqual(normalizeAgentPicks({ codex: { efforts: { 'gpt-6-luna': 'HIGH' } } }), { codex: { efforts: { 'gpt-6-luna': 'high' } } });
  assert.deepEqual(normalizeAgentPicks(JSON.parse('{"codex":{"model":"__proto__","efforts":{"__proto__":"max","gpt-6-luna":"low"}}}')),
    { codex: { efforts: { 'gpt-6-luna': 'low' } } });
});

test('agentPickOf: the last model of an agent and the effort last picked for each of its models', () => {
  const picks = { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': null } }, pi: { model: 'pi/one' } };
  assert.deepEqual(agentPickOf(picks, 'codex'), { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': null } });
  assert.deepEqual(agentPickOf(picks, 'pi'), { model: 'pi/one', efforts: {} });
  assert.deepEqual(agentPickOf(picks, 'claude'), { model: undefined, efforts: {} }, 'nothing picked yet');
  assert.deepEqual(agentPickOf(null, 'codex'), { model: undefined, efforts: {} });
  assert.deepEqual(agentPickOf({ claude: { model: '' } }, 'claude'), { model: '', efforts: {} }, 'Project default is a remembered model');
  // A copy: changing it does not change the record.
  agentPickOf(picks, 'codex').efforts['gpt-6-luna'] = 'low';
  assert.equal(picks.codex.efforts['gpt-6-luna'], 'high');
});

// The Task Edit menu's shape: a Project default row ('') heads each list, the task's effort is
// always known (null = Agent default), and every agent keeps a model of its own on the task.
const CLAUDE_ROWS = ['', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

test('agentPickChecks: the task\'s own model and effort win beside its agent; its other models show the effort last picked for each', () => {
  const remembered = { model: 'claude-sonnet-5-5', efforts: { 'claude-sonnet-5-5': 'low', 'claude-opus-5-5': 'high', '': null } };
  const checks = agentPickChecks({ rows: CLAUDE_ROWS, current: true, model: 'claude-opus-5-5', effort: 'max', remembered });
  assert.equal(checks.model, 'claude-opus-5-5', 'the task\'s model, not the one picked last');
  assert.equal(checks.effort, 'max', 'the effort a model pick keeps');
  assert.deepEqual(checks.efforts, { '': null, 'claude-sonnet-5-5': 'low' },
    'no entry for the task\'s own model (it shows the task\'s Max, not the remembered High) nor for Haiku (nothing picked: the kept Max)');
  // A task on Project default at Agent default: the '' row is its own.
  const defaults = agentPickChecks({ rows: CLAUDE_ROWS, current: true, model: null, effort: null, remembered });
  assert.equal(defaults.model, null);
  assert.equal(defaults.effort, null);
  assert.deepEqual(defaults.efforts, { 'claude-opus-5-5': 'high', 'claude-sonnet-5-5': 'low' });
  // A saved model the list no longer offers checks no row; the efforts still follow the memory.
  const gone = agentPickChecks({ rows: CLAUDE_ROWS, current: true, model: 'claude-opus-4', effort: 'low', remembered });
  assert.equal(gone.model, 'claude-opus-4');
  assert.deepEqual(gone.efforts, { '': null, 'claude-opus-5-5': 'high', 'claude-sonnet-5-5': 'low' });
});

test('agentPickChecks: another agent checks the model last picked for it, else the model the task keeps for it', () => {
  const remembered = { model: 'claude-sonnet-5-5', efforts: { 'claude-sonnet-5-5': 'low' } };
  const other = agentPickChecks({ rows: CLAUDE_ROWS, current: false, model: 'claude-opus-5-5', effort: 'max', remembered });
  assert.equal(other.model, 'claude-sonnet-5-5', 'the remembered model, ahead of the one the task keeps');
  assert.deepEqual(other.efforts, { 'claude-sonnet-5-5': 'low' });
  assert.equal(other.effort, 'max', 'a model nobody picked an effort for keeps the task\'s');
  // Nothing remembered, or a remembered model the list does not offer: what the task keeps.
  for (const none of [undefined, {}, { efforts: {} }, { model: 'claude-opus-4' }, { model: 7 }]) {
    assert.equal(agentPickChecks({ rows: CLAUDE_ROWS, model: 'claude-opus-5-5', effort: 'max', remembered: none }).model, 'claude-opus-5-5');
    assert.equal(agentPickChecks({ rows: CLAUDE_ROWS, model: null, effort: null, remembered: none }).model, null, 'Project default');
  }
  // A remembered Project default is the '' row — offered here — and reads as a null model.
  assert.equal(agentPickChecks({ rows: CLAUDE_ROWS, model: 'claude-opus-5-5', effort: null, remembered: { model: '' } }).model, null);
  // The task's own model has no special place beside another agent: the remembered effort shows.
  assert.deepEqual(agentPickChecks({ rows: CLAUDE_ROWS, model: 'claude-opus-5-5', effort: 'max', remembered: { efforts: { 'claude-opus-5-5': 'low' } } }).efforts,
    { 'claude-opus-5-5': 'low' });
  // Efforts of models the list does not offer are left out.
  assert.deepEqual(agentPickChecks({ rows: CLAUDE_ROWS, model: null, effort: null, remembered: { efforts: { 'claude-opus-4': 'max', 'claude-haiku-5-5': 'low' } } }).efforts,
    { 'claude-haiku-5-5': 'low' });
});

// The bulk bar's shape: no Project default row, and a staged change that may carry no effort
// (undefined = every task keeps its own).
test('agentPickChecks: with no effort to keep, a model checks a level only when one was picked for it', () => {
  const rows = ['gpt-6.1-sol', 'gpt-6-luna'];
  const remembered = { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } };
  assert.deepEqual(agentPickChecks({ rows, remembered }), { model: 'gpt-6-luna', effort: undefined, efforts: { 'gpt-6-luna': 'high' } });
  assert.deepEqual(agentPickChecks({ rows }), { model: undefined, effort: undefined, efforts: {} }, 'nothing staged, nothing remembered: nothing checked');
  // The staged agent with a model and no effort: its own model shows the effort last picked for it.
  assert.deepEqual(agentPickChecks({ rows, current: true, model: 'gpt-6-luna', remembered }),
    { model: 'gpt-6-luna', effort: undefined, efforts: { 'gpt-6-luna': 'high' } });
  // With an effort staged, that one wins under the staged model and is kept under the rest.
  assert.deepEqual(agentPickChecks({ rows, current: true, model: 'gpt-6-luna', effort: 'low', remembered }),
    { model: 'gpt-6-luna', effort: 'low', efforts: {} });
  assert.deepEqual(agentPickChecks({ rows, current: true, model: 'gpt-6.1-sol', effort: null, remembered }),
    { model: 'gpt-6.1-sol', effort: null, efforts: { 'gpt-6-luna': 'high' } }, 'a staged Agent default is an effort too');
  // A remembered Project default is no row of this list.
  assert.equal(agentPickChecks({ rows, remembered: { model: '' } }).model, undefined);
});

test('agentPickChecks: an agent without an effort setting checks its model only', () => {
  const rows = ['pi/one', 'pi/two'];
  assert.deepEqual(agentPickChecks({ rows, model: null, effortAgent: false, remembered: { model: 'pi/two', efforts: { 'pi/two': 'high' } } }), { model: 'pi/two' });
  assert.deepEqual(agentPickChecks({ rows, current: true, model: 'pi/one', effort: 'max', effortAgent: false, remembered: { model: 'pi/two' } }), { model: 'pi/one' });
  assert.deepEqual(agentPickChecks(), { model: undefined, effort: undefined, efforts: {} }, 'no arguments: nothing to check');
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
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, efforts: {} }, 'nothing picked yet');
  rememberAgentPick('codex', { model: 'gpt-6-luna' });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', efforts: {} });
  rememberAgentPick('codex', { model: 'gpt-6-luna', effort: 'high' });
  rememberAgentPick('claude', { model: '', effort: null });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } });
  assert.deepEqual(lastAgentPick('claude'), { model: '', efforts: { '': null } });
  assert.deepEqual([...storage.keys()], [`${AGENT_PICK_STORAGE_KEY}:/work/alpha`]);
  assert.deepEqual(JSON.parse(storage.get(`${AGENT_PICK_STORAGE_KEY}:/work/alpha`)), {
    codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } },
    claude: { model: '', efforts: { '': null } },
  });
  // The window switches to another project: nothing of the first one shows, and its picks stay.
  setSearch('?projectPath=%2Fwork%2Fbeta');
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, efforts: {} });
  rememberAgentPick('codex', { model: 'gpt-6-sol', effort: 'low' });
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-sol', efforts: { 'gpt-6-sol': 'low' } });
  setSearch('?projectPath=%2Fwork%2Falpha');
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } });
  // A window without a project path (browser mode) has an entry of its own.
  setSearch('');
  assert.deepEqual(lastAgentPick('codex'), { model: undefined, efforts: {} });
  rememberAgentPick('pi', { model: 'pi/one' });
  assert.deepEqual(JSON.parse(storage.get(AGENT_PICK_STORAGE_KEY)), { pi: { model: 'pi/one' } });
  assert.equal(storage.size, 3);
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
    assert.deepEqual(lastAgentPick('codex'), { model: undefined, efforts: {} }, raw);
  }
  storage.set(AGENT_PICK_STORAGE_KEY, '{"codex":');
  rememberAgentPick('codex', { model: 'gpt-6-luna', effort: 'max' });
  assert.deepEqual(JSON.parse(storage.get(AGENT_PICK_STORAGE_KEY)), { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'max' } } });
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
  assert.deepEqual(JSON.parse(storage.get(key)), { codex: { model: 'gpt-6-luna', efforts: { 'gpt-6-luna': 'high' } } }, 'storage still holds the older pick');
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-6-sol', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': 'low' } },
    'the window remembers the pick storage refused');
  rememberAgentPick('claude', { model: 'claude-opus-5-5' });
  assert.deepEqual(lastAgentPick('claude'), { model: 'claude-opus-5-5', efforts: {} }, 'and builds on it');
  // Storage accepts writes again: the next pick lands with everything remembered meanwhile.
  state.failWrites = false;
  rememberAgentPick('claude', { model: 'claude-opus-5-5', effort: 'max' });
  assert.deepEqual(JSON.parse(storage.get(key)), {
    codex: { model: 'gpt-6-sol', efforts: { 'gpt-6-luna': 'high', 'gpt-6-sol': 'low' } },
    claude: { model: 'claude-opus-5-5', efforts: { 'claude-opus-5-5': 'max' } },
  });
  // From then on storage is the source again: a pick another window wrote shows here.
  storage.set(key, JSON.stringify({ codex: { model: 'gpt-7' } }));
  assert.deepEqual(lastAgentPick('codex'), { model: 'gpt-7', efforts: {} });
});

test('rememberAgentPick and lastAgentPick never throw without a usable localStorage', (t) => {
  const { state } = fakeWindow(t, { search: '?projectPath=%2Fwork%2Fnostore', failReads: true, failWrites: true });
  assert.deepEqual(lastAgentPick('pi'), { model: undefined, efforts: {} });
  assert.doesNotThrow(() => rememberAgentPick('pi', { model: 'pi/two' }));
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', efforts: {} }, 'remembered for the window');
  assert.equal(state.writes, 0);
  // No storage object at all (a plain Node process).
  const working = globalThis.localStorage;
  delete globalThis.localStorage;
  assert.doesNotThrow(() => rememberAgentPick('pi', { model: 'pi/one' }));
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/one', efforts: {} });
  // Storage comes back: the next pick is written, with nothing left behind in the window.
  globalThis.localStorage = working;
  state.failReads = false;
  state.failWrites = false;
  rememberAgentPick('pi', { model: 'pi/two' });
  assert.equal(state.writes, 1);
  assert.deepEqual(lastAgentPick('pi'), { model: 'pi/two', efforts: {} });
});
