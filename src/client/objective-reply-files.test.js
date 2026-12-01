import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import { Marked } from 'marked';

test('Objective reply files stay inside Create across streaming, restoration and repaints', async (t) => {
  const { window } = new JSDOM('<main id="app"></main>', {
    url: 'http://localhost/?projectPath=fixture', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => window.close());
  const { document } = window;
  window.marked = new Marked();
  window.HTMLCanvasElement.prototype.getContext = () => null;
  window.AbortSignal.timeout = AbortSignal.timeout;
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  const reads = [];
  const checkout = '/api/project/file-preview?path=reports%2Fbrief.pdf';
  const upload = '/api/files/2/7';
  const revision = '/api/projects/2/files/artifacts/9/revisions/3/content';
  window.fetch = async (url, options) => {
    if ([checkout, upload, revision, '/api/images/2/1', '/api/project/file-preview?path=missing.txt'].includes(url)) {
      reads.push({ url, options });
      if (url === checkout) return Response.json({ kind: 'pdf', content: btoa('%PDF') });
      if (url === upload) return new Response('%PDF', { headers: { 'Content-Type': 'application/pdf' } });
      if (url === revision) return new Response('# Revision three', { headers: { 'X-Tipatask-Preview-Type': 'text/markdown' } });
      if (url.includes('/images/')) return new Response('image', { headers: { 'Content-Type': 'image/png' } });
      return new Response(null, { status: 404 });
    }
    return Response.json({});
  };
  window.URL.createObjectURL = () => 'blob:http://localhost/fixture';
  window.URL.revokeObjectURL = () => {};
  const bundled = buildSync({
    stdin: {
      contents: `export * as chat from './chat-ui.js'; export * as modal from './objective-modal.js';
        export {default as state} from './state.js'; export {setLocale} from './i18n.js';`,
      resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    },
    bundle: true, format: 'iife', globalName: 'fixture', loader: { '.css': 'empty' }, write: false,
  });
  window.eval(bundled.outputFiles[0].text);
  const { chat, modal, state, setLocale } = window.fixture;
  setLocale('uk');
  state.activeTab = 'objective';
  state.activeTabId = 'one';
  const reply = { role: 'assistant', content: '', streaming: true };
  state.chatState = { taskId: 'one', messages: [reply] };
  const body = modal.openObjectiveModal().body;
  const repaint = () => {
    modal.renderObjectiveModalBody(body, chat.renderObjectiveContent());
    chat.attachChatHandlers();
  };
  repaint();
  const external = 'https://example.org/brief.pdf';
  reply.content = '[Project](reports/brief.pdf) [Upload](https://api.example/api/projects/2/files/7) '
    + '[Revision](https://api.example' + revision + ') [Image](/api/projects/2/images/1) '
    + '[Missing](missing.txt) [Website](' + external + ')';
  chat.updateStreamingBubble();
  const click = (href, scope = '.chat-stream-text') => {
    const link = body.querySelector(scope + ' a[href="' + href + '"]');
    assert.ok(link, href);
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    (link.lastElementChild || link).dispatchEvent(event);
    return event.defaultPrevented;
  };
  const panel = () => body.querySelector('.preview-drawer-panel:not([hidden])');
  const settle = () => new Promise(resolve => setImmediate(resolve));
  assert.ok(click('reports/brief.pdf'));
  await settle();
  const pdf = panel().querySelector('iframe');
  assert.equal(pdf?.title, 'reports/brief.pdf');
  assert.match(pdf.src, /^blob:/);

  // A restored reply and its proposal description share the delegate; the open PDF survives.
  state.chatState.messages = [{ ...reply, streaming: false, cards: [{ type: 'new', task: {
    title: 'Brief', description: reply.content,
  } }] }];
  repaint();
  assert.equal(panel().querySelector('iframe'), pdf);
  assert.ok(click(upload, '.preview-desc'));
  await settle();
  assert.equal(panel().querySelector('iframe')?.title, 'Upload');
  assert.ok(click(revision));
  await settle();
  assert.equal(panel().querySelector('h1')?.textContent, 'Revision three');
  assert.ok(click('/api/images/2/1'));
  await settle();
  assert.equal(panel().querySelector('img')?.alt, 'Image');
  assert.ok(click('missing.txt'));
  await settle();
  assert.equal(panel().textContent, 'Файл не знайдено.');
  assert.ok(click('reports/brief.pdf'));
  assert.equal(panel().querySelector('iframe'), pdf);
  assert.deepEqual(reads.map(r => r.url), [checkout, upload, revision, '/api/images/2/1', '/api/project/file-preview?path=missing.txt']);
  assert.ok(reads.every(r => r.options.headers['x-tipatask-project'] === 'fixture'));

  // Observe the browser handoff at document level and suppress navigation in this DOM fixture.
  let webHref;
  document.addEventListener('click', e => { webHref = e.target.closest('a').href; e.preventDefault(); }, { once: true });
  click(external);
  assert.equal(webHref, external);
  assert.equal(body.querySelectorAll('.preview-drawer-tab').length, 5);
  state.chatState = { taskId: 'two', messages: [reply] };
  repaint();
  assert.equal(body.querySelector('.preview-drawer'), null);
  assert.ok(reads.every(r => r.options.signal.aborted));
  modal.closeObjectiveModal();
});
