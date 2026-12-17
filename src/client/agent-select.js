// Shared agent cards for wizard, setup, and settings. Single installed agent
// auto-selects; no available agents shows install guidance. Resolve labels at
// access time so project locale changes are reflected.
import { t } from './i18n.js';
import imageSettings from '../pi-image-settings.js';
const { isImageModel, IMAGE_DEFAULTS, IMAGE_ASPECT_RATIOS, imageSettingsIssue } = imageSettings;

const AGENT_COLORS  = { claude: '#d97757', codex: '#10a37f', pi: '#7c6af7' };
const AGENT_INSTALL = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex:  'npm install -g @openai/codex',
  pi:     'pi.dev',
};

// Card display names that differ from the agent's registered label. Id stays `pi` —
// this only changes what the card shows, not any stored id/config value. "Other Model"
// is a description, not a product name (unlike "Claude Code"/"Codex"), so it's the one
// entry that goes through i18n — a getter so it re-evaluates t() on every access.
const AGENT_DISPLAY_NAMES = { get pi() { return t('agentSelect.namePi'); } };
const _displayName = (id, label) => AGENT_DISPLAY_NAMES[id] || label;

// C1285 — fallback labels keep the picker readable while the first server config frame is
// still in flight. Normal runtime values come from task-agent/index.js via agentLabels (or
// the same registry's agentStatuses payload), never from the selected/default agent.
const AGENT_FALLBACK_LABELS = Object.freeze({
  claude: 'Claude Code',
  codex: 'Codex',
  get pi() { return t('agentSelect.namePi'); },
});

export function getAgentDisplayLabel(id, labels = {}, statuses = []) {
  const configured = labels && typeof labels === 'object' ? labels[id] : '';
  if (typeof configured === 'string' && configured.trim()) return configured;
  const status = Array.isArray(statuses) ? statuses.find((entry) => entry && entry.id === id) : null;
  if (typeof status?.label === 'string' && status.label.trim()) return status.label;
  return AGENT_FALLBACK_LABELS[id] || id;
}

// Shared all-unavailable fallback used by both wizards when IPC returns empty/errors.
// Deliberately NOT faking any agent as available — ensures the empty state is shown.
export const FALLBACK_AGENTS = [
  { id: 'claude', label: 'Claude Code', available: false },
  { id: 'codex',  label: 'Codex',       available: false },
  { id: 'pi',     label: 'Pi',          available: false },
];

// Fetch available agents: Electron IPC first (force=true busts the resolveBin/login
// caches so a newly-installed/signed-in agent is reflected). When the IPC bridge is
// absent (plain browser tab), runs the caller's optional `browserFallback()` — injected
// so this module needs no project-header/fetch knowledge. Falls back to FALLBACK_AGENTS
// (all unavailable) on any throw or empty result — never fakes claude as available.
export async function loadAgents({ force = false, browserFallback } = {}) {
  try {
    if (window.electronAPI?.setupGetAvailableAgents) {
      const agents = await window.electronAPI.setupGetAvailableAgents(force);
      if (agents?.length) return agents;
    } else if (typeof browserFallback === 'function') {
      const agents = await browserFallback(force);
      if (Array.isArray(agents) && agents.length) return agents;
    }
  } catch { /* fall through to FALLBACK_AGENTS */ }
  return FALLBACK_AGENTS;
}

// C1121 — max "Other Model" (pi) rows the wizard collects. Mirror of PI_MAX_MODELS in
// src/server/project-config.js (ESM/CJS boundary — no shared import between the client
// bundle and the server module).
export const PI_MAX_MODELS = 8;

// ── (TPT191) Provider registry ───────────────────────────────────────────────
// The LLM providers an "Other Model" row can name come from GET /api/pi/providers — the
// server's PI_PROVIDERS table (src/server/project-config.js) is the single source of truth:
// [{id, label, envKey, keyRequired, supportsBaseUrl}], default provider first. Labels are
// brand names, not translated. Until that fetch lands (or when it fails) the registry holds
// only the two ids with client-specific behavior: OpenRouter (the default, `openrouter/`
// prefix rule below) and the custom endpoint (keyless, needs a base URL).
export const PI_DEFAULT_PROVIDER = 'openrouter';
export const PI_CUSTOM_PROVIDER = 'custom';
const PI_FALLBACK_PROVIDERS = Object.freeze([
  { id: PI_DEFAULT_PROVIDER, label: 'OpenRouter', keyRequired: true, supportsBaseUrl: false },
  { id: PI_CUSTOM_PROVIDER, label: 'Custom endpoint', keyRequired: false, supportsBaseUrl: true },
]);
// Placeholders are UI copy the API doesn't serve; any other provider gets the generic pair.
const PI_PROVIDER_PLACEHOLDERS = {
  openrouter: { modelPlaceholder: 'anthropic/claude-sonnet-4.5', keyPlaceholder: 'sk-or-…' },
  deepseek: { modelPlaceholder: 'deepseek-v4-flash', keyPlaceholder: 'sk-…' },
  custom: { modelPlaceholder: 'llama3.1:8b', keyPlaceholder: '' },
};
const PI_GENERIC_PLACEHOLDERS = { modelPlaceholder: 'model-id', keyPlaceholder: 'sk-…' };
const PI_BASE_URL_PLACEHOLDER = 'http://localhost:11434/v1';
const _PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

let _piProviders = PI_FALLBACK_PROVIDERS;
let _piProvidersLoaded = false;
let _piProvidersPromise = null;

/** Replace the registry with a server payload. Malformed entries are skipped; an empty or
 *  default-less list is rejected (returns false) and the current registry is kept. */
export function setPiProviders(list) {
  const rows = (Array.isArray(list) ? list : [])
    .map((p) => ({
      id: String(p?.id ?? '').trim().toLowerCase(),
      label: String(p?.label ?? '').trim(),
      keyRequired: p?.keyRequired !== false,
      supportsBaseUrl: p?.supportsBaseUrl === true,
    }))
    .filter((p) => _PROVIDER_ID_RE.test(p.id))
    .map((p) => ({ ...p, label: p.label || p.id }));
  if (!rows.some((p) => p.id === PI_DEFAULT_PROVIDER)) return false;
  _piProviders = rows;
  _piProvidersLoaded = true;
  return true;
}

/** Back to the pre-fetch fallback registry (tests). */
export function resetPiProviders() {
  _piProviders = PI_FALLBACK_PROVIDERS;
  _piProvidersLoaded = false;
  _piProvidersPromise = null;
}

export function getPiProviders() { return _piProviders; }
export function piProvidersLoaded() { return _piProvidersLoaded; }

/** Single-flight GET /api/pi/providers. Never throws; on any failure the fallback registry
 *  stays and a later call retries. Needs no project header — the route reads nothing
 *  project-scoped, so it works in the create wizard / setup-modal before a project exists. */
export function ensurePiProviders() {
  if (_piProvidersLoaded) return Promise.resolve(_piProviders);
  if (!_piProvidersPromise) {
    _piProvidersPromise = (async () => {
      try {
        const r = await fetch('/api/pi/providers', { cache: 'no-store' });
        if (r.ok) setPiProviders(await r.json());
      } catch { /* keep the fallback registry */ }
      if (!_piProvidersLoaded) _piProvidersPromise = null;
      return _piProviders;
    })();
  }
  return _piProvidersPromise;
}

/** Blank → the default provider. A registry id → itself. While the registry is still the
 *  fallback, any well-formed id is kept VERBATIM: collapsing a stored `anthropic` row to
 *  OpenRouter during the load window would `openrouter/`-prefix its model id on the next
 *  emit. Once the real registry is loaded an unknown id is an OpenRouter row, as server-side. */
export function normalizePiProvider(value) {
  const id = String(value ?? '').trim().toLowerCase();
  if (!id) return PI_DEFAULT_PROVIDER;
  if (_piProviders.some((p) => p.id === id)) return id;
  return !_piProvidersLoaded && _PROVIDER_ID_RE.test(id) ? id : PI_DEFAULT_PROVIDER;
}

/** Registry entry + placeholders for a provider id. An id the registry doesn't (yet) know is
 *  labeled by its id and assumed to need a key. */
export function piProviderMeta(value) {
  const id = normalizePiProvider(value);
  const known = _piProviders.find((p) => p.id === id)
    || { id, label: id, keyRequired: true, supportsBaseUrl: false };
  return { ...known, ...(PI_PROVIDER_PLACEHOLDERS[id] || PI_GENERIC_PLACEHOLDERS) };
}

/** Client mirror of the server's normalizePiBaseUrl(): trimmed http(s) URL with a hostname
 *  and no userinfo (credentials must never reach the generated models.json), else ''. */
export function normalizePiBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname || u.username || u.password) return '';
    return raw;
  } catch { return ''; }
}

// ── (TPT191) Model catalog ───────────────────────────────────────────────────
// GET /api/pi/models?provider=<id> → [{id, name}]; always 200, [] on any failure. Suggestions
// are an aid, never a gate — the model input stays free text. Cached per provider for the
// page's lifetime (the server caches for 10 minutes anyway); an empty result is not cached so
// a catalog that needed a just-saved key can show up on the next open.
const _piModelCache = new Map();

export function fetchPiModels(provider, purpose = 'text') {
  const id = normalizePiProvider(provider);
  const cacheKey = `${id}:${purpose}`;
  if (_piModelCache.has(cacheKey)) return _piModelCache.get(cacheKey);
  const p = (async () => {
    try {
      const projectPath = new URLSearchParams(globalThis.location?.search || '').get('projectPath');
      const r = await fetch(`/api/pi/models?provider=${encodeURIComponent(id)}${purpose === 'image' ? '&purpose=image' : ''}`, {
        cache: 'no-store',
        headers: projectPath ? { 'x-tipatask-project': projectPath } : {},
      });
      const list = r.ok ? await r.json() : [];
      const ids = (Array.isArray(list) ? list : []).map((m) => String(m?.id ?? '').trim()).filter(Boolean);
      if (!ids.length) _piModelCache.delete(cacheKey);
      return ids;
    } catch {
      _piModelCache.delete(cacheKey);
      return [];
    }
  })();
  _piModelCache.set(cacheKey, p);
  return p;
}

/** Case-insensitive substring filter over catalog ids; prefix matches first. A query that
 *  exactly equals the only match yields nothing (no point suggesting what's already typed). */
export function filterPiModelSuggestions(ids, query, limit = 50) {
  const q = String(query ?? '').trim().toLowerCase();
  const all = Array.isArray(ids) ? ids : [];
  if (!q) return all.slice(0, limit);
  const hits = all.filter((id) => id.toLowerCase().includes(q));
  if (hits.length === 1 && hits[0].toLowerCase() === q) return [];
  const starts = hits.filter((id) => id.toLowerCase().startsWith(q));
  return [...starts, ...hits.filter((id) => !id.toLowerCase().startsWith(q))].slice(0, limit);
}

// ── (TPT172) OpenRouter model-id prefix ──────────────────────────────────────
// The STORED id of an OpenRouter row always starts with `openrouter/` — piEntryForModel(),
// a saved task.pi_model pin and PI_CONFIGURED_MODELS all match that exact string. The picker
// shows/accepts the id WITHOUT it (the Provider select already says OpenRouter): the working
// client array holds the DISPLAY id, normalizePiModels() strips on the way in, and _piRow() —
// the single constructor behind emit() and computePiSaveRows() — adds the prefix back exactly
// once on the way out. Both helpers are idempotent and no-ops for every non-OpenRouter
// provider (DeepSeek and any future direct provider store their own id verbatim).
const OPENROUTER_PREFIX = 'openrouter/';
const _hasOpenRouterPrefix = (id) => id.toLowerCase().startsWith(OPENROUTER_PREFIX);

/** Display form of a stored id. Strips ONE leading `openrouter/` from an OpenRouter row —
 *  except when what remains itself starts with `openrouter/` (OpenRouter's own
 *  `openrouter/auto` family is stored `openrouter/openrouter/auto`), which is shown as-is so it
 *  round-trips instead of collapsing to `openrouter/auto`. */
export function stripPiModelPrefix(model, provider) {
  const id = String(model ?? '').trim();
  if (normalizePiProvider(provider) !== PI_DEFAULT_PROVIDER) return id;
  if (!_hasOpenRouterPrefix(id)) return id;
  const rest = id.slice(OPENROUTER_PREFIX.length);
  return _hasOpenRouterPrefix(rest) ? id : rest;
}

/** Stored form of a display id — the inverse of stripPiModelPrefix(). A blank id stays blank
 *  (never becomes a bare `openrouter/`); an id that already carries the prefix is returned
 *  unchanged apart from normalizing the prefix's own case. */
export function applyPiModelPrefix(model, provider) {
  const id = String(model ?? '').trim();
  if (!id || normalizePiProvider(provider) !== PI_DEFAULT_PROVIDER) return id;
  return _hasOpenRouterPrefix(id) ? OPENROUTER_PREFIX + id.slice(OPENROUTER_PREFIX.length) : OPENROUTER_PREFIX + id;
}

/** (TPT191) What to put in the model input for a picked catalog id. The catalog lists ids as Pi
 *  prints them — for OpenRouter that is already the display form, except OpenRouter's own
 *  `openrouter/*` family, which must be held as `openrouter/openrouter/*` to round-trip. */
export function piCatalogDisplayId(catalogId, provider) {
  const id = String(catalogId ?? '').trim();
  if (normalizePiProvider(provider) !== PI_DEFAULT_PROVIDER) return id;
  return _hasOpenRouterPrefix(id) ? OPENROUTER_PREFIX + id : id;
}

// Fields beyond {model, apiKey}, shared by both row constructors — the same on-disk shape the
// server's sanitizePiModels() persists: `provider` only on a non-OpenRouter row, `baseUrl` only
// on a custom-endpoint row, and that row's `api` (no UI, passed through untouched) and `tools:
// false` (the form's "Model supports tool calls" checkbox, unchecked) — both must survive an
// edit/save round-trip.
function _rowExtras(src, id) {
  const extra = {};
  if (isImageModel(src)) {
    extra.purpose = 'image';
    extra.imageDefaults = { ...IMAGE_DEFAULTS, ...src.imageDefaults };
  }
  if (id !== PI_DEFAULT_PROVIDER) extra.provider = id;
  if (id === PI_CUSTOM_PROVIDER) {
    extra.baseUrl = String(src?.baseUrl ?? '').trim();
    const api = String(src?.api ?? '').trim();
    if (api) extra.api = api;
    if (src?.tools === false) extra.tools = false;
  }
  if (src?.apiKeyAction) extra.apiKeyAction = src.apiKeyAction;
  if (src?.credentialRef) extra.credentialRef = { ...src.credentialRef };
  if (src?.hasApiKey !== undefined) extra.hasApiKey = !!src.hasApiKey;
  return extra;
}

// One EMITTED/SAVED row — the ONLY place the openrouter/ prefix is added, so an OpenRouter
// row round-trips unchanged.
function _piRow(src) {
  const id = normalizePiProvider(src?.provider);
  return { model: applyPiModelPrefix(src?.model, id), apiKey: String(src?.apiKey ?? '').trim(), ..._rowExtras(src, id) };
}

// One WORKING/DISPLAY row — the mirror image of _piRow(): prefix stripped, same extras. Must
// stay a separate constructor: reusing _piRow() here would add the prefix straight back and
// the strip would never take effect.
function _displayRow(src) {
  const id = normalizePiProvider(src?.provider);
  return { model: stripPiModelPrefix(src?.model, id), apiKey: String(src?.apiKey ?? ''), ..._rowExtras(src, id) };
}

// Case-insensitive identity of a row as SAVED — same key sanitizePiModels() de-dupes on, so
// `anthropic/x` and `openrouter/anthropic/x` collide here exactly as they would server-side.
const _saveKey = (row) => _piRow(row).model.toLowerCase();

/**
 * Dual-shape seed: turn a caller's `value` into the working [{model, apiKey}] array in
 * DISPLAY form (an OpenRouter row's `openrouter/` prefix stripped — see above). Accepts the
 * current `value.piModels` (objects or bare model-id strings, prefixed or not) and the legacy
 * `value.piModel`/`value.piApiKey` scalars (still round-tripped for back-compat by every
 * caller — see emit() below). Always returns at least one row so callers never see an empty
 * array (that synthetic blank row is dropped again by buildPiRowState()); caps at
 * PI_MAX_MODELS. Returns fresh objects — never aliases the caller's array, so mutating the
 * result never mutates caller state out from under it.
 */
export function normalizePiModels(value) {
  const raw = Array.isArray(value?.piModels) ? value.piModels : null;
  let rows = raw
    ? raw.map((e) => _displayRow(typeof e === 'string' ? { model: e } : e))
    : (value?.piModel || value?.piApiKey)
      ? [_displayRow({ model: value.piModel, apiKey: value.piApiKey })]
      : [];
  rows = rows.slice(0, PI_MAX_MODELS);
  return rows.length ? rows : [{ model: '', apiKey: '' }];
}

// True when a row's provider needs an API key and the row has neither a typed one nor a saved one.
function _lacksKey(row) {
  const meta = piProviderMeta(row?.provider);
  const preservesKey = row?.apiKeyAction === 'preserve' && row?.hasApiKey
    && normalizePiProvider(row?.credentialRef?.provider) === meta.id;
  return meta.keyRequired && !String(row?.apiKey ?? '').trim() && !preservesKey;
}

// (TPT191) What a row still lacks, as a field name, or '' when it is complete: a model id
// always; an API key unless the provider's `keyRequired` is false; a valid base URL on a
// custom-endpoint row. The same three rules sanitizePiModels() drops a row on server-side.
function _rowGap(row) {
  const imageIssue = imageSettingsIssue(row);
  if (imageIssue) return imageIssue;
  if (!String(row?.model ?? '').trim()) return 'model';
  if (_lacksKey(row)) return 'apiKey';
  if (normalizePiProvider(row?.provider) === PI_CUSTOM_PROVIDER && !normalizePiBaseUrl(row?.baseUrl)) return 'baseUrl';
  return '';
}

// A row config.json already holds that lacks only its key on this machine (rendererPiModels()
// reports it with `hasApiKey: false`). Re-authentication may leave such a row as it is.
const _isSavedKeyless = (row) => _rowGap(row) === 'apiKey' && row?.hasApiKey === false
  && !!row.credentialRef && normalizePiProvider(row.credentialRef.provider) === normalizePiProvider(row.provider);

/**
 * Persistence filter shared by the create wizard, setup-modal and agents-modal: trimmed rows
 * that are COMPLETE (an incomplete row is never saved) — a model id, an API key unless the
 * provider is keyless (`keyRequired: false`, e.g. a local Ollama custom endpoint), and a valid
 * `baseUrl` on a custom-endpoint row. Rows are built by _piRow(), i.e. the same on-disk shape
 * the server's sanitizePiModels() produces, and an OpenRouter row's id is stored WITH its
 * `openrouter/` prefix whichever form the caller holds (idempotent, never doubled). Returns
 * fresh plain objects, safe to structured-clone across IPC.
 * `keepKeyless` (re-authentication) also keeps, in place, each saved row that lacks only its key,
 * with `apiKeyAction: 'missing'`: the server then leaves that row in config.json without a key.
 */
export function computePiSaveRows(piModels, { keepKeyless = false } = {}) {
  return (piModels || []).map((m) => _piRow(m)).flatMap((m) => {
    if (!_rowGap(m)) return [m];
    return keepKeyless && _isSavedKeyless(m) ? [{ ...m, apiKeyAction: 'missing' }] : [];
  });
}

/**
 * (TPT172) Working UI state for the Pi cards: every configured row starts `enabled` (the
 * checkbox flag is UI-only and never emitted) and row 0 is the default — the server treats
 * PI_MODELS[0] as the default model. Drops normalizePiModels()'s synthetic blank row: with no
 * real row the grid renders a placeholder card, not a nameless model card.
 */
export function buildPiRowState(value) {
  const rows = normalizePiModels(value)
    .filter((r) => r.model)
    .map((r) => ({ ...r, enabled: true }));
  return { rows, defaultIdx: rows.length ? 0 : -1 };
}

/**
 * (TPT172) Rows in the order they are emitted/saved: the default row FIRST (the server reads
 * PI_MODELS[0] as the default — there is no dedicated key), the rest in display order.
 * Unchecked rows are omitted — an unchecked model is not configured for the project. Applied
 * at emit time only, never to the on-screen order, so cards don't jump under the cursor.
 */
export function orderPiModelsForSave(rows, defaultIdx) {
  const on = (rows || []).map((row, i) => ({ row, i })).filter(({ row }) => row.enabled !== false);
  return [...on.filter(({ i }) => i === defaultIdx), ...on.filter(({ i }) => i !== defaultIdx)]
    .map(({ row }) => row);
}

/**
 * (TPT172) First problem with the Add/Edit form's draft, or null when it can be committed.
 * `editIdx` is the row being edited (skipped by the duplicate check). Duplicates are judged on
 * the SAVED id, so `anthropic/x` collides with an existing `openrouter/anthropic/x`.
 */
export function addPiModelIssue(rows, draft, editIdx = -1) {
  const gap = _rowGap(draft);
  if (gap) return _gapText(gap);
  const key = _saveKey(draft);
  const clash = (rows || []).some((r, i) => i !== editIdx && _saveKey(r) === key);
  return clash ? t('agentSelect.duplicateModel') : null;
}

function _gapText(gap) {
  if (gap === 'model') return t('agentSelect.errModelRequired');
  if (gap === 'apiKey') return t('agentSelect.errApiKeyRequired');
  if (gap === 'baseUrl') return t('agentSelect.errBaseUrlRequired');
  return t(`agentSelect.err.${gap}`);
}

// A row's on-screen name, the same on its card and in the messages about it.
function _rowName(row) {
  const { label } = piProviderMeta(row?.provider);
  const model = stripPiModelPrefix(row?.model, row?.provider);
  return model ? `${label} · ${model}` : label;
}

/**
 * Why the enabled Pi rows of `value` (the shapes piCredentialsMissing() takes) cannot be used, as
 * the message a blocked Next shows, or null when they can. It names the model and what it lacks;
 * every row without its API key is listed at once. The form validates each row it commits, so
 * this is about rows read from config.json.
 * `keepKeyless` (re-authentication) accepts saved rows that lack only their key — the rows
 * computePiSaveRows() keeps under the same option.
 */
export function piRowsIssue(value, { keepKeyless = false } = {}) {
  if (!value?.availableAgents?.includes('pi')) return null;
  const models = normalizePiModels(value);
  if (models.every((m) => !m.model)) return t('agentSelect.addAtLeastOneModel');
  const gaps = models.map((row) => ({ row, gap: keepKeyless && _isSavedKeyless(row) ? '' : _rowGap(row) }));
  const keyless = gaps.filter(({ gap }) => gap === 'apiKey');
  if (keyless.length) return t('agentSelect.rowsMissingKey', { names: keyless.map(({ row }) => _rowName(row)).join(', ') });
  const broken = gaps.find(({ gap }) => gap);
  if (broken) return `${_rowName(broken.row)}: ${_gapText(broken.gap)}`;
  const seen = new Set();
  for (const m of models) {
    const key = _saveKey(m);
    if (seen.has(key)) return `${_rowName(m)}: ${t('agentSelect.duplicateModel')}`;
    seen.add(key);
  }
  return null;
}

/**
 * (TPT172) Pure card model behind the grid. Maps `agents` (claude/codex/pi) to one descriptor
 * per rendered card, expanding `pi` in place:
 *   agent          claude / codex                                    checkbox + radio
 *   pi-model       pi available, one per configured row              checkbox + radio
 *   pi-empty       pi available, no rows yet — one placeholder card  neither (nothing to enable)
 *   pi-unavailable pi CLI missing — exactly ONE dimmed card          disabled, no Add button
 * Every Pi card keeps `id: 'pi'` — the emitted taskAgent must stay the literal 'pi'; `piIdx`
 * (the row's display index) is the only discriminator between two Pi cards. A `pi-model` card's
 * `noTools` is true only for a custom-endpoint row declared `tools: false` (its "No tools" badge);
 * `keyMissing` for a row, on or off, whose provider needs an API key it does not have (its "API key
 * missing" badge). A provider the registry does not know yet is not judged: it may need no key.
 */
export function buildAgentCardRows({ agents, piModels = [], enabledIds = [], defaultId = '', piDefaultIdx = -1, single = false }) {
  const out = [];
  for (const { id, label, available, reason, detail } of agents) {
    if (id !== 'pi') {
      out.push({
        kind: 'agent', id, piIdx: -1, color: AGENT_COLORS[id] || '#888', available,
        enabled: enabledIds.includes(id), isDefault: defaultId === id,
        name: _displayName(id, label), reason, detail: detail || null, hasCheckbox: !single, hasRadio: true,
      });
      continue;
    }
    const color = AGENT_COLORS.pi;
    if (!available) {
      out.push({
        kind: 'pi-unavailable', id, piIdx: -1, color, available: false, enabled: false, isDefault: false,
        name: _displayName(id, label), reason, detail: detail || null, hasCheckbox: !single, hasRadio: true,
      });
    } else if (!piModels.length) {
      out.push({
        kind: 'pi-empty', id, piIdx: -1, color, available: true, enabled: false, isDefault: false,
        name: _displayName(id, label), reason: '', hasCheckbox: false, hasRadio: false,
      });
    } else {
      piModels.forEach((row, i) => {
        const meta = piProviderMeta(row.provider);
        const providerLabel = meta.label;
        const modelText = stripPiModelPrefix(row.model, row.provider);
        const providerKnown = _piProviders.some((p) => p.id === meta.id);
        out.push({
          kind: 'pi-model', id, piIdx: i, color, available: true,
          enabled: row.enabled !== false, isDefault: defaultId === 'pi' && i === piDefaultIdx,
          providerLabel, modelText, storedModel: _piRow(row).model,
          name: _rowName(row), reason: '', hasCheckbox: !single, hasRadio: true,
          keyMissing: providerKnown && _lacksKey(row),
          noTools: !isImageModel(row) && meta.id === PI_CUSTOM_PROVIDER && row.tools === false,
          imagePurpose: isImageModel(row),
        });
      });
    }
  }
  return out;
}

// (TPT9387) Counter behind each rendered picker's id prefix (see `uid` in renderAgentSelect()).
let _pickerSeq = 0;

/**
 * Render agent selection into container.
 * @param {HTMLElement} container - mount target (contents replaced)
 * @param {object} opts
 * @param {{id:string,label:string,available:boolean}[]} opts.agents - all agents (available or not)
 * @param {{availableAgents:string[],taskAgent:string,piModels?:{model:string,apiKey:string,provider?:string}[],piModel?:string,piApiKey?:string,claudeModel?:string,codexModel?:string}} opts.value - current
 *   selection state. `piModels` (C1121, up to PI_MAX_MODELS rows, each becoming its own card —
 *   TPT172) is preferred; the legacy `piModel`/`piApiKey` scalar pair is still accepted as a
 *   one-row fallback (normalizePiModels()). Ids may be stored (`openrouter/…`) or display form.
 *   `claudeModel`/`codexModel` (C1161) seed the opt-in `opts.modelSelects` blocks — ignored
 *   when `modelSelects` isn't passed.
 * @param {function} opts.onChange - called with updated {availableAgents, taskAgent, piModels, piModel, piApiKey, claudeModel, codexModel}
 *   on every change. `piModels` holds only the CHECKED rows in STORED form (`openrouter/` prefix
 *   present), default row first (TPT172); `availableAgents` contains 'pi' iff at least one Pi row
 *   is checked. piModel/piApiKey mirror piModels[0] (the default row) for callers not yet upgraded
 *   to the array (C1122). claudeModel/codexModel are only meaningful when the caller passed
 *   `opts.modelSelects`; callers that don't can just ignore the two extra keys.
 * @param {function} [opts.onReCheck] - called when Re-Check button is clicked (force re-detect);
 *   async; the button shows a spinner while pending. Rendered whenever provided — in the
 *   populated grid header and in the all-unavailable empty state.
 * @param {{[agentId:string]:{label:string,options:{value:string,label:string,description?:string}[],defaultValue?:string,placeholder?:{value:string,label:string}}}} [opts.modelSelects] -
 *   (C1161, TPT637) opt-in per-agent model pick. That agent's card reads `<Agent> · <model label>`,
 *   the same name row as a Pi card, and while the agent is enabled its ✎ opens one inline form
 *   (the model `<select>`, Cancel / Save) under the card. Omit entirely for callers that have no
 *   model picker (the create wizard, the open-existing/re-auth setup modal) — they get exactly the
 *   pre-C1161 markup.
 */
export function renderAgentSelect(container, { agents, value, onChange, onReCheck, modelSelects }) {
  const availableOnes = agents.filter(a => a.available);

  // All agents unavailable: show install guidance + Re-Check button instead of the grid.
  if (availableOnes.length === 0) {
    _renderEmpty(container, agents, onReCheck);
    return;
  }

  const single = availableOnes.length <= 1;
  // (TPT9387) Per-render prefix for the Default radios' ids, so two pickers on screen at once
  // (a wizard under Edit Agents) never share one: each card's name cell is a <label for> its radio.
  const uid = String(++_pickerSeq);
  const availableIdSet = new Set(availableOnes.map(a => a.id));
  const piAvailable = availableIdSet.has('pi');

  // Working state (mutated by interactions)
  let enabledIds = value.availableAgents?.length
    ? [...value.availableAgents]
    : availableOnes.map(a => a.id);
  let defaultId = value.taskAgent || availableOnes[0]?.id || '';
  // Ensure default is always in enabledIds
  if (defaultId && !enabledIds.includes(defaultId)) enabledIds.push(defaultId);

  // (TPT172) One working row per configured Pi model, in DISPLAY form (prefix stripped), each
  // with a UI-only `enabled` flag (the row's checkbox) that _piRow() never emits. A row on disk
  // is "configured", but it is only CHECKED when Pi itself was enabled — a project that has
  // PI_MODELS stored while Pi is unchecked must not be silently re-enabled by opening the picker.
  const piSeed = buildPiRowState(value);
  const piModels = piSeed.rows;
  let piDefaultIdx = piSeed.defaultIdx;
  let clearPiModels = !!value?.clearPiModels;
  // Single-installed-agent mode has no checkboxes, so its rows can never be toggled on later.
  const piRowsOn = !piAvailable || single || enabledIds.includes('pi');
  piModels.forEach((r) => { r.enabled = piRowsOn; });
  // The one open inline form. Pi Add/Edit: { mode: 'add'|'edit', idx, draft: {provider, model,
  // apiKey}, issue } — lives here, not in piModels; a row only enters piModels once it validates.
  // (TPT637) Claude/Codex model: { mode: 'model', id, initial } — `initial` is the pick the form
  // opened with, for Cancel. Opening either kind replaces the other.
  let form = null;

  // C1161 — one working value per opt-in model-select entry, keyed by agent id. Seeded from
  // `value.{id}Model` (agents-modal.js's flat claudeModel/codexModel fields) falling back to
  // the entry's declared default/placeholder value. No-op object when the caller passes no
  // `modelSelects` — wizard/setup-modal never see this key.
  const agentModels = {};
  for (const id of Object.keys(modelSelects || {})) {
    const entry = modelSelects[id];
    const seeded = value?.[`${id}Model`];
    agentModels[id] = seeded !== undefined && seeded !== null
      ? seeded
      : (entry.defaultValue ?? entry.placeholder?.value ?? '');
  }

  // 'pi' membership in enabledIds is DERIVED: on iff at least one Pi row is checked. Also keeps
  // the default Pi row on a checked row, and gives a default back to a Pi-only project the
  // moment its first model is added.
  const syncPiEnabledId = () => {
    if (!piAvailable) return;
    const anyOn = piModels.some((r) => r.enabled !== false);
    const has = enabledIds.includes('pi');
    if (anyOn && !has) {
      enabledIds.push('pi');
      if (!defaultId) defaultId = 'pi';
    } else if (!anyOn && has) {
      enabledIds = enabledIds.filter((x) => x !== 'pi');
      if (defaultId === 'pi') defaultId = enabledIds[0] || '';
    }
    if (anyOn && (piDefaultIdx < 0 || piModels[piDefaultIdx]?.enabled === false)) {
      piDefaultIdx = piModels.findIndex((r) => r.enabled !== false);
    }
  };

  // Prune stale selection: an id that was enabled/default on a prior render (e.g. before a
  // Re-Check) but is no longer available now (uninstalled, logged out) must not survive —
  // otherwise it gets written to AVAILABLE_AGENTS/TASK_AGENT at Confirm despite being unusable.
  // (TPT172) syncPiEnabledId() rides the same rail: `pi` enabled on disk with no model rows
  // is dropped here and re-emitted, so the caller never keeps an enabled Pi with nothing to run.
  const prevEnabledIds = enabledIds;
  const prevDefaultId = defaultId;
  enabledIds = enabledIds.filter(id => availableIdSet.has(id));
  if (!availableIdSet.has(defaultId)) defaultId = enabledIds[0] || availableOnes[0]?.id || '';
  if (defaultId && !enabledIds.includes(defaultId)) enabledIds.push(defaultId);
  syncPiEnabledId();
  const pruned = defaultId !== prevDefaultId
    || enabledIds.length !== prevEnabledIds.length
    || enabledIds.some(id => !prevEnabledIds.includes(id));

  const emit = () => {
    syncPiEnabledId();
    // Default row first (PI_MODELS[0] IS the default), unchecked rows omitted, prefix added
    // back exactly once by _piRow(). Deep-copied so the caller's stored array is never aliased.
    const ordered = orderPiModelsForSave(piModels, piDefaultIdx).map((m) => _piRow(m));
    onChange({
      availableAgents: [...enabledIds],
      taskAgent: defaultId,
      piModels: ordered,
      clearPiModels,
      // Legacy row-0 mirror (= the default row) — setup-modal.js's scalar readers and callers
      // persisting config (project-creation-wizard.js → main.js) keep them around for back-compat.
      piModel: ordered[0]?.model || '',
      piApiKey: ordered[0]?.apiKey || '',
      // C1161 — one flat `{id}Model` key per opt-in modelSelects entry (e.g. claudeModel,
      // codexModel). Absent entirely when the caller passed no modelSelects.
      ...Object.fromEntries(Object.keys(modelSelects || {}).map((id) => [`${id}Model`, agentModels[id]])),
    });
  };

  const headerNote = single
    ? `<p class="setup-modal-hint">${t('agentSelect.oneAgentDetected')}</p>`
    : `<p class="setup-modal-hint">${t('agentSelect.enableAgentsHint')}</p>`;
  const recheckHtml = typeof onReCheck === 'function' ? _recheckBtnHtml() : '';
  // `--single`: one installed agent, so no card has an enable switch (see buildAgentCardRows()).
  container.innerHTML = `
    <div class="setup-modal-agent-header">${headerNote}${recheckHtml}</div>
    <div class="setup-modal-agent-grid${single ? ' setup-modal-agent-grid--single' : ''}"></div>
    <p class="setup-modal-agent-extra-note setup-modal-agent-unchecked-note" hidden>${_esc(t('agentSelect.uncheckedNotSaved'))}</p>`;
  if (recheckHtml) _wireRecheck(container, onReCheck);

  const gridEl = container.querySelector('.setup-modal-agent-grid');
  const noteEl = container.querySelector('.setup-modal-agent-unchecked-note');

  // (TPT637) Card model view for an agent with a modelSelects entry, or null. An unavailable agent
  // gets none (plain name, like the C1161 block it replaced, which was hidden there too), and only
  // an enabled card carries the ✎ — a disabled card shows its model but cannot edit it.
  const modelView = (d) => {
    const entry = d.kind === 'agent' && d.available ? modelSelects?.[d.id] : null;
    return entry ? { ...agentModelPick(entry, agentModels[d.id]), editable: d.enabled } : null;
  };

  // Rebuilds ONLY the grid's children (cards, the open inline form) from working state. Called on
  // structural changes — checkbox, radio, Add/Save/Cancel/Edit/Remove — never on typing or a model
  // pick, so the form controls keep their caret and focus. All listeners are delegated on gridEl
  // below, so a rebuild never needs re-wiring.
  function renderGrid() {
    const cards = buildAgentCardRows({ agents, piModels, enabledIds, defaultId, piDefaultIdx, single });
    let html = '';
    cards.forEach((d, i) => {
      const model = modelView(d);
      // The card whose inline form is open right under it: the two are drawn as one unit.
      const modelFormOpen = !!model?.editable && form?.mode === 'model' && form.id === d.id;
      const piFormOpen = d.kind === 'pi-model' && form?.mode === 'edit' && form.idx === d.piIdx;
      html += _cardHtml(d, model, { uid, editing: modelFormOpen || piFormOpen });
      if (modelFormOpen) {
        html += _modelFormHtml(d.id, d.name, modelSelects[d.id], agentModels[d.id]);
      }
      if (piFormOpen) {
        html += _piFormHtml(form, piModels.length);
      }
      // After the last Pi card: the inline Add form, or the quiet "+ Add model" row.
      if (d.id === 'pi' && cards[i + 1]?.id !== 'pi' && piAvailable) {
        html += form?.mode === 'add' ? _piFormHtml(form, piModels.length) : _piAddRowHtml(piModels.length);
      }
    });
    gridEl.innerHTML = html;
    // Only worth saying when SOME (not all) models are unchecked: unchecking every Pi model
    // disables Pi and leaves the stored rows alone, so nothing is lost in that case.
    const checked = piModels.filter((r) => r.enabled !== false).length;
    noteEl.hidden = !(piAvailable && checked > 0 && checked < piModels.length);
  }

  // Re-focus the control the user just toggled — the rebuild replaced it.
  const refocus = (cls, id, piIdx) => {
    const idx = id === 'pi' ? `[data-pi-idx="${piIdx}"]` : '';
    gridEl.querySelector(`.${cls}[data-id="${id}"]${idx}`)?.focus();
  };

  // (TPT9387) Where focus goes once the Pi form closes or a model row is removed — the rebuild
  // replaced the control that had it, and keyboard users must not be dropped to <body>: that row's
  // ✎ (or the × now at the removed row's place), else "+ Add model", else the last row's ✎.
  const focusPiControl = (cls, idx) => {
    const target = (idx >= 0 && gridEl.querySelector(`.${cls}[data-pi-idx="${idx}"]`))
      || gridEl.querySelector('.sma-pi-add:not(:disabled)')
      || gridEl.querySelector(`.sma-pi-edit[data-pi-idx="${piModels.length - 1}"]`);
    target?.focus();
  };

  const openForm = (mode, idx) => {
    const row = mode === 'edit' ? piModels[idx] : null;
    form = {
      mode, idx,
      draft: {
        provider: normalizePiProvider(row?.provider),
        model: row ? row.model : '',
        apiKey: row ? row.apiKey : '',
        apiKeyAction: row?.apiKeyAction,
        credentialRef: row?.credentialRef,
        hasApiKey: row?.hasApiKey,
        baseUrl: row?.baseUrl || '',
        api: row?.api || '', // no input for it — carried so an edit never drops it
        tools: row?.tools, // the "Model supports tool calls" checkbox: false = unchecked, else checked
        purpose: row?.purpose || 'text',
        imageDefaults: { ...IMAGE_DEFAULTS, ...row?.imageDefaults },
      },
      issue: '',
    };
    closeSuggest();
    renderGrid();
    const modelInp = gridEl.querySelector('.sma-pi-model');
    if (modelInp) {
      modelInp.focus();
      modelInp.setSelectionRange(modelInp.value.length, modelInp.value.length);
      modelInp.closest('.setup-modal-agent-form')?.scrollIntoView?.({ block: 'nearest' });
    }
  };

  const setFormIssue = (issue) => {
    if (!form) return;
    form.issue = issue;
    const hint = gridEl.querySelector('.setup-modal-agent-form .setup-modal-agent-extra-hint');
    if (!hint) return;
    hint.textContent = issue;
    hint.hidden = !issue;
  };

  // ── (TPT637) Claude/Codex model form ──────────────────────────────────────
  // A pick applies the moment the <select> changes (see the change listener), as the C1161 select
  // did, so the host modal's own Save never drops a pick left in an open form. Cancel puts back the
  // pick the form opened with; Save only closes it. Either way focus goes back to the card's ✎.
  const openModelForm = (id) => {
    if (form?.mode !== 'model' || form.id !== id) {
      form = { mode: 'model', id, initial: agentModels[id] };
      closeSuggest();
      renderGrid();
    }
    const sel = gridEl.querySelector('.sma-model-select');
    if (sel) {
      sel.focus();
      sel.closest('.setup-modal-agent-form')?.scrollIntoView?.({ block: 'nearest' });
    }
  };

  const closeModelForm = (revert) => {
    if (form?.mode !== 'model') return;
    const { id, initial } = form;
    const reverted = revert && agentModels[id] !== initial;
    if (reverted) agentModels[id] = initial;
    form = null;
    renderGrid();
    if (reverted) emit();
    refocus('sma-model-edit', id);
  };

  // Keep the card's `<Agent> · <model>` label on the live pick without a rebuild, so the open
  // form's <select> keeps focus while the user is still choosing.
  const paintModelLabel = (id) => {
    const pick = agentModelPick(modelSelects[id], agentModels[id]);
    const label = gridEl.querySelector(`.setup-modal-agent-card[data-id="${id}"] .setup-modal-agent-model`);
    if (!label) return;
    label.textContent = pick.label;
    label.title = pick.value || pick.label;
  };

  // ── (TPT191) Model typeahead ──────────────────────────────────────────────
  // Suggestions from GET /api/pi/models for the draft's provider, filtered client-side. An
  // aid only: the input stays free text and an empty/failed catalog just shows nothing. The
  // list is portaled to <body> (a scrolling grid or step body would clip it) and sits above
  // every host modal. Picking mutates the draft + input in place — no re-render, the caret stays
  // put.
  let suggest = null; // { el, input, items, active, at }
  // The list is placed at the input's on-screen rect (`at`), so a scroll that moves the input
  // closes it: the grid's own scroll (Edit Agents) or the fixed-size wizards' scrolling step body
  // (TPT9386). Scroll events don't bubble, so this listens in the capture phase on document while
  // the list is open, reacts only to a scroller that contains the input (never the list's own
  // scroll), and only when the input really moved — the scroll that focusing or scrollIntoView()
  // starts just before the list opens arrives afterwards, with the input already where the list
  // was placed.
  const closeOnScroll = (e) => {
    const scroller = e.target;
    if (!suggest || scroller === document || !scroller?.contains?.(suggest.input)) return;
    const r = suggest.input.getBoundingClientRect();
    if (!suggest.at || r.top !== suggest.at.top || r.left !== suggest.at.left) closeSuggest();
  };
  function closeSuggest() {
    if (!suggest) return;
    suggest.el.remove();
    suggest.input.setAttribute('aria-expanded', 'false');
    suggest = null;
    document.removeEventListener('scroll', closeOnScroll, true);
  }
  const pickSuggestion = (catalogId) => {
    if (!form || !suggest) return;
    const input = suggest.input;
    form.draft.model = piCatalogDisplayId(catalogId, form.draft.provider);
    input.value = form.draft.model;
    closeSuggest();
    if (form.issue) setFormIssue('');
    input.focus();
  };
  const paintSuggest = () => {
    const { el, input, items, active } = suggest;
    el.innerHTML = items.map((id, i) => `<div class="sma-pi-suggest-option${i === active ? ' active' : ''}" role="option" data-index="${i}">${_esc(id)}</div>`).join('');
    const r = input.getBoundingClientRect();
    suggest.at = { top: r.top, left: r.left };
    const below = window.innerHeight - r.bottom;
    const h = Math.min(el.scrollHeight, 220);
    el.style.left = `${r.left}px`;
    el.style.width = `${r.width}px`;
    el.style.top = below < h + 8 && r.top > below ? `${Math.max(4, r.top - h - 2)}px` : `${r.bottom + 2}px`;
    el.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
  };
  async function openSuggest(input) {
    if (!form?.draft) return;
    const provider = form.draft.provider;
    const purpose = form.draft.purpose;
    const ids = await fetchPiModels(provider, purpose);
    // Stale by the time the catalog arrived: form closed or swapped for a Claude/Codex model form
    // (which has no draft), provider switched, focus moved on.
    if (!form?.draft || form.draft.provider !== provider || form.draft.purpose !== purpose || !input.isConnected || document.activeElement !== input) return;
    const items = filterPiModelSuggestions(ids, input.value);
    if (!items.length) { closeSuggest(); return; }
    if (!suggest || suggest.input !== input) {
      closeSuggest();
      const el = document.createElement('div');
      el.className = 'sma-pi-suggest';
      el.setAttribute('role', 'listbox');
      // mousedown (not click) + preventDefault keeps focus in the input, so blur never closes
      // the list before the pick registers.
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const opt = e.target.closest?.('.sma-pi-suggest-option');
        if (opt && suggest) pickSuggestion(suggest.items[Number(opt.dataset.index)]);
      });
      document.body.appendChild(el);
      document.addEventListener('scroll', closeOnScroll, { capture: true, passive: true });
      input.setAttribute('aria-expanded', 'true');
      suggest = { el, input, items, active: -1, at: null };
    } else {
      suggest.items = items;
      suggest.active = -1;
    }
    paintSuggest();
  }
  // True when the key was consumed by the open list. Enter with no highlighted item falls
  // through to the form commit; Escape is swallowed ONLY while the list is open, so the host
  // modal's document-level Escape still closes the modal otherwise.
  function suggestKeydown(e) {
    if (!suggest) {
      if (e.key === 'ArrowDown') { e.preventDefault(); openSuggest(e.target); return true; }
      return false;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = suggest.items.length;
      suggest.active = e.key === 'ArrowDown' ? (suggest.active + 1) % n : (suggest.active - 1 + n) % n;
      paintSuggest();
      return true;
    }
    if (e.key === 'Enter' && suggest.active >= 0) {
      e.preventDefault();
      pickSuggestion(suggest.items[suggest.active]);
      return true;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSuggest();
      return true;
    }
    return false;
  }
  gridEl.addEventListener('focusin', (e) => { if (e.target.matches('.sma-pi-model')) openSuggest(e.target); });
  gridEl.addEventListener('focusout', (e) => { if (e.target.matches('.sma-pi-model')) closeSuggest(); });

  // Validate, then commit the form's draft as a checked row. `_displayRow()` strips a typed
  // `openrouter/` so the working array stays in display form whichever form was typed; _piRow()
  // adds it back once at emit time.
  const submitForm = () => {
    if (!form) return;
    const editIdx = form.mode === 'edit' ? form.idx : -1;
    const issue = addPiModelIssue(piModels, form.draft, editIdx);
    if (issue) { setFormIssue(issue); return; }
    const row = _displayRow({ ...form.draft, apiKey: String(form.draft.apiKey).trim() });
    closeSuggest();
    if (editIdx >= 0) piModels[editIdx] = { ...row, enabled: piModels[editIdx] ? piModels[editIdx].enabled : true };
    else if (piModels.length < PI_MAX_MODELS) piModels.push({ ...row, enabled: true });
    if (piModels.length) clearPiModels = false;
    form = null;
    syncPiEnabledId();
    renderGrid();
    emit();
    focusPiControl('sma-pi-edit', editIdx);
  };

  const removeRow = (idx) => {
    if (!piModels[idx]) return;
    piModels.splice(idx, 1);
    if (!piModels.length) clearPiModels = true;
    if (piDefaultIdx === idx) piDefaultIdx = piModels.length ? Math.min(idx, piModels.length - 1) : -1;
    else if (piDefaultIdx > idx) piDefaultIdx -= 1; // same row, one slot up
    // An open form pointed at this row (or a later one whose index just shifted) — close it.
    if (form?.mode === 'edit' && form.idx >= idx) { form = null; closeSuggest(); }
    syncPiEnabledId();
    renderGrid();
    emit();
    focusPiControl('sma-pi-remove', Math.min(idx, piModels.length - 1));
  };

  // ── Checkbox / radio ──────────────────────────────────────────────────────
  // A Pi checkbox toggles ONE model row; 'pi' in enabledIds follows from syncPiEnabledId().
  function onCheckbox(cb) {
    const id = cb.dataset.id;
    if (id === 'pi') {
      const row = piModels[Number(cb.dataset.piIdx)];
      if (row) row.enabled = cb.checked;
      syncPiEnabledId();
    } else if (cb.checked) {
      if (!enabledIds.includes(id)) enabledIds.push(id);
      // (TPT653) No usable Default — every agent was unchecked, or the Default is no longer
      // enabled: the agent just checked takes it, as syncPiEnabledId() does for Pi.
      if (!defaultId || !enabledIds.includes(defaultId)) defaultId = id;
    } else {
      enabledIds = enabledIds.filter((x) => x !== id);
      // If this was the default, shift to first remaining enabled agent
      if (defaultId === id) defaultId = enabledIds[0] || '';
      // (TPT637) A disabled card has no ✎, so its open model form goes too; the pick is kept.
      if (form?.mode === 'model' && form.id === id) form = null;
    }
    renderGrid();
    emit();
    refocus('sma-cb', id, cb.dataset.piIdx);
  }

  function onRadio(r) {
    if (!r.checked) return;
    defaultId = r.dataset.id;
    // Selecting a default implicitly enables that agent (or that Pi model row).
    if (defaultId === 'pi') {
      const i = Number(r.dataset.piIdx);
      if (piModels[i]) { piModels[i].enabled = true; piDefaultIdx = i; }
      syncPiEnabledId();
    } else if (!enabledIds.includes(defaultId)) {
      enabledIds.push(defaultId);
    }
    renderGrid();
    emit();
    refocus('sma-radio', r.dataset.id, r.dataset.piIdx);
  }

  gridEl.addEventListener('change', (e) => {
    const el = e.target;
    if (el.matches('.sma-cb')) onCheckbox(el);
    else if (el.matches('.sma-radio')) onRadio(el);
    else if (el.matches('.sma-model-select')) {
      agentModels[el.dataset.id] = el.value;
      paintModelLabel(el.dataset.id);
      emit();
    }
    // Custom endpoint only: an unchecked "Model supports tool calls" stores `tools: false`; a
    // checked one leaves the field unset, so the default (tool-capable) is never written.
    else if (el.matches('.sma-pi-tools') && form) form.draft.tools = el.checked ? undefined : false;
    else if (el.matches('.sma-pi-purpose') && form) {
      form.draft.purpose = el.value;
      if (isImageModel(form.draft) && form.draft.provider !== 'openrouter') {
        form.draft.provider = 'openrouter';
        form.draft.apiKeyAction = 'clear';
        form.draft.hasApiKey = false;
        form.draft.apiKey = '';
      }
      closeSuggest();
      renderGrid();
    } else if (el.matches('.sma-pi-aspect') && form) form.draft.imageDefaults.aspectRatio = el.value;
    else if (el.matches('.sma-pi-provider') && form) {
      // (TPT163/TPT191) Provider change updates the form in place — no re-render, so focus and
      // any typed text survive: placeholders, the key label ("optional" for a keyless provider)
      // and the Base URL and tool-support rows (custom endpoint only; a hidden row's draft value is
      // dropped at commit by _rowExtras()). The typed model text is left alone
      // (strip/add are both no-ops off OpenRouter, and applied once at commit time under
      // whichever provider is chosen).
      const nextProvider = normalizePiProvider(el.value);
      if (nextProvider !== form.draft.provider && form.draft.apiKeyAction === 'preserve') {
        form.draft.apiKeyAction = 'clear';
        form.draft.hasApiKey = false;
      }
      form.draft.provider = nextProvider;
      const meta = piProviderMeta(form.draft.provider);
      const formEl = el.closest('.setup-modal-agent-form');
      const modelInp = formEl && formEl.querySelector('.sma-pi-model');
      const keyInp = formEl && formEl.querySelector('.sma-pi-key');
      const keyLabel = formEl && formEl.querySelector('.sma-pi-key-label');
      const baseField = formEl && formEl.querySelector('.setup-modal-agent-extra-field--baseurl');
      const toolsField = formEl && formEl.querySelector('.setup-modal-agent-extra-field--tools');
      if (modelInp) modelInp.placeholder = isImageModel(form.draft) ? 'recraft/recraft-v3' : meta.modelPlaceholder;
      if (keyInp) { keyInp.placeholder = meta.keyPlaceholder; keyInp.setAttribute('aria-label', _keyLabel(meta)); }
      const clearBtn = formEl && formEl.querySelector('.sma-pi-key-clear');
      if (clearBtn && !form.draft.hasApiKey) clearBtn.hidden = true;
      if (keyLabel) keyLabel.textContent = _keyLabel(meta);
      if (baseField) baseField.hidden = !meta.supportsBaseUrl;
      if (toolsField) toolsField.hidden = isImageModel(form.draft) || meta.id !== PI_CUSTOM_PROVIDER;
      closeSuggest();
      fetchPiModels(form.draft.provider, form.draft.purpose); // warm the catalog for the model input
      setFormIssue('');
    }
  });

  // Typing mutates the draft in place and never re-renders, so the caret never moves.
  gridEl.addEventListener('input', (e) => {
    const el = e.target;
    if (!form) return;
    if (el.matches('.sma-pi-model')) { form.draft.model = el.value; openSuggest(el); }
    else if (el.matches('.sma-pi-key')) {
      form.draft.apiKey = el.value;
      form.draft.apiKeyAction = el.value.trim() ? 'replace' : (form.draft.hasApiKey ? 'preserve' : 'clear');
    }
    else if (el.matches('.sma-pi-baseurl')) form.draft.baseUrl = el.value;
    else if (el.matches('.sma-pi-count')) form.draft.imageDefaults.count = Number(el.value);
    else if (el.matches('.sma-pi-folder')) form.draft.imageDefaults.outputFolder = el.value;
    else return;
    if (form.issue) setFormIssue('');
  });

  // Enter commits the form. Escape is deliberately NOT bound here: every host modal owns a
  // document-level Escape that closes the whole modal, so Cancel is the button.
  gridEl.addEventListener('keydown', (e) => {
    if (e.target.matches('.sma-pi-model') && suggestKeydown(e)) return;
    if (e.key === 'Enter' && e.target.matches('.sma-pi-model, .sma-pi-key, .sma-pi-baseurl, .sma-pi-tools')) {
      e.preventDefault();
      submitForm();
    }
  });

  gridEl.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button');
    if (!btn || btn.disabled) return;
    if (btn.classList.contains('sma-pi-add')) {
      if (piModels.length < PI_MAX_MODELS) openForm('add', -1);
    } else if (btn.classList.contains('sma-pi-edit')) {
      openForm('edit', Number(btn.dataset.piIdx));
    } else if (btn.classList.contains('sma-pi-remove')) {
      removeRow(Number(btn.dataset.piIdx));
    } else if (btn.classList.contains('sma-pi-form-cancel')) {
      const editIdx = form?.mode === 'edit' ? form.idx : -1;
      form = null;
      closeSuggest();
      renderGrid();
      focusPiControl('sma-pi-edit', editIdx);
    } else if (btn.classList.contains('sma-pi-form-save')) {
      submitForm();
    } else if (btn.classList.contains('sma-model-edit')) {
      openModelForm(btn.dataset.id);
    } else if (btn.classList.contains('sma-model-form-save')) {
      closeModelForm(false);
    } else if (btn.classList.contains('sma-model-form-cancel')) {
      closeModelForm(true);
    } else if (btn.classList.contains('sma-pi-key-clear') && form) {
      form.draft.apiKey = '';
      form.draft.apiKeyAction = 'clear';
      form.draft.hasApiKey = false;
      const input = gridEl.querySelector('.sma-pi-key');
      if (input) { input.value = ''; input.placeholder = piProviderMeta(form.draft.provider).keyPlaceholder; }
      btn.hidden = true;
      setFormIssue('');
    }
  });

  renderGrid();

  // (TPT191) The provider registry arrives asynchronously. When it lands: repaint the cards
  // (labels) — or, with a form open, just its Provider <select>, so typed text and the caret
  // survive — and re-emit so the caller's piCredentialsMissing() gate re-judges keyless rows.
  if (!piProvidersLoaded()) {
    ensurePiProviders().then(() => {
      if (!piProvidersLoaded() || !gridEl.isConnected) return;
      const sel = form && gridEl.querySelector('.sma-pi-provider');
      if (sel) {
        sel.innerHTML = _providerOptionsHtml(normalizePiProvider(form.draft.provider));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        renderGrid();
      }
      emit();
    });
  }

  // Selection changed underneath the caller (stale agent pruned, or Pi enabled with no
  // models) — sync state before any user interaction so Confirm never writes a
  // since-unavailable agent.
  if (pruned) emit();
}

// Render the all-unavailable empty state: install commands per agent + Re-Check button.
// (TPT9387) Same header row as the populated grid (hint | Re-Check), so Re-Check stays put when
// the grid replaces this list; each agent is a row reading `<name> · <status>` like a card.
function _renderEmpty(container, agents, onReCheck) {
  const items = agents.map(({ id, label, reason, detail }) => {
    const color = AGENT_COLORS[id] || '#888';
    const cmd   = AGENT_INSTALL[id] || '';
    // Non-"not found" reason (e.g. "not logged in") — installed but broken:
    // show the real reason instead of a misleading install command.
    const installed = reason && !/not found/i.test(reason);
    const statusHtml = installed
      ? `<span class="setup-modal-agent-unavailable" title="${_esc(_unavailHint(reason))}">${_esc(_unavailText(reason))}</span>`
      : `<span class="setup-modal-agent-unavailable">${_esc(t('agentSelect.notInstalled'))}</span>`;
    const cmdHtml = installed ? '' : `<code class="setup-modal-agent-install">${_esc(cmd)}</code>`;
    // (TPT567) Same launcher/probe diagnostics as the card grid — this all-unavailable list is
    // what a Windows user whose CLIs both fail detection actually sees.
    const diagHtml = _detailHtml(detail);
    return `
      <li class="setup-modal-agent-empty-item">
        <span class="setup-modal-agent-ident">
          <span class="setup-modal-agent-dot" style="background:${color}"></span>
          <span class="setup-modal-agent-name">${_esc(_displayName(id, label))}</span>
          <span class="setup-modal-agent-sep" aria-hidden="true">·</span>${statusHtml}
        </span>
        ${cmdHtml}
        ${diagHtml}
      </li>`;
  }).join('');

  container.innerHTML = `
    <div class="setup-modal-agent-empty">
      <div class="setup-modal-agent-header">
        <p class="setup-modal-hint">${_esc(t('agentSelect.noAgentsDetected'))}</p>
        ${_recheckBtnHtml()}
      </div>
      <ul class="setup-modal-agent-empty-list">${items}</ul>
    </div>`;

  _wireRecheck(container, onReCheck);
}

// Circular-arrow glyph for Re-Check; stroked in currentColor, so the loading state's transparent
// text hides it with the label.
const RECHECK_ICON = '<svg class="setup-modal-agent-recheck-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">'
  + '<path d="M20 12a8 8 0 1 1-2.34-5.66L20 8"/><path d="M20 3v5h-5"/></svg>';

// Re-Check button markup, shared by the empty state and the populated grid header.
// No id — both render paths can be on screen across re-renders and must not collide.
function _recheckBtnHtml() {
  return `<button type="button" class="setup-modal-btn setup-modal-btn--secondary setup-modal-agent-recheck">${RECHECK_ICON}<span>${_esc(t('agentSelect.recheck'))}</span></button>`;
}

// Wire the click handler for a Re-Check button rendered into container by either
// _renderEmpty() or the populated-grid header. async; the button shows a spinner
// while pending and restores itself if onReCheck() throws.
function _wireRecheck(container, onReCheck) {
  const btn = container.querySelector('.setup-modal-agent-recheck');
  if (!btn || typeof onReCheck !== 'function') return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.classList.add('is-loading');
    try {
      await onReCheck();
      // Success: onReCheck() replaces container.innerHTML, so this node is discarded.
    } catch {
      // Failure: restore the button so the user can retry.
      btn.disabled = false;
      btn.classList.remove('is-loading');
    }
  });
}

// One card from a buildAgentCardRows() descriptor (TPT9387), its cells on the grid's five shared
// columns:
//   enable switch | dot · name · status or model | badge | ✎ × | Default pill
// The Pi model rows carry data-pi-idx (the display index) next to data-id="pi"; every Pi radio
// shares the single `sma-default` group with value="pi", so the emitted taskAgent is always the
// literal 'pi'. `model` ({value, label, editable}, TPT637) is set only for a Claude/Codex card the
// caller gave a modelSelects entry — without it the name cell holds the plain name. `uid` prefixes
// the Default radio's id: the name cell is a second <label> for that radio, so a click on the
// name picks the Default and the radio is announced with its agent ("Claude Code Default"), not as
// a bare "Default". `editing` marks the card whose inline form is open right under it.
function _cardHtml(d, model = null, { uid = '', editing = false } = {}) {
  const piAttr = d.kind === 'pi-model' ? ` data-pi-idx="${d.piIdx}"` : '';
  const radioId = d.hasRadio && uid ? `sma-default-${uid}-${d.id}${d.kind === 'pi-model' ? `-${d.piIdx}` : ''}` : '';
  // The enable control: a native checkbox drawn as a switch (role="switch" is announced on/off),
  // named after the agent or model it turns on.
  const checkHtml = d.hasCheckbox
    ? `<input type="checkbox" role="switch" class="sma-cb" data-id="${_esc(d.id)}"${piAttr} aria-label="${_esc(d.name)}"${d.enabled ? ' checked' : ''}${!d.available ? ' disabled' : ''} />`
    : '';
  // The Default pill. The native radio lies transparently over it, so it stays focusable and the
  // group keeps its arrow keys; the mark is a ring that becomes a tick when the radio is checked.
  const radioHtml = d.hasRadio
    ? `<label class="setup-modal-agent-default-wrap">
          <input type="radio" name="sma-default" class="sma-radio"${radioId ? ` id="${radioId}"` : ''} data-id="${_esc(d.id)}"${piAttr} value="${_esc(d.id)}"${d.isDefault ? ' checked' : ''}${!d.available || !d.enabled ? ' disabled' : ''} />
          <span class="setup-modal-agent-default-mark" aria-hidden="true"></span>
          <span class="setup-modal-agent-default-label">${_esc(t('agentSelect.default'))}</span>
        </label>`
    : '';
  // Status on the name's own line: why an agent is unavailable (the tooltip says how to fix it),
  // or the placeholder Pi card's "No model added yet".
  const statusHtml = !d.available
    ? `<span class="setup-modal-agent-sep" aria-hidden="true">·</span><span class="setup-modal-agent-unavailable" title="${_esc(_unavailHint(d.reason))}">${_esc(_unavailText(d.reason))}</span>`
    : d.kind === 'pi-empty'
      ? `<span class="setup-modal-agent-sep" aria-hidden="true">·</span><span class="setup-modal-agent-sub">${_esc(t('agentSelect.noModelsYet'))}</span>`
      : '';
  // (TPT567) Launcher path + probe exit/output behind the negative — the only place a packaged
  // app ever shows them. Second row of the card, under the name/status line.
  const detailHtml = !d.available ? _detailHtml(d.detail) : '';
  // An image-model row says so. The warning badges: a custom row declared `tools: false`, and a row
  // without the API key it needs; their tooltips say what that means and what to do.
  const badges = [
    d.imagePurpose && `<span class="setup-modal-agent-badge setup-modal-agent-badge--purpose">${_esc(t('agentSelect.purposeImage'))}</span>`,
    d.noTools && `<span class="setup-modal-agent-badge" title="${_esc(t('agentSelect.noToolsHint'))}">${_esc(t('agentSelect.noTools'))}</span>`,
    d.keyMissing && `<span class="setup-modal-agent-badge" title="${_esc(t('agentSelect.keyMissingHint'))}">${_esc(t('agentSelect.keyMissing'))}</span>`,
  ].filter(Boolean).join('');
  const badgeHtml = badges && `<span class="setup-modal-agent-badges">${badges}</span>`;
  const isPi = d.kind === 'pi-model' || d.kind === 'pi-empty';
  // Off: installed but switched off — still re-checkable until the host saves, just quieter.
  const off = d.available && !d.enabled && d.kind !== 'pi-empty';
  const cls = `setup-modal-agent-card${isPi ? ' setup-modal-agent-card--pi' : ''}${model ? ' setup-modal-agent-card--model' : ''}${d.isDefault ? ' is-selected' : ''}${!d.available ? ' is-unavailable' : ''}${off ? ' is-off' : ''}${editing ? ' is-editing' : ''}`;

  let nameHtml;
  let actionsHtml = '';
  if (d.kind === 'pi-model') {
    nameHtml = `<span class="setup-modal-agent-name">
          <span class="setup-modal-agent-provider">${_esc(d.providerLabel)}</span>
          <span class="setup-modal-agent-sep">·</span>
          <span class="setup-modal-agent-model" title="${_esc(d.storedModel)}">${_esc(d.modelText)}</span>
        </span>`;
    actionsHtml = `
        <span class="setup-modal-agent-actions">
          <button type="button" class="sma-pi-edit" data-pi-idx="${d.piIdx}" aria-expanded="${editing}" title="${_esc(t('agentSelect.editModelName', { name: d.name }))}" aria-label="${_esc(t('agentSelect.editModelName', { name: d.name }))}">✎</button>
          <button type="button" class="sma-pi-remove" data-pi-idx="${d.piIdx}" title="${_esc(t('agentSelect.removeModelName', { name: d.name }))}" aria-label="${_esc(t('agentSelect.removeModelName', { name: d.name }))}">×</button>
        </span>`;
  } else if (model) {
    // (TPT637) The Pi card's `<name> · <model>` row; the ✎ opens _modelFormHtml() under the card.
    nameHtml = model.label
      ? `<span class="setup-modal-agent-name">
          <span class="setup-modal-agent-provider">${_esc(d.name)}</span>
          <span class="setup-modal-agent-sep">·</span>
          <span class="setup-modal-agent-model" title="${_esc(model.value || model.label)}">${_esc(model.label)}</span>
        </span>`
      : `<span class="setup-modal-agent-name">${_esc(d.name)}</span>`;
    if (model.editable) {
      const editLabel = _esc(t('agentSelect.editModel', { name: d.name }));
      actionsHtml = `
        <span class="setup-modal-agent-actions">
          <button type="button" class="sma-model-edit" data-id="${_esc(d.id)}" aria-expanded="${editing}" title="${editLabel}" aria-label="${editLabel}">✎</button>
        </span>`;
    }
  } else {
    nameHtml = `<span class="setup-modal-agent-name">${_esc(d.name)}</span>`;
  }
  const identTag = radioId ? 'label' : 'span';
  const identHtml = `<${identTag} class="setup-modal-agent-ident"${radioId ? ` for="${radioId}"` : ''}>
          <span class="setup-modal-agent-dot" style="background:${d.color}"></span>
          ${nameHtml}${statusHtml}
        </${identTag}>`;

  return `
      <div class="${cls}" data-id="${_esc(d.id)}"${piAttr}>
        ${checkHtml}
        ${identHtml}
        ${badgeHtml}${actionsHtml}
        ${radioHtml}
        ${detailHtml}
      </div>`;
}

// (TPT567) `detail` on an unavailable agent status — `{ bin, exit, output }` from
// BaseTaskAgent.buildDetectDetail(): the resolved launcher (null = not found), the auth/login
// probe's exit status and the first 200 chars of its output. Renders only the parts present;
// an absent/empty detail renders nothing, so pre-TPT567 servers and the IPC fallback rows are
// unaffected. Shared by the card grid (_cardHtml) and the all-unavailable list (_renderEmpty).
export function buildDetailLines(detail) {
  if (!detail || typeof detail !== 'object') return { bin: '', output: '' };
  const bin = detail.bin ? String(detail.bin) : '';
  const out = detail.output ? String(detail.output).trim() : '';
  const exit = Number.isInteger(detail.exit) ? `exit=${detail.exit}` : '';
  const output = [exit, out].filter(Boolean).join(' · ');
  return { bin, output };
}

function _detailHtml(detail) {
  const { bin, output } = buildDetailLines(detail);
  if (!bin && !output) return '';
  const binHtml = bin
    ? `<code class="setup-modal-agent-detail-bin" title="${_esc(t('agentSelect.detailLauncher'))}">${_esc(bin)}</code>`
    : '';
  const outHtml = output
    ? `<pre class="setup-modal-agent-detail-output" title="${_esc(t('agentSelect.detailProbe'))}">${_esc(output)}</pre>`
    : '';
  return `<div class="setup-modal-agent-detail">${binHtml}${outHtml}</div>`;
}

// The quiet "+ Add model" row shown while no form is open, with the N/8 count. (TPT9387) Drawn as
// an empty card slot: the + sits in the switch column and the label lines up with the names.
function _piAddRowHtml(count) {
  const atMax = count >= PI_MAX_MODELS;
  return `
      <div class="setup-modal-agent-add-row">
        <button type="button" class="setup-modal-btn setup-modal-btn--secondary sma-pi-add"${atMax ? ' disabled' : ''}
          title="${_esc(atMax ? t('agentSelect.maxModels', { n: PI_MAX_MODELS }) : t('agentSelect.addAnotherModel'))}"><span class="sma-pi-add-icon" aria-hidden="true">+</span><span>${_esc(t('agentSelect.addModel'))}</span></button>
        <span class="setup-modal-agent-add-count">${count}/${PI_MAX_MODELS}</span>
      </div>`;
}

// The single inline Add/Edit form (Provider · Model · API key; Base URL and "Model supports tool
// calls" on a custom endpoint). Rendered at the bottom of the Pi group for Add, or directly under
// the card being edited for Edit — never both at once. The inputs carry no data-idx: there is only
// ever one form, and typing mutates form.draft in place.
function _piFormHtml(form, count) {
  const meta = piProviderMeta(form.draft.provider);
  const isEdit = form.mode === 'edit';
  const image = isImageModel(form.draft);
  const imageDefaults = { ...IMAGE_DEFAULTS, ...form.draft.imageDefaults };
  return `
      <div class="setup-modal-agent-form" data-mode="${isEdit ? 'edit' : 'add'}">
        <div class="setup-modal-agent-form-fields">
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--purpose">
            <span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.purpose'))}</span>
            <select class="setup-modal-input sma-pi-purpose"><option value="text"${image ? '' : ' selected'}>${_esc(t('agentSelect.purposeText'))}</option><option value="image"${image ? ' selected' : ''}>${_esc(t('agentSelect.purposeImage'))}</option></select>
          </label>
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--provider">
            <span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.provider'))}</span>
            <select class="setup-modal-input sma-pi-provider"${image ? ' disabled' : ''} aria-label="${_esc(t('agentSelect.provider'))}">${_providerOptionsHtml(meta.id)}</select>
          </label>
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--model">
            <span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.model'))}</span>
            <input type="text" class="setup-modal-input sma-pi-model" value="${_esc(form.draft.model)}"
              placeholder="${_esc(image ? 'recraft/recraft-v3' : meta.modelPlaceholder)}" autocomplete="off" spellcheck="false" aria-label="${_esc(t('agentSelect.model'))}"
              role="combobox" aria-autocomplete="list" aria-expanded="false" />
          </label>
          <div class="setup-modal-agent-extra-field setup-modal-agent-extra-field--key">
            <span class="setup-modal-agent-extra-label sma-pi-key-label">${_esc(_keyLabel(meta))}</span>
            <input type="password" class="setup-modal-input sma-pi-key" value="${_esc(form.draft.apiKey)}"
              placeholder="${_esc(form.draft.apiKeyAction === 'preserve' ? t('agentSelect.savedKeyKept') : meta.keyPlaceholder)}" autocomplete="off" spellcheck="false" aria-label="${_esc(_keyLabel(meta))}" />
            ${isEdit && form.draft.hasApiKey ? `<button type="button" class="sma-pi-key-clear">${_esc(t('agentSelect.clearSavedKey'))}</button>` : ''}
          </div>
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--baseurl"${meta.supportsBaseUrl ? '' : ' hidden'}>
            <span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.baseUrl'))}</span>
            <input type="url" class="setup-modal-input sma-pi-baseurl" value="${_esc(form.draft.baseUrl)}"
              placeholder="${_esc(PI_BASE_URL_PLACEHOLDER)}" autocomplete="off" spellcheck="false" aria-label="${_esc(t('agentSelect.baseUrl'))}" />
          </label>
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--tools" title="${_esc(t('agentSelect.noToolsHint'))}"${!image && meta.id === PI_CUSTOM_PROVIDER ? '' : ' hidden'}>
            <input type="checkbox" class="sma-pi-tools"${form.draft.tools === false ? '' : ' checked'} />
            <span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.supportsTools'))}</span>
          </label>
          ${image ? `<label class="setup-modal-agent-extra-field"><span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.aspectRatio'))}</span><select class="setup-modal-input sma-pi-aspect">${IMAGE_ASPECT_RATIOS.map(r => `<option${r === imageDefaults.aspectRatio ? ' selected' : ''}>${r}</option>`).join('')}</select></label>
          <label class="setup-modal-agent-extra-field"><span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.imageCount'))}</span><input type="number" min="1" max="10" class="setup-modal-input sma-pi-count" value="${_esc(imageDefaults.count)}" /></label>
          <label class="setup-modal-agent-extra-field setup-modal-agent-extra-field--folder"><span class="setup-modal-agent-extra-label">${_esc(t('agentSelect.outputFolder'))}</span><input class="setup-modal-input sma-pi-folder" value="${_esc(imageDefaults.outputFolder)}" /></label>` : ''}
        </div>
        <p class="setup-modal-agent-extra-note">${_esc(t(image ? 'agentSelect.imageHint' : 'agentSelect.providerHint'))}</p>
        <p class="setup-modal-agent-extra-hint"${form.issue ? '' : ' hidden'}>${_esc(form.issue)}</p>
        <div class="setup-modal-agent-form-actions">
          <span class="setup-modal-agent-add-count">${count}/${PI_MAX_MODELS}</span>
          <button type="button" class="setup-modal-btn setup-modal-btn--secondary sma-pi-form-cancel">${_esc(t('common.cancel'))}</button>
          <button type="button" class="setup-modal-btn setup-modal-btn--primary sma-pi-form-save">${_esc(isEdit ? t('agentSelect.saveModel') : t('agentSelect.addModel'))}</button>
        </div>
      </div>`;
}

// "API key", or "API key (optional)" for a provider whose `keyRequired` is false.
const _keyLabel = (meta) => t(meta.keyRequired ? 'agentSelect.apiKey' : 'agentSelect.apiKeyOptional');

// Provider <option>s in registry order. A selected id the registry doesn't list (a stored row
// seen before the registry loaded) still gets its own option, so it is never silently swapped.
function _providerOptionsHtml(selected) {
  const list = getPiProviders();
  const all = list.some((p) => p.id === selected) ? list : [...list, { id: selected, label: selected }];
  return all.map((p) => `<option value="${_esc(p.id)}"${p.id === selected ? ' selected' : ''}>${_esc(p.label)}</option>`).join('');
}

/**
 * (TPT637) What a modelSelects entry shows for a working value — the card's model label and the
 * form's selected option. `value` is the working value, else the entry's own default
 * (`defaultValue`, e.g. claude's 'opusplan') or `placeholder.value` (codex's '' — "codex default");
 * `label` is the placeholder's or the matching option's label, or the raw id for a stored model the
 * option list doesn't carry (e.g. one the live registry dropped) — never another option's label.
 */
export function agentModelPick(entry, current) {
  const value = current || entry?.defaultValue || entry?.placeholder?.value || '';
  if (entry?.placeholder && value === entry.placeholder.value) return { value, label: entry.placeholder.label };
  const option = (entry?.options || []).find((o) => o.value === value);
  return { value, label: option ? option.label : value };
}

// (TPT637) The inline model form under a Claude/Codex card: the Pi Add/Edit form's shell holding
// one Model <select> (options/placeholder from the modelSelects entry) and Cancel / Save. Like the
// Pi form there is only ever one open, so its controls carry no index; the select's data-id is
// what the grid's change listener applies a pick to.
function _modelFormHtml(id, name, entry, current) {
  return `
      <div class="setup-modal-agent-form setup-modal-agent-form--model" data-for="${_esc(id)}" role="group" aria-label="${_esc(t('agentSelect.changeModel', { name }))}">
        <div class="setup-modal-agent-form-fields">
          <label class="setup-modal-agent-extra-field">
            <span class="setup-modal-agent-extra-label">${_esc(entry.label)}</span>
            <select class="setup-modal-input sma-model-select" data-id="${_esc(id)}" aria-label="${_esc(entry.label)}">${_modelOptionsHtml(entry, current)}</select>
          </label>
        </div>
        <div class="setup-modal-agent-form-actions">
          <button type="button" class="setup-modal-btn setup-modal-btn--secondary sma-model-form-cancel">${_esc(t('common.cancel'))}</button>
          <button type="button" class="setup-modal-btn setup-modal-btn--primary sma-model-form-save">${_esc(t('agentSelect.saveModel'))}</button>
        </div>
      </div>`;
}

function _modelOptionsHtml(entry, current) {
  // A blank/unset working value ('' — no explicit project override) visually selects the
  // entry's own default (e.g. claude's 'opusplan') rather than leaving the browser to fall
  // back to whatever option happens to render first. An entry with a `placeholder` instead
  // of a `defaultValue` (codex) already treats '' as its own real, selectable option, so this
  // is a no-op there. A stored id the list doesn't carry keeps an option of its own, so the
  // select shows the real pick rather than the first option.
  const { value: selected } = agentModelPick(entry, current);
  const options = entry.options || [];
  const known = options.some((o) => o.value === selected) || entry.placeholder?.value === selected;
  const all = selected && !known ? [...options, { value: selected, label: selected }] : options;
  const placeholderHtml = entry.placeholder
    ? `<option value="${_esc(entry.placeholder.value)}"${selected === entry.placeholder.value ? ' selected' : ''}>${_esc(entry.placeholder.label)}</option>`
    : '';
  const optionsHtml = all.map((o) => `<option value="${_esc(o.value)}"${o.value === selected ? ' selected' : ''}${o.description ? ` title="${_esc(o.description)}"` : ''}>${_esc(o.label)}</option>`).join('');
  return placeholderHtml + optionsHtml;
}

// Shared gate: true when Pi ("Other Model") is enabled and its rows aren't usable — any
// row missing a model name or API key, or two rows naming the same model. Accepts BOTH
// shapes: the C1121 `piModels` array and the legacy scalar `piModel`/`piApiKey` pair
// setup-modal.js still passes (C1122 upgrades it). agents-modal.js disables Save with it; the
// create wizard and setup-modal.js show piRowsIssue()'s message on a blocked Next. Duplicates are
// judged on the SAVED id (`openrouter/` prefix included), matching sanitizePiModels().
export function piCredentialsMissing(value) {
  return piRowsIssue(value) !== null;
}

// Short row label for an unavailable agent. Uses the server detect() reason when
// present — "not logged in" is NOT "not installed" and the fix differs.
function _unavailText(reason) {
  if (!reason) return t('agentSelect.notInstalled');
  if (/not logged in/i.test(reason)) return t('agentSelect.notLoggedIn');
  if (/not found/i.test(reason)) return t('agentSelect.notInstalled');
  return reason;
}

// Tooltip with the full reason + actionable fix hint.
function _unavailHint(reason) {
  if (!reason) return t('agentSelect.cliNotDetected');
  if (/not logged in/i.test(reason)) return t('agentSelect.notLoggedInHint', { reason });
  return reason;
}

function _esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
