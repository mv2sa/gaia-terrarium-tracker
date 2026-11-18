'use strict';

// Same-UID operator trust, not a cryptographic sandbox. Only the foreground
// supervisor writes this registry; journal/status reads never create it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { createSourceJournal } = require('./source-journal');
const { createSourcePushRecoveryStore } = require('./source-push-recovery-store');
const { canonicalBytes, domainHash } = require('./source-push-recovery-codec');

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
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C',
      GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' } })).trim();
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
  const journal = createSourceJournal({ cwd, commonDir: path.dirname(storage(cwd).root),
    ...(stateDir === undefined ? {} : { stateDir }) });
  const operation = journal.read(operationId);
  const status = journal.status().find(record => record.operationId === operationId);
  if (!status || status.coordinationState !== 'current' || status.cleanupState !== 'not-recorded') fail();
  return operation;
}
function readVerifiedChain(cwd, operation, check = () => {}) {
  check();
  const store = storage(cwd);
  store.directory(store.root, true);
  const entries = fs.readdirSync(store.root);
  if (entries.length > 256 || entries.some(name => !ID.test(name))) fail();
  const matches = [];
  for (const requestId of entries) {
    check();
    const dir = path.join(store.root, requestId); store.directory(dir, true);
    let storedBinding;
    check();
    try { storedBinding = store.read(path.join(dir, 'binding.json')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const binding = storedBinding.value;
    if (binding.operationId === operation.operationId) matches.push({ dir, requestId, binding, bindingDigest: storedBinding.digest });
  }
  if (matches.length !== 1) fail();
  const { dir, requestId, binding, bindingDigest } = matches[0];
  keys(binding, 'version,operationId,requestId,registryId,owner,supervisor,journalBinding,generation,registryDigest');
  if (binding.version !== 1 || binding.requestId !== requestId || !ID.test(binding.registryId)
    || !equal(binding.owner, operation.owner) || binding.journalBinding !== operation.bindingDigest
    || binding.generation !== operation.generation) fail();
  check();
  const storedRegistry = store.read(path.join(dir, 'registry.json')), registry = storedRegistry.value;
  keys(registry, 'version,registryId,requestId,supervisor,owner,storageIdentity');
  keys(registry.storageIdentity, 'device,inode,rootDevice,rootInode');
  const allocated = fs.lstatSync(dir), allocatedRoot = fs.lstatSync(store.root);
  if (!equal(registry.storageIdentity, { device: allocated.dev, inode: allocated.ino,
    rootDevice: allocatedRoot.dev, rootInode: allocatedRoot.ino }) || storedRegistry.digest !== binding.registryDigest) fail();
  if (registry.version !== 1 || registry.registryId !== binding.registryId || registry.requestId !== requestId
    || !equal(registry.supervisor, binding.supervisor) || !sameOwner(operation.owner, registry.owner)) fail();
  check();
  const head = store.read(path.join(dir, 'head.json')).value, seal = store.read(path.join(dir, 'seal.json')).value;
  keys(head, 'version,sequence,digest'); keys(seal, 'version,sequence,digest,bindingDigest,registryId,nativeConfirmed');
  if (head.version !== 1 || !Number.isSafeInteger(head.sequence) || head.sequence < 1 || head.sequence > 128
    || seal.version !== 1 || seal.sequence !== head.sequence || seal.digest !== head.digest || seal.nativeConfirmed !== true
    || seal.registryId !== binding.registryId || seal.bindingDigest !== bindingDigest) fail();
  const expected = ['registry.json', 'binding.json', 'head.json', 'seal.json',
    ...Array.from({ length: head.sequence }, (_, index) => `${index + 1}.json`)];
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
  const fileNames = ['registry.json', 'binding.json', 'head.json', 'seal.json',
    ...Array.from({ length: head.sequence }, (_, index) => `${index + 1}.json`)];
  return { store, dir, requestId, binding, bindingDigest, registry, storedRegistry, head, seal, previous,
    inventory, manifestPaths: fileNames.map(name => path.join(dir, name)).sort() };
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
  const { binding, bindingDigest, storedRegistry, head, previous, inventory } = readVerifiedChain(cwd, operation, check);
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

const MAX_NATIVE_FILES = 132;
const MAX_NATIVE_FILE_BYTES = 131072;
const MAX_NATIVE_MANIFEST_BYTES = MAX_NATIVE_FILES * MAX_NATIVE_FILE_BYTES;
function freezeTree(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeTree); Object.freeze(value); }
  return value;
}
function sameCanonical(left, right) {
  try { return canonicalBytes(left).equals(canonicalBytes(right)); } catch (_) { return false; }
}
function captureNativeManifest(common, files, check) {
  if (!Array.isArray(files) || files.length < 5 || files.length > MAX_NATIVE_FILES
    || files.some((file, index) => index > 0 && files[index - 1] >= file)) fail();
  const registry = path.join(common, 'delivery-source-v1'), defaultStore = path.join(registry, 'operations');
  const snapshots = createSourcePushRecoveryStore({ commonDir: common, registryDir: registry, storeDir: defaultStore });
  const boundFiles = [], directories = new Map();
  let total = 0;
  for (const file of files) {
    check();
    const captured = snapshots.captureSnapshot([file]);
    total += captured.snapshot.files[0].size;
    if (captured.snapshot.files.length !== 1 || total > MAX_NATIVE_MANIFEST_BYTES) fail();
    boundFiles.push(captured.snapshot.files[0]);
    for (const directory of captured.snapshot.directories) {
      const previous = directories.get(directory.path);
      if (previous && !sameCanonical(previous, directory)) fail();
      directories.set(directory.path, directory);
    }
  }
  const body = { directories: [...directories.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    files: boundFiles };
  return { ...body, sha256: domainHash('source-push-recovery-snapshot-v1', body) };
}
function strictNativeIdentity(value) {
  nativeIdentity(value);
  if (value.pid < 2 || value.pgid < 2 || value.start === '0') fail();
}
function strictAbsence(chain, check) {
  function readBootId() {
    check();
    let value;
    try { value = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (_) { fail(); }
    check();
    if (!/^[a-f0-9-]{36}$/.test(value)) fail();
    return value;
  }
  const bootId = readBootId();
  const identities = [chain.registry.supervisor, chain.registry.owner,
    ...chain.previous.groups, ...chain.previous.coordinators];
  const pids = new Map(), processGroups = new Set();
  for (const value of identities) {
    strictNativeIdentity(value);
    if (value.bootId !== bootId) fail();
    if (pids.has(value.pid) && !equal(pids.get(value.pid), value)) fail();
    pids.set(value.pid, value);
  }
  for (const value of chain.previous.groups) processGroups.add(value.pgid);
  const { identity, consumeProcStatReadWitness } = require('../local-ci/delivery-supervision');
  let accommodatedPid = null;
  for (let pass = 0; pass < 2; pass++) {
    check();
    if (pass > 0 && readBootId() !== bootId) fail();
    for (const pid of pids.keys()) {
      check();
      let returned = false;
      try { identity(pid); returned = true; }
      catch (error) {
        if (consumeProcStatReadWitness(error, pid) !== 'absent') fail();
      }
      check();
      if (returned) fail();
    }
    check();
    let entries;
    try { entries = fs.readdirSync('/proc'); } catch (_) { fail(); }
    check();
    let restart = false;
    for (const entry of entries) {
      check();
      if (!/^\d+$/.test(entry) || Number(entry) < 2) continue;
      const pid = Number(entry);
      if (pass > 0 && pid === accommodatedPid) fail();
      let found;
      try { found = identity(pid); }
      catch (error) {
        const witness = consumeProcStatReadWitness(error, pid);
        check();
        if (witness === 'absent') continue;
        if (pass !== 0 || witness !== 'terminal-teardown' || accommodatedPid !== null || pids.has(pid)) fail();
        check();
        let returned = false;
        try { identity(pid); returned = true; }
        catch (confirmationError) {
          if (consumeProcStatReadWitness(confirmationError, pid) !== 'absent') fail();
        }
        check();
        if (returned) fail();
        accommodatedPid = pid;
        restart = true;
        break;
      }
      check();
      if (found.pid === accommodatedPid || pids.has(found.pid) || processGroups.has(found.group)) fail();
    }
    check();
    if (restart) continue;
    return bootId;
  }
  fail();
}
function nativeProof(chain, bootId, manifest) {
  const proof = { policy: 'absent-same-boot-v1', bootId, requestId: chain.requestId,
    registryId: chain.binding.registryId,
    registryDigest: hash(encode([chain.storedRegistry.digest, chain.bindingDigest, chain.head.digest])),
    supervisor: chain.registry.supervisor, owner: chain.registry.owner,
    groups: chain.previous.groups, coordinators: chain.previous.coordinators, manifest };
  return freezeTree({ ...proof, sha256: domainHash('source-push-recovery-proof-v1', proof) });
}
function stableNativeProof(cwd, operation, common, check, expectedProof) {
  const before = readVerifiedChain(cwd, operation, check);
  const firstBoot = strictAbsence(before, check);
  const firstManifest = captureNativeManifest(common, before.manifestPaths, check);
  const middle = readVerifiedChain(cwd, operation, check);
  const secondManifest = captureNativeManifest(common, middle.manifestPaths, check);
  const after = readVerifiedChain(cwd, operation, check);
  const thirdManifest = captureNativeManifest(common, after.manifestPaths, check);
  const secondBoot = strictAbsence(after, check);
  if (firstBoot !== secondBoot || !equal(before.binding, after.binding)
    || before.bindingDigest !== after.bindingDigest || !equal(before.registry, after.registry)
    || !equal(before.previous, after.previous) || !equal(before.manifestPaths, after.manifestPaths)
    || !sameCanonical(firstManifest, secondManifest) || !sameCanonical(secondManifest, thirdManifest)) fail();
  const proof = nativeProof(after, secondBoot, thirdManifest);
  if (expectedProof && !sameCanonical(proof, expectedProof)) fail();
  return proof;
}
function verifyCurrentPushTermination({ cwd, operationId, signal } = {}) {
  const check = () => { if (signal?.aborted) fail(); };
  check();
  if (!ID.test(operationId)) fail();
  const journal = createSourceJournal({ cwd });
  const predecessor = journal.inspectCurrentPush(operationId);
  const operation = predecessor.operation;
  if (operation.kind !== 'push' || ![null, 'unknown'].includes(operation.outcome)
    || !operation.phases.some(phase => phase.phase === 'intent')) fail();
  const common = predecessor.journal.common.path;
  if (path.dirname(storage(cwd).root) !== common) fail();
  const proof = stableNativeProof(cwd, operation, common, check);
  const after = journal.inspectCurrentPush(operationId);
  if (!sameCanonical(predecessor, after)) fail();
  check();
  return freezeTree({ predecessor, proof });
}
function expectedReservation(record, stateDir) {
  return { version: 1, operationId: record.operationId, stateDir, owner: record.owner,
    repo: record.pin.repo, base: record.pin.base, generation: record.generation, bindingDigest: record.bindingDigest };
}
function captureCurrentReservation(common, scopeId, expected, check = () => {}) {
  check();
  const registry = path.join(common, 'delivery-source-v1'), stateDir = path.join(registry, 'operations');
  const snapshots = createSourcePushRecoveryStore({ commonDir: common, registryDir: registry, storeDir: stateDir });
  const file = path.join(registry, `${scopeId}.lock`, 'owner.json');
  const captured = snapshots.captureSnapshot([file]);
  check();
  let value;
  try { value = JSON.parse(captured.rawBytes.get(file).toString('utf8')); } catch (_) { fail(); }
  if (!sameCanonical(value, expected)) fail();
  return captured.snapshot;
}
function verifyClaimNativeBinding(cwd, claim, successor, check) {
  if (!ID.test(claim.requestId)) fail();
  check();
  const native = storage(cwd);
  const entries = fs.readdirSync(native.root);
  if (entries.length > 256 || entries.some(name => !ID.test(name)) || !entries.includes(claim.requestId)) fail();
  const dir = path.join(native.root, claim.requestId);
  native.directory(dir, true);
  check();
  const storedRegistry = native.read(path.join(dir, 'registry.json'));
  check();
  const storedBinding = native.read(path.join(dir, 'binding.json'));
  const registry = storedRegistry.value, binding = storedBinding.value;
  keys(registry, 'version,registryId,requestId,supervisor,owner,storageIdentity');
  keys(registry.storageIdentity, 'device,inode,rootDevice,rootInode');
  keys(binding, 'version,operationId,requestId,registryId,owner,supervisor,journalBinding,generation,registryDigest');
  const allocated = fs.lstatSync(dir), rootStat = fs.lstatSync(native.root);
  if (!equal(registry.storageIdentity, { device: allocated.dev, inode: allocated.ino,
    rootDevice: rootStat.dev, rootInode: rootStat.ino })) fail();
  if (storedRegistry.digest !== binding.registryDigest || registry.version !== 1 || binding.version !== 1
    || registry.requestId !== claim.requestId || binding.requestId !== claim.requestId
    || registry.registryId !== binding.registryId || !ID.test(binding.registryId)) fail();
  if (!sameOwner(successor.owner, registry.owner)) fail();
  if (binding.owner.pid !== successor.owner.pid || binding.owner.boot !== successor.owner.boot
    || binding.owner.ticks !== successor.owner.ticks || binding.owner.token !== successor.owner.token) fail();
  if (!equal(registry.supervisor, binding.supervisor)) fail();
  if (binding.operationId !== successor.operationId || binding.journalBinding !== successor.bindingDigest
    || binding.generation !== successor.generation) fail();
  nativeIdentity(registry.supervisor);
  if (registry.supervisor.bootId !== registry.owner.bootId || registry.owner.bootId !== successor.owner.boot) fail();
  check();
}
function readOldPredecessorSnapshot(common, plan, operation, check) {
  const registry = path.join(common, 'delivery-source-v1'), stateDir = path.join(registry, 'operations');
  const store = createSourcePushRecoveryStore({ commonDir: common, registryDir: registry, storeDir: stateDir });
  const paths = [path.join(stateDir, `${operation.operationId}.json`),
    path.join(registry, `${operation.operationId}.locator`, 'binding.json')];
  check();
  const before = store.captureSnapshot(paths);
  if (!store.compareSnapshots(plan.raw, before.snapshot)) fail();
  let boundOperation, boundLocator;
  try {
    boundOperation = JSON.parse(before.rawBytes.get(paths[0]).toString('utf8'));
    boundLocator = JSON.parse(before.rawBytes.get(paths[1]).toString('utf8'));
  } catch (_) { fail(); }
  if (!equal(boundOperation, operation) || hash(encode(boundLocator)) !== operation.bindingDigest) fail();
  check();
  const after = store.captureSnapshot(paths);
  if (!store.compareSnapshots(plan.raw, after.snapshot) || !sameCanonical(before.snapshot, after.snapshot)) fail();
}
function validateTransferredView(view, intentId, successorOperationId, journal, cwd, check) {
  check();
  if (!view || typeof view !== 'object' || !view.plan || !view.claim || !view.handoff || !view.successor
    || !view.reservation || view.reservation === null) fail();
  const { plan, claim, handoff, successor, reservation } = view;
  if (plan.intentId !== intentId || claim.intentId !== intentId || handoff.intentId !== intentId
    || plan.planId !== claim.planId || plan.planId !== handoff.planId || handoff.successorId !== successorOperationId
    || claim.operationId !== successorOperationId || successor.operationId !== successorOperationId
    || plan.successor?.kind !== 'push' || successor.kind !== 'push' || successor.number !== null
    || handoff.scopeId !== plan.journal.scopeId || claim.successorBinding !== successor.bindingDigest
    || handoff.successorBinding !== successor.bindingDigest || claim.requestIdentity !== successor.requestIdentity
    || !sameCanonical(claim.owner, successor.owner)) fail();
  if (!ID.test(claim.requestId)) fail();
  const status = journal.status().find(item => item.operationId === successorOperationId);
  if (!status || status.coordinationState !== 'current' || status.cleanupState !== 'not-recorded'
    || status.kind !== 'push' || status.bindingDigest !== successor.bindingDigest
    || status.generation !== successor.generation) fail();
  const actual = journal.read(successorOperationId);
  if (!sameCanonical(actual, successor) || successor.generation !== handoff.generation
    || successor.generation !== handoff.previousGeneration + 1
    || handoff.previousGeneration !== plan.predecessor.generation
    || handoff.predecessorId !== plan.predecessor.operationId
    || handoff.predecessorBinding !== plan.predecessor.bindingDigest
    || handoff.predecessorRawSha256 !== plan.predecessor.raw.sha256
    || handoff.reservationRawSha256 !== plan.predecessor.reservation.sha256
    || handoff.nativeProofSha256 !== plan.nativeProof.sha256) fail();
  const native = storage(cwd), common = path.dirname(native.root), registry = path.join(common, 'delivery-source-v1');
  const stateDir = path.join(registry, 'operations'), scopeId = hash(encode([successor.pin.repo.toLowerCase(), successor.pin.base]));
  const stores = createSourcePushRecoveryStore({ commonDir: common, registryDir: registry, storeDir: stateDir });
  const journalMeta = { common: stores.directoryMetadata(common), registry: stores.directoryMetadata(registry),
    store: stores.directoryMetadata(stateDir), scopeId };
  if (!sameCanonical(plan.journal, journalMeta) || scopeId !== handoff.scopeId
    || !sameCanonical(reservation, expectedReservation(successor, stateDir))
    || reservation.operationId !== successorOperationId || reservation.generation !== successor.generation
    || reservation.bindingDigest !== successor.bindingDigest || reservation.repo !== successor.pin.repo
    || reservation.base !== successor.pin.base) fail();
  // This is the current successor owner file; never reopen the replaced predecessor pointer.
  const reservationSnapshot = captureCurrentReservation(common, scopeId, reservation, check);
  check();
  const predecessor = journal.read(plan.predecessor.operationId);
  check();
  if (plan.predecessor.kind !== 'push' || ![null, 'unknown'].includes(plan.predecessor.outcome)
    || plan.predecessor.hasIntent !== true || plan.predecessor.operationId !== predecessor.operationId
    || predecessor.kind !== 'push' || ![null, 'unknown'].includes(predecessor.outcome)
    || predecessor.generation !== plan.predecessor.generation || predecessor.bindingDigest !== plan.predecessor.bindingDigest
    || !sameCanonical(predecessor.owner, plan.predecessor.owner) || !predecessor.phases.some(phase => phase.phase === 'intent')
    || !sameCanonical(plan.successor.pin, successor.pin)
    || (plan.version === 2 ? !sameCanonical(plan.successor.acceptance, successor.acceptanceIdentity) ||
      !sameCanonical(plan.predecessor.acceptanceIdentity, predecessor.acceptanceIdentity)
      : ['runId', 'fingerprint', 'candidateTree', 'comparisonBase']
        .some(key => plan.successor.acceptance?.[key] !== successor.acceptanceIdentity?.[key]))
    || scopeId !== hash(encode([predecessor.pin.repo.toLowerCase(), predecessor.pin.base]))) fail();
  readOldPredecessorSnapshot(common, plan.predecessor, predecessor, check);
  if (claim.requestId === plan.nativeProof.requestId || claim.requestId === intentId) fail();
  check();
  verifyClaimNativeBinding(cwd, claim, successor, check);
  check();
  return { plan, claim, handoff, successor, reservation, reservationSnapshot, predecessor, common, journalMeta, scopeId };
}
function verifyTransferredPushTermination({ cwd, intentId, successorOperationId, signal } = {}) {
  const check = () => { if (signal?.aborted) fail(); };
  check();
  if (!ID.test(intentId) || !ID.test(successorOperationId)) fail();
  const journal = createSourceJournal({ cwd });
  check();
  const committed = journal.readPushRecovery(intentId);
  check();
  const view = validateTransferredView(committed, intentId, successorOperationId, journal, cwd, check);
  const proof = stableNativeProof(cwd, view.predecessor, view.common, check, view.plan.nativeProof);
  check();
  const reread = journal.readPushRecovery(intentId);
  check();
  if (!sameCanonical(committed, reread)) fail();
  check();
  const current = journal.status().find(item => item.operationId === successorOperationId);
  check();
  const currentOperation = journal.read(successorOperationId);
  if (!current || current.coordinationState !== 'current' || current.cleanupState !== 'not-recorded'
    || !sameCanonical(currentOperation, view.successor) || !sameCanonical(journal.read(view.predecessor.operationId), view.predecessor)) fail();
  const currentStore = createSourcePushRecoveryStore({ commonDir: view.common,
    registryDir: path.join(view.common, 'delivery-source-v1'),
    storeDir: path.join(view.common, 'delivery-source-v1', 'operations') });
  check();
  const oldAgain = currentStore.captureSnapshot([path.join(view.common, 'delivery-source-v1', 'operations',
    `${view.predecessor.operationId}.json`), path.join(view.common, 'delivery-source-v1',
    `${view.predecessor.operationId}.locator`, 'binding.json')]);
  if (!currentStore.compareSnapshots(view.plan.predecessor.raw, oldAgain.snapshot)) fail();
  const reservationAfter = captureCurrentReservation(view.common, view.scopeId, view.reservation, check);
  if (!sameCanonical(view.reservationSnapshot, reservationAfter)) fail();
  check();
  return proof;
}

module.exports = { createSourceSupervisionEvidence, verifySourceTermination,
  verifyCurrentPushTermination, verifyTransferredPushTermination };
