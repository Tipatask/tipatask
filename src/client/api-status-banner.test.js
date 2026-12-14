// (TPT9538) The corner API status banner (utils.js showApiStatusBanner(), #api-status-banner)
// paints its own inline fill per state under white 0.85rem normal-weight text, which WCAG AA wants
// at 4.5:1: grey while reconnecting, red while offline, and green for the 1.5 s "Reconnected" hold
// before it fades. Real utils.js in happy-dom: the banner is shown offline, then reconnecting
// (without and with queued updates), then reconnected, and in each state the inline text colour on
// the inline fill must reach 4.5:1. The "Reconnected" fill stays a green, apart from the other two,
// and keeps its 1.5 s hold, its 0.3 s fade, and its no-op when no banner is up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost:4455/', width: 1440, height: 900 });
for (const key of ['window', 'document', 'MutationObserver', 'getComputedStyle', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, key, { value: key === 'window' ? win : win[key], configurable: true, writable: true });
}
globalThis.requestAnimationFrame = (cb) => { cb(); return 0; };
globalThis.cancelAnimationFrame = () => {};

const { showApiStatusBanner } = await import('./utils.js');
const i18n = await import('./i18n.js');
i18n.setLocale('en');

const banner = () => document.getElementById('api-status-banner');

// 0–255 sRGB channels of a #rgb, #rrggbb or rgb() colour.
function channels(colour) {
  const value = String(colour).trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*1(?:\.0*)?\s*)?\)$/i.exec(value);
  assert.ok(rgb, `${colour} is an opaque #rgb, #rrggbb or rgb() colour`);
  return rgb.slice(1, 4).map(Number);
}

// WCAG 2 relative luminance and contrast ratio.
function luminance(colour) {
  const [r, g, b] = channels(colour).map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the banner text reads at 4.5:1 on its fill in every state: offline, reconnecting, then Reconnected', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const STATES = [
    ['offline', () => showApiStatusBanner('disconnected', 'fetch failed'), 'Offline — fetch failed'],
    ['reconnecting', () => showApiStatusBanner('reconnecting'), 'Reconnecting…'],
    ['reconnecting with queued updates', () => showApiStatusBanner('reconnecting', null, 3), 'Reconnecting… (3 updates queued)'],
    ['Reconnected', () => showApiStatusBanner('connected'), 'Reconnected'],
  ];
  const fills = {};
  try {
    for (const [name, show, label] of STATES) {
      show();
      const el = banner();
      assert.ok(el, `${name}: the banner is up`);
      assert.equal(el.textContent.replace(/×$/, ''), label, `${name}: its label`);
      const { color, background } = el.style;
      assert.deepEqual(channels(color), [255, 255, 255], `${name}: white text`);
      const ratio = contrast(color, background);
      assert.ok(ratio >= 4.5, `${name}: ${color} on ${background} is ${ratio.toFixed(2)}:1, below 4.5:1`);
      fills[name] = background;
    }
    assert.equal(fills.reconnecting, fills['reconnecting with queued updates'], 'queued updates keep the reconnecting fill');
    assert.equal(new Set([fills.offline, fills.reconnecting, fills.Reconnected]).size, 3, 'each state has a fill of its own');
    const [r, g, b] = channels(fills.Reconnected);
    assert.ok(g > r && g > b, `"Reconnected" stays a green (${fills.Reconnected})`);
  } finally {
    banner()?.remove();
  }
});

test('"Reconnected" holds for 1.5 s, fades over 0.3 s and goes; with no banner up it shows nothing', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  showApiStatusBanner('disconnected', 'fetch failed');
  showApiStatusBanner('connected');
  const el = banner();
  try {
    assert.equal(el.textContent, 'Reconnected');
    assert.equal(el.querySelector('button'), null, 'no × on the passing "Reconnected" state');
    assert.equal(el.style.opacity, '1');
    assert.match(el.style.transition, /opacity 0\.3s/, 'the fade is a 0.3 s opacity transition');
    context.mock.timers.tick(1499);
    assert.equal(el.style.opacity, '1', 'still fully shown just before 1.5 s');
    context.mock.timers.tick(1);
    assert.equal(el.style.opacity, '0', 'fades out at 1.5 s');
    assert.equal(el.isConnected, true, 'and stays in the page while it fades');
    context.mock.timers.tick(300);
    assert.equal(el.isConnected, false, 'gone once the fade is over');
    showApiStatusBanner('connected');
    assert.equal(banner(), null, '"Reconnected" with no banner up shows nothing');
  } finally {
    el.remove();
  }
});

after(() => win.happyDOM.abort());
