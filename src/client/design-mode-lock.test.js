import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Guard live re-enabling of design-mode and agent controls after a task
// returns to pending. Initial disabled state is set at render time; status
// changes must resync it without rebuilding the editor. (TPT9457) The model and
// effort are picked in the Agent picker's menu, which re-renders with the lock.

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EDIT_MODAL_PATH = path.join(CLIENT_DIR, 'task-edit-modal.js');
const editModalSrc = fs.readFileSync(EDIT_MODAL_PATH, 'utf8');

function sliceFunctionBody(src, needle) {
  const start = src.indexOf(needle);
  assert.notEqual(start, -1, `expected to find "${needle}"`);
  const end = src.indexOf('\nfunction ', start + 1);
  const end2 = src.indexOf('\nexport function ', start + 1);
  const stop = [end, end2].filter((i) => i !== -1).sort((a, b) => a - b)[0];
  return stop === undefined ? src.slice(start) : src.slice(start, stop);
}

test('_applyModalLockState() re-syncs the design-mode checkbox disabled state', () => {
  const body = sliceFunctionBody(editModalSrc, 'function _applyModalLockState(');
  assert.match(body, /\.modal-claude-design-mode/, 'expected the design-mode checkbox to be re-synced here');
  assert.match(body, /isAgentLocked\(/, 'expected the same lock predicate the render path uses');
  // (TPT179) The read-only predicate is _isModalReadOnly() = isTaskReadOnly() (teammate's task,
  // C1407) OR callbacks.readOnly; discuss-preview.test.js pins that it still wraps isTaskReadOnly().
  assert.match(body, /_isModalReadOnly\(/, 'expected the read-only predicate folded into the lock too');
  assert.match(body, /designModeCb\.disabled\s*=/, 'expected the design-mode checkbox .disabled to be reassigned');
  // (TPT9457) The Task Edit modal has no Model or Effort select left to re-sync.
  assert.doesNotMatch(body, /\.modal-agent-model-select|\.modal-effort-select/);
});

test('(TPT9457) the Agent picker, with its model and effort, locks on the render predicate at every render', () => {
  const builder = sliceFunctionBody(editModalSrc, 'function _agentPickerHtml(');
  assert.match(builder, /const locked = commands\.isAgentLocked\(draft\.status\) \|\| _isModalReadOnly\(draft\);/);
  assert.match(builder, /commands\.renderAgentPicker\('agentAssignee', draft\.agentAssignee \|\| '', locked,/);
  assert.match(sliceFunctionBody(editModalSrc, 'function _syncModalAgentPicker('), /_agentPickerHtml\(_modalState\.draft\)/);
});

test('local and live status changes share the lock re-sync', () => {
  const start = editModalSrc.indexOf("statusSelect.addEventListener('change'");
  assert.notEqual(start, -1, 'expected the status change handler');
  const end = editModalSrc.indexOf('\n  });', start);
  const body = editModalSrc.slice(start, end === -1 ? undefined : end);
  assert.match(body, /_syncModalStatusControls\(modal, statusSelect\)/);
  const refresh = sliceFunctionBody(editModalSrc, 'async function refreshTaskEditSnapshot(');
  assert.match(refresh, /_syncModalStatusControls\(modal, select\)/);
  const sync = sliceFunctionBody(editModalSrc, 'function _syncModalStatusControls(');
  assert.match(sync, /_applyModalLockState\(modal, draft\)/);
  assert.match(sync, /_syncModalAgentPicker\(modal\)/);
});
