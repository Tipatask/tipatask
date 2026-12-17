import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// (TPT9661) What template.html's render and the Objectives dropdown must keep doing. The render
// itself needs the whole app, so the parts no behavior test reaches are held to the source here;
// board-filter-dom-runner.mjs drives the dropdown's own wiring, board-search-window.test.js the
// fetch context and the snapshot loader, board-count-domain.test.js the option counts.

const template = readFileSync(new URL('./template.html', import.meta.url), 'utf8');

function between(start, end) {
  const from = template.indexOf(start);
  const to = template.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `template.html section ${start} … ${end}`);
  return template.slice(from, to);
}

test('the render takes its root rows from rootBoardTasks(), so a ticked objective narrows every view and count', () => {
  assert.match(template, /const groupedTasks = rootBoardTasks\(visibleTasks\);/);
  assert.equal(/tasksVisibleUnderGrouping\(\s*visibleTasks/.test(template), false,
    'the grouping filter is applied through rootBoardTasks() only, or an objective pick would bypass it');
  // Every facet count, the tier synthesis and the views read that one list.
  assert.match(template, /const countDomain = tasksForActiveTab\(groupedTasks,/);
  assert.match(template, /const rootTasksRaw = groupedTasks;/);
});

test('an objective whose tasks all fall outside the fetch is a filter result, not the "No tasks yet" welcome', () => {
  assert.match(template,
    /const isEmptyBoard = isTasksSection && groupedTasks\.length === 0 && !objectiveFilterActive\(\);/);
});

test('the render lists objectives from the full-window rows and passes them to the filter bar', () => {
  assert.match(template, /state\.objectiveRows = _objectiveRowsFor\(visibleTasks\);/);
  assert.match(template, /renderFilterBar\(assigneeCounts, statusCounts, computeObjectiveOptions\(\)\)/);
});

test('the fetch context widens for a ticked objective, keyed in the cache like a search that widens it', () => {
  const context = between('function _boardTaskCacheContext() {', '// ── Objectives filter source (TPT9661) ──');
  assert.match(context, /fullWindow: !parentKey && \(objectiveTicked \|\| \(searching &&/);
  assert.match(context, /state\.objectiveFilter\?\.size/);
  // The snapshot the dropdown loads is cached under the key that ticking an objective then asks for.
  const source = between('// ── Objectives filter source (TPT9661) ──', 'function _boardTaskFilterHash(');
  assert.match(source, /\{ \.\.\.context, fullWindow: true \}/);
  assert.match(source, /_rememberBoardSnapshot\(key, snapshot, full, generation\)/);
});

test('the Objectives dropdown ticks only from its checkboxes and opens a task only from its (i) buttons', () => {
  const wiring = between('// ── Objectives filter (TPT9661) ──', '// ── Board refresh button ──');
  // (i): one click handler, keyed on the button, that closes the dropdown and opens the modal.
  const info = wiring.slice(wiring.indexOf("closest('button[data-objective-info]')"));
  assert.match(info, /^closest\('button\[data-objective-info\]'\);\s*if \(!info\) return;[\s\S]*?closeObjectiveFilterPanel\(\);\s*openBoardTaskEditModal\(info\.dataset\.objectiveInfo, objectiveFilterTrigger\);/);
  // The pick changes state only from a checkbox change, then re-renders through the shared path.
  assert.match(wiring, /closest\('input\[type="checkbox"\]\[data-objective\]'\)/);
  assert.match(wiring, /state\.objectiveFilter\.add\(id\)/);
  assert.match(wiring, /state\.objectiveFilter\.delete\(id\)/);
  assert.match(wiring, /refreshBoardForFilters\(loadAndRender\)/);
  // Nothing in the (i) handler touches the selection.
  const infoHandler = info.slice(0, info.indexOf('});'));
  assert.equal(/state\.objectiveFilter|\.checked/.test(infoHandler), false);
});

test('a re-render that replaces the open panel cancels the document-listener bind that has not fired yet', () => {
  const wiring = between('// ── Objectives filter (TPT9661) ──', '// ── Board refresh button ──');
  const bind = wiring.slice(wiring.indexOf('const bindTimer = setTimeout('));
  // Without the clearTimeout the old timer still binds the replaced panel's click listener; it reads
  // every later click as "outside", closes the new panel and clears the open flag.
  assert.match(bind, /^const bindTimer = setTimeout\(\(\) => \{\s*document\.addEventListener\('click', onDocClick\);\s*document\.addEventListener\('keydown', onKeydown\);\s*\}, 0\);\s*_objectiveFilterPanelCleanup = \(\) => \{\s*clearTimeout\(bindTimer\);\s*document\.removeEventListener\('click', onDocClick\);\s*document\.removeEventListener\('keydown', onKeydown\);/);
});

test('Clear drops the Objectives picks with every other filter', () => {
  const clear = between("const resetBtn = document.getElementById('search-reset-btn');", '// ── People filter');
  assert.match(clear, /state\.objectiveFilter\.clear\(\);/);
  assert.match(clear, /_objectiveFilterPanelOpen = false;/);
});
