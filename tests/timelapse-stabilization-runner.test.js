'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  computeWorstPngBytes,
  frameStatIdentity,
  mapPublicReason,
  createIsolationError,
  createSpaceError,
  validateAdmission,
  validateProgress,
  validateOutput,
  validateComplete,
  getSafeUnsafeMessage
} = require('../lib/timelapse-stabilization-protocol');
const {
  createTimelapseStabilizationRunner,
  verifyAndPinStagedSource,
  createEncodingPhotosVerifier,
  executeStabilization
} = require('../lib/timelapse-stabilization-runner');

const {
  createMockChild,
  createTestStagedLease,
  runParameterizedProtocolTests,
  runOutputAndSpaceTests,
  registerProtocolTests,
  createMinimalPng,
  sha256Hex
} = require('./helpers/timelapse-stabilization-test-helpers');

const tick = () => new Promise(resolve => setImmediate(resolve));

registerProtocolTests(describe, test, expect, {
  computeWorstPngBytes,
  frameStatIdentity,
  mapPublicReason,
  createIsolationError,
  createSpaceError,
  validateAdmission,
  validateProgress,
  validateOutput,
  validateComplete,
  getSafeUnsafeMessage
});

describe('verifyAndPinStagedSource and createEncodingPhotosVerifier', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('verifyAndPinStagedSource validates lease invariants', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;

    await expect(verifyAndPinStagedSource(null, { fs, path, currentUid }))
      .rejects.toThrow('Invalid staged lease');
    await expect(verifyAndPinStagedSource({ directory: 'relative', photos: [] }, { fs, path, currentUid }))
      .rejects.toThrow('Invalid staged lease directory');
    await expect(verifyAndPinStagedSource({ directory: tmpRoot, photos: 'not-array' }, { fs, path, currentUid }))
      .rejects.toThrow('Invalid staged lease photos');

    // Missing directory
    await expect(verifyAndPinStagedSource({ directory: path.join(tmpRoot, 'missing'), photos: [] }, { fs, path, currentUid }))
      .rejects.toThrow('Cannot open staged lease directory');

    const { stagedLease, stagingDir, photos } = createTestStagedLease(tmpRoot, { frameCount: 2 });

    // Directory mode not 0700
    fs.chmodSync(stagingDir, 0o755);
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Staged lease directory mode must be 0700');
    fs.chmodSync(stagingDir, 0o700);

    // Directory owner mismatch
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid: (currentUid || 0) + 999 }))
      .rejects.toThrow('Staged lease directory owner mismatch');

    // Photo outside staging directory
    const outsideLease = { ...stagedLease, photos: ['/outside/photo.jpg'] };
    await expect(verifyAndPinStagedSource(outsideLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo path is not inside staged directory');

    // Photo missing
    const missingLease = { ...stagedLease, photos: [path.join(stagingDir, 'missing.jpg')] };
    await expect(verifyAndPinStagedSource(missingLease, { fs, path, currentUid }))
      .rejects.toThrow('Failed to open source photo');

    // Photo mode not 0600
    fs.chmodSync(photos[0], 0o644);
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo mode must be 0600');
    fs.chmodSync(photos[0], 0o600);

    // Photo owner mismatch
    const origFstat = fs.fstatSync;
    const fstatSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstat(fd);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'uid', { value: (currentUid || 0) + 999 });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo owner mismatch');
    fstatSpy.mockRestore();

    // Valid verification: only the directory descriptor remains pinned; photo descriptors close after hashing.
    const { dirFd, pinnedFds, verifiedFrames } = await verifyAndPinStagedSource(stagedLease, { fs, path, currentUid });
    expect(dirFd).toBeDefined();
    expect(pinnedFds).toEqual([dirFd]);
    expect(verifiedFrames.length).toBe(2);
    for (const fd of pinnedFds) {
      fs.closeSync(fd);
    }

    // Photo path not string or not absolute
    await expect(verifyAndPinStagedSource({ ...stagedLease, photos: [123] }, { fs, path, currentUid }))
      .rejects.toThrow('Invalid photo path in staged lease.');
    await expect(verifyAndPinStagedSource({ ...stagedLease, photos: ['rel.jpg'] }, { fs, path, currentUid }))
      .rejects.toThrow('Invalid photo path in staged lease.');

    // Photo path is directory or outside
    await expect(verifyAndPinStagedSource({ ...stagedLease, photos: [stagingDir] }, { fs, path, currentUid }))
      .rejects.toThrow('Photo path is not inside staged directory.');

    // Multi-chunk read (> 256 KiB) to cover setImmediate yield
    const largeLease = createTestStagedLease(tmpRoot, { frameCount: 1, bufferSize: 300 * 1024 }).stagedLease;
    const { pinnedFds: lFds } = await verifyAndPinStagedSource(largeLease, { fs, path, currentUid });
    for (const fd of lFds) fs.closeSync(fd);

    // Stat changed during read
    let fstatCall = 0;
    const origFstatAfter = fs.fstatSync;
    const fstatChangeSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstatAfter(fd);
      if (res.isFile()) {
        fstatCall++;
        if (fstatCall > 1) {
          const mod = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
          Object.defineProperty(mod, 'size', { value: res.size + 1 });
          return mod;
        }
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo stat changed during read.');
    fstatChangeSpy.mockRestore();

    // Staged root not a directory
    const fstatDirSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstatAfter(fd);
      if (res.isDirectory()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        copy.isDirectory = () => false;
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Staged lease root is not a directory.');
    fstatDirSpy.mockRestore();

    // Photo not a regular file
    const fstatNotFileSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstatAfter(fd);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        copy.isFile = () => false;
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo is not a regular file.');
    fstatNotFileSpy.mockRestore();

    // Photo link count !== 1
    const fstatNlinkSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstatAfter(fd);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'nlink', { value: 2 });
        return copy;
      }
      return res;
    });
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo link count must be 1.');
    fstatNlinkSpy.mockRestore();

    // Photo read truncated
    const readTruncSpy = jest.spyOn(fs, 'readSync').mockReturnValue(0);
    await expect(verifyAndPinStagedSource(stagedLease, { fs, path, currentUid }))
      .rejects.toThrow('Photo read truncated.');
    readTruncSpy.mockRestore();
  });

  test('createEncodingPhotosVerifier verifies photos and catches mutations', async () => {
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const { stagedLease, stagingDir, photos } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const { pinnedFds, verifiedFrames } = await verifyAndPinStagedSource(stagedLease, { fs, path, currentUid });
    for (const fd of pinnedFds) fs.closeSync(fd);

    const verifier = createEncodingPhotosVerifier(photos, stagingDir, verifiedFrames, { fs, path, currentUid });

    // Success on untouched files
    await expect(verifier()).resolves.toBeUndefined();

    // Root directory permissions not 0700
    fs.chmodSync(stagingDir, 0o755);
    await expect(verifier()).rejects.toThrow('Encoding root directory permissions unsafe.');
    fs.chmodSync(stagingDir, 0o700);

    // Root directory owner mismatch
    const badOwnerVerifier = createEncodingPhotosVerifier(photos, stagingDir, verifiedFrames, { fs, path, currentUid: (currentUid || 0) + 999 });
    await expect(badOwnerVerifier()).rejects.toThrow('Encoding root directory owner mismatch.');

    // Photo outside root directory
    const outsideVerifier = createEncodingPhotosVerifier(['/outside.jpg'], stagingDir, verifiedFrames, { fs, path, currentUid });
    await expect(outsideVerifier()).rejects.toThrow('Encoding photo outside root directory.');

    // Photo permissions not 0600
    fs.chmodSync(photos[0], 0o644);
    await expect(verifier()).rejects.toThrow('Encoding photo permissions or link count unsafe.');
    fs.chmodSync(photos[0], 0o600);

    // Photo owner mismatch
    const origFstat = fs.fstatSync;
    const photoOwnerSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstat(fd);
      if (res.isFile()) {
        const copy = Object.assign(Object.create(Object.getPrototypeOf(res)), res);
        Object.defineProperty(copy, 'uid', { value: (currentUid || 0) + 999 });
        return copy;
      }
      return res;
    });
    await expect(verifier()).rejects.toThrow('Encoding photo owner mismatch.');
    photoOwnerSpy.mockRestore();

    // Photo size mismatch
    fs.writeFileSync(photos[1], Buffer.from('corrupted'), { mode: 0o600 });
    await expect(verifier()).rejects.toThrow(/Encoding photo size mismatch/);

    // Photo hash mismatch
    fs.writeFileSync(photos[0], Buffer.alloc(verifiedFrames[0].size, 1), { mode: 0o600 });
    await expect(verifier()).rejects.toThrow(/Encoding photo hash mismatch/);

    // Truncated read in verifier
    const readVerTruncSpy = jest.spyOn(fs, 'readSync').mockReturnValue(0);
    await expect(verifier()).rejects.toThrow('Encoding photo truncated.');
    readVerTruncSpy.mockRestore();

    // Photo missing
    fs.unlinkSync(photos[0]);
    await expect(verifier()).rejects.toThrow(/missing or inaccessible/);

    // Root directory missing
    const missingVerifier = createEncodingPhotosVerifier(photos, path.join(tmpRoot, 'missing'), verifiedFrames, { fs, path, currentUid });
    await expect(missingVerifier()).rejects.toThrow(/missing or inaccessible/);
  });
});

describe('createTimelapseStabilizationRunner', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('pre-aborted and empty leases return early', async () => {
    const runner = createTimelapseStabilizationRunner({ rootDir: tmpRoot });
    const controller = new AbortController();
    controller.abort();

    await expect(runner.stabilizeStagedFrames({}, { signal: controller.signal }))
      .rejects.toThrow('Timelapse stabilization aborted.');

    // Empty photos array
    const emptyResult = await runner.stabilizeStagedFrames({ photos: [], directory: tmpRoot });
    expect(emptyResult.stabilization.status).toBe('bypassed');
    expect(emptyResult.stabilization.reason).toBe('unsupported_frames');
    await expect(emptyResult.verifyEncodingPhotos()).resolves.toBeUndefined();
  });

  test('busy runner returns runner_busy bypass after verifying source', async () => {
    let childRef;
    const mockSpawn = jest.fn(() => {
      childRef = createMockChild();
      return childRef;
    });

    const runner = createTimelapseStabilizationRunner({
      spawn: mockSpawn,
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });

    // Start first run (stays active until child emits complete or closes)
    const run1 = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Second concurrent run encounters busy runner
    const busyResult = await runner.stabilizeStagedFrames(stagedLease);
    expect(busyResult.stabilization.status).toBe('bypassed');
    expect(busyResult.stabilization.reason).toBe('runner_busy');
    expect(busyResult.encodingPhotos).toEqual(stagedLease.photos);

    // Complete run 1
    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    const res1 = await run1;
    expect(res1.stabilization.status).toBe('aligned');
  });

  test('spawn failure falls back to worker_unavailable', async () => {
    const mockSpawn = jest.fn(() => {
      throw new Error('spawn ENOENT');
    });

    const runner = createTimelapseStabilizationRunner({
      spawn: mockSpawn,
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_unavailable');
    expect(result.encodingPhotos).toEqual(stagedLease.photos);
  });

  test('all identity complete reuses staged photos with alignedFrames=0', async () => {
    let childRef;
    const mockSpawn = jest.fn(() => {
      childRef = createMockChild();
      return childRef;
    });

    const runner = createTimelapseStabilizationRunner({
      spawn: mockSpawn,
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Child sends admission
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    // Child completes with all identity (alignedFrames: 0)
    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('aligned');
    expect(result.stabilization.alignedFrames).toBe(0);
    expect(result.stabilization.retainedArea).toBe(1.0);
    expect(result.encodingPhotos).toEqual(stagedLease.photos);
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
  });

  test('non-identity aligned renders outputs and returns derived photos', async () => {
    let childRef;
    const mockSpawn = jest.fn(() => {
      childRef = createMockChild();
      return childRef;
    });

    const runner = createTimelapseStabilizationRunner({
      spawn: mockSpawn,
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Admission
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    // Create 2 output files in derived directory
    const pngBytes0 = createMinimalPng(64, 64);
    const pngBytes1 = createMinimalPng(64, 64);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    const p1 = path.join(derivedDir, 'frame-00001.png');
    fs.writeFileSync(p0, pngBytes0, { mode: 0o600 });
    fs.writeFileSync(p1, pngBytes1, { mode: 0o600 });

    childRef.stdout.write(JSON.stringify({
      type: 'progress',
      phase: 'rendering',
      current: 0,
      total: 2
    }) + '\n');

    childRef.stdout.write(JSON.stringify({
      type: 'output',
      index: 0,
      relativeName: 'frame-00000.png',
      size: pngBytes0.length,
      sha256: sha256Hex(pngBytes0),
      width: 64,
      height: 64
    }) + '\n');

    childRef.stdout.write(JSON.stringify({
      type: 'output',
      index: 1,
      relativeName: 'frame-00001.png',
      size: pngBytes1.length,
      sha256: sha256Hex(pngBytes1),
      width: 64,
      height: 64
    }) + '\n');

    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: 2,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('aligned');
    expect(result.stabilization.alignedFrames).toBe(2);
    expect(result.stabilization.retainedArea).toBe(1.0);
    expect(result.encodingPhotos).toEqual([p0, p1]);
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
  });

  test('watchdog stall and absolute timeouts kill child and bypass with timed_out', async () => {
    const timers = [];
    const clearTimeoutMock = jest.fn();
    const setTimeoutMock = jest.fn(cb => {
      timers.push(cb);
      return timers.length;
    });

    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot,
      setTimeout: setTimeoutMock,
      clearTimeout: clearTimeoutMock
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Trigger stall watchdog timer
    timers[0]();
    await tick();

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('timed_out');
    expect(childRef.kill).toHaveBeenCalledWith('SIGKILL');

    // Test absolute timer firing on separate run
    const timers2 = [];
    let childRef2;
    const runner2 = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef2 = createMockChild();
        return childRef2;
      },
      rootDir: tmpRoot,
      setTimeout: cb => {
        timers2.push(cb);
        return timers2.length;
      },
      clearTimeout: clearTimeoutMock
    });

    const run2 = runner2.stabilizeStagedFrames(stagedLease);
    await tick();
    // timers2[1] is absolute timer
    timers2[1]();
    await tick();
    const result2 = await run2;
    expect(result2.stabilization.status).toBe('bypassed');
    expect(result2.stabilization.reason).toBe('timed_out');
    expect(childRef2.kill).toHaveBeenCalledWith('SIGKILL');
  });

  test('reserveDerivedBytes failure sends grant_denied and bypasses budget_exceeded', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    stagedLease.reserveDerivedBytes.mockImplementation(() => {
      throw new Error('ENOSPC');
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Admission
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    // Complete bypass
    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'bypassed',
      reason: 'budget_exceeded',
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('budget_exceeded');
  });

  test('unsafe protocol errors throw TIMELAPSE_STAGING_ISOLATION', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION'
    });
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'error',
      code: 'source_changed',
      message: 'Frame changed during read'
    }) + '\n');
    await rejected;
  });

  test('derivedLease cleanup failure throws TIMELAPSE_STAGING_SPACE', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      lease.cleanup = jest.fn(() => {
        throw new Error('rmdir fail');
      });
      return lease;
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_SPACE'
    });
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'bypassed',
      reason: 'unsupported_frames',
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    await rejected;
  });

  test('protocol limits and failures trigger worker_failed', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot,
      maxRecordBytes: 50
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Send line longer than maxRecordBytes
    childRef.stdout.write('x'.repeat(60) + '\n');
    await tick();

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('runtimeLifecycle registers cancellation and aborts active runs', async () => {
    let cancelHandler;
    const mockLifecycle = {
      registerCancellation: jest.fn((name, handler) => {
        cancelHandler = handler;
      })
    };

    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot,
      runtimeLifecycle: mockLifecycle
    });

    expect(mockLifecycle.registerCancellation).toHaveBeenCalledWith('timelapse-stabilization', expect.any(Function));

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toThrow('Timelapse stabilization aborted.');
    await tick();

    // Trigger runtime lifecycle cancellation
    cancelHandler();
    await rejected;
  });

  test('caller abort during active run triggers cancellation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const controller = new AbortController();
    const run = runner.stabilizeStagedFrames(stagedLease, { signal: controller.signal });
    const rejected = expect(run).rejects.toThrow('Timelapse stabilization aborted.');
    await tick();
    controller.abort();
    await rejected;
  });

  runParameterizedProtocolTests(test, expect, () => tmpRoot, createTimelapseStabilizationRunner, tick);
  runOutputAndSpaceTests(test, expect, () => tmpRoot, createTimelapseStabilizationRunner, tick);

  test('default factory options and executeStabilization direct abort', async () => {
    const runnerDefault = createTimelapseStabilizationRunner();
    expect(typeof runnerDefault.stabilizeStagedFrames).toBe('function');

    const origGetUid = process.getuid;
    try {
      delete process.getuid;
      const runnerNoUid = createTimelapseStabilizationRunner();
      expect(typeof runnerNoUid.stabilizeStagedFrames).toBe('function');
    } finally {
      process.getuid = origGetUid;
    }

    await expect(executeStabilization({ signal: { aborted: true } }))
      .rejects.toThrow('Timelapse stabilization aborted.');
  });
});
