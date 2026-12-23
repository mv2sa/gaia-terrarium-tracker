'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual, types } = require('node:util');
const { writeFileAtomicDurable, fsyncDirectory } = require('./atomic-write');
const { cameraFilesPresent, stageCameraRemoval, reviewableCameraIdentity } = require('./camera-retirement-store');
const { createCameraRetirement } = require('./camera-retirement');
const { createCameraDisposals } = require('./camera-disposals');
const { withFileMutationLockSync } = require('./fs-mutation-lock');
const { registryPlanSha256 } = require('./restore-job/registry-publication-proof');
const { registryRestoreReceiptSha256 } = require('./restore-job/registry-recovery');
const { observeRestoreRename } = require('./restore-job/publication-progress');
const { applyRegistryPlan } = require('./restore-job/registry-plan');
const { isValidRegistryPlan } = require('./restore-jobs');
const { createOrdinaryCameraRepair } = require('./restore-job/ordinary-camera-repair');

// A publication journal contains the base64 registry AND the rendered
// manifests, plus paths. Bound it separately from a 16 MiB registry.
const JOURNAL_LIMIT = 128 * 1024 * 1024;

const hash = bytes => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');
const pending = () => Object.assign(new Error('Camera retirement requires recovery.'), {
  code: 'CAMERA_RECOVERY_REQUIRED', retryable: true
});

// Ordinary publication permits metadata that the exact restore parser rejects.
// Use the same ID domain as the registry and bind the original bytes separately.
function membership(bytes, pattern) {
  if (bytes === null) return new Map();
  const rows = JSON.parse(bytes).terrariums;
  if (!Array.isArray(rows)) throw pending();
  const items = new Map();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !pattern.test(row.id) || items.has(row.id)) throw pending();
    items.set(row.id, row);
  }
  return items;
}

function plannedAdditions(plan, participant, target) {
  if (!isValidRegistryPlan(plan) || registryPlanSha256(plan) !== participant.planSha256) throw pending();
  const descriptor = plan.topLevel.target.default_terrarium;
  if (descriptor.exists !== Object.hasOwn(target, 'default_terrarium') ||
      (descriptor.exists && !isDeepStrictEqual(descriptor.value, target.default_terrarium))) throw pending();
  const rows = new Map(target.terrariums.map(row => [row.id, row]));
  for (const id of plan.repairIds) if (!isDeepStrictEqual(rows.get(id), plan.target[id])) throw pending();
  return plan.repairIds.filter(id => plan.expected[id] === null);
}

function createCameraPublication(deps, getService) {
  const { fs, path, registryFile, notesDir, terrariumIdPattern: pattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    writeFileAtomicDurable: write = writeFileAtomicDurable, fsyncDirectory: sync = fsyncDirectory } = deps;
  const journalFile = `${registryFile}.publication-journal`;
  const reviewFile = `${registryFile}.camera-review`;
  const bindingsFile = `${reviewFile}.bindings`;
  const deferred = new Set();
  const reviewed = new Set();
  const confirmationFile = `${registryFile}.camera-restore`;
  const authDir = path.join(notesDir, 'auth');
  const restore = new AsyncLocalStorage();
  let revokeConsent, recovery, startupLiveness;

  // Reuse the registry service's exact process-identity check for lifecycle
  // locks after the registry lock has been released. Keep the lock order.
  function lockRegistry(file, work, options) {
    if (file === `${registryFile}.mutation-lock` && options?.startupRecovery) startupLiveness = options.isOwnerAlive;
    return (deps.withFileMutationLockSync || withFileMutationLockSync)(file, work, options);
  }

  function read(file) {
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > (file === journalFile ? JOURNAL_LIMIT : 32 * 1024 * 1024)) throw pending();
      return fs.readFileSync(fd);
    } catch (error) {
      if (fd === undefined && error.code === 'ENOENT') return null;
      throw pending();
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  const lifecycleRepair = createOrdinaryCameraRepair({ fs, path, notesDir, registryFile, read, pattern });
  function confirmation() {
    const bytes = read(confirmationFile);
    if (!bytes) return null;
    const { value, digest } = JSON.parse(bytes);
    if (!value || digest !== hash(JSON.stringify(value))) throw pending();
    return value;
  }

  function writeConfirmation(value) {
    write(fs, confirmationFile, JSON.stringify({ value, digest: hash(JSON.stringify(value)) }));
  }

  function retireCompletedRepairs() {
    const sealed = confirmation();
    if (!sealed?.repairs?.length || hash(read(registryFile)) !== sealed.target || !lifecycleRepair.finished(sealed)) return;
    // Preserve the job acknowledgement for an interrupted terminal checkpoint,
    // but never use a completed repair roster to approve a later intent.
    writeConfirmation({ ...sealed, repairs: [] });
  }

  function heldIds() {
    const bytes = read(reviewFile);
    if (bytes === null) return new Set();
    const list = JSON.parse(bytes);
    if (!Array.isArray(list) || list.some(id => typeof id !== 'string' || !pattern.test(id))) throw pending();
    return new Set(list);
  }

  const config = terrariumId => ({ fs, path, authDir, terrariumId });
  const hasConfig = id => cameraFilesPresent(config(id));
  const disposals = createCameraDisposals({ fs, registryFile, pattern, config, read, write, logger: deps.logger });
  const cameras = createCameraRetirement({
    loadRegistry: options => getService().loadRegistry(options), hasConfig,
    isHeld: id => heldIds().has(id) || disposals.pending(id),
    ambiguousPair: id => cameraFilesPresent(config(id), true),
    hold: id => holdAmbiguous([id]), settled: disposals.settled,
    stageConfig: (id, cleanupOnly, restoring) => stageCameraRemoval({ ...config(id), cleanupOnly, restoring })
  });

  function registryIdentity() {
    const s = fs.lstatSync(registryFile, { bigint: true });
    return [s.dev, s.ino, s.ctimeNs].join(':');
  }

  function observedReviews() {
    try {
      const bytes = read(bindingsFile);
      if (!bytes || !read(reviewFile) || !read(registryFile)) return [];
      const prior = JSON.parse(bytes);
      if (prior?.registry === registryIdentity() && Array.isArray(prior.entries) &&
          prior.entries.every(pair => Array.isArray(pair) && pair.length === 2 &&
            typeof pair[0] === 'string' && pattern.test(pair[0]) && /^[a-f0-9]{64}$/.test(pair[1]))) return prior.entries;
    } catch { /* Unusable observations provide no evidence of clearance. */ }
    return [];
  }

  // Observations only support clearance. Failure to persist one must leave
  // the actual hold durable, including on an unrelated registry rewrite.
  function saveReviews(entries) {
    try { write(fs, bindingsFile, JSON.stringify({ registry: registryIdentity(), entries })); }
    catch { holdAmbiguous(entries.map(([id]) => id)); }
  }

  // A removed list entry is meaningful only for the file and registration
  // shown to the operator. Absence of the whole list is never clearance.
  function reviewRecurring(id, binding) {
    let identity;
    try {
      if (!hasConfig(id)) return;
      identity = reviewableCameraIdentity(config(id));
    } catch { /* Never carry clearance through unsafe storage. */ }
    const entries = new Map(observedReviews());
    const stamp = identity && hash(JSON.stringify([identity, binding, lifecycleRepair.identity(id)]));
    if (stamp && entries.get(id) === stamp) {
      if (!heldIds().has(id)) reviewed.add(id);
      return;
    }
    holdAmbiguous([id]);
    if (stamp) entries.set(id, stamp);
    else entries.delete(id);
    saveReviews([...entries]);
  }

  // Manifest refresh rewrites the registry even when no entry changed.
  // Carry observations forward only across our own locked writes of the
  // same registration. A crash or out-of-band replacement requires review.
  function carryReviews(bytes) {
    const observed = observedReviews();
    for (const id of reviewed) if (!observed.some(([key]) => key === id)) holdAmbiguous([id]);
    if (!observed.length) return;
    const before = membership(read(registryFile), pattern), after = membership(bytes, pattern);
    for (const id of reviewed) {
      if (after.has(id) && !isDeepStrictEqual(before.get(id), after.get(id))) holdAmbiguous([id]);
    }
    const entries = observed.filter(([id]) => before.has(id) && isDeepStrictEqual(before.get(id), after.get(id)));
    return () => saveReviews(entries);
  }

  // An old v1 journal does not distinguish restore from creation or manifest
  // refresh. Preserve the actual files. Only an operator can resolve ownership.
  function holdAmbiguous(ids) {
    const held = heldIds();
    let changed = false;
    for (const id of ids) {
      reviewed.delete(id);
      // A pending request may already have read a now-deleted configuration.
      // Retire its registration even when no file remains to put on hold.
      cameras.invalidate(id);
      try { if (!hasConfig(id)) continue; } catch { /* Unreadable is not absent. */ }
      if (!held.has(id)) { held.add(id); changed = true; }
    }
    if (changed) {
      if (!read(reviewFile)) {
        try { if (read(bindingsFile)) write(fs, bindingsFile, '{}'); }
        catch { /* Missing clearance evidence cannot prevent a durable hold. */ }
      }
      write(fs, reviewFile, JSON.stringify([...held].sort()));
    }
    if (held.size) sync(fs, path.dirname(reviewFile));
  }

  const difference = (a, b) => [...a.keys()].filter(id => !b.has(id));
  function ordinaryProof(target, job, locked, legacyJournal) {
    // Neither manifest publication nor a removal from the locked preimage
    // can be the pending restore, even if its new ID remains in the list.
    if (legacyJournal?.manifests.length) return null;
    if (legacyJournal && locked) {
      const next = membership(target, pattern);
      if (locked.terrariums.some(row => !next.has(row.id)) || next.size <= locked.terrariums.length) return null;
    }
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof) return null;
    const { plan, binding, created } = proof;
    if (job && (job.id !== binding.jobId || job.mode !== binding.mode || job.sha256 !== binding.archiveSha256 ||
        registryPlanSha256(job.registryPlan) !== binding.planSha256)) throw pending();
    const current = JSON.parse(target);
    if (legacyJournal) {
      // A different mutation can leave its own journal while a restore is
      // interrupted. Do not grant the job ownership of a disjoint target.
      if (!created.length || created.every(id => !current.terrariums.some(row => row.id === id))) return null;
      // Ordinary restore never publishes manifests. Without a bound origin
      // digest require the entire historical preimage to regenerate exactly
      // this journal; matching a few target rows alone proves no ownership.
      if (!proof.before || !Array.isArray(proof.before.terrariums)) throw pending();
      const previous = membership(Buffer.from(JSON.stringify(proof.before)), pattern);
      // With an already-written target a missing historical ID also rules
      // out this job: an additive or overwrite restore never removes IDs.
      if (difference(previous, membership(target, pattern)).length) return null;
      const original = applyRegistryPlan(proof.before, plan, registry => registry.terrariums, { allowPublishedTarget: false });
      if (!Buffer.from(JSON.stringify(original, null, 2)).equals(target)) return null;
    }
    if (locked) {
      // Only the plan's IDs and default are frozen. Preserve independent
      // edits from the actual locked preimage when binding a fresh target.
      const expected = applyRegistryPlan(locked, plan, registry => registry.terrariums, { allowPublishedTarget: false });
      if (!Buffer.from(JSON.stringify(expected, null, 2)).equals(target)) {
        if (legacyJournal) return null;
        throw pending();
      }
    }
    const ids = plannedAdditions(plan, binding, current);
    if (!isDeepStrictEqual([...created].sort(), [...ids].sort())) throw pending();
    return { ids, plan, completed: proof.completed, epochs: proof.epochs, receipt: hash(JSON.stringify([binding, hash(target)])) };
  }

  function requireVacant(ids) {
    holdAmbiguous(ids);
    for (const id of ids) cameras.assertVacant(id);
  }

  // The original receipt binds the locked job and its publication, not a
  // later file. Only a continuous, app-owned registration permits Resume.
  function confirmed(sealed, proof) {
    return Boolean(sealed?.receipt && proof && sealed.registry === registryIdentity() &&
      sealed.receipt === hash(JSON.stringify([proof.binding, sealed.target])));
  }

  function confirmOrdinaryRegistryPublication(job) {
    if (!job) return false;
    const target = read(registryFile);
    const proof = recovery?.ordinaryCameraRestore?.();
    const completed = job.registryPlan?.publication?.completed === true &&
      job.registryPlan.repairIds.some(id => job.registryPlan.expected[id] === null);
    if (!proof || !target) {
      if (completed) throw pending();
      return false;
    }
    const sealed = confirmation();
    if (confirmed(sealed, proof)) return Boolean(ordinaryProof(target, job));
    if (completed && proof.completed) {
      // A pre-upgrade completion flag does not attest camera cleanup. Verify
      // the planned additions and require vacancy; never delete after sealing.
      const checked = ordinaryProof(target, job);
      if (!checked) throw pending();
      for (const id of checked.ids) {
        reviewRecurring(id, proof.binding);
        cameras.assertVacant(id);
      }
      return true;
    }
    if (completed) throw pending();
    return false;
  }

  function matchesVisibleTarget(current, id, target, expected) {
    return isDeepStrictEqual(current.terrariums.find(row => row.id === id), target) &&
      Object.hasOwn(current, 'default_terrarium') === expected.exists &&
      (!expected.exists || isDeepStrictEqual(current.default_terrarium, expected.value));
  }

  function deferOrdinaryRestoreRepair(tPaths, job) {
    const id = tPaths.terrariumId;
    if (!id || read(journalFile)) return false;
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof || !proof.created.length || !proof.plan.repairIds.includes(id)) {
      // Direct restores have no job. Retain an already-visible, unconfirmed
      // addition; a still-absent ID needs deferral only for an actual hold.
      const addition = !job && lifecycleRepair.pendingAddition(id);
      if (!addition) return false;
      const current = getService().loadRegistry({ strict: true, raw: true });
      const present = current.terrariums.some(row => row.id === id);
      if (present && !matchesVisibleTarget(current, id, addition.row, addition.defaultEntry)) return false;
      if (present) {
        deferred.add(id);
        reviewRecurring(id);
      } else holdAmbiguous([id]);
      return present || cameras.isHeld(id);
    }
    if (job && (job.id !== proof.binding.jobId || job.mode !== proof.binding.mode || job.sha256 !== proof.binding.archiveSha256 ||
        registryPlanSha256(job.registryPlan) !== proof.binding.planSha256)) return false;
    const current = getService().loadRegistry({ strict: true, raw: true });
    const visible = current.terrariums.some(row => proof.created.includes(row.id));
    const absent = !current.terrariums.some(row => row.id === id) && proof.plan.expected[id] === null;
    if (!lifecycleRepair.matchesPending(id, proof.plan, proof.epochs, visible && absent)) return false;
    if (visible) {
      // An unbound legacy target can be visible while its baseline still
      // awaits acknowledgement. Defer only this exact job's matching intent.
      // This neither marks the repair complete nor issues a restore receipt.
      if (!matchesVisibleTarget(current, id, absent ? undefined : proof.plan.target[id], proof.plan.topLevel.target.default_terrarium)) return false;
      deferred.add(id);
      if (!absent && proof.plan.expected[id] === null) reviewRecurring(id, proof.binding);
      return true;
    }
    if (proof.completed) return false;
    // A matching interrupted job owns this still-unpublished intent. Let
    // explicit Resume revalidate the archive and all original checkpoints.
    applyRegistryPlan(current, proof.plan, registry => registry.terrariums, { allowPublishedTarget: false });
    return true;
  }

  function requireStagedCameraRestore({ created, restoredEpochs, registryPlan }) {
    // Direct apply cannot resume a baseline intent if the request ends
    // before the registry journal exists. An upload-once job can.
    for (const id of created) {
      if (typeof restoredEpochs[id] !== 'string' || registryPlan.target[id]?.role === 'reference') continue;
      try { cameras.assertVacant(id); } catch { return true; }
    }
    return false;
  }

  function legacyHolds(next, candidates) {
    // Historical rows can add uncertainty, never establish continuity. Even
    // a byte-identical manifest may belong to a re-created registration.
    try {
      const checkpoint = recovery?.ordinaryCameraRestore?.();
      if (!checkpoint) return candidates;
      const suspect = checkpoint.plan.repairIds.filter(id => checkpoint.plan.expected[id] === null && next.has(id));
      return [...new Set([...candidates, ...suspect])];
    } catch { return [...next.keys()]; }
  }

  function mutateBackupRegistryDurably(mutate, options) {
    return restore.run({ ordinary: true, job: options?.registryJob, plan: options?.registryPlan, epochs: options?.restoredEpochs,
      onJournalVisible: options?.onJournalVisible },
      () => getService().mutateRegistryDurably(current => mutate(current, confirmOrdinaryRegistryPublication(options?.registryJob)), options));
  }

  function transition(before, target, isRestore) {
    const current = membership(before, pattern), next = membership(target, pattern);
    const added = difference(next, current), removed = difference(current, next);
    return { preimage: hash(before), target: hash(target), added, removed, isRestore };
  }

  function assertDeferredUnchanged(current, next) {
    for (const id of deferred) {
      if (!lifecycleRepair.identity(id)) { deferred.delete(id); continue; }
      const expected = { exists: Object.hasOwn(current, 'default_terrarium'), value: current.default_terrarium };
      if (!matchesVisibleTarget(next, id, current.terrariums.find(row => row.id === id), expected)) {
        throw Object.assign(new Error('A pending baseline repair depends on this registration.'), { code: 'REGISTRY_CAS_MISMATCH' });
      }
    }
  }

  function prepareJournal(bytes) {
    const job = JSON.parse(bytes);
    if (deferred.size) assertDeferredUnchanged(JSON.parse(read(registryFile)), JSON.parse(Buffer.from(job.registry, 'base64')));
    if (job.version === 3) cameras.assertVacant(job.creation.id);
    if (job.version !== 1) return bytes;
    const target = Buffer.from(job.registry, 'base64');
    const before = read(registryFile);
    const context = restore.getStore();
    const change = transition(before, target, context?.ordinary === true);
    if (!change.isRestore) for (const id of change.added) cameras.assertVacant(id);
    if (change.isRestore && context.job && change.added.length) {
      const proof = ordinaryProof(target, context.job, before ? JSON.parse(before) : { default_terrarium: null, terrariums: [] });
      if (!proof || !isDeepStrictEqual([...proof.ids].sort(), [...change.added].sort())) throw pending();
      change.receipt = proof.receipt;
    }
    if (change.isRestore && change.added.length) {
      change.repairs = lifecycleRepair.capture(context.job?.registryPlan ?? context.plan, context.job?.restoredEpochs ?? context.epochs);
    }
    if (change.removed.length) {
      change.disposals = change.removed.map(id => [id, cameras.stagedIdentity(id)]).filter(([, identity]) => identity);
    }
    if (!change.isRestore || !change.added.length) {
      const previous = continuingConfirmation(target);
      if (previous) change.resume = previous.receipt;
    }
    job.cameraTransition = { change, digest: hash(JSON.stringify(change)) };
    // A previous server must refuse to publish a target that still depends
    // on camera cleanup. Its v1 reader otherwise ignores additional fields.
    if (change.isRestore && change.added.length) job.version = 4;
    return JSON.stringify(job);
  }

  function ordinaryJournal(job) {
    if (job?.version !== 4) return job;
    const change = job.cameraTransition?.change;
    if (Object.keys(job).sort().join(',') !== 'cameraTransition,manifests,registry,version' ||
        !Array.isArray(job.manifests) || job.manifests.length || change?.isRestore !== true ||
        !Array.isArray(change.added) || !change.added.length || !Array.isArray(change.removed) || change.removed.length ||
        job.cameraTransition.digest !== hash(JSON.stringify(change)) || typeof job.registry !== 'string' ||
        hash(Buffer.from(job.registry, 'base64')) !== change.target) throw pending();
    return { ...job, version: 1 };
  }

  // Only the injected registry reader understands the new envelope. The
  // existing publisher still validates all v1 payload fields and owns replay,
  // locks, directory barriers and journal removal. The physical file stays v4.
  const registryFs = Object.create(fs, { readFileSync: { value(file, ...args) {
    const bytes = fs.readFileSync(file, ...args);
    if (file !== journalFile || args[0] !== 'utf8') return bytes;
    const job = JSON.parse(bytes);
    return job?.version === 4 ? JSON.stringify(ordinaryJournal(job)) : bytes;
  } } });

  function continuingConfirmation(target, resume) {
    let sealed = confirmation();
    if (!sealed?.receipt || (resume && resume !== sealed.receipt)) return null;
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof || sealed.receipt !== hash(JSON.stringify([proof.binding, sealed.target]))) return null;
    if (!resume && !confirmed(sealed, proof)) return null;
    if (sealed.repairs?.length) {
      // Finalization may have removed every intent before roster retirement
      // failed. Verify that absence while the original target is still locked.
      retireCompletedRepairs();
      sealed = confirmation();
      if (sealed?.repairs?.length) throw pending();
    }
    const next = JSON.parse(target);
    const unchanged = proof.plan.repairIds.every(id => matchesVisibleTarget(next, id, proof.plan.target[id], proof.plan.topLevel.target.default_terrarium));
    return unchanged ? sealed : null;
  }

  function ordinary(job, before, target) {
    const history = job.cameraTransition;
    const applied = hash(before) === hash(target);
    if (!Object.hasOwn(job, 'cameraTransition')) {
      const proof = ordinaryProof(target, undefined, applied ? null : before ? JSON.parse(before) : { default_terrarium: null, terrariums: [] }, job);
      if (proof) {
        const prior = confirmation();
        if (!applied && (proof.completed || prior?.receipt === proof.receipt)) throw pending();
        if (prior?.receipt === proof.receipt && prior.registry === registryIdentity()) {
          requireVacant(proof.ids);
          return;
        }
        if (applied) {
          // An intervening addition and removal can reproduce this entire
          // v1 journal, byte for byte. With no original publication binding,
          // neither the job nor its target authorizes disposal or a receipt.
          holdAmbiguous(membership(target, pattern).keys());
          return;
        }
        const repairs = lifecycleRepair.capture(proof.plan, proof.epochs);
        for (const id of proof.ids) cameras.retire(id);
        return { receipt: proof.receipt, repairs, target: hash(target) };
      }
      const next = membership(target, pattern);
      const prior = membership(before, pattern);
      const added = difference(next, prior);
      // Formatting or unrelated metadata is not evidence of an earlier ID
      // roster when the two membership sets are already identical.
      const uncertain = applied || (!added.length && prior.size === next.size) ? [...next.keys()] : added;
      holdAmbiguous(legacyHolds(next, uncertain));
      return;
    }
    const change = history?.change;
    if (!change || history.digest !== hash(JSON.stringify(change)) || change.target !== hash(target) ||
        typeof change.isRestore !== 'boolean' || !Array.isArray(change.added)) throw pending();
    const { receipt, repairs = [], disposals: records, resume, ...recorded } = change;
    let result = receipt || repairs.length ? { receipt: receipt ?? null, repairs, target: change.target } : null;
    if (resume) {
      if ((change.isRestore && change.added.length) || result) throw pending();
      // The edit can still publish if its original job or receipt is gone.
      // Recheck the full target and do not recreate missing authority.
      result = continuingConfirmation(target, resume);
    }
    if (receipt !== undefined && (!change.isRestore || !receipt || receipt !== ordinaryProof(target)?.receipt)) throw pending();
    if (!applied && receipt && confirmation()?.receipt === receipt) throw pending();
    if (applied) {
      // The target could only be published after the cleanup below. An
      // unexpected later file cannot be deleted on the strength of an ID.
      const targetIds = membership(target, pattern);
      if (change.added.some(id => !targetIds.has(id))) throw pending();
      if (change.added.length) requireVacant(change.added);
      if (change.removed.some(id => targetIds.has(id))) throw pending();
      if (!records && change.removed.length) holdAmbiguous(change.removed);
      disposals.remember(change.removed, records);
      return result;
    }
    if (!isDeepStrictEqual(recorded, transition(before, target, change.isRestore))) throw pending();
    if (!records && change.removed.length) holdAmbiguous(change.removed);
    disposals.remember(change.removed, records);
    const prior = membership(before, pattern);
    for (const id of change.added) {
      if (change.isRestore) cameras.retire(id);
      else cameras.assertVacant(id);
    }
    for (const id of change.removed) {
      // The durable journal now owns this deletion. A refused journal write
      // cannot revoke consent, and replay runs the same hook before publishing.
      const kind = getService().isReferenceZone(prior.get(id)) ? 'reference' : 'enclosure';
      revokeConsent?.(id, { kind });
    }
    return result;
  }

  function beforeRegistryWrite(bytes) {
    const job = ordinaryJournal(JSON.parse(read(journalFile)));
    if (!job || !Buffer.from(job.registry, 'base64').equals(bytes)) throw pending();
    const before = read(registryFile);
    let receipt;
    if (job.version === 1) receipt = ordinary(job, before, bytes);
    else if (job.version === 2) {
      const participant = job.restoreParticipant;
      const current = getService().readRestoreRegistrySnapshot();
      if (current.sha256 !== participant.preimageSha256 || hash(bytes) !== participant.targetSha256 ||
          recovery?.readReceipt?.(participant.jobId) || confirmation()?.typed === registryRestoreReceiptSha256(participant)) throw pending();
      const ids = difference(membership(bytes, pattern), membership(before, pattern));
      const context = restore.getStore();
      if (ids.length && typeof context?.readCameraPlan !== 'function') throw pending();
      if (context?.readCameraPlan) {
        const plan = context.readCameraPlan();
        const planned = plannedAdditions(plan, participant, JSON.parse(bytes));
        const expected = applyRegistryPlan(current.registry, plan, registry => registry.terrariums, { allowPublishedTarget: false });
        if (!Buffer.from(JSON.stringify(expected, null, 2)).equals(bytes)) throw pending();
        if (!isDeepStrictEqual(ids.sort(), planned.sort())) throw pending();
      }
      for (const id of ids) cameras.retire(id);
      if (context) context.written = true;
    } else if (job.version === 3) {
      cameras.assertIdle(job.creation.id);
      receipt = continuingConfirmation(bytes);
      // The v3 publisher skips a landed registry write on replay. Bind the
      // pre-write confirmation to this exact creation before that window.
      if (receipt) writeConfirmation({ ...receipt, occupied: job.sha256 });
    } else throw pending();
    if (hash(read(registryFile)) !== hash(before)) throw pending();
    return receipt;
  }

  // Occupied creation replays without a registry write when the target is
  // already present. Its validated creation ID is still available at the
  // directory barrier just before the journal is removed.
  function syncPublicationDirectory(io, directory) {
    if (directory === path.dirname(registryFile)) {
      const bytes = read(journalFile);
      const job = bytes && JSON.parse(bytes);
      if (job?.version === 3 && read(registryFile)?.equals(Buffer.from(job.registry, 'base64'))) {
        holdAmbiguous([job.creation.id]);
        const sealed = confirmation();
        if (sealed?.occupied === job.sha256 && sealed.receipt) {
          const previous = continuingConfirmation(Buffer.from(job.registry, 'base64'), sealed.receipt);
          if (previous) {
            const { occupied, ...value } = previous;
            writeConfirmation({ ...value, registry: registryIdentity() });
          }
        }
      }
    }
    return sync(io, directory);
  }

  function typedCleanupConfirmed(participant) {
    const sealed = confirmation();
    return sealed?.typed === registryRestoreReceiptSha256(participant) && sealed.target === participant.targetSha256 &&
      sealed.registry === registryIdentity() && isDeepStrictEqual(recovery?.readReceipt?.(participant.jobId), participant);
  }

  async function publishTyped(publish, options) {
    const sealReceipt = options?.sealReceipt;
    // The registry validates the callback it receives. Check the original
    // before the synchronous wrapper can mask its declared async contract.
    if (typeof sealReceipt !== 'function' || sealReceipt.constructor?.name === 'AsyncFunction' ||
        types.isAsyncFunction(sealReceipt) || types.isGeneratorFunction(sealReceipt)) {
      throw new TypeError('sealReceipt must be synchronous');
    }
    const context = { readCameraPlan: options.readCameraPlan, written: false };
    return restore.run(context, () => publish({
      ...options,
      sealReceipt(verified) {
        // The publisher skips the physical write if the authorized target
        // already exists. This hook runs under its lock after reverification.
        const snapshot = getService().readRestoreRegistrySnapshot();
        if (snapshot.sha256 !== verified.targetSha256 || !context.readCameraPlan) throw pending();
        const ids = plannedAdditions(context.readCameraPlan(), verified, snapshot.registry);
        const sealed = recovery?.readReceipt?.(verified.jobId);
        const prior = confirmation();
        const typed = registryRestoreReceiptSha256(verified);
        if (sealed && !isDeepStrictEqual(sealed, verified)) throw pending();
        if (sealed || prior?.typed === typed) {
          // A seal failure after durable local cleanup cannot authorize a
          // second disposal, even if the typed receipt is still absent.
          requireVacant(ids);
        } else if (!context.written) {
          for (const id of ids) cameras.retire(id);
        }
        if (ids.length && !sealed) {
          // Record cleanup before sealing. Only the matching durable receipt
          // after journal removal makes this usable for completed Resume.
          if (prior?.repairs?.length) throw pending();
          writeConfirmation({ typed, target: snapshot.sha256, registry: registryIdentity(), repairs: [] });
        }
        return sealReceipt(verified);
      }
    }));
  }

  function writeDurably(io, file, bytes, options) {
    if (file === journalFile) {
      bytes = prepareJournal(bytes);
      if (Buffer.byteLength(bytes) > JOURNAL_LIMIT) throw pending();
      io = observeRestoreRename(io, journalFile, restore.getStore()?.onJournalVisible);
    }
    const receipt = file === registryFile && beforeRegistryWrite(bytes);
    const carry = file === registryFile && carryReviews(bytes);
    const result = write(io, file, bytes, options);
    if (carry) carry();
    if (receipt) {
      // One bounded local acknowledgement for the lock holder. A crash
      // before this point leaves the publication journal for another replay.
      if (!read(registryFile)?.equals(bytes)) throw pending();
      writeConfirmation(receipt.receipt ? { ...receipt, registry: registryIdentity() } : receipt);
    }
    return result;
  }

  function holdUnconfirmedAdditions() {
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof) return;
    const current = membership(read(registryFile), pattern);
    const suspect = proof.plan.repairIds.filter(id => proof.plan.expected[id] === null && current.has(id));
    if (suspect.length && confirmed(confirmation(), proof)) return;
    for (const id of suspect) reviewRecurring(id, proof.binding);
  }

  return {
    writeDurably, syncPublicationDirectory, registryFs, lockRegistry,
    operations: {
      cameraRetirement: { ...cameras, assertDeferredUnchanged },
      setRemovalConsentHandler(handler) { revokeConsent = handler; },
      setCameraRecovery(value) { recovery = value; },
      confirmOrdinaryRegistryPublication,
      requireStagedCameraRestore,
      deferOrdinaryRestoreRepair,
      isDeferredRestoreRepair: id => deferred.has(id) && Boolean(lifecycleRepair.identity(id)),
      retireCompletedRepairs,
      recoverPendingPublicationAtStartup(lifecycle) {
        const recovered = getService().recoverPendingPublicationAtStartup();
        disposals.recover(getService().loadRegistry);
        if (lifecycle) {
          lifecycleRepair.reconcile(lifecycle, confirmation(), startupLiveness);
          retireCompletedRepairs();
        }
        if (recovered) holdUnconfirmedAdditions();
        return recovered;
      },
      holdUnsettledCameras(proof) {
        if (!proof) {
          if (read(journalFile)) return;
          return holdUnconfirmedAdditions();
        }
        if (!proof.receipt) return;
        if (proof.registrySnapshot.sha256 !== proof.receipt.targetSha256) throw pending();
        // Sealing precedes journal cleanup. Neither state grants authority
        // for another deletion. Isolate only the plan's proven additions.
        const ids = plannedAdditions(proof.job.registryPlan, proof.receipt, proof.registrySnapshot.registry);
        if (proof.pending || !typedCleanupConfirmed(proof.receipt)) holdAmbiguous(ids);
      },
      async verifyCompletedRestoreRegistryPublication(participant, options) {
        await getService().verifyCompletedRestoreRegistryPublication(participant, options);
        const snapshot = getService().readRestoreRegistrySnapshot();
        if (snapshot.sha256 !== participant.targetSha256) throw pending();
        const ids = options.readCameraPlan ? plannedAdditions(options.readCameraPlan(), participant, snapshot.registry)
          : snapshot.registry.terrariums.map(row => row.id);
        if (!typedCleanupConfirmed(participant)) for (const id of ids) cameras.assertVacant(id);
      },
      mutateBackupRegistryDurably,
      resumeRestoreRegistryPublication: (participant, options) => publishTyped(opts => getService().resumeRestoreRegistryPublication(participant, opts), options),
      mutateRestoreRegistryDurably: (mutate, options) => publishTyped(opts => getService().mutateRestoreRegistryDurably(mutate, opts), options)
    }
  };
}

module.exports = { createCameraPublication };
