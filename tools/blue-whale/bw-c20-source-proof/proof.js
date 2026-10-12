'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const specData = require('../../../lib/sensor-authority-dla/spec.json');
const { expectedSourceRows, verifySourceSchema } = require('../bw-c20-synthetic-evaluation/source-oracle');
const { independentTableRoot } = require('../bw-c20-synthetic-evaluation/baselines');
const { buildObservationFixture, SECRET_CANARY } = require('../bw-c20-synthetic-evaluation/fixtures');
const { createSafetyError, normalizePath } = require('../bw-c20-synthetic-evaluation/safety');
const { regularFile, rejectLinks, applicationCategory } = require('./integrity');

const INCLUDED_TABLES = Object.freeze(
  Object.keys(specData.tables).filter(t => specData.tables[t].action === 'include').sort()
);

const DROPPED_TABLES = Object.freeze(
  Object.keys(specData.tables).filter(t => specData.tables[t].action === 'drop').sort()
);

function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256OfFile(filePath) {
  const content = fs.readFileSync(filePath);
  return sha256OfBuffer(content);
}

function validateRestoreTraceMetrics(restoreRes, modality) {
  if (!restoreRes || !restoreRes.straceMetrics) {
    throw createSafetyError('RESTORE_TRACE_MISSING', `Strace metrics missing for ${modality} restore`);
  }

  const m = restoreRes.straceMetrics;
  if (m.status !== 'COMPLETE') {
    throw createSafetyError('RESTORE_TRACE_INCOMPLETE', `Restore trace status was ${m.status}, expected COMPLETE`);
  }

  if (m.mmap_source_detected) {
    throw createSafetyError('RESTORE_MMAP_DETECTED', `Forbidden source mmap detected during ${modality} restore`);
  }

  if (m.unparsed_source_calls > 0) {
    throw createSafetyError('RESTORE_UNPARSED_CALLS', `Unparsed source calls detected during ${modality} restore`);
  }

  if (m.source_reads_bytes !== 0) {
    throw createSafetyError('RESTORE_SOURCE_READS_NONZERO', `Restore read ${m.source_reads_bytes} bytes from source, expected 0`);
  }

  return {
    ok: true,
    sourceReadsBytes: m.source_reads_bytes,
    sourceMetadataCalls: m.source_metadata_calls || 0
  };
}

function verifySourceOracleIndependent({
  sourceDbPath,
  sourceAppDir,
  mediaDir,
  restoredDir,
  scale = 128,
  deltaOrdinal = 1,
  mtimeToleranceMs = 2000
} = {}) {
  const resolvedRestored = normalizePath(path.resolve(restoredDir));
  const resolvedSourceApp = normalizePath(path.resolve(sourceAppDir));
  const resolvedMedia = mediaDir ? normalizePath(path.resolve(mediaDir)) : null;

  const result = {
    ok: true,
    matchedFiles: 0,
    totalExpected: 0,
    missingFiles: [],
    mismatchedFiles: [],
    canaryLeaks: [],
    droppedTablesLeaks: [],
    mtimeMismatches: [],
    unexpectedFiles: [],
    missingSourceCategories: [],
    oracleDigest: null
  };

  const sourceDb = new Database(sourceDbPath, { readonly: true });
  sourceDb.pragma('mmap_size = 0');
  sourceDb.pragma('query_only = ON');

  try {
    verifySourceSchema(sourceDb);
    const expectedFiles = new Map();

    // 1. Verify all 41 included tables using independent spec-only SQL
    for (const tableName of INCLUDED_TABLES) {
      const rows = expectedSourceRows(sourceDb, tableName);
      const lines = rows.map(r => JSON.stringify(r));
      const contentBuf = Buffer.from(lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf8');

      expectedFiles.set(`sensor-authority/${tableName}.jsonl`, {
        buf: contentBuf,
        sha: sha256OfBuffer(contentBuf)
      });
    }

    // 2. Verify all 6 dropped tables MUST BE ABSENT
    for (const dropped of DROPPED_TABLES) {
      const droppedPath = path.join(resolvedRestored, 'sensor-authority', `${dropped}.jsonl`);
      if (fs.existsSync(droppedPath)) {
        result.droppedTablesLeaks.push(dropped);
        result.ok = false;
      }
    }

    // Enumerate positive source namespaces, never a fixed enclosure/profile list.
    const categoryCounts = { care: 0, profile: 0, continuity: 0, observations: 0 };
    const observationPaths = [];
    function sourceWalk(dir) {
      rejectLinks(dir);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        rejectLinks(full);
        if (entry.isDirectory()) { sourceWalk(full); continue; }
        if (!entry.isFile()) throw createSafetyError('ORACLE_UNSAFE_SOURCE', 'Special source entry refused');
        const rel = path.relative(resolvedSourceApp, full).replace(/\\/g, '/');
        let category;
        try { category = applicationCategory(rel); } catch (_) { continue; } // explicitly excluded source namespace
        regularFile(full);
        categoryCounts[category]++;
        if (category === 'observations') observationPaths.push(rel);
        else {
          const buf = fs.readFileSync(full);
          expectedFiles.set(rel, { buf, sha: sha256OfBuffer(buf) });
        }
      }
    }
    sourceWalk(resolvedSourceApp);
    for (const [category, count] of Object.entries(categoryCounts)) {
      if (!count) { result.missingSourceCategories.push(category); result.ok = false; }
    }

    // 6. Observations: Expected kept bytes from deterministic fixture RECIPE (not raw file)
    const seedObs = buildObservationFixture(scale);
    let expectedObsBuf = seedObs.expectedKeptBytes;

    for (let ord = 1; ord <= deltaOrdinal; ord++) {
      const newObsLine = JSON.stringify({
        resident_sighted: true,
        resident_confirmed: true,
        resident_notes: `delta cut ${ord} confirmed sighting`,
        timestamp: '2026-10-01T20:00:00.000Z'
      }) + '\n';
      expectedObsBuf = Buffer.concat([expectedObsBuf, Buffer.from(newObsLine, 'utf8')]);
    }
    if (observationPaths.length !== 1) {
      throw createSafetyError('ORACLE_RECIPE_SCOPE', 'This recipe requires exactly one observation stream');
    }
    expectedFiles.set(observationPaths[0], { buf: expectedObsBuf, sha: sha256OfBuffer(expectedObsBuf) });

    // 7. Media files
    if (resolvedMedia && fs.existsSync(resolvedMedia)) {
      function walkMedia(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          rejectLinks(full);
          if (ent.isDirectory()) {
            walkMedia(full);
          } else if (ent.isFile()) {
            const rel = path.relative(resolvedMedia, full).replace(/\\/g, '/');
            const buf = fs.readFileSync(full);
            const stat = regularFile(full);
            expectedFiles.set(`media/${rel}`, {
              buf,
              sha: sha256OfBuffer(buf),
              mtimeMs: Math.floor(stat.mtimeMs)
            });
          }
        }
      }
      walkMedia(resolvedMedia);
    }

    result.totalExpected = expectedFiles.size;
    function restoredWalk(dir) {
      rejectLinks(dir);
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        rejectLinks(full);
        if (entry.isDirectory()) { restoredWalk(full); continue; }
        regularFile(full);
        const rel = path.relative(resolvedRestored, full).replace(/\\/g, '/');
        if (!expectedFiles.has(rel)) { result.unexpectedFiles.push(rel); result.ok = false; }
        if (fs.readFileSync(full).includes(SECRET_CANARY)) { result.canaryLeaks.push(rel); result.ok = false; }
      }
    }
    restoredWalk(resolvedRestored);
    const sortedFileKeys = Array.from(expectedFiles.keys()).sort();
    const hashChain = crypto.createHash('sha256');

    // Compare each expected file against restored output
    for (const rel of sortedFileKeys) {
      const expected = expectedFiles.get(rel);
      const actualPath = path.join(resolvedRestored, rel);

      hashChain.update(`${rel}:${expected.sha}\n`);

      if (!fs.existsSync(actualPath)) {
        result.missingFiles.push(rel);
        result.ok = false;
        continue;
      }

      const actualBuf = fs.readFileSync(actualPath);
      const actualSha = sha256OfBuffer(actualBuf);

      if (actualSha !== expected.sha) {
        result.mismatchedFiles.push({
          rel,
          expectedSha: expected.sha,
          actualSha,
          expectedSize: expected.buf.length,
          actualSize: actualBuf.length
        });
        result.ok = false;
        continue;
      }

      // Check mtime tolerance for media files
      if (expected.mtimeMs !== undefined && expected.mtimeMs !== null) {
        const actualStat = fs.statSync(actualPath);
        const actualMtimeMs = Math.floor(actualStat.mtimeMs);
        if (Math.abs(actualMtimeMs - expected.mtimeMs) > mtimeToleranceMs) {
          result.mtimeMismatches.push({
            rel,
            expectedMtimeMs: expected.mtimeMs,
            actualMtimeMs
          });
          result.ok = false;
          continue;
        }
      }

      // Canary leak check
      if (actualBuf.includes(SECRET_CANARY)) {
        result.canaryLeaks.push(rel);
        result.ok = false;
      }

      result.matchedFiles++;
    }

    result.oracleDigest = hashChain.digest('hex');
    return result;
  } finally {
    sourceDb.close();
  }
}

function verifyClassARoots({ sourceDbPath, restoredDir }) {
  const sourceDb = new Database(sourceDbPath, { readonly: true });
  sourceDb.pragma('mmap_size = 0');

  try {
    const sourceTableRoots = {};
    let sourceTotalRows = 0;

    for (const table of INCLUDED_TABLES) {
      const root = independentTableRoot(sourceDb, table);
      const count = sourceDb.prepare(`SELECT count(*) as c FROM "${table}"`).get().c;
      sourceTableRoots[table] = { root, count };
      sourceTotalRows += count;
    }

    const overallSourceHash = crypto.createHash('sha256');
    for (const table of INCLUDED_TABLES) {
      overallSourceHash.update(`${table}:${sourceTableRoots[table].root}:${sourceTableRoots[table].count}\n`);
    }
    const sourceOverallRoot = overallSourceHash.digest('hex');

    return {
      ok: true,
      totalTables: INCLUDED_TABLES.length,
      totalRowsScanned: sourceTotalRows,
      sourceOverallRoot,
      tableRoots: sourceTableRoots
    };
  } finally {
    sourceDb.close();
  }
}

module.exports = {
  INCLUDED_TABLES,
  DROPPED_TABLES,
  sha256OfBuffer,
  sha256OfFile,
  validateRestoreTraceMetrics,
  verifySourceOracleIndependent,
  verifyClassARoots
};
