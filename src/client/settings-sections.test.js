import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { LOCALES, setLocale, t } from './i18n.js';
import { VOICE_MODE_OPTIONS } from './voice-mode.js';
import { getGroupLabel, getSprintsEnabled, groupPluralFor, projectPermissionMode, setProjectPermissionMode } from './group-label.js';
import { buildProjectModeOptions, isAgentPermissionMode } from './permission-mode.js';
import { renderPermissionModeSelect, bindPermissionModeSelect } from './permission-mode-select.js';
import { VCS_TYPES, VCS_GIT_FLAGS, buildVcsPatchBody } from './vcs-form.js';
import { POLICY_FIELDS, policyFieldLabel } from './project-profile.js';

// (TPT9111) Every Settings tab pane shares one skeleton: section.settings-section blocks, each an
// h3.settings-section-title followed by .settings-row rows made of .settings-row-label (label,
// optional .settings-row-note badge, optional .settings-row-hint lines) and .settings-row-control.
// These guards pin that contract on the static markup, on the rows the populators build and on
// the CSS, and check that the dialog carries no baked-in English. Private task-board.js helpers
// run in a vm against the real template markup, as in workflow-permission-mode.test.js.
const html = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('./task-board.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// Containers whose .settings-row children are built at open time.
const ROW_CONTAINERS = ['settings-profile-body', 'settings-agents-summary', 'settings-voice-local-list'];

// Every id the Settings markup carried before the section/row rewrite; handlers, populators and
// other tests query them, so none may disappear.
const LEGACY_IDS = `agents-edit agents-row agents-summary debug-perf-copy debug-perf-hint debug-perf-path
  debug-perf-reveal debug-perf-toggle debug-row kb-sync-caption kb-sync-row kb-sync-toggle
  language-row language-select memory-tab-btn modal notifications-hint notifications-hint-text
  notifications-repair notifications-row notifications-state notifications-style-btn
  notifications-style-hint notifications-style-text notifications-test permission-mode-row sprints-enabled-caption
  sprints-enabled-row sprints-enabled-toggle task-group-label task-group-label-caption
  task-group-label-row theme-select vcs-caption vcs-git-options vcs-hint vcs-tab-btn vcs-type-options
  voice-assemblyai-key voice-assemblyai-row voice-input-device voice-input-device-label
  voice-input-device-row voice-key-clear voice-key-save voice-key-status voice-local-list
  voice-local-not-wired-hint voice-preset-assemblyai voice-preset-assemblyai-label voice-shortcut
  voice-shortcut-hint voice-shortcut-label voice-shortcut-row voice-tab-btn workflow-add-btn
  workflow-add-color workflow-add-form workflow-add-name workflow-caption workflow-head workflow-list
  workflow-tab-btn`.split(/\s+/).map(id => `settings-${id}`);

const escapeAttr = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function productionFunction(name) {
  const match = source.match(new RegExp(`^(?:export )?(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} exists`);
  return match[0].replace(/^export /, '');
}

async function withModal(run) {
  const window = new Window();
  try {
    const start = html.indexOf('<div id="settings-modal"');
    const end = html.indexOf('<!-- (C1388)');
    assert.ok(start >= 0 && end > start, '#settings-modal markup not found in template.html');
    window.document.body.innerHTML = html.slice(start, end);
    await run(window.document);
  } finally {
    await window.happyDOM.close();
  }
}

// Bodies of every rule whose whole selector is `selector` (not one entry of a selector list).
function rule(selector) {
  const bodies = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(m => m[1].trim().replace(/\s+/g, ' ') === selector)
    .map(m => m[2]);
  assert.ok(bodies.length, `no rule for ${selector}`);
  return bodies.join('\n');
}

test('every Settings pane is a stack of titled sections whose rows hold a label and a control column', async () => {
  await withModal((document) => {
    const panes = [...document.querySelectorAll('#settings-modal .modal-tab-panel')];
    assert.deepEqual(panes.map(el => el.dataset.tab), ['general', 'agents', 'presets', 'voice', 'notifications', 'workflow', 'memory', 'vcs']);
    for (const pane of panes) {
      const tab = pane.dataset.tab;
      const sections = [...pane.children].filter(el => el.matches('section.settings-section'));
      assert.ok(sections.length, `${tab} pane holds sections`);
      for (const child of pane.children) {
        assert.ok(child.matches('section.settings-section, .settings-notice'), `${tab}: #${child.id} is a section or a notice`);
      }
      for (const section of sections) {
        if (!section.children.length) continue; // filled at open time (Version Control's git options)
        const [title, ...rest] = section.children;
        assert.ok(title.matches('h3.settings-section-title'), `${tab}: each section starts with its title`);
        for (const el of rest) {
          assert.ok(el.matches('.settings-row, .settings-notice') || ROW_CONTAINERS.includes(el.id),
            `${tab}: ${el.id || el.className} is a row, a notice or a row container`);
        }
      }
    }
    for (const row of document.querySelectorAll('#settings-modal .settings-row')) {
      const [label, control, ...extra] = row.children;
      assert.ok(label?.classList.contains('settings-row-label'), `#${row.id}: label column first`);
      assert.ok(control?.classList.contains('settings-row-control'), `#${row.id}: control column second`);
      for (const el of extra) assert.ok(el.classList.contains('settings-notice'), `#${row.id}: only notices follow the columns`);
    }
    for (const hint of document.querySelectorAll('#settings-modal .settings-row-hint')) {
      assert.ok(hint.parentElement.classList.contains('settings-row-label'), `#${hint.id}: hints live in a row's label column`);
    }
  });
});

test('the rewrite keeps every element id the Settings code queries', async () => {
  await withModal((document) => {
    const missing = LEGACY_IDS.filter(id => !document.getElementById(id));
    assert.deepEqual(missing, []);
    const ids = [...document.querySelectorAll('#settings-modal [id]')].map(el => el.id);
    assert.equal(new Set(ids).size, ids.length, 'ids stay unique');
  });
});

test('the dialog ships no visible text of its own — labels come from t() at open time', async () => {
  await withModal((document) => {
    const baked = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          if (child.textContent.trim()) baked.push(child.textContent.trim());
        } else if (child.nodeType === 1 && !child.matches('option, optgroup, .settings-close')) {
          walk(child);
        }
      }
    };
    walk(document.getElementById('settings-modal'));
    assert.deepEqual(baked, []);
  });
});

test('openSettingsModal() localizes the dialog before the tab populators run', () => {
  const body = productionFunction('openSettingsModal');
  const at = body.indexOf('_localizeSettingsModal()');
  assert.ok(at > 0, 'openSettingsModal() calls _localizeSettingsModal()');
  assert.ok(at < body.indexOf('_populateSettingsAgentsRow()'), 'before the first populator');
});

for (const locale of ['en', 'uk', 'zh', 'es']) {
  test(`_localizeSettingsModal() fills the title, every tab and section title and the fixed labels (${locale})`, async () => {
    await withModal((document) => {
      setLocale(locale);
      try {
        const table = source.match(/^const _SETTINGS_TEXT = \[[\s\S]*?^\];/m);
        assert.ok(table, '_SETTINGS_TEXT exists');
        const context = vm.createContext({ document, t });
        vm.runInContext(`${table[0]}\n${productionFunction('_localizeSettingsModal')}\nthis.localize = _localizeSettingsModal; this.table = _SETTINGS_TEXT;`, context);
        context.localize();
        for (const [id, key] of context.table) {
          assert.ok(document.getElementById(id), `#${id} exists`);
          assert.ok(key in LOCALES[locale], `${key} is translated in ${locale}`);
          assert.equal(document.getElementById(id).textContent, LOCALES[locale][key], `#${id}`);
        }
        const covered = new Set(context.table.map(([id]) => id));
        for (const el of document.querySelectorAll('#settings-modal .settings-title, #settings-modal .modal-tab-btn, #settings-modal .settings-section-title')) {
          assert.ok(covered.has(el.id), `#${el.id} is localized on open`);
        }
        const modal = document.getElementById('settings-modal');
        assert.equal(modal.getAttribute('aria-label'), LOCALES[locale]['settings.title']);
        assert.equal(modal.querySelector('.settings-close').getAttribute('aria-label'), LOCALES[locale]['settings.close']);
      } finally {
        setLocale('en');
      }
    });
  });
}

// (TPT9539) The General tab's Agents section became two tabs right after General: Agents (the
// agent rows and the Edit row) and Presets (the work-domain row with its Save), ids unchanged.
test('Agents and Presets are tabs of their own after General, holding the moved rows by their ids', async () => {
  await withModal((document) => {
    const modal = document.getElementById('settings-modal');
    const buttons = [...modal.querySelectorAll('.modal-tabs > .modal-tab-btn')];
    assert.deepEqual(buttons.slice(0, 3).map(btn => btn.id), ['settings-general-tab-btn', 'settings-agents-tab-btn', 'settings-presets-tab-btn']);
    assert.ok(buttons.every(btn => btn.matches('button[type="button"]')), 'each tab is a button, reachable by Tab');
    assert.ok(buttons.every(btn => !btn.hidden), 'every tab ships visible');
    const pane = name => modal.querySelector(`.modal-tab-panel[data-tab="${name}"]`);
    assert.equal(pane('general').hidden, false, 'General is the pane shown first');
    assert.ok(pane('agents').hidden && pane('presets').hidden, 'the new panes ship hidden');
    for (const id of ['settings-agents-section', 'settings-agents-title', 'settings-agents-summary', 'settings-agents-row',
      'settings-agents-label', 'settings-agents-hint', 'settings-agents-edit']) {
      assert.ok(pane('agents').contains(document.getElementById(id)), `#${id} is on the Agents tab`);
    }
    for (const id of ['settings-presets-section', 'settings-presets-title', 'settings-presets-row', 'settings-presets-label',
      'settings-presets-hint', 'settings-presets-options', 'settings-presets-save', 'settings-presets-message', 'settings-presets-load-msg']) {
      assert.ok(pane('presets').contains(document.getElementById(id)), `#${id} is on the Presets tab`);
    }
    assert.equal(pane('general').querySelector('[id^="settings-agents"], [id^="settings-presets"]'), null,
      'General shows neither the agents nor the presets');
    // The Edit and Save buttons sit in their row's control column, as before the move.
    assert.ok(document.getElementById('settings-agents-edit').closest('.settings-row-control')
      .parentElement === document.getElementById('settings-agents-row'));
    assert.ok(document.getElementById('settings-presets-save').closest('.settings-row-control')
      .parentElement === document.getElementById('settings-presets-row'));
  });
});

// (TPT9558) Agents and Presets are panes of one section each, so a drawn section title would only
// repeat the tab (Presets even said it three times: tab, "Work areas", row label "Presets"). Each
// title reads its tab's own name, one term for the one thing, and is visually hidden: still a
// heading for assistive tech (neither [hidden] nor aria-hidden). The Presets row label is `hidden`
// and stays the card group's accessible name.
test('the Agents and Presets panes draw no title that restates their tab, and keep it for assistive tech', async () => {
  await withModal((document) => {
    const table = source.match(/^const _SETTINGS_TEXT = \[[\s\S]*?^\];/m);
    assert.ok(table, '_SETTINGS_TEXT exists');
    const keyOf = new Map([...table[0].matchAll(/\['([\w-]+)', '([\w.]+)'\]/g)].map(m => [m[1], m[2]]));
    for (const name of ['agents', 'presets']) {
      const pane = document.querySelector(`#settings-modal .modal-tab-panel[data-tab="${name}"]`);
      assert.equal(pane.querySelectorAll('section.settings-section').length, 1, `the ${name} pane is one section`);
      const title = document.getElementById(`settings-${name}-title`);
      assert.ok(title.matches('h3.settings-section-title.settings-section-title--visually-hidden'), `#${title.id} is not drawn`);
      assert.equal(title.hidden, false, `#${title.id} stays in the accessibility tree`);
      assert.equal(title.hasAttribute('aria-hidden'), false, `#${title.id} stays in the accessibility tree`);
      assert.equal(keyOf.get(title.id), keyOf.get(`settings-${name}-tab-btn`), `#${title.id} reads its tab's name`);
      // The rule that drops the first row's hairline reaches it: a row, or a row container.
      const next = title.nextElementSibling;
      assert.ok(next.matches('.settings-row') || ROW_CONTAINERS.includes(next.id), `#${title.id} is followed by a row or a row container`);
    }
    const label = document.getElementById('settings-presets-label');
    assert.equal(label.hidden, true, 'the Presets row label is not drawn');
    const group = document.getElementById('settings-presets-options');
    assert.equal(group.getAttribute('role'), 'group');
    assert.equal(group.getAttribute('aria-labelledby'), label.id, 'the hidden label still names the card group');
    assert.equal(group.getAttribute('aria-describedby'), 'settings-presets-hint');
    assert.equal(document.getElementById('settings-presets-hint').hidden, false, 'the hint is drawn above the cards');
  });
});

// (TPT9591) General ▸ This device mixed the remote-control consent, the notification rows with
// their notices and a debugging switch. The notification rows are a tab of their own, after
// Voice, ids unchanged; This device keeps Allow remote control and Performance log.
const NOTIFICATION_IDS = ['settings-notifications-section', 'settings-notifications-title', 'settings-notifications-row',
  'settings-notifications-label', 'settings-notifications-state', 'settings-notifications-row-hint', 'settings-notifications-test',
  'settings-notifications-hint', 'settings-notifications-hint-text', 'settings-notifications-repair',
  'settings-notifications-style-hint', 'settings-notifications-style-text', 'settings-notifications-style-btn',
  'settings-notifications-ontop-row', 'settings-notifications-ontop-label', 'settings-notifications-ontop-hint',
  'settings-notifications-ontop'];

test('Notifications is a tab of its own after Voice, holding the notification rows by their ids', async () => {
  await withModal((document) => {
    const modal = document.getElementById('settings-modal');
    const buttons = [...modal.querySelectorAll('.modal-tabs > .modal-tab-btn')];
    assert.deepEqual(buttons.map(btn => btn.dataset.tab),
      ['general', 'agents', 'presets', 'voice', 'notifications', 'workflow', 'memory', 'vcs']);
    const tab = document.getElementById('settings-notifications-tab-btn');
    assert.ok(tab === buttons[4] && tab.matches('button[type="button"]'), 'a button, reachable by Tab, right after Voice');
    assert.equal(tab.hidden, false, 'the tab ships visible');
    const pane = name => modal.querySelector(`.modal-tab-panel[data-tab="${name}"]`);
    assert.equal(pane('notifications').hidden, true, 'the pane ships hidden: General is shown first');
    for (const id of NOTIFICATION_IDS) {
      assert.ok(pane('notifications').contains(document.getElementById(id)), `#${id} is on the Notifications tab`);
    }
    assert.equal(pane('general').querySelector('[id^="settings-notifications"]') === null, true, 'General holds no notification row or notice');

    // One section under a title that is not drawn and reads the tab's name; then the status
    // row and the Show on Top row.
    const section = document.getElementById('settings-notifications-section');
    assert.deepEqual([...pane('notifications').children].map(el => el.id), [section.id], 'the pane is that one section');
    assert.deepEqual([...section.children].map(el => el.id),
      ['settings-notifications-title', 'settings-notifications-row', 'settings-notifications-ontop-row']);
    const title = document.getElementById('settings-notifications-title');
    assert.ok(title.matches('h3.settings-section-title.settings-section-title--visually-hidden'), 'the title is not drawn');
    assert.equal(title.hidden, false, 'the title stays in the accessibility tree');
    assert.equal(title.hasAttribute('aria-hidden'), false, 'the title stays in the accessibility tree');
    const table = source.match(/^const _SETTINGS_TEXT = \[[\s\S]*?^\];/m);
    const keyOf = new Map([...table[0].matchAll(/\['([\w-]+)', '([\w.]+)'\]/g)].map(m => [m[1], m[2]]));
    assert.equal(keyOf.get('settings-notifications-tab-btn'), 'settings.tabNotifications');
    assert.equal(keyOf.get('settings-notifications-title'), 'settings.tabNotifications', 'the hidden title reads its tab\'s name');

    // The blocked-delivery notice, then the macOS Alerts advice, belong to the status row:
    // directly under its two columns, above the Show on Top row.
    assert.deepEqual([...document.getElementById('settings-notifications-row').children].map(el => el.id || el.className),
      ['settings-row-label', 'settings-row-control', 'settings-notifications-hint', 'settings-notifications-style-hint']);
    assert.ok(document.getElementById('settings-notifications-test').parentElement.matches('.settings-row-control'));

    // This device keeps what stays on this machine and is no notification: two rows, so its
    // title is still drawn.
    const device = document.getElementById('settings-device-section');
    assert.ok(pane('general').contains(device));
    assert.deepEqual([...device.children].map(el => el.id), ['settings-device-title', 'settings-remote-control-row', 'settings-debug-row']);
    assert.equal(document.getElementById('settings-device-title').classList.contains('settings-section-title--visually-hidden'), false);
  });
});

for (const locale of ['en', 'uk', 'zh', 'es']) {
  test(`the Notifications tab is named by the word the task form and the View menu use (${locale})`, () => {
    const name = LOCALES[locale]['settings.tabNotifications'];
    assert.ok(name?.trim(), 'settings.tabNotifications is translated');
    assert.equal(name, LOCALES[locale]['modal.tabNotifications'], 'one term for a Notifications tab');
    assert.ok(name.length <= 20, 'a short tab name');
    // The status row says which notifications these are: its label is more than the tab's word.
    const label = LOCALES[locale]['settings.notifDesktop'];
    assert.notEqual(label.trim().toLocaleLowerCase(), name.trim().toLocaleLowerCase(), 'the first row does not just repeat the tab');
  });
}

// The tab opens through the same switcher as every other tab, stays when no project is bound to
// the window (the notification settings are app-level), and Test — wired once by id in
// initSettingsModal() — still sends the test notification from its new pane.
test('the Notifications tab opens its pane, survives an unbound window, and Test still sends a test notification', async () => {
  await withModal(async (document) => {
    const voiceOnly = () => { throw new Error('only the Voice tab re-reads the voice settings'); };
    const sent = [];
    const toasts = [];
    let populated = 0;
    let answer = { ok: true };
    const wiringStart = source.indexOf("  const notifTestBtn = modal.querySelector('#settings-notifications-test');");
    const wiringEnd = source.indexOf("  const notifOnTopToggle = modal.querySelector('#settings-notifications-ontop');");
    assert.ok(wiringStart > 0 && wiringEnd > wiringStart, 'the Test button wiring is found in initSettingsModal()');
    const context = vm.createContext({ document, t, console,
      readProjectVoiceSettings: voiceOnly, _populateVoiceInputDeviceSelect: voiceOnly,
      sendTestNotification: async (title, body) => { sent.push({ title, body }); return answer; },
      showToast: (message, kind) => toasts.push({ message, kind }),
      _populateSettingsNotificationsRows: () => { populated += 1; } });
    vm.runInContext(`${productionFunction('_setProjectSettingsTabs')}\n${productionFunction('_activateSettingsTab')}\n`
      + `const modal = document.getElementById('settings-modal');\n${source.slice(wiringStart, wiringEnd)}\n`
      + 'this.activate = _activateSettingsTab; this.setProjectTabs = _setProjectSettingsTabs;', context);
    const modal = document.getElementById('settings-modal');
    const tab = name => modal.querySelector(`.modal-tab-btn[data-tab="${name}"]`);
    const shown = () => [...modal.querySelectorAll('.modal-tab-panel')].filter(el => !el.hidden).map(el => el.dataset.tab);
    const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve)); };

    assert.deepEqual(shown(), ['general']);
    context.activate(modal, tab('notifications'));
    assert.deepEqual(shown(), ['notifications']);
    assert.deepEqual([...modal.querySelectorAll('.modal-tab-btn.active')].map(el => el.id), ['settings-notifications-tab-btn'], 'one active tab');
    assert.ok(document.activeElement === tab('notifications'), 'the activated tab holds the focus');

    // No project bound to the window: Agents and Presets hide, Notifications stays where it is.
    context.setProjectTabs(false);
    assert.ok(tab('agents').hidden && tab('presets').hidden);
    assert.equal(tab('notifications').hidden, false, 'the tab is not a project tab');
    assert.deepEqual(shown(), ['notifications'], 'and stays the active one');
    context.setProjectTabs(true);

    const button = document.getElementById('settings-notifications-test');
    assert.ok(modal.querySelector('.modal-tab-panel[data-tab="notifications"]').contains(button));
    button.click();
    assert.equal(button.disabled, true, 'disabled while the test notification is sent');
    await settle();
    assert.deepEqual(sent, [{ title: t('settings.notifTestTitle'), body: t('settings.notifTestBody') }]);
    assert.equal(populated, 1, 'the rows are re-read after the send');
    assert.deepEqual(toasts, []);

    // A send that failed says so, as it did on General.
    answer = { ok: false, reason: 'failed' };
    button.disabled = false;
    button.click();
    await settle();
    assert.equal(sent.length, 2);
    assert.deepEqual(toasts, [{ message: t('settings.notifTestFailed', { reason: 'failed' }), kind: 'error' }]);
    assert.equal(populated, 2);
  });
});

test('a visually hidden section title is clipped out of sight, not removed, and the first row starts where it was', () => {
  const hidden = rule('.settings-section-title--visually-hidden');
  assert.match(hidden, /position:\s*absolute/);
  assert.match(hidden, /(?<![-\w])width:\s*1px/);
  assert.match(hidden, /(?<![-\w])height:\s*1px/);
  assert.match(hidden, /overflow:\s*hidden/);
  assert.match(hidden, /clip-path:\s*inset\(50%\)/);
  assert.match(hidden, /white-space:\s*nowrap/);
  assert.doesNotMatch(hidden, /display:\s*none|visibility:\s*hidden/, 'assistive tech still reads it');
  // The eyebrow's uppercase reaches the accessible name ("PRESETS"); the hidden title keeps the text as written.
  assert.match(rule('.settings-section-title'), /text-transform:\s*uppercase/);
  assert.match(hidden, /text-transform:\s*none/);
  const first = rule('.settings-section-title--visually-hidden + .settings-row, .settings-section-title--visually-hidden + * > .settings-row:first-child');
  assert.match(first, /border-top:\s*0/, 'no hairline under the tab strip');
  assert.match(first, /padding-top:\s*0/);
  // A hint whose label is not drawn sits at the top of its label column.
  assert.match(rule('.settings-row-label > .settings-row-hint:first-child, .settings-row-label > [hidden]:first-child + .settings-row-hint'), /margin-top:\s*0/);
});

// (TPT9559/TPT9560) Every pane reads without repeating itself. A drawn section title never
// restates its tab and no row label restates its section's title; a section that draws its title
// holds more than one row (a row container counts as rows: the identity rows, the local models).
// A pane whose first rows are the tab's own (General: Language and the policy summary;
// Notifications: the status row and the Show on Top switch; Workflow: the permission default and
// parent tasks; Memory and Version Control: their one row) opens with a title that reads the
// tab's name and is never drawn. The text checked is what the dialog shows
// once open: _SETTINGS_TEXT, the Voice tab's own labels and the rows the Workflow and Version
// Control populators write (the Show {noun} caption, the permission-mode row, the git flag rows).
const PANE_SECTIONS = {
  general: ['settings-general-title', 'settings-profile-title', 'settings-device-title'],
  voice: ['settings-voice-input-title', 'settings-voice-engine-title'],
  notifications: ['settings-notifications-title'],
  workflow: ['settings-workflow-title', 'settings-workflow-board-title'],
  memory: ['settings-memory-kb-title'],
  vcs: ['settings-vcs-title', 'settings-vcs-git-title'],
};
// The row each pane draws first, right under its title that is not drawn.
const FIRST_ROWS = {
  general: 'settings-language-row', notifications: 'settings-notifications-row',
  workflow: 'settings-permission-mode-row', memory: 'settings-kb-sync-row', vcs: 'settings-vcs-type-row',
};
const RUNTIME_ROW_HOSTS = ['settings-project-profile', 'settings-voice-local-list'];

// The dialog as it reads once open: the localizer, then the populators that write row text.
async function localizedModal(document) {
  const table = source.match(/^const _SETTINGS_TEXT = \[[\s\S]*?^\];/m);
  assert.ok(table, '_SETTINGS_TEXT exists');
  const context = vm.createContext({
    document, t, VOICE_MODE_OPTIONS, escapeAttr, console,
    getGroupLabel, getSprintsEnabled, groupPluralFor, projectPermissionMode, setProjectPermissionMode,
    buildProjectModeOptions, isAgentPermissionMode, renderPermissionModeSelect, bindPermissionModeSelect,
    VCS_TYPES, VCS_GIT_FLAGS, buildVcsPatchBody,
    api: { project: { settings: async () => ({ vcsType: 'git' }), update: async () => {} } },
    syncPolicyControls() {}, syncAllPermissionButtons() {}, syncActiveSessionsNav() {}, showToast() {},
  });
  const functions = ['_localizeSettingsModal', '_localizeVoiceStaticLabels', '_populateSettingsSprintsRow',
    '_populateSettingsPermissionModeRow', '_populateSettingsVersionControlTab', '_setVcsControlsDisabled', '_applyVcsControls'];
  vm.runInContext(`let _settingsPermissionControl = null; let _vcsSettings = { type: '', flags: {} };
    ${table[0]}\n${functions.map(productionFunction).join('\n')}
    this.open = async () => {
      _localizeSettingsModal(); _localizeVoiceStaticLabels();
      _populateSettingsSprintsRow(); _populateSettingsPermissionModeRow();
      await _populateSettingsVersionControlTab();
      _settingsPermissionControl.destroy();
    };`, context);
  await context.open();
}

const plain = text => String(text).replace(/\s+/g, ' ').trim().toLocaleLowerCase();
// A row's label as drawn: the label column without its hints and badges.
function rowLabel(row) {
  const column = row.children[0].cloneNode(true);
  for (const extra of column.querySelectorAll('.settings-row-hint, .settings-row-note')) extra.remove();
  return plain(column.textContent);
}

for (const locale of ['en', 'uk', 'zh', 'es']) {
  test(`every pane: no drawn title restates its tab, no row label its section's title (${locale})`, async () => {
    await withModal(async (document) => {
      setLocale(locale);
      try {
        await localizedModal(document);
        for (const [tab, titleIds] of Object.entries(PANE_SECTIONS)) {
          const pane = document.querySelector(`#settings-modal .modal-tab-panel[data-tab="${tab}"]`);
          const tabName = plain(document.getElementById(`settings-${tab}-tab-btn`).textContent);
          const sections = [...pane.children].filter(el => el.matches('section.settings-section'));
          assert.deepEqual(sections.map(section => section.firstElementChild.id), titleIds, `${tab}: the sections, in order`);
          for (const section of sections) {
            const heading = section.firstElementChild;
            const title = plain(heading.textContent);
            assert.ok(title, `#${heading.id} has its text`);
            if (heading.classList.contains('settings-section-title--visually-hidden')) {
              assert.equal(title, tabName, `#${heading.id}: a title that is not drawn reads its tab's name`);
              continue;
            }
            assert.ok(!title.includes(tabName) && !tabName.includes(title), `#${heading.id} "${title}" restates the ${tab} tab`);
            const rows = [...section.querySelectorAll('.settings-row')].filter(row => rowLabel(row));
            for (const row of rows) {
              const label = rowLabel(row);
              assert.ok(!label.includes(title) && !title.includes(label), `#${row.id} "${label}" restates its section "${title}"`);
            }
            const hosts = RUNTIME_ROW_HOSTS.filter(id => section.contains(document.getElementById(id)));
            assert.ok(rows.length + hosts.length >= 2, `#${heading.id}: a section with one row draws no title`);
          }
        }
        for (const [tab, rowId] of Object.entries(FIRST_ROWS)) {
          const title = document.getElementById(PANE_SECTIONS[tab][0]);
          assert.ok(title.classList.contains('settings-section-title--visually-hidden'), `${tab} opens with its own rows`);
          assert.equal(title.hidden, false, `#${title.id} stays in the accessibility tree`);
          assert.equal(title.hasAttribute('aria-hidden'), false, `#${title.id} stays in the accessibility tree`);
          assert.equal(title.nextElementSibling.id, rowId, `${tab}: #${rowId} is drawn first`);
        }
        // Every row of these panes is labelled once open, and the status table is a row of Board.
        for (const tab of ['workflow', 'memory', 'vcs']) {
          for (const row of document.querySelectorAll(`#settings-modal .modal-tab-panel[data-tab="${tab}"] .settings-row`)) {
            assert.ok(rowLabel(row), `#${row.id || row.querySelector('input')?.id} has a label`);
          }
        }
        assert.equal(document.getElementById('settings-workflow-statuses-row').closest('section').firstElementChild.id,
          'settings-workflow-board-title');
      } finally {
        setLocale('en');
      }
    });
  });
}

// (TPT9560) The Workflow, Memory and Version Control rows are effective project preferences (the
// creator's default or a member's own copy) unless a policy rule locks them, so none carries a
// "project-wide" badge; the only badge a row gets is the lock's source (syncPolicyControls()).
// Each toggle and the type group are described by their hints, and the status table is a group
// named by its row label. The Workflow label is the term the task form and the card shield use.
test('Workflow, Memory and Version Control: no scope badges, controls described by their hints', async () => {
  await withModal(async (document) => {
    await localizedModal(document);
    for (const tab of ['workflow', 'memory', 'vcs']) {
      const pane = document.querySelector(`#settings-modal .modal-tab-panel[data-tab="${tab}"]`);
      assert.equal(pane.querySelector('.settings-row-note'), null, `${tab}: no badge until a policy rule locks a row`);
    }
    const describedBy = id => document.getElementById(id).getAttribute('aria-describedby');
    assert.equal(describedBy('settings-kb-sync-toggle'), 'settings-kb-sync-hint');
    assert.equal(describedBy('settings-vcs-type-options'), 'settings-vcs-caption');
    for (const flag of VCS_GIT_FLAGS) {
      const input = document.getElementById(`settings-vcs-flag-${flag.field}`);
      const hint = document.getElementById(input.getAttribute('aria-describedby'));
      assert.ok(hint?.classList.contains('settings-row-hint'), `${flag.field} is described by its hint`);
      assert.equal(hint.textContent, t(flag.hintKey));
    }
    for (const id of ['settings-kb-sync-hint', 'settings-vcs-caption', 'settings-workflow-caption']) {
      assert.ok(document.getElementById(id).textContent.trim(), `#${id} is filled`);
    }
    const table = document.getElementById('settings-workflow-statuses-row').querySelector('.settings-row-control');
    assert.equal(table.getAttribute('role'), 'group');
    assert.equal(document.getElementById(table.getAttribute('aria-labelledby')).textContent, t('settings.workflow.statuses'));
    assert.equal(table.getAttribute('aria-describedby'), 'settings-workflow-caption');
    const permission = document.getElementById('settings-permission-mode-row');
    assert.equal(permission.querySelector('label').textContent, t('field.permissionMode'));
    assert.equal([...permission.querySelectorAll('.settings-row-hint')].at(-1).textContent, t('permissionMode.projectNote'));
  });
});

// The status table's hint describes shared project data, never a board column (the Task App
// board groups by sprint, not by status), and no hint claims a scope its row does not have.
test('Workflow, Memory and Version Control hints make no claim the rows contradict', () => {
  assert.doesNotMatch(LOCALES.en['settings.workflow.caption'], /column of the board|board column/i);
  for (const [locale, table] of Object.entries(LOCALES)) {
    for (const key of ['settings.memory.syncAsYouGoHint', 'settings.vcs.caption',
      'permissionMode.projectNote', ...VCS_GIT_FLAGS.map(flag => flag.hintKey)]) {
      assert.ok(table[key], `${locale}: ${key}`);
      assert.doesNotMatch(table[key], /project-wide|для всього проєкту|整个项目|todo el proyecto/i, `${locale}: ${key} claims a scope`);
    }
    // The type hint names the three segments the way the segments read.
    for (const key of ['settings.vcs.typeDisabled', 'settings.vcs.typeGit', 'settings.vcs.typeSvn']) {
      assert.ok(table['settings.vcs.caption'].includes(table[key]), `${locale}: the type hint says "${table[key]}"`);
    }
  }
});

// One term per concept: the policy dialog and summaries name a locked field as its Settings row
// does (vcs_type keeps the tab's name there, and the sprints switch the stored noun).
test('the policy dialog names each Workflow, Memory and Version Control field as its Settings row does', async () => {
  for (const locale of ['en', 'uk', 'zh', 'es']) {
    await withModal(async (document) => {
      setLocale(locale);
      try {
        await localizedModal(document);
        const rows = {
          agent_permission_mode: 'settings-permission-mode-row',
          task_group_label: 'settings-task-group-label-row', kb_sync_as_you_go: 'settings-kb-sync-row',
        };
        for (const flag of VCS_GIT_FLAGS) rows[flag.field] = document.getElementById(`settings-vcs-flag-${flag.field}`).closest('.settings-row');
        for (const [field, row] of Object.entries(rows)) {
          const element = typeof row === 'string' ? document.getElementById(row) : row;
          assert.equal(plain(policyFieldLabel(field)), rowLabel(element), `${locale}: ${field}`);
        }
      } finally {
        setLocale('en');
      }
    });
  }
});

// (TPT9662) The retired "Parent task for objectives" row is not a field a rule can lock any more: the
// dialog only offers settings the Settings dialog still draws.
test('the policy dialog offers no field of the retired objective grouping setting', () => {
  assert.equal(POLICY_FIELDS.includes('use_objective_grouping'), false);
  // A rule saved earlier by another client still reads as its name, never as a missing label key.
  assert.equal(policyFieldLabel('use_objective_grouping'), 'use_objective_grouping');
});

test('Voice: Recording and Transcription use the words of the recording toasts and errors', () => {
  for (const [locale, table] of Object.entries(LOCALES)) {
    const word = key => plain(table[key]).split(' ')[0];
    assert.ok(plain(table['voice.stop']).includes(word('settings.voiceSectionRecording')), `${locale}: Recording`);
    assert.ok(plain(table['voice.transcribeFailed']).includes(word('settings.voiceSectionTranscription')), `${locale}: Transcription`);
    assert.ok(plain(table['settings.voiceLocalNotWired']).includes(word('settings.voiceSectionTranscription')), `${locale}: the model notice says transcription too`);
  }
});

test('Language says what it applies to: no project-wide badge, a hint the select is described by', async () => {
  await withModal((document) => {
    const row = document.getElementById('settings-language-row');
    assert.equal(row.querySelector('.settings-row-note'), null, 'no badge until a policy rule locks it');
    assert.equal(document.getElementById('settings-language-select').getAttribute('aria-describedby'), 'settings-language-hint');
    assert.ok(row.contains(document.getElementById('settings-language-hint')));
    // Members keep their own copy unless a rule locks the language, so the hint claims no one else.
    for (const [locale, table] of Object.entries(LOCALES)) {
      assert.notEqual(table['settings.languageHint'], table['policy.hint'], locale);
    }
    assert.doesNotMatch(LOCALES.en['settings.languageHint'], /member/i);
  });
});

test('the titles, badges and hints the panes no longer draw are gone from every locale', () => {
  const gone = ['settings.projectWide', 'settings.languageTooltip', 'policy.sectionTitle', 'settings.sectionLanguage',
    'settings.remoteControl.title', 'settings.remoteControl.scope', 'settings.notifications', 'settings.debug',
    'settings.voiceSectionInput', 'settings.voiceSectionEngine',
    // (TPT9560) Workflow, Memory and Version Control.
    'settings.agents', 'settings.workflow.agentPermissions', 'settings.workflow.sectionStatuses',
    'settings.workflow.groupLabelNote', 'settings.workflow.objectiveGroupingNote', 'settings.workflow.sprintsEnabledNote',
    'settings.memory.section', 'settings.memory.syncAsYouGoNote', 'settings.vcs.note',
    // (TPT9662) The retired "Parent task for objectives" row: the board always hides an objective that
    // has subtasks and a 2+ task objective always gets a parent task, so there is nothing to set.
    'settings.workflow.objectiveGrouping', 'settings.workflow.objectiveGroupingHint',
    'settings.workflow.objectiveGroupingSaved', 'settings.workflow.objectiveGroupingDisabledSaved',
    'settings.workflow.objectiveGroupingFailed'];
  for (const [locale, table] of Object.entries(LOCALES)) {
    assert.deepEqual(gone.filter(key => key in table), [], locale);
  }
  // (TPT9591) #settings-notifications-title is an id again: the Notifications tab's own title,
  // which is never drawn (the Notifications tab test above). The drawn General section title
  // that carried it, and its key settings.notifications, stay gone.
  for (const id of ['settings-language-note', 'settings-remote-control-scope', 'settings-policy-section', 'settings-display-title',
    'settings-policy-title', 'settings-remote-control-title', 'settings-debug-title',
    'settings-workflow-agents-title', 'settings-workflow-statuses-title']) {
    assert.doesNotMatch(html, new RegExp(`id="${id}"`), `#${id} is gone`);
    assert.doesNotMatch(source, new RegExp(`'${id}'`), `task-board.js no longer fills #${id}`);
  }
});

test('the Agents section renders one settings row per enabled agent, the default one badged', async () => {
  await withModal(async (document) => {
    const agents = {
      summary: 'Claude Code (opusplan) · Codex · Other Model (kimi-k3, glm-4.6)',
      entries: [
        { id: 'claude', label: 'Claude Code', isDefault: true, models: ['opusplan'] },
        { id: 'codex', label: 'Codex', isDefault: false, models: [] },
        { id: 'pi', label: 'Other Model', isDefault: false, models: ['kimi-k3', 'glm-4.6'] },
      ],
    };
    let ctx = { agents };
    let reads = 0;
    const window = { electronAPI: { api: { project: { config: async () => { reads++; return ctx; } } } } };
    const fetch = () => { throw new Error('Electron reads the project config over IPC'); };
    // _activateSettingsTab() re-reads the voice settings only when it shows the Voice tab.
    const voiceOnly = () => { throw new Error('only the Voice tab re-reads the voice settings'); };
    const context = vm.createContext({ document, window, fetch, t, escapeAttr, console,
      readProjectVoiceSettings: voiceOnly, _populateVoiceInputDeviceSelect: voiceOnly });
    vm.runInContext(`${productionFunction('_populateSettingsAgentsRow')}\n${productionFunction('_setProjectSettingsTabs')}\n`
      + `${productionFunction('_activateSettingsTab')}\nthis.populate = _populateSettingsAgentsRow; this.activate = _activateSettingsTab;`, context);
    const section = document.getElementById('settings-agents-section');
    const rows = () => [...document.querySelectorAll('#settings-agents-summary > .settings-row')];

    await context.populate();
    assert.equal(section.hidden, false);
    assert.deepEqual(rows().map(r => r.dataset.agent), ['claude', 'codex', 'pi']);
    // (TPT9558) Under the visually hidden title, the first agent row is the first thing drawn in
    // the pane; the first-row rule (no hairline, no top padding) reaches it.
    assert.ok(document.getElementById('settings-agents-title').nextElementSibling.firstElementChild === rows()[0],
      'the first agent row follows the hidden title');
    for (const row of rows()) {
      assert.ok(row.children[0].classList.contains('settings-row-label'));
      assert.ok(row.children[1].classList.contains('settings-row-control'));
    }
    assert.equal(rows()[0].querySelector('.settings-row-note').textContent, t('settings.agentDefault'));
    assert.equal(rows()[1].querySelector('.settings-row-note'), null);
    assert.deepEqual(rows().map(r => r.querySelector('.settings-row-value').textContent),
      ['opusplan', t('settings.agentModelDefault'), 'kimi-k3, glm-4.6']);
    assert.ok(document.getElementById('settings-agents-row'), 'the Edit row stays after the agent rows');

    // agents-modal.js's onSaved hands the saved summary straight in, without a re-read.
    await context.populate({ entries: [agents.entries[1]] });
    assert.equal(reads, 1);
    assert.deepEqual(rows().map(r => r.dataset.agent), ['codex']);

    await context.populate({ entries: [] });
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].querySelector('.settings-row-label').textContent, t('settings.agentsNone'));

    // (TPT9539) No project bound to this window: the section and both project tabs hide, and the
    // active Agents tab hands its place (and the focus it had) to General.
    const modal = document.getElementById('settings-modal');
    const tab = name => modal.querySelector(`.modal-tab-btn[data-tab="${name}"]`);
    const pane = name => modal.querySelector(`.modal-tab-panel[data-tab="${name}"]`);
    const shown = () => [...modal.querySelectorAll('.modal-tab-panel')].filter(el => !el.hidden).map(el => el.dataset.tab);
    assert.ok(!tab('agents').hidden && !tab('presets').hidden, 'a bound project shows both tabs');
    context.activate(modal, tab('agents'));
    assert.deepEqual(shown(), ['agents']);
    assert.ok(document.activeElement === tab('agents'), 'the activated tab holds the focus');
    ctx = null;
    await context.populate();
    assert.equal(section.hidden, true);
    assert.ok(tab('agents').hidden && tab('presets').hidden, 'no project: no Agents or Presets tab');
    assert.ok(tab('general').classList.contains('active') && !tab('agents').classList.contains('active'));
    assert.deepEqual(shown(), ['general']);
    assert.ok(document.activeElement === tab('general'), 'focus leaves the hidden tab for General');

    ctx = { agents };
    await context.populate();
    assert.ok(!tab('agents').hidden && !tab('presets').hidden, 'the tabs return with a bound project');
    assert.deepEqual(shown(), ['general'], 'General stays the active tab');

    // Focus elsewhere in the dialog stays put when the active Presets tab goes away.
    context.activate(modal, tab('presets'));
    const close = modal.querySelector('.settings-close');
    close.focus();
    ctx = null;
    await context.populate();
    assert.deepEqual(shown(), ['general']);
    assert.ok(pane('presets').hidden);
    assert.ok(document.activeElement === close, 'focus on the close button is left alone');
  });
});

test('rows built at open time use the shared row classes', () => {
  for (const name of ['_populateSettingsAgentsRow', '_populateSettingsPermissionModeRow', '_populateSettingsVersionControlTab', '_voiceModelRowHtml']) {
    const body = productionFunction(name);
    assert.match(body, /settings-row-label/, `${name} emits .settings-row-label`);
    assert.match(body, /settings-row-control/, `${name} emits .settings-row-control`);
  }
});

test('rows are a two-column grid on the pane-wide label column, with plain-text hints', () => {
  const row = rule('.settings-row');
  assert.match(row, /display:\s*grid/);
  assert.match(row, /grid-template-columns:\s*var\(--settings-label-col\)\s+minmax\(0,\s*1fr\)/);
  assert.match(row, /padding:\s*12px 0/);
  const pane = rule('.settings-body');
  for (const token of ['--settings-label-col', '--settings-control-w', '--settings-control-h']) {
    assert.match(pane, new RegExp(`${token}:`), `.settings-body defines ${token}`);
  }
  assert.match(rule('.settings-row-control > select'), /width:\s*min\(100%,\s*var\(--settings-control-w\)\)/);
  assert.doesNotMatch(rule('.settings-row-hint'), /background|border|display/, 'a hint is text, not a balloon');
  for (const selector of ['.settings-row[hidden]', '.settings-notice[hidden]']) {
    assert.match(rule(selector), /display:\s*none/);
  }
});

test('the per-tab one-off layout rules are gone', () => {
  const classTokens = new Set([...html.matchAll(/class="([^"]*)"/g)].flatMap(m => m[1].split(/\s+/)));
  for (const legacy of [
    '.settings-row-controls', '.settings-wf-caption', '.settings-vcs-option', '.settings-vcs-suboption',
    '.settings-voice-engine-list', '.settings-voice-key-row', '.settings-voice-key-status',
    '#settings-notifications-style-hint', '.permission-mode-section', '.permission-mode-label',
  ]) {
    assert.ok(!css.includes(legacy), `${legacy} has no rule`);
    if (legacy.startsWith('.')) assert.ok(!classTokens.has(legacy.slice(1)), `${legacy} is not used in template.html`);
  }
});


test('project language selector offers and restores all four supported locales', async () => {
  await withModal(async document => {
    const select = document.getElementById('settings-language-select');
    assert.deepEqual([...select.options].map(option => option.value), ['en', 'uk', 'zh', 'es']);
    for (const locale of ['zh', 'es']) {
      const context = vm.createContext({ document, readProjectLanguage: async () => locale });
      vm.runInContext(`${productionFunction('_populateSettingsLanguageSelect')}\nthis.populate = _populateSettingsLanguageSelect;`, context);
      await context.populate();
      assert.equal(select.value, locale);
    }
  });
});
