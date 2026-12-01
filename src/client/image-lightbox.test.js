// (TPT9433) The app's image preview (image-lightbox.js), shared by the images in read-only text
// (the Task Edit description and comments) and the image tiles of the attachment strip: a dialog
// layer that takes the focus, closes on Escape or a click without letting the key reach a host's
// own Escape, gives the focus back, opens one at a time, and says so when its image cannot load.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, after, afterEach } from 'node:test';
import { Window } from 'happy-dom';

const window = new Window({ url: 'http://localhost:4455/' });
for (const key of [
  'document', 'location', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'HTMLElement', 'Node',
  'MutationObserver', 'getComputedStyle', 'localStorage', 'sessionStorage',
]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true });
for (const key of ['window', 'self']) Object.defineProperty(globalThis, key, { value: window, configurable: true });
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });

const { openImageLightbox, closeImageLightbox, isImageLightboxOpen } = await import('./image-lightbox.js');
const { setLocale } = await import('./i18n.js');

after(async () => { await window.happyDOM.abort(); });
afterEach(() => {
  closeImageLightbox();
  setLocale('en');
  document.body.innerHTML = '';
});

const overlay = () => document.querySelector('.img-lightbox-overlay');
const key = (target, name) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};
function opener() {
  const button = document.createElement('button');
  button.textContent = 'open';
  document.body.appendChild(button);
  button.focus();
  return button;
}

test('the image opens full size in a dialog that takes the focus; Escape closes it and gives the focus back', () => {
  const button = opener();
  let hostEscapes = 0;
  const host = (e) => { if (e.key === 'Escape') hostEscapes++; };
  document.addEventListener('keydown', host);
  try {
    assert.equal(openImageLightbox('/api/images/2/9', { alt: 'diagram.png' }), true);
    assert.equal(isImageLightboxOpen(), true);
    const dialog = overlay();
    assert.equal(dialog.parentElement === document.body, true, 'a <body> layer');
    assert.equal(dialog.getAttribute('role'), 'dialog');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(dialog.getAttribute('aria-label'), 'Image preview');
    const img = dialog.querySelector('img.img-lightbox-img');
    assert.equal(img.getAttribute('src'), '/api/images/2/9');
    assert.equal(img.alt, 'diagram.png');
    assert.equal(dialog.querySelector('.img-lightbox-error').hidden, true, 'no message while the image is fine');
    assert.equal(document.activeElement === dialog, true, 'the preview holds the focus');
    assert.equal(button.inert, true, 'the page behind it is inert');

    const escape = key(dialog, 'Escape');
    assert.equal(escape.defaultPrevented, true);
    assert.equal(hostEscapes, 0, 'a host\'s own Escape never sees the key');
    assert.equal(overlay() === null, true);
    assert.equal(isImageLightboxOpen(), false);
    assert.equal(button.inert, false);
    assert.equal(document.activeElement === button, true, 'back where the focus was');
  } finally {
    document.removeEventListener('keydown', host);
  }
});

test('a click anywhere closes it; the focus goes to `returnFocus` when the caller names it', () => {
  opener();
  const tile = document.createElement('button');
  document.body.appendChild(tile);
  let asked = 0;
  openImageLightbox('/api/images/2/9', { returnFocus: () => { asked++; return tile; } });
  assert.equal(overlay().querySelector('img').alt, 'Image preview', 'an unnamed image is the preview');
  overlay().querySelector('img').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(overlay() === null, true, 'a click on the image closes it too');
  assert.equal(asked, 1, 'read when it closes');
  assert.equal(document.activeElement === tile, true);
});

test('one at a time, and nothing without an image', () => {
  opener();
  assert.equal(openImageLightbox(''), false);
  assert.equal(overlay() === null, true);
  assert.equal(openImageLightbox('/api/images/2/1'), true);
  assert.equal(openImageLightbox('/api/images/2/2'), false, 'a second preview does not stack');
  assert.equal(document.querySelectorAll('.img-lightbox-overlay').length, 1);
  assert.equal(overlay().querySelector('img').getAttribute('src'), '/api/images/2/1');
  key(overlay(), 'Escape');
  assert.equal(openImageLightbox('/api/images/2/2'), true, 'and another once it closed');
});

test('it is open before it takes the focus: a field that closes on blur can tell', () => {
  const field = document.createElement('textarea');
  document.body.appendChild(field);
  field.focus();
  const seen = [];
  field.addEventListener('blur', () => seen.push(isImageLightboxOpen()));
  openImageLightbox('/api/images/2/9');
  assert.deepEqual(seen, [true]);
});

test('an image that cannot load leaves a message instead of an empty backdrop, in the project language', () => {
  setLocale('uk');
  opener();
  openImageLightbox('/api/images/2/404');
  const dialog = overlay();
  assert.equal(dialog.getAttribute('aria-label'), 'Перегляд зображення');
  const message = dialog.querySelector('.img-lightbox-error');
  assert.equal(message.getAttribute('role'), 'status');
  dialog.querySelector('img').dispatchEvent(new Event('error'));
  assert.equal(dialog.classList.contains('img-lightbox-overlay--broken'), true);
  assert.equal(message.hidden, false);
  assert.equal(message.textContent, 'Не вдалося завантажити зображення');
  dialog.querySelector('img').dispatchEvent(new Event('load'));
  assert.equal(dialog.classList.contains('img-lightbox-overlay--broken'), false);
  assert.equal(message.hidden, true);
});

// Every surface a preview opens from sits below it: the Task Edit modal (3000), the task chat
// window (3100), and a Task Edit modal opened over that window (3150); the Task Edit modal's own
// dropdowns (3200) stay above it.
test('styles.css: the preview paints above every surface it opens from', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const z = (re, what) => {
    const m = re.exec(css);
    assert.ok(m, `rule found: ${what}`);
    return Number(m[1]);
  };
  const preview = z(/(?:^|\n)\s*\.img-lightbox-overlay \{[^}]*?z-index: (\d+)/, '.img-lightbox-overlay');
  const previewOverChat = z(/body\.task-chat-open \.img-lightbox-overlay \{ z-index: (\d+); \}/, 'body.task-chat-open .img-lightbox-overlay');
  const edit = z(/(?:^|\n)\s*\.task-edit-overlay \{[^}]*?z-index: (\d+)/, '.task-edit-overlay');
  const chat = z(/(?:^|\n)\s*\.task-chat-modal \{[^}]*?z-index: (\d+)/, '.task-chat-modal');
  const editOverChat = z(/body\.task-chat-open \.task-edit-overlay \{ z-index: (\d+); \}/, 'body.task-chat-open .task-edit-overlay');
  assert.ok(preview > edit, `above the Task Edit modal (${preview} > ${edit})`);
  assert.ok(preview >= chat, `level with the chat window, and later in <body> (${preview} >= ${chat})`);
  assert.ok(previewOverChat > editOverChat, `above a Task Edit modal over the chat (${previewOverChat} > ${editOverChat})`);
  assert.ok(previewOverChat < 3200, 'below the modal\'s own dropdowns');
  // The overlay is the dialog itself, not a control: no focus ring around the window.
  assert.match(css, /\.img-lightbox-overlay:focus \{ outline: none; \}/);
  assert.match(css, /\.img-lightbox-overlay--broken \.img-lightbox-img \{ display: none; \}/);
});
