'use strict';

const defaultCrypto = require('node:crypto');
const { iterateZipEntries } = require('./archive-helper');
const {
  parseSelectiveManifestBytes,
  validateSelectiveManifest,
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const {
  validateRestoreTerrariumIds,
  assertRestoreManifestPathAllowed
} = require('./restore-preview');
const { validateAuthorityScope } = require('./backup-sensor-authority-restore');
const { validateDlaManifest, manifestBytes } = require('./sensor-authority-dla/archive-manifest');
const { COMPANION_PATH, MANIFEST_PATH } = require('./sensor-authority-dla/archive-contract');
const { parseBoundedCompanionDocumentV10 } = require('./sensor-logical-series-v2-canonical');
const {
  createProofBudget,
  createYieldController,
  verifyDlaTableChunksAsync,
  buildLineagesFromVerifiedTables
} = require('./backup-sensor-retention-proof');
const { bioactiveState } = require('./bioactive');
const { retentionError } = require('./backup-retention-preview');

const BASELINE_JOURNAL_SEGMENT_RE = /^(?:enclosure_baseline\.json)\.(?:lifecycle-(?:journals|replays)|restore-repair-journals)$/i;
const BASELINE_JSON_PATH_RE = /^notes\/[^/]+\/enclosure_baseline\.json$/;
const MAX_CONTROL_JSON_BYTES = 16 * 1024 * 1024;
const DEFAULT_LIMITS = Object.freeze({
  maxEntries: MAX_TOTAL_ENTRIES,
  maxEntryBytes: MAX_FILE_BYTES,
  maxTotalBytes: MAX_TOTAL_BYTES
});

function isEncryptedArchiveReceipt(source) {
  if (!source || typeof source !== 'object') return false;
  return source.kind === 'managed' ||
    source.encryption === 'managed' ||
    source.encryption === 'aes-256-zip';
}

function hasForbiddenJournalSegment(name) {
  return typeof name === 'string' && name.split('/').some(part => BASELINE_JOURNAL_SEGMENT_RE.test(part));
}

async function consumeEntryStream({ readStream, maxBytes, capture, crypto, budget, yieldCtrl }) {
  const hash = crypto.createHash('sha256');
  const chunks = capture ? [] : null;
  let size = 0;
  for await (const chunk of readStream) {
    size += chunk.length;
    if (size > maxBytes) {
      readStream.destroy();
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    if (budget) budget.bytes += chunk.length;
    hash.update(chunk);
    if (chunks) chunks.push(chunk);
    await yieldCtrl.step(budget);
  }
  return {
    size,
    sha256: hash.digest('hex'),
    buffer: chunks ? Buffer.concat(chunks, size) : null
  };
}

function shouldCaptureControlBuffer(name) {
  return name === 'backup-manifest.json' ||
    name === MANIFEST_PATH ||
    name === COMPANION_PATH ||
    name === 'notes/terrariums.json' ||
    BASELINE_JSON_PATH_RE.test(name);
}

async function scanArchiveEntries({ archiveSource, limits, crypto, budget, yieldCtrl }) {
  const entryNames = [];
  const seenNames = new Set();
  const entryDigests = new Map();
  const controlBuffers = new Map();
  const authorityEntries = [];
  try {
    for await (const entry of iterateZipEntries(archiveSource, { limits, rejectSymlinks: true })) {
      if (budget) budget.entries++;
      await yieldCtrl.step(budget);
      if (entry.isEncrypted) {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      if (entry.isDirectory || seenNames.has(entry.name) || hasForbiddenJournalSegment(entry.name)) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
      seenNames.add(entry.name);
      entryNames.push(entry.name);
      const capture = shouldCaptureControlBuffer(entry.name);
      const capLimit = capture ? Math.min(limits.maxEntryBytes, MAX_CONTROL_JSON_BYTES) : limits.maxEntryBytes;
      const streamed = await consumeEntryStream({
        readStream: await entry.openReadStream(),
        maxBytes: capLimit,
        capture,
        crypto,
        budget,
        yieldCtrl
      });
      entryDigests.set(entry.name, { size: streamed.size, sha256: streamed.sha256 });
      if (capture) controlBuffers.set(entry.name, streamed.buffer);
      if (entry.name.startsWith('sensor-authority/')) {
        authorityEntries.push({ path: entry.name, size: streamed.size, sha256: streamed.sha256 });
      }
    }
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return { entryNames, entryDigests, controlBuffers, authorityEntries };
}

function validateManifestAndFiles({ entryNames, entryDigests, controlBuffers }) {
  const outerManifestBuf = controlBuffers.get('backup-manifest.json');
  if (!outerManifestBuf) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  let manifest;
  try {
    manifest = parseSelectiveManifestBytes(outerManifestBuf);
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const sensorAuthCat = Array.isArray(manifest?.categories)
    ? manifest.categories.find(c => c?.id === 'sensor_authority') : null;
  const sensorAuthorityArchiveEnabled = manifest?.sensor_authority !== null ||
    Boolean(sensorAuthCat && (sensorAuthCat.status !== 'unavailable' || sensorAuthCat.reason !== undefined));
  const validated = validateSelectiveManifest(manifest, entryNames, outerManifestBuf.length, {
    sensorAuthorityArchiveEnabled
  });
  if (!validated.valid) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  try {
    validateRestoreTerrariumIds(validated.value);
    for (const file of validated.value.files) {
      assertRestoreManifestPathAllowed(file.path, validated.value);
      const actual = entryDigests.get(file.path);
      if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    const registryBuf = controlBuffers.get('notes/terrariums.json');
    if (registryBuf) {
      const reg = JSON.parse(registryBuf.toString('utf8'));
      if (!reg || typeof reg !== 'object' || Array.isArray(reg) || !Array.isArray(reg.terrariums)) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    for (const [name, buf] of controlBuffers.entries()) {
      if (!BASELINE_JSON_PATH_RE.test(name)) continue;
      const value = JSON.parse(buf.toString('utf8'));
      if (value && !bioactiveState(value).valid) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return validated.value;
}

async function verifySensorAuthorityPayload({ archiveSource, manifest, controlBuffers, authorityEntries, limits, budget, yieldCtrl }) {
  if (manifest.sensor_authority === null || manifest.sensor_authority === undefined) return;
  try {
    validateAuthorityScope(manifest);
    const innerManifestBuf = controlBuffers.get(MANIFEST_PATH);
    if (!innerManifestBuf || !innerManifestBuf.equals(manifestBytes(manifest.sensor_authority))) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    validateDlaManifest(manifest.sensor_authority, { limits, entries: authorityEntries });
    const companionBuf = controlBuffers.get(COMPANION_PATH);
    const companionDoc = parseBoundedCompanionDocumentV10(companionBuf, limits.maxEntryBytes).value;
    const extracted = await verifyDlaTableChunksAsync(archiveSource, manifest.sensor_authority, limits, budget, yieldCtrl);
    await buildLineagesFromVerifiedTables(extracted, companionDoc, budget, yieldCtrl);
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
}

async function verifySurvivingArchiveRestoreEquivalentAsync({
  archiveFdPath,
  receiptSource,
  crypto = defaultCrypto,
  deadlineMs,
  nowFn = Date.now,
  yieldFn,
  yieldEvery,
  yieldSliceMs,
  limits = DEFAULT_LIMITS
}) {
  if (isEncryptedArchiveReceipt(receiptSource)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const budget = createProofBudget({
    maxEntries: limits.maxEntries * 4,
    maxArchives: 1,
    maxBytes: limits.maxTotalBytes * 2,
    maxRows: 1000000,
    maxDurationMs: 10 * 60 * 1000,
    deadlineMs,
    nowFn
  });
  const yieldCtrl = createYieldController({
    ...(yieldFn ? { yieldFn } : {}),
    ...(yieldEvery !== undefined ? { yieldEvery } : {}),
    ...(yieldSliceMs !== undefined ? { yieldSliceMs } : {}),
    nowFn
  });
  const scanned = await scanArchiveEntries({ archiveSource: archiveFdPath, limits, crypto, budget, yieldCtrl });
  const manifest = validateManifestAndFiles(scanned);
  await verifySensorAuthorityPayload({
    archiveSource: archiveFdPath,
    manifest,
    controlBuffers: scanned.controlBuffers,
    authorityEntries: scanned.authorityEntries,
    limits,
    budget,
    yieldCtrl
  });
  return { verified: true, manifest_version: manifest.version, files_verified: manifest.files.length };
}

module.exports = Object.freeze({
  isEncryptedArchiveReceipt,
  verifySurvivingArchiveRestoreEquivalentAsync
});
