'use strict';

const { fork } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupRouter } = require('../routes/backup');
const { createBackupDestinationJournal } = require('../lib/backup-destination-journal');
const { createBackupManagedExportStaging, openPrivateStagingRoot } = require('../lib/backup-managed-export-staging');
const { removeOwnedLink, syncDirectory, fileNames } = require('../lib/backup-destination-publication');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000901';
const NEXT_JOB_ID = '00000000-0000-4000-8000-000000000903';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000911';
const SECOND_ATTEMPT_ID = '00000000-0000-4000-8000-000000000912';
const DESTINATION_ID = '00000000-0000-4000-8000-000000000921';
const SECOND_DESTINATION_ID = '00000000-0000-4000-8000-000000000922';
const PASSPHRASE = 'R'.repeat(43);
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000941',
  keyId: '00000000-0000-4000-8000-000000000942',
  fingerprint: crypto.createHash('sha256').update(PASSPHRASE).digest('hex'), expectedRevision: 7 });
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const routeFixtures = createRoutesBackupFixtures('backup_destination_source_release');
const jobsByProvider = new WeakMap();

afterAll(() => routeFixtures.cleanTestDir());

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = path.join(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'registered-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function createProvider(roots, { jobs = new Map(), journal = null, fsImpl = fs, nowFn = () => 1_000,
  ttl = 15 * 60 * 1000, managedExportStagingFactory } = {}) {
  const destinationJournal = journal || createBackupDestinationJournal({ stagingDir: roots.stagingDir,
    fs: fsImpl, path, nowFn });
  const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: String(ttl) }, notesDir: roots.notesDir, fs: fsImpl, path, nowFn,
  backupExportJobs: jobs, destinationJournal, managedExportStagingFactory });
  jobsByProvider.set(provider, jobs);
  provider.initialize();
  return provider;
}

async function createSource(roots, provider, jobId, managed = false, completedAt = 1_000) {
  const paths = managed ? provider.managedExportStaging.reserve(jobId, MANAGED_SELECTION)
    : exportJobFilePaths(roots.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: managed ? paths.archivePath : paths.readyPath,
    scratchDir: paths.scratchDir,
    ...(managed ? { encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } } : {}) });
  if (managed) provider.managedExportStaging.publishCompletion({ jobId, selection: MANAGED_SELECTION, archive, completedAt });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: managed,
    selection: archive.manifest.selection, encryption: managed ? { ...MANAGED_SELECTION } : null,
    bytes: { archive: archive.size }, sha256: archive.sha256, path: archive.path, finishedAt: completedAt,
    pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(jobId, job);
  return { archive, job, evidence, paths };
}

function seedVerifiedAttempt(journal, roots, source, { attemptId = ATTEMPT_ID, idempotencyKey = DESTINATION_ID,
  managed = false, hold = true } = {}) {
  const attempt = destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId: source.job.id,
    sourceSha256: source.archive.sha256, sourceBytes: source.archive.size, sourceIdentity: source.evidence.identity,
    sourceKind: managed ? 'managed' : 'plain', sourceSelection: managed ? MANAGED_SELECTION : null,
    destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
  journal.createAttempt(attempt);
  journal.updateAttempt(attemptId, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const temp = { dev: attempt.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
    nlink: 1, size: 0 };
  journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity: temp, updatedAt: 1_003 });
  journal.updateAttempt(attemptId, { phase: 'copying', copiedBytes: source.archive.size,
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
  if (!hold) journal.updateAttempt(attemptId, { sourceHold: false, updatedAt: 1_010 });
  return journal.getAttempt(attemptId);
}

function childEnv() {
  const modulesRoot = path.dirname(path.dirname(require.resolve('archiver')));
  return { PATH: process.env.PATH || '', NODE_PATH: process.env.NODE_PATH || modulesRoot,
    TMPDIR: process.env.TMPDIR || '/tmp/opencode', TZ: process.env.TZ || 'Etc/UTC' };
}

function createRouteApp(roots, provider, jobs) {
  const backupExportState = { activeJobId: null };
  const deps = routeFixtures.backupDeps({ notesDir: roots.notesDir,
    env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir, BACKUP_EXPORT_JOB_TTL_MS: '0' },
    backupExportJobs: jobs, backupExportState, backupExportArtifacts: provider,
    loadRegistry: () => REGISTRY, saveRegistry: jest.fn(),
    getRegistryTerrariums: registry => registry.terrariums });
  const router = createBackupRouter(deps);
  const app = express();
  app.use(express.json());
  app.use(router);
  return { app, router };
}

function pauseHttpAfterFirstChunk(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      const chunks = [];
      response.on('data', chunk => {
        chunks.push(chunk);
        if (chunks.length === 1) { response.pause(); resolve({ response, chunks }); }
      });
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('Generated HTTP export was aborted.')));
    });
    request.once('error', reject);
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

function waitForWorker(child) {
  return new Promise((resolve, reject) => {
    child.on('message', message => {
      if (message?.type === 'ready') resolve(message);
      else if (message?.type === 'failed') reject(new Error(`Generated release worker failed: ${message.code}`));
    });
    child.once('error', () => reject(new Error('Generated release worker could not start.')));
    child.once('close', (code, signal) => {
      reject(new Error(`Generated release worker closed before ready (${code ?? 'no-code'}, ${signal || 'no-signal'}).`));
    });
  });
}

test.each(['readback', 'root-close'])('committed release %s faults re-fence plain source after real child restart', async faultMode => {
  const roots = prepareRoots(`release-${faultMode}`);
  let safeToRemove = false;
  const workerPath = require.resolve('./helpers/backup-destination-source-release-worker.js');
  const child = fork(workerPath, [roots.root, faultMode], { cwd: path.resolve(__dirname, '..'),
    execPath: process.execPath, execArgv: [], env: childEnv(), silent: true });
  child.stdout?.resume();
  child.stderr?.resume();
  const childClosed = once(child, 'close');
  let terminated = false;
  try {
    const ready = await waitForWorker(child);
    expect(ready).toMatchObject({ type: 'ready', faultMode, jobId: JOB_ID, attemptId: ATTEMPT_ID, verifiedAt: 1_500 });
    expect(child.kill('SIGTERM')).toBe(true);
    const [exitCode, signal] = await childClosed;
    terminated = true;
    expect(exitCode).toBeNull();
    expect(signal).toBe('SIGTERM');

    const sourcePath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    expect(fs.existsSync(sourcePath)).toBe(true);
    const observingFs = Object.create(fs);
    let sourceArchiveReads = 0;
    observingFs.readSync = (fd, ...args) => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === sourcePath) sourceArchiveReads++;
      return fs.readSync(fd, ...args);
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: observingFs, path,
      nowFn: () => 2_000 });
    const provider = createProvider(roots, { journal, fsImpl: observingFs, nowFn: () => 2_000,
      ttl: 0, jobs: new Map() });
    const record = journal.getAttempt(ATTEMPT_ID);
    expect(provider.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(record).toMatchObject({ status: 'verified', phase: 'complete', sourceHold: false, verifiedAt: ready.verifiedAt });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(journal.listPending().map(item => item.attemptId)).toEqual([ATTEMPT_ID]);
    expect(sourceArchiveReads).toBe(0);
    expect(fs.existsSync(sourcePath)).toBe(true);

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', phase: 'complete',
      sourceHold: false, verifiedAt: ready.verifiedAt });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(journal.listPending()).toEqual([]);
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(sourceArchiveReads).toBe(0);
    safeToRemove = true;
  } finally {
    if (!terminated) { child.kill('SIGTERM'); await childClosed; }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove && terminated });
  }
});

test('shared plain source waits for another durable attempt and a live C09 reader', async () => {
  const roots = prepareRoots('release-shared-attempts');
  let safeToRemove = false;
  let lease;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, { attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID, hold: true });
    seedVerifiedAttempt(journal, roots, source,
      { attemptId: SECOND_ATTEMPT_ID, idempotencyKey: SECOND_DESTINATION_ID, hold: true });
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: '00000000-0000-4000-8000-000000000923' });

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    lease.stream.resume();
    for await (const _chunk of lease.stream) { /* Drain the actual descriptor-backed consumer. */ }
    expect(await lease.closed).toEqual({ closed: true });
    expect(await lease.release()).toEqual({ closed: true, released: true });
    lease = null;

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    expect(journal.getAttempt(SECOND_ATTEMPT_ID).sourceHold).toBe(true);
    expect(provider.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.getAttempt(ATTEMPT_ID).sourceHold).toBe(false);
    expect(journal.getAttempt(SECOND_ATTEMPT_ID).sourceHold).toBe(false);
    expect(journal.listPending()).toEqual([]);
    expect(jobsByProvider.get(provider).has(JOB_ID)).toBe(false);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    safeToRemove = true;
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Keep source if reader closure is uncertain. */ } }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('conflicting source identities for a shared job never authorize source unlink', async () => {
  const roots = prepareRoots('release-shared-identity-conflict');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, { attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID, hold: false });
    const substitutedEvidence = { ...source.evidence, identity: { ...source.evidence.identity,
      ino: source.evidence.identity.ino + 1 } };
    seedVerifiedAttempt(journal, roots, { ...source, evidence: substitutedEvidence }, {
      attemptId: SECOND_ATTEMPT_ID, idempotencyKey: SECOND_DESTINATION_ID, hold: false
    });

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test.each(['active phase', 'pending cleanup', 'missing finish time', 'future TTL',
  'clock failure', 'wrong source path', 'nonterminal status'])(
  'source release respects live-job cleanup condition: %s', async condition => {
    const roots = prepareRoots(`release-job-${condition.replaceAll(' ', '-')}`);
    let safeToRemove = false;
    try {
      let clockFault = false;
      const nowFn = () => { if (clockFault) throw new Error('generated clock fault'); return 2_000; };
      const provider = createProvider(roots, { nowFn, ttl: 1_000 });
      const source = await createSource(roots, provider, JOB_ID);
      seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: false });
      const job = jobsByProvider.get(provider).get(JOB_ID);
      if (condition === 'active phase') job.phase = 'archiving';
      if (condition === 'pending cleanup') job.pendingCleanupPaths = [{ kind: 'file', path: source.paths.tmpPath }];
      if (condition === 'missing finish time') delete job.finishedAt;
      if (condition === 'future TTL') job.finishedAt = 3_000;
      if (condition === 'clock failure') clockFault = true;
      if (condition === 'wrong source path') job.path = path.join(roots.root, 'generated-unrelated-source.zip');
      if (condition === 'nonterminal status') job.status = 'failed';

      expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
        sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
      });
      expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
      expect(fs.existsSync(source.paths.readyPath)).toBe(true);
      safeToRemove = true;
    } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
  });

test('source release defers for a live HTTP download and C09 lease until both readers close', async () => {
  const roots = prepareRoots('release-live-http-and-lease');
  let safeToRemove = false;
  let server;
  let response;
  let lease;
  try {
    fs.writeFileSync(path.join(roots.notesDir, 'habitat-1', 'generated-payload.bin'),
      crypto.randomBytes(2 * 1024 * 1024), { mode: 0o600 });
    const jobs = new Map();
    const provider = createProvider(roots, { jobs, nowFn: () => 30_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID, false, 1_000);
    source.job.filename = 'generated-backup.zip';
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: false });
    const { app, router } = createRouteApp(roots, provider, jobs);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const paused = await pauseHttpAfterFirstChunk(`http://127.0.0.1:${server.address().port}/api/backup/export/jobs/${JOB_ID}/download`);
    response = paused.response;
    const httpClosed = new Promise(resolve => {
      const current = jobs.get(JOB_ID)?.downloadStream;
      if (!current) resolve();
      else current.once('close', resolve);
    });
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: '00000000-0000-4000-8000-000000000924' });
    lease.stream.resume();
    let leaseBytes = 0;
    for await (const chunk of lease.stream) leaseBytes += chunk.length;
    expect(await lease.closed).toEqual({ closed: true });
    expect(await lease.release()).toEqual({ closed: true, released: true });
    lease = null;
    expect(leaseBytes).toBe(source.archive.size);
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    router.cleanupBackupExportJobs(Infinity);
    expect(jobs.has(JOB_ID)).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);

    const downloaded = await drainPausedHttp(response, paused.chunks);
    expect(downloaded).toHaveLength(source.archive.size);
    expect(crypto.createHash('sha256').update(downloaded).digest('hex')).toBe(source.archive.sha256);
    await httpClosed;
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(jobs.has(JOB_ID)).toBe(false);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    safeToRemove = true;
  } finally {
    if (response && !response.destroyed && !response.readableEnded) response.destroy();
    if (lease) { try { await lease.release(); } catch (_) { /* Keep source if reader closure is uncertain. */ } }
    if (server) await new Promise(resolve => server.close(resolve));
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
}, 20_000);

test('ordinary released managed source survives restart until exact cleanup and leaves destination receipt intact', async () => {
  const roots = prepareRoots('ordinary-managed-release');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, first, JOB_ID, true, 1_000);
    const journal = first.destinationJournal;
    const attempt = seedVerifiedAttempt(journal, roots, source, { managed: true, hold: false });
    const destinationNames = fileNames(ATTEMPT_ID);
    const destinationLeaves = [destinationNames.archive, destinationNames.receipt,
      'generated-key-sentinel.bin', 'generated-care-sentinel.bin'];
    for (const leaf of destinationLeaves) fs.writeFileSync(path.join(roots.destinationRoot, leaf), 'preserve',
      { flag: 'wx', mode: 0o600 });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);

    const observingFs = Object.create(fs);
    let startupArchiveReads = 0;
    observingFs.readSync = (fd, ...args) => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === source.paths.archivePath) startupArchiveReads++;
      return fs.readSync(fd, ...args);
    };
    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: observingFs,
      path, nowFn: () => 1_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, fsImpl: observingFs,
      jobs: new Map(), nowFn: () => 1_000 });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(startupArchiveReads).toBeGreaterThan(0);
    expect(restartedJournal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', sourceHold: false,
      verifiedAt: attempt.verifiedAt, receiptIdentity: attempt.receiptIdentity });
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);

    expect(restarted.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(startupArchiveReads).toBeGreaterThan(0);
    expect(restartedJournal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', phase: 'complete',
      sourceHold: false, verifiedAt: attempt.verifiedAt, receiptIdentity: attempt.receiptIdentity });
    expect(fs.existsSync(source.paths.archivePath)).toBe(false);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(false);
    for (const leaf of destinationLeaves) expect(fs.readFileSync(path.join(roots.destinationRoot, leaf), 'utf8')).toBe('preserve');
    expect(restarted.managedExportStaging.reserve(NEXT_JOB_ID, MANAGED_SELECTION)).toMatchObject({
      archivePath: path.join(roots.stagingDir, `managed-export-${NEXT_JOB_ID}.zip`)
    });
    const nextPaths = restarted.managedExportStaging.filePaths(NEXT_JOB_ID);
    const nextArchive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
      generatedAt: '2026-11-13T12:00:00.000Z',
      selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
      tmpPath: nextPaths.tmpPath, destPath: nextPaths.archivePath, scratchDir: nextPaths.scratchDir,
      encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } });
    restarted.managedExportStaging.publishCompletion({ jobId: NEXT_JOB_ID, selection: MANAGED_SELECTION,
      archive: nextArchive, completedAt: 1_000 });
    const nextJob = { id: NEXT_JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: true,
      selection: nextArchive.manifest.selection, encryption: { ...MANAGED_SELECTION }, path: nextArchive.path,
      sha256: nextArchive.sha256, bytes: { archive: nextArchive.size } };
    expect(restarted.registerSettled(nextJob, nextArchive)).toMatchObject({ kind: 'managed',
      sha256: nextArchive.sha256, bytes: nextArchive.size });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('managed partial source family cleanup removes only the exact pinned receipt after restart', async () => {
  const roots = prepareRoots('managed-release-receipt-only');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, first, JOB_ID, true, 1_000);
    const attempt = seedVerifiedAttempt(first.destinationJournal, roots, source, { managed: true, hold: false });
    fs.unlinkSync(source.paths.archivePath);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);

    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 1_000 });
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 1_000 });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 0 });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(restarted.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(source.paths.archivePath)).toBe(false);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(false);
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', sourceHold: false,
      verifiedAt: attempt.verifiedAt, receiptIdentity: attempt.receiptIdentity });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('managed source release revalidates the C07 receipt when the cached source pin is absent', async () => {
  const roots = prepareRoots('managed-release-pin-missing');
  let safeToRemove = false;
  try {
    let exposeSettled = true;
    const managedFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      return { ...manager, getSettledArtifact(...args) {
        return exposeSettled ? manager.getSettledArtifact(...args) : null;
      } };
    };
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0, managedExportStagingFactory: managedFactory });
    const source = await createSource(roots, provider, JOB_ID, true, 1_000);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { managed: true, hold: false });
    exposeSettled = false;
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(fs.existsSync(source.paths.archivePath)).toBe(false);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('managed source release waits for an independent C07 download hold', async () => {
  const roots = prepareRoots('managed-release-c07-consumer');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID, true, 1_000);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { managed: true, hold: false });
    expect(provider.managedExportStaging.acquireConsumer(JOB_ID, MANAGED_SELECTION)).toBe(true);
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(provider.managedExportStaging.releaseConsumer(JOB_ID)).toBe(true);
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(source.paths.archivePath)).toBe(false);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(false);
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('positive whole-family absence clears a released barrier without rehashing or adopting a job', async () => {
  const roots = prepareRoots('released-family-absent');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, first, JOB_ID);
    const attempt = seedVerifiedAttempt(first.destinationJournal, roots, source, { hold: false });
    fs.unlinkSync(source.paths.readyPath);
    const sourcePath = source.paths.readyPath;
    const observingFs = Object.create(fs);
    let sourceReads = 0;
    observingFs.readSync = (fd, ...args) => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === sourcePath) sourceReads++;
      return fs.readSync(fd, ...args);
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: observingFs, path,
      nowFn: () => 1_000 });
    const jobs = new Map();
    const restarted = createProvider(roots, { journal, fsImpl: observingFs, jobs, nowFn: () => 1_000 });
    expect(journal.status()).toMatchObject({ blocked: false, hasSourceHolds: false, sourceReleaseBarriers: 0 });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(journal.listPending()).toEqual([]);
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', sourceHold: false,
      verifiedAt: attempt.verifiedAt, receiptIdentity: attempt.receiptIdentity });
    expect(jobs.size).toBe(0);
    expect(sourceReads).toBe(0);
    expect(() => restarted.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: ATTEMPT_ID })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE'
    }));
    expect(jobs.size).toBe(0);
    expect(sourceReads).toBe(0);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('startup checks both fixed source-family kinds for a shared terminal job identity', async () => {
  const roots = prepareRoots('released-shared-family-kinds');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const plain = await createSource(roots, first, JOB_ID);
    const managed = await createSource(roots, first, JOB_ID, true);
    seedVerifiedAttempt(first.destinationJournal, roots, plain,
      { attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID, hold: false });
    seedVerifiedAttempt(first.destinationJournal, roots, managed,
      { attemptId: SECOND_ATTEMPT_ID, idempotencyKey: SECOND_DESTINATION_ID, managed: true, hold: false });
    fs.unlinkSync(plain.paths.readyPath);

    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000, ttl: 0 });
    expect(journal.status()).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(journal.listPending().map(item => item.attemptId)).toEqual([SECOND_ATTEMPT_ID]);
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: false, settledJobs: 1 });
    expect(restarted.managedExportStaging.getSettledArtifact(JOB_ID, MANAGED_SELECTION))
      .toMatchObject({ identity: { dev: managed.evidence.identity.dev, ino: managed.evidence.identity.ino,
        size: managed.evidence.identity.size }, selection: MANAGED_SELECTION });
    expect(fs.existsSync(managed.paths.archivePath)).toBe(true);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(true);

    expect(restarted.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(true);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(true);
    expect(restarted.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(false);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test.each(['identity substitution', 'fixed-leaf stat uncertainty'])('%s remains fenced across repeated provider restart', async fault => {
  const roots = prepareRoots(`release-${fault.replaceAll(' ', '-')}`);
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, first, JOB_ID);
    seedVerifiedAttempt(first.destinationJournal, roots, source, { hold: false });
    const sourcePath = source.paths.readyPath;
    const originalBytes = fs.readFileSync(sourcePath);
    if (fault === 'identity substitution') {
      fs.unlinkSync(sourcePath);
      fs.writeFileSync(sourcePath, Buffer.from('generated foreign replacement'), { flag: 'wx', mode: 0o600 });
    }
    const faultFs = Object.create(fs);
    if (fault === 'fixed-leaf stat uncertainty') {
      faultFs.lstatSync = (file, ...args) => {
        if (path.basename(String(file)) === path.basename(sourcePath)) {
          throw Object.assign(new Error('generated fixed-leaf stat fault'), { code: 'EIO' });
        }
        return fs.lstatSync(file, ...args);
      };
    }
    const firstRestartJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir,
      fs: faultFs, path, nowFn: () => 1_000 });
    const firstRestart = createProvider(roots, { journal: firstRestartJournal, fsImpl: faultFs,
      jobs: new Map(), nowFn: () => 1_000 });
    expect(firstRestart.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(firstRestart.isSourcePreserved(JOB_ID)).toBe(true);
    expect(firstRestart.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(sourcePath)).toBe(true);
    expect(!fs.readFileSync(sourcePath).equals(originalBytes)).toBe(fault === 'identity substitution');

    const secondRestartJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 1_000 });
    const secondRestart = createProvider(roots, { journal: secondRestartJournal, jobs: new Map(), nowFn: () => 1_000 });
    expect(secondRestart.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(secondRestartJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(secondRestart.isSourcePreserved(JOB_ID)).toBe(true);
    expect(fs.existsSync(sourcePath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('remaining plain family members refence after cleanup interruption and finish only after absence', async () => {
  const roots = prepareRoots('release-remaining-family');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, first, JOB_ID);
    seedVerifiedAttempt(first.destinationJournal, roots, source, { hold: false });
    const tmpPath = exportJobFilePaths(roots.stagingDir, JOB_ID).tmpPath;
    fs.writeFileSync(tmpPath, 'generated unfinished source family member', { flag: 'wx', mode: 0o600 });

    const beforeRestart = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 1_000 });
    const fenced = createProvider(roots, { journal: beforeRestart, jobs: new Map(), nowFn: () => 1_000 });
    expect(beforeRestart.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(fenced.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    expect(fs.existsSync(tmpPath)).toBe(true);

    fs.unlinkSync(tmpPath);
    const recoveredJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 1_000 });
    const recovered = createProvider(roots, { journal: recoveredJournal, jobs: new Map(), nowFn: () => 1_000 });
    expect(recoveredJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(recovered.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(recoveredJournal.listPending()).toEqual([]);
    for (const leaf of [source.paths.readyPath, tmpPath, source.paths.scratchDir]) expect(fs.existsSync(leaf)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test.each(['failed', 'cancelled'])('real unpublished temp cleanup can reconcile a terminal HOLD to %s', async terminal => {
  const roots = prepareRoots(`negative-${terminal}-cleanup`);
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    const journal = provider.destinationJournal;
    const tempLeaf = fileNames(ATTEMPT_ID).archiveTemp;
    const tempPath = path.join(roots.destinationRoot, tempLeaf);
    const tempBytes = Buffer.from('generated unpublished partial destination temp');
    fs.writeFileSync(tempPath, tempBytes, { flag: 'wx', mode: 0o600 });
    const stat = fs.lstatSync(tempPath);
    const tempIdentity = { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
      nlink: stat.nlink, size: stat.size };
    const attempt = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID,
      sourceJobId: JOB_ID, sourceSha256: source.archive.sha256, sourceBytes: source.archive.size,
      sourceIdentity: source.evidence.identity, destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
    journal.createAttempt(attempt);
    journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
    journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
    journal.updateAttempt(ATTEMPT_ID, { phase: 'temp-owned', tempIdentity, updatedAt: 1_003 });
    journal.updateAttempt(ATTEMPT_ID, { phase: 'copying', copiedBytes: tempBytes.length, updatedAt: 1_004 });
    if (terminal === 'cancelled') {
      journal.updateAttempt(ATTEMPT_ID, { status: 'cancel-requested', phase: 'cancel-requested', updatedAt: 1_005 });
      journal.updateAttempt(ATTEMPT_ID, { status: 'completion-uncertain', phase: 'cancel-requested', updatedAt: 1_006 });
    } else {
      journal.updateAttempt(ATTEMPT_ID, { status: 'completion-uncertain', phase: 'copying', updatedAt: 1_005 });
    }
    expect(() => journal.updateAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: null, copiedBytes: tempBytes.length, outputSha256: null, outputBytes: null,
      updatedAt: 1_007 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal, sourceHold: false,
      tempIdentity: null, copiedBytes: tempBytes.length, outputSha256: null, outputBytes: null,
      updatedAt: 1_007 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: null, copiedBytes: 0, outputSha256: null, outputBytes: null,
      updatedAt: 1_007 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: null, copiedBytes: tempBytes.length, outputSha256: null, outputBytes: null,
      verifiedAt: 1_000, updatedAt: 1_007 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: null, copiedBytes: tempBytes.length, outputSha256: null, outputBytes: null,
      updatedAt: 1_000 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: { ...tempIdentity, ino: tempIdentity.ino + 1 }, copiedBytes: tempBytes.length,
      outputSha256: null, outputBytes: null, updatedAt: 1_007 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));

    const root = openPrivateStagingRoot(fs, path, roots.destinationRoot, false);
    try {
      removeOwnedLink({ fs, rootFd: root.fd, leaf: tempLeaf, expectedIdentity: tempIdentity,
        uid: process.getuid(), allowedLinks: [1] });
      syncDirectory({ fs, rootFd: root.fd });
    } finally { fs.closeSync(root.fd); }
    const terminalHold = journal.reconcileAttempt(ATTEMPT_ID, { status: terminal, phase: terminal,
      tempIdentity: null, copiedBytes: tempBytes.length, outputSha256: null, outputBytes: null,
      errorCode: terminal === 'failed' ? 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' : null, updatedAt: 1_007 });
    expect(terminalHold).toMatchObject({ status: terminal, phase: terminal, resumePhase: terminal,
      sourceHold: true, copiedBytes: tempBytes.length, verifiedAt: null, tempIdentity: null,
      publishedIdentity: null, receiptIdentity: null, outputSha256: null, outputBytes: null });
    expect(fs.existsSync(tempPath)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_008 });
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: terminal, sourceHold: false,
      copiedBytes: tempBytes.length, verifiedAt: null, publishedIdentity: null, receiptIdentity: null });
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});
