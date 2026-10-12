'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const {
  CAPACITY_STATUS,
  PROCESS_IDENTITY,
  defaultEffectiveUid,
  resolveProcessIdentity,
  evaluateCapacityStatus,
  checkPhaseCapacity
} = require('../lib/backup-capacity-preflight');
const { BackupExportDiskFullError } = require('../lib/backup-export-jobs');

describe('lib/backup-capacity-preflight process identity', () => {
  const tempRoots = [];

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c08-preflight-id-'));
    tempRoots.push(dir);
    return dir;
  }

  function mockFsWith(stats = { bsize: 4096n, bavail: 1000n, blocks: 1000000n }, overrides = {}) {
    return {
      lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
      statfsSync: typeof stats === 'function' ? stats : () => stats,
      ...overrides
    };
  }

  afterEach(() => {
    while (tempRoots.length > 0) {
      const d = tempRoots.pop();
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch (_) {}
    }
  });

  describe('resolveProcessIdentity', () => {
    test('resolves non_root, root, and unverified process identity', () => {
      expect(resolveProcessIdentity(() => 10001)).toBe(PROCESS_IDENTITY.NON_ROOT);
      expect(resolveProcessIdentity(() => 0)).toBe(PROCESS_IDENTITY.ROOT);

      for (const invalid of [() => -1, () => NaN, () => 3.14, () => '0', () => null, () => undefined]) {
        expect(resolveProcessIdentity(invalid)).toBe(PROCESS_IDENTITY.UNVERIFIED);
      }

      const throwingUid = () => { throw new Error('geteuid failed'); };
      expect(resolveProcessIdentity(throwingUid)).toBe(PROCESS_IDENTITY.UNVERIFIED);
    });

    test('defaultEffectiveUid and spy on process.geteuid safely restored', () => {
      const originalGeteuid = process.geteuid;
      try {
        const spy = jest.spyOn(process, 'geteuid').mockReturnValue(10001);
        expect(defaultEffectiveUid()).toBe(10001);
        expect(resolveProcessIdentity()).toBe(PROCESS_IDENTITY.NON_ROOT);

        // Test non-function passed as effectiveUid falling back to defaultEffectiveUid
        expect(resolveProcessIdentity('not-a-fn')).toBe(PROCESS_IDENTITY.NON_ROOT);

        spy.mockReturnValue(0);
        expect(defaultEffectiveUid()).toBe(0);
        expect(resolveProcessIdentity()).toBe(PROCESS_IDENTITY.ROOT);
        spy.mockRestore();

        // Test when process.geteuid is undefined
        process.geteuid = undefined;
        expect(defaultEffectiveUid()).toBeUndefined();
        expect(resolveProcessIdentity()).toBe(PROCESS_IDENTITY.UNVERIFIED);
      } finally {
        process.geteuid = originalGeteuid;
      }
    });
  });

  describe('identity-aware capacity gating', () => {
    test('enforces demonstrable insufficiency ONLY on verified nonroot on established destination', () => {
      const nonRootProbe = {
        available_bytes: '0',
        identity: PROCESS_IDENTITY.NON_ROOT,
        provisional: false,
        destination_ready: true
      };
      const demand = { proven_minimum_bytes: 1, estimate_bytes: '1000' };
      expect(evaluateCapacityStatus(nonRootProbe, demand)).toBe(CAPACITY_STATUS.INSUFFICIENT);
    });

    test('root uid 0 with bavail 0 and reserved blocks remains ADVISORY before insufficiency evaluation', () => {
      const rootProbe = {
        available_bytes: '0',
        identity: PROCESS_IDENTITY.ROOT,
        provisional: false,
        destination_ready: true
      };
      const demand = { proven_minimum_bytes: 1, estimate_bytes: '1000' };
      // Root reserved blocks remain advisory; never falsely claimed as disk-full
      expect(evaluateCapacityStatus(rootProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('unverified identity returns ADVISORY before insufficiency evaluation', () => {
      const unverifiedProbe = {
        available_bytes: '0',
        identity: PROCESS_IDENTITY.UNVERIFIED,
        provisional: false,
        destination_ready: true
      };
      const demand = { proven_minimum_bytes: 1 };
      expect(evaluateCapacityStatus(unverifiedProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('checkPhaseCapacity does NOT throw for root uid when space is 0', () => {
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 0n, blocks: 1000000n });

      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: '/staging/scratch',
        provenMinimumBytes: 1,
        estimateBytes: '500',
        fs: mockFs,
        effectiveUid: () => 0 // root uid
      });

      expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(result.identity).toBe(PROCESS_IDENTITY.ROOT);
      expect(result.available_bytes).toBe('0');
    });

    test('checkPhaseCapacity does NOT throw for unverified uid when space is 0', () => {
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 0n, blocks: 1000000n });

      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: '/staging/scratch',
        provenMinimumBytes: 1,
        estimateBytes: '500',
        fs: mockFs,
        effectiveUid: () => -1 // unverified uid
      });

      expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(result.identity).toBe(PROCESS_IDENTITY.UNVERIFIED);
      expect(result.available_bytes).toBe('0');
    });

    test('checkPhaseCapacity THROWS BackupExportDiskFullError for verified nonroot on space shortfall', () => {
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 0n, blocks: 1000000n });

      let thrown = null;
      try {
        checkPhaseCapacity({
          phase: 'scratch',
          targetPath: '/staging/scratch',
          provenMinimumBytes: 1,
          estimateBytes: '500',
          fs: mockFs,
          effectiveUid: () => 10001
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(BackupExportDiskFullError);
      expect(thrown.code).toBe('BACKUP_EXPORT_DISK_FULL');
      expect(thrown.phase).toBe('scratch');
      expect(thrown.available_bytes).toBe('0');
      expect(thrown.required_bytes).toBe(1);
      expect(thrown.preflight).toMatchObject({
        status: CAPACITY_STATUS.INSUFFICIENT,
        available_bytes: '0',
        identity: PROCESS_IDENTITY.NON_ROOT
      });
    });
  });
});
