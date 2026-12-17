'use strict';

const { EventEmitter } = require('node:events');
const { createCli, parseArgs } = require('../scripts/local-ci/queue/cli');

const id = 'a'.repeat(32), sha = 'b'.repeat(40), moved = 'c'.repeat(40);

function fixture() {
  const lines = [], calls = [];
  let time = 0, request = { id, phase: 'queued', baseMode: 'live-master', expectedBase: sha,
    checkout: '/checkout', deadlineAt: 600000, runtimeMs: 3600000 };
  const view = () => ({ requests: [{ ...request }] });
  const store = {
    commonDir: '/common', status: jest.fn(() => view()),
    reserve: jest.fn(spec => { calls.push('reserve'); request = { ...request, ...spec, phase: 'submitting' }; }),
    confirm: jest.fn(() => { calls.push('confirm'); request.phase = 'queued'; return view(); }),
    cancel: jest.fn((_, options) => { calls.push('cancel'); request.phase = options.reason; }),
    noteDequeue: jest.fn((_, value) => { calls.push('note'); request.dequeue = value; }),
    requestStop: jest.fn(() => calls.push('requestStop'))
  };
  const transport = {
    submit: jest.fn(() => { calls.push('submit'); return { ok: true }; }),
    dequeue: jest.fn(() => { calls.push('dequeue'); return { ok: true }; }),
    stop: jest.fn(() => { calls.push('stop'); return { ok: true }; })
  };
  const deps = { store, transport, stdout: { write: text => lines.push(text) }, signals: new EventEmitter(),
    loadProfile: jest.fn(() => ({ port: 8845, authMode: 'builtin', serviceCheckout: '/service', username: 'secret-user', password: 'secret-pass' })),
    initProfile: jest.fn(() => ({ port: 8845, username: 'secret-user', password: 'secret-pass' })),
    migrateProfile: jest.fn(() => ({ ok: true, dryRun: true, alreadyMigrated: false, migrated: false, canMigrate: true,
      fromAuthMode: 'basic', toAuthMode: 'builtin', profileDir: '/profile', config: '/profile/config.yaml',
      port: 8845, daemonReachable: false, activeRun: false, blocked: false, username: 'secret-user', password: 'secret-pass',
      tokenSecret: 'secret-token', pinUpgrade: true, fromSha256: 'old', toSha256: 'new' })),
    probeDaemon: jest.fn(() => true), randomId: () => id,
    inspectCandidateForSubmit: jest.fn(() => ({ checkout: '/checkout', expectedBase: sha, toolset: null, sourcePin: {}, candidatePin: {} })),
    readRemoteMaster: jest.fn(() => ({ ok: true, sha })), reconcileQueue: jest.fn(() => ({ ok: true })),
    runWorker: jest.fn(() => ({ exitCode: 0 })), now: () => time,
    sleep: async ms => { time += ms; }, heartbeatMs: 1000 };
  return { deps, store, transport, calls, lines, setRequest: value => { request = { ...request, ...value }; },
    main: (args, env) => createCli(deps).main(args, env), output: () => JSON.parse(lines.at(-1)) };
}

test('validates flags, shorthands, conflicts, bounds and identifiers', () => {
  expect(parseArgs(['submit', '--prepare-toolset']).options.kind).toBe('prepare-and-validate');
  expect(parseArgs(['submit', '--toolset-only']).options.kind).toBe('toolset-prepare');
  expect(parseArgs(['submit', '--expected-base', sha, '--max-wait-min', '15']).options.expectedBase).toBe(sha);
  for (const args of [['submit', '--kind', 'validate', '--toolset-only'], ['submit', '--prepare-toolset', '--toolset-only'],
    ['profile-init', '--binary', 'a', '--service-checkout', 'b', '--scratch-parent', 'c', '--port', '22'],
    ['submit', '--runtime-min', '59'], ['submit', '--expected-base', 'bad'], ['wait', id, '--poll-sec', '0'],
    ['worker', 'extra']]) expect(() => parseArgs(args)).toThrow('GAIA_QUEUE_USAGE');
});

test('submit fails fast offline, or reserves, submits and confirms with reuse control', async () => {
  const f = fixture(); f.deps.probeDaemon.mockReturnValue(false);
  await expect(f.main(['submit'])).rejects.toThrow('GAIA_QUEUE_DAEMON_UNREACHABLE');
  expect(f.store.reserve).not.toHaveBeenCalled();
  expect(await f.main(['submit', '--allow-offline-enqueue'])).toBe(0);
  expect(f.calls).toEqual(['reserve', 'submit', 'confirm']);
  expect(f.store.reserve.mock.calls[0][0].force).toBe(true);
  await f.main(['submit', '--allow-offline-enqueue', '--allow-reuse']);
  expect(f.store.reserve.mock.calls[1][0].force).toBe(false);
  expect(f.deps.probeDaemon).toHaveBeenCalledTimes(1);
});

test('uncertain submission never retries or confirms', async () => {
  const f = fixture(); f.transport.submit.mockRejectedValue(new Error('secret'));
  expect(await f.main(['submit'])).toBe(1);
  expect(f.output()).toMatchObject({ id, phase: 'submitting', code: 'GAIA_QUEUE_SUBMIT_UNCERTAIN' });
  expect(f.transport.submit).toHaveBeenCalledTimes(1);
  expect(f.store.confirm).not.toHaveBeenCalled();
});

test('status checks base with verified service checkout', async () => {
  const f = fixture();
  expect(await f.main(['status', '--check-base'])).toBe(0);
  expect(f.output()).toMatchObject({ remoteMaster: { ok: true, sha }, requests: [{ baseFresh: true }] });
  expect(f.deps.readRemoteMaster).toHaveBeenCalledWith({ cwd: process.cwd(), serviceCheckout: '/service' });
});

test('status base check fails closed without a verified profile', async () => {
  const f = fixture(); f.deps.loadProfile.mockImplementation(() => { throw new Error('profile invalid'); });
  await expect(f.main(['status', '--check-base'])).rejects.toThrow('profile invalid');
  expect(f.deps.readRemoteMaster).not.toHaveBeenCalled();
});

test.each([['completed', 0], ['failed', 1], ['stale-base', 1]])('wait returns for %s', async (phase, code) => {
  const f = fixture(); f.setRequest({ phase, result: { outcome: 'passed', cleanup: 'confirmed' } });
  expect(await f.main(['wait', id])).toBe(code);
});

test.each([undefined, { outcome: 'failed', cleanup: 'confirmed' }, { outcome: 'passed', cleanup: 'unknown' }])(
  'wait rejects completed without a confirmed passing result: %s', async result => {
    const f = fixture(); f.setRequest({ phase: 'completed', result });
    expect(await f.main(['wait', id])).toBe(1);
  }
);

test('wait cancels stale queued request in order', async () => {
  const f = fixture(); f.deps.readRemoteMaster.mockReturnValue({ ok: true, sha: moved });
  expect(await f.main(['wait', id])).toBe(1);
  expect(f.calls).toEqual(['cancel', 'dequeue', 'note']);
  expect(f.store.cancel).toHaveBeenCalledWith(id, { reason: 'stale-base', observedRemoteMaster: moved });
  expect(f.deps.readRemoteMaster).toHaveBeenCalledWith({ cwd: '/checkout', serviceCheckout: '/service' });
});

test('wait handles a stale-base cancellation race by observing the new status', async () => {
  const f = fixture(); f.deps.readRemoteMaster.mockReturnValue({ ok: true, sha: moved });
  f.store.cancel.mockImplementation(() => {
    f.setRequest({ phase: 'completed', result: { outcome: 'passed', cleanup: 'confirmed' } });
    throw Object.assign(new Error('GAIA_QUEUE_INVALID_TRANSITION'), { code: 'GAIA_QUEUE_INVALID_TRANSITION' });
  });
  expect(await f.main(['wait', id, '--poll-sec', '1'])).toBe(0);
  expect(f.output().requests[0].phase).toBe('completed');
  expect(f.transport.dequeue).not.toHaveBeenCalled();
  expect(f.store.noteDequeue).not.toHaveBeenCalled();
});

test('wait opt-out emits heartbeats and times out without cancellation', async () => {
  const f = fixture(); f.deps.readRemoteMaster.mockReturnValue({ ok: true, sha: moved });
  expect(await f.main(['wait', id, '--no-cancel-on-stale-base', '--poll-sec', '1', '--timeout-min', '1'])).toBe(1);
  expect(f.lines.some(line => JSON.parse(line).heartbeat)).toBe(true);
  expect(f.output().code).toBe('GAIA_QUEUE_WAIT_TIMEOUT');
  expect(f.store.cancel).not.toHaveBeenCalled();
});

test.each([true, false])('cancel persists then records dequeue %s', async ok => {
  const f = fixture(); f.transport.dequeue.mockImplementation(() => { f.calls.push('dequeue'); return { ok }; });
  expect(await f.main(['cancel', id])).toBe(ok ? 0 : 1);
  expect(f.calls).toEqual(['cancel', 'dequeue', 'note']);
  expect(f.store.noteDequeue).toHaveBeenCalledWith(id, ok ? 'confirmed' : 'unknown');
});

test('stop records request first and accepts already-settled confirmed cleanup', async () => {
  const f = fixture(); expect(await f.main(['stop', id])).toBe(0);
  expect(f.calls).toEqual(['requestStop', 'stop']);
  const settled = fixture();
  settled.transport.stop.mockImplementation(() => { throw new Error('GAIA_QUEUE_TRANSPORT_PHASE'); });
  settled.store.status.mockReturnValue({ requests: [{ id, phase: 'aborted', stopRequestedAt: 1, result: { cleanup: 'confirmed' } }] });
  expect(await settled.main(['stop', id])).toBe(0);
  expect(JSON.parse(settled.lines.at(-1)).stopTransport).toBe('already-settled');
  const unknown = fixture();
  unknown.transport.stop.mockReturnValue({ ok: false });
  unknown.store.status.mockReturnValue({ requests: [{ id, phase: 'aborted', stopRequestedAt: 1, result: { cleanup: 'unknown' } }] });
  expect(await unknown.main(['stop', id])).toBe(1);
  expect(JSON.parse(unknown.lines.at(-1)).stopTransport).toBe('unknown');
});

test('reconcile defaults to dry run and accepts apply', async () => {
  const f = fixture(); await f.main(['reconcile']);
  await f.main(['reconcile', id, '--apply', '--quarantine-lease', '--confirm-no-prep-descendants']);
  expect(f.deps.reconcileQueue.mock.calls[0][0]).toMatchObject({ apply: false, quarantineLease: false, confirmNoPrepDescendants: false });
  expect(f.deps.reconcileQueue.mock.calls[1][0]).toMatchObject({ requestId: id, apply: true, quarantineLease: true, confirmNoPrepDescendants: true });
});

test('profile output excludes credentials and profile-migrate defaults to dry run', async () => {
  const f = fixture();
  await f.main(['profile-init', '--binary', 'a', '--service-checkout', 'b', '--scratch-parent', 'c']);
  await f.main(['profile-verify']);
  expect(await f.main(['profile-migrate'])).toBe(0);
  expect(f.output()).toMatchObject({ pinUpgrade: true, fromSha256: 'old', toSha256: 'new' });
  expect(await f.main(['profile-migrate', '--apply'])).toBe(0);
  expect(f.deps.migrateProfile.mock.calls[0][0]).toMatchObject({ apply: false });
  expect(f.deps.migrateProfile.mock.calls[1][0]).toMatchObject({ apply: true });
  expect(f.lines.join('')).not.toMatch(/secret-user|secret-pass|secret-token|username|password|tokenSecret/);
  expect(() => parseArgs(['profile-migrate', id])).toThrow('GAIA_QUEUE_USAGE');
});

test('worker validates ID and forwards signals, removing listeners', async () => {
  const f = fixture();
  await expect(f.main(['worker'], {})).rejects.toThrow('GAIA_QUEUE_ID_INVALID');
  f.deps.runWorker.mockImplementation(({ signal }) => {
    f.deps.signals.emit('SIGTERM'); expect(signal.aborted).toBe(true); return { exitCode: 7 };
  });
  expect(await f.main(['worker'], { DAG_RUN_ID: id })).toBe(7);
  expect(f.deps.signals.listenerCount('SIGTERM')).toBe(0);
});

test('submit validates --pr, composes readable run IDs with branch fallback, and falls back to 32-hex when serviceCheckout is older', async () => {
  expect(parseArgs(['submit', '--pr', '60', '--label', 'sensor-prune']).options).toMatchObject({ pr: 60, label: 'sensor-prune' });
  for (const args of [['submit', '--pr', '0'], ['submit', '--pr', '-5'], ['submit', '--pr', 'abc'],
    ['submit', '--pr', '10000000'], ['submit', '--pr=60']]) {
    expect(() => parseArgs(args)).toThrow('GAIA_QUEUE_USAGE');
  }
  const f = fixture();
  delete f.deps.randomId;
  f.deps.serviceCheckoutSupportsReadableId = () => true;
  f.deps.inspectCandidateForSubmit.mockReturnValue({
    checkout: '/checkout', branch: 'feat/sensor-prune', expectedBase: sha, toolset: null, sourcePin: {}, candidatePin: {}
  });
  expect(await f.main(['submit', '--pr', '60', '--label', 'final'])).toBe(0);
  const firstReserve = f.store.reserve.mock.calls[0][0];
  expect(firstReserve.label).toBe('pr60-final');
  expect(firstReserve.id).toMatch(/^pr60-final-[a-f0-9]{12}$/);

  expect(await f.main(['submit'])).toBe(0);
  const secondReserve = f.store.reserve.mock.calls[1][0];
  expect(secondReserve.label).toBe('feat/sensor-prune');
  expect(secondReserve.id).toMatch(/^feat-sensor-prune-[a-f0-9]{12}$/);

  f.deps.serviceCheckoutSupportsReadableId = () => false;
  expect(await f.main(['submit', '--pr', '60', '--label', 'compat'])).toBe(0);
  const thirdReserve = f.store.reserve.mock.calls[2][0];
  expect(thirdReserve.label).toBe('pr60-compat');
  expect(thirdReserve.id).toMatch(/^[a-f0-9]{32}$/);
  expect(thirdReserve.fallbackId).toBeUndefined();

  // When store.reserve atomically selects fallbackId (active legacy worker), submit/confirm/output all use fallbackId.
  f.deps.serviceCheckoutSupportsReadableId = () => true;
  f.store.reserve.mockImplementationOnce(spec => {
    expect(spec.id).toMatch(/^pr60-cutover-[a-f0-9]{12}$/);
    expect(spec.fallbackId).toMatch(/^[a-f0-9]{32}$/);
    f.setRequest({ ...spec, id: spec.fallbackId, phase: 'submitting' });
    return { requests: [{ ...spec, id: spec.fallbackId, phase: 'submitting' }] };
  });
  expect(await f.main(['submit', '--pr', '60', '--label', 'cutover'])).toBe(0);
  const chosenFallback = f.store.reserve.mock.calls[3][0].fallbackId;
  expect(f.transport.submit).toHaveBeenLastCalledWith(chosenFallback);
  expect(f.store.confirm).toHaveBeenLastCalledWith(chosenFallback);
  expect(f.output().id).toBe(chosenFallback);
});

test('readable-ids-enable defaults to dry run, supports apply, and rejects invalid arguments', async () => {
  expect(() => parseArgs(['readable-ids-enable', id])).toThrow('GAIA_QUEUE_USAGE');
  expect(() => parseArgs(['readable-ids-enable', '--apply=false'])).toThrow('GAIA_QUEUE_USAGE');
  const f = fixture();
  f.deps.serviceCheckoutSupportsReadableId = jest.fn(() => true);
  f.deps.enableReadableIds = jest.fn(({ apply }) => ({ ok: true, dryRun: !apply, enabled: apply, canEnable: !apply }));
  expect(await f.main(['readable-ids-enable'])).toBe(0);
  expect(f.deps.enableReadableIds.mock.calls[0][0]).toMatchObject({ apply: false });
  expect(f.output()).toMatchObject({ ok: true, dryRun: true, canEnable: true });
  expect(await f.main(['readable-ids-enable', '--apply'])).toBe(0);
  expect(f.deps.enableReadableIds.mock.calls[1][0]).toMatchObject({ apply: true });
  expect(f.output()).toMatchObject({ ok: true, dryRun: false, enabled: true });
});
