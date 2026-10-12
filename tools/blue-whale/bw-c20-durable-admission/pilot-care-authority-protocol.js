'use strict';

// Private care authority protocol. Instantiated ONCE inside the authority module
// closure with that module's real capability registry and its authority-owned
// care-operation registry. This module exports only the FACTORY; the live
// instance is never exported, so no caller can reach a binding, the authority DB,
// the signing key, an enrollment capability, the allocation record or any custody
// mutator. The authority module re-exports only two narrow entry points:
// `executeCareAppend(cohort, request)` and `readCareCustody(cohort)`.
//
// It binds a genuine enrolled cohort to its authenticated authority/enrollment/
// source, its exact allocation pair, a REAL baseline-lock cadence (with a pinned
// lock directory dev/ino and owner token/pid) and its immutable raw history. Every
// transition revalidates the cadence pin, and the history chain is tied to both
// CURRENT and the live source before an operation is issued and again before the
// append may settle.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { withCareBaselineLock: acquireCareBaselineLock } = require('./pilot-care-baseline-lock');
const { createCareHistoryStore } = require('./pilot-care-history');
const custody = require('./pilot-care-custody');
const { privateDirectory, readPrivateJson } = require('./pilot-file-security');

const CURRENT_KEY = 'care-custody-current-v1';
const PENDING_KEY = 'care-custody-pending-v1';
const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function refusal(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`CARE_AUTHORITY: ${reason}${suffix}`);
  err.code = 'CARE_AUTHORITY_REFUSED';
  err.reason = reason;
  return err;
}

async function withBaselineMutationCadence(lockPath, operation, beforeAcquire = null) {
  try { return await acquireCareBaselineLock(lockPath, operation, beforeAcquire); }
  catch (error) {
    if (error.code === 'CARE_BASELINE_LOCK_REFUSED') throw refusal(error.reason, error.path || lockPath);
    throw error;
  }
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Test-only fault seam at real protocol boundaries (after native settle before
// publication; after publication before CURRENT). It can only be armed under
// NODE_ENV=test and is never a public append parameter.
let protocolTestFault = null;
function setCareProtocolTestFault(fn) {
  if (process.env.NODE_ENV !== 'test') throw new Error('setCareProtocolTestFault is test-only');
  protocolTestFault = typeof fn === 'function' ? fn : null;
}
function injectProtocolFault(point) {
  if (protocolTestFault) protocolTestFault(point);
}

function deepFreezeClone(value) {
  if (value === null || typeof value !== 'object') return value;
  const clone = Array.isArray(value) ? value.map(deepFreezeClone) : Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, deepFreezeClone(v)]));
  return Object.freeze(clone);
}

function validateCareRequest(request, terrariumId) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw refusal('REQUEST_REQUIRED');
  if (request.workflow !== 'weight_record') throw refusal('WORKFLOW_UNSUPPORTED', String(request.workflow));
  if (request.terrariumId !== terrariumId) throw refusal('TERRARIUM_MISMATCH');
  if (typeof request.residentId !== 'string' || !RESIDENT_ID.test(request.residentId)) throw refusal('RESIDENT_INVALID');
  if (request.recordId !== null && request.recordId !== undefined &&
      (typeof request.recordId !== 'string' || !UUID.test(request.recordId))) throw refusal('CORRECTION_ID_INVALID');
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.operation_id !== 'string' || !UUID.test(body.operation_id)) {
    throw refusal('OPERATION_ID_INVALID');
  }
  return true;
}

function createCareAuthorityProtocol(deps) {
  const { assertAuthorityInstance, assertEnrollmentCap, getPrivateAllocationRecord, operations, assertCurrentComponentSession } = deps || {};
  if (typeof assertAuthorityInstance !== 'function' || typeof assertEnrollmentCap !== 'function' ||
      typeof getPrivateAllocationRecord !== 'function' || !operations || typeof operations.issue !== 'function') {
    throw new TypeError('Care authority protocol requires the private authority accessors and operation registry');
  }
  const bindings = new WeakMap();
  const lifecycle = new WeakMap();
  const historyStores = new WeakMap();
  const custodyCosts = new WeakMap();

  function readMeta(inst, key) {
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key = ?').get(key);
    const costs = custodyCosts.get(inst);
    if (costs) {
      costs.currentReads.count += 1;
      if (row) costs.currentReads.bytes += Buffer.byteLength(row.value);
    }
    if (!row) return null;
    try { return JSON.parse(row.value); } catch (_) { throw refusal('CUSTODY_META_CORRUPT', key); }
  }

  function writeMeta(inst, key, value) {
    inst.db.prepare('INSERT OR REPLACE INTO authority_meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
    const readback = readMeta(inst, key);
    if (JSON.stringify(readback) !== JSON.stringify(value)) throw refusal('CUSTODY_META_READBACK', key);
    return readback;
  }

  function historyFor(inst) {
    let store = historyStores.get(inst);
    if (!store) {
      store = createCareHistoryStore({ root: path.join(inst.authorityRoot, 'care-history') });
      historyStores.set(inst, store);
    }
    return store;
  }

  function scopeKeyFor(terrariumId, ledgerPath) {
    return `${terrariumId}__${sha256Hex(Buffer.from(ledgerPath, 'utf8'))}`;
  }

  // Durable read-back of a care_append publication plus its private checkpoint. A
  // claimed entry MUST exist on disk with the exact digest, a care_append kind and
  // a matching checkpoint; a forged, missing or rolled-back publication is refused.
  function verifyCarePublicationOnDisk(binding, { sequence, digest }) {
    if (!binding.journalRoot) throw refusal('CARE_JOURNAL_ROOT_MISSING');
    const logPath = path.join(binding.journalRoot, 'publications', 'publications.jsonl');
    if (!fs.existsSync(logPath)) throw refusal('CARE_PUBLICATION_MISSING');
    binding.costs.publicationReads.count += 1;
    binding.costs.publicationReads.bytes += fs.statSync(logPath).size;
    const journal = require('./pilot-file-journal');
    const parsed = journal.parsePilotPublicationsLogStrict(logPath);
    require('./pilot-file-checkpoints').validateHistoryCheckpoint(
      path.join(binding.journalRoot, 'publications'),
      path.join(binding.journalRoot, 'state'),
      parsed
    );
    const entry = parsed.publicationsMap.get(String(sequence));
    if (!entry) throw refusal('CARE_PUBLICATION_MISSING', String(sequence));
    if (entry.digest !== digest) throw refusal('CARE_PUBLICATION_MISMATCH');
    if (entry.kind !== 'care_append') throw refusal('CARE_PUBLICATION_KIND');
    const checkpointPath = path.join(binding.journalRoot, 'state', `N_${Buffer.from(entry.path).toString('hex')}.json`);
    const checkpoint = journal.loadPrivateJsonlState(path.join(binding.journalRoot, 'state'), 'N', entry.path);
    if (!checkpoint) throw refusal('CARE_CHECKPOINT_MISSING');
    binding.costs.checkpointReads.count += 1;
    binding.costs.checkpointReads.bytes += fs.statSync(checkpointPath).size;
    if (checkpoint.category !== 'care' || checkpoint.publicationSequence !== entry.sequence ||
        checkpoint.publicationDigest !== entry.digest ||
        String(checkpoint.capturedRawSize) !== entry.sourceRange.to ||
        String(checkpoint.completedLfOffset) !== entry.sourceRange.completedLfOffset ||
        checkpoint.lastEofFragmentHash !== entry.projectedOperation.eofHash) {
      throw refusal('CARE_CHECKPOINT_MISMATCH');
    }
    return entry;
  }

  function getBinding(cohort) {
    const binding = cohort && typeof cohort === 'object' ? bindings.get(cohort) : null;
    if (!binding) throw refusal('COHORT_NOT_BOUND');
    if (typeof cohort.isOpen === 'function' && !cohort.isOpen()) throw refusal('COHORT_CLOSED');
    return binding;
  }

  function hasBinding(cohort) {
    return Boolean(cohort && typeof cohort === 'object' && bindings.get(cohort));
  }

  function assertSourcePair(cohort, source, authority = null, lockBoundary = null) {
    const binding = getBinding(cohort);
    if (!source || binding.source.dbLedger !== source.dbLedger || binding.source.fileCohort !== source.fileCohort ||
        source.fileCohort !== cohort || (authority && authority !== binding.authority)) {
      throw refusal('BIND_SOURCE_MISMATCH');
    }
    const sourceTransactionActive = Boolean(source.dbLedger.db.inTransaction);
    const authorityTransactionActive = Boolean(binding.inst.db.inTransaction);
    if (lockBoundary) {
      binding.costs.lockEvents[lockBoundary === 'baseline' ? 'baselineAcquisitions' : 'observationCadences'] += 1;
      if (sourceTransactionActive) binding.costs.lockEvents.sourceTransactionsActive += 1;
      if (authorityTransactionActive) binding.costs.lockEvents.authorityTransactionsActive += 1;
    }
    if (sourceTransactionActive) {
      throw Object.assign(new Error('Source transaction must finish before care filesystem cadence'), {
        code: 'SOURCE_TRANSACTION_ACTIVE'
      });
    }
    if (authorityTransactionActive) {
      throw Object.assign(new Error('Care authority transaction must finish before filesystem cadence'), {
        code: 'AUTHORITY_TRANSACTION_ACTIVE'
      });
    }
    return true;
  }

  // Shared binding installer. The initial bytes are never taken from a caller
  // value at rebind time: enrollment supplies the signed seed bytes, and rebind
  // reads the protected history object.
  function installBinding(cohort, { authority, enrollment, source, session, allocation, careAllocation, fileContext, initialBytes, inst, enrolled }) {
    if (!source || !source.fileCohort || source.fileCohort !== cohort) throw refusal('BIND_SOURCE_MISMATCH');
    if (!careAllocation || !careAllocation.sourcePath || !careAllocation.linkPath) throw refusal('BIND_ALLOCATION_MISSING');
    if (!Buffer.isBuffer(initialBytes) || !initialBytes.length) throw refusal('BIND_SEED_BYTES_REQUIRED');
    if (allocation && getPrivateAllocationRecord(enrollment, inst.authorityId) !== allocation) {
      throw refusal('BIND_ALLOCATION_MISMATCH');
    }
    const terrariumId = enrolled.payload.terrariumId;
    const ledgerPath = careAllocation.sourcePath;
    const scopeKey = scopeKeyFor(terrariumId, ledgerPath);
    const store = historyFor(inst);
    const costs = cohort.costCounters.careCustody;
    store.attachCareCosts(costs);
    custodyCosts.set(inst, costs);
    const existing = readMeta(inst, CURRENT_KEY);
    if (existing && existing.scopeKey !== scopeKey) throw refusal('BIND_SCOPE_CONFLICT');
    const roots = Object.freeze({ ...enrolled.payload.roots });
    const baselineLockPath = path.join(roots.N, terrariumId, 'enclosure_baseline.json.mutation-lock');
    let timezone = 'Etc/UTC';
    const baselinePath = path.join(roots.N, terrariumId, 'enclosure_baseline.json');
    if (fs.existsSync(baselinePath)) {
      let doc;
      try { doc = JSON.parse(fs.readFileSync(baselinePath, 'utf8')); } catch (_) { throw refusal('BASELINE_UNREADABLE', baselinePath); }
      if (doc && typeof doc.installation_timezone === 'string') timezone = doc.installation_timezone;
    }
    store.ensureInitial({
      scopeKey, bytes: initialBytes,
      context: { terrariumId, path: ledgerPath, epoch: enrolled.payload.epoch }
    });
    bindings.set(cohort, Object.freeze({
      authority, inst, enrollment, source, session, allocation: allocation || null,
      careAllocation: Object.freeze({ ...careAllocation }), scopeKey, ledgerPath, store,
      baselineLockPath, roots, terrariumId, epoch: enrolled.payload.epoch, timezone,
      journalRoot: fileContext?.journalRoot || enrolled.payload.journalRoot || null,
      fileContext: fileContext || null,
      costs
    }));
    return Object.freeze({ scopeKey, ledgerPath });
  }

  // Bind a genuine enrolled cohort. The initial bytes MUST come from the enrolled
  // seed projection (never the live source); a live-source capture would let a
  // post-seed append be enrolled silently.
  function bind(cohort, { authority, enrollment, source, session = null, allocation, careAllocation, fileContext, initialBytes } = {}) {
    const inst = assertAuthorityInstance(authority);
    const enrolled = assertEnrollmentCap(enrollment);
    return installBinding(cohort, { authority, enrollment, source, session, allocation, careAllocation, fileContext, initialBytes, inst, enrolled });
  }

  // Re-establish a care binding from PROTECTED state only. It requires a valid
  // session capability, refuses an already-bound cohort, and reads
  // roots/epoch/terrarium/journalRoot from the signed enrollment row — never a
  // caller value. No caller allocation or bytes are trusted.
  function bindFromProtected(cohort, { authority, session, source } = {}) {
    const inst = assertAuthorityInstance(authority);
    if (hasBinding(cohort)) throw refusal('CARE_REBIND_ALREADY_BOUND');
    if (!source || !source.fileCohort || source.fileCohort !== cohort) throw refusal('BIND_SOURCE_MISMATCH');
    if (typeof assertCurrentComponentSession !== 'function') throw refusal('CARE_SESSION_UNAVAILABLE');
    assertCurrentComponentSession({ authority, session, source });
    const enrolledBinding = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
    if (!enrolledBinding || !enrolledBinding.terrariumId) throw refusal('BIND_ENROLLMENT_MISSING');
    const terrariumId = enrolledBinding.terrariumId;
    const row = inst.db.prepare(
      'SELECT allocation_record_json, signed_enrollment_json, enrollment_sha256 FROM authority_enrollments WHERE terrarium_id = ?'
    ).get(terrariumId);
    if (!row) throw refusal('BIND_ENROLLMENT_MISSING');
    let allocation;
    let envelope;
    try {
      allocation = require('./core-artifacts').parseStrict(Buffer.from(row.allocation_record_json, 'utf8'));
      envelope = require('./core-artifacts').parseStrict(Buffer.from(row.signed_enrollment_json, 'utf8'));
    } catch (_) { throw refusal('BIND_ENROLLMENT_CORRUPT'); }
    const payload = envelope && envelope.payload;
    const crypto = require('./pilot-component-authority-crypto');
    if (!payload || payload.authorityId !== inst.authorityId || payload.terrariumId !== terrariumId ||
        !crypto.verifyFramedAttestation({ publicKey: inst.publicKey, domain: crypto.DOMAIN_ENROLLMENT,
          payload, signatureHex: envelope.signature }) ||
        crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, payload) !== row.enrollment_sha256 ||
        crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, allocation) !== payload.allocationCommitmentSha256 ||
        !payload.roots || !payload.epoch || !payload.journalRoot) {
      throw refusal('BIND_ENROLLMENT_SIGNATURE');
    }
    const careAllocation = Array.isArray(allocation.care) && allocation.care.length ? allocation.care[0] : null;
    if (!careAllocation) throw refusal('BIND_ALLOCATION_MISSING');
    const scopeKey = scopeKeyFor(terrariumId, careAllocation.sourcePath);
    const store = historyFor(inst);
    const costs = enrolledBinding.costCounters?.careCustody;
    if (!costs) throw refusal('CARE_COST_RECORD_MISSING');
    store.attachCareCosts(costs);
    custodyCosts.set(inst, costs);
    const history = store.readAll({ scopeKey });
    if (!history) throw refusal('HISTORY_MISSING');
    const enrolled = {
      payload: { terrariumId, roots: payload.roots, epoch: payload.epoch, journalRoot: payload.journalRoot }
    };
    const result = installBinding(cohort, {
      authority, enrollment: null, source, session, allocation: null, careAllocation, fileContext: null,
      initialBytes: Buffer.from(history.initial.bytes), inst, enrolled
    });
    // Cold consumption: refuse a pending/uncertain/rolled-back/foreign/mismatched
    // care boundary as part of the rebind, before any capture/head effect.
    assertHistoryMatchesCurrent(getBinding(cohort));
    return result;
  }

  // --- real baseline-lock cadence (F5) -------------------------------------
  function pinLock(lockDir) {
    const canonicalPath = path.resolve(lockDir);
    if (canonicalPath !== lockDir) throw refusal('CADENCE_PATH_NOT_CANONICAL', lockDir);
    let dirStat;
    try {
      privateDirectory(canonicalPath);
      dirStat = fs.lstatSync(canonicalPath, { bigint: true });
    } catch (_) { throw refusal('CADENCE_LOCK_MISSING_OR_UNSAFE', canonicalPath); }
    let owner;
    try { owner = readPrivateJson(path.join(canonicalPath, 'owner.json')); }
    catch (_) { throw refusal('CADENCE_OWNER_UNREADABLE', canonicalPath); }
    const processIdentity = require('./pilot-component-authority-process').currentProcessIdentity();
    if (!owner || typeof owner.token !== 'string' || !owner.token || owner.pid !== process.pid ||
        owner.start_ticks !== processIdentity.startTicks || (owner.boot_id && owner.boot_id !== processIdentity.bootId)) {
      throw refusal('CADENCE_OWNER_INVALID', canonicalPath);
    }
    return Object.freeze({
      path: canonicalPath, dev: String(dirStat.dev), ino: String(dirStat.ino),
      token: owner.token, pid: owner.pid, start_ticks: owner.start_ticks, boot_id: owner.boot_id || null
    });
  }

  function assertCadencePin(binding) {
    const state = lifecycle.get(binding) || {};
    const pin = state.cadencePin;
    if (!pin) throw refusal('CADENCE_NOT_HELD');
    let dirStat;
    const canonicalPath = path.resolve(binding.baselineLockPath);
    if (canonicalPath !== binding.baselineLockPath || pin.path !== canonicalPath) throw refusal('CADENCE_PATH_NOT_CANONICAL');
    try {
      privateDirectory(canonicalPath);
      dirStat = fs.lstatSync(canonicalPath, { bigint: true });
    } catch (_) { throw refusal('CADENCE_LOCK_REPLACED'); }
    if (String(dirStat.dev) !== pin.dev || String(dirStat.ino) !== pin.ino) throw refusal('CADENCE_LOCK_REPLACED');
    let owner;
    try { owner = readPrivateJson(path.join(canonicalPath, 'owner.json')); } catch (_) { throw refusal('CADENCE_TOKEN_MISSING'); }
    const processIdentity = require('./pilot-component-authority-process').currentProcessIdentity();
    if (!owner || owner.token !== pin.token || owner.pid !== pin.pid || owner.start_ticks !== pin.start_ticks ||
        (owner.boot_id || null) !== pin.boot_id || processIdentity.startTicks !== pin.start_ticks ||
        (pin.boot_id && processIdentity.bootId !== pin.boot_id)) {
      throw refusal('CADENCE_TOKEN_CHANGED');
    }
    return true;
  }

  function assertGenesisOwnerCurrent(binding) {
    if (binding.session) {
      assertCurrentComponentSession({
        authority: binding.authority,
        session: binding.session,
        source: binding.source
      });
      return true;
    }
    const inst = assertAuthorityInstance(binding.authority);
    if (binding.authority.readHead() !== null || inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
      throw Object.assign(new Error('Genesis care custody was superseded by a sealed head or session'), {
        code: 'STALE_SESSION_FENCE'
      });
    }
    return true;
  }

  // Acquire the REAL baseline mutation lock with the real filesystem, pin the lock
  // directory identity/owner token, run the callback, then clear the pin. The
  // native service's own lock delegate revalidates this pin instead of re-locking.
  function withCareCadence(cohort, fn, beforeAcquire = null) {
    const binding = getBinding(cohort);
    return withBaselineMutationCadence(binding.baselineLockPath, async () => {
      const pin = pinLock(binding.baselineLockPath);
      lifecycle.set(binding, { ...(lifecycle.get(binding) || {}), cadencePin: pin });
      try {
        assertGenesisOwnerCurrent(binding);
        return await fn(pin);
      } finally {
        lifecycle.set(binding, { ...(lifecycle.get(binding) || {}), cadencePin: null });
      }
    }, beforeAcquire);
  }

  // Protected pending preflight deliberately precedes filesystem lock acquisition
  // so uncertainty wins over stale baseline/publisher owner handling.
  function assertPendingBeforeBaseline(cohort) {
    const binding = getBinding(cohort);
    const pending = readMeta(binding.inst, PENDING_KEY);
    if (pending) throw custody.refusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    assertGenesisOwnerCurrent(binding);
    return true;
  }

  function withReadCadence(cohort, assertTicket, operation, beforeAcquire = null) {
    if (typeof assertTicket !== 'function' || typeof operation !== 'function') {
      throw new TypeError('Care read cadence requires private ticket and operation closures');
    }
    const binding = getBinding(cohort);
    assertTicket();
    assertPendingBeforeBaseline(cohort);
    return withCareCadence(cohort, async pin => {
      assertTicket();
      assertHistoryMatchesCurrent(binding);
      if (binding.session) assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source: binding.source });
      const assertCurrent = () => {
        assertTicket();
        assertCadencePin(binding);
        assertPendingBeforeBaseline(cohort);
        assertHistoryMatchesCurrent(binding);
        if (binding.session) assertCurrentComponentSession({ authority: binding.authority, session: binding.session, source: binding.source });
      };
      return operation(Object.freeze({ assertCurrent, baselinePin: pin, baselinePath: binding.baselineLockPath }));
    }, beforeAcquire);
  }

  // --- source/history binding (F2) -----------------------------------------
  function readSourceBytes(binding) {
    let before;
    try {
      before = fs.lstatSync(binding.ledgerPath, { bigint: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') throw refusal('SOURCE_MISSING', binding.ledgerPath);
      throw err;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 2n || (before.mode & 0o777n) !== 0o600n ||
        String(before.dev) !== binding.careAllocation.dev || String(before.ino) !== binding.careAllocation.ino) {
      throw refusal('SOURCE_PAIR_UNSAFE');
    }
    const fd = fs.openSync(binding.ledgerPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.dev !== before.dev || stat.ino !== before.ino) throw refusal('SOURCE_CHANGED_DURING_READ');
      const bytes = Buffer.from(fs.readFileSync(fd));
      binding.costs.sourceReads.count += 1;
      binding.costs.sourceReads.bytes += bytes.length;
      return bytes;
    } finally { fs.closeSync(fd); }
  }

  // Tie the immutable history chain to CURRENT and to the live source. Under the
  // held lock this refuses a pending record, a missing suffix, an orphan suffix, a
  // broken chain, or a source that no longer equals the chain.
  function assertHistoryMatchesCurrent(binding) {
    const current = readMeta(binding.inst, CURRENT_KEY);
    const pending = readMeta(binding.inst, PENDING_KEY);
    if (pending) throw custody.refusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    const chain = binding.store.verifyChain({ scopeKey: binding.scopeKey });
    if (!chain) throw refusal('HISTORY_MISSING');
    const expected = current ? current.suffixIndex + 1 : 0;
    if (chain.suffixCount < expected) throw refusal('HISTORY_MISSING_SUFFIX', `${chain.suffixCount}/${expected}`);
    if (chain.suffixCount > expected) throw refusal('HISTORY_ORPHAN_SUFFIX', `${chain.suffixCount}/${expected}`);
    if (current && chain.tipChainHash !== current.tipHash) throw refusal('HISTORY_TIP_MISMATCH');
    const source = readSourceBytes(binding);
    if (source.length !== chain.totalSize) throw refusal('HISTORY_SOURCE_SIZE_MISMATCH', `${source.length}/${chain.totalSize}`);
    binding.costs.hashes.count += 1;
    binding.costs.hashes.bytes += source.length;
    if (sha256Hex(source) !== chain.fullHash) throw refusal('HISTORY_SOURCE_HASH_MISMATCH');
    // Cross-check CURRENT's durable publication against the journal: a deleted or
    // rolled-back last care publication while CURRENT references it must refuse.
    if (current && current.publicationSequence) {
      verifyCarePublicationOnDisk(binding, { sequence: current.publicationSequence, digest: current.publicationDigest });
    }
    return { chain, current };
  }

  function assertSourceEqualsChain(binding, chain) {
    const source = readSourceBytes(binding);
    if (source.length !== chain.totalSize) throw refusal('HISTORY_SOURCE_SIZE_MISMATCH', `${source.length}/${chain.totalSize}`);
    binding.costs.hashes.count += 1;
    binding.costs.hashes.bytes += source.length;
    if (sha256Hex(source) !== chain.fullHash) throw refusal('HISTORY_SOURCE_HASH_MISMATCH');
    return true;
  }

  // --- operation lifecycle --------------------------------------------------
  function assertOperationBoundary(cap, opName) {
    const record = operations.lookup(cap);
    assertCadencePin(record.binding);
    const state = lifecycle.get(cap);
    if (!state) throw refusal('OPERATION_STATE_MISSING', String(opName));
    if (state.released) throw refusal('OPERATION_RELEASED', String(opName));
    return true;
  }

  function beginOperation(cohort, frozen) {
    const binding = getBinding(cohort);
    assertCadencePin(binding);
    const requestHash = sha256Hex(Buffer.from(JSON.stringify({
      workflow: frozen.workflow, terrariumId: binding.terrariumId, residentId: frozen.residentId,
      recordId: frozen.recordId ?? null, body: frozen.body
    }), 'utf8'));
    const cap = operations.issue({
      cohort, operationId: frozen.body.operation_id, terrariumId: binding.terrariumId,
      residentId: frozen.residentId, correction: frozen.recordId ?? null, requestHash, issuedAtMs: Date.now()
    }, { binding });
    lifecycle.set(cap, { fileSynced: false, prepared: null, suffix: null, committed: null });
    return cap;
  }

  function assertAllocation(prepared, binding) {
    if (String(prepared.dev) !== binding.careAllocation.dev || String(prepared.ino) !== binding.careAllocation.ino) {
      throw refusal('ALLOCATION_IDENTITY_MISMATCH');
    }
    if (prepared.path !== binding.ledgerPath) throw refusal('ALLOCATION_PATH_MISMATCH');
    if (!Buffer.isBuffer(prepared.bytes) || !prepared.bytes.length) throw refusal('PLANNED_BYTES_MISSING');
  }

  function markPrepared(cap, prepared) {
    const binding = operations.lookup(cap).binding;
    assertCadencePin(binding);
    assertAllocation(prepared, binding);
    const state = lifecycle.get(cap);
    if (state.prepared) throw refusal('PREPARE_REPEATED');
    const chain = binding.store.verifyChain({ scopeKey: binding.scopeKey });
    const current = readMeta(binding.inst, CURRENT_KEY);
    const expected = current ? current.suffixIndex + 1 : 0;
    if (chain.suffixCount !== expected) throw refusal('HISTORY_ORPHAN_SUFFIX', `${chain.suffixCount}/${expected}`);
    if (Number(prepared.size) !== chain.totalSize) throw refusal('PRESTATE_SIZE_MISMATCH', `${prepared.size}/${chain.totalSize}`);
    const plannedBytesHash = sha256Hex(prepared.bytes);
    const plannedChainHash = sha256Hex(Buffer.concat([chain.bytes, prepared.bytes]));
    const preparedRecord = custody.prepareRecord({
      operationId: cap.operationId, requestHash: cap.requestHash, terrariumId: cap.terrariumId,
      residentId: cap.residentId, correction: cap.correction,
      preState: { size: chain.totalSize, path: binding.ledgerPath },
      plannedBytesHash, predecessorHash: chain.tipChainHash,
      suffixIndex: chain.suffixCount, plannedChainHash
    });
    // F2: persist the PENDING intent BEFORE the immutable suffix object so a crash
    // between the two leaves an uncertain pending record, never a silent orphan.
    writeMeta(binding.inst, PENDING_KEY, {
      ...preparedRecord, suffixIndex: chain.suffixCount, tipHash: plannedChainHash
    });
    const suffix = binding.store.appendSuffix({
      scopeKey: binding.scopeKey, predecessorHash: chain.tipChainHash, priorBytes: chain.bytes,
      suffixBytes: Buffer.from(prepared.bytes),
      manifest: { operationId: cap.operationId, plannedBytesHash, preSize: chain.totalSize }
    });
    writeMeta(binding.inst, PENDING_KEY, {
      ...preparedRecord, suffixIndex: suffix.index, tipHash: suffix.chainHash
    });
    lifecycle.set(cap, { ...state, prepared: preparedRecord, suffix, plannedChainHash });
    return preparedRecord;
  }

  function markFileSynced(cap) {
    const state = lifecycle.get(cap);
    if (!state || !state.prepared) throw refusal('SYNC_BEFORE_PREPARE');
    lifecycle.set(cap, { ...state, fileSynced: true });
  }

  function markCommitted(cap, { bytesWritten, plannedLength } = {}) {
    const binding = operations.lookup(cap).binding;
    assertCadencePin(binding);
    const state = lifecycle.get(cap);
    if (!state || !state.prepared) throw refusal('COMMIT_BEFORE_PREPARE');
    if (!state.fileSynced) throw refusal('COMMIT_WITHOUT_FILE_SYNC');
    const chain = binding.store.verifyChain({ scopeKey: binding.scopeKey });
    if (chain.suffixCount !== state.suffix.index + 1) throw refusal('HISTORY_SUFFIX_COUNT_MISMATCH');
    if (chain.tipChainHash !== state.suffix.chainHash) throw refusal('HISTORY_CHAIN_MISMATCH');
    assertSourceEqualsChain(binding, chain);
    const committed = custody.commitRecord(state.prepared, { bytesWritten, plannedLength });
    writeMeta(binding.inst, PENDING_KEY, { ...committed, suffixIndex: state.suffix.index, tipHash: chain.fullHash });
    lifecycle.set(cap, { ...state, committed });
    return committed;
  }

  // Verify the native settle and record the PRE-PUBLICATION state. The durable
  // CURRENT state is NOT written here: NATIVE_COMMITTED requires a read-back
  // cohort publication.
  function verifyNativeSettle(cap, appendedBytes) {
    const binding = operations.lookup(cap).binding;
    assertCadencePin(binding);
    const state = lifecycle.get(cap);
    if (!state || !state.committed) throw refusal('NATIVE_COMMIT_BEFORE_COMMIT');
    if (!Buffer.isBuffer(appendedBytes) || appendedBytes.length !== state.suffix.size ||
        sha256Hex(appendedBytes) !== state.suffix.bytesHash) {
      throw refusal('APPENDED_BYTES_UNVERIFIED', `${appendedBytes ? appendedBytes.length : 'none'}/${state.suffix.size}`);
    }
    const chain = binding.store.verifyChain({ scopeKey: binding.scopeKey });
    if (chain.suffixCount !== state.suffix.index + 1) throw refusal('HISTORY_SUFFIX_COUNT_MISMATCH');
    if (chain.tipChainHash !== state.suffix.chainHash) throw refusal('HISTORY_CHAIN_MISMATCH');
    assertSourceEqualsChain(binding, chain);
    const prepublished = custody.nativeCommitRecord(state.committed, { tipHash: chain.fullHash, suffixIndex: state.suffix.index });
    writeMeta(binding.inst, PENDING_KEY, { ...prepublished, suffixIndex: state.suffix.index, tipHash: chain.fullHash });
    lifecycle.set(cap, { ...state, prepublished });
    return Object.freeze({
      preSize: state.prepared.preState.size, suffixIndex: state.suffix.index,
      tipHash: chain.fullHash, bytesWritten: state.committed.committedBytes
    });
  }

  // Promote to NATIVE_COMMITTED only after the cohort publication is written AND
  // read back. `publication` must be a care_append publication for this operation.
  function finalizeNativeCommit(cap, settle, publication) {
    const binding = operations.lookup(cap).binding;
    assertCadencePin(binding);
    const state = lifecycle.get(cap);
    if (!state || !state.prepublished) throw refusal('FINALIZE_BEFORE_PREPUBLISH');
    if (!publication || publication.kind !== 'care_append' || publication.transactionId !== cap.operationId ||
        !/^(0|[1-9]\d*)$/.test(publication.sequence || '') || publication.sequence === '0' ||
        !/^[0-9a-f]{64}$/.test(publication.digest || '') ||
        !publication.sourceRange || publication.sourceRange.to !== String(settle.preSize + state.suffix.size)) {
      throw refusal('CARE_PUBLICATION_MISMATCH');
    }
    // Durable read-back: the claimed entry MUST exist on disk with the exact digest
    // and a matching checkpoint. A forged or missing publication can never reach
    // NATIVE_COMMITTED.
    const entry = verifyCarePublicationOnDisk(binding, { sequence: publication.sequence, digest: publication.digest });
    if (entry.transactionId !== cap.operationId ||
        entry.sourceRange.from !== String(settle.preSize) ||
        entry.sourceRange.to !== String(settle.preSize + state.suffix.size) ||
        entry.sourceRange.completedLfOffset !== publication.sourceRange.completedLfOffset ||
        entry.sourceRange.supersedesEof !== publication.sourceRange.supersedesEof ||
        entry.parentDigest !== publication.parentDigest) {
      throw refusal('CARE_PUBLICATION_MISMATCH');
    }
    const settled = custody.publishedCommitRecord(state.prepublished, {
      publicationSequence: entry.sequence, publicationDigest: entry.digest
    });
    writeMeta(binding.inst, CURRENT_KEY, {
      ...settled, scopeKey: binding.scopeKey, tipHash: settle.tipHash, suffixIndex: state.suffix.index
    });
    binding.inst.db.prepare('DELETE FROM authority_meta WHERE key = ?').run(PENDING_KEY);
    if (readMeta(binding.inst, PENDING_KEY)) throw refusal('PENDING_DELETE_READBACK');
    lifecycle.set(cap, { ...state, settled, released: true });
    return Object.freeze({
      phase: custody.SETTLED_PHASE, operationId: cap.operationId,
      suffixIndex: state.suffix.index, tipHash: settle.tipHash, bytesWritten: state.committed.committedBytes,
      publicationSequence: entry.sequence, publicationDigest: entry.digest
    });
  }

  function markReplay(cap) {
    const binding = operations.lookup(cap).binding;
    const state = lifecycle.get(cap);
    if (state && (state.prepared || state.committed)) throw refusal('REPLAY_WITH_EFFECTS');
    const pending = readMeta(binding.inst, PENDING_KEY);
    if (pending) throw refusal('REPLAY_WITH_PENDING');
    lifecycle.set(cap, { ...(state || {}), released: true, replayed: true });
    return true;
  }

  function releaseOperation(cap) {
    const state = lifecycle.get(cap);
    if (state) lifecycle.set(cap, { ...state, released: true });
  }

  function scalarContext(binding, journal) {
    return Object.freeze({
      sourcePath: binding.ledgerPath,
      retainedPath: binding.careAllocation.linkPath,
      dev: binding.careAllocation.dev,
      ino: binding.careAllocation.ino,
      baselineLockPath: binding.baselineLockPath,
      roots: binding.roots,
      terrariumId: binding.terrariumId,
      timezone: binding.timezone,
      recordNativeMetrics: typeof journal?.recordNativeMetrics === 'function'
        ? journal.recordNativeMetrics : () => {}
    });
  }

  function makeHooks(cap, journal) {
    return Object.freeze({
      assertBoundary: op => assertOperationBoundary(cap, op),
      onPrepared: prepared => {
        const record = markPrepared(cap, prepared);
        if (journal && typeof journal.onPrepared === 'function') {
          journal.onPrepared({ preSize: record.preState.size, plannedBytesHash: record.plannedBytesHash });
        }
        return record;
      },
      onFileSynced: () => markFileSynced(cap),
      onParentSynced: info => markCommitted(cap, info),
      preStateSize: () => {
        const state = lifecycle.get(cap);
        return state && state.prepared ? state.prepared.preState.size : null;
      }
    });
  }

  // The single authority-side driver. It validates the frozen request, acquires
  // the real baseline cadence, ties history to CURRENT and the source, issues the
  // private operation, drives the native executor, then writes the cohort
  // publication and promotes to NATIVE_COMMITTED only after a read-back.
  async function execute(cohort, request, runCareAppend, journal) {
    if (typeof runCareAppend !== 'function') throw new TypeError('execute requires the native care executor');
    if (!journal || typeof journal.publish !== 'function') throw refusal('CARE_PUBLICATION_REQUIRED');
    const binding = getBinding(cohort);
    const frozen = deepFreezeClone(request);
    validateCareRequest(frozen, binding.terrariumId);
    assertPendingBeforeBaseline(cohort);
    return withCareCadence(cohort, async () => {
      assertHistoryMatchesCurrent(binding);
      const cap = beginOperation(cohort, frozen);
      try {
        const result = await runCareAppend({ context: scalarContext(binding, journal), request: frozen, hooks: makeHooks(cap, journal) });
        if (result && result.replayed === true) {
          markReplay(cap);
          return Object.freeze({ status: 'REPLAYED', replayed: true, record: result.record });
        }
        const settle = verifyNativeSettle(cap, result.appendedBytes);
        injectProtocolFault('after_settle_before_publication');
        const publication = journal.publish({ preSize: settle.preSize, appendedBytes: result.appendedBytes });
        injectProtocolFault('after_publication_before_current');
        const finalized = finalizeNativeCommit(cap, settle, publication);
        return Object.freeze({ status: 'NATIVE_COMMITTED', replayed: false, record: result.record, custody: finalized });
      } finally {
        releaseOperation(cap);
      }
    });
  }

  // Sanitized frozen custody view: phase/operationId/bytes only. Never a binding,
  // DB handle, key, capability or allocation.
  function sanitize(record) {
    if (!record) return null;
    return Object.freeze({
      phase: record.phase,
      operationId: record.operationId,
      // Honest: bytes actually written. A PREPARED record has written nothing.
      bytesWritten: Number.isSafeInteger(record.committedBytes) ? record.committedBytes : 0
    });
  }

  function readCustodySanitized(cohort) {
    const binding = getBinding(cohort);
    return Object.freeze({
      current: sanitize(readMeta(binding.inst, CURRENT_KEY)),
      pending: sanitize(readMeta(binding.inst, PENDING_KEY))
    });
  }

  // Cold bootstrap preflight. The signed protected enrollment is read from the
  // authority ledger, not supplied by the caller, and any care intent at any
  // private phase refuses before cohort reopen/cursor/capture effects.
  function assertColdPendingClear(authority, expectedTerrariumId) {
    const inst = assertAuthorityInstance(authority);
    const row = inst.db.prepare(
      'SELECT signed_enrollment_json, enrollment_sha256 FROM authority_enrollments WHERE terrarium_id = ?'
    ).get(expectedTerrariumId);
    if (!row) throw refusal('BIND_ENROLLMENT_MISSING');
    let envelope;
    try { envelope = require('./core-artifacts').parseStrict(Buffer.from(row.signed_enrollment_json, 'utf8')); }
    catch (_) { throw refusal('BIND_ENROLLMENT_CORRUPT'); }
    const payload = envelope.payload;
    const crypto = require('./pilot-component-authority-crypto');
    if (!payload || payload.authorityId !== inst.authorityId || payload.terrariumId !== expectedTerrariumId ||
        !crypto.verifyFramedAttestation({ publicKey: inst.publicKey, domain: crypto.DOMAIN_ENROLLMENT,
          payload, signatureHex: envelope.signature }) ||
        crypto.computeAttestationSha256(crypto.DOMAIN_ENROLLMENT, payload) !== row.enrollment_sha256) {
      throw refusal('BIND_ENROLLMENT_SIGNATURE');
    }
    if (!payload.enabledCohorts?.includes('care_append')) return true;
    const pending = readMeta(inst, PENDING_KEY);
    if (pending) throw custody.refusal('PENDING_UNCERTAIN_APPEND', pending.operationId);
    // Read the real care intent before any cohort/publisher or baseline owner is
    // reopened/reclaimed. This is read-only; it never deletes or reconciles residue.
    const intents = require('./pilot-file-journal').listPreparedIntents(path.join(payload.journalRoot, 'intents'));
    const careIntent = intents.find(entry => entry.intent?.kind === 'care_append');
    if (careIntent) throw custody.refusal('PENDING_UNCERTAIN_APPEND', careIntent.intent.transactionId);
    if (intents.some(entry => entry.corrupt)) throw custody.refusal('PENDING_UNCERTAIN_APPEND', 'unparseable intent inventory');
    return true;
  }

  // Handoff gate: refuse a pending/uncertain append or a history/source mismatch
  // before any cut/handoff effect.
  function assertSettledForHandoff(cohort) {
    const binding = getBinding(cohort);
    assertHistoryMatchesCurrent(binding);
    return true;
  }

  function dispose(cohort) {
    bindings.delete(cohort);
  }

  return Object.freeze({
    bind, bindFromProtected, hasBinding, assertSourcePair, execute, readCustodySanitized, assertColdPendingClear,
    assertPendingBeforeBaseline, withReadCadence, assertSettledForHandoff,
    assertOperationBoundary, dispose, scopeKeyFor
  });
}

module.exports = { createCareAuthorityProtocol, refusal, setCareProtocolTestFault };
