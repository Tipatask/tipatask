// (TPT9614) The Task Edit compare view, stacked at 768px and below: each column keeps a floor of
// its own. Two grid rows that shared the header row's one 6rem floor let a column squeezed below
// its label and title paint over the next one. There .diff-header-row and .diff-col now keep no box
// (display: contents), so each column's parts are the modal body's own flex items: the label row,
// the whole title and the description editor never give way, a description gives way down to
// three lines (or its whole text when shorter), and below that floor .modal-scroll-body scrolls.
// Side by side the columns share the rows of the modal body's own grid instead
// (task-edit-modal-side-floor.test.js). happy-dom computes no cascade or layout, so this file reads
// the rules, sliced by their own blocks; the layout itself is checked in a real browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const withoutComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '');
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

// The one max-width: 768px block that stacks the compare columns.
function stackedBlock() {
  const bodies = [...css.matchAll(/@media \(max-width: 768px\) \{/g)].map(m => block(css, m.index + m[0].length - 1));
  const stacked = bodies.filter(body => /\.diff-header-row \{ grid-template-columns: 1fr; \}/.test(body));
  assert.equal(stacked.length, 1, 'one max-width: 768px block stacks the compare columns');
  return stacked[0];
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

test('stacked, .diff-header-row and .diff-col keep no box, and no shared row floor is left', () => {
  const stacked = rules(stackedBlock());
  assert.equal(declared(stacked, '.modal-scroll-body > .diff-header-row', 'display'), 'contents');
  assert.equal(declared(stacked, COL, 'display'), 'contents');
  for (const property of ['flex', 'min-height', 'grid-template-rows', 'grid-auto-rows']) {
    assert.equal(declared(stacked, '.modal-scroll-body > .diff-header-row', property), undefined, property);
  }
});

test('stacked, the label row, the whole title, the title input and the description editor never give way', () => {
  const stacked = rules(stackedBlock());
  for (const part of ['.diff-col-label', '.diff-title-display', '.modal-title-input', '.modal-desc-edit-wrap']) {
    assert.equal(declared(stacked, `${COL} > ${part}`, 'flex-shrink'), '0', part);
  }
});

test('stacked, a description gives way to three lines or its whole text; the editor keeps three lines', () => {
  const stacked = rules(stackedBlock());
  // The floors are border-box heights: three lines plus the box's own padding and border.
  assert.match(css, /\*, \*::before, \*::after \{ box-sizing: border-box;/);
  const display = blockEdgePx(baseRule('.modal-desc-display'));
  const textarea = blockEdgePx(baseRule('.modal-desc-textarea'));
  assert.equal(declared(stacked, `${COL} > .modal-desc-display`, 'flex'), '1 1 auto');
  assert.equal(declared(stacked, `${COL} > .modal-desc-display`, 'min-height'),
    `calc-size(max-content, min(size, 3lh + ${display}px))`);
  assert.equal(declared(stacked, `${COL} > .modal-desc-edit-wrap > .modal-desc-textarea`, 'min-height'),
    `calc(3lh + ${textarea}px)`);
});

test('stacked, the margins stand in for the grid gap and the header row margin', () => {
  const stacked = rules(stackedBlock());
  const row = baseRule('.diff-header-row');
  const descMargin = baseRule('.modal-desc-display').get('margin-bottom');
  assert.equal(declared(stacked, `${COL}[data-diff-side="old"] > .modal-desc-display`, 'margin-bottom'),
    `calc(${descMargin} + ${row.get('gap')})`);
  assert.equal(declared(stacked, `${COL}[data-diff-side="new"] > .modal-desc-display`, 'margin-bottom'),
    `${parseFloat(descMargin) + parseFloat(row.get('margin-bottom'))}px`);
  assert.equal(declared(stacked, `${COL} > .modal-desc-edit-wrap`, 'margin-bottom'), row.get('margin-bottom'));
});

test('display: contents only in the two layout blocks, and no header row floor shared by both columns', () => {
  // The other layout block is the side-by-side one (task-edit-modal-side-floor.test.js).
  const sides = [...css.matchAll(/@media \(width > 768px\) \{/g)].map(m => block(css, m.index + m[0].length - 1))
    .filter(body => body.includes('.modal-scroll-body:has(> .diff-header-row) {'));
  assert.equal(sides.length, 1, 'the side-by-side block');
  const elsewhere = withoutComments(css.replace(stackedBlock(), '').replace(sides[0], ''));
  assert.doesNotMatch(elsewhere, /\.diff-(?:header-row|col)\b[^{}]*\{[^{}]*display:\s*contents/);
  // The TPT499 row, one floor for both columns sized to the space left, is gone.
  assert.doesNotMatch(withoutComments(css), /\.modal-scroll-body > \.diff-header-row \{[^{}]*(?:flex|min-height|grid-template-rows):/);
});

test('task-edit-modal.js: each column part is a direct child of its .diff-col, as the stacked selectors expect', () => {
  const modal = readFileSync(new URL('./task-edit-modal.js', import.meta.url), 'utf8');
  const start = modal.indexOf('const titleDescHtml = isDiffMode ? `');
  assert.ok(start > 0, 'the compare markup');
  const markup = modal.slice(start, modal.indexOf('` : `', start));
  const parentOf = [];
  const open = [];
  for (const [, closing, tag, attrs] of markup.matchAll(/<(\/?)([a-z]+)\b([^>]*)>/g)) {
    if (closing) { open.pop(); continue; }
    const cls = /class="([^" ]+)/.exec(attrs)?.[1] ?? tag;
    parentOf.push([cls, open.at(-1)]);
    if (tag !== 'input') open.push(cls);
  }
  const parents = cls => parentOf.filter(([c]) => c === cls).map(([, p]) => p);
  assert.deepEqual(parents('diff-header-row'), [undefined]);
  assert.deepEqual(parents('diff-col'), ['diff-header-row', 'diff-header-row']);
  assert.deepEqual(parents('diff-col-label'), ['diff-col', 'diff-col']);
  assert.deepEqual(parents('diff-title-display'), ['diff-col', 'diff-col']);
  assert.deepEqual(parents('modal-title-input'), ['diff-col']);
  assert.deepEqual(parents('modal-desc-display'), ['diff-col', 'diff-col']);
});
