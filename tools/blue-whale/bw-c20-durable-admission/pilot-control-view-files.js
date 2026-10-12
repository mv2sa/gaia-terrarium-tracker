'use strict';

const fs = require('fs');
const path = require('path');
const {
  canonicalJson,
  sha256Hex,
  IntegrationContractError
} = require('./contracts');
const {
  INCLUDED_TABLES,
  DROPPED_TABLES,
  getSourceProjectDescriptors
} = require('../../../lib/sensor-authority-dla/source-spec');
const { validateRow } = require('./core-table-fold');
const { privateDirectory, privateFile } = require('./pilot-file-security');
const { validateSeedTableObjects } = require('./pilot-control-wire');

const MAX_CHUNK_DEFAULT = 52428800; // 50 MiB

// Exclusive, symlink-refusing private file create/overwrite for control views.
function writePrivateFile(targetPath, bytes, { overwrite = false } = {}) {
  const resolved = path.resolve(targetPath);
  privateDirectory(path.dirname(resolved), true);
  if (!overwrite && fs.existsSync(resolved)) {
    throw new IntegrationContractError('IMMUTABLE_FILE_EXISTS', `Immutable file already exists: ${resolved}`);
  }
  const baseFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW;
  const flags = overwrite ? (baseFlags | fs.constants.O_TRUNC) : (baseFlags | fs.constants.O_EXCL);
  const fd = fs.openSync(resolved, flags, 0o600);
  try {
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  privateFile(resolved);
}

function normalizeSeedTableData(tableName, rawData, descriptor) {
  if (Buffer.isBuffer(rawData)) {
    if (rawData.length && rawData.at(-1) !== 10) {
      throw new IntegrationContractError('TORN_SEED_TABLE', `TORN_SEED_TABLE: Torn typed seed table: ${tableName}`);
    }
    return rawData;
  }
  if (typeof rawData === 'string') {
    const trimmed = rawData.trim();
    if (!trimmed) return Buffer.alloc(0);
    return Buffer.from(trimmed + '\n', 'utf8');
  }
  if (Array.isArray(rawData)) {
    const lines = [];
    const seenKeys = new Set();
    for (const cells of rawData) {
      const { key } = validateRow(cells, descriptor);
      if (seenKeys.has(key)) {
        throw new IntegrationContractError('DUPLICATE_SEED_KEY', `Duplicate seed key in ${tableName}`);
      }
      seenKeys.add(key);
      lines.push(JSON.stringify(cells));
    }
    return Buffer.from(lines.length ? lines.join('\n') + '\n' : '', 'utf8');
  }
  throw new IntegrationContractError('INVALID_SEED_DATA', `Invalid seed table data type for ${tableName}`);
}

function normalizeSeedTableInput(seedTables) {
  if (Array.isArray(seedTables) && seedTables.length === INCLUDED_TABLES.length && seedTables[0]?.bytes) {
    return seedTables;
  }
  const keys = Array.isArray(seedTables)
    ? seedTables.map(t => (typeof t === 'string' ? t : t?.table))
    : (seedTables instanceof Map ? [...seedTables.keys()] : (seedTables && typeof seedTables === 'object' ? Object.keys(seedTables) : []));
  for (const k of keys) {
    if (DROPPED_TABLES.includes(k) || (!INCLUDED_TABLES.includes(k) && !Array.isArray(seedTables))) {
      throw new IntegrationContractError('SECURITY_VIOLATION', `SECURITY_VIOLATION: Dropped or unauthorized table present in seed tables: ${k}`);
    }
  }
  const descriptors = getSourceProjectDescriptors();
  const tableObjects = [];
  for (const table of INCLUDED_TABLES) {
    let raw = null;
    if (seedTables instanceof Map) {
      raw = seedTables.get(table);
    } else if (seedTables && typeof seedTables === 'object') {
      raw = seedTables[table];
    }
    if (raw === undefined || raw === null) {
      throw new IntegrationContractError('SEED_TABLE_MISSING', `All 41 seed table inventories required: missing ${table}`);
    }
    const descriptor = descriptors[table];
    const bytes = normalizeSeedTableData(table, raw, descriptor);
    tableObjects.push({
      table,
      bytes,
      sha256: sha256Hex(bytes),
      size: bytes.length
    });
  }
  return tableObjects;
}

function processSeedTables({ seedTables, appViewDir, limits }) {
  const normalized = normalizeSeedTableInput(seedTables);
  validateSeedTableObjects(normalized);
  const seedTablesManifest = [];
  const freshAppPayloads = [];

  for (const item of normalized) {
    const { table, bytes, sha256, size } = item;
    if (size > (limits.maxChunkBytes ?? MAX_CHUNK_DEFAULT)) {
      throw new IntegrationContractError('CHUNK_QUOTA_EXCEEDED', `Seed table ${table} exceeds chunk quota`);
    }

    const relativePath = `dla/seed/${table}.jsonl`;
    const targetFile = path.join(appViewDir, relativePath);
    writePrivateFile(targetFile, bytes);

    const hash = sha256Hex(bytes);
    const record = { table, path: relativePath, sha256: hash, size: bytes.length };
    seedTablesManifest.push(record);
    freshAppPayloads.push({ path: relativePath, sha256: hash, size: bytes.length });
  }

  return { seedTablesManifest, freshAppPayloads };
}

// Copy a previous control view's artifacts into a rebased staging root. Only
// owned, exact-mode private trees/files are accepted; symlinks, foreign owners
// and non-exclusive destination collisions fail closed. Never chmods a foreign
// directory and never adopts a stale pre-existing destination entry.
function copyPreviousArtifactsIfRebased(previousControlView, stagingRoot, appViewDir, mediaViewDir) {
  if (!previousControlView || previousControlView.stagingRoot === stagingRoot) return;
  const copyPrivateTree = (src, dest) => {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700) {
      throw new IntegrationContractError('INSECURE_CONTROL_SOURCE', `Control artifact source must be an owned 0700 directory: ${src}`);
    }
    privateDirectory(dest, true);
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      const srcPath = path.join(src, ent.name);
      const destPath = path.join(dest, ent.name);
      const s = fs.lstatSync(srcPath);
      if (s.isSymbolicLink()) {
        throw new IntegrationContractError('INSECURE_CONTROL_SOURCE', `Symlink forbidden in control artifact source: ${srcPath}`);
      }
      if (s.isDirectory()) {
        copyPrivateTree(srcPath, destPath);
      } else if (s.isFile()) {
        if (s.uid !== process.getuid() || (s.mode & 0o777) !== 0o600 || s.nlink !== 1) {
          throw new IntegrationContractError('INSECURE_CONTROL_SOURCE', `Control artifact file must be owned 0600 regular: ${srcPath}`);
        }
        fs.copyFileSync(srcPath, destPath, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(destPath, 0o600);
      } else {
        throw new IntegrationContractError('INSECURE_CONTROL_SOURCE', `Unsupported control artifact entry: ${srcPath}`);
      }
    }
  };
  if (fs.existsSync(previousControlView.appViewDir)) copyPrivateTree(previousControlView.appViewDir, appViewDir);
  if (fs.existsSync(previousControlView.mediaViewDir)) copyPrivateTree(previousControlView.mediaViewDir, mediaViewDir);
}

module.exports = {
  MAX_CHUNK_DEFAULT,
  writePrivateFile,
  processSeedTables,
  copyPreviousArtifactsIfRebased
};
