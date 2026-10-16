'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { restoreDla, openDla } = require('../../../lib/sensor-authority-dla');
const { TARGET_DB_FILENAME } = require('../../../lib/sensor-recovery-paths');
const { INCLUDED_TABLES } = require('../../../lib/sensor-authority-dla/source-spec');
const spec = require('../../../lib/sensor-authority-dla/spec.json');
const { canonicalJson, sha256Hex } = require('./contracts');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function identifier(name) {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`Invalid specification identifier: ${name}`);
  return `"${name}"`;
}

function encodeExpectedCell(value, storageClass, definition) {
  if (storageClass === 'null') {
    if (definition.notnull) throw new Error('Required source cell is NULL');
    return ['N'];
  }
  const type = (definition.dla_type || definition.source_type).toUpperCase();
  const expectedStorage = { INTEGER: 'integer', REAL: 'real', TEXT: 'text', BLOB: 'blob' }[type];
  if (storageClass !== expectedStorage) throw new Error(`Unexpected source storage class: ${storageClass}`);
  if (type === 'INTEGER') {
    if (typeof value !== 'bigint') throw new Error('Source integer was not read losslessly');
    return ['I', value.toString()];
  }
  if (type === 'REAL') {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid source REAL');
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return ['R', bytes.toString('hex')];
  }
  if (!Buffer.isBuffer(value)) throw new Error('Source byte cell was not read as bytes');
  if (type === 'TEXT') {
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
    return ['T', value.toString('base64')];
  }
  return ['B', value.toString('base64')];
}

function assertSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel.trim()) {
    throw new Error('RELATIVE_PATH_INVALID: path must be a non-empty string');
  }
  if (path.isAbsolute(rel) || rel.startsWith('/') || rel.startsWith('\\')) {
    throw new Error(`ABSOLUTE_PATH_FORBIDDEN: ${rel}`);
  }
  if (rel.includes('..')) {
    throw new Error(`PATH_TRAVERSAL_FORBIDDEN: ${rel}`);
  }
  if (rel.includes('\\')) {
    throw new Error(`BACKSLASH_PATH_FORBIDDEN: ${rel}`);
  }
  if (rel.trim() !== rel) {
    throw new Error(`PATH_WHITESPACE_INVALID: ${rel}`);
  }
  if (!rel.startsWith('roots/N/') && !rel.startsWith('roots/R/') && !rel.startsWith('roots/T/') && !rel.startsWith('sensor-authority/')) {
    throw new Error(`PATH_OUTSIDE_ALLOWED_ROOTS: ${rel}`);
  }
  return rel;
}

function copyDeclaredFile(srcBase, destBase, relPath) {
  assertSafeRelativePath(relPath);
  const srcFile = path.join(srcBase, relPath);
  const destFile = path.join(destBase, relPath);

  if (!fs.existsSync(srcFile)) {
    throw new Error(`RESTORED_FILE_MISSING: declared file ${relPath} not found in restored artifacts`);
  }

  const stat = fs.lstatSync(srcFile);
  if (stat.isSymbolicLink()) {
    throw new Error(`SYMLINK_FORBIDDEN: symlink rejected at ${relPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`NOT_REGULAR_FILE: file ${relPath} is not a regular file`);
  }

  const realSrc = fs.realpathSync(srcFile);
  const realBase = fs.realpathSync(srcBase);
  if (!realSrc.startsWith(realBase + path.sep) && realSrc !== realBase) {
    throw new Error(`PATH_ESCAPE: file ${relPath} escapes container base`);
  }

  ensureDir(path.dirname(destFile));
  fs.copyFileSync(srcFile, destFile);
  fs.chmodSync(destFile, 0o600);

  const bytes = fs.readFileSync(destFile);
  return { bytes, hash: sha256Hex(bytes) };
}

function assertNoUnexpectedFiles(baseDir, declaredSet, isMedia = false) {
  if (!fs.existsSync(baseDir)) return;
  function walk(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else {
        const rel = path.relative(baseDir, fullPath).replace(/\\/g, '/');
        if (rel === 'descriptor.json' && !isMedia) continue;
        if (!declaredSet.has(rel)) {
          throw new Error(`UNEXPECTED_RESTORED_ENTRY: extraneous restored file not declared in descriptor: ${rel}`);
        }
      }
    }
  }
  walk(baseDir);
}

function dlaTableBytes(database, tableName) {
  const table = spec.tables[tableName];
  if (!table || table.action !== 'include') {
    throw new Error(`Unclassified or excluded table: ${tableName}`);
  }
  const columns = [];
  if (table.source_rowid_column) {
    columns.push({ expression: identifier(table.source_rowid_column), definition: { source_type: 'INTEGER', notnull: true } });
  }
  for (const [name, definition] of Object.entries(table.columns)) {
    if (definition.action === 'drop') continue;
    columns.push({ expression: identifier(name), definition });
  }
  const selects = columns.flatMap(({ expression, definition }, index) => {
    const type = (definition.dla_type || definition.source_type).toUpperCase();
    const value = type === 'TEXT' ? `CAST(${expression} AS BLOB)` : expression;
    return [`typeof(${expression}) AS cell_type_${index}`, `${value} AS cell_value_${index}`];
  });
  const statement = database.prepare(
    `SELECT ${selects.join(', ')} FROM ${identifier(tableName)} ORDER BY ${table.orderBy}`
  ).safeIntegers(true);
  const rows = [...statement.iterate()].map(row => columns.map(({ definition }, index) =>
    encodeExpectedCell(row[`cell_value_${index}`], row[`cell_type_${index}`], definition)
  ));
  const tableBytes = Buffer.from(rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
  return {
    rowCount: rows.length,
    tableBytes,
    sha256: sha256Hex(tableBytes)
  };
}

function assertExpectedOracle(expected) {
  const invalid = () => { throw new Error('EXPECTED_ORACLE_INVALID: complete independent file, table and relationship expectations are required'); };
  if (!Number.isSafeInteger(expected.cutOrdinal) || expected.cutOrdinal < 1 || expected.cutOrdinal > 3 ||
      !Array.isArray(expected.expectedFiles) || expected.expectedFiles.length === 0 ||
      new Set(expected.expectedFiles).size !== expected.expectedFiles.length ||
      !expected.expectedFileHashes || typeof expected.expectedFileHashes !== 'object' ||
      !expected.expectedTables || typeof expected.expectedTables !== 'object' ||
      !Array.isArray(expected.relationships)) invalid();
  if (Object.keys(expected.expectedFileHashes).length !== expected.expectedFiles.length ||
      Object.keys(expected.expectedTables).length !== INCLUDED_TABLES.length) invalid();
  for (const relative of expected.expectedFiles) {
    assertSafeRelativePath(relative);
    if (!relative.startsWith('roots/') || !Object.hasOwn(expected.expectedFileHashes, relative) ||
        !/^[0-9a-f]{64}$/.test(expected.expectedFileHashes[relative])) invalid();
  }
  for (const table of INCLUDED_TABLES) {
    const row = expected.expectedTables[table];
    if (!Object.hasOwn(expected.expectedTables, table) || !row ||
        !Number.isSafeInteger(row.rowCount) || row.rowCount < 0 ||
        !/^[0-9a-f]{64}$/.test(row.sha256)) invalid();
  }
}

async function reconstructSnapshotB({
  publicationRecord,
  restoredAppArtifacts,
  restoredMediaArtifacts,
  freshTarget,
  limits = {},
  denyPaths = [],
  expected = null,
  descriptorDigest = null
} = {}) {
  if (!freshTarget || typeof freshTarget !== 'string' || !path.isAbsolute(freshTarget)) {
    throw new Error('Absolute freshTarget directory is required');
  }

  // 1. Rigorous denial proof
  const denyEvidence = [];
  if (Array.isArray(denyPaths)) {
    for (const p of denyPaths) {
      if (fs.existsSync(p)) {
        throw new Error(`DENIAL_VERIFICATION_FAILED: denied source path was accessible: ${p}`);
      }
      try {
        fs.statSync(p);
        throw new Error(`DENIAL_VERIFICATION_FAILED: stat succeeded on denied source path: ${p}`);
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'EACCES') {
          throw err;
        }
        denyEvidence.push({ path: p, code: err.code });
      }
    }
  }

  // 2. Require external trusted expected data & descriptorDigest
  if (!expected || typeof expected !== 'object') {
    throw new Error('EXPECTED_ORACLE_REQUIRED: trusted external expected data is mandatory');
  }
  if (!descriptorDigest || typeof descriptorDigest !== 'string' || !/^[0-9a-f]{64}$/.test(descriptorDigest)) {
    throw new Error('DESCRIPTOR_DIGEST_REQUIRED: trusted external descriptorDigest is mandatory');
  }
  assertExpectedOracle(expected);

  // Read descriptor.json and verify exact bytes against descriptorDigest
  const descriptorPath = path.join(restoredAppArtifacts, 'descriptor.json');
  if (!fs.existsSync(descriptorPath)) {
    throw new Error('DESCRIPTOR_MISSING: descriptor.json not found in restored app artifacts');
  }
  const descriptorBytes = fs.readFileSync(descriptorPath);
  const actualDescriptorDigest = sha256Hex(descriptorBytes);
  if (actualDescriptorDigest !== descriptorDigest) {
    throw new Error(`DESCRIPTOR_DIGEST_MISMATCH: expected ${descriptorDigest}, got ${actualDescriptorDigest}`);
  }

  const descriptor = JSON.parse(descriptorBytes.toString('utf8'));
  if (descriptor.strategy !== 'B') {
    throw new Error(`STRATEGY_MISMATCH: expected strategy B, got ${descriptor.strategy}`);
  }
  if (descriptor.versionedGeneratedFixtureScope !== 'V10-SNAPSHOT-FIRST-B' ||
      descriptor.cutOrdinal !== expected.cutOrdinal || descriptor.cutId !== `cut-${expected.cutOrdinal}`) {
    throw new Error('CUT_IDENTITY_MISMATCH: descriptor scope and generation must match the independent oracle');
  }

  const requiredCategories = ['sensor_authority', 'notes', 'profiles', 'media'];
  for (const cat of requiredCategories) {
    if (!Array.isArray(descriptor.requiredCategories) || !descriptor.requiredCategories.includes(cat)) {
      throw new Error(`REQUIRED_CATEGORY_MISSING: category ${cat} missing from descriptor`);
    }
  }

  // 3. Validate relative paths and reject unexpected entries
  const declaredPaths = descriptor.exactRelativePaths || [];
  if (!Array.isArray(declaredPaths) || declaredPaths.length === 0) {
    throw new Error('DESCRIPTOR_PATHS_INVALID: exactRelativePaths must be a non-empty array');
  }
  if (new Set(declaredPaths).size !== declaredPaths.length) {
    throw new Error('DESCRIPTOR_PATHS_DUPLICATE: duplicate paths in exactRelativePaths');
  }
  for (const rel of declaredPaths) {
    assertSafeRelativePath(rel);
  }

  const declaredSet = new Set(declaredPaths);
  assertNoUnexpectedFiles(restoredAppArtifacts, declaredSet, false);
  assertNoUnexpectedFiles(restoredMediaArtifacts, declaredSet, true);

  // 4. Copy ONLY declared safe files to freshTarget and verify hashes
  const restoredFileHashes = {};
  for (const relPath of declaredPaths) {
    const isMedia = relPath.startsWith('roots/T/');
    const baseDir = isMedia ? restoredMediaArtifacts : restoredAppArtifacts;
    const { hash } = copyDeclaredFile(baseDir, freshTarget, relPath);
    restoredFileHashes[relPath] = hash;

    if (descriptor.hashes && descriptor.hashes[relPath] !== hash) {
      throw new Error(`HASH_MISMATCH: file ${relPath} hash ${hash} != descriptor ${descriptor.hashes[relPath]}`);
    }
  }

  // 5. Compare with independent trusted expected oracle: exact path set and hashes
  const restoredRootsFiles = declaredPaths
    .filter(p => p.startsWith('roots/N/') || p.startsWith('roots/R/') || p.startsWith('roots/T/'))
    .sort();

  if (Array.isArray(expected.expectedFiles)) {
    const expectedSorted = [...expected.expectedFiles].sort();
    if (restoredRootsFiles.length !== expectedSorted.length) {
      throw new Error(`EXPECTED_FILES_COUNT_MISMATCH: reconstructed ${restoredRootsFiles.length} != expected ${expectedSorted.length}`);
    }
    for (let i = 0; i < restoredRootsFiles.length; i++) {
      if (restoredRootsFiles[i] !== expectedSorted[i]) {
        throw new Error(`EXPECTED_FILES_PATH_MISMATCH: at index ${i}, reconstructed ${restoredRootsFiles[i]} != expected ${expectedSorted[i]}`);
      }
    }
  }

  if (expected.expectedFileHashes && typeof expected.expectedFileHashes === 'object') {
    for (const p of expected.expectedFiles || []) {
      const expHash = expected.expectedFileHashes[p];
      const actualHash = restoredFileHashes[p];
      if (!actualHash) {
        throw new Error(`EXPECTED_FILE_NOT_RESTORED: ${p} missing in restored file hashes`);
      }
      if (expHash && actualHash !== expHash) {
        throw new Error(`EXPECTED_FILE_HASH_MISMATCH: ${p} expected ${expHash} got ${actualHash}`);
      }
    }
  }

  // 6. Verify actual semantic relationships against restored files
  if (Array.isArray(expected.relationships)) {
    for (const rel of expected.relationships) {
      if (rel.type === 'resident_reference_media') {
        const profileFile = path.join(freshTarget, rel.profilePath);
        if (!fs.existsSync(profileFile)) {
          throw new Error(`RELATIONSHIP_TARGET_MISSING: profile ${rel.profilePath} missing`);
        }
        const profileDoc = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
        if (profileDoc.residentId !== rel.residentId) {
          throw new Error(`RELATIONSHIP_RESIDENT_MISMATCH: ${profileDoc.residentId} !== ${rel.residentId}`);
        }
        if (profileDoc.terrariumId !== rel.terrariumId) {
          throw new Error(`RELATIONSHIP_TERRARIUM_MISMATCH: ${profileDoc.terrariumId} !== ${rel.terrariumId}`);
        }
        const mediaFile = path.join(freshTarget, rel.mediaPath);
        if (!fs.existsSync(mediaFile)) {
          throw new Error(`RELATIONSHIP_TARGET_MISSING: media ${rel.mediaPath} missing`);
        }
      } else if (rel.type === 'raw_camera_frame') {
        const metaFile = path.join(freshTarget, rel.provenancePath);
        if (!fs.existsSync(metaFile)) {
          throw new Error(`RELATIONSHIP_TARGET_MISSING: meta ${rel.provenancePath} missing`);
        }
        const metaDoc = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (metaDoc.terrariumId !== rel.terrariumId || Number(metaDoc.frame) !== Number(rel.frameNumber)) {
          throw new Error(`RELATIONSHIP_FRAME_MISMATCH: metadata mismatch in ${rel.provenancePath}`);
        }
        const imageFile = path.join(freshTarget, rel.imagePath);
        if (!fs.existsSync(imageFile)) {
          throw new Error(`RELATIONSHIP_TARGET_MISSING: image ${rel.imagePath} missing`);
        }
      }
    }
  }

  // 7. Restore DLA sensor authority via restoreDla
  const manifestPath = path.join(restoredAppArtifacts, 'sensor-authority', 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('DLA_MANIFEST_MISSING: sensor-authority/manifest.json missing');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const recoveryRoot = path.join(freshTarget, 'dla-recovery');
  ensureDir(recoveryRoot);
  const recoveryId = crypto.randomBytes(16).toString('hex');
  const jobId = crypto.randomUUID();
  const archiveSha256 = sha256Hex(descriptorBytes);

  const protLive = path.join(freshTarget, 'prot-live');
  const protNotes = path.join(freshTarget, 'prot-notes');
  const protAuth = path.join(freshTarget, 'prot-auth');
  ensureDir(protLive);
  ensureDir(protNotes);
  ensureDir(protAuth);

  const readChunk = async entryPath => {
    const chunkFile = path.join(restoredAppArtifacts, entryPath);
    if (!fs.existsSync(chunkFile)) {
      throw new Error(`DLA_CHUNK_MISSING: chunk ${entryPath} missing at ${chunkFile}`);
    }
    return fs.readFileSync(chunkFile);
  };

  const { resolveDlaLimits } = require('../../../lib/backup-sensor-authority-export');
  const dlaLimits = resolveDlaLimits({ quotaRules: limits });

  const restoreResult = await restoreDla({
    manifest,
    readChunk,
    recoveryRoot,
    archiveSha256,
    jobId,
    recoveryId,
    protectedRoots: { authorityDir: protLive, notesDir: protNotes, authDir: protAuth },
    Database,
    fs,
    limits: dlaLimits
  });

  const targetDbPath = path.join(recoveryRoot, recoveryId, TARGET_DB_FILENAME);
  if (!fs.existsSync(targetDbPath)) {
    throw new Error(`RESTORED_DLA_DB_MISSING: expected database at ${targetDbPath}`);
  }

  // 8. Query actual restored tables: verify exact 41 included tables and data hashes
  const dlaHandle = openDla({ dbPath: targetDbPath, Database, fs });
  let verifiedTableCount = 0;
  try {
    const actualTables = dlaHandle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
    if (actualTables.length !== 41) {
      throw new Error(`RESTORED_TABLES_COUNT_MISMATCH: expected exactly 41 tables, got ${actualTables.length}`);
    }

    for (const table of INCLUDED_TABLES) {
      if (!actualTables.includes(table)) {
        throw new Error(`RESTORED_TABLE_MISSING: table ${table} not found in restored DLA database`);
      }
      const actualData = dlaTableBytes(dlaHandle, table);
      if (expected.expectedTables && expected.expectedTables[table]) {
        const exp = expected.expectedTables[table];
        if (exp.rowCount !== undefined && Number(actualData.rowCount) !== Number(exp.rowCount)) {
          throw new Error(`TABLE_ROW_COUNT_MISMATCH: table ${table} expected ${exp.rowCount} rows, got ${actualData.rowCount}`);
        }
        if (exp.sha256 && actualData.sha256 !== exp.sha256) {
          throw new Error(`TABLE_DATA_MISMATCH: table ${table} data hash ${actualData.sha256} != expected ${exp.sha256}`);
        }
      }
      verifiedTableCount++;
    }
  } finally {
    dlaHandle.close();
  }

  // 9. Build inventory of all reconstructed files
  const inventory = [];
  for (const relPath of declaredPaths) {
    const full = path.join(freshTarget, relPath);
    if (fs.existsSync(full)) {
      const data = fs.readFileSync(full);
      inventory.push({ path: relPath, size: data.length, sha256: sha256Hex(data) });
    }
  }
  inventory.sort((a, b) => a.path.localeCompare(b.path));
  const verificationDigest = sha256Hex(canonicalJson(inventory));

  return {
    success: true,
    strategy: 'B',
    tablesReconstructed: verifiedTableCount,
    rootsFilesReconstructed: restoredRootsFiles.length,
    filesReconstructed: inventory.length,
    inventory,
    verificationDigest,
    freshTarget,
    restoredDbPath: targetDbPath,
    restoreResult,
    descriptor,
    sourceDenied: denyEvidence.length > 0 && (denyPaths.length === 0 || denyEvidence.length === denyPaths.length),
    denyEvidence
  };
}

module.exports = {
  reconstructSnapshotB,
  reconstructFromArtifacts: reconstructSnapshotB,
  dlaTableBytes,
  encodeExpectedCell
};
