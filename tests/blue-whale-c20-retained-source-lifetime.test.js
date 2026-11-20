'use strict';

const fs = require('fs');
const path = require('path');
const {
  installRetainedSourceView,
  loadHistorical,
  runWithRetainedSourceView
} = require('./helpers/blue-whale-c20-retained-source-view');

const REPO_ROOT = path.resolve(__dirname, '..');
const TARGET = path.join(REPO_ROOT, 'package.json');

function installControlledLiveReader() {
  const originalReader = fs.readFileSync;
  const liveBytes = Buffer.from('controlled live package bytes');
  const calls = [];
  const reader = function controlledLiveRead(target, ...args) {
    if (typeof target === 'string' && path.resolve(target) === TARGET) {
      calls.push({ receiver: this, args: [target, ...args] });
      const options = args[0];
      const encoding = typeof options === 'string' ? options : options?.encoding;
      return encoding ? liveBytes.toString(encoding) : Buffer.from(liveBytes);
    }
    return originalReader.call(this, target, ...args);
  };
  fs.readFileSync = reader;
  return { originalReader, reader, liveBytes, calls };
}

test('Jest restore replay cannot reactivate disposed retained source bytes', () => {
  const originalReader = fs.readFileSync;
  const live = installControlledLiveReader();
  let dispose;
  let retainedReader;
  try {
    const pinnedBytes = loadHistorical('package.json');
    dispose = installRetainedSourceView();
    retainedReader = fs.readFileSync;
    const activeBuffer = fs.readFileSync(TARGET);
    const activeText = fs.readFileSync(TARGET, 'utf8');
    expect(Buffer.isBuffer(activeBuffer) && activeBuffer.equals(pinnedBytes)).toBe(true);
    expect(activeText === pinnedBytes.toString('utf8')).toBe(true);
    expect(live.calls.filter(call => call.args[0] === TARGET)).toHaveLength(0);

    const spy = jest.spyOn(fs, 'readFileSync');
    spy.mockRestore();
    expect(fs.readFileSync).toBe(retainedReader);
    expect(fs.readFileSync(TARGET).equals(pinnedBytes)).toBe(true);

    dispose();
    jest.restoreAllMocks();

    // Whether teardown reinstalls the old wrapper or not, neither reference may serve retained bytes.
    expect(retainedReader.call(fs, TARGET).equals(live.liveBytes)).toBe(true);
    expect(fs.readFileSync(TARGET).equals(live.liveBytes)).toBe(true);
    const options = { encoding: 'utf8', flag: 'r' };
    const extraArgument = 'forward all arguments';
    expect(fs.readFileSync(TARGET, options, extraArgument)).toBe(live.liveBytes.toString('utf8'));
    const delegated = live.calls[live.calls.length - 1];
    expect(delegated.receiver).toBe(fs);
    expect(delegated.args).toEqual([TARGET, options, extraArgument]);

    dispose();
    expect(fs.readFileSync(TARGET).equals(live.liveBytes)).toBe(true);
  } finally {
    try {
      jest.restoreAllMocks();
      if (dispose) dispose();
    } finally { fs.readFileSync = originalReader; }
  }
});

test('out-of-order nested disposal preserves successors and revokes captured readers', () => {
  const originalReader = fs.readFileSync;
  const live = installControlledLiveReader();
  let disposeOuter;
  let disposeInner;
  let outerReader;
  let innerReader;
  try {
    const pinnedBytes = loadHistorical('package.json');
    disposeOuter = installRetainedSourceView();
    outerReader = fs.readFileSync;
    disposeInner = installRetainedSourceView();
    innerReader = fs.readFileSync;

    disposeOuter();
    expect(fs.readFileSync).toBe(innerReader);
    expect(fs.readFileSync(TARGET).equals(pinnedBytes)).toBe(true);

    disposeInner();
    expect(fs.readFileSync(TARGET).equals(live.liveBytes)).toBe(true);
    expect(outerReader.call(fs, TARGET).equals(live.liveBytes)).toBe(true);
    expect(innerReader.call(fs, TARGET).equals(live.liveBytes)).toBe(true);

    disposeOuter();
    disposeInner();
    expect(fs.readFileSync(TARGET).equals(live.liveBytes)).toBe(true);
  } finally {
    try {
      if (disposeInner) disposeInner();
    } finally {
      try {
        if (disposeOuter) disposeOuter();
      } finally { fs.readFileSync = originalReader; }
    }
  }
});

test('sync throws and async rejection revoke captured views through runWithRetainedSourceView', async () => {
  const originalReader = fs.readFileSync;
  const live = installControlledLiveReader();
  let syncReader;
  let asyncReader;
  try {
    const pinnedBytes = loadHistorical('package.json');
    const syncFailure = new Error('controlled synchronous failure');
    let caughtSync;
    try {
      runWithRetainedSourceView(() => {
        syncReader = fs.readFileSync;
        expect(fs.readFileSync(TARGET).equals(pinnedBytes)).toBe(true);
        throw syncFailure;
      });
    } catch (error) { caughtSync = error; }
    expect(caughtSync).toBe(syncFailure);
    expect(syncReader.call(fs, TARGET).equals(live.liveBytes)).toBe(true);

    const asyncFailure = new Error('controlled asynchronous failure');
    const rejected = runWithRetainedSourceView(async () => {
      asyncReader = fs.readFileSync;
      expect(fs.readFileSync(TARGET).equals(pinnedBytes)).toBe(true);
      await Promise.resolve();
      throw asyncFailure;
    });
    let caughtAsync;
    try { await rejected; } catch (error) { caughtAsync = error; }
    expect(caughtAsync).toBe(asyncFailure);
    expect(asyncReader.call(fs, TARGET).equals(live.liveBytes)).toBe(true);
  } finally {
    fs.readFileSync = originalReader;
  }
});
