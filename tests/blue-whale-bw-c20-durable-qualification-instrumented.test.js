'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  runQualificationProcess
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-instrumented');
const {
  attributeTrace,
  normalizeTraceResumes
} = require('../tools/blue-whale/bw-c20-durable-admission/qualification-trace');

describe('BW-C20 Qualification Instrumented Process Runner', () => {
  let tmpRoot;
  let originalUmask;

  beforeEach(() => {
    originalUmask = process.umask(0o022);
    const tmpBase = process.env.TMPDIR || os.tmpdir();
    tmpRoot = fs.mkdtempSync(path.join(tmpBase, 'bw-c20-inst-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    process.umask(originalUmask);
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    jest.restoreAllMocks();
  });

  test('genuine runQualificationProcess with normal umask 022 preallocates 0600 logs and collects positive GNU metrics', async () => {
    const scratchDir = path.join(tmpRoot, 'scratch');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    const sourceDir = path.join(tmpRoot, 'source');
    fs.mkdirSync(sourceDir, { mode: 0o700 });
    const sourceFile = path.join(sourceDir, 'payload-42.dat');
    fs.writeFileSync(sourceFile, Buffer.alloc(42, 0x42));

    const result = await runQualificationProcess({
      command: process.execPath,
      args: [
        '-e',
        `const fs = require('fs'); const data = fs.readFileSync(${JSON.stringify(sourceFile)}); if (data.length !== 42) process.exit(1);`
      ],
      cwd: scratchDir,
      scratchDir,
      timeoutMs: 10000,
      traceMode: 'classic'
    });

    expect(result.execResult.code).toBe(0);
    expect(fs.existsSync(result.traceFile)).toBe(true);
    expect(fs.existsSync(result.timeFile)).toBe(true);

    const traceStat = fs.statSync(result.traceFile);
    const timeStat = fs.statSync(result.timeFile);
    expect(traceStat.mode & 0o777).toBe(0o600);
    expect(timeStat.mode & 0o777).toBe(0o600);

    expect(result.timeMetrics).not.toBeNull();
    expect(typeof result.timeMetrics.elapsed_s).toBe('number');
    expect(result.timeMetrics.elapsed_s).toBeGreaterThanOrEqual(0);
    expect(typeof result.timeMetrics.max_rss_kb).toBe('number');
    expect(result.timeMetrics.max_rss_kb).toBeGreaterThan(0);

    const traceContent = fs.readFileSync(result.traceFile, 'utf8');
    const normalized = normalizeTraceResumes(traceContent);
    expect(normalized.status).toBe('COMPLETE');
    const attr = attributeTrace(normalized.text, { sourceBoundaries: [sourceDir] });
    expect(attr.status).toBe('COMPLETE');
    expect(attr.sourceReadsBytes).toBe(42);
    expect(attr.sourceReadsCount).toBe(1);
  });

  test('random nonce collision fails closed and refuses overwrite', async () => {
    const scratchDir = path.join(tmpRoot, 'scratch-collision');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    const fixedNonce = 'aabbccddeeff';
    jest.spyOn(crypto, 'randomBytes').mockReturnValue(Buffer.from(fixedNonce, 'hex'));

    const collidingTracePath = path.join(scratchDir, `trace-${fixedNonce}.log`);
    fs.writeFileSync(collidingTracePath, 'UNTOUCHED_TRACE_CONTENT\n', { mode: 0o600 });

    await expect(
      runQualificationProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0);'],
        cwd: scratchDir,
        scratchDir,
        timeoutMs: 5000,
        traceMode: 'default'
      })
    ).rejects.toThrow();

    expect(fs.readFileSync(collidingTracePath, 'utf8')).toBe('UNTOUCHED_TRACE_CONTENT\n');

    fs.unlinkSync(collidingTracePath);

    const collidingTimePath = path.join(scratchDir, `time-${fixedNonce}.log`);
    fs.writeFileSync(collidingTimePath, 'UNTOUCHED_TIME_CONTENT\n', { mode: 0o600 });

    await expect(
      runQualificationProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0);'],
        cwd: scratchDir,
        scratchDir,
        timeoutMs: 5000,
        traceMode: 'default'
      })
    ).rejects.toThrow();

    expect(fs.readFileSync(collidingTimePath, 'utf8')).toBe('UNTOUCHED_TIME_CONTENT\n');
  });

  test('scratchDir security validation enforces canonical caller-owned 0700 paths', async () => {
    const scratchDir = path.join(tmpRoot, 'scratch-sec');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    fs.chmodSync(scratchDir, 0o755);
    await expect(
      runQualificationProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0);'],
        cwd: scratchDir,
        scratchDir,
        timeoutMs: 5000,
        traceMode: 'default'
      })
    ).rejects.toThrow(/permissions must be 0700/);

    fs.chmodSync(scratchDir, 0o700);

    const symlinkScratch = path.join(tmpRoot, 'symlink-scratch');
    fs.symlinkSync(scratchDir, symlinkScratch);
    await expect(
      runQualificationProcess({
        command: process.execPath,
        args: ['-e', 'process.exit(0);'],
        cwd: scratchDir,
        scratchDir: symlinkScratch,
        timeoutMs: 5000,
        traceMode: 'default'
      })
    ).rejects.toThrow(/symlink or alias forbidden/);
  });
});
