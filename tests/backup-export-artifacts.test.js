'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createBackupRouter } = require('../routes/backup');
const { serializeBackupExportJob } = require('../routes/backup/helpers');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const fixtures = createRoutesBackupFixtures('backup_export_artifacts');
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const JOB_ID = '00000000-0000-4000-8000-000000000901';
const CONSUMER_ID = '00000000-0000-4000-8000-000000000902';
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key',
  modelId: '00000000-0000-4000-8000-000000000903',
  keyId: '00000000-0000-4000-8000-000000000904',
  fingerprint: crypto.createHash('sha256').update('Q'.repeat(43), 'utf8').digest('hex'),
  expectedRevision: 7 });
const DISPOSABLE_PASSPHRASE = 'Q'.repeat(43);

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'export-staging');
  const destinationRoot = createPrivateDirectory(root, 'registered-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, sourceRoot, notesDir, stagingDir, destinationRoot, terrariumDir };
}

async function createPortableV2Archive(roots, jobId = JOB_ID) {
  const paths = exportJobFilePaths(roots.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({
    notesDir: roots.notesDir,
    registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath,
    destPath: paths.readyPath,
    scratchDir: paths.scratchDir
  });
  return { paths, archive };
}

function makeJob(jobId, archive, { status = 'ready', phase = 'ready' } = {}) {
  return {
    id: jobId, status, phase, archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection,
    counts: { files_processed: 2, files_total: 2 }, bytes: { processed: 0, total: 0, archive: archive.size },
    currentItem: null, excludedRoots: [], createdAt: 1, startedAt: 2, finishedAt: 2000,
    filename: 'generated-backup.zip', sha256: archive.sha256, path: archive.path, error: null,
    pendingCleanupPaths: [], exportArtifactEvidence: null
  };
}

function createRouter(roots, artifacts, jobs) {
  const deps = fixtures.backupDeps({
    notesDir: roots.notesDir,
    env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
    backupExportJobs: jobs,
    backupExportState: { activeJobId: null },
    backupExportArtifacts: artifacts,
    loadRegistry: () => REGISTRY,
    saveRegistry: jest.fn(),
    getRegistryTerrariums: registry => registry.terrariums
  });
  const router = createBackupRouter(deps);
  const app = express();
  app.use(express.json());
  app.use(router);
  return { app, router, client: request(app) };
}

test('artifact provider requires valid wiring and fail-closes delayed journal uncertainty', () => {
  const roots = prepareRoots('provider-wiring');
  let safeToRemove = false;
  try {
    expect(() => createBackupExportArtifacts()).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => createBackupExportArtifacts({ notesDir: roots.notesDir, backupExportJobs: {} }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => createBackupExportArtifacts({ notesDir: roots.notesDir, managedExportStagingFactory: null }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
    expect(() => createBackupExportArtifacts({ notesDir: roots.notesDir, destinationJournal: {} }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));

    const defaulted = createBackupExportArtifacts({ notesDir: roots.notesDir });
    expect(defaulted.exportStagingDir).toBe(path.join(path.dirname(roots.notesDir), 'backup-export-staging'));
    expect(defaulted.initialize().initialized).toBe(true);
    expect(() => defaulted.acquire()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' }));

    const noHoldStaging = path.join(roots.root, 'no-hold-staging');
    fs.mkdirSync(noHoldStaging, { mode: 0o700 });
    fs.chmodSync(noHoldStaging, 0o700);
    const noHoldOrphan = exportJobFilePaths(noHoldStaging, '00000000-0000-4000-8000-000000000908').readyPath;
    fs.writeFileSync(noHoldOrphan, 'generated no-hold legacy orphan', { flag: 'wx', mode: 0o600 });
    const normalStartup = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: noHoldStaging },
      notesDir: roots.notesDir });
    expect(normalStartup.initialize().journal).toMatchObject({ blocked: false, hasSourceHolds: false });
    expect(fs.existsSync(noHoldOrphan)).toBe(false);

    let loads = 0;
    const lateJournal = { loadBeforeCleanup() { if (++loads === 2) throw new Error('generated journal reload fault'); },
      holdsSourceJob: () => false, status: () => ({ blocked: false }), bindStagingIdentity() {},
      getAttempt: () => null, listPending: () => [], reconcileAttempt() {}, sourceForConsumer: () => null };
    const delayed = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, destinationJournal: lateJournal });
    expect(delayed.initialize().blocked).toBe(true);
    expect(delayed.isSourcePreserved(JOB_ID)).toBe(true);

    let throwOnHold = false;
    const uncertainJournal = { loadBeforeCleanup() {}, holdsSourceJob() {
      if (throwOnHold) throw new Error('generated hold lookup fault');
      return false;
    }, status: () => ({ blocked: false }), bindStagingIdentity() {}, getAttempt: () => null,
    listPending: () => [], reconcileAttempt() {}, sourceForConsumer: () => null };
    const uncertain = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: path.join(roots.root, 'uncertain-staging') },
      notesDir: roots.notesDir, destinationJournal: uncertainJournal });
    uncertain.initialize();
    throwOnHold = true;
    expect(uncertain.isSourcePreserved(JOB_ID)).toBe(true);
    expect(uncertain.state().blocked).toBe(true);

    const bindMismatchDir = path.join(roots.root, 'bind-mismatch-staging');
    fs.mkdirSync(bindMismatchDir, { mode: 0o700 });
    fs.chmodSync(bindMismatchDir, 0o700);
    const mismatchedFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      return { ...manager, getRootIdentity() {
        const identity = manager.getRootIdentity();
        return identity ? { ...identity, ino: identity.ino + 1 } : identity;
      } };
    };
    const mismatch = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: bindMismatchDir },
      notesDir: roots.notesDir, managedExportStagingFactory: mismatchedFactory });
    expect(mismatch.initialize().blocked).toBe(true);
    expect(mismatch.isSourcePreserved(JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('one settled portable v2 artifact streams under a descriptor lease and TTL waits for close', async () => {
  const roots = prepareRoots('lease');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({
      env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
      notesDir: roots.notesDir,
      backupExportJobs: jobs,
      nowFn: () => 10_000
    });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots);
    const job = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    const evidence = artifacts.registerSettled(job, archive);
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    expect(serializeBackupExportJob({ ...job, status: 'ready', phase: 'archiving' })).not.toHaveProperty('sha256');
    job.status = 'ready';
    job.phase = 'ready';
    jobs.set(job.id, job);
    expect(evidence).toMatchObject({ jobId: JOB_ID, archiveScope: 'selective', archiveVersion: 2,
      kind: 'plain', sha256: archive.sha256, bytes: archive.size });
    expect(serializeBackupExportJob({ ...job, status: 'running', phase: 'archiving' })).not.toHaveProperty('sha256');
    expect(serializeBackupExportJob({ ...job, status: 'ready', phase: 'archiving' })).not.toHaveProperty('sha256');
    expect(serializeBackupExportJob({ ...job, status: 'ready', phase: 'ready', finishedAt: null })).not.toHaveProperty('sha256');
    expect(serializeBackupExportJob({ ...job, status: 'failed', phase: 'failed' })).not.toHaveProperty('sha256');

    const { router, client } = createRouter(roots, artifacts, jobs);
    const status = await client.get(`/api/backup/export/jobs/${JOB_ID}`);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({ job_id: JOB_ID, status: 'ready', sha256: archive.sha256,
      bytes: { archive: archive.size } });
    expect(status.body).not.toHaveProperty('path');
    expect(JSON.stringify(status.body)).not.toContain(roots.stagingDir);

    const lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    lease.stream.pause();
    router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(archive.path)).toBe(true);
    expect(jobs.has(JOB_ID)).toBe(true);

    const digest = crypto.createHash('sha256');
    let bytesRead = 0;
    lease.stream.resume();
    for await (const chunk of lease.stream) { digest.update(chunk); bytesRead += chunk.length; }
    await lease.closed;
    expect(bytesRead).toBe(archive.size);
    expect(digest.digest('hex')).toBe(archive.sha256);
    const firstRelease = lease.release();
    expect(lease.release()).toBe(firstRelease);
    await firstRelease;

    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(false);
    expect(fs.existsSync(archive.path)).toBe(false);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('only a current settled selective v2 producer binding can acquire an artifact', async () => {
  const roots = prepareRoots('binding');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    artifacts.registerSettled(job, { ...archive, manifest: { version: 1 } });
    expect(job.exportArtifactEvidence).toBeNull();
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));

    const evidence = artifacts.registerSettled(job, archive);
    expect(evidence).toBeTruthy();
    jobs.set(JOB_ID, job);
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: '0'.repeat(64),
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));

    job.status = 'ready';
    job.phase = 'ready';
    const lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    await lease.release();

    const displaced = `${archive.path}.generated-displaced`;
    fs.renameSync(archive.path, displaced);
    fs.writeFileSync(archive.path, Buffer.alloc(archive.size, 0x5a), { flag: 'wx', mode: 0o600 });
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNCERTAIN'
    }));
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('plain producer hash is checked against the opened ready descriptor before source evidence is issued', async () => {
  const roots = prepareRoots('producer-hash-binding');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    expect(artifacts.registerSettled(null, archive)).toBeNull();
    const invalidIdJob = makeJob('not-a-uuid', archive, { status: 'running', phase: 'archiving' });
    expect(artifacts.registerSettled(invalidIdJob, archive)).toBeNull();
    const invalidMetadataJob = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    expect(artifacts.registerSettled(invalidMetadataJob, { ...archive, size: 0 })).toBeNull();
    fs.chmodSync(archive.path, 0o644);
    expect(artifacts.registerSettled(invalidMetadataJob, archive)).toBeNull();
    fs.chmodSync(archive.path, 0o600);
    fs.writeFileSync(archive.path, Buffer.alloc(archive.size, 0x5a));
    const job = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    expect(artifacts.registerSettled(job, archive)).toBeNull();
    expect(job.exportArtifactEvidence).toBeNull();
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('plain descriptor hashing refuses a short read and a changed staging-root identity', async () => {
  const shortReadRoots = prepareRoots('producer-short-read');
  const rootMismatchRoots = prepareRoots('producer-root-mismatch');
  let shortReadSafeToRemove = false;
  let rootMismatchSafeToRemove = false;
  try {
    const shortReadFs = Object.create(fs);
    shortReadFs.readSync = () => 0;
    const shortReadProvider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: shortReadRoots.stagingDir },
      notesDir: shortReadRoots.notesDir, fs: shortReadFs, backupExportJobs: new Map() });
    shortReadProvider.initialize();
    const { archive: shortReadArchive } = await createPortableV2Archive(shortReadRoots, JOB_ID);
    const shortReadJob = makeJob(JOB_ID, shortReadArchive, { status: 'running', phase: 'archiving' });
    expect(shortReadProvider.registerSettled(shortReadJob, shortReadArchive)).toBeNull();
    expect(shortReadProvider.state().blocked).toBe(false);
    shortReadSafeToRemove = true;

    let reportWrongRootIdentity = false;
    const managerFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      return { ...manager, getRootIdentity() {
        const identity = manager.getRootIdentity();
        return identity && reportWrongRootIdentity ? { ...identity, ino: identity.ino + 1 } : identity;
      } };
    };
    const rootMismatchJobs = new Map();
    const rootMismatchProvider = createBackupExportArtifacts({
      env: { BACKUP_EXPORT_STAGING_DIR: rootMismatchRoots.stagingDir }, notesDir: rootMismatchRoots.notesDir,
      backupExportJobs: rootMismatchJobs, managedExportStagingFactory: managerFactory
    });
    rootMismatchProvider.initialize();
    const { archive: rootMismatchArchive } = await createPortableV2Archive(rootMismatchRoots, JOB_ID);
    const rootMismatchJob = makeJob(JOB_ID, rootMismatchArchive);
    expect(rootMismatchProvider.registerSettled(rootMismatchJob, rootMismatchArchive)).toBeTruthy();
    rootMismatchJobs.set(JOB_ID, rootMismatchJob);
    reportWrongRootIdentity = true;
    expect(() => rootMismatchProvider.acquire({ jobId: JOB_ID, expectedSha256: rootMismatchArchive.sha256,
      expectedBytes: rootMismatchArchive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNCERTAIN'
    }));
    expect(rootMismatchProvider.state()).toMatchObject({ blocked: true, sourceConsumers: 0 });
    rootMismatchSafeToRemove = true;
  } finally {
    removeOwnedFixture(shortReadRoots.root, { allConsumersClosed: shortReadSafeToRemove });
    removeOwnedFixture(rootMismatchRoots.root, { allConsumersClosed: rootMismatchSafeToRemove });
  }
});

test('managed native producer evidence binds the managed filename and waits for C07 readiness and actual close', async () => {
  const roots = prepareRoots('managed-provider');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, backupExportJobs: jobs, nowFn: () => 10_000 });
    artifacts.initialize();
    const paths = artifacts.managedExportStaging.reserve(JOB_ID, MANAGED_SELECTION);
    const selectionPlan = { terrariums: ['habitat-1'], categories: ['core'] };
    const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
      generatedAt: '2026-11-13T12:00:00.000Z', selectionPlan, tmpPath: paths.tmpPath,
      destPath: paths.archivePath, scratchDir: paths.scratchDir,
      encryption: { mode: ENCRYPTION_MODE, passphrase: DISPOSABLE_PASSPHRASE } });
    artifacts.managedExportStaging.publishCompletion({ jobId: JOB_ID, selection: MANAGED_SELECTION,
      archive, completedAt: 1_000 });
    const job = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    job.managedExport = true;
    job.encryption = { ...MANAGED_SELECTION };
    const legacyPath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    expect(archive.path).toBe(paths.archivePath);
    expect(archive.path).not.toBe(legacyPath);
    expect(artifacts.registerSettled(job, { ...archive, path: legacyPath })).toBeNull();
    expect(artifacts.registerSettled(job, { ...archive, sha256: 'f'.repeat(64) })).toBeNull();
    expect(job.exportArtifactEvidence).toBeNull();

    const evidence = artifacts.registerSettled(job, archive);
    expect(evidence).toMatchObject({ kind: 'managed', archiveScope: 'selective', archiveVersion: 2,
      sha256: archive.sha256, bytes: archive.size });
    expect(JSON.stringify(evidence)).not.toContain(roots.root);
    expect(JSON.stringify(evidence)).not.toContain(DISPOSABLE_PASSPHRASE);
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));

    job.status = 'ready';
    job.phase = 'ready';
    jobs.set(JOB_ID, job);
    const lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    expect(lease.metadata.kind).toBe('managed');
    expect(lease.metadata).not.toHaveProperty('path');
    expect(artifacts.managedExportStaging.cleanupJob(JOB_ID)).toBe(false);
    const digest = crypto.createHash('sha256');
    let readBytes = 0;
    for await (const chunk of lease.stream) { digest.update(chunk); readBytes += chunk.length; }
    await lease.closed;
    expect(readBytes).toBe(archive.size);
    expect(digest.digest('hex')).toBe(archive.sha256);
    await lease.release();
    expect(artifacts.managedExportStaging.cleanupJob(JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('managed consumer release refusal retains both the managed and provider holds', async () => {
  const roots = prepareRoots('managed-release-refusal');
  let safeToRemove = false;
  let lease;
  try {
    const jobs = new Map();
    const managedFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      return { ...manager, releaseConsumer() { return false; } };
    };
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, backupExportJobs: jobs,
      managedExportStagingFactory: managedFactory, nowFn: () => 10_000 });
    artifacts.initialize();
    const paths = artifacts.managedExportStaging.reserve(JOB_ID, MANAGED_SELECTION);
    const selectionPlan = { terrariums: ['habitat-1'], categories: ['core'] };
    const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
      generatedAt: '2026-11-13T12:00:00.000Z', selectionPlan, tmpPath: paths.tmpPath,
      destPath: paths.archivePath, scratchDir: paths.scratchDir,
      encryption: { mode: ENCRYPTION_MODE, passphrase: DISPOSABLE_PASSPHRASE } });
    artifacts.managedExportStaging.publishCompletion({ jobId: JOB_ID, selection: MANAGED_SELECTION,
      archive, completedAt: 1_000 });
    const job = makeJob(JOB_ID, archive);
    job.managedExport = true;
    job.encryption = { ...MANAGED_SELECTION };
    artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    const { router } = createRouter(roots, artifacts, jobs);
    lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    lease.stream.resume();
    for await (const _chunk of lease.stream) { /* Observe full stream completion before release. */ }
    await lease.closed;
    await expect(lease.release()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNCERTAIN' });
    expect(artifacts.state()).toMatchObject({ blocked: true, sourceConsumers: 1,
      staging: { downloadHolds: 1 } });
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(archive.path)).toBe(true);
    expect(fs.existsSync(paths.receiptPath)).toBe(true);
    safeToRemove = true;
  } finally {
    if (lease && !lease.stream.destroyed) lease.stream.destroy();
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('uncertain reader close retains managed and runtime source holds', async () => {
  const roots = prepareRoots('managed-reader-close-fault');
  let safeToRemove = false;
  let lease;
  let readerFd;
  let sourceIdentity;
  try {
    let closeCalls = 0;
    const faultFs = Object.create(fs);
    faultFs.close = (fd, callback) => {
      readerFd = fd;
      closeCalls++;
      setImmediate(() => callback(Object.assign(new Error('generated managed reader close fault'), { code: 'EIO' })));
    };
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, fs: faultFs, backupExportJobs: jobs });
    artifacts.initialize();
    const paths = artifacts.managedExportStaging.reserve(JOB_ID, MANAGED_SELECTION);
    const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
      generatedAt: '2026-11-13T12:00:00.000Z',
      selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
      tmpPath: paths.tmpPath, destPath: paths.archivePath, scratchDir: paths.scratchDir,
      encryption: { mode: ENCRYPTION_MODE, passphrase: DISPOSABLE_PASSPHRASE } });
    artifacts.managedExportStaging.publishCompletion({ jobId: JOB_ID, selection: MANAGED_SELECTION,
      archive, completedAt: 1_000 });
    const job = makeJob(JOB_ID, archive);
    job.managedExport = true;
    job.encryption = { ...MANAGED_SELECTION };
    const evidence = artifacts.registerSettled(job, archive);
    expect(evidence).toBeTruthy();
    sourceIdentity = evidence.identity;
    jobs.set(JOB_ID, job);
    lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    const streamClosed = new Promise(resolve => lease.stream.once('close', resolve));
    let bytesRead = 0;
    lease.stream.on('data', chunk => { bytesRead += chunk.length; });
    lease.stream.resume();
    await streamClosed;
    expect(await lease.closed).toEqual({ closed: false });
    expect(await lease.release()).toEqual({ closed: false, released: false });
    const stat = fs.fstatSync(readerFd);
    expect({ closeCalls, bytesRead, readerStillOpen: stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino,
      providerConsumers: artifacts.state().sourceConsumers, downloadHolds: artifacts.managedExportStaging.state().downloadHolds,
      managedCleanup: artifacts.managedExportStaging.cleanupJob(JOB_ID), archiveExists: fs.existsSync(archive.path) })
      .toEqual({ closeCalls: 1, bytesRead: archive.size, readerStillOpen: true, providerConsumers: 1,
        downloadHolds: 1, managedCleanup: false, archiveExists: true });
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Keep the generated root if ownership is uncertain. */ } }
    if (readerFd !== undefined) {
      try {
        const current = fs.fstatSync(readerFd);
        if (sourceIdentity && current.isFile() && current.dev === sourceIdentity.dev && current.ino === sourceIdentity.ino) {
          fs.closeSync(readerFd);
          safeToRemove = true;
        }
      } catch (error) { if (error?.code !== 'EBADF') throw error; }
    }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('uncertain root close after the reader close retains the provider hold and route TTL evidence', async () => {
  const roots = prepareRoots('reader-close-uncertain');
  let safeToRemove = false;
  let sentinelFd;
  let lease;
  const fillerFds = [];
  try {
    let failRootClose = false;
    let reusedDescriptor = false;
    const sentinel = path.join(roots.root, 'generated-close-sentinel');
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (failRootClose && currentPath === path.resolve(roots.stagingDir)) {
        while (true) {
          const filler = fs.openSync('/dev/null', 'r');
          if (filler === fd) { fs.closeSync(filler); break; }
          if (filler > fd) { fs.closeSync(filler); throw new Error('generated descriptor reuse fixture failed'); }
          fillerFds.push(filler);
        }
        sentinelFd = fs.openSync(sentinel, 'wx', 0o600);
        reusedDescriptor = sentinelFd === fd;
        throw new Error('generated provider root close uncertainty');
      }
    };
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, fs: faultFs,
      backupExportJobs: jobs, nowFn: () => 10_000 });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    expect(artifacts.registerSettled(job, archive)).toBeTruthy();
    jobs.set(JOB_ID, job);
    const { router } = createRouter(roots, artifacts, jobs);
    lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    failRootClose = true;
    lease.stream.resume();
    for await (const _chunk of lease.stream) { /* Drain the actual descriptor-backed reader. */ }
    await lease.closed;
    const firstRelease = lease.release();
    expect(lease.release()).toBe(firstRelease);
    await expect(firstRelease).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNCERTAIN' });
    expect(reusedDescriptor).toBe(true);
    expect(artifacts.state().sourceConsumers).toBe(1);
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(true);
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(archive.path)).toBe(true);

    const sentinelBytes = Buffer.from('descriptor remains open after uncertain close');
    fs.writeSync(sentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinel)).toEqual(sentinelBytes);
    safeToRemove = true;
  } finally {
    if (lease && !lease.stream.destroyed) lease.stream.destroy();
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    for (const fd of fillerFds) fs.closeSync(fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('capture identity close uncertainty blocks future deletion without double-closing a reused descriptor', async () => {
  const roots = prepareRoots('capture-close-uncertain');
  let sentinelFd;
  const fillerFds = [];
  let safeToRemove = false;
  try {
    let failRootClose = false;
    const sentinel = path.join(roots.root, 'generated-capture-close-sentinel');
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (failRootClose && currentPath === path.resolve(roots.stagingDir)) {
        while (true) {
          const filler = fs.openSync('/dev/null', 'r');
          if (filler === fd) { fs.closeSync(filler); break; }
          if (filler > fd) { fs.closeSync(filler); throw new Error('generated descriptor reuse fixture failed'); }
          fillerFds.push(filler);
        }
        sentinelFd = fs.openSync(sentinel, 'wx', 0o600);
        throw new Error('generated capture root close uncertainty');
      }
    };
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, backupExportJobs: new Map() });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive, { status: 'running', phase: 'archiving' });
    failRootClose = true;
    expect(artifacts.registerSettled(job, archive)).toBeNull();
    expect(job.exportArtifactEvidence).toBeNull();
    expect(artifacts.state().blocked).toBe(true);
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(true);
    const sentinelBytes = Buffer.from('capture close descriptor survives');
    fs.writeSync(sentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinel)).toEqual(sentinelBytes);
    safeToRemove = true;
  } finally {
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    for (const fd of fillerFds) fs.closeSync(fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('source-open identity refusal with an uncertain descriptor close retains its hold', async () => {
  const roots = prepareRoots('open-close-uncertain');
  let sentinelFd;
  const fillerFds = [];
  let safeToRemove = false;
  try {
    let corruptOpenIdentity = false;
    let failArchiveClose = false;
    const sentinel = path.join(roots.root, 'generated-open-close-sentinel');
    const faultFs = Object.create(fs);
    faultFs.fstatSync = fd => {
      const stat = fs.fstatSync(fd);
      return corruptOpenIdentity && fs.realpathSync(`/proc/self/fd/${fd}`).endsWith(`/${path.basename(exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath)}`)
        ? { ...stat, size: stat.size + 1 } : stat;
    };
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (failArchiveClose && currentPath === exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath) {
        while (true) {
          const filler = fs.openSync('/dev/null', 'r');
          if (filler === fd) { fs.closeSync(filler); break; }
          if (filler > fd) { fs.closeSync(filler); throw new Error('generated descriptor reuse fixture failed'); }
          fillerFds.push(filler);
        }
        sentinelFd = fs.openSync(sentinel, 'wx', 0o600);
        throw new Error('generated source descriptor close uncertainty');
      }
    };
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    const { router } = createRouter(roots, artifacts, jobs);
    corruptOpenIdentity = true;
    failArchiveClose = true;
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNCERTAIN'
    }));
    expect(artifacts.state()).toMatchObject({ blocked: true, sourceConsumers: 1 });
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(archive.path)).toBe(true);
    const sentinelBytes = Buffer.from('source close descriptor survives');
    fs.writeSync(sentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinel)).toEqual(sentinelBytes);
    safeToRemove = true;
  } finally {
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    for (const fd of fillerFds) fs.closeSync(fd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('explicit unknown source job ids never fall back to another settled export', () => {
  const roots = prepareRoots('unknown-id');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: jobs });
    artifacts.initialize();
    expect(() => artifacts.acquire({ jobId: '00000000-0000-4000-8000-000000000999',
      expectedSha256: 'a'.repeat(64), expectedBytes: 32, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('a recorded attempt ID cannot fall through to a fresh ready-job acquisition when its source binding differs', async () => {
  const roots = prepareRoots('attempt-binding-no-fallback');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    const evidence = artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    const destinationStat = fs.lstatSync(roots.destinationRoot);
    artifacts.destinationJournal.createAttempt(destinationAttemptRecord({ attemptId: CONSUMER_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000906', sourceJobId: JOB_ID,
      sourceSha256: 'f'.repeat(64), sourceBytes: archive.size, sourceIdentity: evidence.identity,
      destinationIdentity: { dev: destinationStat.dev, ino: destinationStat.ino,
        uid: destinationStat.uid, mode: destinationStat.mode & 0o7777, mountFingerprint: null } }));
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(true);
    expect(fs.existsSync(archive.path)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('a missing source refuses acquisition after descriptor cleanup without inventing a lease hold', async () => {
  const roots = prepareRoots('missing-source');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    fs.unlinkSync(archive.path);
    expect(() => artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    expect(artifacts.state()).toMatchObject({ blocked: false, sourceConsumers: 0 });
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('ordinary EIO read errors remain readable after a successful owned descriptor close', async () => {
  const roots = prepareRoots('reader-error-close');
  let safeToRemove = false;
  let lease;
  try {
    const jobs = new Map();
    const readFailure = Object.assign(new Error('generated source read failure'), { code: 'EIO' });
    const readFaultFs = Object.create(fs);
    readFaultFs.read = (_fd, _buffer, _offset, _length, _position, callback) => {
      setImmediate(() => callback(readFailure));
    };
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: readFaultFs, backupExportJobs: jobs });
    artifacts.initialize();
    const { archive } = await createPortableV2Archive(roots, JOB_ID);
    const job = makeJob(JOB_ID, archive);
    artifacts.registerSettled(job, archive);
    jobs.set(JOB_ID, job);
    lease = artifacts.acquire({ jobId: JOB_ID, expectedSha256: archive.sha256,
      expectedBytes: archive.size, consumerId: CONSUMER_ID });
    const failed = new Promise(resolve => lease.stream.once('error', resolve));
    lease.stream.resume();
    expect(await failed).toBe(readFailure);
    expect(await lease.closed).toMatchObject({ closed: true });
    expect(await lease.release()).toEqual({ closed: true, released: true });
    expect(artifacts.isSourcePreserved(JOB_ID)).toBe(false);
    safeToRemove = true;
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Retain the generated fixture if closure is uncertain. */ } }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});
