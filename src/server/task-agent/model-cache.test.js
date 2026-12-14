'use strict';

// (C1504) Cache/coalescing/disk-persistence tests for model-registry.js's resolveModels(),
// using a FakeAgent (same style as cached-detect.test.js's FakeAgent for detect()).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BaseTaskAgent = require('./base-agent');
const modelRegistry = require('./model-registry');
const { resolveModels, TTL_MS, FALLBACK_TTL_MS, _resetForTest } = modelRegistry;

function makeConfig(userDataRoot) {
  return {
    USER_DATA_ROOT: userDataRoot,
    CLAUDE_MODELS: ['opusplan', 'claude-opus-5'],
    CODEX_MODELS: ['gpt-5.6-sol', 'gpt-5.5'],
  };
}

// probeFn: () => models[] | throws. keyFn: () => string.
class FakeAgent extends BaseTaskAgent {
  constructor(id, probeFn, keyFn = () => '') {
    super(id, 'Fake');
    this._probeFn = probeFn;
    this._keyFn = keyFn;
    this.probeCalls = 0;
  }
  async probeModels() {
    this.probeCalls += 1;
    return this._probeFn();
  }
  getModelProbeKey() {
    return this._keyFn();
  }
}

function tmpUserDataRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tt-model-cache-'));
}

test('cold probe caches, second call within TTL is served from memory (no re-probe)', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  const agent = new FakeAgent('fake', () => [{ id: 'm1', label: 'M1', isLatest: true }]);

  const first = await resolveModels(agent, config);
  assert.strictEqual(first.source, 'probe');
  assert.strictEqual(agent.probeCalls, 1);

  const second = await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1, 'fresh cache hit must not re-probe');
  assert.deepStrictEqual(second.models, first.models);
});

test('10 concurrent callers coalesce onto exactly one probe', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  let resolveProbe;
  const gate = new Promise((r) => { resolveProbe = r; });
  const agent = new FakeAgent('fake', async () => { await gate; return [{ id: 'm1', label: 'M1', isLatest: true }]; });

  const calls = Array.from({ length: 10 }, () => resolveModels(agent, config));
  // let the microtask queue settle so all 10 calls have registered before the probe resolves
  await new Promise((r) => setImmediate(r));
  resolveProbe();
  const results = await Promise.all(calls);
  assert.strictEqual(agent.probeCalls, 1, 'concurrent callers must share one in-flight probe');
  assert.ok(results.every(r => r.source === 'probe'));
});

test('force:true bypasses a fresh cache and re-probes', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  const agent = new FakeAgent('fake', () => [{ id: 'm1', label: 'M1', isLatest: true }]);

  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1);
  await resolveModels(agent, config, { force: true });
  assert.strictEqual(agent.probeCalls, 2, 'force must bypass TTL freshness');
});

test('empty probe result falls back to the static config list', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  const agent = new FakeAgent('claude', () => []);

  const entry = await resolveModels(agent, config);
  assert.strictEqual(entry.source, 'fallback');
  assert.deepStrictEqual(entry.models.map(m => m.id), config.CLAUDE_MODELS);
});

test('throwing probe falls back to the static config list, never rejects', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  const agent = new FakeAgent('codex', () => { throw new Error('boom'); });

  const entry = await resolveModels(agent, config);
  assert.strictEqual(entry.source, 'fallback');
  assert.deepStrictEqual(entry.models.map(m => m.id), config.CODEX_MODELS);
});

test('changed probe key (CLI auto-updated) re-probes even though TTL has not expired', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  let key = 'v1';
  const agent = new FakeAgent('fake', () => [{ id: 'm1', label: 'M1', isLatest: true }], () => key);

  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1);
  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1, 'unchanged key within TTL — no re-probe');

  key = 'v2';
  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 2, 'changed key must invalidate the cache immediately');
});

test('disk round-trip: a fresh process (cleared in-memory cache) hydrates from the written file', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  const agent = new FakeAgent('fake', () => [{ id: 'm1', label: 'M1', isLatest: true }]);

  await resolveModels(agent, config);
  assert.ok(fs.existsSync(path.join(dir, 'model-registry.json')), 'probe result must be persisted to disk');

  // Simulate a fresh process: wipe in-memory state only, disk file stays.
  _resetForTest();
  const agent2 = new FakeAgent('fake', () => { throw new Error('must not re-probe — disk cache is fresh'); });
  const entry = await resolveModels(agent2, config);
  assert.strictEqual(entry.source, 'probe');
  assert.strictEqual(agent2.probeCalls, 0, 'a fresh in-memory cache must hydrate from disk before probing');
});

test('TTL expiry triggers a re-probe; fallback entries expire far sooner than real probes', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = makeConfig(dir);
  t.mock.timers.enable({ apis: ['Date'] });

  const probeAgent = new FakeAgent('fake', () => [{ id: 'm1', label: 'M1', isLatest: true }]);
  await resolveModels(probeAgent, config);
  t.mock.timers.tick(TTL_MS - 1000);
  await resolveModels(probeAgent, config);
  assert.strictEqual(probeAgent.probeCalls, 1, 'still fresh just under the 24h TTL');
  t.mock.timers.tick(2000);
  await resolveModels(probeAgent, config);
  assert.strictEqual(probeAgent.probeCalls, 2, 'expired past the 24h TTL — must re-probe');

  _resetForTest();
  const fallbackAgent = new FakeAgent('fake2', () => []);
  await resolveModels(fallbackAgent, config);
  t.mock.timers.tick(FALLBACK_TTL_MS + 1000);
  await resolveModels(fallbackAgent, config);
  assert.strictEqual(fallbackAgent.probeCalls, 2, 'a fallback result must retry well before 24h');
  t.mock.timers.reset();
});

const CLAUDE_DEFAULTS = { model: 'claude-opus-5-5', effort: 'medium' };
const CLAUDE_VERSIONS = [{ id: 'claude-opus-5-5', label: 'Opus 5.5', isLatest: true }, { id: 'claude-opus-5', label: 'Opus 5', isLatest: false }];

test('an alias-only Claude list is kept but cached briefly, logged once per CLI build', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => { _resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  const config = makeConfig(dir);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  t.mock.timers.enable({ apis: ['Date'] });
  let probe = () => ({ models: modelRegistry.buildClaudeModelList(''), defaults: CLAUDE_DEFAULTS, version: '2.1.339' });
  const agent = new FakeAgent('claude', () => probe(), () => 'claude-key');

  const entry = await resolveModels(agent, config);
  assert.strictEqual(entry.source, 'fallback', 'not a live catalog');
  assert.deepStrictEqual(entry.models, modelRegistry.CLAUDE_ALIASES, 'the aliases stay so tasks can start');
  assert.deepStrictEqual(entry.defaults, CLAUDE_DEFAULTS);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /^\[model-registry\] claude: .*no concrete model versions for CLI 2\.1\.339/);

  t.mock.timers.tick(FALLBACK_TTL_MS - 1000);
  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1, 'still within the short TTL');
  t.mock.timers.tick(2000);
  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 2, 'probed again after the short TTL, not after 24 h');
  assert.strictEqual(warnings.length, 1, 'the same CLI build is reported once');

  probe = () => ({ models: [...modelRegistry.CLAUDE_ALIASES, ...CLAUDE_VERSIONS], defaults: CLAUDE_DEFAULTS, version: '2.1.339' });
  t.mock.timers.tick(FALLBACK_TTL_MS + 1000);
  const healed = await resolveModels(agent, config);
  assert.strictEqual(healed.source, 'probe');
  assert.ok(healed.models.some(m => m.id === 'claude-opus-5-5'));
  t.mock.timers.reset();
});

test('a Claude bundle with no model records yields a short-lived alias entry and the log line', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => { _resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  const config = makeConfig(dir);
  const bundle = path.join(dir, 'claude-2.1.339');
  fs.writeFileSync(bundle, Buffer.concat([Buffer.alloc(32), Buffer.from('claude-opus-5-5claude-sonnet-5-5display_nameOpus 5.5', 'latin1')]));
  const ClaudeAgent = require('./claude-agent');
  const agent = new ClaudeAgent();
  t.mock.method(ClaudeAgent, '_readCliModels', async () => null);
  t.mock.method(agent, 'probeModels', () => ClaudeAgent._discoverModels(bundle));
  t.mock.method(agent, 'getModelProbeKey', () => `${bundle}:64`);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));

  const entry = await resolveModels(agent, config);
  assert.deepStrictEqual(entry.models, modelRegistry.CLAUDE_ALIASES);
  assert.strictEqual(entry.source, 'fallback');
  assert.deepStrictEqual(warnings.map(w => w.includes(`CLI ${bundle}:64`)), [true], 'an unknown version names the probed build');
  const disk = JSON.parse(fs.readFileSync(path.join(dir, 'model-registry.json'), 'utf8'));
  assert.strictEqual(disk.claude.source, 'fallback');
});

test('an alias-only Claude entry an older build stored as a probe is probed again at once', async (t) => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => { _resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  const config = makeConfig(dir);
  const file = path.join(dir, 'model-registry.json');
  fs.writeFileSync(file, JSON.stringify({ claude: {
    models: modelRegistry.CLAUDE_ALIASES, defaults: CLAUDE_DEFAULTS, source: 'probe', probedAt: Date.now(), key: 'claude-key',
  } }));
  const models = [...modelRegistry.CLAUDE_ALIASES, ...CLAUDE_VERSIONS];
  const agent = new FakeAgent('claude', () => ({ models, defaults: CLAUDE_DEFAULTS }), () => 'claude-key');

  assert.deepStrictEqual(modelRegistry.peekModels('claude', config), modelRegistry.CLAUDE_ALIASES, 'cache-only reads still serve it');
  const entry = await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1, 'same CLI build and well inside 24 h, yet probed again');
  assert.strictEqual(entry.source, 'probe');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).claude.models, models);
  await resolveModels(agent, config);
  assert.strictEqual(agent.probeCalls, 1, 'the healed entry is fresh');
});

test('a fresh legacy catalog is re-probed once and persists the discovered defaults', async t => {
  _resetForTest();
  const dir = tmpUserDataRoot();
  t.after(() => { _resetForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
  const cfg = makeConfig(dir);
  const models = [{ id: 'test-model', label: 'Test model', isLatest: true }];
  fs.writeFileSync(path.join(dir, 'model-registry.json'), JSON.stringify({
    claude: { models, source: 'probe', key: '', probedAt: Date.now() },
  }));
  const defaults = { model: 'test-model', effort: 'medium' };
  const agent = new FakeAgent('claude', () => ({ models, defaults }));
  assert.deepEqual((await resolveModels(agent, cfg)).defaults, defaults);
  _resetForTest();
  assert.deepEqual((await resolveModels(agent, cfg)).defaults, defaults);
  assert.equal(agent.probeCalls, 1);
});
