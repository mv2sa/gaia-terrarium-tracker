'use strict';

const { createSmartPlugSyncWorker } = require('../lib/smart-plug-sync/worker');
const desired = { intervals: [{ start: '08:00', end: '09:00' }], timezone: 'UTC', generation: '1' };
const baseline = { schedules: { ventilation: { timer: [{ id: 'fan', action: 'run', start_time: '08:00', end_time: '09:00' }] } } };
function setup(extra = {}) {
  let state = { version: 2, plugs: [{ id: 'plug', address: '10.0.0.1', password: 'secret', deviceId: 'device' }],
    bindings: [{ id: 'binding', terrariumId: 'b', target: 'ventilation', plugId: 'plug', desired, stopping: false, journal: null, status: 'pending' }] };
  let queue = Promise.resolve();
  const store = {
    read: jest.fn(() => structuredClone(state)),
    write: jest.fn(next => { state = structuredClone(next); }),
    withLock: jest.fn(fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; })
  };
  const deps = { store, canRun: jest.fn(() => true), featureEnabled: jest.fn(() => true),
    connect: jest.fn(async () => ({ deviceId: 'device' })),
    reconcile: jest.fn(async () => ({ status: 'synced', output: true })),
    nowMs: () => Date.parse('2026-07-01T00:00:00Z'), readBaseline: jest.fn(() => baseline), timezone: 'UTC', ...extra };
  const worker = createSmartPlugSyncWorker(deps);
  return { deps, worker, state: () => state, set: next => { state = next; } };
}

async function one(t) { const result = await t.worker.runOnce(); return result.status === 'ok' ? result.results[0] && Object.fromEntries(Object.entries(result.results[0]).filter(([key]) => !['id', 'terrariumId', 'target', 'plugId'].includes(key))) : result; }

test('disabled, unreadable flag and no binding cause no device contact', async () => {
  const t = setup();
  t.deps.featureEnabled.mockReturnValue(false);
  expect(await one(t)).toEqual({ status: 'disabled' });
  t.deps.featureEnabled.mockImplementation(() => { throw Error('secret'); });
  expect(await one(t)).toEqual({ status: 'disabled' });
  t.deps.featureEnabled.mockReturnValue(true);
  t.set({ ...t.state(), bindings: [] });
  expect(await one(t)).toEqual({ status: 'idle' });
  expect(t.deps.store.withLock).not.toHaveBeenCalled();
  expect(t.deps.connect).not.toHaveBeenCalled();
});
test('latest locked grant wins and stale or unreadable baselines never contact device', async () => {
  const t = setup();
  t.deps.store.withLock.mockImplementationOnce(async fn => {
    t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], desired: { ...desired, intervals: [{ start: '07:00', end: '09:00' }] } }] });
    return fn();
  });
  expect(await one(t)).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  t.deps.readBaseline.mockImplementation(() => { throw Error('secret'); });
  expect(await one(t)).toMatchObject({ status: 'attention', reason: 'baseline-unavailable' });
  expect(t.deps.connect).not.toHaveBeenCalled();
});
test('offline retries, verified output, and unchanged status avoid repeated writes', async () => {
  const t = setup();
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'transport' }));
  expect(await one(t)).toEqual({ status: 'pending', reason: 'unavailable' });
  expect(await one(t)).toEqual({ status: 'synced', output: true });
  const count = t.deps.store.write.mock.calls.length;
  expect(await one(t)).toEqual({ status: 'synced', output: true });
  expect(t.deps.store.write).toHaveBeenCalledTimes(count);
  expect(JSON.stringify(await t.worker.runOnce())).not.toContain('secret');
});
test('identity failures and unexpected reconciliation errors fail closed without exposing details', async () => {
  const t = setup();
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'identity' }));
  expect(await one(t)).toEqual({ status: 'attention', reason: 'identity' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'model' }));
  expect(await one(t)).toEqual({ status: 'attention', reason: 'model' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'auth-disabled' }));
  expect(await one(t)).toEqual({ status: 'attention', reason: 'auth-disabled' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'challenge' }));
  expect(await one(t)).toEqual({ status: 'attention', reason: 'challenge' });
  t.deps.reconcile.mockRejectedValueOnce(new Error('secret'));
  expect(await one(t)).toEqual({ status: 'attention', reason: 'unavailable' });
});

test.each(['mister', 'pump', 'fan'])('worker rechecks an active run and recent cooldown for pending %s ON', async type => {
  const id = 'hw_33333333-3333-4333-8333-333333333333';
  const rule = {
    id: 'tr_11111111-1111-4111-8111-111111111111', sensor_label: 'Canopy', metric: 'humidity_pct',
    direction: 'below', threshold: 60, release_deadband: 5, max_duration_sec: 60, cooldown_sec: 300,
    max_runs_per_24h: 8, max_stale_sec: 600
  };
  for (const triggerState of [{ activeRuleId: rule.id }, { lastEndedMs: Date.parse('2026-06-30T23:59:30Z') }]) {
    let sw = { output: false, apower: 0 };
    const outlet = {
      deviceId: 'device', getConfig: async () => ({ initial_state: 'off', auto_on: false, auto_off: false }),
      listJobs: async () => ({ jobs: [] }), getSwitch: async () => sw,
      setOutput: jest.fn(async (output, beforeSend, opts) => {
        sw = { output, apower: 8, timer_duration: opts.toggleAfterSec(0), timer_started_at: t.deps.nowMs() / 1000 };
      })
    };
    const t = setup({ connect: async () => outlet,
      readBaseline: () => ({ hardware: [{ id, type, mode: 'trigger', triggers: [rule], timers: [] }] }) });
    const now = t.deps.nowMs();
    Object.assign(t.state().bindings[0], {
      target: `hardware:${id}`, triggerState,
      desired: { kind: 'trigger', triggers: [rule], timezone: 'UTC', generation: '1' },
      override: { id: 'ov-1', output: true, state: 'pending', hardwareTimerExpected: true,
        requestedAtMs: now, expiresAtMs: now + 30000, durationSec: 30 }
    });
    expect(await one(t)).toMatchObject(type === 'fan' ? { status: 'synced', output: true } : { status: 'attention', reason: 'cooldown' });
    expect(outlet.setOutput).toHaveBeenCalledTimes(type === 'fan' ? 1 : 0);
  }
});

test('urgent stops drain and periodic ticks retry a busy plug while the ordinary pass is blocked', async () => {
  let wake, releaseOrdinary, releaseStop, cleanup;
  const interval = jest.spyOn(global, 'setInterval');
  const runOnce = jest.fn()
    .mockImplementationOnce(() => new Promise(resolve => { releaseOrdinary = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { releaseStop = resolve; }))
    .mockResolvedValueOnce({ results: [{ status: 'stop_pending', reason: 'unavailable' }] })
    .mockResolvedValue({ results: [{ status: 'stopped' }] });
  const lifecycle = {
    isAccepting: () => true,
    run: (_label, callback) => callback(),
    registerProducer: (_label, cancel) => { cleanup = cancel; }
  };
  jest.isolateModules(() => {
    jest.spyOn(require('../lib/services/smart-plug-sync'), 'createSmartPlugSyncService')
      .mockImplementation(deps => { wake = deps.onWakeWorker; return { runOnce }; });
    jest.spyOn(require('../lib/services/buzz'), 'createBuzzService').mockReturnValue({});
    const { createSettingsComposition } = require('../lib/route-wiring/demo-config-routes');
    createSettingsComposition({
      core: { fs: require('node:fs'), path: require('node:path') }, paths: { NOTES_DIR: 'unused' },
      constants: {}, auth: { localAuthEnabled: () => true }, services: {}, runtimeLifecycle: lifecycle
    }).startSmartPlugSync();
  });
  try {
    wake(true);
    wake(true);
    expect(runOnce).toHaveBeenCalledTimes(2);
    releaseStop();
    await new Promise(resolve => setImmediate(resolve));
    expect(runOnce.mock.calls).toEqual([[], [{ stopsOnly: true }], [{ stopsOnly: true }]]);
    const [tick, delay] = interval.mock.calls.find(([, ms]) => ms === 5000);
    expect(delay).toBe(5000);
    tick();
    expect(runOnce).toHaveBeenCalledTimes(4);
    expect(runOnce).toHaveBeenLastCalledWith({ stopsOnly: true });
  } finally {
    cleanup();
    releaseOrdinary();
    jest.restoreAllMocks();
  }
});

test('a blocked plug cannot serialize another plug behind its transport', async () => {
  const t = setup();
  const { plugs, bindings } = t.state();
  plugs.push({ ...plugs[0], id: 'other', deviceId: 'other' });
  bindings.push({ ...bindings[0], id: 'b2', plugId: 'other', terrariumId: 'other' });
  const order = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  t.deps.connect.mockImplementation(async ({ deviceId }) => {
    order.push(deviceId);
    if (deviceId === 'device') await wait;
    else release();
    return { deviceId };
  });
  expect((await t.worker.runOnce()).results.map(item => item.status)).toEqual(['synced', 'synced']);
  expect(order).toEqual(['device', 'other']);
  const current = t.state().bindings[1];
  current.stopping = true;
  current.journal = { jobs: [] };
  t.deps.reconcile.mockResolvedValueOnce({ status: 'stopped', output: false });
  expect((await t.worker.runOnce({ stopsOnly: true })).results).toMatchObject([{ id: 'b2', status: 'stopped' }]);
  expect(order).toEqual(['device', 'other', 'other']);
});

test('private-LAN mode inhibits legacy or allowlist bindings without contacting the plug', async () => {
  const t = setup({ hostMode: 'private-lan' });
  expect(await one(t)).toEqual({ status: 'attention', reason: 'host-policy' });
  expect(t.deps.connect).not.toHaveBeenCalled();

  t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], hostMode: 'allowlist', status: 'pending' }] });
  expect(await one(t)).toEqual({ status: 'attention', reason: 'host-policy' });
  expect(t.deps.connect).not.toHaveBeenCalled();

  t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], hostMode: 'private-lan', status: 'pending' }] });
  expect(await one(t)).toEqual({ status: 'synced', output: true });
  expect(t.deps.connect).toHaveBeenCalledTimes(1);
});
test('stop holds binding offline, resumes using journal, and clears only after confirmation', async () => {
  const t = setup();
  const journal = { jobs: [{ id: 1 }] };
  t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], stopping: true, journal }] });
  t.deps.connect.mockRejectedValueOnce(new Error('offline'));
  expect(await one(t)).toMatchObject({ status: 'stop_pending' });
  expect(t.state().bindings[0].journal).toEqual(journal);
  t.deps.reconcile.mockResolvedValueOnce({ status: 'stopped', output: false });
  expect(await one(t)).toEqual({ status: 'stopped' });
  expect(t.deps.reconcile.mock.calls[0][0]).toMatchObject({ desired: null, journal });
  expect(t.state().bindings).toEqual([]);
});
test('persisted uncertain mutation quarantines all future contacts', async () => {
  const t = setup();
  t.deps.reconcile.mockImplementationOnce(async ({ persist }) => {
    await persist({ inFlight: { action: 'create' } });
    throw Error('secret');
  });
  expect(await one(t)).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(await one(t)).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(t.deps.connect).toHaveBeenCalledTimes(1);
  expect(t.state().bindings[0].journal.inFlight.action).toBe('create');
});
test('simultaneous runs serialize and a journal-free stop does not connect', async () => {
  const auditLog = { record: jest.fn() };
  const t = setup({ auditLog });
  let active = 0;
  t.deps.reconcile.mockImplementation(async () => {
    expect(++active).toBe(1);
    await Promise.resolve();
    active--;
    return { status: 'synced' };
  });
  await Promise.all([t.worker.runOnce(), t.worker.runOnce()]);
  expect(t.deps.reconcile).toHaveBeenCalledTimes(2);
  t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], stopping: true, journal: null }] });
  expect(await one(t)).toEqual({ status: 'stopped' });
  expect(t.deps.connect).toHaveBeenCalledTimes(2);
  expect(auditLog.record).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'binding_released_locally' }));
  expect(auditLog.record).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'binding_stop_verified' }));
});

test('isolates lock and connection failures across bindings and uses a lock for each', async () => {
  const t = setup();
  const first = t.state().bindings[0];
  t.set({ ...t.state(), plugs: [...t.state().plugs, { id: 'p2', address: '10.0.0.2' }],
    bindings: [first, { ...first, id: 'binding2', terrariumId: 'other', plugId: 'p2' }] });
  t.deps.connect.mockRejectedValueOnce(new Error('offline'));
  const result = await t.worker.runOnce();
  expect(result.results).toMatchObject([{ status: 'pending', reason: 'unavailable' }, { status: 'synced' }]);
  expect(t.deps.store.withLock).toHaveBeenCalledTimes(4);
  t.deps.store.withLock.mockRejectedValueOnce(new Error('lock'));
  expect((await t.worker.runOnce()).results).toMatchObject([
    { status: 'attention', reason: 'unavailable' }, { status: 'synced' }
  ]);
});

test('legacy grants inhibit until stopping and then disarm with their journal', async () => {
  const t = setup(), b = t.state().bindings[0];
  t.set({ ...t.state(), bindings: [{ ...b, legacyTimingId: 'fan', journal: { jobs: [] } }] });
  expect(await one(t)).toMatchObject({ status: 'attention', reason: 'legacy-binding' });
  expect(t.deps.connect).not.toHaveBeenCalled();
  t.set({ ...t.state(), bindings: [{ ...t.state().bindings[0], stopping: true }] });
  t.deps.reconcile.mockResolvedValueOnce({ status: 'stopped' });
  expect(await one(t)).toEqual({ status: 'stopped' });
  expect(t.deps.reconcile.mock.calls[0][0].desired).toBeNull();
});

test('handles inaccessible state, revoked admission, vanished grant, missing plug and unusual results', async () => {
  const t = setup();
  t.deps.store.read.mockImplementationOnce(() => { throw Error('disk'); });
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'unavailable' });
  t.deps.canRun.mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(await t.worker.runOnce()).toEqual({ status: 'disabled' });
  t.deps.store.withLock.mockImplementationOnce(async fn => {
    t.set({ ...t.state(), bindings: [] }); return fn();
  });
  expect(await t.worker.runOnce()).toEqual({ status: 'ok', results: [] });
  const u = setup();
  u.set({ ...u.state(), plugs: [] });
  expect(await one(u)).toMatchObject({ status: 'attention', reason: 'ownership' });
  const v = setup();
  v.deps.reconcile.mockResolvedValueOnce({ status: 'unexpected', reason: 'private' });
  expect(await one(v)).toMatchObject({ status: 'attention', reason: 'unavailable' });
  v.deps.reconcile.mockResolvedValueOnce({ status: 'pending' });
  v.set({ ...v.state(), bindings: [{ ...v.state().bindings[0], stopping: true, journal: {} }] });
  expect(await one(v)).toMatchObject({ status: 'stop_pending' });
});

test('persist and completion preserve a concurrent generation change', async () => {
  const t = setup();
  let resume, entered;
  const started = new Promise(resolve => { entered = resolve; });
  t.deps.reconcile.mockImplementationOnce(async ({ persist }) => {
    entered();
    await new Promise(resolve => { resume = resolve; });
    await persist({ jobs: [] });
    return { status: 'synced', output: true };
  });
  const running = t.worker.runOnce();
  await started;
  const b = t.state().bindings[0];
  t.set({ ...t.state(), bindings: [{ ...b, desired: { ...b.desired, generation: 'new' } }] });
  resume();
  expect((await running).results[0]).toMatchObject({ status: 'pending' });
  expect(t.state().bindings[0]).toMatchObject({ desired: { generation: 'new' }, journal: { jobs: [] }, status: 'pending' });
});

test('busy second journal checkpoint retries and clears in-flight mutation', async () => {
  const t = setup({ lockRetryDelayMs: 0, lockRetryAttempts: 2 });
  const original = t.deps.store.withLock.getMockImplementation();
  let calls = 0;
  t.deps.store.withLock.mockImplementation(fn => {
    if (++calls === 3) return Promise.reject(Object.assign(Error('busy'), { code: 'SMART_PLUG_SYNC_BUSY' }));
    return original(fn);
  });
  t.deps.reconcile.mockImplementationOnce(async ({ persist, checkIntent }) => {
    expect(checkIntent()).toBe(true);
    await persist({ inFlight: { action: 'create' } });
    await persist({ inFlight: null });
    return { status: 'synced' };
  });
  expect(await one(t)).toEqual({ status: 'synced' });
  expect(t.state().bindings[0].journal.inFlight).toBeNull();
  expect(calls).toBe(5);
});

test.each(['stop', 'generation'])('changed %s during connect prevents reconcile', async change => {
  const t = setup();
  let resume, entered;
  const started = new Promise(resolve => { entered = resolve; });
  t.deps.connect.mockImplementationOnce(() => {
    entered(); return new Promise(resolve => { resume = resolve; });
  });
  const running = t.worker.runOnce();
  await started;
  const b = t.state().bindings[0];
  t.set({ ...t.state(), bindings: [change === 'stop'
    ? { ...b, stopping: true, status: 'stop_pending' }
    : { ...b, desired: { ...b.desired, generation: 'new' } }] });
  resume({});
  expect((await running).results[0].status).toBe(change === 'stop' ? 'stop_pending' : 'pending');
  expect(t.deps.reconcile).not.toHaveBeenCalled();
  expect(t.state().bindings[0]).toMatchObject(change === 'stop'
    ? { stopping: true, status: 'stop_pending' }
    : { desired: { generation: 'new' }, status: 'pending' });
});

test('state lock retry is bounded and non-busy errors are not retried', async () => {
  for (const code of ['SMART_PLUG_SYNC_BUSY', 'OTHER']) {
    const t = setup({ lockRetryDelayMs: 0, lockRetryAttempts: 1 });
    const original = t.deps.store.withLock.getMockImplementation();
    let calls = 0;
    t.deps.store.withLock.mockImplementation(fn => {
      if (++calls > 1) return Promise.reject(Object.assign(Error('failed'), { code }));
      return original(fn);
    });
    expect((await t.worker.runOnce()).results[0]).toMatchObject({ status: 'attention', reason: 'unavailable' });
    expect(calls).toBe(code === 'OTHER' ? 2 : 3);
  }
});
