// Attachments in read-only text (TPT9411). Text the Task App shows without editing it — task
// descriptions, comments and chat replies (renderMarkdown(), utils.js), and the user turns of the
// task, project and objective chats (userMessageHtml(), task-chat-model.js) — draws every image
// and file it references with the markup built here, so one reference looks the same everywhere:
// - an image is `span.md-image`, a block: it always starts on a new line, and the text after it
//   goes on the line below (styles.css § Read-only attachments);
// - a file is `a.file-attachment-link`, a chip in the line of text: a file icon and its name.
// The URL decides what a reference is (attachmentFromUrl()): an uploaded image shows as an image,
// an uploaded file or a project artifact revision as a chip, whether it was written as a link or
// as an image. Pure and import-free: utils.js, task-chat-model.js and embed-menu.js import it, and
// so do the tests, under plain node.

// Read the authored href, before the browser resolves it against the Task App's URL. An uploaded
// image or file (absolute API URL, the API's relative path, or the Task App's own proxy path) and
// a pinned artifact revision give `{ href, line, endLine }` with `href` the same-origin address; a
// project-relative path gives `{ path, line, endLine }` (the chat file viewer opens either);
// anything else gives null. (TPT9670) A trailing anchor names the source lines the link cites:
// `#L12` one line, `#L12-L20` or `#L12-20` a range, given either way round. `line` is its first
// line and `endLine` its last (equal for one line); both are null with no anchor. A malformed
// anchor (`#L0`, `#L12-`) leaves the link an ordinary one.
export function fileRefFromHref(href) {
  if (typeof href !== 'string' || !href || /[\x00-\x1f\x7f\\]/.test(href)) return null;
  const lineMatch = /#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(href);
  let line = null;
  let endLine = null;
  if (lineMatch) {
    const first = Number(lineMatch[1]);
    const last = lineMatch[2] === undefined ? first : Number(lineMatch[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
    line = Math.min(first, last);
    endLine = Math.max(first, last);
  }
  const raw = lineMatch ? href.slice(0, lineMatch.index) : href;
  const attachment = /^(?:https?:\/\/[^/?#\s]+)?\/api\/projects\/(\d+)\/(files|images)\/(\d+)(?:\?[^#]*)?$/i.exec(raw);
  if (attachment) return { href: '/api/' + attachment[2] + '/' + attachment[1] + '/' + attachment[3], line, endLine };
  if (/^\/api\/(?:files|images)\/\d+\/\d+$/.test(raw)) return { href: raw, line, endLine };
  const artifact = /^(?:https?:\/\/[^/?#\s]+)?(\/api\/projects\/\d+\/files\/artifacts\/\d+\/revisions\/\d+\/content)$/i.exec(raw);
  if (artifact) return { href: artifact[1], line, endLine };
  if (/[?#]/.test(raw)) return null;
  let path;
  try { path = decodeURIComponent(raw); } catch { return null; }
  if (!path.trim() || /^(?:\/|[a-z][a-z0-9+.-]*:)|[\x00-\x1f\x7f\\]/i.test(path) || path.endsWith('/')) return null;
  const parts = path.split('/');
  if (parts.includes('..')) return null;
  path = parts.filter(part => part && part !== '.').join('/');
  return path ? { path, line, endLine } : null;
}

// The line anchor of a reference read by fileRefFromHref(): `#L12`, `#L12-L20` for a range, or
// nothing.
export function lineAnchor({ line, endLine } = {}) {
  if (!line) return '';
  return endLine > line ? `#L${line}-L${endLine}` : `#L${line}`;
}

// The attachment a link or image URL names, at its same-origin address, or null for any other
// URL: `{ kind: 'image', src, href }` for an uploaded image; `{ kind: 'file', href, artifact }` for
// an uploaded file (its line anchor, one line or a range, kept on `href`) or a project artifact
// revision (`artifact`).
export function attachmentFromUrl(url) {
  const ref = fileRefFromHref(url);
  if (!ref || !ref.href) return null;
  const href = ref.href + lineAnchor(ref);
  if (ref.href.startsWith('/api/images/')) return { kind: 'image', src: ref.href, href };
  return { kind: 'file', href, artifact: ref.href.includes('/files/artifacts/') };
}

// Text and attribute escaping. An entity reference already in the text stays, the way Markdown
// reads one (`&amp;` is one ampersand); every other `&`, and `<`, `>`, `"` and `'`, are escaped.
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(value) {
  return String(value ?? '').replace(/[<>"']|&(?!#\d{1,7};|#[xX][\da-fA-F]{1,6};|\w+;)/g, ch => ESCAPES[ch]);
}

// An image: a block of its own (`.md-image`), so it starts on a new line wherever its reference
// stood, mid-sentence included. Lazy: a long description or transcript loads what is in view.
export function imageBlockHtml({ src, alt = '', title = '' } = {}) {
  return `<span class="md-image"><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"`
    + (title ? ` title="${escapeHtml(title)}"` : '')
    + ' loading="lazy"></span>';
}

// A file: a chip in the line of text, its icon (a package for a project artifact) then its name —
// `nameHtml` when the caller rendered it already (Markdown link text), else the escaped `name`.
// A project artifact downloads in the window that shows it (`download`): its address needs that
// window's project session, which the system browser does not have (file-attach.js).
export function fileChipHtml({ href, name = '', nameHtml, title, artifact = false } = {}) {
  const tip = title === undefined ? name : title;
  return `<a class="file-attachment-link" href="${escapeHtml(href)}"`
    + (tip ? ` title="${escapeHtml(tip)}"` : '')
    + (artifact ? ' download' : '')
    + '><span class="file-attachment-icon"></span>'
    + `<span class="file-attachment-name">${nameHtml === undefined ? escapeHtml(name) : nameHtml}</span></a>`;
}

// An image block is lines of its own: a line break or blanks next to it would only add an empty
// line or an indent (comments and chat turns keep whitespace). Takes the rendered HTML and finds
// the exact markup imageBlockHtml() writes, attribute values escaped: `<span class="md-image">`,
// one `<img …>`, `</span>`. Before the block go the spaces and tabs, or a `<br>` with the spaces
// and tabs before it and any spaces, tabs and line breaks after it; after the block go the
// spaces, tabs and line breaks up to a `<br>` and that `<br>`, then spaces and tabs. Same result as
// html.replace(/[ \t]*(?:<br>[ \t\n]*)?(<span class="md-image"><img [^>]*><\/span>)(?:[ \t\n]*<br>)?[ \t]*/g, '$1'),
// in time linear in the HTML: that pattern scanned a run of blanks again from each of its
// characters, and a description keeps the blanks it was written with (seconds for a long run).
const IMAGE_BLOCK_OPEN = '<span class="md-image"><img ';
const IMAGE_BLOCK_CLOSE = '</span>';
const isBlank = code => code === 32 || code === 9;
const isGap = code => code === 32 || code === 9 || code === 10;
export function tidyImageBlocks(html) {
  const source = String(html ?? '');
  let out = '';
  let kept = 0;
  for (let at = source.indexOf(IMAGE_BLOCK_OPEN); at !== -1; at = source.indexOf(IMAGE_BLOCK_OPEN, Math.max(at + 1, kept))) {
    const imgEnd = source.indexOf('>', at + IMAGE_BLOCK_OPEN.length);
    if (imgEnd === -1) break;
    if (!source.startsWith(IMAGE_BLOCK_CLOSE, imgEnd + 1)) continue;
    const blockEnd = imgEnd + 1 + IMAGE_BLOCK_CLOSE.length;
    let gapStart = at;
    while (gapStart > kept && isGap(source.charCodeAt(gapStart - 1))) gapStart -= 1;
    let start = gapStart - 4 >= kept && source.startsWith('<br>', gapStart - 4) ? gapStart - 4 : at;
    while (start > kept && isBlank(source.charCodeAt(start - 1))) start -= 1;
    let gapEnd = blockEnd;
    while (gapEnd < source.length && isGap(source.charCodeAt(gapEnd))) gapEnd += 1;
    let end = source.startsWith('<br>', gapEnd) ? gapEnd + 4 : blockEnd;
    while (end < source.length && isBlank(source.charCodeAt(end))) end += 1;
    out += source.slice(kept, start) + source.slice(at, blockEnd);
    kept = end;
  }
  return out + source.slice(kept);
}

// Markdown links and images the way the composers, their attachment strips and the chats' user
// turns read them (embed-menu.js, task-chat-model.js): `[label](url)` or `![label](url)`, the URL
// optionally in `<>`, an optional "title", blanks allowed inside the parentheses; the label stays
// on one line and may carry `\` escapes (`\]`). Gives `[{ index, end, image, label, url }]` in text
// order, `label` as written. Same matches as
// /(!?)\[((?:\\.|[^\]\\\n])*)\]\(\s*<?([^()\s<>]+)>?(?:\s+"[^"\n]*")?\s*\)/g, found in time linear
// in the text: that pattern read the rest of the line again from every "[" (and every opened
// title again from every reference before it), seconds for a description or an imported e-mail
// full of brackets. A label ends at its first "]" that is not escaped, so every "[" before that
// "]" fails or matches the same way the first one does, and the scan goes on after it.
const SPACE_RUN = /\s*/y;
const LINK_URL_RUN = /[^()\s<>]*/y;
const BLOB_URL_RUN = /[^)\s]*/y;
function runEnd(pattern, text, from) {
  pattern.lastIndex = from;
  pattern.test(text);
  return pattern.lastIndex;
}
// Where a link label that starts at `from` stops: its closing "]", or the line break, the end of
// the text, or a "\" with nothing it can escape after it.
function linkLabelEnd(text, from) {
  let k = from;
  while (k < text.length) {
    const code = text.charCodeAt(k);
    if (code === 93 || code === 10) break;
    if (code === 92) {
      const next = text.charCodeAt(k + 1);
      if (k + 1 >= text.length || next === 10 || next === 13 || next === 0x2028 || next === 0x2029) break;
      k += 2;
    } else {
      k += 1;
    }
  }
  return k;
}
export function findAttachmentLinks(text) {
  const source = typeof text === 'string' ? text : '';
  const refs = [];
  // The first '"' or line break at or after `quoteFrom` is at `quoteAt` (-1: none). A title
  // opens further on in the text for each reference, so the answer serves the next ones.
  let quoteFrom = Infinity;
  let quoteAt = -1;
  let from = 0;
  for (;;) {
    const open = source.indexOf('[', from);
    if (open === -1) break;
    const index = open > from && source.charCodeAt(open - 1) === 33 ? open - 1 : open;
    const close = linkLabelEnd(source, open + 1);
    if (close >= source.length) break;
    from = close + 1;
    if (source.charCodeAt(close) !== 93 || source.charCodeAt(close + 1) !== 40) continue;
    const urlFrom = runEnd(SPACE_RUN, source, close + 2);
    const urlStart = source.charCodeAt(urlFrom) === 60 ? urlFrom + 1 : urlFrom;
    const urlEnd = runEnd(LINK_URL_RUN, source, urlStart);
    if (urlEnd === urlStart) continue;
    const afterUrl = source.charCodeAt(urlEnd) === 62 ? urlEnd + 1 : urlEnd;
    let tail = runEnd(SPACE_RUN, source, afterUrl);
    if (tail > afterUrl && source.charCodeAt(tail) === 34) {
      if (!(tail + 1 >= quoteFrom && (quoteAt === -1 || tail + 1 <= quoteAt))) {
        quoteFrom = tail + 1;
        quoteAt = -1;
        for (let k = quoteFrom; k < source.length; k += 1) {
          const code = source.charCodeAt(k);
          if (code === 34 || code === 10) { quoteAt = k; break; }
        }
      }
      if (quoteAt === -1 || source.charCodeAt(quoteAt) !== 34) continue;
      tail = runEnd(SPACE_RUN, source, quoteAt + 1);
    }
    if (source.charCodeAt(tail) !== 41) continue;
    const end = tail + 1;
    refs.push({ index, end, image: index !== open, label: source.slice(open + 1, close), url: source.slice(urlStart, urlEnd) });
    from = end;
  }
  return refs;
}

// The placeholder of an image still uploading, `![name](blob:…)`: the label on one line, no "]"
// in it. Gives `[{ index, end, url }]` in text order, `url` the whole `blob:` address; `emptyUrl`
// also takes `![name](blob:)`. Same matches as /!\[[^\]\n]*\]\((blob:[^)\s]+)\)/g (with `emptyUrl`,
// `[^)\s]*`), in time linear in the text: the first "]" decides for every "![" before it, and an
// address that runs on without a ")" is read once for all the placeholders inside it.
export function findPendingImageRefs(text, { emptyUrl = false } = {}) {
  const source = typeof text === 'string' ? text : '';
  const refs = [];
  // The blob address read from `urlFrom` ends at `urlStop`; one starting inside it ends there too.
  let urlFrom = Infinity;
  let urlStop = -1;
  let from = 0;
  for (;;) {
    const open = source.indexOf('![', from);
    if (open === -1) break;
    let close = open + 2;
    while (close < source.length && source.charCodeAt(close) !== 93 && source.charCodeAt(close) !== 10) close += 1;
    if (close >= source.length) break;
    from = close + 1;
    if (source.charCodeAt(close) !== 93 || !source.startsWith('(blob:', close + 1)) continue;
    const urlStart = close + 7;
    if (!(urlStart >= urlFrom && urlStart <= urlStop)) {
      urlFrom = urlStart;
      urlStop = runEnd(BLOB_URL_RUN, source, urlStart);
    }
    if (source.charCodeAt(urlStop) !== 41 || (!emptyUrl && urlStop === urlStart)) continue;
    refs.push({ index: open, end: urlStop + 1, url: source.slice(close + 2, urlStop) });
    from = urlStop + 1;
  }
  return refs;
}
