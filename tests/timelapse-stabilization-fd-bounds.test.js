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
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);

    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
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
    expect(limited.getPeakOpenFds()).toBeLessThanOrEqual(2);
    expect(limited.getOpenCount()).toBe(0);
  });
});
