import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// (TPT9630) The bulk action bar's layout is CSS only: styles.css picks one of three layouts from
// the width of .bulk-action-dock with container queries. CSS is not executable under node, so the
// contract between the bar's markup (task-board.js initBulkActionBar()) and those rules is
// source-scanned here; the markup itself is driven in bulk-apply-dom-runner.mjs.
const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const board = readFileSync(new URL('./task-board.js', import.meta.url), 'utf8');

// The text between the braces that open at or after `from`, matched by depth.
function braces(text, from) {
  const open = text.indexOf('{', from);
  assert.ok(open > -1, 'opening brace not found');
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i);
  }
  assert.fail('unbalanced braces');
}

// Body of the first top-level rule of the bar's region whose selector is exactly `selector`.
function rule(selector) {
  const at = region.search(new RegExp(String.raw`(^|\n)  ${selector.replace(/[.[\]()*+?^$|\\]/g, '\\$&')} \{`));
  assert.ok(at > -1, `rule ${selector} not found`);
  return braces(region, at);
}

// The bar's CSS: from its header comment to the next section.
const region = (() => {
  const start = css.indexOf('/* ── Bulk action bar (');
  const end = css.indexOf('/* ── Pointer-based drag-to-reorder', start);
  assert.ok(start > -1 && end > start, 'bulk action bar CSS region not found');
  return css.slice(start, end);
})();

// Every `@container bulk-dock (…)` block of the region: its condition and its body.
const tiers = [...region.matchAll(/@container bulk-dock ([^{]+)\{/g)].map(match => ({
  condition: match[1].trim(),
  body: braces(region, match.index),
}));

// The bar's markup template in initBulkActionBar().
const template = (() => {
  const start = board.indexOf('export function initBulkActionBar(');
  const open = board.indexOf('bar.innerHTML = `', start);
  const close = board.indexOf('`;', open);
  assert.ok(start > -1 && open > start && close > open, 'bulk bar template not found');
  return board.slice(open, close);
})();

test('the dock is the bar\'s query container, bounded to the board area, and takes no clicks itself', () => {
  const dock = rule('.bulk-action-dock');
  assert.match(dock, /container:\s*bulk-dock\s*\/\s*inline-size/);
  assert.match(dock, /position:\s*fixed/);
  assert.match(dock, /left:\s*calc\(var\(--bulk-bar-left\) \+ var\(--bulk-bar-gutter\)\)/);
  assert.match(dock, /right:\s*var\(--bulk-bar-gutter\)/);
  assert.match(dock, /pointer-events:\s*none/);
  // Fixed positioning makes the dock the stacking context: the bar's tier lives on it.
  assert.match(dock, /z-index:\s*105/);
  const bar = rule('.bulk-action-bar');
  assert.match(bar, /pointer-events:\s*auto/);
  assert.match(bar, /width:\s*max-content/);
  assert.match(bar, /max-width:\s*100%/);
  const declarations = bar.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(declarations, /overflow/, 'a scroll container would clip the assignee dropdown');
  assert.match(board, /dock\.className = 'bulk-action-dock';\s*dock\.appendChild\(bar\);/);
});

test('the layouts are container queries on the dock that leave no width uncovered or doubled', () => {
  assert.ok(tiers.length >= 3, 'medium, narrow and shared rules');
  const px = (condition, bound) => {
    const match = condition.match(new RegExp(String.raw`\(${bound}-width:\s*([\d.]+)px\)`));
    return match ? Number(match[1]) : null;
  };
  const medium = tiers.find(tier => px(tier.condition, 'min') !== null && px(tier.condition, 'max') !== null);
  assert.ok(medium, 'medium layout has both bounds');
  const narrow = tiers.find(tier => /grid-template-areas:\s*"fields fields"\s*"selection commands"/.test(tier.body));
  assert.ok(narrow, 'narrow layout puts the fields above the command row');
  const shared = tiers.find(tier => /\.bulk-action-bar \{ display: grid; \}/.test(tier.body));
  assert.ok(shared, 'medium and narrow share the stacked field rows');
  // Wide is the un-queried base; medium starts where narrow ends and ends where shared ends.
  const step = 0.02;
  assert.equal(px(narrow.condition, 'min'), null);
  assert.equal(px(medium.condition, 'min') - px(narrow.condition, 'max') <= step, true);
  assert.equal(px(medium.condition, 'min') > px(narrow.condition, 'max'), true);
  assert.equal(px(shared.condition, 'max'), px(medium.condition, 'max'));
  assert.match(medium.body, /grid-template-columns:\s*max-content minmax\(0, 1fr\) max-content/);
  assert.match(narrow.body, /grid-template-columns:\s*max-content minmax\(0, 1fr\)/);
  // No window-width breakpoint decides the layout any more: the left menu's width would skew it.
  assert.doesNotMatch(region, /@media \((?:min|max)-width:\s*1[23]\d\dpx\)/);
});

test('every group and wrapper the markup builds has a rule, and no rule names a retired one', () => {
  for (const name of ['bulk-group--selection', 'bulk-group--fields', 'bulk-group--apply', 'bulk-group--actions', 'bulk-commands', 'bulk-field-row', 'bulk-field-pair']) {
    assert.match(template, new RegExp(`class="[^"]*\\b${name}\\b`), `${name} in the markup`);
    assert.match(region, new RegExp(String.raw`\.${name}\b[^{}]*\{`), `${name} in the styles`);
  }
  for (const retired of ['bulk-group--edit', 'bulk-apply-actions']) {
    assert.doesNotMatch(template, new RegExp(retired));
    assert.doesNotMatch(css, new RegExp(String.raw`\.${retired}\b`));
  }
});

test('wide keeps one row: the button wrapper has no box, and only the fields give way', () => {
  assert.match(rule('.bulk-commands'), /display:\s*contents/);
  assert.match(rule('.bulk-action-bar'), /display:\s*flex/);
  assert.match(rule('.bulk-group--selection'), /flex:\s*0 0 auto/);
  assert.match(rule('.bulk-group--fields'), /flex:\s*0 1 auto/);
  assert.match(rule('.bulk-group--fields'), /flex-wrap:\s*wrap/);
  assert.match(rule('.bulk-group--apply'), /flex:\s*0 0 auto/);
});

test('a field row wraps whole fields and its fields share the row\'s width through their controls', () => {
  const row = rule('.bulk-field-row');
  assert.match(row, /flex-wrap:\s*wrap/);
  assert.match(row, /flex:\s*1 1 auto/);
  const field = rule('.bulk-field');
  assert.match(field, /flex:\s*1 1 auto/);
  assert.doesNotMatch(field, /flex-wrap/, 'a label never wraps away from its control');
  assert.match(rule('.bulk-field-label'), /flex:\s*none/);
  assert.match(rule('.bulk-field-label'), /white-space:\s*nowrap/);
});

test('the narrow command row hides the divider of a button group that ends a line', () => {
  const narrow = tiers.find(tier => /grid-template-areas:\s*"fields fields"/.test(tier.body));
  const commands = braces(narrow.body, narrow.body.search(/\n\s*\.bulk-commands \{/));
  assert.match(commands, /flex-flow:\s*row-reverse wrap-reverse/);
  assert.match(commands, /margin-right:\s*calc\(-1 \* var\(--bulk-cut\)\)/);
  assert.match(commands, /clip-path:\s*inset\(/);
  // Visual order stays the document's: Reset / Apply, then Start / Deps / Delete.
  assert.match(braces(narrow.body, narrow.body.search(/\n\s*\.bulk-group--actions \{/)), /order:\s*1/);
  assert.match(braces(narrow.body, narrow.body.search(/\n\s*\.bulk-group--apply \{/)), /order:\s*2/);
  assert.ok(template.indexOf('bulk-group--apply') < template.indexOf('bulk-group--actions'));
});
