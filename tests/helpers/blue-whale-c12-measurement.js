'use strict';

const defaultFs = require('node:fs');
const path = require('node:path');
const defaultCrypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn: defaultSpawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { finished } = require('node:stream/promises');
const jsoncParser = require('jsonc-parser');
const { collectC12Trace: defaultCollectTrace } = require('../../tools/blue-whale/bw-c20-synthetic-evaluation/c12-native-trace');
const defaultGroups = require('./blue-whale-c20-fa-supervisor');

const RESTIC_SHA256 = '20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';
const PYTHON = '/usr/bin/python3';
const STRACE = '/usr/bin/strace';
const PRLIMIT = '/usr/bin/prlimit';
const HELPER = path.resolve(__dirname, 'blue-whale-c12-wait4.py');
const TRACE_SYSCALLS = 'read,pread64,readv,preadv,preadv2,sendfile,splice,copy_file_range,openat,stat,statx,newfstatat,lstat,fstat,access,faccessat,faccessat2,mmap,io_uring_setup,io_uring_enter,io_uring_register,%process';
const ENV_KEYS = new Set(['HOME', 'TMPDIR', 'RESTIC_CACHE_DIR', 'RESTIC_PASSWORD_FILE', 'PATH', 'LANG', 'LC_ALL']);
const SAFE_CODES = new Set(['C12_MEASUREMENT_INVALID', 'C12_MEASUREMENT_PROTOCOL_INVALID',
  'C12_MEASUREMENT_FENCED', 'C12_MEASUREMENT_PENDING', 'C12_MEASUREMENT_SPAWN_FAILED',
  'C12_MEASUREMENT_PROCESS_INVALID', 'C12_MEASUREMENT_EXIT_MISMATCH', 'C12_MEASUREMENT_SIGNAL_INVALID',
  'C12_MEASUREMENT_GROUP_UNSETTLED', 'C12_MEASUREMENT_RSS_LIMIT', 'C12_MEASUREMENT_TRACE_INCOMPLETE',
  'C12_MEASUREMENT_NATIVE_FAILED', 'C12_MEASUREMENT_CLOSE_UNSETTLED', 'C12_MEASUREMENT_TIMEOUT']);

function fail(code = 'C12_MEASUREMENT_INVALID') {
  const safe = SAFE_CODES.has(code) ? code : 'C12_MEASUREMENT_INVALID';
  return Object.assign(new Error(safe), { code: safe });
}
function safeFailure(error) {
  let code;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'code');
    if (descriptor && Object.hasOwn(descriptor, 'value')) code = descriptor.value;
  } catch (_) { /* Foreign accessors and proxies are not error evidence. */ }
  return fail(code);
}
function exactRecord(value, keys, optional = []) {
  try {
    const prototype = Object.getPrototypeOf(value);
    if (!value || (prototype !== Object.prototype && prototype !== null)) throw 0;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const own = Reflect.ownKeys(descriptors);
    if (own.some(key => typeof key !== 'string' || ![...keys, ...optional].includes(key)) ||
        keys.some(key => !descriptors[key] || !Object.hasOwn(descriptors[key], 'value') ||
          !descriptors[key].enumerable)) throw 0;
    if (own.some(key => !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable)) throw 0;
    return Object.freeze(Object.fromEntries(own.map(key => [key, descriptors[key].value])));
  } catch (_) { throw fail(); }
}
function positive(value) { return Number.isSafeInteger(value) && value > 0; }
function argumentsCopy(input) {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > 8 ||
      Reflect.ownKeys(input).length !== input.length + 1) throw fail();
  const args = [];
  for (let index = 0; index < input.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable ||
        typeof descriptor.value !== 'string' || descriptor.value.includes('\0')) throw fail();
    args.push(descriptor.value);
  }
  if (!validArgs(args)) throw fail();
  return Object.freeze(args);
}
function validArgs(args) {
  const absolute = value => path.isAbsolute(value);
  switch (args[0]) {
    case 'init': return args.length === 4 && args[1] === '--repo' && absolute(args[2]) && args[3] === '--json';
    case 'backup': return args.length === 8 && args[1] === '--repo' && absolute(args[2]) && args[3] === '--tag' &&
      args[4].length > 0 && args[5] === '--json' && args[6] === '--force' && args[7] === '.';
    case 'restore': return args.length === 6 && /^[a-f0-9]{64}$/.test(args[1]) && args[2] === '--repo' &&
      absolute(args[3]) && args[4] === '--target' && absolute(args[5]);
    case 'check': return args.length === 3 && args[1] === '--repo' && absolute(args[2]);
    case 'snapshots': return args.length === 6 && args[1] === '--json' && args[2] === '--repo' &&
      absolute(args[3]) && args[4] === '--tag' && args[5].length > 0;
    case 'ls': return args.length === 6 && args[1] === '--json' && args[2] === '--long' &&
      args[3] === '--repo' && absolute(args[4]) && /^[a-f0-9]{64}$/.test(args[5]);
    default: return false;
  }
}
function canonicalDirectory(value, mode, fs) {
  try {
    if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value ||
        fs.realpathSync(value) !== value) throw 0;
    const stat = fs.lstatSync(value);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== mode) throw 0;
    return stat;
  } catch (_) { throw fail(); }
}
function validateBinary(binaryPath, fs, crypto) {
  try {
    if (typeof binaryPath !== 'string' || !path.isAbsolute(binaryPath) ||
        fs.realpathSync(binaryPath) !== binaryPath) throw 0;
    const stat = fs.lstatSync(binaryPath);
    const parent = fs.lstatSync(path.dirname(binaryPath));
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        !positive(stat.size) || stat.size > 100 * 1024 * 1024 || !(stat.mode & 0o100) ||
        (stat.mode & 0o022) !== 0 || !parent.isDirectory() || parent.uid !== process.getuid() ||
        (parent.mode & 0o077) !== 0 ||
        crypto.createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex') !== RESTIC_SHA256) throw 0;
  } catch (_) { throw fail(); }
}
function parseProtocolRecord(line) {
  const tree = jsoncParser.parseTree(line);
  if (!tree || tree.type !== 'object') throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  const keys = tree.children.map(property => property.children[0].value);
  if (new Set(keys).size !== keys.length) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  return JSON.parse(line);
}
function startedFrame(value) {
  return value && Object.keys(value).sort().join(',') === 'pid,type' &&
    value.type === 'started' && positive(value.pid);
}
function boundedFrame(data) {
  if (!Buffer.isBuffer(data) || data.length > 4096 || data.some(byte => byte > 0x7f)) {
    throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  }
  const text = data.toString('ascii');
  if (!text.endsWith('\n')) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length !== 2) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  let a, b;
  try { a = parseProtocolRecord(lines[0]); b = parseProtocolRecord(lines[1]); }
  catch (_) { throw fail('C12_MEASUREMENT_PROTOCOL_INVALID'); }
  if (!startedFrame(a) || !b ||
      Object.keys(b).sort().join(',') !== 'exitCode,pid,rssBytes,signal,systemCpuUs,type,userCpuUs' ||
      b.type !== 'completed' || b.pid !== a.pid ||
      (b.exitCode !== null && (!Number.isSafeInteger(b.exitCode) || b.exitCode < 0 || b.exitCode > 255)) ||
      (b.signal !== null && (!Number.isSafeInteger(b.signal) || b.signal < 1 || b.signal > 64)) ||
      !positive(b.rssBytes) || !Number.isSafeInteger(b.userCpuUs) || b.userCpuUs < 0 ||
      !Number.isSafeInteger(b.systemCpuUs) || b.systemCpuUs < 0 ||
      ((b.exitCode === null) === (b.signal === null))) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
  return { started: a, completed: b };
}

function createC12MeasuredSpawn(inputConfig, dependencies = {}) {
  const fs = dependencies.fs || defaultFs;
  const crypto = dependencies.crypto || defaultCrypto;
  const groups = dependencies.groups || defaultGroups;
  const spawnProcess = dependencies.spawn || defaultSpawn;
  const collectC12Trace = dependencies.collectTrace || defaultCollectTrace;
  const now = dependencies.now || (() => performance.now());
  const supplied = exactRecord(inputConfig, ['binaryPath', 'sourceRoot', 'spoolRoot', 'traced', 'limits']);
  const limits = exactRecord(supplied.limits, ['maxTraceBytes', 'maxLineBytes', 'maxPendingCalls',
    'maxSourceReadBytes', 'maxNativeRssBytes', 'settlementMs'], ['commandMs']);
  const config = Object.freeze({ ...supplied, limits });
  const commandMs = limits.commandMs === undefined ? 300000 : limits.commandMs;
  if (Object.values(limits).some(value => !positive(value)) || limits.settlementMs > 5000 ||
      !positive(commandMs) || commandMs > 300000 || commandMs <= 6 * limits.settlementMs) throw fail();
  validateBinary(config.binaryPath, fs, crypto);
  canonicalDirectory(config.sourceRoot, 0o700, fs);
  canonicalDirectory(config.spoolRoot, 0o700, fs);
  if (config.sourceRoot === config.spoolRoot || config.sourceRoot.startsWith(`${config.spoolRoot}/`) ||
      config.spoolRoot.startsWith(`${config.sourceRoot}/`) || typeof config.traced !== 'boolean') throw fail();
  const measurements = [];
  const active = new Set();
  let poisoned = false;

  function spawnChecked(binary, inputArgs, inputOptions) {
    if (poisoned) throw fail('C12_MEASUREMENT_FENCED');
    if (active.size) throw fail('C12_MEASUREMENT_PENDING');
    if (binary !== config.binaryPath) throw fail();
    const args = argumentsCopy(inputArgs);
    const options = exactRecord(inputOptions, ['cwd', 'env'], ['stdio']);
    canonicalDirectory(options.cwd, 0o700, fs);
    if (options.stdio !== undefined && (!Array.isArray(options.stdio) ||
        options.stdio.join(',') !== 'ignore,pipe,pipe')) throw fail();
    const environment = exactRecord(options.env, Reflect.ownKeys(options.env).filter(key => typeof key === 'string'));
    const childEnv = Object.create(null);
    for (const [key, value] of Object.entries(environment)) {
      if (!ENV_KEYS.has(key) || typeof value !== 'string' || value.includes('\0') || value.length > 4096 ||
          (key === 'PATH' && value !== '/usr/bin:/bin') ||
          ((key === 'LANG' || key === 'LC_ALL') && value !== 'C')) throw fail();
      childEnv[key] = value;
    }
    const tracePath = path.join(config.spoolRoot, `c12-${crypto.randomBytes(12).toString('hex')}.trace`);
    const traceFd = config.traced ? fs.openSync(tracePath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600) : null;
    let traceIdentity = null;
    try { if (traceFd !== null) traceIdentity = fs.fstatSync(traceFd); }
    catch (error) { fs.closeSync(traceFd); throw error; }
    const invocation = config.traced
      ? [PRLIMIT, [`--fsize=${limits.maxTraceBytes}:${limits.maxTraceBytes}`, '--', STRACE,
        '-f', '-q', '-yy', '-s0', '-e', `trace=${TRACE_SYSCALLS}`, '-o', '/proc/self/fd/3',
        PYTHON, '-I', '-B', HELPER, '--', binary, ...args], ['ignore', 'pipe', 'pipe', traceFd, 'pipe']]
      : [PRLIMIT, [`--fsize=${limits.maxTraceBytes}:${limits.maxTraceBytes}`, '--',
        PYTHON, '-I', '-B', HELPER, '--', binary, ...args], ['ignore', 'pipe', 'pipe', 'ignore', 'pipe']];
    let proc;
    try { proc = spawnProcess(invocation[0], invocation[1], { cwd: options.cwd, env: childEnv,
      detached: true, shell: false, windowsHide: true, stdio: invocation[2] }); }
    catch (_) { if (traceFd !== null) fs.closeSync(traceFd); throw fail('C12_MEASUREMENT_SPAWN_FAILED'); }
    let firstFailure = null;
    try { if (traceFd !== null) fs.closeSync(traceFd); }
    catch (_) { firstFailure = fail(); poisoned = true; }
    const child = new EventEmitter();
    child.pid = proc.pid; child.stdout = proc.stdout; child.stderr = proc.stderr; child.stdio = proc.stdio;
    const started = now();
    let identity = null, closeInfo = null, protocol = null, closing = false, terminal = false;
    let rssTimer = null, commandTimer = null, settlementIdentity = null, settlement = null;
    let protocolResolve;
    const protocolDone = new Promise(resolve => { protocolResolve = resolve; });
    const frameChunks = [];
    let frameBytes = 0;
    let resolveResult, rejectResult;
    const resultPromise = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
    active.add(resultPromise);
    resultPromise.finally(() => active.delete(resultPromise)).catch(() => {});
    child.measurement = resultPromise;

    function signalOwned(signal) {
      try {
        if (identity) return groups.childDependencies().signalOwnedGroup(identity, signal);
        // The directly owned handle is the only safe fallback; never guess a process group.
        proc.kill(signal);
      } catch (_) { /* Unknown termination remains fenced and is not cleanup authority. */ }
      return false;
    }
    function stop(error, signal = 'SIGTERM') {
      if (terminal) return false;
      firstFailure ||= safeFailure(error);
      poisoned = true;
      const sent = signalOwned(signal);
      void finalize();
      return sent;
    }
    child.kill = signal => stop(fail(), signal);

    async function settleGroup() {
      if (!identity) return { quiescent: false, hadSurvivors: true };
      if (settlementIdentity !== identity) {
        settlementIdentity = identity;
        try { settlement = await groups.settleOwnedGroup(identity, {
          termGraceMs: limits.settlementMs, groupSettleBudgetMs: limits.settlementMs }); }
        catch (_) { settlement = { quiescent: false, hadSurvivors: true }; }
      }
      return settlement;
    }
    async function observeClose() {
      const ports = { setTimeoutFn: setTimeout, clearTimeoutFn: clearTimeout };
      closeInfo = await defaultGroups.waitForChildClose(proc, closeInfo, limits.settlementMs, ports);
      if (!closeInfo) {
        signalOwned('SIGKILL');
        closeInfo = await defaultGroups.waitForChildClose(proc, closeInfo, limits.settlementMs, ports);
      }
    }
    async function observeProtocol() {
      let timer;
      await Promise.race([protocolDone, new Promise(resolve => {
        timer = setTimeout(resolve, limits.settlementMs);
      })]);
      clearTimeout(timer);
    }
    function traceFdSafe() {
      const fd = fs.openSync(tracePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const info = fs.fstatSync(fd), current = fs.lstatSync(tracePath);
        if (!info.isFile() || info.dev !== traceIdentity.dev || info.ino !== traceIdentity.ino ||
            info.dev !== current.dev || info.ino !== current.ino || info.nlink !== 1 ||
            info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600 || info.size > limits.maxTraceBytes) throw fail();
        return fd;
      } catch (error) { fs.closeSync(fd); throw error; }
    }
    async function readTrace(nativePid) {
      const stream = fs.createReadStream(null, { fd: traceFdSafe(), autoClose: true,
        highWaterMark: Math.min(64 * 1024, limits.maxLineBytes) });
      const closed = finished(stream).catch(() => { throw fail('C12_MEASUREMENT_TRACE_INCOMPLETE'); });
      closed.catch(() => {});
      try {
        return await collectC12Trace({ chunks: stream, sourceRoot: config.sourceRoot,
          nativeExecutable: binary, helperExecutable: PYTHON, nativePid,
          limits: { maxTraceBytes: limits.maxTraceBytes, maxLineBytes: limits.maxLineBytes,
            maxPendingCalls: limits.maxPendingCalls, maxSourceReadBytes: limits.maxSourceReadBytes } });
      } finally { if (!stream.destroyed) stream.destroy(); await closed; }
    }

    async function finalize() {
      if (closing || terminal) return;
      closing = true;
      let outcome = null, failure = firstFailure;
      try {
        if (!closeInfo) { await settleGroup(); await observeClose(); }
        if (!closeInfo) throw firstFailure || fail('C12_MEASUREMENT_CLOSE_UNSETTLED');
        await observeProtocol();
        if (firstFailure) throw firstFailure;
        if (!identity) throw fail('C12_MEASUREMENT_PROCESS_INVALID');
        if (!protocol?.completed) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
        const completed = protocol.completed;
        if (closeInfo.code !== (completed.exitCode ?? (128 + completed.signal))) throw fail('C12_MEASUREMENT_EXIT_MISMATCH');
        if (closeInfo.signal !== null) throw fail('C12_MEASUREMENT_SIGNAL_INVALID');
        const group = await settleGroup();
        if (!group.quiescent || group.hadSurvivors) throw fail('C12_MEASUREMENT_GROUP_UNSETTLED');
        if (completed.rssBytes > limits.maxNativeRssBytes) throw fail('C12_MEASUREMENT_RSS_LIMIT');
        const trace = config.traced ? await readTrace(protocol.started.pid)
          : Object.freeze({ status: 'UNAVAILABLE', sourceReadBytes: null });
        if (config.traced && trace.status !== 'COMPLETE') throw fail('C12_MEASUREMENT_TRACE_INCOMPLETE');
        if (firstFailure) throw firstFailure;
        if (closeInfo.code !== 0) throw fail('C12_MEASUREMENT_NATIVE_FAILED');
        const elapsedMs = Math.round((now() - started) * 1000) / 1000;
        if (elapsedMs < 0 || elapsedMs > commandMs) throw fail('C12_MEASUREMENT_TIMEOUT');
        outcome = Object.freeze({ trace, nativeRssBytes: completed.rssBytes,
          nativeCpuUserUs: completed.userCpuUs, nativeCpuSystemUs: completed.systemCpuUs,
          elapsedMs, groupQuiescent: true });
      } catch (error) { failure = firstFailure || safeFailure(error); }
      finally {
        // Every path, including malformed protocol and missing close, attempts bounded settlement.
        const group = await settleGroup();
        if (firstFailure && !failure) failure = firstFailure;
        if (!group.quiescent && !failure) failure = fail('C12_MEASUREMENT_GROUP_UNSETTLED');
        if (rssTimer) clearInterval(rssTimer);
        clearTimeout(commandTimer);
        terminal = true;
        if (failure || !outcome) {
          poisoned = true;
          if (!closeInfo) {
            for (const stream of [proc.stdout, proc.stderr, proc.stdio[4]]) stream.destroy();
          }
          const error = safeFailure(failure);
          error.actualCloseObserved = Boolean(closeInfo);
          error.ownedGroupQuiescent = group.quiescent === true;
          error.cleanupSettled = Boolean(closeInfo && group.quiescent);
          child.emit('measurementError', error);
          rejectResult(error);
          child.emit('close', closeInfo?.code && closeInfo.code !== 0 ? closeInfo.code : 1, closeInfo?.signal || null);
        } else {
          measurements.push(outcome); resolveResult(outcome); child.emit('close', 0, null);
        }
      }
    }

    function bindNative(pid) {
      let members;
      try { members = groups.listOwnedGroup(identity); } catch (_) { members = []; }
      if (!members.includes(pid) || rssTimer) return;
      const sample = () => {
        let current;
        try { current = groups.readProcStat(pid); } catch (_) { current = null; }
        if (!current || current.processGroup !== identity.pid || current.session !== identity.session) return;
        const rss = groups.childDependencies().readRssBytes(pid);
        if (rss !== null && rss > limits.maxNativeRssBytes) stop(fail('C12_MEASUREMENT_RSS_LIMIT'));
      };
      sample(); rssTimer = setInterval(sample, 100); rssTimer.unref?.();
    }
    proc.stdio[4].on('data', chunk => {
      if (terminal) return;
      if (frameBytes + chunk.length > 4096 || chunk.some(byte => byte > 0x7f)) {
        stop(fail('C12_MEASUREMENT_PROTOCOL_INVALID')); return;
      }
      frameBytes += chunk.length; frameChunks.push(Buffer.from(chunk));
      if (!protocol && Buffer.concat(frameChunks).includes(0x0a)) {
        try {
          const first = parseProtocolRecord(Buffer.concat(frameChunks).toString('ascii').split('\n')[0]);
          if (!startedFrame(first) || first.pid === proc.pid) throw fail('C12_MEASUREMENT_PROTOCOL_INVALID');
          protocol = { started: first };
          if (identity) bindNative(first.pid);
        } catch (_) { stop(fail('C12_MEASUREMENT_PROTOCOL_INVALID')); }
      }
    });
    proc.stdio[4].on('end', () => {
      if (terminal) return;
      try { protocol = boundedFrame(Buffer.concat(frameChunks)); }
      catch (_) { stop(fail('C12_MEASUREMENT_PROTOCOL_INVALID')); }
      protocolResolve();
    });
    proc.stdio[4].on('error', () => { protocolResolve(); stop(fail('C12_MEASUREMENT_PROTOCOL_INVALID')); });
    proc.once('spawn', () => {
      if (terminal) return;
      child.emit('spawn');
      try { identity = groups.readLeaderIdentity(proc.pid); }
      catch (_) { stop(fail('C12_MEASUREMENT_PROCESS_INVALID'), 'SIGKILL'); }
      if (firstFailure) stop(firstFailure);
      if (identity && protocol) bindNative(protocol.started.pid);
    });
    proc.once('error', () => { protocolResolve(); stop(fail('C12_MEASUREMENT_SPAWN_FAILED')); });
    proc.once('close', (code, signal) => { closeInfo = { code, signal }; void finalize(); });
    // Reserve bounded failure-settlement time inside, not beyond, the native command ceiling.
    commandTimer = setTimeout(() => stop(fail('C12_MEASUREMENT_TIMEOUT')), commandMs - 6 * limits.settlementMs);
    commandTimer.unref?.();
    return child;
  }
  function spawn(binary, args, options = {}) {
    try { return spawnChecked(binary, args, options); }
    catch (error) { throw safeFailure(error); }
  }
  async function finish() {
    if (active.size) throw fail('C12_MEASUREMENT_PENDING');
    if (poisoned) throw fail();
    return Object.freeze([...measurements]);
  }
  return Object.freeze({ spawn, finish, get measurements() { return Object.freeze([...measurements]); } });
}

module.exports = { createC12MeasuredSpawn, boundedFrame, RESTIC_SHA256 };
