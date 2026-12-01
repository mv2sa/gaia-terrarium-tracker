'use strict';

const { randomBytes } = require('node:crypto');

function timespec(time) {
  const [hour, minute] = time.split(':').map(Number);
  return `0 ${minute} ${hour} * * *`;
}
function sameJob(actual, expected) {
  if (!actual || !expected || actual.id !== expected.id || actual.enable !== expected.enable ||
      actual.timespec !== expected.timespec || !Array.isArray(actual.calls) || actual.calls.length !== 1) return false;
  const call = actual.calls[0];
  const params = call?.params;
  return call.method === 'Switch.Set' && params?.id === 0 &&
    params.on === expected.on && params.tag === expected.tag &&
    Object.keys(params).sort().join(',') === 'id,on,tag';
}
function safeTime(clock, zone, nowMs, desired, margin = 0) {
  if (!Number.isFinite(clock.unixtime) || Math.abs(clock.unixtime * 1000 - nowMs()) > 60000 ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock.time || '')) return null;
  let local;
  try {
    local = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit',
      minute: '2-digit', hourCycle: 'h23' }).format(new Date(clock.unixtime * 1000));
  } catch (_) { return null; }
  if (local !== clock.time) return null;
  const minutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const current = minutes(local);
  const start = minutes(desired.start);
  const end = minutes(desired.end);
  const second = ((clock.unixtime % 60) + 60) % 60;
  const seconds = current * 60 + second;
  for (const edge of [start * 60, end * 60]) {
    const distance = Math.abs(seconds - edge);
    if (Math.min(distance, 86400 - distance) < 90 + margin) return null;
  }
  return start < end ? current >= start && current < end : current >= start || current < end;
}

async function reconcileShelly({ outlet, desired, journal, persist, nowMs = Date.now }) {
  if (!journal && desired === null) return { status: 'stopped' };
  if (journal?.inFlight) return { status: 'attention', reason: 'unknown-mutation' };
  if (!outlet || typeof persist !== 'function') return { status: 'pending', reason: 'unavailable' };
  if (journal && (journal.deviceId !== outlet.deviceId || !Array.isArray(journal.jobs))) {
    return { status: 'attention', reason: 'ownership' };
  }
  let state = journal || { deviceId: outlet.deviceId, jobs: [], desired: null, inFlight: null };
  if (state.retired !== undefined && (!Array.isArray(state.retired) || state.retired.some((item) =>
    !Number.isSafeInteger(item?.id) || item.id < 0 || !/^gaia[0-9a-f]{16}$/.test(item.tag || '')))) {
    return { status: 'attention', reason: 'ownership' };
  }
  if (state.jobs.length > 2 || new Set(state.jobs.map((job) => job?.id)).size !== state.jobs.length ||
      state.jobs.some((job) => !Number.isSafeInteger(job?.id) || job.id < 0 ||
        typeof job.on !== 'boolean' || typeof job.enable !== 'boolean' ||
        !/^gaia[0-9a-f]{16}$/.test(job.tag || '') || typeof job.timespec !== 'string')) {
    return { status: 'attention', reason: 'ownership' };
  }
  let mutating = false;
  async function write(marker, action, verify, preflight) {
    state = { ...state, inFlight: marker };
    await persist(state);
    if (preflight) {
      try {
        await preflight();
      } catch (error) {
        const cleared = { ...state, inFlight: null };
        await persist(cleared);
        state = cleared;
        throw error;
      }
    }
    mutating = true;
    const value = await action();
    await verify(value);
    state = { ...state, inFlight: null };
    await persist(state);
    mutating = false;
  }
  async function currentJobs() {
    const response = await outlet.listJobs();
    if (!Array.isArray(response?.jobs) || response.jobs.some((job) =>
      !job || typeof job !== 'object' || Array.isArray(job) ||
      !Number.isSafeInteger(job.id) || job.id < 0 || typeof job.enable !== 'boolean' ||
      typeof job.timespec !== 'string' || !Array.isArray(job.calls)) ||
      new Set(response.jobs.map((job) => job.id)).size !== response.jobs.length) throw new Error('invalid');
    return response.jobs;
  }
  async function verifyJob(job) {
    const jobs = await currentJobs();
    if (!sameJob(jobs.find((item) => item.id === job.id), job)) throw new Error('ownership');
  }
  async function change(job, enable) {
    const updated = { ...job, enable };
    await write({ action: 'update', id: job.id }, () => outlet.updateJob(job.id, enable), async () => {
      await verifyJob(updated);
      state = { ...state, jobs: state.jobs.map((j) => j.id === job.id ? updated : j) };
    }, async () => {
      const jobs = await currentJobs();
      if (!sameJob(jobs.find((item) => item.id === job.id), job)) throw new Error('ownership');
      if (job.on && enable) {
        const off = state.jobs.find((item) => !item.on && item.enable);
        if (!off || !sameJob(jobs.find((item) => item.id === off.id), off) ||
            jobs.some((item) => item.enable && !state.jobs.some((owned) => owned.id === item.id))) {
          throw new Error('ownership');
        }
      }
    });
  }
  async function setOff() {
    const output = await outlet.getSwitch();
    if (typeof output.output !== 'boolean' || output.timer_started_at != null || output.timer_duration != null) {
      throw new Error('invalid');
    }
    if (output.output) await write({ action: 'output', on: false }, () => outlet.setOutput(false), async () => {
      if ((await outlet.getSwitch()).output !== false) throw new Error('output');
    });
  }
  async function remove(job) {
    await write({ action: 'delete', id: job.id }, () => outlet.deleteJob(job.id), async () => {
      if ((await currentJobs()).some((item) => item.id === job.id)) throw new Error('delete');
      state = { ...state, jobs: state.jobs.filter((j) => j.id !== job.id),
        retired: [...(state.retired || []), { id: job.id, tag: job.tag }] };
    }, () => verifyJob(job));
  }
  async function create(on, time) {
    const job = { enable: false, timespec: timespec(time), on,
      tag: `gaia${randomBytes(8).toString('hex')}` };
    const spec = { enable: false, timespec: job.timespec,
      calls: [{ method: 'Switch.Set', params: { id: 0, on, tag: job.tag } }] };
    await write({ action: 'create', job }, () => outlet.createJob(spec), async (result) => {
      if (!Number.isSafeInteger(result.id) || result.id < 0) throw new Error('invalid');
      job.id = result.id;
      await verifyJob(job);
      state = { ...state, jobs: [...state.jobs, job] };
    });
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
      const initialSwitch = await outlet.getSwitch();
      if (typeof initialSwitch.output !== 'boolean' || initialSwitch.timer_started_at != null ||
          initialSwitch.timer_duration != null) return { status: 'attention', reason: 'timer' };
      const config = await outlet.getConfig();
      if (config.initial_state !== 'off' || config.auto_on !== false || config.auto_off !== false ||
          config.timezone !== desired.timezone) return { status: 'attention', reason: 'configuration' };
      target = safeTime(await outlet.getClock(), desired.timezone, nowMs, desired);
      if (target === null) return { status: 'pending', reason: 'clock-or-edge' };
    }
    const unchanged = desired && state.desired &&
      ['start', 'end', 'timezone', 'generation'].every((key) => desired[key] === state.desired[key]) &&
      state.jobs.length === 2 && state.jobs.every((job) => job.enable) &&
      state.jobs.some((job) => job.on && job.timespec === timespec(desired.start)) &&
      state.jobs.some((job) => !job.on && job.timespec === timespec(desired.end));
    if (!unchanged) {
      if (desired && jobs.length - state.jobs.length + 2 > 20) return { status: 'attention', reason: 'slots' };
      for (const job of state.jobs.filter((job) => job.on && job.enable)) await change(job, false);
      await setOff();
      for (const job of [...state.jobs].sort((a, b) => Number(b.on) - Number(a.on))) {
        if (job.enable) await change(job, false);
        await remove(state.jobs.find((entry) => entry.id === job.id));
      }
      const remaining = await currentJobs();
      if (remaining.some((job) => (state.retired || []).some(({ id, tag }) => job.id === id ||
        job.calls.some((call) => call?.params?.tag === tag)))) {
        return { status: 'attention', reason: 'ownership' };
      }
      if (desired === null) {
        if (remaining.some((job) => job.enable)) return { status: 'attention', reason: 'foreign-job' };
        await setOff();
        state = { ...state, desired: null, retired: [] };
        await persist(state);
        return { status: 'stopped', output: false };
      }
      state = { ...state, retired: [] };
      await persist(state);
      await create(false, desired.end);
      await create(true, desired.start);
      await change(state.jobs.find((job) => !job.on), true);
      if (safeTime(await outlet.getClock(), desired.timezone, nowMs, desired) === null) {
        return { status: 'pending', reason: 'clock-or-edge' };
      }
      await change(state.jobs.find((job) => job.on), true);
      state = { ...state, desired: { ...desired } };
      await persist(state);
    }
    // Recheck the clock and pair before any relay correction, including after edits.
    target = safeTime(await outlet.getClock(), desired.timezone, nowMs, desired);
    if (target === null) return { status: 'pending', reason: 'clock-or-edge' };
    const latest = await currentJobs();
    if (!state.jobs.every((job) => sameJob(latest.find((item) => item.id === job.id), job)) ||
        latest.some((job) => job.enable && !state.jobs.some((owned) => owned.id === job.id))) {
      return { status: 'attention', reason: 'ownership' };
    }
    const output = await outlet.getSwitch();
    if (typeof output.output !== 'boolean' || output.timer_started_at != null || output.timer_duration != null) {
      return { status: 'attention', reason: 'timer' };
    }
    if (output.output !== target) await write({ action: 'output', on: target }, () => outlet.setOutput(target), async () => {
      if ((await outlet.getSwitch()).output !== target) throw new Error('output');
    }, async () => {
      if (target) {
        const jobs = await currentJobs();
        const on = state.jobs.find((job) => job.on && job.enable);
        const off = state.jobs.find((job) => !job.on && job.enable);
        if (state.jobs.length !== 2 || !on || !off ||
            !sameJob(jobs.find((job) => job.id === on.id), on) ||
            !sameJob(jobs.find((job) => job.id === off.id), off) ||
            jobs.some((job) => job.enable && job.id !== on.id && job.id !== off.id)) {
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
    return { status: 'synced', output: target };
  } catch (_) {
    return mutating || state.inFlight ? { status: 'attention', reason: 'unknown-mutation' } :
      _?.message === 'on-ownership' ? { status: 'attention', reason: 'ownership' } :
      { status: 'pending', reason: _?.message === 'clock-or-edge' ? 'clock-or-edge' : 'unavailable' };
  }
}

module.exports = { reconcileShelly };
