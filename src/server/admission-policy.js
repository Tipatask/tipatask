'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeDeviceSessionCap, DEVICE_SESSION_CAP_MAX } = require('./process-group');
const MiB = 1024 ** 2, GiB = 1024 ** 3;
const DEVICE_DIRECTORY = path.join(os.homedir(), '.tipatask');
const CODEX_UNKNOWN_DEFAULT_MIB = 2048;
// These are pilot safety floors, not a statement of hardware capacity. Projects
// cannot override this device file; the existing project session cap still applies.
const FIELDS = {
  mode: ['MODE', 'ramp', ['static', 'pressure', 'ramp']],
  ceiling: ['CEILING', null, 1, 32],
  rampStepMs: ['RAMP_STEP_MS', 60000, 60000, 3600000],
  rampCeiling: ['RAMP_CEILING', null, 1, 32],
  reserveMiB: ['RESERVE_MIB', 2048, 2048, 1048576],
  reserveFraction: ['RESERVE_FRACTION', 0.08, 0.08, 0.9],
  burstMiB: ['BURST_MIB', 512, 512, 1048576],
  ordinaryMiB: ['ORDINARY_MIB', 768, 768, 1048576],
  unknownMiB: ['UNKNOWN_MIB', 1024, 1024, 1048576],
  startIntervalMs: ['START_INTERVAL_MS', 3000, 3000, 3600000],
  recoveryMs: ['RECOVERY_MS', 30000, 30000, 3600000],
  recoveryExtraMiB: ['RECOVERY_EXTRA_MIB', 2048, 2048, 1048576],
  staleMs: ['STALE_MS', 15000, 1000, 15000],
  fallbackCap: ['FALLBACK_CAP', null, 1, 32],
  swapCloseMiB: ['SWAP_CLOSE_MIB', 512, 1, 512],
  swapReopenMiB: ['SWAP_REOPEN_MIB', 64, 1, 64],
};

function readDeviceConfig(directory = DEVICE_DIRECTORY) {
  const file = path.join(directory, 'admission.json');
  try {
    if (fs.statSync(file).size > 65536) throw Error('oversize');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!config || Array.isArray(config) || typeof config !== 'object') throw Error('invalid');
    return { config, status: 'ok', file };
  } catch (err) { return { config: {}, status: err.code === 'ENOENT' ? 'absent' : 'invalid', file }; }
}

function resolveAdmissionPolicy({ env = process.env, directory, hardware, read = readDeviceConfig } = {}) {
  const hw = hardware || { totalMemBytes: os.totalmem(), cores: os.availableParallelism?.() || os.cpus().length };
  const staticCap = computeDeviceSessionCap(hw);
  const stored = read(directory);
  const out = { staticCap, sources: {}, rejected: [], configStatus: stored.status, configFile: stored.file };
  for (const [field, [suffix, defaultValue, min, max]] of Object.entries(FIELDS)) {
    const key = `AGENT_ADMISSION_${suffix}`;
    const parse = raw => {
      if (Array.isArray(min)) return typeof raw === 'string' && min.includes(raw.trim().toLowerCase()) ? raw.trim().toLowerCase() : null;
      if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim()))) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n >= min && n <= max && (field === 'reserveFraction' || Number.isInteger(n)) ? n : null;
    };
    let value = null;
    for (const [source, raw] of [['env', env?.[key]], ['device-config', stored.config?.[key]]]) {
      if (raw === undefined) continue;
      const parsed = parse(raw);
      if (parsed === null) { out.rejected.push({ key, source }); continue; }
      value = parsed; out.sources[field] = source; break;
    }
    out[field] = value ?? defaultValue;
    out.sources[field] ||= 'default';
  }
  // Ramp steps from the static cap one slot at a time, by default up to eight slots above
  // it. Its ceiling is never below that cap (a lower value would make the ramp meaningless)
  // and never above the 32-slot device maximum; the static cap already carries the CPU
  // bound. CEILING itself stays a pressure-mode setting.
  out.rampCeiling = Math.max(staticCap, Math.min(out.rampCeiling ?? staticCap + 8, DEVICE_SESSION_CAP_MAX));
  // Opting into pressure alone keeps the static cap as its ceiling; only an explicit
  // CEILING moves it, in either direction. Every pressure start still has to fit memory.
  out.ceiling = out.mode === 'static' ? staticCap : out.mode === 'ramp' ? out.rampCeiling : out.ceiling ?? staticCap;
  out.fallbackCap = Math.min(out.fallbackCap ?? staticCap, staticCap, out.ceiling);
  out.unknownMiB = Math.max(out.unknownMiB, out.ordinaryMiB);
  out.codexUnknownMiB = out.sources.unknownMiB === 'default'
    ? Math.max(out.unknownMiB, CODEX_UNKNOWN_DEFAULT_MIB) : out.unknownMiB;
  out.swapReopenMiB = Math.min(out.swapReopenMiB, out.swapCloseMiB);
  out.fingerprint = JSON.stringify({ ...Object.fromEntries(Object.keys(FIELDS).map(key => [key, out[key]])),
    codexUnknownMiB: out.codexUnknownMiB, firstSlotVersion: 1, rampBudgetVersion: out.mode === 'ramp' ? 3 : undefined });
  return out;
}

// Classification is explicit local metadata, never a guess based on task prose.
// Old telemetry records have no admissionClass and cannot establish comparability.
function estimatePeak(policy, session, history = []) {
  const kind = session.admissionClass === 'ordinary' ? 'ordinary' : 'unknown';
  const unknownMiB = session.taskAgent === 'codex' ? policy.codexUnknownMiB : policy.unknownMiB;
  const floor = (kind === 'ordinary' ? policy.ordinaryMiB : unknownMiB) * MiB;
  const peaks = history.filter(r => r.completeLifetime && r.reason === 'completed'
    && r.provider === session.taskAgent && r.workload === 'terminal' && r.admissionClass === kind
    && Number.isSafeInteger(r.peakRssBytes) && r.peakRssBytes >= 0).map(r => r.peakRssBytes).sort((a, b) => a - b);
  return { bytes: peaks.length < 20 ? floor : Math.max(floor, Math.ceil(1.25 * peaks[Math.ceil(peaks.length * 0.95) - 1])),
    floorBytes: floor, histories: peaks.length, admissionClass: kind,
    source: session.admissionClassSource || 'default' };
}

function resolveWorkload(config, env = process.env) {
  const key = 'AGENT_ADMISSION_WORKLOAD_CLASS';
  for (const [source, raw] of [['env', env?.[key]], ['project-config', config?.[key]]]) {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (['ordinary', 'unknown', 'build-heavy'].includes(value)) return { admissionClass: value === 'ordinary' ? value : 'unknown', admissionClassSource: source };
  }
  return { admissionClass: 'unknown', admissionClassSource: 'default' };
}

// rampCap null means "at the static cap"; it is shared state, so a reset never
// stores an instance-local clamped number that another owner could inherit.
function initialPressureState() {
  return { alarm: null, normalSince: null, pressureNormalSince: null, samples: [], lastStartAt: null, rampCap: null };
}

// (TPT9190) An explicit project session cap (AGENT_LIMITS_MAX_CONCURRENT_SESSIONS) stands in
// for the hardware static cap on that project's own requests in static and ramp mode, up to
// the 32-slot device maximum. The opt-in pressure ceiling stays device-wide. 0 = none.
function projectCapFloor(policy, projectCap) {
  return policy?.mode !== 'pressure' && Number.isSafeInteger(projectCap) && projectCap > 0
    ? Math.min(projectCap, DEVICE_SESSION_CAP_MAX) : 0;
}

function freshHostSample(host, policy, now) {
  return host?.fresh && host.status === 'ok' && now >= host.sampledAt && now - host.sampledAt <= policy.staleMs;
}

function observePressure(state, telemetry, policy, now, verifiedProcesses) {
  const host = telemetry?.host;
  // Older owners could overwrite pressure with swap or headroom in the same sample.
  if (state.pressureNormalSince === undefined) {
    if (state.alarm && state.samples.some(sample => sample.pressure !== 'normal')) state.alarm = 'pressure';
    state.pressureNormalSince = null;
  }
  if (!verifiedProcesses) state.pressureNormalSince = null;
  if (!freshHostSample(host, policy, now)) {
    state.normalSince = null;
    state.pressureNormalSince = null;
    return { fresh: false, swapBytes: null };
  }
  const last = state.samples.at(-1);
  if (last && (host.sampledAt < last.at || (host.sampledAt === last.at && last.pressure !== 'normal' && host.pressure === 'normal'))) {
    // A peer's older normal reading cannot establish recovery. A still-fresh
    // warning interrupts any normal interval that includes its timestamp.
    if (host.pressure !== 'normal') {
      state.alarm = 'pressure';
      if (state.normalSince <= host.sampledAt) state.normalSince = null;
      if (state.pressureNormalSince <= host.sampledAt) state.pressureNormalSince = null;
    }
    return { fresh: false, swapBytes: null, pressure: host.pressure === 'normal' ? last.pressure : host.pressure };
  }
  if (!last || host.sampledAt > last.at) {
    if (last && host.sampledAt - last.at > policy.staleMs) state.pressureNormalSince = null;
    if (last && (host.sampledAt - last.at > policy.staleMs || host.swapOutBytes < last.swap || host.pageSizeBytes !== last.page)) {
      state.samples = []; state.normalSince = null;
    }
    state.samples.push({ at: host.sampledAt, swap: host.swapOutBytes, page: host.pageSizeBytes, pressure: host.pressure });
    // Keep the sample immediately BEFORE the minute boundary: conservative total,
    // never interpolate away a burst at either edge of the rolling minute.
    while (state.samples.length > 2 && state.samples[1].at <= host.sampledAt - 60000) state.samples.shift();
    state.samples = state.samples.slice(-128);
  } else if (host.pressure !== 'normal') {
    // Two owners can sample in the same millisecond. A normal peer reading at
    // this timestamp must never cancel the warning the other owner observed.
    last.pressure = host.pressure;
  }
  const first = state.samples[0];
  const growth = host.swapOutBytes - first.swap;
  const covered = host.sampledAt - first.at >= 60000;
  if (host.pressure !== 'normal') { state.alarm = 'pressure'; state.normalSince = null; }
  else if (state.normalSince === null) state.normalSince = host.sampledAt;
  if (growth >= policy.swapCloseMiB * MiB) {
    if (state.alarm !== 'pressure') state.alarm = 'swap';
    state.normalSince = null;
  }
  // Swap resets the shared quiet window. Track continuous normal pressure
  // independently so the first slot can recover while swap is still active.
  if (state.alarm === 'pressure' && host.pressure === 'normal' && verifiedProcesses) {
    state.pressureNormalSince ??= host.sampledAt;
  } else state.pressureNormalSince = null;
  return { fresh: true, swapBytes: covered ? growth : null, pressure: host.pressure };
}

function freshProcessSample(processes, policy, now) {
  return processes?.fresh && ['ok', 'partial'].includes(processes.status)
    && !processes.truncated && now >= processes.sampledAt && now - processes.sampledAt <= policy.staleMs;
}

function decideAdmission({ policy, state, telemetry, now, running, reservedBytes = 0, peakGapBytes = 0,
  rampBudget = null, estimateBytes, coordinated = true, projectBlocked = false, projectCap = null }) {
  const ramp = policy.mode === 'ramp';
  const processFresh = freshProcessSample(telemetry?.processes, policy, now);
  const observation = policy.mode !== 'static' || state.alarm
    ? observePressure(state, telemetry, policy, now, processFresh && coordinated) : { fresh: false, swapBytes: null };
  // The shared quiet window (ramp's step window, every mode's alarm recovery window) must
  // be coordinated with fresh process telemetry for its whole length, not just at the
  // moment it is checked: either one in doubt restarts it, as observePressure() already
  // does on stale host telemetry and non-normal pressure. This runs before the cap
  // checks, so a poll refused at the device or project cap restarts it too.
  if (!processFresh || !coordinated) state.normalSince = null;
  const dynamic = policy.mode === 'pressure' && observation.fresh && processFresh && coordinated;
  const host = telemetry?.host;
  const firstSlot = policy.mode !== 'static' && running === 0 && coordinated && processFresh
    && observation.fresh && host.pressure === 'normal';
  // Whole bytes, rounded up: a RAM fraction such as 8% of a power-of-two size is fractional.
  const reserve = Math.max(policy.reserveMiB * MiB, Math.ceil((host?.physicalBytes || 0) * policy.reserveFraction));
  const launch = reserve + policy.burstMiB * MiB + estimateBytes;
  const fullBudget = launch + peakGapBytes + reservedBytes;
  const measured = ramp && observation.fresh && processFresh && coordinated ? rampBudget : null;
  const rampStepRequiredBytes = launch + (measured?.launchBytes ?? 0) + policy.recoveryExtraMiB * MiB;
  const floor = projectCapFloor(policy, projectCap);
  const insideRampBase = ramp && running < Math.max(policy.staticCap, floor);
  const belowRampCeiling = ramp && (state.rampCap ?? policy.staticCap) < policy.rampCeiling;
  const useStepBudget = belowRampCeiling && !insideRampBase;
  const insideHardwareCap = ramp && running < policy.staticCap;
  const measuredBudget = measured ? launch + measured.launchBytes + measured.growthBytes : fullBudget;
  const pendingLaunchBytes = rampBudget?.launchBytes ?? reservedBytes;
  // A full minute with no swap-outs and normal host pressure supports one more
  // base launch. A reservation that the host sample has yet to cover still
  // needs its budget, so concurrent starts cannot all spend the same sample.
  const quietBase = insideHardwareCap && coordinated && processFresh && observation.pressure === 'normal'
    && observation.swapBytes === 0 && pendingLaunchBytes === 0;
  const baseBudget = quietBase ? 0 : launch + pendingLaunchBytes;
  const headroomRequired = useStepBudget ? rampStepRequiredBytes
    : insideHardwareCap ? baseBudget : Math.max(fullBudget, measuredBudget);
  const baseShortfall = insideHardwareCap && freshHostSample(host, policy, now) && host.reclaimableEstimateBytes < baseBudget;
  const recoveryRequired = quietBase || useStepBudget ? headroomRequired : headroomRequired + policy.recoveryExtraMiB * MiB;
  // Recovery and ramp steps share the quiet window, but a step always needs
  // its full launch budget and recovery margin, even below the hardware cap.
  const quietFor = (since, windowMs, requiredHeadroom = recoveryRequired) => observation.fresh && processFresh && coordinated && host.pressure === 'normal'
    && since !== null && host.sampledAt - since >= windowMs
    && observation.swapBytes !== null && observation.swapBytes < policy.swapReopenMiB * MiB
    && host.reclaimableEstimateBytes >= requiredHeadroom;
  const latchHeadroom = () => {
    if (observation.fresh && host.reclaimableEstimateBytes < headroomRequired) {
      // A budget dip restarts shared recovery without hiding an existing pressure or swap alarm.
      if (!state.alarm) state.alarm = 'headroom';
      state.normalSince = null;
    }
  };
  const recover = () => { if (state.alarm && quietFor(state.normalSince, policy.recoveryMs)) state.alarm = null; };
  if (ramp) {
    // Evaluate alarms and recovery even when the cap blocks a start. An alarm, stale
    // telemetry or coordination doubt resets the ramp and its quiet window.
    if (insideHardwareCap) {
      // A stricter budget or an older owner may have latched headroom. Base
      // starts use the current launch budget and no headroom recovery hold.
      if (state.alarm === 'headroom') state.alarm = null;
      if (baseShortfall) state.normalSince = null;
    } else latchHeadroom();
    recover();
    if (!observation.fresh || !processFresh || !coordinated || state.alarm || baseShortfall) state.rampCap = null;
    else if (quietFor(state.normalSince, policy.rampStepMs, rampStepRequiredBytes)) {
      state.rampCap = Math.min((state.rampCap ?? policy.staticCap) + 1, policy.rampCeiling);
      state.normalSince = host.sampledAt;
    }
  }
  // Keep non-ramp alarm tracking current even while a cap refuses starts: a
  // headroom dip restarts recovery, and a recovered alarm clears in diagnostics.
  // Static mode without an inherited alarm has no fresh observation to consult.
  if (!ramp) { latchHeadroom(); recover(); }
  const rampCap = Math.min(Math.max(state.rampCap ?? policy.staticCap, policy.staticCap), policy.rampCeiling);
  // Earliest time the next one-slot step can land if telemetry stays quiet: the shared
  // window start (a step resets it) plus one step. Null when no step is pending (at the
  // ceiling, alarm, stale host/process telemetry, coordination doubt). It can already be
  // past while the rolling-minute swap or the headroom margin still holds the step.
  const rampNextStepAt = ramp && rampCap < policy.rampCeiling && observation.fresh && processFresh && coordinated
    && !state.alarm && state.normalSince !== null ? state.normalSince + policy.rampStepMs : null;
  const deviceCap = dynamic ? policy.ceiling : ramp ? rampCap : policy.mode === 'static' ? policy.staticCap : policy.fallbackCap;
  // A project cap standing in for the static cap raises only this request's cap. The shared
  // ramp state above keeps stepping from the hardware cap, so no other project inherits it,
  // and its next step is no promise for a request already above it.
  const cap = Math.max(deviceCap, floor);
  const result = { allowed: false, reason: null, cap, deviceCap, mode: dynamic ? 'pressure' : ramp ? 'ramp' : 'static',
    fallback: policy.mode === 'pressure' && !dynamic, swapBytes: observation.swapBytes,
    hostPressure: observation.pressure ?? 'unknown',
    rampCap: ramp ? cap : null, rampCeiling: ramp ? Math.max(policy.rampCeiling, cap) : null,
    rampNextStepAt: cap > deviceCap ? null : rampNextStepAt,
    requiredBytes: headroomRequired, headroomBytes: host?.reclaimableEstimateBytes ?? null };
  const reject = reason => ({ ...result, reason });
  if (projectBlocked) return reject('project-cap');
  if (running >= cap) return reject('device-cap');
  if (policy.mode === 'static' && !state.alarm) return { ...result, allowed: true };
  if (firstSlot && host.reclaimableEstimateBytes < headroomRequired) return reject('headroom');
  const firstSlotRecovered = firstSlot && (state.alarm === 'swap' || (state.alarm === 'pressure'
    && state.pressureNormalSince !== null && host.sampledAt - state.pressureNormalSince >= policy.recoveryMs));
  if (state.alarm && !firstSlotRecovered) return reject(state.alarm);
  if (baseShortfall) return reject('headroom');
  // Base ramp slots skip spacing and can use the static count when host telemetry is unavailable.
  if (insideRampBase) return { ...result, allowed: true };
  if (dynamic && !firstSlot && observation.swapBytes === null) return reject('swap-history');
  if ((policy.mode === 'pressure' || ramp) && state.lastStartAt !== null && now - state.lastStartAt < policy.startIntervalMs) {
    result.retryAfterMs = policy.startIntervalMs - (now - state.lastStartAt); return reject('spacing');
  }
  return { ...result, allowed: true };
}

module.exports = { MiB, GiB, DEVICE_DIRECTORY, FIELDS, readDeviceConfig, resolveAdmissionPolicy,
  estimatePeak, resolveWorkload, initialPressureState, observePressure, projectCapFloor, freshProcessSample, decideAdmission };
