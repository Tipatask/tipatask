// Opening a transcript file in the drawer owned by that chat. Each panel owns its pending
// request, requested source line and rendered media until its tab closes.
import { dispositionFilename } from './file-attach.js';
import { fileRefFromHref } from './attachment-markup.js';
import { projectHeader } from './utils.js';
import { renderPreview } from './preview-renderers.js';
import { t } from './i18n.js';

const fileTabs = new WeakMap(); // panel → request and pending source line

export function openChatFileLink(event, link, viewer) {
  if (!link) return false;
  const ref = fileRefFromHref(link.getAttribute('href'));
  if (!ref) return false;
  event.preventDefault();
  event.stopPropagation(); // the document-level attachment handler would also download the file
  openFileViewer(viewer, { ...ref, title: ref.path || link.title || link.textContent.trim() || ref.href });
  return true;
}

async function loadFilePreview(ref, signal) {
  const url = ref.href || '/api/project/file-preview?path=' + encodeURIComponent(ref.path);
  const response = await fetch(url, { headers: projectHeader(), signal });
  if (!response.ok) {
    const messages = { 400: 'unsupported', 403: 'forbidden', 404: 'notFound', 413: 'tooLarge' };
    return { message: messages[response.status] || 'failed' };
  }
  if (!ref.href) return response.json();
  const mime = (response.headers.get('X-Tipatask-Preview-Type') || response.headers.get('Content-Type') || '')
    .split(';')[0].trim().toLowerCase();
  // The stored name picks the Markdown view and the source grammar (preview-renderers.js).
  const name = dispositionFilename(response.headers.get('Content-Disposition')) || ref.title;
  if (mime === 'application/pdf' || mime.startsWith('image/')) {
    return { kind: mime === 'application/pdf' ? 'pdf' : 'image', mime, name, blob: await response.blob() };
  }
  if (mime.startsWith('text/') || /^(application\/(json|xml|yaml|rtf)|application\/[\w.+-]+\+(json|xml))$/.test(mime)) {
    const markdown = mime === 'text/markdown' || mime === 'text/x-markdown'
      || (mime === 'text/plain' && /\.m(?:arkdown|d)$/i.test(name));
    return { kind: markdown ? 'markdown' : 'text', mime, name, content: await response.text() };
  }
  return { kind: mime, mime, name, blob: await response.blob() };
}

export function scrollToFileLine(panel) {
  const tab = fileTabs.get(panel);
  if (!tab?.line || panel.hidden) return;
  const source = panel.querySelector('.file-preview-source');
  if (!source) return;
  const top = source.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
  panel.scrollTop = top + (tab.line - 1) * parseFloat(getComputedStyle(source).lineHeight);
  tab.line = null;
}

export async function openFileViewer(viewer, ref) {
  const id = ref.href || ref.path;
  const { panel, signal } = viewer.open({ id, title: ref.title });
  let tab = fileTabs.get(panel);
  if (!tab || tab.preview?.message) {
    tab = { line: ref.line, source: false };
    fileTabs.set(panel, tab);
    panel.replaceChildren(renderPreview({ message: 'loading' }));
    try { tab.preview = await loadFilePreview(ref, signal); }
    catch { tab.preview = { message: 'failed' }; }
    if (signal.aborted) return;
  } else {
    tab.line = ref.line;
    if (!tab.preview) return; // the first request will use the most recently requested line
    if (tab.preview.kind !== 'markdown' || Boolean(ref.line) === tab.source) {
      scrollToFileLine(panel);
      return;
    }
  }
  // (TPT9607) The first file opened grows the chat to the board area: it is drawn once that move
  // has settled, so a large file (parsed, highlighted, laid out at once) never stalls the move.
  await viewer.settled?.();
  if (signal.aborted) return;
  tab.source = Boolean(tab.line);
  panel.replaceChildren(renderPreview({ ...tab.preview, path: ref.title, line: tab.line, signal }));
  scrollToFileLine(panel);
}

// An uploaded image in the transcript, a reply's or a user turn's, opens in the file viewer
// (openChatFileLink()): it becomes a link to itself, unless the text already links it.
export function linkTranscriptImages(el) {
  for (const image of el.querySelectorAll('img[src^="/api/images/"]')) {
    if (image.closest('a')) continue;
    const link = image.ownerDocument.createElement('a');
    link.className = 'md-image-link';
    link.href = image.getAttribute('src');
    link.title = image.alt || t('taskChat.embed.image');
    image.replaceWith(link);
    link.appendChild(image);
  }
}
