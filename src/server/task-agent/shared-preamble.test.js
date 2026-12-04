'use strict';

// BaseTaskAgent#buildSharedPreamble() — the one assembly point every adapter's buildPrompt()
// gets its common directives from. Covers the helper's own contract (slot shape, fixed order,
// no empty directive for absent optional data, per-agent full/compact + clarify policy) and
// that each directive lands exactly once in a real kickoff prompt.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const BaseTaskAgent = require('./base-agent');
const ClaudeAgent = require('./claude-agent');
const CodexAgent = require('./codex-agent');
const PiAgent = require('./pi-agent');
const { buildVcsDirective } = require('../vcs-settings');
const { projectFixture } = require('./prompt-contract-assertions');

const GIT_ALL_ON = { type: 'git', worktree: true, commit: true, pr: true };
const BLANK_TAG_OPTS = { taskTags: ['tt-foo'], tagDescriptions: { 'tt-foo': '' } };
const ALL_OPTS = { vcsSettings: GIT_ALL_ON, agentLimits: { maxSubagents: 5 }, ...BLANK_TAG_OPTS };

test('Bypass prompts retain VCS/completion guards and omit the legacy planning pause, including simple mode', t => {
  const config = require('../config');
  const previous = config.SIMPLE_MODE;
  config.SIMPLE_MODE = true;
  t.after(() => { config.SIMPLE_MODE = previous; });
  for (const agent of [new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const permissionPolicy = agent.buildPermissionPolicy({ mode: 'bypass', source: 'task' });
    const text = agent.buildPrompt('Implement the task.', { ...ALL_OPTS, permissionPolicy,
      vcsContext: { verified: true, vcs: GIT_ALL_ON, projectId: 2 }, piMcpBridge: true });
    assert.match(text, /without approval pauses/);
    assert.match(text, /complete_task|tt complete/);
    assert.match(text, /git commit/);
    assert.doesNotMatch(text, /You are starting in planning mode|then wait for Task App approval/);
  }
});

function bareAgent() {
  return new (class extends BaseTaskAgent { constructor() { super('x', 'X'); } })();
}

function count(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test('buildSharedPreamble: absent optional data emits no empty directive', () => {
  for (const agent of [bareAgent(), new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const p = agent.buildSharedPreamble({});
    assert.equal(p.vcs, '');
    assert.equal(p.tagDesc, '');
    assert.equal(p.kbDiscovery, '');
    assert.equal(p.ciTests, '');
    assert.ok(p.cowboy.startsWith('Cowboy chain:'));
    assert.deepEqual(p.directives, [p.processSafety, p.resourceLimits, p.kbHygiene, p.taskStatus, p.replyLanguage, p.followUps, p.cowboy]);
    assert.ok(p.directives.every(d => typeof d === 'string' && d.trim().length > 0));
  }
});

test('buildSharedPreamble: called with no argument at all -> same as empty opts', () => {
  const agent = bareAgent();
  assert.deepEqual(agent.buildSharedPreamble(), agent.buildSharedPreamble({}));
});

test('buildSharedPreamble: fixed order vcs -> tagDesc -> processSafety -> resourceLimits -> kbHygiene -> taskStatus -> replyLanguage -> followUps', () => {
  for (const agent of [bareAgent(), new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const p = agent.buildSharedPreamble(ALL_OPTS);
    assert.ok(p.vcs && p.tagDesc, 'both optional directives must render for this fixture');
    assert.deepEqual(p.directives, [p.vcs, p.tagDesc, p.processSafety, p.resourceLimits, p.kbHygiene, p.taskStatus, p.replyLanguage, p.followUps, p.cowboy]);
  }
});

// (TPT9317) A compose project's CODING task (opts.kbMode + opts.task, threaded by terminal-session.js).
test('buildSharedPreamble: a compose-mode CODING task adds the kbDiscovery slot right after kbHygiene', () => {
  const compose = { kbMode: 'compose', task: { id: 'TPT1', category: 'CODING' } };
  for (const agent of [bareAgent(), new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const p = agent.buildSharedPreamble({ ...ALL_OPTS, ...compose });
    assert.ok(p.kbDiscovery.startsWith('KB discovery:'), agent.id);
    assert.deepEqual(p.directives, [p.vcs, p.tagDesc, p.processSafety, p.resourceLimits, p.kbHygiene, p.kbDiscovery, p.taskStatus, p.replyLanguage, p.followUps, p.cowboy]);
    const variant = agent.getPreamblePolicy().compact ? { compact: true } : {};
    assert.equal(p.kbDiscovery, agent.buildKbDiscoveryDirective({ ...ALL_OPTS, ...compose, ...variant }));
    // A vcsContext gives it the guarded-completion deadline, like kbHygiene and followUps.
    const guarded = agent.buildSharedPreamble({ ...compose, vcsContext: { verified: true } }).kbDiscovery;
    assert.equal(guarded, agent.buildKbDiscoveryDirective({ ...compose, ...variant, guardedCompletion: true }));
    // A HUMAN task or a project outside compose mode gets no slot.
    assert.equal(agent.buildSharedPreamble({ ...ALL_OPTS, kbMode: 'compose', task: { id: 'H1', category: 'HUMAN' } }).kbDiscovery, '');
    assert.equal(agent.buildSharedPreamble({ ...ALL_OPTS, task: compose.task }).kbDiscovery, '');
  }
  assert.ok(new PiAgent().buildSharedPreamble(compose).kbDiscovery.length
    < new CodexAgent().buildSharedPreamble(compose).kbDiscovery.length, 'Pi gets the compact wording');
});

// (TPT9393) A project that holds the Task App source (opts.ciTests, threaded by terminal-session.js).
test('buildSharedPreamble: a resolved CI test suite adds the ciTests slot after kbDiscovery, before taskStatus', () => {
  const suite = { ciTests: { dir: 'ai/todo/server', doc: 'ai/architecture/tt-ci.md' } };
  const compose = { kbMode: 'compose', task: { id: 'TPT1', category: 'CODING' } };
  for (const agent of [bareAgent(), new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const p = agent.buildSharedPreamble({ ...ALL_OPTS, ...suite });
    assert.ok(p.ciTests.startsWith('CI-compatible tests:'), agent.id);
    assert.deepEqual(p.directives, [p.vcs, p.tagDesc, p.processSafety, p.resourceLimits, p.kbHygiene, p.ciTests, p.taskStatus, p.replyLanguage, p.followUps, p.cowboy]);
    const variant = agent.getPreamblePolicy().compact ? { compact: true } : {};
    assert.equal(p.ciTests, agent.buildCiTestDirective({ ...suite, ...variant }));
    const both = agent.buildSharedPreamble({ ...ALL_OPTS, ...compose, ...suite });
    assert.deepEqual(both.directives, [both.vcs, both.tagDesc, both.processSafety, both.resourceLimits, both.kbHygiene, both.kbDiscovery, both.ciTests, both.taskStatus, both.replyLanguage, both.followUps, both.cowboy]);
    // Every other project: no slot, and the remaining directives are untouched.
    assert.equal(agent.buildSharedPreamble({ ...ALL_OPTS, ciTests: null }).ciTests, '');
    assert.deepEqual(agent.buildSharedPreamble({ ...ALL_OPTS, ciTests: null }).directives, agent.buildSharedPreamble(ALL_OPTS).directives);
  }
});

test('buildSharedPreamble: a bypass cowboy run adds the cowboy slot last, after followUps', () => {
  for (const agent of [bareAgent(), new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const permissionPolicy = agent.buildPermissionPolicy({ mode: 'bypass', source: 'task' });
    const p = agent.buildSharedPreamble({ ...ALL_OPTS, permissionPolicy, cowboyChain: true });
    assert.ok(p.cowboy.startsWith('Cowboy chain:'));
    assert.deepEqual(p.directives, [p.vcs, p.tagDesc, p.processSafety, p.resourceLimits, p.kbHygiene, p.taskStatus, p.replyLanguage, p.followUps, p.cowboy]);
    // Pi gets compact wording whatever the caller passes; the others follow the policy's variant.
    const variant = agent.getPreamblePolicy().compact ? { compact: true } : {};
    assert.equal(p.cowboy, agent.buildCowboyDirective({ ...ALL_OPTS, permissionPolicy, cowboyChain: true, ...variant }));
    assert.equal(agent.buildSharedPreamble({ ...ALL_OPTS, permissionPolicy }).cowboy, p.cowboy);
    const auto = agent.buildPermissionPolicy({ mode: 'auto', source: 'task' });
    assert.equal(agent.buildSharedPreamble({ ...ALL_OPTS, permissionPolicy: auto, cowboyChain: true }).cowboy, p.cowboy);
  }
});

test('buildSharedPreamble: clarify is its own slot, never inside directives', () => {
  for (const agent of [bareAgent(), new CodexAgent(), new PiAgent()]) {
    const p = agent.buildSharedPreamble(ALL_OPTS);
    assert.ok(p.clarify.startsWith('Clarifying questions:'));
    assert.ok(!p.directives.includes(p.clarify));
    assert.ok(p.directives.every(d => !d.includes('Clarifying questions:')));
  }
});

test('getPreamblePolicy: base/Codex full + clarify, Claude full without clarify, Pi compact + clarify', () => {
  assert.deepEqual(bareAgent().getPreamblePolicy(), { compact: false, clarify: true });
  assert.deepEqual(new CodexAgent().getPreamblePolicy(), { compact: false, clarify: true });
  assert.deepEqual(new ClaudeAgent().getPreamblePolicy(), { compact: false, clarify: false });
  assert.deepEqual(new PiAgent().getPreamblePolicy(), { compact: true, clarify: true });
});

test('buildSharedPreamble: Claude and Codex get the full wording; Claude gets no clarify text', () => {
  const claude = new ClaudeAgent();
  const codex = new CodexAgent();
  for (const agent of [claude, codex]) {
    const p = agent.buildSharedPreamble(ALL_OPTS);
    assert.equal(p.processSafety, agent.buildProcessSafetyDirective());
    assert.equal(p.resourceLimits, agent.buildResourceLimitsDirective(ALL_OPTS.agentLimits));
    assert.equal(p.kbHygiene, agent.buildKbHygieneDirective());
    assert.equal(p.taskStatus, agent.buildTaskStatusDirective());
    assert.equal(p.followUps, agent.buildFollowUpDirective());
    assert.equal(p.vcs, buildVcsDirective(GIT_ALL_ON));
  }
  assert.equal(claude.buildSharedPreamble(ALL_OPTS).clarify, '');
  assert.equal(codex.buildSharedPreamble(ALL_OPTS).clarify, codex.buildClarifyDirective());
});

test('buildSharedPreamble: a vcsContext gives kbHygiene and followUps their guarded-completion wording', () => {
  const agent = bareAgent();
  const p = agent.buildSharedPreamble({ vcsContext: { verified: true } });
  assert.equal(p.kbHygiene, agent.buildKbHygieneDirective({ guardedCompletion: true }));
  assert.equal(p.followUps, agent.buildFollowUpDirective({ guardedCompletion: true }));
  assert.notEqual(p.followUps, agent.buildSharedPreamble({}).followUps);
  // Compact (Pi) wording names no completion tool, so the context changes nothing there.
  const pi = new PiAgent();
  assert.equal(pi.buildSharedPreamble({ vcsContext: { verified: true } }).followUps, pi.buildFollowUpDirective({ compact: true }));
});

test('buildSharedPreamble: Pi gets compact wording everywhere, subclass overrides still honored', () => {
  const pi = new PiAgent();
  const p = pi.buildSharedPreamble(ALL_OPTS);
  assert.equal(p.processSafety, pi.buildProcessSafetyDirective({ compact: true }));
  assert.equal(p.resourceLimits, pi.buildResourceLimitsDirective(ALL_OPTS.agentLimits, { compact: true }));
  assert.equal(p.kbHygiene, pi.buildKbHygieneDirective({ compact: true }));
  assert.equal(p.taskStatus, pi.buildTaskStatusDirective({ compact: true }));
  assert.equal(p.followUps, pi.buildFollowUpDirective({ compact: true }));
  assert.equal(p.clarify, pi.buildClarifyDirective({ compact: true }));
  // resolveVcsDirective()/buildTagDescriptionDirective() are Pi overrides — reached through `this`.
  assert.equal(p.vcs, buildVcsDirective(GIT_ALL_ON, { compact: true }));
  assert.equal(p.tagDesc, pi.buildTagDescriptionDirective(ALL_OPTS));
  assert.notEqual(p.tagDesc, new CodexAgent().buildSharedPreamble(ALL_OPTS).tagDesc);
});

test('buildSharedPreamble: a policy override alone switches the variant', () => {
  const agent = new (class extends BaseTaskAgent {
    constructor() { super('x', 'X'); }
    getPreamblePolicy() { return { compact: true, clarify: false }; }
  })();
  const p = agent.buildSharedPreamble({});
  assert.equal(p.processSafety, agent.buildProcessSafetyDirective({ compact: true }));
  assert.equal(p.resourceLimits, agent.buildResourceLimitsDirective(undefined, { compact: true }));
  assert.equal(p.kbHygiene, agent.buildKbHygieneDirective({ compact: true }));
  assert.equal(p.taskStatus, agent.buildTaskStatusDirective({ compact: true }));
  assert.equal(p.followUps, agent.buildFollowUpDirective({ compact: true }));
  assert.equal(p.clarify, '');
});

test('buildPrompt: independently specified semantic contracts reach every agent once', (t) => {
  const { processSafety, resourceLimits, kbHygiene, taskStatus, followUps, tagBackfill, vcsOff } = require('./prompt-contract-assertions');
  const opts = {
    projectPath: projectFixture(t), vcsSettings: { type: 'off' }, agentLimits: { maxSubagents: 5 },
    taskTags: ['tt-fixture'], tagDescriptions: { 'tt-fixture': '' },
  };
  for (const agent of [new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    const prompt = agent.buildPrompt('Do the thing', opts);
    processSafety(prompt);
    resourceLimits(prompt, 5);
    kbHygiene(prompt);
    taskStatus(prompt);
    followUps(prompt);
    tagBackfill(prompt, agent.id);
    vcsOff(prompt);
    assert.ok(prompt.trim().endsWith('Do the thing'), `${agent.id}: task prompt stays last`);
  }
});

test('Ukrainian task prose takes precedence over an English title and the project fallback in all kickoffs', (t) => {
  const projectPath = projectFixture(t);
  fs.writeFileSync(path.join(projectPath, '.tipatask', 'config.json'), JSON.stringify({ language: 'uk' }));
  const englishProjectPath = projectFixture(t);
  const task = { title: 'Audit references', description: 'Перевір джерела та опиши результат.' };
  const taskPrompt = `${task.title}\n\n${task.description}`;
  const vcsContext = { verified: true, vcs: { type: 'off' } };
  const full = new ClaudeAgent().buildReplyLanguageDirective({ projectPath: englishProjectPath });

  for (const [agent, transport] of [
    [new ClaudeAgent(), {}], [new CodexAgent(), {}],
    [new PiAgent(), {}], [new PiAgent(), { piMcpBridge: true }],
  ]) {
    const opts = { projectPath: englishProjectPath, task, ...transport };
    const { replyLanguage } = agent.buildSharedPreamble(opts);
    assert.match(replyLanguage, /task description.*final reply, resolution(?: report)? and task comments/i);
    assert.match(replyLanguage, /title.*English/i);
    assert.match(replyLanguage, /preserve code, commands, (file )?paths, tool field(s| names)/i);
    assert.match(agent.buildSharedPreamble({ ...opts, projectPath }).replyLanguage, /Ukrainian/);

    for (const completion of [{}, { vcsContext }]) {
      const prompt = agent.buildPrompt(taskPrompt, { ...opts, ...completion });
      assert.equal(count(prompt, 'Reply language:'), 1, agent.id);
      assert.equal(count(prompt, replyLanguage), 1, agent.id);
      assert.match(prompt, /plain prose in the reply language/);
      assert.doesNotMatch(prompt, /plain[- ]English|speak English|communicate with the user in/i);
      assert.ok(prompt.endsWith(taskPrompt));
      if (agent.id === 'pi') {
        assert.ok(replyLanguage.length < full.length, 'Pi gets compact language guidance');
        assert.ok(prompt.length < 9900, `Pi kickoff: ${prompt.length} / 9900 chars`);
      }
    }
  }

  const opts = { projectPath, task };
  const claude = new ClaudeAgent();
  assert.doesNotMatch(claude._buildAppendSystemPrompt(opts), /Reply language:|communicate with the user in/i);
  assert.doesNotMatch(new PiAgent()._buildAppendSystemPrompt(opts), /Reply language:|communicate with the user in/i);
  assert.doesNotMatch(claude.buildPrompt(taskPrompt, { ...opts, designMode: true }), /Reply language:/);
  assert.equal(count(claude._buildAppendSystemPrompt({ ...opts, designMode: true }), 'Reply language:'), 1);
});

test('buildPrompt: no blank directive gap when optional data is absent', () => {
  const claude = new ClaudeAgent().buildPrompt('Do the thing', {});
  assert.doesNotMatch(claude, /\n{3,}/, 'Claude framing never grows a triple newline');
  assert.ok(!claude.includes('Version control'));
  for (const agent of [new CodexAgent(), new PiAgent()]) {
    const prompt = agent.buildPrompt('Do the thing', {});
    assert.ok(!prompt.includes('Version control'), agent.id);
    assert.ok(prompt.includes('\nProcess safety:'), agent.id);
  }
});

test('buildPrompt: Claude carries no clarify text; Codex/Pi keep question-before-plan placement', () => {
  const claude = new ClaudeAgent().buildPrompt('Do the thing', ALL_OPTS);
  assert.equal(count(claude, 'Clarifying questions:'), 0);
  assert.ok(!/questions ready/i.test(claude), 'no question sentinel wording in the Claude kickoff');

  for (const agent of [new CodexAgent(), new PiAgent()]) {
    const prompt = agent.buildPrompt('Do the thing', ALL_OPTS);
    assert.equal(count(prompt, 'Clarifying questions:'), 1, agent.id);
    const planIdx = prompt.indexOf('Plan ready.');
    const clarifyIdx = prompt.indexOf('Clarifying questions:');
    const contextIdx = prompt.indexOf('Project context:');
    assert.ok(planIdx >= 0 && planIdx < clarifyIdx, `${agent.id}: clarify follows the plan-ready instruction`);
    assert.ok(clarifyIdx < contextIdx, `${agent.id}: clarify sits beside the plan instructions, before project context`);
    assert.ok(contextIdx < prompt.indexOf('Process safety:'), `${agent.id}: directives stay in project context`);
  }
});


test('parent preparation and child continuation reach every provider with their selected policy', t => {
  const config = require('../config');
  const previous = config.SIMPLE_MODE;
  config.SIMPLE_MODE = true;
  t.after(() => { config.SIMPLE_MODE = previous; });
  for (const agent of [new ClaudeAgent(), new CodexAgent(), new PiAgent()]) {
    for (const mode of ['plan', 'auto', 'bypass']) {
      const permissionPolicy = agent.buildPermissionPolicy({ mode, source: 'task' });
      const opts = { permissionPolicy, task: { isObjective: true }, objectiveChain: { rootTaskId: 'P1' }, piMcpBridge: true };
      const text = agent.buildPrompt('Prepare P1', opts);
      assert.equal(count(text, 'Parent objective preparation:'), 1, agent.id + mode);
      assert.match(text, /create_task\(parent_key/);
      assert.match(text, /start_next_tasks/);
      assert.match(text, /Plan[^\n]*wait[^\n]*approval before (?:any )?task writes/);
      assert.doesNotMatch(text, /Cowboy chain:/);
      const child = agent.buildPrompt('Implement C1', { ...opts, task: { isObjective: false } });
      assert.match(child, /Parent objective execution:/);
      assert.doesNotMatch(child, /Parent objective preparation:/);
    }
  }
});
