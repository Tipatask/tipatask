import { t } from './i18n.js';
import { escapeHtml } from './setup-modal-header.js';

// Work-domain icons accompany the card's localized name. These IDs are independent of
// Software onboarding choices.
const PRESET_ICON_PATHS = new Map([
  ['software', 'M8 6l-6 6 6 6 M16 6l6 6-6 6'],
  ['science', 'M8 3h8 M10 3v6L3.7 19.2A1.2 1.2 0 0 0 4.7 21h14.6a1.2 1.2 0 0 0 1-1.8L14 9V3 M7 14h10'],
  ['marketing', 'M3 9h6l11-6v16L9 14H3z M9 9v5 M5 14l2 7h4l-2-7'],
  ['sales', 'M3 3h8l10 10-8 8L3 11z M8.5 7.5a1 1 0 1 1-2 0 1 1 0 1 1 2 0z'],
  ['finance', 'M3 3v18h18 M7 15l4-5 4 2 6-7'],
  ['health', 'M12 21 3.7 12.7C-1.5 7.3 6 0 11 5.4L12 6.5l1-1.1C18 0 25.5 7.3 20.3 12.7Z'],
  ['home', 'M2.5 10.5 12 3l9.5 7.5 M5 9v12h5v-7h4v7h5V9'],
  ['personal-growth', 'M12 21v-4C12 10 7 7 3 7c0 6 3 10 9 10 M12 14C12 7 16 3 21 3c0 6-3 11-9 11'],
]);

export const WORK_PRESETS = Object.freeze([...PRESET_ICON_PATHS.keys()]);

export function presetIcon(presetId) {
  const path = PRESET_ICON_PATHS.get(presetId);
  if (!path) return '';
  return `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${path}"/></svg>`;
}

// (TPT9540) The work-domain picker the create wizard's Work presets step
// (project-creation-wizard.js) and Settings ▸ Presets (desktop-project-profile.js) both show:
// one label.wizard-work-card per domain in WORK_PRESETS order — the icon chip, a native
// checkbox (checked for each id in `selected`, an array or a Set; disabled for a read-only
// picker) and the localized name and description that label and describe it. The caller owns
// the .wizard-work-grid container and listens for its change events. `idPrefix` keeps the
// caption ids of two pickers on one page apart; 'wiz' is the wizard's. t() runs on every call,
// so the cards follow the current locale.
export function workPresetCardsHtml({ selected = [], disabled = false, idPrefix = 'wiz' } = {}) {
  const picked = new Set(selected);
  return WORK_PRESETS.map(id => `
    <label class="wizard-work-card">
      <span class="wizard-work-icon">${presetIcon(id)}</span>
      <input type="checkbox" value="${id}" ${picked.has(id) ? 'checked' : ''}${disabled ? ' disabled' : ''}
        aria-labelledby="${idPrefix}-name-${id}" aria-describedby="${idPrefix}-desc-${id}">
      <strong class="wizard-work-name" id="${idPrefix}-name-${id}">${escapeHtml(t('wizard.work.' + id))}</strong>
      <span class="wizard-work-desc" id="${idPrefix}-desc-${id}">${escapeHtml(t('wizard.workDesc.' + id))}</span>
    </label>`).join('');
}
