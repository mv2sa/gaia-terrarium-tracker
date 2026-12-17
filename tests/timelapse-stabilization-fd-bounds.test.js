'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  createTimelapseStabilizationRunner
} = require('../lib/timelapse-stabilization-runner');
const {
  createMockChild,
  createTestStagedLease,
  createMinimalPng,
  sha256Hex
} = require('./helpers/timelapse-stabilization-test-helpers');

const tick = () => new Promise(resolve => setImmediate(resolve));
const projectRoot = path.resolve(__dirname, '..');

function createDescriptorLimitedFs(baseFs, maxOpenFds) {
  const openFds = new Set();
  let peakOpenFds = 0;
  let totalOpens = 0;

  const limitedFs = Object.create(baseFs);
  limitedFs.openSync = (...args) => {
    if (openFds.size >= maxOpenFds) {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    const fd = baseFs.openSync(...args);
    openFds.add(fd);
    totalOpens += 1;
    if (openFds.size > peakOpenFds) {
      peakOpenFds = openFds.size;
    }
    return fd;
  };
  limitedFs.closeSync = fd => {
    openFds.delete(fd);
    return baseFs.closeSync(fd);
  };

  return {
    fs: limitedFs,
    getOpenCount: () => openFds.size,
    getPeakOpenFds: () => peakOpenFds,
    getTotalOpens: () => totalOpens
  };
}

describe('timelapse stabilization file descriptor bounds', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stabilize-fd-bounds-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('large job above the 300-frame worker budget reaches fallback under a tight descriptor limit', async () => {
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 350 });
    const limited = createDescriptorLimitedFs(fs, 8);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      rootDir: projectRoot
    });

    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization).toEqual({
      status: 'bypassed',
      reason: 'budget_exceeded',
      alignedFrames: 0,
      retainedArea: 1.0
    });
    expect(result.encodingPhotos).toEqual(stagedLease.photos);
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);
    expect(limited.getTotalOpens()).toBeGreaterThanOrEqual(351);

    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('oversized job above MAX_FRAMES bypasses before spawn without exhausting file descriptors', async () => {
    const { stagedLease, photos } = createTestStagedLease(tmpRoot, { frameCount: 1 });
    const hugeLease = {
      directory: stagedLease.directory,
      photos: Array.from({ length: 10001 }, () => photos[0]),
      cleanup: jest.fn(),
      reserveDerivedBytes: jest.fn()
    };

    const spawn = jest.fn();
    const limited = createDescriptorLimitedFs(fs, 8);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn,
      rootDir: tmpRoot
    });

    const result = await runner.stabilizeStagedFrames(hugeLease);
    expect(result.stabilization).toEqual({
      status: 'bypassed',
      reason: 'unsupported_frames',
      alignedFrames: 0,
      retainedArea: 1.0
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('runner_busy fallback on a large job stays within a tight descriptor limit', async () => {
    let firstChild;
    const limited = createDescriptorLimitedFs(fs, 8);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => {
        firstChild = createMockChild();
        return firstChild;
      },
      rootDir: tmpRoot
    });

    const { stagedLease: smallLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const { stagedLease: largeLease } = createTestStagedLease(tmpRoot, { frameCount: 350 });

    const run1 = runner.stabilizeStagedFrames(smallLease);
    await tick();

    const busyResult = await runner.stabilizeStagedFrames(largeLease);
    expect(busyResult.stabilization).toEqual({
      status: 'bypassed',
      reason: 'runner_busy',
      alignedFrames: 0,
      retainedArea: 1.0
    });
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(3);

    firstChild.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    firstChild.emit('close', 0);

    const res1 = await run1;
    expect(res1.stabilization.status).toBe('aligned');
    expect(limited.getOpenCount()).toBe(0);
  });

  test('burst of aligned output PNGs verifies sequentially within a tight descriptor limit', async () => {
    const frameCount = 24;
    let childRef;
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: Array.from({ length: frameCount }, () => ({ width: 64, height: 64 })),
      frameCount
    }) + '\n');
    await tick();

    const png = createMinimalPng(64, 64);
    const hash = sha256Hex(png);
    const outputLines = [];
    for (let i = 0; i < frameCount; i++) {
      const relativeName = `frame-${String(i).padStart(5, '0')}.png`;
      fs.writeFileSync(path.join(derivedDir, relativeName), png, { mode: 0o600 });
      outputLines.push(JSON.stringify({
        type: 'output',
        index: i,
        relativeName,
        size: png.length,
        sha256: hash,
        width: 64,
        height: 64
      }));
    }
    outputLines.push(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: frameCount,
      retainedArea: 1.0
    }));

    // Emit all output records and completion in a single burst before readChain drains.
    childRef.stdout.write(outputLines.join('\n') + '\n');
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization).toEqual({
      status: 'aligned',
      reason: null,
      alignedFrames: frameCount,
      retainedArea: 1.0
    });
    expect(result.encodingPhotos).toHaveLength(frameCount);
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(3);
    expect(limited.getOpenCount()).toBe(0);

    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(3);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('isolation error mid-burst stops opening remaining outputs and leaks no descriptors', async () => {
    const frameCount = 6;
    let childRef;
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: Array.from({ length: frameCount }, () => ({ width: 64, height: 64 })),
      frameCount
    }) + '\n');
    await tick();

    const png = createMinimalPng(64, 64);
    const hash = sha256Hex(png);
    const lines = [];
    for (let i = 0; i < frameCount; i++) {
      const relativeName = `frame-${String(i).padStart(5, '0')}.png`;
      if (i !== 1) {
        fs.writeFileSync(path.join(derivedDir, relativeName), png, { mode: 0o600 });
      }
      lines.push(JSON.stringify({
        type: 'output',
        index: i,
        relativeName,
        size: png.length,
        sha256: hash,
        width: 64,
        height: 64
      }));
    }

    childRef.stdout.write(lines.join('\n') + '\n');
    await rejected;
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(3);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('staged source photo verification failure closes all descriptors within the limit', async () => {
    const { stagedLease, photos } = createTestStagedLease(tmpRoot, { frameCount: 10 });
    fs.chmodSync(photos[5], 0o644);
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: jest.fn(),
      rootDir: tmpRoot
    });

    await expect(runner.stabilizeStagedFrames(stagedLease))
      .rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('derived directory symlink replacement before queued output read fails closed', async () => {
    let childRef;
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const outsideDir = path.join(tmpRoot, 'outside-target');
    fs.mkdirSync(outsideDir, { mode: 0o700 });
    const png = createMinimalPng(64, 64);
    const hash = sha256Hex(png);
    fs.writeFileSync(path.join(outsideDir, 'frame-00000.png'), png, { mode: 0o600 });

    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      lease.assertSpace = jest.fn(() => {
        // Simulate a malicious worker swapping derivedDir with a symlink right after assertSpace().
        const moved = `${derivedDir}-moved`;
        fs.renameSync(derivedDir, moved);
        fs.symlinkSync(outsideDir, derivedDir);
      });
      return lease;
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION',
      message: expect.stringMatching(/symlink or replacement/)
    });
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'output',
      index: 0,
      relativeName: 'frame-00000.png',
      size: png.length,
      sha256: hash,
      width: 64,
      height: 64
    }) + '\n');
    await rejected;
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(3);
    expect(limited.getOpenCount()).toBe(0);
  });

  test('replacing derived or source directory before verifyEncodingPhotos fails closed', async () => {
    let childRef;
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });

    const { stagedLease, stagingDir, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    const png = createMinimalPng(64, 64);
    const hash = sha256Hex(png);
    for (let i = 0; i < 2; i++) {
      const relativeName = `frame-${String(i).padStart(5, '0')}.png`;
      fs.writeFileSync(path.join(derivedDir, relativeName), png, { mode: 0o600 });
      childRef.stdout.write(JSON.stringify({
        type: 'output',
        index: i,
        relativeName,
        size: png.length,
        sha256: hash,
        width: 64,
        height: 64
      }) + '\n');
    }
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

    // Swap derivedDir with a brand-new 0700 directory containing byte-identical PNGs.
    const movedDerived = `${derivedDir}-orig`;
    fs.renameSync(derivedDir, movedDerived);
    fs.mkdirSync(derivedDir, { mode: 0o700 });
    fs.chmodSync(derivedDir, 0o700);
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(path.join(derivedDir, `frame-${String(i).padStart(5, '0')}.png`), png, { mode: 0o600 });
    }
    await expect(result.verifyEncodingPhotos()).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION',
      message: expect.stringMatching(/identity changed/)
    });
    expect(limited.getOpenCount()).toBe(0);

    // Restore original derivedDir, then swap stagingDir itself with a brand-new 0700 directory.
    fs.rmSync(derivedDir, { recursive: true, force: true });
    fs.renameSync(movedDerived, derivedDir);
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();

    const movedStage = `${stagingDir}-orig`;
    fs.renameSync(stagingDir, movedStage);
    fs.mkdirSync(stagingDir, { mode: 0o700 });
    fs.chmodSync(stagingDir, 0o700);
    for (const p of stagedLease.photos) {
      fs.copyFileSync(path.join(movedStage, path.basename(p)), p);
      fs.chmodSync(p, 0o600);
    }
    await expect(result.verifyEncodingPhotos()).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION',
      message: expect.stringMatching(/identity changed/)
    });
    expect(limited.getOpenCount()).toBe(0);
  });

  test('verifyEncodingPhotos fails closed if the root directory vanishes mid-verification', async () => {
    const { stagedLease, stagingDir } = createTestStagedLease(tmpRoot, { frameCount: 1 });
    const limited = createDescriptorLimitedFs(fs, 6);
    const runner = createTimelapseStabilizationRunner({
      fs: limited.fs,
      spawn: () => { throw new Error('spawn ENOENT'); },
      rootDir: tmpRoot
    });

    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization.reason).toBe('worker_unavailable');

    const origLstat = limited.fs.lstatSync.bind(limited.fs);
    let rootLstatCalls = 0;
    limited.fs.lstatSync = p => {
      if (p === stagingDir) {
        rootLstatCalls += 1;
        if (rootLstatCalls > 1) throw new Error('directory vanished');
      }
      return origLstat(p);
    };

    await expect(result.verifyEncodingPhotos()).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION',
      message: expect.stringMatching(/identity changed/)
    });
    expect(limited.getOpenCount()).toBe(0);
  });

  test('falls back to direct path on ENOENT only when /proc/self/fd is absent and fails closed when present', async () => {
    const { stagedLease, photos } = createTestStagedLease(tmpRoot, { frameCount: 2 });

    // Case 1: /proc/self/fd itself is missing (ENOENT on both file open and /proc/self/fd/<dirFd> lstat).
    const limitedNoProc = createDescriptorLimitedFs(fs, 6);
    const origOpen = limitedNoProc.fs.openSync.bind(limitedNoProc.fs);
    const origLstat = limitedNoProc.fs.lstatSync.bind(limitedNoProc.fs);
    let procOpenAttempts = 0;
    let directPhotoOpens = 0;
    limitedNoProc.fs.openSync = (p, ...rest) => {
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
        procOpenAttempts += 1;
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      }
      if (photos.includes(p)) directPhotoOpens += 1;
      return origOpen(p, ...rest);
    };
    limitedNoProc.fs.lstatSync = p => {
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      }
      return origLstat(p);
    };

    let childRef;
    const runnerNoProc = createTimelapseStabilizationRunner({
      fs: limitedNoProc.fs,
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });
    const run = runnerNoProc.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'complete',
      status: 'aligned',
      reason: null,
      alignedFrames: 0,
      retainedArea: 1.0
    }) + '\n');
    childRef.emit('close', 0);

    const res = await run;
    expect(res.stabilization.status).toBe('aligned');
    expect(procOpenAttempts).toBe(2);
    expect(directPhotoOpens).toBe(2);
    await expect(res.verifyEncodingPhotos()).resolves.toBeUndefined();
    expect(limitedNoProc.getOpenCount()).toBe(0);

    // Case 2: /proc/self/fd/<dirFd> exists, so ENOENT means the target is missing from the pinned dir
    // and must fail closed without falling back to the lexical photo path.
    const limitedWithProc = createDescriptorLimitedFs(fs, 6);
    const origOpen2 = limitedWithProc.fs.openSync.bind(limitedWithProc.fs);
    let fallbackPhotoOpens = 0;
    limitedWithProc.fs.openSync = (p, ...rest) => {
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('ENOENT: missing entry in pinned dir'), { code: 'ENOENT' });
      }
      if (photos.includes(p)) fallbackPhotoOpens += 1;
      return origOpen2(p, ...rest);
    };

    const runnerWithProc = createTimelapseStabilizationRunner({
      fs: limitedWithProc.fs,
      spawn: jest.fn(),
      rootDir: tmpRoot
    });
    await expect(runnerWithProc.stabilizeStagedFrames(stagedLease))
      .rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION', message: 'Failed to open source photo.' });
    expect(fallbackPhotoOpens).toBe(0);
    expect(limitedWithProc.getOpenCount()).toBe(0);

    // Case 3: Non-procfs target errors such as ELOOP fail closed without probing procfs or falling back.
    const limitedEloop = createDescriptorLimitedFs(fs, 6);
    const origOpen3 = limitedEloop.fs.openSync.bind(limitedEloop.fs);
    let eloopFallbackOpens = 0;
    limitedEloop.fs.openSync = (p, ...rest) => {
      if (typeof p === 'string' && p.startsWith('/proc/self/fd/')) {
        throw Object.assign(new Error('ELOOP: symlink encountered'), { code: 'ELOOP' });
      }
      if (photos.includes(p)) eloopFallbackOpens += 1;
      return origOpen3(p, ...rest);
    };

    const runnerEloop = createTimelapseStabilizationRunner({
      fs: limitedEloop.fs,
      spawn: jest.fn(),
      rootDir: tmpRoot
    });
    await expect(runnerEloop.stabilizeStagedFrames(stagedLease))
      .rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION', message: 'Failed to open source photo.' });
    expect(eloopFallbackOpens).toBe(0);
    expect(limitedEloop.getOpenCount()).toBe(0);
  });
});
