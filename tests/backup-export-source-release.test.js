'use strict';

jest.mock('../lib/backup-managed-export-staging', () => ({
  openPrivateStagingRoot: jest.fn(() => ({ fd: 42, identity: {} }))
}));
jest.mock('../lib/backup-destination-source-fences', () => ({
  sourceReleaseFamilyKey: attempt => attempt.family || 'family',
  inspectSourceFamily: jest.fn(() => ({ present: false, unknown: false })),
  inspectBoundSourceFile: jest.fn(() => ({ matches: true })),
  cleanupPlainSourceFamily: jest.fn(() => ({ complete: true }))
}));
const { createBackupExportSourceRelease } = require('../lib/backup-export-source-release');
const fences = require('../lib/backup-destination-source-fences');

describe('source release preconditions', () => {
  function setup(overrides = {}) {
    const journal = {
      status: () => ({ blocked: false }),
      getAttempt: () => null,
      needsSourceReleaseReconciliation: () => true,
      _listSourceReleaseAttempts: () => [],
      _beginSourceReleaseReconciliation: () => ({}),
      _finishSourceReleaseReconciliation: () => true,
      _rearmSourceReleaseReconciliation: () => {}
    };
    const deps = {
      journal, isInitialized: () => true, isBlocked: () => false,
      setBlocked: jest.fn(), runtimeHolds: new Map(), runtimeSourceReleaseBarriers: new Set(),
      sourceReleaseApprovals: new Map(), TERMINAL_ATTEMPTS: new Set(['verified']),
      ACTIVE_EXPORT_PHASES: new Set(), backupExportJobs: new Map(),
      managedExportStaging: { hasIndependentCleanupHold: () => false },
      ...overrides
    };
    return { deps, release: createBackupExportSourceRelease(deps).reconcileSourceRelease };
  }

  test('defers uninitialized, blocked, and missing attempts', () => {
    const deferred = { sourceReleased: false, cleanupComplete: false, reconciliationRequired: true };
    expect(setup({ isInitialized: () => false }).release('a')).toEqual(deferred);
    expect(setup({ isBlocked: () => true }).release('a')).toEqual(deferred);
    expect(setup().release('a')).toEqual(deferred);
  });

  test('fails closed if journal capabilities or state are unavailable', () => {
    const { deps, release } = setup();
    delete deps.journal._rearmSourceReleaseReconciliation;
    expect(release('a').reconciliationRequired).toBe(true);
    deps.journal.status = () => { throw new Error('unavailable'); };
    expect(release('a').reconciliationRequired).toBe(true);
  });

  test('defers a terminal attempt with an active runtime hold', () => {
    const { deps, release } = setup();
    deps.journal.getAttempt = () => ({ attemptId: 'a', sourceJobId: 'job', status: 'verified' });
    deps.runtimeHolds.set('job', 1);
    expect(release('a').reconciliationRequired).toBe(true);
  });
});

describe('source release lifecycle', () => {
  function setup() {
    const attempt = { attemptId: 'a', sourceJobId: 'job', status: 'verified',
      sourceKind: 'plain', sourceHold: true };
    let needsRelease = true;
    const journal = {
      status: () => ({ blocked: false, stagingIdentity: {} }),
      getAttempt: () => attempt,
      needsSourceReleaseReconciliation: () => needsRelease,
      _listSourceReleaseAttempts: () => [attempt],
      _beginSourceReleaseReconciliation: jest.fn(() => ({})),
      _finishSourceReleaseReconciliation: jest.fn(() => true),
      _rearmSourceReleaseReconciliation: jest.fn(),
      updateAttempt: (_id, update) => { Object.assign(attempt, update); },
      holdsSourceJob: () => false
    };
    const deps = {
      journal, isInitialized: () => true, isBlocked: () => false, setBlocked: jest.fn(),
      runtimeHolds: new Map(), runtimeSourceReleaseBarriers: new Set(), sourceReleaseApprovals: new Map(),
      TERMINAL_ATTEMPTS: new Set(['verified']), ACTIVE_EXPORT_PHASES: new Set(),
      backupExportJobs: new Map(), fsImpl: { closeSync: jest.fn() }, pathImpl: {},
      nowFn: () => 1, sameRootIdentity: () => true,
      managedExportStaging: { getRootIdentity: () => ({}), hasIndependentCleanupHold: () => false,
        hasCleanupHold: () => false }
    };
    return { attempt, journal, deps, release: createBackupExportSourceRelease(deps).reconcileSourceRelease,
      setNeedsRelease: value => { needsRelease = value; } };
  }

  beforeEach(() => {
    fences.inspectSourceFamily.mockReset().mockReturnValue({ present: false, unknown: false });
    fences.cleanupPlainSourceFamily.mockClear();
  });

  test('closes and defers when an already released root cannot close', () => {
    const x = setup();
    x.setNeedsRelease(false);
    x.deps.fsImpl.closeSync.mockImplementation(() => { throw new Error('close'); });
    expect(x.release('a').reconciliationRequired).toBe(true);
    expect(x.deps.runtimeSourceReleaseBarriers.has('job')).toBe(true);
  });

  test.each([1, 2])('defers absent source when close %i fails', closeNumber => {
    const x = setup();
    x.deps.fsImpl.closeSync.mockImplementationOnce(() => {
      if (closeNumber === 1) throw new Error('close');
    }).mockImplementationOnce(() => {
      if (closeNumber === 2) throw new Error('close');
    });
    expect(x.release('a').reconciliationRequired).toBe(true);
    expect(x.deps.setBlocked).toHaveBeenCalled();
  });

  test('defers when absent source reappears or token cannot finish', () => {
    const x = setup();
    fences.inspectSourceFamily.mockReturnValueOnce({ present: false, unknown: false })
      .mockReturnValueOnce({ present: true, unknown: false });
    expect(x.release('a').reconciliationRequired).toBe(true);
    const y = setup();
    fences.inspectSourceFamily.mockReturnValue({ present: false, unknown: false });
    y.journal._finishSourceReleaseReconciliation.mockReturnValue(false);
    expect(y.release('a').reconciliationRequired).toBe(true);
    expect(y.deps.setBlocked).toHaveBeenCalled();
  });

  test('defers present cleanup when journal retains a hold', () => {
    const x = setup();
    fences.inspectSourceFamily.mockReturnValue({ present: true, unknown: false });
    x.journal.holdsSourceJob = () => true;
    expect(x.release('a').reconciliationRequired).toBe(true);
    expect(fences.cleanupPlainSourceFamily).not.toHaveBeenCalled();
  });

  test('defers when final verification descriptor cannot close', () => {
    const x = setup();
    fences.inspectSourceFamily.mockReturnValueOnce({ present: true, unknown: false })
      .mockReturnValue({ present: false, unknown: false });
    x.deps.fsImpl.closeSync.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('close'); });
    expect(x.release('a').reconciliationRequired).toBe(true);
    expect(x.deps.setBlocked).toHaveBeenCalled();
  });
});
