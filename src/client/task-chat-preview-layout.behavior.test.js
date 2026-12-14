import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// A file preview fills the board area to the right of the left menu, including the top nav.
// The transcript keeps its place when switching between the card and the slim chat column, and
// the composer keeps working. The DOM runner executes the real task-chat.js and preview-drawer.js
// with transcript geometry emulated from the stylesheet rules pinned below.
test('the transcript keeps its place when the preview switches the layout, and the composer still sends', () => {
  const runner = new URL('./task-chat-preview-layout-dom-runner.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(runner)], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /TPT9408_PREVIEW_LAYOUT_PASS/);
});

test('the runner\'s layout emulation matches styles.css and task-chat.js', () => {
  const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
  const chat = readFileSync(new URL('./task-chat.js', import.meta.url), 'utf8');
  // The runner's slim column is the panel under the drawer's host class, filling the board area.
  const at = css.indexOf('.task-chat-modal > .task-chat-panel--with-drawer,');
  assert.ok(at >= 0, 'the board-area rule');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /position: absolute;/);
  assert.match(rule, /inset: 0;/);
  // The chat hands the drawer its layout hook, under the class the runner emulates, and (TPT9607)
  // the surface the switch moves.
  assert.match(chat, /createPreviewDrawer\(root\.querySelector\('\.task-chat-panel'\), \{\s*hostClass: 'task-chat-panel--with-drawer', onSelect: scrollToFileLine, onLayoutChange: keepTranscriptPosition,\s*surface: chatSurface,\s*\}\)/);
});
