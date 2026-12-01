// ── Image lightbox ──
// The app's full-size view of one image: the image fitted into 90% of the window on a dark
// backdrop, a dialog-focus.js layer of its own. Opened from an image in read-only text (the Task
// Edit description and comments, C981) and from an image tile of the attachment strip under a text
// box (embed-menu.js, TPT9433). Escape or a click anywhere closes it, and the focus goes back to
// `returnFocus`. Its Escape listener runs in the document's capture phase and stops the key there,
// so a host's own Escape (the Task Edit modal, the task chat window, an open editor) never sees it.
// An image that cannot load leaves a message in its place rather than an empty backdrop.
import { t } from './i18n.js';
import { activateDialogFocus } from './dialog-focus.js';

const BROKEN_IMAGE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>';

let current = null;

/** Whether the lightbox is up. True before it takes the focus, so a blur it causes can tell. */
export function isImageLightboxOpen() {
  return !!current;
}

/** Closes the lightbox, if one is open. */
export function closeImageLightbox() {
  current?.close();
}

/**
 * Shows `src` full size. `alt` names the image. `returnFocus` is where the focus goes when it
 * closes — an element, or a function read at that moment; by default the element focused when it
 * opened. One at a time: false, and nothing opens, while one is already up or without a `src`.
 */
export function openImageLightbox(src, { alt = '', returnFocus } = {}) {
  if (current || !src) return false;
  const overlay = document.createElement('div');
  overlay.className = 'img-lightbox-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', t('modal.imagePreview'));
  overlay.tabIndex = -1;
  const img = document.createElement('img');
  img.className = 'img-lightbox-img';
  img.alt = alt || t('modal.imagePreview');
  const failed = document.createElement('p');
  failed.className = 'img-lightbox-error';
  failed.setAttribute('role', 'status');
  failed.hidden = true;
  failed.innerHTML = BROKEN_IMAGE_SVG;
  const failedText = document.createElement('span');
  failedText.textContent = t('modal.imagePreviewFailed');
  failed.appendChild(failedText);
  img.addEventListener('load', () => {
    overlay.classList.remove('img-lightbox-overlay--broken');
    failed.hidden = true;
  });
  img.addEventListener('error', () => {
    overlay.classList.add('img-lightbox-overlay--broken');
    failed.hidden = false;
  });
  img.src = src;
  overlay.append(img, failed);

  let focusHandle = null;
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    close();
    e.preventDefault();
    e.stopPropagation();
  };
  const open = {
    close() {
      if (current !== open) return;
      current = null;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      focusHandle?.close();
    },
  };
  const close = () => open.close();
  current = open;
  overlay.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  focusHandle = activateDialogFocus({ root: overlay, initialFocus: () => overlay, returnFocus });
  return true;
}
