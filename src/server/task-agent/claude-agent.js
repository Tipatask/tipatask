'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const BaseTaskAgent = require('./base-agent');
const config = require('../config');
const { getStaticBundle, getTaskStartupGrepBundle } = require('../static-context');
const { resolveBin, resolveBinAsync, augmentPathEnv, prependPathEnv, projectEnvExtras, resolveNvmBinDir, resolveSpawnModel, resolveAttentionTerminalBell, cliSpawnSpec, winExecSpec } = require('../spawn-utils');
const { matchPromptLine, CLAUDE_PROMPT_PATTERNS, CLAUDE_PENDING_PASTE_RE } = require('./prompt-detect');
const { buildClaudeModelList, claudeListingComplete, CLAUDE_ROW_RE } = require('./model-registry');
const { buildHeadersHelperCommand, writeSpawnMcpConfig } = require('../mcp-spawn-config');
const { writeProjectClaudeTrust } = require('../project-config');
const { resolveComputerUse, claudeComputerUseLaunch } = require('../computer-use');
const claudeLive = require('./claude-live-mode');
const { versionAtLeast } = require('../permission-policy');

// ── Model probe (C1504) ──
// `claude --help` has no `models` subcommand and `--model` carries no `choices:` list. The
// source is the CLI's stream-JSON control protocol: the `initialize` reply lists the models its
// own /model picker offers (the Agent SDK's supportedModels()), each alias row naming the version
// it runs (`resolvedModel`); `get_settings` in the same session gives the applied defaults.
// Builds before the listing carried `resolvedModel` are read from the model table embedded in the
// CLI bundle (`id:"…",family:"…",display_name:"…"` records, present up to 2.1.337; 2.1.339 ships
// bytecode without them). That scan is streamed, not read whole: the bundle is a 200–400MB file.
const MODEL_SCAN_MAX_MATCH_CHARS = 200; // generous vs. the ~90-char rows actually seen
const MODEL_SCAN_TIMEOUT_MS = 5000;
const MODEL_SCAN_CHUNK_BYTES = 1 << 22; // 4MB
// The `initialize` reply also carries every slash command and agent; plugins can make it large.
const CLI_MODELS_OUTPUT_BYTES = 4 * 1024 * 1024;

function parseClaudeAuthStatus(output) {
  if (!output) return { loggedIn: false };
  try {
    const parsed = JSON.parse(output);
    return { loggedIn: !!parsed.loggedIn, raw: parsed };
  } catch {
    return { loggedIn: !/loggedIn"\s*:\s*false/.test(output) };
  }
}

// ── Design-mode brief cap (C1272) ──
// /design's own registration in the installed CLI (2.1.246) appends its argument string
// verbatim as a `## User Request` section — no size limit of its own — but the prompt is
// still delivered as one bracketed-paste PTY write, and a very large single paste risks the
// CLI's own paste-chip collapsing behavior. 4000 chars is comfortably inside that margin for
// the flattened task text + comments this repo actually produces.
const DESIGN_BRIEF_MAX_CHARS = 4000;
// Targets the design skill's two documented ask-triggers (mockups-vs-prototype ambiguity,
// "settle the aesthetic with the user") so a design-mode task never stalls on a clarifying
// question with no human in the loop — the skill's own "When you cannot ask" clause is what
// this sentence invokes.
// ── `claude --help` probe (TPT286, TPT9136) ──
// CLAUDE_CODE_EFFORT_LEVEL is always exported when a task sets an effort; the `--effort`
// flag is added only when the installed CLI's own `--help` lists it (older builds reject
// an unknown option at startup). The same help text says whether `--permission-mode` offers
// `auto` and whether `--allow-dangerously-skip-permissions` exists (claude-live-mode.js).
// Memoized per binary fingerprint (realpath:size — changes on every `claude update`, same idea
// as getModelProbeKey()), so the probe runs once per install.
const CLI_HELP_TIMEOUT_MS = 10_000;
const _cliHelpCache = new Map(); // fingerprint -> Promise<string|null>

// ── CLI bundle probe (TPT349, TPT9225) ──
// Two capabilities appear in no `claude --help` line or other documented CLI surface, so they are
// detected the way the model table is: by scanning the CLI's own bundle for a literal.
// `headersHelper` on an http MCP server entry (a shell command whose JSON stdout supplies request
// headers, re-run on every connect/reconnect), and `--computer-use-mcp`, the entry point of the
// CLI's computer-use server (computer-use.js). One streamed scan looks for both and stops once
// both are seen; memoized per binary fingerprint (changes on every `claude update`). A failed
// scan is not cached and reads as neither: the spawn keeps the project's .mcp.json and starts
// without computer use.
const BUNDLE_NEEDLES = Object.freeze({ headersHelper: 'headersHelper', computerUse: '--computer-use-mcp' });
const BUNDLE_SCAN_TIMEOUT_MS = 10_000;
const _bundleFeatureCache = new Map(); // fingerprint -> Promise<{ headersHelper, computerUse }>

function claudeBinFingerprint(bin) {
  try {
    const real = fs.realpathSync(bin);
    return `${real}:${fs.statSync(real).size}`;
  } catch { return String(bin || ''); }
}

const DESIGN_NO_ASK_SUFFIX = 'Build it this turn: do not ask follow-up questions — if the aesthetic, direction, or mockup-vs-prototype choice is unspecified, pick one that matches this app and proceed.';

// ── Kickoff typed line (TPT445) ──
// Claude Code refuses a message that is only a bracketed paste ("Message is only pasted block, no
// words from you"). terminal-session.js types this one newline-free sentence after the paste.
const KICKOFF_TYPED_LINE = 'Please carry out the task brief pasted above.';

// ── Detection reasons (TPT9008) ──
// detect()'s negatives by stable code (BaseTaskAgent#unavailableResult()). Each sentence is the
// English `reason`; the terminal shows terminal.error.ESTART.<code>.claude (i18n.js) instead, whose
// English value must stay "Failed to start {label}: " + this sentence (objective-teardown-wiring.test.js).
const DETECT_REASONS = Object.freeze({
  cli_not_found: 'Claude CLI not found. Install claude or ensure its directory is on PATH.',
  cli_missing: 'Claude CLI not found',
  login_check_failed: 'Claude is not logged in',
  not_logged_in: 'Claude is not logged in',
});

class ClaudeAgent extends BaseTaskAgent {
  static KICKOFF_TYPED_LINE = KICKOFF_TYPED_LINE;
  static DETECT_REASONS = DETECT_REASONS;

  getQuotaStatus(config, opts = {}) {
    return require('./claude-quota').readClaudeQuota(config, opts);
  }

  constructor() {
    super('claude', 'Claude Code');
    this.supportsPlanMode = true;
  }

  // Full directive wording, and no text clarifying-question mechanism: Claude asks through its
  // native AskUserQuestion tool, so the "Questions ready." sentinel never enters its prompt.
  getPreamblePolicy() {
    return { compact: false, clarify: false };
  }

  // Builds the --append-system-prompt value: static bundle + grep bundle.
  // Tag arch docs are NOT inlined here — agent loads them lazily via MCP.
  // Stable prefix ordering maximises CLI prompt-cache hit rate across turns.
  _buildAppendSystemPrompt(opts = {}) {
    const ttTags = (opts.taskTags || []).filter(t => t.startsWith('tt-'));
    const projectRoot = opts.projectPath || config.PROJECT_ROOT;
    const staticBundle = getStaticBundle(projectRoot);
    const grepBundle = ttTags.length >= 2 ? getTaskStartupGrepBundle(ttTags, projectRoot) : '';
    const parts = [];
    if (opts.designMode) {
      if (!(opts.parentPreparation ?? opts.task?.isObjective)) {
        parts.push(this.buildReplyLanguageDirective({ projectPath: projectRoot }));
      }
      const rules = this.buildPresetDirective(this.resolveHarness(opts));
      if (rules) parts.push(rules);
    }
    parts.push(staticBundle);
    if (grepBundle) parts.push(grepBundle);
    const totalChars = parts.reduce((s, p) => s + p.length, 0);
    const estTok = n => Math.ceil(n / 4);
    console.log(
      `[task-agent:profile] staticBundle.chars=${staticBundle.length} est_tokens=${estTok(staticBundle.length)}` +
      ` grepBundle.chars=${grepBundle.length} est_tokens=${estTok(grepBundle.length)}` +
      ` systemPrompt.chars=${totalChars} est_tokens=${estTok(totalChars)}`
    );
    return parts.join('\n\n');
  }

  // Static helper (unit-testable without an instance): collapse every whitespace run
  // (newlines included) to a single space and cap length. A `/design` invocation is a real
  // slash command only when its first line has no embedded newline — a raw multi-line task
  // description glued onto `/design` is exactly what stopped it from registering as a
  // command pre-C1272 (see design-mode-prompt.test.js). Truncation marker is short and
  // fixed so callers can reserve room for it deterministically.
  static flattenDesignBrief(text, maxChars) {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (flat.length <= maxChars) return flat;
    const marker = '… (truncated)';
    const cut = Math.max(0, maxChars - marker.length);
    return `${flat.slice(0, cut).trimEnd()}${marker}`;
  }

  buildPrompt(prompt, opts = {}) {
    const harness = this.resolveHarness(opts);
    // C1575 — parent-task context (opts.parentTaskBlock), prepended ahead of this task's own
    // comments. Uncapped for Claude — no prompt-size test exists here, unlike pi-agent.js.
    const promptWithComments = BaseTaskAgent.prependParentTask(
      BaseTaskAgent.prependTaskComments(prompt, opts), opts);

    // Design mode sends /design and the task brief in one PTY submission; bare
    // /design opens a question menu. Check opt-in before SIMPLE_MODE. Put recent
    // comments first so brief truncation preserves task intent.
    if (opts.designMode && !(opts.parentPreparation ?? opts.task?.isObjective)) {
      const rawBrief = [prompt, opts.taskCommentsBlock].filter(Boolean).join(' ');
      const reserve = DESIGN_NO_ASK_SUFFIX.length + 1; // +1 for the joining space
      const brief = ClaudeAgent.flattenDesignBrief(rawBrief, DESIGN_BRIEF_MAX_CHARS - reserve);
      return `/design ${brief} ${DESIGN_NO_ASK_SUFFIX}`;
    }

    // SIMPLE_MODE: skip all KB/cache preamble, return bare task prompt
    if (config.SIMPLE_MODE && !(opts.parentPreparation ?? opts.task?.isObjective) && !opts.objectiveChain && !opts.permissionPolicy?.enforced) return [this.buildPresetDirective(harness), promptWithComments].filter(Boolean).join('\n\n');

    const ttTags = (opts.taskTags || []).filter(t => t.startsWith('tt-'));
    const cachedTags = (opts.cachedTags || []).filter(t => t.startsWith('tt-') && !ttTags.includes(t));
    const tagNote = [
      ttTags.length > 0
        ? `Task tt-* tags: [${ttTags.join(', ')}]. Call \`mcp__tipatask__get_tag_architectures(tag_names=[...])\` ONCE for the subset whose taxonomy description is plausibly relevant — skip tags whose description clearly doesn't match.`
        : `Call \`mcp__tipatask__get_tag_architecture\` for tags whose description is plausibly relevant. Use taxonomy already in the system prompt (STATIC CONTEXT) to judge.`,
      cachedTags.length > 0
        ? `Already loaded this session (skip MCP re-fetch, content is available from prior context): [${cachedTags.join(', ')}].`
        : '',
      `Track loaded tags — never call twice.`,
    ].filter(Boolean).join(' ');
    const hasGrep = ttTags.length >= 2;
    const grepNote = hasGrep
      ? `Cross-reference scan for [${ttTags.join(', ')}] is **already complete** — see "Pre-computed Cross-References" in the system prompt. Use Grep only for identifiers absent from that section. For new batch lookups: \`mcp__tipatask-local__batch_grep_tags(tag_names=[...], symbols=[...])\`.`
      : `Symbol/file search across ≥2 tt-* tags: call \`mcp__tipatask-local__batch_grep_tags(tag_names=[...])\` ONCE — single codebase scan (~30ms) replaces N sequential Grep calls (~1.2s each). Use Grep only for single-tag or single-symbol lookups.`;
    const compressionLevel = opts.compressionLevel || process.env.TASK_AGENT_COMPRESS_LEVEL || 'full';
    const cavemanLine = compressionLevel === 'full' ? '/caveman' : `/caveman ${compressionLevel}`;
    // C1184: resolve the project's actual "complete" status name (role-based) instead
    // of the hardcoded literal "completed" — a renamed status must still be reachable.
    const completeStatus = this.resolveStatusForRole('complete', opts);
    // TPT576: a real task-terminal spawn always threads opts.vcsContext — finish through the local
    // complete_task guard (commit/merge verification), never create_task_comment + remote update_task.
    // The legacy note stays for callers without a vcsContext (tests, out-of-tree callers).
    const resolutionNote = opts.vcsContext
      ? `\n\nMANDATORY to finish this task: pass ONE self-authored resolution to \`mcp__tipatask-local__complete_task(task_key, resolution)\`. \`resolution\` must be a real report, written in plain prose in the reply language${harness.softwareOnly ? ' — do NOT use caveman style for it, even though the rest of this session runs in caveman mode.' : '.'} Cover: what changed and why, key files touched, how to verify, and follow-ups/caveats (write "none" if there are none). That tool verifies the task first, then posts this report as the task's resolution comment and sets \`${completeStatus}\`. Never also call \`create_task_comment\` or \`update_task\` to complete the task. When it refuses, fix the blockers it lists (e.g. TASK_COMMIT_MISSING: commit first) and call it again. If a blocker cannot be cleared within this task, do not complete it: post the same report with \`mcp__tipatask__create_task_comment(task_key, content, type: "resolution")\` so it is not lost, then set the task \`on_fire\` (when available) and state the blocker. The auto-posted terminal-tail resolution comment (a raw log dump posted on session exit) does not replace this report. ${BaseTaskAgent.buildFinishChecklist(opts, { completeTool: '`complete_task`' })}`
      :`\n\nMANDATORY before marking this task \`${completeStatus}\`: post ONE self-authored resolution comment via \`mcp__tipatask__create_task_comment(task_key, content, type: "resolution")\`. \`content\` must be a real report, written in plain prose in the reply language${harness.softwareOnly ? ' — do NOT use caveman style for this comment, even though the rest of this session runs in caveman mode.' : '.'} Cover: what changed and why, key files touched, how to verify, and follow-ups/caveats (write "none" if there are none). This is separate from and required IN ADDITION TO the auto-posted terminal-tail resolution comment (a raw log dump with no explanation, posted on session exit) — that one does not satisfy this step. Post it in the SAME tool-call batch as the final \`update_task(status="${completeStatus}")\`.`;
    // Shared directives (VCS, tag-description backfill, process safety, resource limits, KB hygiene, task status) — see
    // base-agent.js#buildSharedPreamble. Each is its own blank-line-separated block between
    // the resolution note and the task tail; absent optional ones leave no gap. The clarify
    // slot carries mode-specific communication; Claude retains native questions.
    const { directives, clarify } = this.buildSharedPreamble({ ...opts, harness });
    const directiveBlocks = [clarify, ...directives].filter(Boolean).map(d => `\n\n${d}`).join('');
    if (!harness.softwareOnly) {
      return [this.permissionPrompt(opts), tagNote, resolutionNote.trim(), clarify, ...directives, promptWithComments].filter(Boolean).join('\n\n');
    }
    return `${this.permissionPrompt(opts) ? this.permissionPrompt(opts) + '\n\n' : ''}/tipatask-expert\n${cavemanLine}\n\n⚠️ Architecture KB: NEVER write to \`ai/ARCHITECTURE.md\` (deprecated legacy path, will not be loaded by any agent). Always use \`ai/architecture/GENERAL.md\` for stack/env/commands and \`ai/architecture/tt-*.md\` for module docs.\n\nBefore starting:\n1. General architecture and tag taxonomy are pre-loaded in the system prompt (STATIC CONTEXT section) — no need to Read \`ai/architecture/GENERAL.md\` or call \`list_system_tags\`.\n2. ${tagNote}\n\nDuring exploration: when a STANDING fact is missing from KB (undocumented endpoint, file not in KB Files table, schema change, behavioral nuance) — update \`ai/architecture/tt-*.md\` immediately with that fact alone. What you find out about THIS task does not go there — see KB hygiene below.\n\n${grepNote}\n\nAfter any code change, update ai/architecture/GENERAL.md and/or ai/architecture/{tag}.md for each tt-* tag on this task to reflect added/removed/changed endpoints, DB schema, env vars, file structure, or module behavior. Do this before marking task complete — never \`ai/ARCHITECTURE.md\`.\n\nBefore marking complete: if new module touched has no tt-* tag — call list_system_tags to verify, create tag via MCP or POST /api/tags, create ai/architecture/tt-*.md stub, add tag to task.${resolutionNote}${directiveBlocks}\n\n${promptWithComments}`;
  }

  getInteractiveReadyMs() { return 1500; }

  getPasteSilenceMs() { return 400; }

  // The `[Pasted text #N +M lines]` chip Claude leaves in its input box until the prompt is
  // submitted — see CLAUDE_PENDING_PASTE_RE in prompt-detect.js.
  getUnsentPasteRe() { return CLAUDE_PENDING_PASTE_RE; }

  // (C1057) Claude-specific prompt/dialog wording layered over the generic table — see
  // prompt-detect.js for the verified pattern list and the HARD RULE about toolApproval/
  // mcpTrust kinds.
  isPromptLine(line) {
    return matchPromptLine(line, CLAUDE_PROMPT_PATTERNS) || super.isPromptLine(line);
  }

  async getSpawnSpec(config, prompt, taskId, opts = {}) {
    const localized = await this.localizeSpawnPrompt(config, prompt, taskId, opts);
    prompt = localized.prompt;
    opts = localized.opts;
    // Resolve the project root from the window's bound project (opts.projectPath),
    // falling back to the global config. In a packaged GUI launch config.PROJECT_ROOT
    // points inside the .app bundle, so the cwd + .mcp.json MUST come from the opened
    // project instead — projectEnvExtras also injects that project's API creds so the
    // spawned MCP tipatask server uses the correct project identity.
    if (!opts.projectPath && process.versions.electron) {
      // In packaged builds config.PROJECT_ROOT resolves into the .app bundle.
      // This should be unreachable after the B1 WS header fallback; log so any regression is visible.
      console.warn('[claude-agent] opts.projectPath is falsy in a packaged Electron build — falling back to config.PROJECT_ROOT (bundle path). Check WS session projectPath resolution.');
    }
    const projectRoot = opts.projectPath || config.PROJECT_ROOT;
    const mode = opts.permissionPolicy?.mode;
    // (TPT9136) Native modes for this run: Auto launches Claude's native auto mode unless the CLI,
    // settings or account rule it out (then acceptEdits), and a Plan/Auto task whose project
    // default is Bypass pre-enables bypass so a live switch can reach it. The bypass
    // acknowledgement is recorded first; without it the flag would open the CLI's startup warning.
    const native = await ClaudeAgent._resolveNativePermissions(config, { policy: opts.permissionPolicy, projectRoot, backend: opts.backend });
    const trusted = writeProjectClaudeTrust(projectRoot, mode, { acceptBypass: native.preEnableBypass });
    if (native.preEnableBypass && !trusted) Object.assign(native, { bypass: false, bypassReason: 'consent', preEnableBypass: false });
    // The run's policy text follows what Auto means natively here (permission-policy.js).
    if (opts.permissionPolicy) opts = { ...opts, permissionPolicy: this.buildPermissionPolicy({ ...opts.permissionPolicy, nativeAuto: native.auto }) };
    console.log(`[claude-agent] permission mode=${mode || 'legacy'} native=${native.launch}`
      + ` auto=${native.auto}${native.autoReason ? ` (fallback: ${native.autoReason})` : ''}`
      + ` bypass=${native.preEnableBypass ? 'pre-enabled' : native.bypass ? 'launch' : `off (${native.bypassReason})`}`);
    // (TPT9225) Computer use (opts.computerUse, resolved by terminal-session.js): the CLI's own
    // server switched on for this project, its tools allowed for the launch mode, and the hook
    // that holds Plan to screenshots — computer-use.js claudeComputerUseLaunch(). After the trust
    // write: hooks only run in a trusted folder. The kickoff sees what was applied.
    const computerUse = claudeComputerUseLaunch(opts.computerUse, { mode, projectRoot });
    if (opts.computerUse) {
      opts = { ...opts, computerUse: computerUse.computerUse };
      console.log(`[claude-agent] computer use: ${computerUse.computerUse.available ? 'on' : `off (${computerUse.computerUse.reasonCode})`}`);
    }
    const env = augmentPathEnv({ TERM: 'xterm-256color', ...projectEnvExtras(opts.projectPath) });
    const maxSubagents = opts.agentLimits?.maxSubagents;
    if (versionAtLeast(opts.cliVersion, [2, 1, 217]) && Number.isSafeInteger(maxSubagents) && maxSubagents > 0) {
      const key = 'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS';
      const configured = Number(env[key]);
      env[key] = String(Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, maxSubagents) : maxSubagents);
    }
    if (taskId) {
      env.TIPATASK_TASK_ID = taskId;
      env.TIPATASK_TRACK_DIR = path.join(config.USER_DATA_ROOT, '.file-tracks');
    }
    // Live-read config.json for the model (not the frozen startup config.CLAUDE_MODEL
    // snapshot) so a settings-page edit applies on the next spawn without a server
    // restart, and a stale exported CLAUDE_MODEL env var can never shadow it (C953).
    const model = resolveSpawnModel(opts.model, projectRoot, 'CLAUDE_MODEL', '');
    const effort = this.resolveEffort(opts.task, config);
    console.log(`[claude-agent] model=${model} (task=${opts.model || '-'}) effort=${effort || '-'}`);
    const args = model ? ['--model', model] : [];
    args.push('--permission-mode', native.launch);
    if (native.preEnableBypass) args.push('--allow-dangerously-skip-permissions');
    // (TPT354) Pin the session uuid so the exit-comment builder can find this run's transcript
    // (final-message.js) instead of guessing among the project's sessions. terminal-session.js
    // mints it per spawn and stores it on session._transcriptHint; absent for any caller that
    // doesn't pass it (probes, tests), which then simply gets no --session-id.
    if (opts.agentSessionId) args.push('--session-id', opts.agentSessionId);
    if (effort) {
      env.CLAUDE_CODE_EFFORT_LEVEL = effort;
      if (await ClaudeAgent._cliSupportsEffortFlag(config)) args.push('--effort', effort);
    }
    // TPT349 — when the CLI supports headersHelper, hand it a derived copy of .mcp.json whose
    // `tipatask` entry re-reads the account-store token on every (re)connect, so a
    // refreshed/re-authed token reaches the remote MCP without restarting the session. See
    // mcp-spawn-config.js. The project file also uses a helper with blank static auth;
    // CLIs without headersHelper cannot authenticate and must be upgraded.
    let mcpConfigPath = path.join(projectRoot, '.mcp.json');
    let mcpHeadersHelper = false;
    if (await ClaudeAgent._cliSupportsHeadersHelper(config)) {
      const helperCommand = buildHeadersHelperCommand({ projectRoot, userDataRoot: config.USER_DATA_ROOT });
      const derived = helperCommand
        ? writeSpawnMcpConfig({ projectRoot, userDataRoot: config.USER_DATA_ROOT, helperCommand })
        : null;
      if (derived) {
        mcpConfigPath = derived;
        mcpHeadersHelper = true;
      }
    }
    args.push('--mcp-config', mcpConfigPath, '--strict-mcp-config');
    // (TPT9225) The CLI registers its computer-use server after --strict-mcp-config, so only the
    // tool rules and the plan hook travel here; the server never goes in the MCP config above.
    args.push(...computerUse.args);
    if (computerUse.settings) args.push('--settings', JSON.stringify(computerUse.settings));
    // (C1057) Deterministic, wording-independent attention signal: with this channel
    // selected, Claude Code writes a BEL (\x07) to the PTY on agent_needs_input /
    // worker_permission_prompt / idle_prompt — terminal-session.js's feedAttentionChunk()
    // raises attention on it directly, no regex required. Additive settings source (merges
    // with the user's own ~/.claude/settings.json rather than replacing it) — confirmed via
    // scripts/probe-attention-prompts.js against the installed CLI version. Opt out
    // per-project with { "ATTENTION_TERMINAL_BELL": false } in .tipatask/config.json if a
    // future CLI version changes that merge behavior.
    if (resolveAttentionTerminalBell(projectRoot)) {
      const i = args.indexOf('--settings');
      if (i >= 0) args[i + 1] = JSON.stringify({ ...JSON.parse(args[i + 1]), preferredNotifChannel: 'terminal_bell' });
      else args.push('--settings', JSON.stringify({ preferredNotifChannel: 'terminal_bell' }));
    }
    if (!config.SIMPLE_MODE) {
      args.push('--exclude-dynamic-system-prompt-sections');
      args.push('--append-system-prompt', this._buildAppendSystemPrompt(opts));
    } else if (opts.designMode) {
      const rules = this.buildPresetDirective(this.resolveHarness(opts));
      if (rules) args.push('--append-system-prompt', rules);
    }
    // Keep the plan sentinel in the final kickoff instructions, including SIMPLE_MODE.
    // Design Mode must retain its single-line /design submission.
    const initialPrompt = this.buildPrompt(prompt, opts) + (mode === 'plan' && !opts.designMode
      ? '\nPresent the plan, then end with a standalone line reading Plan ready. Wait for user approval, then implement the approved plan in this same session.'
      : '');
    // (C1260, now dead for Claude as of C1272) preludePrompt was `/design` split into its own
    // submission — see buildPrompt()'s design-mode doc comment for why that shipped a worse
    // bug and was replaced with a single-submission `/design <brief>`. ClaudeAgent no longer
    // overrides buildPreludePrompt(), so this resolves BaseTaskAgent's default ('') and
    // spec.preludePrompt is never set — a non-design (or designMode:false) spec keeps its
    // exact pre-C1260 shape, and so does every design-mode spec now too. Left as a live call
    // (not deleted) so a future agent — or a reinstated fallback prelude path — can still use
    // it; terminal-session.js's awaitPrelude* phases stay in the injector for the same reason.
    // designMode itself stays OFF the spec on purpose — recordLastUsedAgent only persists
    // spec.model into .tipatask/config.json, never a one-off task flag.
    const preludePrompt = this.buildPreludePrompt(opts);
    const spec = {
      command: config.CLAUDE_BIN,
      args,
      cwd: projectRoot,
      env,
      initialPrompt,
      model,
    };
    if (preludePrompt) spec.preludePrompt = preludePrompt;
    // TPT445 — typed after the bracketed paste so the message holds real typed words; omitted for
    // design mode, where extra text would land inside the /design brief.
    if (!opts.designMode) spec.kickoffTypedLine = KICKOFF_TYPED_LINE;
    // TPT349 — lets terminal-session.js word its mid-session token-expiry notice (reconnect vs
    // restart). Like `model`, never persisted.
    spec.mcpHeadersHelper = mcpHeadersHelper;
    // (TPT9136) terminal-session.js adopts the refined policy and keeps the native modes on the
    // session (session._claudeNative) for live switching and the terminal header.
    if (opts.permissionPolicy) spec.permissionPolicy = opts.permissionPolicy;
    spec.nativePermission = { launch: native.launch, auto: native.auto, autoReason: native.autoReason,
      bypass: native.bypass, bypassReason: native.bypassReason, preEnableBypass: native.preEnableBypass };
    return spec;
  }

  // ── Live permission-mode switch (TPT9136) ──
  // Native Shift+Tab cycling confirmed by the footer, then the mode directive as a submitted
  // message — see claude-live-mode.js. Runs launched by this adapter record their native modes.
  supportsLivePermissionSwitch(session) {
    return !!session?._claudeNative && !session._imageOperation;
  }

  async switchPermissionMode(session, mode) {
    return claudeLive.switchMode(this, session, mode);
  }

  // A footer mode change seen in the PTY (terminal-session.js feedAttentionChunk()).
  observeModeChange(session, change, now) {
    claudeLive.observeModeChange(this, session, change, now);
  }

  nativePermissionSummary(session) {
    return claudeLive.nativeSummary(session);
  }

  // `<CLAUDE_BIN> --help` output, or null when it cannot be read. Async (execFile, never
  // spawnSync) so a first-time probe never blocks the event loop; a failure is not cached.
  static _cliHelpText(config) {
    // Probe the same binary getSpawnSpec() launches; fingerprint its resolved path.
    const bin = config.CLAUDE_BIN || resolveBin('claude');
    if (!bin) return Promise.resolve(null);
    const key = claudeBinFingerprint(path.isAbsolute(bin) ? bin : (resolveBin('claude') || bin));
    if (!_cliHelpCache.has(key)) {
      // prependPathEnv keeps the env at one PATH key (TPT566) — never `env.PATH = …`.
      const env = prependPathEnv(augmentPathEnv({}), resolveNvmBinDir(config.CLAUDE_BIN));
      // argv via winExecSpec(): a Windows claude.cmd launcher runs through cmd.exe (Node >= 22
      // rejects a shell-less execFile of a .cmd with EINVAL); .exe/POSIX paths pass through.
      const spec = winExecSpec(bin, ['--help']);
      _cliHelpCache.set(key, new Promise((resolve) => {
        execFile(spec.command, spec.args, { ...spec.options, env, timeout: CLI_HELP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          if (err) {
            console.log(`[claude-agent] --help probe failed: ${err.code || err.message}`);
            _cliHelpCache.delete(key); // retry on the next spawn
            return resolve(null);
          }
          resolve(`${stdout || ''}\n${stderr || ''}`);
        });
      }));
    }
    return _cliHelpCache.get(key);
  }

  // (TPT286) True when `--help` lists `--effort`; any failure is false — the env var still
  // carries the effort. Only reached when a task actually sets an effort.
  static async _cliSupportsEffortFlag(config) {
    const help = await ClaudeAgent._cliHelpText(config);
    return !!help && /--effort\b/.test(help);
  }

  // (TPT9136) { autoMode, allowBypassFlag, choices } from `--help`; an unreadable help text means
  // neither (Auto then launches acceptEdits and bypass is never pre-enabled).
  static async _cliPermissionCapabilities(config) {
    return claudeLive.cliPermissionCapabilities(await ClaudeAgent._cliHelpText(config));
  }

  // (TPT9136) Native modes for one launch — see claude-live-mode.js resolveNativePermissions().
  static async _resolveNativePermissions(config, { policy, projectRoot, backend } = {}) {
    const capabilities = await ClaudeAgent._cliPermissionCapabilities(config);
    return claudeLive.resolveNativePermissions({ policy, projectRoot, backend, capabilities });
  }

  // (TPT349, TPT9225) { headersHelper, computerUse } for the installed CLI — see BUNDLE_NEEDLES.
  // Streamed with an early exit (the ~300MB bundle is never read whole) and a short tail carried
  // across chunks, so a match split over a chunk boundary is not lost.
  static _cliBundleFeatures(config) {
    const none = { headersHelper: false, computerUse: false };
    const bin = config.CLAUDE_BIN || resolveBin('claude');
    if (!bin) return Promise.resolve(none);
    const abs = path.isAbsolute(bin) ? bin : (resolveBin('claude') || bin);
    const key = claudeBinFingerprint(abs);
    if (!_bundleFeatureCache.has(key)) {
      let real = abs;
      try { real = fs.realpathSync(abs); } catch { /* scan the path as given */ }
      _bundleFeatureCache.set(key, ClaudeAgent._scanFileForStrings(real, Object.values(BUNDLE_NEEDLES)).then(
        (found) => Object.fromEntries(Object.entries(BUNDLE_NEEDLES).map(([feature, needle]) => [feature, found.has(needle)])),
        (err) => {
          console.log(`[claude-agent] CLI bundle probe failed: ${err.message}`);
          _bundleFeatureCache.delete(key); // retry on the next spawn
          return none;
        }));
    }
    return _bundleFeatureCache.get(key);
  }

  static async _cliSupportsHeadersHelper(config) {
    return (await ClaudeAgent._cliBundleFeatures(config)).headersHelper;
  }

  // (TPT9225) The CLI carries its computer-use server (`claude --computer-use-mcp`).
  static async _cliSupportsComputerUse(config) {
    return (await ClaudeAgent._cliBundleFeatures(config)).computerUse;
  }

  // Resolves the set of `needles` found in the file; stops reading once every one has been seen.
  static _scanFileForStrings(filePath, needles) {
    return new Promise((resolve, reject) => {
      const found = new Set();
      const wanted = new Set(needles).size;
      const keep = Math.max(1, ...needles.map((n) => n.length)) - 1;
      let tail = '';
      let settled = false;
      const stream = fs.createReadStream(filePath, { encoding: 'latin1', highWaterMark: MODEL_SCAN_CHUNK_BYTES });
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream.destroy();
        fn(value);
      };
      const timer = setTimeout(() => finish(reject, new Error('scan timed out')), BUNDLE_SCAN_TIMEOUT_MS);
      stream.on('data', (chunk) => {
        const buf = tail + chunk;
        for (const needle of needles) if (!found.has(needle) && buf.includes(needle)) found.add(needle);
        if (found.size === wanted) return finish(resolve, found);
        tail = keep > 0 ? buf.slice(-keep) : '';
      });
      stream.on('end', () => finish(resolve, found));
      stream.on('error', (err) => finish(reject, err));
    });
  }

  static async _scanFileForString(filePath, needle) {
    return (await ClaudeAgent._scanFileForStrings(filePath, [needle])).has(needle);
  }

  // (TPT9225) See BaseTaskAgent#detectComputerUse(): the CLI's computer-use server for this run.
  // The bundle is only scanned on macOS, the one platform the server runs on.
  async detectComputerUse(config, { platform = process.platform } = {}) {
    const bin = config.CLAUDE_BIN || resolveBin('claude');
    const command = bin && path.isAbsolute(bin) ? bin : resolveBin('claude');
    const serverSupported = platform === 'darwin' && !!command && await ClaudeAgent._cliSupportsComputerUse(config);
    return resolveComputerUse(this.id, platform, { command, serverSupported });
  }

  // (TPT354) See BaseTaskAgent#readFinalMessage. Reads the pinned-uuid transcript (--session-id above).
  readFinalMessage(session) {
    return require('./final-message').readClaudeFinalMessage(session && session._transcriptHint);
  }

  approvePlan(session) {
    if (!session.pty) return;
    const current = this.approvalSubmissionGuard(session);
    if (!current()) return;
    // (TPT9136) With bypass pre-enabled, Shift+Tab from plan would enter bypass. While the prompt
    // shows the plan footer, drive to where Proceed lands without it instead (auto, else manual).
    if (session._claudeNative?.preEnableBypass && claudeLive.footerMode(session) === 'plan' && !claudeLive.dialogOpen(session)) {
      claudeLive.approveFromPlan(this, session, current).catch((err) => {
        console.log(`[claude-agent] plan approval for task ${session.taskId} could not leave plan mode: ${err.reason || err.message}`);
        try { require('../terminal-session').warningCopy(session, 'notice.permission.claudeProceedFailed'); } catch { /* no terminal */ }
      });
      return;
    }
    session.pty.write('\x1b[Z');
    setTimeout(() => {
      if (current()) {
        session.pty.write(this.getApprovalText(session));
      }
    }, 120);
    setTimeout(() => {
      if (current()) session.pty.write('\r');
    }, 220);
  }

  async probeModels() {
    const binPath = resolveBin('claude');
    return binPath ? ClaudeAgent._discoverModels(binPath) : [];
  }

  // { models, defaults, version } for the CLI at `binPath`. The model list and the defaults can
  // each be missing independently; the bundle is scanned only when the listing does not say which
  // version each alias runs.
  static async _discoverModels(binPath) {
    let realPath;
    try { realPath = fs.realpathSync(binPath); } catch { realPath = binPath; }
    const cli = await ClaudeAgent._readCliModels(binPath).catch(() => null);
    const listing = cli ? cli.models : null;
    const scanned = claudeListingComplete(listing)
      ? '' : await ClaudeAgent._scanBinaryForModelTable(realPath).catch(() => '');
    return { models: buildClaudeModelList(scanned, listing), defaults: cli ? cli.defaults : null, version: cli ? cli.version : null };
  }

  // SDK control requests only, with no user turn: `initialize` (the /model listing, the CLI
  // version) and `get_settings`. The effective settings can name an alias or a saved effort that
  // the active model overrides; applied is resolved. null when the session fails; each field is
  // null when its reply is missing.
  static async _readCliModels(bin) {
    const env = prependPathEnv(augmentPathEnv({}), resolveNvmBinDir(bin));
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--strict-mcp-config', '--tools', '', '--no-session-persistence', '--setting-sources', 'user',
      '--settings', '{"disableAllHooks":true}'];
    const spec = cliSpawnSpec(bin, args, { env });
    const input = [['models', 'initialize'], ['defaults', 'get_settings']]
      .map(([id, subtype]) => JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } }) + '\n')
      .join('');
    const probe = await BaseTaskAgent.runCliProbe(spec.command, spec.args, {
      ...spec.options, cwd: os.tmpdir(), env, maxOutputBytes: CLI_MODELS_OUTPUT_BYTES, input,
    });
    if (probe.error || probe.status !== 0) return null;
    const replies = new Map();
    for (const line of probe.output.split('\n')) {
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      const reply = frame?.response;
      if (frame?.type === 'control_response' && reply?.subtype === 'success' && !replies.has(reply.request_id)) {
        replies.set(reply.request_id, reply.response);
      }
    }
    const init = replies.get('models');
    const applied = replies.get('defaults')?.applied;
    return {
      models: Array.isArray(init?.models) ? init.models : null,
      version: typeof init?.claude_code_version === 'string' ? init.claude_code_version : null,
      defaults: applied ? { model: applied.model, effort: applied.effort } : null,
    };
  }

  // Fingerprints the CLI binary's real path + size — both change on every `claude update`
  // (installer replaces the file at a new versioned path), so a stale cached model list is
  // invalidated the moment the CLI itself changes, independent of the 24h TTL.
  getModelProbeKey() {
    const binPath = resolveBin('claude');
    if (!binPath) return '';
    try {
      const realPath = fs.realpathSync(binPath);
      return `${realPath}:${fs.statSync(realPath).size}`;
    } catch { return binPath; }
  }

  // Streams the binary looking for `id:"…",family:"…",display_name:"…"` records rather than
  // reading it whole (it's 200–400MB). Chunks are `latin1`-decoded (1 byte : 1 char, so byte
  // offsets stay stable across chunk boundaries) and a short tail from the previous chunk is
  // re-scanned with each new one so a record split across a chunk boundary is never lost —
  // model-registry.js de-dupes any record this doubly matches.
  static _scanBinaryForModelTable(filePath) {
    return new Promise((resolve, reject) => {
      const re = new RegExp(CLAUDE_ROW_RE.source, 'g');
      let tail = '';
      const rows = [];
      const stream = fs.createReadStream(filePath, { encoding: 'latin1', highWaterMark: MODEL_SCAN_CHUNK_BYTES });
      const timer = setTimeout(() => {
        stream.destroy(new Error('model scan timed out'));
      }, MODEL_SCAN_TIMEOUT_MS);
      stream.on('data', (chunk) => {
        const buf = tail + chunk;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(buf))) rows.push(m[0]);
        tail = buf.slice(-MODEL_SCAN_MAX_MATCH_CHARS);
      });
      stream.on('end', () => { clearTimeout(timer); resolve(rows.join('\n')); });
      stream.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  }

  async getPermissionVersion(status) {
    if (status.detail?.version) return status.detail.version;
    const bin = await resolveBinAsync('claude');
    if (!bin) return '';
    const env = prependPathEnv(augmentPathEnv({}), resolveNvmBinDir(bin));
    const probe = await BaseTaskAgent.runCliProbe(bin, ['--version'], { env });
    return !probe.error && probe.status === 0 ? probe.output : '';
  }

  async detect(config) {
    const bin = await resolveBinAsync('claude');
    // Every negative carries `detail` (TPT567) — see BaseTaskAgent.buildDetectDetail() — and a
    // DETECT_REASONS code (TPT9008).
    const unavailable = (reasonCode, probe) => this.unavailableResult(reasonCode, {
      detail: BaseTaskAgent.buildDetectDetail(bin, probe),
    });
    if (!bin) {
      return unavailable('cli_not_found');
    }
    // Run the login probe under the nvm-matched node so shebang-based CLIs resolve correctly.
    // prependPathEnv keeps the env at one PATH key (TPT566) — never `env.PATH = …`.
    const probeEnv = prependPathEnv(augmentPathEnv({}), resolveNvmBinDir(bin));
    const probe = await BaseTaskAgent.runCliProbe(bin, ['auth', 'status'], { env: probeEnv });
    if (probe.error) {
      if (probe.error.code === 'ENOENT') {
        return unavailable('cli_missing', probe);
      }
      console.log(`[task-agent:detect] claude auth probe spawn error: ${probe.error.code || probe.error.message}`);
      return unavailable('login_check_failed', probe);
    }
    const status = parseClaudeAuthStatus(probe.output);
    if (status.loggedIn) {
      // Warm the bundle probe (headersHelper + computer use) off the spawn path (memoized;
      // failures resolve false).
      void ClaudeAgent._cliBundleFeatures(config);
      return { id: this.id, label: this.label, available: true };
    }
    // Server-log the raw probe result — a false negative here (keychain locked at
    // login, CLI mid-auto-update) is invisible to the user otherwise.
    console.log(
      `[task-agent:detect] claude auth probe reported not-logged-in ` +
      `(exit=${probe.status}): ${String(probe.output || '').slice(0, 200)}`
    );
    return unavailable('not_logged_in', probe);
  }
}

module.exports = ClaudeAgent;
