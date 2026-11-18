'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../lib/atomic-write');
const { oid, slug, ref } = require('./source-state');
const { readHistoricalMergeProof } = require('./source-reconcile');
const { createSourcePushRecoveryStore, fenceAtomicRename } = require('./source-push-recovery-store');
const { createSourceAllocationGuard } = require('./source-allocation-guard');
const { canonicalBytes } = require('./source-push-recovery-codec');
const { DIAGNOSTIC_KEYS, assertTerminalFailureData } = require('./source-failure-diagnostic');

const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 32768;
const MAX_RECORDS = 256;
const MAX_RECOVERY_INTENTS = 256;
const fail = () => { throw new Error('Unsafe or unresolved source journal.'); };
const clone = value => JSON.parse(JSON.stringify(value));
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scopeFor = pin => digest([pin.repo.toLowerCase(), pin.base]);
function rawJSONMatches(bytes, value) {
  try { return JSON.stringify(JSON.parse(bytes.toString('utf8'))) === JSON.stringify(value); }
  catch (_) { return false; }
}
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
function metadata(value, phase) {
  keys(value, ['number', 'mergedCommit', 'mergedTree', 'parent', 'status', 'remoteId', ...DIAGNOSTIC_KEYS], []);
  for (const [key, item] of Object.entries(value)) {
    if (key === 'number' || key === 'status') {
      if (!Number.isSafeInteger(item) || item < 1) fail();
    } else if (['mergedCommit', 'mergedTree', 'parent'].includes(key)) {
      if (!oid(item)) fail();
    } else if (key === 'remoteId') {
      if (!text(item)) fail();
    } else if (!DIAGNOSTIC_KEYS.includes(key)) fail();
  }
  assertTerminalFailureData(value, phase, fail);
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
    previous = index; metadata(phase.data, phase.phase);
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
function pushClaimSchema(claim) {
  keys(claim, ['version', 'kind', 'intentId', 'planId', 'planFileSha256', 'approvalFileSha256',
    'claimedAt', 'bootId', 'operationId', 'requestId', 'requestIdentity', 'owner', 'successorBinding']);
  if (claim.version !== 1 || claim.kind !== 'push-recovery-claim' || !ID.test(claim.intentId)
    || !/^[a-f0-9]{64}$/.test(claim.planId) || !/^[a-f0-9]{64}$/.test(claim.planFileSha256)
    || !/^[a-f0-9]{64}$/.test(claim.approvalFileSha256) || !Number.isSafeInteger(claim.claimedAt)
    || claim.claimedAt < 0 || !text(claim.bootId) || !ID.test(claim.operationId) || !ID.test(claim.requestId)
    || !text(claim.requestIdentity) || !/^[a-f0-9]{64}$/.test(claim.successorBinding)) fail();
  ownerSchema(claim.owner);
}
function pushHandoffSchema(handoff) {
  keys(handoff, ['version', 'kind', 'intentId', 'planId', 'scopeId', 'predecessorId', 'successorId',
    'previousGeneration', 'generation', 'predecessorBinding', 'predecessorRawSha256', 'reservationRawSha256',
    'nativeProofSha256', 'successorBinding', 'claimSha256', 'releasePolicy', 'predecessorEffect', 'attribution']);
  if (handoff.version !== 1 || handoff.kind !== 'push-recovery-handoff' || !ID.test(handoff.intentId)
    || !HASH.test(handoff.planId) || !HASH.test(handoff.scopeId) || !ID.test(handoff.predecessorId)
    || !ID.test(handoff.successorId) || !Number.isSafeInteger(handoff.previousGeneration) || handoff.previousGeneration < 1
    || handoff.generation !== handoff.previousGeneration + 1
    || ['predecessorBinding', 'predecessorRawSha256', 'reservationRawSha256', 'nativeProofSha256', 'successorBinding', 'claimSha256']
      .some(key => !HASH.test(handoff[key]))
    || handoff.releasePolicy !== 'verified-successor-only' || handoff.predecessorEffect !== 'unknown'
    || handoff.attribution !== 'unproven') fail();
}

/** Constructor and all read APIs are non-creating. Only owned handles persist transitions. */
function createSourceJournal(options = {}) {
  const disk = options.fsImpl || fs;
  const common = path.resolve(options.commonDir || String(execFileSync('/usr/bin/git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: options.cwd || process.cwd(), encoding: 'utf8' })).trim());
  const registry = path.join(common, 'delivery-source-v1');
  const defaultStore = path.join(registry, 'operations');
  const store = options.stateDir === undefined ? defaultStore : options.stateDir;
  if (typeof store !== 'string' || !path.isAbsolute(store) || path.normalize(store) !== store) fail();
  const pushStore = createSourcePushRecoveryStore({ fsImpl: disk, pathImpl: path, commonDir: common,
    registryDir: registry, storeDir: defaultStore });
  let pushRecovery;
  function getPushRecovery() {
    if (!pushRecovery) {
      let factory;
      try { ({ createPushRecoveryJournal: factory } = require('./source-push-recovery-journal')); }
      catch (_) { fail(); }
      if (typeof factory !== 'function') fail();
      pushRecovery = factory(pushRecoveryFacade);
      if (!pushRecovery || typeof pushRecovery.readPushRecovery !== 'function' ||
          typeof pushRecovery.beginPushRecovery !== 'function') fail();
    }
    return pushRecovery;
  }
  const uid = process.getuid();
  const inodes = new Map();
  const preparedSuccessors = new WeakMap();
  const preparedByOperationId = new Map();
  let allocationBaseline = null;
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
  function write(file, data, beforeRename) {
    directory(path.dirname(file));
    try { readJSON(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const bytes = JSON.stringify(data);
    if (Buffer.byteLength(bytes) > MAX_BYTES) fail();
    writeFileAtomicDurable(beforeRename ? fenceAtomicRename(disk, beforeRename) : disk, file, bytes);
    directory(path.dirname(file));
    readJSON(file);
  }
  function assertRecoverySuccessorSlot(operationId) {
    if (!allocationBaseline || !ID.test(operationId) || allocationBaseline.ids.length >= MAX_RECORDS ||
        allocationBaseline.pending >= MAX_RECORDS || allocationBaseline.ids.includes(operationId)) fail();
    for (const file of [path.join(defaultStore, `${operationId}.json`),
      path.join(registry, `${operationId}.locator`)]) {
      try { disk.lstatSync(file); fail(); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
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
  const { run: allocate, runAsync: allocateAsync, setPhase: setAllocationPhase, status: allocationStatus } =
    createSourceAllocationGuard({ fsImpl: disk, registryDir: registry, uid, directory,
      processIdentity: pid => processIdentity(disk, pid), ownerSchema, keys, liveness, canonicalBytes, fsyncDirectory,
      onRemoved: file => inodes.delete(file) });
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
      } else if (name === 'push-recovery-v1') {
        directory(file);
        const intents = disk.readdirSync(file);
        if (!intents.length || intents.length > MAX_RECOVERY_INTENTS || intents.some(intentId => !ID.test(intentId))) fail();
        const recovery = getPushRecovery();
        for (const intentId of intents) recovery.readPushRecovery(intentId);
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
  function prepare(kind, pin, number = null, requestIdentity, acceptanceIdentity = {}, reviewIdentity = {}, operationIdOverride) {
    const owner = processIdentity(disk, process.pid);
    const operationId = operationIdOverride || options.operationId || crypto.randomBytes(16).toString('hex');
    const location = { version: 1, operationId, stateDir: store, kind, pin: clone(pin), number, requestIdentity,
      acceptanceIdentity: clone(acceptanceIdentity), reviewIdentity: clone(reviewIdentity), owner, storageIdentity: null, generation: 1 };
    const record = { version: 1, operationId, kind, pin: clone(pin), number, requestIdentity,
      acceptanceIdentity: clone(acceptanceIdentity), reviewIdentity: clone(reviewIdentity), owner,
      phases: [{ phase: 'created', data: {} }, { phase: 'authorized', data: {} }], outcome: null,
      bindingDigest: digest(location), generation: 1 };
    recordSchema(record);
    return { location, record };
  }
  function initialize(prepared, generation, existingOnly = false) {
    const { location, record } = prepared;
    canonical(common);
    if (existingOnly) { directory(registry); directory(store); }
    else { ensure(registry); ensure(store); }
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
  function makeHandle(initialRecord, verifiedOnly = false) {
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
    function transition(phase, data = {}, outcome = record.outcome, beforeRename) {
      owned(); metadata(data, phase);
      const next = { ...record, outcome, phases: [...record.phases, { phase, data: clone(data) }] };
      recordSchema(next);
      try { write(file, next, beforeRename); record = next; } catch (error) { poisoned = true; throw error; }
    }
    return {
      operationId, generation: record.generation,
      read: () => read(operationId),
      intent(data = {}, beforeRename) {
        if (record.phases.at(-1).phase !== 'authorized' || beforeRename !== undefined && !verifiedOnly) fail();
        transition('intent', data, record.outcome, beforeRename);
      },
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
        if (verifiedOnly && record.outcome !== 'verified') return { released: false };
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
        if (verifiedOnly) {
          if (lockState === 'uncertain') fail();
          return { released: lockState === 'released' };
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
  function inspectCurrentPush(operationId) {
    if (!ID.test(operationId) || store !== defaultStore) fail();
    const operation = read(operationId), binding = locator(operationId);
    if (operation.kind !== 'push' || ![null, 'unknown'].includes(operation.outcome)
      || !operation.phases.some(phase => phase.phase === 'intent') || binding.stateDir !== defaultStore
      || cleanupState(operationId, operation.bindingDigest) !== 'not-recorded') fail();
    const scopeId = scopeFor(operation.pin), currentReservation = readReservation(scopeId);
    if (currentReservation.operationId !== operationId || currentReservation.generation !== operation.generation) fail();
    const operationFile = path.join(defaultStore, `${operationId}.json`);
    const bindingFile = path.join(registry, `${operationId}.locator`, 'binding.json');
    const reservationFile = path.join(registry, `${scopeId}.lock`, 'owner.json');
    const raw = pushStore.captureSnapshot([operationFile, bindingFile]);
    const reservationCapture = pushStore.captureSnapshot([reservationFile]);
    if (!rawJSONMatches(raw.rawBytes.get(operationFile), operation)
      || !rawJSONMatches(raw.rawBytes.get(bindingFile), binding)
      || !rawJSONMatches(reservationCapture.rawBytes.get(reservationFile), currentReservation)) fail();
    const predecessor = immutable({ operationId, generation: operation.generation,
      bindingDigest: operation.bindingDigest, kind: operation.kind, outcome: operation.outcome,
      hasIntent: true, owner: clone(operation.owner), raw: raw.snapshot,
      reservation: reservationCapture.snapshot.files[0] });
    return immutable({ operation, locator: binding, reservation: currentReservation, predecessor,
      journal: { common: pushStore.directoryMetadata(common), registry: pushStore.directoryMetadata(registry),
        store: pushStore.directoryMetadata(defaultStore), scopeId } });
  }
  function assertCurrentPredecessor(snapshot) {
    const expected = snapshot?.predecessor || snapshot;
    keys(expected, ['operationId', 'generation', 'bindingDigest', 'kind', 'outcome', 'hasIntent', 'owner', 'raw', 'reservation']);
    if (!ID.test(expected.operationId) || expected.kind !== 'push' || expected.hasIntent !== true
      || ![null, 'unknown'].includes(expected.outcome) || !Number.isSafeInteger(expected.generation)
      || expected.generation < 1 || !HASH.test(expected.bindingDigest)) fail();
    ownerSchema(expected.owner);
    const operation = read(expected.operationId), binding = locator(expected.operationId);
    if (operation.kind !== 'push' || operation.outcome !== expected.outcome || operation.generation !== expected.generation
      || operation.bindingDigest !== expected.bindingDigest || !operation.phases.some(phase => phase.phase === 'intent')
      || binding.stateDir !== defaultStore || cleanupState(operation.operationId, operation.bindingDigest) !== 'not-recorded'
      || JSON.stringify(operation.owner) !== JSON.stringify(expected.owner)) fail();
    const scopeId = scopeFor(operation.pin), currentReservation = readReservation(scopeId);
    if (currentReservation.operationId !== operation.operationId || currentReservation.generation !== operation.generation) fail();
    const operationFile = path.join(defaultStore, `${operation.operationId}.json`);
    const bindingFile = path.join(registry, `${operation.operationId}.locator`, 'binding.json');
    const reservationFile = path.join(registry, `${scopeId}.lock`, 'owner.json');
    const currentRaw = pushStore.captureSnapshot([operationFile, bindingFile]);
    const reservationSnapshot = pushStore.captureSnapshot([reservationFile]);
    if (!pushStore.compareSnapshots(expected.raw, currentRaw.snapshot)
      || !rawJSONMatches(currentRaw.rawBytes.get(operationFile), operation)
      || !rawJSONMatches(currentRaw.rawBytes.get(bindingFile), binding)
      || !rawJSONMatches(reservationSnapshot.rawBytes.get(reservationFile), currentReservation)
      || expected.reservation.path !== reservationFile
      || !canonicalBytes(expected.reservation).equals(canonicalBytes(reservationSnapshot.snapshot.files[0]))) fail();
    return { operation, locator: binding, reservation: currentReservation, scopeId };
  }
  function assertInputBindings(input) {
    keys(input, ['plan', 'approval']);
    pushStore.assertBoundPrivateFile(input.plan, { kind: 'plan' });
    pushStore.assertBoundPrivateFile(input.approval, { kind: 'approval' });
  }
  async function underAllocationGuard(action) {
    if (typeof action !== 'function' || allocationBaseline) fail();
    return allocateAsync(async () => {
      const bounds = validateRegistry(), generations = new Map();
      for (const id of bounds.ids) {
        const operation = read(id), scopeId = scopeFor(operation.pin);
        generations.set(scopeId, Math.max(generations.get(scopeId) || 0, operation.generation));
      }
      allocationBaseline = { generations, ids: [...bounds.ids], pending: bounds.pending };
      try {
        setAllocationPhase('registry-validated');
        setAllocationPhase('awaiting-authorization');
        return await action();
      }
      finally { allocationBaseline = null; }
    });
  }
  function prepareSuccessor({ execution, pin, acceptanceIdentity, reviewIdentity, generation }) {
    if (!allocationBaseline || !execution || typeof execution !== 'object' || !ID.test(execution.operationId)
      || !text(execution.requestIdentity) || !Number.isSafeInteger(generation) || generation < 2) fail();
    pinSchema(pin); identity(acceptanceIdentity); identity(reviewIdentity);
    assertRecoverySuccessorSlot(execution.operationId);
    if (preparedByOperationId.has(execution.operationId)) fail();
    const scopeId = scopeFor(pin), maximum = allocationBaseline.generations.get(scopeId) || 0;
    if (generation !== maximum + 1 || store !== defaultStore) fail();
    const current = readReservation(scopeId);
    if (current.generation !== maximum) fail();
    const prepared = prepare('push', pin, null, execution.requestIdentity, acceptanceIdentity,
      reviewIdentity, execution.operationId);
    initialize(prepared, generation, true);
    preparedSuccessors.set(prepared, { persisted: false });
    preparedByOperationId.set(prepared.record.operationId, prepared);
    return prepared;
  }
  function claimIntent(claim) {
    if (!allocationBaseline) fail();
    pushClaimSchema(claim);
    assertRecoverySuccessorSlot(claim.operationId);
    const prepared = preparedByOperationId.get(claim.operationId);
    if (!prepared || !preparedSuccessors.has(prepared) || preparedSuccessors.get(prepared)?.persisted) fail();
    const root = pushStore.pushRecoveryRoot;
    try { pushStore.privateDirectoryMetadata(root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    let entries = [];
    try { entries = disk.readdirSync(root); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (entries.length >= MAX_RECOVERY_INTENTS || entries.some(name => !ID.test(name))
      || entries.includes(claim.intentId)) fail();
    setAllocationPhase('claim-writing');
    pushStore.createIntentDirectory(claim.intentId);
    const stored = pushStore.writeIntentArtifact(claim.intentId, 'claim', canonicalBytes(claim));
    setAllocationPhase('claim-persisted');
    return stored;
  }
  function persistInputs({ intentId, planBytes, approvalBytes }) {
    if (!allocationBaseline || !ID.test(intentId) || !Buffer.isBuffer(planBytes) || !Buffer.isBuffer(approvalBytes)) fail();
    setAllocationPhase('inputs-writing');
    const plan = pushStore.writeIntentArtifact(intentId, 'plan', planBytes);
    const approval = pushStore.writeIntentArtifact(intentId, 'approval', approvalBytes);
    setAllocationPhase('inputs-persisted');
    return { plan, approval };
  }
  function persistSuccessor(prepared) {
    const state = preparedSuccessors.get(prepared);
    if (!allocationBaseline || !state || state.persisted) fail();
    setAllocationPhase('successor-writing');
    persistPrepared(prepared);
    state.persisted = true;
    setAllocationPhase('successor-persisted');
    return prepared.record;
  }
  function persistHandoff(handoff) {
    if (!allocationBaseline) fail();
    pushHandoffSchema(handoff);
    const prepared = preparedByOperationId.get(handoff.successorId);
    if (!prepared || !preparedSuccessors.get(prepared)?.persisted) fail();
    preparedSuccessors.get(prepared).intentId = handoff.intentId;
    setAllocationPhase('handoff-writing');
    const stored = pushStore.writeIntentArtifact(handoff.intentId, 'handoff', canonicalBytes(handoff));
    setAllocationPhase('handoff-persisted');
    return stored;
  }
  function readCommittedRecovery(intentId) {
    if (!ID.test(intentId)) fail();
    const artifacts = pushStore.readIntentArtifacts(intentId);
    const { claim, plan, approval, handoff } = artifacts;
    pushClaimSchema(claim.value); pushHandoffSchema(handoff.value);
    if (!canonicalBytes(claim.value).equals(claim.bytes) || !canonicalBytes(handoff.value).equals(handoff.bytes)
      || claim.value.intentId !== intentId || handoff.value.intentId !== intentId
      || claim.value.planFileSha256 !== crypto.createHash('sha256').update(plan.bytes).digest('hex')
      || claim.value.approvalFileSha256 !== crypto.createHash('sha256').update(approval.bytes).digest('hex')
      || handoff.value.claimSha256 !== crypto.createHash('sha256').update(claim.bytes).digest('hex')
      || claim.value.planId !== handoff.value.planId || claim.value.operationId !== handoff.value.successorId
      || claim.value.successorBinding !== handoff.value.successorBinding) fail();
    const successor = read(handoff.value.successorId);
    if (successor.kind !== 'push' || successor.bindingDigest !== handoff.value.successorBinding
      || successor.generation !== handoff.value.generation || successor.generation !== handoff.value.previousGeneration + 1
      || scopeFor(successor.pin) !== handoff.value.scopeId || successor.requestIdentity !== claim.value.requestIdentity
      || !canonicalBytes(successor.owner).equals(canonicalBytes(claim.value.owner))) fail();
    let current = null;
    const lockDirectory = path.join(registry, `${handoff.value.scopeId}.lock`);
    try {
      directory(lockDirectory);
      const entries = disk.readdirSync(lockDirectory);
      if (entries.length !== 1 || entries[0] !== 'owner.json') fail();
      current = readReservation(handoff.value.scopeId);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { disk.lstatSync(lockDirectory); fail(); }
      catch (missing) { if (missing.code !== 'ENOENT') throw missing; }
    }
    return { claim, plan, approval, handoff, successor,
      reservation: current?.operationId === successor.operationId ? current : null };
  }
  function replaceReservation({ expected, next, beforeWrite }) {
    if (!allocationBaseline || !preparedSuccessors.has(next) || !preparedSuccessors.get(next).persisted) fail();
    const previous = assertCurrentPredecessor(expected), record = read(next.record.operationId);
    if (previous.operation.operationId === record.operationId || record.kind !== 'push'
      || record.generation !== previous.operation.generation + 1 || scopeFor(record.pin) !== previous.scopeId
      || JSON.stringify(record) !== JSON.stringify(next.record)) fail();
    const intentId = preparedSuccessors.get(next).intentId;
    if (!intentId) fail();
    const committed = readCommittedRecovery(intentId);
    if (!committed || committed.successor.operationId !== record.operationId || committed.reservation !== null) fail();
    const nextReservation = reservation(record);
    setAllocationPhase('reservation-transfer-writing');
    write(path.join(registry, `${previous.scopeId}.lock`, 'owner.json'), nextReservation, beforeWrite);
    preparedSuccessors.get(next).transferred = true;
    setAllocationPhase('reservation-transferred');
  }
  function makeVerifiedOnlyHandle(prepared) {
    if (!preparedSuccessors.has(prepared) || !preparedSuccessors.get(prepared).persisted
      || !preparedSuccessors.get(prepared).transferred) fail();
    return makeHandle(prepared.record, true);
  }
  const pushRecoveryFacade = Object.freeze({ inspectCurrentPush, assertCurrentPredecessor, assertInputBindings, underAllocationGuard,
    prepareSuccessor, claimIntent, persistInputs, persistSuccessor, persistHandoff, replaceReservation,
    readCommittedRecovery, makeVerifiedOnlyHandle });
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
  return { begin, beginAfter, read, readHandoff, inspectCurrentPush,
    readPushRecovery: intentId => getPushRecovery().readPushRecovery(intentId),
    beginPushRecovery: input => getPushRecovery().beginPushRecovery(input),
    allocationStatus,
    status: () => list().map(operationId => {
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
