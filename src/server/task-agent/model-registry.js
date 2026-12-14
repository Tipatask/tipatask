'use strict';

// Parse and cache CLI-discovered models; agent adapters own the probes. Keep
// hardcoded lists as fallback. Persist cache to share results with the Electron
// main process, which has a separate memory cache.

const fs = require('node:fs');
const path = require('node:path');

const TTL_MS = 24 * 60 * 60 * 1000; // 24h — the requested "once per day" ceiling
// A failed/empty probe (CLI missing, minifier changed the binary layout, network down for
// Codex, a Claude list that found no concrete version beside its aliases) is cached far more
// briefly than a real result — same "never serve a stale negative
// for hours" reasoning base-agent.js's cachedDetect() already applies to CLI availability
// (NEGATIVE_DETECT_TTL_MS there). Without this, one bad probe would hide a CLI's real model
// list for a full day.
const FALLBACK_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Claude's own public family names (its CLI's alias table — RP/Gvt arrays in the installed
// binary — confirmed against 2.1.263). `mythos` (and any future preview family) is deliberately
// excluded: it showed up in the binary's model table but isn't one of the CLI's own selectable
// aliases, i.e. not something a normal account can pick via --model.
const PUBLIC_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'];

// A concrete Claude model id as --model takes it. Suffixed spellings (`claude-opus-5-5[1m]`) are
// left out of the concrete rows.
const CLAUDE_MODEL_ID_RE = /^claude-[a-z0-9][a-z0-9.-]*$/;
// A model name as the CLI's /model picker shows one version: "<Family> <version>" ("Opus 5.5",
// "Haiku 4.5"). Its other rows ("Default (recommended)", a plan-mode row) match nothing.
const CLAUDE_LISTING_LABEL_RE = /^(opus|sonnet|haiku|fable)\s+(\d+(?:\.\d+)*)/i;
const MAX_CLAUDE_LABEL_CHARS = 40;

// Hardcoded, not scraped — alias inputs change far less often than concrete model ids, and
// `opusplan` (today's project default, config.js CLAUDE_MODEL fallback) must always be
// present regardless of what the binary scan finds, or a saved default stops validating.
const CLAUDE_ALIASES = [
  { id: 'opusplan', label: 'opusplan (default)' },
  { id: 'opus', label: 'opus (latest Opus)' },
  { id: 'sonnet', label: 'sonnet (latest Sonnet)' },
  { id: 'haiku', label: 'haiku (latest Haiku)' },
  { id: 'fable', label: 'fable (latest Fable)' },
].map(a => ({ ...a, isLatest: true }));

// Claude's embedded table gives a clean display_name ("Opus 5", "Haiku 3.5", "Sonnet 4") —
// parsing the trailing version number off THAT is far more robust than trying to parse a
// version out of the id, since id naming isn't consistent across eras (claude-opus-4-8 vs
// claude-3-5-haiku vs claude-fable-5-1).
function versionTuple(displayName) {
  const m = /(\d+(?:\.\d+)*)\s*$/.exec(String(displayName || ''));
  if (!m) return [0];
  return m[1].split('.').map(n => parseInt(n, 10) || 0);
}

function compareVersions(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Matches the model-table records embedded in the JavaScript of Claude CLI builds up to 2.1.337,
// e.g. id:"claude-opus-5",family:"opus",display_name:"Opus 5",knowledge_cutoff:"May 2026"
// Deliberately narrow (only the 3 fields this registry needs) so it keeps matching even if
// unrelated fields around it (knowledge_cutoff, provider_ids, capabilities, …) change shape.
// From 2.1.339 the CLI ships as compiled bytecode with no such text; its listing replaces this.
const CLAUDE_ROW_RE = /id:"(claude-[a-z0-9.-]+)",family:"([a-z0-9]+)",display_name:"([^"]{1,40})"/g;

// Candidate rows ({ id, family, label, version }) from the records in scanned bundle text.
function claudeTableRecords(text) {
  const records = [];
  const re = new RegExp(CLAUDE_ROW_RE.source, 'g');
  let m;
  while ((m = re.exec(String(text || '')))) {
    const [, id, family, displayName] = m;
    records.push({ id, family, label: displayName, version: versionTuple(displayName) });
  }
  return records;
}

// Candidate rows from the `models` of the CLI's stream-JSON `initialize` reply: the list its own
// /model picker offers (the Agent SDK's supportedModels()). An alias row ("opus") names the
// version it runs as `resolvedModel`, under that version's `displayName` ("Opus 5.5"); older
// versions follow as rows whose `value` is the concrete id. CLIs whose rows carry no
// `resolvedModel` yield only those concrete rows.
function claudeListingRecords(listing) {
  if (!Array.isArray(listing)) return [];
  const records = [];
  for (const row of listing) {
    if (!row || typeof row !== 'object' || typeof row.displayName !== 'string') continue;
    const id = [row.resolvedModel, row.value].find(v => typeof v === 'string' && CLAUDE_MODEL_ID_RE.test(v));
    const label = row.displayName.trim();
    const m = CLAUDE_LISTING_LABEL_RE.exec(label);
    if (!id || !m || label.length > MAX_CLAUDE_LABEL_CHARS) continue;
    records.push({ id, family: m[1].toLowerCase(), label, version: m[2].split('.').map(n => parseInt(n, 10) || 0) });
  }
  return records;
}

// The public-family rows, newest-first per family, isLatest on the top id of each family.
// The first record of an id wins; a record a chunk-boundary rescan found twice is dropped.
function finishClaudeRows(records) {
  const rows = [];
  const seen = new Set();
  for (const record of records) {
    if (!PUBLIC_FAMILIES.includes(record.family) || seen.has(record.id)) continue;
    seen.add(record.id);
    rows.push(record);
  }
  const latestPerFamily = new Map();
  for (const row of rows) {
    const cur = latestPerFamily.get(row.family);
    if (!cur || compareVersions(row.version, cur.version) > 0) latestPerFamily.set(row.family, row);
  }
  rows.sort((a, b) => {
    if (a.family !== b.family) return PUBLIC_FAMILIES.indexOf(a.family) - PUBLIC_FAMILIES.indexOf(b.family);
    return compareVersions(b.version, a.version); // newest first within a family
  });
  return rows.map(r => ({ id: r.id, label: r.label, isLatest: latestPerFamily.get(r.family) === r }));
}

// Pure — takes the raw scanned text (or any string containing these records) and returns
// the public-family model rows. Returns [] on no matches; never throws on unexpected input.
function parseClaudeModelTable(text) {
  return finishClaudeRows(claudeTableRecords(text));
}

// Pure — the public-family rows of an `initialize` model listing; [] for anything else.
function parseClaudeModelListing(listing) {
  return finishClaudeRows(claudeListingRecords(listing));
}

// True when the listing alone covers every version /model offers: it names at least one, and its
// rows say which version each alias runs (`resolvedModel`, which older CLIs leave out). The
// bundle's model table is scanned only when this is false.
function claudeListingComplete(listing) {
  return parseClaudeModelListing(listing).length > 0
    && listing.some(row => row && typeof row.resolvedModel === 'string');
}

// Aliases first (always present, always isLatest), then the concrete versions from the CLI's
// listing and from scanned bundle text, merged (the listing's name wins for an id both carry).
// Returns just the aliases when neither found a version — never an empty list, since the aliases
// alone are enough to spawn a task. resolveModels() caches such a list only briefly.
function buildClaudeModelList(scannedText, listing) {
  return [...CLAUDE_ALIASES, ...finishClaudeRows([...claudeListingRecords(listing), ...claudeTableRecords(scannedText)])];
}

const CLAUDE_ALIAS_IDS = new Set(CLAUDE_ALIASES.map(a => a.id));

// True for a Claude list holding nothing but the hardcoded aliases: discovery found no concrete
// version, so the list must not be cached as a complete catalog.
function isAliasOnly(agentId, models) {
  return agentId === 'claude' && Array.isArray(models) && models.length > 0
    && models.every(m => m && CLAUDE_ALIAS_IDS.has(m.id));
}

// Pure — takes the parsed JSON body of `codex debug models` (or the on-disk
// ~/.codex/models_cache.json mirror, same {"models":[...]} shape) and returns the
// user-selectable subset. `visibility !== "list"` entries (e.g. "gpt-reserve",
// "codex-auto-review") are internal/hidden models, not real user choices — same distinction
// the CLI's own model picker makes. Sorted by the catalog's own `priority` (lower = more
// prominent); isLatest on the top entry, matching what the CLI recommends by default.
function parseCodexCatalog(json) {
  const models = Array.isArray(json && json.models) ? json.models : [];
  const visible = models
    .filter(m => m && m.visibility === 'list' && typeof m.slug === 'string' && m.slug)
    .slice()
    .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return visible.map((m, i) => ({ id: m.slug, label: m.display_name || m.slug, isLatest: i === 0 }));
}

// Older Codex builds expose only the raw catalog (also stored in models_cache.json).
// Respect a configured model, even a private one outside the public catalog.
function codexCatalogEntry(catalog, preferences) {
  const models = parseCodexCatalog(catalog);
  if (!preferences) return { models, defaults: modelDefaults() };
  const nativeCatalog = !preferences.model_provider || preferences.model_provider === 'openai';
  const model = preferences.model || (nativeCatalog ? models[0]?.id : null);
  const row = nativeCatalog && Array.isArray(catalog?.models) && catalog.models.find(m => m?.slug === model);
  return { models, defaults: modelDefaults(model, preferences.model_reasoning_effort || row?.default_reasoning_level) };
}

// Fallback source of truth when a probe fails or returns nothing: the existing static
// config.js lists (still the single id source for these two agents — unchanged by C1504).
// Labels fall back to the raw id, same as the client's modelLabel() does today for any id
// missing from its display-label table — this registry doesn't duplicate that table
// server-side. First entry is flagged isLatest (CLAUDE_MODELS[0] is 'opusplan', the
// project default; CODEX_MODELS[0] is the current top model — both lists are already
// ordered "default/newest first").
function fallbackModels(agentId, config) {
  const ids = agentId === 'claude' ? config.CLAUDE_MODELS
    : agentId === 'codex' ? config.CODEX_MODELS
      : [];
  return (ids || []).map((id, i) => ({ id, label: id, isLatest: i === 0 }));
}

// Defaults are native CLI values. A missing CLI, an unsupported settings query or
// an agent without discovery has no known value for that field.
function modelDefaults(model, effort) {
  return {
    model: typeof model === 'string' && model.trim() ? model.trim() : null,
    effort: typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(effort) ? effort : null,
  };
}

// ── Process-global cache + disk mirror ──

const _cache = new Map();    // agentId -> { models, defaults, source: 'probe'|'fallback', probedAt, key }
const _inflight = new Map(); // agentId -> Promise<entry> — coalesces concurrent window requests
const _listeners = new Set(); // fn(agentId, entry) — told after every probe stores an entry
const _aliasOnlyLogged = new Set(); // `${agentId}\0${probe key}` already reported in this process
let _diskHydrated = false;

// Calls `listener(agentId, entry)` each time a probe (or its fallback) lands in this process's
// cache — boot warm, Re-Check, re-probe on install, a stale entry's refresh. The device's model
// report (agent-model-report.js) follows the registry this way. Returns an unsubscribe function.
// A throwing listener is logged and never affects the probe or the other listeners.
function onModelsResolved(listener) {
  if (typeof listener !== 'function') return () => {};
  _listeners.add(listener);
  return () => { _listeners.delete(listener); };
}

function notifyResolved(agentId, entry) {
  for (const listener of [..._listeners]) {
    try { listener(agentId, entry); } catch (err) {
      console.error('[model-registry] listener failed:', err && err.message);
    }
  }
}

function registryFilePath(config) {
  return path.join(config.USER_DATA_ROOT, 'model-registry.json');
}

function readDiskCache(config) {
  try { return JSON.parse(fs.readFileSync(registryFilePath(config), 'utf8')); } catch { return {}; }
}

// Atomic tmp+rename write, fail-open — same shape as arch-cache-prewarm.js's
// readCacheFile/writeCacheFile pair. A write failure just means this process keeps its
// in-memory cache and re-probes on next restart; never worth surfacing to a caller.
function writeDiskCache(config, data) {
  const file = registryFilePath(config);
  const tmp = `${file}.tmp`;
  try {
    fs.mkdirSync(config.USER_DATA_ROOT, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
}

function hydrateFromDisk(config) {
  if (_diskHydrated) return;
  _diskHydrated = true;
  const disk = readDiskCache(config);
  for (const [agentId, entry] of Object.entries(disk || {})) {
    if (!_cache.has(agentId) && entry && Array.isArray(entry.models)) {
      _cache.set(agentId, entry);
    }
  }
}

function persistToDisk(config) {
  const obj = {};
  for (const [k, v] of _cache.entries()) obj[k] = v;
  writeDiskCache(config, obj);
}

function isFresh(agentId, entry, now) {
  // An old disk entry can still serve cache-only list reads while its defaults are probed.
  if (!entry.defaults) return false;
  // Older builds stored an alias-only Claude list as a complete probe for 24 h; probe it again.
  if (entry.source === 'probe' && isAliasOnly(agentId, entry.models)) return false;
  const missingDefaults = (agentId === 'claude' || agentId === 'codex') && !entry.defaults.model;
  const ttl = entry.source === 'probe' && !missingDefaults ? TTL_MS : FALLBACK_TTL_MS;
  return now - entry.probedAt < ttl;
}

// One line per agent and CLI build (probe key) per process: discovery found no concrete version.
function logAliasOnly(agentId, key, probe) {
  const logKey = `${agentId}\0${key}`;
  if (_aliasOnlyLogged.has(logKey)) return;
  _aliasOnlyLogged.add(logKey);
  const cli = (probe && typeof probe.version === 'string' && probe.version) || key || 'unknown';
  console.warn(`[model-registry] ${agentId}: model discovery matched no concrete model versions for CLI ${cli}; `
    + `listing the aliases only and probing again after ${FALLBACK_TTL_MS / 60000} min`);
}

// The one entry point. Never throws — a probe failure (or empty result) degrades to
// fallbackModels() instead, and an alias-only Claude list is kept but stored as `fallback` (short
// TTL, not reported as a live catalog). `agent` is a BaseTaskAgent instance (has probeModels()/
// getModelProbeKey()); `config` is the shared config singleton (for USER_DATA_ROOT + the
// static fallback lists). Pass { force: true } to bypass TTL/key freshness entirely.
async function resolveModels(agent, config, { force = false } = {}) {
  hydrateFromDisk(config);
  const now = Date.now();
  const currentKey = safeProbeKey(agent, config);
  const cached = _cache.get(agent.id);
  if (!force && cached && cached.key === currentKey && isFresh(agent.id, cached, now)) {
    return cached;
  }
  const inflight = _inflight.get(agent.id);
  if (inflight) return inflight;

  const promise = Promise.resolve()
    .then(() => agent.probeModels(config))
    .catch((err) => {
      console.error(`[model-registry] ${agent.id} probe failed:`, err && err.message);
      return null;
    })
    .then((probe) => {
      const models = Array.isArray(probe) ? probe : probe?.models;
      const found = Array.isArray(models) && models.length > 0;
      const aliasOnly = found && isAliasOnly(agent.id, models);
      if (aliasOnly) logAliasOnly(agent.id, currentKey, probe);
      const live = found && !aliasOnly;
      const entry = {
        models: found ? models : fallbackModels(agent.id, config),
        defaults: modelDefaults(probe?.defaults?.model, probe?.defaults?.effort),
        source: live ? 'probe' : 'fallback',
        probedAt: Date.now(),
        key: currentKey,
      };
      _cache.set(agent.id, entry);
      persistToDisk(config);
      notifyResolved(agent.id, entry);
      return entry;
    })
    .finally(() => { _inflight.delete(agent.id); });

  _inflight.set(agent.id, promise);
  return promise;
}

function safeProbeKey(agent, config) {
  try { return agent.getModelProbeKey(config) || ''; } catch { return ''; }
}

// Cache-only read — never probes. Used by isModelAllowed() (validation must never block on
// a cold probe) and available to anything else that wants a non-blocking peek, mirroring
// base-agent.js's peekDetect()/cachedDetect() split.
function peekModels(agentId, config) {
  hydrateFromDisk(config);
  const entry = _cache.get(agentId);
  return entry ? entry.models : null;
}

// Cache-only read of the whole entry ({ models, defaults, source, probedAt, key }) — never probes.
// Callers that must tell a live catalog (`source: 'probe'`) from the static fallback list
// use this instead of peekModels().
function peekModelEntry(agentId, config) {
  hydrateFromDisk(config);
  return _cache.get(agentId) || null;
}

// Pure. The model to pass explicitly when a launch names none and would otherwise run
// `configModel` (the `model` its CLI config names, possibly blank). Returns the catalog's
// top (`isLatest`) model when `entry` is a live probed catalog that does not list
// `configModel`; '' (no override) when `configModel` is listed, or when there is no live
// catalog to judge by — a static fallback list never overrides a config choice.
function pickServedModel(entry, configModel) {
  if (!entry || entry.source !== 'probe' || !Array.isArray(entry.models) || entry.models.length === 0) return '';
  const wanted = typeof configModel === 'string' ? configModel.trim() : '';
  if (wanted && entry.models.some(m => m && m.id === wanted)) return '';
  const top = entry.models.find(m => m && m.isLatest && m.id) || entry.models.find(m => m && m.id);
  return top ? top.id : '';
}

// Validator for POST /api/config's CLAUDE_MODEL/CODEX_MODEL fields. A value is allowed when
// it's in the live cache, in the static fallback list, OR is the value already saved for
// this project (so a value discovered by a probe that has since rotated out, or set before
// this registry existed, never becomes un-savable). Empty string always means "project
// default" and is allowed unconditionally, matching the pre-existing behavior.
function isModelAllowed(agentId, value, projectRoot, config) {
  if (!value) return true;
  const peeked = peekModels(agentId, config) || [];
  if (peeked.some(m => m.id === value)) return true;
  const staticIds = agentId === 'claude' ? config.CLAUDE_MODELS : agentId === 'codex' ? config.CODEX_MODELS : [];
  if ((staticIds || []).includes(value)) return true;
  if (projectRoot) {
    try {
      const { readProjectConfig } = require('../project-config');
      const cfg = readProjectConfig(projectRoot);
      const field = agentId === 'claude' ? 'CLAUDE_MODEL' : agentId === 'codex' ? 'CODEX_MODEL' : null;
      if (field && cfg && cfg[field] === value) return true;
    } catch { /* fall through to reject */ }
  }
  return false;
}

// Test-only: wipe process-global state between test cases in the same file (node:test may
// run multiple `test()` blocks in one process/module instance).
function _resetForTest() {
  _cache.clear();
  _inflight.clear();
  _listeners.clear();
  _aliasOnlyLogged.clear();
  _diskHydrated = false;
}

module.exports = {
  TTL_MS,
  FALLBACK_TTL_MS,
  PUBLIC_FAMILIES,
  CLAUDE_ALIASES,
  CLAUDE_ROW_RE,
  versionTuple,
  compareVersions,
  parseClaudeModelTable,
  parseClaudeModelListing,
  claudeListingComplete,
  buildClaudeModelList,
  isAliasOnly,
  parseCodexCatalog,
  codexCatalogEntry,
  fallbackModels,
  resolveModels,
  peekModels,
  peekModelEntry,
  onModelsResolved,
  pickServedModel,
  isModelAllowed,
  _resetForTest,
};
