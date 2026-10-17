'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { buildRestorePreview } = require('../restore-preview');
const { validatePointIndex } = require('./descriptor');
const resources = require('./resources');
const { hashBoundedFile } = resources;
const { getAuthorityManifestInventory } = require('../backup-manifest-v2-validation');
const { validateProfile } = require('../resident-profile-schema');
const { openDla, restoreDla: restoreDlaDefault } = require('../sensor-authority-dla');
const { normalizeRecoveryProtectedRoots, resolveRecoveryTarget, inspectRecoveryTarget } = require('../sensor-recovery-paths');
const markerCore = require('../app-data-format-marker-core');
const { REQUIRED_CATEGORIES, readCompletedRestoreJob } = require('./completed-job');
const { writeRestoreJobFilesForApply } = require('../restore-job/apply-pipeline');
const { previewContinuityJob, applyContinuityJob } = require('../restore-job/continuity');
const {
  restoreJobPaths, restoreLockPath, writeRestoreJobRecord, readRestoreJobRecord,
  acquireRestoreLock, releaseRestoreLock, assertRestoreStagingDirSafe
} = require('../restore-jobs');
const materializeFiles = require('./materialize-files');

const { materializeError, validateDestinationRoot, validateManifestBytes, validateInspectedClosure, verifyExtractedTrees,
  ensureOutputParents, mapInventoryOutput, isPathOverlap, ensurePrivateOutputDirectory, verifyCompletedOutputClosure,
  writePrivateFile, writeStoredArchive, buildPortableZipFromRestoredApp, existsSyncNoFollow,
  hashAbsolutePath, copyBoundedOutput } = require('./materialize-files');

const CATEGORY_ROOTS = Object.freeze({
  notes: 'notes', profile: 'resident-profile-authority', timelapse: 'timelapse',
  authority: 'sensor-authority', installationState: 'evergreen-installation-state'
});
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MANIFEST_FILE = 'backup-manifest.json';
const AUTHORITY_MANIFEST_FILE = 'sensor-authority/manifest.json';
const CONTINUITY_FILE = 'keeper-continuity/events.json';
const MAX_CONTINUITY_BYTES = 50 * 1024 * 1024;
const ZIP_OVERHEAD_BYTES = 8 * 1024 * 1024;
const HISTORY_ROOT = 'sensor-history';

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function computeConfirmationHash({ point, destinationRoot, dev, ino, limits }) {
  const payload = { point: validatePointIndex(point), destinationRoot, dev: String(dev), ino: String(ino),
    intent: 'restore-apply', limits: materializeFiles.normalizeRestoreLimits(limits) };
  return sha256(Buffer.from(stableJson(payload)));
}

function deriveRecoveryId(jobId, archiveSha256) {
  return crypto.createHash('sha256').update(`${jobId}:${archiveSha256}`).digest('hex').slice(0, 32);
}

function validateOperationContext(operationContext, limits, fsImpl) {
  if (!operationContext || typeof operationContext.dir !== 'string' || path.resolve(operationContext.dir) !== operationContext.dir ||
      typeof operationContext.check !== 'function' || typeof operationContext.reserveTempBytes !== 'function' ||
      typeof operationContext.measurements !== 'function') {
    throw materializeError('A genuine private operation context with byte reservations is required', 'OPERATION_CONTEXT_REQUIRED');
  }
  const root = materializeFiles.assertPrivateDirectory(operationContext.dir, fsImpl);
  if (Number(BigInt(root.stat.mode) & 0o777n) !== 0o700) throw materializeError('Operation context must be mode 0700', 'OPERATION_CONTEXT_INVALID');
  const actualLimits = resources.normalizeRecoveryLimits(operationContext.limits);
  const expectedLimits = resources.normalizeRecoveryLimits(limits);
  if (stableJson(actualLimits) !== stableJson(expectedLimits)) throw materializeError('Operation limits differ from the operation context', 'OPERATION_LIMITS_MISMATCH');
  return operationContext;
}

function computeOutputPaths(destinationRoot, recoveryId) {
  const paths = {
    notesDir: path.join(destinationRoot, CATEGORY_ROOTS.notes),
    profileDir: path.join(destinationRoot, CATEGORY_ROOTS.profile),
    timelapseDir: path.join(destinationRoot, CATEGORY_ROOTS.timelapse),
    authorityDir: path.join(destinationRoot, CATEGORY_ROOTS.authority),
    installationStateDir: path.join(destinationRoot, CATEGORY_ROOTS.installationState),
    historyDbPath: path.join(destinationRoot, HISTORY_ROOT, recoveryId, 'dla.sqlite')
  };
  return paths;
}

function historyRootFor(paths) {
  return path.join(path.dirname(paths.authorityDir), HISTORY_ROOT);
}

function rootIdentityFor(paths, fsImpl) {
  const mapping = { notes: paths.notesDir, profile: paths.profileDir, timelapse: paths.timelapseDir,
    authority: paths.authorityDir, installationState: paths.installationStateDir };
  return Object.fromEntries(Object.entries(mapping).map(([key, dir]) => {
    const stat = fsImpl.statSync(dir, { bigint: true });
    return [key, { dev: String(stat.dev), ino: String(stat.ino) }];
  }));
}

function assertNoProtectedOverlap(destinationRoot, protectedPaths, overlapPaths = []) {
  if (!protectedPaths || typeof protectedPaths !== 'object' || Array.isArray(protectedPaths)) throw materializeError('Protected restore paths are required', 'PROTECTED_PATHS_REQUIRED');
  const all = [...(protectedPaths.repositories || []), ...(protectedPaths.scratch || []), ...(protectedPaths.caches || []),
    ...(protectedPaths.credentials || []), ...overlapPaths];
  for (const value of all) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value) throw materializeError('Protected path must be canonical and absolute', 'PROTECTED_PATHS_INVALID');
    if (isPathOverlap(destinationRoot, value)) throw materializeError(`Destination root overlaps protected path: ${value}`, 'DESTINATION_OVERLAP_FORBIDDEN');
  }
}

function validateApplyContext(result, paths, expectedManifest, jobBinding) {
  const required = ['mode', 'preview', 'manifest', 'incomingTerrariums', 'merged', 'existingRegistry', 'legacyPathRewrites',
    'resumedFilePaths', 'absentBaselinePaths', 'context', 'continuityService'];
  if (!result || typeof result !== 'object' || Array.isArray(result) || required.some(key => result[key] === undefined)) {
    throw materializeError('createApplyContext must supply the real restore/apply plans', 'RESTORE_APPLY_CONTEXT_REQUIRED');
  }
  const context = result.context;
  const engineMethods = ['createRestoreAudit', 'preflightRestoreFiles', 'withRestoreLocks', 'validateCarePreimages',
    'validateCarePlan', 'prepareRestoreLifecycle', 'writeRestoreFiles', 'applyRestoreLifecycle',
    'markRestorePublicationCompleted', 'finalizeRestoreLifecycle', 'finalizeRestoreAudit'];
  const contextMethods = ['failApplyForJob', 'getRegistryTerrariums', 'cameraConfigurationValidation', 'mutateRegistryDurably',
    'saveRegistry', 'loadRegistry', 'isRestoreDiskFullError'];
  if (!context || context.notesDir !== paths.notesDir || engineMethods.some(key => typeof context.restoreApplyEngine?.[key] !== 'function') ||
      contextMethods.some(key => typeof context[key] !== 'function') || typeof context.logger?.error !== 'function') {
    throw materializeError('createApplyContext omitted a real apply engine/lifecycle/registry collaborator', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  if (context.restoreStagingDir !== jobBinding.restoreStagingDir || typeof context.restoreJobPaths !== 'function' ||
      context.persistJob !== jobBinding.persistJob || context.persistJobSafely !== jobBinding.persistJobSafely) {
    throw materializeError('createApplyContext must use the existing durable restore-job paths and callbacks', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  const actualJobPaths = context.restoreJobPaths(context.restoreStagingDir, jobBinding.jobId);
  if (actualJobPaths.uploadPath !== jobBinding.uploadPath || actualJobPaths.recordPath !== jobBinding.jobPath) {
    throw materializeError('createApplyContext restore-job paths differ from the existing job record', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  const recoveryRoot = historyRootFor(paths);
  if (context.sensorAuthorityArchiveEnabled !== true || context.recoveryPort?.recoveryRoot !== recoveryRoot ||
      typeof context.recoveryPort?.Database !== 'function' || !context.recoveryPort.protectedRoots || typeof context.recoveryPort.protectedRoots !== 'object') {
    throw materializeError('createApplyContext omitted the separate managed-history DLA port', 'RESTORE_DLA_PORT_REQUIRED');
  }
  let dlaRoots;
  try { dlaRoots = normalizeRecoveryProtectedRoots(context.recoveryPort.protectedRoots); }
  catch (_) { throw materializeError('createApplyContext did not supply genuine typed DLA protected roots', 'RESTORE_DLA_PORT_REQUIRED'); }
  const expectedDlaRoots = { authorityDir: paths.authorityDir, notesDir: paths.notesDir,
    authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir };
  if (dlaRoots.length !== Object.keys(expectedDlaRoots).length || dlaRoots.some(root =>
      expectedDlaRoots[root.name] !== root.path || isPathOverlap(recoveryRoot, root.path))) {
    throw materializeError('Managed DLA port does not protect the actual destination/live storage roots', 'RESTORE_DLA_PORT_REQUIRED');
  }
  if (!Array.isArray(result.preview?.files) || !Array.isArray(result.incomingTerrariums) ||
      typeof result.continuityService?.previewMerge !== 'function' || typeof result.continuityService?.applyMergeAtBoundary !== 'function') {
    throw materializeError('createApplyContext omitted preview, registry input, or continuity service', 'RESTORE_APPLY_CONTEXT_INVALID');
  }
  if (stableJson(result.manifest) !== stableJson(expectedManifest)) throw materializeError('Apply plan manifest differs from authenticated portable manifest', 'RESTORE_APPLY_CONTEXT_INVALID');
  return result;
}

function persistEvidenceFile({ root, relativePath, bytes, expectedSha256, limits, fsImpl }) {
  const target = path.join(root, relativePath);
  if (existsSyncNoFollow(target, fsImpl)) {
    const existing = hashBoundedFile({ root, relativePath, maxBytes: limits.maxFileBytes, fs: fsImpl });
    if (existing.size !== bytes.length || existing.sha256 !== expectedSha256) throw materializeError(`Recovery evidence changed: ${relativePath}`, 'RESTORE_EVIDENCE_MISMATCH');
    return target;
  }
  writePrivateFile(target, bytes, fsImpl);
  return target;
}

function validateProfileFiles({ extractedAppDir, closure, manifest, limits, fsImpl, check }) {
  const registryBytes = resources.readBoundedFile({ root: extractedAppDir, relativePath: 'notes/terrariums.json', maxBytes: limits.maxFileBytes, fs: fsImpl, check });
  let registry;
  try { registry = JSON.parse(registryBytes.toString('utf8')); }
  catch (_) { throw materializeError('Captured registry is malformed', 'PROFILE_INVALID'); }
  const registered = new Set(manifest.terrariums.map(item => item.id));
  const residentsByTerrarium = new Map();
  for (const node of closure.profileNodes) {
    const parts = node.relativePath.split('/');
    if (parts.length !== 3 || !parts[2].endsWith('.json') || !registered.has(parts[1])) {
      throw materializeError(`Resident profile path is not registered: ${node.relativePath}`, 'PROFILE_INVALID');
    }
    const tid = parts[1], residentId = parts[2].slice(0, -5);
    let residents = residentsByTerrarium.get(tid);
    if (!residents) {
      const baselinePath = `notes/${tid}/enclosure_baseline.json`;
      if (!closure.app.nodes.has(baselinePath)) throw materializeError(`Profile terrarium has no captured baseline: ${tid}`, 'PROFILE_INVALID');
      let baseline;
      try { baseline = JSON.parse(resources.readBoundedFile({ root: extractedAppDir, relativePath: baselinePath,
        maxBytes: limits.maxFileBytes, fs: fsImpl, check }).toString('utf8')); }
      catch (_) { throw materializeError(`Profile baseline is invalid: ${tid}`, 'PROFILE_INVALID'); }
      residents = new Set([...(baseline.residents || []).map(item => item?.id), ...(baseline.periods || []).map(item => item?.resident_id)].filter(Boolean));
      residentsByTerrarium.set(tid, residents);
    }
    if (!residents.has(residentId)) throw materializeError(`Profile resident is not in the captured baseline: ${node.relativePath}`, 'PROFILE_INVALID');
    let profile;
    try { profile = JSON.parse(resources.readBoundedFile({ root: extractedAppDir, relativePath: node.relativePath,
      maxBytes: Math.min(limits.maxFileBytes, 1024 * 1024), fs: fsImpl, check }).toString('utf8')); }
    catch (_) { throw materializeError(`Resident profile is malformed: ${node.relativePath}`, 'PROFILE_INVALID'); }
    const result = validateProfile(profile, { terrariumId: tid, residentId });
    if (!result?.valid || profile.terrarium_id !== tid || profile.resident_id !== residentId) {
      throw materializeError(`Resident profile failed its existing schema: ${node.relativePath}`, 'PROFILE_INVALID');
    }
  }
  return registry;
}

function validateMediaFiles({ extractedMediaDir, closure, limits, fsImpl, check }) {
  for (const node of closure.mediaFiles) {
    const relative = node.relativePath.slice('timelapse/'.length), ext = path.extname(relative).toLowerCase();
    if (ext === '.jpg' || ext === '.jpeg') {
      const bytes = resources.readBoundedFile({ root: extractedMediaDir, relativePath: node.relativePath, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
      if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
        throw materializeError(`Invalid JPEG magic bytes: ${node.relativePath}`, 'MEDIA_FORMAT_INVALID');
      }
    }
  }
}

function buildProtectedJobStore({ restoreStagingDir, destinationRoot, fsImpl }) {
  if (typeof restoreStagingDir !== 'string' || !path.isAbsolute(restoreStagingDir) || path.resolve(restoreStagingDir) !== restoreStagingDir) {
    throw materializeError('Restore staging path must be canonical and absolute', 'RESTORE_JOB_STORE_INVALID');
  }
  assertRestoreStagingDirSafe(restoreStagingDir, path.join(destinationRoot, CATEGORY_ROOTS.notes));
  const parent = path.dirname(restoreStagingDir), parentStat = fsImpl.lstatSync(parent, { bigint: true });
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || fsImpl.realpathSync(parent) !== parent) {
    throw materializeError('Restore staging parent is unsafe', 'RESTORE_JOB_STORE_INVALID');
  }
  let created = false;
  try { fsImpl.mkdirSync(restoreStagingDir, { mode: 0o700 }); created = true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (created) fsImpl.chmodSync(restoreStagingDir, 0o700);
  materializeFiles.assertPrivateDirectory(restoreStagingDir, fsImpl);
  const allowed = /^(?:restore\.lock|restore-job-[a-f0-9-]+\.(?:json|upload)|restore-job-[a-f0-9-]+\.json\..+\.tmp|restore-upload-[a-f0-9]{32}\.tmp)$/;
  for (const entry of fsImpl.readdirSync(restoreStagingDir)) {
    if (!allowed.test(entry)) throw materializeError(`Unknown restore-store entry: ${entry}`, 'RESTORE_JOB_STORE_UNSAFE');
  }
  if (created) {
    const fd = fsImpl.openSync(parent, fsImpl.constants.O_RDONLY);
    try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
  }
  return restoreStagingDir;
}

function persistJobFunctions(job, jobPath) {
  const persistJob = next => {
    if (next && next !== job && typeof next === 'object') Object.assign(job, next);
    const allComplete = REQUIRED_CATEGORIES.every(category => job.categoryCheckpoints?.[category]?.phase === 'complete');
    if (job.status === 'applied' && !allComplete) job.status = 'applying';
    writeRestoreJobRecord(jobPath, job);
    return job;
  };
  const persistJobSafely = next => {
    try { persistJob(next); return null; }
    catch (error) { return error; }
  };
  return { persistJob, persistJobSafely };
}

function ensureOutputRoots({ destinationRoot, job, fsImpl }) {
  const names = [...Object.values(CATEGORY_ROOTS), HISTORY_ROOT].sort();
  const categoryNames = Object.values(CATEGORY_ROOTS);
  const present = fsImpl.readdirSync(destinationRoot).sort();
  if (present.some(name => !names.includes(name))) throw materializeError('Destination contains an unowned top-level entry', 'DESTINATION_NOT_EMPTY');
  const paths = computeOutputPaths(destinationRoot, job.recoveryId);
  for (const name of categoryNames) {
    const dir = path.join(destinationRoot, name);
    if (!existsSyncNoFollow(dir, fsImpl)) fsImpl.mkdirSync(dir, { mode: 0o700 });
    materializeFiles.assertPrivateDirectory(dir, fsImpl);
    const rootKey = name === CATEGORY_ROOTS.notes ? 'notes' : name === CATEGORY_ROOTS.profile ? 'profile' :
      name === CATEGORY_ROOTS.timelapse ? 'timelapse' : name === CATEGORY_ROOTS.authority ? 'authority' : 'installationState';
    if (!job.manualRecovery?.rootIdentity?.[rootKey] && fsImpl.readdirSync(dir).length) {
      throw materializeError(`Uncheckpointed output root is not empty: ${name}`, 'RESTORE_OUTPUT_CONFLICT');
    }
  }
  const authDir = path.join(paths.notesDir, 'auth');
  const hasNotesIdentity = Boolean(job.manualRecovery?.rootIdentity?.notes);
  ensurePrivateOutputDirectory(authDir, { fsImpl, allowCreate: !hasNotesIdentity, requireEmpty: true });
  const historyRoot = historyRootFor(paths);
  const hasOutputIdentity = Object.keys(job.manualRecovery.rootIdentity).length > 0;
  ensurePrivateOutputDirectory(historyRoot, { fsImpl, allowCreate: !hasOutputIdentity });
  const historyEntries = fsImpl.readdirSync(historyRoot);
  if (historyEntries.some(name => name !== job.recoveryId)) {
    throw materializeError('Sensor-history root contains an unowned recovery entry', 'RESTORE_OUTPUT_CONFLICT');
  }
  if (job.recoveryId && existsSyncNoFollow(path.join(historyRoot, job.recoveryId), fsImpl)) {
    materializeFiles.assertPrivateDirectory(path.join(historyRoot, job.recoveryId), fsImpl);
  }
  if (job.manualRecovery.rootIdentity && Object.keys(job.manualRecovery.rootIdentity).length) {
    const actual = rootIdentityFor(paths, fsImpl);
    for (const [name, identity] of Object.entries(job.manualRecovery.rootIdentity)) {
      if (actual[name]?.dev !== identity.dev || actual[name]?.ino !== identity.ino) {
        throw materializeError(`Restore output root identity changed: ${name}`, 'RESTORE_ROOT_IDENTITY_MISMATCH');
      }
    }
  }
  return paths;
}

function ensureJobRecord({ restoreStagingDir, job, jobId, fsImpl }) {
  const id = job?.id || jobId;
  const paths = restoreJobPaths(restoreStagingDir, id);
  const stored = readRestoreJobRecord(paths.recordPath);
  if (stored) {
    if (job && (job.id !== stored.id || (job.sha256 && stored.sha256 && job.sha256 !== stored.sha256))) {
      throw materializeError('In-memory restore job differs from its durable record', 'RESTORE_JOB_IDENTITY_MISMATCH');
    }
    return { job: stored, jobPath: paths.recordPath, uploadPath: paths.uploadPath, isNew: false };
  }
  if (existsSyncNoFollow(paths.uploadPath, fsImpl)) throw materializeError('Restore upload exists without its existing job record', 'RESTORE_JOB_RECORD_INVALID');
  const created = job || { id, createdAt: Date.now(), status: 'uploaded', sha256: '', filesWritten: [], error: null, result: null };
  writeRestoreJobRecord(paths.recordPath, created);
  return { job: created, jobPath: paths.recordPath, uploadPath: paths.uploadPath, isNew: true };
}

function copyInputToOwnedArchive({ archivePath, extractedAppDir, manifest, manifestBytes, limits, fsImpl, check, operationContext }) {
  const caps = materializeFiles.normalizeRestoreLimits(limits);
  const archiveBound = Math.min(caps.maxZipBytes, Math.max(1, manifestBytes.length + manifest.files.reduce((sum, file) => sum + file.size, 0) +
    getAuthorityManifestInventory(manifest.sensor_authority).bytes + ZIP_OVERHEAD_BYTES));
  const release = operationContext.reserveTempBytes(Math.max(1, archiveBound));
  return buildPortableZipFromRestoredApp({ extractedAppDir, manifest, manifestBytes, zipPath: archivePath,
    limits, fsImpl, check }).then(archive => ({ archive, release }), error => {
    if (!existsSyncNoFollow(archivePath, fsImpl)) release();
    throw error;
  });
}

function validateExistingOutputCheckpoint({ job, rootKey, relativePath, expected, root, fsImpl, limits, check }) {
  const key = `${rootKey}:${relativePath}`;
  const checkpoint = job.categoryFileCheckpoints?.[key];
  const target = path.join(root, ...relativePath.split('/'));
  if (checkpoint) {
    const actual = hashBoundedFile({ root, relativePath, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
    if (checkpoint.size !== expected.size || checkpoint.sha256 !== expected.sha256 || actual.size !== expected.size || actual.sha256 !== expected.sha256) {
      throw materializeError(`Existing job output checkpoint diverged: ${key}`, 'RESTORE_CHECKPOINT_INVALID');
    }
    return true;
  }
  if (existsSyncNoFollow(target, fsImpl)) {
    const progress = job.categoryCopyInProgress;
    if (!progress || progress.key !== key || progress.sha256 !== expected.sha256 || progress.size !== expected.size) {
      throw materializeError(`Destination contains an unowned output: ${key}`, 'RESTORE_OUTPUT_CONFLICT');
    }
    const actual = hashBoundedFile({ root, relativePath, maxBytes: limits.maxFileBytes, fs: fsImpl, check });
    if (actual.size !== expected.size || actual.sha256 !== expected.sha256) {
      throw materializeError(`Interrupted final output differs from its recorded source: ${key}`, 'RESTORE_CHECKPOINT_INVALID');
    }
    job.categoryFileCheckpoints = { ...job.categoryFileCheckpoints, [key]: expected };
    job.categoryCopyInProgress = null;
    return true;
  }
  return false;
}

function copyOutputCheckpoint({ job, rootKey, relativePath, sourceRoot, sourceRelativePath, sourceHash,
  size, mtime, root, limits, fsImpl, check, persistJob, operationContext }) {
  const expected = { size, sha256: sourceHash };
  if (validateExistingOutputCheckpoint({ job, rootKey, relativePath, expected, root, fsImpl, limits, check })) {
    persistJob(job);
    return;
  }
  const parent = ensureOutputParents(root, relativePath, fsImpl);
  const finalPath = path.join(root, ...relativePath.split('/'));
  const tempName = `.${path.basename(finalPath)}.${job.id}.partial`;
  const tempRelativePath = [...relativePath.split('/').slice(0, -1), tempName].join('/');
  const tempPath = path.join(parent, tempName);
  if (existsSyncNoFollow(tempPath, fsImpl)) {
    const prior = job.categoryCopyInProgress;
    if (!prior || prior.key !== `${rootKey}:${relativePath}` || prior.tempRelativePath !== tempRelativePath || prior.sha256 !== sourceHash) {
      throw materializeError('Unowned output partial exists', 'RESTORE_PARTIAL_UNSAFE');
    }
    const releasePrior = operationContext.reserveTempBytes(Math.max(1, size));
    const stat = fsImpl.lstatSync(tempPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || BigInt(stat.nlink) !== 1n || Number(BigInt(stat.mode) & 0o777n) !== 0o600 ||
        (typeof process.getuid === 'function' && BigInt(stat.uid) !== BigInt(process.getuid()))) {
      throw materializeError('Recorded output partial is unsafe', 'RESTORE_PARTIAL_UNSAFE');
    }
    fsImpl.unlinkSync(tempPath);
    const cleanupFd = fsImpl.openSync(parent, fsImpl.constants.O_RDONLY);
    try { fsImpl.fsyncSync(cleanupFd); } finally { fsImpl.closeSync(cleanupFd); }
    releasePrior();
  }
  let release;
  try { release = operationContext.reserveTempBytes(Math.max(1, size)); }
  catch (error) {
    const measured = operationContext.measurements?.();
    error.message += ` (category=${rootKey} fileBytes=${size} currentReservation=${measured?.temporaryBytes})`;
    throw error;
  }
  const key = `${rootKey}:${relativePath}`;
  job.categoryCopyInProgress = { key, tempRelativePath, size, sha256: sourceHash };
  persistJob(job);
  copyBoundedOutput({ sourceRoot, item: { relativePath: sourceRelativePath, size, sha256: sourceHash },
    destinationRoot: root, relativePath: tempRelativePath, maxBytes: limits.maxFileBytes, check, fsImpl });
  check('before-category-publish');
  fsImpl.linkSync(tempPath, finalPath);
  const dirFd = fsImpl.openSync(parent, fsImpl.constants.O_RDONLY);
  try { fsImpl.fsyncSync(dirFd); } finally { fsImpl.closeSync(dirFd); }
  fsImpl.unlinkSync(tempPath);
  const finalFd = fsImpl.openSync(parent, fsImpl.constants.O_RDONLY);
  try { fsImpl.fsyncSync(finalFd); } finally { fsImpl.closeSync(finalFd); }
  const checkpoint = { size, sha256: sourceHash, mtime };
  job.categoryFileCheckpoints = { ...job.categoryFileCheckpoints, [key]: checkpoint };
  job.categoryCopyInProgress = null;
  persistJob(job);
  release();
}

function allCategoryCheckpointsComplete(job) {
  return REQUIRED_CATEGORIES.every(category => job.categoryCheckpoints?.[category]?.phase === 'complete');
}

function asErrorRecord(error) {
  return { code: error?.code || 'RESTORE_FAILED', message: error?.message || String(error ?? 'Restore failed.') };
}

function restoreFailureWithCleanup(primary, hasPrimary, cleanupErrors) {
  if (hasPrimary && cleanupErrors.length === 0) return primary;
  if (!hasPrimary) return cleanupErrors[0];
  const failures = [primary, ...cleanupErrors];
  const aggregate = new AggregateError(failures, 'Restore failed and durable cleanup also failed.', { cause: primary });
  aggregate.code = primary?.code ?? 'RESTORE_FAILED';
  aggregate.cleanupErrors = cleanupErrors;
  return aggregate;
}

function prepareMaterializePreflight(options) {
  const { point, confirmationHash, extractedAppDir, extractedMediaDir, destinationRoot, limits, protectedPaths,
    operationContext, restoreStagingDir, jobRoot, createApplyContext, appInspection, mediaInspection,
    overlapPaths = [] } = options;
  const fsImpl = options.fsImpl === undefined ? fs : options.fsImpl;
  const check = options.check === undefined ? operationContext?.check : options.check;
  const checkedPoint = validatePointIndex(point), caps = materializeFiles.normalizeRestoreLimits(limits);
  validateOperationContext(operationContext, limits, fsImpl);
  if (typeof createApplyContext !== 'function') throw materializeError('A genuine createApplyContext collaborator is required', 'RESTORE_APPLY_CONTEXT_REQUIRED');
  const destination = validateDestinationRoot(destinationRoot, { fsImpl, requireEmpty: false });
  if (restoreStagingDir && jobRoot && restoreStagingDir !== jobRoot) {
    throw materializeError('Restore job-store path arguments disagree', 'RESTORE_JOB_STORE_INVALID');
  }
  const stagingDir = restoreStagingDir || jobRoot;
  if (typeof stagingDir !== 'string') throw materializeError('Existing restore staging directory is required', 'RESTORE_JOB_STORE_INVALID');
  buildProtectedJobStore({ restoreStagingDir: stagingDir, destinationRoot: destination.path, fsImpl });
  assertNoProtectedOverlap(destination.path, protectedPaths, [...overlapPaths, stagingDir]);
  const manifestBytes = resources.readBoundedFile({ root: extractedAppDir, relativePath: MANIFEST_FILE, maxBytes: caps.maxFileBytes, fs: fsImpl, check });
  const manifestResult = validateManifestBytes(manifestBytes, checkedPoint, caps);
  const closure = validateInspectedClosure({ point: checkedPoint, manifest: manifestResult.manifest, manifestBytes,
    appInspection, mediaInspection, limits });
  verifyExtractedTrees({ extractedAppDir, extractedMediaDir, closure, manifest: manifestResult.manifest, manifestBytes, limits, fsImpl, check });
  validateProfileFiles({ extractedAppDir, closure, manifest: manifestResult.manifest, limits: caps, fsImpl, check });
  validateMediaFiles({ extractedMediaDir, closure, limits: caps, fsImpl, check });
  const expectedConfirmation = computeConfirmationHash({ point: checkedPoint, destinationRoot: destination.path,
    dev: destination.dev, ino: destination.ino, limits });
  if (confirmationHash !== expectedConfirmation) throw materializeError('Confirmation hash mismatch', 'CONFIRMATION_HASH_MISMATCH');
  return { ...options, fsImpl, check, point: checkedPoint, caps, destination, stagingDir, manifestBytes,
    manifestResult, closure, expectedConfirmation };
}

function prepareRestoreJobState(preflight) {
  const { stagingDir, destination, fsImpl } = preflight;
  const restoreStore = buildProtectedJobStore({ restoreStagingDir: stagingDir, destinationRoot: destination.path, fsImpl });
  const selectedJobId = preflight.job?.id || preflight.jobId || crypto.randomUUID();
  if (!UUID4.test(selectedJobId)) throw materializeError('Restore job ID must be a UUIDv4', 'RESTORE_JOB_ID_INVALID');
  const { job, jobPath: recordPath, uploadPath, isNew } = ensureJobRecord({ restoreStagingDir: restoreStore,
    job: preflight.job, jobId: selectedJobId, fsImpl });
  const lockPath = restoreLockPath(restoreStore), operationToken = crypto.randomUUID();
  const lock = acquireRestoreLock(lockPath, job.id, operationToken);
  const { persistJob, persistJobSafely } = persistJobFunctions(job, recordPath);
  return { ...preflight, restoreStore, job, recordPath, uploadPath, isNew, lockPath, lock, persistJob, persistJobSafely };
}

async function createRestoreUpload(state) {
  const { job, uploadPath, fsImpl, caps, check, operationContext, extractedAppDir, manifestResult, manifestBytes } = state;
  if (state.isNew && fsImpl.readdirSync(state.destination.path).length !== 0) {
    throw materializeError('New restore destination must be empty', 'DESTINATION_NOT_EMPTY');
  }
  let archive;
  if (existsSyncNoFollow(uploadPath, fsImpl)) {
    const uploadStat = fsImpl.lstatSync(uploadPath, { bigint: true });
    if (!uploadStat.isFile() || uploadStat.isSymbolicLink() || BigInt(uploadStat.nlink) !== 1n ||
        Number(BigInt(uploadStat.size)) > caps.maxZipBytes) throw materializeError('Existing restore upload is unsafe or oversized', 'RESTORE_UPLOAD_INVALID');
    operationContext.reserveTempBytes(Math.max(1, Number(uploadStat.size)));
    archive = hashAbsolutePath(uploadPath, fsImpl, caps.maxZipBytes, check);
    if (job.sha256 && job.sha256 !== archive.sha256) throw materializeError('Existing restore upload hash differs from the durable job', 'RESTORE_UPLOAD_CHECKSUM_MISMATCH');
  } else {
    if (job.sha256) throw materializeError('Restore job upload is missing', 'RESTORE_UPLOAD_MISSING');
    const created = await copyInputToOwnedArchive({ archivePath: uploadPath, extractedAppDir,
      manifest: manifestResult.manifest, manifestBytes, limits: state.limits, fsImpl, check, operationContext });
    archive = created.archive;
  }
  job.sha256 = archive.sha256;
  job.size = archive.size;
  state.persistJob(job);
  job.recoveryId = job.recoveryId || deriveRecoveryId(job.id, job.sha256);
  state.paths = computeOutputPaths(state.destination.path, job.recoveryId);
  if (job.manualRecovery?.paths && stableJson(job.manualRecovery.paths) !== stableJson(state.paths)) {
    throw materializeError('Existing job output paths differ from this restore destination', 'RESTORE_JOB_IDENTITY_MISMATCH');
  }
}

function prepareRestoreOutputsAndEvidence(state) {
  const { job, paths, destination, fsImpl, caps, extractedAppDir, manifestBytes, point, check } = state;
  job.manualRecovery = job.manualRecovery || { point, paths, completedCategories: [], rootIdentity: {}, historySha256: '' };
  job.manualRecovery.point = point;
  job.manualRecovery.paths = paths;
  state.persistJob(job);
  ensureOutputRoots({ destinationRoot: destination.path, job, fsImpl });
  const rootIds = rootIdentityFor(paths, fsImpl);
  if (!job.manualRecovery.rootIdentity || !Object.keys(job.manualRecovery.rootIdentity).length) job.manualRecovery.rootIdentity = rootIds;
  job.manualRecovery.historySha256 = job.manualRecovery.historySha256 || '';
  job.categoryCheckpoints = job.categoryCheckpoints || Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'pending' }]));
  if (!job.categoryFileCheckpoints) job.categoryFileCheckpoints = {};
  job.status = 'applying';
  state.persistJob(job);

  const evidenceDir = path.join(paths.installationStateDir, 'recovery-evidence');
  ensurePrivateOutputDirectory(evidenceDir, { fsImpl });
  const authorityBytes = resources.readBoundedFile({ root: extractedAppDir, relativePath: AUTHORITY_MANIFEST_FILE, maxBytes: caps.maxFileBytes, fs: fsImpl, check });
  const continuityBytes = resources.readBoundedFile({ root: extractedAppDir, relativePath: CONTINUITY_FILE,
    maxBytes: Math.min(caps.maxFileBytes, MAX_CONTINUITY_BYTES), fs: fsImpl, check });
  const continuity = validateContinuityWire(continuityBytes);
  const authorityHash = sha256(authorityBytes), continuityHash = sha256(continuityBytes);
  persistEvidenceFile({ root: evidenceDir, relativePath: MANIFEST_FILE, bytes: manifestBytes,
    expectedSha256: point.manifestSha256, limits: caps, fsImpl });
  persistEvidenceFile({ root: evidenceDir, relativePath: 'sensor-authority-manifest.json', bytes: authorityBytes,
    expectedSha256: authorityHash, limits: caps, fsImpl });
  persistEvidenceFile({ root: evidenceDir, relativePath: 'keeper-continuity-events.json', bytes: continuityBytes,
    expectedSha256: continuityHash, limits: caps, fsImpl });
  job.sensorAuthorityManifestSha256 = authorityHash;
  job.continuityEvidenceSha256 = continuityHash;
  state.persistJob(job);
  state.continuityBytes = continuityBytes;
  state.continuity = continuity;
}

async function createRestoreApplyContext(state) {
  const { job, paths, restoreStore, uploadPath, recordPath, point, caps, signal, check, fsImpl, Database,
    persistJob, persistJobSafely } = state;
  const markerCreatedAt = job.restoreMarkerCreatedAt || new Date().toISOString();
  job.restoreMarkerCreatedAt = markerCreatedAt;
  persistJob(job);
  const contextResult = validateApplyContext(await state.createApplyContext({ uploadPath, jobPath: recordPath,
    restoreStagingDir: restoreStore, notesDir: paths.notesDir, profileDir: paths.profileDir, timelapseDir: paths.timelapseDir,
    authorityDir: paths.authorityDir, installationStateDir: paths.installationStateDir, job, point, limits: caps,
    signal, check, fs: fsImpl, Database, persistJob, persistJobSafely }), paths, state.manifestResult.manifest,
  { restoreStagingDir: restoreStore, jobId: job.id, jobPath: recordPath, uploadPath, persistJob, persistJobSafely });
  const context = contextResult.context;
  context.restoreJobPaths = restoreJobPaths;
  context.restoreStagingDir = restoreStore;
  context.notesDir = paths.notesDir;
  context.fs = fsImpl;
  context.Database = Database;
  context.limits = { maxEntries: caps.maxEntries, maxEntryBytes: caps.maxFileBytes, maxTotalBytes: caps.maxTotalBytes };
  context.persistJob = persistJob;
  context.persistJobSafely = persistJobSafely;
  context.beforeMutation = phase => {
    if (signal?.aborted) throw Object.assign(new Error('Restore aborted'), { code: 'ABORT_ERR' });
    check(phase || 'before-mutation');
  };
  context.nowFn = () => Date.parse(markerCreatedAt);
  context.recoveryPort = { ...context.recoveryPort, recoveryRoot: historyRootFor(paths), Database,
    restoreDla: options => restoreDlaDefault({ ...options, step: (name, details) => {
      check(`dla:${name}`);
      options.step?.(name, details);
    } }) };
  state.contextResult = contextResult;
  state.context = context;
  state.markerCreatedAt = markerCreatedAt;
}

async function applyNotesAndAuthority(state) {
  const { job, caps, operationContext, contextResult, context, persistJob } = state;
  if (job.categoryCheckpoints.notes?.phase === 'complete' && job.categoryCheckpoints.sensor_authority?.phase === 'complete') return;
  if (!job.dlaPublished) operationContext.reserveTempBytes(Math.max(1, caps.maxTotalBytes));
  const applied = await writeRestoreJobFilesForApply({ job, mode: contextResult.mode, preview: contextResult.preview,
    incomingTerrariums: contextResult.incomingTerrariums, merged: contextResult.merged,
    existingRegistry: contextResult.existingRegistry, legacyPathRewrites: contextResult.legacyPathRewrites,
    resumedFilePaths: contextResult.resumedFilePaths, absentBaselinePaths: contextResult.absentBaselinePaths, context });
  if (!applied || applied.ok !== true || !job.dlaPublished || job.dlaCheckpoint?.phase !== 'published') {
    throw materializeError(`Existing restore apply pipeline did not complete notes/registry/DLA work${applied?.body?.code ? `: ${applied.body.code}` : ''}`, 'RESTORE_APPLY_INCOMPLETE');
  }
  job.status = 'applying';
  markCategoryComplete(job, 'notes', persistJob);
  markCategoryComplete(job, 'sensor_authority', persistJob);
}

async function applyKeeperContinuity(state) {
  const { job, operationContext, continuityBytes, continuity, contextResult, context, persistJob, fsImpl, limits } = state;
  if (job.categoryCheckpoints.keeper_continuity?.phase === 'complete') return;
  const continuityPath = path.join(operationContext.dir, `restore-job-${job.id}-continuity.zip`);
  const releaseContinuity = operationContext.reserveTempBytes(Math.max(1, continuityBytes.length + 4096));
  const continuityArchive = await writeStoredArchive({ entries: [{ name: 'backup-manifest.json', buffer: continuityBytes }],
    tmpPath: `${continuityPath}.${crypto.randomBytes(8).toString('hex')}.tmp`, destPath: continuityPath, limits, check: state.check });
  await previewContinuityJob(job, continuityPath, contextResult.continuityService);
  job.continuityPlan = { archive_scope: 'keeper_continuity', archive_sha256: continuityArchive.sha256, event_count: continuity.events.length };
  persistJob(job);
  const result = await applyContinuityJob(job, continuityPath, { continuityService: contextResult.continuityService,
    nowFn: context.nowFn, persistJob, beforeMutation: () => context.beforeMutation('before-continuity-mutation') });
  if (!result) throw materializeError('Keeper continuity apply returned no completion result', 'RESTORE_CONTINUITY_INCOMPLETE');
  job.status = 'applying';
  markCategoryComplete(job, 'keeper_continuity', persistJob);
  removeArchiveFile(continuityPath, continuityArchive, fsImpl);
  releaseContinuity();
}

function applyResidentAndMedia(state) {
  const { closure, job, extractedAppDir, extractedMediaDir, caps, fsImpl, check, operationContext, persistJob, paths } = state;
  const fileHashes = new Map();
  for (const node of [...closure.profileNodes, ...closure.mediaFiles]) {
    const root = node.relativePath.startsWith('timelapse/') ? extractedMediaDir : extractedAppDir;
    fileHashes.set(node.relativePath, resources.hashBoundedFile({ root, relativePath: node.relativePath,
      maxBytes: caps.maxFileBytes, fs: fsImpl, check }));
  }
  for (const node of closure.profileNodes) {
    const output = mapInventoryOutput(node.relativePath);
    copyOutputCheckpoint({ job, rootKey: 'profile', relativePath: output.relativePath, sourceRoot: extractedAppDir,
      sourceRelativePath: node.relativePath, size: node.size, mtime: node.mtime, sourceHash: fileHashes.get(node.relativePath).sha256,
      root: paths.profileDir, limits: caps, fsImpl, check, operationContext, persistJob });
  }
  if (job.categoryCheckpoints.resident_profiles?.phase !== 'complete') {
    job.status = 'applying';
    markCategoryComplete(job, 'resident_profiles', persistJob);
  }
  for (const node of closure.mediaFiles) {
    const output = mapInventoryOutput(node.relativePath);
    copyOutputCheckpoint({ job, rootKey: 'timelapse', relativePath: output.relativePath, sourceRoot: extractedMediaDir,
      sourceRelativePath: node.relativePath, size: node.size, mtime: node.mtime, sourceHash: fileHashes.get(node.relativePath).sha256,
      root: paths.timelapseDir, limits: caps, fsImpl, check, operationContext, persistJob });
  }
  if (job.categoryCheckpoints.timelapse?.phase !== 'complete') {
    job.status = 'applying';
    markCategoryComplete(job, 'timelapse', persistJob);
  }
}

function finishRestore(state, markCompletionVerified) {
  const { job, paths, caps, Database, fsImpl, check, point, markerCreatedAt, manifestResult, closure, limits, persistJob } = state;
  if (!allCategoryCheckpointsComplete(job)) throw materializeError('Restore job lacks completed category checkpoints', 'RESTORE_APPLY_INCOMPLETE');
  const historyPath = paths.historyDbPath;
  const database = openDla({ dbPath: historyPath, Database, fs: fsImpl });
  database.close();
  const historySha256 = hashAbsolutePath(historyPath, fsImpl, caps.maxTotalBytes, check).sha256;
  const recoveryRoot = historyRootFor(paths);
  const dlaTarget = resolveRecoveryTarget({ recoveryRoot, recoveryId: job.recoveryId, archiveSha256: job.sha256,
    jobId: job.id, protectedRoots: state.context.recoveryPort.protectedRoots, fs: fsImpl });
  const dlaInspection = inspectRecoveryTarget({ target: dlaTarget, fs: fsImpl });
  if (!dlaInspection.exists || ['corrupt', 'divergent', 'unbound', 'inaccessible', 'not_found'].includes(dlaInspection.status) ||
      dlaInspection.ledger?.recovery_id !== job.recoveryId || dlaInspection.ledger?.job_id !== job.id ||
      dlaInspection.ledger?.archive_sha256 !== job.sha256) throw materializeError('Managed DLA ledger or database state is not intact', 'RESTORE_DLA_RESULT_INVALID');
  job.manualRecovery = makeManualRecoveryRecord({ point, paths: { ...paths, historyDbPath: historyPath },
    roots: rootIdentityFor(paths, fsImpl), historySha256 });
  try {
    const marker = markerCore.readMarker({ stateDir: paths.installationStateDir, fsImpl });
    if (marker.initialized_from !== markerCore.RESTORE_SOURCE || marker.restore_operation_id !== job.id ||
        marker.restore_point_binding !== job.sha256) throw materializeError('Restore marker differs from this existing job', 'MARKER_BINDING_MISMATCH');
  } catch (error) {
    if (error.code !== 'APP_DATA_FORMAT_MARKER_MISSING') throw error;
    markerCore.initializeRestoreMarker({ stateDir: paths.installationStateDir, restoreOperationId: job.id,
      pointBinding: job.sha256, restoreInstant: markerCreatedAt, fsImpl });
    markerCore.readMarker({ stateDir: paths.installationStateDir, fsImpl });
  }
  verifyCompletedOutputClosure({ paths, manifest: manifestResult.manifest, profileNodes: closure.profileNodes,
    mediaNodes: closure.mediaFiles, recoveryId: job.recoveryId, fsImpl, limits, check });
  job.status = 'applied';
  job.appliedAt = Date.now();
  job.error = null;
  job.categoryCheckpoints = Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category,
    { ...job.categoryCheckpoints[category], phase: 'complete' }]));
  job.completedCategories = [...REQUIRED_CATEGORIES];
  persistJob(job);
  const completedJob = readCompletedRestoreJob({ jobPath: state.recordPath, configuredPaths: job.manualRecovery.paths, fs: fsImpl, Database });
  markCompletionVerified();
  return { job: completedJob, jobPath: state.recordPath, paths: job.manualRecovery.paths };
}

async function materializeRestoration(options = {}) {
  const preflight = prepareMaterializePreflight(options);
  const state = prepareRestoreJobState(preflight);
  let completionVerified = false;
  let hasPrimaryError = false;
  let primaryError;
  const cleanupErrors = [];
  let completedResult;
  try {
    await createRestoreUpload(state);
    prepareRestoreOutputsAndEvidence(state);
    await createRestoreApplyContext(state);
    await applyNotesAndAuthority(state);
    await applyKeeperContinuity(state);
    applyResidentAndMedia(state);
    completedResult = finishRestore(state, () => { completionVerified = true; });
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
    if (!completionVerified) {
      state.job.status = 'interrupted';
      state.job.error = asErrorRecord(error);
      try { state.persistJob(state.job); }
      catch (persistError) { cleanupErrors.push(persistError); }
    }
  } finally {
    try {
      if (!releaseRestoreLock(state.lockPath, state.job.id, state.lock.token)) {
        throw materializeError('Owned restore operation lock was not present during release', 'RESTORE_LOCK_RELEASE_FAILED');
      }
    } catch (releaseError) {
      cleanupErrors.push(releaseError);
    }
  }
  if (hasPrimaryError || cleanupErrors.length) throw restoreFailureWithCleanup(primaryError, hasPrimaryError, cleanupErrors);
  return completedResult;
}

function validateContinuityWire(bytes) {
  let wire;
  try { wire = JSON.parse(bytes.toString('utf8')); }
  catch (_) { throw materializeError('Captured keeper continuity document is malformed', 'CONTINUITY_INVALID'); }
  if (!wire || wire.format !== 'terrarium-tracker-backup' || wire.version !== 2 ||
      wire.archive_scope !== 'keeper_continuity' || !Array.isArray(wire.events)) {
    throw materializeError('Captured keeper continuity document has an unsupported shape', 'CONTINUITY_INVALID');
  }
  return wire;
}

function markCategoryComplete(job, category, persistJob) {
  job.categoryCheckpoints = { ...job.categoryCheckpoints, [category]: { phase: 'complete', completedAt: Date.now() } };
  job.completedCategories = REQUIRED_CATEGORIES.filter(name => job.categoryCheckpoints[name]?.phase === 'complete');
  persistJob(job);
}

function makeManualRecoveryRecord({ point, paths, roots, historySha256 }) {
  return {
    point,
    paths,
    completedCategories: [...REQUIRED_CATEGORIES],
    rootIdentity: Object.fromEntries(Object.entries(roots).map(([key, stat]) => [key, { dev: String(stat.dev), ino: String(stat.ino) }])),
    historySha256
  };
}

async function runPreviewValidation({ point, extractedAppDir, extractedMediaDir, destinationRoot, limits, protectedPaths,
  operationContext, appInspection, mediaInspection, overlapPaths = [], fsImpl = fs, check = operationContext?.check } = {}) {
  const checkedPoint = validatePointIndex(point), caps = materializeFiles.normalizeRestoreLimits(limits);
  const destination = validateDestinationRoot(destinationRoot, { fsImpl, requireEmpty: true });
  assertNoProtectedOverlap(destination.path, protectedPaths, overlapPaths);
  const appInspectionResult = appInspection, mediaInspectionResult = mediaInspection;
  const manifestBytes = resources.readBoundedFile({ root: extractedAppDir, relativePath: MANIFEST_FILE,
    maxBytes: caps.maxFileBytes, check, fs: fsImpl });
  const { manifest } = validateManifestBytes(manifestBytes, checkedPoint, caps);
  const closure = validateInspectedClosure({ point: checkedPoint, manifest, manifestBytes, appInspection: appInspectionResult,
    mediaInspection: mediaInspectionResult, limits });
  verifyExtractedTrees({ extractedAppDir, extractedMediaDir, closure, manifest, manifestBytes, limits, fsImpl, check });
  const registry = validateProfileFiles({ extractedAppDir, closure, manifest, limits: caps, fsImpl, check });
  validateMediaFiles({ extractedMediaDir, closure, limits: caps, fsImpl, check });
  validateOperationContext(operationContext, limits, fsImpl);
  const zipPath = path.join(operationContext.dir, 'restore-preview.zip');
  const zipBound = Math.min(caps.maxZipBytes, appInspectionResult.totalBytes + ZIP_OVERHEAD_BYTES);
  const releaseZip = operationContext.reserveTempBytes(Math.max(1, zipBound));
  try {
    const archive = await buildPortableZipFromRestoredApp({ extractedAppDir, manifest, manifestBytes, zipPath, limits, fsImpl, check });
    const preview = await buildRestorePreview({ buffer: archive.path, notesDir: path.join(operationContext.dir, 'preview-notes'),
      existingRegistry: registry, options: { limits: { maxEntries: caps.maxEntries, maxEntryBytes: caps.maxFileBytes, maxTotalBytes: caps.maxTotalBytes },
        sensorAuthorityArchiveEnabled: true } });
    removeArchiveFile(archive.path, archive, fsImpl);
    releaseZip();
    return {
      status: 'preview_ready', pointId: checkedPoint.pointId, sourceCutoff: checkedPoint.sourceCutoff,
      manifestSha256: checkedPoint.manifestSha256, confirmationHash: computeConfirmationHash({ point: checkedPoint,
        destinationRoot: destination.path, dev: destination.dev, ino: destination.ino, limits }),
      destinationRoot: destination.path, destinationDev: destination.dev, destinationIno: destination.ino,
      inspection: { app: appInspectionResult, media: mediaInspectionResult, payloadFiles: closure.payloadFiles },
      fileCount: closure.payloadFiles, portablePreview: preview
    };
  } catch (error) {
    if (!existsSyncNoFollow(zipPath, fsImpl)) releaseZip();
    throw error;
  }
}

function removeArchiveFile(filePath, expected, fsImpl) {
  const stat = fsImpl.lstatSync(filePath, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || BigInt(stat.nlink) !== 1n || Number(BigInt(stat.mode) & 0o777n) !== 0o600) {
    throw materializeError('Restore archive is unsafe to remove', 'RESTORE_ARCHIVE_UNSAFE');
  }
  const hashed = hashAbsolutePath(filePath, fsImpl, expected.size);
  const after = fsImpl.lstatSync(filePath, { bigint: true });
  if (hashed.size !== expected.size || hashed.sha256 !== expected.sha256 || String(after.ino) !== String(stat.ino) ||
      String(after.dev) !== String(stat.dev) || after.isSymbolicLink() || BigInt(after.nlink) !== 1n) {
    throw materializeError('Restore archive changed before cleanup', 'RESTORE_ARCHIVE_CHANGED');
  }
  fsImpl.unlinkSync(filePath);
  const fd = fsImpl.openSync(path.dirname(filePath), fsImpl.constants.O_RDONLY);
  try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
}

module.exports = {
  ...materializeFiles,
  validateInspectedClosure,
  computeConfirmationHash,
  assertNoProtectedOverlap,
  assertApplyContext: validateApplyContext,
  runPreviewValidation,
  materializeRestoration
};
