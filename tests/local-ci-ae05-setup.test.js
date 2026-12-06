'use strict';

jest.mock('../scripts/local-ci/ae05/host-custody', () => ({
  assertCoordinatorHost: jest.fn(), assertDispatcherHost: jest.fn(),
}));
jest.mock('../scripts/local-ci/ae05/dispatcher', () => ({
  bindDispatcher: jest.fn(() => ({ pid: 123, start: '1', boot: 'boot' })), dispatcherSettled: jest.fn(),
}));
jest.mock('../scripts/local-ci/ae05/managed-profile', () => ({ loadProfile: jest.fn(), prepareProfile: jest.fn() }));
jest.mock('../scripts/local-ci/ae05/dagu-bridge', () => ({ createIngress: jest.fn(), requestOutcome: jest.fn() }));
jest.mock('../scripts/local-ci/ae05/lease-window', () => ({ openLeaseWindow: jest.fn() }));
jest.mock('../scripts/local-ci/ae05/window-plan', () => ({
  persistObservation: jest.fn(), measureWindowPressure: jest.fn(), recordTelemetry: jest.fn(),
}));

const { coordinate } = require('../scripts/local-ci/ae05/cli');
const { loadProfile } = require('../scripts/local-ci/ae05/managed-profile');
const { createIngress } = require('../scripts/local-ci/ae05/dagu-bridge');
const { openLeaseWindow } = require('../scripts/local-ci/ae05/lease-window');
const { persistObservation } = require('../scripts/local-ci/ae05/window-plan');

let plan, profile, native, ingress, time;
beforeEach(() => {
  jest.clearAllMocks();
  time = 1700000000000;
  jest.spyOn(Date, 'now').mockImplementation(() => time);
  const candidate = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest',
    'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint']
    .map(key => [key, 'a'.repeat(40)]));
  plan = { boot: 'boot', hostView: {}, stateDirectory: '/state', commonDirectory: '/common', inputDirectory: '/input',
    capacity: 1, cgroupParent: '/cgroup', serial: false, entries: [{ slot: 1, requiredRAM: 1024,
      requiredBytes: 1, requiredInodes: 1, request: { id: 'a'.repeat(32), cwd: '/checkout',
        scratchParent: '/scratch', candidate, expiresAt: time + 60000, runtimeMs: 3600000 } }] };
  profile = { bridgeAddress: '/socket/admit.sock', status: jest.fn(), consume: jest.fn() };
  native = { run: jest.fn(), close: jest.fn() };
  ingress = { listen: jest.fn().mockResolvedValue(), close: jest.fn().mockResolvedValue() };
  loadProfile.mockReturnValue(profile);
  openLeaseWindow.mockReturnValue(native);
  createIngress.mockReturnValue(ingress);
});
afterEach(() => jest.restoreAllMocks());

test('real broker rejects invalid queue request before acquiring', async () => {
  plan.entries[0].request.runtimeMs = 1;
  await expect(coordinate(plan)).rejects.toThrow('QUEUE_REFUSED');
  expect(openLeaseWindow).not.toHaveBeenCalled();
  expect(persistObservation).not.toHaveBeenCalled();
});

test('pressure reserve overflow is rejected before acquiring', async () => {
  plan.entries[0].requiredRAM = Number.MAX_SAFE_INTEGER;
  await expect(coordinate(plan)).rejects.toThrow('requiredBytes');
  expect(openLeaseWindow).not.toHaveBeenCalled();
});

test('expiry immediately before acquiring refuses without writing or acquiring', async () => {
  loadProfile.mockImplementation(() => { time += 60000; return profile; });
  await expect(coordinate(plan)).rejects.toThrow();
  expect(openLeaseWindow).not.toHaveBeenCalled();
  expect(persistObservation).not.toHaveBeenCalled();
});

test('expiry after acquisition releases after closing ingress, without running', async () => {
  profile.consume.mockImplementation(() => { time += 60000; });
  await expect(coordinate(plan)).rejects.toThrow('AE05_GRANT_WINDOW_INVALID');
  expect(ingress.listen).not.toHaveBeenCalled();
  expect(ingress.close).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(ingress.close.mock.invocationCallOrder[0]).toBeLessThan(native.close.mock.invocationCallOrder[0]);
  expect(native.run).not.toHaveBeenCalled();
  expect(openLeaseWindow.mock.calls[0][0]).toMatchObject({ hostView: plan.hostView, boot: plan.boot,
    verifyDispatcher: expect.any(Function) });
});

test('profile failure releases lease without invoking native work', async () => {
  profile.consume.mockImplementation(() => { throw new Error('profile refused'); });
  await expect(coordinate(plan)).rejects.toThrow('profile refused');
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(native.run).not.toHaveBeenCalled();
  expect(createIngress).not.toHaveBeenCalled();
});

test('ingress listen refusal closes ingress before releasing lease', async () => {
  ingress.listen.mockRejectedValue(new Error('listen refused'));
  await expect(coordinate(plan)).rejects.toThrow('listen refused');
  expect(ingress.close).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(ingress.close.mock.invocationCallOrder[0]).toBeLessThan(native.close.mock.invocationCallOrder[0]);
  expect(native.run).not.toHaveBeenCalled();
});

test('expiry while ingress starts closes it before release', async () => {
  ingress.listen.mockImplementation(async () => { time += 60000; });
  await expect(coordinate(plan)).rejects.toThrow('AE05_GRANT_WINDOW_INVALID');
  expect(ingress.close).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(ingress.close.mock.invocationCallOrder[0]).toBeLessThan(native.close.mock.invocationCallOrder[0]);
  expect(native.run).not.toHaveBeenCalled();
});

test('ingress creation refusal releases without native work', async () => {
  createIngress.mockImplementation(() => { throw new Error('ingress refused'); });
  await expect(coordinate(plan)).rejects.toThrow('ingress refused');
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(native.run).not.toHaveBeenCalled();
});

test('unconfirmed ingress closure retains native custody', async () => {
  ingress.listen.mockRejectedValue(new Error('listen refused'));
  ingress.close.mockRejectedValue(new Error('close unknown'));
  await expect(coordinate(plan)).rejects.toThrow('close unknown');
  expect(native.close).not.toHaveBeenCalled();
  expect(native.run).not.toHaveBeenCalled();
});

test('queued observation write failure releases without native work', async () => {
  persistObservation.mockImplementation(() => { throw new Error('persist refused'); });
  await expect(coordinate(plan)).rejects.toThrow('persist refused');
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(native.run).not.toHaveBeenCalled();
});
