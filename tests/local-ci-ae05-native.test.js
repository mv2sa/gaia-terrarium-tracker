'use strict';

const fs = require('node:fs');
const { createQualification } = require('../scripts/local-ci/ae05/qualify');
const { createSlotRegistry } = require('../scripts/local-ci/ae05/slot-binding');
const containment = require('../scripts/local-ci/ae05/slot-containment');
const { acquireQualificationLease, observeQualificationAdmission } = require('../scripts/local-ci/resource-readiness');

const GIB = 1024 ** 3;
const good = {
  memAvailableBytes: 8 * GIB, swapTotalBytes: 0, swapFreeBytes: 0, swapOutPages: 10,
  memorySomeAvg10: 0, memoryFullAvg10: 0, storageReady: true,
};
const pin = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'].map(key => [key, 'a'.repeat(40)]));
const entry = (digit, slot) => ({
  request: { id: digit.repeat(32), cwd: `/checkout-${digit}`, scratchParent: `/scratch-${digit}`,
    candidate: pin, expiresAt: 10000000, runtimeMs: 3600000 },
  requiredRAM: GIB, slot,
});
const terminal = (outcome, digit) => ({ outcome, cleanup: 'confirmed', nativeRunId: digit.repeat(32) });
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness(entries, options = {}) {
  let time = 0;
  let pressure = good;
  const events = [];
  const runs = [];
  const confirmBase = jest.fn(async () => true);
  const native = { run: jest.fn((request, slot, { signal, beforeHeavyWork, onExecution }) => {
    const result = deferred();
    runs.push({ request, slot, signal, beforeHeavyWork, onExecution, result });
    return result.promise;
  }) };
  const qualification = createQualification({
    entries, capacity: 2, persist: event => events.push(event), sample: () => pressure,
    confirmBase, native, now: () => 0, monotonic: () => time, ...options,
  });
  return {
    qualification, runs, events, confirmBase, native,
    pressure: value => { pressure = value; },
    jump: value => { time += value; },
    advance: async (count = 12) => {
      for (let i = 0; i < count; i++) { time += 5000; await qualification.tick(); }
    },
  };
}

describe('native capability boundaries', () => {
  test('rejects forged slots and registry bindings without a real master without probing leases', () => {
    const probes = ['lstatSync', 'statSync', 'readFileSync', 'mkdirSync'].map(name =>
      jest.spyOn(fs, name).mockImplementation(() => { throw new Error('unexpected host probe'); }));
    const errors = [];
    let calls;
    try {
      const binding = createSlotRegistry({}).bind({ slot: 1, cwd: '/fake', scratchParent: '/fake',
        leasePath: '/fake/slot.lease', containment: {} });
      for (const action of [acquireQualificationLease, observeQualificationAdmission]) {
        for (const value of [{}, binding]) {
          try { action(value); errors.push(null); } catch (error) { errors.push(error.message); }
        }
      }
      calls = probes.map(probe => probe.mock.calls.length);
    } finally { probes.forEach(probe => probe.mockRestore()); }
    expect(errors).toEqual(['AE05_SLOT_UNRECOGNIZED', 'AE05_MASTER_LEASE_REQUIRED',
      'AE05_SLOT_UNRECOGNIZED', 'AE05_MASTER_LEASE_REQUIRED']);
    expect(calls).toEqual([0, 0, 0, 0]);
  });

  test('rejects invalid cgroup paths and forged capabilities before host probes', async () => {
    const probes = ['lstatSync', 'statfsSync', 'realpathSync', 'openSync', 'mkdirSync', 'writeFileSync'].map(name =>
      jest.spyOn(fs, name).mockImplementation(() => { throw new Error('unexpected host probe'); }));
    try {
      for (const parent of ['/tmp/fake', '/sys/fs/cgroup/../escape', '/sys/fs/cgroup']) {
        expect(() => containment.createSlotContainment(parent, 1)).toThrow('AE05_SCOPE_PARENT');
      }
      expect(() => containment.createSlotContainment('/sys/fs/cgroup/test', 3)).toThrow('AE05_SCOPE_PARENT');
      expect(() => containment.containsSlotProcess({}, 1)).toThrow('AE05_SCOPE_UNRECOGNIZED');
      expect(() => containment.assertSlotEmpty({})).toThrow('AE05_SCOPE_UNRECOGNIZED');
      expect(() => containment.placeInSlot({}, process.pid, '1')).toThrow('AE05_SCOPE_UNRECOGNIZED');
      await expect(containment.settleSlotContainment({}, true)).rejects.toThrow('AE05_SCOPE_UNRECOGNIZED');
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    } finally { probes.forEach(probe => probe.mockRestore()); }
  });
});

describe('qualification orchestration', () => {
  test('reserves full peer RAM for admission and already-claimed phase checks until settlement', async () => {
    const first = entry('1', 1), second = entry('2', 2);
    first.requiredRAM = second.requiredRAM = 8 * GIB;
    const h = harness([first, second]);
    h.pressure({ ...good, memAvailableBytes: 12 * GIB });
    const firstDone = h.qualification.onRun(first.request.id);
    const secondDone = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance();
    expect(h.runs).toHaveLength(1);
    await h.advance(15);
    expect(h.runs).toHaveLength(1);
    h.pressure({ ...good, memAvailableBytes: 20 * GIB });
    await h.advance(13);
    expect(h.runs).toHaveLength(2);
    h.pressure({ ...good, memAvailableBytes: 12 * GIB });
    await expect(h.runs[0].beforeHeavyWork('run')).rejects.toThrow('AE05_PRESSURE_NOT_READY');
    h.runs[1].result.resolve(terminal('passed', 'b'));
    await expect(secondDone).resolves.toBe('passed');
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(firstDone).resolves.toBe('passed');
  });

  test('peer reservation is released only on confirmed settlement', async () => {
    const first = entry('1', 1), second = entry('2', 2);
    first.requiredRAM = second.requiredRAM = 8 * GIB;
    const h = harness([first, second]);
    h.pressure({ ...good, memAvailableBytes: 12 * GIB });
    const firstDone = h.qualification.onRun(first.request.id);
    const secondDone = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance(26);
    expect(h.runs).toHaveLength(1);
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await firstDone;
    await h.qualification.tick();
    await h.advance();
    expect(h.runs).toHaveLength(2);
    h.runs[1].result.resolve(terminal('passed', 'b'));
    await secondDone;
  });

  test('revalidates base after pressure renewal, not before the 60-second wait', async () => {
    const item = entry('1', 1);
    let h;
    let baseMatches = true;
    h = harness([item], { waitForSample: async () => { baseMatches = false; h.jump(5000); } });
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    h.jump(5001);
    const confirmLaunch = jest.fn(async () => baseMatches);
    await expect(h.runs[0].beforeHeavyWork('run', { confirmLaunch }))
      .rejects.toThrow('AE05_LAUNCH_CONFIRMATION_FAILED');
    expect(confirmLaunch).toHaveBeenCalledTimes(1);
    h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
    await done;
  });

  test.each(['missing quota', 'sampling gap', 'eligible'])(
    'rechecks pressure after asynchronous launch confirmation: %s', async condition => {
      const item = entry('1', 1);
      const h = harness([item]);
      const done = h.qualification.onRun(item.request.id);
      await h.qualification.tick();
      await h.advance();
      const confirmLaunch = async () => {
        if (condition === 'missing quota') h.pressure({ ...good, storageReady: undefined });
        if (condition === 'sampling gap') h.jump(5001);
        return true;
      };
      const check = h.runs[0].beforeHeavyWork('run', { confirmLaunch });
      if (condition === 'eligible') await expect(check).resolves.toBeUndefined();
      else await expect(check).rejects.toThrow('AE05_PRESSURE_NOT_READY');
      h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
      await done;
    },
  );

  test.each(['false', 'error', 'deadline'])(
    'final launch confirmation fails closed on %s', async condition => {
      const item = entry('1', 1);
      let wall = 0;
      const h = harness([item], { now: () => wall });
      const done = h.qualification.onRun(item.request.id);
      await h.qualification.tick();
      await h.advance();
      const confirmLaunch = async () => {
        if (condition === 'error') throw new Error('network error');
        if (condition === 'deadline') wall = item.request.expiresAt;
        return condition !== 'false';
      };
      await expect(h.runs[0].beforeHeavyWork('run', { confirmLaunch })).rejects.toThrow(
        condition === 'deadline' ? 'AE05_PRESSURE_NOT_READY' : 'AE05_LAUNCH_CONFIRMATION_FAILED',
      );
      h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
      await done;
    },
  );

  test('persists execution time supplied by runner, not callback delivery time', async () => {
    const item = entry('1', 1);
    const h = harness([item]);
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    h.jump(12345);
    h.runs[0].onExecution('native-start', 1234);
    expect(h.events.find(event => event.kind === 'native-start').at).toBe(1234);
    expect(() => h.runs[0].onExecution('native-execution-end', NaN)).toThrow('AE05_EXECUTION_TIME_INVALID');
    h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
    await done;
  });

  test.each(['missing quota', 'sampling gap'])(
    'fresh gate callback refuses %s after claim without starting heavy work', async label => {
      const item = entry('1', 1);
      const h = harness([item]);
      const done = h.qualification.onRun(item.request.id);
      await h.qualification.tick();
      await h.advance();
      expect(h.runs).toHaveLength(1);
      if (label === 'missing quota') h.pressure({ ...good, storageReady: undefined });
      else h.jump(5001);
      let heavyStarted = false;
      try {
        await h.runs[0].beforeHeavyWork('inspect');
        heavyStarted = true;
      } catch (error) {
        expect(error.message).toBe('AE05_PRESSURE_NOT_READY');
        h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
      }
      expect(heavyStarted).toBe(false);
      await expect(done).resolves.toBe('refused');
      expect(h.qualification.state().drained).toBe(true);
    },
  );

  test('fresh launch checks each stage, excludes self from peers and honors stop', async () => {
    const item = entry('1', 1);
    const sample = jest.fn(() => good);
    const h = harness([item], { sample });
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    for (const stage of ['inspect', 'snapshot', 'run']) {
      await expect(h.runs[0].beforeHeavyWork(stage)).resolves.toBeUndefined();
    }
    expect(sample).toHaveBeenLastCalledWith(item, []);
    expect(h.qualification.cancel(item.request.id)).toBe(false);
    expect(h.qualification.stop(item.request.id)).toBe(true);
    await expect(h.runs[0].beforeHeavyWork('run')).rejects.toThrow('AE05_PRESSURE_NOT_READY');
    h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
    await expect(done).resolves.toBe('refused');
    expect(h.qualification.state().drained).toBe(true);
  });

  test('a long snapshot preparation requires a new 60-second proof before execution', async () => {
    const item = entry('1', 1);
    let h;
    const waitForSample = jest.fn(async () => { h.jump(5000); });
    h = harness([item], { waitForSample });
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    await h.runs[0].beforeHeavyWork('snapshot');
    h.jump(5001);
    await h.runs[0].beforeHeavyWork('run');
    expect(waitForSample).toHaveBeenCalledTimes(12);
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(done).resolves.toBe('passed');
  });

  test('coordinator disarm drains already-admitted phases but will not start new slots', async () => {
    const first = entry('1', 1), second = entry('2', 2);
    const h = harness([first, second]);
    const running = h.qualification.onRun(first.request.id);
    const pending = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance();
    h.qualification.disarm();
    await expect(pending).resolves.toBe('refused');
    expect(h.runs[0].signal.aborted).toBe(false);
    await expect(h.runs[0].beforeHeavyWork('run')).resolves.toBeUndefined();
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(running).resolves.toBe('passed');
    expect(h.qualification.state().drained).toBe(true);
  });

  test('launch refuses an expired authorization after claim', async () => {
    const item = entry('1', 1);
    let wall = 0;
    const h = harness([item], { now: () => wall });
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    wall = item.request.expiresAt;
    await expect(h.runs[0].beforeHeavyWork('snapshot')).rejects.toThrow('AE05_PRESSURE_NOT_READY');
    h.runs[0].result.resolve({ outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null });
    await expect(done).resolves.toBe('refused');
    expect(h.qualification.state().drained).toBe(true);
  });

  test('cancelling a queued request preserves an admitted slot until settlement', async () => {
    const first = entry('1', 1), second = entry('2', 2);
    const h = harness([first, second]);
    const firstDone = h.qualification.onRun(first.request.id);
    const secondDone = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance();
    expect(h.qualification.cancel(second.request.id)).toBe(true);
    await expect(secondDone).resolves.toBe('refused');
    expect(h.qualification.state()).toEqual({ drained: false, unresolved: 1, disarmed: false });
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(firstDone).resolves.toBe('passed');
    expect(h.qualification.state().drained).toBe(true);
  });

  test('expiry between sweep and claim publishes terminal and drains without native work', async () => {
    const item = entry('1', 1);
    item.request.expiresAt = 100;
    let wall = 0;
    let afterConfirmCalls = null;
    const h = harness([item], {
      now: () => {
        if (afterConfirmCalls !== null && ++afterConfirmCalls >= 3) wall = 100;
        return wall;
      },
      confirmBase: async () => { afterConfirmCalls = 0; return true; },
    });
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance();
    await expect(done).resolves.toBe('refused');
    expect(h.native.run).not.toHaveBeenCalled();
    expect(h.events.filter(event => event.outcome === 'expired')).toHaveLength(1);
    expect(h.qualification.state().drained).toBe(true);
    wall = 100;
    await h.qualification.tick();
    expect(h.events.filter(event => event.outcome === 'expired')).toHaveLength(1);
  });

  test('a later FIFO entry expiring during the head proof settles exactly once without blocking the head', async () => {
    const first = entry('1', 1), second = entry('2', 2);
    first.request.expiresAt = 200;
    second.request.expiresAt = 100;
    let wall = 0;
    const h = harness([first, second], { now: () => wall, confirmBase: async () => { wall = 100; return true; } });
    const firstDone = h.qualification.onRun(first.request.id);
    const secondDone = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance();
    await expect(secondDone).resolves.toBe('refused');
    expect(h.runs.map(run => run.request.id)).toEqual([first.request.id]);
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(firstDone).resolves.toBe('passed');
    expect(h.qualification.state().drained).toBe(true);
    expect(h.events.filter(event => event.id === second.request.id && event.outcome === 'expired')).toHaveLength(1);
  });

  test('out-of-order arrivals preserve FIFO, serial uses slot 2, and passing checks live base', async () => {
    const first = entry('1', 2), second = entry('2', 1);
    const h = harness([first, second], { serial: true });
    const secondDone = h.qualification.onRun(second.request.id);
    await h.advance(14);
    expect(h.native.run).not.toHaveBeenCalled();
    const firstDone = h.qualification.onRun(first.request.id);
    await h.qualification.tick();
    await h.advance();
    expect(h.runs.map(run => run.slot)).toEqual([2]);
    await h.advance(14);
    expect(h.runs).toHaveLength(1);
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(firstDone).resolves.toBe('passed');
    await h.qualification.tick();
    await h.advance();
    expect(h.runs.map(run => run.request.id)).toEqual([first.request.id, second.request.id]);
    h.confirmBase.mockResolvedValue(false);
    h.runs[1].result.resolve(terminal('passed', 'b'));
    await expect(secondDone).resolves.toBe('refused');
    expect(h.qualification.state()).toEqual({ drained: true, unresolved: 0, disarmed: false });
  });

  test.each([
    ['swap unknown', { ...good, swapFreeBytes: undefined }],
    ['disk unknown', { ...good, storageReady: undefined }],
  ])('%s resets the continuous 60-second positive window', async (_label, invalid) => {
    const item = entry('1', 1);
    const h = harness([item]);
    const done = h.qualification.onRun(item.request.id);
    await h.qualification.tick();
    await h.advance(11);
    h.pressure(invalid);
    await h.advance(1);
    h.pressure(good);
    await h.advance(12);
    expect(h.native.run).not.toHaveBeenCalled();
    await h.advance(1);
    expect(h.native.run).toHaveBeenCalledTimes(1);
    h.runs[0].result.resolve(terminal('passed', 'a'));
    await expect(done).resolves.toBe('passed');
  });

  test('targeted stop and uncertain cleanup retain custody and never start the next request', async () => {
    const first = entry('1', 2), second = entry('2', 1);
    const h = harness([first, second], { serial: true });
    const firstDone = h.qualification.onRun(first.request.id);
    const secondDone = h.qualification.onRun(second.request.id);
    await h.qualification.tick();
    await h.advance();
    expect(h.qualification.stop(second.request.id)).toBe(false);
    expect(h.runs[0].signal.aborted).toBe(false);
    expect(h.qualification.stop(first.request.id)).toBe(true);
    expect(h.runs[0].signal.aborted).toBe(true);
    h.runs[0].result.resolve({ outcome: 'cancelled', cleanup: 'unknown', nativeRunId: null });
    await expect(firstDone).resolves.toBe('unknown');
    await expect(secondDone).resolves.toBe('refused');
    await h.advance(15);
    expect(h.native.run).toHaveBeenCalledTimes(1);
    expect(h.qualification.state()).toEqual({ drained: false, unresolved: 1, disarmed: true });
  });
});
