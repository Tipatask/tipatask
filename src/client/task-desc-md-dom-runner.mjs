// (TPT9469) Runs the real Task Edit modal and the real board card renderer in a DOM process
// isolated from node:test globals. A task description is rendered Markdown in a .task-desc-md box
// on every surface: the card's .card-desc and the modal's .modal-desc-display — the editable
// display, the locked one (task in progress), the read-only one and both sides of the diff view —
// and (TPT9480) the subtask board's parent pane, clamped or expanded. (TPT9481) A Task Edit
// comment's body is one too, a reply's quote inside it, through every rebuild of the list.
// The click-to-edit swap keeps the class; a locked description stays a live document (its image
// opens the preview) but opens no editor and takes no dropped file.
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

// The upload helpers read a dropped file as a data URL; node has no FileReader.
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(
      buffer => this.onload?.({ target: { result: `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}` } }),
      err => this.onerror?.(err),
    );
  }
};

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

const API = 'http://127.0.0.1:4454/api/projects/2';
const SHARED = 'task-desc-md';
// happy-dom's DOMPurify pass drops the first block of rendered Markdown, so every description
// opens with a line no assertion reads.
const DESCRIPTION = [
  'Opening line.',
  '',
  '**Problem:** run `node scripts/run-tests.js` with `--no-git`.',
  '',
  '1. Open `src/client/styles.css`.',
  '2. Compare with the card.',
  '',
  '```sh',
  'cd ai/todo/server',
  '```',
  '',
  `![img](${API}/images/77)`,
  '',
  `Log: [notes.txt](${API}/files/41).`,
].join('\n');

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9469-description-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export { renderCard } from './src/client/task-card.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, renderCard, state, api } = await import(pathToFileURL(bundlePath).href);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  const modal = () => document.getElementById('task-edit-modal');
  const task = (id, overrides = {}) => ({
    id, title: `Title ${id}`, description: DESCRIPTION, status: 'pending',
    category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1,
    agentAssignee: null, ...overrides,
  });
  const tasks = new Map([
    ['TPT1', task('TPT1')],
    ['LOCKED', task('LOCKED', { status: 'in_progress', agentAssignee: 'codex' })],
    // A teammate's task this user may not change: the API's can_edit is false.
    ['OTHER', task('OTHER', { assignee: 2, canEdit: false })],
  ]);
  const fileUploads = [];
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }, { id: 2, user_id: 2, name: 'Bob' }];
  api.tasks.get = async id => structuredClone(tasks.get(id));
  api.tasks.listAll = async () => [...tasks.values()];
  api.tasks.update = async () => ({});
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });
  api.files.upload = async (filename, mimeType, data, taskKey) => {
    fileUploads.push({ filename, taskKey });
    return { id: 50 + fileUploads.length, url: `${API}/files/${50 + fileUploads.length}`, filename, size_bytes: 5 };
  };

  const txt = name => new File(['notes'], name, { type: 'text/plain' });
  const press = (el, type) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
    el.dispatchEvent(event);
    return event;
  };
  const click = el => { press(el, 'mousedown'); press(el, 'click'); };
  const key = (el, k) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  const drag = (zone, type, files = [txt('drop.txt')]) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } });
    zone.dispatchEvent(event);
    return event;
  };
  const display = () => modal().querySelector('.modal-desc-display:not([data-diff-side="old"])');
  const editor = () => modal().querySelector('.modal-desc-textarea');
  const classes = el => [...el.classList];
  // What the shared rules style: every one of these must be inside the box that carries the class.
  const rendered = el => ({
    inlineCode: [...el.querySelectorAll('code')].filter(c => !c.closest('pre')).map(c => c.textContent),
    fenced: el.querySelector('pre > code')?.textContent.trim() ?? null,
    bold: el.querySelector('strong')?.textContent ?? null,
    items: el.querySelectorAll('ol > li').length,
    image: el.querySelector('.md-image img')?.getAttribute('src') ?? null,
    fileChip: el.querySelector('a.file-attachment-link')?.getAttribute('href') ?? null,
  });
  const EXPECTED = {
    inlineCode: ['node scripts/run-tests.js', '--no-git', 'src/client/styles.css'],
    fenced: 'cd ai/todo/server',
    bold: 'Problem:',
    items: 2,
    image: '/api/images/2/77',
    fileChip: '/api/files/2/41',
  };
  const setStatus = (value) => {
    const select = modal().querySelector('.modal-status-select');
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  // 1. The board card: its description box carries the shared class beside its own, with the
  // rendered Markdown inside. A proposal card's editable description carries it too.
  const cardHost = document.createElement('div');
  cardHost.innerHTML = renderCard(task('TPT1'));
  const cardDesc = cardHost.querySelector('.card > .card-desc');
  assert.deepEqual(classes(cardDesc), ['card-desc', SHARED]);
  assert.deepEqual(rendered(cardDesc), EXPECTED);
  cardHost.innerHTML = renderCard(task('TPT1'), { proposal: { rootClass: 'new-task' } });
  assert.deepEqual(classes(cardHost.querySelector('.card-desc')), ['card-desc', SHARED, 'preview-desc']);

  // 2. The editable modal: the same markup in a box with the same class; a click on the display
  // opens the editor, and (TPT9613) it stays text — no button role of its own.
  await board.openTaskEditModal('TPT1');
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED]);
  assert.equal(display().id, 'modal-desc-display');
  assert.equal(display().hasAttribute('data-click-to-edit'), true);
  assert.equal(display().hasAttribute('role'), false);
  assert.deepEqual(rendered(display()), EXPECTED);

  // 3. Click-to-edit swaps in the textarea with the raw Markdown; leaving it swaps the rendered
  // description back into the same box, class kept, edited text rendered as a chip.
  click(display().querySelector('ol > li'));
  let ta = editor();
  assert.equal(ta !== null && document.activeElement === ta, true, 'the editor opened focused');
  assert.equal(display().style.display, 'none');
  assert.equal(ta.value, DESCRIPTION, 'the editor holds the raw Markdown');
  ta.value = DESCRIPTION.replace('`--no-git`', '`--no-git --dry-run`');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  key(ta, 'Escape');
  assert.equal(editor() === null, true, 'Escape closed the editor');
  assert.equal(display().style.display, '');
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED]);
  assert.deepEqual(rendered(display()).inlineCode, ['node scripts/run-tests.js', '--no-git --dry-run', 'src/client/styles.css']);
  assert.equal(modal().querySelector('.btn-modal-save').disabled, false, 'the draft is dirty');
  // Reset rebuilds the form: the fresh display carries the class again.
  click(modal().querySelector('.btn-modal-reset'));
  await settle();
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED]);
  assert.deepEqual(rendered(display()), EXPECTED);

  // 4. A link or an image in the rendered description never opens the editor: the image opens the
  // preview instead.
  click(display().querySelector('.md-image img'));
  assert.equal(editor() === null, true);
  assert.equal(document.querySelector('.img-lightbox-overlay') !== null, true, 'the image preview opened');
  click(document.querySelector('.img-lightbox-overlay'));
  assert.equal(document.querySelector('.img-lightbox-overlay') === null, true);

  // 5. An editable description takes dragged files; once the task is in progress it does not.
  assert.equal(drag(display(), 'dragenter').defaultPrevented, true);
  assert.equal(display().classList.contains('img-drop-active'), true);
  assert.equal(drag(display(), 'dragover').defaultPrevented, true);
  // Locked while the files are still held over it: the drop is left alone and the mark is cleared.
  setStatus('in_progress');
  assert.equal(display().classList.contains('field-locked'), true);
  assert.equal(display().hasAttribute('data-click-to-edit'), false, 'a locked description is no editor trigger');
  assert.equal(drag(display(), 'drop').defaultPrevented, false);
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED, 'field-locked']);
  await settle();
  assert.equal(fileUploads.length, 0, 'nothing was uploaded for a refused drop');
  setStatus('pending');
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED]);
  assert.equal(drag(display(), 'drop').defaultPrevented, true, 'unlocked again, the drop is taken');
  await settle();
  assert.deepEqual(fileUploads, [{ filename: 'drop.txt', taskKey: 'TPT1' }]);
  board.closeTaskEditModal(true);

  // 6. A task in progress: the description is locked but still the rendered text — same class,
  // same markup — and still a live document: its image opens the preview. It opens no editor and
  // takes no file.
  await board.openTaskEditModal('LOCKED');
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED, 'field-locked']);
  assert.equal(display().hasAttribute('data-click-to-edit'), false);
  assert.equal(display().hasAttribute('tabindex'), false);
  assert.deepEqual(rendered(display()), EXPECTED);
  click(display().querySelector('ol > li'));
  assert.equal(editor() === null, true, 'a click opens no editor');
  for (const type of ['dragenter', 'dragover', 'drop']) {
    assert.equal(drag(display(), type).defaultPrevented, false, `${type} is left alone`);
  }
  assert.equal(display().classList.contains('img-drop-active'), false);
  await settle();
  assert.equal(fileUploads.length, 1, 'no upload for a file dropped on a locked description');
  click(display().querySelector('.md-image img'));
  assert.equal(document.querySelector('.img-lightbox-overlay') !== null, true, 'the image preview still opens');
  click(document.querySelector('.img-lightbox-overlay'));
  board.closeTaskEditModal(true);

  // 7. Read-only mode (another member's task): same class, same markup, no editor, no File row.
  await board.openTaskEditModal('OTHER');
  assert.equal(modal().querySelector('.modal-readonly-banner') !== null, true);
  assert.deepEqual(classes(display()), ['modal-desc-display', SHARED, 'field-locked']);
  assert.equal(display().hasAttribute('data-click-to-edit'), false);
  assert.deepEqual(rendered(display()), EXPECTED);
  click(display().querySelector('ol > li'));
  assert.equal(editor() === null, true);
  assert.equal(modal().querySelector('.modal-desc-embed') === null, true);
  assert.equal(drag(display(), 'drop').defaultPrevented, false);
  board.closeTaskEditModal(true);

  // 8. Diff mode: CURRENT and PROPOSED are both rendered descriptions with the class; changed
  // words are marked inside a chip too; while PROPOSED is edited CURRENT shows raw text and keeps
  // its class; afterwards both are rendered again.
  await board.openTaskEditModal('TPT1', {
    preloadedTask: task('TPT1', { description: DESCRIPTION.replace('`--no-git`', '`--no-git --dry-run`') }),
    compareTask: task('TPT1'),
    onSavePreview: async () => {},
  });
  const side = name => modal().querySelector(`.modal-desc-display[data-diff-side="${name}"]`);
  assert.deepEqual(classes(side('old')), ['modal-desc-display', SHARED]);
  assert.deepEqual(classes(side('new')), ['modal-desc-display', SHARED]);
  assert.deepEqual(rendered(side('old')).inlineCode, EXPECTED.inlineCode);
  assert.deepEqual(rendered(side('new')).inlineCode, ['node scripts/run-tests.js', '--no-git --dry-run', 'src/client/styles.css']);
  const added = side('new').querySelector('ins.diff-added');
  assert.equal(added !== null && added.closest('code') !== null, true, 'the added word is marked inside its chip');
  assert.equal(side('old').hasAttribute('data-click-to-edit'), false, 'CURRENT is no editor trigger');
  assert.equal(side('new').hasAttribute('data-click-to-edit'), true);
  click(side('new').querySelector('ol > li'));
  ta = editor();
  assert.equal(ta !== null, true);
  assert.deepEqual(classes(side('old')), ['modal-desc-display', SHARED, 'diff-raw-mode']);
  key(ta, 'Escape');
  assert.equal(editor() === null, true);
  assert.deepEqual(classes(side('old')), ['modal-desc-display', SHARED]);
  assert.deepEqual(rendered(side('old')).inlineCode, EXPECTED.inlineCode);
  board.closeTaskEditModal(true);

  // 9. (TPT9480) The subtask board's parent pane renders the drilled-into task's description into
  // a .task-desc-md box too: clamped to three lines until Show more, the class kept beside the
  // clamp in both states.
  const paneHost = document.createElement('div');
  const paneDesc = () => paneHost.querySelector('.parent-task-pane > .parent-task-pane-desc');
  paneHost.innerHTML = board.renderParentTaskPane(task('TPT1'), { children: [] });
  assert.deepEqual(classes(paneDesc()), ['parent-task-pane-desc', SHARED, 'clamped']);
  assert.deepEqual(rendered(paneDesc()), EXPECTED);
  board.setParentPaneExpanded(true);
  paneHost.innerHTML = board.renderParentTaskPane(task('TPT1'), { children: [] });
  assert.deepEqual(classes(paneDesc()), ['parent-task-pane-desc', SHARED]);
  assert.deepEqual(rendered(paneDesc()), EXPECTED);
  board.setParentPaneExpanded(false);

  // 10. (TPT9481) Task Edit comments: every comment body is a .task-desc-md box, a reply's quote
  // inside it, so a comment's Markdown reads like the description above it. Each rebuild of the
  // list keeps the class: the Comments tab opening, an inline edit opened, cancelled and saved, and
  // a posted reply. (A comment opens with a line no assertion reads, as the description does.)
  const COMMENT_MD = [
    'Opening line.',
    '',
    '**Problem:** run `node scripts/run-tests.js` in @src/client/styles.css first.',
    '',
    '1. Open `src/client/styles.css`.',
    '2. Compare with the card.',
    '',
    '```sh',
    'cd ai/todo/server',
    '```',
  ].join('\n');
  const REPLY_MD = [
    '<!-- tipatask:reply:51 -->',
    '> **Alice:** Quoted lead line.',
    '>',
    '> - quoted item with `quoted-chip`',
    '',
    'Opening line.',
    '',
    'Thanks: see `reply-chip`.',
  ].join('\n');
  const ALICE = { id: 1, name: 'Alice', email: 'alice@example.com' };
  const BOB = { id: 2, name: 'Bob', email: 'bob@example.com' };
  const PLAIN_MD = 'Opening line.\n\nFirst line\nsecond line\n\nA new paragraph.';
  const COMMENTS = [
    { id: 51, content: COMMENT_MD, comment_type: 'comment', created_at: '2026-12-01T09:00:00.000Z', updated_at: null, user: ALICE },
    { id: 52, content: REPLY_MD, comment_type: 'comment', created_at: '2026-12-01T09:05:00.000Z', updated_at: null, user: BOB },
    { id: 53, content: PLAIN_MD, comment_type: 'comment', created_at: '2026-12-01T09:10:00.000Z', updated_at: null, user: BOB },
  ];
  api.tasks.comments.list = async id => (id === 'TPT1' ? structuredClone(COMMENTS) : []);
  api.tasks.comments.update = async (id, commentId, content) => (
    { ...structuredClone(COMMENTS.find(c => c.id === commentId)), content, updated_at: '2026-12-01T10:00:00.000Z' });
  api.tasks.comments.create = async (id, content) => (
    { id: 60, content, comment_type: 'comment', created_at: '2026-12-01T10:05:00.000Z', updated_at: null, user: ALICE });
  const commentItem = id => modal().querySelector(`.comment-item[data-comment-id="${id}"]`);
  const commentBody = id => commentItem(id)?.querySelector('.comment-body');
  const ownCode = body => [...body.querySelectorAll('code')].filter(c => !c.closest('pre, .comment-citation')).map(c => c.textContent);
  const everyBodyShared = (label) => {
    const bodies = [...modal().querySelectorAll('.comments-list .comment-body')];
    assert.ok(bodies.length > 0, `${label}: no comment body rendered`);
    for (const body of bodies) {
      assert.deepEqual(classes(body), ['comment-body', SHARED], `${label}: comment ${body.closest('.comment-item').dataset.commentId}`);
    }
  };
  const quoteOf = id => commentBody(id)?.querySelector('blockquote.comment-citation-text') ?? null;

  await board.openTaskEditModal('TPT1');
  await settle();
  click(modal().querySelector('.modal-tab-btn[data-tab="comments"]'));
  await settle();
  everyBodyShared('the Comments tab');
  const first = commentBody(51);
  assert.deepEqual(ownCode(first), ['node scripts/run-tests.js', 'src/client/styles.css']);
  assert.equal(first.querySelector('pre > code')?.textContent.trim(), 'cd ai/todo/server');
  assert.equal(first.querySelector('strong')?.textContent, 'Problem:');
  assert.equal(first.querySelectorAll('ol > li').length, 2);
  assert.equal(first.querySelector('.file-ref')?.textContent, '@src/client/styles.css');
  // The reply's quote is inside the body's box, so the same rules draw its list and chip.
  assert.equal(quoteOf(52) !== null && quoteOf(52).closest(`.${SHARED}`) === commentBody(52), true, 'the quote sits inside the shared box');
  assert.deepEqual([...quoteOf(52).querySelectorAll('li code')].map(c => c.textContent), ['quoted-chip']);
  assert.deepEqual(ownCode(commentBody(52)), ['reply-chip']);
  // Plain text keeps its breaks without kept whitespace: a single newline is a <br> inside its
  // paragraph, a blank line starts the next paragraph.
  const paragraphs = [...commentBody(53).querySelectorAll('p')];
  const broken = paragraphs.find(p => p.textContent.startsWith('First line'));
  assert.equal(broken !== undefined && broken.querySelector('br') !== null, true, 'the single newline is a <br>');
  assert.equal(paragraphs.some(p => p.textContent === 'A new paragraph.'), true, 'the blank line starts a paragraph');

  // Edit, then Cancel: the list is rebuilt each time.
  click(commentItem(51).querySelector('.comment-edit-btn'));
  assert.equal(commentItem(51).querySelector('.comment-edit-input') !== null, true, 'comment 51 is in edit mode');
  everyBodyShared('edit mode');
  click(commentItem(51).querySelector('.comment-edit-cancel'));
  everyBodyShared('after Cancel');
  // Edit, then Save: the saved text renders in the shared box with its new chip.
  click(commentItem(51).querySelector('.comment-edit-btn'));
  const commentEditor = commentItem(51).querySelector('.comment-edit-input');
  commentEditor.value = COMMENT_MD.replace('`node scripts/run-tests.js`', '`node scripts/run-tests.js --no-git`');
  commentEditor.dispatchEvent(new Event('input', { bubbles: true }));
  click(commentItem(51).querySelector('.comment-edit-save'));
  await settle();
  assert.equal(commentItem(51).querySelector('.comment-edited') !== null, true, 'the comment was saved');
  everyBodyShared('after Save');
  assert.deepEqual(ownCode(commentBody(51)), ['node scripts/run-tests.js --no-git', 'src/client/styles.css']);
  // Reply, then Submit: the posted reply renders in the shared box, its quote inside it.
  click(commentItem(51).querySelector('.comment-reply-btn'));
  const composer = modal().querySelector('.comment-input');
  composer.value += 'Opening line.\n\nPosted with `posted-chip`.';
  click(modal().querySelector('.comment-submit'));
  await settle();
  assert.equal(commentItem(60) !== null, true, 'the reply was posted');
  everyBodyShared('after a posted reply');
  assert.equal(quoteOf(60) !== null && quoteOf(60).closest(`.${SHARED}`) === commentBody(60), true);
  assert.deepEqual(ownCode(commentBody(60)), ['posted-chip']);
  board.closeTaskEditModal(true);

  console.log('TPT9469_DESCRIPTION_PASS');
} catch (err) {
  exitCode = 1;
  console.error(err);
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
}
process.exit(exitCode);
