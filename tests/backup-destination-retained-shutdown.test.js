'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { once } = require('node:events');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { createBackupDestinationJournal, INDEX_FILE } = require('../lib/backup-destination-journal');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupManagedExportStaging, managedExportJobFilePaths } = require('../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createBackupRouter } = require('../routes/backup');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000c01';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000c02';
const DESTINATION_ID = '00000000-0000-4000-8000-000000000c03';
const LEASE_ID = '00000000-0000-4000-8000-000000000c04';
const PASSPHRASE = 'S'.repeat(43);
const SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000c05',
  keyId: '00000000-0000-4000-8000-000000000c06',
  fingerprint: crypto.createHash('sha256').update(PASSPHRASE).digest('hex'), expectedRevision: 3 });
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const routeFixtures = createRoutesBackupFixtures('backup_destination_retained_shutdown');

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const notesRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(notesRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot, terrariumDir };
}

function createProvider(roots, { jobs = new Map(), fsImpl = fs, journal = null, nowFn = () => 2_000,
  managedExportStagingFactory } = {}) {
  const destinationJournal = journal || createBackupDestinationJournal({ stagingDir: roots.stagingDir,
    fs: fsImpl, path, nowFn });
  const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, fs: fsImpl, path, nowFn,
  backupExportJobs: jobs, destinationJournal, managedExportStagingFactory: managedExportStagingFactory || (options =>
    createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn })) });
  provider.initialize();
  return provider;
}

function createRouter(roots, provider, jobs, runtimeLifecycle, fsImpl = fs) {
  const deps = routeFixtures.backupDeps({ fs: fsImpl, notesDir: roots.notesDir,
    env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
    backupExportJobs: jobs, backupExportState: { activeJobId: null }, backupExportArtifacts: provider,
    runtimeLifecycle, nowFn: () => 2_000, clearIntervalFn: jest.fn(),
    setIntervalFn: () => ({ unref() {} }), loadRegistry: () => REGISTRY,
    getRegistryTerrariums: registry => registry.terrariums });
  const router = createBackupRouter(deps);
  const app = express();
  app.use(express.json());
  app.use(router);
  return { app, router };
}

async function createManagedSource(roots, provider, jobs, { jobId = JOB_ID, large = false } = {}) {
  if (large) fs.writeFileSync(path.join(roots.terrariumDir, 'generated-payload.bin'), crypto.randomBytes(2 * 1024 * 1024),
    { mode: 0o600 });
  const paths = provider.managedExportStaging.reserve(jobId, SELECTION);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.archivePath, scratchDir: paths.scratchDir,
    encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } });
  provider.managedExportStaging.publishCompletion({ jobId, selection: SELECTION, archive, completedAt: 1_000 });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: true,
    selection: archive.manifest.selection, encryption: { ...SELECTION }, bytes: { archive: archive.size },
    sha256: archive.sha256, path: archive.path, finishedAt: 1_000, pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated managed source failed settled-artifact registration.');
  jobs.set(jobId, job);
  return { job, archive, evidence, paths };
}

async function createPlainSource(roots, provider, jobs, { jobId = JOB_ID } = {}) {
  const paths = exportJobFilePaths(roots.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.readyPath, scratchDir: paths.scratchDir });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection, encryption: null, bytes: { archive: archive.size },
    sha256: archive.sha256, path: archive.path, finishedAt: 1_000, pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated plain source failed settled-artifact registration.');
  jobs.set(jobId, job);
  return { job, archive, evidence, paths };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function seedVerifiedAttempt(journal, roots, source, { attemptId = ATTEMPT_ID, idempotencyKey = DESTINATION_ID } = {}) {
  const managed = source.job.managedExport === true;
  const record = destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId: source.job.id,
    sourceSha256: source.archive.sha256, sourceBytes: source.archive.size, sourceIdentity: source.evidence.identity,
    sourceKind: managed ? 'managed' : 'plain', sourceSelection: managed ? SELECTION : null,
    destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
  journal.createAttempt(record);
  journal.updateAttempt(attemptId, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const temp = { dev: record.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
    nlink: 1, size: 0 };
  journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity: temp, updatedAt: 1_003 });
  journal.updateAttempt(attemptId, { status: 'copying', phase: 'copying', copiedBytes: source.archive.size,
    tempIdentity: { ...temp, size: source.archive.size }, updatedAt: 1_004 });
  journal.updateAttempt(attemptId, { status: 'verifying', phase: 'readback',
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: 1_005 });
  journal.updateAttempt(attemptId, { phase: 'publication-intent', updatedAt: 1_006 });
  journal.updateAttempt(attemptId, { phase: 'published', tempIdentity: null,
    publishedIdentity: { ...temp, ino: 12, size: source.archive.size }, updatedAt: 1_007 });
  journal.updateAttempt(attemptId, { phase: 'receipt-published',
    receiptIdentity: { ...temp, ino: 13, size: 256 }, verifiedAt: 1_500, updatedAt: 1_008 });
  journal.updateAttempt(attemptId, { status: 'verified', phase: 'complete',
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: 1_009 });
  journal.updateAttempt(attemptId, { sourceHold: false, updatedAt: 1_010 });
  return journal.getAttempt(attemptId);
}

function stagingDescriptors(stagingDir) {
  return fs.readdirSync('/proc/self/fd').flatMap(fd => {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return target === stagingDir || target.startsWith(`${stagingDir}${path.sep}`) ? [{ fd, target }] : [];
    } catch (_) { return []; }
  });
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
      response.once('aborted', () => reject(new Error('Generated managed download was aborted.')));
    });
    req.once('error', reject);
  });
}

async function drainHttp(response) {
  if (!response.readableEnded) {
    const ended = once(response, 'end');
    response.resume();
    await ended;
  }
}

afterAll(() => routeFixtures.cleanTestDir());

test('native resource close drains while preserving the exact quiescent C09 managed source', async () => {
  const roots = prepareRoots('retained-shutdown-positive');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source);
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const before = { archive: fs.readFileSync(source.paths.archivePath), receipt: fs.readFileSync(source.paths.receiptPath),
      index: fs.readFileSync(indexPath), job: JSON.stringify(source.job), attempt: journal.getAttempt(ATTEMPT_ID) };
    expect(before.attempt).toMatchObject({ status: 'verified', phase: 'complete', sourceHold: false,
      sourceKind: 'managed', sourceSha256: source.evidence.sha256, sourceBytes: source.evidence.bytes,
      sourceSelection: SELECTION });
    expect(JSON.parse(before.receipt.toString('utf8'))).toMatchObject({ jobId: JOB_ID,
      selection: SELECTION, archive: { sha256: source.evidence.sha256, size: source.evidence.bytes } });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    expect(provider.canRetainSourceAtShutdown()).toBe(false);
    expect(provider.canRetainSourceAtShutdown('00000000-0000-4000-8000-000000000c07')).toBe(false);

    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    const { router } = createRouter(roots, provider, jobs, runtime);
    expect(router.backupExportArtifacts).toBe(provider);
    const stopped = await runtime.shutdown('SIGTERM');

    expect(stopped).toMatchObject({ status: 'drained', signal: 'SIGTERM', pending: [], failures: [] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(JSON.stringify(source.job)).toBe(before.job);
    expect(fs.readFileSync(source.paths.archivePath)).toEqual(before.archive);
    expect(fs.readFileSync(source.paths.receiptPath)).toEqual(before.receipt);
    expect(fs.readFileSync(indexPath)).toEqual(before.index);
    expect(journal.getAttempt(ATTEMPT_ID)).toEqual(before.attempt);
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(provider.managedExportStaging.getSettledArtifact(JOB_ID, SELECTION)).not.toBeNull();
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    expect(JSON.stringify(source.job)).not.toContain(PASSPHRASE);
    expect(fs.readFileSync(source.paths.receiptPath, 'utf8')).not.toContain(PASSPHRASE);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('native shutdown also retains a quiescent plain source only while its exact C09 barrier remains', async () => {
  const roots = prepareRoots('retained-shutdown-positive-plain');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createPlainSource(roots, provider, jobs);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source);
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const beforeArchive = fs.readFileSync(source.paths.readyPath);
    const beforeIndex = fs.readFileSync(indexPath);
    const beforeJob = JSON.stringify(source.job);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);

    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);
    expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'drained', pending: [], failures: [] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(JSON.stringify(source.job)).toBe(beforeJob);
    expect(fs.readFileSync(source.paths.readyPath)).toEqual(beforeArchive);
    expect(fs.readFileSync(indexPath)).toEqual(beforeIndex);
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('ordinary expired exports still clean their source before native resource close', async () => {
  const roots = prepareRoots('retained-shutdown-ordinary-cleanup');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    const { router } = createRouter(roots, provider, jobs, runtime);
    const file = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    fs.writeFileSync(file, 'generated ordinary expired archive', { mode: 0o600 });
    jobs.set(JOB_ID, { id: JOB_ID, status: 'ready', phase: 'ready', path: file, finishedAt: 1_000,
      pendingCleanupPaths: [] });

    expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'drained', pending: [], failures: [] });
    expect(jobs.has(JOB_ID)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(router.backupExportJobs.size).toBe(0);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a durable source barrier without the requested plain family is not positive retention proof', async () => {
  const roots = prepareRoots('retained-shutdown-plain-family-absent');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createPlainSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    fs.unlinkSync(source.paths.readyPath);

    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a live destination source lease is never classified as shutdown-quiescent', async () => {
  const roots = prepareRoots('retained-shutdown-live-lease');
  let allConsumersClosed = false;
  let lease;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: LEASE_ID });
    lease.stream.pause();
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(provider.state()).toMatchObject({ sourceConsumers: 1 });
    expect(provider.managedExportStaging.state()).toMatchObject({ downloadHolds: 1 });

    expect(await lease.release()).toEqual({ closed: true, released: true });
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Preserve evidence if consumer closure is uncertain. */ } }
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('an active HTTP download is fenced until its real stream close releases C07', async () => {
  const roots = prepareRoots('retained-shutdown-live-http');
  let allConsumersClosed = false;
  let server;
  let response;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs, { large: true });
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    const { app } = createRouter(roots, provider, jobs, runtime);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const paused = await pauseHttpAfterFirstChunk(
      `http://127.0.0.1:${server.address().port}/api/backup/export/jobs/${JOB_ID}/download`);
    response = paused.response;
    const stream = source.job.downloadStream;
    expect(stream).toBeTruthy();
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(provider.managedExportStaging.state()).toMatchObject({ downloadHolds: 1 });
    const closed = once(stream, 'close');
    await drainHttp(response);
    await closed;
    await new Promise(resolve => setImmediate(resolve));
    expect(source.job.downloadStream).toBeUndefined();
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'drained', pending: [], failures: [] });
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (response && !response.destroyed && !response.readableEnded) response.destroy();
    if (server) await new Promise(resolve => server.close(resolve));
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
}, 20_000);

test('reader close uncertainty keeps the C09 source preserved but refuses quiescent shutdown classification', async () => {
  const roots = prepareRoots('retained-shutdown-close-fault');
  let allConsumersClosed = false;
  let readerFd;
  let lease;
  try {
    let closeCalls = 0;
    let expectedSourceIdentity;
    const faultFs = Object.create(fs);
    faultFs.read = (fd, buffer, offset, length, position, callback) => {
      readerFd = fd;
      return fs.read(fd, buffer, offset, length, position, callback);
    };
    faultFs.close = () => {
      closeCalls++;
      throw Object.assign(new Error('generated reader close fault'), { code: 'EIO' });
    };
    faultFs.createReadStream = (name, options) => {
      readerFd = options.fd;
      return fs.createReadStream(name, options);
    };
    const jobs = new Map();
    const provider = createProvider(roots, { jobs, fsImpl: faultFs });
    const source = await createManagedSource(roots, provider, jobs);
    expectedSourceIdentity = source.evidence.identity;
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: LEASE_ID });
    lease.stream.resume();
    await new Promise(resolve => lease.stream.once('close', resolve));
    expect(await lease.closed).toEqual({ closed: false });
    expect(await lease.release()).toEqual({ closed: false, released: false });
    expect(closeCalls).toBe(1);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(provider.state()).toMatchObject({ blocked: true, sourceConsumers: 1 });
    expect(provider.destinationJournal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);

    const descriptor = fs.fstatSync(readerFd);
    expect(descriptor.isFile() && descriptor.dev === expectedSourceIdentity.dev &&
      descriptor.ino === expectedSourceIdentity.ino).toBe(true);
    fs.closeSync(readerFd);
    readerFd = undefined;
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (readerFd !== undefined) {
      try {
        const descriptor = fs.fstatSync(readerFd);
        if (expectedSourceIdentity && descriptor.isFile() && descriptor.dev === expectedSourceIdentity.dev &&
            descriptor.ino === expectedSourceIdentity.ino) fs.closeSync(readerFd);
        allConsumersClosed = true;
      } catch (error) { if (error?.code === 'EBADF') allConsumersClosed = true; }
    }
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('unpreserved actual unlink failure remains a native export-cleanup resource failure', async () => {
  const roots = prepareRoots('retained-shutdown-unlink-failure');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    const { router } = createRouter(roots, provider, jobs, runtime);
    const blockedPath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    fs.mkdirSync(blockedPath, { mode: 0o700 });
    jobs.set(JOB_ID, { id: JOB_ID, status: 'ready', phase: 'ready', path: blockedPath, finishedAt: 1_000,
      pendingCleanupPaths: [] });

    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', pending: [], failures: ['backup:export-cleanup'] });
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.lstatSync(blockedPath).isDirectory()).toBe(true);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(router.backupExportJobs.get(JOB_ID).preserveArtifactEvidence).toBeUndefined();
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('pending temp cleanup prevents retained-source shutdown classification', async () => {
  const roots = prepareRoots('retained-shutdown-pending-temp');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    const pendingTemp = path.join(roots.root, 'generated-pending-temp');
    fs.writeFileSync(pendingTemp, 'pending generated cleanup', { mode: 0o600 });
    source.job.pendingCleanupPaths = [{ kind: 'file', path: pendingTemp }];
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.existsSync(pendingTemp)).toBe(true);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a journal becoming unreadable after startup is rejected by the resource close classifier', async () => {
  const roots = prepareRoots('retained-shutdown-journal-unreadable');
  let allConsumersClosed = false;
  let unreadable = false;
  try {
    const jobs = new Map();
    const baseJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const journal = { ...baseJournal, status() {
      if (unreadable) throw Object.assign(new Error('generated journal read fault'), { code: 'EIO' });
      return baseJournal.status();
    } };
    const provider = createProvider(roots, { jobs, journal });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(journal, roots, source);
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);
    unreadable = true;

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('managed staging uncertainty cannot be waived merely because the source journal is durable', async () => {
  const roots = prepareRoots('retained-shutdown-managed-state-uncertain');
  let allConsumersClosed = false;
  let uncertain = false;
  try {
    const jobs = new Map();
    const managedFactory = options => {
      const manager = createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn: () => 2_000 });
      return { ...manager, state() {
        const current = manager.state();
        return uncertain ? { ...current, blocked: true } : current;
      } };
    };
    const provider = createProvider(roots, { jobs, managedExportStagingFactory: managedFactory });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);
    uncertain = true;

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('shutdown proof rejects missing attempts and a nonterminal attempt view', async () => {
  const roots = prepareRoots('retained-shutdown-attempt-view-uncertain');
  let allConsumersClosed = false;
  let attemptView = 'valid';
  try {
    const jobs = new Map();
    const baseJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const journal = { ...baseJournal, _listSourceReleaseAttempts(jobId) {
      const attempts = baseJournal._listSourceReleaseAttempts(jobId);
      if (attemptView === 'empty') return [];
      if (attemptView === 'nonterminal') return attempts.map(attempt => ({ ...attempt, status: 'accepted' }));
      return attempts;
    } };
    const provider = createProvider(roots, { jobs, journal });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(journal, roots, source);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);

    attemptView = 'nonterminal';
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    attemptView = 'empty';
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a same-size changed C07 receipt no longer matches the cached managed source evidence', async () => {
  const roots = prepareRoots('retained-shutdown-receipt-mismatch');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    const tampered = fs.readFileSync(source.paths.receiptPath);
    tampered[0] = tampered[0] === 0x7b ? 0x5b : 0x7b;
    fs.writeFileSync(source.paths.receiptPath, tampered, { mode: 0o600 });

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(provider.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.readFileSync(source.paths.receiptPath)).toEqual(tampered);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('source identity substitution and a managed temp leaf both refuse shutdown retention', async () => {
  const roots = prepareRoots('retained-shutdown-source-family-uncertain');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    fs.writeFileSync(source.paths.tmpPath, 'generated pending managed temp', { mode: 0o600 });
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    fs.unlinkSync(source.paths.tmpPath);
    fs.writeFileSync(source.paths.archivePath, 'different generated archive identity', { mode: 0o600 });

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(provider.destinationJournal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a mismatched source-root identity refuses positive shutdown classification', async () => {
  const roots = prepareRoots('retained-shutdown-root-mismatch');
  let allConsumersClosed = false;
  let mismatch = false;
  try {
    const jobs = new Map();
    const baseJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const journal = { ...baseJournal, status() {
      const current = baseJournal.status();
      if (!mismatch || !current.stagingIdentity) return current;
      return { ...current, stagingIdentity: { ...current.stagingIdentity, ino: current.stagingIdentity.ino + 1 } };
    } };
    const provider = createProvider(roots, { jobs, journal });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(journal, roots, source);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    mismatch = true;

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('a provider-root close fault fails classification and leaves its descriptor visible for cleanup', async () => {
  const roots = prepareRoots('retained-shutdown-root-close-fault');
  let allConsumersClosed = false;
  let failRootClose = false;
  let leakedRootFd;
  try {
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      let target;
      try { target = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch (_) {}
      if (failRootClose && target === roots.stagingDir) {
        leakedRootFd = fd;
        throw Object.assign(new Error('generated provider-root close fault'), { code: 'EIO' });
      }
      return fs.closeSync(fd);
    };
    const jobs = new Map();
    const provider = createProvider(roots, { jobs, fsImpl: faultFs });
    const source = await createManagedSource(roots, provider, jobs);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    failRootClose = true;

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    const rootStat = fs.lstatSync(roots.stagingDir);
    const leakedStat = fs.fstatSync(leakedRootFd);
    expect(leakedStat.isDirectory() && leakedStat.dev === rootStat.dev && leakedStat.ino === rootStat.ino).toBe(true);
    fs.closeSync(leakedRootFd);
    leakedRootFd = undefined;
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (leakedRootFd !== undefined) {
      try { fs.closeSync(leakedRootFd); allConsumersClosed = true; }
      catch (error) { if (error?.code === 'EBADF') allConsumersClosed = true; }
    }
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('malformed destination journal prevents native shutdown from treating a held source as quiescent', async () => {
  const roots = prepareRoots('retained-shutdown-malformed-journal');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const initial = createProvider(roots, { jobs });
    const source = await createManagedSource(roots, initial, jobs);
    seedVerifiedAttempt(initial.destinationJournal, roots, source);
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    fs.writeFileSync(indexPath, '{malformed generated index', { mode: 0o600 });
    const malformedBytes = fs.readFileSync(indexPath);
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const provider = createProvider(roots, { jobs, journal });
    expect(provider.state()).toMatchObject({ blocked: true, journal: { blocked: true, preserveAll: true } });
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.get(JOB_ID)).toBe(source.job);
    expect(fs.readFileSync(indexPath)).toEqual(malformedBytes);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(provider.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('unknown managed C07 archive remains blocked and cannot be reclassified as quiescent', async () => {
  const roots = prepareRoots('retained-shutdown-managed-uncertain');
  let allConsumersClosed = false;
  try {
    const jobs = new Map();
    const orphanPath = managedExportJobFilePaths(roots.stagingDir, JOB_ID).archivePath;
    fs.writeFileSync(orphanPath, 'unknown generated managed archive', { flag: 'wx', mode: 0o600 });
    jobs.set(JOB_ID, { id: JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective',
      managedExport: true, selection: { terrariums: ['habitat-1'], categories: ['core'] },
      encryption: { ...SELECTION }, bytes: { archive: 32 }, sha256: 'a'.repeat(64), path: orphanPath,
      finishedAt: 1_000, pendingCleanupPaths: [] });
    const provider = createProvider(roots, { jobs });
    expect(provider.managedExportStaging.state()).toMatchObject({ blocked: true });
    const runtime = createRuntimeLifecycle({ timeoutMs: 2_000, cancelReserveMs: 100 });
    createRouter(roots, provider, jobs, runtime);

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(await runtime.shutdown('SIGTERM'))
      .toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(orphanPath)).toBe(true);
    expect(provider.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(stagingDescriptors(roots.stagingDir)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (stagingDescriptors(roots.stagingDir).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});
