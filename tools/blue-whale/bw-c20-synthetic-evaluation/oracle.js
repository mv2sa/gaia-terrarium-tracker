'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { expectedSourceRows, expectedTableBytes, verifySourceSchema } = require('./source-oracle');
const specData = require('../../../lib/sensor-authority-dla/spec.json');
const TABLES = Object.freeze(Object.keys(specData.tables).filter(name => specData.tables[name].action === 'include'));
const { SECRET_CANARY } = require('./fixtures');
const { normalizePath } = require('./safety');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const DROPPED_TABLES = Object.freeze(
  Object.keys(specData.tables).filter(t => specData.tables[t].action === 'drop')
);

function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256OfFile(filePath) {
  const content = fs.readFileSync(filePath);
  return sha256OfBuffer(content);
}

function verifyPngStructure(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return false;

  let offset = 8;
  let hasIhdr = false;
  let hasIend = false;
  let hasText = false;

  while (offset + 8 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.toString('latin1', offset + 4, offset + 8);
    offset += 8;

    if (chunkType === 'IHDR') hasIhdr = true;
    if (chunkType === 'IEND') hasIend = true;
    if (chunkType === 'tEXt') hasText = true;

    offset += chunkLen + 4; // skip data + 4 bytes CRC
  }

  return hasIhdr && hasIend && hasText;
}

function buildIndependentExpectedInventory({
  appDir,
  mediaDir,
  db,
  obsFixture,
  phase = 'seed',
  phaseChanges = null
}) {
  const inventory = {
    phase,
    files: {},
    fileCount: 0,
    totalBytes: 0
  };

  function addFile(relPath, contentBuf, mtimeMs = null) {
    const normRel = normalizePath(relPath).replace(/^\/+/, '');
    const hash = sha256OfBuffer(contentBuf);
    inventory.files[normRel] = {
      relPath: normRel,
      size: contentBuf.length,
      sha256: hash,
      mtimeMs: mtimeMs !== null ? Math.floor(mtimeMs) : null
    };
    inventory.fileCount++;
    inventory.totalBytes += contentBuf.length;
  }

  // 1. Care logs
  const weightsPath = path.join(appDir, 'care', 'resident-weights.jsonl');
  if (fs.existsSync(weightsPath)) {
    addFile('care/resident-weights.jsonl', fs.readFileSync(weightsPath));
  }
  const lengthsPath = path.join(appDir, 'care', 'resident-lengths.jsonl');
  if (fs.existsSync(lengthsPath)) {
    addFile('care/resident-lengths.jsonl', fs.readFileSync(lengthsPath));
  }

  // 2. Observations
  if (obsFixture && obsFixture.expectedKeptBytes) {
    let obsBytes = obsFixture.expectedKeptBytes;
    if (phase === 'smallchange' && phaseChanges?.newObservationBytes) {
      obsBytes = Buffer.concat([obsBytes, phaseChanges.newObservationBytes]);
    }
    addFile('N/terra/observations/2026-10-01-observations.jsonl', obsBytes);
  }

  // 3. Resident profiles
  const profilePath = path.join(appDir, 'R', 'terra', 'synthetic-resident-1.json');
  if (fs.existsSync(profilePath)) {
    addFile('R/terra/synthetic-resident-1.json', fs.readFileSync(profilePath));
  }

  // 4. Keeper continuity
  const continuityPath = path.join(appDir, 'N', 'keeper-continuity', 'events.json');
  if (fs.existsSync(continuityPath)) {
    addFile('N/keeper-continuity/events.json', fs.readFileSync(continuityPath));
  }

  // 5. Sensor Authority 41 Tables from independent DB state
  if (db) {
    for (const tableName of TABLES) {
      const rows = expectedSourceRows(db, tableName);
      const lines = [];

      for (const row of rows) {
        lines.push(JSON.stringify(row));
      }

      const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
      addFile(`sensor-authority/${tableName}.jsonl`, Buffer.from(content, 'utf8'));
    }
  }

  // 6. Media Files
  if (mediaDir && fs.existsSync(mediaDir)) {
    const normMediaBase = normalizePath(path.resolve(mediaDir));
    function walkMedia(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkMedia(full);
        } else if (entry.isFile() && entry.name.endsWith('.png')) {
          const rel = normalizePath(full).slice(normMediaBase.length + 1);
          const stat = fs.statSync(full);
          const buf = fs.readFileSync(full);
          addFile(`media/${rel}`, buf, stat.mtimeMs);
        }
      }
    }
    walkMedia(normMediaBase);
  }

  return inventory;
}

function verifyRestoredTree({
  restoredDir,
  expectedInventory,
  mtimeToleranceMs = 2000,
  verifyMediaMetadata = true
}) {
  const normRestored = normalizePath(path.resolve(restoredDir));
  const expectedFiles = expectedInventory.files || {};
  const foundRelPaths = new Set();

  const missingFiles = [];
  const extraFiles = [];
  const mismatchedFiles = [];
  const canaryLeaks = [];
  const mtimeMismatches = [];
  const mediaValidationFailures = [];
  let matchedFiles = 0;

  function walk(currentDir) {
    if (!fs.existsSync(currentDir)) return;
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const normFull = normalizePath(fullPath);
        const relPath = normFull.slice(normRestored.length + 1);

        // Ignore internal engine or timestamp markers (.writer-clock-marker)
        if (entry.name.startsWith('.writer-clock-marker')) continue;

        foundRelPaths.add(relPath);
        const content = fs.readFileSync(fullPath);
        const stat = fs.statSync(fullPath);

        // Security invariant: Canary marker must never appear in restored output
        if (content.includes(Buffer.from(SECRET_CANARY))) {
          canaryLeaks.push(relPath);
        }

        const expected = expectedFiles[relPath];
        if (!expected) {
          extraFiles.push(relPath);
          continue;
        }

        const actualHash = sha256OfBuffer(content);
        if (content.length !== expected.size || actualHash !== expected.sha256) {
          mismatchedFiles.push({
            relPath,
            expectedSize: expected.size,
            actualSize: content.length,
            expectedSha: expected.sha256,
            actualSha: actualHash
          });
          continue;
        }

        // Verify media metadata and mtimes if applicable
        if (relPath.endsWith('.png')) {
          if (verifyMediaMetadata && !verifyPngStructure(content)) {
            mediaValidationFailures.push(relPath);
          }
          if (expected.mtimeMs !== null) {
            const diff = Math.abs(stat.mtimeMs - expected.mtimeMs);
            if (diff > mtimeToleranceMs) {
              mtimeMismatches.push({
                relPath,
                expectedMtimeMs: expected.mtimeMs,
                actualMtimeMs: stat.mtimeMs,
                diffMs: diff
              });
            }
          }
        }

        matchedFiles++;
      }
    }
  }

  walk(normRestored);

  for (const expRelPath of Object.keys(expectedFiles)) {
    if (!foundRelPaths.has(expRelPath)) {
      missingFiles.push(expRelPath);
    }
  }

  const ok = missingFiles.length === 0 &&
             extraFiles.length === 0 &&
             mismatchedFiles.length === 0 &&
             canaryLeaks.length === 0 &&
             mtimeMismatches.length === 0 &&
             mediaValidationFailures.length === 0;

  return {
    ok,
    matchedFiles,
    totalExpected: Object.keys(expectedFiles).length,
    missingFiles,
    extraFiles,
    mismatchedFiles,
    canaryLeaks,
    mtimeMismatches,
    mediaValidationFailures
  };
}

function verifySourceToRestored({
  sourceDb,
  sourceAppDir,
  mediaDir,
  restoredDir,
  obsFixture,
  mtimeToleranceMs = 2000
}) {
  const normRestored = normalizePath(path.resolve(restoredDir));
  const normSourceApp = normalizePath(path.resolve(sourceAppDir));
  const normMedia = mediaDir ? normalizePath(path.resolve(mediaDir)) : null;

  const result = {
    ok: true,
    table_accounting: {
      total_included_tables: TABLES.length,
      populated_included_tables: [],
      empty_included_tables: [],
      total_dropped_tables: DROPPED_TABLES.length,
      dropped_tables_source_counts: [],
      dropped_tables_absent_confirmed: true
    },
    matched_files: 0,
    total_expected: 0,
    missing_files: [],
    mismatched_files: [],
    canary_leaks: [],
    mtime_mismatches: [],
    media_failures: [],
    dropped_tables_leaks: []
  };

  const expectedFiles = new Map();
  verifySourceSchema(sourceDb);

  // 1. Account for and compare all 41 included tables directly from sourceDb
  for (const tableName of TABLES) {
    const rowCount = sourceDb.prepare(`SELECT count(*) as c FROM "${tableName}"`).get().c;
    if (rowCount > 0) {
      result.table_accounting.populated_included_tables.push({ table: tableName, count: rowCount });
    } else {
      result.table_accounting.empty_included_tables.push(tableName);
    }

    const contentBuf = expectedTableBytes(sourceDb, tableName);

    expectedFiles.set(`sensor-authority/${tableName}.jsonl`, {
      expectedBytes: contentBuf,
      expectedSha: sha256OfBuffer(contentBuf),
      expectedMtimeMs: null,
      isMedia: false
    });
  }

  // 2. Account for and verify all 6 dropped tables from sourceDb are absent in restoredDir
  for (const droppedTable of DROPPED_TABLES) {
    const sourceCount = sourceDb.prepare(`SELECT count(*) as c FROM "${droppedTable}"`).get().c;
    result.table_accounting.dropped_tables_source_counts.push({ table: droppedTable, count: sourceCount });

    const droppedFilePath = path.join(normRestored, 'sensor-authority', `${droppedTable}.jsonl`);
    if (fs.existsSync(droppedFilePath)) {
      result.dropped_tables_leaks.push(droppedTable);
      result.table_accounting.dropped_tables_absent_confirmed = false;
    }
  }

  // 3. Care logs directly from sourceAppDir
  for (const careFile of ['care/resident-weights.jsonl', 'care/resident-lengths.jsonl']) {
    const fullSource = path.join(normSourceApp, careFile);
    if (fs.existsSync(fullSource)) {
      const buf = fs.readFileSync(fullSource);
      expectedFiles.set(careFile, {
        expectedBytes: buf,
        expectedSha: sha256OfBuffer(buf),
        expectedMtimeMs: null,
        isMedia: false
      });
    }
  }

  // 4. Observations from recipe expectedKeptBytes
  if (obsFixture && obsFixture.expectedKeptBytes) {
    const obsRel = 'N/terra/observations/2026-10-01-observations.jsonl';
    expectedFiles.set(obsRel, {
      expectedBytes: obsFixture.expectedKeptBytes,
      expectedSha: sha256OfBuffer(obsFixture.expectedKeptBytes),
      expectedMtimeMs: null,
      isMedia: false
    });
  }

  // 5. Resident profile directly from sourceAppDir
  const profileRel = 'R/terra/synthetic-resident-1.json';
  const fullProfile = path.join(normSourceApp, profileRel);
  if (fs.existsSync(fullProfile)) {
    const buf = fs.readFileSync(fullProfile);
    expectedFiles.set(profileRel, {
      expectedBytes: buf,
      expectedSha: sha256OfBuffer(buf),
      expectedMtimeMs: null,
      isMedia: false
    });
  }

  // 6. Keeper continuity directly from sourceAppDir
  const contRel = 'N/keeper-continuity/events.json';
  const fullCont = path.join(normSourceApp, contRel);
  if (fs.existsSync(fullCont)) {
    const buf = fs.readFileSync(fullCont);
    expectedFiles.set(contRel, {
      expectedBytes: buf,
      expectedSha: sha256OfBuffer(buf),
      expectedMtimeMs: null,
      isMedia: false
    });
  }

  // 7. Media files directly from mediaDir
  if (normMedia && fs.existsSync(normMedia)) {
    function walkMedia(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walkMedia(full);
        } else if (ent.isFile() && ent.name.endsWith('.png')) {
          const rel = normalizePath(full).slice(normMedia.length + 1);
          const buf = fs.readFileSync(full);
          const stat = fs.statSync(full);
          expectedFiles.set(`media/${rel}`, {
            expectedBytes: buf,
            expectedSha: sha256OfBuffer(buf),
            expectedMtimeMs: stat.mtimeMs,
            isMedia: true
          });
        }
      }
    }
    walkMedia(normMedia);
  }

  result.total_expected = expectedFiles.size;
  const foundRelPaths = new Set();

  function walkRestored(dir) {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walkRestored(full);
      } else if (ent.isFile()) {
        const normFull = normalizePath(full);
        const rel = normFull.slice(normRestored.length + 1);
        if (ent.name.startsWith('.writer-clock-marker')) continue;

        foundRelPaths.add(rel);
        const content = fs.readFileSync(full);
        const stat = fs.statSync(full);

        // Canary security check
        if (content.includes(Buffer.from(SECRET_CANARY))) {
          result.canary_leaks.push(rel);
        }

        const expected = expectedFiles.get(rel);
        if (!expected) {
          result.missing_files.push(`UNEXPECTED_EXTRA: ${rel}`);
          continue;
        }

        const actualHash = sha256OfBuffer(content);
        if (content.length !== expected.expectedBytes.length || actualHash !== expected.expectedSha) {
          result.mismatched_files.push({
            relPath: rel,
            expectedSize: expected.expectedBytes.length,
            actualSize: content.length,
            expectedSha: expected.expectedSha,
            actualSha: actualHash
          });
          continue;
        }

        if (expected.isMedia) {
          if (!verifyPngStructure(content)) {
            result.media_failures.push(rel);
          }
          if (expected.expectedMtimeMs !== null) {
            const diff = Math.abs(stat.mtimeMs - expected.expectedMtimeMs);
            if (diff > mtimeToleranceMs) {
              result.mtime_mismatches.push({
                relPath: rel,
                expectedMtimeMs: expected.expectedMtimeMs,
                actualMtimeMs: stat.mtimeMs,
                diffMs: diff
              });
            }
          }
        }

        result.matched_files++;
      }
    }
  }

  walkRestored(normRestored);

  for (const expRel of expectedFiles.keys()) {
    if (!foundRelPaths.has(expRel)) {
      result.missing_files.push(expRel);
    }
  }

  result.ok = result.missing_files.length === 0 &&
              result.mismatched_files.length === 0 &&
              result.canary_leaks.length === 0 &&
              result.mtime_mismatches.length === 0 &&
              result.media_failures.length === 0 &&
              result.dropped_tables_leaks.length === 0 &&
              result.table_accounting.dropped_tables_absent_confirmed === true;

  return result;
}

module.exports = {
  TABLES,
  DROPPED_TABLES,
  sha256OfBuffer,
  sha256OfFile,
  verifyPngStructure,
  buildIndependentExpectedInventory,
  verifyRestoredTree,
  verifySourceToRestored
};
