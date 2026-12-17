import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';
import { LOCALES, setLocale } from './i18n.js';
import {
  EAGER_HIGHLIGHT_LIMIT, RENDERED_PAGE_POLICY, isHtmlPreview, registerPreviewRenderer, renderPreview, renderedPageSource,
  showPreviewView,
} from './preview-renderers.js';
import { HIGHLIGHT_LIMIT } from './syntax-highlight.js';

const dom = new JSDOM('', { url: 'http://localhost/' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, marked });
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

test('directory previews use localized states and keyboard-focusable buttons with literal names, folders first', () => {
  const entries = [
    { name: 'a.txt', kind: 'file' }, { name: 'vps10', kind: 'directory' },
    { name: '<img src=x>', kind: 'file' }, { name: 'vps2', kind: 'directory' },
  ];
  for (const [locale, strings] of Object.entries(LOCALES)) {
    setLocale(locale);
    assert.equal(renderPreview({ kind: 'directory', entries: [] }).textContent, strings['taskChat.viewer.directory.empty']);
    const opened = [];
    const root = renderPreview({ kind: 'directory', entries, truncated: true, onOpenEntry: name => opened.push(name) });
    document.body.append(root);
    assert.equal(root.querySelector('[role="status"]').textContent, strings['taskChat.viewer.directory.truncated']);
    assert.equal(root.querySelector('img'), null);
    const buttons = [...root.querySelectorAll('li button')];
    assert.deepEqual(buttons.slice(0, 2).map(b => b.querySelector('bdi').textContent), ['vps2', 'vps10']);
    assert.equal(buttons.length, entries.length);
    for (const [i, button] of buttons.entries()) {
      assert.equal(button.type, 'button');
      button.focus();
      assert.equal(document.activeElement, button);
      assert.equal(button.querySelector('.visually-hidden').textContent,
        strings['taskChat.viewer.directory.' + (i < 2 ? 'folder' : 'file')]);
      button.click();
      assert.equal(opened[i], button.querySelector('bdi').textContent);
    }
    assert.ok(opened.includes('<img src=x>'));
    root.remove();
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
    // (TPT9672) Apostrophes in `//` and `#` comments (three here: an odd number, so none cancels
    // another) do not leave the file plain.
    ['app/Http/Controllers/BetaSignupController.php', 'php-template',
      "<?php\n\nnamespace App\\Http\\Controllers;\n\nclass BetaSignupController\n{\n    public function store(array $request): string\n    {\n"
      + "        // Honeypot: a bot can't dodge it.\n"
      + "        # It's silent on purpose, so don't log it.\n        if ($request['website'] ?? false) {\n            return 'ok';\n        }\n\n"
      + '        return "done";\n    }\n}\n',
      ['hljs-meta', 'hljs-keyword', 'hljs-title', 'hljs-comment', 'hljs-string', 'hljs-literal', 'hljs-variable']],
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
  // An HTML file's source, which a link to one of its lines opens (the page is the next test's).
  const page = '<img src=x onerror="window.bad = 1">\n<script>window.bad = 2</script>\r\n';
  const code = renderPreview({ kind: 'text', path: 'index.html', content: page, line: 1 }).querySelector('code');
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

// (TPT9671) An HTML file opens on its page, drawn in a frame with an empty sandbox, under a
// Rendered / Source switch; a link to one of its lines opens on its source. Each view is drawn
// the first time it shows.
const pressed = root => [...root.querySelectorAll('.file-preview-view')].map(btn => [btn.dataset.view, btn.getAttribute('aria-pressed')]);

test('an HTML file opens on its page in a sandboxed frame, and on its source for a line', () => {
  const page = '<!doctype html>\n<h1 id="t">Report</h1>\n<script>window.bad = 1</script>\n';
  for (const preview of [
    { kind: 'text', mime: 'text/plain', path: 'site/index.html' },
    { kind: 'text', path: 'Release page', name: 'release.HTM' },
    { kind: 'text', mime: 'text/html', path: 'Pinned page' },
  ]) {
    const label = JSON.stringify(preview);
    assert.equal(isHtmlPreview(preview), true, label);
    const root = renderPreview({ ...preview, content: page });
    assert.equal(root.className, 'file-preview-html', label);
    assert.equal(root.dataset.view, 'rendered', label);
    assert.deepEqual(pressed(root), [['rendered', 'true'], ['source', 'false']], label);
    assert.ok([...root.querySelectorAll('.file-preview-view')].every(btn => btn.type === 'button'));
    const frame = root.querySelector('iframe.file-preview-html-frame');
    assert.equal(frame.getAttribute('sandbox'), '', 'an empty sandbox: no script, form, popup or app origin');
    assert.match(frame.getAttribute('srcdoc'), /<h1 id="t">Report<\/h1>/);
    assert.equal(frame.title, preview.path);
    assert.equal(root.querySelector('.file-preview-source'), null, 'the source is drawn when it shows');
  }
  for (const preview of [
    { kind: 'text', mime: 'text/plain', path: 'notes.txt' },
    { kind: 'text', path: 'page.html.txt' },
    { kind: 'text', path: 'site/index.html', name: 'notes.txt' },
    { kind: 'markdown', path: 'docs/guide.md' },
    null,
  ]) assert.equal(isHtmlPreview(preview), false, JSON.stringify(preview));

  const source = renderPreview({ kind: 'text', path: 'index.html', content: page, line: 2 });
  assert.equal(source.dataset.view, 'source');
  assert.deepEqual(pressed(source), [['rendered', 'false'], ['source', 'true']]);
  assert.equal(source.querySelector('iframe'), null, 'the page is drawn when it shows');
  const code = source.querySelector('code');
  assert.equal(code.dataset.language, 'xml');
  assert.equal(code.textContent, page);
  assert.equal(code.querySelector('h1, script'), null);
  assert.equal(window.bad, undefined);

  const partial = renderPreview({ kind: 'text', path: 'index.html', content: page, truncated: true });
  assert.equal(partial.className, 'file-preview-html', 'a cut-short page says so under its own switch');
  assert.equal(partial.children[1].dataset.viewerMessage, 'taskChat.viewer.truncated');
  assert.ok(partial.querySelector('iframe'));
});

// Every link, in <template> contents too.
const pageLinks = scope => [...scope.querySelectorAll('a, area'), ...[...scope.querySelectorAll('template')].flatMap(el => pageLinks(el.content))];

test('the rendered page keeps its markup but loads, refreshes and follows nothing', () => {
  assert.match(RENDERED_PAGE_POLICY, /^default-src 'none';/);
  assert.doesNotMatch(RENDERED_PAGE_POLICY, /'self'|https?:|\*|blob:|script-src|frame-src|connect-src/, 'no address, the app\'s included');
  const page = '\uFEFF<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">'
    + '<html lang="uk" dir="rtl"><head><base href="https://example.org/" target="_top">'
    + '<meta http-equiv=" Refresh " content="0;url=/api/project/tasks"><meta charset="utf-8">'
    + '<link rel="stylesheet" href="/styles.css"><link rel="dns-prefetch" href="//tracker.example">'
    + '<style>h1 { color: rebeccapurple }</style></head><body>'
    + '<h1>Привіт</h1><a href="/api/project/tasks">self</a><a href="#top" target="_self">top</a>'
    + '<map name="m"><area href="/api/x" target="named"></map><svg><a href="/api/svg"><text>s</text></a></svg>'
    + '<form action="/api/project/tasks" target="frame"><button>Go</button></form>'
    + '<iframe name="frame" src="/api/project/tasks" srcdoc="<a href=/api/inner>in</a>"></iframe>'
    + '<template><p><a href="/api/template" target="frame">t</a><template><a href="/api/nested">n</a></template></p></template>'
    + '<script>window.bad = 1</script></body></html>';
  const out = renderedPageSource(page);
  assert.match(out, /^<!DOCTYPE html><html /, 'a srcdoc document is never in quirks mode: the standard doctype');
  const doc = new DOMParser().parseFromString(out, 'text/html');
  const [policy, base] = doc.head.children;
  assert.equal(policy.tagName, 'META');
  assert.equal(policy.getAttribute('http-equiv'), 'Content-Security-Policy');
  assert.equal(policy.getAttribute('content'), RENDERED_PAGE_POLICY, 'the policy comes before anything that loads');
  assert.equal(base.tagName, 'BASE');
  assert.equal(base.getAttribute('target'), '_blank');
  assert.equal(base.hasAttribute('href'), false);
  assert.equal(doc.documentElement.getAttribute('lang'), 'uk');
  assert.equal(doc.documentElement.getAttribute('dir'), 'rtl');
  assert.equal(doc.documentElement.getAttribute('tabindex'), '0', 'Tab reaches a page with no link of its own');
  assert.match(doc.head.lastElementChild.textContent, /^:root:focus-visible\{/, 'the page draws its own focus ring, after its styles');
  assert.equal(doc.querySelector('h1').textContent, 'Привіт');
  assert.match(doc.querySelector('style').textContent, /rebeccapurple/);
  assert.equal(doc.querySelector('meta[charset]').getAttribute('charset'), 'utf-8');
  assert.equal(doc.querySelector('link'), null, 'no style sheet or resource hint');
  assert.deepEqual([...doc.querySelectorAll('meta[http-equiv]')].map(el => el.getAttribute('http-equiv')), ['Content-Security-Policy']);
  assert.equal(doc.querySelector('[srcdoc]'), null);
  assert.equal(doc.querySelector('iframe').getAttribute('src'), '/api/project/tasks', 'kept: the policy stops it');
  const links = pageLinks(doc);
  assert.equal(links.length, 6);
  assert.ok(links.every(el => el.getAttribute('target') === '_blank'), 'every link aims at a window the sandbox never opens');
  assert.deepEqual([...doc.querySelectorAll('[target]')].filter(el => !links.includes(el) && el !== base), []);
  assert.equal(doc.querySelectorAll('base')[1].getAttribute('href'), 'https://example.org/');
  assert.equal(window.bad, undefined);
  assert.match(renderedPageSource(''), /^<!DOCTYPE html><html tabindex="0"><head><meta http-equiv="Content-Security-Policy"/);
  const own = new DOMParser().parseFromString(renderedPageSource('<html tabindex="-1"><p>x</p>'), 'text/html');
  assert.equal(own.documentElement.getAttribute('tabindex'), '-1', 'a page\'s own tabindex stays');
});

test('the switch shows each view, keeps what it drew and reports only the user\'s picks', () => {
  const picks = [];
  const host = document.body.appendChild(document.createElement('section'));
  const root = host.appendChild(renderPreview({
    kind: 'text', path: 'index.html', content: '<p>One</p>\n<p>Two</p>\n', onViewChange: view => picks.push(view),
  }));
  const [rendered, source] = root.querySelectorAll('.file-preview-view');
  const frame = root.querySelector('iframe');
  source.click();
  assert.equal(root.dataset.view, 'source');
  assert.deepEqual(pressed(root), [['rendered', 'false'], ['source', 'true']]);
  const pre = root.querySelector('.file-preview-source');
  assert.equal(pre.querySelector('code').textContent, '<p>One</p>\n<p>Two</p>\n');
  source.click();
  assert.deepEqual(picks, ['source'], 'the view in force is no pick');
  rendered.click();
  assert.equal(root.dataset.view, 'rendered');
  assert.deepEqual(picks, ['source', 'rendered']);
  assert.equal(root.querySelector('iframe') === frame, true, 'the page is kept');
  assert.equal(root.querySelector('.file-preview-source') === pre, true, 'the source is kept');
  assert.equal(root.querySelectorAll('iframe, .file-preview-source').length, 2);

  assert.equal(showPreviewView(host, 'source'), true, 'a link switches the panel\'s preview');
  assert.equal(root.dataset.view, 'source');
  assert.equal(showPreviewView(root, 'rendered'), true);
  assert.equal(root.dataset.view, 'rendered');
  assert.deepEqual(picks, ['source', 'rendered'], 'a link\'s switch is not reported');
  assert.equal(showPreviewView(document.createElement('section'), 'source'), false);
  assert.equal(showPreviewView(renderPreview({ kind: 'text', path: 'a.txt', content: 'x' }), 'source'), false);
  assert.equal(showPreviewView(null, 'source'), false);
  host.remove();
});

test('the switch is labelled in every language and follows a language switch while its tab is open', () => {
  for (const [locale, strings] of Object.entries(LOCALES)) {
    setLocale(locale);
    const root = renderPreview({ kind: 'text', path: 'index.html', content: '<p>x</p>' });
    assert.equal(root.querySelector('[role="group"]').getAttribute('aria-label'), strings['taskChat.viewer.html.views'], locale);
    assert.deepEqual([...root.querySelectorAll('.file-preview-view')].map(btn => btn.textContent),
      [strings['taskChat.viewer.html.rendered'], strings['taskChat.viewer.html.source']], locale);
    const note = root.querySelector('.file-preview-html-note');
    assert.equal(note.textContent, strings['taskChat.viewer.html.sandboxed'], locale);
    assert.equal(note.title, strings['taskChat.viewer.html.sandboxed'], 'a note cut short keeps its whole text');
    assert.equal(root.querySelector('iframe').getAttribute('aria-describedby'), note.querySelector('[id]').id, 'the page is described by it');
  }
  setLocale('en');
  const controller = new AbortController();
  const open = document.body.appendChild(renderPreview({ kind: 'text', path: 'index.html', content: '<p>x</p>', signal: controller.signal }));
  const labels = () => [...open.querySelectorAll('.file-preview-view')].map(btn => btn.textContent).join(' / ');
  setLocale('uk');
  document.dispatchEvent(new window.Event('tiptask:reload'));
  assert.equal(labels(), `${LOCALES.uk['taskChat.viewer.html.rendered']} / ${LOCALES.uk['taskChat.viewer.html.source']}`);
  assert.equal(open.querySelector('.file-preview-html-note').textContent, LOCALES.uk['taskChat.viewer.html.sandboxed']);
  controller.abort();
  setLocale('es');
  document.dispatchEvent(new window.Event('tiptask:reload'));
  assert.equal(labels(), `${LOCALES.uk['taskChat.viewer.html.rendered']} / ${LOCALES.uk['taskChat.viewer.html.source']}`, 'a closed tab no longer listens');
  open.remove();
});
