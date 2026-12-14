// (TPT9615) Runs the real Task Edit modal in a DOM process isolated from node:test globals, and
// checks how the side-by-side compare view measures each description's own height for its floor
// (--diff-desc-fit, which styles.css reads): after a render, after the CURRENT side switches to raw
// text, when an image in a description loads, and when a description's width changes, on the next
// frame and once for a burst of changes, never for a change of height alone. Stacked, while its
// editor stands in its place, and in the plain view, nothing is measured. happy-dom lays nothing
// out, so the layout is a stand-in: a stylesheet gives .modal-scroll-body the grid display of side
// by side or the flex display of stacked, and getBoundingClientRect() answers a description's own
// height while it stands out of its row's stretch under no floor, its stretched height otherwise.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import { marked } from 'marked';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'HTMLElement', 'HTMLImageElement', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent',
  'MutationObserver', 'localStorage', 'sessionStorage', 'getComputedStyle', 'CSS', 'Node', 'DOMParser',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
// The page loads `marked` globally; renderMarkdown() uses it.
Object.defineProperty(globalThis, 'marked', { value: marked, configurable: true, writable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
class TestIntersectionObserver { observe() {} unobserve() {} disconnect() {} }
globalThis.IntersectionObserver = TestIntersectionObserver;
window.IntersectionObserver = TestIntersectionObserver;

// Frames run only when the test says so: a measure the observer defers is seen to wait for one.
let frames = new Map();
let nextFrame = 1;
globalThis.requestAnimationFrame = callback => { frames.set(nextFrame, callback); return nextFrame++; };
globalThis.cancelAnimationFrame = handle => { frames.delete(handle); };
const runFrame = () => {
  const due = [...frames.values()];
  frames = new Map();
  for (const callback of due) callback(0);
  return due.length;
};

// A ResizeObserver the test drives: resize() delivers what a browser would for a changed box.
const observers = new Set();
class TestResizeObserver {
  constructor(callback) { this.callback = callback; this.targets = new Set(); observers.add(this); }
  observe(target) { this.targets.add(target); }
  unobserve(target) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); observers.delete(this); }
}
globalThis.ResizeObserver = TestResizeObserver;
const resize = (...changes) => {
  for (const observer of [...observers]) {
    const entries = changes.filter(([target]) => observer.targets.has(target))
      .map(([target, width, height = 120]) => ({ target, contentRect: { width, height } }));
    if (entries.length) observer.callback(entries, observer);
  }
};

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) { this.url = url; this.readyState = FakeWebSocket.OPEN; }
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() { this.readyState = FakeWebSocket.CLOSED; }
}
Object.defineProperty(globalThis, 'WebSocket', { value: FakeWebSocket, configurable: true, writable: true });

document.body.innerHTML = '<div id="task-edit-modal" hidden></div>';
const layout = document.createElement('style');
document.head.appendChild(layout);
const setLayout = display => { layout.textContent = `.modal-scroll-body { display: ${display}; }`; };
globalThis.fetch = async url => ({
  ok: true,
  json: async () => url === '/api/config'
    ? { AVAILABLE_AGENTS: ['claude', 'codex'] }
    : url === '/api/sessions' ? { sessions: [] } : {},
});

// The stand-in layout. A description's own height is what the test sets for its side; in its row
// it is stretched to STRETCHED. measured counts the measures, by side.
const STRETCHED = 300;
const own = { old: 0, new: 0 };
const measured = { old: 0, new: 0 };
const getBoundingClientRect = window.Element.prototype.getBoundingClientRect;
window.Element.prototype.getBoundingClientRect = function () {
  const side = this.matches('.modal-desc-display[data-diff-side]') ? this.dataset.diffSide : null;
  if (!side) return getBoundingClientRect.call(this);
  const free = this.style.alignSelf === 'start' && this.style.minHeight === '0px';
  if (free) measured[side] += 1;
  const height = free ? own[side] : STRETCHED;
  return { x: 0, y: 0, left: 0, top: 0, right: 320, bottom: height, width: 320, height };
};
// What the styles get: the measured height rounded up to Chrome's 1/64px layout unit.
const px = height => `${Math.ceil(height * 64) / 64}px`;

const root = fileURLToPath(new URL('../../', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tpt9615-side-floor-'));
const bundlePath = join(temporary, 'client.mjs');
let exitCode = 0;
try {
  const bundled = await build({
    stdin: {
      contents: `export * as board from './src/client/task-board.js';
        export { default as state } from './src/client/state.js';
        export { api } from './src/client/api-client.js';
        export { setLocale } from './src/client/i18n.js';`,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    loader: { '.css': 'empty' },
  });
  writeFileSync(bundlePath, bundled.outputFiles[0].contents);
  const { board, state, api, setLocale } = await import(pathToFileURL(bundlePath).href);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  const modal = () => document.getElementById('task-edit-modal');
  const task = (overrides = {}) => ({
    id: 'TPT1', title: 'Export invoices as PDF', description: 'Opening line.\n\nThe export breaks on long names.',
    status: 'pending', category: 'CODING', priority: 1, tags: [], dependencies: [], assignee: 1,
    agentAssignee: null, ...overrides,
  });
  state.currentUserId = 1;
  state.projectMembers = [{ id: 1, user_id: 1, name: 'Alice' }];
  api.tasks.get = async () => task();
  api.tasks.listAll = async () => [task()];
  api.tasks.update = async () => ({});
  api.members.list = async () => state.projectMembers;
  api.tasks.comments.list = async () => [];
  api.tasks.events.list = async () => ({ events: [], subscribed: true });
  setLocale('en');

  const click = el => {
    for (const type of ['mousedown', 'click']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
  };
  const description = side => modal().querySelector(`.modal-desc-display[data-diff-side="${side}"]`);
  const fit = side => description(side).style.getPropertyValue('--diff-desc-fit');
  const fits = () => [fit('old'), fit('new')];
  const counts = () => [measured.old, measured.new];
  const resetCounts = () => { measured.old = 0; measured.new = 0; };
  const openCompare = async () => {
    await board.openTaskEditModal('TPT1', {
      preloadedTask: task({ title: 'Export invoices as PDF and CSV', description: 'Opening line.\n\nThe export fails on long names.' }),
      compareTask: task(),
      onSavePreview: async () => {},
    });
    await settle();
  };

  // 1. Side by side: the render measures both descriptions out of their row's stretch, hands the
  // styles their own heights rounded up to 1/64px, and leaves no measuring style behind.
  setLayout('grid');
  own.old = 50.2;
  own.new = 70.01;
  await openCompare();
  assert.equal(getComputedStyle(modal().querySelector('.modal-scroll-body')).display, 'grid', 'the stand-in layout applies');
  assert.deepEqual(fits(), [px(50.2), px(70.01)]);
  assert.deepEqual(fits(), ['50.203125px', '70.015625px'], 'rounded up, never down');
  assert.ok(measured.old > 0 && measured.new > 0, 'both measured out of their stretch');
  for (const side of ['old', 'new']) {
    assert.equal(description(side).style.alignSelf, '', `${side}: no align-self left behind`);
    assert.equal(description(side).style.minHeight, '', `${side}: no min-height left behind`);
  }

  // 2. An image that loads in a description grows it: measured again at once.
  resetCounts();
  own.old = 205.27;
  const image = document.createElement('img');
  description('old').appendChild(image);
  image.dispatchEvent(new Event('load'));
  assert.deepEqual(fits(), [px(205.27), px(70.01)], 'the CURRENT description\'s new height');

  // 3. A width change measures again on the next frame, once for a burst; a height change alone,
  // or the width it had, measures nothing.
  resetCounts();
  own.old = 120;
  own.new = 90.5;
  resize([description('old'), 300], [description('new'), 300]);
  runFrame();
  resetCounts();
  resize([description('old'), 300, 80], [description('new'), 300, 60]);
  assert.equal(runFrame(), 0, 'a change of height alone waits for no frame');
  assert.deepEqual(counts(), [0, 0], 'and measures nothing');
  resize([description('old'), 280]);
  resize([description('new'), 280]);
  resize([description('old'), 260], [description('new'), 260]);
  assert.deepEqual(counts(), [0, 0], 'nothing is measured inside the observer callback');
  assert.equal(runFrame(), 1, 'one frame for the burst');
  assert.deepEqual(counts(), [1, 1], 'each description measured once');
  assert.deepEqual(fits(), [px(120), px(90.5)]);

  // 4. The description editor stands in for the PROPOSED description: switching the CURRENT side to
  // raw text measures it again, and the hidden PROPOSED one is left as it was.
  resetCounts();
  own.old = 44.4;
  click(modal().querySelector('.modal-edit-btn[data-edit-field="description"]'));
  assert.ok(modal().querySelector('.modal-desc-textarea'), 'the editor opened');
  assert.equal(description('new').style.display, 'none');
  assert.equal(description('old').classList.contains('diff-raw-mode'), true, 'the CURRENT side shows raw text');
  assert.deepEqual(counts(), [1, 0], 'only the CURRENT side measured');
  assert.deepEqual(fits(), [px(44.4), px(90.5)]);
  // A width change while the editor is open leaves the hidden description alone too.
  resetCounts();
  resize([description('old'), 240], [description('new'), 240]);
  runFrame();
  assert.deepEqual(counts(), [1, 0]);
  board.closeTaskEditModal(true);
  await settle();

  // 5. Closing ends the observer and drops a frame it asked for, also when the modal opens again
  // before that frame runs.
  await openCompare();
  resize([description('old'), 500], [description('new'), 500]);
  board.closeTaskEditModal(true);
  await settle();
  assert.equal(observers.size, 0, 'no observer left');
  await openCompare();
  resetCounts();
  runFrame();
  assert.deepEqual(counts(), [0, 0], 'the closed modal\'s frame measures nothing');
  board.closeTaskEditModal(true);
  await settle();

  // 6. Stacked, the styles' own floor needs no measure: none is taken, none handed over.
  setLayout('flex');
  resetCounts();
  await openCompare();
  assert.deepEqual(fits(), ['', '']);
  resize([description('old'), 400], [description('new'), 400]);
  runFrame();
  description('old').appendChild(document.createElement('img')).dispatchEvent(new Event('load'));
  assert.deepEqual(counts(), [0, 0], 'stacked measures nothing');
  assert.deepEqual(fits(), ['', '']);
  // Widened to side by side, the next width change measures them.
  setLayout('grid');
  resize([description('old'), 700], [description('new'), 700]);
  runFrame();
  assert.deepEqual(fits(), [px(44.4), px(90.5)]);
  board.closeTaskEditModal(true);
  await settle();

  // 7. The plain view has no compare descriptions: nothing measured, and its own observer still
  // watches its one description for the clamp.
  resetCounts();
  await board.openTaskEditModal('TPT1');
  await settle();
  const plain = modal().querySelector('.modal-scroll-body > .modal-desc-display');
  assert.ok(plain, 'the plain description');
  assert.equal(plain.style.getPropertyValue('--diff-desc-fit'), '');
  assert.equal([...observers].filter(observer => observer.targets.has(plain)).length, 1, 'one observer on the description');
  resize([plain, 300]);
  runFrame();
  assert.equal(plain.style.getPropertyValue('--diff-desc-fit'), '');
  assert.deepEqual(counts(), [0, 0]);
  board.closeTaskEditModal(true);
  await settle();

  console.log('TPT9615_SIDE_FLOOR_PASS');
} catch (err) {
  exitCode = 1;
  console.error(err);
} finally {
  rmSync(temporary, { recursive: true, force: true });
  await window.happyDOM.abort();
}
process.exit(exitCode);
