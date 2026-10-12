'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  CAPACITY_STATUS,
  TARGET_STATE,
  PROCESS_IDENTITY,
  probePathCapacity,
  estimateSelectionDemand,
  evaluateCapacityStatus,
  checkPhaseCapacity
} = require('../lib/backup-capacity-preflight');
const { BackupExportDiskFullError } = require('../lib/backup-export-jobs');

describe('lib/backup-capacity-preflight', () => {
  const tempRoots = [];

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c08-preflight-'));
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

  describe('probePathCapacity', () => {
    test('rejects empty, null, or non-string paths with UNSUPPORTED and exposes identity', () => {
      for (const invalid of [null, '', '   ', 12345]) {
        expect(probePathCapacity(invalid, { effectiveUid: () => 10001 })).toMatchObject({
          status: CAPACITY_STATUS.UNKNOWN,
          available_bytes: null,
          identity: PROCESS_IDENTITY.NON_ROOT,
          target_state: TARGET_STATE.UNSUPPORTED
        });
      }
      expect(probePathCapacity(null).reason).toBe('Target path is invalid or empty');
      expect(probePathCapacity(null).destination_ready).toBe(false);
      expect(probePathCapacity('').status).toBe(CAPACITY_STATUS.UNKNOWN);
    });

    test('handles non-function clock by falling back to defaultClockIso', () => {
      const dir = makeTempDir();
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 100n, blocks: 1000n });
      const result = probePathCapacity(dir, { fs: mockFs, clock: 'invalid-clock' });
      expect(typeof result.checked_at).toBe('string');
      expect(result.checked_at.length).toBeGreaterThan(0);
    });

    test('handles missing customFs or customFs without statfsSync', () => {
      const dir = makeTempDir();
      expect(probePathCapacity(dir, { fs: null, effectiveUid: () => 10001 })).toMatchObject({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: null,
        identity: PROCESS_IDENTITY.NON_ROOT,
        target_state: TARGET_STATE.UNSUPPORTED,
        reason: 'statfs is not supported on this platform or filesystem'
      });

      expect(probePathCapacity(dir, { fs: {} })).toMatchObject({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: null,
        target_state: TARGET_STATE.UNSUPPORTED
      });
    });

    test('probes existing directory successfully with exact decimal string bytes and identity', () => {
      const dir = makeTempDir();
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 1000000n, blocks: 2000000n });

      const result = probePathCapacity(dir, {
        fs: mockFs,
        clock: () => '2026-10-08T00:00:00.000Z',
        effectiveUid: () => 10001
      });
      expect(result).toEqual({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: '4096000000',
        identity: PROCESS_IDENTITY.NON_ROOT,
        target_state: TARGET_STATE.READY,
        provisional: false,
        destination_ready: true,
        checked_at: '2026-10-08T00:00:00.000Z'
      });
    });

    test('handles default clock and string/number stat metrics with blocks', () => {
      const dir = makeTempDir();
      const mockFs = mockFsWith({ bsize: 4096, bavail: '2000', blocks: '50000' });

      const result = probePathCapacity(dir, { fs: mockFs });
      expect(result.available_bytes).toBe('8192000');
      expect(typeof result.checked_at).toBe('string');
      expect(result.checked_at.length).toBeGreaterThan(0);
    });

    test('handles valid symbolic link resolving to directory', () => {
      const dir = makeTempDir();
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 500n, blocks: 10000n }, {
        lstatSync: () => ({ isSymbolicLink: () => true }),
        statSync: () => ({ isDirectory: () => true })
      });

      const result = probePathCapacity(dir, { fs: mockFs });
      expect(result).toMatchObject({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: '2048000',
        target_state: TARGET_STATE.READY,
        provisional: false,
        destination_ready: true
      });
    });

    test('rejects target when it is an existing regular file or symlink-to-file', () => {
      const mockFsFile = mockFsWith({ bsize: 4096n, bavail: 100n, blocks: 1000n }, {
        lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => false })
      });
      expect(probePathCapacity('/target/file.txt', { fs: mockFsFile })).toMatchObject({
        target_state: TARGET_STATE.NOT_A_DIRECTORY,
        reason: 'Target path is not a directory',
        destination_ready: false
      });

      const mockFsLink = mockFsWith({ bsize: 4096n, bavail: 100n, blocks: 1000n }, {
        lstatSync: () => ({ isSymbolicLink: () => true }),
        statSync: () => ({ isDirectory: () => false })
      });
      expect(probePathCapacity('/target/link-to-file', { fs: mockFsLink })).toMatchObject({
        target_state: TARGET_STATE.NOT_A_DIRECTORY,
        reason: 'Target path is not a directory',
        destination_ready: false
      });
    });

    test('detects broken symbolic link on target path', () => {
      const mockFs = {
        lstatSync: () => ({ isSymbolicLink: () => true }),
        statSync: () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        statfsSync: () => {}
      };

      const result = probePathCapacity('/staging/link', { fs: mockFs });
      expect(result).toMatchObject({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: null,
        target_state: TARGET_STATE.SYMLINK_FAULT,
        reason: 'Target is a broken symbolic link',
        provisional: false,
        destination_ready: false
      });
    });

    test('detects symlink loop on target path', () => {
      const mockFs = {
        lstatSync: () => ({ isSymbolicLink: () => true }),
        statSync: () => {
          throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
        },
        statfsSync: () => {}
      };

      const result = probePathCapacity('/staging/loop', { fs: mockFs });
      expect(result).toMatchObject({
        status: CAPACITY_STATUS.UNKNOWN,
        available_bytes: null,
        target_state: TARGET_STATE.SYMLINK_FAULT,
        reason: 'Symlink loop detected on target'
      });
    });

    test('handles target lstat errors: EACCES, ENOTDIR, ELOOP, and unexpected errors', () => {
      for (const [code, target_state, reason] of [
        ['EACCES', TARGET_STATE.PERMISSION_DENIED, 'Permission denied on target path'],
        ['EPERM', TARGET_STATE.PERMISSION_DENIED, 'Permission denied on target path'],
        ['ENOTDIR', TARGET_STATE.NOT_A_DIRECTORY, 'A component of the path is not a directory'],
        ['ELOOP', TARGET_STATE.SYMLINK_FAULT, 'Symlink loop detected on target path'],
        [null, TARGET_STATE.UNSUPPORTED, 'Failed to inspect target path']
      ]) {
        const err = code ? Object.assign(new Error(), { code }) : new Error('I/O fault');
        expect(probePathCapacity('/target-err', {
          fs: { lstatSync: () => { throw err; }, statfsSync: () => {} }
        })).toMatchObject({ target_state, reason, available_bytes: null });
      }
    });

    describe('missing target (ENOENT) ancestor probing', () => {
      test('probes verified existing ancestor directory provisionally', () => {
        const mockFs = {
          lstatSync: p => {
            if (p === '/parent') return { isSymbolicLink: () => false, isDirectory: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: p => {
            if (p === '/parent') return { isDirectory: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statfsSync: p => {
            if (p === '/parent') return { bsize: 4096n, bavail: 250000n, blocks: 1000000n };
            throw new Error('Unexpected path: ' + p);
          }
        };

        const result = probePathCapacity('/parent/child/staging', { fs: mockFs });
        expect(result).toMatchObject({
          status: CAPACITY_STATUS.UNKNOWN,
          available_bytes: '1024000000',
          target_state: TARGET_STATE.MISSING_TARGET,
          provisional: true,
          destination_ready: false,
          reason: 'Target path does not exist; provisional capacity derived from ancestor'
        });
      });

      test('rejects when existing ancestor is a file or symlink to file', () => {
        const mockFs = {
          lstatSync: p => {
            if (p === '/file') return { isSymbolicLink: () => false, isDirectory: () => false };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: () => ({ isDirectory: () => false }),
          statfsSync: () => {}
        };
        expect(probePathCapacity('/file/child', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.NOT_A_DIRECTORY,
          reason: 'Target ancestor is not a directory'
        });

        const mockFsLink = {
          lstatSync: p => {
            if (p === '/parent/link') return { isSymbolicLink: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: () => ({ isDirectory: () => false }),
          statfsSync: () => {}
        };
        expect(probePathCapacity('/parent/link/child', { fs: mockFsLink })).toMatchObject({
          target_state: TARGET_STATE.NOT_A_DIRECTORY,
          reason: 'Target ancestor is not a directory'
        });
      });

      test('rejects when ancestor throws EACCES/EPERM/ENOTDIR/ELOOP without healthy fallback', () => {
        for (const [code, target_state, reason] of [
          ['EACCES', TARGET_STATE.PERMISSION_DENIED, 'Permission denied on ancestor directory'],
          ['EPERM', TARGET_STATE.PERMISSION_DENIED, 'Permission denied on ancestor directory'],
          ['ENOTDIR', TARGET_STATE.NOT_A_DIRECTORY, 'A component of the ancestor path is not a directory'],
          ['ELOOP', TARGET_STATE.SYMLINK_FAULT, 'Symlink loop detected on ancestor path']
        ]) {
          const mockFs = {
            lstatSync: p => {
              if (p === '/parent') throw Object.assign(new Error(), { code });
              throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            },
            statSync: () => {},
            statfsSync: () => {}
          };
          expect(probePathCapacity('/parent/child', { fs: mockFs })).toMatchObject({
            target_state, reason, provisional: false, destination_ready: false
          });
        }
      });

      test('stops and reports SYMLINK_FAULT when ancestor is a broken symlink or symlink loop', () => {
        const mockFsBroken = {
          lstatSync: p => {
            if (p === '/parent/broken') return { isSymbolicLink: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: () => {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statfsSync: () => {}
        };
        expect(probePathCapacity('/parent/broken/child', { fs: mockFsBroken })).toMatchObject({
          target_state: TARGET_STATE.SYMLINK_FAULT,
          reason: 'Ancestor is a broken symbolic link'
        });

        const mockFsLoop = {
          lstatSync: p => {
            if (p === '/parent/loop') return { isSymbolicLink: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: () => {
            throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' });
          },
          statfsSync: () => {}
        };
        expect(probePathCapacity('/parent/loop/child', { fs: mockFsLoop })).toMatchObject({
          target_state: TARGET_STATE.SYMLINK_FAULT,
          reason: 'Symlink loop detected on ancestor path'
        });
      });

      test('probes provisionally when ancestor is a valid symlink resolving to a directory', () => {
        const mockFs = {
          lstatSync: p => {
            if (p === '/parent/sym-dir') return { isSymbolicLink: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: p => {
            if (p === '/parent/sym-dir') return { isDirectory: () => true };
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statfsSync: p => {
            if (p === '/parent/sym-dir') return { bsize: 4096n, bavail: 100n, blocks: 1000n };
            throw new Error('Unexpected: ' + p);
          }
        };

        const result = probePathCapacity('/parent/sym-dir/child', { fs: mockFs });
        expect(result).toMatchObject({
          target_state: TARGET_STATE.MISSING_TARGET,
          provisional: true,
          destination_ready: false,
          available_bytes: '409600'
        });
      });

      test('rejects when ancestor throws unexpected error', () => {
        const mockFs = {
          lstatSync: p => {
            if (p === '/bad') throw new Error('Device error');
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          statSync: () => { throw new Error('Device error'); },
          statfsSync: () => {}
        };

        expect(probePathCapacity('/bad/child', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.UNSUPPORTED,
          reason: 'Ancestor inspection failed'
        });
      });

      test('returns MISSING_TARGET when entire hierarchy throws ENOENT to root', () => {
        const mockFs = {
          lstatSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
          statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
          statfsSync: () => {}
        };

        expect(probePathCapacity('/a/b/c', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.MISSING_TARGET,
          reason: 'Target path and all ancestors do not exist',
          available_bytes: null,
          provisional: false
        });
      });
    });

    describe('statfsSync execution errors', () => {
      test('handles EACCES/EPERM from statfsSync', () => {
        const mockFs = mockFsWith(() => {
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        });

        expect(probePathCapacity('/target', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.PERMISSION_DENIED,
          reason: 'Permission denied while executing statfs',
          available_bytes: null
        });
      });

      test('handles ENOTDIR from statfsSync', () => {
        const mockFs = mockFsWith(() => {
          throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' });
        });

        expect(probePathCapacity('/target', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.NOT_A_DIRECTORY,
          reason: 'statfs path component is not a directory'
        });
      });

      test('handles unexpected error from statfsSync', () => {
        const mockFs = mockFsWith(() => {
          throw new Error('statfs failed completely');
        });

        expect(probePathCapacity('/target', { fs: mockFs })).toMatchObject({
          target_state: TARGET_STATE.UNSUPPORTED,
          reason: 'statfs execution failed'
        });
      });
    });

    describe('malformed and negative stats validation', () => {
      test('rejects non-integer, zero, or negative bsize/bavail/blocks', () => {
        for (const [stats, reason] of [
          [{ bsize: null, bavail: 100n, blocks: 1000n }, 'statfs returned non-integer block size, block count, or availability'],
          [{ bsize: 4096n, bavail: null, blocks: 1000n }, 'statfs returned non-integer block size, block count, or availability'],
          [{ bsize: 4096n, bavail: 100n, blocks: null }, 'statfs returned non-integer block size, block count, or availability'],
          [{ bsize: 4096n, bavail: 'invalid', blocks: 1000n }, 'statfs returned non-integer block size, block count, or availability'],
          [{ bsize: 0n, bavail: 100n, blocks: 1000n }, 'statfs returned negative or zero block metrics'],
          [{ bsize: -4096n, bavail: 100n, blocks: 1000n }, 'statfs returned negative or zero block metrics'],
          [{ bsize: 4096n, bavail: -1n, blocks: 1000n }, 'statfs returned negative or zero block metrics'],
          [{ bsize: 4096n, bavail: 100n, blocks: 0n }, 'statfs returned negative or zero block metrics'],
          [{ bsize: 4096n, bavail: 100n, blocks: -10n }, 'statfs returned negative or zero block metrics']
        ]) {
          const mockFs = mockFsWith(stats);
          expect(probePathCapacity('/target', { fs: mockFs })).toMatchObject({
            target_state: TARGET_STATE.MALFORMED_STATS,
            reason,
            available_bytes: null,
            status: CAPACITY_STATUS.UNKNOWN
          });
        }
      });
    });
  });

  describe('estimateSelectionDemand', () => {
    test('returns unknown demand when plan or files are missing', () => {
      for (const invalid of [undefined, null, {}, { files: 'not-an-array' }]) {
        expect(estimateSelectionDemand(invalid)).toEqual({
          kind: 'unknown',
          source: 'none',
          estimate_bytes: null,
          proven_minimum_bytes: null,
          status: CAPACITY_STATUS.UNKNOWN
        });
      }
    });

    test('calculates estimate and proven minimum for non-empty files', () => {
      const plan = {
        files: [
          { path: 'a', size: 100 },
          { path: 'b', size: 250 }
        ]
      };

      const result = estimateSelectionDemand(plan);
      expect(result).toEqual({
        kind: 'plan_metadata',
        source: 'selection_plan',
        estimate_bytes: '350',
        proven_minimum_bytes: 1,
        status: CAPACITY_STATUS.ADVISORY
      });
    });

    test('returns unknown demand when file sizes are invalid or negative', () => {
      const negativePlan = {
        files: [
          { path: 'a', size: 100 },
          { path: 'b', size: -1 }
        ]
      };
      expect(estimateSelectionDemand(negativePlan)).toEqual({
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or negative file size in plan'
      });

      const missingSizePlan = {
        files: [
          { path: 'a', size: null }
        ]
      };
      expect(estimateSelectionDemand(missingSizePlan)).toEqual({
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or missing file size in plan'
      });
    });

    test('incorporates sensorAuthority data and handles zero-file plan', () => {
      const planWithAuthority = {
        files: [],
        sensorAuthority: { totalBytes: 5000 }
      };

      expect(estimateSelectionDemand(planWithAuthority)).toEqual({
        kind: 'plan_metadata',
        source: 'selection_plan',
        estimate_bytes: '5000',
        proven_minimum_bytes: 1,
        status: CAPACITY_STATUS.ADVISORY
      });

      const badAuthorityPlan = {
        files: [],
        sensorAuthority: { totalBytes: -10 }
      };
      expect(estimateSelectionDemand(badAuthorityPlan)).toEqual({
        kind: 'unknown',
        source: 'selection_plan',
        estimate_bytes: null,
        proven_minimum_bytes: null,
        status: CAPACITY_STATUS.UNKNOWN,
        reason: 'Invalid or incomplete sensor authority size'
      });

      const emptyPlan = { files: [] };
      expect(estimateSelectionDemand(emptyPlan)).toEqual({
        kind: 'plan_metadata',
        source: 'selection_plan',
        estimate_bytes: '0',
        proven_minimum_bytes: 0,
        status: CAPACITY_STATUS.ADVISORY
      });
    });
  });

  describe('evaluateCapacityStatus', () => {
    test('returns UNKNOWN if probe or available_bytes is null or malformed', () => {
      expect(evaluateCapacityStatus(null)).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(evaluateCapacityStatus({ available_bytes: null })).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(evaluateCapacityStatus({ available_bytes: '100', target_state: TARGET_STATE.MALFORMED_STATS })).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(evaluateCapacityStatus({ available_bytes: '100', target_state: TARGET_STATE.UNSUPPORTED })).toBe(CAPACITY_STATUS.UNKNOWN);
    });

    test('returns UNKNOWN if demand has no proven_minimum_bytes on nonroot probe', () => {
      const probe = { available_bytes: '1000', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      expect(evaluateCapacityStatus(probe, {})).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(evaluateCapacityStatus(probe, { proven_minimum_bytes: null })).toBe(CAPACITY_STATUS.UNKNOWN);
    });

    test('returns INSUFFICIENT for verified nonroot on established destination when space is insufficient', () => {
      const probe = { available_bytes: '0', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      const demand = { proven_minimum_bytes: 1, estimate_bytes: '1000' };
      expect(evaluateCapacityStatus(probe, demand)).toBe(CAPACITY_STATUS.INSUFFICIENT);

      const probe2 = { available_bytes: '99', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      const demand2 = { proven_minimum_bytes: 100 };
      expect(evaluateCapacityStatus(probe2, demand2)).toBe(CAPACITY_STATUS.INSUFFICIENT);
    });

    test('root uid 0 with bavail 0 returns ADVISORY before insufficiency comparison', () => {
      const rootProbe = { available_bytes: '0', identity: PROCESS_IDENTITY.ROOT, provisional: false, destination_ready: true };
      const demand = { proven_minimum_bytes: 1, estimate_bytes: '1000' };
      // Root reserved blocks remain advisory; never blocked as insufficient
      expect(evaluateCapacityStatus(rootProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('unverified identity returns ADVISORY before insufficiency comparison even when available 0', () => {
      const unverifiedProbe = { available_bytes: '0', identity: PROCESS_IDENTITY.UNVERIFIED, provisional: false, destination_ready: true };
      const demand = { proven_minimum_bytes: 1 };
      expect(evaluateCapacityStatus(unverifiedProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('provisional ancestor or target not ready returns ADVISORY before insufficiency comparison', () => {
      const provProbe = { available_bytes: '0', identity: PROCESS_IDENTITY.NON_ROOT, provisional: true, destination_ready: false };
      const demand = { proven_minimum_bytes: 1 };
      expect(evaluateCapacityStatus(provProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);

      const notReadyProbe = { available_bytes: '0', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: false };
      expect(evaluateCapacityStatus(notReadyProbe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('MUST NOT return sufficient for raw plan metadata even when available exceeds estimate', () => {
      const probeEstablished = { available_bytes: '1000', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      const planDemand = { kind: 'plan_metadata', proven_minimum_bytes: 1, estimate_bytes: '500' };
      expect(evaluateCapacityStatus(probeEstablished, planDemand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('returns SUFFICIENT only for explicit known-exact demand on nonroot established destination', () => {
      const probe = { available_bytes: '1000', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      const exactDemand = { kind: 'known_exact', proven_minimum_bytes: 1, exact_bytes: '500' };
      expect(evaluateCapacityStatus(probe, exactDemand)).toBe(CAPACITY_STATUS.SUFFICIENT);

      const probeShort = { available_bytes: '400', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      expect(evaluateCapacityStatus(probeShort, exactDemand)).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('returns ADVISORY when proven minimum is satisfied but estimate_bytes is absent', () => {
      const probe = { available_bytes: '100', identity: PROCESS_IDENTITY.NON_ROOT, provisional: false, destination_ready: true };
      const demand = { proven_minimum_bytes: 1 };
      expect(evaluateCapacityStatus(probe, demand)).toBe(CAPACITY_STATUS.ADVISORY);
      expect(evaluateCapacityStatus(probe)).toBe(CAPACITY_STATUS.UNKNOWN);
    });
  });

  describe('checkPhaseCapacity', () => {
    test('passes and returns assessment with advisory status for plan metadata on nonroot', () => {
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 1000n, blocks: 1000000n });

      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: '/staging/scratch',
        provenMinimumBytes: 1,
        estimateBytes: '500',
        fs: mockFs,
        effectiveUid: () => 10001
      });

      expect(result).toMatchObject({
        status: CAPACITY_STATUS.ADVISORY,
        phase: 'scratch',
        available_bytes: '4096000',
        identity: PROCESS_IDENTITY.NON_ROOT,
        destination_ready: true,
        demand: {
          kind: 'plan_metadata',
          proven_minimum_bytes: 1,
          estimate_bytes: '500'
        }
      });
    });

    test('does NOT throw when space is below estimate but satisfies proven minimum (advisory)', () => {
      const mockFs = mockFsWith({ bsize: 100n, bavail: 5n, blocks: 100000n });

      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: '/staging/scratch',
        provenMinimumBytes: 1,
        estimateBytes: '1000',
        fs: mockFs,
        effectiveUid: () => 10001
      });

      expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
      expect(result.available_bytes).toBe('500');
    });

    test('does NOT throw when statfs is unavailable (advisory unknown)', () => {
      const mockFs = mockFsWith(() => {
        throw Object.assign(new Error('statfs unsupported'), { code: 'ENOSYS' });
      });

      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: '/staging/scratch',
        provenMinimumBytes: 1,
        estimateBytes: '1000',
        fs: mockFs
      });

      expect(result.status).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(result.available_bytes).toBeNull();
    });

    test('THROWS BackupExportDiskFullError when nonroot has demonstrable insufficient space', () => {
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

    test('handles null/undefined estimateBytes in checkPhaseCapacity', () => {
      const mockFs = mockFsWith({ bsize: 4096n, bavail: 100n, blocks: 1000000n });

      const result = checkPhaseCapacity({
        phase: 'archive',
        targetPath: '/staging/archive.tmp',
        provenMinimumBytes: 100,
        fs: mockFs,
        effectiveUid: () => 10001
      });

      expect(result.demand.kind).toBe('unknown');
      expect(result.demand.estimate_bytes).toBeNull();
      expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    });

    test('handles checkPhaseCapacity with default fs, path, clock, effectiveUid and undefined provenMinimumBytes', () => {
      const dir = makeTempDir();
      const result = checkPhaseCapacity({
        phase: 'scratch',
        targetPath: dir,
        provenMinimumBytes: undefined,
        estimateBytes: '500'
      });
      expect(result.phase).toBe('scratch');
      expect(result.destination_ready).toBe(true);
      expect(result.demand.proven_minimum_bytes).toBeNull();
    });
  });
});
