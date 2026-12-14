'use strict';

// Hand-synced twin: api/src/lib/arch-budget.js. Neither deployed
// package can import across the repository boundary; keep this pure body identical.
const ARCH_REPLY_CHAR_BUDGET = 60000;
const OUTLINE_HINT = 'Fetch a heading with section in get_tag_architecture or get_tag_architectures, or Read ai/architecture/<tag_name>.md locally. Outline may omit or clip headings.';

// fenceLine() and headingLine() read one line with index scans, each character a bounded
// number of times. A single pattern per line (`{3,} before (.*)$, or (.+?)\s*$ after the #s)
// retries its tail at every length of the run before it: quadratic in the length of one line,
// in documents any project writer can store. LINE_BREAK holds what `.` never matched there.
const LINE_BREAK = /[\n\r\u2028\u2029]/;

// A fence line: up to three spaces, three or more backticks or tildes, then text on one line.
function fenceLine(text) {
  let start = 0;
  while (start < 3 && text[start] === ' ') start += 1;
  const char = text[start];
  if (char !== '`' && char !== '~') return null;
  let end = start;
  while (text[end] === char) end += 1;
  const rest = text.slice(end);
  if (end - start < 3 || LINE_BREAK.test(rest)) return null;
  return { char, length: end - start, rest };
}

// An ATX heading line: up to three spaces, one to six #, at least one space or tab, then the
// heading on one line. Trailing whitespace is dropped, and so is a closing run of # that a
// space or tab sets off. #s followed by whitespace alone are an empty heading when two of
// those characters are a space or tab, or one of them is neither and not a line break.
function headingLine(text) {
  let start = 0;
  while (start < 3 && text[start] === ' ') start += 1;
  let level = 0;
  while (text[start + level] === '#') level += 1;
  const open = start + level;
  let gap = 0;
  while (text[open + gap] === ' ' || text[open + gap] === '\t') gap += 1;
  if (level < 1 || level > 6 || gap === 0) return null;
  const rest = text.slice(open + gap);
  const body = rest.trimEnd();
  if (!body) return gap > 1 || (rest && !LINE_BREAK.test(rest[0])) ? { level, heading: '' } : null;
  if (LINE_BREAK.test(body)) return null;
  let end = body.length;
  while (end > 0 && body[end - 1] === '#') end -= 1;
  let cut = end;
  while (cut > 0 && (body[cut - 1] === ' ' || body[cut - 1] === '\t')) cut -= 1;
  return { level, heading: (end < body.length && cut < end ? body.slice(0, cut) : body).trim() };
}

// Only ##/### headings are addressable. All ATX heading levels delimit their
// parents; headings in backtick/tilde fences are code, including longer fences.
function architectureSections(content) {
  const sections = [];
  const stack = [];
  let fence = null;
  for (const line of content.matchAll(/[^\n]*(?:\n|$)/g)) {
    if (!line[0]) continue;
    const text = line[0].replace(/\r?\n$/, '');
    const marker = fenceLine(text);
    if (fence) {
      if (marker && marker.char === fence.char && marker.length >= fence.length && !marker.rest.trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = { char: marker.char, length: marker.length };
      continue;
    }
    const found = headingLine(text);
    if (!found) continue;
    const { level, heading } = found;
    while (stack.length && stack.at(-1).level >= level) stack.pop().end = line.index;
    if (level !== 2 && level !== 3) continue;
    const entry = { heading, level, start: line.index + line[0].length, end: content.length };
    sections.push(entry);
    stack.push(entry);
  }
  return sections.map(({ heading, start, end }) => ({ heading, body: content.slice(start, end) }));
}

function textReply(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

// entries are [tag, content|null] pairs in request order. Small single-tag replies
// remain raw Markdown; batches remain pretty JSON maps. Count the entire serialized
// MCP result, including the second escaping layer around a batch's JSON text.
function buildArchitectureReply(entries, { single = false, section, budget = ARCH_REPLY_CHAR_BUDGET } = {}) {
  if (!Number.isInteger(budget) || budget < 1000) throw new RangeError('Architecture reply budget must be an integer >= 1000');
  const docs = new Map(entries);
  // Folded once: a document can hold thousands of headings to compare it with.
  const wanted = section === undefined ? undefined : section.trim().toLowerCase();
  for (const [tag, content] of docs) {
    if (content == null) docs.set(tag, null);
    else if (section !== undefined) {
      const found = architectureSections(content).find(s => s.heading.toLowerCase() === wanted);
      docs.set(tag, found ? found.body : null);
    }
  }
  if (single && docs.values().next().value == null) {
    const tag = String(docs.keys().next().value).slice(0, 200);
    return textReply(section === undefined
      ? `No architecture file found for tag "${tag}". File expected at: ai/architecture/${tag}.md`
      : `No section "${section.slice(0, 200)}" found for tag "${tag}". Fetch the document outline or Read ai/architecture/${tag}.md locally.`, true);
  }
  function reply(values) {
    const value = single ? values.values().next().value : Object.fromEntries(values);
    return textReply(single && typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  }
  const size = values => JSON.stringify(reply(values)).length;
  if (size(docs) <= budget) return reply(docs);

  // Reserve a minimal outline for every document before greedily admitting whole
  // docs. Otherwise a full first doc could leave no space for later outlines.
  const values = new Map([...docs].map(([tag, content]) => [tag, content == null ? null : {
    truncated: true, chars: content.length, sections: [], hint: OUTLINE_HINT,
  }]));
  if (size(values) > budget) return textReply('Architecture reply metadata exceeds the budget. Request fewer or shorter tag names.', true);
  for (const [tag, content] of docs) {
    if (content == null) continue;
    const outline = values.get(tag);
    values.set(tag, content);
    if (size(values) > budget) values.set(tag, outline);
  }

  // Share spare space among outlines so one doc's growing heading list cannot
  // crowd out every other doc. Keep exact heading text whenever it fits.
  const outlined = [...values].filter(([, value]) => value && typeof value === 'object');
  for (let i = 0; i < outlined.length; i++) {
    const [tag, outline] = outlined[i];
    const ceiling = size(values) + Math.floor((budget - size(values)) / (outlined.length - i));
    for (const { heading, body } of architectureSections(docs.get(tag))) {
      const entry = { heading, chars: body.length };
      outline.sections.push(entry);
      if (size(values) <= ceiling) continue;
      // A pathological heading can itself exceed the reply limit. A clipped
      // heading is only a preview; the hint directs callers to the local file.
      entry.heading = heading.slice(0, 200) + (heading.length > 200 ? '…' : '');
      if (size(values) <= ceiling) continue;
      outline.sections.pop();
      break;
    }
  }
  return reply(values);
}

module.exports = { ARCH_REPLY_CHAR_BUDGET, architectureSections, buildArchitectureReply };
