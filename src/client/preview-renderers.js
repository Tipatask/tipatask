// A renderer receives the preview and returns a DOM node. The tab's signal owns any media URLs.
import { getLocale, t } from './i18n.js';
import { renderMarkdown } from './utils.js';
import { HIGHLIGHT_LIMIT, highlightSource, languageForPath } from './syntax-highlight.js';

const renderers = new Map();

export function registerPreviewRenderer(kind, render) {
  if (typeof render !== 'function') throw new TypeError('Expected a preview renderer');
  renderers.set(kind, render);
}

function message(key) {
  const el = document.createElement('p');
  el.setAttribute('role', 'status');
  el.dataset.viewerMessage = 'taskChat.viewer.' + key;
  el.textContent = t(el.dataset.viewerMessage);
  return el;
}

// (TPT9605) highlight.js markup parsed inert in a <template>. It may hold nothing but classed
// spans around the text it was given, or the source is shown plain: the gutter counts the lines
// of that same text.
function highlightedSource(text, language) {
  const html = highlightSource(text, language);
  if (html === null) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const el of template.content.querySelectorAll('*')) {
    if (el.tagName !== 'SPAN' || el.attributes.length !== 1 || !el.hasAttribute('class')) return null;
  }
  return template.content.textContent === text ? template.content : null;
}

// Source up to this many characters is coloured before it first paints. Longer source paints
// plain at once and takes its colours one frame later, so a large file opens as fast as a plain
// one; the colours change no line's height, so a scrolled-to line stays in place.
export const EAGER_HIGHLIGHT_LIMIT = 256 * 1024;

function colourSource(code, text, language) {
  const highlighted = highlightedSource(text, language);
  if (!highlighted) return;
  code.replaceChildren(highlighted);
  code.dataset.language = language;
}

function afterNextPaint(run) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(run, 0));
  else setTimeout(run, 0);
}

// The source with line numbers, coloured by the grammar its file name picks (`name`, the file
// name a download gave, before the shown `path`); plain text for any other file. `data-lines`
// holds its line count: the lines a link can mark (chat-file-preview.js highlightFileLines()).
function numberedText({ content, path, name, signal }) {
  // Two text nodes keep even a newline-heavy 1 MiB file from creating a DOM row per line.
  const pre = document.createElement('pre');
  pre.className = 'file-preview-source';
  const text = String(content).replace(/\r\n?/g, '\n');
  const count = 1 + (text.match(/\n/g)?.length || 0);
  pre.dataset.lines = String(count);
  const gutter = document.createElement('span');
  gutter.className = 'file-preview-gutter';
  gutter.setAttribute('aria-hidden', 'true');
  gutter.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
  const code = document.createElement('code');
  code.textContent = text;
  const language = languageForPath(name || path);
  if (language && text.length <= EAGER_HIGHLIGHT_LIMIT) colourSource(code, text, language);
  else if (language && text.length <= HIGHLIGHT_LIMIT) {
    // Not once the tab closed or its preview was drawn again (a Markdown file between source and
    // document).
    afterNextPaint(() => { if (code.isConnected && !signal?.aborted) colourSource(code, text, language); });
  }
  pre.append(gutter, code);
  return pre;
}

// (TPT9671) An HTML file — by its name (`name`, else `path`: .html, .htm) or its media type
// (text/html) — opens with a Rendered / Source switch (htmlPreview()).
const HTML_NAME = /\.html?$/i;

export function isHtmlPreview(preview) {
  return preview?.mime === 'text/html' || HTML_NAME.test(String(preview?.name || preview?.path || ''));
}

// What a rendered page may load: nothing from any address, the app's own included — no script,
// style sheet, font, image, frame or media. Its inline styles, and images and fonts written into
// it as data: URLs, still draw.
export const RENDERED_PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

// The ring a keyboard-focused page draws around the frame's edge, inside its rounded corners: blue
// over a white line, seen on light and dark pages alike, over anything the page draws. Forced
// colours drop shadows: there it is the system highlight.
const PAGE_FOCUS_STYLE = ':root:focus-visible{outline:none}'
  + ':root:focus-visible::after{content:"";position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
  + 'border-radius:7px;box-shadow:inset 0 0 0 2px #0b57d0,inset 0 0 0 3px #fff}'
  + '@media (forced-colors:active){:root:focus-visible::after{outline:2px solid Highlight;outline-offset:-2px}}';

// The document a rendered page's frame draws. The file is parsed inert (a DOMParser document runs
// no script and loads nothing) and written back with RENDERED_PAGE_POLICY first in its head, ahead
// of every element that could load something, and with every link, in <template> contents too,
// aimed at a new window, which a frame sandboxed without allow-popups never opens: a click goes
// nowhere and the frame never navigates. (A link the frame followed would load the app's own
// address, where the page's relative URLs resolve, and Electron stamps the window's capability on
// every request its pages make to the app, a frame's included.) <link> elements go, resource hints
// with them, which the policy does not cover; so do refresh <meta> elements and nested srcdoc
// documents. The page's root takes keyboard focus (tabindex), so Tab reaches a page with no link or
// control of its own and the keys scroll it: a sandboxed frame is never a tab stop itself. Focus
// inside the frame never shows in the app (its element matches no :focus), so the root draws the
// ring itself, around the frame's edge (PAGE_FOCUS_STYLE). A srcdoc document is never in quirks
// mode, so the doctype is always the standard one.
export function renderedPageSource(text) {
  const doc = new DOMParser().parseFromString(String(text ?? '').replace(/^\uFEFF/, ''), 'text/html');
  const scopes = [doc];
  for (let i = 0; i < scopes.length; i++) {
    for (const template of scopes[i].querySelectorAll('template')) scopes.push(template.content);
  }
  for (const scope of scopes) {
    for (const el of scope.querySelectorAll('link')) el.remove();
    for (const el of scope.querySelectorAll('meta[http-equiv]')) {
      if (el.getAttribute('http-equiv').trim().toLowerCase() === 'refresh') el.remove();
    }
    for (const el of scope.querySelectorAll('[srcdoc]')) el.removeAttribute('srcdoc');
    for (const el of scope.querySelectorAll('[target]')) el.removeAttribute('target');
    for (const el of scope.querySelectorAll('a, area')) el.setAttribute('target', '_blank');
  }
  const policy = doc.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', RENDERED_PAGE_POLICY);
  const base = doc.createElement('base');
  base.setAttribute('target', '_blank');
  doc.head.prepend(policy, base);
  if (!doc.documentElement.hasAttribute('tabindex')) doc.documentElement.setAttribute('tabindex', '0');
  const ring = doc.createElement('style');
  ring.textContent = PAGE_FOCUS_STYLE;
  doc.head.append(ring);
  return '<!DOCTYPE html>' + doc.documentElement.outerHTML;
}

const HTML_VIEWS = ['rendered', 'source'];
const SVG_OPEN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">';
const VIEW_ICONS = {
  rendered: SVG_OPEN + '<path d="M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8Z"/><circle cx="8" cy="8" r="1.9"/></svg>',
  source: SVG_OPEN + '<path d="M5.25 4.5 1.75 8l3.5 3.5"/><path d="M10.75 4.5 14.25 8l-3.5 3.5"/><path d="M9.1 3 6.9 13"/></svg>',
};
const SANDBOX_ICON = SVG_OPEN + '<path d="M8 1.75 13.25 3.6v3.9c0 3.1-2.2 5.55-5.25 6.75C4.95 13.05 2.75 10.6 2.75 7.5V3.6Z"/><path d="m5.9 7.95 1.45 1.45 2.85-2.85"/></svg>';

let htmlPreviewSeq = 0;
const htmlViews = new WeakMap(); // .file-preview-html → its show(view)

function htmlPreviewIn(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  return root.classList?.contains('file-preview-html') ? root : root.querySelector('.file-preview-html');
}

// Shows `view` ('rendered' or 'source') of the HTML preview in `root` (a drawer panel, or the
// preview itself), as a link to the file does: no onViewChange() call, which reports the user's
// own picks. False when `root` holds no HTML preview.
export function showPreviewView(root, view) {
  const show = htmlViews.get(htmlPreviewIn(root));
  if (!show) return false;
  show(view);
  return true;
}

// How much of the top of a scrolled panel its preview keeps covered: the height of the HTML
// preview's switch bar, which sticks there; 0 for any other preview.
export function previewTopCover(root) {
  const bar = htmlPreviewIn(root)?.querySelector('.file-preview-html-bar');
  return (bar && bar.getBoundingClientRect().height) || 0;
}

// The page in a frame: srcdoc, and an empty sandbox set before it, so no script runs, nothing is
// submitted or opened, and the page has an opaque origin, which reaches neither the app nor its
// storage. renderedPageSource() keeps it from loading anything or navigating.
function renderedPage(preview, describedBy) {
  const frame = document.createElement('iframe');
  frame.className = 'file-preview-html-frame';
  frame.setAttribute('sandbox', '');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('aria-describedby', describedBy);
  frame.title = preview.path || preview.name || '';
  frame.setAttribute('srcdoc', renderedPageSource(preview.content));
  return frame;
}

// (TPT9671) An HTML file under a Rendered / Source switch: the page in a sandboxed frame
// (renderedPage()), or its numbered, coloured source (numberedText()). It opens on the source when
// the preview asks for a `line`, else on the page. Each view is built the first time it shows and
// then kept, so a switch back is instant and the source keeps its place and its marked lines.
// `onViewChange(view)` reports each view the user picks; showPreviewView() switches for a link.
function htmlPreview(preview) {
  const root = document.createElement('div');
  root.className = 'file-preview-html';
  const bar = document.createElement('div');
  bar.className = 'file-preview-html-bar';
  const group = document.createElement('div');
  group.className = 'file-preview-views';
  group.setAttribute('role', 'group');
  const buttons = HTML_VIEWS.map((view) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-preview-view';
    btn.dataset.view = view;
    btn.innerHTML = VIEW_ICONS[view];
    btn.append(document.createElement('span'));
    btn.addEventListener('click', () => show(view, { user: true }));
    return btn;
  });
  group.append(...buttons);
  // Shown with the page only: why its scripts do nothing and its linked files are missing.
  const note = document.createElement('span');
  note.className = 'file-preview-html-note';
  note.innerHTML = SANDBOX_ICON;
  const noteText = document.createElement('span');
  noteText.id = `file-preview-html-note-${++htmlPreviewSeq}`;
  note.append(noteText);
  bar.append(group, note);
  root.append(bar);
  if (preview.truncated) root.append(message('truncated'));

  let frame = null;
  let source = null;
  let sourcePlace = null; // the scroll offsets of the panel when the source was last left

  function show(view, { user = false } = {}) {
    const next = view === 'source' ? 'source' : 'rendered';
    if (root.dataset.view === next) return;
    const scroller = root.parentElement;
    if (root.dataset.view === 'source' && scroller) sourcePlace = [scroller.scrollTop, scroller.scrollLeft];
    root.dataset.view = next;
    for (const btn of buttons) btn.setAttribute('aria-pressed', String(btn.dataset.view === next));
    if (next === 'rendered') {
      if (!frame) root.append(frame = renderedPage(preview, noteText.id));
    } else if (!source) {
      root.append(source = numberedText(preview));
    } else if (sourcePlace && scroller) {
      [scroller.scrollTop, scroller.scrollLeft] = sourcePlace;
    }
    if (user) preview.onViewChange?.(next);
  }

  let labelled = '';
  function label() {
    labelled = getLocale();
    group.setAttribute('aria-label', t('taskChat.viewer.html.views'));
    for (const btn of buttons) btn.lastChild.textContent = t('taskChat.viewer.html.' + btn.dataset.view);
    noteText.textContent = t('taskChat.viewer.html.sandboxed');
    note.title = noteText.textContent;
  }
  // A language switch relabels an open preview (Settings dispatches tiptask:reload after
  // setLocale()) until its tab closes or another preview replaces it.
  const onReload = () => {
    if (!root.isConnected || preview.signal?.aborted) document.removeEventListener('tiptask:reload', onReload);
    else if (getLocale() !== labelled) label();
  };
  label();
  document.addEventListener('tiptask:reload', onReload);
  preview.signal?.addEventListener('abort', () => document.removeEventListener('tiptask:reload', onReload), { once: true });

  show(preview.line ? 'source' : 'rendered');
  htmlViews.set(root, show);
  return root;
}

registerPreviewRenderer('text', preview => (isHtmlPreview(preview) ? htmlPreview(preview) : numberedText(preview)));
// A file is a document: line breaks inside a paragraph join, as a repository page shows it. A
// chat reply keeps them (renderMarkdown()'s default).
registerPreviewRenderer('markdown', preview => {
  if (preview.line) return numberedText(preview);
  const article = document.createElement('article');
  article.className = 'task-chat-md';
  article.innerHTML = renderMarkdown(preview.content, { cache: false, breaks: false });
  return article;
});

function mediaPreview(preview, pdf) {
  const el = document.createElement(pdf ? 'iframe' : 'img');
  el.className = pdf ? 'file-preview-pdf' : 'file-preview-image';
  if (pdf) el.title = preview.path;
  else el.alt = preview.path;
  const mime = pdf ? 'application/pdf' : preview.mime;
  if (!pdf && !/^image\/[\w.+-]+$/i.test(mime)) return message('unsupported');
  if (!pdf && !preview.blob) {
    el.src = 'data:' + mime + ';base64,' + preview.content;
    return el;
  }
  let blob = preview.blob;
  if (blob) blob = blob.slice(0, blob.size, mime);
  else {
    const binary = atob(preview.content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
    blob = new Blob([bytes], { type: mime });
  }
  const url = URL.createObjectURL(blob);
  const release = () => URL.revokeObjectURL(url);
  if (preview.signal) preview.signal.addEventListener('abort', release, { once: true });
  else el.addEventListener('load', release, { once: true });
  el.src = url;
  return el;
}

registerPreviewRenderer('image', preview => mediaPreview(preview, false));
registerPreviewRenderer('pdf', preview => mediaPreview(preview, true));

const FOLDER_ICON = SVG_OPEN + '<path d="M1.5 4a1 1 0 0 1 1-1h4l1.7 2h5.3a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1Z"/></svg>';
const FILE_ICON = SVG_OPEN + '<path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-8Z M9 1.5v4h4"/></svg>';

registerPreviewRenderer('directory', ({ entries, onOpenEntry }) => {
  if (!Array.isArray(entries)) return message('unsupported');
  if (!entries.length) return message('directory.empty');
  const list = document.createElement('ul');
  list.className = 'file-preview-directory';
  const names = new Intl.Collator(getLocale(), { numeric: true });
  const sorted = [...entries].sort((a, b) =>
    Number(b.kind === 'directory') - Number(a.kind === 'directory') || names.compare(a.name, b.name));
  for (const { name, kind } of sorted) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const folder = kind === 'directory';
    button.dataset.kind = kind;
    button.innerHTML = folder ? FOLDER_ICON : FILE_ICON;
    const label = document.createElement('bdi');
    label.textContent = name;
    const type = document.createElement('span');
    type.className = 'visually-hidden';
    type.dataset.viewerMessage = folder ? 'taskChat.viewer.directory.folder' : 'taskChat.viewer.directory.file';
    type.textContent = t(type.dataset.viewerMessage);
    button.append(label, type);
    button.addEventListener('click', () => onOpenEntry(name));
    row.append(button);
    list.append(row);
  }
  return list;
});

export function renderPreview(preview) {
  if (preview.message) return message(preview.message);
  const renderer = renderers.get(preview.kind);
  if (!renderer) return message('unsupported');
  const body = renderer(preview);
  // An HTML preview says it itself, under its switch.
  if (!preview.truncated || body.classList?.contains('file-preview-html')) return body;
  const wrapper = document.createElement('div');
  wrapper.append(message(preview.kind === 'directory' ? 'directory.truncated' : 'truncated'), body);
  return wrapper;
}
