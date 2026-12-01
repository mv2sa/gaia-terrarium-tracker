'use strict';

const crypto = require('crypto');
const path = require('path');
const nodeFs = require('fs');
const {
  HEX,
  UUID,
  ERROR_CATEGORIES,
  archiveError,
  requireArchive,
  DESCRIPTORS,
  normalizeLimits,
  MANIFEST_PATH,
  COMPANION_PATH
} = require('./archive-contract');
const { validateDlaManifest, manifestBytes } = require('./archive-manifest');
const { createDlaTableReader } = require('./chunks');
const { createDlaSchema, validateDlaSchema } = require('./schema');
const { validateDlaClosure } = require('./validate');
const { sha256, hashOverallRoot, hashRow, createTableHasher } = require('./evidence');
const { readSourceRows } = require('./source-spec');
const { parseBoundedCompanionDocumentV10 } = require('../sensor-logical-series-v2-canonical');
const { openDla } = require('./open');
const {
  resolveRecoveryTarget,
  allocateRecoveryPartial,
  cleanTransientPartial,
  publishRecoveryTarget,
  validateRetainedRecoveryPartial,
  withRecoveryTargetMutation,
  runRecoveryExternal
} = require('../sensor-recovery-paths');

const HEX32 = /^[0-9a-f]{32}$/;
const FS_ERROR_CODES = new Set([
  'ENOSPC', 'EACCES', 'EROFS', 'EDQUOT', 'EIO', 'EMFILE', 'ENFILE',
  'ENOTDIR', 'ENOENT', 'EPERM', 'ENOMEM'
]);
const SQLITE_STORAGE_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED', 'SQLITE_IOERR', 'SQLITE_FULL', 'SQLITE_CANTOPEN', 'SQLITE_READONLY', 'SQLITE_NOMEM']);

function classifyRestoreFailure(error) {
  if (error && error.code === 'DLA_ARCHIVE_INVALID') {
    return error;
  }
  if (error && typeof error.code === 'string') {
    if (SQLITE_STORAGE_CODES.has(error.code)) return archiveError('storage', ERROR_CATEGORIES.STORAGE, error.code);
    if (FS_ERROR_CODES.has(error.code)) {
      return archiveError('storage', ERROR_CATEGORIES.STORAGE, error.code);
    }
    if (error.code === 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED') {
      return archiveError('allocation_manual_resolution', ERROR_CATEGORIES.STORAGE);
    }
    if (error.code === 'SENSOR_RECOVERY_TARGET_DIVERGENT') {
      return archiveError('target_divergent', ERROR_CATEGORIES.STORAGE);
    }
    if (error.code === 'SENSOR_RECOVERY_STORAGE_INSECURE' || error.code === 'SENSOR_RECOVERY_FSYNC_UNCERTAIN') {
      return archiveError('storage_insecure', ERROR_CATEGORIES.STORAGE);
    }
    if (error.code === 'SENSOR_RECOVERY_TARGET_INVALID' || error.code === 'SENSOR_RECOVERY_ROOT_UNAVAILABLE') {
      return archiveError('request_invalid', ERROR_CATEGORIES.REQUEST);
    }
    if (error.code.startsWith('DLA_') || error.code.startsWith('SENSOR_LOGICAL_')) {
      return archiveError('source_state', ERROR_CATEGORIES.SOURCE_STATE);
    }
  }
  if (error && error.name === 'SqliteError') {
    return archiveError('source_state', ERROR_CATEGORIES.SOURCE_STATE);
  }
  return archiveError('internal', ERROR_CATEGORIES.INTERNAL);
}

function blocksToBuffer(blocks) {
  return blocks.length === 1 ? blocks[0] : Buffer.concat(blocks);
}

async function readChunkAsBlocks(readChunk, entryPath) {
  return runRecoveryExternal(() => readChunkAsBlocksUnsafe(readChunk, entryPath));
}

async function readChunkAsBlocksUnsafe(readChunk, entryPath) {
  let raw;
  try {
    raw = await readChunk(entryPath);
  } catch (err) {
    if (err && (FS_ERROR_CODES.has(err.code) || err.code === 'ENOENT')) {
      throw archiveError('chunk', ERROR_CATEGORIES.SOURCE_STATE, err.code);
    }
    throw err;
  }
  requireArchive(raw !== null && raw !== undefined, 'chunk');
  if (Buffer.isBuffer(raw)) {
    requireArchive(raw.length > 0, 'chunk_bytes');
    return [raw];
  }
  if (Array.isArray(raw)) {
    requireArchive(raw.length > 0 && raw.every(b => Buffer.isBuffer(b) && b.length > 0), 'chunk_bytes');
    return raw;
  }
  if (raw && typeof raw[Symbol.asyncIterator] === 'function') {
    const blocks = [];
    for await (const block of raw) {
      requireArchive(Buffer.isBuffer(block) && block.length > 0, 'chunk_bytes');
      blocks.push(block);
    }
    requireArchive(blocks.length > 0, 'chunk_bytes');
    return blocks;
  }
  throw archiveError('chunk_bytes');
}

function validateInputs({ manifest, readChunk, recoveryRoot, archiveSha256, jobId, recoveryId, Database }) {
  requireArchive(manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest');
  const outerSubdocument = manifest.sensor_authority || manifest;
  requireArchive(outerSubdocument !== null && typeof outerSubdocument === 'object' && !Array.isArray(outerSubdocument), 'manifest');
  requireArchive(typeof readChunk === 'function', 'target');
  requireArchive(typeof Database === 'function', 'target');
  requireArchive(typeof recoveryRoot === 'string' && recoveryRoot.length > 0, 'target');
  requireArchive(typeof archiveSha256 === 'string' && HEX.test(archiveSha256), 'target');
  requireArchive(typeof jobId === 'string' && UUID.test(jobId), 'target');
  if (recoveryId !== undefined) {
    requireArchive(typeof recoveryId === 'string' && HEX32.test(recoveryId), 'target');
  }
  return outerSubdocument;
}

async function readManifestAndCompanion({ outerSubdocument, readChunk, limits, step }) {
  step('before-read-manifest', { path: MANIFEST_PATH });
  const manifestBlocks = await readChunkAsBlocks(readChunk, MANIFEST_PATH);
  const innerManifestBytes = blocksToBuffer(manifestBlocks);
  const expectedBytes = manifestBytes(outerSubdocument);
  requireArchive(innerManifestBytes.equals(expectedBytes), 'manifest_bytes');
  const manifestEntry = {
    path: MANIFEST_PATH,
    size: innerManifestBytes.length,
    sha256: sha256(innerManifestBytes)
  };
  step('after-read-manifest', { entry: manifestEntry });

  step('before-read-companion', { path: COMPANION_PATH });
  const companionBlocks = await readChunkAsBlocks(readChunk, COMPANION_PATH);
  const companionBytes = blocksToBuffer(companionBlocks);
  const companionSha = sha256(companionBytes);
  requireArchive(companionSha === outerSubdocument.companion.sha256, 'companion');
  let companionDoc;
  try {
    const parsed = parseBoundedCompanionDocumentV10(companionBytes, limits.maxEntryBytes);
    companionDoc = parsed.value;
  } catch (_) {
    throw archiveError('companion');
  }
  const companionEntry = {
    path: COMPANION_PATH,
    size: companionBytes.length,
    sha256: companionSha
  };
  step('after-read-companion', { entry: companionEntry });

  return { manifestEntry, companionEntry, companionDoc };
}

function verifyPublishedRoots(db, manifest) {
  for (const table of manifest.tables) {
    const descriptor = DESCRIPTORS[table.source];
    const columns = descriptor.projectedColumns.map(col =>
      `typeof(${col.name}) AS __typeof_${col.name}, ${col.type === 'TEXT' ? `CAST(${col.name} AS BLOB)` : col.name} AS ${col.name}`
    ).join(', ');
    const order = descriptor.sourceRowidColumn
      ? descriptor.orderBy.replace(/\browid\b/gi, descriptor.sourceRowidColumn)
      : descriptor.orderBy;
    const sourceSelectSql = `SELECT ${columns} FROM ${descriptor.dlaTable} ORDER BY ${order}`;
    const hasher = createTableHasher(table.source, table.rows);
    for (const row of readSourceRows(db, { ...descriptor, sourceSelectSql })) {
      hasher.update(hashRow(row, descriptor.projectedColumns));
    }
    requireArchive(hasher.digest() === table.root, 'target_divergent', ERROR_CATEGORIES.STORAGE);
  }
}

function createDlaValidator({ outerSubdocument, companionDoc, fsImpl, Database, requireExistingPublication }) {
  return async function validateHandle(filePath, binding, lease) {
    const db = openDla({ dbPath: filePath, fs: fsImpl, Database, recoveryLease: lease, recoveryBinding: binding });
    try {
      validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
      validateDlaClosure(db, {
        knownTerrariums: outerSubdocument.context.terrariums,
        companionMemberships: companionDoc.memberships
      });
      if (requireExistingPublication) verifyPublishedRoots(db, outerSubdocument);
      return {
        valid: true,
        recoveryId: binding.recoveryId,
        jobId: binding.jobId,
        archiveSha256: binding.archiveSha256
      };
    } finally {
      db.close();
    }
  };
}

async function isRetainedPartialValid({ target, validator, fsImpl }) {
  return validateRetainedRecoveryPartial({ target, validator, fs: fsImpl });
}

async function streamTableChunks({ db, table, readChunk, limits, step, target, actualChunkEntries }) {
  step('before-table', { target, table: table.source });
  const reader = createDlaTableReader({ database: db, table, limits });

  for (const chunk of table.chunks) {
    step('before-chunk', { target, chunk: chunk.path });
    const blocks = await readChunkAsBlocks(readChunk, chunk.path);
    const chunkBuf = blocksToBuffer(blocks);
    actualChunkEntries.push({
      path: chunk.path,
      size: chunkBuf.length,
      sha256: sha256(chunkBuf)
    });
    reader.readChunk(chunk, blocks);
    step('after-chunk', { target, chunk: chunk.path });
  }

  reader.finish();
  step('after-table', { target, table: table.source });
}

async function populateDla({
  db,
  target,
  outerSubdocument,
  readChunk,
  limits,
  companionDoc,
  manifestEntry,
  companionEntry,
  entries,
  step
}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.pragma('defer_foreign_keys = ON');
    const actualChunkEntries = [];

    for (const table of outerSubdocument.tables) {
      await streamTableChunks({ db, table, readChunk, limits, step, target, actualChunkEntries });
    }

    const overallRoot = hashOverallRoot(outerSubdocument.tables.map(t => ({
      tableName: t.source,
      rowCount: t.rows,
      tableRoot: t.root
    })));
    requireArchive(overallRoot === outerSubdocument.dla_root, 'root');

    step('before-closure', { target });
    validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
    validateDlaClosure(db, {
      knownTerrariums: outerSubdocument.context.terrariums,
      companionMemberships: companionDoc.memberships
    });
    step('after-closure', { target });

    const actualInventory = [manifestEntry, companionEntry, ...actualChunkEntries];
    validateDlaManifest(outerSubdocument, { limits, entries: actualInventory });
    if (entries !== undefined) {
      validateDlaManifest(outerSubdocument, { limits, entries });
    }

    step('before-commit', { target });
    db.exec('COMMIT');
    step('after-commit', { target });
  } catch (txErr) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw txErr;
  }
}

async function buildPartialDatabase({
  target,
  outerSubdocument,
  readChunk,
  limits,
  companionDoc,
  manifestEntry,
  companionEntry,
  entries,
  previousAllocationToken,
  Database,
  fsImpl,
  step
}) {
  step('before-clean-transient-partial', { target });
  cleanTransientPartial({ target, allocationToken: previousAllocationToken || null, fs: fsImpl });
  step('after-clean-transient-partial', { target });

  step('before-allocate-partial', { target });
  const alloc = allocateRecoveryPartial({ target, fs: fsImpl });
  const allocationToken = alloc.allocationToken;
  step('after-allocate-partial', { target, allocationToken });

  step('before-create-schema', { target });
  const db = new Database(target.partialPath);
  try {
    db.pragma('journal_mode = DELETE');
    db.pragma('synchronous = FULL');
    db.pragma('temp_store = FILE');
    db.pragma('cache_size = -2048');
    createDlaSchema(db);
    step('after-create-schema', { target });

    await populateDla({
      db,
      target,
      outerSubdocument,
      readChunk,
      limits,
      companionDoc,
      manifestEntry,
      companionEntry,
      entries,
      step
    });
  } finally {
    try { db.close(); } catch (_) {}
  }

  step('before-fsync-partial-file', { target });
  const fd = fsImpl.openSync(target.partialPath, fsImpl.constants.O_RDWR);
  try {
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  step('after-fsync-partial-file', { target });

  return allocationToken;
}

function resolveEffectiveProtectedRoots(protectedRoots, recoveryRoot, fsImpl) {
  if (protectedRoots) return protectedRoots;
  const parent = path.dirname(path.resolve(recoveryRoot));
  const fallbackAuth = path.join(parent, '.protected-authority');
  const fallbackNotes = path.join(parent, '.protected-notes');
  const fallbackAuthDir = path.join(parent, '.protected-auth');
  try {
    fsImpl.mkdirSync(fallbackAuth, { mode: 0o700, recursive: true });
    fsImpl.mkdirSync(fallbackNotes, { mode: 0o700, recursive: true });
    fsImpl.mkdirSync(fallbackAuthDir, { mode: 0o700, recursive: true });
    return {
      authorityDir: fallbackAuth,
      notesDir: fallbackNotes,
      authDir: fallbackAuthDir
    };
  } catch (_) {
    return undefined;
  }
}

function resolveTarget({ recoveryRoot, recoveryId, jobId, archiveSha256, protectedRoots, fsImpl, step }) {
  const actualRecoveryId = recoveryId || crypto.createHash('sha256').update(`${jobId}:${archiveSha256}`).digest('hex').slice(0, 32);
  const effectiveProtectedRoots = resolveEffectiveProtectedRoots(protectedRoots, recoveryRoot, fsImpl);
  step('before-resolve-target', { recoveryId: actualRecoveryId });
  const target = resolveRecoveryTarget({
    recoveryRoot,
    recoveryId: actualRecoveryId,
    archiveSha256,
    jobId,
    protectedRoots: effectiveProtectedRoots,
    fs: fsImpl
  });
  step('after-resolve-target', { target });
  return target;
}

async function restoreDla(options = {}) {
  try {
    const {
      manifest,
      readChunk,
      recoveryRoot,
      archiveSha256,
      jobId,
      recoveryId,
      protectedRoots,
      limits: callerLimits,
      entries,
      fs: fsImpl = nodeFs,
      Database,
      requireExistingPublication = false,
      step = () => {}
    } = options;
    const safeStep = (...args) => runRecoveryExternal(step, ...args);

    const outerSubdocument = validateInputs({ manifest, readChunk, recoveryRoot, archiveSha256, jobId, recoveryId, Database });
    const limits = normalizeLimits(callerLimits);

    safeStep('before-validate-manifest', { manifest: outerSubdocument });
    validateDlaManifest(outerSubdocument, { limits });
    safeStep('after-validate-manifest', { manifest: outerSubdocument });

    const { manifestEntry, companionEntry, companionDoc } = await readManifestAndCompanion({
      outerSubdocument,
      readChunk,
      limits,
      step: safeStep
    });

    const target = resolveTarget({
      recoveryRoot,
      recoveryId,
      jobId,
      archiveSha256,
      protectedRoots,
      fsImpl,
      step: safeStep
    });

    const validator = createDlaValidator({ outerSubdocument, companionDoc, fsImpl, Database, requireExistingPublication });
    return await withRecoveryTargetMutation({ target, operation: async () => {
      let dbExists = false;
      try { fsImpl.lstatSync(target.dbPath); dbExists = true; }
      catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
      if (dbExists) {
        safeStep('before-publish-target', { target, replayed: true });
        const publishResult = await publishRecoveryTarget({ target, validateExisting: validator, fs: fsImpl, step: safeStep });
        requireArchive(publishResult.status === 'verified_existing', 'target_divergent', ERROR_CATEGORIES.STORAGE);
        safeStep('after-publish-target', { target, publishResult });
        return { recoveryId: target.recoveryId, dlaRoot: outerSubdocument.dla_root, counts: { ...outerSubdocument.context.physical_counts }, replayed: true };
      }

      if (requireExistingPublication) {
        throw archiveError('target_divergent', ERROR_CATEGORIES.STORAGE);
      }
      const retained = await isRetainedPartialValid({ target, validator, fsImpl });
      const allocationToken = retained.valid ? null : await buildPartialDatabase({
        target, outerSubdocument, readChunk, limits, companionDoc, manifestEntry,
        companionEntry, entries, previousAllocationToken: retained.allocationToken,
        Database, fsImpl, step: safeStep
      });
      safeStep('before-publish-target', { target, replayed: false });
      const publishResult = await publishRecoveryTarget({ target, allocationToken, validatePartial: validator, validateExisting: validator, fs: fsImpl, step: safeStep });
      safeStep('after-publish-target', { target, publishResult });
      return { recoveryId: target.recoveryId, dlaRoot: outerSubdocument.dla_root, counts: { ...outerSubdocument.context.physical_counts }, replayed: publishResult.status === 'verified_existing' };
    } });
  } catch (error) {
    throw classifyRestoreFailure(error);
  }
}

module.exports = { restoreDla };
