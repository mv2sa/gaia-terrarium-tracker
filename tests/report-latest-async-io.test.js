'use strict';

const fs = require('fs');
const path = require('path');
const {
  sameIdentity,
  inspectDestination,
  reportError
} = require('../lib/report-artifact-io');
const { resolveLimit, waitForDrainOrClose } = require('../lib/report-wire-handles');
const { createTempDir, cleanupTempDir } = require('./helpers/report-io-fixture');

describe('report-latest-async-io utility helpers', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('sameIdentity compares dev and ino losslessly across strings, numbers and bigints', () => {
    expect(sameIdentity(null, null)).toBe(true);
    expect(sameIdentity(null, { dev: 1, ino: 2 })).toBe(false);
    expect(sameIdentity({ dev: 1, ino: 2 }, null)).toBe(false);
    expect(sameIdentity({ dev: 1, ino: 2 }, { dev: 1, ino: 2 })).toBe(true);
    expect(sameIdentity({ dev: 1, ino: 2 }, { dev: 1, ino: 3 })).toBe(false);
    expect(sameIdentity({ dev: BigInt(1), ino: BigInt(2) }, { dev: 1, ino: 2 })).toBe(true);
  });

  test('reportError assigns code and status with full REPORT_ prefix', () => {
    const err = reportError('SAVE_FAILED', 'Custom message', 500, new Error('cause'));
    expect(err.code).toBe('REPORT_SAVE_FAILED');
    expect(err.status).toBe(500);
    expect(err.cause).toBeTruthy();
    const errPrefixed = reportError('REPORT_PATH_UNSAFE');
    expect(errPrefixed.code).toBe('REPORT_PATH_UNSAFE');
    const errNoMessage = reportError('TEST');
    expect(errNoMessage.message).toBe('REPORT_TEST');
  });

  test('resolveLimit rejects non-positive safe integers', () => {
    expect(resolveLimit(undefined, 100, 'test')).toBe(100);
    expect(resolveLimit(50, 100, 'test')).toBe(50);
    expect(() => resolveLimit(0, 100, 'quota')).toThrow('REPORT_SAVE_FAILED');
    expect(() => resolveLimit(-5, 100, 'quota')).toThrow('REPORT_SAVE_FAILED');
    expect(() => resolveLimit(NaN, 100, 'quota')).toThrow('REPORT_SAVE_FAILED');
  });

  test('waitForDrainOrClose settles immediately if res is already destroyed or ended', async () => {
    await expect(waitForDrainOrClose({ destroyed: true })).resolves.toBeUndefined();
    await expect(waitForDrainOrClose({ writableEnded: true })).resolves.toBeUndefined();
    await expect(waitForDrainOrClose(null)).resolves.toBeUndefined();
  });

  test('waitForDrainOrClose handles multiple events idempotently', async () => {
    const { EventEmitter } = require('events');
    const emitter = new EventEmitter();
    const p = waitForDrainOrClose(emitter);
    emitter.emit('drain');
    emitter.emit('close');
    await p;
  });

  test('inspectDestination returns null for ENOENT and throws for unsafe files', () => {
    const sub = path.join(tempDir, 'sub');
    fs.mkdirSync(sub, { mode: 0o700 });
    const dirFd = fs.openSync(sub, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      expect(inspectDestination(fs, path, dirFd, 'nonexistent')).toBeNull();
      const unsafeFile = path.join(sub, 'unsafe.txt');
      fs.writeFileSync(unsafeFile, 'data', { mode: 0o666 });
      fs.chmodSync(unsafeFile, 0o666);
      expect(() => inspectDestination(fs, path, dirFd, 'unsafe.txt')).toThrow('REPORT_PATH_UNSAFE');
    } finally {
      fs.closeSync(dirFd);
    }
  });
});
