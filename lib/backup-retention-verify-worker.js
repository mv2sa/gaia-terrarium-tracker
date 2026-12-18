'use strict';

const defaultCrypto = require('node:crypto');
const DefaultDatabase = require('better-sqlite3');
const { iterateZipEntries, readZipEntryBuffer } = require('./archive-helper');
const {
  parseSelectiveManifestBytes,
  validateSelectiveManifest
} = require('./backup-manifest-v2-validation');
const {
  validateRestoreTerrariumIds,
  assertRestoreManifestPathAllowed
} = require('./restore-preview');
const { readSelectiveArchivedRegistry } = require('./restore-selective-registry');
const { cameraConfigurationValidation } = require('./camera-filename');
const { bioactiveState } = require('./bioactive');
const { canonicalizeBaseline } = require('./legacy-baseline-classifier');
const { requiresRestoreBaseline } = require('./restore-job/zone-policy');
const {
  residentCareTerrarium,
  validateCareRestorePlan
} = require('./resident-care-backup');
const { validateAuthorityScope } = require('./backup-sensor-authority-restore');
const { validateDlaManifest, manifestBytes } = require('./sensor-authority-dla/archive-manifest');
const { COMPANION_PATH, MANIFEST_PATH } = require('./sensor-authority-dla/archive-contract');
const { createDlaTableReader } = require('./sensor-authority-dla/chunks');
const { createDlaSchema, validateDlaSchema } = require('./sensor-authority-dla/schema');
const { validateDlaClosure } = require('./sensor-authority-dla/validate');
const { hashOverallRoot } = require('./sensor-authority-dla/evidence');
const { parseBoundedCompanionDocumentV10 } = require('./sensor-logical-series-v2-canonical');

const DEFAULT_MAX_DLA_ROWS = 1000000;
const DEFAULT_MAX_DLA_PAGES = 65536; // 65536 * 4 KiB = 256 MiB SQLite memory ceiling
const MAX_SPEC_BYTES = 8 * 1024 * 1024;
const BASELINE_JSON_PATH_RE = /^notes\/([^/]+)\/enclosure_baseline\.json$/;
const BASELINE_JOURNAL_SEGMENT_RE = /^(?:enclosure_baseline\.json)\.(?:lifecycle-(?:journals|replays)|restore-repair-journals)$/i;
const FS_CONSTANTS = require('node:fs').constants;
const throwEnoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
const NO_HOST_FS = new Proxy(Object.freeze({ constants: FS_CONSTANTS }), {
  get(target, prop) {
    return prop === 'constants' ? target.constants : throwEnoent;
  }
});

function hasForbiddenJournalSegment(name) {
  return typeof name === 'string' && name.split('/').some(part => BASELINE_JOURNAL_SEGMENT_RE.test(part));
}

async function consumeEntryStream({ readStream, maxBytes, crypto }) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of readStream) {
    size += chunk.length;
    if (size > maxBytes) {
      readStream.destroy();
      throw Object.assign(new Error('entry exceeds max bytes'), { code: 'ARCHIVE_CORRUPT' });
    }
    hash.update(chunk);
  }
  return { size, sha256: hash.digest('hex') };
}

async function scanArchiveEntries({ archiveSource, limits, crypto = defaultCrypto, maxSpecBytes = MAX_SPEC_BYTES }) {
  const entryNames = [];
  const seenNames = new Set();
  const entryDigests = Object.create(null);
  const authorityEntries = [];
  let specMetadataBytes = 1024;
  let totalBytes = 0;
  for await (const entry of iterateZipEntries(archiveSource, { limits, rejectSymlinks: true })) {
    if (entry.isEncrypted) {
      throw Object.assign(new Error('encrypted archive'), { code: 'ENCRYPTED_ARCHIVE' });
    }
    if (entry.isDirectory || seenNames.has(entry.name) || hasForbiddenJournalSegment(entry.name)) {
      throw Object.assign(new Error('invalid archive entry'), { code: 'ARCHIVE_CORRUPT' });
    }
    const quotedNameBytes = Buffer.byteLength(JSON.stringify(entry.name), 'utf8');
    specMetadataBytes += (quotedNameBytes + 1) + (quotedNameBytes + 96) +
      (entry.name.startsWith('sensor-authority/') ? (quotedNameBytes + 112) : 0);
    if (specMetadataBytes > maxSpecBytes) {
      throw Object.assign(new Error('archive metadata budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
    }
    seenNames.add(entry.name);
    entryNames.push(entry.name);
    const streamed = await consumeEntryStream({
      readStream: await entry.openReadStream(),
      maxBytes: limits.maxEntryBytes,
      crypto
    });
    totalBytes += streamed.size;
    if (totalBytes > limits.maxTotalBytes) {
      throw Object.assign(new Error('archive total bytes exceeded'), { code: 'ARCHIVE_CORRUPT' });
    }
    entryDigests[entry.name] = { size: streamed.size, sha256: streamed.sha256 };
    if (entry.name.startsWith('sensor-authority/')) {
      authorityEntries.push({ path: entry.name, size: streamed.size, sha256: streamed.sha256 });
    }
  }
  if (!Object.hasOwn(entryDigests, 'backup-manifest.json')) {
    throw Object.assign(new Error('missing manifest'), { code: 'MANIFEST_INVALID' });
  }
  return { entryNames, entryDigests, authorityEntries };
}

function countNewlines(buf) {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) count++;
  }
  return count;
}

async function runManifestRegistryAndCareValidation({
  archiveSource,
  entryNames = [],
  entryDigests = {},
  limits,
  authorityEnabled = true,
  installationTimezone = 'Etc/UTC'
}) {
  const safeDigests = Object.assign(Object.create(null), entryDigests || {});
  const outerManifestBuf = await readZipEntryBuffer(archiveSource, 'backup-manifest.json', { limits });
  const manifest = parseSelectiveManifestBytes(outerManifestBuf);
  const sensorAuthCat = Array.isArray(manifest?.categories)
    ? manifest.categories.find(c => c?.id === 'sensor_authority') : null;
  const sensorAuthorityArchiveEnabled = manifest?.sensor_authority !== null ||
    Boolean(sensorAuthCat && (sensorAuthCat.status !== 'unavailable' || sensorAuthCat.reason !== undefined));
  const validated = validateSelectiveManifest(manifest, entryNames, outerManifestBuf.length, {
    sensorAuthorityArchiveEnabled
  });
  if (!validated.valid) {
    throw Object.assign(new Error('invalid selective manifest'), { code: 'MANIFEST_INVALID' });
  }
  const val = validated.value;
  validateRestoreTerrariumIds(val);
  for (const file of val.files) {
    assertRestoreManifestPathAllowed(file.path, val);
    const actual = Object.hasOwn(safeDigests, file.path) ? safeDigests[file.path] : null;
    if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) {
      throw Object.assign(new Error('file digest mismatch'), { code: 'CHECKSUM_MISMATCH' });
    }
  }
  const includesCore = Array.isArray(val.selection?.categories) && val.selection.categories.includes('core');
  if (includesCore || val.files.some(f => f.path === 'notes/terrariums.json')) {
    const archivedRegistry = await readSelectiveArchivedRegistry(archiveSource, val, { limits });
    const camValidation = cameraConfigurationValidation([], archivedRegistry.terrariums);
    if (camValidation) {
      throw Object.assign(new Error('invalid camera registry configuration'), { code: 'CAMERA_PREFIX_REQUIRED' });
    }
  }

  const parsedGeneratedMs = Date.parse(val.generated_at);
  const migrationInstant = Number.isFinite(parsedGeneratedMs)
    ? new Date(parsedGeneratedMs).toISOString() : val.generated_at;

  const entryCache = new Map();
  const readIncoming = async entryPath => {
    if (entryCache.has(entryPath)) return entryCache.get(entryPath);
    if (!Object.hasOwn(safeDigests, entryPath)) return Buffer.alloc(0);
    const buf = await readZipEntryBuffer(archiveSource, entryPath, { limits });
    entryCache.set(entryPath, buf);
    return buf;
  };

  const baselineIds = new Set();
  const careAndBaselineFiles = [];
  const careTerrariumIds = new Set();
  for (const file of val.files) {
    const baseMatch = BASELINE_JSON_PATH_RE.exec(file.path);
    if (baseMatch) {
      baselineIds.add(baseMatch[1]);
      careAndBaselineFiles.push(file);
      const buf = await readIncoming(file.path);
      const value = JSON.parse(buf.toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || !bioactiveState(value).valid) {
        throw Object.assign(new Error('invalid baseline'), { code: 'BASELINE_INVALID' });
      }
      if (authorityEnabled) {
        canonicalizeBaseline(value, {
          installationTimezone: installationTimezone || 'Etc/UTC',
          migrationInstant
        });
      }
    } else {
      const cId = residentCareTerrarium(file.path);
      if (cId) {
        careTerrariumIds.add(cId);
        careAndBaselineFiles.push(file);
      }
    }
  }

  if (careTerrariumIds.size > 0) {
    const presentPaths = new Set(careAndBaselineFiles.map(f => f.path));
    for (const id of new Set([...baselineIds, ...careTerrariumIds])) {
      for (const rel of [
        `notes/${id}/enclosure_baseline.json`,
        `notes/${id}/care/resident-weights.jsonl`,
        `notes/${id}/care/resident-lengths.jsonl`
      ]) {
        if (!presentPaths.has(rel)) {
          presentPaths.add(rel);
          careAndBaselineFiles.push({ path: rel });
        }
      }
    }
    await validateCareRestorePlan({
      fs: NO_HOST_FS,
      files: careAndBaselineFiles,
      notesDir: '/',
      fileTargetPath: (_notesDir, relPath) => relPath,
      readIncoming
    });
  }

  if (authorityEnabled && includesCore && Array.isArray(val.terrariums)) {
    for (const item of val.terrariums) {
      if (requiresRestoreBaseline(item) && !baselineIds.has(item.id)) {
        throw Object.assign(new Error('missing required baseline'), { code: 'BASELINE_MISSING' });
      }
    }
  }

  return val;
}

async function runDlaValidation({
  archiveSource,
  dlaManifest,
  companionPath,
  limits,
  maxRows = DEFAULT_MAX_DLA_ROWS,
  maxBytes = 1024 * 1024 * 1024,
  maxPages = DEFAULT_MAX_DLA_PAGES,
  Database = DefaultDatabase
}) {
  let totalDeclaredRows = 0;
  let totalDeclaredBytes = 0;
  for (const table of dlaManifest.tables) {
    totalDeclaredRows += table.rows;
    if (totalDeclaredRows > maxRows) {
      throw Object.assign(new Error('DLA row budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
    }
    for (const chunk of table.chunks) {
      totalDeclaredBytes += chunk.size;
      if (totalDeclaredBytes > maxBytes) {
        throw Object.assign(new Error('DLA byte budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
      }
    }
  }

  const companionBytes = await readZipEntryBuffer(archiveSource, companionPath, { limits });
  const companionDoc = parseBoundedCompanionDocumentV10(companionBytes, limits.maxEntryBytes).value;
  const pageCap = Math.max(16, Math.trunc(maxPages));
  const db = new Database(':memory:');
  try {
    db.pragma(`max_page_count = ${pageCap}`);
    try {
      createDlaSchema(db);
      db.exec('BEGIN IMMEDIATE');
      db.pragma('defer_foreign_keys = ON');
      let actualBytes = 0;
      let actualRows = 0;
      for (const table of dlaManifest.tables) {
        const reader = createDlaTableReader({ database: db, table, limits });
        for (const chunk of table.chunks) {
          const chunkBuf = await readZipEntryBuffer(archiveSource, chunk.path, { limits });
          actualBytes += chunkBuf.length;
          if (actualBytes > maxBytes) {
            throw Object.assign(new Error('DLA byte budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
          }
          actualRows += countNewlines(chunkBuf);
          if (actualRows > maxRows) {
            throw Object.assign(new Error('DLA row budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
          }
          reader.readChunk(chunk, [chunkBuf]);
        }
        reader.finish();
      }
      const overallRoot = hashOverallRoot(dlaManifest.tables.map(t => ({
        tableName: t.source, rowCount: t.rows, tableRoot: t.root
      })));
      if (overallRoot !== dlaManifest.dla_root) {
        throw Object.assign(new Error('DLA overall root mismatch'), { code: 'DLA_ARCHIVE_INVALID' });
      }
      validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
      validateDlaClosure(db, {
        knownTerrariums: dlaManifest.context.terrariums,
        companionMemberships: companionDoc.memberships
      });
      db.exec('COMMIT');
      return { ok: true, rows: actualRows, bytes: actualBytes };
    } catch (dbErr) {
      if (dbErr?.code === 'INVENTORY_BUDGET_EXCEEDED') throw dbErr;
      if (dbErr?.code === 'SQLITE_FULL' ||
          /database or disk is full/i.test(String(dbErr?.message || ''))) {
        throw Object.assign(new Error('DLA memory page budget exceeded'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
      }
      throw dbErr;
    }
  } finally {
    try { db.close(); } catch (_) { /* best effort */ }
  }
}

async function runArchiveHeavyValidation({
  archiveSource,
  entryNames = null,
  entryDigests = null,
  authorityEntries = null,
  limits,
  maxRows = DEFAULT_MAX_DLA_ROWS,
  maxBytes = 1024 * 1024 * 1024,
  maxPages = DEFAULT_MAX_DLA_PAGES,
  maxSpecBytes = MAX_SPEC_BYTES,
  authorityEnabled = true,
  installationTimezone = 'Etc/UTC',
  Database = DefaultDatabase
}) {
  let resolvedNames = entryNames;
  let resolvedDigests = entryDigests;
  let resolvedAuthority = authorityEntries;
  if (!Array.isArray(resolvedNames) || !resolvedDigests || typeof resolvedDigests !== 'object') {
    const scanned = await scanArchiveEntries({ archiveSource, limits, maxSpecBytes });
    resolvedNames = scanned.entryNames;
    resolvedDigests = scanned.entryDigests;
    resolvedAuthority = scanned.authorityEntries;
  }
  if (!Array.isArray(resolvedAuthority)) resolvedAuthority = [];
  const val = await runManifestRegistryAndCareValidation({
    archiveSource, entryNames: resolvedNames, entryDigests: resolvedDigests,
    limits, authorityEnabled, installationTimezone
  });
  if (val.sensor_authority !== null && val.sensor_authority !== undefined) {
    validateAuthorityScope(val);
    const dlaManifest = val.sensor_authority;
    const innerManifestBuf = await readZipEntryBuffer(archiveSource, MANIFEST_PATH, { limits });
    if (!innerManifestBuf.equals(manifestBytes(dlaManifest))) {
      throw Object.assign(new Error('inner DLA manifest mismatch'), { code: 'DLA_ARCHIVE_INVALID' });
    }
    validateDlaManifest(dlaManifest, { limits, entries: resolvedAuthority });
    if (!Object.hasOwn(resolvedDigests, COMPANION_PATH)) {
      throw Object.assign(new Error('missing companion'), { code: 'DLA_ARCHIVE_INVALID' });
    }
    await runDlaValidation({
      archiveSource, dlaManifest, companionPath: COMPANION_PATH, limits, maxRows, maxBytes, maxPages, Database
    });
  }
  return { verified: true, manifest_version: val.version, files_verified: val.files.length };
}

async function runCliFromStreams({ stdin = process.stdin, stdout = process.stdout, archiveSource = '/proc/self/fd/3' } = {}) {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      size += buf.length;
      if (size > MAX_SPEC_BYTES) {
        throw Object.assign(new Error('spec too large'), { code: 'INVENTORY_BUDGET_EXCEEDED' });
      }
      chunks.push(buf);
    }
    const spec = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw Object.assign(new Error('invalid verify spec'), { code: 'VERIFY_FAILED' });
    }
    const result = await runArchiveHeavyValidation({ ...spec, archiveSource });
    stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'VERIFY_FAILED';
    stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
    return 1;
  }
}

if (require.main === module) {
  runCliFromStreams().then(code => { process.exitCode = code; });
}

module.exports = Object.freeze({
  DEFAULT_MAX_DLA_ROWS,
  DEFAULT_MAX_DLA_PAGES,
  MAX_SPEC_BYTES,
  runManifestRegistryAndCareValidation,
  runDlaValidation,
  runArchiveHeavyValidation,
  runCliFromStreams
});
