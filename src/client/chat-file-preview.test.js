// (TPT9605) A chat file link opens by its stored file name: attachments are read for their
// Content-Disposition name, which picks the Markdown view and the source grammar.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { marked } from 'marked';

const dom = new JSDOM('<main></main>', { url: 'http://localhost/?projectPath=fixture' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location, marked });
const { dispositionFilename } = await import('./file-attach.js');
const { openChatFileLink } = await import('./chat-file-preview.js');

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
