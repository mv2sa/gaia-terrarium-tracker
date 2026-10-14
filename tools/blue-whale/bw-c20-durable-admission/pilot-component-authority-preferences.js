'use strict';

// Sole authority-owned integration for v9 length-preference custody. The returned closures stay
// inside pilot-component-authority; no DB/key/allocation resolver or reset capability is exported.

const fs = require('fs');
const path = require('path');
const records = require('./pilot-care-preference-records');
const { createCarePreferenceCustody } = require('./pilot-care-preference-custody');
const { createCarePreferenceResolver } = require('./pilot-care-preference-resolver');
const policy = require('./pilot-length-preference-policy');
const { sha256Hex } = require('./pilot-component-cut');
const { canonicalJson } = require('./db-projection');
const preferenceProcessFaults = require('./pilot-length-preference-process-faults');

const PENDING_KEY = 'care-custody-pending-v1';

function createComponentAuthorityPreferences(deps) {
  const {
    assertAuthorityInstance, assertEnrollmentCap, assertAuthenticatedStateCap,
    assertSessionCap,
    getPrivateAllocationRecord, createSourceAllocationRecord, validateOrdinarySourceAllocationMembers,
    getSeedProvenance, createCareScope, careAuthorityProtocol, validatePilotContext,
    assertCurrentComponentSession
  } = deps || {};
  for (const [name, value] of Object.entries({
    assertAuthorityInstance, assertEnrollmentCap, assertAuthenticatedStateCap,
    assertSessionCap,
    getPrivateAllocationRecord, createSourceAllocationRecord, validateOrdinarySourceAllocationMembers,
    getSeedProvenance, createCareScope, careAuthorityProtocol, validatePilotContext,
    assertCurrentComponentSession
  })) if (typeof value !== 'function') throw new TypeError(`Preference authority requires private ${name}`);

  const preparations = new WeakMap();
  const runtimes = new WeakMap();
  const preferenceOperations = new WeakMap();

  function runtime(inst, costs = null) {
    let value = runtimes.get(inst);
    if (value) {
      if (costs) value.custody.attachCosts(costs);
      return value;
    }
    const custody = createCarePreferenceCustody({ authorityRoot: inst.authorityRoot, preferenceCosts: costs });
    const crypto = require('./pilot-component-authority-crypto');
    const resolver = createCarePreferenceResolver({
      fsImpl: fs, pathImpl: path, custody,
      validateOrdinaryAllocation: (_instance, allocation) => validateOrdinarySourceAllocationMembers({ allocationRecord: allocation }),
      verifyCatalogueEnvelope: (instance, payload, signature) => crypto.verifyFramedAttestation({
        publicKey: instance.publicKey, domain: records.DOMAIN, payload, signatureHex: signature
      }),
      computeRecordDigest: (_instance, payload) => crypto.computeAttestationSha256(records.DOMAIN, payload)
    });
    value = Object.freeze({ custody, resolver });
    runtimes.set(inst, value);
    return value;
  }

  function nativeContext(roots, terrariumId) {
    const scope = createCareScope({ roots, terrariumId, errorPrefix: 'LENGTH' });
    const nativeScope = scope.resolveScope(Object.freeze({ generated: 'preference-custody' }), terrariumId);
    const authority = scope.loadAuthority(nativeScope);
    return { scope, nativeScope, contextEpoch: authority.context_epoch };
  }

  function readStableEvidence(filePath, expected = null) {
    const parentPath = path.dirname(filePath);
    const parentBefore = fs.lstatSync(parentPath, { bigint: true });
    if (!parentBefore.isDirectory() || parentBefore.isSymbolicLink() || parentBefore.uid !== BigInt(process.getuid()) ||
        (parentBefore.mode & 0o777n) !== 0o700n) throw records.mismatch('SOURCE_PARENT_UNSAFE', parentPath);
    const before = fs.lstatSync(filePath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid()) ||
        (before.mode & 0o777n) !== 0o600n || (expected && (String(before.dev) !== expected.dev || String(before.ino) !== expected.ino))) {
      throw records.mismatch('SOURCE_FILE_UNSAFE', filePath);
    }
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    let error = null;
    try {
      const pinned = fs.fstatSync(fd, { bigint: true });
      if (pinned.dev !== before.dev || pinned.ino !== before.ino || pinned.nlink !== before.nlink) {
        throw records.mismatch('SOURCE_FILE_CHANGED', filePath);
      }
      const bytes = Buffer.from(fs.readFileSync(fd));
      const after = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(filePath, { bigint: true });
      const parentAfter = fs.lstatSync(parentPath, { bigint: true });
      if (bytes.length !== Number(before.size) || after.dev !== before.dev || after.ino !== before.ino ||
          after.size !== before.size || after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs ||
          named.dev !== before.dev || named.ino !== before.ino || named.nlink !== before.nlink ||
          parentAfter.dev !== parentBefore.dev || parentAfter.ino !== parentBefore.ino ||
          parentAfter.ctimeNs !== parentBefore.ctimeNs || parentAfter.mtimeNs !== parentBefore.mtimeNs) {
        throw records.mismatch('SOURCE_FILE_CHANGED', filePath);
      }
      return Object.freeze({ bytes, allocation: Object.freeze({ dev: String(before.dev), ino: String(before.ino) }),
        parentAllocation: Object.freeze({ path: parentPath, dev: String(parentBefore.dev), ino: String(parentBefore.ino) }) });
    } catch (caught) { error = caught; throw caught; }
    finally {
      try { fs.closeSync(fd); } catch (closeError) { if (!error) throw closeError; }
    }
  }

  function readStable(filePath, expected = null) {
    return readStableEvidence(filePath, expected).bytes;
  }

  function prepareGenesis({ authority, dbContext, fileContext, seedRef, source, cohort } = {}) {
    const inst = assertAuthorityInstance(authority);
    const dbBinding = validatePilotContext(dbContext, 'db', source?.dbLedger);
    const fileBinding = validatePilotContext(fileContext, 'file', cohort);
    if (fileBinding.lengthPreferenceEnabled !== true || fileBinding.careEnabled !== true ||
        fileBinding.lengthEnabled !== true || !cohort || source?.fileCohort !== cohort) {
      throw records.mismatch('GENESIS_SCOPE');
    }
    if (inst.db.inTransaction || dbBinding.db.inTransaction) throw records.mismatch('GENESIS_SQL_ACTIVE');
    const preferencePath = path.join(fileBinding.roots.N, `${fileBinding.terrariumId}/care/resident-length-preferences.json`);
    const provenance = getSeedProvenance(seedRef);
    const projection = provenance?.projections?.find(file => file.root === 'N' && file.category === 'care_preference' &&
      file.path === `${fileBinding.terrariumId}/care/resident-length-preferences.json`);
    if (!projection || typeof projection.bytes !== 'string' || !Number.isSafeInteger(projection.size)) {
      throw records.mismatch('GENESIS_SEED_PREFERENCE_MISSING');
    }
    const seedBytes = Buffer.from(projection.bytes, 'base64');
    if (seedBytes.toString('base64') !== projection.bytes || seedBytes.length !== projection.size ||
        sha256Hex(seedBytes) !== projection.sha256) throw records.mismatch('GENESIS_SEED_PREFERENCE_INVALID');
    policy.assertNativePreferenceBytes(seedBytes);
    const sourceEvidence = readStableEvidence(preferencePath);
    const sourceBytes = sourceEvidence.bytes;
    if (!sourceBytes.equals(seedBytes)) throw records.mismatch('GENESIS_SEED_SOURCE_MISMATCH');
    const native = nativeContext(fileBinding.roots, fileBinding.terrariumId);
    if (fileBinding.registry?.contexts?.[fileBinding.terrariumId] !== native.contextEpoch) {
      throw records.mismatch('GENESIS_NATIVE_CONTEXT_MISMATCH');
    }

    const allocationV1 = createSourceAllocationRecord({
      authorityRoot: inst.authorityRoot, dbContext, fileContext, seedRef
    });
    const scope = records.scopeKey({ authorityId: inst.authorityId, terrariumId: fileBinding.terrariumId });
    const { custody } = runtime(inst, cohort.costCounters?.careCustody?.preference || null);
    const sourceStat = fs.lstatSync(preferencePath, { bigint: true });
    if (String(sourceStat.dev) !== sourceEvidence.allocation.dev ||
        String(sourceStat.ino) !== sourceEvidence.allocation.ino || sourceStat.nlink !== 1n) {
      throw records.mismatch('GENESIS_SOURCE_CHANGED_AFTER_PIN');
    }
    const anchor = custody.createAnchor({
      scopeKey: scope, version: '1', sourcePath: preferencePath,
      sourceDev: sourceEvidence.allocation.dev, sourceIno: sourceEvidence.allocation.ino,
      expectedSourceParent: sourceEvidence.parentAllocation, createScopeDirectory: true
    });
    if (!custody.readAnchorBytes(anchor.pair, 2).equals(sourceBytes)) {
      throw records.mismatch('GENESIS_ANCHOR_BYTES_CHANGED');
    }
    const hRecord = custody.ensureGenesisHistory({ scopeKey: scope, bytes: sourceBytes });
    const preferenceGenesis = Object.freeze({
      scopeKey: scope, root: 'N', path: `${fileBinding.terrariumId}/care/resident-length-preferences.json`,
      preferenceVersion: '1', nativeDocumentVersion: 1, nativeContextEpoch: native.contextEpoch,
      allocation: anchor.pair, parentAllocation: anchor.parentAllocation,
      retainedParentAllocation: anchor.retainedParentAllocation,
      seedCommitment: Object.freeze({ seedSha256: seedRef.sha256, byteLength: sourceBytes.length, objectHash: sha256Hex(sourceBytes) }),
      history: Object.freeze({ manifest: hRecord.manifest, manifestDigest: hRecord.manifestDigest })
    });
    const allocationRecord = Object.freeze({
      ...allocationV1, version: 2, lengthEnabled: true, lengthPreferenceEnabled: true, preferenceGenesis
    });
    records.validateAllocationV2(allocationRecord, {
      authorityId: inst.authorityId, terrariumId: fileBinding.terrariumId,
      epoch: dbContext.epoch, seedSha256: seedRef.sha256, seedBytes: sourceBytes
    });
    validateOrdinarySourceAllocationMembers({ allocationRecord });
    const handle = Object.freeze({});
    preparations.set(handle, {
      authority: inst, cohort, preferencePath, sourceBytes: Buffer.from(sourceBytes), seedBytes: Buffer.from(seedBytes),
      sourceEvidence, allocationRecord, preferenceGenesis, committed: false
    });
    return handle;
  }

  function preparation(handle, inst = null) {
    const state = handle && typeof handle === 'object' ? preparations.get(handle) : null;
    if (!state || (inst && state.authority !== inst)) throw records.mismatch('GENESIS_PREPARATION_FORGED');
    return state;
  }

  function allocationRecordForEnrollment(handle) { return preparation(handle).allocationRecord; }

  function readPreparedSource(handle, filePath) {
    const state = preparation(handle);
    if (path.resolve(filePath) !== state.preferencePath) throw records.mismatch('GENESIS_READ_PATH');
    const bytes = readStable(state.preferencePath, {
      dev: state.allocationRecord.preferenceGenesis.allocation.dev,
      ino: state.allocationRecord.preferenceGenesis.allocation.ino
    });
    if (!bytes.equals(state.sourceBytes)) throw records.mismatch('GENESIS_READ_BYTES');
    return Buffer.from(bytes);
  }

  function insertMeta(inst, key, value) {
    const serialized = records.canonical(value);
    const result = inst.db.prepare('INSERT INTO authority_meta (key,value) VALUES (?,?)').run(key, serialized);
    if (Number(result.changes) !== 1) throw records.mismatch('META_INSERT');
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
    if (!row || row.value !== serialized) throw records.mismatch('META_INSERT_READBACK', key);
  }

  function commitGenesis({ authority, enrollment, preparationHandle } = {}) {
    const inst = assertAuthorityInstance(authority);
    const prepared = preparation(preparationHandle, inst);
    if (prepared.committed) throw records.mismatch('GENESIS_ALREADY_COMMITTED');
    const enrolled = assertEnrollmentCap(enrollment);
    if (![9, 10].includes(enrolled.payload.contractVersion) ||
        (enrolled.payload.contractVersion === 10 && !require('./pilot-care-continuity-contract')
          .isCareContinuityEnrollment(enrolled.payload)) || enrolled.payload.authorityId !== inst.authorityId ||
        enrolled.allocationRecord !== prepared.allocationRecord) throw records.mismatch('GENESIS_ENROLLMENT_BINDING');
    const payload = records.createCataloguePayload({
      authorityId: inst.authorityId, keyId: inst.keyId, terrariumId: enrolled.payload.terrariumId,
      epoch: enrolled.payload.epoch, enrollmentSha256: enrollment.enrollmentSha256,
      allocationCommitmentSha256: enrolled.payload.allocationCommitmentSha256,
      scopeKey: prepared.preferenceGenesis.scopeKey, preferenceVersion: '1', predecessorRecordDigest: null,
      nativeContextEpoch: prepared.preferenceGenesis.nativeContextEpoch,
      request: null, requestDigest: null, allocation: prepared.preferenceGenesis.allocation,
      parentAllocation: prepared.preferenceGenesis.parentAllocation,
      retainedParentAllocation: prepared.preferenceGenesis.retainedParentAllocation,
      history: prepared.preferenceGenesis.history
    });
    const crypto = require('./pilot-component-authority-crypto');
    const signature = crypto.signFramedAttestation({ privateKey: inst.privateKey, domain: records.DOMAIN, payload });
    const envelope = Object.freeze({ payload, signature });
    const digest = crypto.computeAttestationSha256(records.DOMAIN, payload);
    const current = Object.freeze({
      format: records.CURRENT_FORMAT, version: 1, scopeKey: payload.scopeKey,
      preferenceVersion: '1', recordDigest: digest, manifestDigest: payload.history.manifestDigest, publication: null
    });
    insertMeta(inst, `care-preference-version-v1:${payload.scopeKey}:1`, envelope);
    insertMeta(inst, `care-preference-current-v1:${payload.scopeKey}`, current);
    prepared.committed = true;
    return true;
  }

  function pendingRow(inst) {
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(PENDING_KEY);
    if (!row) return null;
    const value = require('./core-artifacts').parseStrict(Buffer.from(row.value, 'utf8'));
    if (records.canonical(value) !== row.value) throw records.mismatch('PENDING_NOT_CANONICAL');
    return { value, text: row.value };
  }

  function insertPending(inst, value) {
    const text = records.canonical(value);
    const result = inst.db.prepare('INSERT INTO authority_meta (key,value) VALUES (?,?)').run(PENDING_KEY, text);
    if (Number(result.changes) !== 1) throw records.mismatch('PENDING_RESERVATION_RACE');
    const row = pendingRow(inst);
    if (!row || row.text !== text) throw records.mismatch('PENDING_RESERVATION_READBACK');
    return { value, text };
  }

  function casPending(inst, previous, next) {
    const nextText = records.canonical(next);
    const result = inst.db.prepare('UPDATE authority_meta SET value=? WHERE key=? AND value=?')
      .run(nextText, PENDING_KEY, previous.text);
    if (Number(result.changes) !== 1) throw records.mismatch('PENDING_CAS');
    const readback = pendingRow(inst);
    if (!readback || readback.text !== nextText) throw records.mismatch('PENDING_CAS_READBACK');
    return { value: next, text: nextText };
  }

  function clearPending(inst, previous) {
    const result = inst.db.prepare('DELETE FROM authority_meta WHERE key=? AND value=?').run(PENDING_KEY, previous.text);
    if (Number(result.changes) !== 1 || pendingRow(inst)) throw records.mismatch('PENDING_CLEAR_CAS');
  }

  function readCurrent(inst, scope) {
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?').get(`care-preference-current-v1:${scope}`);
    if (!row) throw records.mismatch('CURRENT_MISSING');
    const value = require('./core-artifacts').parseStrict(Buffer.from(row.value, 'utf8'));
    if (records.canonical(value) !== row.value) throw records.mismatch('CURRENT_NOT_CANONICAL');
    return records.validateCurrent(value, scope);
  }

  function insertCatalogue(inst, scope, ordinal, envelope) {
    const text = records.canonical(envelope);
    const result = inst.db.prepare('INSERT INTO authority_meta (key,value) VALUES (?,?)')
      .run(`care-preference-version-v1:${scope}:${ordinal}`, text);
    if (Number(result.changes) !== 1) throw records.mismatch('CATALOGUE_INSERT');
    const row = inst.db.prepare('SELECT value FROM authority_meta WHERE key=?')
      .get(`care-preference-version-v1:${scope}:${ordinal}`);
    if (!row || row.value !== text) throw records.mismatch('CATALOGUE_INSERT_READBACK');
  }

  function compareAndUpdateCurrent(inst, previous, next) {
    const oldText = records.canonical(previous);
    const newText = records.canonical(next);
    const result = inst.db.prepare('UPDATE authority_meta SET value=? WHERE key=? AND value=?')
      .run(newText, `care-preference-current-v1:${previous.scopeKey}`, oldText);
    if (Number(result.changes) !== 1) throw records.mismatch('CURRENT_CAS');
    const readback = readCurrent(inst, previous.scopeKey);
    if (records.canonical(readback) !== newText) throw records.mismatch('CURRENT_CAS_READBACK');
  }

  function authForEnrollmentCap(inst, cap, authority = null) {
    let enrolled;
    try { enrolled = assertEnrollmentCap(cap); } catch (_) { enrolled = null; }
    if (enrolled) {
      if (cap.authorityId !== inst.authorityId) throw records.mismatch('AUTHORITY_MISMATCH');
      if (enrolled.session) {
        if (!authority) throw records.mismatch('SESSION_AUTHORITY_REQUIRED');
        assertCurrentComponentSession({ authority, session: enrolled.session });
        const session = assertSessionCap(enrolled.session);
        const sessionState = assertAuthenticatedStateCap(session.state);
        const signed = require('./core-artifacts').parseStrict(
          Buffer.from(sessionState.enrollRow.signed_enrollment_json, 'utf8')
        );
        const sessionAllocation = sessionState.allocationRecord;
        if (sessionState.enrollRow.enrollment_sha256 !== cap.enrollmentSha256 ||
            records.canonical(signed.payload) !== records.canonical(enrolled.payload) ||
            records.canonical(sessionAllocation) !== records.canonical(getPrivateAllocationRecord(cap, inst.authorityId))) {
          throw Object.assign(new Error('Rebound preference owner is not the exact current session enrollment'), {
            code: 'STALE_SESSION_FENCE', reason: 'SESSION_OWNER_MISMATCH'
          });
        }
      } else if (inst.db.prepare('SELECT 1 FROM authority_head WHERE id=1').get() ||
          inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
        throw Object.assign(new Error('Genesis enrollment capability is stale after sealing or session acquisition'), {
          code: 'STALE_SESSION_FENCE', reason: 'GENESIS_OWNER_STALE'
        });
      }
      return {
        enrollment: enrolled.payload, enrollmentSha256: cap.enrollmentSha256,
        enrollmentSignature: enrolled.signature, allocationRecord: getPrivateAllocationRecord(cap, inst.authorityId),
        headPayload: null, mode: 'live'
      };
    }
    const state = assertAuthenticatedStateCap(cap);
    if (cap.authorityId !== inst.authorityId) throw records.mismatch('AUTHORITY_MISMATCH');
    const envelope = require('./core-artifacts').parseStrict(Buffer.from(state.enrollRow.signed_enrollment_json, 'utf8'));
    const headEnvelope = require('./core-artifacts').parseStrict(Buffer.from(state.headRow.signed_head_json, 'utf8'));
    return {
      enrollment: envelope.payload, enrollmentSha256: state.enrollRow.enrollment_sha256,
      enrollmentSignature: envelope.signature, allocationRecord: state.allocationRecord,
      headPayload: headEnvelope.payload, mode: 'sealed'
    };
  }

  function authForBinding(binding) {
    const inst = binding.inst;
    if (binding.enrollment) return authForEnrollmentCap(inst, binding.enrollment, binding.authority);
    const row = inst.db.prepare('SELECT allocation_record_json,signed_enrollment_json,enrollment_sha256 FROM authority_enrollments WHERE terrarium_id=?')
      .get(binding.terrariumId);
    if (!row) throw records.mismatch('ENROLLMENT_MISSING');
    const envelope = require('./core-artifacts').parseStrict(Buffer.from(row.signed_enrollment_json, 'utf8'));
    const allocationRecord = require('./core-artifacts').parseStrict(Buffer.from(row.allocation_record_json, 'utf8'));
    if (records.canonical(allocationRecord) !== records.canonical(binding.sourceAllocationRecord)) {
      throw records.mismatch('BIND_ALLOCATION_MISMATCH');
    }
    return {
      enrollment: envelope.payload, enrollmentSha256: row.enrollment_sha256,
      enrollmentSignature: envelope.signature, allocationRecord, headPayload: null, mode: 'live'
    };
  }

  function resolveAuth(inst, auth, mode = auth.mode || 'live', headPayload = auth.headPayload || null, costs = null) {
    const { resolver, custody } = runtime(inst, costs);
    const result = resolver.resolve({ inst, ...auth, mode, headPayload });
    return { ...result, custody, auth };
  }

  function validatePreferenceAllocation({ authority, enrollmentOrState, allocationRecord }) {
    const inst = assertAuthorityInstance(authority);
    if (allocationRecord?.version !== 2) return true;
    const auth = authForEnrollmentCap(inst, enrollmentOrState, authority);
    if (records.canonical(auth.allocationRecord) !== records.canonical(allocationRecord)) throw records.mismatch('ALLOCATION_CAP_MISMATCH');
    assertNoPending(inst);
    resolveAuth(inst, auth, auth.mode, auth.headPayload);
    return true;
  }

  function assertNoPending(inst) {
    const pending = pendingRow(inst);
    if (pending) throw Object.assign(new Error(`CARE_AUTHORITY: PENDING_UNCERTAIN_APPEND (${pending.value.operationId || 'unknown'})`), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
  }

  function assertAuthenticatedPreferenceFile({ authority, enrollmentOrState, allocationRecord, filePath }) {
    const inst = assertAuthorityInstance(authority);
    if (allocationRecord?.version !== 2) return null;
    const auth = authForEnrollmentCap(inst, enrollmentOrState, authority);
    if (records.canonical(auth.allocationRecord) !== records.canonical(allocationRecord)) throw records.mismatch('ALLOCATION_CAP_MISMATCH');
    assertNoPending(inst);
    const resolved = resolveAuth(inst, auth, auth.mode, auth.headPayload);
    return require('./pilot-care-preference-resolver').authenticatedPreferenceFileResult(resolved, filePath);
  }

  function resolveEnrollment({ authority, enrollment, mode = 'live' } = {}) {
    const inst = assertAuthorityInstance(authority);
    const auth = authForEnrollmentCap(inst, enrollment, authority);
    assertNoPending(inst);
    return resolveAuth(inst, auth, mode, auth.headPayload);
  }

  function assertNoPendingAuthority(authority) {
    const inst = assertAuthorityInstance(authority);
    assertNoPending(inst);
    return true;
  }

  function resolveSigned({ inst, enrollment, enrollmentSha256, enrollmentSignature, allocationRecord,
    headPayload = null, mode = 'live' } = {}) {
    if (!inst || !enrollment || !allocationRecord) throw records.mismatch('AUTHENTICATED_STATE_REQUIRED');
    return resolveAuth(inst, { inst, enrollment, enrollmentSha256, enrollmentSignature, allocationRecord }, mode, headPayload);
  }

  function resolveBound(binding, { mode = 'live', headPayload = null } = {}) {
    if (!binding?.lengthPreferenceEnabled || !binding?.sourceAllocationRecord) throw records.mismatch('PREFERENCE_BINDING_MISSING');
    const auth = authForBinding(binding);
    return resolveAuth(binding.inst, auth, mode, headPayload || auth.headPayload, binding.costs.preference);
  }

  function assertBoundAllocation(binding) {
    if (!binding?.lengthPreferenceEnabled) return true;
    resolveBound(binding, { mode: 'live' });
    return true;
  }

  function assertPreferenceOperationIdAvailable(binding, operationId) {
    if (!binding?.lengthPreferenceEnabled) return true;
    const resolved = resolveBound(binding, { mode: 'live' });
    if (resolved.cataloguePayloads.some(record => record.request?.operationId === operationId)) {
      throw Object.assign(new Error('Operation ID is already owned by a preference version'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }
    return true;
  }

  function readLengthPreferenceSource({ authority, enrollmentOrState, filePath, preparationHandle = null } = {}) {
    return readLengthPreferenceEvidence({ authority, enrollmentOrState, filePath, preparationHandle }).bytes;
  }

  function readLengthPreferenceEvidence({ authority, enrollmentOrState, filePath, preparationHandle = null } = {}) {
    if (preparationHandle) return Object.freeze({
      bytes: readPreparedSource(preparationHandle, filePath), checkpointSha256: null, preferenceVersion: '1'
    });
    const inst = assertAuthorityInstance(authority);
    const auth = authForEnrollmentCap(inst, enrollmentOrState, authority);
    assertNoPending(inst);
    const result = resolveAuth(inst, auth, auth.mode, auth.headPayload);
    if (path.resolve(filePath) !== result.versionRecord.allocation.sourcePath) throw records.mismatch('SOURCE_PATH');
    return Object.freeze({ bytes: Buffer.from(result.bytes),
      checkpointSha256: result.current.publication?.checkpointSha256 || null,
      preferenceVersion: result.current.preferenceVersion });
  }

  function publishPreferenceSuccessor(state, nativeResult) {
    const { inst, binding, protocol, cohort, toVersion, predecessor, preimageBytes, scopeKey, journal } = state;
    assertPendingOwner(state);
    const custody = runtime(inst, binding.costs.preference).custody;
    const successorAnchor = custody.createAnchor({
      scopeKey, version: toVersion,
      sourcePath: predecessor.allocation.sourcePath,
      sourceDev: state.renamed.dev, sourceIno: state.renamed.ino,
      previousAnchor: { ...predecessor.allocation, bytes: preimageBytes },
      expectedSourceParent: predecessor.parentAllocation
    });
    preferenceProcessFaults.trip('after_retained_anchor', {
      preferenceVersion: toVersion, dev: successorAnchor.pair.dev, ino: successorAnchor.pair.ino
    });
    const liveBytes = readStable(predecessor.allocation.sourcePath, {
      dev: state.renamed.dev, ino: state.renamed.ino
    });
    if (!liveBytes.equals(state.preparedBytes)) throw records.mismatch('SUCCESSOR_SOURCE_BYTES');
    const hRecord = custody.retainHistoryVersion({ scopeKey, version: toVersion,
      predecessorDigest: predecessor.history.manifestDigest, bytes: liveBytes });
    if (!hRecord.bytes.equals(liveBytes)) throw records.mismatch('HISTORY_POSTIMAGE');
    const payload = records.createCataloguePayload({
      authorityId: inst.authorityId, keyId: inst.keyId, terrariumId: binding.terrariumId,
      epoch: state.auth.enrollment.epoch, enrollmentSha256: state.auth.enrollmentSha256,
      allocationCommitmentSha256: state.auth.enrollment.allocationCommitmentSha256,
      scopeKey, preferenceVersion: toVersion,
      predecessorRecordDigest: predecessor.recordDigest,
      nativeContextEpoch: state.nativeContextEpoch,
      request: state.request, requestDigest: state.requestDigest, allocation: successorAnchor.pair,
      parentAllocation: successorAnchor.parentAllocation,
      retainedParentAllocation: successorAnchor.retainedParentAllocation,
      history: { manifest: hRecord.manifest, manifestDigest: hRecord.manifestDigest }
    });
    const crypto = require('./pilot-component-authority-crypto');
    const signature = crypto.signFramedAttestation({ privateKey: inst.privateKey, domain: records.DOMAIN, payload });
    const envelope = Object.freeze({ payload, signature });
    const recordDigest = crypto.computeAttestationSha256(records.DOMAIN, payload);
    insertCatalogue(inst, scopeKey, toVersion, envelope);
    transitionPending(state, 'CATALOGUED', { recordDigest });
    preferenceProcessFaults.trip('after_catalogue', { preferenceVersion: toVersion, recordDigest });

    const journaled = journal.publish({
      postimageBytes: liveBytes, postimageHash: sha256Hex(liveBytes),
      preimageBytes, preimageHash: sha256Hex(preimageBytes),
      fromVersion: state.current.preferenceVersion, toVersion
    });
    const checkpoint = custody.writeImmutableCheckpoint({ scopeKey, version: toVersion,
      bytes: journaled.checkpointBytes });
    preferenceProcessFaults.trip('after_checkpoint', { sequence: journaled.publication.sequence,
      digest: journaled.publication.digest, checkpointSha256: checkpoint.sha256,
      preferenceVersion: toVersion, transactionId: state.request.operationId });
    const publication = Object.freeze({ sequence: journaled.publication.sequence,
      digest: journaled.publication.digest, checkpointSha256: checkpoint.sha256 });
    transitionPending(state, 'PUBLISHED', { publication });
    const current = Object.freeze({ format: records.CURRENT_FORMAT, version: 1,
      scopeKey, preferenceVersion: toVersion, recordDigest,
      manifestDigest: hRecord.manifestDigest, publication });
    compareAndUpdateCurrent(inst, state.current, current);
    preferenceProcessFaults.trip('after_current', { preferenceVersion: toVersion, recordDigest });
    transitionPending(state, 'CURRENT_COMMITTED');
    journal.complete(() => assertPendingOwner(state));
    preferenceProcessFaults.trip('after_intent_cleanup', {
      preferenceVersion: toVersion, operationId: state.request.operationId
    });
    clearPending(inst, state.pending);
    state.pending = null;
    return Object.freeze({ status: 'NATIVE_COMMITTED', replayed: false,
      preferred_unit: nativeResult.preferred_unit, context_epoch: nativeResult.context_epoch,
      preferenceVersion: toVersion, recordDigest });
  }

  function assertNoForeignPending(inst, operationState = null) {
    const observed = pendingRow(inst);
    if (!observed) {
      if (operationState) throw records.mismatch('PREFERENCE_PENDING_LOST');
      return null;
    }
    if (operationState && observed.text !== operationState.pending.text) throw records.mismatch('PREFERENCE_PENDING_CHANGED');
    if (!operationState) throw Object.assign(new Error(`CARE_AUTHORITY: PENDING_UNCERTAIN_APPEND (${observed.value.operationId || 'unknown'})`), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    return observed;
  }

  function transitionPending(state, phase, updates = {}) {
    const oldIndex = records.PHASES.indexOf(state.pending.value.phase);
    const newIndex = records.PHASES.indexOf(phase);
    if (newIndex !== oldIndex + 1) throw records.mismatch('PENDING_PHASE_ORDER', `${state.pending.value.phase}->${phase}`);
    const next = { ...state.pending.value, ...updates, phase };
    records.validatePending(next, state.scopeKey);
    state.pending = casPending(state.inst, state.pending, next);
    return state.pending;
  }

  function assertPendingOwner(state) {
    if (preferenceOperations.get(state.cap) !== state) throw records.mismatch('PREFERENCE_OPERATION_NOT_OWNED');
    assertNoForeignPending(state.inst, state);
    state.protocol.assertPreferenceOperationBoundary(state.cap, state.pending.value.phase);
    state.protocol.assertPreferenceOrdinaryHistories(state.cohort, state.cap);
  }

  function assertOwnerPhase(cap) {
    const state = preferenceOperations.get(cap);
    return require('./pilot-care-preference-owner-phase').assertPreferenceOwnerPhase({
      cap, state, records, resolveBound, runtime, sha256Hex, canonicalJson, readStable, policy
    });
  }

  async function replaceLengthPreferenceForCohort(cohort, input, ticket = null) {
    const protocol = careAuthorityProtocol();
    const binding = protocol.preferenceBinding(cohort);
    const request = require('./pilot-file-length-preference').snapshotRequest(input);
    if (!binding.careContinuityEnabled) return replaceLengthPreferenceCore(cohort, request);
    return protocol.withCareContinuityCadence(cohort, ticket, async () => {
      await protocol.assertCareContinuityOperationIdAvailable(cohort, request.operationId, ticket);
      return replaceLengthPreferenceCore(cohort, request, ticket);
    },
      () => protocol.assertPreferenceSourcePair(cohort));
  }

  async function replaceLengthPreferenceCore(cohort, input, ticket = null) {
    const { snapshotRequest, canonicalLengthPreferenceRequestDigest } = require('./pilot-file-length-preference');
    const request = snapshotRequest(input);
    const protocol = careAuthorityProtocol();
    const binding = protocol.preferenceBinding(cohort);
    if (!binding.lengthPreferenceEnabled || !binding.lengthEnabled) throw records.mismatch('PREFERENCE_DISABLED');
    if (request.terrariumId !== binding.terrariumId) throw records.mismatch('REQUEST_TERRARIUM');
    const journal = require('./pilot-file-cohort').consumeLengthPreferenceJournal(cohort);
    if (!journal) throw records.mismatch('PREFERENCE_JOURNAL_MISSING');
    const inst = binding.inst;
    protocol.assertPreferenceSourcePair(cohort);
    protocol.assertPendingBeforeBaseline(cohort);
    const nativeScope = nativeContext(binding.roots, binding.terrariumId);
    require('./pilot-file-length-preference').verifyNativePreferenceScope(binding, request, nativeScope);
    const requestDigest = canonicalLengthPreferenceRequestDigest(request);
    const initial = resolveBound(binding, { mode: 'live' });
    const authenticatedEpoch = initial.preferenceGenesis.nativeContextEpoch;
    const registeredEpoch = binding.fileContext?.registry?.contexts?.[binding.terrariumId];
    if (typeof registeredEpoch !== 'string' || nativeScope.contextEpoch !== registeredEpoch ||
        nativeScope.contextEpoch !== authenticatedEpoch || request.body.context_epoch !== authenticatedEpoch ||
        initial.versionRecord.nativeContextEpoch !== authenticatedEpoch) {
      throw Object.assign(new Error('Native preference context epoch differs from authenticated genesis'), {
        code: 'LENGTH_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
      });
    }
    const latestPayload = initial.cataloguePayloads[initial.cataloguePayloads.length - 1];
    protocol.assertPreferenceOperationIdAvailable(cohort, request.operationId);
    const matchesCurrent = latestPayload.request !== null && latestPayload.requestDigest === requestDigest &&
      canonicalJson(latestPayload.request) === canonicalJson(request);

    if (matchesCurrent) {
      const noOp = await protocol.withPreferenceReadCadence(cohort, async () => {
        protocol.assertPreferenceSourcePair(cohort);
        protocol.assertPreferenceHistories(cohort);
        const read = await require('./pilot-file-length-preference').readOnlyNativeCheck(
          binding, request, protocol, initial.versionRecord.allocation
        );
        protocol.assertPreferenceSourcePair(cohort);
        const checked = resolveBound(binding, { mode: 'live' });
        if (checked.current.recordDigest !== initial.current.recordDigest ||
            checked.current.preferenceVersion !== initial.current.preferenceVersion ||
            canonicalJson(checked.cataloguePayloads.at(-1).request) !== canonicalJson(request) ||
            read.preferred_unit !== request.body.unit || read.context_epoch !== request.body.context_epoch) {
          throw records.mismatch('NOOP_CURRENT_CHANGED');
        }
        return read;
      }, () => protocol.assertPreferenceSourcePair(cohort), ticket);
      const fileTransaction = journal.transactionFor(request.operationId);
      const currentPublication = initial.current.publication;
      if (!fileTransaction || fileTransaction.kind !== 'care_preference_replace' ||
          fileTransaction.path !== journal.relativePath || !currentPublication ||
          fileTransaction.sequence !== currentPublication.sequence || fileTransaction.digest !== currentPublication.digest) {
        throw Object.assign(new Error('Preference NOOP ID is not owned by its current publication'), {
          code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT'
        });
      }
      return Object.freeze({ status: 'TOOLS_NOOP', replayed: true,
        preferred_unit: noOp.preferred_unit, context_epoch: noOp.context_epoch,
        preferenceVersion: initial.current.preferenceVersion });
    }

    if (initial.cataloguePayloads.some(item => item.request?.operationId === request.operationId)) {
      throw Object.assign(new Error('Preference operation ID already belongs to a superseded request'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }
    if (!journal.operationIdAvailable(request.operationId)) {
      throw Object.assign(new Error('Preference operation ID already belongs to a file publication'), {
        code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }

    const toVersion = String(BigInt(initial.current.preferenceVersion) + 1n);
    protocol.assertPreferenceSourcePair(cohort);
    protocol.assertPendingBeforeBaseline(cohort);
    const auth = authForBinding(binding);
    const pendingValue = {
      format: records.PENDING_FORMAT, version: 1, workflow: 'length_preference', scopeKey: initial.scopeKey,
      operationId: request.operationId, request, requestDigest, expectedCurrent: initial.current, toVersion,
      phase: 'RESERVED', prepared: null, recordDigest: null, publication: null
    };
    let cap = null;
    let state = null;
    let operationError = null;
    try {
      preferenceProcessFaults.trip('before_reservation', {
        operationId: request.operationId, currentVersion: initial.current.preferenceVersion
      });
      cap = protocol.issuePreferenceOperation(cohort, request, requestDigest, initial.current, toVersion);
      state = {
        cohort, inst, binding, protocol, cap, request, requestDigest, auth, scopeKey: initial.scopeKey,
        current: initial.current, predecessor: initial.versionRecord, nativeContextEpoch: authenticatedEpoch,
        preimageBytes: Buffer.from(initial.bytes),
        toVersion, journal, pending: null, preparedBytes: null, renamed: null, parentSynced: false
      };
      preferenceOperations.set(cap, state);
      state.pending = insertPending(inst, pendingValue);
      preferenceProcessFaults.trip('after_reservation', {
        operationId: request.operationId, phase: state.pending.value.phase
      });
      const nativeResult = await protocol.withPreferenceCadence(cohort, cap, async (_lockedBinding, pin) => {
        assertPendingOwner(state);
        const duringLock = resolveBound(binding, { mode: 'live' });
        if (duringLock.current.recordDigest !== state.current.recordDigest ||
            duringLock.current.preferenceVersion !== state.current.preferenceVersion) throw records.mismatch('PREFERENCE_PREDECESSOR_CHANGED');
        protocol.assertPreferenceHistories(cohort, cap);
        const lockedNativeScope = nativeContext(binding.roots, binding.terrariumId);
        require('./pilot-file-length-preference').verifyNativePreferenceScope(binding, request, lockedNativeScope);
        if (lockedNativeScope.contextEpoch !== authenticatedEpoch ||
            binding.fileContext?.registry?.contexts?.[binding.terrariumId] !== authenticatedEpoch) {
          throw Object.assign(new Error('Native context epoch changed while acquiring preference cadence'), {
            code: 'LENGTH_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
          });
        }
        const scope = createCareScope({ roots: binding.roots, terrariumId: binding.terrariumId, errorPrefix: 'LENGTH' });
        const nativeIo = require('./pilot-length-preference-native-io').createLengthPreferenceNativeIo({
          sourcePath: state.predecessor.allocation.sourcePath, operation: 'length_preference',
          fsImpl: preferenceProcessFaults.observeNativeFs(fs),
          onMetrics: snapshot => { if (binding.costs.preference) binding.costs.preference.nativeIO = snapshot; }
        });
        const adapter = require('./pilot-length-preference-fs-adapter').createLengthPreferenceFsAdapter({
          sourcePath: state.predecessor.allocation.sourcePath,
          retainedPath: state.predecessor.allocation.retainedPath,
          expectedDev: state.predecessor.allocation.dev, expectedIno: state.predecessor.allocation.ino,
          parentPath: state.predecessor.parentAllocation.path,
          expectedParentDev: state.predecessor.parentAllocation.dev,
          expectedParentIno: state.predecessor.parentAllocation.ino,
          fsImpl: nativeIo.fs,
          assertBoundary: label => assertPendingOwner(state, label),
          onIntent: () => {
            preferenceProcessFaults.trip('before_intent', { operationId: state.request.operationId });
            transitionPending(state, 'INTENT');
            journal.writeIntent({ expectedCurrent: state.current, scopeKey: state.scopeKey, toVersion });
            preferenceProcessFaults.trip('after_intent', { operationId: state.request.operationId });
          },
          onTempCreated: info => {
            transitionPending(state, 'TEMP_CREATED');
            preferenceProcessFaults.trip('after_temp_created', info);
          },
          onPrepared: prepared => {
            const bytes = Buffer.from(prepared.bytes);
            policy.assertNativePreferenceBytes(bytes);
            if (sha256Hex(bytes) !== prepared.sha256) throw records.mismatch('PREPARED_NATIVE_HASH');
            state.preparedBytes = Buffer.from(bytes);
            transitionPending(state, 'PREPARED', { prepared: {
              byteLength: bytes.length, objectHash: sha256Hex(bytes), bytesBase64: bytes.toString('base64')
            } });
            preferenceProcessFaults.trip('after_prepared', {
              byteLength: bytes.length, objectHash: sha256Hex(bytes), phase: state.pending.value.phase
            });
          },
          onTempSynced: () => transitionPending(state, 'TEMP_SYNCED'),
          onRenamed: info => {
            state.renamed = Object.freeze({ dev: info.dev, ino: info.ino, size: info.size, nlink: info.nlink });
            transitionPending(state, 'RENAMED');
          },
          onParentSynced: info => {
            if (!info.readbackVerified || String(info.dev) !== state.renamed?.dev ||
                String(info.ino) !== state.renamed?.ino || info.nlink !== '1') throw records.mismatch('NATIVE_PARENT_SYNC_READBACK');
            state.parentSynced = true;
          },
          onOwnedCleanup: () => assertPendingOwner(state)
        });
        const result = await require('./pilot-file-length-preference').runNativePreference({
          scope, adapter, nativeIo, lockPath: binding.baselineLockPath,
          assertPin: () => protocol.assertCadencePin(binding), request, now: () => new Date(),
          onSetterCall: () => { binding.costs.preference.setterCalls += 1; }
        });
        if (result.context_epoch !== authenticatedEpoch || result.context_epoch !== request.body.context_epoch) {
          throw Object.assign(new Error('Native preference writer returned a context epoch outside signed genesis'), {
            code: 'LENGTH_EPOCH_CONFLICT', reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
          });
        }
        assertPendingOwner(state);
        if (!state.parentSynced || !state.preparedBytes || !state.renamed) throw records.mismatch('NATIVE_DURABLE_PROOF_MISSING');
        const metrics = nativeIo.snapshot();
        if (metrics.writeFileCalls !== 1 || metrics.tempFsyncCount !== 1 || metrics.parentFsyncCount !== 1 ||
            metrics.renameCalls !== 1 || metrics.writeFileBytes !== state.preparedBytes.length) {
          throw records.mismatch('NATIVE_IO_COUNTS');
        }
        const postimage = nativeIo.readSourceBytes();
        if (!postimage.equals(state.preparedBytes)) throw records.mismatch('NATIVE_POSTIMAGE_CHANGED');
        policy.assertNativePreferenceBytes(postimage);
        transitionPending(state, 'NATIVE_DURABLE');
        return publishPreferenceSuccessor(state, result);
      }, () => {
        protocol.assertPreferenceSourcePair(cohort);
        assertNoForeignPending(state.inst, state);
      }, ticket);
      return nativeResult;
    } catch (error) {
      operationError = error;
      throw error;
    } finally {
      if (cap) {
        preferenceOperations.delete(cap);
        try { protocol.releasePreferenceOperation(cap); }
        catch (releaseError) { if (!operationError) throw releaseError; }
      }
    }
  }

  return Object.freeze({
    prepareGenesis, allocationRecordForEnrollment, commitGenesis,
    validatePreferenceAllocation, assertAuthenticatedPreferenceFile,
    resolveEnrollment, assertNoPendingAuthority,
    resolveSigned, assertBoundAllocation, assertPreferenceOperationIdAvailable,
    assertOwnerPhase, readLengthPreferenceSource, readLengthPreferenceEvidence, replaceLengthPreferenceForCohort
  });
}

module.exports = { createComponentAuthorityPreferences };
