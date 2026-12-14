// Focus and background isolation for body-level modal layers. A dialog may own
// portaled menus; those and dismissible error toasts remain in its tab sequence.
const layers = [];
const priorInert = new Map();
let observer = null;

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';
// Menus a shared widget moves to <body> while open belong to the layer that holds their
// trigger, whatever that layer's own `portals` says (TPT9084): permission-mode-select.js's
// listbox names its trigger in aria-labelledby. (TPT9434) The left menu's Create flyout
// (create-flyout.js) is named by its trigger's aria-controls; the task workspace holds that
// trigger in the left-nav rail it keeps live as one of its own portals, so the flyout opens
// over the workspace as part of its layer.
const SHARED_PORTALS = '.permission-mode-select-menu[data-portaled="1"], .create-flyout-menu';
// (TPT9533) The bottom-right notification panel (notification-center.js) and the full list its
// Show More opens (desktop-notification-panel.js) stay live over every layer: they paint above
// all modal overlays (styles.css), and an inert panel there looked clickable while every click
// fell through to the dialog underneath. They are never made inert and focus may rest in them,
// but they join no layer's Tab sequence: Tab and Shift+Tab keep cycling inside the dialog.
// (TPT9534) So do the other body-level surfaces painted above the modal overlays: the voice
// recording card with its Stop button (audio-recorder.js), the action banners — Re-authenticate,
// project setup, task-open Retry (utils.js showActionBanner(), class .tt-action-banner) — and the
// API status banner with its × (utils.js showApiStatusBanner()). (TPT9535) The action banners sit
// in one body-level column, #tt-action-banner-stack: the column is the body child kept live.
const LIVE_SURFACES = [
  '#tt-notif-stack', '#tt-desktop-notif-panel',
  '#voice-rec-toast', '#tt-action-banner-stack', '.tt-action-banner', '#api-status-banner',
].join(', ');

function top() { return layers[layers.length - 1]; }

function onLiveSurface(el) {
  return !!el?.closest?.(LIVE_SURFACES);
}

// (TPT9494) [data-dialog-opener] marks the element a layer hands the focus back to, so a container
// that shows its content only while hovered or holding keyboard focus keeps that element shown,
// and focusable, while the layer is up: a card's action tray (styles.css) hid once the focus moved
// into the dialog, and `visibility: hidden` left its item unable to take the focus back. Counted,
// so two layers that mark one element do not clear each other's mark.
const openerMarks = new WeakMap();

function markOpener(el, root) {
  if (el?.nodeType !== 1 || el === document.body || el === document.documentElement || root?.contains(el)) {
    return () => {};
  }
  openerMarks.set(el, (openerMarks.get(el) || 0) + 1);
  el.setAttribute('data-dialog-opener', '');
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (openerMarks.get(el) || 1) - 1;
    if (count > 0) {
      openerMarks.set(el, count);
      return;
    }
    openerMarks.delete(el);
    el.removeAttribute('data-dialog-opener');
  };
}

function sharedPortalTrigger(portal) {
  const named = document.getElementById(portal.getAttribute('aria-labelledby') || '');
  if (named) return named;
  if (!portal.id) return null;
  return [...document.querySelectorAll('[aria-controls]')]
    .find(el => el.getAttribute('aria-controls').split(/\s+/).includes(portal.id)) || null;
}

function portalsFor(layer) {
  const own = layer.portals ? [...document.body.querySelectorAll(layer.portals)] : [];
  // The layer holds a trigger in its root or in one of its own portals.
  const holds = el => !!el && (layer.root.contains(el) || own.some(portal => portal.contains(el)));
  const shared = [...document.body.querySelectorAll(SHARED_PORTALS)].filter(el => holds(sharedPortalTrigger(el)));
  const toasts = document.body.querySelectorAll(':scope > .tt-toast--dismissible');
  return [...new Set([...own, ...shared, ...toasts])].filter(el => !layer.root.contains(el) && el.isConnected);
}

function inside(layer, el) {
  return !!el && (layer.root.contains(el) || portalsFor(layer).some(portal => portal.contains(el)));
}

function inertWithin(el) {
  for (let node = el; node; node = node.parentElement) if (node.inert) return true;
  return false;
}

function focusables(layer) {
  return [layer.root, ...portalsFor(layer)].flatMap(root => [...root.querySelectorAll(FOCUSABLE)])
    .filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest('[hidden]')
      && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
}

function focusFirst(layer) {
  const preferred = typeof layer.initialFocus === 'function'
    ? layer.initialFocus() : (layer.initialFocus ? layer.root.querySelector(layer.initialFocus) : null);
  const target = preferred?.isConnected && !preferred.disabled && preferred.getClientRects().length
    ? preferred : (focusables(layer)[0] || layer.root);
  if (target === layer.root && !target.hasAttribute('tabindex')) target.tabIndex = -1;
  target.focus({ preventScroll: true });
}

function syncInert() {
  const active = top();
  const allowed = active ? [active.root, ...portalsFor(active)] : [];
  for (const child of document.body.children) {
    if (!priorInert.has(child)) priorInert.set(child, child.inert);
    child.inert = active
      ? (priorInert.get(child) || (!onLiveSurface(child) && !allowed.some(el => el === child || child.contains(el))))
      : priorInert.get(child);
  }
  if (!active) priorInert.clear();
}

function onKeydown(event) {
  if (event.key !== 'Tab' || !top()) return;
  const items = focusables(top());
  if (!items.length) {
    event.preventDefault();
    focusFirst(top());
    return;
  }
  const current = document.activeElement;
  const index = items.indexOf(current);
  if (index < 0 || (event.shiftKey && index === 0) || (!event.shiftKey && index === items.length - 1)) {
    event.preventDefault();
    (event.shiftKey ? items[items.length - 1] : items[0]).focus();
  }
}

function onFocusin(event) {
  if (top() && !inside(top(), event.target) && !onLiveSurface(event.target)) focusFirst(top());
}

// Whether any dialog-focus layer is open right now — first-project-prompt.js never opens over one.
export function hasOpenDialog() {
  return layers.length > 0;
}

// (TPT9434) Whether `el` sits behind the top layer: one is open and `el` is in neither its root
// nor its portals, so the layer keeps it inert and out of reach. create-flyout.js opens only
// while its trigger is not behind one. The live surfaces (LIVE_SURFACES) are never behind
// (TPT9533, TPT9534).
export function isBehindDialog(el) {
  return !!top() && !inside(top(), el) && !onLiveSurface(el);
}

// The element the layer will hand the focus back to — its `returnFocus` element, or the element that
// had the focus when it opened when `returnFocus` is a function (read only when the layer closes) or
// absent — carries data-dialog-opener until the layer closes (see markOpener()).
export function activateDialogFocus({ root, initialFocus, returnFocus, portals } = {}) {
  if (!root?.isConnected) throw new Error('Dialog root must be connected');
  const layer = { root, initialFocus, returnFocus: returnFocus || document.activeElement, portals };
  const unmarkOpener = markOpener(typeof layer.returnFocus === 'function' ? document.activeElement : layer.returnFocus, root);
  layers.push(layer);
  if (layers.length === 1) {
    document.addEventListener('keydown', onKeydown, true);
    document.addEventListener('focusin', onFocusin, true);
    observer = new MutationObserver(syncInert);
    observer.observe(document.body, { childList: true });
  }
  syncInert();
  focusFirst(layer);
  let closed = false;
  return {
    focusFirst: () => { if (top() === layer) focusFirst(layer); },
    isTop: () => top() === layer,
    // Re-evaluates which body children stay interactive — for a `portals` selector whose match
    // set changes without a body child being added or removed (e.g. a body class toggle).
    refresh: () => { if (!closed) syncInert(); },
    close() {
      if (closed) return;
      closed = true;
      const wasTop = top() === layer;
      layers.splice(layers.indexOf(layer), 1);
      syncInert();
      if (!layers.length) {
        observer.disconnect();
        observer = null;
        document.removeEventListener('keydown', onKeydown, true);
        document.removeEventListener('focusin', onFocusin, true);
      }
      if (wasTop) {
        const candidate = typeof layer.returnFocus === 'function' ? layer.returnFocus() : layer.returnFocus;
        // The saved element may sit in a lower layer that closed meanwhile (now inert background):
        // it must lie in the layer that is top now, and no ancestor may be inert.
        if (candidate?.isConnected && !inertWithin(candidate) && candidate.getClientRects().length
          && (!top() || inside(top(), candidate))) {
          // (TPT9494) Marked while it takes the focus: a target rebuilt while the layer was up (a
          // re-rendered card's tray item) holds no mark of its own yet.
          const unmarkTarget = markOpener(candidate);
          candidate.focus({ preventScroll: true });
          unmarkTarget();
        } else if (top()) {
          focusFirst(top());
        }
      }
      unmarkOpener();
    },
  };
}
