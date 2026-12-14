import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { LOCALES } from './i18n.js';

// (TPT9536) Settings ▸ General ▸ Identity and appearance end to end on the real client modules:
// task-board.js, which wires the Theme select once and saves a pick through setTheme(), with
// desktop-project-profile.js and project-profile.js, which move that row between Brand colors and
// Project logo on every repaint. Bundled together in happy-dom over the real Settings markup from
// template.html, in browser mode: the profile read, the project settings read and the theme save
// all go over the fetch double below.
const html = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
const modalMarkup = html.slice(html.indexOf('<div id="settings-modal"'), html.indexOf('<!-- (C1388)'));
const en = LOCALES.en;

const scratch = mkdtempSync(join(tmpdir(), 'tt-theme-identity-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let bundled = null;
let renderers = 0;

function bundle() {
  bundled ??= build({
    stdin: { contents: `export * as board from './src/client/task-board.js';
      export * as i18n from './src/client/i18n.js';`, resolveDir: fileURLToPath(new URL('../../', import.meta.url)) },
    bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
    plugins: [{ name: 'terminal-double', setup(b) {
      b.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, args => ({ path: args.path, namespace: 'terminal-double' }));
      b.onLoad({ filter: /.*/, namespace: 'terminal-double' }, () => ({ contents: `
        export class FitAddon { fit() {} }
        export class Terminal { loadAddon() {} open() {} dispose() {} }` }));
    } }],
  }).then((result) => {
    const file = join(scratch, 'client.mjs');
    writeFileSync(file, result.outputFiles[0].contents);
    return pathToFileURL(file).href;
  });
  return bundled;
}

const project = (overrides = {}) => ({
  scheme: 'paper',
  refuse: null,
  patches: [],
  profile: {
    context: 'ctx', name: 'Demartini Group', editable: true, policyEditable: false, projectPresets: ['software'], logo: null,
    identity: { display_initials: null, initials: 'DG', brand_colors: ['#1F2F5C'], brand_color: '#1F2F5C', logo_url: null },
    policy: { company: null, rules: {}, owner_rules: {}, company_rules: {} },
  },
  ...overrides,
});

// Browser mode (no window.electronAPI): every project read and write goes over fetch.
function fetchDouble(store) {
  return async (url, opts = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    const method = (opts.method || 'GET').toUpperCase();
    const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(body) });
    if (path === '/api/project/profile' && method === 'GET') return reply(store.profile);
    if (path === '/api/project/settings' && method === 'GET') {
      return reply({ colorScheme: store.scheme, brandColors: store.profile.identity.brand_colors, language: 'en' });
    }
    if (path === '/api/project' && method === 'PATCH') {
      const body = JSON.parse(opts.body);
      store.patches.push(body);
      if (store.refuse) return reply({ error: store.refuse }, 403);
      if (body.color_scheme) store.scheme = body.color_scheme;
      return reply({ project: body });
    }
    if (path === '/api/project-config' && method === 'GET') return reply({ projectPath: '/project', config: { API_PROJECT_ID: '2' } });
    return reply({});
  };
}

async function until(check, what) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

async function withSettings(store, run) {
  const href = await bundle();
  const window = new Window({ url: 'http://localhost:4455/' });
  const globals = new Map();
  function install(key, value) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver',
    'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator']) install(key, window[key]);
  install('window', window); install('self', window);
  install('requestAnimationFrame', window.requestAnimationFrame.bind(window));
  install('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
  install('WebSocket', class { static OPEN = 1; send() {} close() {} });
  install('fetch', fetchDouble(store));
  try {
    const api = await import(`${href}?renderer=${++renderers}`);
    const doc = window.document;
    const root = doc.documentElement;
    doc.body.innerHTML = modalMarkup;
    api.board.initSettingsModal(); // the boot path: wires the Theme select and applies the project theme
    await until(() => root.getAttribute('data-theme') === store.scheme, 'the boot theme');
    await settle();
    const select = () => doc.getElementById('settings-theme-select');
    const themeRow = () => doc.getElementById('settings-theme-row');
    // openSettingsModal() repaints the identity rows from a fresh profile read and then applies
    // the project theme once more; data-theme is cleared first so the wait sees this open's paint.
    async function open() {
      root.removeAttribute('data-theme');
      api.board.openSettingsModal();
      await until(() => !doc.getElementById('settings-profile-section').hidden && root.getAttribute('data-theme') === store.scheme,
        'Settings populated');
      await settle();
    }
    function pick(value) {
      const el = select();
      el.value = value;
      el.dispatchEvent(new window.Event('change', { bubbles: true }));
    }
    await run({ ...api, window, doc, root, select, themeRow, open, pick });
    await settle(); // let the other tab populators settle
  } finally {
    await window.happyDOM.abort();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

test('Identity and appearance holds the one Theme select, between Brand colors and Project logo; Language opens the pane above it', async () => {
  await withSettings(project(), async ({ doc, select, themeRow, open }) => {
    await open();
    assert.equal(doc.querySelectorAll('#settings-theme-select').length, 1, 'one theme control in the window');
    const group = themeRow().parentElement;
    assert.equal(group.classList.contains('project-identity-group'), true);
    assert.deepEqual([...group.children].map(row => row.dataset.field || row.id), ['color', 'settings-theme-row', 'logo']);
    assert.ok(group.closest('#settings-profile-section'));
    assert.equal(doc.getElementById('settings-profile-title').textContent, en['settings.sectionIdentity']);
    assert.equal(doc.getElementById('settings-theme-label').textContent, en['settings.theme']);
    assert.equal(doc.getElementById('settings-theme-label').getAttribute('for'), 'settings-theme-select');
    assert.equal(doc.getElementById('settings-theme-hint').textContent, en['settings.themeHint']);
    assert.equal(select().getAttribute('aria-describedby'), 'settings-theme-hint');
    assert.equal(select().value, 'paper', 'the select shows the project theme');

    // (TPT9559) Language and the policy row are the tab's own rows, under the pane's hidden title.
    const language = doc.getElementById('settings-language-row').closest('section');
    assert.equal(language.id, 'settings-general-section');
    assert.equal(doc.getElementById('settings-general-title').textContent, en['settings.tabGeneral']);
    assert.equal(language.querySelector('#settings-theme-select'), null, 'no theme control in the first section');
    assert.deepEqual([...language.querySelectorAll('.settings-row')].map(row => row.id), ['settings-language-row', 'settings-policy-row']);
    assert.equal(language.compareDocumentPosition(group) & 4, 4, 'the identity group comes after it');
  });
});

test('a pick from the moved Theme select repaints the window at once and saves color_scheme, also after Settings repaints', async () => {
  const store = project();
  await withSettings(store, async ({ board, root, select, themeRow, open, pick }) => {
    await open();
    const el = select();
    pick('ink');
    assert.equal(root.getAttribute('data-theme'), 'ink', 'painted before the save answers');
    assert.equal(root.classList.contains('theme-dark'), true);
    await until(() => store.patches.length === 1 && !el.disabled, 'the save');
    assert.deepEqual(store.patches, [{ color_scheme: 'ink' }], 'one PATCH carrying only the theme, no Save click');

    board.closeSettingsModal();
    await open(); // the identity rows are rebuilt from a fresh profile read
    assert.equal(select() === el, true, 'the same wired select after the repaint');
    assert.equal(themeRow().parentElement.classList.contains('project-identity-group'), true);
    assert.equal(select().value, 'ink', 'the reopened select shows the saved theme');
    pick('paper');
    assert.equal(root.getAttribute('data-theme'), 'paper');
    assert.equal(root.classList.contains('theme-dark'), false);
    await until(() => store.patches.length === 2 && !el.disabled, 'the second save');
    assert.deepEqual(store.patches[1], { color_scheme: 'paper' });
  });
});

test('a refused theme save puts the previous theme back on the window and in the select', async () => {
  const store = project({ scheme: 'ink', refuse: 'forbidden' });
  await withSettings(store, async ({ doc, root, select, open, pick }) => {
    await open();
    pick('mocha');
    assert.equal(root.getAttribute('data-theme'), 'mocha');
    await until(() => root.getAttribute('data-theme') === 'ink' && !select().disabled, 'the revert');
    assert.equal(select().value, 'ink');
    assert.equal(root.classList.contains('theme-dark'), true);
    assert.deepEqual(store.patches, [{ color_scheme: 'mocha' }]);
    const message = en['settings.themeSaveFailed'].replace('{msg}', 'forbidden');
    await until(() => doc.body.textContent.includes(message), 'the failure toast');
  });
});

test('a company theme rule leaves the moved Theme row unchangeable', async () => {
  const store = project({ scheme: 'ink' });
  store.profile.policy = { company: { name: 'Atlas' }, rules: { color_scheme: { value: 'ink', source: 'company' } }, owner_rules: {}, company_rules: { color_scheme: 'ink' } };
  await withSettings(store, async ({ doc, themeRow, open }) => {
    await open();
    const row = themeRow();
    assert.equal(row.parentElement.classList.contains('project-identity-group'), true);
    assert.equal(row.querySelector('.settings-row-control').inert, true);
    assert.match(row.querySelector('[data-policy-source]').textContent, /Atlas/);
    assert.equal(doc.querySelectorAll('#settings-theme-select').length, 1);
  });
});
