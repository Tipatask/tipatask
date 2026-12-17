'use strict';
// fromApi() keeps GET /tasks/:key's parent_key (the parent's task key, from a same-project
// self-join) as a read-only parentKey: a task chat's seed shows it, so the agent can put new tasks
// under this task's objective by key. Only that route sends the field; no write sends it back.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-parent-key-'));
process.env.TIPATASK_PROJECT_ROOT = path.join(temp, 'project');
process.env.TIPATASK_USER_DATA = path.join(temp, 'data');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const { createApiBackend } = require('./api-backend');
const { writeProjectConfig } = require('./project-config');
const { writeAccountToken } = require('./account-store');
const { buildTaskChatSeed } = require('./task-chat');

// A stub API for project 1: OBJ1 is an objective holding CHILD2, LOOSE3 has no parent. As on the
// real API, only GET /tasks/:key joins the parent's key; list rows and write answers carry none.
async function fixture(t) {
  const state = {
    rows: [
      { id: 11, task_key: 'OBJ1', project_id: 1, title: 'Objective', status: 'pending', priority: 4, parent_id: null, is_objective: 1 },
      { id: 12, task_key: 'CHILD2', project_id: 1, title: 'Child', status: 'pending', priority: 4, parent_id: 11, is_objective: 0 },
      { id: 13, task_key: 'LOOSE3', project_id: 1, title: 'Loose', status: 'pending', priority: 4, parent_id: null, is_objective: 0 },
    ],
    writes: [],
  };
  const withParentKey = row => ({ ...row, parent_key: state.rows.find(r => r.id === row.parent_id)?.task_key ?? null });
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const route = req.url.split('?')[0];
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (route === '/api/auth/me') return send(200, { user: { id: 7 } });
    if (route === '/api/projects/1/tags') return send(200, { tags: [] });
    if (route === '/api/projects/1/sprints') return send(200, { sprints: [] });
    if (req.method === 'GET' && route === '/api/projects/1/tasks') return send(200, { tasks: state.rows });
    const key = route.match(/^\/api\/projects\/1\/tasks\/([^/]+)$/)?.[1];
    if (req.method === 'GET' && key) return send(200, { task: withParentKey(state.rows.find(r => r.task_key === key)) });
    if (route.startsWith('/api/projects/1/tasks') && ['PATCH', 'PUT'].includes(req.method)) {
      state.writes.push({ method: req.method, key, body });
      if (req.method === 'PATCH') {
        const row = state.rows.find(r => r.task_key === key);
        Object.assign(row, body);
        return send(200, { task: row });
      }
      return send(200, { tasks: body.tasks });
    }
    send(404, { error: 'Unexpected request' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const root = fs.mkdtempSync(path.join(temp, 'project-'));
  writeProjectConfig(root, { TASK_BACKEND: 'api', API_BASE_URL: baseUrl, API_PROJECT_ID: '1' });
  writeAccountToken(baseUrl, 'test-token');
  const backend = createApiBackend(null, root);
  t.after(async () => {
    backend.dispose();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { backend, state };
}

test('getTask() keeps the parent key; a task chat seed shows it beside the numeric ids', async t => {
  const { backend } = await fixture(t);
  const child = await backend.getTask('CHILD2');
  assert.equal(child.parentKey, 'OBJ1');
  assert.equal(child.parentDbId, 11);
  assert.equal((await backend.getTask('LOOSE3')).parentKey, null, 'no parent: null, not absent');
  assert.equal((await backend.getTask('OBJ1')).isObjective, true);
  const seed = JSON.parse(buildTaskChatSeed({ task: child, comments: [] }).match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.equal(seed.parentKey, 'OBJ1');
  assert.equal(seed.parentDbId, 11);
  assert.equal(seed.dbId, 12);
});

test('list rows carry no parentKey, and no write sends it back', async t => {
  const { backend, state } = await fixture(t);
  const list = await backend.getTasksUnfiltered();
  for (const row of list) assert.equal(Object.hasOwn(row, 'parentKey'), false, row.id);
  const child = await backend.getTask('CHILD2');
  await backend.updateTask('CHILD2', { title: 'Renamed' });
  await backend.saveTasks([child, ...list.filter(row => row.id !== 'CHILD2')]);
  assert.deepEqual(state.writes.map(w => w.method), ['PATCH', 'PUT']);
  const sent = [state.writes[0].body, ...state.writes[1].body.tasks];
  for (const body of sent) {
    assert.equal(Object.hasOwn(body, 'parent_key'), false);
    assert.equal(Object.hasOwn(body, 'parentKey'), false);
  }
  assert.equal(state.writes[1].body.tasks.find(row => row.task_key === 'CHILD2').parent_id, 11, 'the link itself still saves');
});
