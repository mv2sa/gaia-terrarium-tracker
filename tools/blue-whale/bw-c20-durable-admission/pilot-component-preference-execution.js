'use strict';

// Private authority execution for length and weight preference replacement.
// Extracted from authority preferences root to maintain cohesive boundaries and <= 800 line limit.

const fs = require('fs');
const path = require('path');
const records = require('./pilot-care-preference-records');
const {
  snapshotRequest: snapshotWeightRequest,
  canonicalWeightPreferenceRequestDigest,
  runNativeWeightPreference,
  readOnlyNativeWeightCheck,
  verifyNativeWeightPreferenceScope
} = require('./pilot-file-weight-preference');
const {
  snapshotRequest: snapshotLengthRequest,
  canonicalLengthPreferenceRequestDigest,
  runNativePreference: runNativeLengthPreference,
  verifyNativePreferenceScope: verifyNativeLengthPreferenceScope
} = require('./pilot-file-length-preference');
const { createWeightPreferenceFsAdapter } = require('./pilot-weight-preference-fs-adapter');
const { createLengthPreferenceFsAdapter } = require('./pilot-length-preference-fs-adapter');
const { assertNativeWeightPreferenceBytes } = require('./pilot-weight-preference-policy');
const lengthPolicy = require('./pilot-length-preference-policy');
const { sha256Hex } = require('./pilot-component-cut');
const { canonicalJson } = require('./db-projection');
const preferenceProcessFaults = require('./pilot-length-preference-process-faults');

function assertWeightPreparedDelta(preimageBytes, postimageBytes, request) {
  let before;
  let after;
  try {
    before = JSON.parse(preimageBytes.toString('utf8'));
    after = JSON.parse(postimageBytes.toString('utf8'));
  } catch (_) {
    throw records.mismatch('WEIGHT_PREPARED_JSON');
  }
  assertNativeWeightPreferenceBytes(preimageBytes);
  assertNativeWeightPreferenceBytes(postimageBytes);
  if (!before.residents || !after.residents || typeof before.residents !== 'object' || typeof after.residents !== 'object') {
    throw records.mismatch('WEIGHT_PREPARED_RESIDENTS');
  }
  const residentId = request.residentId;
  const beforeRow = before.residents[residentId];
  const expectedRow = { ...(beforeRow || {}), unit: request.body.unit };
  const expectedAfter = { ...before, residents: { ...before.residents, [residentId]: expectedRow } };
  if (canonicalJson(expectedAfter) !== canonicalJson(after)) {
    throw records.mismatch('WEIGHT_PREPARED_DELTA');
  }
}

function publishPreferenceSuccessor(state, nativeResult, deps, family) {
  if (family !== 'length' && family !== 'weight-unit') throw records.mismatch('PREFERENCE_FAMILY_MISMATCH');
  const isWeight = family === 'weight-unit';
  const { inst, binding, toVersion, predecessor, preimageBytes, scopeKey, journal } = state;
  const { custody, transitionPending, clearPending, assertPendingOwner } = deps;
  const insertCatalogue = isWeight ? deps.insertWeightCatalogue : deps.insertCatalogue;
  const updateCurrent = isWeight ? deps.compareAndUpdateWeightCurrent : deps.compareAndUpdateCurrent;
  const domain = isWeight ? records.WEIGHT_DOMAIN : records.DOMAIN;

  assertPendingOwner(state);
  const successorAnchor = custody.createAnchor({
    scopeKey,
    version: toVersion,
    sourcePath: predecessor.allocation.sourcePath,
    sourceDev: state.renamed.dev,
    sourceIno: state.renamed.ino,
    previousAnchor: { ...predecessor.allocation, bytes: preimageBytes },
    expectedSourceParent: predecessor.parentAllocation
  });
  preferenceProcessFaults.trip('after_retained_anchor', {
    preferenceVersion: toVersion,
    dev: successorAnchor.pair.dev,
    ino: successorAnchor.pair.ino
  });

  const liveBytes = deps.readStable(predecessor.allocation.sourcePath, {
    dev: state.renamed.dev,
    ino: state.renamed.ino
  });
  if (!liveBytes.equals(state.preparedBytes)) throw records.mismatch('SUCCESSOR_SOURCE_BYTES');

  const hRecord = custody.retainHistoryVersion({
    scopeKey,
    version: toVersion,
    predecessorDigest: predecessor.history.manifestDigest,
    bytes: liveBytes
  });
  if (!hRecord.bytes.equals(liveBytes)) throw records.mismatch('HISTORY_POSTIMAGE');

  const createPayload = isWeight ? records.createWeightCataloguePayload : records.createCataloguePayload;
  const payload = createPayload({
    authorityId: inst.authorityId,
    keyId: inst.keyId,
    terrariumId: binding.terrariumId,
    epoch: state.auth.enrollment.epoch,
    enrollmentSha256: state.auth.enrollmentSha256,
    allocationCommitmentSha256: state.auth.enrollment.allocationCommitmentSha256,
    scopeKey,
    preferenceVersion: toVersion,
    predecessorRecordDigest: predecessor.recordDigest,
    nativeContextEpoch: state.nativeContextEpoch,
    request: state.request,
    requestDigest: state.requestDigest,
    allocation: successorAnchor.pair,
    parentAllocation: successorAnchor.parentAllocation,
    retainedParentAllocation: successorAnchor.retainedParentAllocation,
    history: { manifest: hRecord.manifest, manifestDigest: hRecord.manifestDigest }
  });

  const crypto = require('./pilot-component-authority-crypto');
  const signature = crypto.signFramedAttestation({ privateKey: inst.privateKey, domain, payload });
  const envelope = Object.freeze({ payload, signature });
  const recordDigest = crypto.computeAttestationSha256(domain, payload);

  insertCatalogue(inst, scopeKey, toVersion, envelope);
  transitionPending(state, 'CATALOGUED', { recordDigest });
  preferenceProcessFaults.trip('after_catalogue', { preferenceVersion: toVersion, recordDigest });

  const journaled = journal.publish({
    postimageBytes: liveBytes,
    postimageHash: sha256Hex(liveBytes),
    preimageBytes,
    preimageHash: sha256Hex(preimageBytes),
    fromVersion: state.current.preferenceVersion,
    toVersion
  });
  if (isWeight) preferenceProcessFaults.trip('after_publication', {
    sequence: journaled.publication.sequence, digest: journaled.publication.digest,
    preferenceVersion: toVersion, transactionId: state.request.operationId
  });

  const checkpoint = custody.writeImmutableCheckpoint({
    scopeKey,
    version: toVersion,
    bytes: journaled.checkpointBytes
  });
  preferenceProcessFaults.trip('after_checkpoint', {
    sequence: journaled.publication.sequence,
    digest: journaled.publication.digest,
    checkpointSha256: checkpoint.sha256,
    preferenceVersion: toVersion,
    transactionId: state.request.operationId
  });

  const publication = Object.freeze({
    sequence: journaled.publication.sequence,
    digest: journaled.publication.digest,
    checkpointSha256: checkpoint.sha256
  });
  transitionPending(state, 'PUBLISHED', { publication });

  const current = Object.freeze({
    format: isWeight ? records.WEIGHT_CURRENT_FORMAT : records.CURRENT_FORMAT,
    version: 1,
    scopeKey,
    preferenceVersion: toVersion,
    recordDigest,
    manifestDigest: hRecord.manifestDigest,
    publication
  });
  updateCurrent(inst, state.current, current);
  preferenceProcessFaults.trip('after_current', { preferenceVersion: toVersion, recordDigest });
  transitionPending(state, 'CURRENT_COMMITTED');

  journal.complete(() => assertPendingOwner(state));
  preferenceProcessFaults.trip('after_intent_cleanup', {
    preferenceVersion: toVersion,
    operationId: state.request.operationId
  });

  deps.clearPending(inst, state.pending);
  state.pending = null;

  return Object.freeze({
    status: 'NATIVE_COMMITTED',
    replayed: false,
    preferred_unit: nativeResult.preferred_unit,
    context_epoch: nativeResult.context_epoch,
    preferenceVersion: toVersion,
    recordDigest
  });
}

async function replaceWeightPreferenceCore({ cohort, input, ticket = null, binding, protocol, deps } = {}) {
  const request = snapshotWeightRequest(input);
  if (!binding.weightPreferenceEnabled) throw records.mismatch('PREFERENCE_DISABLED');
  if (request.terrariumId !== binding.terrariumId) throw records.mismatch('REQUEST_TERRARIUM');
  const unownedIntents = require('./pilot-file-journal')
    .listPreparedIntents(path.join(binding.journalRoot, 'intents'));
  if (unownedIntents.length) {
    throw Object.assign(new Error('Pending weight preference or unrelated intent blocks v11 admission'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
  }

  const journal = require('./pilot-file-cohort').consumeWeightPreferenceJournal(cohort);
  if (!journal) throw records.mismatch('PREFERENCE_JOURNAL_MISSING');

  const inst = binding.inst;
  protocol.assertPreferenceSourcePair(cohort);
  protocol.assertPendingBeforeBaseline(cohort);

  const nativeScope = deps.nativeContext(binding.roots, binding.terrariumId, 'WEIGHT');
  verifyNativeWeightPreferenceScope(binding, request, nativeScope);

  const requestDigest = canonicalWeightPreferenceRequestDigest(request);
  const initial = deps.resolveBound(binding, { mode: 'live' });
  const authenticatedEpoch = initial.preferenceGenesis.nativeContextEpoch;

  if (request.body.context_epoch !== authenticatedEpoch ||
      initial.versionRecord.nativeContextEpoch !== authenticatedEpoch) {
    throw Object.assign(new Error('Native preference context epoch differs from authenticated genesis'), {
      code: 'WEIGHT_EPOCH_CONFLICT',
      reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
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
      const read = await readOnlyNativeWeightCheck(binding, request, protocol, initial.versionRecord.allocation);
      protocol.assertPreferenceSourcePair(cohort);
      const checked = deps.resolveBound(binding, { mode: 'live' });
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
    if (!fileTransaction || fileTransaction.kind !== 'care_weight_unit_preference_replace' ||
        fileTransaction.path !== journal.relativePath || !currentPublication ||
        fileTransaction.sequence !== currentPublication.sequence || fileTransaction.digest !== currentPublication.digest) {
      throw Object.assign(new Error('Preference NOOP ID is not owned by its current publication'), {
        code: 'CARE_AUTHORITY_REFUSED',
        reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }

    return Object.freeze({
      status: 'TOOLS_NOOP',
      replayed: true,
      preferred_unit: noOp.preferred_unit,
      context_epoch: noOp.context_epoch,
      preferenceVersion: initial.current.preferenceVersion
    });
  }

  if (initial.cataloguePayloads.some(item => item.request?.operationId === request.operationId)) {
    throw Object.assign(new Error('Preference operation ID already belongs to a superseded request'), {
      code: 'CARE_AUTHORITY_REFUSED',
      reason: 'CARE_OPERATION_ID_CONFLICT'
    });
  }
  if (!journal.operationIdAvailable(request.operationId)) {
    throw Object.assign(new Error('Preference operation ID already belongs to a file publication'), {
      code: 'CARE_AUTHORITY_REFUSED',
      reason: 'CARE_OPERATION_ID_CONFLICT'
    });
  }

  const toVersion = String(BigInt(initial.current.preferenceVersion) + 1n);
  protocol.assertPreferenceSourcePair(cohort);
  protocol.assertPendingBeforeBaseline(cohort);

  const auth = deps.authForBinding(binding);
  const pendingValue = {
    format: records.WEIGHT_PENDING_FORMAT,
    version: 1,
    workflow: 'weight_unit_preference',
    scopeKey: initial.scopeKey,
    operationId: request.operationId,
    request,
    requestDigest,
    expectedCurrent: initial.current,
    toVersion,
    phase: 'RESERVED',
    prepared: null,
    recordDigest: null,
    publication: null
  };

  let cap = null;
  let state = null;
  let operationError = null;

  try {
    preferenceProcessFaults.trip('before_reservation', {
      operationId: request.operationId,
      currentVersion: initial.current.preferenceVersion
    });
    cap = protocol.issuePreferenceOperation(cohort, request, requestDigest, initial.current, toVersion);
    state = {
      cohort,
      inst,
      binding,
      protocol,
      cap,
      request,
      requestDigest,
      auth,
      scopeKey: initial.scopeKey,
      current: initial.current,
      predecessor: initial.versionRecord,
      nativeContextEpoch: authenticatedEpoch,
      preimageBytes: Buffer.from(initial.bytes),
      toVersion,
      journal,
      pending: null,
      preparedBytes: null,
      renamed: null,
      parentSynced: false
    };

    deps.preferenceOperations.set(cap, state);
    state.pending = deps.insertPending(inst, pendingValue);
    preferenceProcessFaults.trip('after_reservation', {
      operationId: request.operationId,
      phase: state.pending.value.phase
    });

    const nativeResult = await protocol.withPreferenceCadence(cohort, cap, async (_lockedBinding, pin) => {
      deps.assertPendingOwner(state);
      const duringLock = deps.resolveBound(binding, { mode: 'live' });
      if (duringLock.current.recordDigest !== state.current.recordDigest ||
          duringLock.current.preferenceVersion !== state.current.preferenceVersion) {
        throw records.mismatch('PREFERENCE_PREDECESSOR_CHANGED');
      }
      protocol.assertPreferenceHistories(cohort, cap);
      const lockedNativeScope = deps.nativeContext(binding.roots, binding.terrariumId, 'WEIGHT');
      verifyNativeWeightPreferenceScope(binding, request, lockedNativeScope);

      const scope = require('./pilot-component-bootstrap-care').createCareScope({
        roots: binding.roots,
        terrariumId: binding.terrariumId,
        errorPrefix: 'WEIGHT'
      });
      const nativeIo = require('./pilot-length-preference-native-io').createLengthPreferenceNativeIo({
        sourcePath: state.predecessor.allocation.sourcePath,
        operation: 'weight_unit_preference',
        fsImpl: preferenceProcessFaults.observeNativeFs(fs),
        onMetrics: snapshot => {
          if (binding.costs?.preference) binding.costs.preference.nativeIO = snapshot;
        }
      });
      const adapter = createWeightPreferenceFsAdapter({
        sourcePath: state.predecessor.allocation.sourcePath,
        retainedPath: state.predecessor.allocation.retainedPath,
        expectedDev: state.predecessor.allocation.dev,
        expectedIno: state.predecessor.allocation.ino,
        parentPath: state.predecessor.parentAllocation.path,
        expectedParentDev: state.predecessor.parentAllocation.dev,
        expectedParentIno: state.predecessor.parentAllocation.ino,
        fsImpl: nativeIo.fs,
        assertBoundary: label => deps.assertPendingOwner(state, label),
        onIntent: () => {
          preferenceProcessFaults.trip('before_intent', { operationId: state.request.operationId });
          deps.transitionPending(state, 'INTENT');
          journal.writeIntent({ expectedCurrent: state.current, scopeKey: state.scopeKey, toVersion });
          preferenceProcessFaults.trip('after_intent', { operationId: state.request.operationId });
        },
        onTempCreated: info => {
          deps.transitionPending(state, 'TEMP_CREATED');
          preferenceProcessFaults.trip('after_temp_created', info);
        },
        onPrepared: prepared => {
          const bytes = Buffer.from(prepared.bytes);
          assertWeightPreparedDelta(state.preimageBytes, bytes, request);
          if (sha256Hex(bytes) !== prepared.sha256) throw records.mismatch('PREPARED_NATIVE_HASH');
          state.preparedBytes = Buffer.from(bytes);
          deps.transitionPending(state, 'PREPARED', {
            prepared: {
              byteLength: bytes.length,
              objectHash: sha256Hex(bytes),
              bytesBase64: bytes.toString('base64')
            }
          });
          preferenceProcessFaults.trip('after_prepared', {
            byteLength: bytes.length,
            objectHash: sha256Hex(bytes),
            phase: state.pending.value.phase
          });
        },
        onTempSynced: () => deps.transitionPending(state, 'TEMP_SYNCED'),
        onRenamed: info => {
          state.renamed = Object.freeze({ dev: info.dev, ino: info.ino, size: info.size, nlink: info.nlink });
          deps.transitionPending(state, 'RENAMED');
        },
        onParentSynced: info => {
          if (!info.readbackVerified || String(info.dev) !== state.renamed?.dev ||
              String(info.ino) !== state.renamed?.ino || info.nlink !== '1') {
            throw records.mismatch('NATIVE_PARENT_SYNC_READBACK');
          }
          state.parentSynced = true;
        },
        onOwnedCleanup: () => deps.assertPendingOwner(state)
      });

      const result = await runNativeWeightPreference({
        scope,
        adapter,
        nativeIo,
        lockPath: binding.baselineLockPath,
        assertPin: () => protocol.assertCadencePin(binding),
        request,
        now: () => new Date(),
        onSetterCall: () => {
          if (binding.costs?.preference) binding.costs.preference.setterCalls += 1;
        }
      });

      if (result.context_epoch !== authenticatedEpoch || result.context_epoch !== request.body.context_epoch) {
        throw Object.assign(new Error('Native preference writer returned a context epoch outside signed genesis'), {
          code: 'WEIGHT_EPOCH_CONFLICT',
          reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
        });
      }

      deps.assertPendingOwner(state);
      if (!state.parentSynced || !state.preparedBytes || !state.renamed) {
        throw records.mismatch('NATIVE_DURABLE_PROOF_MISSING');
      }

      const metrics = nativeIo.snapshot();
      if (metrics.writeFileCalls !== 1 || metrics.tempFsyncCount !== 1 || metrics.parentFsyncCount !== 1 ||
          metrics.renameCalls !== 1 || metrics.writeFileBytes !== state.preparedBytes.length) {
        throw records.mismatch('NATIVE_IO_COUNTS');
      }

      const postimage = nativeIo.readSourceBytes();
      if (!postimage.equals(state.preparedBytes)) throw records.mismatch('NATIVE_POSTIMAGE_CHANGED');
      assertNativeWeightPreferenceBytes(postimage);

      deps.transitionPending(state, 'NATIVE_DURABLE');
      const custody = deps.runtime(inst, binding.costs?.preference || null, 'weight-unit').custody;
      return publishPreferenceSuccessor(state, result, { ...deps, custody }, 'weight-unit');
    }, () => {
      protocol.assertPreferenceSourcePair(cohort);
      deps.assertNoForeignPending(state.inst, state);
    }, ticket);

    return nativeResult;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    if (cap) {
      deps.preferenceOperations.delete(cap);
      try { protocol.releasePreferenceOperation(cap); }
      catch (releaseError) { if (!operationError) throw releaseError; }
    }
  }
}

async function replaceLengthPreferenceCore({ cohort, input, ticket = null, binding, protocol, deps } = {}) {
  const request = snapshotLengthRequest(input);
  if (!binding.lengthPreferenceEnabled || !binding.lengthEnabled) throw records.mismatch('PREFERENCE_DISABLED');
  if (request.terrariumId !== binding.terrariumId) throw records.mismatch('REQUEST_TERRARIUM');

  const journal = require('./pilot-file-cohort').consumeLengthPreferenceJournal(cohort);
  if (!journal) throw records.mismatch('PREFERENCE_JOURNAL_MISSING');

  const inst = binding.inst;
  protocol.assertPreferenceSourcePair(cohort);
  protocol.assertPendingBeforeBaseline(cohort);

  const nativeScope = deps.nativeContext(binding.roots, binding.terrariumId, 'LENGTH');
  verifyNativeLengthPreferenceScope(binding, request, nativeScope);

  const requestDigest = canonicalLengthPreferenceRequestDigest(request);
  const initial = deps.resolveBound(binding, { mode: 'live' });
  const authenticatedEpoch = initial.preferenceGenesis.nativeContextEpoch;
  const registeredEpoch = binding.fileContext?.registry?.contexts?.[binding.terrariumId];

  if (typeof registeredEpoch !== 'string' || nativeScope.contextEpoch !== registeredEpoch ||
      nativeScope.contextEpoch !== authenticatedEpoch || request.body.context_epoch !== authenticatedEpoch ||
      initial.versionRecord.nativeContextEpoch !== authenticatedEpoch) {
    throw Object.assign(new Error('Native preference context epoch differs from authenticated genesis'), {
      code: 'LENGTH_EPOCH_CONFLICT',
      reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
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
      const read = await deps.readOnlyNativeLengthCheck(
        binding, request, protocol, initial.versionRecord.allocation
      );
      protocol.assertPreferenceSourcePair(cohort);
      const checked = deps.resolveBound(binding, { mode: 'live' });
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
        code: 'CARE_AUTHORITY_REFUSED',
        reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }

    return Object.freeze({
      status: 'TOOLS_NOOP',
      replayed: true,
      preferred_unit: noOp.preferred_unit,
      context_epoch: noOp.context_epoch,
      preferenceVersion: initial.current.preferenceVersion
    });
  }

  if (initial.cataloguePayloads.some(item => item.request?.operationId === request.operationId)) {
    throw Object.assign(new Error('Preference operation ID already belongs to a superseded request'), {
      code: 'CARE_AUTHORITY_REFUSED',
      reason: 'CARE_OPERATION_ID_CONFLICT'
    });
  }
  if (!journal.operationIdAvailable(request.operationId)) {
    throw Object.assign(new Error('Preference operation ID already belongs to a file publication'), {
      code: 'CARE_AUTHORITY_REFUSED',
      reason: 'CARE_OPERATION_ID_CONFLICT'
    });
  }

  const toVersion = String(BigInt(initial.current.preferenceVersion) + 1n);
  protocol.assertPreferenceSourcePair(cohort);
  protocol.assertPendingBeforeBaseline(cohort);

  const auth = deps.authForBinding(binding);
  const pendingValue = {
    format: records.PENDING_FORMAT,
    version: 1,
    workflow: 'length_preference',
    scopeKey: initial.scopeKey,
    operationId: request.operationId,
    request,
    requestDigest,
    expectedCurrent: initial.current,
    toVersion,
    phase: 'RESERVED',
    prepared: null,
    recordDigest: null,
    publication: null
  };

  let cap = null;
  let state = null;
  let operationError = null;

  try {
    preferenceProcessFaults.trip('before_reservation', {
      operationId: request.operationId,
      currentVersion: initial.current.preferenceVersion
    });
    cap = protocol.issuePreferenceOperation(cohort, request, requestDigest, initial.current, toVersion);
    state = {
      cohort,
      inst,
      binding,
      protocol,
      cap,
      request,
      requestDigest,
      auth,
      scopeKey: initial.scopeKey,
      current: initial.current,
      predecessor: initial.versionRecord,
      nativeContextEpoch: authenticatedEpoch,
      preimageBytes: Buffer.from(initial.bytes),
      toVersion,
      journal,
      pending: null,
      preparedBytes: null,
      renamed: null,
      parentSynced: false
    };

    deps.preferenceOperations.set(cap, state);
    state.pending = deps.insertPending(inst, pendingValue);
    preferenceProcessFaults.trip('after_reservation', {
      operationId: request.operationId,
      phase: state.pending.value.phase
    });

    const nativeResult = await protocol.withPreferenceCadence(cohort, cap, async (_lockedBinding, pin) => {
      deps.assertPendingOwner(state);
      const duringLock = deps.resolveBound(binding, { mode: 'live' });
      if (duringLock.current.recordDigest !== state.current.recordDigest ||
          duringLock.current.preferenceVersion !== state.current.preferenceVersion) {
        throw records.mismatch('PREFERENCE_PREDECESSOR_CHANGED');
      }
      protocol.assertPreferenceHistories(cohort, cap);
      const lockedNativeScope = deps.nativeContext(binding.roots, binding.terrariumId, 'LENGTH');
      verifyNativeLengthPreferenceScope(binding, request, lockedNativeScope);

      if (lockedNativeScope.contextEpoch !== authenticatedEpoch ||
          binding.fileContext?.registry?.contexts?.[binding.terrariumId] !== authenticatedEpoch) {
        throw Object.assign(new Error('Native context epoch changed while acquiring preference cadence'), {
          code: 'LENGTH_EPOCH_CONFLICT',
          reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
        });
      }

      const scope = require('./pilot-component-bootstrap-care').createCareScope({
        roots: binding.roots,
        terrariumId: binding.terrariumId,
        errorPrefix: 'LENGTH'
      });
      const nativeIo = require('./pilot-length-preference-native-io').createLengthPreferenceNativeIo({
        sourcePath: state.predecessor.allocation.sourcePath,
        operation: 'length_preference',
        fsImpl: preferenceProcessFaults.observeNativeFs(fs),
        onMetrics: snapshot => {
          if (binding.costs?.preference) binding.costs.preference.nativeIO = snapshot;
        }
      });
      const adapter = createLengthPreferenceFsAdapter({
        sourcePath: state.predecessor.allocation.sourcePath,
        retainedPath: state.predecessor.allocation.retainedPath,
        expectedDev: state.predecessor.allocation.dev,
        expectedIno: state.predecessor.allocation.ino,
        parentPath: state.predecessor.parentAllocation.path,
        expectedParentDev: state.predecessor.parentAllocation.dev,
        expectedParentIno: state.predecessor.parentAllocation.ino,
        fsImpl: nativeIo.fs,
        assertBoundary: label => deps.assertPendingOwner(state, label),
        onIntent: () => {
          preferenceProcessFaults.trip('before_intent', { operationId: state.request.operationId });
          deps.transitionPending(state, 'INTENT');
          journal.writeIntent({ expectedCurrent: state.current, scopeKey: state.scopeKey, toVersion });
          preferenceProcessFaults.trip('after_intent', { operationId: state.request.operationId });
        },
        onTempCreated: info => {
          deps.transitionPending(state, 'TEMP_CREATED');
          preferenceProcessFaults.trip('after_temp_created', info);
        },
        onPrepared: prepared => {
          const bytes = Buffer.from(prepared.bytes);
          lengthPolicy.assertNativePreferenceBytes(bytes);
          if (sha256Hex(bytes) !== prepared.sha256) throw records.mismatch('PREPARED_NATIVE_HASH');
          state.preparedBytes = Buffer.from(bytes);
          deps.transitionPending(state, 'PREPARED', {
            prepared: {
              byteLength: bytes.length,
              objectHash: sha256Hex(bytes),
              bytesBase64: bytes.toString('base64')
            }
          });
          preferenceProcessFaults.trip('after_prepared', {
            byteLength: bytes.length,
            objectHash: sha256Hex(bytes),
            phase: state.pending.value.phase
          });
        },
        onTempSynced: () => deps.transitionPending(state, 'TEMP_SYNCED'),
        onRenamed: info => {
          state.renamed = Object.freeze({ dev: info.dev, ino: info.ino, size: info.size, nlink: info.nlink });
          deps.transitionPending(state, 'RENAMED');
        },
        onParentSynced: info => {
          if (!info.readbackVerified || String(info.dev) !== state.renamed?.dev ||
              String(info.ino) !== state.renamed?.ino || info.nlink !== '1') {
            throw records.mismatch('NATIVE_PARENT_SYNC_READBACK');
          }
          state.parentSynced = true;
        },
        onOwnedCleanup: () => deps.assertPendingOwner(state)
      });

      const result = await runNativeLengthPreference({
        scope,
        adapter,
        nativeIo,
        lockPath: binding.baselineLockPath,
        assertPin: () => protocol.assertCadencePin(binding),
        request,
        now: () => new Date(),
        onSetterCall: () => {
          if (binding.costs?.preference) binding.costs.preference.setterCalls += 1;
        }
      });

      if (result.context_epoch !== authenticatedEpoch || result.context_epoch !== request.body.context_epoch) {
        throw Object.assign(new Error('Native preference writer returned a context epoch outside signed genesis'), {
          code: 'LENGTH_EPOCH_CONFLICT',
          reason: 'NATIVE_CONTEXT_EPOCH_MISMATCH'
        });
      }

      deps.assertPendingOwner(state);
      if (!state.parentSynced || !state.preparedBytes || !state.renamed) {
        throw records.mismatch('NATIVE_DURABLE_PROOF_MISSING');
      }

      const metrics = nativeIo.snapshot();
      if (metrics.writeFileCalls !== 1 || metrics.tempFsyncCount !== 1 || metrics.parentFsyncCount !== 1 ||
          metrics.renameCalls !== 1 || metrics.writeFileBytes !== state.preparedBytes.length) {
        throw records.mismatch('NATIVE_IO_COUNTS');
      }

      const postimage = nativeIo.readSourceBytes();
      if (!postimage.equals(state.preparedBytes)) throw records.mismatch('NATIVE_POSTIMAGE_CHANGED');
      lengthPolicy.assertNativePreferenceBytes(postimage);

      deps.transitionPending(state, 'NATIVE_DURABLE');
      const custody = deps.runtime(inst, binding.costs?.preference || null, 'length').custody;
      return publishPreferenceSuccessor(state, result, { ...deps, custody }, 'length');
    }, () => {
      protocol.assertPreferenceSourcePair(cohort);
      deps.assertNoForeignPending(state.inst, state);
    }, ticket);

    return nativeResult;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    if (cap) {
      deps.preferenceOperations.delete(cap);
      try { protocol.releasePreferenceOperation(cap); }
      catch (releaseError) { if (!operationError) throw releaseError; }
    }
  }
}

module.exports = {
  assertWeightPreparedDelta,
  replaceWeightPreferenceCore,
  publishPreferenceSuccessor,
  replaceLengthPreferenceCore
};
