'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runInstrumentedProcess } = require('./meter');
const { sanitizeEnv, createSafetyError, normalizePath } = require('../bw-c20-synthetic-evaluation/safety');
const { lstatOptional, rejectLinks, ownedRoot, regularFile } = require('./integrity');
const { assertSafeHex, assertSafeRelativePath } = require('./fragments');

function discoverRestoredContainer(baseDir, requiredSubdir) {
  if (!baseDir || !fs.existsSync(baseDir)) {
    throw createSafetyError('RESTORE_ROOT_INVALID', 'Restored base directory does not exist');
  }
  rejectLinks(baseDir);
  const stat = fs.lstatSync(baseDir);
  if (!stat.isDirectory() || stat.uid !== process.getuid()) {
    throw createSafetyError('RESTORE_ROOT_INVALID', 'Restored root must be caller-owned directory');
  }

  if (requiredSubdir) {
    if (fs.existsSync(path.join(baseDir, requiredSubdir))) {
      return baseDir;
    }

    const candidates = [];
    function search(dir, depth) {
      if (depth > 8) return;
      const entries = fs.readdirSync(dir);
      for (const entry of entries) {
        if (entry.startsWith('.')) continue;
        const full = path.join(dir, entry);
        const s = lstatOptional(full);
        if (s && s.isDirectory() && !s.isSymbolicLink() && s.uid === process.getuid()) {
          if (fs.existsSync(path.join(full, requiredSubdir))) {
            candidates.push(full);
          } else {
            search(full, depth + 1);
          }
        }
      }
    }

    search(baseDir, 1);

    if (candidates.length === 1) {
      return candidates[0];
    }
    if (candidates.length > 1) {
      throw createSafetyError('CONTAINER_DISCOVERY_AMBIGUOUS', 'Multiple container directories found');
    }
    throw createSafetyError('CONTAINER_DISCOVERY_FAILED', `Required subdirectory ${requiredSubdir} not found`);
  }

  return baseDir;
}

function copyObjectSafe(srcPath, destPath, expectedHash = null) {
  regularFile(srcPath);
  if (fs.existsSync(destPath)) {
    throw createSafetyError('OBJECT_OVERWRITE_FORBIDDEN', 'Target object already exists');
  }
  const data = fs.readFileSync(srcPath);
  const actualHash = crypto.createHash('sha256').update(data).digest('hex');
  if (expectedHash && actualHash !== expectedHash) {
    throw createSafetyError('HASH_VERIFICATION_FAILED', 'Object checksum verification failed');
  }
  fs.writeFileSync(destPath, data, { mode: 0o600 });
  const readBack = fs.readFileSync(destPath);
  const readBackHash = crypto.createHash('sha256').update(readBack).digest('hex');
  if (readBackHash !== actualHash) {
    throw createSafetyError('WRITE_VERIFICATION_FAILED', 'Readback hash verification failed');
  }
  return { bytesWritten: data.length, hash: actualHash };
}

function updatePhysicalEngineViews({
  archiveDir,
  appViewDir,
  mediaViewDir,
  point,
  pointId,
  mediaFiles = []
}) {
  assertSafeHex(pointId, 'pointId');
  ownedRoot(appViewDir, { create: true });
  ownedRoot(mediaViewDir, { create: true });

  const appPointsDir = path.join(appViewDir, 'points');
  const appFragsDir = path.join(appViewDir, 'fragments');
  fs.mkdirSync(appPointsDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(appFragsDir, { mode: 0o700, recursive: true });

  let appObjectsAdded = 0;
  let mediaObjectsAdded = 0;
  let bytesWritten = 0;
  let appFragmentsAdded = 0;
  let mediaFilesAdded = 0;
  let metadataFilesUpdated = 0;

  // 1. Copy point descriptor and admission index to app view
  const pointSrc = path.join(archiveDir, 'points', `${pointId}.json`);
  const pointDest = path.join(appPointsDir, `${pointId}.json`);
  if (!fs.existsSync(pointDest)) {
    regularFile(pointSrc);
    const pointBuf = fs.readFileSync(pointSrc);
    fs.writeFileSync(pointDest, pointBuf, { mode: 0o600 });
    const check = fs.readFileSync(pointDest);
    if (!check.equals(pointBuf)) {
      throw createSafetyError('WRITE_VERIFICATION_FAILED', 'Failed to verify point write');
    }
    appObjectsAdded++;
    metadataFilesUpdated++;
    bytesWritten += pointBuf.length;
  }

  const indexSrc = path.join(archiveDir, 'points', 'admission-index.json');
  const indexDest = path.join(appPointsDir, 'admission-index.json');
  if (fs.existsSync(indexSrc)) {
    regularFile(indexSrc);
    const indexBuf = fs.readFileSync(indexSrc);
    let needWrite = true;
    if (fs.existsSync(indexDest)) {
      const cur = fs.readFileSync(indexDest);
      if (cur.equals(indexBuf)) needWrite = false;
    }
    if (needWrite) {
      fs.writeFileSync(indexDest, indexBuf, { mode: 0o600 });
      const check = fs.readFileSync(indexDest);
      if (!check.equals(indexBuf)) {
        throw createSafetyError('WRITE_VERIFICATION_FAILED', 'Failed to verify admission index write');
      }
      bytesWritten += indexBuf.length;
      metadataFilesUpdated++;
    }
  }

  // 2. Identify media fragment hashes
  const mediaHashes = new Set();
  if (point.baseMedia) {
    for (const info of Object.values(point.baseMedia)) {
      if (info && info.hash) {
        assertSafeHex(info.hash, 'mediaHash');
        mediaHashes.add(info.hash);
      }
    }
  }
  if (Array.isArray(point.mediaPatches)) {
    for (const patch of point.mediaPatches) {
      if (patch && patch.hash) {
        assertSafeHex(patch.hash, 'mediaHash');
        mediaHashes.add(patch.hash);
      }
    }
  }

  // 3. Copy non-media fragments to app view
  const fragmentsSrcDir = path.join(archiveDir, 'fragments');
  const fragmentsToCopy = point.newFragments || [];
  for (const hash of fragmentsToCopy) {
    assertSafeHex(hash, 'fragmentHash');
    if (!mediaHashes.has(hash)) {
      const srcFile = path.join(fragmentsSrcDir, `${hash}.fragment`);
      const destFile = path.join(appFragsDir, `${hash}.fragment`);
      if (fs.existsSync(srcFile) && !fs.existsSync(destFile)) {
        regularFile(srcFile);
        const fragBuf = fs.readFileSync(srcFile);
        const actualHash = crypto.createHash('sha256').update(fragBuf).digest('hex');
        if (actualHash !== hash) {
          throw createSafetyError('HASH_VERIFICATION_FAILED', 'Fragment hash mismatch');
        }
        fs.writeFileSync(destFile, fragBuf, { mode: 0o600 });
        const check = fs.readFileSync(destFile);
        if (!check.equals(fragBuf)) {
          throw createSafetyError('WRITE_VERIFICATION_FAILED', 'Fragment write verification failed');
        }
        appObjectsAdded++;
        appFragmentsAdded++;
        bytesWritten += fragBuf.length;
      }
    }
  }

  // 4. Copy raw media files to media view (binary ONLY in mediaView)
  if (Array.isArray(mediaFiles)) {
    const normMediaView = normalizePath(path.resolve(mediaViewDir));
    for (const m of mediaFiles) {
      assertSafeRelativePath(m.relativePath);
      const safeRel = m.relativePath.replace(/^media\//, '');
      assertSafeRelativePath(safeRel);
      const destPath = path.join(mediaViewDir, safeRel);
      const normDest = normalizePath(path.resolve(destPath));
      if (!normDest.startsWith(`${normMediaView}/`)) {
        throw createSafetyError('PATH_ESCAPE', 'Media path escapes mediaViewDir');
      }

      if (!fs.existsSync(destPath)) {
        regularFile(m.sourcePath);
        fs.mkdirSync(path.dirname(destPath), { mode: 0o700, recursive: true });
        const mediaBuf = fs.readFileSync(m.sourcePath);
        fs.writeFileSync(destPath, mediaBuf, { mode: m.mode || 0o600 });
        const check = fs.readFileSync(destPath);
        if (!check.equals(mediaBuf)) {
          throw createSafetyError('WRITE_VERIFICATION_FAILED', 'Media write verification failed');
        }
        if (m.mtime) {
          const timestamp = m.mtime instanceof Date ? m.mtime : new Date(m.mtime);
          if (!Number.isFinite(timestamp.getTime())) throw createSafetyError('MEDIA_TIME_INVALID', 'Invalid media timestamp');
          fs.utimesSync(destPath, timestamp, timestamp);
        }
        mediaObjectsAdded++;
        mediaFilesAdded++;
        bytesWritten += mediaBuf.length;
      }
    }
  }

  return {
    appObjectsAdded,
    mediaObjectsAdded,
    bytesWritten,
    appFragmentsAdded,
    mediaFilesAdded,
    metadataFilesUpdated
  };
}

async function resolveResticNativeId(engineCtx, repo, snapshotTag, modality = 'app', timeoutMs = 10000) {
  const env = engineCtx.getEnv(modality);
  const res = await engineCtx.commandRunner({
    command: engineCtx.binPath,
    args: ['snapshots', '--json', '--repo', repo, '--tag', snapshotTag],
    env,
    timeoutMs: timeoutMs || 10000
  });

  if (res.code !== 0 || res.signal !== null || res.truncated) {
    throw createSafetyError('RESTIC_LIST_FAILED', 'Failed to query restic snapshots');
  }

  let list;
  try {
    list = JSON.parse(res.stdout);
  } catch (_) {
    throw createSafetyError('RESTIC_LIST_FAILED', 'Failed to parse restic snapshots JSON');
  }

  if (!Array.isArray(list)) {
    throw createSafetyError('RESTIC_LIST_FAILED', 'Restic snapshots response is not an array');
  }

  const matches = list.filter(snap => {
    if (!snap || typeof snap !== 'object') return false;
    if (Array.isArray(snap.tags)) return snap.tags.includes(snapshotTag);
    return true;
  });

  if (matches.length === 0) {
    throw createSafetyError('RESTIC_SNAPSHOT_MISSING', `Snapshot tag not found: ${snapshotTag}`);
  }

  if (matches.length > 1) {
    throw createSafetyError('RESTIC_SNAPSHOT_AMBIGUOUS', `Ambiguous snapshot tag: found ${matches.length} matching snapshots`);
  }

  const snap = matches[0];
  const id = snap && typeof snap.id === 'string' ? snap.id : null;
  if (!id || !/^[0-9a-f]{64}$/.test(id)) {
    throw createSafetyError('RESTIC_ID_INVALID', 'Invalid snapshot ID: must be 64-character lowercase hex');
  }

  return id;
}

async function resolveBorgNativeId(engineCtx, repo, snapshotTag, modality = 'app', timeoutMs = 10000) {
  const env = engineCtx.getEnv(modality);
  const res = await engineCtx.commandRunner({
    command: engineCtx.binPath,
    args: ['list', '--json', repo],
    env,
    timeoutMs: timeoutMs || 10000
  });

  if (res.code !== 0 || res.signal !== null || res.truncated) {
    throw createSafetyError('BORG_LIST_FAILED', 'Failed to query borg archives');
  }

  let data;
  try {
    data = JSON.parse(res.stdout);
  } catch (_) {
    throw createSafetyError('BORG_LIST_FAILED', 'Failed to parse borg archives JSON');
  }

  const archives = Array.isArray(data?.archives) ? data.archives : [];
  const matches = archives.filter(a => a && typeof a === 'object' && a.name === snapshotTag);

  if (matches.length === 0) {
    throw createSafetyError('BORG_ARCHIVE_MISSING', `Archive tag not found: ${snapshotTag}`);
  }

  if (matches.length > 1) {
    throw createSafetyError('BORG_ARCHIVE_AMBIGUOUS', `Ambiguous archive name: found ${matches.length} matching archives`);
  }

  const found = matches[0];
  const id = found && typeof found.id === 'string' ? found.id : null;
  if (!id || !/^[0-9a-f]{64}$/.test(id)) {
    throw createSafetyError('BORG_ID_INVALID', 'Invalid archive ID: must be 64-character lowercase hex');
  }

  return id;
}

async function backupEnginePoint({
  engineCtx,
  modality = 'app',
  viewDir,
  snapshotTag,
  scratchDir,
  timeoutMs = 60000,
  traceMode = 'default',
  executor = runInstrumentedProcess
}) {
  const repo = modality === 'app' ? engineCtx.appRepo : engineCtx.mediaRepo;
  const env = engineCtx.getEnv(modality);

  let args = [];
  if (engineCtx.engineName === 'restic') {
    args = ['backup', '--json', '--tag', snapshotTag, '--repo', repo, '.'];
  } else if (engineCtx.engineName === 'borg') {
    args = ['create', '--json', '--files-cache=ctime,size,inode', `${repo}::${snapshotTag}`, '.'];
  }

  const backupResult = await executor({
    command: engineCtx.binPath,
    args,
    cwd: viewDir,
    env,
    scratchDir,
    sourceBoundary: viewDir,
    stagingBoundary: repo,
    timeoutMs,
    traceMode
  });

  if (
    backupResult.execResult.code !== 0 ||
    backupResult.execResult.signal !== null ||
    backupResult.execResult.truncated
  ) {
    throw createSafetyError('ENGINE_BACKUP_FAILED', `Backup of ${modality} (${snapshotTag}) failed`);
  }

  let nativeId = null;
  if (engineCtx.engineName === 'restic') {
    nativeId = await resolveResticNativeId(engineCtx, repo, snapshotTag, modality, timeoutMs);
  } else if (engineCtx.engineName === 'borg') {
    nativeId = await resolveBorgNativeId(engineCtx, repo, snapshotTag, modality, timeoutMs);
  }

  return {
    backupResult,
    nativeId,
    snapshotTag
  };
}

async function restoreEnginePoint({
  engineCtx,
  modality = 'app',
  nativeId,
  snapshotTag,
  targetDir,
  scratchDir,
  sourceBoundary,
  timeoutMs = 60000,
  traceMode = 'default',
  executor = runInstrumentedProcess
}) {
  fs.mkdirSync(targetDir, { mode: 0o700, recursive: true });
  const repo = modality === 'app' ? engineCtx.appRepo : engineCtx.mediaRepo;

  const cleanHome = path.join(scratchDir, `clean-home-${modality}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(cleanHome, { mode: 0o700, recursive: true });

  const envOverrides = {
    HOME: cleanHome,
    TMPDIR: cleanHome,
    RESTIC_CACHE_DIR: cleanHome,
    BORG_CACHE_DIR: cleanHome
  };

  if (engineCtx.engineName === 'borg') {
    const cleanKeysDir = path.join(cleanHome, 'clean-keys');
    fs.mkdirSync(cleanKeysDir, { mode: 0o700, recursive: true });
    envOverrides.BORG_KEYS_DIR = cleanKeysDir;
    envOverrides.BORG_SECURITY_DIR = path.join(cleanHome, 'clean-security');
    fs.mkdirSync(envOverrides.BORG_SECURITY_DIR, { mode: 0o700, recursive: true });

    const exportHolder = modality === 'app' ? engineCtx.appExportKeyHolder : engineCtx.mediaExportKeyHolder;
    if (fs.existsSync(exportHolder)) {
      const importRes = await engineCtx.commandRunner({
        command: engineCtx.binPath,
        args: ['key', 'import', repo, exportHolder],
        env: sanitizeEnv({
          HOME: cleanHome,
          TMPDIR: cleanHome,
          BORG_PASSPHRASE: modality === 'app' ? engineCtx.appPassphrase : engineCtx.mediaPassphrase,
          BORG_KEYS_DIR: cleanKeysDir,
          BORG_CACHE_DIR: cleanHome,
          BORG_SECURITY_DIR: envOverrides.BORG_SECURITY_DIR,
          BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK: 'no',
          BORG_RELOCATED_REPO_ACCESS_IS_OK: 'yes'
        }),
        timeoutMs: timeoutMs || 10000
      });
      if (importRes.code !== 0 || importRes.signal !== null || importRes.truncated) {
        throw createSafetyError('BORG_KEY_IMPORT_FAILED', 'Failed to import Borg key');
      }
    }

    const verifiedIdBefore = await resolveBorgNativeId(engineCtx, repo, snapshotTag, modality, timeoutMs);
    if (verifiedIdBefore !== nativeId) {
      throw createSafetyError('NATIVE_ID_MISMATCH', `Pre-restore native ID mismatch for ${snapshotTag}`);
    }
  }

  let args = [];
  if (engineCtx.engineName === 'restic') {
    if (!nativeId || !/^[0-9a-f]{64}$/.test(nativeId)) {
      throw createSafetyError('RESTIC_ID_INVALID', 'Invalid native ID for restic restore');
    }
    args = ['restore', nativeId, '--repo', repo, '--target', targetDir];
  } else if (engineCtx.engineName === 'borg') {
    args = ['extract', `${repo}::${snapshotTag}`];
  }

  const env = engineCtx.getEnv(modality, envOverrides);
  const result = await executor({
    command: engineCtx.binPath,
    args,
    cwd: targetDir,
    env,
    scratchDir,
    sourceBoundary,
    stagingBoundary: repo,
    timeoutMs,
    traceMode
  });

  if (result.execResult.code !== 0 || result.execResult.signal !== null || result.execResult.truncated) {
    throw createSafetyError('ENGINE_RESTORE_FAILED', `Restore of ${modality} (${snapshotTag}) failed`);
  }

  if (engineCtx.engineName === 'borg') {
    const verifiedIdAfter = await resolveBorgNativeId(engineCtx, repo, snapshotTag, modality, timeoutMs);
    if (verifiedIdAfter !== nativeId) {
      throw createSafetyError('NATIVE_ID_MISMATCH', `Post-restore native ID mismatch for ${snapshotTag}`);
    }
  }

  return {
    restoreResult: result,
    nativeId
  };
}

function assembleRestoredArchive({
  restoredAppDir,
  restoredMediaDir,
  combinedArchiveDir
}) {
  const combined = ownedRoot(combinedArchiveDir, { create: true, fresh: true });
  const destPointsDir = path.join(combined, 'points');
  const destFragsDir = path.join(combined, 'fragments');
  fs.mkdirSync(destPointsDir, { mode: 0o700 });
  fs.mkdirSync(destFragsDir, { mode: 0o700 });

  const appContainer = discoverRestoredContainer(restoredAppDir, 'points');
  const relNesting = path.relative(path.resolve(restoredAppDir), path.resolve(appContainer));
  let mediaContainer = path.resolve(restoredMediaDir);
  if (relNesting && !relNesting.startsWith('..')) {
    const candidate = path.resolve(restoredMediaDir, relNesting);
    if (fs.existsSync(candidate)) {
      mediaContainer = candidate;
    }
  }

  // 1. Copy points and fragments from appContainer
  const appPointsDir = path.join(appContainer, 'points');
  if (fs.existsSync(appPointsDir)) {
    for (const f of fs.readdirSync(appPointsDir)) {
      if (f === 'admission-index.json') {
        copyObjectSafe(path.join(appPointsDir, f), path.join(destPointsDir, f));
      } else if (f.endsWith('.json')) {
        const pointId = f.slice(0, -5);
        assertSafeHex(pointId, 'pointId');
        copyObjectSafe(path.join(appPointsDir, f), path.join(destPointsDir, f));
      }
    }
  }

  const appFragsDir = path.join(appContainer, 'fragments');
  if (fs.existsSync(appFragsDir)) {
    for (const f of fs.readdirSync(appFragsDir)) {
      if (f.endsWith('.fragment')) {
        const hash = f.slice(0, -9);
        assertSafeHex(hash, 'fragmentHash');
        copyObjectSafe(path.join(appFragsDir, f), path.join(destFragsDir, f), hash);
      }
    }
  }

  // 2. Synthesize media fragments into fragments dir by reading point descriptors
  const normMediaContainer = normalizePath(path.resolve(mediaContainer));
  for (const f of fs.readdirSync(destPointsDir)) {
    if (!f.endsWith('.json') || f === 'admission-index.json') continue;
    const pointFile = path.join(destPointsDir, f);
    regularFile(pointFile);
    const point = JSON.parse(fs.readFileSync(pointFile, 'utf8'));

    // Check baseMedia
    if (point.baseMedia) {
      for (const [rel, info] of Object.entries(point.baseMedia)) {
        assertSafeRelativePath(rel);
        assertSafeHex(info.hash, 'mediaHash');
        const cleanRel = rel.replace(/^media\//, '');
        assertSafeRelativePath(cleanRel);
        const mediaFilePath = path.resolve(mediaContainer, cleanRel);
        const normMediaFile = normalizePath(mediaFilePath);
        if (!normMediaFile.startsWith(`${normMediaContainer}/`)) {
          throw createSafetyError('PATH_ESCAPE', 'Media path escapes mediaContainer');
        }
        if (fs.existsSync(mediaFilePath)) {
          const fragPath = path.join(destFragsDir, `${info.hash}.fragment`);
          if (!fs.existsSync(fragPath)) {
            copyObjectSafe(mediaFilePath, fragPath, info.hash);
          }
        }
      }
    }

    // Check mediaPatches
    if (Array.isArray(point.mediaPatches)) {
      for (const patch of point.mediaPatches) {
        if (patch.hash && patch.relativePath) {
          assertSafeRelativePath(patch.relativePath);
          assertSafeHex(patch.hash, 'mediaHash');
          const cleanRel = patch.relativePath.replace(/^media\//, '');
          assertSafeRelativePath(cleanRel);
          const mediaFilePath = path.resolve(mediaContainer, cleanRel);
          const normMediaFile = normalizePath(mediaFilePath);
          if (!normMediaFile.startsWith(`${normMediaContainer}/`)) {
            throw createSafetyError('PATH_ESCAPE', 'Media path escapes mediaContainer');
          }
          if (fs.existsSync(mediaFilePath)) {
            const fragPath = path.join(destFragsDir, `${patch.hash}.fragment`);
            if (!fs.existsSync(fragPath)) {
              copyObjectSafe(mediaFilePath, fragPath, patch.hash);
            }
          }
        }
      }
    }
  }

  return combined;
}

module.exports = {
  discoverRestoredContainer,
  copyObjectSafe,
  updatePhysicalEngineViews,
  resolveResticNativeId,
  resolveBorgNativeId,
  backupEnginePoint,
  restoreEnginePoint,
  assembleRestoredArchive
};
