'use strict';

// Default input qualification fails closed without trusted acquisition evidence.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { spawn } = require('child_process');
const { inspectSandboxCapabilities, prepareApplication, launchApplication } = require('./mirror-sandbox');
const { assertPlainAncestors, qualifySnapshot, copyQualifiedSelection } = require('./mirror-snapshot');
const SENTINEL_FILE = 'mirror-owner.json';
const DEFAULT_MIRROR_PORT = 3004;
const MAX_SENTINEL_BYTES = 8192;
const locks = new Map();
const ownedRuntimes = new Map();

function bootId() {
  return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
}

function processState(pid) {
  try {
    const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(/\) /).pop().split(' ');
    return { ticks: fields[19], zombie: fields[0] === 'Z' };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
}

function identifyProcess(pid, token) {
  const state = processState(pid);
  if (!state || state.zombie) throw new Error('PROCESS_NOT_RUNNING');
  const environment = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  if (!environment.includes(`MIRROR_PROCESS_TOKEN=${token}`)) throw new Error('PROCESS_TOKEN_MISMATCH');
  return { pid, startTicks: state.ticks, bootId: bootId(), token };
}

function validateMirrorRootSecurity(root, forbiddenRoots = []) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('UNSAFE_MIRROR_ROOT: absolute root required');
  const resolved = path.resolve(root);
  assertPlainAncestors(resolved);
  for (const forbidden of [path.resolve(__dirname, '..'), ...forbiddenRoots]) {
    const f = path.resolve(forbidden);
    if (resolved === f || resolved.startsWith(`${f}/`) || f.startsWith(`${resolved}/`)) {
      throw new Error('UNSAFE_MIRROR_ROOT: overlapping protected root');
    }
  }
  return resolved;
}

function assertPrivateRoot(root) {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: root must already be owned and private; never chmod/adopt');
  }
}

function writeMirrorSentinel(root, { processes, generation, port }) {
  validateMirrorRootSecurity(root);
  assertPrivateRoot(root);
  if (fs.readdirSync(root).length) throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: nonempty root');
  if (!Array.isArray(processes) || processes.length !== 2) throw new Error('TWO_PROCESS_IDENTITIES_REQUIRED');
  const verified = processes.map(p => identifyProcess(p.pid, p.token));
  const sentinel = { version: 2, root, generation, port, processes: verified, token: crypto.randomUUID() };
  fs.writeFileSync(path.join(root, SENTINEL_FILE), serializeControl(sentinel), { flag: 'wx', mode: 0o600 });
  return sentinel;
}

function validIdentity(p) {
  return p && Number.isSafeInteger(p.pid) && p.pid > 1 && /^\d+$/.test(p.startTicks) &&
    p.bootId === bootId() && /^[a-f0-9-]{36}$/.test(p.token) &&
    Object.keys(p).every(key => ['pid', 'startTicks', 'bootId', 'token'].includes(key));
}

function validControlSchema(s, root) {
  const keys = ['version', 'root', 'generation', 'port', 'processes', 'token', 'phase',
    'generations', 'rootIdentity', 'sourceDigest', 'applicationPid', 'healthToken', 'qualification'];
  return s && s.version === 2 && s.root === root && /^[a-f0-9-]{36}$/.test(s.token) &&
    /^[a-f0-9-]{36}$/.test(s.generation) && Number.isInteger(s.port) && s.port >= 1 && s.port <= 65535 &&
    Object.keys(s).every(key => keys.includes(key)) &&
    (s.applicationPid === undefined || (Number.isSafeInteger(s.applicationPid) && s.applicationPid > 1)) &&
    (s.healthToken === undefined || /^[a-f0-9-]{36}$/.test(s.healthToken)) &&
    (s.sourceDigest === undefined || /^[a-f0-9]{64}$/.test(s.sourceDigest)) &&
    (s.qualification === undefined || ['injected-programmatic-verifier', 'immutable-filesystem-and-trusted-acquisition'].includes(s.qualification)) &&
    (s.phase === undefined || ['starting', 'running', 'failed', 'stopped'].includes(s.phase)) &&
    Array.isArray(s.processes) && s.processes.length <= 3 && s.processes.every(validIdentity) &&
    (s.phase === 'starting' || s.phase === 'failed' || s.processes.length >= 2) &&
    new Set(s.processes.map(p => p.pid)).size === s.processes.length;
}

function readAndVerifySentinel(root) {
  validateMirrorRootSecurity(root);
  if (!fs.existsSync(root)) return { exists: false, running: false, sentinel: null };
  assertPrivateRoot(root);
  let fd;
  try {
    fd = fs.openSync(path.join(root, SENTINEL_FILE), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT' && fs.readdirSync(root).length === 0) {
      return { exists: false, running: false, sentinel: null };
    }
    throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: missing or unsafe sentinel');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
        (stat.mode & 0o777) !== 0o600 || stat.size > MAX_SENTINEL_BYTES) throw new Error('unsafe sentinel metadata');
    const s = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!validControlSchema(s, root)) throw new Error('invalid sentinel schema');
    return { exists: true, sentinel: s, running: s.processes.some(identityRunning) };
  } catch (_) {
    throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: invalid sentinel');
  } finally {
    fs.closeSync(fd);
  }
}

function processPresent(p) {
  if (p.bootId !== bootId()) return false;
  const state = processState(p.pid);
  return !!state && !state.zombie && state.ticks === p.startTicks;
}

function identityRunning(p) {
  if (!processPresent(p)) return false;
  try {
    identifyProcess(p.pid, p.token);
  } catch (error) {
    // /proc/environ can become unreadable between stat and process exit.
    // Only confirmed disappearance/zombie/replacement permits treating it dead.
    const after = processState(p.pid);
    if (!after || after.zombie || after.ticks !== p.startTicks) return false;
    throw error;
  }
  return true;
}

function serialize(root, operation) {
  const key = path.resolve(root);
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  locks.set(key, next);
  return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
}

async function terminateProcesses(processes, graceMs = 2000) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const p of processes) {
      // One failed identity/signal must not prevent stopping the other children.
      // Each actual signal still requires the complete live identity check.
      try { if (identityRunning(p)) process.kill(p.pid, signal); } catch (_) { /* Recheck all identities below. */ }
    }
    const deadline = Date.now() + graceMs;
    while (processes.some(processPresent) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  if (processes.some(processPresent)) throw new Error('MIRROR_TERMINATION_FAILED: ownership retained');
}

async function stopOwned(root, graceMs = 2000) {
  const check = readAndVerifySentinel(root);
  if (!check.exists) return { ok: true, stopped: true };
  await terminateProcesses(check.sentinel.processes, graceMs);
  if (check.sentinel.generations && check.sentinel.phase !== 'failed') {
    check.sentinel.phase = 'stopped';
    persistControl(root, check.sentinel);
  }
  // Evidence retained, not permission to reuse/delete populated paths.
  return { ok: true, stopped: true, sentinelRetained: true };
}

function identityOfDirectory(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o777n) !== 0o700n) throw new Error('UNSAFE_OWNED_DIRECTORY');
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function inspectDescendants(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    const stat = fs.lstatSync(filename);
    if (stat.isSymbolicLink() || stat.uid !== process.getuid() ||
        (stat.isFile() && stat.nlink !== 1) || (!stat.isFile() && !stat.isDirectory() && !stat.isSocket())) {
      throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: unsafe descendant');
    }
    if (stat.isDirectory()) inspectDescendants(filename);
  }
}

function verifyLayout(root, sentinel) {
  if (!sentinel.generations || !sentinel.rootIdentity ||
      JSON.stringify(identityOfDirectory(root)) !== JSON.stringify(sentinel.rootIdentity)) throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: unmanaged root');
  const allowed = new Set([SENTINEL_FILE, '.mirror-lock']);
  for (const generation of sentinel.generations) {
    if (!/^generation-[a-f0-9-]{36}$/.test(generation.name) || allowed.has(generation.name)) throw new Error('INVALID_GENERATION_RECORD');
    allowed.add(generation.name);
    const directory = path.join(root, generation.name);
    if (JSON.stringify(identityOfDirectory(directory)) !== JSON.stringify(generation.identity)) throw new Error('GENERATION_IDENTITY_MISMATCH');
    inspectDescendants(directory);
  }
  if (fs.readdirSync(root).some(name => !allowed.has(name))) throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: foreign root entry');
}

function serializeControl(sentinel) {
  const bytes = JSON.stringify(sentinel);
  if (Buffer.byteLength(bytes) > MAX_SENTINEL_BYTES) throw new Error('MIRROR_GENERATION_CAPACITY: use a fresh exclusive root; existing generations retained');
  return bytes;
}

function assertGenerationCapacity(root, previous, port) {
  // Reserve the entire largest future running record BEFORE stopping the old
  // generation or creating anything. Linux dev/ino/startTicks fit in 20 digits.
  const uuid = 'f'.repeat(8) + '-ffff-ffff-ffff-' + 'f'.repeat(12);
  const identity = { dev: '9'.repeat(20), ino: '9'.repeat(20) };
  const processIdentity = { pid: Number.MAX_SAFE_INTEGER, startTicks: '9'.repeat(20), bootId: uuid, token: uuid };
  serializeControl({ version: 2, root, port, generation: uuid, token: uuid,
    rootIdentity: identity, generations: [...(previous?.generations || []), { name: `generation-${uuid}`, identity }],
    processes: Array.from({ length: 3 }, () => processIdentity), phase: 'running', sourceDigest: 'f'.repeat(64),
    qualification: 'immutable-filesystem-and-trusted-acquisition', applicationPid: Number.MAX_SAFE_INTEGER, healthToken: uuid });
}

function persistControl(root, sentinel, { replaceGeneration = sentinel.generation } = {}) {
  const bytes = serializeControl(sentinel);
  const current = path.join(root, SENTINEL_FILE);
  if (fs.existsSync(current)) {
    const fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
          (stat.mode & 0o777) !== 0o600 || stat.size > MAX_SENTINEL_BYTES) throw new Error('UNSAFE_CONTROL_REPLACEMENT');
      const previous = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (previous.root !== root || previous.token !== sentinel.token || previous.generation !== replaceGeneration) throw new Error('FOREIGN_CONTROL_REPLACEMENT');
    } finally { fs.closeSync(fd); }
  } else if (fs.readdirSync(root).some(name => name !== '.mirror-lock')) throw new Error('MISSING_OWNED_CONTROL');
  // Never truncate or follow the existing sentinel. Fresh exclusive temp + rename.
  const temporary = path.join(root, `.control-${crypto.randomUUID()}`);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, path.join(root, SENTINEL_FILE));
}

async function withRootLock(root, operation) {
  const filename = path.join(root, '.mirror-lock');
  let fd;
  try { fd = fs.openSync(filename, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600); }
  catch (_) { throw new Error('MIRROR_LIFECYCLE_BUSY: lock retained; no stale-lock adoption'); }
  const stat = fs.fstatSync(fd);
  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, bootId: bootId(), startTicks: processState(process.pid).ticks, token: crypto.randomUUID() }));
    return await operation();
  } finally {
    fs.closeSync(fd);
    const current = fs.lstatSync(filename);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1) throw new Error('LOCK_OWNERSHIP_CHANGED');
    fs.unlinkSync(filename);
  }
}

function sanitizedFailure(stage, error) {
  const allowed = ['EIO', 'ENOSPC', 'EPERM', 'ESRCH', 'ENOENT', 'EACCES', 'EEXIST',
    'MIRROR_READINESS_FAILED', 'MIRROR_TERMINATION_FAILED', 'FOREIGN_CONTROL_REPLACEMENT',
    'MIRROR_GENERATION_CAPACITY', 'MIRROR_CHILD_EXITED_AFTER_READINESS'];
  const candidate = error.code || String(error.message).split(':')[0];
  const code = allowed.includes(candidate) ? candidate : 'UNCLASSIFIED';
  return Object.assign(new Error(`${stage}:${code}`), { stage, code });
}

async function cleanupRuntime(runtime, { graceMs = 1000, hasRootLock = false } = {}) {
  // Never read a possibly stale/unwritten sentinel to discover live children.
  await terminateProcesses(runtime.control.processes, graceMs);
  if (runtime.control.phase !== 'failed') runtime.control.phase = 'stopped';
  let bookkeepingFailed = false;
  try {
    validateMirrorRootSecurity(runtime.root);
    const current = readAndVerifySentinel(runtime.root);
    if (!current.exists || current.sentinel.generation !== runtime.control.generation ||
        current.sentinel.token !== runtime.control.token) throw new Error('FOREIGN_CONTROL_REPLACEMENT');
    verifyLayout(runtime.root, runtime.control);
    if (hasRootLock) runtime.persist();
    else await withRootLock(runtime.root, () => runtime.persist());
  } catch (error) {
    bookkeepingFailed = true;
    runtime.bookkeepingFailure = sanitizedFailure('bookkeeping', error);
  }
  if (!bookkeepingFailed && ownedRuntimes.get(runtime.root) === runtime) ownedRuntimes.delete(runtime.root);
  return { ok: true, stopped: true, sentinelRetained: true, bookkeepingFailed, unexpectedExit: runtime.unexpectedExit };
}

function notifyCleanupFailure(runtime, error) {
  try { if (runtime.onFailure) runtime.onFailure(error); }
  catch (_) { /* A broken controller output must not revoke ownership or handlers. */ }
}

function createOwnedRuntime(root, control, persist) {
  let resolveStopped;
  const runtime = { root, control, children: new Set(), ready: false, unexpectedExit: false,
    stopped: new Promise(resolve => { resolveStopped = resolve; }) };
  runtime.persist = options => persist(control, () => persistControl(root, control, options));
  runtime.stop = options => {
    if (!runtime.stopping) {
      runtime.stopping = cleanupRuntime(runtime, options).then(result => {
        resolveStopped(result);
        return result;
      }, error => {
        runtime.stopping = null; // Keep identities/handles for a later retry.
        runtime.cleanupFailure = sanitizedFailure('cleanup', error);
        notifyCleanupFailure(runtime, runtime.cleanupFailure);
        throw runtime.cleanupFailure;
      });
    }
    return runtime.stopping;
  };
  ownedRuntimes.set(root, runtime);
  return runtime;
}

function observeChild(runtime, child) {
  runtime.children.add(child);
  const exited = () => {
    if (runtime.ready && !runtime.stopping) {
      runtime.unexpectedExit = true;
      void runtime.stop().catch(() => {}); // Ownership remains live on failure.
    }
  };
  child.on('exit', exited);
  child.on('error', exited);
}

async function failedGeneration(runtime, launchError) {
  const failures = [sanitizedFailure('launch', launchError)];
  runtime.control.phase = 'failed';
  try { runtime.persist(); }
  catch (error) { failures.push(sanitizedFailure('bookkeeping', error)); }
  finally {
    try { await runtime.stop({ hasRootLock: true }); }
    catch (error) { failures.push(sanitizedFailure('cleanup', error)); }
  }
  if (runtime.bookkeepingFailure && !failures.some(error => error.stage === 'bookkeeping')) failures.push(runtime.bookkeepingFailure);
  const failure = new AggregateError(failures, `MIRROR_LAUNCH_FAILED: ${failures.map(error => error.message).join('; ')}; ownership retained`);
  Object.defineProperty(failure, 'ownership', { value: runtime });
  throw failure;
}

async function superviseMirror(result, { signalTarget = process, errorTargets = [], onFailure = () => {} } = {}) {
  const runtime = result._runtime || result.ownership;
  if (!runtime) return;
  runtime.onFailure = onFailure;
  for (const child of runtime.children) child.ref();
  const stop = () => { void runtime.stop().catch(() => {}); };
  const controllerError = () => { runtime.unexpectedExit = true; stop(); };
  // Keep accepting late/repeated signals until BOTH children are confirmed dead.
  signalTarget.on('SIGTERM', stop);
  signalTarget.on('SIGINT', stop);
  for (const target of errorTargets) target.on('error', controllerError);
  try {
    if (runtime.cleanupFailure) notifyCleanupFailure(runtime, runtime.cleanupFailure);
    if (!runtime.ready || [...runtime.children].some(child => child.exitCode !== null || child.signalCode !== null)) stop();
    return await runtime.stopped;
  } finally {
    signalTarget.removeListener('SIGTERM', stop);
    signalTarget.removeListener('SIGINT', stop);
    for (const target of errorTargets) target.removeListener('error', controllerError);
    for (const child of runtime.children) child.unref();
  }
}

function requestHealth(endpoint, token) {
  return new Promise((resolve, reject) => {
    let fd;
    if (endpoint.socketPath) {
      assertPlainAncestors(endpoint.socketPath);
      fd = fs.openSync(path.dirname(endpoint.socketPath), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      endpoint = { ...endpoint, socketPath: `/proc/self/fd/${fd}/${path.basename(endpoint.socketPath)}` };
    }
    const finish = (error) => {
      if (fd !== undefined) { fs.closeSync(fd); fd = undefined; }
      if (error) reject(error); else resolve();
    };
    const request = http.get({ ...endpoint, path: '/api/version', timeout: 300 }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; if (body.length > 4096) request.destroy(); });
      response.on('end', () => {
        try {
          if (response.statusCode !== 200 || JSON.parse(body).revision !== token) throw new Error('HEALTH_IDENTITY_MISMATCH');
          finish();
        } catch (error) { finish(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('HEALTH_TIMEOUT')));
    request.on('error', finish);
  });
}

async function waitFor(check, milliseconds = 15000) {
  const deadline = Date.now() + milliseconds;
  let last;
  while (Date.now() < deadline) {
    try { return await check(); } catch (error) { last = error; if (error.fatal) break; }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`MIRROR_READINESS_FAILED: ${last?.code || last?.message || 'timeout'}`);
}

function verifyNetworkBoundary(pid) {
  if (fs.readlinkSync(`/proc/${pid}/ns/net`) === fs.readlinkSync('/proc/self/ns/net')) throw new Error('HOST_NETWORK_NAMESPACE_REJECTED');
  for (const name of ['tcp', 'tcp6', 'route']) {
    if (fs.readFileSync(`/proc/${pid}/net/${name}`, 'utf8').trim().split('\n').length !== 1) throw new Error('UNEXPECTED_SANDBOX_NETWORK_LISTENER_OR_ROUTE');
  }
}

function verifyProxyListener(pid, port) {
  const inodes = new Set();
  for (const name of fs.readdirSync(`/proc/${pid}/fd`)) {
    let target;
    try { target = fs.readlinkSync(`/proc/${pid}/fd/${name}`); } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const match = /^socket:\[(\d+)\]$/.exec(target);
    if (match) inodes.add(match[1]);
  }
  const listeners = ['tcp', 'tcp6'].flatMap(name => fs.readFileSync(`/proc/${pid}/net/${name}`, 'utf8')
    .trim().split('\n').slice(1).map(line => line.trim().split(/\s+/)))
    .filter(fields => fields[3] === '0A' && inodes.has(fields[9]));
  const expected = `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  if (listeners.length !== 1 || listeners[0][1] !== expected) throw new Error('PROXY_LISTENER_NOT_EXCLUSIVE_LOOPBACK');
}

async function registerChild(child, token, runtime) {
  child.on('error', () => {});
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const identity = await waitFor(() => identifyProcess(child.pid, token), 2000);
  runtime.control.processes.push(identity);
  runtime.persist();
  child.unref();
  return identity;
}

async function startProcesses(runtime, generation, dependencies) {
  const { root, control } = runtime;
  const token = crypto.randomUUID();
  const child = launchApplication({ code: path.join(generation, 'code'), state: path.join(generation, 'state'), dependencies, token });
  observeChild(runtime, child);
  let information = '';
  child.stdio[3].on('data', data => { information += data; });
  await registerChild(child, token, runtime);
  const application = await waitFor(() => {
    if (child.exitCode !== null || child.signalCode !== null) throw Object.assign(new Error('APPLICATION_EXITED'), { fatal: true });
    const pid = JSON.parse(information)['child-pid'];
    if (!Number.isSafeInteger(pid)) throw new Error('SANDBOX_APPLICATION_PID_UNAVAILABLE');
    return identifyProcess(pid, token);
  }, 3000);
  if (!control.processes.some(p => p.pid === application.pid)) control.processes.push(application);
  control.applicationPid = application.pid;
  runtime.persist();
  const socketPath = path.join(generation, 'state', 'app.sock');
  await waitFor(async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw Object.assign(new Error('APPLICATION_EXITED'), { fatal: true });
    if (!fs.lstatSync(socketPath).isSocket()) throw new Error('SOCKET_NOT_READY');
    await requestHealth({ socketPath }, token);
  });
  verifyNetworkBoundary(application.pid);
  const proxyToken = crypto.randomUUID();
  const proxy = spawn(process.execPath, [path.join(__dirname, 'mirror-proxy.js'), String(control.port), socketPath],
    { env: { MIRROR_PROCESS_TOKEN: proxyToken }, stdio: 'ignore' });
  observeChild(runtime, proxy);
  await registerChild(proxy, proxyToken, runtime);
  await waitFor(async () => {
    if (!processPresent(control.processes[control.processes.length - 1])) throw new Error('PROXY_EXITED_OR_PORT_OCCUPIED');
    await requestHealth({ host: '127.0.0.1', port: control.port }, token);
  }, 3000);
  verifyProxyListener(proxy.pid, control.port);
  control.phase = 'running';
  control.healthToken = token;
  runtime.persist();
  if ([...runtime.children].some(process => process.exitCode !== null || process.signalCode !== null)) throw new Error('MIRROR_CHILD_EXITED_AFTER_READINESS');
  runtime.ready = true;
  const result = { ok: true, running: true, mirrorRoot: root, port: control.port,
    generation: control.generation, sentinel: control, authorityHistory: 'omitted' };
  // CLI keeps this supervisor referenced in the foreground. This is essential:
  // bwrap's die-with-parent fence must not be defeated by returning a daemon PID.
  Object.defineProperty(result, '_child', { value: child });
  Object.defineProperty(result, '_runtime', { value: runtime });
  return result;
}

function validateStartOptions(options) {
  if (options.sourceNotesDir || options.sourceAuthorityDir || options.sourceInstallationStateDir || options.notesDir) {
    throw new Error('MUTABLE_SOURCE_REJECTED: live directories and read-only binds of live directories are not snapshots');
  }
  const port = options.port === undefined ? DEFAULT_MIRROR_PORT : options.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('NUMERIC_PORT_REQUIRED');
  return port;
}

async function launchGeneration(options, artifact, previous, persist) {
  const root = options.mirrorRoot;
  const generation = crypto.randomUUID();
  const control = { version: 2, root, port: validateStartOptions(options), generation,
    token: previous?.token || crypto.randomUUID(), rootIdentity: identityOfDirectory(root),
    generations: [...(previous?.generations || [])], processes: [], phase: 'starting', sourceDigest: artifact.digest,
    qualification: artifact.qualification || 'injected-programmatic-verifier' };
  const runtime = createOwnedRuntime(root, control, persist);
  try {
    runtime.persist({ replaceGeneration: previous?.generation || generation });
    const directory = path.join(root, `generation-${generation}`);
    fs.mkdirSync(directory, { mode: 0o700 });
    control.generations.push({ name: path.basename(directory), identity: identityOfDirectory(directory) });
    runtime.persist();
    const state = path.join(directory, 'state');
    fs.mkdirSync(state, { mode: 0o700 });
    for (const name of ['notes', 'cache', 'demo-notes', 'timelapse', 'resident-profiles', 'sensor-authority', 'installation', 'uploads', 'exports', 'restores', 'tmp']) {
      fs.mkdirSync(path.join(state, name), { mode: 0o700 });
    }
    copyQualifiedSelection(artifact, state);
    const dependencies = prepareApplication(path.resolve(__dirname, '..'), path.join(directory, 'code'));
    return await startProcesses(runtime, directory, dependencies);
  } catch (error) {
    return failedGeneration(runtime, error);
  }
}

async function admitStart(options, verifySnapshot, reset, persist) {
  validateStartOptions(options);
  const root = validateMirrorRootSecurity(options.mirrorRoot, options.snapshotBundle ? [options.snapshotBundle] : []);
  let previous = null;
  if (fs.existsSync(root)) {
    previous = readAndVerifySentinel(root).sentinel;
    if (!previous) throw new Error('MIRROR_FOREIGN_TARGET_REJECTED: existing root cannot be adopted');
    verifyLayout(root, previous);
  }
  const capabilities = inspectSandboxCapabilities();
  const artifact = await verifySnapshot(options.snapshotBundle, capabilities);
  if (!capabilities.bwrap.usable) throw new Error('SANDBOX_UNAVAILABLE: bwrap isolation probe failed');
  artifact.revalidate();
  if (!previous) assertGenerationCapacity(root, null, validateStartOptions(options));
  if (!previous) fs.mkdirSync(root, { mode: 0o700 });
  return withRootLock(root, async () => {
    if (previous) {
      previous = readAndVerifySentinel(root).sentinel;
      verifyLayout(root, previous);
      if (reset || !previous.processes.some(processPresent)) assertGenerationCapacity(root, previous, validateStartOptions(options));
      if (previous.processes.some(processPresent)) {
        if (!reset) {
          if (previous.phase !== 'running' || !previous.processes.every(identityRunning)) throw new Error('MIRROR_PARTIAL_START_REQUIRES_STOP');
          await requestHealth({ host: '127.0.0.1', port: previous.port }, previous.healthToken);
          return { ok: true, running: true, mirrorRoot: root, port: previous.port, generation: previous.generation };
        }
        const runtime = ownedRuntimes.get(root);
        if (runtime?.control.generation === previous.generation) await runtime.stop({ hasRootLock: true, graceMs: options.graceMs });
        else await stopOwned(root, options.graceMs);
      }
    }
    return launchGeneration({ ...options, mirrorRoot: root }, artifact, previous, persist);
  });
}

// Dependency injection is programmatic only. CLI always uses qualifySnapshot;
// no environment switch, manifest field, or command flag can bypass provenance.
function createMirrorController({ verifySnapshot = qualifySnapshot, persistControl: persist = (_control, write) => write() } = {}) {
  const start = (options = {}, reset = false) => {
    const normalized = { ...options, mirrorRoot: options.mirrorRoot || path.join('/tmp/opencode', `gaia-mirror-${crypto.randomUUID()}`) };
    return serialize(normalized.mirrorRoot, () => admitStart(normalized, verifySnapshot, reset, persist));
  };
  return { startMirror: options => start(options), resetMirror: options => start(options, true),
    stopMirror: ({ mirrorRoot, graceMs }) => serialize(mirrorRoot, async () => {
      const runtime = ownedRuntimes.get(path.resolve(mirrorRoot));
      if (runtime) return stopRuntimeWithLock(runtime, graceMs);
      const check = readAndVerifySentinel(mirrorRoot);
      if (!check.exists) return { ok: true, stopped: true };
      if (check.sentinel.generations) verifyLayout(mirrorRoot, check.sentinel);
      return withRootLock(mirrorRoot, () => stopOwned(mirrorRoot, graceMs));
    }) };
}

async function stopRuntimeWithLock(runtime, graceMs) {
  try {
    const check = readAndVerifySentinel(runtime.root);
    if (!check.exists || check.sentinel.generation !== runtime.control.generation) return runtime.stop({ graceMs });
    verifyLayout(runtime.root, check.sentinel);
  } catch (_) {
    // Unwritten/corrupt storage cannot revoke proven in-memory process ownership.
    return runtime.stop({ graceMs });
  }
  return withRootLock(runtime.root, () => runtime.stop({ graceMs, hasRootLock: true }));
}

const { startMirror, resetMirror, stopMirror } = createMirrorController();

function statusMirror({ mirrorRoot }) {
  return serialize(mirrorRoot, async () => {
    const check = readAndVerifySentinel(mirrorRoot);
    if (check.sentinel?.generations) verifyLayout(mirrorRoot, check.sentinel);
    let ready = false;
    if (check.sentinel?.phase === 'running' && check.sentinel.processes.every(identityRunning)) {
      try {
        verifyNetworkBoundary(check.sentinel.applicationPid);
        verifyProxyListener(check.sentinel.processes[check.sentinel.processes.length - 1].pid, check.sentinel.port);
        await requestHealth({ host: '127.0.0.1', port: check.sentinel.port }, check.sentinel.healthToken);
        ready = true;
      } catch (_) { /* Partial/degraded state is never reported as ready. */ }
    }
    return { ok: true, ...check, running: ready, partial: check.running && !ready,
      qualification: check.sentinel?.qualification || 'unqualified', mirrorRoot,
      capabilities: inspectSandboxCapabilities(), launchQualified: ready };
  });
}

function parseCliArgs(args) {
  const options = {};
  const command = args.shift();
  const names = { 'mirror-root': 'mirrorRoot', 'snapshot-bundle': 'snapshotBundle', port: 'port' };
  for (const arg of args) {
    const match = /^--([^=]+)=(.+)$/.exec(arg);
    if (!match || !names[match[1]]) throw new Error('UNSUPPORTED_OPTION: mutable source options are forbidden; use --snapshot-bundle');
    options[names[match[1]]] = match[1] === 'port' ? Number(match[2]) : match[2];
  }
  return { command, options };
}

function reportCleanupFailure(error) {
  process.exitCode = 1;
  // Do not recursively emit stream errors while handling a broken controller.
  try { fs.writeSync(2, `${error.message}\n`); } catch (_) { /* Ownership remains in memory. */ }
}

async function main() {
  try {
    const { command, options } = parseCliArgs(process.argv.slice(2));
    if (!command || command === '--help') {
      console.log('Commands: start/status/stop/reset. start/reset hold a foreground controller until stopped; use a separate terminal for status/stop/reset. --mirror-root=/absolute/private/root --snapshot-bundle=/offline/artifact --port=3004. Default launch requires read-only squashfs/erofs plus independently trusted acquisition provenance (currently unconfigured, fail closed). No live sources permitted.');
      return;
    }
    const operations = { start: startMirror, status: statusMirror, stop: stopMirror, reset: resetMirror };
    if (!operations[command]) throw new Error('UNKNOWN_COMMAND');
    const result = await operations[command](options);
    const supervision = result._runtime ? superviseMirror(result, { errorTargets: [process.stdout, process.stderr],
      onFailure: reportCleanupFailure }) : null;
    try {
      console.log(JSON.stringify(result));
      const stopped = await supervision;
      if (stopped?.unexpectedExit || stopped?.bookkeepingFailed) process.exitCode = 1;
      if (stopped?.bookkeepingFailed) reportCleanupFailure(result._runtime.bookkeepingFailure);
    } finally {
      if (result._runtime) {
        await result._runtime.stop().catch(() => { process.exitCode = 1; });
        await supervision; // Late signals remain installed until cleanup confirms death.
      }
    }
  } catch (error) {
    console.error(error.message);
    if (error.capabilities) console.error(JSON.stringify(error.capabilities));
    process.exitCode = 1;
    if (error.ownership) {
      await superviseMirror(error, { errorTargets: [process.stdout, process.stderr], onFailure: reportCleanupFailure });
    }
  }
}

if (require.main === module) void main();
module.exports = { SENTINEL_FILE, DEFAULT_MIRROR_PORT, validateMirrorRootSecurity,
  identifyProcess, writeMirrorSentinel, readAndVerifySentinel, startMirror, statusMirror,
  stopMirror, resetMirror, parseCliArgs, createMirrorController, requestHealth,
  superviseMirror, serializeControl, MAX_SENTINEL_BYTES };
