'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { killProcessGroup, AGENT_LIMIT_DEFAULTS } = require('../process-group');
const { readProjectLanguage, LANGUAGE_NAMES, readProjectConfig, KB_MODE_COMPOSE } = require('../project-config');
const { matchPromptLine, GENERIC_PROMPT_PATTERNS } = require('./prompt-detect');
const { localizeAttachments } = require('./attachments');
const { fetchStatusRoles, fetchStatusNames, LEGACY_STATUSES, LEGACY_ROLE_NAMES } = require('../status-roles');
const { fetchVcsSettings, buildVcsDirective } = require('../vcs-settings');
const { fetchTagDescriptions, buildTagDescriptionDirective } = require('../tag-descriptions');
const { resolveModels, peekModelEntry } = require('./model-registry');
const { projectHarness, taskHarness, presetDirective } = require('../project-seeder');
const { winExecSpec } = require('../spawn-utils');

function combineCommandOutput(stdout, stderr) {
  const out = stdout ? String(stdout) : '';
  const err = stderr ? String(stderr) : '';
  return `${out}\n${err}`.trim();
}

const DETECT_TTL_MS = 300_000; // 5 minutes — cached positives (stale-while-revalidate)
// Cached negatives expire fast and re-detect before a gate returns — a stale "unavailable"
// poisoned at startup (e.g. keychain not yet unlocked at login, CLI mid-auto-update)
// must never be served for long at user-facing gates (task start, setup wizard).
const NEGATIVE_DETECT_TTL_MS = 30_000; // 30 seconds
// Ceiling for one asynchronous CLI probe (login status etc.) — see runCliProbe(). Every probe
// builds its argv through spawn-utils.js's winExecSpec(): a Windows .cmd/.bat launcher (npm's
// claude.cmd / codex.cmd, possibly in a path with spaces) runs as `cmd.exe /d /s /c "…"` with
// every part quoted — never `shell: true`, which hands cmd.exe the path unquoted.
const CLI_PROBE_TIMEOUT_MS = 10_000;
const CLI_PROBE_OUTPUT_BYTES = 64 * 1024;
// Cap for the diagnostic `detail.output` on an unavailable detect() result — see buildDetectDetail().
const DETECT_DETAIL_OUTPUT_CHARS = 200;

// (TPT9393) The Task App's own unit suite, as a project can hold it: `checkouts` are the places a
// project keeps this source (its root for a standalone checkout, the ai/todo/server mount of the
// monorepo), recognised by the package name plus the suite runner. `doc` / `section` name the CI
// test checklist in that project's knowledge base. See BaseTaskAgent.resolveCiTests().
const CI_TEST_SUITE = Object.freeze({
  packageName: 'tipatask-app',
  runner: 'scripts/run-tests.js',
  waitSeconds: 300,
  checkouts: Object.freeze(['', 'ai/todo/server']),
  doc: 'ai/architecture/tt-ci.md',
  section: 'Writing tests that pass on GitHub',
});

function isTaskAppCheckout(dir) {
  try {
    if (!fs.statSync(path.join(dir, CI_TEST_SUITE.runner)).isFile()) return false;
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))?.name === CI_TEST_SUITE.packageName;
  } catch {
    return false;
  }
}

function hasCiTestChecklist(projectRoot) {
  try {
    const doc = fs.readFileSync(path.join(projectRoot, CI_TEST_SUITE.doc), 'utf8');
    return doc.split(/\r?\n/).some(line => /^#{2,} /.test(line) && line.replace(/^#+ /, '').trim() === CI_TEST_SUITE.section);
  } catch {
    return false;
  }
}

function commentType(comment) {
  return String(comment?.comment_type || comment?.commentType || comment?.type || 'comment');
}

function commentTimestamp(comment) {
  const raw = comment?.created_at || comment?.createdAt || 0;
  const ms = raw instanceof Date ? raw.getTime() : Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function commentId(comment) {
  const n = Number(comment?.id);
  return Number.isFinite(n) ? n : 0;
}

// Shared filter+sort+line-format core behind both formatTaskCommentsBlock() (no type filter —
// every comment) and formatParentTaskBlock() below (PARENT_COMMENT_TYPES — spec/comment only).
// types === null means "no type filter".
function commentLines(comments, types) {
  if (!Array.isArray(comments) || comments.length === 0) return [];
  const sorted = comments
    .filter(c => c && typeof c.content === 'string' && c.content.trim())
    .filter(c => !types || types.has(commentType(c)))
    .sort((a, b) => {
      const aSpec = commentType(a) === 'spec' ? 0 : 1;
      const bSpec = commentType(b) === 'spec' ? 0 : 1;
      if (aSpec !== bSpec) return aSpec - bSpec;
      const timeDelta = commentTimestamp(a) - commentTimestamp(b);
      if (timeDelta !== 0) return timeDelta;
      return commentId(a) - commentId(b);
    });
  return sorted.map(c => `**${c.user?.name || 'Unknown'} (${c.created_at || c.createdAt || 'unknown time'}):** ${c.content.trim()}`);
}

// ── Parent task context injection (C1575) ──
// Exclude resolution comments from parent context: session exit auto-posts a
// machine-generated comment under that type when a child ends without its own report,
// and it must not reach every sibling subtask's kickoff prompt.
const PARENT_COMMENT_TYPES = new Set(['spec', 'comment']);
// Pi-only truncation marker — see fitParentTaskBlock() below.
const PARENT_BLOCK_TRUNCATION_MARKER = '\n\n… (parent context truncated)';

// TPT286 — per-task reasoning effort levels. Mirror of the API's EFFORT_LEVELS
// (api/src/lib/task-service.js, TPT284): ai/todo/server is a separate repo and cannot
// require across the gitlink, so keep the two lists in sync by hand.
const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'max']);

class BaseTaskAgent {
  buildPermissionPolicy(resolved) {
    return require('../permission-policy').buildPermissionPolicy(resolved, this.id);
  }

  permissionPrompt(opts = {}) {
    return opts.permissionPolicy?.prompt || '';
  }

  // Resolve only after native enforcement AND behavioral instructions take effect.
  // Adapters return { supported: true, confirmed: mode }; a PTY write is not confirmation.
  // Failures must retain the previous enforcement. Adapters own native in-flight
  // request invalidation and must bind async work to this run, never a replacement.
  async switchPermissionMode(session, mode) { return { supported: false }; }

  // (TPT9139) Whether the terminal header offers its live selector for this run: true once the
  // adapter implements switchPermissionMode(). One that can switch only under conditions (CLI
  // version, launch flags) overrides this to decline a run it cannot serve.
  supportsLivePermissionSwitch(session) {
    return this.switchPermissionMode !== BaseTaskAgent.prototype.switchPermissionMode;
  }

  approvalSubmissionGuard(session) {
    const pty = session.pty;
    const epoch = session._permissionEpoch;
    return () => !!pty && session.pty === pty && session._permissionEpoch === epoch
      && !session._terminated && !session.permissionMode?.pending;
  }

  // `resolved` adds run-specific policy inputs, e.g. Claude's { nativeAuto } (claude-live-mode.js).
  buildModeSwitchDirective(mode, resolved = {}) {
    const { validateLiveMode } = require('../permission-policy');
    validateLiveMode(mode);
    const policy = this.buildPermissionPolicy({ ...resolved, mode, source: 'session', inherited: false });
    return [
      `The user selected ${mode} for this session. Leaving Plan explicitly authorizes implementation now and clears the planning pause. Continue the current task with its existing conversation context and progress.`,
      policy.prompt,
      this.buildCommunicationDirective({ permissionPolicy: policy }),
      'Preserve project VCS restrictions, guarded completion requirements and explicit user instructions. This change applies to future actions; it does not cancel or reverse an action already running.',
    ].filter(Boolean).join('\n');
  }

  buildCommunicationDirective(opts = {}) {
    const run = opts.permissionPolicy;
    const { compact, clarify } = this.getPreamblePolicy();
    if (!run?.enforced || run.planning) {
      return clarify ? this.buildClarifyDirective({ compact }) : '';
    }
    const questionFlow = clarify
      ? [
        'Clarifying questions:',
        run.mode === 'always_ask'
          ? 'Ask when the task tells you to, or when a material choice remains unresolved after reading the task, comments, repository and KB.'
          : 'Ask only the necessary questions allowed by the communication policy above; one question is enough when it resolves the missing input.',
        'You have no question tool or picker here. Use a plain numbered text list; when choices help, give indented lettered A) B) C) options with an open "something else" last and explain how to reply. End the question response with a standalone line reading Questions ready. then wait for the answer. Do not append a plan-ready line or request a new plan approval.',
      ].join('\n')
      : 'Use the native question tool for necessary clarification; do not turn routine authorized decisions into preference questions.';
    // Always ask keeps Claude's native communication unchanged.
    return [run.communication, run.mode === 'always_ask' && !clarify ? '' : questionFlow].filter(Boolean).join('\n');
  }

  async getPermissionVersion(status) { return status.detail?.version || status.detail?.output || ''; }

  constructor(id, label) {
    this.id = id;
    this.label = label;
    this.approvalCommand = '/approve-plan';
    this.supportsPlanMode = false;
    this._detectResult = null;
    this._detectTs = 0;
    this._detectInflight = null;
    this._detectInflightClearedBin = false;
    this._detectFollowup = null;
  }

  // Spawn prompts are assembled synchronously by each adapter's buildPrompt(), but
  // attachment localization needs network I/O. Keep that contract intact: every
  // terminal adapter awaits this shared preparation step before calling buildPrompt().
  // This is also the single path that turns legacy inline data images into local files
  // for Claude, Codex, and Pi.
  async localizeSpawnPrompt(config, prompt, taskId, opts = {}) {
    const originalComments = opts.taskCommentsBlock || '';
    const localized = await localizeAttachments({
      taskId,
      prompt,
      taskCommentsBlock: originalComments,
      description: opts.task?.description,
      backend: opts.backend,
      projectRoot: opts.projectPath || config.PROJECT_ROOT,
    });
    if (opts.task && !opts.parentPreparation) {
      const command = process.platform === 'win32'
        ? '$env:ELECTRON_RUN_AS_NODE="1"; & $env:TIPATASK_TOOL_EXEC $env:TIPATASK_TOOL_SCRIPT'
        : 'ELECTRON_RUN_AS_NODE=1 "$TIPATASK_TOOL_EXEC" "$TIPATASK_TOOL_SCRIPT"';
      localized.prompt += `\nWhen the task calls for a reusable project output, publish it after any required approval with ${command} publish-artifact FILE "revision name" KIND MIME [ARTIFACT_ID BASE_REVISION]. KIND is document, binary, data or source. Use a workspace file of up to 1 MiB. To append, supply the artifact ID and revision you edited. On conflict, reconcile with the newer revision. The result identifies the pinned output.`;
    }
    return {
      prompt: localized.prompt,
      opts: localized.taskCommentsBlock !== originalComments
        ? { ...opts, taskCommentsBlock: localized.taskCommentsBlock }
        : opts,
    };
  }

  getInteractiveReadyMs() { return 1500; }

  buildReplyLanguageDirective(opts = {}) {
    const lang = readProjectLanguage(opts.projectPath || require('../config').PROJECT_ROOT);
    const projectLanguage = LANGUAGE_NAMES[lang] || lang;
    if (opts.compact) {
      return `Reply language: task description for final reply, resolution and task comments. Fall back to title, then ${projectLanguage} (project). Overrides guide defaults. Preserve code, commands, paths, tool fields and protocol markers.`;
    }
    return [
      'Reply language: use the language of the task description for the final reply, resolution report and task comments, or use the title if the description has no clear language.',
      `If neither is clear, use the project language (${projectLanguage}). This rule takes precedence over generic language defaults in project guides.`,
      'Write the resolution report in plain prose in that language. When reporting, preserve code, commands, file paths, tool field names and required protocol markers verbatim.',
    ].join(' ');
  }

  // ── Workflow-role status resolution (C1184) ──
  // buildPrompt() is SYNC in every agent subclass; the project's status registry read
  // (backend.getStatuses()) is ASYNC. Split accordingly: resolveStatusRoles() runs once
  // per spawn (in getSpawnSpec()/terminal-session.js, before buildPrompt() is called)
  // and produces a plain { start, in_progress, complete } name map; resolveStatusForRole()
  // is a pure sync lookup against that map, called from inside buildPrompt() via
  // opts.statusRoles. Fail-open end to end — see status-roles.js's fetchStatusRoles():
  // a registry fetch failure (file backend, network hiccup, older API server) never
  // throws, it returns the legacy role names, so a status hiccup never blocks a spawn
  // and never changes the rendered prompt for a project that hasn't customized statuses.
  static async fetchStatusRoles(backend) {
    return fetchStatusRoles(backend);
  }

  static async fetchStatusNames(backend) {
    return fetchStatusNames(backend);
  }

  // role ∈ 'start' | 'in_progress' | 'complete'. opts.statusRoles is the map produced by
  // fetchStatusRoles() above (threaded through getSpawnSpec()'s opts into buildPrompt()).
  // No opts.statusRoles at all (unit test, a caller that didn't thread it) → legacy name,
  // so prompts stay byte-identical to pre-C1184 whenever the caller doesn't opt in.
  resolveStatusForRole(role, opts = {}) {
    return (opts.statusRoles && opts.statusRoles[role]) || LEGACY_ROLE_NAMES[role];
  }

  // ── Per-task effort (TPT286) ──
  static taskEffort(task) {
    const level = typeof task?.effort === 'string' ? task.effort.trim().toLowerCase() : '';
    return EFFORT_LEVELS.includes(level) ? level : null;
  }

  // Task values use the API vocabulary; discovered defaults already use the CLI's.
  resolveEffort(task, config = require('../config'), nativeTaskLevel = level => level) {
    const level = BaseTaskAgent.taskEffort(task);
    if (level) return nativeTaskLevel(level);
    if (this.id !== 'claude' && this.id !== 'codex') return null;
    return config?.USER_DATA_ROOT ? peekModelEntry(this.id, config)?.defaults?.effort ?? null : null;
  }

  // Full ordered status-name list for this project (used where a prompt enumerates every
  // status, e.g. pi-agent's REST recipe). No opts.statusNames → legacy 5 names.
  resolveStatusNames(opts = {}) {
    return (Array.isArray(opts.statusNames) && opts.statusNames.length > 0)
      ? opts.statusNames
      : LEGACY_STATUSES.map(s => s.name);
  }

  // ── Project VCS settings (C1215) ──
  // Same async-resolve-once/sync-read split as the status-role pair above:
  // fetchVcsSettings() runs once per spawn (terminal-session.js's spawnTerminal(),
  // fail-open — see vcs-settings.js) and is threaded through getSpawnSpec()'s opts into
  // buildPrompt() as opts.vcsSettings; resolveVcsDirective() is the pure sync read.
  // No opts.vcsSettings at all (unit test, an out-of-tree caller that didn't thread it)
  // → '' — same absent-key fallback contract status-roles.js gives when opts.statusRoles
  // is absent. C1561: buildVcsDirective() no longer has a '' branch of its own (VCS_OFF
  // now renders a real prohibition block) — this guard is the ONLY place '' still comes
  // from, and only when the key itself was never threaded through. A real spawn always
  // resolves and threads a real vcsSettings object (terminal-session.js), even for a
  // VCS-off project, so every real kickoff prompt gets a directive.
  static async fetchVcsSettings(backend) {
    return fetchVcsSettings(backend);
  }

  resolveVcsDirective(opts = {}) {
    if (this.id === 'codex' && opts.vcsContext) return require('../vcs-context').buildVcsContextDirective(opts.vcsContext);
    return opts.vcsSettings ? buildVcsDirective(opts.vcsSettings) : '';
  }

  // ── Tag-description backfill directive (C1513) ──
  // Same async-resolve-once/sync-read split as the VCS pair above: fetchTagDescriptions()
  // runs once per spawn (terminal-session.js, fail-open — see tag-descriptions.js) and is
  // threaded through getSpawnSpec()'s opts as opts.tagDescriptions; buildTagDescriptionDirective()
  // is the pure sync read, called from inside buildPrompt(). No opts.tagDescriptions at all
  // (unit test, an out-of-tree caller that didn't thread it) -> '' — the exact same
  // byte-identical-prompt fallback resolveVcsDirective() gives when opts.vcsSettings is absent.
  // Overridable per-agent — pi-agent.js overrides it for compact/no-MCP wording, same as it
  // overrides resolveVcsDirective().
  static async fetchTagDescriptions(backend, taskTags) {
    return fetchTagDescriptions(backend, taskTags);
  }

  buildTagDescriptionDirective(opts = {}) {
    return buildTagDescriptionDirective(opts.taskTags, opts.tagDescriptions);
  }

  // Always include process-safety rules; they need no project data. Compact wording
  // preserves both rules within Pi's prompt budget. npm lifecycle re-exec changes
  // descendant argv, so abort background work by captured PID/process group.
  buildProcessSafetyDirective(opts = {}) {
    if (opts.compact) {
      return [
        'Process safety:',
        '- Before any `npm run` command, check `node --version` against this project\'s pinned Node (`.nvmrc`/`.tool-versions`/`engines.node`) and switch first — a mismatched npm can silently recurse and exhaust the machine.',
        '- Abort a backgrounded command by its PID or process group only, never `pkill -f "<command text>"` — npm\'s lifecycle re-exec drops the outer command text from descendant argv.',
      ].join('\n');
    }
    return [
      'Process safety:',
      '- Before running any `npm run` command (build/typecheck/test/etc.), verify the active Node matches this project\'s pinned version (check `.nvmrc`, `.tool-versions`, or `engines.node` against `node --version`) and switch to it first. A stale ambient npm can silently ignore `--workspace`/`--workspaces` flags and let a self-referential script recurse without bound — this has previously produced thousands of runaway processes and exhausted a real machine.',
      '- To abort a backgrounded command, kill it by the PID or process group you captured when starting it — never by matching the command-line text (`pkill -f "..."`). npm\'s internal lifecycle re-exec replaces each descendant\'s argv with just the currently-running script name, so a substring match on the original command can never catch a runaway recursive chain.',
    ].join('\n');
  }

  // Always include standing-KB versus task-resolution guidance. Pi receives compact,
  // MCP-free wording because its kickoff prompt is echoed and size-limited.
  // opts.guardedCompletion (TPT576) — set by buildSharedPreamble() when the spawn carries a
  // vcsContext, whose resolution mandate finishes through complete_task: task narrative then goes
  // in that tool's resolution, not a separate create_task_comment. Compact wording names neither.
  buildKbHygieneDirective(opts = {}) {
    if (opts.compact) {
      return [
        'KB hygiene:',
        '- ai/architecture/*.md holds standing system concepts only, written for a reader who never saw this task.',
        '- Task-specific material never goes there (investigation notes, evidence tables, dated findings, corrections of your own earlier analysis): put it in the resolution comment.',
        '- Keep a KB line only if it stays true and useful once this task is forgotten.',
      ].join('\n');
    }
    const narrativeTarget = opts.guardedCompletion
      ? 'All of that goes in the resolution you pass to `complete_task(task_key, resolution)` instead; it is posted as this task\'s `type: "resolution"` comment.'
      : 'All of that goes in `create_task_comment(task_key, content, type: "resolution")` on this task instead.';
    return [
      'KB hygiene:',
      '- `ai/architecture/*.md` is reference material about how this system works — standing concepts only: module responsibilities, schema, endpoints, file inventories, invariants, and gotchas that stay true after this task ships. Write every line for a reader who has never heard of this task.',
      `- Never put task-specific material in a KB file: investigation logs, evidence tables, query output, dated findings, "correction after reviewing the data" passages, before/after narratives, or anything that reads as an update to your own earlier analysis. ${narrativeTarget}`,
      '- Test every KB line before writing it: would it still be worth reading a year from now, with this task long forgotten? Yes → KB. No → resolution comment.',
      '- To see how similar work was resolved before, call `list_task_resolutions(tags=[...])`. Past-task narrative lives in task comments by design — do not go looking for it in `ai/architecture/*.md`, and do not add it there.',
    ].join('\n');
  }

  // The prompt uses the scaled sub-agent/background allowance. The watchdog enforces
  // separate process and memory thresholds. `limits` is the object terminal-session.js threads
  // through as opts.agentLimits; a missing or invalid maxSubagents falls back to the default, so
  // the directive is always present. Pure — no env or config read here.
  buildResourceLimitsDirective(limits, opts = {}) {
    const raw = limits && limits.maxSubagents;
    const cap = Number.isSafeInteger(raw) && raw > 0 ? raw : AGENT_LIMIT_DEFAULTS.maxSubagents;
    if (opts.compact) {
      return [
        'Resource limits:',
        `- Run at most ${cap} sub-agents or background commands in parallel, counted together; run test and build commands one at a time, never in parallel.`,
        '- Wait on the original job in its slot. Stop all background work you started before finishing.',
      ].join('\n');
    }
    return [
      'Resource limits:',
      `- Run at most ${cap} sub-agents or background commands in parallel, counted together. Wait for one to finish before starting another, and do the work in this session when it fits here instead of delegating it. Task App watches this session's process tree and may pause or stop a session that goes past its limits.`,
      '- Never run test or build commands in parallel — one at a time, each finished before the next starts, and never a second run of a suite that is still running.',
      '- Wait on the original job in its slot. Collect its exit status directly. A separate monitor, sleep loop or shell following a PID or log would add work.',
      '- Before finishing, stop every background command and sub-agent you started (by the PID or process group you captured) and confirm nothing is left running.',
    ].join('\n');
  }

  // ── Computer use (TPT9225) ──
  // The run's desktop control: resolveComputerUse()'s answer (computer-use.js) for this adapter,
  // or null when the adapter does not wire computer use. terminal-session.js asks once per spawn
  // and threads the answer into getSpawnSpec() as opts.computerUse; the adapter applies it and
  // hands buildPrompt() what it applied, so buildComputerUseDirective() speaks only of a server
  // the run really has.
  // eslint-disable-next-line no-unused-vars
  async detectComputerUse(config) { return null; }

  // Only a run whose opts.computerUse is available gets it: check UI changes in the running app,
  // leave the live TipATask app alone (quitting it ends every agent session, this one included,
  // and its windows hold live agent terminals), screenshots only while planning — the hook or gate
  // enforces that; this says why. The Plan line goes to planning runs (Plan, or legacy without a
  // policy). Compact wording is echoed by Pi: no question mark, sentinel or numbered option.
  buildComputerUseDirective(opts = {}) {
    const computerUse = opts.computerUse;
    if (computerUse?.available !== true) return ['codex', 'pi'].includes(computerUse?.provider) && computerUse?.reason ? `Computer use unavailable: ${computerUse.reason}` : '';
    const tools = computerUse.toolPrefix ? `the computer-use tools (\`${computerUse.toolPrefix}*\`)` : 'the computer-use tools';
    const planning = !opts.permissionPolicy || opts.permissionPolicy.planning === true;
    if (opts.compact) {
      return [
        'Computer use:',
        `- Check UI changes in the running app with ${tools}: screenshots, clicks, typing. State what you checked in the resolution.`,
        '- Never quit, restart or close the live TipATask app, kill its processes, or click or type in its windows: it runs this session. Check TipATask changes in a separate dev instance.',
        planning ? '- Plan mode: screenshots only until the plan is approved.' : '',
        '- If the tools are missing, say so and verify another way.',
      ].filter(Boolean).join('\n');
    }
    return [
      'Computer use:',
      `- This run can see and control the desktop with ${tools}. Use them to check UI changes in the running app before you finish: start it, take screenshots, and click or type through the changed flow. State in the resolution what you checked, or why you could not.`,
      '- Never quit, restart or close the live TipATask app and never kill its processes: it hosts this session and every other running agent session. Never click or type in its windows, whose terminals belong to running agents. To check a change to TipATask itself, run a separate development instance with its own port and user-data directory.',
      planning ? '- While this run is in Plan mode the computer-use tools only look: take screenshots, and click, type or open apps after the plan is approved.' : '',
      '- Ask for access only to the apps the check needs, and close what you opened when you are done. If the computer-use tools are missing in this session, say so in the resolution and verify another way.',
      computerUse.backend === 'tipatask' ? '- This backend captures one approved app window. Supply its exact bundle identifier as app on screenshot, left_click and type; coordinates belong to that window image. Fresh tool connections require fresh consent.' : '',
    ].filter(Boolean).join('\n');
  }

  // A question batch precedes the plan and uses a separate sentinel: plan readiness is
  // latched once per session, and planReady outranks attention in a shared output tail.
  // Keep the directive safe when echoed into agent output: no bare sentinel line,
  // question mark, approval prompt, or numbered option that matches dialog detection.
  // Lettered options avoid the numbered-row detector; compact wording fits Pi's budget.
  buildClarifyDirective(opts = {}) {
    if (opts.compact) {
      return [
        'Clarifying questions:',
        '- You have no question tool and no picker here. Ask only when the task says to, or when a choice would change the plan and nothing in the task or the repo settles it — otherwise decide and note it as an Assumption line in the plan.',
        '- Ask in plain text before the plan — the one exception to writing the plan immediately — and never in the same response as the plan or its plan-ready line: a numbered list of 3-5 questions, each with 2-5 indented options lettered A) B) C), likeliest first, the last always an open "something else", and one line above the list saying the user can reply with letters like 1A 2C or their own wording; then stop, the last line of that response, alone on it, reading exactly the words Questions ready. — the next line typed into this terminal is the user\'s reply, and you resume from there, batch by batch.',
      ].join('\n');
    }
    return [
      'Clarifying questions:',
      '- You have no question tool and no interactive picker in this terminal. Ask the user only when the task tells you to, or when a choice would change the shape of the plan and nothing in the task text, its comments or the repo settles it. Anything you could settle by reading is not a question — read it and move on.',
      '- Ask by writing a plain numbered text list, one question per line with no box-drawing or cursor-marker characters, 3-5 questions per batch, giving every question 2-5 indented option lines lettered A) B) C) — concrete alternatives, likeliest first, the last one always an open "something else" choice — and one short line before the list saying the user can answer with letters like 1A 2C or type their own wording instead, then end that response immediately after the list with no further prose and no further tool calls, making its very last line, by itself with nothing else on it, read exactly the words Questions ready. — the next line typed into this terminal is the user\'s reply, and you resume from there, repeating this list-then-stop pattern for any follow-up batch until every question is answered.',
      '- A question batch is the one exception to writing the plan immediately: it comes before the plan and replaces it for that response — no plan text, no partial plan, and never the plan-ready line alongside questions. That line belongs only to the response carrying the finished plan; Task App latches it once per session, so one emitted before the answers arrive cannot be withdrawn and will not fire again after you revise the plan.',
      '- Never stall on a question you can answer yourself, and never wait on an answer you did not actually ask for. When the choice is minor, or the user has already told you to decide, skip the batch: write the plan and record the call as an explicit Assumption line inside it.',
    ].join('\n');
  }

  // Task status depends on this task's scope and verification, not unrelated work.
  // Use workflow concepts rather than literal status names so custom registries still work.
  // Compact wording is echoed by Pi: no MCP names, questions, or readiness sentinels.
  buildTaskStatusDirective(opts = {}) {
    if (opts.compact) {
      return [
        'Task status scope:',
        '- Complete only when this task\'s scope and checks pass; own regressions block.',
        '- Unrelated tasks or suite failures are caveats, not blockers, unless user/task explicitly links them. Check relevance; report evidence in resolution and reply.',
      ].join('\n');
    }
    return [
      'Task status scope:',
      '- Decide this task\'s completion or blocked status from its own requested scope and task-local verification. Complete only when that scope is fully implemented and relevant checks pass; incomplete scope, relevant failures, and regressions caused by your changes block completion.',
      '- Unrelated unfinished tasks and unrelated failures in a broad test suite are caveats, not blockers for this task, unless the user or task explicitly connects them to its acceptance criteria. Report these caveats and the evidence for treating them as unrelated in this task\'s resolution comment and final reply.',
      '- Investigate a failure\'s relevance before classifying it; never assume it is unrelated merely because it occurs outside the files you edited. Deferring requested work to another task does not make this task complete.',
    ].join('\n');
  }

  resolveHarness(opts) {
    const harness = opts.harness || projectHarness(opts.projectPath || require('../config').PROJECT_ROOT);
    return taskHarness(harness, opts.task?.description);
  }

  buildPresetDirective(harness) {
    return presetDirective(harness, 'executor');
  }

  // Follow-ups are an exception for evidenced shipped defects/risks or required manual steps.
  // Prefer outstanding-task comments; cap new tasks at two per run. Workflow concepts, not status names,
  // as above. opts.guardedCompletion names complete_task as the deadline (see buildKbHygieneDirective).
  // Compact wording is echoed by Pi and serves its REST and bridge modes alike: no MCP names or questions.
  buildFollowUpDirective(opts = {}) {
    if (opts.compact) {
      return [
        'Follow-up capture:',
        '- After implementing, before completion: Zero follow-ups is the normal result. Only capture a defect, data risk or security issue in shipped behavior, or a manual step the user must take. Never file improvements, refactors, extra tests, doc ideas, nice-to-haves or own-scope work; finish own scope. Skip trivia.',
        '- If eligible, search not-started/urgent tasks; never duplicate. Prefer a comment (type comment: source key, finding, impact); edit steps only if wrong. Never touch in-progress/done/canceled tasks.',
        '- At most 2 new tasks per run, each with one sentence of evidence. One concern per self-contained task: problem, files, steps, verification, registered tags, this task\'s priority unless deps push later, tildes as \\~, HUMAN only for user-only steps. List keys filed/updated in resolution and reply; otherwise report none.',
      ].join('\n');
    }
    const deadline = opts.guardedCompletion ? 'before `complete_task`' : 'before the final status update';
    return [
      'Follow-up capture:',
      `- After implementation and ${deadline} — never while planning, which forbids task writes — apply follow-up capture only as an exception. Zero follow-ups is the normal result.`,
      '- Only capture a defect, data risk or security issue in shipped behavior, or a manual step the user must take. Never file improvements, refactors, extra tests, doc ideas, nice-to-haves or things already covered by this task.',
      '- For an eligible finding, search outstanding tasks first — only tasks in the project\'s not-started and urgent statuses count: `list_tasks` filtered by each of those statuses, then `get_task` on likely matches. Never file a duplicate of an existing task.',
      '- Prefer a comment on an existing outstanding task: `create_task_comment(task_key, content, type: "comment")` naming this task\'s key, the finding and its consequence for that task. Edit its description with `update_task` only when one of its steps is now wrong. Never touch a task that is in progress, done or canceled.',
      '- At most 2 new tasks per run, each with one sentence of evidence. Only when no outstanding task covers an eligible finding, file one concern per task: reserve keys with `reserve_task_keys` (category HUMAN only for steps only the user can do), then fill each key with `update_task`. The description must be self-contained: problem, evidence, files, numbered steps, verification. Use registered tags (tt-* module + action + detail), registering a new tag with a real description first. Set its priority to this task\'s priority (same sprint) unless its dependencies push it later. Escape every `~` as `\\~`.',
      '- Skip trivia nobody would act on. Never file work this task\'s own scope requires: finish it, because deferring it does not complete this task.',
      '- List every task you filed or updated, by key, in the resolution\'s follow-ups section and in your final reply; otherwise report none.',
    ].join('\n');
  }

  // ── KB discovery in compose mode (TPT9317) ──
  // A project created with the wizard's compose preset ("compose the knowledge base as you go")
  // has KB_MODE 'compose' in its .tipatask/config.json and ran no discovery tasks, so its KB grows
  // from the coding tasks themselves. Same resolve-once/sync-read split as the VCS pair above:
  // terminal-session.js calls resolveKbMode() once per spawn with the session's project root and
  // threads the answer into getSpawnSpec()'s opts as opts.kbMode; buildKbDiscoveryDirective() is
  // the pure read. Per project by design (tt-project-config.md § KB_MODE): never process.env.
  static resolveKbMode(projectRoot) {
    if (typeof projectRoot !== 'string' || !projectRoot) return null;
    return readProjectConfig(projectRoot)?.KB_MODE === KB_MODE_COMPOSE ? KB_MODE_COMPOSE : null;
  }

  // Only a CODING task of a compose project gets it (opts.task is the fetched task row); any other
  // project, a HUMAN task or a run without a task row gets ''. The agent inspects the code the task
  // touches, creates the missing tt-* tags, writes standing facts into the matching architecture
  // doc and tags the task — in this task, never through a separate discovery task.
  // opts.guardedCompletion names complete_task as the deadline (see buildFollowUpDirective).
  // opts.tagStep is the compact variant's tag step (Pi passes its bridged tool or REST steps).
  // Compact wording is echoed by Pi: no questions, status literals or MCP names of its own.
  buildKbDiscoveryDirective(opts = {}) {
    if (opts.kbMode !== KB_MODE_COMPOSE || opts.task?.category !== 'CODING') return '';
    if (opts.compact) {
      const tagStep = opts.tagStep || 'create its tt-* tag with a real description';
      return [
        'KB discovery:',
        '- This project composes its KB as it goes: document what this task touches here, never in a separate discovery task.',
        `- Inspect the code you read or change. For each touched module no tt-* tag covers, ${tagStep}. Put its standing facts in its ai/architecture/tt-*.md (stack, layout, commands: GENERAL.md) and add each touched module's tag to this task before completion.`,
      ].join('\n');
    }
    const deadline = opts.guardedCompletion ? 'before `complete_task`' : 'before the final status update';
    return [
      'KB discovery:',
      '- This project composes its knowledge base as it goes: it was created with no discovery tasks, so `ai/architecture/` documents only what earlier tasks touched. This task documents what it touches, in this session: never file a separate discovery or documentation task for it.',
      '- Inspect the code this task touches — the files you read or change, the module each belongs to, and the endpoints, schema, config and behavior involved — and compare it with what `ai/architecture/GENERAL.md` and the matching `tt-*.md` docs already say. Planning only reads; the writes below come once implementation starts.',
      '- For each touched module no `tt-*` tag covers — check `list_system_tags` first, since another task may have just added it — call `create_system_tag(tag_name, description, architecture_hint)` with a real one-line description and an `architecture_hint` naming the module\'s purpose, key files and endpoints, then follow the `next_step` it returns so the stub is on disk before you edit it.',
      '- Write what you learned into the matching doc as standing facts: `ai/architecture/tt-*.md` for a module (responsibilities, files, endpoints, schema, invariants, gotchas), `ai/architecture/GENERAL.md` for stack, layout, env vars and commands. Replace each "not documented yet" placeholder your work now covers. KB hygiene above still applies.',
      `- Tag this task ${deadline}: \`update_task\` with a final tag list carrying the \`tt-*\` tag of every module it touched.`,
    ].join('\n');
  }

  // ── CI-compatible tests (TPT9393) ──
  // A project that holds the Task App's own source (CI_TEST_SUITE above) also runs that source's
  // unit suite on GitHub, where a change can fail in a test file its author never opened: source
  // scans, vm harnesses and whole-prompt comparisons in other files read it. Same
  // resolve-once/sync-read split as resolveKbMode(): terminal-session.js calls resolveCiTests()
  // once per spawn with the session's project root and threads the answer into getSpawnSpec()'s
  // opts as opts.ciTests; buildCiTestDirective() is the pure read. null for every other project,
  // whose kickoffs must not name a suite they do not have. `dir` is the checkout relative to the
  // project root ('' for the root itself); `doc` is the project's CI test checklist, null when its
  // knowledge base has no such section. Reads the project tree only, never throws.
  static resolveCiTests(projectRoot) {
    if (typeof projectRoot !== 'string' || !projectRoot) return null;
    const dir = CI_TEST_SUITE.checkouts.find(rel => isTaskAppCheckout(path.join(projectRoot, rel)));
    if (dir === undefined) return null;
    return { dir, doc: hasCiTestChecklist(projectRoot) ? CI_TEST_SUITE.doc : null };
  }

  // Only a run whose opts.ciTests is resolved gets it: run the whole suite after the last source
  // or test change and before the commit, because a focused run is not a CI result, and write
  // tests that do not depend on this machine. The checklist line names opts.ciTests.doc when the
  // project has it. Compact wording is echoed by Pi: no questions, status literals or MCP names.
  buildCiTestDirective(opts = {}) {
    const suite = opts.ciTests;
    if (!suite || typeof suite.dir !== 'string') return '';
    const at = rel => (suite.dir ? `${suite.dir}/${rel}` : rel);
    const section = CI_TEST_SUITE.section;
    if (opts.compact) {
      const changed = suite.dir
        ? `under ${suite.dir} (src, main, main.js, preload.js or a test)`
        : 'to src, main, main.js, preload.js or a test';
      const where = suite.dir ? 'from that directory' : 'from the project root';
      const checklist = suite.doc ? `: follow ${suite.doc} § ${section}` : '';
      return [
        'CI-compatible tests:',
        `- After your last change ${changed} and before the commit, run the whole suite ${where} under its pinned Node: \`node ${CI_TEST_SUITE.runner}\`. In one Bash call (timeout ${CI_TEST_SUITE.waitSeconds}s), append \`& wait "$!"\`. Need exit 0, \`# fail 0\` and no guard violation. A focused run is not a CI result: tests in other files read that source.`,
        `- New or changed tests for GitHub (Linux, committed files only, no signed-in account, no real network, no fixed timing)${checklist}.`,
      ].join('\n');
    }
    const suiteLabel = suite.dir ? `The Task App unit suite in \`${suite.dir}\`` : 'This project\'s unit suite';
    const where = suite.dir ? `from \`${suite.dir}\`` : 'from the project root';
    const checklist = suite.doc ? ` Apply the checklist in \`${suite.doc}\` § ${section} before the commit.` : '';
    return [
      'CI-compatible tests:',
      `- ${suiteLabel} also runs on GitHub, in the job "Task App test suite": a Linux runner, the committed public snapshot, no signed-in account, no Electron binary. Its tests read production source (source scans, vm harnesses that run a function cut out of a module, comparisons of a whole spawn prompt), so a change under \`${at('src')}\`, \`${at('main')}\`, \`${at('main.js')}\` or \`${at('preload.js')}\` (or to \`scripts/\`, \`templates/\` or \`package.json\`, which tests also read) can break a test file you never opened.`,
      `- After your last change to that source or to a test, and before the commit (before completion when this run does not commit), run the whole suite ${where} under the Node pinned in its \`.nvmrc\`: \`node ${CI_TEST_SUITE.runner}\`. Require \`# fail 0\` in the totals and no guard violation after them. A focused run of this task's own tests is not a CI result.`,
      `- Start the suite once as a background job, save its handle and output, and wait once for that job's exit (timeout ${CI_TEST_SUITE.waitSeconds}s). Use the tool's completion notification or its wait on the same handle. Read the exit status and final output from that run. Require exit 0. If the wait expires, report the timeout and stop the captured job if still running before any retry.`,
      '- Fix every failure your change caused, in whichever test file it appears. A failure that was already red before your change is a caveat to report with that evidence, never one to leave unexamined.',
      `- When you add or change a test, keep it independent of this machine: no signed-in account, no file outside the committed tree, no macOS-only path or filename case, no real network or PTY, no fixed timing.${checklist}`,
    ].join('\n');
  }

  // Preparation and child continuation share the normal task permission and tool profiles.
  buildParentPreparationDirective(opts = {}) {
    if (!(opts.parentPreparation ?? opts.task?.isObjective)) return '';
    const call = opts.nextCall || '`start_next_tasks(task_key)`';
    if (opts.compact) return [
      'Parent objective preparation:',
      '- Research full task/comments, KB, source, existing tasks and dependencies. Preserve every requirement, literal URL/image/copy block; avoid duplicates and guessed paths.',
      '- Follow selected permissions: Plan waits for approval before task writes, code or starts; Auto/Bypass proceed with normal tool gates.',
      '- Persist an expanded parent description, or concrete linked children via create_task(parent_key: this parent key). Without that tool/field, use the credential-safe task CLI POST /tasks with numeric parent_id. Refine only not-started children; leave in-progress and closed children unchanged. Keep original text; add concrete files/symbols, steps/checks, registered tags and dependency order. Save the whole breakdown first.',
      `- With children, call ${call} with THIS parent key to start the first ready child; report handoff and end preparation. This handoff replaces this run's normal completion checklist: never complete the parent or launch processes yourself. Guarded child completions continue one at a time; failure/cancellation stops. Parent closes through the child-status cascade.`,
      '- Without children, implement and verify this parent now, then guarded completion. Preparation alone is not completion. Never open New Objective chat or emit proposal JSON.',
    ].join('\n');
    return [
      'Parent objective preparation:',
      '- Research before implementation: read this task and its full comments, preserve every requirement, URL, image reference and verbatim copy line. Inspect relevant architecture, source, existing tasks and dependencies; use evidence instead of guessing file paths or behavior. Reuse existing work and avoid duplicate tasks.',
      '- Respect this run\'s permission policy. In Plan mode, research and present the preparation/execution plan first; wait for approval before any task writes, implementation or child starts. Auto and Bypass proceed under their normal tool permissions without a separate planning pause.',
      '- After any required approval, persist an expanded, self-contained description on this same parent, or create subtasks with create_task(parent_key: this parent task key), or refine its not-started children. Leave in-progress and closed children unchanged. If the connected API lacks parent_key, use the credential-safe task CLI with POST /tasks and parent_id set to the parent numeric dbId: ELECTRON_RUN_AS_NODE=1 "$TIPATASK_TOOL_EXEC" "$TIPATASK_TOOL_SCRIPT" POST /tasks with JSON on stdin. Never read or pass a token. Keep the original source material verbatim. Each child needs concrete files/symbols, implementation steps and verification, registered module/action/detail tags, and explicit dependencies. Split only when distinct work needs separate sessions; order overlapping source changes through dependencies. Save the entire breakdown before starting work.',
      `- With children, do not implement or complete the parent. Call ${call} with THIS parent\'s key after all children are saved: Task App starts the first ready child immediately, then one child at a time after guarded completion. Report the handoff and end preparation; this handoff replaces this preparation run's normal completion checklist. Never launch agent processes yourself or mark children in progress yourself. The parent closes through the existing child-completion cascade only after its children close. A failed, blocked or canceled child stops the chain.`,
      '- Without children, immediately implement and verify the expanded parent in this same session, then use normal guarded completion. Preparation alone is not completion. Never replace this flow with New Objective chat or proposal JSON.',
    ].join('\n');
  }

  buildObjectiveContinuationDirective(opts = {}) {
    if (!opts.objectiveChain || (opts.parentPreparation ?? opts.task?.isObjective)) return '';
    const call = opts.nextCall || '`start_next_tasks(task_key)`';
    return `Parent objective execution: implement only this child, honoring this run\'s selected permissions. Guarded completion starts at most one next ready child inside the same parent, with this run\'s agent, model and permissions. Never start siblings yourself or change the parent\'s status. Failure, cancellation or refused completion stops the chain. Retry ${call} with this child\'s key once only if cowboyNext.reason is unavailable; report cowboyNext in the final reply.`;
  }

  // Cowboy chain hand-off (ai/architecture/tt-task-agent.md § Cowboy Directive). Every ordinary
  // task run gets it: scope, permission mode and successors may change after launch. Objective
  // chains have their own directives. Task App picks and starts the next tasks. The completion call
  // (complete_task / `tt complete`) asks for them itself and returns the answer as `cowboyNext`; the
  // agent calls start_next_tasks only to retry an `unavailable` answer, once. opts.nextCall is how this
  // agent reaches start_next_tasks (Pi passes its bridged tool or `tt next`). Compact wording is echoed
  // by Pi and must stay compact: no questions or status literals.
  buildCowboyDirective(opts = {}) {
    if (opts.objectiveChain || (opts.parentPreparation ?? opts.task?.isObjective)) return '';
    const call = opts.nextCall || '`start_next_tasks(task_key)`';
    if (opts.compact) {
      return [
        'Cowboy chain:',
        '- Cowboy scope, permission mode and successor tasks can change mid-run; do not rely on the startup snapshot. Completion (completed:true) asks Task App for a live decision; read cowboyNext.',
        `- Never pick, start or work on the next tasks yourself. Retry with ${call} once, only if cowboyNext.reason is unavailable. Completion refused or blocked: the chain stops. Final message: the started task keys (or none) and the reason.`,
      ].join('\n');
    }
    return [
      'Cowboy chain:',
      '- Cowboy scope, permission mode and successor tasks can change while the task runs. Do not rely on the startup snapshot. When `complete_task` succeeds (it returns completed:true), it asks Task App for a live decision. Task App picks any eligible next tasks and starts each one in its own new agent session with this run\'s agent and model. Read the returned `cowboyNext`: it lists the tasks it started, the reason, and `skipped` candidates when supplied. Reasons such as `not_cowboy` and `no_run_capability` mean no tasks started.',
      '- Never pick, start or work on the next tasks yourself: no status changes on them, no new terminals, agent sessions or CLI launches. `complete_task`, with the one retry below, is the only way the chain continues.',
      `- Call the tipatask-local tool ${call} only as a retry: once, with this task's key, when \`cowboyNext.reason\` is \`unavailable\` (Task App could not read the tasks). After any other answer, do not call it.`,
      '- If `complete_task` refused or this task ends blocked, the chain stops here.',
      '- In your final message, list the started task keys from `cowboyNext` (or from the retry), or that none started, and the reason it returned.',
    ].join('\n');
  }

  // TPT611 — closing sentence for the Claude/Codex guarded-completion mandate: the last message
  // must carry the evidence the definition-of-done line (vcs-settings.js) gates on, beside the
  // follow-up keys, and only after follow-up capture and complete_task. The sha clause follows
  // the live commit flag. `completeTool` is the agent's own name for the tool.
  static buildFinishChecklist(opts = {}, { completeTool = 'complete_task' } = {}) {
    const vcs = (opts.vcsContext && opts.vcsContext.vcs) || opts.vcsSettings || {};
    const sha = vcs.type === 'git' && vcs.commit === true
      ? 'the `<TASK_KEY>:` commit sha for each repository you changed, '
      : '';
    return `Final-message checklist: after Follow-up capture and ${completeTool}, your last message must state ${sha}the ${completeTool} result (completed, or the blockers it listed and the on_fire fallback you applied), next to the follow-up task keys; a last message without these means the task is not finished.`;
  }

  // ── Shared directive assembly ──
  // The single place every adapter's buildPrompt() gets its common directives from, so a new
  // or reordered directive is one edit here instead of three hand-synced call sites.
  //
  // getPreamblePolicy() is the explicit per-agent wording policy:
  //   compact — short, no-MCP-names, echo-safe wording for a tightly budgeted kickoff prompt
  //             that is echoed verbatim into the agent's own TUI (Pi).
  //   clarify — whether the agent needs the text clarifying-question mechanism at all. false
  //             for an agent with a native question tool (Claude's AskUserQuestion).
  // Base default is "full wording, text questions" — what an agent with MCP but no question
  // tool needs (Codex). Override per agent rather than passing knobs at call sites.
  getPreamblePolicy() {
    return { compact: false, clarify: true };
  }

  // Returns SLOTS, never a joined string: framing, separators and placement differ per adapter
  // (Claude joins with blank lines inside one template, Codex/Pi splice array lines, and Pi
  // places the directives after its grep note where Codex places them before), so each
  // buildPrompt() keeps ownership of where the slots land.
  //   directives — [vcs, tagDesc, processSafety, resourceLimits, computerUse, kbHygiene, kbDiscovery, ciTests, taskStatus, followUps, cowboy, parentPreparation, objectiveContinuation]
  //                in that fixed order, empties dropped, so absent optional data (no opts.vcsSettings,
  //                nothing blank in opts.tagDescriptions, no available opts.computerUse, no compose
  //                opts.kbMode for a CODING opts.task, no opts.ciTests, no bypass opts.cowboyChain) emits
  //                no directive and no stray separator. resourceLimits reads opts.agentLimits and is never empty.
  //   clarify    — deliberately NOT part of `directives`: it must sit directly beside the
  //                adapter's own plan-ready instruction (see buildClarifyDirective's ORDERING
  //                note). Execution policies use mode-specific communication instead;
  //                native-question agents omit only the text question mechanism.
  // The individual strings are returned too, for an adapter that needs to place one alone.
  // resolveVcsDirective()/buildTagDescriptionDirective() are reached through `this`, so a
  // subclass override (pi-agent.js's compact/REST wording) still applies.
  // Legacy SIMPLE_MODE and Claude's Design Mode return early in adapters. Explicit
  // policies retain the shared directives even in SIMPLE_MODE.
  // kbHygiene, kbDiscovery and followUps get guardedCompletion only when opts.vcsContext is present
  // (the Claude/Codex resolution mandate then finishes through complete_task); without it, args stay `variant`.
  buildSharedPreamble(opts = {}) {
    const policy = this.getPreamblePolicy();
    const variant = policy.compact ? { compact: true } : {};
    const completion = opts.vcsContext ? { ...variant, guardedCompletion: true } : variant;
    const vcs = this.resolveVcsDirective(opts);
    const tagDesc = this.buildTagDescriptionDirective(opts);
    const harness = this.resolveHarness(opts);
    const preset = this.buildPresetDirective(harness);
    const processSafety = harness.software ? this.buildProcessSafetyDirective(variant) : '';
    const resourceLimits = this.buildResourceLimitsDirective(opts.agentLimits, variant);
    const computerUse = this.buildComputerUseDirective({ ...opts, ...variant });
    const kbHygiene = harness.softwareOnly ? this.buildKbHygieneDirective(completion)
      : 'Keep reusable project facts in the knowledge base and task-specific evidence in the resolution.';
    const kbDiscovery = harness.softwareOnly ? this.buildKbDiscoveryDirective({ ...opts, ...completion }) : '';
    const ciTests = harness.software ? this.buildCiTestDirective({ ...opts, ...variant }) : '';
    const taskStatus = this.buildTaskStatusDirective(variant);
    const replyLanguage = this.buildReplyLanguageDirective({ ...opts, ...variant });
    const followUps = this.buildFollowUpDirective(completion);
    const cowboy = this.buildCowboyDirective({ ...opts, ...variant });
    const parentPreparation = this.buildParentPreparationDirective({ ...opts, ...variant });
    const objectiveContinuation = this.buildObjectiveContinuationDirective({ ...opts, ...variant });
    const clarify = this.buildCommunicationDirective(opts);
    return {
      vcs,
      tagDesc,
      processSafety,
      resourceLimits,
      computerUse,
      kbHygiene,
      kbDiscovery,
      ciTests,
      taskStatus,
      replyLanguage,
      followUps,
      cowboy,
      parentPreparation,
      objectiveContinuation,
      preset,
      directives: [vcs, tagDesc, preset, processSafety, resourceLimits, computerUse, kbHygiene, kbDiscovery, ciTests, taskStatus, replyLanguage, followUps, cowboy, parentPreparation, objectiveContinuation].filter(Boolean),
      clarify,
    };
  }

  // Idle-silence window (ms) used by the terminal-session paste-injection detector (C947):
  // once the PTY has emitted no onData for this long, the pending phase (paste or Enter)
  // fires. Override per-agent to tune for slower/faster TUIs.
  getPasteSilenceMs() { return 400; }

  // Pattern that, while present in the rolling PTY tail after the submit Enter, shows the pasted
  // kickoff is still sitting unsent in the input box (terminal-session.js's submit verification).
  // null (default) = this agent has no such on-screen marker, so its Enter is never re-sent.
  getUnsentPasteRe() { return null; }

  // (TPT571) Pattern for this agent's EMPTY idle composer row (prompt marker + placeholder hint,
  // nothing typed). Seen as the last thing drawn after the kickoff paste + Enter, with the PTY
  // silent and no paste chip ever echoed, it proves the paste never reached the composer —
  // terminal-session.js's submit verification then re-pastes the kickoff once (bounded). null
  // (default) = no such row is known for this agent, so a lost paste is never retried.
  getEmptyComposerRe() { return null; }

  // (TPT9048) Pattern for the TUI's "a submission is queued behind startup" footer. While it is
  // visible after the kickoff Enter, submit verification waits instead of re-sending Enter (the
  // TUI replays the queued submission itself; another key would cancel it). null = no such state.
  getStartupWaitRe() { return null; }

  // (TPT9048) Pattern matched against the rolling tail before the kickoff is pasted: the agent's
  // composer only accepts a real submission once this is on screen. null = paste after the boot
  // floor + silence alone (every agent today except Codex on Windows). Bounded by
  // getComposerReadyMaxMs(): past that the paste goes out regardless and verification covers it.
  getComposerReadyRe() { return null; }
  getComposerReadyMaxMs() { return 0; }

  // (TPT9048) Pattern for the kickoff text itself still sitting in the composer after the submit
  // Enter, for agents whose kickoff never collapses into an unsent-paste chip (the Windows Codex
  // file handoff). Built per spawn from the spawn spec; null = no such marker for this spawn.
  getKickoffEchoRe(_spec) { return null; }

  // (TPT9048) True when the agent's native transcript for this spawn already holds the kickoff
  // turn — consulted before a re-sent Enter so a stale echo row can never cause a second turn.
  // Default: unknown, so verification relies on the screen alone.
  kickoffAccepted(_session) { return false; }

  // (TPT9048) Whether composer writes are wrapped in a bracketed-paste frame (ESC[200~ … ESC[201~).
  // false for a console that never delivers paste events to the TUI (Codex on Windows: ConPTY
  // drops the unknown CSI and crossterm's Windows backend has no paste event), where the frame
  // is dead weight at best and a stray Esc at worst.
  wrapsBracketedPaste() { return true; }

  // Writes a locally-saved clipboard image's path into the PTY so the agent attaches it
  // (C809/C1003/C1051). Default: bare absolute path inside a bracketed-paste frame — no `@`,
  // no quotes, no trailing newline, left on the input line (not auto-submitted). Confirmed
  // against the installed Claude Code CLI by reading its bundled JS: a bracketed-paste line
  // matching `/\.(png|jpe?g|gif|webp)$/i` is read straight off disk and attached, no `onData`
  // round-trip required. Override per-agent if `scripts/probe-image-paste.js` finds a
  // different convention (e.g. Codex's `attach_image` path parsing may differ).
  injectImagePath(session, localPath) {
    session.pty.write('\x1b[200~' + localPath + '\x1b[201~');
  }

  // Regex tested against fresh PTY output (stripAnsi'd) to confirm an injected image actually
  // attached, so injectPastedImage() can report a real failure instead of assuming success.
  // Confirmed via scripts/probe-image-paste.js: Claude Code renders "[Image#N]" — no space
  // between "Image" and "#" in the actual terminal buffer (the space visible in the CLI's own
  // source strings is styling between two adjacent segments, not a literal character) — so
  // `\s*` tolerates both. Override per-agent if a probe run finds a different marker.
  getImageAttachMarkerRe() { return /\[Image\s*#\d+\]/; }

  // Line-scoped attention detector (C1057). Called once per freshly-carved output line by
  // terminal-session.js's feedAttentionChunk() (via matchPromptLines() below) — separate from
  // and does not affect the tail-scoped getAttentionPromptMatch() used for paste-injection
  // gating (see prompt-detect.js's HARD RULE). Returns null, or { kind, promptText } where
  // kind is 'attention' | 'toolApproval' | 'mcpTrust' | 'planReady' and promptText is already
  // sanitized (prompt-detect.js#sanitizePromptText) and safe to put on the wire / in a
  // notification. Base implementation covers agent-agnostic prompt wording; override per
  // agent to add CLI-specific patterns (see claude-agent.js / codex-agent.js / pi-agent.js).
  isPromptLine(line) {
    return matchPromptLine(line, GENERIC_PROMPT_PATTERNS);
  }

  // Runs isPromptLine() over every freshly-carved line in an output chunk; the LAST match
  // wins, so the most recent question is what gets reported (a chunk can render more than
  // one line, e.g. a multi-line dialog redraw).
  matchPromptLines(lines) {
    let hit = null;
    for (const line of lines) {
      const m = this.isPromptLine(line);
      if (m) hit = m;
    }
    return hit;
  }

  // eslint-disable-next-line no-unused-vars
  buildPrompt(prompt, opts) { throw new Error(`${this.id}: buildPrompt not implemented`); }
  // eslint-disable-next-line no-unused-vars
  getSpawnSpec(config, prompt, taskId, opts) { throw new Error(`${this.id}: getSpawnSpec not implemented`); }

  // ── Live model registry (C1504) ──
  // getAvailableModels() is the one entry point callers use (task-agent/index.js's
  // listAgentModels(), the GET /api/agent-models route) — it's concrete here and delegates
  // to model-registry.js's resolveModels(), which owns caching/coalescing/disk persistence
  // so every agent gets that for free. probeModels()/getModelProbeKey() are the per-agent
  // hooks a subclass overrides; base defaults (empty probe, no key) mean an agent that
  // doesn't implement discovery (pi-agent.js) just always falls through to
  // model-registry.js's fallbackModels() static list — never throws, never blocks a spawn.
  // Async on purpose: model and availability probes both do I/O off the event loop.
  async getAvailableModels(config, opts = {}) {
    return resolveModels(this, config, opts);
  }

  // eslint-disable-next-line no-unused-vars
  async probeModels(config) { return []; }

  // eslint-disable-next-line no-unused-vars
  getModelProbeKey(config) { return ''; }

  // C1260 — optional slash-command prelude a spawn wants run as its OWN PTY submission
  // before the task prompt (e.g. Claude's per-task /design mode). A slash command fused
  // into the same paste as a multi-line body never executes as a command — terminal-
  // session.js's injector must paste+Enter this alone, wait for it to finish, THEN
  // paste+Enter the task prompt. Default '' (no prelude) keeps every non-Claude agent,
  // and Claude spawns with designMode off, on the original single-paste path unchanged.
  // eslint-disable-next-line no-unused-vars
  buildPreludePrompt(opts) { return ''; }
  // eslint-disable-next-line no-unused-vars
  approvePlan(session, config) { throw new Error(`${this.id}: approvePlan not implemented`); }
  // eslint-disable-next-line no-unused-vars
  async detect(config) { throw new Error(`${this.id}: detect not implemented`); }

  // (TPT354) The agent CLI's own final assistant message for the run that `session` spawned,
  // read from its session transcript — feeds the auto-posted exit resolution comment
  // (exit-resolution.js) so it carries what the agent said instead of a terminal-screen scrape.
  // Returns `{ text, turnEnded }` or null when unsupported/unlocatable. Must never throw and
  // must be cheap (a file read, no network). Base default: unsupported → the comment falls back
  // to the sanitized PTY tail.
  readFinalMessage(session) { return null; }

  // ── Plan-approval hardening hooks (C1117) ──
  // All four are opt-in — base defaults reproduce today's fire-and-forget behavior exactly
  // (claude-agent.js / codex-agent.js use the defaults, only pi-agent.js overrides). Extracted
  // so terminal-session.js's approvePlan() can stay agent-agnostic while giving Pi a real
  // post-approval watchdog: a degenerate model reply (e.g. a leaked chat-template token like
  // Kimi K3's bare `<|sep|>`) otherwise looks identical to a healthy approval from the PTY's
  // point of view — see tt-pi-session.md § Plan approval PTY protocol (C1117).

  // The literal text written into the PTY on plan approval. Override to send something more
  // substantive than the default one-liner (e.g. a model that needs an explicit "don't re-ask"
  // nudge).
  getApprovalText(opts = {}) {
    if (opts.permissionPolicy?.enforced && !opts.permissionPolicy.planning) {
      return [this.permissionPrompt(opts), this.buildCommunicationDirective(opts)].filter(Boolean).join('\n');
    }
    return 'Plan approved. Implement the approved plan now.';
  }

  // Milliseconds after approvePlan() to check whether the approval actually landed. 0 (default)
  // disables the watchdog entirely — terminal-session.js never arms a timer for an agent that
  // returns 0.
  getApprovalWatchdogMs() { return 0; }

  // Called once when the watchdog fires. `ctx = { growthBytes, tail, idleMs }` — growthBytes is
  // how much session.buffer grew since approval, tail is the raw rolling PTY tail
  // (session._attentionTail), idleMs is time since the PTY last produced output. Return true to
  // treat this as a stalled/degenerate approval (triggers a notice + retryApproval()).
  // eslint-disable-next-line no-unused-vars
  approvalStalled(session, ctx) { return false; }

  // Re-attempt approval once after a stalled watchdog fires. No-op by default.
  // eslint-disable-next-line no-unused-vars
  retryApproval(session) {}

  // One in-flight probe per agent instance. Every fresh-result caller joins it, including
  // a forced Re-Check racing a stale refresh. Failures become short-lived negatives so a
  // rejected Promise cannot strand the cache or suppress a later retry.
  _refreshDetect(config, { clearBin = false } = {}) {
    if (this._detectInflight) {
      if (!clearBin || this._detectInflightClearedBin) return this._detectFollowup || this._detectInflight;
      // A forced Re-Check racing an automatic stale-positive probe must observe a
      // lookup after binary-cache invalidation. Coalesce all such callers on one
      // sequential follow-up, keeping only one child probe alive at a time.
      if (!this._detectFollowup) {
        this._detectFollowup = this._detectInflight.then(() => {
          this._detectFollowup = null;
          return this._refreshDetect(config, { clearBin: true });
        });
      }
      return this._detectFollowup;
    }
    if (clearBin) {
      try { require('../spawn-utils').clearBinCache(this.id); } catch { /* best-effort */ }
    }
    this._detectInflightClearedBin = clearBin;
    const probe = Promise.resolve().then(() => this.detect(config)).then((result) => {
      if (!result || typeof result.available !== 'boolean') throw new Error('invalid detection result');
      return this._storeDetect(result, Date.now(), config);
    }).catch((err) => this._storeDetect({
        id: this.id, label: this.label, available: false,
        reason: `${this.label} detection failed`, reasonCode: 'detection_failed',
        detail: BaseTaskAgent.buildDetectDetail(null, { error: err }),
      }, Date.now(), config)).finally(() => {
      if (this._detectInflight === probe) {
        this._detectInflight = null;
        this._detectInflightClearedBin = false;
      }
    });
    this._detectInflight = probe;
    return probe;
  }

  // Gate read. A stale positive is returned at once and refreshed once in background;
  // an expired negative or a cold cache awaits a probe before the caller decides.
  async cachedDetect(config, force = false) {
    const now = Date.now();
    if (force) return this._refreshDetect(config, { clearBin: true });
    if (this._detectResult === null) return this._refreshDetect(config);
    const age = now - this._detectTs;
    if (!this._detectResult.available) {
      if (age >= NEGATIVE_DETECT_TTL_MS) return this._refreshDetect(config, { clearBin: true });
      return this._detectResult;
    }
    if (age >= DETECT_TTL_MS) {
      void this._refreshDetect(config);
    }
    return this._detectResult;
  }

  // Informational read stays synchronous. A cold read reports detection pending and starts
  // one async probe; an expired negative is served while one async retry runs.
  peekDetect(config) {
    if (this._detectResult === null) {
      void this._refreshDetect(config);
      return { id: this.id, label: this.label, available: false, reason: `${this.label} detection pending`, reasonCode: 'detection_pending' };
    }
    if (!this._detectResult.available && Date.now() - this._detectTs >= NEGATIVE_DETECT_TTL_MS) {
      void this._refreshDetect(config, { clearBin: true });
    }
    return this._detectResult;
  }

  // Store a detect() result + log availability flips (diagnosis aid: a silent
  // available→unavailable transition was the root of a 27h false-negative).
  // `config` is optional — only the unavailable→available re-probe below needs it.
  _storeDetect(result, ts, config) {
    const prev = this._detectResult;
    if (prev && !!prev.available !== !!result.available) {
      console.log(
        `[task-agent:detect] ${this.id} availability changed: ` +
        `${prev.available ? 'available' : `unavailable (${prev.reason || 'no reason'})`} -> ` +
        `${result.available ? 'available' : `unavailable (${result.reason || 'no reason'})`}`
      );
    }
    this._detectResult = result;
    this._detectTs = ts;
    if (prev && !prev.available && result.available) this._reprobeModelsAfterInstall(config);
    return result;
  }

  // A CLI that was absent when the server booted left the model registry holding the static
  // fallback list (model-registry.js caches it, and mirrors it to disk, with an empty probe
  // key). Nothing on the read path ever re-probes a cached entry — peekModels() is cache-only
  // by design — so the moment the agent flips unavailable→available is the one event that
  // says "the live catalog is now reachable". Fire-and-forget: resolveModels() coalesces
  // concurrent callers per agent and never throws, and a probe (streamed binary scan / CLI
  // subcommand) is async I/O that must not delay whichever read observed the flip.
  // Skipped without a real server config (USER_DATA_ROOT is where the registry persists), so a
  // bare `{}` in a unit test can never trigger a probe.
  _reprobeModelsAfterInstall(config) {
    if (!config || !config.USER_DATA_ROOT) return;
    this.getAvailableModels(config, { force: true }).catch(() => { /* keep the fallback list */ });
  }

  // (TPT9008) An `available: false` detect() result keyed by a stable `reasonCode` — a key of the
  // agent's own DETECT_REASONS table, whose English sentence (every `{name}` filled from `params`)
  // stays the `reason` that logs, agent-select.js and older clients show. The terminal renders the
  // code instead (terminal.error.ESTART.<code>.<agent> in i18n.js, via the spawn gate's error and
  // ws-handlers.js startFailureFrame()); `params` travel with it as `reasonParams`.
  unavailableResult(reasonCode, { params, detail } = {}) {
    const table = this.constructor.DETECT_REASONS || {};
    const template = Object.hasOwn(table, reasonCode) ? table[reasonCode] : `${this.label} is unavailable`;
    // split/join, not String#replace: probe output may contain `$&`-style replacement patterns.
    const reason = Object.entries(params || {})
      .reduce((text, [name, value]) => text.split(`{${name}}`).join(String(value)), template);
    return {
      id: this.id, label: this.label, available: false, reason, reasonCode,
      ...(params ? { reasonParams: params } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  // opts.spawnImpl (default child_process.spawn) and opts.isWin (default: the real platform)
  // are test-only injection points so the win32 argv shape is verifiable on any host.
  // Diagnostic payload carried on every `available: false` detect() result (TPT567) so a
  // packaged app — whose server stdout nobody sees — can still show WHICH layer failed:
  // `bin` is the launcher resolveBin()/resolveBinAsync() settled on (null = not found),
  // `exit` the probe's exit status (null when it never ran or was killed), `output` the
  // first DETECT_DETAIL_OUTPUT_CHARS of the probe's combined stdout+stderr, or the spawn
  // error code/message when there was no output. Rendered by agent-select.js under the
  // reason text; printed by scripts/probe-agent-detect.js. Absent on a positive, except that
  // CodexAgent adds the parsed `codex --version` as `version` to every result and its positive
  // carries `{ bin, version }` (TPT572).
  static buildDetectDetail(bin, probe) {
    const err = probe && probe.error;
    const output = String(
      (probe && probe.output) || (err && (err.code || err.message)) || ''
    ).trim().slice(0, DETECT_DETAIL_OUTPUT_CHARS);
    return {
      bin: bin || null,
      exit: probe && Number.isInteger(probe.status) ? probe.status : null,
      output,
    };
  }

  static runCliProbe(command, args, opts = {}) {
    const {
      signal, timeout = CLI_PROBE_TIMEOUT_MS, maxOutputBytes = CLI_PROBE_OUTPUT_BYTES,
      spawnImpl = spawn, isWin, input, ...spawnOpts
    } = opts;
    return new Promise((resolve) => {
      let child;
      let error = null;
      let bytes = 0;
      const stdout = [];
      const stderr = [];
      let settled = false;
      let timer;
      let stopBackstop;
      const finish = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(stopBackstop);
        if (signal) signal.removeEventListener('abort', abort);
        resolve({ error, status, output: combineCommandOutput(Buffer.concat(stdout), Buffer.concat(stderr)) });
      };
      const stop = (code) => {
        if (!error) error = Object.assign(new Error(`CLI probe ${code}`), { code });
        if (child && child.pid && !killProcessGroup(child.pid, 'SIGKILL')) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
        if (!stopBackstop) stopBackstop = setTimeout(() => {
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          finish(null);
        }, 500);
      };
      const abort = () => stop('ABORT_ERR');
      try {
        const spec = winExecSpec(command, args, isWin === undefined ? {} : { isWin });
        child = spawnImpl(spec.command, spec.args, {
          stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true,
          detached: process.platform !== 'win32',
          ...spec.options,
          ...spawnOpts,
        });
      } catch (err) {
        error = err;
        finish(null);
        return;
      }
      if (input !== undefined) {
        child.stdin.on('error', err => { if (!error) error = err; });
        child.stdin.end(input);
      }
      const collect = (parts, chunk) => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) { stop('ENOBUFS'); return; }
        parts.push(chunk);
      };
      child.stdout?.on('data', (chunk) => collect(stdout, chunk));
      child.stderr?.on('data', (chunk) => collect(stderr, chunk));
      child.on('error', (err) => { if (!error) error = err; });
      child.on('close', (status) => finish(status));
      timer = setTimeout(() => stop('ETIMEDOUT'), timeout);
      if (signal) {
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      }
    });
  }

  static formatTaskCommentsBlock(comments) {
    const lines = commentLines(comments, null);
    if (lines.length === 0) return '';
    return `## Task Comments\n${lines.join('\n\n')}`;
  }

  static prependTaskComments(prompt, opts = {}) {
    if (!opts.taskCommentsBlock) return prompt;
    return `${opts.taskCommentsBlock}\n\n${prompt}`;
  }

  // ── Parent task context injection (C1575) ──
  // parentTask: the fromApi()-shaped row for this task's parent (.id = task key, .title,
  // .description) — resolved by terminal-session.js's fetchParentTaskBlock() from
  // task.parentDbId, since the API has no GET-by-numeric-id route. comments: the raw array
  // from backend.getTaskComments(parentTask.id), same shape formatTaskCommentsBlock() above
  // consumes — filtered here to PARENT_COMMENT_TYPES (spec + comment; resolution dropped,
  // see that const's comment). '' when parentTask is falsy, so a possibly-null lookup result
  // can be passed straight through.
  //
  // Guard sentence carries zero '?' characters on purpose — like every other directive in
  // this file, this block is echoed verbatim into Pi's own TUI and rescanned by
  // prompt-detect.js (see buildClarifyDirective's ECHO SAFETY note above); a '?' would risk
  // matching a GENERIC "do you want to …?" dialog pattern.
  static formatParentTaskBlock(parentTask, comments) {
    if (!parentTask) return '';
    const key = parentTask.id || parentTask.key || 'unknown';
    const title = parentTask.title || '(untitled)';
    const description = typeof parentTask.description === 'string' ? parentTask.description.trim() : '';
    const parts = [
      `## Parent Task — ${key}: ${title}`,
      'This task is a subtask of the parent task below. Use it for context only: do not implement the parent\'s scope, and never change the parent\'s status — it closes automatically once every subtask is closed.',
    ];
    if (description) parts.push(description);
    const lines = commentLines(comments, PARENT_COMMENT_TYPES);
    if (lines.length > 0) parts.push(`### Parent Task Comments\n${lines.join('\n\n')}`);
    return parts.join('\n\n');
  }

  // Pi-only truncation (C1575) — Claude/Codex thread opts.parentTaskBlock straight through
  // uncapped, same as opts.taskCommentsBlock: no prompt-size test exists for either agent,
  // and Claude additionally carries a far larger --append-system-prompt KB bundle. '' below
  // a 200-char floor: a block trimmed that hard is mostly the truncation marker, not useful
  // context, so it's dropped entirely rather than waste prompt budget on it. Same
  // hard-slice-plus-marker shape as ClaudeAgent.flattenDesignBrief() (claude-agent.js).
  static fitParentTaskBlock(block, maxChars) {
    if (!block) return '';
    if (maxChars < 200) return '';
    if (block.length <= maxChars) return block;
    const cut = Math.max(0, maxChars - PARENT_BLOCK_TRUNCATION_MARKER.length);
    return `${block.slice(0, cut).trimEnd()}${PARENT_BLOCK_TRUNCATION_MARKER}`;
  }

  static prependParentTask(prompt, opts = {}) {
    if (!opts.parentTaskBlock) return prompt;
    return `${opts.parentTaskBlock}\n\n${prompt}`;
  }
}

BaseTaskAgent.EFFORT_LEVELS = EFFORT_LEVELS;

module.exports = BaseTaskAgent;
