'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const capacity = require('../lib/backup-recovery/capacity');
const { materializeRestoration, runPreviewValidation } = require('../lib/backup-recovery/materialize');
const { readRestoreJobRecord, restoreJobPaths, readRestoreLock, restoreLockPath } = require('../lib/restore-jobs');
const { createOperationContext } = require('../lib/backup-recovery/resources');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { createMinimalCaptureFixture, privateDirectory } = require('./helpers/backup-recovery-minimal-fixture');
const { mutateStagedAppFile, mutateStagedMediaFile } = require('./helpers/backup-recovery-job-faults');

// Same deadline as the existing SQLite materialization integration suite.
jest.setTimeout(60000);
const roots = [];
afterEach(() => {
  capacity.inFlightLocks.clear();
  capacity.retainedLocks.clear();
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

async function scenario(prepare = () => {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'c08a-regression-'));
  fs.chmodSync(base, 0o700);
  roots.push(base);
  const fixture = await createMinimalCaptureFixture(base);
  fs.rmSync(fixture.installation.sourceDir, { recursive: true });
  prepare(fixture);
  const destinationRoot = privateDirectory(path.join(base, 'destination'));
  const restoreStagingDir = path.join(base, 'jobs');
  let nextOperation = 0;
  const op = () => createOperationContext({
    scratchParent: privateDirectory(path.join(base, `scratch-${nextOperation++}`)), limits: fixture.limits
  });
  const common = { point: fixture.point, extractedAppDir: fixture.appStagingDir,
    extractedMediaDir: fixture.mediaStagingDir, appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
    destinationRoot, restoreStagingDir, Database, limits: fixture.limits, effectiveUid: () => 10001,
    protectedPaths: { repositories: [path.join(base, 'repository')], scratch: [restoreStagingDir],
      caches: [], credentials: [] }, createApplyContext: createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database }) };
  const previewOp = op();
  const preview = await runPreviewValidation({ ...common, operationContext: previewOp });
  previewOp.cleanup();
  common.confirmationHash = preview.confirmationHash;
  common.jobId = crypto.randomUUID();
  const apply = async extra => {
    const operationContext = op();
    const { onOperation, ...options } = extra || {};
    onOperation?.(operationContext);
    try { return await materializeRestoration({ ...common, ...options, operationContext }); }
    finally { operationContext.cleanup(); }
  };
  return { common, apply, fixture };
}

function makeAdmissionState({ destination, staging, scratch } = {}) {
  const dirs = {
    '/destination': destination || { dev: 2n, ino: 2n, available: 100n },
    '/staging': staging || { dev: 1n, ino: 1n, available: 100n },
    ...(scratch ? { '/scratch': scratch } : {})
  };
  const missing = () => Object.assign(new Error('missing generated path'), { code: 'ENOENT' });
  const fsImpl = {
    lstatSync: target => {
      if (!dirs[target]) throw missing();
      return { isSymbolicLink: () => false, isDirectory: () => true };
    },
    statSync: target => {
      const dir = dirs[target];
      if (!dir) throw missing();
      return { dev: dir.dev, ino: dir.ino, size: 0, isDirectory: () => true };
    },
    statfsSync: target => {
      const dir = dirs[target];
      if (!dir) throw missing();
      return { bsize: 1n, bavail: dir.available, blocks: 1000n };
    }
  };
  return {
    state: {
      stagingDir: '/staging',
      destination: { path: '/destination' },
      ...(scratch ? { operationContext: { dir: '/scratch' }, continuityBytes: Buffer.alloc(30) } : {}),
      uploadPath: '/staging/upload',
      manifestBytes: Buffer.alloc(30),
      manifestResult: { manifest: { files: [] } },
      closure: { profileNodes: [], mediaFiles: [] },
      job: {},
      fsImpl
    },
    fsImpl
  };
}

test('real completed categories still require capacity for the absent bootstrap marker', async () => {
  const { common, apply } = await scenario();
  let rejectMarker = true, available = 1000000000n, markerOpens = 0;
  const io = Object.create(fs);
  io.statfsSync = () => ({ bsize: 1n, blocks: 2000000000n, bavail: available });
  io.openSync = (file, flags, ...rest) => {
    if (String(file).endsWith('/app-data-format.json') && (flags & fs.constants.O_CREAT)) {
      markerOpens++;
      if (rejectMarker) throw Object.assign(new Error('Generated marker disk-full fault'), { code: 'ENOSPC' });
    }
    return fs.openSync(file, flags, ...rest);
  };
  await expect(apply({ fsImpl: io })).rejects.toMatchObject({ code: 'ENOSPC' });
  const paths = restoreJobPaths(common.restoreStagingDir, common.jobId);
  const saved = readRestoreJobRecord(paths.recordPath);
  expect(Object.values(saved.categoryCheckpoints).every(item => item.phase === 'complete')).toBe(true);
  const lock = readRestoreLock(restoreLockPath(common.restoreStagingDir));
  const marker = path.join(common.destinationRoot, 'evergreen-installation-state/app-data-format.json');
  expect(fs.existsSync(marker)).toBe(false);
  rejectMarker = false;
  available = 0n;
  await expect(apply({ fsImpl: io })).rejects.toMatchObject({ code: 'RESTORE_DISK_FULL' });
  expect(markerOpens).toBe(1);
  expect(fs.existsSync(marker)).toBe(false);
  expect(readRestoreLock(restoreLockPath(common.restoreStagingDir))).toEqual(lock);
  available = 1000000000n;
  await expect(apply({ fsImpl: io })).resolves.toMatchObject({ job: { id: common.jobId, status: 'applied' } });
});

test('an actual notes atomic-write ENOSPC retains publication and same-job recovery', async () => {
  const { common, apply } = await scenario();
  let failPhoto = true;
  const io = Object.create(fs);
  io.openSync = (file, flags, ...rest) => {
    if (failPhoto && String(file).includes('/notes/') && String(file).includes('/photos/') &&
        String(file).includes('.tmp') && (flags & fs.constants.O_CREAT)) {
      throw Object.assign(new Error('Generated notes atomic-write disk-full fault'), { code: 'ENOSPC' });
    }
    return fs.openSync(file, flags, ...rest);
  };
  await expect(apply({ fsImpl: io })).rejects.toMatchObject({ code: 'RESTORE_DISK_FULL' });
  const recordPath = restoreJobPaths(common.restoreStagingDir, common.jobId).recordPath;
  const interrupted = readRestoreJobRecord(recordPath);
  expect(interrupted.dlaPublished).toBe(true);
  expect(interrupted.filesWritten.length).toBeGreaterThan(0);
  expect(interrupted.error.code).toBe('RESTORE_DISK_FULL');
  expect(readRestoreLock(restoreLockPath(common.restoreStagingDir)).jobId).toBe(common.jobId);
  const original = new Map(interrupted.filesWritten.map(relative => [relative,
    fs.readFileSync(path.join(common.destinationRoot, relative))]));
  failPhoto = false;
  await expect(apply({ fsImpl: io })).resolves.toMatchObject({ job: { status: 'applied' } });
  for (const [relative, bytes] of original) expect(fs.readFileSync(path.join(common.destinationRoot, relative))).toEqual(bytes);
});

test.each(['resident-profile-authority', 'timelapse'])('combined %s copy and cleanup failure retains the exact capacity lock for same-job recovery', async rootName => {
  const { common, apply, fixture } = await scenario();
  const sources = [...fixture.appInspection.nodes.filter(node => node.type === 'file')
    .map(node => path.join(fixture.appStagingDir, node.relativePath)),
  ...fixture.mediaInspection.nodes.filter(node => node.type === 'file')
    .map(node => path.join(fixture.mediaStagingDir, node.relativePath))];
  const sourceBytes = new Map(sources.map(file => [file, fs.readFileSync(file)]));
  const sentinelPath = path.join(path.dirname(common.destinationRoot), 'foreign-sentinel');
  const sentinelBytes = Buffer.from('unrelated sentinel\r\n\nmalformed retained bytes\n');
  fs.writeFileSync(sentinelPath, sentinelBytes, { mode: 0o600 });
  const primary = Object.assign(new Error('generated payload disk full'), { code: 'ENOSPC' });
  const cleanup = Object.assign(new Error('generated owned-partial cleanup failure'), { code: 'EACCES' });
  const lockPath = restoreLockPath(common.restoreStagingDir);
  const io = Object.create(fs);
  let partialPath, partialFd, expectedLock, writes = 0;
  io.openSync = (file, flags, ...rest) => {
    const fd = fs.openSync(file, flags, ...rest);
    if (String(file).startsWith(path.join(common.destinationRoot, rootName) + path.sep) &&
        String(file).endsWith('.partial') && (flags & fs.constants.O_CREAT)) {
      partialPath = file;
      partialFd = fd;
      expectedLock = readRestoreLock(lockPath);
    }
    return fd;
  };
  io.writeSync = (fd, buffer, offset, length, ...rest) => {
    if (fd === partialFd) {
      if (++writes === 1) return fs.writeSync(fd, buffer, offset, Math.min(4, length), ...rest);
      throw primary;
    }
    return fs.writeSync(fd, buffer, offset, length, ...rest);
  };
  io.closeSync = fd => {
    fs.closeSync(fd);
    if (fd === partialFd) partialFd = undefined;
  };
  io.unlinkSync = file => {
    if (file === partialPath) throw cleanup;
    return fs.unlinkSync(file);
  };
  const failure = await apply({ fsImpl: io }).catch(error => error);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.code).toBe('ENOSPC');
  expect(failure.cause).toBe(primary);
  expect(failure.errors).toEqual([primary, cleanup]);
  expect(capacity.isRestoreDiskFull(failure)).toBe(true);
  expect(writes).toBe(2);
  expect(expectedLock).toMatchObject({ jobId: common.jobId });
  expect(readRestoreLock(lockPath)).toEqual(expectedLock);
  const recordPath = restoreJobPaths(common.restoreStagingDir, common.jobId).recordPath;
  const interrupted = readRestoreJobRecord(recordPath);
  expect(interrupted.status).toBe('interrupted');
  expect(interrupted.error.code).toBe('ENOSPC');
  expect(interrupted.categoryCopyInProgress).toMatchObject({ size: expect.any(Number) });
  expect(fs.statSync(partialPath).size).toBe(4);
  for (const [file, bytes] of sourceBytes) expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBytes);
  await expect(apply()).resolves.toMatchObject({ job: { id: common.jobId, status: 'applied' } });
  expect(readRestoreLock(lockPath)).toBeNull();
  expect(fs.existsSync(partialPath)).toBe(false);
  for (const [file, bytes] of sourceBytes) expect(fs.readFileSync(file)).toEqual(bytes);
  expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBytes);
});

test('retained token mismatch refuses adoption even when the operation token is unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c08a-token-'));
  roots.push(root);
  const lockPath = path.join(root, 'restore.lock'), jobId = crypto.randomUUID();
  const held = capacity.acquireManagedLock({ lockPath, jobId });
  capacity.releaseManagedLock({ lockPath, jobId, token: held.token, operationToken: held.operationToken,
    hasPrimaryError: true, primaryError: { code: 'RESTORE_DISK_FULL' } });
  const foreign = { ...held, token: 'f'.repeat(48) };
  fs.writeFileSync(lockPath, JSON.stringify(foreign));
  expect(() => capacity.acquireManagedLock({ lockPath, jobId })).toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED' }));
  expect(readRestoreLock(lockPath)).toEqual(foreign);
});

test('lock replacement before retention is preserved, never registered as our retry authority', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c08a-retain-'));
  roots.push(root);
  const lockPath = path.join(root, 'restore.lock'), jobId = crypto.randomUUID();
  const held = capacity.acquireManagedLock({ lockPath, jobId });
  fs.writeFileSync(lockPath, JSON.stringify({ ...held, token: 'foreign' }));
  expect(() => capacity.releaseManagedLock({ lockPath, jobId, token: held.token, operationToken: held.operationToken,
    hasPrimaryError: true, primaryError: { code: 'ENOSPC' } })).toThrow(expect.objectContaining({ code: 'RESTORE_LOCKED' }));
  expect(capacity.retainedLocks.size).toBe(0);
});

test.each([NaN, -1, Number.MAX_SAFE_INTEGER + 1, 'device', null])('invalid device %s is not replaced by an ancestor identity', dev => {
  const io = { statSync: jest.fn(() => ({ dev })) };
  expect(capacity.resolveDeviceIdentity('/known/root', { fsImpl: io })).toBeNull();
  expect(io.statSync).toHaveBeenCalledTimes(1);
});

test('continuity scratch is checked independently and combined with staging using restore phase priority', () => {
  const io = {
    lstatSync: target => {
      if (['/destination', '/staging', '/scratch'].includes(target) || target.includes('recovery-evidence') ||
          target.endsWith('app-data-format.json')) return { isDirectory: () => true, isSymbolicLink: () => false };
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    statSync: target => ({
      dev: target === '/destination' ? 2n : 1n,
      ino: target === '/destination' ? 2n : (target === '/staging' ? 1n : 3n),
      size: 30,
      isDirectory: () => ['/destination', '/staging', '/scratch'].includes(target)
    }),
    statfsSync: jest.fn(target => ({ bsize: 1n, blocks: 1000n, bavail: target === '/destination' ? 100n : 50n }))
  };
  const state = { stagingDir: '/staging', destination: { path: '/destination' }, operationContext: { dir: '/scratch' },
    extractedAppDir: '/app', uploadPath: '/staging/upload', manifestBytes: Buffer.alloc(30),
    manifestResult: { manifest: { files: [] } }, job: {}, closure: { profileNodes: [], mediaFiles: [] }, fsImpl: io };
  // Staged upload and continuity archive each fit 50, but their concurrent sum does not.
  expect(() => capacity.assertPreUploadCapacity(state, { effectiveUid: () => 1000 }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_DISK_FULL', phase: 'upload', required_bytes: '60' }));
  // The upload is now allocated. It must not be charged again; only scratch's 30 remain.
  capacity.assertPostUploadCapacity(state, { effectiveUid: () => 1000 });
  io.statfsSync.mockImplementation(target => ({ bsize: 1n, blocks: 1000n, bavail: target === '/scratch' ? 0n : 100n }));
  expect(() => capacity.assertPostUploadCapacity(state, { effectiveUid: () => 1000 }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_DISK_FULL', phase: 'scratch', required_bytes: '30' }));
});

test('destination shared-pool proof wins over its smaller independent member minimum', () => {
  const { state } = makeAdmissionState({
    destination: { dev: 1n, ino: 2n, available: 20n },
    staging: { dev: 1n, ino: 1n, available: 20n }
  });
  expect(() => capacity.assertPreUploadCapacity(state, { effectiveUid: () => 1000 }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_DISK_FULL', phase: 'destination', required_bytes: '61' }));
});

test('independent destination refusal outranks a separate upload-and-scratch pool refusal', () => {
  const { state } = makeAdmissionState({
    destination: { dev: 2n, ino: 2n, available: 30n },
    staging: { dev: 1n, ino: 1n, available: 50n },
    scratch: { dev: 1n, ino: 3n, available: 50n }
  });
  expect(() => capacity.assertPreUploadCapacity(state, { effectiveUid: () => 1000 }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_DISK_FULL', phase: 'destination', required_bytes: '31' }));
});

test('divergent shared readings do not erase an independently insufficient upload allocation', () => {
  const { state } = makeAdmissionState({
    destination: { dev: 1n, ino: 2n, available: 100n },
    staging: { dev: 1n, ino: 1n, available: 10n }
  });
  expect(() => capacity.assertPreUploadCapacity(state, { effectiveUid: () => 1000 }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_DISK_FULL', phase: 'upload', required_bytes: '30' }));
});

test('recorded partial allocations do not become full new output demand', () => {
  const io = { lstatSync: () => ({ isDirectory: () => true }) };
  const state = { destination: { path: '/dest' }, fsImpl: io, job: {
    categoryCheckpoints: { notes: { phase: 'complete' } },
    categoryCopyInProgress: { key: 'profile:terra/resident.json' }
  }, closure: { profileNodes: [{ relativePath: 'resident-profile-authority/terra/resident.json', size: 10000 }], mediaFiles: [] } };
  expect(capacity.calculateFutureDestinationDemand(state)).toMatchObject({ provenMinBytes: 0n, estimateBytes: 10000n, kind: 'plan_metadata' });
  state.job.categoryCopyInProgress.key = 'timelapse:frame.jpg';
  state.closure.profileNodes = [];
  state.closure.mediaFiles = [{ relativePath: 'timelapse/frame.jpg', size: 12000 }];
  expect(capacity.calculateFutureDestinationDemand(state)).toMatchObject({ provenMinBytes: 0n, estimateBytes: 12000n });
});

test('unknown filesystem identity never invents a shared pool', () => {
  const io = {
    statSync: () => { throw Object.assign(new Error('Unknown device'), { code: 'EACCES' }); },
    lstatSync: target => {
      if (target === '/staging/upload') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isDirectory: () => true, isSymbolicLink: () => false };
    },
    statfsSync: jest.fn(() => ({ bsize: 1n, blocks: 1000n, bavail: 50n }))
  };
  capacity.assertPreUploadCapacity({ stagingDir: '/staging', destination: { path: '/destination' },
    uploadPath: '/staging/upload', manifestBytes: Buffer.alloc(40), manifestResult: { manifest: { files: [] } },
    closure: { profileNodes: [{ relativePath: 'resident-profile-authority/terra/resident.json', size: 40 }], mediaFiles: [] },
    job: {}, fsImpl: io }, { effectiveUid: () => 1000 });
  expect(io.statfsSync.mock.calls.map(([target]) => target).sort()).toEqual(['/destination', '/staging']);
});

test('continuity scratch and later media are separate peaks, not concurrent allocation', async () => {
  // All three roots share a device here, so the persistent upload is also in
  // the budget: 28 MiB admits the real peak, not the false sum above 32 MiB.
  const mib = 1024 * 1024, budget = 28n * BigInt(mib);
  const { common, apply } = await scenario(fixture => {
    const relative = 'keeper-continuity/events.json';
    const original = fs.readFileSync(path.join(fixture.appStagingDir, relative));
    Object.assign(fixture, mutateStagedAppFile(fixture, relative, Buffer.concat([Buffer.alloc(8 * mib, 0x20), original])));
    const media = fixture.mediaInspection.nodes.find(node => node.type === 'file');
    const bytes = Buffer.alloc(8 * mib);
    bytes.set([0xff, 0xd8, 0xff]);
    Object.assign(fixture, mutateStagedMediaFile(fixture, media.relativePath, bytes));
  });
  let currentScratch, mediaWrites = 0;
  const continuityStatesAtMediaWrite = [];
  const io = Object.create(fs);
  io.statfsSync = () => ({ bsize: 1n, blocks: 1024n * BigInt(mib), bavail: budget });
  io.openSync = (target, flags, ...rest) => {
    if (String(target).startsWith(path.join(common.destinationRoot, 'timelapse/')) && (flags & fs.constants.O_CREAT)) {
      mediaWrites++;
      continuityStatesAtMediaWrite.push(fs.existsSync(path.join(currentScratch, `restore-job-${common.jobId}-continuity.zip`)));
    }
    return fs.openSync(target, flags, ...rest);
  };
  await expect(apply({ fsImpl: io, onOperation: operation => { currentScratch = operation.dir; } }))
    .resolves.toMatchObject({ job: { status: 'applied' } });
  expect(mediaWrites).toBeGreaterThan(0);
  expect(continuityStatesAtMediaWrite).toEqual(Array(mediaWrites).fill(false));
  function bytesAt(directory) {
    return fs.readdirSync(directory).reduce((sum, name) => {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      return sum + (stat.isDirectory() ? bytesAt(file) : BigInt(stat.size));
    }, 0n);
  }
  expect(bytesAt(common.destinationRoot) + bytesAt(common.restoreStagingDir)).toBeLessThan(budget);
});
