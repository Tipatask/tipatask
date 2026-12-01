'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { installCrashGuard } = require('./crash-guard');

// Stand-ins the mocked modules export, so the sweep wiring can be asserted by identity.
const resolveAgentLimits = () => ({});
const killRunawaySession = () => null;
const pauseRunawaySession = () => null;

// Execute the real bootstrap and timer callbacks without opening sockets, reading
// credentials, running agents, or touching the user's process tree.
// The task-change poll runs on TIPATASK_TASK_POLL_MS (default 30000, the watchdog's own delay);
// the harness keys timers by delay, so it defaults the poll to a distinct one.
async function harness(killEnv, failStartup = false, validationEnabled = false, { platform = 'darwin', claudeBin = '/usr/local/bin/claude', taskPollMs = '20000', projectConfig = null } = {}) {
  const timers = new Map();
  const exits = [];
  const lines = [];
  const sweeps = [];
  const execCalls = [];
  const memory = { starts: 0, stops: 0, ended: [], options: null };
  const validation = { samples: [], lifecycle: [], watchdog: [], stops: 0, trackerOptions: null };
  const flagLoads = [];
  const quotaLoads = [];
  const deviceRelay = { starts: 0, closes: 0, syncs: 0, options: null };
  // (TPT9448) The relay's event bus: attention edges announce 'details' on it.
  const relayDetails = [];
  const relayEvents = new EventEmitter();
  relayEvents.on('details', session => relayDetails.push(session));
  const deviceIdentity = { options: null, calls: [], id: null, instance: null, handedTo: [], claimsHandedTo: [] };
  const deviceClaims = { created: 0, closes: 0, instance: null };
  const modelReport = { options: null, schedules: 0, starts: 0, stops: 0, listeners: [] };
  let shutdownOptions, listenCallback, onTaskUpdated;
  const frames = [];
  const nudges = [];
  const clients = new Set([{ _boardWatcher: true }]);
  const proc = Object.assign(new EventEmitter(), {
    env: { TIPATASK_WATCHDOG_KILL: killEnv, TIPATASK_TASK_POLL_MS: taskPollMs }, platform, arch: 'arm64',
    exit: code => exits.push(code),
  });
  const log = { log() {}, warn() {}, error: line => lines.push(line) };
  const server = Object.assign(new EventEmitter(), { listen(port, host, callback) { listenCallback = callback; } });
  const backend = { init: async () => { if (failStartup) throw Error('startup failed'); }, getTask: async () => ({ status: 'completed' }) };
  const mocks = {
    'node:fs': { existsSync: () => false },
    'node:child_process': { execFileSync: (...args) => { execCalls.push(args); return 'caveman'; } },
    'node:http': { createServer: () => server },
    './config': { USER_NAME: 'test', USER_DATA_ROOT: '/scratch', SERVER_ROOT: '/scratch',
      PROJECT_ROOT: '/project-a', TASK_BACKEND: 'api', CLAUDE_BIN: claudeBin },
    './spawn-utils': { augmentPathEnv: () => ({}), isAsarPath: () => false, cliSpawnSpec: require('./spawn-utils').cliSpawnSpec },
    './task-backend': { createBackend: () => backend, coerceBackendType: () => 'api',
      createPerProjectBackend: (_cfg, projectPath) => ({ init: async () => {}, projectPath }) },
    './backend-broadcasts': require('./backend-broadcasts'),
    './backend-eviction': require('./backend-eviction'),
    './ws-handlers': { createHttpHandler: () => () => {}, drainSessionQueue() {}, sessionQueue: { setAdmission() {}, isRunning: () => false },
      setDeviceIdentity: (identity, claims) => { deviceIdentity.handedTo.push(identity); deviceIdentity.claimsHandedTo.push(claims); } },
    './session-admission': { createSessionAdmission: () => ({ start() {}, stop() {}, snapshot: () => ({ cap: 6 }) }) },
    './session-validation': { createSessionValidationRecorder: () => ({
      status: () => ({ enabled: validationEnabled }),
      sample: (...args) => validation.samples.push(args), lifecycle: e => validation.lifecycle.push(e),
      watchdog: e => validation.watchdog.push(e), stop() { validation.stops++; },
    }) },
    './ws-upgrade': { createWebSocketGate: () => ({ clients }) },
    './websocket': { init(wss, opts) { onTaskUpdated = opts.onTaskUpdated; }, emitTaskUpdated() {}, emitSessionRunaway() {},
      broadcastToProject: (projectPath, type, payload) => frames.push({ projectPath, type, ...payload }) },
    './task-agent': { preloadAgentDetection: async () => {}, listAllAgentModels: async () => [] },
    './status-roles': { fetchStatusRoles: async b => b.roles || ({ complete: 'completed', canceled: 'canceled' }),
      isClosedName: require('./status-roles').isClosedName },
    './git-merge/completion-guard': { guardCompletionTransition: async () => ({ allowed: true }), warnIfCompletedWorktreeDirty: async () => {} },
    './task-change-poll': { createTaskChangePoll: () => ({ tick: async () => { throw new TypeError('poll failed'); } }) },
    './terminal-session': { killRunawaySession, pauseRunawaySession, bgAgentsBusy: () => false,
      connectDeviceRelay(options) {
        deviceRelay.starts++; deviceRelay.options = options;
        return { sync() { deviceRelay.syncs++; }, close() { deviceRelay.closes++; } };
      },
      maybeNudgeIdleSession: async s => nudges.push(s) },
    './process-group': { snapshotProcesses: async () => ({}), resolveAgentLimits,
      sweepDescendantWatchdog: (...args) => sweeps.push(args) },
    './shutdown-reaper': { installShutdownReaper(opts) { shutdownOptions = opts; } },
    './memory-telemetry': { createMemoryTelemetry: opts => {
      memory.options = opts;
      return { tracker: {}, start() { memory.starts++; }, stop() { memory.stops++; }, snapshot: () => ({ diagnostic: true }) };
    } },
    './session-memory': { createSessionMemoryTracker: opts => { validation.trackerOptions = opts; return {}; }, setSessionMemoryTracker() {},
      endSessionMemory(...args) { memory.ended.push(args); } },
    './crash-guard': { installCrashGuard: opts => installCrashGuard({ ...opts,
      proc, exit: proc.exit, log, recordExit() {} }) },
    './remote-control-consent': { read: p => ({ enabled: (typeof projectConfig === 'function' ? projectConfig(p) : projectConfig)?.localConsent === true, grant: 'local-grant' }), watch: () => () => {} },
    './account-store': { onAccountChange: () => () => {} },
    './project-config': { readProjectConfig: p => typeof projectConfig === 'function' ? projectConfig(p) : projectConfig },
    './device-identity': { createDeviceIdentity(opts) {
      deviceIdentity.options = opts;
      deviceIdentity.instance = { deviceIdFor: args => { deviceIdentity.calls.push(args); return deviceIdentity.id; } };
      return deviceIdentity.instance;
    } },
    './device-claim-registry': { createDeviceClaimRegistry() {
      deviceClaims.created++;
      deviceClaims.instance = { close() { deviceClaims.closes++; } };
      return deviceClaims.instance;
    } },
    './local-access': { createLocalAccess: () => ({}), LOCAL_HOST: '127.0.0.1' },
    './left-uncommitted': { load: opts => { flagLoads.push({ ...opts, listening: listenCallback !== undefined }); return { restored: 0, dropped: 0 }; } },
    './task-agent/quota-status': { loadQuotaSnapshots: opts => { quotaLoads.push({ ...opts, listening: listenCallback !== undefined }); return { restored: 0, dropped: 0 }; } },
    './agent-model-report': { createAgentModelReporter(opts) {
      modelReport.options = opts;
      return { schedule() { modelReport.schedules++; }, start() { modelReport.starts++; }, stop() { modelReport.stops++; } };
    } },
    './task-agent/model-registry': { onModelsResolved(listener) { modelReport.listeners.push(listener); return () => {}; } },
    './device-relay': { terminalEvents: relayEvents },
  };
  const module = { exports: {} };
  const filename = path.join(__dirname, 'index.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, process: proc, console: log,
    require: id => {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith('node:')) return require(id);
      throw new Error(`Unexpected bootstrap dependency: ${id}`);
    },
    setInterval: (fn, ms) => { timers.set(ms, fn); return { unref() {} }; },
    setTimeout, clearTimeout, setImmediate() {},
  }, { filename });
  // Let the async boot chain install the completion sweep and task-change poll callbacks.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(exits, failStartup ? [1] : [], lines.join('\n'));
  if (!failStartup) assert.ok(timers.has(10000));
  if (!failStartup && taskPollMs === '20000') assert.ok(timers.has(20000));
  return { sessions: module.exports.sessions, timers, proc, exits, lines, sweeps, memory, validation, execCalls,
    server, shutdownOptions, flagLoads, quotaLoads, backend, frames, nudges, clients, onTaskUpdated, deviceRelay, deviceIdentity,
    deviceClaims, modelReport, relayDetails, projectRegistry: module.exports.projectRegistry,
    ready: () => listenCallback(), getMemoryTelemetry: module.exports.getMemoryTelemetry };
}

test('closed task updates clear idle attention and prevent later idle frames; reopening restores fallback', async () => {
  const h = await harness();
  const roles = { complete: 'Shipped', canceled: 'Dropped' };
  for (const status of Object.values(roles)) {
    const s = { type: 'terminal', alive: true, taskId: 'TPT1', tabId: 'TPT1', projectPath: '/project-a',
      backend: { roles }, _terminalOutputSeen: true, lastOutputAt: Date.now() - 120000 };
    const other = { ...s, projectPath: '/project-b' };
    h.sessions.set('a', s);
    h.sessions.set('b', other);
    h.relayDetails.length = 0;
    h.timers.get(1000)();
    assert.equal(s._attentionLastBroadcast.kind, 'idle');
    assert.equal(h.relayDetails.filter(x => x === s).length, 1, 'the raise reaches the device relay at once');
    h.frames.length = 0;
    h.clients.clear();
    await h.onTaskUpdated({ id: 'TPT1', status }, '/project-a');
    assert.equal(h.relayDetails.filter(x => x === s).length, 2, 'and so does the clear');
    assert.equal(s._taskClosed, true);
    assert.equal(other._taskClosed, undefined, 'same key in another project is untouched');
    assert.deepEqual(h.frames, [{ projectPath: '/project-a', type: 'attention-cleared', taskId: 'TPT1' }]);
    h.frames.length = 0;
    h.nudges.length = 0;
    h.clients.add({ _boardWatcher: true });
    s.lastOutputAt -= 120000; // well past ATTENTION_IDLE_MS, terminal remains alive
    h.timers.get(1000)();
    assert.equal(h.frames.length, 0);
    assert.equal(h.nudges.includes(s), false);
    await h.onTaskUpdated({ id: 'TPT1', status: 'Doing' }, '/project-a');
    assert.equal(s._taskClosed, false);
    h.timers.get(1000)();
    assert.equal(h.frames[0].kind, 'idle');
  }
});

test('a stale poll cannot undo a newer closed task update', async () => {
  const h = await harness();
  let resolveTask;
  h.backend.getTask = () => new Promise(resolve => { resolveTask = resolve; });
  const s = { type: 'terminal', alive: true, taskId: 'TPT1', _terminalOutputSeen: true };
  h.sessions.set('TPT1', s);
  const poll = h.timers.get(10000)();
  await new Promise(resolve => setImmediate(resolve));
  await h.onTaskUpdated({ id: 'TPT1', status: 'canceled' });
  resolveTask({ id: 'TPT1', status: 'in_progress' });
  await poll;
  assert.equal(s._taskClosed, true);
});

test('closed tasks retain real prompt attention and polls observe remote cancellation and reopening', async () => {
  const h = await harness();
  h.backend.roles = { complete: 'Shipped', canceled: 'Dropped' };
  h.backend.getTask = async () => ({ id: 'TPT1', status: 'Dropped' });
  const s = { type: 'terminal', alive: true, taskId: 'TPT1', tabId: 'TPT1', _terminalOutputSeen: true,
    lastOutputAt: Date.now() - 120000, _attentionState: { kind: 'toolApproval', promptText: 'Approve command', at: Date.now() } };
  h.sessions.set('TPT1', s);
  await h.timers.get(10000)();
  assert.equal(s._taskClosed, true);
  h.timers.get(1000)();
  assert.equal(h.frames[0].kind, 'toolApproval');
  await h.onTaskUpdated({ id: 'TPT1', status: 'Shipped' });
  assert.equal(h.frames.length, 1, 'closure never clears a real prompt');
  h.backend.getTask = async () => ({ id: 'TPT1', status: 'Doing' });
  s._completionEmitted = true;
  await h.timers.get(10000)();
  assert.equal(s._taskClosed, false, 'poll closure stays current after completion');
});

// TPT670 — the exit backstop's left-uncommitted registry is restored from USER_DATA_ROOT once, at
// module load, so the first GET /api/sessions and connect replay after a relaunch already carry it.
test('bootstrap restores the left-uncommitted flag registry from USER_DATA_ROOT once, before the server listens', async () => {
  const { flagLoads, ready } = await harness();
  assert.deepEqual(flagLoads, [{ root: '/scratch', listening: false }]);
  ready();
  assert.equal(flagLoads.length, 1, 'never reloaded after listen');
});

// TPT699 — the plan-usage sidebar's last good Claude readings are restored from USER_DATA_ROOT once,
// at module load, so a 429 hold right after a relaunch already has a reading to serve stale.
test('bootstrap restores the saved quota readings from USER_DATA_ROOT once, before the server listens', async () => {
  const { quotaLoads, ready } = await harness();
  assert.deepEqual(quotaLoads, [{ root: '/scratch', listening: false }]);
  ready();
  assert.equal(quotaLoads.length, 1, 'never reloaded after listen');
});

// TPT575 — the boot-time caveman plugin check execs the Claude CLI through cliSpawnSpec(): POSIX
// unchanged, win32 hidden and attached (a claude.cmd runs as the program its npm shim launches).
test('caveman plugin check: POSIX execs CLAUDE_BIN exactly as before; win32 runs it hidden and attached', async () => {
  const posix = await harness();
  assert.deepEqual(JSON.parse(JSON.stringify(posix.execCalls)),
    [['/usr/local/bin/claude', ['plugin', 'list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: {} }]]);
  const exe = 'C:\\Users\\a\\.local\\bin\\claude.exe';
  const win = await harness(undefined, false, false, { platform: 'win32', claudeBin: exe });
  const [command, args, options] = JSON.parse(JSON.stringify(win.execCalls[0]));
  assert.equal(command, exe);
  assert.deepEqual(args, ['plugin', 'list']);
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, false);
  assert.equal(options.encoding, 'utf8');
});

test('optional session validation records lifecycle, measurements and watchdog before shutdown without disabled sampling cost', async () => {
  const disabled = await harness();
  assert.equal(disabled.memory.options.onSample, null);
  assert.equal(disabled.validation.trackerOptions.onLifecycle, null);
  const h = await harness(undefined, false, true);
  const snapshot = { host: { pressure: 'normal' } };
  h.memory.options.onSample(snapshot);
  assert.equal(h.validation.samples[0][0], snapshot);
  assert.equal(h.validation.samples[0][1].cap, 6);
  assert.equal(h.validation.samples[0][2], h.sessions);
  h.validation.trackerOptions.onLifecycle({ type: 'end' });
  assert.equal(h.validation.lifecycle[0].type, 'end');
  await h.timers.get(30000)();
  const event = { paused: true };
  h.sweeps[0][2].emitSessionRunaway('/project', event);
  assert.equal(h.validation.watchdog[0], event);
  h.server.emit('close');
  assert.equal(h.validation.stops, 1);
});

test('bootstrap guard reads live sessions in any project on every exception', async () => {
  const h = await harness();
  h.sessions.set('a/project-a', { alive: false });
  h.sessions.set('b/project-b', { alive: true });
  h.proc.emit('uncaughtException', new TypeError('background callback'));
  assert.deepEqual(h.exits, []);
  assert.match(h.lines.at(-1), /kept alive to preserve live sessions/);
  h.sessions.get('b/project-b').alive = false;
  h.proc.emit('uncaughtException', new TypeError('after last exit'));
  assert.deepEqual(h.exits, [1]);
});

test('actual task-change poll callback rejects safely without changing live sessions', async () => {
  const h = await harness();
  const session = { alive: true, type: 'terminal' };
  h.sessions.set('b/project-b', session);
  let rejection;
  try { await h.timers.get(20000)(); } catch (err) { rejection = err; }
  assert.match(rejection?.message, /poll failed/);
  h.proc.emit('unhandledRejection', rejection);
  assert.deepEqual(h.exits, []);
  assert.equal(session.alive, true);
  assert.equal(h.sessions.get('b/project-b'), session);
  assert.match(h.lines.at(-1), /unhandled rejection.*poll failed/s);
});

// The watchdog's action is a per-project limit, not a boot-time switch: whatever the legacy
// env var says, the sweep is handed the shared limits resolver (which maps the exact value
// '1' to 'kill' — covered in process-group.test.js) plus both the pause and the kill handler.
test('bootstrap hands the watchdog sweep the limits resolver and both action handlers', async () => {
  for (const value of [undefined, '', '0', 'true', '1']) {
    const h = await harness(value);
    await h.timers.get(30000)();
    assert.equal(h.sweeps.length, 1);
    const deps = h.sweeps[0][2];
    assert.equal(deps.resolveLimits, resolveAgentLimits);
    assert.equal(deps.killRunawaySession, killRunawaySession);
    assert.equal(deps.pauseRunawaySession, pauseRunawaySession);
    assert.equal('killEnabled' in deps, false);
  }
});

test('bootstrap starts telemetry on listen and wires close, exit, reaper and startup-failure cleanup', async () => {
  const h = await harness();
  assert.equal(h.memory.starts, 0);
  h.ready();
  assert.equal(h.memory.starts, 1);
  assert.equal(h.memory.options.getSessions(), h.sessions);
  assert.equal(h.getMemoryTelemetry().diagnostic, true);
  h.server.emit('close');
  h.proc.emit('exit');
  h.shutdownOptions.beforeShutdown();
  assert.equal(h.memory.stops, 3);
  assert.equal(h.deviceRelay.starts, 1);
  assert.equal(h.deviceRelay.options.getSessions(), h.sessions);
  assert.equal(h.deviceRelay.closes, 3, 'server close, exit and reaper close the outbound relay');
  const failed = await harness(undefined, true);
  assert.equal(failed.memory.starts, 0);
  assert.equal(failed.memory.stops, 1);
});

// (TPT9217) The relay's device is this machine's own device row (device-identity.js), never a
// config.json DEVICE_ID, and nothing is asked about a project that has not opted in.
test('the relay asks device identity only for opted-in projects and resyncs when it answers', async () => {
  const off = await harness(undefined, false, false, { projectConfig: { REMOTE_CONTROL_ENABLED: 'true', DEVICE_ID: '9' } });
  // getProjects() runs inside the bootstrap's vm context, so its arrays are compared by value.
  assert.equal(off.deviceRelay.options.getProjects().length, 0, 'portable flags cannot opt in');
  assert.equal(off.deviceIdentity.calls.length, 0, 'a disabled project makes no identity request');

  const on = await harness(undefined, false, false, { projectConfig: { REMOTE_CONTROL_ENABLED: true, localConsent: true, DEVICE_ID: '9' } });
  assert.equal(JSON.stringify(on.deviceRelay.options.getProjects().map(p => p.deviceId)), '[null]', 'unknown until resolved');
  on.deviceIdentity.id = 1;
  const [project] = on.deviceRelay.options.getProjects();
  assert.equal(project.deviceId, 1, 'machine identity, not the DEVICE_ID config.json carries');
  assert.equal(project.enabled, true);
  assert.equal(project.projectPath, '/project-a');
  assert.equal(project.backend, on.backend);
  assert.equal(on.deviceIdentity.calls.at(-1).backend, on.backend);
  const before = on.deviceRelay.syncs;
  on.deviceIdentity.options.onChange();
  assert.equal(on.deviceRelay.syncs, before + 1, 'a resolved device connects without waiting for the poll');
});

test('Electron config notification registers a window project before relay sync, without switching the singleton', async () => {
  const config = { REMOTE_CONTROL_ENABLED: true, localConsent: true };
  const h = await harness(undefined, false, false, { projectConfig: p => p === '/window-project' ? config : null });
  assert.equal(h.deviceRelay.options.getProjects().length, 0, 'rootless startup has no relay projects');
  h.proc.emit('message', { type: 'project:config-changed', projectPath: '/window-project' });
  await new Promise(resolve => setImmediate(resolve));
  h.deviceIdentity.id = 7;
  const [project] = h.deviceRelay.options.getProjects();
  assert.ok(project, 'IPC-only Electron window must become a relay candidate');
  assert.equal(project.projectPath, '/window-project');
  assert.equal(project.backend.projectPath, '/window-project');
  assert.notEqual(project.backend, h.backend, 'the startup singleton is never rebound');
  const syncs = h.deviceRelay.syncs;
  config.localConsent = false;
  h.proc.emit('message', { type: 'project:config-changed', projectPath: '/window-project' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.deviceRelay.syncs > syncs, 'a known project must also resync on opt-out');
  assert.equal(h.deviceRelay.options.getProjects().length, 0);
  for (const projectPath of [undefined, {}, 'relative', '/missing']) {
    h.proc.emit('message', { type: 'project:config-changed', projectPath });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.projectRegistry.size, 2, 'invalid or unconfigured paths are not registered');
});

// (TPT9235) The device's model report: built over the project registry and the one device identity,
// triggered by every resolved registry probe and every registered project, started only once the
// server listens, stopped on exit.
test('bootstrap wires the agent model report to the registry, project registration, listen and exit', async () => {
  const h = await harness(undefined, false, false, { projectConfig: p => (p === '/window-project' ? {} : null) });
  const opts = h.modelReport.options;
  assert.equal(opts.deviceIdentity, h.deviceIdentity.instance, 'the device identity the relay and run attribution use');
  assert.equal(opts.config.USER_DATA_ROOT, '/scratch');
  assert.deepEqual([...opts.getProjectPaths()], ['/project-a']);
  assert.equal(h.modelReport.listeners.length, 1, 'one registry listener');
  assert.equal(h.modelReport.starts, 0, 'nothing reported before the server listens');
  h.ready();
  assert.equal(h.modelReport.starts, 1);

  const before = h.modelReport.schedules;
  h.modelReport.listeners[0]('claude', { source: 'probe', models: [] });
  assert.equal(h.modelReport.schedules, before + 1, 'a resolved probe schedules a report');
  h.proc.emit('message', { type: 'project:config-changed', projectPath: '/window-project' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.modelReport.schedules, before + 2, 'a registered window project schedules a report');
  assert.deepEqual([...opts.getProjectPaths()], ['/project-a', '/window-project']);

  h.proc.emit('exit', 0);
  assert.equal(h.modelReport.stops, 1);
});

// (TPT9220) Run attribution and the board name the relay's device: ws-handlers.js gets the very
// instance the relay reads, whatever a project's remote-control setting.
test('ws-handlers gets the one device identity the relay uses, for every project', async () => {
  for (const projectConfig of [null, { REMOTE_CONTROL_ENABLED: true }]) {
    const h = await harness(undefined, false, false, { projectConfig });
    assert.equal(h.deviceIdentity.handedTo.length, 1);
    assert.equal(h.deviceIdentity.handedTo[0], h.deviceIdentity.instance);
  }
});

// (TPT9223) The lifecycle releases claims runs left open only through this machine's claim
// registry; the server's own entries go when it exits, since its runs end with it.
test('ws-handlers gets one claim registry, which the server clears on exit', async () => {
  const h = await harness();
  assert.equal(h.deviceClaims.created, 1);
  assert.equal(h.deviceIdentity.claimsHandedTo.length, 1);
  assert.equal(h.deviceIdentity.claimsHandedTo[0], h.deviceClaims.instance);
  assert.equal(h.deviceClaims.closes, 0);
  h.proc.emit('exit');
  assert.equal(h.deviceClaims.closes, 1);
});

test('completion sweep freezes task memory history even while terminal remains alive', async () => {
  const h = await harness();
  const s = { type: 'terminal', alive: true, taskId: 'TPT1', _terminalOutputSeen: true, onSessionExit() {} };
  h.sessions.set('TPT1', s);
  await h.timers.get(10000)(); // the completion sweep alone — no longer chained to the task-change poll
  assert.equal(s.alive, true);
  assert.equal(s._taskClosed, true);
  assert.equal(h.memory.ended.length, 1);
  assert.equal(h.memory.ended[0][0], s);
  assert.equal(h.memory.ended[0][1], 'completed');
});

// TPT610 — the task-change poll defaults to 30s and runs on its own interval, apart from
// the 10s completion sweep. win32 registers no 30s watchdog, so the 30000 slot is the poll's.
test('task-change poll defaults to a 30s interval separate from the 10s completion sweep', async () => {
  const h = await harness(undefined, false, false, { platform: 'win32', taskPollMs: '' });
  assert.ok(h.timers.has(30000));
  await assert.rejects(h.timers.get(30000)(), /poll failed/);
  await h.timers.get(10000)(); // completion sweep never calls the poll
  const bad = await harness(undefined, false, false, { platform: 'win32', taskPollMs: '50' });
  assert.ok(bad.timers.has(30000), 'a sub-second value falls back to the default');
  assert.equal(bad.timers.has(50), false);
});

// TPT673 — the idle per-project backend eviction sweep is registered on its own interval and
// a sweep with only the singleton in the registry evicts nothing and never throws.
test('bootstrap registers the idle backend eviction sweep', async () => {
  const { BACKEND_EVICT_SWEEP_MS } = require('./backend-eviction');
  const h = await harness('');
  assert.ok(h.timers.has(BACKEND_EVICT_SWEEP_MS));
  h.timers.get(BACKEND_EVICT_SWEEP_MS)();
});
