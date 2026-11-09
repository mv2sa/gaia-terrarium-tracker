'use strict';

const path = require('path');
const {
  CAPACITY_STATUS,
  PROCESS_IDENTITY,
  TARGET_STATE,
  assessFutureAllocations
} = require('../lib/backup-capacity-preflight');

const CHECKED_AT = '2026-11-07T12:00:00.000Z';

function directory({ dev = 1n, ino = 1n, available = 50n, ...overrides } = {}) {
  return { dev, ino, available, ...overrides };
}

function makeCapacityFs(specs, { onStatfs } = {}) {
  const entries = new Map(Object.entries(specs));
  const statfsPaths = [];
  const makeError = (code) => Object.assign(new Error(`private fault: ${code}`), { code });
  const io = {
    lstatSync: jest.fn(target => {
      const spec = entries.get(target);
      if (!spec) throw makeError('ENOENT');
      if (spec.lstatError) throw makeError(spec.lstatError);
      return {
        isSymbolicLink: () => Boolean(spec.symlink),
        isDirectory: () => spec.directory !== false
      };
    }),
    statSync: jest.fn(target => {
      const spec = entries.get(target);
      if (!spec) throw makeError('ENOENT');
      if (spec.statError) throw makeError(spec.statError);
      return {
        dev: spec.dev,
        ino: spec.ino,
        isDirectory: () => spec.directory !== false
      };
    }),
    statfsSync: jest.fn(target => {
      statfsPaths.push(target);
      if (onStatfs) onStatfs(target, entries, statfsPaths);
      const spec = entries.get(target);
      if (!spec) throw makeError('ENOENT');
      if (spec.statfsError) throw makeError(spec.statfsError);
      if (Object.prototype.hasOwnProperty.call(spec, 'stats')) return spec.stats;
      return { bsize: 1n, bavail: spec.available, blocks: 1000n };
    })
  };
  return { io, entries, statfsPaths };
}

function exact(bytes) {
  return { kind: 'exact', bytes };
}

function lowerBound(bytes, estimate_bytes) {
  return { kind: 'lower_bound', bytes, ...(estimate_bytes === undefined ? {} : { estimate_bytes }) };
}

function assess(allocations, fs, options = {}) {
  return assessFutureAllocations(allocations, {
    fs,
    path,
    clock: () => CHECKED_AT,
    effectiveUid: () => 10001,
    ...options
  });
}

describe('assessFutureAllocations shared destination capacity', () => {
  test('refuses 30 + 30 against 50 with an independent 60-byte expectation and never writes', () => {
    const fake = makeCapacityFs({
      '/destination-a': directory({ dev: 7n, ino: 11n, available: 50n }),
      '/destination-b': directory({ dev: 7n, ino: 12n, available: 50n })
    });
    const expectedRequiredBytes = '60';
    const writeSpy = jest.fn();
    const result = assess([
      { id: 'destination-a', targetPath: '/destination-a', phases: { publish: exact('30') } },
      { id: 'destination-b', targetPath: '/destination-b', phases: { publish: exact('30') } }
    ], fake.io);

    if (result.status !== CAPACITY_STATUS.INSUFFICIENT) writeSpy();
    expect(result.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.pools[0]).toMatchObject({ status: CAPACITY_STATUS.INSUFFICIENT, peak_minimum_bytes: expectedRequiredBytes });
    expect(result.members.map(member => member.minimum_bytes)).toEqual(['30', '30']);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(fake.statfsPaths.sort()).toEqual(['/destination-a', '/destination-b']);
  });

  test('accepts the same exact declared envelope at 60 bytes', () => {
    const fake = makeCapacityFs({
      '/a': directory({ dev: 1n, ino: 10n, available: 60n }),
      '/b': directory({ dev: 1n, ino: 20n, available: 60n })
    });
    const result = assess([
      { id: 'a', targetPath: '/a', phases: { publish: exact('30') } },
      { id: 'b', targetPath: '/b', phases: { publish: exact(30) } }
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.SUFFICIENT);
    expect(result.pools[0]).toMatchObject({ available_bytes: '60', peak_minimum_bytes: '60' });
  });

  test('normalizes lossless decimal filesystem identity strings for grouping', () => {
    const fake = makeCapacityFs({
      '/string-id': directory({ dev: '17', ino: '19', available: 20n }),
      '/number-id': directory({ dev: 18, ino: 20, available: 20n })
    });
    const result = assess([
      { id: 'string-id', targetPath: '/string-id', phases: { write: exact('10') } },
      { id: 'number-id', targetPath: '/number-id', phases: { write: exact('10') } }
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.SUFFICIENT);
    expect(result.members[0].filesystem_identity).toBe('verified_directory');
    expect(result.pools).toHaveLength(2);
    expect(result.pools[0].filesystem_identity).toBe('verified_common_device');
  });

  test('normalizes Date clocks and rejects invalid timestamps without throwing', () => {
    const fake = makeCapacityFs({ '/clock': directory({ dev: 1n, ino: 1n, available: 10n }) });
    const valid = assess([
      { id: 'clock', targetPath: '/clock', phases: { write: exact(0n) } }
    ], fake.io, { clock: () => new Date(CHECKED_AT) });
    expect(valid.checked_at).toBe(CHECKED_AT);
    const invalid = assessFutureAllocations([], { clock: () => 'not-a-date' });
    expect(Number.isFinite(Date.parse(invalid.checked_at))).toBe(true);
  });

  test('is deterministic for two- and three-member input permutations', () => {
    const allocations = [
      { id: 'scratch', targetPath: '/scratch', phases: { early: exact('20') } },
      { id: 'staging', targetPath: '/staging', phases: { early: exact('20') } },
      { id: 'destination', targetPath: '/destination', phases: { early: exact('20') } }
    ];
    const permutations = [
      [0, 1], [1, 0], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]
    ];
    const expectedTwo = JSON.stringify(assess(allocations.slice(0, 2), makeCapacityFs({
      '/scratch': directory({ dev: 4n, ino: 1n, available: 100n }),
      '/staging': directory({ dev: 4n, ino: 2n, available: 100n }),
      '/destination': directory({ dev: 4n, ino: 3n, available: 100n })
    }).io));
    const expectedThree = JSON.stringify(assess(allocations, makeCapacityFs({
      '/scratch': directory({ dev: 4n, ino: 1n, available: 100n }),
      '/staging': directory({ dev: 4n, ino: 2n, available: 100n }),
      '/destination': directory({ dev: 4n, ino: 3n, available: 100n })
    }).io));
    for (const permutation of permutations) {
      const selected = permutation.map(index => allocations[index]);
      const fake = makeCapacityFs({
        '/scratch': directory({ dev: 4n, ino: 1n, available: 100n }),
        '/staging': directory({ dev: 4n, ino: 2n, available: 100n }),
        '/destination': directory({ dev: 4n, ino: 3n, available: 100n })
      });
      const result = assess(selected, fake.io);
      if (permutation.length === 2) expect(JSON.stringify(result)).toBe(expectedTwo);
      else expect(JSON.stringify(result)).toBe(expectedThree);
    }
    const reverse = assess(allocations.slice(0, 2).reverse(), makeCapacityFs({
      '/scratch': directory({ dev: 4n, ino: 1n, available: 100n }),
      '/staging': directory({ dev: 4n, ino: 2n, available: 100n }),
      '/destination': directory({ dev: 4n, ino: 3n, available: 100n })
    }).io);
    expect(JSON.stringify(reverse)).toBe(expectedTwo);
  });

  test('pools every shared pair and all-three sharing but not distinct filesystems', () => {
    const ids = ['scratch', 'staging', 'destination'];
    for (const pair of [[0, 1], [0, 2], [1, 2]]) {
      const same = new Set(pair);
      const fake = makeCapacityFs(Object.fromEntries(ids.map((id, index) => [
        `/${id}`, directory({ dev: same.has(index) ? 1n : BigInt(index + 2), ino: BigInt(index + 10), available: 50n })
      ])));
      const result = assess(ids.map(id => ({ id, targetPath: `/${id}`, phases: { write: exact('30') } })), fake.io);
      expect(result.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
      expect(result.pools).toHaveLength(2);
      expect(result.pools.find(pool => pool.members.length === 2).peak_minimum_bytes).toBe('60');
    }

    const allShared = makeCapacityFs(Object.fromEntries(ids.map((id, index) => [
      `/${id}`, directory({ dev: 9n, ino: BigInt(index + 1), available: 50n })
    ])));
    const sharedResult = assess(ids.map(id => ({ id, targetPath: `/${id}`, phases: { write: exact('30') } })), allShared.io);
    expect(sharedResult.pools).toHaveLength(1);
    expect(sharedResult.pools[0].peak_minimum_bytes).toBe('90');

    const distinct = makeCapacityFs(Object.fromEntries(ids.map((id, index) => [
      `/${id}`, directory({ dev: BigInt(index + 1), ino: BigInt(index + 1), available: 50n })
    ])));
    const distinctResult = assess(ids.map(id => ({ id, targetPath: `/${id}`, phases: { write: exact('30') } })), distinct.io);
    expect(distinctResult.status).toBe(CAPACITY_STATUS.SUFFICIENT);
    expect(distinctResult.pools).toHaveLength(3);
  });

  test('uses the maximum coexisting phase total and charges persistent allocation in both phases', () => {
    const fake = makeCapacityFs({
      '/early': directory({ dev: 3n, ino: 1n, available: 50n }),
      '/late': directory({ dev: 3n, ino: 2n, available: 50n }),
      '/persistent': directory({ dev: 3n, ino: 3n, available: 50n })
    });
    const phaseOnly = assess([
      { id: 'early', targetPath: '/early', phases: { early: exact('40') } },
      { id: 'late', targetPath: '/late', phases: { late: exact('40') } }
    ], fake.io);
    expect(phaseOnly.status).toBe(CAPACITY_STATUS.SUFFICIENT);
    expect(phaseOnly.pools[0].phase_minimum_bytes).toEqual({ early: '40', late: '40' });
    expect(phaseOnly.pools[0].peak_minimum_bytes).toBe('40');

    const withPersistent = assess([
      { id: 'early', targetPath: '/early', phases: { early: exact('40') } },
      { id: 'late', targetPath: '/late', phases: { late: exact('40') } },
      { id: 'persistent', targetPath: '/persistent', phases: { early: exact('10'), late: exact('10') } }
    ], fake.io);
    expect(withPersistent.pools[0].phase_minimum_bytes).toEqual({ early: '50', late: '50' });
    expect(withPersistent.pools[0].peak_minimum_bytes).toBe('50');
    expect(withPersistent.status).toBe(CAPACITY_STATUS.SUFFICIENT);
  });

  test('samples every healthy root and preserves a qualified shortage when a later root is malformed', () => {
    const fake = makeCapacityFs({
      '/healthy': directory({ dev: 1n, ino: 1n, available: 50n }),
      '/malformed': directory({ dev: 2n, ino: 2n, stats: { bsize: 1n, bavail: -1n, blocks: 100n } })
    });
    const result = assess([
      { id: 'healthy', targetPath: '/healthy', phases: { output: exact('60') } },
      { id: 'malformed', targetPath: '/malformed', phases: { output: exact('20') } }
    ], fake.io);
    expect(fake.statfsPaths.sort()).toEqual(['/healthy', '/malformed']);
    expect(result.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.members.find(member => member.id === 'healthy').status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.members.find(member => member.id === 'malformed')).toMatchObject({
      status: CAPACITY_STATUS.UNKNOWN,
      target_state: TARGET_STATE.MALFORMED_STATS
    });
  });

  test.each([false, true])('contains per-root port faults without erasing an independent refusal (reverse=%s)', reverse => {
    for (const faultKind of [
      'statfs-null', 'statfs-undefined', 'statfs-property', 'metrics-property',
      'stat-property-final', 'directory-property-initial', 'directory-property-final'
    ]) {
      const fake = makeCapacityFs({
        '/healthy': directory({ dev: 1n, ino: 1n, available: 50n }),
        '/faulty': directory({ dev: 1n, ino: 2n, available: 50n })
      });
      const allocations = [
        { id: 'healthy', targetPath: '/healthy', phases: { output: exact('60') } },
        { id: 'faulty', targetPath: '/faulty', phases: { output: exact('20') } }
      ];
      if (reverse) allocations.reverse();
      const faultyIndex = allocations.findIndex(item => item.id === 'faulty');
      const originalStatfs = fake.io.statfsSync;
      const originalStat = fake.io.statSync;

      if (faultKind === 'statfs-null' || faultKind === 'statfs-undefined') {
        fake.io.statfsSync = jest.fn(target => {
          if (target === '/faulty') throw (faultKind === 'statfs-null' ? null : undefined);
          return originalStatfs(target);
        });
      } else if (faultKind === 'statfs-property') {
        let accesses = 0;
        Object.defineProperty(fake.io, 'statfsSync', {
          configurable: true,
          get() {
            if (accesses++ === faultyIndex) throw new Error('private statfs port fault');
            return originalStatfs;
          }
        });
      } else if (faultKind === 'metrics-property') {
        fake.io.statfsSync = jest.fn(target => target === '/faulty'
          ? { get bsize() { throw new Error('private metric property fault'); }, bavail: 50n, blocks: 1000n }
          : originalStatfs(target));
      } else if (faultKind === 'stat-property-final') {
        let accesses = 0;
        Object.defineProperty(fake.io, 'statSync', {
          configurable: true,
          get() {
            if (accesses++ === 2 + faultyIndex) throw new Error('private stat port fault');
            return originalStat;
          }
        });
      } else {
        let faultyStatsReads = 0;
        fake.io.statSync = jest.fn((target, ...args) => {
          const stats = originalStat(target, ...args);
          const shouldThrow = target === '/faulty' &&
            faultyStatsReads++ === (faultKind === 'directory-property-initial' ? 0 : 1);
          if (!shouldThrow) return stats;
          return {
            dev: stats.dev,
            ino: stats.ino,
            get isDirectory() { throw new Error('private Stats.isDirectory property fault'); }
          };
        });
      }

      const result = assess(allocations, fake.io);
      expect(result.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
      expect(result.members).toHaveLength(2);
      expect(result.members.map(member => member.id)).toEqual(['faulty', 'healthy']);
      expect(result.members.find(member => member.id === 'healthy').status).toBe(CAPACITY_STATUS.INSUFFICIENT);
      expect(result.members.find(member => member.id === 'faulty').status).toBe(CAPACITY_STATUS.UNKNOWN);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });

  test.each([
    ['EACCES', TARGET_STATE.PERMISSION_DENIED],
    ['EPERM', TARGET_STATE.PERMISSION_DENIED],
    ['ENOTDIR', TARGET_STATE.NOT_A_DIRECTORY],
    ['ELOOP', TARGET_STATE.SYMLINK_FAULT]
  ])('does not fall back to a healthy ancestor after %s', (code, targetState) => {
    const fake = makeCapacityFs({
      '/parent': directory({ dev: 1n, ino: 1n, available: 0n }),
      '/parent/target': directory({ lstatError: code, dev: 1n, ino: 2n, available: 0n })
    });
    const result = assess([
      { id: 'faulted', targetPath: '/parent/target', phases: { write: exact('10') } }
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.UNKNOWN);
    expect(result.members[0]).toMatchObject({ target_state: targetState, available_bytes: null });
    expect(fake.statfsPaths).toEqual([]);
  });

  test('does not treat a broken symlink, invalid directory identity, or statfs fault as healthy', () => {
    const broken = makeCapacityFs({
      '/parent': directory({ dev: 1n, ino: 1n, available: 0n }),
      '/parent/link': directory({ symlink: true, statError: 'ENOENT', available: 0n })
    });
    const brokenResult = assess([
      { id: 'broken', targetPath: '/parent/link', phases: { write: exact('10') } }
    ], broken.io);
    expect(brokenResult.members[0].target_state).toBe(TARGET_STATE.SYMLINK_FAULT);
    expect(broken.statfsPaths).toEqual([]);

    const invalidIdentity = makeCapacityFs({
      '/invalid-identity': directory({ dev: Number.MAX_SAFE_INTEGER + 1, ino: -1n, available: 0n })
    });
    const invalidResult = assess([
      { id: 'invalid-identity', targetPath: '/invalid-identity', phases: { write: exact('10') } }
    ], invalidIdentity.io);
    expect(invalidIdentity.statfsPaths).toEqual(['/invalid-identity']);
    expect(invalidResult.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(invalidResult.members[0].filesystem_identity).toBe('unverified');

    const statfsFault = makeCapacityFs({
      '/statfs-fault': directory({ dev: 1n, ino: 1n, statfsError: 'EACCES' })
    });
    const statfsResult = assess([
      { id: 'statfs-fault', targetPath: '/statfs-fault', phases: { write: exact('10') } }
    ], statfsFault.io);
    expect(statfsResult.members[0]).toMatchObject({ status: CAPACITY_STATUS.UNKNOWN, target_state: TARGET_STATE.PERMISSION_DENIED });
    expect(statfsFault.statfsPaths).toEqual(['/statfs-fault']);
  });

  test('keeps every malformed demand class unknown or advisory without manufacturing proof', () => {
    const ids = ['null-demand', 'bad-minimum', 'estimate-fallback', 'estimate', 'bad-estimate', 'unknown-kind', 'negative-bigint'];
    const fake = makeCapacityFs(Object.fromEntries(ids.map((id, index) => [
      `/${id}`, directory({ dev: BigInt(index + 1), ino: 1n, available: 50n })
    ])));
    const result = assess([
      { id: 'null-demand', targetPath: '/null-demand', phases: { write: null } },
      { id: 'bad-minimum', targetPath: '/bad-minimum', phases: { write: lowerBound('-1') } },
      { id: 'estimate-fallback', targetPath: '/estimate-fallback', phases: { write: lowerBound('invalid', '9') } },
      { id: 'estimate', targetPath: '/estimate', phases: { write: { kind: 'estimate', bytes: '10' } } },
      { id: 'bad-estimate', targetPath: '/bad-estimate', phases: { write: { kind: 'estimate', bytes: '-1' } } },
      { id: 'unknown-kind', targetPath: '/unknown-kind', phases: { write: { kind: 'other', bytes: '999' } } },
      { id: 'negative-bigint', targetPath: '/negative-bigint', phases: { write: exact(-1n) } }
    ], fake.io);
    expect(result.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.members.find(member => member.id === 'null-demand').phase_demands[0].kind).toBe('unknown');
    expect(result.members.find(member => member.id === 'bad-minimum').phase_demands[0].kind).toBe('unknown');
    expect(result.members.find(member => member.id === 'estimate-fallback').phase_demands[0]).toMatchObject({
      kind: 'estimate', minimum_bytes: null, estimate_bytes: '9'
    });
    expect(result.members.find(member => member.id === 'estimate').phase_demands[0].kind).toBe('estimate');
    expect(result.members.find(member => member.id === 'bad-estimate').phase_demands[0].kind).toBe('unknown');
    expect(result.members.find(member => member.id === 'unknown-kind').phase_demands[0].kind).toBe('unknown');
    expect(result.members.find(member => member.id === 'negative-bigint').phase_demands[0].kind).toBe('unknown');
  });

  test('invalid phase IDs and target paths cannot contribute proof', () => {
    const fake = makeCapacityFs({
      '/phase': directory({ dev: 1n, ino: 1n, available: 0n })
    });
    const result = assess([
      { id: 'bad-phase', targetPath: '/phase', phases: { '../private': exact('100') } },
      { id: 'blank-path', targetPath: '   ', phases: { write: exact('100') } },
      { id: 'missing-target', targetPath: '/missing/target', phases: { write: exact('100') } }
    ], fake.io);
    expect(result.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.members.find(member => member.id === 'bad-phase').phase_demands[0].phase).toBeNull();
    expect(result.members.find(member => member.id === 'blank-path')).toMatchObject({
      measurement_state: 'unavailable',
      reason_code: 'invalid_target_path'
    });
    expect(result.members.find(member => member.id === 'missing-target')).toMatchObject({
      target_state: TARGET_STATE.MISSING_TARGET,
      reason_code: 'target_missing'
    });
  });

  test('handles invalid phase records and throwing input access without exposing or throwing errors', () => {
    const fake = makeCapacityFs({ '/input': directory({ dev: 1n, ino: 1n, available: 50n }) });
    const throwingKeys = new Proxy({}, { ownKeys: () => { throw new Error('secret keys fault'); } });
    const throwingDemand = new Proxy({}, { get: () => { throw new Error('secret demand fault'); } });
    const throwingId = {
      get id() { throw new Error('secret id fault'); },
      targetPath: '/input',
      phases: { write: exact('1') }
    };
    const throwingPhases = {
      id: 'phases-getter',
      targetPath: '/input',
      get phases() { throw new Error('secret phases fault'); }
    };
    const result = assess([
      { id: 'null-phases', targetPath: '/input', phases: null },
      { id: 'array-phases', targetPath: '/input', phases: [] },
      { id: 'throwing-keys', targetPath: '/input', phases: throwingKeys },
      { id: 'throwing-demand', targetPath: '/input', phases: { write: throwingDemand } },
      throwingId,
      throwingPhases
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(result.members.filter(member => member.id === null)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('secret');
    const throwingOptions = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('options fault'); } });
    expect(() => assessFutureAllocations([], throwingOptions)).not.toThrow();
    const throwingAllocations = new Proxy([], { get: (target, key) => {
      if (key === 'map') throw new Error('allocation enumeration fault');
      return Reflect.get(target, key);
    } });
    expect(assessFutureAllocations(throwingAllocations).status).toBe(CAPACITY_STATUS.UNKNOWN);
  });

  test('handles absent, throwing, non-directory, or malformed stat identity without blocking', () => {
    const validLstat = () => ({ isSymbolicLink: () => false, isDirectory: () => true });
    const metrics = () => ({ bsize: 1n, bavail: 0n, blocks: 100n });
    const errorCodeFault = new Error('private error code getter');
    Object.defineProperty(errorCodeFault, 'code', { get: () => { throw new Error('private code property fault'); } });
    const variants = [
      { lstatSync: validLstat, statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => ({ isDirectory: () => { throw new Error('private'); } }), statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => ({ isDirectory: () => false, dev: 1n, ino: 1n }), statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => { throw Object.assign(new Error('private'), { code: 'ENOTDIR' }); }, statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => ({ isDirectory: () => true, get dev() { throw new Error('private'); }, ino: 1n }), statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => ({ isDirectory: () => true, dev: 'not-decimal', ino: {} }), statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => ({ isDirectory: () => true, dev: -1, ino: 6 }), statfsSync: metrics },
      { lstatSync: validLstat, statSync: () => { throw errorCodeFault; }, statfsSync: metrics }
    ];
    for (const [index, io] of variants.entries()) {
      const result = assess([
        { id: `identity-${index}`, targetPath: '/identity', phases: { write: exact('1') } }
      ], io);
      expect(result.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
      expect(result.members[0].filesystem_identity).toBe('unverified');
    }
  });

  test('contains injected path failures during both initial resolution and final re-verification', () => {
    const failingPath = { dirname: () => { throw new Error('private path fault'); } };
    const initiallyMissing = makeCapacityFs({});
    const initialResult = assess([
      { id: 'missing', targetPath: '/missing/target', phases: { write: exact('1') } }
    ], initiallyMissing.io, { path: failingPath });
    expect(initialResult.status).toBe(CAPACITY_STATUS.UNKNOWN);
    expect(initiallyMissing.statfsPaths).toEqual([]);

    let targetLstatCount = 0;
    const reverifyFs = {
      lstatSync: target => {
        if (target === '/root' && targetLstatCount++ === 0) {
          return { isSymbolicLink: () => false, isDirectory: () => true };
        }
        const error = Object.assign(new Error('private path changed'), { code: 'ENOENT' });
        throw error;
      },
      statSync: () => ({ dev: 1n, ino: 1n, isDirectory: () => true }),
      statfsSync: () => ({ bsize: 1n, bavail: 50n, blocks: 100n })
    };
    const reverified = assess([
      { id: 'changed', targetPath: '/root', phases: { write: exact('10') } }
    ], reverifyFs, { path: failingPath });
    expect(reverified.status).toBe(CAPACITY_STATUS.UNKNOWN);
    expect(reverified.members[0]).toMatchObject({ measurement_state: 'changed', available_bytes: null });
  });

  test.each([false, true])('keeps provisional members out of blocking sums (reverse=%s) but preserves a ready shortage', reverse => {
    const fake = makeCapacityFs({
      '/ready': directory({ dev: 4n, ino: 1n, available: 50n }),
      '/parent': directory({ dev: 4n, ino: 2n, available: 50n })
    });
    const ready = { id: 'ready', targetPath: '/ready', phases: { write: exact('30') } };
    const provisional = { id: 'provisional', targetPath: '/parent/new-target', phases: { write: exact('30') } };
    const allocations = reverse ? [provisional, ready] : [ready, provisional];
    const result = assess(allocations, fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(result.pools[0]).toMatchObject({ peak_minimum_bytes: '30', provisional_members_excluded: true });
    expect(result.members.find(member => member.id === 'provisional')).toMatchObject({
      provisional: true,
      status: CAPACITY_STATUS.ADVISORY
    });

    ready.phases.write = exact('60');
    const shortage = assess(reverse ? [provisional, ready] : [ready, provisional], fake.io);
    expect(shortage.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(shortage.members.find(member => member.id === 'ready').status).toBe(CAPACITY_STATUS.INSUFFICIENT);
  });

  test('invalid and duplicate IDs cannot form synthetic pools or erase valid independent evidence', () => {
    const fake = makeCapacityFs({
      '/invalid': directory({ dev: 5n, ino: 1n, available: 50n }),
      '/valid': directory({ dev: 5n, ino: 2n, available: 50n }),
      '/duplicate-a': directory({ dev: 8n, ino: 1n, available: 50n }),
      '/duplicate-b': directory({ dev: 8n, ino: 2n, available: 50n })
    });
    const result = assess([
      { id: '/secret/path', targetPath: '/invalid', phases: { write: exact('100') } },
      { id: 'valid', targetPath: '/valid', phases: { write: exact('30') } },
      { id: 'repeat', targetPath: '/duplicate-a', phases: { write: exact('30') } },
      { id: 'repeat', targetPath: '/duplicate-b', phases: { write: exact('30') } }
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(result.pools.map(pool => pool.members)).toEqual([['valid']]);
    expect(result.members.filter(member => member.id === null)).toHaveLength(3);
    expect(JSON.stringify(result)).not.toContain('/secret/path');
    expect(JSON.stringify(result)).not.toContain('/invalid');
  });

  test('unknown device identity is never pooled and cannot prove a shortage', () => {
    const fake = makeCapacityFs({
      '/unknown-device': directory({ dev: Number.MAX_SAFE_INTEGER + 1, ino: 1n, available: 0n }),
      '/known-device': directory({ dev: 2n, ino: 2n, available: 50n })
    });
    const result = assess([
      { id: 'unknown-device', targetPath: '/unknown-device', phases: { write: exact('10') } },
      { id: 'known-device', targetPath: '/known-device', phases: { write: exact('20') } }
    ], fake.io);
    expect(result.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.pools).toHaveLength(1);
    expect(result.pools[0].members).toEqual(['known-device']);
    expect(result.members.find(member => member.id === 'unknown-device').pool_id).toBeNull();
  });

  test('divergent same-device readings are advisory while an independent shortage remains blocking', () => {
    const fake = makeCapacityFs({
      '/lower-reading': directory({ dev: 6n, ino: 1n, available: 50n }),
      '/higher-reading': directory({ dev: 6n, ino: 2n, available: 100n })
    });
    const inputs = [
      { id: 'lower-reading', targetPath: '/lower-reading', phases: { write: exact('20') } },
      { id: 'higher-reading', targetPath: '/higher-reading', phases: { write: exact('40') } }
    ];
    const advisory = assess(inputs, fake.io);
    expect(advisory.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(advisory.pools[0]).toMatchObject({
      status: CAPACITY_STATUS.ADVISORY,
      capacity_readings: 'divergent',
      available_bytes: null
    });

    inputs[0].phases.write = exact('60');
    const shortage = assess(inputs, fake.io);
    expect(shortage.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(shortage.pools[0].status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(shortage.members.find(member => member.id === 'lower-reading').status).toBe(CAPACITY_STATUS.INSUFFICIENT);
  });

  test.each(['dev', 'ino', 'directory'])('invalidates a stale sample when its own %s changes while another root is sampled', field => {
    let mutateDirectory = true;
    const fake = makeCapacityFs({
      '/a': directory({ dev: 7n, ino: 11n, available: 50n }),
      '/b': directory({ dev: 7n, ino: 12n, available: 50n })
    }, {
      onStatfs: target => {
        if (target !== '/b') return;
        if (field === 'directory') {
          if (mutateDirectory) {
            fake.entries.get('/a').directory = false;
            fake.entries.get('/a').dev = 8n;
            mutateDirectory = false;
          }
        }
        else fake.entries.get('/a')[field] = field === 'dev' ? 8n : 13n;
      }
    });
    const inputs = [
      { id: 'a', targetPath: '/a', phases: { write: exact('30') } },
      { id: 'b', targetPath: '/b', phases: { write: exact('30') } }
    ];
    const first = assess(inputs, fake.io);
    expect(first.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(first.members.find(member => member.id === 'a')).toMatchObject({
      measurement_state: 'changed',
      available_bytes: null,
      reason_code: 'observation_changed'
    });
    expect(fake.statfsPaths).toEqual(['/a', '/b']);

    if (field === 'directory') fake.entries.get('/a').directory = true;
    const second = assess(inputs, fake.io);
    expect(second.members.find(member => member.id === 'a').measurement_state).toBe('verified');
    if (field === 'ino') expect(second.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    else expect(second.status).toBe(CAPACITY_STATUS.SUFFICIENT);
  });

  test('invalidates a provisional ancestor when the target appears and remeasures it on retry', () => {
    const fake = makeCapacityFs({
      '/parent': directory({ dev: 10n, ino: 1n, available: 50n })
    }, {
      onStatfs: target => {
        if (target === '/parent') fake.entries.set('/parent/new-target', directory({ dev: 10n, ino: 2n, available: 50n }));
      }
    });
    const input = [{ id: 'destination', targetPath: '/parent/new-target', phases: { write: exact('60') } }];
    const changed = assess(input, fake.io);
    expect(changed.status).toBe(CAPACITY_STATUS.UNKNOWN);
    expect(changed.members[0]).toMatchObject({ measurement_state: 'changed', available_bytes: null });
    const retried = assess(input, fake.io);
    expect(retried.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(fake.statfsPaths).toEqual(['/parent', '/parent/new-target']);
  });

  test('invalidates a changing ancestor inode but accepts a fresh stable provisional observation as advisory', () => {
    const fake = makeCapacityFs({
      '/parent': directory({ dev: 10n, ino: 1n, available: 50n }),
      '/other': directory({ dev: 20n, ino: 2n, available: 50n })
    }, {
      onStatfs: target => {
        if (target === '/other') fake.entries.get('/parent').ino = 3n;
      }
    });
    const inputs = [
      { id: 'provisional', targetPath: '/parent/new-target', phases: { write: exact('60') } },
      { id: 'other', targetPath: '/other', phases: { write: exact('10') } }
    ];
    const first = assess(inputs, fake.io);
    expect(first.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(first.members.find(member => member.id === 'provisional').measurement_state).toBe('changed');
    const second = assess(inputs, fake.io);
    expect(second.members.find(member => member.id === 'provisional')).toMatchObject({
      measurement_state: 'verified',
      provisional: true,
      status: CAPACITY_STATUS.ADVISORY
    });
  });

  test.each([
    ['499', CAPACITY_STATUS.INSUFFICIENT],
    ['500', CAPACITY_STATUS.SUFFICIENT]
  ])('treats exact 500-byte demand against %s available bytes as the declared boundary', (available, status) => {
    const fake = makeCapacityFs({ '/exact': directory({ dev: 1n, ino: 1n, available: BigInt(available) }) });
    const result = assess([{ id: 'exact', targetPath: '/exact', phases: { write: exact('500') } }], fake.io);
    expect(result.status).toBe(status);
    expect(result.members[0].minimum_bytes).toBe('500');
  });

  test('uses lossless BigInt arithmetic beyond Number.MAX_SAFE_INTEGER', () => {
    const required = '9007199254740993123456789';
    const available = 9007199254740993123456788n;
    const fake = makeCapacityFs({ '/large': directory({ dev: 1n, ino: 1n, available }) });
    const result = assess([{ id: 'large', targetPath: '/large', phases: { write: exact(required) } }], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(result.members[0].minimum_bytes).toBe(required);
  });

  test('keeps a valid lower bound while treating its estimate as advisory', () => {
    const fake = makeCapacityFs({ '/estimated': directory({ dev: 1n, ino: 1n, available: 500n }) });
    const result = assess([
      { id: 'estimated', targetPath: '/estimated', phases: { write: lowerBound('1', '1000') } }
    ], fake.io);
    expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(result.members[0].phase_demands[0]).toMatchObject({
      kind: 'lower_bound', minimum_bytes: '1', estimate_bytes: '1000', demand_complete: false
    });
    expect(result.status).not.toBe(CAPACITY_STATUS.SUFFICIENT);

    const invalidEstimate = assess([
      { id: 'estimated', targetPath: '/estimated', phases: { write: lowerBound('600', 'bad') } }
    ], fake.io);
    expect(invalidEstimate.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(invalidEstimate.members[0].minimum_bytes).toBe('600');

    const throwingEstimate = {
      kind: 'lower_bound',
      bytes: '600',
      get estimate_bytes() { throw new Error('private estimate fault'); }
    };
    const getterFailure = assess([
      { id: 'estimated', targetPath: '/estimated', phases: { write: throwingEstimate } }
    ], fake.io);
    expect(getterFailure.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(getterFailure.members[0].phase_demands[0]).toMatchObject({
      kind: 'lower_bound', minimum_bytes: '600', estimate_bytes: null
    });
    expect(JSON.stringify(getterFailure)).not.toContain('private estimate fault');

    const malformedPhase = {
      kind: 'lower_bound',
      get bytes() { throw new Error('private minimum fault'); }
    };
    const mixedPhases = assess([
      { id: 'estimated', targetPath: '/estimated', phases: { known: lowerBound('600'), malformed: malformedPhase } }
    ], fake.io);
    expect(mixedPhases.status).toBe(CAPACITY_STATUS.INSUFFICIENT);
    expect(mixedPhases.members[0].minimum_bytes).toBe('600');
    expect(mixedPhases.members[0].phase_demands.find(item => item.phase === 'malformed').kind).toBe('unknown');
  });

  test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '-1', '1.5', 'not-bytes', null, undefined])(
    'does not use malformed or unsafe exact byte input %s as proof', bytes => {
      const fake = makeCapacityFs({ '/invalid-bytes': directory({ dev: 1n, ino: 1n, available: 0n }) });
      const result = assess([
        { id: 'invalid-bytes', targetPath: '/invalid-bytes', phases: { write: exact(bytes) } }
      ], fake.io);
      expect(result.status).not.toBe(CAPACITY_STATUS.INSUFFICIENT);
      expect(result.status).not.toBe(CAPACITY_STATUS.SUFFICIENT);
      expect(result.members[0].phase_demands[0].kind).toBe('unknown');
    }
  );

  test.each([
    [() => 0, PROCESS_IDENTITY.ROOT],
    [() => -1, PROCESS_IDENTITY.UNVERIFIED]
  ])('keeps %s process identity advisory independently from verified filesystem identity', (effectiveUid, identity) => {
    const fake = makeCapacityFs({ '/rooted': directory({ dev: 1n, ino: 1n, available: 0n }) });
    const result = assess([
      { id: 'rooted', targetPath: '/rooted', phases: { write: exact('10') } }
    ], fake.io, { effectiveUid });
    expect(result.status).toBe(CAPACITY_STATUS.ADVISORY);
    expect(result.process_identity).toBe(identity);
    expect(result.members[0]).toMatchObject({
      process_identity: identity,
      filesystem_identity: 'verified_directory',
      filesystem_grouping: 'unpooled'
    });
    expect(result.pools).toEqual([]);
  });

  test('returns redacted JSON without paths, raw errors, or BigInts and never throws on malformed calls', () => {
    const fake = makeCapacityFs({
      '/private/secret-target': directory({ dev: 1n, ino: 1n, available: 0n, statfsError: 'ENOSPC' })
    });
    const result = assess([
      { id: 'safe-id', targetPath: '/private/secret-target', phases: { write: exact('10') } }
    ], fake.io);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('/private/secret-target');
    expect(serialized).not.toContain('private fault');
    expect(serialized).not.toContain('BigInt');
    expect(result.members[0].target_state).toBe(TARGET_STATE.UNSUPPORTED);
    expect(() => assessFutureAllocations(null, { fs: null, path: null, clock: () => { throw new Error('secret'); } })).not.toThrow();
    expect(assessFutureAllocations(null).status).toBe(CAPACITY_STATUS.UNKNOWN);
  });
});
