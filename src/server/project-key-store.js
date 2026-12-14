'use strict';

// Local store for a project's third-party API keys: each Pi model row's provider key, the legacy
// flat OpenRouter key and the AssemblyAI key. A project's .tipatask/config.json is committed with
// the project, so it holds only non-secret row metadata. project-config.js moves every key here
// (writeProjectConfig(), and readProjectConfig() for a config.json that still carries one) and its
// readers (readPiEntries(), readVoiceSettings(), ...) take them back from here.
//
// One file per user under USER_DATA_ROOT, beside the account store: .tipatask-project-keys.json,
// mode 0600, replaced atomically. Entries are keyed by project scope (projectKeyScope()):
//   api:<normalized API base URL>#<API project id> — every checkout of that API project shares them
//   root:<real path of the project root>            — a project with no API target yet
// Each entry: { pi: { <provider id>: { <lower-cased model id>: key } }, openrouter?: key, assemblyai?: key }.
// Every map is a null-prototype object: model ids come from a committed config.json, and one named
// "__proto__" or "constructor" must stay an ordinary key.
//
// Dependency-light on purpose (fs/path + account-store's path helpers): project-config.js loads
// it, and config.js loads project-config.js at startup. Key values are never logged.

const fs = require('node:fs');
const path = require('node:path');
const { userDataRoot, normalizeBaseUrl } = require('./account-store');

const STORE_FILE = '.tipatask-project-keys.json';
const STORE_VERSION = 1;

const dict = () => Object.create(null);
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const keyValue = (value) => (typeof value === 'string' ? value.trim() : '');
const isScope = (scope) => /^(?:api|root):./.test(scope);

function keyStorePath(opts) {
  return path.join(userDataRoot(opts), STORE_FILE);
}

// The store entry a project's keys live under. '' when neither an API target nor a root is known.
function projectKeyScope({ apiBaseUrl, projectId, projectRoot } = {}) {
  const base = normalizeBaseUrl(apiBaseUrl);
  const id = projectId == null ? '' : String(projectId).trim();
  if (base && id) return `api:${base}#${id}`;
  if (!projectRoot) return '';
  let root = path.resolve(String(projectRoot));
  try { root = fs.realpathSync.native(root); } catch { /* not created yet: the resolved path */ }
  return `root:${root}`;
}

// Only string keys survive; a hand-edited or future-version entry never reaches a spawn
// environment as anything else.
function normalizeEntry(entry) {
  const out = { pi: dict() };
  if (!isPlainObject(entry)) return out;
  if (isPlainObject(entry.pi)) {
    for (const [provider, models] of Object.entries(entry.pi)) {
      if (!isPlainObject(models)) continue;
      for (const [model, key] of Object.entries(models)) {
        if (!keyValue(key)) continue;
        if (!out.pi[provider]) out.pi[provider] = dict();
        out.pi[provider][model] = keyValue(key);
      }
    }
  }
  if (keyValue(entry.openrouter)) out.openrouter = keyValue(entry.openrouter);
  if (keyValue(entry.assemblyai)) out.assemblyai = keyValue(entry.assemblyai);
  return out;
}

function isEmptyEntry(entry) {
  return !Object.keys(entry.pi).length && !entry.openrouter && !entry.assemblyai;
}

function normalizeProjects(projects) {
  const out = dict();
  if (!isPlainObject(projects)) return out;
  for (const [scope, entry] of Object.entries(projects)) {
    if (!isScope(scope)) continue;
    const normalized = normalizeEntry(entry);
    if (!isEmptyEntry(normalized)) out[scope] = normalized;
  }
  return out;
}

// path -> { mtimeMs, ctimeMs, ino, size, value }: readers run on every spawn and settings read,
// so a changed file is the only reason to parse it again (same discipline as account-store.js).
const _cache = new Map();

function readStore(opts) {
  const file = keyStorePath(opts);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    _cache.delete(file);
    if (e.code !== 'ENOENT') console.warn(`[project-key-store] stat failed: ${e.code || 'error'}`);
    return { version: STORE_VERSION, projects: dict() };
  }
  const cached = _cache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs
    && cached.ino === stat.ino && cached.size === stat.size) return cached.value;
  let projects = dict();
  try {
    projects = parseStore(fs.readFileSync(file, 'utf8'));
  } catch {
    // A JSON parse error can quote the input, keys included: name the file, never its content.
    console.warn(`[project-key-store] unreadable project key store (${file}): repair or remove it, then enter the keys again in Settings`);
  }
  const value = { version: STORE_VERSION, projects };
  _cache.set(file, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, size: stat.size, value });
  return value;
}

function parseStore(text) {
  const parsed = JSON.parse(text);
  if (!isPlainObject(parsed)) throw new Error('not a key store');
  return normalizeProjects(parsed.projects);
}

// A write starts from the file as it is. A store that exists but cannot be read is refused
// (KEY_STORE_UNREADABLE) instead of being replaced: replacing it would drop every other
// project's keys along with whatever made it unreadable.
function readStoreForWrite(opts) {
  const file = keyStorePath(opts);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return dict();
    throw Object.assign(new Error('project key store unreadable'), { code: 'KEY_STORE_UNREADABLE' });
  }
  try {
    return parseStore(text);
  } catch {
    throw Object.assign(new Error('project key store unreadable'), { code: 'KEY_STORE_UNREADABLE' });
  }
}

function writeStore(store, opts) {
  const file = keyStorePath(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  try {
    // 0600: this file holds API keys. 'wx' creates the temporary file afresh, so a leftover one
    // from a crashed writer can never lend it wider permissions.
    fs.rmSync(tmp, { force: true });
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw e;
  }
  _cache.delete(file);
}

// -> { pi, openrouter?, assemblyai? } for a scope, or null. The returned object is shared with the
// cache: read it, never change it.
function readProjectKeys(scope, opts) {
  if (!isScope(scope)) return null;
  return readStore(opts).projects[scope] || null;
}

// The one write: mutate(projects) edits a copy of every scope's entry in place (a missing scope is
// added as { pi: Object.create(null) }). The file is rewritten only when the result differs, so a
// write that changes no key never touches it. Throws when the store cannot be read or written.
function updateProjectKeys(mutate, opts) {
  const current = readStoreForWrite(opts);
  const projects = dict();
  for (const [scope, entry] of Object.entries(current)) projects[scope] = normalizeEntry(entry);
  mutate(projects);
  const next = normalizeProjects(projects);
  if (JSON.stringify(next) === JSON.stringify(current)) return false;
  writeStore({ version: STORE_VERSION, projects: next }, opts);
  return true;
}

module.exports = {
  STORE_FILE,
  keyStorePath,
  projectKeyScope,
  readProjectKeys,
  updateProjectKeys,
};
