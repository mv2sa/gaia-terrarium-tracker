'use strict';

const nodeCrypto = require('crypto');

// The compact transport contains the complete consent manifest, omission metadata, prompt text,
// and the facts needed for local evidence lookup. Bound the whole DTO, not only provider text.
const MAX_COMPACT_PROJECTION_BYTES = 4 * 1024 * 1024;
const PROJECTION_FILE_NAME = 'projection.json';
const MAX_DESCRIPTOR_CLOSE_ATTEMPTS = 2;

function projectionError(code = 'REPORT_LATEST_UNAVAILABLE') {
  return Object.assign(new Error(code), { code });
}

function createCompactProjectionDescriptorOwner() {
  const held = new Set();
  const closeAttempts = new Map();

  function retain(handle) {
    held.add(handle);
    return handle;
  }

  function confirmClosed(handle) {
    held.delete(handle);
    closeAttempts.delete(handle);
  }

  async function closeHandleOnce(handle) {
    if (!held.has(handle)) return null;
    const attempts = closeAttempts.get(handle) || 0;
    if (attempts >= MAX_DESCRIPTOR_CLOSE_ATTEMPTS) {
      return Object.assign(new Error('Projection descriptor close attempts exhausted.'), { code: 'REPORT_STREAM_FAILED' });
    }
    closeAttempts.set(handle, attempts + 1);
    try {
      await handle.close();
      confirmClosed(handle);
      return null;
    } catch (error) {
      return error;
    }
  }

  async function closeAllOnce() {
    const errors = [];
    for (const handle of [...held]) {
      const error = await closeHandleOnce(handle);
      if (error) errors.push(error);
    }
    return errors;
  }

  return {
    retain,
    confirmClosed,
    closeHandleOnce,
    closeAllOnce,
    hasOpenDescriptors: () => held.size > 0,
    pendingCount: () => held.size,
    pendingHandles: () => [...held]
  };
}

function attachDescriptorOwner(error, descriptorOwner) {
  if (!error || !descriptorOwner?.hasOpenDescriptors()) return;
  try { Object.defineProperty(error, 'descriptorOwner', { value: descriptorOwner, configurable: true }); }
  catch (_) {}
}

function serializeCompactProjection(projection) {
  if (!projection || !projection.manifest || typeof projection.snapshotId !== 'string' ||
      typeof projection.projectionText !== 'string' || !(projection.evidenceMap instanceof Map)) {
    throw projectionError();
  }
  let bytes;
  try {
    bytes = Buffer.from(JSON.stringify({
      manifest: projection.manifest,
      snapshotId: projection.snapshotId,
      projectionText: projection.projectionText,
      evidenceEntries: [...projection.evidenceMap.values()]
    }), 'utf8');
  } catch (_) {
    throw projectionError();
  }
  if (bytes.length > MAX_COMPACT_PROJECTION_BYTES) throw projectionError('REPORT_SAVE_TOO_LARGE');
  return bytes;
}

function hydrateCompactProjection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !value.manifest || typeof value.manifest !== 'object' || Array.isArray(value.manifest) ||
      typeof value.snapshotId !== 'string' || !/^[0-9a-f]{64}$/.test(value.snapshotId) ||
      value.manifest.snapshot_id !== value.snapshotId || typeof value.projectionText !== 'string' ||
      Buffer.byteLength(value.projectionText, 'utf8') > 100000 || !Array.isArray(value.evidenceEntries) ||
      value.evidenceEntries.length > 1000) throw projectionError();
  const evidenceMap = new Map();
  for (const entry of value.evidenceEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.id !== 'string' ||
        !entry.id || typeof entry.label !== 'string' || typeof entry.section !== 'string' ||
        !Object.hasOwn(entry, 'value') || evidenceMap.has(entry.id)) throw projectionError();
    evidenceMap.set(entry.id, { id: entry.id, label: entry.label, value: entry.value, section: entry.section });
  }
  if (value.manifest.evidence_count !== evidenceMap.size) throw projectionError();
  return { manifest: value.manifest, snapshotId: value.snapshotId, projectionText: value.projectionText, evidenceMap };
}

async function readVerifiedCompactProjection({ fs, path, spoolDir, manifest, expect, expectedSpoolIdentity,
  descriptorOwner = createCompactProjectionDescriptorOwner() }) {
  const descriptor = manifest?.projection;
  if (!manifest || manifest.status !== 'saved' || manifest.resultStatus !== 200 ||
      manifest.scopeId !== expect?.scopeId ||
      (expect?.reportId !== undefined && manifest.reportId !== expect.reportId) ||
      typeof manifest.savedAt !== 'string' || !Number.isFinite(Date.parse(manifest.savedAt)) ||
      !descriptor || descriptor.name !== PROJECTION_FILE_NAME ||
      !Number.isSafeInteger(descriptor.size) || descriptor.size <= 0 || descriptor.size > MAX_COMPACT_PROJECTION_BYTES ||
      typeof descriptor.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(descriptor.sha256) ||
      typeof spoolDir !== 'string' || path.resolve(spoolDir) !== spoolDir) throw projectionError();

  const fsp = fs.promises;
  let directory;
  let file;
  let operationError;
  try {
    if (fs.realpathSync(spoolDir) !== spoolDir) throw projectionError();
    directory = await fsp.open(spoolDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    descriptorOwner.retain(directory);
    const directoryStat = await directory.stat();
    if (!directoryStat.isDirectory() || (directoryStat.mode & 0o077) !== 0 ||
        (expectedSpoolIdentity && (String(directoryStat.dev) !== String(expectedSpoolIdentity.dev) ||
          String(directoryStat.ino) !== String(expectedSpoolIdentity.ino)))) throw projectionError();
    const directoryPath = `/proc/self/fd/${directory.fd}`;
    if (fs.realpathSync(directoryPath) !== spoolDir) throw projectionError();
    file = await fsp.open(`${directoryPath}/${PROJECTION_FILE_NAME}`,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    descriptorOwner.retain(file);
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
        String(stat.dev) !== String(directoryStat.dev) || stat.size !== descriptor.size) throw projectionError();
    const bytes = Buffer.alloc(descriptor.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0) throw projectionError();
      offset += bytesRead;
    }
    const probe = Buffer.alloc(1);
    if ((await file.read(probe, 0, 1, offset)).bytesRead !== 0 || (await file.stat()).size !== stat.size) throw projectionError();
    const digest = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    const expectedDigest = Buffer.from(descriptor.sha256, 'hex');
    const actualDigest = Buffer.from(digest, 'hex');
    if (expectedDigest.length !== actualDigest.length || !nodeCrypto.timingSafeEqual(expectedDigest, actualDigest)) throw projectionError();
    let parsed;
    try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { throw projectionError(); }
    return hydrateCompactProjection(parsed);
  } catch (error) {
    operationError = error?.code ? error : projectionError();
    throw operationError;
  } finally {
    let closeError = null;
    if (file) {
      const error = await descriptorOwner.closeHandleOnce(file);
      if (error && !operationError) closeError = error;
    }
    if (directory) {
      const error = await descriptorOwner.closeHandleOnce(directory);
      if (error && !operationError && !closeError) closeError = error;
    }
    if (operationError) attachDescriptorOwner(operationError, descriptorOwner);
    if (closeError) {
      attachDescriptorOwner(closeError, descriptorOwner);
      throw closeError;
    }
  }
}

module.exports = {
  MAX_COMPACT_PROJECTION_BYTES,
  PROJECTION_FILE_NAME,
  createCompactProjectionDescriptorOwner,
  serializeCompactProjection,
  hydrateCompactProjection,
  readVerifiedCompactProjection
};
