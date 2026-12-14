'use strict';

// (C1504) Parser tests for model-registry.js and the Claude discovery seams — no real CLI spawns.
// Fixtures are modeled on what installed CLIs actually carry: the model table embedded in the
// Claude CLI bundle (2.1.263–2.1.337), the `initialize` model listing of Claude CLI 2.1.339, and a
// real `codex debug models` response (see tt-task-agent.md § Model Registry).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseClaudeModelTable,
  parseClaudeModelListing,
  claudeListingComplete,
  buildClaudeModelList,
  isAliasOnly,
  parseCodexCatalog,
  codexCatalogEntry,
  fallbackModels,
  versionTuple,
  compareVersions,
  CLAUDE_ALIASES,
} = require('./model-registry');

// A slice of real records as they appear (minified, comma-joined) in the installed binary,
// including a `mythos` row that must be dropped, and TWO opus versions (isLatest goes to the
// newer one only).
const CLAUDE_FIXTURE = [
  'id:"claude-3-5-haiku",family:"haiku",display_name:"Haiku 3.5"',
  'id:"claude-haiku-4-5",family:"haiku",display_name:"Haiku 4.5"',
  'id:"claude-opus-4-8",family:"opus",display_name:"Opus 4.8",knowledge_cutoff:"January 2026"',
  'id:"claude-opus-5",family:"opus",display_name:"Opus 5",knowledge_cutoff:"May 2026"',
  'id:"claude-sonnet-4-6",family:"sonnet",display_name:"Sonnet 4.6"',
  'id:"claude-fable-5-1",family:"fable",display_name:"Fable 5.1"',
  'id:"claude-mythos-5",family:"mythos",display_name:"Mythos 5",knowledge_cutoff:"January 2026"',
].join(',');

test('parseClaudeModelTable: drops non-public families (mythos), keeps public ones', () => {
  const rows = parseClaudeModelTable(CLAUDE_FIXTURE);
  assert.ok(!rows.some(r => r.id.includes('mythos')), 'mythos must be filtered out');
  assert.strictEqual(rows.length, 6, 'the 6 public-family rows survive, the 1 mythos row does not');
  assert.ok(rows.some(r => r.id === 'claude-opus-5'));
});

test('parseClaudeModelTable: isLatest only on the newest id within a family', () => {
  const rows = parseClaudeModelTable(CLAUDE_FIXTURE);
  const opusRows = rows.filter(r => r.id === 'claude-opus-4-8' || r.id === 'claude-opus-5');
  assert.strictEqual(opusRows.length, 2);
  const latest = opusRows.find(r => r.id === 'claude-opus-5');
  const older = opusRows.find(r => r.id === 'claude-opus-4-8');
  assert.strictEqual(latest.isLatest, true, 'Opus 5 is newer than Opus 4.8');
  assert.strictEqual(older.isLatest, false);
});

test('parseClaudeModelTable: sorted newest-first within a family', () => {
  const rows = parseClaudeModelTable(CLAUDE_FIXTURE);
  const opusIds = rows.filter(r => r.id.startsWith('claude-opus')).map(r => r.id);
  assert.deepStrictEqual(opusIds, ['claude-opus-5', 'claude-opus-4-8']);
});

test('parseClaudeModelTable: de-dupes a record matched twice (chunk-boundary rescan)', () => {
  const doubled = CLAUDE_FIXTURE + ',' + CLAUDE_FIXTURE.split(',').slice(0, 3).join(',');
  const rows = parseClaudeModelTable(doubled);
  const ids = rows.map(r => r.id);
  assert.strictEqual(new Set(ids).size, ids.length, 'no duplicate ids');
});

test('parseClaudeModelTable: empty/garbage input returns []', () => {
  assert.deepStrictEqual(parseClaudeModelTable(''), []);
  assert.deepStrictEqual(parseClaudeModelTable('not a model table at all'), []);
  assert.deepStrictEqual(parseClaudeModelTable(undefined), []);
});

test('buildClaudeModelList: aliases always present and isLatest, even with no scan text', () => {
  const list = buildClaudeModelList('');
  assert.deepStrictEqual(list, CLAUDE_ALIASES);
  assert.ok(list.every(m => m.isLatest));
  assert.ok(list.some(m => m.id === 'opusplan'), 'opusplan alias must always be present');
});

test('buildClaudeModelList: aliases precede scanned rows', () => {
  const list = buildClaudeModelList(CLAUDE_FIXTURE);
  assert.strictEqual(list[0].id, 'opusplan');
  assert.ok(list.length > CLAUDE_ALIASES.length);
});

// The `models` of Claude CLI 2.1.339's stream-JSON `initialize` reply (what its /model picker
// offers), trimmed to the fields the registry reads plus one capability field. The bundle of this
// build holds no `id:"…",family:"…"` records any more.
const CLAUDE_LISTING_FIXTURE = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'For complex work and everyday tasks', supportsEffort: true },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'For your toughest challenges' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Most efficient for simpler tasks' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest for quick answers' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', overflow: true },
  { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', overflow: true },
  { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', overflow: true },
  { value: 'claude-opus-5', resolvedModel: 'claude-opus-5', displayName: 'Opus 5', overflow: true },
  { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', overflow: true },
  { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8', displayName: 'Opus 4.8', overflow: true },
  { value: 'claude-opus-4-7', resolvedModel: 'claude-opus-4-7', displayName: 'Opus 4.7', overflow: true },
  { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', displayName: 'Opus 4.6', overflow: true },
  { value: 'claude-sonnet-4-6', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', overflow: true },
];

const LISTING_IDS = [
  'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
  'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6',
  'claude-haiku-5-5', 'claude-haiku-4-5-20251001',
  'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5',
];

// An older listing: no `resolvedModel`, alias rows named by family only.
const OLD_LISTING_FIXTURE = [
  { value: 'default', displayName: 'Default (recommended)' },
  { value: 'opus', displayName: 'Opus' },
  { value: 'sonnet', displayName: 'Sonnet' },
  { value: 'claude-opus-4-1', displayName: 'Opus 4.1' },
];

test('parseClaudeModelListing: alias rows give the version they run, the Default row is skipped', () => {
  const rows = parseClaudeModelListing(CLAUDE_LISTING_FIXTURE);
  assert.deepStrictEqual(rows.map(r => r.id), LISTING_IDS, 'family order, newest first within each family');
  const byId = new Map(rows.map(r => [r.id, r]));
  assert.strictEqual(byId.get('claude-opus-5-5').label, 'Opus 5.5', 'labeled by the alias row, never "Default (recommended)"');
  assert.strictEqual(byId.get('claude-haiku-4-5-20251001').label, 'Haiku 4.5');
  assert.deepStrictEqual(rows.filter(r => r.isLatest).map(r => r.id),
    ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2']);
});

test('parseClaudeModelListing: skips suffixed ids, non-version names, other families and junk', () => {
  const rows = parseClaudeModelListing([
    { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus 5.5 (1M context)' },
    { value: 'opusplan', resolvedModel: 'claude-opus-5-5', displayName: 'Opus Plan Mode' },
    { value: 'claude-mythos-5-2', resolvedModel: 'claude-mythos-5-2', displayName: 'Mythos 5.2' },
    { value: 'claude-opus-4-5', displayName: 'Opus 4.5' },
    null, 'opus', { value: 'claude-opus-4-1' }, { displayName: 'Opus 4' },
  ]);
  assert.deepStrictEqual(rows, [{ id: 'claude-opus-4-5', label: 'Opus 4.5', isLatest: true }]);
  for (const junk of [null, undefined, {}, 'models', [null]]) assert.deepStrictEqual(parseClaudeModelListing(junk), []);
});

test('claudeListingComplete: only a listing that resolves its aliases replaces the bundle scan', () => {
  assert.strictEqual(claudeListingComplete(CLAUDE_LISTING_FIXTURE), true);
  assert.strictEqual(claudeListingComplete(OLD_LISTING_FIXTURE), false, 'older CLI: no resolvedModel');
  assert.strictEqual(claudeListingComplete([{ value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' }]), false,
    'no version row at all');
  for (const missing of [null, undefined, []]) assert.strictEqual(claudeListingComplete(missing), false);
});

test('buildClaudeModelList: merges the listing with scanned table rows, the listing first', () => {
  const list = buildClaudeModelList(CLAUDE_FIXTURE, OLD_LISTING_FIXTURE);
  assert.deepStrictEqual(list.slice(0, CLAUDE_ALIASES.length), CLAUDE_ALIASES);
  const ids = list.slice(CLAUDE_ALIASES.length).map(m => m.id);
  assert.deepStrictEqual(ids.filter(id => id.includes('opus')), ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-1']);
  assert.strictEqual(new Set(ids).size, ids.length);
  const current = buildClaudeModelList('', CLAUDE_LISTING_FIXTURE);
  assert.deepStrictEqual(current.slice(CLAUDE_ALIASES.length).map(m => m.id), LISTING_IDS);
  const relabeled = buildClaudeModelList('id:"claude-opus-5",family:"opus",display_name:"Opus 5 (table)"', CLAUDE_LISTING_FIXTURE);
  assert.strictEqual(relabeled.find(m => m.id === 'claude-opus-5').label, 'Opus 5', 'the listing name wins');
});

test('isAliasOnly: a Claude list with no concrete version', () => {
  assert.strictEqual(isAliasOnly('claude', CLAUDE_ALIASES), true);
  assert.strictEqual(isAliasOnly('claude', [{ id: 'opus' }]), true);
  assert.strictEqual(isAliasOnly('claude', buildClaudeModelList('', CLAUDE_LISTING_FIXTURE)), false);
  assert.strictEqual(isAliasOnly('claude', []), false, 'empty is a failed probe, not an alias-only list');
  assert.strictEqual(isAliasOnly('codex', [{ id: 'opus' }]), false, 'only Claude has the hardcoded aliases');
});

test('versionTuple/compareVersions: multi-part versions compare correctly', () => {
  assert.deepStrictEqual(versionTuple('Opus 4.8'), [4, 8]);
  assert.deepStrictEqual(versionTuple('Opus 5'), [5]);
  assert.deepStrictEqual(versionTuple('Fable 5.1'), [5, 1]);
  assert.ok(compareVersions([5], [4, 8]) > 0, '5 > 4.8');
  assert.ok(compareVersions([4, 8], [4, 10]) < 0, '4.8 < 4.10');
  assert.strictEqual(compareVersions([5], [5]), 0);
});

// Real `codex debug models` shape (trimmed to the fields parseCodexCatalog reads).
const CODEX_FIXTURE = {
  models: [
    { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide', priority: 3 },
    { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list', priority: 6 },
    { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list', priority: 7 },
    { slug: 'gpt-5.6-luna', display_name: 'GPT-5.6-Luna', visibility: 'list', priority: 8 },
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list', priority: 12 },
    { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4-Mini', visibility: 'list', priority: 23 },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', priority: 43 },
  ],
};

test('parseCodexCatalog: filters hidden models, sorts by priority, flags top as isLatest', () => {
  const models = parseCodexCatalog(CODEX_FIXTURE);
  assert.deepStrictEqual(models.map(m => m.id), ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini']);
  assert.strictEqual(models[0].isLatest, true);
  assert.ok(models.slice(1).every(m => !m.isLatest));
  assert.strictEqual(models[0].label, 'GPT-5.6-Sol');
});

test('parseCodexCatalog: malformed input returns [] instead of throwing', () => {
  assert.deepStrictEqual(parseCodexCatalog(null), []);
  assert.deepStrictEqual(parseCodexCatalog({}), []);
  assert.deepStrictEqual(parseCodexCatalog({ models: 'not-an-array' }), []);
  assert.deepStrictEqual(parseCodexCatalog({ models: [{ slug: '', visibility: 'list' }] }), []);
});

test('fallbackModels: ids from config, label=id, first entry isLatest', () => {
  const config = { CLAUDE_MODELS: ['opusplan', 'claude-opus-5'], CODEX_MODELS: ['gpt-5.6-sol', 'gpt-5.5'] };
  const claude = fallbackModels('claude', config);
  assert.deepStrictEqual(claude, [
    { id: 'opusplan', label: 'opusplan', isLatest: true },
    { id: 'claude-opus-5', label: 'claude-opus-5', isLatest: false },
  ]);
  const codex = fallbackModels('codex', config);
  assert.strictEqual(codex[0].id, 'gpt-5.6-sol');
  assert.strictEqual(codex[0].isLatest, true);
  assert.deepStrictEqual(fallbackModels('pi', config), []);
});

// (TPT9215) pickServedModel(): the explicit model a launch with none of its own should pass.
test('pickServedModel: live catalog without the config model → catalog top model', () => {
  const { pickServedModel } = require('./model-registry');
  const entry = { source: 'probe', models: [
    { id: 'gpt-6-astra', isLatest: false }, { id: 'gpt-6.1-sol', isLatest: true },
  ] };
  assert.equal(pickServedModel(entry, 'gpt-5.5'), 'gpt-6.1-sol');
  assert.equal(pickServedModel(entry, ''), 'gpt-6.1-sol', 'no config model at all');
  assert.equal(pickServedModel(entry, 'gpt-6-astra'), '', 'a listed config model is kept');
  assert.equal(pickServedModel({ source: 'probe', models: [{ id: 'only', isLatest: false }] }, 'x'), 'only',
    'no isLatest flag → first entry');
});

test('pickServedModel: no live catalog → no override', () => {
  const { pickServedModel } = require('./model-registry');
  assert.equal(pickServedModel(null, 'gpt-5.5'), '');
  assert.equal(pickServedModel({ source: 'fallback', models: [{ id: 'gpt-6.1-sol', isLatest: true }] }, 'gpt-5.5'), '');
  assert.equal(pickServedModel({ source: 'probe', models: [] }, 'gpt-5.5'), '');
});

test('Claude CLI read: one control session gives the /model listing, the version and the applied defaults', async t => {
  const ClaudeAgent = require('./claude-agent');
  const BaseTaskAgent = require('./base-agent');
  let reply = (frames) => ({ status: 0, output: frames.map(f => JSON.stringify(f)).join('\n') });
  const success = (id, response) => ({ type: 'control_response', response: { request_id: id, subtype: 'success', response } });
  let frames = [
    { type: 'system', subtype: 'status' },
    success('defaults', {
      effective: { model: 'opus', effortLevel: 'high' },
      applied: { model: 'resolved-opus', effort: 'medium', other: 'excluded' },
    }),
    success('models', { models: CLAUDE_LISTING_FIXTURE, claude_code_version: '2.1.339', commands: [] }),
  ];
  const requests = [];
  t.mock.method(BaseTaskAgent, 'runCliProbe', async (_bin, args, options) => {
    requests.push(options.input.trim().split('\n').map(line => JSON.parse(line).request.subtype));
    assert.ok(!args.includes('--model') && !args.includes('--effort'));
    return reply(frames);
  });
  assert.deepEqual(await ClaudeAgent._readCliModels(process.execPath), {
    models: CLAUDE_LISTING_FIXTURE, version: '2.1.339', defaults: { model: 'resolved-opus', effort: 'medium' },
  });
  assert.deepEqual(requests, [['initialize', 'get_settings']]);

  frames = [{ type: 'control_response', response: { request_id: 'models', subtype: 'error', error: 'unknown request' } },
    success('defaults', { applied: { model: 'claude-opus-5', effort: 'high' } })];
  assert.deepEqual(await ClaudeAgent._readCliModels(process.execPath),
    { models: null, version: null, defaults: { model: 'claude-opus-5', effort: 'high' } }, 'each reply stands alone');
  reply = () => ({ status: 1, output: '' });
  assert.equal(await ClaudeAgent._readCliModels(process.execPath), null);
});

// Writes `text` to a scratch file standing in for the CLI bundle the probe scans.
function bundleFixture(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-claude-bundle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(`var x=[{${text}}];`, 'latin1'), Buffer.alloc(64)]));
  return file;
}

test('Claude discovery: a listing that resolves its aliases is used without scanning the bundle', async t => {
  const ClaudeAgent = require('./claude-agent');
  const defaults = { model: 'claude-opus-5-5', effort: 'medium' };
  t.mock.method(ClaudeAgent, '_readCliModels', async () => ({ models: CLAUDE_LISTING_FIXTURE, version: '2.1.339', defaults }));
  const scan = t.mock.method(ClaudeAgent, '_scanBinaryForModelTable', async () => CLAUDE_FIXTURE);
  const result = await ClaudeAgent._discoverModels(bundleFixture(t, ''));
  assert.equal(scan.mock.callCount(), 0);
  assert.deepEqual(result.models.map(m => m.id), [...CLAUDE_ALIASES.map(a => a.id), ...LISTING_IDS]);
  assert.equal(result.models.find(m => m.id === 'claude-opus-5-5').label, 'Opus 5.5');
  assert.deepEqual([result.version, result.defaults], ['2.1.339', defaults]);
});

test('Claude discovery: an older CLI is read from the model table in its bundle', async t => {
  const ClaudeAgent = require('./claude-agent');
  t.mock.method(ClaudeAgent, '_readCliModels', async () => ({ models: OLD_LISTING_FIXTURE, version: '2.1.263', defaults: null }));
  const result = await ClaudeAgent._discoverModels(bundleFixture(t, CLAUDE_FIXTURE));
  const concrete = result.models.slice(CLAUDE_ALIASES.length).map(m => m.id);
  assert.deepEqual(concrete, ['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-1', 'claude-sonnet-4-6',
    'claude-haiku-4-5', 'claude-3-5-haiku', 'claude-fable-5-1']);
  assert.equal(result.defaults, null);
});

test('Claude discovery: nothing matched leaves the aliases alone', async t => {
  const ClaudeAgent = require('./claude-agent');
  t.mock.method(ClaudeAgent, '_readCliModels', async () => null);
  const result = await ClaudeAgent._discoverModels(bundleFixture(t, 'id:"claude-opus-5",family:"opus"'));
  assert.deepEqual(result, { models: CLAUDE_ALIASES, defaults: null, version: null });
  assert.strictEqual(isAliasOnly('claude', result.models), true);
});

test('Codex defaults follow effective config, then the selected model in the CLI picker', async () => {
  const CodexAgent = require('./codex-agent');
  const config = {};
  let closed = false;
  const openRpc = () => ({
    initialized() {}, close() { closed = true; },
    async request(method, params) {
      if (method === 'initialize') return {};
      if (method === 'config/read') return { config };
      assert.equal(method, 'model/list');
      if (params.cursor) return { data: [{ id: 'other', defaultReasoningEffort: 'medium' }] };
      return { nextCursor: 'next', data: [{ id: 'recommended', isDefault: true, defaultReasoningEffort: 'low' }] };
    },
  });
  async function defaults() {
    closed = false;
    const result = await CodexAgent._readModelSettings('codex', {}, openRpc);
    assert.equal(closed, true);
    return result.defaults;
  }
  assert.deepEqual(await defaults(), { model: 'recommended', effort: 'low' });
  config.model = 'other';
  assert.deepEqual(await defaults(), { model: 'other', effort: 'medium' });
  config.model_reasoning_effort = 'xhigh';
  assert.deepEqual(await defaults(), { model: 'other', effort: 'xhigh' });
});

test('older Codex catalog uses the configured model and its native default effort', () => {
  const catalog = { models: [
    { slug: 'first', visibility: 'list', priority: 1, default_reasoning_level: 'low' },
    { slug: 'other', visibility: 'list', priority: 2, default_reasoning_level: 'medium' },
  ] };
  assert.deepEqual(codexCatalogEntry(catalog, {}).defaults, { model: 'first', effort: 'low' });
  assert.deepEqual(codexCatalogEntry(catalog, { model: 'other' }).defaults, { model: 'other', effort: 'medium' });
  assert.deepEqual(codexCatalogEntry(catalog, { model_provider: 'private', model: 'custom', model_reasoning_effort: 'max' }).defaults,
    { model: 'custom', effort: 'max' });
  assert.deepEqual(codexCatalogEntry(catalog, null).defaults, { model: null, effort: null });
});
