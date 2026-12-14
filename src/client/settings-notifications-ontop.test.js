// Settings ▸ Notifications "Show on top of other apps": the switch for the app-level Show on
// Top flag that View ▸ Notifications and the banner's "Show" box also write. Driven end to end on
// the client — main's status shapes (main/notify-status.js) → notifications.js → the Settings
// rows and the switch wiring of task-board.js, run in a vm against the real template markup.
// settings-ontop-banner-sync.test.js runs the same rows against main.js and the real banner.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';

const { offStatus } = createRequire(import.meta.url)('../../main/notify-status.js');

// Stand-in for main: the saved flag (on: shown on top of other apps; off: native delivery, with the bundle
// health that decides whether macOS shows it), its quick read, the one writer and its broadcast.
// `listeners` is notifications.js's own subscription (notify:on-top-changed), made once at import.
const main = {
  enabled: true,
  registered: true,
  registration: { conflicts: 0, installerVolumes: [], repair: null },
  writes: [],
  answer: null,
  readAnswer: null,
  listeners: new Set(),
  reset(state = {}) {
    Object.assign(this, { enabled: true, registered: true, answer: null, readAnswer: null,
      registration: { conflicts: 0, installerVolumes: [], repair: null } }, state);
    this.writes.length = 0;
  },
  get() {
    if (this.readAnswer) return this.readAnswer();
    return { ok: true, enabled: this.enabled };
  },
  status() {
    if (this.enabled) return { delivery: 'desktop', available: true, onTop: true };
    return offStatus({ signature: { valid: true, reason: null, relaunchNeeded: false }, registered: this.registered,
      registration: this.registration });
  },
  set(on) {
    this.writes.push(on);
    if (this.answer) return this.answer(on);
    this.flip(on);
    return { ok: true, enabled: on };
  },
  // The menu checkbox and the banner's "Show" box end here too.
  flip(on) {
    this.enabled = on;
    for (const cb of [...this.listeners]) cb({ enabled: on });
  },
};
const blockedMac = { enabled: false, registered: false,
  registration: { conflicts: 8, installerVolumes: ['/Volumes/TipATask 0.9.19-arm64/TipATask.app'], repair: null } };

const bridge = {
  notificationDelivery: 'desktop',
  sendResult: { ok: true, id: '1', delivery: 'desktop' },
  notify: async () => bridge.sendResult,
  notifyStatus: async () => main.status(),
  getNotificationsOnTop: async () => main.get(),
  // Main handles a write on a later task, as over IPC: its broadcast, then its answer.
  setNotificationsOnTop: (on) => new Promise((resolve, reject) => setImmediate(() => {
    try { resolve(main.set(on)); } catch (error) { reject(error); }
  })),
  onNotificationsOnTopChanged: (cb) => { main.listeners.add(cb); return () => main.listeners.delete(cb); },
  getProjectPath: () => '/a',
};
globalThis.window = { electronAPI: bridge };
const bridgeDefaults = { ...bridge };
const { getNotificationStatus, refreshNotificationStatus, registrationRepairMessage, setNotificationsOnTop,
  canSetNotificationsOnTop, sendTestNotification, getNotificationsOnTop, readNotificationsOnTop,
  onNotificationsOnTopChange, notify, onNotifyFailed } = await import('./notifications.js?ontop');
const { LOCALES, setLocale, t, tc } = await import('./i18n.js');

const source = readFileSync(new URL('./task-board.js', import.meta.url), 'utf8');
const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');
const productionFunction = (name) => source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, 'm'))[0];
const settingsText = source.match(/^const _SETTINGS_TEXT = \[[\s\S]*?^\];/m)[0];
const wiring = source.slice(source.indexOf("  const notifOnTopToggle = modal.querySelector('#settings-notifications-ontop');"),
  source.indexOf('  // (C1259) Debug ▸ click-to-render perf logging toggle'));
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// notifications.js keeps the last send result of each delivery path (shown on top while Show on
// Top is on, system notifications while it is off); a send shown on each path clears both.
async function clearSendFailures() {
  for (const [enabled, delivery] of [[false, 'native'], [true, 'desktop']]) {
    main.reset({ enabled });
    bridge.sendResult = { ok: true, id: 'clear', delivery };
    assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: true });
  }
  bridge.sendResult = bridgeDefaults.sendResult;
  main.reset();
}

// Every dialog a test opened is closed after it, the bridge put back and both delivery paths'
// send failures cleared, even when it fails.
const openDialogs = new Set();
afterEach(async () => {
  for (const close of [...openDialogs]) await close();
  for (const key of Object.keys(bridge)) if (!(key in bridgeDefaults)) delete bridge[key];
  Object.assign(bridge, bridgeDefaults);
  main.answer = null;
  main.readAnswer = null;
  await clearSendFailures();
});

// The Settings dialog with the real localizer, populate functions and switch wiring. `electron`
// false is browser mode: no bridge on the page at all.
async function openSettings({ electron = true, platform = 'darwin', open = true } = {}) {
  const page = new Window();
  if (electron) page.electronAPI = { platform, setNotificationsOnTop: bridge.setNotificationsOnTop };
  page.document.body.innerHTML = template.slice(template.indexOf('<div id="settings-modal"'), template.indexOf('<!-- (C1388)'));
  const toasts = [];
  const unsubscribe = [];
  const context = vm.createContext({ document: page.document, window: page, t, tc, registrationRepairMessage,
    getNotificationStatus, refreshNotificationStatus, setNotificationsOnTop, getNotificationsOnTop, readNotificationsOnTop,
    onNotificationsOnTopChange: (cb) => { const stop = onNotificationsOnTopChange(cb); unsubscribe.push(stop); return stop; },
    showToast: (message, kind) => toasts.push({ message, kind }) });
  assert.ok(wiring.includes('setNotificationsOnTop(') && wiring.includes('onNotificationsOnTopChange('), 'switch wiring found');
  vm.runInContext(`${settingsText}\n${productionFunction('_localizeSettingsModal')}\n${productionFunction('_notifStatusKey')}\n`
    + `${productionFunction('_renderSettingsOnTopSwitch')}\n${productionFunction('_populateSettingsNotificationsRows')}\n`
    + `const modal = document.getElementById('settings-modal');\n${wiring}`, context);
  const el = (id) => page.document.getElementById(id);
  if (open) el('settings-modal').classList.add('open');
  const toggle = el('settings-notifications-ontop');
  const view = () => ({
    badge: el('settings-notifications-state').textContent,
    row: !el('settings-notifications-ontop-row').hidden,
    checked: toggle.checked,
    disabled: toggle.disabled,
    notice: el('settings-notifications-hint').hidden ? null : el('settings-notifications-hint-text').textContent,
    repair: !el('settings-notifications-repair').hidden,
    style: !el('settings-notifications-style-hint').hidden,
  });
  const setSwitch = async (on) => {
    toggle.checked = on;
    toggle.dispatchEvent(new page.Event('change', { bubbles: true }));
    await settle();
  };
  const populate = async () => { await context._populateSettingsNotificationsRows(); return view(); };
  // Starts a populate without waiting for it, the way openSettingsModal() does.
  const startPopulate = () => context._populateSettingsNotificationsRows();
  const localize = () => context._localizeSettingsModal();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    openDialogs.delete(close);
    for (const stop of unsubscribe) stop();
    await page.happyDOM.close();
  };
  openDialogs.add(close);
  return { el, toggle, view, setSwitch, populate, startPopulate, localize, toasts, close };
}

// Holds main's status answers, the way the bundle-health refresh does while Show on Top is off,
// until release() answers every held read with the status as it is then.
function holdStatus() {
  const held = [];
  const original = bridge.notifyStatus;
  bridge.notifyStatus = () => new Promise((resolve) => held.push(resolve));
  return {
    pending: () => held.length,
    async release() {
      if (bridge.notifyStatus !== original) bridge.notifyStatus = original;
      for (const resolve of held.splice(0)) resolve(main.status());
      await settle();
    },
  };
}

// (TPT9591) Both notices are part of the status row, directly under its two columns: the row's
// own grid spaces them, so they need no spacing rule of their own.
test('the two notices sit in the status row, spaced by the row itself, and a hidden one leaves no gap', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: selector.trim().replace(/\s+/g, ' '), body }));
  const body = (selector) => {
    const found = rules.filter((rule) => rule.selector === selector);
    assert.ok(found.length, `no rule for ${selector}`);
    return found.map((rule) => rule.body).join('\n');
  };
  // A notice in a row spans both columns; the row's row-gap is the space above the first
  // notice and between two shown ones.
  assert.match(body('.settings-row > .settings-notice'), /grid-column:\s*1\s*\/\s*-1/);
  assert.match(body('.settings-row'), /display:\s*grid/);
  assert.match(body('.settings-row'), /row-gap:\s*12px/);
  // A hidden notice is display: none, so it takes no grid track and no gap.
  assert.match(body('.settings-notice[hidden]'), /display:\s*none/);
  // The rules that spaced notices following a section's rows went with that layout.
  assert.deepEqual(rules.filter((rule) => rule.selector.includes('.settings-section > .settings-notice')).map((rule) => rule.selector), []);
});

test('the Show on Top row ships hidden, after the status row that holds both notices', async () => {
  const page = new Window();
  page.document.body.innerHTML = template.slice(template.indexOf('<div id="settings-modal"'), template.indexOf('<!-- (C1388)'));
  const row = page.document.getElementById('settings-notifications-ontop-row');
  const toggle = page.document.getElementById('settings-notifications-ontop');
  // (TPT9591) The notification rows are the Notifications tab's one section: the status row,
  // whose notices sit directly under its columns (the blocked-delivery notice, then the macOS
  // Alerts advice), then this row. Browser mode never shows this row, so a blocked notice is
  // still directly under the status row there.
  assert.equal(row.closest('.modal-tab-panel').dataset.tab, 'notifications');
  assert.deepEqual([...row.parentElement.children].map((child) => child.id), ['settings-notifications-title',
    'settings-notifications-row', 'settings-notifications-ontop-row']);
  assert.deepEqual([...page.document.getElementById('settings-notifications-row').children].map((child) => child.id || child.className),
    ['settings-row-label', 'settings-row-control', 'settings-notifications-hint', 'settings-notifications-style-hint']);
  // No notice follows a section's rows any more: one that is a section's own child closes it.
  for (const notice of page.document.querySelectorAll('#settings-modal section.settings-section > .settings-notice')) {
    assert.equal(notice.nextElementSibling === null, true, `#${notice.id} is the last child of its section`);
  }
  // General ▸ This device keeps the remote-control row and the performance log row.
  assert.deepEqual([...page.document.getElementById('settings-device-section').children].map((child) => child.id),
    ['settings-device-title', 'settings-remote-control-row', 'settings-debug-row']);
  assert.equal(row.hidden, true, 'hidden until Settings finds a bridge that can write the flag');
  assert.equal(toggle.type, 'checkbox');
  assert.equal(toggle.getAttribute('role'), 'switch');
  assert.equal(row.querySelector('label').getAttribute('for'), 'settings-notifications-ontop');
  assert.equal(toggle.parentElement.className, 'settings-row-control', 'drawn as a switch like every Settings checkbox');
  await page.happyDOM.close();
});

test('the row renders in Electron only', async () => {
  setLocale('en');
  main.reset();
  const electron = await openSettings();
  assert.equal((await electron.populate()).row, true);
  await electron.close();

  const browser = await openSettings({ electron: false });
  assert.equal((await browser.populate()).row, false, 'browser mode has no always-on-top banner');
  await browser.close();

  // A bridge that cannot write the flag (an older preload) is browser mode for this row.
  const page = await openSettings();
  delete page.el('settings-modal').ownerDocument.defaultView.electronAPI.setNotificationsOnTop;
  assert.equal((await page.populate()).row, false);
  await page.close();
});

test('the switch shows the saved choice, and stays off the keyboard path only while main has none', async () => {
  setLocale('en');
  main.reset();
  const settings = await openSettings();
  assert.deepEqual(await settings.populate(), { badge: 'on top of other apps', row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false });
  main.enabled = false;
  assert.equal((await settings.populate()).checked, false);

  // Main without a desktop-notification controller: no choice to show, nothing to write.
  const status = bridge.notifyStatus;
  main.readAnswer = () => ({ ok: false, reason: 'unavailable' });
  bridge.notifyStatus = async () => ({ delivery: 'desktop', available: true });
  const unknown = await settings.populate();
  assert.equal(unknown.row, true, 'the row still shows');
  assert.equal(unknown.disabled, true);
  assert.equal(unknown.checked, true, 'the default while main has no choice');
  main.readAnswer = null;
  bridge.notifyStatus = status;
  assert.equal((await settings.populate()).disabled, false);
  await settings.close();
});

test('the switch shows at once, before the delivery status, and works while that read is still running', async () => {
  setLocale('en');
  // The reported Mac: Show on Top off and macOS refusing native notifications. Main answers the
  // status only after its bundle-health refresh (codesign, lsregister -dump: seconds).
  main.reset(blockedMac);
  const status = holdStatus();
  const settings = await openSettings();
  try {
    const first = settings.startPopulate();
    assert.equal(settings.view().row, true, 'drawn before any await');
    await settle();
    assert.equal(status.pending(), 1, 'the status read is still running');
    assert.deepEqual(settings.view(), { badge: '', row: true, checked: false, disabled: false, notice: null,
      repair: false, style: false }, 'main\'s quick read already set the switch');

    // Usable meanwhile: turning it on writes the flag at once.
    await settings.setSwitch(true);
    assert.deepEqual(main.writes, [true]);
    assert.equal(main.enabled, true);
    assert.equal(settings.view().checked, true);
    assert.deepEqual(settings.toasts, []);

    // The banner's "Show" box turns it off again while the reads are still running: the switch
    // follows at once.
    main.flip(false);
    assert.equal(settings.toggle.checked, false);

    await status.release();
    await first;
    assert.deepEqual(settings.view(), { badge: 'blocked', row: true, checked: false, disabled: false,
      notice: settings.view().notice, repair: true, style: true });
    assert.match(settings.view().notice, /^8 other copies of TipATask/);
    assert.deepEqual(main.writes, [true], 'following a flip writes nothing back');
  } finally {
    await status.release();
    await settings.close();
  }
});

test('a status read that never answers leaves the switch shown and usable', async () => {
  setLocale('en');
  main.reset({ enabled: false });
  const status = holdStatus();
  const settings = await openSettings();
  try {
    settings.startPopulate();
    await settle();
    assert.deepEqual(settings.view(), { badge: '', row: true, checked: false, disabled: false, notice: null,
      repair: false, style: false });
    await settings.setSwitch(true);
    assert.deepEqual(main.writes, [true]);
    assert.equal(settings.view().checked, true);
    await status.release();
    assert.equal(settings.view().badge, 'on top of other apps');
  } finally {
    await status.release();
    await settings.close();
  }
});

test('toggling the switch writes the flag, switches the badge and hides the native notices', async () => {
  setLocale('en');
  main.reset({ enabled: false });
  const settings = await openSettings();
  // Off with working native delivery: system notifications, with the macOS Alerts advice.
  assert.deepEqual(await settings.populate(), { badge: 'system', row: true, checked: false, disabled: false,
    notice: null, repair: false, style: true });
  assert.equal(settings.el('settings-notifications-style-text').textContent, t('settings.notifHintStyleMac'));

  await settings.setSwitch(true);
  assert.deepEqual(main.writes, [true]);
  assert.equal(main.enabled, true, 'the banner is back: main applies the flag at once');
  assert.deepEqual(settings.view(), { badge: 'on top of other apps', row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false });
  assert.deepEqual(settings.toasts, []);

  await settings.setSwitch(false);
  assert.deepEqual(main.writes, [true, false]);
  assert.deepEqual(settings.view(), { badge: 'system', row: true, checked: false, disabled: false,
    notice: null, repair: false, style: true });
  await settings.close();
});

test('on a Mac that cannot deliver native notifications the switch follows the saved flag; off reads as blocked system notifications', async () => {
  setLocale('en');
  main.reset(blockedMac);
  const settings = await openSettings();
  const cause = '8 other copies of TipATask are registered with macOS under the same identifier — including one on the '
    + 'mounted installer disk “TipATask 0.9.19-arm64”. Eject it, then use Repair and quit and reopen TipATask.';
  // Off is system notifications only — nothing shows on top of other apps in their place — so
  // the row says they are blocked and why, with Repair.
  const off = { badge: 'blocked', row: true, checked: false, disabled: false, notice: cause, repair: true, style: true };
  assert.deepEqual(await settings.populate(), off);
  assert.doesNotMatch(settings.el('settings-notifications-hint-text').textContent, /on top of other apps/);
  assert.equal(settings.toggle.getAttribute('aria-describedby'),
    'settings-notifications-ontop-hint settings-notifications-hint-text', 'the notice describes the unchecked switch');

  await settings.setSwitch(true);
  assert.deepEqual(settings.view(), { badge: 'on top of other apps', row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false }, 'banners by choice: the native path is nobody\'s business');
  assert.equal(settings.toggle.getAttribute('aria-describedby'), 'settings-notifications-ontop-hint');

  await settings.setSwitch(false);
  assert.deepEqual(settings.view(), off);
  assert.deepEqual(main.writes, [true, false]);
  await settings.close();
});

test('with the switch off the notice names each cause and offers Repair only for duplicate registrations', async () => {
  setLocale('en');
  const settings = await openSettings();
  const delivered = bridge.sendResult;
  try {
    main.reset({ ...blockedMac, registration: { conflicts: 1, installerVolumes: ['/Volumes/Installer/TipATask.app'], repair: null } });
    let view = await settings.populate();
    assert.equal(view.notice, '1 other copy of TipATask is registered with macOS under the same identifier — on the '
      + 'mounted installer disk “Installer”. Eject it, then use Repair and quit and reopen TipATask.');
    assert.equal(view.repair, true);

    main.reset({ ...blockedMac, registration: { conflicts: 3, installerVolumes: [], repair: null } });
    view = await settings.populate();
    assert.equal(view.notice, tc('settings.notifHintDuplicateBundles', 3));
    assert.equal(view.repair, true);

    main.reset({ ...blockedMac, registration: { conflicts: 0, installerVolumes: [], repair: null } });
    view = await settings.populate();
    assert.equal(view.notice, t('settings.notifHintNotRegistered'));
    assert.equal(view.repair, false, 'nothing to repair without a competing copy');

    // A failed Repair keeps its blocker, and the button, on screen for the retry.
    const repair = { ok: false, outcome: 'blocked-installer', registration: { installerVolumes: ['/Volumes/Installer/TipATask.app'] } };
    main.reset({ ...blockedMac, registration: { conflicts: 1, installerVolumes: ['/Volumes/Installer/TipATask.app'], repair } });
    view = await settings.populate();
    assert.equal(view.notice, registrationRepairMessage(repair, t));
    assert.equal(view.repair, true);

    // A system notification macOS refused, with nothing wrong in the bundle health.
    main.reset({ enabled: false });
    bridge.sendResult = { ok: false, reason: 'failed' };
    assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: false, reason: 'failed' });
    view = await settings.populate();
    assert.equal(view.badge, 'blocked');
    assert.equal(view.notice, t('settings.notifHintBlocked'));
    assert.equal(view.repair, false);

    // The health explains a refused send once it is known.
    main.reset(blockedMac);
    view = await settings.populate();
    assert.equal(getNotificationStatus().lastError, 'not-registered');
    assert.match(view.notice, /^8 other copies of TipATask/);
    assert.equal(view.repair, true);
  } finally {
    // afterEach clears the refused send for the tests that follow (clearSendFailures()).
    bridge.sendResult = delivered;
    main.reset();
    await settings.close();
  }
});

test('a desktop banner that could not be shown is what the row reports', async () => {
  setLocale('en');
  main.reset({ ...blockedMac, enabled: true });
  const settings = await openSettings();
  const delivered = bridge.sendResult;
  try {
    assert.deepEqual(await settings.populate(), { badge: 'on top of other apps', row: true, checked: true, disabled: false,
      notice: null, repair: false, style: false }, 'banners do not depend on the native registration');

    // The banner itself failed: nothing reaches the user, so that is what the row reports.
    bridge.sendResult = { ok: false, reason: 'desktop-unavailable' };
    assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: false, reason: 'desktop-unavailable' });
    let view = await settings.populate();
    assert.equal(view.badge, 'blocked');
    assert.equal(view.notice, t('settings.notifHintDesktopFailed'));
    assert.equal(view.repair, false, 'Repair does not fix a banner that cannot be shown');
    assert.equal(settings.toggle.getAttribute('aria-describedby'), 'settings-notifications-ontop-hint');
    assert.equal(view.checked, true, 'the switch still shows the saved choice');

    bridge.sendResult = { ok: true, id: '2', delivery: 'desktop' };
    assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: true });
    view = await settings.populate();
    assert.equal(view.badge, 'on top of other apps');
    assert.equal(view.notice, null);
  } finally {
    bridge.sendResult = delivered;
    await sendTestNotification('Test', 'Body');
    await settings.close();
  }
});

// (TPT9596) Each delivery path keeps its own last send result, and the row reports only the
// path in use: after the switch flips, a failure of the path just left never reads as a failure
// of the one switched to.
test('a refused system notification is not reported once Show on Top is turned on, and a failure shown on top after it is', async () => {
  setLocale('en');
  main.reset({ enabled: false });
  const settings = await openSettings();
  // macOS refuses system notifications although nothing is wrong with the bundle: every Test
  // press fails.
  bridge.sendResult = { ok: false, reason: 'failed' };
  assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: false, reason: 'failed' });
  assert.deepEqual(await settings.populate(), { badge: t('settings.notifStateBlocked'), row: true, checked: false,
    disabled: false, notice: t('settings.notifHintBlocked'), repair: false, style: true });

  // The remedy the row offers: nothing has been shown on top yet, so nothing has failed there.
  await settings.setSwitch(true);
  assert.deepEqual(main.writes, [true]);
  assert.deepEqual(settings.view(), { badge: t('settings.notifStateDesktop'), row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false });
  assert.equal(getNotificationStatus().lastError, null);
  assert.equal(getNotificationStatus().canDeliver, true);
  assert.deepEqual(settings.toasts, []);

  // Test now shows a notification on top of other apps.
  bridge.sendResult = { ok: true, id: '2', delivery: 'desktop' };
  assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: true });
  assert.equal((await settings.populate()).notice, null);

  // One shown on top that fails after the flip is still reported: it is the path in use.
  bridge.sendResult = { ok: false, reason: 'desktop-unavailable' };
  assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: false, reason: 'desktop-unavailable' });
  assert.deepEqual(await settings.populate(), { badge: t('settings.notifStateBlocked'), row: true, checked: true,
    disabled: false, notice: t('settings.notifHintDesktopFailed'), repair: false, style: false });
  await settings.close();
});

test('on the reported Mac, a refused alert leaves no notice once the menu or the banner turns Show on Top on', async () => {
  setLocale('en');
  main.reset(blockedMac);
  const settings = await openSettings();
  await settings.populate();
  const failed = [];
  const stop = onNotifyFailed((tag) => failed.push(tag));
  try {
    // An attention alert macOS refuses, like every system notification on this Mac.
    bridge.sendResult = { ok: false, reason: 'failed' };
    assert.equal(notify('Title', 'Body', 'TPT9596-refused'), true);
    await settle();
    assert.deepEqual(failed, ['TPT9596-refused'], 'reported as not delivered');
  } finally { stop(); }
  const off = await settings.populate();
  assert.equal(off.badge, t('settings.notifStateBlocked'));
  assert.match(off.notice, /^8 other copies of TipATask/);
  assert.equal(off.repair, true);

  // View ▸ Notifications or the banner's "Show" box turns it on: the open dialog follows.
  main.flip(true);
  await settle();
  assert.deepEqual(settings.view(), { badge: t('settings.notifStateDesktop'), row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false });
  assert.equal(settings.toggle.getAttribute('aria-describedby'), 'settings-notifications-ontop-hint');
  assert.deepEqual(main.writes, [], 'following a flip writes nothing back');
  await settings.close();
});

test('an alert refused after the menu turned Show on Top off, with Settings closed, counts for system notifications', async () => {
  setLocale('en');
  main.reset();
  const settings = await openSettings({ open: false });
  await settings.populate();
  // No Settings dialog is open, so no status read follows the flip: the choice main broadcast is
  // what tells notifications.js that the next alert is a system notification.
  main.flip(false);
  await settle();
  bridge.sendResult = { ok: false, reason: 'failed' };
  assert.equal(notify('Title', 'Body', 'TPT9596-after-menu'), true);
  await settle();

  settings.el('settings-modal').classList.add('open');
  assert.deepEqual(await settings.populate(), { badge: t('settings.notifStateBlocked'), row: true, checked: false,
    disabled: false, notice: t('settings.notifHintBlocked'), repair: false, style: true });
  await settings.setSwitch(true);
  assert.deepEqual(settings.view(), { badge: t('settings.notifStateDesktop'), row: true, checked: true, disabled: false,
    notice: null, repair: false, style: false });
  await settings.close();
});

test('a failure shown on top is not reported as blocked system notifications once Show on Top is off', async () => {
  setLocale('en');
  main.reset();
  const settings = await openSettings();
  bridge.sendResult = { ok: false, reason: 'desktop-unavailable' };
  assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: false, reason: 'desktop-unavailable' });
  assert.deepEqual(await settings.populate(), { badge: t('settings.notifStateBlocked'), row: true, checked: true,
    disabled: false, notice: t('settings.notifHintDesktopFailed'), repair: false, style: false });

  // Off, with system notifications that work: nothing has failed on that path.
  await settings.setSwitch(false);
  assert.deepEqual(settings.view(), { badge: t('settings.notifStateNative'), row: true, checked: false, disabled: false,
    notice: null, repair: false, style: true });
  assert.equal(getNotificationStatus().lastError, null);
  assert.equal(getNotificationStatus().canDeliver, true);
  assert.equal(settings.toggle.getAttribute('aria-describedby'), 'settings-notifications-ontop-hint');

  // Back on, that path's own last result is still the failure, and its notice says to press
  // Test again; one shown on top clears it.
  main.flip(true);
  await settle();
  assert.equal(settings.view().notice, t('settings.notifHintDesktopFailed'));
  bridge.sendResult = { ok: true, id: '3', delivery: 'desktop' };
  assert.deepEqual(await sendTestNotification('Test', 'Body'), { ok: true });
  assert.equal((await settings.populate()).badge, t('settings.notifStateDesktop'));
  await settings.close();
});

test('a send answered after the switch flipped counts for the path it went down, or the one main names', async () => {
  setLocale('en');
  main.reset({ enabled: false });
  const settings = await openSettings();
  await settings.populate();
  let answer;
  bridge.notify = () => new Promise((resolve) => { answer = resolve; });
  const pendingAlert = (tag) => assert.equal(notify('Title', 'Body', tag), true);
  const native = { badge: t('settings.notifStateBlocked'), row: true, checked: false, disabled: false,
    notice: t('settings.notifHintBlocked'), repair: false, style: true };

  // An answer that names no path belongs to the path the send went down, whenever it arrives: a
  // refused system notification answered after Show on Top was turned on is still the system
  // path's failure, not the path switched to.
  pendingAlert('TPT9596-refused-late');
  await settings.setSwitch(true);
  answer({ ok: false, reason: 'failed' });
  await settle();
  assert.equal((await settings.populate()).badge, t('settings.notifStateDesktop'));
  assert.equal(settings.view().notice, null);
  await settings.setSwitch(false);
  assert.deepEqual(settings.view(), native);

  // One the OS had not answered yet when Show on Top was turned on: main shows it on top of other
  // apps instead and answers for that path — here a banner it could not show.
  pendingAlert('TPT9596-moved-failed');
  await settings.setSwitch(true);
  answer({ ok: false, reason: 'desktop-unavailable' });
  await settle();
  assert.equal((await settings.populate()).notice, t('settings.notifHintDesktopFailed'));

  // Moved and shown: that clears the failure shown on top, and only that one.
  await settings.setSwitch(false);
  pendingAlert('TPT9596-moved-shown');
  await settings.setSwitch(true);
  answer({ ok: true, id: '4', delivery: 'desktop' });
  await settle();
  assert.deepEqual(await settings.populate(), { badge: t('settings.notifStateDesktop'), row: true, checked: true,
    disabled: false, notice: null, repair: false, style: false });
  await settings.setSwitch(false);
  assert.deepEqual(settings.view(), native, 'the refused system notification is still the last on its path');
  assert.deepEqual(main.writes, [true, false, true, false, true, false]);
  await settings.close();
});

test('a write that never reached the flag puts the switch back; one that could not be saved keeps it and says so', async () => {
  setLocale('en');
  main.reset();
  const settings = await openSettings();
  await settings.populate();

  main.answer = () => ({ ok: false, reason: 'untrusted_sender' });
  await settings.setSwitch(false);
  assert.deepEqual(main.writes, [false]);
  assert.equal(settings.view().checked, true, 'the flag never changed');
  assert.deepEqual(settings.toasts, [{ message: t('settings.notifOnTopFailed'), kind: 'error' }]);

  main.answer = () => { throw new Error('ipc closed'); };
  await settings.setSwitch(false);
  assert.equal(settings.view().checked, true);
  assert.equal(settings.toasts.at(-1).message, t('settings.notifOnTopFailed'));

  // Applied live, but the settings file could not be written.
  main.answer = (on) => { main.flip(on); return { ok: false, enabled: on, reason: 'EACCES' }; };
  await settings.setSwitch(false);
  assert.equal(settings.view().checked, false, 'the live choice is what the switch shows');
  assert.equal(settings.view().badge, 'system');
  assert.deepEqual(settings.toasts.at(-1), { message: t('settings.notifOnTopNotSaved'), kind: 'error' });
  assert.equal(settings.toasts.length, 3);
  await settings.close();
});

test('a flip from the menu or the banner reaches an open Settings dialog, and only an open one', async () => {
  setLocale('en');
  main.reset();
  const status = bridge.notifyStatus;
  const settings = await openSettings();
  const closed = await openSettings({ open: false });
  try {
    await settings.populate();
    main.flip(false);
    assert.equal(settings.toggle.checked, false, 'the switch follows at once, before the status re-read');
    await settle();
    assert.deepEqual(settings.view(), { badge: 'system', row: true, checked: false, disabled: false,
      notice: null, repair: false, style: true });
    assert.deepEqual(main.writes, [], 'following a flip writes nothing back');
    main.flip(true);
    assert.equal(settings.toggle.checked, true);
    await settle();
    await settings.close();

    await closed.populate();
    let reads = 0;
    bridge.notifyStatus = async () => { reads += 1; return main.status(); };
    main.flip(false);
    await settle();
    assert.equal(reads, 0, 'a closed dialog re-reads on its next open instead');
    assert.equal(closed.toggle.checked, true);
    // Its next open shows the flip at once, before any read answers.
    closed.el('settings-modal').classList.add('open');
    const reopened = closed.startPopulate();
    assert.equal(closed.toggle.checked, false);
    await reopened;
  } finally {
    bridge.notifyStatus = status;
    await settings.close();
    await closed.close();
  }
});

test('notifications.js keeps the choice main last stated, from every channel', async () => {
  const originals = { ...bridge };
  try {
    main.reset();
    await refreshNotificationStatus();
    assert.equal(canSetNotificationsOnTop(), true);
    assert.equal(getNotificationsOnTop(), true);
    assert.equal(getNotificationStatus().onTop, true);

    // A write is the known choice at once; main's answer confirms it. The delivery it leads to
    // comes with the next status read.
    const write = setNotificationsOnTop(false);
    assert.equal(getNotificationsOnTop(), false, 'at once');
    assert.deepEqual(await write, { ok: true, enabled: false });
    assert.deepEqual(main.writes, [false]);
    await refreshNotificationStatus();
    assert.equal(getNotificationStatus().onTop, false);
    assert.equal(getNotificationStatus().delivery, 'native');
    await setNotificationsOnTop('yes');
    assert.deepEqual(main.writes, [false, false], 'only a real true switches it on');

    // A read asked before a write answers for the moment before it: it never undoes the write.
    let answer;
    const quick = bridge.getNotificationsOnTop;
    bridge.getNotificationsOnTop = () => new Promise((resolve) => { answer = resolve; });
    const read = readNotificationsOnTop();
    const turnOn = setNotificationsOnTop(true);
    answer({ ok: true, enabled: false });
    assert.equal(await read, true);
    await turnOn;
    assert.equal(getNotificationsOnTop(), true);
    // Nor a broadcast (the banner's box, the menu, another window's switch).
    const status = bridge.notifyStatus;
    bridge.notifyStatus = () => new Promise((resolve) => { answer = resolve; });
    const statusRead = refreshNotificationStatus();
    main.flip(false);
    answer({ delivery: 'desktop', available: true, onTop: true });
    await statusRead;
    assert.equal(getNotificationsOnTop(), false);
    bridge.notifyStatus = status;
    bridge.getNotificationsOnTop = quick;

    // A write that never reached the flag puts back the choice main kept.
    main.answer = () => ({ ok: false, reason: 'untrusted_sender' });
    assert.deepEqual(await setNotificationsOnTop(true), { ok: false, reason: 'untrusted_sender' });
    assert.equal(getNotificationsOnTop(), false);
    main.answer = null;

    // Main without a controller has no choice; an older preload without the quick read keeps the
    // one known before.
    main.readAnswer = () => ({ ok: false, reason: 'unavailable' });
    assert.equal(await readNotificationsOnTop(), null);
    main.readAnswer = null;
    assert.equal(await readNotificationsOnTop(), false);
    delete bridge.getNotificationsOnTop;
    main.enabled = true;
    assert.equal(await readNotificationsOnTop(), false);
    bridge.getNotificationsOnTop = quick;
    assert.equal(await readNotificationsOnTop(), true);

    // Every listener hears each change after the choice already holds it.
    const heard = [];
    const stop = onNotificationsOnTopChange((enabled) => heard.push([enabled, getNotificationsOnTop()]));
    main.flip(false);
    main.flip(true);
    stop();
    main.flip(false);
    assert.deepEqual(heard, [[false, false], [true, true]]);

    const { setNotificationsOnTop: writer } = bridge;
    delete bridge.setNotificationsOnTop;
    assert.equal(canSetNotificationsOnTop(), false);
    assert.deepEqual(await setNotificationsOnTop(true), { ok: false, reason: 'unsupported' });
    bridge.setNotificationsOnTop = writer;
  } finally {
    Object.assign(bridge, originals);
    main.answer = null;
    main.readAnswer = null;
  }
});

test('the duplicate-copies hint counts copies in every locale and no longer points below', () => {
  const key = 'settings.notifHintDuplicateBundles';
  const volumeKey = 'settings.notifHintDuplicateBundlesWithVolume';
  const expected = {
    en: { 1: /^1 other copy of TipATask is registered /, 8: /^8 other copies of TipATask are registered / },
    uk: { 1: /зареєстровано 1 іншу копію TipATask/, 2: /зареєстровано 2 інші копії TipATask/, 8: /зареєстровано 8 інших копій TipATask/,
      21: /зареєстровано 21 іншу копію TipATask/, 22: /зареєстровано 22 інші копії TipATask/, 12: /зареєстровано 12 інших копій TipATask/ },
    zh: { 1: /还有 1 个 TipATask 副本/, 8: /还有 8 个 TipATask 副本/ },
    es: { 1: /^Hay 1 copia más de TipATask registrada /, 8: /^Hay otras 8 copias de TipATask registradas / },
  };
  try {
    for (const [locale, counts] of Object.entries(expected)) {
      setLocale(locale);
      for (const [count, pattern] of Object.entries(counts)) {
        const plain = tc(key, Number(count));
        const withVolume = tc(volumeKey, Number(count), { volume: 'TipATask 0.9.19-arm64' });
        assert.match(plain, pattern, `${locale} ${count}`);
        assert.match(withVolume, pattern, `${locale} ${count} with a disk`);
        assert.ok(withVolume.includes('TipATask 0.9.19-arm64'), `${locale}: the disk is named`);
        for (const text of [plain, withVolume]) {
          assert.doesNotMatch(text, /\{|\}/, `${locale} ${count}: no placeholder left`);
          assert.doesNotMatch(text, /\(ies\)|\(s\)|\(и\)/, `${locale} ${count}: no bracketed plural`);
          assert.doesNotMatch(text, /\bbelow\b|нижче|下方|\babajo\b|a continuación/, `${locale} ${count}: Repair sits beside the text`);
        }
      }
      // The unpluralized keys are gone, so no caller can render a raw key or a stale string.
      assert.equal(key in LOCALES[locale], false);
      assert.equal(volumeKey in LOCALES[locale], false);
    }
    assert.ok(`${key}.few` in LOCALES.uk && `${volumeKey}.few` in LOCALES.uk);
  } finally {
    setLocale('en');
  }
});

test('the switch label, its hint and both failure toasts are translated in every locale', () => {
  for (const key of ['settings.notifOnTop', 'settings.notifOnTopHint', 'settings.notifOnTopFailed', 'settings.notifOnTopNotSaved']) {
    for (const [locale, table] of Object.entries(LOCALES)) {
      assert.ok(table[key]?.trim(), `${locale}.${key}`);
      if (locale !== 'en') assert.notEqual(table[key], LOCALES.en[key], `${locale}.${key} is translated`);
    }
  }
  // A short label and a one-line hint: one sentence, no line break.
  // (TPT9559) One term for the one flag: the label is the View ▸ Notifications item's own name,
  // the one the notification card quotes when the flag is off.
  assert.equal(LOCALES.en['settings.notifOnTop'], 'Show on top of other apps');
  for (const [locale, table] of Object.entries(LOCALES)) {
    const menuItem = table['notifCenter.desktopDisabled'].match(/[“«]([^”»]+)[”»]/)?.[1];
    assert.ok(menuItem, `${locale}: notifCenter.desktopDisabled quotes the menu item`);
    assert.equal(table['settings.notifOnTop'].toLowerCase(), menuItem.toLowerCase(), `${locale}: the switch carries the menu item's name`);
    assert.ok(table['settings.notifOnTop'].length <= 40, `${locale}: short label`);
    const hint = table['settings.notifOnTopHint'];
    assert.doesNotMatch(hint, /\n/, `${locale}: one line`);
    assert.equal((hint.match(/[.。]/g) || []).length, 1, `${locale}: one sentence`);
    assert.ok(hint.length <= 60, `${locale}: short hint`);
  }
  // The rows call them notifications: "alert" is macOS's name for a notification style (the
  // style notice quotes it) and "banner" its other style, so neither names Task App's own.
  for (const key of ['settings.notifDesktopHint', 'settings.notifOnTop', 'settings.notifOnTopHint',
    'settings.notifStateDesktop', 'settings.notifHintDesktopFailed']) {
    assert.doesNotMatch(LOCALES.en[key], /alert|banner/i, key);
  }
  // No copy says alerts "still arrive as desktop banners" while the switch is off: they never do.
  for (const [locale, table] of Object.entries(LOCALES)) {
    for (const key of ['settings.notifHintFallback', 'settings.notifHintFallbackCheck']) {
      assert.equal(key in table, false, `${locale}.${key} is gone`);
    }
  }
  assert.match(source, /\['settings-notifications-ontop-label', 'settings\.notifOnTop'\]/);
  assert.match(source, /\['settings-notifications-ontop-hint', 'settings\.notifOnTopHint'\]/);
});

test('the localized dialog names the switch and its hint in every locale', async () => {
  main.reset();
  const settings = await openSettings();
  try {
    for (const locale of Object.keys(LOCALES)) {
      setLocale(locale);
      settings.localize();
      assert.equal(settings.el('settings-notifications-ontop-label').textContent, LOCALES[locale]['settings.notifOnTop'], locale);
      assert.equal(settings.el('settings-notifications-ontop-hint').textContent, LOCALES[locale]['settings.notifOnTopHint'], locale);
    }
    setLocale('en');
    settings.localize();
    const label = settings.el('settings-notifications-ontop-label');
    assert.equal(label.textContent, 'Show on top of other apps');
    assert.equal(label.getAttribute('for'), 'settings-notifications-ontop', 'the label names the switch');
    assert.equal(settings.el('settings-notifications-ontop-hint').textContent, 'When off, your system shows notifications instead.');
  } finally {
    setLocale('en');
    await settings.close();
  }
});
