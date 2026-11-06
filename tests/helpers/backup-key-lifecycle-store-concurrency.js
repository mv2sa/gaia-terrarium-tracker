'use strict';

const MESSAGE_TIMEOUT_MS = 15000;
const CHILD_COMPLETION_TIMEOUT_MS = 15000;
const RELEASE_GRACE_MS = 250;
const TERMINATE_GRACE_MS = 1000;
const KILL_GRACE_MS = 1000;
const MAX_OUTPUT_BYTES = 16384;
const MAX_LINE_BYTES = 4096;
const MAX_QUEUED_BYTES = 8192;
const MAX_QUEUED_MESSAGES = 8;

function harnessError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function validateTimerOptions(setTimer, clearTimer) {
  if (typeof setTimer !== 'function' || typeof clearTimer !== 'function') {
    throw new TypeError('timer functions are required');
  }
}

function createReaderState(stream, options) {
  const setTimer = options.setTimer || setTimeout;
  const clearTimer = options.clearTimer || clearTimeout;
  validateTimerOptions(setTimer, clearTimer);
  const limits = {
    maxOutputBytes: options.maxOutputBytes ?? MAX_OUTPUT_BYTES,
    maxLineBytes: options.maxLineBytes ?? MAX_LINE_BYTES,
    maxQueuedBytes: options.maxQueuedBytes ?? MAX_QUEUED_BYTES,
    maxQueuedMessages: options.maxQueuedMessages ?? MAX_QUEUED_MESSAGES
  };
  if (Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1)) {
    throw new TypeError('reader byte and message limits must be positive integers');
  }
  return { stream, setTimer, clearTimer, limits, buffer: Buffer.alloc(0), outputBytes: 0,
    queuedBytes: 0, ended: false, closed: false, disposed: false, terminalError: null,
    endError: null, pending: null, queue: [], listeners: null };
}

function removeReaderDataListeners(state) {
  state.stream.removeListener('data', state.listeners.onData);
  state.stream.removeListener('end', state.listeners.onEnd);
}

function removeReaderListeners(state) {
  removeReaderDataListeners(state);
  state.stream.removeListener('error', state.listeners.onError);
  state.stream.removeListener('close', state.listeners.onClose);
}

function settleReaderPending(state, method, value) {
  if (!state.pending) return;
  const current = state.pending;
  state.pending = null;
  state.clearTimer(current.timer);
  current[method](value);
}

function failReader(state, error) {
  if (state.terminalError || state.disposed) return;
  state.terminalError = error;
  state.buffer = Buffer.alloc(0);
  state.queue.length = 0;
  state.queuedBytes = 0;
  removeReaderDataListeners(state);
  settleReaderPending(state, 'reject', error);
}

function enqueueReaderValue(state, value, bytes) {
  if (state.pending) {
    settleReaderPending(state, 'resolve', value);
    return;
  }
  if (state.queue.length >= state.limits.maxQueuedMessages ||
      state.queuedBytes + bytes > state.limits.maxQueuedBytes) {
    failReader(state, harnessError('C07C_OUTPUT_LIMIT', 'worker output queue exceeded its bound'));
    return;
  }
  state.queue.push({ value, bytes });
  state.queuedBytes += bytes;
}

function parseReaderLine(state, line) {
  if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
  if (line.length > state.limits.maxLineBytes) {
    failReader(state, harnessError('C07C_OUTPUT_LIMIT', 'worker output line exceeded its byte limit'));
    return;
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    enqueueReaderValue(state, value, line.length);
  } catch (_) {
    failReader(state, harnessError('C07C_OUTPUT_MALFORMED', 'worker output was not one valid JSON line'));
  }
}

function handleReaderData(state, chunk) {
  if (state.disposed || state.terminalError || state.ended) return;
  let bytes;
  try { bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); }
  catch (_) {
    failReader(state, harnessError('C07C_OUTPUT_ERROR', 'worker output chunk was invalid'));
    return;
  }
  if (state.outputBytes + bytes.length > state.limits.maxOutputBytes) {
    failReader(state, harnessError('C07C_OUTPUT_LIMIT', 'worker output exceeded its byte limit'));
    return;
  }
  state.outputBytes += bytes.length;
  state.buffer = Buffer.concat([state.buffer, bytes]);
  let newline;
  while ((newline = state.buffer.indexOf(0x0a)) >= 0 && !state.terminalError) {
    const line = state.buffer.subarray(0, newline);
    state.buffer = state.buffer.subarray(newline + 1);
    parseReaderLine(state, line);
  }
  if (!state.terminalError && state.buffer.length > state.limits.maxLineBytes) {
    failReader(state, harnessError('C07C_OUTPUT_LIMIT', 'worker output line exceeded its byte limit'));
  }
}

function handleReaderEnd(state) {
  if (state.ended) return;
  state.ended = true;
  removeReaderDataListeners(state);
  if (state.buffer.length) {
    failReader(state, harnessError('C07C_OUTPUT_EOF', 'worker output ended inside a JSON line'));
    return;
  }
  state.endError = harnessError('C07C_OUTPUT_EOF', 'worker output ended before the next message');
  settleReaderPending(state, 'reject', state.endError);
  if (state.closed) removeReaderListeners(state);
}

function handleReaderClose(state) {
  if (!state.ended) handleReaderEnd(state);
  state.closed = true;
  removeReaderListeners(state);
}

function nextReaderMessage(state, { timeoutMs = MESSAGE_TIMEOUT_MS } = {}) {
  if (state.queue.length) {
    const item = state.queue.shift();
    state.queuedBytes -= item.bytes;
    return Promise.resolve(item.value);
  }
  if (state.terminalError) return Promise.reject(state.terminalError);
  if (state.disposed) return Promise.reject(harnessError('C07C_READER_DISPOSED', 'worker output reader was disposed'));
  if (state.ended) return Promise.reject(state.endError || harnessError('C07C_OUTPUT_EOF', 'worker output ended'));
  if (state.pending) return Promise.reject(harnessError('C07C_READER_BUSY', 'only one worker message read may be pending'));
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    return Promise.reject(new TypeError('message deadline must be a positive integer'));
  }
  return new Promise((resolve, reject) => {
    const current = { resolve, reject, timer: undefined };
    state.pending = current;
    current.timer = state.setTimer(() => {
      failReader(state, harnessError('C07C_OUTPUT_TIMEOUT', 'worker message deadline expired'));
    }, timeoutMs);
  });
}

function disposeReader(state) {
  if (state.disposed) return;
  state.disposed = true;
  removeReaderListeners(state);
  state.buffer = Buffer.alloc(0);
  state.queue.length = 0;
  state.queuedBytes = 0;
  settleReaderPending(state, 'reject', harnessError('C07C_READER_DISPOSED', 'worker output reader was disposed'));
}

function createJsonLineReader(stream, options = {}) {
  const state = createReaderState(stream, options);
  state.listeners = {
    onData: chunk => handleReaderData(state, chunk),
    onEnd: () => handleReaderEnd(state),
    onError: () => failReader(state, harnessError('C07C_OUTPUT_ERROR', 'worker output stream failed')),
    onClose: () => handleReaderClose(state)
  };
  for (const [event, listener] of Object.entries(state.listeners)) {
    stream.on(event.slice(2).toLowerCase(), listener);
  }
  return Object.freeze({ next: options => nextReaderMessage(state, options),
    dispose: () => disposeReader(state), get isClosed() { return state.closed; } });
}

function createChildMonitor(child, options = {}) {
  const setTimer = options.setTimer || setTimeout;
  const clearTimer = options.clearTimer || clearTimeout;
  validateTimerOptions(setTimer, clearTimer);
  if (!child || typeof child.on !== 'function' || typeof child.removeListener !== 'function' ||
      typeof child.kill !== 'function') throw new TypeError('a child process is required');

  let childError = null;
  let exitRecord = null;
  let closeRecord = null;
  let disposed = false;
  let completionResolve;
  let completionState = null;
  const waiters = new Set();
  const completion = new Promise(resolve => { completionResolve = resolve; });

  function finishCompletion(state) {
    if (completionState) return;
    completionState = Object.freeze(state);
    completionResolve(completionState);
  }

  function settleWaiter(waiter, method, value) {
    if (!waiters.delete(waiter)) return;
    clearTimer(waiter.timer);
    waiter[method](value);
  }

  function onError() {
    childError = harnessError('C07C_CHILD_ERROR', 'worker process emitted an error');
    finishCompletion({ kind: 'error', error: childError });
    for (const waiter of waiters) {
      if (waiter.rejectOnError) settleWaiter(waiter, 'reject', childError);
    }
  }

  function onExit(code, signal) { exitRecord = Object.freeze({ code, signal }); }

  function onClose(code, signal) {
    closeRecord = Object.freeze({ code, signal });
    finishCompletion({ kind: 'close', ...closeRecord });
    for (const waiter of waiters) settleWaiter(waiter, 'resolve', closeRecord);
  }

  function waitForClose({ timeoutMs = TERMINATE_GRACE_MS, rejectOnError = false } = {}) {
    if (rejectOnError && childError) return Promise.reject(childError);
    if (closeRecord) return Promise.resolve(closeRecord);
    if (disposed) return Promise.reject(harnessError('C07C_MONITOR_DISPOSED', 'worker monitor was disposed'));
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      return Promise.reject(new TypeError('child close deadline must be a positive integer'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, rejectOnError, timer: undefined };
      waiters.add(waiter);
      waiter.timer = setTimer(() => {
        settleWaiter(waiter, 'reject', harnessError('C07C_CHILD_CLOSE_TIMEOUT', 'worker close deadline expired'));
      }, timeoutMs);
    });
  }

  function waitForExit({ timeoutMs = CHILD_COMPLETION_TIMEOUT_MS } = {}) {
    if (childError) return Promise.reject(childError);
    return waitForClose({ timeoutMs, rejectOnError: true }).then(record => record.code);
  }

  function isLive() {
    return !disposed && !closeRecord && !exitRecord && child.exitCode === null && child.signalCode === null;
  }

  function terminate(signal) {
    if (!isLive()) return false;
    try { return child.kill(signal); }
    catch (_) { return false; }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    child.removeListener('error', onError);
    child.removeListener('exit', onExit);
    child.removeListener('close', onClose);
    if (child.stdin && typeof child.stdin.removeListener === 'function') {
      child.stdin.removeListener('error', ignoreInputError);
    }
    for (const waiter of waiters) {
      settleWaiter(waiter, 'reject', harnessError('C07C_MONITOR_DISPOSED', 'worker monitor was disposed'));
    }
    finishCompletion({ kind: 'disposed' });
  }

  function ignoreInputError() {}

  child.on('error', onError);
  child.on('exit', onExit);
  child.on('close', onClose);
  if (child.stdin && typeof child.stdin.on === 'function') child.stdin.on('error', ignoreInputError);

  return Object.freeze({ waitForExit, waitForClose, terminate, dispose, completion,
    get isClosed() { return closeRecord !== null; },
    get isLive() { return isLive(); },
    get closeRecord() { return closeRecord; } });
}

async function nextChildMessage(reader, monitor, options = {}) {
  const timeoutMs = options.timeoutMs ?? MESSAGE_TIMEOUT_MS;
  const readResult = reader.next({ timeoutMs }).then(value => ({ kind: 'message', value }),
    error => ({ kind: 'read-error', error }));
  const result = await Promise.race([readResult, monitor.completion]);
  if (result.kind === 'message') return result.value;
  if (result.kind === 'read-error') throw result.error;
  if (result.kind === 'error') {
    reader.dispose();
    throw result.error;
  }
  if (result.kind === 'close') {
    reader.dispose();
    const finalResult = await readResult;
    if (finalResult.kind === 'message') return finalResult.value;
    throw harnessError('C07C_CHILD_EARLY_CLOSE', 'worker closed before sending the expected message');
  }
  reader.dispose();
  throw harnessError('C07C_MONITOR_DISPOSED', 'worker monitor ended before the expected message');
}

async function settleOwnedChild(monitor, options = {}) {
  const releaseInput = options.releaseInput || (() => {});
  const releaseGraceMs = options.releaseGraceMs ?? RELEASE_GRACE_MS;
  const terminateGraceMs = options.terminateGraceMs ?? TERMINATE_GRACE_MS;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  if (monitor.isClosed) return monitor.closeRecord;
  try { releaseInput(); } catch (_) { /* best-effort release before bounded termination */ }
  if (monitor.isClosed) return monitor.closeRecord;
  try { return await monitor.waitForClose({ timeoutMs: releaseGraceMs }); }
  catch (error) {
    if (error.code !== 'C07C_CHILD_CLOSE_TIMEOUT') throw error;
  }
  monitor.terminate('SIGTERM');
  try { return await monitor.waitForClose({ timeoutMs: terminateGraceMs }); }
  catch (error) {
    if (error.code !== 'C07C_CHILD_CLOSE_TIMEOUT') throw error;
  }
  monitor.terminate('SIGKILL');
  try { return await monitor.waitForClose({ timeoutMs: killGraceMs }); }
  catch (error) {
    if (error.code !== 'C07C_CHILD_CLOSE_TIMEOUT') throw error;
    throw harnessError('C07C_CHILD_UNSETTLED', 'worker close was not confirmed after bounded termination');
  }
}

module.exports = Object.freeze({ createJsonLineReader, createChildMonitor, nextChildMessage,
  settleOwnedChild, MESSAGE_TIMEOUT_MS, CHILD_COMPLETION_TIMEOUT_MS });
