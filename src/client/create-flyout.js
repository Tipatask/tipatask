// ── Create flyout (TPT9390) ──
// The left menu's Create item is a menu button. Its menu opens to the right of the menu rail and
// lists the Create modes (create-modes.js) — New Objective and New Task, each with a one-line
// hint. A pick opens the Create modal (objective-modal.js) in that mode; that part is the page's,
// and template.html passes it in as `onSelect(mode)`. This module owns the menu alone: its DOM,
// the three ways it opens (click, hover, keyboard), where it sits and when it closes.
//
// (TPT9600) Under New Objective the menu lists the objective sessions that are not saved yet —
// one row each, with the session's title and its own mark. (TPT9665) There are two marks, the two
// its tab header in the Create modal shows: the planning spinner while the plan runs and, once it is
// in, the green tick (session-tick.js). A row in neither state shows no mark at all. The page says
// which sessions those are (syncCreateFlyout()'s `sessions`); a row's pick is `onSelect('objective',
// sessionId)`.
// (TPT9601) The New Objective entry itself stands for the new-objective prompt alone — the
// objective tab that was not submitted yet: it carries no session's status, and it is the current
// entry only while that prompt is what the Create modal shows.
//
// The menu is a child of <body>, not of the rail: #left-nav-panel clips its content, and the menu
// has to paint over whatever is beside the rail — the board, the Create modal, a task terminal.
// styles.css puts it at the rail's edge (expanded, collapsed, narrow window); only its vertical
// position is computed here, from the Create item.
//
// (TPT9434) The task workspace (task-edit-modal.js) is a dialog-focus.js layer that keeps the
// left menu live as one of its portals. dialog-focus.js admits this menu to whichever layer holds
// the Create item (its trigger names it in aria-controls), so the menu opens over the workspace on
// every pane — Edit, Agent Terminal, Chat — without being made inert or having focus pulled back
// out of it. Only a layer that covers the Create item (Settings, a confirm) keeps it shut.
import { t } from './i18n.js';
import { hasOpenDialog, isBehindDialog } from './dialog-focus.js';
import { CREATE_MODES, createMode } from './create-modes.js';
import { SESSION_TICK } from './session-tick.js';

export const CREATE_FLYOUT_ID = 'create-flyout';
export const CREATE_FLYOUT_MENU_ID = 'create-flyout-menu';
// Hover intent. Opening waits long enough that a pointer crossing the item on its way somewhere
// else opens nothing; closing waits long enough for the trip from the item across to the menu.
export const HOVER_OPEN_MS = 140;
export const HOVER_CLOSE_MS = 260;
const WINDOW_EDGE = 8; // kept clear between the menu and the window's top and bottom
const LIFT = 6;        // the menu's own padding: its first entry sits level with the Create item

let _trigger = null;
let _onSelect = null;
// How the open menu was opened — 'hover' | 'click' | 'keyboard' — and null while it is closed.
// A hover menu follows the pointer; the other two stay until they are dismissed.
let _via = null;
let _openTimer = null;
let _closeTimer = null;
let _globalsBound = false;

// Everything the menu offers: a Create mode's entry, or a session's row.
const ITEM_SELECTOR = '.create-flyout-item, .create-flyout-session';
let _sessionRowCount = 0; // numbers the ids a session row's name and description hang on

function host() {
  return typeof document === 'undefined' ? null : document.getElementById(CREATE_FLYOUT_ID);
}

// The Create modes' entries: New Objective and New Task.
function entries() {
  return [...(host()?.querySelectorAll('.create-flyout-item') || [])];
}

// Every menu item in the order the menu shows it — the entries, with the session rows between
// them. The arrow keys walk this list.
function items() {
  return [...(host()?.querySelectorAll(ITEM_SELECTOR) || [])];
}

function isNode(value) {
  return !!value && typeof value.nodeType === 'number';
}

// The menu or its button: the two places the menu's own pointer and keyboard handling live.
function inside(target) {
  return isNode(target) && (!!host()?.contains(target) || !!_trigger?.contains(target));
}

export function isCreateFlyoutOpen() {
  const el = host();
  return !!el && !el.hidden;
}

function cancelOpen() {
  if (_openTimer) clearTimeout(_openTimer);
  _openTimer = null;
}

function cancelClose() {
  if (_closeTimer) clearTimeout(_closeTimer);
  _closeTimer = null;
}

/**
 * Where the menu's top edge goes: level with the Create item, pulled up as far as it takes to
 * keep the menu's foot inside the window, and never above the window's top.
 */
export function createFlyoutTop({ anchorTop = 0, menuHeight = 0, viewportHeight = 0 } = {}) {
  const wanted = anchorTop - LIFT;
  return Math.round(Math.max(WINDOW_EDGE, Math.min(wanted, viewportHeight - menuHeight - WINDOW_EDGE)));
}

function place() {
  const el = host();
  if (!el || !_trigger) return;
  const top = createFlyoutTop({
    anchorTop: _trigger.getBoundingClientRect().top,
    menuHeight: el.getBoundingClientRect().height,
    viewportHeight: document.documentElement.clientHeight || window.innerHeight || 0,
  });
  if (el.style.getPropertyValue('--create-flyout-top') !== `${top}px`) el.style.setProperty('--create-flyout-top', `${top}px`);
}

// With many sessions the menu is taller than a short window and scrolls inside itself. The item
// the keyboard lands on comes into view there; nothing outside the menu moves.
function revealInMenu(item) {
  const box = host()?.querySelector('.create-flyout-menu');
  if (!box || box.scrollHeight <= box.clientHeight) return;
  const frame = box.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  // Clear of the box's border and padding, so the first and the last item land where they rest.
  const top = frame.top + box.clientTop + LIFT;
  const bottom = frame.bottom - box.clientTop - LIFT;
  if (rect.top < top) box.scrollTop -= top - rect.top;
  else if (rect.bottom > bottom) box.scrollTop += rect.bottom - bottom;
}

function focusItem(index) {
  const list = items();
  if (!list.length) return;
  const item = list[((index % list.length) + list.length) % list.length];
  item.focus({ preventScroll: true });
  revealInMenu(item);
}

// The page syncs the menu on every render and on every objective status event, so nothing here
// writes to the DOM unless the value changed.
function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function setAttr(el, name, value) {
  if (value === null) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

// (TPT9665) The ready mark is the tab's tick, an SVG (session-tick.js): it goes in when a row turns
// ready and out when it stops, and a sync that changes nothing leaves the drawn one as it is.
function setTick(mark, ready) {
  const drawn = mark.firstElementChild !== null;
  if (ready && !drawn) mark.innerHTML = SESSION_TICK;
  else if (!ready && drawn) mark.textContent = '';
}

// ── Session rows (TPT9600) ──

// What the page passed, as the rows need it: one entry per session id, in the page's order.
function sessionList(sessions) {
  const list = [];
  const seen = new Set();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = session && session.id != null ? String(session.id) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const running = !!session.running;
    list.push({
      id,
      title: String(session.title ?? '').replace(/\s+/g, ' ').trim(),
      state: running ? 'running' : session.ready ? 'ready' : '',
      current: !!session.current,
    });
  }
  return list;
}

// A row is named by its title alone; the status, while it has one, is its description. The mark
// is the status for the eye — a spinner while the plan runs, (TPT9665) the tick its tab header in
// the Create modal shows (session-tick.js) once the plan is in, nothing otherwise — and is named
// in the same words. The empty mark stays in the row: it is the first grid column's content, so
// the titles of rows with and without a status line up.
function buildSessionRow(id) {
  const n = ++_sessionRowCount;
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'create-flyout-session';
  row.setAttribute('role', 'menuitem');
  row.tabIndex = -1;
  row.dataset.sessionId = id;
  row.setAttribute('aria-labelledby', `create-flyout-session-${n}-title`);
  row.innerHTML = '<span class="create-flyout-session-mark" aria-hidden="true"></span>'
    + `<span class="create-flyout-session-title" id="create-flyout-session-${n}-title"></span>`
    + `<span class="create-flyout-session-status" id="create-flyout-session-${n}-status" hidden></span>`;
  return row;
}

function paintSessionRow(row, session) {
  setText(row.querySelector('.create-flyout-session-title'), session.title || t('nav.createFlyoutUntitled'));
  setAttr(row, 'data-state', session.state || null);
  const status = row.querySelector('.create-flyout-session-status');
  const label = session.state === 'running' ? t('nav.createFlyoutPlanning')
    : session.state === 'ready' ? t('nav.createFlyoutReady') : '';
  setText(status, label);
  setAttr(row, 'aria-describedby', session.state ? status.id : null);
  // (TPT9665) The mark: the spinner while planning, the tab's tick once ready, blank otherwise.
  // While it shows a status it is an image named in that status's words, and a tooltip; a blank
  // mark is hidden from assistive technology.
  const mark = row.querySelector('.create-flyout-session-mark');
  setTick(mark, session.state === 'ready');
  setAttr(mark, 'role', label ? 'img' : null);
  setAttr(mark, 'aria-label', label || null);
  setAttr(mark, 'title', label || null);
  setAttr(mark, 'aria-hidden', label ? null : 'true');
  if (row.classList.contains('is-current') !== session.current) row.classList.toggle('is-current', session.current);
  setAttr(row, 'aria-current', session.current ? 'true' : null);
}

// Brings the rows under New Objective in line with `list` (sessionList()): a row per session, in
// that order. Rows are kept by session id, so one that stays is the same button — a pointer or the
// keyboard resting on it is not disturbed by a status event for another session.
function syncSessionRows(el, list) {
  const group = el.querySelector('.create-flyout-sessions');
  if (!group) return;
  setAttr(group, 'aria-label', t('nav.createFlyoutSessions'));
  const kept = new Set(list.map(session => session.id));
  const gone = new Map([...group.children].map(row => [row.dataset.sessionId, row]));
  let slot = group.firstElementChild;
  for (const session of list) {
    // A row whose session is gone is stepped over, not moved past: moving a row that stays would
    // take the keyboard off it.
    while (slot && !kept.has(slot.dataset.sessionId)) slot = slot.nextElementSibling;
    let row = gone.get(session.id);
    if (row) gone.delete(session.id);
    else row = buildSessionRow(session.id);
    if (row === slot) slot = slot.nextElementSibling;
    else group.insertBefore(row, slot);
    paintSessionRow(row, session);
  }
  // A session that was saved or closed: its row goes. If the keyboard was on it, it moves to the
  // entry above the rows, so it is never left on a removed item with the menu still open.
  const hadFocus = [...gone.values()].includes(document.activeElement);
  for (const row of gone.values()) row.remove();
  if (hadFocus && !el.hidden) entries()[0]?.focus({ preventScroll: true });
  if (group.hidden !== !list.length) group.hidden = !list.length;
}

/**
 * Brings the menu up to date with the page: its strings in the project language, and which mode
 * the Create modal is showing (`current`: 'objective' | 'new_task' | null while it is closed).
 *
 * (TPT9600) `sessions` lists the objective sessions whose prompt was submitted and whose tasks
 * are not saved yet, in the order of the Create modal's session tabs:
 * `{ id, title, running, ready, current }` each. Every one gets a row under New Objective with
 * its title (cut with an ellipsis where the row ends), its own spinner (`running`) or (TPT9665)
 * the tick its tab header shows once its plan is in (`ready`, session-tick.js), each named in the
 * project language — a session that is neither shows no mark — and the current mark while the
 * Create modal shows that session (`current`). A session left out of the list loses its row.
 *
 * (TPT9601) One item is current at a time. While the modal shows the objective, that is the row
 * of the session on screen, and the New Objective entry only when no session is — the modal is
 * then on the new-objective prompt, which is what the entry opens. A plan that runs or waits to
 * be read is its session's news: the rows say it, the entry never does.
 */
export function syncCreateFlyout({ current = null, sessions = [] } = {}) {
  const el = host();
  if (!el) return;
  const list = sessionList(sessions);
  const sessionShown = list.some(session => session.current);
  setAttr(el.querySelector('.create-flyout-menu'), 'aria-label', t('nav.create'));
  for (const item of entries()) {
    const mode = createMode(item.dataset.mode);
    setText(item.querySelector('.create-flyout-label'), t(mode.labelKey));
    setText(item.querySelector('.create-flyout-hint'), t(mode.hintKey));
    const isCurrent = current === mode.mode && !(mode.mode === 'objective' && sessionShown);
    if (item.classList.contains('is-current') !== isCurrent) item.classList.toggle('is-current', isCurrent);
    setAttr(item, 'aria-current', isCurrent ? 'true' : null);
  }
  syncSessionRows(el, list);
  // A longer string or another session row can make the menu taller: keep its foot inside the
  // window.
  if (!el.hidden) place();
}

/**
 * Shows the menu. `via` is what opened it ('hover' | 'click' | 'keyboard'); `focus` moves the
 * keyboard into it ('first' | 'last'). Calling it on an open menu only updates those two.
 * False when there is no mounted menu, or the Create item is behind a dialog. A dialog that
 * keeps the Create item live — the task workspace — does not stop it: the menu opens over it.
 */
export function openCreateFlyout({ via = 'click', focus = null } = {}) {
  const el = host();
  if (!el || !_trigger?.isConnected || isBehindDialog(_trigger)) return false;
  cancelOpen();
  cancelClose();
  _via = via;
  if (el.hidden) {
    el.hidden = false;
    _trigger.setAttribute('aria-expanded', 'true');
    place();
  }
  if (focus) focusItem(focus === 'last' ? -1 : 0);
  return true;
}

/**
 * Hides the menu. Keyboard focus that was inside it goes back to the Create item, so it is never
 * left on a hidden entry. Returns whether the menu was open.
 */
export function closeCreateFlyout() {
  cancelOpen();
  cancelClose();
  _via = null;
  const el = host();
  if (!el || el.hidden) return false;
  const hadFocus = el.contains(document.activeElement);
  el.hidden = true;
  _trigger?.setAttribute('aria-expanded', 'false');
  if (hadFocus && _trigger?.isConnected) _trigger.focus({ preventScroll: true });
  return true;
}

// ── The Create item ──

function onTriggerClick(event) {
  // Enter and Space arrive as a click with no pointer behind it (detail 0): the keyboard then
  // goes into the menu. A mouse click leaves focus on the item.
  const keyboard = event.detail === 0;
  if (!isCreateFlyoutOpen()) {
    openCreateFlyout({ via: keyboard ? 'keyboard' : 'click', focus: keyboard ? 'first' : null });
    return;
  }
  // Hovering opened it before the click landed: the click keeps it open rather than undoing that.
  if (_via === 'hover') {
    openCreateFlyout({ via: keyboard ? 'keyboard' : 'click', focus: keyboard ? 'first' : null });
    return;
  }
  closeCreateFlyout();
}

function onTriggerKeydown(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  // The menu opens to the right of the item, so Right opens it as it would a submenu; Down and
  // Up are the menu-button keys.
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault();
    openCreateFlyout({ via: 'keyboard', focus: 'first' });
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    openCreateFlyout({ via: 'keyboard', focus: 'last' });
  }
}

function onTriggerEnter(event) {
  cancelClose();
  // A card dragged across the item opens nothing.
  if (event.buttons || isCreateFlyoutOpen() || _openTimer) return;
  _openTimer = setTimeout(() => {
    _openTimer = null;
    openCreateFlyout({ via: 'hover' });
  }, HOVER_OPEN_MS);
}

function scheduleHoverClose() {
  if (!isCreateFlyoutOpen() || _via !== 'hover' || _closeTimer) return;
  _closeTimer = setTimeout(() => {
    _closeTimer = null;
    if (_via === 'hover') closeCreateFlyout();
  }, HOVER_CLOSE_MS);
}

function onTriggerLeave() {
  cancelOpen();
  scheduleHoverClose();
}

// ── The menu ──

function onMenuClick(event) {
  const item = event.target instanceof Element ? event.target.closest(ITEM_SELECTOR) : null;
  if (!item) return;
  const { mode, sessionId } = item.dataset;
  // Focus goes back to the Create item first: the Create modal takes it from there, and returns
  // it there when it closes.
  closeCreateFlyout();
  // A session row opens New Objective on that session.
  if (sessionId) _onSelect?.('objective', sessionId);
  else _onSelect?.(mode);
}

function onMenuKeydown(event) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const index = items().indexOf(document.activeElement);
  switch (event.key) {
    case 'ArrowDown': focusItem(index + 1); break;
    case 'ArrowUp': focusItem(index < 0 ? -1 : index - 1); break;
    case 'Home': case 'PageUp': focusItem(0); break;
    case 'End': case 'PageDown': focusItem(-1); break;
    // Left goes back the way Right came in.
    case 'ArrowLeft': closeCreateFlyout(); break;
    // Tab leaves the menu: focus returns to the Create item, and the browser moves on from there.
    case 'Tab': closeCreateFlyout(); return;
    default: return;
  }
  event.preventDefault();
  event.stopPropagation();
}

// With the keyboard in the menu, the entry under the pointer takes focus too, so one entry is
// highlighted, not two.
function onMenuMouseover(event) {
  const item = event.target instanceof Element ? event.target.closest(ITEM_SELECTOR) : null;
  const active = document.activeElement;
  if (item && active !== item && host().contains(active)) item.focus({ preventScroll: true });
}

// ── Dismissal ──

// Escape is taken here, in the window's capture phase, ahead of every other listener: the menu
// closes and nothing behind it does — not the Create modal, not the task workspace beside the
// rail. Only while the keyboard is on the Create item or in the menu; an Escape typed anywhere
// else belongs to whatever has focus, and a hover menu simply stays under the pointer.
function onWindowKeydownCapture(event) {
  if (!isCreateFlyoutOpen()) return;
  // (TPT9434) Over a dialog-focus layer (the task workspace) that layer's capture-phase Tab trap
  // runs before the menu's own handler and would send focus to the layer's first control. Close
  // first: focus is back on the Create item, and the layer's Tab cycle moves on from there.
  if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey
    && hasOpenDialog() && !!host()?.contains(document.activeElement)) {
    closeCreateFlyout();
    return;
  }
  if (event.key !== 'Escape' || !inside(document.activeElement)) return;
  event.preventDefault();
  event.stopPropagation();
  closeCreateFlyout();
}

function onDocumentPointerdown(event) {
  if (isCreateFlyoutOpen() && !inside(event.target)) closeCreateFlyout();
}

function onDocumentFocusin(event) {
  if (!isCreateFlyoutOpen() || inside(event.target)) return;
  // A hover menu follows the pointer, not the keyboard: a chat repaint that puts focus back in
  // its composer must not take the menu from under the pointer — nor does the task workspace
  // focusing one of its panes. A dialog that covers the Create item is another matter — the
  // menu is behind it now.
  if (_via === 'hover' && !isBehindDialog(_trigger)) return;
  closeCreateFlyout();
}

// The window changed size, or the app went to the background: the menu goes, as a native one does.
function onWindowChange() {
  closeCreateFlyout();
}

function bindGlobals() {
  if (_globalsBound) return;
  _globalsBound = true;
  window.addEventListener('keydown', onWindowKeydownCapture, true);
  window.addEventListener('resize', onWindowChange);
  window.addEventListener('blur', onWindowChange);
  document.addEventListener('pointerdown', onDocumentPointerdown, true);
  document.addEventListener('focusin', onDocumentFocusin, true);
}

function build() {
  const el = document.createElement('div');
  el.id = CREATE_FLYOUT_ID;
  el.className = 'create-flyout';
  el.hidden = true;
  // Each entry is named by its label alone; the hint is its description. The group after New
  // Objective holds the session rows (syncSessionRows()) and is hidden while there are none.
  el.innerHTML = `<div class="create-flyout-menu" id="${CREATE_FLYOUT_MENU_ID}" role="menu" aria-orientation="vertical">${
    CREATE_MODES.map(({ mode, icon }) => `<button type="button" class="create-flyout-item" role="menuitem" tabindex="-1" data-mode="${mode}" aria-labelledby="create-flyout-${mode}-label" aria-describedby="create-flyout-${mode}-hint">`
      + `<span class="create-flyout-icon">${icon}</span>`
      + `<span class="create-flyout-label" id="create-flyout-${mode}-label"></span>`
      + `<span class="create-flyout-hint" id="create-flyout-${mode}-hint"></span>`
      + `</button>`
      + (mode === 'objective' ? '<div class="create-flyout-sessions" role="group" hidden></div>' : '')).join('')
  }</div>`;
  el.addEventListener('click', onMenuClick);
  el.addEventListener('keydown', onMenuKeydown);
  el.addEventListener('mouseover', onMenuMouseover);
  el.addEventListener('mouseenter', cancelClose);
  el.addEventListener('mouseleave', scheduleHoverClose);
  document.body.appendChild(el);
  return el;
}

/**
 * Turns `trigger` — the left menu's Create item — into the menu's button and builds the menu.
 * `onSelect(mode)` runs for a pick, with 'objective' or 'new_task'; a session row's pick runs
 * `onSelect('objective', sessionId)`. Safe to call again: the menu is built once, and a new
 * trigger replaces the old one.
 */
export function mountCreateFlyout({ trigger, onSelect } = {}) {
  if (!trigger) return null;
  _onSelect = typeof onSelect === 'function' ? onSelect : null;
  const el = host() || build();
  if (_trigger !== trigger) {
    closeCreateFlyout();
    _trigger = trigger;
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-controls', CREATE_FLYOUT_MENU_ID);
    trigger.setAttribute('aria-expanded', 'false');
    trigger.addEventListener('click', onTriggerClick);
    trigger.addEventListener('keydown', onTriggerKeydown);
    trigger.addEventListener('mouseenter', onTriggerEnter);
    trigger.addEventListener('mouseleave', onTriggerLeave);
  }
  bindGlobals();
  syncCreateFlyout();
  return el;
}
