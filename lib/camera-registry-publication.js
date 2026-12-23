'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { writeFileAtomicDurable, fsyncDirectory } = require('./atomic-write');
const { cameraFilesPresent, stageCameraRemoval } = require('./camera-retirement-store');
const { createCameraRetirement } = require('./camera-retirement');
const { registryPlanSha256 } = require('./restore-job/registry-publication-proof');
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
  const confirmationFile = `${registryFile}.camera-restore`;
  const authDir = path.join(notesDir, 'auth');
  const restore = new AsyncLocalStorage();
  let revokeConsent, recovery;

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
  const cameras = createCameraRetirement({
    loadRegistry: options => getService().loadRegistry(options), hasConfig,
    isHeld: id => heldIds().has(id),
    stageConfig: (id, cleanupOnly, restoring) => stageCameraRemoval({ ...config(id), cleanupOnly, restoring })
  });

  // An old v1 journal does not distinguish restore from creation or manifest
  // refresh. Preserve the actual files. Only an operator can resolve ownership.
  function holdAmbiguous(ids) {
    const held = heldIds();
    let changed = false;
    for (const id of ids) {
      try { if (!hasConfig(id)) continue; } catch { /* Unreadable is not absent. */ }
      cameras.invalidate(id);
      if (!held.has(id)) { held.add(id); changed = true; }
    }
    if (changed) write(fs, reviewFile, JSON.stringify([...held].sort()));
    if (held.size) sync(fs, path.dirname(reviewFile));
  }

  const difference = (a, b) => [...a.keys()].filter(id => !b.has(id));
  function ordinaryProof(target, job, locked, legacyJournal) {
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof) return null;
    const { plan, binding, created } = proof;
    if (job && (job.id !== binding.jobId || job.mode !== binding.mode || job.sha256 !== binding.archiveSha256 ||
        registryPlanSha256(job.registryPlan) !== binding.planSha256)) throw pending();
    const current = JSON.parse(target);
    if (legacyJournal) {
      // Ordinary restore never publishes manifests. Without a bound origin
      // digest require the entire historical preimage to regenerate exactly
      // this journal; matching a few target rows alone proves no ownership.
      if (legacyJournal.manifests.length || !proof.before || !Array.isArray(proof.before.terrariums)) throw pending();
      membership(Buffer.from(JSON.stringify(proof.before)), pattern);
      const original = applyRegistryPlan(proof.before, plan, registry => registry.terrariums, { allowPublishedTarget: false });
      if (!Buffer.from(JSON.stringify(original, null, 2)).equals(target)) throw pending();
    }
    if (locked) {
      // Only the plan's IDs and default are frozen. Preserve independent
      // edits from the actual locked preimage when binding a fresh target.
      const expected = applyRegistryPlan(locked, plan, registry => registry.terrariums, { allowPublishedTarget: false });
      if (!Buffer.from(JSON.stringify(expected, null, 2)).equals(target)) throw pending();
    }
    const ids = plannedAdditions(plan, binding, current);
    if (!isDeepStrictEqual([...created].sort(), [...ids].sort())) throw pending();
    return { ids, plan, completed: proof.completed, epochs: proof.epochs, receipt: hash(JSON.stringify([binding, hash(target)])) };
  }

  function requireVacant(ids) {
    holdAmbiguous(ids);
    for (const id of ids) cameras.assertVacant(id);
  }

  function confirmOrdinaryRegistryPublication(job) {
    if (!job) return false;
    const sealed = confirmation();
    if (!sealed?.receipt) return false;
    const target = read(registryFile);
    if (!target || sealed.target !== hash(target)) return false;
    const proof = recovery?.ordinaryCameraRestore?.();
    if (!proof || sealed.receipt !== hash(JSON.stringify([proof.binding, sealed.target]))) return false;
    const checked = ordinaryProof(target, job);
    if (!checked || checked.receipt !== sealed.receipt) throw pending();
    for (const id of checked.ids) cameras.assertVacant(id);
    return true;
  }

  function mutateBackupRegistryDurably(mutate, options) {
    return restore.run({ ordinary: true, job: options?.registryJob, plan: options?.registryPlan, epochs: options?.restoredEpochs },
      () => getService().mutateRegistryDurably(current => mutate(current, confirmOrdinaryRegistryPublication(options?.registryJob)), options));
  }

  function transition(before, target, isRestore) {
    const current = membership(before, pattern), next = membership(target, pattern);
    const added = difference(next, current), removed = difference(current, next);
    return { preimage: hash(before), target: hash(target), added, removed, isRestore };
  }

  function prepareJournal(bytes) {
    const job = JSON.parse(bytes);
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
    // Preserve the publisher's v1 format and its exact manifest/registry bytes.
    // The extra history distinguishes a recovered write from a fresh ID reuse.
    job.cameraTransition = { change, digest: hash(JSON.stringify(change)) };
    return JSON.stringify(job);
  }

  function ordinary(job, before, target) {
    const history = job.cameraTransition;
    const applied = hash(before) === hash(target);
    if (!Object.hasOwn(job, 'cameraTransition')) {
      const proof = ordinaryProof(target, undefined, applied ? null : before ? JSON.parse(before) : { default_terrarium: null, terrariums: [] }, job);
      if (proof) {
        const prior = confirmation();
        if (proof.completed || prior?.receipt === proof.receipt) {
          if (!applied) throw pending();
          requireVacant(proof.ids);
          return prior?.receipt === proof.receipt ? prior : null;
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
      holdAmbiguous(applied || (!added.length && prior.size === next.size) ? next.keys() : added);
      return;
    }
    const change = history?.change;
    if (!change || history.digest !== hash(JSON.stringify(change)) || change.target !== hash(target) ||
        typeof change.isRestore !== 'boolean' || !Array.isArray(change.added)) throw pending();
    const { receipt, repairs = [], ...recorded } = change;
    const result = receipt || repairs.length ? { receipt: receipt ?? null, repairs, target: change.target } : null;
    if (receipt !== undefined && (!change.isRestore || !receipt || receipt !== ordinaryProof(target)?.receipt)) throw pending();
    if (!applied && receipt && confirmation()?.receipt === receipt) throw pending();
    if (applied) {
      // The target could only be published after the cleanup below. An
      // unexpected later file cannot be deleted on the strength of an ID.
      const targetIds = membership(target, pattern);
      if (change.added.some(id => !targetIds.has(id))) throw pending();
      if (change.added.length) requireVacant(change.added);
      return result;
    }
    if (!isDeepStrictEqual(recorded, transition(before, target, change.isRestore))) throw pending();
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
      if (!cameras.isStaged(id)) cameras.retire(id);
    }
    return result;
  }

  function beforeRegistryWrite(bytes) {
    const job = JSON.parse(read(journalFile));
    if (!job || !Buffer.from(job.registry, 'base64').equals(bytes)) throw pending();
    const before = read(registryFile);
    let receipt;
    if (job.version === 1) receipt = ordinary(job, before, bytes);
    else if (job.version === 2) {
      const participant = job.restoreParticipant;
      const current = getService().readRestoreRegistrySnapshot();
      if (current.sha256 !== participant.preimageSha256 || hash(bytes) !== participant.targetSha256 ||
          recovery?.readReceipt?.(participant.jobId)) throw pending();
      const ids = difference(membership(bytes, pattern), membership(before, pattern));
      const context = restore.getStore();
      if (context?.readCameraPlan) {
        const plan = context.readCameraPlan();
        const planned = plannedAdditions(plan, participant, JSON.parse(bytes));
        const expected = applyRegistryPlan(current.registry, plan, registry => registry.terrariums, { allowPublishedTarget: false });
        if (!Buffer.from(JSON.stringify(expected, null, 2)).equals(bytes)) throw pending();
        if (!isDeepStrictEqual(ids.sort(), planned.sort())) throw pending();
      }
      for (const id of ids) cameras.retire(id);
      if (context) context.written = true;
    } else if (job.version === 3) cameras.assertIdle(job.creation.id);
    else throw pending();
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
      }
    }
    return sync(io, directory);
  }

  function resumeRestoreRegistryPublication(participant, options) {
    const context = { readCameraPlan: options?.readCameraPlan, written: false };
    const sealReceipt = options?.sealReceipt;
    if (typeof sealReceipt !== 'function') return getService().resumeRestoreRegistryPublication(participant, options);
    return restore.run(context, () => getService().resumeRestoreRegistryPublication(participant, {
      ...options,
      sealReceipt(verified) {
        // The publisher skips the physical write if the authorized target
        // already exists. This hook runs under its lock after reverification.
        if (!context.written) {
          const snapshot = getService().readRestoreRegistrySnapshot();
          if (snapshot.sha256 !== verified.targetSha256) throw pending();
          if (context.readCameraPlan) {
            const ids = plannedAdditions(context.readCameraPlan(), verified, snapshot.registry);
            const sealed = recovery?.readReceipt?.(verified.jobId);
            if (sealed) {
              if (!isDeepStrictEqual(sealed, verified)) throw pending();
              requireVacant(ids);
            } else for (const id of ids) cameras.retire(id);
          } else {
            for (const { id } of snapshot.registry.terrariums) cameras.assertVacant(id);
          }
        }
        return sealReceipt(verified);
      }
    }));
  }

  function writeDurably(io, file, bytes, options) {
    if (file === journalFile) {
      bytes = prepareJournal(bytes);
      if (Buffer.byteLength(bytes) > JOURNAL_LIMIT) throw pending();
    }
    const receipt = file === registryFile && beforeRegistryWrite(bytes);
    const result = write(io, file, bytes, options);
    if (receipt) {
      // One bounded local acknowledgement for the lock holder. A crash
      // before this point leaves the publication journal for another replay.
      if (!read(registryFile)?.equals(bytes)) throw pending();
      writeConfirmation(receipt);
    }
    return result;
  }

  return {
    writeDurably, syncPublicationDirectory,
    operations: {
      cameraRetirement: cameras,
      setRemovalConsentHandler(handler) { revokeConsent = handler; },
      setCameraRecovery(value) { recovery = value; },
      confirmOrdinaryRegistryPublication,
      retireCompletedRepairs,
      recoverPendingPublicationAtStartup(lifecycle) {
        const recovered = getService().recoverPendingPublicationAtStartup();
        if (lifecycle) {
          lifecycleRepair.reconcile(lifecycle, confirmation());
          retireCompletedRepairs();
        }
        return recovered;
      },
      holdUnsettledCameras(proof) {
        if (!proof) {
          if (read(journalFile)) return;
          const ordinary = recovery?.ordinaryCameraRestore?.();
          if (!ordinary) return;
          const current = membership(read(registryFile), pattern);
          const suspect = ordinary.plan.repairIds.filter(id => ordinary.plan.expected[id] === null && current.has(id));
          if (suspect.length) holdAmbiguous(suspect);
          return;
        }
        if (!proof.receipt) return;
        if (proof.registrySnapshot.sha256 !== proof.receipt.targetSha256) throw pending();
        // Sealing precedes journal cleanup. Neither state grants authority
        // for another deletion. Isolate only the plan's proven additions.
        holdAmbiguous(plannedAdditions(proof.job.registryPlan, proof.receipt, proof.registrySnapshot.registry));
      },
      async verifyCompletedRestoreRegistryPublication(participant, options) {
        await getService().verifyCompletedRestoreRegistryPublication(participant, options);
        const snapshot = getService().readRestoreRegistrySnapshot();
        if (snapshot.sha256 !== participant.targetSha256) throw pending();
        const ids = options.readCameraPlan ? plannedAdditions(options.readCameraPlan(), participant, snapshot.registry)
          : snapshot.registry.terrariums.map(row => row.id);
        for (const id of ids) cameras.assertVacant(id);
      },
      mutateBackupRegistryDurably,
      resumeRestoreRegistryPublication,
      mutateRestoreRegistryDurably: (mutate, options) => restore.run({ readCameraPlan: options?.readCameraPlan },
        () => getService().mutateRestoreRegistryDurably(mutate, options))
    }
  };
}

module.exports = { createCameraPublication };
