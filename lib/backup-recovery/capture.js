'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  createPayloadAdmitter,
  preflightAuthorityDatabase,
  stageAndMaterializeAppDataset,
  assembleRecoveryInventory,
  cleanupCaptureResources,
  finalizeCaptureError
} = require('./capture-phases');
const { parseExactRegistryBytes } = require('../json-number-exactness');
const { validateProfile, TERRARIUM_ID } = require('../resident-profile-schema');
const { operationalDataPathReason } = require('../source-ownership');
const { captureError, isUtcIsoInstant, isReferenceZone } = require('./capture-values');
const {
  normalizeRecoveryLimits,
  createTemporaryBudget,
  assertSafeContainedPath,
  copyBoundedFile,
  readBoundedFile,
  MAX_FILE_BYTES
} = require('./resources');

const HARD_MAX_FILE_BYTES = MAX_FILE_BYTES;

const FORBIDDEN_SECRET_EXTENSIONS = new Set([
  '.key',
  '.pem',
  '.secret',
  '.env',
  '.part',
  '.tmp',
  '.lock',
  '.mutation-lock'
]);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function copyAndPreserveMtime({ sourceRoot, sourcePath, destinationRoot, destinationPath, maxBytes, check, fsImpl }) {
  check();
  const sourceFullPath = assertSafeContainedPath(sourceRoot, sourcePath);
  const srcStat = fsImpl.lstatSync(sourceFullPath);

  const meta = copyBoundedFile({
    sourceRoot,
    sourcePath,
    destinationRoot,
    destinationPath,
    maxBytes,
    check,
    fs: fsImpl
  });

  return {
    size: meta.size,
    sha256: meta.sha256,
    mtime: srcStat.mtime.toISOString()
  };
}

function validateSourceRoots(sourcePaths, fsImpl = fs) {
  if (!sourcePaths || typeof sourcePaths !== 'object') {
    throw captureError('Source paths object is required', 'SOURCE_PATHS_INVALID');
  }
  for (const root of ['N', 'R', 'T', 'A']) {
    if (!sourcePaths[root] || typeof sourcePaths[root] !== 'string') {
      throw captureError(`Source root '${root}' is missing`, 'SOURCE_ROOT_MISSING');
    }
    let stat;
    try { stat = fsImpl.lstatSync(sourcePaths[root]); } catch (_) {
      throw captureError(`Source root '${root}' does not exist: ${sourcePaths[root]}`, 'SOURCE_ROOT_INVALID');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw captureError(`Source root '${root}' must be a non-symlink directory: ${sourcePaths[root]}`, 'SOURCE_ROOT_INVALID');
    }
  }

  const registryFile = assertSafeContainedPath(sourcePaths.N, 'terrariums.json');
  let regStat;
  try { regStat = fsImpl.lstatSync(registryFile); } catch (_) {
    throw captureError(`Registry file terrariums.json missing in root N: ${registryFile}`, 'REGISTRY_MISSING');
  }
  if (regStat.isSymbolicLink() || !regStat.isFile()) {
    throw captureError('Registry file terrariums.json must be a regular file and not a symlink', 'REGISTRY_INVALID');
  }
  if (regStat.nlink !== 1) {
    throw captureError('Registry file terrariums.json must not have hardlinks', 'REGISTRY_INVALID');
  }

  const registryBytes = readBoundedFile({ root: sourcePaths.N, relativePath: 'terrariums.json', maxBytes: HARD_MAX_FILE_BYTES, fs: fsImpl });
  let parsedExact;
  try {
    parsedExact = parseExactRegistryBytes(registryBytes);
  } catch (err) {
    if (err && err.code === 'REGISTRY_NUMBER_NOT_REPRESENTABLE') {
      throw captureError('A registry number cannot be restored without changing its value.', 'REGISTRY_NUMBER_NOT_REPRESENTABLE', { pointer: err.pointer });
    }
    throw captureError(`Registry file terrariums.json is not valid JSON: ${err.message}`, 'REGISTRY_INVALID');
  }

  const registry = parsedExact;
  if (!registry || !Array.isArray(registry.terrariums) || registry.terrariums.length === 0) {
    throw captureError('Registry must contain a non-empty terrariums array', 'REGISTRY_INVALID');
  }

  // Validate all IDs with canonical TERRARIUM_ID before any filesystem traversal
  const seenIds = new Set();
  for (const t of registry.terrariums) {
    if (!t || typeof t.id !== 'string' || !t.id.trim() || !TERRARIUM_ID.test(t.id) || t.id.length > 64) {
      throw captureError(`Registry contains invalid terrarium entry: ${t?.id}`, 'REGISTRY_INVALID');
    }
    if (seenIds.has(t.id)) throw captureError(`Duplicate terrarium id in registry: ${t.id}`, 'REGISTRY_INVALID');
    seenIds.add(t.id);
  }

  if (registry.default_terrarium !== undefined && registry.default_terrarium !== null) {
    if (typeof registry.default_terrarium !== 'string' || !seenIds.has(registry.default_terrarium)) {
      throw captureError(`Default terrarium '${registry.default_terrarium}' is not in registry terrariums`, 'REGISTRY_INVALID');
    }
  }

  for (const t of registry.terrariums) {
    if (isReferenceZone(t)) continue;

    const baselineFile = path.join(sourcePaths.N, t.id, 'enclosure_baseline.json');
    let bStat;
    try { bStat = fsImpl.lstatSync(baselineFile); } catch (_) {
      throw captureError(`Baseline file missing for terrarium ${t.id}: ${baselineFile}`, 'BASELINE_MISSING');
    }
    if (bStat.isSymbolicLink() || !bStat.isFile()) {
      throw captureError(`Baseline file invalid for terrarium ${t.id}: ${baselineFile}`, 'BASELINE_INVALID');
    }
    if (bStat.nlink !== 1) {
      throw captureError(`Baseline file must not have hardlinks for terrarium ${t.id}`, 'BASELINE_INVALID');
    }

    const journalDir = path.join(sourcePaths.N, t.id, 'enclosure_baseline.json.lifecycle-journals');
    if (fsImpl.existsSync(journalDir)) {
      const pendingJournals = fsImpl.readdirSync(journalDir).filter(f => !f.startsWith('.') && f.endsWith('.json'));
      if (pendingJournals.length > 0) {
        throw captureError(`Pending lifecycle journals detected for terrarium ${t.id}: cannot capture uncommitted state`, 'DOMAIN_PENDING_STATE');
      }
    }

    const repairDir = path.join(sourcePaths.N, t.id, 'enclosure_baseline.json.restore-repair-journals');
    if (fsImpl.existsSync(repairDir)) {
      const repairFiles = fsImpl.readdirSync(repairDir).filter(f => !f.startsWith('.') && f.endsWith('.json'));
      for (const rf of repairFiles) {
        let rDoc;
        try {
          rDoc = JSON.parse(readBoundedFile({ root: repairDir, relativePath: rf, maxBytes: HARD_MAX_FILE_BYTES, fs: fsImpl }).toString('utf8'));
        } catch (_) {
          throw captureError(`Unfinalized restore repair journal detected for terrarium ${t.id}`, 'DOMAIN_PENDING_STATE');
        }
        if (!rDoc.publication_completed) {
          throw captureError(`Unfinalized restore repair journal detected for terrarium ${t.id}`, 'DOMAIN_PENDING_STATE');
        }
      }
    }
  }

  return registry;
}

function stageResidentProfiles({ rootR, registry, notesDir, appStagingDir, fsImpl, check, maxFileBytes, admitFile }) {
  check();
  const profileInventory = [];
  const registeredIds = new Set(registry.terrariums.map(t => t.id));

  const baselineResidentMap = new Map();
  for (const t of registry.terrariums) {
    if (isReferenceZone(t)) continue;
    const bPath = path.join(notesDir, t.id, 'enclosure_baseline.json');
    if (!fsImpl.existsSync(bPath)) continue;
    const bContent = JSON.parse(readBoundedFile({ root: notesDir, relativePath: `${t.id}/enclosure_baseline.json`, maxBytes: maxFileBytes, check, fs: fsImpl }).toString('utf8'));
    const residentSet = new Set();
    if (Array.isArray(bContent.residents)) {
      for (const r of bContent.residents) {
        if (r && r.id) residentSet.add(r.id);
      }
    }
    if (Array.isArray(bContent.periods)) {
      for (const p of bContent.periods) {
        if (p && p.resident_id) residentSet.add(p.resident_id);
      }
    }
    baselineResidentMap.set(t.id, residentSet);
  }

  if (!fsImpl.existsSync(rootR)) return profileInventory;
  const rStat = fsImpl.lstatSync(rootR);
  if (rStat.isSymbolicLink() || !rStat.isDirectory()) {
    throw captureError(`Root R must be a directory: ${rootR}`, 'SOURCE_ROOT_INVALID');
  }

  const rEntries = fsImpl.readdirSync(rootR, { withFileTypes: true });
  for (const rEnt of rEntries) {
    if (rEnt.name.startsWith('.')) continue;
    const tPath = path.join(rootR, rEnt.name);

    if (!rEnt.isDirectory()) {
      throw captureError(`Unexpected loose file in root R: ${tPath}`, 'PROFILE_INVALID');
    }

    const tid = rEnt.name;
    if (!registeredIds.has(tid)) {
      throw captureError(`Resident profile terrarium '${tid}' is not enrolled in registry`, 'PROFILE_TERRARIUM_MISMATCH');
    }

    const validResidents = baselineResidentMap.get(tid);
    const pEntries = fsImpl.readdirSync(tPath, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const pEnt of pEntries) {
      if (pEnt.name.startsWith('.')) continue;
      const srcPath = path.join(tPath, pEnt.name);
      const pStat = fsImpl.lstatSync(srcPath);

      if (pStat.isSymbolicLink()) throw captureError(`Symbolic link forbidden in resident profiles: ${srcPath}`, 'SYMLINK_FORBIDDEN');
      if (!pStat.isFile() || !pEnt.name.endsWith('.json')) throw captureError(`Unexpected profile file type or name: ${srcPath}`, 'PROFILE_INVALID');
      if (pStat.nlink !== 1) throw captureError(`Hardlink forbidden in resident profiles: ${srcPath}`, 'HARDLINK_FORBIDDEN');
      if (pStat.size > maxFileBytes || pStat.size > 1024 * 1024) throw captureError(`Profile file exceeds size limit: ${srcPath}`, 'QUOTA_EXCEEDED');

      const residentId = pEnt.name.slice(0, -5);
      if (!validResidents || !validResidents.has(residentId)) {
        throw captureError(`Resident profile '${residentId}' in terrarium '${tid}' is not registered in baseline`, 'PROFILE_RESIDENT_MISMATCH');
      }

      admitFile({ size: pStat.size, path: `resident-profile-authority/${tid}/${pEnt.name}` });

      let content;
      try {
          content = JSON.parse(readBoundedFile({ root: rootR, relativePath: `${tid}/${pEnt.name}`, maxBytes: maxFileBytes, check, fs: fsImpl }).toString('utf8'));
      } catch (_err) {
        throw captureError(`Resident profile is not valid JSON: ${srcPath}`, 'PROFILE_INVALID');
      }

      if (content.terrarium_id !== tid) throw captureError(`Profile terrarium_id '${content.terrarium_id}' does not match folder '${tid}'`, 'PROFILE_TERRARIUM_MISMATCH');
      if (content.resident_id !== residentId) throw captureError(`Profile resident_id '${content.resident_id}' does not match file '${residentId}'`, 'PROFILE_RESIDENT_MISMATCH');

      const validation = validateProfile(content, { terrariumId: tid, residentId });
      if (!validation || !validation.valid) throw captureError(`Resident profile failed validation (${validation?.error}): ${srcPath}`, 'PROFILE_VALIDATION_FAILED');

      const relPath = `resident-profile-authority/${tid}/${pEnt.name}`;
      const meta = copyAndPreserveMtime({
        sourceRoot: rootR,
        sourcePath: path.join(tid, pEnt.name),
        destinationRoot: appStagingDir,
        destinationPath: relPath,
        maxBytes: maxFileBytes,
        check,
        fsImpl
      });

      profileInventory.push({
        relativePath: relPath,
        repo: 'app',
        category: 'resident_profiles',
        size: meta.size,
        sha256: meta.sha256,
        mtime: meta.mtime
      });
    }
  }

  check();
  return profileInventory;
}

async function stageKeeperContinuity({ notesDir, sourceCutoff, appStagingDir, createKeeperContinuityService, fsImpl, check, maxFileBytes, admitFile }) {
  check();

  const reservationsPath = path.join(notesDir, 'keeper-continuity', 'reservations.json');
  if (fsImpl.existsSync(reservationsPath)) {
    const rStat = fsImpl.lstatSync(reservationsPath);
    if (rStat.isSymbolicLink() || !rStat.isFile()) {
      throw captureError('Keeper continuity reservations file is invalid', 'CONTINUITY_INVALID');
    }
    let resDoc;
    try {
      resDoc = JSON.parse(fsImpl.readFileSync(reservationsPath, 'utf8'));
    } catch (_err) {
      throw captureError('Keeper continuity reservations file is invalid JSON', 'CONTINUITY_INVALID');
    }
    if (!resDoc || resDoc.format !== 'terrarium-tracker-keeper-continuity-reservations' || resDoc.version !== 1 || !Array.isArray(resDoc.reservations)) {
      throw captureError('Keeper continuity reservations document is invalid', 'CONTINUITY_INVALID');
    }
    if (resDoc.reservations.length > 0) {
      throw captureError('Pending keeper continuity reservations detected: cannot capture uncommitted state', 'DOMAIN_PENDING_STATE');
    }
  }

  if (!createKeeperContinuityService || typeof createKeeperContinuityService !== 'function') {
    throw captureError('createKeeperContinuityService factory is required', 'CONTINUITY_SERVICE_REQUIRED');
  }

  const continuityService = createKeeperContinuityService({ notesDir, fs: fsImpl });
  if (!continuityService || typeof continuityService.exportSnapshot !== 'function') {
    throw captureError('Keeper continuity service must provide exportSnapshot', 'CONTINUITY_SERVICE_REQUIRED');
  }

  let wireDocText;
  try {
    wireDocText = await continuityService.exportSnapshot(sourceCutoff);
  } catch (err) {
    throw captureError(`Keeper continuity export failed: ${err.message}`, 'CONTINUITY_EXPORT_FAILED');
  }

  const wireBuf = Buffer.from(wireDocText, 'utf8');
  if (wireBuf.length > maxFileBytes) {
    throw captureError(`Keeper continuity wire document exceeds per-file limit of ${maxFileBytes} bytes`, 'QUOTA_EXCEEDED');
  }

  admitFile({ size: wireBuf.length, path: 'keeper-continuity/events.json' });

  const outRel = 'keeper-continuity/events.json';
  const dstPath = path.join(appStagingDir, outRel);
  fsImpl.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
  fsImpl.writeFileSync(dstPath, wireBuf, { mode: 0o600 });
  const hash = sha256Hex(wireBuf);

  check();

  return [{
    relativePath: outRel,
    repo: 'app',
    category: 'keeper_continuity',
    size: wireBuf.length,
    sha256: hash,
    mtime: sourceCutoff
  }];
}

function stageRawMedia({ rootT, registry, mediaStagingDir, fsImpl, check, maxFileBytes, admitFile }) {
  check();
  const mediaInventory = [];
  if (!fsImpl.existsSync(rootT)) return mediaInventory;

  const tStat = fsImpl.lstatSync(rootT);
  if (tStat.isSymbolicLink() || !tStat.isDirectory()) {
    throw captureError(`Root T must be a directory: ${rootT}`, 'SOURCE_ROOT_INVALID');
  }

  function walkMedia(currentDir, relDir) {
    check();
    const entries = fsImpl.readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const srcPath = path.join(currentDir, ent.name);
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;

      if (ent.isDirectory()) {
        const opReason = operationalDataPathReason(relPath);
        if (opReason) continue;
        walkMedia(srcPath, relPath);
      } else {
        const ext = path.extname(ent.name).toLowerCase();
        if (FORBIDDEN_SECRET_EXTENSIONS.has(ext) || /(?:^|\/)(?:id_rsa|id_ed25519|private\.pem|\.env|.*\.secret|.*\.key)$/i.test(ent.name)) {
          throw captureError(`Secret or operational extension forbidden in media root: ${relPath}`, 'MEDIA_SECRET_EXCLUDED');
        }

        const mStat = fsImpl.lstatSync(srcPath);
        if (mStat.isSymbolicLink()) throw captureError(`Symbolic link forbidden in media: ${srcPath}`, 'SYMLINK_FORBIDDEN');
        if (!mStat.isFile()) throw captureError(`Expected regular file in media: ${srcPath}`, 'INVALID_FILE');
        if (mStat.nlink !== 1) throw captureError(`Hardlink forbidden in media: ${srcPath}`, 'HARDLINK_FORBIDDEN');
        if (mStat.size > maxFileBytes) throw captureError(`Media file ${relPath} exceeds per-file quota`, 'QUOTA_EXCEEDED');
        if (ext !== '.jpg' && ext !== '.jpeg' && ext !== '.mp4') {
          throw captureError(`Unsupported media file format: ${relPath}`, 'MEDIA_FORMAT_UNSUPPORTED');
        }

        if (ext === '.jpg' || ext === '.jpeg') {
          const head = Buffer.alloc(3);
          const fd = fsImpl.openSync(srcPath, 'r');
          try {
            fsImpl.readSync(fd, head, 0, 3, 0);
          } finally {
            fsImpl.closeSync(fd);
          }
          if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
            throw captureError(`File ${relPath} does not have valid JPEG magic bytes`, 'MEDIA_FORMAT_INVALID');
          }
        }

        const outRel = `timelapse/${relPath}`;
        admitFile({ size: mStat.size, path: outRel });

        const meta = copyAndPreserveMtime({
          sourceRoot: rootT,
          sourcePath: relPath,
          destinationRoot: mediaStagingDir,
          destinationPath: outRel,
          maxBytes: maxFileBytes,
          check,
          fsImpl
        });

        mediaInventory.push({
          relativePath: outRel,
          repo: 'media',
          category: 'timelapse',
          size: meta.size,
          sha256: meta.sha256,
          mtime: meta.mtime
        });
      }
    }
  }

  walkMedia(rootT, '');
  check();
  return mediaInventory;
}

async function stageAuxiliaryRoots({
  sourcePaths,
  registry,
  appStagingDir,
  mediaStagingDir,
  createKeeperContinuityService,
  fsImpl,
  check,
  maxFileBytes,
  admitFile,
  sourceCutoff,
  onProgress
}) {
  onProgress({ phase: 'staging-resident-profiles' });
  const profileInventory = stageResidentProfiles({
    rootR: sourcePaths.R,
    registry,
    notesDir: sourcePaths.N,
    appStagingDir,
    fsImpl,
    check,
    maxFileBytes,
    admitFile
  });
  check();

  onProgress({ phase: 'staging-keeper-continuity' });
  const continuityInventory = await stageKeeperContinuity({
    notesDir: sourcePaths.N,
    sourceCutoff,
    appStagingDir,
    createKeeperContinuityService,
    fsImpl,
    check,
    maxFileBytes,
    admitFile
  });
  check();

  onProgress({ phase: 'staging-raw-media' });
  const mediaInventory = stageRawMedia({
    rootT: sourcePaths.T,
    registry,
    mediaStagingDir,
    fsImpl,
    check,
    maxFileBytes,
    admitFile
  });
  check();

  return { profileInventory, continuityInventory, mediaInventory };
}

async function stageApplicationRecoveryDataset({
  sourcePaths,
  sourceCutoff,
  appStagingDir,
  mediaStagingDir,
  scratchDir,
  Database,
  fs: fsImpl = fs,
  createSensorAuthorityService,
  createKeeperContinuityService,
  limits = {},
  signal,
  check,
  reserveTempBytes,
  onProgress = () => {},
  ports = {}
}) {
  if (typeof check !== 'function') throw captureError('Operation check callback is required', 'CHECK_CALLBACK_REQUIRED');
  check();
  if (signal?.aborted) throw captureError('Operation aborted', 'ABORT_ERR');
  if (!isUtcIsoInstant(sourceCutoff)) throw captureError(`sourceCutoff must be a canonical UTC ISO instant: ${sourceCutoff}`, 'SOURCE_CUTOFF_INVALID');
  if (!appStagingDir || !mediaStagingDir || !scratchDir) throw captureError('appStagingDir, mediaStagingDir, and scratchDir are required', 'STAGING_DIRS_REQUIRED');
  if (!Database || typeof Database !== 'function') throw captureError('Database constructor is required', 'DATABASE_REQUIRED');
  if (!createSensorAuthorityService || typeof createSensorAuthorityService !== 'function') throw captureError('createSensorAuthorityService factory is required', 'SENSOR_SERVICE_REQUIRED');

  const normalizedLimits = normalizeRecoveryLimits(limits);
  const { maxFileBytes, maxTotalBytes, maxPrivateSnapshotBytes } = normalizedLimits;
  const reserve = reserveTempBytes || createTemporaryBudget(normalizedLimits.maxScratchBytes, check).reserve;
  const admitFile = createPayloadAdmitter({ limits: normalizedLimits, reserve });

  onProgress({ phase: 'validating-source-roots' });
  const registry = validateSourceRoots(sourcePaths, fsImpl);
  check();

  onProgress({ phase: 'creating-private-authority-snapshot' });
  const { dbPath, actualPageSize, initialSnapshotBytes } = preflightAuthorityDatabase({
    sourcePaths, Database, maxPrivateSnapshotBytes, fsImpl, check
  });

  const ctx = {
    privateSnapshot: null,
    privateSensorService: null,
    dataset: null,
    releaseInitial: null,
    releaseDataset: null,
    cleanupErrors: []
  };
  let didThrow = false;
  let primaryError = null;

  try {
    const stagedResult = await stageAndMaterializeAppDataset({
      ctx,
      dbPath,
      actualPageSize,
      initialSnapshotBytes,
      scratchDir,
      sourcePaths,
      registry,
      sourceCutoff,
      ports,
      Database,
      fsImpl,
      check,
      reserve,
      maxFileBytes,
      maxTotalBytes,
      maxPrivateSnapshotBytes,
      createSensorAuthorityService,
      appStagingDir,
      admitFile,
      copyAndPreserveMtime,
      onProgress
    });

    const aux = await stageAuxiliaryRoots({
      sourcePaths,
      registry,
      appStagingDir,
      mediaStagingDir,
      createKeeperContinuityService,
      fsImpl,
      check,
      maxFileBytes,
      admitFile,
      sourceCutoff,
      onProgress
    });

    return assembleRecoveryInventory({
      manifestSize: stagedResult.manifestSize,
      manifestSha256: stagedResult.manifestSha256,
      sourceCutoff,
      notesAndAuthInventory: stagedResult.notesAndAuthInventory,
      profileInventory: aux.profileInventory,
      continuityInventory: aux.continuityInventory,
      mediaInventory: aux.mediaInventory,
      registry,
      portableManifest: stagedResult.portableManifest,
      authorityManifestSha256: stagedResult.authorityManifestSha256
    });
  } catch (err) {
    didThrow = true;
    primaryError = err;
  } finally {
    await cleanupCaptureResources(ctx);
    if (didThrow) {
      finalizeCaptureError(primaryError, ctx.cleanupErrors);
    }
  }
}

module.exports = {
  captureError,
  isUtcIsoInstant,
  isReferenceZone,
  normalizeRecoveryLimits,
  copyAndPreserveMtime,
  validateSourceRoots,
  stageResidentProfiles,
  stageKeeperContinuity,
  stageRawMedia,
  stageApplicationRecoveryDataset
};
