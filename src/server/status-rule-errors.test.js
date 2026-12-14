'use strict';

// (TPT9564) The API refuses a status name holding <, >, " or a control character and a color
// that is not a palette token with 400 { error, code }. The code reaches the Workflow settings
// on both transports, so they can say which rule the name or color broke in the project
// language: api-backend.js keeps it on the thrown error, the Electron IPC handlers hand it
// back as a value (a thrown Error would lose it on the way to the renderer), and the browser
// mode proxy in ws-handlers.js puts it in its JSON answer. Real api-backend transport against
// a fake API server; never the real API or port 4455.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

process.env.TIPATASK_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tipatask-status-rule-data-'));
test.after(() => fs.rmSync(process.env.TIPATASK_USER_DATA, { recursive: true, force: true }));

const { createApiBackend } = require('./api-backend');
const { writeProjectConfig } = require('./project-config');
const { writeAccountToken, clearAccountToken } = require('./account-store');
const { createHttpHandler } = require('./ws-handlers');

const CHARACTERS = { error: 'name must not contain <, >, " or control characters', code: 'status_name_characters' };
const COLOR = { error: 'color must be null or a palette token: a letter, then up to 15 letters, digits or hyphens', code: 'status_color_invalid' };

function ruleError({ error, code }, statusCode = 400) {
  const err = new Error(error);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

async function withFakeApi(run) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const pathname = req.url.split('?')[0];
      seen.push(`${req.method} ${pathname} ${body}`);
      if (req.method === 'GET' && pathname === '/api/auth/me') return send(200, { user: { id: 7 } });
      if (req.method === 'POST' && pathname === '/api/projects/1/statuses') return send(400, CHARACTERS);
      if (req.method === 'PATCH' && pathname === '/api/projects/1/statuses/3') return send(400, COLOR);
      if (req.method === 'PATCH' && pathname === '/api/projects/1/statuses/4') return send(409, { error: 'A status named "review" already exists in this project' });
      return send(404, { error: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tipatask-status-rule-'));
  writeProjectConfig(projectRoot, { TASK_BACKEND: 'api', API_BASE_URL: baseUrl, API_PROJECT_ID: '1' });
  writeAccountToken(baseUrl, 'test-token');
  const backend = createApiBackend(null, projectRoot);
  backend.resetUserContext('test');
  try {
    await run(backend, seen);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    clearAccountToken(baseUrl);
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
}

test('api-backend keeps the API rule message, its code and the status on a refused status write', async () => {
  await withFakeApi(async (backend, seen) => {
    await assert.rejects(backend.createStatus({ name: '<img src=x>', color: 'blue' }), (err) => {
      assert.equal(err.message, CHARACTERS.error);
      assert.equal(err.code, 'status_name_characters');
      assert.equal(err.statusCode, 400);
      return true;
    });
    await assert.rejects(backend.updateStatus(3, { color: '#ff0000' }), (err) => {
      assert.equal(err.message, COLOR.error);
      assert.equal(err.code, 'status_color_invalid');
      return true;
    });
    // A refusal without a code (the duplicate-name 409) keeps its message and has no code.
    await assert.rejects(backend.updateStatus(4, { name: 'Review' }), (err) => {
      assert.equal(err.message, 'A status named "review" already exists in this project');
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, undefined);
      return true;
    });
    assert.ok(seen.some((line) => line.startsWith('POST /api/projects/1/statuses {"name":"<img src=x>"')), seen.join('\n'));
  });
});

// The api:* IPC handlers, registered against one stubbed backend (task-update-ipc-error.test.js).
function loadHandlers(backend) {
  const handlers = new Map();
  const routerPath = require.resolve('../../main/ipc/api-router');
  const prior = require.cache[routerPath];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, app: {} };
    if (request === '../window-state') return { getWindowState: () => ({ backend }) };
    if (request === '../../src/server/config') return {};
    if (request === '../../src/server/reopen-closed-task') return { applyReopenToPatch() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[routerPath];
    require(routerPath).registerApiHandlers();
  } finally {
    Module._load = originalLoad;
    if (prior) require.cache[routerPath] = prior;
    else delete require.cache[routerPath];
  }
  return handlers;
}

const event = { sender: { id: 1 } };

test('the status IPC handlers answer a refusal as a value with its code when asked to', async () => {
  const calls = [];
  const handlers = loadHandlers({
    async createStatus(fields) { calls.push(['create', fields]); throw ruleError(CHARACTERS); },
    async updateStatus(id, fields) { calls.push(['update', id, fields]); throw ruleError(COLOR); },
  });
  const create = handlers.get('api:statuses.create');
  const update = handlers.get('api:statuses.update');

  assert.deepEqual(await create(event, { fields: { name: 'a"b' }, opts: { errorAsValue: true } }), {
    _ipcError: { message: CHARACTERS.error, code: 'status_name_characters', statusCode: 400, networkError: false },
  });
  assert.deepEqual(await update(event, { id: 3, fields: { color: 'red;' }, opts: { errorAsValue: true } }), {
    _ipcError: { message: COLOR.error, code: 'status_color_invalid', statusCode: 400, networkError: false },
  });
  // Without the option, and for an older caller that sends bare fields, the promise still rejects.
  await assert.rejects(create(event, { name: 'a"b' }), { message: CHARACTERS.error });
  await assert.rejects(update(event, { id: 3, fields: { color: 'red;' } }), { message: COLOR.error });
  assert.deepEqual(calls, [
    ['create', { name: 'a"b' }],
    ['update', 3, { color: 'red;' }],
    ['create', { name: 'a"b' }],
    ['update', 3, { color: 'red;' }],
  ]);
});

test('the status IPC handlers pass a saved status through, from either argument shape', async () => {
  const handlers = loadHandlers({
    async createStatus(fields) { return { id: 9, ...fields }; },
    async updateStatus(id, fields) { return { id, ...fields }; },
  });
  const created = { id: 9, name: "Won't fix", color: 'peach' };
  assert.deepEqual(await handlers.get('api:statuses.create')(event, { fields: { name: "Won't fix", color: 'peach' }, opts: { errorAsValue: true } }), created);
  assert.deepEqual(await handlers.get('api:statuses.create')(event, { name: "Won't fix", color: 'peach' }), created);
  assert.deepEqual(await handlers.get('api:statuses.update')(event, { id: 4, fields: { name: 'R&D' }, opts: { errorAsValue: true } }), { id: 4, name: 'R&D' });
});

function fakeReq(method, url, body) {
  const req = { method, url, headers: {} };
  req[Symbol.asyncIterator] = async function* () { if (body != null) yield Buffer.from(JSON.stringify(body)); };
  return req;
}

function fakeRes() {
  const res = { statusCode: null, body: '', writeHead(status) { res.statusCode = status; }, end(chunk) { res.body = chunk || ''; } };
  return res;
}

test('the browser-mode proxy answers a refused status write with the API message and code', async () => {
  const backend = {
    async createStatus() { throw ruleError(CHARACTERS); },
    async updateStatus(id) {
      if (String(id) === '3') throw ruleError(COLOR);
      throw ruleError({ error: 'A status named "review" already exists in this project' }, 409);
    },
  };
  const handler = createHttpHandler(new Map(), () => backend, null);
  const cases = [
    [fakeReq('POST', '/api/project/statuses', { name: '<img src=x>' }), 400, CHARACTERS],
    [fakeReq('PATCH', '/api/project/statuses/3', { color: '#fff' }), 400, COLOR],
    [fakeReq('PATCH', '/api/project/statuses/4', { name: 'Review' }), 409, { error: 'A status named "review" already exists in this project' }],
  ];
  for (const [req, status, body] of cases) {
    const res = fakeRes();
    await handler(req, res);
    assert.equal(res.statusCode, status, req.url);
    assert.deepEqual(JSON.parse(res.body), body, req.url);
  }
});
