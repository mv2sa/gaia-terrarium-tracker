'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { ENCRYPTION_MODE } = require('../../lib/backup-encrypted-zip');
const { parseSelectionRequest } = require('../../lib/backup-v2-selection');
const { createBackupExportArtifacts } = require('../../lib/backup-export-artifacts');
const { createBackupManagedExportStaging } = require('../../lib/backup-managed-export-staging');
const { exportJobFilePaths } = require('../../lib/backup-export-jobs');
const { createBackupDestinationJournal } = require('../../lib/backup-destination-journal');
const { destinationAttemptRecord } = require('./backup-destination-fixtures');

const UUIDS = Object.freeze({
  plainJob: '00000000-0000-4000-8000-000000000101',
  managedJob: '00000000-0000-4000-8000-000000000102',
  plainAttempt: '00000000-0000-4000-8000-000000000201',
  managedAttempt: '00000000-0000-4000-8000-000000000202',
  plainKey: '00000000-0000-4000-8000-000000000301',
  managedKey: '00000000-0000-4000-8000-000000000302'
});

const disposablePassphrase = 'Q'.repeat(43);
const managedSelection = Object.freeze({ mode: 'managed-key',
  modelId: '00000000-0000-4000-8000-000000000401',
  keyId: '00000000-0000-4000-8000-000000000402',
  fingerprint: crypto.createHash('sha256').update(Buffer.from(disposablePassphrase, 'utf8')).digest('hex'),
  expectedRevision: 7 });
const root = process.argv[2];
const registry = JSON.parse(fs.readFileSync(path.join(root, 'generated-source', 'notes', 'terrariums.json'), 'utf8'));
const notesDir = path.join(root, 'generated-source', 'notes');
const stagingDir = path.join(root, 'staging');
const destinationRoot = path.join(root, 'generated-destination');
const jobs = new Map();
let currentStep = 'initialize';
const journal = createBackupDestinationJournal({ stagingDir, fs, path, nowFn: () => 2000 });
const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: stagingDir,
  BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir, fs, path, nowFn: () => 2000, backupExportJobs: jobs,
  destinationJournal: journal,
  managedExportStagingFactory: options => createBackupManagedExportStaging({ ...options, ttlMs: 0, nowFn: () => 2000 }) });

function identityForDestination() {
  const stat = fs.lstatSync(destinationRoot);
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777, mountFingerprint: null };
}

async function createArchive(jobId, managed = false) {
  currentStep = managed ? 'managed-produce' : 'plain-produce';
  const parsed = parseSelectionRequest({ format_version: 2, terrariums: ['habitat-1'], categories: ['core'] }, registry);
  if (!parsed.ok) throw Object.assign(new Error('generated selection refused'), { code: parsed.code });
  const paths = managed
    ? artifacts.managedExportStaging.reserve(jobId, managedSelection)
    : exportJobFilePaths(stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir, registry, generatedAt: '2026-11-13T12:00:00.000Z',
    selectionPlan: parsed.selection, tmpPath: paths.tmpPath, destPath: paths.readyPath, scratchDir: paths.scratchDir,
    ...(managed ? { encryption: { mode: ENCRYPTION_MODE, passphrase: disposablePassphrase } } : {}) });
  if (managed) artifacts.managedExportStaging.publishCompletion({ jobId, selection: managedSelection, archive, completedAt: 1000 });
  const job = { id: jobId, status: 'running', phase: 'archiving', archiveScope: 'selective', managedExport: managed,
    selection: parsed.selection, encryption: managed ? { ...managedSelection } : null,
    bytes: { archive: 0 }, sha256: null, path: null };
  const evidence = artifacts.registerSettled(job, archive);
  if (!evidence) throw Object.assign(new Error('settled source evidence refused'), { code: 'C09_SOURCE_EVIDENCE_REFUSED' });
  Object.assign(job, { status: 'ready', phase: 'ready', sha256: archive.sha256, path: archive.path,
    bytes: { archive: archive.size }, finishedAt: 1000 });
  jobs.set(jobId, job);
  return { archive, job };
}

async function preserveAttempt({ jobId, attemptId, idempotencyKey, managed }) {
  const { archive } = await createArchive(jobId, managed);
  currentStep = managed ? 'managed-acquire' : 'plain-acquire';
  const lease = artifacts.acquire({ jobId, expectedSha256: archive.sha256, expectedBytes: archive.size,
    consumerId: attemptId });
  lease.stream.pause();
  currentStep = managed ? 'managed-journal' : 'plain-journal';
  journal.createAttempt(destinationAttemptRecord({ attemptId, idempotencyKey, sourceJobId: jobId,
    sourceSha256: archive.sha256, sourceBytes: archive.size, sourceIdentity: lease.metadata.identity,
    sourceKind: managed ? 'managed' : 'plain', sourceSelection: managed ? managedSelection : null,
    destinationIdentity: identityForDestination(), now: 1000 }));
  return { jobId, attemptId, sha256: archive.sha256, bytes: archive.size };
}

async function start() {
  currentStep = 'artifact-initialize';
  artifacts.initialize();
  currentStep = 'plain-attempt';
  const plain = await preserveAttempt({ jobId: UUIDS.plainJob, attemptId: UUIDS.plainAttempt,
    idempotencyKey: UUIDS.plainKey, managed: false });
  currentStep = 'managed-attempt';
  const managed = await preserveAttempt({ jobId: UUIDS.managedJob, attemptId: UUIDS.managedAttempt,
    idempotencyKey: UUIDS.managedKey, managed: true });
  process.send({ type: 'ready', plain, managed });
  process.on('message', message => { if (message === 'hold') return; });
}

start().catch(error => {
  process.send({ type: 'failed', step: currentStep,
    code: /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'C09_WORKER_FAILED' });
  process.exitCode = 1;
});
