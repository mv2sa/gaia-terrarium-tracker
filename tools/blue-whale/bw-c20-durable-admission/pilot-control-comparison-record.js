'use strict';

const fs = require('fs');
const path = require('path');
const { parseStrict } = require('./core-artifacts');
const { sha256Hex } = require('./contracts');
const { privateDirectory, assertStrictAncestors } = require('./pilot-file-security');
const { INCLUDED_TABLES } = require('../../../lib/sensor-authority-dla/source-spec');

const FORMAT = 'bw-c20-v10-offline-comparison-preparation';
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;
const MAX_PAIR_ARTIFACT_BYTES = 1024 * 1024 * 1024;

function refuse(reason) {
  throw Object.assign(new Error(`Offline comparison record refused: ${reason}`), {
    code: 'OFFLINE_COMPARISON_RECORD_REFUSED', reason
  });
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
}

function writeControlArtifactRef(root, relativePath, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_ARTIFACT_BYTES ||
      typeof relativePath !== 'string' || path.isAbsolute(relativePath) || relativePath.includes('..')) {
    refuse('ARTIFACT_INPUT_INVALID');
  }
  const base = privateDirectory(root, true), file = path.resolve(base, relativePath);
  if (!file.startsWith(`${base}${path.sep}`)) refuse('ARTIFACT_PATH_ESCAPE');
  privateDirectory(path.dirname(file), true);
  const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isSafeInteger(written) || written <= 0) refuse('ARTIFACT_SHORT_WRITE');
      offset += written;
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const directoryFd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  return Object.freeze({ path: file, size: bytes.length, sha256: sha256Hex(bytes) });
}

function captureControlArtifactRef(file) {
  assertStrictAncestors(file);
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== BigInt(process.getuid()) ||
      (stat.mode & 0o777n) !== 0o600n || stat.nlink !== 1n || stat.size > BigInt(MAX_ARTIFACT_BYTES)) {
    refuse('ARTIFACT_SOURCE_UNSAFE');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) refuse('ARTIFACT_SOURCE_CHANGED');
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) refuse('ARTIFACT_SOURCE_SHORT_READ');
      offset += read;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) refuse('ARTIFACT_SOURCE_CHANGED');
    return Object.freeze({ path: path.resolve(file), size: bytes.length, sha256: sha256Hex(bytes) });
  } finally { fs.closeSync(fd); }
}

function captureOwnedBorgExportKeyRef(file, keysDir) {
  const root = path.resolve(keysDir), target = path.resolve(file);
  privateDirectory(root);
  if (target !== file || path.dirname(target) !== root) refuse('BORG_EXPORT_KEY_SCOPE_INVALID');
  assertStrictAncestors(target);
  const before = fs.lstatSync(target, { bigint: true }), mode = Number(before.mode & 0o777n);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid()) ||
      before.nlink !== 1n || ![0o600, 0o644].includes(mode) || before.size > BigInt(MAX_ARTIFACT_BYTES)) {
    refuse('BORG_EXPORT_KEY_ALLOCATION_INVALID');
  }
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      refuse('BORG_EXPORT_KEY_REPLACED');
    }
    if (mode === 0o644) { fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
        (after.mode & 0o777n) !== 0o600n || after.nlink !== 1n) refuse('BORG_EXPORT_KEY_HARDEN_FAILED');
  } finally { fs.closeSync(fd); }
  return captureControlArtifactRef(target);
}

function readControlArtifactRef(ref) {
  if (!exactKeys(ref, ['path', 'size', 'sha256']) || typeof ref.path !== 'string' || !path.isAbsolute(ref.path) ||
      path.resolve(ref.path) !== ref.path || !Number.isSafeInteger(ref.size) || ref.size < 0 ||
      ref.size > MAX_ARTIFACT_BYTES || !/^[0-9a-f]{64}$/.test(ref.sha256)) refuse('ARTIFACT_REF_INVALID');
  let before;
  assertStrictAncestors(ref.path);
  privateDirectory(path.dirname(ref.path));
  try { before = fs.lstatSync(ref.path, { bigint: true }); }
  catch (error) { refuse('ARTIFACT_REF_MISSING'); }
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(process.getuid()) ||
      (before.mode & 0o777n) !== 0o600n || before.nlink !== 1n || before.size !== BigInt(ref.size)) {
    refuse('ARTIFACT_REF_UNSAFE');
  }
  const fd = fs.openSync(ref.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) refuse('ARTIFACT_REF_REPLACED');
    const bytes = Buffer.alloc(ref.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read <= 0) refuse('ARTIFACT_REF_SHORT_READ');
      offset += read;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || sha256Hex(bytes) !== ref.sha256) {
      refuse('ARTIFACT_REF_CHANGED');
    }
    return bytes;
  } finally { fs.closeSync(fd); }
}

function validateRef(ref) { readControlArtifactRef(ref); return true; }

function validateRecordMetadata(record) {
  if (!exactKeys(record, ['format', 'version', 'simulated', 'producerIdentity', 'phase1Identity', 'component',
      'expectedCuts', 'cuts', 'engines', 'requiredSourcePaths', 'scopeCommitmentSha256', 'plaintextPaths']) ||
      record.format !== FORMAT || record.version !== 1 || record.simulated !== false ||
      !exactKeys(record.producerIdentity, ['pid', 'bootId', 'startTicks']) || !Number.isSafeInteger(record.producerIdentity.pid) ||
      !/^[0-9a-f-]{36}$/.test(record.producerIdentity.bootId) || !/^\d+$/.test(record.producerIdentity.startTicks) ||
      !exactKeys(record.phase1Identity, ['pid', 'bootId', 'startTicks']) || !Number.isSafeInteger(record.phase1Identity.pid) ||
      !/^[0-9a-f-]{36}$/.test(record.phase1Identity.bootId) || !/^\d+$/.test(record.phase1Identity.startTicks) ||
      !exactKeys(record.component, ['authorityId', 'keyId', 'terrariumId', 'epoch', 'enrollmentSha256', 'seedSha256']) ||
      typeof record.component.authorityId !== 'string' || !/^[0-9a-f]{64}$/.test(record.component.keyId || '') ||
      typeof record.component.terrariumId !== 'string' ||
      typeof record.component.epoch !== 'string' || !/^[0-9a-f]{64}$/.test(record.component.enrollmentSha256 || '') ||
      !/^[0-9a-f]{64}$/.test(record.component.seedSha256 || '') ||
      !Array.isArray(record.expectedCuts) || record.expectedCuts.length !== 2 || !Array.isArray(record.cuts) ||
      record.cuts.length !== 2 || !Array.isArray(record.engines) || record.engines.length !== 2 ||
      !exactKeys(record.requiredSourcePaths, ['authorityRoot', 'dbPath', 'roots', 'journalRoot', 'controlRoot',
        'stagingRoot', 'sourceCacheRoot', 'sourceCacheSentinel']) ||
      !exactKeys(record.requiredSourcePaths.roots, ['N', 'R', 'T']) ||
      !/^[0-9a-f]{64}$/.test(record.scopeCommitmentSha256 || '') ||
      !Array.isArray(record.plaintextPaths)) refuse('RECORD_SCHEMA_INVALID');
  const mandatory = [record.requiredSourcePaths.authorityRoot, record.requiredSourcePaths.dbPath,
    ...Object.values(record.requiredSourcePaths.roots), record.requiredSourcePaths.journalRoot,
    record.requiredSourcePaths.controlRoot, record.requiredSourcePaths.stagingRoot,
    record.requiredSourcePaths.sourceCacheRoot, record.requiredSourcePaths.sourceCacheSentinel];
  if (mandatory.some(file => typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file) ||
      require('./pilot-control-comparison-binding').requiredSourcePathsDigest(record.requiredSourcePaths) !== record.scopeCommitmentSha256) {
    refuse('REQUIRED_SOURCE_SCOPE_INVALID');
  }
  const forbiddenKeys = new Set(['passphrase', 'appPassphrase', 'mediaPassphrase', 'privateKey', 'private_key', 'view', 'oracleSnapshot', 'transport']);
  const scan = value => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (forbiddenKeys.has(key)) refuse('RECORD_CAPABILITY_OR_SECRET_FIELD');
      scan(child);
    }
  };
  scan(record);
  let pairBytes = 0;
  for (let index = 0; index < 2; index += 1) {
    const cut = record.cuts[index], expected = record.expectedCuts[index];
    if (!exactKeys(expected, ['ordinal', 'cutSha256', 'headSha256']) || expected.ordinal !== String(index + 1) ||
        !/^[0-9a-f]{64}$/.test(expected.cutSha256 || '') || !/^[0-9a-f]{64}$/.test(expected.headSha256 || '') ||
        !exactKeys(cut, ['ordinal', 'cutSha256', 'headSha256', 'componentDescriptorSha256', 'sourceAuthorityCursor',
          'sourceFileCursor', 'controlFileCursor', 'seal', 'manifest', 'publication', 'expectations']) ||
        cut.ordinal !== expected.ordinal || cut.cutSha256 !== expected.cutSha256 || cut.headSha256 !== expected.headSha256 ||
        !exactKeys(cut.expectations, ['tables', 'files']) || !Array.isArray(cut.expectations.tables) ||
        cut.expectations.tables.length !== 41 || !Array.isArray(cut.expectations.files)) refuse('CUT_RECORD_INVALID');
    if (cut.expectations.tables.map(item => item.name).join('\0') !== INCLUDED_TABLES.join('\0')) refuse('TABLE_INVENTORY_INVALID');
    const fileKeys = new Set();
    for (const table of cut.expectations.tables) {
      if (!exactKeys(table, ['name', 'rowCount', 'size', 'sha256', 'tableRoot', 'ref']) ||
          !Number.isSafeInteger(table.rowCount) || !Number.isSafeInteger(table.size) ||
          !/^[0-9a-f]{64}$/.test(table.sha256 || '') || !/^[0-9a-f]{64}$/.test(table.tableRoot || '') ||
          !exactKeys(table.ref, ['path', 'size', 'sha256']) ||
          table.ref.size !== table.size || table.ref.sha256 !== table.sha256) refuse('TABLE_RECORD_INVALID');
      pairBytes += table.size;
    }
    for (const file of cut.expectations.files) {
      if (!exactKeys(file, ['root', 'path', 'size', 'sha256', 'mtimeMs', 'sourceSize', 'sourceSha256', 'ref']) ||
          !['N', 'T', 'R'].includes(file.root) || typeof file.path !== 'string' ||
          !Number.isSafeInteger(file.size) || !Number.isSafeInteger(file.sourceSize) || !Number.isFinite(file.mtimeMs) ||
          !/^[0-9a-f]{64}$/.test(file.sha256 || '') || !/^[0-9a-f]{64}$/.test(file.sourceSha256 || '') ||
          !exactKeys(file.ref, ['path', 'size', 'sha256']) ||
          file.ref.size !== file.size || file.ref.sha256 !== file.sha256 || fileKeys.has(`${file.root}/${file.path}`)) {
        refuse('FILE_RECORD_INVALID');
      }
      fileKeys.add(`${file.root}/${file.path}`);
      pairBytes += file.size;
    }
  }
  if (pairBytes > MAX_PAIR_ARTIFACT_BYTES) refuse('PAIR_ARTIFACT_QUOTA');
  if (record.engines.map(item => item.engine).sort().join(',') !== 'borg,restic' ||
      new Set(record.plaintextPaths).size !== record.plaintextPaths.length ||
      record.plaintextPaths.some(file => typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file)) {
    refuse('RECORD_PATH_OR_ENGINE_INVALID');
  }
  for (const engine of record.engines) {
    if (!exactKeys(engine, ['engine', 'binPath', 'appRepo', 'mediaRepo', 'cacheDir', 'keyRoot', 'recoveryRefs']) ||
        !['restic', 'borg'].includes(engine.engine) || !exactKeys(engine.recoveryRefs,
          engine.engine === 'borg' ? ['appKeyHolder', 'mediaKeyHolder', 'appExportKeyHolder', 'mediaExportKeyHolder'] : ['appKeyHolder', 'mediaKeyHolder'])) {
      refuse('ENGINE_RECORD_INVALID');
    }
    for (const file of [engine.binPath, engine.appRepo, engine.mediaRepo, engine.cacheDir, engine.keyRoot]) {
      if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file) refuse('ENGINE_PATH_INVALID');
    }
    for (const ref of Object.values(engine.recoveryRefs)) {
      if (!exactKeys(ref, ['path', 'size', 'sha256']) || !Number.isSafeInteger(ref.size) ||
          !/^[0-9a-f]{64}$/.test(ref.sha256 || '') || typeof ref.path !== 'string' || !path.isAbsolute(ref.path)) {
        refuse('ENGINE_RECORD_INVALID');
      }
    }
  }
  return true;
}

function validateRecordArtifacts(record) {
  for (const cut of record.cuts) {
    for (const table of cut.expectations.tables) validateRef(table.ref);
    for (const file of cut.expectations.files) validateRef(file.ref);
  }
  for (const engine of record.engines) {
    Object.values(engine.recoveryRefs).forEach(validateRef);
  }
  return true;
}

function validateRecord(record) {
  validateRecordMetadata(record);
  validateRecordArtifacts(record);
  return true;
}

function writePreparationRecord(root, record) {
  validateRecord(record);
  const bytes = Buffer.from(JSON.stringify(record) + '\n');
  if (bytes.length > MAX_RECORD_BYTES) refuse('RECORD_SIZE_QUOTA');
  return writeControlArtifactRef(root, 'p2-preparation/preparation.json', bytes);
}

function readPreparationRecord(recordRef) {
  const bytes = readControlArtifactRef(recordRef);
  if (bytes.length > MAX_RECORD_BYTES) refuse('RECORD_SIZE_QUOTA');
  const record = parseStrict(bytes);
  validateRecord(record);
  return record;
}

function readPreparationRecordMetadata(recordRef) {
  const bytes = readControlArtifactRef(recordRef);
  if (bytes.length > MAX_RECORD_BYTES) refuse('RECORD_SIZE_QUOTA');
  const record = parseStrict(bytes);
  validateRecordMetadata(record);
  return record;
}

module.exports = { writeControlArtifactRef, captureControlArtifactRef, readControlArtifactRef,
  captureOwnedBorgExportKeyRef, writePreparationRecord, readPreparationRecord, readPreparationRecordMetadata,
  validateRecord, validateRecordMetadata, validateRecordArtifacts };
