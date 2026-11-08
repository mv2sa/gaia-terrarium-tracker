'use strict';

const { EventEmitter } = require('node:events');
const {
  createJsonLineReader,
  createChildMonitor,
  nextChildMessage,
  settleOwnedChild
} = require('./helpers/backup-key-lifecycle-store-concurrency');

function makeClock() {
  let nextId = 0;
  const timers = new Map();
  function setTimer(callback, delay) {
    nextId++;
    timers.set(nextId, { callback, delay });
    return nextId;
  }
  function clearTimer(id) { timers.delete(id); }
  async function runNext() {
    const [id, timer] = timers.entries().next().value || [];
    if (!timer) throw new Error('no fake timer is pending');
    timers.delete(id);
    timer.callback();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    return timer.delay;
  }
  return Object.freeze({ setTimer, clearTimer, runNext,
    get pendingCount() { return timers.size; },
    get pendingDelays() { return [...timers.values()].map(timer => timer.delay); } });
}

function makeFakeChild() {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killedSignals = [];
  child.stdin = new EventEmitter();
  child.kill = signal => { child.killedSignals.push(signal); return true; };
  return child;
}

function emitExit(child, code, signal = null) {
  child.exitCode = code;
  child.signalCode = signal;
  child.emit('exit', code, signal);
}

function disposeReader(reader, stream) {
  reader.dispose();
  expect(stream.listenerCount('data')).toBe(0);
  expect(stream.listenerCount('end')).toBe(0);
  expect(stream.listenerCount('error')).toBe(0);
  expect(stream.listenerCount('close')).toBe(0);
}

test('bounded JSON reader parses split and queued worker metadata', async () => {
  const stream = new EventEmitter();
  const clock = makeClock();
  const reader = createJsonLineReader(stream, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const first = reader.next({ timeoutMs: 20 });
  const firstResult = expect(first).resolves.toEqual({ type: 'commit-ready', journalPresent: true });
  stream.emit('data', Buffer.from('{"type":"commit-'));
  stream.emit('data', Buffer.from('ready","journalPresent":true}\n{"type":"claim-complete","changed":true}\n'));
  await firstResult;
  await expect(reader.next()).resolves.toEqual({ type: 'claim-complete', changed: true });
  expect(clock.pendingCount).toBe(0);
  disposeReader(reader, stream);
});

test('no-first-message deadline rejects and clears its timer and stream listeners', async () => {
  const stream = new EventEmitter();
  const clock = makeClock();
  const reader = createJsonLineReader(stream, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const pending = reader.next({ timeoutMs: 7 });
  const rejection = expect(pending).rejects.toMatchObject({ code: 'C07C_OUTPUT_TIMEOUT' });
  expect(clock.pendingDelays).toEqual([7]);
  await clock.runNext();
  await rejection;
  expect(clock.pendingCount).toBe(0);
  disposeReader(reader, stream);
});

test('malformed lines, oversized lines, and bounded output queues fail closed', async () => {
  const malformedStream = new EventEmitter();
  const malformedReader = createJsonLineReader(malformedStream);
  const malformed = malformedReader.next({ timeoutMs: 20 });
  const malformedRejection = expect(malformed).rejects.toMatchObject({ code: 'C07C_OUTPUT_MALFORMED' });
  malformedStream.emit('data', Buffer.from('{bad}\n'));
  await malformedRejection;
  disposeReader(malformedReader, malformedStream);

  const lineStream = new EventEmitter();
  const lineReader = createJsonLineReader(lineStream, { maxLineBytes: 4 });
  lineStream.emit('data', Buffer.from('12345\n'));
  await expect(lineReader.next()).rejects.toMatchObject({ code: 'C07C_OUTPUT_LIMIT' });
  disposeReader(lineReader, lineStream);

  const queueStream = new EventEmitter();
  const queueReader = createJsonLineReader(queueStream, { maxQueuedMessages: 1 });
  queueStream.emit('data', Buffer.from('1\n2\n'));
  await expect(queueReader.next()).rejects.toMatchObject({ code: 'C07C_OUTPUT_LIMIT' });
  disposeReader(queueReader, queueStream);

  const bytesStream = new EventEmitter();
  const bytesReader = createJsonLineReader(bytesStream, { maxOutputBytes: 3 });
  bytesStream.emit('data', Buffer.from('1\n2\n'));
  await expect(bytesReader.next()).rejects.toMatchObject({ code: 'C07C_OUTPUT_LIMIT' });
  disposeReader(bytesReader, bytesStream);
});

test('partial EOF, clean EOF, and stream errors reject pending reads', async () => {
  const partialStream = new EventEmitter();
  const partialReader = createJsonLineReader(partialStream);
  const partial = partialReader.next({ timeoutMs: 20 });
  const partialRejection = expect(partial).rejects.toMatchObject({ code: 'C07C_OUTPUT_EOF' });
  partialStream.emit('data', Buffer.from('{"type":'));
  partialStream.emit('end');
  await partialRejection;
  disposeReader(partialReader, partialStream);

  const eofStream = new EventEmitter();
  const eofReader = createJsonLineReader(eofStream);
  const eof = eofReader.next({ timeoutMs: 20 });
  const eofRejection = expect(eof).rejects.toMatchObject({ code: 'C07C_OUTPUT_EOF' });
  eofStream.emit('end');
  await eofRejection;
  disposeReader(eofReader, eofStream);

  const errorStream = new EventEmitter();
  const errorReader = createJsonLineReader(errorStream);
  const failed = errorReader.next({ timeoutMs: 20 });
  const streamRejection = expect(failed).rejects.toMatchObject({ code: 'C07C_OUTPUT_ERROR' });
  errorStream.emit('error', new Error('private stream detail'));
  await streamRejection;
  disposeReader(errorReader, errorStream);
});

test('child completion waits for close rather than exit and clears its deadline', async () => {
  const child = makeFakeChild();
  const clock = makeClock();
  const monitor = createChildMonitor(child, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const pending = monitor.waitForExit({ timeoutMs: 9 });
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });
  emitExit(child, 0);
  await Promise.resolve();
  expect(settled).toBe(false);
  child.emit('close', 0, null);
  await expect(pending).resolves.toBe(0);
  expect(monitor.isClosed).toBe(true);
  expect(monitor.closeRecord).toEqual({ code: 0, signal: null });
  expect(clock.pendingCount).toBe(0);
  monitor.dispose();
  expect(child.listenerCount('error')).toBe(0);
  expect(child.listenerCount('exit')).toBe(0);
  expect(child.listenerCount('close')).toBe(0);
  expect(child.stdin.listenerCount('error')).toBe(0);
});

test('early child close and child errors reject a pending message read', async () => {
  const closeStream = new EventEmitter();
  const closeReader = createJsonLineReader(closeStream);
  const earlyChild = makeFakeChild();
  const earlyMonitor = createChildMonitor(earlyChild);
  const early = nextChildMessage(closeReader, earlyMonitor, { timeoutMs: 20 });
  const earlyRejection = expect(early).rejects.toMatchObject({ code: 'C07C_CHILD_EARLY_CLOSE' });
  emitExit(earlyChild, 2);
  earlyChild.emit('close', 2, null);
  await earlyRejection;
  disposeReader(closeReader, closeStream);
  earlyMonitor.dispose();

  const errorStream = new EventEmitter();
  const errorReader = createJsonLineReader(errorStream);
  const errorChild = makeFakeChild();
  const errorMonitor = createChildMonitor(errorChild);
  const pending = nextChildMessage(errorReader, errorMonitor, { timeoutMs: 20 });
  const errorRejection = expect(pending).rejects.toMatchObject({ code: 'C07C_CHILD_ERROR' });
  errorChild.emit('error', new Error('private child detail'));
  await errorRejection;
  const close = errorMonitor.waitForClose({ timeoutMs: 11 });
  const closeResult = expect(close).resolves.toEqual({ code: 1, signal: null });
  emitExit(errorChild, 1);
  errorChild.emit('close', 1, null);
  await closeResult;
  disposeReader(errorReader, errorStream);
  errorMonitor.dispose();
});

test('owned child cleanup accepts late close after SIGTERM and SIGKILL only for that child', async () => {
  const child = makeFakeChild();
  const unrelated = makeFakeChild();
  const clock = makeClock();
  const monitor = createChildMonitor(child, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  let releases = 0;
  const settling = settleOwnedChild(monitor, { releaseInput: () => { releases++; },
    releaseGraceMs: 3, terminateGraceMs: 4, killGraceMs: 5 });
  expect(releases).toBe(1);
  await clock.runNext();
  expect(child.killedSignals).toEqual(['SIGTERM']);
  await clock.runNext();
  expect(child.killedSignals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(unrelated.killedSignals).toEqual([]);
  emitExit(child, null, 'SIGKILL');
  child.emit('close', null, 'SIGKILL');
  await expect(settling).resolves.toEqual({ code: null, signal: 'SIGKILL' });
  expect(monitor.isClosed).toBe(true);
  expect(clock.pendingCount).toBe(0);
  monitor.dispose();
});

test('owned cleanup fails when authoritative close remains unconfirmed after bounded kill grace', async () => {
  const child = makeFakeChild();
  const clock = makeClock();
  const monitor = createChildMonitor(child, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const settling = settleOwnedChild(monitor, { releaseInput() {},
    releaseGraceMs: 2, terminateGraceMs: 3, killGraceMs: 4 });
  const rejection = expect(settling).rejects.toMatchObject({ code: 'C07C_CHILD_UNSETTLED' });
  await clock.runNext();
  await clock.runNext();
  await clock.runNext();
  await rejection;
  expect(child.killedSignals).toEqual(['SIGTERM', 'SIGKILL']);
  expect(monitor.isClosed).toBe(false);
  expect(clock.pendingCount).toBe(0);
  monitor.dispose();
});

test('owned child that closes after input release is not signalled', async () => {
  const child = makeFakeChild();
  const clock = makeClock();
  const monitor = createChildMonitor(child, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  let releases = 0;
  const settling = settleOwnedChild(monitor, { releaseInput: () => { releases++; }, releaseGraceMs: 6 });
  emitExit(child, 0);
  child.emit('close', 0, null);
  await expect(settling).resolves.toEqual({ code: 0, signal: null });
  expect(releases).toBe(1);
  expect(child.killedSignals).toEqual([]);
  expect(clock.pendingCount).toBe(0);
  monitor.dispose();
});
