import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// (TPT9457) One isolated DOM process (task-edit-agent-menu-dom-runner.mjs) drives the real Task
// Edit modal's Agent field; each case below reads its pass marker.
let runnerResult;
function runDomRunner() {
  if (!runnerResult) {
    const runner = new URL('./task-edit-agent-menu-dom-runner.mjs', import.meta.url);
    runnerResult = spawnSync(process.execPath, [fileURLToPath(runner)], {
      encoding: 'utf8', timeout: 60_000,
    });
  }
  const result = runnerResult;
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result;
}

test('Task Edit Agent field: the bulk bar\'s model/effort flyout menu, saved to the task and read back on reopen, disabled when locked', () => {
  assert.match(runDomRunner().stdout, /TPT9457_TASK_EDIT_AGENT_MENU_PASS/);
});

// (TPT9497) The menu is two levels deep: an agent row opens its models, a Claude Code or Codex
// model row its effort levels.
test('Task Edit Agent field: one pass through agent, model and effort sets all three, and every agent\'s flyouts check what the task keeps for it', () => {
  assert.match(runDomRunner().stdout, /TPT9497_TASK_EDIT_TWO_LEVEL_PASS/);
});

// (TPT9498) The checks are pre-loaded: the task's own values beside its agent, the remembered picks
// everywhere else.
test('Task Edit Agent field: a saved model and effort are checked, another agent opens on the model last picked for it and its models on the agent\'s last effort, and a model row saves that effort', () => {
  assert.match(runDomRunner().stdout, /TPT9498_TASK_EDIT_REMEMBERED_PASS/);
});

test('Task Edit Agent field: captions, Project default rows and the hint render in en, uk, zh and es', () => {
  assert.match(runDomRunner().stdout, /TPT9457_TASK_EDIT_AGENT_MENU_LOCALES_PASS/);
});
