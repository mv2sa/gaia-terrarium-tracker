'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.mock('../scripts/local-ci/resource-readiness', () => ({
  acquireHeavyRunLease: jest.fn(),
  assertHeavyRunAdmission: jest.fn(),
  observeQualificationAdmission: jest.fn(),
  candidateInodeEstimate: () => ({ requiredInodes: 5 }),
}));
jest.mock('../scripts/local-ci/full-gate', () => ({ ensureFullGate: jest.fn() }));
jest.mock('../scripts/local-ci/candidate-inputs', () => ({
  git: jest.fn(), observeCommittedCandidate: jest.fn(),
}));
jest.mock('../scripts/local-ci/candidate-snapshot', () => ({ validateScratchParent: jest.fn() }));
jest.mock('../scripts/local-ci/gate-status', () => ({ gateStatus: jest.fn() }));
jest.mock('../scripts/local-ci/gate-receipt', () => ({
  readOnlyReceiptStore: jest.fn(), reusableReceipt: jest.fn(),
}));
jest.mock('../scripts/local-ci/ae05/host-custody', () => ({ assertCoordinatorHost: jest.fn() }));
jest.mock('../scripts/local-ci/ae05/ports', () => ({
  assertPortsAvailable: jest.fn(), portMapForSlot: () => ({}),
}));
jest.mock('../scripts/local-ci/ae05/slot-containment', () => ({
  createSlotContainment: jest.fn(), containmentIdentity: jest.fn(), assertSlotEmpty: jest.fn(),
  removeSlotContainment: jest.fn(),
}));
jest.mock('../scripts/local-ci/delivery-supervision', () => ({
  identity: () => ({ pid: 123, start: '123' }),
}));

const lease = require('../scripts/local-ci/resource-readiness');
const { ensureFullGate } = require('../scripts/local-ci/full-gate');
const { git, observeCommittedCandidate } = require('../scripts/local-ci/candidate-inputs');
const { gateStatus } = require('../scripts/local-ci/gate-status');
const { readOnlyReceiptStore, reusableReceipt } = require('../scripts/local-ci/gate-receipt');
const { assertCoordinatorHost } = require('../scripts/local-ci/ae05/host-custody');
const containment = require('../scripts/local-ci/ae05/slot-containment');
const { openLeaseWindow } = require('../scripts/local-ci/ae05/lease-window');

const id = 'a'.repeat(32);
const nativeRunId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const candidate = Object.fromEntries(
  ['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest', 'dependencyDigest',
    'toolchainDigest', 'environmentDigest', 'fingerprint'].map(key => [key, 'b'.repeat(40)]));
const captured = { ...candidate, accounting: { depBytes: 50 }, entries: [] };
const observed = { ...candidate, ordinary: { environmentDigest: candidate.environmentDigest, fingerprint: candidate.fingerprint } };
const settledLease = { status: 'clear', lease: 'none' };

describe('native window custody', () => {
  let root, plan, request, release, launch, checkout;
  beforeEach(() => {
    jest.resetAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ae05-custody-'));
    for (const name of ['state', 'git-common', 'checkout', 'worktree-git', 'scratch']) fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    checkout = path.join(root, 'checkout');
    const commonDirectory = path.join(root, 'git-common');
    plan = { directory: path.join(root, 'state'), commonDirectory, cgroupParent: '/sys/fs/cgroup/fixture',
      hostView: {}, boot: 'fixture', verifyDispatcher: jest.fn() };
    request = { id, cwd: checkout, candidate, scratchParent: path.join(root, 'scratch'),
      expiresAt: Date.now() + 20000, runtimeMs: 3600000 };
    git.mockImplementation((_cwd, args) => ({
      '--git-common-dir': commonDirectory,
      '--absolute-git-dir': path.join(root, 'worktree-git'),
      '--show-toplevel': checkout,
      '--verify': candidate.comparisonBase,
    })[args.at(-1)] || candidate.comparisonBase);
    release = Object.assign(jest.fn(), { admission: {} });
    lease.acquireHeavyRunLease.mockReturnValue(release);
    lease.observeQualificationAdmission.mockReturnValue(settledLease);
    observeCommittedCandidate.mockReturnValue(captured);
    containment.createSlotContainment.mockReturnValue({});
    containment.containmentIdentity.mockReturnValue({ directory: '/fixture-cgroup', dev: 1, ino: 8 });
    gateStatus.mockReturnValueOnce({ ownerLiveness: 'none', cleanupUnknown: false })
      .mockReturnValue({ ownerLiveness: 'none', cleanupUnknown: false, terminal: true, run: { runId: nativeRunId } });
    readOnlyReceiptStore.mockReturnValue({ read: () => ({ runId: nativeRunId }) });
    reusableReceipt.mockReturnValue(true);
    ensureFullGate.mockImplementation(async options => {
      await options.validateCandidate(observed);
      return { success: true, reused: false, runId: nativeRunId, verifiedCandidate: observed };
    });
    launch = { confirmCandidate: async () => true, beforeHeavyWork: jest.fn(), requiredBytes: 100, requiredInodes: 10 };
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test.each(['host', 'dispatcher'])('%s mismatch refuses before any native lease acquisition', source => {
    const check = source === 'host' ? assertCoordinatorHost : plan.verifyDispatcher;
    check.mockImplementation(() => { throw new Error('fixture mismatch'); });
    expect(() => openLeaseWindow(plan)).toThrow('fixture mismatch');
    expect(lease.acquireHeavyRunLease).not.toHaveBeenCalled();
    expect(fs.readdirSync(plan.directory)).toEqual([]);
  });

  test('failure to write the exclusive window record releases only the acquired master', () => {
    const record = path.join(plan.directory, 'window.json');
    lease.acquireHeavyRunLease.mockImplementationOnce(() => {
      fs.writeFileSync(record, 'conflicting record', { mode: 0o600 });
      return release;
    });
    expect(() => openLeaseWindow(plan)).toThrow('Administrative output already exists.');
    expect(release).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(record, 'utf8')).toBe('conflicting record');
    expect(ensureFullGate).not.toHaveBeenCalled();
  });

  test('the run fence refreshes remote and local base after readiness and before the last sample', async () => {
    const notices = [];
    const readGit = git.getMockImplementation();
    git.mockImplementation((cwd, args, options) => {
      if (args.includes('origin/master^{commit}')) notices.push('local');
      return readGit(cwd, args, options);
    });
    launch.confirmCandidate = async () => { notices.push('live'); return true; };
    launch.beforeHeavyWork.mockImplementation(async (stage, { confirmLaunch }) => {
      if (stage !== 'run') return;
      notices.push('renewed');
      expect(await confirmLaunch()).toBe(true);
      notices.push('fresh-sample');
    });
    ensureFullGate.mockImplementation(async options => {
      await options.validateCandidate(observed);
      lease.observeQualificationAdmission.mockReturnValue({ status: 'clear', lease: 'owned-by-this-run' });
      await options.beforeHeavyWork('inspect');
      await options.beforeHeavyWork('snapshot');
      await options.beforeHeavyWork('run');
      notices.push('launch');
      lease.observeQualificationAdmission.mockReturnValue(settledLease);
      return { success: true, reused: false, runId: nativeRunId, verifiedCandidate: observed };
    });
    const window = openLeaseWindow(plan);
    await expect(window.run(request, 1, launch)).resolves.toMatchObject({ outcome: 'passed' });
    expect(launch.beforeHeavyWork.mock.calls.map(([stage, { confirmLaunch }]) => [stage, typeof confirmLaunch]))
      .toEqual([['inspect', 'undefined'], ['snapshot', 'undefined'], ['run', 'function']]);
    expect(notices).toEqual(['live', 'local', 'renewed', 'live', 'local', 'fresh-sample', 'launch']);
    window.close();
  });

  test('an earlier base proof cannot authorize a run if the post-renewal local ref changed', async () => {
    const readGit = git.getMockImplementation();
    let drift = false;
    git.mockImplementation((cwd, args, options) => drift && args.includes('origin/master^{commit}')
      ? 'c'.repeat(40) : readGit(cwd, args, options));
    launch.beforeHeavyWork.mockImplementation(async (_stage, { confirmLaunch }) => {
      drift = true;
      expect(await confirmLaunch()).toBe(false);
      // Even an incorrectly returned broker approval cannot substitute for the proof.
    });
    const run = jest.fn();
    ensureFullGate.mockImplementation(async options => {
      await options.validateCandidate(observed);
      lease.observeQualificationAdmission.mockReturnValue({ status: 'clear', lease: 'owned-by-this-run' });
      await expect(options.beforeHeavyWork('run').then(run)).rejects.toThrow('AE05_LAUNCH_BASE_PROOF_STALE');
      lease.observeQualificationAdmission.mockReturnValue(settledLease);
      return { success: false };
    });
    readOnlyReceiptStore.mockReturnValue({ read: () => null });
    gateStatus.mockReturnValue({ ownerLiveness: 'none', cleanupUnknown: false, terminal: true,
      run: { runId: nativeRunId, status: 'failed' }, failureSummary: { runId: nativeRunId, cleanupCertain: true } });
    const window = openLeaseWindow(plan);
    await expect(window.run(request, 1, launch)).resolves.toMatchObject({ outcome: 'failed', cleanup: 'confirmed' });
    expect(run).not.toHaveBeenCalled();
    window.close();
  });

  test('the same-tree replacement HEAD refuses AE05 evidence without repurposing the stock receipt', async () => {
    const window = openLeaseWindow(plan);
    observeCommittedCandidate.mockReturnValueOnce(captured).mockReturnValue({ ...captured, head: 'c'.repeat(40) });
    await expect(window.run(request, 1, launch)).resolves.toEqual({ outcome: 'failed', cleanup: 'confirmed', nativeRunId });
    const stored = JSON.parse(fs.readFileSync(path.join(plan.directory, `settled-${id}.json`), 'utf8'));
    expect(stored).toMatchObject({ pinDrift: true, nativeRunId });
    expect(reusableReceipt).toHaveBeenCalledWith({ runId: nativeRunId }, observed, expect.any(Object));
    expect(containment.removeSlotContainment).toHaveBeenCalledTimes(1);
    window.close();
    expect(release).toHaveBeenCalledTimes(1);
  });

  test.each(['populated cgroup', 'master identity drift', 'stray heavy process'])('%s retains the host lease', async obstruction => {
    const window = openLeaseWindow(plan);
    if (obstruction === 'populated cgroup') containment.assertSlotEmpty.mockImplementation(() => { throw new Error('survivor'); });
    else if (obstruction === 'master identity drift') lease.assertHeavyRunAdmission.mockImplementation(() => { throw new Error('changed'); });
    else lease.observeQualificationAdmission.mockReturnValue({ status: 'active' });
    await expect(window.run(request, 1, launch)).resolves.toMatchObject({ outcome: 'unknown', cleanup: 'unknown' });
    expect(() => window.close()).toThrow('AE05_WINDOW_RETAINED');
    expect(release).not.toHaveBeenCalled();
    expect(containment.removeSlotContainment).not.toHaveBeenCalled();
  });
});
