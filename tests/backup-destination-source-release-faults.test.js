'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupDestinationJournal, INDEX_FILE } = require('../lib/backup-destination-journal');
const { createBackupManagedExportStaging, openPrivateStagingRoot } = require('../lib/backup-managed-export-staging');
const { ENCRYPTION_MODE } = require('../lib/backup-encrypted-zip');
const { removeOwnedLink, syncDirectory, fileNames } = require('../lib/backup-destination-publication');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000901';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000911';
const DESTINATION_ID = '00000000-0000-4000-8000-000000000921';
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  { id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }
] });
const PASSPHRASE = 'S'.repeat(43);
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000961',
  keyId: '00000000-0000-4000-8000-000000000962',
  fingerprint: crypto.createHash('sha256').update(PASSPHRASE).digest('hex'), expectedRevision: 7 });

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

function sourceIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function createProvider(roots, { jobs = new Map(), journal = null, fsImpl = fs, nowFn = () => 1_000,
  ttl = 15 * 60 * 1000 } = {}) {
  const destinationJournal = journal || createBackupDestinationJournal({ stagingDir: roots.stagingDir,
    fs: fsImpl, path, nowFn });
  const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: String(ttl) }, notesDir: roots.notesDir, fs: fsImpl, path, nowFn,
    backupExportJobs: jobs, destinationJournal });
  jobsByProvider.set(provider, jobs);
  provider.initialize();
  return provider;
}

async function createSource(roots, provider, jobId) {
  const files = exportJobFilePaths(roots.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: files.tmpPath, destPath: files.readyPath, scratchDir: files.scratchDir });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection, encryption: null, bytes: { archive: archive.size },
    sha256: archive.sha256, path: archive.path, finishedAt: 1_000 };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(jobId, job);
  return { archive, job, evidence, paths: files };
}

async function createManagedSource(roots, provider, jobId) {
  const files = provider.managedExportStaging.reserve(jobId, MANAGED_SELECTION);
  const archive = await createBackupArchiveToFile({ notesDir: roots.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: files.tmpPath, destPath: files.archivePath, scratchDir: files.scratchDir,
    encryption: { mode: ENCRYPTION_MODE, passphrase: PASSPHRASE } });
  provider.managedExportStaging.publishCompletion({ jobId, selection: MANAGED_SELECTION, archive, completedAt: 1_000 });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: true,
    selection: archive.manifest.selection, encryption: { ...MANAGED_SELECTION }, bytes: { archive: archive.size },
    sha256: archive.sha256, path: archive.path, finishedAt: 1_000 };
  const evidence = provider.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated managed source failed settled-artifact registration.');
  jobsByProvider.get(provider).set(jobId, job);
  return { archive, job, evidence, paths: files };
}

function seedVerifiedAttempt(journal, roots, source, { hold = true, managed = false } = {}) {
  const record = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID,
    sourceJobId: source.job.id, sourceSha256: source.archive.sha256, sourceBytes: source.archive.size,
    sourceIdentity: source.evidence.identity, sourceKind: managed ? 'managed' : 'plain',
    sourceSelection: managed ? MANAGED_SELECTION : null,
    destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
  journal.createAttempt(record);
  journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const temp = { dev: record.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
    nlink: 1, size: 0 };
  journal.updateAttempt(ATTEMPT_ID, { phase: 'temp-owned', tempIdentity: temp, updatedAt: 1_003 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'copying', copiedBytes: source.archive.size,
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
  if (!hold) journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_010 });
  return journal.getAttempt(ATTEMPT_ID);
}

const jobsByProvider = new WeakMap();


test('negative terminal reconciliation rejects prior publication evidence and identity replacement', () => {
  const roots = prepareRoots('negative-evidence-refusal');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 1_000 });
    const sourceBytes = Buffer.from('generated negative validation source');
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const digest = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const journal = provider.destinationJournal;
    const record = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID,
      sourceJobId: JOB_ID, sourceSha256: digest, sourceBytes: sourceBytes.length,
      sourceIdentity: sourceIdentity(sourcePath), destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
    journal.createAttempt(record);
    journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
    journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
    const tempIdentity = { dev: record.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
      nlink: 1, size: sourceBytes.length };
    journal.updateAttempt(ATTEMPT_ID, { phase: 'temp-owned', tempIdentity, updatedAt: 1_003 });
    journal.updateAttempt(ATTEMPT_ID, { phase: 'copying', copiedBytes: sourceBytes.length, updatedAt: 1_004 });
    journal.updateAttempt(ATTEMPT_ID, { status: 'verifying', phase: 'readback',
      outputSha256: digest, outputBytes: sourceBytes.length, updatedAt: 1_005 });
    journal.updateAttempt(ATTEMPT_ID, { phase: 'publication-intent', updatedAt: 1_006 });
    journal.updateAttempt(ATTEMPT_ID, { status: 'completion-uncertain', phase: 'publication-intent', updatedAt: 1_007 });
    const published = { ...tempIdentity, ino: 12 };
    journal.reconcileAttempt(ATTEMPT_ID, { status: 'verifying', phase: 'published', tempIdentity: null,
      publishedIdentity: published, updatedAt: 1_008 });
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: 'failed', phase: 'failed', tempIdentity: null,
      copiedBytes: sourceBytes.length, outputSha256: null, outputBytes: null, updatedAt: 1_009 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: 'verifying', phase: 'published',
      publishedIdentity: { ...published, ino: published.ino + 1 }, updatedAt: 1_009 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'reconciliation-required',
      resumePhase: 'published', publishedIdentity: published, sourceHold: true });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('active source checkpoints preserve HOLD and cannot use terminal-release acknowledgement', async () => {
  const roots = prepareRoots('release-active-source-refusal');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 1_000 });
    const source = await createSource(roots, provider, JOB_ID);
    const journal = provider.destinationJournal;
    const record = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION_ID,
      sourceJobId: JOB_ID, sourceSha256: source.archive.sha256, sourceBytes: source.archive.size,
      sourceIdentity: source.evidence.identity, destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
    journal.createAttempt(record);
    expect(() => journal._beginSourceReleaseReconciliation([ATTEMPT_ID]))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
    journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'source-acquired', updatedAt: 1_002 });
    const reconciliation = journal.updateAttempt(ATTEMPT_ID, { status: 'reconciliation-required',
      phase: 'reconciliation-required', updatedAt: 1_003 });
    expect(reconciliation).toMatchObject({ status: 'reconciliation-required', resumePhase: 'source-acquired', sourceHold: true });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(provider.reconcileSourceRelease('not-a-terminal-attempt')).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('source-root substitution refuses reconciliation without adopting the replacement directory', async () => {
  const roots = prepareRoots('release-root-substitution');
  let safeToRemove = false;
  try {
    const provider = createProvider(roots, { nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: false });
    const oldStaging = path.join(roots.root, 'staging-before-substitution');
    fs.renameSync(roots.stagingDir, oldStaging);
    fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
    fs.chmodSync(roots.stagingDir, 0o700);

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(path.join(oldStaging, path.basename(source.paths.readyPath)))).toBe(true);
    expect(fs.readdirSync(roots.stagingDir)).toEqual([]);
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('uncertain release-index status at provider startup fences every source cleanup', () => {
  const roots = prepareRoots('release-startup-status-fault');
  let safeToRemove = false;
  try {
    let statusCalls = 0;
    const journal = { loadBeforeCleanup() {}, holdsSourceJob: () => false,
      status() { if (++statusCalls === 1) throw new Error('generated release status fault'); return { blocked: false }; },
      bindStagingIdentity() {}, getAttempt: () => null, listPending: () => [], reconcileAttempt() {},
      sourceForConsumer: () => null };
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, destinationJournal: journal, backupExportJobs: new Map() });
    expect(provider.initialize().blocked).toBe(true);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(provider.state().journal.blocked).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('source-barrier refresh failure after the release commit fails closed on a staging-root swap', async () => {
  const roots = prepareRoots('release-barrier-refresh-swap');
  let safeToRemove = false;
  try {
    let swapOnRootClose = false;
    const staleStaging = path.join(roots.root, 'staging-before-substitution');
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const descriptorPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (swapOnRootClose && descriptorPath === path.resolve(roots.stagingDir)) {
        swapOnRootClose = false;
        fs.renameSync(roots.stagingDir, staleStaging);
        fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
        fs.chmodSync(roots.stagingDir, 0o700);
      }
    };
    const provider = createProvider(roots, { fsImpl: faultFs, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    const journal = provider.destinationJournal;
    seedVerifiedAttempt(journal, roots, source, { hold: true });
    swapOnRootClose = true;
    expect(() => journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_010 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true, hasSourceHolds: true });
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(fs.existsSync(path.join(staleStaging, path.basename(source.paths.readyPath)))).toBe(true);
    const committed = JSON.parse(fs.readFileSync(path.join(staleStaging, INDEX_FILE), 'utf8')).attempts[0];
    expect(committed).toMatchObject({ status: 'verified', sourceHold: false });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a same-name source replacement during the release-index checkpoint re-arms the family barrier', async () => {
  const roots = prepareRoots('release-source-replacement-race');
  let safeToRemove = false;
  try {
    let replaceAfterReadback = false;
    let replaced = false;
    const sourcePath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
    const foreignBytes = Buffer.from('generated replacement after owned cleanup');
    const faultFs = Object.create(fs);
    faultFs.readSync = (fd, ...args) => {
      const read = fs.readSync(fd, ...args);
      if (replaceAfterReadback && !replaced &&
          fs.realpathSync(`/proc/self/fd/${fd}`) === path.join(roots.stagingDir, INDEX_FILE)) {
        replaced = true;
        fs.writeFileSync(sourcePath, foreignBytes, { flag: 'wx', mode: 0o600 });
      }
      return read;
    };
    const provider = createProvider(roots, { fsImpl: faultFs, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: true });
    replaceAfterReadback = true;

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(replaced).toBe(true);
    expect(fs.readFileSync(sourcePath)).toEqual(foreignBytes);
    expect(provider.destinationJournal.getAttempt(ATTEMPT_ID).sourceHold).toBe(false);
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(provider.state().journal).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('provider retries after an uncertain source-release acknowledgement without reacquiring the artifact', async () => {
  const roots = prepareRoots('release-acknowledgement-retry');
  let safeToRemove = false;
  try {
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    let failReleaseAcknowledgement = true;
    const journalWithCloseoutFault = { ...journal,
      _finishSourceReleaseReconciliation(token, familyPresent) {
        if (failReleaseAcknowledgement && familyPresent === false) {
          failReleaseAcknowledgement = false;
          throw Object.assign(new Error('generated release acknowledgement fault'), { code: 'EIO' });
        }
        return journal._finishSourceReleaseReconciliation(token, familyPresent);
      } };
    const provider = createProvider(roots, { journal: journalWithCloseoutFault, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    seedVerifiedAttempt(journalWithCloseoutFault, roots, source, { hold: true });

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: true, cleanupComplete: true, reconciliationRequired: false
    });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    expect(journal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', sourceHold: false,
      verifiedAt: 1_500 });
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('a persistent token-closeout fault keeps provider cleanup fenced after the source unlink', async () => {
  const roots = prepareRoots('release-token-closeout-persistent-fault');
  let safeToRemove = false;
  try {
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    let finishCalls = 0;
    const refusingJournal = { ...journal, _finishSourceReleaseReconciliation() {
      finishCalls++;
      throw Object.assign(new Error('generated persistent token closeout fault'), { code: 'EIO' });
    } };
    const provider = createProvider(roots, { journal: refusingJournal, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    seedVerifiedAttempt(refusingJournal, roots, source, { hold: false });

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(finishCalls).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(provider.state().blocked).toBe(true);
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: false, sourceReleaseBarriers: 0 });
    expect(restartedJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('provider root close failure after source unlink stays runtime-fenced without a retry', async () => {
  const roots = prepareRoots('release-provider-root-close');
  const sentinelPath = path.join(roots.root, 'generated-root-close-sentinel');
  let sentinelFd;
  let safeToRemove = false;
  try {
    let failRootClose = false;
    let rootCloseCalls = 0;
    let descriptorReused = false;
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const descriptorPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (!failRootClose || descriptorPath !== path.resolve(roots.stagingDir)) return;
      rootCloseCalls++;
      const fillerFds = [];
      while (true) {
        const filler = fs.openSync('/dev/null', 'r');
        if (filler === fd) { fs.closeSync(filler); break; }
        if (filler > fd) { fs.closeSync(filler); throw new Error('generated root descriptor reuse fixture failed'); }
        fillerFds.push(filler);
      }
      sentinelFd = fs.openSync(sentinelPath, 'wx', 0o600);
      descriptorReused = sentinelFd === fd;
      for (const filler of fillerFds) fs.closeSync(filler);
      throw Object.assign(new Error('generated provider root close fault'), { code: 'EIO' });
    };
    const provider = createProvider(roots, { fsImpl: faultFs, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: false });
    failRootClose = true;
    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(rootCloseCalls).toBe(1);
    expect(descriptorReused).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(provider.state().sourceReleaseBarriers).toBe(1);
    const sentinelBytes = Buffer.from('root descriptor was not closed again');
    fs.writeSync(sentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBytes);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: false, sourceReleaseBarriers: 0 });
    expect(restartedJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(false);
    safeToRemove = true;
  } finally {
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test.each(['synchronous close throw', 'close adapter fd mismatch'])('reader close uncertainty from %s retains the exact source lease', async failure => {
  const roots = prepareRoots(`release-reader-${failure.replaceAll(' ', '-')}`);
  let safeToRemove = false;
  let lease;
  let readerFd;
  let sourceIdentity;
  try {
    let closeCalls = 0;
    let adapterCalls = 0;
    const faultFs = Object.create(fs);
    faultFs.read = (fd, buffer, offset, length, position, callback) => {
      readerFd = fd;
      return fs.read(fd, buffer, offset, length, position, callback);
    };
    if (failure === 'synchronous close throw') {
      faultFs.close = () => { closeCalls++; throw Object.assign(new Error('generated synchronous close fault'), { code: 'EIO' }); };
    }
    faultFs.createReadStream = (name, options) => {
      const ownerFs = options.fs;
      if (failure === 'close adapter fd mismatch') {
        const mismatchedFs = Object.create(ownerFs);
        mismatchedFs.close = (fd, callback) => { adapterCalls++; ownerFs.close(fd + 1, callback); };
        return fs.createReadStream(name, { ...options, fs: mismatchedFs });
      }
      return fs.createReadStream(name, options);
    };
    const provider = createProvider(roots, { fsImpl: faultFs, nowFn: () => 1_000 });
    const source = await createSource(roots, provider, JOB_ID);
    sourceIdentity = source.evidence.identity;
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: '00000000-0000-4000-8000-000000000925' });
    const streamClosed = new Promise(resolve => lease.stream.once('close', resolve));
    lease.stream.resume();
    await streamClosed;
    expect(await lease.closed).toEqual({ closed: false });
    const release = lease.release();
    expect(lease.release()).toBe(release);
    expect(await release).toEqual({ closed: false, released: false });
    const stat = fs.fstatSync(readerFd);
    expect(stat.isFile() && stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino).toBe(true);
    expect(failure === 'synchronous close throw' ? closeCalls : adapterCalls).toBe(1);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(true);
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Keep source if close is uncertain. */ } }
    if (readerFd !== undefined) {
      try {
        const stat = fs.fstatSync(readerFd);
        if (sourceIdentity && stat.isFile() && stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino) {
          fs.closeSync(readerFd);
          safeToRemove = true;
        }
      } catch (error) { if (error?.code !== 'EBADF') throw error; }
    }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('reader close callback is observed once even if the filesystem reports it twice', async () => {
  const roots = prepareRoots('release-reader-close-double-callback');
  let safeToRemove = false;
  let lease;
  let readerFd;
  try {
    let closeCalls = 0;
    let callbackCalls = 0;
    let repeatedCloseCalls = 0;
    const callbackFs = Object.create(fs);
    callbackFs.read = (fd, buffer, offset, length, position, callback) => {
      readerFd = fd;
      return fs.read(fd, buffer, offset, length, position, callback);
    };
    callbackFs.close = (fd, callback) => {
      closeCalls++;
      fs.close(fd, error => { callbackCalls++; callback(error); callbackCalls++; callback(error); });
    };
    callbackFs.createReadStream = (name, options) => {
      const stream = fs.createReadStream(name, options);
      stream.once('close', () => options.fs.close(options.fd, error => {
        if (!error) repeatedCloseCalls++;
      }));
      return stream;
    };
    const provider = createProvider(roots, { fsImpl: callbackFs, nowFn: () => 1_000 });
    const source = await createSource(roots, provider, JOB_ID);
    lease = provider.acquire({ jobId: JOB_ID, expectedSha256: source.archive.sha256,
      expectedBytes: source.archive.size, consumerId: '00000000-0000-4000-8000-000000000926' });
    lease.stream.resume();
    for await (const _chunk of lease.stream) { /* Drain the actual reader before observing close. */ }
    expect(await lease.closed).toEqual({ closed: true });
    expect(await lease.release()).toEqual({ closed: true, released: true });
    expect({ closeCalls, callbackCalls, sourcePreserved: provider.isSourcePreserved(JOB_ID) })
      .toEqual({ closeCalls: 1, callbackCalls: 2, sourcePreserved: false });
    expect(repeatedCloseCalls).toBe(1);
    expect(() => fs.fstatSync(readerFd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    safeToRemove = true;
  } finally {
    if (lease) { try { await lease.release(); } catch (_) { /* Keep source if close is uncertain. */ } }
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('managed source descriptor close uncertainty preserves the C07 pair and re-arms a job barrier', async () => {
  const roots = prepareRoots('release-managed-source-close');
  let safeToRemove = false;
  try {
    let failSourceClose = false;
    let sourceCloseCalls = 0;
    let sourceIdentity;
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const stat = fs.fstatSync(fd);
      const isSource = sourceIdentity && stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino;
      fs.closeSync(fd);
      if (failSourceClose && isSource) {
        sourceCloseCalls++;
        throw Object.assign(new Error('generated managed source close fault'), { code: 'EIO' });
      }
    };
    const provider = createProvider(roots, { fsImpl: faultFs, nowFn: () => 2_000, ttl: 0 });
    const source = await createManagedSource(roots, provider, JOB_ID);
    sourceIdentity = source.evidence.identity;
    seedVerifiedAttempt(provider.destinationJournal, roots, source, { managed: true, hold: false });
    expect(provider.destinationJournal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    failSourceClose = true;

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(sourceCloseCalls).toBe(1);
    expect(fs.existsSync(source.paths.archivePath)).toBe(true);
    expect(fs.existsSync(source.paths.receiptPath)).toBe(true);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(provider.state().sourceReleaseBarriers).toBe(1);
    expect(provider.managedExportStaging.cleanupJob(JOB_ID)).toBe(false);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('uncertain plain source close after unlink stays runtime-fenced without retrying a reused descriptor', async () => {
  const roots = prepareRoots('release-source-close-uncertain');
  const sentinelPath = path.join(roots.root, 'generated-close-sentinel');
  let sentinelFd;
  let sourceIdentity;
  let safeToRemove = false;
  try {
    let failCleanup = false;
    let sourceCloseCalls = 0;
    let descriptorReused = false;
    const faultFs = Object.create(fs);
    faultFs.fsyncSync = fd => {
      if (failCleanup && fs.realpathSync(`/proc/self/fd/${fd}`) === path.resolve(roots.stagingDir)) {
        throw Object.assign(new Error('generated source directory sync fault'), { code: 'EIO' });
      }
      return fs.fsyncSync(fd);
    };
    faultFs.closeSync = fd => {
      const stat = fs.fstatSync(fd);
      const matchesSource = sourceIdentity && stat.dev === sourceIdentity.dev && stat.ino === sourceIdentity.ino;
      fs.closeSync(fd);
      if (!failCleanup || !matchesSource) return;
      sourceCloseCalls++;
      const fillerFds = [];
      while (true) {
        const filler = fs.openSync('/dev/null', 'r');
        if (filler === fd) { fs.closeSync(filler); break; }
        if (filler > fd) { fs.closeSync(filler); throw new Error('generated descriptor reuse fixture failed'); }
        fillerFds.push(filler);
      }
      sentinelFd = fs.openSync(sentinelPath, 'wx', 0o600);
      descriptorReused = sentinelFd === fd;
      for (const filler of fillerFds) fs.closeSync(filler);
      throw Object.assign(new Error('generated source close callback fault'), { code: 'EIO' });
    };
    const jobs = new Map();
    const provider = createProvider(roots, { fsImpl: faultFs, jobs, nowFn: () => 2_000, ttl: 0 });
    const source = await createSource(roots, provider, JOB_ID);
    sourceIdentity = source.evidence.identity;
    const attempt = seedVerifiedAttempt(provider.destinationJournal, roots, source, { hold: false });
    failCleanup = true;

    expect(provider.reconcileSourceRelease(ATTEMPT_ID)).toEqual({
      sourceReleased: false, cleanupComplete: false, reconciliationRequired: true
    });
    expect(sourceCloseCalls).toBe(1);
    expect(descriptorReused).toBe(true);
    expect(fs.existsSync(source.paths.readyPath)).toBe(false);
    expect(provider.isSourcePreserved(JOB_ID)).toBe(true);
    expect(provider.state().sourceReleaseBarriers).toBe(1);
    expect(provider.destinationJournal.getAttempt(ATTEMPT_ID).verifiedAt).toBe(attempt.verifiedAt);
    const sentinelBytes = Buffer.from('reused descriptor was not closed again');
    fs.writeSync(sentinelFd, sentinelBytes, 0, sentinelBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinelPath)).toEqual(sentinelBytes);

    const restartedJournal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, path, nowFn: () => 2_000 });
    const restarted = createProvider(roots, { journal: restartedJournal, jobs: new Map(), nowFn: () => 2_000 });
    expect(restarted.state().journal).toMatchObject({ blocked: false, hasSourceHolds: false, sourceReleaseBarriers: 0 });
    expect(restartedJournal.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'verified', sourceHold: false,
      verifiedAt: attempt.verifiedAt });
    safeToRemove = true;
  } finally {
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});
