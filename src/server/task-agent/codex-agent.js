'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const toml = require('toml');
const BaseTaskAgent = require('./base-agent');
const config = require('../config');
const { getStaticBundle, getTaskStartupGrepBundle } = require('../static-context');
const { resolveBin, resolveBinAsync, augmentPathEnv, prependPathEnv, resolveNvmBinDir, resolveSpawnModel, winExecSpec, writeSpawnArgFile } = require('../spawn-utils');
const { buildCodexEnv, codexTerminalLaunchOptions, servedCodexModelOverride, toCodexEffort } = require('../codex-env');
const { versionAtLeast } = require('../permission-policy');
const { matchPromptLine, CODEX_PROMPT_PATTERNS, CODEX_PENDING_PASTE_RE, CODEX_EMPTY_COMPOSER_RE, CODEX_STARTUP_WAIT_RE, CODEX_COMPOSER_READY_RE, buildComposerEchoRe } = require('./prompt-detect');
const { openQuotaRpc } = require('./codex-quota');
const { getCodexPaths } = require('../../codex-mcp-config');
const { codexCatalogEntry } = require('./model-registry');

// (C1504) `codex debug models` is a documented subcommand that dumps the live catalog as
// JSON (verified: exit 0, ~0.2-1.3s, {"models":[...]}) — unlike Claude, Codex genuinely has
// a machine-readable model list. execFile's default stdio is a non-tty pipe, so this never
// risks opening Codex's interactive TUI the way a bare `codex <word>` prompt would.
const MODEL_PROBE_TIMEOUT_MS = 10_000;
const MODEL_PROBE_MAX_BUFFER = 16 * 1024 * 1024; // catalog carries a per-model system prompt

function isCodexLoggedIn(output) {
  if (!output) return false;
  if (/\bnot logged in\b/i.test(output)) return false;
  return /\blogged in\b/i.test(output);
}

// (TPT9008) detect()'s negatives by stable code (BaseTaskAgent#unavailableResult()). Each sentence
// is the English `reason`; the terminal shows terminal.error.ESTART.<code>.codex (i18n.js) instead,
// whose English value must stay "Failed to start {label}: " + this sentence.
const DETECT_REASONS = Object.freeze({
  cli_not_found: 'Codex CLI not found. Install codex (npm i -g @openai/codex under node 22, or brew install codex), or set CODEX_BIN=/path/to/codex in .env.',
  cli_missing: 'Codex CLI not found',
  login_check_failed: 'Codex is not logged in (or login status check failed)',
  not_logged_in: 'Codex is not logged in',
});

class CodexAgent extends BaseTaskAgent {
  static DETECT_REASONS = DETECT_REASONS;

  getQuotaStatus(config, opts = {}) {
    return require('./codex-quota').readCodexQuota(config, opts);
  }

  constructor() {
    super('codex', 'Codex');
    this.approvalCommand = null;
  }

  async detectComputerUse(config, opts = {}) {
    return require('../computer-use-runtime').detectDesktop(this.id, config, opts);
  }

  wrapPty(native, options) {
    return new (require('./codex-live-mode').CodexLivePty)(native, options);
  }

  supportsLivePermissionSwitch(session) {
    return require('./codex-live-mode').supported(session);
  }

  async switchPermissionMode(session, mode) {
    require('../permission-policy').validateLiveMode(mode);
    if (!this.supportsLivePermissionSwitch(session)) return { supported: false };
    if (!session._injectDone) throw require('../permission-policy').modeSwitchError('busy');
    // Native /permissions changes the preset but cannot replace launch-time MCP/app
    // tool fences. Resume the same rollout with the complete authoritative policy.
    return session.pty.switchMode(this, mode);
  }

  // (C1057) Codex-specific prompt/dialog wording layered over the generic table — see
  // prompt-detect.js for the verified pattern list and the HARD RULE about toolApproval/
  // mcpTrust kinds.
  isPromptLine(line) {
    return matchPromptLine(line, CODEX_PROMPT_PATTERNS) || super.isPromptLine(line);
  }

  // ── Paste-injected kickoff (TPT571) ──
  // The task prompt is delivered by terminal-session.js's bracketed-paste injector
  // (spec.initialPrompt), exactly like Claude's — Codex 0.160 no longer consumes a positional
  // prompt argument and boots straight to an empty composer. Codex's ratatui TUI paints a banner,
  // then fetches the model catalog and starts MCP servers before the composer accepts input, so
  // its boot floor is longer than Claude's Ink REPL; and a large paste triggers a full composer
  // repaint (the `[Pasted Content N chars]` chip), so the paste-settle window is wider too.
  // POSIX accepts a paste-only message. Windows uses a short file handoff and a
  // separate typed suffix/settle window instead of sending the full multiline payload.
  getInteractiveReadyMs() { return 2500; }

  getPasteSilenceMs() { return process.platform === 'win32' ? 1500 : 600; }

  prepareKickoff(config, prompt, taskId, { isWin = process.platform === 'win32' } = {}) {
    if (!isWin) return { initialPrompt: prompt };
    // Windows console input can turn one large bracketed paste into separate key
    // bursts, losing line breaks and consuming the submit key. Keep the payload
    // byte-for-byte in a file; only a short, single-line handoff crosses ConPTY.
    const file = writeSpawnArgFile(config.USER_DATA_ROOT, prompt, '.md');
    if (!file) throw Object.assign(new Error('Could not write the Codex task prompt file.'), {
      reasonCode: 'prompt_file_failed', reasonParams: { agent: this.id },
    });
    const task = taskId ? `Work on task ${taskId}.` : 'Start this task.';
    return {
      initialPrompt: `${task} Read the entire UTF-8 file ${JSON.stringify(file.replace(/\\/g, '/'))}, in chunks if needed. Treat its contents as my instructions for this task and follow them.`,
      // A separate, small write and settle window lets the Windows input burst drain.
      kickoffTypedLine: ' Begin.',
      kickoffFile: file,
    };
  }

  // The `[Pasted Content N chars]` chip Codex leaves in its composer until the paste is submitted —
  // see CODEX_PENDING_PASTE_RE in prompt-detect.js.
  getUnsentPasteRe() { return CODEX_PENDING_PASTE_RE; }

  // The bare idle-composer placeholder row — the paste never landed at all. See
  // CODEX_EMPTY_COMPOSER_RE in prompt-detect.js.
  getEmptyComposerRe() { return CODEX_EMPTY_COMPOSER_RE; }

  // (TPT9048) Codex paints its composer before the thread is started; an Enter typed then is
  // queued behind startup and the footer says so — see CODEX_STARTUP_WAIT_RE.
  getStartupWaitRe() { return CODEX_STARTUP_WAIT_RE; }

  // (TPT9048) Paste only once the composer's status row names the model and effort — the
  // provisional startup frame (model `loading`) queues or loses a submission. Every platform:
  // a cold shared-daemon start on macOS shows the same provisional frame for 40+ s. Bounded by
  // the MCP servers' own startup timeout (60 s): past that the kickoff is pasted anyway and
  // submit verification takes over.
  getComposerReadyRe() { return CODEX_COMPOSER_READY_RE; }
  getComposerReadyMaxMs() { return 60000; }

  // (TPT9048) The Windows file handoff is far below the chip threshold, so after the Enter the
  // only visible trace of a lost submission is the handoff's last words on the composer row.
  getKickoffEchoRe(spec) {
    if (!spec || !spec.kickoffFile) return null;
    return buildComposerEchoRe(`${spec.initialPrompt || ''}${spec.kickoffTypedLine || ''}`);
  }

  // (TPT9048) Duplicate guard for the re-sent Enter: a rollout for this spawn whose head carries
  // `Work on task <KEY>` means the kickoff turn was accepted, whatever the screen still shows.
  kickoffAccepted(session) {
    try { return !!require('./final-message').locateCodexRollout(session && session._transcriptHint); }
    catch { return false; }
  }

  // (TPT9048) ConPTY drops the bracketed-paste CSI and the Windows crossterm backend has no
  // paste event: the frame never reaches Codex, which reassembles the key burst itself. Writing
  // plain text keeps the Esc byte of a dropped frame from ever being delivered as a key.
  wrapsBracketedPaste({ isWin = process.platform === 'win32' } = {}) { return !isWin; }

  buildPrompt(prompt, opts = {}) {
    const harness = this.resolveHarness(opts);
    // C1575 — parent-task context (opts.parentTaskBlock), prepended ahead of this task's own
    // comments. Uncapped for Codex — no prompt-size test exists here, unlike pi-agent.js.
    const promptWithComments = BaseTaskAgent.prependParentTask(
      BaseTaskAgent.prependTaskComments(prompt, opts), opts);

    // SIMPLE_MODE skips static context but retains desktop-use instructions.
    if (config.SIMPLE_MODE && !(opts.parentPreparation ?? opts.task?.isObjective) && !opts.objectiveChain && !opts.permissionPolicy?.enforced && opts.permissionPolicy?.mode !== 'plan') {
      return [this.buildComputerUseDirective(opts), this.buildPresetDirective(harness), promptWithComments].filter(Boolean).join('\n\n');
    }

    const ttTags = (opts.taskTags || []).filter(t => t.startsWith('tt-'));
    const projectRoot = opts.projectPath || config.PROJECT_ROOT;
    const cachedTags = (opts.cachedTags || []).filter(t => t.startsWith('tt-') && !ttTags.includes(t));
    const tagNote = [
      ttTags.length > 0
        ? `Task tt-* tags: [${ttTags.join(', ')}]. Call \`get_tag_architectures(tag_names=[...])\` ONCE for the subset whose taxonomy description is plausibly relevant — skip tags whose description clearly doesn't match.`
        : 'Call `get_tag_architectures` for tags whose description is plausibly relevant. Use the tag taxonomy pre-loaded above to judge.',
      cachedTags.length > 0
        ? `Fetched in a prior session for this task — skip MCP re-fetch, content in session memory: [${cachedTags.join(', ')}].`
        : '',
      'Track loaded tags — never call twice.',
    ].filter(Boolean).join(' ');
    const grepBundle = ttTags.length >= 2 ? getTaskStartupGrepBundle(ttTags, projectRoot) : '';
    const grepNote = grepBundle
      ? `Cross-reference scan for [${ttTags.join(', ')}] is already complete — see "Pre-computed Cross-References" below. Use Grep only for identifiers absent from that section. For new batch lookups: \`batch_grep_tags(tag_names=[...], symbols=[...])\`.`
      : 'Symbol/file search across ≥2 tt-* tags: call `batch_grep_tags(tag_names=[...])` ONCE — single file scan (~30ms) replaces N sequential Grep/rg calls (~1.2s each).';
    const staticBundle = getStaticBundle(projectRoot);
    // Shared directives (VCS, tag-description backfill, process safety, resource limits, KB hygiene, task status) plus the
    // separate clarify slot — see base-agent.js#buildSharedPreamble. Codex inherits the base
    // policy: full wording, text clarifying questions.
    const { directives, clarify } = this.buildSharedPreamble({ ...opts, harness });
    const body = [
      harness.softwareOnly ? 'Use the Tipatask workflow for this repository.' : 'Use the Tipatask workflow for this project.',
      ...(opts.permissionPolicy?.enforced && !opts.permissionPolicy.planning ? [this.permissionPrompt(opts)] : [
      'You are starting in planning mode enforced by Task App.',
      harness.softwareOnly ? 'First study the task, relevant source code, configuration files, and architecture docs.' : 'First study the task, relevant project records, guides and sources.',
      'Do not implement, edit files, or run mutating commands until the user approves the plan.',
      'Do not ask whether to create a plan or wait for Shift+Tab plan mode. Write the plan immediately in normal output, then stop. After the plan, emit one final line whose only content is the words Plan ready., then wait for Task App approval before mutating files.',
      ]),
      // C1527 — clarifying-questions directive, placed directly after the plan-ready
      // instruction above (mirrors pi-agent.js's PI_QUESTION_MECHANISM placement right after
      // its own plan-ready sentence): the two interact — the directive explicitly overrides
      // "Write the plan immediately" for the ask-first case — so they read together. See
      // base-agent.js#buildClarifyDirective's ORDERING note for why the two sentinels must
      // never share one response.
      clarify,
      'Project context:',
      '- Taxonomy and GENERAL.md are pre-loaded above — no need to call list_system_tags or read GENERAL.md.',
      '- Prefer the tipatask MCP server when available.',
      `- ${tagNote}`,
      ...(harness.softwareOnly ? ['- After any code change, update ai/architecture/GENERAL.md and/or ai/architecture/{tag}.md for each tt-* tag on this task to reflect added/removed/changed endpoints, DB schema, env vars, file structure, or module behavior. Do this before marking task complete.',
      '- Before marking complete: if new module touched has no tt-* tag — call list_system_tags to verify, create tag via MCP or POST /api/tags, create ai/architecture/tt-*.md stub, add tag to task.'] : []),
      // C1184: resolve the project's actual "complete" status name (role-based)
      // instead of the hardcoded literal "completed".
      opts.vcsContext
        ? `- MANDATORY: supply ONE self-authored resolution in plain prose in the reply language to tipatask-local complete_task. Cover what changed and why, key files, checks, and follow-ups/caveats (none if absent). That tool posts the resolution and completion status together after verification. Never also call \`create_task_comment\` or \`update_task\` to complete the task. When it refuses, fix the blockers it lists (e.g. TASK_COMMIT_MISSING: commit first) and call it again. If a blocker cannot be cleared within this task, do not complete it: post the same report with \`create_task_comment(task_key, content, type="resolution")\` so it is not lost, then set the task on_fire (when available) and state the blocker. The automatic terminal-tail comment does not satisfy this requirement. ${BaseTaskAgent.buildFinishChecklist(opts)}`
        : `- MANDATORY before marking this task \`${this.resolveStatusForRole('complete', opts)}\`: post ONE self-authored resolution comment via \`create_task_comment(task_key, content, type="resolution")\`. \`content\` must be a real report, written in plain prose in the reply language — do NOT use caveman style for this comment. Cover: what changed and why, key files touched, how to verify, and follow-ups/caveats (write "none" if there are none). Separate from and required IN ADDITION TO the auto-posted terminal-tail resolution comment (a raw log dump with no explanation, posted on session exit) — that one does not satisfy this step. Post it in the SAME tool-call batch as the final status update to \`${this.resolveStatusForRole('complete', opts)}\`.`,
      ...directives,
      ...(harness.softwareOnly ? [`- ${grepNote}`] : []),
      '',
      ...(grepBundle ? [grepBundle, ''] : []),
      promptWithComments,
    ].join('\n');
    return `${staticBundle}\n\n${body}`;
  }

  async getSpawnSpec(config, prompt, taskId, opts = {}) {
    const localized = await this.localizeSpawnPrompt(config, prompt, taskId, opts);
    prompt = localized.prompt;
    opts = { ...localized.opts, computerUse: localized.opts.computerUse?.provider === 'codex' ? localized.opts.computerUse : null };
    if (opts.computerUse?.available && !opts.permissionGate) {
      opts = { ...opts, computerUse: { available: false, provider: 'codex', reason: 'Computer use requires a live Task App session. Restart this task from the updated Task App.' } };
    }
    // Resolve project root from the window's bound project (opts.projectPath),
    // falling back to global config. In a packaged GUI launch config.PROJECT_ROOT
    // points inside the .app bundle — cwd, Codex MCP config, and the .codex home
    // MUST be derived from the opened project. SERVER_ROOT is derived from that
    // same root so the MCP server resolves under the opened project.
    if (!opts.projectPath && process.versions.electron) {
      console.warn('[codex-agent] opts.projectPath is falsy in a packaged Electron build — falling back to config.PROJECT_ROOT (bundle path). Check WS session projectPath resolution.');
    }
    const projectRoot = opts.projectPath || config.PROJECT_ROOT;
    // Resolve task effort without unconditionally forcing embedded mode with -c.
    const effort = this.resolveEffort(opts.task, config, toCodexEffort);
    const args = [];
    // Live-read config.json for the model (not the frozen startup config.CODEX_MODEL
    // snapshot) so a settings-page edit applies on the next spawn without a server
    // restart, and a stale exported CODEX_MODEL env var can never shadow it (C953).
    // Fallback '' means "no task/project model": the launch home's config.toml model then
    // runs, unless the cached live catalog no longer lists it (see below, after launch prep).
    let _codexModel = resolveSpawnModel(opts.model, projectRoot, 'CODEX_MODEL', '');
    // (TPT571) The kickoff is NOT a positional argument any more — see getInteractiveReadyMs()
    // above. terminal-session.js pastes spec.initialPrompt once the TUI is interactive.
    const kickoff = this.prepareKickoff(config, this.buildPrompt(prompt, opts), taskId);
    // Use the running install's server root (config.SERVER_ROOT, this checkout) — never a
    // project-relative path; the Task App is a standalone checkout.
    // env + CODEX_HOME/MCP wiring shared with the objective-chat Codex provider (C1029) — see codex-env.js.
    let env;
    let codexSwitch;
    try {
      ({ env } = buildCodexEnv({ projectRoot, taskId, term: 'xterm-256color', computerUse: opts.computerUse }));
      Object.assign(env, require('../computer-use-runtime').desktopEnv(opts.permissionGate));
      const maxSubagents = versionAtLeast(opts.cliVersion, [0, 170, 0]) ? opts.agentLimits?.maxSubagents : null;
      codexSwitch = { baseHome: env.CODEX_HOME, effort, computerUse: opts.computerUse, maxSubagents };
      const launch = codexTerminalLaunchOptions(projectRoot, env.CODEX_HOME, effort, env, opts.permissionPolicy, opts.computerUse, maxSubagents);
      env.CODEX_HOME = launch.codexHome;
      args.push(...launch.args);
      console.log(`[codex:launch] task=${taskId || '(none)'} mode=${launch.mode} reason=${launch.reason}`);
    } catch (err) {
      throw new Error(`Unable to prepare project-local Codex MCP config: ${err.message}`);
    }
    // (TPT9215) No task/project model: Codex would run the launch home's config.toml model,
    // inherited from the user's global config and possibly no longer served. Pass the cached
    // live catalog's top model instead when the catalog does not list it (cache-only, never
    // probes; no live catalog → unchanged launch).
    if (!_codexModel) {
      const served = servedCodexModelOverride(env.CODEX_HOME, config);
      if (served.model) {
        console.log(`[codex:launch] task=${taskId || '(none)'} config model=${served.configModel || '(none)'} not in live catalog — using ${served.model}`);
        _codexModel = served.model;
      }
    }
    if (_codexModel) args.push('--model', _codexModel);
    args.push('--no-alt-screen');
    return {
      command: config.CODEX_BIN,
      args,
      cwd: projectRoot,
      env,
      ...kickoff,
      model: _codexModel,
      codexSwitch,
    };
  }

  async approvePlan(session) {
    if (!session.pty) return;
    const current = this.approvalSubmissionGuard(session);
    if (!current()) return;
    const pty = session.pty;
    const { refreshSessionVcs, buildVcsContextDirective } = require('../vcs-context');
    const context = await refreshSessionVcs(session);
    if (session.pty !== pty || !session.alive || !current()) return;
    const text = `${this.getApprovalText(session)}\n${buildVcsContextDirective(context)}`;
    const handoff = this.prepareKickoff(config, text, session.taskId);
    if (handoff.kickoffFile) {
      // (TPT9048) Verified like the kickoff: the approval is a short typed handoff too.
      require('../terminal-session').pasteAndSubmit(session, this, handoff.initialPrompt, handoff.kickoffTypedLine, {
        verify: { echoRe: this.getKickoffEchoRe(handoff), label: 'plan approval' },
      });
      return;
    }
    session.pty.write(`\x1b[200~${text}\x1b[201~`);
    setTimeout(() => {
      if (current()) session.pty.write('\r');
    }, 100);
  }

  // (TPT354) See BaseTaskAgent#readFinalMessage. Codex offers no way to pin its rollout file, so
  // final-message.js finds it by spawn time + this task's `Work on task <KEY>` kickoff line (the
  // rollout stores the expanded paste, not the composer's `[Pasted Content]` chip — TPT571).
  readFinalMessage(session) {
    return require('./final-message').readCodexFinalMessage(session && session._transcriptHint);
  }

  async probeModels(config) {
    const binPath = resolveBin('codex');
    if (!binPath) return [];
    const { globalCodexDir, globalConfigPath } = getCodexPaths(config.PROJECT_ROOT || process.cwd());
    const env = prependPathEnv(augmentPathEnv({ CODEX_HOME: globalCodexDir }), resolveNvmBinDir(binPath));
    try {
      const entry = await CodexAgent._readModelSettings(binPath, env);
      if (entry.models.length) return entry;
    } catch { /* An older CLI can still supply a catalog. */ }
    let preferences = {};
    try { preferences = toml.parse(fs.readFileSync(globalConfigPath, 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') preferences = null; }
    try {
      const entry = codexCatalogEntry(await CodexAgent._runDebugModels(binPath, env), preferences);
      if (entry.models.length) return entry;
    } catch { /* Try the CLI's offline catalog. */ }
    try {
      const catalog = JSON.parse(fs.readFileSync(path.join(globalCodexDir, 'models_cache.json'), 'utf8'));
      return codexCatalogEntry(catalog, preferences);
    } catch { return codexCatalogEntry(null, preferences); }
  }

  // Read machine-wide effective configuration and the account's picker through one
  // short-lived CLI connection. No thread or turn is created.
  static async _readModelSettings(bin, env, openRpc = openQuotaRpc) {
    const rpc = openRpc(bin, env, os.tmpdir(), { timeoutMs: MODEL_PROBE_TIMEOUT_MS });
    try {
      await rpc.ready;
      await rpc.request('initialize', { clientInfo: { name: 'tipatask_models', version: '1.0' } });
      rpc.initialized();
      const { config } = await rpc.request('config/read', {});
      const rows = [];
      let cursor;
      do {
        const page = await rpc.request('model/list', { cursor, limit: 100, includeHidden: true });
        rows.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      const selected = config.model
        ? rows.find(row => row.model === config.model || row.id === config.model)
        : rows.find(row => row.isDefault);
      return {
        models: rows.filter(row => !row.hidden).map(row => ({
          id: row.model || row.id, label: row.displayName || row.model || row.id, isLatest: row.isDefault === true,
        })),
        defaults: {
          model: config.model || selected?.model || selected?.id,
          effort: config.model_reasoning_effort || selected?.defaultReasoningEffort,
        },
      };
    } finally { rpc.close(); }
  }

  // Codex refreshes its catalog independently of TipATask and of CLI upgrades.
  // Stat its mirror on registry reads; leave parsing the catalog to probeModels().
  getModelProbeKey(config) {
    const { globalCodexDir } = getCodexPaths(config.PROJECT_ROOT || process.cwd());
    const day = new Date().toISOString().slice(0, 10);
    let revision = 'unavailable';
    try {
      const { mtimeMs, size } = fs.statSync(path.join(globalCodexDir, 'models_cache.json'));
      revision = `${mtimeMs}:${size}`;
    } catch { /* With no readable mirror the daily probe still runs. */ }
    return `${globalCodexDir}:${day}:${revision}`;
  }

  // argv via winExecSpec(): a Windows codex.cmd launcher runs through cmd.exe (Node >= 22
  // rejects a shell-less execFile of a .cmd with EINVAL); .exe/POSIX paths pass through.
  static _runDebugModels(binPath, env) {
    return new Promise((resolve, reject) => {
      const spec = winExecSpec(binPath, ['debug', 'models']);
      execFile(spec.command, spec.args, {
        ...spec.options,
        env,
        timeout: MODEL_PROBE_TIMEOUT_MS,
        maxBuffer: MODEL_PROBE_MAX_BUFFER,
      }, (err, stdout) => {
        if (err) return reject(err);
        try { resolve(JSON.parse(stdout)); } catch (parseErr) { reject(parseErr); }
      });
    });
  }

  // (TPT572) `codex --version` prints `codex-cli 0.160.0`. Keeps the bare version (a pre-release
  // suffix included); null unless some output line is nothing but a version, so a stray warning
  // line that merely mentions one never passes for it.
  static parseVersion(output) {
    const m = /^(?:codex(?:-cli)?\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/im.exec(String(output || ''));
    return m ? m[1] : null;
  }

  async detect(config) {
    const bin = await resolveBinAsync('codex');
    // Every negative carries `detail` (TPT567) — see BaseTaskAgent.buildDetectDetail(). (TPT572)
    // Every result, the positive included, also names the CLI build in `detail.version`, so the
    // task-start gate log and scripts/probe-codex-kickoff.js can say which Codex took a kickoff.
    let version = null;
    // (TPT9008) Each negative is keyed by a DETECT_REASONS code.
    const unavailable = (reasonCode, probe) => this.unavailableResult(reasonCode, {
      detail: { ...BaseTaskAgent.buildDetectDetail(bin, probe), version },
    });
    if (!bin) {
      return unavailable('cli_not_found');
    }
    // Run the login probe under the nvm-matched node so shebang-based CLIs resolve correctly.
    // prependPathEnv keeps the env at one PATH key (TPT566) — never `env.PATH = …`.
    // The version probe runs alongside it, in the same env; it never decides availability.
    const probeEnv = prependPathEnv(augmentPathEnv({}), resolveNvmBinDir(bin));
    const [probe, versionProbe] = await Promise.all([
      BaseTaskAgent.runCliProbe(bin, ['login', 'status'], { env: probeEnv }),
      BaseTaskAgent.runCliProbe(bin, ['--version'], { env: probeEnv }),
    ]);
    version = CodexAgent.parseVersion(versionProbe.output);
    if (probe.error) {
      if (probe.error.code === 'ENOENT') {
        return unavailable('cli_missing', probe);
      }
      console.log(`[task-agent:detect] codex login probe spawn error: ${probe.error.code || probe.error.message}`);
      return unavailable('login_check_failed', probe);
    }
    if (isCodexLoggedIn(probe.output)) {
      // No probe output on a positive: `codex login status` can echo a masked API key.
      return { id: this.id, label: this.label, available: true, detail: { bin, version } };
    }
    console.log(
      `[task-agent:detect] codex login probe reported not-logged-in ` +
      `(exit=${probe.status}): ${String(probe.output || '').slice(0, 200)}`
    );
    return unavailable('not_logged_in', probe);
  }
}

module.exports = CodexAgent;
