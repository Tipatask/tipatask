import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIENT_DIR = path.dirname(fileURLToPath(import.meta.url));

// (C1460, TPT9662) Regression guards for the root board's objective-cards wiring — the parts
// that can't be unit-tested directly because they live in module-private functions
// (task-board.js) or inline `<script>` code (template.html) with no jsdom in this repo.
// Source-scan style, same house pattern as settings-group-label.test.js/dialogs.test.js.
// The rule's actual predicate logic (taskHiddenByGrouping/tasksVisibleUnderGrouping) is
// pure and directly unit-tested in board-count-domain.test.js — this file only guards that
// the two render call sites keep composing it correctly, and that no project setting for it
// is left anywhere (the board always hides an objective that has subtasks).

function readSource(file) {
  return fs.readFileSync(path.join(CLIENT_DIR, file), 'utf8');
}

// Extracts a top-level function body by name — handles a leading `export `/`async `
// combination in either order — from the declaration line up to (not including) the next
// top-level function declaration. Good enough for this repo's flat top-level
// function-declaration style (no nested same-named declarations).
function extractFunctionBody(source, name) {
  const startRe = new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm');
  const startMatch = startRe.exec(source);
  assert.ok(startMatch, `function ${name}() not found in source`);
  const startIdx = startMatch.index;
  const nextDeclRe = /^(?:export )?(?:async )?function \w+\(/gm;
  nextDeclRe.lastIndex = startIdx + startMatch[0].length;
  const nextMatch = nextDeclRe.exec(source);
  const endIdx = nextMatch ? nextMatch.index : source.length;
  return source.slice(startIdx, endIdx);
}

test('no objective grouping setting is left: no Settings row, client state, prompt option or save-path gate', () => {
  // (TPT9697) ws-handlers.js requestObjectiveGrouping() is the chats' server check that asks the
  // agent to put loose new tasks under one objective, not the setting: only that name is let through.
  const RETIRED = /(?<!request)ObjectiveGrouping|objective-grouping|use_objective_grouping|useObjectiveGrouping|groupingEnabled/;
  for (const retired of ['getObjectiveGroupingEnabled', 'setObjectiveGroupingEnabled', 'resetObjectiveGroupingEnabled',
    'writeProjectObjectiveGrouping', '_populateSettingsObjectiveGroupingRow', 'useObjectiveGrouping']) {
    assert.match(retired, RETIRED, `the guard must still catch ${retired}()`);
  }
  assert.doesNotMatch('requestObjectiveGrouping', RETIRED);
  for (const file of [
    'task-board.js', 'template.html', 'group-label.js', 'i18n.js', 'chat-ui.js', 'chat-task-preview.js', 'utils.js',
    'objective-parent-task.js', 'project-policy-modal.js', 'project-profile.js', 'desktop-project-profile.js',
    '../objective-system-prompt.mjs', '../server/ws-handlers.js', '../server/project-seeder.js',
  ]) {
    assert.doesNotMatch(readSource(file), RETIRED,
      `${file} still names the retired objective grouping setting (TPT9662) — the root board always hides an ` +
        'objective that has subtasks and a 2+ task objective always gets a parent task');
  }
});

test('refreshFilterBarChrome() narrows by the root board rows (objective cards) before narrowing by tab domain', () => {
  const src = readSource('task-board.js');
  const body = extractFunctionBody(src, 'refreshFilterBarChrome');
  // (TPT9661) The objective cards rule (C1460) is applied through rootBoardTasks(), which a ticked
  // objective also narrows — the render and this chrome refresh both start from it.
  const rootIdx = body.indexOf('rootBoardTasks');
  const tabDomainIdx = body.indexOf('tasksForActiveTab');
  assert.ok(rootIdx !== -1, 'refreshFilterBarChrome() must call rootBoardTasks() (C1460, TPT9661) — ' +
    'without it, a DOM-only filter toggle (search/tag) re-inflates facet counts back to every ' +
    'fetched row, including objectives the board itself is not drawing');
  assert.ok(tabDomainIdx !== -1, 'refreshFilterBarChrome() must still call tasksForActiveTab() (C1442)');
  assert.ok(
    rootIdx < tabDomainIdx,
    'rootBoardTasks() must run BEFORE tasksForActiveTab() — the root rows narrow first, ' +
      'tab domain narrows what is left; the reverse order would let backlog-tab counting see ' +
      'objectives tasksForActiveTab never meant to include'
  );
  const rootBody = extractFunctionBody(src, 'rootBoardTasks');
  assert.ok(rootBody.includes('tasksVisibleUnderGrouping'), 'rootBoardTasks() must apply tasksVisibleUnderGrouping() (C1460) ' +
    'whenever no objective is ticked, or an objective with subtasks would be drawn beside its own subtasks');
  assert.match(rootBody, /drilldown:\s*state\.subtaskStack\.length\s*>\s*0/,
    'rootBoardTasks() must hand tasksVisibleUnderGrouping() the subtask drill-down flag — a drill-down board is ' +
      'one parent\'s children and must never be narrowed');
});

test('template.html: renderTodoContent()/renderBacklogHintHtml() in the root-board render are fed groupedTasks, never bare visibleTasks', () => {
  const html = readSource('template.html');
  assert.doesNotMatch(
    html,
    /renderTodoContent\(visibleTasks,/,
    'renderTodoContent() must be called with groupedTasks (C1460), not raw visibleTasks — ' +
      'otherwise the To-Do tab shows the objectives the rest of the board is hiding'
  );
  assert.doesNotMatch(
    html,
    /renderBacklogHintHtml\(visibleTasks\)/,
    'renderBacklogHintHtml() must be called with groupedTasks (C1460), not raw visibleTasks — ' +
      'renderBacklogContent() draws only the root rows too, so a hint counted over the full ' +
      'fetch can promise a Backlog match that is actually an objective the board never draws'
  );
  assert.match(html, /renderTodoContent\(groupedTasks, tierKeys\)/, 'renderTodoContent(groupedTasks, tierKeys) call not found');
  assert.match(html, /renderBacklogHintHtml\(groupedTasks\)/, 'renderBacklogHintHtml(groupedTasks) call not found');
});
