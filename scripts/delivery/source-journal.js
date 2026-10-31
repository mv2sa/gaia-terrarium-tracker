'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { oid, slug, ref } = require('./source-state');
const { readHistoricalMergeProof } = require('./source-reconcile');

const ID = /^[a-f0-9]{32}$/;
const MAX_BYTES = 32768;
const MAX_RECORDS = 256;
const fail = () => { throw new Error('Unsafe or unresolved source journal.'); };
const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scopeFor = pin => digest([pin.repo.toLowerCase(), pin.base]);
function immutable(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(immutable); Object.freeze(value); }
  return value;
}
function keys(value, allowed, required = allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key))
    || required.some(key => !Object.hasOwn(value, key))) fail();
}
function text(value) { return typeof value === 'string' && /^[A-Za-z0-9_.:/@+-]{1,256}$/.test(value); }
function identity(value) {
  keys(value, ['runId', 'fingerprint', 'candidateTree', 'comparisonBase', 'receiptId', 'reviewId', 'policy', 'artifactDigest'], []);
  if (Object.values(value).some(item => !text(item))) fail();
}
function pinSchema(pin) {
  keys(pin, ['repo', 'head', 'tree', 'branch', 'base', 'baseOid']);
  if (!slug(pin.repo) || ![pin.head, pin.tree, pin.baseOid].every(oid)) fail();
  ref(pin.branch); ref(pin.base);
  if (pin.branch.startsWith('refs/') || pin.base.startsWith('refs/')) fail();
}
function ownerSchema(owner) {
  keys(owner, ['pid', 'boot', 'ticks', 'token']);
  if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || !text(owner.boot)
    || !/^\d+$/.test(owner.ticks) || !ID.test(owner.token)) fail();
}
function metadata(value) {
  keys(value, ['number', 'mergedCommit', 'mergedTree', 'parent', 'status', 'remoteId'], []);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'number' || key === 'status') {
      if (!Number.isSafeInteger(item) || item < 1) fail();
    } else if (['mergedCommit', 'mergedTree', 'parent'].includes(key) ? !oid(item) : !text(item)) fail();
  }
}
function recordSchema(record) {
  keys(record, ['version', 'operationId', 'kind', 'pin', 'number', 'requestIdentity', 'acceptanceIdentity',
    'reviewIdentity', 'owner', 'phases', 'outcome', 'bindingDigest', 'generation']);
  if (record.version !== 1 || !ID.test(record.operationId) || !['push', 'pr', 'merge'].includes(record.kind)
    || record.number !== null && (!Number.isSafeInteger(record.number) || record.number < 1)
    || !text(record.requestIdentity) || !Number.isSafeInteger(record.generation) || record.generation < 1) fail();
  pinSchema(record.pin); identity(record.acceptanceIdentity); identity(record.reviewIdentity); ownerSchema(record.owner);
  const accepted = record.acceptanceIdentity;
  if (!text(accepted.runId) || !text(accepted.fingerprint) || accepted.candidateTree !== record.pin.tree
    || accepted.comparisonBase !== record.pin.baseOid || !/^[a-f0-9]{64}$/.test(record.bindingDigest)) fail();
  const phases = record.phases;
  if (!Array.isArray(phases) || phases.length < 2 || phases.length > 6) fail();
  const order = ['created', 'authorized', 'intent', 'response', 'verification', 'terminal'];
  let previous = -1;
  for (const phase of phases) {
    keys(phase, ['phase', 'data']);
    const index = order.indexOf(phase.phase);
    if (index <= previous || index < 0) fail();
    previous = index; metadata(phase.data);
  }
  if (phases[0].phase !== 'created' || phases[1].phase !== 'authorized'
    || ![null, 'verified', 'rejected', 'unknown'].includes(record.outcome)
    || (record.outcome !== null) !== (phases.at(-1).phase === 'terminal')) fail();
  const hasIntent = phases.some(phase => phase.phase === 'intent');
  if (!hasIntent && (phases.some(phase => ['response', 'verification'].includes(phase.phase))
    || record.outcome === 'verified' || record.outcome === 'unknown')) fail();
  if (phases.slice(0, 2).some(phase => Object.keys(phase.data).length)) fail();
}
function processIdentity(disk, pid) {
  const boot = disk.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const stat = disk.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  const result = { pid, boot, ticks, token: crypto.randomBytes(16).toString('hex') };
  ownerSchema(result); return result;
}
function terminationSchema(evidence, old) {
  keys(evidence, ['version', 'operationId', 'owner', 'ownerState', 'registryId', 'registryDigest',
    'registryComplete', 'groupsChecked', 'groups']);
  if (evidence.version !== 1 || evidence.operationId !== old.operationId || evidence.ownerState !== 'terminated'
    || JSON.stringify(evidence.owner) !== JSON.stringify(old.owner) || !ID.test(evidence.registryId)
    || !/^[a-f0-9]{64}$/.test(evidence.registryDigest) || evidence.registryComplete !== true
    || evidence.groupsChecked !== true || !Array.isArray(evidence.groups) || !evidence.groups.length
    || evidence.groups.length > 32) fail();
  ownerSchema(evidence.owner);
  const registrations = new Set(); let workers = 0;
  for (const group of evidence.groups) {
    keys(group, ['registrationId', 'role', 'identity', 'pgid', 'termination', 'membersChecked']);
    ownerSchema(group.identity);
    if (!ID.test(group.registrationId) || registrations.has(group.registrationId)
      || !['worker', 'registered'].includes(group.role) || group.pgid !== group.identity.pid
      || group.termination !== 'terminated' || group.membersChecked !== true) fail();
    registrations.add(group.registrationId);
    if (group.role === 'worker') {
      workers++;
      if (JSON.stringify(group.identity) !== JSON.stringify(old.owner)) fail();
    }
  }
  if (workers !== 1) fail();
}
function handoffSchema(value, old, next) {
  keys(value, ['version', 'predecessorId', 'successorId', 'scope', 'previousGeneration', 'generation',
    'oldReservation', 'predecessorBinding', 'predecessorRecordDigest', 'successorBinding', 'positiveProof', 'terminationEvidence']);
  if (value.version !== 1 || value.predecessorId !== old.operationId || value.successorId !== next.operationId
    || value.scope !== scopeFor(old.pin) || value.scope !== scopeFor(next.pin)
    || value.previousGeneration !== old.generation || value.generation !== old.generation + 1
    || value.generation !== next.generation || value.predecessorBinding !== old.bindingDigest
    || value.successorBinding !== next.bindingDigest || value.predecessorRecordDigest !== digest(old)) fail();
  const proof = value.positiveProof;
  keys(proof, ['repo', 'head', 'tree', 'branch', 'base', 'baseOid', 'number', 'mergedCommit', 'mergedTree', 'parent']);
  if (old.kind !== 'merge' || !old.phases.some(phase => phase.phase === 'intent') || !oid(proof.mergedCommit)
    || proof.mergedTree !== old.pin.tree || proof.parent !== old.pin.baseOid || proof.number !== old.number) fail();
  for (const key of Object.keys(old.pin)) if (proof[key] !== old.pin[key]) fail();
  terminationSchema(value.terminationEvidence, old);
}

/** Constructor and all read APIs are non-creating. Only owned handles persist transitions. */
function createSourceJournal(options = {}) {
  const disk = options.fsImpl || fs;
  const common = path.resolve(options.commonDir || String(execFileSync('/usr/bin/git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: options.cwd || process.cwd(), encoding: 'utf8' })).trim());
  const registry = path.join(common, 'delivery-source-v1');
  const store = options.stateDir === undefined ? path.join(registry, 'operations') : options.stateDir;
  if (typeof store !== 'string' || !path.isAbsolute(store) || path.normalize(store) !== store) fail();
  const uid = process.getuid();
  const inodes = new Map();
  function ancestry(file) {
    const chain = [];
    for (let current = file; ; current = path.dirname(current)) {
      chain.unshift(current); if (current === path.dirname(current)) break;
    }
    for (const current of chain) {
      const stat = disk.lstatSync(current);
      const stickyTmp = ['/tmp', '/var/tmp'].includes(current) && stat.uid === 0 && (stat.mode & 0o1000);
      if (!stat.isDirectory() || ![0, uid].includes(stat.uid) || (stat.mode & 0o022) && !stickyTmp) fail();
      const value = `${stat.dev}:${stat.ino}`;
      if (inodes.has(current) && inodes.get(current) !== value) fail();
      inodes.set(current, value);
    }
  }
  function canonical(file) {
    ancestry(file);
    if (disk.realpathSync(file) !== file) fail();
  }
  function directory(file) {
    canonical(file);
    const stat = disk.lstatSync(file);
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) fail();
  }
  function ensure(file) {
    try { directory(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      canonical(path.dirname(file));
      disk.mkdirSync(file, { mode: 0o700 });
      fsyncDirectory(disk, path.dirname(file)); directory(file);
    }
  }
  function readJSON(file) {
    directory(path.dirname(file));
    const stat = disk.lstatSync(file);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.nlink !== 1 || stat.size > MAX_BYTES) fail();
    const fd = disk.openSync(file, disk.constants.O_RDONLY | disk.constants.O_NOFOLLOW);
    try {
      const opened = disk.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || opened.size > MAX_BYTES
        || opened.uid !== uid || (opened.mode & 0o077) || !opened.isFile()) fail();
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let length = 0, count;
      while ((count = disk.readSync(fd, bytes, length, bytes.length - length, null)) > 0) {
        length += count; if (length > MAX_BYTES) fail();
      }
      directory(path.dirname(file));
      const after = disk.lstatSync(file);
      if (after.ino !== opened.ino || after.dev !== opened.dev || after.nlink !== 1) fail();
      return JSON.parse(bytes.subarray(0, length).toString('utf8'));
    } finally { disk.closeSync(fd); }
  }
  function write(file, data) {
    directory(path.dirname(file));
    try { readJSON(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const bytes = JSON.stringify(data);
    if (Buffer.byteLength(bytes) > MAX_BYTES) fail();
    writeFileAtomicDurable(disk, file, bytes);
    directory(path.dirname(file));
    readJSON(file);
  }
  function list() {
    try { directory(registry); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const entries = disk.readdirSync(registry);
    if (entries.length > MAX_RECORDS * 5 + 2) fail();
    const ids = entries.filter(name => /^[a-f0-9]{32}\.locator$/.test(name)).map(name => name.slice(0, -8));
    if (ids.length > MAX_RECORDS) fail();
    return ids;
  }
  function locator(operationId) {
    const value = readJSON(path.join(registry, `${operationId}.locator`, 'binding.json'));
    keys(value, ['version', 'operationId', 'stateDir', 'kind', 'pin', 'number', 'requestIdentity',
      'acceptanceIdentity', 'reviewIdentity', 'owner', 'storageIdentity', 'generation']);
    if (value.version !== 1 || value.operationId !== operationId || typeof value.stateDir !== 'string'
      || !path.isAbsolute(value.stateDir) || path.normalize(value.stateDir) !== value.stateDir) fail();
    directory(value.stateDir);
    keys(value.storageIdentity, ['device', 'inode']);
    const stat = disk.lstatSync(value.stateDir);
    if (value.storageIdentity.device !== stat.dev || value.storageIdentity.inode !== stat.ino) fail();
    return value;
  }
  function read(operationId) {
    if (!ID.test(operationId)) fail();
    const binding = locator(operationId);
    const record = readJSON(path.join(binding.stateDir, `${operationId}.json`));
    recordSchema(record);
    if (record.operationId !== operationId || record.bindingDigest !== digest(binding)) fail();
    for (const field of ['kind', 'pin', 'number', 'requestIdentity', 'acceptanceIdentity', 'reviewIdentity', 'owner', 'generation']) {
      if (JSON.stringify(record[field]) !== JSON.stringify(binding[field])) fail();
    }
    return record;
  }
  function liveness(owner) {
    try {
      const current = processIdentity(disk, owner.pid);
      return current.boot === owner.boot && current.ticks === owner.ticks ? 'alive' : 'different-owner';
    } catch (_) { return 'unknown'; }
  }
  function cleanupState(operationId, bindingDigest) {
    let value;
    try { value = readJSON(path.join(registry, `${operationId}.cleanup`)); }
    catch (error) { if (error.code === 'ENOENT') return 'not-recorded'; throw error; }
    keys(value, ['version', 'operationId', 'bindingDigest', 'state']);
    if (value.version !== 1 || value.operationId !== operationId || value.bindingDigest !== bindingDigest
      || !['started', 'released'].includes(value.state)) fail();
    return value.state;
  }
  function reservation(record) {
    return { version: 1, operationId: record.operationId, stateDir: locator(record.operationId).stateDir,
      owner: record.owner, repo: record.pin.repo, base: record.pin.base,
      generation: record.generation, bindingDigest: record.bindingDigest };
  }
  function readReservation(scope) {
    const value = readJSON(path.join(registry, `${scope}.lock`, 'owner.json'));
    keys(value, ['version', 'operationId', 'stateDir', 'owner', 'repo', 'base', 'generation', 'bindingDigest']);
    const operation = read(value.operationId);
    if (scopeFor(operation.pin) !== scope || JSON.stringify(value) !== JSON.stringify(reservation(operation))) fail();
    return value;
  }
  function readHandoff(operationId) {
    if (!ID.test(operationId)) fail();
    const file = path.join(registry, `${operationId}.handoff`);
    directory(file);
    if (disk.readdirSync(file).join(',') !== 'binding.json') fail();
    const value = readJSON(path.join(file, 'binding.json'));
    if (value.successorId !== operationId) fail();
    const old = read(value.predecessorId), next = read(value.successorId);
    handoffSchema(value, old, next);
    if (JSON.stringify(value.oldReservation) !== JSON.stringify(reservation(old))) fail();
    return value;
  }
  function validateRegistry() {
    const entries = disk.readdirSync(registry);
    if (entries.length > MAX_RECORDS * 5 + 2) fail();
    let pending = 0, observations = 0;
    for (const name of entries) {
      const file = path.join(registry, name);
      if (name === '.allocation') { directory(file); continue; }
      if (name === 'operations') { directory(file); continue; }
      if (/^[a-f0-9]{32}\.locator$/.test(name)) {
        directory(file);
        const children = disk.readdirSync(file);
        if (children.length !== 1 || children[0] !== 'binding.json') fail();
        locator(name.slice(0, -8));
      } else if (/^[a-f0-9]{32}\.cleanup$/.test(name)) {
        const operationId = name.slice(0, -8);
        cleanupState(operationId, digest(locator(operationId)));
      } else if (/^[a-f0-9]{32}\.handoff$/.test(name)) {
        readHandoff(name.slice(0, -8));
      } else if (/^[a-f0-9]{64}\.lock$/.test(name)) {
        pending++;
        directory(file);
        const children = disk.readdirSync(file);
        if (children.length !== 1 || children[0] !== 'owner.json') fail();
        readReservation(name.slice(0, -5));
      } else if (/^[a-f0-9]{32}-[a-f0-9]{32}\.observation$/.test(name)) {
        observations++;
        const observation = readJSON(file);
        keys(observation, ['version', 'operationId', 'event', 'owner']);
        if (observation.version !== 1 || !name.startsWith(`${observation.operationId}-`)
          || !['cancelled', 'terminated', 'termination-unknown'].includes(observation.event)) fail();
        ownerSchema(observation.owner);
      } else fail();
    }
    if (pending > MAX_RECORDS || observations > MAX_RECORDS) fail();
    const ids = list();
    ids.forEach(read);
    const stores = new Set(ids.map(id => locator(id).stateDir));
    stores.add(store);
    for (const target of stores) {
      directory(target);
      const files = disk.readdirSync(target);
      if (files.length > MAX_RECORDS || files.some(name => !/^[a-f0-9]{32}\.json$/.test(name)
        || !ids.includes(name.slice(0, -5)) || locator(name.slice(0, -5)).stateDir !== target)) fail();
    }
    return { ids, pending, observations };
  }
  function allocate(action) {
    const allocation = path.join(registry, '.allocation');
    disk.mkdirSync(allocation, { mode: 0o700 }); fsyncDirectory(disk, registry);
    try { return action(); }
    finally { disk.rmdirSync(allocation); inodes.delete(allocation); fsyncDirectory(disk, registry); }
  }
  async function allocateAsync(action) {
    const allocation = path.join(registry, '.allocation');
    disk.mkdirSync(allocation, { mode: 0o700 }); fsyncDirectory(disk, registry);
    try { return await action(); }
    finally { disk.rmdirSync(allocation); inodes.delete(allocation); fsyncDirectory(disk, registry); }
  }
  function prepare(kind, pin, number = null, requestIdentity, acceptanceIdentity = {}, reviewIdentity = {}) {
    const owner = processIdentity(disk, process.pid);
    const operationId = options.operationId || crypto.randomBytes(16).toString('hex');
    const location = { version: 1, operationId, stateDir: store, kind, pin: clone(pin), number, requestIdentity,
      acceptanceIdentity: clone(acceptanceIdentity), reviewIdentity: clone(reviewIdentity), owner, storageIdentity: null, generation: 1 };
    const record = { version: 1, operationId, kind, pin: clone(pin), number, requestIdentity,
      acceptanceIdentity: clone(acceptanceIdentity), reviewIdentity: clone(reviewIdentity), owner,
      phases: [{ phase: 'created', data: {} }, { phase: 'authorized', data: {} }], outcome: null,
      bindingDigest: digest(location), generation: 1 };
    recordSchema(record);
    return { location, record };
  }
  function initialize(prepared, generation) {
    const { location, record } = prepared;
    canonical(common); ensure(registry); ensure(store);
    const storeStat = disk.lstatSync(store);
    location.storageIdentity = { device: storeStat.dev, inode: storeStat.ino };
    location.generation = generation; record.generation = generation;
    record.bindingDigest = digest(location);
    recordSchema(record);
  }
  function persistPrepared({ location, record }) {
    const locationDir = path.join(registry, `${record.operationId}.locator`);
    disk.mkdirSync(locationDir, { mode: 0o700 }); fsyncDirectory(disk, registry);
    write(path.join(locationDir, 'binding.json'), location);
    const file = path.join(store, `${record.operationId}.json`);
    try { disk.lstatSync(file); fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    write(file, record);
  }
  function begin(kind, pin, number = null, requestIdentity, acceptanceIdentity = {}, reviewIdentity = {}) {
    const prepared = prepare(kind, pin, number, requestIdentity, acceptanceIdentity, reviewIdentity);
    initialize(prepared, 1);
    allocate(() => {
      const bounds = validateRegistry();
      if (bounds.ids.length >= MAX_RECORDS || bounds.pending >= MAX_RECORDS || bounds.ids.includes(prepared.record.operationId)) fail();
      const scope = scopeFor(prepared.record.pin);
      const previous = bounds.ids.map(read).filter(record => scopeFor(record.pin) === scope).map(record => record.generation);
      initialize(prepared, Math.max(0, ...previous) + 1);
      // Neither incomplete locators nor incomplete/dead-owner scope locks are ever stolen.
      const lock = path.join(registry, `${scope}.lock`);
      disk.mkdirSync(lock, { mode: 0o700 }); fsyncDirectory(disk, registry);
      persistPrepared(prepared);
      write(path.join(lock, 'owner.json'), reservation(prepared.record));
    });
    return makeHandle(prepared.record);
  }
  function makeHandle(initialRecord) {
    let record = initialRecord;
    const { operationId, owner } = record;
    const lock = path.join(registry, `${scopeFor(record.pin)}.lock`);
    const binding = reservation(record);
    const file = path.join(locator(operationId).stateDir, `${operationId}.json`);
    let closed = false, poisoned = false;
    function owned() {
      if (closed || poisoned) fail();
      const retained = readJSON(path.join(lock, 'owner.json'));
      if (JSON.stringify(retained) !== JSON.stringify(binding) || liveness(owner) !== 'alive') fail();
      if (JSON.stringify(read(operationId)) !== JSON.stringify(record)) fail();
    }
    function transition(phase, data = {}, outcome = record.outcome) {
      owned(); metadata(data);
      const next = { ...record, outcome, phases: [...record.phases, { phase, data: clone(data) }] };
      recordSchema(next);
      try { write(file, next); record = next; } catch (error) { poisoned = true; throw error; }
    }
    return {
      operationId, generation: record.generation,
      read: () => read(operationId),
      intent(data = {}) { if (record.phases.at(-1).phase !== 'authorized') fail(); transition('intent', data); },
      response(data = {}) { if (record.phases.at(-1).phase !== 'intent') fail(); transition('response', data); },
      verification(data = {}) { if (!record.phases.some(item => item.phase === 'intent')) fail(); transition('verification', data); },
      finish(outcome, data = {}) {
        if (!['verified', 'rejected', 'unknown'].includes(outcome)) fail();
        if (!record.phases.some(item => item.phase === 'intent') && outcome !== 'rejected') fail();
        transition('terminal', data, outcome);
      },
      close() {
        owned();
        closed = true;
        let lockState = 'retained';
        try {
          if (record.outcome === 'verified' || record.outcome === 'rejected') {
            allocate(() => {
              if (JSON.stringify(readReservation(scopeFor(record.pin))) !== JSON.stringify(binding)) fail();
              const cleanupFile = path.join(registry, `${operationId}.cleanup`);
              const cleanup = { version: 1, operationId, bindingDigest: record.bindingDigest, state: 'started' };
              write(cleanupFile, cleanup);
              disk.unlinkSync(path.join(lock, 'owner.json')); fsyncDirectory(disk, lock);
              disk.rmdirSync(lock); inodes.delete(lock); fsyncDirectory(disk, registry);
              write(cleanupFile, { ...cleanup, state: 'released' });
            });
            lockState = 'released';
          }
        } catch (_) {
          poisoned = true; lockState = 'uncertain';
        }
        return { operationId, outcome: record.outcome, lockState, cleanupUncertain: lockState === 'uncertain' };
      },
      supervisorObservation(event) {
        if (closed || poisoned) fail();
        if (!['cancelled', 'terminated', 'termination-unknown'].includes(event)) fail();
        // Separate immutable record: never races a worker document replacement.
        const observation = path.join(registry, `${operationId}-${crypto.randomBytes(16).toString('hex')}.observation`);
        allocate(() => {
          if (validateRegistry().observations >= MAX_RECORDS) fail();
          write(observation, { version: 1, operationId, event, owner });
        });
      }
    };
  }
  function notCancelled(signal) { if (signal?.aborted) fail(); }
  function requireTerminatedOwner(owner) {
    let boot;
    try { boot = disk.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); }
    catch (_) { fail(); }
    if (!text(boot)) fail();
    if (boot !== owner.boot) return;
    try {
      const current = processIdentity(disk, owner.pid);
      if (current.boot === owner.boot && current.ticks === owner.ticks) fail();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  /** Trusted callbacks run fresh; no caller-supplied observation or Boolean unlock is accepted. */
  async function beginAfter(input) {
    keys(input, ['afterOperation', 'expectedGeneration', 'kind', 'pin', 'number', 'requestIdentity',
      'acceptanceIdentity', 'reviewIdentity', 'authorize', 'verifyTermination', 'readRemote', 'signal'],
    ['afterOperation', 'expectedGeneration', 'kind', 'pin', 'requestIdentity', 'acceptanceIdentity',
      'authorize', 'verifyTermination', 'readRemote']);
    input = { ...input };
    if (!ID.test(input.afterOperation) || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1
      || ['authorize', 'verifyTermination', 'readRemote'].some(key => typeof input[key] !== 'function')) fail();
    const prepared = prepare(input.kind, input.pin, input.number ?? null, input.requestIdentity,
      input.acceptanceIdentity, input.reviewIdentity === undefined ? {} : input.reviewIdentity);
    const { signal } = input;
    async function authorize(phase) {
      notCancelled(signal);
      const proof = await input.authorize({ phase, operation: immutable(clone(prepared.record)), signal });
      keys(proof, ['authorized', 'operationId', 'requestIdentity', 'runId', 'fingerprint']);
      if (proof.authorized !== true || proof.operationId !== prepared.record.operationId
        || proof.requestIdentity !== prepared.record.requestIdentity
        || proof.runId !== prepared.record.acceptanceIdentity.runId
        || proof.fingerprint !== prepared.record.acceptanceIdentity.fingerprint) fail();
      notCancelled(signal);
    }
    await authorize('before-guard');
    initialize(prepared, input.expectedGeneration + 1);
    await allocateAsync(async () => {
      const bounds = validateRegistry(), scope = scopeFor(prepared.record.pin);
      if (bounds.ids.length >= MAX_RECORDS || bounds.ids.includes(prepared.record.operationId)) fail();
      const current = readReservation(scope);
      if (current.operationId !== input.afterOperation || current.generation !== input.expectedGeneration) fail();
      const old = read(input.afterOperation);
      if (old.kind !== 'merge' || old.outcome === 'rejected' || !old.number
        || !old.phases.some(phase => phase.phase === 'intent')) fail();
      const oldDigest = digest(old);
      requireTerminatedOwner(old.owner);
      const terminationEvidence = clone(await input.verifyTermination(immutable(clone(old)),
        { signal, reservation: immutable(clone(current)) }));
      terminationSchema(terminationEvidence, old); notCancelled(signal);
      const positiveProof = await readHistoricalMergeProof({ operation: immutable(clone(old)), readRemote: input.readRemote });
      await authorize('under-guard');
      requireTerminatedOwner(old.owner);
      if (digest(read(old.operationId)) !== oldDigest || JSON.stringify(readReservation(scope)) !== JSON.stringify(current)) fail();
      persistPrepared(prepared);
      const handoff = { version: 1, predecessorId: old.operationId, successorId: prepared.record.operationId,
        scope, previousGeneration: old.generation, generation: prepared.record.generation, oldReservation: current,
        predecessorBinding: old.bindingDigest, predecessorRecordDigest: oldDigest,
        successorBinding: prepared.record.bindingDigest, positiveProof, terminationEvidence };
      handoffSchema(handoff, old, prepared.record);
      const handoffDir = path.join(registry, `${prepared.record.operationId}.handoff`);
      disk.mkdirSync(handoffDir, { mode: 0o700 }); fsyncDirectory(disk, registry);
      write(path.join(handoffDir, 'binding.json'), handoff);
      notCancelled(signal);
      // The ONLY transfer: one atomic durable replacement of the authoritative generation.
      write(path.join(registry, `${scope}.lock`, 'owner.json'), reservation(prepared.record));
    });
    const handle = makeHandle(prepared.record), ordinaryIntent = handle.intent;
    function rejectPreEffect() {
      try { handle.finish('rejected'); handle.close(); } catch (_) { /* persistence uncertainty retains the new reservation */ }
    }
    try { notCancelled(signal); } catch (error) { rejectPreEffect(); throw error; }
    let attempted = false;
    handle.intent = async (data = {}) => {
      if (attempted) fail(); attempted = true;
      try { await authorize('before-intent'); }
      catch (error) { rejectPreEffect(); throw error; }
      ordinaryIntent(data);
    };
    return handle;
  }
  return { begin, beginAfter, read, readHandoff, status: () => list().map(operationId => {
    const record = read(operationId);
    const cleanup = cleanupState(operationId, record.bindingDigest);
    let coordinationState;
    try { coordinationState = readReservation(scopeFor(record.pin)).operationId === operationId ? 'current' : 'historical-or-prepared'; }
    catch (error) { coordinationState = error.code === 'ENOENT' ? 'absent' : 'uncertain'; }
    return { ...record, ownerLiveness: liveness(record.owner), cleanupState: cleanup,
      cleanupUncertain: cleanup === 'started', coordinationState, authority: false };
  }) };
}

module.exports = { createSourceJournal };
