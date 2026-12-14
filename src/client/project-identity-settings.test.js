import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';

// (TPT9409) Settings ▸ General ▸ Project identity and Policy, driven in happy-dom with the real
// modules (project-profile.js, desktop-project-profile.js, project-policy-modal.js) bundled with
// esbuild — the dialog-focus.test.js harness. The Settings markup is the real #settings-modal
// slice of template.html; window.electronAPI.api.project is stubbed per test.
const html = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
const LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XWQAAAABJRU5ErkJggg==';

async function withSettings(project, run) {
  const window = new Window({ url: 'http://localhost:4455/' });
  const scratch = mkdtempSync(join(tmpdir(), 'tt-identity-settings-'));
  const globals = new Map();
  function install(key, value) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  for (const key of ['document', 'location', 'HTMLElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver',
    'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'navigator', 'FileReader', 'File']) install(key, window[key]);
  // happy-dom supplies FileReader, but has no image decoder.
  install('Image', class { naturalWidth = 1; naturalHeight = 1; async decode() {} });
  window.electronAPI = { api: { project } };
  install('window', window); install('self', window);
  install('requestAnimationFrame', window.requestAnimationFrame.bind(window));
  install('cancelAnimationFrame', window.cancelAnimationFrame.bind(window));
  install('fetch', async () => { throw new Error('Settings reads the project over IPC'); });
  try {
    const start = html.indexOf('<div id="settings-modal"');
    const end = html.indexOf('<!-- (C1388)');
    assert.ok(start >= 0 && end > start, '#settings-modal markup not found in template.html');
    document.body.innerHTML = html.slice(start, end);
    document.getElementById('settings-modal').classList.add('open');
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const result = await build({
      stdin: {
        contents: `export * as profile from './src/client/desktop-project-profile.js';
          export * as identity from './src/client/project-profile.js';
          export * as policy from './src/client/project-policy-modal.js';
          export * as presets from './src/client/work-presets.js';
          export { setLocale, t } from './src/client/i18n.js';`,
        resolveDir: root,
      },
      bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' },
    });
    const bundle = join(scratch, 'identity.mjs');
    writeFileSync(bundle, result.outputFiles[0].contents);
    const mod = await import(pathToFileURL(bundle).href);
    const flush = () => new Promise(resolve => setTimeout(resolve, 20));
    try { await run({ ...mod, flush }); } finally { mod.policy.closeProjectPolicyModal(); }
  } finally {
    await window.happyDOM.abort();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

function profileStub(overrides = {}) {
  const calls = { update: [], savePolicy: [], profile: 0 };
  let current = {
    context: 'ctx', name: 'Demartini Group', editable: true, policyEditable: false, logo: null,
    identity: { display_initials: null, initials: 'DG', brand_color: null, logo_url: null },
    policy: { company: null, rules: {}, owner_rules: {}, company_rules: {} },
    ...overrides,
  };
  const project = {
    calls,
    set(next) { current = { ...current, ...next }; },
    async profile() { calls.profile++; return structuredClone(current); },
    async update(fields, context) { calls.update.push({ fields, context }); return { identity: current.identity }; },
    async savePolicy(rules, base, context) { calls.savePolicy.push({ rules, base, context }); return { policy: current.policy }; },
  };
  return project;
}

const $ = selector => document.querySelector(selector);
const rowFields = () => [...document.querySelectorAll('#settings-project-profile .project-identity-row')].map(row => row.dataset.field);
const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
// The editor re-renders on every add/remove: always pick the current "Add a rule…" select.
const addRule = (dialog, field) => {
  const add = dialog.querySelector('[data-add]');
  add.value = field;
  add.dispatchEvent(new Event('change', { bubbles: true }));
};

test('work presets show all eight domains and save the project-bound selection in every locale', async () => {
  const project = profileStub({ projectPresets: ['science'] });
  let refuse = true;
  project.update = async (fields, context) => {
    assert.equal(context, 'ctx');
    if (refuse) throw new Error('offline');
    project.set(fields);
    return { project: fields };
  };
  await withSettings(project, async ({ profile, presets, setLocale, t }) => {
    for (const locale of ['en', 'uk', 'zh', 'es']) {
      setLocale(locale);
      project.set({ projectPresets: ['science'] });
      await profile.refreshDesktopProfile(true);
      const group = $('#settings-presets-options');
      // (TPT9540) The create wizard's work-domain cards on its grid, across a stacked row: the
      // shared picker with Settings' own caption ids, each card captioned with its description.
      assert.ok(group.classList.contains('wizard-work-grid'), 'the wizard step grid');
      assert.ok($('#settings-presets-row').classList.contains('settings-row--stacked'), 'the hint above the cards');
      const shared = document.createElement('div');
      shared.innerHTML = presets.workPresetCardsHtml({ selected: ['science'], idPrefix: 'settings-presets' });
      assert.equal(group.innerHTML, shared.innerHTML, 'the shared work-domain picker');
      assert.deepEqual([...group.querySelectorAll('.wizard-work-card > .wizard-work-desc')].map(el => el.textContent),
        presets.WORK_PRESETS.map(id => t('wizard.workDesc.' + id)));
      const inputs = [...group.querySelectorAll('input')];
      const selected = () => inputs.filter(input => input.checked).map(input => input.value);
      assert.deepEqual(inputs.map(input => input.value), ['software', 'science', 'marketing', 'sales', 'finance', 'health', 'home', 'personal-growth']);
      assert.doesNotMatch($('#settings-presets-row').textContent, /settings\.presets|wizard\.work|btn\.save/);
      assert.deepEqual(selected(), ['science']);
      const save = $('#settings-presets-save');
      inputs[1].click();
      assert.equal(save.disabled, true);
      inputs[0].click();
      assert.equal(save.disabled, false);
      refuse = true;
      await save.onclick();
      assert.equal($('#settings-presets-message').textContent, t('settings.presetsSaveFailed', { msg: 'offline' }));
      assert.match($('#settings-presets-message').textContent, /offline/);
      assert.equal(save.disabled, false);
      refuse = false;
      await save.onclick();
      assert.equal($('#settings-presets-message').textContent, t('profile.saved'));
      assert.equal(save.disabled, true);
      await profile.refreshDesktopProfile(true);
      assert.deepEqual([...group.querySelectorAll('input:checked')].map(input => input.value), ['software']);
    }
    project.set({ editable: false });
    await profile.refreshDesktopProfile(true);
    assert.ok([...$('#settings-presets-options').querySelectorAll('input')].every(input => input.disabled));
    assert.equal($('#settings-presets-options').querySelectorAll('.wizard-work-card').length, 8, 'a read-only member sees the cards');
    assert.deepEqual([...$('#settings-presets-options').querySelectorAll('input:checked')].map(input => input.value), ['software'],
      'and which domains are selected');
    assert.equal($('#settings-presets-save').hidden, true);
  });
});

// (TPT9539) Presets is a tab of its own: its one section shows with the row once the profile
// read settles with a profile, never as a title over an empty pane, and a failed read says so
// in the pane (the identity section on General shows the same failure).
test('the Presets tab: its section shows with the row once the read settles; a failed read leaves a notice in the pane', async () => {
  const project = profileStub({ projectPresets: ['software'] });
  await withSettings(project, async ({ profile, t }) => {
    const section = $('#settings-presets-section');
    const row = $('#settings-presets-row');
    const notice = $('#settings-presets-load-msg');
    assert.ok(section.closest('.modal-tab-panel[data-tab="presets"]'), 'the section is on the Presets tab');
    assert.ok(notice.parentElement === section.parentElement, 'the notice is a pane-level message');
    const read = project.profile;

    project.profile = () => new Promise(() => {}); // a read that never settles
    profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, true, 'pending: no section title over an empty pane');
    assert.equal(row.hidden, true);
    assert.equal(notice.hidden, true);

    project.profile = read;
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, false);
    assert.equal(row.hidden, false);
    assert.equal(notice.hidden, true);
    assert.equal($('#settings-presets-label').textContent, t('settings.presets'));

    project.profile = async () => { throw new Error('API 502: down'); };
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, true, 'a failed read: no rows to show');
    assert.equal(notice.hidden, false);
    assert.equal(notice.textContent, t('profile.loadFailed', { msg: 'API 502: down' }));
    assert.equal($('#settings-profile-msg').textContent, notice.textContent, 'the same failure as on General');

    project.profile = async () => null; // no project bound to this window
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, true);
    assert.equal(notice.hidden, true);

    project.profile = read;
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, false);
    assert.equal(notice.hidden, true, 'a later read clears the failure');
  });
});

// (TPT9558) What a sighted member reads in a pane, in order: the text of each drawn element (not
// [hidden], not a visually hidden section title), the work-domain cards and each button as one
// entry apiece.
function drawnReading(root) {
  const out = [];
  for (const el of root.children) {
    if (el.hidden || el.classList.contains('settings-section-title--visually-hidden')) continue;
    if (el.classList.contains('wizard-work-grid')) out.push(`cards ×${el.querySelectorAll('.wizard-work-card').length}`);
    else if (el.matches('button')) out.push(`button: ${el.textContent}`);
    else if (el.children.length) out.push(...drawnReading(el));
    else if (el.textContent.trim()) out.push(el.textContent.trim());
  }
  return out;
}

// (TPT9558) The Presets pane names its one thing once, on the tab: it draws the hint, the cards
// and Save. A member who cannot save reads a hint that asks for nothing, over read-only cards and
// no Save; a failed read draws only its notice. The section title and the row label are not drawn,
// yet stay for assistive tech: a heading, and the card group's name.
test('the Presets pane reads hint, cards, Save under no repeated title — read-only and failed reads included', async () => {
  const project = profileStub({ projectPresets: ['software'] });
  await withSettings(project, async ({ profile, t, setLocale }) => {
    const pane = $('.modal-tab-panel[data-tab="presets"]');
    for (const locale of ['en', 'uk', 'zh', 'es']) {
      setLocale(locale);
      project.set({ editable: true });
      await profile.refreshDesktopProfile(true);
      assert.deepEqual(drawnReading(pane), [t('settings.presetsHint'), 'cards ×8', `button: ${t('btn.save')}`], `${locale}: editable`);
      assert.equal($('#settings-presets-label').textContent, t('settings.presets'), `${locale}: the hidden label still names the card group`);

      project.set({ editable: false });
      await profile.refreshDesktopProfile(true);
      assert.deepEqual(drawnReading(pane), [t('settings.presetsHintReadOnly'), 'cards ×8'], `${locale}: read-only`);
      assert.notEqual(t('settings.presetsHintReadOnly'), t('settings.presetsHint'), `${locale}: the read-only hint is its own text`);
    }
    setLocale('en');
    const title = $('#settings-presets-title');
    assert.ok(title.classList.contains('settings-section-title--visually-hidden'), 'the section title is not drawn');
    assert.equal(title.hidden, false, 'it stays a heading for assistive tech');
    assert.equal($('#settings-presets-label').hidden, true);
    assert.equal($('#settings-presets-options').getAttribute('aria-labelledby'), 'settings-presets-label');

    const read = project.profile;
    project.profile = async () => { throw new Error('API 502: down'); };
    await profile.refreshDesktopProfile(true);
    assert.deepEqual(drawnReading(pane), [t('profile.loadFailed', { msg: 'API 502: down' })], 'a failed read: its notice alone');
    project.profile = read;
  });
});

test('a saved selection can retry a failed checkout refresh without editing the selection', async () => {
  const project = profileStub({ projectPresets: ['science'], presetRefreshError: 'disk full' });
  project.update = async (fields) => ({ project: { ...fields, presetRefreshError: null } });
  await withSettings(project, async ({ profile }) => {
    await profile.refreshDesktopProfile(true);
    const save = $('#settings-presets-save');
    assert.equal(save.disabled, false);
    assert.match($('#settings-presets-message').textContent, /disk full/);
    await save.onclick();
    assert.equal(save.disabled, true);
    assert.equal($('#settings-presets-message').textContent, 'Changes saved.');
  });
});

// (TPT9536) The first brand color fills the tile behind the initials only: a logo shows on the
// neutral tile, in every place identityMarkup() paints the mark.
test('one preview: the logo on the neutral tile when there is one, otherwise the initials on the first brand color, never both', async () => {
  const project = profileStub({ logo: LOGO, identity: { display_initials: 'DM', initials: 'DM', brand_color: '#1F2F5C', logo_url: '/api/projects/2/logo?v=1' } });
  await withSettings(project, async ({ profile, identity, flush }) => {
    document.body.insertAdjacentHTML('afterbegin', '<div id="sidebar-project-identity" hidden></div>');
    await profile.refreshDesktopProfile(true);
    await flush();
    const marks = document.querySelectorAll('#settings-project-profile [data-preview] .project-monogram');
    assert.equal(marks.length, 1, 'a single mark');
    assert.equal(marks[0].querySelector('img').getAttribute('src'), LOGO);
    assert.equal(marks[0].textContent, '', 'no initials beside the logo');
    assert.equal(marks[0].hasAttribute('style'), false, 'the logo shows without the brand color behind it');
    assert.match($('#settings-project-profile [data-preview]').textContent, /Demartini Group/);
    const badge = $('#sidebar-project-identity .project-monogram');
    assert.ok(badge.querySelector('img'), 'the sidebar badge shows the logo');
    assert.equal(badge.hasAttribute('style'), false, 'the sidebar badge follows the same rule');

    const initialsOnly = identity.identityMarkup('Demartini Group', { identity: { initials: 'DG', brand_color: '#1F2F5C' } });
    assert.match(initialsOnly, /class="project-monogram" style="background:#1F2F5C;color:#fff">DG</);
    const neutral = identity.identityMarkup('Demartini Group', { identity: { initials: 'DG' } });
    assert.match(neutral, /class="project-monogram">DG</, 'no brand color: no inline fill, the neutral tile');
    const branded = { identity: { initials: 'DG', brand_colors: ['#1F2F5C', '#E0A100'] }, logo: LOGO };
    assert.doesNotMatch(identity.identityMarkup('Demartini Group', branded), /style=/, 'a saved logo: no brand ground');
    assert.doesNotMatch(identity.identityMarkup('Demartini Group', { identity: branded.identity }, { logo: LOGO }), /style=/,
      'a chosen, unsaved logo: no brand ground');
    assert.match(identity.identityMarkup('Demartini Group', branded, { logo: null }), /class="project-monogram" style="background:#1F2F5C;color:#fff">DG</,
      'a removed logo: the initials on the first brand color again');
    // Setup summaries still name what the logo hides: the initials and the color code.
    assert.match(identity.identityMarkup('Demartini Group', { identity: { initials: 'DG', brand_color: '#1f2f5c' }, logo: LOGO }, {}, true),
      /<small>DG · #1F2F5C<\/small>/);
  });
});

test('identity rows: Initials, then Brand colors, Theme and Project logo as one group on the Settings grid, Save in the last row', async () => {
  const project = profileStub();
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal($('#settings-profile-section').hidden, false);
    assert.deepEqual(rowFields(), ['initials', 'color', 'logo']);
    // (TPT9536) The project theme row (template.html's, wired by task-board.js) sits between Brand
    // colors and Project logo, the three in one group; the window has one theme control.
    assert.equal(document.querySelectorAll('#settings-theme-select').length, 1);
    const group = $('#settings-theme-row').parentElement;
    assert.equal(group.classList.contains('project-identity-group'), true);
    assert.deepEqual([...group.children].map(row => row.dataset.field || row.id), ['color', 'settings-theme-row', 'logo']);
    assert.deepEqual([...document.querySelectorAll('#settings-profile-body .settings-row')].map(row => row.dataset.field || row.id),
      ['initials', 'color', 'settings-theme-row', 'logo', 'settings-identity-save-row']);
    for (const row of document.querySelectorAll('#settings-profile-body .settings-row')) {
      const [label, control, ...rest] = row.children;
      assert.ok(label.classList.contains('settings-row-label'), `${row.dataset.field || row.id}: label column first`);
      assert.ok(control.classList.contains('settings-row-control'), `${row.dataset.field || row.id}: control column second`);
      for (const el of rest) assert.ok(el.classList.contains('settings-notice'), 'only notices follow the columns');
    }
    const saveRow = $('#settings-identity-save-row');
    assert.equal(saveRow.hidden, false);
    assert.equal(saveRow.previousElementSibling.id, 'settings-project-profile', 'Save follows the fields');
    assert.equal($('#settings-identity-save').disabled, true, 'nothing to save yet');
    assert.equal($('#settings-identity-save').textContent, t('btn.save'));
    // Labels sit in the label column: the initials label names its input.
    const initials = $('[data-initials]');
    assert.equal($(`label[for="${initials.id}"]`).textContent, t('profile.initials'));
    assert.equal(initials.placeholder, 'DG');
    // (TPT9422) No color chosen: the highlighted "Not selected" chip and Add color, no swatch.
    assert.equal($('[data-brand-colors-none]').textContent.trim(), t('profile.colorNotSelected'));
    assert.equal($('[data-brand-colors-none] .project-swatch').classList.contains('is-unset'), true);
    assert.equal($('[data-brand-color-input]'), null);
    assert.equal($('[data-brand-colors-add]').textContent.trim(), t('profile.addColor'));
    assert.equal($('[data-field="color"] .settings-row-hint').textContent, t('profile.colorsHintNone'));
    assert.equal($('[data-brand-colors]').getAttribute('aria-labelledby'), $('[data-field="color"] .settings-row-label span').id);
    // The logo control: a styled button over a hidden native picker; Remove only with a logo.
    assert.equal($('[data-file]').hidden, true);
    assert.equal($('[data-choose]').textContent.trim(), t('profile.chooseLogo'));
    assert.equal($('[data-remove]').hidden, true);
    assert.equal($('[data-file-name]').hidden, true);
    assert.equal($('#settings-project-profile .project-rules'), null, 'the policy is not part of the identity section');
  });
});

// (TPT9495) The logo row's Choose logo / Remove and the identity Save share one sizing rule. A
// block inserted between the two selectors of that list once put the logo row's buttons into the
// Presets grid rule (display: grid; width: 100%), stretching both across the whole row. Parsed
// like the styles.css case in board-overlay-dialogs.test.js.
test('styles.css: both identity button selectors share the control-height rule; the Presets options are rules of their own over the wizard cards', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean),
    body,
  }));
  const IDENTITY_BUTTONS = ['.project-identity-row .settings-row-btn', '#settings-identity-save-row .settings-row-btn'];
  const sizing = rules.filter(r => r.selectors.some(s => IDENTITY_BUTTONS.includes(s)) && /(?:^|[;\s])height\s*:/.test(r.body));
  assert.equal(sizing.length, 1, `one rule sets the identity buttons' height, found: ${sizing.map(r => r.selectors.join(', ')).join(' | ')}`);
  assert.deepEqual(sizing[0].selectors, IDENTITY_BUTTONS, 'the logo row buttons and the identity Save share that rule, and nothing else does');
  assert.match(sizing[0].body, /(?:^|[;\s])box-sizing\s*:\s*border-box/);
  assert.match(sizing[0].body, /(?:^|[;\s])height\s*:\s*var\(--settings-control-h\)/);

  const presets = rules.filter(r => r.selectors.some(s => s.startsWith('#settings-presets-options')));
  assert.ok(presets.length > 0, 'styles.css styles the Presets options');
  for (const rule of presets) {
    assert.deepEqual(rule.selectors.filter(s => !s.startsWith('#settings-presets-options')), [],
      `the Presets rule "${rule.selectors.join(', ')}" selects only the Presets options`);
  }
  const grid = presets.find(r => r.selectors.length === 1 && r.selectors[0] === '#settings-presets-options');
  assert.ok(grid, '#settings-presets-options is a rule of its own');
  assert.match(grid.body, /(?:^|[;\s])display\s*:\s*grid/);

  // (TPT9540) The options are the wizard's work-domain cards on its .wizard-work-grid: the
  // wizard's card and column rules apply unchanged, and the Presets rules only bring the wizard
  // panel's edge tokens, which the cards' borders read.
  for (const rule of presets) {
    for (const selector of rule.selectors) {
      assert.doesNotMatch(selector, /wizard-work-|\blabel\b|\binput\b/, `"${selector}" restyles the shared cards`);
    }
    assert.doesNotMatch(rule.body, /(?:^|[;\s])grid-template-columns\s*:/, 'the wizard grid keeps its columns');
  }
  const token = (body, name) => body.match(new RegExp(String.raw`(?:^|[;\s])${name}\s*:\s*([^;]+)`))?.[1].trim();
  const panel = rules.find(r => r.selectors.includes('.setup-modal-panel') && token(r.body, '--setup-edge'));
  assert.ok(panel, 'the wizard panel defines the card edge tokens');
  for (const name of ['--setup-edge', '--setup-edge-strong']) {
    assert.ok(token(grid.body, name), `${name} is set on the Presets options`);
    assert.equal(token(grid.body, name), token(panel.body, name), `${name} is the wizard panel's`);
  }
});

// (TPT9536) Brand colors, Theme and Project logo read as one group: the rows inside it drop the
// hairline between them, and no rule of the group takes a border off a control.
test('styles.css: the identity group drops only the hairlines between its rows; its controls keep their borders', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
    selectors: sel.split(/,(?![^(]*\))/).map(s => s.trim()).filter(Boolean),
    body,
  }));
  const group = rules.filter(r => r.selectors.some(s => s.includes('.project-identity-group')));
  const between = group.find(r => r.selectors.includes('.project-identity-group > .settings-row + .settings-row'));
  assert.ok(between, 'a rule for the rows after the first in the group');
  assert.match(between.body, /(?:^|[;\s])border-top\s*:\s*0/);
  for (const rule of group) {
    for (const selector of rule.selectors) {
      assert.doesNotMatch(selector, /\b(select|input|button|textarea)\b|settings-row-btn|project-identity-input/,
        `"${selector}" styles a control inside the group`);
    }
  }
});

test('Save sends only the fields that differ from the saved identity', async () => {
  const project = profileStub({ logo: LOGO, identity: { display_initials: 'DG', initials: 'DG', brand_color: '#1F2F5C', logo_url: '/api/projects/2/logo?v=1' } });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    const save = $('#settings-identity-save');
    assert.equal($('[data-brand-color-hex]').textContent, '#1F2F5C', 'a saved single brand_color reads as a one-color list');
    assert.ok($('[data-brand-color-remove="0"]'), 'a chosen color has its own remove button');
    assert.equal($('[data-remove]').hidden, false, 'a saved logo can be removed');

    input($('[data-initials]'), 'DMG');
    assert.equal(save.disabled, false);
    input($('[data-initials]'), 'DG');
    assert.equal(save.disabled, true, 'typing the saved initials back leaves nothing to save');

    $('[data-brand-color-remove="0"]').click();
    assert.equal($('[data-brand-colors-none]').textContent.trim(), t('profile.colorNotSelected'));
    assert.equal(document.activeElement, $('[data-brand-colors-add]'), 'focus stays in the field');
    $('[data-remove]').click();
    assert.equal($('[data-remove]').hidden, true);
    assert.equal($('[data-preview] img'), null, 'the preview falls back to the initials');
    assert.equal($('[data-preview] .project-monogram').textContent, 'DG');

    save.click();
    await flush();
    assert.deepEqual(project.calls.update, [{ fields: { brand_colors: [], logo: null }, context: 'ctx' }]);
    assert.equal($('#settings-profile-msg').hidden, false);
    assert.equal($('#settings-profile-msg').textContent, t('profile.saved'));
    assert.equal(document.activeElement, $('#settings-profile-msg'), 'focus lands on the confirmation');
  });
});

test('an added color fills its well and the tile behind the initials; an unsaved logo removed again sends nothing', async () => {
  const project = profileStub();
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    $('[data-brand-colors-add]').click();
    input($('[data-brand-color-input="0"]'), '#123456');
    assert.equal($('[data-brand-colors-none]'), null);
    assert.equal($('.brand-color-swatch').style.getPropertyValue('--swatch'), '#123456');
    assert.equal($('[data-brand-color-hex]').textContent, '#123456');
    assert.equal($('[data-field="color"] .settings-row-hint').textContent, t('profile.colorsHint'));
    assert.match($('[data-preview] .project-monogram').getAttribute('style'), /background:#123456/);

    const picker = $('[data-file]');
    let opened = 0;
    picker.click = () => { opened++; };
    $('[data-choose]').click();
    assert.equal(opened, 1, 'Choose image opens the hidden picker');
    Object.defineProperty(picker, 'files', { configurable: true, value: [new window.File([Buffer.from(LOGO.split(',')[1], 'base64')], 'brand-mark.png', { type: 'image/png' })] });
    await picker.onchange();
    assert.equal($('[data-file-name]').hidden, false);
    assert.equal($('[data-file-name]').textContent, 'brand-mark.png');
    assert.equal($('[data-preview] img').getAttribute('src'), LOGO);
    assert.equal($('[data-preview] .project-monogram').hasAttribute('style'), false, '(TPT9536) the chosen logo shows without the brand ground');
    assert.equal($('[data-remove]').hidden, false);
    $('[data-remove]').click();
    assert.equal($('[data-file-name]').hidden, true);
    assert.match($('[data-preview] .project-monogram').getAttribute('style'), /background:#123456/, 'the initials take the brand ground back');

    $('#settings-identity-save').click();
    await flush();
    assert.deepEqual(project.calls.update.map(call => call.fields), [{ brand_colors: ['#123456'] }],
      'no logo field: the project had none and still has none');
  });
});

test('a rejected image is dropped: the saved logo returns and other edits can still be saved', async () => {
  const project = profileStub({ logo: LOGO, identity: { display_initials: null, initials: 'DG', brand_color: null, logo_url: '/api/projects/2/logo?v=1' } });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    input($('[data-initials]'), 'DM');
    const picker = $('[data-file]');
    Object.defineProperty(picker, 'files', { configurable: true, value: [new window.File(['GIF89a'], 'anim.gif', { type: 'image/gif' })] });
    await picker.onchange();
    assert.equal($('[data-error="logo"]').textContent, t('profile.invalidLogo'));
    assert.equal($('[data-file-name]').hidden, true);
    assert.equal($('[data-preview] img').getAttribute('src'), LOGO, 'the saved logo is back in the preview');
    assert.equal($('#settings-identity-save').disabled, false);
    input($('[data-initials]'), 'too long');
    assert.equal($('[data-initials]').getAttribute('aria-invalid'), 'true');
    assert.equal($('[data-error="initials"]').textContent, t('profile.invalidInitials'));
    assert.equal($('#settings-identity-save').disabled, true);
  });
});

test('a failed save keeps the edit, shows the error and hands focus back to Save', async () => {
  const project = profileStub();
  project.update = async () => { throw new Error('API 500: down'); };
  await withSettings(project, async ({ profile, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    input($('[data-initials]'), 'DM');
    const save = $('#settings-identity-save');
    save.click();
    await flush();
    assert.equal($('#settings-profile-msg').hidden, false);
    assert.match($('#settings-profile-msg').textContent, /API 500: down/);
    assert.equal(save.disabled, false);
    assert.equal($('[data-initials]').value, 'DM');
    assert.equal(document.activeElement, save);
  });
});

// (TPT9536) The Theme row is one static element that renderProfile() moves in and out of the
// rows' host: it must never be dropped with the old rows, and it shows whenever the profile read
// has settled — a read-only profile, no project bound, a failed read.
test('the Theme row survives every repaint and shows once the read settles: read-only, no project, a failed read', async () => {
  const project = profileStub();
  await withSettings(project, async ({ profile, t, flush }) => {
    const section = $('#settings-profile-section');
    const host = $('#settings-project-profile');
    const row = $('#settings-theme-row');
    const select = $('#settings-theme-select');
    const sameRow = () => document.querySelectorAll('#settings-theme-select').length === 1
      && $('#settings-theme-row') === row && $('#settings-theme-select') === select;
    // (TPT9559) The section draws its title only over more than one row.
    const titleDrawn = () => !$('#settings-profile-title').classList.contains('settings-section-title--visually-hidden');
    const read = project.profile;

    project.profile = () => new Promise(() => {}); // a read that never settles
    profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, true, 'hidden while the profile read is pending');
    project.profile = read;

    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(row.parentElement.classList.contains('project-identity-group'), true);

    project.set({ editable: false });
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(section.hidden, false);
    assert.equal(sameRow(), true, 'read-only: the same row, not a copy');
    assert.equal(host.nextElementSibling === row, true, 'read-only: under the preview, outside the rows');
    assert.ok(host.querySelector('[data-preview] .project-monogram'), 'the preview still shows');
    assert.equal($('#settings-identity-save-row').hidden, true);
    assert.equal(titleDrawn(), true, 'read-only: the preview and the Theme row under the title');

    project.set({ editable: true });
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(sameRow(), true);
    assert.equal(row.parentElement.classList.contains('project-identity-group'), true, 'editable again: back in the group');

    project.profile = async () => null; // no project bound to this window
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, false);
    assert.equal(host.childElementCount, 0);
    assert.equal(sameRow(), true);
    assert.equal(host.nextElementSibling === row, true, 'no project: the Theme row alone');
    assert.equal(titleDrawn(), false, 'no project: one row, so no drawn title');
    assert.equal($('#settings-profile-title').isConnected, true, 'still the section heading');

    project.profile = read;
    await profile.refreshDesktopProfile(true);
    assert.equal(titleDrawn(), true, 'a profile again: the title is drawn again');
    project.profile = async () => { throw new Error('API 502: down'); };
    await profile.refreshDesktopProfile(true);
    assert.equal(section.hidden, false);
    assert.equal($('#settings-profile-msg').hidden, false);
    assert.equal($('#settings-profile-msg').textContent, t('profile.loadFailed', { msg: 'API 502: down' }));
    assert.equal(sameRow(), true);
    assert.equal(host.nextElementSibling === row, true, 'a failed read: the Theme row is still there');
    assert.equal(titleDrawn(), true, 'a failed read: the title over its notice and the Theme row');
  });
});

test('a company theme rule locks the moved Theme row and names its source; lifting the rule unlocks it', async () => {
  const policy = { company: { name: 'Atlas' }, rules: { color_scheme: { value: 'ink', source: 'company' } }, owner_rules: {}, company_rules: { color_scheme: 'ink' } };
  const project = profileStub({ policy });
  await withSettings(project, async ({ profile, identity, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    const row = $('#settings-theme-row');
    assert.equal(row.parentElement.classList.contains('project-identity-group'), true);
    assert.equal(row.dataset.projectRule, 'color_scheme');
    assert.equal(row.querySelector('.settings-row-control').inert, true);
    assert.equal(row.querySelectorAll('[data-policy-source]').length, 1);
    assert.equal(row.querySelector('[data-policy-source]').textContent, identity.policySource(policy, policy.rules.color_scheme));
    assert.match(row.querySelector('[data-policy-source]').textContent, /Atlas/);

    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(row.querySelectorAll('[data-policy-source]').length, 1, 'a repaint keeps one source note');

    project.set({ policy: { company: null, rules: {}, owner_rules: {}, company_rules: {} } });
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(row.querySelector('.settings-row-control').inert, false);
    assert.equal(row.querySelector('[data-policy-source]'), null);
    assert.equal(row.dataset.projectRule, undefined);
  });
});

// (TPT9559) The policy summary is a row of General's first section, under Language: no section
// of its own, so no title restating the row. The row alone shows and hides.
test('the policy row sits under Language: Edit… for the owner, View… with rules, hidden when there is nothing to show', async () => {
  const project = profileStub({ policyEditable: true });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    const row = $('#settings-policy-row');
    assert.equal(row.closest('section').id, 'settings-general-section');
    assert.equal(row.previousElementSibling.id, 'settings-language-row');
    assert.equal(row.hidden, false);
    assert.equal($('#settings-policy-summary').textContent, t('policy.none'));
    assert.equal($('#settings-policy-open').textContent, t('policy.edit'));

    project.set({ policyEditable: false, policy: { company: { name: 'Atlas' }, rules: {
      language: { value: 'uk', source: 'company' }, vcs_type: { value: 'git', source: 'owner' },
      sprints_enabled: { value: true, source: 'owner' }, kb_sync_as_you_go: { value: false, source: 'owner' },
    }, owner_rules: { vcs_type: 'git', sprints_enabled: true, kb_sync_as_you_go: false }, company_rules: { language: 'uk' } } });
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(row.hidden, false);
    assert.equal($('#settings-policy-open').textContent, t('policy.view'));
    assert.match($('#settings-policy-summary').textContent, /^.+, .+, .+ \+1$/, 'three names and a count');

    project.set({ policy: { company: null, rules: {}, owner_rules: {}, company_rules: {} } });
    await profile.refreshDesktopProfile(true);
    await flush();
    assert.equal(row.hidden, true, 'no rules and no right to add one: no row');
    assert.equal($('#settings-language-row').hidden, false, 'Language stays');
  });
});

test('the owner edits their layer in the policy dialog and saves it with the layer it opened with', async () => {
  const project = profileStub({ policyEditable: true, policy: {
    company: { name: 'Atlas' }, rules: { language: { value: 'uk', source: 'company' }, sprints_enabled: { value: false, source: 'owner' } },
    owner_rules: { sprints_enabled: false }, company_rules: { language: 'uk' },
  } });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    let saved = 0;
    document.addEventListener('tiptask:policy-saved', () => { saved++; });
    $('#settings-policy-open').click();
    const dialog = $('.policy-modal');
    assert.ok(dialog, 'the dialog opens');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.match(dialog.querySelector('#policy-modal-company').textContent, /Atlas/);
    assert.match(dialog.querySelector('.policy-modal-list').textContent, /Українська|ukrainian/i, 'company rules are listed read-only');
    assert.deepEqual([...dialog.querySelectorAll('[data-rule]')].map(el => el.dataset.rule), ['sprints_enabled']);

    // Add a rule the company also sets: it can only take the company's value.
    addRule(dialog, 'language');
    const language = dialog.querySelector('[data-rule="language"]');
    assert.deepEqual([...language.options].map(option => JSON.parse(option.value)), ['uk']);
    assert.match(dialog.querySelector('.policy-modal-lock').textContent, /Atlas/);
    // Add sprint duration, then remove it again.
    addRule(dialog, 'sprint_duration_days');
    assert.equal(document.activeElement, dialog.querySelector('[data-rule="sprint_duration_days"]'), 'focus moves to the new rule');
    assert.equal(dialog.querySelector('[data-rule="sprint_duration_days"]').value, '14');
    dialog.querySelector('[data-remove="sprint_duration_days"]').click();
    // Flip the owner's switch rule on.
    const sprints = dialog.querySelector('[data-rule="sprints_enabled"]');
    sprints.value = JSON.stringify(true);
    sprints.dispatchEvent(new Event('input', { bubbles: true }));

    dialog.querySelector('[data-save]').click();
    await flush();
    assert.deepEqual(project.calls.savePolicy, [{ rules: { sprints_enabled: true, language: 'uk' }, base: { sprints_enabled: false }, context: 'ctx' }]);
    assert.equal($('.policy-modal'), null, 'the dialog closes after a save');
    assert.equal(saved, 1, 'Settings is told to repopulate');
    assert.equal($('#settings-modal').classList.contains('open'), true);
    assert.equal(t('policy.title'), dialog.querySelector('#policy-modal-title').textContent);
  });
});

test('the policy dialog keeps the edit and explains a refused save', async () => {
  const project = profileStub({ policyEditable: true });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    const answers = [
      [new Error("Error invoking remote method 'api:project.savePolicy': Error: policy_stale"), t('policy.stale')],
      [new Error('policy_conflict:language'), t('policy.conflict', { field: t('settings.language') })],
      [new Error('forbidden'), t('policy.forbidden')],
    ];
    $('#settings-policy-open').click();
    const dialog = $('.policy-modal');
    addRule(dialog, 'vcs_commit_enabled');
    dialog.querySelector('[data-save]').click();
    await flush();
    assert.equal(dialog.querySelector('[data-policy-error]').textContent, t('policy.gitRequired'), 'a Git flag needs a Git rule');
    assert.equal(project.calls.savePolicy.length, 0);
    dialog.querySelector('[data-remove="vcs_commit_enabled"]').click();
    assert.equal(document.activeElement, dialog.querySelector('[data-add]'), 'focus returns to Add a rule');
    addRule(dialog, 'language');
    for (const [error, text] of answers) {
      project.savePolicy = async () => { throw error; };
      dialog.querySelector('[data-save]').click();
      await flush();
      assert.equal(dialog.querySelector('[data-policy-error]').textContent, text);
      assert.ok($('.policy-modal'), 'the dialog stays open');
      assert.equal(dialog.querySelector('[data-save]').disabled, false);
      assert.ok(dialog.querySelector('[data-rule="language"]'), 'the edit is kept');
    }
  });
});

test('everyone else reads the rules; Escape closes the dialog and leaves Settings open', async () => {
  const project = profileStub({ policyEditable: false, policy: {
    company: null, rules: { vcs_type: { value: 'git', source: 'owner' } }, owner_rules: { vcs_type: 'git' }, company_rules: {},
  } });
  await withSettings(project, async ({ profile, t, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    $('#settings-policy-open').click();
    const dialog = $('.policy-modal');
    assert.equal(dialog.querySelector('select, input'), null, 'read-only');
    assert.equal(dialog.querySelector('[data-save]'), null);
    assert.equal(dialog.querySelector('[data-cancel]').textContent, t('btn.close'));
    assert.equal(dialog.querySelector('.policy-modal-scope').textContent, t('policy.ownerOnly'));
    assert.match(dialog.querySelector('.policy-modal-list').textContent, /Git/);
    let settingsEscapes = 0;
    document.addEventListener('keydown', e => { if (e.key === 'Escape') settingsEscapes++; });
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal($('.policy-modal'), null);
    assert.equal(settingsEscapes, 0, 'the Escape never reaches Settings');
  });
});

test('the setup wizards list no empty policy block', async () => {
  await withSettings(profileStub(), async ({ identity, t }) => {
    assert.equal(identity.policyMarkup({ rules: {} }), '');
    assert.equal(identity.policyMarkup(null), '');
    assert.match(identity.policyMarkup({ company: { name: 'Atlas' }, rules: { sprints_enabled: { value: true, source: 'company' } } }),
      new RegExp(`${t('profile.on')}.*Atlas`));
  });
});

// (TPT9422) The window's accent colors follow a saved brand color list without waiting for a reload.
test('saving brand colors paints them as the window accents at once; clearing them restores the theme', async () => {
  const project = profileStub();
  project.update = async (fields, context) => {
    project.calls.update.push({ fields, context });
    const colors = fields.brand_colors ?? [];
    project.set({ identity: { display_initials: null, initials: 'DG', brand_color: colors[0] ?? null, brand_colors: colors, logo_url: null } });
    return {};
  };
  await withSettings(project, async ({ profile, flush }) => {
    await profile.refreshDesktopProfile(true);
    await flush();
    const root = document.documentElement;
    assert.equal(root.hasAttribute('data-brand-accents'), false, 'no brand colors: the theme accents');
    $('[data-brand-colors-add]').click();
    input($('[data-brand-color-input="0"]'), '#7c3aed');
    $('[data-brand-colors-add]').click();
    assert.equal(root.hasAttribute('data-brand-accents'), false, 'an unsaved pick does not repaint the window');
    $('#settings-identity-save').click();
    await flush();
    assert.equal(project.calls.update[0].fields.brand_colors.length, 2);
    assert.equal(project.calls.update[0].fields.brand_colors[0], '#7C3AED');
    assert.equal(root.getAttribute('data-brand-accents'), '2');
    assert.equal(root.style.getPropertyValue('--c-primary'), '#7C3AED', 'the first color is the primary accent');
    assert.equal(root.style.getPropertyValue('--c-accent-2'), project.calls.update[0].fields.brand_colors[1]);

    $('[data-brand-color-remove="1"]').click();
    $('[data-brand-color-remove="0"]').click();
    $('#settings-identity-save').click();
    await flush();
    assert.deepEqual(project.calls.update[1].fields, { brand_colors: [] });
    assert.equal(root.hasAttribute('data-brand-accents'), false);
    assert.equal(root.style.getPropertyValue('--c-primary'), '', 'the theme accents are back');
  });
});
