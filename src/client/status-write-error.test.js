import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { statusWriteErrorText } from './status-write-error.js';
import { t, setLocale, getLocale, LOCALES } from './i18n.js';

// (TPT9564) The Workflow settings' text for a failed status write: the API's name and color
// rule codes in the project language, any other refusal in the server's own words, the
// generic "Failed to save" only when there are none. Both transports keep the code.

const RULE_KEYS = {
  status_name_required: 'settings.workflow.nameRequired',
  status_name_too_long: 'settings.workflow.nameTooLong',
  status_name_characters: 'settings.workflow.nameCharacters',
  status_color_invalid: 'settings.workflow.colorInvalid',
};
const IPC_PREFIX = "Error invoking remote method 'api:statuses.update': Error: ";

function inLocale(lang, run) {
  const before = getLocale();
  setLocale(lang);
  try { return run(); } finally { setLocale(before); }
}

test('each rule code reads in every project language, never as the generic failure', () => {
  for (const lang of Object.keys(LOCALES)) {
    inLocale(lang, () => {
      for (const [code, key] of Object.entries(RULE_KEYS)) {
        const text = statusWriteErrorText({ code, message: 'name must not contain <, >, " or control characters' }, t);
        assert.equal(text, LOCALES[lang][key], `${lang} ${code}`);
        assert.ok(text && text !== LOCALES[lang]['settings.workflow.saveFailed'], `${lang} ${code}`);
      }
    });
  }
  // The characters message names the characters, in every language.
  for (const lang of Object.keys(LOCALES)) assert.match(LOCALES[lang]['settings.workflow.nameCharacters'], /<.*>.*"/, lang);
});

test('another refusal shows the server text without the IPC prefix; no text shows Failed to save', async () => {
  const { errorDetail } = await import('./api-client.js?tpt9564-detail');
  const duplicate = new Error(`${IPC_PREFIX}A status named "review" already exists in this project`);
  assert.equal(statusWriteErrorText(duplicate, t, errorDetail), 'A status named "review" already exists in this project');
  assert.equal(statusWriteErrorText({ code: 'ECONNREFUSED', message: 'fetch failed' }, t, errorDetail), 'fetch failed');
  assert.equal(statusWriteErrorText(new Error(''), t, errorDetail), t('settings.workflow.saveFailed'));
  assert.equal(statusWriteErrorText(undefined, t, errorDetail), t('settings.workflow.saveFailed'));
  // A code that is a property every object inherits is not a rule.
  for (const code of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(statusWriteErrorText({ code, message: 'server text' }, t), 'server text', code);
  }
});

test('Electron: a refused status write keeps its code, and saved statuses pass through', async () => {
  const calls = [];
  const answers = [
    { _ipcError: { message: 'name must not contain <, >, " or control characters', code: 'status_name_characters', statusCode: 400, networkError: false } },
    { _ipcError: { message: 'color must be null or a palette token', code: 'status_color_invalid', statusCode: 400, networkError: false } },
    { id: 7, name: "Won't fix", color: 'peach' },
    { id: 7, name: 'R&D', color: 'peach' },
  ];
  globalThis.window = { electronAPI: { api: { statuses: {
    async create(fields, opts) { calls.push(['create', fields, opts]); return answers.shift(); },
    async update(id, fields, opts) { calls.push(['update', id, fields, opts]); return answers.shift(); },
  } } } };
  try {
    const { api } = await import('./api-client.js?tpt9564-electron');
    await assert.rejects(api.statuses.create({ name: '<img src=x>', color: 'blue' }), (err) => {
      assert.equal(err.code, 'status_name_characters');
      assert.equal(err.statusCode, 400);
      assert.equal(statusWriteErrorText(err, t), LOCALES.en['settings.workflow.nameCharacters']);
      return true;
    });
    await assert.rejects(api.statuses.update(7, { color: '#fff' }), (err) => {
      assert.equal(inLocale('uk', () => statusWriteErrorText(err, t)), LOCALES.uk['settings.workflow.colorInvalid']);
      return true;
    });
    assert.deepEqual(await api.statuses.create({ name: "Won't fix", color: 'peach' }), { id: 7, name: "Won't fix", color: 'peach' });
    assert.deepEqual(await api.statuses.update(7, { name: 'R&D' }), { id: 7, name: 'R&D', color: 'peach' });
    assert.deepEqual(calls, [
      ['create', { name: '<img src=x>', color: 'blue' }, { errorAsValue: true }],
      ['update', 7, { color: '#fff' }, { errorAsValue: true }],
      ['create', { name: "Won't fix", color: 'peach' }, { errorAsValue: true }],
      ['update', 7, { name: 'R&D' }, { errorAsValue: true }],
    ]);
  } finally {
    delete globalThis.window;
  }
});

test('browser mode: the proxy answer carries the code to the same text', async () => {
  const savedFetch = globalThis.fetch;
  const hadLocation = Object.hasOwn(globalThis, 'location');
  const savedLocation = globalThis.location;
  globalThis.location = { search: '?projectPath=%2Ftmp%2Fproject' }; // utils.js projectHeader()
  const requests = [];
  globalThis.fetch = async (url, opts) => {
    requests.push([opts.method, url, opts.body, opts.headers['x-tipatask-project']]);
    return { ok: false, status: 400, json: async () => ({ error: 'name must not contain <, >, " or control characters', code: 'status_name_characters' }) };
  };
  try {
    const { api } = await import('./api-client.js?tpt9564-browser');
    await assert.rejects(api.statuses.update(5, { name: 'a"b' }), (err) => {
      assert.equal(err.code, 'status_name_characters');
      assert.equal(inLocale('zh', () => statusWriteErrorText(err, t)), LOCALES.zh['settings.workflow.nameCharacters']);
      return true;
    });
    assert.deepEqual(requests, [['PATCH', '/api/project/statuses/5', JSON.stringify({ name: 'a"b' }), '/tmp/project']]);
  } finally {
    globalThis.fetch = savedFetch;
    if (hadLocation) globalThis.location = savedLocation;
    else delete globalThis.location;
  }
});

test('every Workflow settings write failure goes through statusWriteErrorText()', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./task-board.js', import.meta.url)), 'utf8');
  const start = source.indexOf('function _wireSettingsWorkflowTab()');
  const end = source.indexOf('\n}\n', start);
  assert.ok(start > 0 && end > start, '_wireSettingsWorkflowTab() found');
  const body = source.slice(start, end);
  assert.equal(body.match(/showToast\(statusWriteErrorText\(err, t, errorDetail\), 'error'\)/g)?.length, 6);
  assert.doesNotMatch(body, /err\.message \|\| t\('settings\.workflow\.saveFailed'\)/);
});
