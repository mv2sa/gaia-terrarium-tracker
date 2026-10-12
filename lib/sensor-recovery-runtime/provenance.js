'use strict';

const path = require('path');
const nodeFs = require('fs');
const crypto = require('crypto');
const { assertPrivateDirectory, assertPrivateRegularFile, assertDirectoryIdentity } = require('./files');
const { TABLES, DESCRIPTORS } = require('../sensor-authority-dla/archive-contract');
const { validateDlaSchema } = require('../sensor-authority-dla/schema');
const { createTableHasher, hashRow, hashOverallRoot } = require('../sensor-authority-dla/evidence');

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validateRecoveryProvenance(identity) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity) ||
      Object.keys(identity).sort().join(',') !== 'archiveSha256,dlaRootSha256,jobId,recoveryId' ||
      typeof identity.recoveryId !== 'string' || !HEX32.test(identity.recoveryId) ||
      typeof identity.archiveSha256 !== 'string' || !HEX64.test(identity.archiveSha256) ||
      typeof identity.dlaRootSha256 !== 'string' || !HEX64.test(identity.dlaRootSha256) ||
      typeof identity.jobId !== 'string' || !UUID4.test(identity.jobId)) {
    throw new Error('Recovery provenance must contain a strict recovery/archive/DLA/job binding.');
  }
  return Object.freeze({
    recoveryId: identity.recoveryId,
    archiveSha256: identity.archiveSha256,
    dlaRootSha256: identity.dlaRootSha256,
    jobId: identity.jobId
  });
}

function readDlaRestoreBinding(dlaPath, { fs: fsImpl = nodeFs } = {}) {
  if (typeof dlaPath !== 'string' || !path.isAbsolute(dlaPath) || path.normalize(dlaPath) !== dlaPath) {
    throw new Error('DLA path must be absolute and normalized.');
  }
  const dirPath = path.dirname(dlaPath);
  if (path.basename(dlaPath) !== 'dla.sqlite') throw new Error('DLA path must name the bound dla.sqlite file.');
  const dirIdentity = assertPrivateDirectory(dirPath, fsImpl);
  const dlaStat = assertPrivateRegularFile(dlaPath, fsImpl);
  const ledgerPath = path.join(dirPath, 'target-binding.json');
  const before = assertPrivateRegularFile(ledgerPath, fsImpl);
  const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(ledgerPath, flags);
  try {
    const opened = fsImpl.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.nlink !== 1 || (opened.mode & 0o777) !== 0o600 ||
        (typeof process.getuid === 'function' && opened.uid !== process.getuid()) || opened.size > 4096) {
      throw new Error('DLA target binding identity changed during open.');
    }
    const raw = fsImpl.readFileSync(fd);
    const after = fsImpl.fstatSync(fd);
    assertDirectoryIdentity(dirPath, dirIdentity, fsImpl);
    assertPrivateRegularFile(dlaPath, fsImpl, { dev: dlaStat.dev, ino: dlaStat.ino });
    assertPrivateRegularFile(ledgerPath, fsImpl, { dev: after.dev, ino: after.ino });
    if (after.dev !== opened.dev || after.ino !== opened.ino || raw.length > 4096) {
      throw new Error('DLA target binding changed or exceeds its size limit.');
    }
    const record = JSON.parse(raw.toString('utf8'));
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).sort().join(',') !== 'archive_sha256,bound_at_utc,contract_version,job_id,recovery_id' ||
        record.contract_version !== 'sensor-recovery-target-binding-v1' || !HEX32.test(record.recovery_id) ||
        !UUID4.test(record.job_id) || !HEX64.test(record.archive_sha256) ||
        typeof record.bound_at_utc !== 'string' || Number.isNaN(Date.parse(record.bound_at_utc)) ||
        new Date(record.bound_at_utc).toISOString() !== record.bound_at_utc) {
      throw new Error('DLA target binding is invalid.');
    }
    if (path.basename(dirPath) !== record.recovery_id) throw new Error('DLA restore path does not match its recovery binding.');
    return Object.freeze({
      recoveryId: record.recovery_id,
      archiveSha256: record.archive_sha256,
      jobId: record.job_id
    });
  } finally {
    fsImpl.closeSync(fd);
  }
}

function computeDlaRoot(dla) {
  if (!dla || typeof dla.pragma !== 'function' ||
      (dla.readonly !== true && dla.pragma('query_only', { simple: true }) !== 1)) {
    throw new Error('DLA root computation requires a validated read-only database handle.');
  }
  validateDlaSchema(dla, { checkIntegrity: true, checkForeignKeys: true });
  const tableRoots = TABLES.map(tableName => {
    const descriptor = DESCRIPTORS[tableName];
    const tableNameSql = quoteIdentifier(descriptor.dlaTable);
    const rowCount = dla.prepare(`SELECT count(*) AS count FROM ${tableNameSql}`).safeIntegers(true).get().count;
    const hasher = createTableHasher(tableName, rowCount);
    const columns = descriptor.projectedColumns;
    const projection = columns.map(column => {
      const columnSql = quoteIdentifier(column.name);
      const valueSql = column.type === 'TEXT' ? `CAST(${columnSql} AS BLOB)` : columnSql;
      return `typeof(${columnSql}) AS ${quoteIdentifier(`__typeof_${column.name}`)}, ${valueSql} AS ${columnSql}`;
    });
    const orderBy = descriptor.orderBy.replace(/\browid\b/g,
      quoteIdentifier(descriptor.sourceRowidColumn || 'rowid'));
    const rows = dla.prepare(
      `SELECT ${projection.join(', ')} FROM ${tableNameSql} ORDER BY ${orderBy}`
    ).safeIntegers(true).iterate();
    for (const row of rows) {
      hasher.update(hashRow(readTypedDlaRow(row, columns), columns));
    }
    return { tableName, rowCount, tableRoot: hasher.digest() };
  });
  return hashOverallRoot(tableRoots);
}

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function readTypedDlaRow(rawRow, columns) {
  const row = {};
  for (const column of columns) {
    const storageClass = rawRow[`__typeof_${column.name}`];
    const value = rawRow[column.name];
    if (storageClass === 'null') {
      row[column.name] = null;
    } else if (column.type === 'TEXT' && storageClass === 'text' && Buffer.isBuffer(value)) {
      row[column.name] = value;
    } else if (column.type === 'INTEGER' && storageClass === 'integer' && typeof value === 'bigint') {
      row[column.name] = value;
    } else if (column.type === 'REAL' && storageClass === 'real' && typeof value === 'number') {
      row[column.name] = value;
    } else if (column.type === 'BLOB' && storageClass === 'blob' && Buffer.isBuffer(value)) {
      row[column.name] = value;
    } else {
      throw new Error(`DLA projected column ${column.name} has unexpected SQLite storage type.`);
    }
  }
  return row;
}

function readVerifiedDlaIdentity(dla, dlaPath, { fs: fsImpl = nodeFs } = {}) {
  if (!dla || typeof dla.prepare !== 'function') throw new Error('Validated DLA handle is required.');
  if (typeof dlaPath !== 'string' || !path.isAbsolute(dlaPath) || path.normalize(dlaPath) !== dlaPath ||
      (typeof dla.name === 'string' && dla.name !== dlaPath)) {
    throw new Error('Validated DLA handle path differs from its canonical database path.');
  }
  if (typeof dla.pragma !== 'function') throw new Error('Validated DLA database pragmas are unavailable.');
  const main = dla.pragma('database_list').find(item => item.name === 'main');
  if (!main || main.file !== dlaPath) throw new Error('Validated DLA handle does not reference the bound file.');
  const target = readDlaRestoreBinding(dlaPath, { fs: fsImpl });
  const identity = validateRecoveryProvenance({
    ...target,
    dlaRootSha256: computeDlaRoot(dla)
  });
  return identity;
}

function readVerifiedDlaSourceIdentity(dla, dlaPath, options = {}) {
  return readVerifiedDlaIdentity(dla, dlaPath, options);
}

function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function updateFrame(hash, marker, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  hash.update(marker);
  hash.update(u64(bytes.length));
  hash.update(bytes);
}

function hashPrivateArtifactTree(rootPath, { fs: fsImpl = nodeFs } = {}) {
  // The offline CLI receives the unpacked archive artifact directory, not the ZIP
  // container. Bind its exact ordered paths and bytes under a distinct domain tag.
  const root = path.resolve(rootPath);
  if (rootPath !== root || path.normalize(rootPath) !== rootPath) throw new Error('Artifact directory must be an absolute normalized path.');
  const rootIdentity = assertPrivateDirectory(rootPath, fsImpl);
  const entries = [];
  const walk = (dir, relative) => {
    assertPrivateDirectory(dir, fsImpl);
    const names = fsImpl.readdirSync(dir).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    for (const name of names) {
      const abs = path.join(dir, name);
      const rel = relative ? `${relative}/${name}` : name;
      const stat = fsImpl.lstatSync(abs);
      if (stat.isSymbolicLink()) throw new Error('Artifact tree may not contain symbolic links.');
      if (stat.isDirectory()) {
        walk(abs, rel);
      } else if (stat.isFile() && stat.nlink === 1 &&
          (typeof process.getuid !== 'function' || stat.uid === process.getuid())) {
        if (stat.size > 50 * 1024 * 1024 || entries.length >= 5000) throw new Error('Artifact tree exceeds entry limits.');
        entries.push({ abs, rel, stat });
      } else {
        throw new Error('Artifact tree contains a non-regular, linked, or foreign-owned entry.');
      }
    }
  };
  walk(rootPath, '');
  entries.sort((a, b) => Buffer.compare(Buffer.from(a.rel, 'utf8'), Buffer.from(b.rel, 'utf8')));
  const hash = crypto.createHash('sha256');
  const fileRecords = new Map();
  updateFrame(hash, 'D', 'gaia-sensor-recovery-artifact-tree-v1');
  let totalBytes = 0;
  let manifestBytes = null;
  for (const entry of entries) {
    const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
    const fd = fsImpl.openSync(entry.abs, flags);
    try {
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== entry.stat.dev || opened.ino !== entry.stat.ino ||
          opened.nlink !== 1 || opened.size !== entry.stat.size ||
          (typeof process.getuid === 'function' && opened.uid !== process.getuid())) {
        throw new Error('Artifact file identity changed during hashing.');
      }
      const bytes = fsImpl.readFileSync(fd);
      const after = fsImpl.fstatSync(fd);
      const named = fsImpl.lstatSync(entry.abs);
      if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
          after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
          named.dev !== opened.dev || named.ino !== opened.ino || named.nlink !== 1 ||
          bytes.length !== opened.size) {
        throw new Error('Artifact bytes changed during hashing.');
      }
      totalBytes += bytes.length;
      if (totalBytes > 512 * 1024 * 1024) throw new Error('Artifact tree exceeds total byte limit.');
      updateFrame(hash, 'P', entry.rel);
      updateFrame(hash, 'B', bytes);
      fileRecords.set(entry.rel, Object.freeze({
        abs: entry.abs,
        dev: opened.dev,
        ino: opened.ino,
        size: opened.size,
        mtimeMs: opened.mtimeMs,
        ctimeMs: opened.ctimeMs,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex')
      }));
      if (entry.rel === 'archive-manifest.json') {
        if (bytes.length > 2 * 1024 * 1024) throw new Error('Archive manifest exceeds its byte limit.');
        manifestBytes = bytes;
      }
    } finally {
      fsImpl.closeSync(fd);
    }
  }
  assertDirectoryIdentity(rootPath, rootIdentity, fsImpl);
  if (!manifestBytes) throw new Error('Artifact tree is missing archive-manifest.json.');
  const readChunk = relativePath => {
    if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) ||
        relativePath.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) {
      throw new Error('Archive artifact path is invalid.');
    }
    const record = fileRecords.get(relativePath);
    if (!record) throw new Error('Archive artifact is absent from the verified file tree.');
    assertDirectoryIdentity(rootPath, rootIdentity, fsImpl);
    const flags = fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0);
    const fd = fsImpl.openSync(record.abs, flags);
    try {
      const opened = fsImpl.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== record.dev || opened.ino !== record.ino ||
          opened.nlink !== 1 || opened.size !== record.size || opened.mtimeMs !== record.mtimeMs ||
          opened.ctimeMs !== record.ctimeMs ||
          (typeof process.getuid === 'function' && opened.uid !== process.getuid())) {
        throw new Error('Archive artifact identity changed after hashing.');
      }
      const bytes = fsImpl.readFileSync(fd);
      const after = fsImpl.fstatSync(fd);
      const named = fsImpl.lstatSync(record.abs);
      if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size ||
          after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs ||
          named.dev !== opened.dev || named.ino !== opened.ino || named.nlink !== 1 ||
          crypto.createHash('sha256').update(bytes).digest('hex') !== record.sha256) {
        throw new Error('Archive artifact bytes changed after hashing.');
      }
      assertDirectoryIdentity(rootPath, rootIdentity, fsImpl);
      return bytes;
    } finally {
      fsImpl.closeSync(fd);
    }
  };
  return Object.freeze({ archiveSha256: hash.digest('hex'), manifestBytes, readChunk });
}

function deriveRestoreIdentity(archiveSha256) {
  if (typeof archiveSha256 !== 'string' || !HEX64.test(archiveSha256)) throw new Error('Archive SHA-256 is invalid.');
  const bytes = crypto.createHash('sha256').update(`bw07-dla-job-v1:${archiveSha256}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const jobId = bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
  const recoveryId = crypto.createHash('sha256').update(`bw07-r1-id-v1:${jobId}:${archiveSha256}`).digest('hex').slice(0, 32);
  return Object.freeze({ jobId, recoveryId });
}

module.exports = {
  validateRecoveryProvenance,
  readDlaRestoreBinding,
  computeDlaRoot,
  readVerifiedDlaIdentity,
  readVerifiedDlaSourceIdentity,
  hashPrivateArtifactTree,
  deriveRestoreIdentity
};
