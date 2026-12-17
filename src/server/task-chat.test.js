'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isTaskChatId, taskKeyFromChatId, isProjectChatId, projectIdFromChatId, buildProjectChatTitle,
  buildTaskChatSeed, buildTaskChatSystemPrompt, MAX_SEED_COMMENTS, MAX_SEED_COMMENT_CHARS,
  MAX_SEED_TASKS, DEFAULT_OPENING_MESSAGE, DEFAULT_PROJECT_OPENING_MESSAGE, CODEX_TASK_CHAT_FENCE,
} = require('./task-chat');

const TASK = { id: 'TPT420', title: 'Task chat: server session', description: 'Add a taskChat session.', status: 'in_progress', tags: ['tt-task-chat'], priority: 367 };
const comment = (id, content, extra = {}) => ({ id, content, created_at: new Date(1790000000000 + id * 1000).toISOString(), user: { name: 'Anton' }, ...extra });

test('session ids map to the bare task key', () => {
  assert.equal(isTaskChatId('taskChat:TPT420'), true);
  assert.equal(taskKeyFromChatId('taskChat:TPT420'), 'TPT420');
  for (const id of ['TPT420', 'specChat:TPT420', 'obj-1', '', null]) {
    assert.equal(isTaskChatId(id), false);
    assert.equal(taskKeyFromChatId(id), '');
  }
});

test('(TPT469) a project holds several chats: projectChat:<projectId>:<chatId>', () => {
  assert.equal(isProjectChatId('projectChat:2:mf3k2a9x1q'), true);
  assert.equal(projectIdFromChatId('projectChat:2:mf3k2a9x1q'), '2');
  assert.equal(projectIdFromChatId('projectChat:12:abcdef'), '12');
  for (const id of ['projectChat:2:', 'projectChat:2:abc', 'projectChat:2:AB12cd', 'projectChat:2:ab!cdef',
    'projectChat:2:abcdef:x', 'projectChat:0:abcdef', 'projectChat:2:' + 'a'.repeat(33)]) {
    assert.equal(isProjectChatId(id), false, id);
    assert.equal(projectIdFromChatId(id), '', id);
  }
});

test('(TPT469) buildProjectChatTitle summarizes the first message in a few words', () => {
  assert.equal(buildProjectChatTitle('Which tasks block the release?'), 'Which tasks block the release?');
  assert.equal(buildProjectChatTitle('Plan the billing epic. Then split it into three sprints please.'), 'Plan the billing epic');
  assert.equal(buildProjectChatTitle('ok'), 'ok');
  assert.equal(buildProjectChatTitle('  lots   of\tspace  '), 'lots of space');
  assert.equal(buildProjectChatTitle('## What is left in [TPT12](https://x/y) and `api.js`?\nmore'), 'What is left in TPT12 and api.js?');
  assert.equal(buildProjectChatTitle('```js\nthrow new Error()\n```\nWhy does this crash?'), 'Why does this crash?');
  assert.equal(buildProjectChatTitle('- **Review** the open bugs'), 'Review the open bugs');
  const long = buildProjectChatTitle('Let us talk about the roadmap for the next quarter and the hiring plan for the platform team');
  assert.ok(long.length <= 48, long);
  assert.match(long, /^Let us talk about the roadmap for the next\S*…$/);
  assert.equal(buildProjectChatTitle('x'.repeat(80)).length, 48);
  assert.equal(buildProjectChatTitle(''), '');
});

test('(TPT9622) buildProjectChatTitle leaves images out and keeps link labels', () => {
  const screenshot = '![img](https://web.tipatask.com/api/projects/2/images/539)';
  const ask = 'Let in-progress new objective chat button have same size';
  // A screenshot on a line of its own is no title line.
  assert.equal(buildProjectChatTitle(`${screenshot}\n${ask}`), 'Let in-progress new objective chat button have…');
  assert.equal(buildProjectChatTitle(`${screenshot}\n\n${screenshot}\nWhy is this red?`), 'Why is this red?');
  // A screenshot and the question on one line: the question alone.
  assert.equal(buildProjectChatTitle(`${screenshot} ${ask}`), 'Let in-progress new objective chat button have…');
  assert.equal(buildProjectChatTitle(`Before${screenshot}after`), 'Before after');
  // A file link first reads as its label.
  assert.equal(buildProjectChatTitle('[invoice.pdf](https://web.tipatask.com/api/projects/2/files/77)\nExport it'), 'invoice.pdf');
  assert.equal(buildProjectChatTitle('[invoice.pdf](https://web.tipatask.com/api/projects/2/files/77) Export it'), 'invoice.pdf Export it');
  // Only images: the first image label that says something, else nothing.
  assert.equal(buildProjectChatTitle(screenshot), 'img');
  assert.equal(buildProjectChatTitle('![](u1)\n![ ](u2)\n![Billing   page.png](u3) ![img](u4)'), 'Billing page.png');
  assert.equal(buildProjectChatTitle('![](u1)'), '');
  // Brackets that are no link stay as they are.
  assert.equal(buildProjectChatTitle('A [b] (c) and [d] e'), 'A [b] (c) and [d] e');
});

test('(TPT9622) buildProjectChatTitle reads a long pasted document in linear time', () => {
  const started = Date.now();
  const title = buildProjectChatTitle(`Summarize this\n${'[a'.repeat(200000)}`);
  assert.equal(title, 'Summarize this');
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('project chat ids contain a positive project id and no task key', () => {
  assert.equal(isProjectChatId('projectChat:2'), true);
  assert.equal(projectIdFromChatId('projectChat:2'), '2');
  for (const id of ['projectChat:', 'projectChat:0', 'projectChat:abc', 'taskChat:TPT1', null]) {
    assert.equal(isProjectChatId(id), false);
    assert.equal(projectIdFromChatId(id), '');
  }
});

test('project seed carries bounded project-wide task context without a selected task', () => {
  const project = { id: '2', name: 'Tipatask', description: 'Project work' };
  const tasks = Array.from({ length: MAX_SEED_TASKS + 2 }, (_, i) => ({ id: `TPT${i + 1}`, title: `Task ${i + 1}`, status: 'pending', priority: 3, description: 'private long body' }));
  const seed = buildTaskChatSeed({ project, tasks });
  assert.match(seed, /This chat is about project Tipatask/);
  assert.match(seed, /TPT1/);
  assert.doesNotMatch(seed, /TPT52|private long body|Task Comments/);
  assert.match(seed, /Showing first 50 tasks/);
  assert.ok(seed.endsWith(DEFAULT_PROJECT_OPENING_MESSAGE));
});

test('project prompt keeps task tools and code-write fence without task inheritance', () => {
  for (const provider of ['claude', 'codex', 'pi']) {
    const prompt = buildTaskChatSystemPrompt({ provider, project: { id: '2', name: 'Tipatask' } });
    assert.match(prompt, /PROJECT CHAT/);
    assert.match(prompt, /No task is selected/);
    assert.match(prompt, /cannot change code or any file/);
    assert.match(prompt, /There is no task whose priority you can inherit/);
    assert.doesNotMatch(prompt, /update this task's description|same as this task unless told otherwise/);
    assert.doesNotMatch(prompt, /READ-ONLY PLANNER/);
    assert.doesNotMatch(prompt, /```json/);
  }
});

test('the seed carries the task JSON, its comments and the opening ask', () => {
  const seed = buildTaskChatSeed({
    task: TASK,
    comments: [comment(2, 'Second note'), comment(1, 'First note')],
    openingMessage: 'Why is this blocked?',
  });
  assert.match(seed, /This chat is about task TPT420/);
  assert.deepEqual(JSON.parse(seed.match(/```json\n([\s\S]*?)\n```/)[1]), TASK);
  assert.match(seed, /## Task Comments/);
  assert.ok(seed.indexOf('First note') < seed.indexOf('Second note'), 'comments read oldest first');
  assert.match(seed, /\*\*Anton \(/);
  assert.ok(seed.trimEnd().endsWith('Why is this blocked?'));
});

test('a task with no comments, or an unreadable comment list, still seeds', () => {
  for (const comments of [[], null, undefined, 'nope']) {
    const seed = buildTaskChatSeed({ task: TASK, comments });
    assert.match(seed, /## Task Comments\n\(none\)/);
    assert.ok(seed.endsWith(DEFAULT_OPENING_MESSAGE));
  }
});

test('the seed keeps the newest comments and truncates an oversized one', () => {
  const many = Array.from({ length: MAX_SEED_COMMENTS + 5 }, (_, i) => comment(i + 1, `note-${i + 1}-end`));
  many.push(comment(999, `${'x'.repeat(MAX_SEED_COMMENT_CHARS + 500)}TAIL_MARKER`));
  const seed = buildTaskChatSeed({ task: TASK, comments: many });
  assert.ok(!seed.includes('note-1-end'), 'the oldest comments drop out');
  assert.ok(seed.includes(`note-${MAX_SEED_COMMENTS + 5}-end`));
  assert.ok(!seed.includes('TAIL_MARKER'));
  assert.match(seed, /… \(comment truncated\)/);
});

for (const provider of ['claude', 'codex', 'pi']) {
  test(`${provider}: the system prompt states the task-only rule and never asks for planner JSON`, () => {
    const prompt = buildTaskChatSystemPrompt({ provider, task: TASK });
    assert.match(prompt, /Markdown link with its file name or path.*project-relative path/);
    assert.match(prompt, /\[check\.sql\]\(reports\/check\.sql#L209\)/);
    // (TPT9670) Cited code goes as a line range the file viewer highlights.
    assert.match(prompt, /end the destination with #L<start>-L<end> covering exactly the lines you cite/);
    assert.match(prompt, /\[check\.sql\]\(reports\/check\.sql#L209-L214\)/);
    assert.match(prompt, /TASK CHAT/);
    assert.match(prompt, /TPT420/);
    assert.match(prompt, /cannot change code or any file/);
    assert.match(prompt, /task chat cannot edit code/);
    assert.match(prompt, /Delete a task only on an explicit request/);
    // CLAUDE.md gates planner-only behaviour on this exact substring.
    assert.doesNotMatch(prompt, /READ-ONLY PLANNER/);
    assert.doesNotMatch(prompt, /```json/);
  });

  test(`${provider}: the system prompt carries the ask_user dialog contract`, () => {
    const prompt = buildTaskChatSystemPrompt({ provider, task: TASK });
    assert.match(prompt, /```ask_user\n/);
    assert.match(prompt, /"question"/);
    assert.match(prompt, /"options"/);
    assert.match(prompt, /"multi"/);
    assert.match(prompt, /no interactive question tool/);
  });
}

test('(TPT9670) a project chat asks for cited code as a line range too, on every provider', () => {
  for (const provider of ['claude', 'codex', 'pi']) {
    for (const piMcpBridge of [false, true]) {
      const prompt = buildTaskChatSystemPrompt({ provider, project: { id: 2, name: 'P' }, piMcpBridge });
      assert.match(prompt, /PROJECT CHAT/);
      assert.match(prompt, /#L<start>-L<end> covering exactly the lines you cite, which the file viewer highlights/, `${provider} bridge=${piMcpBridge}`);
      assert.match(prompt, /\[check\.sql\]\(reports\/check\.sql#L209-L214\); for a single line use #L<line>/, `${provider} bridge=${piMcpBridge}`);
    }
  }
});

test('each provider is told about the tools it actually has', () => {
  const claude = buildTaskChatSystemPrompt({ provider: 'claude', task: TASK });
  assert.match(claude, /`update_task`/);
  assert.match(claude, /`batch_grep_tags`/);
  assert.match(claude, /the `Read` tool/);
  assert.doesNotMatch(claude, /tipatask_api/);

  const codex = buildTaskChatSystemPrompt({ provider: 'codex', task: TASK });
  assert.match(codex, /`update_task`/);
  assert.match(codex, /sandbox is read-only/);

  const pi = buildTaskChatSystemPrompt({ provider: 'pi', task: TASK });
  assert.match(pi, /`tipatask_api`/);
  assert.match(pi, /PATCH \/tasks\/<KEY>/);
  assert.match(pi, /no shell and no curl/);
  assert.doesNotMatch(pi, /MCP/);
  assert.doesNotMatch(pi, /\$API_TOKEN|Bearer/, 'credentials never appear in the prompt');
});

test('pi with the MCP bridge is told the bridged tool names instead of the REST recipe', () => {
  const pi = buildTaskChatSystemPrompt({ provider: 'pi', task: TASK, piMcpBridge: true });
  for (const tool of ['tipatask__update_task', 'tipatask__create_task_comment', 'tipatask__get_tag_architecture', 'tipatask-local__batch_grep_tags']) {
    assert.ok(pi.includes(`\`${tool}\``), tool);
  }
  assert.match(pi, /inherits this task's sprint/);
  assert.doesNotMatch(pi, /tipatask_api|PATCH \/tasks/);
  assert.doesNotMatch(pi, /```json|READ-ONLY PLANNER/);
  assert.doesNotMatch(pi, /\$API_TOKEN|Bearer/);
  const project = buildTaskChatSystemPrompt({ provider: 'pi', project: { id: 2, name: 'P' }, piMcpBridge: true });
  assert.match(project, /deliberate `priority`/);
  assert.doesNotMatch(project, /inherits this task's sprint/);
  assert.equal(buildTaskChatSystemPrompt({ provider: 'claude', task: TASK, piMcpBridge: true }), buildTaskChatSystemPrompt({ provider: 'claude', task: TASK }),
    'the flag only changes Pi');
});

// (TPT9696) Each tool vocabulary's own calls for making an objective and a task under it.
const OBJECTIVE_MODES = [
  { provider: 'claude', piMcpBridge: false, create: '`create_task` with `is_objective: true`', child: '`create_task` with `parent_key` set to the objective\'s key', link: '`update_task` with `parent_key` set to the objective\'s key', convert: '`update_task` with `is_objective: true`' },
  { provider: 'codex', piMcpBridge: false, create: '`create_task` with `is_objective: true`', child: '`create_task` with `parent_key` set to the objective\'s key', link: '`update_task` with `parent_key` set to the objective\'s key', convert: '`update_task` with `is_objective: true`' },
  { provider: 'pi', piMcpBridge: true, create: '`tipatask__create_task` with `is_objective: true`', child: '`tipatask__create_task` with `parent_key` set to the objective\'s key', link: '`tipatask__update_task` with `parent_key` set to the objective\'s key', convert: '`tipatask__update_task` with `is_objective: true`' },
  { provider: 'pi', piMcpBridge: false, create: 'POST /tasks with "is_objective":true', child: 'POST /tasks with "parent_id" set to the objective\'s numeric id', link: 'PATCH /tasks/<the task\'s KEY> with {"parent_id":<the objective\'s numeric id>}', convert: 'PATCH /tasks/<this task\'s KEY> with {"is_objective":true}' },
];

test('(TPT9696) task and project chats put two or more related new tasks under one objective, on every provider', () => {
  for (const mode of OBJECTIVE_MODES) {
    for (const projectChat of [false, true]) {
      const label = `${mode.provider} bridge=${mode.piMcpBridge} project=${projectChat}`;
      const prompt = buildTaskChatSystemPrompt({ provider: mode.provider, piMcpBridge: mode.piMcpBridge, ...(projectChat ? { project: { id: 2, name: 'P' } } : { task: TASK }) });
      assert.match(prompt, /\nRelated tasks share one objective:\n/, label);
      assert.match(prompt, /Two or more new tasks that belong together — parts of one goal, steps that build on each other, or the parts of a split — all go under one objective, HUMAN tasks included\./, label);
      assert.match(prompt, /Reuse an objective that already holds this work instead of making another: one the user names/, label);
      assert.ok(prompt.includes(`Otherwise create the objective first: ${mode.create}, a title naming the shared goal`), label);
      assert.ok(prompt.includes(`Then create each task under it: ${mode.child}. A task that already exists goes under it with ${mode.link}.`), label);
      assert.match(prompt, /category CODING, no dependencies and the priority of its tasks \(the latest sprint when they differ\)/, label);
      assert.match(prompt, /Never create an objective for a single task or for tasks unrelated to each other, and never leave related new tasks without one unless the user says so/, label);
      if (projectChat) {
        // No task is selected: nothing of "this task" to reuse or split.
        assert.doesNotMatch(prompt, /parentKey|this task when it is an objective|split this task/, label);
      } else {
        assert.ok(prompt.includes('this task when it is an objective (`isObjective` in its JSON — key `id`, numeric id `dbId`)'), label);
        assert.ok(prompt.includes('the objective this task belongs to (key `parentKey`, numeric id `parentDbId`) when the new tasks continue its goal'), label);
        assert.ok(prompt.includes(`When the user asks to split this task, it becomes the objective of its parts: mark it with ${mode.convert}, then create the parts under it.`), label);
      }
      // A vocabulary names only the calls it has: keys for MCP tools, numeric ids for REST.
      if (mode.provider === 'pi' && !mode.piMcpBridge) assert.doesNotMatch(prompt, /parent_key|`create_task`|`update_task`/, label);
      else assert.doesNotMatch(prompt, /"parent_id"|"is_objective"|POST \/tasks/, label);
      assert.doesNotMatch(prompt, /READ-ONLY PLANNER|```json/, label);
    }
  }
});

test('objectiveCalls names each vocabulary\'s calls, the same ones the prompt and the objective check use', () => {
  const { objectiveCalls } = require('./task-chat');
  for (const mode of OBJECTIVE_MODES) {
    const { provider, piMcpBridge, ...calls } = mode;
    assert.deepEqual(objectiveCalls(provider, piMcpBridge), calls, `${provider} bridge=${piMcpBridge}`);
  }
  assert.deepEqual(objectiveCalls('codex', true), objectiveCalls('codex', false), 'the bridge flag only changes Pi');
});

test('(TPT9696) the Pi REST recipe makes an objective and links its tasks by numeric parent_id, and the tool passes those bodies on', () => {
  const { resolveTipataskRequest } = require('./providers/pi-ext/tipatask-request.cjs');
  for (const projectChat of [false, true]) {
    const prompt = buildTaskChatSystemPrompt({ provider: 'pi', ...(projectChat ? { project: { id: 2, name: 'P' } } : { task: TASK }) });
    assert.ok(prompt.includes('"category":"HUMAN" for a step only a person can do. Add "is_objective":true to create an objective, or "parent_id":<the objective\'s numeric id> to create a task under one.'));
    assert.ok(prompt.includes('parent_id is a number — the `id` of the objective\'s POST /tasks or GET /tasks/<KEY> response — never a task key.'));
    assert.match(prompt, /PATCH \/tasks\/<KEY> with any of \{[^}]*"parent_id","is_objective"[^}]*\}/);
  }
  // The request gate forwards what the recipe asks for unchanged: an objective, a HUMAN task under
  // it, and a split that marks an existing task as an objective.
  const env = { API_BASE_URL: 'https://api.example.test', API_PROJECT_ID: '2', API_TOKEN: 'secret-token' };
  const objective = { title: 'Launch the venue', description: 'Shared goal.', category: 'CODING', priority: 12, is_objective: true };
  const child = { title: 'Prepare the domain', description: 'Owner step.', category: 'HUMAN', priority: 12, parent_id: 40334 };
  for (const [method, p, body] of [['POST', '/tasks', objective], ['POST', '/tasks', child], ['PATCH', '/tasks/TPT420', { is_objective: true }]]) {
    const req = resolveTipataskRequest({ method, path: p, body }, env);
    assert.equal(req.ok, true, `${method} ${p}`);
    assert.deepEqual(JSON.parse(req.body), body);
  }
  // A body sent pre-serialized, as some models do, keeps parent_id a number.
  assert.equal(JSON.parse(resolveTipataskRequest({ method: 'POST', path: '/tasks', body: JSON.stringify(child) }, env).body).parent_id, 40334);
});

test('a project language directive leads the prompt; none leaves it untouched', () => {
  const plain = buildTaskChatSystemPrompt({ provider: 'claude', task: TASK });
  assert.ok(plain.startsWith('TASK CHAT'));
  const uk = buildTaskChatSystemPrompt({ provider: 'claude', task: TASK, langDirective: 'Communicate with the user in Ukrainian.' });
  assert.ok(uk.startsWith('Communicate with the user in Ukrainian.\n\nTASK CHAT'));
});

test('the codex fence permits task tools and forbids file writes', () => {
  assert.match(CODEX_TASK_CHAT_FENCE, /may call the tipatask MCP task/);
  assert.match(CODEX_TASK_CHAT_FENCE, /never modify, create or delete any file/);
});

test('task and project chat architecture examples match the advertised MCP schemas and read a discovered tag', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-chat-architecture-'));
  const tag = 'tt-schema-fixture';
  fs.mkdirSync(path.join(root, 'ai/architecture'), { recursive: true });
  fs.mkdirSync(path.join(root, '.tipatask'));
  fs.writeFileSync(path.join(root, '.tipatask/config.json'), '{}');
  fs.writeFileSync(path.join(root, `ai/architecture/${tag}.md`), '# Architecture fixture\n\n## Contract\nFixture content.\n');
  const client = new Client({ name: 'task-chat-architecture-test', version: '1.0.0' });
  t.after(async () => { await client.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const env = { ...process.env, TIPATASK_PROJECT_ROOT: root, TIPATASK_USER_DATA: root,
    TIPATASK_MCP_LOCAL_ONLY: '', OBJECTIVE_TIMING_ENABLED: 'false' };
  for (const key of Object.keys(env)) if (key.startsWith('API_')) delete env[key];
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.join(__dirname, '../mcp/server.js')], cwd: root, env, stderr: 'ignore' }));
  const { tools } = await client.listTools();
  const discovered = await client.callTool({ name: 'list_system_tags', arguments: {} });
  assert.ok(JSON.parse(discovered.content[0].text).some(row => row.tag === tag));
  for (const provider of ['claude', 'codex', 'pi']) {
    for (const scope of [{ task: TASK }, { project: { id: 2, name: 'P' } }]) {
      const prompt = buildTaskChatSystemPrompt({ provider, ...scope, piMcpBridge: true });
      assert.match(prompt, /exact returned `tag` by its description before looking up/);
      assert.match(prompt, /never `tag`/);
      assert.match(prompt, /Never invent a tag name or create a system tag just to make a read succeed/);
      const prefix = provider === 'pi' ? 'tipatask__' : '';
      for (const name of ['get_tag_architecture', 'get_tag_architectures']) {
        const line = prompt.split('\n').find(line => line.includes(`call \`${prefix}${name}\` with `));
        const args = JSON.parse(line.match(/with (\{.*?\})/)[1].replaceAll('<exact discovered tag>', tag));
        const schema = tools.find(tool => tool.name === name).inputSchema;
        for (const key of schema.required) assert.ok(Object.hasOwn(args, key), `${provider} ${name}: ${key}`);
        for (const key of Object.keys(args)) assert.ok(Object.hasOwn(schema.properties, key), `${provider} ${name}: ${key}`);
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true);
        assert.match(result.content[0].text, /Architecture fixture/);
      }
    }
  }
  const wrong = await client.callTool({ name: 'get_tag_architecture', arguments: { tag } }).catch(error => error);
  assert.ok(wrong.isError || /tag_name/.test(wrong.message), 'the reported tag alias does not satisfy the schema');
  const absent = await client.callTool({ name: 'get_tag_architecture', arguments: { tag_name: 'tt-missing-fixture' } });
  assert.equal(absent.isError, true);
  assert.equal(fs.existsSync(path.join(root, 'ai/architecture/tt-missing-fixture.md')), false);
});

test('project-chat probe rejects wrong arguments, invented tags, failed reads and missing discovery', () => {
  const { architectureChecks } = require('../../scripts/probe-task-chat');
  const context = { knownTag: 'tt-known', knownHeading: '# Known architecture', missingTag: 'tt-missing', registeredTags: ['tt-known'] };
  const frame = (id, tool, input = {}, status = 'done') => ({ type: 'task-chat-tool', tool: { id, server: 'tipatask', tool, input, status } });
  const discovery = frame('1', 'list_system_tags');
  const read = frame('2', 'get_tag_architecture', { tag_name: context.knownTag });
  const reply = 'Known architecture. tt-missing is not registered.';
  assert.deepEqual(architectureChecks([discovery, read], context, reply), { architecture: true, unknownTag: true });
  assert.equal(architectureChecks([
    frame('1', 'list_system_tags', {}, 'running'),
    frame('2', 'get_tag_architecture', { tag_name: context.knownTag }, 'running'),
    discovery, read,
  ], context, reply).architecture, true, 'Claude may aggregate results after streamed starts');
  for (const bad of [
    frame('2', 'get_tag_architecture', { tag: context.knownTag }),
    frame('2', 'get_tag_architecture', { tag_name: 'tt-invented' }),
    frame('2', 'get_tag_architecture', { tag_name: context.knownTag }, 'error'),
  ]) assert.deepEqual(architectureChecks([discovery, bad], context, reply), { architecture: false, unknownTag: false });
  assert.equal(architectureChecks([read], context, reply).architecture, false);
  assert.equal(architectureChecks([read, discovery], context, reply).architecture, false);
  assert.equal(architectureChecks([discovery, read], context, 'No document read.').architecture, false);
  assert.equal(architectureChecks([discovery, read, frame('3', 'create_system_tag', { tag_name: context.missingTag })], context, reply).unknownTag, false);
  assert.equal(architectureChecks([discovery, read, frame('3', 'get_tag_architectures', { tag_names: [context.missingTag] })], context, reply).unknownTag, false);
});
