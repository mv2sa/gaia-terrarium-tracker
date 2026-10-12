'use strict';

const { previewKeeperContinuityArchive } = require('../continuity-archive');

async function previewContinuityJob(job, uploadPath, continuityService) {
  if (!continuityService) {
    throw Object.assign(new Error('Keeper continuity service is unavailable.'), {
      code: 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE',
      status: 500
    });
  }
  const preview = await previewKeeperContinuityArchive(uploadPath, continuityService);
  const publicPreview = {
    source: 'keeper_continuity_restore_preview',
    live_writes_performed: false,
    archive_scope: 'keeper_continuity',
    event_count: preview.eventCount,
    additions: preview.added.length,
    no_ops: preview.noOps.length,
    conflicting_ids: preview.conflicts.map(event => event.event_id),
    result_count: preview.added.length + preview.noOps.length + preview.conflicts.length
  };
  job.continuityPreview = publicPreview;
  job.continuityPlan = {
    archive_sha256: job.sha256,
    archive_scope: 'keeper_continuity',
    event_count: preview.eventCount
  };
  return publicPreview;
}

async function applyContinuityJob(job, uploadPath, { continuityService, nowFn, persistJob, beforeMutation }) {
  // The complete archive and fresh-authority preflight is deliberately before the
  // irreversible checkpoint.  In particular, an interrupted record from an older
  // process may be resumed without a checkpoint, but it must not acquire one until
  // this current-authority check has passed. applyMergeAtBoundary repeats the decisive
  // conflict/capacity check under the authority lock and persists the checkpoint inside
  // that same lock immediately before the authority write.
  const preflight = await previewKeeperContinuityArchive(uploadPath, continuityService);
  if (preflight.conflicts.length) {
    throw Object.assign(new Error(`Keeper continuity conflict: event_id "${preflight.conflicts[0].event_id}" already exists with different content.`), {
      code: 'KEEPER_CONTINUITY_CONFLICT',
      conflicts: preflight.conflicts,
      beforeBoundary: true
    });
  }
  if (preflight.wouldExceedCap) {
    throw Object.assign(new Error('Keeper continuity cap exceeded: merging would exceed the 10,000-event cap.'), {
      code: 'KEEPER_CONTINUITY_CAP_EXCEEDED',
      beforeBoundary: true
    });
  }

  let boundaryPersisted = job.continuityCheckpoint?.phase === 'roll_forward_boundary';
  let result;
  try {
    result = await continuityService.applyMergeAtBoundary(preflight.events, async () => {
      beforeMutation?.();
      if (job.continuityCheckpoint?.phase !== 'roll_forward_boundary') {
        const checkpoint = { phase: 'roll_forward_boundary', at: nowFn() };
        persistJob({ ...job, status: 'applying', mode: 'additive', continuityCheckpoint: checkpoint });
        job.status = 'applying';
        job.mode = 'additive';
        job.continuityCheckpoint = checkpoint;
      } else {
        job.status = 'applying';
        job.mode = 'additive';
      }
      boundaryPersisted = true;
    });
  } catch (error) {
    if (!boundaryPersisted) error.beforeBoundary = true;
    throw error;
  }
  job.continuityCheckpoint = { phase: 'publication', at: nowFn() };
  job.status = 'applied';
  job.appliedAt = nowFn();
  job.error = null;
  job.result = {
    success: true,
    job_id: job.id,
    archive_scope: 'keeper_continuity',
    event_count: job.continuityPreview.event_count,
    additions: result.added,
    no_ops: result.noOps,
    result_count: result.added + result.noOps
  };
  persistJob(job);
  return job.result;
}

module.exports = {
  previewContinuityJob,
  applyContinuityJob
};
