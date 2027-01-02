'use strict';

const fs = require('fs');
const { pinStaging } = require('./staging');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { restoreJobPaths, restoreLockPath, isValidRegistryPlan, isValidRegistryRestoreAuth } = require('../restore-jobs');
const { validateRestoreParticipant } = require('../registry-publication');
const { applyRegistryPlan } = require('./registry-plan');
const { validateRegistryRestoreBinding, registryPlanSha256, registryRepairSetSha256, createRegistryRestoreReceiptStore } = require('./registry-publication-proof');

const keys = ['jobId', 'archiveSha256', 'mode', 'lockToken', 'planSha256', 'repairSha256', 'preimageSha256', 'targetSha256'];
const jobProofKeys = ['id', 'sha256', 'mode', 'registryRestoreAuth', 'registryPlan', 'registryRestoreState',
  'restoredEpochs', 'registryRestoreWritePaths', 'filesWritten', 'dlaCheckpoint', 'dlaPublished', 'recoveryId',
  'sensorAuthorityResult', 'registryChange', 'registryPublication', 'lifecycleCheckpoint',
  'registryRestoreAbort', 'baselineJsonSnapshots'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const missing = Symbol('missing');
const fail = () => Object.assign(new Error('Registry restore proof is invalid or unavailable.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const sameParticipant = (a, b) => keys.every(key => a?.[key] === b?.[key]);
const outside = (a, b) => { const r = path.relative(a, b); return r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r); };

function registryRestoreReceiptSha256(participant) {
  validateRestoreParticipant(participant);
  const ordered = Object.fromEntries(keys.map(key => [key, participant[key]]));
  return crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

function persisted(value) {
  return JSON.parse(JSON.stringify(value));
}

function registryMatchesUnchangedPlan(plan, registry) {
  try {
    if (!plan || !Array.isArray(plan.repairIds) || !plan.expected || !plan.target ||
        !registry || typeof registry !== 'object' || Array.isArray(registry) || !Array.isArray(registry.terrariums)) return false;
    const ids = plan.repairIds;
    if (ids.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) ||
        new Set(ids).size !== ids.length ||
        !isDeepStrictEqual(Object.keys(plan.expected).sort(), [...ids].sort()) ||
        !isDeepStrictEqual(Object.keys(plan.target).sort(), [...ids].sort())) return false;
    const entries = registry.terrariums;
    if (entries.some(item => !item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string') ||
        new Set(entries.map(item => item.id)).size !== entries.length) return false;
    const same = (a, b) => isDeepStrictEqual(persisted(a), persisted(b));
    for (const id of ids) {
      const before = plan.expected[id], after = plan.target[id];
      if ([before, after].some(item => item !== null &&
          (!item || typeof item !== 'object' || Array.isArray(item) || item.id !== id)) ||
          !same(before, after) || !same(before, entries.find(item => item.id === id) || null)) return false;
    }
    const descriptor = value => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.exists !== 'boolean' ||
          Object.keys(value).some(key => key !== 'exists' && key !== 'value')) throw fail();
      if (value.exists) {
        if (!own(value, 'value') || value.value === undefined) throw fail();
        return { exists: true, value: value.value };
      }
      if (own(value, 'value') && value.value !== undefined) throw fail();
      return { exists: false };
    };
    const oldDefault = descriptor(plan.topLevel?.default_terrarium);
    const targetDefault = descriptor(plan.topLevel?.target?.default_terrarium);
    const actualDefault = own(registry, 'default_terrarium')
      ? { exists: true, value: registry.default_terrarium } : { exists: false };
    return same(oldDefault, targetDefault) && same(oldDefault, actualDefault);
  } catch (_) { return false; }
}

function hasCompletedDla(job) {
  const checkpoint = job.dlaCheckpoint, summary = job.sensorAuthorityResult;
  return job.dlaPublished === true && typeof job.recoveryId === 'string' && /^[a-f0-9]{32}$/.test(job.recoveryId) &&
    checkpoint && checkpoint.phase === 'published' && checkpoint.recoveryId === job.recoveryId &&
    typeof checkpoint.dlaRoot === 'string' && hash.test(checkpoint.dlaRoot) && Number.isFinite(checkpoint.publishedAt) &&
    checkpoint.counts && typeof checkpoint.counts === 'object' && !Array.isArray(checkpoint.counts) &&
    summary && summary.status === 'dormant' && summary.recovery_id === job.recoveryId &&
    summary.dla_root === checkpoint.dlaRoot && isDeepStrictEqual(summary.counts, checkpoint.counts);
}

function hasCompleteWriteRoster(job) {
  const paths = job.registryRestoreWritePaths, written = job.filesWritten;
  return Array.isArray(paths) && paths.every(item => typeof item === 'string' && item.length > 0) &&
    isDeepStrictEqual(paths, [...new Set(paths)].sort()) && Array.isArray(written) &&
    written.every(item => typeof item === 'string' && item.length > 0) && paths.every(item => written.includes(item));
}

function unchangedPlanIsConsistent(plan) {
  try {
    if (!plan.repairIds.every(id => isDeepStrictEqual(plan.expected[id], plan.target[id]))) return false;
    const normalize = descriptor => {
      if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor) ||
          Object.keys(descriptor).some(key => key !== 'exists' && key !== 'value') ||
          typeof descriptor.exists !== 'boolean') throw fail();
      if (descriptor.exists) {
        if (!own(descriptor, 'value') || descriptor.value === undefined) throw fail();
        return { exists: true, value: descriptor.value };
      }
      if (own(descriptor, 'value') && descriptor.value !== undefined) throw fail();
      return { exists: false };
    };
    return isDeepStrictEqual(normalize(plan.topLevel.default_terrarium), normalize(plan.topLevel.target.default_terrarium));
  } catch (_) { return false; }
}

function registryRestoreJobMatches(proof, job, mode) {
  try {
    const durable = proof?.job;
    if (!durable || !job || typeof durable !== 'object' || Array.isArray(durable) ||
        typeof job !== 'object' || Array.isArray(job) || !uuid.test(durable.id || '') ||
        proof.jobId !== durable.id || !hash.test(durable.sha256 || '') ||
        !isValidRegistryRestoreAuth(durable.registryRestoreAuth) ||
        proof.lockToken !== durable.registryRestoreAuth.lockToken ||
        !['additive', 'overwrite'].includes(mode) || durable.mode !== mode || durable.registryRestoreAuth.mode !== mode) return false;
    if (durable.registryRestoreState !== undefined) {
      if (!isValidRegistryPlan(durable.registryPlan) ||
          registryPlanSha256(durable.registryPlan) !== durable.registryRestoreState?.planSha256 ||
          !proof.binding || proof.binding.jobId !== durable.id || proof.binding.archiveSha256 !== durable.sha256 ||
          proof.binding.mode !== mode || proof.binding.lockToken !== proof.lockToken ||
          proof.binding.planSha256 !== durable.registryRestoreState.planSha256) return false;
      validateRegistryRestoreBinding(proof.binding);
      const state = durable.registryRestoreState;
      if (typeof state !== 'object' || Array.isArray(state) ||
          Object.keys(state).some(key => !['planSha256', 'repairIntents', 'repairSha256', 'participant', 'unchangedRegistrySha256', 'cleanupAuthorization', 'cleanupCompleted'].includes(key)) ||
          own(state, 'repairIntents') !== own(state, 'repairSha256')) return false;
      if (own(state, 'repairIntents') && registryRepairSetSha256(state.repairIntents) !== state.repairSha256) return false;
      if (state.participant !== undefined) {
        validateRestoreParticipant(state.participant);
        if (!own(state, 'repairIntents') || state.participant.repairSha256 !== state.repairSha256 ||
            Object.keys(proof.binding).some(key => state.participant[key] !== proof.binding[key])) return false;
      }
    } else if (durable.registryPlan !== undefined || proof.binding !== null) return false;
    const project = value => Object.fromEntries(jobProofKeys.map(key => [key, value[key]]));
    return isDeepStrictEqual(persisted(project(durable)), persisted(project(job)));
  } catch (_) { return false; }
}

function createRegistryRestoreRecovery({ stagingDir, notesDir, protectedRoots = [], fsImpl = fs, readRegistryPublicationState, readRegistrySnapshot }) {
  if (!Array.isArray(protectedRoots) || typeof readRegistryPublicationState !== 'function' || typeof readRegistrySnapshot !== 'function' ||
      readRegistryPublicationState.constructor?.name === 'AsyncFunction' || readRegistrySnapshot.constructor?.name === 'AsyncFunction') throw fail();
  const roots = [notesDir, ...protectedRoots];
  if (![stagingDir, ...roots].every(p => typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) === p) ||
      stagingDir === path.parse(stagingDir).root || !outside(notesDir, stagingDir)) throw fail();
  let placement, store;
  // The first startup probe may precede staging creation. Once present, the
  // configured parent alias must keep resolving to this same directory.
  try { placement = pinStaging(fsImpl, stagingDir); }
  catch (error) { if (error.code !== 'ENOENT') throw fail(); }
  function canonical(fd) {
    try { return (placement ??= pinStaging(fsImpl, stagingDir))(fd); } catch { throw fail(); }
  }

  function publicationState() {
    try {
      const state = readRegistryPublicationState();
      if (state === null) return null;
      if (state && typeof state.then === 'function') { Promise.resolve(state).catch(() => {}); throw fail(); }
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw fail();
      if (state.kind === 'generic' && Object.keys(state).join(',') === 'kind') return state;
      if (state.kind === 'restore' && Object.keys(state).sort().join(',') === 'kind,participant') {
        validateRestoreParticipant(state.participant);
        return state;
      }
      throw fail();
    } catch (_) { throw fail(); }
  }

  function assertEnrollmentReady() {
    if (publicationState() !== null) throw fail();
    const fd = openRoot();
    try { assertTypedRoots(); if (fd !== null) verifyRoot(fd); } finally { if (fd !== null) fsImpl.closeSync(fd); }
  }

  function assertTypedRoots() {
    if (roots.some(root => !outside(stagingDir, root) || !outside(root, stagingDir))) throw fail();
    for (const root of roots) {
      let real;
      try { real = fsImpl.realpathSync(root); } catch (error) { if (error.code === 'ENOENT') continue; throw fail(); }
      const stage = placement ? canonical() : stagingDir;
      if (!outside(stage, real) || !outside(real, stage) || (root === notesDir && real !== notesDir)) throw fail();
    }
  }

  function openRoot() {
    let stat;
    try { stat = fsImpl.lstatSync(stagingDir); } catch (error) { if (error.code === 'ENOENT') return null; throw fail(); }
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw fail();
    const root = canonical();
    let realNotes;
    try { realNotes = fsImpl.realpathSync(notesDir); } catch (error) { if (error.code !== 'ENOENT') throw fail(); }
    if (realNotes && !outside(realNotes, root)) throw fail();
    store ??= createRegistryRestoreReceiptStore({ stagingDir: root, notesDir, fsImpl });
    const fd = fsImpl.openSync(root, fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW);
    try { verifyRoot(fd); } catch (error) { fsImpl.closeSync(fd); throw error; }
    return fd;
  }
  function verifyRoot(fd) {
    const stat = fsImpl.lstatSync(canonical(fd));
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700) throw fail();
  }
  function readFile(fd, name, max) {
    let file;
    try { file = fsImpl.openSync(`/proc/self/fd/${fd}/${name}`, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return missing; throw fail(); }
    try {
      const stat = fsImpl.fstatSync(file);
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size <= 0 || stat.size > max) throw fail();
      const bytes = Buffer.alloc(stat.size + 1);
      let count, size = 0;
      while (size < bytes.length && (count = fsImpl.readSync(file, bytes, size, bytes.length - size, null)) > 0) size += count;
      const value = bytes.subarray(0, size), text = value.toString('utf8');
      if (size !== stat.size || !Buffer.from(text).equals(value)) throw fail();
      try { return JSON.parse(text); } catch (_) { throw fail(); }
    } finally { fsImpl.closeSync(file); }
  }
  function validateState(job, lock, pending, receipt, snapshot, settled = false) {
    const auth = job.registryRestoreAuth;
    if (!isValidRegistryRestoreAuth(auth) || (lock && (job.id !== lock.jobId || auth.lockToken !== lock.token ||
        lock.operationToken !== undefined)) || job.mode !== auth.mode || !hash.test(job.sha256 || '')) throw fail();
    const state = job.registryRestoreState;
    if (state === undefined) {
      if (job.registryPlan !== undefined || pending || receipt ||
          (job.filesWritten !== undefined && (!Array.isArray(job.filesWritten) || job.filesWritten.length)) ||
          (job.restoredEpochs !== undefined && (!job.restoredEpochs || typeof job.restoredEpochs !== 'object' ||
            Array.isArray(job.restoredEpochs) || Object.keys(job.restoredEpochs).length)) ||
          ['registryChange', 'registryPublication', 'lifecycleCheckpoint', 'dlaCheckpoint', 'recoveryId',
            'sensorAuthorityResult'].some(key => job[key] !== undefined && job[key] !== null) ||
          (job.dlaPublished !== undefined && job.dlaPublished !== false) ||
          job.status === 'applied' || job.result?.success === true) throw fail();
      return { binding: null, repairIds: [], registryState: null };
    }
    const allowed = ['planSha256', 'repairIntents', 'repairSha256', 'participant', 'unchangedRegistrySha256', 'cleanupAuthorization', 'cleanupCompleted'];
    if (!state || typeof state !== 'object' || Array.isArray(state) || Object.keys(state).some(key => !allowed.includes(key)) ||
        !hash.test(state.planSha256 || '') || !isValidRegistryPlan(job.registryPlan) || registryPlanSha256(job.registryPlan) !== state.planSha256) throw fail();
    const binding = validateRegistryRestoreBinding({ jobId: job.id, archiveSha256: job.sha256, mode: auth.mode, lockToken: auth.lockToken, planSha256: state.planSha256 });
    const repairIds = [...job.registryPlan.repairIds].sort();
    const hasIntents = own(state, 'repairIntents'), hasHash = own(state, 'repairSha256');
    if (hasIntents !== hasHash) throw fail();
    if (hasIntents) {
      const epochs = job.restoredEpochs;
      if (!epochs || typeof epochs !== 'object' || Array.isArray(epochs) ||
          Object.entries(epochs).some(([id, epoch]) => !repairIds.includes(id) || typeof epoch !== 'string' || !hash.test(epoch))) throw fail();
      const lifecycleIds = repairIds.filter(id => own(epochs, id) && job.registryPlan.target[id].role !== 'reference');
      if (registryRepairSetSha256(state.repairIntents) !== state.repairSha256 ||
          JSON.stringify(state.repairIntents.map(item => item.terrariumId)) !== JSON.stringify(lifecycleIds)) throw fail();
    } else if (!own(job, 'registryRestoreAbort') && ((Array.isArray(job.filesWritten) && job.filesWritten.length) || job.registryChange ||
        job.registryPublication || job.lifecycleCheckpoint || job.registryPlan.publication.completed)) {
      throw fail();
    }
    if (state.participant !== undefined) {
      if (!hasIntents) throw fail();
      validateRestoreParticipant(state.participant);
      if (Object.keys(binding).some(key => state.participant[key] !== binding[key]) || state.participant.repairSha256 !== state.repairSha256) throw fail();
    }
    if ((pending || receipt) && (!state.participant || (pending && !sameParticipant(pending, state.participant)) ||
        (receipt && !sameParticipant(receipt, state.participant)))) throw fail();
    const unchanged = own(state, 'unchangedRegistrySha256');
    if (unchanged && (!hasIntents || own(state, 'participant') || pending || receipt ||
        !(state.unchangedRegistrySha256 === null || typeof state.unchangedRegistrySha256 === 'string' && hash.test(state.unchangedRegistrySha256)) ||
        !hasCompletedDla(job) || !hasCompleteWriteRoster(job) ||
        (settled ? !unchangedPlanIsConsistent(job.registryPlan) :
          state.unchangedRegistrySha256 !== snapshot.sha256 || !registryMatchesUnchangedPlan(job.registryPlan, snapshot.registry)))) throw fail();
    if (state.cleanupAuthorization !== undefined) {
      const authorization = state.cleanupAuthorization;
      if (!authorization || typeof authorization !== 'object' || Array.isArray(authorization) ||
          authorization.repairSha256 !== state.repairSha256 ||
          (unchanged
            ? Object.keys(authorization).sort().join(',') !== 'repairSha256,unchangedRegistrySha256' ||
              authorization.unchangedRegistrySha256 !== state.unchangedRegistrySha256
            : !receipt || Object.keys(authorization).sort().join(',') !== 'receiptSha256,repairSha256' ||
              authorization.receiptSha256 !== registryRestoreReceiptSha256(receipt))) throw fail();
    }
    if (state.cleanupCompleted !== undefined && (state.cleanupCompleted !== true || !state.cleanupAuthorization)) throw fail();
    let registryState = unchanged ? 'unchanged' : null;
    if (pending || receipt) {
      if (settled) registryState = 'target';
      else {
        const current = snapshot.sha256;
        if (receipt ? current !== receipt.targetSha256 : current !== pending.preimageSha256 && current !== pending.targetSha256) throw fail();
        registryState = current === (receipt || pending).targetSha256 ? 'target' : 'preimage';
      }
    }
    return { binding, repairIds, registryState };
  }
  function validateAbort(job, pending, receipt, snapshot, settled = false) {
    if (!own(job, 'registryRestoreAbort')) return null;
    const abort = job.registryRestoreAbort, state = job.registryRestoreState;
    if (!abort || typeof abort !== 'object' || Array.isArray(abort) ||
        Object.keys(abort).some(key => !['version', 'planSha256', 'registrySha256', 'repairIntents', 'cleanupCompleted'].includes(key)) ||
        !['version', 'planSha256', 'registrySha256', 'repairIntents'].every(key => own(abort, key)) ||
        abort.version !== 1 || !(abort.registrySha256 === null || typeof abort.registrySha256 === 'string' && hash.test(abort.registrySha256)) ||
        (!settled && abort.registrySha256 !== snapshot.sha256) || !Array.isArray(abort.repairIntents) ||
        pending || receipt || own(job, 'registryPublication') || job.result?.success === true ||
        (state && ['participant', 'unchangedRegistrySha256', 'cleanupAuthorization', 'cleanupCompleted'].some(key => own(state, key))) ||
        (own(abort, 'cleanupCompleted') ? abort.cleanupCompleted !== true || job.status !== 'aborted' : job.status !== 'aborting')) throw fail();
    const snapshots = job.baselineJsonSnapshots;
    if (snapshots !== undefined && (!snapshots || typeof snapshots !== 'object' || Array.isArray(snapshots))) throw fail();
    let eligible = [];
    if (state === undefined) {
      if (abort.planSha256 !== null || abort.repairIntents.length) throw fail();
    } else {
      if (abort.planSha256 !== state.planSha256 || job.registryPlan.publication.completed !== false) throw fail();
      const epochs = job.restoredEpochs;
      if (epochs !== undefined && (!epochs || typeof epochs !== 'object' || Array.isArray(epochs) ||
          Object.entries(epochs).some(([id, epoch]) => !job.registryPlan.repairIds.includes(id) || typeof epoch !== 'string' || !hash.test(epoch)))) throw fail();
      eligible = job.registryPlan.repairIds.filter(id => own(epochs || {}, id) && job.registryPlan.target[id].role !== 'reference').sort();
      for (const descriptor of [job.registryPlan.topLevel.default_terrarium, job.registryPlan.topLevel.target.default_terrarium]) {
        if (!descriptor || typeof descriptor.exists !== 'boolean' ||
            (descriptor.exists ? !own(descriptor, 'value') : own(descriptor, 'value') && descriptor.value !== undefined)) throw fail();
      }
      if (!settled) applyRegistryPlan(snapshot.registry, job.registryPlan, registry => registry.terrariums, { allowPublishedTarget: false });
    }
    if (abort.repairIntents.length !== eligible.length) throw fail();
    for (let i = 0; i < eligible.length; i++) {
      const item = abort.repairIntents[i], baseline = snapshots?.[`notes/${eligible[i]}/enclosure_baseline.json`];
      if (!item || typeof item !== 'object' || Array.isArray(item) ||
          Object.keys(item).sort().join(',') !== 'intentSha256,terrariumId' || item.terrariumId !== eligible[i] ||
          !(item.intentSha256 === null || typeof item.intentSha256 === 'string' && hash.test(item.intentSha256)) ||
          !baseline || typeof baseline !== 'object' || Array.isArray(baseline) ||
          Object.keys(baseline).sort().join(',') !== 'exists,sha256' || typeof baseline.exists !== 'boolean' ||
          (baseline.exists ? typeof baseline.sha256 !== 'string' || !hash.test(baseline.sha256) : baseline.sha256 !== null)) throw fail();
    }
    if (state && own(state, 'repairIntents') && !isDeepStrictEqual(abort.repairIntents, state.repairIntents)) throw fail();
    return abort;
  }
  function probe() {
    const publication = publicationState();
    const pending = publication?.kind === 'restore' ? publication.participant : null;
    const fd = openRoot();
    if (fd === null) { if (pending) throw fail(); return null; }
    try {
      const lock = readFile(fd, path.basename(restoreLockPath(stagingDir)), 4096);
      if (lock === missing) { if (pending) throw fail(); verifyRoot(fd); return null; }
      if (!lock || typeof lock !== 'object' || !uuid.test(lock.jobId || '')) throw fail();
      const job = readFile(fd, path.basename(restoreJobPaths(stagingDir, lock.jobId).recordPath), 4 * 1024 * 1024);
      if (!job || typeof job !== 'object' || Array.isArray(job)) throw fail();
      if (!own(job, 'registryRestoreAuth')) { if (pending || own(job, 'registryRestoreState') || own(job, 'registryRestoreAbort') || job.id !== lock.jobId) throw fail(); verifyRoot(fd); return null; }
      assertTypedRoots();
      if (publication?.kind === 'generic') throw fail();
      if (!/^[a-f0-9]{48}$/.test(lock.token || '')) throw fail();
      const receipt = store.readReceipt(lock.jobId);
      const registrySnapshot = readRegistrySnapshot();
      if (!registrySnapshot || typeof registrySnapshot !== 'object' || Array.isArray(registrySnapshot) ||
          !registrySnapshot.registry || typeof registrySnapshot.registry !== 'object' || Array.isArray(registrySnapshot.registry) ||
          !Array.isArray(registrySnapshot.registry.terrariums) ||
          !(registrySnapshot.sha256 === null || typeof registrySnapshot.sha256 === 'string' && hash.test(registrySnapshot.sha256))) throw fail();
      const { binding, repairIds, registryState } = validateState(job, lock, pending, receipt, registrySnapshot);
      const abort = validateAbort(job, pending, receipt, registrySnapshot);
      verifyRoot(fd);
      return { jobId: lock.jobId, lockToken: lock.token, job, binding, repairIds, pending, receipt, registryState, registrySnapshot, abort };
    } finally { fsImpl.closeSync(fd); }
  }
  function verifyAuthority(expectedParticipant) {
    try {
      validateRestoreParticipant(expectedParticipant);
      const result = probe();
      return !result?.abort && !!result?.job.registryRestoreState?.participant && sameParticipant(result.job.registryRestoreState.participant, expectedParticipant);
    } catch (_) { return false; }
  }
  // The pre-typed publisher did not include a restore participant. Only the
  // private, locked job can supply its original per-ID plan. Never infer one
  // from an upload, a manifest, or another job in the staging directory.
  function ordinaryCameraRestore() {
    const fd = openRoot();
    if (fd === null) return null;
    try {
      const lock = readFile(fd, path.basename(restoreLockPath(stagingDir)), 4096);
      if (lock === missing) return null;
      if (!uuid.test(lock?.jobId || '') || !/^[a-f0-9]{48}$/.test(lock.token || '')) throw fail();
      const job = readFile(fd, path.basename(restoreJobPaths(stagingDir, lock.jobId).recordPath), 4 * 1024 * 1024);
      verifyRoot(fd);
      if (job?.id !== lock.jobId || own(job, 'registryRestoreAuth')) throw fail();
      if (job.status === 'applied' || job.status === 'aborted') return null;
      // A plan is checkpointed before the registry change. File-only jobs
      // can finish without a registry change at all. Neither authorizes a
      // deletion, and neither should prevent startup or explicit resume.
      if (!job.registryChange) {
        if (job.registryPublication || job.registryPlan?.publication?.completed ||
            (job.registryPlan !== undefined && !isValidRegistryPlan(job.registryPlan))) throw fail();
        return null;
      }
      if (!['applying', 'interrupted'].includes(job.status) || !hash.test(job.sha256) ||
          !['additive', 'overwrite'].includes(job.mode) || !isValidRegistryPlan(job.registryPlan) ||
          !job.registryChange?.registry || !Array.isArray(job.registryChange.created)) throw fail();
      const binding = validateRegistryRestoreBinding({ jobId: job.id, archiveSha256: job.sha256, mode: job.mode,
        lockToken: lock.token, planSha256: registryPlanSha256(job.registryPlan) });
      return { binding, plan: job.registryPlan, before: job.registryChange.registry, created: job.registryChange.created,
        epochs: job.restoredEpochs, completed: job.registryPlan.publication.completed || job.registryPublication?.completed === true };
    } finally { fsImpl.closeSync(fd); }
  }
  function verifyAbortTerminal(record, lock) {
    try {
      const result = probe();
      return !!result?.abort && result.abort.cleanupCompleted === true && result.job.status === 'aborted' &&
        !!record && isDeepStrictEqual(persisted(record), result.job) &&
        !!lock && lock.jobId === result.jobId && lock.token === result.lockToken && lock.operationToken === undefined &&
        isDeepStrictEqual(lock, readActualLock());
    } catch (_) { return false; }
  }
  function verifyTerminal(record, lock) {
    try {
      const result = probe();
      return !!result && result.job.status === 'applied' && Number.isFinite(result.job.appliedAt) &&
        result.job.result?.success === true && result.job.result.job_id === result.jobId &&
        record && isDeepStrictEqual(persisted(record), result.job) &&
        lock && lock.jobId === result.jobId && lock.token === result.lockToken && lock.operationToken === undefined &&
        isDeepStrictEqual(lock, readActualLock()) && !result.pending &&
        (!!result.receipt && result.registryState === 'target' || !result.receipt && result.registryState === 'unchanged') &&
        result.job.registryRestoreState?.cleanupCompleted === true;
    } catch (_) { return false; }
  }
  function verifySettledTerminal(record) {
    let fd;
    try {
      if (!record || typeof record !== 'object' || !uuid.test(record.id || '') || publicationState() !== null) return false;
      fd = openRoot();
      if (fd === null || readFile(fd, path.basename(restoreLockPath(stagingDir)), 4096) !== missing) return false;
      assertTypedRoots();
      const job = readFile(fd, path.basename(restoreJobPaths(stagingDir, record.id).recordPath), 4 * 1024 * 1024);
      if (!job || typeof job !== 'object' || Array.isArray(job) || job.id !== record.id ||
          !isDeepStrictEqual(persisted(record), job)) return false;
      const receipt = store.readReceipt(job.id);
      const { registryState } = validateState(job, null, null, receipt, null, true);
      const abort = validateAbort(job, null, receipt, null, true);
      const applied = job.status === 'applied' && Number.isFinite(job.appliedAt) && job.result?.success === true &&
        job.result.job_id === job.id && !abort && job.registryRestoreState?.cleanupCompleted === true &&
        hasCompletedDla(job) && hasCompleteWriteRoster(job) &&
        (receipt ? registryState === 'target' : registryState === 'unchanged');
      const aborted = job.status === 'aborted' && abort?.cleanupCompleted === true && !receipt;
      if (!applied && !aborted) return false;
      if (readFile(fd, path.basename(restoreLockPath(stagingDir)), 4096) !== missing || publicationState() !== null) return false;
      verifyRoot(fd);
      return true;
    } catch (_) { return false; }
    finally { if (fd !== undefined && fd !== null) fsImpl.closeSync(fd); }
  }
  function readActualLock() {
    const fd = openRoot();
    if (fd === null) throw fail();
    try { const lock = readFile(fd, path.basename(restoreLockPath(stagingDir)), 4096); verifyRoot(fd); return lock; }
    finally { fsImpl.closeSync(fd); }
  }
  function readReceipt(jobId) {
    if (typeof jobId !== 'string' || !uuid.test(jobId)) throw fail();
    const fd = openRoot();
    if (fd === null) return null;
    try {
      try { fsImpl.lstatSync(`/proc/self/fd/${fd}/restore-job-${jobId}.registry-receipt.json`); }
      catch (error) { if (error.code === 'ENOENT') { verifyRoot(fd); return null; } throw fail(); }
      assertTypedRoots();
      const receipt = store.readReceipt(jobId);
      verifyRoot(fd);
      return receipt;
    } finally { fsImpl.closeSync(fd); }
  }
  function sealReceipt(participant) {
    const fd = openRoot();
    if (fd === null) throw fail();
    try { assertTypedRoots(); verifyRoot(fd); return store.sealReceipt(participant); }
    finally { fsImpl.closeSync(fd); }
  }
  return { probe, ordinaryCameraRestore, assertEnrollmentReady, verifyAuthority, verifyTerminal, verifyAbortTerminal, verifySettledTerminal, readReceipt, sealReceipt };
}

module.exports = { createRegistryRestoreRecovery, registryRestoreReceiptSha256, registryRestoreJobMatches, registryMatchesUnchangedPlan };
