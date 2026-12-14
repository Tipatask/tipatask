'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// This file writes the project key store: it gets its own user-data root (tt-ci.md).
process.env.TIPATASK_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-key-store-data-'));
test.after(() => fs.rmSync(process.env.TIPATASK_USER_DATA, { recursive: true, force: true }));

const { normalizeBaseUrl } = require('./account-store');
const { STORE_FILE, keyStorePath, projectKeyScope, readProjectKeys, updateProjectKeys } = require('./project-key-store');

function scratchDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Point the store at a fresh user-data root for one test.
function privateStore(t) {
  const previous = process.env.TIPATASK_USER_DATA;
  process.env.TIPATASK_USER_DATA = scratchDir(t, 'tt-key-store-own-');
  t.after(() => { process.env.TIPATASK_USER_DATA = previous; });
  return keyStorePath();
}

test('the store is one file under the user-data root, beside the account store', () => {
  assert.equal(STORE_FILE, '.tipatask-project-keys.json');
  assert.equal(keyStorePath(), path.join(process.env.TIPATASK_USER_DATA, STORE_FILE));
  assert.equal(keyStorePath({ userDataRoot: '/elsewhere' }), path.join('/elsewhere', STORE_FILE));
});

test('a project is found by its API target, or by its real root when it has none', (t) => {
  const base = 'https://Keys.Example.test/';
  assert.equal(projectKeyScope({ apiBaseUrl: base, projectId: 7 }), `api:${normalizeBaseUrl(base)}#7`);
  // Every checkout of one API project shares the scope; its root does not matter.
  assert.equal(projectKeyScope({ apiBaseUrl: base, projectId: '7', projectRoot: '/a' }),
    projectKeyScope({ apiBaseUrl: base, projectId: ' 7 ', projectRoot: '/b' }));
  assert.notEqual(projectKeyScope({ apiBaseUrl: base, projectId: 7 }), projectKeyScope({ apiBaseUrl: base, projectId: 8 }));

  const root = scratchDir(t, 'tt-key-scope-');
  assert.equal(projectKeyScope({ projectRoot: root }), `root:${fs.realpathSync.native(root)}`);
  assert.equal(projectKeyScope({ apiBaseUrl: base, projectRoot: root }), `root:${fs.realpathSync.native(root)}`,
    'half an API target is no target');
  const link = path.join(scratchDir(t, 'tt-key-scope-link-'), 'link');
  try {
    fs.symlinkSync(root, link, 'dir');
  } catch {
    return; // no symlink permission (Windows without developer mode)
  }
  assert.equal(projectKeyScope({ projectRoot: link }), projectKeyScope({ projectRoot: root }), 'a symlinked root is the same project');
  assert.equal(projectKeyScope({}), '');
  assert.equal(readProjectKeys(''), null);
});

test('updateProjectKeys writes the store atomically with owner-only permissions', (t) => {
  const file = privateStore(t);
  assert.equal(readProjectKeys('api:https://one.test#1'), null);
  const wrote = updateProjectKeys((projects) => {
    projects['api:https://one.test#1'] = { pi: { openrouter: { 'a/b': ' sk-one ' } }, assemblyai: 'aai-one' };
    projects['root:/two'] = { pi: {}, openrouter: 'sk-legacy' };
  });
  assert.equal(wrote, true);
  assert.deepEqual(JSON.parse(JSON.stringify(readProjectKeys('api:https://one.test#1'))),
    { pi: { openrouter: { 'a/b': 'sk-one' } }, assemblyai: 'aai-one' });
  assert.equal(readProjectKeys('root:/two').openrouter, 'sk-legacy');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [STORE_FILE], 'no temporary file is left behind');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.version, 1);
  assert.deepEqual(Object.keys(stored.projects), ['api:https://one.test#1', 'root:/two']);
});

test('a write that changes no key leaves the file alone, and emptied entries are dropped', (t) => {
  const file = privateStore(t);
  updateProjectKeys((projects) => { projects['root:/p'] = { pi: { deepseek: { 'deepseek-v4': 'sk-ds' } } }; });
  const before = fs.statSync(file);
  assert.equal(updateProjectKeys((projects) => { projects['root:/p'].pi.deepseek['deepseek-v4'] = 'sk-ds'; }), false);
  const after = fs.statSync(file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);

  updateProjectKeys((projects) => { delete projects['root:/p'].pi.deepseek['deepseek-v4']; });
  assert.equal(readProjectKeys('root:/p'), null, 'a scope without keys is not kept');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).projects, {});
});

test('model ids named like Object properties are ordinary keys', (t) => {
  const file = privateStore(t);
  const ids = ['__proto__', 'constructor', 'toString'];
  updateProjectKeys((projects) => {
    const models = Object.create(null);
    for (const id of ids) models[id] = `sk-${id}`;
    projects['root:/proto'] = { pi: { openrouter: models } };
  });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).projects['root:/proto'].pi.openrouter), ids);
  const models = readProjectKeys('root:/proto').pi.openrouter;
  for (const id of ids) assert.equal(Object.hasOwn(models, id) && models[id], `sk-${id}`, id);
  assert.equal(readProjectKeys('root:/proto').pi.constructor, undefined, 'an unknown provider is no inherited property');
  assert.equal(readProjectKeys('constructor'), null);
});

test('a hand-edited store keeps only string keys under a known scope form', (t) => {
  const file = privateStore(t);
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    projects: {
      'root:/ok': { pi: { openrouter: { 'a/b': 'sk-ok', 'c/d': 42, 'e/f': '  ' } }, assemblyai: ['x'], openrouter: 'sk-flat' },
      'not-a-scope': { assemblyai: 'aai-lost' },
    },
  }));
  assert.deepEqual(JSON.parse(JSON.stringify(readProjectKeys('root:/ok'))), { pi: { openrouter: { 'a/b': 'sk-ok' } }, openrouter: 'sk-flat' });
  assert.equal(readProjectKeys('not-a-scope'), null);
});

test('an unreadable store is never replaced: reads see no keys, writes are refused', (t) => {
  const file = privateStore(t);
  const garbage = '{"projects": {"root:/x": {"assemblyai": "aai-secret-in-garbage"';
  fs.writeFileSync(file, garbage);
  const warnings = [];
  t.mock.method(console, 'warn', (message) => { warnings.push(String(message)); });

  assert.equal(readProjectKeys('root:/x'), null);
  assert.throws(() => updateProjectKeys((projects) => { projects['root:/y'] = { pi: {}, assemblyai: 'aai-new' }; }),
    { code: 'KEY_STORE_UNREADABLE' });
  assert.equal(fs.readFileSync(file, 'utf8'), garbage, 'the store file is left as it was');
  assert.ok(warnings.length >= 1);
  assert.ok(warnings.every((message) => !message.includes('aai-secret-in-garbage')), 'a warning never quotes the store');

  // A directory where the file belongs is just as unreadable.
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(readProjectKeys('root:/x'), null);
  assert.throws(() => updateProjectKeys((projects) => { projects['root:/y'] = { pi: {}, assemblyai: 'aai-new' }; }),
    { code: 'KEY_STORE_UNREADABLE' });
});
