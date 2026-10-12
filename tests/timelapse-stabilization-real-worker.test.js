'use strict';

// Real, unmocked worker plumbing for the timelapse stabilization runner: these tests spawn the
// actual Python worker with the real make_textured_image source generator. They are code/unit
// integration tests of the worker protocol plumbing, not physical or product-quality claims.
//
// The active v5 sequence motion admission requires at least two validated non-identity
// comparisons (min_validated_nonidentity == 2). A two-frame job (reference + one transform) can
// only supply one comparison, so it abstains whole-baseline by design; a three-frame job
// (reference + two small same-camera transforms) reaches the threshold and renders.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  createTimelapseStabilizationRunner
} = require('../lib/timelapse-stabilization-runner');
const {
  createRealTestImages
} = require('./helpers/timelapse-stabilization-test-helpers');

const projectRoot = path.resolve(__dirname, '..');

function sha256FileHex(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sourceHashes(photos) {
  const hashes = {};
  for (const p of photos) hashes[p] = sha256FileHex(p);
  return hashes;
}

// Staged lease mirroring the production shape: private 0700 staging, reserveDerivedBytes creating
// a private 0700 derived directory under it, and tracked cleanup functions.
function createRealStagedLease(stagingDir, photos) {
  const derivedDir = path.join(stagingDir, 'derived');
  const derivedCleanup = jest.fn(() => {
    try { fs.rmSync(derivedDir, { recursive: true, force: true }); } catch (_) {}
  });
  const stagedLease = {
    directory: stagingDir,
    photos,
    cleanup: jest.fn(() => {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) {}
    }),
    reserveDerivedBytes: jest.fn(bytes => {
      fs.mkdirSync(derivedDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(derivedDir, 0o700);
      return {
        directory: derivedDir,
        bytes,
        assertSpace: jest.fn(),
        cleanup: derivedCleanup
      };
    })
  };
  return { stagedLease, derivedDir, derivedCleanup };
}

describe('real python worker integration', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'real-worker-test-'));
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  test('three-frame real pipeline aligns and renders derived frames', async () => {
    const runner = createTimelapseStabilizationRunner({ rootDir: projectRoot });
    const stagingDir = path.join(tmpRoot, 'real-stage');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stagingDir, 0o700);

    // Reference + two small same-camera transforms: two validated non-identity comparisons.
    const photos = createRealTestImages(stagingDir, [[1.0, 0.5], [0.5, 1.0]]);
    const before = sourceHashes(photos);
    const { stagedLease } = createRealStagedLease(stagingDir, photos);

    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(stagedLease.reserveDerivedBytes).toHaveBeenCalled();
    expect(result.stabilization.status).toBe('aligned');
    expect(result.stabilization.alignedFrames).toBe(3);
    expect(result.stabilization.retainedArea).toBeGreaterThan(0.9);
    expect(result.encodingPhotos.length).toBe(3);
    for (const p of result.encodingPhotos) {
      expect(fs.existsSync(p)).toBe(true);
    }

    // Encoding photos verify twice, source and derived, from the held descriptors.
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();

    // The source frames were only read, never rewritten.
    expect(sourceHashes(photos)).toEqual(before);

    // Success retains the derived outputs; staged cleanup removes the whole staging tree.
    stagedLease.cleanup();
    expect(fs.existsSync(stagingDir)).toBe(false);
  }, 20000);

  test('two-frame real job abstains whole-baseline under v5', async () => {
    const runner = createTimelapseStabilizationRunner({ rootDir: projectRoot });
    const stagingDir = path.join(tmpRoot, 'real-stage');
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(stagingDir, 0o700);

    // Reference + one transform: only one non-identity comparison, below the v5 threshold.
    const photos = createRealTestImages(stagingDir);
    const before = sourceHashes(photos);
    const { stagedLease, derivedDir, derivedCleanup } = createRealStagedLease(stagingDir, photos);

    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(stagedLease.reserveDerivedBytes).toHaveBeenCalled();
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('unsupported_frames');
    expect(result.stabilization.alignedFrames).toBe(0);
    expect(result.stabilization.retainedArea).toBe(1.0);
    expect(result.encodingPhotos).toEqual(photos);

    // Whole baseline: no derived frames are written and the staged source stays byte-identical.
    expect(fs.existsSync(path.join(derivedDir, 'frame-00000.png'))).toBe(false);
    expect(sourceHashes(photos)).toEqual(before);

    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();
    await expect(result.verifyEncodingPhotos()).resolves.toBeUndefined();

    // The derived scratch lease reserved on admission is cleaned up after the bypass.
    expect(derivedCleanup).toHaveBeenCalled();
    stagedLease.cleanup();
    expect(fs.existsSync(stagingDir)).toBe(false);
  }, 20000);
});
