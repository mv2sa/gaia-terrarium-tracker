'use strict';

const { baselineGenerationConflicts, missingBaselineAuthorization } = require('../lib/restore-resume-conflicts');

test('generation authorization removes only its own uncheckpointed baseline sibling conflicts', () => {
  const files = [
    'notes/arbitrary/enclosure_baseline.json',
    'notes/arbitrary/enclosure_baseline.txt',
    'notes/arbitrary/enclosure_baseline.txt.regeneration-required',
    'notes/arbitrary/config.json',
    'notes/elsewhere/enclosure_baseline.txt',
    'notes/markdown-only/enclosure_baseline.txt'
  ].map(path => Object.freeze({ path }));
  Object.freeze(files);
  const checkpoints = new Set([files[2].path]);
  const authorized = Object.freeze([
    'notes\\arbitrary\\enclosure_baseline.json',
    'notes/markdown-only/enclosure_baseline.txt'
  ]);
  const conflicts = baselineGenerationConflicts(files, checkpoints, authorized);
  expect(conflicts).toEqual(files.slice(2));
  expect(conflicts[0]).toBe(files[2]);
  expect(checkpoints).toEqual(new Set([files[2].path]));
});

test('without an authorized JSON generation every sibling conflict remains', () => {
  const files = [{ path: 'notes/arbitrary/enclosure_baseline.json' }, { path: 'notes/arbitrary/enclosure_baseline.txt' }];
  expect(baselineGenerationConflicts(files, new Set(), [])).toEqual(files);
});

test.each([
  ['interrupted', 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED', 'This interrupted restore job is missing its persisted baseline authorization. Abort it and re-preview before applying again.'],
  ['previewed', 'RESTORE_JOB_REPREVIEW_REQUIRED', 'This restore job is missing its persisted baseline authorization. Re-preview the job before applying it.']
])('missing authorization for %s preserves its exact recovery response', (status, code, error) => {
  const job = Object.freeze({ id: 'restore-job', status });
  expect(missingBaselineAuthorization(job)).toEqual({
    ok: false,
    status: 409,
    body: { error, code, job_id: job.id }
  });
});
