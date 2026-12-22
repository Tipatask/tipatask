'use strict';

// Test-only expectations, deliberately independent of the assembly's directive list.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function projectFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-prompt-contract-'));
  fs.mkdirSync(path.join(root, '.tipatask'));
  fs.writeFileSync(path.join(root, '.tipatask/config.json'), '{}');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function once(text, pattern, meaning) {
  assert.equal([...text.matchAll(new RegExp(pattern.source, 'gi'))].length, 1, meaning);
}

function processSafety(text) {
  once(text, /Before[^\n]*`npm run`[^\n]*node --version[^\n]*switch|Before[^\n]*`npm run`[^\n]*switch[^\n]*node --version/, 'check pinned Node and switch before npm run exactly once');
  assert.match(text, /Before[^\n]*pinned[^\n]*\.nvmrc[^\n]*\.tool-versions[^\n]*engines.node/, 'Node selection must use project pins');
  once(text, /PID or process group[^\n]*never[^\n]*pkill -f/, 'abort by PID/group, never command matching, exactly once');
}

function resourceLimits(text, cap = 3) {
  once(text, /at most \d+ sub-agents or background commands in parallel/, 'parallel sub-agent/background cap stated exactly once');
  assert.match(text, new RegExp(`at most ${cap} sub-agents or background commands in parallel`), `cap must be ${cap}`);
  once(text, /test (?:and|or) build commands[^\n]*(?:one at a time[^\n]*never in parallel|in parallel[^\n]*one at a time)/, 'test/build runs are serial exactly once');
  once(text, /Wait on the original job in its slot/, 'waiting reuses the running job slot');
  once(text, /(?:Stop all background work you started before finishing|Before finishing, stop every background command)/, 'background work is stopped before finishing exactly once');
}

function kbHygiene(text) {
  once(text, /ai\/architecture\/\*\.md[^\n]*standing/, 'KB holds standing system facts exactly once');
  once(text, /(?:Never put task-specific|Task-specific material never)[^\n]*investigation[^\n]*(?:resolution|create_task_comment)/, 'task investigation belongs in resolution comments exactly once');
  once(text, /(?:year from now[^\n]*forgotten|stays true and useful[^\n]*forgotten)/, 'KB line must remain useful after task closes exactly once');
}

// (TPT9317) A compose-mode project's CODING kickoff: the agent documents what this task touches,
// in this task — inspect the code, tag uncovered modules, write standing facts, tag the task.
function kbDiscovery(text) {
  once(text, /KB discovery:/, 'KB discovery directive delivered exactly once');
  once(text, /composes its (?:KB|knowledge base) as it goes/, 'the compose-mode reason is stated exactly once');
  once(text, /never[^\n]*separate[^\n]*(?:discovery|documentation) task/, 'no separate discovery task, exactly once');
  once(text, /Inspect the code (?:this task touches|you read or change)/, 'the touched code is inspected exactly once');
  once(text, /touched module no `?tt-\*`? tag covers/, 'uncovered touched modules get a tag exactly once');
  assert.match(text, /create_system_tag|POST \/tags|create its tt-\* tag/, 'a tag-creation step is named');
  once(text, /standing facts[^\n]*ai\/architecture\/tt-\*\.md/, 'standing facts go in the matching architecture doc exactly once');
  assert.match(text, /GENERAL\.md/, 'project-wide facts go in GENERAL.md');
  once(text, /(?:Tag this task|tag to this task)[^\n]*(?:before|tt-\*)/, 'the task is tagged with the touched modules exactly once');
}

// (TPT9393) A project that holds the Task App source: the whole suite runs after the last source or
// test change and before the commit, a focused run is not a CI result, and new tests follow the
// project's CI checklist. `doc: false` is a project whose knowledge base has no such checklist.
function ciTests(text, { doc = true } = {}) {
  once(text, /CI-compatible tests:/, 'CI test directive delivered exactly once');
  once(text, /After your last change[^\n]*before the commit[^\n]*run the whole suite/, 'the whole suite runs after the last change and before the commit, exactly once');
  once(text, /`node scripts\/run-tests\.js`/, 'the suite runner is named exactly once');
  once(text, /timeout 300s/, 'one bounded suite wait');
  assert.match(text, /(?:Require|Need) exit 0/, 'read the exit status of the suite');
  assert.match(text, /run the whole suite[^\n]*pinned/, 'the suite runs under the pinned Node');
  once(text, /`# fail 0`[^\n]*no guard violation/, 'zero failures and no guard violation are required exactly once');
  once(text, /focused run[^\n]*is not a CI result/, 'a focused run is not a CI result, exactly once');
  assert.match(text, /(?:test file you never opened|tests in other files read that source)/, 'tests in other files read the changed source');
  once(text, /(?:add or change a test|New or changed tests)/, 'new and changed tests have their own rule exactly once');
  assert.match(text, /no signed-in account/, 'tests need no signed-in account');
  assert.match(text, /no real network/, 'tests need no real network');
  assert.match(text, /no fixed timing/, 'tests need no fixed timing');
  if (doc) once(text, /ai\/architecture\/tt-ci\.md[^\n]*Writing tests that pass on GitHub/, 'the CI test checklist is named exactly once');
  else assert.doesNotMatch(text, /tt-ci\.md/, 'no checklist is named when the project has none');
}

function taskStatus(text) {
  once(text, /Complete only when/, 'completion requires this task scope and verification exactly once');
  assert.match(text, /(?:this task's scope and checks pass|that scope is fully implemented and relevant checks pass)/);
  assert.match(text, /(?:own regressions block|regressions caused by your changes block completion)/);
  once(text, /Unrelated[^\n]*tasks[^\n]*(?:suite[^\n]*failures|failures[^\n]*suite)[^\n]*caveats, not blockers/, 'unrelated work and suite failures are caveats exactly once');
  assert.match(text, /unless (?:the user or task|user\/task) explicitly (?:connects|links) them/);
  assert.match(text, /(?:Investigate a failure's relevance before classifying it|Check relevance)/);
  assert.match(text, /evidence[^\n]*resolution(?: comment)? and (?:final )?reply/);
}

function followUps(text) {
  once(text, /Follow-up capture:/, 'follow-up capture directive delivered exactly once');
  once(text, /Zero follow-ups is the normal result\./, 'zero follow-ups is the default exactly once');
  once(text, /At most 2 new tasks per run, each with one sentence of evidence\./, 'new tasks are capped and evidenced exactly once');
  assert.match(text, /Only capture a defect, data risk or security issue in shipped behavior, or a manual step the user must take\./);
  assert.match(text, /Never file improvements, refactors, extra tests, doc ideas, nice-to-haves or (?:own-scope work|things already covered by this task)/);
  assert.match(text, /Prefer a comment/);
  assert.match(text, /otherwise report none/);
  once(text, /(?:After implementation|After implementing)[^\n]*before/, 'follow-ups run after implementation and before completion exactly once');
  once(text, /not-started(?: and |\/)urgent/, 'only not-started and urgent tasks count as outstanding exactly once');
  once(text, /never (?:file a )?duplicate/i, 'search before filing, never duplicate exactly once');
  once(text, /Never touch[^\n]*in[- ]progress[^\n]*done[^\n]*canceled/, 'in-progress, done and canceled tasks stay untouched exactly once');
  once(text, /(?:filed or updated|filed\/updated)[^\n]*resolution[^\n]*reply/, 'filed or updated keys listed in resolution and reply exactly once');
  assert.match(text, /type:? "?comment\b/, 'affected tasks get a plain comment, not a resolution');
  assert.match(text, /self-contained/, 'filed tasks carry self-contained descriptions');
  assert.match(text, /this task's priority/, 'filed tasks inherit this task\'s priority');
  assert.match(text, /\\~/, 'tildes are escaped');
  assert.match(text, /HUMAN/, 'HUMAN category is reserved for user-only steps');
  assert.match(text, /Skip trivia/, 'trivia is skipped');
}

function cowboyChain(text, enabled = true) {
  if (!enabled) {
    assert.doesNotMatch(text, /Cowboy chain:|cowboyNext|start_next_tasks|tt next\b|successor tasks|start or work on the next tasks/);
    return;
  }
  once(text, /Cowboy chain:/, 'cowboy chain directive delivered exactly once');
  once(text, /Cowboy scope, permission mode and successor tasks can change/, 'scope, mode and successors may change');
  once(text, /[Dd]o not rely on the startup snapshot/, 'startup state is not authoritative');
  once(text, /(?:complete_task`? succeeds|Completion \(completed: ?true\))[^\n]*asks Task App for a live decision/,
    'a successful completion asks for a live decision exactly once');
  once(text, /(?:[Rr]ead the returned `cowboyNext`|read cowboyNext)/, 'read the completion outcome');
  once(text, /(?:start_next_tasks\(task_key\)|tt next)[^\n]*(?:only as a retry|once, only if)[^\n]*unavailable/,
    'the next-tasks call is only a retry of an unavailable answer exactly once');
  once(text, /Never pick, start or work on the next tasks yourself/, 'the agent never picks or starts tasks itself exactly once');
  once(text, /refused[^\n]*chain stops/, 'a refused or blocked completion starts nothing exactly once');
  once(text, /(?:task keys it started|started task keys)[^\n]*(?:final message|reason)/, 'the started keys are reported exactly once');
}

// (TPT9225) A run with computer use: check UI changes in the running app, leave the live TipATask
// app alone, say when the tools are missing. `planning` adds the screenshots-only Plan rule.
function computerUse(text, { planning = false } = {}) {
  once(text, /Computer use:/, 'computer-use directive delivered exactly once');
  once(text, /check UI changes in the running app/, 'UI changes are checked in the running app exactly once');
  once(text, /Never quit, restart or close the live TipATask app/, 'the live TipATask app is never quit exactly once');
  assert.match(text, /kill its processes/, 'its processes are never killed');
  assert.match(text, /click or type in its windows/, 'its windows are never driven');
  once(text, /(?:computer-use tools are missing|If the tools are missing)/, 'missing tools are reported exactly once');
  if (planning) once(text, /Plan mode[^\n]*screenshots[^\n]*(?:approved)/, 'Plan allows screenshots only, until approval, exactly once');
  else assert.doesNotMatch(text, /Plan mode[^\n]*screenshots/, 'no Plan rule outside planning');
}

function tagBackfill(text, id) {
  once(text, /Blank tag description\(s\) on this task: tt-fixture/, 'blank registered tag needs backfill exactly once');
  assert.match(text, /[Ss]tudy the module/);
  assert.match(text, /(?:before marking this task complete|before\s+marking this task complete)/i);
  assert.match(text, /Never write "Auto-registered/);
  once(text, id === 'pi' ? /PUT \/tags\/<name>/ : /ensure_project_tag\(tag_name, description\)/, 'backfill uses supported transport exactly once');
}

function vcsOff(text) {
  once(text, /Version control is off for this project/, 'VCS-off prohibition delivered exactly once');
  assert.match(text, /(?:No git writes|Never run a git command that writes)/);
  for (const operation of ['add', 'commit', 'push', 'tag', 'branch', 'merge', 'rebase', 'reset', 'stash', 'worktree add']) {
    assert.ok(text.includes(operation), `VCS-off must prohibit ${operation}`);
  }
  assert.match(text, /Never[^\n]*(?:attribution|Co-Authored-By)/);
}

module.exports = { projectFixture, once, processSafety, resourceLimits, kbHygiene, kbDiscovery, ciTests, taskStatus, followUps, cowboyChain, computerUse, tagBackfill, vcsOff };
