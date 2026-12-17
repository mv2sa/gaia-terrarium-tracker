'use strict';

const { reconcileShelly, sameJob, matchingSchedule } = require('../../../lib/smart-plug-sync/shelly-reconcile');
const { extractSwitchTelemetry, electricalFault, verifiedOff: verifiedBenchOff } = require('../../../lib/smart-plug-sync/telemetry');
const { verifyDeviceClockAligned } = require('../../../lib/smart-plug-sync/override');
const { isValidIanaTimezone, civilDate, civilDateAdd, zonedWallTimeToInstant } = require('../../../lib/trend-window');
const {
  makeVentilationBaseline,
  buildSafeBenchSchedules,
  verifyCutoverTraceOrder,
  evaluateDstAndOvernightContract
} = require('./schedule-helpers');

const WRITE_METHODS = new Set(['Switch.Set', 'Schedule.Create', 'Schedule.Update', 'Schedule.Delete']);

function fingerprintJob(job) {
  return {
    id: job.id,
    enable: job.enable,
    timespec: job.timespec,
    signature: JSON.stringify(job.calls || [])
  };
}

function foreignJobsPreserved(currentJobs, baselineFingerprints) {
  for (const expected of baselineFingerprints) {
    const found = currentJobs.find(job => job.id === expected.id);
    if (!found) return false;
    const actual = fingerprintJob(found);
    if (actual.enable !== expected.enable || actual.timespec !== expected.timespec || actual.signature !== expected.signature) {
      return false;
    }
  }
  return true;
}

function sessionOwnedTags(ctx) {
  const tags = new Set();
  if (typeof ctx.transport?.getCreatedGaiaTags === 'function') {
    for (const tag of ctx.transport.getCreatedGaiaTags()) tags.add(tag);
  }
  if (ctx.store) {
    try {
      for (const b of ctx.store.read().bindings) {
        for (const job of b.journal?.jobs || []) {
          if (job?.tag) tags.add(job.tag);
        }
        for (const ret of b.journal?.retired || []) {
          if (ret?.tag) tags.add(ret.tag);
        }
        if (b.journal?.inFlight?.job?.tag) tags.add(b.journal.inFlight.job.tag);
      }
    } catch (_) { /* best effort */ }
  }
  return tags;
}

function sessionOwnedJobs(ctx, jobs) {
  const tags = sessionOwnedTags(ctx);
  if (tags.size === 0) return [];
  return jobs.filter(job => Array.isArray(job.calls) &&
    job.calls.some(call => tags.has(call?.params?.tag)));
}

function formatClockInZone(unixSec, timezone) {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).format(new Date(unixSec * 1000));
  } catch (_) {
    return null;
  }
}

function makeCheckResult(meta, status, observed, startedMs, nowMs, details = {}) {
  return {
    id: meta.id,
    number: meta.number,
    title: meta.title,
    status,
    expected: meta.expected,
    observed,
    durationMs: Math.max(0, nowMs() - startedMs),
    details
  };
}

async function runPreflightCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  let outlet;
  try {
    outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password });
  } catch (err) {
    const code = err?.code || 'unavailable';
    const snapshot = ctx.transport.getDeviceInfoSnapshot();
    if (snapshot) ctx.state.deviceInfo = snapshot;
    return makeCheckResult(
      meta,
      'fail',
      `Preflight connection refused with sanitized code "${code}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: code, deviceInfo: snapshot || null }
    );
  }

  const info = ctx.transport.getDeviceInfoSnapshot();
  ctx.state.deviceId = outlet.deviceId;
  ctx.state.deviceInfo = info || {
    model: outlet.model,
    gen: 4,
    firmwareVersion: null,
    firmwareId: null,
    authEnabled: true
  };

  let config;
  let clock;
  let jobList;
  try {
    config = await outlet.getConfig();
    clock = await outlet.getClock();
    jobList = await outlet.listJobs();
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Preflight readback failed with code "${err?.code || 'unavailable'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'unavailable' }
    );
  }

  const failures = [];
  if (info?.model !== 'S4PL-00116US' || info?.gen !== 4 || info?.authEnabled !== true) {
    failures.push('device-identity-or-auth-mismatch');
  }
  if (typeof info?.firmwareVersion !== 'string' || !info.firmwareVersion.trim() ||
      typeof info?.firmwareId !== 'string' || !info.firmwareId.trim()) {
    failures.push('missing-firmware-metadata');
  }
  if (config.initial_state !== 'off') failures.push(`initial_state=${config.initial_state}`);
  if (config.auto_on !== false) failures.push('auto_on=true');
  if (config.auto_off !== false) failures.push('auto_off=true');
  if (!isValidIanaTimezone(config.timezone)) failures.push('invalid-device-timezone');
  if (ctx.expectedTimezone && config.timezone !== ctx.expectedTimezone) {
    failures.push(`timezone-mismatch(expected=${ctx.expectedTimezone},observed=${config.timezone})`);
  }

  const hostNow = ctx.nowMs();
  const clockSkewMs = Number.isFinite(clock.unixtime) ? Math.abs(clock.unixtime * 1000 - hostNow) : Infinity;
  const formattedLocal = Number.isFinite(clock.unixtime) && isValidIanaTimezone(config.timezone)
    ? formatClockInZone(clock.unixtime, config.timezone)
    : null;
  const clockValid = typeof clock.time === 'string' &&
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock.time) &&
    Number.isFinite(clock.unixtime) &&
    clockSkewMs <= 60000 &&
    formattedLocal === clock.time;
  if (!clockValid) failures.push('unsynchronized-or-skewed-clock');

  const enabledForeignJobs = jobList.jobs.filter(job => job.enable);
  const disabledForeignJobs = jobList.jobs.filter(job => !job.enable);
  if (enabledForeignJobs.length > 0) {
    failures.push(`enabled-foreign-jobs=${enabledForeignJobs.length}`);
  }
  ctx.state.foreignJobsBaseline = disabledForeignJobs.map(fingerprintJob);

  const initialTelemetry = extractSwitchTelemetry(outlet.initialSwitch, hostNow);
  if (!initialTelemetry) failures.push('invalid-switch-status');
  else if (initialTelemetry.errors.length > 0) failures.push(`electrical-faults=${initialTelemetry.errors.join(',')}`);
  const sw = outlet.initialSwitch;
  if (!verifiedBenchOff(sw)) failures.push('unsafe-initial-switch');

  if (failures.length > 0) {
    return makeCheckResult(
      meta,
      'fail',
      `Preflight failed closed: ${failures.join('; ')}.`,
      startedMs,
      ctx.nowMs,
      {
        failures,
        model: ctx.state.deviceInfo.model,
        gen: ctx.state.deviceInfo.gen,
        firmwareVersion: ctx.state.deviceInfo.firmwareVersion,
        timezone: config.timezone,
        initialState: config.initial_state,
        autoOn: config.auto_on,
        autoOff: config.auto_off,
        clockValid,
        clockSkewMs: Number.isFinite(clockSkewMs) ? Math.round(clockSkewMs) : null,
        enabledForeignJobsCount: enabledForeignJobs.length,
        disabledForeignJobsCount: disabledForeignJobs.length
      }
    );
  }

  ctx.timezone = config.timezone;
  ctx.initService(config.timezone);
  ctx.state.schedules = buildSafeBenchSchedules({ nowMs: ctx.nowMs(), timezone: config.timezone });

  return makeCheckResult(
    meta,
    'pass',
    `Verified S4PL-00116US Gen4 (fw ${ctx.state.deviceInfo.firmwareVersion || 'unknown'}), auth_en=true, initial_state=off, auto_on=false, auto_off=false, tz=${config.timezone}, valid clock, ${disabledForeignJobs.length} disabled foreign job(s) snapshotted.`,
    startedMs,
    ctx.nowMs,
    {
      model: ctx.state.deviceInfo.model,
      gen: ctx.state.deviceInfo.gen,
      firmwareVersion: ctx.state.deviceInfo.firmwareVersion,
      firmwareId: ctx.state.deviceInfo.firmwareId,
      timezone: config.timezone,
      initialState: config.initial_state,
      autoOn: config.auto_on,
      autoOff: config.auto_off,
      clockValid: true,
      clockSkewMs: Math.round(clockSkewMs),
      disabledForeignJobsCount: disabledForeignJobs.length,
      initialRelayOutput: outlet.initialSwitch.output
    }
  );
}

async function runScheduleSyncAndCutoverCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  const { singleCycleOn, multiCycleEdit } = ctx.state.schedules;
  try {
    const reg = await ctx.service.register({
      name: 'BA-02 Isolated Test Bulb',
      address: ctx.host,
      password: ctx.password
    }, ctx.issuer);
    const plugId = reg.plugs[0]?.id;
    ctx.state.plugId = plugId;

    const initialBaseline = makeVentilationBaseline(singleCycleOn.intervals);
    ctx.writeBaseline(initialBaseline);
    const bound = await ctx.service.bind(ctx.tPaths, {
      target: 'ventilation',
      plugId,
      bulbOnly: true,
      expectedSchedule: { intervals: singleCycleOn.intervals, timezone: ctx.timezone }
    }, ctx.issuer);
    ctx.state.bindingId = bound.bindings[0]?.id;
    ctx.state.mutated = true;

    const firstSync = await ctx.service.runOnce();
    const firstResult = firstSync.results?.[0];
    const outlet1 = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobsAfterSingle = (await outlet1.listJobs()).jobs;
    const swAfterSingle = await outlet1.getSwitch();
    const ownedSingle = sessionOwnedJobs(ctx, jobsAfterSingle);
    const prevOnIds = ownedSingle.filter(j => j.calls[0]?.params?.on === true).map(j => j.id);
    const singleOk = firstResult?.status === 'synced' &&
      firstResult?.output === true &&
      swAfterSingle.output === true && !electricalFault(swAfterSingle) &&
      swAfterSingle.timer_started_at == null && swAfterSingle.timer_duration == null &&
      ownedSingle.length === 2 &&
      ownedSingle.every(j => j.enable === true) &&
      foreignJobsPreserved(jobsAfterSingle, ctx.state.foreignJobsBaseline);

    if (!singleOk) {
      return makeCheckResult(
        meta,
        'fail',
        `Single-cycle sync verification failed (worker=${firstResult?.status || 'none'}, relay=${swAfterSingle.output}, ownedJobs=${ownedSingle.length}).`,
        startedMs,
        ctx.nowMs,
        { firstResult, ownedCount: ownedSingle.length, relayOutput: swAfterSingle.output }
      );
    }

    if (ctx.isAborted?.()) {
      return makeCheckResult(meta, 'fail', 'Schedule sync/cutover aborted by operator.', startedMs, ctx.nowMs, { aborted: true });
    }

    const cutoverMark = ctx.transport.markTrace();
    const editedBaseline = makeVentilationBaseline(multiCycleEdit.intervals);
    await ctx.service.mutateBaseline({
      terrariumId: ctx.tPaths.terrariumId,
      baseline: editedBaseline,
      owner: true
    }, () => ctx.writeBaseline(editedBaseline));

    const secondSync = await ctx.service.runOnce();
    const secondResult = secondSync.results?.[0];
    const cutoverTrace = ctx.transport.getTraceSince(cutoverMark);
    const outlet2 = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobsAfterMulti = (await outlet2.listJobs()).jobs;
    const swAfterMulti = await outlet2.getSwitch();

    const ownedMulti = sessionOwnedJobs(ctx, jobsAfterMulti);
    const newOffIds = ownedMulti.filter(j => j.calls[0]?.params?.on === false).map(j => j.id);
    const newOnIds = ownedMulti.filter(j => j.calls[0]?.params?.on === true).map(j => j.id);
    const oldJobIdsStillPresent = ownedSingle.some(oldJob => jobsAfterMulti.some(j => j.id === oldJob.id));
    const foreignPreserved = foreignJobsPreserved(jobsAfterMulti, ctx.state.foreignJobsBaseline);
    const cutoverProof = verifyCutoverTraceOrder({
      trace: cutoverTrace,
      previousOnJobIds: prevOnIds,
      newOffJobIds: newOffIds,
      newOnJobIds: newOnIds
    });

    const multiOk = secondResult?.status === 'synced' &&
      secondResult?.output === false &&
      verifiedBenchOff(swAfterMulti) &&
      ownedMulti.length === multiCycleEdit.intervals.length * 2 &&
      ownedMulti.every(j => j.enable === true) &&
      !oldJobIdsStillPresent &&
      foreignPreserved &&
      cutoverProof.ok;

    return makeCheckResult(
      meta,
      multiOk ? 'pass' : 'fail',
      multiOk
        ? `Single-cycle (2 jobs, ON) synced and multi-cycle cutover (${ownedMulti.length} jobs, OFF) verified: old ON disabled and relay OFF before new ON enabled; foreign jobs preserved.`
        : `Multi-cycle cutover verification failed (worker=${secondResult?.status || 'none'}, relay=${swAfterMulti.output}, cutoverOrderOk=${cutoverProof.ok}, foreignPreserved=${foreignPreserved}).`,
      startedMs,
      ctx.nowMs,
      {
        singleCycleIntervals: singleCycleOn.intervals,
        multiCycleIntervals: multiCycleEdit.intervals,
        singleOwnedJobCount: ownedSingle.length,
        multiOwnedJobCount: ownedMulti.length,
        oldJobIdsRemoved: !oldJobIdsStillPresent,
        foreignJobsPreserved: foreignPreserved,
        cutoverProof
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Schedule sync/cutover raised sanitized error "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

function validObservedClock(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.trim());
}

function observedCycle(interval, zone, from, until) {
  if (!interval) return false;
  const date = civilDate(from, zone);
  const day = zonedWallTimeToInstant(date, interval.start, zone) > from ? date : civilDateAdd(date, 1);
  const endDay = interval.end > interval.start ? day : civilDateAdd(day, 1);
  const on = zonedWallTimeToInstant(day, interval.start, zone);
  const off = zonedWallTimeToInstant(endDay, interval.end, zone);
  return from < on && on < off && off <= until &&
    on === zonedWallTimeToInstant(day, interval.start, zone, { disambiguation: 'later' }) &&
    off === zonedWallTimeToInstant(endDay, interval.end, zone, { disambiguation: 'later' });
}

async function runOfflineAutonomyCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  const intervals = ctx.state.schedules.multiCycleEdit.intervals;
  const firstInterval = intervals[0];
  try {
    const outletBefore = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobsBefore = (await outletBefore.listJobs()).jobs;
    const binding = ctx.store.read().bindings.find(b => b.id === ctx.state.bindingId);
    const expectedOwned = binding?.journal?.jobs || [];
    const intact = jobs => jobs.length === expectedOwned.length + ctx.state.foreignJobsBaseline.length &&
      foreignJobsPreserved(jobs, ctx.state.foreignJobsBaseline) &&
      expectedOwned.every(exp => sameJob(jobs.find(j => j.id === exp.id), exp));
    if (!binding?.journal || !matchingSchedule(binding.journal, { ...binding.desired, intervals }) || !intact(jobsBefore)) {
      return makeCheckResult(meta, 'fail', 'Cannot verify installed schedule before observation.', startedMs, ctx.nowMs);
    }

    const silentMark = ctx.transport.markTrace();
    const silentStart = ctx.nowMs();
    const checkpoint = await ctx.operator.autonomyCheckpoint({
      intervals,
      expectedOnTime: firstInterval?.start || null,
      expectedOffTime: firstInterval?.end || null,
      timezone: ctx.timezone,
      autonomyWindowSec: ctx.options.autonomyWindowSec
    });
    const silentEnd = ctx.nowMs();
    const rpcsDuringWindow = ctx.transport.getTraceSince(silentMark).length;

    if (checkpoint?.status === 'skipped') {
      return makeCheckResult(
        meta,
        'skipped',
        'Operator skipped manual Gaia-offline schedule autonomy checkpoint; physical autonomy not verified.',
        startedMs,
        ctx.nowMs,
        { expectedIntervals: intervals, rpcsDuringWindow, operatorStatus: 'skipped' }
      );
    }
    if (checkpoint?.status !== 'confirmed') {
      return makeCheckResult(
        meta,
        'fail',
        'Operator reported Gaia-offline schedule autonomy check failed.',
        startedMs,
        ctx.nowMs,
        { expectedIntervals: intervals, rpcsDuringWindow, operatorStatus: checkpoint?.status || 'failed', note: checkpoint?.note || null }
      );
    }

    const observedOnTime = typeof checkpoint.observedOnTime === 'string' ? checkpoint.observedOnTime.trim() : null;
    const observedOffTime = typeof checkpoint.observedOffTime === 'string' ? checkpoint.observedOffTime.trim() : null;
    if (!validObservedClock(observedOnTime) || !validObservedClock(observedOffTime)) {
      return makeCheckResult(
        meta,
        'skipped',
        'Gaia-offline autonomy check requires recorded observed ON and OFF switching times (HH:MM) across scheduled edges; qualification remains incomplete.',
        startedMs,
        ctx.nowMs,
        {
          expectedIntervals: intervals,
          rpcsDuringWindow,
          observedOnTime,
          observedOffTime,
          operatorStatus: 'missing-edge-observations'
        }
      );
    }

    const matchedInterval = intervals.find(
      item => item.start === observedOnTime && item.end === observedOffTime
    );
    const outletAfter = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobsAfter = (await outletAfter.listJobs()).jobs;
    const allOwnedIntact = intact(jobsAfter);
    const foreignIntact = foreignJobsPreserved(jobsAfter, ctx.state.foreignJobsBaseline);
    const crossed = observedCycle(matchedInterval, ctx.timezone, silentStart, silentEnd);
    const ok = rpcsDuringWindow === 0 && crossed && allOwnedIntact && foreignIntact;

    return makeCheckResult(
      meta,
      ok ? 'pass' : 'fail',
      ok
        ? `Confirmed autonomous schedule execution with Gaia silent (${rpcsDuringWindow} RPCs; expected ${matchedInterval.start}->${matchedInterval.end}, observed ON ${observedOnTime} / OFF ${observedOffTime}) and intact readback (${expectedOwned.length} owned jobs).`
        : !matchedInterval
          ? `Observed autonomous switching (ON ${observedOnTime} / OFF ${observedOffTime}) did not match any installed schedule interval (${intervals.map(i => `${i.start}->${i.end}`).join(', ')}).`
          : `Offline autonomy verification failed (observed full cycle=${crossed}, rpcsDuringWindow=${rpcsDuringWindow}, allOwnedIntact=${allOwnedIntact}, foreignIntact=${foreignIntact}).`,
      startedMs,
      ctx.nowMs,
      {
        expectedIntervals: intervals,
        observedOnTime,
        observedOffTime,
        matchedInterval: matchedInterval || null,
        rpcsDuringWindow,
        ownedJobsVerified: expectedOwned.length,
        allOwnedIntact,
        foreignIntact,
        operatorNote: checkpoint?.note || null
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Offline autonomy check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

async function verifyReconcileFailClosedOnNullClock(outlet, desired, journal, nowMs, live = false) {
  const writeAttempts = [];
  let nullClock = false;
  const wrappedOutlet = {
    ...outlet,
    getClock: async () => {
      const clock = live ? await outlet.getClock() : { time: null, unixtime: null };
      nullClock = clock.time === null && clock.unixtime === null;
      return clock;
    },
    createJob: async () => { writeAttempts.push('createJob'); throw new Error('unexpected-write'); },
    updateJob: async () => { writeAttempts.push('updateJob'); throw new Error('unexpected-write'); },
    deleteJob: async () => { writeAttempts.push('deleteJob'); throw new Error('unexpected-write'); },
    setOutput: async () => { writeAttempts.push('setOutput'); throw new Error('unexpected-write'); }
  };
  const result = await reconcileShelly({
    outlet: wrappedOutlet,
    desired,
    journal,
    persist: async () => {},
    nowMs
  });
  return {
    ok: nullClock && result?.status === 'pending' && result?.reason === 'clock-or-edge' && writeAttempts.length === 0,
    result,
    writeAttempts
  };
}

async function runColdBootFailClosedCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  try {
    const binding = ctx.store.read().bindings.find(b => b.id === ctx.state.bindingId);
    const desired = binding?.desired || {
      kind: 'schedule',
      intervals: ctx.state.schedules.multiCycleEdit.intervals,
      timezone: ctx.timezone,
      generation: 'ba02-cold-boot-check'
    };
    const journal = binding?.journal || null;

    ctx.state.restoreClockPending = true;
    const checkpoint = await ctx.operator.coldBootCheckpoint();
    if (checkpoint?.status === 'skipped') {
      ctx.state.restoreClockPending = false;
      const outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
      const simulated = await verifyReconcileFailClosedOnNullClock(outlet, desired, journal, ctx.nowMs);
      return makeCheckResult(
        meta,
        simulated.ok ? 'skipped' : 'fail',
        `Physical cold-boot checkpoint skipped; reconcileShelly null-clock fail-closed guard ${simulated.ok ? 'verified' : 'failed'}.`,
        startedMs,
        ctx.nowMs,
        {
          physicalColdBootObserved: false,
          reconcileFailClosedVerified: simulated.ok,
          reconcileResult: simulated.result
        }
      );
    }
    if (checkpoint?.status !== 'confirmed') {
      return makeCheckResult(
        meta,
        'fail',
        'Operator reported cold-boot checkpoint failed.',
        startedMs,
        ctx.nowMs,
        { operatorStatus: checkpoint?.status || 'failed', note: checkpoint?.note || null }
      );
    }

    const outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const relayOffAfterBoot = verifiedBenchOff(await outlet.getSwitch());
    if (!relayOffAfterBoot) {
      return makeCheckResult(meta, 'fail', 'Cold-boot relay OFF or countdown clearance unverified. Disarming immediately.',
        startedMs, ctx.nowMs, { physicalColdBootObserved: true, relayOffAfterBoot });
    }
    const clockAfterBoot = await outlet.getClock();
    const liveClockUnsynced = clockAfterBoot.time === null && clockAfterBoot.unixtime === null;

    const simulated = await verifyReconcileFailClosedOnNullClock(outlet, desired, journal, ctx.nowMs);
    let liveFailClosed = null;
    if (liveClockUnsynced) {
      const mark = ctx.transport.markTrace();
      const live = await verifyReconcileFailClosedOnNullClock(outlet, desired, journal, ctx.nowMs, true);
      const writes = ctx.transport.getTraceSince(mark).filter(entry => WRITE_METHODS.has(entry.method));
      const safeToRestore = simulated.ok && live.ok && writes.length === 0 && verifiedBenchOff(await outlet.getSwitch());
      const restore = safeToRestore && await ctx.operator.restoreClockCheckpoint?.();
      const restored = restore?.status === 'confirmed' && verifyDeviceClockAligned(await outlet.getClock(), ctx.timezone, ctx.nowMs());
      if (restore?.status === 'confirmed') ctx.state.restoreClockPending = false;
      liveFailClosed = {
        ok: live.ok && writes.length === 0 && restored,
        result: live.result,
        restored,
        writeRpcCount: writes.length
      };
    }

    const ok = Boolean(liveFailClosed?.ok);

    return makeCheckResult(
      meta,
      ok ? 'pass' : 'fail',
      ok
        ? 'Verified cold-boot relay OFF (initial_state=off) and fail-closed inhibition (status=pending, reason=clock-or-edge, 0 write RPCs) while device clock reported time=null.'
        : !liveClockUnsynced
          ? 'Cold-boot check failed: expected both clock fields to be null after reboot.'
          : 'Cold-boot fail-closed reconciliation check failed.',
      startedMs,
      ctx.nowMs,
      {
        physicalColdBootObserved: true,
        relayOffAfterBoot,
        liveClockUnsynced,
        liveFailClosed,
        reconcileFailClosedVerified: simulated.ok
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Cold-boot check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

async function runOvernightAndDstCheck(ctx, meta) {
  const startedMs = ctx.nowMs();
  // Rebuild schedules at the current clock because Check 3's autonomy window may have advanced
  // local wall time by hours since Check 1 preflight.
  ctx.state.schedules = buildSafeBenchSchedules({ nowMs: startedMs, timezone: ctx.timezone });
  const { overnightCycle, multiCycleEdit } = ctx.state.schedules;
  try {
    const overnightBaseline = makeVentilationBaseline(overnightCycle.intervals);
    await ctx.service.mutateBaseline({
      terrariumId: ctx.tPaths.terrariumId,
      baseline: overnightBaseline,
      owner: true
    }, () => ctx.writeBaseline(overnightBaseline));

    const overnightSync = await ctx.service.runOnce();
    const overnightResult = overnightSync.results?.[0];
    const outlet = await ctx.client.connect({ address: ctx.host, password: ctx.password, deviceId: ctx.state.deviceId });
    const jobs = (await outlet.listJobs()).jobs;
    const sw = await outlet.getSwitch();
    const owned = sessionOwnedJobs(ctx, jobs);
    const overnightSynced = overnightResult?.status === 'synced' &&
      overnightResult?.output === overnightCycle.inWindow &&
      sw.output === overnightCycle.inWindow &&
      owned.length === 2 &&
      owned.every(j => j.enable === true) &&
      foreignJobsPreserved(jobs, ctx.state.foreignJobsBaseline);

    const dstEval = evaluateDstAndOvernightContract({ timezone: ctx.timezone, nowMs: ctx.nowMs() });
    if (!overnightSynced || !dstEval.ok || electricalFault(sw)) {
      return makeCheckResult(meta, 'fail', 'Overnight or DST safety verification failed.', startedMs, ctx.nowMs, { dstEval, overnightSynced });
    }

    // Restore OFF-window multi-cycle baseline cleanly for Check 6 manual override lifecycle.
    const restoreBaseline = makeVentilationBaseline(multiCycleEdit.intervals);
    await ctx.service.mutateBaseline({
      terrariumId: ctx.tPaths.terrariumId,
      baseline: restoreBaseline,
      owner: true
    }, () => ctx.writeBaseline(restoreBaseline));
    const restoreSync = await ctx.service.runOnce();
    const restoreOk = restoreSync.results?.[0]?.status === 'synced' && restoreSync.results?.[0]?.output === false;

    const ok = overnightSynced && dstEval.ok && restoreOk;
    return makeCheckResult(
      meta,
      ok ? 'pass' : 'fail',
      ok
        ? `Overnight schedule (${overnightCycle.intervals[0].start}-${overnightCycle.intervals[0].end}) synced and verified (relay=${sw.output}); DST screening rejected spring-forward (${dstEval.nonexistentClock}) and fall-back (${dstEval.ambiguousClock}) unsafe clocks in ${dstEval.dstEvaluatedTimezone}.`
        : `Overnight/DST check failed (overnightSynced=${overnightSynced}, dstContractOk=${dstEval.ok}, restoreOk=${restoreOk}).`,
      startedMs,
      ctx.nowMs,
      {
        overnightIntervals: overnightCycle.intervals,
        expectedRelayOutput: overnightCycle.inWindow,
        observedRelayOutput: sw.output,
        overnightSynced,
        dstEvaluation: dstEval,
        restoredOffWindowBaseline: restoreOk
      }
    );
  } catch (err) {
    return makeCheckResult(
      meta,
      'fail',
      `Overnight/DST check failed with sanitized code "${err?.code || 'error'}".`,
      startedMs,
      ctx.nowMs,
      { errorCode: err?.code || 'error' }
    );
  }
}

module.exports = {
  WRITE_METHODS,
  fingerprintJob,
  foreignJobsPreserved,
  verifiedBenchOff,
  sessionOwnedTags,
  sessionOwnedJobs,
  makeCheckResult,
  runPreflightCheck,
  runScheduleSyncAndCutoverCheck,
  runOfflineAutonomyCheck,
  runColdBootFailClosedCheck,
  runOvernightAndDstCheck
};
