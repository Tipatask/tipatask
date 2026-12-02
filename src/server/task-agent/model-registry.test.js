'use strict';

// (C1504) Pure-parser tests for model-registry.js — no I/O, no CLI spawns. Fixture text is
// modeled on the ACTUAL installed Claude CLI binary (2.1.263) and a real `codex debug models`
// response, both captured live during development (see tt-task-agent.md).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  parseClaudeModelTable,
  buildClaudeModelList,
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

test('Claude defaults use only applied settings from the matching control reply', async t => {
  const ClaudeAgent = require('./claude-agent');
  const BaseTaskAgent = require('./base-agent');
  t.mock.method(BaseTaskAgent, 'runCliProbe', async (_bin, args, options) => {
    assert.equal(JSON.parse(options.input).request.subtype, 'get_settings');
    assert.ok(!args.includes('--model') && !args.includes('--effort'));
    return { status: 0, output: JSON.stringify({ type: 'control_response', response: {
      request_id: 'defaults', subtype: 'success', response: {
        effective: { model: 'opus', effortLevel: 'high' },
        applied: { model: 'resolved-opus', effort: 'medium', other: 'excluded' },
      },
    } }) };
  });
  assert.deepEqual(await ClaudeAgent._readDefaults(process.execPath), { model: 'resolved-opus', effort: 'medium' });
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
