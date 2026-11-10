'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { assessResourceReadiness, assertSnapshotReadiness, acquireHeavyRunLease, assertHeavyRunAdmission,
  observeQuota, observeStorage } = require('../scripts/local-ci/resource-readiness');
const { createCandidateSnapshot } = require('../scripts/local-ci/candidate-snapshot');
const { runTier1Checks } = require('../scripts/local-ci/preflight');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

function observers({ freeBytes = 4 * 1024 ** 3, freeInodes = 100000, storage = 'solid-state', quota = 'within-limit', admission = 'clear' } = {}) {
  return {
    capacity: () => ({ disk: { freeBytes }, inodes: { freeInodes } }),
    storage: () => ({ status: storage === 'unknown' ? 'unavailable' : 'available', performanceClass: storage }),
    quota: () => ({ visibility: quota === 'unknown' ? 'unavailable' : 'available', status: quota }),
    admission: () => ({ status: admission })
  };
}

function encodedDevice(major, minor) {
  const maj = BigInt(major), min = BigInt(minor);
  return Number(((maj & 0xfffn) << 8n) | (min & 0xffn) | ((maj & 0xfffff000n) << 32n) | ((min & 0xffffff00n) << 12n));
}

function deviceFs(major, minor, sysfsPath = '/sys/devices/pci0000:00/block/sda/sda2') {
  const device = `${major}:${minor}`;
  return {
    statSync: () => ({ dev: encodedDevice(major, minor) }),
    realpathSync: file => file === `/sys/dev/block/${device}` ? sysfsPath : file,
    readFileSync: file => {
      if (file === '/proc/self/mountinfo') return `27 22 ${device} / / rw - ext4 /dev/fake rw\n`;
      if (file === path.join(sysfsPath, 'queue/rotational')) return '0\n';
      const error = new Error('not found'); error.code = 'ENOENT'; throw error;
    }
  };
}

describe('local-CI resource readiness', () => {
  it('keeps unavailable disk, inode, storage, quota, and ownership observations explicitly unknown', () => {
    const readiness = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: {
        capacity: () => ({ disk: { status: 'unavailable' }, inodes: { status: 'unavailable' } }),
        storage: () => ({ status: 'unavailable', performanceClass: 'unknown' }),
        quota: () => ({ visibility: 'unavailable', status: 'unknown' }),
        admission: () => ({ status: 'unknown' })
      } });
    expect(readiness).toMatchObject({ status: 'blocked',
      disk: { status: 'unavailable', freeBytes: null },
      inodes: { status: 'unavailable', freeInodes: null },
      storage: { status: 'unavailable', performanceClass: 'unknown' },
      quota: { visibility: 'unavailable', status: 'unknown' },
      admission: { status: 'unknown' } });
  });

  it.each([
    ['blocks', { freeBytes: 512 * 1024 ** 2 - 1 }, { disk: { status: 'insufficient' } }],
    ['inodes', { freeInodes: 0 }, { inodes: { status: 'insufficient' } }]
  ])('marks insufficient known %s capacity as blocked', (_label, capacity, expected) => {
    const readiness = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers(capacity) });
    expect(readiness.status).toBe('blocked');
    expect(readiness).toMatchObject(expected);
  });

  it('reports rotational storage and unverified quota without claiming SSD or unlimited quota', () => {
    const rotational = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers({ storage: 'rotational', quota: 'configured-unverified' }) });
    expect(rotational).toMatchObject({ status: 'conditional',
      storage: { status: 'available', performanceClass: 'rotational' },
      quota: { visibility: 'available', status: 'configured-unverified' } });

    const unknownStorage = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers({ storage: 'unknown', quota: 'unknown' }) });
    expect(unknownStorage).toMatchObject({ status: 'conditional',
      storage: { status: 'unavailable', performanceClass: 'unknown' },
      quota: { visibility: 'unavailable', status: 'unknown' } });
  });

  it.each([[8, 2], [259, 2], [8, 0x123456]])('decodes Linux device identity %i:%i for storage and quota observers', (major, minor) => {
    const io = deviceFs(major, minor);
    expect(observeStorage('/scratch', { fsImpl: io })).toMatchObject({ status: 'available', performanceClass: 'solid-state' });
    // The mount match is observable, but absence of quota options does not imply no quota.
    expect(observeQuota('/scratch', { fsImpl: io })).toEqual({ visibility: 'mount-options', status: 'unknown' });
  });

  it.each(['/sys/devices/virtual/block/loop0', '/sys/devices/block/dm-0', '/sys/devices/block/md0'])('does not qualify rotational=0 virtual or stacked device %s as SSD', sysfsPath => {
    const io = deviceFs(259, 2, sysfsPath);
    expect(observeStorage('/scratch', { fsImpl: io })).toMatchObject({ status: 'unavailable',
      performanceClass: 'unknown', basis: 'virtual-or-stacked-device' });
  });

  it('returns resource measurements from execution preflight before stages are admitted', () => {
    const report = runTier1Checks(['python'], { root: '/unused', resourceObservers: observers({ storage: 'solid-state', quota: 'unknown' }) });
    expect(report.resourceReadiness).toMatchObject({ status: 'conditional',
      disk: { status: 'sufficient' }, inodes: { status: 'sufficient' },
      storage: { performanceClass: 'solid-state' }, quota: { status: 'unknown' }, admission: { status: 'clear' } });
    expect(report.ok).toBe(true);
    expect(report.findings).toContainEqual(expect.objectContaining({ level: 'warn', stage: 'resources' }));
  });

  it('blocks expensive stages when scratch storage is unknown', () => {
    const report = runTier1Checks(['python'], { root: '/unused', resourceObservers: observers({ storage: 'unknown', quota: 'unknown' }) });
    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(expect.objectContaining({ level: 'error', stage: 'resources' }));
  });

  it.each(['active', 'unknown'])('refuses %s heavy-run ownership', ownership => {
    const readiness = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers({ admission: ownership }) });
    expect(readiness.status).toBe('blocked');
    expect(readiness.admission.status).toBe(ownership);
  });

  it('does not release a lease after its owner token changes', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-lease-'));
    const leasePath = path.join(parent, 'heavy-run');
    try {
      const release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
      const ownerPath = path.join(leasePath, 'owner.json');
      const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, token: '00000000-0000-0000-0000-000000000000' }), { mode: 0o600 });
      expect(release).toThrow('ownership changed');
      expect(fs.existsSync(leasePath)).toBe(true);
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it('refuses same-process lease borrowing while preserving the original owner', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-lease-nested-'));
    const leasePath = path.join(parent, 'heavy-run');
    try {
      const releaseOwner = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
      expect(() => acquireHeavyRunLease({ leasePath })).toThrow('blocks snapshot admission');
      expect(fs.existsSync(path.join(leasePath, 'owner.json'))).toBe(true);
      expect(() => assertHeavyRunAdmission({})).toThrow('unavailable or released');
      releaseOwner();
      expect(fs.existsSync(leasePath)).toBe(false);
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it('refuses release after the lease directory inode is replaced', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-lease-inode-'));
    const leasePath = path.join(parent, 'heavy-run');
    const displacedPath = path.join(parent, 'displaced-owner');
    try {
      const release = acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) });
      const ownerBytes = fs.readFileSync(path.join(leasePath, 'owner.json'));
      fs.renameSync(leasePath, displacedPath);
      fs.mkdirSync(leasePath, { mode: 0o700 });
      fs.writeFileSync(path.join(leasePath, 'owner.json'), ownerBytes, { mode: 0o600 });
      expect(() => release()).toThrow('ownership changed');
      expect(fs.existsSync(path.join(leasePath, 'owner.json'))).toBe(true);
      expect(fs.existsSync(path.join(displacedPath, 'owner.json'))).toBe(true);
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it.each([
    [{ status: 'available', performanceClass: 'rotational' }],
    [{ status: 'unavailable', performanceClass: 'unknown' }]
  ])('refuses snapshot admission on non-SSD or unknown storage %j', storage => {
    expect(() => assertSnapshotReadiness({ disk: { status: 'sufficient' }, inodes: { status: 'sufficient' },
      storage, quota: { status: 'unknown' }, admission: { status: 'clear' } }))
      .toThrow('not verified solid-state storage');
  });

  it('can admit pre-capture receipt inspection without SSD while keeping execution readiness strict', () => {
    const readiness = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers({ storage: 'unknown', quota: 'unknown' }) });
    expect(() => assertSnapshotReadiness(readiness, { requireSolidState: false })).not.toThrow();
    expect(() => assertSnapshotReadiness(readiness)).toThrow('not verified solid-state storage');

    const lowCapacity = assessResourceReadiness({ target: '/unused', requiredBytes: 0, requiredInodes: 1,
      observers: observers({ freeBytes: 1, storage: 'unknown' }) });
    expect(() => assertSnapshotReadiness(lowCapacity, { requireSolidState: false })).toThrow('--scratch-parent');
  });

  it('refuses malformed existing lease ownership without reclaiming or deleting it', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-lease-unknown-'));
    const leasePath = path.join(parent, 'heavy-run');
    fs.mkdirSync(leasePath, { mode: 0o700 });
    fs.writeFileSync(path.join(leasePath, 'foreign.json'), 'unknown owner', { mode: 0o600 });
    try {
      expect(() => acquireHeavyRunLease({ leasePath, admissionObserver: () => ({ status: 'clear' }) }))
        .toThrow('blocks snapshot admission');
      expect(fs.readdirSync(leasePath)).toEqual(['foreign.json']);
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  });

  it('refuses insufficient known inode capacity before making a candidate snapshot', () => {
    const scratch = snapshotFixtureDirectory();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-candidate-'));
    const dependencyRoot = path.join(cwd, 'prepared/node_modules');
    fs.mkdirSync(dependencyRoot, { recursive: true });
    fs.writeFileSync(path.join(dependencyRoot, 'module.js'), 'fixture');
    const candidate = { entries: [{ path: 'source.js', size: 7 }], sourceBytes: 7,
      dependencyRoot, accounting: { depBytes: 7 } };
    const mkdir = jest.spyOn(fs, 'mkdtempSync');
    const copy = jest.spyOn(fs, 'cpSync');
    try {
      expect(() => createCandidateSnapshot({ cwd, candidate, scratchParent: scratch.directory,
        leasePath: path.join(scratch.directory, 'lease'), resourceObservers: observers({ freeInodes: 1 }) }))
        .toThrow('insufficient inode capacity');
      expect(mkdir).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      expect(fs.readdirSync(scratch.directory)).toEqual([]);
    } finally {
      mkdir.mockRestore(); copy.mockRestore();
      fs.rmSync(cwd, { recursive: true, force: true });
      scratch.cleanup();
    }
  });

  it.each(['rotational', 'unknown'])('refuses full snapshot admission on %s storage before allocating', storage => {
    const scratch = snapshotFixtureDirectory();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-storage-candidate-'));
    const dependencyRoot = path.join(cwd, 'prepared/node_modules');
    fs.mkdirSync(dependencyRoot, { recursive: true });
    fs.writeFileSync(path.join(dependencyRoot, 'module.js'), 'fixture');
    const candidate = { entries: [{ path: 'source.js', size: 7 }], sourceBytes: 7,
      dependencyRoot, accounting: { depBytes: 7 } };
    try {
      expect(() => createCandidateSnapshot({ cwd, candidate, scratchParent: scratch.directory,
        resourceObservers: observers({ storage }) })).toThrow('not verified solid-state storage');
      expect(fs.readdirSync(scratch.directory)).toEqual([]);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
      scratch.cleanup();
    }
  });
});
