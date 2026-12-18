'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBuzzService } = require('../lib/services/buzz');
const { CHECK_INTERVAL_MS } = require('../lib/buzz-evaluator');
const { at, canopy, buzzFixture } = require('./helpers/buzz-store');

const settle = () => new Promise(resolve => setImmediate(resolve));

test('diagnostics decorate active snapshots, deduplicate transitions and clear on pause and recovery', async () => {
  let snap = { monitoring: true, coverage: 'unknown' };
  let observation = { reason: 'pi_unreachable' };
  const store = {
    snapshot: () => snap, interrupt: jest.fn(), observe: () => snap,
    setMonitoring: value => (snap = { ...snap, monitoring: value }),
    review: () => snap, mute: () => snap, unmute: () => snap
  };
  const f = fixture({ store, acquire: async () => observation });
  f.logger.info = jest.fn();
  f.service.start(); await settle();
  for (const result of [f.service.snapshot(), f.service.setMonitoring(true), f.service.review(), f.service.mute(), f.service.unmute()]) {
    expect(result.coverageReason).toBe('pi_unreachable');
  }
  await f.tick();
  expect(f.logger.warn).toHaveBeenCalledTimes(1);
  observation = { reason: 'pi_http_error' }; await f.tick();
  observation = { reason: 'pi_transition_pending' };
  snap = { ...snap, coverage: 'partial' }; await f.tick();
  expect(f.logger.warn).toHaveBeenCalledTimes(3);
  expect(f.logger.warn.mock.calls[2][0]).toContain('coverage partial (pi_transition_pending)');
  snap = { ...snap, coverage: 'available' }; await f.tick(); await f.tick();
  expect(f.logger.info).toHaveBeenCalledTimes(1);
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  observation = { reason: 'pi_http_error' };
  snap = { ...snap, coverage: 'unknown' }; await f.tick();
  expect(f.service.setMonitoring(false)).not.toHaveProperty('coverageReason');
  expect(f.service.setMonitoring(true)).not.toHaveProperty('coverageReason');
  await settle();
  expect(f.service.snapshot().coverageReason).toBe('pi_http_error');
  f.service.withFlagMutation(false, () => f.flag(false));
  f.service.withFlagMutation(true, () => f.flag(true));
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  f.service.stop();
});

test('only known reasons decorate monitoring and absent info logger is safe on recovery', async () => {
  let snap = { monitoring: true, coverage: 'unknown' }, observation = { reason: 'pi_unreachable' };
  const store = { snapshot: () => snap, interrupt: jest.fn(), observe: () => snap };
  const f = fixture({ store, acquire: async () => observation });
  f.service.start(); await settle();
  observation = { reason: 'private raw error' }; await f.tick();
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  observation = {}; await f.tick();
  observation = { reason: 'pi_unreachable' }; await f.tick();
  snap = { monitoring: true, coverage: 'unconfigured' }; await f.tick();
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  snap = { monitoring: true, coverage: 'available' }; await f.tick();
  expect(f.logger.warn).toHaveBeenCalledTimes(2);
  f.service.stop();
});

test('unconfigured or unreasoned checks clear warning deduplication', async () => {
  let snap = { monitoring: true, coverage: 'unknown' }, observation = { reason: 'pi_unreachable' };
  const store = { snapshot: () => snap, interrupt: jest.fn(), observe: () => snap };
  const f = fixture({ store, acquire: async () => observation });
  f.service.start(); await settle();
  snap = { monitoring: true, coverage: 'unconfigured' }; await f.tick();
  snap = { monitoring: true, coverage: 'unknown' }; await f.tick();
  observation = {}; await f.tick();
  observation = { reason: 'pi_unreachable' }; await f.tick();
  expect(f.logger.warn).toHaveBeenCalledTimes(3);
  expect(f.service.snapshot().coverageReason).toBe('pi_unreachable');
  f.service.stop();
});

test('a failed check clears stale diagnostics and allows the next warning', async () => {
  const snap = { monitoring: true, coverage: 'unknown' };
  const store = { snapshot: () => snap, interrupt: jest.fn(), observe: jest.fn(() => snap) };
  const f = fixture({ store, acquire: async () => ({ reason: 'pi_unreachable' }) });
  f.service.start(); await settle();
  expect(f.service.snapshot().coverageReason).toBe('pi_unreachable');
  store.observe.mockImplementationOnce(() => { throw new Error('storage failure'); });
  await f.tick();
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  await f.tick();
  expect(f.service.snapshot().coverageReason).toBe('pi_unreachable');
  expect(f.logger.warn.mock.calls.filter(([message]) => message.includes('pi_unreachable'))).toHaveLength(2);
  f.service.stop();
});

test('diagnostic reason is ephemeral and never enters the v3 incident ledger across restart', async () => {
  const data = buzzFixture();
  const acquire = async () => ({ status: 'unknown', at: at(0), hub: '', probes: [], reason: 'pi_unreachable' });
  const first = fixture({ store: data.store, acquire });
  const next = fixture({ store: data.openStore(), acquire: async () => new Promise(() => {}) });
  try {
    first.service.setMonitoring(true); first.service.start(); await settle();
    expect(first.service.snapshot().coverageReason).toBe('pi_unreachable');
    const persisted = JSON.parse(fs.readFileSync(data.file, 'utf8'));
    expect(Object.keys(persisted).sort()).toEqual(['cameras', 'checkedAt', 'coverage', 'delivery', 'domains',
      'episodes', 'epoch', 'everStarted', 'hub', 'monitoring', 'mutes', 'probes', 'version'].sort());
    expect(persisted.version).toBe(3);
    expect(JSON.stringify(persisted)).not.toContain('coverageReason');
    first.service.stop();
    expect(next.service.snapshot()).not.toHaveProperty('coverageReason');
    next.service.start();
    expect(next.service.snapshot()).not.toHaveProperty('coverageReason');
  } finally { first.service.stop(); next.service.stop(); data.close(); }
});

test('real evaluator ignores early timeouts and rejects clock rollback without misattributing reasons', async () => {
  const data = buzzFixture();
  let observation = { status: 'ok', at: at(0), hub: 'hub', endpoint: 'endpoint',
    probes: [], partial: true, reason: 'pi_transition_pending' };
  const f = fixture({ store: data.store, acquire: async () => observation });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'partial', coverageReason: 'pi_transition_pending' });
    observation = { status: 'timeout', at: at(1), hub: 'hub', probes: [], reason: 'pi_unreachable' };
    data.setClock(at(1)); await f.tick();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'partial', coverageReason: 'pi_transition_pending' });
    observation = { status: 'ok', at: at(1), hub: 'hub', endpoint: 'endpoint',
      probes: [canopy(1, { sequence: 1 })] };
    await f.tick();
    expect(f.service.snapshot().coverage).toBe('available');
    observation = { status: 'timeout', at: at(2), hub: 'hub', probes: [], reason: 'pi_unreachable' };
    data.setClock(at(2)); await f.tick();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'available' });
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
    observation = { status: 'ok', at: at(0), hub: 'hub', probes: [], partial: true, reason: 'pi_transition_pending' };
    await f.tick();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'unknown' });
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  } finally { f.service.stop(); data.close(); }
});

test('snapshot storage failure clears diagnostics before real store recovery', async () => {
  const data = buzzFixture();
  const f = fixture({ store: data.store, acquire: async () => ({
    status: 'ok', at: at(0), hub: 'hub', endpoint: 'endpoint', probes: [], partial: true, reason: 'pi_transition_pending'
  }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    expect(f.service.snapshot().coverageReason).toBe('pi_transition_pending');
    fs.renameSync(data.file, data.file + '.saved');
    expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    fs.renameSync(data.file + '.saved', data.file);
    expect(f.service.snapshot()).toMatchObject({ coverage: 'unknown' });
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  } finally { f.service.stop(); data.close(); }
});

test('failed resume clears an unknown reason even when recovery retains the same epoch', async () => {
  const data = buzzFixture();
  const f = fixture({ store: data.store, acquire: async () => ({
    status: 'unknown', at: at(0), hub: '', probes: [], reason: 'pi_upgrade_required'
  }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'unknown', coverageReason: 'pi_upgrade_required' });
    expect(() => f.service.setMonitoring(1)).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
    expect(f.service.snapshot().coverageReason).toBe('pi_upgrade_required');
    fs.renameSync(data.file, data.file + '.saved');
    expect(() => f.service.setMonitoring(true)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    fs.renameSync(data.file + '.saved', data.file);
    const snap = f.service.snapshot();
    expect(snap.coverage).toBe('unknown');
    expect(snap).not.toHaveProperty('coverageReason');
  } finally { f.service.stop(); data.close(); }
});

test('an independently recovered storage gap changes epoch and invalidates the previous reason', async () => {
  const data = buzzFixture();
  const f = fixture({ store: data.store, acquire: async () => ({
    status: 'ok', at: at(0), hub: 'hub', endpoint: 'endpoint', probes: [], partial: true, reason: 'pi_inventory_invalid'
  }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    expect(f.service.snapshot().coverageReason).toBe('pi_inventory_invalid');
    fs.renameSync(data.file, data.file + '.saved');
    expect(() => data.store.snapshot()).toThrow();
    fs.renameSync(data.file + '.saved', data.file);
    expect(data.store.snapshot().coverage).toBe('unknown');
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  } finally { f.service.stop(); data.close(); }
});

test('reason classification must agree with the applied coverage', async () => {
  let snap = { monitoring: true, coverage: 'unknown' }, observation = { reason: 'pi_transition_pending' };
  const f = fixture({ store: { snapshot: () => snap, interrupt: jest.fn(), observe: () => snap },
    acquire: async () => observation });
  f.service.start(); await settle();
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  snap = { monitoring: true, coverage: 'partial' };
  observation = { reason: 'pi_http_error' }; await f.tick();
  expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
  observation = { reason: 'pi_unreachable' }; await f.tick();
  expect(f.service.snapshot().coverageReason).toBe('pi_unreachable');
  f.service.stop();
});

test('reasoned real-store recovery works without an info logger', async () => {
  const data = buzzFixture();
  let observation = { status: 'unknown', at: at(0), hub: '', probes: [], reason: 'pi_unreachable' };
  const f = fixture({ store: data.store, acquire: async () => observation });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    expect(f.service.snapshot().coverageReason).toBe('pi_unreachable');
    data.setClock(at(1));
    observation = { status: 'ok', at: at(1), hub: 'hub', endpoint: 'endpoint',
      probes: [canopy(1, { sequence: 1 })] };
    await f.tick();
    expect(f.service.snapshot()).toMatchObject({ coverage: 'available' });
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
    expect(f.logger.warn).toHaveBeenCalledTimes(1);
  } finally { f.service.stop(); data.close(); }
});

function fixture(options = {}) {
  let available = options.enabled !== false, monitoring = options.monitoring === true, tick, closing;
  const captured = { at: 100, status: 'unknown', hub: '', probes: [] };
  const acquire = options.acquire || jest.fn(async () => captured);
  const store = options.store || {
    snapshot: jest.fn(() => ({ monitoring })),
    setMonitoring: jest.fn(value => {
      if (typeof value !== 'boolean') throw Object.assign(new Error('invalid'), { code: 'BUZZ_INVALID' });
      monitoring = value; return { monitoring };
    }),
    review: jest.fn(() => ({ reviewed: true })), mute: jest.fn(() => ({ muted: true })),
    unmute: jest.fn(() => ({ muted: false })), interrupt: jest.fn(), observe: jest.fn()
  };
  const logger = { warn: jest.fn() }, clear = jest.fn();
  const set = jest.fn(fn => { tick = fn; return { unref: jest.fn() }; });
  const lifecycle = {
    isAccepting: jest.fn(() => true), run: jest.fn((label, fn) => fn()),
    registerProducer: jest.fn((label, fn) => { closing = fn; })
  };
  const service = createBuzzService({
    store, pushStore: options.pushStore, acquire, logger, setIntervalFn: set, clearIntervalFn: clear,
    featureEnabled: options.featureEnabled || (() => available), runtimeLifecycle: lifecycle
  });
  return { service, store, acquire, logger, set, clear, lifecycle, captured, tick: () => tick(), close: () => closing(),
    flag: value => { available = value; }, persisted: value => { monitoring = value; } };
}

test('default-off, revealed and paused states have no worker or requests; explicit start takes an independent check', async () => {
  const f = fixture({ enabled: false });
  f.service.start(); f.service.start();
  expect(f.lifecycle.registerProducer).toHaveBeenCalledTimes(1);
  expect(f.set).not.toHaveBeenCalled();
  expect(f.store.snapshot).not.toHaveBeenCalled();
  expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_DISABLED' }));
  expect(f.service.withFlagMutation(true, () => { f.flag(true); return 'shown'; })).toBe('shown');
  expect(f.set).not.toHaveBeenCalled();
  expect(f.service.snapshot()).toEqual({ monitoring: false });
  expect(f.service.setMonitoring(true)).toEqual({ monitoring: true });
  await settle();
  expect(f.store.interrupt).toHaveBeenCalledTimes(1);
  expect(f.set).toHaveBeenCalledWith(expect.any(Function), CHECK_INTERVAL_MS);
  expect(f.store.observe).toHaveBeenCalledWith(f.captured, expect.any(Function));
  f.service.setMonitoring(true);
  expect(f.set).toHaveBeenCalledTimes(1);
  await f.tick();
  expect(f.acquire).toHaveBeenCalledTimes(2);
  expect(f.store.interrupt).toHaveBeenCalledTimes(1);
  f.service.setMonitoring(false);
  await f.tick();
  expect(f.acquire).toHaveBeenCalledTimes(2);
  expect(f.clear).toHaveBeenCalledTimes(1);
});

test('shared actions require live access and return durable snapshots to the authenticated actor', () => {
  const f = fixture(), actor = 'Canopy keeper';
  f.service.start();
  expect(f.set).not.toHaveBeenCalled();
  expect(f.service.review({ id: 'e', revision: 3 }, actor)).toEqual({ reviewed: true });
  expect(f.store.review).toHaveBeenCalledWith({ id: 'e', revision: 3 }, actor);
  expect(f.service.mute({ id: 'e' }, actor)).toEqual({ muted: true });
  expect(f.service.unmute({ rule: 'r' }, actor)).toEqual({ muted: false });
  f.flag(false);
  expect(() => f.service.review({}, actor)).toThrow(expect.objectContaining({ code: 'BUZZ_DISABLED' }));
  expect(f.store.review).toHaveBeenCalledTimes(1);
});

test('overlap is suppressed and the old reply cannot cross a pause and rapid resume', async () => {
  let finish;
  const acquire = jest.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ status: 'unknown' });
  const f = fixture({ monitoring: true, acquire });
  f.service.start();
  const firstSignal = acquire.mock.calls[0][0];
  await f.tick();
  expect(acquire).toHaveBeenCalledTimes(1);
  f.service.setMonitoring(false); f.service.setMonitoring(true);
  expect(firstSignal.aborted).toBe(true);
  expect(acquire).toHaveBeenCalledTimes(1);
  finish({ status: 'ok' });
  await settle();
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(f.store.observe.mock.calls).toEqual([[{ status: 'unknown' }, expect.any(Function)]]);
});

test('feature disable invalidates in-flight observations and re-enable requires explicit resume', async () => {
  let finish;
  const f = fixture({ monitoring: true, acquire: jest.fn(() => new Promise(resolve => { finish = resolve; })) });
  f.service.start();
  expect(f.service.withFlagMutation(true, () => 'same')).toBe('same');
  expect(f.store.setMonitoring).not.toHaveBeenCalled();
  expect(() => f.service.withFlagMutation(false, () => { throw new Error('malformed'); })).toThrow('malformed');
  expect(f.store.setMonitoring).not.toHaveBeenCalled();
  f.service.withFlagMutation(false, () => f.flag(false));
  f.service.withFlagMutation(true, () => f.flag(true));
  finish({ status: 'ok' }); await settle(); await f.tick();
  expect(f.store.observe).not.toHaveBeenCalled();
  expect(f.service.snapshot()).toEqual({ monitoring: false });
  expect(() => f.service.withFlagMutation(null, () => true)).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
  expect(() => f.service.setMonitoring(1)).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
});

test('an unreadable flag or externally withdrawn access closes the check before saving evidence', async () => {
  const denied = fixture({ monitoring: true, featureEnabled: () => { throw new Error('unreadable'); } });
  denied.service.start();
  expect(denied.set).not.toHaveBeenCalled();
  expect(() => denied.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_DISABLED' }));
  let finish;
  const f = fixture({ monitoring: true, acquire: jest.fn(() => new Promise(resolve => { finish = resolve; })) });
  f.service.start(); f.flag(false); finish({ status: 'ok' }); await settle();
  expect(f.store.observe).not.toHaveBeenCalled();
  expect(f.store.setMonitoring).toHaveBeenCalledWith(false);
  expect(f.logger.warn).not.toHaveBeenCalled();
});

test('local storage and transport failures leave a continuity gap and retry the next admitted check', async () => {
  const f = fixture({ monitoring: true });
  f.store.snapshot.mockImplementationOnce(() => { throw new Error('private storage path'); })
    .mockImplementationOnce(() => { throw new Error('private storage path'); });
  f.service.start(); await settle();
  expect(f.acquire).not.toHaveBeenCalled();
  expect(f.logger.warn).toHaveBeenCalledWith('[buzz] Monitoring check unavailable.');
  f.acquire.mockRejectedValueOnce(new Error('private transport error'));
  await f.tick(); await f.tick();
  expect(f.store.interrupt).toHaveBeenCalledTimes(2);
  expect(f.store.observe).toHaveBeenCalledTimes(1);
  f.persisted(false); await f.tick();
  expect(f.clear).toHaveBeenCalled();
  expect(f.acquire).toHaveBeenCalledTimes(2);
});

test('shutdown fences late responses and prevents new lifecycle work while retaining monitoring for restart', async () => {
  const f = fixture({ monitoring: true });
  f.lifecycle.isAccepting.mockReturnValue(false);
  f.service.start(); expect(f.set).not.toHaveBeenCalled();
  f.lifecycle.isAccepting.mockReturnValue(true);
  f.service.start(); await settle();
  f.lifecycle.isAccepting.mockReturnValue(false); await f.tick();
  expect(f.acquire).toHaveBeenCalledTimes(1);
  f.close(); f.service.start(); await f.tick();
  expect(f.clear).toHaveBeenCalledTimes(1);
  expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
  expect(f.store.setMonitoring).not.toHaveBeenCalled();
  const stopped = fixture(); stopped.service.stop(); stopped.service.start();
  expect(stopped.lifecycle.registerProducer).not.toHaveBeenCalled();
});

// Fail only the directory sync after the new control value has actually become visible.
function interceptActiveDecisionSync(storage, control, onSync) {
  storage.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory() && fs.existsSync(control) && fs.readFileSync(control, 'utf8') === 'true') onSync();
    fs.fsyncSync(fd);
  };
}

test.each(['Start', 'Resume'])('%s keeps checking without a browser after an ambiguous control rename', async action => {
  jest.useFakeTimers({ now: at(0) });
  const data = buzzFixture(), storage = Object.create(fs);
  let offline = false;
  const acquire = jest.fn(async () => ({
    status: offline ? 'timeout' : 'ok', at: Date.now(), hub: 'hub-A', endpoint: 'endpoint-A',
    probes: [canopy(0, { sequence: 1 })]
  }));
  const service = createBuzzService({ store: data.openStore({ fs: storage, now: Date.now }), featureEnabled: () => true, acquire });
  try {
    service.start();
    if (action === 'Resume') {
      service.setMonitoring(true);
      await jest.advanceTimersByTimeAsync(0);
      service.setMonitoring(false);
      acquire.mockClear();
    }
    const sync = jest.fn().mockImplementationOnce(() => { throw new Error('directory sync interrupted'); });
    interceptActiveDecisionSync(storage, data.control, sync);
    expect(() => service.setMonitoring(true)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    await jest.advanceTimersByTimeAsync(0);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(sync.mock.invocationCallOrder[1]).toBeLessThan(acquire.mock.invocationCallOrder[0]);
    offline = true;
    await jest.advanceTimersByTimeAsync(8 * CHECK_INTERVAL_MS);
    expect(acquire).toHaveBeenCalledTimes(9);
    expect(service.snapshot()).toMatchObject({
      monitoring: true, checkedAt: at(40), episodes: [{ kind: 'hub', openedAt: at(10), recoveredAt: null }]
    });
  } finally { service.stop(); jest.useRealTimers(); data.close(); }
});

test('an unconfirmed Start stays unavailable across restart until storage can confirm it without an inbox visit', async () => {
  const data = buzzFixture(), storage = Object.create(fs);
  const open = () => fixture({ store: data.openStore({ fs: storage }) });
  const first = open(), next = open();
  const unavailable = expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' });
  try {
    first.service.start();
    const sync = jest.fn(() => { throw new Error('directory sync unavailable'); });
    interceptActiveDecisionSync(storage, data.control, sync);
    expect(() => first.service.setMonitoring(true)).toThrow(unavailable);
    await settle();
    expect(fs.readFileSync(data.control, 'utf8')).toBe('true');
    expect(() => first.service.snapshot()).toThrow(unavailable);
    await first.tick();
    expect(first.acquire).not.toHaveBeenCalled();
    first.close();
    next.service.start(); await settle(); await next.tick();
    expect(() => next.service.snapshot()).toThrow(unavailable);
    expect(next.acquire).not.toHaveBeenCalled();
    delete storage.fsyncSync;
    await next.tick();
    expect(next.acquire).toHaveBeenCalledTimes(1);
    expect(next.service.snapshot().monitoring).toBe(true);
  } finally { first.service.stop(); next.service.stop(); data.close(); }
});

test.each(['rename rejected', 'Owner paused'])('a failed Start stays paused after restart when %s', async outcome => {
  const data = buzzFixture(), storage = Object.create(fs);
  const f = fixture({ store: data.openStore({ fs: storage }) }), next = fixture({ store: data.openStore() });
  try {
    f.service.start();
    if (outcome === 'rename rejected') {
      storage.renameSync = (from, to) => {
        if (path.basename(to) === 'buzz-monitoring.json' && fs.readFileSync(from, 'utf8') === 'true') throw new Error('rename failed');
        fs.renameSync(from, to);
      };
    } else {
      interceptActiveDecisionSync(storage, data.control, () => { throw new Error('directory sync unavailable'); });
    }
    expect(() => f.service.setMonitoring(true)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    await settle();
    const paused = outcome === 'Owner paused' ? f.service.setMonitoring(false) : f.service.snapshot();
    expect(paused.monitoring).toBe(false);
    await f.tick();
    expect(f.acquire).not.toHaveBeenCalled();
    f.close();
    next.service.start(); await settle();
    expect(next.service.snapshot()).toMatchObject({ monitoring: false, everStarted: true });
    expect(next.acquire).not.toHaveBeenCalled();
    next.service.setMonitoring(true); await settle();
    expect(next.acquire).toHaveBeenCalledTimes(1);
  } finally { f.service.stop(); next.service.stop(); data.close(); }
});

test('a failed pause write is retried before reporting monitoring state or allowing another acquisition', async () => {
  const data = buzzFixture(), storage = Object.create(fs);
  const f = fixture({ store: data.openStore({ fs: storage }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    storage.renameSync = () => { throw new Error('Atomic write failed'); };
    expect(() => f.service.setMonitoring(false)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    await f.tick();
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(data.openStore().snapshot().monitoring).toBe(true);
    delete storage.renameSync;
    expect(f.service.snapshot().monitoring).toBe(false);
    expect(data.openStore().snapshot().monitoring).toBe(false);
    f.service.setMonitoring(true); await settle(); await f.tick();
    expect(f.acquire).toHaveBeenCalledTimes(3);
  } finally { f.service.stop(); data.close(); }
});

test.each(['retry interval', 'graceful shutdown'])('persists an unacknowledged Pause on %s without opening the inbox', async recovery => {
  const data = buzzFixture(), storage = Object.create(fs);
  const f = fixture({ store: data.openStore({ fs: storage }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    storage.renameSync = () => { throw new Error('storage offline'); };
    expect(() => f.service.setMonitoring(false)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    await f.tick();
    expect(f.logger.warn).toHaveBeenCalledWith('[buzz] Could not persist the monitoring pause.');
    expect(data.openStore().snapshot().monitoring).toBe(true);
    delete storage.renameSync;
    if (recovery === 'retry interval') await f.tick();
    expect(data.openStore().snapshot().monitoring).toBe(recovery === 'graceful shutdown');
    f.close();
    const next = fixture({ store: data.openStore() });
    next.service.start(); await settle();
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(next.acquire).not.toHaveBeenCalled();
    expect(next.service.snapshot().monitoring).toBe(false);
    next.service.stop();
  } finally { f.service.stop(); data.close(); }
});

test('production service retains a browser-closed outage and recovery through restart, review and mute', async () => {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-buzz-service-'));
  const initial = Date.UTC(2026, 10, 1);
  let at = initial, offline = false, tick;
  const getJson = jest.fn(async resource => {
    if (offline) throw Object.assign(new Error('connection failed'), { code: 'ECONNREFUSED' });
    return {
      buzz_check: new URL(resource, 'http://fixture').searchParams.get('check'), node_id: 'hubA',
      config_source: 'pi', config_sync_enabled: false, sender_enabled: true,
      transition: { available: true, unresolved_count: 0 }, active_scopes: [
        { terrarium_id: 'new-habitat', label: 'Canopy', channel: 0, assignment_identity: 'a'.repeat(64),
          latest_sample_sequence: 1 + (at - initial) / CHECK_INTERVAL_MS, latest_sample_timestamp: new Date(at).toISOString() }
      ]
    };
  });
  const open = () => createBuzzService({ fs, path, notesDir, now: () => at, featureEnabled: () => true,
    piClient: { baseUrl: 'http://fixture.invalid', getJson },
    setIntervalFn: fn => { tick = fn; return 1; }, clearIntervalFn: jest.fn() });
  try {
    let service = open();
    service.setMonitoring(true); expect(getJson).not.toHaveBeenCalled();
    service.start(); await settle();
    offline = true;
    at += CHECK_INTERVAL_MS; await tick();
    expect(service.snapshot().episodes).toHaveLength(0);
    at += CHECK_INTERVAL_MS; await tick();
    const opened = service.snapshot().episodes[0];
    expect(opened.kind).toBe('hub');
    service.stop();
    at += 24 * 3600000;
    offline = false; service = open(); service.start(); await settle();
    const recovered = service.snapshot().episodes[0];
    expect(recovered.id).toBe(opened.id);
    expect(recovered.recoveredAt).toBe(at);
    expect(recovered.reviewedAt).toBeNull();
    service.review({ id: recovered.id, revision: recovered.revision }, 'Team keeper');
    const muted = service.mute({ id: recovered.id }, 'Installation Owner');
    expect(muted.mutes).toHaveLength(1);
    expect(service.unmute({ rule: recovered.rule }, 'Installation Owner').mutes).toEqual([]);
    service.stop();
  } finally { fs.rmSync(notesDir, { recursive: true, force: true }); }
});

test('an established ledger temporarily missing during a poll is retried without an inbox visit', async () => {
  const data = buzzFixture(), f = fixture({ store: data.store });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    fs.renameSync(data.file, data.file + '.saved');
    await f.tick(); await f.tick();
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(f.clear).not.toHaveBeenCalled();
    expect(() => data.openStore().snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    fs.renameSync(data.file + '.saved', data.file);
    await f.tick();
    expect(f.acquire).toHaveBeenCalledTimes(2);
    expect(f.service.snapshot()).toMatchObject({ monitoring: true, everStarted: true });
  } finally { f.service.stop(); data.close(); }
});

test.each(['before shutdown', 'after restart'])('Pause during ledger loss survives restoration %s', async restored => {
  const data = buzzFixture();
  const pushStore = require('../lib/buzz-push-store').createBuzzPushStore({ fs, path, notesDir: data.notesDir });
  const f = fixture({ store: data.store, pushStore });
  const next = fixture({ store: data.openStore() });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    const endpoint = 'https://web.push.apple.com/lost';
    f.service.subscribePush('keeper', { endpoint, keys: makeKeys() });
    f.service.subscribePush('keeper', { endpoint: 'https://web.push.apple.com/spare', keys: makeKeys() });
    f.service.subscribePush('owner', { endpoint: 'https://web.push.apple.com/other', keys: makeKeys() });
    fs.renameSync(data.file, data.file + '.saved');
    const receipt = { monitoring: false, historyUnavailable: true };
    expect(f.service.setMonitoring(false)).toEqual(receipt);
    expect(f.service.pushStatus('keeper')).toMatchObject({ monitoring: false, subscriptionCount: 2 });
    expect(f.service.unsubscribePush('keeper', { endpoint }).subscriptionCount).toBe(1);
    expect(f.service.revokeUserPush('keeper').removed).toBe(1);
    expect(f.service.pushStatus('keeper').subscriptionCount).toBe(0);
    expect(f.service.pushStatus('owner').subscriptionCount).toBe(1);
    expect(() => f.service.subscribePush('keeper', { endpoint, keys: makeKeys() })).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    expect(f.service.setMonitoring(false)).toEqual(receipt);
    expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    expect(() => f.service.setMonitoring(true)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    expect(fs.existsSync(data.file)).toBe(false);
    expect(fs.readFileSync(data.control, 'utf8')).toBe('false');
    await f.tick();
    if (restored === 'before shutdown') fs.renameSync(data.file + '.saved', data.file);
    f.close();
    next.service.start(); await settle();
    if (restored === 'after restart') {
      fs.renameSync(data.file + '.saved', data.file);
      await next.tick();
    }
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(next.acquire).not.toHaveBeenCalled();
    expect(next.service.snapshot()).toMatchObject({ monitoring: false, everStarted: true });
    next.service.setMonitoring(true); await settle();
    expect(next.acquire).toHaveBeenCalledTimes(1);
  } finally { next.service.stop(); f.service.stop(); data.close(); }
});

test('Pause remains unconfirmed when the control rename succeeds but its directory cannot be synced', async () => {
  const data = buzzFixture(), storage = Object.create(fs), f = fixture({ store: data.openStore({ fs: storage }) });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    fs.renameSync(data.file, data.file + '.saved');
    storage.fsyncSync = fd => {
      if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
      fs.fsyncSync(fd);
    };
    expect(() => f.service.setMonitoring(false)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
    expect(fs.readFileSync(data.control, 'utf8')).toBe('false');
    delete storage.fsyncSync;
    expect(f.service.setMonitoring(false)).toEqual({ monitoring: false, historyUnavailable: true });
    fs.renameSync(data.file + '.saved', data.file);
    await f.tick();
    expect(f.acquire).toHaveBeenCalledTimes(1);
    expect(data.openStore().snapshot()).toMatchObject({ monitoring: false, everStarted: true });
  } finally { f.service.stop(); data.close(); }
});

test('startup with unreadable experimental authority persists the resume requirement without browser traffic', async () => {
  const data = buzzFixture();
  let readable = false;
  const f = fixture({ store: data.store, featureEnabled: () => {
    if (!readable) throw new Error('flag temporarily unreadable');
    return true;
  } });
  const next = fixture({ store: data.openStore() });
  try {
    data.store.setMonitoring(true);
    f.service.start();
    readable = true;
    f.close();
    next.service.start(); await settle();
    expect(f.acquire).not.toHaveBeenCalled();
    expect(next.acquire).not.toHaveBeenCalled();
    expect(next.service.snapshot()).toMatchObject({ monitoring: false, everStarted: true });
  } finally { next.service.stop(); f.service.stop(); data.close(); }
});

test('a default-off installation stays idle and leaves private storage empty on startup and shutdown', () => {
  const data = buzzFixture(), f = fixture({ enabled: false, store: data.store });
  try {
    f.service.start(); f.close();
    expect(f.set).not.toHaveBeenCalled();
    expect(f.acquire).not.toHaveBeenCalled();
    expect(fs.readdirSync(data.notesDir)).toEqual([]);
  } finally { data.close(); }
});

test('default scheduling uses an unreferenced interval that is cleared on stop', async () => {
  jest.useFakeTimers();
  try {
    const store = { snapshot: () => ({ monitoring: true }), interrupt: jest.fn(), observe: jest.fn() };
    const service = createBuzzService({ store, featureEnabled: () => true, acquire: async () => ({ status: 'unknown' }) });
    service.start();
    await jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(store.observe).toHaveBeenCalledTimes(2);
    service.stop();
    await jest.advanceTimersByTimeAsync(CHECK_INTERVAL_MS);
    expect(store.observe).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  } finally { jest.useRealTimers(); }
});

test('repairing an unreadable flag never revives the previous monitoring decision', async () => {
  const f = fixture({ monitoring: true, enabled: false });
  f.service.start();
  expect(f.store.snapshot).not.toHaveBeenCalled();
  f.flag(true);
  expect(f.service.snapshot().monitoring).toBe(false);
  expect(f.acquire).not.toHaveBeenCalled();
  f.service.setMonitoring(true); await settle();
  expect(f.acquire).toHaveBeenCalledTimes(1);
  f.flag(false);
  expect(() => f.service.snapshot()).toThrow(expect.objectContaining({ code: 'BUZZ_DISABLED' }));
  f.flag(true);
  f.service.withFlagMutation(true, () => 'verified');
  expect(f.service.snapshot().monitoring).toBe(false);
});

test('multi-domain diagnostics prioritize unknown over partial and attach sanitized domainReasons without persisting them', async () => {
  const data = buzzFixture();
  let observation = {
    status: 'ok', at: at(0), hub: 'hub', endpoint: 'endpoint',
    probes: [canopy(0, { sequence: 1 })],
    senderEnabled: true,
    delivery: { status: 'maintenance', reason: 'server_delivery_maintenance', assignments: [] },
    cameras: { status: 'unknown', reason: 'camera_archive_unavailable', timezone: 'Etc/UTC', cameras: [] }
  };
  const f = fixture({ store: data.store, acquire: async () => observation });
  try {
    f.service.setMonitoring(true); f.service.start(); await settle();
    const snap = f.service.snapshot();
    expect(snap.coverage).toBe('partial');
    expect(snap.domains).toEqual({ sensors: 'available', historyDelivery: 'partial', cameras: 'unknown' });
    expect(snap.coverageReason).toBe('camera_archive_unavailable');
    expect(snap.domainReasons).toEqual({
      historyDelivery: 'server_delivery_maintenance',
      cameras: 'camera_archive_unavailable'
    });
    const persisted = JSON.parse(fs.readFileSync(data.file, 'utf8'));
    expect(JSON.stringify(persisted)).not.toContain('domainReasons');
    expect(JSON.stringify(persisted)).not.toContain('camera_archive_unavailable');
    data.setClock(at(5));
    observation = {
      status: 'ok', at: at(5), hub: 'hub', endpoint: 'endpoint',
      probes: [canopy(5, { sequence: 2 })],
      senderEnabled: true,
      delivery: { status: 'unconfigured', assignments: [] },
      cameras: { status: 'unconfigured', timezone: 'Etc/UTC', cameras: [] }
    };
    await f.tick();
    expect(f.service.snapshot().coverage).toBe('available');
    expect(f.service.snapshot()).not.toHaveProperty('coverageReason');
    expect(f.service.snapshot()).not.toHaveProperty('domainReasons');
  } finally { f.service.stop(); data.close(); }
});

test('rechecks restoreBlocked and restoreEpoch before applying observations and resets evidence spanning a restore', async () => {
  const data = buzzFixture();
  const t0 = Date.parse('2026-07-05T10:00:00.000Z');
  const camId = 'a'.repeat(64);
  const photoperiod = { available: true, entries: [{ startMinutes: 8 * 60, endMinutes: 20 * 60, timingMode: 'wall_clock_end', durationMinutes: null }] };
  let clock = t0;
  let blocked = false;
  let epoch = 0;
  let midAcquire = null;
  let timerFn = null;
  const service = createBuzzService({
    store: data.store,
    featureEnabled: () => true,
    restoreBlocked: () => blocked,
    restoreEpoch: () => epoch,
    setIntervalFn: fn => { timerFn = fn; return 1; },
    clearIntervalFn: () => { timerFn = null; },
    acquire: async () => {
      const obs = {
        status: 'unconfigured', at: clock, hub: '', probes: [],
        delivery: { status: 'ok', assignments: [] },
        cameras: {
          status: 'ok', timezone: 'Etc/UTC', partial: false,
          cameras: [{
            terrarium: 'fern', prefix: 'fern', identity: camId, status: 'ok',
            frame: { stamp: '20260705100000', filenameAt: t0, mtimeAt: t0 },
            photoperiod
          }]
        }
      };
      if (midAcquire) await midAcquire();
      return obs;
    }
  });
  try {
    data.setClock(t0);
    service.setMonitoring(true);
    service.start();
    await settle();
    // Advance camera right up to the 2-hour lights-on threshold (120m elapsed, 1 check shy of opening).
    for (let m = 5; m <= 120; m += 5) {
      clock = t0 + m * 60000;
      data.setClock(clock);
      await timerFn();
    }
    expect(service.snapshot().episodes).toEqual([]);

    // At minute 125 (would open incident!), restore starts mid-acquisition -> fenced as restore_in_progress!
    clock = t0 + 125 * 60000;
    data.setClock(clock);
    midAcquire = () => { blocked = true; };
    await timerFn();
    midAcquire = null;
    expect(service.snapshot().episodes).toEqual([]);
    expect(service.snapshot().domains.cameras).toBe('partial');
    expect(service.snapshot().coverageReason).toBe('restore_in_progress');

    // Restore completes mid-acquisition on next check (blocked=false before & after, epoch 0 -> 1) -> interrupts and resets!
    blocked = false;
    clock = t0 + 130 * 60000;
    data.setClock(clock);
    midAcquire = () => { epoch = 1; };
    await timerFn();
    midAcquire = null;
    expect(service.snapshot().episodes).toEqual([]);
    expect(service.snapshot().coverageReason).toBe('restore_in_progress');

    // Restore mutation between ticks (notifyRestoreMutation / epoch advance) interrupts cleanly.
    epoch = 2;
    service.notifyRestoreMutation();
    clock = t0 + 135 * 60000;
    data.setClock(clock);
    await timerFn();
    expect(service.snapshot().episodes).toEqual([]);
    expect(service.snapshot().domains.cameras).toBe('available');
  } finally { service.stop(); data.close(); }
});

function makeKeys() {
  const crypto = require('node:crypto');
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
  };
}

test('closed-tab Web Push lazily initializes VAPID, fires only on newly eligible unmuted openings, prunes 404/410, and enforces account and pause revocation', async () => {
  const { verifyVapidJwt } = require('../lib/buzz-push-vapid');

  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-buzz-push-service-'));
  let enabledFlag = false;
  let clock = at(0);
  let offline = false;
  let tick = null;
  let eligibleUsers = new Set(['owner-1', 'keeper-1']);
  let authVerified = true;
  const pushCalls = [];
  const nextStatusByUrl = new Map();
  const logger = { warn: jest.fn(), info: jest.fn() };

  const fetchImpl = jest.fn(async (url, init) => {
    pushCalls.push({ url, init });
    const handler = nextStatusByUrl.get(url);
    if (typeof handler === 'function') return handler(url, init);
    return { status: handler ?? 201 };
  });
  const getJson = jest.fn(async resource => {
    if (offline) throw Object.assign(new Error('connection failed'), { code: 'ECONNREFUSED' });
    return {
      buzz_check: new URL(resource, 'http://fixture').searchParams.get('check'), node_id: 'hubPush',
      config_source: 'pi', config_sync_enabled: false, sender_enabled: true,
      transition: { available: true, unresolved_count: 0 }, active_scopes: [
        { terrarium_id: 'fern', label: 'Canopy', channel: 0, assignment_identity: 'a'.repeat(64),
          latest_sample_sequence: 1 + Math.floor((clock - at(0)) / CHECK_INTERVAL_MS), latest_sample_timestamp: new Date(clock).toISOString() }
      ]
    };
  });
  const open = () => createBuzzService({
    fs, path, notesDir, now: () => clock, logger,
    featureEnabled: () => enabledFlag,
    readPushEligibleUsers: () => ({ verified: authVerified, eligibleIds: new Set(eligibleUsers) }),
    fetch: fetchImpl,
    resolvePushHost: async () => [{ address: '142.250.185.78', family: 4 }],
    piClient: { baseUrl: 'http://fixture.invalid', getJson },
    setIntervalFn: fn => { tick = fn; return 1; },
    clearIntervalFn: jest.fn()
  });

  try {
    let service = open();
    service.start();
    // Default-off: zero files in NOTES_DIR, push endpoints return BUZZ_DISABLED.
    expect(fs.readdirSync(notesDir)).toEqual([]);
    expect(() => service.pushStatus('owner-1')).toThrow(expect.objectContaining({ code: 'BUZZ_DISABLED' }));

    // Revealing experimental flag lazily initializes VAPID keypair (0600 inside 0700 auth/).
    service.withFlagMutation(true, () => { enabledFlag = true; return true; });
    const vapidPath = path.join(notesDir, 'auth', 'buzz-push-vapid.json');
    expect(fs.existsSync(vapidPath)).toBe(true);
    expect(fs.statSync(vapidPath).mode & 0o777).toBe(0o600);

    const status = service.pushStatus('owner-1');
    expect(status).toMatchObject({ publicKey: expect.any(String), subscriptionCount: 0, maxPerUser: 8, monitoring: false });

    const ownerEp = 'https://fcm.googleapis.com/fcm/send/owner-browser';
    const keeperEp = 'https://updates.push.services.mozilla.com/wpush/v2/keeper-browser';
    const goneEp = 'https://web.push.apple.com/stale-browser';
    service.subscribePush('owner-1', { endpoint: ownerEp, keys: makeKeys() });
    service.subscribePush('owner-1', { endpoint: goneEp, keys: makeKeys() });
    service.subscribePush('keeper-1', { endpoint: keeperEp, keys: makeKeys() });
    nextStatusByUrl.set(goneEp, 410);

    service.setMonitoring(true);
    service.stop();
    service = open();
    service.start();
    await settle();
    expect(pushCalls).toHaveLength(0);

    // Trigger hub outage: 1st timeout stays quiet, 2nd opens incident -> pushes fire ONCE per valid sub, 410 pruned!
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(pushCalls).toHaveLength(0);
    clock += CHECK_INTERVAL_MS; await tick(); await settle(); await settle();
    expect(pushCalls).toHaveLength(3);
    expect(pushCalls.every(call => call.init.body === undefined && call.init.headers['Content-Length'] === '0')).toBe(true);
    const ownerCall = pushCalls.find(call => call.url === ownerEp);
    const vapidMatch = /^vapid t=([^,]+), k=(.+)$/.exec(ownerCall.init.headers.Authorization);
    expect(verifyVapidJwt(vapidMatch[1], vapidMatch[2], { audience: 'https://fcm.googleapis.com', nowMs: clock }).valid).toBe(true);
    expect(service.pushStatus('owner-1').subscriptionCount).toBe(1);

    // Repeated check while incident remains open -> QUIET!
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(pushCalls).toHaveLength(3);

    // Restart with open incident backlog -> QUIET!
    service.stop();
    service = open();
    service.start();
    await settle();
    expect(pushCalls).toHaveLength(3);

    // Recovery -> QUIET!
    offline = false;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(pushCalls).toHaveLength(3);

    // Disable keeper-1 (account disabled / deleted / role lost): next tick revokes keeper-1 subscriptions and never pushes to keeper-1!
    eligibleUsers.delete('keeper-1');
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(service.pushStatus('owner-1').subscriptionCount).toBe(1);
    const subsOnDisk = JSON.parse(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'), 'utf8'));
    expect(subsOnDisk.subscriptions.map(item => item.userId)).toEqual(['owner-1']);
    clock += CHECK_INTERVAL_MS; await tick(); await settle(); await settle();
    expect(pushCalls).toHaveLength(4);
    expect(pushCalls[3].url).toBe(ownerEp);

    // Mute hub rule -> recover -> next hub outage opens muted -> QUIET!
    const activeHub = service.snapshot().episodes[0];
    service.mute({ id: activeHub.id }, 'Owner');
    offline = false;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(pushCalls).toHaveLength(4);

    // Unmute -> recover -> unverified auth fails closed without deleting valid subscriptions!
    service.unmute({ rule: activeHub.rule }, 'Owner');
    offline = false;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    authVerified = false;
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(pushCalls).toHaveLength(4);
    expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'auth', 'buzz-push-subscriptions.json'), 'utf8')).subscriptions).toHaveLength(1);
    expect(() => service.subscribePush('owner-1', { endpoint: ownerEp, keys: makeKeys() }))
      .toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

    // Re-verify auth -> hanging push does NOT block the next monitoring tick, and pausing aborts it immediately!
    authVerified = true;
    offline = false;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    let abortedSignal = null;
    nextStatusByUrl.set(ownerEp, (_url, { signal }) => new Promise((_resolve, reject) => {
      abortedSignal = signal;
      signal.addEventListener('abort', () => reject(new Error('paused')), { once: true });
    }));
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(abortedSignal).not.toBeNull();
    expect(abortedSignal.aborted).toBe(false);
    // Subsequent monitoring tick runs immediately even while the previous push is still hanging.
    const callsBeforeNextTick = getJson.mock.calls.length;
    clock += CHECK_INTERVAL_MS; await tick();
    expect(getJson.mock.calls.length).toBe(callsBeforeNextTick + 1);
    // Pausing aborts the still-hanging background push immediately.
    service.setMonitoring(false);
    expect(abortedSignal.aborted).toBe(true);

    // Mid-batch subscription removal/reassignment revalidation skips queued sends!
    service.setMonitoring(true);
    await settle();
    const epFirst = 'https://fcm.googleapis.com/fcm/send/batch-first';
    const epSecond = 'https://updates.push.services.mozilla.com/wpush/v2/batch-second';
    service.revokeUserPush('owner-1');
    service.subscribePush('owner-1', { endpoint: epFirst, keys: makeKeys() });
    service.subscribePush('owner-1', { endpoint: epSecond, keys: makeKeys() });
    let releaseFirst;
    const sentUrls = [];
    const serialService = createBuzzService({
      fs, path, notesDir, now: () => clock, logger,
      featureEnabled: () => enabledFlag,
      readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['owner-1']) }),
      pushSender: require('../lib/buzz-push-sender').createBuzzPushSender({
        concurrency: 1,
        resolveHost: async () => [{ address: '142.250.185.78', family: 4 }],
        now: () => clock,
        logger,
        fetchImpl: async url => {
          sentUrls.push(url);
          if (url === epFirst) {
            await new Promise(resolve => { releaseFirst = resolve; });
          }
          return { status: 201 };
        }
      }),
      piClient: { baseUrl: 'http://fixture.invalid', getJson },
      setIntervalFn: fn => { tick = fn; return 1; },
      clearIntervalFn: jest.fn()
    });
    service.stop();
    offline = false;
    serialService.start();
    await settle();
    offline = true;
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    clock += CHECK_INTERVAL_MS; await tick(); await settle();
    expect(sentUrls).toEqual([epFirst]);
    // Remove epSecond while epFirst is still in flight -> epSecond MUST NOT be sent!
    serialService.unsubscribePush('owner-1', { endpoint: epSecond });
    releaseFirst();
    await settle(); await settle();
    expect(sentUrls).toEqual([epFirst]);
    service = serialService;

    // Clean unsubscribe and revokeUserPush.
    expect(service.unsubscribePush('owner-1', { endpoint: epFirst }).subscriptionCount).toBe(0);
    service.subscribePush('owner-1', { endpoint: ownerEp, keys: makeKeys() });
    expect(service.revokeUserPush('owner-1').subscriptionCount).toBe(0);

    // Ineligible user rejected by subscribePush with BUZZ_FORBIDDEN.
    expect(() => service.subscribePush('keeper-1', { endpoint: keeperEp, keys: makeKeys() }))
      .toThrow(expect.objectContaining({ code: 'BUZZ_FORBIDDEN' }));

    service.stop();
  } finally {
    fs.rmSync(notesDir, { recursive: true, force: true });
  }
});

test('push workers respect lifecycle admission, current access and durable monitoring decisions', async () => {
  let accepting = true, enabled = true, monitoring = true, verified = true;
  let tick, sequence = 0;
  const subscriptions = [];
  const episodes = [];
  const snapshot = () => ({ monitoring, episodes, coverage: 'available' });
  const batch = Promise.withResolvers();
  const sendBatch = jest.fn(() => batch.promise);
  const run = jest.fn(async (_label, work) => work());
  const eligibleIds = new Set(['owner']);
  const service = createBuzzService({
    featureEnabled: () => enabled,
    runtimeLifecycle: { registerProducer: jest.fn(), isAccepting: () => accepting, run },
    readPushEligibleUsers: () => ({ verified, eligibleIds }),
    store: { snapshot, interrupt: jest.fn(), observe: () => {
      episodes.push({ id: `opening-${++sequence}`, openedAt: 100, alertEligible: true, recoveredAt: null, retiredAt: null, reviewedAt: null });
      if (sequence === 2) accepting = false;
      return snapshot();
    } },
    acquire: async () => ({ status: 'ok', at: 100 }),
    pushStore: { ensureVapidKeypair: () => ({}), listSubscriptions: () => subscriptions,
      pruneIneligibleUsers: () => 0, pruneByHashes: () => 0, hasActiveSubscription: () => true },
    pushSender: { sendBatch }, setIntervalFn: fn => { tick = fn; return 1; }, clearIntervalFn: jest.fn()
  });
  service.start();
  await settle();
  expect(run).toHaveBeenCalledWith('buzz-push', expect.any(Function));
  expect(sendBatch).not.toHaveBeenCalled();
  const sub = { id: 'device', userId: 'owner', createdAt: 99 };
  subscriptions.push(sub);
  await tick();
  expect(sendBatch).not.toHaveBeenCalled();
  accepting = true;
  await tick();
  const { canSend } = sendBatch.mock.calls[0][2];
  expect(canSend(sub)).toBe(true);
  expect(canSend({ ...sub, createdAt: 100 })).toBe(false);
  expect(canSend({ ...sub, createdAt: 101 })).toBe(false);
  verified = false;
  expect(canSend(sub)).toBe(false);
  verified = true;
  eligibleIds.clear();
  expect(canSend(sub)).toBe(false);
  eligibleIds.add('owner');
  monitoring = false;
  expect(canSend(sub)).toBe(false);
  monitoring = true;
  enabled = false;
  expect(canSend(sub)).toBe(false);
  batch.resolve({ goneIds: ['expired'] });
  await settle();
  service.stop();
});

test('push methods fail closed with BUZZ_UNAVAILABLE when push storage is absent, and push errors never break monitoring', async () => {
  const f = fixture();
  expect(() => f.service.pushStatus('owner')).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
  expect(() => f.service.subscribePush('owner', {})).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
  expect(() => f.service.unsubscribePush('owner', {})).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
  expect(() => f.service.revokeUserPush('owner')).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
  expect(f.service.reconcilePushSubscriptions()).toBe(0);

  // Failing pushStore during flag reveal, start, reconcile, and dispatch logs sanitized warnings without throwing.
  const warn = jest.fn();
  const brokenPushStore = {
    ensureVapidKeypair: jest.fn(() => { throw new Error('disk full'); }),
    pruneIneligibleUsers: jest.fn(() => { throw new Error('disk full'); }),
    listSubscriptions: jest.fn(() => [{ id: 's1', userId: 'owner', endpoint: 'https://fcm.googleapis.com/a', keys: {} }])
  };
  let tick;
  const openEp = {
    id: 'ep-new', rule: 'r1', kind: 'hub', source: 'Sensor hub', affected: [],
    openedAt: 100, recoveredAt: null, retiredAt: null, reviewedAt: null, reviewedBy: null,
    revision: 1, historyOnly: false, alertEligible: true, grouped: false, events: []
  };
  let episodes = [];
  const store = {
    snapshot: () => ({ monitoring: true, coverage: 'available', episodes, mutes: [] }),
    setMonitoring: () => ({ monitoring: true, coverage: 'available', episodes, mutes: [] }),
    interrupt: jest.fn(),
    observe: () => {
      episodes = [openEp];
      return { monitoring: true, coverage: 'available', episodes, mutes: [] };
    }
  };
  const svc = createBuzzService({
    store,
    pushStore: brokenPushStore,
    pushSender: { sendBatch: jest.fn(), resetLogState: jest.fn() },
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['owner']) }),
    acquire: async () => ({ status: 'ok', at: 100 }),
    featureEnabled: () => true,
    logger: { warn },
    setIntervalFn: fn => { tick = fn; return 1; },
    clearIntervalFn: jest.fn()
  });
  svc.withFlagMutation(true, () => true);
  svc.setMonitoring(true);
  svc.start();
  await settle();
  expect(svc.reconcilePushSubscriptions()).toBe(0);
  expect(warn).toHaveBeenCalledWith('[buzz-push] Could not initialize Web Push VAPID keys.');
  expect(warn).toHaveBeenCalledWith('[buzz-push] Closed-tab push dispatch unavailable.');
  svc.stop();

  // Coalesced follow-up dispatch when a second incident opens while pushInFlight is active,
  // plus fail-closed when hasActiveSubscription throws.
  let finishBatch;
  const sendBatch = jest.fn()
    .mockImplementationOnce((subs, _v, opts) => {
      expect(opts.canSend(subs[0])).toBe(false);
      return new Promise(resolve => { finishBatch = () => resolve({ sent: 0, failed: 0, skipped: 1, goneIds: [], categories: [] }); });
    })
    .mockImplementationOnce(() => new Promise(resolve => { finishBatch = () => resolve({ goneIds: [] }); }));
  let count = 0;
  let eps = [];
  let coalesceTick;
  const mutes = [];
  const coalesceStore = {
    snapshot: () => ({ monitoring: true, coverage: 'available', episodes: eps, mutes }),
    setMonitoring: () => ({ monitoring: true, coverage: 'available', episodes: eps, mutes: [] }),
    interrupt: jest.fn(),
    observe: () => {
      count += 1;
      eps = [...eps, { ...openEp, id: `ep-${count}` }];
      return { monitoring: true, coverage: 'available', episodes: eps, mutes: [] };
    }
  };
  const coalesceSvc = createBuzzService({
    store: coalesceStore,
    pushStore: {
      ensureVapidKeypair: () => ({ publicKey: 'k', privateKey: {} }),
      pruneIneligibleUsers: () => 0,
      listSubscriptions: () => [{ id: 's1', userId: 'owner', createdAt: 90, endpoint: 'https://fcm.googleapis.com/a', endpointHash: 'a'.repeat(64), keys: {} }],
      hasActiveSubscription: jest.fn(() => true).mockImplementationOnce(() => { throw new Error('read failure'); })
    },
    pushSender: { sendBatch, resetLogState: jest.fn() },
    readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['owner']) }),
    acquire: async () => ({ status: 'ok', at: 100 }),
    featureEnabled: () => true,
    logger: { warn: jest.fn(), info: jest.fn() },
    setIntervalFn: fn => { coalesceTick = fn; return 1; },
    clearIntervalFn: jest.fn()
  });
  coalesceSvc.start();
  await settle();
  // Second incident opens while batch #1 is in flight -> sets pushPending = true and runs coalesced batch #2 after finishBatch!
  await coalesceTick();
  expect(sendBatch).toHaveBeenCalledTimes(1);
  const [subs, , firstBatch] = sendBatch.mock.calls[0];
  expect(firstBatch.canSend(subs[0])).toBe(true);
  mutes.push({ rule: openEp.rule });
  expect(firstBatch.canSend(subs[0])).toBe(false);
  mutes.pop();
  eps[0].reviewedAt = 101;
  expect(firstBatch.canSend(subs[0])).toBe(false);
  finishBatch();
  await settle(); await settle();
  expect(sendBatch).toHaveBeenCalledTimes(2);
  const secondBatch = sendBatch.mock.calls[1][2];
  expect(secondBatch.canSend(subs[0])).toBe(true);
  eps[1].recoveredAt = 102;
  expect(secondBatch.canSend(subs[0])).toBe(false);
  finishBatch();
  await settle();
  coalesceSvc.stop();
});
