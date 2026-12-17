// Opening a transcript file in the drawer owned by that chat. Each panel owns its pending
// request, requested source line, marked lines and rendered media until its tab closes.
import { dispositionFilename } from './file-attach.js';
import { fileRefFromHref } from './attachment-markup.js';
import { projectHeader } from './utils.js';
import { previewTopCover, renderPreview, showPreviewView } from './preview-renderers.js';
import { t } from './i18n.js';

const fileTabs = new WeakMap(); // panel → request, pending source line and the lines it marks

// (TPT9670) Lines of the file kept in view above the marked lines a link scrolls to.
export const MARK_CONTEXT_LINES = 3;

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

// (TPT9670) Marks the source lines a link cites, `line` through `endLine`: one band behind the
// code and the gutter of the panel's numbered source (.file-preview-line-mark, styles.css), in
// place of the panel's earlier mark. No `line`, or no numbered source (an image, a PDF, Markdown
// shown as a document), only clears it. A range running past the last line stops there; one
// starting after it marks nothing. The band is a child of the source: it scrolls with its lines
// and stays through the late colouring of a large file. Returns the mark, or null.
export function highlightFileLines(panel, line, endLine = line) {
  for (const old of panel?.querySelectorAll?.('.file-preview-line-mark') || []) old.remove();
  const source = panel?.querySelector?.('.file-preview-source');
  const count = Number(source?.dataset.lines);
  if (!source || !Number.isSafeInteger(line) || line < 1 || !(line <= count)) return null;
  const last = Math.min(Number.isSafeInteger(endLine) && endLine > line ? endLine : line, count);
  const mark = source.ownerDocument.createElement('span');
  mark.className = 'file-preview-line-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.dataset.start = String(line);
  mark.dataset.end = String(last);
  mark.style.setProperty('--file-preview-mark-start', String(line));
  mark.style.setProperty('--file-preview-mark-lines', String(last - line + 1));
  source.prepend(mark);
  return mark;
}

// Scrolls a shown panel to the line its latest link asked for, once. The marked lines go
// MARK_CONTEXT_LINES below the top, measured from the band itself: the browser's own line boxes,
// which a line count times the computed line height misses by a line or more deep in a long
// file. (TPT9671) The top counts from under whatever the preview keeps there: an HTML preview's
// switch bar. A line past the end of the file has no band and scrolls as far as the file goes.
// The band stays after the scroll.
export function scrollToFileLine(panel) {
  const tab = fileTabs.get(panel);
  if (!tab?.line || panel.hidden) return;
  const source = panel.querySelector('.file-preview-source');
  if (!source) return;
  const lineHeight = parseFloat(getComputedStyle(source).lineHeight) || 0;
  const offset = el => el.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
  const top = previewTopCover(panel);
  const mark = source.querySelector('.file-preview-line-mark');
  panel.scrollTop = mark
    ? Math.max(0, offset(mark) - top - MARK_CONTEXT_LINES * lineHeight)
    : Math.max(0, offset(source) - top + (tab.line - 1) * lineHeight);
  tab.line = null;
}

export async function openFileViewer(viewer, ref) {
  const id = ref.href || ref.path;
  const { panel, signal } = viewer.open({ id, title: ref.title });
  // The lines this link cites (fileRefFromHref(): `#L12`, `#L12-L20`) stay marked until the
  // next link to this tab, which marks its own lines or, with none, clears the mark.
  const cited = { line: ref.line || null, endLine: ref.endLine || ref.line || null };
  let tab = fileTabs.get(panel);
  if (!tab || tab.preview?.message) {
    tab = { line: ref.line, cited, source: false };
    fileTabs.set(panel, tab);
    panel.replaceChildren(renderPreview({ message: 'loading' }));
    try { tab.preview = await loadFilePreview(ref, signal); }
    catch { tab.preview = { message: 'failed' }; }
    if (signal.aborted) return;
  } else {
    tab.line = ref.line;
    tab.cited = cited;
    if (!tab.preview) return; // the first request will use the most recently requested lines
    // (TPT9671) An open HTML tab switches in place: to its source for a link with lines, to the
    // page for one without (which leaves no mark). Markdown is drawn again for a change of view.
    if (showPreviewView(panel, ref.line ? 'source' : 'rendered')
      || tab.preview.kind !== 'markdown' || Boolean(ref.line) === tab.source) {
      tab.source = Boolean(ref.line);
      highlightFileLines(panel, cited.line, cited.endLine);
      scrollToFileLine(panel);
      return;
    }
  }
  // (TPT9607) The first file opened grows the chat to the board area: it is drawn once that move
  // has settled, so a large file (parsed, highlighted, laid out at once) never stalls the move.
  await viewer.settled?.();
  if (signal.aborted) return;
  tab.source = Boolean(tab.line);
  panel.replaceChildren(renderPreview({
    ...tab.preview, path: ref.title, line: tab.line, signal, onViewChange: view => showCitedLines(panel, view),
    onOpenEntry(name) {
      // A name from the checkout is literal, even when it contains #, % or ?.
      const path = ref.path + '/' + name;
      openFileViewer(viewer, { path, title: path });
    },
  }));
  highlightFileLines(panel, tab.cited.line, tab.cited.endLine);
  scrollToFileLine(panel);
}

// (TPT9671) The user switched an HTML tab's view. Its source comes back with the lines the last
// link cited marked, where the user left it: no scroll, which only a link makes.
function showCitedLines(panel, view) {
  const tab = fileTabs.get(panel);
  if (!tab) return;
  tab.source = view === 'source';
  if (tab.source) highlightFileLines(panel, tab.cited.line, tab.cited.endLine);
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
