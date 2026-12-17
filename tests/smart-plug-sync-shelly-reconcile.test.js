'use strict';

const { reconcileShelly } = require('../lib/smart-plug-sync/shelly-reconcile');

const now = Date.parse('2026-01-01T12:00:00Z');
const desired = { intervals: [{ start: '09:00', end: '17:00' }], timezone: 'UTC', generation: 'one' };
function fixture(output = false) {
  let journal = null;
  let jobs = [];
  let nextId = 1;
  const calls = [];
  const outlet = {
    deviceId: 'device',
    listJobs: jest.fn(async () => ({ jobs: structuredClone(jobs), rev: 1 })),
    getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
    getClock: jest.fn(async () => ({ time: '12:00', unixtime: now / 1000 })),
    getSwitch: jest.fn(async () => ({ id: 0, output, apower: output ? 8 : 0 })),
    createJob: jest.fn(async (job) => {
      calls.push(`create:${job.calls[0].params.on}`);
      const id = nextId++;
      jobs.push({ ...structuredClone(job), id });
      return { id, rev: 1 };
    }),
    updateJob: jest.fn(async (id, enable) => {
      const job = jobs.find((j) => j.id === id);
      calls.push(`enable:${job.calls[0].params.on}:${enable}`);
      job.enable = enable;
      return { rev: 1 };
    }),
    deleteJob: jest.fn(async (id) => {
      calls.push(`delete:${jobs.find((j) => j.id === id).calls[0].params.on}`);
      jobs = jobs.filter((j) => j.id !== id);
      return { rev: 1 };
    }),
    setOutput: jest.fn(async (on) => {
      calls.push(`output:${on}`);
      const was_on = output;
      output = on;
      return { was_on };
    }),
  };
  const persist = jest.fn(async (next) => { journal = structuredClone(next); });
  const run = (value = desired, checkIntent) => reconcileShelly({ outlet, desired: value, journal, persist,
    checkIntent, nowMs: () => now });
  return { outlet, persist, calls, run, getJournal: () => journal,
    addJob: (job) => { jobs.push(job); }, getJobs: () => jobs,
    setPhysical: (value) => { output = value; } };
}

test.each([
  [false, desired, true], [true, desired, true],
  [false, { ...desired, intervals: [{ start: '17:00', end: '09:00' }] }, false],
  [true, { ...desired, intervals: [{ start: '17:00', end: '09:00' }] }, false],
])('installs a safe pair and corrects output %s', async (initial, schedule, expected) => {
  const f = fixture(initial);
  expect(await f.run(schedule)).toEqual({ status: 'synced', output: expected });
  expect(f.calls.indexOf('enable:false:true')).toBeLessThan(f.calls.indexOf('enable:true:true'));
  expect(f.getJobs()).toHaveLength(2);
  expect(f.getJournal().inFlight).toBeNull();
  const calls = f.calls.length;
  expect(await f.run(schedule)).toEqual({ status: 'synced', output: expected });
  expect(f.calls).toHaveLength(calls);
});

test.each([desired, { kind: 'steady', output: true, generation: 'one' }])('post-ON fault triggers OFF and retains the fence for %j', async target => {
  const f = fixture();
  f.outlet.getSwitch.mockImplementation(async () => {
    const output = f.calls.at(-1) === 'output:true';
    return { output, errors: output ? ['overtemp'] : [], apower: output ? 8 : 0 };
  });
  expect(await f.run(target)).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(f.calls.slice(-2)).toEqual(['output:true', 'output:false']);
  expect(f.getJournal().inFlight).toMatchObject({ action: 'output', on: true });
});

test.each([{ errors: ['overtemp'] }, { errors: 'overtemp' }, { apower: 30 }])('electrical interlock inhibits ON (%j)', async fault => {
  const f = fixture();
  f.outlet.getSwitch.mockResolvedValue({ output: false, ...fault });
  for (const goal of [desired, { kind: 'steady', output: true, generation: 'one' }]) {
    expect(await f.run(goal)).toEqual({ status: 'attention', reason: 'plug-fault' });
  }
  expect(f.calls).toEqual([]);
});

test('an owned auto-ON pause is cancelled before a changed edge defers resume', async () => {
  const f = fixture();
  await f.run();
  const journal = f.getJournal();
  journal.activeOverride = { overrideId: 'test', output: false, duration: 40, startedAt: now / 1000 - 3 };
  f.setPhysical(false);
  const timer = { output: false, timer_started_at: now / 1000 - 3, timer_duration: 40 };
  f.outlet.getSwitch.mockResolvedValueOnce(timer).mockResolvedValueOnce(timer);
  const edited = { ...desired, generation: 'two', intervals: [{ start: '09:00', end: '12:00' }] };
  expect(await f.run(edited)).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.calls.at(-1)).toBe('output:false');
  expect(f.getJournal().activeOverride).toBeNull();
});

test.each(['auto_on', 'missing-power', 'unreadable'])('stop preserves OFF protection on %s', async scenario => {
  const f = fixture();
  await f.run();
  if (scenario === 'missing-power') f.outlet.getSwitch.mockImplementation(async () => ({ output: false }));
  if (scenario === 'auto_on') f.outlet.getConfig.mockResolvedValue({ initial_state: 'off', auto_on: true, auto_off: false });
  if (scenario === 'unreadable') f.outlet.getConfig.mockRejectedValue(new Error('unreadable'));
  expect((await f.run(null)).status).not.toBe('stopped');
  expect(f.getJobs()).toMatchObject([{ enable: true, calls: [{ params: { on: false } }] }]);
});

test('edit disables ON then verifies OFF before deleting and replacing jobs', async () => {
  const f = fixture();
  await f.run();
  f.calls.length = 0;
  expect((await f.run({ ...desired, intervals: [{ start: '09:00', end: '18:00' }], generation: 'two' })).status).toBe('synced');
  expect(f.calls.slice(0, 3)).toEqual(['enable:true:false', 'output:false', 'delete:true']);
  expect(f.calls.indexOf('enable:false:true')).toBeLessThan(f.calls.indexOf('enable:true:true'));
});

test('stops only after owned jobs are removed and relay is verified off', async () => {
  const f = fixture();
  await f.run();
  expect(await f.run(null)).toEqual({ status: 'stopped', output: false });
  expect(f.getJobs()).toEqual([]);
  expect(f.getJournal().inFlight).toBeNull();
});

test('fresh stop needs no outlet or persistence', async () => {
  expect(await reconcileShelly({ desired: null, journal: null })).toEqual({ status: 'stopped' });
});

test('requires an outlet and persistence before reconciling', async () => {
  expect(await reconcileShelly({ desired })).toEqual({ status: 'pending', reason: 'unavailable' });
  expect(await reconcileShelly({ desired, outlet: {} })).toEqual({ status: 'pending', reason: 'unavailable' });
});

test('foreign enabled jobs and identity drift are never modified', async () => {
  const f = fixture();
  f.addJob({ id: 90, enable: true, timespec: '*', calls: [] });
  expect((await f.run()).reason).toBe('foreign-job');
  expect(f.calls).toEqual([]);
  const g = fixture();
  await g.run();
  g.getJobs()[0].calls[0].params.tag = 'foreign';
  g.calls.length = 0;
  expect((await g.run()).reason).toBe('ownership');
  expect(g.calls).toEqual([]);
});

test('offline, unsafe config and unsynced clock do not write', async () => {
  const f = fixture();
  f.outlet.listJobs.mockRejectedValueOnce(new Error('offline'));
  expect((await f.run()).status).toBe('pending');
  f.outlet.getConfig.mockResolvedValueOnce({ initial_state: 'on', auto_on: false, auto_off: false, timezone: 'UTC' });
  expect((await f.run()).status).toBe('attention');
  f.outlet.getClock.mockResolvedValueOnce({ time: null, unixtime: null });
  expect((await f.run()).status).toBe('pending');
  expect(f.calls).toEqual([]);
});

test('ambiguous write leaves durable marker and never retries after restart', async () => {
  const f = fixture();
  f.outlet.createJob.mockRejectedValueOnce(new Error('lost reply'));
  expect((await f.run()).status).toBe('attention');
  expect(f.getJournal().inFlight.action).toBe('create');
  expect((await f.run()).reason).toBe('unknown-mutation');
  expect(f.outlet.createJob).toHaveBeenCalledTimes(1);
});

test('partial mutation response is quarantined and foreign disabled jobs survive', async () => {
  const f = fixture();
  f.addJob({ id: 90, enable: false, timespec: '*', calls: [] });
  const create = f.outlet.createJob.getMockImplementation();
  f.outlet.createJob.mockImplementationOnce(async (job) => {
    await create(job);
    return {};
  });
  expect((await f.run()).status).toBe('attention');
  expect(f.getJournal().inFlight.action).toBe('create');
  expect(f.getJobs().some((job) => job.id === 90)).toBe(true);
  expect((await f.run(null)).status).toBe('attention');
});

test('timezone mismatch and edge proximity refuse writes', async () => {
  const f = fixture();
  f.outlet.getConfig.mockResolvedValueOnce({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'Europe/London' });
  expect((await f.run()).reason).toBe('configuration');
  expect((await f.run({ ...desired, intervals: [{ start: '12:00', end: '17:00' }] })).reason).toBe('clock-or-edge');
  expect(f.calls).toEqual([]);
});

test('stop rechecks relay after deletion and preserves a disabled foreign job', async () => {
  const f = fixture();
  await f.run();
  f.addJob({ id: 90, enable: false, timespec: '*', calls: [] });
  const del = f.outlet.deleteJob.getMockImplementation();
  f.outlet.deleteJob.mockImplementation(async (id) => {
    const result = await del(id);
    if (f.getJobs().length === 1) f.setPhysical(true);
    return result;
  });
  f.calls.length = 0;
  expect(await f.run(null)).toEqual({ status: 'stopped', output: false });
  expect(f.calls.filter((call) => call === 'output:false')).toHaveLength(2);
  expect(f.getJobs().map((job) => job.id)).toEqual([90]);
});

test('stop refuses a retired tag that reappears under another ID', async () => {
  const f = fixture();
  await f.run();
  const tag = f.getJobs()[0].calls[0].params.tag;
  const del = f.outlet.deleteJob.getMockImplementation();
  f.outlet.deleteJob.mockImplementation(async (id) => {
    const result = await del(id);
    if (!f.getJobs().length) f.addJob({ id: 90, enable: false, timespec: '*',
      calls: [{ method: 'Switch.Set', params: { id: 0, on: false, tag } }] });
    return result;
  });
  expect(await f.run(null)).toEqual({ status: 'attention', reason: 'ownership' });
  expect(f.getJobs()).toHaveLength(1);
  expect(f.getJournal().retired).toHaveLength(2);
});

test('stop refuses a foreign job enabled during final teardown', async () => {
  const f = fixture();
  await f.run();
  f.addJob({ id: 90, enable: false, timespec: '*', calls: [] });
  const del = f.outlet.deleteJob.getMockImplementation();
  f.outlet.deleteJob.mockImplementation(async (id) => {
    const result = await del(id);
    if (f.getJobs().length === 1) f.getJobs()[0].enable = true;
    return result;
  });
  expect(await f.run(null)).toEqual({ status: 'attention', reason: 'foreign-job' });
  expect(f.getJobs()).toEqual([{ id: 90, enable: true, timespec: '*', calls: [] }]);
  expect(f.getJournal().retired).toHaveLength(2);
  expect(f.getJournal().desired).toEqual(desired);
});

test.each(['update', 'delete'])('checks exact ownership immediately before %s', async (action) => {
  const f = fixture();
  await f.run();
  const persist = f.persist.getMockImplementation();
  let changed = false;
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    if (!changed && journal.inFlight?.action === action) {
      changed = true;
      f.getJobs().find((job) => job.id === journal.inFlight.id).calls[0].params.tag = 'foreign';
    }
  });
  const before = f.outlet[action === 'update' ? 'updateJob' : 'deleteJob'].mock.calls.length;
  expect((await f.run(null)).status).toBe('pending');
  expect(f.outlet[action === 'update' ? 'updateJob' : 'deleteJob'].mock.calls.length).toBe(before);
  expect(f.getJournal().inFlight).toBeNull();
});

test.each(['off-drift', 'foreign'])('checks OFF ownership and foreign jobs before enabling ON: %s', async (kind) => {
  const f = fixture();
  const persist = f.persist.getMockImplementation();
  let changed = false;
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    const on = journal.jobs.find((job) => job.on);
    if (!changed && journal.inFlight?.action === 'update' && on?.id === journal.inFlight.id) {
      changed = true;
      if (kind === 'off-drift') f.getJobs().find((job) => !job.calls[0].params.on).timespec = 'different';
      else f.addJob({ id: 90, enable: true, timespec: '*', calls: [] });
    }
  });
  expect((await f.run()).status).toBe('pending');
  expect(f.calls).not.toContain('enable:true:true');
});

test('clock is read again after diagnostics and before correcting an ON state', async () => {
  const f = fixture();
  const near = { ...desired, intervals: [{ start: '09:00', end: '12:02' }] };
  expect((await f.run(near)).status).toBe('synced');
  f.setPhysical(false);
  const before = f.outlet.setOutput.mock.calls.length;
  f.outlet.getClock.mockResolvedValueOnce({ time: '12:00', unixtime: now / 1000 })
    .mockResolvedValueOnce({ time: '12:00', unixtime: now / 1000 })
    .mockResolvedValueOnce({ time: '12:00', unixtime: now / 1000 + 31 });
  expect(await f.run(near)).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.outlet.setOutput).toHaveBeenCalledTimes(before);
  expect(f.getJournal().inFlight).toBeNull();
});

test.each(['off-drift', 'foreign'])('refuses direct ON on late %s', async (kind) => {
  const f = fixture();
  await f.run();
  f.setPhysical(false);
  const before = f.outlet.setOutput.mock.calls.length;
  const persist = f.persist.getMockImplementation();
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    if (journal.inFlight?.action === 'output' && journal.inFlight.on) {
      if (kind === 'off-drift') f.getJobs().find((job) => !job.calls[0].params.on).timespec = 'different';
      else f.addJob({ id: 90, enable: true, timespec: '*', calls: [] });
    }
  });
  expect(await f.run()).toEqual({ status: 'attention', reason: 'ownership' });
  expect(f.outlet.setOutput).toHaveBeenCalledTimes(before);
  expect(f.getJournal().inFlight).toBeNull();
  expect(f.getJobs().find((job) => job.id === 90)?.enable).toBe(kind === 'foreign' ? true : undefined);
});

test.each([null, 42, [{ id: 1, enable: false, timespec: '*', calls: [] },
  { id: 1, enable: true, timespec: '*', calls: [] }]])('rejects malformed or duplicate schedule rows', async (rows) => {
  const f = fixture();
  f.outlet.listJobs.mockResolvedValueOnce({ jobs: Array.isArray(rows) ? rows : [rows], rev: 1 });
  expect((await f.run()).status).toBe('pending');
  expect(f.calls).toEqual([]);
});

test('installs and edits multiple intervals with all OFF jobs enabled before any ON', async () => {
  const f = fixture();
  const schedule = { ...desired, intervals: [{ start: '02:00', end: '04:00' },
    { start: '09:00', end: '17:00' }, { start: '20:00', end: '01:00' }] };
  expect(await f.run(schedule)).toEqual({ status: 'synced', output: true });
  expect(f.calls.slice(0, 6)).toEqual(['create:false', 'create:false', 'create:false',
    'create:true', 'create:true', 'create:true']);
  expect(f.calls.lastIndexOf('enable:false:true')).toBeLessThan(f.calls.indexOf('enable:true:true'));
  f.calls.length = 0;
  expect((await f.run(schedule)).status).toBe('synced');
  expect(f.calls).toEqual([]);
  expect((await f.run({ ...schedule, generation: 'two' })).status).toBe('synced');
  expect(f.calls.slice(0, 4)).toEqual(['enable:true:false', 'enable:true:false', 'enable:true:false', 'output:false']);
  expect((await f.run(null)).status).toBe('stopped');
});

test.each([
  undefined, {}, { ...desired, intervals: [] }, { ...desired, intervals: Array(11).fill(desired.intervals[0]) },
  { ...desired, timezone: '' }, { ...desired, generation: '' }, { ...desired, generation: 1 },
  { ...desired, intervals: [null] }, { ...desired, intervals: [{ start: 'bad', end: '17:00' }] },
  { ...desired, intervals: [{ start: '09:00', end: 'bad' }] },
  { ...desired, intervals: [{ start: '09:00', end: '09:00' }] },
  { ...desired, intervals: [{ start: '09:00', end: '11:00' }, { start: '09:00', end: '12:00' }] },
  { ...desired, intervals: [{ start: '09:00', end: '11:00' }, { start: '10:00', end: '11:00' }] },
  { ...desired, intervals: [{ start: '09:00', end: '11:00' }, { start: '10:00', end: '12:00' }] },
])('rejects invalid desired schedule %#', async (value) => {
  const f = fixture();
  expect(await reconcileShelly({ outlet: f.outlet, desired: value, persist: f.persist })).toEqual({
    status: 'attention', reason: 'invalid-desired',
  });
  expect(f.calls).toEqual([]);
});

test('rejects invalid ownership journal and excessive owned jobs', async () => {
  const f = fixture();
  const run = (journal) => reconcileShelly({ outlet: f.outlet, desired, journal, persist: f.persist });
  for (const journal of [
    { deviceId: 'other', jobs: [] }, { deviceId: 'device', jobs: null },
    { deviceId: 'device', jobs: [], retired: null },
    { deviceId: 'device', jobs: [], retired: [{ id: -1, tag: 'bad' }] },
    { deviceId: 'device', jobs: [null] },
    { deviceId: 'device', jobs: Array.from({ length: 21 }, (_, id) => ({ id })) },
  ]) expect(await run(journal)).toEqual({ status: 'attention', reason: 'ownership' });
});

test('rejects unsafe clocks, timers, and insufficient slots', async () => {
  const f = fixture();
  f.outlet.getClock.mockResolvedValueOnce({ time: '12:00', unixtime: now / 1000 });
  f.outlet.getConfig.mockResolvedValueOnce({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'bad-zone' });
  expect((await f.run({ ...desired, timezone: 'bad-zone' })).reason).toBe('clock-or-edge');
  f.outlet.getSwitch.mockResolvedValueOnce({ output: false, timer_duration: 1 });
  expect((await f.run()).reason).toBe('timer');
  for (let id = 100; id < 119; id++) f.addJob({ id, enable: false, timespec: '*', calls: [] });
  expect((await f.run()).reason).toBe('slots');
});

test('stops when relay timer appears during teardown', async () => {
  const f = fixture();
  await f.run();
  f.outlet.getSwitch.mockResolvedValueOnce({ output: true, timer_started_at: 1 });
  expect((await f.run(null)).status).toBe('pending');
});

test('rechecks clock after enabling OFF jobs', async () => {
  const f = fixture();
  f.outlet.getClock.mockResolvedValueOnce({ time: '12:00', unixtime: now / 1000 })
    .mockResolvedValueOnce({ time: '12:01', unixtime: now / 1000 });
  expect(await f.run()).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.calls).not.toContain('enable:true:true');
});

test.each(['job', 'timer'])('detects late %s drift', async (kind) => {
  const f = fixture();
  const persist = f.persist.getMockImplementation();
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    if (journal.desired && !journal.inFlight) {
      if (kind === 'job') f.getJobs()[0].timespec = 'drift';
      else f.outlet.getSwitch.mockResolvedValueOnce({ output: false, timer_duration: 1 });
    }
  });
  expect((await f.run()).reason).toBe(kind === 'job' ? 'ownership' : 'timer');
});

test('checks every OFF job before enabling any multi-interval ON job', async () => {
  const f = fixture();
  const schedule = { ...desired, intervals: [{ start: '02:00', end: '04:00' }, desired.intervals[0]] };
  const persist = f.persist.getMockImplementation();
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    const on = journal.jobs.find((job) => job.on);
    if (journal.inFlight?.action === 'update' && journal.inFlight.id === on?.id) {
      f.getJobs()[1].timespec = 'drift';
    }
  });
  expect((await f.run(schedule)).status).toBe('pending');
  expect(f.calls).not.toContain('enable:true:true');
});

test('checks edges of every interval including across midnight', async () => {
  const f = fixture();
  const schedule = { ...desired, intervals: [{ start: '20:00', end: '02:00' },
    { start: '12:01', end: '13:00' }] };
  expect(await f.run(schedule)).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.calls).toEqual([]);
});

test('spring-forward edge is guarded by real elapsed time', async () => {
  const f = fixture();
  const instant = Date.parse('2026-03-08T06:59:30Z');
  f.outlet.getConfig.mockResolvedValue({ initial_state: 'off', auto_on: false, auto_off: false,
    timezone: 'America/New_York' });
  f.outlet.getClock.mockResolvedValue({ time: '01:59', unixtime: instant / 1000 });
  const schedule = { intervals: [{ start: '23:00', end: '03:00' }],
    timezone: 'America/New_York', generation: 'dst' };
  expect(await reconcileShelly({ outlet: f.outlet, desired: schedule, persist: f.persist,
    nowMs: () => instant })).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.outlet.setOutput).not.toHaveBeenCalled();
  expect(f.outlet.updateJob).not.toHaveBeenCalled();
});

test.each([
  ['2026-03-08T12:00:00Z', '02:30'],
  ['2026-11-01T12:00:00Z', '01:30'],
])('rejects missing or ambiguous wall edges around %s', async (date, edge) => {
  const f = fixture();
  const instant = Date.parse(date);
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(instant));
  f.outlet.getConfig.mockResolvedValue({ initial_state: 'off', auto_on: false, auto_off: false,
    timezone: 'America/New_York' });
  f.outlet.getClock.mockResolvedValue({ time: local, unixtime: instant / 1000 });
  expect(await reconcileShelly({ outlet: f.outlet, desired: { intervals: [{ start: edge, end: '10:00' }],
    timezone: 'America/New_York', generation: 'dst' }, persist: f.persist, nowMs: () => instant }))
    .toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.calls).toEqual([]);
});

test('rechecks clock before each ON job during a multi-interval cutover', async () => {
  const f = fixture();
  const schedule = { ...desired, intervals: [{ start: '02:00', end: '04:00' },
    { start: '09:00', end: '12:02' }] };
  const safe = { time: '12:00', unixtime: now / 1000 };
  const near = { time: '12:00', unixtime: now / 1000 + 31 };
  f.outlet.getClock.mockResolvedValueOnce(safe).mockResolvedValueOnce(safe)
    .mockResolvedValueOnce(safe).mockResolvedValueOnce(near);
  expect(await f.run(schedule)).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(f.calls.filter((call) => call === 'enable:true:true')).toHaveLength(1);
});

test('checks clock after the ON mutation marker is persisted', async () => {
  const f = fixture();
  const persist = f.persist.getMockImplementation();
  let onId;
  f.persist.mockImplementation(async (journal) => {
    await persist(journal);
    const job = journal.jobs.find((item) => item.on);
    if (job && journal.inFlight?.action === 'update' && journal.inFlight.id === job.id) {
      onId = job.id;
      f.outlet.getClock.mockResolvedValue({ time: '12:00', unixtime: now / 1000 + 31 });
    }
  });
  const schedule = { ...desired, intervals: [{ start: '09:00', end: '12:02' }] };
  expect(await f.run(schedule)).toEqual({ status: 'pending', reason: 'clock-or-edge' });
  expect(onId).toBeDefined();
  expect(f.outlet.updateJob).not.toHaveBeenCalledWith(onId, true);
  expect(f.getJournal().inFlight).toBeNull();
});

test('intent change before cutover performs no device mutations', async () => {
  const f = fixture();
  expect(await f.run(desired, async () => false)).toEqual({ status: 'pending', reason: 'intent-changed' });
  expect(f.calls).toEqual([]);
  expect(f.persist).not.toHaveBeenCalled();
});

test('intent change after mutation marker clears it and sends no further RPCs', async () => {
  const f = fixture();
  const checkIntent = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
  expect(await f.run(desired, checkIntent)).toEqual({ status: 'pending', reason: 'intent-changed' });
  expect(f.calls).toEqual(['create:false']);
  expect(f.getJournal().inFlight).toBeNull();
  expect(f.outlet.createJob).toHaveBeenCalledTimes(1);
  expect(f.outlet.updateJob).not.toHaveBeenCalled();
  expect(f.outlet.setOutput).not.toHaveBeenCalled();
});

test.each(['createJob', 'updateJob', 'setOutput'])('clears the marker on pre-send %s abort', async (method) => {
  const f = fixture();
  if (method === 'setOutput') {
    await f.run();
    f.setPhysical(false);
  }
  const hook = jest.fn(async () => true);
  f.outlet[method].mockImplementationOnce(async (...args) => {
    expect(args[args.length - 1]).toBe(hook);
    throw Object.assign(new Error('aborted'), { code: 'aborted' });
  });
  expect(await f.run(desired, hook)).toEqual({ status: 'pending', reason: 'intent-changed' });
  expect(f.getJournal().inFlight).toBeNull();
});
