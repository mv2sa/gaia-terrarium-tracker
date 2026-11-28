'use strict';

const { runPilot, checkGrant, projectPin } = require('../scripts/local-ci/ae03/runner');
const { waitForReadiness } = require('../scripts/local-ci/ae03/readiness');
const { confirmLiveBase } = require('../scripts/local-ci/ae03/live-base');

function fixture() {
  const keys = ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest', 'dependencyDigest',
    'toolchainDigest', 'environmentDigest', 'fingerprint'];
  const candidate = Object.fromEntries(keys.map(key => [key, key]));
  candidate.comparisonBase = 'a'.repeat(40);
  const launch = { npm: '/qualified/npm', env: { PATH: '/qualified:/usr/bin' }, cleanup: jest.fn() };
  const controller = new AbortController();
  const deps = {
    boot: () => 'boot', now: jest.fn(() => 0), wait: jest.fn(async () => true), check: jest.fn(() => true),
    readCandidate: jest.fn(() => ({ ...candidate, environment: { secret: 'not a pin field' } })),
    observeNative: jest.fn(() => ({ pristine: true })), launch: jest.fn(() => launch), verifyNpmContext: jest.fn(),
    readLocalBase: jest.fn(() => candidate.comparisonBase),
    supervise: jest.fn(async () => ({ startedAt: 1, exitedAt: 2, code: 0, signal: null, closed: true, groupGone: true })),
    classify: jest.fn(() => ({ outcome: 'passed', nativeRunId: 'gate', cleanup: 'confirmed' }))
  };
  const inputs = {
    grant: { expiresAt: 100, runtimeMs: 200, candidate: projectPin(deps.readCandidate()) },
    profile: { workerCheckout: '/worker', scratchParent: '/scratch' },
    signal: controller.signal, claim: jest.fn(async () => true),
    requestStart: jest.fn(() => ({ nonce: 'a'.repeat(32) })),
    waitForStart: jest.fn(async () => true)
  };
  deps.readCandidate.mockClear();
  return { candidate, controller, deps, inputs, launch };
}

test('claims one attempt only after rechecking the exact pin and final readiness', async () => {
  const { candidate, deps, inputs, launch } = fixture();
  expect(inputs.grant.candidate).toEqual(candidate);
  expect(await runPilot(inputs, deps)).toEqual({ outcome: 'passed', nativeRunId: 'gate', cleanup: 'confirmed' });
  expect(deps.readCandidate).toHaveBeenCalledTimes(3);
  expect(inputs.claim).toHaveBeenCalledTimes(1);
  expect(inputs.claim).toHaveBeenCalledWith('a'.repeat(32));
  expect(deps.check.mock.invocationCallOrder[0]).toBeLessThan(inputs.claim.mock.invocationCallOrder[0]);
  expect(deps.wait.mock.invocationCallOrder[0]).toBeLessThan(inputs.requestStart.mock.invocationCallOrder[0]);
  expect(inputs.waitForStart.mock.invocationCallOrder[0]).toBeLessThan(inputs.claim.mock.invocationCallOrder[0]);
  expect(inputs.claim.mock.invocationCallOrder[0]).toBeLessThan(deps.supervise.mock.invocationCallOrder[0]);
  expect(deps.supervise).toHaveBeenCalledWith({ cwd: '/worker', scratchParent: '/scratch',
    npm: launch.npm, env: launch.env, signal: inputs.signal, runtimeMs: 200 });
  expect(deps.classify).toHaveBeenCalledWith(expect.objectContaining({
    pin: candidate, child: { startedAt: 1, exitedAt: 2, exitCode: 0, signal: null,
      settled: true, groupGone: true, timedOut: false, aborted: false }
  }));
  expect(launch.cleanup).toHaveBeenCalledTimes(1);
});

test.each(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest', 'dependencyDigest',
  'toolchainDigest', 'environmentDigest', 'fingerprint'])('refuses drift in %s without claiming or launching', async key => {
  const { candidate, deps, inputs } = fixture();
  deps.readCandidate.mockReturnValueOnce(candidate).mockReturnValueOnce({ ...candidate, [key]: 'changed' });
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused', cleanup: 'not-started' });
  expect(inputs.claim).not.toHaveBeenCalled();
  expect(deps.supervise).not.toHaveBeenCalled();
});

test('expired grant during durable claim cannot spawn', async () => {
  const { deps, inputs, launch } = fixture();
  inputs.claim.mockImplementation(async () => { deps.now.mockReturnValue(100); return true; });
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused', cleanup: 'not-started' });
  expect(deps.supervise).not.toHaveBeenCalled();
  expect(launch.cleanup).toHaveBeenCalledTimes(1);
});

test('a durable cancel during readiness ends waiting without a dispatch claim', async () => {
  const { deps, inputs } = fixture();
  inputs.eligibleState = jest.fn().mockReturnValueOnce(true).mockReturnValue(false);
  deps.wait.mockImplementation(async ({ eligible }) => eligible());
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused', cleanup: 'not-started' });
  expect(inputs.claim).not.toHaveBeenCalled();
  expect(deps.supervise).not.toHaveBeenCalled();
});

test('enqueue preflight checks identity, readiness and npm context without claiming or spawning', () => {
  const { candidate, deps, inputs } = fixture();
  expect(checkGrant(inputs, deps)).toBe(true);
  expect(deps.verifyNpmContext).toHaveBeenCalledWith('/worker', expect.objectContaining(candidate));
  expect(deps.launch).not.toHaveBeenCalled();
  expect(inputs.claim).not.toHaveBeenCalled();
  expect(inputs.requestStart).not.toHaveBeenCalled();
  deps.now.mockReturnValueOnce(0).mockReturnValueOnce(100);
  expect(checkGrant(inputs, deps)).toBe(false);
});

test.each(['stale', 'missing', 'expired', 'unavailable'])('%s live proof cannot launch native npm', async fault => {
  const { deps, inputs } = fixture();
  if (fault === 'unavailable') inputs.waitForStart.mockRejectedValueOnce(new Error('unavailable'));
  else inputs.waitForStart.mockResolvedValueOnce(false);
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused', cleanup: 'not-started' });
  expect(inputs.claim).not.toHaveBeenCalled();
  expect(deps.launch).not.toHaveBeenCalled();
  expect(deps.supervise).not.toHaveBeenCalled();
});

test('refuses tracking base movement while awaiting the exact coordinator proof', async () => {
  const { deps, inputs } = fixture();
  inputs.waitForStart.mockImplementationOnce(async () => { deps.readLocalBase.mockReturnValue('moved'); return true; });
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused', cleanup: 'not-started' });
  expect(inputs.claim).not.toHaveBeenCalled();
  expect(deps.supervise).not.toHaveBeenCalled();
});

test.each([true, false])('the coordinator observes upstream after readiness (upstream moved: %s)', async moved => {
  const { candidate, deps, inputs } = fixture();
  let live = candidate.comparisonBase;
  deps.wait.mockImplementationOnce(async () => {
    if (moved) live = 'b'.repeat(40);
    return true;
  });
  const store = { confirmStart: jest.fn(() => true),
    startInput: jest.fn(() => ({ nonce: 'a'.repeat(32), comparisonBase: candidate.comparisonBase, readyAt: 1 })) };
  const read = jest.fn(async () => ({ ref: 'refs/heads/master', object: { type: 'commit', sha: live } }));
  inputs.waitForStart.mockImplementationOnce(() => confirmLiveBase({ store, id: 'c'.repeat(32), cwd: '/worker' }, {
    createReadonlyRemote: () => read, now: () => 2
  }));
  const result = await runPilot(inputs, deps);
  expect(result.outcome).toBe(moved ? 'refused' : 'passed');
  expect(read).toHaveBeenCalledTimes(1);
  expect(store.confirmStart).toHaveBeenCalledTimes(moved ? 0 : 1);
  expect(deps.supervise).toHaveBeenCalledTimes(moved ? 0 : 1);
});

test('refuses preexisting native evidence and a lost dispatch claim', async () => {
  const { deps, inputs, launch } = fixture();
  deps.observeNative.mockReturnValueOnce({ pristine: false });
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused' });
  expect(inputs.claim).not.toHaveBeenCalled();
  inputs.claim.mockResolvedValueOnce(false);
  expect(await runPilot(inputs, deps)).toMatchObject({ outcome: 'refused' });
  expect(deps.supervise).not.toHaveBeenCalled();
  expect(launch.cleanup).toHaveBeenCalledTimes(1);
});

test('preserves private launch input on unknown settlement', async () => {
  const { deps, inputs, launch } = fixture();
  deps.supervise.mockRejectedValueOnce(new Error('unknown'));
  expect(await runPilot(inputs, deps)).toEqual({ outcome: 'unknown', nativeRunId: null, cleanup: 'unknown' });
  expect(launch.cleanup).not.toHaveBeenCalled();
});

test('an abort racing a successful result cannot turn into an accepted pilot', async () => {
  const { controller, deps, inputs } = fixture();
  deps.classify.mockImplementationOnce(() => {
    controller.abort();
    return { outcome: 'passed', nativeRunId: 'gate', cleanup: 'confirmed' };
  });
  expect(await runPilot(inputs, deps)).toEqual({ outcome: 'aborted', nativeRunId: 'gate', cleanup: 'confirmed' });
});

test('requires 60 seconds of readiness, starting over after pressure or a sampling gap', async () => {
  let clock = 0;
  const estimate = jest.fn(() => ({ requiredInodes: 42 }));
  const check = jest.fn(() => clock !== 5000);
  const delay = jest.fn(async () => { clock += clock === 39000 ? 7000 : 1000; });
  expect(await waitForReadiness({ eligible: () => clock < 110000, candidate: {} },
    { monotonic: () => clock, estimate, check, delay })).toBe(true);
  expect(clock).toBe(106000);
  expect(estimate).toHaveBeenCalledTimes(1);
});
