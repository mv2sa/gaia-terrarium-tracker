'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const request = require('supertest');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createBackupRouter } = require('../routes/backup');
const backupRouteHelpers = require('../routes/backup/helpers');
const { createStrictManagedBackupKeys, mountOwnerBackup, selectionFor } = require('./helpers/backup-managed-owner-test-harness');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const fixtures = createRoutesBackupFixtures('backup_managed_export_route_guards');
const passphrase = Buffer.from('A'.repeat(43), 'utf8');
const selection = selectionFor(passphrase);
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const JOB_ID = '00000000-0000-4000-8000-000000000901';
const CONSUMER_ID = '00000000-0000-4000-8000-000000000902';

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'export-staging');
  const destinationRoot = createPrivateDirectory(root, 'registered-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot, terrariumDir };
}

async function createPortableV2Archive(roots, jobId = JOB_ID) {
  const paths = exportJobFilePaths(roots.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.readyPath, scratchDir: paths.scratchDir });
  return { paths, archive };
}

function makeJob(jobId, archive) {
  return { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection,
    counts: { files_processed: 2, files_total: 2 }, bytes: { processed: 0, total: 0, archive: archive.size },
    currentItem: null, excludedRoots: [], createdAt: 1, startedAt: 2, finishedAt: 2000,
    filename: 'generated-backup.zip', sha256: archive.sha256, path: archive.path, error: null,
    pendingCleanupPaths: [], exportArtifactEvidence: null };
}

function createRouter(roots, artifacts, jobs) {
  const deps = fixtures.backupDeps({ notesDir: roots.notesDir,
    env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
    backupExportJobs: jobs, backupExportState: { activeJobId: null }, backupExportArtifacts: artifacts,
    loadRegistry: () => REGISTRY, saveRegistry: jest.fn(), getRegistryTerrariums: registry => registry.terrariums });
  const router = createBackupRouter(deps);
  const app = express();
  app.use(express.json());
  app.use(router);
  return { app, router, client: request(app) };
}

function pauseHttpAfterFirstChunk(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, response => {
      const chunks = [];
      let paused = false;
      response.on('data', chunk => {
        chunks.push(chunk);
        if (!paused) { paused = true; response.pause(); resolve({ response, chunks }); }
      });
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('Generated HTTP download was aborted.')));
    });
    req.once('error', reject);
  });
}

async function drainPausedHttp(response, chunks) {
  if (!response.readableEnded) {
    const ended = once(response, 'end');
    response.resume();
    await ended;
  }
  return Buffer.concat(chunks);
}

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

test('explicit failed-job cleanup remains fenced while a durable destination source hold exists', () => {
  const file = path.join(fixtures.testDir, 'generated-held-export.zip');
  fs.writeFileSync(file, 'generated-source');
  const job = { id: 'generated-job', pendingCleanupPaths: [{ kind: 'file', path: file }] };
  expect(backupRouteHelpers.attemptExportJobCleanup(job, { error: jest.fn() }, {
    isSourcePreserved: () => true
  })).toBe(false);
  expect(fs.existsSync(file)).toBe(true);
  expect(backupRouteHelpers.attemptExportJobCleanup(job, { error: jest.fn() })).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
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
      manifest: { version: 2, archive_scope: 'selective', selection: { terrariums: ['primary'], categories: ['core'] }, categories: ['core'],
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
      expected_revision: null, media_ids: [], sensitive_media_acknowledged: true });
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
      expected_revision: null, media_ids: ['unrecognized-media'], sensitive_media_acknowledged: true });
  expect(invalid.status).toBe(400);
  const invalidTerrarium = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: '', resident_id: 'resident-1',
      expected_revision: null, media_ids: [], sensitive_media_acknowledged: true });
  const invalidResident = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: '',
      expected_revision: null, media_ids: [], sensitive_media_acknowledged: true });
  expect(invalidTerrarium.status).toBe(400);
  expect(invalidResident.status).toBe(400);
  const accepted = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      expected_revision: null, media_ids: ['resident-reference:profile'], sensitive_media_acknowledged: true });
  expectedJobId = accepted.body.job_id;
  const concurrent = await client.post('/api/backup/export/jobs/protected-resident-profile')
    .set('x-c07-test-owner', 'owner').send({ terrarium_id: 'primary', resident_id: 'resident-1',
      expected_revision: null, media_ids: ['resident-reference:profile'], sensitive_media_acknowledged: true });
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


test('route TTL and explicit failed-job cleanup honor a durable source hold', async () => {
  const roots = prepareRoots('route-durable-source-hold');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, backupExportJobs: jobs, nowFn: () => 10_000 });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    const evidence = artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    const destinationStat = fs.lstatSync(roots.destinationRoot);
    artifacts.destinationJournal.createAttempt(destinationAttemptRecord({ attemptId: CONSUMER_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000907', sourceJobId: JOB_ID,
      sourceSha256: archive.sha256, sourceBytes: archive.size, sourceIdentity: evidence.identity,
      destinationIdentity: { dev: destinationStat.dev, ino: destinationStat.ino,
        uid: destinationStat.uid, mode: destinationStat.mode & 0o7777, mountFingerprint: null } }));
    job.pendingCleanupPaths = [{ kind: 'file', path: archive.path }];
    expect(backupRouteHelpers.attemptExportJobCleanup(job, { error: jest.fn() }, {
      isSourcePreserved: artifacts.isSourcePreserved
    })).toBe(false);
    expect(fs.existsSync(archive.path)).toBe(true);

    const { router } = createRouter(roots, artifacts, jobs);
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(archive.path)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('multiple provider consumers release independently and keep TTL cleanup fenced until the final close', async () => {
  const roots = prepareRoots('multiple-provider-consumers');
  let safeToRemove = false;
  let first;
  let second;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, backupExportJobs: jobs, nowFn: () => 10_000 });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    const { router } = createRouter(roots, artifacts, jobs);
    first = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    second = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: '00000000-0000-4000-8000-000000000905' });
    await first.release();
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(true);
    router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(archive.path)).toBe(true);
    await second.release();
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(false);
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(false);
    expect(fs.existsSync(archive.path)).toBe(false);
    safeToRemove = true;
  } finally {
    if (first) { try { await first.release(); } catch (_) { /* Keep the generated root if close is uncertain. */ } }
    if (second) { try { await second.release(); } catch (_) { /* Keep the generated root if close is uncertain. */ } }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('HTTP download, destination lease, and TTL cleanup retain one archive until both readers close', async () => {
  const roots = prepareRoots('concurrent-readers');
  let safeToRemove = false;
  let server;
  let response;
  let lease;
  try {
    const largeGeneratedBytes = crypto.randomBytes(2 * 1024 * 1024);
    fs.writeFileSync(path.join(roots.terrariumDir, 'generated-payload.bin'), largeGeneratedBytes, { mode: 0o600 });
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({
      env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
      notesDir: roots.notesDir, backupExportJobs: jobs, nowFn: () => 10_000
    });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots);
    const job = makeJob(JOB_ID, archive);
    job.finishedAt = 20_000;
    artifacts.registerSettled(job, archive);
    jobs.set(job.id, job);
    const { app, router } = createRouter(roots, artifacts, jobs);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const port = server.address().port;
    const paused = await pauseHttpAfterFirstChunk(`http://127.0.0.1:${port}/api/backup/export/jobs/${JOB_ID}/download`);
    response = paused.response;
    router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(archive.path)).toBe(true);
    expect(job.status).toBe('downloaded');
    expect(job.downloadStream).toBeTruthy();
    const downloadClosed = once(job.downloadStream, 'close');

    lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    lease.stream.pause();
    expect(archive.size).toBeGreaterThan(1024 * 1024);
    expect(lease.stream.readableHighWaterMark).toBe(128 * 1024);
    const downloaded = await drainPausedHttp(response, paused.chunks);
    expect(downloaded.length).toBe(archive.size);
    expect(crypto.createHash('sha256').update(downloaded).digest('hex')).toBe(archive.sha256);
    await downloadClosed;
    router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(archive.path)).toBe(true);

    const transferHash = crypto.createHash('sha256');
    let transferBytes = 0;
    lease.stream.resume();
    for await (const chunk of lease.stream) { transferHash.update(chunk); transferBytes += chunk.length; }
    await lease.closed;
    await lease.release();
    expect(transferBytes).toBe(archive.size);
    expect(transferHash.digest('hex')).toBe(archive.sha256);
    router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(archive.path)).toBe(false);
    safeToRemove = true;
  } finally {
    if (response && !response.destroyed && !response.readableEnded) response.destroy();
    if (lease) {
      try { await lease.release(); } catch (_) { /* Retain the generated fixture if closure is uncertain. */ }
    }
    if (server) await new Promise(resolve => server.close(resolve));
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
}, 20_000);

test('reader close callback EIO retains the source descriptor and refuses every cleanup path', async () => {
  const roots = prepareRoots('reader-close-eio');
  let safeToRemove = false;
  let readerFd;
  let expectedSourceIdentity;
  try {
    let closeCalls = 0;
    let closeFd;
    const failClose = (fd, callback) => {
      closeCalls++;
      closeFd = fd;
      setImmediate(() => callback(Object.assign(new Error('generated reader close fault'), { code: 'EIO' })));
    };
    const apiFs = Object.create(fs);
    apiFs.close = failClose;
    apiFs.read = (fd, buffer, offset, length, position, callback) => {
      readerFd = fd;
      return fs.read(fd, buffer, offset, length, position, callback);
    };
    apiFs.createReadStream = (name, options) => {
      readerFd = options.fd;
      if (options.fs) return fs.createReadStream(name, options);
      const streamFs = Object.create(fs);
      streamFs.close = failClose;
      return fs.createReadStream(name, { ...options, fs: streamFs });
    };
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, fs: apiFs, backupExportJobs: jobs,
      nowFn: () => 10_000 });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    const evidence = artifacts.registerSettled(job, archive);
    expectedSourceIdentity = evidence.identity;
    jobs.set(JOB_ID, job);
    const destinationStat = fs.lstatSync(roots.destinationRoot);
    artifacts.destinationJournal.createAttempt(destinationAttemptRecord({ attemptId: CONSUMER_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000907', sourceJobId: JOB_ID,
      sourceSha256: archive.sha256, sourceBytes: archive.size, sourceIdentity: evidence.identity,
      destinationIdentity: { dev: destinationStat.dev, ino: destinationStat.ino,
        uid: destinationStat.uid, mode: destinationStat.mode & 0o7777, mountFingerprint: null } }));
    const { router } = createRouter(roots, artifacts, jobs);
    const lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    lease.stream.pause();
    const streamClosed = new Promise(resolve => lease.stream.once('close', resolve));
    let bytesRead = 0;
    lease.stream.on('data', chunk => { bytesRead += chunk.length; });
    lease.stream.resume();
    await streamClosed;
    const closed = await lease.closed;
    const releasePromise = lease.release();
    expect(lease.release()).toBe(releasePromise);
    const released = await releasePromise;
    const actual = fs.fstatSync(readerFd);
    const stillOpen = actual.isFile() && actual.dev === evidence.identity.dev && actual.ino === evidence.identity.ino;
    job.pendingCleanupPaths = [{ kind: 'file', path: archive.path }];
    const explicitCleanup = backupRouteHelpers.attemptExportJobCleanup(job, { error: jest.fn() }, {
      isSourcePreserved: artifacts.isSourcePreserved
    });
    router.cleanupBackupExportJobs(Infinity);
    const observed = { closeCalls, closeFdMatches: closeFd === readerFd, bytesRead, closed, released, stillOpen,
      hold: artifacts.isSourcePreserved(JOB_ID), explicitCleanup,
      jobStillPresent: jobs.has(JOB_ID), sourceExists: fs.existsSync(archive.path) };
    expect(observed).toEqual({ closeCalls: 1, closeFdMatches: true, bytesRead: archive.size,
      closed: { closed: false }, released: { closed: false, released: false }, stillOpen: true,
      hold: true, explicitCleanup: false, jobStillPresent: true, sourceExists: true });
    expect(artifacts.state().sourceConsumers).toBe(1);
    expect(artifacts.destinationJournal.holdsSourceJob(JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    if (readerFd !== undefined) {
      try {
        const current = fs.fstatSync(readerFd);
        if (expectedSourceIdentity && current.isFile() && current.dev === expectedSourceIdentity.dev &&
            current.ino === expectedSourceIdentity.ino) {
          fs.closeSync(readerFd);
          safeToRemove = true;
        }
      } catch (error) { if (error?.code !== 'EBADF') throw error; }
    }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
}, 20_000);
