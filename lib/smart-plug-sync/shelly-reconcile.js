'use strict';

const { randomBytes } = require('node:crypto');
const { electricalFault, safeOffConfiguration, verifiedOff } = require('./telemetry');
const { civilDate, civilDateAdd, zonedWallTimeToInstant } = require('../trend-window');

function timespec(time) {
  const [hour, minute] = time.split(':').map(Number);
  return `0 ${minute} ${hour} * * *`;
}
const minutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const desiredKind = (desired) => desired?.kind || 'schedule';

function validDesired(desired) {
  if (!desired || typeof desired.generation !== 'string' || !desired.generation) return false;
  const kind = desiredKind(desired);
  if (kind === 'steady') {
    return typeof desired.output === 'boolean';
  }
  if (kind !== 'schedule') return false;
  if (!Array.isArray(desired.intervals) || desired.intervals.length < 1 ||
      desired.intervals.length > 10 || typeof desired.timezone !== 'string' || !desired.timezone) return false;
  const endpoints = new Set();
  const occupied = new Set();
  for (const interval of desired.intervals) {
    if (!interval || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(interval.start) ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(interval.end)) return false;
    const start = minutes(interval.start);
    const end = minutes(interval.end);
    if (start === end || endpoints.has(start) || endpoints.has(end)) return false;
    endpoints.add(start);
    endpoints.add(end);
    for (let minute = start; minute !== end; minute = (minute + 1) % 1440) {
      if (occupied.has(minute)) return false;
      occupied.add(minute);
    }
  }
  return true;
}

function sameDesired(a, b) {
  if (!a || !b || desiredKind(a) !== desiredKind(b) || a.generation !== b.generation) return false;
  if (desiredKind(a) === 'steady') return a.output === b.output;
  return Boolean(a.timezone === b.timezone &&
    Array.isArray(a.intervals) && Array.isArray(b.intervals) && a.intervals.length === b.intervals.length &&
    a.intervals.every((item, i) => item.start === b.intervals[i]?.start && item.end === b.intervals[i]?.end));
}

function matchingSchedule(state, desired) {
  if (!sameDesired(desired, state.desired) || state.jobs.length !== desired.intervals.length * 2 ||
      !state.jobs.every((job) => job.enable)) return false;
  return [true, false].every((on) => {
    const actual = state.jobs.filter((job) => job.on === on).map((job) => job.timespec).sort();
    const expected = desired.intervals.map((interval) => timespec(on ? interval.start : interval.end)).sort();
    return actual.length === expected.length && actual.every((item, i) => item === expected[i]);
  });
}

function ownedEnabled(jobs, state, on, count) {
  const owned = state.jobs.filter((job) => job.on === on && job.enable);
  return owned.length === count && owned.every((job) => sameJob(jobs.find((item) => item.id === job.id), job));
}
function foreignEnabled(jobs, state) {
  return jobs.some((item) => item.enable && !state.jobs.some((owned) => owned.id === item.id));
}
function sameJob(actual, expected) {
  if (!actual || !expected || actual.id !== expected.id || actual.enable !== expected.enable ||
      actual.timespec !== expected.timespec || !Array.isArray(actual.calls) || actual.calls.length !== 1) return false;
  const call = actual.calls[0];
  const params = call?.params;
  return call?.method === 'Switch.Set' && params?.id === 0 &&
    params.on === expected.on && params.tag === expected.tag &&
    Object.keys(params).sort().join(',') === 'id,on,tag';
}
function safeTime(clock, zone, nowMs, desired, margin = 0) {
  const nowUnixMs = clock.unixtime * 1000;
  if (!Number.isFinite(clock.unixtime) || Math.abs(nowUnixMs - nowMs()) > 60000 ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock.time || '')) return null;
  let local;
  try {
    local = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit',
      minute: '2-digit', hourCycle: 'h23' }).format(new Date(clock.unixtime * 1000));
  } catch (_) { return null; }
  if (local !== clock.time) return null;
  const today = civilDate(nowUnixMs, zone);
  if (!today) return null;
  const days = [civilDateAdd(today, -1), today, civilDateAdd(today, 1)];
  for (const { start, end } of desired.intervals) {
    for (const time of [start, end]) {
      for (const day of days) {
        const early = zonedWallTimeToInstant(day, time, zone);
        const late = zonedWallTimeToInstant(day, time, zone, { disambiguation: 'later' });
        if (!Number.isFinite(early) || early !== late ||
            Math.abs(nowUnixMs - early) < (90 + margin) * 1000) return null;
      }
    }
  }
  const current = minutes(local);
  return desired.intervals.some((interval) => {
    const start = minutes(interval.start);
    const end = minutes(interval.end);
    return start < end ? current >= start && current < end : current >= start || current < end;
  });
}

function validActiveTrigger(active) {
  if (active === undefined || active === null) return true;
  if (typeof active !== 'object' || Array.isArray(active)) return false;
  return typeof active.ruleId === 'string' && active.ruleId.length > 0 &&
    Number.isFinite(active.duration) && active.duration > 0 &&
    (active.startedAt === undefined || active.startedAt === null || Number.isFinite(active.startedAt)) &&
    (active.untilMs === undefined || active.untilMs === null || Number.isFinite(active.untilMs));
}

function validActiveOverride(active) {
  if (active === undefined || active === null) return true;
  if (typeof active !== 'object' || Array.isArray(active)) return false;
  return typeof active.overrideId === 'string' && active.overrideId.length > 0 &&
    typeof active.output === 'boolean' &&
    Number.isFinite(active.duration) && active.duration > 0 &&
    (active.startedAt === undefined || active.startedAt === null || Number.isFinite(active.startedAt)) &&
    (active.expiresAtMs === undefined || active.expiresAtMs === null || Number.isFinite(active.expiresAtMs));
}

function matchesOwnedActiveTimer(sw, owned) {
  if (!sw || !owned) return false;
  const isTrigger = validActiveTrigger(owned) && typeof owned.ruleId === 'string';
  const isOverride = validActiveOverride(owned) && typeof owned.overrideId === 'string';
  if (!isTrigger && !isOverride) return false;
  const expectedOutput = isOverride ? owned.output : true;
  if (sw.output !== expectedOutput) return false;
  if (sw.timer_type !== undefined && sw.timer_type !== 'toggle_after') return false;
  return sw.timer_duration === owned.duration && Number.isFinite(owned.startedAt) &&
    owned.startedAt > 0 && sw.timer_started_at === owned.startedAt;
}

async function protectiveOff(outlet, onTelemetry) {
  await outlet.setOutput(false);
  const after = await outlet.getSwitch();
  onTelemetry?.(after);
  if (!verifiedOff(after)) throw new Error('off-unverified');
}

// The acknowledged ON is still journaled. Never clear that uncertainty, even
// when the immediate protective OFF succeeds. Do not cancel a different timer.
async function rejectUnsafeOn(outlet, sw, sentDuration, onTelemetry) {
  if (sw.output === true && (sw.timer_type === undefined || sw.timer_type === 'toggle_after') &&
      (sw.timer_duration == null || sw.timer_duration === sentDuration) &&
      (sw.timer_started_at == null || sentDuration != null)) {
    await protectiveOff(outlet, onTelemetry);
  }
  throw new Error('output');
}

// During monitoring there is no in-flight ON to fence the compensating write.
async function stopUnsafeActivation({ outlet, stateRef, persist, onTelemetry, settleTrigger }) {
  stateRef.current = { ...stateRef.current, inFlight: { action: 'output', on: false } };
  await persist(stateRef.current);
  stateRef.mutating = true;
  await protectiveOff(outlet, onTelemetry);
  const triggerState = settleTrigger?.();
  stateRef.current = { ...stateRef.current, inFlight: null, activeTrigger: null, activeOverride: null };
  await persist(stateRef.current, triggerState);
  stateRef.mutating = false;
  return triggerState;
}

function validateDeviceJobs(response) {
  if (!Array.isArray(response?.jobs) || response.jobs.some((job) =>
    !job || typeof job !== 'object' || Array.isArray(job) ||
    !Number.isSafeInteger(job.id) || job.id < 0 || typeof job.enable !== 'boolean' ||
    typeof job.timespec !== 'string' || !Array.isArray(job.calls)) ||
    new Set(response.jobs.map((job) => job.id)).size !== response.jobs.length) return null;
  return response.jobs;
}

function validJournal(journal, deviceId) {
  if (journal.deviceId !== deviceId || !Array.isArray(journal.jobs)) return false;
  if (!validActiveTrigger(journal.activeTrigger)) return false;
  if (!validActiveOverride(journal.activeOverride)) return false;
  if (journal.retired !== undefined && (!Array.isArray(journal.retired) || journal.retired.some((item) =>
    !Number.isSafeInteger(item?.id) || item.id < 0 || !/^gaia[0-9a-f]{16}$/.test(item.tag || '')))) return false;
  if (journal.jobs.length > 20 || new Set(journal.jobs.map((job) => job?.id)).size !== journal.jobs.length ||
      journal.jobs.some((job) => !Number.isSafeInteger(job?.id) || job.id < 0 ||
        typeof job.on !== 'boolean' || typeof job.enable !== 'boolean' ||
        !/^gaia[0-9a-f]{16}$/.test(job.tag || '') || typeof job.timespec !== 'string')) return false;
  return true;
}

async function reconcileShelly({
  outlet, desired, journal, persist, checkIntent, nowMs = Date.now,
  ownedActiveTimer = null, onTelemetry = null, onEvent = null
}) {
  if (!journal && desired === null) return { status: 'stopped' };
  if (journal?.inFlight) return { status: 'attention', reason: 'unknown-mutation' };
  if (!outlet || typeof persist !== 'function') return { status: 'pending', reason: 'unavailable' };
  if (desired !== null && !validDesired(desired)) return { status: 'attention', reason: 'invalid-desired' };
  let state = journal || { deviceId: outlet.deviceId, jobs: [], desired: null, inFlight: null };
  if (journal && !validJournal(state, outlet.deviceId)) return { status: 'attention', reason: 'ownership' };
  const isSteady = desired !== null && desiredKind(desired) === 'steady';
  const effectiveOwnedTimer = ownedActiveTimer || state.activeOverride || state.activeTrigger || null;
  let mutating = false;
  const beforeSend = desired !== null && typeof checkIntent === 'function' ? checkIntent : undefined;

  async function readSwitch() {
    const sw = await outlet.getSwitch();
    onTelemetry?.(sw);
    return sw;
  }

  async function write(marker, action, verify, preflight) {
    state = { ...state, inFlight: marker };
    await persist(state);
    if (preflight || (desired !== null && typeof checkIntent === 'function')) {
      try {
        if (marker.on && electricalFault(await readSwitch())) throw new Error('plug-fault');
        if (preflight) await preflight();
        if (desired !== null && typeof checkIntent === 'function' && await checkIntent() !== true) {
          throw new Error('intent-changed');
        }
      } catch (error) {
        const cleared = { ...state, inFlight: null };
        await persist(cleared);
        state = cleared;
        throw error;
      }
    }
    mutating = true;
    let value;
    try {
      value = await action();
    } catch (error) {
      if (error?.code !== 'aborted') throw error;
      mutating = false;
      const cleared = { ...state, inFlight: null };
      await persist(cleared);
      state = cleared;
      throw new Error('intent-changed');
    }
    await verify(value);
    state = { ...state, inFlight: null };
    await persist(state);
    mutating = false;
  }

  async function currentJobs() {
    const jobs = validateDeviceJobs(await outlet.listJobs());
    if (!jobs) throw new Error('invalid');
    return jobs;
  }

  async function verifyJob(job) {
    const jobs = await currentJobs();
    if (!sameJob(jobs.find((item) => item.id === job.id), job)) throw new Error('ownership');
  }

  async function change(job, enable) {
    const updated = { ...job, enable };
    await write({ action: 'update', id: job.id, on: job.on && enable }, () => outlet.updateJob(job.id, enable, beforeSend), async () => {
      await verifyJob(updated);
      state = { ...state, jobs: state.jobs.map((j) => j.id === job.id ? updated : j) };
    }, async () => {
      const jobs = await currentJobs();
      if (!sameJob(jobs.find((item) => item.id === job.id), job)) throw new Error('ownership');
      if (job.on && enable) {
        if (!ownedEnabled(jobs, state, false, desired.intervals.length) || foreignEnabled(jobs, state)) {
          throw new Error('ownership');
        }
        const started = nowMs();
        const clock = await outlet.getClock();
        const elapsed = Math.max(0, nowMs() - started);
        if (elapsed > 10000 || safeTime(clock, desired.timezone, nowMs, desired, 11 + Math.ceil(elapsed / 1000)) === null) {
          throw new Error('clock-or-edge');
        }
      }
    });
  }

  async function setOff() {
    const output = await readSwitch();
    if (typeof output.output !== 'boolean') throw new Error('invalid');
    const hasTimer = output.timer_started_at != null || output.timer_duration != null;
    if (hasTimer && !matchesOwnedActiveTimer(output, effectiveOwnedTimer)) {
      throw new Error('invalid');
    }
    if (output.output || hasTimer) await write({ action: 'output', on: false }, () => outlet.setOutput(false, beforeSend), async () => {
      const after = await readSwitch();
      if (after.output !== false || after.timer_started_at != null || after.timer_duration != null) {
        throw new Error('output');
      }
      if (state.activeTrigger || state.activeOverride) {
        state = { ...state, activeTrigger: null, activeOverride: null };
      }
    });
  }

  async function remove(job) {
    await write({ action: 'delete', id: job.id }, () => outlet.deleteJob(job.id, beforeSend), async () => {
      if ((await currentJobs()).some((item) => item.id === job.id)) throw new Error('delete');
      state = { ...state, jobs: state.jobs.filter((j) => j.id !== job.id),
        retired: [...(state.retired || []), { id: job.id, tag: job.tag }] };
    }, () => verifyJob(job));
  }

  async function clearOwnedJobs() {
    for (const job of state.jobs.filter((job) => job.on && job.enable)) await change(job, false);
    await setOff();
    for (const job of [...state.jobs].sort((a, b) => Number(b.on) - Number(a.on))) {
      if (!job.on && job.enable) {
        if (!safeOffConfiguration(await outlet.getConfig())) return { ok: false, result: { status: 'attention', reason: 'configuration' } };
        if (!verifiedOff(await readSwitch())) return { ok: false, result: { status: 'attention', reason: 'plug-fault' } };
      }
      if (job.enable) await change(job, false);
      await remove(state.jobs.find((entry) => entry.id === job.id));
    }
    const remaining = await currentJobs();
    if (remaining.some((job) => (state.retired || []).some(({ id, tag }) => job.id === id ||
      job.calls.some((call) => call?.params?.tag === tag)))) {
      return { ok: false, result: { status: 'attention', reason: 'ownership' } };
    }
    return { ok: true, remaining };
  }

  async function create(on, time) {
    const job = { enable: false, timespec: timespec(time), on,
      tag: `gaia${randomBytes(8).toString('hex')}` };
    const spec = { enable: false, timespec: job.timespec,
      calls: [{ method: 'Switch.Set', params: { id: 0, on, tag: job.tag } }] };
    await write({ action: 'create', job }, () => outlet.createJob(spec, beforeSend), async (result) => {
      if (!Number.isSafeInteger(result.id) || result.id < 0) throw new Error('invalid');
      job.id = result.id;
      await verifyJob(job);
      state = { ...state, jobs: [...state.jobs, job] };
    });
  }

  async function reconcileSteady() {
    if (state.jobs.length > 0) {
      const cleared = await clearOwnedJobs();
      if (!cleared.ok) return cleared.result;
    }
    if (!sameDesired(desired, state.desired) || (state.retired && state.retired.length > 0)) {
      state = { ...state, desired: { kind: 'steady', output: desired.output, generation: desired.generation }, retired: [] };
      await persist(state);
    }
    const latest = await currentJobs();
    if (latest.some((job) => job.enable)) return { status: 'attention', reason: 'foreign-job' };
    const output = await readSwitch();
    const hasTimer = output.timer_started_at != null || output.timer_duration != null;
    if (typeof output.output !== 'boolean' || (hasTimer && !matchesOwnedActiveTimer(output, effectiveOwnedTimer))) {
      return { status: 'attention', reason: 'timer' };
    }
    if (output.output !== desired.output || hasTimer) {
      await write({ action: 'output', on: desired.output }, () => outlet.setOutput(desired.output, beforeSend), async () => {
        const after = await readSwitch();
        if (desired.output && electricalFault(after)) await rejectUnsafeOn(outlet, after, null, onTelemetry);
        if (after.output !== desired.output || after.timer_started_at != null || after.timer_duration != null) {
          throw new Error('output');
        }
        if (state.activeOverride || state.activeTrigger) {
          state = { ...state, activeOverride: null, activeTrigger: null };
        }
      }, async () => {
        const freshJobs = await currentJobs();
        if (freshJobs.some((job) => job.enable)) throw new Error('on-ownership');
      });
      onEvent?.({ event: 'steady_output_verified', details: { desiredOutput: desired.output, verifiedOutput: desired.output } });
    } else if (state.activeOverride) {
      state = { ...state, activeOverride: null };
      await persist(state);
    }
    return { status: 'synced', output: desired.output };
  }

  try {
    const jobs = await currentJobs();
    for (const owned of state.jobs) {
      if (!sameJob(jobs.find((job) => job.id === owned.id), owned)) {
        return { status: 'attention', reason: 'ownership' };
      }
    }
    if (jobs.some((job) => job.enable && !state.jobs.some((owned) => owned.id === job.id))) {
      return { status: 'attention', reason: 'foreign-job' };
    }
    let target;
    if (desired !== null) {
      const initialSwitch = await readSwitch();
      const initialTimer = initialSwitch.timer_started_at != null || initialSwitch.timer_duration != null;
      if (typeof initialSwitch.output !== 'boolean' ||
          (initialTimer && !matchesOwnedActiveTimer(initialSwitch, effectiveOwnedTimer))) {
        return { status: 'attention', reason: 'timer' };
      }
      // Cancel an owned OFF pause before a new schedule's clock/edge can defer resume.
      if (initialTimer && effectiveOwnedTimer.output === false) await setOff();
      if ((!isSteady || desired.output) && !initialSwitch.output && electricalFault(initialSwitch)) {
        return { status: 'attention', reason: 'plug-fault' };
      }
      const config = await outlet.getConfig();
      if (!safeOffConfiguration(config) ||
          (!isSteady && config.timezone !== desired.timezone)) return { status: 'attention', reason: 'configuration' };
      if (!isSteady) {
        target = safeTime(await outlet.getClock(), desired.timezone, nowMs, desired);
        if (target === null) {
          onEvent?.({ event: 'schedule_edge_deferred', details: { timezone: desired.timezone } });
          return { status: 'pending', reason: 'clock-or-edge' };
        }
      }
    }
    if (desired !== null && typeof checkIntent === 'function' && await checkIntent() !== true) {
      return { status: 'pending', reason: 'intent-changed' };
    }
    if (isSteady) return await reconcileSteady();
    const unchanged = desired && matchingSchedule(state, desired);
    if (!unchanged) {
      if (desired && jobs.length - state.jobs.length + desired.intervals.length * 2 > 20) return { status: 'attention', reason: 'slots' };
      if (desired) {
        onEvent?.({ event: 'schedule_cutover_started', details: { intervalCount: desired.intervals.length, timezone: desired.timezone, generation: desired.generation } });
      }
      const cleared = await clearOwnedJobs();
      if (!cleared.ok) return cleared.result;
      if (desired === null) {
        if (cleared.remaining.some((job) => job.enable)) return { status: 'attention', reason: 'foreign-job' };
        await setOff();
        if (!safeOffConfiguration(await outlet.getConfig())) return { status: 'attention', reason: 'configuration' };
        if (!verifiedOff(await readSwitch())) return { status: 'attention', reason: 'plug-fault' };
        state = { ...state, desired: null, activeTrigger: null, activeOverride: null, retired: [] };
        await persist(state);
        return { status: 'stopped', output: false };
      }
      state = { ...state, retired: [] };
      await persist(state);
      for (const interval of desired.intervals) await create(false, interval.end);
      for (const interval of desired.intervals) await create(true, interval.start);
      for (const job of state.jobs.filter((item) => !item.on)) await change(job, true);
      if (safeTime(await outlet.getClock(), desired.timezone, nowMs, desired) === null) {
        onEvent?.({ event: 'schedule_edge_deferred', details: { timezone: desired.timezone } });
        return { status: 'pending', reason: 'clock-or-edge' };
      }
      for (const job of state.jobs.filter((item) => item.on)) await change(job, true);
      state = { ...state, desired: { ...desired, intervals: desired.intervals.map((item) => ({ ...item })) } };
      await persist(state);
      onEvent?.({ event: 'schedule_cutover_completed', details: { intervalCount: desired.intervals.length, jobCount: state.jobs.length, timezone: desired.timezone, generation: desired.generation } });
    }
    // Recheck the clock and pair before any relay correction, including after edits.
    target = safeTime(await outlet.getClock(), desired.timezone, nowMs, desired);
    if (target === null) {
      onEvent?.({ event: 'schedule_edge_deferred', details: { timezone: desired.timezone } });
      return { status: 'pending', reason: 'clock-or-edge' };
    }
    const latest = await currentJobs();
    if (!state.jobs.every((job) => sameJob(latest.find((item) => item.id === job.id), job)) ||
        latest.some((job) => job.enable && !state.jobs.some((owned) => owned.id === job.id))) {
      return { status: 'attention', reason: 'ownership' };
    }
    const output = await readSwitch();
    const hasTimer = output.timer_started_at != null || output.timer_duration != null;
    if (typeof output.output !== 'boolean' || (hasTimer && !matchesOwnedActiveTimer(output, effectiveOwnedTimer))) {
      return { status: 'attention', reason: 'timer' };
    }
    if (output.output !== target || hasTimer) {
      await write({ action: 'output', on: target }, () => outlet.setOutput(target, beforeSend), async () => {
        const after = await readSwitch();
        if (target && electricalFault(after)) await rejectUnsafeOn(outlet, after, null, onTelemetry);
        if (after.output !== target || after.timer_started_at != null || after.timer_duration != null) {
          throw new Error('output');
        }
        if (state.activeOverride || state.activeTrigger) {
          state = { ...state, activeOverride: null, activeTrigger: null };
        }
      }, async () => {
        if (target) {
          const jobs = await currentJobs();
          const count = desired.intervals.length;
          if (state.jobs.length !== count * 2 || !ownedEnabled(jobs, state, true, count) ||
              !ownedEnabled(jobs, state, false, count) || foreignEnabled(jobs, state)) {
            throw new Error('on-ownership');
          }
        }
        const started = nowMs();
        const clock = await outlet.getClock();
        const elapsed = Math.max(0, nowMs() - started);
        // Include the read duration and the client's bounded challenge/write deadline.
        if (elapsed > 10000 || safeTime(clock, desired.timezone, nowMs, desired, 11 + Math.ceil(elapsed / 1000)) !== target) {
          throw new Error('clock-or-edge');
        }
      });
      onEvent?.({ event: 'schedule_reconciled', details: { output: target, intervalCount: desired.intervals.length, timezone: desired.timezone } });
    } else if (state.activeOverride) {
      state = { ...state, activeOverride: null };
      await persist(state);
    }
    return { status: 'synced', output: target };
  } catch (err) {
    return mutating || state.inFlight ? { status: 'attention', reason: 'unknown-mutation' } :
      err?.message === 'plug-fault' ? { status: 'attention', reason: 'plug-fault' } :
      err?.message === 'on-ownership' ? { status: 'attention', reason: 'ownership' } :
      { status: 'pending', reason: ['clock-or-edge', 'intent-changed'].includes(err?.message) ? err.message : 'unavailable' };
  }
}

module.exports = {
  rejectUnsafeOn,
  stopUnsafeActivation,
  reconcileShelly,
  sameJob,
  matchingSchedule,
  foreignEnabled,
  validDesired,
  validJournal,
  validateDeviceJobs,
  matchesOwnedActiveTimer
};
