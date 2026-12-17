'use strict';

const defaultCrypto = require('node:crypto');
const DefaultDatabase = require('better-sqlite3');
const { iterateZipEntries, readZipEntryBuffer } = require('./archive-helper');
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
const { readSelectiveArchivedRegistry } = require('./restore-selective-registry');
const {
  residentCareTerrarium,
  validateRestorePreferences,
  validateRestoreCareLedger
} = require('./resident-care-backup');
const { validateAuthorityScope } = require('./backup-sensor-authority-restore');
const { validateDlaManifest, manifestBytes } = require('./sensor-authority-dla/archive-manifest');
const { COMPANION_PATH, MANIFEST_PATH } = require('./sensor-authority-dla/archive-contract');
const { createDlaTableReader } = require('./sensor-authority-dla/chunks');
const { createDlaSchema, validateDlaSchema } = require('./sensor-authority-dla/schema');
const { validateDlaClosure } = require('./sensor-authority-dla/validate');
const { hashOverallRoot } = require('./sensor-authority-dla/evidence');
const { parseBoundedCompanionDocumentV10 } = require('./sensor-logical-series-v2-canonical');
const { createProofBudget, createYieldController } = require('./backup-sensor-retention-proof');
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

function checkSignal(signal) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

function isEncryptedArchiveReceipt(source) {
  if (!source || typeof source !== 'object') return false;
  return source.kind === 'managed' ||
    source.encryption === 'managed' ||
    source.encryption === 'aes-256-zip';
}

function hasForbiddenJournalSegment(name) {
  return typeof name === 'string' && name.split('/').some(part => BASELINE_JOURNAL_SEGMENT_RE.test(part));
}

async function consumeEntryStream({ readStream, maxBytes, capture, crypto, budget, yieldCtrl, signal }) {
  const hash = crypto.createHash('sha256');
  const chunks = capture ? [] : null;
  let size = 0;
  for await (const chunk of readStream) {
    checkSignal(signal);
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
    BASELINE_JSON_PATH_RE.test(name) ||
    Boolean(residentCareTerrarium(name));
}

async function scanArchiveEntries({ archiveSource, limits, crypto, budget, yieldCtrl, signal }) {
  const entryNames = [];
  const seenNames = new Set();
  const entryDigests = new Map();
  const controlBuffers = new Map();
  const authorityEntries = [];
  try {
    for await (const entry of iterateZipEntries(archiveSource, { limits, rejectSymlinks: true })) {
      checkSignal(signal);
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
        yieldCtrl,
        signal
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

async function validateManifestRegistryBaselinesAndCare({ archiveSource, entryNames, entryDigests, controlBuffers, limits, signal }) {
  checkSignal(signal);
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
  const val = validated.value;
  try {
    validateRestoreTerrariumIds(val);
    for (const file of val.files) {
      checkSignal(signal);
      assertRestoreManifestPathAllowed(file.path, val);
      const actual = entryDigests.get(file.path);
      if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    const includesCore = Array.isArray(val.selection?.categories) && val.selection.categories.includes('core');
    if (includesCore || val.files.some(f => f.path === 'notes/terrariums.json')) {
      await readSelectiveArchivedRegistry(archiveSource, val, { limits });
    }
    for (const [name, buf] of controlBuffers.entries()) {
      if (!BASELINE_JSON_PATH_RE.test(name)) continue;
      const value = JSON.parse(buf.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || !bioactiveState(value).valid) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    for (const file of val.files) {
      const careId = residentCareTerrarium(file.path);
      if (!careId) continue;
      const bytes = controlBuffers.get(file.path) ?? Buffer.alloc(0);
      if (file.path.endsWith('/resident-weight-preferences.json')) {
        validateRestorePreferences(bytes, 'weight');
      } else if (file.path.endsWith('/resident-length-preferences.json')) {
        validateRestorePreferences(bytes, 'length');
      } else if (file.path.endsWith('/resident-weights.jsonl') && bytes.length) {
        validateRestoreCareLedger(
          bytes, careId, controlBuffers.get(`notes/${careId}/enclosure_baseline.json`) ?? Buffer.alloc(0), 'weight'
        );
      } else if (file.path.endsWith('/resident-lengths.jsonl') && bytes.length) {
        validateRestoreCareLedger(
          bytes, careId, controlBuffers.get(`notes/${careId}/enclosure_baseline.json`) ?? Buffer.alloc(0), 'length'
        );
      }
    }
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return val;
}

async function verifySensorAuthorityFullRestoreClosure({
  archiveSource, manifest, controlBuffers, authorityEntries, limits, budget, yieldCtrl, signal, Database
}) {
  if (manifest.sensor_authority === null || manifest.sensor_authority === undefined) return;
  let db = null;
  try {
    checkSignal(signal);
    validateAuthorityScope(manifest);
    const dlaManifest = manifest.sensor_authority;
    const innerManifestBuf = controlBuffers.get(MANIFEST_PATH);
    if (!innerManifestBuf || !innerManifestBuf.equals(manifestBytes(dlaManifest))) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    validateDlaManifest(dlaManifest, { limits, entries: authorityEntries });
    const companionBuf = controlBuffers.get(COMPANION_PATH);
    const companionDoc = parseBoundedCompanionDocumentV10(companionBuf, limits.maxEntryBytes).value;

    db = new Database(':memory:');
    createDlaSchema(db);
    db.exec('BEGIN IMMEDIATE');
    db.pragma('defer_foreign_keys = ON');
    for (const table of dlaManifest.tables) {
      checkSignal(signal);
      await yieldCtrl.step(budget);
      const reader = createDlaTableReader({ database: db, table, limits });
      for (const chunk of table.chunks) {
        checkSignal(signal);
        const chunkBuf = await readZipEntryBuffer(archiveSource, chunk.path, { limits });
        if (budget) budget.bytes += chunkBuf.length;
        reader.readChunk(chunk, [chunkBuf]);
        await yieldCtrl.step(budget);
      }
      reader.finish();
    }
    const overallRoot = hashOverallRoot(dlaManifest.tables.map(t => ({
      tableName: t.source, rowCount: t.rows, tableRoot: t.root
    })));
    if (overallRoot !== dlaManifest.dla_root) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    checkSignal(signal);
    validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
    validateDlaClosure(db, {
      knownTerrariums: dlaManifest.context.terrariums,
      companionMemberships: companionDoc.memberships
    });
    db.exec('COMMIT');
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  } finally {
    if (db) { try { db.close(); } catch (_) { /* best effort */ } }
  }
}

async function verifySurvivingArchiveRestoreEquivalentAsync({
  archiveFdPath,
  receiptSource,
  crypto = defaultCrypto,
  Database = DefaultDatabase,
  signal = null,
  deadlineMs,
  nowFn = Date.now,
  yieldFn,
  yieldEvery,
  yieldSliceMs,
  limits = DEFAULT_LIMITS
}) {
  checkSignal(signal);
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
  const scanned = await scanArchiveEntries({ archiveSource: archiveFdPath, limits, crypto, budget, yieldCtrl, signal });
  const manifest = await validateManifestRegistryBaselinesAndCare({
    archiveSource: archiveFdPath,
    entryNames: scanned.entryNames,
    entryDigests: scanned.entryDigests,
    controlBuffers: scanned.controlBuffers,
    limits,
    signal
  });
  await verifySensorAuthorityFullRestoreClosure({
    archiveSource: archiveFdPath,
    manifest,
    controlBuffers: scanned.controlBuffers,
    authorityEntries: scanned.authorityEntries,
    limits,
    budget,
    yieldCtrl,
    signal,
    Database
  });
  return { verified: true, manifest_version: manifest.version, files_verified: manifest.files.length };
}

module.exports = Object.freeze({
  isEncryptedArchiveReceipt,
  verifySurvivingArchiveRestoreEquivalentAsync
});
