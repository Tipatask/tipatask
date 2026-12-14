'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// writeProjectConfig() routes API_TOKEN into the account store under TIPATASK_USER_DATA.
// Own user-data root: the test runner's shared one is rewritten concurrently by other files.
process.env.TIPATASK_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-safe-http-data-'));
test.after(() => fs.rmSync(process.env.TIPATASK_USER_DATA, { recursive: true, force: true }));
const { createHttpHandler } = require('./ws-handlers');
const { writeProjectConfig, readProjectConfig, readPiEntries, readVoiceSettings } = require('./project-config');
const piKeyOf = (root) => readPiEntries(readProjectConfig(root))[0]?.apiKey;
const configText = (root) => fs.readFileSync(path.join(root, '.tipatask', 'config.json'), 'utf8');

function req(method, url, root, payload) {
  const request = { method, url, headers: { 'x-tipatask-project': root } };
  request[Symbol.asyncIterator] = async function* () { if (payload) yield JSON.stringify(payload); };
  return request;
}
function response() {
  return { status: 0, body: '', writeHead(code) { this.status = code; }, end(body) { this.body = body || ''; } };
}

test('browser settings routes return no stored secret and resolve saves within project', async (t) => {
  const roots = [1, 2].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'tt-safe-http-')));
  t.after(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));
  for (const [i, root] of roots.entries()) {
    writeProjectConfig(root, {
      API_BASE_URL: `https://server-${i}.test`, API_TOKEN: `sentinel-token-${i}`, ASSEMBLYAI_API_KEY: `sentinel-voice-${i}`,
      PI_MODELS: [{ model: 'm1', apiKey: `sentinel-pi-${i}` }],
      TASK_AGENT: 'pi', AVAILABLE_AGENTS: 'pi', API_PROJECT_ID: String(i + 1),
    });
  }
  const handler = createHttpHandler(new Map(), () => ({}), {});
  let relaySyncs = 0;
  const { terminalEvents } = require('./device-relay');
  const onConfig = () => { relaySyncs++; };
  terminalEvents.on('config', onConfig);
  t.after(() => terminalEvents.off('config', onConfig));
  const call = async (method, url, root, body) => {
    const res = response();
    await handler(req(method, url, root, body), res);
    return { status: res.status, data: JSON.parse(res.body) };
  };
  const project = await call('GET', '/api/project-config', roots[0]);
  const agents = await call('GET', '/api/agents-config', roots[0]);
  assert.equal(project.status, 200);
  assert.equal(agents.status, 200);
  for (const reply of [project.data, agents.data]) {
    for (const secret of ['sentinel-token-0', 'sentinel-voice-0', 'sentinel-pi-0']) {
      assert.equal(JSON.stringify(reply).includes(secret), false, `${secret} leaked from HTTP read`);
    }
  }
  assert.equal(agents.data.selection.piModels[0].hasApiKey, true);
  const saved = await call('POST', '/api/project-config', roots[0], project.data.config);
  assert.equal(saved.status, 200);
  assert.equal(JSON.stringify(saved.data).includes('sentinel-pi-0'), false);
  assert.equal(piKeyOf(roots[0]), 'sentinel-pi-0');
  assert.equal(piKeyOf(roots[1]), 'sentinel-pi-1');
  const replaced = await call('POST', '/api/project-config', roots[0], {
    PI_MODELS: [{ model: 'm1', apiKeyAction: 'replace', apiKey: 'replacement-pi' }],
  });
  assert.equal(replaced.status, 200);
  assert.equal(piKeyOf(roots[0]), 'replacement-pi');
  // (TPT9585) A browser save keeps the key in the project key store, never in config.json.
  assert.equal(/replacement-pi|sentinel-|apiKey/.test(configText(roots[0])), false);
  const removed = await call('POST', '/api/project-config', roots[0], { PI_MODELS: [] });
  assert.equal(removed.status, 200);
  assert.deepEqual(readProjectConfig(roots[0]).PI_MODELS, []);
  assert.equal(piKeyOf(roots[1]), 'sentinel-pi-1');
  const cleared = await call('POST', '/api/project-config', roots[0], { assemblyaiKey: { action: 'clear' } });
  assert.equal(cleared.status, 200);
  assert.equal(readVoiceSettings(roots[0]).assemblyaiApiKey, null);
  assert.equal(readVoiceSettings(roots[1]).assemblyaiApiKey, 'sentinel-voice-1');
  assert.equal(/sentinel-|ASSEMBLYAI_API_KEY/.test(configText(roots[1])), false);
  for (const enabled of [true, false, 'true']) {
    const remote = await call('POST', '/api/project-config', roots[0], { REMOTE_CONTROL_ENABLED: enabled });
    assert.equal(remote.status, 403);
    assert.match(remote.data.error, /local desktop consent/);
    assert.equal(readProjectConfig(roots[0]).REMOTE_CONTROL_ENABLED, undefined);
  }
  assert.equal(relaySyncs, 0);
  assert.equal((await call('GET', '/api/project-config', roots[0])).data.remoteControl.available, false);
});
