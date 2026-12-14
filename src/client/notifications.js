import { getLocale } from './i18n.js';
import { activateLocalNotification, dismissTaskCards, notificationProjectPath, removeLocalNotification, taskNotificationTags } from './notification-center.js';

const _lastNotifiedAt = new Map();
const DEBOUNCE_MS = 30000;
// (C1138) Web Notification API replaces an on-screen banner whenever a new one shares the same
// `tag` (spec behavior — unlike Electron's main-process Notification, which gets a fresh random
// `id` per `new Notification()` call regardless of `tag` and so never collides this way, see
// tt-notifications.md § C1138). A per-call-unique suffix on the *browser-facing* tag stops that
// replacement; `_lastNotifiedAt`/`_clickHandlers` stay keyed on the real (unsuffixed) tag below,
// since debounce/click-routing must still dedupe/route by task, not by individual banner.
let _notifySeq = 0;
const _notificationSession = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const _desktopDelivery = () => typeof window !== 'undefined' && window.electronAPI?.notificationDelivery === 'desktop';
// (C1057) tag -> onClick, main-process transport only — Electron's Notification has no
// `onclick`/`tag` of its own, so the click bridge (notify:clicked IPC) needs somewhere to
// look the callback up by the tag we sent it.
const _clickHandlers = new Map();
// Retain browser instances and desktop callback identities until their surface closes.
const _deliveries = new Map();
function releaseDelivery(key) {
  _clickHandlers.delete(key);
  _deliveries.delete(key);
}

export function dismissTaskNotifications(taskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) return;
  const projectPath = notificationProjectPath();
  const tags = taskNotificationTags(taskId);
  dismissTaskCards(taskId, projectPath);
  for (const [key, entry] of _deliveries) {
    if (entry.projectPath !== projectPath || !tags.has(entry.tag)) continue;
    releaseDelivery(key);
    if (entry.notification) {
      entry.notification.onclick = null;
      entry.notification.onclose = null;
      entry.notification.onerror = null;
      try { entry.notification.close(); } catch (_) {}
    }
  }
  // Invoke before a fresh completion send. Main scopes the removal to the sender's
  // bound project and removes all matching entries in one publish, including overflow.
  try {
    const result = window.electronAPI?.dismissTaskNotifications?.(taskId);
    Promise.resolve(result).catch((err) => debugNotifyLog('task notification dismissal failed', taskId, err));
  } catch (err) { debugNotifyLog('task notification dismissal failed', taskId, err); }
}
let _bridgeInstalled = false;

// Electron click/dismiss bridge from main's shared alert registry. Installed on the first
// notify() and at boot (index.js), so alerts that only exist as mirrored in-app cards (TPT484)
// still route their clicks and dismissals back to this window.
export function ensureNotificationBridge() {
  if (_bridgeInstalled || typeof window === 'undefined' || typeof window.electronAPI?.onNotificationClick !== 'function') return;
  _bridgeInstalled = true;
  window.electronAPI.onNotificationClick((payload = {}) => {
    const { tag: clickedTag, notificationId: clickedId, projectPath, cardSeq } = payload || {};
    // (C1069) Payload names the project that RAISED the notif. A mismatch means this
    // renderer got reloaded into a different project since the banner went up (e.g.
    // project:open target:'current') — acting on it would open a terminal on the wrong
    // board. Null on EITHER side is NOT a mismatch: a setup window adopted via
    // adoptProjectIntoWindow() has a project in main but no ?projectPath= in its URL.
    let mine = null;
    try { mine = window.electronAPI.getProjectPath?.() ?? null; } catch (_) { mine = null; }
    if (projectPath && mine && projectPath !== mine) return;
    const key = clickedId || clickedTag;
    const cb = key && _clickHandlers.get(key);
    if (clickedId) releaseDelivery(clickedId);
    // (TPT484) One alert, one action: the notify() callback when registered, otherwise the
    // mirrored in-app card's own onClick. Either way the local card goes too.
    const scope = [clickedTag, projectPath || notificationProjectPath(), { upTo: cardSeq ?? null }];
    if (cb) {
      removeLocalNotification(...scope);
      _dispatchNotificationClick(cb);
    } else {
      activateLocalNotification(...scope);
    }
  });
  window.electronAPI.onNotificationDismiss?.(({ notificationId: id, tag, projectPath, keepCard, cardSeq } = {}) => {
    if (id) releaseDelivery(id);
    // keepCard: a newer send replaced this callback identity, or the on-top setting was turned
    // off (cards fall back to this window's local list). Otherwise the alert is gone everywhere.
    if (!keepCard && tag) removeLocalNotification(tag, projectPath || notificationProjectPath(), { upTo: cardSeq ?? null });
  });
}

// Every category supplies its destination through onClick. Completion provides the terminal
// action; attention, activity, objective, and test banners retain their own destinations.
function _dispatchNotificationClick(onClick, focusWindow = false) {
  if (focusWindow) { try { window.focus(); } catch (_) {} }
  if (typeof onClick === 'function') { try { onClick(); } catch (_) {} }
}

// (C1058) Per-category user preference — terminal-prompt and Objective-Chat-completion
// notifications are gated independently, since a user may want one without the other.
// localStorage value is 'on' | 'off'; unset (or an unknown category) defaults to 'on'.
export const NOTIFY_PREF_KEYS = {
  attention: 'tipatask-notify-attention',
  objective: 'tipatask-notify-objective',
  // (C1355) Task-completion notifications — see completion-notifications.js. No Settings
  // toggle exists for this category either (same as attention/objective post-C1177), so it
  // joins the one-time cleanup below rather than risking a stale 'off' muting it forever.
  completed: 'tipatask-notify-completed',
  // (TPT12) Someone-else-changed-this-task notifications — see activity-notifications.js.
  // Deliberately NOT added to the C1177 cleanup below: that block exists to purge a stale
  // 'off' left behind by a Settings toggle that was removed. This key is brand new and has
  // never had a toggle, so it has no stale value to purge — adding it there would instead
  // silently wipe a future toggle's 'off' choice on every module load.
  activity: 'tipatask-notify-activity',
};
// Tag used by the Settings-modal "Test" button — never gated by a category pref, always
// re-armable so repeated presses keep firing.
export const TEST_TAG = 'tipatask-test';

// (C1177) The Settings-modal category toggles that wrote these keys were removed — the pref API
// (isNotifyEnabled/setNotifyEnabled) and notify()'s category gate stay, in case a future UI wants
// them back, but with no toggle left a stale 'off' from before this change would mute a category
// forever with no way to undo it. One-time cleanup at module load so nobody stays silently muted.
try {
  if (_hasLocalStorage()) {
    localStorage.removeItem(NOTIFY_PREF_KEYS.attention);
    localStorage.removeItem(NOTIFY_PREF_KEYS.objective);
    localStorage.removeItem(NOTIFY_PREF_KEYS.completed);
  }
} catch (_) { /* ignore */ }

// (C1073) Tag for Objective-Chat completion notifications. The Electron click bridge can only look
// an onClick up BY TAG (_clickHandlers below), so an untagged objective notification had no click
// target at all there — clicking it foregrounded the window but never routed to the finished
// session's sub-tab. Tab-scoped: two completions in the same tab within 30s dedup (desired — same
// session, same destination), different tabs stay independent. Null for a falsy tabId, since an
// untagged notification degrades to today's (broken-on-Electron, fine-on-Web) behavior rather than
// every tab sharing one 'objective-undefined' tag.
export function objectiveTag(tabId) {
  return tabId ? `objective-${tabId}` : null;
}

// (C1058) Most recent failure reported by the Electron main-process transport (e.g.
// Notification.isSupported() === false on this OS) — surfaced in the Settings modal instead of
// failing silently, since that silence is exactly what made "zero notifications ever" invisible
// (see ai/architecture/tt-notifications.md § Transport selection and status).
// One per delivery path, because "Show on Top" switches between two that fail independently:
// `desktop` (on: shown on top of other apps) and `native` (off: system notifications). A send's
// answer sets or clears only its own path's entry (_noteSendAnswer()), and
// getNotificationStatus() reports only the path in use, so after the switch flips, a failure on
// the path just left never reads as a failure of the one now in use. null once a send on that
// path succeeds, or before any attempt on it has been made.
const _transportErrors = { desktop: null, native: null };

// (C1125/C1141) main.js's notify:status result, folded in once at module load below — a
// distinct, more specific condition than a generic lastError, surfaced separately in
// getNotificationStatus() so the Settings hint can name the actual cause. `signed` is whether
// the bundle was ever code-signed at all (C1125); `valid` is whether that signature's seal is
// still intact right now (C1141 — a signed bundle that later wrote a file inside itself breaks
// its own seal, which macOS treats identically to unsigned: no Notification Center
// registration). Both null until the one-shot notifyStatus() call below resolves.
let _bundleSignature = { signed: null, valid: null, reason: null };

// (C1355) Duplicate-LaunchServices-claimant info, folded in alongside `_bundleSignature` below —
// `conflicts` is a count (null = unknown/not darwin+packaged), `installerVolumes` names any live
// conflict under `/Volumes` (the actionable case: a mounted installer DMG). Purely informational
// — never gates delivery, only enriches the `not-registered` Settings hint with the actual cause.
let _lsConflicts = { conflicts: null, installerVolumes: [] };

// (C1125) A send that the OS silently dropped must not leave attention-notifications.js's
// prompt-signature ledger thinking the user was told — see notify()'s Electron `.then()` below.
// The tag IS the taskId on the attention path, which is the only caller that needs this.
const _failureListeners = new Set();
export function onNotifyFailed(cb) {
  _failureListeners.add(cb);
  return () => _failureListeners.delete(cb);
}

// (C1125) Permanent (not throwaway) stage-by-stage logger for the attention→notification path,
// gated behind a localStorage flag so it costs nothing by default. Replaces the task's own
// suggestion of temporary console.debug statements — those get deleted after one debug session
// and the next regression starts the investigation from zero again; this stays in the tree.
export function debugNotifyLog(...args) {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('tipatask-debug-notify') === 'on') {
      console.debug('[notify-debug]', ...args);
    }
  } catch (_) { /* no localStorage (e.g. node --test) */ }
}

function _hasLocalStorage() {
  try { return typeof localStorage !== 'undefined'; } catch (_) { return false; }
}

export function isNotifyEnabled(category) {
  const key = NOTIFY_PREF_KEYS[category];
  if (!key || !_hasLocalStorage()) return true;
  try { return localStorage.getItem(key) !== 'off'; } catch (_) { return true; }
}

export function setNotifyEnabled(category, on) {
  const key = NOTIFY_PREF_KEYS[category];
  if (!key || !_hasLocalStorage()) return;
  try { localStorage.setItem(key, on ? 'on' : 'off'); } catch (_) { /* ignore */ }
}

// (C1057) Electron main-process Notification, wired via preload.js/main.js. Bypasses the
// renderer permission model entirely — no dependence on setPermissionRequestHandler/
// setPermissionCheckHandler behaving as expected, and works for an unpackaged dev run too.
// Returns null outside Electron (or before the preload bridge exists), in which case notify()
// falls back to the Web Notification API below, unchanged from before this task.
function _electronNotify() {
  return (typeof window !== 'undefined' && typeof window.electronAPI?.notify === 'function')
    ? window.electronAPI.notify
    : null;
}

// (C1318) Registration state read from main.js's `notify:status` (`defaults read
// com.apple.ncprefs`) — the direct "is this bundle actually connected to usernoted right
// now" signal, would have caught all three notification regressions regardless of cause.
// true | false | null (unknown — non-Electron, non-darwin, `defaults` itself failed, or
// never checked). A fresh install legitimately has no entry until the FIRST successful send,
// so `false` here is a HINT surfaced in Settings, never something notify()/canDeliver hard-fails
// on by itself — see getNotificationStatus() below, which only escalates it to `canDeliver:
// false` once `signed`/`valid` are otherwise healthy (so it doesn't outrank a real cause).
let _ncRegistered = null;

// (TPT487) Delivery main reported on the last notify:status read: 'native' while "Show on Top"
// is off (transient OS notifications, so bundle health matters again), otherwise desktop.
let _statusDelivery = null;

// The saved "Show on Top" choice (true | false; null = unknown: outside Electron, not heard yet,
// or main has no desktop-notification controller). It alone decides the delivery: on is the
// desktop banner, off is native OS notifications — never the banner, even when the OS cannot
// deliver them. Everything main says about it keeps it current: a notify:status read, the quick
// notify:get-on-top read, a write's answer and the notify:on-top-changed broadcast (whichever
// control flipped it: the banner's "Show" box, View ▸ Notifications or a Settings switch).
let _onTopChoice = null;
// Bumped by every write and every broadcast. A read answers for the moment main took it, so a
// read asked before a later write or broadcast must not overwrite what that one said.
let _onTopEpoch = 0;
const _onTopListeners = new Set();

// A read's answer: the boolean choice, or null when main reports none (no controller).
function _noteReadOnTop(value, epoch) {
  if (epoch !== _onTopEpoch) return;
  _onTopChoice = typeof value === 'boolean' ? value : null;
}

// The path a send takes now: `desktop` while "Show on Top" is on, `native` while it is off (and
// always on a bridge without the desktop delivery marker). The choice main last stated decides;
// before main has stated one, the delivery of the last status read.
function _sendPath() {
  if (!_desktopDelivery()) return 'native';
  if (typeof _onTopChoice === 'boolean') return _onTopChoice ? 'desktop' : 'native';
  return _statusDelivery === 'native' ? 'native' : 'desktop';
}

// Records main's answer to one send under the path it belongs to: `error` is the failure
// reason, or null for a send that was shown. The answer names its path where it can — a shown
// send says `delivery: 'desktop'` or `'native'`, and `desktop-unavailable` is the failure of a
// send shown on top — because main can move a send across: a system notification the OS had
// not answered yet when "Show on Top" was turned on is shown on top instead, and answers as such.
// Any other answer belongs to `sentOn`, the path the send took (_sendPath() when it was sent).
function _noteSendAnswer(sentOn, result, error) {
  let path = sentOn;
  if (_desktopDelivery()) {
    if (result?.delivery === 'desktop' || result?.delivery === 'native') path = result.delivery;
    else if (result?.reason === 'desktop-unavailable') path = 'desktop';
  }
  _transportErrors[path] = error;
}

// What the bundle health says stops native OS notifications, or null: a bundle that was never
// signed outranks a broken seal, which outranks a missing Notification Center registration.
function _healthBlocker() {
  if (_bundleSignature.signed === false) return 'unsigned';
  if (_bundleSignature.valid === false) return 'seal-broken';
  return _ncRegistered === false ? 'not-registered' : null;
}

// (C1058) What the Settings-modal status row reads. (C1155: the nav-hamburger warning
// dot that used to read this too was removed along with the hamburger button itself.)
// `canDeliver` answers "can the OS receive a notification at all right now" — independent of
// whether the user has switched a category off, which is a deliberate choice, not a fault.
export function getNotificationStatus() {
  const electron = Boolean(_electronNotify());
  const hasWebApi = typeof Notification !== 'undefined';
  const transport = electron ? 'electron' : (hasWebApi ? 'web' : 'unsupported');
  const permission = electron ? 'granted' : (hasWebApi ? Notification.permission : 'unsupported');
  const native = _desktopDelivery() && _statusDelivery === 'native';
  if (_desktopDelivery() && !native) {
    // "Show on Top" on: banners do not depend on native registration or permissions, so a
    // blocked native path is never an error here — nor is a system notification that failed
    // while the switch was off. Only a send shown on top of other apps counts.
    const lastError = _transportErrors.desktop;
    return { transport: 'electron', delivery: 'desktop', permission: 'granted',
      canDeliver: !lastError, lastError,
      enabled: Object.fromEntries(Object.keys(NOTIFY_PREF_KEYS).map((key) => [key, isNotifyEnabled(key)])),
      onTop: _onTopChoice, conflicts: null, installerVolumes: [] };
  }
  // (C1141) valid===false (seal broken by a stray write inside the bundle) is exactly as fatal
  // to delivery as signed===false (never signed at all) — both mean usernoted refuses to
  // register the app with Notification Center. (C1318) `_ncRegistered === false` is the same
  // fatal outcome by direct observation rather than inferred cause — folded in at the same
  // rank, but only once signed/valid aren't already explaining it (_healthBlocker()).
  const healthBlocker = _healthBlocker();
  // Only a system notification's own failure counts here, never a send shown on top of other
  // apps: that one is reported while "Show on Top" is on.
  const sendError = _transportErrors.native;
  const canDeliver = electron ? (!sendError && !healthBlocker) : permission === 'granted';
  const lastError = healthBlocker || sendError;
  return {
    transport,
    ...(native ? { delivery: 'native' } : {}),
    permission,
    canDeliver,
    enabled: { attention: isNotifyEnabled('attention'), objective: isNotifyEnabled('objective'), completed: isNotifyEnabled('completed'), activity: isNotifyEnabled('activity') },
    onTop: _onTopChoice,
    lastError,
    // (C1355) Enriches the 'not-registered' case with the actual cause — never changes lastError
    // itself, since 'not-registered' is already correctly ranked below unsigned/seal-broken.
    conflicts: _lsConflicts.conflicts,
    installerVolumes: _lsConflicts.installerVolumes,
    registrationRepair: _lsConflicts.registrationRepair,
  };
}

// (C1318) Shared by the module-load fire-and-forget call below and the new
// refreshNotificationStatus() export — folds a raw `notify:status` IPC result into module
// state. Pulled out so a LATER refresh (Test button, Settings reopen) can update the same
// state a stale boot-time snapshot populated, instead of that snapshot being permanent for
// the renderer's whole lifetime.
function _foldSignatureStatus(status) {
  _statusDelivery = (status && status.delivery) || null;
  _bundleSignature = {
    signed: status ? status.signed !== false : null,
    valid: status && status.valid !== undefined ? status.valid !== false : null,
    reason: (status && status.reason) || null,
  };
  _ncRegistered = status && status.registered !== undefined ? status.registered : null;
  // (C1355)
  _lsConflicts = {
    conflicts: status && status.conflicts !== undefined ? status.conflicts : null,
    installerVolumes: (status && status.installerVolumes) || [],
    registrationRepair: status?.registrationRepair || null,
  };
}

// (C1318) Re-queries main.js's `notify:status` (which itself re-verifies the seal + the
// Notification Center registration on a TTL — see main.js's refreshBundleSignatureState) and
// re-folds the result, so a status read AFTER boot (Test button, reopening Settings) reflects
// current reality instead of the one-shot snapshot taken at module load. No-op (resolves
// immediately) outside Electron — the web transport has no bundle-signature concept at all.
// The answer also carries the Show on Top choice (`onTop`), noted unless a write or broadcast
// came after the read was asked.
export async function refreshNotificationStatus() {
  if (typeof window === 'undefined' || typeof window.electronAPI?.notifyStatus !== 'function') return;
  const epoch = _onTopEpoch;
  try {
    const status = await window.electronAPI.notifyStatus();
    _foldSignatureStatus(status);
    _noteReadOnTop(status?.onTop, epoch);
  } catch (_) { /* leave prior state — a failed refresh must not blank out a known-good read */ }
}

// Settings ▸ Notifications ▸ "Show on top of other apps" — the Show on Top flag. It is app-level
// and lives in main; only the Electron bridge can write it (browser mode has no always-on-top
// banner).
export function canSetNotificationsOnTop() {
  return typeof window !== 'undefined' && typeof window.electronAPI?.setNotificationsOnTop === 'function';
}

// The choice as last heard from main (true | false | null), synchronously: a switch renders it
// at once.
export function getNotificationsOnTop() {
  return _onTopChoice;
}

// Asks main for the choice on its own (notify:get-on-top), which answers at once — unlike
// notify:status, which waits for the bundle-health refresh while the flag is off. Resolves the
// choice known afterwards: without that bridge method, or when the read fails, the one known
// before.
export async function readNotificationsOnTop() {
  if (typeof window === 'undefined' || typeof window.electronAPI?.getNotificationsOnTop !== 'function') return _onTopChoice;
  const epoch = _onTopEpoch;
  try {
    const answer = await window.electronAPI.getNotificationsOnTop();
    if (typeof answer?.enabled === 'boolean' || answer?.reason === 'unavailable') _noteReadOnTop(answer.enabled, epoch);
  } catch (_) { /* keep what is known */ }
  return _onTopChoice;
}

// Calls `cb(enabled)` after each change main broadcasts, whichever control made it;
// getNotificationsOnTop() already returns the new choice by then. Returns the unsubscribe.
export function onNotificationsOnTopChange(cb) {
  _onTopListeners.add(cb);
  return () => _onTopListeners.delete(cb);
}

function _onTopChanged(change) {
  if (typeof change?.enabled !== 'boolean') return;
  _onTopEpoch += 1;
  _onTopChoice = change.enabled;
  for (const cb of [..._onTopListeners]) {
    try { cb(change.enabled); } catch (err) { debugNotifyLog('Show on Top listener failed', err); }
  }
}

// Writes that flag through main's one writer (the menu checkbox and the banner's "Show" box use
// it too). The new choice is the known one at once; main's answer confirms it, and for a write
// that never reached the flag the choice main still has is put back and read again. Resolves
// main's { ok, enabled }: `enabled` is the live choice, present even when it could not be saved
// for the next launch (ok: false); a call that never reached the writer has no `enabled`. The
// delivery that choice leads to comes with the next status read (Settings re-reads it).
export async function setNotificationsOnTop(on) {
  if (!canSetNotificationsOnTop()) return { ok: false, reason: 'unsupported' };
  const enabled = on === true;
  const before = _onTopChoice;
  _onTopEpoch += 1;
  const epoch = _onTopEpoch;
  _onTopChoice = enabled;
  let result;
  try { result = await window.electronAPI.setNotificationsOnTop(enabled); }
  catch (err) { result = { ok: false, reason: err?.message || 'failed' }; }
  if (!result || typeof result !== 'object') result = { ok: false, reason: 'failed' };
  if (typeof result.enabled === 'boolean') {
    _onTopEpoch += 1;
    _onTopChoice = result.enabled;
  } else {
    // Unless a broadcast has said something newer meanwhile.
    if (_onTopEpoch === epoch) _onTopChoice = before;
    await readNotificationsOnTop();
  }
  return result;
}

// Shared by the persistent Settings notice and the Repair toast. The result verifies
// LaunchServices claims only; Notification Center delivery still needs an app relaunch.
export function registrationRepairMessage(result, translate) {
  if (result?.ok) return translate('settings.notifRepairSucceeded');
  const registration = result?.registration;
  if (result?.outcome === 'blocked-installer') {
    const volumes = [...new Set((registration?.installerVolumes || []).map(p => p.split('/').slice(0, 3).join('/')))];
    return translate('settings.notifRepairEject', { volumes: volumes.join(', ') });
  }
  if (result?.outcome === 'verification-failed') {
    const paths = [...(registration?.conflictPaths || []), ...(registration?.stalePaths || [])];
    return paths.length
      ? translate('settings.notifRepairRemaining', { paths: paths.join(', ') })
      : translate('settings.notifRepairUnverified', { reason: result.reason || '' });
  }
  return translate('settings.notifRepairFailed', { reason: result?.reason || '' });
}

// On-demand verified repair; refresh on failures too so new blockers are not hidden.
export async function repairNotificationRegistration() {
  if (typeof window === 'undefined' || typeof window.electronAPI?.notifyRepairRegistration !== 'function') {
    return { ok: true, relaunchNeeded: false };
  }
  try {
    const result = await window.electronAPI.notifyRepairRegistration();
    await refreshNotificationStatus();
    return result;
  } catch (err) {
    return { ok: false, reason: err?.message || 'failed', relaunchNeeded: false };
  }
}

// (C1125/C1141/C1318) Fire-and-forget, same pattern as requestPermission()'s init-time call in
// index.js — checks once whether this bundle is code-signed, whether that signature's seal is
// still valid, and whether the bundle is actually registered with Notification Center, so the
// Settings badge/warning dot can read `blocked`/`unsigned`/`seal-broken`/`not-registered` from
// app start instead of only after a first failed notify() attempt. No-op outside Electron (no
// `notifyStatus` bridge method exists there).
// The Show on Top choice is also read on its own first (notify:get-on-top answers at once; this
// status read waits for the bundle-health refresh while the flag is off), and every change main
// broadcasts keeps it current from then on, while no Settings dialog is open too.
if (typeof window !== 'undefined' && typeof window.electronAPI?.onNotificationsOnTopChanged === 'function') {
  try { window.electronAPI.onNotificationsOnTopChanged(_onTopChanged); } catch (_) { /* reads still work */ }
}
readNotificationsOnTop();
refreshNotificationStatus();

console.debug('[notifications] status:', getNotificationStatus());

// Resolves to the permission that resulted: 'granted' | 'denied' | 'default' | 'unsupported'.
// No-op under Electron (the main-process transport needs no renderer permission at all) and
// only actually prompts when permission is still 'default' — re-requesting after 'denied' is
// impossible per spec, which is exactly what the Settings modal's hint text explains instead.
export async function requestPermission() {
  if (_electronNotify()) return 'granted';
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'default') {
    try { return await Notification.requestPermission(); } catch (_) { return Notification.permission; }
  }
  return Notification.permission;
}

// Returns true when the notification was handed to a transport, false on every early return
// (category disabled / no permission / still inside the 30s per-tag debounce).
export function notify(title, body, tag, options = {}) {
  if (options.category && !isNotifyEnabled(options.category)) return false;
  const send = _electronNotify();
  if (!send && (typeof Notification === 'undefined' || Notification.permission !== 'granted')) return false;
  if (tag) {
    const last = _lastNotifiedAt.get(tag) || 0;
    if (Date.now() - last < DEBOUNCE_MS) return false;
    _lastNotifiedAt.set(tag, Date.now());
  }
  if (send) {
    const notificationId = _desktopDelivery() ? `${_notificationSession}-${++_notifySeq}` : null;
    const handlerKey = notificationId || tag;
    // The path this send takes; main's answer may name another (_noteSendAnswer()).
    const sentOn = _sendPath();
    ensureNotificationBridge();
    if (handlerKey && options.onClick) _clickHandlers.set(handlerKey, options.onClick);
    if (handlerKey) _deliveries.set(handlerKey, { tag, projectPath: notificationProjectPath() });
    // (C1125) A send the OS drops must not stay "handed to a transport" forever from the
    // caller's point of view: re-arm the tag's debounce so a retry isn't blocked for 30s, and
    // tell any registered failure listener (attention-notifications.js un-records its
    // prompt-signature ledger entry) so the same prompt can notify again instead of being
    // silenced indefinitely by a send nobody ever saw.
    const onFailed = (reason, result = null) => {
      if (handlerKey && !_deliveries.has(handlerKey)) return;
      _noteSendAnswer(sentOn, result, reason || 'failed');
      if (handlerKey) releaseDelivery(handlerKey);
      if (tag) {
        _lastNotifiedAt.delete(tag);
        for (const cb of _failureListeners) { try { cb(tag); } catch (_) {} }
      }
    };
    try {
      // (C1058) Capture the IPC result instead of dropping it — it's how a Notification.
      // isSupported() === false failure on this OS reaches getNotificationStatus().lastError
      // rather than vanishing silently.
      Promise.resolve(send({ title, body, tag, taskId: tag, ...(notificationId ? { notificationId, category: options.category, locale: getLocale() } : {}) }))
        .then((result) => {
          // (C1141) This IPC result was never logged before — the single most useful line
          // missing when diagnosing a banner that never appeared (was it ok:true and macOS
          // dropped it, or did main.js already know why it wouldn't deliver?).
          debugNotifyLog('notify:show resolved', tag, result);
          if (result && result.ok === false) onFailed(result.reason, result);
          // (TPT480) Desktop banners turned off in the Settings menu: a deliberate no-op, not a
          // transport failure. No banner exists to click, so drop its handler.
          else if (result && result.delivery === 'disabled') { if (handlerKey) releaseDelivery(handlerKey); }
          else _noteSendAnswer(sentOn, result, null);
        })
        .catch(() => onFailed('failed'));
    } catch (_) { onFailed('failed'); }
    return true;
  }
  try {
    // (C1138) Suffixed tag so a second banner for the same task (changed promptText re-notify,
    // debounce already cleared) doesn't silently replace the first on screen — see module note.
    const n = new Notification(title, { body, tag: tag ? `${tag}-${++_notifySeq}` : undefined, requireInteraction: true });
    const key = n;
    _deliveries.set(key, { tag, projectPath: notificationProjectPath(), notification: n });
    if (options.onClick) _clickHandlers.set(key, options.onClick);
    n.onclick = () => _dispatchNotificationClick(_clickHandlers.get(key), true);
    n.onclose = n.onerror = () => {
      releaseDelivery(key);
      n.onclick = n.onclose = n.onerror = null;
    };
  } catch (_) { return false; }
  return true;
}

export function clearDebounce(tag) {
  if (!tag) return;
  _lastNotifiedAt.delete(tag);
  _clickHandlers.delete(tag);
}

// (C1058) Settings-modal "Test" button. Deliberately bypasses notify()'s category gate (a test
// notification must always fire so it can prove the transport works), prompts for permission
// first when it's still 'default', and awaits the real transport result so the button can
// report *why* it failed instead of doing nothing — the exact failure mode this task fixes.
export async function sendTestNotification(title, body) {
  clearDebounce(TEST_TAG);
  const send = _electronNotify();
  if (!send) {
    if (typeof Notification === 'undefined') return { ok: false, reason: 'unsupported' };
    if (Notification.permission === 'default') await requestPermission();
    if (Notification.permission !== 'granted') return { ok: false, reason: Notification.permission };
    try {
      // (C1138) Suffixed same as notify()'s web path — repeated Test-button presses must not
      // replace each other's banner.
      const n = new Notification(title, { body, tag: `${TEST_TAG}-${++_notifySeq}`, requireInteraction: true });
      n.onclick = () => { try { window.focus(); } catch (_) {} };
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err?.message || 'failed' };
    }
  }
  // (C1318) A Test press must report CURRENT reality, not whatever the boot-time snapshot
  // said — a seal broken (or repaired) since app launch would otherwise report a stale
  // reason. main.js's own notify:status re-verifies on the same call (TTL'd there too).
  await refreshNotificationStatus();
  // The path this Test takes; main's answer may name another (_noteSendAnswer()).
  const sentOn = _sendPath();
  try {
    const result = await send({ title, body, tag: TEST_TAG, taskId: TEST_TAG, ...(_desktopDelivery() ? { notificationId: `${_notificationSession}-${++_notifySeq}`, locale: getLocale() } : {}) });
    // (TPT480) Setting off — report it so the Test button explains why nothing appeared.
    if (result && result.delivery === 'disabled') return { ok: false, reason: 'desktop-disabled' };
    const reason = (result && result.ok === false) ? (result.reason || 'failed') : null;
    _noteSendAnswer(sentOn, result, reason);
    return reason ? { ok: false, reason } : { ok: true };
  } catch (err) {
    _noteSendAnswer(sentOn, null, 'failed');
    return { ok: false, reason: err?.message || 'failed' };
  }
}
