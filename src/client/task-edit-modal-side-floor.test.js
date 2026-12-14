// (TPT9615) The Task Edit compare view, side by side above 768px: each part keeps a floor of its
// own. Each column was one flex column in one grid row, and a column's minimum is all of its
// content, so the panel's cap squeezed the columns whole: a title painted its second line under
// its description, and an open description editor ran over the row under it. Now .diff-header-row
// and .diff-col keep no box here too, and .modal-scroll-body is a two-column grid whose rows the
// two columns share: the CURRENT parts in its first column, the PROPOSED parts in its second, every
// other part across both. The label rows, the titles and the description editor keep their whole
// height, so the two titles start level; a description gives way down to three lines, or to its own
// measured height when that is shorter (--diff-desc-fit), and below those floors the body scrolls.
// happy-dom computes no cascade or layout, so this file reads the rules, sliced by their own blocks,
// and runs the measure in the real modal (task-edit-modal-side-floor-dom-runner.mjs); the layout
// itself is checked in a real browser. The stacked layout: task-edit-modal-stacked-floor.test.js.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const css = read('./styles.css');
const withoutComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '');
const BODY = '.modal-scroll-body:has(> .diff-header-row)';
const COL = '.modal-scroll-body > .diff-header-row > .diff-col';

// The body of the block whose `{` is at `open`, up to its matching `}`.
function block(source, open) {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error('unbalanced block');
}

// The rules of a body that holds no nested block: [{ selectors, decls }], whitespace normalized.
function rules(body) {
  return [...withoutComments(body).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selectorList, declarations]) => ({
    selectors: selectorList.split(',').map(s => s.trim().replace(/\s+/g, ' ')),
    decls: new Map(declarations.split(';')
      .map(d => d.split(/:(.*)/s).map(s => (s || '').trim().replace(/\s+/g, ' ')))
      .filter(([property, value]) => property && value)),
  }));
}

// The value `selector` gets for `property` from a list of rules: the last rule that declares it.
function declared(list, selector, property) {
  let value;
  for (const r of list) if (r.selectors.includes(selector) && r.decls.has(property)) value = r.decls.get(property);
  return value;
}

// The declarations of the rule that starts a line with exactly `selector` as its selector list.
function baseRule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped} \\{`, 'm').exec(css);
  assert.ok(match, `rule ${selector}`);
  return rules(`${selector} {${block(css, match.index + match[0].length - 1)}}`)[0].decls;
}

// A box's padding and border along the block axis, both sides, from its rule's px values.
function blockEdgePx(decls) {
  const px = value => {
    assert.match(value, /^\d+(?:\.\d+)?px$/, `a px value, not ${value}`);
    return parseFloat(value);
  };
  const padding = decls.get('padding').split(' ').map(px);
  const border = decls.get('border').split(' ').find(v => /^\d/.test(v));
  return padding[0] + (padding[2] ?? padding[0]) + 2 * px(border);
}

// The max-width block that stacks the compare columns, with its width.
function stackedMedia() {
  const found = [...css.matchAll(/@media \(max-width: (\d+)px\) \{/g)]
    .map(m => ({ width: Number(m[1]), body: block(css, m.index + m[0].length - 1) }))
    .filter(({ body }) => /\.diff-header-row \{ grid-template-columns: 1fr; \}/.test(body));
  assert.equal(found.length, 1, 'one max-width block stacks the compare columns');
  return found[0];
}

// The width block that lays the compare columns out side by side, with its width.
function sideMedia() {
  const found = [...css.matchAll(/@media \(width > (\d+)px\) \{/g)]
    .map(m => ({ width: Number(m[1]), body: block(css, m.index + m[0].length - 1) }))
    .filter(({ body }) => body.includes(`${BODY} {`));
  assert.equal(found.length, 1, 'one width > N block lays the compare columns out side by side');
  return found[0];
}

test('side by side is every width the stacked layout is not, fractional widths included', () => {
  assert.equal(sideMedia().width, stackedMedia().width);
});

test('side by side, the modal body is a two-column grid whose rows the two columns share', () => {
  const side = rules(sideMedia().body);
  const row = baseRule('.diff-header-row');
  assert.equal(declared(side, BODY, 'display'), 'grid');
  assert.equal(declared(side, BODY, 'grid-template-columns'), 'minmax(0, 1fr) minmax(0, 1fr)');
  // Dense: each PROPOSED part goes back up beside its CURRENT one, not under the CURRENT column.
  assert.equal(declared(side, BODY, 'grid-auto-flow'), 'row dense');
  assert.equal(declared(side, BODY, 'column-gap'), row.get('gap'), 'the header row\'s own gap between the columns');
  // Between rows the parts' own margins space them, as in the columns they had.
  for (const property of ['gap', 'row-gap']) assert.equal(declared(side, BODY, property), undefined, property);
  // Height the parts do not take never stretches their rows.
  assert.equal(declared(side, BODY, 'align-content'), 'start');
  assert.equal(declared(side, `${BODY} > *`, 'grid-column'), '1 / -1', 'every other part across both columns');
  assert.equal(declared(side, '.modal-scroll-body > .diff-header-row', 'display'), 'contents');
  assert.equal(declared(side, COL, 'display'), 'contents');
  assert.equal(declared(side, `${COL}[data-diff-side="old"] > *`, 'grid-column'), '1');
  assert.equal(declared(side, `${COL}[data-diff-side="new"] > *`, 'grid-column'), '2');
});

test('side by side, the label rows, the titles and the description editor keep their whole height', () => {
  const side = rules(sideMedia().body);
  // In a grid row min-height: auto is an item's content, as long as the item is no scroll
  // container: a scroll container's automatic minimum is 0. The title would be squeezed again.
  for (const part of ['.diff-title-display', '.modal-desc-edit-wrap']) {
    assert.equal(declared(side, `${COL} > ${part}`, 'min-height'), 'auto', part);
  }
  for (const part of ['.diff-col-label', '.diff-title-display']) {
    const base = baseRule(part);
    for (const property of ['overflow', 'overflow-y']) assert.equal(base.get(property), undefined, `${part} ${property}`);
  }
  for (const part of ['.diff-col-label', '.diff-title-display', '.modal-desc-edit-wrap']) {
    for (const property of ['overflow', 'overflow-y']) {
      assert.equal(declared(side, `${COL} > ${part}`, property), undefined, `${part} ${property}`);
    }
  }
  // A shorter PROPOSED title's input does not stretch to a taller CURRENT title's row.
  assert.equal(declared(side, `${COL} > .modal-title-input`, 'align-self'), 'start');
});

test('side by side, a description gives way to three lines or its own height; the editor keeps three lines', () => {
  const side = rules(sideMedia().body);
  const stacked = rules(stackedMedia().body);
  // The floors are border-box heights: three lines plus the box's own padding and border.
  assert.match(css, /\*, \*::before, \*::after \{ box-sizing: border-box;/);
  const three = `calc(3lh + ${blockEdgePx(baseRule('.modal-desc-display'))}px)`;
  // A grid row takes no floor from an intrinsic min-height (the stacked calc-size()), so the
  // description's own height comes measured, and three lines stand in until it does.
  assert.equal(declared(side, `${COL} > .modal-desc-display`, 'min-height'), `min(${three}, var(--diff-desc-fit, ${three}))`);
  assert.equal(declared(stacked, `${COL} > .modal-desc-display`, 'min-height'),
    `calc-size(max-content, min(size, ${three.slice('calc('.length, -1)}))`, 'the same three lines stacked');
  const textarea = `${COL} > .modal-desc-edit-wrap > .modal-desc-textarea`;
  assert.equal(declared(side, textarea, 'min-height'), `calc(3lh + ${blockEdgePx(baseRule('.modal-desc-textarea'))}px)`);
  assert.equal(declared(side, textarea, 'min-height'), declared(stacked, textarea, 'min-height'), 'as stacked');
});

test('side by side, the margins stand in for the header row margin', () => {
  const side = rules(sideMedia().body);
  const row = baseRule('.diff-header-row');
  const descMargin = baseRule('.modal-desc-display').get('margin-bottom');
  assert.equal(declared(side, `${COL} > .modal-desc-display`, 'margin-bottom'),
    `${parseFloat(descMargin) + parseFloat(row.get('margin-bottom'))}px`);
  assert.equal(declared(side, `${COL} > .modal-desc-edit-wrap`, 'margin-bottom'), row.get('margin-bottom'));
});

test('task-edit-modal.js measures side by side only, under the name the styles read', () => {
  const modal = read('./task-edit-modal.js');
  const start = modal.indexOf('function _fitDiffDescriptions(');
  assert.ok(start > 0, '_fitDiffDescriptions()');
  const fit = modal.slice(start, modal.indexOf('\nfunction ', start + 1));
  assert.match(fit, /getComputedStyle\(body\)\.display !== 'grid'\) return;/, 'the side-by-side grid, never stacked');
  assert.match(fit, /\.setProperty\('--diff-desc-fit', /);
  assert.match(sideMedia().body, /var\(--diff-desc-fit, /);
});

test('the real modal measures each compare description for its floor', () => {
  const runner = new URL('./task-edit-modal-side-floor-dom-runner.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(runner)], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /TPT9615_SIDE_FLOOR_PASS/);
});
