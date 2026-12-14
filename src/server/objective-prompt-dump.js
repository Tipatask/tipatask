'use strict';

// Size accounting for the text a Claude objective turn writes to the CLI's stdin. Pure:
// no fs, no session access — claude-session.js feeds it the exact stdin string right before
// proc.stdin.write() and logs / dumps what comes back. Everything here exists so a request the
// API rejects as too large retains its stdin evidence even without a result event.
// CLI-added instructions, schemas and file expansion require separate replay measurements.

const SEPARATOR = '---- stdin (exact) ----\n';

// `@path` mentions the Claude CLI expands into file contents before the request is sent —
// one possible source of growth beyond the stdin size. Counts tokens at line start or after
// whitespace / an opening paren, never e-mail-style `name@host`.
function countMentions(text) {
  const m = String(text || '').match(/(?:^|[\s(])@[\w./~-]+/g);
  return m ? m.length : 0;
}

// Markdown image embeds plus links into this project's image / file attachment stores: the
// matches of /!\[[^\]]*\]\([^)]+\)/g plus those of
// /(?<!!)\[[^\]]*\]\((?:https?:)?[^)]*\/(?:images|files)\/[^)]+\)/g, counted in time linear in the
// prompt. The prompt carries teammates' task descriptions and knowledge files and imported text,
// and those patterns read the rest of the text again from every "[" (minutes for a few hundred
// thousand of them). A label ends at its first "]" and a target at its first ")", so every "["
// before that "]" fails or matches the same way the first one does.
function countAttachmentRefs(text) {
  const s = String(text || '');
  return countLinks(s, true) + countLinks(s, false);
}

// `image`: `![label](target)`, a non-empty target. Otherwise `[label](target)` with no "!" before
// the "[", the target holding "/images/" or "/files/" with something after it.
function countLinks(s, image) {
  let count = 0;
  let from = 0;
  // For the target that ends at `targetEnd`: the last "/images/" or "/files/" in it with something
  // after it starts at `lastStore` (-1: none). Every link that fails here shares that end.
  let targetEnd = -1;
  let lastStore = -1;
  // The first ")" at or after the last place searched: every later search that starts no further
  // than it ends there too.
  let paren = -1;
  for (;;) {
    const open = s.indexOf(image ? '![' : '[', from);
    if (open === -1) break;
    if (!image && open > 0 && s.charCodeAt(open - 1) === 33) { from = open + 1; continue; }
    const close = s.indexOf(']', open + 1);
    if (close === -1) break;
    from = close + 1;
    if (s.charCodeAt(close + 1) !== 40) continue;
    if (paren < close + 2) paren = s.indexOf(')', close + 2);
    const end = paren;
    if (end === -1) break;
    if (end === close + 2) continue;
    if (!image) {
      if (end !== targetEnd) {
        targetEnd = end;
        const target = s.slice(close + 2, end);
        const images = target.length > 8 ? target.lastIndexOf('/images/', target.length - 9) : -1;
        const files = target.length > 7 ? target.lastIndexOf('/files/', target.length - 8) : -1;
        const last = Math.max(images, files);
        lastStore = last === -1 ? -1 : close + 2 + last;
      }
      if (lastStore < close + 2) continue;
    }
    count += 1;
    from = end + 1;
  }
  return count;
}

// The section marker a line holds, or null: the text the pattern /^(#{1,3} .+|<[a-z][a-z-]*>)\s*$/
// captures, read in time linear in the line. That pattern read a run of blanks again from each
// of its characters when a line break other than "\n" followed it, and the stdin carries
// teammates' task descriptions and knowledge files.
//   heading  one to three "#", a space, then text up to the first "\r", U+2028 or U+2029 (at
//            least one character), with only blanks after it to the end of the line
//   block    "<", a lowercase letter, lowercase letters and hyphens, ">", then only blanks
const LINE_BREAKS = '\n\r\u2028\u2029';
const isLowercase = ch => ch >= 'a' && ch <= 'z';

function sectionMarker(line) {
  let blanks = line.length; // where the blanks that end the line start
  while (blanks > 0 && /\s/.test(line[blanks - 1])) blanks -= 1;
  if (line[0] === '#') {
    let hashes = 1;
    while (line[hashes] === '#') hashes += 1;
    if (hashes > 3 || line[hashes] !== ' ') return null;
    const textStart = hashes + 1;
    let textEnd = textStart;
    while (textEnd < line.length && !LINE_BREAKS.includes(line[textEnd])) textEnd += 1;
    return textEnd > textStart && blanks <= textEnd ? line.slice(0, textEnd) : null;
  }
  if (line[0] === '<' && isLowercase(line[1])) {
    let close = 2;
    while (isLowercase(line[close]) || line[close] === '-') close += 1;
    return line[close] === '>' && blanks <= close + 1 ? line.slice(0, close + 1) : null;
  }
  return null;
}

// Split the stdin text at its own structural markers — `### <prefetch block>` headings and
// `<objective>`-style block openers — and measure each piece. The leading unmarked text is
// reported as `(preamble)`. Offsets are JS string indices; bytes are UTF-8.
function describePromptSections(text) {
  const s = String(text || '');
  const sections = [];
  let name = '(preamble)';
  let start = 0;
  let offset = 0;
  for (const line of s.split('\n')) {
    const marker = sectionMarker(line);
    if (marker !== null && offset > 0) {
      sections.push({ name, chars: offset - start, bytes: Buffer.byteLength(s.slice(start, offset), 'utf8'), startOffset: start });
      name = marker.trim();
      start = offset;
    } else if (marker !== null && offset === 0) {
      name = marker.trim();
    }
    offset += line.length + 1;
  }
  sections.push({ name, chars: s.length - start, bytes: Buffer.byteLength(s.slice(start), 'utf8'), startOffset: start });
  return sections.filter(sec => sec.chars > 0 || sections.length === 1);
}

function measureStdin(stdin) {
  const text = String(stdin || '');
  return {
    chars: text.length,
    bytes: Buffer.byteLength(text, 'utf8'),
    mentions: countMentions(text),
    attachmentRefs: countAttachmentRefs(text),
    sections: describePromptSections(text),
  };
}

// One-line log record, emitted before the stdin write — so it exists for turns that never
// produce a `result` event (the [objective:profile] line only appears after one).
function formatPromptSizeLine({ taskId, turnIdx, mode, systemPromptChars, stdin, metrics }) {
  const m = metrics || measureStdin(stdin);
  const sections = m.sections.map(sec => `${sec.name.replace(/\s+/g, '_')}:${sec.chars}`).join(',');
  return `[objective:prompt-size] task=${taskId} turn=${turnIdx} mode=${mode}` +
    ` systemPrompt.chars=${systemPromptChars} stdin.chars=${m.chars} stdin.bytes=${m.bytes}` +
    ` mentions=${m.mentions} attachmentRefs=${m.attachmentRefs} sections=${sections || '(none)'}`;
}

// The objective-prompt.md file: a markdown header with every number and a per-section table,
// then SEPARATOR, then the exact stdin text. `body starts at byte N` is the header's own UTF-8
// length, so `file bytes − N === stdin.bytes` can be checked with wc -c alone.
function buildPromptDump({ taskId, turnIdx, mode, systemPromptChars, stdin, metrics, profile }) {
  const text = String(stdin || '');
  const m = metrics || measureStdin(text);
  const p = profile || {};
  const lines = [
    '# objective-prompt',
    '',
    `- task: ${taskId}`,
    `- turn: ${turnIdx}`,
    `- mode: ${mode}`,
    `- written: ${new Date().toISOString()}`,
    `- systemPrompt.chars: ${systemPromptChars}`,
    `- stdin.chars: ${m.chars}`,
    `- stdin.bytes: ${m.bytes}`,
    `- mentions(@path): ${m.mentions}`,
    `- attachmentRefs: ${m.attachmentRefs}`,
    `- profile.staticBundle.chars: ${p.staticChars ?? 'n/a'}`,
    `- profile.cachedTags: count=${p.cachedTagsCount ?? 'n/a'} chars=${p.cachedTagsChars ?? 'n/a'}`,
    `- profile.serverHistory: messages=${p.serverHistMessages ?? 'n/a'} chars=${p.serverHistChars ?? 'n/a'}`,
    `- profile.compress: summaries=${p.compressedSummariesCount ?? 'n/a'} through=${p.compressedThrough ?? 'n/a'}`,
    '',
    '| section | chars | bytes | startOffset |',
    '|---|---|---|---|',
    ...m.sections.map(sec => `| ${sec.name.replace(/\|/g, '\\|')} | ${sec.chars} | ${sec.bytes} | ${sec.startOffset} |`),
    '',
  ];
  // Two passes: the header states its own byte length, and the number's width can change it.
  let header = '';
  let bodyStart = 0;
  for (let i = 0; i < 3; i++) {
    header = [...lines, `body starts at byte ${bodyStart}`, '', SEPARATOR].join('\n');
    const len = Buffer.byteLength(header, 'utf8');
    if (len === bodyStart) break;
    bodyStart = len;
  }
  return { header, body: text, bodyStart };
}

module.exports = {
  SEPARATOR,
  countMentions,
  countAttachmentRefs,
  describePromptSections,
  measureStdin,
  formatPromptSizeLine,
  buildPromptDump,
};
