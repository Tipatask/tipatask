// Markdown links and images in a message, read in one linear pass. Shared by the objective
// sessions' naming rule (client/objective-parent-task.js sessionNameFromPrompt()) and the project
// chat title (server/task-chat.js buildProjectChatTitle()). Pure, no imports: the client imports
// it, the server require()s it (require(esm)).

// The parts of a text in text order: `{ text, link: false }` for a stretch of plain text, and
// `{ text: label, link: true, image }` for each markdown link "[label](url)" or image
// "![label](url)" (`image` true). The references are the matches of
// /!?\[([^\]]*)\]\([^)]*\)/g, found in time linear in the text: the text may be an imported
// e-mail, an issue or a pasted document, and that pattern read the rest of the text again from
// every "[". A label ends at its first "]", so every "[" before that "]" fails or matches the same
// way the first one does, and the search goes on after it. A reader that stops early reads only
// the text before it.
export function* markdownLinkParts(text) {
  const source = String(text || '');
  let kept = 0;
  let from = 0;
  for (;;) {
    const open = source.indexOf('[', from);
    if (open === -1) break;
    const close = source.indexOf(']', open + 1);
    if (close === -1) break;
    if (source.charCodeAt(close + 1) !== 40) { from = close + 1; continue; }
    const end = source.indexOf(')', close + 2);
    if (end === -1) break;
    const image = open > from && source.charCodeAt(open - 1) === 33;
    const start = image ? open - 1 : open;
    if (start > kept) yield { text: source.slice(kept, start), link: false, image: false };
    yield { text: source.slice(open + 1, close), link: true, image };
    kept = from = end + 1;
  }
  if (kept < source.length) yield { text: source.slice(kept), link: false, image: false };
}
