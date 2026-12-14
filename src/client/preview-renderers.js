// A renderer receives the preview and returns a DOM node. The tab's signal owns any media URLs.
import { t } from './i18n.js';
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
// name a download gave, before the shown `path`); plain text for any other file.
function numberedText({ content, path, name, signal }) {
  // Two text nodes keep even a newline-heavy 1 MiB file from creating a DOM row per line.
  const pre = document.createElement('pre');
  pre.className = 'file-preview-source';
  const text = String(content).replace(/\r\n?/g, '\n');
  const count = 1 + (text.match(/\n/g)?.length || 0);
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

registerPreviewRenderer('text', numberedText);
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

export function renderPreview(preview) {
  if (preview.message) return message(preview.message);
  const renderer = renderers.get(preview.kind);
  if (!renderer) return message('unsupported');
  const body = renderer(preview);
  if (!preview.truncated) return body;
  const wrapper = document.createElement('div');
  wrapper.append(message('truncated'), body);
  return wrapper;
}
