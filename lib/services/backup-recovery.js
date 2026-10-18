'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const defaultDatabase = require('better-sqlite3');
const { spawn: defaultSpawn } = require('child_process');
const { performance } = require('perf_hooks');

const { createResticRepository: defaultCreateResticRepo } = require('../backup-engine-restic');
const { withCoherentSourceCut: defaultWithCoherentSourceCut } = require('../source-lease');

const {
  createOperationContext,
  deriveForbiddenPaths,
  assertDisjointPaths,
  isPathOverlap,
  assertSafeContainedPath,
  readBoundedFile,
  hashBoundedFile
} = require('../backup-recovery/resources');

const descriptorMod = require('../backup-recovery/descriptor');
const materializeMod = require('../backup-recovery/materialize');
const capacityMod = require('../backup-recovery/capacity');
const { KNOWN_CONTROL_FILES } = require('../backup-engine-restic-inspection');

function serviceError(message, code = 'BACKUP_RECOVERY_ERROR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function cleanupFailure(primary, cleanup, phase) {
  const error = new AggregateError([primary, cleanup], `${phase} failed and operation cleanup failed`, { cause: primary });
  error.code = primary?.code || 'CLEANUP_FAILED';
  error.cleanupError = cleanup;
  return error;
}

function resolveStageDataset(deps) {
  if (typeof deps.stageApplicationRecoveryDataset === 'function') {
    return deps.stageApplicationRecoveryDataset;
  }
  return require('../backup-recovery/capture').stageApplicationRecoveryDataset;
}

function normalizeInspection(inspection) {
  if (!inspection || !Array.isArray(inspection.nodes)) return inspection;
  return {
    ...inspection,
    nodes: inspection.nodes.map(node => {
      if (node && node.type === 'dir' && node.size !== undefined) {
        return { relativePath: node.relativePath, type: node.type, mtime: node.mtime, inode: node.inode };
      }
      return node;
    })
  };
}

function assertInspectedPlannedQuotas(appInspection, mediaInspection, limits) {
  const appNodes = Array.isArray(appInspection?.nodes) ? appInspection.nodes : [];
  const mediaNodes = Array.isArray(mediaInspection?.nodes) ? mediaInspection.nodes : [];

  const appFiles = appNodes.filter(n => n && n.type === 'file');
  const mediaFiles = mediaNodes.filter(n => n && n.type === 'file');

  const appControlFiles = [];
  const appPayloadFiles = [];
  for (const file of appFiles) {
    if (KNOWN_CONTROL_FILES.has(file.relativePath)) appControlFiles.push(file);
    else appPayloadFiles.push(file);
  }

  for (const file of mediaFiles) {
    if (KNOWN_CONTROL_FILES.has(file.relativePath)) {
      throw serviceError(`Control file forbidden in media repository: ${file.relativePath}`, 'CONTROL_FILE_FORBIDDEN');
    }
  }

  const seenControl = new Set();
  for (const ctrl of appControlFiles) {
    if (seenControl.has(ctrl.relativePath)) {
      throw serviceError(`Duplicate control file: ${ctrl.relativePath}`, 'CONTROL_FILE_FORBIDDEN');
    }
    seenControl.add(ctrl.relativePath);
    if (ctrl.size > limits.maxFileBytes) {
      throw serviceError(`Control file ${ctrl.relativePath} size exceeds bound`, 'QUOTA_EXCEEDED');
    }
  }

  const totalPayloadCount = appPayloadFiles.length + mediaFiles.length;
  if (totalPayloadCount > limits.maxEntries) {
    throw serviceError(`Planned restore payload file count ${totalPayloadCount} exceeds entry quota of ${limits.maxEntries}`, 'QUOTA_EXCEEDED');
  }

  let totalPayloadBytes = 0;
  for (const file of [...appPayloadFiles, ...mediaFiles]) {
    if (file.size > limits.maxFileBytes) {
      throw serviceError(`File ${file.relativePath} size ${file.size} exceeds maximum ${limits.maxFileBytes}`, 'QUOTA_EXCEEDED');
    }
    totalPayloadBytes += file.size;
  }

  if (totalPayloadBytes > limits.maxTotalBytes) {
    throw serviceError(`Planned restore payload byte size ${totalPayloadBytes} exceeds byte quota of ${limits.maxTotalBytes}`, 'QUOTA_EXCEEDED');
  }
}

function verifyExtractedDataset({
  extractedAppDir,
  extractedMediaDir,
  inventory = [],
  expectedManifestSha256,
  expectedSha256,
  descriptor,
  fsImpl = fs,
  limits,
  check
}) {
  const targetHash = expectedManifestSha256 || expectedSha256;
  const manifestPath = path.join(extractedAppDir, 'backup-manifest.json');
  if (!fsImpl.existsSync(manifestPath)) {
    throw serviceError('backup-manifest.json missing in restored app dataset', 'MANIFEST_MISSING');
  }

  const bytes = readBoundedFile({
    root: extractedAppDir,
    relativePath: 'backup-manifest.json',
    maxBytes: limits?.maxFileBytes || 50 * 1024 * 1024,
    check,
    fs: fsImpl
  });
  const actualHash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (targetHash && actualHash !== targetHash) {
    throw serviceError(`Extracted backup-manifest.json SHA256 mismatch: expected ${targetHash}, got ${actualHash}`, 'CHECKSUM_MISMATCH');
  }

  const items = (descriptor && Array.isArray(descriptor.inventory)) ? descriptor.inventory : inventory;
  for (const item of items) {
    if (item.relativePath === 'backup-manifest.json') continue;
    const root = item.repo === 'media' ? extractedMediaDir : extractedAppDir;
    const fullPath = assertSafeContainedPath(root, item.relativePath);
    let stat;
    try { stat = fsImpl.lstatSync(fullPath); } catch (_) {
      throw serviceError(`Extracted file missing: ${item.relativePath}`, 'INVENTORY_INTEGRITY_FAILED');
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw serviceError(`Extracted object is not a regular file: ${item.relativePath}`, 'INVENTORY_INTEGRITY_FAILED');
    }
    if (stat.size !== item.size) {
      throw serviceError(`Extracted file size mismatch for ${item.relativePath}: expected ${item.size}, got ${stat.size}`, 'INVENTORY_INTEGRITY_FAILED');
    }
    const hashed = hashBoundedFile({
      root,
      relativePath: item.relativePath,
      maxBytes: limits?.maxFileBytes || 50 * 1024 * 1024,
      check,
      fs: fsImpl
    });
    if (hashed.sha256 !== item.sha256) {
      throw serviceError('Extracted file hash mismatch', 'CHECKSUM_MISMATCH');
    }
  }
}

function validateRepoConfig(repos) {
  if (!repos || typeof repos !== 'object') {
    throw serviceError('Repository configuration is required', 'REPO_CONFIG_REQUIRED');
  }
  for (const field of ['binaryPath', 'appRepoDir', 'mediaRepoDir', 'passwordFile', 'scratchDir']) {
    if (typeof repos[field] !== 'string' || !repos[field].trim()) {
      throw serviceError(`Repository configuration field '${field}' is required`, 'REPO_CONFIG_REQUIRED');
    }
  }
}

function buildProtectedPaths(repos, opCtx, fsImpl, extraScratch = []) {
  const canonical = (target) => {
    if (!target || typeof target !== 'string') return '';
    const resolved = path.resolve(target);
    try { return fsImpl.realpathSync(resolved); } catch (_) { return resolved; }
  };
  return {
    repositories: [canonical(repos.appRepoDir), canonical(repos.mediaRepoDir)],
    scratch: [canonical(repos.scratchDir), canonical(opCtx.dir), ...extraScratch.map(canonical).filter(Boolean)],
    caches: [canonical(opCtx.repoScratchDir)],
    credentials: [canonical(repos.passwordFile)]
  };
}

function createBackupRecoveryService(deps = {}) {
  const fsImpl = deps.fs || fs;
  const pathImpl = deps.path || path;
  const cryptoImpl = deps.crypto || crypto;
  const DatabaseImpl = deps.Database || defaultDatabase;
  const spawnImpl = deps.spawn || defaultSpawn;
  const clockImpl = deps.clock || performance;

  const createResticRepoImpl = deps.createResticRepository || defaultCreateResticRepo;
  const withCoherentSourceCutImpl = deps.withCoherentSourceCut || defaultWithCoherentSourceCut;

  const createKeeperContinuityServiceImpl = deps.createKeeperContinuityService;
  const createSensorAuthorityServiceImpl = deps.createSensorAuthorityService;

  const validatePointIndexImpl = deps.validatePointIndex || deps.validatePointRecord || descriptorMod.validatePointIndex;
  const createPointIndexImpl = deps.createPointIndex || deps.createPointRecord || descriptorMod.createPointIndex;
  const formatPointTagImpl = deps.formatPointTag || descriptorMod.formatPointTag;

  const runPreviewValidationImpl = deps.runPreviewValidation || materializeMod.runPreviewValidation;
  const materializeRestorationImpl = deps.materializeRestoration || materializeMod.materializeRestoration;
  const validateDestinationRootImpl = deps.validateDestinationRoot || materializeMod.validateDestinationRoot;

  function resolveRepositories({ repos, scratchDir }) {
    validateRepoConfig(repos);

    const appRepo = createResticRepoImpl({
      binaryPath: repos.binaryPath, repositoryDir: repos.appRepoDir, passwordFile: repos.passwordFile,
      scratchDir, spawn: spawnImpl, fs: fsImpl
    });

    const mediaRepo = createResticRepoImpl({
      binaryPath: repos.binaryPath, repositoryDir: repos.mediaRepoDir, passwordFile: repos.passwordFile,
      scratchDir, spawn: spawnImpl, fs: fsImpl
    });

    if (
      typeof appRepo.inspectSnapshot !== 'function' ||
      typeof appRepo.readAppManifest !== 'function' ||
      typeof mediaRepo.inspectSnapshot !== 'function'
    ) {
      throw serviceError('Repository engine missing required inspectSnapshot or readAppManifest methods', 'ENGINE_PORT_MISSING');
    }

    return { appRepo, mediaRepo };
  }

  async function initializeOrVerifyRepo(repo, repoDir, signal) {
    const configPath = pathImpl.join(repoDir, 'config');
    if (!fsImpl.existsSync(configPath)) {
      await repo.initialize({ signal });
    } else {
      await repo.verify({ signal });
    }
  }

  async function inspectAndExtractRepositories({ point, appRepo, mediaRepo, opCtx }) {
    opCtx.check();
    const appInspection = normalizeInspection(await appRepo.inspectSnapshot({ nativeId: point.nativeIds.app, signal: opCtx.signal }));
    const mediaInspection = normalizeInspection(await mediaRepo.inspectSnapshot({ nativeId: point.nativeIds.media, signal: opCtx.signal }));
    const cutoffEpochMs = new Date(point.sourceCutoff).getTime();
    const expectedTag = formatPointTagImpl({ pointId: point.pointId, cutoffEpochMs });
    if (!appInspection.tags || !appInspection.tags.includes(expectedTag)) {
      throw serviceError(`App snapshot missing expected point tag ${expectedTag}`, 'POINT_TAG_BINDING_MISMATCH');
    }
    if (!mediaInspection.tags || !mediaInspection.tags.includes(expectedTag)) {
      throw serviceError(`Media snapshot missing expected point tag ${expectedTag}`, 'POINT_TAG_BINDING_MISMATCH');
    }

    assertInspectedPlannedQuotas(appInspection, mediaInspection, opCtx.limits);
    const manifestBytes = await appRepo.readAppManifest({
      nativeId: point.nativeIds.app,
      maxBytes: opCtx.limits.maxFileBytes,
      signal: opCtx.signal
    });
    const manifestSha256 = cryptoImpl.createHash('sha256').update(manifestBytes).digest('hex');
    if (manifestSha256 !== point.manifestSha256) {
      throw serviceError(`Snapshot manifest hash mismatch: expected ${point.manifestSha256}, got ${manifestSha256}`, 'CHECKSUM_MISMATCH');
    }

    const scratchRequiredBytes = BigInt(appInspection.totalBytes || 0) + BigInt(mediaInspection.totalBytes || 0);
    const assertScratch = deps.assertScratchCapacity || capacityMod.assertScratchCapacity;
    assertScratch({
      scratchDir: opCtx.dir,
      requiredBytes: scratchRequiredBytes,
      fsImpl,
      pathImpl,
      clock: clockImpl,
      effectiveUid: deps.effectiveUid
    });

    const extractedAppDir = pathImpl.join(opCtx.dir, 'extracted-app');
    const extractedMediaDir = pathImpl.join(opCtx.dir, 'extracted-media');
    fsImpl.mkdirSync(extractedAppDir, { recursive: false, mode: 0o700 });
    fsImpl.mkdirSync(extractedMediaDir, { recursive: false, mode: 0o700 });
    opCtx.reserveTempBytes(appInspection.totalBytes + mediaInspection.totalBytes);
    await appRepo.restore({ nativeId: point.nativeIds.app, targetDir: extractedAppDir, signal: opCtx.signal });
    await mediaRepo.restore({ nativeId: point.nativeIds.media, targetDir: extractedMediaDir, signal: opCtx.signal });

    const manifestPath = pathImpl.join(extractedAppDir, 'backup-manifest.json');
    if (!fsImpl.existsSync(manifestPath)) {
      throw serviceError('backup-manifest.json missing in restored app dataset', 'MANIFEST_MISSING');
    }
    const extractedManifestBytes = readBoundedFile({
      root: extractedAppDir,
      relativePath: 'backup-manifest.json',
      maxBytes: opCtx.limits.maxFileBytes,
      check: opCtx.check,
      fs: fsImpl
    });
    const extractedManifestHash = cryptoImpl.createHash('sha256').update(extractedManifestBytes).digest('hex');
    if (extractedManifestHash !== point.manifestSha256) {
      throw serviceError('Extracted backup-manifest.json hash mismatch', 'CHECKSUM_MISMATCH');
    }
    return { appInspection, mediaInspection, extractedAppDir, extractedMediaDir };
  }

  async function storeAndVerifyCapturedPair({ stagedResult, appRepo, mediaRepo, appStagingDir, mediaStagingDir, repos, opCtx, onProgress }) {
    onProgress({ phase: 'lease-released-storage-begin' });
    await initializeOrVerifyRepo(appRepo, repos.appRepoDir, opCtx.signal);
    await initializeOrVerifyRepo(mediaRepo, repos.mediaRepoDir, opCtx.signal);
    const pointTag = formatPointTagImpl({ pointId: stagedResult.pointId, cutoffEpochMs: stagedResult.cutoffEpochMs });

    onProgress({ phase: 'backup-app' });
    const appBackup = await appRepo.backup({ inputDir: appStagingDir, tag: pointTag, signal: opCtx.signal });
    onProgress({ phase: 'backup-media' });
    const mediaBackup = await mediaRepo.backup({ inputDir: mediaStagingDir, tag: pointTag, signal: opCtx.signal });
    if (!/^[0-9a-f]{64}$/.test(appBackup.nativeId) || !/^[0-9a-f]{64}$/.test(mediaBackup.nativeId)) {
      throw serviceError('Snapshot native ID must be 64 lowercase hex characters', 'NATIVE_ID_INVALID');
    }

    onProgress({ phase: 'verify-repos' });
    await appRepo.verify({ signal: opCtx.signal });
    await mediaRepo.verify({ signal: opCtx.signal });
    onProgress({ phase: 'inspect-preflight' });
    const appInspection = normalizeInspection(await appRepo.inspectSnapshot({ nativeId: appBackup.nativeId, signal: opCtx.signal }));
    const mediaInspection = normalizeInspection(await mediaRepo.inspectSnapshot({ nativeId: mediaBackup.nativeId, signal: opCtx.signal }));
    if (!appInspection.tags || !appInspection.tags.includes(pointTag)) {
      throw serviceError(`App snapshot missing expected point tag ${pointTag}`, 'SNAPSHOT_TAG_MISMATCH');
    }
    if (!mediaInspection.tags || !mediaInspection.tags.includes(pointTag)) {
      throw serviceError(`Media snapshot missing expected point tag ${pointTag}`, 'SNAPSHOT_TAG_MISMATCH');
    }

    assertInspectedPlannedQuotas(appInspection, mediaInspection, opCtx.limits);
    const manifestBytes = await appRepo.readAppManifest({
      nativeId: appBackup.nativeId,
      maxBytes: opCtx.limits.maxFileBytes,
      signal: opCtx.signal
    });
    const manifestSha256 = cryptoImpl.createHash('sha256').update(manifestBytes).digest('hex');
    if (manifestSha256 !== stagedResult.manifestSha256) {
      throw serviceError(`Snapshot manifest hash mismatch: expected ${stagedResult.manifestSha256}, got ${manifestSha256}`, 'CHECKSUM_MISMATCH');
    }

    onProgress({ phase: 'readback-verification' });
    const verifyAppDir = pathImpl.join(opCtx.dir, 'verify-app');
    const verifyMediaDir = pathImpl.join(opCtx.dir, 'verify-media');
    fsImpl.mkdirSync(verifyAppDir, { recursive: false, mode: 0o700 });
    fsImpl.mkdirSync(verifyMediaDir, { recursive: false, mode: 0o700 });
    opCtx.reserveTempBytes(appInspection.totalBytes + mediaInspection.totalBytes);
    await appRepo.restore({ nativeId: appBackup.nativeId, targetDir: verifyAppDir, signal: opCtx.signal });
    await mediaRepo.restore({ nativeId: mediaBackup.nativeId, targetDir: verifyMediaDir, signal: opCtx.signal });
    verifyExtractedDataset({
      extractedAppDir: verifyAppDir,
      extractedMediaDir: verifyMediaDir,
      inventory: stagedResult.inventory,
      expectedManifestSha256: manifestSha256,
      fsImpl,
      limits: opCtx.limits,
      check: opCtx.check
    });

    const pointRecord = createPointIndexImpl({
      pointId: stagedResult.pointId,
      sourceCutoff: stagedResult.sourceCutoff,
      nativeIds: { app: appBackup.nativeId, media: mediaBackup.nativeId },
      manifestSha256
    });
    opCtx.check();
    onProgress({ phase: 'capture-complete', pointId: stagedResult.pointId });
    return pointRecord;
  }

  async function capture({
    session,
    paths,
    limits = {},
    signal,
    onProgress = () => {},
    repos
  } = {}) {
    validateRepoConfig(repos);

    if (!paths || typeof paths !== 'object') {
      throw serviceError('Source paths N, R, T, A are required', 'SOURCE_PATHS_REQUIRED');
    }
    for (const key of ['N', 'R', 'T', 'A']) {
      if (typeof paths[key] !== 'string' || !paths[key].trim()) {
        throw serviceError(`Source root '${key}' is required`, 'SOURCE_ROOT_MISSING');
      }
    }

    assertDisjointPaths([
      { path: paths.N, label: 'Source N' }, { path: paths.R, label: 'Source R' },
      { path: paths.T, label: 'Source T' }, { path: paths.A, label: 'Source A' },
      { path: repos.appRepoDir, label: 'appRepoDir' }, { path: repos.mediaRepoDir, label: 'mediaRepoDir' },
      { path: repos.passwordFile, label: 'passwordFile' }, { path: repos.scratchDir, label: 'scratchDir' }
    ], fsImpl);
    if (!session || typeof session !== 'object') {
      throw serviceError('A live controlled-source session is required for capture', 'CAPTURE_SESSION_REQUIRED');
    }

    const pointId = cryptoImpl.randomUUID();
    const opCtx = createOperationContext({
      scratchParent: repos.scratchDir, prefix: 'capture', limits, signal, fs: fsImpl, clock: clockImpl
    });

    let primaryError = null;
    let failed = false;
    try {
      const { appRepo, mediaRepo } = resolveRepositories({ repos, scratchDir: opCtx.repoScratchDir });

      const appStagingDir = pathImpl.join(opCtx.dir, 'staging-app');
      const mediaStagingDir = pathImpl.join(opCtx.dir, 'staging-media');
      fsImpl.mkdirSync(appStagingDir, { recursive: false, mode: 0o700 });
      fsImpl.mkdirSync(mediaStagingDir, { recursive: false, mode: 0o700 });

      const stageUnderCut = async ({ sourcePaths, cutoff }) => {
        opCtx.check();
        onProgress({ phase: 'source-cut-acquired', cutoff });

        if (!sourcePaths || typeof sourcePaths !== 'object' || !Number.isSafeInteger(cutoff) || cutoff < 0) {
          throw serviceError('Coherent source cut did not return verified roots and a numeric cutoff', 'CAPTURE_CUT_INVALID');
        }
        const normalizedSourceRoots = {
          N: fsImpl.realpathSync(pathImpl.resolve(sourcePaths.N)),
          R: fsImpl.realpathSync(pathImpl.resolve(sourcePaths.R)),
          T: fsImpl.realpathSync(pathImpl.resolve(sourcePaths.T)),
          A: fsImpl.realpathSync(pathImpl.resolve(sourcePaths.A))
        };
        for (const key of ['N', 'R', 'T', 'A']) {
          if (normalizedSourceRoots[key] !== fsImpl.realpathSync(pathImpl.resolve(paths[key]))) {
            throw serviceError('Capture paths differ from the roots protected by the source cut', 'CAPTURE_SOURCE_ROOT_MISMATCH');
          }
        }

        const cutoffEpochMs = cutoff;
        const sourceCutoff = new Date(cutoffEpochMs).toISOString();
        const stageDataset = resolveStageDataset(deps);

        const staged = await stageDataset({
          sourcePaths: normalizedSourceRoots,
          sourceCutoff,
          appStagingDir,
          mediaStagingDir,
          scratchDir: opCtx.dir,
          Database: DatabaseImpl,
          fs: fsImpl,
          createSensorAuthorityService: createSensorAuthorityServiceImpl,
          createKeeperContinuityService: createKeeperContinuityServiceImpl,
          limits: opCtx.limits,
          signal: opCtx.signal,
          check: opCtx.check,
          reserveTempBytes: opCtx.reserveTempBytes,
          onProgress
        });

        const payloadItems = staged.inventory.filter(item => !KNOWN_CONTROL_FILES.has(item.relativePath));
        if (payloadItems.length > opCtx.limits.maxEntries) {
          throw serviceError(`Capture entry count ${payloadItems.length} exceeds quota ${opCtx.limits.maxEntries}`, 'QUOTA_EXCEEDED');
        }
        const totalBytes = staged.inventory.reduce((sum, item) => sum + item.size, 0);
        if (totalBytes > opCtx.limits.maxTotalBytes) {
          throw serviceError(`Capture total bytes ${totalBytes} exceeds quota ${opCtx.limits.maxTotalBytes}`, 'QUOTA_EXCEEDED');
        }

        return { pointId, cutoffEpochMs, sourceCutoff, manifestSha256: staged.manifestSha256, inventory: staged.inventory };
      };

      const cutLimits = { maxDurationMs: opCtx.limits.maxDurationMs };
      const stagedResult = await withCoherentSourceCutImpl({ session, limits: cutLimits, signal: opCtx.signal }, stageUnderCut);
      return await storeAndVerifyCapturedPair({
        stagedResult, appRepo, mediaRepo, appStagingDir, mediaStagingDir, repos, opCtx, onProgress
      });
    } catch (err) {
      failed = true;
      primaryError = err;
      throw err;
    } finally {
      try {
        opCtx.cleanup();
      } catch (cleanErr) {
        if (!failed) throw cleanErr;
        throw cleanupFailure(primaryError, cleanErr, 'Capture');
      }
    }
  }

  async function previewRestore({
    point,
    destinationRoot,
    limits = {},
    signal,
    repos,
    overlapPaths = []
  } = {}) {
    const validatedPoint = validatePointIndexImpl(point);
    validateRepoConfig(repos);

    const derivedForbidden = deriveForbiddenPaths({
      repos,
      scratchDir: repos.scratchDir,
      additionalRoots: overlapPaths,
      fs: fsImpl
    });

    validateDestinationRootImpl(destinationRoot, { requireEmpty: true, fsImpl });

    for (const forbidden of derivedForbidden) {
      if (isPathOverlap(destinationRoot, forbidden)) {
        throw serviceError(`Destination root overlaps with forbidden path: ${forbidden}`, 'DESTINATION_OVERLAP_FORBIDDEN');
      }
    }

    const opCtx = createOperationContext({
      scratchParent: repos.scratchDir, prefix: 'preview', limits, signal, fs: fsImpl, clock: clockImpl
    });

    let primaryError = null;
    let failed = false;
    try {
      const { appRepo, mediaRepo } = resolveRepositories({ repos, scratchDir: opCtx.repoScratchDir });
      const prepared = await inspectAndExtractRepositories({ point: validatedPoint, appRepo, mediaRepo, opCtx });
      const { appInspection, mediaInspection, extractedAppDir, extractedMediaDir } = prepared;

      const protectedPaths = buildProtectedPaths(repos, opCtx, fsImpl);
      const previewOutcome = await runPreviewValidationImpl({
        point: validatedPoint,
        extractedAppDir,
        extractedMediaDir,
        destinationRoot,
        limits: opCtx.limits,
        protectedPaths,
        overlapPaths: derivedForbidden,
        fsImpl,
        Database: DatabaseImpl,
        check: opCtx.check,
        opCtx,
        operationContext: opCtx,
        appInspection,
        mediaInspection,
        effectiveUid: deps.effectiveUid
      });

      return previewOutcome;
    } catch (err) {
      failed = true;
      primaryError = err;
      throw err;
    } finally {
      try {
        opCtx.cleanup();
      } catch (cleanErr) {
        if (!failed) throw cleanErr;
        throw cleanupFailure(primaryError, cleanErr, 'Preview');
      }
    }
  }

  async function applyRestore({
    point,
    destinationRoot,
    confirmationHash,
    limits = {},
    signal,
    repos,
    overlapPaths = [],
    jobRoot,
    jobId
  } = {}) {
    const validatedPoint = validatePointIndexImpl(point);
    validateRepoConfig(repos);

    if (!confirmationHash || typeof confirmationHash !== 'string' || !confirmationHash.trim()) {
      throw serviceError('confirmationHash is required to apply restoration', 'CONFIRMATION_HASH_REQUIRED');
    }
    if (jobId !== undefined && (typeof jobId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(jobId))) {
      throw serviceError('Resume job ID must be a canonical UUIDv4', 'RESTORE_JOB_ID_INVALID');
    }

    const derivedForbidden = deriveForbiddenPaths({
      repos,
      scratchDir: repos.scratchDir,
      additionalRoots: overlapPaths,
      fs: fsImpl
    });

    validateDestinationRootImpl(destinationRoot, { requireEmpty: false, fsImpl });

    for (const forbidden of derivedForbidden) {
      if (isPathOverlap(destinationRoot, forbidden)) {
        throw serviceError(`Destination root overlaps with forbidden path: ${forbidden}`, 'DESTINATION_OVERLAP_FORBIDDEN');
      }
    }

    const opCtx = createOperationContext({
      scratchParent: repos.scratchDir, prefix: 'apply', limits, signal, fs: fsImpl, clock: clockImpl
    });

    let primaryError = null;
    let failed = false;
    try {
      const { appRepo, mediaRepo } = resolveRepositories({ repos, scratchDir: opCtx.repoScratchDir });
      const prepared = await inspectAndExtractRepositories({ point: validatedPoint, appRepo, mediaRepo, opCtx });
      const { appInspection, mediaInspection, extractedAppDir, extractedMediaDir } = prepared;

      const resolvedDest = fsImpl.realpathSync(pathImpl.resolve(destinationRoot));
      const defaultJobRoot = pathImpl.join(pathImpl.dirname(resolvedDest), '.gaia-restore-jobs');
      const targetJobRoot = jobRoot ? pathImpl.resolve(jobRoot) : defaultJobRoot;
      const canonicalJobRoot = targetJobRoot;

      const protectedPaths = buildProtectedPaths(repos, opCtx, fsImpl, [canonicalJobRoot]);
      const materializeResult = await materializeRestorationImpl({
        point: validatedPoint,
        confirmationHash,
        extractedAppDir,
        extractedMediaDir,
        destinationRoot,
        limits: opCtx.limits,
        protectedPaths,
        overlapPaths: derivedForbidden,
        fsImpl,
        Database: DatabaseImpl,
        check: opCtx.check,
        opCtx,
        operationContext: opCtx,
        jobRoot: canonicalJobRoot,
        jobId,
        appInspection,
        mediaInspection,
        createApplyContext: deps.createApplyContext,
        signal: opCtx.signal,
        effectiveUid: deps.effectiveUid
      });

      if (!materializeResult || typeof materializeResult !== 'object') {
        throw serviceError('Restore materializer did not return a valid result', 'RESTORE_RESULT_INVALID');
      }
      const { job, jobPath, paths } = materializeResult;

      if (!job || typeof jobPath !== 'string' || !pathImpl.isAbsolute(jobPath) || !paths || typeof paths !== 'object') {
        throw serviceError('Restore materializer did not return a complete job and explicit paths', 'RESTORE_RESULT_INVALID');
      }

      return { job, jobPath, paths };
    } catch (err) {
      failed = true;
      primaryError = err;
      throw err;
    } finally {
      try {
        opCtx.cleanup();
      } catch (cleanErr) {
        if (!failed) throw cleanErr;
        throw cleanupFailure(primaryError, cleanErr, 'Apply');
      }
    }
  }

  return {
    capture,
    previewRestore,
    applyRestore
  };
}

module.exports = {
  createBackupRecoveryService,
  serviceError,
  verifyExtractedDataset,
  normalizeInspection,
  buildProtectedPaths,
  assertInspectedPlannedQuotas,
  resolveStageDataset
};
