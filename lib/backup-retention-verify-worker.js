'use strict';

const DefaultDatabase = require('better-sqlite3');
const { readZipEntryBuffer } = require('./archive-helper');
const { bioactiveState } = require('./bioactive');
const { classifyBaseline } = require('./legacy-baseline-classifier');
const {
  validateRestorePreferences,
  validateRestoreCareLedger
} = require('./resident-care-backup');
const { createDlaTableReader } = require('./sensor-authority-dla/chunks');
const { createDlaSchema, validateDlaSchema } = require('./sensor-authority-dla/schema');
const { validateDlaClosure } = require('./sensor-authority-dla/validate');
const { hashOverallRoot } = require('./sensor-authority-dla/evidence');
const { parseBoundedCompanionDocumentV10 } = require('./sensor-logical-series-v2-canonical');

const DEFAULT_MAX_DLA_ROWS = 1000000;
const DEFAULT_MAX_DLA_PAGES = 65536; // 65536 * 4 KiB = 256 MiB SQLite memory ceiling
const MAX_SPEC_BYTES = 4 * 1024 * 1024;

function countNewlines(buf) {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 10) count++;
  }
  return count;
}

async function runBaselineValidationFromArchive({ archiveSource, baselinePaths = {}, limits }) {
  const baselineCache = new Map();
  for (const [terrariumId, entryPath] of Object.entries(baselinePaths)) {
    const buf = await readZipEntryBuffer(archiveSource, entryPath, { limits });
    const value = JSON.parse(buf.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !bioactiveState(value).valid) {
      throw Object.assign(new Error('invalid baseline'), { code: 'BASELINE_INVALID' });
    }
    const classified = classifyBaseline(value);
    if (classified.kind === 'unsupported' || classified.kind === 'malformed') {
      throw Object.assign(new Error('unsupported or malformed baseline'), { code: 'BASELINE_INVALID' });
    }
    baselineCache.set(terrariumId, buf);
  }
  return baselineCache;
}

async function runCareValidationFromArchive({
  archiveSource, careEntries = [], baselinePaths = {}, baselineCache = new Map(), limits
}) {
  async function loadBaseline(terrariumId) {
    if (baselineCache.has(terrariumId)) return baselineCache.get(terrariumId);
    const entryPath = baselinePaths[terrariumId];
    const buf = entryPath ? await readZipEntryBuffer(archiveSource, entryPath, { limits }) : Buffer.alloc(0);
    baselineCache.set(terrariumId, buf);
    return buf;
  }

  for (const item of careEntries) {
    const bytes = await readZipEntryBuffer(archiveSource, item.path, { limits });
    if (item.kind === 'weight_pref') {
      validateRestorePreferences(bytes, 'weight');
    } else if (item.kind === 'length_pref') {
      validateRestorePreferences(bytes, 'length');
    } else if (item.kind === 'weight_ledger' && bytes.length) {
      const baselineBytes = await loadBaseline(item.terrariumId);
      validateRestoreCareLedger(bytes, item.terrariumId, baselineBytes, 'weight');
    } else if (item.kind === 'length_ledger' && bytes.length) {
      const baselineBytes = await loadBaseline(item.terrariumId);
      validateRestoreCareLedger(bytes, item.terrariumId, baselineBytes, 'length');
    }
  }
  return { ok: true, careEntriesVerified: careEntries.length };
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
      const usedPages = db.pragma('page_count', { simple: true });
      if (dbErr?.code === 'SQLITE_FULL' ||
          /database or disk is full/i.test(String(dbErr?.message || '')) ||
          usedPages >= Math.max(1, pageCap - 16)) {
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
  careEntries = [],
  baselinePaths = {},
  dlaManifest = null,
  companionPath = null,
  limits,
  maxRows = DEFAULT_MAX_DLA_ROWS,
  maxBytes = 1024 * 1024 * 1024,
  maxPages = DEFAULT_MAX_DLA_PAGES,
  Database = DefaultDatabase
}) {
  const baselineCache = Object.keys(baselinePaths).length > 0
    ? await runBaselineValidationFromArchive({ archiveSource, baselinePaths, limits })
    : new Map();
  if (careEntries.length > 0) {
    await runCareValidationFromArchive({ archiveSource, careEntries, baselinePaths, baselineCache, limits });
  }
  if (dlaManifest) {
    await runDlaValidation({
      archiveSource, dlaManifest, companionPath, limits, maxRows, maxBytes, maxPages, Database
    });
  }
  return { ok: true };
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
  runBaselineValidationFromArchive,
  runCareValidationFromArchive,
  runDlaValidation,
  runArchiveHeavyValidation,
  runCliFromStreams
});
