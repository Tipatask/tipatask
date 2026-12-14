'use strict';

// (TPT9552) GET /api/images/:projectId/:imageId proxies a task image from the Tipatask API, which
// the page cannot call itself (it holds no token). The proxy answers with nosniff and passes the
// upstream type through only for the raster types an image upload accepts; anything else is
// application/octet-stream. The file proxy beside it keeps its own nosniff.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-image-proxy-'));
const saved = { root: process.env.TIPATASK_PROJECT_ROOT, data: process.env.TIPATASK_USER_DATA };
process.env.TIPATASK_PROJECT_ROOT = ROOT;
process.env.TIPATASK_USER_DATA = ROOT;
const { createHttpHandler } = require('./ws-handlers');

const backend = { getCredentials: () => ({ baseUrl: 'https://api.example.test', projectId: 7, token: 'test-token' }) };
const handler = createHttpHandler(new Map(), () => backend);
after(() => {
  for (const [key, value] of [['TIPATASK_PROJECT_ROOT', saved.root], ['TIPATASK_USER_DATA', saved.data]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// One proxied GET with the API answering `upstream`: { status, type, body, disposition }.
async function proxy(t, url, upstream) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (target, init) => {
    calls.push({ target, auth: init?.headers?.Authorization });
    const headers = new Headers();
    if (upstream.type) headers.set('content-type', upstream.type);
    if (upstream.disposition) headers.set('content-disposition', upstream.disposition);
    return new Response(upstream.body ?? 'bytes', { status: upstream.status ?? 200, headers });
  });
  const res = {
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
    end(data) { this.data = data; },
  };
  await handler({ method: 'GET', url, headers: {} }, res);
  return { res, calls };
}

test('the image proxy passes a raster type through with nosniff', async t => {
  const { res, calls } = await proxy(t, '/api/images/7/42', { type: 'image/png', body: 'png-bytes' });
  assert.deepEqual(calls, [{ target: 'https://api.example.test/api/projects/7/images/42', auth: 'Bearer test-token' }]);
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'image/png');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(Buffer.from(res.data).toString(), 'png-bytes');
});

test('the image proxy answers any other upstream type as application/octet-stream', async t => {
  for (const type of ['text/html; charset=utf-8', 'image/svg+xml', 'application/javascript', 'IMAGE/JPEG; q=1', '']) {
    const { res } = await proxy(t, '/api/images/7/42', { type, body: '<script>alert(1)</script>' });
    assert.equal(res.status, 200, type);
    assert.equal(res.headers['Content-Type'], type === 'IMAGE/JPEG; q=1' ? 'image/jpeg' : 'application/octet-stream', type);
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff', type);
  }
});

test('an upstream error passes its status through with no body', async t => {
  const { res } = await proxy(t, '/api/images/7/42', { status: 404, type: 'application/json', body: '{"error":"Not found"}' });
  assert.equal(res.status, 404);
  assert.equal(res.data, undefined);
});

test('the file proxy keeps nosniff and the upstream download name', async t => {
  const { res } = await proxy(t, '/api/files/7/9', { type: 'text/plain', body: 'notes', disposition: 'attachment; filename="notes.txt"' });
  assert.equal(res.status, 200);
  assert.equal(res.headers['Content-Type'], 'text/plain');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['Content-Disposition'], 'attachment; filename="notes.txt"');
});
