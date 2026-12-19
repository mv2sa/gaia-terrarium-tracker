'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { makeQuotaError } = require('../lib/backup-selective-quota');
const fixture = createRoutesBackupFixtures('temp_backup_v2_error_closure');
beforeEach(fixture.resetFixtures);
afterAll(fixture.cleanTestDir);

async function failedJob(error) {
  const { client } = fixture.mountedBackup({ createBackupArchiveToFile: async () => { throw error; } });
  const accepted = await client.post('/api/backup/export/jobs').send({ format_version: 2 });
  expect(accepted.status).toBe(202);
  const result = await client.get(`/api/backup/export/jobs/${accepted.body.job_id}`);
  expect(result.body.status).toBe('failed');
  return result.body.error;
}

test('preserves selected measured breakdowns through a cleanup AggregateError cause', async () => {
  const primary = makeQuotaError('archive_size', {
    total_bytes: 12, archive_bytes: 24, category_totals: { core: 12 }, terrarium_totals: { primary: 12 }
  }, { categories: ['core'], terrariums: ['primary'] });
  const error = new AggregateError([primary, new Error('Synthetic cleanup failure')], 'Synthetic wrapped failure', { cause: primary });
  const result = await failedJob(error);
  expect(result).toMatchObject({ code: 'BACKUP_V2_LIMIT_EXCEEDED', limit: 'archive_size', details: { total_bytes: 12, archive_bytes: 24, category_totals: { core: 12 }, terrarium_totals: { primary: 12 } } });
});

test('malformed optional breakdown values cannot introduce host data into the public error', async () => {
  const error = { code: 'BACKUP_V2_LIMIT_EXCEEDED', details: { total_bytes: 'private', category_totals: null, terrarium_totals: null }, limit: 1 };
  const result = await failedJob(error);
  expect(result).toEqual({ code: 'BACKUP_V2_LIMIT_EXCEEDED', message: 'Backup selection exceeds archive limits.', details: { total_bytes: 0, category_totals: {}, terrarium_totals: {} } });
});

test.each([undefined, '/broken~escape', '/'+ 'x'.repeat(513)])('does not disclose an invalid registry location %p', async pointer => {
  const result = await failedJob({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer });
  expect(result.code).toBe('REGISTRY_NUMBER_NOT_REPRESENTABLE');
  expect(result.pointer).toBeUndefined();
});

test.each(['', '/terrariums/0/custom~1field~0'])('retains a well-formed bounded registry pointer %p without its value', async pointer => {
  const result = await failedJob({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE', pointer, value: 'private value' });
  expect(result.pointer).toBe(pointer);
  expect(result.value).toBeUndefined();
});

test('a queued selection stays visible but cannot authorize download without producer scope', async () => {
  const { client } = fixture.mountedBackup({ createBackupArchiveToFile: async ({ destPath }) => ({ path: destPath, size: 1, sha256: 'a'.repeat(64), manifest: {} }) });
  const accepted = await client.post('/api/backup/export/jobs').send({ format_version: 2, terrariums: ['primary'], categories: [] });
  const result = await client.get(`/api/backup/export/jobs/${accepted.body.job_id}`);
  expect(result.body.status).toBe('failed');
  expect((await client.get(`/api/backup/export/jobs/${accepted.body.job_id}/download`)).status).toBe(409);
  expect(result.body.selection).toEqual({ terrariums: ['primary'], categories: ['core'] });
});

test.each([undefined, { archive_scope: 'selective' }])('retains the requested selection but withholds an unverified archive when metadata is %p', async manifest => {
  const { client } = fixture.mountedBackup({ createBackupArchiveToFile: async ({ destPath }) => ({ path: destPath, size: 1, sha256: 'a'.repeat(64), manifest }) });
  const accepted = await client.post('/api/backup/export/jobs');
  const result = await client.get(`/api/backup/export/jobs/${accepted.body.job_id}`);
  expect(result.body.status).toBe('failed');
  expect((await client.get(`/api/backup/export/jobs/${accepted.body.job_id}/download`)).status).toBe(409);
  expect(result.body.selection).toEqual({
    categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'],
    terrariums: ['camera-off', 'primary']
  });
});

test('serializes jobs without an archiveScope or without a selection when adapter clears or replaces scope', async () => {
  const { client, deps } = fixture.mountedBackup({
    createBackupArchiveToFile: async ({ destPath }) => ({
      path: destPath,
      size: 1,
      sha256: 'a'.repeat(64),
      manifest: { archive_scope: 'selective' }
    })
  });
  const accepted = await client.post('/api/backup/export/jobs');
  const job = deps.backupExportJobs.get(accepted.body.job_id);
  job.selection = null;
  const selectiveWithoutSelection = await client.get(`/api/backup/export/jobs/${accepted.body.job_id}`);
  expect(selectiveWithoutSelection.body.archive_scope).toBe('selective');
  expect(selectiveWithoutSelection.body.selection).toBeUndefined();

  job.archiveScope = null;
  const unScoped = await client.get(`/api/backup/export/jobs/${accepted.body.job_id}`);
  expect(unScoped.body.archive_scope).toBeUndefined();
  expect(unScoped.body.selection).toBeUndefined();
});
