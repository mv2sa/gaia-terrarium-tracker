'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { createBackupExportArtifacts } = require('../../lib/backup-export-artifacts');
const { createBackupDestinationJournal, INDEX_FILE } = require('../../lib/backup-destination-journal');
const { exportJobFilePaths } = require('../../lib/backup-export-jobs');
const { destinationAttemptRecord } = require('./backup-destination-fixtures');

const JOB_ID = '00000000-0000-4000-8000-000000000901';
const ATTEMPT_ID = '00000000-0000-4000-8000-000000000911';
const DESTINATION = '00000000-0000-4000-8000-000000000921';
const INDEX_PATH = root => path.join(root, 'staging', INDEX_FILE);
const root = process.argv[2];
const faultMode = process.argv[3];
const notesDir = path.join(root, 'generated-source', 'notes');
const stagingDir = path.join(root, 'staging');
const destinationRoot = path.join(root, 'registered-destination');
const registry = JSON.parse(fs.readFileSync(path.join(notesDir, 'terrariums.json'), 'utf8'));
let failRelease = false;
let rootCloseFailed = false;

const faultFs = Object.create(fs);
faultFs.readSync = (fd, ...args) => {
  if (failRelease && faultMode === 'readback' &&
      fs.realpathSync(`/proc/self/fd/${fd}`) === INDEX_PATH(root)) {
    throw Object.assign(new Error('generated release-index readback fault'), { code: 'EIO' });
  }
  return fs.readSync(fd, ...args);
};
faultFs.closeSync = fd => {
  const descriptorPath = fs.realpathSync(`/proc/self/fd/${fd}`);
  fs.closeSync(fd);
  if (failRelease && faultMode === 'root-close' && !rootCloseFailed &&
      descriptorPath === path.resolve(stagingDir)) {
    rootCloseFailed = true;
    throw Object.assign(new Error('generated release-root close fault'), { code: 'EIO' });
  }
};

function destinationIdentity() {
  const stat = fs.lstatSync(destinationRoot);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

async function createSource() {
  const paths = exportJobFilePaths(stagingDir, JOB_ID);
  const archive = await createBackupArchiveToFile({ notesDir, registry, generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: { terrariums: ['habitat-1'], categories: ['core'] },
    tmpPath: paths.tmpPath, destPath: paths.readyPath, scratchDir: paths.scratchDir });
  const job = { id: JOB_ID, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: false,
    selection: archive.manifest.selection, encryption: null, path: archive.path, sha256: archive.sha256,
    bytes: { archive: archive.size }, finishedAt: 1_000 };
  const evidence = artifacts.registerSettled(job, archive);
  if (!evidence) throw Object.assign(new Error('generated source evidence refused'), { code: 'C09_SOURCE_EVIDENCE_REFUSED' });
  return { archive, evidence };
}

function createVerifiedAttempt(archive, identity) {
  const journal = artifacts.destinationJournal;
  const attempt = destinationAttemptRecord({ attemptId: ATTEMPT_ID, idempotencyKey: DESTINATION,
    sourceJobId: JOB_ID, sourceSha256: archive.sha256, sourceBytes: archive.size,
    sourceIdentity: identity, destinationIdentity: destinationIdentity(), now: 1_000 });
  journal.createAttempt(attempt);
  journal.updateAttempt(ATTEMPT_ID, { phase: 'source-acquired', updatedAt: 1_001 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'copying', phase: 'temp-create-intent', updatedAt: 1_002 });
  const file = { dev: attempt.destinationIdentity.dev, ino: 11, uid: process.getuid(), mode: 0o600,
    nlink: 1, size: 0 };
  journal.updateAttempt(ATTEMPT_ID, { phase: 'temp-owned', tempIdentity: file, updatedAt: 1_003 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'copying', copiedBytes: archive.size,
    tempIdentity: { ...file, size: archive.size }, updatedAt: 1_004 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'verifying', phase: 'readback',
    outputSha256: archive.sha256, outputBytes: archive.size, updatedAt: 1_005 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'publication-intent', updatedAt: 1_006 });
  const published = { ...file, ino: 12, size: archive.size };
  journal.updateAttempt(ATTEMPT_ID, { phase: 'published', tempIdentity: null,
    publishedIdentity: published, updatedAt: 1_007 });
  journal.updateAttempt(ATTEMPT_ID, { phase: 'receipt-published', receiptIdentity: { ...file, ino: 13, size: 256 },
    verifiedAt: 1_500, updatedAt: 1_008 });
  journal.updateAttempt(ATTEMPT_ID, { status: 'verified', phase: 'complete',
    outputSha256: archive.sha256, outputBytes: archive.size, updatedAt: 1_009 });
  return journal;
}

const journal = createBackupDestinationJournal({ stagingDir, fs: faultFs, path, nowFn: () => 2_000 });
const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: stagingDir }, notesDir,
  fs: faultFs, path, nowFn: () => 2_000, backupExportJobs: new Map(), destinationJournal: journal });

async function start() {
  if (!['readback', 'root-close'].includes(faultMode)) throw new Error('unknown generated release fault mode');
  artifacts.initialize();
  const { archive, evidence } = await createSource();
  createVerifiedAttempt(archive, evidence.identity);
  failRelease = true;
  try { journal.updateAttempt(ATTEMPT_ID, { sourceHold: false, updatedAt: 1_010 }); }
  catch (error) {
    if (error?.code !== 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE') throw error;
  }
  const persisted = JSON.parse(fs.readFileSync(INDEX_PATH(root), 'utf8')).attempts[0];
  if (persisted.sourceHold !== false || persisted.status !== 'verified' || persisted.verifiedAt !== 1_500) {
    throw Object.assign(new Error('release fault did not commit the generated terminal checkpoint'), {
      code: 'C09_RELEASE_FAULT_NOT_COMMITTED'
    });
  }
  process.send({ type: 'ready', jobId: JOB_ID, attemptId: ATTEMPT_ID,
    sha256: archive.sha256, bytes: archive.size, verifiedAt: persisted.verifiedAt, faultMode });
  process.on('message', () => {});
}

start().catch(error => {
  process.send({ type: 'failed', code: /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'C09_RELEASE_WORKER_FAILED' });
  process.exitCode = 1;
});
