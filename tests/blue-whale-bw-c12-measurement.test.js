'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createC12MeasuredSpawn, boundedFrame } = require('./helpers/blue-whale-c12-measurement');

const binaryPath = path.join(os.tmpdir(), 'missing-c12-unit-restic');
const helperPath = path.join(__dirname, 'helpers', 'blue-whale-c12-wait4.py');
const limits = Object.freeze({
  maxTraceBytes: 4 * 1024 * 1024, maxLineBytes: 65536, maxPendingCalls: 128,
  maxSourceReadBytes: 65536, maxNativeRssBytes: 256 * 1024 * 1024, settlementMs: 1000
});

function scratch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c12-measurement-test-'));
  const sourceRoot = path.join(root, 'source');
  const spoolRoot = path.join(root, 'spool');
  fs.mkdirSync(sourceRoot, { mode: 0o700 });
  fs.chmodSync(sourceRoot, 0o700);
  fs.mkdirSync(spoolRoot, { mode: 0o700 });
  fs.chmodSync(spoolRoot, 0o700);
  return { root, sourceRoot, spoolRoot };
}
function config(dirs, traced = false) {
  return { binaryPath, sourceRoot: dirs.sourceRoot, spoolRoot: dirs.spoolRoot, traced, limits };
}

describe('C12 bounded native measurement primitives', () => {
  test('accepts only exact, bounded started/completed frames', () => {
    const frame = Buffer.from('{"type":"started","pid":21}\n' +
      '{"type":"completed","pid":21,"exitCode":0,"signal":null,"rssBytes":8192,"userCpuUs":2,"systemCpuUs":1}\n');
    expect(boundedFrame(frame).completed.rssBytes).toBe(8192);
    expect(() => boundedFrame(Buffer.from(`${frame.toString()}ignored\n`))).toThrow();
    expect(() => boundedFrame(Buffer.alloc(4097))).toThrow();
  });

  test('refuses a configured missing or unpinned native binary', () => {
    const dirs = scratch();
    try {
      expect(() => createC12MeasuredSpawn(config(dirs))).toThrow('C12_MEASUREMENT_INVALID');
    } finally { fs.rmSync(dirs.root, { recursive: true, force: true }); }
  });

  test.each([
    ['exit 0', 'raise SystemExit(0)', 0, 0],
    ['exit 7', 'raise SystemExit(7)', 7, 7],
    ['signal', 'import os,signal; os.kill(os.getpid(), signal.SIGTERM)', 143, null]
  ])('wait4 reports exact native PID, resource metrics, and %s', (_name, code, expectedExit, frameExit) => {
    const result = spawnSync('/usr/bin/python3', ['-I', '-B', helperPath, '--', '/usr/bin/python3', '-c', code], {
      encoding: 'utf8', timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe']
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(expectedExit);
    const output = result.output[4].toString('ascii');
    const [started, completed] = output.trim().split('\n').map(JSON.parse);
    expect(started.type).toBe('started');
    expect(started.pid).toBe(completed.pid);
    expect(completed.type).toBe('completed');
    expect(completed.exitCode).toBe(frameExit);
    expect(completed.rssBytes).toBeGreaterThan(0);
    expect(completed.userCpuUs).toEqual(expect.any(Number));
    expect(completed.systemCpuUs).toEqual(expect.any(Number));
  });

});
