'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirectory, writeFileAtomicDurable } = require('../../lib/atomic-write');
const { trustedDirectory, ensurePrivateDirectory, readPrivateRegularFile, writeExclusivePrivateFile, sameFileState } =
  require('./admin-store-private');
const { verifyOwnedCommon } = require('./source-history-isolation');
const { withSourceDirectoryLock } = require('./source-native-directory-lock');
const { DEFAULT_SOURCE_HISTORY_DAYS, nextSourceHistoryId, claimSourceHistoryId } = require('./source-history-policy');
const { canonicalLegacyExpiryIntent, readVerifiedArchiveCommit } = require('./source-history-legacy-expiry');

const SOURCE_HISTORY_ROOT = 'delivery-source-history-v2';
const SOURCE_HISTORY_PENDING = 'pending.json';
const SOURCE_HISTORY_ADOPTION = 'delivery-source-history-v2-adoption.json';
const COMPLETION_FENCE = 'completion-fence.json';
const LIMIT = 32768;
const HASH = /^[a-f0-9]{64}$/;
const HEX16 = /^[a-f0-9]{16}$/;
const COUNTER_FILES = Object.freeze({ request: 'request-counter.json', operation: 'operation-counter.json' });
const COUNTER_LOCKS = Object.freeze({ request: 'request-counter.lock', operation: 'operation-counter.lock' });
const COMPLETED_KEYS = ['action', 'completionDigest', 'intentDigest', 'phase', 'requestId', 'resultDigest', 'version'];
const adoptionCohorts = new WeakMap();
const fail = () => { throw new Error('Source history control unavailable.'); };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function freezeTree(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}
const rootPath = common => path.join(common, SOURCE_HISTORY_ROOT);
const counterPath = (root, kind) => path.join(root, COUNTER_FILES[kind]);
const batchCounterLocks = new WeakMap();

function absent(file, io) {
  try { io.lstatSync(file); return false; }
  catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype && equal(Object.keys(value).sort(), [...keys].sort());
}

function readCanonical(file, io, inodes) {
  const record = readPrivateRegularFile(file, { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  const value = JSON.parse(record.text);
  if (record.text !== JSON.stringify(value)) fail();
  return value;
}

function identitySchema(value) {
  return exact(value, ['device', 'inode']) && Number.isSafeInteger(value.device) && value.device >= 0 &&
    Number.isSafeInteger(value.inode) && value.inode > 0;
}

function validateControl(meta) {
  if (!exact(meta, ['version', 'common', 'history', 'retentionDays', 'prefixes']) || meta.version !== 2 ||
      !identitySchema(meta.common) || !identitySchema(meta.history) ||
      meta.common.device !== meta.history.device || !Number.isSafeInteger(meta.retentionDays) ||
      meta.retentionDays < 1 || meta.retentionDays > 3650 ||
      !exact(meta.prefixes, ['request', 'operation']) ||
      typeof meta.prefixes.request !== 'string' || typeof meta.prefixes.operation !== 'string' ||
      !HEX16.test(meta.prefixes.request) || !HEX16.test(meta.prefixes.operation) ||
      meta.prefixes.request === meta.prefixes.operation) fail();
}

function validateCounter(counter, prefix) {
  if (!exact(counter, ['version', 'prefix', 'highWater']) || counter.version !== 2 ||
      counter.prefix !== prefix || typeof counter.highWater !== 'string' || !HEX16.test(counter.highWater)) fail();
}

function validateFloors(catalog) {
  if (!exact(catalog, ['version', 'floors']) || catalog.version !== 2 ||
      !Array.isArray(catalog.floors) || catalog.floors.length > 256) fail();
  let prior = '';
  for (const entry of catalog.floors) {
    if (!exact(entry, ['scopeId', 'generation']) || typeof entry.scopeId !== 'string' || !HASH.test(entry.scopeId) ||
        !Number.isSafeInteger(entry.generation) || entry.generation < 0 || entry.scopeId <= prior) fail();
    prior = entry.scopeId;
  }
}

function validateTransaction(value) {
  if (value?.version !== 2 || typeof value.phase !== 'string') fail();
  if (value.phase === 'idle') {
    if (!exact(value, ['version', 'phase'])) fail();
  } else if (value.phase === 'blocked') {
    if (!exact(value, ['version', 'phase', 'action', 'requestId', 'intentDigest']) ||
        !['archive', 'expire', 'archive-batch', 'restore-batch'].includes(value.action) || typeof value.requestId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(value.requestId) || typeof value.intentDigest !== 'string' ||
        !HASH.test(value.intentDigest)) fail();
  } else if (value.phase === 'completed') {
    if (!exact(value, COMPLETED_KEYS) || !['archive', 'expire', 'archive-batch', 'restore-batch'].includes(value.action) ||
        typeof value.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(value.requestId) ||
        value.completionDigest !== value.resultDigest ||
        ![value.completionDigest, value.intentDigest, value.resultDigest].every(item =>
          typeof item === 'string' && HASH.test(item))) fail();
  } else fail();
}

function adoptionPath(common) { return path.join(common, SOURCE_HISTORY_ADOPTION); }

function assertCompletionFence(root, io, inodes, guard) {
  const file = path.join(root, COMPLETION_FENCE), missing = absent(file, io);
  if (!guard) { if (!missing) fail(); return; }
  if (missing || guard.path !== file) fail();
  const fence = readPrivateRegularFile(file, { fsImpl: io, maxBytes: 1024, inodeMap: inodes });
  if (!fence.bytes.equals(guard.bytes) || !sameFileState(fence.stat, guard.stat)) fail();
}

function readRoot(common, io = fs, completionGuard = null) {
  const root = rootPath(common);
  const rootAbsent = absent(root, io), adoptionAbsent = absent(adoptionPath(common), io);
  if (rootAbsent && adoptionAbsent) return null;
  if (rootAbsent || adoptionAbsent) fail();
  const inodes = new Map();
  const commonStat = trustedDirectory(common, { fsImpl: io, privateMode: false, inodeMap: inodes });
  const rootStat = trustedDirectory(root, { fsImpl: io, privateMode: true, inodeMap: inodes });
  if (rootStat.dev !== commonStat.dev) fail();
  assertCompletionFence(root, io, inodes, completionGuard);
  const control = readPrivateRegularFile(path.join(root, 'control.json'), { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  const metadata = JSON.parse(control.text);
  if (control.text !== JSON.stringify(metadata)) fail();
  validateControl(metadata);
  if (metadata.common.device !== commonStat.dev || metadata.common.inode !== commonStat.ino ||
      metadata.history.device !== rootStat.dev || metadata.history.inode !== rootStat.ino) fail();
  const adoption = readCanonical(adoptionPath(common), io, inodes);
  if (!exact(adoption, ['version', 'common', 'history', 'controlDigest']) || adoption.version !== 2 ||
      !identitySchema(adoption.common) || !identitySchema(adoption.history) ||
      adoption.common.device !== commonStat.dev || adoption.common.inode !== commonStat.ino ||
      adoption.history.device !== rootStat.dev || adoption.history.inode !== rootStat.ino ||
      typeof adoption.controlDigest !== 'string' || !HASH.test(adoption.controlDigest) ||
      adoption.controlDigest !== crypto.createHash('sha256').update(control.bytes).digest('hex')) fail();
  const counters = {};
  for (const kind of ['request', 'operation']) {
    counters[kind] = readCanonical(counterPath(root, kind), io, inodes);
    validateCounter(counters[kind], metadata.prefixes[kind]);
  }
  const floors = readCanonical(path.join(root, 'generation-floors.json'), io, inodes);
  validateFloors(floors);
  const transaction = readCanonical(path.join(root, 'transaction.json'), io, inodes);
  validateTransaction(transaction);
  // A reader beginning before the fence existed might otherwise see an
  // undurable completed replacement while the writer is still syncing it.
  assertCompletionFence(root, io, inodes, completionGuard);
  trustedDirectory(root, { fsImpl: io, privateMode: true, inodeMap: inodes });
  return { common, root, inodes, metadata, adoption, counters, floors, transaction };
}

function publishInitialHistory(handle, retentionDays, prefixes, lease) {
  let common, owned;
  try { common = handle?.common; owned = verifyOwnedCommon(handle, common); } catch (_) { fail(); }
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) fail();
  if (lease && require('./source-supervision-admission').assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance') !== common) fail();
  const io = fs, inodes = new Map();
  const commonStat = trustedDirectory(common, { fsImpl: io, privateMode: false, inodeMap: inodes });
  const root = rootPath(common);
  const legacyStores = ['delivery-supervision-v1', 'delivery-source-v1'];
  for (const name of [SOURCE_HISTORY_ROOT, SOURCE_HISTORY_ADOPTION, 'delivery-supervision-retired-v1',
    ...(!lease ? ['delivery-supervision-admission-v1', ...legacyStores] : [])]) {
    if (!absent(path.join(common, name), io)) fail();
  }
  if (lease) {
    for (const name of legacyStores) {
      trustedDirectory(path.join(common, name), { fsImpl: io, privateMode: true, inodeMap: inodes });
    }
  }
  ensurePrivateDirectory(root, { fsImpl: io, inodeMap: inodes });
  const rootStat = trustedDirectory(root, { fsImpl: io, privateMode: true, inodeMap: inodes });
  if (rootStat.dev !== commonStat.dev) fail();
  if (!prefixes) {
    const seed = crypto.randomBytes(7).toString('hex');
    prefixes = { request: `01${seed}`, operation: `02${seed}` };
  }
  for (const name of Object.values(COUNTER_FILES)) if (!absent(path.join(root, name), io)) fail();
  if (!absent(path.join(root, 'generation-floors.json'), io) || !absent(path.join(root, 'control.json'), io) ||
      !absent(path.join(root, SOURCE_HISTORY_PENDING), io)) fail();
  for (const kind of ['request', 'operation']) {
    writeExclusivePrivateFile(counterPath(root, kind),
      JSON.stringify({ version: 2, prefix: prefixes[kind], highWater: '0000000000000000' }),
      { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  }
  writeExclusivePrivateFile(path.join(root, 'generation-floors.json'), JSON.stringify({ version: 2, floors: [] }),
    { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  writeExclusivePrivateFile(path.join(root, 'transaction.json'), JSON.stringify({ version: 2, phase: 'idle' }),
    { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  const control = { version: 2, common: { device: owned.device, inode: owned.inode },
    history: { device: rootStat.dev, inode: rootStat.ino }, retentionDays, prefixes };
  validateControl(control);
  writeExclusivePrivateFile(path.join(root, 'control.json'), JSON.stringify(control),
    { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  if (!lease) {
    const registry = path.join(common, 'delivery-source-v1');
    ensurePrivateDirectory(registry, { fsImpl: io, inodeMap: inodes });
    ensurePrivateDirectory(path.join(registry, 'operations'), { fsImpl: io, inodeMap: inodes });
  }
  fsyncDirectory(io, common);
  const controlBytes = readPrivateRegularFile(path.join(root, 'control.json'), { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes }).bytes;
  writeExclusivePrivateFile(adoptionPath(common), JSON.stringify({ version: 2,
    common: { device: commonStat.dev, inode: commonStat.ino }, history: { device: rootStat.dev, inode: rootStat.ino },
    controlDigest: crypto.createHash('sha256').update(controlBytes).digest('hex') }),
  { fsImpl: io, maxBytes: LIMIT, inodeMap: inodes });
  fsyncDirectory(io, common);
  return readRoot(common, io).metadata;
}

function initializeSourceHistoryControl(handle, { retentionDays = DEFAULT_SOURCE_HISTORY_DAYS } = {}) {
  return withOwnedHistoryTransition(handle, () => publishInitialHistory(handle, retentionDays));
}

// Only branded initialization/adoption can publish the first epoch. Start the
// lock before any path creation; the publisher rechecks the handle underneath.
function withOwnedHistoryTransition(handle, publish) {
  let owned;
  try { owned = verifyOwnedCommon(handle, handle?.common); } catch (_) { fail(); }
  return withSourceDirectoryLock(owned.common, publish, { expected: owned, privateMode: true });
}

function createIsolatedSourceHistoryAdoption(handle, { retentionDays = DEFAULT_SOURCE_HISTORY_DAYS } = {}) {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) fail();
  let common;
  try { common = handle?.common; verifyOwnedCommon(handle, common); } catch (_) { fail(); }
  const inspector = require('./source-history-adoption').openNativeHistoryInspection(handle);
  const plans = new WeakMap();
  const journal = require('./source-journal').createSourceJournal({ cwd: handle.cwd, commonDir: common });
  function plan(options) {
    const candidate = inspector.plan(options);
    const token = Object.freeze({});
    plans.set(token, candidate);
    return token;
  }
  function apply(token) {
    const candidate = plans.get(token);
    if (!candidate || handle?.common !== common) fail();
    plans.delete(token);
    return withOwnedHistoryTransition(handle, () => adopt(candidate));
  }
  function adopt(candidate) {
    const admission = require('./source-supervision-admission');
    inspector.assertUnpublished(common);
    const lease = admission.acquireSourceSupervisionAdmission(handle.cwd, 'maintenance');
    try {
      return journal.withNativeOnlyHistoryAllocation(view => {
        admission.assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance');
        const inventory = inspector.inspect(candidate, view);
        const prefixes = inspector.prefixes(inventory);
        inspector.assertUnpublished(common, lease);
        const published = publishInitialHistory(handle, retentionDays, prefixes, lease);
        const checkpoint = assertSourceHistoryIdle(common);
        if (!checkpoint) fail();
        const commonStat = trustedDirectory(common, { privateMode: false });
        const historyStat = trustedDirectory(checkpoint.root, { privateMode: true });
        if (!equal(published, Object.fromEntries(Object.entries(checkpoint).filter(([key]) => key !== 'root'))) ||
            checkpoint.common.device !== commonStat.dev || checkpoint.common.inode !== commonStat.ino ||
            checkpoint.history.device !== historyStat.dev || checkpoint.history.inode !== historyStat.ino) fail();
        if (!inventory.native.proofs) return published;
        const epoch = crypto.createHash('sha256').update(JSON.stringify(checkpoint)).digest('hex');
        const cohort = Object.freeze({});
        adoptionCohorts.set(cohort, { handle, common, inspector, native: freezeTree(inventory.native),
          requestIds: Object.freeze(inventory.native.proofs.map(proof => proof.requestId)),
          proofs: freezeTree(inventory.native.proofs.slice()), members: freezeTree(inventory.native.members.slice()),
          epoch });
        return Object.freeze({ ...published, cohort });
      });
    } finally { lease.release(); }
  }
  return Object.freeze({ plan, apply });
}

function inspectIsolatedSourceHistoryCohort(handle, token, lockToken, lease) {
  const saved = adoptionCohorts.get(token);
  if (!saved || saved.handle !== handle) fail();
  let common;
  try { common = handle?.common; verifyOwnedCommon(handle, common); } catch (_) { fail(); }
  const control = assertSourceHistoryIdle(common);
  const epoch = crypto.createHash('sha256').update(JSON.stringify(control)).digest('hex');
  readIsolatedSourceHistoryBatchState(handle, lockToken, lease);
  if (common !== saved.common || epoch !== saved.epoch) fail();
  saved.inspector.verifyNative(common, saved.native);
  return Object.freeze({ requestIds: saved.requestIds, proofs: saved.proofs,
    members: saved.members, epoch });
}

function pendingDigest(state, io) {
  const file = path.join(state.root, SOURCE_HISTORY_PENDING);
  if (absent(file, io)) return null;
  const record = readPrivateRegularFile(file, { fsImpl: io, maxBytes: LIMIT, inodeMap: state.inodes });
  const value = JSON.parse(record.text);
  if (value?.version !== 2 || record.text !== JSON.stringify(value)) fail();
  return crypto.createHash('sha256').update(record.bytes).digest('hex');
}

function assertSourceHistoryIdle(common, fsImpl = fs) {
  const state = readRoot(common, fsImpl);
  if (!state) return null;
  if (state.transaction.phase === 'blocked' || pendingDigest(state, fsImpl) !== null) fail();
  return Object.freeze({ ...state.metadata, root: state.root });
}

function readSourceHistoryObservation(common) {
  const state = readRoot(common, fs);
  if (!state) return Object.freeze({ epoch: null, checkpoint: null, intent: null });
  if (state.transaction.phase === 'blocked' || pendingDigest(state, fs) !== null ||
      !absent(path.join(state.root, COMPLETION_FENCE), fs)) fail();
  const file = readPrivateRegularFile(path.join(state.root, 'transaction.json'), { fsImpl: fs, maxBytes: LIMIT });
  const rootStat = trustedDirectory(state.root, { fsImpl: fs, privateMode: true });
  if (file.text !== JSON.stringify(state.transaction)) fail();
  return Object.freeze({
    epoch: crypto.createHash('sha256').update(JSON.stringify([state.metadata, state.adoption,
      state.root, { device: rootStat.dev, inode: rootStat.ino, mode: rootStat.mode & 0o777 }])).digest('hex'),
    checkpoint: Object.freeze({ digest: crypto.createHash('sha256').update(file.bytes).digest('hex'),
      device: file.stat.dev, inode: file.stat.ino }),
    intent: pendingDigest(state, fs)
  });
}

function assertBatchCounterLock(handle, lease, token) {
  const owned = batchCounterLocks.get(token);
  let common;
  try {
    common = handle?.common;
    verifyOwnedCommon(handle, common);
    require('./source-supervision-admission').assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance');
  } catch (_) { fail(); }
  if (!owned || owned.handle !== handle || owned.common !== common || owned.lease !== lease || !owned.active) fail();
  for (const kind of ['request', 'operation']) {
    const current = readPrivateRegularFile(path.join(owned.root, COUNTER_LOCKS[kind]), { maxBytes: 256 });
    if (!current.bytes.equals(owned.locks[kind].bytes) || !sameFileState(current.stat, owned.locks[kind].stat)) fail();
  }
  trustedDirectory(owned.root, { privateMode: true });
  return owned;
}

function acquireIsolatedSourceHistoryBatchCounterLocks(handle, lease) {
  let common;
  try {
    common = handle?.common;
    verifyOwnedCommon(handle, common);
    require('./source-supervision-admission').assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance');
  } catch (_) { fail(); }
  const state = readRoot(common, fs);
  if (!state || state.transaction.phase === 'blocked' || pendingDigest(state, fs) !== null) fail();
  const token = Object.freeze({});
  const owned = { handle, common, root: state.root, lease, active: true, locks: {} };
  batchCounterLocks.set(token, owned);
  try {
    for (const kind of ['request', 'operation']) {
      const lockPath = path.join(state.root, COUNTER_LOCKS[kind]);
      const bytes = Buffer.from(JSON.stringify({ version: 2, kind, nonce: crypto.randomBytes(16).toString('hex') }));
      writeExclusivePrivateFile(lockPath, bytes, { maxBytes: 256, inodeMap: state.inodes });
      const record = readPrivateRegularFile(lockPath, { maxBytes: 256, inodeMap: state.inodes });
      owned.locks[kind] = { bytes, stat: record.stat };
    }
    assertBatchCounterLock(handle, lease, token);
    return token;
  } catch (_) {
    for (const kind of ['operation', 'request']) {
      const record = owned.locks[kind];
      if (!record) continue;
      try {
        const file = path.join(state.root, COUNTER_LOCKS[kind]);
        const current = readPrivateRegularFile(file, { maxBytes: 256 });
        if (current.bytes.equals(record.bytes) && sameFileState(current.stat, record.stat)) {
          fs.unlinkSync(file);
          fsyncDirectory(fs, state.root);
        }
      } catch (_) { /* uncertain ownership remains fail-closed */ }
    }
    owned.active = false;
    fail();
  }
}

function releaseIsolatedSourceHistoryBatchCounterLocks(handle, lease, token) {
  const owned = assertBatchCounterLock(handle, lease, token);
  for (const kind of ['operation', 'request']) {
    const record = owned.locks[kind], file = path.join(owned.root, COUNTER_LOCKS[kind]);
    const current = readPrivateRegularFile(file, { maxBytes: 256 });
    if (!current.bytes.equals(record.bytes) || !sameFileState(current.stat, record.stat)) fail();
    fs.unlinkSync(file);
    fsyncDirectory(fs, owned.root);
  }
  owned.active = false;
  return true;
}

function readIsolatedSourceHistoryBatchState(handle, lockToken, lease) {
  let common;
  try { common = handle?.common; verifyOwnedCommon(handle, common); } catch (_) { fail(); }
  const state = readRoot(common, fs);
  if (!state || state.transaction.phase === 'blocked' || pendingDigest(state, fs) !== null ||
      !absent(path.join(state.root, COMPLETION_FENCE), fs) ||
      (!lockToken && Object.values(COUNTER_LOCKS).some(file => !absent(path.join(state.root, file), fs)))) fail();
  if (lockToken) assertBatchCounterLock(handle, lease, lockToken);
  const control = Object.freeze({ ...state.metadata, root: state.root });
  const transaction = Object.freeze({ ...state.transaction });
  return Object.freeze({ control, requestHighWater: state.counters.request.highWater,
    operationHighWater: state.counters.operation.highWater, transaction });
}

function proposeSourceHistoryId(common, kind, fsImpl = fs) {
  const state = readRoot(common, fsImpl);
  if (!state) return null;
  if (!Object.hasOwn(COUNTER_FILES, kind) || state.transaction.phase === 'blocked' ||
      pendingDigest(state, fsImpl) !== null || !absent(path.join(state.root, COUNTER_LOCKS[kind]), fsImpl)) fail();
  try {
    const { prefix, highWater } = state.counters[kind];
    return nextSourceHistoryId({ prefix, highWater }).id;
  } catch (_) { fail(); }
}

function consumeSourceHistoryId(common, kind, id, fsImpl = fs) {
  const initial = readRoot(common, fsImpl);
  if (!initial) return false;
  if (!Object.hasOwn(COUNTER_FILES, kind) || initial.transaction.phase === 'blocked' ||
      pendingDigest(initial, fsImpl) !== null) fail();
  const lockPath = path.join(initial.root, COUNTER_LOCKS[kind]);
  const lockNonce = crypto.randomBytes(16).toString('hex');
  const lockBytes = Buffer.from(JSON.stringify({ version: 2, kind, nonce: lockNonce }));
  writeExclusivePrivateFile(lockPath, lockBytes, { fsImpl, maxBytes: 256, inodeMap: initial.inodes });
  const lockRecord = readPrivateRegularFile(lockPath, { fsImpl, maxBytes: 256, inodeMap: initial.inodes });
  let attempted = false, persisted = false;
  const checkLock = () => {
    const current = readPrivateRegularFile(lockPath, { fsImpl, maxBytes: 256, inodeMap: initial.inodes });
    if (!current.bytes.equals(lockBytes) || !sameFileState(lockRecord.stat, current.stat)) fail();
    trustedDirectory(initial.root, { fsImpl, privateMode: true, inodeMap: initial.inodes });
  };
  const release = () => {
    checkLock();
    fsImpl.unlinkSync(lockPath);
    fsyncDirectory(fsImpl, initial.root);
  };
  try {
    const current = readRoot(common, fsImpl);
    if (!current || !equal(current.metadata, initial.metadata) || !equal(current.adoption, initial.adoption) ||
        current.root !== initial.root || current.transaction.phase === 'blocked' ||
        pendingDigest(current, fsImpl) !== null) fail();
    checkLock();
    let cursor;
    try {
      const { prefix, highWater } = current.counters[kind];
      cursor = claimSourceHistoryId({ prefix, highWater }, id);
    } catch (_) { fail(); }
    const updated = { version: 2, ...cursor };
    attempted = true;
    writeAtomic(current, counterPath(current.root, kind), updated, fsImpl);
    checkLock();
    persisted = true;
    release();
    return true;
  } catch (error) {
    if (!attempted || persisted) {
      try { release(); } catch (_) { /* retain uncertain ownership for fail-closed behavior */ }
    }
    throw error;
  }
}

function writeAtomic(state, file, value, io, completionGuard = null) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > LIMIT) fail();
  writeFileAtomicDurable(io, file, bytes, { mode: 0o600 });
  const verified = readRoot(state.common, io, completionGuard);
  if (!verified || !equal(verified.metadata, state.metadata) ||
      !equal(readCanonical(file, io, verified.inodes), value)) fail();
}

function readSourceHistoryGenerationFloor(common, scopeId, fsImpl = fs) {
  if (typeof scopeId !== 'string' || !HASH.test(scopeId)) fail();
  const state = readRoot(common, fsImpl);
  if (!state) return 0;
  if (state.transaction.phase === 'blocked' || pendingDigest(state, fsImpl) !== null) fail();
  return state.floors.floors.find(entry => entry.scopeId === scopeId)?.generation || 0;
}

function capabilityValue(handle, capability, action) {
  let common, value;
  try {
    common = handle?.common;
    verifyOwnedCommon(handle, common);
    ({ verifySourceHistoryTransactionCapability: value } = require('./source-history-coordinator'));
  } catch (_) { fail(); }
  if (typeof value !== 'function') fail();
  let proof;
  try { proof = value(capability, handle); } catch (_) { fail(); }
  if (!proof || proof.common !== common || !['archive', 'expire', 'archive-batch', 'restore-batch'].includes(proof.action) ||
      (action && proof.action !== action) || typeof proof.requestId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(proof.requestId) || proof.operationId !== null &&
      (typeof proof.operationId !== 'string' || !/^[a-f0-9]{32}$/.test(proof.operationId)) ||
      typeof proof.intentDigest !== 'string' || !HASH.test(proof.intentDigest) ||
      typeof proof.scopeId !== 'string' || !HASH.test(proof.scopeId) ||
      !Number.isSafeInteger(proof.floor) || proof.floor < 0 ||
      Object.hasOwn(proof, 'completionDigest') &&
      (typeof proof.completionDigest !== 'string' || !HASH.test(proof.completionDigest))) fail();
  if (Object.hasOwn(proof, 'legacyBatchDigest') &&
      (proof.action !== 'expire' || !HASH.test(proof.legacyBatchDigest) ||
       !HASH.test(proof.legacyArchiveCompletionDigest) || !HASH.test(proof.legacyArchiveCommittedDigest) ||
       !HASH.test(proof.legacyManifestDigest) || !HASH.test(proof.legacyExpiryWitnessDigest) ||
       !HASH.test(proof.legacyIntentDigest) ||
       proof.legacyExpiryWitnessDigest !== proof.completionDigest ||
       !Number.isSafeInteger(proof.legacyExpiresAtMs) || !Number.isSafeInteger(proof.legacyDecisionAtMs) ||
       proof.legacyDecisionAtMs < proof.legacyExpiresAtMs)) fail();
  if (proof.action === 'archive-batch' && typeof proof.archiveClock !== 'function') fail();
  return proof;
}

function requirePendingCapability(state, proof, io) {
  const actual = pendingDigest(state, io);
  if (actual !== proof.intentDigest) fail();
  const record = readPrivateRegularFile(path.join(state.root, SOURCE_HISTORY_PENDING), { fsImpl: io, maxBytes: LIMIT, inodeMap: state.inodes });
  const pending = JSON.parse(record.text);
  if (crypto.createHash('sha256').update(record.bytes).digest('hex') !== actual || pending.action !== proof.action ||
      pending.requestId !== proof.requestId || pending.operationId !== proof.operationId || pending.scopeId !== proof.scopeId) fail();
  return actual;
}

function preflightSourceHistoryGenerationFloor(handle, scopeId, generation) {
  let common;
  try { common = handle?.common; verifyOwnedCommon(handle, common); } catch (_) { fail(); }
  if (typeof scopeId !== 'string' || !HASH.test(scopeId) || !Number.isSafeInteger(generation) || generation < 1) fail();
  const state = readRoot(common, fs);
  if (!state || state.transaction.phase === 'blocked' || pendingDigest(state, fs) !== null) fail();
  const current = state.floors.floors.find(entry => entry.scopeId === scopeId)?.generation || 0;
  if (state.floors.floors.length >= 256 && current === 0) fail();
  return Object.freeze({ floor: Math.max(current, generation), catalog: Object.freeze(state.floors.floors.map(entry =>
    Object.freeze({ scopeId: entry.scopeId, generation: entry.generation }))) });
}

function beginSourceHistoryTransaction(handle, capability) {
  const proof = capabilityValue(handle, capability);
  const state = readRoot(proof.common, fs);
  if (!state || !['idle', 'completed'].includes(state.transaction.phase) || pendingDigest(state, fs) !== proof.intentDigest) fail();
  requirePendingCapability(state, proof, fs);
  const value = { version: 2, phase: 'blocked', action: proof.action, requestId: proof.requestId,
    intentDigest: proof.intentDigest };
  writeAtomic(state, path.join(state.root, 'transaction.json'), value, fs);
  return true;
}

function completeSourceHistoryTransaction(handle, capability, completionDigest) {
  const proof = capabilityValue(handle, capability);
  if (typeof completionDigest !== 'string' || !HASH.test(completionDigest) ||
      proof.completionDigest !== completionDigest) fail();
  const state = readRoot(proof.common, fs);
  const blocked = state?.transaction;
  if (!state || !exact(blocked, ['version', 'phase', 'action', 'requestId', 'intentDigest']) ||
      blocked.phase !== 'blocked' || blocked.action !== proof.action || blocked.requestId !== proof.requestId ||
      blocked.intentDigest !== proof.intentDigest || pendingDigest(state, fs) !== null) fail();
  const value = { version: 2, phase: 'completed', action: proof.action, requestId: proof.requestId,
    intentDigest: proof.intentDigest, completionDigest, resultDigest: completionDigest };
  const fenceValue = { version: 1, action: proof.action, requestId: proof.requestId,
    operationId: proof.operationId, scopeId: proof.scopeId, floor: proof.floor,
    intentDigest: proof.intentDigest, resultDigest: completionDigest };
  const fenceBytes = Buffer.from(JSON.stringify(fenceValue));
  const fencePath = path.join(state.root, COMPLETION_FENCE);
  writeExclusivePrivateFile(fencePath, fenceBytes, { fsImpl: fs, maxBytes: 1024, inodeMap: state.inodes });
  const fence = readPrivateRegularFile(fencePath, { fsImpl: fs, maxBytes: 1024, inodeMap: state.inodes });
  const guard = { path: fencePath, bytes: fenceBytes, stat: fence.stat };
  // The durable fence closes visibility before publishing the completed checkpoint.
  writeAtomic(state, path.join(state.root, 'transaction.json'), value, fs, guard);
  assertCompletionFence(state.root, fs, state.inodes, guard);
  if (proof.action === 'archive-batch') writeLegacyArchiveCommitWitness(state, proof, value);
  if (Object.hasOwn(proof, 'legacyBatchDigest')) writeLegacyExpiryCommitWitness(state, proof, value);
  assertCompletionFence(state.root, fs, state.inodes, guard);
  fs.unlinkSync(fencePath);
  // At this point the checkpoint is durable. An uncertain unlink can restore
  // only the fence after a crash; it cannot expose an undurable checkpoint.
  fsyncDirectory(fs, state.root);
  return true;
}

function writeLegacyExpiryCommitWitness(state, proof, checkpoint) {
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const directory = path.join(state.root, 'batches', proof.legacyBatchDigest);
  trustedDirectory(directory, { fsImpl: fs, privateMode: true, inodeMap: state.inodes });
  const stem = `legacy-expiry-${proof.requestId}`;
  const read = name => {
    const record = readPrivateRegularFile(path.join(directory, name), { fsImpl: fs, maxBytes: LIMIT, inodeMap: state.inodes });
    const value = JSON.parse(record.text);
    if (record.text !== JSON.stringify(value)) fail();
    return { ...record, value };
  };
  const batch = readVerifiedArchiveCommit(state.root, proof.legacyBatchDigest,
    { fsImpl: fs, inodeMap: state.inodes });
  const expiry = read(`${stem}.json`);
  const exactKeys = (value, keys) => value && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
  const expiryIntent = canonicalLegacyExpiryIntent(expiry.value.intent);
  if (digest(expiry.bytes) !== proof.legacyExpiryWitnessDigest ||
      !exactKeys(expiry.value, ['version', 'action', 'intent', 'intentDigest', 'decisionAtMs']) ||
      digest(Buffer.from(JSON.stringify(expiryIntent))) !== proof.legacyIntentDigest ||
      expiry.value.intentDigest !== proof.legacyIntentDigest ||
      expiry.value.action !== 'legacy-expiry' ||
      expiryIntent.requestId !== proof.requestId ||
      expiryIntent.batchIntentDigest !== proof.legacyBatchDigest ||
      expiryIntent.archiveCompletionDigest !== proof.legacyArchiveCompletionDigest ||
      expiryIntent.archiveCommittedDigest !== proof.legacyArchiveCommittedDigest ||
      expiryIntent.manifestDigest !== proof.legacyManifestDigest ||
      expiryIntent.expiresAtMs !== proof.legacyExpiresAtMs ||
      expiryIntent.decisionAtMs !== proof.legacyDecisionAtMs ||
      expiry.value.decisionAtMs !== proof.legacyDecisionAtMs ||
      batch.digest !== proof.legacyArchiveCommittedDigest ||
      batch.value.intentDigest !== proof.legacyBatchDigest ||
      batch.value.completionDigest !== proof.legacyArchiveCompletionDigest ||
      batch.value.epoch !== expiryIntent.epoch || !HASH.test(expiryIntent.epoch)) fail();
  const checkpointBytes = Buffer.from(JSON.stringify(checkpoint));
  if (!exactKeys(checkpoint, ['version', 'phase', 'action', 'requestId', 'intentDigest',
    'completionDigest', 'resultDigest']) || checkpoint.phase !== 'completed' ||
      checkpoint.action !== 'expire' || checkpoint.requestId !== proof.requestId ||
      checkpoint.intentDigest !== proof.legacyIntentDigest ||
      checkpoint.completionDigest !== proof.legacyExpiryWitnessDigest ||
      checkpoint.resultDigest !== proof.legacyExpiryWitnessDigest) fail();
  const witness = { version: 1, action: 'legacy-expiry-committed', requestId: proof.requestId,
    batchIntentDigest: proof.legacyBatchDigest, archiveCompletionDigest: proof.legacyArchiveCompletionDigest,
    archiveCommittedDigest: proof.legacyArchiveCommittedDigest, manifestDigest: proof.legacyManifestDigest,
    expiryWitnessDigest: proof.legacyExpiryWitnessDigest, intentDigest: proof.legacyIntentDigest,
    epoch: batch.value.epoch, expiresAtMs: proof.legacyExpiresAtMs, decisionAtMs: proof.legacyDecisionAtMs,
    expiredAtMs: proof.legacyDecisionAtMs,
    checkpointDigest: digest(checkpointBytes), checkpoint };
  const bytes = Buffer.from(JSON.stringify(witness));
  const file = path.join(directory, `${stem}-committed.json`);
  writeExclusivePrivateFile(file, bytes, { fsImpl: fs, maxBytes: 4096, inodeMap: state.inodes });
  fsyncDirectory(fs, directory);
  const verified = readPrivateRegularFile(file, { fsImpl: fs, maxBytes: 4096, inodeMap: state.inodes });
  if (!verified.bytes.equals(bytes) || digest(verified.bytes) !== digest(bytes)) fail();
}

function writeLegacyArchiveCommitWitness(state, proof, checkpoint) {
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const committedAtMs = proof.archiveClock();
  if (!Number.isSafeInteger(committedAtMs) || committedAtMs < 0) fail();
  const directory = path.join(state.root, 'batches', proof.intentDigest);
  trustedDirectory(directory, { fsImpl: fs, privateMode: true, inodeMap: state.inodes });
  const read = name => {
    const record = readPrivateRegularFile(path.join(directory, name), { fsImpl: fs, maxBytes: LIMIT, inodeMap: state.inodes });
    const value = JSON.parse(record.text);
    if (record.text !== JSON.stringify(value)) fail();
    return { ...record, value };
  };
  const intent = read('archive-intent.json'), completion = read('archive-completion.json');
  const exactKeys = (value, keys) => value && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
  if (digest(intent.bytes) !== proof.intentDigest || intent.value.action !== 'archive-batch' ||
      !exactKeys(intent.value, ['version', 'action', 'requestId', 'operationId', 'scopeId', 'epoch',
        'checkpointDigest', 'journalFingerprint', 'requestHighWater', 'operationHighWater', 'members']) ||
      intent.value.version !== 2 || intent.value.requestId !== proof.requestId ||
      intent.value.operationId !== null || intent.value.scopeId !== '0'.repeat(64) ||
      !HASH.test(intent.value.checkpointDigest) ||
      digest(completion.bytes) !== proof.completionDigest || completion.value.action !== 'archive-batch' ||
      completion.value.intentDigest !== proof.intentDigest || !HASH.test(intent.value.epoch) ||
      completion.value.epoch !== intent.value.epoch || !Number.isSafeInteger(completion.value.adoptedAtMs) ||
      completion.value.members?.length !== 4 || committedAtMs < completion.value.adoptedAtMs ||
      !exactKeys(completion.value, ['version', 'action', 'intentDigest', 'epoch', 'journalFingerprint',
        'adoptedAtMs', 'members'])) fail();
  if (!Array.isArray(intent.value.members) || intent.value.members.length !== 4 ||
      intent.value.members.some((member, index) => !exactKeys(member, ['requestId', 'intentDigest', 'snapshotDigest']) ||
        member.requestId !== completion.value.members[index]?.requestId ||
        member.intentDigest !== completion.value.members[index]?.intentDigest ||
        member.snapshotDigest !== completion.value.members[index]?.snapshotDigest)) fail();
  for (const member of completion.value.members) {
    if (!exactKeys(member, ['requestId', 'intentDigest', 'snapshotDigest', 'manifestDigest', 'identity']) ||
        !/^[a-f0-9]{32}$/.test(member.requestId) || !HASH.test(member.manifestDigest)) fail();
    const manifestRecord = readPrivateRegularFile(path.join(state.root, 'records', member.requestId.slice(0, 2),
      member.requestId, 'manifest.json'), { fsImpl: fs, maxBytes: LIMIT, inodeMap: state.inodes });
    const manifest = JSON.parse(manifestRecord.text);
    if (manifestRecord.text !== JSON.stringify(manifest) || digest(manifestRecord.bytes) !== member.manifestDigest ||
        manifest.requestId !== member.requestId || manifest.operationId !== null ||
        manifest.intentDigest !== member.intentDigest || manifest.snapshotDigest !== member.snapshotDigest ||
        !Number.isSafeInteger(manifest.adoptedAtMs) || manifest.adoptedAtMs < 0 ||
        committedAtMs < manifest.adoptedAtMs) fail();
  }
  const checkpointBytes = Buffer.from(JSON.stringify(checkpoint));
  if (!exactKeys(checkpoint, ['version', 'phase', 'action', 'requestId', 'intentDigest',
    'completionDigest', 'resultDigest']) || checkpoint.phase !== 'completed' ||
      checkpoint.action !== 'archive-batch' || checkpoint.requestId !== proof.requestId ||
      checkpoint.intentDigest !== proof.intentDigest || checkpoint.completionDigest !== proof.completionDigest ||
      checkpoint.resultDigest !== proof.completionDigest) fail();
  const witness = { version: 1, action: 'archive-committed', intentDigest: proof.intentDigest,
    completionDigest: proof.completionDigest, epoch: intent.value.epoch,
    committedAtMs, checkpointDigest: digest(checkpointBytes), checkpoint };
  const bytes = Buffer.from(JSON.stringify(witness));
  writeExclusivePrivateFile(path.join(directory, 'archive-committed.json'), bytes,
    { fsImpl: fs, maxBytes: 4096, inodeMap: state.inodes });
  fsyncDirectory(fs, directory);
  const verified = readPrivateRegularFile(path.join(directory, 'archive-committed.json'),
    { fsImpl: fs, maxBytes: 4096, inodeMap: state.inodes });
  if (!verified.bytes.equals(bytes) || digest(verified.bytes) !== digest(bytes)) fail();
  const receipt = { version: 1, action: 'archive-committed-digest',
    batchIntentDigest: proof.intentDigest, committedDigest: digest(verified.bytes) };
  writeExclusivePrivateFile(path.join(directory, 'archive-committed.sha256.json'), JSON.stringify(receipt),
    { fsImpl: fs, maxBytes: 1024, inodeMap: state.inodes });
  fsyncDirectory(fs, directory);
  const verifiedReceipt = readPrivateRegularFile(path.join(directory, 'archive-committed.sha256.json'),
    { fsImpl: fs, maxBytes: 1024, inodeMap: state.inodes });
  if (verifiedReceipt.text !== JSON.stringify(receipt) ||
      !verifiedReceipt.bytes.equals(Buffer.from(JSON.stringify(receipt)))) fail();
  const archiveCommit = readVerifiedArchiveCommit(state.root, proof.intentDigest,
    { fsImpl: fs, inodeMap: state.inodes });
  if (archiveCommit.digest !== receipt.committedDigest) fail();
}

function advanceSourceHistoryGenerationFloor(handle, scopeId, generation, expectedIntentDigest, capability) {
  const proof = capabilityValue(handle, capability, 'archive');
  if (typeof scopeId !== 'string' || !HASH.test(scopeId) || !Number.isSafeInteger(generation) || generation < 1 ||
      typeof expectedIntentDigest !== 'string' || !HASH.test(expectedIntentDigest) ||
      proof.operationId === null || proof.scopeId !== scopeId || proof.floor !== generation ||
      proof.intentDigest !== expectedIntentDigest) fail();
  const state = readRoot(proof.common, fs);
  if (!state || state.transaction.phase !== 'blocked' || state.transaction.action !== proof.action ||
      state.transaction.requestId !== proof.requestId || state.transaction.intentDigest !== proof.intentDigest ||
      pendingDigest(state, fs) !== expectedIntentDigest) fail();
  requirePendingCapability(state, proof, fs);
  const prior = state.floors.floors.find(entry => entry.scopeId === scopeId)?.generation;
  if (prior !== undefined && generation <= prior) {
    if (generation === prior) return prior;
    fail();
  }
  if (prior === undefined && generation === 0 || prior === undefined && state.floors.floors.length >= 256) fail();
  const floors = state.floors.floors.filter(entry => entry.scopeId !== scopeId);
  floors.push({ scopeId, generation });
  floors.sort((a, b) => a.scopeId.localeCompare(b.scopeId));
  const updated = { version: 2, floors };
  validateFloors(updated);
  writeAtomic(state, path.join(state.root, 'generation-floors.json'), updated, fs);
  return generation;
}

module.exports = { SOURCE_HISTORY_ROOT, SOURCE_HISTORY_PENDING, initializeSourceHistoryControl, assertSourceHistoryIdle,
  SOURCE_HISTORY_ADOPTION, proposeSourceHistoryId, consumeSourceHistoryId, readSourceHistoryGenerationFloor,
  preflightSourceHistoryGenerationFloor, beginSourceHistoryTransaction, completeSourceHistoryTransaction,
  advanceSourceHistoryGenerationFloor, createIsolatedSourceHistoryAdoption, readIsolatedSourceHistoryBatchState,
  readSourceHistoryObservation, acquireIsolatedSourceHistoryBatchCounterLocks,
  releaseIsolatedSourceHistoryBatchCounterLocks, inspectIsolatedSourceHistoryCohort };
