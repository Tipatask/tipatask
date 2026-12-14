import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { marked as realMarked } from 'marked';
import { renderMarkdown, truncateMarkdownAtParagraph } from './utils.js';
import { sanitizeMarkdownHtml } from './markdown-sanitize.js';
import { buildMentionCandidates, highlightMentionsInHtml } from './mention-highlight.js';

function withRenderer(run) {
  const priorWindow = globalThis.window;
  const priorMarked = globalThis.marked;
  const dom = new JSDOM('<div id="output"></div>', { url: 'http://localhost:4455/' });
  globalThis.window = dom.window;
  globalThis.marked = realMarked;
  try {
    const output = dom.window.document.getElementById('output');
    return run({ dom, output });
  } finally {
    dom.window.close();
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
    if (priorMarked === undefined) delete globalThis.marked;
    else globalThis.marked = priorMarked;
  }
}

function assertNoExecutableMarkup(output) {
  assert.equal(output.querySelector('script,svg,math,iframe,object,embed,form'), null);
  for (const element of output.querySelectorAll('*')) {
    for (const attribute of element.attributes) {
      assert.doesNotMatch(attribute.name, /^on/i);
      if (attribute.name === 'href' || attribute.name === 'src') {
        assert.match(new URL(attribute.value, 'http://localhost:4455/').protocol, /^(https?:|mailto:)$/);
      }
    }
  }
}

test('real marked output rejects executable and obfuscated link schemes', () => withRenderer(({ output }) => {
  const cases = [
    '[open](javascript:alert%281%29)',
    '[open](data:text/html,%3Cscript%3Ealert(1)%3C/script%3E)',
    '[open](vbscript:msgbox(1))',
    '[open](file:///etc/passwd)',
    '[open](java&#x0a;script:alert(1))',
    '[open](JaVaScRiPt:alert(1))',
    '[open](javascript&#58;alert(1))',
  ];
  for (const input of cases) {
    output.innerHTML = renderMarkdown(input);
    assertNoExecutableMarkup(output);
    assert.equal(output.querySelector('a[href]'), null, input);
    assert.match(output.textContent, /open/);
  }
}));

test('raw HTML, malformed links, SVG, event handlers and encoded schemes stay inert', () => withRenderer(({ output }) => {
  const input = '<svg onload=alert(1)><a href="javascript:alert(1)">svg</a></svg>\n\n'
    + '<img src=x onerror=alert(1)>\n\n'
    + '[broken](javascript:alert(1) "quote><img src=x onerror=alert(1)")';
  output.innerHTML = renderMarkdown(input);
  assertNoExecutableMarkup(output);
  assert.equal(output.querySelector('img'), null, 'raw HTML must display as text');
  assert.match(output.textContent, /<svg onload=alert/);

  output.innerHTML = sanitizeMarkdownHtml('<svg onload="alert(1)"><a href="javascript:alert(1)">x</a></svg>'
    + '<a href="jav&#x61;script:alert(1)" onclick="alert(1)">bad</a>'
    + '<img src="data:image/svg+xml,%3Csvg%3E" onerror="alert(1)">');
  assertNoExecutableMarkup(output);
  assert.equal(output.querySelector('a[href],img[src]'), null);
}));

test('safe links, attachments, code, tables, checkboxes, task links and Unicode text survive', () => withRenderer(({ output }) => {
  const input = [
    '[Docs](https://example.com/path) [Email](mailto:user@example.com) [TPT318](#task-TPT318)',
    '![screenshot](https://web.tipatask.com/api/projects/2/images/4)',
    '[report](https://web.tipatask.com/api/projects/2/files/9)',
    '[survey](/api/projects/2/files/artifacts/11/revisions/3/content)',
    '@src/app.js Український текст',
    '```js\n<script>alert(1)</script>\n```',
    '| Стан | Value |\n| :--- | ---: |\n| Готово | 3 |',
    '- [x] Done',
  ].join('\n\n');
  output.innerHTML = renderMarkdown(input);
  assertNoExecutableMarkup(output);
  assert.equal(output.querySelector('a[href="https://example.com/path"]')?.textContent, 'Docs');
  assert.equal(output.querySelector('a[href="mailto:user@example.com"]')?.textContent, 'Email');
  assert.equal(output.querySelector('a[href="#task-TPT318"]')?.textContent, 'TPT318');
  assert.equal(output.querySelector('img')?.getAttribute('src'), '/api/images/2/4');
  assert.equal(output.querySelector('a.file-attachment-link')?.getAttribute('href'), '/api/files/2/9');
  assert.equal(output.querySelector('a[download]')?.textContent, 'survey');
  assert.equal(output.querySelector('span.file-ref')?.textContent, '@src/app.js');
  assert.match(output.textContent, /Український текст/);
  assert.equal(output.querySelector('code.language-js')?.textContent.trim(), '<script>alert(1)</script>');
  assert.equal(output.querySelector('table td')?.textContent, 'Готово');
  assert.equal(output.querySelector('input[type="checkbox"]')?.hasAttribute('disabled'), true);
}));

test('post-render mention highlighting cannot turn a member handle into markup', () => withRenderer(({ output }) => {
  const text = 'Hello @<img src=x onerror=alert(1)> and @Olena';
  const candidates = buildMentionCandidates([
    { id: 1, name: '<img src=x onerror=alert(1)>' },
    { id: 2, name: 'Olena' },
  ]);
  const highlighted = highlightMentionsInHtml(renderMarkdown(text), candidates);
  output.innerHTML = sanitizeMarkdownHtml(highlighted);
  assertNoExecutableMarkup(output);
  assert.equal(output.querySelector('mark.mention')?.textContent, '@<img src=x onerror=alert(1)>');
  assert.equal(output.querySelectorAll('mark.mention').length, 2);
}));

// (TPT9580) A task imported from Trello keeps the card after the task's own text, between two
// marker lines: buildTrelloAppendix() in the API's routes/trello.js writes `<!-- trello:start -->`,
// `**Trello card:** <url>`, the card text and `<!-- trello:end -->`.
const TRELLO_START = '<!-- trello:start -->';
const TRELLO_END = '<!-- trello:end -->';
const trelloAppendix = (...cardText) => [TRELLO_START, '**Trello card:** https://trello.com/c/AbCd1234', '', ...cardText, TRELLO_END].join('\n');
const shownCount = (output, marker) => output.textContent.split(marker).length - 1;

test('an imported Trello card renders as its appendix block, without its marker lines', () => withRenderer(({ output }) => {
  const description = `Our own notes\n\n${trelloAppendix('Card **text**', '', '- first', '- second')}\n\nWritten after the import`;
  output.innerHTML = renderMarkdown(description);
  assertNoExecutableMarkup(output);
  const blocks = output.querySelectorAll('div.trello-appendix');
  assert.equal(blocks.length, 1);
  const [block] = blocks;
  assert.equal(block.parentElement === output, true, 'the block is one of the description blocks');
  assert.equal(block.querySelector('a')?.getAttribute('href'), 'https://trello.com/c/AbCd1234');
  assert.match(block.firstElementChild.textContent, /^Trello card: /);
  assert.equal(block.querySelector('p + p')?.textContent, 'Card text');
  assert.deepEqual([...block.querySelectorAll('li')].map(li => li.textContent), ['first', 'second']);
  assert.equal(output.firstElementChild.textContent, 'Our own notes');
  assert.equal(output.lastElementChild.textContent, 'Written after the import');
  assert.doesNotMatch(output.innerHTML, /trello:(start|end)/);
}));

test('a Trello marker without its partner, or not alone on its line, shows as text', () => withRenderer(({ output }) => {
  const cases = [
    `${TRELLO_START}\nCard text`,
    `Card text\n${TRELLO_END}`,
    `${TRELLO_END}\n${TRELLO_START}\nCard text`,
    `Card ${TRELLO_START} text ${TRELLO_END}`,
    `> ${TRELLO_START}\n> Card text\n\n${TRELLO_END}`,
    `\`\`\`\n${TRELLO_START}\nCard text\n${TRELLO_END}\n\`\`\``,
  ];
  for (const input of cases) {
    output.innerHTML = renderMarkdown(input);
    assertNoExecutableMarkup(output);
    assert.equal(output.querySelector('.trello-appendix'), null, input);
    for (const marker of [TRELLO_START, TRELLO_END]) {
      assert.equal(shownCount(output, marker), input.split(marker).length - 1, `${marker} in ${JSON.stringify(input)}`);
    }
    assert.match(output.textContent, /Card/);
  }

  // A start marker closes at the first end marker after it. A second start marker inside the
  // block and an end marker with no block open stay text.
  output.innerHTML = renderMarkdown([TRELLO_START, TRELLO_START, 'Card text', TRELLO_END, TRELLO_END].join('\n'));
  const block = output.querySelector('div.trello-appendix');
  assert.equal(output.querySelectorAll('div.trello-appendix').length, 1);
  assert.equal(shownCount(block, TRELLO_START), 1);
  assert.equal(shownCount(block, TRELLO_END), 0);
  assert.match(block.textContent, /Card text/);
  assert.equal(shownCount(output, TRELLO_END), 1);
}));

test('a description cut for the card keeps its Trello appendix block', () => withRenderer(({ output }) => {
  const paragraphs = Array.from({ length: 30 }, (_, i) => `Card paragraph ${i}: ${'text '.repeat(30)}`);
  const description = trelloAppendix(...paragraphs.flatMap(p => [p, '']));
  const preview = truncateMarkdownAtParagraph(description, 1000);
  output.innerHTML = renderMarkdown(preview);
  const block = output.querySelector('div.trello-appendix');
  assert.equal(block?.parentElement === output, true);
  assert.match(block.textContent, /Card paragraph 0:/);
  assert.equal(block.lastElementChild.textContent, '… (truncated)');
  assert.doesNotMatch(output.innerHTML, /trello:(start|end)/);

  // Without an end marker in the whole text the cut adds none: the card shows the start marker as
  // text, as Task Edit does with the whole description.
  const unclosed = description.replace(`\n${TRELLO_END}`, '');
  assert.equal(truncateMarkdownAtParagraph(unclosed, 1000).endsWith('… (truncated)'), true);
  // A cut after the block, or before it, has no block to close.
  const after = `${trelloAppendix('Card text')}\n\n${paragraphs.join('\n\n')}`;
  assert.equal(truncateMarkdownAtParagraph(after, 1000).endsWith('… (truncated)'), true);
  const before = `${paragraphs.join('\n\n')}\n\n${trelloAppendix('Card text')}`;
  assert.equal(truncateMarkdownAtParagraph(before, 1000).endsWith('… (truncated)'), true);
}));

// The fastest of a few runs: a busy runner can only ever make a run slower.
function fastestMs(fn, runs = 3) {
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const started = process.hrtime.bigint();
    fn();
    best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
  }
  return best;
}

test('a text of many Trello start markers renders in linear time', () => withRenderer(() => {
  // A description can be any teammate's text. Pairing each start marker by reading the rest of
  // the text again for an end marker held such a text for more than a minute. The bound is
  // relative to the runner's own speed, so the test never races a fixed delay (tt-ci.md § Writing
  // tests that pass on GitHub, item 16): the marker text may take at most four times as long as
  // the same number of other HTML comment lines, which marked renders in linear time and no
  // marker pairing ever reads. A pairing that searches the rest of the document from every start
  // marker misses that bound about ninety times over.
  const lines = 47500;
  const text = `${TRELLO_START}\n`.repeat(lines) + 'Card text';
  const ordinary = '<!-- trello:other -->\n'.repeat(lines) + 'Card text';
  const render = input => {
    renderMarkdown(input, { cache: false });
    truncateMarkdownAtParagraph(input, 6000);
  };
  render(ordinary);
  render(text);
  const ordinaryMs = fastestMs(() => render(ordinary));
  const markerMs = fastestMs(() => render(text));
  assert.ok(markerMs <= ordinaryMs * 4,
    `the start markers took ${markerMs.toFixed(0)} ms, the other comments ${ordinaryMs.toFixed(0)} ms`);

  // marked's walkTokens option slows every text with many blocks alike, so no ratio sees it: it
  // visits each token and gathers the callbacks' results, about fifteen seconds for this text at
  // four times the length. The renderer registers none.
  assert.equal(realMarked.defaults.walkTokens ?? null, null);

  const html = renderMarkdown(text, { cache: false });
  assert.equal(html.includes('trello-appendix'), false);
  assert.equal(html.startsWith('&lt;!-- trello:start --&gt;'), true);
  assert.equal(truncateMarkdownAtParagraph(text, 6000).endsWith('… (truncated)'), true);
}));
