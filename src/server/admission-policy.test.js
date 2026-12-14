'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { GiB, MiB, resolveAdmissionPolicy, estimatePeak, initialPressureState, projectCapFloor, decideAdmission } = require('./admission-policy');
// A RAM-bound host keeps the slot arithmetic small: static cap 6 (8 GiB, 16 CPUs). Host
// telemetry below models a 48 GiB machine independently of it.
const hw = { totalMemBytes: 8 * GiB, cores: 16 };
const host16 = { totalMemBytes: 16 * GiB, cores: 8 }; // static cap 14
const host48 = { totalMemBytes: 48 * GiB, cores: 18 }; // static cap 32, the device maximum
const resolve = (config = {}, env = {}, hardware = hw) => resolveAdmissionPolicy({ env, hardware,
  read: () => ({ config, status: 'ok', file: '/scratch/admission.json' }) });
// Mechanics tests pin the thresholds their window and byte arithmetic is written against
// (five-minute ramp steps up to a ceiling of eight, ten-second spacing, a max(6 GiB, 12.5%)
// reserve, 1 GiB burst, 2 GiB ordinary and 4 GiB unknown estimates), so tuning a default
// never moves them. The defaults have tests of their own, through `resolve`.
const PINNED = { AGENT_ADMISSION_RAMP_STEP_MS: 300000, AGENT_ADMISSION_RAMP_CEILING: 8,
  AGENT_ADMISSION_START_INTERVAL_MS: 10000, AGENT_ADMISSION_RESERVE_MIB: 6144, AGENT_ADMISSION_RESERVE_FRACTION: 0.125,
  AGENT_ADMISSION_BURST_MIB: 1024, AGENT_ADMISSION_ORDINARY_MIB: 2048, AGENT_ADMISSION_UNKNOWN_MIB: 4096 };
const policy = (config = {}, env = {}, hardware = hw) => resolve({ ...PINNED, ...config }, env, hardware);
const pressure = (config = {}) => policy({ AGENT_ADMISSION_MODE: 'pressure', AGENT_ADMISSION_CEILING: 8, ...config });
const stat = (config = {}) => policy({ AGENT_ADMISSION_MODE: 'static', ...config });
function telemetry(at, changes = {}) {
  return { processes: { fresh: true, status: 'ok', sampledAt: at }, host: { status: 'ok', fresh: true, sampledAt: at, pressure: 'normal', physicalBytes: 48 * GiB,
    reclaimableEstimateBytes: 30 * GiB, swapOutBytes: 0, pageSizeBytes: 16384, ...changes } };
}
function harness(p = pressure()) {
  const state = initialPressureState();
  const run = (at, changes = {}, extra = {}) => decideAdmission({ policy: p, state, now: at,
    telemetry: telemetry(at, changes), running: 0, estimateBytes: 4 * GiB, ...extra });
  const warm = () => { for (let at = 0; at <= 60000; at += 5000) run(at); };
  return { state, run, warm };
}

test('static defaults stay hardware derived; pressure opt-in alone keeps the static cap, CEILING moves it either way', () => {
  const opted = (config = {}, hardware = host48) => resolve({ AGENT_ADMISSION_MODE: 'pressure', ...config }, {}, hardware);
  assert.equal(stat().mode, 'static'); assert.equal(stat().ceiling, 6);
  assert.equal(resolve({ AGENT_ADMISSION_MODE: 'static' }, {}, host48).ceiling, 32);
  assert.equal(opted().ceiling, 32); // opting in never lowers the static cap
  assert.equal(opted({}, hw).ceiling, 6);
  assert.equal(opted({}, host16).ceiling, 14);
  assert.equal(opted({}, { totalMemBytes: 32 * GiB, cores: 10 }).ceiling, 20);
  assert.equal(opted({ AGENT_ADMISSION_CEILING: 8 }).ceiling, 8); // an explicit pilot stage still can
  assert.equal(opted({ AGENT_ADMISSION_CEILING: 12 }).ceiling, 12);
  assert.equal(opted({ AGENT_ADMISSION_CEILING: 32 }, host16).ceiling, 32); // no CPU bound beyond the static cap's own
  assert.equal(opted({ AGENT_ADMISSION_CEILING: 24 }, hw).ceiling, 24);
  // The fallback never exceeds the selected ceiling or the static cap.
  assert.equal(opted({ AGENT_ADMISSION_CEILING: 8, AGENT_ADMISSION_FALLBACK_CAP: 32 }).fallbackCap, 8);
  assert.equal(opted({ AGENT_ADMISSION_FALLBACK_CAP: 32 }).fallbackCap, 32);
  assert.equal(pressure({ AGENT_ADMISSION_FALLBACK_CAP: 32 }).fallbackCap, 6);
  assert.equal(pressure({ AGENT_ADMISSION_FALLBACK_CAP: 2 }).fallbackCap, 2);
});

test('env wins per field; invalid controls fall through with sources and never weaken pilot floors', () => {
  const p = resolve({ AGENT_ADMISSION_MODE: 'pressure', AGENT_ADMISSION_CEILING: 12, AGENT_ADMISSION_RESERVE_MIB: 8192 },
    { AGENT_ADMISSION_MODE: 'garbage', AGENT_ADMISSION_CEILING: '8', AGENT_ADMISSION_RESERVE_MIB: '1',
      AGENT_ADMISSION_START_INTERVAL_MS: '1', AGENT_ADMISSION_STALE_MS: '60000' });
  assert.equal(p.mode, 'pressure'); assert.equal(p.ceiling, 8); assert.equal(p.reserveMiB, 8192);
  assert.equal(p.startIntervalMs, 3000); assert.equal(p.staleMs, 15000);
  assert.equal(p.sources.mode, 'device-config'); assert.equal(p.sources.ceiling, 'env');
  assert.equal(p.rejected.length, 4);
});

test('unknown/build-heavy floors and comparable complete lifetime p95 require twenty records', () => {
  const p = pressure();
  const session = { taskAgent: 'codex', admissionClass: 'ordinary' };
  const record = { provider: 'codex', workload: 'terminal', admissionClass: 'ordinary', completeLifetime: true,
    reason: 'completed', peakRssBytes: 3 * GiB };
  assert.equal(estimatePeak(p, session, Array(19).fill(record)).bytes, 2 * GiB);
  assert.equal(estimatePeak(p, session, Array(20).fill(record)).bytes, 3.75 * GiB);
  const short = Array(30).fill({ ...record, completeLifetime: false });
  assert.equal(estimatePeak(p, session, short).bytes, 2 * GiB);
  assert.equal(estimatePeak(p, { taskAgent: 'codex' }, Array(20).fill(record)).bytes, 4 * GiB);
  for (const changed of [{ provider: 'claude' }, { workload: 'objective' }, { admissionClass: undefined }, { reason: 'exited' }]) {
    assert.equal(estimatePeak(p, session, Array(20).fill({ ...record, ...changed })).histories, 0);
  }
  const outlier = [...Array(19).fill(record), { ...record, peakRssBytes: 40 * GiB }];
  assert.equal(estimatePeak(p, session, outlier).bytes, 3.75 * GiB);
});

test('unknown Codex runs default to a 2 GiB launch estimate and honor the configured floor', () => {
  const codex = { taskAgent: 'codex' };
  const defaults = resolve();
  assert.equal(estimatePeak(defaults, codex).bytes, 2 * GiB);
  assert.equal(estimatePeak(defaults, { ...codex, admissionClass: 'ordinary' }).bytes, 768 * MiB);
  assert.equal(estimatePeak(defaults, { taskAgent: 'claude' }).bytes, GiB);
  assert.equal(estimatePeak(resolve({ AGENT_ADMISSION_UNKNOWN_MIB: 1536 }), codex).bytes, 1536 * MiB);
  const explicit = resolve({}, { AGENT_ADMISSION_UNKNOWN_MIB: '1024' });
  assert.equal(estimatePeak(explicit, codex).bytes, GiB);
  assert.notEqual(explicit.fingerprint, defaults.fingerprint);
});

test('default ramp budgets the ninth Codex start against live headroom and reservations on a 48 GiB host', () => {
  const p = resolve({}, {}, host48);
  const estimateBytes = estimatePeak(p, { taskAgent: 'codex' }).bytes;
  const reserve = Math.ceil(48 * GiB * p.reserveFraction);
  const required = reserve + 512 * MiB + GiB + estimateBytes;
  const start = { running: 8, estimateBytes, reservedBytes: GiB, peakGapBytes: 2 * GiB };
  const low = harness(p);
  const refused = low.run(0, { reclaimableEstimateBytes: required - 1 }, start);
  assert.deepEqual([refused.allowed, refused.reason, refused.cap, refused.requiredBytes], [false, 'headroom', 32, required]);
  assert.equal(low.state.alarm, null);
  assert.equal(low.run(5000, { reclaimableEstimateBytes: required }, start).allowed, true);
  const pressured = harness(p);
  assert.equal(pressured.run(0, { pressure: 'critical' }, start).reason, 'pressure');
  assert.equal(pressured.run(5000, { fresh: false }, start).reason, 'pressure');
});

test('a low-headroom base slot needs a measured flat swap minute; warning, critical and swap growth hold it', () => {
  const p = resolve({}, {}, host48);
  const start = { running: 4, estimateBytes: estimatePeak(p, { taskAgent: 'codex' }).bytes };
  const host = { reclaimableEstimateBytes: Math.round(6.32 * GiB), swapOutBytes: 12 * GiB };
  for (const [change, reason] of [
    [{ pressure: 'warning' }, 'pressure'],
    [{ pressure: 'critical' }, 'pressure'],
    [{ swapOutBytes: host.swapOutBytes + 512 * MiB }, 'swap'],
    [{ swapOutBytes: host.swapOutBytes + 16384 }, 'headroom'],
  ]) {
    const h = harness(p);
    for (let at = 0; at < 60000; at += 5000) {
      assert.equal(h.run(at, host, start).reason, 'headroom');
    }
    assert.equal(h.run(60000, host, start).allowed, true);
    const changed = { ...host, ...change };
    assert.equal(h.run(65000, changed, start).reason, reason);
    const recovered = { ...changed, pressure: 'normal' };
    for (let at = 70000; at <= 165000; at += 5000) h.run(at, recovered, start);
    assert.equal(h.run(165000, recovered, start).allowed, true);
  }
});

test('only additional pressure-mode starts need a full swap window; allocated swap alone never blocks', () => {
  const h = harness();
  assert.equal(h.run(0, { swapOutBytes: 100 * GiB }).allowed, true);
  assert.equal(h.run(0, { swapOutBytes: 100 * GiB }, { running: 1 }).reason, 'swap-history');
  for (let at = 5000; at <= 60000; at += 5000) h.run(at, { swapOutBytes: 100 * GiB });
  assert.equal(h.run(60000, { swapOutBytes: 100 * GiB }, { running: 1 }).allowed, true);
});

test('project cap and device cap are independent; start spacing never admits a burst', () => {
  const h = harness(); h.warm();
  assert.equal(h.run(60000, {}, { projectBlocked: true }).reason, 'project-cap');
  assert.equal(h.run(60000, {}, { running: 8 }).reason, 'device-cap');
  h.state.lastStartAt = 60000;
  assert.equal(h.run(69999).reason, 'spacing');
  assert.equal(h.run(70000).allowed, true);
});

test('reserve, burst, peak gaps, pending reservations and estimated peak all consume projected headroom', () => {
  const h = harness(); h.warm();
  const result = h.run(60000, { reclaimableEstimateBytes: 14 * GiB }, { reservedBytes: 2 * GiB, peakGapBytes: 2 * GiB });
  assert.equal(result.requiredBytes, 15 * GiB);
  assert.equal(result.reason, 'headroom');
  assert.equal(h.state.alarm, 'headroom');
});

test('pressure alarm survives stale telemetry or coordination doubt and reopens only after continuous recovery plus hysteresis', () => {
  const h = harness(); h.warm();
  assert.equal(h.run(65000, { pressure: 'warning' }).reason, 'pressure');
  assert.equal(h.run(85000, { fresh: false, pressure: 'unknown' }).reason, 'pressure');
  for (let at = 90000; at <= 150000; at += 5000) h.run(at, { reclaimableEstimateBytes: 12 * GiB });
  assert.equal(h.state.alarm, 'pressure'); // threshold 11 + hysteresis 2
  assert.equal(h.run(155000, { reclaimableEstimateBytes: 13 * GiB }).allowed, true);
  assert.equal(h.state.alarm, null);
  // Stale process telemetry and coordination doubt hold the recovery window closed for as long as
  // they last, also on polls already refused at the fallback device cap: host telemetry is quiet
  // from 70 s, yet the alarm clears a full RECOVERY_MS after the gap (185 s), not at 155 s.
  const staleProcesses = at => ({ telemetry: { ...telemetry(at), processes: { fresh: false } } });
  for (const gap of [staleProcesses, () => ({ coordinated: false })]) {
    for (const running of [0, 6]) {
      const g = harness(); g.warm();
      assert.equal(g.run(65000, { pressure: 'warning' }).reason, 'pressure');
      for (let at = 70000; at <= 150000; at += 5000) assert.equal(g.run(at, {}, { ...gap(at), running }).allowed, false);
      assert.deepEqual([g.state.alarm, g.state.normalSince], ['pressure', null]);
      for (let at = 155000; at < 185000; at += 5000) assert.equal(g.run(at).reason, 'pressure', `running ${running} at ${at}`);
      assert.equal(g.run(185000).allowed, true);
      assert.equal(g.state.alarm, null);
    }
  }
});

test('pressure headroom dip at the device cap restarts a latched alarm recovery window', () => {
  const h = harness(); h.warm();
  assert.equal(h.run(65000, { pressure: 'warning' }).reason, 'pressure');
  for (let at = 70000; at <= 85000; at += 5000) {
    assert.equal(h.run(at, {}, { running: 8 }).reason, 'device-cap');
  }
  assert.equal(h.state.normalSince, 70000); // recovery would otherwise finish at 100 s
  assert.equal(h.run(90000, { reclaimableEstimateBytes: 11 * GiB - 1 }, { running: 8 }).reason, 'device-cap');
  assert.deepEqual([h.state.alarm, h.state.normalSince], ['pressure', null]);
  for (let at = 95000; at <= 120000; at += 5000) {
    assert.equal(h.run(at, {}, { running: 8 }).reason, 'device-cap');
    assert.equal(h.state.alarm, 'pressure');
  }
  assert.equal(h.state.normalSince, 95000);
  assert.equal(h.run(124999, {}, { running: 7 }).reason, 'pressure');
  assert.equal(h.run(125000, {}, { running: 7 }).allowed, true);
  assert.equal(h.state.alarm, null);
});

test('pressure alarm recovers at the cap while cap reasons retain priority', () => {
  for (const [extra, reason] of [[{ running: 8 }, 'device-cap'], [{ running: 8, projectBlocked: true }, 'project-cap']]) {
    const h = harness(); h.warm();
    assert.equal(h.run(65000, { pressure: 'warning' }, extra).reason, reason);
    assert.equal(h.state.alarm, 'pressure');
    for (let at = 70000; at < 100000; at += 5000) {
      assert.equal(h.run(at, {}, extra).reason, reason);
      assert.equal(h.state.alarm, 'pressure');
    }
    const recovered = h.run(100000, {}, extra);
    assert.equal(recovered.allowed, false);
    assert.equal(recovered.reason, reason);
    assert.equal(recovered.cap, 8);
    assert.equal(h.state.alarm, null);
    assert.equal(h.run(100000, {}, { running: 7 }).allowed, true);
    assert.equal(h.run(105000, { reclaimableEstimateBytes: 11 * GiB - 1 }, extra).reason, reason);
    assert.deepEqual([h.state.alarm, h.state.normalSince], ['headroom', null]);
  }
});

test('static mode recovers an inherited alarm at its cap and then ignores memory', () => {
  const h = harness(); h.warm();
  h.run(65000, { pressure: 'warning' });
  for (let at = 70000; at < 100000; at += 5000) {
    assert.equal(h.run(at, {}, { policy: stat(), running: 6 }).reason, 'device-cap');
    assert.equal(h.state.alarm, 'pressure');
  }
  assert.equal(h.run(100000, {}, { policy: stat(), running: 6 }).reason, 'device-cap');
  assert.equal(h.state.alarm, null);
  assert.equal(h.run(105000, { pressure: 'critical', reclaimableEstimateBytes: 0 }, { policy: stat(), running: 6 }).reason, 'device-cap');
  assert.equal(h.state.alarm, null);
  assert.equal(h.run(105000, { pressure: 'critical', reclaimableEstimateBytes: 0 }, { policy: stat(), running: 5 }).allowed, true);
});

test('first slot fits during a swap burst; additional starts still need full shared recovery', () => {
  for (const p of [pressure(), policy()]) {
    const h = harness(p);
    h.run(0);
    const burst = { swapOutBytes: 512 * MiB, reclaimableEstimateBytes: 11 * GiB };
    const first = h.run(5000, burst);
    assert.deepEqual([first.allowed, first.swapBytes, h.state.alarm], [true, null, 'swap']);
    assert.equal(h.run(5000, burst, { running: 1 }).reason, 'swap');
    assert.equal(h.run(5000, burst, { coordinated: false }).allowed, false);
    assert.equal(h.run(5000, { ...burst, reclaimableEstimateBytes: 11 * GiB - 1 }).reason, 'headroom');
    assert.equal(h.run(5000, { ...burst, fresh: false }).allowed, false);
    assert.equal(h.run(10000, { swapOutBytes: 0 }, { running: 1 }).reason, 'swap');
    for (let at = 15000; at < 70000; at += 5000) assert.equal(h.run(at, {}, { running: 1 }).allowed, false);
    assert.equal(h.run(70000, {}, { running: 1 }).allowed, true);
  }
});

test('warning and critical outrank concurrent swap and headroom; first-slot recovery uses fresh pressure and the immediate budget', () => {
  for (const p of [policy(), pressure()]) for (const level of ['warning', 'critical']) {
    const h = harness(p);
    h.run(0);
    const normal = { swapOutBytes: GiB, reclaimableEstimateBytes: 11 * GiB };
    const lowBytes = 11 * GiB - 1;
    assert.equal(h.run(5000, { ...normal, reclaimableEstimateBytes: lowBytes, pressure: level }).reason, 'pressure');
    assert.equal(h.run(5000, normal).allowed, false, 'conflicting normal sample at the alarm timestamp');
    for (let at = 10000; at <= 30000; at += 5000) assert.equal(h.run(at, normal).allowed, false);
    assert.equal(h.run(35000, { ...normal, sampledAt: 10000 }).allowed, false, 'stale sample restarts recovery');
    // Keep swap active so the first ticket is using its early recovery rule.
    normal.swapOutBytes += 128 * MiB;
    for (let at = 40000; at < 70000; at += 5000) assert.equal(h.run(at, normal).allowed, false);
    assert.equal(h.run(70000, { ...normal, reclaimableEstimateBytes: lowBytes }).reason, 'headroom');
    assert.equal(h.run(70001, normal).allowed, true);
    assert.equal(h.run(70001, normal, { running: 1 }).allowed, false);
    assert.equal(h.state.alarm, 'pressure');
  }
});

test('swap recovery is strict below 64 MiB, pressure recovery is at least thirty seconds', () => {
  const h = harness(); h.warm();
  h.run(65000, { pressure: 'critical' });
  for (let at = 70000; at <= 90000; at += 5000) assert.equal(h.run(at).allowed, false);
  assert.equal(h.run(95000, { swapOutBytes: 64 * MiB }).allowed, false);
  for (let at = 100000; at <= 155000; at += 5000) h.run(at, { swapOutBytes: 64 * MiB });
  assert.equal(h.run(155000, { swapOutBytes: 64 * MiB }).allowed, true);
});

test('stale/unavailable/unsupported telemetry uses static fallback; legacy static ignores memory', () => {
  for (const status of ['unavailable', 'unsupported', 'stale']) {
    const h = harness();
    assert.equal(h.run(0, { fresh: false, status }, { running: 5 }).allowed, true);
    assert.equal(h.run(0, { fresh: false, status }, { running: 6 }).allowed, false);
  }
  const h = harness(stat());
  assert.equal(h.run(0, { pressure: 'critical', reclaimableEstimateBytes: 0 }, { running: 5 }).allowed, true);
  assert.equal(h.state.alarm, null);
});

test('live mode change never erases an alarm; no coordination means no dynamic expansion', () => {
  const h = harness(); h.warm(); h.run(65000, { pressure: 'critical' });
  assert.equal(h.run(65000, { fresh: false }, { policy: stat() }).allowed, false);
  const other = harness(); other.warm();
  assert.equal(other.run(60000, {}, { running: 6, coordinated: false }).allowed, false);
  assert.equal(other.run(60000, {}, { running: 5, coordinated: false }).allowed, true);
});

test('older peer samples cannot clear or backdate a newer pressure alarm', () => {
  const h = harness(); h.warm();
  h.run(65000, { pressure: 'critical' });
  assert.equal(h.run(65000, { sampledAt: 60000 }).allowed, false);
  assert.equal(h.state.normalSince, null);
});

test('an older but fresh critical peer sample blocks the first start even after another owner sampled normal', () => {
  const h = harness(policy());
  h.run(10000);
  const alert = h.run(11000, { sampledAt: 9000, pressure: 'critical' });
  assert.deepEqual([alert.reason, alert.hostPressure], ['pressure', 'critical']);
  assert.equal(h.run(15000).allowed, false);
  assert.equal(h.state.pressureNormalSince, 15000);
});

test('legacy swap latch that masked a warning requires fresh pressure recovery', () => {
  const h = harness(policy());
  delete h.state.pressureNormalSince;
  h.state.alarm = 'swap';
  h.state.samples = [{ at: 0, swap: 0, page: 16384, pressure: 'warning' }];
  const burst = { swapOutBytes: GiB };
  for (let at = 5000; at < 35000; at += 5000) assert.equal(h.run(at, burst).reason, 'pressure');
  assert.equal(h.run(35000, burst).allowed, true);
  assert.equal(h.run(35000, burst, { running: 1 }).allowed, false);
});

test('freshness of host alone cannot enable expansion when process telemetry is unavailable', () => {
  const h = harness(); h.warm();
  for (const processes of [{ fresh: false }, { fresh: true, sampledAt: 60000, status: 'unknown' },
    { fresh: true, sampledAt: 60000, status: 'ok', truncated: true }]) {
    assert.equal(h.run(60000, {}, { telemetry: { ...telemetry(60000), processes }, running: 6 }).allowed, false);
  }
});

test('workload classification validates env precedence and preserves unknown/build-heavy floor', () => {
  const { resolveWorkload } = require('./admission-policy');
  const config = { AGENT_ADMISSION_WORKLOAD_CLASS: 'ordinary' };
  assert.equal(resolveWorkload(config, { AGENT_ADMISSION_WORKLOAD_CLASS: 'wrong' }).admissionClass, 'ordinary');
  assert.equal(resolveWorkload(config, { AGENT_ADMISSION_WORKLOAD_CLASS: 'build-heavy' }).admissionClass, 'unknown');
  assert.equal(resolveWorkload({}, {}).admissionClassSource, 'default');
});

test('ramp is the default: one-minute steps up to eight slots above static, at most 32 with no CPU bound, never below static, both keys fingerprinted', () => {
  const p = resolve();
  assert.equal(p.mode, 'ramp'); assert.equal(p.rampStepMs, 60000); assert.equal(p.rampCeiling, 14); assert.equal(p.ceiling, 14);
  assert.equal(p.fallbackCap, 6);
  assert.equal(resolve({}, {}, { totalMemBytes: 8 * GiB, cores: 8 }).rampCeiling, 14); // static 6
  assert.equal(resolve({}, {}, host16).rampCeiling, 22); // static 14
  assert.equal(resolve({}, {}, { totalMemBytes: 32 * GiB, cores: 10 }).rampCeiling, 28); // static 20, above ten CPUs
  assert.equal(resolve({}, {}, { totalMemBytes: 48 * GiB, cores: 12 }).rampCeiling, 32); // static 24
  assert.equal(resolve({}, {}, { totalMemBytes: 256 * GiB, cores: 8 }).rampCeiling, 24); // static 16
  assert.equal(resolve({}, {}, host48).rampCeiling, 32); // already at the static 32: never steps
  assert.equal(resolve({}, { AGENT_ADMISSION_RAMP_CEILING: '32' }).rampCeiling, 32);
  assert.equal(resolve({ AGENT_ADMISSION_RAMP_CEILING: 2 }).rampCeiling, 6);
  assert.equal(resolve({ AGENT_ADMISSION_RAMP_CEILING: 7, AGENT_ADMISSION_RAMP_STEP_MS: 120000 }).fingerprint,
    resolve({}, { AGENT_ADMISSION_RAMP_CEILING: '7', AGENT_ADMISSION_RAMP_STEP_MS: '120000' }).fingerprint);
  assert.notEqual(resolve({ AGENT_ADMISSION_RAMP_STEP_MS: 120000 }).fingerprint, p.fingerprint);
  const rejected = resolve({ AGENT_ADMISSION_RAMP_STEP_MS: 1000 }, { AGENT_ADMISSION_RAMP_CEILING: '0', AGENT_ADMISSION_MODE: 'burst' });
  assert.equal(rejected.rampStepMs, 60000); assert.equal(rejected.rampCeiling, 14); assert.equal(rejected.mode, 'ramp');
  assert.deepEqual(rejected.rejected.map(r => r.key).sort(),
    ['AGENT_ADMISSION_MODE', 'AGENT_ADMISSION_RAMP_CEILING', 'AGENT_ADMISSION_RAMP_STEP_MS']);
  assert.equal(stat({ AGENT_ADMISSION_RAMP_CEILING: 12 }).ceiling, 6);
  assert.equal(pressure({ AGENT_ADMISSION_RAMP_CEILING: 12 }).ceiling, 8);
  for (const key of ['"rampStepMs":60000', '"rampCeiling":14', '"mode":"ramp"']) assert.ok(p.fingerprint.includes(key), key);
});

test('default memory budget: max(2 GiB, 8% RAM) reserve, 512 MiB burst and three-second spacing', () => {
  const p = resolve();
  const values = q => [q.reserveMiB, q.reserveFraction, q.burstMiB, q.ordinaryMiB, q.unknownMiB, q.startIntervalMs, q.rampStepMs, q.recoveryExtraMiB];
  assert.deepEqual(values(p), [2048, 0.08, 512, 768, 1024, 3000, 60000, 2048]);
  // Each default is also its floor: anything lower falls through to it, while larger values,
  // the thresholds the mechanics tests pin included, are accepted as configured.
  const low = resolve({}, { AGENT_ADMISSION_RESERVE_MIB: '2047', AGENT_ADMISSION_RESERVE_FRACTION: '0.07',
    AGENT_ADMISSION_BURST_MIB: '511', AGENT_ADMISSION_ORDINARY_MIB: '767', AGENT_ADMISSION_UNKNOWN_MIB: '1023',
    AGENT_ADMISSION_START_INTERVAL_MS: '2999', AGENT_ADMISSION_RAMP_STEP_MS: '59999' });
  assert.equal(low.rejected.length, 7);
  assert.deepEqual(values(low), values(p));
  assert.deepEqual(values(policy()), [6144, 0.125, 1024, 2048, 4096, 10000, 300000, 2048]);
  assert.deepEqual(policy().rejected, []);
  // The reserve is the larger of 2 GiB and 8% of physical RAM, in whole bytes.
  const required = physicalBytes => decideAdmission({ policy: resolve({ AGENT_ADMISSION_MODE: 'pressure' }),
    state: initialPressureState(), now: 0, telemetry: telemetry(0, { physicalBytes }), running: 0, estimateBytes: GiB }).requiredBytes;
  assert.equal(required(16 * GiB), 2 * GiB + 512 * MiB + GiB); // 8% would be 1.28 GiB
  assert.equal(required(48 * GiB), Math.ceil(48 * GiB * 0.08) + 512 * MiB + GiB); // 3.84 GiB
  assert.ok(Number.isSafeInteger(required(48 * GiB)));
});

// Quiet sampling: host telemetry every five seconds from `from` up to and including `to`.
const quiet = (h, from, to, changes = {}) => { for (let at = from; at <= to; at += 5000) h.run(at, changes); };

test('ramp 6→7→8 needs two full quiet windows, stops at the ceiling and spaces starts above the floor', () => {
  const h = harness(policy()); h.warm();
  assert.equal(h.run(60000).mode, 'ramp');
  assert.equal(h.run(60000, {}, { running: 5 }).allowed, true);
  assert.equal(h.run(60000, {}, { running: 6 }).reason, 'device-cap');
  quiet(h, 65000, 295000);
  assert.equal(h.run(295000, {}, { running: 6 }).reason, 'device-cap'); // 295 s since normalSince=0
  const stepped = h.run(300000, {}, { running: 6 });
  assert.equal(stepped.allowed, true); assert.equal(stepped.cap, 7); assert.equal(stepped.rampCap, 7);
  assert.equal(h.state.rampCap, 7); assert.equal(h.state.normalSince, 300000);
  assert.equal(h.run(300000, {}, { running: 7 }).reason, 'device-cap');
  quiet(h, 305000, 595000);
  assert.equal(h.state.rampCap, 7);
  quiet(h, 600000, 600000);
  assert.equal(h.state.rampCap, 8);
  assert.equal(h.run(600000, {}, { running: 7 }).allowed, true);
  assert.equal(h.run(600000, {}, { running: 8 }).reason, 'device-cap');
  quiet(h, 605000, 1200000);
  assert.equal(h.state.rampCap, 8); assert.equal(h.run(1200000, {}, { running: 8 }).cap, 8);
  h.state.lastStartAt = 1200000;
  assert.equal(h.run(1205000, {}, { running: 7 }).reason, 'spacing');
  assert.equal(h.run(1205000, {}, { running: 5 }).allowed, true);
  assert.equal(h.run(1210000, {}, { running: 7 }).allowed, true);
});

test('ramp steps 6→7→8 with six unknown reservations and peak gaps, retaining the full device-cap budget', () => {
  const p = policy(), h = harness(p);
  const estimateBytes = estimatePeak(p, { taskAgent: 'codex' }).bytes;
  const extra = { running: 6, estimateBytes, reservedBytes: 6 * estimateBytes, peakGapBytes: 2 * GiB };
  const stages = [];
  for (let at = 0; at <= 2 * p.rampStepMs; at += 5000) {
    const result = h.run(at, { reclaimableEstimateBytes: 20 * GiB }, extra);
    assert.equal(h.state.alarm, null);
    assert.equal(result.requiredBytes, 13 * GiB);
    assert.equal(result.headroomBytes, 20 * GiB);
    if (stages.at(-1) !== result.cap) stages.push(result.cap);
    assert.equal(result.cap, at < p.rampStepMs ? 6 : at < 2 * p.rampStepMs ? 7 : 8);
    assert.equal(result.allowed, at >= p.rampStepMs);
  }
  assert.deepEqual(stages, [6, 7, 8]);
  // Once at the ceiling the full budget applies again.
  assert.equal(h.run(605000, { reclaimableEstimateBytes: 20 * GiB }, extra).reason, 'device-cap');
  assert.equal(h.state.alarm, 'headroom');
  assert.equal(h.state.rampCap, null);
});

test('ramp latches when the next session plus recovery margin does not fit and clears after recoveryMs', () => {
  for (const headroomBytes of [11 * GiB - 1, 13 * GiB - 1]) {
    const p = policy(), h = harness(p); h.warm();
    const extra = { running: 6, reservedBytes: 24 * GiB };
    assert.equal(h.run(65000, { reclaimableEstimateBytes: headroomBytes }, extra).reason, 'device-cap');
    assert.deepEqual([h.state.alarm, h.state.rampCap, h.state.normalSince], ['headroom', null, null]);
    // Recovery uses the one-session threshold too.
    const recoveredHeadroom = { reclaimableEstimateBytes: 13 * GiB };
    for (let at = 70000; at < 70000 + p.recoveryMs; at += 5000) {
      h.run(at, recoveredHeadroom, extra);
      assert.equal(h.state.alarm, 'headroom');
    }
    const recovered = h.run(70000 + p.recoveryMs, recoveredHeadroom, extra);
    assert.equal(recovered.reason, 'device-cap');
    assert.equal(recovered.requiredBytes, 13 * GiB);
    assert.equal(h.state.alarm, null);
    assert.equal(recovered.rampNextStepAt, 70000 + p.rampStepMs);
  }
});

test('ramp swap burst drops straight back to the static cap and re-earns a slot only after a fresh window', () => {
  const h = harness(policy()); h.warm(); quiet(h, 65000, 300000);
  assert.equal(h.state.rampCap, 7);
  assert.equal(h.run(305000, { swapOutBytes: 512 * MiB }, { running: 6 }).reason, 'device-cap');
  assert.equal(h.state.alarm, 'swap'); assert.equal(h.state.rampCap, null);
  assert.equal(h.run(305000, { swapOutBytes: 512 * MiB }, { running: 5 }).reason, 'swap');
  // Swap counter stays flat afterwards: the burst leaves the rolling minute at 365 s,
  // recovery then needs thirty quiet seconds, and the ramp a full step window.
  quiet(h, 310000, 400000, { swapOutBytes: 512 * MiB });
  assert.equal(h.state.alarm, null); assert.equal(h.state.rampCap, null);
  assert.equal(h.run(400000, { swapOutBytes: 512 * MiB }, { running: 6 }).reason, 'device-cap');
  quiet(h, 405000, 700000, { swapOutBytes: 512 * MiB });
  assert.equal(h.state.rampCap, 7);
});

test('ramp never raises on stale host or process telemetry or without coordination, drops an earned slot and re-earns it only after a fresh window', () => {
  const stale = harness(policy());
  for (let at = 0; at <= 600000; at += 5000) stale.run(at, { fresh: false, status: 'stale' });
  assert.equal(stale.state.rampCap, null); assert.equal(stale.run(600000, {}, { running: 6 }).reason, 'device-cap');
  const proc = harness(policy());
  for (let at = 0; at <= 600000; at += 5000) {
    proc.run(at, {}, { telemetry: { ...telemetry(at), processes: { fresh: false } } });
  }
  assert.equal(proc.state.rampCap, null);
  // Stale process telemetry holds the window closed, not just the step: once it is fresh
  // again (605 s) the window reopens there and the slot returns at 905 s, not at once.
  assert.equal(proc.state.normalSince, null);
  const procBack = proc.run(605000, {}, { running: 6 });
  assert.equal(procBack.reason, 'device-cap'); assert.equal(procBack.rampNextStepAt, 905000);
  quiet(proc, 610000, 900000);
  assert.equal(proc.state.rampCap, null);
  assert.equal(proc.run(905000, {}, { running: 6 }).cap, 7);
  const h = harness(policy()); h.warm(); quiet(h, 65000, 300000);
  assert.equal(h.state.rampCap, 7);
  assert.equal(h.run(305000, {}, { running: 6, coordinated: false }).reason, 'device-cap');
  assert.equal(h.state.rampCap, null); assert.equal(h.state.normalSince, null);
  assert.equal(h.run(310000, { fresh: false, status: 'unavailable' }, { running: 5 }).allowed, true);
  assert.equal(h.run(310000, { fresh: false, status: 'unavailable' }, { running: 6 }).reason, 'device-cap');
  // Coordination doubt alone (host telemetry fresh throughout) restarts the window the same
  // way: the step the old window would have landed at 600 s waits until 610 s.
  const d = harness(policy()); d.warm(); quiet(d, 65000, 300000);
  assert.equal(d.state.rampCap, 7); assert.equal(d.state.normalSince, 300000);
  d.run(305000, {}, { coordinated: false });
  assert.deepEqual([d.state.rampCap, d.state.normalSince], [null, null]);
  const back = d.run(310000, {}, { running: 6 });
  assert.equal(back.reason, 'device-cap'); assert.equal(back.rampNextStepAt, 610000);
  quiet(d, 315000, 605000);
  assert.equal(d.state.rampCap, null);
  assert.equal(d.run(610000, {}, { running: 6 }).cap, 7);
});

test('ramp floor honors alarms until memory recovers', () => {
  const h = harness(policy()); h.warm(); quiet(h, 65000, 300000);
  assert.equal(h.run(305000, { pressure: 'critical' }, { running: 6 }).reason, 'device-cap');
  assert.equal(h.state.alarm, 'pressure'); assert.equal(h.state.rampCap, null);
  assert.equal(h.run(310000, { pressure: 'critical' }, { running: 5 }).reason, 'pressure');
  for (let at = 315000; at < 345000; at += 5000) assert.equal(h.run(at, {}, { running: 5 }).reason, 'pressure');
  assert.equal(h.run(345000, {}, { running: 5 }).allowed, true);
  assert.equal(h.state.alarm, null);
});

test('ramp decisions report the ceiling and the next step time; null when no step is pending or outside ramp', () => {
  const h = harness(policy()); h.warm();
  const first = h.run(60000, {}, { running: 6 });
  assert.equal(first.rampCeiling, 8); assert.equal(first.rampNextStepAt, 300000); // window opened at normalSince=0
  quiet(h, 65000, 300000);
  const stepped = h.run(300000, {}, { running: 7 });
  assert.equal(stepped.rampCap, 7); assert.equal(stepped.rampNextStepAt, 600000); // the step restarted the window
  quiet(h, 305000, 600000);
  const top = h.run(600000, {}, { running: 8 });
  assert.equal(top.rampCap, 8); assert.equal(top.rampCeiling, 8); assert.equal(top.rampNextStepAt, null); // at the ceiling
  const blocked = (changes = {}, extra = {}) => { const b = harness(policy()); b.warm(); return b.run(65000, changes, { running: 6, ...extra }); };
  assert.equal(blocked().rampNextStepAt, 300000);
  assert.equal(blocked({ fresh: false, status: 'stale' }).rampNextStepAt, null);
  assert.equal(blocked({}, { telemetry: { ...telemetry(65000), processes: { fresh: false } } }).rampNextStepAt, null);
  assert.equal(blocked({}, { coordinated: false }).rampNextStepAt, null);
  assert.equal(blocked({ pressure: 'warning' }).rampNextStepAt, null);
  // Headroom short of the one-session threshold latches an alarm, hiding the next step.
  const tight = harness(policy()); tight.warm();
  for (let at = 65000; at <= 400000; at += 5000) {
    tight.run(at, { reclaimableEstimateBytes: 13 * GiB - 1 }, { running: 6 });
  }
  assert.equal(tight.state.alarm, 'headroom');
  assert.equal(tight.run(400000, { reclaimableEstimateBytes: 13 * GiB - 1 }, { running: 6 }).rampNextStepAt, null);
  for (const p of [stat(), pressure()]) {
    const other = harness(p); other.warm();
    const decision = other.run(65000);
    assert.deepEqual([decision.rampCap, decision.rampCeiling, decision.rampNextStepAt], [null, null, null]);
  }
});

// ── Default ramp on a quiet 16 GiB host ──

test('default ramp on a quiet 16 GiB host steps past the static cap one slot a minute to eight above it; a warning sample resets it', () => {
  const p = resolve({}, {}, host16);
  assert.deepEqual([p.staticCap, p.rampCeiling, p.rampStepMs, p.startIntervalMs], [14, 22, 60000, 3000]);
  // 6 of 16 GiB reclaimable covers one more unknown session: 2 GiB reserve + 512 MiB burst
  // + 1 GiB estimate + 2 GiB recovery margin = 5.5 GiB.
  const quiet16 = { physicalBytes: 16 * GiB, reclaimableEstimateBytes: 6 * GiB };
  const estimateBytes = estimatePeak(p, { taskAgent: 'claude' }).bytes;
  assert.equal(estimateBytes, GiB);
  const h = harness(p);
  const run = (at, changes = {}, extra = {}) => h.run(at, { ...quiet16, ...changes }, { running: 14, estimateBytes, ...extra });
  const caps = [], nextSteps = [];
  for (let at = 0; at <= 600000; at += 5000) {
    const d = run(at);
    assert.equal(h.state.alarm, null, `alarm at ${at}`);
    assert.equal(d.allowed, d.cap > 14, `allowed at ${at}`);
    if (caps.at(-1) !== d.cap) { caps.push(d.cap); nextSteps.push(d.rampNextStepAt); }
  }
  assert.deepEqual(caps, [14, 15, 16, 17, 18, 19, 20, 21, 22]);
  assert.deepEqual(nextSteps, [...Array.from({ length: 8 }, (_, n) => (n + 1) * 60000), null]); // null at the ceiling
  // At the ceiling the full budget applies: 2 GiB reserve + 512 MiB burst + 1 GiB estimate.
  assert.equal(run(600000, {}, { running: 22 }).requiredBytes, 3.5 * GiB);
  // A warning sample drops straight back to the static cap and closes starts within it.
  const warned = run(605000, { pressure: 'warning' });
  assert.deepEqual([warned.reason, warned.cap, warned.rampNextStepAt], ['device-cap', 14, null]);
  assert.deepEqual([h.state.alarm, h.state.rampCap, h.state.normalSince], ['pressure', null, null]);
  assert.equal(run(605000, { pressure: 'warning' }, { running: 13 }).reason, 'pressure');
  // Normal again from 610 s: the alarm clears after thirty quiet seconds, the slot returns a
  // full minute after the window reopened, and starts above the floor are three seconds apart.
  for (let at = 610000; at < 670000; at += 5000) assert.equal(run(at).cap, 14, `cap at ${at}`);
  assert.equal(h.state.alarm, null);
  assert.equal(run(670000).cap, 15);
  h.state.lastStartAt = 670000;
  assert.equal(run(672000).reason, 'spacing');
  assert.equal(run(673000).allowed, true);
  // The thresholds the mechanics tests pin (13 GiB for one more 4 GiB unknown session) latch a
  // headroom alarm on the same quiet host, which then never leaves the static cap.
  const pinned = harness(policy({ AGENT_ADMISSION_RAMP_STEP_MS: 60000, AGENT_ADMISSION_RAMP_CEILING: 22 }, {}, host16));
  for (let at = 0; at <= 600000; at += 5000) assert.equal(pinned.run(at, quiet16, { running: 14 }).cap, 14);
  assert.equal(pinned.state.alarm, 'headroom');
});

// ── Explicit project cap above the static cap (TPT9190) ──

test('an explicit project cap stands in for the static cap in static and ramp mode, never in pressure', () => {
  assert.equal(projectCapFloor(stat(), 20), 20);
  assert.equal(projectCapFloor(policy(), 50), 32);
  assert.equal(projectCapFloor(pressure(), 20), 0);
  for (const bad of [null, undefined, 0, -1, 1.5, '20', NaN]) assert.equal(projectCapFloor(policy(), bad), 0);
  const s = harness(policy({ AGENT_ADMISSION_MODE: 'static' }, {}, host16));
  assert.equal(s.run(0, {}, { running: 14 }).reason, 'device-cap');
  for (let running = 14; running < 20; running++) {
    const d = s.run(0, {}, { running, projectCap: 20 });
    assert.equal(d.allowed, true); assert.deepEqual([d.cap, d.deviceCap], [20, 14]);
  }
  assert.equal(s.run(0, {}, { running: 20, projectCap: 20 }).reason, 'device-cap');
  assert.equal(s.run(0, {}, { running: 1, projectCap: 50 }).cap, 32);
  const lower = s.run(0, {}, { running: 13, projectCap: 2 }); // a lower cap never lowers the device cap
  assert.deepEqual([lower.allowed, lower.cap], [true, 14]);
  assert.equal(s.run(0, {}, { running: 3, projectCap: 20, projectBlocked: true }).reason, 'project-cap');
  const p = harness(); p.warm();
  const pressured = p.run(60000, {}, { running: 8, projectCap: 20 });
  assert.deepEqual([pressured.reason, pressured.cap, pressured.deviceCap], ['device-cap', 8, 8]);
});

test('ramp: a raised project cap honors memory alarms and skips spacing; the shared ramp keeps the hardware cap', () => {
  const h = harness(policy()); h.warm();
  h.state.lastStartAt = 60000;
  const raised = h.run(65000, { pressure: 'critical' }, { running: 9, projectCap: 10 });
  assert.equal(raised.reason, 'pressure');
  assert.deepEqual([raised.cap, raised.deviceCap, raised.rampCap, raised.rampCeiling, raised.rampNextStepAt], [10, 6, 10, 10, null]);
  assert.deepEqual([h.state.alarm, h.state.rampCap], ['pressure', null]);
  assert.equal(h.run(65000, { pressure: 'critical' }, { running: 6 }).reason, 'device-cap');
  assert.equal(h.run(65000, { pressure: 'critical' }, { running: 10, projectCap: 10 }).reason, 'device-cap');
  // Raised requests never feed the shared ramp: it still steps 6→7 from the hardware cap.
  const q = harness(policy()); q.warm(); q.state.lastStartAt = 65000;
  for (let at = 65000; at <= 300000; at += 5000) assert.equal(q.run(at, {}, { running: 9, projectCap: 10 }).allowed, true);
  assert.equal(q.state.rampCap, 7);
  const shared = q.run(300000, {}, { running: 7 });
  assert.deepEqual([shared.reason, shared.cap, shared.rampCap], ['device-cap', 7, 7]);
  // A project cap between the ramp cap and its ceiling: no next-step promise for that request.
  const mid = q.run(300000, {}, { running: 7, projectCap: 8 });
  assert.deepEqual([mid.allowed, mid.cap, mid.rampCap, mid.rampCeiling, mid.rampNextStepAt], [true, 8, 8, 8, null]);
  // A project cap at or below the ramp cap changes nothing.
  const low = q.run(300000, {}, { running: 7, projectCap: 3 });
  assert.deepEqual([low.reason, low.cap, low.rampCap, low.rampNextStepAt], ['device-cap', 7, 7, 600000]);
});
