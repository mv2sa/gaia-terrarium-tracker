'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const { execFileSync } = require('child_process');
const { crc32 } = require('zlib');
const zlib = require('zlib');

// Test-only PNG generator. Production code no longer exports a PNG builder; tests own this helper.
function createMinimalPng(width = 64, height = 64, r = 100, g = 150, b = 200) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2; // RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const ihdr = Buffer.concat([
    Buffer.from([0, 0, 0, 13]),
    Buffer.from('IHDR', 'ascii'),
    ihdrData,
    Buffer.alloc(4)
  ]);
  ihdr.writeUInt32BE(crc32(ihdr.subarray(4, 21)), 21);

  const rowLen = 1 + width * 3;
  const rawData = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowLen;
    rawData[rowOffset] = 0;
    for (let x = 0; x < width; x++) {
      rawData[rowOffset + 1 + x * 3] = r;
      rawData[rowOffset + 1 + x * 3 + 1] = g;
      rawData[rowOffset + 1 + x * 3 + 2] = b;
    }
  }
  const compressed = zlib.deflateSync(rawData);
  const idat = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from('IDAT', 'ascii'),
    compressed,
    Buffer.alloc(4)
  ]);
  idat.writeUInt32BE(compressed.length, 0);
  idat.writeUInt32BE(crc32(idat.subarray(4, 8 + compressed.length)), 8 + compressed.length);

  const iendData = Buffer.from('IEND', 'ascii');
  const iend = Buffer.concat([
    Buffer.from([0, 0, 0, 0]),
    iendData,
    Buffer.alloc(4)
  ]);
  iend.writeUInt32BE(crc32(iendData), 8);

  return Buffer.concat([sig, ihdr, idat, iend]);
}

function createMockChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn(() => {
    queueMicrotask(() => {
      child.emit('close', null);
    });
    return true;
  });
  return child;
}

function createMinimalJpegBuffer(width = 64, height = 64) {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, // APP0
    0xff, 0xdb, 0x00, 0x43, 0x00, // DQT
    ...new Array(64).fill(1),
    0xff, 0xc0, 0x00, 0x11, 0x08, // SOF0
    (height >> 8) & 0xff, height & 0xff, // Height
    (width >> 8) & 0xff, width & 0xff, // Width
    0x03,
    0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, // DHT
    0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, // SOS
    0x00, 0x00,
    0xff, 0xd9 // EOI
  ]);
}

function createTestStagedLease(testDir, { frameCount = 2, width = 64, height = 64, bufferSize = 0 } = {}) {
  const stagingDir = path.join(testDir, `staged-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stagingDir, 0o700);

  const photos = [];
  let baseBytes = createMinimalJpegBuffer(width, height);
  if (bufferSize > baseBytes.length) {
    baseBytes = Buffer.concat([baseBytes, Buffer.alloc(bufferSize - baseBytes.length, 0)]);
  }

  for (let i = 0; i < frameCount; i++) {
    const photoPath = path.join(stagingDir, `${i}.jpg`);
    fs.writeFileSync(photoPath, baseBytes, { mode: 0o600 });
    fs.chmodSync(photoPath, 0o600);
    photos.push(photoPath);
  }

  const derivedDir = path.join(stagingDir, 'derived');

  const stagedLease = {
    directory: stagingDir,
    photos,
    cleanup: jest.fn(() => {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch (_) {}
    }),
    reserveDerivedBytes: jest.fn(bytes => {
      fs.mkdirSync(derivedDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(derivedDir, 0o700);
      return {
        directory: derivedDir,
        bytes,
        assertSpace: jest.fn(),
        cleanup: jest.fn(() => {
          try {
            fs.rmSync(derivedDir, { recursive: true, force: true });
          } catch (_) {}
        })
      };
    })
  };

  return { stagedLease, stagingDir, derivedDir, photos, jpegBytes: baseBytes };
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Write a reference JPEG plus one small same-camera translation JPEG per transform, using the
// real make_textured_image pixel generator. Returns photo paths in frame order: index 0 is the
// untouched reference, each later index is a warp of that same reference.
function createRealTestImages(stagingDir, transforms = [[1.0, 0.5]]) {
  const pyCode = [
    'import cv2, json, os, numpy as np',
    'from PIL import Image',
    'from vision.tests.stabilization_test_helpers import make_textured_image',
    'ref = make_textured_image(640, 480)',
    `base = ${JSON.stringify(stagingDir)}`,
    `transforms = ${JSON.stringify(transforms)}`,
    "p0 = os.path.join(base, '0.jpg')",
    "Image.fromarray(ref).save(p0, format='JPEG', quality=95)",
    'os.chmod(p0, 0o600)',
    'paths = [p0]',
    'for i, (tx, ty) in enumerate(transforms):',
    '    moved = cv2.warpAffine(ref, np.array([[1.0, 0.0, tx], [0.0, 1.0, ty]], np.float32), (640, 480), borderMode=cv2.BORDER_REFLECT)',
    "    p = os.path.join(base, f'{i + 1}.jpg')",
    "    Image.fromarray(moved).save(p, format='JPEG', quality=95)",
    '    os.chmod(p, 0o600)',
    '    paths.append(p)',
    'print(json.dumps(paths))'
  ].join('\n');
  const stdout = execFileSync('python3', ['-B', '-c', pyCode], { encoding: 'utf8' });
  return JSON.parse(stdout.trim());
}

function setupMockRunnerScenario(createRunnerFn, { tmpRoot, runnerOverrides = {}, leaseOverrides = {} }) {
  let childRef;
  const mockSpawn = jest.fn(() => {
    childRef = createMockChild();
    return childRef;
  });

  const runner = createRunnerFn({
    spawn: mockSpawn,
    rootDir: tmpRoot,
    ...runnerOverrides
  });

  const leaseData = createTestStagedLease(tmpRoot, leaseOverrides);
  const promise = runner.stabilizeStagedFrames(leaseData.stagedLease);
  return {
    runner,
    promise,
    mockSpawn,
    getChild: () => childRef,
    ...leaseData
  };
}

function runParameterizedProtocolTests(test, expect, getTmpRoot, createRunnerFn, tick) {
  test.each([
    ['child process error event', child => child.emit('error', new Error('proc err'))],
    ['stderr exceeds limit', child => child.stderr.write(Buffer.alloc(9000))],
    ['stdout aggregate exceeds limit', child => child.stdout.write(Buffer.alloc(8388608 + 100))],
    ['invalid json on stdout', child => child.stdout.write('not-json\n')],
    ['non-object message', child => child.stdout.write('123\n')],
    ['unknown message type', child => child.stdout.write('{"type": "unknown"}\n')],
    ['non-unsafe worker error', child => child.stdout.write('{"type": "error", "code": "worker_crashed"}\n')],
    ['invalid admission dimensions count', child => child.stdout.write('{"type": "admission", "dimensions": []}\n')],
    ['computeWorstPngBytes throws', child => child.stdout.write('{"type": "admission", "dimensions": [{"width": -1, "height": 64}], "frameCount": 2}\n')],
    ['invalid progress phase', child => child.stdout.write('{"type": "progress", "phase": "bad"}\n')],
    ['invalid output index', child => child.stdout.write('{"type": "output", "index": 99}\n')],
    ['invalid complete status', child => child.stdout.write('{"type": "complete", "status": "invalid"}\n')]
  ])('falls back to worker_failed for %s', async (_, action) => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => {
        childRef = createMockChild();
        return childRef;
      },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    action(childRef);
    await tick();
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });
}

function runOutputAndSpaceTests(test, expect, getTmpRoot, createRunnerFn, tick) {
  test('derived reserve isolation error and out-of-lease directory throw isolation', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    // reserveDerivedBytes throws isolation execution error
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    stagedLease.reserveDerivedBytes = jest.fn(() => {
      throw Object.assign(new Error('staging replaced'), { code: 'TIMELAPSE_STAGING_ISOLATION' });
    });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await rejected;

    // Derived directory outside staged lease
    const lease2 = createTestStagedLease(tmpRoot, { frameCount: 2 }).stagedLease;
    const outside = path.join(tmpRoot, 'outside-derived');
    fs.mkdirSync(outside, { recursive: true, mode: 0o700 });
    lease2.reserveDerivedBytes = jest.fn(bytes => ({
      directory: outside, bytes, assertSpace: jest.fn(), cleanup: jest.fn()
    }));
    let childRef2;
    const runner2 = createRunnerFn({
      spawn: () => { childRef2 = createMockChild(); return childRef2; },
      rootDir: tmpRoot
    });
    const run2 = runner2.stabilizeStagedFrames(lease2);
    const rejected2 = expect(run2).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef2.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await rejected2;
  });

  test('derived assertSpace isolation error throws instead of bypass', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      lease.assertSpace = jest.fn(() => {
        throw Object.assign(new Error('lease replaced'), { code: 'TIMELAPSE_STAGING_ISOLATION' });
      });
      return lease;
    });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 64, height: 64
    }) + '\n');
    await rejected;
  });

  test('stderr below limit does not fail worker', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    // Short stderr chunk below limit
    childRef.stderr.write(Buffer.from('harmless notice\n'));
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'bypassed', reason: 'unsupported_frames', alignedFrames: 0, retainedArea: 1.0 }) + '\n');
    childRef.emit('close', 0);
    const res = await run;
    expect(res.stabilization.status).toBe('bypassed');
    expect(res.stabilization.reason).toBe('unsupported_frames');
  });

  test('unsafe error message never echoes untrusted worker text', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({
      code: 'TIMELAPSE_STAGING_ISOLATION',
      message: expect.stringMatching(/modified during stabilization/)
    });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'error',
      code: 'source_changed',
      message: '<script>untrusted worker text</script>'
    }) + '\n');
    await rejected;
  });

  test('output received before active grant throws TIMELAPSE_STAGING_ISOLATION', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 64, height: 64
    }) + '\n');
    await rejected;
  });

  test('derived directory permissions unsafe or owner mismatch throws isolation error', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      fs.chmodSync(derivedDir, 0o755);
      return lease;
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2
    }) + '\n');
    await rejected;
  });

  test('derived directory owner mismatch throws isolation error', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot,
      currentUid
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      return lease;
    });

    const origStat = fs.statSync;
    const statSpy = jest.spyOn(fs, 'statSync').mockImplementation(p => {
      const res = origStat(p);
      if (p === derivedDir) {
        return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { uid: currentUid + 999 });
      }
      return res;
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2
    }) + '\n');
    await rejected;
    statSpy.mockRestore();
  });

  test('derived directory stat failure caught as unsafeError', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origStat = fs.statSync;
    const statSpy = jest.spyOn(fs, 'statSync').mockImplementation(p => {
      if (p === derivedDir) throw new Error('stat failed');
      return origStat(p);
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toThrow('stat failed');
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2
    }) + '\n');
    await rejected;
    statSpy.mockRestore();
  });

  test('derivedLease assertSpace failure falls back to budget_exceeded', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      lease.assertSpace = jest.fn(() => { throw new Error('space error'); });
      return lease;
    });

    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2
    }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 64, height: 64
    }) + '\n');
    await tick();
    childRef.emit('close', 0);
    const res = await run;
    expect(res.stabilization.status).toBe('bypassed');
    expect(res.stabilization.reason).toBe('budget_exceeded');
  });

  test('output file missing, wrong mode, owner, size or hash throws isolation error', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    const currentUid = typeof process.getuid === 'function' ? process.getuid() : 0;

    // Missing output file
    let { promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot });
    let rejected = expect(promise).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 64, height: 64 }) + '\n');
    await rejected;

    // Wrong mode (0644)
    ({ promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot }));
    rejected = expect(promise).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, Buffer.alloc(10), { mode: 0o644 });
    fs.chmodSync(p0, 0o644);
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: sha256Hex(Buffer.alloc(10)), width: 64, height: 64 }) + '\n');
    await rejected;

    // Output owner mismatch
    ({ promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot, runnerOverrides: { currentUid } }));
    rejected = expect(promise).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    const p1 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p1, Buffer.alloc(10), { mode: 0o600 });
    const origFstat = fs.fstatSync;
    const fstatSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const res = origFstat(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { uid: currentUid + 999 });
    });
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: sha256Hex(Buffer.alloc(10)), width: 64, height: 64 }) + '\n');
    await rejected;
    fstatSpy.mockRestore();

    // Output size mismatch
    ({ promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot }));
    rejected = expect(promise).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    const p2 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p2, Buffer.alloc(10), { mode: 0o600 });
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 20, sha256: sha256Hex(Buffer.alloc(10)), width: 64, height: 64 }) + '\n');
    await rejected;

    // Output hash mismatch
    ({ promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot }));
    rejected = expect(promise).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    const p3 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p3, Buffer.alloc(10, 1), { mode: 0o600 });
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: sha256Hex(Buffer.alloc(10, 2)), width: 64, height: 64 }) + '\n');
    await rejected;
  });

  test('aligned complete with missing outputs or throwing cleanup falls back or throws', async () => {    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    // Aligned complete with outputs.length !== verifiedFrames.length
    let { promise, getChild, derivedDir } = setupMockRunnerScenario(createRunnerFn, { tmpRoot });
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    const p0 = path.join(derivedDir, 'frame-00000.png');
    const validPng = createMinimalPng(64, 64);
    fs.writeFileSync(p0, validPng, { mode: 0o600 });
    getChild().stdout.write(JSON.stringify({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: validPng.length, sha256: sha256Hex(validPng), width: 64, height: 64 }) + '\n');
    await tick();
    getChild().stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 1.0 }) + '\n');
    getChild().emit('close', 0);
    let res = await promise;
    expect(res.stabilization.status).toBe('bypassed');
    expect(res.stabilization.reason).toBe('worker_failed');
    // Identity complete where derivedLease cleanup throws
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const insideDerived = path.join(stagedLease.directory, 'der');
    stagedLease.reserveDerivedBytes = jest.fn(bytes => ({
      directory: insideDerived,
      bytes,
      assertSpace: jest.fn(),
      cleanup: jest.fn(() => { throw new Error('cleanup err'); })
    }));
    fs.mkdirSync(insideDerived, { recursive: true, mode: 0o700 });
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n');
    childRef.emit('close', 0);
    await rejected;
  });

  test('onProgress error is caught and stdin write error falls back to worker_failed', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease, {
      onProgress: () => { throw new Error('progress handler failed'); }
    });
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'progress', phase: 'planning', current: 0, total: 2 }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n');
    childRef.emit('close', 0);
    const res = await run;
    expect(res.stabilization.status).toBe('aligned');

    // Stdin write error
    const runner2 = createRunnerFn({
      spawn: () => {
        const c = createMockChild();
        c.stdin.write = jest.fn(() => { throw new Error('stdin write failed'); });
        return c;
      },
      rootDir: tmpRoot
    });
    const res2 = await runner2.stabilizeStagedFrames(stagedLease);
    expect(res2.stabilization.status).toBe('bypassed');
    expect(res2.stabilization.reason).toBe('worker_failed');
  });

  test('abort and unsafe error with active derived lease cleans up derived lease', async () => {
    const tmpRoot = typeof getTmpRoot === 'function' ? getTmpRoot() : getTmpRoot;
    // Abort with active derived lease
    let childRef;
    const runner = createRunnerFn({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const abortDerived = path.join(stagedLease.directory, 'd-abort');
    const derivedCleanup = jest.fn();
    stagedLease.reserveDerivedBytes = jest.fn(bytes => ({
      directory: abortDerived,
      bytes,
      assertSpace: jest.fn(),
      cleanup: derivedCleanup
    }));
    fs.mkdirSync(abortDerived, { recursive: true, mode: 0o700 });

    const controller = new AbortController();
    const run = runner.stabilizeStagedFrames(stagedLease, { signal: controller.signal });
    const rejected = expect(run).rejects.toThrow('Timelapse stabilization aborted.');
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    controller.abort();
    await rejected;
    expect(derivedCleanup).toHaveBeenCalled();

    // Unsafe error with active derived lease
    const unsafeDerived = path.join(stagedLease.directory, 'd-unsafe');
    const derivedCleanup2 = jest.fn();
    stagedLease.reserveDerivedBytes = jest.fn(bytes => ({
      directory: unsafeDerived,
      bytes,
      assertSpace: jest.fn(),
      cleanup: derivedCleanup2
    }));
    fs.mkdirSync(unsafeDerived, { recursive: true, mode: 0o700 });

    const run2 = runner.stabilizeStagedFrames(stagedLease);
    const rejected2 = expect(run2).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'admission', dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }], frameCount: 2 }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'error', code: 'scratch_unsafe', message: 'scratch unsafe' }) + '\n');
    await rejected2;
    expect(derivedCleanup2).toHaveBeenCalled();
  });
}

function registerProtocolTests(describe, test, expect, protocol) {
  describe('timelapse-stabilization-protocol', () => {
    test('computeWorstPngBytes computes bounds or throws', () => {
      expect(protocol.computeWorstPngBytes([])).toBe(0);
      expect(protocol.computeWorstPngBytes(null)).toBe(0);

      const dims = [
        { width: 100, height: 100 },
        { width: 200, height: 200 }
      ];
      expect(protocol.computeWorstPngBytes(dims)).toBe(396608);

      expect(() => protocol.computeWorstPngBytes([{ width: '100', height: 100 }])).toThrow('Invalid dimensions');
      expect(() => protocol.computeWorstPngBytes([{ width: -1, height: 100 }])).toThrow('Invalid dimensions');
      expect(() => protocol.computeWorstPngBytes([null])).toThrow('Invalid dimensions');
    });

    test('frameStatIdentity formats correctly', () => {
      const stat = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 };
      expect(protocol.frameStatIdentity(stat)).toBe('1:2:3:4:5');
    });

    test('mapPublicReason covers all mappings and fallbacks', () => {
      expect(protocol.mapPublicReason('runner_busy')).toBe('runner_busy');
      expect(protocol.mapPublicReason('timed_out')).toBe('timed_out');
      expect(protocol.mapPublicReason('worker_unavailable')).toBe('worker_unavailable');
      expect(protocol.mapPublicReason('worker_failed')).toBe('worker_failed');

      expect(protocol.mapPublicReason('geometry_mismatch')).toBe('unsupported_frames');
      expect(protocol.mapPublicReason('poor_reference')).toBe('unsupported_frames');
      expect(protocol.mapPublicReason('insufficient_inliers')).toBe('unsupported_frames');

      expect(protocol.mapPublicReason('large_displacement')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('poor_crop')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('insufficient_retained_area')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('translation_out_of_bounds')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('scale_out_of_bounds')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('rotation_out_of_bounds')).toBe('crop_budget_exceeded');
      expect(protocol.mapPublicReason('crop_budget_exceeded')).toBe('crop_budget_exceeded');

      expect(protocol.mapPublicReason('budget_exceeded')).toBe('budget_exceeded');
      expect(protocol.mapPublicReason('unknown_reason_code')).toBe('unsupported_frames');
    });

    test('error factories produce coded errors', () => {
      const errIsoDef = protocol.createIsolationError();
      expect(errIsoDef.code).toBe('TIMELAPSE_STAGING_ISOLATION');
      expect(errIsoDef.message).toMatch(/unsafe or unavailable/);

      const errIsoCustom = protocol.createIsolationError('Custom iso');
      expect(errIsoCustom.code).toBe('TIMELAPSE_STAGING_ISOLATION');
      expect(errIsoCustom.message).toBe('Custom iso');

      const errSpaceDef = protocol.createSpaceError();
      expect(errSpaceDef.code).toBe('TIMELAPSE_STAGING_SPACE');
      expect(errSpaceDef.message).toMatch(/running low/);

      const errSpaceCustom = protocol.createSpaceError('Custom space');
      expect(errSpaceCustom.code).toBe('TIMELAPSE_STAGING_SPACE');
      expect(errSpaceCustom.message).toBe('Custom space');
    });

    test('getSafeUnsafeMessage maps known codes and falls back to scratch_unsafe', () => {
      expect(protocol.getSafeUnsafeMessage('source_changed')).toMatch(/modified during stabilization/);
      expect(protocol.getSafeUnsafeMessage('source_unsafe')).toMatch(/permissions or path unsafe/);
      expect(protocol.getSafeUnsafeMessage('scratch_unsafe')).toMatch(/unsafe or unavailable/);
      expect(protocol.getSafeUnsafeMessage('unknown_code')).toMatch(/unsafe or unavailable/);
      expect(protocol.getSafeUnsafeMessage(null)).toMatch(/unsafe or unavailable/);
    });

    test('message validators test valid and invalid shapes', () => {
      // Admission
      expect(protocol.validateAdmission(null, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'other' }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [], frameCount: 1 }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [{ width: 100, height: 100 }], frameCount: 2 }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [{ width: 2, height: 100 }], frameCount: 1 }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [{ width: 100, height: 2 }], frameCount: 1 }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [{ width: 10000, height: 10000 }], frameCount: 1 }, 1)).toBe(false);
      expect(protocol.validateAdmission({ type: 'admission', dimensions: [{ width: 100, height: 100 }], frameCount: 1 }, 1)).toBe(true);

      // Progress
      expect(protocol.validateProgress(null, 2)).toBe(false);
      expect(protocol.validateProgress({ type: 'progress', phase: 'unknown' }, 2)).toBe(false);
      expect(protocol.validateProgress({ type: 'progress', phase: 'planning', current: -1, total: 2 }, 2)).toBe(false);
      expect(protocol.validateProgress({ type: 'progress', phase: 'planning', current: 3, total: 2 }, 2)).toBe(false);
      expect(protocol.validateProgress({ type: 'progress', phase: 'planning', current: 1, total: 3 }, 2)).toBe(false);
      expect(protocol.validateProgress({ type: 'progress', phase: 'rendering', current: 1, total: 2 }, 2)).toBe(true);

      // Output
      expect(protocol.validateOutput(null, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'other' }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 1 }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'bad.png' }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 0 }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'bad' }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 2 }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 10, height: 2 }, 0)).toBe(false);
      expect(protocol.validateOutput({ type: 'output', index: 0, relativeName: 'frame-00000.png', size: 10, sha256: 'a'.repeat(64), width: 10, height: 10 }, 0)).toBe(true);

      // Complete
      expect(protocol.validateComplete(null)).toBe(false);
      expect(protocol.validateComplete({ type: 'other' })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'unknown' })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'aligned', reason: 'not null' })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'aligned', reason: null, alignedFrames: -1 })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 1.5 })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.95 })).toBe(true);
      expect(protocol.validateComplete({ type: 'complete', status: 'bypassed', reason: null })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'bypassed', reason: 'foo', alignedFrames: 1 })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'bypassed', reason: 'foo', alignedFrames: 0, retainedArea: 0.5 })).toBe(false);
      expect(protocol.validateComplete({ type: 'complete', status: 'bypassed', reason: 'foo', alignedFrames: 0, retainedArea: 1.0 })).toBe(true);
    });
  });
}

module.exports = {
  createMockChild,
  createTestStagedLease,
  createRealTestImages,
  runParameterizedProtocolTests,
  runOutputAndSpaceTests,
  registerProtocolTests,
  createMinimalPng,
  sha256Hex
};
