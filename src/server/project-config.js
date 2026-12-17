'use strict';

const { isImageModel, normalizeImageDefaults } = require('../pi-image-settings');
const keyStore = require('./project-key-store');

const path = require('node:path');
const fs = require('node:fs');

// Only the Electron main process needs the app handle. In plain Node, loading
// the npm electron package may try to download its binary when CI omitted it.
let _electronApp = null;
if (process.versions.electron) {
  try { _electronApp = require('electron').app || null; } catch { /* unavailable Electron app */ }
}

// OPENROUTER_API_KEY/PI_MODEL stay here for legacy read-compat only — a project written
// by a pre-C1121 wizard/re-auth pass still has these flat fields and must keep spawning Pi
// via projectEnvExtras() below. C1121-forward writers (project-creation-wizard
// wizard-complete → main.js) write PI_MODELS instead (see sanitizePiModels/piDefaultEntry)
// and no longer write these two flat keys at all. (TPT9585) The key itself never stays in
// config.json: writeProjectConfig() moves it into the project key store (readLegacyPiKey()).
// (TPT9316) KB_MODE is the project's knowledge-base mode, written once by the creation wizard:
// KB_MODE_COMPOSE ('compose') for "compose the knowledge base as you go" (wizard preset A —
// no discovery starter tasks; each coding task documents what it touches). Absent = the
// default preset-driven KB. Per project: config.js never seeds it into process.env.
const KB_MODE_COMPOSE = 'compose';
// (TPT9585) No API key is a config field: the legacy OPENROUTER_API_KEY reaches a spawn through
// readLegacyPiKey() (projectEnvExtras()), from the project key store.
const CONFIG_FIELDS = ['TASK_BACKEND', 'API_BASE_URL', 'API_TOKEN', 'API_PROJECT_ID', 'PI_MODEL', 'projectName', 'CLAUDE_MODEL', 'CODEX_MODEL', 'language', 'KB_MODE'];
const API_CREDENTIAL_FIELDS = ['API_BASE_URL', 'API_TOKEN', 'API_PROJECT_ID'];
const CONFIG_REL = path.join('.tipatask', 'config.json');
const PROJECT_JSON_REL = path.join('.tipatask', 'project.json');
// Migration SOURCE only: before the Task App became a standalone repo it was vendored into
// projects at ai/todo/server and kept API credentials in its own .env. migrateFromLegacy()
// still reads that file when present so an old install upgrades cleanly; nothing else in
// the app expects that layout.
const LEGACY_ENV_REL = path.join('ai', 'todo', 'server', '.env');

// C1121 — max "Other Model" (pi) rows the wizard collects / config.json stores.
// Mirror of PI_MAX_MODELS in src/client/agent-select.js (ESM/CJS boundary — no shared
// import between the client bundle and this server module).
const PI_MAX_MODELS = 8;

// Supported Pi provider ids and key env vars mirror pi-ai's catalog, except
// OAuth-only openai-codex, classifier-only typesafe and extension-only llama.cpp.
// The client reads this ordered table from GET /api/pi/providers; no client copy exists.
const PI_PROVIDERS = {
  openrouter: { label: 'OpenRouter', envKey: 'OPENROUTER_API_KEY', keyRequired: true },
  deepseek: { label: 'DeepSeek', envKey: 'DEEPSEEK_API_KEY', keyRequired: true },
  anthropic: { label: 'Anthropic', envKey: 'ANTHROPIC_API_KEY', keyRequired: true },
  openai: { label: 'OpenAI', envKey: 'OPENAI_API_KEY', keyRequired: true },
  google: { label: 'Google Gemini', envKey: 'GEMINI_API_KEY', keyRequired: true },
  groq: { label: 'Groq', envKey: 'GROQ_API_KEY', keyRequired: true },
  xai: { label: 'xAI', envKey: 'XAI_API_KEY', keyRequired: true },
  mistral: { label: 'Mistral', envKey: 'MISTRAL_API_KEY', keyRequired: true },
  meta: { label: 'Meta', envKey: 'META_API_KEY', keyRequired: true },
  cerebras: { label: 'Cerebras', envKey: 'CEREBRAS_API_KEY', keyRequired: true },
  'github-copilot': { label: 'GitHub Copilot', envKey: 'COPILOT_GITHUB_TOKEN', keyRequired: true },
  azure: { label: 'Azure OpenAI', envKey: 'AZURE_OPENAI_API_KEY', keyRequired: true },
  'google-vertex': { label: 'Google Vertex AI', envKey: 'GOOGLE_CLOUD_API_KEY', keyRequired: false },
  'amazon-bedrock': { label: 'Amazon Bedrock', envKey: 'AWS_BEARER_TOKEN_BEDROCK', keyRequired: false },
  'vercel-ai-gateway': { label: 'Vercel AI Gateway', envKey: 'AI_GATEWAY_API_KEY', keyRequired: true },
  'cloudflare-workers-ai': { label: 'Cloudflare Workers AI', envKey: 'CLOUDFLARE_API_KEY', keyRequired: true },
  'cloudflare-ai-gateway': { label: 'Cloudflare AI Gateway', envKey: 'CLOUDFLARE_API_KEY', keyRequired: true },
  huggingface: { label: 'Hugging Face', envKey: 'HF_TOKEN', keyRequired: true },
  fireworks: { label: 'Fireworks AI', envKey: 'FIREWORKS_API_KEY', keyRequired: true },
  together: { label: 'Together AI', envKey: 'TOGETHER_API_KEY', keyRequired: true },
  baseten: { label: 'Baseten', envKey: 'BASETEN_API_KEY', keyRequired: true },
  nvidia: { label: 'NVIDIA', envKey: 'NVIDIA_API_KEY', keyRequired: true },
  opencode: { label: 'OpenCode Zen', envKey: 'OPENCODE_API_KEY', keyRequired: true },
  'opencode-go': { label: 'OpenCode Go', envKey: 'OPENCODE_API_KEY', keyRequired: true },
  zai: { label: 'Z.AI', envKey: 'ZAI_API_KEY', keyRequired: true },
  'zai-coding-cn': { label: 'Z.AI Coding (CN)', envKey: 'ZAI_CODING_CN_API_KEY', keyRequired: true },
  minimax: { label: 'MiniMax', envKey: 'MINIMAX_API_KEY', keyRequired: true },
  'minimax-cn': { label: 'MiniMax (CN)', envKey: 'MINIMAX_CN_API_KEY', keyRequired: true },
  moonshotai: { label: 'Moonshot AI', envKey: 'MOONSHOT_API_KEY', keyRequired: true },
  'moonshotai-cn': { label: 'Moonshot AI (CN)', envKey: 'MOONSHOT_API_KEY', keyRequired: true },
  'kimi-coding': { label: 'Kimi Coding', envKey: 'KIMI_API_KEY', keyRequired: true },
  xiaomi: { label: 'Xiaomi MiMo', envKey: 'XIAOMI_API_KEY', keyRequired: true },
  'xiaomi-token-plan-cn': { label: 'Xiaomi Token Plan (CN)', envKey: 'XIAOMI_TOKEN_PLAN_CN_API_KEY', keyRequired: true },
  'xiaomi-token-plan-ams': { label: 'Xiaomi Token Plan (AMS)', envKey: 'XIAOMI_TOKEN_PLAN_AMS_API_KEY', keyRequired: true },
  'xiaomi-token-plan-sgp': { label: 'Xiaomi Token Plan (SGP)', envKey: 'XIAOMI_TOKEN_PLAN_SGP_API_KEY', keyRequired: true },
  'qwen-token-plan': { label: 'Qwen Token Plan', envKey: 'QWEN_TOKEN_PLAN_API_KEY', keyRequired: true },
  'qwen-token-plan-individual': { label: 'Qwen Token Plan (Individual)', envKey: 'QWEN_TOKEN_PLAN_API_KEY', keyRequired: true },
  'qwen-token-plan-cn': { label: 'Qwen Token Plan (CN)', envKey: 'QWEN_TOKEN_PLAN_CN_API_KEY', keyRequired: true },
  'qwen-token-plan-individual-cn': { label: 'Qwen Token Plan (Individual, CN)', envKey: 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', keyRequired: true },
  'ant-ling': { label: 'Ant Ling', envKey: 'ANT_LING_API_KEY', keyRequired: true },
  radius: { label: 'Radius', envKey: 'RADIUS_API_KEY', keyRequired: true },
  // (TPT189) Not a Pi built-in: an arbitrary OpenAI-compatible endpoint (local Ollama / LM Studio /
  // vLLM, a gateway). The row carries `baseUrl` (+ optional `api`) and the key is optional — a local
  // server usually has none. `envKey` is a Tipatask-owned name, not one Pi reads on its own: the
  // generated models.json (pi-custom-endpoint.js) references it as `$TIPATASK_PI_CUSTOM_API_KEY`.
  custom: { label: 'Custom endpoint', envKey: 'TIPATASK_PI_CUSTOM_API_KEY', keyRequired: false, supportsBaseUrl: true },
};
for (const provider of Object.values(PI_PROVIDERS)) {
  if (provider.supportsBaseUrl === undefined) provider.supportsBaseUrl = false;
}
const PI_DEFAULT_PROVIDER = 'openrouter';
const PI_CUSTOM_PROVIDER = 'custom';
// (TPT9574) Ids Pi has renamed: a row saved under the old id keeps its provider (and its key's
// env var) and is written back under the new id. Pi 1.0.3 renamed azure-openai-responses.
const PI_PROVIDER_ALIASES = new Map([['azure-openai-responses', 'azure']]);

// (TPT189) `api` values Pi documents for a models.json custom provider (docs/models.md "Supported
// APIs"). Pi itself accepts any registered api id there; this is the set a row may name.
const PI_CUSTOM_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const PI_CUSTOM_DEFAULT_API = 'openai-completions';

// (TPT189) A custom row's endpoint: trimmed, kept verbatim, http(s) with a hostname and NO userinfo
// (`http://user:pw@host` would put a secret into the generated models.json). '' = unusable.
function normalizePiBaseUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (!url.hostname || url.username || url.password) return '';
  return raw;
}

// Unknown/blank → the default, mirroring normalizePiProvider()'s "never reach Pi with an id we don't know".
function normalizePiApi(value) {
  const id = String(value ?? '').trim().toLowerCase();
  return PI_CUSTOM_APIS.includes(id) ? id : PI_CUSTOM_DEFAULT_API;
}

// A readPiEntries() row that runs on a custom endpoint.
function isPiCustomEntry(entry) {
  return !!entry && normalizePiProvider(entry.provider) === PI_CUSTOM_PROVIDER;
}

// Blank/unknown → the default, so a hand-edited or future-version row never reaches Pi's
// --provider flag with an id this app has no key env mapping for.
function normalizePiProvider(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  const id = PI_PROVIDER_ALIASES.get(raw) || raw;
  return Object.prototype.hasOwnProperty.call(PI_PROVIDERS, id) ? id : PI_DEFAULT_PROVIDER;
}

// {provider, envKey, keyRequired} for a readPiEntries() row (or null/undefined → the default
// provider).
function piProviderEnv(entry) {
  const provider = normalizePiProvider(entry && entry.provider);
  const { envKey, keyRequired } = PI_PROVIDERS[provider];
  return { provider, envKey, keyRequired };
}

// (TPT188) The spawn-env fragment carrying a row's API key: {[providerEnvVar]: key}, or {} when
// there is nothing to export — a null entry, a keyless row (a key-optional provider left blank),
// or a provider with no key env var. An empty key must never be written: it would shadow a
// real ambient value of that variable with nothing. Every Pi spawn path merges this instead of
// assigning env[envKey] itself, so the guard lives once.
function piKeyEnvVars(entry) {
  if (!entry || !entry.apiKey) return {};
  const { envKey } = piProviderEnv(entry);
  return envKey ? { [envKey]: entry.apiKey } : {};
}

// ── Project API keys (TPT9585) ──
// .tipatask/config.json is committed with the project, so it never keeps a key: every Pi row's
// `apiKey`, the legacy flat OPENROUTER_API_KEY and ASSEMBLYAI_API_KEY live in the local project
// key store (project-key-store.js) under USER_DATA_ROOT. writeProjectConfig() moves the keys a
// config carries into the store and writes the rest; readProjectConfig() does the same for a
// config.json that still holds keys. The readers below (readPiEntries(), piRowApiKey(),
// readLegacyPiKey(), readAssemblyaiKey(), and readVoiceSettings() further down) take a key from
// the store — or from the config object itself when it still carries one inline (an in-memory
// config, or a config.json the store could not take yet), which wins.
// A configured project's keys are found by its API target (API_BASE_URL + API_PROJECT_ID, read off
// the config object); a project without one by its root, known for objects readProjectConfig()
// and writeProjectConfig() returned (a spread copy of such an object loses it).
const KEY_FIELDS = ['OPENROUTER_API_KEY', 'ASSEMBLYAI_API_KEY'];
const _configRoots = new WeakMap(); // config object -> project root

const _keyText = (value) => String(value ?? '').trim();
const _isRowObject = (row) => !!row && typeof row === 'object' && !Array.isArray(row);

function _keyScope(cfg, projectRoot) {
  const root = projectRoot || (cfg && typeof cfg === 'object' ? _configRoots.get(cfg) : null);
  return keyStore.projectKeyScope({ apiBaseUrl: cfg?.API_BASE_URL, projectId: cfg?.API_PROJECT_ID, projectRoot: root });
}

// The store entry of a config's project, or null. Never throws: without a usable user-data root
// only inline keys are known.
function _storedKeys(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  try {
    return keyStore.readProjectKeys(_keyScope(cfg));
  } catch {
    return null;
  }
}

// A Pi row's slot in the store: its provider (normalized) and its model id, lower-cased like the
// de-dupe key of sanitizePiModels(). null for a row without a model.
function _piKeyRef(row) {
  const src = typeof row === 'string' ? { model: row } : row;
  const model = _keyText(src?.model).toLowerCase();
  return model ? { provider: normalizePiProvider(src?.provider), model } : null;
}

function _storedPiKey(stored, row) {
  const ref = _piKeyRef(row);
  const key = ref && stored?.pi?.[ref.provider]?.[ref.model];
  return typeof key === 'string' ? key : '';
}

// A raw PI_MODELS row's key: its inline `apiKey`, else the stored one. '' when it has none.
function piRowApiKey(cfg, row) {
  return (_isRowObject(row) && _keyText(row.apiKey)) || _storedPiKey(_storedKeys(cfg), row);
}

// The legacy flat OpenRouter key of a pre-C1121 project (PI_MODEL + OPENROUTER_API_KEY), or ''.
function readLegacyPiKey(cfg) {
  return _keyText(cfg?.OPENROUTER_API_KEY) || _storedKeys(cfg)?.openrouter || '';
}

// The project's AssemblyAI key (Settings > Voice), or ''.
function readAssemblyaiKey(cfg) {
  return _keyText(cfg?.ASSEMBLYAI_API_KEY) || _storedKeys(cfg)?.assemblyai || '';
}

function _hasInlineKeys(cfg) {
  if (!_isRowObject(cfg)) return false;
  return KEY_FIELDS.some((field) => Object.hasOwn(cfg, field))
    || (Array.isArray(cfg.PI_MODELS) && cfg.PI_MODELS.some((row) => _isRowObject(row) && Object.hasOwn(row, 'apiKey')));
}

// Lower-cased "provider\nmodel" of every row a config holds.
function _piRefKeys(cfg) {
  const keys = new Set();
  for (const row of (Array.isArray(cfg?.PI_MODELS) ? cfg.PI_MODELS : [])) {
    const ref = _piKeyRef(row);
    if (ref) keys.add(`${ref.provider}\n${ref.model}`);
  }
  return keys;
}

// Splits a config about to be written into what goes to disk (no key anywhere) and what the
// write says about each key. A row or field that carries the key property names its key — ''
// deletes the stored one; a row or config without it leaves the stored key as it is.
function _splitKeys(config) {
  const publicConfig = { ...config };
  const named = { pi: new Map(), openrouter: undefined, assemblyai: undefined };
  if (Array.isArray(config.PI_MODELS)) {
    publicConfig.PI_MODELS = config.PI_MODELS.map((row) => {
      if (!_isRowObject(row) || !Object.hasOwn(row, 'apiKey')) return row;
      const { apiKey, ...rest } = row;
      const ref = _piKeyRef(row);
      const slot = ref && `${ref.provider}\n${ref.model}`;
      // First row wins, like sanitizePiModels()'s de-dupe.
      if (slot && !named.pi.has(slot)) named.pi.set(slot, { ...ref, key: _keyText(apiKey) });
      return rest;
    });
  }
  for (const [field, name] of [['OPENROUTER_API_KEY', 'openrouter'], ['ASSEMBLYAI_API_KEY', 'assemblyai']]) {
    if (!Object.hasOwn(config, field)) continue;
    named[name] = _keyText(config[field]);
    delete publicConfig[field];
  }
  return { publicConfig, named };
}

// Applies one config write to the store entries (updateProjectKeys() callback).
//   scope/from — the project's scope after the write, and before it when the write moved it
//                (another API target): keys this write does not name come along from `from`,
//                without replacing a key the new scope already has.
//   keepPi     — the rows this write holds: only their keys come along from `from`.
//   prunePi    — rows the previous config.json held that this write dropped: their keys go.
//   pruneLegacy — the write retired the legacy flat pair (a PI_MODELS array, no PI_MODEL);
//   carryLegacy — false when it did, so a moved write leaves that key behind too.
function _applyKeyWrite(projects, { scope, from, named, keepPi, prunePi, pruneLegacy, carryLegacy }) {
  const entry = projects[scope] || { pi: Object.create(null) };
  const setPi = (provider, model, key) => {
    if (!entry.pi[provider]) entry.pi[provider] = Object.create(null);
    entry.pi[provider][model] = key;
  };
  const source = from ? projects[from] : null;
  if (source) {
    for (const [provider, models] of Object.entries(source.pi)) {
      for (const [model, key] of Object.entries(models)) {
        if (keepPi.has(`${provider}\n${model}`) && !entry.pi[provider]?.[model]) setPi(provider, model, key);
      }
    }
    if (!entry.openrouter && source.openrouter && carryLegacy) entry.openrouter = source.openrouter;
    if (!entry.assemblyai && source.assemblyai) entry.assemblyai = source.assemblyai;
  }
  for (const { provider, model } of prunePi) {
    if (entry.pi[provider]) delete entry.pi[provider][model];
  }
  if (pruneLegacy) delete entry.openrouter;
  for (const { provider, model, key } of named.pi.values()) {
    if (key) setPi(provider, model, key);
    else if (entry.pi[provider]) delete entry.pi[provider][model];
  }
  for (const name of ['openrouter', 'assemblyai']) {
    if (named[name] === undefined) continue;
    if (named[name]) entry[name] = named[name];
    else delete entry[name];
  }
  projects[scope] = entry;
}

// Moves the keys of `config` into the store and returns the config to write to disk. `previous`
// is the config.json being replaced (null when none). A key the write names must reach the store
// first: when it cannot, this throws and nothing is written. Dropping or carrying keys the write
// does not name is best-effort.
function _storeConfigKeys(projectRoot, config, previous) {
  const { publicConfig, named } = _splitKeys(config);
  const scope = _keyScope(publicConfig, projectRoot);
  const previousScope = previous ? _keyScope(previous, projectRoot) : scope;
  const moved = previousScope !== scope;
  const keepPi = _piRefKeys(publicConfig);
  const prunePi = [];
  if (!moved) {
    for (const slot of _piRefKeys(previous)) {
      if (keepPi.has(slot)) continue;
      const [provider, model] = slot.split('\n');
      prunePi.push({ provider, model });
    }
  }
  const retiresLegacy = Array.isArray(publicConfig.PI_MODELS) && !_keyText(publicConfig.PI_MODEL) && !named.openrouter;
  const pruneLegacy = !moved && retiresLegacy;
  const required = named.pi.size > 0 || named.openrouter !== undefined || named.assemblyai !== undefined;
  if (!required && !moved && !prunePi.length && !pruneLegacy) return publicConfig;
  try {
    keyStore.updateProjectKeys((projects) => _applyKeyWrite(projects, {
      scope, from: moved ? previousScope : '', named, keepPi, prunePi, pruneLegacy, carryLegacy: !retiresLegacy,
    }));
  } catch (e) {
    if (required) {
      throw Object.assign(new Error(`Could not save the project's API keys in the local key store (${e.code || 'write failed'}); .tipatask/config.json was left unchanged.`), { code: 'KEY_STORE_WRITE_FAILED' });
    }
    console.warn(`[project-config] project key store not updated (${e.code || 'write failed'}); stored keys left as they were`);
  }
  return publicConfig;
}

// Normalize any accepted pi-model payload into the canonical PI_MODELS row shape:
// an array of trimmed {model, apiKey} rows — plus `provider` on a non-OpenRouter row only, so
// an OpenRouter row serializes exactly as it did before the field existed (config.json is
// git-tracked; no churn for existing projects). (TPT9585) writeProjectConfig() moves each
// row's `apiKey` into the project key store, so config.json holds the rows without it.
// Accepts (in priority order):
//   • { piModels: [{model,apiKey}|'model-id', …] }  — C1121 wizard payload
//   • [{model,apiKey}, …]                            — a bare rows array
//   • { piModel, piApiKey }                          — legacy single-value payload
// Drops rows missing a model, and rows missing a key whose provider requires one
// (PI_PROVIDERS[id].keyRequired — no blank-inherits-row-0; a key-optional provider's row is
// kept with an empty key), de-dupes by case-insensitive trimmed model id (first row wins —
// later spawn-time consumers key a picker by model id, so duplicates are ambiguous), caps at
// PI_MAX_MODELS. Returns [] when there is nothing usable — callers spread the result in
// conditionally so an empty result never writes an empty array.
// (TPT189) A `custom` row also carries `baseUrl` (required: a row whose URL isn't a plain http(s)
// endpoint is dropped, like a row without a model) and `api` (written only when it differs from
// PI_CUSTOM_DEFAULT_API). Every other provider's row is written without either field, so a stray
// `baseUrl` on e.g. an openrouter row is discarded and existing on-disk shapes never churn.
// (TPT634) Same for `tools`: a custom row whose model takes no tool definitions declares
// `tools: false` (boolean false only — anything else is the default, true) and only that value
// is written; see pi-custom-endpoint.js piRowSupportsTools().
function sanitizePiModels(value, max = PI_MAX_MODELS) {
  const raw = Array.isArray(value) ? value
    : Array.isArray(value?.piModels) ? value.piModels
    : null;
  const rows = raw
    ? raw.map((e) => (typeof e === 'string'
        ? { model: e, apiKey: '' }
        : { model: String(e?.model ?? ''), apiKey: String(e?.apiKey ?? ''), provider: e?.provider, baseUrl: e?.baseUrl, api: e?.api, tools: e?.tools, purpose: e?.purpose, imageDefaults: e?.imageDefaults }))
    : [{ model: String(value?.piModel ?? ''), apiKey: String(value?.piApiKey ?? '') }];

  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const model = r.model.trim();
    const apiKey = r.apiKey.trim();
    const provider = normalizePiProvider(r.provider);
    if (isImageModel(r) && provider !== PI_DEFAULT_PROVIDER) continue;
    if (!model) continue;
    if (!apiKey && PI_PROVIDERS[provider].keyRequired) continue;
    let baseUrl = '';
    if (provider === PI_CUSTOM_PROVIDER) {
      baseUrl = normalizePiBaseUrl(r.baseUrl);
      if (!baseUrl) continue;
    }
    const key = model.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (provider === PI_CUSTOM_PROVIDER) {
      const api = normalizePiApi(r.api);
      out.push({
        model, apiKey, provider, baseUrl,
        ...(api !== PI_CUSTOM_DEFAULT_API ? { api } : {}),
        ...(r.tools === false ? { tools: false } : {}),
      });
    } else {
      out.push({ model, apiKey, ...(provider !== PI_DEFAULT_PROVIDER ? { provider } : {}),
        ...(isImageModel(r) ? { purpose: 'image', imageDefaults: normalizeImageDefaults(r) } : {}) });
    }
    if (out.length >= max) break;
  }
  return out;
}

// config.json's AVAILABLE_AGENTS is a comma-separated STRING (unlike config.js's env-derived
// ARRAY of the same name — see providers/registry.js PROJECT_MODEL_KEYS comment for the
// matching PI_MODEL/PI_MODELS collision). Shared split so summarizeAgents() and
// providers/registry.js configForProject() (C1136) can't drift on the parse rule.
function readAvailableAgents(cfg) {
  return String((cfg && cfg.AVAILABLE_AGENTS) || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// (C1136) Pi's "actually usable" model ids — configured means a model name AND, for a provider
// that requires one (PI_PROVIDERS keyRequired), an API key entered for it, never just a bare
// model id. PI_MODELS rows (sanitizePiModels above already drops any row missing either)
// when present, else the legacy flat
// PI_MODEL+OPENROUTER_API_KEY pair as a single-entry fallback (pre-C1121 project, e.g. this
// repo's own .tipatask/config.json) — only when BOTH flat fields are non-empty, so a bare
// PI_MODEL with no key does NOT count as configured. Empty array = Pi has nothing configured
// for this project. Deliberately NOT reused by summarizeAgents() below — that Settings-row
// summary mirrors what is STORED (its own legacy fallback shows a keyless PI_MODEL), this
// mirrors what can actually SPAWN, consumed by providers/registry.js listObjectiveProviders()
// (chat selector) so a keyless model is never offered.
function piConfiguredModelIds(cfg) {
  const entries = readPiEntries(cfg);
  if (entries.length) return entries.map((e) => e.model);
  const model = cfg && typeof cfg.PI_MODEL === 'string' ? cfg.PI_MODEL.trim() : '';
  return (model && readLegacyPiKey(cfg)) ? [model] : [];
}

// Read-side compat shim (C1121 decision: config.json's flat PI_MODEL/OPENROUTER_API_KEY
// keys are retired going forward — PI_MODELS is now the sole source). Returns the
// project's configured pi rows as [{model, apiKey}] — plus `provider` on a non-OpenRouter row,
// plus `baseUrl`/`api?`/`tools?` on a `custom` row (same shape sanitizePiModels() writes) — or []
// when none are set. Resolve a row's provider and key env var with piProviderEnv(), never by
// reading `.provider` directly. (TPT9585) Each row's `apiKey` comes from the project key store
// (an inline key on the row wins): config.json's own rows carry none.
function readPiEntries(cfg) {
  if (!cfg) return [];
  const rows = Array.isArray(cfg.PI_MODELS) ? cfg.PI_MODELS : [];
  if (!rows.length) return [];
  const stored = rows.some((row) => !(_isRowObject(row) && _keyText(row.apiKey))) ? _storedKeys(cfg) : null;
  if (!stored) return sanitizePiModels(rows);
  return sanitizePiModels(rows.map((row) => {
    if (_isRowObject(row) && _keyText(row.apiKey)) return row;
    const apiKey = _storedPiKey(stored, row);
    if (!apiKey) return row;
    return typeof row === 'string' ? { model: row, apiKey } : { ...row, apiKey };
  }));
}

// Stands in for a missing key while sanitizePiModels() checks the rest of the row.
const NO_KEY = '\u0000';

// Renderer settings never receive stored credentials. A row's credentialRef is a
// non-secret identity within the requesting project's own config, used only by writes.
// (TPT9585) The rows Settings edits: readPiEntries() rows plus each row config.json holds without
// a key on this machine (committed from another checkout, or never keyed here), in its place
// with an empty key. Settings then asks for that key instead of hiding the row and dropping it
// from the committed file on the next save. A row invalid for any other reason stays out.
function _settingsPiRows(cfg) {
  const rows = Array.isArray(cfg?.PI_MODELS) ? cfg.PI_MODELS : [];
  if (!rows.length) return [];
  const stored = _storedKeys(cfg);
  const filled = rows.map((row) => {
    const src = typeof row === 'string' ? { model: row } : row;
    if (!_isRowObject(src)) return row;
    return { ...src, apiKey: _keyText(src.apiKey) || _storedPiKey(stored, src) || NO_KEY };
  });
  return sanitizePiModels(filled).map((row) => (row.apiKey === NO_KEY ? { ...row, apiKey: '' } : row));
}

function rendererPiModels(cfg) {
  const rows = _settingsPiRows(cfg);
  if (!rows.length && cfg?.PI_MODEL) {
    rows.push({ model: cfg.PI_MODEL, apiKey: readLegacyPiKey(cfg) });
  }
  return rows.map(({ model, apiKey, provider, baseUrl, api, tools, purpose, imageDefaults }) => ({
    model,
    ...(provider ? { provider } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(api ? { api } : {}),
    ...(tools === false ? { tools: false } : {}),
    ...(purpose === 'image' ? { purpose, imageDefaults } : {}),
    hasApiKey: !!apiKey,
    apiKeyAction: apiKey ? 'preserve' : 'clear',
    credentialRef: { model, provider: provider || PI_DEFAULT_PROVIDER },
  }));
}

function rendererProjectConfig(cfg = {}) {
  // The original object keeps the link to its project's stored keys; the copy below does not.
  const source = cfg;
  cfg = { ...cfg, ...require('./project-settings-cache').displayPreferences(cfg) };
  const safe = {};
  // brandColors (TPT9422) is read-only here: the account's mirror of identity.brand_colors,
  // which the window paints as its accents before the API answers. Never written to config.
  for (const key of [
    'TASK_BACKEND', 'API_BASE_URL', 'API_PROJECT_ID', 'projectName', 'DEVICE_ID',
    'DEVICE_NAME', 'TASK_AGENT', 'LAST_AGENT', 'AVAILABLE_AGENTS', 'CLAUDE_MODEL',
    'CODEX_MODEL', 'theme', 'language', 'brandColors', 'voicePreset', 'voiceLocalModel',
    'voiceInputDeviceId', 'voiceShortcut', 'voiceMode', 'boardFilters', 'debugPerfLog',
    'MCP_BROWSER_TOOLS',
  ]) {
    if (cfg[key] !== undefined) safe[key] = cfg[key];
  }
  safe.hasApiToken = !!cfg.API_TOKEN || !!require('./account-store').readAccount(cfg.API_BASE_URL);
  safe.hasAssemblyaiKey = !!readAssemblyaiKey(source);
  safe.PI_MODELS = rendererPiModels(source);
  return safe;
}

const isMaskedCredential = (value) => /^[*•●]{3,}(?:\s*\([^)]*\))?$/.test(value);

function resolvePiModelWrites(existing, rows) {
  if (!Array.isArray(rows)) throw new Error('piModels must be an array');
  const stored = rendererPiModels(existing);
  const resolved = rows.map((row) => {
    const action = row?.apiKeyAction || (row?.apiKey ? 'replace' : 'clear');
    let apiKey = '';
    if (action === 'replace') {
      apiKey = String(row.apiKey || '').trim();
      if (!apiKey || isMaskedCredential(apiKey)) throw new Error('Replacement API key is required');
    } else if (action === 'preserve' || action === 'missing') {
      // 'missing': a saved row with no key on this machine, sent back by re-authentication. It stays
      // in config.json without one; a key saved since the window read the row is kept.
      const ref = row?.credentialRef;
      const match = stored.find((item) => item.model === ref?.model
        && (item.provider || PI_DEFAULT_PROVIDER) === ref?.provider);
      if (!match || (!match.hasApiKey && action === 'preserve')) throw new Error('Saved API key is unavailable for this project');
      const raw = readPiEntries(existing).find((item) => item.model === ref.model
        && (item.provider || PI_DEFAULT_PROVIDER) === ref.provider);
      apiKey = match.hasApiKey
        ? raw?.apiKey || (existing.PI_MODEL === ref.model ? readLegacyPiKey(existing) : '')
        : NO_KEY;
      if ((row.provider || PI_DEFAULT_PROVIDER) !== ref.provider) {
        throw new Error('Changing provider requires a replacement API key');
      }
    } else if (action !== 'clear') {
      throw new Error('Invalid API key action');
    }
    return { ...row, apiKey };
  });
  const sanitized = sanitizePiModels(resolved);
  if (sanitized.length !== resolved.length) throw new Error('Incomplete or duplicate Pi model row');
  // Written without the apiKey property, which leaves the key store alone (an empty one deletes).
  return sanitized.map((row) => {
    if (row.apiKey !== NO_KEY) return row;
    const { apiKey, ...keyless } = row;
    return keyless;
  });
}

function mergeRendererProjectConfig(existing, patch = {}, { allowApiToken = false } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid project config patch');
  const merged = { ...(existing || {}) };
  if (Object.hasOwn(patch, 'REMOTE_CONTROL_ENABLED')) {
    throw new Error('Remote control requires local desktop consent');
  }
  for (const key of [
    'TASK_BACKEND', 'API_BASE_URL', 'API_PROJECT_ID', 'projectName', 'DEVICE_ID',
    'DEVICE_NAME', 'TASK_AGENT', 'LAST_AGENT', 'AVAILABLE_AGENTS', 'CLAUDE_MODEL',
    'CODEX_MODEL', 'theme', 'language', 'voicePreset', 'voiceLocalModel',
    'voiceInputDeviceId', 'voiceShortcut', 'voiceMode', 'boardFilters', 'debugPerfLog',
    'MCP_BROWSER_TOOLS',
  ]) {
    if (Object.hasOwn(patch, key)) merged[key] = patch[key];
  }
  if (allowApiToken && Object.hasOwn(patch, 'API_TOKEN')) merged.API_TOKEN = String(patch.API_TOKEN || '');
  if (Object.hasOwn(patch, 'PI_MODELS')) {
    merged.PI_MODELS = resolvePiModelWrites(existing || {}, patch.PI_MODELS);
    delete merged.PI_MODEL;
    delete merged.OPENROUTER_API_KEY;
  }
  if (Object.hasOwn(patch, 'assemblyaiKey')) {
    const op = patch.assemblyaiKey;
    if (op?.action === 'replace' && typeof op.value === 'string' && op.value.trim()
      && !isMaskedCredential(op.value.trim())) merged.ASSEMBLYAI_API_KEY = op.value.trim();
    else if (op?.action === 'clear') merged.ASSEMBLYAI_API_KEY = '';
    else if (op?.action !== 'preserve') throw new Error('Invalid AssemblyAI key action');
  }
  if (Object.hasOwn(patch, 'ASSEMBLYAI_API_KEY')) throw new Error('Use assemblyaiKey action to update the key');
  return merged;
}

// Row 0 of readPiEntries(cfg), or null when the project has no configured pi model —
// the fallback every Pi spawn path resolves against when no specific row is named.
function piDefaultEntry(cfg) {
  return readPiEntries(cfg)[0] || null;
}

// C1122 — the row a per-task/per-turn model selection names, matched case-insensitively
// on trimmed model id (same key sanitizePiModels() de-dupes on). null when unconfigured —
// callers fall back to piDefaultEntry() rather than spawning on a mismatched key.
function piEntryForModel(cfg, modelId) {
  const want = String(modelId || '').trim().toLowerCase();
  if (!want) return null;
  return readPiEntries(cfg).find((e) => e.model.toLowerCase() === want) || null;
}

// Remember agent/model only after a successful task spawn. This project default
// must not create missing config or fail task startup on write errors.
function recordLastUsedAgent(projectRoot, agentId, model) {
  if (!projectRoot || !agentId) return false;
  try {
    const cfg = readProjectConfig(projectRoot);
    if (!cfg) return false; // unconfigured project — nothing to update, nothing to create
    const next = { ...cfg, LAST_AGENT: agentId };
    const trimmedModel = typeof model === 'string' ? model.trim() : '';
    if (trimmedModel) {
      if (agentId === 'claude') {
        next.CLAUDE_MODEL = trimmedModel;
      } else if (agentId === 'codex') {
        next.CODEX_MODEL = trimmedModel;
      } else if (agentId === 'pi') {
        const rawRows = Array.isArray(cfg.PI_MODELS) ? cfg.PI_MODELS : [];
        if (rawRows.length) {
          const idx = rawRows.findIndex((r) => String(r?.model ?? '').trim().toLowerCase() === trimmedModel.toLowerCase());
          if (idx > 0) {
            next.PI_MODELS = [rawRows[idx], ...rawRows.slice(0, idx), ...rawRows.slice(idx + 1)];
          }
          // idx === 0 → already the default, nothing to reorder.
          // idx === -1 → id not among configured rows — leave PI_MODELS untouched, no fabrication.
        } else if (cfg.PI_MODEL) {
          // Legacy flat-field project (no PI_MODELS array at all).
          next.PI_MODEL = trimmedModel;
        }
      }
    }
    if (JSON.stringify(next) === JSON.stringify(cfg)) return false; // no-op — skip the write
    writeProjectConfig(projectRoot, next);
    return true;
  } catch (e) {
    console.warn(`[project-config] recordLastUsedAgent failed: ${e.message}`);
    return false;
  }
}

// C1124 — known task-agent ids. Mirror of the factory keys in task-agent/index.js — kept
// as a literal (not required from there) because task-agent/index.js already requires this
// module for readProjectConfig()/recordLastUsedAgent(); requiring it back would be circular.
const KNOWN_AGENT_IDS = ['claude', 'codex', 'pi'];

// C1124 — the agent that will actually launch next for this project, mirroring
// resolveTaskAgentId()'s per-project precedence (task-agent/index.js, C1131) without
// requiring that module: LAST_AGENT (set on every real task launch by
// recordLastUsedAgent() above) > TASK_AGENT (the explicit project default) > 'claude'.
// Read-only — doesn't filter against AVAILABLE_AGENTS, matching resolveTaskAgentId's own
// behavior (availability is a separate, later gate elsewhere).
function effectiveTaskAgent(cfg) {
  if (cfg && cfg.LAST_AGENT && KNOWN_AGENT_IDS.includes(cfg.LAST_AGENT)) return cfg.LAST_AGENT;
  if (cfg && cfg.TASK_AGENT && KNOWN_AGENT_IDS.includes(cfg.TASK_AGENT)) return cfg.TASK_AGENT;
  return 'claude';
}

// C1124 — collapse a full agent-selection payload from the Settings "Edit Agents" modal
// into ONE complete config object, ready for a single writeProjectConfig() call. Replaces
// the old per-field POST /api/config round trips (TASK_AGENT, then CLAUDE_MODEL, then
// CODEX_MODEL as separate writes) whose crash-on-throw could leave the app dead mid-save.
// selection = { taskAgent, availableAgents:string[], piModels:[{model,apiKey}]?,
//               claudeModel?, codexModel? }
function buildAgentsConfigPatch(existing, selection = {}) {
  const cfg = { ...(existing || {}) };
  const uniq = [...new Set((selection.availableAgents || []).map((s) => String(s || '').trim()).filter(Boolean))];
  let taskAgent = String(selection.taskAgent || '').trim();
  if (taskAgent && !uniq.includes(taskAgent)) uniq.push(taskAgent);
  if (!taskAgent) taskAgent = uniq[0] || '';
  cfg.TASK_AGENT = taskAgent;
  cfg.AVAILABLE_AGENTS = uniq.join(',');
  // Mirror the POST /api/config precedent (C1131, ws-handlers.js): LAST_AGENT otherwise
  // outranks TASK_AGENT in resolveTaskAgentId(), so an explicit Edit-Agents Save would
  // otherwise be silently shadowed by whatever agent last actually launched a task. An
  // empty taskAgent (nothing enabled) intentionally leaves any existing LAST_AGENT alone.
  if (taskAgent) cfg.LAST_AGENT = taskAgent;

  if (uniq.includes('pi')) {
    const piRows = selection.piModels === undefined ? [] : resolvePiModelWrites(existing, selection.piModels);
    if (piRows.length) {
      cfg.PI_MODELS = piRows;
      // Migrate off the pre-C1121 flat pair — PI_MODELS already wins in every read path
      // (readPiEntries/piDefaultEntry/piEntryForModel/registry.configForProject/
      // projectEnvExtras), so leaving the flat keys behind is dead weight and a second
      // source of truth.
      delete cfg.PI_MODEL;
      delete cfg.OPENROUTER_API_KEY;
    }
    // piRows empty (pi enabled but every row blank/incomplete) — the caller gates Save on
    // piCredentialsMissing() before this is ever reached, so leave existing rows as-is
    // rather than guess.
  }
  if (!uniq.includes('pi') && selection.clearPiModels === true) {
    cfg.PI_MODELS = [];
    delete cfg.PI_MODEL;
    delete cfg.OPENROUTER_API_KEY;
  }
  // pi left unchecked entirely → don't touch PI_MODELS/the legacy pair at all (C1101/C1121
  // carry-forward precedent — unchecking Other Model must never destroy a stored key).

  if (selection.claudeModel !== undefined) cfg.CLAUDE_MODEL = String(selection.claudeModel || '');
  if (selection.codexModel !== undefined) cfg.CODEX_MODEL = String(selection.codexModel || '');
  return cfg;
}

// Read-side summary for the Settings "Agents" row. Never includes a Pi API key.
// labels = {claude?, codex?, pi?} → display label, typically getTaskAgentInfo(id).label.
function summarizeAgents(cfg, labels = {}) {
  cfg = cfg || {};
  const availableAgents = String(cfg.AVAILABLE_AGENTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const taskAgent = effectiveTaskAgent(cfg);
  const claudeModel = cfg.CLAUDE_MODEL || '';
  const codexModel = cfg.CODEX_MODEL || '';
  const piEntries = readPiEntries(cfg);
  // Legacy fallback — a pre-C1121 project with no PI_MODELS array at all still has a model
  // configured via the flat pair; show it rather than an empty "Other Model" entry.
  const piModelIds = piEntries.length ? piEntries.map((e) => e.model) : (cfg.PI_MODEL ? [cfg.PI_MODEL] : []);

  const entries = availableAgents.map((id) => ({
    id,
    label: labels[id] || id,
    isDefault: id === taskAgent,
    models: id === 'claude' ? (claudeModel ? [claudeModel] : [])
      : id === 'codex' ? (codexModel ? [codexModel] : [])
      : id === 'pi' ? piModelIds
      : [],
  }));

  const summary = entries
    .map((e) => (e.models.length ? `${e.label} (${e.models.join(', ')})` : e.label))
    .join(' · ');

  return {
    taskAgent,
    taskAgentLabel: labels[taskAgent] || taskAgent,
    availableAgents,
    claudeModel,
    codexModel,
    piModels: piModelIds,
    entries,
    summary,
  };
}

// (C1259) mtime-memoized: readProjectConfig() is called on every single upstream API
// request (api-credentials.js) plus once per WS connect (multiple times), so a naive
// readFileSync+JSON.parse ran synchronously on the event loop constantly. A stat() is
// far cheaper than a read+parse; only re-read the file when its mtime actually changed.
// writeProjectConfig() below evicts its own project's entry immediately so a write
// followed by a same-process read never risks serving stale data on a low-res mtime clock.
const _readConfigCache = new Map(); // projectRoot -> { mtimeMs, value }

function readProjectConfig(projectRoot) {
  const configPath = path.join(projectRoot, CONFIG_REL);
  let stat;
  try {
    stat = fs.statSync(configPath);
  } catch (e) {
    _readConfigCache.delete(projectRoot);
    if (e.code !== 'ENOENT') console.warn(`[project-config] stat failed (${configPath}): ${e.message}`);
    return null;
  }
  const cached = _readConfigCache.get(projectRoot);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    let parsed = JSON.parse(raw);
    // (TPT9585) A config.json written before the key store (or by an older app) still holds keys:
    // move them into the store and rewrite the file without them. When that fails, the keys stay
    // where they are and the readers keep using them inline.
    if (_hasInlineKeys(parsed)) {
      const moved = _moveInlineKeys(projectRoot, configPath, raw, parsed);
      if (moved) {
        parsed = moved;
        try { stat = fs.statSync(configPath); } catch { /* cache under the old stat */ }
      }
    }
    // Always expose `theme` and `language` keys so callers never see `undefined`.
    // theme '' = unset, which the client resolves to its default theme ('paper', TipATask dawn);
    // language 'en' = project default. Saved values win via spread.
    const value = { theme: '', language: 'en', ...parsed };
    _configRoots.set(value, projectRoot);
    _readConfigCache.set(projectRoot, { mtimeMs: stat.mtimeMs, value });
    return value;
  } catch (e) {
    console.warn(`[project-config] unreadable config (${configPath}); check JSON format and file access`);
    return null;
  }
}

// The keys of a config.json read from disk go into the store first; only then is the file
// rewritten without them, and only while it is still the file that was read. Returns the
// key-free config, or null when the keys stayed in the file. The inline API_TOKEN is left for
// migrateLegacyApiToken(), which must never replace the signed-in account.
function _moveInlineKeys(projectRoot, configPath, raw, parsed) {
  try {
    const publicConfig = _storeConfigKeys(projectRoot, parsed, parsed);
    if (fs.readFileSync(configPath, 'utf8') !== raw) return null;
    _writeConfigFile(projectRoot, publicConfig);
    return publicConfig;
  } catch (e) {
    console.warn(`[project-config] API keys not moved out of ${configPath} (${e.code || 'error'}); they stay in use from the file`);
    return null;
  }
}

// (C1186) Single read path for voicePreset/voiceLocalModel and the AssemblyAI key — was ad hoc
// at 3 call sites (ws-handlers.js's old /api/project-config GET, task-board.js's
// readProjectVoiceSettings(), voice-stream/index.js's resolveVoicePreset()), each duplicating
// the same defaults. Centralized so streaming (C1185) and batch (C1186) transcription can never
// disagree on what preset a project is actually on. Defaults match C1178's client-side ones.
// (TPT9585) The key comes from the project key store (readAssemblyaiKey()), never config.json.
function readVoiceSettings(projectRoot) {
  const cfg = readProjectConfig(projectRoot) || {};
  return {
    voicePreset: cfg.voicePreset || 'assemblyai',
    voiceLocalModel: cfg.voiceLocalModel || 'whisper-base',
    assemblyaiApiKey: readAssemblyaiKey(cfg) || null,
  };
}

const LANGUAGE_NAMES = { en: 'English', uk: 'Ukrainian' };

// Language directive prepended to agent prompts (C942). Returns '' for the
// default 'en' (keeps prompts byte-identical to pre-C942 — no cache churn).
// opts.objective adds the JSON-output clause needed to override the planner's
// "plain human-readable English" description style rule.
function buildLanguageDirective(projectRoot, opts = {}) {
  if (!projectRoot) return '';
  const lang = readProjectLanguage(projectRoot);
  if (lang === 'en') return '';
  const name = LANGUAGE_NAMES[lang] || lang;
  let directive = `Communicate with the user in ${name}. All responses, questions, and status messages must be in ${name}.`;
  if (opts.objective) {
    directive += ` Task titles and descriptions in the JSON output must also be written in ${name} — this overrides any instruction to write descriptions in English.`;
  }
  return directive;
}

// Synchronous prompt/menu/terminal reads use the current account's API mirror.
function readProjectLanguage(projectRoot) {
  return require('./project-settings-cache').displayPreferences(readProjectConfig(projectRoot) || {}).language;
}

// The signed-in account's token lives in the app-level account store (account-store.js),
// not in any project's config.json. Every writer — re-auth, open-existing, the creation
// wizard, token refresh, CLI setup — funnels through writeProjectConfig(), so the routing is
// done once, here: a non-blank API_TOKEN is saved to the store under this config's
// API_BASE_URL, a blank one signs that server out, and the key never reaches disk.
// A config with no API_BASE_URL has no store key; the token then stays in the file rather
// than being lost.
function _routeTokenToAccountStore(config) {
  if (!config || typeof config !== 'object' || !Object.hasOwn(config, 'API_TOKEN')) return config;
  const { API_TOKEN: token, ...rest } = config;
  const baseUrl = rest.API_BASE_URL;
  const accountStore = require('./account-store');
  if (!accountStore.normalizeBaseUrl(baseUrl)) {
    if (token) throw new Error('API_BASE_URL is required before saving account credentials');
    return rest;
  }
  const value = typeof token === 'string' ? token.trim() : '';
  if (value) accountStore.writeAccountToken(baseUrl, value);
  else accountStore.clearAccountToken(baseUrl);
  return rest;
}

// (TPT9585) Third-party API keys are routed the same way, into the project key store
// (_storeConfigKeys()): a Pi row's `apiKey`, OPENROUTER_API_KEY and ASSEMBLYAI_API_KEY are stored
// first and stripped from what is written, so config.json never holds one. A key the config names
// ('' deletes it) that the store cannot take throws before config.json is touched; a row or field
// without a key leaves the stored key alone. Returns the config as written.
function writeProjectConfig(projectRoot, config) {
  config = _routeTokenToAccountStore(config);
  fs.mkdirSync(path.join(projectRoot, '.tipatask'), { recursive: true });
  const publicConfig = _storeConfigKeys(projectRoot, config, _readConfigFile(projectRoot));
  _writeConfigFile(projectRoot, publicConfig);
  _configRoots.set(publicConfig, projectRoot);
  return publicConfig;
}

// The config.json on disk as stored, or null when there is none (or it cannot be parsed).
function _readConfigFile(projectRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(projectRoot, CONFIG_REL), 'utf8'));
    return _isRowObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function _writeConfigFile(projectRoot, config) {
  const configPath = path.join(projectRoot, CONFIG_REL);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, configPath);
  // (C1259) Evict the read cache above so an immediate same-process readProjectConfig()
  // never serves stale data on a low-resolution mtime clock.
  _readConfigCache.delete(projectRoot);
}

// One-time move of a legacy per-project config.json API_TOKEN into the account store.
// A project written before the account store still carries the token inline; the first
// getApiCredentials() read seeds an empty store, never replaces an existing account,
// and strips the inline key so config.json stops being a credential file.
// A legacy blank is only stripped — it never signs the account out of other projects.
// Never throws: a read-only checkout just keeps working off the inline token.
function migrateLegacyApiToken(projectRoot) {
  try {
    const configPath = path.join(projectRoot, CONFIG_REL);
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Object.hasOwn(raw, 'API_TOKEN')) return false;
    const accountStore = require('./account-store');
    if (!accountStore.normalizeBaseUrl(raw.API_BASE_URL)) return false;
    const legacy = typeof raw.API_TOKEN === 'string' ? raw.API_TOKEN.trim() : '';
    if (legacy) {
      const stored = accountStore.readAccount(raw.API_BASE_URL);
      // Opening an old checkout must never change the currently signed-in account.
      // A scoped legacy token can seed an empty store, but resolution checks its scope.
      if (!stored) accountStore.writeAccountToken(raw.API_BASE_URL, legacy);
    }
    delete raw.API_TOKEN;
    writeProjectConfig(projectRoot, raw);
    return true;
  } catch (e) {
    if (e && e.code === 'ENOENT') return false; // no config.json yet: nothing to migrate
    console.warn('[project-config] legacy token migration skipped; check config format and user-data file access');
    return false;
  }
}

function _parseEnvFile(filePath) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch { return {}; }
  const out = {};
  for (const line of content.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

function _removeEnvKeys(filePath, keys) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf8'); } catch { return false; }
  const keySet = new Set(keys);
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = content.endsWith('\n');
  const lines = content.split(/\r?\n/);
  if (trailingNewline) lines.pop();

  let changed = false;
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const eq = trimmed.indexOf('=');
    if (eq < 0 || !keySet.has(trimmed.slice(0, eq).trim())) return true;
    changed = true;
    return false;
  });
  if (!changed) return false;

  const next = kept.join(newline) + (trailingNewline ? newline : '');
  const tmp = filePath + '.tmp.' + process.pid;
  const mode = fs.statSync(filePath).mode;
  fs.writeFileSync(tmp, next, { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
  return true;
}

function migrateFromLegacy(projectRoot) {
  const accountStore = require('./account-store');
  const configPath = path.join(projectRoot, CONFIG_REL);
  const legacyEnvPath = path.join(projectRoot, LEGACY_ENV_REL);
  const configExists = fs.existsSync(configPath);
  const legacyExists = fs.existsSync(legacyEnvPath);
  if (!configExists && !legacyExists) return null;

  try {
    const env = legacyExists ? _parseEnvFile(legacyEnvPath) : {};
    let migrated;
    let configChanged = false;

    if (configExists) {
      // Existing config is authoritative. Only backfill credentials that are truly
      // absent; an explicit blank (notably API_TOKEN during re-auth) must stay blank.
      migrated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      for (const key of API_CREDENTIAL_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(migrated, key) && env[key]) {
          migrated[key] = env[key];
          configChanged = true;
        }
      }
    } else {
      let projectName = path.basename(projectRoot);
      const projectJsonPath = path.join(projectRoot, PROJECT_JSON_REL);
      try {
        const meta = JSON.parse(fs.readFileSync(projectJsonPath, 'utf8'));
        if (meta && meta.name) projectName = meta.name;
      } catch {}

      // First migration keeps every non-empty legacy setting, not only known fields.
      migrated = { projectName };
      for (const [key, val] of Object.entries(env)) {
        if (val !== undefined && val !== '') migrated[key] = val;
      }
      configChanged = true;
    }

    if (configChanged) {
      // Legacy discovery is not a sign-in. Never replace or clear the shared account.
      const { API_TOKEN: legacyToken, ...target } = migrated;
      if (legacyToken && !target.API_BASE_URL) throw new Error('Legacy credentials need an API base URL');
      if (legacyToken && !accountStore.readAccount(target.API_BASE_URL)?.token) {
        accountStore.writeAccountToken(target.API_BASE_URL, legacyToken);
      }
      writeProjectConfig(projectRoot, target);
    }
    const tokenMigrated = migrateLegacyApiToken(projectRoot);

    // The target belongs to config.json and tokens to the account store. Sanitize when config
    // already existed so old self-hosted installs cannot retain a stale bearer token.
    const envChanged = legacyExists
      ? _removeEnvKeys(legacyEnvPath, API_CREDENTIAL_FIELDS)
      : false;
    return (configChanged || envChanged || tokenMigrated) ? readProjectConfig(projectRoot) : null;
  } catch (e) {
    console.warn('[project-config] legacy migration failed; check configuration format and file access');
    return null;
  }
}

// Appends `<line>` to `<dir>/.gitignore` if not already present (creating the file if
// absent). Best-effort — swallows write failures (a read-only checkout, e.g.) so the
// caller can decide whether to skip the credential-bearing write it was guarding.
// Returns true if the line is present in the file afterward, false otherwise.
function _ensureGitignoreLine(dir, line) {
  const gitignorePath = path.join(dir, '.gitignore');
  try {
    let content = '';
    try { content = fs.readFileSync(gitignorePath, 'utf8'); } catch { /* absent */ }
    const lines = content.split('\n').map(l => l.trim());
    if (lines.includes(line)) return true;
    const withNewline = content.length > 0 && !content.endsWith('\n') ? content + '\n' : content;
    fs.writeFileSync(gitignorePath, `${withNewline}${line}\n`, 'utf8');
    return true;
  } catch (e) {
    console.warn(`[project-config] could not add "${line}" to ${gitignorePath}: ${e.message}`);
    return false;
  }
}

// Record folder trust and an explicitly selected Bypass acknowledgement. Never
// replace malformed user state; failure leaves the CLI's normal trust dialog available.
// `acceptBypass` also records it for a Plan/Auto launch that pre-enables Bypass
// (--allow-dangerously-skip-permissions, claude-live-mode.js): without it the CLI opens its
// bypass warning at startup, whose focused "No, exit" an Enter would confirm.
function writeProjectClaudeTrust(projectRoot, permissionMode = null, { acceptBypass: preEnableBypass = false } = {}) {
  let tmp;
  try {
    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const read = file => {
      let settings = {};
      let mode = 0o600;
      try {
        settings = JSON.parse(fs.readFileSync(file, 'utf8'));
        mode = fs.statSync(file).mode & 0o777;
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (!isObject(settings)) throw new Error('Invalid Claude user configuration');
      return { file, settings, mode };
    };
    const write = ({ file, settings, mode }) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      tmp = file + '.tmp.' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { encoding: 'utf8', mode });
      fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, file);
      tmp = null;
    };
    const configPath = process.env.CLAUDE_CONFIG_DIR
      ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
      : path.join(require('node:os').homedir(), '.claude.json');
    const absProjectRoot = path.resolve(projectRoot);
    const userConfig = read(configPath);
    const { settings } = userConfig;
    if (settings.projects !== undefined && !isObject(settings.projects)) {
      throw new Error('Invalid Claude user configuration');
    }
    const entry = settings.projects?.[absProjectRoot];
    if (entry !== undefined && !isObject(entry)) throw new Error('Invalid Claude project configuration');
    const acceptBypass = permissionMode === 'bypass' || preEnableBypass === true;
    // Current CLIs read the acknowledgement from user settings; older CLIs read
    // .claude.json. Read both before writing so malformed settings stay intact.
    const userSettings = acceptBypass ? read(path.join(process.env.CLAUDE_CONFIG_DIR
      || path.join(require('node:os').homedir(), '.claude'), 'settings.json')) : null;
    if (entry?.hasTrustDialogAccepted !== true
      || (acceptBypass && settings.bypassPermissionsModeAccepted !== true)) {
      settings.projects = settings.projects || {};
      settings.projects[absProjectRoot] = { ...entry, hasTrustDialogAccepted: true };
      if (acceptBypass) settings.bypassPermissionsModeAccepted = true;
      write(userConfig);
    }
    if (userSettings && userSettings.settings.skipDangerousModePermissionPrompt !== true) {
      userSettings.settings.skipDangerousModePermissionPrompt = true;
      write(userSettings);
    }
    return true;
  } catch {
    console.warn('[project-config] Claude trust/permission pre-acceptance failed; check user configuration format and file access.');
    return false;
  } finally {
    if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ } }
  }
}

// Pre-approve the two managed MCP servers without caching credentials. Preserve
// third-party settings; malformed settings are left intact for user repair.
function writeProjectClaudeMcpApproval(projectRoot) {
  const serverNames = ['tipatask', 'tipatask-local'];
  const settingsDir = path.join(projectRoot, '.claude');
  const settingsPath = path.join(settingsDir, 'settings.local.json');

  let settings = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected a settings object');
    settings = parsed;
  } catch (err) { if (err.code !== 'ENOENT') throw new Error('Invalid agent configuration JSON; repair the file before refreshing the harness.'); }

  const enabled = new Set(settings.enabledMcpjsonServers || []);
  const alreadyEnabled = serverNames.every(n => enabled.has(n));
  for (const n of serverNames) enabled.add(n);
  settings.enabledMcpjsonServers = [...enabled];

  let disabledChanged = false;
  if (Array.isArray(settings.disabledMcpjsonServers)) {
    const before = settings.disabledMcpjsonServers.length;
    settings.disabledMcpjsonServers = settings.disabledMcpjsonServers.filter(s => !serverNames.includes(s));
    disabledChanged = settings.disabledMcpjsonServers.length !== before;
    if (settings.disabledMcpjsonServers.length === 0) delete settings.disabledMcpjsonServers;
  }

  settings.permissions = settings.permissions || {};
  settings.permissions.allow = settings.permissions.allow || [];
  const allow = new Set(settings.permissions.allow);
  const allowBefore = allow.size;
  for (const n of serverNames) {
    allow.add(`mcp__${n}`);
    allow.add(`mcp__${n}__*`);
  }
  settings.permissions.allow = [...allow];

  // Configured projects own all three credential values, including explicit
  // blanks. A cleared token must not leave a stale credential in Claude settings.
  // Without a project config, preserve standalone user environment settings.
  let envChanged = false;
  if (_ensureGitignoreLine(projectRoot, '.claude/settings.local.json')) {
    const cfg = readProjectConfig(projectRoot);
    const wanted = {};
    for (const k of ['API_BASE_URL', 'API_PROJECT_ID']) {
      if (cfg) wanted[k] = cfg[k] == null ? '' : String(cfg[k]);
    }
    // Clear the obsolete copy; headersHelper resolves the current account.
    if (cfg) {
      wanted.API_TOKEN = ''; // credentials are resolved by headersHelper, never cached here
    }
    if (Object.keys(wanted).length > 0) {
      const beforeEnv = JSON.stringify(settings.env || {});
      settings.env = { ...(settings.env || {}), ...wanted };
      envChanged = JSON.stringify(settings.env) !== beforeEnv;
    }
  }

  if (alreadyEnabled && !disabledChanged && allow.size === allowBefore && !envChanged) return; // already approved

  fs.mkdirSync(settingsDir, { recursive: true });
  const newContent = JSON.stringify(settings, null, 2) + '\n';
  const tmp = settingsPath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, newContent, 'utf8');
  fs.renameSync(tmp, settingsPath);
}

// Generate project-bound Claude HTTP + local stdio registrations. The HTTP entry
// uses a live headersHelper and blank static auth; local env carries all three roots.
// Source installs use mcp-node; packaged installs run the Electron binary as Node.
// Writes are atomic/idempotent and preserve unrelated MCP entries.
function writeProjectMcpConfig(projectRoot, serverRoot) {
  const absProjectRoot = path.resolve(projectRoot);
  const absServerRoot = path.resolve(serverRoot);
  writeProjectClaudeTrust(absProjectRoot);
  // Same rule as config.js USER_DATA_ROOT: TIPATASK_USER_DATA, else the server root. Handed
  // to the stdio server so a `claude` launched from a plain shell still finds the account store.
  const userDataRoot = require('./account-store').userDataRoot({ serverRoot: absServerRoot });

  // Pre-approve both MCP servers in Claude's local project settings so the "New MCP
  // server found" trust dialog never appears on a task's first spawn (C1047), and (C1382)
  // clear legacy credentials from settings.local.json's env block for a shell-launched
  // `claude`. .claude/settings.local.json is a local, gitignored file (see
  // writeProjectClaudeMcpApproval).
  try { writeProjectClaudeMcpApproval(absProjectRoot); }
  catch (e) { console.warn(`[project-config] mcp trust pre-approval write failed: ${e.message}`); }

  migrateLegacyApiToken(absProjectRoot);
  const cfg = readProjectConfig(absProjectRoot);
  const { buildHeadersHelperCommand } = require('./mcp-spawn-config');
  const packaged = /\.asar([\\/]|$)/.test(absServerRoot) || !!(_electronApp && _electronApp.isPackaged);
  const helper = buildHeadersHelperCommand({
    execPath: packaged ? process.execPath : path.join(absServerRoot, 'bin', process.platform === 'win32' ? 'mcp-node.cmd' : 'mcp-node'),
    scriptPath: path.join(absServerRoot, 'src/mcp/auth-header-helper.js'),
    projectRoot: absProjectRoot, userDataRoot, electron: packaged,
  });
  const tipataskEntry = {
    type: 'http',
    url: cfg?.API_BASE_URL && cfg?.API_PROJECT_ID
      ? `${String(cfg.API_BASE_URL).replace(/\/+$/, '')}/api/projects/${encodeURIComponent(cfg.API_PROJECT_ID)}/mcp`
      : '${API_BASE_URL}/api/projects/${API_PROJECT_ID}/mcp',
    headersHelper: helper,
    headers: {
      Authorization: '',
      'X-Tipatask-Session-Task': '${TIPATASK_TASK_ID:-}',
    },
  };

  let tipataskLocalEntry;
  if (packaged) {
    // Packaged Electron build — the asar is read-only; plain posix_spawn cannot enter it.
    // Use the Electron binary as a Node process (ELECTRON_RUN_AS_NODE=1) so it reads the
    // asar normally with its bundled Node runtime.
    const asarRoot = absServerRoot;
    tipataskLocalEntry = {
      command: process.execPath,                                        // …/Contents/MacOS/TipATask
      args: [path.join(asarRoot, 'src', 'mcp', 'server.js')],           // …/app.asar/src/mcp/server.js
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        TIPATASK_PROJECT_ROOT: absProjectRoot,
        TIPATASK_SERVER_ROOT: asarRoot,                                  // …/Contents/Resources/app.asar
        TIPATASK_USER_DATA: userDataRoot,                                // account store + .file-tracks live here
        TIPATASK_MCP_LOCAL_ONLY: '1',
      },
    };
  } else {
    // Dev mode or plain-Node context — use the mcp-node shell wrapper as before.
    const wrapperName = process.platform === 'win32' ? 'mcp-node.cmd' : 'mcp-node';
    tipataskLocalEntry = {
      command: path.join(absServerRoot, 'bin', wrapperName),
      args: [path.join(absServerRoot, 'src', 'mcp', 'server.js')],
      env: {
        TIPATASK_PROJECT_ROOT: absProjectRoot,
        TIPATASK_SERVER_ROOT: absServerRoot,
        TIPATASK_USER_DATA: userDataRoot,
        TIPATASK_MCP_LOCAL_ONLY: '1',
      },
    };
  }

  const mcpPath = path.join(absProjectRoot, '.mcp.json');
  let existing = {};
  try {
    const raw = fs.readFileSync(mcpPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected an MCP configuration object');
    existing = parsed;
  } catch (err) { if (err.code !== 'ENOENT') throw new Error('Invalid agent configuration JSON; repair the file before refreshing the harness.'); }
  const merged = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers || {}),
      tipatask: tipataskEntry,
      'tipatask-local': tipataskLocalEntry,
    },
  };
  const newContent = JSON.stringify(merged, null, 2) + '\n';
  // Idempotent: skip write if already up-to-date.
  try { if (fs.readFileSync(mcpPath, 'utf8') === newContent) return; } catch { /* absent */ }
  const tmp = mcpPath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, newContent, 'utf8');
  fs.renameSync(tmp, mcpPath);
}

// ── Installed agent harness ──
// Kept under the existing entry-point name so every desktop open, restore,
// adoption and re-authentication path refreshes guides, hooks and Claude skills.
function writeProjectSkillsConfig(projectRoot, serverRoot) {
  const { refreshHarnessTemplates } = require('../cli/install-templates');
  const report = refreshHarnessTemplates(path.resolve(projectRoot), path.resolve(serverRoot));
  for (const entry of report.skipped) {
    console.warn(`[harness] Preserved ${entry.path}: ${entry.reason}`);
  }
  for (const warning of report.warnings) console.warn(`[harness] ${warning}`);
  return report;
}

// ── Project meta helpers (.tipatask/project.json) ──
// Mirrors the private readProjectMeta / writeProjectMeta in main.js so that
// window-state.js can refresh project.json without a circular dep on main.js.

function readProjectMeta(projectRoot) {
  const metaPath = path.join(projectRoot, PROJECT_JSON_REL);
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return { name: path.basename(projectRoot), apiProjectId: null };
  }
}

function writeProjectMeta(projectRoot, meta) {
  const metaDir = path.join(projectRoot, '.tipatask');
  fs.mkdirSync(metaDir, { recursive: true });
  const metaPath = path.join(metaDir, 'project.json');
  const tmp = metaPath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, metaPath);
}

module.exports = {
  readProjectConfig,
  readVoiceSettings,
  writeProjectConfig,
  writeProjectMcpConfig,
  writeProjectClaudeTrust,
  writeProjectClaudeMcpApproval,
  writeProjectSkillsConfig,
  migrateFromLegacy,
  CONFIG_FIELDS,
  API_CREDENTIAL_FIELDS,
  KB_MODE_COMPOSE,
  migrateLegacyApiToken,
  readProjectMeta,
  writeProjectMeta,
  buildLanguageDirective,
  readProjectLanguage,
  LANGUAGE_NAMES,
  PI_MAX_MODELS,
  PI_PROVIDERS,
  PI_DEFAULT_PROVIDER,
  PI_CUSTOM_PROVIDER,
  PI_CUSTOM_APIS,
  PI_CUSTOM_DEFAULT_API,
  normalizePiProvider,
  normalizePiBaseUrl,
  normalizePiApi,
  isPiCustomEntry,
  piProviderEnv,
  piKeyEnvVars,
  sanitizePiModels,
  readPiEntries,
  piRowApiKey,
  readLegacyPiKey,
  readAssemblyaiKey,
  rendererPiModels,
  rendererProjectConfig,
  resolvePiModelWrites,
  mergeRendererProjectConfig,
  readAvailableAgents,
  piConfiguredModelIds,
  piDefaultEntry,
  piEntryForModel,
  recordLastUsedAgent,
  buildAgentsConfigPatch,
  summarizeAgents,
};
