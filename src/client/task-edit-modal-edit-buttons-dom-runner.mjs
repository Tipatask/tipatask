// (TPT9613) Runs the real Task Edit modal in a DOM process isolated from node:test globals. The
// rendered description, and in the compare view the PROPOSED title, are text a screen reader reads:
// no role, tab stop or name of their own. A click on them still opens their editor, and a real
// "Edit title" / "Edit description" button, named by its visible text, opens it from the keyboard;
// Escape in the editor gives the focus back to that button. A locked or read-only field has no
// button and opens no editor. In English and Ukrainian.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { marked } from 'marked';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'DOMParser',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
// The page loads `marked` globally; renderMarkdown() uses it.
Object.defineProperty(globalThis, 'marked', { value: marked, configurable: true, writable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0);
globalThis.cancelAnimationFrame ??= handle => clearTimeout(handle);
class TestIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) { this.url = url; this.readyState = FakeWebSocket.OPEN; }
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() { this.readyState = FakeWebSocket.CLOSED; }
}
Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });

document.body.innerHTML = '<div id="task-edit-modal" hidden></div>';
globalThis.fetch = async url => ({
  ok: true,
  json: async () => url === '/api/config'
    ? { AVAILABLE_AGENTS: ['claude', 'codex'] }
    : url === '/api/sessions' ? { sessions: [] } : {},
});

// happy-dom's DOMPurify pass drops the first block of rendered Markdown, so every description
// opens with a line no assertion reads.
const DESCRIPTION = 'Opening line.\n\nThe export breaks on long names.\n\nSee [the guide](https://example.com/guide).';
const PROPOSED = 'Opening line.\n\nThe export fails on long names.\n\nSee [the guide](https://example.com/guide).';
const LABELS = {
  en: { title: 'Edit title', description: 'Edit description' },
  uk: { title: 'Редагувати назву', description: 'Редагувати опис' },
};

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9613-edit-buttons-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
        export { setLocale } from './src/client/i18n.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, state, api, setLocale } = await import(pathToFileURL(bundlePath).href);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  const modal = () => document.getElementById('task-edit-modal');
  const task = (id, overrides = {}) => ({
    id, title: `Export invoices ${id}`, description: DESCRIPTION, status: 'pending',
    category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1,
    agentAssignee: null, ...overrides,
  });
  const tasks = new Map([
    ['TPT1', task('TPT1')],
    ['LOCKED', task('LOCKED', { status: 'in_progress', agentAssignee: 'codex' })],
    // A teammate's task this user may not change: the API's can_edit is false.
    ['OTHER', task('OTHER', { assignee: 2, canEdit: false })],
  ]);
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }, { id: 2, user_id: 2, name: 'Bob' }];
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()];
  api.tasks.update = async () => ({});
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });

  const click = el => {
    for (const type of ['mousedown', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
  };
  const key = (el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const editButton = field => modal().querySelector(`.modal-edit-btn[data-edit-field="${field}"]`);
  const display = () => modal().querySelector('.modal-desc-display:not([data-diff-side="old"])');
  const newTitle = () => modal().querySelector('.diff-title-display[data-diff-side="new"]');
  const titleInput = () => modal().querySelector('.modal-title-input');
  const editor = () => modal().querySelector('.modal-desc-textarea');
  const fileWrap = () => modal().querySelector('.modal-desc-embed .embed-menu-wrap');
  const setStatus = (value) => {
    const select = modal().querySelector('.modal-status-select');
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };
  // The field is text: no role, tab stop or name of its own.
  const assertText = (el, what) => {
    for (const name of ['role', 'tabindex', 'aria-label', 'aria-labelledby']) {
      assert.equal(el.hasAttribute(name), false, `${what} carries no ${name}`);
    }
  };
  // A real button whose name is its visible text: no aria-label to replace it, the pencil hidden.
  const assertNamedButton = (btn, label, what) => {
    assert.ok(btn, `${what}: the button is there`);
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.type, 'button');
    assert.equal(btn.textContent.trim(), label, `${what}: its visible text is its name`);
    assert.equal(btn.hasAttribute('aria-label') || btn.hasAttribute('aria-labelledby'), false, `${what}: nothing overrides the text`);
    assert.equal(btn.querySelector('svg')?.getAttribute('aria-hidden'), 'true');
    assert.equal(btn.hidden, false, `${what}: shown`);
  };

  for (const [locale, label] of Object.entries(LABELS)) {
    setLocale(locale);

    // 1. Plain view: the rendered description is text, and a click on it still opens the editor.
    await board.openTaskEditModal('TPT1');
    assertText(display(), `${locale}: description`);
    assert.equal(display().hasAttribute('data-click-to-edit'), true);
    assert.match(display().textContent, /The export breaks on long names\./);
    assert.equal(display().querySelector('a[href="https://example.com/guide"]') !== null, true, 'its link stays a link');
    assert.equal(editButton('title'), null, 'the plain view edits its title in place');
    assertNamedButton(editButton('description'), label.description, `${locale}: Edit description`);
    // It leads the row under the description, before File.
    const row = [...modal().querySelector('.modal-desc-embed').children].map(el => el.className);
    assert.equal(row.indexOf('modal-edit-btn') < row.indexOf('embed-menu-wrap'), true, row.join(' | '));
    click(display().querySelector('p:last-child'));
    assert.ok(editor(), 'a click on the text opens the editor');
    key(editor(), 'Escape');
    assert.equal(editor(), null);

    // 2. The button opens the editor (Enter and Space press it in a browser) and steps aside;
    // Escape closes the editor and comes back to it.
    click(editButton('description'));
    assert.equal(editor() !== null && document.activeElement === editor(), true, `${locale}: the editor opened focused`);
    assert.equal(editor().value, DESCRIPTION);
    assert.equal(editButton('description').hidden, true, 'the button steps aside while the editor is open');
    key(editor(), 'Escape');
    assert.equal(editor(), null, 'Escape closed the editor');
    assert.equal(document.activeElement === editButton('description'), true, `${locale}: Escape returns to Edit description`);
    assert.equal(editButton('description').hidden, false);

    // 3. Comments: File waits for the editor, Edit description does not.
    click(modal().querySelector('.modal-tab-btn[data-tab="comments"]'));
    assert.deepEqual([fileWrap().hidden, editButton('description').hidden], [true, false]);
    click(editButton('description'));
    assert.ok(editor(), `${locale}: Edit description opens the editor on Comments`);
    assert.deepEqual([fileWrap().hidden, editButton('description').hidden], [false, true]);
    key(editor(), 'Escape');
    assert.equal(document.activeElement === editButton('description'), true);
    assert.deepEqual([fileWrap().hidden, editButton('description').hidden], [true, false]);
    click(modal().querySelector('.modal-tab-btn[data-tab="general"]'));

    // 4. In progress the description is locked: no button, no click-to-edit. Back to pending, both
    // return.
    setStatus('in_progress');
    assert.equal(modal().querySelector('.modal-desc-embed').hidden, true);
    assert.equal(editButton('description').hidden, true);
    assert.equal(display().hasAttribute('data-click-to-edit'), false);
    assertText(display(), `${locale}: locked description`);
    click(display().querySelector('p:last-child'));
    assert.equal(editor(), null, 'a locked description opens no editor');
    setStatus('pending');
    assert.equal(editButton('description').hidden, false);
    assert.equal(display().hasAttribute('data-click-to-edit'), true);
    board.closeTaskEditModal(true);

    // 5. Read-only (a teammate's task): text only, no Edit button at all.
    await board.openTaskEditModal('OTHER');
    assertText(display(), `${locale}: read-only description`);
    assert.equal(display().hasAttribute('data-click-to-edit'), false);
    assert.equal(modal().querySelectorAll('.modal-edit-btn').length, 0);
    board.closeTaskEditModal(true);

    // 6. Compare view: the PROPOSED title and description are text; Edit title ends the PROPOSED
    // label row, Edit description leads the row under both columns. CURRENT has neither.
    await board.openTaskEditModal('TPT1', {
      preloadedTask: task('TPT1', { title: 'Export invoices as PDF and CSV', description: PROPOSED }),
      compareTask: task('TPT1', { title: 'Export invoices as PDF' }),
      onSavePreview: async () => {},
    });
    await settle();
    assertText(newTitle(), `${locale}: PROPOSED title`);
    assertText(display(), `${locale}: PROPOSED description`);
    assert.equal(newTitle().textContent, 'Export invoices as PDF and CSV', 'the title reads as its text');
    assert.match(display().textContent, /The export fails on long names\./);
    assert.deepEqual([newTitle(), display()].map(el => el.hasAttribute('data-click-to-edit')), [true, true]);
    const oldSide = modal().querySelector('.diff-col[data-diff-side="old"]');
    assert.equal(oldSide.querySelector('.modal-edit-btn, [data-click-to-edit]'), null, 'CURRENT opens no editor');
    assertNamedButton(editButton('title'), label.title, `${locale}: Edit title`);
    assert.equal(editButton('title').parentElement.matches('.diff-col[data-diff-side="new"] > .diff-col-label'), true);
    assertNamedButton(editButton('description'), label.description, `${locale}: compare Edit description`);

    // 7. Edit title swaps the title for its input, steps aside, and Escape comes back to it.
    click(editButton('title'));
    assert.equal(titleInput().hidden, false);
    assert.equal(document.activeElement === titleInput(), true, `${locale}: Edit title focuses the title input`);
    assert.deepEqual([newTitle().hidden, editButton('title').hidden], [true, true]);
    key(titleInput(), 'Escape');
    assert.equal(titleInput().hidden, true);
    assert.deepEqual([newTitle().hidden, editButton('title').hidden], [false, false]);
    assert.equal(document.activeElement === editButton('title'), true, `${locale}: Escape returns to Edit title`);
    assert.equal(newTitle().textContent, 'Export invoices as PDF and CSV');
    // A click on the title still opens the input too.
    click(newTitle());
    assert.equal(document.activeElement === titleInput(), true, 'a click on the title opens its input');
    key(titleInput(), 'Escape');

    // 8. Edit description, the same way, in the compare view.
    click(editButton('description'));
    assert.equal(editor() !== null && document.activeElement === editor(), true);
    assert.equal(editor().value, PROPOSED);
    key(editor(), 'Escape');
    assert.equal(document.activeElement === editButton('description'), true, `${locale}: Escape returns to compare Edit description`);

    // 9. Locked compare view: the buttons step aside and a click on the title opens nothing.
    setStatus('in_progress');
    assert.deepEqual([editButton('title').hidden, editButton('description').hidden], [true, true]);
    assert.deepEqual([newTitle(), display()].map(el => el.hasAttribute('data-click-to-edit')), [false, false]);
    assertText(newTitle(), `${locale}: locked PROPOSED title`);
    click(newTitle());
    assert.equal(titleInput().hidden, true, 'a locked title opens no input');
    setStatus('pending');
    assert.deepEqual([editButton('title').hidden, editButton('description').hidden], [false, false]);
    board.closeTaskEditModal(true);

    // 10. A read-only compare view has no Edit button either.
    await board.openTaskEditModal('OTHER', {
      preloadedTask: task('OTHER', { assignee: 2, canEdit: false, title: 'Export invoices as PDF and CSV' }),
      compareTask: task('OTHER', { assignee: 2, canEdit: false }),
      onSavePreview: async () => {},
    });
    await settle();
    assert.equal(modal().querySelectorAll('.modal-edit-btn').length, 0);
    assert.equal(newTitle().hasAttribute('data-click-to-edit'), false);
    board.closeTaskEditModal(true);
  }

  console.log('TPT9613_EDIT_BUTTONS_PASS');
} catch (err) {
  exitCode = 1;
  console.error(err);
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
}
process.exit(exitCode);
