'use strict';

// Original-objective spec comments define whether the objective is reference
// for sibling tasks or the binding full spec for a sole task. Executors read
// spec comments first (formatTaskCommentsBlock in base-agent.js).
//
// Dependency-free — no require of project-config/config here. Caller resolves
// project language and passes it in.

const SPEC_COMMENT_HEADERS = {
  en: '## Original Objective (reference only)\n\n'
    + 'This is the full objective this task was split from. Implement ONLY the scope in '
    + 'this task\'s own description — do NOT implement other parts of this objective; '
    + 'those are separate tasks.\n\n---\n\n',
  uk: '## Початкова ціль (лише для довідки)\n\n'
    + 'Це повна ціль, з якої було розбито це завдання. Реалізуй ЛИШЕ обсяг роботи, '
    + 'вказаний в описі цього завдання — НЕ реалізовуй інші частини цієї цілі; '
    + 'вони є окремими завданнями.\n\n---\n\n',
};

const SOLE_TASK_SPEC_COMMENT_HEADERS = {
  en: '## Original Objective (full specification)\n\n'
    + 'This task covers the whole objective below. Treat every link, image, copy line '
    + 'and data hint in it as binding requirements, including details omitted from '
    + 'this task\'s description.\n\n---\n\n',
  uk: '## Початкова ціль (повна специфікація)\n\n'
    + 'Це завдання охоплює всю ціль нижче. Вважай кожне посилання, зображення, рядок тексту '
    + 'та підказку щодо даних у ній обов\'язковими вимогами, включно з деталями, '
    + 'пропущеними в описі цього завдання.\n\n---\n\n',
};

const ALL_SPEC_COMMENT_HEADERS = [
  ...Object.values(SPEC_COMMENT_HEADERS),
  ...Object.values(SOLE_TASK_SPEC_COMMENT_HEADERS),
];

function specCommentHeader(lang, opts) {
  const headers = opts && opts.soleTask ? SOLE_TASK_SPEC_COMMENT_HEADERS : SPEC_COMMENT_HEADERS;
  return headers[lang] || headers.en;
}

// header + trimmed spec. Idempotent — a spec already starting with a known
// header is returned unchanged (dedup + revision turns can call this more
// than once on the same source text).
function buildSpecCommentBody(spec, lang, opts) {
  const trimmed = String(spec || '').trim();
  if (!trimmed) return '';
  const header = specCommentHeader(lang, opts);
  for (const h of ALL_SPEC_COMMENT_HEADERS) {
    if (trimmed.startsWith(h)) return trimmed;
  }
  return header + trimmed;
}

// Strips any known header, any language — used so the dedup check in
// overwriteRaw() still matches a pre-C1159 raw comment (no header at all)
// and a comment posted under a different project language than the current
// save.
function stripSpecCommentHeader(content) {
  const trimmed = String(content || '').trim();
  for (const h of ALL_SPEC_COMMENT_HEADERS) {
    if (trimmed.startsWith(h)) return trimmed.slice(h.length).trim();
  }
  return trimmed;
}

// TPT29: attachment manifest appended to a captured origin spec comment
// (origin-spec-capture.js). H3, so it nests under buildSpecCommentBody()'s own
// H2 header rather than competing with it.
const ATTACHMENT_BLOCK_HEADERS = { en: '### Attachments', uk: '### Вкладення' };

function attachmentBlockHeader(lang) {
  return ATTACHMENT_BLOCK_HEADERS[lang] || ATTACHMENT_BLOCK_HEADERS.en;
}

const MAX_REFS_PER_KIND = 20;

// The readers below take time linear in the text. The text is an objective (which may be an
// imported e-mail or issue), the descriptions proposed from it, or a teammate's task description,
// and the patterns they replace read the rest of a line or of the text again from every "](",
// "![" or run character: seconds to minutes for text built from one repeated unit.
const SPACE = /\s/;
const SPACE_RUN = /\s*/y;
const SOLID_RUN = /\S*/y;
const URL_RUN = /[^\s<>"'`]*/y;
const URL_START = /https?:\/\//gi;
const TRAILING_PUNCTUATION = '.,;:!?';
const BRACKET_PAIRS = [['(', ')'], ['[', ']'], ['{', '}']];

function runEnd(pattern, text, from) {
  pattern.lastIndex = from;
  pattern.test(text);
  return pattern.lastIndex;
}

// Every `](target)` markdown link/image destination in text, exact string match —
// deliberately not a substring test, so a ref to /images/12 can't wrongly suppress
// a distinct /images/1 attachment. The targets /\]\(([^)]+)\)/g finds: a target ends at the
// first ")" after its "](".
function extractRefTargets(text) {
  const targets = new Set();
  const str = String(text || '');
  let from = 0;
  for (;;) {
    const at = str.indexOf('](', from);
    if (at === -1) break;
    const end = str.indexOf(')', at + 2);
    if (end === -1) break;
    if (end === at + 2) { from = at + 1; continue; }
    targets.add(str.slice(at + 2, end));
    from = end + 1;
  }
  return targets;
}

// Keep images whole (including relative attachment URLs), without emitting their
// embedded HTTP URL a second time. Bare URLs may end in prose/Markdown punctuation.
// The matches of /!\[[^\]\r\n]*\]\((?:[^()\r\n]|\([^()\r\n]*\))+\)|https?:\/\/[^\s<>"'`]+/gi:
// an image is `![alt](target)` on one line, the alt without "]", the target non-empty, without
// line breaks, its parentheses in pairs that do not nest; a URL is http:// or https:// (any letter
// case) and what follows up to a blank, `<`, `>` or a quote.
function extractSourceRefs(text) {
  const str = String(text || '');
  const refs = [];
  const image = imageRefReader(str);
  let nextImage = -2;
  let nextUrl = -2;
  let urlPrefix = 0;
  let from = 0;
  for (;;) {
    if (nextImage !== -1 && nextImage < from) nextImage = str.indexOf('![', from);
    if (nextUrl !== -1 && nextUrl < from) {
      URL_START.lastIndex = from;
      const m = URL_START.exec(str);
      nextUrl = m ? m.index : -1;
      urlPrefix = m ? m[0].length : 0;
    }
    if (nextImage === -1 && nextUrl === -1) break;
    if (nextImage !== -1 && (nextUrl === -1 || nextImage < nextUrl)) {
      const end = image(nextImage);
      if (end === -1) { from = nextImage + 1; continue; }
      refs.push(str.slice(nextImage, end));
      from = end;
      continue;
    }
    const end = runEnd(URL_RUN, str, nextUrl + urlPrefix);
    if (end === nextUrl + urlPrefix) { from = nextUrl + 1; continue; }
    refs.push(trimUrlRef(str.slice(nextUrl, end)));
    from = end;
  }
  return refs;
}

// Reads `![alt](target)` from a given "![": its end, or -1. Every "![" before the alt's first
// "]" or line break ends its alt there, so the alt end and the target read after it serve them
// all; the scans of later references start further on.
function imageRefReader(str) {
  let altFrom = Infinity;
  let altEnd = -1;
  let targetAfter = -1;
  let targetEnd = -1;
  return function imageRefEnd(at) {
    if (!(at + 2 >= altFrom && at + 2 <= altEnd)) {
      altFrom = at + 2;
      altEnd = altFrom;
      while (altEnd < str.length && !']\r\n'.includes(str[altEnd])) altEnd += 1;
    }
    if (str[altEnd] !== ']' || str[altEnd + 1] !== '(') return -1;
    if (targetAfter !== altEnd) {
      targetAfter = altEnd;
      const start = altEnd + 2;
      let k = start;
      while (k < str.length && !')\r\n'.includes(str[k])) {
        if (str[k] !== '(') { k += 1; continue; }
        let g = k + 1;
        while (g < str.length && !'()\r\n'.includes(str[g])) g += 1;
        if (str[g] !== ')') break;
        k = g + 1;
      }
      targetEnd = k > start && str[k] === ')' ? k + 1 : -1;
    }
    return targetEnd;
  };
}

// A bare URL without the prose or Markdown punctuation after it: trailing `.,;:!?`, then each
// closing bracket at the end that has no opening one in the URL, then the punctuation again.
function trimUrlRef(url) {
  let ref = trimTrailing(url, TRAILING_PUNCTUATION);
  for (const [open, close] of BRACKET_PAIRS) {
    const opens = ref.split(open).length - 1;
    let closes = ref.split(close).length - 1;
    let end = ref.length;
    while (end > 0 && ref[end - 1] === close && closes > opens) {
      end -= 1;
      closes -= 1;
    }
    ref = ref.slice(0, end);
  }
  return trimTrailing(ref, TRAILING_PUNCTUATION);
}

function trimTrailing(text, chars) {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

// The target of an image reference, the reference itself for anything else: the result of
// /^!\[[\s\S]*?\]\(\s*(?:<([^>]+)>|(\S+?))(?:\s+["'][\s\S]*["'])?\s*\)$/ — group 1 or group 2 —
// read in time linear in the reference. The first "](" after which the rest reads as a target
// wins: blanks, then `<target>` or a run of non-blank characters, then optionally blanks and a
// quoted title, then blanks and the final ")". A run that reaches the final ")" stops before it.
function sourceRefTarget(ref) {
  if (!ref.startsWith('![') || !ref.endsWith(')')) return ref;
  const last = ref.length - 1;
  let lastSolid = last - 1;
  while (lastSolid >= 0 && SPACE.test(ref[lastSolid])) lastSolid -= 1;
  const isQuote = k => ref[k] === '"' || ref[k] === "'";
  // Whether what starts at `x` closes the reference: blanks up to the final ")", or blanks, a
  // quote, anything, a quote, blanks and the final ")".
  const closesAt = new Map();
  const closes = (x) => {
    if (!closesAt.has(x)) {
      const w = runEnd(SPACE_RUN, ref, x);
      closesAt.set(x, (w > x && isQuote(w) && lastSolid > w && isQuote(lastSolid)) || lastSolid < x);
    }
    return closesAt.get(x);
  };
  let gtFrom = Infinity;
  let gtAt = -1;
  let solidFrom = Infinity;
  let solidEnd = -1;
  for (let p = ref.indexOf('](', 2); p !== -1; p = ref.indexOf('](', p + 1)) {
    const q = runEnd(SPACE_RUN, ref, p + 2);
    if (ref[q] === '<') {
      if (!(q + 1 >= gtFrom && (gtAt === -1 || q + 1 <= gtAt))) {
        gtFrom = q + 1;
        gtAt = ref.indexOf('>', q + 1);
      }
      if (gtAt >= q + 2 && closes(gtAt + 1)) return ref.slice(q + 1, gtAt);
    }
    if (!(q >= solidFrom && q < solidEnd)) {
      solidFrom = q;
      solidEnd = runEnd(SOLID_RUN, ref, q);
    }
    if (solidEnd === ref.length) {
      if (last > q) return ref.slice(q, last);
    } else if (closes(solidEnd)) {
      return ref.slice(q, solidEnd);
    }
  }
  return ref;
}

// Only restore sources absent from every proposed description. Compare whole
// destinations, so /images/12 or a different Figma node cannot hide /images/1.
function missingSourceRefsBlock(objectiveText, descriptions, lang) {
  const texts = (Array.isArray(descriptions) ? descriptions : [descriptions]).map(text => String(text || ''));
  const present = new Set(texts.flatMap(text => [
    ...extractRefTargets(text),
    ...extractSourceRefs(text).map(sourceRefTarget),
  ]));
  const missing = [...new Set(extractSourceRefs(objectiveText))]
    .filter(ref => !present.has(sourceRefTarget(ref)));
  if (!missing.length) return '';
  const heading = lang === 'uk' ? '### Джерельні матеріали' : '### Source material';
  return '\n\n' + heading + '\n\n' + missing.map(ref => `- ${ref}`).join('\n');
}

function _refLabel(row, kind, index) {
  const raw = String((row && row.filename) || '').replace(/[[\]]/g, '').trim();
  return raw || `${kind}-${(row && row.id) || index + 1}`;
}

function _renderRefs(rows, kind, excludeTargets) {
  const lines = [];
  let shown = 0;
  let skippedByCap = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const url = row && row.url;
    if (!url || excludeTargets.has(url)) continue;
    if (shown >= MAX_REFS_PER_KIND) { skippedByCap++; continue; }
    const label = _refLabel(row, kind, i);
    lines.push(kind === 'image' ? `![${label}](${url})` : `- [${label}](${url})`);
    shown++;
  }
  return { lines, skippedByCap };
}

// Builds a markdown block listing task_images/task_files rows not already referenced
// in `excludeRefsIn` (the preserved title+description text) — the common case, since
// the web composer inlines pasted attachments directly, is that every row is already
// referenced and this returns ''. Never emits a bare heading. Never throws — bad
// input (non-array, null) degrades to '' rather than erroring.
function buildAttachmentRefsBlock(images, files, lang, opts) {
  const excludeTargets = extractRefTargets((opts && opts.excludeRefsIn) || '');
  const imgRows = Array.isArray(images) ? images : [];
  const fileRows = Array.isArray(files) ? files : [];
  const { lines: imgLines, skippedByCap: imgSkipped } = _renderRefs(imgRows, 'image', excludeTargets);
  const { lines: fileLines, skippedByCap: fileSkipped } = _renderRefs(fileRows, 'file', excludeTargets);
  if (imgLines.length === 0 && fileLines.length === 0) return '';
  const parts = [attachmentBlockHeader(lang)];
  if (imgLines.length > 0) {
    parts.push(imgLines.join('\n\n'));
    if (imgSkipped > 0) parts.push(`… and ${imgSkipped} more`);
  }
  if (fileLines.length > 0) {
    parts.push(fileLines.join('\n'));
    if (fileSkipped > 0) parts.push(`… and ${fileSkipped} more`);
  }
  return '\n\n' + parts.join('\n\n');
}

module.exports = {
  specCommentHeader,
  buildSpecCommentBody,
  stripSpecCommentHeader,
  attachmentBlockHeader,
  buildAttachmentRefsBlock,
  extractSourceRefs,
  missingSourceRefsBlock,
  SPEC_COMMENT_HEADERS,
  ATTACHMENT_BLOCK_HEADERS,
};
