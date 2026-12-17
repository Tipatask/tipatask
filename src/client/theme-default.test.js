import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { WORKFLOW_COLOR_SWATCHES } from './status-registry.js';
import { brandAccentTokens } from './brand-accents.js';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => fs.readFileSync(path.join(CLIENT_DIR, name), 'utf8');

const TEMPLATE = read('template.html');
const BOARD = read('task-board.js');
const CSS = read('styles.css');

// (TPT220) The shipped default theme is 'paper' (TipATask dawn). The id lives in four places
// that cannot import one another — styles.css :root, template.html (static <html data-theme>
// + the anti-FOUC IIFE) and task-board.js — so this file is the only thing keeping them in
// step. The IIFE is additionally executed in a vm sandbox so "no stored preference → paper"
// and "a stored theme still wins" are proven by running the pre-paint code, not by reading it.
const DEFAULT_ID = 'paper';

// The 17 palette tokens a light [data-theme] block carries; :root must mirror them for the
// default to paint correctly before any attribute is set.
const PALETTE_TOKENS = [
  '--c-primary', '--c-primary-hover', '--c-on-primary', '--c-primary-light', '--c-primary-lighter',
  '--c-bg', '--c-bg-card', '--c-bg-sub-nav', '--c-bg-tier',
  '--c-text', '--c-text-secondary', '--c-text-muted', '--c-text-faint',
  '--c-border', '--c-border-input', '--c-nav-bg', '--c-shadow',
];

function cssBlock(selectorPattern) {
  const m = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`).exec(CSS);
  assert.ok(m, `styles.css has no ${selectorPattern} block`);
  return m[1];
}

function tokens(block) {
  const out = {};
  // Comments first: a token name followed by a colon inside a comment would otherwise win.
  for (const m of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

function rgb(hex) {
  assert.match(hex, /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i, `expected a hex colour, got ${hex}`);
  const raw = hex.slice(1);
  const expanded = raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw;
  return expanded.match(/../g).map((pair) => parseInt(pair, 16));
}

function relativeLuminance(hex) {
  const [r, g, b] = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a, b) {
  const [lighter, darker] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (lighter + 0.05) / (darker + 0.05);
}

function themePalettes() {
  const palettes = [{ id: ':root', values: tokens(cssBlock(':root')) }];
  for (const match of CSS.matchAll(/^\s*\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/gm)) {
    palettes.push({ id: match[1], values: tokens(match[2]) });
  }
  return palettes;
}

function iifeSource() {
  const m = /\(function\(\)\s*\{[\s\S]*?\n\s*\}\)\(\);/.exec(TEMPLATE);
  assert.ok(m, 'template.html anti-FOUC IIFE not found');
  assert.match(m[0], /tiptask-theme/, 'first IIFE in template.html is not the theme bootstrap');
  return m[0];
}

// Run the real pre-paint IIFE against a stub DOM/localStorage; return what it painted.
function runPrepaint({ stored, storageThrows = false }) {
  const store = new Map();
  if (stored !== undefined) store.set('tiptask-theme', stored);
  const attrs = {};
  const classes = new Set();
  const sandbox = {
    localStorage: {
      getItem: (k) => {
        if (storageThrows) throw new Error('storage blocked');
        return store.has(k) ? store.get(k) : null;
      },
      setItem: (k, v) => {
        if (storageThrows) throw new Error('storage blocked');
        store.set(k, v);
      },
    },
    document: {
      documentElement: {
        setAttribute: (k, v) => { attrs[k] = v; },
        classList: { add: (c) => classes.add(c) },
      },
    },
  };
  vm.runInNewContext(iifeSource(), sandbox);
  return { theme: attrs['data-theme'], dark: classes.has('theme-dark'), stored: store.get('tiptask-theme') };
}

test('static <html data-theme> ships the default id', () => {
  const m = /<html\b[^>]*\bdata-theme="([^"]*)"/.exec(TEMPLATE);
  assert.ok(m, '<html> has no static data-theme attribute');
  assert.equal(m[1], DEFAULT_ID);
});

test('template.html IIFE and task-board.js agree on the default id', () => {
  const iifeDefault = /var DEFAULT\s*=\s*'([^']+)'/.exec(iifeSource());
  assert.ok(iifeDefault, 'IIFE has no DEFAULT literal');
  assert.equal(iifeDefault[1], DEFAULT_ID);
  assert.match(iifeSource(), /ALIASES\s*=\s*\{\s*'':\s*DEFAULT\b/, "IIFE ALIASES[''] must resolve to DEFAULT");

  const boardDefault = /export const DEFAULT_THEME\s*=\s*'([^']+)'/.exec(BOARD);
  assert.ok(boardDefault, 'task-board.js has no exported DEFAULT_THEME');
  assert.equal(boardDefault[1], DEFAULT_ID);
  assert.match(BOARD, /_THEME_ALIASES\s*=\s*\{\s*'':\s*DEFAULT_THEME\b/, "_THEME_ALIASES[''] must resolve to DEFAULT_THEME");
});

test('no hardcoded fallback literal for a previous default remains in task-board.js', () => {
  assert.doesNotMatch(BOARD, /\|\|\s*'parchment'/, "a `|| 'parchment'` fallback is still in task-board.js");
});

test(":root palette mirrors [data-theme='paper'] token for token", () => {
  const root = tokens(cssBlock(':root'));
  const paper = tokens(cssBlock('\\[data-theme="paper"\\]'));
  for (const name of PALETTE_TOKENS) {
    assert.ok(paper[name], `[data-theme="paper"] is missing ${name}`);
    assert.equal(root[name], paper[name], `:root ${name} drifted from [data-theme="paper"]`);
  }
});

test('primary fills use a light foreground with AA contrast in every theme', () => {
  for (const { id, values } of themePalettes()) {
    assert.equal(values['--c-on-primary'].toLowerCase(), '#fff', `${id} must use a light primary foreground`);
    for (const token of ['--c-primary', '--c-primary-hover']) {
      const ratio = contrastRatio(values['--c-on-primary'], values[token]);
      assert.ok(ratio >= 4.5, `${id} ${token} contrast is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
    }
  }
});

// (TPT371) --left-nav-active-bg/-fg are color-mix() formulas (see styles.css :root and
// .theme-dark), not literal hexes, so this mixes them the same way the browser would and
// checks the result against every real palette instead of eyeballing one theme.
function colorMixPercent(varName, block) {
  const re = new RegExp(`${varName}:\\s*color-mix\\(in srgb,\\s*var\\(--c-primary\\)\\s*(\\d+)%`);
  const m = re.exec(block);
  assert.ok(m, `${varName} is missing or not a --c-primary color-mix() in the given block`);
  return Number(m[1]);
}

function mixHex(primaryHex, otherHex, primaryPercent) {
  const [pr, pg, pb] = rgb(primaryHex);
  const [or_, og, ob] = rgb(otherHex);
  const p = primaryPercent / 100;
  const blend = (a, b) => Math.round(a * p + b * (1 - p));
  return `#${[blend(pr, or_), blend(pg, og), blend(pb, ob)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

test('left-nav focused-row tokens clear AA contrast in every theme', () => {
  const rootBlock = cssBlock(':root');
  const darkBlock = cssBlock('\\.theme-dark');
  const bgPercent = colorMixPercent('--left-nav-active-bg', rootBlock);
  const lightFgPercent = colorMixPercent('--left-nav-active-fg', rootBlock);
  const darkFgPercent = colorMixPercent('--left-nav-active-fg', darkBlock);

  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const fgPercent = darkIds.has(id) ? darkFgPercent : lightFgPercent;
    const bg = mixHex(values['--c-primary'], values['--c-bg-card'], bgPercent);
    const fg = mixHex(values['--c-primary'], values['--c-text'], fgPercent);
    const textRatio = contrastRatio(fg, bg);
    assert.ok(textRatio >= 4.5, `${id} focused-row text/bg contrast is ${textRatio.toFixed(2)}:1; expected at least 4.5:1`);
    const barRatio = contrastRatio(fg, values['--c-bg-card']);
    assert.ok(barRatio >= 3, `${id} focused-row accent bar/card contrast is ${barRatio.toFixed(2)}:1; expected at least 3:1`);
  }
});

test('left-nav active rows consume the dedicated focused-row tokens, not the shared hover tint', () => {
  for (const selector of ['\\.left-nav-btn\\.active', '\\.active-session-item\\.active']) {
    const block = cssBlock(selector);
    assert.match(block, /color:\s*var\(--left-nav-active-fg\)/, `${selector} lost --left-nav-active-fg`);
    assert.match(block, /background-color:\s*var\(--left-nav-active-bg\)/, `${selector} lost --left-nav-active-bg`);
  }
});

// (TPT652) --c-primary-text is the AA-safe accent *text* colour: a color-mix() of --c-primary
// toward --c-text (light % in :root, dark % in .theme-dark). (TPT677) Every accent `color:` in
// styles.css uses it, so it is checked on each ground accent text sits on: card, page bg, sub-nav,
// nav bar and tier (file refs), bare and under the --c-primary-light / -lighter tints (chips,
// selected options, hovers).
function compositeOver(rgba, baseHex) {
  const m = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(rgba);
  assert.ok(m, `expected an rgba() colour, got ${rgba}`);
  const [r, g, b, a] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  const base = rgb(baseHex);
  const blend = (c, i) => Math.round(c * a + base[i] * (1 - a));
  return `#${[r, g, b].map(blend).map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

test('--c-primary-text clears AA contrast on every accent-text ground in every theme', () => {
  const lightPercent = colorMixPercent('--c-primary-text', cssBlock(':root'));
  const darkPercent = colorMixPercent('--c-primary-text', cssBlock('\\.theme-dark'));
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const fg = mixHex(values['--c-primary'], values['--c-text'], darkIds.has(id) ? darkPercent : lightPercent);
    const light = (base) => compositeOver(values['--c-primary-light'], base);
    const grounds = [
      ['card', values['--c-bg-card']],
      ['bg', values['--c-bg']],
      ['sub-nav', values['--c-bg-sub-nav']],
      ['nav', values['--c-nav-bg']],
      ['tier', values['--c-bg-tier']],
      ['primary-light tint', light(values['--c-bg-card'])],
      ['primary-light tint on bg', light(values['--c-bg'])],
      ['primary-light tint on sub-nav', light(values['--c-bg-sub-nav'])],
      ['primary-light tint on nav', light(values['--c-nav-bg'])],
      ['primary-lighter tint', compositeOver(values['--c-primary-lighter'], values['--c-bg-card'])],
    ];
    for (const [label, bg] of grounds) {
      const ratio = contrastRatio(fg, bg);
      assert.ok(ratio >= 4.5, `${id} --c-primary-text on ${label} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
    }
  }
});

// (TPT676) --c-primary-border is the non-text accent (focus/selected borders, focus outlines,
// active step dots, tab underlines). WCAG 1.4.11 asks 3:1 against the adjacent colour: the card,
// the sub-nav (setup-modal inputs) and the card under --c-primary-lighter (selected cards).
// (TPT677) Also the icon-only chrome glyphs: filter chevrons on the nav bar, and hovered icons
// under --c-primary-light on the card (left nav, composer), sub-nav, page bg and nav bar.
test('--c-primary-border clears 3:1 non-text contrast on every non-text accent ground in every theme', () => {
  const lightPercent = colorMixPercent('--c-primary-border', cssBlock(':root'));
  const darkPercent = colorMixPercent('--c-primary-border', cssBlock('\\.theme-dark'));
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const accent = mixHex(values['--c-primary'], values['--c-text'], darkIds.has(id) ? darkPercent : lightPercent);
    const card = values['--c-bg-card'];
    const light = (base) => compositeOver(values['--c-primary-light'], base);
    for (const [label, bg] of [
      ['card', card],
      ['sub-nav', values['--c-bg-sub-nav']],
      ['bg', values['--c-bg']],
      ['nav', values['--c-nav-bg']],
      ['primary-lighter tint', compositeOver(values['--c-primary-lighter'], card)],
      ['primary-light tint', light(card)],
      ['primary-light tint on sub-nav', light(values['--c-bg-sub-nav'])],
      ['primary-light tint on bg', light(values['--c-bg'])],
      ['primary-light tint on nav', light(values['--c-nav-bg'])],
    ]) {
      const ratio = contrastRatio(accent, bg);
      assert.ok(ratio >= 3, `${id} --c-primary-border on ${label} is ${ratio.toFixed(2)}:1; expected at least 3:1`);
    }
  }
});

test('setup-modal focus, selected and active accents consume --c-primary-border, not raw --c-primary', () => {
  for (const selector of [
    '\\.setup-modal-dot\\.is-active',
    '\\.setup-modal-input:focus',
    '\\.setup-modal-preset-card\\.is-selected',
    '\\.setup-modal-project-card\\.is-selected',
    '\\.setup-modal-agent-card\\.is-selected',
  ]) {
    assert.match(cssBlock(selector), /var\(--c-primary-border\)/, `${selector} lost --c-primary-border`);
  }

  const offenders = [];
  for (const m of CSS.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = m[1].replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!selector.startsWith('.setup-modal') || !/:focus|\.is-selected|\.is-active/.test(selector)) continue;
    if (/(?:border[\w-]*|outline[\w-]*|background)\s*:[^;]*var\(--c-primary\)(?![-\w])/.test(m[2])) offenders.push(selector);
  }
  assert.deepEqual(offenders, [], `setup-modal state rules still paint raw --c-primary: ${offenders.join(', ')}`);
});

// (TPT680) Focus rings and inline-edit outlines anywhere in the sheet are non-text state
// indicators too: raw --c-primary is a fill colour and falls under 3:1 on dark cards (nord ~2.2:1).
// (TPT683) So are `--current` state markers such as the agent selector's default-pick ring.
test('no focus, inline-edit or current-pick rule paints an outline, border or box-shadow with raw --c-primary', () => {
  const usesBorder = rulesMatching(/var\(--c-primary-border\)/);
  for (const selector of [
    '.agent-quota-sidebar-row:focus-visible .agent-quota-sidebar-bar',
    '.modal-top-bar button.task-modal-tab:focus-visible',
    '.card-desc.editing',
    '.card-title.editing',
    '.agent-selector-btn--current',
    '.image-task-action:focus-visible',
  ]) {
    assert.ok(usesBorder.includes(selector), `${selector} lost --c-primary-border`);
  }

  const offenders = rulesMatching(/(?:border[\w-]*|outline[\w-]*|box-shadow)\s*:[^;]*var\(--c-primary\)(?![-\w])/)
    .filter((selector) => /:focus(?:-visible|-within)?\b|\.editing\b|--current\b/.test(selector));
  assert.deepEqual(offenders, [], `focus/edit/current rules still paint raw --c-primary — use --c-primary-border: ${offenders.join(', ')}`);
});

// (TPT677) Raw --c-primary / --c-primary-hover are fill colours, dark enough for white-on-primary
// buttons; as text they fall under 4.5:1 on every dark card (nord ~2.2:1). Accent text uses
// --c-primary-text, text on a primary fill --c-on-primary. A selector belongs on this allowlist
// only with a contrast check proving its own ground keeps the raw fill at 4.5:1 in every palette.
const RAW_PRIMARY_TEXT_ALLOWLIST = [];

// The only rules allowed to colour with the 3:1 --c-primary-border: icon-only glyphs on chrome
// surfaces (nav, left nav, composer, modals). Text needs 4.5:1, and card-surface icons sit on
// state tints (dark canceled, objective) where the border token drops under 3:1, so both use
// --c-primary-text instead.
const PRIMARY_BORDER_ICON_SELECTORS = [
  '.sidebar-toggle:hover',
  '.agent-quota-sidebar-refresh:hover, .agent-quota-sidebar-refresh:focus-visible',
  '.btn-board-refresh:hover',
  '.audio-rec-btn:hover',
  '.audio-rec-btn.voice-btn-emphasis',
  '.audio-rec-btn.voice-btn-emphasis:disabled:hover',
  '.task-chat-start-mark',
  '.chat-console-toggle:hover',
  '.task-modal-empty-mark',
];

// Selectors (whitespace-normalised) of every innermost rule whose body matches `pattern`.
// Comments are stripped from the whole sheet first: several contain braces.
function rulesMatching(pattern) {
  const out = [];
  for (const m of CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    if (pattern.test(m[2])) out.push(m[1].trim().replace(/\s+/g, ' '));
  }
  return out;
}

test('no styles.css rule paints text with raw --c-primary or --c-primary-hover', () => {
  const offenders = rulesMatching(/(?:^|[^-\w])color\s*:\s*var\(--c-primary(?:-hover)?\s*[,)]/)
    .filter((selector) => !RAW_PRIMARY_TEXT_ALLOWLIST.includes(selector));
  assert.deepEqual(offenders, [], `rules still paint text with a primary fill colour — use --c-primary-text: ${offenders.join(', ')}`);
});

test('only the pinned icon-only chrome rules colour with --c-primary-border', () => {
  const used = rulesMatching(/(?:^|[^-\w])color\s*:\s*var\(--c-primary-border\s*[,)]/);
  assert.deepEqual([...used].sort(), [...PRIMARY_BORDER_ICON_SELECTORS].sort());
});

test('active nav labels, filter chevrons and tag badges consume the AA accent tokens', () => {
  for (const selector of [
    '\\.nav-tabs button\\.active',
    '\\.nav-objective-tabs \\.nav-tab-objective-wrap\\.active button\\.nav-tab-objective',
    '\\.nav-section\\.active',
    '\\.mobile-menu-item\\.active',
  ]) {
    assert.match(cssBlock(selector), /color:\s*var\(--c-primary-text\)/, `${selector} lost --c-primary-text`);
  }
  for (const name of ['people', 'status']) {
    assert.match(
      cssBlock(`\\.${name}-filter-wrap::after`),
      /background-color:\s*var\(--c-primary-border\)/,
      `${name} filter chevron lost --c-primary-border`
    );
  }
  // Opaque chip ground: a bare translucent tint takes on the card's state colour.
  assert.match(
    cssBlock('\\.tag-badge'),
    /background:\s*linear-gradient\(var\(--c-primary-light\),\s*var\(--c-primary-light\)\),\s*var\(--c-bg-card\)/,
    '.tag-badge lost its opaque --c-bg-card chip ground'
  );
});

// (TPT681) Accent text on card *state* tints (new-proposal success tint, dark canceled card) is
// not covered by the --c-primary-text ground list above, so those elements avoid the bare tint.
test('accent text on tinted task cards sits on an AA-safe ground', () => {
  assert.match(
    cssBlock('\\.preview-card \\.change-target--subtask'),
    /background:\s*linear-gradient\(var\(--c-primary-light\),\s*var\(--c-primary-light\)\),\s*var\(--c-bg-card\)/,
    '.change-target--subtask lost its opaque --c-bg-card chip ground'
  );
  const hover = cssBlock('\\.subtask-title:hover');
  assert.match(hover, /color:\s*var\(--c-text\)/, '.subtask-title:hover must use --c-text');
  assert.doesNotMatch(hover, /--c-primary-text/, '.subtask-title:hover must not use --c-primary-text');
});

// (TPT682) Closed cards and done To-Do rows used to fade with group opacity, which blends every
// glyph toward the backdrop and put all their text under 4.5:1. The closed cue is now the ground,
// a dimmer text colour, strike-through and a flat card. This composites each closed-state text
// colour over its real ground at whatever opacity the sheet applies (container × element), so a
// re-added fade or a token swap to a too-faint colour fails here.
const CLEAN_RULES = [...CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)]
  .map((m, index) => ({ index, parts: splitArgs(m[1].trim()).map((p) => p.replace(/\s+/g, ' ')), body: m[2] }));

// Last value of `prop` among the rules whose selector list holds `selector` exactly.
function ruleValue(selector, prop) {
  let value = null;
  for (const { parts, body } of CLEAN_RULES) {
    if (!parts.includes(selector)) continue;
    for (const d of body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))) value = d[1].trim();
  }
  return value;
}

function splitArgs(inner) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') depth++;
    else if (inner[i] === ')') depth--;
    else if (inner[i] === ',' && depth === 0) { out.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  out.push(inner.slice(start).trim());
  return out;
}

// (TPT9060) sRGB hex ↔ OKLab (Björn Ottosson's matrices), for the relative oklch() colour the
// completed-card grey is. Channels are clamped to the sRGB gamut the way a browser paints them.
function toOklab(hex) {
  const [r, g, b] = rgb(hex).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

function fromOklab([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  const linear = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
  return `#${linear.map((channel) => {
    const v = Math.min(1, Math.max(0, channel));
    const encoded = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
    return Math.round(encoded * 255).toString(16).padStart(2, '0');
  }).join('')}`;
}

// An rgba() token composited over an opaque hex ground (the objective card's --c-primary-lighter tint).
function overRgba(expr, groundHex) {
  const m = /^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/.exec(expr.trim());
  assert.ok(m, `expected an rgba() tint, got ${expr}`);
  const alpha = Number(m[4]);
  const ground = rgb(groundHex);
  return `#${[m[1], m[2], m[3]].map((c, i) => Math.round(Number(c) * alpha + ground[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;
}

// Resolves hex, var(--x[, fallback]), two-stop color-mix(in srgb, …) and a relative
// oklch(from … calc(l ± n) c h) or oklch(from … n c h) (lightness shifted or set) or
// oklch(from … l C H) (lightness kept, chroma and hue set) to a hex colour.
function resolveColor(expr, values) {
  const e = expr.trim();
  if (/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(e)) return e;
  let m = /^var\((.*)\)$/.exec(e);
  if (m) {
    const [name, fallback] = splitArgs(m[1]);
    if (values[name] !== undefined) return resolveColor(values[name], values);
    assert.ok(fallback, `cannot resolve ${name}`);
    return resolveColor(fallback, values);
  }
  m = /^oklch\(from (.+) calc\(l ([+-]) (\d*\.?\d+)\) c h\)$/.exec(e);
  if (m) {
    const [L, a, b] = toOklab(resolveColor(m[1], values));
    return fromOklab([L + (m[2] === '-' ? -1 : 1) * Number(m[3]), a, b]);
  }
  m = /^oklch\(from (.+) (\d*\.?\d+) c h\)$/.exec(e);
  if (m) {
    const [, a, b] = toOklab(resolveColor(m[1], values));
    return fromOklab([Number(m[2]), a, b]);
  }
  m = /^oklch\(from (.+) l (\d*\.?\d+) (\d*\.?\d+)\)$/.exec(e);
  if (m) {
    const [L] = toOklab(resolveColor(m[1], values));
    const hue = (Number(m[3]) * Math.PI) / 180;
    return fromOklab([L, Number(m[2]) * Math.cos(hue), Number(m[2]) * Math.sin(hue)]);
  }
  m = /^color-mix\(in srgb,(.*)\)$/.exec(e);
  assert.ok(m, `unsupported colour expression: ${e}`);
  const stops = splitArgs(m[1]).map((s) => {
    const pm = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(s);
    return pm ? { color: pm[1], pct: Number(pm[2]) } : { color: s, pct: null };
  });
  assert.equal(stops.length, 2, `color-mix needs two stops: ${e}`);
  const p = stops[0].pct ?? (stops[1].pct !== null ? 100 - stops[1].pct : 50);
  return mixHex(resolveColor(stops[0].color, values), resolveColor(stops[1].color, values), p);
}

function resolveOpacity(expr, values) {
  if (expr === null) return 1;
  const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(expr);
  if (m) return resolveOpacity(values[m[1]] ?? m[2]?.trim() ?? null, values);
  const n = Number(expr);
  assert.ok(Number.isFinite(n), `unsupported opacity value: ${expr}`);
  return n;
}

// Cascaded token values for one palette: :root → .theme-dark → [data-theme] → .theme-dark[data-theme].
function layeredPalette(id, values, darkIds) {
  if (id === ':root') return { ...values };
  const dark = darkIds.has(id);
  const darkThemed = CSS.match(new RegExp(`\\.theme-dark\\[data-theme="${id}"\\]\\s*\\{([^}]*)\\}`));
  return {
    ...tokens(cssBlock(':root')),
    ...(dark ? tokens(cssBlock('\\.theme-dark')) : {}),
    ...values,
    ...(dark && darkThemed ? tokens(darkThemed[1]) : {}),
  };
}

test('canceled cards and done To-Do rows keep text at AA at their effective opacity in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  // (TPT9060) Completed cards paint every glyph in one grey — covered by the test below.
  const META = ':is(.deps, .card-deps-label, .effort-badge, .card-due:not(.overdue))';
  const cases = [];
  const canceled = '.card[data-status-role="canceled"]';
  for (const el of ['.card-title', '.card-desc', META]) {
    cases.push({ label: `canceled card ${el === META ? 'meta' : el}`, container: canceled, el: `${canceled} ${el}`, ground: canceled });
  }
  const todo = '.todo-item[data-status-role="complete"]';
  cases.push({ label: 'done To-Do title', container: todo, el: '.todo-title.done', ground: '.todo-item' });
  cases.push({ label: 'done To-Do id', container: todo, el: '.todo-item-id', ground: '.todo-item' });

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    // A .theme-dark-prefixed rule outranks the base one, so it decides the value in dark ids.
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    for (const { label, container, el, ground } of cases) {
      const fgExpr = value(el, 'color');
      assert.ok(fgExpr, `${label}: no color rule for ${el}`);
      const bgExpr = value(container, 'background') || value(ground, 'background');
      assert.ok(bgExpr, `${label}: no background rule for ${container} or ${ground}`);
      const o = resolveOpacity(value(container, 'opacity'), v) * resolveOpacity(value(el, 'opacity'), v);
      const fg = resolveColor(fgExpr, v);
      const bg = resolveColor(bgExpr, v);
      for (const backdrop of [v['--c-bg'], v['--c-bg-tier']]) {
        const ratio = contrastRatio(mixHex(fg, backdrop, o * 100), mixHex(bg, backdrop, o * 100));
        assert.ok(ratio >= 4.5, `${id} ${label} is ${ratio.toFixed(2)}:1 at opacity ${o}; expected at least 4.5:1`);
      }
    }

    // The closed cue must survive without the fade: a dimmer title than open cards…
    const title = resolveColor(value(`${canceled} .card-title`, 'color'), v);
    assert.notEqual(title, resolveColor('var(--c-text)', v), `${id} canceled title must not use the open-card --c-text`);
    // …and, in light palettes, a closed ground distinct from the open card.
    if (!dark) {
      assert.notEqual(
        resolveColor(value('.card[data-status-role="complete"]', 'background'), v),
        resolveColor('var(--c-bg-card)', v),
        `${id} completed card ground must differ from --c-bg-card`,
      );
    }
  }

  for (const selector of [
    '.card[data-status-role="canceled"] .card-title',
    '.card[data-status-role="canceled"] .card-desc',
    '.todo-title.done',
  ]) {
    assert.match(ruleValue(selector, 'text-decoration') ?? '', /line-through/, `${selector} lost its strike-through closed cue`);
  }
});

// (TPT9060) A completed card paints every glyph in one grey, --c-card-completed-text: its closed
// ground moved a fixed OKLCH lightness step, which lands just above AA in every palette with no
// per-theme value. Chips drop their fills, so every glyph's ground is the card itself — the plain
// closed ground, or the objective tint over it. The grey has to clear 4.5:1 on both and stay at or
// under 6:1 on the plain ground; any brighter and the card stops reading as done.
const COMPLETED = '.card[data-status-role="complete"]';
const COMPLETED_TEXT_TARGETS = [
  '.card-title', '.card-desc', '.card-desc *', '.card-preview-meta', '.id-badge', '.tag-badge', '.deps',
  '.dep-badge', '.card-deps-label', '.card-due', '.effort-badge', '.ai-stats', '.subtask-item .subtask-title',
];
const COMPLETED_CHIP_TARGETS = ['.id-badge', '.tag-badge', '.dep-badge', '.card-due', '.card-desc code', '.card-desc .file-ref', '.effort-badge'];

// Specificity [ids, classes, types] of one complex selector: :is()/:not()/:has() count their most
// specific argument, :where() counts nothing, a pseudo-element counts as a type.
function specificity(selector) {
  const out = [0, 0, 0];
  const name = /^[\w-]+/;
  for (let i = 0; i < selector.length;) {
    const ch = selector[i];
    if (ch === '#' || ch === '.') {
      out[ch === '#' ? 0 : 1]++;
      i += 1 + (name.exec(selector.slice(i + 1))?.[0].length ?? 0);
    } else if (ch === '[') {
      out[1]++;
      const close = selector.indexOf(']', i);
      i = close < 0 ? selector.length : close + 1;
    } else if (ch === ':') {
      const element = selector[i + 1] === ':';
      i += element ? 2 : 1;
      const pseudo = name.exec(selector.slice(i))?.[0] ?? '';
      i += pseudo.length;
      let args = null;
      if (selector[i] === '(') {
        let depth = 0;
        const start = i + 1;
        for (; i < selector.length; i++) {
          if (selector[i] === '(') depth++;
          else if (selector[i] === ')' && --depth === 0) break;
        }
        args = selector.slice(start, i++);
      }
      if (element || ['before', 'after', 'first-line', 'first-letter'].includes(pseudo)) out[2]++;
      else if (['is', 'not', 'has', 'matches'].includes(pseudo)) {
        const top = splitArgs(args).map(specificity).sort(compareSpecificity).pop();
        top.forEach((n, k) => { out[k] += n; });
      } else if (pseudo !== 'where') out[1]++;
    } else if (/[a-z]/i.test(ch)) {
      out[2]++;
      i += name.exec(selector.slice(i))[0].length;
    } else i++;
  }
  return out;
}

function compareSpecificity(a, b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// The last compound selector: the part that names the element a rule styles.
function lastCompound(selector) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (depth === 0 && ' >+~'.includes(ch)) start = i + 1;
  }
  return selector.slice(start).trim();
}

// The last `prop` a completed-card rule gives `target` — a `${COMPLETED} ${target}` selector or a
// `${COMPLETED} :is(…)` list naming it — with that rule's specificity and source position.
function completedRule(target, prop) {
  let found = null;
  for (const { index, parts, body } of CLEAN_RULES) {
    for (const part of parts) {
      if (!part.startsWith(`${COMPLETED} `)) continue;
      const rest = part.slice(COMPLETED.length + 1);
      const list = /^:is\((.*)\)$/.exec(rest);
      if (!(list ? splitArgs(list[1]) : [rest]).includes(target)) continue;
      for (const d of body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))) {
        found = { value: d[1].trim(), specificity: specificity(part), index };
      }
    }
  }
  return found;
}

test('completed cards paint every glyph in one grey just above AA in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  // The objective tint below is composited from this exact layering.
  assert.match(
    ruleValue('.card.objective-highlight', 'background') ?? '',
    /^linear-gradient\(var\(--c-primary-lighter\), var\(--c-primary-lighter\)\),\s*var\(--card-bg\)$/,
    '.card.objective-highlight changed how it tints the card ground — update the objective case here',
  );
  for (const target of COMPLETED_TEXT_TARGETS) {
    assert.ok(completedRule(target, 'color'), `${COMPLETED} ${target} has no color rule`);
    assert.equal(completedRule(target, 'opacity'), null, `${COMPLETED} ${target} must not fade`);
  }
  for (const target of COMPLETED_CHIP_TARGETS) {
    assert.equal(completedRule(target, 'background')?.value, 'transparent', `${COMPLETED} ${target} keeps a fill`);
  }

  for (const { id, values } of themePalettes()) {
    if (id !== ':root') {
      assert.equal(values['--c-card-completed-text'], undefined, `[data-theme="${id}"] must not carry its own completed-card grey`);
    }
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const grey = resolveColor('var(--c-card-completed-text)', v);
    for (const target of COMPLETED_TEXT_TARGETS) {
      assert.equal(resolveColor(completedRule(target, 'color').value, v), grey, `${id} completed ${target} must use --c-card-completed-text`);
    }
    assert.equal(resolveOpacity(value(COMPLETED, 'opacity'), v), 1, `${id} completed card must not fade`);

    const ground = resolveColor(value(COMPLETED, 'background'), v);
    const plain = contrastRatio(grey, ground);
    const tinted = contrastRatio(grey, overRgba(v['--c-primary-lighter'], ground));
    assert.ok(plain >= 4.5, `${id} completed text is ${plain.toFixed(2)}:1 on the closed ground; expected at least 4.5:1`);
    assert.ok(tinted >= 4.5, `${id} completed text is ${tinted.toFixed(2)}:1 under the objective tint; expected at least 4.5:1`);
    assert.ok(plain <= 6, `${id} completed text is ${plain.toFixed(2)}:1 on the closed ground; expected at most 6:1 so it reads muted`);
    for (const open of ['--c-text', '--c-text-secondary']) {
      assert.notEqual(grey, resolveColor(`var(${open})`, v), `${id} completed text must not reuse the open-card ${open}`);
    }
  }
});

// (TPT9060) The completed-card rules sit late in styles.css because some component and
// .theme-dark rules share their specificity. Any other rule that colours one of those elements
// (hover states included) or fills one of the chips must lose the cascade to them: lower
// specificity, or equal and earlier in the file.
test('no other rule outranks the completed-card text and chip rules', () => {
  // Never on a completed card: another status role's rules, and proposal cards (.preview-card),
  // which carry no data-status-role at all.
  const elsewhere = (part) => /\[data-status-role=/.test(part) || /\.preview-card\b/.test(part);
  const names = (cls) => (part) => new RegExp(`\\.${cls}(?:--[\\w-]+)?(?![\\w-])`).test(lastCompound(part));
  // (TPT9469) The description's elements are styled through .task-desc-md, the class .card-desc
  // carries (task-card.js renderCard()); its rules reach a completed card's description too.
  const inDesc = (last) => (part) => /\.(?:card-desc|task-desc-md)\s/.test(part) && last.test(lastCompound(part));
  const COLOR = /(?:^|[;\s])color\s*:/;
  const BACKGROUND = /(?:^|[;\s])background(?:-color)?\s*:/;
  const offenders = [];
  const check = (target, prop, declares, styles) => {
    const ours = completedRule(target, prop);
    assert.ok(ours, `${COMPLETED} ${target} has no ${prop} rule`);
    for (const { index, parts, body } of CLEAN_RULES) {
      if (!declares.test(body)) continue;
      for (const part of parts) {
        if (elsewhere(part) || !styles(part)) continue;
        if ((compareSpecificity(specificity(part), ours.specificity) || index - ours.index) > 0) {
          offenders.push(`${part} outranks the completed-card ${target} ${prop}`);
        }
      }
    }
  };
  for (const target of COMPLETED_TEXT_TARGETS) {
    check(target, 'color', COLOR, target === '.card-desc *' ? inDesc(/./) : names(/([\w-]+)$/.exec(target)[1]));
  }
  for (const target of COMPLETED_CHIP_TARGETS) {
    const styles = target === '.card-desc code' ? inDesc(/^code\b/)
      : target === '.card-desc .file-ref' ? inDesc(/\.file-ref(?![\w-])/)
      : names(target.slice(1));
    check(target, 'background', BACKGROUND, styles);
  }
  assert.deepEqual(offenders, [], `rules that would recolour completed-card text: ${offenders.join('; ')}`);
});

// (TPT9597) A queued start's left-nav row (.session-row--queued) paints its text and glyphs in
// --c-session-queued-text: the rail ground (--c-bg-card) moved a fixed OKLCH lightness step, as
// the completed-card grey is. In every palette it clears 4.5:1 on the rail and is never brighter
// than a running row's --c-text-muted, so the row reads dimmed without fading (an opacity would
// drop it under AA). Where a palette's muted text already sits at the AA floor the two can only
// match (within 1%); there the neutral grey, the hourglass and the lighter key carry the cue.
// Hover and focus lift it to --c-text on the hover tint; the open row keeps the focused-row
// colour, declared after the hover rule it ties with.
test('queued left-nav rows read dimmer than running rows and keep AA text in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const ROW = '.active-session-item';
  const QUEUED = `${ROW}.session-row--queued`;
  assert.equal(ruleValue('#left-nav-panel', 'background'), 'var(--c-bg-card)', 'the rail ground changed — update this test');
  assert.equal(ruleValue(ROW, 'color'), 'var(--c-text-muted)', 'a running row changed colour — update this test');
  assert.equal(ruleValue(QUEUED, 'color'), 'var(--c-session-queued-text)');
  assert.equal(ruleValue(QUEUED, 'opacity'), null, 'a faded queued row would drop its text under AA');
  for (const state of [':hover', ':focus']) {
    assert.equal(ruleValue(`${QUEUED}${state}`, 'color'), 'var(--c-text)', `a queued row brightens on ${state} like any row`);
  }
  assert.equal(ruleValue(`${QUEUED}.active`, 'color'), 'var(--left-nav-active-fg)');
  const ruleIndex = (selector) => CLEAN_RULES.findLast(({ parts }) => parts.includes(selector))?.index ?? -1;
  assert.ok(ruleIndex(`${QUEUED}.active`) > ruleIndex(`${QUEUED}:hover`), 'the open queued row keeps its colour under the pointer');
  assert.equal(ruleValue(ROW, 'background-color'), 'transparent');
  assert.equal(ruleValue(`${ROW}:hover`, 'background-color'), 'var(--left-nav-btn-state-bg)');

  for (const { id, values } of themePalettes()) {
    if (id !== ':root') {
      assert.equal(values['--c-session-queued-text'], undefined, `[data-theme="${id}"] must not carry its own queued-row grey`);
    }
    const v = layeredPalette(id, values, darkIds);
    const rail = resolveColor('var(--c-bg-card)', v);
    const grey = resolveColor('var(--c-session-queued-text)', v);
    const queued = contrastRatio(grey, rail);
    const running = contrastRatio(resolveColor('var(--c-text-muted)', v), rail);
    assert.ok(queued >= 4.5, `${id} queued row text is ${queued.toFixed(2)}:1 on the rail; expected at least 4.5:1`);
    assert.ok(queued <= running * 1.01, `${id} queued row text (${queued.toFixed(2)}:1) reads brighter than a running row (${running.toFixed(2)}:1)`);
    const hover = contrastRatio(resolveColor('var(--c-text)', v), overRgba(resolveTint(v, '--left-nav-btn-state-bg'), rail));
    assert.ok(hover >= 4.5, `${id} hovered queued row text is ${hover.toFixed(2)}:1; expected at least 4.5:1`);
  }
});

// An rgba() tint token, followed through var() references.
function resolveTint(values, name) {
  let expr = values[name];
  for (let i = 0; i < 5 && /^var\(/.test(expr || ''); i++) expr = values[splitArgs(/^var\((.*)\)$/.exec(expr)[1])[0]];
  assert.ok(expr, `cannot resolve ${name}`);
  return expr;
}

// (TPT9603) A completed session's left-nav row (.session-completed) greys its key and title with
// --c-session-completed-text: the rail ground (--c-bg-card) moved the queued row's OKLCH lightness
// step, so at rest the text clears 4.5:1 in every palette and never reads brighter than a running
// row's --c-text-muted (the old --c-text-faint sat at 2.7–4.2:1). Every state that tints the row —
// hover, keyboard focus, attention and the open row — hands the key and title back the row's own
// colour, since the grey drops under 4.5:1 on those tints; that colour has to clear 4.5:1 on the
// state's ground, under the palette's own accent and under the brand tint that moves the hover
// ground furthest. Nothing fades. The dimmed agent glyph and the green tick say "done", and the
// queued row's own cues (a lighter key, a grey permission shield) stay off a completed row.
test('completed left-nav rows keep AA text at rest and in every row state in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const ROW = '.active-session-item';
  const DONE = `${ROW}.session-completed`;
  const TEXT = ['.active-session-key', '.active-session-title'];
  // [state, the class or pseudo-class that puts a row in it]
  const STATES = [['hovered', ':hover'], ['focused', ':focus'], ['attention-raised', '.needs-attention'], ['open', '.active']];
  assert.equal(ruleValue('#left-nav-panel', 'background'), 'var(--c-bg-card)', 'the rail ground changed — update this test');
  assert.equal(ruleValue(ROW, 'color'), 'var(--c-text-muted)', 'a running row changed colour — update this test');
  assert.equal(ruleValue(ROW, 'background-color'), 'transparent');
  assert.equal(ruleValue(DONE, 'opacity'), null, 'a faded completed row would drop its text under 4.5:1');
  // A colour on the completed row itself would outrank the hover, focus and attention colours
  // its key and title inherit below, and leave the grey on those tints.
  assert.equal(ruleValue(DONE, 'color'), null, 'the completed grey belongs on the key and title, not on the row');
  for (const el of TEXT) {
    assert.equal(ruleValue(`${DONE} ${el}`, 'color'), 'var(--c-session-completed-text)', `a completed row's ${el} lost its AA grey`);
    assert.equal(ruleValue(`${DONE} ${el}`, 'opacity'), null, `a faded completed ${el} would drop under 4.5:1`);
  }
  for (const [state, mark] of STATES) {
    // The open row's selector names .active first (TPT371).
    const row = mark === '.active' ? `${ROW}.active.session-completed` : `${DONE}${mark}`;
    assert.equal(ruleValue(row, 'color'), null, `${state} completed rows must keep the colour every ${state} row has`);
    for (const el of TEXT) {
      assert.equal(ruleValue(`${row} ${el}`, 'color'), 'inherit', `${state} completed rows must give ${el} the row's own colour`);
    }
  }
  assert.equal(ruleValue(`${DONE} .active-session-icon > svg`, 'opacity'), '0.4', 'a completed row lost its dimmed agent glyph');
  assert.equal(ruleValue('.session-check', 'color'), 'var(--c-success)', 'the completed tick lost its green');
  assert.equal(ruleValue(`${ROW}.session-row--queued .active-session-key`, 'font-weight'), '500', 'a queued row changed its key weight — update this test');
  assert.equal(ruleValue(`${DONE} .active-session-key`, 'font-weight'), null, 'the lighter key marks a queued row, not a completed one');
  assert.equal(ruleValue(`${DONE} .active-session-permission > svg`, 'filter'), null, 'the grey permission shield marks a queued row, not a completed one');

  for (const { id, values } of themePalettes()) {
    if (id !== ':root') {
      assert.equal(values['--c-session-completed-text'], undefined, `[data-theme="${id}"] must not carry its own completed-row grey`);
    }
    const dark = darkIds.has(id);
    const own = layeredPalette(id, values, darkIds);
    const surface = (token) => resolveColor(`var(${token})`, own);
    const rail = surface('--c-bg-card');
    const rest = contrastRatio(surface('--c-session-completed-text'), rail);
    const running = contrastRatio(surface('--c-text-muted'), rail);
    assert.ok(rest >= 4.5, `${id} completed row text is ${rest.toFixed(2)}:1 on the rail; expected at least 4.5:1`);
    assert.ok(rest <= running * 1.01, `${id} completed row text (${rest.toFixed(2)}:1) reads brighter than a running row (${running.toFixed(2)}:1)`);
    const tick = contrastRatio(surface('--c-success'), rail);
    assert.ok(tick >= 3, `${id} completed tick is ${tick.toFixed(2)}:1 on the rail; expected at least 3:1`);

    const brand = brandAccentTokens([dark ? '#FFFFFF' : '#000000'], {
      dark, text: surface('--c-text'), card: rail, bg: surface('--c-bg'),
      subNav: surface('--c-bg-sub-nav'), navBg: surface('--c-nav-bg'), tier: surface('--c-bg-tier'),
    });
    for (const [accents, v] of [['', own], [` under a ${dark ? 'white' : 'black'} brand tint`, { ...own, ...brand }]]) {
      for (const [state, mark] of STATES) {
        const ink = ruleValue(`${ROW}${mark}`, 'color');
        const groundExpr = ruleValue(`${ROW}${mark}`, 'background-color');
        assert.ok(ink && groundExpr, `${ROW}${mark} has no colour or ground`);
        // An rgba() tint or a color-mix() toward transparent, laid over the rail.
        const tint = resolveTintExpr(groundExpr, v);
        const ground = /^rgba\(/.test(tint) ? compositeOver(tint, rail)
          : resolveColor(groundExpr.replace(/\btransparent\b/, rail), v);
        const ratio = contrastRatio(resolveColor(ink, v), ground);
        assert.ok(ratio >= 4.5, `${id} ${state} completed row text is ${ratio.toFixed(2)}:1${accents}; expected at least 4.5:1`);
      }
    }
  }
});

// (TPT9469) A task description reads the same wherever it is shown: the board card, the Task Edit
// modal and (TPT9480) the subtask board's parent pane and the To-Do drawer all carry .task-desc-md,
// whose rules draw inline code, fenced code and @file references as chips — the chip's own text
// colour on its own fill, standing on the card surface every description box sits on
// (--c-bg-card). In every palette the chip text must clear 4.5:1 on the fill, and the fill must
// stand off the surface (at least 1.1:1; the palettes give 1.15–1.49), or code blends into prose.
// The pane's and the drawer's own grounds (--c-bg-sub-nav, --c-bg) come within 1.04:1 of the fill
// in some palettes, so those boxes paint the card surface as well. (TPT9481) So does a Task Edit
// comment's body, which carries the class too: the panel's --c-bg comes within 1.03:1 of the fill
// in seven dark palettes. A reply's quote tints that card (.comment-citation), and the fill stands
// off the tint as well. (TPT9487) The import previews carry the class too: the Reiterate → Trello
// modal's preview and the Trello and Gmail wizards' paint the card surface of the panel they sit on
// (the wizards' own --c-bg came within 1.04:1 of the fill like the drawer's).
test('rendered description chips clear AA on their fill and stand off the card in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  const CHIPS = ['.task-desc-md code', '.task-desc-md pre code', '.task-desc-md .file-ref'];
  // No .theme-dark twin: the tokens are the palette's own, so one rule serves light and dark.
  for (const chip of CHIPS) {
    for (const prop of ['color', 'background']) {
      assert.equal(ruleValue(`.theme-dark ${chip}`, prop), null, `.theme-dark ${chip} restyles the chip's ${prop}; keep one rule on palette tokens`);
    }
  }
  // Every surface paints the description on the card colour (the board card through --card-bg).
  assert.equal(ruleValue('.modal-desc-display', 'background'), 'var(--c-bg-card)', 'the modal description left the card surface');
  assert.equal(ruleValue('.card', '--card-bg'), 'var(--c-bg-card)', 'the open card left the card surface');
  assert.equal(ruleValue('.parent-task-pane-desc', 'background'), 'var(--c-bg-card)', 'the parent pane description left the card surface');
  assert.equal(ruleValue('.drawer-desc', 'background'), 'var(--c-bg-card)', 'the To-Do drawer description left the card surface');
  assert.equal(ruleValue('.comment-body', 'background'), 'var(--c-bg-card)', 'the Task Edit comment body left the card surface');
  assert.equal(ruleValue('.comment-citation', 'background'), 'var(--c-primary-lighter)', 'the reply quote changed its tint; measure the chips on the new one');
  for (const panel of ['.trello-import-modal', '.trello-wizard-modal', '.gmail-wizard-modal']) {
    assert.equal(ruleValue(panel, 'background'), 'var(--c-bg-card)', `${panel} left the card surface its import preview sits on`);
  }
  for (const preview of ['.trello-import-preview', '.trello-wizard-preview', '.gmail-wizard-preview']) {
    assert.equal(ruleValue(preview, 'background'), 'var(--c-bg-card)', `the ${preview} import preview left the card surface`);
  }

  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    const surface = resolveColor('var(--c-bg-card)', v);
    const quote = overRgba(v['--c-primary-lighter'], surface);
    for (const chip of CHIPS) {
      // A fenced block's <code> takes the inline chip's text colour.
      const fgExpr = ruleValue(chip, 'color') ?? ruleValue('.task-desc-md code', 'color');
      const bgExpr = ruleValue(chip, 'background');
      assert.ok(fgExpr && bgExpr, `${chip} has no colour or fill`);
      const fill = resolveColor(bgExpr, v);
      const text = contrastRatio(resolveColor(fgExpr, v), fill);
      const standOff = contrastRatio(fill, surface);
      assert.ok(text >= 4.5, `${id} ${chip} text is ${text.toFixed(2)}:1 on its fill; expected at least 4.5:1`);
      assert.ok(standOff >= 1.1, `${id} ${chip} fill is ${standOff.toFixed(3)}:1 against the card surface; expected at least 1.1:1`);
      const inQuote = contrastRatio(fill, quote);
      assert.ok(inQuote >= 1.1, `${id} ${chip} fill is ${inQuote.toFixed(3)}:1 against a reply quote's tint; expected at least 1.1:1`);
    }
  }
});

// (TPT9479) A web link in a task description or (TPT9481, whose body carries the class) a Task
// Edit comment is accent text (.task-desc-md a): --c-primary-text, underlined. A link with no rule
// takes the browser's own colour (Chrome: #0000ee, #9e9eff in a dark color-scheme), which read
// 4.21:1 on nord's card; that is the fallback measured here when a link rule is missing. The link
// has to clear 4.5:1 on every ground it sits on in every palette: the open card and the Task Edit
// description (--c-bg-card), the objective tint, a canceled card, a card needing attention or
// newly assigned (translucent tints over the page or a sprint's tier), a modified proposal's tint;
// on the new-proposal tint --c-primary-text misses (mocha, nord), so the link there is --c-text. A
// comment's link sits on its body's card surface, under a reply quote's tint or in a table header.
// A completed card paints its links in its own grey (completed-card tests above), and a file chip
// keeps its own look: both rules must outrank the link rules. (TPT9486) A link in an import
// preview (the Reiterate → Trello modal's, the Trello and Gmail wizards') takes the description's
// rule too, since every preview carries .task-desc-md: no rule of its own, measured on the
// preview's own ground over its panel.
test('description and comment links clear AA on every ground they sit on in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  const DESC_LINK = '.task-desc-md a';
  const NEW_PROPOSAL_LINK = '.preview-card.new-task .task-desc-md a:not(.file-attachment-link)';
  const BROWSER_LINK = { light: '#0000ee', dark: '#9e9eff' };

  // The colour a background paints over `backdrop`: a tint layered over a ground
  // (linear-gradient(T, T), G), a translucent rgba() or color-mix() with transparent over the
  // backdrop, or an opaque colour.
  const paint = (expr, v, backdrop) => {
    const e = expr.trim();
    const layered = /^linear-gradient\((.+?), \1\),\s*(.+)$/.exec(e);
    if (layered) return paint(layered[1], v, paint(layered[2], v, backdrop));
    const name = /^var\((--[\w-]+)\)$/.exec(e);
    if (name && v[name[1]] !== undefined) return paint(v[name[1]], v, backdrop);
    if (/^rgba\(/.test(e)) return overRgba(e, backdrop);
    const clear = /^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*transparent\)$/.exec(e);
    if (clear) return mixHex(resolveColor(clear[1], v), backdrop, Number(clear[2]));
    return resolveColor(e, v);
  };

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = { ...layeredPalette(id, values, darkIds), '--card-bg': ruleValue('.card', '--card-bg') };
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const background = (sel) => {
      const expr = value(sel, 'background');
      assert.ok(expr, `${sel} has no background rule`);
      return expr;
    };
    const page = resolveColor('var(--c-bg)', v);
    const tier = resolveColor('var(--c-bg-tier)', v);
    const card = paint(background('.card'), v, page);
    const panel = paint(background('.task-edit-panel'), v, page);
    const comment = paint(background('.comment-body'), v, panel);
    const grounds = [
      [DESC_LINK, 'open card', card],
      [DESC_LINK, 'Task Edit description', paint(background('.modal-desc-display'), v, page)],
      [DESC_LINK, 'objective card', paint(background('.card.objective-highlight'), v, page)],
      [DESC_LINK, 'canceled card', paint(background('.card[data-status-role="canceled"]'), v, page)],
      ...[['page', page], ['tier', tier]].flatMap(([under, backdrop]) => [
        [DESC_LINK, `card needing attention over the ${under}`, paint(background('.card.needs-attention'), v, backdrop)],
        [DESC_LINK, `newly assigned card over the ${under}`, paint(background('.card.task-new-assigned'), v, backdrop)],
      ]),
      [DESC_LINK, 'modified proposal', paint(background('.preview-card.modified-task'), v, page)],
      [NEW_PROPOSAL_LINK, 'new proposal', paint(background('.preview-card.new-task'), v, page)],
      [DESC_LINK, 'Task Edit comment', comment],
      [DESC_LINK, 'reply quote', paint(background('.comment-citation'), v, comment)],
      [DESC_LINK, 'comment table header', paint(background('.comment-body th'), v, comment)],
      [DESC_LINK, 'Reiterate → Trello preview', paint(background('.trello-import-preview'), v, paint(background('.trello-import-modal'), v, page))],
      [DESC_LINK, 'Trello wizard preview', paint(background('.trello-wizard-preview'), v, paint(background('.trello-wizard-modal'), v, page))],
      [DESC_LINK, 'Gmail wizard preview', paint(background('.gmail-wizard-preview'), v, paint(background('.gmail-wizard-modal'), v, page))],
    ];
    for (const [link, label, ground] of grounds) {
      const fgExpr = value(link, 'color');
      const fg = fgExpr ? resolveColor(fgExpr, v) : BROWSER_LINK[dark ? 'dark' : 'light'];
      const ratio = contrastRatio(fg, ground);
      assert.ok(ratio >= 4.5, `${id} ${link} on the ${label} is ${ratio.toFixed(2)}:1 (${fg} on ${ground}); expected at least 4.5:1`);
    }
  }

  // One rule per link on palette tokens, underlined (the cue besides colour), no .theme-dark twin.
  // (TPT9481) A comment's links take the description's rule: no rule of their own.
  assert.equal(ruleValue('.comment-body a', 'color'), null, '.comment-body a restyles a comment link; .task-desc-md a draws it');
  assert.equal(ruleValue('.trello-import-preview a', 'color'), null, '.trello-import-preview a restyles a preview link; .task-desc-md a draws it');
  for (const link of [DESC_LINK]) {
    assert.equal(ruleValue(link, 'color'), 'var(--c-primary-text)', `${link} must paint the accent text colour`);
    assert.equal(ruleValue(link, 'text-decoration'), 'underline', `${link} must keep its underline`);
    for (const prop of ['color', 'text-decoration']) {
      assert.equal(ruleValue(`.theme-dark ${link}`, prop), null, `.theme-dark ${link} restyles the link's ${prop}; keep one rule on palette tokens`);
    }
  }
  assert.equal(ruleValue(NEW_PROPOSAL_LINK, 'color'), 'var(--c-text)', 'the new-proposal tint lost its link colour');
  // All three import previews carry the class the link rule names.
  const previews = [...BOARD.matchAll(/class="(trello-import-preview\b[^"]*)"/g)].map((m) => m[1].split(/\s+/));
  assert.equal(previews.length, 3, `task-board.js renders ${previews.length} import previews; expected the modal's and the two wizards'`);
  for (const classes of previews) {
    assert.ok(classes.includes('task-desc-md'), `the import preview "${classes.join(' ')}" lacks .task-desc-md; ${DESC_LINK} would miss its links`);
  }

  // The cascade: the file chip and the completed card win over the link rules, and the
  // new-proposal colour over the description link rule.
  const rank = (selector, prop) => {
    let found = null;
    for (const { index, parts, body } of CLEAN_RULES) {
      if (parts.includes(selector) && new RegExp(`(?:^|[;\\s])${prop}\\s*:`).test(body)) found = { specificity: specificity(selector), index };
    }
    assert.ok(found, `no ${selector} rule declares ${prop}`);
    return found;
  };
  const outranks = (a, b) => (compareSpecificity(a.specificity, b.specificity) || a.index - b.index) > 0;
  for (const prop of ['color', 'text-decoration']) {
    const chip = rank('a.file-attachment-link', prop);
    for (const link of [DESC_LINK]) {
      assert.ok(outranks(chip, rank(link, prop)), `${link} outranks a.file-attachment-link's ${prop}; a file chip must keep its own look`);
    }
  }
  const completed = completedRule('.card-desc *', 'color');
  assert.equal(completed?.value, 'var(--c-card-completed-text)', 'a completed card must paint its description links in --c-card-completed-text');
  assert.ok(outranks(completed, rank(DESC_LINK, 'color')), `${DESC_LINK} outranks the completed card's grey`);
  assert.ok(outranks(rank(NEW_PROPOSAL_LINK, 'color'), rank(DESC_LINK, 'color')), `${DESC_LINK} outranks the new-proposal link colour`);
});

// (TPT9580) A task imported from Trello shows the card in its description as an appendix block,
// div.trello-appendix (utils.js renderMarkdown()), marked by a rule on its left and smaller type.
// It keeps the text colour and the ground of the description around it, so its text and links read
// at the contrast the description already has on every surface: an open, closed, newly assigned or
// proposed card, and Task Edit. A wash behind it would lower that contrast. The card's description
// colour clears 4.5:1 by only a few hundredths on some grounds (latte's newly assigned card over a
// sprint tier), and muted text on a light blue wash falls to 3.2:1 (espresso, a new proposal). No
// rule gives the block a colour, a ground, an opacity or a filter. A completed card recolours its
// rule only.
test('the Trello appendix block keeps the text colour and ground of the description around it', () => {
  const PAINT = /(?:^|[;\s])(?:color|background(?:-color|-image)?|opacity|filter|mix-blend-mode)\s*:/;
  const offenders = [];
  for (const { parts, body } of CLEAN_RULES) {
    if (!PAINT.test(body)) continue;
    for (const part of parts) {
      if (/\.trello-appendix(?![\w-])/.test(lastCompound(part))) offenders.push(`${part} { ${body.trim().replace(/\s+/g, ' ')} }`);
    }
  }
  assert.deepEqual(offenders, [], 'a rule paints the Trello appendix block itself; let it take the description\'s colour and ground');
  assert.match(ruleValue('.trello-appendix', 'border-left') ?? '', /^\d+px solid /, 'the appendix block lost the rule that marks it');
  assert.equal(ruleValue(`${COMPLETED} .card-desc .trello-appendix`, 'border-left-color'), 'var(--c-card-completed-edge)',
    'a completed card must draw the appendix rule in its own edge colour');
});

// (TPT9341) A resolution comment's meta row opens with the Resolution pill, a span beside the
// timestamp span that `.comment-meta span` greys and shrinks. The pill's own rule has to win that
// cascade, or its label is drawn in --c-text-muted on the orange fill (1.17:1 in ink, 3.03:1 in
// paper). Modelled: rules whose subject is a span or `*`, or the pill by its class, with nothing
// above it but `.comment-meta` and a theme scope on <html>. The winner by specificity, then source
// order, must be the pill's own rule for its ink, size and fill, and the ink must clear 4.5:1 on
// the fill in every palette.
test('the comment Resolution pill keeps its own dark ink on the orange fill in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const PILL = /^(?:span)?\.badge-resolution$/;
  const SPAN = /^(?:span|\*)$/;
  const THEME_SCOPE = /^(?:html|:root)?(\.theme-dark)?(?:\[data-theme="([\w-]+)"\])?$/;
  const FILL = 'background(?:-color)?';
  const PROPS = { color: 'ink', 'font-size': 'size', [FILL]: 'fill' };
  const declared = (body, prop) => {
    let value = null;
    for (const d of body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))) value = d[1].trim();
    return value;
  };
  // Every modelled rule that reaches the pill in one palette.
  const reaching = (id, dark) => {
    const out = [];
    for (const { index, parts, body } of CLEAN_RULES) {
      for (const part of parts) {
        const subject = lastCompound(part);
        const pill = PILL.test(subject);
        if (!pill && !SPAN.test(subject)) continue;
        const above = part.slice(0, part.length - subject.length).split(/[\s>+~]+/).filter(Boolean);
        const reaches = above.every((compound, k) => {
          if (compound === '.comment-meta') return true;
          const theme = k === 0 && THEME_SCOPE.exec(compound);
          return !!theme && (!theme[1] || dark) && (!theme[2] || theme[2] === id);
        });
        if (reaches) out.push({ part, index, body, pill, specificity: specificity(part) });
      }
    }
    return out;
  };
  for (const { id, values } of themePalettes()) {
    const rules = reaching(id, darkIds.has(id));
    const top = {};
    for (const [prop, what] of Object.entries(PROPS)) {
      top[prop] = rules
        .filter((r) => declared(r.body, prop) !== null)
        .reduce((best, r) => (!best || (compareSpecificity(r.specificity, best.specificity) || r.index - best.index) > 0 ? r : best), null);
      assert.ok(top[prop]?.pill, `${id}: the Resolution pill's ${what} in a comment's meta row must come from its own rule, `
        + `but ${top[prop] ? `\`${top[prop].part}\` outranks it` : 'no rule sets it'}`);
    }
    const v = layeredPalette(id, values, darkIds);
    const ink = resolveColor(declared(top.color.body, 'color'), v);
    const fill = resolveColor(declared(top[FILL].body, FILL), v);
    const ratio = contrastRatio(ink, fill);
    assert.ok(ratio >= 4.5, `${id}: the Resolution pill's label is ${ratio.toFixed(2)}:1 on its fill; expected at least 4.5:1`);
  }
});

// (TPT686) The Start button on a closed card is still an active control (it re-runs the task),
// so WCAG 1.4.11 wants 3:1 for its edge and glyph against the closed ground. An opacity fade can
// never get there (a faded --c-primary fill sits near 1.2:1 on nord's canceled ground), so the
// button is an outlined secondary control at rest and the full primary fill on hover — and only
// on a card without a session: .has-active-session cards keep the filled/emerald/spinner button.
test('closed-card Start button keeps 3:1 non-text contrast at rest and on hover in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const role of ['complete', 'canceled']) {
    const card = `.card[data-status-role="${role}"]`;
    // No closed-card rule may target the button without the session guard: that would override
    // the lower-specificity .resumable / .session-running fills on a card with a session.
    for (const prop of ['background', 'border-color', 'color', 'opacity']) {
      assert.equal(ruleValue(`${card} .btn-claude`, prop), null, `${card} .btn-claude must not set ${prop} — guard with :not(.has-active-session)`);
    }
    assert.equal(ruleValue(`${card}.has-active-session .btn-claude`, 'opacity'), null, `${role}: the opacity override is gone with the fade`);
  }

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    for (const role of ['complete', 'canceled']) {
      const card = `.card[data-status-role="${role}"]`;
      const btn = `${card}:not(.has-active-session) .btn-claude`;
      const ground = resolveColor(value(card, 'background'), v);

      // At rest: no fade, transparent fill (so the ground is the adjacent colour), and the
      // edge + glyph tokens clear 3:1 / 4.5:1 (the glyph is "Start" text until the play icon lands).
      const o = resolveOpacity(value(card, 'opacity'), v) * resolveOpacity(value(btn, 'opacity'), v);
      assert.equal(o, 1, `${id} ${role} Start button is faded to ${o}`);
      assert.equal(value(btn, 'background'), 'transparent', `${id} ${role} Start button at rest must have a transparent fill`);
      const edge = contrastRatio(resolveColor(value(btn, 'border-color'), v), ground);
      assert.ok(edge >= 3, `${id} ${role} Start button edge is ${edge.toFixed(2)}:1 on the closed ground; expected at least 3:1`);
      const glyph = contrastRatio(resolveColor(value(btn, 'color'), v), ground);
      assert.ok(glyph >= 4.5, `${id} ${role} Start button glyph is ${glyph.toFixed(2)}:1 on the closed ground; expected at least 4.5:1`);

      // Hover: the edge still clears 3:1 against the ground and the glyph 4.5:1 on its own fill.
      const hover = `${btn}:hover`;
      const hoverFill = resolveColor(value(hover, 'background'), v);
      assert.notEqual(hoverFill, 'transparent', `${id} ${role} Start button hover must fill`);
      const hoverEdge = contrastRatio(resolveColor(value(hover, 'border-color'), v), ground);
      assert.ok(hoverEdge >= 3, `${id} ${role} hovered Start button edge is ${hoverEdge.toFixed(2)}:1; expected at least 3:1`);
      const hoverGlyph = contrastRatio(resolveColor(value(hover, 'color'), v), hoverFill);
      assert.ok(hoverGlyph >= 4.5, `${id} ${role} hovered Start button glyph is ${hoverGlyph.toFixed(2)}:1 on its fill; expected at least 4.5:1`);

    }
  }
});

// (TPT685) The open card's "Depends on:" line was --c-text-faint: 2.67–4.24:1 on --c-bg-card,
// under AA in every palette. It now uses --c-text-muted; this pins it at AA on the open card
// ground (closed cards are covered by the meta case above).
test('card dependency line clears AA on the open card ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    const fgExpr = (darkIds.has(id) && ruleValue('.theme-dark .deps', 'color')) || ruleValue('.deps', 'color');
    assert.ok(fgExpr, '.deps has no color rule');
    const fg = resolveColor(fgExpr, v);
    const bg = resolveColor('var(--c-bg-card)', v);
    assert.notEqual(fg, resolveColor('var(--c-text-faint)', v), `${id} .deps must not use --c-text-faint`);
    const ratio = contrastRatio(fg, bg);
    assert.ok(ratio >= 4.5, `${id} .deps on --c-bg-card is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
  }
});

// (TPT9468) New Objective secondary text: the transcript's system notice sits on its own pill,
// the DISCUSSING caption and the subtask summary on the dialog's --c-bg. All three painted
// --c-text-muted (notice 4.06:1 in latte, caption 4.31:1 in parchment); each must clear 4.5:1
// on its ground in every palette.
test('objective chat system notice, discuss caption and subtask summary clear AA in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  const cases = [
    { selector: '.chat-bubble--system', ground: ruleValue('.chat-bubble--system', 'background') },
    { selector: '.chat-discuss-head', ground: 'var(--c-bg)' },
    { selector: '.subtask-preview-summary', ground: 'var(--c-bg)' },
  ];
  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    for (const { selector, ground } of cases) {
      const fgExpr = ruleValue(selector, 'color');
      assert.ok(fgExpr, `${selector} has no color rule`);
      assert.ok(ground, `${selector} has no ground`);
      const ratio = contrastRatio(resolveColor(fgExpr, v), resolveColor(ground, v));
      assert.ok(ratio >= 4.5, `${id} ${selector} is ${ratio.toFixed(2)}:1 on ${ground}; expected at least 4.5:1`);
    }
  }
});

// (TPT9117) Settings ▸ Workflow status chips: the tint and the colour dot are the row's swatch
// (--wf-color, set inline by _workflowSwatch()), and the name is --wf-ink, a readable ink derived
// from it. The swatches are Catppuccin Mocha pastels, so the raw swatch as text vanished on its own
// tint in every light palette. This composites each swatch's tint over the dialog ground and checks
// the name at 4.5:1 there and on the plain field it gets while being renamed, in every palette.
test('Settings Workflow status names clear AA on their chip for every swatch in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const fallback = /function _workflowSwatch\(color\)\s*\{\s*return WORKFLOW_COLOR_SWATCHES\[color\] \|\| '([^']+)';/.exec(BOARD);
  assert.ok(fallback, 'task-board.js _workflowSwatch() fallback not found');
  const swatches = [...Object.entries(WORKFLOW_COLOR_SWATCHES), ['unknown token', fallback[1]]];

  const CHIP = '.settings-wf-chip';
  const NAME = '.settings-wf-chip-name';
  const tint = /^color-mix\(in srgb, (.+) (\d+(?:\.\d+)?)%, transparent\)$/.exec(ruleValue(CHIP, 'background') ?? '');
  assert.ok(tint, `${CHIP} background is no longer a translucent color-mix() tint`);
  assert.match(tint[1], /^var\(--wf-color\b/, 'the chip tint must stay the row swatch');
  assert.match(ruleValue('.settings-wf-chip-color', 'background') ?? '', /^var\(--wf-color\b/, 'the colour dot must stay the row swatch');

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const palette = layeredPalette(id, values, darkIds);
    const dialog = resolveColor(ruleValue('.settings-panel', 'background'), palette);
    for (const [name, swatch] of swatches) {
      const v = { ...palette, '--wf-color': swatch, '--wf-ink': value(CHIP, '--wf-ink') };
      const ink = resolveColor(value(NAME, 'color'), v);
      for (const [ground, bg] of [
        ['tinted chip', mixHex(resolveColor(tint[1], v), dialog, Number(tint[2]))],
        ['rename field', resolveColor(value(`${NAME}:focus`, 'background'), v)],
      ]) {
        const ratio = contrastRatio(ink, bg);
        assert.ok(ratio >= 4.5, `${id} ${name} status name on its ${ground} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
      }
    }
  }
});

// (TPT9118) Status pills: the board card's status select, the .status chip (chat proposal cards,
// card previews, the parent-task pane, the manual-task preview), the to-do drawer's select and the
// Task Edit header select. Each tints its --status-color swatch (set inline from statusColor()) and
// paints the name in an ink derived from it; the old ink, the swatch 65% toward black, sat under
// 4.5:1 on its own tint in every light palette. The tint is mixed into an opaque --c-bg-card, so the
// pill's ground is the same on open and closed cards, proposal tints and the modal header. This
// checks every swatch, plus each rule's own var() fallback, on that ground in every palette.
test('status pill names clear AA on their tint for every swatch in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const PILLS = ['.status-select', '.card-status-select', '.drawer-status', '.status', '.modal-top-bar .modal-status-select'];
  const TINT = /^color-mix\(in srgb, var\(--status-color, #[0-9a-f]{3,6}\) \d+(?:\.\d+)?%, var\(--c-bg-card\)\)$/i;

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const palette = layeredPalette(id, values, darkIds);
    for (const pill of PILLS) {
      const bgExpr = value(pill, 'background-color');
      const inkExpr = value(pill, 'color');
      assert.ok(bgExpr && inkExpr, `${id} ${pill} has no background-color or color rule`);
      assert.match(bgExpr, TINT, `${id} ${pill} must tint --status-color into the opaque --c-bg-card`);
      assert.match(inkExpr, /var\(--status-color\b/, `${id} ${pill} ink must stay derived from the swatch`);
      const fallbacks = new Set([...`${bgExpr} ${inkExpr}`.matchAll(/var\(--status-color, (#[0-9a-f]{3,6})\)/gi)].map((m) => m[1]));
      const cases = [
        ...Object.entries(WORKFLOW_COLOR_SWATCHES).map(([name, swatch]) => [name, { ...palette, '--status-color': swatch }]),
        ...[...fallbacks].map((hex) => [`unset --status-color (${hex})`, palette]),
      ];
      for (const [name, v] of cases) {
        const ratio = contrastRatio(resolveColor(inkExpr, v), resolveColor(bgExpr, v));
        assert.ok(ratio >= 4.5, `${id} ${pill} ${name} status name is ${ratio.toFixed(2)}:1 on its tint; expected at least 4.5:1`);
      }
    }
  }
});

// (TPT9458) The Trello import wizard's card rows (openTrelloWizard() in task-board.js) end in two
// 11px chips: the card's list name and its Open/Done state. The Open/Done badge is a status pill:
// each state names a palette colour in --status-color, and the badge takes the board status pill's
// tint (mixed into the opaque --c-bg-card) and ink. The list name is a neutral chip on palette
// tokens. The chips used to paint white on fixed fills (Done 2.20:1, Open 3.54:1) and fade the
// list chip to 0.8 (4.3:1 in every light palette). This composites each chip over every row
// ground it can sit on (the list's own ground at rest, the hover and the selected tints over it)
// at whatever opacity the sheet gives it, and needs 4.5:1 in every palette.
test('Trello wizard card badges clear AA on every row ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const ROW = '.trello-wizard-card-item';
  const STATUS = '.trello-card-status-badge';
  const LIST = '.trello-card-list-badge';
  const STATES = [['Done', 'done'], ['Open', 'open']];
  const TOKEN = /^var\(--c-[\w-]+\)$/;

  // The wizard marks each row's state with one of the two classes the colour rules key on.
  assert.match(BOARD, /class="trello-card-status-badge \$\{c\.dueComplete \? 'done' : 'open'\}"/, 'the card row lost its done/open badge class');
  assert.match(BOARD, /class="trello-card-list-badge"/, 'the card row lost its list badge');

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    // A row tint is an rgba() token composited over the list ground under it.
    const paint = (expr, ground) => {
      const tint = resolveTintExpr(expr, v);
      return /^rgba\(/.test(tint) ? compositeOver(tint.replace(/\s+/g, ''), ground) : resolveColor(expr, v);
    };
    const list = resolveColor(value('.trello-wizard-card-list', 'background'), v);
    const rows = {
      resting: list,
      hovered: paint(value(`${ROW}:hover`, 'background'), list),
      selected: paint(value(`${ROW}.selected`, 'background'), list),
    };
    const chips = [
      ...STATES.map(([label, state]) => {
        const sel = `${STATUS}.${state}`;
        const swatch = ruleValue(sel, '--status-color');
        return {
          label: `${label} badge`,
          fill: value(sel, 'background') ?? value(sel, 'background-color') ?? value(STATUS, 'background') ?? value(STATUS, 'background-color'),
          ink: value(sel, 'color') ?? value(STATUS, 'color'),
          opacity: value(sel, 'opacity') ?? value(STATUS, 'opacity'),
          values: swatch ? { ...v, '--status-color': resolveColor(swatch, v) } : v,
        };
      }),
      { label: 'list badge', fill: value(LIST, 'background'), ink: value(LIST, 'color'), opacity: value(LIST, 'opacity'), values: v },
    ];
    for (const chip of chips) {
      assert.ok(chip.fill && chip.ink, `${id} Trello ${chip.label} has no fill or text colour`);
      const o = resolveOpacity(chip.opacity, chip.values) * 100;
      const fill = resolveColor(chip.fill, chip.values);
      const ink = resolveColor(chip.ink, chip.values);
      for (const [row, ground] of Object.entries(rows)) {
        const ratio = contrastRatio(mixHex(ink, ground, o), mixHex(fill, ground, o));
        assert.ok(ratio >= 4.5, `${id} Trello ${chip.label} on a ${row} row is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
      }
    }
  }

  // Palette colours only, so a new palette is covered without a rule of its own. Each state names
  // a palette token and nothing else; the badge paints the board status pill's tint and ink.
  for (const [label, state] of STATES) {
    const sel = `${STATUS}.${state}`;
    assert.match(ruleValue(sel, '--status-color') ?? '', TOKEN, `the ${label} badge must name a palette colour in --status-color`);
    for (const prop of ['background', 'background-color', 'color', 'opacity']) {
      assert.equal(ruleValue(sel, prop), null, `the ${label} badge rule names a colour only; it must not set ${prop}`);
    }
  }
  for (const prefix of ['', '.theme-dark ']) {
    assert.equal(ruleValue(`${prefix}${STATUS}`, 'background'), null, `${prefix}${STATUS} must not set a background over the status pill tint`);
    assert.equal(ruleValue(`${prefix}${STATUS}`, 'opacity'), null, `${prefix}${STATUS} must not fade`);
    for (const prop of ['background-color', 'color']) {
      const pill = ruleValue(`${prefix}.card-status-select`, prop);
      assert.ok(pill, `${prefix}.card-status-select has no ${prop}`);
      assert.equal(ruleValue(`${prefix}${STATUS}`, prop), pill, `${prefix}${STATUS} ${prop} must be the board status pill's`);
    }
  }
  for (const prop of ['background', 'color']) {
    assert.match(ruleValue(LIST, prop) ?? '', TOKEN, `${LIST} ${prop} must be a palette token`);
    assert.equal(ruleValue(`.theme-dark ${LIST}`, prop), null, `${LIST} needs no dark ${prop} of its own`);
  }
  assert.equal(ruleValue(LIST, 'opacity'), null, `${LIST} must not fade`);
});

// (TPT9478) The import wizards' card and thread rows are listbox options the keyboard moves
// through. The focused row shows a solid ring of at least 2px drawn inside it, since the list
// scrolls and clips anything outside a row. WCAG 1.4.11 asks 3:1 of that ring against what it sits
// on: the list's own ground at rest, and the hover and picked-row tints over it. This resolves the
// ring on each ground in every palette. Pointer focus paints no ring (:focus-visible only), so a
// clicked row looks as it always did. Forced colours drop the row tints: there the ring takes the
// system Highlight, and the picked row keeps a Highlight edge, as the tint marked it before.
test('import wizard rows show a focus ring that clears 3:1 on every row ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const ROWS = [
    { row: '.trello-wizard-card-item', list: '.trello-wizard-card-list' },
    { row: '.gmail-wizard-thread-item', list: '.gmail-wizard-thread-list' },
  ];
  const rules = sheetRules();
  // The last `prop` the regular (or the forced-colours) rules naming `selector` exactly declare.
  const declared = (selector, prop, forced = false) => rules
    .filter((r) => r.forced === forced && r.parts.includes(selector))
    .map((r) => declaredValue(r.body, prop))
    .filter(Boolean)
    .pop() ?? null;

  for (const { row, list } of ROWS) {
    const ring = `${row}:focus-visible`;
    const outline = declared(ring, 'outline');
    assert.ok(outline, `${ring} sets no outline`);
    const [width, style, ...color] = outline.split(' ');
    assert.ok(/^\d+(?:\.\d+)?px$/.test(width) && parseFloat(width) >= 2, `${ring} is ${width} wide; expected at least 2px`);
    assert.equal(style, 'solid', `${ring} must be a solid ring`);
    const offset = declared(ring, 'outline-offset');
    assert.ok(offset !== null && parseFloat(offset) <= -parseFloat(width), `${ring} must sit inside the row (outline-offset ${offset}); the list clips anything outside it`);
    for (const pointer of [`${row}:focus`, `${row}:hover`, `${row}.selected`, row]) {
      for (const prop of ['outline', 'outline-color', 'box-shadow']) {
        assert.equal(declared(pointer, prop), null, `${pointer} must not set ${prop}: a click leaves the row's look as it was`);
      }
    }

    for (const { id, values } of themePalettes()) {
      const dark = darkIds.has(id);
      const v = layeredPalette(id, values, darkIds);
      const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
      // A row tint is an rgba() token composited over the list ground under it.
      const paint = (expr, ground) => {
        const tint = resolveTintExpr(expr, v);
        return /^rgba\(/.test(tint) ? compositeOver(tint.replace(/\s+/g, ''), ground) : resolveColor(expr, v);
      };
      const ground = resolveColor(value(list, 'background'), v);
      const grounds = {
        resting: ground,
        hovered: paint(value(`${row}:hover`, 'background'), ground),
        picked: paint(value(`${row}.selected`, 'background'), ground),
      };
      const ink = resolveColor(color.join(' '), v);
      for (const [state, bg] of Object.entries(grounds)) {
        const ratio = contrastRatio(ink, bg);
        assert.ok(ratio >= 3, `${id} ${ring} ring on a ${state} row is ${ratio.toFixed(2)}:1; expected at least 3:1`);
      }
    }

    // Palette colours only, so a new palette is covered without a rule of its own.
    assert.match(color.join(' '), /^var\(--c-[\w-]+\)$/, `${ring} must paint a palette token`);
    assert.equal(ruleValue(`.theme-dark ${ring}`, 'outline'), null, `${ring} needs no dark ring of its own`);
    assert.equal(declared(ring, 'outline-color', true), 'Highlight', `${ring} must take Highlight under forced colours`);
    assert.match(declared(`${row}.selected`, 'border-inline-start', true) ?? '', /\bsolid Highlight$/, `${row}.selected must keep a Highlight edge under forced colours, where its tint is dropped`);
  }
});

// (TPT9484) The rows of the File and Import… menus (embed-menu.js, import-menu.js) take the focus
// from the keyboard. The focused row shows a solid ring of at least 2px drawn inside it (the
// artifact list scrolls and would clip anything outside a row). WCAG 1.4.11 asks 3:1 of that ring
// against what it sits on: the menu's ground just outside the row, and inside it the tint the
// focused row paints, or the hover tint while the pointer rests on it. This resolves the ring on
// each ground in every palette. Pointer focus paints no ring (:focus-visible only), and forced
// colours, which drop the tints, repaint the ring in Highlight.
test('menu rows show a focus ring that clears 3:1 on the menu ground and the row tints in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const MENU = '.import-submenu';
  const ROW = '.import-submenu-item';
  const RING = `${ROW}:focus-visible`;
  const rules = sheetRules();
  // The last `prop` the regular (or the forced-colours) rules naming `selector` exactly declare.
  const declared = (selector, prop, forced = false) => rules
    .filter((r) => r.forced === forced && r.parts.includes(selector))
    .map((r) => declaredValue(r.body, prop))
    .filter(Boolean)
    .pop() ?? null;

  const outline = declared(RING, 'outline');
  assert.ok(outline, `${RING} sets no outline`);
  const [width, style, ...color] = outline.split(' ');
  assert.ok(/^\d+(?:\.\d+)?px$/.test(width) && parseFloat(width) >= 2, `${RING} is ${width} wide; expected at least 2px`);
  assert.equal(style, 'solid', `${RING} must be a solid ring`);
  const offset = declared(RING, 'outline-offset');
  assert.ok(offset !== null && parseFloat(offset) <= -parseFloat(width), `${RING} must sit inside the row (outline-offset ${offset})`);
  assert.equal(declared(`${ROW}:focus`, 'outline'), 'none', `${ROW}:focus must paint no ring: a clicked row looks as it always did`);
  for (const pointer of [`${ROW}:hover`, ROW]) {
    for (const prop of ['outline', 'outline-color', 'box-shadow']) {
      assert.equal(declared(pointer, prop), null, `${pointer} must not set ${prop}`);
    }
  }
  // Palette colours only, so a new palette is covered without a rule of its own.
  assert.match(color.join(' '), /^var\(--c-[\w-]+\)$/, `${RING} must paint a palette token`);
  assert.equal(ruleValue(`.theme-dark ${RING}`, 'outline'), null, `${RING} needs no dark ring of its own`);
  assert.equal(declared(RING, 'outline-color', true), 'Highlight', `${RING} must take Highlight under forced colours`);

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    // A row tint is an rgba() token composited over the menu ground under it.
    const paint = (expr, ground) => {
      const tint = resolveTintExpr(expr, v);
      return /^rgba\(/.test(tint) ? compositeOver(tint.replace(/\s+/g, ''), ground) : resolveColor(expr, v);
    };
    const ground = resolveColor(value(MENU, 'background'), v);
    const grounds = {
      'menu ground': ground,
      'focused row': paint(value(`${ROW}:focus`, 'background'), ground),
      'hovered row': paint(value(`${ROW}:hover`, 'background'), ground),
    };
    const ink = resolveColor(color.join(' '), v);
    for (const [where, bg] of Object.entries(grounds)) {
      const ratio = contrastRatio(ink, bg);
      assert.ok(ratio >= 3, `${id} ${RING} ring on the ${where} is ${ratio.toFixed(2)}:1; expected at least 3:1`);
    }
  }
});

// (TPT9462) The import wizards' status lines (openTrelloWizard() and openGmailWizard() in
// task-board.js). An error paints --c-danger: the banner showError() appends to the modal sits on
// the modal's --c-bg-card, and the line a failed list load renders inside the card or thread list
// sits on the list's --c-bg well. An empty (or Gmail not-connected) list says so in italic
// --c-text-secondary on that well, quieter than the list's own names. The errors used to paint a
// fixed #dc2626 (2.08:1 on nord's modal, under 4.5:1 on the well in 20 of 21 palettes) and the
// empty line --c-text-muted (4.31:1 on parchment's well). This resolves each line on the ground
// the wizard renders it on, at the opacity the sheet gives it, and needs 4.5:1 in every palette.
test('import wizard error and empty lines clear AA on their ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const TOKEN = /^var\(--c-[\w-]+\)$/;
  const LINES = [
    { line: '.trello-wizard-error', ground: '.trello-wizard-modal', where: 'modal', error: true },
    { line: '.trello-wizard-error-inline', ground: '.trello-wizard-card-list', where: 'card list', error: true },
    { line: '.trello-wizard-empty', ground: '.trello-wizard-card-list', where: 'card list', names: '.trello-wizard-card-item' },
    { line: '.gmail-wizard-error', ground: '.gmail-wizard-modal', where: 'modal', error: true },
    { line: '.gmail-wizard-error-inline', ground: '.gmail-wizard-thread-list', where: 'thread list', error: true },
    { line: '.gmail-wizard-empty', ground: '.gmail-wizard-thread-list', where: 'thread list', names: '.gmail-wizard-thread-subject' },
  ];

  // Each line is rendered where the table says it sits: the banners into the modal, the inline
  // and empty lines as the whole content of the list, and no line brings a colour of its own.
  for (const wizard of ['trello', 'gmail']) {
    const banner = new RegExp(`el\\.className = '${wizard}-wizard-error';\\s*modal\\.appendChild\\(el\\);`);
    assert.match(BOARD, banner, `${wizard} showError() no longer appends its banner to the modal`);
    const list = wizard === 'trello' ? 'cardList' : 'threadList';
    for (const kind of ['error-inline', 'empty']) {
      const cls = `${wizard}-wizard-${kind}`;
      const uses = BOARD.split(`class="${cls}"`).length - 1;
      const inList = BOARD.split(`${list}.innerHTML = \`<p class="${cls}">`).length - 1;
      assert.ok(uses > 0, `task-board.js renders no .${cls} line`);
      assert.equal(inList, uses, `every .${cls} line must be the whole content of ${list}`);
    }
    assert.doesNotMatch(BOARD, new RegExp(`${list}\\.innerHTML = \`<p class="${wizard}-wizard-error"`), `a ${list} error must use .${wizard}-wizard-error-inline, the rule for the list's ground`);
  }
  assert.doesNotMatch(BOARD, /class="(?:trello|gmail)-wizard-(?:error|error-inline|empty)"[^>]*style="[^"]*color/, 'a wizard status line must take its colour from styles.css');

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    for (const { line, ground, where, names } of LINES) {
      const ink = value(line, 'color');
      assert.ok(ink, `${line} has no text colour`);
      const bg = resolveColor(value(ground, 'background'), v);
      const o = resolveOpacity(value(line, 'opacity'), v) * 100;
      const ratio = contrastRatio(mixHex(resolveColor(ink, v), bg, o), bg);
      assert.ok(ratio >= 4.5, `${id} ${line} on the ${where} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
      if (names) {
        const name = contrastRatio(resolveColor(value(names, 'color'), v), bg);
        assert.ok(ratio < name, `${id} ${line} (${ratio.toFixed(2)}:1) must read quieter than the list's ${names} names (${name.toFixed(2)}:1)`);
      }
    }
  }

  // Palette colours only, so a new palette is covered without a rule of its own.
  for (const { line, ground, error, names } of LINES) {
    assert.match(ruleValue(line, 'color') ?? '', error ? /^var\(--c-danger\)$/ : TOKEN, `${line} must paint ${error ? '--c-danger' : 'a palette token'}`);
    assert.equal(ruleValue(`.theme-dark ${line}`, 'color'), null, `${line} needs no dark colour of its own`);
    assert.match(ruleValue(ground, 'background') ?? '', TOKEN, `${ground} must paint a palette token`);
    if (names) assert.equal(ruleValue(line, 'font-style'), 'italic', `${line} must stay italic`);
  }
});

// (TPT9466) The rest of the import wizards' list text (openTrelloWizard() and openGmailWizard() in
// task-board.js). A Gmail thread row (renderThreadList()) stacks the subject, a meta line
// (sender · date) and a snippet on the thread list's --c-bg well: bare at rest, under the
// --c-primary-lighter tint when hovered and under the --c-primary-light tint when selected. A
// project's brand colour (brand-accents.js) repaints those tints; the darkest a light palette can
// get is black's, the lightest a dark palette can get is white's. Each list opens on its loading
// line ("Loading cards…", "Loading recent threads…") on the same well, while the same class is also
// the first step's whole body ("Checking …") on the modal's --c-bg-card. The meta line was
// --c-text-muted (3.74:1 on parchment's selected row), the snippet --c-text-faint (2.40:1 on
// espresso's) and the loading lines in the lists --c-text-muted (4.31:1 on parchment's well). This
// composites every line over every ground it sits on, at the opacity the sheet gives it, and needs
// 4.5:1 in every palette. A resting or hovered row reads subject, meta, snippet in falling
// contrast; the selected row's subject is its accent, and the snippet is the quietest line of every
// row. A list's loading line reads like the empty line that may replace it.
test('import wizard thread rows and loading lines clear AA on every ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const LIST = '.gmail-wizard-thread-list';
  const ROW = '.gmail-wizard-thread-item';
  const LINES = ['subject', 'meta', 'snippet'].map((part) => `.gmail-wizard-thread-${part}`);
  const [SUBJECT, META, SNIPPET] = LINES;
  const STATES = [['resting', null], ['hovered', `${ROW}:hover`], ['selected', `${ROW}.selected`]];
  const LOADING = [
    { wizard: 'trello', list: '.trello-wizard-card-list' },
    { wizard: 'gmail', list: '.gmail-wizard-thread-list' },
  ];
  const TOKEN = /^var\(--c-[\w-]+\)$/;
  const PALETTE = /^(?:var\(--c-[\w-]+\)|color-mix\(in srgb, var\(--c-[\w-]+\) \d+%, var\(--c-[\w-]+\)\))$/;

  // Where each line is rendered: a thread row holds its subject, meta line and snippet in that
  // order; each list opens on its loading line; the same class is the first step's whole body,
  // inside the modal; and no line brings a colour of its own.
  assert.match(BOARD, /class="gmail-wizard-thread-item"[^>]*>[\s\S]{0,200}?class="gmail-wizard-thread-subject"[\s\S]{0,300}?class="gmail-wizard-thread-meta"[\s\S]{0,300}?class="gmail-wizard-thread-snippet"/,
    'a thread row lost its subject, meta and snippet lines');
  for (const { wizard, list } of LOADING) {
    assert.match(BOARD, new RegExp(`class="${list.slice(1)}"[^>]*><div class="${wizard}-wizard-loading">`), `${list} no longer opens on its loading line`);
    assert.match(BOARD, new RegExp(`body\\.innerHTML = \`<div class="${wizard}-wizard-loading">`), `the ${wizard} wizard no longer opens on its loading line`);
    assert.match(BOARD, new RegExp(`<div class="${wizard}-wizard-modal"><div class="${wizard}-wizard-body">`), `the ${wizard} wizard's body left its modal`);
    for (const prop of ['background', 'background-color']) {
      assert.equal(ruleValue(`.${wizard}-wizard-body`, prop), null, `.${wizard}-wizard-body must show the modal's ground`);
    }
  }
  assert.doesNotMatch(BOARD, /class="(?:gmail-wizard-thread-(?:subject|meta|snippet)|(?:trello|gmail)-wizard-loading)"[^>]*style=/, 'a wizard list line must take its colour from styles.css');

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const own = layeredPalette(id, values, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const surface = (token) => resolveColor(`var(${token})`, own);
    const brand = brandAccentTokens([dark ? '#FFFFFF' : '#000000'], {
      dark, text: surface('--c-text'), card: surface('--c-bg-card'), bg: surface('--c-bg'),
      subNav: surface('--c-bg-sub-nav'), navBg: surface('--c-nav-bg'), tier: surface('--c-bg-tier'),
    });
    // The palette's own accents, then the brand tint that moves the row grounds furthest.
    for (const [accents, v] of [['', own], [` under a ${dark ? 'white' : 'black'} brand tint`, { ...own, ...brand }]]) {
      const well = resolveColor(value(LIST, 'background'), v);
      // A row tint is an rgba() token composited over the list ground under it.
      const paint = (expr) => {
        const tint = resolveTintExpr(expr, v);
        return /^rgba\(/.test(tint) ? compositeOver(tint.replace(/\s+/g, ''), well) : resolveColor(expr, v);
      };
      for (const [state, rule] of STATES) {
        const bg = rule ? paint(value(rule, 'background')) : well;
        const rowOpacity = resolveOpacity((rule && value(rule, 'opacity')) ?? value(ROW, 'opacity'), v);
        const [subject, meta, snippet] = LINES.map((line) => {
          const ink = (rule && value(`${rule} ${line}`, 'color')) || value(line, 'color');
          assert.ok(ink, `${line} has no text colour`);
          const o = resolveOpacity((rule && value(`${rule} ${line}`, 'opacity')) ?? value(line, 'opacity'), v) * rowOpacity * 100;
          const ratio = contrastRatio(mixHex(resolveColor(ink, v), bg, o), bg);
          assert.ok(ratio >= 4.5, `${id} ${line} on a ${state} row${accents} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
          return ratio;
        });
        if (state !== 'selected') {
          assert.ok(subject > meta, `${id} ${META} (${meta.toFixed(2)}:1) must read quieter than ${SUBJECT} (${subject.toFixed(2)}:1) on a ${state} row${accents}`);
        }
        assert.ok(meta > snippet, `${id} ${SNIPPET} (${snippet.toFixed(2)}:1) must read quieter than ${META} (${meta.toFixed(2)}:1) on a ${state} row${accents}`);
      }
    }
    for (const { wizard, list } of LOADING) {
      const line = `.${wizard}-wizard-loading`;
      const inList = `${list} ${line}`;
      const placements = [
        ['list', value(inList, 'color') || value(line, 'color'), value(inList, 'opacity') ?? value(line, 'opacity'), list],
        ['modal', value(line, 'color'), value(line, 'opacity'), `.${wizard}-wizard-modal`],
      ];
      for (const [where, ink, opacity, ground] of placements) {
        assert.ok(ink, `${line} has no text colour`);
        const bg = resolveColor(value(ground, 'background'), own);
        const o = resolveOpacity(opacity, own) * 100;
        const ratio = contrastRatio(mixHex(resolveColor(ink, own), bg, o), bg);
        assert.ok(ratio >= 4.5, `${id} ${line} on the ${where} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
      }
    }
  }

  // The subject is the heaviest and largest line of a row, whatever its colour.
  const weight = (sel) => Number(ruleValue(sel, 'font-weight') ?? 400);
  for (const line of [META, SNIPPET]) {
    assert.ok(weight(SUBJECT) > weight(line), `${SUBJECT} must be heavier than ${line}`);
    assert.ok(parseFloat(ruleValue(SUBJECT, 'font-size')) > parseFloat(ruleValue(line, 'font-size')), `${SUBJECT} must be larger than ${line}`);
  }
  // A list's loading line takes the colour, type and inset of the empty line, so the swap moves nothing.
  for (const { wizard, list } of LOADING) {
    const line = `.${wizard}-wizard-loading`;
    const empty = `.${wizard}-wizard-empty`;
    const style = (prop) => ruleValue(`${list} ${line}`, prop) ?? ruleValue(line, prop);
    for (const prop of ['color', 'font-size', 'font-style']) {
      assert.equal(style(prop), ruleValue(empty, prop), `${list} ${line} ${prop} must be the empty line's`);
    }
    assert.equal(style('padding'), ruleValue(empty, 'margin'), `${list} ${line} must sit where the empty line does`);
  }

  // Palette colours only (a token, or a mix of two), so a new palette is covered without a rule of
  // its own; and no rule but those checked above colours or fades a line or paints a row ground.
  const CHECKED = [...LINES, ...LINES.map((line) => `${ROW}.selected ${line}`),
    ...LOADING.flatMap(({ wizard, list }) => [`.${wizard}-wizard-loading`, `${list} .${wizard}-wizard-loading`])];
  for (const sel of CHECKED) {
    assert.match(ruleValue(sel, 'color') ?? '', PALETTE, `${sel} must paint a palette token or a mix of two`);
    assert.equal(ruleValue(`.theme-dark ${sel}`, 'color'), null, `${sel} needs no dark colour of its own`);
  }
  assert.match(ruleValue(LIST, 'background') ?? '', TOKEN, `${LIST} must paint a palette token`);
  for (const { parts, body } of CLEAN_RULES) {
    const paints = /(?:^|[;\s])(?:color|opacity)\s*:/.test(body);
    const grounds = /(?:^|[;\s])background(?:-color)?\s*:/.test(body);
    for (const part of parts) {
      const last = lastCompound(part);
      if (paints && /\.(?:gmail-wizard-thread-(?:subject|meta|snippet)|(?:trello|gmail)-wizard-loading)(?![\w-])/.test(last)) {
        assert.ok(CHECKED.includes(part), `${part} colours an import wizard line this test does not check`);
      }
      if (grounds && /\.gmail-wizard-thread-item(?![\w-])/.test(last)) {
        assert.ok([`${ROW}:hover`, `${ROW}.selected`].includes(part), `${part} paints a thread row ground this test does not check`);
      }
    }
  }
});

// (TPT9120) Status select chevrons. The board card's select and the Task Edit header select drew
// their dropdown chevron as a data-URI stroke in a fixed #666, which cannot follow the theme: it sat
// at 1.01–2.36:1 on the pill in every dark palette, under the 3:1 WCAG 1.4.11 asks of a graphic that
// identifies a control. The chevron is now two gradient strokes in currentColor, the pill's ink.
// The first test resolves every colour a chevron paints (gradient stops, or a data-URI's stroke and
// fill) and needs 3:1 on the pill fill for every swatch and fallback in every palette. Contextual
// rules (hover controls, phone width, :disabled, .theme-dark) may move or remove the strokes, but may
// only draw in currentColor, and must give each stroke its own background-position: a single
// position stacks both arms on one spot.
const CHEVRON_PILLS = ['.status-select', '.card-status-select', '.modal-top-bar .modal-status-select'];

// The chevron pill a selector targets, or null.
function chevronPillOf(selector) {
  if (/\.modal-status-select(?![\w-])/.test(selector)) {
    return /\.modal-top-bar(?![\w-])/.test(selector) ? '.modal-top-bar .modal-status-select' : null;
  }
  if (/\.card-status-select(?![\w-])/.test(selector)) return '.card-status-select';
  if (/\.status-select(?![\w-])/.test(selector)) return '.status-select';
  return null;
}

// Top-level whitespace-separated tokens of a CSS value; parenthesised groups stay whole.
function valueTokens(text) {
  const out = [];
  let depth = 0;
  let token = '';
  for (const ch of text.trim()) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && /\s/.test(ch)) {
      if (token) out.push(token);
      token = '';
    } else {
      token += ch;
    }
  }
  if (token) out.push(token);
  return out;
}

// The colours a background-image value paints: gradient colour stops, and a data-URI SVG's stroke
// and fill attributes. `transparent` and `none` paint nothing and are left out.
function imagePaints(image) {
  const paints = [];
  for (const layer of splitArgs(image)) {
    const fn = /^([\w-]+)\(([\s\S]*)\)$/.exec(layer);
    assert.ok(fn, `unreadable background-image layer: ${layer}`);
    if (fn[1] === 'url') {
      const svg = decodeURIComponent(fn[2].trim().replace(/^(["'])([\s\S]*)\1$/, '$2'));
      for (const m of svg.matchAll(/\b(?:stroke|fill)=["']([^"']+)["']/g)) {
        if (m[1] !== 'none') paints.push({ color: m[1], image: true });
      }
      continue;
    }
    assert.match(fn[1], /-gradient$/, `unsupported background-image layer: ${layer}`);
    for (const stop of splitArgs(fn[2])) {
      const [first] = valueTokens(stop);
      // A direction, angle or shape prelude, or a bare colour hint, is not a colour stop.
      if (/^(?:to|from|at|circle|ellipse|(?:closest|farthest)-(?:side|corner))$/.test(first)) continue;
      if (/^(?:-?[\d.]|calc\()/.test(first) || /^transparent$/i.test(first)) continue;
      paints.push({ color: first, image: false });
    }
  }
  return paints;
}

// One chevron paint's colour on a pill. currentColor is the pill's ink, except inside a data-URI SVG:
// an image cannot see the page's `color`, so its currentColor is the SVG's initial black.
function paintColor(paint, inkExpr, values) {
  if (/^currentcolor$/i.test(paint.color)) return paint.image ? '#000000' : resolveColor(inkExpr, values);
  return resolveColor(paint.color, values);
}

// The last `prop` a rule body declares, whitespace collapsed, or null.
function declaredValue(body, prop) {
  let value = null;
  for (const d of body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))) value = d[1].trim().replace(/\s+/g, ' ');
  return value;
}

// The background image a rule body sets: its background-image, else the url() and gradient layers of
// a background shorthand ('none' when it names none: the shorthand resets the image), else null.
function declaredImage(body) {
  const shorthand = declaredValue(body, 'background');
  return declaredValue(body, 'background-image')
    ?? (shorthand && (splitArgs(shorthand).flatMap((layer) => valueTokens(layer).filter((t) => /^(?:url|[\w-]*gradient)\(/.test(t))).join(', ') || 'none'));
}

test('status select chevrons clear 3:1 on the pill for every swatch in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const palette = layeredPalette(id, values, darkIds);
    for (const pill of CHEVRON_PILLS) {
      const image = value(pill, 'background-image');
      assert.ok(image && image !== 'none', `${id} ${pill} lost its dropdown chevron`);
      const paints = imagePaints(image);
      assert.ok(paints.length, `${id} ${pill} chevron paints nothing`);
      const bgExpr = value(pill, 'background-color');
      const inkExpr = value(pill, 'color');
      const fallbacks = new Set([...`${bgExpr} ${inkExpr}`.matchAll(/var\(--status-color, (#[0-9a-f]{3,6})\)/gi)].map((m) => m[1]));
      const cases = [
        ...Object.entries(WORKFLOW_COLOR_SWATCHES).map(([name, swatch]) => [name, { ...palette, '--status-color': swatch }]),
        ...[...fallbacks].map((hex) => [`unset --status-color (${hex})`, palette]),
      ];
      for (const [name, v] of cases) {
        const fill = resolveColor(bgExpr, v);
        for (const paint of paints) {
          const ratio = contrastRatio(paintColor(paint, inkExpr, v), fill);
          assert.ok(ratio >= 3, `${id} ${pill} ${name} chevron (${paint.color}) is ${ratio.toFixed(2)}:1 on the pill; expected at least 3:1`);
        }
      }
    }
  }
});

test('status select chevron rules draw in currentColor and position every stroke', () => {
  const strokes = Object.fromEntries(CHEVRON_PILLS.map((pill) => [pill, splitArgs(ruleValue(pill, 'background-image') ?? 'none').length]));
  let checked = 0;
  for (const { parts, body } of CLEAN_RULES) {
    for (const selector of parts) {
      const pill = chevronPillOf(selector);
      if (!pill) continue;
      const image = declaredImage(body);
      if (image === 'none') {
        assert.match(selector, /:disabled\b/, `${selector} removes the status select chevron; only the :disabled state may`);
      } else if (image && !CHEVRON_PILLS.includes(selector)) {
        for (const paint of imagePaints(image)) {
          assert.ok(!paint.image && /^currentcolor$/i.test(paint.color), `${selector} draws its chevron in ${paint.color}; a contextual chevron rule must use currentColor (the pill ink)`);
        }
      }
      const position = declaredValue(body, 'background-position');
      if (position) {
        checked++;
        assert.equal(splitArgs(position).length, strokes[pill], `${selector} background-position "${position}" must give each of the ${strokes[pill]} chevron strokes its own position`);
      }
    }
  }
  assert.ok(checked >= 4, `expected the base, hover-controls, modal and phone-width chevron positions; found ${checked}`);
  assert.equal(ruleValue('.modal-top-bar .modal-status-select:disabled', 'background-image'), 'none', 'the read-only header select must keep hiding its chevron');
});

// (TPT9124) Settings dialog select chevrons. The dialog's row selects (.settings-row-control >
// select) and the Workflow add form's colour select drew the same fixed-#666 data-URI chevron as the
// status selects, at 2.18–2.97:1 on their --c-bg field in seven dark palettes. They now use the
// TPT9120 strokes in currentColor, the field's own text colour. The first test needs every chevron
// paint to be currentColor and to clear 3:1 on the field in every palette. The second covers every
// other rule that styles these selects (a state, a theme or width override, a select's own id): it
// may not remove or repaint the strokes, and a background-position must place each stroke.
const SETTINGS_SELECTS = ['.settings-row-control > select', '.settings-wf-add-color'];
const SETTINGS_SELECT_IDS = [...TEMPLATE.matchAll(/<select\b[^>]*\bid="(settings-[\w-]+)"/g)].map((m) => m[1]);

// Whether a selector styles a Settings select: its last compound names the colour select's class or
// one of the dialog's select ids, or is a `select` under a .settings-* or #settings-* ancestor.
function stylesSettingsSelect(selector) {
  const subject = lastCompound(selector);
  if (/\.settings-wf-add-color(?![\w-])/.test(subject)) return true;
  if (SETTINGS_SELECT_IDS.some((id) => new RegExp(`#${id}(?![\\w-])`).test(subject))) return true;
  return /^select(?![\w-])/.test(subject) && /[.#]settings-[\w-]/.test(selector.slice(0, -subject.length));
}

// A Settings chevron paint as a failure message names it. Inside a data-URI image even currentColor
// is not the field's colour (see paintColor()).
const settingsPaintLabel = (paint) => (paint.image ? `${paint.color} inside a data-URI image` : paint.color);
const SETTINGS_PAINT_RULE = "it must be a currentColor gradient stroke (the field's text colour)";

test('Settings select chevrons paint only currentColor and clear 3:1 on the field in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));

  for (const { id, values } of themePalettes()) {
    const dark = darkIds.has(id);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const palette = layeredPalette(id, values, darkIds);
    for (const sel of SETTINGS_SELECTS) {
      const image = value(sel, 'background-image');
      assert.ok(image && image !== 'none', `${id} ${sel} lost its dropdown chevron`);
      const paints = imagePaints(image);
      assert.ok(paints.length, `${id} ${sel} chevron paints nothing`);
      const bgExpr = value(sel, 'background-color');
      const inkExpr = value(sel, 'color');
      assert.ok(bgExpr && inkExpr, `${id} ${sel} has no background-color or color rule`);
      const field = resolveColor(bgExpr, palette);
      for (const paint of paints) {
        assert.ok(!paint.image && /^currentcolor$/i.test(paint.color), `${id} ${sel} chevron paints ${settingsPaintLabel(paint)}; ${SETTINGS_PAINT_RULE}`);
        const ratio = contrastRatio(paintColor(paint, inkExpr, palette), field);
        assert.ok(ratio >= 3, `${id} ${sel} chevron is ${ratio.toFixed(2)}:1 on the field; expected at least 3:1`);
      }
    }
  }
});

test('no rule removes, repaints or stacks the Settings select chevron strokes', () => {
  assert.ok(SETTINGS_SELECT_IDS.includes('settings-theme-select'), 'template.html Settings select ids not found');
  const [strokes, ...others] = SETTINGS_SELECTS.map((sel) => splitArgs(ruleValue(sel, 'background-image') ?? 'none').length);
  assert.ok(others.every((n) => n === strokes), 'the Settings selects must share one chevron');
  let checked = 0;
  for (const { parts, body } of CLEAN_RULES) {
    for (const selector of parts) {
      if (!stylesSettingsSelect(selector)) continue;
      const image = declaredImage(body);
      assert.notEqual(image, 'none', `${selector} removes the Settings select chevron`);
      for (const paint of image ? imagePaints(image) : []) {
        assert.ok(!paint.image && /^currentcolor$/i.test(paint.color), `${selector} draws the Settings select chevron in ${settingsPaintLabel(paint)}; ${SETTINGS_PAINT_RULE}`);
      }
      const position = declaredValue(body, 'background-position');
      if (position) {
        checked++;
        assert.equal(splitArgs(position).length, strokes, `${selector} background-position "${position}" must give each of the ${strokes} chevron strokes its own position`);
      }
    }
  }
  assert.ok(checked >= SETTINGS_SELECTS.length, `expected a chevron position for each Settings select; found ${checked}`);
});

// Forced colours (Windows contrast themes) compute a gradient background-image to none, so the
// strokes vanish there. Each Settings select must hand the arrow back to the native control inside
// an @media (forced-colors: active) block.
const UNCOMMENTED_CSS = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

// Every innermost rule of the sheet, comments stripped, with its source offset. `forced` marks a rule
// inside an @media (forced-colors: active) block, nested media queries included.
function sheetRules() {
  const css = UNCOMMENTED_CSS;
  const blocks = [];
  for (const m of css.matchAll(/@media\s*\(\s*forced-colors\s*:\s*active\s*\)\s*\{/g)) {
    const start = m.index + m[0].length;
    let end = start;
    for (let depth = 1; end < css.length && depth; end++) depth += css[end] === '{' ? 1 : css[end] === '}' ? -1 : 0;
    blocks.push([start, end]);
  }
  return [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)].map((m) => ({
    offset: m.index,
    parts: splitArgs(m[1].trim()).map((p) => p.replace(/\s+/g, ' ')),
    body: m[2],
    forced: blocks.some(([start, end]) => m.index >= start && m.index < end),
  }));
}

// The last appearance a forced-colours block gives each selector, as { value, offset }.
function forcedAppearance() {
  const out = new Map();
  for (const { offset, parts, body, forced } of sheetRules()) {
    const value = forced && declaredValue(body, 'appearance');
    if (value) for (const part of parts) out.set(part, { value, offset });
  }
  return out;
}

test('Settings selects get the native arrow back under forced colours', () => {
  const native = forcedAppearance();
  for (const sel of SETTINGS_SELECTS) {
    assert.equal(native.get(sel)?.value, 'auto', `${sel} must set appearance: auto under @media (forced-colors: active), where its gradient chevron is dropped`);
  }
});

// (TPT9127) The status selects' TPT9120 strokes are gradients too, so they vanish under forced colours
// the same way. Each status select must set appearance: auto in a forced-colours block, and that rule
// must win the cascade: no other rule may set the select's appearance at a higher specificity, or at
// the same specificity later in the sheet. The read-only header select shows no arrow outside forced
// colours, so the block keeps it at appearance: none.
test('status selects get the native arrow back under forced colours', () => {
  const native = forcedAppearance();
  const rules = sheetRules();
  let compared = 0;
  for (const pill of CHEVRON_PILLS) {
    const own = native.get(pill);
    assert.equal(own?.value, 'auto', `${pill} must set appearance: auto under @media (forced-colors: active), where its gradient chevron is dropped`);
    for (const { offset, parts, body, forced } of rules) {
      if (forced || !declaredValue(body, 'appearance')) continue;
      for (const selector of parts) {
        if (chevronPillOf(selector) !== pill || /:disabled\b/.test(selector)) continue;
        compared++;
        const order = compareSpecificity(specificity(selector), specificity(pill));
        assert.ok(order < 0 || (order === 0 && offset < own.offset), `${selector} sets the appearance of ${pill} after or above its forced-colours rule, so the native arrow loses the cascade`);
      }
    }
  }
  assert.ok(compared >= CHEVRON_PILLS.length, `expected each status select's own appearance: none rule; compared ${compared}`);
  const readOnly = '.modal-top-bar .modal-status-select:disabled';
  assert.equal(native.get(readOnly)?.value, 'none', `${readOnly} must keep appearance: none under forced colours, as the read-only header select shows no arrow`);
});

// (TPT9130) The proposal card's sprint select draws its chevron as TPT299 gradient triangles, which
// vanish under forced colours too. It must set appearance: auto in a forced-colours block whose rule
// wins the cascade over every other appearance rule on the select, and give back the right padding
// the triangles needed, since the native control reserves its own room for the arrow.
test('the proposal sprint select gets the native arrow back under forced colours', () => {
  const sel = '.preview-step-select';
  const own = forcedAppearance().get(sel);
  assert.equal(own?.value, 'auto', `${sel} must set appearance: auto under @media (forced-colors: active), where its gradient chevron is dropped`);
  const rules = sheetRules();
  let compared = 0;
  for (const { offset, parts, body, forced } of rules) {
    if (forced || !declaredValue(body, 'appearance')) continue;
    for (const selector of parts) {
      if (!/\.preview-step-select(?![\w-])/.test(lastCompound(selector))) continue;
      compared++;
      const order = compareSpecificity(specificity(selector), specificity(sel));
      assert.ok(order < 0 || (order === 0 && offset < own.offset), `${selector} sets the appearance of ${sel} after or above its forced-colours rule, so the native arrow loses the cascade`);
    }
  }
  assert.ok(compared >= 1, `expected the sprint select's own appearance: none rule; compared ${compared}`);
  const meta = '.card.preview-card .card-preview-meta .preview-step-select';
  const padding = rules.filter((r) => r.forced && r.parts.includes(meta)).map((r) => declaredValue(r.body, 'padding-right')).filter(Boolean).pop();
  assert.equal(padding, 'var(--card-ctrl-pad-x)', `${meta} must drop its right padding to the .card-ctl inline padding under forced colours`);
});

// (TPT9131, TPT9661) The board's Status, People and Objectives filter chevrons are mask-image ::after boxes painted with
// background-color, which forced colours turn into Canvas, the ground colour. Each chevron must take
// a foreground system colour in a forced-colours block, and for every other rule that paints the
// chevron (the .active and :hover states included) a forced-colours rule must win the cascade: a
// higher specificity, or the same specificity later in the sheet.
test('the board filter chevrons keep a system colour under forced colours', () => {
  const SYSTEM_INK = /^(ButtonText|CanvasText|FieldText)$/i;
  const rules = sheetRules();
  const paint = (body) => declaredValue(body, 'background-color') ?? declaredValue(body, 'background');
  for (const name of ['status', 'people', 'objective']) {
    const chevron = new RegExp(`\\.${name}-filter-wrap(?![\\w-])[^ >+~]*::after$`);
    const forced = [];
    let compared = 0;
    for (const { offset, parts, body, forced: inForced } of rules) {
      const value = paint(body);
      if (!value) continue;
      for (const selector of parts) {
        if (!chevron.test(lastCompound(selector))) continue;
        if (inForced) {
          assert.match(value, SYSTEM_INK, `${selector} paints the chevron ${value} under forced colours; expected ButtonText, CanvasText or FieldText`);
          forced.push({ selector, offset });
        }
      }
    }
    const base = `.${name}-filter-wrap::after`;
    assert.ok(forced.some((f) => f.selector === base), `${base} must take a system colour under @media (forced-colors: active), where its background-color is forced to Canvas`);
    for (const { offset, parts, body, forced: inForced } of rules) {
      if (inForced || !paint(body)) continue;
      for (const selector of parts) {
        if (!chevron.test(lastCompound(selector))) continue;
        compared++;
        const wins = forced.some((f) => {
          const order = compareSpecificity(specificity(f.selector), specificity(selector));
          return order > 0 || (order === 0 && f.offset > offset);
        });
        assert.ok(wins, `${selector} paints the ${name} filter chevron after or above every forced-colours rule, so the chevron vanishes under forced colours`);
      }
    }
    assert.ok(compared >= 2, `expected the ${name} filter chevron's rest and .active/:hover paint rules; compared ${compared}`);
  }
});

// (TPT9511) The Task Edit General tab's one field control (.modal-field-control, styles.css C1298
// block): Sprint, Member Assignee, Agent, Permission mode, Cowboy-Coding mode, Tags and Dependencies
// share its box, ground and chevron. The chevron is two --c-text strokes, not currentColor: the
// closed member combobox's input text is transparent and the chevron must stay. The chip fields
// (--chips) and a disabled or read-only control draw none.
const FIELD_CONTROL = '.modal-fields .modal-field-control';
const FIELD_CONTROL_CHIPS = '.modal-fields .modal-field-control--chips';
const FIELD_CONTROL_DISABLED = [
  '.modal-fields .modal-field-control:disabled',
  '.modal-fields .agent-picker--disabled > .modal-field-control',
  '.modal-fields .modal-field-control--chips:has(> input:disabled)',
];

test('Task Edit field controls share one box and a chevron that clears 3:1 on their ground in every palette', () => {
  assert.equal(ruleValue(FIELD_CONTROL, 'height'), 'var(--modal-field-control-height)');
  assert.equal(ruleValue(FIELD_CONTROL, 'border-radius'), 'var(--modal-field-control-radius)');
  assert.equal(ruleValue(FIELD_CONTROL, 'border'), '1px solid var(--c-border-input)');
  assert.equal(ruleValue(FIELD_CONTROL, 'background-color'), 'var(--c-bg-sub-nav)');
  assert.equal(ruleValue(FIELD_CONTROL, 'width'), '100%');
  assert.equal(ruleValue(FIELD_CONTROL, 'appearance'), 'none');
  const image = ruleValue(FIELD_CONTROL, 'background-image');
  const paints = imagePaints(image);
  assert.equal(splitArgs(image).length, 2, 'two chevron strokes');
  assert.equal(splitArgs(ruleValue(FIELD_CONTROL, 'background-position')).length, 2, 'a position per stroke');
  assert.ok(paints.length && paints.every((p) => !p.image && p.color === 'var(--c-text)'), `the chevron must be drawn in var(--c-text); found ${paints.map((p) => p.color).join(', ')}`);
  assert.equal(ruleValue(FIELD_CONTROL_CHIPS, 'background-image'), 'none', 'the chip fields draw no chevron');
  for (const sel of FIELD_CONTROL_DISABLED) assert.equal(ruleValue(sel, 'background-image'), 'none', `${sel} must hide the chevron`);

  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const { id, values } of themePalettes()) {
    const palette = layeredPalette(id, values, darkIds);
    const ratio = contrastRatio(resolveColor('var(--c-text)', palette), resolveColor('var(--c-bg-sub-nav)', palette));
    assert.ok(ratio >= 3, `${id} field chevron is ${ratio.toFixed(2)}:1 on --c-bg-sub-nav; expected at least 3:1`);
  }
});

// A Task Edit-scoped rule that sets a background on one of these controls must not outrank the
// shared rule, or it would repaint the ground or drop the chevron (a background shorthand resets
// the image): the shared rules carry .modal-field-control themselves.
test('no Task Edit rule outranks the shared field control ground and chevron', () => {
  const scope = /\.(?:modal-fields|task-edit-panel|modal-field-row|modal-field-group)(?![\w-])/;
  const control = /(?:^|[.\s>+~])(?:select|sprint-combo-input|agent-picker-trigger|member-combo-input|permission-mode-select-trigger|modal-tags|modal-deps)(?![\w-])/;
  const base = specificity(FIELD_CONTROL);
  let scanned = 0;
  for (const { parts, body, forced } of sheetRules()) {
    if (forced || !(declaredValue(body, 'background') || declaredValue(body, 'background-image') || declaredValue(body, 'background-color'))) continue;
    for (const selector of parts) {
      if (!scope.test(selector) || !control.test(lastCompound(selector)) || /\.modal-field-control/.test(selector)) continue;
      scanned++;
      assert.ok(compareSpecificity(specificity(selector), base) < 0, `${selector} sets a background at or above ${FIELD_CONTROL}`);
    }
  }
  assert.ok(scanned >= 1, 'expected the C1298 select rule among the scanned rules');
});

// Forced colours drop the gradient strokes. The Cowboy-Coding select gets the native arrow back and
// that rule wins the cascade; the Agent and Permission mode triggers show their own carets; the
// comboboxes draw a FieldText arrow; the closed member display layer covers its forced-visible
// input text with an opaque ground.
test('Task Edit field controls keep an arrow under forced colours', () => {
  const sel = '.modal-fields select.modal-field-control';
  const own = forcedAppearance().get(sel);
  assert.equal(own?.value, 'auto', `${sel} must set appearance: auto under @media (forced-colors: active)`);
  let compared = 0;
  for (const { offset, parts, body, forced } of sheetRules()) {
    if (forced || !declaredValue(body, 'appearance')) continue;
    for (const selector of parts) {
      if (!/\.modal-field-control(?![\w-])/.test(lastCompound(selector))) continue;
      compared++;
      const order = compareSpecificity(specificity(selector), specificity(sel));
      assert.ok(order < 0 || (order === 0 && offset < own.offset), `${selector} sets the appearance of ${sel} after or above its forced-colours rule`);
    }
  }
  assert.ok(compared >= 1, 'expected the shared appearance: none rule');
  const forcedRule = (selector, prop) => sheetRules().filter((r) => r.forced && r.parts.includes(selector)).map((r) => declaredValue(r.body, prop)).filter(Boolean).pop();
  assert.equal(forcedRule(sel, 'padding-right'), 'var(--modal-field-control-pad-x)', 'the native arrow brings its own room');
  assert.equal(forcedRule('.modal-fields .modal-field-control .agent-picker-caret', 'display'), 'block');
  assert.equal(forcedRule('.modal-fields .modal-field-control .permission-mode-select-chevron', 'display'), 'block');
  assert.equal(forcedRule('.modal-fields .member-combo:has(> .modal-field-control:not(:disabled))::after', 'border'), 'solid FieldText');
  assert.equal(forcedRule('.modal-fields .member-combo:has(> .modal-field-control) > .assignee-combobox-selection', 'background-color'), 'var(--c-bg-sub-nav)');
});

// (TPT9610) Forced colours paint a compare-view run's tint (TPT9608) in the system Canvas colour, drop
// the description's gradient layer and give the run the text colour of the words around it, so the
// tint is no cue there. A forced-colours rule must strike a removed run through and underline an added
// one, as <del> and <ins> are by default, and win the cascade over every rule that sets a run's
// decoration: the regular .diff-added, .diff-removed rule sets none, which hides those lines outside
// forced colours. The rule names the bare class, so it reaches a run on every surface: the title, the
// description, raw mode, code, file references and file chips. The added run's underline sits lower
// than a link's own underline (a positive text-underline-offset), so an added word inside a link keeps
// a line of its own.
const DIFF_RUN_FORCED_LINES = { '.diff-removed': 'line-through', '.diff-added': 'underline' };
const diffRunDecoration = (body) => declaredValue(body, 'text-decoration-line') ?? declaredValue(body, 'text-decoration');

// A rule that could set the decoration of a run: one naming the run's class, or a <del>/<ins>/<span>
// rule scoped to the compare view, the Task Edit panel around it or the description markup. (TPT9612)
// Every run is a <del> or an <ins>, in the titles as in the description.
function reachesDiffRun(selector, run) {
  const target = lastCompound(selector);
  if (new RegExp(`\\${run}(?![\\w-])`).test(target)) return true;
  return /^(?:del|ins|span|\*)(?![\w-])/.test(target)
    && /(?:\.(?:diff-[\w-]+|task-edit-[\w-]+|modal-scroll-body|task-desc-md|modal-desc-display|file-ref|file-attachment-link|file-attachment-name)|#task-edit-modal)(?![\w-])/.test(selector);
}

test('compare view removed and added runs keep a line under forced colours', () => {
  const rules = sheetRules();
  const decoration = diffRunDecoration;
  const reachesRun = reachesDiffRun;
  for (const [run, line] of Object.entries(DIFF_RUN_FORCED_LINES)) {
    const own = rules.filter((r) => r.forced && r.parts.includes(run) && decoration(r.body)).pop();
    assert.ok(own, `${run} needs a text decoration under @media (forced-colors: active), where its tint is painted in Canvas`);
    const value = decoration(own.body);
    assert.ok(valueTokens(value).includes(line), `${run} must be drawn with ${line} under forced colours; found ${value}`);
    assert.notEqual(declaredValue(own.body, 'forced-color-adjust'), 'none', `${run} must let forced colours paint its line in the system text colour`);
    let compared = 0;
    for (const { offset, parts, body } of rules) {
      if (offset === own.offset || !decoration(body)) continue;
      for (const selector of parts) {
        if (!reachesRun(selector, run)) continue;
        compared++;
        const order = compareSpecificity(specificity(selector), specificity(run));
        assert.ok(order < 0 || (order === 0 && offset < own.offset), `${selector} sets the decoration of ${run} after or above its forced-colours rule, so the line loses the cascade`);
      }
    }
    assert.ok(compared >= 1, `expected the regular ${run} rule that hides the <del>/<ins> lines; compared ${compared}`);
  }
  const offset = rules.filter((r) => r.forced && r.parts.includes('.diff-added')).map((r) => declaredValue(r.body, 'text-underline-offset')).filter(Boolean).pop();
  assert.ok(/^[\d.]+(?:em|px)$/.test(offset ?? '') && parseFloat(offset) > 0, `.diff-added needs a positive text-underline-offset under forced colours, below a link's own underline; found ${offset}`);
});

// (TPT9612) A run is a <del> or an <ins> so that assistive technology hears a deletion or an
// insertion, and those elements draw a strike-through and an underline by default. Outside forced
// colours the tint is the cue and the words must look as they did as <span>s: the rule that wins a
// run's decoration there, by specificity and then source order, takes the line away.
test('compare view removed and added runs draw no line outside forced colours', () => {
  const rules = sheetRules();
  for (const run of Object.keys(DIFF_RUN_FORCED_LINES)) {
    const reaching = [];
    for (const { offset, parts, body, forced } of rules) {
      const value = !forced && diffRunDecoration(body);
      if (!value) continue;
      for (const selector of parts) if (reachesDiffRun(selector, run)) reaching.push({ selector, offset, value, rank: specificity(selector) });
    }
    const winner = reaching.sort((a, b) => compareSpecificity(a.rank, b.rank) || a.offset - b.offset).pop();
    assert.ok(winner, `no rule outside forced colours sets the decoration of ${run}, so a <del>/<ins> run keeps the browser's line`);
    assert.deepEqual(valueTokens(winner.value), ['none'], `${winner.selector} wins the decoration of ${run} outside forced colours with "${winner.value}"; a run draws no line there`);
  }
});

// (TPT652) --c-mauve / --c-green / --c-red are Catppuccin names no theme defines, so their
// Mocha fallbacks painted in every palette. (TPT675) Widened from the .setup-modal-* rules to
// every rule in styles.css. (TPT679) Generalised from those three names to every token: a
// var(--c-…) that no theme block defines paints its hard-coded fallback in every palette (or,
// with no fallback, nothing at all). Theme blocks are :root, [data-theme="…"], .theme-dark and
// .theme-dark[data-theme="…"]. A name belongs on the allowlist only when its fallback is not a
// colour and is meant to apply everywhere.
const UNDEFINED_TOKEN_ALLOWLIST = ['--c-mono'];
const THEME_BLOCK_SELECTOR = /^(?::root|\[data-theme="[^"]+"\]|\.theme-dark(?:\[data-theme="[^"]+"\])?)$/;

function cssTokenUsage() {
  const defined = new Set();
  const used = new Map();
  for (const m of CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    if (THEME_BLOCK_SELECTOR.test(selector)) {
      for (const d of m[2].matchAll(/(--c-[\w-]+)\s*:/g)) defined.add(d[1]);
    }
    for (const u of m[2].matchAll(/var\(\s*(--c-[\w-]+)/g)) {
      if (!used.has(u[1])) used.set(u[1], selector);
    }
  }
  return { defined, used };
}

test('every var(--c-…) in styles.css is defined by a theme block', () => {
  const { defined, used } = cssTokenUsage();
  const offenders = [...used]
    .filter(([name]) => !defined.has(name) && !UNDEFINED_TOKEN_ALLOWLIST.includes(name))
    .map(([name, selector]) => `${name} (first used by ${selector})`);
  assert.deepEqual(offenders, [], `styles.css uses tokens no theme defines: ${offenders.join(', ')}`);
});

test('the undefined-token allowlist holds only names still used and still undefined', () => {
  const { defined, used } = cssTokenUsage();
  for (const name of UNDEFINED_TOKEN_ALLOWLIST) {
    assert.ok(used.has(name), `${name} is allowlisted but no longer used; drop it from the allowlist`);
    assert.ok(!defined.has(name), `${name} is allowlisted but now defined; drop it from the allowlist`);
  }
});

// (TPT679) The agent notice toast and the spec chat focus ring painted Mocha literals in every
// palette; both now come from the theme, and the toast's text clears AA on its own ground.
test('agent notice toast and spec chat focus ring consume per-theme tokens', () => {
  const toast = cssBlock('\\.agent-notice-toast');
  assert.match(toast, /background:\s*var\(--c-bg-card\)/, '.agent-notice-toast lost its --c-bg-card ground');
  assert.match(toast, /(?:^|[^-\w])color:\s*var\(--c-text-secondary\)/, '.agent-notice-toast lost --c-text-secondary');
  assert.match(
    cssBlock('\\.spec-chat-input:focus'),
    /box-shadow:\s*0 0 0 2px var\(--c-primary-light\)/,
    '.spec-chat-input:focus glow must follow the palette accent'
  );
  for (const { id, values } of themePalettes()) {
    const ratio = contrastRatio(values['--c-text-secondary'], values['--c-bg-card']);
    assert.ok(ratio >= 4.5, `${id} toast text on card is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
  }
});

test('accent controls consume --c-on-primary for text, icons, dots and chevrons', () => {
  for (const selector of [
    '\\.btn-chat-send',
    '\\.modal-buttons \\.btn-confirm',
    '\\.modal-top-bar button\\.btn-modal-save',
    '\\.agent-badge--human',
    '\\.member-badge--initials',
    '\\.setup-modal-btn--primary',
  ]) {
    assert.match(cssBlock(selector), /color:\s*var\(--c-on-primary\)/, `${selector} lost its primary foreground token`);
  }

  assert.match(
    cssBlock('\\.subtask-radio:checked::after'),
    /background:\s*var\(--c-on-primary\)/,
    'checked subtask radio dot lost its primary foreground token'
  );

  for (const name of ['people', 'status']) {
    const selector = `\\.${name}-filter-wrap\\.active::after,\\s*\\.${name}-filter-wrap:hover::after`;
    assert.match(
      cssBlock(selector),
      /background-color:\s*var\(--c-on-primary\)/,
      `${name} filter chevron lost its primary foreground token`
    );
  }
});

test('the default is a light theme and the dark lists stay in sync', () => {
  const iifeDark = /var DARK\s*=\s*\{([^}]*)\}/.exec(iifeSource());
  assert.ok(iifeDark, 'IIFE has no DARK literal');
  const iifeIds = [...iifeDark[1].matchAll(/(\w+)\s*:/g)].map((m) => m[1]).sort();

  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const boardIds = [...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();

  assert.deepEqual(iifeIds, boardIds, 'template.html DARK and task-board.js _DARK_THEMES diverged');
  assert.ok(!boardIds.includes(DEFAULT_ID), 'the default theme must not be a dark id');
  assert.ok(boardIds.includes('ink'), "'ink' (TipATask dusk) must stay a dark id");
});

test('the default id has a selectable #settings-theme-select option', () => {
  assert.match(TEMPLATE, new RegExp(`<option value="${DEFAULT_ID}">TipATask dawn</option>`));
});

test('pre-paint: a profile with nothing stored paints the default, light', () => {
  const r = runPrepaint({});
  assert.equal(r.theme, DEFAULT_ID);
  assert.equal(r.dark, false);
});

test('pre-paint: a legacy empty stored value resolves to the default and is migrated', () => {
  const r = runPrepaint({ stored: '' });
  assert.equal(r.theme, DEFAULT_ID);
  assert.equal(r.stored, DEFAULT_ID);
});

test('pre-paint: a stored theme still wins over the new default', () => {
  const light = runPrepaint({ stored: 'parchment' });
  assert.equal(light.theme, 'parchment');
  assert.equal(light.dark, false);

  const dark = runPrepaint({ stored: 'mocha' });
  assert.equal(dark.theme, 'mocha');
  assert.equal(dark.dark, true);

  const dusk = runPrepaint({ stored: 'ink' });
  assert.equal(dusk.theme, 'ink');
  assert.equal(dusk.dark, true);
});

test('pre-paint: legacy color-name aliases still map forward', () => {
  assert.equal(runPrepaint({ stored: 'greenish' }).theme, 'meadow');
  assert.equal(runPrepaint({ stored: 'reddish' }).theme, 'terracotta');
});

test('pre-paint: blocked storage still paints the default instead of throwing', () => {
  const r = runPrepaint({ storageThrows: true });
  assert.equal(r.theme, DEFAULT_ID);
  assert.equal(r.dark, false);
});

test('readProjectTheme keeps project color_scheme ahead of local config, and the default last', () => {
  const m = /async function readProjectTheme\(\)\s*\{([\s\S]*?)\n\}/.exec(BOARD);
  assert.ok(m, 'readProjectTheme() not found in task-board.js');
  const body = m[1];
  const schemeAt = body.indexOf("scheme !== 'default'");
  const localAt = body.indexOf('_readLocalConfigTheme()');
  assert.ok(schemeAt !== -1, "readProjectTheme() no longer guards on scheme !== 'default'");
  assert.ok(localAt !== -1, 'readProjectTheme() no longer falls back to _readLocalConfigTheme()');
  assert.ok(schemeAt < localAt, 'project color_scheme must be consulted before the local config theme');
  assert.doesNotMatch(body, /DEFAULT_THEME|'paper'/, 'readProjectTheme() must not inject the default itself — _normalizeTheme() does');
});

test('running-session spinner button is filled from the theme accent token, after the fixed resumable green (TPT399)', () => {
  const block = cssBlock('\\.btn-claude\\.session-running');
  const hover = cssBlock('\\.btn-claude\\.session-running:hover');
  assert.match(block, /background:\s*var\(--c-primary\)/);
  assert.match(block, /border-color:\s*var\(--c-primary\)/);
  assert.match(block, /color:\s*var\(--c-on-primary/);
  assert.match(hover, /background:\s*var\(--c-primary-hover\)/);
  assert.doesNotMatch(block + hover, /#[0-9a-fA-F]{3,8}\b(?![^)]*\))/, 'no hex literal in the running rule');
  assert.ok(
    CSS.indexOf('.btn-claude.session-running {') > CSS.indexOf('.btn-claude.resumable:hover'),
    '.session-running must come after .resumable so it wins at equal specificity',
  );
});

// (TPT9139) The terminal header's permission-mode control: its pending and error states paint
// from local tokens over the theme variables (.session-mode in styles.css). Text clears 4.5:1 on
// its own tinted ground (tints composited over the card) and the state borders clear 3:1 against
// the card, in every palette; the static chip's muted text clears 4.5:1 on the card.
test('session-mode pending and error tokens clear AA contrast in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const token = (name) => {
    const value = ruleValue('.session-mode', name);
    assert.ok(value, `.session-mode has no ${name}`);
    assert.match(value, /^var\(--c-[\w-]+\)$/, `${name} must come from a theme variable, not a literal`);
    return value;
  };
  // A token that resolves to an rgba() tint is composited over the card it sits on.
  const paint = (expr, values, ground) => {
    const raw = /^var\((--[\w-]+)\)$/.exec(expr);
    const value = raw ? values[raw[1]] : expr;
    return /^rgba\(/.test(value ?? '') ? overRgba(value, ground) : resolveColor(expr, values);
  };
  const chipColor = ruleValue('.session-mode-chip', 'color');
  assert.equal(chipColor, 'var(--c-text-muted)');
  for (const { id, values: own } of themePalettes()) {
    const values = layeredPalette(id, own, darkIds);
    const card = resolveColor('var(--c-bg-card)', values);
    for (const [state, minimum] of [['pending', 4.5], ['error', 4.5]]) {
      const bg = paint(token(`--session-mode-${state}-bg`), values, card);
      const fg = paint(token(`--session-mode-${state}-fg`), values, bg);
      const border = paint(token(`--session-mode-${state}-border`), values, card);
      const text = contrastRatio(fg, bg);
      assert.ok(text >= minimum, `${id} ${state} text is ${text.toFixed(2)}:1; expected at least ${minimum}:1`);
      const edge = contrastRatio(border, card);
      assert.ok(edge >= 3, `${id} ${state} border is ${edge.toFixed(2)}:1 on the card; expected at least 3:1`);
    }
    const chip = contrastRatio(resolveColor(chipColor, values), card);
    assert.ok(chip >= 4.5, `${id} static mode chip text is ${chip.toFixed(2)}:1; expected at least 4.5:1`);
  }
  for (const state of ['pending', 'error']) {
    const rule = ruleValue(`.session-mode-${state} .permission-mode-select-trigger`, 'background');
    assert.equal(rule, `var(--session-mode-${state}-bg)`, `.session-mode-${state} paints from its token`);
    assert.equal(ruleValue(`.session-mode-${state} .permission-mode-select-trigger`, 'color'), `var(--session-mode-${state}-fg)`);
  }
});

// (TPT9165) The voice recording widget, in every palette: its timer and hint text clear 4.5:1
// on the card; the wave's gradient ends (which double as the recording dot) and the Stop glyph
// on its own tinted ground clear the 3:1 non-text minimum. The canvas reads the gradient ends with
// getPropertyValue(), so they must stay plain hexes in every theme block.
test('voice recording widget text and graphics clear contrast on the card in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  assert.match(cssBlock('\\.voice-rec-dot'), /background:\s*var\(--c-voice-wave-to\)/, 'the dot paints with the wave end');
  for (const { id, values: own } of themePalettes()) {
    const dark = darkIds.has(id);
    const values = layeredPalette(id, own, darkIds);
    const card = resolveColor(ruleValue('#voice-rec-toast', 'background'), values);
    for (const selector of ['.voice-rec-timer', '.voice-rec-hint']) {
      const ratio = contrastRatio(resolveColor(ruleValue(selector, 'color'), values), card);
      assert.ok(ratio >= 4.5, `${id} ${selector} is ${ratio.toFixed(2)}:1 on the card; expected at least 4.5:1`);
    }
    for (const token of ['--c-voice-wave-from', '--c-voice-wave-to']) {
      assert.match(values[token] ?? '', /^#[0-9a-f]{6}$/i, `${id} ${token} must be a plain hex the canvas can parse`);
      const ratio = contrastRatio(values[token], card);
      assert.ok(ratio >= 3, `${id} ${token} is ${ratio.toFixed(2)}:1 on the card; expected at least 3:1`);
    }
    const stopBg = resolveColor((dark && ruleValue('.theme-dark .voice-rec-stop', 'background')) || ruleValue('.voice-rec-stop', 'background'), values);
    const glyph = contrastRatio(resolveColor(ruleValue('.voice-rec-stop', 'color'), values), stopBg);
    assert.ok(glyph >= 3, `${id} Stop glyph is ${glyph.toFixed(2)}:1 on its button; expected at least 3:1`);
  }
});

// (TPT9268/TPT9271/TPT9283) The icon-only card Discuss button, in every palette. Its glyph clears
// 4.5:1 (above the 3:1 an icon needs) and its edge 3:1 on the open and both closed card grounds,
// at rest (transparent) and on its hover fill — the tint over the open card's own ground,
// whatever card it is on. It opens the task's chat; the card has no model menu any more.
test('card Discuss button clears contrast on every ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const BTN = '.task-card-hover-controls .btn-task-discuss';
  const edgeExpr = /var\(--[\w-]+\)/.exec(ruleValue(BTN, 'border') ?? '')?.[0];
  assert.ok(edgeExpr, 'the Discuss button draws its edge from a palette token');
  for (const { id, values: own } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, own, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const label = resolveColor(value(BTN, 'color'), v);
    const edge = resolveColor(edgeExpr, v);
    assert.equal(value(BTN, 'background'), 'transparent', `${id} Discuss at rest shows its card's ground`);
    const fillExpr = value(`${BTN}:hover`, 'background');
    const fill = /^linear-gradient\((.+), \1\), (var\(--[\w-]+\))$/.exec(fillExpr ?? '');
    assert.ok(fill, `${id} the hover fill is one tint layered over an opaque ground: ${fillExpr}`);
    const hoverFill = compositeOver(resolveTintExpr(fill[1], v), resolveColor(fill[2], v));
    const grounds = {
      open: resolveColor('var(--c-bg-card)', v),
      complete: resolveColor(value('.card[data-status-role="complete"]', 'background'), v),
      canceled: resolveColor(value('.card[data-status-role="canceled"]', 'background'), v),
    };
    for (const [name, ground] of Object.entries(grounds)) {
      const line = contrastRatio(edge, ground);
      assert.ok(line >= 3, `${id} Discuss edge on the ${name} card is ${line.toFixed(2)}:1; expected at least 3:1`);
      for (const [state, bg] of [['at rest', ground], ['hovered', hoverFill]]) {
        const text = contrastRatio(label, bg);
        assert.ok(text >= 4.5, `${id} Discuss glyph ${state} on the ${name} card is ${text.toFixed(2)}:1; expected at least 4.5:1`);
      }
    }
  }
});

// (TPT9584) The card tooltips (.card-title-tooltip, .card-btn-tooltip) float over the board. A
// title tooltip in the card's own colours, with an edge drawn in --c-border (equal to the card in
// dark palettes), read as one line with the next card's title. Their own surface must step off
// the card, their edge must clear 3:1 on every ground they can cross — the open, completed and
// canceled card, each also under the objective tint, the page and the sprint lane — and their
// text must clear 4.5:1 on their ground, in every palette.
test('card tooltips stand off every card ground and keep AA text in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const tip of ['.card-title-tooltip', '.card-btn-tooltip']) {
    assert.equal(ruleValue(tip, 'background'), 'var(--c-tooltip-bg)', `${tip} ground`);
    assert.equal(ruleValue(tip, 'color'), 'var(--c-tooltip-text)', `${tip} text`);
    assert.equal(ruleValue(tip, 'border'), '1px solid var(--c-tooltip-border)', `${tip} edge`);
  }
  for (const { id, values: own } of themePalettes()) {
    const dark = darkIds.has(id);
    const v = layeredPalette(id, own, darkIds);
    const value = (sel, prop) => (dark && ruleValue(`.theme-dark ${sel}`, prop)) || ruleValue(sel, prop);
    const ground = resolveColor('var(--c-tooltip-bg)', v);
    const text = resolveColor('var(--c-tooltip-text)', v);
    const edge = resolveColor('var(--c-tooltip-border)', v);
    const card = resolveColor('var(--c-bg-card)', v);
    const ratio = contrastRatio(text, ground);
    assert.ok(ratio >= 4.5, `${id} tooltip text ${text} on ${ground} is ${ratio.toFixed(2)}:1; expected at least 4.5:1`);
    const step = contrastRatio(ground, card);
    assert.ok(step >= 1.5, `${id} tooltip ground ${ground} on the card ${card} is ${step.toFixed(2)}:1; expected at least 1.5:1`);
    const tint = resolveTintExpr('var(--c-primary-lighter)', v);
    const cards = {
      open: card,
      complete: resolveColor(value('.card[data-status-role="complete"]', 'background'), v),
      canceled: resolveColor(value('.card[data-status-role="canceled"]', 'background'), v),
    };
    const grounds = { page: resolveColor('var(--c-bg)', v), 'sprint lane': resolveColor('var(--c-bg-tier)', v) };
    for (const [name, bg] of Object.entries(cards)) {
      grounds[`${name} card`] = bg;
      grounds[`${name} objective card`] = compositeOver(tint, bg);
    }
    for (const [name, bg] of Object.entries(grounds)) {
      const line = contrastRatio(edge, bg);
      assert.ok(line >= 3, `${id} tooltip edge ${edge} on the ${name} ${bg} is ${line.toFixed(2)}:1; expected at least 3:1`);
    }
  }
});

// The hover tint is an rgba() token (or a var() naming one).
function resolveTintExpr(expr, values) {
  let e = String(expr || '').trim();
  for (let guard = 0; /^var\(/.test(e) && guard < 5; guard++) {
    const [name, fallback] = splitArgs(/^var\((.*)\)$/.exec(e)[1]);
    e = (values[name] ?? fallback ?? '').trim();
  }
  return e;
}

// (TPT9605) The file preview's syntax colours (.file-preview-source .hljs-*, syntax-highlight.js)
// are the --c-code-* tokens, each a hue the palette already has. A token or palette change that
// drops one under 4.5:1 on either drawer ground fails here: the drawer sits on its own ground,
// the standalone chat window's drawer on the page ground. A diff's added and removed lines keep
// a text colour that clears 4.5:1 on their status tint over those grounds.
const CODE_TOKENS = ['--c-code-keyword', '--c-code-title', '--c-code-constant', '--c-code-string', '--c-code-builtin', '--c-code-comment'];
const CODE_RULES = CLEAN_RULES.filter(({ parts }) => parts.some((part) => part.startsWith('.file-preview-source ') && /\.hljs-/.test(part)));

// The last `prop` of the syntax rules that name `.hljs-<scope>` on its own (not `.hljs-meta .hljs-string`).
function codeScopeValue(scope, prop) {
  let value = null;
  const named = new RegExp(`(?:^|[\\s(,])\\.hljs-${scope}(?![\\w-])(?![^,()]*\\.hljs-)`);
  for (const { parts, body } of CODE_RULES) {
    if (!parts.some((part) => named.test(part.slice('.file-preview-source '.length)))) continue;
    for (const d of body.matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))) value = d[1].trim();
  }
  return value;
}

// A `color-mix(in srgb, X n%, transparent)` tint (through var()) composited over an opaque ground.
function tintOver(expr, values, ground) {
  let e = expr.trim();
  for (let guard = 0; /^var\(/.test(e) && guard < 5; guard++) e = values[splitArgs(/^var\((.*)\)$/.exec(e)[1])[0]].trim();
  const m = /^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*transparent\)$/.exec(e);
  assert.ok(m, `expected a color-mix() tint over transparent, got ${e}`);
  return mixHex(resolveColor(m[1], values), ground, Number(m[2]));
}

test('the --c-code-* tokens are exactly the syntax palette the preview rules colour with', () => {
  const defined = [...new Set([...CSS.matchAll(/(--c-code-[\w-]+)\s*:/g)].map((m) => m[1]))];
  assert.deepEqual(defined.sort(), [...CODE_TOKENS].sort(), 'every syntax token is guarded below');
  assert.ok(CODE_RULES.length > 0, 'styles.css colours no highlight.js scope in .file-preview-source');
  const used = new Set();
  for (const { parts, body } of CODE_RULES) {
    for (const d of body.matchAll(/(?:^|[;\s])color\s*:\s*([^;]+)/g)) {
      const value = d[1].trim();
      assert.match(value, /^(?:var\(--c-code-[\w-]+\)|var\(--c-text\)|inherit)$/,
        `${parts.join(', ')} colours with ${value}; use a --c-code-* token, the text colour or inherit`);
      used.add(value);
    }
  }
  for (const token of CODE_TOKENS) assert.ok(used.has(`var(${token})`), `no syntax rule uses ${token}`);
  for (const scope of ['keyword', 'title', 'attr', 'number', 'string', 'built_in', 'comment']) {
    assert.ok(codeScopeValue(scope, 'color'), `.hljs-${scope} has no colour`);
  }
});

test('file preview syntax colours clear AA on both drawer grounds in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const grounds = {
    drawer: ruleValue('.preview-drawer', 'background'),
    'chat window drawer': ruleValue('.task-chat-modal .preview-drawer', 'background'),
  };
  for (const [name, ground] of Object.entries(grounds)) assert.ok(ground, `the ${name} has no background`);
  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    for (const [name, groundExpr] of Object.entries(grounds)) {
      const ground = resolveColor(groundExpr, v);
      for (const token of CODE_TOKENS) {
        const ratio = contrastRatio(resolveColor(`var(${token})`, v), ground);
        assert.ok(ratio >= 4.5, `${id} ${token} is ${ratio.toFixed(2)}:1 on the ${name} ${ground}; expected at least 4.5:1`);
      }
      for (const scope of ['addition', 'deletion']) {
        const tintExpr = codeScopeValue(scope, 'background-color');
        const inkExpr = codeScopeValue(scope, 'color');
        assert.ok(tintExpr && inkExpr, `.hljs-${scope} needs a tint and a text colour`);
        const tint = tintOver(tintExpr, v, ground);
        const ratio = contrastRatio(resolveColor(inkExpr, v), tint);
        assert.ok(ratio >= 4.5, `${id} .hljs-${scope} text is ${ratio.toFixed(2)}:1 on its tint ${tint} over the ${name}; expected at least 4.5:1`);
      }
    }
  }
});

// (TPT9670) The source lines a chat link cites sit on one band (.file-preview-line-mark,
// chat-file-preview.js highlightFileLines()): the palette's warning ground in light palettes, the
// card's own lightness warmed in dark ones, a bar in the warning hue on its left edge. In every
// palette each syntax colour, the text colour and the gutter's line numbers clear 4.5:1 on the
// band, a diff line's text 4.5:1 on its tint over the band, and the bar 3:1 on the band and on
// both drawer grounds. The band itself stays apart from both grounds (OKLab distance): a band that
// melts into its ground leaves only the bar to show the lines.
function oklabDistance(a, b) {
  const [x, y] = [toOklab(a), toOklab(b)];
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

test('marked file preview lines keep every syntax colour readable and the band visible in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  // The first .file-preview-line-mark rule is the band; a later one is its forced-colours form.
  const markRules = CLEAN_RULES.filter(({ parts }) => parts.includes('.file-preview-line-mark'));
  assert.ok(markRules.length > 0, 'styles.css has no .file-preview-line-mark rule');
  const declared = (body, prop) => new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`).exec(body)?.[1].trim();
  const bandExpr = declared(markRules[0].body, 'background');
  const shadow = /^inset \d+(?:\.\d+)?px 0 (.+)$/.exec(declared(markRules[0].body, 'box-shadow') || '');
  assert.ok(bandExpr && shadow, 'the band needs a background and an inset bar');
  assert.match(CSS, /@media \(forced-colors: active\)\s*\{\s*\.file-preview-line-mark\s*\{[^}]*Highlight/,
    'under forced colours the band keeps a system-colour bar');
  const gutterInk = ruleValue('.file-preview-gutter', 'color');
  assert.match(gutterInk, /^var\(--c-code-[\w-]+\)$/, 'the line numbers use a guarded syntax ink');
  const inks = [...CODE_TOKENS, '--c-text'].map((token) => `var(${token})`);
  const grounds = {
    drawer: ruleValue('.preview-drawer', 'background'),
    'chat window drawer': ruleValue('.task-chat-modal .preview-drawer', 'background'),
  };
  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    const band = resolveColor(bandExpr, v);
    for (const ink of [...inks, gutterInk]) {
      const ratio = contrastRatio(resolveColor(ink, v), band);
      assert.ok(ratio >= 4.5, `${id} ${ink} is ${ratio.toFixed(2)}:1 on the marked lines ${band}; expected at least 4.5:1`);
    }
    for (const scope of ['addition', 'deletion']) {
      const tint = tintOver(codeScopeValue(scope, 'background-color'), v, band);
      const ratio = contrastRatio(resolveColor(codeScopeValue(scope, 'color'), v), tint);
      assert.ok(ratio >= 4.5, `${id} .hljs-${scope} text is ${ratio.toFixed(2)}:1 on its tint ${tint} over the marked lines; expected at least 4.5:1`);
    }
    const edge = resolveColor(shadow[1], v);
    const edgeRatio = contrastRatio(edge, band);
    assert.ok(edgeRatio >= 3, `${id} the bar ${edge} is ${edgeRatio.toFixed(2)}:1 on the band ${band}; expected at least 3:1`);
    for (const [name, groundExpr] of Object.entries(grounds)) {
      const ground = resolveColor(groundExpr, v);
      const onGround = contrastRatio(edge, ground);
      assert.ok(onGround >= 3, `${id} the bar ${edge} is ${onGround.toFixed(2)}:1 on the ${name} ${ground}; expected at least 3:1`);
      const apart = oklabDistance(band, ground);
      assert.ok(apart >= 0.03, `${id} the band ${band} is ${apart.toFixed(3)} from the ${name} ${ground} in OKLab; expected at least 0.03`);
    }
  }
});

// (TPT9671) The HTML preview's bar (.file-preview-html-bar, htmlPreview()) sticks over the source
// scrolling under it, so it paints the drawer's ground: each drawer rule repeats its background in
// --preview-drawer-ground. On it the sandbox note keeps the comment ink, which the syntax test above
// holds to 4.5:1 on both drawer grounds. The switch track takes the card colour, on which the other
// view's muted label clears 4.5:1 in every palette; the view in force takes the primary ink on its
// tint, which the --c-primary-text test holds to 4.5:1.
test('the HTML preview bar paints the drawer ground and keeps its switch and note readable in every palette', () => {
  for (const selector of ['.preview-drawer', '.task-chat-modal .preview-drawer']) {
    const ground = ruleValue(selector, 'background');
    assert.ok(ground, `${selector} has no background`);
    assert.equal(ruleValue(selector, '--preview-drawer-ground'), ground, `${selector} must repeat its background in --preview-drawer-ground`);
  }
  assert.match(ruleValue('.file-preview-html-bar', 'background') || '', /^var\(--preview-drawer-ground\b/);
  assert.equal(ruleValue('.file-preview-html-note', 'color'), 'var(--c-code-comment)');
  const track = ruleValue('.file-preview-views', 'background');
  assert.equal(track, 'var(--c-bg-card)');
  // The first rule for the view in force; a later one is its forced-colours form.
  const [inForce, forced] = CLEAN_RULES.filter(({ parts }) => parts.includes('.file-preview-view[aria-pressed="true"]'));
  assert.match(inForce?.body || '', /(?:^|[;\s])color:\s*var\(--c-primary-text\)\s*;/);
  assert.match(inForce.body, /(?:^|[;\s])background:\s*var\(--c-primary-light\)\s*;/);
  assert.match(forced?.body || '', /background:\s*Highlight;[\s\S]*color:\s*HighlightText;/, 'forced colours mark the view in force');
  const muted = ruleValue('.file-preview-view', 'color');
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const { id, values } of themePalettes()) {
    const v = layeredPalette(id, values, darkIds);
    const ratio = contrastRatio(resolveColor(muted, v), resolveColor(track, v));
    assert.ok(ratio >= 4.5, `${id} the other view's label ${muted} is ${ratio.toFixed(2)}:1 on the switch track; expected at least 4.5:1`);
  }
});

// (TPT9608) The Task Edit compare view (a modified proposal shown beside the current task) marks a
// removed run .diff-removed on the --c-diff-del-bg tint and an added run .diff-added on
// --c-diff-add-bg. The title's runs sit on whatever is under .diff-title-display (it has no ground of
// its own); the description's sit on .modal-desc-display, or inside it in an inline code chip, a
// fenced block, a file reference or a file chip. In every palette a run's text clears 4.5:1 on its
// tint over each of those grounds, and the tint stays its status tint: the change cue.
const DIFF_RUN_TINTS = { '.diff-removed': '--c-diff-del-bg', '.diff-added': '--c-diff-add-bg' };
const DIFF_TITLE_ANCESTRY = ['.diff-title-display', '.diff-col', '.diff-header-row', '.modal-scroll-body', '.task-edit-panel'];
const DIFF_DESC_GROUNDS = {
  description: '.modal-desc-display',
  'inline code chip': '.task-desc-md code',
  'fenced block': '.task-desc-md pre code',
  'file reference': '.task-desc-md .file-ref',
  'file chip': 'a.file-attachment-link',
};

// What a run paints over `ground`: its tint (a color-mix() over transparent), alone or layered over a
// ground of its own (linear-gradient(T, T), G).
function diffRunPaint(background, values, ground) {
  const layered = /^linear-gradient\((.+), \1\), (var\(--[\w-]+\))$/.exec(background);
  if (layered) return tintOver(layered[1], values, resolveColor(layered[2], values));
  assert.equal(valueTokens(background).length, 1, `unexpected run background: ${background}`);
  return tintOver(background, values, ground);
}

test('compare view removed and added runs clear AA on their tint over every ground in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const guarded = new Set(Object.keys(DIFF_RUN_TINTS).flatMap((run) => [run, `.modal-desc-display ${run}`]));
  for (const { parts } of CLEAN_RULES) {
    for (const part of parts) {
      if (/\.diff-(?:added|removed)(?![\w-])/.test(part)) assert.ok(guarded.has(part), `${part} styles a compare-view run outside this guard`);
    }
  }
  const titleGround = DIFF_TITLE_ANCESTRY.map((selector) => ruleValue(selector, 'background') ?? ruleValue(selector, 'background-color')).find(Boolean);
  assert.ok(titleGround, 'nothing under .diff-title-display has a background');
  const descGrounds = Object.entries(DIFF_DESC_GROUNDS).map(([name, selector]) => {
    const ground = ruleValue(selector, 'background');
    assert.ok(ground, `${selector} has no background`);
    return [name, ground];
  });
  for (const [run, tint] of Object.entries(DIFF_RUN_TINTS)) {
    const surfaces = [
      { where: 'title', ink: ruleValue(run, 'color'), background: ruleValue(run, 'background'), grounds: [['title', titleGround]] },
      {
        where: 'description',
        ink: ruleValue(`.modal-desc-display ${run}`, 'color') ?? ruleValue(run, 'color'),
        background: ruleValue(`.modal-desc-display ${run}`, 'background') ?? ruleValue(run, 'background'),
        grounds: descGrounds,
      },
    ];
    for (const { where, ink, background } of surfaces) {
      assert.ok(ink && background, `${run} in the ${where} needs a text colour and a background`);
      assert.match(background, new RegExp(`var\\(${tint}\\)`), `${run} in the ${where} lost its ${tint} tint`);
    }
    for (const { id, values } of themePalettes()) {
      const v = layeredPalette(id, values, darkIds);
      for (const { where, ink, background, grounds } of surfaces) {
        const fg = resolveColor(ink, v);
        for (const [name, groundExpr] of grounds) {
          const ground = resolveColor(groundExpr, v);
          const paint = diffRunPaint(background, v, ground);
          const ratio = contrastRatio(fg, paint);
          assert.ok(ratio >= 4.5, `${id} ${run} text in the ${where} is ${ratio.toFixed(2)}:1 on ${paint} over the ${name} ${ground}; expected at least 4.5:1`);
        }
      }
    }
  }
});

// (TPT9609) Tag and dependency chips in a diff: the Task Edit compare view's meta row
// (task-edit-modal.js _renderDiffMetaRow(): .tag-chip on the row's ground) and the spec chat's tag
// diff (spec-chat.js _renderTagDiffRow(): .tag-badge on the suggestion card). A removed chip carries
// .tag-diff-removed, an added one .tag-diff-added, an unchanged one neither. In every palette, and
// under the extreme brand tint, each chip's text clears 4.5:1 on what the chip paints over its
// surface's ground, at whatever opacity the chip and its surface have. A removed chip stays struck
// through on its --c-diff-del-bg tint; an added chip keeps its --c-diff-add-bg tint and an outline at
// 3:1 or more on the ground and on the chip. Those two cues also survive forced colours. An applied
// suggestion card (.spec-suggestion-card--applied) fades as a whole: an inactive record.
const TAG_DIFF_CHIPS = [
  {
    where: 'compare view meta row',
    chip: '.tag-chip',
    ancestry: ['.diff-meta-item', '.diff-meta-row'],
    base: ['.tag-chip', '.diff-meta-row .tag-chip'],
  },
  {
    where: 'spec chat card',
    chip: '.tag-badge',
    ancestry: ['.card-tags', '.spec-diff-col', '.spec-diff-row', '.spec-suggestion-body', '.spec-suggestion-card'],
    base: ['.tag-badge'],
  },
];
const TAG_DIFF_MODIFIERS = { removed: '.tag-diff-removed', added: '.tag-diff-added' };
const TAG_DIFF_LONGHANDS = ['background-color', 'background-image', 'outline-color', 'outline-style', 'outline-width', 'text-decoration-line'];

// Every innermost rule with the @media condition around it (null outside any), comments stripped.
function mediaScopedRules() {
  const blocks = [];
  for (const m of UNCOMMENTED_CSS.matchAll(/@media\s*([^{]+)\{/g)) {
    const start = m.index + m[0].length;
    let end = start;
    for (let depth = 1; end < UNCOMMENTED_CSS.length && depth; end++) {
      depth += UNCOMMENTED_CSS[end] === '{' ? 1 : UNCOMMENTED_CSS[end] === '}' ? -1 : 0;
    }
    blocks.push({ start, end, query: m[1].trim() });
  }
  return [...UNCOMMENTED_CSS.matchAll(/([^{}]*)\{([^{}]*)\}/g)].map((m, index) => ({
    index,
    parts: splitArgs(m[1].trim()).map((p) => p.replace(/\s+/g, ' ')),
    body: m[2],
    media: blocks.filter(({ start, end }) => m.index >= start && m.index < end).map(({ query }) => query).pop() ?? null,
  }));
}

// The value of `prop` that wins among the rules outside @media whose selector is one of `selectors`:
// higher specificity, then later in the sheet.
function cascadeValue(rules, selectors, prop) {
  let best = null;
  for (const { index, parts, body, media } of rules) {
    if (media) continue;
    for (const part of parts) {
      if (!selectors.includes(part)) continue;
      const value = declaredValue(body, prop);
      if (value === null) continue;
      const candidate = { value, specificity: specificity(part), index };
      if (!best || (compareSpecificity(candidate.specificity, best.specificity) || candidate.index - best.index) >= 0) best = candidate;
    }
  }
  return best?.value ?? null;
}

// One colour painted over an opaque ground: an rgba() token, a color-mix() toward transparent, or opaque.
function paintOver(expr, values, ground) {
  const e = resolveTintExpr(expr, values);
  if (/^rgba\(/.test(e)) return overRgba(e, ground);
  if (/,\s*transparent\)$/.test(e)) return tintOver(e, values, ground);
  return resolveColor(e, values);
}

// What a background shorthand paints over `ground`: its colour layer, then each solid gradient over it.
function layeredPaint(background, values, ground) {
  let paint = ground;
  for (const layer of splitArgs(background).reverse()) {
    const gradient = /^linear-gradient\((.+)\)$/.exec(layer);
    if (!gradient) {
      paint = paintOver(layer, values, paint);
      continue;
    }
    const stops = splitArgs(gradient[1]);
    assert.ok(stops.length === 2 && stops[0] === stops[1], `a diff chip layer is not a solid tint: ${layer}`);
    paint = paintOver(stops[0], values, paint);
  }
  return paint;
}

test('diff tag and dependency chips clear AA on the meta row and spec chat grounds in every palette', () => {
  const boardSet = /_DARK_THEMES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(BOARD);
  assert.ok(boardSet, 'task-board.js has no _DARK_THEMES set');
  const darkIds = new Set([...boardSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const rules = mediaScopedRules();
  const states = (chip, base) => [
    ['unchanged', base],
    ...Object.entries(TAG_DIFF_MODIFIERS).map(([state, mod]) => [state, [...base, mod, `${chip}${mod}`]]),
  ];

  // Only the selectors modelled here style a diff chip or scope a chip to its surface. Forced colours
  // repaint every colour, so a rule inside @media (forced-colors: active) may add to them.
  const modelled = new Set(TAG_DIFF_CHIPS.flatMap(({ chip, base }) => states(chip, base).flatMap(([, selectors]) => selectors)));
  for (const { parts, media } of rules) {
    if (/forced-colors/.test(media ?? '')) continue;
    for (const part of parts) {
      const last = lastCompound(part);
      const context = part.slice(0, part.length - last.length);
      const diff = /\.tag-diff-(?:added|removed)(?![\w-])/.test(part);
      const scoped = TAG_DIFF_CHIPS.some(({ chip, ancestry }) => new RegExp(`\\${chip}(?![\\w-])`).test(last)
        && ancestry.some((a) => new RegExp(`(?:^|\\s)\\${a}(?![\\w-])`).test(context)));
      // (TPT9611) A meta row chip opens with its state for screen readers ("Removed:", "Added:") in a
      // .visually-hidden span. A rule that reaches inside a chip — `.tag-chip > span`, or
      // `.diff-meta-row .tag-chip *` — could show that text or restyle the chip's own, so it counts
      // as styling a diff chip too: unscoped, or under the chip's surface.
      const inside = TAG_DIFF_CHIPS.some(({ chip, ancestry }) => {
        const at = context.search(new RegExp(`\\${chip}(?![\\w-])`));
        if (at < 0) return false;
        const before = context.slice(0, at);
        return !/[\s>+~]/.test(before) || ancestry.some((a) => new RegExp(`(?:^|\\s)\\${a}(?![\\w-])`).test(before));
      });
      if (diff || scoped || inside) {
        const what = diff || scoped ? 'styles' : 'reaches inside';
        assert.ok(modelled.has(part) && !media, `${part}${media ? ` in @media ${media}` : ''} ${what} a diff chip outside this guard`);
      }
    }
  }

  for (const { where, chip, ancestry, base } of TAG_DIFF_CHIPS) {
    const groundExpr = ancestry.map((sel) => ruleValue(sel, 'background') ?? ruleValue(sel, 'background-color')).find(Boolean);
    assert.ok(groundExpr, `nothing under the ${where} chips has a background`);
    const looks = states(chip, base).map(([state, selectors]) => {
      for (const { parts, body, media } of rules) {
        if (media || !parts.some((part) => selectors.includes(part))) continue;
        for (const prop of TAG_DIFF_LONGHANDS) {
          assert.equal(declaredValue(body, prop), null, `${parts.join(', ')} sets ${prop}; this guard reads only the shorthand`);
        }
      }
      const look = {
        state,
        ink: cascadeValue(rules, selectors, 'color'),
        background: cascadeValue(rules, selectors, 'background'),
        opacity: cascadeValue(rules, selectors, 'opacity'),
        decoration: cascadeValue(rules, selectors, 'text-decoration') ?? '',
        outline: cascadeValue(rules, selectors, 'outline'),
      };
      assert.ok(look.ink && look.background, `a ${state} ${where} chip needs a text colour and a background`);
      return look;
    });
    const removed = looks.find(({ state }) => state === 'removed');
    const added = looks.find(({ state }) => state === 'added');
    assert.match(removed.decoration, /\bline-through\b/, `a removed ${where} chip lost its strike-through`);
    assert.match(removed.background, /var\(--c-diff-del-bg\)/, `a removed ${where} chip lost its --c-diff-del-bg tint`);
    assert.match(added.background, /var\(--c-diff-add-bg\)/, `an added ${where} chip lost its --c-diff-add-bg tint`);
    assert.ok(added.outline, `an added ${where} chip lost its outline`);
    const ring = valueTokens(added.outline);
    const ringWidth = ring.find((token) => /^\d/.test(token));
    const ringColor = ring.find((token) => !/^\d/.test(token) && !/^(?:solid|dashed|dotted|double|groove|ridge|inset|outset)$/.test(token));
    assert.ok(ring.some((token) => /^(?:solid|dashed|dotted|double)$/.test(token)), `an added ${where} chip's outline ${added.outline} draws no line`);
    assert.ok(parseFloat(ringWidth) >= 1, `an added ${where} chip's outline ${added.outline} is under 1px`);
    assert.ok(ringColor, `an added ${where} chip's outline ${added.outline} names no colour`);

    for (const { id, values } of themePalettes()) {
      const dark = darkIds.has(id);
      const own = layeredPalette(id, values, darkIds);
      const surface = (token) => resolveColor(`var(${token})`, own);
      const brand = brandAccentTokens([dark ? '#FFFFFF' : '#000000'], {
        dark, text: surface('--c-text'), card: surface('--c-bg-card'), bg: surface('--c-bg'),
        subNav: surface('--c-bg-sub-nav'), navBg: surface('--c-nav-bg'), tier: surface('--c-bg-tier'),
      });
      for (const [accents, v] of [['', own], [` under a ${dark ? 'white' : 'black'} brand tint`, { ...own, ...brand }]]) {
        let backdrop = resolveColor(groundExpr, v);
        for (const sel of [...ancestry].reverse()) {
          const fade = resolveOpacity(ruleValue(sel, 'opacity'), v);
          assert.equal(fade, 1, `${id} ${sel} fades the ${where} chips to ${fade}`);
        }
        for (const { state, ink, background, opacity } of looks) {
          const alpha = resolveOpacity(opacity, v);
          const chipPaint = layeredPaint(background, v, backdrop);
          const fg = mixHex(resolveColor(ink, v), backdrop, alpha * 100);
          const paint = mixHex(chipPaint, backdrop, alpha * 100);
          const ratio = contrastRatio(fg, paint);
          assert.ok(ratio >= 4.5, `${id} ${state} ${where} chip text is ${ratio.toFixed(2)}:1 on ${paint} over ${backdrop}${accents}; expected at least 4.5:1`);
          if (state !== 'added') continue;
          const color = resolveColor(ringColor, v);
          for (const [name, next] of [['ground', backdrop], ['chip', paint]]) {
            const ringRatio = contrastRatio(color, next);
            assert.ok(ringRatio >= 3, `${id} added ${where} chip outline is ${ringRatio.toFixed(2)}:1 on the ${name} ${next}${accents}; expected at least 3:1`);
          }
        }
      }
    }
  }
});

// (TPT9611) .visually-hidden holds text only screen readers read, such as the "Removed:" or
// "Added:" that opens a diff chip in the compare view's meta row. One rule outside any @media makes
// it a 1px box clipped to nothing and taken out of the flow, so it adds no size, gap or line to the
// chip that holds it. No other rule names the class: nothing can show the text, give it room, or
// hide it from assistive technology (display: none and visibility: hidden would).
test('.visually-hidden is one out-of-flow 1px box clipped to nothing, and no other rule styles it', () => {
  const named = mediaScopedRules().filter(({ parts }) => parts.some((part) => /\.visually-hidden(?![\w-])/.test(part)));
  assert.deepEqual(named.map(({ parts, media }) => ({ parts, media })), [{ parts: ['.visually-hidden'], media: null }],
    'exactly one rule, outside any @media, styles .visually-hidden');
  const [{ body }] = named;
  const want = {
    position: 'absolute', width: '1px', height: '1px', padding: '0', border: '0',
    overflow: 'hidden', 'clip-path': 'inset(50%)', 'white-space': 'nowrap',
  };
  for (const [prop, value] of Object.entries(want)) {
    assert.equal(declaredValue(body, prop), value, `.visually-hidden must set ${prop}: ${value}`);
  }
  for (const prop of ['display', 'visibility', 'content-visibility']) {
    assert.equal(declaredValue(body, prop), null, `.visually-hidden must not set ${prop}: it would hide the text from screen readers`);
  }
});
