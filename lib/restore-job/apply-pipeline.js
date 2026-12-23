'use strict';

const { baselineWriteTerrariumIds } = require('../restore-lifecycle-adapter');
const { isDeepStrictEqual } = require('util');
const { sha256Hex } = require('../archive-helper');
const { isValidRegistryRestoreAuth } = require('../restore-jobs');
const { validateRegistryRestoreBinding, registryPlanSha256, registryRepairSetSha256 } = require('./registry-publication-proof');
const { registryRestoreReceiptSha256, registryRestoreJobMatches, registryMatchesUnchangedPlan } = require('./registry-recovery');
const { isRestoreObservationPath, isLinkedLedger } = require('./conflict-check');
const { isLedger, settlePublishedLedger } = require('./target-review');
const path = require('path');

const { residentCareTerrarium, isCareRestoreValidationError } = require('../resident-care-backup');
const { executeSensorAuthorityDlaRestore } = require('../restore-sensor-authority');
const { checkDatasetSignal } = require('../restore-encrypted-dataset-io');
const {
  canonicalRegistryFromPreparedPlan,
  makeRegistryPlan,
  plannedRegistry,
  applyRegistryPlan,
  registryEntryMatches
} = require('./registry-plan');

const proofFailure = () => Object.assign(new Error('Registry restore recovery evidence requires verification.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
const sortedIntents = intents => [...intents].sort((a, b) => a.terrariumId < b.terrariumId ? -1 : a.terrariumId > b.terrariumId ? 1 : 0);
const hasUnchangedOutcome = state => Object.prototype.hasOwnProperty.call(state, 'unchangedRegistrySha256');
function isUnchangedPlan(plan) {
  return plan.repairIds.every(id => isDeepStrictEqual(plan.expected[id], plan.target[id])) &&
    JSON.stringify(plan.topLevel.default_terrarium) === JSON.stringify(plan.topLevel.target.default_terrarium);
}
function assertUnchangedPlanProof(job, proof) {
  if (!proof.registrySnapshot || !registryMatchesUnchangedPlan(job.registryPlan, proof.registrySnapshot.registry) ||
      proof.pending || proof.receipt || job.registryRestoreState.participant) throw proofFailure();
}
function typedProbe(job, recovery) {
  if (!recovery || typeof recovery.probe !== 'function') throw proofFailure();
  try {
    const proof = recovery.probe();
    if (!registryRestoreJobMatches(proof, job, job.mode)) throw proofFailure();
    return proof;
  } catch (_) { throw proofFailure(); }
}

// Apply the caller-supplied result decorator (if any) to the pipeline's authoritative base
// result. A decorator must return a result object; a non-function decorator is ignored and a
// function that returns a non-object falls back to the base result, so a malformed decorator can
// never erase the published result that later idempotent replays read from `job.result`.
function decorateApplyResult(decorator, job, baseResult) {
  if (typeof decorator !== 'function') return baseResult;
  const decorated = decorator(job, baseResult);
  return decorated && typeof decorated === 'object' ? decorated : baseResult;
}

function hasRestoreEvidence(job) {
  return job.status === 'interrupted' || (Array.isArray(job.filesWritten) && job.filesWritten.length > 0) ||
    Boolean(job.registryChange || job.registryPublication || job.restoredEpochs || job.lifecycleCheckpoint || job.registryPlan ||
      job.dlaCheckpoint || job.dlaPublished || job.recoveryId);
}

function failApplyForJob(job, error, { status, body }, { releaseLockFor, restoreLockState, failJobCleanly, persistJobSafely }) {
  if (!hasRestoreEvidence(job)) {
    try { releaseLockFor(job.id); } catch (_) {
      /* istanbul ignore next -- only a filesystem failure while removing this job's already owner-token-verified lock can reach the in-memory fallback. */
      if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null;
    }
    failJobCleanly(job, error);
    return { retainLock: false, status, body: { ...body, job_id: job.id, live_writes_performed: false } };
  }
  job.status = 'interrupted';
  job.error = error;
  job.recoveryAbortRequired = true;
  persistJobSafely(job, 'recording an interrupted resume failure');
  return { retainLock: true, status, body: { ...body, job_id: job.id } };
}

function interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely }) {
  const diskFull = isRestoreDiskFullError(err);
  job.status = 'interrupted';
  job.error = { code: diskFull ? 'RESTORE_DISK_FULL' : 'RESTORE_APPLY_INTERRUPTED', message: err.message };
  persistJobSafely(job, 'recording an interrupted apply');
  return {
    status: 500,
    body: diskFull
      ? { error: 'Restore apply was interrupted because the disk is full. Resume or abort this job to recover.', code: 'RESTORE_DISK_FULL', job_id: job.id }
      : { error: 'Restore apply was interrupted and must be resumed or aborted.', code: 'RESTORE_APPLY_INTERRUPTED', job_id: job.id }
  };
}

function registryApplyFailure(job, err, { persistJobSafely }) {
  job.status = 'interrupted';
  job.error = { code: err.code, message: err.message };
  persistJobSafely(job, 'recording a post-write registry conflict');
  return {
    ok: false,
    retainLock: true,
    status: err.code === 'REGISTRY_CAS_MISMATCH' ? 409 : 500,
    body: { error: err.message, code: err.code, retryable: true, job_id: job.id, files_written: [...job.filesWritten] }
  };
}

// A live/Python observation append landed after this restore was authorized (its persisted baseline)
// and before the observation lock was acquired. Fail-stop: the concurrent bytes are left intact, no
// further files are written, and — crucially — an ordinary re-POST apply must NOT be allowed to resume,
// because resuming would recompute a fresh baseline that silently absorbs the append. Recovery is an
// explicit abort followed by a fresh preview/apply authorization (gated in the apply route handler).
function observationConflictFailure(job, err, { persistJobSafely }) {
  job.status = 'interrupted';
  job.reapprovalRequired = true;
  job.error = { code: 'RESTORE_CONFLICT', message: err.message };
  persistJobSafely(job, 'recording a restore observation conflict');
  return {
    status: 409,
    body: {
      error: 'Restore stopped: an observation log changed since this restore was previewed. Abort and re-preview before applying again.',
      code: 'RESTORE_CONFLICT',
      job_id: job.id,
      file_conflicts: err.fileConflicts,
      files_written: err.filesWritten
    }
  };
}

async function mergeRestoreJobRegistryForApply(uploadPath, existingRegistry, mode, {
  readBackupManifest, restoreApplyEngine, logger, cameraConfigurationValidation, getRegistryTerrariums, options
}) {
  try {
    const manifest = await readBackupManifest(uploadPath, options);
    const incomingRegistry = await restoreApplyEngine.restoreRegistryFromArchive(uploadPath, manifest, { logger });
    // restoreRegistryFromArchive's contract always returns an array (every internal return path
    // is itself Array.isArray-guarded or the result of .filter()), so the fallback below is
    // defensive-only and unreachable through that engine; kept in case a future engine swap
    // relaxes that guarantee.
    /* istanbul ignore next -- see comment above: unreachable via the current restoreApplyEngine contract */
    const incomingTerrariums = incomingRegistry.terrariums;
    const merged = restoreApplyEngine.mergeRegistryForRestore(existingRegistry, incomingTerrariums, mode, incomingRegistry.default_terrarium);

    const cameraValidation = cameraConfigurationValidation(
      getRegistryTerrariums(existingRegistry),
      getRegistryTerrariums(merged.registry)
    );
    if (cameraValidation) {
      return { ok: false, status: cameraValidation.status, body: cameraValidation.body };
    }
    return { ok: true, merged, incomingTerrariums };
  } catch (err) {
    const code = err.code || 'RESTORE_APPLY_FAILED';
    return { ok: false, status: err.status || 400, body: { error: err.message, code } };
  }
}

function filterRestoreWritesForApply(files, mode, resumedFilePaths) {
  return files.filter(item => {
    if (item.path === 'notes/terrariums.json' || item.action === 'keep') return false;
    const baseline = /^notes\/[^/]+\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/.test(String(item.path).replace(/\\/g, '/'));
    // Linked ledgers are rechecked and directory-synced under the locks, never rewritten.
    if (resumedFilePaths.has(item.path)) return baseline || Boolean(residentCareTerrarium(item.path)) || isLinkedLedger(item.path);
    return baseline || item.action === 'write' || ((mode === 'overwrite' || item.ledger === 'identical') && item.action === 'replace_conflict');
  });
}

function frozenRestoreWrites(preview, paths) {
  if (!Array.isArray(paths) || !isDeepStrictEqual(paths, [...new Set(paths)].sort()) ||
      paths.some(path => typeof path !== 'string')) throw proofFailure();
  return paths.map(path => {
    const matches = preview.files.filter(file => file.path === path);
    if (matches.length !== 1 || path === 'notes/terrariums.json') throw proofFailure();
    return matches[0];
  });
}

async function verifyRestoreCheckpoints({ job, entries, engine, archiveSource, notesDir, legacyPathRewrites, context, assertFence, typed, recoveredWrites }) {
  const paths = new Set(job.filesWritten);
  // An ordinary writer verifies identical ledgers without recording a write.
  // Require the original review digest and compare again under the locks.
  for (const item of recoveredWrites || []) {
    if (paths.has(item.path)) continue;
    const entry = entries[item.path];
    if (!entry || !isLedger(item.path) || item.ledger !== 'identical' || item.action !== 'replace_conflict' ||
        job.targetSnapshots?.[item.path] !== (entry.sha256 ?? sha256Hex(entry.buffer))) throw proofFailure();
    paths.add(item.path);
  }
  for (const manifestPath of paths) {
    if (typed && !job.registryRestoreWritePaths.includes(manifestPath)) throw proofFailure();
    const entry = entries[manifestPath];
    if (!entry || (!Buffer.isBuffer(entry.buffer) && typeof entry.openReadStream !== 'function')) throw proofFailure();
    assertFence();
    const matches = await engine.restoredFileMatches({ buffer: archiveSource, notesDir, manifestPath, legacyPathRewrites,
      ...(Buffer.isBuffer(entry.buffer) ? { preparedBuffer: entry.buffer } : { preparedEntry: entry }),
      runAtomicWrite: context.runAtomicWrite, strictTarget: true,
      allowObservationAppend: typed && isRestoreObservationPath(manifestPath) });
    assertFence();
    if (!matches) {
      if (typed) throw proofFailure();
      throw Object.assign(new Error('A restore checkpoint changed.'), { code: 'RESTORE_CONFLICT',
        fileConflicts: [manifestPath], filesWritten: [...paths] });
    }
    if (job.ledgerCleanup?.[manifestPath] && !isLinkedLedger(manifestPath)) {
      settlePublishedLedger(context.fs, path, entry.targetPath, job.ledgerCleanup[manifestPath]);
    }
  }
}

function initializeRestoreJobApplying(job, mode, preview, persistJobSafely, failApplyForJob) {
  const wasInterrupted = job.status === 'interrupted';
  job.status = 'applying';
  job.mode = mode;
  job.filesWritten = Array.isArray(job.filesWritten) ? job.filesWritten : [];
  if (!job.observationBaselines) {
    job.observationBaselines = {};
    for (const file of preview.files) {
      if (file.observation_baseline !== undefined) job.observationBaselines[file.path] = file.observation_baseline;
    }
  }
  const startPersistenceError = persistJobSafely(job, 'starting apply');
  if (startPersistenceError) {
    job.status = wasInterrupted ? 'interrupted' : 'previewed';
    const body = { error: 'Failed to persist restore apply state before writing files.', code: 'RESTORE_APPLY_FAILED' };
    const failure = failApplyForJob(job, { code: body.code, message: body.error }, { status: 500, body });
    return { ok: false, ...failure };
  }
  return { ok: true };
}

function preparedRestoreEpoch(bytes) {
  let authority;
  try { authority = JSON.parse(bytes.toString('utf8')); } catch (_) { throw proofFailure(); }
  if (!authority || typeof authority !== 'object' || Array.isArray(authority)) throw proofFailure();
  if (!Object.prototype.hasOwnProperty.call(authority, 'context_epoch')) return undefined;
  const epoch = authority.context_epoch;
  if (typeof epoch !== 'string' || !/^[a-f0-9]{64}$/.test(epoch)) throw proofFailure();
  return epoch;
}

function checkpointRestoreApplyPreconditions({
  job, merged, incomingTerrariums, preparedPlan, existingRegistry, getRegistryTerrariums,
  persistJobSafely, interruptedApplyFailure, isRestoreDiskFullError, typed, writes
}) {
  if (!job.registryPlan) {
    const canonical = canonicalRegistryFromPreparedPlan(merged.registry, incomingTerrariums, preparedPlan, getRegistryTerrariums);
    const plan = makeRegistryPlan(existingRegistry, canonical, incomingTerrariums.map(item => item.id), getRegistryTerrariums);
    if (typed) {
      const epochs = {};
      for (const item of incomingTerrariums) {
        const bytes = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`]?.buffer;
        if (!bytes) continue;
        const epoch = preparedRestoreEpoch(bytes);
        if (epoch !== undefined) epochs[item.id] = epoch;
      }
      const writePaths = [...new Set(writes.map(item => item.path))].sort();
      const state = { planSha256: registryPlanSha256(plan) };
      Object.assign(job, { registryPlan: plan, restoredEpochs: epochs,
        registryRestoreWritePaths: writePaths, registryRestoreState: state });
    } else {
      job.registryPlan = plan;
    }
    const planError = persistJobSafely(job, 'checkpointing the canonical registry plan');
    if (planError) throw planError;
  }
  if (typed) {
    if (!job.registryRestoreState || registryPlanSha256(job.registryPlan) !== job.registryRestoreState.planSha256 ||
        !job.restoredEpochs || typeof job.restoredEpochs !== 'object' ||
        !Array.isArray(job.registryRestoreWritePaths) ||
        !isDeepStrictEqual(job.registryRestoreWritePaths, [...new Set(job.registryRestoreWritePaths)].sort()) ||
        job.registryRestoreWritePaths.some(path => typeof path !== 'string')) throw proofFailure();
    for (const item of incomingTerrariums) {
      const bytes = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`]?.buffer;
      if (bytes && preparedRestoreEpoch(bytes) !== job.restoredEpochs[item.id]) throw proofFailure();
    }
  } else {
  const restoredEpochs = Object.fromEntries(incomingTerrariums.map(item => {
    const entry = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`];
    const bytes = entry?.buffer;
    let authority = null;
    try { authority = bytes && JSON.parse(bytes.toString('utf8')); } catch (_) { /* canonical preflight owns JSON validation, not prepared I/O */ }
    return [item.id, authority?.context_epoch ?? job.restoredEpochs?.[item.id]];
  }));
  job.restoredEpochs = restoredEpochs;
  if (Object.values(restoredEpochs).some(epoch => typeof epoch === 'string')) {
    const epochCheckpointError = persistJobSafely(job, 'checkpointing restored lifecycle epochs');
    if (epochCheckpointError) throw epochCheckpointError;
  }
  }
  if (!typed && (merged.created.length || merged.updated.length) && !job.registryChange) {
    job.registryChange = {
      created: merged.created,
      updated: merged.updated,
      registry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums)
    };
    const registryCheckpointError = persistJobSafely(job, 'checkpointing the registry change');
    if (registryCheckpointError) {
      const interrupted = interruptedApplyFailure(job, registryCheckpointError, { isRestoreDiskFullError, persistJobSafely });
      return { ok: false, retainLock: true, ...interrupted };
    }
  }
  return { ok: true };
}

async function publishRestoreJobRegistry({
  job, merged, authorityRestoreEnabled, mutateRegistryDurably, saveRegistry,
  persistJob, cameraConfigurationValidation, getRegistryTerrariums, assertBaselineLocksOwned
}) {
  if (merged.created.length || merged.updated.length) {
    if (typeof mutateRegistryDurably !== 'function') {
      if (authorityRestoreEnabled) throw Object.assign(new Error('Durable registry mutation is unavailable.'), { code: 'RESTORE_APPLY_FAILED' });
      assertBaselineLocksOwned?.();
      saveRegistry(job.registryPlan.targetRegistry);
      job.registryPlan.publication = { completed: true };
      job.registryPublication = { completed: true };
      persistJob(job);
    } else {
      await mutateRegistryDurably((current, confirmed) => {
        assertBaselineLocksOwned?.();
        const plan = confirmed === true ? { ...job.registryPlan, publication: { completed: true } } : job.registryPlan;
        const currentMerged = { registry: applyRegistryPlan(current, plan, getRegistryTerrariums) };
        const validation = cameraConfigurationValidation(getRegistryTerrariums(current), getRegistryTerrariums(currentMerged.registry));
        if (validation) throw Object.assign(new Error(validation.body.error), { code: validation.body.code });
        Object.assign(merged, currentMerged); return currentMerged.registry;
      }, { registryJob: job });
      job.registryPlan.publication = { completed: true };
      job.registryPublication = { completed: true };
      persistJob(job);
    }
  }
}

async function establishTypedRegistryOutcome({ job, merged, context, binding, proof, assertFence, unchanged }) {
  const { registryRestoreRecovery: recovery, getRegistryTerrariums, cameraConfigurationValidation, persistJob } = context;
  const state = job.registryRestoreState;
  const options = { verifyAuthority: recovery.verifyAuthority, assertBeforeCommit: assertFence, sealReceipt: recovery.sealReceipt,
    readCameraPlan: () => typedProbe(job, recovery).job.registryPlan };
  if (unchanged) {
    assertFence();
    proof = typedProbe(job, recovery);
    assertUnchangedPlanProof(job, proof);
    if (!hasUnchangedOutcome(state)) {
      state.unchangedRegistrySha256 = proof.registrySnapshot.sha256;
      persistJob(job);
    }
  } else if (proof.pending) {
    await context.resumeRestoreRegistryPublication(state.participant, { ...options, allowRegistryWrite: proof.registryState === 'preimage' });
  } else if (proof.receipt) {
    if (!isDeepStrictEqual(proof.receipt, state.participant) ||
        !isDeepStrictEqual(recovery.readReceipt(job.id), state.participant) ||
        !recovery.verifyAuthority(state.participant) ||
        typeof context.verifyCompletedRestoreRegistryPublication !== 'function') throw proofFailure();
    await context.verifyCompletedRestoreRegistryPublication(state.participant, {
      verifyAuthority: recovery.verifyAuthority, assertBeforeCommit: assertFence, readCameraPlan: options.readCameraPlan
    });
    assertFence();
    proof = typedProbe(job, recovery);
    if (proof.pending || proof.registryState !== 'target' || !isDeepStrictEqual(proof.receipt, state.participant)) throw proofFailure();
  } else if (!proof.receipt) {
    const stableState = JSON.stringify(state);
    const verifyRecoveryAdmission = () => {
      try {
        assertFence();
        const fresh = typedProbe(job, recovery);
        return !fresh.pending && !fresh.receipt && !fresh.abort && !hasUnchangedOutcome(state) &&
          isDeepStrictEqual(fresh.binding, binding) && JSON.stringify(state) === stableState;
      } catch (_) { return false; }
    };
    await context.mutateRestoreRegistryDurably(current => {
      assertFence();
      const registry = applyRegistryPlan(current, job.registryPlan, getRegistryTerrariums, { allowPublishedTarget: false });
      const validation = cameraConfigurationValidation(getRegistryTerrariums(current), getRegistryTerrariums(registry));
      if (validation) throw Object.assign(new Error(validation.body.error), { code: validation.body.code });
      Object.assign(merged, { registry });
      return registry;
    }, { ...options, verifyRecoveryAdmission, buildParticipant: hashes => {
      const participant = { ...binding, repairSha256: state.repairSha256, ...hashes };
      if (hashes.preimageSha256 === hashes.targetSha256 ||
          (state.participant && !isDeepStrictEqual(state.participant, participant))) throw proofFailure();
      if (!state.participant) { assertFence(); state.participant = participant; persistJob(job); }
      return state.participant;
    } });
  }
  assertFence();
  proof = typedProbe(job, recovery);
  if (unchanged) {
    if (proof.registryState !== 'unchanged') throw proofFailure();
    return { unchangedRegistrySha256: state.unchangedRegistrySha256, repairSha256: state.repairSha256 };
  }
  const receipt = recovery.readReceipt(job.id);
  if (!receipt || !isDeepStrictEqual(receipt, state.participant) || !isDeepStrictEqual(proof.receipt, receipt) ||
      proof.registryState !== 'target' || proof.pending || !recovery.verifyAuthority(receipt)) throw proofFailure();
  assertFence();
  job.registryPlan.publication = { completed: true };
  job.registryPublication = { completed: true };
  persistJob(job);
  return { receiptSha256: registryRestoreReceiptSha256(receipt), repairSha256: state.repairSha256 };
}

async function finishTypedRegistry({ job, merged, context, binding, incomingTerrariums, expectedRegistry, baselineLocksHeld, assertBaselineLocksOwned, proof, unchanged }) {
  const { registryRestoreRecovery: recovery, restoreApplyEngine: engine, getRegistryTerrariums, loadRegistry, persistJob } = context;
  const state = job.registryRestoreState;
  const assertFence = () => { checkDatasetSignal(context.signal); assertBaselineLocksOwned(); };
  const inspect = () => sortedIntents(engine.inspectRegistryRestoreRepairIntents({
    terrariumIds: state.repairIntents.map(item => item.terrariumId), incomingTerrariums, expectedRegistry, registryRestoreBinding: binding
  }));
  const existing = inspect();
  if (existing.some(item => !state.repairIntents.some(original => isDeepStrictEqual(original, item))) ||
      (!state.cleanupAuthorization && !isDeepStrictEqual(existing, state.repairIntents))) throw proofFailure();
  const authorization = await establishTypedRegistryOutcome({ job, merged, context, binding, proof, assertFence, unchanged });
  assertFence();
  const verify = (id, digest, actualBinding, phase) => {
    assertFence();
    const fresh = typedProbe(job, recovery);
    return (phase === 'mark' || phase === 'finalize') &&
      isDeepStrictEqual(binding, actualBinding) &&
      state.repairIntents.some(item => item.terrariumId === id && item.intentSha256 === digest) &&
      (unchanged
        ? fresh.registryState === 'unchanged' && !fresh.pending && !fresh.receipt &&
          fresh.registrySnapshot.sha256 === authorization.unchangedRegistrySha256
        : fresh.registryState === 'target' && !fresh.pending && !!fresh.receipt &&
          registryRestoreReceiptSha256(fresh.receipt) === authorization.receiptSha256 && recovery.verifyAuthority(fresh.receipt)) &&
      (phase !== 'finalize' || isDeepStrictEqual(state.cleanupAuthorization, authorization));
  };
  const remaining = inspect();
  if (remaining.some(item => !state.repairIntents.some(original => isDeepStrictEqual(original, item))) ||
      (!state.cleanupAuthorization && !isDeepStrictEqual(remaining, state.repairIntents))) throw proofFailure();
  const ids = remaining.map(item => item.terrariumId);
  await engine.markRestorePublicationCompleted({ terrariumIds: ids, incomingTerrariums, expectedRegistry,
    lockHeld: baselineLocksHeld, assertBaselineLocksOwned, verifyRegistryRestoreReceipt: verify });
  assertFence();
  if (!state.cleanupAuthorization) {
    state.cleanupAuthorization = authorization;
    persistJob(job);
  }
  await engine.finalizeRestoreLifecycle({ terrariumIds: state.repairIntents.map(item => item.terrariumId), restoredEpochs: job.restoredEpochs, incomingTerrariums,
    lockHeld: baselineLocksHeld, registryPlan: job.registryPlan, expectedRegistry, assertBaselineLocksOwned,
    verifyRegistryRestoreReceipt: verify, registryRestoreCleanup: { binding, repairIntents: state.repairIntents },
    verifyRegistry: (id, target) => registryEntryMatches(loadRegistry({ raw: true, strict: true }), id, target, getRegistryTerrariums) });
  assertFence();
  if (inspect().length) throw proofFailure();
  assertFence();
  state.cleanupCompleted = true;
  persistJob(job);
}

function handleRestoreApplyError(job, err, {
  logger, persistJobSafely, observationConflictFailure, registryApplyFailure,
  interruptedApplyFailure, isRestoreDiskFullError
}) {
  if (err?.code === 'RESTORE_HARD_LINK_REQUIRED') {
    const interrupted = interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely });
    return { ok: false, retainLock: true, status: interrupted.status, body: { ...interrupted.body, code: err.code,
      error: 'Restoring new logs requires storage with hard link support. Earlier files may already be restored.' } };
  }
  if (err?.code === 'RESTORE_REGISTRY_PROOF_REQUIRED') {
    const message = 'Registry restore recovery evidence requires verification.';
    job.status = 'interrupted'; job.error = { code: err.code, message };
    persistJobSafely(job, 'recording a registry restore proof failure');
    return { ok: false, retainLock: true, status: 409, body: { error: message, code: err.code, job_id: job.id } };
  }
  if (err?.code === 'SMART_PLUG_SYNC_RESTORE_BLOCKED') {
    const message = 'Stop smart plug synchronization before restoring this terrarium.';
    job.status = 'interrupted';
    job.error = { code: err.code, message };
    persistJobSafely(job, 'recording a smart plug restore fence');
    return { ok: false, retainLock: true, status: 409, body: { error: message, code: err.code, job_id: job.id, files_written: [...job.filesWritten] } };
  }
  if (isCareRestoreValidationError(err)) {
    job.status = 'interrupted'; job.error = { code: err.code, message: err.message };
    persistJobSafely(job, 'recording a care restore conflict');
    return { ok: false, retainLock: true, status: 409, body: { error: err.message, code: err.code, files_written: [...job.filesWritten] } };
  }
  if (err && err.code === 'RESTORE_CONFLICT') {
    logger.error('[backup/restore/jobs] Restore apply hit an observation conflict:', err.message);
    return { ok: false, retainLock: true, ...observationConflictFailure(job, err, { persistJobSafely }) };
  }
  if (err && (err.code === 'REGISTRY_CAS_MISMATCH' || err.code === 'REGISTRY_PUBLICATION_PENDING')) {
    return registryApplyFailure(job, err, { persistJobSafely });
  }
  const interrupted = interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely });
  logger.error('[backup/restore/jobs] Restore apply interrupted:', err.message);
  return { ok: false, retainLock: true, ...interrupted };
}

async function writeRestoreJobFilesForApply({
  job, mode, preview, incomingTerrariums, merged, existingRegistry, legacyPathRewrites,
  resumedFilePaths, absentBaselinePaths, comparisonEntries, context
}) {
  const {
    persistJob, persistJobSafely, failApplyForJob, restoreJobPaths, restoreStagingDir, restoreApplyEngine,
    authorityRestoreEnabled, nowFn, installationTimezone, notesDir, getRegistryTerrariums,
    cameraConfigurationValidation, mutateRegistryDurably, saveRegistry, loadRegistry, logger,
    isRestoreDiskFullError, beforeMutation, recoveryPort, sensorAuthorityArchiveEnabled, limits,
    fs, Database
  } = context;

  // The same ZIP with different correction rules can produce different
  // checkpoint bytes. Bind the rules without persisting host paths.
  const rewriteDigest = sha256Hex(Buffer.from(JSON.stringify(legacyPathRewrites || [])));
  if (job.status === 'interrupted' && job.rewriteDigest && job.rewriteDigest !== rewriteDigest) {
    return { ok: false, retainLock: true, status: 409, body: { code: 'RESTORE_CONFLICT', job_id: job.id,
      error: 'Resume requires the original path corrections.' } };
  }
  job.rewriteDigest = rewriteDigest;
  const initResult = initializeRestoreJobApplying(job, mode, preview, persistJobSafely, failApplyForJob);
  if (!initResult.ok) return initResult;

  const { uploadPath } = restoreJobPaths(restoreStagingDir, job.id);
  const archiveSource = context.archiveSource || uploadPath;
  const restoreAudit = restoreApplyEngine.createRestoreAudit(incomingTerrariums);
  const writes = filterRestoreWritesForApply(preview.files, mode, resumedFilePaths);
  const checkpoints = new Set(job.filesWritten);
  let writeResult;
  let preparing = true;
  try {
    const manifest = preview.manifest || job.selectivePlan?.manifest;
    const dlaRequired = manifest && manifest.sensor_authority !== null && manifest.sensor_authority !== undefined;
    const typed = Boolean(dlaRequired && Object.prototype.hasOwnProperty.call(job, 'registryRestoreAuth'));
    if (!dlaRequired && Object.prototype.hasOwnProperty.call(job, 'registryRestoreAuth')) throw proofFailure();
    if (typed) {
      if (!isValidRegistryRestoreAuth(job.registryRestoreAuth) || job.registryRestoreAuth.mode !== mode ||
          typeof context.mutateRestoreRegistryDurably !== 'function' ||
          typeof context.resumeRestoreRegistryPublication !== 'function') throw proofFailure();
      typedProbe(job, context.registryRestoreRecovery);
    }
    checkDatasetSignal(context.signal);
    if (authorityRestoreEnabled && !job.migrationInstant) {
      job.migrationInstant = new Date(nowFn()).toISOString();
      job.installationTimezone = installationTimezone || 'Etc/UTC';
      const contextError = persistJobSafely(job, 'freezing restore migration context');
      if (contextError) {
        const body = { error: 'Failed to persist restore migration context.', code: 'RESTORE_APPLY_FAILED' };
        return { ok: false, ...failApplyForJob(job, { code: body.code, message: body.error }, { status: 500, body }) };
      }
    }
    const planned = typed && job.registryPlan ? frozenRestoreWrites(preview, job.registryRestoreWritePaths)
      : comparisonEntries || !checkpoints.size ? writes : [...new Set([...writes, ...preview.files.filter(file => checkpoints.has(file.path))])];
    // A pending Markdown file needs the same JSON input here and in Resume's
    // comparison plan. Never enroll a retained file in the write/checkpoint set.
    const kept = preview.files.filter(item => item.action === 'keep' && item.path.endsWith('/enclosure_baseline.json'));
    const companions = new Set(planned.filter(item => item.path.endsWith('/enclosure_baseline.txt'))
      .map(item => item.path.replace(/\.txt$/, '.json')));
    const preparationWrites = authorityRestoreEnabled
      ? [...planned, ...kept.filter(item => companions.has(item.path) && !planned.includes(item))] : planned;
    const preparedPlan = await restoreApplyEngine.preflightRestoreFiles({
      buffer: archiveSource,
      notesDir,
      writes: preparationWrites,
      legacyPathRewrites,
      incomingTerrariums,
      requireBaselineFor: authorityRestoreEnabled ? new Set(merged.created) : undefined,
      migrationInstant: job.migrationInstant,
      installationTimezone: job.installationTimezone || installationTimezone,
      preparedStore: context.preparedStore,
      // Typed resumes prepare the frozen set (including checkpointed day
      // logs). The typed proof checks permitted appends under the lock.
      verifiedCheckpoints: checkpoints
    });
    preparing = false;
    const verifiedEntries = comparisonEntries && !typed ? comparisonEntries : preparedPlan.entries;

    const checkpointResult = checkpointRestoreApplyPreconditions({
      job, merged, incomingTerrariums, preparedPlan, existingRegistry, getRegistryTerrariums,
      persistJobSafely, interruptedApplyFailure, isRestoreDiskFullError, typed, writes
    });
    if (!checkpointResult.ok) return checkpointResult;

    let binding, unchanged = false;
    if (typed) {
      if (writes.some(item => !job.registryRestoreWritePaths.includes(item.path))) throw proofFailure();
      binding = validateRegistryRestoreBinding({ jobId: job.id, archiveSha256: job.sha256, mode,
        lockToken: job.registryRestoreAuth.lockToken, planSha256: job.registryRestoreState.planSha256 });
      const plan = job.registryPlan;
      unchanged = isUnchangedPlan(plan);
      const proof = typedProbe(job, context.registryRestoreRecovery);
      if (unchanged) assertUnchangedPlanProof(job, proof);
    }
    const orderingError = () => Object.assign(new Error('Ordered DLA restore is unavailable.'), { code: 'RESTORE_DLA_ORDERING_REQUIRED' });
    let dlaStarted = false, dlaComplete = false, ordinaryComplete = false;
    const publishDla = dlaRequired ? async () => {
      if (dlaStarted) throw orderingError();
      dlaStarted = true;
      checkDatasetSignal(context.signal);
      const result = await executeSensorAuthorityDlaRestore({
        manifest, uploadPath: archiveSource, job,
        options: { sensorAuthorityArchiveEnabled, recoveryPort, confirmationSha256: job.sha256, archiveSha256: job.sha256 },
        limits, persistJobSafely, fsImpl: fs, Database, nowFn
      });
      checkDatasetSignal(context.signal);
      if (result?.executed !== true) throw orderingError();
      dlaComplete = true;
    } : undefined;
    const lockOptions = { terrariumIds: incomingTerrariums.map(item => item.id), baselineWriteIds: baselineWriteTerrariumIds(preparationWrites), incomingTerrariums, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums), ...(typed ? { registryRestoreBinding: binding } : { registryJob: job }) };
    const callback = async ({ baselineLocksHeld, assertBaselineLocksOwned }) => {
      const assertFence = () => { checkDatasetSignal(context.signal); assertBaselineLocksOwned?.(); context.assertRestoreLock?.(); };
      checkDatasetSignal(context.signal);
      if (dlaRequired && !dlaComplete) throw orderingError();
      assertFence();
      beforeMutation?.();
      const recovered = !typed && context.confirmOrdinaryRegistryPublication?.(job) === true;
      await verifyRestoreCheckpoints({ job, entries: verifiedEntries, engine: restoreApplyEngine, archiveSource, notesDir,
        legacyPathRewrites, context, assertFence, typed, recoveredWrites: recovered ? writes : null });
      restoreApplyEngine.validateCarePreimages({ notesDir, writes, careFileSnapshots: job.careFileSnapshots,
        baselineLocksHeld, resumedPaths: new Set(job.filesWritten), preparedPlan });
      await restoreApplyEngine.validateCarePlan({ notesDir, writes, preparedPlan });
      assertFence();
      const proof = typed ? typedProbe(job, context.registryRestoreRecovery) : null;
      if (unchanged) assertUnchangedPlanProof(job, proof);
      const published = Boolean(proof && (proof.pending || proof.receipt));
      const publicationStarted = recovered || published || Boolean(typed && (job.registryRestoreState.participant || hasUnchangedOutcome(job.registryRestoreState)));
      if (typed && publicationStarted && !isDeepStrictEqual([...checkpoints].sort(), job.registryRestoreWritePaths)) throw proofFailure();
      if (typed && !job.registryRestoreState.repairIntents) {
        if (published || job.filesWritten.length) throw proofFailure();
        const prepared = await restoreApplyEngine.prepareRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs, incomingTerrariums, preparedPlan, registryPlan: job.registryPlan, expectedRegistry: lockOptions.expectedRegistry, lockHeld: baselineLocksHeld, assertBaselineLocksOwned, registryRestoreBinding: binding });
        assertFence();
        if (!Array.isArray(prepared?.repairIntents)) throw proofFailure();
        const intents = sortedIntents(prepared.repairIntents);
        const eligible = job.registryPlan.repairIds.filter(id => job.restoredEpochs[id] && job.registryPlan.target[id]?.role !== 'reference').sort();
        if (!isDeepStrictEqual(intents.map(item => item.terrariumId), eligible)) throw proofFailure();
        job.registryRestoreState.repairIntents = intents;
        job.registryRestoreState.repairSha256 = registryRepairSetSha256(intents);
        persistJob(job);
      } else if (!typed && !recovered) {
        await restoreApplyEngine.prepareRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs, incomingTerrariums, preparedPlan, registryPlan: job.registryPlan, expectedRegistry: lockOptions.expectedRegistry, lockHeld: baselineLocksHeld, assertBaselineLocksOwned });
      }
      if (typed) {
        const state = job.registryRestoreState;
        const actual = sortedIntents(restoreApplyEngine.inspectRegistryRestoreRepairIntents({
          terrariumIds: incomingTerrariums.map(item => item.id), incomingTerrariums,
          expectedRegistry: lockOptions.expectedRegistry, registryRestoreBinding: binding
        }));
        if (registryRepairSetSha256(state.repairIntents) !== state.repairSha256 ||
            actual.some(item => !state.repairIntents.some(expected => isDeepStrictEqual(expected, item))) ||
            (!state.cleanupAuthorization && !isDeepStrictEqual(actual, state.repairIntents))) throw proofFailure();
        if (!job.registryChange) {
          assertFence();
          job.registryChange = { created: merged.created, updated: merged.updated,
            registry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums) };
          persistJob(job);
        }
      }
      assertBaselineLocksOwned?.();
      if (!publicationStarted) writeResult = await restoreApplyEngine.writeRestoreFiles({
        buffer: archiveSource, notesDir, writes, legacyPathRewrites, audit: restoreAudit,
        keptBaselinePaths: new Set(kept.map(item => item.path)),
        observationBaselines: job.observationBaselines, baselineJsonSnapshots: job.baselineJsonSnapshots,
        // Offline recovery creates a fresh installation without a browser review. Its plan
        // authorizes absence only. Never derive permission to replace an existing file here.
        targetSnapshots: job.targetSnapshots ?? Object.fromEntries(writes
          .filter(file => file.action === 'write' && file.path.endsWith('/enclosure_baseline.txt'))
          .map(file => [file.path, null])),
        careFileSnapshots: job.careFileSnapshots,
        resumedBaselinePaths: resumedFilePaths, absentBaselinePaths,
        checkpointedBaselinePaths: new Set(job.filesWritten), preparedPlan, baselineLocksHeld, signal: context.signal,
        runAtomicWrite: context.runAtomicWrite, assertBaselineLocksOwned: assertFence, ...(typed ? { observationWritesFirst: true } : {}),
        ledgerCleanup: job.ledgerCleanup,
        onFileWritten: (manifestPath, retainedSibling) => {
          if (retainedSibling) (job.ledgerCleanup ??= {})[manifestPath] = retainedSibling;
          job.filesWritten.push(manifestPath);
          const fileCheckpointError = persistJobSafely(job, 'checkpointing a restored file');
          if (fileCheckpointError) throw fileCheckpointError;
          assertFence();
        }
      });
      else writeResult = { filesWritten: [], legacyPathCorrections: [] };
      // Reconstruct the earlier receipt from verified archive entries. A
      // later observation append must never inflate this restore's counts.
      const priorCorrections = [];
      for (const name of checkpoints) {
        if (writeResult.filesWritten.includes(name)) continue;
        const entry = verifiedEntries[name];
        // Typed publication also attests existing identical logs. Compare the
        // frozen preimage with the prepared bytes, never a later live append.
        if (typed && isLedger(name) && job.targetSnapshots?.[name] === (entry.sha256 ?? sha256Hex(entry.buffer))) continue;
        restoreApplyEngine.recordRestoreAuditFile(restoreAudit, name, isRestoreObservationPath(name) ? entry.buffer : undefined);
        priorCorrections.push(...(entry.corrections || []));
      }
      writeResult.legacyPathCorrections = priorCorrections.concat(writeResult.legacyPathCorrections);
      delete job.ledgerCleanup;
      assertFence();
      if (typed && job.registryRestoreWritePaths.some(path => !job.filesWritten.includes(path))) throw proofFailure();
      checkDatasetSignal(context.signal);
      assertBaselineLocksOwned?.();
      if (!publicationStarted) await restoreApplyEngine.applyRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs, incomingTerrariums, context: { job_id: job.id, mode }, lockHeld: baselineLocksHeld, assertBaselineLocksOwned });
      checkDatasetSignal(context.signal);
      assertBaselineLocksOwned?.();
      if (typed) {
        await finishTypedRegistry({ job, merged, context, binding, incomingTerrariums, expectedRegistry: lockOptions.expectedRegistry,
          baselineLocksHeld, assertBaselineLocksOwned, proof: typedProbe(job, context.registryRestoreRecovery), unchanged });
        assertFence();
      } else {
      await publishRestoreJobRegistry({
        job, merged, authorityRestoreEnabled, mutateRegistryDurably, saveRegistry,
        persistJob, cameraConfigurationValidation, getRegistryTerrariums, assertBaselineLocksOwned
      });
      assertBaselineLocksOwned?.();
      await restoreApplyEngine.markRestorePublicationCompleted({ terrariumIds: incomingTerrariums.map(item => item.id), incomingTerrariums, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums), lockHeld: baselineLocksHeld, assertBaselineLocksOwned });
      checkDatasetSignal(context.signal);
      assertBaselineLocksOwned?.();
      await restoreApplyEngine.finalizeRestoreLifecycle({
        terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs,
        incomingTerrariums, lockHeld: baselineLocksHeld, registryPlan: job.registryPlan, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums), assertBaselineLocksOwned,
        verifyRegistry: (id, target) => {
          return registryEntryMatches(loadRegistry({ raw: true }), id, target, getRegistryTerrariums);
        }
      });
      }
      assertFence();
      ordinaryComplete = true;
    };
    if (typeof restoreApplyEngine.withOrderedRestoreApplyLocks === 'function') {
      await restoreApplyEngine.withOrderedRestoreApplyLocks({ ...lockOptions, signal: context.signal }, callback, publishDla);
    } else {
      if (dlaRequired) throw orderingError();
      checkDatasetSignal(context.signal);
      await restoreApplyEngine.withRestoreLocks(lockOptions, callback);
    }
    if (dlaRequired && (!dlaComplete || !ordinaryComplete)) throw orderingError();
  } catch (err) {
    if (preparing && err?.code === 'RESTORE_CONFLICT' && !hasRestoreEvidence(job)) {
      const body = { code: err.code, error: err.message, file_conflicts: err.fileConflicts };
      return { ok: false, ...failApplyForJob(job, { code: err.code, message: err.message }, { status: 409, body }) };
    }
    return handleRestoreApplyError(job, err, {
      logger, persistJobSafely, observationConflictFailure, registryApplyFailure,
      interruptedApplyFailure, isRestoreDiskFullError
    });
  }

  return { ok: true, restoreAudit, writeResult };
}

async function performRestoreJobApply(req, res, job, mode, context) {
  const {
    restoreLegacyPathRewritesFromRequest, failApplyForJob, verifyRestoreJobUploadForApply,
    buildRestoreJobConflictCheck, mergeRestoreJobRegistryForApply, writeRestoreJobFilesForApply,
    releaseLockFor, failJobCleanly, persistJobSafely, interruptedApplyFailure, restoreApplyEngine,
    nowFn, conflictContext, mergeContext
  } = context;

  let legacyPathRewrites;
  try {
    legacyPathRewrites = restoreLegacyPathRewritesFromRequest(req);
  } catch (err) {
    const body = { error: 'Legacy path rewrites must be valid JSON.', code: 'RESTORE_LEGACY_PATH_REWRITES_INVALID' };
    const failure = failApplyForJob(job, { code: body.code, message: err.message }, { status: 400, body });
    return res.status(failure.status).json(failure.body);
  }
  const uploadCheck = await verifyRestoreJobUploadForApply(job);
  /* istanbul ignore if -- failure requires the staged upload to change between the route's immediately preceding hash and this defense-in-depth recheck. */
  if (!uploadCheck.ok) {
    const failure = failApplyForJob(job, { code: uploadCheck.body.code, message: uploadCheck.body.error }, { status: uploadCheck.status, body: uploadCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { uploadPath } = uploadCheck;
  const archiveSource = context.archiveSource || uploadPath;

  const conflictCheck = await buildRestoreJobConflictCheck(archiveSource, mode, job, legacyPathRewrites,
    { ...conflictContext, registryRestoreRecovery: context.registryRestoreRecovery });
  if (!conflictCheck.ok) {
    if (job.status === 'interrupted') {
      job.error = { code: conflictCheck.body.code, message: conflictCheck.body.error };
      persistJobSafely(job, 'recording an interrupted apply conflict');
      return res.status(conflictCheck.status).json(conflictCheck.body);
    }
    const failure = failApplyForJob(job, { code: conflictCheck.body.code, message: conflictCheck.body.error }, { status: conflictCheck.status, body: conflictCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { existingRegistry, preview, resumedFilePaths, absentBaselinePaths } = conflictCheck;

  const mergeCheck = await mergeRestoreJobRegistryForApply(archiveSource, existingRegistry, mode, mergeContext);
  if (!mergeCheck.ok) {
    const failure = failApplyForJob(job, { code: mergeCheck.body.code, message: mergeCheck.body.error }, { status: mergeCheck.status, body: mergeCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { merged, incomingTerrariums } = mergeCheck;
  const writeCheck = await writeRestoreJobFilesForApply({
    job, mode, preview, incomingTerrariums, merged, existingRegistry, legacyPathRewrites,
    resumedFilePaths, absentBaselinePaths, comparisonEntries: conflictCheck.comparisonEntries, context
  });
  if (!writeCheck.ok) {
    if (!writeCheck.retainLock) {
      releaseLockFor(job.id);
      failJobCleanly(job, { code: writeCheck.body.code, message: writeCheck.body.error });
    }
    return res.status(writeCheck.status).json(writeCheck.body);
  }
  const { restoreAudit, writeResult } = writeCheck;
  const registryChange = job.registryChange || { created: merged.created, updated: merged.updated };

  const baseResult = {
    success: true,
    job_id: job.id,
    mode,
    terrariums_created: registryChange.created,
    terrariums_updated: registryChange.updated,
    files_written: [...new Set([...job.filesWritten, ...writeResult.filesWritten])],
    legacy_path_corrections: writeResult.legacyPathCorrections,
    restore_audit: restoreApplyEngine.finalizeRestoreAudit(restoreAudit),
    preview,
    ...(job.sensorAuthorityResult ? { sensor_authority: job.sensorAuthorityResult } : {})
  };
  // Scope-controlled decorator hook: the route layer supplies the caller-specific metadata shape
  // (e.g. selective v2 archive_scope/selection/omissions) for the SAME authoritative result. This
  // runs BEFORE the single terminal applied-state persist below, so there is never a second
  // post-publication record write and no res.json monkeypatch is needed. A malformed decorator
  // that returns a non-object falls back to the pipeline's own base result so replay never breaks.
  const result = decorateApplyResult(context.decorateAppliedResult, job, baseResult);
  job.status = 'applied';
  job.appliedAt = nowFn();
  job.result = result;
  job.error = null;
  const completionPersistenceError = persistJobSafely(job, 'recording completed apply');
  if (completionPersistenceError) {
    // Preserve the frozen v1 completion-checkpoint recovery policy. The selective v2 decorator
    // must not change legacy jobs merely because both scopes use this same apply engine.
    if (!job.selectivePlan) {
      const interrupted = interruptedApplyFailure(job, completionPersistenceError);
      return res.status(interrupted.status).json(interrupted.body);
    }
    // Files and registry are already published and the in-memory job is terminal-applied: a
    // failed bookkeeping write must never be relabeled interrupted/failed and lose the replay.
    // Keep the lock until the terminal record is durable. The non-enumerable flag is process-local:
    // a restart still sees the lock plus the last applying record and uses normal interrupted resume.
    Object.defineProperty(job, 'completionPersistPending', { value: true, writable: true, configurable: true, enumerable: false });
    return res.status(200).json({
      ...result,
      persistence_warning: {
        code: 'RESTORE_APPLY_PERSIST_FAILED'
      }
    });
  }
  releaseLockFor(job.id);
  return res.json(result);
}

module.exports = {
  decorateApplyResult,
  failApplyForJob,
  interruptedApplyFailure,
  mergeRestoreJobRegistryForApply,
  writeRestoreJobFilesForApply,
  performRestoreJobApply
};
