'use strict';

// Same-UID operator trust, not a cryptographic sandbox. Only the foreground
// supervisor writes this registry; journal/status reads never create it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { createSourceJournal } = require('./source-journal');

const ID = /^[a-f0-9]{32}$/;
const MAX_BYTES = 131072;
const fail = () => { throw new Error('Source termination evidence unavailable.'); };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const encode = value => JSON.stringify(value);
const equal = (a, b) => encode(a) === encode(b);
const randomId = () => crypto.randomBytes(16).toString('hex');
function keys(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== names.split(',').sort().join(',')) fail();
}
function nativeIdentity(value) {
  keys(value, 'pid,pgid,bootId,start');
  if (!Number.isSafeInteger(value.pid) || value.pid < 2 || !Number.isSafeInteger(value.pgid)
    || !/^[a-f0-9-]{36}$/.test(value.bootId) || !/^\d+$/.test(value.start)) fail();
}
function sameOwner(owner, native) {
  return owner.pid === native.pid && owner.boot === native.bootId && owner.ticks === native.start && native.pgid === native.pid;
}
function storage(cwd) {
  const common = String(execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).trim();
  if (!path.isAbsolute(common) || path.normalize(common) !== common) fail();
  const root = path.join(common, 'delivery-supervision-v1'), seen = new Map(), uid = process.getuid();
  function directory(target, privateMode = false) {
    const chain = [];
    for (let p = target; ; p = path.dirname(p)) { chain.unshift(p); if (p === path.dirname(p)) break; }
    for (const p of chain) {
      const stat = fs.lstatSync(p);
      const sticky = ['/tmp', '/var/tmp'].includes(p) && stat.uid === 0 && (stat.mode & 0o1000);
      if (!stat.isDirectory() || ![uid, 0].includes(stat.uid) || (stat.mode & 0o022) && !sticky) fail();
      const inode = `${stat.dev}:${stat.ino}`;
      if (seen.has(p) && seen.get(p) !== inode) fail();
      seen.set(p, inode);
    }
    if (fs.realpathSync(target) !== target) fail();
    const stat = fs.lstatSync(target);
    if (privateMode && (stat.uid !== uid || stat.mode & 0o077)) fail();
  }
  function ensure(target) {
    try { directory(target, true); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      directory(path.dirname(target));
      fs.mkdirSync(target, { mode: 0o700 }); fsyncDirectory(fs, path.dirname(target)); directory(target, true);
    }
  }
  function read(file) {
    directory(path.dirname(file), true);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > MAX_BYTES) fail();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || !opened.isFile()
        || opened.uid !== uid || opened.mode & 0o077 || opened.size > MAX_BYTES) fail();
      const buffer = Buffer.alloc(MAX_BYTES + 1); let size = 0, count;
      while ((count = fs.readSync(fd, buffer, size, buffer.length - size, null))) { size += count; if (size > MAX_BYTES) fail(); }
      directory(path.dirname(file), true);
      const after = fs.lstatSync(file);
      if (after.ino !== opened.ino || after.dev !== opened.dev || after.nlink !== 1) fail();
      const bytes = buffer.subarray(0, size).toString('utf8');
      return { value: JSON.parse(bytes), digest: hash(bytes) };
    } finally { fs.closeSync(fd); }
  }
  function write(file, value, immutable = true) {
    directory(path.dirname(file), true);
    try { read(file); if (immutable) fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const bytes = encode(value); if (Buffer.byteLength(bytes) > MAX_BYTES) fail();
    writeFileAtomicDurable(fs, file, bytes);
    if (read(file).digest !== hash(bytes)) fail();
    return hash(bytes);
  }
  return { root, directory, ensure, read, write };
}

function currentOperation(cwd, operationId, stateDir) {
  const journal = createSourceJournal({ cwd, ...(stateDir === undefined ? {} : { stateDir }) });
  const operation = journal.read(operationId);
  const status = journal.status().find(record => record.operationId === operationId);
  if (!status || status.coordinationState !== 'current' || status.cleanupState !== 'not-recorded') fail();
  return operation;
}
function extend(previous, record) {
  keys(record, 'version,requestId,sequence,type,status,registrationSealed,supervisor,owner,groups,coordinators');
  nativeIdentity(record.supervisor); nativeIdentity(record.owner);
  if (record.version !== 1 || !ID.test(record.requestId) || !Number.isSafeInteger(record.sequence)
    || record.sequence < 1 || record.sequence > 128 || !['registered', 'terminal'].includes(record.type)
    || !['unknown', 'terminal-confirmed'].includes(record.status) || typeof record.registrationSealed !== 'boolean'
    || !Array.isArray(record.groups) || !record.groups.length || record.groups.length > 32
    || !Array.isArray(record.coordinators) || !record.coordinators.length || record.coordinators.length > 64) fail();
  if (record.owner.pid !== record.owner.pgid || !record.groups.some(group => equal(group, record.owner))
    || !record.coordinators.some(coordinator => equal(coordinator, record.owner))) fail();
  if (previous && (record.sequence !== previous.sequence + 1 || record.requestId !== previous.requestId
    || !equal(record.owner, previous.owner) || !equal(record.supervisor, previous.supervisor)
    || previous.type === 'terminal')) fail();
  if (!previous && record.sequence !== 1) fail();
  for (const kind of ['groups', 'coordinators']) {
    const ids = new Set();
    for (const value of record[kind]) {
      nativeIdentity(value);
      if (value.bootId !== record.owner.bootId || ids.has(value.pid) || kind === 'groups' && value.pgid !== value.pid) fail();
      ids.add(value.pid);
    }
    if (previous && previous[kind].some(value => !record[kind].some(next => equal(value, next)))) fail();
  }
  if (record.coordinators.some(value => !record.groups.some(group => group.pid === value.pgid))) fail();
}

function createSourceSupervisionEvidence({ cwd, requestId } = {}) {
  if (!ID.test(requestId)) fail();
  const store = storage(cwd), registryId = randomId(), dir = path.join(store.root, requestId);
  let previous, previousDigest = null, binding, poisoned = false;
  const groups = new Map(), coordinators = new Map();
  function guarded(fn) {
    if (poisoned) fail();
    try { return fn(); } catch (_) {
      poisoned = true;
      // A failed final directory fsync must not leave a readable apparent seal.
      try { fs.unlinkSync(path.join(dir, 'seal.json')); fsyncDirectory(fs, dir); } catch (_) { /* fail closed in this recorder */ }
      fail();
    }
  }
  function onObservation(record) { return guarded(() => {
    const native = require('../local-ci/delivery-supervision');
    if (!native.isSupervisionObservation(record) || record.requestId !== requestId) fail();
    extend(previous, record);
    if (!previous) {
      store.ensure(store.root);
      if (fs.readdirSync(store.root).length >= 256) fail();
      // Exclusive request allocation. Never resume or repair an old writer.
      fs.mkdirSync(dir, { mode: 0o700 }); fsyncDirectory(fs, store.root);
      const allocated = fs.lstatSync(dir), allocatedRoot = fs.lstatSync(store.root);
      store.write(path.join(dir, 'registry.json'), { version: 1, registryId, requestId,
        supervisor: record.supervisor, owner: record.owner,
        storageIdentity: { device: allocated.dev, inode: allocated.ino, rootDevice: allocatedRoot.dev, rootInode: allocatedRoot.ino } });
    }
    for (const [kind, map] of [['groups', groups], ['coordinators', coordinators]]) {
      for (const value of record[kind]) if (!map.has(value.pid)) map.set(value.pid,
        { registrationId: randomId(), token: randomId(), native: value });
    }
    const envelope = { version: 1, registryId, previousDigest, record,
      groups: [...groups.values()], coordinators: [...coordinators.values()] };
    const digest = store.write(path.join(dir, `${record.sequence}.json`), envelope);
    store.write(path.join(dir, 'head.json'), { version: 1, sequence: record.sequence, digest }, false);
    if (record.type === 'terminal' && native.isConfirmedTerminationObservation(record) && binding) {
      store.write(path.join(dir, 'seal.json'), { version: 1, sequence: record.sequence, digest,
        bindingDigest: hash(encode(binding)), registryId, nativeConfirmed: true });
    }
    previous = record; previousDigest = digest;
  }); }
  function bindOperation(input) { return guarded(() => {
    keys(input, 'operationId,requestId,owner,supervisor');
    if (!ID.test(input.operationId) || input.requestId !== requestId || !previous || previous.registrationSealed
      || previous.type !== 'registered' || !equal(previous.owner, input.owner) || !equal(previous.supervisor, input.supervisor)) fail();
    const operation = currentOperation(cwd, input.operationId);
    if (!sameOwner(operation.owner, previous.owner)) fail();
    const value = { version: 1, operationId: operation.operationId, requestId, registryId, owner: operation.owner,
      supervisor: previous.supervisor, journalBinding: operation.bindingDigest, generation: operation.generation,
      registryDigest: store.read(path.join(dir, 'registry.json')).digest };
    if (binding) { if (!equal(binding, value) || store.read(path.join(dir, 'binding.json')).digest !== hash(encode(binding))) fail(); }
    else { store.write(path.join(dir, 'binding.json'), value); binding = value; }
  }); }
  return { onObservation, bindOperation };
}

function verifySourceTermination({ cwd, stateDir, operation, signal } = {}) {
  const check = () => { if (signal?.aborted) fail(); };
  check();
  if (!operation || !ID.test(operation.operationId)) fail();
  const actual = currentOperation(cwd, operation.operationId, stateDir);
  if (!equal(actual, operation)) fail();
  const store = storage(cwd); store.directory(store.root, true);
  const entries = fs.readdirSync(store.root);
  if (entries.length > 256 || entries.some(name => !ID.test(name))) fail();
  const matches = [];
  for (const requestId of entries) {
    const dir = path.join(store.root, requestId); store.directory(dir, true);
    let storedBinding;
    try { storedBinding = store.read(path.join(dir, 'binding.json')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const binding = storedBinding.value;
    if (binding.operationId === operation.operationId) matches.push({ dir, requestId, binding, bindingDigest: storedBinding.digest });
  }
  if (matches.length !== 1) fail();
  const { dir, requestId, binding, bindingDigest } = matches[0];
  keys(binding, 'version,operationId,requestId,registryId,owner,supervisor,journalBinding,generation,registryDigest');
  if (binding.version !== 1 || binding.requestId !== requestId || !ID.test(binding.registryId)
    || !equal(binding.owner, operation.owner) || binding.journalBinding !== operation.bindingDigest || binding.generation !== operation.generation) fail();
  const storedRegistry = store.read(path.join(dir, 'registry.json')), registry = storedRegistry.value;
  keys(registry, 'version,registryId,requestId,supervisor,owner,storageIdentity');
  keys(registry.storageIdentity, 'device,inode,rootDevice,rootInode');
  const allocated = fs.lstatSync(dir), allocatedRoot = fs.lstatSync(store.root);
  if (!equal(registry.storageIdentity, { device: allocated.dev, inode: allocated.ino,
    rootDevice: allocatedRoot.dev, rootInode: allocatedRoot.ino }) || storedRegistry.digest !== binding.registryDigest) fail();
  if (registry.version !== 1 || registry.registryId !== binding.registryId || registry.requestId !== requestId
    || !equal(registry.supervisor, binding.supervisor) || !sameOwner(operation.owner, registry.owner)) fail();
  const head = store.read(path.join(dir, 'head.json')).value, seal = store.read(path.join(dir, 'seal.json')).value;
  keys(head, 'version,sequence,digest'); keys(seal, 'version,sequence,digest,bindingDigest,registryId,nativeConfirmed');
  if (head.version !== 1 || !Number.isSafeInteger(head.sequence) || head.sequence < 1 || head.sequence > 128
    || seal.version !== 1 || seal.sequence !== head.sequence || seal.digest !== head.digest || seal.nativeConfirmed !== true
    || seal.registryId !== binding.registryId || seal.bindingDigest !== bindingDigest) fail();
  const expected = ['registry.json', 'binding.json', 'head.json', 'seal.json', ...Array.from({ length: head.sequence }, (_, i) => `${i + 1}.json`)];
  if (!equal(fs.readdirSync(dir).sort(), expected.sort())) fail();
  let previous, previousDigest = null, inventory;
  for (let sequence = 1; sequence <= head.sequence; sequence++) {
    check();
    const entry = store.read(path.join(dir, `${sequence}.json`)), value = entry.value;
    keys(value, 'version,registryId,previousDigest,record,groups,coordinators');
    if (value.version !== 1 || value.registryId !== binding.registryId || value.previousDigest !== previousDigest
      || value.record.sequence !== sequence || value.record.requestId !== requestId || !equal(value.record.owner, registry.owner)
      || !equal(value.record.supervisor, registry.supervisor)) fail();
    extend(previous, value.record);
    for (const kind of ['groups', 'coordinators']) {
      if (!Array.isArray(value[kind]) || !equal(value[kind].map(item => item.native), value.record[kind])) fail();
      const ids = new Set(), tokens = new Set();
      for (const item of value[kind]) {
        keys(item, 'registrationId,token,native');
        if (!ID.test(item.registrationId) || !ID.test(item.token) || ids.has(item.registrationId) || tokens.has(item.token)) fail();
        ids.add(item.registrationId); tokens.add(item.token);
      }
      if (inventory && inventory[kind].some(old => !value[kind].some(next => equal(old, next)))) fail();
    }
    inventory = value; previous = value.record; previousDigest = entry.digest;
  }
  if (previousDigest !== head.digest || previous.type !== 'terminal' || previous.status !== 'terminal-confirmed'
    || previous.registrationSealed !== true) fail();
  // Recheck ALL group members and coordinator native identities, not PID absence.
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (boot !== operation.owner.boot) fail();
  const live = [];
  const { identity } = require('../local-ci/delivery-supervision');
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) < 2) continue;
    try { live.push(identity(Number(name))); } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  for (const group of previous.groups) {
    if (live.some(found => found.group === group.pid && !['Z', 'X'].includes(found.state))) fail();
    if (live.some(found => found.pid === group.pid && found.start !== group.start)) fail();
  }
  for (const coordinator of previous.coordinators) {
    if (live.some(found => found.pid === coordinator.pid && (found.start !== coordinator.start || !['Z', 'X'].includes(found.state)))) fail();
  }
  check();
  return { version: 1, operationId: operation.operationId, owner: operation.owner, ownerState: 'terminated',
    registryId: binding.registryId, registryDigest: hash(encode([storedRegistry.digest, bindingDigest, head.digest])),
    registryComplete: true, groupsChecked: true,
    groups: inventory.groups.map(group => ({ registrationId: group.registrationId,
      role: group.native.pid === operation.owner.pid ? 'worker' : 'registered',
      identity: group.native.pid === operation.owner.pid ? operation.owner : {
        pid: group.native.pid, boot: group.native.bootId, ticks: group.native.start, token: group.token },
      pgid: group.native.pid, termination: 'terminated', membersChecked: true })) };
}

module.exports = { createSourceSupervisionEvidence, verifySourceTermination };
