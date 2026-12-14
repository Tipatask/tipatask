import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// One isolated DOM process serves every runner-backed case below.
let runnerResult;
function runDomRunner() {
  if (!runnerResult) {
    const runner = new URL('./task-edit-modal-dom-runner.mjs', import.meta.url);
    runnerResult = spawnSync(process.execPath, [fileURLToPath(runner)], {
      encoding: 'utf8', timeout: 30_000,
    });
  }
  const result = runnerResult;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
}

test('Task Edit DOM flows preserve save, locks, tabs, cleanup, and task switching', () => {
  assert.match(runDomRunner().stdout, /TPT337_DOM_PASS/);
});

test('Task Edit refreshes the matching task across terminal completion and preserves unsaved fields', () => {
  assert.match(runDomRunner().stdout, /LIVE_TASK_EDIT_STATUS_PASS/);
});

test('Saving an agent assignee adds or removes Start without reopening (TPT568)', () => {
  assert.match(runDomRunner().stdout, /TPT568_START_SYNC_PASS/);
});

test('Modal Start launches its saved Pi selection and blocks failed saves (TPT9042)', () => {
  assert.match(runDomRunner().stdout, /TPT9042_PI_START_PASS/);
});

test('A rejected save says "Save failed", only a lost request says "Network error" (TPT9001)', () => {
  assert.match(runDomRunner().stdout, /TPT9001_SAVE_ERROR_LABEL_PASS/);
});

test('A failed open says "Could not open task", only a lost request says "Network error" (TPT665)', () => {
  assert.match(runDomRunner().stdout, /TPT665_OPEN_ERROR_LABEL_PASS/);
});

test('Cached Task Edit submits only text and closes cleanly after a queued save', () => {
  assert.match(runDomRunner().stdout, /TPT9516_QUEUED_EDIT_PASS/);
});

test('Compare view chips tell screen readers which tags and dependencies are removed or added, in the project language (TPT9611)', () => {
  assert.match(runDomRunner().stdout, /TPT9611_DIFF_CHIP_STATE_PASS/);
});

test('Compare view titles and raw-mode description mark changed words as <del> / <ins>, unchanged words as plain text (TPT9612)', () => {
  assert.match(runDomRunner().stdout, /TPT9612_DIFF_TITLE_SEMANTICS_PASS/);
});

test('Task Edit module imports without initializing board, cards, chat, or terminal', async () => {
  const editor = await import('./task-edit-modal.js');
  assert.equal(typeof editor.openTaskEditModal, 'function');
  assert.equal(typeof editor.configureTaskEditModal, 'function');
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./task-edit-modal.js', import.meta.url))],
    bundle: true,
    platform: 'browser',
    write: false,
    metafile: true,
    loader: { '.css': 'empty' },
  });
  const forbidden = Object.keys(result.metafile.inputs).filter(path =>
    /\/(task-board|task-card|chat-ui|console-modal)\.js$/.test(path));
  assert.deepEqual(forbidden, []);
});

test('Permission edits save overrides and inheritance, reopen, reset and refresh card shields (TPT9071)', () => {
  assert.match(runDomRunner().stdout, /TPT9071_PERMISSION_MODE_PASS/);
});

test('Cowboy-coding mode shows only in Bypass, clears when the mode leaves it and re-tips the card (TPT9161)', () => {
  assert.match(runDomRunner().stdout, /TPT9161_COWBOY_MODE_PASS/);
});

test('A read-only Task Edit keeps dependency chips without a remove button once the task list lands (TPT9512)', () => {
  assert.match(runDomRunner().stdout, /TPT9512_READONLY_DEPS_PASS/);
});

test('Task Edit ranks exact keys first, explains blocked dependencies and accepts only available rows', () => {
  assert.match(runDomRunner().stdout, /DEPENDENCY_CYCLE_PICKER_PASS/);
});
