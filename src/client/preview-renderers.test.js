import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import { LOCALES, setLocale } from './i18n.js';
import { EAGER_HIGHLIGHT_LIMIT, registerPreviewRenderer, renderPreview } from './preview-renderers.js';
import { HIGHLIGHT_LIMIT } from './syntax-highlight.js';

const dom = new JSDOM('', { url: 'http://localhost/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, marked });
afterEach(() => setLocale('en'));

// The frame queue a test steps through by hand, with its timers mocked: colouring that waits for
// the next paint runs only when the test says so.
function paintClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = [];
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  t.after(() => { delete globalThis.requestAnimationFrame; });
  return frames;
}

test('a registered kind draws its own content and an unknown kind uses localized fallback copy', () => {
  registerPreviewRenderer('example', preview => document.createTextNode('Value ' + preview.content));
  assert.equal(renderPreview({ kind: 'example', content: 42 }).textContent, 'Value 42');
  for (const [locale, strings] of Object.entries(LOCALES)) {
    setLocale(locale);
    assert.equal(renderPreview({ kind: 'unknown' }).textContent, strings['taskChat.viewer.unsupported']);
    for (const message of ['loading', 'tooLarge', 'notFound', 'forbidden', 'failed']) {
      assert.equal(renderPreview({ message }).textContent, strings['taskChat.viewer.' + message]);
    }
    const partial = renderPreview({ kind: 'text', content: 'abc', truncated: true });
    assert.equal(partial.firstChild.textContent, strings['taskChat.viewer.truncated']);
    assert.equal(partial.querySelector('code').textContent, 'abc');
  }
});

test('Markdown uses reply formatting, source lines are numbered, images and PDFs have dedicated elements', () => {
  const markdown = { kind: 'markdown', content: '# Report\n\n<img onerror=bad()>' };
  assert.equal(renderPreview(markdown).querySelector('h1').textContent, 'Report');
  assert.equal(renderPreview(markdown).querySelector('img'), null);
  const source = renderPreview({ ...markdown, line: 3 });
  assert.equal(source.querySelector('code').textContent, markdown.content);
  assert.equal(source.querySelector('.file-preview-gutter').textContent, '1\n2\n3');
  const image = renderPreview({ kind: 'image', mime: 'image/png', content: 'aQ==', path: 'plot.png' });
  assert.equal(image.src, 'data:image/png;base64,aQ==');
  assert.equal(image.alt, 'plot.png');
  const controller = new AbortController();
  const pdf = renderPreview({ kind: 'pdf', content: btoa('%PDF-1.4'), path: 'report.pdf', signal: controller.signal });
  assert.equal(pdf.tagName, 'IFRAME');
  assert.match(pdf.src, /^blob:/);
  controller.abort();
});

// (TPT9605) Numbered source in the colours of its grammar: the same text and line numbers, the
// text inside highlight.js's classed spans.
const lineNumbers = text => Array.from({ length: text.split('\n').length }, (_, i) => i + 1).join('\n');

test('source files are coloured by their extension and keep their text and line numbers', () => {
  const cases = [
    ['tests/Feature/LegacyBacklinkTest.php', 'php-template',
      "<?php\n\nnamespace Tests\\Feature;\n\nclass LegacyBacklinkTest extends TestCase\n{\n    /** Audited URLs. */\n"
      + "    private const SITE = 'https://example.org';\n\n    protected function setUp(): void\n    {\n"
      + "        $this->withoutVite();\n        config(['enabled' => true, 'limit' => 42]);\n    }\n}\n",
      ['hljs-meta', 'hljs-keyword', 'hljs-title', 'hljs-comment', 'hljs-string', 'hljs-literal', 'hljs-number', 'hljs-variable']],
    ['src/client/preview-renderers.js', 'javascript',
      "import { t } from './i18n.js';\n// Renders one preview.\nexport function render(preview, limit = 3) {\n"
      + '  return this.items ?? `${preview.kind}` + null;\n}\n',
      ['hljs-keyword', 'hljs-string', 'hljs-comment', 'hljs-title', 'hljs-number', 'hljs-literal', 'hljs-subst']],
    ['src/client/styles.css', 'css',
      '.file-preview-source:hover > code, #id {\n  color: var(--c-text);\n  margin: 0 !important; /* flush */\n}\n',
      ['hljs-selector-class', 'hljs-selector-pseudo', 'hljs-selector-tag', 'hljs-selector-id', 'hljs-attribute', 'hljs-built_in', 'hljs-number', 'hljs-comment']],
    ['package.json', 'json',
      '{\n  "name": "tipatask-app",\n  "private": true,\n  "version": 3\n}\n',
      ['hljs-attr', 'hljs-string', 'hljs-literal', 'hljs-number']],
  ];
  for (const [path, language, content, classes] of cases) {
    const pre = renderPreview({ kind: 'text', path, content });
    const code = pre.querySelector('code');
    assert.equal(code.dataset.language, language, path);
    assert.equal(code.textContent, content, `${path} keeps its text`);
    assert.equal(pre.querySelector('.file-preview-gutter').textContent, lineNumbers(content), `${path} keeps its line numbers`);
    for (const name of classes) assert.ok(code.querySelector('.' + name), `${path} has no .${name}`);
    assert.ok([...code.querySelectorAll('*')].every(el => el.tagName === 'SPAN'), `${path} holds only spans`);
  }
  // A download's own file name picks the grammar over a link text that is no file name.
  const named = renderPreview({ kind: 'text', path: 'Release script', name: 'release.sh', content: 'echo "$1"\n' });
  assert.equal(named.querySelector('code').dataset.language, 'bash');
});

test('a file with no known grammar, an over-long text and markup text are shown as text', (t) => {
  const frames = paintClock(t);
  for (const path of ['LICENSE', 'notes.txt', 'server.log', undefined]) {
    const code = renderPreview({ kind: 'text', path, content: 'if (a) { return "b"; }' }).querySelector('code');
    assert.equal(code.dataset.language, undefined, String(path));
    assert.equal(code.children.length, 0, String(path));
    assert.equal(code.textContent, 'if (a) { return "b"; }');
  }
  const long = 'const a = 1;\n// ' + 'x'.repeat(HIGHLIGHT_LIMIT) + '\n';
  assert.ok(long.length > HIGHLIGHT_LIMIT);
  const longPre = document.body.appendChild(renderPreview({ kind: 'text', path: 'big.js', content: long }));
  assert.equal(frames.length, 0, 'past the highlight limit no colouring is scheduled');
  t.mock.timers.runAll();
  assert.equal(longPre.querySelector('code').children.length, 0, 'past the highlight limit the source stays plain');
  assert.equal(longPre.querySelector('code').textContent, long);
  longPre.remove();
  const page = '<img src=x onerror="window.bad = 1">\n<script>window.bad = 2</script>\r\n';
  const code = renderPreview({ kind: 'text', path: 'index.html', content: page }).querySelector('code');
  assert.equal(code.dataset.language, 'xml');
  assert.equal(code.textContent, page.replace('\r\n', '\n'));
  assert.equal(code.querySelector('img, script'), null);
  assert.equal(window.bad, undefined);
});

test('a Markdown file renders as a document; a link to one of its lines shows coloured source', () => {
  const content = '# Notes\n\nA hard-wrapped\nparagraph joins.\n\n- [x] done\n';
  const doc = renderPreview({ kind: 'markdown', path: 'docs/notes.md', content });
  assert.equal(doc.tagName, 'ARTICLE');
  assert.equal(doc.querySelector('h1').textContent, 'Notes');
  const paragraph = [...doc.querySelectorAll('p')].find(p => p.textContent.includes('hard-wrapped'));
  assert.equal(paragraph.querySelector('br'), null, 'a line break inside a paragraph joins the lines');
  const source = renderPreview({ kind: 'markdown', path: 'docs/notes.md', content, line: 3 });
  assert.equal(source.querySelector('code').dataset.language, 'markdown');
  assert.equal(source.querySelector('code').textContent, content);
  assert.ok(source.querySelector('code .hljs-section'));
  assert.equal(source.querySelector('.file-preview-gutter').textContent, lineNumbers(content));
});

test('a large source paints plain first and takes its colours after the next paint', (t) => {
  const frames = paintClock(t);
  // Few tokens: a DOM of a span per token is slow to build under jsdom.
  const text = 'const a = 1;\n// ' + 'x'.repeat(EAGER_HIGHLIGHT_LIMIT) + '\nlet b;\n';
  assert.ok(text.length > EAGER_HIGHLIGHT_LIMIT && text.length <= HIGHLIGHT_LIMIT);
  const later = () => { while (frames.length) frames.shift()(); t.mock.timers.runAll(); };
  const shown = document.body.appendChild(renderPreview({ kind: 'text', path: 'src/big.js', content: text }));
  const code = shown.querySelector('code');
  assert.equal(code.children.length, 0, 'plain on first paint');
  assert.equal(code.dataset.language, undefined);
  assert.equal(frames.length, 1, 'colouring waits for the next frame');
  frames.shift()();
  assert.equal(code.dataset.language, undefined, 'and for that frame to be painted');
  t.mock.timers.runAll();
  assert.equal(code.dataset.language, 'javascript');
  assert.ok(code.querySelector('.hljs-keyword') && code.querySelector('.hljs-comment'));
  assert.equal(code.textContent, text);
  assert.equal(shown.querySelector('.file-preview-gutter').textContent, lineNumbers(text));
  shown.remove();
  // Drawn again before its colours came (never attached), or its tab closed: it stays plain.
  const replaced = renderPreview({ kind: 'text', path: 'src/big.js', content: text });
  const controller = new AbortController();
  const closed = document.body.appendChild(renderPreview({ kind: 'text', path: 'src/big.js', content: text, signal: controller.signal }));
  controller.abort();
  later();
  assert.equal(replaced.querySelector('code').children.length, 0);
  assert.equal(closed.querySelector('code').children.length, 0);
  closed.remove();
  // A host with no frames (no requestAnimationFrame) waits one task instead.
  delete globalThis.requestAnimationFrame;
  const frameless = document.body.appendChild(renderPreview({ kind: 'text', path: 'src/big.js', content: text }));
  assert.equal(frameless.querySelector('code').children.length, 0);
  t.mock.timers.runAll();
  assert.equal(frameless.querySelector('code').dataset.language, 'javascript');
  frameless.remove();
});
