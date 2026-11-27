'use strict';

const { runProbe } = require('../scripts/local-ci/ae02/probe');
const { fixture } = require('./helpers/local-ci-ae02-state-fixture');
const { acquireHeavyRunLease } = require('../scripts/local-ci/resource-readiness');
const id = 'c'.repeat(32);
const contention = 'Another local-CI heavy run is already running or ownership is unknown and blocks snapshot admission; no shared data was changed.';
let f;
beforeEach(() => { f = fixture(); f.store.reserve(id); f.store.confirm(id); });
afterEach(() => f.cleanup());

function ready() {
  return { version: 1, status: 'conditional',
    disk: { status: 'sufficient', freeBytes: 999, requiredBytes: 1 },
    inodes: { status: 'sufficient', freeInodes: 999, requiredInodes: 1 },
    storage: { status: 'available', performanceClass: 'solid-state' },
    quota: { visibility: 'unavailable', status: 'unknown' }, admission: { status: 'clear' } };
}

test('waits 60 seconds and releases before completing', async () => {
  let tick = 0;
  const result = await runProbe({ store: f.store, id, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall, sleep: async ms => { tick += ms; f.advance(ms); }, observe: ready,
    acquire: () => acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) })
  } });
  expect(tick).toBe(60000);
  expect(result.requests[0].phase).toBe('completed');
  expect(result.performed).toBe(true);
  const acquire = jest.fn();
  const replay = await runProbe({ store: f.store, id, testDeps: { acquire } });
  expect(replay.requests[0].phase).toBe('completed');
  expect(replay.performed).toBe(false);
  expect(acquire).not.toHaveBeenCalled();
});

test('unknown native ownership never starts', async () => {
  const acquire = jest.fn();
  await expect(runProbe({ store: f.store, id, testDeps: { monotonic: () => 0, wall: () => f.clock().wall,
    observe: () => ({ ...ready(), admission: { status: 'unknown' } }), acquire } }))
    .rejects.toMatchObject({ code: 'ADMISSION_UNKNOWN' });
  expect(acquire).not.toHaveBeenCalled();
});

test('later dispatch is refused promptly without acquiring or disturbing predecessor', async () => {
  const later = 'd'.repeat(32);
  f.store.reserve(later); f.store.confirm(later);
  const acquire = jest.fn();
  const result = await runProbe({ store: f.store, id: later, testDeps: {
    wall: () => f.clock().wall, acquire, observe: jest.fn(), sleep: jest.fn()
  } });
  expect(result.requests[0]).toMatchObject({ phase: 'refused', reason: 'fifo' });
  expect(result.performed).toBe(false);
  expect(acquire).not.toHaveBeenCalled();
  expect(f.store.status(id).requests[0]).toMatchObject({ phase: 'queued', position: 1 });
});

test('later submitting dispatch refuses immediately and late acknowledgement cannot revive it', async () => {
  const later = 'e'.repeat(32);
  f.store.reserve(later);
  const acquire = jest.fn(), sleep = jest.fn();
  const result = await runProbe({ store: f.store, id: later, testDeps: {
    wall: () => f.clock().wall, acquire, sleep, observe: jest.fn()
  } });
  expect(result).toMatchObject({ performed: false, requests: [{ phase: 'refused', reason: 'fifo' }] });
  expect(acquire).not.toHaveBeenCalled();
  expect(sleep).not.toHaveBeenCalled();
  expect(f.store.confirm(later).requests[0].phase).toBe('refused');
  expect(f.store.status(id).requests[0]).toMatchObject({ phase: 'queued', position: 1 });
});

test('readiness polling does not rewrite state before deadline', async () => {
  let tick = 0;
  const fs = require('fs');
  const path = require('path');
  const file = path.join(f.store.directory, 'state.json');
  const before = fs.statSync(file).ino;
  await runProbe({ store: f.store, id, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall,
    sleep: async ms => { expect(fs.statSync(file).ino).toBe(before); tick += ms; f.advance(ms); },
    observe: ready,
    acquire: () => acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) })
  } });
});

test('verified contention resets the readiness streak before a fresh acquisition', async () => {
  let tick = 0, active = false;
  const attempts = [];
  const result = await runProbe({ store: f.store, id, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall,
    sleep: async ms => { tick += ms; f.advance(ms); },
    observe: () => {
      if (active) { active = false; return { ...ready(), admission: { status: 'active' } }; }
      return ready();
    },
    acquire: () => {
      attempts.push(tick);
      if (attempts.length === 1) { active = true; throw new Error(contention); }
      return acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
    }
  } });
  expect(attempts).toEqual([60000, 121000]);
  expect(result).toMatchObject({ performed: true, requests: [{ phase: 'completed' }] });
});

test.each(['unknown', 'unexpected'])('contention %s fails closed without retry', async kind => {
  let tick = 0, attempt = false;
  const acquire = jest.fn(() => { attempt = true; throw new Error(kind === 'unknown' ? contention : 'partial acquisition'); });
  await expect(runProbe({ store: f.store, id, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall,
    sleep: async ms => { tick += ms; f.advance(ms); }, acquire,
    observe: () => attempt ? { ...ready(), admission: { status: 'unknown' } } : ready()
  } })).rejects.toMatchObject({ code: kind === 'unknown' ? 'ADMISSION_UNKNOWN' : 'ADMISSION_UNAVAILABLE' });
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(f.store.status(id).requests[0].phase).toBe('queued');
});

test('uncertain release retains the running blocker', async () => {
  let tick = 0, realRelease;
  await expect(runProbe({ store: f.store, id, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall,
    sleep: async ms => { tick += ms; f.advance(ms); }, observe: ready,
    acquire: () => {
      realRelease = acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) });
      const release = () => { throw new Error('uncertain release'); };
      release.admission = realRelease.admission;
      return release;
    }
  } })).rejects.toMatchObject({ code: 'RELEASE_UNCONFIRMED' });
  expect(f.store.status(id).requests[0].phase).toBe('running');
  realRelease();
});

test('later still-valid probe proceeds after expired queued predecessor', async () => {
  f.advance(3600000);
  const later = 'f'.repeat(32);
  f.store.reserve(later); f.store.confirm(later);
  f.advance(3600000);
  let tick = 0;
  const result = await runProbe({ store: f.store, id: later, testDeps: {
    monotonic: () => tick, wall: () => f.clock().wall,
    sleep: async ms => { tick += ms; f.advance(ms); }, observe: ready,
    acquire: () => acquireHeavyRunLease({ leasePath: f.leasePath, processObserver: () => ({ status: 'clear' }) })
  } });
  expect(result).toMatchObject({ performed: true, requests: [{ phase: 'completed' }] });
  expect(f.store.status(id).requests[0]).toMatchObject({ phase: 'expired', reason: 'deadline' });
});
