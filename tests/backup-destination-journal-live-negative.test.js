'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupDestinationJournal, INDEX_FILE } = require('../lib/backup-destination-journal');
const { openPrivateStagingRoot } = require('../lib/backup-managed-export-staging');
const { removeOwnedLink, syncDirectory, fileNames } = require('../lib/backup-destination-publication');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000471';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000472';
const SECOND_ATTEMPT_ID = '00000000-0000-4000-8000-000000000473';
const IDEMPOTENCY_KEY = '00000000-0000-4000-8000-000000000474';
const SECOND_IDEMPOTENCY_KEY = '00000000-0000-4000-8000-000000000475';

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = createPrivateDirectory(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'registered-destination');
  return { root, notesDir, stagingDir, destinationRoot };
}

function fileIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size };
}

function sourceIdentity(filePath) {
  const stat = fs.lstatSync(filePath);
  return { ...fileIdentity(filePath), mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function destinationIdentity(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

function createJournal(roots, fsImpl = fs) {
  const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: fsImpl, path, nowFn: () => 2_000 });
  journal.loadBeforeCleanup();
  return journal;
}

function createLiveAttempt(journal, roots, attemptId, idempotencyKey) {
  const sourcePath = exportJobFilePaths(roots.stagingDir, JOB_ID).readyPath;
  const sourceBytes = Buffer.from('generated portable source archive for live negative transition');
  fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
  const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
  const record = destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId: JOB_ID,
    sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
    destinationIdentity: destinationIdentity(roots.destinationRoot), now: 1_000 });
  journal.createAttempt(record);
  return { record, sourcePath, sourceBytes, sourceSha256 };
}

function createOwnedTemp(journal, roots, attemptId,
  tempBytes = Buffer.from('generated closed unpublished temp')) {
  journal.updateAttempt(attemptId, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const tempLeaf = fileNames(attemptId).archiveTemp;
  const tempPath = path.join(roots.destinationRoot, tempLeaf);
  fs.writeFileSync(tempPath, tempBytes, { flag: 'wx', mode: 0o600 });
  const tempIdentity = fileIdentity(tempPath);
  journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity, updatedAt: 1_003 });
  journal.updateAttempt(attemptId, { status: 'copying', phase: 'copying', copiedBytes: tempBytes.length,
    updatedAt: 1_004 });
  return { tempLeaf, tempPath, tempBytes, tempIdentity };
}

function removeOwnedTemp(roots, temp) {
  const root = openPrivateStagingRoot(fs, path, roots.destinationRoot, false);
  try {
    removeOwnedLink({ fs, rootFd: root.fd, leaf: temp.tempLeaf, expectedIdentity: temp.tempIdentity,
      uid: process.getuid(), allowedLinks: [1] });
    syncDirectory({ fs, rootFd: root.fd });
  } finally { fs.closeSync(root.fd); }
}

function terminalPatch(status, copiedBytes, updatedAt, sourceHold = true) {
  return { status, phase: status, tempIdentity: null, copiedBytes, outputSha256: null, outputBytes: null,
    errorCode: status === 'failed' ? 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' : null,
    sourceHold, updatedAt };
}

test('live failed cleanup commits a durable terminal HOLD before separate source release', () => {
  const roots = prepareRoots('journal-live-failed-hold');
  let safeToRemove = false;
  try {
    const journal = createJournal(roots);
    createLiveAttempt(journal, roots, ATTEMPT_ID, IDEMPOTENCY_KEY);
    const temp = createOwnedTemp(journal, roots, ATTEMPT_ID);
    removeOwnedTemp(roots, temp);

    const failed = journal.updateAttempt(ATTEMPT_ID,
      terminalPatch('failed', temp.tempBytes.length, 1_005));
    expect(fs.existsSync(temp.tempPath)).toBe(false);
    expect(failed).toMatchObject({ status: 'failed', phase: 'failed', resumePhase: 'failed',
      sourceHold: true, copiedBytes: temp.tempBytes.length, tempIdentity: null,
      publishedIdentity: null, receiptIdentity: null, outputSha256: null, outputBytes: null, verifiedAt: null });
    expect(journal.listPending().map(item => item.attemptId)).toEqual([ATTEMPT_ID]);

    const restarted = createJournal(roots);
    expect(restarted.getAttempt(ATTEMPT_ID)).toMatchObject({ status: 'failed', sourceHold: true,
      copiedBytes: temp.tempBytes.length, verifiedAt: null, tempIdentity: null });
    expect(restarted.status()).toMatchObject({ blocked: false, hasSourceHolds: true });
    expect(restarted.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);

    const released = restarted.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_006 });
    expect(released).toMatchObject({ status: 'failed', sourceHold: false, copiedBytes: temp.tempBytes.length,
      outputSha256: null, outputBytes: null, verifiedAt: null });
    expect(restarted.status()).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
    expect(restarted.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('live cancellation uses a two-write HOLD checkpoint before reporting the source release', () => {
  const roots = prepareRoots('journal-live-cancel-two-write');
  let safeToRemove = false;
  try {
    const snapshots = [];
    let capture = false;
    const observeFs = Object.create(fs);
    observeFs.renameSync = (from, to) => {
      const renamed = fs.renameSync(from, to);
      if (capture && path.basename(String(to)) === INDEX_FILE) {
        const index = JSON.parse(fs.readFileSync(path.join(roots.stagingDir, INDEX_FILE), 'utf8'));
        snapshots.push(index.attempts.find(attempt => attempt.attemptId === ATTEMPT_ID));
      }
      return renamed;
    };
    const journal = createJournal(roots, observeFs);
    createLiveAttempt(journal, roots, ATTEMPT_ID, IDEMPOTENCY_KEY);
    const temp = createOwnedTemp(journal, roots, ATTEMPT_ID);
    journal.updateAttempt(ATTEMPT_ID, { status: 'cancel-requested', phase: 'cancel-requested', updatedAt: 1_005 });
    removeOwnedTemp(roots, temp);

    capture = true;
    const cancelled = journal.updateAttempt(ATTEMPT_ID,
      terminalPatch('cancelled', temp.tempBytes.length, 1_006, false));
    capture = false;

    expect(fs.existsSync(temp.tempPath)).toBe(false);
    expect(snapshots.map(item => ({ status: item.status, phase: item.phase, sourceHold: item.sourceHold })))
      .toEqual([{ status: 'cancelled', phase: 'cancelled', sourceHold: true },
        { status: 'cancelled', phase: 'cancelled', sourceHold: false }]);
    expect(cancelled).toMatchObject({ status: 'cancelled', sourceHold: false, copiedBytes: temp.tempBytes.length,
      verifiedAt: null, tempIdentity: null, publishedIdentity: null, receiptIdentity: null });
    expect(journal.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    expect(journal.holdsSourceJob(JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test.each([
  ['terminal HOLD persist', 'index file'], ['terminal HOLD persist', 'staging root'],
  ['source release persist', 'index file'], ['source release persist', 'staging root']
])('%s %s close fault leaves a durable HOLD or restart-derived family barrier', (persistStage, closeTarget) => {
  const roots = prepareRoots(`journal-${persistStage}-${closeTarget}`);
  let safeToRemove = false;
  try {
    let armed = false;
    let injected = false;
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      const target = closeTarget === 'index file' ? currentPath === indexPath
        : currentPath === path.resolve(roots.stagingDir);
      if (armed && !injected && target) {
        injected = true;
        throw Object.assign(new Error('generated terminal release close fault'), { code: 'EIO' });
      }
    };
    const journal = createJournal(roots, faultFs);
    const source = createLiveAttempt(journal, roots, ATTEMPT_ID, IDEMPOTENCY_KEY);
    const temp = createOwnedTemp(journal, roots, ATTEMPT_ID);
    removeOwnedTemp(roots, temp);
    if (persistStage === 'source release persist') {
      journal.updateAttempt(ATTEMPT_ID, terminalPatch('failed', temp.tempBytes.length, 1_005));
      armed = true;
      expect(() => journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_006 }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    } else {
      armed = true;
      expect(() => journal.updateAttempt(ATTEMPT_ID,
        terminalPatch('failed', temp.tempBytes.length, 1_005, false)))
        .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    }
    expect(injected).toBe(true);
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true, hasSourceHolds: true });

    const restarted = createJournal(roots);
    const persisted = restarted.getAttempt(ATTEMPT_ID);
    expect(persisted).toMatchObject({ status: 'failed', phase: 'failed', verifiedAt: null,
      copiedBytes: temp.tempBytes.length, tempIdentity: null, publishedIdentity: null, receiptIdentity: null });
    if (persistStage === 'terminal HOLD persist') {
      expect(persisted.sourceHold).toBe(true);
      expect(restarted.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    } else {
      expect(persisted.sourceHold).toBe(false);
      expect(restarted.status()).toMatchObject({ blocked: false, hasSourceHolds: true, sourceReleaseBarriers: 1 });
      expect(restarted.needsSourceReleaseReconciliation(ATTEMPT_ID)).toBe(true);
    }
    expect(fs.existsSync(source.sourcePath)).toBe(true);
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});

test('live negative transitions reject publication evidence, binding changes, regressions, and unresolved I/O', () => {
  const roots = prepareRoots('journal-live-negative-refusals');
  let safeToRemove = false;
  try {
    const journal = createJournal(roots);
    const source = createLiveAttempt(journal, roots, ATTEMPT_ID, IDEMPOTENCY_KEY);
    const temp = createOwnedTemp(journal, roots, ATTEMPT_ID);
    const current = journal.getAttempt(ATTEMPT_ID);
    const negative = terminalPatch('failed', temp.tempBytes.length, current.updatedAt + 1);
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative,
      copiedBytes: temp.tempBytes.length - 1 })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative, updatedAt: current.updatedAt - 1 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative,
      tempIdentity: { ...temp.tempIdentity, ino: temp.tempIdentity.ino + 1 } }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    for (const [field, value] of [
      ['sourceJobId', '00000000-0000-4000-8000-000000000478'],
      ['sourceIdentity', { ...source.record.sourceIdentity, ino: source.record.sourceIdentity.ino + 1 }],
      ['destinationIdentity', { ...source.record.destinationIdentity, ino: source.record.destinationIdentity.ino + 1 }],
      ['configRevision', 'b'.repeat(64)], ['idempotencyKey', '00000000-0000-4000-8000-000000000479']
    ]) {
      expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative, [field]: value }))
        .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    }
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative, verifiedAt: 1_000 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative,
      outputSha256: source.sourceSha256, outputBytes: source.sourceBytes.length }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.updateAttempt(ATTEMPT_ID, { status: 'cancelled', phase: 'cancelled',
      tempIdentity: null, copiedBytes: temp.tempBytes.length, outputSha256: null, outputBytes: null,
      updatedAt: current.updatedAt + 1 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(fs.existsSync(temp.tempPath)).toBe(true);

    const uncertain = journal.updateAttempt(ATTEMPT_ID, { status: 'completion-uncertain',
      phase: 'copying', updatedAt: current.updatedAt + 1 });
    expect(uncertain.status).toBe('completion-uncertain');
    expect(() => journal.updateAttempt(ATTEMPT_ID, { ...negative, updatedAt: current.updatedAt + 2 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(ATTEMPT_ID, { status: 'failed', phase: 'failed',
      tempIdentity: null, copiedBytes: temp.tempBytes.length, outputSha256: null, outputBytes: null,
      errorCode: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED', sourceHold: false,
      updatedAt: current.updatedAt + 2 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    removeOwnedTemp(roots, temp);
    const recovered = journal.reconcileAttempt(ATTEMPT_ID, { status: 'failed', phase: 'failed',
      tempIdentity: null, copiedBytes: temp.tempBytes.length, outputSha256: null, outputBytes: null,
      errorCode: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED', updatedAt: current.updatedAt + 2 });
    expect(recovered).toMatchObject({ status: 'failed', sourceHold: true, tempIdentity: null,
      publishedIdentity: null, receiptIdentity: null, verifiedAt: null });

    const ambiguousRecord = { ...source.record, attemptId: SECOND_ATTEMPT_ID,
      idempotencyKey: SECOND_IDEMPOTENCY_KEY };
    journal.createAttempt(ambiguousRecord);
    const ambiguousTemp = createOwnedTemp(journal, roots, SECOND_ATTEMPT_ID, source.sourceBytes);
    journal.updateAttempt(SECOND_ATTEMPT_ID, { status: 'verifying', phase: 'readback',
      outputSha256: source.sourceSha256, outputBytes: source.sourceBytes.length, updatedAt: 1_005 });
    journal.updateAttempt(SECOND_ATTEMPT_ID, { phase: 'publication-intent', updatedAt: 1_006 });
    journal.updateAttempt(SECOND_ATTEMPT_ID, { status: 'completion-uncertain',
      phase: 'publication-intent', updatedAt: 1_007 });
    expect(() => journal.updateAttempt(SECOND_ATTEMPT_ID, terminalPatch('failed', source.sourceBytes.length, 1_008)))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(fs.existsSync(ambiguousTemp.tempPath)).toBe(true);

    const publishedRecord = { ...source.record,
      attemptId: '00000000-0000-4000-8000-000000000476',
      idempotencyKey: '00000000-0000-4000-8000-000000000477' };
    journal.createAttempt(publishedRecord);
    const publishTemp = createOwnedTemp(journal, roots, publishedRecord.attemptId, source.sourceBytes);
    journal.updateAttempt(publishedRecord.attemptId, { status: 'verifying', phase: 'readback',
      outputSha256: source.sourceSha256, outputBytes: source.sourceBytes.length, updatedAt: 1_005 });
    journal.updateAttempt(publishedRecord.attemptId, { phase: 'publication-intent', updatedAt: 1_006 });
    const archivePath = path.join(roots.destinationRoot, fileNames(publishedRecord.attemptId).archive);
    fs.linkSync(publishTemp.tempPath, archivePath);
    fs.unlinkSync(publishTemp.tempPath);
    const publishedIdentity = fileIdentity(archivePath);
    journal.updateAttempt(publishedRecord.attemptId, { phase: 'published', tempIdentity: null,
      publishedIdentity, updatedAt: 1_007 });
    expect(() => journal.updateAttempt(publishedRecord.attemptId,
      terminalPatch('failed', source.sourceBytes.length, 1_008)))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.updateAttempt(publishedRecord.attemptId, { ...terminalPatch('failed',
      source.sourceBytes.length, 1_008), publishedIdentity: null }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));

    const receiptPath = path.join(roots.destinationRoot, fileNames(publishedRecord.attemptId).receipt);
    fs.writeFileSync(receiptPath, Buffer.alloc(256, 0x52), { flag: 'wx', mode: 0o600 });
    const receiptIdentity = fileIdentity(receiptPath);
    journal.updateAttempt(publishedRecord.attemptId, { phase: 'receipt-published', receiptIdentity,
      verifiedAt: 1_500, updatedAt: 1_009 });
    expect(() => journal.updateAttempt(publishedRecord.attemptId, { ...terminalPatch('failed',
      source.sourceBytes.length, 1_010), publishedIdentity: null, receiptIdentity: null, verifiedAt: null }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    safeToRemove = true;
  } finally { removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove }); }
});
