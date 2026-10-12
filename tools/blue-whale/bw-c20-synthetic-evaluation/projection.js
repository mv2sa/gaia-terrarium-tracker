'use strict';

const fs = require('fs');
const path = require('path');
const { TABLES, DESCRIPTORS } = require('../../../lib/sensor-authority-dla/archive-contract');
const { readSourceRows, validateSourceInventory } = require('../../../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { classifyObservationLineV2 } = require('../../../lib/backup-export-line-filter');
const { SECRET_CANARY } = require('./fixtures');
const { assertSafeContainedPath } = require('./safety');

const LINE_FEED = 0x0a;

function copyMeasuredFile(source, target) {
  // Explicit reads/writes keep copy_file_range/reflink operations out of the metered adapter.
  const bytes = fs.readFileSync(source);
  fs.writeFileSync(target, bytes, { mode: 0o600 });
}

function filterObservationBytes(inputBuf) {
  if (!Buffer.isBuffer(inputBuf)) {
    inputBuf = Buffer.from(inputBuf);
  }

  const keptChunks = [];
  let start = 0;
  const len = inputBuf.length;

  while (start < len) {
    const newlineIdx = inputBuf.indexOf(LINE_FEED, start);
    let lineBytes;
    let hasNewline = true;

    if (newlineIdx === -1) {
      lineBytes = inputBuf.subarray(start);
      hasNewline = false;
      start = len;
    } else {
      lineBytes = inputBuf.subarray(start, newlineIdx);
      start = newlineIdx + 1;
    }

    const classification = classifyObservationLineV2(lineBytes);
    if (!classification.drop) {
      keptChunks.push(lineBytes);
      if (hasNewline) {
        keptChunks.push(Buffer.from([LINE_FEED]));
      }
    }
  }

  return Buffer.concat(keptChunks);
}

function projectApplicationFiles({ sourceAppDir, targetDir }) {
  fs.mkdirSync(targetDir, { mode: 0o700, recursive: true });

  const careSource = path.join(sourceAppDir, 'care');
  const careTarget = path.join(targetDir, 'care');
  if (fs.existsSync(careSource)) {
    fs.mkdirSync(careTarget, { mode: 0o700, recursive: true });
    for (const file of fs.readdirSync(careSource)) {
      if (file.endsWith('.jsonl')) {
        const srcFile = path.join(careSource, file);
        const destFile = path.join(careTarget, file);
        copyMeasuredFile(srcFile, destFile);
      }
    }
  }

  // Daily observations under N/<tid>/observations/
  const nSource = path.join(sourceAppDir, 'N');
  if (fs.existsSync(nSource)) {
    for (const tid of fs.readdirSync(nSource)) {
      if (tid === 'keeper-continuity') continue;
      const obsSourceDir = path.join(nSource, tid, 'observations');
      if (fs.existsSync(obsSourceDir)) {
        const obsTargetDir = path.join(targetDir, 'N', tid, 'observations');
        fs.mkdirSync(obsTargetDir, { mode: 0o700, recursive: true });
        for (const file of fs.readdirSync(obsSourceDir)) {
          if (file.endsWith('.jsonl')) {
            const rawBytes = fs.readFileSync(path.join(obsSourceDir, file));
            const filtered = filterObservationBytes(rawBytes);
            fs.writeFileSync(path.join(obsTargetDir, file), filtered, { mode: 0o600 });
          }
        }
      }
    }
  }

  // Resident profiles under R/<tid>/
  const rSource = path.join(sourceAppDir, 'R');
  if (fs.existsSync(rSource)) {
    for (const tid of fs.readdirSync(rSource)) {
      const tidSource = path.join(rSource, tid);
      const tidTarget = path.join(targetDir, 'R', tid);
      fs.mkdirSync(tidTarget, { mode: 0o700, recursive: true });
      for (const file of fs.readdirSync(tidSource)) {
        if (file.endsWith('.json')) {
          copyMeasuredFile(path.join(tidSource, file), path.join(tidTarget, file));
        }
      }
    }
  }

  // Keeper continuity (positive events.json only)
  const contSource = path.join(nSource, 'keeper-continuity', 'events.json');
  if (fs.existsSync(contSource)) {
    const contTargetDir = path.join(targetDir, 'N', 'keeper-continuity');
    fs.mkdirSync(contTargetDir, { mode: 0o700, recursive: true });
    copyMeasuredFile(contSource, path.join(contTargetDir, 'events.json'));
  }
}

function encodeProjectedRow(row, projectedColumns) {
  const clean = {};
  for (const column of projectedColumns) {
    const storage = row[`__typeof_${column.name}`];
    if (storage !== undefined && storage !== 'null' && storage !== column.type.toLowerCase()) {
      throw new Error('Changed source row has an unexpected storage class');
    }
    clean[column.name] = row[column.name];
  }
  const encoded = encodeRow(clean, projectedColumns);
  return JSON.stringify(encoded);
}

function projectAuthorityDatabase({ db, targetDir }) {
  const authorityTargetDir = path.join(targetDir, 'sensor-authority');
  fs.mkdirSync(authorityTargetDir, { mode: 0o700, recursive: true });

  const tableStats = {};

  for (const tableName of TABLES) {
    const descriptor = DESCRIPTORS[tableName];
    if (!descriptor) continue;

    const rows = Array.from(readSourceRows(db, descriptor));
    const lines = [];

    for (const row of rows) {
      const line = encodeProjectedRow(row, descriptor.projectedColumns);
      if (line.includes(SECRET_CANARY)) {
        throw new Error(`[SECURITY_VIOLATION] Secret canary leaked into projected table ${tableName}`);
      }
      lines.push(line);
    }

    const tableFile = path.join(authorityTargetDir, `${tableName}.jsonl`);
    const content = lines.length > 0 ? lines.join('\n') + '\n' : '';
    fs.writeFileSync(tableFile, content, { mode: 0o600 });

    tableStats[tableName] = {
      rowCount: rows.length,
      bytes: Buffer.byteLength(content)
    };
  }

  return tableStats;
}

function createFullPositiveProjection({ sourceAppDir, db, targetDir }) {
  validateSourceInventory(db);
  projectApplicationFiles({ sourceAppDir, targetDir });
  const tableStats = projectAuthorityDatabase({ db, targetDir });

  // Security scan: Canary marker must NEVER be present in any projected file
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scan(full);
      } else {
        const data = fs.readFileSync(full);
        if (data.includes(Buffer.from(SECRET_CANARY))) {
          throw new Error(`[SECURITY_VIOLATION] Secret canary found in projected file: ${full}`);
        }
      }
    }
  }
  scan(targetDir);

  let fileCount = 0;
  function countFiles(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) countFiles(full);
      else fileCount++;
    }
  }
  countFiles(targetDir);

  return {
    targetDir,
    fileCount,
    tableStats
  };
}

function compilePositiveSelect(tableName, whereClause) {
  const descriptor = DESCRIPTORS[tableName];
  if (!descriptor) {
    throw new Error(`[UNKNOWN_TABLE] Table "${tableName}" is not in authoritative positive DLA spec`);
  }
  const [select, order] = descriptor.sourceSelectSql.split(' ORDER BY ');
  return `${select} ${whereClause} ORDER BY ${order}`;
}

function applyCommittedChangeWitness({ witnessChanges, db, targetDir, sourceAppDir }) {
  if (!witnessChanges || witnessChanges.corrupted) {
    const err = new Error('[WITNESS_CORRUPTED] Change witness lost or corrupted: refusing unverified full scan fallback');
    err.code = 'WITNESS_CORRUPTED';
    throw err;
  }
  validateSourceInventory(db);

  const updatedFiles = [];

  // 1. Process new sensor events using compiled positive SELECT
  if (Array.isArray(witnessChanges.newEvents) && witnessChanges.newEvents.length > 0) {
    const tableName = 'sensor_events';
    const descriptor = DESCRIPTORS[tableName];
    const selectSql = compilePositiveSelect(tableName, 'WHERE producer_id = ? AND generation_id = ? AND sequence = ?');
    const stmt = db.prepare(selectSql).safeIntegers(true);

    const lines = [];
    for (const evKey of witnessChanges.newEvents) {
      const row = stmt.get(evKey.producer_id, evKey.generation_id, evKey.sequence);
      if (!row) {
        throw new Error(`[WITNESS_ROW_MISSING] Missing expected changed row in ${tableName}: seq=${evKey.sequence}`);
      }
      lines.push(encodeProjectedRow(row, descriptor.projectedColumns));
    }

    if (lines.length > 0) {
      const eventsFile = path.join(targetDir, 'sensor-authority', `${tableName}.jsonl`);
      fs.appendFileSync(eventsFile, lines.join('\n') + '\n');
      updatedFiles.push(eventsFile);
    }
  }

  // 2. Process purpose event inserts using compiled positive SELECT
  if (Array.isArray(witnessChanges.newPurposeEvents) && witnessChanges.newPurposeEvents.length > 0) {
    const tableName = 'sensor_logical_purpose_events';
    const descriptor = DESCRIPTORS[tableName];
    const selectSql = compilePositiveSelect(tableName, 'WHERE operation_id = ?');
    const stmt = db.prepare(selectSql).safeIntegers(true);

    const lines = [];
    for (const opId of witnessChanges.newPurposeEvents) {
      const row = stmt.get(opId);
      if (!row) {
        throw new Error(`[WITNESS_ROW_MISSING] Missing expected changed row in ${tableName}: opId=${opId}`);
      }
      lines.push(encodeProjectedRow(row, descriptor.projectedColumns));
    }

    if (lines.length > 0) {
      const purposeFile = path.join(targetDir, 'sensor-authority', `${tableName}.jsonl`);
      fs.appendFileSync(purposeFile, lines.join('\n') + '\n');
      updatedFiles.push(purposeFile);
    }
  }

  // 3. Process logical series updates (mutable table update)
  if (Array.isArray(witnessChanges.updatedSeries) && witnessChanges.updatedSeries.length > 0) {
    const tableName = 'sensor_logical_series';
    const descriptor = DESCRIPTORS[tableName];
    const rows = Array.from(readSourceRows(db, descriptor));
    const lines = rows.map(r => encodeProjectedRow(r, descriptor.projectedColumns));
    const seriesFile = path.join(targetDir, 'sensor-authority', `${tableName}.jsonl`);
    fs.writeFileSync(seriesFile, lines.join('\n') + '\n', { mode: 0o600 });
    updatedFiles.push(seriesFile);
  }

  // 4. Process any tables listed in updatedTables
  if (Array.isArray(witnessChanges.updatedTables)) {
    for (const tableName of witnessChanges.updatedTables) {
      const descriptor = DESCRIPTORS[tableName];
      if (!descriptor) {
        throw new Error(`[UNKNOWN_TABLE] Unknown table in witness: ${tableName}`);
      }
      const rows = Array.from(readSourceRows(db, descriptor));
      const lines = rows.map(r => encodeProjectedRow(r, descriptor.projectedColumns));
      const tableFile = path.join(targetDir, 'sensor-authority', `${tableName}.jsonl`);
      fs.writeFileSync(tableFile, lines.length > 0 ? lines.join('\n') + '\n' : '', { mode: 0o600 });
      updatedFiles.push(tableFile);
    }
  }

  // 5. Process observation appends with proper tail completion handling
  if (witnessChanges.appendedObservations) {
    for (const relPath of Object.keys(witnessChanges.appendedObservations)) {
      const targetFile = assertSafeContainedPath(targetDir, relPath);
      // Re-filter complete source file if sourceAppDir provided, to guarantee
      // proper EOF tail completion without candidate leaks
      const sourceFile = assertSafeContainedPath(sourceAppDir, relPath.replace(/^app\//, ''));
      let filtered;
      if (fs.existsSync(sourceFile)) {
        filtered = filterObservationBytes(fs.readFileSync(sourceFile));
      } else {
        throw new Error('Observation source missing; refusing truncated projection fallback');
      }
      fs.writeFileSync(targetFile, filtered, { mode: 0o600 });
      updatedFiles.push(targetFile);
    }
  }

  return {
    witnessApplied: true,
    updatedFiles
  };
}

module.exports = {
  filterObservationBytes,
  projectApplicationFiles,
  encodeProjectedRow,
  projectAuthorityDatabase,
  createFullPositiveProjection,
  compilePositiveSelect,
  applyCommittedChangeWitness
};
