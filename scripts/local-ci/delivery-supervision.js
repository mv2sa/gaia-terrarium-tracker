'use strict';

// Cleanup-only capability; never an acceptance or command-selection input.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const context = new AsyncLocalStorage();
const trustedObservations = new WeakSet();
const POLICY = Object.freeze({ startupMs: 10000, termMs: 2000, killMs: 3000, pollMs: 25,
  validateMs: 90 * 60 * 1000, sourceMs: 100 * 60 * 1000, networkMs: 120000, pushMs: 95 * 60 * 1000,
  outputBytes: 16 * 1024 * 1024, frameBytes: 2048, groups: 32, coordinators: 64 });
const CONTROL_KEYS = ['DELIVERY_CONTROL_SOCKET', 'DELIVERY_CONTROL_TOKEN'];

function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Invalid process identity.');
  const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  const parent = Number(fields[1]), group = Number(fields[2]);
  if (!Number.isSafeInteger(parent) || parent < 0 || !Number.isSafeInteger(group) || group < 0
      || !/^\d+$/.test(fields[19] || '')) throw new Error('Unavailable process identity.');
  return { pid, parent, group, start: fields[19], state: fields[0] };
}
function descendant(pid, root) {
  for (let n = 0; n < 256 && pid > 1; n++) {
    if (pid === root) return true;
    pid = identity(pid).parent;
  }
  return false;
}
function groupAlive(pid) {
  // Zombies have terminated, but an unreaping container init can retain them.
  // Inspect group membership, not merely the leader or its descendant tree.
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) < 2) continue;
    let found;
    try { found = identity(Number(entry)); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; throw error; }
    if (found.group === pid && !['Z', 'X'].includes(found.state)) return true;
  }
  return false;
}
function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}
function bootIdentity() {
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(boot)) throw new Error('Unavailable boot identity.');
  return boot;
}
function evidenceIdentity(found, bootId) {
  return Object.freeze({ pid: found.pid, pgid: found.group, bootId, start: found.start });
}
function ownerStopped(owner) {
  try {
    const found = identity(owner.pid);
    return found.start === owner.start && ['Z', 'X'].includes(found.state);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return true;
    throw error;
  }
}
function framed(socket, receive, fail) {
  let buffer = '';
  socket.on('data', data => {
    buffer += data.toString('utf8');
    if (Buffer.byteLength(buffer) > POLICY.frameBytes) return fail();
    let end;
    while ((end = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { receive(JSON.parse(line)); } catch (_) { fail(); }
    }
  });
  socket.on('error', fail);
}
function controlValid(control) {
  return control && Object.keys(control).sort().join(',') === 'socket,token'
    && typeof control.socket === 'string' && path.isAbsolute(control.socket) && control.socket.length < 104
    && typeof control.token === 'string' && /^[a-f0-9]{64}$/.test(control.token);
}
function bridgeEnvironment(control) {
  if (!controlValid(control)) throw new Error('Invalid cleanup capability.');
  return { DELIVERY_CONTROL_SOCKET: control.socket, DELIVERY_CONTROL_TOKEN: control.token };
}
function bridgeFromEnvironment(env = process.env) {
  if (CONTROL_KEYS.every(key => env[key] === undefined)) return undefined;
  const control = { socket: env.DELIVERY_CONTROL_SOCKET, token: env.DELIVERY_CONTROL_TOKEN };
  if (!controlValid(control)) throw new Error('Invalid cleanup capability.');
  return control;
}

// Unix sun_path is bounded; a valid checkout-local TMPDIR can exceed it. Only
// tiny ephemeral control sockets use this fixed short platform parent. Snapshot
// data, logs and diagnostic coverage retain their controlled TMPDIR unchanged.
// The fsImpl seam tests parent validation, never selects a runtime control path.
function validateControlParent({ fsImpl = fs } = {}) {
  const parent = '/tmp', stat = fsImpl.lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== 0
      || ((stat.mode & 0o022) && !(stat.mode & 0o1000)) || fsImpl.realpathSync(parent) !== parent) {
    throw new Error('Unsafe supervision control parent.');
  }
  return parent;
}

async function createSupervision({ rootPid, signalGroupImpl = signalGroup, groupAliveImpl = groupAlive,
  termMs = POLICY.termMs, killMs = POLICY.killMs, requestId = crypto.randomBytes(16).toString('hex'),
  onObservation, onBindOperation } = {}) {
  if (!/^[a-f0-9]{32}$/.test(requestId)) throw new Error('Invalid supervision request identity.');
  const bootId = bootIdentity(), supervisor = evidenceIdentity(identity(process.pid), bootId);
  const directory = fs.mkdtempSync(path.join(validateControlParent(), 'delivery-'));
  try { fs.chmodSync(directory, 0o700); }
  catch (error) { fs.rmSync(directory, { recursive: true, force: true }); throw error; }
  const control = { socket: path.join(directory, 'control.sock'), token: crypto.randomBytes(32).toString('hex') };
  const groups = new Map(), coordinators = new Map(), sockets = new Set();
  let cancelling = false, cleanupUnknown = false, evidenceFailure = false, owner, sequence = 0, terminalObservation, termination;
  let registrations = 0, latestObservation, closing, boundOperation;
  const nativeEvidence = signalGroupImpl === signalGroup && groupAliveImpl === groupAlive;
  function observation(type, confirmed = false) {
    const value = Object.freeze({ version: 1, requestId, sequence: ++sequence, type,
      status: confirmed ? 'terminal-confirmed' : 'unknown', registrationSealed: cancelling,
      supervisor, owner: owner || null,
      groups: Object.freeze([...groups.values()]), coordinators: Object.freeze([...coordinators.values()]) });
    trustedObservations.add(value);
    latestObservation = value;
    return value;
  }
  // Synchronous persistence callback: admission ACK follows its successful return.
  // No callback return value grants proof. Async persistence must be composed by
  // the integration owner outside this synchronous admission boundary.
  function publish(value) {
    try {
      const returned = onObservation?.(value);
      if (returned && typeof returned.then === 'function') {
        Promise.resolve(returned).catch(() => {});
        throw new Error('Asynchronous observation persistence is unsupported.');
      }
      return true;
    } catch (_) { evidenceFailure = true; cleanupUnknown = true; return false; }
  }
  const server = net.createServer(socket => {
    if (sockets.size >= POLICY.groups + POLICY.coordinators) { evidenceFailure = true; socket.destroy(); return; }
    sockets.add(socket);
    let admitted = false;
    const refuse = () => socket.destroy();
    framed(socket, message => {
      if (message?.kind === 'bind-operation') {
        try {
          if (admitted || cancelling || evidenceFailure || Object.keys(message).sort().join(',') !== 'kind,operationId,pid,start,token,version'
            || message.version !== 1 || message.token !== control.token || !/^[a-f0-9]{32}$/.test(message.operationId)
            || !owner || message.pid !== rootPid() || message.pid !== owner.pid || message.start !== owner.start
            || !coordinators.has(owner.pid) || (boundOperation && boundOperation !== message.operationId)
            || typeof onBindOperation !== 'function') throw new Error('Operation binding refused.');
          const found = identity(message.pid);
          if (found.start !== owner.start || found.group !== owner.pid || bootIdentity() !== bootId) throw new Error('Operation binding refused.');
          const returned = onBindOperation(Object.freeze({ operationId: message.operationId, requestId, owner, supervisor }));
          if (returned && typeof returned.then === 'function') {
            Promise.resolve(returned).catch(() => {});
            throw new Error('Asynchronous binding is unsupported.');
          }
          if (cancelling || evidenceFailure) throw new Error('Operation binding refused.');
          boundOperation = message.operationId;
          admitted = true;
          socket.write('{"version":1,"admitted":true}\n');
        } catch (_) { evidenceFailure = true; cleanupUnknown = true; refuse(); }
        return;
      }
      if (admitted || cancelling || evidenceFailure || !message || Object.keys(message).sort().join(',') !== 'kind,pid,start,token,version'
          || message.version !== 1 || message.token !== control.token || !['coordinator', 'group'].includes(message.kind)) return refuse();
      const found = identity(message.pid);
      if (found.start !== message.start || !descendant(found.pid, rootPid())
          || (message.kind === 'group' && found.group !== found.pid)) return refuse();
      if (++registrations > POLICY.groups + POLICY.coordinators) { evidenceFailure = true; return refuse(); }
      const root = identity(rootPid());
      if (root.group !== root.pid || (owner && (owner.pid !== root.pid || owner.start !== root.start))) return refuse();
      owner ||= evidenceIdentity(root, bootId);
      if (!groups.has(root.pid)) groups.set(root.pid, owner);
      if (found.group === found.pid) {
        if (groups.has(found.pid) && groups.get(found.pid).start !== found.start) return refuse();
        if (!groups.has(found.pid) && groups.size >= POLICY.groups) { evidenceFailure = true; return refuse(); }
        groups.set(found.pid, evidenceIdentity(found, bootId));
      }
      if (message.kind === 'coordinator') {
        if (!groups.has(found.group) || (coordinators.has(found.pid) && coordinators.get(found.pid).start !== found.start)
            || (!coordinators.has(found.pid) && coordinators.size >= POLICY.coordinators)) { evidenceFailure = true; return refuse(); }
        coordinators.set(found.pid, evidenceIdentity(found, bootId));
      }
      if (!publish(observation('registered'))) return refuse();
      admitted = true;
      socket.write('{"version":1,"admitted":true}\n');
    }, refuse);
    socket.on('close', () => sockets.delete(socket));
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(control.socket, resolve); });
    fs.chmodSync(control.socket, 0o600);
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  async function terminateOwned() {
    cancelling = true;
    for (const socket of sockets) socket.destroy();
    const owned = new Set([rootPid(), ...groups.keys()].filter(pid => Number.isSafeInteger(pid) && pid > 1));
    const send = signal => { for (const pid of owned) try {
      if (groups.has(pid)) {
        try { if (identity(pid).start !== groups.get(pid).start) { cleanupUnknown = true; owned.delete(pid); continue; } }
        catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
      }
      signalGroupImpl(pid, signal);
    } catch (_) { cleanupUnknown = true; } };
    const wait = ms => new Promise(resolve => {
      const until = Date.now() + ms;
      const poll = () => {
        for (const pid of owned) {
          try { if (!groupAliveImpl(pid)) owned.delete(pid); } catch (_) { cleanupUnknown = true; }
        }
        if (!owned.size || Date.now() >= until) resolve(); else setTimeout(poll, POLICY.pollMs);
      }; poll();
    });
    send('SIGTERM'); await wait(termMs);
    send('SIGKILL'); await wait(killMs);
    let complete = Boolean(owner && owner.pid === rootPid() && groups.has(owner.pid) && coordinators.has(owner.pid))
      && !evidenceFailure && nativeEvidence;
    try {
      complete = complete && bootIdentity() === bootId && [...coordinators.values()].every(ownerStopped);
    } catch (_) { complete = false; }
    terminalObservation = observation('terminal', complete && !cleanupUnknown && !owned.size);
    if (!publish(terminalObservation)) {
      trustedObservations.delete(terminalObservation);
      terminalObservation = observation('terminal');
      publish(terminalObservation);
    }
    return { cleanup: cleanupUnknown || owned.size ? 'unknown' : 'confirmed' };
  }
  function terminate() { return termination ||= terminateOwned(); }
  async function closeOwned() {
    cancelling = true;
    if (!terminalObservation) { terminalObservation = observation('terminal'); publish(terminalObservation); }
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
  function close() { return closing ||= closeOwned(); }
  return { control, terminate, close, observation: () => latestObservation || observation('snapshot'),
    get cancelling() { return cancelling; } };
}

async function connectSupervision(control, { signal } = {}) {
  if (!controlValid(control)) throw new Error('Invalid cleanup capability.');
  const controller = new AbortController(), connections = new Set();
  const abort = () => { controller.abort(); for (const socket of connections) socket.destroy(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  function register(pid, kind, operationId) {
    return new Promise((resolve, reject) => {
      if (controller.signal.aborted) return reject(new Error('Cleanup admission refused.'));
      const socket = net.createConnection(control.socket); connections.add(socket);
      let admitted = false;
      const timer = setTimeout(() => socket.destroy(), POLICY.startupMs);
      const fail = () => { clearTimeout(timer); abort(); if (!admitted) reject(new Error('Cleanup admission refused.')); };
      socket.on('connect', () => {
        try { socket.write(JSON.stringify({ version: 1, token: control.token, kind, pid, start: identity(pid).start,
          ...(operationId === undefined ? {} : { operationId }) }) + '\n'); }
        catch (_) { socket.destroy(); }
      });
      framed(socket, message => {
        if (admitted || controller.signal.aborted || JSON.stringify(message) !== '{"version":1,"admitted":true}') return socket.destroy();
        admitted = true; clearTimeout(timer);
        resolve(() => { connections.delete(socket); socket.removeListener('close', fail); socket.end(); });
      }, () => socket.destroy());
      socket.on('close', fail);
    });
  }
  const release = await register(process.pid, 'coordinator');
  const registerGroup = pid => register(pid, 'group');
  const bindOperation = async operationId => {
    if (typeof operationId !== 'string' || !/^[a-f0-9]{32}$/.test(operationId)) throw new Error('Operation binding refused.');
    const releaseBinding = await register(process.pid, 'bind-operation', operationId);
    releaseBinding();
  };
  return { signal: controller.signal, registerGroup, bindOperation,
    run: fn => context.run({ signal: controller.signal, registerGroup, bindOperation }, fn),
    close() { signal?.removeEventListener('abort', abort); release(); for (const socket of connections) socket.destroy(); connections.clear(); } };
}

module.exports = { POLICY, identity, groupAlive, createSupervision, connectSupervision, bridgeEnvironment, bridgeFromEnvironment, validateControlParent,
  isSupervisionObservation: value => trustedObservations.has(value),
  isConfirmedTerminationObservation: value => trustedObservations.has(value) && value.type === 'terminal'
    && value.status === 'terminal-confirmed' && value.registrationSealed === true,
  currentSupervision: () => context.getStore() };
