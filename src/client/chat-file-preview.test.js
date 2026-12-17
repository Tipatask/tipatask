// (TPT9605) A chat file link opens by its stored file name: attachments are read for their
// Content-Disposition name, which picks the Markdown view and the source grammar.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';

const dom = new JSDOM('<main></main>', { url: 'http://localhost/?projectPath=fixture' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location, DOMParser: dom.window.DOMParser, marked });
const { dispositionFilename } = await import('./file-attach.js');
const { openChatFileLink, highlightFileLines, scrollToFileLine, MARK_CONTEXT_LINES } = await import('./chat-file-preview.js');

// Resolves once the panel shows its preview: anything but the loading message.
function previewShown(panel) {
  return new Promise(resolve => {
    const observer = new window.MutationObserver(() => {
      const shown = panel.firstElementChild;
      if (!shown || shown.dataset.viewerMessage === 'taskChat.viewer.loading') return;
      observer.disconnect();
      resolve();
    });
    observer.observe(panel, { childList: true });
  });
}

test('dispositionFilename() reads the stored name of a download', () => {
  assert.equal(dispositionFilename(`attachment; filename="notes.md"; filename*=UTF-8''release%20notes.md`), 'release notes.md');
  assert.equal(dispositionFilename(`attachment; filename*=utf-8''%D0%BF%D0%BB%D0%B0%D0%BD.md`), 'план.md');
  assert.equal(dispositionFilename('attachment; filename="a \\"quoted\\" name.php"'), 'a "quoted" name.php');
  assert.equal(dispositionFilename('attachment; filename=deploy.sh'), 'deploy.sh');
  assert.equal(dispositionFilename(`attachment; filename*=ISO-8859-1''caf%E9.txt; filename="cafe.txt"`), 'cafe.txt');
  assert.equal(dispositionFilename(`attachment; filename*=UTF-8''%E0%A4%A; filename="fallback.md"`), 'fallback.md');
  for (const header of [null, undefined, '', 'inline', 'attachment']) assert.equal(dispositionFilename(header), '', String(header));
});

test('a chat file link opens by its stored name: Markdown rendered, code coloured, the rest plain', { timeout: 10_000 }, async (t) => {
  const replies = {
    '/api/files/2/7': () => new Response('# Notes\n\nOne\ntwo\n', { headers: {
      'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="notes.md"; filename*=UTF-8''release%20notes.md`,
    } }),
    '/api/files/2/8': () => new Response('echo "$1"\n', { headers: {
      'Content-Type': 'application/octet-stream', 'X-Tipatask-Preview-Type': 'text/plain',
      'Content-Disposition': `attachment; filename*=UTF-8''deploy.sh`,
    } }),
    '/api/files/2/9': () => new Response('plain words\n', { headers: { 'Content-Type': 'text/plain' } }),
    '/api/project/file-preview?path=app%2FKernel.php': () => Response.json({
      kind: 'text', mime: 'text/plain', path: 'app/Kernel.php', content: '<?php\nclass Kernel {}\n',
    }),
  };
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { fetched.push(url); return replies[url](); };
  t.after(() => { globalThis.fetch = realFetch; });
  const open = async (href, text) => {
    const link = document.createElement('a');
    link.setAttribute('href', href);
    link.textContent = text;
    document.body.append(link);
    const panel = document.body.appendChild(document.createElement('section'));
    const tabs = [];
    const viewer = { open: tab => { tabs.push(tab); return { panel, signal: new AbortController().signal }; } };
    const shown = previewShown(panel);
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
    await shown;
    return { panel, tab: tabs[0] };
  };

  const notes = await open('/api/files/2/7', 'Release notes');
  assert.equal(notes.tab.title, 'Release notes', 'the tab keeps the link text');
  assert.equal(notes.panel.querySelector('article.task-chat-md h1').textContent, 'Notes');
  const deploy = await open('/api/files/2/8', 'Deploy script');
  assert.equal(deploy.panel.querySelector('code').dataset.language, 'bash');
  assert.ok(deploy.panel.querySelector('code .hljs-built_in, code .hljs-string'));
  const kernel = await open('app/Kernel.php', 'Kernel.php');
  assert.equal(kernel.tab.title, 'app/Kernel.php');
  assert.equal(kernel.panel.querySelector('code').dataset.language, 'php-template');
  assert.ok(kernel.panel.querySelector('code .hljs-keyword'));
  const unnamed = await open('/api/files/2/9', 'Plain notes');
  assert.equal(unnamed.panel.querySelector('code').dataset.language, undefined);
  assert.equal(unnamed.panel.querySelector('code').textContent, 'plain words\n');
  assert.deepEqual(fetched, ['/api/files/2/7', '/api/files/2/8', '/api/project/file-preview?path=app%2FKernel.php', '/api/files/2/9']);
});

// (TPT9607) Opening the first file grows the chat to the board area (preview-drawer.js): the file
// is fetched at once but drawn only when the viewer reports the move settled, so a large file —
// parsed, coloured and laid out in one go — never stalls the move midway. A tab closed while it
// waits is never drawn into.
test('(TPT9607) a file opened by the move is drawn once the move settles', { timeout: 10_000 }, async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ kind: 'text', mime: 'text/plain', path: 'notes/a.txt', content: 'alpha\n' });
  t.after(() => { globalThis.fetch = realFetch; });
  const until = async (done) => { for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setImmediate(resolve)); };
  const loading = panel => panel.firstElementChild?.dataset.viewerMessage === 'taskChat.viewer.loading';
  const start = () => {
    const link = document.body.appendChild(document.createElement('a'));
    link.setAttribute('href', 'notes/a.txt');
    link.textContent = 'a.txt';
    const panel = document.body.appendChild(document.createElement('section'));
    const lifetime = new AbortController();
    let release;
    const moving = new Promise(resolve => { release = resolve; });
    const viewer = { waits: 0, open: () => ({ panel, signal: lifetime.signal }), settled() { this.waits++; return moving; } };
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
    return { panel, viewer, release, lifetime };
  };

  const one = start();
  await until(() => one.viewer.waits === 1);
  assert.equal(one.viewer.waits, 1, 'fetched, then it waits for the move');
  assert.equal(loading(one.panel), true, 'still loading while the chat moves');
  const shown = previewShown(one.panel);
  one.release();
  await shown;
  assert.equal(one.panel.querySelector('code').textContent, 'alpha\n', 'drawn once it settled');

  const two = start();
  await until(() => two.viewer.waits === 1);
  two.lifetime.abort(); // its tab closed while the chat was still moving
  two.release();
  await until(() => false);
  assert.equal(loading(two.panel), true, 'nothing drawn into a closed tab');
});

// (TPT9670) A link's line anchor (`#L3-L5`, `#L7`) marks those lines of the source: one band, a
// child of the source, in place of the tab's earlier mark. It stays after the scroll and after a
// switch back to the tab; the next link to the tab marks its own lines, or clears the mark when it
// has none. While the file still loads, the latest link's lines win.
test('(TPT9670) the lines a link cites are marked; the next link to the tab replaces or clears the mark', { timeout: 10_000 }, async (t) => {
  const twelve = Array.from({ length: 12 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
  let releaseLate;
  const late = new Promise(resolve => { releaseLate = resolve; });
  const replies = {
    'src/app.js': () => Response.json({ kind: 'text', mime: 'text/plain', path: 'src/app.js', content: twelve }),
    'src/late.js': async () => { await late; return Response.json({ kind: 'text', mime: 'text/plain', path: 'src/late.js', content: twelve }); },
    'docs/guide.md': () => Response.json({ kind: 'markdown', mime: 'text/markdown', path: 'docs/guide.md', content: '# Guide\n\nOne\n\nTwo\n' }),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => replies[decodeURIComponent(url.split('?path=')[1])]();
  const realComputed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ lineHeight: '20px' });
  t.after(() => { globalThis.fetch = realFetch; globalThis.getComputedStyle = realComputed; });

  const panels = new Map(); // one drawer tab per file
  const panelFor = id => {
    if (!panels.has(id)) panels.set(id, document.body.appendChild(document.createElement('section')));
    return panels.get(id);
  };
  const viewer = { open: ({ id }) => ({ panel: panelFor(id), signal: new AbortController().signal }) };
  const click = href => {
    const link = document.body.appendChild(document.createElement('a'));
    link.setAttribute('href', href);
    link.textContent = href;
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
  };
  const marks = panel => [...panel.querySelectorAll('.file-preview-line-mark')].map(mark => [mark.dataset.start, mark.dataset.end]);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

  const app = panelFor('src/app.js');
  let shown = previewShown(app);
  click('src/app.js#L3-L5');
  await shown;
  const source = app.querySelector('pre.file-preview-source');
  assert.equal(source.dataset.lines, '12', 'the source counts its lines');
  assert.deepEqual(marks(app), [['3', '5']]);
  const mark = app.querySelector('.file-preview-line-mark');
  assert.equal(source.firstElementChild === mark, true, 'the band is a child of the source, behind its lines');
  assert.equal(mark.getAttribute('aria-hidden'), 'true');
  assert.equal(mark.style.getPropertyValue('--file-preview-mark-start'), '3');
  assert.equal(mark.style.getPropertyValue('--file-preview-mark-lines'), '3');

  scrollToFileLine(app); // the tab shown again: nothing left to scroll to
  assert.deepEqual(marks(app), [['3', '5']], 'the mark stays after the scroll');
  click('src/app.js#L7');
  assert.deepEqual(marks(app), [['7', '7']], 'the next link replaces the mark');
  click('src/app.js#L10-L99');
  assert.deepEqual(marks(app), [['10', '12']], 'a range past the end stops at the last line');
  click('src/app.js#L40');
  assert.deepEqual(marks(app), [], 'a line past the end marks nothing');
  click('src/app.js#L2-4');
  assert.deepEqual(marks(app), [['2', '4']]);
  click('src/app.js');
  assert.deepEqual(marks(app), [], 'a link with no lines clears the mark');

  const slow = panelFor('src/late.js');
  shown = previewShown(slow);
  click('src/late.js#L2');
  click('src/late.js#L4-L6');
  releaseLate();
  await shown;
  assert.deepEqual(marks(slow), [['4', '6']], 'the latest link wins while the file loads');

  // Markdown: lines show the source, marked; no lines show the document, unmarked.
  const guide = panelFor('docs/guide.md');
  shown = previewShown(guide);
  click('docs/guide.md#L3-L5');
  await shown;
  assert.deepEqual(marks(guide), [['3', '5']]);
  click('docs/guide.md');
  await settle();
  assert.ok(guide.querySelector('article.task-chat-md h1'), 'the document again');
  assert.deepEqual(marks(guide), []);
  click('docs/guide.md#L1');
  await settle();
  assert.deepEqual(marks(guide), [['1', '1']]);
  assert.equal(document.querySelectorAll('.file-preview-line-mark').length, 2, 'one mark per tab');
});

test('(TPT9670) highlightFileLines() marks only a numbered source; the scroll puts the band a few lines down', { timeout: 10_000 }, async (t) => {
  assert.equal(highlightFileLines(null, 3), null);
  const loose = document.body.appendChild(document.createElement('section'));
  const image = loose.appendChild(document.createElement('img'));
  assert.equal(highlightFileLines(loose, 3), null, 'nothing to mark in an image');
  assert.equal(loose.firstElementChild === image, true);
  const pre = loose.appendChild(document.createElement('pre'));
  pre.className = 'file-preview-source';
  pre.dataset.lines = '40';
  for (const [line, endLine] of [[0, 4], [-2, 4], [1.5, 4], ['3', 4], [41, 41], [null, null]]) {
    assert.equal(highlightFileLines(loose, line, endLine), null, `${line}-${endLine}`);
  }
  assert.equal(highlightFileLines(loose, 9).dataset.end, '9', 'one line with no end');
  assert.equal(highlightFileLines(loose, 9, 4).dataset.end, '9', 'an end before the start marks the start line');
  highlightFileLines(loose, 20, 24);
  assert.equal(loose.querySelectorAll('.file-preview-line-mark').length, 1, 'one mark at a time');
  highlightFileLines(loose, null);
  assert.equal(loose.querySelectorAll('.file-preview-line-mark').length, 0, 'no line clears it');

  // The scroll reads the band's own box. Here the computed line height says 20px while each line
  // box takes 20.39px, as in Chrome: a line count times the computed height would land short.
  const forty = Array.from({ length: 40 }, (_, i) => `x${i + 1}`).join('\n');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ kind: 'text', mime: 'text/plain', path: 'src/long.txt', content: forty });
  const realComputed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ lineHeight: '20px' });
  const realRect = window.Element.prototype.getBoundingClientRect;
  const panel = document.body.appendChild(document.createElement('section'));
  const PITCH = 20.39;
  window.Element.prototype.getBoundingClientRect = function () {
    if (this === panel) return { top: 50 };
    if (this.classList.contains('file-preview-source')) return { top: 66 - panel.scrollTop };
    if (this.classList.contains('file-preview-line-mark')) return { top: 66 + (Number(this.dataset.start) - 1) * PITCH - panel.scrollTop };
    return { top: 0 };
  };
  t.after(() => { globalThis.fetch = realFetch; globalThis.getComputedStyle = realComputed; window.Element.prototype.getBoundingClientRect = realRect; });
  const viewer = { open: () => ({ panel, signal: new AbortController().signal }) };
  const click = href => {
    const link = document.body.appendChild(document.createElement('a'));
    link.setAttribute('href', href);
    link.textContent = href;
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
  };
  const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, `${message}: ${actual} vs ${expected}`);
  const shown = previewShown(panel);
  click('src/long.txt#L20-L24');
  await shown;
  near(panel.scrollTop, 16 + 19 * PITCH - MARK_CONTEXT_LINES * 20, 'the band sits three lines below the top');
  click('src/long.txt#L2');
  assert.equal(panel.scrollTop, 0, 'a band near the top scrolls to the top');
  click('src/long.txt#L50');
  near(panel.scrollTop, 16 + 49 * 20, 'a line past the end has no band: the browser stops at the end of the file');
  assert.equal(panel.querySelectorAll('.file-preview-line-mark').length, 0);
});

// (TPT9671) An HTML file opens on its page; a link with lines opens its source with those lines
// marked. In an open tab a link switches the view in place, and the user's own switch to the
// source brings back the lines the last link cited.
test('(TPT9671) HTML links open the page or the marked source, and switch an open tab in place', { timeout: 10_000 }, async (t) => {
  const page = Array.from({ length: 12 }, (_, i) => `<p>Line ${i + 1}</p>`).join('\n');
  const replies = {
    'site/index.html': () => Response.json({ kind: 'text', mime: 'text/plain', path: 'site/index.html', content: page }),
    'site/about.html': () => Response.json({ kind: 'text', mime: 'text/plain', path: 'site/about.html', content: page }),
    '/api/files/2/10': () => new Response(page, { headers: {
      'Content-Type': 'application/octet-stream', 'X-Tipatask-Preview-Type': 'text/html',
      'Content-Disposition': 'attachment; filename="Report export"',
    } }),
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (url.startsWith('/api/files/') ? replies[url]() : replies[decodeURIComponent(url.split('?path=')[1])]());
  const realComputed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ lineHeight: '20px' });
  t.after(() => { globalThis.fetch = realFetch; globalThis.getComputedStyle = realComputed; });

  const panels = new Map();
  const panelFor = id => {
    if (!panels.has(id)) panels.set(id, document.body.appendChild(document.createElement('section')));
    return panels.get(id);
  };
  const viewer = { open: ({ id }) => ({ panel: panelFor(id), signal: new AbortController().signal }) };
  const click = href => {
    const link = document.body.appendChild(document.createElement('a'));
    link.setAttribute('href', href);
    link.textContent = href;
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
  };
  const marks = panel => [...panel.querySelectorAll('.file-preview-line-mark')].map(mark => [mark.dataset.start, mark.dataset.end]);
  const pick = (panel, view) => panel.querySelector(`.file-preview-view[data-view="${view}"]`).click();

  const site = panelFor('site/index.html');
  let shown = previewShown(site);
  click('site/index.html');
  await shown;
  const html = site.querySelector('.file-preview-html');
  assert.equal(html.dataset.view, 'rendered', 'a link with no lines opens the page');
  assert.equal(site.querySelector('iframe.file-preview-html-frame').getAttribute('sandbox'), '');
  assert.deepEqual(marks(site), []);

  click('site/index.html#L3-L5');
  assert.equal(html.dataset.view, 'source', 'a link with lines moves the open page to its source');
  assert.equal(site.querySelector('.file-preview-html') === html, true, 'in place: the tab is not drawn again');
  assert.deepEqual(marks(site), [['3', '5']]);
  click('site/index.html#L8');
  assert.deepEqual(marks(site), [['8', '8']], 'the next link replaces the mark');
  click('site/index.html');
  assert.equal(html.dataset.view, 'rendered', 'a link with no lines goes back to the page');
  assert.deepEqual(marks(site), [], 'and clears the mark');

  click('site/index.html#L2-L4');
  pick(site, 'rendered');
  assert.equal(html.dataset.view, 'rendered');
  pick(site, 'source');
  assert.equal(html.dataset.view, 'source');
  assert.deepEqual(marks(site), [['2', '4']], 'the user\'s Source shows the lines the last link cited');
  assert.equal(site.querySelectorAll('.file-preview-source').length, 1, 'one source, kept');

  // A first link with lines opens on the source, marked.
  const about = panelFor('site/about.html');
  shown = previewShown(about);
  click('site/about.html#L6');
  await shown;
  assert.equal(about.querySelector('.file-preview-html').dataset.view, 'source');
  assert.equal(about.querySelector('iframe'), null, 'the page is drawn when it shows');
  assert.deepEqual(marks(about), [['6', '6']]);
  pick(about, 'rendered');
  assert.ok(about.querySelector('iframe'));
  click('site/about.html');
  assert.equal(about.querySelector('.file-preview-html').dataset.view, 'rendered');
  pick(about, 'source');
  assert.deepEqual(marks(about), [], 'no lines cited since: the source shows unmarked');

  // An attachment served as HTML opens on its page too, whatever its stored name.
  const upload = panelFor('/api/files/2/10');
  shown = previewShown(upload);
  click('/api/files/2/10');
  await shown;
  assert.equal(upload.querySelector('.file-preview-html').dataset.view, 'rendered');
  assert.match(upload.querySelector('iframe').getAttribute('srcdoc'), /<p>Line 12<\/p>/);
});

test('(TPT9671) a link scrolls an HTML source clear of its bar; the user\'s switch keeps the source where it was', { timeout: 10_000 }, async (t) => {
  const forty = Array.from({ length: 40 }, (_, i) => `<p>${i + 1}</p>`).join('\n');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ kind: 'text', mime: 'text/plain', path: 'site/long.html', content: forty });
  const realComputed = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ lineHeight: '20px' });
  const realRect = window.Element.prototype.getBoundingClientRect;
  const panel = document.body.appendChild(document.createElement('section'));
  const PITCH = 20.39;
  const BAR = 44; // the bar sticks to the panel's top edge and covers this much of it
  window.Element.prototype.getBoundingClientRect = function () {
    if (this === panel) return { top: 50, height: 400 };
    if (this.classList.contains('file-preview-html-bar')) return { top: 50, height: BAR };
    if (this.classList.contains('file-preview-source')) return { top: 50 + BAR - panel.scrollTop };
    if (this.classList.contains('file-preview-line-mark')) return { top: 50 + BAR + (Number(this.dataset.start) - 1) * PITCH - panel.scrollTop };
    return { top: 0, height: 0 };
  };
  t.after(() => { globalThis.fetch = realFetch; globalThis.getComputedStyle = realComputed; window.Element.prototype.getBoundingClientRect = realRect; });
  const viewer = { open: () => ({ panel, signal: new AbortController().signal }) };
  const click = href => {
    const link = document.body.appendChild(document.createElement('a'));
    link.setAttribute('href', href);
    link.textContent = href;
    assert.equal(openChatFileLink(new window.MouseEvent('click', { cancelable: true }), link, viewer), true);
  };
  const near = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 0.01, `${message}: ${actual} vs ${expected}`);
  const shown = previewShown(panel);
  click('site/long.html#L20-L24');
  await shown;
  const placed = BAR + 19 * PITCH - BAR - MARK_CONTEXT_LINES * 20;
  near(panel.scrollTop, placed, 'the band sits three lines below the bar');
  panel.querySelector('.file-preview-view[data-view="rendered"]').click();
  panel.scrollTop = 0; // the page fills the panel: nothing to scroll
  panel.querySelector('.file-preview-view[data-view="source"]').click();
  near(panel.scrollTop, placed, 'back on the source, where the user left it');
  click('site/long.html#L2');
  assert.equal(panel.scrollTop, 0, 'a band near the top scrolls to the top');
});
