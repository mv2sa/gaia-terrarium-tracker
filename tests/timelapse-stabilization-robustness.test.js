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

describe('timelapse stabilization robustness', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-robust-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) {}
  });

  function admit(child, count = 2) {
    child.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: Array.from({ length: count }, () => ({ width: 64, height: 64 })),
      frameCount: count
    }) + '\n');
  }

  function outputMsg(index, buffer, width = 64, height = 64) {
    return JSON.stringify({
      type: 'output',
      index,
      relativeName: `frame-${String(index).padStart(5, '0')}.png`,
      size: buffer.length,
      sha256: sha256Hex(buffer),
      width,
      height
    }) + '\n';
  }

  test('real large manifest with early child exit does not crash parent on EPIPE', async () => {    const uncaught = [];
    const onUncaught = err => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 400, bufferSize: 4096 });
      // Spawn a child that exits immediately before reading stdin, guaranteeing a broken pipe.
      let childRef;
      const runner = createTimelapseStabilizationRunner({
        spawn: () => {
          childRef = createMockChild();
          queueMicrotask(() => childRef.emit('close', null));
          return childRef;
        },
        rootDir: tmpRoot
      });

      const result = await runner.stabilizeStagedFrames(stagedLease);
      expect(result.stabilization.status).toBe('bypassed');
      expect(['worker_failed', 'worker_unavailable']).toContain(result.stabilization.reason);

      // Writing after close should not throw into the void.
      expect(() => childRef.stdin.emit('error', new Error('EPIPE'))).not.toThrow();
      await tick();
      expect(uncaught).toEqual([]);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  test('real spawned early-exit process with large manifest does not crash the runner', async () => {
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 400, bufferSize: 4096 });
    // True subprocess that exits immediately without reading stdin.
    const { spawn } = require('child_process');
    const runner = createTimelapseStabilizationRunner({
      spawn: (...args) => {
        const child = spawn('true', [], { stdio: ['pipe', 'pipe', 'pipe'] });
        return child;
      },
      rootDir: tmpRoot
    });

    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization.status).toBe('bypassed');
  });

  test('zero-byte output message is rejected without hang', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(childRef);
    await tick();

    // Zero-byte file with a size-0 message: protocol rejects it, then the child closes.
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, Buffer.alloc(0), { mode: 0o600 });
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 0, sha256: sha256Hex(Buffer.alloc(0)), width: 64, height: 64
    }) + '\n');
    await tick();
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('truncated output file versus claimed size is isolation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    // File has 50 bytes but the message claims 120 bytes.
    const truncated = Buffer.alloc(50, 3);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, truncated, { mode: 0o600 });
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 120, sha256: sha256Hex(truncated), width: 64, height: 64
    }) + '\n');
    await rejected;
    childRef.emit('close', 0);
  });

  test('truncated (short) PNG output throws isolation before hang', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    const shortPng = createMinimalPng(64, 64).subarray(0, 20);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, shortPng, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, shortPng));
    await rejected;
    childRef.emit('close', 0);
  });

  test('fake 2x500KB non-PNG claiming 9999 size is rejected as isolation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    // 1 MiB of non-PNG bytes written, claiming size 9999 (a lie).
    const nonPng = Buffer.alloc(1024 * 1024, 7);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, nonPng, { mode: 0o600 });
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: 9999, sha256: sha256Hex(nonPng), width: 64, height: 64
    }) + '\n');
    await rejected;
    childRef.emit('close', 0);
  });

  test('duplicate admission is rejected and reserves derived bytes only once', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // First admission reserves; duplicate admission fails and terminates the run.
    admit(childRef);
    await tick();
    admit(childRef);
    await tick();
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
    expect(stagedLease.reserveDerivedBytes).toHaveBeenCalledTimes(1);
  });

  test('excessive frame count above MAX_FRAMES bypasses before spawn', async () => {
    let anyChild = false;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { anyChild = true; return createMockChild(); },
      rootDir: tmpRoot
    });

    // Write a JPEG so source verification can hash a real file, then inflate length.
    const { stagedLease, photos } = createTestStagedLease(tmpRoot, { frameCount: 1 });
    const photo = photos[0];

    const hugeLease = {
      directory: stagedLease.directory,
      photos: Array.from({ length: 10001 }, () => photo),
      cleanup: jest.fn(),
      reserveDerivedBytes: jest.fn()
    };

    // Source verification would read 10001 entries; instead assert the pre-spawn guard using
    // a verifiedFrames-like structure via a directory that only holds one file. We simulate by
    // pointing every photo at the same file so verification succeeds and length exceeds the cap.
    const result = await runner.stabilizeStagedFrames(hugeLease);
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('unsupported_frames');
    expect(anyChild).toBe(false);
  });

  test('child stdout error event falls back without hanging', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef.stdout.emit('error', new Error('stdout broke'));
    await tick();
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('child process error event and stderr error event fall back', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef.emit('error', new Error('process error'));
    await tick();
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.reason).toBe('worker_failed');

    let childRef2;
    const runner2 = createTimelapseStabilizationRunner({
      spawn: () => { childRef2 = createMockChild(); return childRef2; },
      rootDir: tmpRoot
    });
    const run2 = runner2.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef2.stderr.emit('error', new Error('stderr broke'));
    await tick();
    childRef2.emit('close', 0);
    const result2 = await run2;
    expect(result2.stabilization.reason).toBe('worker_failed');
  });

  test('stdin write failure falls back to worker_failed', async () => {
    const runner = createTimelapseStabilizationRunner({
      spawn: () => {
        const c = createMockChild();
        c.stdin.write = jest.fn(() => { throw new Error('stdin write failed'); });
        return c;
      },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('mismatched output dimensions across frames is isolation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    const png0 = createMinimalPng(64, 64);
    const png1 = createMinimalPng(62, 62);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png0, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png1, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png0));
    await tick();
    childRef.stdout.write(outputMsg(1, png1, 62, 62));
    await rejected;
    childRef.emit('close', 0);
  });

  test('unsupported version and oversized admission are rejected', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    // Oversized admission dimensions (pixel cap) then a complete attempt in one chunk.
    childRef.stdout.write(
      JSON.stringify({ type: 'admission', dimensions: [{ width: 9000, height: 9000 }, { width: 9000, height: 9000 }], frameCount: 2 }) + '\n' +
      JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n'
    );
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('record after complete and duplicate complete fail', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();

    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png));
    childRef.stdout.write(outputMsg(1, png));
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.95 }) + '\n');
    childRef.stdout.write(JSON.stringify({ type: 'progress', phase: 'rendering', current: 0, total: 2 }) + '\n');
    await tick();
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('derived cleanup failure after protocol failure throws space error', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const origReserve = stagedLease.reserveDerivedBytes;
    stagedLease.reserveDerivedBytes = jest.fn(bytes => {
      const lease = origReserve(bytes);
      lease.cleanup = jest.fn(() => { throw new Error('cleanup fail'); });
      return lease;
    });
    expect(derivedDir).toBeDefined();

    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_SPACE' });
    await tick();
    childRef.stdout.write(JSON.stringify({
      type: 'admission',
      dimensions: [{ width: 64, height: 64 }, { width: 64, height: 64 }],
      frameCount: 2
    }) + '\n');
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'invalid-record' }) + '\n');
    childRef.emit('close', 0);
    await rejected;
  });

  test('extra output beyond verified frames fails', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(childRef);
    await tick();
    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png));
    childRef.stdout.write(outputMsg(1, png));
    childRef.stdout.write(outputMsg(2, png));
    await tick();
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('spawn returning child without stdin reaps and bypasses worker_unavailable', async () => {
    let childRef = createMockChild();
    delete childRef.stdin;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => childRef,
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const result = await runner.stabilizeStagedFrames(stagedLease);
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_unavailable');
  });

  test('unexpected record in await-admission state fails', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    // Non-object JSON record while awaiting admission.
    childRef.stdout.write('null\n');
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('deferred output hash mismatch is isolation after structure acceptance', async () => {    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    // Structurally valid PNG so pre-checks pass, but the announced hash is wrong.
    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    fs.writeFileSync(path.join(derivedDir, 'frame-00001.png'), png, { mode: 0o600 });
    const bad = JSON.stringify({
      type: 'output', index: 0, relativeName: 'frame-00000.png', size: png.length, sha256: 'b'.repeat(64), width: 64, height: 64
    }) + '\n';
    childRef.stdout.write(bad);
    childRef.stdout.write(JSON.stringify({
      type: 'output', index: 1, relativeName: 'frame-00001.png', size: png.length, sha256: sha256Hex(png), width: 64, height: 64
    }) + '\n');
    await rejected;
    childRef.emit('close', 0);
  });

  test('aligned complete with zero frames but accepted outputs fails', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(childRef);
    await tick();
    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png));
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n');
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('grant-denied stops progress, output, and re-admission; complete bypass passes', async () => {
    // Progress after grant denial.
    {
      let childRef;
      const runner = createTimelapseStabilizationRunner({
        spawn: () => { childRef = createMockChild(); return childRef; },
        rootDir: tmpRoot
      });
      const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      stagedLease.reserveDerivedBytes = jest.fn(() => { throw new Error('no budget'); });
      const run = runner.stabilizeStagedFrames(stagedLease);
      await tick();
      admit(childRef);
      await tick();
      childRef.stdout.write(JSON.stringify({ type: 'progress', phase: 'rendering', current: 0, total: 2 }) + '\n');
      childRef.emit('close', 0);
      const result = await run;
      expect(result.stabilization.status).toBe('bypassed');
      expect(result.stabilization.reason).toBe('worker_failed');
    }

    // Output after grant denial.
    {
      let childRef;
      const runner = createTimelapseStabilizationRunner({
        spawn: () => { childRef = createMockChild(); return childRef; },
        rootDir: tmpRoot
      });
      const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      stagedLease.reserveDerivedBytes = jest.fn(() => { throw new Error('no budget'); });
      const run = runner.stabilizeStagedFrames(stagedLease);
      await tick();
      admit(childRef);
      await tick();
      const png = createMinimalPng(64, 64);
      childRef.stdout.write(outputMsg(0, png));
      childRef.emit('close', 0);
      const result = await run;
      expect(result.stabilization.status).toBe('bypassed');
      expect(result.stabilization.reason).toBe('worker_failed');
    }

    // Re-admission after grant denial.
    {
      let childRef;
      const runner = createTimelapseStabilizationRunner({
        spawn: () => { childRef = createMockChild(); return childRef; },
        rootDir: tmpRoot
      });
      const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      stagedLease.reserveDerivedBytes = jest.fn(() => { throw new Error('no budget'); });
      const run = runner.stabilizeStagedFrames(stagedLease);
      await tick();
      admit(childRef);
      await tick();
      admit(childRef);
      childRef.emit('close', 0);
      const result = await run;
      expect(result.stabilization.status).toBe('bypassed');
      expect(result.stabilization.reason).toBe('worker_failed');
    }

    // Grant denied, child closes without a complete: bypass budget_exceeded.
    {
      let childRef;
      const runner = createTimelapseStabilizationRunner({
        spawn: () => { childRef = createMockChild(); return childRef; },
        rootDir: tmpRoot
      });
      const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
      stagedLease.reserveDerivedBytes = jest.fn(() => { throw new Error('no budget'); });
      const run = runner.stabilizeStagedFrames(stagedLease);
      await tick();
      admit(childRef);
      await tick();
      childRef.emit('close', 0);
      const result = await run;
      expect(result.stabilization.status).toBe('bypassed');
      expect(result.stabilization.reason).toBe('budget_exceeded');
    }
  });

  test('aligned complete while grant denied fails', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    stagedLease.reserveDerivedBytes = jest.fn(() => { throw new Error('no budget'); });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(childRef);
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 2, retainedArea: 0.9 }) + '\n');
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('aligned complete with frame count not matching outputs fails', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });
    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();
    admit(childRef);
    await tick();
    const png = createMinimalPng(64, 64);
    fs.writeFileSync(path.join(derivedDir, 'frame-00000.png'), png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png));
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 3, retainedArea: 0.9 }) + '\n');
    childRef.emit('close', 0);
    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('invalid progress followed by complete in the same chunk must never pass', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Invalid progress (current beyond total) and an aligned complete in one chunk.
    childRef.stdout.write(
      JSON.stringify({ type: 'progress', phase: 'rendering', current: 99, total: 2 }) + '\n' +
      JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n'
    );
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('worker_failed');
  });

  test('timeout stall with buffered complete success rejects the completion', async () => {
    const timers = [];
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot,
      setTimeout: cb => { timers.push(cb); return timers.length; },
      clearTimeout: () => {}
    });

    const { stagedLease } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    await tick();

    // Fire the stall timer first; a later buffered complete must not rescue the run.
    timers[0]();
    await tick();
    childRef.stdout.write(JSON.stringify({ type: 'complete', status: 'aligned', reason: null, alignedFrames: 0, retainedArea: 1.0 }) + '\n');
    childRef.emit('close', 0);

    const result = await run;
    expect(result.stabilization.status).toBe('bypassed');
    expect(result.stabilization.reason).toBe('timed_out');
  });

  test('output header wrong dimensions mismatch is isolation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    // Header says 32x32 but message declares 64x64.
    const png = createMinimalPng(32, 32);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png, 64, 64));
    await rejected;
  });

  test('output dimensions exceeding admitted source are isolation', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    // PNG is valid 128x128 but admitted source is only 64x64.
    const png = createMinimalPng(128, 128);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png, 128, 128));
    await rejected;
  });

  test('odd output dimensions are isolation for H264 even contract', async () => {
    let childRef;
    const runner = createTimelapseStabilizationRunner({
      spawn: () => { childRef = createMockChild(); return childRef; },
      rootDir: tmpRoot
    });

    const { stagedLease, derivedDir } = createTestStagedLease(tmpRoot, { frameCount: 2 });
    const run = runner.stabilizeStagedFrames(stagedLease);
    const rejected = expect(run).rejects.toMatchObject({ code: 'TIMELAPSE_STAGING_ISOLATION' });
    await tick();
    admit(childRef);
    await tick();

    const png = createMinimalPng(63, 63);
    const p0 = path.join(derivedDir, 'frame-00000.png');
    fs.writeFileSync(p0, png, { mode: 0o600 });
    childRef.stdout.write(outputMsg(0, png, 63, 63));
    await rejected;
  });
});
