'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBackupArchiveToFile } = require('../../lib/backup-export');
const { ENCRYPTION_MODE } = require('../../lib/backup-encrypted-zip');
const { createBackupExportArtifacts } = require('../../lib/backup-export-artifacts');
const { createBackupDestinationJournal } = require('../../lib/backup-destination-journal');
const { createBackupDestinationConfig } = require('../../lib/backup-destination-config');
const { createBackupDestinationService } = require('../../lib/services/backup-destinations');
const { destinationJournalIdentity, riskCondition, parseCreationRequest, requestFingerprint,
  receiptBytes, validateReceiptBytes } = require('../../lib/backup-destination-contract');
const { exportJobFilePaths } = require('../../lib/backup-export-jobs');
const { identityFromStat, fileNames } = require('../../lib/backup-destination-publication');
const { createPrivateFixtureRoot, createPrivateDirectory, removeOwnedFixture } =
  require('./backup-destination-fixtures');

const DEFAULT_NOW = 1_800_000_000_000;
const JOB_ID = '00000000-0000-4000-8000-000000000901';
const OWNER = Object.freeze({ userId: 'durable-owner', sessionId: 'durable-session', authorityRevision: 17 });
// Test-only generated passphrase: exercises the real manager and receipt shape without live key material.
const TEST_PASSPHRASE = 'generated-c09-managed-passphrase-not-a-live-key';
const REGISTRY = Object.freeze({ default_terrarium: 'habitat-1', terrariums: [
  Object.freeze({ id: 'habitat-1', name: 'Generated habitat', role: 'animal', has_camera: false, has_sensors: false })
] });
const SELECTION_PLAN = Object.freeze({ terrariums: Object.freeze(['habitat-1']), categories: Object.freeze(['core']) });
const MANAGED_SELECTION = Object.freeze({ mode: 'managed-key', modelId: '00000000-0000-4000-8000-000000000941',
  keyId: '00000000-0000-4000-8000-000000000942',
  fingerprint: crypto.createHash('sha256').update(TEST_PASSPHRASE).digest('hex'), expectedRevision: 7 });

function prepareDurableBackend(label, { now = DEFAULT_NOW, destinationCount = 1,
  fsImpl = fs, managedExportStagingFactory } = {}) {
  const root = createPrivateFixtureRoot(`durable-${label}`);
  const sourceRoot = createPrivateDirectory(root, 'generated-source');
  const notesDir = createPrivateDirectory(sourceRoot, 'notes');
  const habitatDir = createPrivateDirectory(notesDir, 'habitat-1');
  const stagingDir = createPrivateDirectory(root, 'staging');
  fsImpl.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(REGISTRY), { mode: 0o600 });
  fsImpl.writeFileSync(path.join(habitatDir, 'config.json'), '{"generated":true}', { mode: 0o600 });
  const registryDestinations = Array.from({ length: destinationCount }, (_value, index) => {
    const destinationRoot = createPrivateDirectory(root, `registered-destination-${index + 1}`);
    const stat = fsImpl.lstatSync(destinationRoot);
    return { id: `local-${index + 1}`, label: `Generated local destination ${index + 1}`,
      kind: 'local', root: destinationRoot,
      expectedRoot: { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 0o700 },
      mount: null };
  });
  const env = { BACKUP_DESTINATIONS_ENABLED: '1',
    BACKUP_DESTINATIONS_JSON: JSON.stringify({ version: 1, destinations: registryDestinations }) };
  const config = createBackupDestinationConfig({ env, fs: fsImpl, path,
    excludedRoots: [sourceRoot, notesDir, stagingDir], effectiveUid: () => process.getuid() });
  const destinations = config.snapshot().destinations;
  const jobs = new Map();
  const journal = createBackupDestinationJournal({ stagingDir, fs: fsImpl, path, nowFn: () => now });
  const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir, fs: fsImpl, path, nowFn: () => now,
  backupExportJobs: jobs, destinationJournal: journal, managedExportStagingFactory });
  artifacts.initialize();

  return { root, sourceRoot, notesDir, stagingDir, destinations, config, journal, jobs, artifacts, fs: fsImpl, now };
}

async function createDurableSource(fixture, { jobId = JOB_ID, kind = 'plain', selection = MANAGED_SELECTION,
  finishedAt = fixture.now - 60 * 60 * 1000 } = {}) {
  const managed = kind === 'managed';
  const paths = managed ? fixture.artifacts.managedExportStaging.reserve(jobId, selection)
    : exportJobFilePaths(fixture.stagingDir, jobId);
  const archive = await createBackupArchiveToFile({ notesDir: fixture.notesDir, registry: REGISTRY,
    generatedAt: '2026-11-13T12:00:00.000Z', selectionPlan: SELECTION_PLAN,
    tmpPath: paths.tmpPath, destPath: managed ? paths.archivePath : paths.readyPath,
    scratchDir: paths.scratchDir,
    ...(managed ? { encryption: { mode: ENCRYPTION_MODE, passphrase: TEST_PASSPHRASE } } : {}) });
  if (managed) fixture.artifacts.managedExportStaging.publishCompletion({ jobId, selection, archive, completedAt: finishedAt });
  const job = { id: jobId, status: 'ready', phase: 'ready', archiveScope: 'selective', managedExport: managed,
    selection: archive.manifest.selection, encryption: managed ? { ...selection } : null,
    bytes: { archive: archive.size }, sha256: archive.sha256, path: archive.path, finishedAt,
    pendingCleanupPaths: [] };
  const evidence = fixture.artifacts.registerSettled(job, archive);
  if (!evidence) throw new Error('Generated durable source failed settled-artifact registration.');
  fixture.jobs.set(jobId, job);
  return { archive, job, evidence, paths };
}

function createDurableService(fixture, { artifactProvider = fixture.artifacts, isOwnerLive = () => true,
  journal = fixture.journal, config = fixture.config, fsImpl = fixture.fs, cryptoImpl = crypto,
  now = fixture.now } = {}) {
  return createBackupDestinationService({ fs: fsImpl, path, crypto: cryptoImpl, now: () => now,
    getOwner: req => req?.actor || null, isOwnerLive, artifactProvider, journal,
    assessFutureAllocations: () => ({ status: 'unknown', checked_at: new Date(now).toISOString(),
      process_identity: 'unverified', members: [], pools: [] }), config });
}

function durableRequest(fixture, source, destination, idempotencyKey) {
  return { destination_id: destination.id, config_revision: fixture.config.snapshot().revision,
    source_job_id: source.job.id, sha256: source.archive.sha256, bytes: source.archive.size,
    idempotency_key: idempotencyKey,
    risk_acknowledgement: { accepted: true,
      condition: riskCondition(source.evidence.identity, destinationJournalIdentity(destination, crypto)) } };
}

function seedDurableVerifiedAttempt(fixture, source, { attemptId, idempotencyKey,
  destination = fixture.destinations[0], sourceHold = true } = {}) {
  const baseAt = fixture.now - 20;
  if (!Number.isSafeInteger(baseAt) || baseAt < 0) throw new RangeError('Durable seed clock needs prior valid ticks.');
  const request = parseCreationRequest(durableRequest(fixture, source, destination, idempotencyKey));
  const destinationIdentity = destinationJournalIdentity(destination, crypto);
  const attempt = { attemptId, idempotencyKey, requestFingerprint: requestFingerprint(request, crypto),
    destinationId: destination.id, destinationLabel: destination.label, destinationKind: destination.kind,
    configRevision: request.configRevision, sourceJobId: source.job.id, sourceSha256: source.archive.sha256,
    sourceBytes: source.archive.size, sourceFormatVersion: 2, sourceKind: source.evidence.kind,
    sourceSelection: source.evidence.selection ? { ...source.evidence.selection } : null,
    sourceIdentity: { ...source.evidence.identity }, destinationIdentity,
    riskAcknowledged: true, riskCondition: request.riskCondition, status: 'accepted', phase: 'accepted',
    resumePhase: 'accepted', sourceHold: true, createdAt: baseAt, updatedAt: baseAt,
    verifiedAt: null, tempIdentity: null, publishedIdentity: null, receiptIdentity: null,
    copiedBytes: 0, outputSha256: null, outputBytes: null, errorCode: null };
  const names = fileNames(attemptId);
  const archiveTempPath = path.join(destination.root, names.archiveTemp);
  const archivePath = path.join(destination.root, names.archive);
  fs.writeFileSync(archiveTempPath, fs.readFileSync(source.archive.path), { flag: 'wx', mode: 0o600 });
  const tempIdentity = identityFromStat(fs.lstatSync(archiveTempPath));
  fixture.journal.createAttempt(attempt);
  fixture.journal.updateAttempt(attemptId, { phase: 'source-acquired', updatedAt: baseAt + 1 });
  fixture.journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent', updatedAt: baseAt + 2 });
  fixture.journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity,
    updatedAt: baseAt + 3 });
  fixture.journal.updateAttempt(attemptId, { phase: 'copying', copiedBytes: source.archive.size,
    tempIdentity: { ...tempIdentity, size: source.archive.size }, updatedAt: baseAt + 4 });
  fixture.journal.updateAttempt(attemptId, { status: 'verifying', phase: 'readback',
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: baseAt + 5 });
  fixture.journal.updateAttempt(attemptId, { phase: 'publication-intent', updatedAt: baseAt + 6 });
  fs.linkSync(archiveTempPath, archivePath);
  fs.unlinkSync(archiveTempPath);
  const publishedIdentity = identityFromStat(fs.lstatSync(archivePath));
  fixture.journal.updateAttempt(attemptId, { phase: 'published', tempIdentity,
    publishedIdentity, updatedAt: baseAt + 7 });
  const verifiedAt = new Date(baseAt + 8).toISOString();
  const receiptPath = path.join(destination.root, names.receipt);
  fs.writeFileSync(receiptPath, receiptBytes(fixture.journal.getAttempt(attemptId), verifiedAt),
    { flag: 'wx', mode: 0o600 });
  const receiptIdentity = identityFromStat(fs.lstatSync(receiptPath));
  fixture.journal.updateAttempt(attemptId, { phase: 'receipt-published', receiptIdentity,
    verifiedAt: Date.parse(verifiedAt), updatedAt: baseAt + 8 });
  fixture.journal.updateAttempt(attemptId, { status: 'verified', phase: 'complete', tempIdentity: null,
    outputSha256: source.archive.sha256, outputBytes: source.archive.size, updatedAt: baseAt + 9 });
  if (!sourceHold) fixture.journal.updateAttempt(attemptId, { sourceHold: false, updatedAt: baseAt + 10 });
  const verified = fixture.journal.getAttempt(attemptId);
  if (verified.updatedAt < verified.verifiedAt || verified.updatedAt > fixture.now) {
    throw new Error('Generated verified seed timestamps are not nondecreasing and prior to provider time.');
  }
  const receipt = fs.readFileSync(receiptPath);
  const checked = validateReceiptBytes(receipt, verified);
  receipt.fill(0);
  if (!checked) throw new Error('Generated durable destination receipt failed validation.');
  return verified;
}

function seedDurableUnpublishedAttempt(fixture, source, { attemptId, idempotencyKey,
  destination = fixture.destinations[0], status = 'completion-uncertain', phase = 'copying',
  copiedBytes = 0 } = {}) {
  const baseAt = fixture.now - 20;
  if (!Number.isSafeInteger(baseAt) || baseAt < 0) throw new RangeError('Durable seed clock needs prior valid ticks.');
  const request = parseCreationRequest(durableRequest(fixture, source, destination, idempotencyKey));
  const attempt = { attemptId, idempotencyKey, requestFingerprint: requestFingerprint(request, crypto),
    destinationId: destination.id, destinationLabel: destination.label, destinationKind: destination.kind,
    configRevision: request.configRevision, sourceJobId: source.job.id, sourceSha256: source.archive.sha256,
    sourceBytes: source.archive.size, sourceFormatVersion: 2, sourceKind: source.evidence.kind,
    sourceSelection: source.evidence.selection ? { ...source.evidence.selection } : null,
    sourceIdentity: { ...source.evidence.identity }, destinationIdentity: destinationJournalIdentity(destination, crypto),
    riskAcknowledged: true, riskCondition: request.riskCondition, status: 'accepted', phase: 'accepted',
    resumePhase: 'accepted', sourceHold: true, createdAt: baseAt, updatedAt: baseAt,
    verifiedAt: null, tempIdentity: null, publishedIdentity: null, receiptIdentity: null,
    copiedBytes: 0, outputSha256: null, outputBytes: null, errorCode: null };
  fixture.journal.createAttempt(attempt);
  fixture.journal.updateAttempt(attemptId, { status: 'accepted', phase: 'source-acquired', updatedAt: baseAt + 1 });
  fixture.journal.updateAttempt(attemptId, { status: 'copying', phase: 'temp-create-intent',
    updatedAt: baseAt + 2 });
  if (!Number.isSafeInteger(copiedBytes) || copiedBytes <= 0 || copiedBytes > source.archive.size) {
    throw new TypeError('Durable unpublished seed requires a positive copied-byte checkpoint.');
  }
  const content = fixture.fs.readFileSync(source.archive.path);
  const tempPath = path.join(destination.root, fileNames(attemptId).archiveTemp);
  fixture.fs.writeFileSync(tempPath, content.subarray(0, copiedBytes), { flag: 'wx', mode: 0o600 });
  content.fill(0);
  const tempIdentity = identityFromStat(fixture.fs.lstatSync(tempPath));
  fixture.journal.updateAttempt(attemptId, { phase: 'temp-owned', tempIdentity,
    updatedAt: baseAt + 3 });
  fixture.journal.updateAttempt(attemptId, { status: 'copying', phase: 'copying', copiedBytes,
    tempIdentity, updatedAt: baseAt + 4 });
  if (status === 'completion-uncertain' && phase === 'cancel-requested') {
    fixture.journal.updateAttempt(attemptId, { status: 'cancel-requested', phase: 'cancel-requested',
      updatedAt: baseAt + 5 });
    fixture.journal.updateAttempt(attemptId, { status: 'completion-uncertain', phase: 'cancel-requested',
      updatedAt: baseAt + 6 });
  } else if (status === 'completion-uncertain' && phase === 'copying') {
    fixture.journal.updateAttempt(attemptId, { status, phase, updatedAt: baseAt + 5 });
  } else throw new TypeError('Durable unpublished seed status or phase is unsupported.');
  const seeded = fixture.journal.getAttempt(attemptId);
  if (seeded.updatedAt > fixture.now) throw new Error('Generated unpublished seed clock is ahead of provider time.');
  return seeded;
}

function restartDurableProvider(fixture, { jobs = new Map(), fsImpl = fixture.fs, now = fixture.now } = {}) {
  const journal = createBackupDestinationJournal({ stagingDir: fixture.stagingDir, fs: fsImpl, path, nowFn: () => now });
  const artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: fixture.stagingDir,
    BACKUP_EXPORT_JOB_TTL_MS: '0' }, notesDir: fixture.notesDir, fs: fsImpl, path, nowFn: () => now,
    backupExportJobs: jobs, destinationJournal: journal });
  artifacts.initialize();
  return { journal, artifacts, jobs };
}

async function waitForDurableAttempt(service, req, attemptId, predicate = result =>
  ['verified', 'failed', 'cancelled', 'completion-uncertain', 'reconciliation-required'].includes(result.status)) {
  for (let count = 0; count < 300; count++) {
    const result = await service.get(req, attemptId);
    if (predicate(result)) return result;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error('Durable destination attempt did not settle.');
}

function cleanupDurableFixture(fixture) {
  return removeOwnedFixture(fixture.root, { allConsumersClosed: true });
}

module.exports = Object.freeze({ DEFAULT_NOW, JOB_ID, OWNER, REGISTRY, SELECTION_PLAN, MANAGED_SELECTION,
  prepareDurableBackend, createDurableSource, createDurableService, durableRequest, waitForDurableAttempt,
  seedDurableVerifiedAttempt, seedDurableUnpublishedAttempt, restartDurableProvider, cleanupDurableFixture });
