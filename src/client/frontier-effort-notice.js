import { activateDialogFocus } from './dialog-focus.js';
import { t } from './i18n.js';
import { effectivePermissionMode } from './permission-mode.js';

export const FRONTIER_EFFORT_OPT_OUT_KEY = 'tipatask-frontier-effort-notice-opt-out';
export const FRONTIER_BYPASS_OPT_OUT_KEY = 'tipatask-frontier-bypass-notice-opt-out';

let showing = false;
const optedOutForWindow = new Set();

export function isFrontierMaxPick(agent, model, effort) {
  if (effort !== 'max' && !(agent === 'codex' && effort === 'xhigh')) return false;
  if (typeof model !== 'string') return false;
  const id = model.trim();
  if (agent === 'claude') return /^(?:claude-)?fable(?:-\d+(?:[.-]\d+)*)?$/i.test(id);
  if (agent === 'codex') return /^(?:gpt-(?:\d+(?:\.\d+)*-)?)?astra(?:-\d+(?:[.-]\d+)*)?$/i.test(id);
  return false;
}

// Resolves true when the picker should replace Max with High.
export async function maybeShowFrontierEffortNotice(agent, model, effort, { returnFocus } = {}) {
  if (!isFrontierMaxPick(agent, model, effort)) return false;
  return showNotice({ copy: 'frontierEffort', optOutKey: FRONTIER_EFFORT_OPT_OUT_KEY, returnFocus });
}

export async function maybeShowFrontierBypassNotice(agent, model, effort, {
  task, projectDefault, returnFocus, allowUseHigh = true,
} = {}) {
  if (!isFrontierMaxPick(agent, model, effort) || effectivePermissionMode(task, projectDefault).mode !== 'bypass') return false;
  return showNotice({ copy: 'frontierBypass', optOutKey: FRONTIER_BYPASS_OPT_OUT_KEY, returnFocus, allowUseHigh });
}

export function maybeShowFrontierPickNotice(agent, model, effort, options = {}) {
  const { task, projectDefault } = options;
  return effectivePermissionMode(task, projectDefault).mode === 'bypass'
    ? maybeShowFrontierBypassNotice(agent, model, effort, options)
    : maybeShowFrontierEffortNotice(agent, model, effort, options);
}

async function showNotice({ copy, optOutKey, returnFocus, allowUseHigh = true }) {
  if (showing || optedOutForWindow.has(optOutKey)) return false;
  try {
    if (localStorage.getItem(optOutKey) === '1') return false;
  } catch { /* Show the notice even when storage is unavailable. */ }

  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay modal-overlay--over-modal frontier-effort-overlay';
    overlay.innerHTML = `
      <div class="modal frontier-effort-modal" role="dialog" aria-modal="true"
           aria-labelledby="frontier-effort-title" aria-describedby="frontier-effort-message">
        <h2 id="frontier-effort-title">${t(`${copy}.title`)}</h2>
        <p id="frontier-effort-message">${t(`${copy}.message`)}</p>
        <label><input type="checkbox"> ${t('frontierEffort.optOut')}</label>
        <div class="modal-buttons">
          ${allowUseHigh ? `<button type="button" class="btn-cancel">${t('frontierEffort.keepMax')}</button>` : ''}
          <button type="button" class="btn-confirm">${t(allowUseHigh ? 'frontierEffort.useHigh' : 'btn.ok')}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    showing = true;
    const focus = activateDialogFocus({ root: overlay, initialFocus: allowUseHigh ? '.btn-cancel' : '.btn-confirm', returnFocus });

    function finish(useHigh, acknowledged) {
      if (acknowledged && overlay.querySelector('input').checked) {
        try { localStorage.setItem(optOutKey, '1'); }
        catch { optedOutForWindow.add(optOutKey); }
      }
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      focus.close();
      showing = false;
      resolve(useHigh);
    }

    function onKey(event) {
      if (event.key !== 'Escape' || !focus.isTop()) return;
      event.preventDefault();
      event.stopPropagation();
      finish(false, false);
    }

    document.addEventListener('keydown', onKey, true);
    overlay.addEventListener('click', event => { if (event.target === overlay) finish(false, false); });
    overlay.querySelector('.btn-cancel')?.addEventListener('click', () => finish(false, true));
    overlay.querySelector('.btn-confirm').addEventListener('click', () => finish(allowUseHigh, true));
  });
}
