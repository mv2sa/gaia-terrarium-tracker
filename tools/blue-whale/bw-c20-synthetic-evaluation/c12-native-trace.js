'use strict';

const path = require('path');
const { TextDecoder } = require('util');
const { parseStraceOutput } = require('../bw-c20-source-proof/meter');

const LIMIT_KEYS = ['maxTraceBytes', 'maxLineBytes', 'maxPendingCalls', 'maxSourceReadBytes'];
const READS = new Set(['read', 'pread64', 'readv', 'preadv', 'preadv2', 'sendfile', 'sendfile64', 'splice', 'copy_file_range']);
const METADATA = new Set(['openat', 'stat', 'statx', 'newfstatat', 'lstat', 'fstat', 'access', 'faccessat', 'faccessat2']);
const MMAP = new Set(['mmap', 'mmap2']);
const URING = new Set(['io_uring_setup', 'io_uring_enter', 'io_uring_register']);
const BENIGN = new Set(['clone', 'clone3', 'fork', 'vfork', 'rt_sigaction', 'rt_sigprocmask', 'brk', 'mprotect']);
const CODES = Object.freeze([
  'C12_TRACE_EMPTY', 'C12_TRACE_MALFORMED', 'C12_TRACE_TRUNCATED', 'C12_TRACE_PENDING',
  'C12_TRACE_UNRESOLVED', 'C12_TRACE_MMAP', 'C12_TRACE_IO_URING', 'C12_TRACE_UNKNOWN_SOURCE',
  'C12_TRACE_EXEC', 'C12_TRACE_TERMINATION', 'C12_TRACE_SOURCE_BUDGET'
]);

function error(code) {
  return Object.assign(new Error(code), { code });
}

function record(value, keys) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw 0;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    if (Reflect.ownKeys(descriptors).some(key => typeof key === 'symbol' || !keys.includes(key)) ||
        keys.some(key => !Object.prototype.hasOwnProperty.call(descriptors, key) ||
          !('value' in descriptors[key]) || !descriptors[key].enumerable)) throw 0;
    return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
  } catch (_) {
    throw error('C12_TRACE_MALFORMED');
  }
}

function safePath(value) {
  return typeof value === 'string' && /^\/[A-Za-z0-9._/-]+$/.test(value) &&
    !value.split('/').includes('..') && path.posix.normalize(value) === value;
}

function safeInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function result(status, bytes, calls, metadata, traceBytes, traceLines, native, reasons) {
  return Object.freeze({
    status,
    sourceReadBytes: status === 'COMPLETE' ? bytes : null,
    sourceReadCalls: calls,
    sourceMetadataCalls: metadata,
    traceBytes,
    traceLines,
    nativeExecObserved: native,
    reasonCodes: Object.freeze([...reasons])
  });
}

/**
 * Input protocol: async iterable of Buffer chunks containing strace 6.19 text
 * records (-f -yy -s0), UTF-8, one logical record per LF. No JSON or raw trace
 * data is returned. Helper and native execs may have distinct PIDs.
 */
async function collectC12Trace(options) {
  let own;
  let limits;
  let iterator;
  try {
    own = record(options, ['chunks', 'sourceRoot', 'nativeExecutable', 'helperExecutable', 'nativePid', 'limits']);
    const supplied = record(own.limits, LIMIT_KEYS);
    limits = Object.freeze(Object.fromEntries(LIMIT_KEYS.map(key => [key, supplied[key]])));
    if (LIMIT_KEYS.some(key => !safeInt(limits[key])) || !safePath(own.sourceRoot) ||
        !safePath(own.nativeExecutable) || !safePath(own.helperExecutable) ||
        !safeInt(own.nativePid) || own.nativeExecutable === own.helperExecutable) throw 0;
    let prototype = own.chunks;
    let getIterator;
    for (let depth = 0; prototype && !getIterator && depth < 32; depth++) {
      getIterator = Object.getOwnPropertyDescriptor(prototype, Symbol.asyncIterator);
      prototype = Object.getPrototypeOf(prototype);
    }
    if (!getIterator || typeof getIterator.value !== 'function') throw 0;
    iterator = getIterator.value.call(own.chunks);
    if (!iterator || typeof iterator.next !== 'function') throw 0;
  } catch (_) {
    throw error('C12_TRACE_MALFORMED');
  }

  let traceBytes = 0;
  let traceLines = 0;
  let fragment = Buffer.alloc(0);
  const pending = new Map();
  const reasons = new Set();
  let bytes = 0;
  let calls = 0;
  let metadata = 0;
  let helperPid = null;
  let helperSeen = false;
  let native = false;
  let terminal = false;
  let seen = false;
  let budgetExceeded = false;
  const mark = code => reasons.add(code);

  function inspect(recordText, pid) {
    const parsed = parseStraceOutput(recordText, { sourceBoundary: own.sourceRoot });
    if (parsed.unresolved_resumed || parsed.unfinished_remaining) mark('C12_TRACE_UNRESOLVED');
    if (parsed.mmap_source_detected) mark('C12_TRACE_MMAP');
    if (parsed.io_uring_detected) mark('C12_TRACE_IO_URING');
    if (parsed.unparsed_source_calls || parsed.unknown_source_fds) mark('C12_TRACE_UNKNOWN_SOURCE');
    if (parsed.source_metadata_calls) metadata += parsed.source_metadata_calls;
    if (parsed.source_reads_count) {
      calls += parsed.source_reads_count;
      bytes += parsed.source_reads_bytes;
      if (![bytes, calls, metadata].every(Number.isSafeInteger) || bytes > limits.maxSourceReadBytes) {
        mark('C12_TRACE_SOURCE_BUDGET');
        budgetExceeded = true;
      }
    }
    const lines = recordText.split('\n').map(line =>
      line.replace(/^(?:\[pid\s+\d+\]\s+|\d+\s+)/, ''));
    const combined = lines.join(' ');
    const exec = combined.match(/\bexecve\("([^"]+)"/);
    if (exec && / = 0(?:\s|$)/.test(combined)) {
      if (!helperSeen) {
        if (exec[1] !== own.helperExecutable || pid === own.nativePid) mark('C12_TRACE_EXEC');
        else {
          helperSeen = true;
          helperPid = pid;
        }
      } else if (!native) {
        if (exec[1] !== own.nativeExecutable || pid !== own.nativePid || pid === helperPid) mark('C12_TRACE_EXEC');
        else native = true;
      } else {
        mark('C12_TRACE_EXEC');
      }
    } else if (/\bexecve(?:at)?\(/.test(combined)) {
      // Failed exec attempts are observable but do not establish executable identity.
      if (!/ = -\d+/.test(combined)) mark('C12_TRACE_EXEC');
    }
    if (pid === own.nativePid && /\+\+\+ exited with 0 \+\+\+$/.test(combined)) terminal = true;
    else if (pid === own.nativePid && /(?:\+\+\+ killed by|\+\+\+ exited with)/.test(combined)) mark('C12_TRACE_TERMINATION');

    const syscall = combined.match(/(?:^|\s)([A-Za-z_]\w*)\(/)?.[1];
    const processEvent = /^(?:\+\+\+|---|\[ Process|strace:)/.test(combined);
    if (syscall && !/\)\s*=\s*(?:-?\d+|0x[0-9a-f]+|\?)/.test(combined)) mark('C12_TRACE_MALFORMED');
    if (syscall && MMAP.has(syscall) && combined.includes(own.sourceRoot)) mark('C12_TRACE_MMAP');
    if (syscall && URING.has(syscall) && !/=\s*-\d+/.test(combined)) mark('C12_TRACE_IO_URING');
    if (syscall && !READS.has(syscall) && !METADATA.has(syscall) && !MMAP.has(syscall) &&
        !URING.has(syscall) && !BENIGN.has(syscall) && combined.includes(own.sourceRoot) &&
        /=\s*(?:\d+|0x[0-9a-f]+|\?)/.test(combined)) mark('C12_TRACE_UNKNOWN_SOURCE');
    if (!syscall && !processEvent) mark('C12_TRACE_MALFORMED');
  }

  function process(buffer) {
    if (!buffer.length) return;
    traceLines++;
    let line;
    try {
      line = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (_) {
      mark('C12_TRACE_MALFORMED');
      return;
    }
    const match = line.match(/^(?:\[pid\s+(\d+)\]\s+|(\d+)\s+)(.*)$/);
    if (!match || !Number.isSafeInteger(Number(match[1] || match[2]))) {
      mark('C12_TRACE_MALFORMED');
      return;
    }
    const pid = Number(match[1] || match[2]);
    const text = match[3];
    const unfinished = text.match(/^(\w+)\(.*<unfinished \.\.\.>$/);
    const resumed = text.match(/^<\.\.\.\s+(\w+)\s+resumed>/);
    if (unfinished) {
      if (pending.has(pid) || pending.size >= limits.maxPendingCalls) {
        mark('C12_TRACE_PENDING');
        return;
      }
      pending.set(pid, { syscall: unfinished[1], line });
      return;
    }
    if (resumed) {
      const prior = pending.get(pid);
      if (!prior || prior.syscall !== resumed[1]) {
        mark('C12_TRACE_UNRESOLVED');
        return;
      }
      pending.delete(pid);
      inspect(`${prior.line}\n${line}`, pid);
      return;
    }
    inspect(line, pid);
  }

  try {
    for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) {
      if (!Buffer.isBuffer(chunk)) throw error('C12_TRACE_MALFORMED');
      if (traceBytes + chunk.length > limits.maxTraceBytes) throw error('C12_TRACE_TRUNCATED');
      traceBytes += chunk.length;
      seen ||= chunk.length > 0;
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        const end = newline < 0 ? chunk.length : newline;
        if (fragment.length + end - offset > limits.maxLineBytes) throw error('C12_TRACE_TRUNCATED');
        fragment = Buffer.concat([fragment, chunk.subarray(offset, end)], fragment.length + end - offset);
        if (newline < 0) break;
        process(fragment);
        fragment = Buffer.alloc(0);
        offset = end + 1;
        if (budgetExceeded) break;
      }
      if (budgetExceeded) break;
    }
  } catch (caught) {
    let code = 'C12_TRACE_MALFORMED';
    try {
      const descriptor = Object.getOwnPropertyDescriptor(Object(caught), 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') &&
          ['C12_TRACE_MALFORMED', 'C12_TRACE_TRUNCATED'].includes(descriptor.value)) code = descriptor.value;
    } catch (_) { /* Foreign proxy metadata cannot escape the fixed error boundary. */ }
    throw error(code);
  }
  if (!seen) return result('UNAVAILABLE', 0, 0, 0, 0, 0, false, new Set(['C12_TRACE_EMPTY']));
  if (fragment.length) mark('C12_TRACE_TRUNCATED');
  if (pending.size) mark('C12_TRACE_PENDING');
  if (!helperSeen || !native || !terminal) mark('C12_TRACE_TERMINATION');
  if (reasons.size) return result('INCOMPLETE', bytes, calls, metadata, traceBytes, traceLines, native, reasons);
  return result('COMPLETE', bytes, calls, metadata, traceBytes, traceLines, native, reasons);
}

module.exports = { collectC12Trace, C12_TRACE_REASON_CODES: CODES };
