// ── Import… menu (TPT9484) ──
// The objective composer's Import… button and the menu it opens: From Jira, From Trello and From
// Gmail. chat-ui.js renders the button (importMenuHtml()) beside the File control, and
// template.html's wireObjectivePaneExtras() attaches it (attachImportMenu()) on every render of
// the composer.
// It works like the File control's menu (embed-menu.js): a click on the button opens or closes the
// menu, and a click on an entry runs it. Opened from the keyboard (Enter or Space on the button),
// the menu takes the focus on its first entry: ArrowDown, ArrowUp, Home and End move between the
// entries, Enter or Space runs the focused one through its click, Tab leaves the menu (back on the
// button, the key moves on from there), and Escape closes it with the focus back on the button.
// The button's aria-expanded follows the menu. Both menus hold embed-menu.js's one open-menu slot:
// opening either closes the other, and every teardown that calls closeOpenEmbedMenu() (a render
// that replaced the composer, closing the Create modal) closes this one too.
import { t } from './i18n.js';
import { escapeAttr, showToast } from './utils.js';
import { DROPDOWN_CARET_SVG, closeOpenEmbedMenu, holdOpenMenu } from './embed-menu.js';

export function importMenuHtml() {
  return `<div class="import-menu-wrap"><button class="import-menu-trigger" type="button" aria-haspopup="true" aria-expanded="false">${escapeAttr(t('nav.import'))}${DROPDOWN_CARET_SVG}</button></div>`;
}

// From Trello: the connection is checked when the entry is picked, not when the menu opens, so the
// label never flickers. (C1551) A server without Trello set up says so instead of sending the user
// to connect; a connected account gets the import wizard, anyone else Trello's authorization page.
async function openTrelloImport({ loadAndRender, taskBoard, toast }) {
  const notConfigured = (data) => {
    const nc = taskBoard?.integrationNotConfigured?.(data);
    if (nc) toast(`${t('integration.notConfiguredTitle', { service: 'Trello' })} ${nc.missing.join(', ')}`);
    return !!nc;
  };
  try {
    const statusRes = await fetch('/api/trello/status');
    const data = await statusRes.json().catch(() => ({}));
    if (notConfigured(data)) return;
    if (data.connected && taskBoard?.openTrelloWizard) {
      taskBoard.openTrelloWizard(loadAndRender);
      return;
    }
    const initRes = await fetch('/api/trello/auth/initiate');
    const d = await initRes.json().catch(() => ({}));
    if (notConfigured(d)) return;
    if (initRes.ok && d.url) window.open(d.url, '_blank');
    else toast(t('trello.errInitiate'));
  } catch {
    toast(t('trello.errInitiate'));
  }
}

// From Gmail: the wizard checks the connection itself, and (C1551) the server's setup.
function openGmailImport({ loadAndRender, taskBoard, toast }) {
  if (taskBoard?.openGmailWizard) taskBoard.openGmailWizard(loadAndRender);
  else toast(t('importMenu.gmailSoon'));
}

// The entries, top to bottom. `run` receives attachImportMenu()'s options.
const SOURCES = [
  { id: 'jira', label: 'importMenu.fromJira', run: ({ toast }) => toast(t('importMenu.jiraSoon')) },
  { id: 'trello', label: 'importMenu.fromTrello', run: openTrelloImport },
  { id: 'gmail', label: 'importMenu.fromGmail', run: openGmailImport },
];

let _triggerSeq = 0;
let _menuSeq = 0;

/**
 * Wires the Import… button in `wrap` (importMenuHtml()). Options: `loadAndRender`, handed to the
 * wizards, which render the page again after an import; `taskBoard`, task-board.js (the two wizards
 * and integrationNotConfigured()); `toast`, utils.js showToast() unless given. A wrap already
 * wired is left as it is.
 */
export function attachImportMenu(wrap, { loadAndRender, taskBoard, toast = showToast } = {}) {
  const trigger = wrap && wrap.querySelector('.import-menu-trigger');
  if (!trigger || trigger.dataset.importMenu === '1') return;
  trigger.dataset.importMenu = '1';
  if (!trigger.id) trigger.id = `import-menu-trigger-${++_triggerSeq}`;
  trigger.setAttribute('aria-expanded', 'false');
  const options = { loadAndRender, taskBoard, toast };

  const openMenu = ({ fromKeyboard = false } = {}) => {
    closeOpenEmbedMenu();
    const menu = document.createElement('div');
    menu.className = 'import-submenu import-submenu--up';
    menu.id = `import-menu-${++_menuSeq}`;
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-labelledby', trigger.id);
    for (const source of SOURCES) {
      const row = document.createElement('div');
      row.className = 'import-submenu-item';
      row.setAttribute('role', 'menuitem');
      row.tabIndex = -1;
      row.dataset.source = source.id;
      row.textContent = t(source.label);
      row.addEventListener('click', (event) => {
        event.stopPropagation();
        // The menu goes first, and a row holding the focus hands it back to the button: a wizard
        // opened next returns the focus there when it closes.
        closeOpenEmbedMenu();
        source.run(options);
      });
      menu.appendChild(row);
    }
    wrap.appendChild(menu);
    // A narrow composer can start a row with the button, where the menu's usual place — its right
    // edge on the button's — would run past the window's left edge: it lines up with the button's
    // left edge there instead. (No layout, no width: nothing to correct.)
    const box = menu.getBoundingClientRect();
    if (box.width > 0 && box.left < 8) menu.classList.add('import-submenu--start');
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', menu.id);
    if (fromKeyboard) menu.firstElementChild.focus();

    // The click that opened the menu stopped at the button, so this cannot see it.
    const onOutsideClick = (event) => { if (!wrap.contains(event.target)) closeOpenEmbedMenu(); };
    // Window capture: ahead of every document-level handler — the Create modal's Tab cycle and its
    // own Escape (objective-modal.js), which would otherwise close the whole dialog.
    const onKeydown = (event) => {
      if (!menu.isConnected) {
        // Its composer was replaced under it; the key belongs to whatever has the focus now.
        closeOpenEmbedMenu();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeOpenEmbedMenu();
        trigger.focus({ preventScroll: true });
        return;
      }
      const rows = [...menu.querySelectorAll('[role="menuitem"]')];
      const at = rows.indexOf(document.activeElement);
      if (at < 0) return;
      if (event.key === 'Tab') {
        // Back on the button, the key moves on from there.
        closeOpenEmbedMenu();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        rows[at].click();
        return;
      }
      const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      rows[(next + rows.length) % rows.length].focus();
    };
    document.addEventListener('click', onOutsideClick);
    window.addEventListener('keydown', onKeydown, true);
    holdOpenMenu(trigger, () => {
      if (menu.contains(document.activeElement)) trigger.focus({ preventScroll: true });
      menu.remove();
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-controls');
      document.removeEventListener('click', onOutsideClick);
      window.removeEventListener('keydown', onKeydown, true);
    });
  };

  trigger.addEventListener('click', (event) => {
    event.stopPropagation();
    if (trigger.getAttribute('aria-expanded') === 'true') { closeOpenEmbedMenu(); return; }
    // detail 0: Enter or Space on the button rather than a pointer click.
    openMenu({ fromKeyboard: event.detail === 0 });
  });
}
