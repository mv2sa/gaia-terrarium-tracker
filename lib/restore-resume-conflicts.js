'use strict';

function baselineGenerationConflicts(files, checkpointedConflicts, authorizedJsonPaths) {
  const terrariums = new Set(authorizedJsonPaths
    .filter(filePath => String(filePath).replace(/\\/g, '/').endsWith('/enclosure_baseline.json'))
    .map(filePath => String(filePath).replace(/\\/g, '/').split('/')[1]));
  return files.filter(file => {
    const match = String(file.path).replace(/\\/g, '/').match(/^notes\/([^/]+)\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/);
    return checkpointedConflicts.has(file.path) || !match || !terrariums.has(match[1]);
  });
}

function missingBaselineAuthorization(job) {
  return {
    ok: false,
    status: 409,
    body: job.status === 'interrupted'
      ? {
          error: 'This interrupted restore job is missing its persisted baseline authorization. Abort it and re-preview before applying again.',
          code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED',
          job_id: job.id
        }
      : {
          error: 'This restore job is missing its persisted baseline authorization. Re-preview the job before applying it.',
          code: 'RESTORE_JOB_REPREVIEW_REQUIRED',
          job_id: job.id
        }
  };
}

module.exports = { baselineGenerationConflicts, missingBaselineAuthorization };
