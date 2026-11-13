'use strict';

const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { createBackupRouter } = require('../routes/backup');
const backupRouteHelpers = require('../routes/backup/helpers');
const { createStrictManagedBackupKeys, mountOwnerBackup, selectionFor } = require('./helpers/backup-managed-owner-test-harness');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const fixtures = createRoutesBackupFixtures('backup_managed_export_route_guards');
const passphrase = Buffer.from('A'.repeat(43), 'utf8');
const selection = selectionFor(passphrase);

beforeEach(() => fixtures.resetFixtures());
afterEach(() => jest.restoreAllMocks());
afterAll(() => fixtures.cleanTestDir());

function createExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) {
      const task = new Promise((resolve, reject) => setImmediate(() => {
        try { Promise.resolve(fn()).then(resolve, reject); }
        catch (error) { reject(error); }
      }));
      pending.push(task);
      return task;
    },
    async settle() { await Promise.all(pending); }
  };
}

function createManualExportDispatchQueue() {
  const pending = [];
  return {
    setImmediateFn(fn) { pending.push(fn); },
    async settle() { await Promise.all(pending.splice(0).map(fn => Promise.resolve().then(fn))); }
  };
}

function exportRequest(client, encryption = selection, extra = {}) {
  return client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner')
    .send({ format_version: 2, terrariums: ['primary'], categories: ['core'], ...extra, encryption });
}

test('backup route bookkeeping helpers preserve safe failure metadata and staging TTL defaults', () => {
  const completion = { bytes: { archive: 0 } };
  backupRouteHelpers.markExportJobCompletionUncertain(completion, {}, '/generated/ready.zip', 1234);
  expect(completion).toMatchObject({ path: '/generated/ready.zip', sha256: null, finishedAt: 1234,
    error: { code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' }, preserveArtifactEvidence: true });
  expect(completion.bytes.archive).toBe(0);

  const preflight = { code: 'BACKUP_EXPORT_PREFLIGHT_FAILED', generated: true };
  const preserved = { bytes: { archive: 0 } };
  backupRouteHelpers.markExportJobPreservedFailure(preserved, { cause: { preflight } },
    error => ({ code: error.cause.preflight.code }), '/generated/preserved.zip', 2345);
  expect(preserved).toMatchObject({ preflight, path: '/generated/preserved.zip', finishedAt: 2345,
    error: { code: preflight.code }, preserveArtifactEvidence: true });

  const measuredTtls = [];
  const factory = options => {
    measuredTtls.push(options.ttlMs);
    return createBackupManagedExportStaging(options);
  };
  const stageRoot = ttl => path.join(fixtures.testDir, `route-helper-staging-${ttl}`);
  const invalidDirectory = backupRouteHelpers.initializeBackupExportStaging({
    env: { BACKUP_EXPORT_STAGING_DIR: stageRoot('default'), BACKUP_EXPORT_JOB_TTL_MS: 'invalid' },
    notesDir: fixtures.notesDir
  });
  expect(invalidDirectory.managedExportStaging.state().initialized).toBe(true);
  for (const [ttl, expected] of [['250', 250], ['-1', 15 * 60 * 1000]]) {
    const initialized = backupRouteHelpers.initializeBackupExportStaging({
      env: { BACKUP_EXPORT_STAGING_DIR: stageRoot(ttl), BACKUP_EXPORT_JOB_TTL_MS: ttl },
      notesDir: fixtures.notesDir, managedExportStagingFactory: factory
    });
    expect(initialized.managedExportStaging.state().initialized).toBe(true);
    expect(measuredTtls.at(-1)).toBe(expected);
  }
  const serialized = backupRouteHelpers.serializeBackupExportJob({ id: 'generated-job', status: 'failed', phase: 'failed',
    counts: {}, bytes: {}, currentItem: null, excludedRoots: [], createdAt: 1, finishedAt: null, error: null });
  expect(Number.isFinite(serialized.elapsed_ms)).toBe(true);
});

test.each(['returned false', 'threw'])('scheduled cleanup reports managed orphan cleanup when it %s', outcome => {
  const stagingFactory = options => {
    const staging = createBackupManagedExportStaging(options);
    return { ...staging, cleanupExpired() {
      if (outcome === 'threw') throw new Error('generated cleanup I/O fault');
      return false;
    } };
  };
  const deps = fixtures.backupDeps({ managedExportStagingFactory: stagingFactory });
  const router = createBackupRouter(deps);
  router.cleanupBackupExportJobs();
  expect(deps.logger.error.mock.calls.map(call => call[0])).toContain(
    '[backup/export/jobs] Managed orphan cleanup remains uncertain.');
});

test('a removed selective export job cannot invoke its deferred producer', async () => {
  const dispatch = createManualExportDispatchQueue();
  const writer = jest.fn(createBackupArchiveToFile);
  const { client, router } = mountOwnerBackup(fixtures, { createBackupArchiveToFile: writer,
    setImmediateFn: dispatch.setImmediateFn });
  const accepted = await client.post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['primary'], categories: ['core']
  });
  expect(accepted.status).toBe(202);
  router.backupExportJobs.delete(accepted.body.job_id);
  await dispatch.settle();
  expect(writer).not.toHaveBeenCalled();
});

test('plain export progress is normalized and preserved through the public job route', async () => {
  const dispatch = createManualExportDispatchQueue();
  let router, expectedJobId, observedProgress;
  const writer = jest.fn(async options => {
    options.onProgress({ phase: 'hashing', filesProcessed: 2, filesTotal: 3,
      bytesProcessed: 9, bytesTotal: 12, currentItem: '../generated/private',
      excludedRoots: [{ root: '../generated/private', reason: 'fixture' }] });
    const activeJob = router.backupExportJobs.get(expectedJobId);
    observedProgress = { currentItem: activeJob.currentItem, excludedRoots: activeJob.excludedRoots,
      counts: activeJob.counts, bytes: activeJob.bytes };
    return { path: options.destPath, sha256: 'a'.repeat(64), size: 12,
      manifest: { archive_scope: 'selective', selection: { terrariums: ['primary'] }, categories: ['core'],
        omissions: [], exclusions_summary: [], files: [{ candidate_filter: { unclassified: {
          oversize: 1, invalid_utf8: 0, unparseable: 0
        } } }] } };
  });
  const mounted = mountOwnerBackup(fixtures, { createBackupArchiveToFile: writer,
    setImmediateFn: dispatch.setImmediateFn });
  router = mounted.router;
  const accepted = await mounted.client.post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['primary'], categories: ['core']
  });
  expectedJobId = accepted.body.job_id;
  router.backupExportState.activeJobId = 'generated-other-active-job';
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job.error?.code || null).toBeNull();
  expect(job.status).toBe('ready');
  expect(observedProgress).toEqual({ currentItem: '[redacted]',
    excludedRoots: [{ root: '[redacted]', reason: 'fixture' }],
    counts: { files_processed: 2, files_total: 3 }, bytes: { processed: 9, total: 12, archive: 0 } });
  expect(job.bytes.archive).toBe(12);
  expect(job.unclassifiedCounts).toEqual({ oversize: 1, invalid_utf8: 0, unparseable: 0 });
  expect(router.backupExportState.activeJobId).toBe('generated-other-active-job');
});

test('a removed protected export job cannot invoke its deferred producer', async () => {
  const dispatch = createManualExportDispatchQueue();
  const writer = jest.fn();
  const { client, router } = mountOwnerBackup(fixtures, { createProtectedResidentArchive: writer,
    protectedResidentProfileGroup: { profileService: {}, mediaService: {} },
    setImmediateFn: dispatch.setImmediateFn });
  const accepted = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      media_ids: [], sensitive_media_acknowledged: true });
  expect(accepted.status).toBe(202);
  router.backupExportJobs.delete(accepted.body.job_id);
  await dispatch.settle();
  expect(writer).not.toHaveBeenCalled();
});

test('protected archive progress updates the existing job without exposing unsafe names', async () => {
  const dispatch = createManualExportDispatchQueue();
  let router, expectedJobId, observedProgress;
  const writer = jest.fn(async options => {
    options.onProgress({ phase: 'archiving', filesProcessed: 1, filesTotal: 1,
      bytesProcessed: 4, bytesTotal: 4, currentItem: '../generated/private', excludedRoots: [] });
    const activeJob = router.backupExportJobs.get(expectedJobId);
    observedProgress = { currentItem: activeJob.currentItem, counts: activeJob.counts, bytes: activeJob.bytes };
    return { path: options.destPath, sha256: 'b'.repeat(64), size: 4,
      subject: { terrarium_id: 'primary', resident_id: 'resident-1' }, omissions: [] };
  });
  const { client, router: mountedRouter } = mountOwnerBackup(fixtures, { createProtectedResidentArchive: writer,
    protectedResidentProfileGroup: { profileService: {}, mediaService: {} }, setImmediateFn: dispatch.setImmediateFn });
  router = mountedRouter;
  const invalid = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      media_ids: ['unrecognized-media'], sensitive_media_acknowledged: true });
  expect(invalid.status).toBe(400);
  const invalidTerrarium = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: '', resident_id: 'resident-1',
      media_ids: [], sensitive_media_acknowledged: true });
  const invalidResident = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: '',
      media_ids: [], sensitive_media_acknowledged: true });
  expect(invalidTerrarium.status).toBe(400);
  expect(invalidResident.status).toBe(400);
  const accepted = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      media_ids: ['resident-reference:profile'], sensitive_media_acknowledged: true });
  expectedJobId = accepted.body.job_id;
  const concurrent = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      media_ids: ['resident-reference:profile'], sensitive_media_acknowledged: true });
  expect(concurrent.status).toBe(409);
  router.backupExportState.activeJobId = 'generated-other-active-job';
  await dispatch.settle();
  const job = router.backupExportJobs.get(accepted.body.job_id);
  expect(job.error?.code || null).toBeNull();
  expect(job.status).toBe('ready');
  expect(observedProgress).toEqual({ currentItem: '[redacted]',
    counts: { files_processed: 1, files_total: 1 }, bytes: { processed: 4, total: 4, archive: 0 } });
  expect(job.bytes.archive).toBe(4);
  expect(writer).toHaveBeenCalledTimes(1);
  expect(router.backupExportState.activeJobId).toBe('generated-other-active-job');
});

test('Owner export authority guard blocks Keeper and demo contexts before managed key selection', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const dispatch = createExportDispatchQueue();
  const writer = jest.fn(createBackupArchiveToFile);
  const principal = { role: 'keeper', demo: false };
  const authorizeOwner = jest.fn(req => req.auth?.user?.role === 'owner');
  const router = createBackupRouter(fixtures.backupDeps({ backupKeys: keys.service, authorizeOwner,
    createBackupArchiveToFile: writer, setImmediateFn: dispatch.setImmediateFn }));
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req, _res, next) => {
    req.auth = { user: { role: principal.role } };
    req.testOwner = { authenticated: true, role: principal.role === 'owner' ? 'Owner' : 'Keeper',
      demo: principal.demo, sessionLive: true };
    if (principal.demo) req.tPaths = { demo: true };
    next();
  });
  app.use(router);
  const client = request(app);
  const body = { format_version: 2, terrariums: ['primary'], categories: ['core'], encryption: selection };
  const keeper = await client.post('/api/backup/export/jobs').send(body);
  expect(keeper.status).toBe(403);
  expect(keeper.body.code).toBe('OWNER_AUTHORITY_REQUIRED');
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(router.backupExportJobs.size).toBe(0);

  principal.role = 'owner';
  principal.demo = true;
  const demo = await client.post('/api/backup/export/jobs').send(body);
  expect(demo.status).toBe(403);
  expect(demo.body.code).toBe('OWNER_AUTHORITY_REQUIRED');
  expect(authorizeOwner).toHaveBeenCalledTimes(1);
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(router.backupExportJobs.size).toBe(0);
  expect(writer).not.toHaveBeenCalled();

  principal.demo = false;
  const owner = await client.post('/api/backup/export/jobs').send(body);
  expect(owner.status).toBe(202);
  await dispatch.settle();
  expect(router.backupExportJobs.get(owner.body.job_id).status).toBe('ready');
  expect(authorizeOwner).toHaveBeenCalledTimes(2);
  expect(keys.state.calls.selectExport).toHaveLength(1);
  expect(writer).toHaveBeenCalledTimes(1);
}, 15000);

test('Owner export authority guard fails closed for an authenticated request without an owner collaborator', async () => {
  const keys = createStrictManagedBackupKeys({ selection, passphrase });
  const router = createBackupRouter(fixtures.backupDeps({ backupKeys: keys.service }));
  const app = express();
  app.use(express.json({ limit: '50mb' }));
  app.use((req, _res, next) => { req.auth = { user: { role: 'owner' } }; next(); });
  app.use(router);
  const response = await request(app).post('/api/backup/export/jobs').send({
    format_version: 2, terrariums: ['primary'], categories: ['core'], encryption: selection
  });
  expect(response.status).toBe(403);
  expect(response.body.code).toBe('OWNER_AUTHORITY_REQUIRED');
  expect(keys.state.calls.selectExport).toHaveLength(0);
  expect(router.backupExportJobs.size).toBe(0);
});
