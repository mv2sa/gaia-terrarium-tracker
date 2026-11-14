'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { createBackupDestinationJournal } = require('../lib/backup-destination-journal');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupManagedExportStaging, managedExportJobFilePaths, RECEIPT_LIMIT } =
  require('../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000d01';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000d02';
const DESTINATION_ID = '00000000-0000-4000-8000-000000000d03';
const PASSPHRASE = 'G'.repeat(43);
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000d04',
  keyId: '00000000-0000-4000-8000-000000000d05',
  fingerprint: crypto.createHash('sha256').update(PASSPHRASE).digest('hex'), expectedRevision: 2 });
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const notesRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(notesRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fs.writeFileSync(path.join(terrariumDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  return { root, notesDir, stagingDir, destinationRoot };
}

const jobsByProvider = new WeakMap();

function createProvider(roots, { fsImpl = fs, jobs = new Map() } = {}) {
  const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: fsImpl, path, nowFn: () => 2_000 });
  const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, fs: fsImpl, path, nowFn: () => 2_000,
  backupExportJobs: jobs, destinationJournal: journal,
  managedExportStagingFactory: options => createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn: () => 2_000 }) });
  provider.initialize();
  jobsByProvider.set(provider, jobs);
  return provider;
}

async function createPlainSource(roots, provider) {
  const paths = exportJobFilePaths(roots.stagingDir, JOB_ID);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.readyPath, scratchDir: paths.scratchDir });
  const job = { id: JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection, encryption: null, bytes: { archive: archive.size },
    sha256: archive.sha256, path: archive.path, finishedAt: 1_000, pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated plain source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(JOB_ID, job);
  return { job, archive, evidence, paths };
}

async function createManagedSourceForReceiptGuard(roots, provider) {
  const paths = provider.managedExportStaging.reserve(JOB_ID, MANAGED_SELECTION);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.archivePath, scratchDir: paths.scratchDir,
    encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } });
  provider.managedExportStaging.publishCompletion({ jobId: JOB_ID, selection: MANAGED_SELECTION,
    archive, completedAt: 1_000 });
  const job = { id: JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: true,
    selection: archive.manifest.selection, encryption: { ...MANAGED_SELECTION },
    bytes: { archive: archive.size }, sha256: archive.sha256, path: archive.path, finishedAt: 1_000,
    pendingCleanupPaths: [] };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated managed source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(JOB_ID, job);
  return { job, archive, evidence, paths };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function seedVerifiedAttempt(journal, roots, source, { managed = source.job.managedExport === true } = {}) {
  const attempt = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID,
    sourceJobId: JOB_ID, sourceSha256: source.archive.sha256, sourceBytes: source.archive.size,
    sourceIdentity: source.evidence.identity, sourceKind: managed ? 'managed' : 'plain',
    sourceSelection: managed ? MANAGED_SELECTION : null,
    destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
  journal.createAttempt(attempt);
  journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const temp = { dev: attempt.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
    nlink: 1, size: 0 };
  journal.updateAttempt(ATTEMPT_ID, { phase: 'temp-owned', tempIdentity: temp, updatedAt: 1_003 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'copying', copiedBytes: source.archive.size,
    tempIdentity: { ...temp, size: source.archive.size }, updatedAt: 1_004 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'verifying', phase: 'readback',
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: 1_005 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'publication-intent', updatedAt: 1_006 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'published', tempIdentity: null,
    publishedIdentity: { ...temp, ino: 12, size: source.archive.size }, updatedAt: 1_007 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'receipt-published',
    receiptIdentity: { ...temp, ino: 13, size: 256 }, verifiedAt: 1_500, updatedAt: 1_008 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'verified', phase: 'complete',
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: 1_009 });
  journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_010 });
}

function descriptorsWithin(root) {
  return fs.readdirSync('/proc/self/fd').flatMap(fd => {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return target === root || target.startsWith(`${root}${path.sep}`) ? [{ fd, target }] : [];
    } catch (_) { return []; }
  });
}

test('root replacement between family inspection and final source stat cannot certify shutdown retention', async () => {
  const roots = prepareRoots('retained-shutdown-root-replacement-race');
  let allConsumersClosed = false;
  let replaceOnSecondSourceStat = false;
  let sourceStatCalls = 0;
  const displacedStagingDir = path.join(roots.root, 'displaced-staging');
  try {
    const observedFs = Object.create(fs);
    observedFs.lstatSync = (target, ...args) => {
      if (replaceOnSecondSourceStat && typeof target === 'string' &&
          target.startsWith('/proc/self/fd/') && path.basename(target) === `backup-export-${JOB_ID}.zip`) {
        sourceStatCalls++;
        if (sourceStatCalls === 2) {
          fs.renameSync(roots.stagingDir, displacedStagingDir);
          fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
          fs.chmodSync(roots.stagingDir, 0o700);
        }
      }
      return fs.lstatSync(target, ...args);
    };
    const provider = createProvider(roots, { fsImpl: observedFs });
    const source = await createPlainSource(roots, provider);
    seedVerifiedAttempt(provider.destinationJournal, roots, source);
    const originalArchive = fs.readFileSync(source.paths.readyPath);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);
    replaceOnSecondSourceStat = true;

    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(sourceStatCalls).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(source.job.path)).toBe(false);
    expect(fs.readFileSync(path.join(displacedStagingDir, path.basename(source.paths.readyPath)))
      .equals(originalArchive)).toBe(true);
    expect(provider.destinationJournal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(descriptorsWithin(roots.root)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (descriptorsWithin(roots.root).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});

test('bounded receipt guard reads no oversized bytes and rejects same-size digest corruption', async () => {
  const roots = prepareRoots('retained-shutdown-bounded-receipt');
  let allConsumersClosed = false;
  try {
    const receiptPath = managedExportJobFilePaths(roots.stagingDir, JOB_ID).receiptPath;
    const observedFs = Object.create(fs);
    let receiptBytesRead = 0;
    let receiptCloseCalls = 0;
    observedFs.readSync = (fd, buffer, offset, length, position) => {
      const count = fs.readSync(fd, buffer, offset, length, position);
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === receiptPath) receiptBytesRead += count;
      return count;
    };
    observedFs.closeSync = fd => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === receiptPath) receiptCloseCalls++;
      return fs.closeSync(fd);
    };
    const provider = createProvider(roots, { fsImpl: observedFs });
    const source = await createManagedSourceForReceiptGuard(roots, provider);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { managed: true });
    const originalReceipt = fs.readFileSync(receiptPath);
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(true);

    const sameSizeTamper = Buffer.from(originalReceipt);
    sameSizeTamper[0] = sameSizeTamper[0] === 0x7b ? 0x5b : 0x7b;
    fs.writeFileSync(receiptPath, sameSizeTamper, { mode: 0o600 });
    receiptBytesRead = 0;
    receiptCloseCalls = 0;
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(receiptBytesRead).toBe(sameSizeTamper.length);
    expect(receiptBytesRead).toBeLessThanOrEqual(RECEIPT_LIMIT);
    expect(receiptCloseCalls).toBe(1);

    fs.writeFileSync(receiptPath, Buffer.alloc(RECEIPT_LIMIT * 8, 0x41), { mode: 0o600 });
    receiptBytesRead = 0;
    receiptCloseCalls = 0;
    expect(provider.canRetainSourceAtShutdown(JOB_ID)).toBe(false);
    expect(receiptBytesRead).toBe(0);
    expect(receiptCloseCalls).toBe(1);
    expect(descriptorsWithin(roots.root)).toEqual([]);
    allConsumersClosed = true;
  } finally {
    if (descriptorsWithin(roots.root).length === 0) allConsumersClosed = true;
    removeOwnedFixture(roots.root, { allConsumersClosed });
  }
});
