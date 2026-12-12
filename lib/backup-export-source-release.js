'use strict';

const { exportJobFilePaths } = require('./backup-export-jobs');
const { openPrivateStagingRoot } = require('./backup-managed-export-staging');
const { inspectSourceFamily, inspectBoundSourceFile, cleanupPlainSourceFamily, sourceReleaseFamilyKey } =
  require('./backup-destination-source-fences');

function createBackupExportSourceRelease({ journal, managedExportStaging, exportStagingDir, fsImpl, pathImpl,
  nowFn, ttlMs, backupExportJobs, runtimeHolds, runtimeSourceReleaseBarriers, sourceReleaseApprovals,
  TERMINAL_ATTEMPTS, ACTIVE_EXPORT_PHASES, sameRootIdentity, sameManagedIdentity, closeOwnedDescriptors,
  artifactError, isInitialized, isBlocked, setBlocked }) {
  function sourceReleaseResult(sourceReleased, cleanupComplete, reconciliationRequired) {
    return Object.freeze({ sourceReleased, cleanupComplete, reconciliationRequired });
  }

  function needsSourceReleaseReconciliation(attemptId) {
    try { return journal.needsSourceReleaseReconciliation(attemptId) === true; }
    catch (_) { return true; }
  }

  function hasIndependentManagedHold(jobId) {
    return typeof managedExportStaging.hasIndependentCleanupHold !== 'function' ||
      managedExportStaging.hasIndependentCleanupHold(jobId) !== false;
  }

  function openSourceRoot() {
    const root = openPrivateStagingRoot(fsImpl, pathImpl, exportStagingDir, false);
    const journalRoot = journal.status().stagingIdentity;
    if (!sameRootIdentity(root.identity, managedExportStaging.getRootIdentity()) ||
        !sameRootIdentity(root.identity, journalRoot)) {
      try { closeOwnedDescriptors(fsImpl, [root]); } catch (_) { setBlocked(); }
      throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
    }
    return root;
  }

  function sourceJobBlocksRelease(jobId) {
    const job = backupExportJobs.get(jobId);
    if (!job) return false;
    const managedPaths = managedExportStaging.filePaths(jobId);
    const expectedPath = job.managedExport === true ? managedPaths.archivePath
      : exportJobFilePaths(exportStagingDir, jobId).readyPath;
    if (job.downloadStream || ACTIVE_EXPORT_PHASES.has(job.phase) ||
        !['ready', 'downloaded'].includes(job.status) || job.path !== expectedPath ||
        (Array.isArray(job.pendingCleanupPaths) && job.pendingCleanupPaths.length > 0) ||
        !Number.isSafeInteger(job.finishedAt)) return true;
    try { return nowFn() - job.finishedAt < ttlMs; }
    catch (_) { return true; }
  }

  function sourceReleaseApprovalBinding(attempt) {
    return JSON.stringify(Object.fromEntries(Object.entries(attempt)
      .filter(([field]) => !['sourceHold', 'updatedAt'].includes(field))));
  }

  function pruneSourceReleaseApprovals() {
    for (const [attemptId, binding] of sourceReleaseApprovals) {
      const current = journal.getAttempt(attemptId);
      if (!current || !TERMINAL_ATTEMPTS.has(current.status) ||
          sourceReleaseApprovalBinding(current) !== binding ||
          !needsSourceReleaseReconciliation(attemptId)) sourceReleaseApprovals.delete(attemptId);
    }
  }

  function approveSourceRelease(attempt) {
    const binding = sourceReleaseApprovalBinding(attempt);
    const previous = sourceReleaseApprovals.get(attempt.attemptId);
    if (previous !== undefined && previous !== binding) {
      sourceReleaseApprovals.delete(attempt.attemptId);
      pruneSourceReleaseApprovals();
      return false;
    }
    pruneSourceReleaseApprovals();
    if (sourceReleaseApprovals.get(attempt.attemptId) === binding) return true;
    sourceReleaseApprovals.set(attempt.attemptId, binding);
    return true;
  }

  function approvalMatches(attempt) {
    return sourceReleaseApprovals.get(attempt.attemptId) === sourceReleaseApprovalBinding(attempt);
  }

  function sourceFamilies(attempts) {
    const families = new Map();
    for (const attempt of attempts) families.set(sourceReleaseFamilyKey(attempt), attempt);
    return families;
  }

  function sourceNamespaceKey(attempt) { return JSON.stringify([attempt.sourceJobId, attempt.sourceKind]); }

  function inspectSourceFamilies(root, attempts) {
    const observations = new Map();
    for (const [familyKey, attempt] of sourceFamilies(attempts)) {
      observations.set(familyKey, inspectSourceFamily({ fs: fsImpl, path: pathImpl,
        stagingDir: exportStagingDir, root, attempt }));
    }
    return observations;
  }

  function rearmPresentSourceFamilies(attempts, observations) {
    for (const familyKey of sourceFamilies(attempts).keys()) {
      const observation = observations.get(familyKey);
      if (!observation.present && !observation.unknown) continue;
      for (const attempt of attempts) {
        if (sourceReleaseFamilyKey(attempt) === familyKey && TERMINAL_ATTEMPTS.has(attempt.status) &&
            attempt.sourceHold === false && !needsSourceReleaseReconciliation(attempt.attemptId)) {
          journal._rearmSourceReleaseReconciliation(attempt.attemptId);
        }
      }
    }
  }

  function removeManagedSource(attempt) {
    const settled = managedExportStaging.getSettledArtifact(attempt.sourceJobId, attempt.sourceSelection);
    if (settled) {
      if (!sameManagedIdentity(settled.identity, attempt.sourceIdentity)) return false;
      return managedExportStaging.cleanupJob(attempt.sourceJobId) === true;
    }
    return typeof managedExportStaging.cleanupSourceForDelivery === 'function' &&
      managedExportStaging.cleanupSourceForDelivery(attempt.sourceJobId,
        attempt.sourceSelection, attempt.sourceIdentity) === true;
  }

  function forgetExpiredSourceJob(jobId) {
    const job = backupExportJobs.get(jobId);
    if (!job) return false;
    backupExportJobs.delete(jobId);
    return true;
  }

  function closeSourceReleaseRoot(context) {
    if (context.root?.fd === undefined) { context.root = undefined; return true; }
    const closing = context.root.fd;
    context.root.fd = undefined;
    context.root = undefined;
    try { fsImpl.closeSync(closing); return true; }
    catch (_) {
      setBlocked();
      if (context.jobId) runtimeSourceReleaseBarriers.add(context.jobId);
      return false;
    }
  }

  function finishSourceReleaseTokens(context, requestedFamilyPresent) {
    let allClosed = true;
    for (const entry of context.tokens) {
      if (entry.finished) continue;
      const familyPresent = entry.familyKey === context.requestFamilyKey ? requestedFamilyPresent : true;
      let finished = false;
      try { finished = journal._finishSourceReleaseReconciliation(entry.token, familyPresent) === true; }
      catch (_) {}
      if (!finished) {
        try { finished = journal._finishSourceReleaseReconciliation(entry.token, true) === true; } catch (_) {}
        allClosed = false;
        if (!finished) {
          setBlocked();
          if (context.jobId) runtimeSourceReleaseBarriers.add(context.jobId);
        }
      }
      entry.finished = finished;
    }
    return allClosed;
  }

  function beginSourceReleaseFamilyToken(context, records, sourceFamilyPresent) {
    const familyKey = sourceReleaseFamilyKey(records[0]);
    const token = journal._beginSourceReleaseReconciliation(records.map(item => item.attemptId), sourceFamilyPresent);
    context.tokens.push({ familyKey, token, finished: false });
  }

  function completeSourceReleaseApproval(attemptIds) {
    for (const id of attemptIds) {
      const current = journal.getAttempt(id);
      if (current?.sourceHold === false && !needsSourceReleaseReconciliation(id)) {
        sourceReleaseApprovals.delete(id);
      }
    }
  }

  function deferred() { return sourceReleaseResult(false, false, true); }

  function validateReleasePreconditions(context, attemptId) {
    if (!isInitialized() || isBlocked() || journal.status().blocked) return null;
    if (['needsSourceReleaseReconciliation', '_listSourceReleaseAttempts',
      '_beginSourceReleaseReconciliation', '_finishSourceReleaseReconciliation',
      '_rearmSourceReleaseReconciliation'].some(method => typeof journal[method] !== 'function')) return null;
    const attempt = journal.getAttempt(attemptId);
    if (!attempt || !TERMINAL_ATTEMPTS.has(attempt.status)) return null;
    context.jobId = attempt.sourceJobId;
    context.requestFamilyKey = sourceReleaseFamilyKey(attempt);
    const needsRelease = needsSourceReleaseReconciliation(attemptId);
    if (needsRelease && !approveSourceRelease(attempt)) return null;
    if (runtimeHolds.has(context.jobId) || runtimeSourceReleaseBarriers.has(context.jobId) ||
        sourceJobBlocksRelease(context.jobId) || hasIndependentManagedHold(context.jobId)) return null;
    return { attempt, needsRelease };
  }

  function inspectAttempt(context, attempt) {
    return inspectSourceFamily({ fs: fsImpl, path: pathImpl, stagingDir: exportStagingDir, root: context.root, attempt });
  }

  function reconcileAlreadyReleasedFamily(context, attempt, attemptId) {
    context.root = openSourceRoot();
    const observation = inspectAttempt(context, attempt);
    if (!closeSourceReleaseRoot(context)) return deferred();
    if (!observation.present && !observation.unknown) {
      sourceReleaseApprovals.delete(attemptId);
      return sourceReleaseResult(true, true, false);
    }
    journal._rearmSourceReleaseReconciliation(attemptId);
    if (!approveSourceRelease(attempt)) return deferred();
    return deferred();
  }

  function reconcileAbsentRequestedFamily(context, attempt, attemptId) {
    beginSourceReleaseFamilyToken(context, [attempt], false);
    if (attempt.sourceHold) journal.updateAttempt(attemptId, { sourceHold: false, updatedAt: nowFn() });
    if (!closeSourceReleaseRoot(context)) return deferred();
    context.root = openSourceRoot();
    const after = inspectAttempt(context, attempt);
    if (!closeSourceReleaseRoot(context)) return deferred();
    if (!finishSourceReleaseTokens(context, after.present || after.unknown)) return deferred();
    if (after.present || after.unknown) return deferred();
    completeSourceReleaseApproval([attemptId]);
    if (!journal.holdsSourceJob(context.jobId) && !hasIndependentManagedHold(context.jobId)) {
      forgetExpiredSourceJob(context.jobId);
    }
    return sourceReleaseResult(true, true, false);
  }

  function hasConflictingActiveNamespaceFamily(allAttempts, observations) {
    const namespaceFamilies = new Map();
    for (const candidate of allAttempts) {
      const namespaceKey = sourceNamespaceKey(candidate);
      const keys = namespaceFamilies.get(namespaceKey) || new Set();
      keys.add(sourceReleaseFamilyKey(candidate));
      namespaceFamilies.set(namespaceKey, keys);
    }
    for (const keys of namespaceFamilies.values()) {
      if (keys.size > 1 && [...keys].some(key => observations.get(key)?.present || observations.get(key)?.unknown)) {
        return true;
      }
    }
    return false;
  }

  function beginOutstandingTokens(context, outstanding, observations) {
    const outstandingFamilies = new Map();
    for (const candidate of outstanding) {
      const familyKey = sourceReleaseFamilyKey(candidate);
      const records = outstandingFamilies.get(familyKey) || [];
      records.push(candidate);
      outstandingFamilies.set(familyKey, records);
    }
    for (const [familyKey, records] of outstandingFamilies) {
      const observation = observations.get(familyKey);
      beginSourceReleaseFamilyToken(context, records, observation.present || observation.unknown);
    }
  }

  function cleanupPresentSourceFamily(context, attempt) {
    let cleanupComplete = false;
    if (attempt.sourceKind === 'managed') {
      const bound = inspectBoundSourceFile({ fs: fsImpl, path: pathImpl,
        stagingDir: exportStagingDir, root: context.root, attempt });
      if (bound.uncertain) runtimeSourceReleaseBarriers.add(context.jobId);
      else if (bound.matches || !bound.present) cleanupComplete = removeManagedSource(attempt);
    } else {
      const cleanup = cleanupPlainSourceFamily({ fs: fsImpl, path: pathImpl,
        stagingDir: exportStagingDir, root: context.root, attempt });
      cleanupComplete = cleanup.complete;
      if (cleanup.uncertain) runtimeSourceReleaseBarriers.add(context.jobId);
    }
    return cleanupComplete;
  }

  function finalizePresentSourceRelease(context, outstanding) {
    const requestedRecords = outstanding.filter(item => sourceReleaseFamilyKey(item) === context.requestFamilyKey);
    for (const candidate of requestedRecords) {
      const current = journal.getAttempt(candidate.attemptId);
      if (current?.sourceHold === true) journal.updateAttempt(candidate.attemptId, { sourceHold: false, updatedAt: nowFn() });
    }
    context.root = openSourceRoot();
    const finalObservations = inspectSourceFamilies(context.root, outstanding);
    const requestedAfter = finalObservations.get(context.requestFamilyKey);
    if (!closeSourceReleaseRoot(context)) return deferred();
    const requestedPresent = requestedAfter.present || requestedAfter.unknown;
    if (!finishSourceReleaseTokens(context, requestedPresent)) return deferred();
    if (requestedPresent) return deferred();
    completeSourceReleaseApproval(requestedRecords.map(item => item.attemptId));
    if (!journal.holdsSourceJob(context.jobId) && !hasIndependentManagedHold(context.jobId)) {
      forgetExpiredSourceJob(context.jobId);
    }
    return sourceReleaseResult(true, true, false);
  }

  function reconcileNeededRelease(context, attempt, attemptId) {
    const allAttempts = journal._listSourceReleaseAttempts(context.jobId);
    if (allAttempts.some(item => !TERMINAL_ATTEMPTS.has(item.status)) ||
        !allAttempts.some(item => item.attemptId === attemptId)) return deferred();
    context.root = openSourceRoot();
    const observations = inspectSourceFamilies(context.root, allAttempts);
    const requestedObservation = observations.get(context.requestFamilyKey);
    if (!requestedObservation || requestedObservation.unknown) {
      rearmPresentSourceFamilies(allAttempts, observations);
      return deferred();
    }
    if (!requestedObservation.present) return reconcileAbsentRequestedFamily(context, attempt, attemptId);
    rearmPresentSourceFamilies(allAttempts, observations);
    if ([...observations.values()].some(observation => observation.unknown)) return deferred();
    if (hasConflictingActiveNamespaceFamily(allAttempts, observations)) return deferred();
    const outstanding = allAttempts.filter(item => item.sourceHold ||
      needsSourceReleaseReconciliation(item.attemptId));
    if (outstanding.some(item => !approvalMatches(item))) return deferred();
    beginOutstandingTokens(context, outstanding, observations);
    if (journal.holdsSourceJob(context.jobId) || managedExportStaging.hasCleanupHold(context.jobId)) return deferred();
    if (!cleanupPresentSourceFamily(context, attempt) || !closeSourceReleaseRoot(context)) return deferred();
    return finalizePresentSourceRelease(context, outstanding);
  }

  function reconcileSourceRelease(attemptId) {
    const context = { root: undefined, jobId: null, requestFamilyKey: null, tokens: [] };
    try {
      const validated = validateReleasePreconditions(context, attemptId);
      if (!validated) return deferred();
      if (!validated.needsRelease) return reconcileAlreadyReleasedFamily(context, validated.attempt, attemptId);
      return reconcileNeededRelease(context, validated.attempt, attemptId);
    } catch (_) {
      if (context.jobId) runtimeSourceReleaseBarriers.add(context.jobId);
      return deferred();
    } finally {
      closeSourceReleaseRoot(context);
      finishSourceReleaseTokens(context, true);
    }
  }

  return Object.freeze({ reconcileSourceRelease });
}

module.exports = Object.freeze({ createBackupExportSourceRelease });
