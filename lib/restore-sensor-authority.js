'use strict';

// Project Blue Whale BW-07 PR6a apply/recovery helper. This module wires a staged selective v2
// restore archive's reserved `sensor_authority` subdocument into the Dormant Logical Authority
// (DLA) restorer before ANY ordinary notes/observation write happens (see
// docs/backup-restore-semantics.md "Dormant Logical Authority and isolated sensor recovery" and
// docs/features/blue-whale-bw07-recovery.md §5).
//
// Safety invariants enforced here:
//   - A DLA restore is authorized ONLY by an explicitly injected, fully operational recovery port
//     (root + injected Database + protected roots). A bare recoveryRoot path is never treated as an
//     operational target, so a partially configured server refuses an authority archive before any
//     mutation.
//   - Apply must confirm the exact immutable staged-upload SHA-256 already bound to the durable job.
//     Confirmation is mandatory and is never re-derived from a fresh upload.
//   - Archive inventory is streamed and verified per entry (sha256/size) without ever retaining the
//     whole 512 MiB decompressed history in memory. The inner manifest must byte-equal the outer
//     `manifest.sensor_authority` subdocument.
//   - Every DLA phase checkpoint is persisted; a job/fsync persistence uncertainty fails closed
//     rather than silently continuing. A published DLA is never deleted or discarded on a later
//     failure: recovery resumes by revalidating the retained publication.

const crypto = require('crypto');
const fs = require('fs');
const { isDeepStrictEqual } = require('util');
const { sha256Hex } = require('./archive-helper');
const { readRestoreEntryBuffer: readZipEntryBuffer, listRestoreEntries: listZipEntries } = require('./restore-archive-source');
const { manifestBytes, validateDlaManifest } = require('./sensor-authority-dla/archive-manifest');
const { restoreDla } = require('./sensor-authority-dla');
const { validateAuthorityScope } = require('./backup-sensor-authority-restore');

const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 5000,
  maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024
});

const RECOVERY_ID_PATTERN = /^[0-9a-f]{32}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const INNER_MANIFEST_PATH = 'sensor-authority/manifest.json';
const AUTHORITY_ENTRY_PREFIX = 'sensor-authority/';

function isSensorAuthorityManifest(manifest) {
  return Boolean(manifest && manifest.sensor_authority !== null && manifest.sensor_authority !== undefined);
}

function hashMismatchError() {
  const error = new Error('Restore job apply must confirm the exact staged archive hash returned by upload/preview.');
  error.code = 'RESTORE_JOB_HASH_MISMATCH';
  error.status = 409;
  return error;
}

// Only a trusted, explicitly injected recovery port is operational. The port must own its recovery
// root, an injected SQLite `Database` constructor and a protected-roots separation config; a bare
// `options.recoveryRoot` string (the old root-only pseudo-port) is deliberately NOT accepted.
function resolveOperationalRecoveryPort(options = {}) {
  const port = options.recoveryPort || options.sensorRecoveryPort || options.sensorAuthorityRecovery;
  if (!port || typeof port !== 'object' || Array.isArray(port)) return null;
  if (port.enabled === false) return null;
  const recoveryRoot = typeof port.recoveryRoot === 'string' ? port.recoveryRoot : '';
  if (recoveryRoot.length === 0 || recoveryRoot.trim() !== recoveryRoot) return null;
  if (typeof port.Database !== 'function') return null;
  if (!port.protectedRoots || typeof port.protectedRoots !== 'object') return null;
  return {
    recoveryRoot,
    protectedRoots: port.protectedRoots,
    Database: port.Database,
    restoreDla: typeof port.restoreDla === 'function' ? port.restoreDla : null
  };
}

// Mandatory authorization: the caller must echo the job's own immutable staged-archive SHA-256, and
// any additionally supplied archive hash must match it. This can never be satisfied by a fresh
// upload's hash, only by the durable job's recorded hash.
function assertConfirmationMatchesJob({ options, job }) {
  const jobHash = job && typeof job.sha256 === 'string' ? job.sha256 : '';
  const confirmation = typeof options.confirmationSha256 === 'string' ? options.confirmationSha256 : '';
  if (!SHA256_PATTERN.test(jobHash) || !SHA256_PATTERN.test(confirmation) || confirmation !== jobHash) {
    throw hashMismatchError();
  }
  if (options.archiveSha256 !== undefined && options.archiveSha256 !== jobHash) {
    throw hashMismatchError();
  }
}

function validateSensorAuthorityApplyPreconditions({ manifest, options = {}, job = null }) {
  if (!isSensorAuthorityManifest(manifest)) {
    return { required: false, port: null };
  }

  const port = resolveOperationalRecoveryPort(options);
  if (!options.sensorAuthorityArchiveEnabled || !port) {
    const error = new Error('Applying an archive containing sensor_authority is not supported; sensor authority recovery is offline and dormant.');
    error.code = 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED';
    error.status = 400;
    throw error;
  }

  validateAuthorityScope(manifest);
  assertConfirmationMatchesJob({ options, job });

  return { required: true, port };
}

async function readAuthorityEntryInventory(source, limits) {
  const allEntries = await listZipEntries(source, { limits });
  const authorityZipEntries = [];
  for (const entry of allEntries) {
    if (typeof entry.name !== 'string' || !entry.name.startsWith(AUTHORITY_ENTRY_PREFIX)) continue;
    const entryBuffer = await readZipEntryBuffer(source, entry.name, { limits });
    authorityZipEntries.push({
      path: entry.name,
      size: entryBuffer.length,
      sha256: sha256Hex(entryBuffer)
    });
  }
  return authorityZipEntries;
}

// Verifies the decompressed authority inventory without retaining any entry buffer beyond its own
// sha256/size pair, so the full 512 MiB ceiling is never materialized in memory at once.
async function verifyAuthorityDecompressedInventory({ source, manifest, limits = DEFAULT_LIMITS }) {
  let innerRaw;
  try {
    innerRaw = await readZipEntryBuffer(source, INNER_MANIFEST_PATH, { limits });
  } catch (_) {
    const error = new Error('Backup manifest sensor_authority inner manifest entry is missing.');
    error.code = 'SENSOR_AUTHORITY_MANIFEST_MISMATCH';
    error.status = 400;
    throw error;
  }

  const expectedInner = manifestBytes(manifest.sensor_authority);
  if (!innerRaw.equals(expectedInner)) {
    const error = new Error('Backup manifest sensor_authority inner and outer subdocuments do not match.');
    error.code = 'SENSOR_AUTHORITY_MANIFEST_MISMATCH';
    error.status = 400;
    throw error;
  }

  const authorityZipEntries = await readAuthorityEntryInventory(source, limits);

  try {
    validateDlaManifest(manifest.sensor_authority, { limits, entries: authorityZipEntries });
  } catch (err) {
    const error = new Error(`Sensor authority archive validation failed: ${err.message}`);
    error.code = 'SENSOR_AUTHORITY_INVALID';
    error.status = 400;
    throw error;
  }

  return { authorityZipEntries };
}

function createArchiveChunkReader({ source, limits = DEFAULT_LIMITS }) {
  return async function readChunk(entryPath) {
    try {
      return await readZipEntryBuffer(source, entryPath, { limits });
    } catch (err) {
      if (err && err.code === 'ENTRY_NOT_FOUND') {
        const notFound = new Error(`Chunk ${entryPath} not found in archive.`);
        notFound.code = 'ENOENT';
        throw notFound;
      }
      throw err;
    }
  };
}

function formatSensorAuthoritySummary({ recoveryId, dlaRoot, counts, status = 'dormant' }) {
  return {
    status,
    recovery_id: recoveryId,
    dla_root: dlaRoot,
    counts: { ...counts }
  };
}

function resolveDurableRecoveryId(job) {
  if (job && typeof job.recoveryId === 'string' && RECOVERY_ID_PATTERN.test(job.recoveryId)) {
    return job.recoveryId;
  }
  return crypto.createHash('sha256').update(`${job.id}:${job.sha256}`).digest('hex').slice(0, 32);
}

function assertPublishedProof(job, manifest) {
  const checkpoint = job.dlaCheckpoint;
  const summary = job.sensorAuthorityResult;
  const counts = manifest.context.physical_counts;
  if (job.dlaPublished !== true || checkpoint?.phase !== 'published' ||
      !RECOVERY_ID_PATTERN.test(job.recoveryId || '') || checkpoint.recoveryId !== job.recoveryId ||
      checkpoint.dlaRoot !== manifest.dla_root || !Number.isFinite(checkpoint.publishedAt) ||
      !isDeepStrictEqual(checkpoint.counts, counts) || summary?.status !== 'dormant' ||
      summary.recovery_id !== job.recoveryId || summary.dla_root !== manifest.dla_root ||
      !isDeepStrictEqual(summary.counts, counts)) {
    const error = new Error('Published sensor authority proof does not match the restore job and archive.');
    error.code = 'SENSOR_AUTHORITY_PUBLICATION_MISMATCH';
    throw error;
  }
}

async function executeSensorAuthorityDlaRestore({
  manifest,
  uploadPath,
  job,
  options = {},
  limits = DEFAULT_LIMITS,
  persistJobSafely = () => null,
  fsImpl = fs,
  nowFn = Date.now
}) {
  const pre = validateSensorAuthorityApplyPreconditions({ manifest, options, job });
  if (!pre.required) {
    return { executed: false, summary: null };
  }
  const port = pre.port;

  const { authorityZipEntries } = await verifyAuthorityDecompressedInventory({
    source: uploadPath,
    manifest,
    limits
  });

  const alreadyPublished = job.dlaPublished === true || job.dlaCheckpoint?.phase === 'published' ||
    job.sensorAuthorityResult != null;
  if (alreadyPublished) assertPublishedProof(job, manifest.sensor_authority);
  const recoveryId = resolveDurableRecoveryId(job);
  job.recoveryId = recoveryId;

  function persistCheckpoint(checkpoint, action) {
    job.dlaCheckpoint = checkpoint;
    const persistError = persistJobSafely(job, action);
    if (persistError) throw persistError;
  }

  if (!alreadyPublished) {
    persistCheckpoint({ phase: 'starting', recoveryId, startedAt: nowFn() }, 'checkpointing DLA restore start');
  }

  const readChunk = createArchiveChunkReader({ source: uploadPath, limits });
  const step = (stepName, details = {}) => {
    if (alreadyPublished) return;
    persistCheckpoint({
      phase: stepName,
      recoveryId,
      updatedAt: nowFn(),
      ...(details.replayed !== undefined ? { replayed: details.replayed } : {})
    }, `checkpointing DLA phase ${stepName}`);
  };

  const restoreFn = port.restoreDla || restoreDla;

  let dlaResult;
  try {
    dlaResult = await restoreFn({
      manifest: manifest.sensor_authority,
      readChunk,
      recoveryRoot: port.recoveryRoot,
      archiveSha256: job.sha256,
      jobId: job.id,
      recoveryId,
      protectedRoots: port.protectedRoots,
      limits,
      entries: authorityZipEntries,
      fs: fsImpl,
      Database: port.Database,
      requireExistingPublication: alreadyPublished,
      step
    });
    if (alreadyPublished && (!dlaResult || dlaResult.replayed !== true ||
        dlaResult.recoveryId !== recoveryId || dlaResult.dlaRoot !== manifest.sensor_authority.dla_root ||
        !isDeepStrictEqual(dlaResult.counts, manifest.sensor_authority.context.physical_counts))) {
      const error = new Error('Sensor authority publication revalidation did not verify the existing target.');
      error.code = 'SENSOR_AUTHORITY_PUBLICATION_MISMATCH';
      throw error;
    }
  } catch (err) {
    if (alreadyPublished) throw err;
    job.dlaCheckpoint = {
      phase: job.dlaCheckpoint.phase,
      recoveryId,
      failedAt: nowFn(),
      error: { code: err.code || 'DLA_RESTORE_FAILED', message: err.message }
    };
    persistJobSafely(job, 'recording DLA restore failure');
    throw err;
  }

  if (alreadyPublished) {
    const previousCheckpoint = job.dlaCheckpoint;
    job.dlaCheckpoint = { ...previousCheckpoint, replayed: true };
    const persistError = persistJobSafely(job, 'checkpointing completed DLA publication');
    if (persistError) {
      job.dlaCheckpoint = previousCheckpoint;
      throw persistError;
    }
    return { executed: true, summary: job.sensorAuthorityResult, replayed: true };
  }

  const summary = formatSensorAuthoritySummary({
    recoveryId: dlaResult.recoveryId,
    dlaRoot: dlaResult.dlaRoot,
    counts: dlaResult.counts,
    status: 'dormant'
  });

  job.dlaCheckpoint = {
    phase: 'published',
    recoveryId: dlaResult.recoveryId,
    dlaRoot: dlaResult.dlaRoot,
    counts: dlaResult.counts,
    replayed: dlaResult.replayed,
    publishedAt: nowFn()
  };
  job.dlaPublished = true;
  job.sensorAuthorityResult = summary;
  const pubPersistErr = persistJobSafely(job, 'checkpointing completed DLA publication');
  if (pubPersistErr) throw pubPersistErr;

  return { executed: true, summary, replayed: dlaResult.replayed };
}

module.exports = {
  DEFAULT_LIMITS,
  isSensorAuthorityManifest,
  resolveOperationalRecoveryPort,
  validateSensorAuthorityApplyPreconditions,
  verifyAuthorityDecompressedInventory,
  createArchiveChunkReader,
  formatSensorAuthoritySummary,
  executeSensorAuthorityDlaRestore
};
