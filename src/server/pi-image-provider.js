'use strict';

// Image tasks: one request to OpenRouter's dedicated image endpoint, and the image model list the
// settings offer. The request is the app's own (one paid call, no retries, bounded response); the
// bundled Pi supplies only the offline model catalog discovery falls back to.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { openRouterImageId, normalizeImageDefaults } = require('../pi-image-settings');

const IMAGE_API = 'https://openrouter.ai/api/v1/images';
const MAX_RESPONSE_BYTES = 80 * 1024 * 1024;
const PI_AI = '@earendil-works/pi-ai';
const DEFAULT_IMAGE_MODEL = { id: 'recraft/recraft-v3', name: 'Recraft V3' };
const STATUS_CODES = { 401: 'auth', 403: 'auth', 402: 'payment', 429: 'rate' };
let library;

function imageError(code, status) {
  return Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
}

// The bundled pi-ai package: the packaged app's extraResources copy, then this checkout's
// node_modules (dev dependency) and vendor/pi (the staged bundle).
function piAiDir(resourcesPath = process.resourcesPath, serverRoot = path.resolve(__dirname, '../..')) {
  const roots = [resourcesPath && path.join(resourcesPath, 'pi'), serverRoot.endsWith('app.asar') && path.join(path.dirname(serverRoot), 'pi'), serverRoot, path.join(serverRoot, 'vendor/pi')].filter(Boolean);
  for (const root of roots) {
    for (const dir of [path.join(root, 'node_modules/@earendil-works/pi-coding-agent/node_modules'), path.join(root, 'node_modules')]) {
      const pkgDir = path.join(dir, PI_AI);
      if (fs.existsSync(path.join(pkgDir, 'package.json'))) return pkgDir;
    }
  }
  throw imageError('runtime');
}

// The file a package's `exports` map serves for `subpath` (an exact key, or a key with one `*`).
// Pi's public entry points are read through the map, never from its internal file layout.
function exportTarget(pkgDir, subpath) {
  let exportsMap;
  try { exportsMap = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).exports; }
  catch { throw imageError('runtime'); }
  const pick = value => (typeof value === 'string' ? value : value && (value.import || value.default));
  let target = exportsMap && pick(exportsMap[subpath]);
  for (const [key, value] of Object.entries(exportsMap || {})) {
    if (target) break;
    const star = key.indexOf('*');
    if (star === -1 || key.indexOf('*', star + 1) !== -1) continue;
    const [prefix, suffix] = [key.slice(0, star), key.slice(star + 1)];
    if (subpath.length < key.length - 1 || !subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const pattern = pick(value);
    if (typeof pattern === 'string') target = pattern.replace('*', subpath.slice(prefix.length, subpath.length - suffix.length));
  }
  if (typeof target !== 'string') throw imageError('runtime');
  const file = path.resolve(pkgDir, target);
  if (!file.startsWith(pkgDir + path.sep) || !fs.existsSync(file)) throw imageError('runtime');
  return file;
}

// Pi's built-in model catalog (pi-ai `./providers/all`): getBuiltinImageModels(provider).
function piImagesPath(resourcesPath, serverRoot) {
  return exportTarget(piAiDir(resourcesPath, serverRoot), './providers/all');
}

async function loadPiImages() {
  if (!library) library = import(pathToFileURL(piImagesPath()).href).catch(err => { library = null; throw err; });
  return library;
}

async function boundedJson(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (Number(response.headers.get('content-length')) > maxBytes) throw imageError('invalid');
  const reader = response.body?.getReader();
  if (!reader) throw imageError('invalid');
  let size = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw imageError('invalid');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err.code ? err : imageError('invalid');
  } finally { reader.releaseLock(); }
}

const recraftFirst = (a, b) => Number(b.id === DEFAULT_IMAGE_MODEL.id) - Number(a.id === DEFAULT_IMAGE_MODEL.id);

async function listImageModels({ fetchFn = fetch, signal, loadLibrary = loadPiImages } = {}) {
  try {
    const response = await fetchFn(`${IMAGE_API}/models`, { signal: signal || AbortSignal.timeout(5000), redirect: 'error' });
    if (!response.ok) throw imageError('provider', response.status);
    const json = await boundedJson(response, 4 * 1024 * 1024);
    return (json.data || []).filter(m => m.architecture?.output_modalities?.includes('image'))
      .map(m => ({ id: m.id, name: m.name || m.id, supportedParameters: m.supported_parameters || {} }))
      .sort(recraftFirst);
  } catch {
    // Discovery is a suggestion, never a reason to prevent entering a valid model id.
    try {
      const { getBuiltinImageModels } = await loadLibrary();
      const models = getBuiltinImageModels('openrouter').filter(m => m.api === 'openrouter-images')
        .map(m => ({ id: m.id, name: m.name || m.id })).sort(recraftFirst);
      if (models.length) return models;
    } catch { /* no bundled catalog: the default below */ }
    return [{ ...DEFAULT_IMAGE_MODEL }];
  }
}

// One paid request: no retry on any failure, the response read up to MAX_RESPONSE_BYTES, and
// exactly the requested number of images accepted.
async function generatePiImages(entry, prompt, { signal, fetchFn = fetch } = {}) {
  const stopped = () => imageError(signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'canceled');
  if (signal?.aborted) throw stopped();
  if (!prompt?.trim()) throw imageError('prompt');
  const defaults = normalizeImageDefaults(entry);
  const id = openRouterImageId(entry.model);
  try {
    const response = await fetchFn(IMAGE_API, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: `Bearer ${entry.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id, prompt, aspect_ratio: defaults.aspectRatio, n: defaults.count }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw imageError(STATUS_CODES[response.status] || 'provider', response.status);
    }
    const data = await boundedJson(response);
    if (!Array.isArray(data.data) || data.data.length !== defaults.count) throw imageError('invalid');
    return {
      api: 'openrouter-images', provider: 'openrouter', model: id, timestamp: Date.now(), stopReason: 'stop',
      output: data.data.map(item => ({ type: 'image', data: item.b64_json, mimeType: item.media_type || '' })),
      ...(data.usage ? { usage: data.usage } : {}),
    };
  } catch (err) {
    if (signal?.aborted) throw stopped();
    throw ['auth', 'payment', 'rate', 'provider', 'invalid'].includes(err.code) ? err : imageError('provider');
  }
}

module.exports = { generatePiImages, listImageModels, loadPiImages, piImagesPath, piAiDir, exportTarget, boundedJson, imageError, IMAGE_API };
