'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupDestinationJournal, INDEX_FILE, TEMP_FILE, MAX_INDEX_BYTES,
  validateAttempt, validateIndex, MAX_ATTEMPTS } = require('../lib/backup-destination-journal');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture, destinationAttemptRecord } =
  require('./helpers/backup-destination-fixtures');

const PLAIN_JOB_ID = '00000000-0000-4000-8000-000000000101';
const PLAIN_ATTEMPT_ID = '00000000-0000-4000-8000-000000000201';

function prepareRoots(label) {
  const root = createPrivateFixtureRoot(label);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const stagingDir = path.join(root, 'staging');
  const destinationRoot = createPrivateDirectory(root, 'generated-destination');
  const terrariumDir = createPrivateDirectory(notesDir, 'habitat-1');
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: 'habitat-1',
    terrariums: [{ id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false }]
  }), { mode: 0o600 });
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

test('journal record validators reject malformed bindings, identities, and phase evidence', () => {
  const roots = prepareRoots('journal-schema-validation');
  let safeToRemove = false;
  try {
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated schema source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const base = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000311', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    expect(validateAttempt(base)).toMatchObject({ attemptId: PLAIN_ATTEMPT_ID, status: 'accepted' });

    const selection = { mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000401',
      keyId: '00000000-0000-4000-8000-000000000402', fingerprint: 'a'.repeat(64), expectedRevision: 1 };
    const managed = { ...base, sourceKind: 'managed', sourceSelection: selection };
    expect(validateAttempt(managed)).not.toBeNull();
    const invalidSelections = [undefined, 1, [], { ...selection, extra: true }, { ...selection, mode: 'plain' },
      { ...selection, modelId: 'bad' }, { ...selection, keyId: 'bad' }, { ...selection, fingerprint: 'bad' },
      { ...selection, expectedRevision: -1 }];
    for (const sourceSelection of invalidSelections) {
      expect(validateAttempt({ ...managed, sourceSelection })).toBeNull();
    }

    const tempIdentity = { dev: base.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
      nlink: 1, size: 0 };
    const publishedIdentity = { ...tempIdentity, ino: 12, size: sourceBytes.length };
    const receiptIdentity = { ...tempIdentity, ino: 13, size: 256 };
    const complete = { ...base, status: 'verified', phase: 'complete', resumePhase: 'complete',
      verifiedAt: 1000, copiedBytes: sourceBytes.length, outputSha256: sourceSha256, outputBytes: sourceBytes.length,
      publishedIdentity, receiptIdentity };
    expect(validateAttempt(complete)).not.toBeNull();

    const malformed = [null, [], { ...base, extra: true },
      { ...base, attemptId: 'bad' }, { ...base, idempotencyKey: 'bad' },
      { ...base, requestFingerprint: 'bad' }, { ...base, destinationId: '../private' },
      { ...base, destinationLabel: '' }, { ...base, destinationLabel: 'x'.repeat(121) },
      { ...base, destinationKind: 'cloud' }, { ...base, configRevision: 'bad' },
      { ...base, sourceJobId: 'bad' }, { ...base, sourceSha256: 'bad' },
      { ...base, sourceBytes: 0 }, { ...base, sourceFormatVersion: 1 },
      { ...base, sourceKind: 'managed' }, { ...base, sourceSelection: selection },
      { ...base, sourceIdentity: { ...base.sourceIdentity, uid: -1 } },
      { ...base, sourceIdentity: { ...base.sourceIdentity, mtimeMs: -1 } },
      { ...base, sourceIdentity: { ...base.sourceIdentity, ctimeMs: Number.NaN } },
      { ...base, sourceIdentity: { ...base.sourceIdentity, size: sourceBytes.length + 1 } },
      { ...base, destinationIdentity: { ...base.destinationIdentity, mountFingerprint: 'bad' } },
      { ...base, destinationIdentity: { ...base.destinationIdentity, mode: 0o755 } },
      { ...base, riskAcknowledged: false }, { ...base, riskCondition: 'verified' },
      { ...base, status: 'unknown' }, { ...base, phase: 'unknown' },
      { ...base, sourceHold: 'true' }, { ...base, sourceHold: false }, { ...base, createdAt: -1 },
      { ...base, resumePhase: 'unknown' }, { ...base, verifiedAt: '2026-01-01T00:00:00.000Z' },
      { ...base, verifiedAt: -1 }, { ...base, verifiedAt: 1000 },
      { ...base, updatedAt: base.createdAt - 1 },
      { ...base, tempIdentity: { ...tempIdentity, nlink: 2 } },
      { ...base, publishedIdentity: { ...publishedIdentity, mode: 0o644 } },
      { ...base, receiptIdentity: { ...receiptIdentity, uid: -1 } },
      { ...base, copiedBytes: -1 }, { ...base, outputSha256: 'bad' },
      { ...base, outputBytes: -1 }, { ...base, errorCode: 'not safe' },
      { ...base, status: 'accepted', phase: 'complete' },
      { ...base, status: 'failed', phase: 'failed', resumePhase: 'failed', sourceHold: true,
        verifiedAt: 1, outputBytes: sourceBytes.length, outputSha256: sourceSha256 }];
    for (const attempt of malformed) expect(validateAttempt(attempt)).toBeNull();

    const invalidEvidence = [
      { ...base, copiedBytes: sourceBytes.length + 1 },
      { ...base, outputSha256: sourceSha256 },
      { ...base, status: 'copying', phase: 'temp-owned', resumePhase: 'temp-owned',
        tempIdentity: { ...tempIdentity, dev: tempIdentity.dev + 1 } },
      { ...base, status: 'copying', phase: 'temp-owned', resumePhase: 'temp-owned',
        tempIdentity: { ...tempIdentity, size: sourceBytes.length + 1 } },
      { ...base, status: 'copying', phase: 'temp-owned', resumePhase: 'temp-owned' },
      { ...base, status: 'verifying', phase: 'readback', resumePhase: 'readback', tempIdentity, copiedBytes: 0 },
      { ...base, status: 'verifying', phase: 'publication-intent', resumePhase: 'publication-intent',
        tempIdentity, copiedBytes: sourceBytes.length,
        outputSha256: 'b'.repeat(64), outputBytes: sourceBytes.length },
      { ...base, status: 'verifying', phase: 'published', resumePhase: 'published', tempIdentity: null,
        copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length },
      { ...base, status: 'verifying', phase: 'published', resumePhase: 'published', tempIdentity: null,
        copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length,
        publishedIdentity: { ...publishedIdentity, size: sourceBytes.length + 1 } },
      { ...base, status: 'verifying', phase: 'published', resumePhase: 'published', tempIdentity: null,
        copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length,
        publishedIdentity: { ...publishedIdentity, dev: publishedIdentity.dev + 1 } },
      { ...base, status: 'verifying', phase: 'receipt-published', resumePhase: 'receipt-published',
        tempIdentity: null, copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length, publishedIdentity },
      { ...base, status: 'verifying', phase: 'receipt-published', resumePhase: 'receipt-published',
        verifiedAt: 1000, tempIdentity: null, copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length, publishedIdentity,
        receiptIdentity: { ...receiptIdentity, dev: receiptIdentity.dev + 1 } },
      { ...base, status: 'verifying', phase: 'receipt-published', resumePhase: 'receipt-published',
        verifiedAt: 1000, tempIdentity: null, copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length, publishedIdentity,
        receiptIdentity: { ...receiptIdentity, size: 9 * 1024 } },
      { ...base, status: 'verifying', phase: 'receipt-published', resumePhase: 'receipt-published',
        verifiedAt: null, tempIdentity: null, copiedBytes: sourceBytes.length,
        outputSha256: sourceSha256, outputBytes: sourceBytes.length, publishedIdentity, receiptIdentity },
      { ...complete, tempIdentity },
      { ...base, status: 'failed', phase: 'failed', resumePhase: 'failed', sourceHold: false, tempIdentity }
    ];
    for (const attempt of invalidEvidence) expect(validateAttempt(attempt)).toBeNull();

    expect(validateAttempt({ ...base, status: 'completion-uncertain', phase: 'accepted' })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'failed', phase: 'failed', resumePhase: 'failed' })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'completion-uncertain', phase: 'cancel-requested', resumePhase: 'cancel-requested' })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'reconciliation-required', phase: 'reconciliation-required' })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'cancel-requested', phase: 'cancel-requested', resumePhase: 'cancel-requested' })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'cancelled', phase: 'cancelled', resumePhase: 'cancelled', sourceHold: false })).not.toBeNull();
    expect(validateAttempt({ ...base, status: 'failed', phase: 'failed', resumePhase: 'failed', sourceHold: false })).not.toBeNull();

    const destination = destinationIdentity(roots.destinationRoot);
    const rootIdentity = { dev: destination.dev, ino: destination.ino, uid: destination.uid, mode: destination.mode };
    expect(validateIndex({ version: 1, rootIdentity, attempts: [base] })).not.toBeNull();
    expect(validateIndex(null)).toBeNull();
    expect(validateIndex({ version: 2, rootIdentity, attempts: [base] })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity: { ...rootIdentity, mode: 0o755 }, attempts: [] })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity: null, attempts: [] })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity, attempts: {} })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity, attempts: [base], extra: true })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity, attempts: [base, base] })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity, attempts: [base, { ...base,
      attemptId: '00000000-0000-4000-8000-000000000398' }] })).toBeNull();
    expect(validateIndex({ version: 1, rootIdentity,
      attempts: new Array(MAX_ATTEMPTS + 1).fill(base) })).toBeNull();
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('journal public mutations enforce one-way holds, unique IDs, and terminal cancellation/failure phases', () => {
  const roots = prepareRoots('journal-transition-guards');
  let safeToRemove = false;
  try {
    expect(() => createBackupDestinationJournal()).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => createBackupDestinationJournal({ stagingDir: 'relative' })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    const unloaded = createBackupDestinationJournal({ stagingDir: path.join(roots.root, 'unloaded-staging') });
    expect(() => unloaded.listPending()).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated transition source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const digest = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map() });
    artifacts.initialize();
    const journal = artifacts.destinationJournal;
    expect(() => journal.bindStagingIdentity(null)).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    const base = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000321', sourceJobId: PLAIN_JOB_ID,
      sourceSha256: digest, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    journal.createAttempt(base);
    journal.updateAttempt(PLAIN_ATTEMPT_ID, { updatedAt: 1000 });
    expect(journal.getAttempt('bad')).toBeNull();
    expect(journal.findByIdempotencyKey('bad')).toBeNull();
    expect(journal.sourceForConsumer('bad')).toBeNull();
    expect(() => journal.createAttempt(base)).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.createAttempt({ ...base,
      idempotencyKey: '00000000-0000-4000-8000-000000000322' })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.createAttempt({ ...base, attemptId: '00000000-0000-4000-8000-000000000323',
      idempotencyKey: '00000000-0000-4000-8000-000000000321' })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    for (const [attemptId, patch] of [
      ['bad', {}], [PLAIN_ATTEMPT_ID, null], [PLAIN_ATTEMPT_ID, []],
      [PLAIN_ATTEMPT_ID, { unknown: true }], [PLAIN_ATTEMPT_ID, { updatedAt: -1 }],
      [PLAIN_ATTEMPT_ID, { updatedAt: Number.NaN }], [PLAIN_ATTEMPT_ID, { sourceHold: false }]
    ]) {
      expect(() => journal.updateAttempt(attemptId, patch)).toThrow(expect.objectContaining({
        code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
      }));
    }
    const missingAttemptId = '00000000-0000-4000-8000-000000000398';
    expect(() => journal.updateAttempt(missingAttemptId, {})).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.reconcileAttempt(missingAttemptId, { status: 'reconciliation-required',
      phase: 'reconciliation-required' })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    const unrelatedPublication = { dev: base.destinationIdentity.dev, ino: 10, uid: process.getuid(),
      mode: 0o600, nlink: 1, size: sourceBytes.length };
    expect(() => journal.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'copying', phase: 'source-acquired',
      publishedIdentity: unrelatedPublication, updatedAt: 1001 })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.reconcileAttempt(PLAIN_ATTEMPT_ID, { status: 'reconciliation-required',
      phase: 'reconciliation-required', updatedAt: 1001 })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));

    journal.updateAttempt(PLAIN_ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1001 });
    journal.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'copying', phase: 'source-acquired', updatedAt: 1002 });
    journal.updateAttempt(PLAIN_ATTEMPT_ID, { updatedAt: 1003 });
    journal.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'completion-uncertain', phase: 'source-acquired', updatedAt: 1004 });
    expect(journal.sourceForConsumer(PLAIN_ATTEMPT_ID).status).toBe('completion-uncertain');
    expect(() => journal.updateAttempt(PLAIN_ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent',
      updatedAt: 1003 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    journal.reconcileAttempt(PLAIN_ATTEMPT_ID, { status: 'reconciliation-required', phase: 'reconciliation-required', updatedAt: 1005 });
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    expect(() => journal.reconcileAttempt(PLAIN_ATTEMPT_ID, { status: 'accepted', phase: 'accepted',
      updatedAt: 1006 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));

    const cancelled = { ...base, attemptId: '00000000-0000-4000-8000-000000000323',
      idempotencyKey: '00000000-0000-4000-8000-000000000323' };
    journal.createAttempt(cancelled);
    journal.updateAttempt(cancelled.attemptId, { status: 'cancel-requested', phase: 'cancel-requested', updatedAt: 1001 });
    expect(journal.holdsSourceJob(cancelled.sourceJobId)).toBe(true);
    const cancelledTerminal = journal.updateAttempt(cancelled.attemptId, { status: 'cancelled', phase: 'cancelled',
      sourceHold: false, updatedAt: 1002 });
    expect(cancelledTerminal).toMatchObject({ status: 'cancelled', sourceHold: false,
      phase: 'cancelled', resumePhase: 'cancelled', verifiedAt: null });
    expect(journal.sourceForConsumer(cancelled.attemptId)).toBeNull();
    expect(() => journal.updateAttempt(cancelled.attemptId, { updatedAt: 1003 })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));

    const uncertainCancel = { ...base, attemptId: '00000000-0000-4000-8000-000000000326',
      idempotencyKey: '00000000-0000-4000-8000-000000000326' };
    journal.createAttempt(uncertainCancel);
    journal.updateAttempt(uncertainCancel.attemptId, { status: 'cancel-requested',
      phase: 'cancel-requested', updatedAt: 1001 });
    journal.updateAttempt(uncertainCancel.attemptId, { status: 'completion-uncertain',
      phase: 'cancel-requested', updatedAt: 1002 });
    const cancellationHold = journal.reconcileAttempt(uncertainCancel.attemptId, {
      status: 'reconciliation-required', phase: 'reconciliation-required', updatedAt: 1003
    });
    expect(cancellationHold).toMatchObject({ status: 'reconciliation-required',
      resumePhase: 'cancel-requested', sourceHold: true });

    const failed = { ...base, attemptId: '00000000-0000-4000-8000-000000000324',
      idempotencyKey: '00000000-0000-4000-8000-000000000324' };
    journal.createAttempt(failed);
    const failedTerminal = journal.updateAttempt(failed.attemptId, { status: 'failed', phase: 'failed',
      sourceHold: false, errorCode: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED', updatedAt: 1001 });
    expect(failedTerminal).toMatchObject({ status: 'failed', sourceHold: false,
      phase: 'failed', resumePhase: 'failed', verifiedAt: null });
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('reconciliation checkpoints preserve monotonic publication evidence and immutable receipt time', () => {
  const roots = prepareRoots('journal-reconcile-checkpoints');
  let safeToRemove = false;
  try {
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated same-attempt reconciliation source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map() });
    artifacts.initialize();
    const journal = artifacts.destinationJournal;
    const attemptId = '00000000-0000-4000-8000-000000000325';
    const record = destinationAttemptRecord({ attemptId,
      idempotencyKey: '00000000-0000-4000-8000-000000000325', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    journal.createAttempt(record);
    journal.updateAttempt(attemptId, { phase: 'source-acquired', updatedAt: 1001 });
    journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1002 });
    const tempIdentity = { dev: record.destinationIdentity.dev, ino: 31, uid: process.getuid(),
      mode: 0o600, nlink: 1, size: 0 };
    journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity, updatedAt: 1003 });
    journal.updateAttempt(attemptId, { phase: 'copying', copiedBytes: sourceBytes.length,
      tempIdentity: { ...tempIdentity, size: sourceBytes.length }, updatedAt: 1004 });
    journal.updateAttempt(attemptId, { status: 'verifying', phase: 'readback',
      outputSha256: sourceSha256, outputBytes: sourceBytes.length, updatedAt: 1005 });
    journal.updateAttempt(attemptId, { phase: 'publication-intent', updatedAt: 1006 });
    journal.updateAttempt(attemptId, { status: 'completion-uncertain', phase: 'publication-intent', updatedAt: 1007 });
    expect(() => journal.updateAttempt(attemptId, { status: 'verifying', phase: 'published',
      updatedAt: 1008 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    journal.reconcileAttempt(attemptId, { status: 'reconciliation-required',
      phase: 'reconciliation-required', updatedAt: 1008 });
    expect(journal.getAttempt(attemptId)).toMatchObject({ status: 'reconciliation-required',
      phase: 'reconciliation-required', resumePhase: 'publication-intent', sourceHold: true });
    expect(() => journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'receipt-published',
      updatedAt: 1009 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));

    const publishedIdentity = { ...tempIdentity, ino: 32, size: sourceBytes.length };
    const published = journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'published',
      tempIdentity: null, publishedIdentity, updatedAt: 1009 });
    expect(published).toMatchObject({ status: 'reconciliation-required', resumePhase: 'published',
      publishedIdentity, sourceHold: true });
    const afterPublishedRestart = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(afterPublishedRestart.loadBeforeCleanup()).toMatchObject({ blocked: false, attempts: 1 });
    expect(afterPublishedRestart.getAttempt(attemptId)).toMatchObject({ resumePhase: 'published',
      publishedIdentity, sourceHold: true });
    expect(() => journal.reconcileAttempt(attemptId, { status: 'verified', phase: 'complete',
      sourceHold: false, updatedAt: 1010 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    expect(() => journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'published',
      publishedIdentity: { ...publishedIdentity, ino: publishedIdentity.ino + 1 }, updatedAt: 1010 }))
      .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));

    const receiptIdentity = { ...tempIdentity, ino: 33, size: 256 };
    const verifiedAt = 1_798_000_123_456;
    const receipt = journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'receipt-published',
      receiptIdentity, verifiedAt, updatedAt: 1010 });
    expect(receipt).toMatchObject({ status: 'reconciliation-required', resumePhase: 'receipt-published',
      receiptIdentity, verifiedAt, sourceHold: true });
    const afterReceiptRestart = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(afterReceiptRestart.loadBeforeCleanup()).toMatchObject({ blocked: false, attempts: 1 });
    expect(afterReceiptRestart.getAttempt(attemptId)).toMatchObject({ resumePhase: 'receipt-published',
      receiptIdentity, verifiedAt, sourceHold: true });
    expect(Object.isFrozen(journal.listPending()[0])).toBe(true);
    expect(() => journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'receipt-published',
      verifiedAt: verifiedAt + 1, updatedAt: 1011 })).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(() => journal.reconcileAttempt(attemptId, { status: 'verifying', phase: 'published',
      updatedAt: 1011 })).toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }));
    let renames = 0;
    let verifiedHoldWasDurable = false;
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const nativeRename = fs.renameSync.bind(fs);
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      const result = nativeRename(from, to);
      renames++;
      if (renames === 1) {
        const persisted = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
        const saved = persisted.attempts.find(item => item.attemptId === attemptId);
        verifiedHoldWasDurable = saved?.status === 'verified' && saved.sourceHold === true &&
          saved.verifiedAt === verifiedAt && saved.tempIdentity === null;
      }
      return result;
    });
    let verified;
    try {
      verified = journal.reconcileAttempt(attemptId, { status: 'verified', phase: 'complete',
        sourceHold: false, updatedAt: 1011 });
    } finally { renameSpy.mockRestore(); }
    expect(renames).toBe(2);
    expect(verifiedHoldWasDurable).toBe(true);
    expect(verified).toMatchObject({ status: 'verified', phase: 'complete', resumePhase: 'complete',
      sourceHold: false, verifiedAt });
    expect(journal.listPending()).toEqual([]);
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(false);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('journal readback failure fences every cleanup candidate and leaves the possibly-persisted hold readable after restart', () => {
  const roots = prepareRoots('journal-readback-fault');
  let safeToRemove = false;
  try {
    let rejectReadback = false;
    const faultFs = Object.create(fs);
    faultFs.readSync = (fd, ...args) => {
      if (rejectReadback && fs.realpathSync(`/proc/self/fd/${fd}`) === path.join(roots.stagingDir, INDEX_FILE)) {
        throw Object.assign(new Error('generated journal readback fault'), { code: 'EIO' });
      }
      return fs.readSync(fd, ...args);
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs, nowFn: () => 2000 });
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, backupExportJobs: new Map(), destinationJournal: journal,
      nowFn: () => 2000 });
    provider.initialize();
    const heldPath = exportJobFilePaths(roots.stagingDir, PLAIN_JOB_ID).readyPath;
    const orphanPath = exportJobFilePaths(roots.stagingDir, '00000000-0000-4000-8000-000000000109').readyPath;
    const sourceBytes = Buffer.from('generated bounded readback source');
    fs.writeFileSync(heldPath, sourceBytes, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(orphanPath, 'generated unrelated orphan', { flag: 'wx', mode: 0o600 });
    const digest = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const record = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000309', sourceJobId: PLAIN_JOB_ID,
      sourceSha256: digest, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(heldPath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });

    rejectReadback = true;
    expect(() => journal.createAttempt(record)).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    expect(provider.isSourcePreserved(PLAIN_JOB_ID)).toBe(true);
    expect(fs.existsSync(heldPath)).toBe(true);
    expect(fs.existsSync(orphanPath)).toBe(true);

    const restarted = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir,
      BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: roots.notesDir, backupExportJobs: new Map(),
      nowFn: () => 3000 });
    expect(restarted.initialize().journal).toMatchObject({ loaded: true, blocked: false, hasSourceHolds: true, attempts: 1 });
    expect(fs.existsSync(heldPath)).toBe(true);
    expect(fs.existsSync(orphanPath)).toBe(true);
    expect(restarted.destinationJournal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('journal persistence verifies the published index identity before reporting a durable hold', () => {
  const roots = prepareRoots('journal-published-identity-fault');
  let safeToRemove = false;
  try {
    let altered = false;
    const faultFs = Object.create(fs);
    faultFs.lstatSync = (file, ...args) => {
      const stat = fs.lstatSync(file, ...args);
      if (!altered && String(file).endsWith(`/${INDEX_FILE}`) && stat.isFile()) {
        altered = true;
        const changed = Object.create(stat);
        changed.nlink = stat.nlink + 1;
        return changed;
      }
      return stat;
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, destinationJournal: journal, backupExportJobs: new Map() });
    provider.initialize();
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated published identity source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    expect(() => journal.createAttempt(destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000359', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) }))).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(altered).toBe(true);
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    const restarted = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(restarted.loadBeforeCleanup()).toMatchObject({ blocked: false, attempts: 1 });
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('journal readback rejects a different but valid canonical attempt before releasing the global fence', () => {
  const roots = prepareRoots('journal-readback-binding-fault');
  let safeToRemove = false;
  try {
    let altered = false;
    let sourceSha256;
    const faultFs = Object.create(fs);
    faultFs.readSync = (fd, buffer, offset, length, position) => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      const count = fs.readSync(fd, buffer, offset, length, position);
      if (!altered && currentPath === path.join(roots.stagingDir, INDEX_FILE)) {
        const index = buffer.indexOf(Buffer.from(sourceSha256), offset);
        if (index >= offset && index < offset + count) {
          buffer[index] = buffer[index] === 0x61 ? 0x62 : 0x61;
          altered = true;
        }
      }
      return count;
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, destinationJournal: journal, backupExportJobs: new Map() });
    provider.initialize();
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated readback binding source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    expect(() => journal.createAttempt(destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000369', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) }))).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(altered).toBe(true);
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    const restarted = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(restarted.loadBeforeCleanup()).toMatchObject({ blocked: false, attempts: 1 });
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test('journal write, close, and owned-temp cleanup failures leave a conservative fence', () => {
  const roots = prepareRoots('journal-write-cleanup-fault');
  let sentinelFd;
  const fillerFds = [];
  let safeToRemove = false;
  try {
    let reusedDescriptor = false;
    const sentinel = path.join(roots.root, 'generated-write-close-sentinel');
    const faultFs = Object.create(fs);
    faultFs.writeSync = () => { throw Object.assign(new Error('generated index write fault'), { code: 'EIO' }); };
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (currentPath.endsWith(`/${TEMP_FILE}`)) {
        while (true) {
          const filler = fs.openSync('/dev/null', 'r');
          if (filler === fd) { fs.closeSync(filler); break; }
          if (filler > fd) { fs.closeSync(filler); throw new Error('generated descriptor reuse fixture failed'); }
          fillerFds.push(filler);
        }
        sentinelFd = fs.openSync(sentinel, 'wx', 0o600);
        reusedDescriptor = sentinelFd === fd;
        throw new Error('generated temp close fault');
      }
    };
    faultFs.unlinkSync = file => {
      if (String(file).endsWith(`/${TEMP_FILE}`)) throw Object.assign(new Error('generated temp unlink fault'), { code: 'EACCES' });
      return fs.unlinkSync(file);
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, fs: faultFs, destinationJournal: journal, backupExportJobs: new Map() });
    provider.initialize();
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated write failure source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    expect(() => journal.createAttempt(destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000379', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) }))).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(reusedDescriptor).toBe(true);
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    expect(fs.existsSync(path.join(roots.stagingDir, TEMP_FILE))).toBe(true);
    const sentinelBytes = Buffer.from('write close descriptor survives');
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

test('journal reader rejects a parseable but non-canonical bounded index', () => {
  const roots = prepareRoots('journal-noncanonical');
  let safeToRemove = false;
  try {
    const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map() });
    artifacts.initialize();
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated canonical source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    artifacts.destinationJournal.createAttempt(destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000349', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) }));
    const indexPath = path.join(roots.stagingDir, INDEX_FILE);
    const canonical = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(indexPath, `${canonical.slice(0, -1)} \n`);
    const restarted = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    expect(restarted.loadBeforeCleanup()).toMatchObject({ blocked: true, preserveAll: true });
    expect(restarted.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test.each(['index collision', 'temp collision'])('journal persistence never replaces a pre-existing %s', kind => {
  const roots = prepareRoots(`journal-${kind.replaceAll(' ', '-')}`);
  let safeToRemove = false;
  try {
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir });
    const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
      notesDir: roots.notesDir, backupExportJobs: new Map(), destinationJournal: journal });
    provider.initialize();
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated collision source');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const record = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000339', sourceJobId: PLAIN_JOB_ID,
      sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    const occupied = path.join(roots.stagingDir, kind === 'index collision' ? INDEX_FILE : TEMP_FILE);
    const foreign = Buffer.from('generated foreign journal evidence');
    fs.writeFileSync(occupied, foreign, { flag: 'wx', mode: 0o600 });
    expect(() => journal.createAttempt(record)).toThrow(expect.objectContaining({
      code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
    }));
    expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    expect(fs.readFileSync(occupied)).toEqual(foreign);
    expect(provider.isSourcePreserved(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test.each(['unsafe root', 'index stat error', 'temp stat error'])('journal startup fails closed on %s', kind => {
  const roots = prepareRoots(`journal-startup-${kind.replaceAll(' ', '-')}`);
  let safeToRemove = false;
  try {
    fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
    fs.chmodSync(roots.stagingDir, 0o700);
    if (kind === 'unsafe root') fs.chmodSync(roots.stagingDir, 0o755);
    const faultFs = Object.create(fs);
    faultFs.lstatSync = (file, ...args) => {
      const value = String(file);
      if (kind === 'index stat error' && value.endsWith(`/${INDEX_FILE}`) ||
          kind === 'temp stat error' && value.endsWith(`/${TEMP_FILE}`)) {
        throw Object.assign(new Error('generated journal stat failure'), { code: 'EIO' });
      }
      return fs.lstatSync(file, ...args);
    };
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
    expect(journal.loadBeforeCleanup()).toMatchObject({ loaded: true, blocked: true, preserveAll: true });
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test.each(['oversized index', 'short index read', 'unexpected atomic temp'])('bounded journal loading fences all deletion for %s', kind => {
  const roots = prepareRoots(`journal-${kind.replaceAll(' ', '-')}`);
  let safeToRemove = false;
  try {
    fs.mkdirSync(roots.stagingDir, { mode: 0o700 });
    fs.chmodSync(roots.stagingDir, 0o700);
    if (kind === 'oversized index') {
      fs.writeFileSync(path.join(roots.stagingDir, INDEX_FILE), Buffer.alloc(MAX_INDEX_BYTES + 1), { mode: 0o600 });
    } else if (kind === 'unexpected atomic temp') {
      fs.writeFileSync(path.join(roots.stagingDir, TEMP_FILE), 'generated unfinished journal temp', { mode: 0o600 });
    } else {
      const sourcePath = path.join(roots.root, 'generated-source.zip');
      const sourceBytes = Buffer.from('generated short-read source');
      fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
      const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
        notesDir: roots.notesDir, backupExportJobs: new Map() });
      provider.initialize();
      const sourceSha256 = crypto.createHash('sha256').update(sourceBytes).digest('hex');
      provider.destinationJournal.createAttempt(destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
        idempotencyKey: '00000000-0000-4000-8000-000000000329', sourceJobId: PLAIN_JOB_ID,
        sourceSha256, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
        destinationIdentity: destinationIdentity(roots.destinationRoot) }));
    }
    const readFs = Object.create(fs);
    if (kind === 'short index read') readFs.readSync = () => 0;
    const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: readFs });
    expect(journal.loadBeforeCleanup()).toMatchObject({ blocked: true, preserveAll: true });
    expect(journal.holdsSourceJob(PLAIN_JOB_ID)).toBe(true);
    safeToRemove = true;
  } finally {
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});

test.each(['read', 'write'])('journal %s close uncertainty never retries a descriptor after reuse', mode => {
  const roots = prepareRoots(`journal-${mode}-close-fault`);
  let sentinelFd;
  let safeToRemove = false;
  try {
    const sourcePath = path.join(roots.root, 'generated-source.zip');
    const sourceBytes = Buffer.from('generated close-fault source archive');
    fs.writeFileSync(sourcePath, sourceBytes, { flag: 'wx', mode: 0o600 });
    const digest = crypto.createHash('sha256').update(sourceBytes).digest('hex');
    const record = destinationAttemptRecord({ attemptId: PLAIN_ATTEMPT_ID,
      idempotencyKey: '00000000-0000-4000-8000-000000000319', sourceJobId: PLAIN_JOB_ID,
      sourceSha256: digest, sourceBytes: sourceBytes.length, sourceIdentity: sourceIdentity(sourcePath),
      destinationIdentity: destinationIdentity(roots.destinationRoot) });
    const sentinel = path.join(roots.root, 'generated-close-sentinel');
    const target = path.join(roots.stagingDir, mode === 'read' ? INDEX_FILE : `${INDEX_FILE}.tmp`);
    let reused = false;
    const faultFs = Object.create(fs);
    faultFs.closeSync = fd => {
      const currentPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      fs.closeSync(fd);
      if (currentPath === target) {
        sentinelFd = fs.openSync(sentinel, 'wx', 0o600);
        reused = sentinelFd === fd;
        throw new Error('generated journal close uncertainty');
      }
    };

    if (mode === 'read') {
      const initial = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
        notesDir: roots.notesDir, backupExportJobs: new Map() });
      initial.initialize();
      initial.destinationJournal.createAttempt(record);
      const restarted = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
      expect(restarted.loadBeforeCleanup()).toMatchObject({ blocked: true, preserveAll: true });
    } else {
      const journal = createBackupDestinationJournal({ stagingDir: roots.stagingDir, fs: faultFs });
      const provider = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: roots.stagingDir },
        notesDir: roots.notesDir, fs: faultFs, backupExportJobs: new Map(), destinationJournal: journal });
      provider.initialize();
      expect(() => journal.createAttempt(record)).toThrow(expect.objectContaining({
        code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE'
      }));
      expect(journal.status()).toMatchObject({ blocked: true, preserveAll: true });
    }

    expect(reused).toBe(true);
    fs.writeSync(sentinelFd, sourceBytes, 0, sourceBytes.length, 0);
    fs.fsyncSync(sentinelFd);
    fs.closeSync(sentinelFd);
    sentinelFd = undefined;
    expect(fs.readFileSync(sentinel)).toEqual(sourceBytes);
    safeToRemove = true;
  } finally {
    if (sentinelFd !== undefined) fs.closeSync(sentinelFd);
    removeOwnedFixture(roots.root, { allConsumersClosed: safeToRemove });
  }
});
