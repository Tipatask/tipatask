// (TPT9613) The Task Edit modal's rendered description, and in the compare view its PROPOSED
// title, are text a screen reader reads, not buttons named "Edit description" / "Edit title" whose
// content is lost: a click on them still opens their editor, and a real button beside them, named
// by its visible text, opens it from the keyboard. The DOM half runs the real modal in its own
// process (task-edit-modal-edit-buttons-dom-runner.mjs), in English and Ukrainian; the keyboard
// and the Chromium accessibility tree are checked by scripts/probe-dialog-focus.cjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('the real modal: text fields, Edit buttons named by their text, Escape back to them (en, uk)', () => {
  const runner = new URL('./task-edit-modal-edit-buttons-dom-runner.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(runner)], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /TPT9613_EDIT_BUTTONS_PASS/);
});

test('task-edit-modal.js gives the title and description displays no button semantics', () => {
  const modal = read('./task-edit-modal.js');
  // No markup or lock-state code makes a display a button again, or names it by an aria-label.
  assert.doesNotMatch(modal, /(?:diff-title-display|modal-desc-display)[^\n]*role="button"/);
  assert.doesNotMatch(modal, /(?:descDisplay|diffTitleDisplay)\.setAttribute\('(?:role|aria-label)'/);
  // The Edit buttons are named by their visible text, from the existing strings.
  const button = modal.slice(modal.indexOf('function _editFieldButtonHtml('), modal.indexOf('function _renderTaskEditModal('));
  assert.match(button, /t\(field === 'title' \? 'modal\.editTitle' : 'modal\.editDescription'\)/);
  assert.match(button, /<span class="modal-edit-btn-label">\$\{escapeAttr\(label\)\}<\/span>/);
  assert.doesNotMatch(button, /aria-label/);
});

test('styles.css: the Edit buttons and click-to-edit cues key off data-click-to-edit, not a button role', () => {
  const styles = read('./styles.css');
  assert.doesNotMatch(styles, /\.(?:modal-desc-display|diff-title-display)\[role="button"\]/);
  assert.match(styles, /\.modal-desc-display\[data-click-to-edit\]:hover \{ border-color: var\(--c-primary\); \}/);
  assert.match(styles, /\.modal-desc-display:not\(\[data-click-to-edit\]\) \{ cursor: default; \}/);
  assert.match(styles, /\.diff-title-display\[data-click-to-edit\] \{ cursor: pointer; \}/);
  assert.match(styles, /\.modal-edit-btn\[hidden\] \{ display: none; \}/);
  assert.match(styles, /\.modal-edit-btn:focus-visible \{ outline: 2px solid var\(--c-primary-border\); outline-offset: 2px; \}/);
  assert.match(styles, /\.modal-desc-embed \.embed-menu-wrap\[hidden\] \{ display: none; \}/);
  assert.match(styles, /\.diff-col-label > \.modal-edit-btn \{ margin-left: auto; text-transform: none; letter-spacing: normal; \}/);
  // A narrow PROPOSED label row keeps its change count on one line; the button's label gives way.
  assert.match(styles, /\.diff-col-label:has\(> \.modal-edit-btn\) > \.diff-change-badge \{ white-space: nowrap; \}/);
  assert.match(styles, /\.diff-col-label > \.modal-edit-btn \{ flex-shrink: 1; min-width: 0; \}/);
  assert.match(styles, /\.diff-col-label > \.modal-edit-btn \.modal-edit-btn-label \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; \}/);
  // Stacked, a narrow PROPOSED label row wraps Edit title onto its own line, never out of the column.
  assert.match(styles, /@media \(max-width: 768px\) \{\s*\.diff-col-label:has\(> \.modal-edit-btn\) \{ flex-wrap: wrap; \}\s*\}/);
});
