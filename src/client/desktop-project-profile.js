import { api } from './api-client.js';
import { identityMarkup, policySource, renderProfile } from './project-profile.js';
import { openProjectPolicyModal, policySummary } from './project-policy-modal.js';
import { t } from './i18n.js';
import { workPresetCardsHtml } from './work-presets.js';
import { setBrandColors } from './brand-accents.js';
import { identityBrandColors } from '../brand-colors.mjs';

let readVersion = 0;
let current = null;

const policyRows = {
  language: 'settings-language-row', color_scheme: 'settings-theme-row',
  agent_permission_mode: 'settings-permission-mode-row', kb_sync_as_you_go: 'settings-kb-sync-row',
  sprints_enabled: 'settings-sprints-enabled-row', use_objective_grouping: 'settings-objective-grouping-row',
  task_group_label: 'settings-task-group-label-row', vcs_type: 'settings-vcs-type-row',
};

export function syncPolicyControls() {
  for (const row of document.querySelectorAll('#settings-modal [data-project-rule]')) {
    row.querySelector('.settings-row-control').inert = false;
    row.querySelector('[data-policy-source]')?.remove();
    delete row.dataset.projectRule;
  }
  for (const [field, rule] of Object.entries(current?.policy?.rules || {})) {
    const row = document.getElementById(policyRows[field]) || document.getElementById('settings-vcs-flag-' + field)?.closest('.settings-row');
    if (!row) continue;
    row.dataset.projectRule = field;
    row.querySelector('.settings-row-control').inert = true;
    const source = document.createElement('small');
    source.className = 'settings-row-note';
    source.dataset.policySource = '';
    source.textContent = policySource(current.policy, rule);
    row.querySelector('.settings-row-label').append(source);
  }
}

function paintBadge() {
  const badge = document.getElementById('sidebar-project-identity');
  if (!badge) return;
  badge.hidden = !current?.identity;
  badge.innerHTML = badge.hidden ? '' : identityMarkup(current.name, current);
}

// Settings ▸ General ▸ Locked settings: the row under Language that opens the pane (TPT9559) —
// the locked fields by name and a button to the policy dialog. A member who can neither see a
// rule nor edit one gets no row at all.
function paintPolicy(profile) {
  const row = document.getElementById('settings-policy-row');
  if (!row) return;
  const rules = Object.keys(profile?.policy?.rules || {});
  const editable = !!profile?.policyEditable;
  row.hidden = !profile?.policy || (!rules.length && !editable);
  if (row.hidden) return;
  document.getElementById('settings-policy-summary').textContent = policySummary(profile.policy);
  const open = document.getElementById('settings-policy-open');
  open.textContent = t(editable ? 'policy.edit' : 'policy.view');
  open.onclick = () => openProjectPolicyModal({
    profile,
    onSaved: () => {
      if (profile !== current) return;
      // The new rules change effective settings across the whole dialog (and maybe the
      // window's language or theme): task-board.js repopulates Settings and reapplies both.
      document.dispatchEvent(new CustomEvent('tiptask:policy-saved'));
    },
  });
}

// (TPT9539) Settings ▸ Presets is a tab of its own, and this row is all its one section holds:
// the section (title included) shows and hides with the row, so the pane is never a title over
// nothing while the profile read is pending or after it failed.
// (TPT9558) Nothing drawn repeats the tab: the section title is visually hidden and the row label
// `hidden` (template.html), both still read by assistive tech — the label as the card group's
// name. The hint is the pane's only text above the cards: it asks for a choice from a member
// who can save one, and only says what the work areas do for everyone else (no Save shows).
function paintPresets(profile) {
  const row = document.getElementById('settings-presets-row');
  row.hidden = !profile;
  const section = document.getElementById('settings-presets-section');
  if (section) section.hidden = !profile;
  if (!profile) return;
  document.getElementById('settings-presets-label').textContent = t('settings.presets');
  document.getElementById('settings-presets-hint').textContent = t(profile.editable ? 'settings.presetsHint' : 'settings.presetsHintReadOnly');
  const options = document.getElementById('settings-presets-options');
  const save = document.getElementById('settings-presets-save');
  const message = document.getElementById('settings-presets-message');
  const saved = new Set(profile.projectPresets ?? ['software']);
  let refreshError = profile.presetRefreshError;
  message.hidden = !refreshError;
  message.classList.remove('settings-notice--success');
  if (refreshError) message.textContent = t('settings.presetsApplyFailed', { msg: refreshError });
  save.textContent = t('btn.save');
  save.hidden = !profile.editable;
  save.disabled = true;
  options.inert = false;
  // (TPT9540) The wizard's work-domain cards (work-presets.js), read-only without settings:manage.
  options.innerHTML = workPresetCardsHtml({ selected: saved, disabled: !profile.editable, idPrefix: 'settings-presets' });
  const inputs = [...options.querySelectorAll('input')];
  const selection = () => inputs.filter(input => input.checked).map(input => input.value);
  const updateSave = () => {
    const ids = selection();
    save.disabled = !profile.editable || !ids.length || (!refreshError && ids.length === saved.size && ids.every(id => saved.has(id)));
  };
  updateSave();
  options.onchange = () => { message.hidden = true; updateSave(); };
  save.onclick = async () => {
    if (profile !== current || !profile.editable || save.disabled) return;
    save.disabled = true;
    options.inert = true;
    const projectPresets = selection();
    try {
      const project = await api.project.update({ projectPresets }, profile.context);
      if (profile !== current) return;
      if (!project) throw new Error();
      saved.clear();
      projectPresets.forEach(id => saved.add(id));
      refreshError = project.presetRefreshError;
      message.classList.toggle('settings-notice--success', !refreshError);
      message.textContent = refreshError ? t('settings.presetsApplyFailed', { msg: refreshError }) : t('profile.saved');
      updateSave();
    } catch (err) {
      if (profile !== current) return;
      updateSave();
      message.classList.remove('settings-notice--success');
      message.textContent = t('settings.presetsSaveFailed', { msg: err.message }).trim();
    } finally {
      if (profile === current) {
        options.inert = false;
        message.hidden = false;
        message.tabIndex = -1;
        message.focus();
      }
    }
  };
}

// (TPT9536) The section also holds the project theme row (#settings-theme-row, template.html):
// renderProfile() moves it between Brand colors and Project logo, and it is parked after the
// rows' host before they are cleared, so the one wired, policy-locked element is never dropped.
// The section hides only while the profile read is `pending`; once the read settles it shows —
// with no profile (a window without a bound project) the theme row is all it holds.
function paintSettings(profile, { pending = false } = {}) {
  const section = document.getElementById('settings-profile-section');
  const host = document.getElementById('settings-project-profile');
  const themeRow = document.getElementById('settings-theme-row');
  const saveRow = document.getElementById('settings-identity-save-row');
  const save = document.getElementById('settings-identity-save');
  const msg = document.getElementById('settings-profile-msg');
  if (!host) return;
  section.hidden = pending;
  // (TPT9559) With no project bound to the window there is no identity to show and the section
  // holds the Theme row alone: a one-row section draws no title (it stays the section's heading
  // for assistive tech). A failed read keeps it drawn over its notice and the Theme row.
  document.getElementById('settings-profile-title')?.classList
    .toggle('settings-section-title--visually-hidden', !profile && !pending);
  const presetsLoadMsg = document.getElementById('settings-presets-load-msg');
  if (presetsLoadMsg) presetsLoadMsg.hidden = true;
  if (themeRow && host.contains(themeRow)) host.after(themeRow);
  host.replaceChildren();
  msg.hidden = true;
  msg.textContent = '';
  msg.classList.remove('settings-notice--success');
  msg.removeAttribute('tabindex');
  save.disabled = true;
  if (saveRow) saveRow.hidden = !profile?.editable;
  save.hidden = !profile?.editable;
  paintPresets(profile);
  paintPolicy(profile);
  if (!profile) return;
  save.textContent = t('btn.save');
  const draft = {};
  renderProfile(host, { name: profile.name, profile, draft, editable: profile.editable, layout: 'rows', policy: false, themeRow,
    onValidity: valid => { save.disabled = !valid || !Object.keys(draft).length; } });
  save.onclick = async () => {
    if (profile !== current || save.disabled) return;
    save.disabled = true;
    host.inert = true;
    const colorsChanged = Object.hasOwn(draft, 'brand_colors');
    try {
      await api.project.update({ ...draft }, profile.context);
      if (profile !== current) return;
      await refreshDesktopProfile(true);
      // (TPT9422) The window's accent colors follow the saved brand colors at once.
      if (colorsChanged && current) setBrandColors(identityBrandColors(current.identity) ?? []);
      // The fields repaint from the saved identity; Save stays disabled until the next edit,
      // so keyboard focus moves to the confirmation instead of falling to the page.
      const done = document.getElementById('settings-profile-msg');
      if (done && current && document.getElementById('settings-modal')?.classList.contains('open')) {
        done.hidden = false;
        done.classList.add('settings-notice--success');
        done.textContent = t('profile.saved');
        done.tabIndex = -1;
        done.focus();
      }
    } catch (err) {
      if (profile === current) {
        msg.hidden = false;
        msg.textContent = t('common.error', { msg: err.message });
        save.disabled = false;
        save.focus();
      }
    } finally {
      host.inert = false;
    }
  };
}

// A project/account change clears mounted controls before its asynchronous read.
// Reads finishing out of order never replace the current project's badge or draft.
export async function refreshDesktopProfile(settings = false) {
  const version = ++readVersion;
  current = null;
  paintBadge();
  paintSettings(null, { pending: true });
  syncPolicyControls();
  try {
    const profile = await api.project.profile();
    if (version !== readVersion) return false;
    current = profile;
    paintBadge();
    if (settings) paintSettings(profile);
    syncPolicyControls();
  } catch (err) {
    if (version !== readVersion) return false;
    if (settings) {
      document.getElementById('settings-profile-section').hidden = false;
      document.getElementById('settings-profile-msg').hidden = false;
      document.getElementById('settings-profile-msg').textContent = t('profile.loadFailed', { msg: err.message });
      // (TPT9539) The Presets tab has no rows without a profile: its pane says why.
      const presetsLoadMsg = document.getElementById('settings-presets-load-msg');
      if (presetsLoadMsg) {
        presetsLoadMsg.hidden = false;
        presetsLoadMsg.textContent = t('profile.loadFailed', { msg: err.message });
      }
    }
  }
  return true;
}
