'use strict';

const { reconcileShelly } = require('../lib/smart-plug-sync/shelly-reconcile');

const now = Date.parse('2026-01-01T12:00:00Z');
const desired = { start: '09:00', end: '17:00', timezone: 'UTC', generation: 'one' };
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
    getSwitch: jest.fn(async () => ({ id: 0, output })),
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
  const run = (value = desired) => reconcileShelly({ outlet, desired: value, journal, persist, nowMs: () => now });
  return { outlet, persist, calls, run, getJournal: () => journal,
    addJob: (job) => { jobs.push(job); }, getJobs: () => jobs,
    setPhysical: (value) => { output = value; } };
}

test.each([
  [false, desired, true], [true, desired, true],
  [false, { ...desired, start: '17:00', end: '09:00' }, false],
  [true, { ...desired, start: '17:00', end: '09:00' }, false],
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

test('edit disables ON then verifies OFF before deleting and replacing jobs', async () => {
  const f = fixture();
  await f.run();
  f.calls.length = 0;
  expect((await f.run({ ...desired, end: '18:00', generation: 'two' })).status).toBe('synced');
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
  expect((await f.run({ ...desired, start: '12:00' })).reason).toBe('clock-or-edge');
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
  const near = { ...desired, end: '12:02' };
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
