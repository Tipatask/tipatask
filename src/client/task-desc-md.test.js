// (TPT9469) A task description reads the same wherever it is shown — the board card, the Task Edit
// modal and (TPT9480) the subtask board's parent pane and the To-Do drawer: every box carries
// .task-desc-md, and every rule for an element inside the rendered Markdown (inline code and
// @file chips, fenced code, paragraph and list spacing, bold labels) hangs off that class, so the
// surfaces cannot drift apart again. (TPT9481) A Task Edit comment's body carries it too, so a
// comment reads like the description above it. (TPT9487) So do the import previews (the
// Reiterate → Trello modal and the Trello and Gmail wizards), which show the Markdown a new task's
// description will get. A locked description (task in progress, read-only
// task) stays readable in the modal and takes no dropped file. The palette contrast of the chips
// is guarded in theme-default.test.js; the DOM half here runs the real card and parent pane
// renderers and the real modal, comments included, in its own process
// (task-desc-md-dom-runner.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'Event', 'MouseEvent', 'KeyboardEvent', 'HTMLElement', 'Node',
  'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
// The upload path's toasts paint on an animation frame.
globalThis.requestAnimationFrame ??= callback => setTimeout(callback, 0);
globalThis.cancelAnimationFrame ??= handle => clearTimeout(handle);
// file-attach.js reads an uploaded file as a data URL; node has no FileReader.
globalThis.FileReader = class {
  readAsDataURL(blob) {
    blob.arrayBuffer().then(
      buffer => this.onload?.({ target: { result: `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}` } }),
      err => this.onerror?.(err),
    );
  }
};

const { attachFileDrop } = await import('./embed-menu.js');
const { api } = await import('./api-client.js');

after(async () => { await window.happyDOM.abort(); });

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const SHARED = '.task-desc-md';
// The boxes that carry the shared class: the description boxes, (TPT9481) a comment's body,
// with a reply's quote inside it, and (TPT9487) the import previews.
const SURFACE = /\.(?:card-desc|modal-desc-display|parent-task-pane-desc|drawer-desc|comment-body|comment-citation-text|trello-import-preview)(?![\w-])/;
// The elements of the rendered text the shared class styles.
const OWNED = /^(?:p|ul|ol|li|code|pre|strong|b|a)(?![\w-])|^\.file-ref(?![\w-])/;

// Comma-separated selectors, with :is(…) / :not(…) lists left whole.
function splitSelectors(list) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '(') depth++;
    else if (list[i] === ')') depth--;
    else if (list[i] === ',' && depth === 0) { out.push(list.slice(start, i)); start = i + 1; }
  }
  out.push(list.slice(start));
  return out.map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
}

// Every style rule of the sheet, comments stripped: { selectors, body }. A rule nested in an
// at-rule is read like any other, since a selector cannot hold a brace.
const RULES = [...read('./styles.css').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)]
  .map(m => ({ selectors: splitSelectors(m[1]), body: m[2] }));

// The declarations of every rule that names `selector` exactly, later ones winning.
function declarations(selector) {
  const out = {};
  let found = false;
  for (const { selectors, body } of RULES) {
    if (!selectors.includes(selector)) continue;
    found = true;
    for (const d of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) out[d[1]] = d[2].trim();
  }
  return found ? out : null;
}

// A selector's subject (its last compound) and what stands before it.
function subjectOf(selector) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0 && ' >+~'.includes(ch)) start = i + 1;
  }
  return { ancestors: selector.slice(0, start), subject: selector.slice(start) };
}

test('every description box carries .task-desc-md: the card, Task Edit, its comments, the parent pane, the To-Do drawer, the import previews', () => {
  const card = read('./task-card.js');
  assert.match(card, /<div class="card-desc task-desc-md\$\{proposal \? ' preview-desc' : ''\}"/, 'renderCard() tags its description box');
  const modal = read('./task-edit-modal.js');
  const boxes = [...modal.matchAll(/class="(modal-desc-display[^"]*)"/g)].map(m => m[1]);
  assert.equal(boxes.length, 3, 'the plain description and both sides of the diff view');
  for (const cls of boxes) assert.equal(cls, 'modal-desc-display task-desc-md');
  // (TPT9481) A comment's body, rendered by _renderCommentItem(); a reply's quote is inside it.
  const commentBodies = [...modal.matchAll(/class="(comment-body[^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(commentBodies, ['comment-body task-desc-md'], '_renderCommentItem() tags the comment body');
  const item = modal.slice(modal.indexOf('\nfunction _renderCommentItem('), modal.indexOf('\nfunction _renderModalComments('));
  assert.match(item, /<div class="comment-body task-desc-md"[^\n]*?>\$\{_renderCommentBody\(comment\)\}<\/div>/, 'the body holds the rendered comment, the quote included');
  // (TPT9480) The subtask board's parent pane (its clamp class beside the shared one) and the
  // To-Do drawer, whose markup lives in the page shell, outside any module a DOM test can import.
  const pane = [...read('./task-board.js').matchAll(/class="(parent-task-pane-desc[^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(pane, ["parent-task-pane-desc task-desc-md${_parentPaneExpanded ? '' : ' clamped'}"], 'renderParentTaskPane() tags its description box');
  const template = read('./template.html');
  const start = template.indexOf('\nfunction openTodoDrawer(');
  const end = template.indexOf('\nfunction closeTodoDrawer(', start);
  assert.ok(start >= 0 && end > start, 'openTodoDrawer() not found in template.html');
  const drawer = template.slice(start, end);
  assert.deepEqual([...drawer.matchAll(/class="(drawer-desc[^"]*)"/g)].map(m => m[1]), ['drawer-desc task-desc-md'], 'openTodoDrawer() tags its description box');
  assert.match(drawer, /<div class="drawer-desc task-desc-md">\$\{descHtml\}<\/div>/);
  assert.match(drawer, /const descHtml = renderMarkdown\(task\.description \|\| ''\);/, 'the drawer renders the description through renderMarkdown()');
  // (TPT9487) The import previews: the Reiterate → Trello modal's, and the Trello and Gmail
  // wizards' (#tw-preview, #gw-preview). Each renders the Markdown the new task's description gets.
  const board = read('./task-board.js');
  const previews = [...board.matchAll(/class="(trello-import-preview[^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(previews, [
    'trello-import-preview task-desc-md',
    'trello-import-preview trello-wizard-preview task-desc-md',
    'trello-import-preview gmail-wizard-preview task-desc-md',
  ], 'showTrelloImportModal() and both import wizards tag their preview box');
  const fills = [...board.matchAll(/previewEl\.innerHTML = (renderMarkdown\(previewMd\)[^;]*);/g)].map(m => m[1]);
  assert.equal(fills.length, 3, 'each preview renders its Markdown through renderMarkdown()');
});

test('styles.css: the description elements are styled through .task-desc-md', () => {
  for (const el of ['p', 'ul', 'ol', 'li', 'strong', 'code', 'pre', 'pre code', '.file-ref', 'a']) {
    assert.ok(declarations(`${SHARED} ${el}`), `no ${SHARED} ${el} rule`);
  }
  // The inline code chip: its own fill and text colour from palette tokens, a small monospace.
  const chip = declarations(`${SHARED} code`);
  assert.equal(chip.background, 'var(--c-bg-tier)');
  assert.equal(chip.color, 'var(--c-text-secondary)');
  assert.equal(chip.padding, '0.1em 0.35em');
  assert.equal(chip['border-radius'], '3px');
  assert.equal(chip['font-size'], '0.85em');
  assert.match(chip['font-family'], /monospace$/);
  // A fenced block: the same fill as one padded block, scrolled sideways unless a surface wraps it.
  const block = declarations(`${SHARED} pre code`);
  assert.equal(block.background, 'var(--c-bg-tier)');
  assert.equal(block.display, 'block');
  assert.equal(declarations(`${SHARED} pre`)['overflow-x'], 'auto');
  // An @file reference: the chip in the accent text colour.
  const ref = declarations(`${SHARED} .file-ref`);
  assert.equal(ref.background, 'var(--c-bg-tier)');
  assert.equal(ref.color, 'var(--c-primary-text)');
  // Blocks are spaced, lists keep their markers, bold labels are bold.
  assert.equal(declarations(`${SHARED} p`)['margin-bottom'], '0.4em');
  assert.equal(declarations(`${SHARED} ul`)['list-style'], 'disc');
  assert.equal(declarations(`${SHARED} ol`)['list-style'], 'decimal');
  assert.equal(declarations(`${SHARED} strong`)['font-weight'], '700');
  // (TPT9479) A web link: the accent text colour, underlined. The browser's own link colours
  // (#9e9eff in a dark palette) never show, visited or not: no rule styles a :visited link.
  const link = declarations(`${SHARED} a`);
  assert.equal(link.color, 'var(--c-primary-text)');
  assert.equal(link['text-decoration'], 'underline');
  const visited = RULES.flatMap(({ selectors }) => selectors).filter(s => /:visited\b/.test(s));
  assert.deepEqual(visited, [], 'a :visited rule would paint visited description links in another colour');
});

test('styles.css: no rule styles a description element through a surface selector', () => {
  // A rule on `.card-desc code` or `.modal-desc-display p` restyles one surface only — how the
  // modal once lost its code chips, and how (TPT9481) comments never had them. The exceptions: a
  // card state (the completed card outlines its chips), a surface wrapping its fenced blocks
  // instead of scrolling them sideways (the modal, (TPT9480) the parent pane and the To-Do drawer,
  // (TPT9481) a comment, and (TPT9487) an import preview), and the parent pane's clamp cutting a
  // fenced block at the third line.
  const WRAP_ONLY = ['.modal-desc-display pre', '.parent-task-pane-desc pre', '.drawer-desc pre', '.comment-body pre', '.trello-import-preview pre'];
  const CLAMP = '.parent-task-pane-desc.clamped ';
  const offenders = [];
  for (const { selectors } of RULES) {
    for (const selector of selectors) {
      if (selector.startsWith('.card[data-status-role=') || WRAP_ONLY.includes(selector) || selector.startsWith(CLAMP)) continue;
      const { ancestors, subject } = subjectOf(selector);
      if (SURFACE.test(ancestors) && OWNED.test(subject)) offenders.push(selector);
    }
  }
  assert.deepEqual(offenders, [], `move these to ${SHARED}: ${offenders.join('; ')}`);
  for (const selector of WRAP_ONLY) {
    const wrap = declarations(selector);
    assert.ok(wrap, `no ${selector} rule`);
    assert.deepEqual(Object.keys(wrap).sort(), ['overflow-wrap', 'white-space'], `${selector} only says how a long line gives way`);
    assert.equal(wrap['white-space'], 'pre-wrap');
    assert.equal(wrap['overflow-wrap'], 'anywhere');
  }
  // The clamp's own rules only say where a fenced block is cut: the block is no scroll container
  // (the clamp then counts its lines) and its text is clipped at the cut. Never a colour or a size.
  const clampSelectors = RULES.flatMap(({ selectors }) => selectors.filter(s => s.startsWith(CLAMP))).sort();
  assert.deepEqual(clampSelectors, [`${CLAMP}pre`, `${CLAMP}pre code`]);
  assert.deepEqual(declarations(`${CLAMP}pre`), { overflow: 'visible' });
  assert.deepEqual(declarations(`${CLAMP}pre code`), { overflow: 'clip', 'overflow-clip-margin': 'content-box' });
});

test('styles.css: a comment body is a description box on the card surface that keeps no whitespace', () => {
  // (TPT9481) pre-wrap on the body showed the newlines renderMarkdown() writes between block tags
  // as blank lines; a line break inside a paragraph is a <br> already.
  const body = declarations('.comment-body');
  assert.ok(body, 'no .comment-body rule');
  assert.equal(body['white-space'], undefined, 'the body keeps no whitespace of its own');
  assert.equal(body['overflow-wrap'], 'anywhere', 'a word longer than the line still breaks');
  // Like every description box it paints the card surface the chip fill is tuned against, with
  // a hairline edge.
  assert.equal(body.background, 'var(--c-bg-card)');
  assert.equal(body.border, '1px solid var(--c-border)');
  // Nothing in a comment breaks inside a word that fits on a line.
  const breakAll = RULES.filter(({ selectors, body: decls }) => selectors.some(s => /\.comment-(?:body|citation)/.test(s)) && /word-break\s*:\s*break-all/.test(decls));
  assert.deepEqual(breakAll.map(({ selectors }) => selectors.join(', ')), []);
});

test('styles.css: an import preview is a description box on the card surface whose long lines give way', () => {
  // (TPT9487) The box scrolls down, never sideways: a long word or chip breaks, a fenced block wraps
  // (WRAP_ONLY above). It keeps no whitespace of its own, like a comment body.
  const box = declarations('.trello-import-preview');
  assert.ok(box, 'no .trello-import-preview rule');
  assert.equal(box['overflow-wrap'], 'break-word');
  assert.equal(box['overflow-y'], 'auto');
  assert.equal(box['overflow-x'], undefined, 'the preview must not scroll sideways');
  assert.equal(box['white-space'], undefined);
  assert.equal(box.background, 'var(--c-bg-card)');
});

test('styles.css: a locked description stays readable; only a description a click edits shows the hover accent', () => {
  // .field-locked fades a control and takes it out of pointer hit-testing …
  const locked = declarations('.field-locked');
  assert.equal(locked.opacity, '0.5');
  assert.equal(locked['pointer-events'], 'none');
  // … which on the description would dim its text under 4.5:1 and stop the wheel from scrolling
  // its own scroll region. The description opts out of both (two classes outrank the one above).
  const description = declarations('.modal-desc-display.field-locked');
  assert.ok(description, 'no .modal-desc-display.field-locked rule');
  assert.equal(description.opacity, '1');
  assert.equal(description['pointer-events'], 'auto');
  // (TPT9613) The display is text, never a button: the accent follows data-click-to-edit.
  assert.equal(declarations('.modal-desc-display[data-click-to-edit]:hover')?.['border-color'], 'var(--c-primary)');
  assert.equal(declarations('.modal-desc-display:hover'), null, 'a description that opens no editor must not show the hover accent');
});

// ── attachFileDrop(zone, target, { accepts }) ──

const txt = name => new File(['notes'], name, { type: 'text/plain' });
function drag(zone, type) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [txt('drop.txt')], dropEffect: 'none' } });
  zone.dispatchEvent(event);
  return event;
}

test('attachFileDrop: a zone that does not accept takes no drag and uploads nothing', async (t) => {
  // The upload path raises toasts on timers; none of them may outlive the test.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const realUpload = api.files.upload;
  const sent = [];
  api.files.upload = async (filename) => { sent.push(filename); return { id: 7, url: '/api/files/2/7', filename }; };
  t.after(() => { api.files.upload = realUpload; document.body.innerHTML = ''; });

  document.body.innerHTML = '<div id="zone"></div><textarea id="field"></textarea>';
  const zone = document.getElementById('zone');
  const field = document.getElementById('field');
  let open = false;
  const uploads = [];
  attachFileDrop(zone, field, { accepts: () => open, onFileUpload: (upload, file) => uploads.push({ upload, name: file.name }) });

  // Closed: every drag event is left to the browser, the zone is never marked, nothing uploads.
  for (const type of ['dragenter', 'dragover', 'drop']) {
    assert.equal(drag(zone, type).defaultPrevented, false, `${type} left alone while the zone does not accept`);
    assert.equal(zone.classList.contains('img-drop-active'), false);
  }
  assert.equal(uploads.length, 0);

  // Open: the drag is taken and the zone marked.
  open = true;
  assert.equal(drag(zone, 'dragenter').defaultPrevented, true);
  assert.equal(zone.classList.contains('img-drop-active'), true);
  assert.equal(drag(zone, 'dragover').defaultPrevented, true);

  // It stops accepting while the files are still held over it: the drop is refused and the mark
  // does not stay behind.
  open = false;
  assert.equal(drag(zone, 'drop').defaultPrevented, false);
  assert.equal(zone.classList.contains('img-drop-active'), false);
  assert.equal(uploads.length, 0);

  // Open again: the drop is taken and its file uploaded into the field.
  open = true;
  drag(zone, 'dragenter');
  assert.equal(drag(zone, 'drop').defaultPrevented, true);
  assert.equal(zone.classList.contains('img-drop-active'), false);
  assert.deepEqual(uploads.map(u => u.name), ['drop.txt']);
  await uploads[0].upload;
  assert.deepEqual(sent, ['drop.txt']);
  assert.equal(field.value, '[drop.txt](/api/files/2/7)');
});

test('attachFileDrop: without `accepts` a zone always takes files', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.after(() => { document.body.innerHTML = ''; });
  document.body.innerHTML = '<div id="zone"></div><textarea id="field"></textarea>';
  const zone = document.getElementById('zone');
  attachFileDrop(zone, document.getElementById('field'), {});
  assert.equal(drag(zone, 'dragenter').defaultPrevented, true);
  assert.equal(zone.classList.contains('img-drop-active'), true);
  drag(zone, 'dragleave');
  assert.equal(zone.classList.contains('img-drop-active'), false);
});

// ── The real card and modal ──

test('card, Task Edit, comment and parent pane: one rendered box on every surface and in every modal state', () => {
  const runner = new URL('./task-desc-md-dom-runner.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(runner)], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /TPT9469_DESCRIPTION_PASS/);
});
