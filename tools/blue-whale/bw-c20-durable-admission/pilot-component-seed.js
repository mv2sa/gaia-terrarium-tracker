'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  SPEC,
  INCLUDED_TABLES,
  getSourceProjectDescriptors,
  readSourceRows
} = require('../../../lib/sensor-authority-dla/source-spec');
const { encodeRow } = require('../../../lib/sensor-authority-dla/codec');
const { canonicalJson } = require('./db-projection');
const { createObjectRef } = require('./pilot-component-cut');
const { extractTerrariumId, validatePilotContext } = require('./pilot-context');
const { captureSeedFiles, validateSeedFiles } = require('./pilot-component-seed-files');
const { validateRow } = require('./core-table-fold');
const { listPreparedIntents } = require('./pilot-file-journal');

const ZERO_DIGEST = '0'.repeat(64);
const SEED_PROVENANCE = new WeakMap();
const EXPECTED_TABLE_COUNT = 41;

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function captureAll41Tables(db, descriptors) {
  const tableObjects = [];
  const seenTables = new Set();

  for (const tableName of INCLUDED_TABLES) {
    if (seenTables.has(tableName)) {
      const err = new Error(`Duplicate table in included inventory: ${tableName}`);
      err.code = 'DUPLICATE_SEED_TABLE';
      throw err;
    }
    seenTables.add(tableName);

    const descriptor = descriptors[tableName];
    if (!descriptor) {
      const err = new Error(`Missing descriptor for included table: ${tableName}`);
      err.code = 'MISSING_TABLE_DESCRIPTOR';
      throw err;
    }

    const rows = [];
    for (const cleanRow of readSourceRows(db, descriptor)) {
      const encodedCells = encodeRow(cleanRow, descriptor.projectedColumns);
      rows.push(encodedCells);
    }

    tableObjects.push({
      name: tableName,
      action: 'include',
      rowCount: rows.length,
      columns: descriptor.projectedColumns.map(c => ({ name: c.name, type: c.type })),
      rows
    });
  }

  if (tableObjects.length !== EXPECTED_TABLE_COUNT) {
    const err = new Error(`Seed tables count mismatch: expected ${EXPECTED_TABLE_COUNT}, got ${tableObjects.length}`);
    err.code = 'INVALID_SEED_TABLE_COUNT';
    throw err;
  }

  return tableObjects;
}

function validateTrustedSeedDescriptor(seedData) {
  if (!seedData || typeof seedData !== 'object') {
    const err = new Error('Seed descriptor must be an object');
    err.code = 'INVALID_SEED_DESCRIPTOR';
    throw err;
  }

  if (seedData.format !== 'bw-c20-pilot-seed-descriptor' || seedData.version !== 1) {
    const err = new Error('Invalid seed descriptor format or version');
    err.code = 'INVALID_SEED_DESCRIPTOR';
    throw err;
  }

  if (!Array.isArray(seedData.tables) || seedData.tables.length !== EXPECTED_TABLE_COUNT) {
    const err = new Error(`Seed must contain exactly ${EXPECTED_TABLE_COUNT} table objects, found ${seedData.tables?.length}`);
    err.code = 'INVALID_SEED_TABLE_COUNT';
    throw err;
  }

  const seen = new Set();
  const includedSet = new Set(INCLUDED_TABLES);

  for (const t of seedData.tables) {
    if (!t || typeof t !== 'object' || !t.name) {
      const err = new Error('Invalid table object in seed descriptor');
      err.code = 'INVALID_SEED_DESCRIPTOR';
      throw err;
    }
    if (seen.has(t.name)) {
      const err = new Error(`Duplicate table in seed descriptor: ${t.name}`);
      err.code = 'DUPLICATE_SEED_TABLE';
      throw err;
    }
    if (!includedSet.has(t.name)) {
      const err = new Error(`Unexpected or unclassified table in seed descriptor: ${t.name}`);
      err.code = 'UNCLASSIFIED_SEED_TABLE';
      throw err;
    }
    seen.add(t.name);
    const descriptor = getSourceProjectDescriptors()[t.name];
    if (canonicalJson(t.columns) !== canonicalJson(descriptor.projectedColumns.map(c => ({ name: c.name, type: c.type })))) {
      throw new Error('Seed table schema differs from its positive descriptor');
    }

    if (!Array.isArray(t.rows) || t.rows.length !== t.rowCount) {
      const err = new Error(`Row count mismatch in table ${t.name}: declared ${t.rowCount}, actual ${t.rows?.length}`);
      err.code = 'SEED_ROW_COUNT_MISMATCH';
      throw err;
    }
    const keys = new Set();
    for (const cells of t.rows) {
      const { key } = validateRow(cells, descriptor);
      if (keys.has(key)) throw new Error('Duplicate typed primary key in seed');
      keys.add(key);
    }

    // Verify int64 rowid exactness
    const rowidCol = SPEC.tables[t.name]?.source_rowid_column;
    if (rowidCol) {
      const colIndex = t.columns.findIndex(c => c.name === rowidCol);
      if (colIndex >= 0) {
        for (const row of t.rows) {
          const cell = row[colIndex];
          if (!Array.isArray(cell) || cell[0] !== 'I' || typeof cell[1] !== 'string' ||
              !/^-?(0|[1-9]\d*)$/.test(cell[1])) {
            const err = new Error(`Invalid or lost int64 rowid in table ${t.name}`);
            err.code = 'INT64_ROWID_CORRUPT';
            throw err;
          }
          const bi = BigInt(cell[1]);
          if (bi < -(1n << 63n) || bi >= (1n << 63n)) {
            const err = new Error(`Rowid out of 64-bit bounds in table ${t.name}: ${cell[1]}`);
            err.code = 'INT64_ROWID_OUT_OF_BOUNDS';
            throw err;
          }
        }
      }
    }
  }

  for (const expectedName of INCLUDED_TABLES) {
    if (!seen.has(expectedName)) {
      const err = new Error(`Missing expected seed table: ${expectedName}`);
      err.code = 'MISSING_SEED_TABLE';
      throw err;
    }
  }

  if (!seedData.scope || typeof seedData.scope !== 'object' || !seedData.scope.terrariumId) {
    const err = new Error('Seed scope must specify a valid terrariumId');
    err.code = 'INVALID_SEED_SCOPE';
    throw err;
  }

  validateSeedFiles(seedData.projections);
  if (seedData.dbCursor?.sequence !== '0' || seedData.dbCursor?.digest !== ZERO_DIGEST ||
      seedData.fileCursor?.sequence !== '0' || seedData.fileCursor?.digest !== ZERO_DIGEST) {
    throw new Error('Root seed must represent actual zero tips');
  }

  return true;
}

function captureTrustedSeed({
  db,
  dbContext,
  fileContext,
  source,
  stagingRoot,
  accounting = null,
  continuity = null,
  authority = null,
  observationCadence = null,
  careReadAdmission = null,
  careReadScope = null
}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid database handle required to capture seed');
  }
  if (!stagingRoot || typeof stagingRoot !== 'string') {
    throw new TypeError('Valid stagingRoot path required to capture seed');
  }

  const authToCheck = authority || (source?.fileCohort ? require('./pilot-component-bootstrap').getAuthenticatedBindingForCohort(source.fileCohort)?.authority : null);
  if (authToCheck) {
    require('./pilot-component-authority').validateBirthCustody(authToCheck);
    require('./pilot-component-authority').validateReservationCustody(authToCheck);
  }

  const dbBinding = validatePilotContext(dbContext, 'db', source?.dbLedger);
  const fileBinding = validatePilotContext(fileContext, 'file', source?.fileCohort);
  if (fileBinding.careEnabled) {
    require('./pilot-component-authority').assertCareReadAdmission(
      careReadAdmission, source?.fileCohort, 'capture_seed', careReadScope
    );
  }
  // Initial care seed capture is permitted before enrollment. Once an authority
  // or authenticated continuation exists, ordinary capture must first consume a
  // current, fully published care boundary before any seed/capture effects.
  if (fileBinding.careEnabled && authToCheck) {
    require('./pilot-component-authority').assertCareSettled(source.fileCohort);
  }
  require('./pilot-component-authority').assertAuthSourceReady(source.fileCohort);
  require('./pilot-component-authority').assertReservedWriterReady(source.fileCohort);
  if (fileBinding.birthEnabled) require('./pilot-file-observation-cadence').assertObservationCadence(observationCadence,
    fileBinding, require('./pilot-component-authority').getCohortObservationPaths(source.fileCohort));
  if (fileBinding.continuityEnabled) {
    require('./pilot-component-bootstrap-continuity').assertContinuityCadence(continuity, fileBinding.roots);
  }
  if (dbBinding.db !== db || db.inTransaction) throw new Error('Seed source handle or transaction mismatch');
  const fileTip = source.fileCohort.cursor();
  if (fileTip.sequence !== '0' || fileTip.digest !== ZERO_DIGEST ||
      listPreparedIntents(path.join(fileBinding.journalRoot, 'intents')).length) throw new Error('Seed must precede file writers');
  const descriptors = getSourceProjectDescriptors();
  const terrariumId = extractTerrariumId(fileContext?.registry || dbContext?.registry);
  let tableObjects, meta, fileProjections;
  db.exec('BEGIN DEFERRED');
  try {
    meta = Object.fromEntries(db.prepare('SELECT key, value FROM _bw_meta').all().map(r => [r.key, r.value]));
    if (meta.last_sequence !== '0' || meta.last_digest !== ZERO_DIGEST) throw new Error('Seed must precede database writers');
    tableObjects = captureAll41Tables(db, descriptors);
    fileProjections = captureSeedFiles(fileBinding, {
      careReadAdmission,
      sourceCohort: source?.fileCohort || null,
      sourceLedger: source?.dbLedger || null
    });
    if (canonicalJson(source.fileCohort.cursor()) !== canonicalJson(fileTip)) throw new Error('File tip changed during seed');
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }

  const seedDbCursor = {
    sequence: '0',
    seq: '0',
    digest: ZERO_DIGEST,
    epoch: dbContext.epoch,
    incarnation: dbContext.epoch,
    schemaDigest: meta.schema_digest,
    specDigest: meta.spec_digest
  };

  const seedFileCursor = {
    sequence: '0',
    digest: ZERO_DIGEST,
    rootIncarnations: { ...fileContext.incarnations }
  };

  const seedData = {
    format: 'bw-c20-pilot-seed-descriptor',
    version: 1,
    tableCount: EXPECTED_TABLE_COUNT,
    tables: tableObjects,
    projections: fileProjections,
    dbCursor: seedDbCursor,
    fileCursor: seedFileCursor,
    scope: {
      terrariumId,
      epoch: dbContext.epoch,
      schemaDigest: meta.schema_digest,
      specDigest: meta.spec_digest
    }
  };

  const jsonStr = canonicalJson(seedData) + '\n';
  const buf = Buffer.from(jsonStr, 'utf8');
  if (buf.length > 50 * 1024 * 1024) throw new Error('Seed descriptor exceeds unchanged artifact quota');
  validateTrustedSeedDescriptor(seedData);

  const fullPath = path.join(stagingRoot, 'seed', 'seed-descriptor.json');
  fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(fullPath)) {
    const err = new Error(`Seed descriptor already exists; repeat cut into existing path rejected: ${fullPath}`);
    err.code = 'SEED_ALREADY_EXISTS';
    throw err;
  }
  fs.writeFileSync(fullPath, buf, { mode: 0o600, flag: 'wx' });

  const seedRef = createObjectRef({
    relPath: 'seed/seed-descriptor.json',
    size: buf.length,
    sha256: sha256Hex(buf),
    role: 'seed_descriptor'
  });

  SEED_PROVENANCE.set(seedRef, Object.freeze({
    seedRef,
    stagingRoot: fs.realpathSync(stagingRoot),
    dbPath: dbBinding.dbPath,
    roots: Object.freeze({ ...fileBinding.roots }),
    tableCount: EXPECTED_TABLE_COUNT,
    tables: Object.freeze(tableObjects.map(t => Object.freeze({
      name: t.name,
      rowCount: t.rowCount,
      digest: sha256Hex(canonicalJson(t.rows))
    }))),
    projections: Object.freeze([...fileProjections]),
    dbCursor: Object.freeze({ ...seedDbCursor }),
    fileCursor: Object.freeze({ ...seedFileCursor }),
    scope: Object.freeze({ ...seedData.scope }),
    sha256: seedRef.sha256,
    size: seedRef.size,
    capturedAtMs: Date.now()
  }));

  if (accounting && typeof accounting === 'object') {
    accounting.seedBytes = buf.length;
    accounting.seedTablesCount = EXPECTED_TABLE_COUNT;
  }

  return { seedRef, seedData };
}

function isTrustedSeed(seedRef) {
  return typeof seedRef === 'object' && seedRef !== null && SEED_PROVENANCE.has(seedRef);
}

function getSeedProvenance(seedRef) {
  if (!isTrustedSeed(seedRef)) return null;
  return require('./pilot-component-cut').deepCloneAndFreeze(SEED_PROVENANCE.get(seedRef));
}

function importTrustedSeedFromBootstrap(bootstrapToken) {
  const { getValidatedBootstrapAdmission } = require('./pilot-component-bootstrap');
  const admission = getValidatedBootstrapAdmission(bootstrapToken);

  const { seedRef, seedData, stagingRoot, dbBinding, fileBinding } = admission;

  if (!seedRef || !seedData || !stagingRoot) {
    throw new TypeError('Authenticated bootstrap admission missing required seed components');
  }

  validateTrustedSeedDescriptor(seedData);

  const fullPath = path.join(stagingRoot, seedRef.rel_path);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`Seed descriptor file not found at ${fullPath}`);
  }
  const bytes = fs.readFileSync(fullPath);
  if (bytes.length !== seedRef.size || sha256Hex(bytes) !== seedRef.sha256) {
    throw new Error('Seed descriptor file size or digest mismatch');
  }

  const tableSummaries = seedData.tables.map(t => Object.freeze({
    name: t.name,
    rowCount: t.rowCount,
    digest: sha256Hex(canonicalJson(t.rows))
  }));

  SEED_PROVENANCE.set(seedRef, Object.freeze({
    seedRef,
    stagingRoot: fs.realpathSync(stagingRoot),
    dbPath: dbBinding?.dbPath || dbBinding?.db?.name,
    roots: fileBinding?.roots ? Object.freeze({ ...fileBinding.roots }) : null,
    tableCount: EXPECTED_TABLE_COUNT,
    tables: Object.freeze(tableSummaries),
    projections: Object.freeze([...seedData.projections]),
    dbCursor: Object.freeze({ ...seedData.dbCursor }),
    fileCursor: Object.freeze({ ...seedData.fileCursor }),
    scope: Object.freeze({ ...seedData.scope }),
    sha256: seedRef.sha256,
    size: seedRef.size,
    capturedAtMs: Date.now()
  }));

  return seedRef;
}

module.exports = {
  EXPECTED_TABLE_COUNT,
  captureTrustedSeed,
  validateTrustedSeedDescriptor,
  isTrustedSeed,
  getSeedProvenance,
  importTrustedSeedFromBootstrap
};
