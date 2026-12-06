'use strict';

const { createSmartPlugSyncWorker } = require('../lib/smart-plug-sync/worker');
const desired = { start: '08:00', end: '09:00', timezone: 'UTC', generation: 1 };
const baseline = { schedules: { ventilation: { timer: [{ id: 'fan', action: 'run', start_time: '08:00', end_time: '09:00' }] } } };
function setup(extra = {}) {
  let state = { version: 1, plugs: [{ id: 'plug', address: '10.0.0.1', password: 'secret', deviceId: 'device' }],
    binding: { terrariumId: 'b', timingId: 'fan', plugId: 'plug', desired, stopping: false, journal: null, status: 'pending' } };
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

test('disabled, unreadable flag and no binding cause no device contact', async () => {
  const t = setup();
  t.deps.featureEnabled.mockReturnValue(false);
  expect(await t.worker.runOnce()).toEqual({ status: 'disabled' });
  t.deps.featureEnabled.mockImplementation(() => { throw Error('secret'); });
  expect(await t.worker.runOnce()).toEqual({ status: 'disabled' });
  t.deps.featureEnabled.mockReturnValue(true);
  t.set({ ...t.state(), binding: null });
  expect(await t.worker.runOnce()).toEqual({ status: 'idle' });
  expect(t.deps.store.withLock).not.toHaveBeenCalled();
  expect(t.deps.connect).not.toHaveBeenCalled();
});
test('latest locked grant wins and stale or unreadable baselines never contact device', async () => {
  const t = setup();
  t.deps.store.withLock.mockImplementationOnce(async fn => {
    t.set({ ...t.state(), binding: { ...t.state().binding, desired: { ...desired, start: '07:00' } } });
    return fn();
  });
  expect(await t.worker.runOnce()).toMatchObject({ status: 'attention', reason: 'baseline-changed' });
  t.deps.readBaseline.mockImplementation(() => { throw Error('secret'); });
  expect(await t.worker.runOnce()).toMatchObject({ status: 'attention', reason: 'baseline-unavailable' });
  expect(t.deps.connect).not.toHaveBeenCalled();
});
test('offline retries, verified output, and unchanged status avoid repeated writes', async () => {
  const t = setup();
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'transport' }));
  expect(await t.worker.runOnce()).toEqual({ status: 'pending', reason: 'unavailable' });
  expect(await t.worker.runOnce()).toEqual({ status: 'synced', output: true });
  const count = t.deps.store.write.mock.calls.length;
  expect(await t.worker.runOnce()).toEqual({ status: 'synced', output: true });
  expect(t.deps.store.write).toHaveBeenCalledTimes(count);
  expect(JSON.stringify(await t.worker.runOnce())).not.toContain('secret');
});
test('identity failures and unexpected reconciliation errors fail closed without exposing details', async () => {
  const t = setup();
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'identity' }));
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'identity' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'model' }));
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'model' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'auth-disabled' }));
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'auth-disabled' });
  t.deps.connect.mockRejectedValueOnce(Object.assign(new Error('secret'), { code: 'challenge' }));
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'challenge' });
  t.deps.reconcile.mockRejectedValueOnce(new Error('secret'));
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'unavailable' });
});

test('private-LAN mode inhibits legacy or allowlist bindings without contacting the plug', async () => {
  const t = setup({ hostMode: 'private-lan' });
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'host-policy' });
  expect(t.deps.connect).not.toHaveBeenCalled();

  t.set({ ...t.state(), binding: { ...t.state().binding, hostMode: 'allowlist', status: 'pending' } });
  expect(await t.worker.runOnce()).toEqual({ status: 'attention', reason: 'host-policy' });
  expect(t.deps.connect).not.toHaveBeenCalled();

  t.set({ ...t.state(), binding: { ...t.state().binding, hostMode: 'private-lan', status: 'pending' } });
  expect(await t.worker.runOnce()).toEqual({ status: 'synced', output: true });
  expect(t.deps.connect).toHaveBeenCalledTimes(1);
});
test('stop holds binding offline, resumes using journal, and clears only after confirmation', async () => {
  const t = setup();
  const journal = { jobs: [{ id: 1 }] };
  t.set({ ...t.state(), binding: { ...t.state().binding, stopping: true, journal } });
  t.deps.connect.mockRejectedValueOnce(new Error('offline'));
  expect(await t.worker.runOnce()).toMatchObject({ status: 'stop_pending' });
  expect(t.state().binding.journal).toEqual(journal);
  t.deps.reconcile.mockResolvedValueOnce({ status: 'stopped', output: false });
  expect(await t.worker.runOnce()).toEqual({ status: 'stopped' });
  expect(t.deps.reconcile.mock.calls[0][0]).toMatchObject({ desired: null, journal });
  expect(t.state().binding).toBeNull();
});
test('persisted uncertain mutation quarantines all future contacts', async () => {
  const t = setup();
  t.deps.reconcile.mockImplementationOnce(async ({ persist }) => {
    await persist({ inFlight: { action: 'create' } });
    throw Error('secret');
  });
  expect(await t.worker.runOnce()).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(await t.worker.runOnce()).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
  expect(t.deps.connect).toHaveBeenCalledTimes(1);
  expect(t.state().binding.journal.inFlight.action).toBe('create');
});
test('simultaneous runs serialize and a journal-free stop does not connect', async () => {
  const t = setup();
  let active = 0;
  t.deps.reconcile.mockImplementation(async () => {
    expect(++active).toBe(1);
    await Promise.resolve();
    active--;
    return { status: 'synced' };
  });
  await Promise.all([t.worker.runOnce(), t.worker.runOnce()]);
  expect(t.deps.reconcile).toHaveBeenCalledTimes(2);
  t.set({ ...t.state(), binding: { ...t.state().binding, stopping: true, journal: null } });
  expect(await t.worker.runOnce()).toEqual({ status: 'stopped' });
  expect(t.deps.connect).toHaveBeenCalledTimes(2);
});
