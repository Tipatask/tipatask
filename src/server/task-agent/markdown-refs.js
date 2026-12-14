'use strict';

// Markdown images and links in task text, found in one pass. image-attach.js reads images,
// file-attach.js reads links; both run on the task description and comments at every start.
//
//   image  ![alt](url)   alt: any characters but "]"; url: one or more characters that are
//                         neither ")" nor whitespace
//   link   [text](url)   the same, where the "[" does not follow a "!"
//
// findMarkdownRefs(text, { image }) returns the references that text.matchAll() of
//   /!\[([^\]]*)\]\(([^)\s]+)\)/g          (image)
//   /(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g     (link)
// returns, in time linear in the text. Those patterns search for "]" again from every "[" and
// rescan a long run after "](" from each reference that opens inside it, which held the Task
// App for about a second on one description at the column's limit (65,535 characters).

const URL_RUN_RE = /[^)\s]+/y;
const BANG = 33; // !
const OPEN_PAREN = 40; // (
const CLOSE_PAREN = 41; // )

// [{ full, alt, url, start, end }] in text order, never overlapping. Synchronous on purpose:
// URL_RUN_RE carries lastIndex, so no await may interleave a scan.
function findMarkdownRefs(text, { image }) {
  const refs = [];
  if (!text) return refs;
  let from = 0;
  let runEnd = -1; // End of the URL run scanned last; a later reference inside it ends there too.
  for (;;) {
    const open = text.indexOf(image ? '![' : '[', from);
    if (open === -1) break;
    if (!image && open > 0 && text.charCodeAt(open - 1) === BANG) {
      from = open + 1;
      continue;
    }
    const altStart = open + (image ? 2 : 1);
    const bracket = text.indexOf(']', altStart);
    if (bracket === -1) break;
    // Every opening before this "]" ends its text here, so the leftmost one decides: either a
    // reference closes after this "]" or none of them starts one.
    from = bracket + 1;
    if (text.charCodeAt(bracket + 1) !== OPEN_PAREN) continue;
    const urlStart = bracket + 2;
    if (urlStart >= runEnd) {
      URL_RUN_RE.lastIndex = urlStart;
      runEnd = URL_RUN_RE.test(text) ? URL_RUN_RE.lastIndex : urlStart;
    }
    if (runEnd === urlStart || text.charCodeAt(runEnd) !== CLOSE_PAREN) continue;
    const end = runEnd + 1;
    refs.push({
      full: text.slice(open, end),
      alt: text.slice(altStart, bracket),
      url: text.slice(urlStart, runEnd),
      start: open,
      end,
    });
    from = end;
  }
  return refs;
}

// The text with each reference replaced by replace(ref), and everything around them kept.
function replaceMarkdownRefs(text, refs, replace) {
  let out = '';
  let kept = 0;
  for (const ref of refs) {
    out += text.slice(kept, ref.start) + replace(ref);
    kept = ref.end;
  }
  return out + text.slice(kept);
}

module.exports = { findMarkdownRefs, replaceMarkdownRefs };
