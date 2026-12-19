'use strict';

const { careSnapshots, residentCareTerrarium } = require('../resident-care-backup');
const { baselineGenerationConflicts, missingBaselineAuthorization } = require('../restore-resume-conflicts');
const { plannedRegistry, resumedRegistryConflictMatches } = require('./registry-plan');
const { registryRestoreJobMatches } = require('./registry-recovery');
const { isDeepStrictEqual } = require('util');
const { reviewRestoreZones, zoneSnapshots } = require('./zone-policy');
const { hasTargetReview, isLedger, requiresMarkdownPreimage } = require('./target-review');

function isRestoreObservationPath(path) {
  return /^notes\/[^/.][^/]*\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(String(path).replace(/\\/g, '/'));
}

function isLinkedLedger(path) {
  return isLedger(path) && !isRestoreObservationPath(path) && !residentCareTerrarium(path);
}

async function verifyRestoreJobUploadForApply(job, { restoreJobPaths, restoreStagingDir, hashFileAtPath }) {
  const { uploadPath } = restoreJobPaths(restoreStagingDir, job.id);
  let onDiskHash;
  try {
    onDiskHash = await hashFileAtPath(uploadPath);
  } catch {
    /* istanbul ignore next -- the route already hashes this immutable upload immediately before entering performRestoreJobApply; this catches only a deletion in that bounded handoff. */
    return { ok: false, status: 410, body: { error: 'Staged restore upload is missing or unreadable.', code: 'RESTORE_JOB_UPLOAD_MISSING' } };
  }
  /* istanbul ignore if -- the route already compared this exact immutable upload hash immediately before this second fail-closed verification. */
  if (onDiskHash !== job.sha256) {
    return { ok: false, status: 409, body: { error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' } };
  }
  return { ok: true, uploadPath };
}

// Resume comparisons must use the same authority preparation as the eventual write.  Comparing
// archive bytes here would reject a successfully canonicalized write (or accept stale legacy
// bytes) and could cause a resume to overwrite the wrong generation. Prepare the complete
// intended write set: a comparison-only baseline subset must not imply retaining live weights.
async function prepareResumeComparison(uploadPath, preview, job, legacyPathRewrites, {
  readBackupManifest, restoreApplyEngine, notesDir, installationTimezone, logger, options, preparedStore
}) {
  const manifest = await readBackupManifest(uploadPath, options);
  const incoming = await restoreApplyEngine.restoreRegistryFromArchive(uploadPath, manifest, { logger });
  return restoreApplyEngine.preflightRestoreFiles({
    buffer: uploadPath,
    notesDir,
    writes: (preview.files || []).filter(file => file.path !== 'notes/terrariums.json'),
    legacyPathRewrites,
    incomingTerrariums: incoming.terrariums,
    comparisonOnly: true,
    requireBaselineFor: job.registryPlan && new Set(job.registryPlan.repairIds.filter(id => !job.registryPlan.expected[id])),
    migrationInstant: job.migrationInstant,
    installationTimezone: job.installationTimezone || installationTimezone,
    preparedStore
  });
}

async function preflightJobPreviewAndRegistry({ uploadPath, job, notesDir, loadRegistry, buildRestorePreview, getRegistryTerrariums, options, typedProof }) {
  if (!job.registryPlan && job.status === 'interrupted' &&
    (job.registryChange || (Array.isArray(job.filesWritten) && job.filesWritten.length) ||
     (job.restoredEpochs && Object.keys(job.restoredEpochs).length) || job.registryPublication ||
     job.lifecycleCheckpoint)) {
    return { errorResult: { ok: false, status: 409, body: { error: 'Interrupted restore is missing its immutable registry plan. Abort and re-preview before applying again.', code: 'RESTORE_JOB_REPREVIEW_REQUIRED', job_id: job.id } } };
  }
  try {
    const rawRegistry = typedProof ? typedProof.registrySnapshot.registry : loadRegistry({ raw: true, strict: true });
    const existingRegistry = plannedRegistry(rawRegistry, job.registryPlan, getRegistryTerrariums);
    const preview = await buildRestorePreview({ buffer: uploadPath, notesDir, existingRegistry, options });
    return { existingRegistry, preview };
  } catch (err) {
    const code = err.code || 'RESTORE_APPLY_FAILED';
    return { errorResult: { ok: false, status: err.status || 400, body: { error: err.message, code } } };
  }
}

function validateJobAuthorizationSnapshots(job, preview) {
  // Older durable records do not contain the preview-time baseline for enclosure JSON.  They
  // are still safe to resume when the archive cannot write one; only a baseline JSON write needs
  // the missing authorization.  In particular, do not manufacture a snapshot from this
  // apply-time preview: legacy jobs containing baseline JSON must be explicitly re-previewed
  // (or aborted if they were interrupted).
  const canWriteBaselineJson = preview.files.some(file =>
    String(file.path).replace(/\\/g, '/').match(/^notes\/[^/]+\/enclosure_baseline\.json$/)
  );
  if (!job.careFileSnapshots && Object.keys(careSnapshots(preview.files)).length) {
    return { errorResult: { ok: false, status: 409, body: { code: 'RESTORE_JOB_REPREVIEW_REQUIRED', error: 'Resident care restore requires its original preview authorization.' } } };
  }
  if (!job.baselineJsonSnapshots && canWriteBaselineJson) {
    return { errorResult: missingBaselineAuthorization(job) };
  }
  return null;
}

function markdownReviewState(file, job, currentSnapshots, mode) {
  const reviewed = job.targetSnapshots?.[file.path];
  const current = currentSnapshots?.[file.path];
  if (file.auth_protected || file.target_unverified || reviewed === undefined || current === undefined) return 'conflict';
  if (reviewed === current && (mode === 'overwrite' || file.action !== 'replace_conflict')) return 'pending';
  // A crash after replacement but before checkpointing can leave the exact
  // prepared Markdown on disk instead of the reviewed preimage.
  return job.status === 'interrupted' && file.action === 'replace_conflict' ? 'compare' : 'conflict';
}

async function scanFileConflictsForRestoreJob({
  previewFiles, mode, job, uploadPath, notesDir, legacyPathRewrites,
  resumedPreparedPlan, restoreApplyEngine, runAtomicWrite, typedProof, currentSnapshots
}) {
  const writtenPaths = new Set(job.status === 'interrupted' && Array.isArray(job.filesWritten) ? job.filesWritten : []);
  const resumedFilePaths = new Set();
  const absentBaselinePaths = new Set();
  const pendingBaselinePaths = new Set();
  const checkpointedBaselineConflicts = new Set();
  const fileConflicts = [];
  const paths = new Set(previewFiles.map(file => file.path));
  for (const path of writtenPaths) {
    if (!paths.has(path) || path === 'notes/terrariums.json') fileConflicts.push({ path });
  }

  for (const file of previewFiles) {
    const additiveConflict = mode === 'additive' && file.action === 'replace_conflict';
    const normalizedFilePath = String(file.path).replace(/\\/g, '/');
      if (typedProof && job.status === 'interrupted' && isRestoreObservationPath(file.path) && writtenPaths.has(file.path)) {
        const entry = resumedPreparedPlan?.entries?.[file.path];
        let matches = false;
        if (!file.auth_protected && job.registryRestoreWritePaths?.includes(file.path) &&
            entry && (Buffer.isBuffer(entry.buffer) || typeof entry.openReadStream === 'function')) {
          try {
            matches = await restoreApplyEngine.restoredFileMatches({ buffer: uploadPath, notesDir, manifestPath: file.path,
              legacyPathRewrites, ...(Buffer.isBuffer(entry.buffer) ? { preparedBuffer: entry.buffer } : { preparedEntry: entry }),
              runAtomicWrite, strictTarget: true, allowObservationAppend: true });
          } catch (_) { matches = false; }
        }
        if (matches) resumedFilePaths.add(file.path);
        else fileConflicts.push(file);
        continue;
      }
      if (typedProof && job.status === 'interrupted' && isRestoreObservationPath(file.path) && additiveConflict) {
        fileConflicts.push(file);
        continue;
      }
      const isBaselineFile = /^notes\/[^/]+\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/.test(normalizedFilePath);
      const baselinePreimage = job.baselineJsonSnapshots?.[file.path];
      // An uncheckpointed JSON still at its original preimage is pending, not a failed target
      // comparison. The write engine rechecks this original snapshot under the baseline lock.
      const unchangedBaseline = mode === 'overwrite' && baselinePreimage?.exists === true &&
        file.baseline_json_snapshot?.sha256 === baselinePreimage.sha256;
      const interruptedBaselineConflict = job.status === 'interrupted' && isBaselineFile && file.action === 'replace_conflict';
      // A crash can land after the no-replace link but before its checkpoint.
      // Only a previously absent, unlocked ledger in this interrupted plan may
      // use the same exact comparison as a recorded write. Never adopt an
      // append, a fresh preview conflict, or an extra typed destination.
      const interruptedLink = job.status === 'interrupted' && job.registryPlan && job.mode === mode && job.rewriteDigest &&
        job.targetSnapshots?.[file.path] === null && isLinkedLedger(file.path) &&
        !file.observation_baseline && !file.target_unverified && file.action !== 'write' &&
        (file.ledger === 'identical' || legacyPathRewrites.length > 0) &&
        (!typedProof || (job.registryRestoreState?.repairIntents && job.registryRestoreWritePaths?.includes(file.path)));
      if (writtenPaths.has(file.path) || interruptedLink) {
        const entry = resumedPreparedPlan?.entries?.[file.path];
        const matches = !file.auth_protected && await restoreApplyEngine.restoredFileMatches({
          buffer: uploadPath, notesDir, manifestPath: file.path, legacyPathRewrites,
          ...(entry?.openReadStream ? { preparedEntry: entry } : { preparedBuffer: entry?.buffer }),
          strictTarget: true, runAtomicWrite
        });
        if (matches) resumedFilePaths.add(file.path);
        else {
          if (isBaselineFile) checkpointedBaselineConflicts.add(file.path);
          fileConflicts.push(file);
        }
        continue;
      }
      const keeperMarkdown = requiresMarkdownPreimage(file.path, job.baselineJsonSnapshots, resumedFilePaths);
      if (keeperMarkdown) {
        const state = markdownReviewState(file, job, currentSnapshots, mode);
        if (state === 'pending') continue;
        // Like a checkpoint mismatch, keeper-owned text cannot be cleared by
        // baselineGenerationConflicts just because a JSON write is pending.
        checkpointedBaselineConflicts.add(file.path);
        if (state === 'conflict') {
          fileConflicts.push(file);
          continue;
        }
      }
      if (file.target_unverified || (file.ledger && file.ledger !== 'identical') ||
          (currentSnapshots && !isBaselineFile && !file.care_file_snapshot && !file.observation_baseline &&
            file.action !== 'registry_merge' && job.targetSnapshots[file.path] !== currentSnapshots[file.path])) {
        fileConflicts.push(file);
        continue;
      }
      if (file.action === 'keep') continue;
      if (additiveConflict && isLedger(file.path) && file.ledger === 'identical') continue;
      if (isBaselineFile && normalizedFilePath.endsWith('/enclosure_baseline.json') && file.action === 'write') {
        absentBaselinePaths.add(file.path);
      }
      if (!additiveConflict && !interruptedBaselineConflict && !file.auth_protected) continue;
      const isObservationFile = file.observation_baseline !== undefined;
      // An observation file that already holds the EXACT restored bytes is idempotent — either a
      // crash-after-replace/before-checkpoint resume (the durable replace landed but its checkpoint
      // did not persist, so it is absent from filesWritten) or a byte-identical additive target. That
      // is not a real conflict, so allow it whenever the on-disk bytes match, not only when it was
      // checkpointed. Non-observation files keep the stricter checkpointed-only resume gate.
      if (!file.auth_protected && (additiveConflict || interruptedBaselineConflict) && (isObservationFile || (job.status === 'interrupted' && isBaselineFile))) {
        const matches = await restoreApplyEngine.restoredFileMatches({
          buffer: uploadPath,
          notesDir,
          manifestPath: file.path,
          legacyPathRewrites,
          preparedBuffer: resumedPreparedPlan?.entries?.[file.path]?.buffer,
          strictTarget: keeperMarkdown,
          runAtomicWrite
        });
        if (matches) {
          resumedFilePaths.add(file.path);
          continue;
        }
      }
    if (!file.auth_protected && interruptedBaselineConflict && unchangedBaseline) {
      pendingBaselinePaths.add(file.path);
      continue;
    }
    fileConflicts.push(file);
  }
  return { resumedFilePaths, absentBaselinePaths, pendingBaselinePaths, checkpointedBaselineConflicts, fileConflicts };
}

async function buildRestoreJobConflictCheck(uploadPath, mode, job, legacyPathRewrites, {
  notesDir, loadRegistry, buildRestorePreview, authorityRestoreEnabled, readBackupManifest,
  restoreApplyEngine, installationTimezone, logger, getRegistryTerrariums, options, preparedStore,
  runAtomicWrite, registryRestoreRecovery, requireTargetReview
}) {
  let typedProof = null;
  if (job.registryRestoreAuth) {
    try {
      typedProof = registryRestoreRecovery?.probe();
      if (!registryRestoreJobMatches(typedProof, job, mode) || !typedProof.registrySnapshot?.registry) throw new Error('proof');
    } catch (_) {
      return { ok: false, status: 409, body: { error: 'Registry restore recovery evidence requires verification.', code: 'RESTORE_REGISTRY_PROOF_REQUIRED', job_id: job.id } };
    }
  }
  const preflight = await preflightJobPreviewAndRegistry({
    uploadPath, job, notesDir, loadRegistry, buildRestorePreview, getRegistryTerrariums, options, typedProof
  });
  if (preflight.errorResult) return preflight.errorResult;
  const { existingRegistry, preview } = preflight;

  const authCheck = validateJobAuthorizationSnapshots(job, preview);
  if (authCheck) return authCheck.errorResult;
  if (requireTargetReview && !hasTargetReview(job)) {
    const interrupted = job.status === 'interrupted';
    return { ok: false, status: 409, body: { job_id: job.id,
      ...(interrupted ? { recovery_required: true, cancel_required: true } : {}),
      code: interrupted ? 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED' : 'RESTORE_JOB_REPREVIEW_REQUIRED',
      error: interrupted ? 'Cancel this interrupted restore before reviewing a new upload.' : 'Review the staged archive again before applying.' } };
  }

  let currentSnapshots;
  if (job.targetSnapshots) {
    try {
      const manifest = await readBackupManifest(uploadPath, options);
      const incoming = await restoreApplyEngine.restoreRegistryFromArchive(uploadPath, manifest, { logger });
      reviewRestoreZones(preview, incoming.terrariums, existingRegistry);
      currentSnapshots = await restoreApplyEngine.reviewRestoreTargets(notesDir, preview, manifest);
    } catch (err) {
      return { ok: false, status: err.status || (job.status === 'interrupted' ? 409 : 400),
        body: { error: err.message, code: err.code || 'RESTORE_APPLY_FAILED' } };
    }
  }

  // Resolve matching Room References before generating companion bytes so
  // comparison and publication use the same read-only baseline classification.
  let resumedPreparedPlan;
  const typedPlainObservationResume = Boolean(typedProof && !authorityRestoreEnabled &&
    Array.isArray(job.filesWritten) && job.filesWritten.some(path => isRestoreObservationPath(path) &&
      job.registryRestoreWritePaths?.includes(path)));
  if (job.status === 'interrupted' && ((authorityRestoreEnabled || typedProof) && job.migrationInstant || typedPlainObservationResume)) {
    try {
      resumedPreparedPlan = await prepareResumeComparison(uploadPath, preview, job, legacyPathRewrites, {
        readBackupManifest, restoreApplyEngine, notesDir, installationTimezone, logger, options, preparedStore
      });
    } catch (err) {
      return { ok: false, status: err.status || 409, body: { error: err.message, code: err.code || 'RESTORE_APPLY_FAILED' } };
    }
  }

  const rawRegistry = typedProof?.registryState === 'target' && (typedProof.pending || typedProof.receipt)
    ? typedProof.registrySnapshot.registry : null;
  // Once interrupted, the frozen registry plan and its publication proof
  // supersede the preview. Before then, even overwrite needs a fresh review
  // if a new enclosure appeared or reference assignments changed.
  const zones = !job.registryPlan && job.zoneSnapshots && zoneSnapshots(preview, existingRegistry);
  const changedZones = zones && preview.terrariums.filter(item => zones[item.id] !== job.zoneSnapshots[item.id]);
  const terrariumConflicts = preview.terrariums.filter(item => {
    if (item.action !== 'conflict') return false;
    if (!job.registryRestoreAuth) return !resumedRegistryConflictMatches(job, item.id, existingRegistry, getRegistryTerrariums);
    const actual = rawRegistry && getRegistryTerrariums(rawRegistry).find(entry => entry.id === item.id);
    return !(actual && job.registryPlan?.repairIds.includes(item.id) &&
      isDeepStrictEqual(actual, job.registryPlan.target[item.id]));
  });

  const {
    resumedFilePaths, absentBaselinePaths, pendingBaselinePaths, checkpointedBaselineConflicts, fileConflicts
  } = await scanFileConflictsForRestoreJob({
    previewFiles: preview.files, mode, job, uploadPath, notesDir, legacyPathRewrites,
    resumedPreparedPlan, restoreApplyEngine, runAtomicWrite, typedProof, currentSnapshots
  });

  // Pending JSON authorizes its derived siblings, but must still use the original locked CAS,
  // not the target-byte CAS used by resumedFilePaths. Checkpointed mismatches remain conflicts.
  const effectiveFileConflicts = baselineGenerationConflicts(fileConflicts, checkpointedBaselineConflicts, [...resumedFilePaths, ...pendingBaselinePaths]);
  if (changedZones?.length || (mode === 'additive' && terrariumConflicts.length) || effectiveFileConflicts.length) {
    return {
      ok: false,
      status: 409,
      body: {
        error: 'Restore has conflicts. Use the job preview results and resolve them before applying.',
        code: 'RESTORE_CONFLICT',
        terrarium_conflicts: [...new Set([...terrariumConflicts, ...(changedZones || [])].map(item => item.id))],
        file_conflicts: effectiveFileConflicts.map(item => item.path)
      }
    };
  }
  return { ok: true, existingRegistry, preview, resumedFilePaths, absentBaselinePaths, comparisonEntries: resumedPreparedPlan?.entries };
}

module.exports = {
  verifyRestoreJobUploadForApply,
  buildRestoreJobConflictCheck,
  isRestoreObservationPath,
  isLinkedLedger
};
