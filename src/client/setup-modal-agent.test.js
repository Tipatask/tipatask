import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT678) setup-modal.js's Agent step (open existing folder / re-authenticate) driven in happy-dom
// with the real module: with every agent unchecked there is no Default, so Next answers
// "Select a default agent." and stays; Confirm saves exactly the agents picked, never a 'claude'
// fallback. Same bundling harness as project-creation-wizard-locked.test.js; electronAPI is
// stubbed per test.
async function withModal(electronAPI, run) {
  const window = new Window({ url: 'http://localhost:4455/' });
  const scratch = mkdtempSync(join(tmpdir(), 'tt-setup-modal-agent-'));
  const globals = new Map();
  function install(key, value) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver',
    'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  window.electronAPI = electronAPI;
  install('window', window); install('self', window);
  install('requestAnimationFrame', window.requestAnimationFrame.bind(window));
  install('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
  install('fetch', async () => ({ ok: true, status: 200, json: async () => ([]) }));
  try {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const result = await build({
      stdin: { contents: `export * as modal from './src/client/setup-modal.js';`, resolveDir: root },
      bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
    });
    const bundle = join(scratch, 'setup-modal.mjs');
    writeFileSync(bundle, result.outputFiles[0].contents);
    const { modal } = await import(pathToFileURL(bundle).href);
    const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
    try { await run({ modal, flush }); } finally { modal.close(); }
  } finally {
    await window.happyDOM.abort();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

const overlay = () => document.querySelector('.setup-modal');
const $ = (sel) => overlay().querySelector(sel);

const AGENTS = [
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'codex', label: 'Codex', available: true },
  { id: 'pi', label: 'Pi', available: false, reason: 'pi not found' },
];

function toggle(id, checked) {
  const cb = $(`.sma-cb[data-id="${id}"]`);
  cb.checked = checked;
  cb.dispatchEvent(new Event('change', { bubbles: true }));
}

function summaryAgent() {
  const row = [...overlay().querySelectorAll('.setup-modal-summary tr')]
    .find((tr) => tr.querySelector('.setup-modal-summary-key')?.textContent === 'Agent');
  return row?.querySelector('.setup-modal-summary-val').textContent;
}

// Uncheck every agent → blocked Next with the message; re-check Codex → it is the Default, the
// message clears and Next reaches Confirm showing Codex.
function assertEmptyDefaultBlocked() {
  toggle('claude', false);
  toggle('codex', false);
  assert.equal($('#setup-next-btn').disabled, false, 'Next stays enabled');
  $('#setup-next-btn').click();
  assert.equal($('#setup-agent-msg').textContent, 'Select a default agent.', 'nothing enabled: Next answers and stays');
  assert.ok($('#setup-agent-select'), 'still on the Agent step');

  toggle('codex', true);
  assert.equal($('.sma-radio[data-id="codex"]').checked, true, 'Codex took the empty Default');
  assert.equal($('#setup-agent-msg').textContent, '', 'the edit cleared the message');
  $('#setup-next-btn').click();
  assert.equal($('#setup-agent-select'), null, 'left the Agent step');
  assert.equal(summaryAgent(), 'Codex', 'Confirm shows Codex');
}

test('open existing: no agent enabled blocks Next; Confirm saves only the re-checked agent', async () => {
  const saved = [];
  const electronAPI = {
    setupStoredAccount: async () => ({ token: 'tok', user: { email: 'a@b.c' } }),
    setupProjectProfile: async () => ({ policy: { rules: {} } }),
    setupListProjects: async () => [{ id: 7, name: 'Proj' }],
    setupGetDeviceName: async () => 'Mac',
    setupGetAvailableAgents: async () => AGENTS,
    setupExchangeProjectToken: async () => 'scoped', // marks the Electron save branch
    openExistingProject: async (detail) => { saved.push(detail); return { ok: true }; },
  };
  await withModal(electronAPI, async ({ modal, flush }) => {
    modal.open({ projectPath: '/tmp/p' });
    await flush();
    $('.setup-modal-project-card[data-id="7"]').click();
    $('#setup-next-btn').click();
    await flush(); // policy and identity
    $('#setup-next-btn').click();
    await flush(); // device-name prefill
    $('#setup-next-btn').click();
    await flush(); // agent detection
    assert.ok($('#setup-agent-select .sma-cb[data-id="codex"]'), 'on the Agent step');

    assertEmptyDefaultBlocked();

    $('#setup-confirm-btn').click();
    await flush(400); // save + the 300ms close hand-off
    assert.equal(saved.length, 1);
    assert.equal(saved[0].taskAgent, 'codex');
    assert.deepEqual(saved[0].availableAgents, ['codex'], 'no invented claude');
  });
});

test('re-authenticate: no agent enabled blocks Next; Confirm saves only the re-checked agent', async () => {
  const saved = [];
  const electronAPI = {
    setupAuthWeb: async () => ({ token: 'tok', user: { email: 'a@b.c' } }),
    setupProjectProfile: async () => ({ policy: { rules: {} } }),
    setupListProjects: async () => [{ id: 7, name: 'Proj' }],
    setupGetAvailableAgents: async () => AGENTS,
    setupExchangeProjectToken: async () => 'scoped',
    api: { auth: { reauthSave: async (cfg) => { saved.push(cfg); return { ok: true }; } } },
  };
  await withModal(electronAPI, async ({ modal, flush }) => {
    modal.openReauth({
      projectPath: '/tmp/p',
      existingConfig: { API_PROJECT_ID: '7', projectName: 'Proj', TASK_AGENT: 'claude', AVAILABLE_AGENTS: 'claude,codex' },
    });
    await flush();
    $('#setup-signin-btn').click();
    await flush(500); // sign-in hands off to the known project’s policy
    $('#setup-next-btn').click();
    await flush(); // agent detection
    assert.ok($('#setup-agent-select .sma-cb[data-id="codex"]'), 'on the Agent step');

    assertEmptyDefaultBlocked();

    $('#setup-confirm-btn').click();
    await flush(400); // save + the 300ms close hand-off
    assert.equal(saved.length, 1);
    assert.equal(saved[0].TASK_AGENT, 'codex');
    assert.equal(saved[0].AVAILABLE_AGENTS, 'codex', 'the old claude entry is not carried over');
  });
});

test('browser sign-in accepts only the opened popup on the configured API origin', async () => {
  await withModal(undefined, async ({ modal }) => {
    const apiOrigin = 'https://api.example.test';
    const popup = { closed: false };
    let login;
    window.open = url => { login = new URL(url); return popup; };
    modal.openReauth({
      projectPath: '/tmp/p',
      existingConfig: { API_BASE_URL: apiOrigin + '/base', API_PROJECT_ID: '7' },
    });
    $('#setup-signin-btn').click();
    assert.equal(login.origin, apiOrigin);
    assert.equal(login.searchParams.get('opener_origin'), window.location.origin);
    assert.equal(login.searchParams.get('project_id'), '7');

    function deliver(origin, source, token) {
      window.dispatchEvent(new window.MessageEvent('message', {
        origin, source, data: { type: 'tipatask-reauth-done', token },
      }));
    }
    const authorizations = [];
    globalThis.fetch = async (_url, options) => {
      authorizations.push(options.headers.Authorization);
      return { ok: true, json: async () => [] };
    };
    deliver('https://other.example.test', popup, 'wrong-origin');
    deliver(apiOrigin, window, 'wrong-window');
    deliver(apiOrigin, popup, 'accepted');
    await Promise.resolve();
    assert.deepEqual(authorizations, ['Bearer accepted']);
  });
});

test('browser sign-in of an account with two-factor sign-in on says why it cannot finish here', async () => {
  await withModal(undefined, async ({ modal, flush }) => {
    const apiOrigin = 'https://api.example.test';
    const popup = { closed: false };
    window.open = () => popup;
    modal.openReauth({
      projectPath: '/tmp/p',
      existingConfig: { API_BASE_URL: apiOrigin + '/base', API_PROJECT_ID: '7' },
    });
    $('#setup-signin-btn').click();
    const requests = [];
    globalThis.fetch = async url => { requests.push(url); return { ok: true, json: async () => [] }; };
    window.dispatchEvent(new window.MessageEvent('message', {
      origin: apiOrigin,
      source: popup,
      data: { type: 'tipatask-reauth-done', requires_2fa: true, error: 'This account uses two-factor sign-in.' },
    }));
    await flush();
    assert.match($('.setup-modal-msg--error').textContent, /two-factor sign-in, and this sign-in window cannot ask for the code/);
    assert.deepEqual(requests, [], 'nothing is signed in');
    assert.equal($('#setup-signin-btn').disabled, false, 'the sign-in can be tried again');
  });
});

test('first setup discards a late profile response after the user changes project', async () => {
  let finishFirst;
  const firstRead = new Promise(resolve => { finishFirst = resolve; });
  const api = {
    setupStoredAccount: async () => ({ token: 'tok', user: { email: 'member@example.test' } }),
    setupListProjects: async () => [{ id: 1, name: 'Studio' }, { id: 2, name: 'Lab' }],
    setupProjectProfile: (_base, _token, id) => id === 1 ? firstRead : Promise.resolve({
      policy: { rules: { language: { value: 'en', source: 'owner' } } },
      identity: { display_initials: 'LB', brand_color: '#114477' },
    }),
    setupGetDeviceName: async () => 'Laptop',
    setupGetAvailableAgents: async () => AGENTS,
  };
  await withModal(api, async ({ modal, flush }) => {
    modal.open({ projectPath: '/tmp/profile' });
    await flush();
    $('[data-id="1"]').click();
    $('#setup-next-btn').click();
    assert.equal($('#setup-next-btn').disabled, true);
    $('#setup-back-btn').click();
    await flush();
    $('[data-id="2"]').click();
    $('#setup-next-btn').click();
    await flush();
    finishFirst({ identity: { display_initials: 'OLD' }, policy: { rules: {} } });
    await flush();
    assert.equal($('.project-monogram').textContent, 'LB');
    assert.equal($('[data-initials]'), null, 'linking an existing project is read-only');
    assert.match($('.project-rules').textContent, /Project owner/);
    $('#setup-next-btn').click();
    await flush();
    $('#setup-next-btn').click();
    await flush();
    $('#setup-next-btn').click();
    assert.equal($('.setup-modal-summary .project-monogram').textContent, 'LB');
    assert.doesNotMatch(overlay().textContent, /OLD|Studio/);
  });
});
