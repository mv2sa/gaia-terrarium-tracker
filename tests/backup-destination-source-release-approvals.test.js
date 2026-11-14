'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupDestinationJournal } = require('../lib/backup-destination-journal');
const { createBackupManagedExportStaging } = require('../lib/backup-managed-export-staging');
const { fileNames } = require('../lib/backup-destination-publication');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000981';
const FIRST_ATTEMPT_ID = '00000000-0000-4000-8000-000000000982';
const SECOND_ATTEMPT_ID = '00000000-0000-4000-8000-000000000983';
const THIRD_ATTEMPT_ID = '00000000-0000-4000-8000-000000000984';
const FIRST_DESTINATION_ID = '00000000-0000-4000-8000-000000000985';
const SECOND_DESTINATION_ID = '00000000-0000-4000-8000-000000000986';
const THIRD_DESTINATION_ID = '00000000-0000-4000-8000-000000000987';
const PASSPHRASE = 'A'.repeat(43);
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000988',
  keyId: '00000000-0000-4000-8000-000000000989',
  fingerprint: crypto.createHash('sha256').update(PASSPHRASE).digest('hex'), expectedRevision: 4 });
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const jobsByProvider = new WeakMap();

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'registered-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot };
}

function sourceIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function createProvider(roots, { journal = null, jobs = new Map(), fsImpl = fs, nowFn = () => 2_000, ttl = 0,
  managedExportStagingFactory } = {}) {
  const destinationJournal = journal || createBackupDestinationJournal({ stagingDir: roots.stagingDir,
    fs: fsImpl, path, nowFn });
  const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: String(ttl) }, notesDir: roots.notesDir, fs: fsImpl, path, nowFn,
  backupExportJobs: jobs, destinationJournal, managedExportStagingFactory });
  jobsByProvider.set(provider, jobs);
  provider.initialize();
  return provider;
}

async function createSource(roots, provider, managed = false) {
  const paths = managed ? provider.managedExportStaging.reserve(JOB_ID, MANAGED_SELECTION)
    : exportJobFilePaths(roots.stagingDir, JOB_ID);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: managed ? paths.archivePath : paths.readyPath,
    scratchDir: paths.scratchDir,
    ...(managed ? { encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } } : {}) });
  if (managed) provider.managedExportStaging.publishCompletion({ jobId: JOB_ID, selection: MANAGED_SELECTION,
    archive, completedAt: 1_000 });
  const job = { id: JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: managed,
    selection: archive.manifest.selection, encryption: managed ? { ...MANAGED_SELECTION } : null,
    bytes: { archive: archive.size }, sha256: archive.sha256, path: archive.path, finishedAt: 1_000,
    pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(JOB_ID, job);
  return { archive, job, evidence, paths };
}

function seedVerifiedAttempt(journal, roots, source, attemptId, idempotencyKey, managed = false, hold = false) {
  const record = destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId: JOB_ID,
    sourceSha256: source.archive.sha256, sourceBytes: source.archive.size,
    sourceIdentity: source.evidence.identity, sourceKind: managed ? 'managed' : 'plain',
    sourceSelection: managed ? MANAGED_SELECTION : null,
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
  if (!hold) journal.updateAttempt(attemptId, { sourceHold: false, updatedAt: 1_010 });
  return journal.getAttempt(attemptId);
}

test('each same-family terminal attempt needs its own process-local approval, lost on restart', async () => {
  const roots = prepareRoots('release-approval-same-family');
  let safeToRemove = false;
  try {
    const observedFs = Object.create(fs);
    let sourceReads = 0;
    const sourcePath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    observedFs.readSync = (fd, ...args) => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === sourcePath) sourceReads++;
      return fs.readSync(fd, ...args);
    };
    const firstProvider = createProvider(roots, { fsImpl: observedFs });
    const source = await createSource(roots, firstProvider);
    const firstJournal = firstProvider.destinationJournal;
    seedVerifiedAttempt(firstJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(firstJournal, roots, source, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID);
    sourceReads = 0;

    expect(firstProvider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(firstJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(firstJournal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(sourcePath)).toBe(true);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: observedFs, path,
      nowFn: () => 2_000 });
    const restartedJobs = new Map();
    const restarted = createProvider(roots, { journal: restartedJournal, fsImpl: observedFs, jobs: restartedJobs });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 2 });
    expect(sourceReads).toBe(0);
    expect(restarted.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(sourcePath)).toBe(true);
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(restartedJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    expect(restartedJournal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    expect(fs.existsSync(sourcePath)).toBe(false);
    const readsAfterCleanup = sourceReads;
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(sourceReads).toBe(readsAfterCleanup);
    expect(restartedJobs.size).toBe(0);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a later approval for the same exact family completes both approved attempts', async () => {
  const roots = prepareRoots('release-approval-family-batch');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs, nowFn: () => 2_000 });
    const source = await createSource(roots, provider);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(journal, roots, source, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID);

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    expect(provider.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    expect(journal.listPending()).toEqual([]);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(jobs.has(JOB_ID)).toBe(false);
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(jobs.has(JOB_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('positive absence releases only the individually approved terminal HOLD', async () => {
  const roots = prepareRoots('release-approval-positive-absence');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first);
    const journal = first.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, false, true);
    seedVerifiedAttempt(journal, roots, source, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, false, true);
    fs.unlinkSync(source.paths.readyPath);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restartedJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(restartedJournal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(restartedJournal.getAttempt(FIRST_ATTEMPT_ID).sourceHold).toBe(false);
    expect(restartedJournal.getAttempt(SECOND_ATTEMPT_ID).sourceHold).toBe(true);
    expect(restartedJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    expect(restartedJournal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(restartedJournal.listPending().map(item => item.attemptId)).toEqual([SECOND_ATTEMPT_ID]);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a nonterminal durable sibling prevents approved terminal cleanup', async () => {
  const roots = prepareRoots('release-approval-live-sibling');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, provider);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, false);
    journal.createAttempt(destinationAttemptRecord({ attemptId: SECOND_ATTEMPT_ID,
      idempotencyKey: SECOND_DESTINATION_ID, sourceJobId: JOB_ID, sourceSha256: source.archive.sha256,
      sourceBytes: source.archive.size, sourceIdentity: source.evidence.identity,
      destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 }));

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(journal.getAttempt(SECOND_ATTEMPT_ID)).toMatchObject({ status: 'accepted', sourceHold: true });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a process-local approval is discarded when its immutable terminal binding changes', async () => {
  const roots = prepareRoots('release-approval-stale-binding');
  let safeToRemove = false;
  try {
    let now = 1_000;
    let stale = false;
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => now });
    const guardedJournal = { ...journal, getAttempt(id) {
      const current = journal.getAttempt(id);
      return stale && id === FIRST_ATTEMPT_ID ? { ...current, configRevision: 'b'.repeat(64) } : current;
    } };
    const provider = createProvider(roots, { journal: guardedJournal, nowFn: () => now, ttl: 100 });
    const source = await createSource(roots, provider);
    seedVerifiedAttempt(guardedJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    stale = true;
    now = 1_101;
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    stale = false;
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('completed approvals are pruned on the next bounded journal lookup', async () => {
  const roots = prepareRoots('release-approval-prune-completed');
  let safeToRemove = false;
  try {
    let now = 1_000;
    const provider = createProvider(roots, { nowFn: () => now, ttl: 100 });
    const source = await createSource(roots, provider);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(journal, roots, source, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, false, true);
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });

    const token = journal._beginSourceReleaseReconciliation([FIRST_ATTEMPT_ID]);
    fs.unlinkSync(source.paths.readyPath);
    expect(journal._finishSourceReleaseReconciliation(token, false)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    now = 1_200;
    expect(provider.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a present requested family can complete without clearing a positively absent sibling family', async () => {
  const roots = prepareRoots('release-approval-absent-sibling');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, provider);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(journal, roots, source, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, true);

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(journal.getAttempt(FIRST_ATTEMPT_ID).sourceHold).toBe(false);
    expect(journal.getAttempt(SECOND_ATTEMPT_ID).sourceHold).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a late sibling family is re-fenced and not waived by another family approval', async () => {
  const roots = prepareRoots('release-approval-late-sibling');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000 });
    const plain = await createSource(roots, provider);
    const managed = await createSource(roots, provider, true);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, managed, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, true);
    expect(provider.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(managed.paths.archivePath)).toBe(false);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(false);

    seedVerifiedAttempt(journal, roots, plain, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, false, true);
    fs.writeFileSync(managed.paths.archivePath, 'generated late managed namespace replacement',
      { flag: 'wx', mode: 0o600 });
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(plain.paths.readyPath)).toBe(true);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(true);
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a managed staging adapter without independent-hold proof fails closed', async () => {
  const roots = prepareRoots('release-approval-manager-hold-port');
  let safeToRemove = false;
  try {
    const managedFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      const { hasIndependentCleanupHold: _hasIndependentCleanupHold, ...withoutIndependentHold } = manager;
      return withoutIndependentHold;
    };
    const provider = createProvider(roots, { nowFn: () => 2_000, managedExportStagingFactory: managedFactory });
    const source = await createSource(roots, provider);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a late source-family member re-arms a previously absent terminal barrier without unlinking it', async () => {
  const roots = prepareRoots('release-approval-late-family');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first);
    seedVerifiedAttempt(first.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    fs.unlinkSync(source.paths.readyPath);
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const provider = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(false);

    const replacement = Buffer.from('generated late source-family replacement');
    fs.writeFileSync(source.paths.readyPath, replacement, { flag: 'wx', mode: 0o600 });
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(fs.readFileSync(source.paths.readyPath)).toEqual(replacement);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('cross-kind approvals clear only the requested managed or plain source family', async () => {
  const roots = prepareRoots('release-approval-cross-kind');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000 });
    const plain = await createSource(roots, provider);
    const managed = await createSource(roots, provider, true);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, plain, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(journal, roots, managed, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, true);

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(plain.paths.readyPath)).toBe(true);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(true);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(true);

    expect(provider.reconcileSourceRelease(SECOND_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(false);
    expect(fs.existsSync(plain.paths.readyPath)).toBe(true);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(false);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(false);

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(fs.existsSync(plain.paths.readyPath)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('journal acknowledgement tokens cannot span cross-kind source families', async () => {
  const roots = prepareRoots('release-approval-token-family-scope');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000 });
    const plain = await createSource(roots, provider);
    const managed = await createSource(roots, provider, true);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, plain, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    seedVerifiedAttempt(journal, roots, managed, SECOND_ATTEMPT_ID, SECOND_DESTINATION_ID, true);
    expect(() => journal._beginSourceReleaseReconciliation([FIRST_ATTEMPT_ID, SECOND_ATTEMPT_ID]))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(SECOND_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(plain.paths.readyPath)).toBe(true);
    expect(fs.existsSync(managed.paths.archivePath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test.each([false, true])('unknown managed archive remains a C07 blocker with C09 barrier=%s', async hasC09Barrier => {
  const roots = prepareRoots(`release-unknown-managed-${hasC09Barrier}`);
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    let source;
    if (hasC09Barrier) {
      source = await createSource(roots, first);
      seedVerifiedAttempt(first.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    }
    const orphanPath = path.join(roots.stagingDir, `managed-export-${JOB_ID}.zip`);
    fs.writeFileSync(orphanPath, 'generated unknown managed namespace artifact', { flag: 'wx', mode: 0o600 });
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });

    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(() => restarted.managedExportStaging.assertAvailable()).toThrow(expect.objectContaining({
      code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN'
    }));
    if (hasC09Barrier) {
      expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
      expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
        sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
      });
      expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    } else {
      expect(journal.status()).toMatchObject({ blocked: false, hasSourceHolds: false });
      expect(journal.listPending()).toEqual([]);
    }
    expect(fs.existsSync(orphanPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('receipt-only C07 startup exception refuses a terminal record with a different selection', async () => {
  const roots = prepareRoots('release-receipt-only-mismatch');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first, true);
    seedVerifiedAttempt(first.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, true);
    fs.unlinkSync(source.paths.archivePath);
    const receipt = JSON.parse(fs.readFileSync(source.paths.receiptPath, 'utf8'));
    receipt.selection.expectedRevision++;
    fs.writeFileSync(source.paths.receiptPath, JSON.stringify(receipt), { mode: 0o600 });

    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.archivePath)).toBe(false);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('receipt-only startup exception refuses a journal root identity mismatch', async () => {
  const roots = prepareRoots('release-receipt-root-mismatch');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first, true);
    seedVerifiedAttempt(first.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, true);
    fs.unlinkSync(source.paths.archivePath);
    const actualJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    let mismatchOnce = true;
    const journal = { ...actualJournal, status() {
      const current = actualJournal.status();
      if (!mismatchOnce || !current.stagingIdentity) return current;
      mismatchOnce = false;
      return { ...current, stagingIdentity: { ...current.stagingIdentity, ino: current.stagingIdentity.ino + 1 } };
    } };
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('receipt-only startup fails closed if the private source-release index port is missing', async () => {
  const roots = prepareRoots('release-receipt-index-port-missing');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first, true);
    seedVerifiedAttempt(first.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, true);
    fs.unlinkSync(source.paths.archivePath);
    const actualJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const journal = { ...actualJournal };
    delete journal._listSourceReleaseAttempts;

    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a receipt-only managed family without an exact terminal managed index record remains blocked', async () => {
  const roots = prepareRoots('release-receipt-only-unindexed');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const plain = await createSource(roots, first);
    const managed = await createSource(roots, first, true);
    seedVerifiedAttempt(first.destinationJournal, roots, plain, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID);
    fs.unlinkSync(managed.paths.archivePath);

    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal, jobs: new Map(), nowFn: () => 2_000 });
    expect(journal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(plain.paths.readyPath)).toBe(true);
    expect(fs.existsSync(managed.paths.receiptPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('receipt-only C07 exception rejects a family with a nonterminal managed dependency', async () => {
  const roots = prepareRoots('release-receipt-only-live-dependency');
  let safeToRemove = false;
  try {
    const first = createProvider(roots, { nowFn: () => 2_000 });
    const source = await createSource(roots, first, true);
    const journal = first.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, true);
    const dependency = destinationAttemptRecord({ attemptId: THIRD_ATTEMPT_ID,
      idempotencyKey: THIRD_DESTINATION_ID, sourceJobId: JOB_ID, sourceSha256: source.archive.sha256,
      sourceBytes: source.archive.size, sourceIdentity: source.evidence.identity, sourceKind: 'managed',
      sourceSelection: MANAGED_SELECTION, destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
    journal.createAttempt(dependency);
    fs.unlinkSync(source.paths.archivePath);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.managedExportStaging.state()).toMatchObject({ blocked: true });
    expect(restartedJournal.getAttempt(THIRD_ATTEMPT_ID)).toMatchObject({ status: 'accepted', sourceHold: true });
    expect(restarted.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(restartedJournal.holdsSourceJob(JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('managed cleanup refuses a cached C07 source pin that differs from the indexed identity', async () => {
  const roots = prepareRoots('release-approval-managed-pin-mismatch');
  let safeToRemove = false;
  try {
    let exposeMismatch = false;
    const managedFactory = options => {
      const manager = createBackupManagedExportStaging(options);
      return { ...manager, getSettledArtifact(...args) {
        const settled = manager.getSettledArtifact(...args);
        return exposeMismatch && settled ? { ...settled, identity: { ...settled.identity,
          ino: settled.identity.ino + 1 } } : settled;
      } };
    };
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0, managedExportStagingFactory: managedFactory });
    const source = await createSource(roots, provider, true);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, FIRST_ATTEMPT_ID, FIRST_DESTINATION_ID, true);
    exposeMismatch = true;

    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(FIRST_ATTEMPT_ID)).toBe(true);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(provider.managedExportStaging.state().blocked).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('provider refuses reconciliation when the private journal approval seam is unavailable', () => {
  const roots = prepareRoots('release-approval-private-port-missing');
  let safeToRemove = false;
  try {
    const journal = { loadBeforeCleanup() {}, holdsSourceJob: () => false,
      status: () => ({ blocked: false, preserveAll: false, hasSourceHolds: false, stagingIdentity: null }),
      bindStagingIdentity() {}, getAttempt: () => null, listPending: () => [], reconcileAttempt() {},
      sourceForConsumer: () => null };
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, destinationJournal: journal, backupExportJobs: new Map() });
    provider.initialize();
    expect(provider.reconcileSourceRelease(FIRST_ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('source acquisition does not trust malformed settled evidence retained on a live job', async () => {
  const roots = prepareRoots('release-approval-invalid-evidence');
  let safeToRemove = false;
  try {
    const jobs = new Map();
    const provider = createProvider(roots, { jobs, nowFn: () => 2_000 });
    const source = await createSource(roots, provider);
    const job = jobs.get(JOB_ID);
    job.exportArtifactEvidence = { jobId: JOB_ID, archiveVersion: 1, archiveScope: 'selective',
      kind: 'plain', sha256: source.archive.sha256, bytes: source.archive.size };

    expect(() => provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: '00000000-0000-4000-8000-000000000990' }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE' }));
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});
